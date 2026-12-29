from __future__ import annotations

import ipaddress
import socket
from typing import Callable, TypeAlias, Any
import urllib.error
import urllib.request
from urllib.parse import urlparse

Resolver: TypeAlias = Callable[..., list[tuple[Any, Any, Any, str, tuple[Any, ...]]]]
HEADER_FETCH_ERRORS: tuple[type[BaseException], ...] = (
    OSError,
    ValueError,
    urllib.error.URLError,
)

# VP8, VP8L and VP8X all contain the canvas size in the first 30 bytes.
# Leave room for metadata before the first pixels in JPEG and PNG.
INITIAL_HEADER_BYTES = {"webp": 30, "png": 8 * 1024, "jpeg": 16 * 1024}


def image_source_headers(range_header: str | None = None) -> dict[str, str]:
    # CDNs may transcode for explicit codec preferences or a different user
    # agent. Probe offsets, metadata and downloads must refer to the same file.
    headers = {
        "Accept": "image/*,*/*;q=0.1",
        "Accept-Encoding": "identity",
        "Cache-Control": "no-transform",
        "User-Agent": "lenslet-image-fetch/1.0",
    }
    if range_header is not None:
        headers["Range"] = range_header
    return headers


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001
        raise urllib.error.HTTPError(newurl, code, "redirect blocked", headers, fp)


def parse_content_range(header: str) -> int | None:
    try:
        if "/" not in header:
            return None
        total = header.split("/")[-1].strip()
        if total == "*":
            return None
        return int(total)
    except ValueError:
        return None


def parse_content_length(header: str | None) -> int | None:
    if not header:
        return None
    try:
        return int(header)
    except ValueError:
        return None


def remote_url_has_public_address(url: str, *, resolver: Resolver = socket.getaddrinfo) -> bool:
    endpoint = _remote_endpoint(url)
    if endpoint is None:
        return False
    host, port = endpoint
    addresses = _resolved_addresses(host, port, resolver)
    return bool(addresses) and all(address.is_global for address in addresses)


def get_safe_remote_header_bytes(
    url: str,
    *,
    max_bytes: int,
    timeout: float = 3.0,
) -> tuple[bytes | None, int | None]:
    if not remote_url_has_public_address(url):
        return None, None

    try:
        req = urllib.request.Request(url, headers=image_source_headers(f"bytes=0-{max_bytes - 1}"))
        opener = urllib.request.build_opener(NoRedirectHandler)
        with opener.open(req, timeout=timeout) as response:
            data = response.read(max_bytes)
            total = _response_total_size(response.headers)
            return data, total
    except HEADER_FETCH_ERRORS:
        return None, None


def read_remote_header_bytes(
    response: Any,
    *,
    max_bytes: int,
) -> tuple[bytes, int | None]:
    """Finish an exact range so HTTPX can reuse its connection. Never drain an ignored range."""
    expected = parse_content_length(response.headers.get("content-length"))
    data = bytearray()
    for chunk in response.iter_bytes():
        remaining = max_bytes - len(data)
        data.extend(chunk[:remaining])
        if len(chunk) > remaining or (len(data) == max_bytes and expected != max_bytes):
            break
    return bytes(data), _response_total_size(response.headers, partial=response.status_code == 206)


def _response_total_size(headers: Any, *, partial: bool = False) -> int | None:
    content_range = headers.get("Content-Range")
    if content_range:
        return parse_content_range(content_range)
    if partial:
        return None
    return parse_content_length(headers.get("Content-Length"))


def _remote_endpoint(url: str) -> tuple[str, int] | None:
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"}:
        return None
    if parsed.username or parsed.password:
        return None
    if parsed.port not in {None, 80, 443}:
        return None

    host = parsed.hostname
    if not host:
        return None
    port = parsed.port or (443 if parsed.scheme == "https" else 80)
    return host, port


def _resolved_addresses(
    host: str,
    port: int,
    resolver: Resolver,
) -> list[ipaddress.IPv4Address | ipaddress.IPv6Address]:
    try:
        literal_address = ipaddress.ip_address(host)
    except ValueError:
        literal_address = None
    if literal_address is not None:
        return [literal_address]

    try:
        infos = resolver(host, port, type=socket.SOCK_STREAM)
    except socket.gaierror:
        return []

    addresses: list[ipaddress.IPv4Address | ipaddress.IPv6Address] = []
    for info in infos:
        sockaddr = info[4]
        if not sockaddr:
            continue
        try:
            addresses.append(ipaddress.ip_address(str(sockaddr[0])))
        except ValueError:
            return []
    return addresses
