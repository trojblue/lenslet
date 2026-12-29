"""Request attribution helpers for the Inspector painted-frame probe."""

from __future__ import annotations

import json
import time
from typing import Any, Callable
from urllib.parse import parse_qs, quote, urlsplit

from scripts.browser.gui_jitter.inspector_frames import inspector_input_values
from scripts.browser.gui_jitter.shared import MILLISECONDS_PER_SECOND, wait_for_grid, wait_for_selectable_cell
from scripts.smoke_harness import SmokeFailure

TRACKED_REQUEST_PATHS = {"/item", "/item/detail", "/metadata"}
RequestIdentity = tuple[str, str, str]


class RequestEvidence:
    def __init__(self, page: Any, page_id: str) -> None:
        self.page_id = page_id
        self.phase = "setup"
        self.records: list[dict[str, str]] = []
        page.on("request", self._record)

    def _record(self, request: Any) -> None:
        parsed = urlsplit(request.url)
        if parsed.path not in TRACKED_REQUEST_PATHS:
            return
        request_path = parse_qs(parsed.query).get("path", [""])[0]
        self.records.append(
            {
                "page_id": self.page_id,
                "phase": self.phase,
                "method": request.method.upper(),
                "pathname": parsed.path,
                "path": request_path,
            }
        )

    def set_phase(self, phase: str) -> None:
        self.phase = phase

    def phase_records(self, phase: str) -> list[dict[str, str]]:
        return [record for record in self.records if record["phase"] == phase]

    def count(self, phase: str, *, method: str, pathname: str, path: str | None = None) -> int:
        return sum(
            1
            for record in self.phase_records(phase)
            if record["method"] == method
            and record["pathname"] == pathname
            and (path is None or record["path"] == path)
        )


def wait_for_request_count(
    page: Any,
    evidence: RequestEvidence,
    phase: str,
    *,
    method: str,
    pathname: str,
    expected: int,
    browser_timeout_ms: float,
) -> None:
    deadline = time.monotonic() + (browser_timeout_ms / MILLISECONDS_PER_SECOND)
    while time.monotonic() < deadline:
        if evidence.count(phase, method=method, pathname=pathname) >= expected:
            return
        page.wait_for_timeout(20)
    raise SmokeFailure(
        f"Timed out waiting for {expected} {method} {pathname} requests in {phase}; "
        f"observed {evidence.count(phase, method=method, pathname=pathname)}."
    )


def summarize_requests(evidence: RequestEvidence, phase: str) -> dict[str, Any]:
    records = evidence.phase_records(phase)
    counts: dict[str, int] = {}
    by_path: dict[str, dict[str, int]] = {}
    for record in records:
        key = f"{record['method']} {record['pathname']}"
        counts[key] = counts.get(key, 0) + 1
        path_counts = by_path.setdefault(record["path"], {})
        path_counts[key] = path_counts.get(key, 0) + 1
    return {
        "page_id": evidence.page_id,
        "phase": phase,
        "counts": counts,
        "by_path": by_path,
        "records": records,
    }


def request_attribution_violations(
    records: list[dict[str, str]],
    *,
    page_id: str,
    phase: str,
    allowed: set[RequestIdentity],
    exact_counts: dict[RequestIdentity, int] | None = None,
    max_counts: dict[RequestIdentity, int] | None = None,
) -> list[str]:
    """Fail closed when tracked requests cannot be assigned to the intended action."""

    violations: list[str] = []
    observed: dict[RequestIdentity, int] = {}
    for index, record in enumerate(records):
        if record.get("page_id") != page_id or record.get("phase") != phase:
            violations.append(
                f"request {index} has attribution {(record.get('page_id'), record.get('phase'))!r}; "
                f"expected {(page_id, phase)!r}"
            )
            continue
        identity = (
            str(record.get("method") or ""),
            str(record.get("pathname") or ""),
            str(record.get("path") or ""),
        )
        observed[identity] = observed.get(identity, 0) + 1
        if identity not in allowed:
            violations.append(f"request {index} has unexpected identity {identity!r}")

    for identity, expected in (exact_counts or {}).items():
        actual = observed.get(identity, 0)
        if actual != expected:
            violations.append(
                f"request identity {identity!r} occurred {actual} times instead of {expected}"
            )
    for identity, maximum in (max_counts or {}).items():
        actual = observed.get(identity, 0)
        if actual > maximum:
            violations.append(
                f"request identity {identity!r} occurred {actual} times; maximum is {maximum}"
            )
    return violations


def _rate_before_peer_events(page: Any, notes: str, tags: str) -> int:
    """A new rating must survive the peer edits that preceded its PATCH."""
    page.wait_for_function("""({notes, tags}) => delayedEdits.some(({data}) =>
        data.notes === notes && data.tags[0] === tags)""", arg={"notes": notes, "tags": tags})
    with page.expect_response(lambda r: r.request.method == "PATCH" and r.ok):
        page.get_by_role("button", name="4 stars", exact=True).click()
    page.wait_for_function("() => delayedEdits.some(({data}) => data.star === 4)")
    page.wait_for_function(
        """({notes, tags}) => document.querySelector('textarea[aria-label="Notes"]')?.value === notes
          && document.querySelector('input[aria-label="Tags"]')?.value === tags""",
        arg={"notes": notes, "tags": tags},
    )
    return page.evaluate("""async () => {
        const image = document.querySelector('.inspector-preview-image');
        const source = image.currentSrc;
        holdEdits = false;
        const queue = delayedEdits.splice(0);
        for (const edit of queue) {
          edit.deliver();
          for (let i = 0; i < 3; i++) {
            await new Promise(requestAnimationFrame);
            if (!document.querySelector('.rating-slot [aria-label="4 stars"][aria-pressed="true"]')
                || !image.isConnected || !image.naturalWidth || image.currentSrc !== source)
              throw Error('A delayed annotation replaced the newer rating or its photo');
          }
        }
        return queue.length;
    }""")


def exercise_remote_inspector_cache_sync(
    owner: Any,
    remote: Any,
    owner_requests: RequestEvidence,
    remote_requests: RequestEvidence,
    *,
    path: str,
    live_notes: str,
    live_tags: str,
    restore_notes: str,
    restore_tags: str,
    browser_timeout_ms: float,
) -> dict[str, Any]:
    selector = f'[id="cell-{quote(path, safe="")}"]'
    remote.add_init_script("""(() => {
      window.holdEdits = false;
      window.delayedEdits = [];
      window.EventSource = class extends EventSource {
        addEventListener(type, listener, options) {
          if (type !== 'item-updated') return super.addEventListener(type, listener, options);
          return super.addEventListener(type, event => {
            const deliver = () => listener(event);
            if (holdEdits) delayedEdits.push({ data: JSON.parse(event.data), deliver });
            else deliver();
          }, options);
        }
      };
    })()""")
    for page, evidence in ((owner, owner_requests), (remote, remote_requests)):
        draft = inspector_input_values(page)
        evidence.set_phase("draft_recovery")
        page.reload(wait_until="domcontentloaded")
        wait_for_grid(page, browser_timeout_ms)
        cell = page.locator(selector)
        wait_for_selectable_cell(cell)
        cell.click()
        page.wait_for_function(
            """(target) => {
              const panel = document.querySelector('[data-inspector-panel]');
              const image = document.querySelector('.inspector-preview-image');
              return panel?.getAttribute('data-inspector-presented-path') === target
                && image instanceof HTMLImageElement
                && image.complete
                && image.naturalWidth > 0;
            }""",
            arg=path,
            timeout=browser_timeout_ms,
        )
        # Both tabs deliberately left different unsaved drafts on this image.
        # Check their independent handoffs before starting the live edit phase.
        review = page.get_by_role("region", name="Changes to review")
        review.get_by_text("Recovered edits", exact=True).wait_for()
        fields = dict(zip(
            review.locator("dt").all_text_contents(), review.locator("dd").all_text_contents(), strict=True,
        ))
        if fields.get("Your notes") != draft["notes"] or fields.get("Your tags") != draft["tags"]:
            raise SmokeFailure(f"{evidence.page_id} lost its notes or tags on reload: {fields}")
        page.get_by_role("button", name="Discard edits", exact=True).press("Enter")
        review.wait_for(state="hidden")
        if evidence.count("draft_recovery", method="PATCH", pathname="/item"):
            raise SmokeFailure(f"{evidence.page_id} wrote a draft during recovery or discard")
    owner_requests.set_phase("remote_cache_sync")
    remote_requests.set_phase("remote_cache_sync")
    owner.locator('input[aria-label="Tags"]').fill(live_tags)
    owner.locator('textarea[aria-label="Notes"]').fill(live_notes)
    owner.locator('textarea[aria-label="Notes"]').blur()
    wait_for_request_count(
        owner,
        owner_requests,
        "remote_cache_sync",
        method="PATCH",
        pathname="/item",
        expected=2,
        browser_timeout_ms=browser_timeout_ms,
    )
    remote.wait_for_function(
        """({ notes, tags }) => {
          const panel = document.querySelector('[data-inspector-panel]');
          const notesInput = document.querySelector('textarea[aria-label="Notes"]');
          const tagsInput = document.querySelector('input[aria-label="Tags"]');
          return panel?.getAttribute('data-inspector-item-notes') === notes
            && notesInput?.value === notes
            && tagsInput?.value === tags;
        }""",
        arg={"notes": live_notes, "tags": live_tags},
        timeout=browser_timeout_ms,
    )
    owner_summary = summarize_requests(owner_requests, "remote_cache_sync")
    remote_summary = summarize_requests(remote_requests, "remote_cache_sync")
    violations = request_attribution_violations(
        owner_summary["records"],
        page_id="owner",
        phase="remote_cache_sync",
        allowed={("GET", "/item", path), ("PATCH", "/item", path)},
        exact_counts={("PATCH", "/item", path): 2},
        max_counts={("GET", "/item", path): 2},
    )
    violations.extend(request_attribution_violations(
        remote_summary["records"],
        page_id="remote",
        phase="remote_cache_sync",
        allowed=set(),
    ))
    owner_requests.set_phase("remote_cache_sync_cleanup")
    remote_requests.set_phase("remote_cache_sync_cleanup")
    remote.evaluate("window.holdEdits = true")
    owner.locator('input[aria-label="Tags"]').fill(restore_tags)
    owner.locator('textarea[aria-label="Notes"]').fill(restore_notes)
    owner.locator('textarea[aria-label="Notes"]').blur()
    delayed_updates = _rate_before_peer_events(remote, restore_notes, restore_tags)
    owner.locator('.rating-slot [aria-label="4 stars"][aria-pressed="true"]').wait_for()
    owner.get_by_role("button", name="4 stars", exact=True).press("3")
    owner.locator('.rating-slot [aria-label="3 stars"][aria-pressed="true"]:focus').wait_for()
    remote.locator('.rating-slot [aria-label="3 stars"][aria-pressed="true"]').wait_for()
    return {
        "delayed_updates": delayed_updates,
        "owner_requests": owner_summary,
        "remote_requests": remote_summary,
        "item_detail_notes": live_notes,
        "sidecar": {"notes": live_notes, "tags": live_tags},
        "violations": violations,
    }


def _resize_with_focused_note(page: Any, path: str) -> None:
    """A transient blur would commit the draft and turn the next digit into a rating."""
    viewport = page.viewport_size
    field = page.locator('textarea[aria-label="Notes"]')
    guard = field.evaluate_handle(
        """(field, path) => {
          const panel = field.closest('[data-inspector-panel]');
          const source = panel.querySelector('.inspector-preview-image')?.currentSrc;
          const draft = field.value;
          field.setSelectionRange(1, 4, 'backward');
          let failure, frame;
          const fail = reason => { failure ??= reason + ' at ' + innerWidth + '×' + innerHeight; };
          const blur = () => fail('Notes lost focus');
          field.addEventListener('blur', blur);
          function check() {
            const image = panel.querySelector('.inspector-preview-image');
            if (field !== document.activeElement || !field.offsetWidth || field.value !== draft ||
                field.selectionStart !== 1 || field.selectionEnd !== 4 || field.selectionDirection !== 'backward')
              fail('Notes lost the draft or selection');
            if (panel.dataset.inspectorPresentedPath !== path || !image?.naturalWidth || image.currentSrc !== source)
              fail('Notes lost the selected photo');
            frame = requestAnimationFrame(check);
          }
          check();
          return () => {
            cancelAnimationFrame(frame);
            field.removeEventListener('blur', blur);
            return failure;
          };
        }""",
        path,
    )
    try:
        for width, height in ((820, 668), (390, 710), (1040, 504), (1040, 710), (viewport["width"], viewport["height"])):
            page.set_viewport_size({"width": width, "height": height})
            page.evaluate("() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))")
            # A focused draft owns Escape in both docked and temporary panels.
            page.keyboard.press("Escape")
    finally:
        failure = guard.evaluate("finish => finish()")
        guard.dispose()
    if failure:
        raise SmokeFailure(failure)


def exercise_focused_note_navigation(
    page: Any,
    *,
    path: str,
    note: str,
    browser_timeout_ms: float,
) -> None:
    """Changing folder without first moving focus must save the original photo."""
    page.locator('textarea[aria-label="Notes"]').fill(note)
    _resize_with_focused_note(page, path)
    with page.expect_response(
        lambda response: response.request.method == "PATCH"
        and parse_qs(urlsplit(response.url).query).get("path") == [path]
        and response.request.post_data_json.get("set_notes") == note,
        timeout=browser_timeout_ms,
    ) as restore:
        page.evaluate("() => { location.hash = '#/scope_a'; }")
    if not restore.value.ok:
        raise SmokeFailure("Leaving the folder failed to save the focused note.")
    sibling = quote("/scope_a/scope_00.jpg", safe="")
    page.locator(f'[id="cell-{sibling}"]').wait_for(timeout=browser_timeout_ms)
    page.go_back()
    page.locator(f'[id="cell-{quote(path, safe="")}"]').click()


def _exercise_late_save_failure(page: Any, path: str, next_path: str) -> None:
    """A failed blur-save stays reachable even after dismissal and navigation."""
    writes: list[Any] = []

    def hold(route: Any) -> None:
        if route.request.method == "PATCH":
            writes.append(route)
        else:
            route.continue_()

    note = "unsaved note on previous image"
    page.route("**/item?*", hold)
    page.locator(f'[id="cell-{quote(path, safe="")}"]').click()
    page.get_by_role("textbox", name="Notes", exact=True).fill(note)
    with page.expect_request(lambda request: request.method == "PATCH"):
        page.locator(f'[id="cell-{quote(next_path, safe="")}"]').click()
    page.wait_for_function(
        """p => document.querySelector('[data-inspector-panel]')?.dataset.inspectorPresentedPath === p""",
        arg=next_path,
    )
    if len(writes) != 1 or parse_qs(urlsplit(writes[0].request.url).query).get("path") != [path]:
        raise SmokeFailure("A focused note did not save against its original image.")
    writes[0].fulfill(status=403, json={"detail": "forced late save failure"})
    page.get_by_role("button", name="Review", exact=True).wait_for()
    if path not in page.locator('[data-grid-top-action="true"]').inner_text():
        raise SmokeFailure("A late save failure did not identify the affected image.")
    page.get_by_role("button", name="Dismiss action status").press("Enter")
    page.locator('button[aria-label^="Sync status,"]').press("Enter")
    page.get_by_role("button", name=f"Review {path}", exact=True).press("Enter")
    review = page.get_by_role("region", name="Changes to review")
    review.wait_for()
    page.locator('[data-viewer-loading-state="ready"]').wait_for()
    if note not in review.inner_text() or not review.evaluate(
        """(element, p) => document.activeElement === element
          && element.closest('[data-inspector-panel]').dataset.inspectorPresentedPath === p
          && document.querySelector('[data-viewer-loading-state]').dataset.presentedPath === p""",
        path,
    ):
        raise SmokeFailure("Review lost the failed note, its focus or its image.")
    reviewed = page.url
    page.keyboard.press("ArrowRight")
    if page.url != reviewed or not review.evaluate("element => document.activeElement === element"):
        raise SmokeFailure("An arrow key in the review navigated the Viewer.")
    page.get_by_role("button", name="Discard edits").press("Enter")
    review.wait_for(state="hidden")
    if len(writes) != 1:
        raise SmokeFailure("Review repeated a failed write without a retry request.")


def _exercise_delayed_review(page: Any, base_url: str, timeout_ms: float) -> None:
    """Opening a failed bulk rating must keep its actions in view as metadata arrives."""
    page.goto(base_url, wait_until="domcontentloaded")
    wait_for_grid(page, timeout_ms)
    page.locator('button[aria-controls="sidebar-right"]').click()
    page.locator("[data-inspector-panel]").wait_for(state="hidden")
    metadata: list[Any] = []
    page.route("**/metadata?*", lambda route: metadata.append(route))

    def reject_rating(route: Any) -> None:
        if route.request.method == "PATCH":
            route.fulfill(status=403, json={"detail": "forced rating failure"})
        else:
            route.continue_()

    page.route("**/item?*", reject_rating)
    cells = page.get_by_role("gridcell")
    cells.first.click()
    cells.nth(6).click(modifiers=["Shift"])
    page.set_viewport_size({"width": 390, "height": 490})
    cells.first.press("5")
    notice = page.locator(".gallery-notice").filter(has_text="7 unsaved edits")
    notice.get_by_role("button", name="Review all", exact=True).press("Enter")
    review = page.get_by_role("region", name="Changes to review")
    review.get_by_role("button", name="7 images", exact=True).wait_for()
    trace = review.evaluate_handle("""owner => {
      const panel = owner.closest('[data-inspector-panel]');
      const controls = owner.closest('.notes-conflict');
      const top = controls.getBoundingClientRect().top;
      const result = { stable: true, loaded: false };
      const frame = () => {
        const r = controls.getBoundingClientRect(), bounds = panel.getBoundingClientRect();
        result.stable &&= document.activeElement === owner && Math.abs(r.top - top) <= 1
          && r.top >= bounds.top && r.bottom <= bounds.bottom;
        result.loaded = !!panel.querySelector('[data-inspector-section-id="compareMetadata"] table');
        if (!result.loaded) requestAnimationFrame(frame);
      };
      frame();
      return result;
    }""")
    page.unroute("**/metadata?*")
    for route in metadata:
        path = parse_qs(urlsplit(route.request.url).query)["path"][0]
        route.fulfill(json={"path": path, "format": "jpeg", "meta": {"prompt": path}})
    page.get_by_text("First 6 of 7 images", exact=True).wait_for()
    page.wait_for_function("trace => trace.loaded", arg=trace)
    if not metadata or not trace.json_value()["stable"]:
        raise SmokeFailure("The arriving metadata matrix displaced the focused rating review.")


def _exercise_bulk_draft_escape(page: Any) -> None:
    """Escape in a compact editor must leave the draft available to native Undo."""
    viewport = page.viewport_size
    page.get_by_role("textbox", name="Notes for selected items").focus()
    page.set_viewport_size({"width": 700, "height": 520})
    panel = page.get_by_role("dialog", name="Inspector")
    panel.wait_for()
    for label in ("Notes", "Tags"):
        editor = panel.get_by_role("textbox", name=f"{label} for selected items")
        original = editor.input_value()
        editor.press("ControlOrMeta+a")
        page.keyboard.insert_text("Unfinished")
        page.keyboard.press("Escape")
        if not editor.is_visible() or not editor.evaluate(
            "field => field === document.activeElement && field.value === 'Unfinished'"
        ):
            raise SmokeFailure(f"Escape left the {label} editor or changed its draft.")
        page.keyboard.press("ControlOrMeta+z")
        if editor.input_value() != original:
            raise SmokeFailure(f"Escape broke Undo in {label}.")
    page.set_viewport_size(viewport)


def exercise_inspector_conflict_regions(
    browser: Any,
    base_url: str,
    *,
    path: str,
    multi_paths: tuple[str, str],
    browser_timeout_ms: float,
    prepare_page: Callable[[Any, str, float], None],
) -> dict[str, Any]:
    context = browser.new_context(viewport={"width": 1280, "height": 900})
    page = context.new_page()
    page.set_default_timeout(browser_timeout_ms)
    shared = "Check the shadows near the mountains after training. " * 5
    local_notes = shared + "Recheck shadows."
    peer_notes = shared + "Issue resolved."
    current = {
        "v": 1,
        "tags": ["server-tag"],
        "notes": "",
        "version": 999,
        "updated_at": "",
        "updated_by": "conflict-probe",
    }

    rating_attempts: list[int | None] = []
    note_attempts: list[tuple[int, str]] = []

    def reject_patch(route: Any) -> None:
        parsed = urlsplit(route.request.url)
        request_path = parse_qs(parsed.query).get("path", [""])[0]
        if route.request.method.upper() == "PATCH" and parsed.path == "/item" and request_path == path:
            patch = route.request.post_data_json
            if "set_star" in patch:
                rating_attempts.append(patch["set_star"])
            if "set_notes" in patch:
                note_attempts.append((patch["base_version"], patch["set_notes"]))
            route.fulfill(
                status=409,
                content_type="application/json",
                body=json.dumps({"error": "version_conflict", "current": current}),
            )
            return
        route.continue_()

    sidecar_failures: list[str] = []
    bulk_requests: list[tuple[str, str]] = []

    def reject_multi_sidecar(route: Any) -> None:
        parsed = urlsplit(route.request.url)
        request_path = parse_qs(parsed.query).get("path", [""])[0]
        bulk_requests.append((route.request.method, request_path))
        if route.request.method == "PATCH":
            route.fulfill(status=403, json={"detail": "forced note failure"})
            return
        if (
            route.request.method.upper() == "GET"
            and parsed.path == "/item"
            and request_path == multi_paths[0]
        ):
            sidecar_failures.append(request_path)
            route.fulfill(
                status=500,
                content_type="application/json",
                body=json.dumps({"detail": "forced multi sidecar failure"}),
            )
            return
        route.continue_()

    def geometry() -> dict[str, Any]:
        return page.evaluate(
            """() => {
              const viewportRect = (element) => {
                const value = element.getBoundingClientRect();
                return { top: value.top, bottom: value.bottom, height: value.height };
              };
              const layoutRect = (element) => ({
                top: element.offsetTop,
                bottom: element.offsetTop + element.offsetHeight,
                height: element.offsetHeight,
              });
              const sections = Object.fromEntries(Array.from(
                document.querySelectorAll('[data-inspector-section-id]')
              ).map((section) => [section.getAttribute('data-inspector-section-id'), layoutRect(section)]));
              const slots = Object.fromEntries(Array.from(
                document.querySelectorAll('[data-inspector-conflict-slot]')
              ).map((slot) => {
                const bounds = slot.getBoundingClientRect();
                const controlsBounded = Array.from(slot.querySelectorAll('button')).every((button) => {
                  const control = button.getBoundingClientRect();
                  return control.top >= bounds.top - 1 && control.bottom <= bounds.bottom + 1;
                });
                return [slot.getAttribute('data-inspector-conflict-slot'), {
                  ...viewportRect(slot),
                  controlsBounded,
                  contentBounded: slot.scrollHeight <= slot.clientHeight + 1,
                }];
              }));
              return { sections, slots };
            }"""
        )

    try:
        prepare_page(page, base_url, browser_timeout_ms)
        cell = page.locator(f'[id="cell-{quote(path, safe="")}"]')
        wait_for_selectable_cell(cell)
        cell.click()
        page.wait_for_function(
            """(target) => document.querySelector('[data-inspector-panel]')
              ?.getAttribute('data-inspector-presented-path') === target""",
            arg=path,
            timeout=browser_timeout_ms,
        )
        # Let both panels settle at the narrowest width that supports them
        # docked together before measuring the conflict slots.
        page.set_viewport_size({"width": 901, "height": 900})
        panel = page.locator('[data-layout-mode="tablet"] [data-inspector-panel]')
        panel.wait_for(state="visible")
        panel_width = panel.bounding_box()["width"]
        baseline = geometry()
        # Earlier peer tests can leave five stars on this photo. Choose a
        # different rating so this is a conflict, never a legitimate rebase.
        five_stars = page.get_by_role("button", name="5 stars", exact=True)
        peer_rating = 3 if five_stars.get_attribute("aria-pressed") == "true" else 5
        current["star"] = peer_rating
        page.route("**/item?*", reject_patch)
        page.get_by_role("button", name="1 star", exact=True).click()
        page.get_by_text("Rating conflict.", exact=True).wait_for()
        rating_conflict = geometry()
        page.get_by_role("button", name="Keep mine 1 star", exact=True).wait_for()
        # The second click can land on a newly mounted star.
        page.get_by_role("button", name=f"Keep theirs {peer_rating} stars", exact=True).dblclick(delay=80)
        # The rating decision accepted version 999. Only a later change
        # to the note itself creates a second, independent conflict.
        current.update(notes=peer_notes, version=1000)
        page.locator('textarea[aria-label="Notes"]').fill(local_notes)
        page.locator('textarea[aria-label="Notes"]').blur()
        review = page.get_by_role("region", name="Changes to review")
        review.get_by_text("Conflicting edits", exact=True).wait_for()
        notes_conflict = geometry()
        violations: list[str] = []
        if note_attempts != [(999, local_notes)]:
            violations.append("the note did not use the revision accepted by the rating decision")
        review_edits = page.get_by_role("button", name="Review edits to rate", exact=True)
        review_edits.press("Enter")
        if not review.evaluate("element => document.activeElement === element"):
            violations.append("rating a blocked image did not focus its pending review")
        page.keyboard.press("ControlOrMeta+a")
        selected = page.locator("main[data-browse-shell]").get_attribute("data-selected-paths")
        if json.loads(selected) != [path]:
            raise SmokeFailure("Select all in a note review changed the gallery selection.")
        # Both endings must be readable before scrolling. Opening the full
        # text must preserve the exact strings and keep their owners visible.
        values = review.locator("dd")
        preview = values.all_text_contents()
        if (
            len(preview) != 2
            or not preview[0].endswith("Recheck shadows.")
            or not preview[1].endswith("Issue resolved.")
            or not review.evaluate("e => e.scrollHeight <= e.clientHeight + 1")
        ):
            violations.append("a shared opening obscured the competing notes")
        if not page.get_by_role("button", name="Keep mine", exact=True).is_visible():
            violations.append("the conflict did not offer to keep the local edit")
        review.get_by_role("button", name="Show full text").press("Enter")
        if values.all_text_contents() != [local_notes, peer_notes]:
            violations.append("expanding the conflict changed the text under review")
        if not review.evaluate("""e => {
          e.scrollTop = e.scrollHeight;
          const labels = [...e.querySelectorAll('dt')];
          return ['Your notes', 'Their notes'].every((name, index) => {
            const label = labels[index];
            if (label?.textContent !== name) return false;
            const r = label.getBoundingClientRect();
            return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === label;
          });
        }"""):
            violations.append("scrolling through competing notes lost their owners")
        for phase, snapshot in (("rating", rating_conflict), ("notes", notes_conflict)):
            if snapshot["sections"] != baseline["sections"]:
                violations.append(f"{phase} conflict shifted Inspector section geometry")
            for name, slot in snapshot["slots"].items():
                if not slot["controlsBounded"] or not slot["contentBounded"]:
                    violations.append(f"{phase} conflict overflowed the {name} slot")
        page.get_by_role("button", name="Keep theirs", exact=True).click()
        # A hidden Inspector must not be required to rate the focused photo.
        # Its recovery controls must still be reachable from the status line.
        current.update(star=None, version=1001)
        page.locator('button[aria-controls="sidebar-right"]').click()
        panel.wait_for(state="hidden")
        page.locator(f'[id="cell-{quote(path, safe="")}"]').press("4")
        page.get_by_role("button", name="Review", exact=True).press("Enter")
        keep_mine = page.get_by_role("button", name="Keep mine 4 stars", exact=True)
        keep_mine.wait_for()
        if not keep_mine.evaluate("button => document.activeElement === button"):
            violations.append("reviewing a keyboard rating did not focus its recovery action")
        # A second rating shortcut should reveal the unresolved edit, without
        # changing it or applying a new rating to any other selection.
        page.locator('button[aria-controls="sidebar-right"]').click()
        panel.wait_for(state="hidden")
        cell.press("5")
        keep_mine.wait_for()
        if not keep_mine.evaluate("button => document.activeElement === button"):
            violations.append("a blocked rating shortcut did not return focus to the original edit")
        page.get_by_role("button", name="Keep theirs Unrated", exact=True).focus()
        page.keyboard.down("Enter")
        first_star = page.get_by_role("button", name="1 star", exact=True)
        first_star.wait_for()
        page.keyboard.down("Enter")
        page.keyboard.up("Enter")
        if first_star.get_attribute("aria-pressed") != "false" or rating_attempts != [1, 4]:
            violations.append(f"repeating the conflict decision changed the rating or requests: {rating_attempts}")
        page.unroute("**/item?*", reject_patch)
        page.route("**/item?*", reject_multi_sidecar)
        page.set_viewport_size({"width": 1280, "height": 900})
        page.locator(f'[id="cell-{quote(multi_paths[0], safe="")}"]').click()
        deadline = time.monotonic() + (browser_timeout_ms / MILLISECONDS_PER_SECOND)
        while not sidecar_failures and time.monotonic() < deadline:
            page.wait_for_timeout(20)
        page.locator(f'[id="cell-{quote(multi_paths[1], safe="")}"]').click(
            modifiers=["Control"]
        )
        multi_notes = page.locator('textarea[aria-label="Notes for selected items"]')
        multi_notes.wait_for()
        page.wait_for_function(
            """() => {
              const panel = document.querySelector('[data-inspector-panel]');
              const input = document.querySelector('textarea[aria-label="Notes for selected items"]');
              return panel?.getAttribute('data-inspector-sidecar-state') === 'ready'
                && input instanceof HTMLTextAreaElement && !input.disabled;
            }""",
            timeout=browser_timeout_ms,
        )
        if not sidecar_failures:
            violations.append("multi-select did not exercise a failing first-item sidecar request")
        multi_notes_enabled = multi_notes.is_enabled()
        # The gallery already supplied both revisions, even though the
        # single-image Inspector could not load the first sidecar.
        bulk_requests.clear()
        _exercise_bulk_draft_escape(page)
        # Cross the first 1s retry of the failed single-image read. A fast
        # Escape/Undo sequence alone can finish before an orphaned retry.
        page.wait_for_timeout(1_100)
        if bulk_requests:
            raise SmokeFailure(f"Unexpected annotation requests before saving the group: {bulk_requests!r}")
        multi_notes.fill("Shared note")
        multi_notes.press("Control+s")
        page.get_by_role("region", name="Changes to review").get_by_text("2 images").wait_for()
        if not review_edits.is_visible():
            violations.append("rating remained available while the selection had blocked edits")
        if sorted(bulk_requests) != sorted(("PATCH", target) for target in multi_paths):
            violations.append(f"Expected one conditional note save per image, got {bulk_requests!r}")
        # Leave one failed image in a group. Its short path must expose the
        # distinguishing sequence number without needing a disclosure.
        extra = page.locator(f'[id="cell-{quote(path, safe="")}"]')
        first = page.locator(f'[id="cell-{quote(multi_paths[0], safe="")}"]')
        extra.click(modifiers=["Control"])
        first.click(modifiers=["Control"])
        owner = review.locator("[data-clamp]")
        owner.wait_for()
        if owner.text_content() != multi_paths[1] or owner.evaluate(
            """el => [el, ...el.querySelectorAll('span')].some(s => s.scrollWidth > s.clientWidth)"""
        ):
            violations.append("a short review path lost its image number")
        first.click(modifiers=["Control"])
        extra.click(modifiers=["Control"])
        review.get_by_text("2 images").wait_for()
        page.get_by_role("button", name="Discard 2 edits", exact=True).press("Enter")
        page.unroute("**/item?*", reject_multi_sidecar)
        _exercise_late_save_failure(page, path, multi_paths[1])
        _exercise_delayed_review(page, base_url, browser_timeout_ms)
        return {
            "width": panel_width,
            "baseline": baseline,
            "rating": rating_conflict,
            "notes": notes_conflict,
            "multi_sidecar": {
                "failed_paths": sidecar_failures,
                "notes_enabled": multi_notes_enabled,
            },
            "violations": violations,
        }
    finally:
        context.close()
