from __future__ import annotations

from typing import Any
from urllib.parse import parse_qs, urlparse

from scripts.browser.overall_cleanup.support import OverallCleanupBrowserFailure


def is_media_request(url: str) -> bool:
    path = urlparse(url).path
    return path.endswith("/thumb") or path.endswith("/file")


class HeldOriginal:
    """Keep one image pending while Playwright interacts with the page."""

    def __init__(self, page: Any, target_path: str) -> None:
        self._routes: list[Any] = []
        self._count = 0

        def intercept(route: Any) -> None:
            self._count += 1
            query = parse_qs(urlparse(route.request.url).query)
            if query.get("path") == [target_path]:
                self._routes.append(route)
            else:
                route.continue_()

        self._page = page
        self._intercept = intercept
        page.route("**/file?*", intercept)

    def release(self) -> dict[str, int]:
        if not self._routes:
            raise OverallCleanupBrowserFailure("The original image was not held during the interaction.")
        for route in self._routes:
            route.continue_()
        self._page.unroute("**/file?*", self._intercept)
        return {"count": self._count, "delayed": len(self._routes)}
