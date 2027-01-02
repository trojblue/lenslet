"""Check the Sync control through folder changes and incoming edits."""

from __future__ import annotations

from typing import Any

from scripts.smoke_harness import SmokeFailure


def _check_recent_edits(page: Any) -> None:
    # Inject peer notifications without modifying the user's annotations.
    page.evaluate("""() => {
      const edit = window.__lensletSurfaceController.edit;
      edit('/quick_00_meta.png');
      edit('/quick_01_meta.png');
    }""")
    trigger = page.locator(".sync-indicator-button")
    trigger.evaluate("""button => {
      button.addEventListener('click', () => {
        window.firstEdits = new Promise(resolve => requestAnimationFrame(() => {
          resolve(Array.from(document.querySelectorAll('.sync-indicator-item-name'), row => [
            row.querySelector('bdi')?.textContent, row.getAttribute('aria-description'),
            row.querySelector('.sync-indicator-item-time')?.textContent,
          ]));
        }));
      }, {once: true, capture: true});
    }""")
    trigger.click()
    first = page.evaluate("window.firstEdits")
    names = ["quick_01_meta.png", "quick_00_meta.png"]
    if first != [[name, "5 minutes ago", "5 minutes ago"] for name in names]:
        raise SmokeFailure(f"Recent edits opened with stale paths or times: {first!r}")
    rows = page.locator(".sync-indicator-item-name")
    rows.nth(1).focus()
    page.evaluate("""() => new Promise(resolve => {
      window.__lensletSurfaceController.edit('/quick_02_plain.png');
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    })""")
    if not rows.nth(1).evaluate("el => el === document.activeElement"):
        raise SmokeFailure("A new edit displaced the focused Recent edits row")
    page.keyboard.press("Enter")
    rows.nth(1).get_by_text("Copied").wait_for()
    if page.evaluate("navigator.clipboard.readText()") != "/quick_00_meta.png":
        raise SmokeFailure("An incoming edit changed the copied image path")
    page.keyboard.press("Escape")
    trigger.click()
    rows.first.get_by_text("quick_02_plain.png").wait_for()
    page.keyboard.press("Escape")


def exercise_presence(page: Any, timeout_ms: float) -> dict[str, Any]:
    # Start in the root. Other probe contexts can still have leases there.
    origin = page.evaluate("location.origin")
    page.add_init_script("""window.EventSource = class extends EventSource {
      constructor(...args) {
        super(...args);
        const trace = window.__lensletSurfaceController;
        this.addEventListener('presence', event => {
          const count = JSON.parse(event.data);
          if (count.gallery_id === '/scope_a') trace.viewing = count.viewing;
        });
        trace.edit = (path, id = '') => this.dispatchEvent(new MessageEvent('item-updated', {
          lastEventId: id,
          data: JSON.stringify({
            mutation_id: id ? 'probe-' + path : undefined,
            path, star: 3, changed_fields: ['star'], updated_at: new Date(Date.now() - 320_000).toISOString(),
          })
        }));
      }
    }""")
    page.goto(f"{origin}/?sort=builtin:name:asc", wait_until="domcontentloaded")
    page.wait_for_function(
        """() => Number(document.querySelector('.sync-indicator-count')?.textContent) > 0 &&
          document.querySelector('[data-grid-presentation-phase="steady"] .gallery-cell')
            ?.querySelector('img[data-thumbnail-reveal="decoded"]')""",
        timeout=timeout_ms,
    )
    page.evaluate("""() => {
      const trace = window.__lensletSurfaceController;
      trace.holdFolder('/scope_a|recursive');
      const fetch = window.fetch;
      window.fetch = async (...args) => {
        const result = await fetch(...args);
        if (result.url.endsWith('/presence/move')) {
          window.fetch = fetch;
          await new Promise(r => {trace.reply = r});
        }
        return result;
      };
      trace.states = [];
      function sample() {
        const sync = document.querySelector('.sync-indicator-button');
        const folder = document.querySelector('.tree-row[aria-current]')?.dataset.path;
        const count = sync?.querySelector('.sync-indicator-count')?.innerText;
        const icon = sync?.querySelector('svg')?.getBoundingClientRect().left;
        const cell = document.querySelector('.gallery-cell');
        const img = cell?.querySelector('img[data-thumbnail-reveal="decoded"]');
        const photo = img?.complete && img.currentSrc && img.naturalWidth &&
          img.checkVisibility({opacityProperty: true, visibilityProperty: true})
          ? decodeURIComponent(cell.id.slice(5)) : null;
        const state = [folder, count, icon, photo, sync?.ariaLabel];
        if (JSON.stringify(state) !== JSON.stringify(trace.states.at(-1))) trace.states.push(state);
        trace.frame = requestAnimationFrame(sample);
      }
      sample();
    }""")
    page.locator('.tree-row[data-path="/scope_a"]').click()
    page.evaluate("""() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
      window.__lensletSurfaceController.releaseFolder();
      resolve();
    })))""")
    page.wait_for_function("() => window.__lensletSurfaceController.reply", timeout=timeout_ms)
    # The move response says one viewer. The newer stream event says two.
    with page.context.browser.new_context(viewport={"width": 1366, "height": 768}) as context:
        peer = context.new_page()
        peer.goto(f"{origin}/#/scope_a", wait_until="domcontentloaded")
        page.wait_for_function("() => window.__lensletSurfaceController.viewing === 2", timeout=timeout_ms)
        frames = page.evaluate("""async () => {
          const trace = window.__lensletSurfaceController;
          trace.reply();
          for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
          cancelAnimationFrame(trace.frame);
          return trace.states;
        }""")
    _, root_count, left, first, _ = frames[0]
    if left is None or not first or first.startswith("/scope_a/"):
        raise SmokeFailure(f"Presence probe did not start on a distinct root photo: {frames!r}")
    for folder, count, icon, photo, label in frames:
        retained = folder == "/" and count == root_count and photo == first
        entered = folder == "/scope_a" and count in ("", "2") and photo and photo.startswith("/scope_a/")
        expected = f"{count} viewing with edit access" if count else None
        matches = label and (expected in label if expected else "viewing" not in label)
        if not (retained or entered) or icon is None or abs(icon - left) > 1 or not matches or " editing" in label:
            raise SmokeFailure(f"Folder, decoded photo and viewer count diverged: {frames!r}")
    if frames[-1][:2] != ["/scope_a", "2"]:
        raise SmokeFailure(f"Late move reply replaced the newer viewer count: {frames!r}")
    _check_recent_edits(page)
    # Two different edits can use the same event number after a restart.
    # Both visible photos need a highlight on the first changed frame.
    highlights = page.evaluate("""async () => {
      const cards = [...document.querySelectorAll('.gallery-cell')];
      for (const cell of cards) window.__lensletSurfaceController.edit(decodeURIComponent(cell.id.slice(5)), '90');
      for (let i = 0; i < 6; i++) {
        await new Promise(requestAnimationFrame);
        const active = cards.filter(cell => cell.querySelector('.thumb-updated-ring'));
        if (active.length) return active.map(cell => decodeURIComponent(cell.id.slice(5)));
      }
      return [];
    }""")
    if len(set(highlights)) != 2 or not page.locator(".sync-indicator-button .lucide-users-round").count():
        raise SmokeFailure(f"Reviewer count or updated photos lost after event number reuse: {highlights!r}")
    return {"states": frames, "highlights": highlights}
