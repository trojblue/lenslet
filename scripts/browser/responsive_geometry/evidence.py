from __future__ import annotations

from typing import Any

from scripts.browser.responsive_geometry.errors import ResponsiveGeometryFailure
from scripts.browser.responsive_geometry.types import Scenario


def scenario_state(scenario: Scenario) -> dict[str, Any]:
    return {
        "width": scenario.width,
        "height": scenario.height,
        "storage": dict(scenario.storage),
        "openMobileSearch": scenario.open_mobile_search,
        "hasTouch": scenario.has_touch,
        "selectFirst": scenario.select_first,
        "assertInspector": scenario.assert_inspector,
    }


def _snapshot_shell_layout(page: Any, name: str, state: dict[str, Any]) -> dict[str, Any]:
    return page.evaluate(
        """({ name, state }) => {
          const shell = document.querySelector('.app-shell');
          if (!shell) return { name, missingShell: true };
          const shellStyle = getComputedStyle(shell);
          const doc = document.documentElement;
          const rectFor = selector => document.querySelector(selector)?.getBoundingClientRect().toJSON() ?? null;
          return {
            name,
            state,
            viewport: { width: window.innerWidth, height: window.innerHeight },
            browser: {
              devicePixelRatio: window.devicePixelRatio,
              visualViewportScale: window.visualViewport?.scale ?? null,
              url: window.location.href,
            },
            media: {
              coarsePointer: window.matchMedia('(pointer: coarse)').matches,
            },
            layout: {
              mode: shell.getAttribute('data-layout-mode'),
              shortHeight: shell.getAttribute('data-short-height'),
              leftSuppressionReason: shell.getAttribute('data-left-suppression-reason'),
              rightSuppressionReason: shell.getAttribute('data-right-suppression-reason'),
              inspectorSuppressionReason: shell.getAttribute('data-inspector-suppression-reason'),
              overlayMode: shell.getAttribute('data-overlay-mode'),
              mobileSearchOpen: shell.getAttribute('data-mobile-search-open'),
              mobileDrawerOpen: shell.getAttribute('data-mobile-drawer-open'),
              effectiveLeftWidth: shell.getAttribute('data-effective-left-width'),
              effectiveRightWidth: shell.getAttribute('data-effective-right-width'),
            },
            cssVars: {
              gridLeft: shellStyle.getPropertyValue('--grid-left').trim(),
              gridRight: shellStyle.getPropertyValue('--grid-right').trim(),
              overlayLeft: shellStyle.getPropertyValue('--overlay-left').trim(),
              overlayRight: shellStyle.getPropertyValue('--overlay-right').trim(),
              toolbarHeight: shellStyle.getPropertyValue('--toolbar-h').trim(),
              mobileDrawerHeight: shellStyle.getPropertyValue('--mobile-drawer-h').trim(),
            },
            scroll: {
              scrollWidth: doc.scrollWidth,
              clientWidth: doc.clientWidth,
            },
            rects: {
              shell: rectFor('.app-shell'),
              toolbar: rectFor('.toolbar-shell'),
              gridTopStack: rectFor('[data-grid-top-stack]'),
              topRail: rectFor('[data-grid-top-rail]'),
              leftSidebar: rectFor('.app-left-panel'),
              rightSidebar: rectFor('.app-right-panel'),
              gridShell: rectFor('.grid-shell'),
              mobileDrawer: rectFor('.mobile-drawer'),
              overlay: rectFor('[role="dialog"][aria-label="Image viewer"], [role="dialog"][aria-label="Compare images"]'),
              overlayStage: rectFor('.compare-stage, [role="dialog"][aria-label="Image viewer"]'),
              viewer: rectFor('[role="dialog"][aria-label="Image viewer"]'),
              compare: rectFor('[role="dialog"][aria-label="Compare images"]'),
              compareStage: rectFor('.compare-stage'),
              themeMenu: rectFor('[role="dialog"][aria-label="Settings"]'),
              inspectorPreview: rectFor('.inspector-preview-card'),
              inspectorStarRow: rectFor('.inspector-star-row'),
            },
          };
        }""",
        {"name": name, "state": state},
    )


# Read the same decoded image fields for single layout snapshots and for
# every navigation sample. Only layout snapshots include the thumbnail slots.
_OVERLAY_IMAGES = """async options => {
  const read = selector => {
    const el = document.querySelector(selector);
    if (!(el instanceof HTMLImageElement)) return null;
    const style = getComputedStyle(el);
    return {
      selector,
      src: el.currentSrc || el.src || null,
      currentPath: el.getAttribute("data-current-path"),
      complete: el.complete,
      naturalWidth: el.naturalWidth,
      naturalHeight: el.naturalHeight,
      opacity: Number(style.opacity || "0"),
      display: style.display,
      visibility: style.visibility,
      rect: el.getBoundingClientRect().toJSON(),
    };
  };
  const viewer = '[role="dialog"][aria-label="Image viewer"]';
  const compare = '[role="dialog"][aria-label="Compare images"]';
  const photos = () => ({
    viewer: read(viewer + ' img[data-viewer-image="preview"]'),
    compareA: read(compare + ' img[data-compare-image="a"]'),
    compareB: read(compare + ' img[data-compare-image="b"]'),
  });
  if (!options) return {
    ...photos(),
    viewerThumb: read(viewer + ' img[alt="thumb"]'),
    compareThumbA: read(compare + ' img[alt="thumb A"]'),
    compareThumbB: read(compare + ' img[alt="thumb B"]'),
  };

  const {name, frames, intervalMs} = options;
  const startedAt = performance.now();
  const samples = [];
  for (let frame = 0; frame < frames; frame++) {
    await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, intervalMs)));
    samples.push({frame, elapsedMs: Math.round(performance.now() - startedAt), images: photos()});
  }
  return {name, frames, intervalMs, samples};
}"""


def _snapshot_focus_selection_storage(page: Any) -> dict[str, Any]:
    return page.evaluate(
        """() => {
          const elementText = (el) => el ? (el.textContent || '').replace(/\\s+/g, ' ').trim() : '';
          const describeElement = (el) => {
            if (!el) return null;
            return {
              tag: el.tagName,
              id: el.id || null,
              className: typeof el.className === 'string' ? el.className : null,
              ariaLabel: el.getAttribute('aria-label'),
              dataToolbarControl: el.getAttribute('data-toolbar-control'),
              inBrowseShell: Boolean(el.closest('[data-browse-shell]')),
              inToolbar: Boolean(el.closest('.toolbar-shell')),
              inLeftSidebar: Boolean(el.closest('.app-left-panel')),
              inRightSidebar: Boolean(el.closest('.app-right-panel')),
              inMobileDrawer: Boolean(el.closest('.mobile-drawer')),
              inGrid: Boolean(el.closest('[role="grid"][aria-label="Gallery"]')),
              inOverlayDialog: Boolean(el.closest('[role="dialog"][aria-modal="true"]')),
            };
          };
          return {
            focus: {
              activeElement: describeElement(document.activeElement),
              browseShellInert: document.querySelector('[data-browse-shell]')?.hasAttribute('inert') ?? false,
              browseShellAriaHidden: document.querySelector('[data-browse-shell]')?.getAttribute('aria-hidden') ?? null,
              toolbarInert: document.querySelector('.toolbar-shell')?.hasAttribute('inert') ?? false,
              toolbarAriaHidden: document.querySelector('.toolbar-shell')?.getAttribute('aria-hidden') ?? null,
            },
            selection: {
              ariaSelectedCount: document.querySelectorAll('[role="gridcell"][aria-selected="true"]').length,
              liveText: elementText(document.querySelector('[aria-live="polite"]')),
            },
            themeMenu: {
              labels: Array.from(document.querySelectorAll('[role="dialog"][aria-label="Settings"] [role="switch"]'))
                .map((el) => elementText(el))
                .filter(Boolean),
            },
            storage: {
              leftOpen: localStorage.getItem('leftOpen'),
              rightOpen: localStorage.getItem('rightOpen'),
              leftSharedWidth: localStorage.getItem('leftW.shared'),
              rightWidth: localStorage.getItem('rightW'),
            },
          };
        }"""
    )


def _snapshot_side_panels(page: Any) -> dict[str, Any]:
    return page.evaluate(
        r"""() => {
          const text = el => (el?.textContent || '').replace(/\s+/g, ' ').trim();
          const overflows = (rect, panel) =>
            rect.left < panel.left - 1 || rect.right > panel.right + 1;

          const inspector = document.querySelector('.app-right-panel');
          const right = inspector?.getBoundingClientRect();
          const fields = [
            '.inspector-preview-card', '.inspector-star-row', '.inspector-section-header',
            '.ui-kv-row', '.inspector-field',
          ];
          const inspectorChecks = Array.from(inspector?.querySelectorAll(fields.join(',')) || [], el => {
            const rect = el.getBoundingClientRect();
            return {
              selector: el.className,
              left: rect.left,
              right: rect.right,
              width: rect.width,
              overflowsPanel: overflows(rect, right),
            };
          });

          const panel = document.querySelector('.app-left-panel');
          const left = panel?.getBoundingClientRect();
          const selection = panel?.querySelector('[data-count-role="selected"][data-active="true"]');
          const card = selection?.offsetWidth && text(selection)
            ? selection.closest('[data-metric-histogram-card], [data-metric-category-card], [data-categorical-card]')
            : null;
          const cardRect = card?.getBoundingClientRect();
          const checks = [];
          const examples = [];
          let overflowCount = 0;
          for (const el of panel?.querySelectorAll('*') || []) {
            const rect = el === card ? cardRect : el.getBoundingClientRect();
            const overflowsPanel = overflows(rect, left);
            const inCard = card && el !== card && card.contains(el);
            const escaped = overflowsPanel && !el.closest('.sidebar-resize-handle');
            if (escaped) overflowCount++;
            const showExample = escaped && examples.length < 6;
            if (!inCard && !showExample) continue;
            const check = {
              className: typeof el.className === 'string' ? el.className : null,
              text: text(el).slice(0, 120),
              rect: rect.toJSON(),
              overflowsPanel,
            };
            if (inCard) checks.push(check);
            if (showExample) examples.push(check);
          }
          const active = label =>
            panel.querySelector('button[aria-label="' + label + '"]')?.getAttribute('aria-pressed') === 'true';
          return {
            leftPanel: panel ? {
              clientWidth: panel.clientWidth,
              scrollWidth: panel.scrollWidth,
              rect: left.toJSON(),
              contentOpen: panel.getAttribute('data-left-content-open'),
              activeTool: active('Metrics and Filters') ? 'metrics' : active('Folders') ? 'folders' : null,
              horizontalOverflow: panel.scrollWidth > panel.clientWidth + 1,
              contentOverflowCount: overflowCount,
              contentOverflowExamples: examples,
              selectedMetricsCard: card ? {
                clientWidth: card.clientWidth,
                scrollWidth: card.scrollWidth,
                rect: cardRect.toJSON(),
                text: text(card).slice(0, 320),
                overflowsPanel: overflows(cardRect, left),
                childOverflowCount: checks.filter(check => check.overflowsPanel).length,
                checks,
              } : null,
            } : null,
            inspector: inspector ? {
              clientWidth: inspector.clientWidth,
              scrollWidth: inspector.scrollWidth,
              rect: right.toJSON(),
              checks: inspectorChecks,
            } : null,
          };
        }"""
    )


def _snapshot_toolbar_controls(page: Any) -> list[dict[str, Any]]:
    return page.evaluate(
        """() => {
          return Array.from(document.querySelectorAll('[data-toolbar-control]')).map((el) => {
            const rect = el.getBoundingClientRect();
            const style = getComputedStyle(el);
            const centerX = rect.left + rect.width / 2;
            const centerY = rect.top + rect.height / 2;
            const hit = rect.width > 0 && rect.height > 0
              ? document.elementFromPoint(centerX, centerY)
              : null;
            const focusTarget = el.matches('button,input,select,textarea,a,[tabindex]')
              ? el
              : el.querySelector('button,input,select,textarea,a,[tabindex]:not([tabindex="-1"])');
            const focusStyle = focusTarget ? getComputedStyle(focusTarget) : null;
            return {
              name: el.getAttribute('data-toolbar-control') || el.getAttribute('aria-label') || '',
              ariaHidden: el.getAttribute('aria-hidden'),
              disabled: Boolean(el.disabled),
              visible: style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0,
              hitTargetOk: Boolean(hit && (el === hit || el.contains(hit) || hit.closest('[data-toolbar-control]') === el)),
              inMobileDrawer: Boolean(el.closest('.mobile-drawer')),
              hitDialog: hit?.closest('[role="dialog"]')?.getAttribute('aria-label') ?? null,
              focusDisabled: Boolean(focusTarget && focusTarget.disabled),
              keyboardFocusable: Boolean(
                focusTarget &&
                !focusTarget.disabled &&
                focusTarget.getAttribute('aria-hidden') !== 'true' &&
                focusTarget.getAttribute('tabindex') !== '-1' &&
                focusStyle &&
                focusStyle.display !== 'none' &&
                focusStyle.visibility !== 'hidden'
              ),
              rect: rect.toJSON(),
            };
          });
        }"""
    )


def collect_snapshot(page: Any, name: str, state: dict[str, Any] | None = None) -> dict[str, Any]:
    snapshot = _snapshot_shell_layout(page, name, state or {})
    if not isinstance(snapshot, dict) or snapshot.get("missingShell"):
        raise ResponsiveGeometryFailure(f"App shell was not available for scenario {name!r}.")
    snapshot["images"] = page.evaluate(_OVERLAY_IMAGES)
    snapshot.update(_snapshot_focus_selection_storage(page))
    snapshot.update(_snapshot_side_panels(page))
    snapshot["toolbarControls"] = _snapshot_toolbar_controls(page)
    if snapshot["layout"].get("mobileDrawerOpen") == "true":
        # Refresh depends on both the dataset and the permissions of this
        # browser session. A startup health probe can have different access.
        snapshot["refreshEnabled"] = page.evaluate(
            "async () => (await (await fetch('/health')).json()).refresh?.enabled === true"
        )
    return snapshot


def assert_no_document_overflow(snapshot: dict[str, Any]) -> None:
    scroll = snapshot.get("scroll")
    if not isinstance(scroll, dict):
        raise ResponsiveGeometryFailure(f"Missing scroll evidence for {snapshot.get('name')!r}.")
    scroll_width = float(scroll.get("scrollWidth", 0))
    client_width = float(scroll.get("clientWidth", 0))
    if scroll_width > client_width + 1:
        raise ResponsiveGeometryFailure(
            f"Document overflow in {snapshot.get('name')}: scrollWidth={scroll_width}, clientWidth={client_width}."
        )


def _rect(control: dict[str, Any]) -> dict[str, float]:
    rect = control.get("rect")
    if not isinstance(rect, dict):
        return {}
    return rect


def _visible_toolbar_controls(snapshot: dict[str, Any]) -> list[dict[str, Any]]:
    controls = snapshot.get("toolbarControls")
    if not isinstance(controls, list):
        raise ResponsiveGeometryFailure(f"Missing toolbar control evidence for {snapshot.get('name')!r}.")
    return [
        control for control in controls
        if isinstance(control, dict)
        and control.get("visible")
        and control.get("ariaHidden") != "true"
    ]


def assert_no_visible_control_overlap(snapshot: dict[str, Any]) -> None:
    controls = _visible_toolbar_controls(snapshot)
    for index, left in enumerate(controls):
        left_rect = _rect(left)
        for right in controls[index + 1:]:
            right_rect = _rect(right)
            x_overlap = min(float(left_rect.get("right", 0)), float(right_rect.get("right", 0))) - max(
                float(left_rect.get("left", 0)),
                float(right_rect.get("left", 0)),
            )
            y_overlap = min(float(left_rect.get("bottom", 0)), float(right_rect.get("bottom", 0))) - max(
                float(left_rect.get("top", 0)),
                float(right_rect.get("top", 0)),
            )
            if x_overlap > 1 and y_overlap > 1:
                raise ResponsiveGeometryFailure(
                    "Visible toolbar controls overlap in "
                    f"{snapshot.get('name')}: {left.get('name')} with {right.get('name')}."
                )


def assert_hidden_toolbar_controls_not_interactable(snapshot: dict[str, Any]) -> None:
    controls = snapshot.get("toolbarControls")
    if not isinstance(controls, list):
        raise ResponsiveGeometryFailure(f"Missing toolbar control evidence for {snapshot.get('name')!r}.")
    offenders = [
        str(control.get("name"))
        for control in controls
        if isinstance(control, dict)
        and not control.get("visible")
        and control.get("ariaHidden") != "true"
        and (control.get("hitTargetOk") or control.get("keyboardFocusable"))
    ]
    if offenders:
        raise ResponsiveGeometryFailure(
            f"Hidden toolbar controls are still reachable in {snapshot.get('name')}: "
            f"{', '.join(sorted(offenders))}."
        )


def _parse_px(raw: Any) -> float:
    if not isinstance(raw, str):
        return 0.0
    try:
        return float(raw.strip().removesuffix("px"))
    except ValueError:
        return 0.0


def _parse_float(raw: Any) -> float:
    try:
        return float(raw)
    except (TypeError, ValueError):
        return 0.0


def _require_rect(snapshot: dict[str, Any], rect_name: str) -> dict[str, Any]:
    rects = snapshot.get("rects")
    if not isinstance(rects, dict) or not isinstance(rects.get(rect_name), dict):
        raise ResponsiveGeometryFailure(
            f"Missing {rect_name} rect in {snapshot.get('name')!r}: {rects!r}."
        )
    return rects[rect_name]


def _rect_width(rect: dict[str, Any]) -> float:
    return _parse_float(rect.get("width"))


def _rect_left(rect: dict[str, Any]) -> float:
    return _parse_float(rect.get("left"))


def _rect_right(rect: dict[str, Any]) -> float:
    return _parse_float(rect.get("right"))


def _assert_close(
    *,
    actual: float,
    expected: float,
    tolerance: float,
    label: str,
    snapshot_name: Any,
) -> None:
    if abs(actual - expected) > tolerance:
        raise ResponsiveGeometryFailure(
            f"{label} mismatch in {snapshot_name}: actual={actual:.2f}, expected={expected:.2f}."
        )


def assert_mobile_search_reserved(snapshot: dict[str, Any]) -> None:
    css_vars = snapshot.get("cssVars")
    rects = snapshot.get("rects")
    if not isinstance(css_vars, dict) or not isinstance(rects, dict):
        raise ResponsiveGeometryFailure(f"Missing search reserve evidence for {snapshot.get('name')!r}.")
    toolbar_height = _parse_px(css_vars.get("toolbarHeight"))
    phone = int(snapshot["viewport"]["width"]) <= 480
    if toolbar_height != (96 if phone else 48):
        raise ResponsiveGeometryFailure(
            f"Mobile search did not reserve declared toolbar height in {snapshot.get('name')}: {toolbar_height}px."
        )
    controls = {control.get("name"): control for control in _visible_toolbar_controls(snapshot)}
    if not controls.get("search-mobile" if phone else "search-desktop"):
        raise ResponsiveGeometryFailure(f"Mobile search input is not visible in {snapshot.get('name')}.")
    toolbar_rect = rects.get("toolbar")
    grid_rect = rects.get("gridShell")
    if not isinstance(toolbar_rect, dict) or not isinstance(grid_rect, dict):
        raise ResponsiveGeometryFailure(f"Missing toolbar/grid rects for {snapshot.get('name')!r}.")
    if float(grid_rect.get("top", 0)) + 1 < float(toolbar_rect.get("bottom", 0)):
        raise ResponsiveGeometryFailure(
            f"Grid starts under the mobile search toolbar in {snapshot.get('name')}."
        )
    top_rail_rect = rects.get("topRail")
    if isinstance(top_rail_rect, dict) and float(top_rail_rect.get("height", 0)) > 1:
        if float(top_rail_rect.get("top", 0)) + 1 < float(toolbar_rect.get("bottom", 0)):
            raise ResponsiveGeometryFailure(
                f"Top rail starts under the mobile search toolbar in {snapshot.get('name')}."
            )


REQUIRED_DRAWER_CONTROLS = {
    "drawer-layout-grid",
    "drawer-layout-adaptive",
    "drawer-theme",
    "folders",
    "inspector",
    "select",
    "thumbnail-size",
}


def assert_mobile_drawer_reachable(snapshot: dict[str, Any]) -> None:
    layout = snapshot.get("layout")
    if not isinstance(layout, dict) or layout.get("mobileDrawerOpen") != "true":
        raise ResponsiveGeometryFailure(f"Mobile drawer is not open in {snapshot.get('name')!r}.")
    viewport = snapshot.get("viewport")
    viewport_width = float(viewport.get("width", 0)) if isinstance(viewport, dict) else 0.0
    required_controls = set(REQUIRED_DRAWER_CONTROLS)
    sort_prefix = "drawer-" if viewport_width < 640 else ""
    required_controls.update(f"{sort_prefix}{name}" for name in ("sort", "sort-dir", "filters"))
    controls = {control.get("name"): control for control in _visible_toolbar_controls(snapshot)}
    if snapshot["refreshEnabled"]:
        required_controls.add("drawer-refresh")
    elif "drawer-refresh" in controls:
        raise ResponsiveGeometryFailure(f"Refresh unavailable but visible in {snapshot.get('name')}.")
    missing = sorted(name for name in required_controls if name not in controls)
    if missing:
        raise ResponsiveGeometryFailure(
            f"Mobile drawer controls are missing in {snapshot.get('name')}: {', '.join(missing)}."
        )
    # On a phone Settings can cover the top toolbar. Only that dialog may
    # intercept a hit, and the drawer itself must still be usable.
    settings_open = snapshot.get("state", {}).get("drawerThemeMenuOpen")
    blocked = []
    for name in sorted(required_controls):
        control = controls[name]
        covered = settings_open and control.get("inMobileDrawer") is False and control.get("hitDialog") == "Settings"
        if not (control.get("hitTargetOk") or covered) or (
            not control.get("focusDisabled") and not control.get("keyboardFocusable")
        ):
            blocked.append(name)
    if blocked:
        raise ResponsiveGeometryFailure(
            f"Mobile drawer controls are not pointer/keyboard reachable in {snapshot.get('name')}: "
            f"{', '.join(blocked)}."
        )


def assert_theme_settings_reachable(snapshot: dict[str, Any]) -> None:
    rects = snapshot.get("rects")
    theme_menu = snapshot.get("themeMenu")
    if not isinstance(rects, dict) or not isinstance(rects.get("themeMenu"), dict):
        raise ResponsiveGeometryFailure(f"Theme settings menu is not visible in {snapshot.get('name')}.")
    labels = theme_menu.get("labels") if isinstance(theme_menu, dict) else None
    if not isinstance(labels, list):
        raise ResponsiveGeometryFailure(f"Missing theme settings labels in {snapshot.get('name')}.")
    required = ("Load metadata automatically", "Compare in selection order")
    missing = sorted(label for label in required if not any(label in candidate for candidate in labels))
    if missing:
        raise ResponsiveGeometryFailure(
            f"Theme settings drawer controls are missing in {snapshot.get('name')}: {missing!r}."
        )


def assert_overlay_isolated(snapshot: dict[str, Any], expected_mode: str) -> None:
    _layout, rects, focus = _require_overlay_parts(snapshot, expected_mode)
    _assert_overlay_focus_state(snapshot, focus, expected_mode)
    _assert_overlay_edges(snapshot, rects)


def _require_overlay_parts(
    snapshot: dict[str, Any],
    expected_mode: str,
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    layout = snapshot.get("layout")
    rects = snapshot.get("rects")
    focus = snapshot.get("focus")
    if not isinstance(layout, dict) or layout.get("overlayMode") != expected_mode:
        raise ResponsiveGeometryFailure(
            f"Expected {expected_mode} overlay mode in {snapshot.get('name')}, got {layout!r}."
        )
    if not isinstance(rects, dict) or not isinstance(rects.get("overlay"), dict):
        raise ResponsiveGeometryFailure(f"Missing overlay rect for {snapshot.get('name')}.")
    if not isinstance(focus, dict):
        raise ResponsiveGeometryFailure(f"Missing focus evidence for {snapshot.get('name')}.")
    return layout, rects, focus


def _assert_overlay_focus_state(
    snapshot: dict[str, Any],
    focus: dict[str, Any],
    expected_mode: str,
) -> None:
    if focus.get("browseShellInert") is not True or focus.get("browseShellAriaHidden") != "true":
        raise ResponsiveGeometryFailure(f"Browse shell is not inert under overlay in {snapshot.get('name')}.")
    if expected_mode == "compare" and (
        focus.get("toolbarInert") is not True or focus.get("toolbarAriaHidden") != "true"
    ):
        raise ResponsiveGeometryFailure(f"Compare overlay did not inert the toolbar in {snapshot.get('name')}.")
    if expected_mode == "viewer" and (
        focus.get("toolbarInert") is True or focus.get("toolbarAriaHidden") == "true"
    ):
        raise ResponsiveGeometryFailure(f"Viewer overlay disabled viewer toolbar chrome in {snapshot.get('name')}.")
    active = focus.get("activeElement")
    if isinstance(active, dict) and active.get("inBrowseShell"):
        raise ResponsiveGeometryFailure(f"Focus reached browse shell under overlay in {snapshot.get('name')}: {active!r}.")


def _assert_overlay_edges(snapshot: dict[str, Any], rects: dict[str, Any]) -> None:
    overlay_rect = rects["overlay"]
    viewport = snapshot.get("viewport", {})
    css_vars = snapshot.get("cssVars", {})
    expected_left = _parse_px(css_vars.get("overlayLeft") if isinstance(css_vars, dict) else None)
    expected_right = _parse_px(css_vars.get("overlayRight") if isinstance(css_vars, dict) else None)
    viewport_width = float(viewport.get("width", 0)) if isinstance(viewport, dict) else 0.0
    if float(overlay_rect.get("left", 0)) > expected_left + 1:
        raise ResponsiveGeometryFailure(f"Overlay left edge is squeezed in {snapshot.get('name')}: {overlay_rect!r}.")
    if float(overlay_rect.get("right", 0)) < viewport_width - expected_right - 1:
        raise ResponsiveGeometryFailure(f"Overlay right edge is squeezed in {snapshot.get('name')}: {overlay_rect!r}.")


def assert_side_regions_visible(snapshot: dict[str, Any]) -> None:
    layout = snapshot.get("layout")
    if not isinstance(layout, dict):
        raise ResponsiveGeometryFailure(f"Missing layout evidence for {snapshot.get('name')!r}.")
    if _parse_float(layout.get("effectiveLeftWidth")) <= 0:
        raise ResponsiveGeometryFailure(f"Left side region is not visible in {snapshot.get('name')}: {layout!r}.")
    if _parse_float(layout.get("effectiveRightWidth")) <= 0:
        raise ResponsiveGeometryFailure(f"Right side region is not visible in {snapshot.get('name')}: {layout!r}.")
    left = _require_rect(snapshot, "leftSidebar")
    right = _require_rect(snapshot, "rightSidebar")
    if _rect_width(left) <= 1 or _rect_width(right) <= 1:
        raise ResponsiveGeometryFailure(
            f"Side region rects are not visible in {snapshot.get('name')}: left={left!r}, right={right!r}."
        )


def assert_overlay_layout(
    before: dict[str, Any],
    after: dict[str, Any],
    expected_mode: str,
) -> None:
    assert_side_regions_visible(before)
    assert_side_regions_visible(after)
    assert_overlay_isolated(after, expected_mode)

    before_layout = before.get("layout")
    after_layout = after.get("layout")
    if not isinstance(before_layout, dict) or not isinstance(after_layout, dict):
        raise ResponsiveGeometryFailure(f"Missing layout evidence for overlay containment in {after.get('name')}.")
    if after_layout.get("leftSuppressionReason") == "overlay-active":
        raise ResponsiveGeometryFailure(f"Overlay suppressed the left side region in {after.get('name')}.")
    if after_layout.get("rightSuppressionReason") == "overlay-active":
        raise ResponsiveGeometryFailure(f"Overlay suppressed the right side region in {after.get('name')}.")

    before_left = _require_rect(before, "leftSidebar")
    before_right = _require_rect(before, "rightSidebar")
    after_left = _require_rect(after, "leftSidebar")
    after_right = _require_rect(after, "rightSidebar")
    for label, before_rect, after_rect in (
        ("left side width", before_left, after_left),
        ("right side width", before_right, after_right),
    ):
        _assert_close(
            actual=_rect_width(after_rect),
            expected=_rect_width(before_rect),
            tolerance=1.0,
            label=label,
            snapshot_name=after.get("name"),
        )

    grid = _require_rect(after, "gridShell")
    overlay = _require_rect(after, "overlay")
    viewport = after.get("viewport")
    viewport_width = _parse_float(viewport.get("width")) if isinstance(viewport, dict) else 0.0
    if expected_mode == "compare":
        for region, rect in (("overlay", overlay), ("stage", _require_rect(after, "compareStage"))):
            _assert_close(
                actual=_rect_left(rect), expected=0, tolerance=1.0,
                label=f"Compare {region} left edge", snapshot_name=after.get("name"),
            )
            _assert_close(
                actual=_rect_right(rect), expected=viewport_width, tolerance=1.0,
                label=f"Compare {region} right edge", snapshot_name=after.get("name"),
            )
        return
    _assert_close(
        actual=_rect_left(overlay),
        expected=_rect_left(grid),
        tolerance=1.0,
        label="overlay left edge versus grid shell",
        snapshot_name=after.get("name"),
    )
    _assert_close(
        actual=_rect_right(overlay),
        expected=_rect_right(grid),
        tolerance=1.0,
        label="overlay right edge versus grid shell",
        snapshot_name=after.get("name"),
    )

    if viewport_width > 0 and _rect_width(overlay) >= viewport_width - 1:
        raise ResponsiveGeometryFailure(
            f"Overlay spans the full viewport despite visible side regions in {after.get('name')}: {overlay!r}."
        )


def sample_overlay_images(
    page: Any,
    name: str,
    *,
    frames: int = 30,
    interval_ms: int = 35,
) -> dict[str, Any]:
    evidence = page.evaluate(
        _OVERLAY_IMAGES,
        {"name": name, "frames": frames, "intervalMs": interval_ms},
    )
    if not isinstance(evidence, dict):
        raise ResponsiveGeometryFailure(f"Failed to sample overlay images for {name}.")
    return evidence


def _sample_image_visible(image: Any) -> bool:
    if not isinstance(image, dict):
        return False
    rect = image.get("rect")
    return (
        bool(image.get("complete"))
        and _parse_float(image.get("naturalWidth")) > 0
        and _parse_float(image.get("naturalHeight")) > 0
        and _parse_float(image.get("opacity")) > 0.05
        and image.get("display") != "none"
        and image.get("visibility") != "hidden"
        and isinstance(rect, dict)
        and _rect_width(rect) > 1
        and _parse_float(rect.get("height")) > 1
    )


def assert_overlay_image_stable(
    samples: dict[str, Any],
    required_images: tuple[str, ...],
    expected_paths: dict[str, str] | None = None,
) -> None:
    name = samples.get("name")
    frames = samples.get("samples")
    if not isinstance(frames, list) or not frames:
        raise ResponsiveGeometryFailure(f"Missing image samples for {name!r}.")
    for image_name in required_images:
        expected_path = expected_paths.get(image_name) if expected_paths else None
        seen_visible = False
        for sample in frames:
            images = sample.get("images") if isinstance(sample, dict) else None
            image = images.get(image_name) if isinstance(images, dict) else None
            if _sample_image_visible(image):
                if expected_path is not None and image.get("currentPath") != expected_path:
                    raise ResponsiveGeometryFailure(
                        f"{image_name} shows the wrong current path in {name}: "
                        f"expected={expected_path!r}, image={image!r}."
                    )
                seen_visible = True
            elif seen_visible:
                frame = sample.get("frame") if isinstance(sample, dict) else None
                raise ResponsiveGeometryFailure(
                    f"{image_name} became invisible after becoming visible in {name}: "
                    f"frame={frame}, image={image!r}."
                )
        if not seen_visible:
            raise ResponsiveGeometryFailure(
                f"{image_name} did not become visibly loaded in {name}: last={image!r}."
            )


def assert_viewer_toolbar_chrome(snapshot: dict[str, Any]) -> None:
    controls = {control.get("name"): control for control in _visible_toolbar_controls(snapshot)}
    back = controls.get("back")
    if not back or not back.get("hitTargetOk") or not back.get("keyboardFocusable"):
        raise ResponsiveGeometryFailure(f"Viewer toolbar back control is not usable in {snapshot.get('name')}.")


def assert_overlay_closed(snapshot: dict[str, Any], expected_name: str) -> None:
    layout = snapshot.get("layout")
    focus = snapshot.get("focus")
    if not isinstance(layout, dict) or layout.get("overlayMode") != "none":
        raise ResponsiveGeometryFailure(f"Overlay did not close in {expected_name}: {layout!r}.")
    if isinstance(focus, dict):
        active = focus.get("activeElement")
        if isinstance(active, dict) and active.get("inOverlayDialog"):
            raise ResponsiveGeometryFailure(f"Focus stayed in closed overlay for {expected_name}: {active!r}.")


def assert_inspector_contained(snapshot: dict[str, Any]) -> None:
    layout = snapshot.get("layout")
    inspector = snapshot.get("inspector")
    if not isinstance(layout, dict):
        raise ResponsiveGeometryFailure(f"Missing layout for {snapshot.get('name')}.")
    if layout.get("effectiveRightWidth") == "0":
        return
    if not isinstance(inspector, dict):
        raise ResponsiveGeometryFailure(f"Missing inspector evidence for {snapshot.get('name')}.")
    scroll_width = float(inspector.get("scrollWidth", 0))
    client_width = float(inspector.get("clientWidth", 0))
    if scroll_width > client_width + 1:
        raise ResponsiveGeometryFailure(
            f"Inspector has horizontal overflow in {snapshot.get('name')}: "
            f"scrollWidth={scroll_width}, clientWidth={client_width}."
        )
    checks = inspector.get("checks")
    if not isinstance(checks, list):
        raise ResponsiveGeometryFailure(f"Missing inspector child checks for {snapshot.get('name')}.")
    overflowing = [check for check in checks if isinstance(check, dict) and check.get("overflowsPanel")]
    if overflowing:
        raise ResponsiveGeometryFailure(
            f"Inspector child escaped panel in {snapshot.get('name')}: {overflowing[:3]!r}."
        )


def _require_metrics_selection(snapshot: dict[str, Any]) -> None:
    selection = snapshot.get("selection")
    if not isinstance(selection, dict) or int(selection.get("ariaSelectedCount", 0)) < 2:
        raise ResponsiveGeometryFailure(f"Metrics-left DOM selection was not preserved in {snapshot.get('name')}.")


def _visible_metrics_card(snapshot: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    name = snapshot.get("name")
    panel = snapshot.get("leftPanel")
    if not isinstance(panel, dict):
        raise ResponsiveGeometryFailure(f"Visible metrics-left panel is missing in {name}.")
    if panel.get("activeTool") != "metrics":
        raise ResponsiveGeometryFailure(f"Left panel did not render Metrics tool in {name}.")
    card = panel.get("selectedMetricsCard")
    if not isinstance(card, dict):
        raise ResponsiveGeometryFailure(f"Reserved metric selection region is missing in {name}.")
    if card.get("overflowsPanel") or int(card.get("childOverflowCount", 0)) > 0:
        raise ResponsiveGeometryFailure(
            f"Reserved metric selection region escaped the left panel in {name}: {card!r}."
        )
    return panel, card


def assert_metrics_left_760_observed(snapshot: dict[str, Any]) -> None:
    name = snapshot.get("name")
    state = snapshot.get("state")
    if not isinstance(state, dict) or state.get("activeLeftTool") != "metrics":
        raise ResponsiveGeometryFailure(f"Missing active metrics-left state for {name}.")
    if int(state.get("selectedCount", 0)) < 2:
        raise ResponsiveGeometryFailure(f"Metrics-left scenario did not keep selected items in {name}.")
    _require_metrics_selection(snapshot)
    viewport = snapshot.get("viewport")
    if not isinstance(viewport, dict) or int(viewport.get("width", 0)) != 760:
        raise ResponsiveGeometryFailure(f"Metrics-left R10 observation must run at 760px: {viewport!r}.")
    storage = snapshot.get("storage")
    if not isinstance(storage, dict) or storage.get("leftOpen") != "1" or storage.get("rightOpen") != "1":
        raise ResponsiveGeometryFailure(
            f"Metrics-left R10 observation must preserve both sidebar preferences: {storage!r}."
        )
    layout = snapshot.get("layout")
    if not isinstance(layout, dict) or layout.get("mode") != "narrow":
        raise ResponsiveGeometryFailure(f"Metrics-left R10 observation expected narrow mode: {layout!r}.")

    if _parse_px(f"{layout.get('effectiveLeftWidth', '0')}px") <= 0:
        if layout.get("leftSuppressionReason") not in {"insufficient-center-space", "viewport-too-narrow"}:
            raise ResponsiveGeometryFailure(
                f"Metrics-left panel was suppressed for an unexpected reason in {name}: {layout!r}."
            )
        return
    panel, _ = _visible_metrics_card(snapshot)
    if panel.get("horizontalOverflow"):
        raise ResponsiveGeometryFailure(f"Metrics-left panel has horizontal overflow in {name}.")


def assert_visible_metrics_left_contained(snapshot: dict[str, Any]) -> None:
    _require_metrics_selection(snapshot)
    panel, card = _visible_metrics_card(snapshot)
    if int(panel.get("contentOverflowCount", 0)) > 0:
        raise ResponsiveGeometryFailure(
            f"Visible metrics-left content escaped the panel in {snapshot.get('name')}: "
            f"{panel.get('contentOverflowExamples')!r}."
        )
    if float(card.get("scrollWidth", 0)) > float(card.get("clientWidth", 0)) + 1:
        raise ResponsiveGeometryFailure(
            f"Reserved metric selection region has horizontal overflow in {snapshot.get('name')}: "
            f"scrollWidth={card.get('scrollWidth')}, clientWidth={card.get('clientWidth')}."
        )
