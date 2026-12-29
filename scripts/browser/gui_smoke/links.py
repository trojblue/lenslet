"""Copy gallery links and open the pasted addresses in fresh tabs."""

from __future__ import annotations

from ipaddress import IPv6Address, ip_address
from typing import TYPE_CHECKING
from urllib.parse import urlencode, urlsplit

from scripts.browser.waits import wait_for_grid_selection_count
from scripts.smoke_harness import SmokeFailure

if TYPE_CHECKING:
    from playwright.sync_api import Browser, BrowserContext, Page, Route


def _device_only(page: Page) -> bool:
    host = (urlsplit(page.url).hostname or "").removesuffix(".")
    try:
        address = ip_address(host)
    except ValueError:
        return host == "localhost" or host.endswith(".localhost")
    if isinstance(address, IPv6Address) and address.ipv4_mapped:
        address = address.ipv4_mapped
    return address.is_loopback or address.is_unspecified


def _check_copy_confirmation(page: Page, kind: str) -> None:
    message = "Link copied for this device only" if _device_only(page) else f"{kind} link copied"
    page.get_by_role("status").filter(has_text=message).wait_for(state="attached")
    copied = page.get_by_role("menuitem", name=message, exact=True)
    if not copied.evaluate("e => e === document.activeElement"):
        raise SmokeFailure(f"Copying the {kind.lower()} link moved focus to a different command.")


def _open_pasted_link(context: BrowserContext, expected: str, *, narrow: bool = False) -> Page:
    page = context.new_page()
    if narrow:
        page.set_viewport_size({"width": 770, "height": 630})
    page.set_content("<textarea></textarea>")
    field = page.get_by_role("textbox")
    field.press("ControlOrMeta+v")
    address = field.input_value()
    # Never navigate to or print unexpected clipboard contents.
    if address != expected:
        raise SmokeFailure("The pasted link did not preserve just the requested path and sort.")
    page.goto(address, wait_until="domcontentloaded")
    return page


def _check_search_shortcuts(page: Page, timeout_ms: float) -> None:
    # A linked query displays its text without asking for focus. Once a
    # photo is selected, losing slash would select and rate every result.
    writes: list[str] = []

    def guard(route: Route) -> None:
        if route.request.method == "PATCH":
            writes.append(route.request.url)
            route.abort()
        else:
            route.fallback()

    page.route("**/item**", guard)
    field = page.get_by_role("textbox", name="Search filename, tags, notes")
    original = field.input_value()
    if field.evaluate("e => e === document.activeElement"):
        raise SmokeFailure("Opening a shared search grabbed keyboard focus.")

    # The compact selection toggle keeps keyboard focus. Select all must
    # target every match, including those outside the rendered grid window.
    select = page.get_by_role("button", name="Select", exact=True)
    select.click()
    page.keyboard.press("ControlOrMeta+a")
    clear = page.get_by_role("button", name="Clear selection, 100 selected", exact=True)
    clear.wait_for()
    done = page.get_by_role("button", name="Done", exact=True, pressed=True)
    if not done.evaluate("e => e === document.activeElement && !window.getSelection().toString()"):
        raise SmokeFailure("Select all lost focus or highlighted the page text.")
    page.keyboard.press("Escape")
    clear.wait_for(state="hidden")
    done.wait_for()
    page.keyboard.press("Escape")
    select.wait_for()

    page.get_by_role("gridcell").first.click()
    wait_for_grid_selection_count(page, 1, timeout_ms)
    page.keyboard.press("/")
    page.keyboard.press("ControlOrMeta+a")
    if page.locator('[role="gridcell"][aria-selected="true"]').count() != 1:
        raise SmokeFailure("Select all changed the photo selection while editing search.")
    page.keyboard.press("2")
    if not field.evaluate("e => e === document.activeElement && e.value === '2'"):
        raise SmokeFailure("Slash did not direct Select all and the next digit to search.")

    field.fill(original)
    field.evaluate("e => e.setSelectionRange(1, 4, 'backward')")
    for width in (907, 897, 481, 480, 640):
        control = "search-mobile" if width <= 480 else "search-desktop"
        page.set_viewport_size({"width": width, "height": 630})
        page.locator(f'[data-toolbar-control="{control}"]').wait_for()
        if not field.evaluate(
            """(e, value) => e === document.activeElement && e.value === value
                && e.selectionStart === 1 && e.selectionEnd === 4 && e.selectionDirection === 'backward'""",
            original,
        ):
            raise SmokeFailure(f"Resizing to {width}px interrupted the search edit.")
    page.keyboard.press("3")
    if writes or field.input_value() != original[:1] + "3" + original[4:]:
        raise SmokeFailure("Editing search attempted to change an image or lost the selected text.")


def _check_current_folder_navigation(page: Page) -> None:
    # A viewer and its grid have the same folder but distinct history entries.
    grid_url = page.url
    photo = page.locator('img[data-viewer-image="preview"][data-current-path="/alpha/alpha_0000.jpg"]')
    selected = page.locator('[id="cell-%2Falpha%2Falpha_0000.jpg"][aria-selected="true"]')
    page.get_by_role("gridcell").first.press("Enter")
    photo.wait_for()
    page.locator('[role="treeitem"][data-path="/alpha"]').press("Enter")
    selected.wait_for()
    if page.url != grid_url or page.evaluate("Boolean(history.state?.viewer)"):
        raise SmokeFailure("Returning to the current folder left the photo in the address.")
    # Returning without changing the filter must not replace the next search.
    page.get_by_role("textbox", name="Search filename, tags, notes").fill("alpha_0000.jpg")
    page.locator('[role="grid"][data-grid-loaded-count="1"]').wait_for()
    page.go_back()
    if page.url != grid_url:
        raise SmokeFailure("Searching after leaving the viewer overwrote the folder history.")
    page.go_back()
    photo.wait_for()
    page.go_forward()
    selected.wait_for()
    if page.url != grid_url:
        raise SmokeFailure("Forward did not restore the same ordered folder.")


def _check_warm_image_link(page: Page, ordered: str) -> None:
    # A fragment pasted into an already loaded ancestor must enter the linked
    # image's own folder, even when it lies beyond the first thousand results.
    page.goto(f"{ordered}#/")
    page.get_by_role("heading", name="All images", exact=True).wait_for()
    page.locator('[role="grid"][data-grid-presentation-phase="steady"]').wait_for()
    time_origin = page.evaluate("performance.timeOrigin")
    path = "/alpha/alpha_1599.jpg"
    page.goto(f"{ordered}#!{path}")
    page.wait_for_function(
        """path => {
      const photo = document.querySelector('img[data-viewer-image="preview"]')
      const previous = document.querySelector('button[aria-label="Previous image"]')
      return photo?.dataset.currentPath === path && photo.complete && photo.naturalWidth > 0
        && previous?.getAttribute('aria-disabled') === 'false'
    }""",
        arg=path,
    )
    page.keyboard.press("Escape")
    page.wait_for_function(
        """path => {
      const cell = document.activeElement
      const viewport = cell?.closest('[role="grid"]')?.getBoundingClientRect()
      const box = cell?.getBoundingClientRect()
      return location.hash === '#/alpha' && cell?.id === 'cell-' + encodeURIComponent(path)
        && cell.getAttribute('aria-selected') === 'true' && box.top < viewport?.bottom && box.bottom > viewport.top
        && cell.querySelector('img[data-thumbnail-reveal="decoded"]')?.naturalWidth > 0
    }""",
        arg=path,
    )
    if page.evaluate("performance.timeOrigin") != time_origin:
        raise SmokeFailure("The image link unexpectedly reloaded the gallery.")
    _check_immediate_search(page)


def _check_immediate_search(page: Page) -> None:
    # Move into Search on the first frame it is available again. A delayed
    # focus restoration would send the next keystroke to the selected image.
    page.keyboard.press("Enter")
    page.locator('img[data-viewer-image="preview"]').wait_for()
    page.evaluate("""() => {
        const check = window.searchAfterEscape = {frames: 0};
        const watch = () => {
          const field = document.querySelector('[data-toolbar-control="search-desktop"]');
          if (field && !field.disabled && field.getClientRects().length) {
            if (!check.frames) field.focus();
            if (document.activeElement !== field) check.lost = true;
            check.frames++;
          }
          if (check.frames < 5) requestAnimationFrame(watch);
        };
        requestAnimationFrame(watch);
    }""")
    page.keyboard.press("Escape")
    page.wait_for_function("searchAfterEscape.frames === 5")
    if page.evaluate("Boolean(searchAfterEscape.lost)"):
        raise SmokeFailure("Search lost focus after returning from the viewer.")


def _check_departure_after_lost_move(page: Page) -> None:
    # The server moved this tab, but its reply and the next request are
    # lost. At pagehide neither request looks in flight to the browser.
    moved: list[int] = []

    def drop_reply(route: Route) -> None:
        if not moved:
            moved.append(route.fetch().status)
        route.abort()

    page.route("**/presence/move", drop_reply, times=2)
    for index in (0, 1):
        with page.expect_event("requestfailed", predicate=lambda request: request.url.endswith("/presence/move")):
            page.locator('[role="treeitem"][aria-level="2"]').nth(index).click()
    with page.expect_response("**/presence/leave*") as leave:
        page.evaluate("""() => new Promise(resolve => requestAnimationFrame(() => {
          window.dispatchEvent(new PageTransitionEvent('pagehide'))
          resolve()
        }))""")
    if moved != [200] or not leave.value.ok or not leave.value.json().get("removed"):
        raise SmokeFailure(f"Leaving after a lost folder response kept the viewer active (HTTP {leave.value.status}).")


def _check_recursive_image_link(sender: Page, ordered: str, marker: str) -> None:
    # The two links start at the same image but lead to different next rows.
    sender.goto(f"{ordered}&q=599.jpg#/", wait_until="domcontentloaded")
    cell = sender.locator('[id="cell-%2Falpha%2Falpha_1599.jpg"]')
    cell.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
    cell.click(button="right")
    sender.get_by_role("menuitem", name="Copy image link in results", exact=True).press("Enter")
    _check_copy_confirmation(sender, "Image")
    filtered = ordered.replace("?", "?q=599.jpg&", 1)
    result = _open_pasted_link(sender.context, f"{filtered}{marker}#!0/alpha/alpha_1599.jpg", narrow=True)
    result.locator('img[data-viewer-image="preview"][data-current-path="/alpha/alpha_1599.jpg"]').wait_for()
    result.keyboard.press("ArrowRight")
    result.locator('img[data-viewer-image="preview"][data-current-path="/beta/beta_0599.jpg"]').wait_for()
    result.keyboard.press("Escape")
    result.locator('[data-grid-loaded-count="3"] [aria-selected="true"][id="cell-%2Fbeta%2Fbeta_0599.jpg"]').wait_for()
    # A shared photo may no longer belong to a live filter. It can still
    # open, but only its full-folder link offers navigation to the recipient.
    result.goto(f"{filtered}{marker}#!0/alpha/alpha_0000.jpg", wait_until="domcontentloaded")
    result.locator(".viewer-progress").get_by_text("Outside results").wait_for()
    result.get_by_role("button", name="Image actions").click()
    result.get_by_role("menuitem", name="Copy image link in full folder", exact=True).wait_for()
    if result.get_by_role("menuitem", name="Copy image link in results", exact=True).count():
        raise SmokeFailure("A filtered-out photo offered a link into the results.")
    result.close()
    sender.bring_to_front()
    sender.keyboard.press("Escape")
    cell.click(button="right")
    sender.get_by_role("menuitem", name="Copy image link in full folder", exact=True).press("Enter")
    _check_copy_confirmation(sender, "Image")
    image = _open_pasted_link(sender.context, f"{ordered}{marker}#!0/alpha/alpha_1599.jpg")
    image.locator('img[data-viewer-image="preview"][data-current-path="/alpha/alpha_1599.jpg"]').wait_for()
    image.get_by_role("button", name="Next image", exact=True).click()
    image.locator('img[data-viewer-image="preview"][data-current-path="/beta/beta_0000.jpg"]').wait_for()
    image.get_by_role("button", name="Back to grid", exact=True).click()
    image.wait_for_function("""() => {
      const selected = document.querySelector('[role="gridcell"][aria-selected="true"]')
      return location.hash === '#/' && selected?.id === 'cell-%2Fbeta%2Fbeta_0000.jpg'
        && selected.querySelector('img[data-thumbnail-reveal="decoded"]')?.naturalWidth > 0
    }""")
    _check_departure_after_lost_move(image)


def check_gallery_links(browser: Browser, base_url: str, timeout_ms: float) -> None:
    order = urlencode({"sort": "builtin:name:asc"})
    ordered = f"{base_url.rstrip('/')}/?{order}"
    with browser.new_context() as context:
        context.set_default_timeout(timeout_ms)
        context.grant_permissions(["clipboard-write"], origin=base_url)
        sender = context.new_page()
        # At this width a selection, Refresh and the full Filters control
        # used to collide on the same row.
        sender.set_viewport_size({"width": 1046, "height": 650})
        sender.goto(f"{ordered}&q=beta_00&private=test", wait_until="domcontentloaded")
        cells = sender.locator('[role="gridcell"][id^="cell-%2Fbeta%2F"]')
        cells.nth(0).locator('[data-media-state="ready"]').click()
        cells.nth(1).locator('[data-media-state="ready"]').click(modifiers=["ControlOrMeta"])
        wait_for_grid_selection_count(sender, 2, timeout_ms)
        compare = sender.get_by_role("button", name="Compare selection")
        if not compare.evaluate("""button => {
          const bounds = button.getBoundingClientRect()
          const scope = button.closest('.toolbar-scope').getBoundingClientRect()
          return bounds.width > 0 && bounds.right <= scope.right + 0.5
            && button.contains(document.elementFromPoint(bounds.right - 1, bounds.top + bounds.height / 2))
        }"""):
            raise SmokeFailure("Compare selection overlaps the next toolbar action.")

        sender.get_by_role("button", name="Open actions for All images", exact=True).click()
        sender.get_by_role("menuitem", name="Copy view link").press("Enter")
        _check_copy_confirmation(sender, "View")
        column = sender.evaluate("history.state?.imageColumnId")
        marker = f"&{urlencode({'column': column})}" if column else ""
        view = _open_pasted_link(context, f"{base_url.rstrip('/')}/?q=beta_00&{order}{marker}#/", narrow=True)
        view.locator(
            '[role="grid"][data-grid-loaded-count="100"] img[data-thumbnail-reveal="decoded"]'
        ).first.wait_for()
        _check_search_shortcuts(view, timeout_ms)
        view.close()
        sender.bring_to_front()
        sender.keyboard.press("Escape")

        # Deny scripted writes in this document. Native copy must still work
        # with two images selected, without sending the search to the recipient.
        sender.evaluate("""() => {
          Object.defineProperty(navigator, 'clipboard', {
            get() { throw new DOMException('Denied', 'NotAllowedError') }
          })
        }""")
        sender.get_by_role("button", name="Open actions for alpha", exact=True).click()
        sender.get_by_role("menuitem", name="Copy full folder link").press("Enter")
        link = sender.get_by_role("textbox", name="Folder link")
        message = sender.get_by_role("dialog", name="Copy link").get_by_role("alert").inner_text()
        if "selected link" not in message or ("this device only" in message) != _device_only(sender):
            raise SmokeFailure("Manual copying did not explain which link can be shared.")
        if not link.evaluate("""e => e === document.activeElement
          && e.selectionStart === 0 && e.selectionEnd === e.value.length"""):
            raise SmokeFailure("The folder link was not selected for manual copying.")
        sender.keyboard.press("ControlOrMeta+c")
        wait_for_grid_selection_count(sender, 2, timeout_ms)
        folder = _open_pasted_link(context, f"{ordered}{marker}#/alpha")
        first = folder.locator('[role="gridcell"][id]').first
        first.locator('img[data-thumbnail-reveal="decoded"]').wait_for()
        _check_current_folder_navigation(folder)
        first.click(button="right")
        folder.get_by_role("menuitem", name="Copy image link").press("Enter")
        _check_copy_confirmation(folder, "Image")
        image_search = f"{ordered}{marker}"
        image = _open_pasted_link(context, f"{image_search}#!/alpha/alpha_0000.jpg")
        image.wait_for_function("""() => {
          const photo = document.querySelector('img[data-viewer-image="preview"]')
          return photo?.dataset.currentPath === '/alpha/alpha_0000.jpg'
            && photo.complete && photo.naturalWidth > 0 && photo.getBoundingClientRect().width > 0
            && getComputedStyle(photo).opacity === '1'
        }""")
        _check_warm_image_link(image, image_search)
        _check_recursive_image_link(image, ordered, marker)
