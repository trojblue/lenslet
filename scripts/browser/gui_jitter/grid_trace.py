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


def configure_browse_queries(page: Any, **updates: Any) -> int:
    return page.evaluate(
        """updates => {
          const controller = window.__lensletBrowseQueryController;
          if (!controller) throw new Error('browse query controller is not installed');
          Object.assign(controller, updates);
          return controller.requests.length;
        }""",
        updates,
    )


def begin_browse_transition(page: Any, **updates: Any) -> int:
    """Record the current request count and pre-action paint before the caller acts."""
    count = configure_browse_queries(page, **updates)
    start_browse_frame_trace(page)
    return count


def wait_for_browse_query(page: Any, previous_count: int) -> None:
    page.wait_for_function(
        "previous => window.__lensletBrowseQueryController.requests.length > previous",
        arg=previous_count,
    )


def check_compare_during_search(page: Any, search: Any, button: Any) -> None:
    """New comparisons wait for the membership check, even during typing."""
    request_count = begin_browse_transition(page, textDelays={"sample_": 450})
    search.fill("sample_")
    if button.is_enabled():
        raise SmokeFailure("Compare opened to a stale pair during search debounce")
    wait_for_browse_query(page, request_count)
    wait_for_steady_presentation(page)
    frames = stop_browse_frame_trace(page)
    pending = [frame for frame in frames if frame["phase"] in {"grace", "loading"}]
    if not pending or not all(frame["compareDisabled"] for frame in pending) or not button.is_enabled():
        raise SmokeFailure("Compare must stay disabled only until both photos match the new search")


def restore_compare_search(page: Any, button: Any, query: str) -> None:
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
    request_count = begin_browse_transition(page, textDelays={query: 1_100})
    page.go_back()
    dialog.wait_for()
    wait_for_browse_query(page, request_count)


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
    if not isinstance(frames, list) or not frames or not all(isinstance(frame, dict) for frame in frames):
        raise SmokeFailure("Failed to capture browse presentation frames.")
    return frames


def wait_for_steady_presentation(page: Any, count: int | None = None) -> None:
    page.wait_for_function(
        """expected => {
          const grid = document.querySelector('[role="grid"][aria-label="Gallery"]');
          if (grid?.dataset.gridPresentationPhase !== 'steady' || grid.ariaBusy === 'true') return false;
          if (expected === null) return true;
          const label = (document.querySelector('.toolbar-count')?.textContent || '').trim();
          return Number.parseInt(label.replaceAll(',', ''), 10) === expected;
        }""",
        arg=count,
    )


def read_filter_rating_counts(page: Any) -> dict[str, int]:
    result = page.evaluate(_FILTER_RATING_COUNTS) or {}
    return {str(key): int(value) for key, value in result.items()}


def _phase_frames(frames: list[dict[str, Any]], *phases: str) -> list[dict[str, Any]]:
    return [frame for frame in frames if frame.get("phase") in phases]


def _transition_identity_violations(
    name: str,
    frames: list[dict[str, Any]],
) -> list[str]:
    violations: list[str] = []
    pending_indexes = [
        index for index, frame in enumerate(frames) if frame.get("phase") in {"grace", "loading"}
    ]
    if not pending_indexes:
        return violations
    before = _phase_frames(frames[:pending_indexes[0]], "steady")
    after = _phase_frames(frames[pending_indexes[-1] + 1:], "steady")
    if not before:
        return [f"{name}: missing pre-transition steady identity frame"]
    prior = before[-1]
    terminal = after[0] if after else None
    pending = [frames[index] for index in pending_indexes]
    for key, message in (
        ("paths", "changed retained visible membership"),
        ("presentedTarget", "changed the presented target identity"),
        ("epoch", "advanced the presentation epoch"),
        ("railIdentity", "reshaped the retained metric rail"),
    ):
        if any(frame.get(key) != prior.get(key) for frame in pending):
            violations.append(f"{name}: pending {message}")
    if any(frame.get("requestedTarget") == frame.get("presentedTarget") for frame in pending):
        violations.append(f"{name}: pending did not distinguish requested and presented targets")
    if any(not frame.get("interactionDisabled") for frame in pending):
        violations.append(f"{name}: retained membership remained interactive while pending")
    if any(frame.get("railActive") and not frame.get("railInteractionDisabled") for frame in pending):
        violations.append(f"{name}: active metric rail remained interactive while pending")
    if terminal is None or terminal.get("presentedTarget") != terminal.get("requestedTarget"):
        violations.append(f"{name}: terminal steady identity did not match the requested target")
    elif (
        terminal.get("presentedTarget") != prior.get("presentedTarget")
        and int(terminal.get("epoch") or 0) <= int(prior.get("epoch") or 0)
    ):
        violations.append(f"{name}: terminal target did not advance the presentation epoch")
    return violations


SAMPLE_ORDER = """() => {
    const grid = document.querySelector('.gallery-grid');
    const bounds = grid.getBoundingClientRect();
    const visible = [...grid.querySelectorAll('.gallery-cell')].filter(cell => {
      const rect = cell.querySelector('.gallery-media').getBoundingClientRect();
      return rect.bottom > bounds.top && rect.top < bounds.bottom;
    });
    const images = visible.map(cell => {
      const img = cell.querySelector('img');
      const name = cell.querySelector('.thumb-filename');
      const ready = img?.complete && img.naturalWidth > 0 && img.dataset.thumbnailReveal === 'decoded' &&
        getComputedStyle(img).opacity === '1' && getComputedStyle(name).visibility === 'visible' &&
        name.textContent === img.alt && decodeURIComponent(cell.id).endsWith('/' + img.alt);
      return { name: name.textContent, src: ready ? img.currentSrc : null,
        score: cell.querySelector('.thumb-metric')?.title ?? null,
        selected: cell.ariaSelected, tabIndex: cell.tabIndex };
    });
    const status = grid.querySelector('.gallery-status.is-centered');
    const action = status?.querySelector('button');
    const recovery = status && {
      message: status.innerText,
      action: action?.innerText,
      y: action?.getBoundingClientRect().top,
      count: document.querySelector('.toolbar-count')?.title,
    };
    const sort = document.querySelector('[data-toolbar-control="sort"] button');
    const direction = document.querySelector('[data-toolbar-control="sort-dir"]');
    return { top: grid.scrollTop, images, recovery, label: sort?.innerText ?? null,
      sort: sort?.ariaLabel ?? null, direction: direction?.dataset.sortDirection ?? null };
}"""

WATCH_ORDER = """(button, { first, selected = [], metric, visit, trigger = 'click' }) => {
  const grid = document.querySelector('.gallery-grid');
  const watch = window.orderCheck = { held: 0, promoted: 0, notified: false };
  if (visit) watch.released = true;
  const sample = """ + SAMPLE_ORDER + """;
  const before = sample();
  // Closing the viewer releases its tab stop while the retained grid is inert.
  const closingViewer = !!document.querySelector('.toolbar-shell-viewer');
  const retained = frame => closingViewer && grid.inert
    ? JSON.stringify(frame, (key, value) => key === 'tabIndex' ? undefined : value)
    : JSON.stringify(frame);
  const paint = () => {
    const now = sample();
    const phase = grid.dataset.gridPresentationPhase;
    const note = document.querySelector('.gallery-update');
    const visibleNote = note.textContent.includes('Updating') && !note.closest('[inert]') &&
      note.getBoundingClientRect().bottom <= innerHeight && note.offsetHeight;
    const loading = phase === 'loading';
    if (phase !== 'steady' && !watch.promoted && grid.inert && grid.ariaBusy === 'true' &&
        retained(now) === retained(before) && loading === Boolean(visibleNote)) {
      watch.held++;
      if (loading) watch.notified = true;
    } else if (watch.released && phase === 'steady' && !grid.inert && !visibleNote &&
        (!watch.cancelled || JSON.stringify(now) === JSON.stringify(before)) &&
        !now.recovery && now.images.length && now.images.every(img => img.src) &&
        (!metric || (now.label === metric && now.sort === 'Sort by ' + metric &&
          now.direction === 'desc' && now.images[0].score === metric + ' 1' &&
          now.images.every(img => img.score?.startsWith(metric + ' ')))) &&
        (!before.recovery || document.querySelector('.toolbar-count')?.textContent === '1,585 items') &&
        (visit
          ? Math.abs(now.top - visit.top) <= 1 && now.images.length === visit.images.length &&
            now.images.every((img, i) => img.name === visit.images[i].name &&
              img.selected === String(selected.includes(img.name)))
          : watch.seek
          ? now.images.some(img => img.name === watch.seek && img.selected === 'true' &&
              img.score === watch.score && img.tabIndex === 0) &&
            document.activeElement.querySelector('.thumb-filename')?.textContent === watch.seek
          : selected.length
            ? selected.every(name => now.images.some(img => img.name === name && img.selected === 'true'))
            : now.images[0].name === first && now.top === 0)) {
      watch.promoted++;
    } else if (phase !== 'steady' || watch.held || JSON.stringify(now) !== JSON.stringify(before)) {
      watch.failure = { before, now, phase, busy: grid.inert, notice: note.textContent };
      return;
    }
    if (watch.promoted < 5) requestAnimationFrame(paint);
  };
  const target = trigger === 'popstate' ? window : button;
  target.addEventListener(trigger, () => requestAnimationFrame(paint), {capture: true, once: true});
}"""


def finish_order_trace(page: Any) -> dict[str, Any]:
    page.wait_for_function("() => orderCheck.failure || orderCheck.promoted >= 5")
    result = page.evaluate("orderCheck")
    if result.get("failure"):
        raise SmokeFailure(f"Gallery lost a visible photo, selection or position during the change {result!r}")
    return result


def order_transition(
    page: Any, button: Any, *, first: str = "", selected: tuple[str, ...] = (), metric: str = "",
) -> dict[str, Any]:
    button.wait_for()
    page.evaluate("document.fonts.ready")
    held: list[Any] = []
    page.route("**/folders/query", lambda route: held.append(route), times=1)
    button.evaluate(WATCH_ORDER, {"first": first, "selected": selected, "metric": metric})
    button.click()
    reached = "orderCheck.notified" if first else "orderCheck.held >= 3"
    page.wait_for_function(f"() => {reached} || orderCheck.failure")
    if held:
        page.evaluate("orderCheck.released = true")
        held.pop().continue_()
    result = finish_order_trace(page)
    if not result["held"]:
        raise SmokeFailure(f"Gallery transition did not retain the visible photos {result!r}")
    return result


def wait_for_photos(page: Any, first: str) -> None:
    page.wait_for_function("""first => document.querySelector('.gallery-cell img')?.alt === first
        && [...document.querySelectorAll('.gallery-cell')].filter(c =>
          c.getBoundingClientRect().top < innerHeight).every(c =>
          c.querySelector('img[data-thumbnail-reveal="decoded"]')?.naturalWidth)""", arg=first)
