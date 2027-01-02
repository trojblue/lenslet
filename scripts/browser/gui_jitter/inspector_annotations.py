"""Shared edits while a compact Inspector and a read-only copy are both open."""

from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from typing import Any

from scripts.browser.gui_jitter.inspector_frames import _switch_image_column
from scripts.browser.gui_jitter.painted_frames import start_painted_frame_trace, stop_painted_frame_trace
from scripts.browser.gui_jitter.shared import set_peer_rating, wait_for_grid, wait_for_selectable_cell
from scripts.browser.waits import wait_for_animation_frames
from scripts.smoke_harness import SmokeFailure

_CELL = '[id="cell-%2Fsample_000.jpg"]'
_DRAWER = {
    "panel": "[data-inspector-panel]",
    "photo": ".inspector-preview-image",
    "filename": ".inspector-filename-copy",
    "close": '[data-side="right"] .sidebar-close',
}
_CONTROLS = {
    "notes": 'textarea[aria-label="Notes"]',
    "tags": 'input[aria-label="Tags"]',
    **{f"star{n}": f'.inspector-star-button[aria-keyshortcuts="{n}"]' for n in range(1, 6)},
}
_REVIEW = {
    "changes": '.notes-conflict [role="region"]',
    "save": ".notes-conflict .grid > button:first-child",
    "discard": ".notes-conflict .grid > button:last-child",
}


def _check_drawer_frame(rows: dict[str, Any], controls: dict[str, str]) -> None:
    if not all(row and row["visible"] for row in rows.values()):
        raise SmokeFailure("The compact drawer presented an incomplete photo, title or control")
    panel = rows["panel"]
    image = rows["photo"]["image"]
    rgb = image["rgb"]
    if (not image["complete"] or image["path"] != "/sample_000.jpg" or image["opacity"] != "1"
            or not rgb or max(abs(a - b) for a, b in zip(rgb, (32, 72, 144))) > 10
            or "sample_000.jpg" not in rows["filename"]["text"]):
        raise SmokeFailure(f"Compact Inspector presented the wrong photo or filename: {image}")
    photo, title, close, bounds = (rows[key]["rect"] for key in ("photo", "filename", "close", "panel"))
    if (photo["top"] < bounds["top"] or photo["left"] + photo["width"] > title["left"]
            or title["left"] + title["width"] > close["left"] or title["top"] < close["top"] - 1
            or title["top"] + title["height"] > close["top"] + close["height"] + 1):
        raise SmokeFailure(f"Preview, filename and Close came apart: {photo}, {title}, {close}")
    if panel["scrollTop"] == 0:
        for name in controls:
            box = rows[name]["rect"]
            if (rows[name]["attrs"]["disabled"] or box["top"] < photo["top"] + photo["height"]
                    or box["top"] + box["height"] > bounds["top"] + bounds["height"]):
                raise SmokeFailure(f"Compact drawer clipped or disabled {name}: {box}")


def _presented_frames(page: Any, controls: dict[str, str]) -> list[dict[str, Any]]:
    presented: list[dict[str, Any]] = []
    for frame in stop_painted_frame_trace(page)["frames"]:
        rows = frame["surfaces"]
        panel = rows["panel"]
        if not presented and not (panel and panel["attrs"]["data"].get("data-inspector-presented-path")):
            continue
        notice = rows.pop("notice", None)
        if notice and notice["visible"]:
            raise SmokeFailure("The floating reminder still covers the Inspector review")
        _check_drawer_frame(rows, controls)
        presented.append(rows)
    if not presented:
        raise SmokeFailure("Missing presented Inspector frames")
    return presented


def _open_drawer(
    page: Any, base_url: str, timeout_ms: float, *, direct: bool = False,
) -> list[dict[str, Any]]:
    if direct:
        # The linked photo is outside the filter. It has no grid row to
        # supply an initial revision when the Inspector reads disagree.
        page.goto(f"{base_url}?q=sample_001.jpg#!0/sample_000.jpg", wait_until="domcontentloaded")
        page.get_by_text("Outside results", exact=True).wait_for(state="attached")
    else:
        page.goto(f"{base_url}?sort=builtin:name:asc", wait_until="domcontentloaded")
        wait_for_grid(page, timeout_ms)
        cell = page.locator(_CELL)
        wait_for_selectable_cell(cell)
        cell.tap()
    start_painted_frame_trace(page, page_id="touch", phase="cold_drawer", selectors=_DRAWER | _CONTROLS)
    page.get_by_role("button", name="Open inspector", exact=True).tap()
    page.locator(".inspector-star-button").last.wait_for()
    wait_for_animation_frames(page, timeout_ms)
    panel = page.locator("[data-inspector-panel]")
    panel.evaluate("el => el.scrollTop = el.scrollHeight")
    wait_for_animation_frames(page, timeout_ms)
    frames = _presented_frames(page, _CONTROLS)
    if len(frames) < 3 or not any(rows["panel"]["scrollTop"] > 0 for rows in frames):
        raise SmokeFailure("Missing cold or scrolled drawer frames")
    panel.evaluate("el => el.scrollTop = 0")
    return frames


def _read_only(route: Any) -> None:
    health = route.fetch().json()
    health["can_write"] = False
    health["labels"]["enabled"] = False
    route.fulfill(json=health)


def _open_recovered_note(page: Any, timeout_ms: float, *, peer_note: str | None = None) -> None:
    phase = "recovered_conflict" if peer_note else "recovered_note"
    controls = _REVIEW | {
        "status": ".notes-review-heading > [role]",
        "scope": ".notes-review-scope",
        "mine_label": ".notes-conflict dl > div:first-child dt",
        "mine": ".notes-conflict dl > div:first-child dd",
    }
    expected = {
        "status": "Recovered edits", "scope": "Notes", "mine_label": "Your notes", "mine": "Unsent note",
        "save": "Save changes", "discard": "Discard edits",
    }
    if peer_note:
        controls.update({
            "peer_label": ".notes-conflict dl > div:nth-child(2) dt",
            "peer": ".notes-conflict dl > div:nth-child(2) dd",
        })
        expected.update({
            "status": "Conflicting edits", "peer_label": "Their notes", "peer": peer_note,
            "save": "Keep mine", "discard": "Keep theirs",
        })
    prompt = page.get_by_role("button", name="Review", exact=True)
    prompt.wait_for()
    if not peer_note:
        # Opening a photo manually must dismiss its reminder just like Review.
        page.locator(_CELL).tap()
    selectors = _DRAWER | controls | {"notice": ".gallery-notice[data-floating]"}
    start_painted_frame_trace(page, page_id="touch", phase=phase, selectors=selectors)
    if peer_note:
        prompt.press("Enter")
    else:
        page.get_by_role("button", name="Open inspector", exact=True).tap()
    page.locator(_REVIEW["changes"]).get_by_text("Unsent note", exact=True).wait_for()
    wait_for_animation_frames(page, timeout_ms)
    for index, rows in enumerate(_presented_frames(page, controls)):
        actual = {name: rows[name]["text"] for name in expected}
        if actual != expected:
            raise SmokeFailure(f"Wrong note comparison or actions in {phase} frame {index}: {actual}")
    if peer_note and not page.locator(_REVIEW["changes"]).evaluate("node => node === document.activeElement"):
        raise SmokeFailure("Review did not move keyboard focus to the note comparison")


def _leave_clean_fields(page: Any) -> None:
    # After a decision, keyboard navigation must be reachable again. Escape
    # during composition belongs to the input, even before its first change.
    for key in ("notes", "tags"):
        field = page.locator(_CONTROLS[key])
        original = field.input_value()
        field.focus()
        field.dispatch_event("keydown", {"key": "Escape", "isComposing": True})
        if not field.evaluate("el => el === document.activeElement"):
            raise SmokeFailure(f"Escape interrupted composition in {key}")
        field.press("Escape")
        if (not field.is_visible() or field.input_value() != original
                or field.evaluate("el => el === document.activeElement")):
            raise SmokeFailure(f"Escape did not leave just the clean {key} input")


def _current_rating(editor: Any) -> int | None:
    # Read the selection in one DOM snapshot. A peer can clear it between calls.
    selected = editor.locator('.inspector-star-button[aria-pressed="true"]').evaluate_all(
        "buttons => buttons.map(button => button.getAttribute('aria-keyshortcuts'))"
    )
    if not selected:
        return None
    key, = selected
    return int(key)


def _restore_rating(editor: Any, base_url: str, prior: int | None) -> None:
    set_peer_rating(editor, base_url, "/sample_000.jpg", prior)
    # The PATCH can finish before the editor receives its event.
    if prior is None:
        editor.locator('.inspector-star-button[aria-pressed="true"]').wait_for(state="detached")
    else:
        editor.locator(f'.inspector-star-button[aria-keyshortcuts="{prior}"][aria-pressed="true"]').wait_for()


def _rate_during_press(editor: Any, base_url: str, timeout_ms: float) -> None:
    """The other reviewer shouldn't turn a pending rating into Clear."""
    prior = _current_rating(editor)
    target = 4 if prior == 5 else 5
    selector = _CONTROLS[f"star{target}"]
    button = editor.locator(selector)
    button.hover()
    editor.mouse.down()
    try:
        try:
            set_peer_rating(editor, base_url, "/sample_000.jpg", target)
            editor.locator(f'{selector}[aria-pressed="true"]').wait_for()
        finally:
            editor.mouse.up()
        wait_for_animation_frames(editor, timeout_ms)
        if button.get_attribute("aria-pressed") != "true":
            raise SmokeFailure("A peer rating turned an in-progress star press into Clear")
    finally:
        _restore_rating(editor, base_url, prior)


def _recover_note(editor: Any, peer: Any, base_url: str, timeout_ms: float) -> None:
    """Reload a draft, then let a second reviewer change the same field."""
    writes: list[str] = []

    def record(request: Any) -> None:
        if request.method == "PATCH":
            writes.append(request.url)

    def reload_with_draft() -> None:
        editor.once("dialog", lambda dialog: dialog.accept())
        with editor.expect_event("dialog", predicate=lambda dialog: dialog.type == "beforeunload"):
            editor.reload(wait_until="domcontentloaded")
        wait_for_grid(editor, timeout_ms)

    editor.on("request", record)
    try:
        notes = editor.locator(_CONTROLS["notes"])
        notes.fill("Unsent note")
        reload_with_draft()
        _open_recovered_note(editor, timeout_ms)
        # Leave the draft undecided. A peer edit before the next inspection
        # must open directly on both current values, without a trial save.
        editor.locator(_DRAWER["close"]).tap()
        editor.locator(_DRAWER["panel"]).wait_for(state="hidden")
        wait_for_grid(editor, timeout_ms)
        reload_with_draft()
        editor.get_by_role("button", name="Review", exact=True).wait_for()
        wait_for_selectable_cell(peer.locator(_CELL))
        peer.locator(_CELL).click()
        peer_notes = peer.locator(_CONTROLS["notes"])
        peer_notes.fill("Peer note")
        with peer.expect_response(lambda res: res.request.method == "PATCH" and res.ok):
            peer_notes.press("Control+s")

        _open_recovered_note(editor, timeout_ms, peer_note="Peer note")
        changes = editor.get_by_role("region", name="Changes to review")
        # If the peer revises the note during Space, releasing it must
        # leave that new decision open and issue no write.
        editor.get_by_role("button", name="Keep mine", exact=True).focus()
        editor.keyboard.down("Space")
        try:
            peer_notes.fill("Next note")
            peer_notes.press("Control+s")
            changes.get_by_text("Next note", exact=True).wait_for()
        finally:
            editor.keyboard.up("Space")
        wait_for_animation_frames(editor, timeout_ms)
        if not changes.is_visible() or writes:
            raise SmokeFailure("A held key approved a different version of the peer's note")
        editor.get_by_role("button", name="Keep theirs", exact=True).tap()
        editor.wait_for_function('s => document.querySelector(s)?.value === "Next note"', arg=_CONTROLS["notes"])
        _leave_clean_fields(editor)
        _rate_during_press(editor, base_url, timeout_ms)
        if writes:
            raise SmokeFailure(f"Reloaded draft wrote over a peer's note: {writes}")
    finally:
        editor.remove_listener("request", record)


def _review_late_rating(editor: Any, peer: Any, base_url: str, timeout_ms: float) -> None:
    """A second field can join a decision while both reviewers are reading long notes."""
    pending: list[Any] = []

    def hold(route: Any) -> None:
        if route.request.method == "PATCH":
            pending.append(route)
        else:
            route.continue_()

    prior = _current_rating(editor)
    mine, theirs = [value for value in (3, 5, 4) if value != prior][:2]
    editor.route("**/item?*", hold)
    try:
        notes = editor.locator(_CONTROLS["notes"])
        notes.fill("Keep. " + "Check the shadows. " * 20)
        with editor.expect_request(lambda request: request.method == "PATCH"):
            notes.press("Control+s")
        editor.locator(_CONTROLS[f"star{mine}"]).tap()
        remote = peer.locator(_CONTROLS["notes"])
        remote.fill("Skip. " + "Check the shadows. " * 20)
        with peer.expect_response(lambda response: response.request.method == "PATCH" and response.ok):
            remote.press("Control+s")
        pending[0].continue_()
        review = editor.locator(_REVIEW["changes"])
        review.get_by_text("Their notes", exact=True).wait_for()
        review.evaluate("""e => {
          e.closest('.notes-conflict').scrollIntoView({block:'center'})
          e.scrollTop = e.scrollHeight
        }""")
        selectors = _DRAWER | _REVIEW | {"scope": ".notes-review-scope"}
        start_painted_frame_trace(editor, page_id="touch", phase="late_rating", selectors=selectors)
        # Firefox with a touch screen can deliver a mouse click without pointerdown.
        keep = editor.get_by_role("button", name="Keep mine", exact=True)
        keep.dispatch_event("mousedown", {"detail": 1})
        set_peer_rating(editor, base_url, "/sample_000.jpg", theirs)
        review.get_by_text("Their rating", exact=True).wait_for()
        keep.dispatch_event("mouseup", {"detail": 1})
        keep.dispatch_event("click", {"detail": 1})
        wait_for_animation_frames(editor, timeout_ms)
        frames = _presented_frames(editor, _REVIEW)
        for rows in frames:
            label = "Notes and rating" if "Their rating" in rows["changes"]["text"] else "Notes"
            scope, region = rows["scope"], rows["changes"]["rect"]
            if (not scope or not scope["visible"] or scope["text"] != label
                    or scope["rect"]["top"] < region["top"] + region["height"]
                    or scope["rect"]["top"] + scope["rect"]["height"] > rows["save"]["rect"]["top"]):
                raise SmokeFailure("A late rating changed the decision without a visible field summary")
        if frames[-1]["scope"]["text"] != "Notes and rating" or len(pending) != 1:
            raise SmokeFailure("A held mouse click approved a new rating")
        editor.get_by_role("button", name="Keep theirs", exact=True).tap()
        review.wait_for(state="hidden")
        if len(pending) != 1:
            raise SmokeFailure("Keeping the peer's notes and rating proposed a new edit")
    finally:
        editor.unroute("**/item?*", hold)
        _restore_rating(editor, base_url, prior)


def _peer_edits(editor: Any, reader: Any, timeout_ms: float) -> None:
    notes = editor.get_by_role("textbox", name="Notes", exact=True)
    tags = editor.get_by_role("textbox", name="Tags", exact=True)
    tags.fill("long-label-" * 10)
    tags.press("Enter")
    notes.fill("First edit")
    notes.press("Control+s")
    reader.route("**/health*", _read_only)
    reader.reload(wait_until="domcontentloaded")
    wait_for_grid(reader, timeout_ms)
    cell = reader.locator(_CELL)
    wait_for_selectable_cell(cell)
    cell.click()
    reader.evaluate("""() => {
      Object.defineProperty(navigator, 'clipboard', {value: {writeText(value) {
        window.copiedText = value;
        return new Promise((resolve, reject) => {
          window.completeCopy = resolve;
          window.denyCopy = reject;
        });
      }}});
    }""")
    row = reader.locator('[data-inspector-row-id="notes"]')
    row.get_by_text("First edit", exact=True).wait_for()
    row.locator('[role="button"]').press("Enter")
    reader.wait_for_function("window.copiedText === 'First edit'")
    notes.fill("Second edit")
    notes.press("Control+s")
    row.get_by_text("Second edit", exact=True).wait_for()
    reader.evaluate("completeCopy()")
    wait_for_animation_frames(reader, timeout_ms)
    if row.locator(".inspector-copied").count() or row.get_by_role("status").text_content():
        raise SmokeFailure("A read-only note claimed a peer's newer edit had been copied")
    notes.fill("")
    notes.press("Control+s")
    reader.locator(".inspector-annotations:focus").wait_for()
    reader.get_by_role("button", name="Show full Tags").focus()
    tags.fill("teal")
    tags.press("Enter")
    reader.locator('[aria-label="Copy Tags"]:focus').wait_for()
    reader.keyboard.press("Enter")
    reader.wait_for_function("window.copiedText === 'teal'")
    reader.evaluate("denyCopy()")
    reader.locator(".inspector-copy-fallback textarea:focus").wait_for()
    tags.fill("")
    tags.press("Enter")
    reader.get_by_text("No notes or tags", exact=True).wait_for()
    reader.keyboard.press("Escape")
    reader.locator(".inspector-section-message:focus").wait_for()


def _peer_column(page: Any, base_url: str, name: str) -> None:
    origin = base_url.rstrip("/")
    changed = page.request.post(
        f"{origin}/table/source-column", headers={"Origin": origin}, data={"source_column": name},
    )
    if not changed.ok or changed.json()["current"] != name:
        raise SmokeFailure(f"Could not switch the shared image column to {name!r}")
    page.wait_for_function("id => history.state?.imageColumnId === id", arg=changed.json()["source_column_id"])


def _check_other_column(page: Any, timeout_ms: float) -> None:
    selectors = {"panel": _DRAWER["panel"], "photo": _DRAWER["photo"], "notes": _CONTROLS["notes"], **_REVIEW}
    start_painted_frame_trace(page, page_id="column", phase="other_photo", selectors=selectors)
    cell = page.locator('[id="cell-%2Fquick_01_meta.png"]')
    wait_for_selectable_cell(cell)
    cell.click()
    page.locator(_CONTROLS["notes"]).wait_for()
    wait_for_animation_frames(page, timeout_ms)
    presented = 0
    for frame in stop_painted_frame_trace(page)["frames"]:
        rows = frame["surfaces"]
        if any(rows[action] for action in _REVIEW):
            raise SmokeFailure("Another column offered to save the first photo's draft")
        panel = rows["panel"]
        if not panel or not panel["attrs"]["data"].get("data-inspector-presented-path"):
            continue
        presented += 1
        photo = (rows["photo"] or {}).get("image") or {}
        rgb = photo.get("rgb")
        if (not rgb or max(abs(a - b) for a, b in zip(rgb, (188, 42, 116))) > 10
                or photo["path"] != "/quick_01_meta.png" or photo["opacity"] != "1"
                or (rows["notes"] or {}).get("value") != "notes-01_meta"):
            raise SmokeFailure(f"Another column showed the wrong photo or note: {rgb}, {rows['notes']}")
    if not presented or page.get_by_role("button", name="Review", exact=True).count():
        raise SmokeFailure("A draft must be reviewable only in its image column")


def _check_column_sync(page: Any) -> None:
    """A floating mobile reminder must not cover the Sync panel that explains it."""
    size = page.viewport_size
    page.set_viewport_size({"width": 390, "height": 844})
    page.locator(".gallery-notice[data-floating]").wait_for()
    page.evaluate("""() => {
      const check = window.columnSync = {frames: 0}
      const sample = () => {
        const card = document.querySelector('.sync-indicator-card')
        const title = card?.querySelector('strong')?.getBoundingClientRect()
        if (title?.height) {
          check.frames++
          if (!card.contains(document.elementFromPoint(title.left + 4, title.top + 8))) {
            check.covered = check.frames
          }
        }
        if (check.frames < 3) requestAnimationFrame(sample)
      }
      requestAnimationFrame(sample)
    }""")
    page.locator(".sync-indicator-button").tap()
    card = page.get_by_role("dialog", name="Sync status")
    page.wait_for_function("() => columnSync.frames === 3")
    if (page.evaluate("columnSync.covered") or "source" not in card.inner_text()
            or card.get_by_role("button", name="Review").count()):
        raise SmokeFailure("Sync must identify the draft's column and withhold review until its return")
    page.keyboard.press("Escape")
    page.set_viewport_size(size)


def _withdrawn_submission(page: Any, base_url: str, timeout_ms: float) -> None:
    """A discarded edit reaches the server after the photo's column returns."""
    pending: list[Any] = []

    def hold(route: Any) -> None:
        if route.request.method == "PATCH":
            pending.append(route)
        else:
            route.continue_()

    page.route("**/item?*", hold)
    notes = page.locator(_CONTROLS["notes"])
    notes.fill("Withdraw this edit")
    with page.expect_request(lambda request: request.method == "PATCH"):
        notes.press("Control+Enter")
    wait_for_animation_frames(page, timeout_ms)
    if len(pending) != 1:
        raise SmokeFailure("Expected one submitted note before the column change")
    try:
        _peer_column(page, base_url, "source_alt")
        _check_other_column(page, timeout_ms)
    finally:
        _peer_column(page, base_url, "source")
    page.get_by_role("button", name="Review", exact=True).click()
    page.locator(_REVIEW["changes"]).get_by_text("Withdraw this edit", exact=True).wait_for()
    page.get_by_role("button", name="Discard edits", exact=True).click()
    notes.fill("Next draft")
    # Review opens the Viewer with the editor docked alongside it.
    selectors = {
        "notes": _CONTROLS["notes"] + ":focus:enabled",
        "tags": _CONTROLS["tags"] + ":enabled",
        "filename": _DRAWER["filename"],
        "photo": 'img[data-viewer-image][data-current-path="/quick_01_meta.png"]:not([aria-hidden])',
    }
    page.locator(selectors["photo"]).first.wait_for()
    tags = page.locator(selectors["tags"]).input_value()
    start_painted_frame_trace(page, page_id="column", phase="late_submission", selectors=selectors)
    with page.expect_response(lambda response: response.request.method == "PATCH") as reply:
        pending[0].continue_()
    wait_for_animation_frames(page, timeout_ms)
    frames = stop_painted_frame_trace(page)["frames"]
    if (reply.value.status != 409 or reply.value.json().get("detail") != "image_column_changed"
            or len(pending) != 1 or not frames):
        raise SmokeFailure("The withdrawn submission must be rejected without committing the next draft")
    _check_withdrawal_frames(frames, tags)
    saved = page.request.get(f"{base_url.rstrip('/')}/item", params={"path": "/quick_01_meta.png"})
    if not saved.ok or saved.json()["notes"] != "notes-01_meta":
        raise SmokeFailure("The discarded note reached the server after its column returned")


def _check_withdrawal_frames(frames: list[dict[str, Any]], tags: str) -> None:
    for index, frame in enumerate(frames):
        rows = frame["surfaces"]
        image = (rows["photo"] or {}).get("image") or {}
        rgb = image.get("rgb")
        missing = [key for key, row in rows.items() if not row or not row["visible"]]
        if (missing or rows["notes"]["value"] != "Next draft" or rows["tags"]["value"] != tags
                or "quick_01_meta.png" not in rows["filename"]["text"]
                or image.get("opacity") != "1" or not image.get("complete")
                or not rgb or max(abs(a - b) for a, b in zip(rgb, (36, 126, 74))) > 10):
            raise SmokeFailure(
                f"A late rejection disturbed the current draft or photo in frame {index}: "
                f"missing={missing}, notes={(rows['notes'] or {}).get('value')}, rgb={rgb}"
            )


def _column_draft(browser: Any, base_url: str, timeout_ms: float) -> None:
    """A peer switches while typing. Reopen the same path, reload and return via Settings."""
    page = browser.new_page(viewport={"width": 1366, "height": 768}, has_touch=True)
    page.set_default_timeout(timeout_ms)
    writes: list[str] = []
    page.on("request", lambda r: writes.append(r.url) if r.method == "PATCH" else None)
    try:
        page.goto(f"{base_url}?sort=builtin:name:asc", wait_until="domcontentloaded")
        cell = page.locator('[id="cell-%2Fquick_01_meta.png"]')
        wait_for_selectable_cell(cell)
        cell.click()
        original = page.evaluate("history.state.imageColumnId")
        page.locator(_CONTROLS["notes"]).fill("Green photo only")
        try:
            _peer_column(page, base_url, "source_alt")
            _check_other_column(page, timeout_ms)
            page.once("dialog", lambda dialog: dialog.accept())
            page.reload(wait_until="domcontentloaded")
            wait_for_grid(page, timeout_ms)
            _check_other_column(page, timeout_ms)
            _check_column_sync(page)
            _switch_image_column(page, "source")
            page.keyboard.press("Escape")
            page.wait_for_function("id => history.state?.imageColumnId === id", arg=original)
        finally:
            # The image column is shared by the rest of the live fixture.
            if page.evaluate("history.state?.imageColumnId") != original:
                _peer_column(page, base_url, "source")
        page.get_by_role("button", name="Review", exact=True).click()
        page.locator(_REVIEW["changes"]).get_by_text("Green photo only", exact=True).wait_for()
        page.get_by_role("button", name="Discard edits", exact=True).click()
        page.wait_for_function('s => document.querySelector(s)?.value === "notes-01_meta"', arg=_CONTROLS["notes"])
        if writes:
            raise SmokeFailure(f"An image column switch committed an unsubmitted draft: {writes}")
        _withdrawn_submission(page, base_url, timeout_ms)
    finally:
        page.close()


def _select_group(page: Any, paths: list[str]) -> None:
    for index, path in enumerate(paths):
        cell = page.locator(f'[id="cell-%2F{path[1:]}"]')
        wait_for_selectable_cell(cell)
        cell.click(modifiers=["Control"] if index else [])


def _interrupt_group(page: Any, paths: list[str], draft: str, timeout_ms: float) -> None:
    _select_group(page, paths)
    page.get_by_label("Notes for selected items").fill(draft)
    page.once("dialog", lambda dialog: dialog.accept())
    page.reload(wait_until="domcontentloaded")
    wait_for_grid(page, timeout_ms)


def _recover_group(page: Any, base_url: str, timeout_ms: float) -> None:
    """The notice, the full path list and both decisions must agree after reload."""
    writes: list[str] = []
    page.on("request", lambda req: writes.append(req.url) if req.method == "PATCH" else None)
    page.goto(f"{base_url}?sort=builtin:name:asc", wait_until="domcontentloaded")
    wait_for_grid(page, timeout_ms)
    paths = ["/sample_001.jpg", "/sample_002.jpg"]
    draft = "Check the horizon"
    _interrupt_group(page, paths, draft, timeout_ms)
    page.set_viewport_size({"width": 640, "height": 420})
    notice = page.locator(".gallery-notice").filter(has_text="2 recovered edits")
    notice.get_by_role("button", name="Review all", exact=True).wait_for()
    selectors = _REVIEW | {"value": ".notes-conflict dd", "group": ".notes-context"}
    start_painted_frame_trace(page, page_id="touch", phase="recovered_group", selectors=selectors)
    notice.get_by_role("button", name="Review all", exact=True).tap()
    review = page.locator(_REVIEW["changes"])
    review.get_by_text(draft, exact=True).wait_for()
    wait_for_animation_frames(page, timeout_ms)
    frames = [row["surfaces"] for row in stop_painted_frame_trace(page)["frames"]]
    painted = [frame for frame in frames if frame["changes"] and frame["changes"]["visible"]]
    expected = {"group": "2 images", "value": draft, "save": "Save 2 edits", "discard": "Discard 2 edits"}
    if not painted or any(
        not frame[name] or frame[name]["text"] != text for frame in painted for name, text in expected.items()
    ):
        raise SmokeFailure("A group review painted incomplete edits or actions for a different scope")
    if not review.evaluate("""el => {
        const row = el.querySelector('dd').getBoundingClientRect()
        return el === document.activeElement && row.bottom <= el.getBoundingClientRect().bottom + 1
    }"""):
        raise SmokeFailure("The recovered group opened with a clipped or unfocused draft")
    disclosure = review.get_by_role("button", name="2 images")
    disclosure.press("Enter")
    if sorted(review.locator("li").all_text_contents()) != paths:
        raise SmokeFailure("The group review identified the wrong images")
    disclosure.tap()
    page.get_by_role("button", name="Discard 2 edits", exact=True).tap()
    review.wait_for(state="hidden")

    # After a remount browsers can deliver two separate single clicks.
    # Only the group whose note was visible may be discarded.
    page.set_viewport_size({"width": 1280, "height": 800})
    other = ["/sample_003.jpg", "/sample_004.jpg"]
    drafts = {draft, "Check the contrast"}
    _interrupt_group(page, paths, draft, timeout_ms)
    _interrupt_group(page, other, "Check the contrast", timeout_ms)
    _select_group(page, paths + other)
    discard = page.get_by_role("button", name="Discard 2 edits", exact=True)
    discard.wait_for()
    page.locator(".notes-review-scope").get_by_text("2 more edits", exact=True).wait_for()
    drafts.remove(review.locator("dd").first.inner_text())
    point = discard.evaluate("""e => {
        const r = e.getBoundingClientRect()
        return [r.x + r.width / 2, r.y + r.height / 2]
    }""")
    page.mouse.click(*point)
    page.mouse.click(*point)
    if (not discard.is_visible() or review.locator("dd").first.inner_text() not in drafts
            or page.locator(".notes-review-scope").inner_text() != "Notes"):
        raise SmokeFailure("A second click discarded an unseen recovered group")
    discard.press("Enter")
    review.wait_for(state="hidden")
    if writes:
        raise SmokeFailure(f"Reviewing or discarding the recovered group issued writes: {writes}")


@contextmanager
def _compact_editor(browser: Any, timeout_ms: float) -> Iterator[Any]:
    editor = browser.new_page(viewport={"width": 640, "height": 420}, has_touch=True)
    try:
        editor.set_default_timeout(timeout_ms)
        yield editor
    finally:
        editor.close()


def _newer_detail(route: Any) -> None:
    # A save between the two reads, before the event stream catches up.
    detail = route.fetch().json()
    detail.update(version=detail["version"] + 1, notes="Peer note", tags=["checked"], star=3)
    route.fulfill(json=detail)


def exercise_annotation_actions(browser: Any, reader: Any, base_url: str, timeout_ms: float) -> int:
    for direct in (False, True):
        with _compact_editor(browser, timeout_ms) as observer:
            observer.route("**/item/detail?*", _newer_detail)
            frames = _open_drawer(observer, base_url, timeout_ms, direct=direct)
            for frame in frames:
                if (frame["notes"]["value"] != "Peer note" or frame["tags"]["value"] != "checked"
                        or frame["star3"]["attrs"]["ariaPressed"] != "true"):
                    raise SmokeFailure(f"Inspector mixed revisions on open (direct={direct})")

    with _compact_editor(browser, timeout_ms) as editor:
        frames = _open_drawer(editor, base_url, timeout_ms)
        _recover_note(editor, reader, base_url, timeout_ms)
        _review_late_rating(editor, reader, base_url, timeout_ms)
        _peer_edits(editor, reader, timeout_ms)
        _column_draft(browser, base_url, timeout_ms)
        editor.set_viewport_size({"width": 1280, "height": 800})
        _recover_group(editor, base_url, timeout_ms)
        return len(frames)
