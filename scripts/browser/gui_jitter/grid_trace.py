"""Controlled browse query responses and painted gallery frame sampling."""

from __future__ import annotations

from typing import Any

from scripts.smoke_harness import SmokeFailure


def install_browse_query_controller(page: Any) -> None:
    page.evaluate(
        """() => {
          if (window.__lensletBrowseQueryController) return;
          const originalFetch = window.fetch.bind(window);
          const controller = {
            nextDelayMs: 0,
            textDelays: {},
            pathDelays: {},
            errorText: null,
            requests: [],
          };
          window.__lensletBrowseQueryController = controller;
          window.fetch = async (...args) => {
            const input = args[0];
            const init = args[1] || {};
            const rawUrl = input instanceof Request ? input.url : String(input);
            const pathname = new URL(rawUrl, location.href).pathname;
            if (pathname !== '/folders/query') return originalFetch(...args);
            let payload = {};
            try {
              const rawBody = input instanceof Request ? await input.clone().text() : init.body;
              payload = rawBody ? JSON.parse(String(rawBody)) : {};
            } catch {}
            const textQuery = payload.text_query || '';
            const scopePath = payload.path || '/';
            const delayMs = controller.nextDelayMs
              || controller.textDelays[textQuery]
              || controller.pathDelays[scopePath]
              || 0;
            controller.nextDelayMs = 0;
            controller.requests.push({
              at: performance.now(),
              textQuery,
              scopePath,
              sort: payload.sort || null,
              filters: payload.filters || null,
              delayMs,
            });
            const response = await originalFetch(...args);
            if (delayMs > 0) {
              await new Promise(resolve => setTimeout(resolve, delayMs));
            }
            if (controller.errorText === textQuery) {
              return new Response(JSON.stringify({ detail: 'forced browse probe failure' }), {
                status: 503,
                headers: { 'Content-Type': 'application/json' },
              });
            }
            return response;
          };
        }"""
    )


def configure_browse_queries(page: Any, **updates: Any) -> None:
    page.evaluate(
        """updates => {
          const controller = window.__lensletBrowseQueryController;
          if (!controller) throw new Error('browse query controller is not installed');
          Object.assign(controller, updates);
        }""",
        updates,
    )


def browse_query_request_count(page: Any) -> int:
    return int(page.evaluate("() => window.__lensletBrowseQueryController?.requests.length || 0"))


def wait_for_browse_query(page: Any, previous_count: int, timeout_ms: float) -> None:
    page.wait_for_function(
        """previous => (
          (window.__lensletBrowseQueryController?.requests.length || 0) > previous
        )""",
        arg=previous_count,
        timeout=timeout_ms,
    )


def check_compare_during_search(page: Any, search: Any, button: Any, timeout_ms: float) -> None:
    """New comparisons wait for the membership check, even during typing."""
    request_count = browse_query_request_count(page)
    configure_browse_queries(page, textDelays={"sample_": 450})
    start_browse_frame_trace(page)
    search.fill("sample_")
    if button.is_enabled():
        raise SmokeFailure("Compare opened to a stale pair during search debounce")
    wait_for_browse_query(page, request_count, timeout_ms)
    wait_for_steady_presentation(page, timeout_ms)
    frames = stop_browse_frame_trace(page)
    pending = [frame for frame in frames if frame["phase"] in {"grace", "loading"}]
    if not pending or not all(frame["compareDisabled"] for frame in pending) or not button.is_enabled():
        raise SmokeFailure("Compare must stay disabled only until both photos match the new search")


def restore_compare_search(page: Any, button: Any, query: str, timeout_ms: float) -> None:
    """Back can restore an existing comparison and a different search together."""
    dialog = page.get_by_role("dialog", name="Compare images")
    button.click()
    dialog.wait_for()
    # A comparison belongs to the gallery below it in history. Keep their
    # queries identical so that closing the pair never navigates away from
    # the very result whose terminal state the trace is checking.
    page.evaluate("""query => {
        const current = location.href;
        const address = new URL(current);
        address.searchParams.set('q', query);
        const { compare, localView, ...workspace } = history.state;
        history.replaceState(workspace, '', address);
        history.pushState({ ...workspace, compare }, '', address);
        history.pushState({ ...workspace, localView }, '', current);
    }""", query)
    request_count = browse_query_request_count(page)
    configure_browse_queries(page, textDelays={query: 1_100})
    start_browse_frame_trace(page)
    page.go_back()
    dialog.wait_for()
    wait_for_browse_query(page, request_count, timeout_ms)


# When the menu is open, check its visible ratings independently of the
# counts on the gallery shell. A hidden row of stars must not pass this check.
_FILTER_RATING_COUNTS = """() => {
  const dialog = document.querySelector('[role="dialog"][aria-label="Filters"]');
  if (!dialog) return null;
  const counts = {};
  for (const button of dialog.querySelectorAll('button.toolbar-rating')) {
    const [label, total] = button.querySelectorAll(':scope > span');
    const count = Number.parseInt(total?.textContent.replace(/[^0-9]/g, ''), 10);
    if (!Number.isFinite(count) || count.toLocaleString() !== total.textContent) continue;
    if (label.textContent === 'Unrated') {
      counts['0'] = count;
      continue;
    }
    const stars = [...label.querySelectorAll('svg')];
    if (stars.length !== 5 || stars.some(star =>
      !star.getClientRects().length || getComputedStyle(star).visibility !== 'visible'
    )) continue;
    const filled = stars.filter(star => star.getAttribute('fill') === 'currentColor').length;
    if (filled && button.ariaLabel?.startsWith(filled + ' star')) counts[filled] = count;
  }
  return counts;
}"""


def start_browse_frame_trace(page: Any) -> None:
    page.evaluate(
        """() => {
          const readFilterCounts = """ + _FILTER_RATING_COUNTS + """;
          const frames = [];
          let active = true;
          const sample = now => {
            const grid = document.querySelector('[role="grid"][aria-label="Gallery"]');
            const shell = document.querySelector('[data-browse-shell]');
            const countLabel = document.querySelector('.toolbar-count');
            const rail = document.querySelector('[data-metric-rail-slot]');
            const railContent = rail?.querySelector('[data-metric-rail]');
            let ratingCounts = readFilterCounts();
            let selectedPaths = [];
            try {
              ratingCounts ??= JSON.parse(shell?.getAttribute('data-browse-rating-counts') || '{}');
            } catch {}
            try {
              selectedPaths = JSON.parse(shell?.getAttribute('data-selected-paths') || '[]');
            } catch {}
            const filteredLabels = [];
            for (const card of document.querySelectorAll(
              '[data-metric-histogram-card], [data-categorical-card], [data-metric-category-card]'
            )) {
              for (const span of card.querySelectorAll('span')) {
                const text = (span.textContent || '').trim();
                if (/^Filtered:\\s*[\\d,]+$/.test(text)) filteredLabels.push(text);
              }
            }
            const paths = Array.from(grid?.querySelectorAll('[role="gridcell"][id^="cell-"]') || [])
              .map(cell => {
                try { return decodeURIComponent(cell.id.slice(5)); } catch { return ''; }
              })
              .filter(Boolean);
            frames.push({
              now,
              phase: grid?.getAttribute('data-grid-presentation-phase') || null,
              gridState: document.querySelector('[data-grid-state]')?.getAttribute('data-grid-state') || null,
              statusTitle: document.querySelector('.gallery-status-title')?.innerText || null,
              decodedPhoto: grid?.querySelector('img[data-thumbnail-reveal="decoded"]')?.currentSrc || null,
              interactionDisabled: grid?.getAttribute('data-grid-interaction-disabled') === 'true',
              loadedCount: Number(grid?.getAttribute('data-grid-loaded-count') || 0),
              cellCount: paths.length,
              paths,
              countLabel: (countLabel?.textContent || '').trim() || null,
              railActive: rail?.getAttribute('data-metric-rail-active') === 'true',
              railInteractionDisabled:
                rail?.getAttribute('data-metric-rail-interaction-disabled') === 'true',
              railIdentity: railContent ? {
                key: railContent.getAttribute('data-metric-rail'),
                state: railContent.getAttribute('data-metric-rail-state'),
                count: Number(railContent.getAttribute('data-metric-rail-count') || 0),
                min: Number(railContent.getAttribute('data-metric-rail-min') || 0),
                max: Number(railContent.getAttribute('data-metric-rail-max') || 0),
                bins: railContent.getAttribute('data-metric-rail-bins'),
                quantiles: railContent.getAttribute('data-metric-rail-quantiles'),
              } : null,
              ratingCounts: ratingCounts ?? {},
              selectedPaths,
              inspectorPath: document.querySelector('[data-inspector-panel]')
                ?.getAttribute('data-inspector-path') || null,
              inspectorBlocked: document.querySelector('[data-inspector-panel]')?.inert === true,
              compareOpen: Boolean(document.querySelector('[role="dialog"][aria-label="Compare images"]')),
              compareDisabled: document.querySelector('[data-toolbar-control="compare"]')?.disabled === true,
              filteredLabels,
              presentedTarget: shell?.getAttribute('data-browse-presentation-target') || null,
              requestedTarget: shell?.getAttribute('data-browse-requested-target') || null,
              epoch: Number(shell?.getAttribute('data-browse-presentation-epoch') || 0),
            });
            if (active) requestAnimationFrame(sample);
          };
          window.__lensletBrowseFrameTrace = { frames, stop: () => { active = false; } };
          // An immediate hash change can outrun the first scheduled frame.
          // Observe the prior paint before returning control to the driver.
          return new Promise(resolve => requestAnimationFrame(now => {
            sample(now);
            requestAnimationFrame(resolve);
          }));
        }"""
    )


def stop_browse_frame_trace(page: Any) -> list[dict[str, Any]]:
    page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
    frames = page.evaluate(
        """() => {
          const trace = window.__lensletBrowseFrameTrace;
          trace?.stop();
          const frames = trace?.frames || [];
          delete window.__lensletBrowseFrameTrace;
          return frames;
        }"""
    )
    if not isinstance(frames, list):
        raise SmokeFailure("Failed to capture browse presentation frames.")
    return [frame for frame in frames if isinstance(frame, dict)]


def wait_for_steady_count(page: Any, current: int, timeout_ms: float) -> None:
    page.wait_for_function(
        """expected => {
          const grid = document.querySelector('[role="grid"][aria-label="Gallery"]');
          const label = (document.querySelector('.toolbar-count')?.textContent || '').trim();
          const parsed = Number.parseInt(label.replaceAll(',', ''), 10);
          return grid?.getAttribute('data-grid-presentation-phase') === 'steady'
            && grid.getAttribute('aria-busy') !== 'true'
            && parsed === expected;
        }""",
        arg=current,
        timeout=timeout_ms,
    )


def wait_for_steady_presentation(page: Any, timeout_ms: float) -> None:
    page.wait_for_function(
        """() => {
          const grid = document.querySelector('[role="grid"][aria-label="Gallery"]');
          return grid?.getAttribute('data-grid-presentation-phase') === 'steady'
            && grid.getAttribute('aria-busy') !== 'true';
        }""",
        timeout=timeout_ms,
    )


def read_filter_rating_counts(page: Any) -> dict[str, int]:
    result = page.evaluate(_FILTER_RATING_COUNTS) or {}
    return {str(key): int(value) for key, value in result.items()}
