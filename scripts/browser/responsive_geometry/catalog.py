from __future__ import annotations

from functools import partial

from scripts.browser.responsive_geometry.types import Scenario


def layout_scenario_catalog() -> list[Scenario]:
    search = partial(Scenario, open_mobile_search=True)
    inspector = partial(Scenario, select_first=True, assert_inspector=True)
    return [
        Scenario("desktop-open-oversized", 1440, 900),
        Scenario("phone-open-oversized", 320, 700, has_touch=True),
        Scenario("phone-toolbar-360", 360, 700, has_touch=True),
        Scenario("phone-toolbar-390", 390, 700, has_touch=True),
        search("phone-search-open-320", 320, 700, has_touch=True),
        search("narrow-search-open-640", 640, 760, has_touch=True),
        search("narrow-search-open-760", 760, 760),
        search("narrow-search-open-900", 900, 760),
        search("short-search-open-760", 760, 430),
        inspector("inspector-phone-suppressed-480", 480, 760, has_touch=True),
        inspector("inspector-short-narrow-760", 760, 430),
        inspector("inspector-short-tablet-1024", 1024, 480),
        inspector("inspector-allowed-900", 900, 760),
    ]
