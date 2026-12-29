from __future__ import annotations

from collections.abc import Iterator
from concurrent.futures import Future
from contextlib import ExitStack, closing, contextmanager
from dataclasses import dataclass, field, replace
from hashlib import sha256
from io import BytesIO
import os
import re
import socket
from threading import Lock
from time import monotonic
from typing import Any, Callable, Protocol
import urllib.error
from urllib.parse import urlparse

from ...http_safety import require_http_url
from ...media_errors import RemoteMediaNotFoundError, RemoteMediaReadError
from ..image_header import HeaderCapture, ImageHeader, has_complete_jpeg_header
from ..s3 import S3_DEPENDENCY_ERROR, create_s3_client
from .cache_policy import remote_cache_lifetime
from .paths import extract_name
from .probe_headers import (
    INITIAL_HEADER_BYTES,
    get_safe_remote_header_bytes,
    image_source_headers,
    parse_content_length,
    read_remote_header_bytes,
)

# Keep these exception classes as a cheap module-scope tuple: they do not create
# boto3 sessions or network clients, and exception handlers need concrete classes.
try:
    from botocore.exceptions import BotoCoreError, ClientError, NoCredentialsError
except ImportError:  # pragma: no cover - optional dependency
    _S3_CLIENT_EXCEPTIONS: tuple[type[BaseException], ...] = ()
else:  # pragma: no cover - exercised only when boto3/botocore is installed
    _S3_CLIENT_EXCEPTIONS = (BotoCoreError, ClientError, NoCredentialsError)

_HTTP_NOT_FOUND = 404
_HTTP_PERMISSION_CODES = frozenset({401, 403})
_HTTP_TIMEOUT_CODES = frozenset({408, 504})
_S3_NOT_FOUND_CODES = frozenset({"NoSuchKey", "NoSuchBucket", "NotFound", "404"})
_S3_PERMISSION_CODES = frozenset(
    {
        "AccessDenied",
        "Forbidden",
        "InvalidAccessKeyId",
        "SignatureDoesNotMatch",
        "Unauthorized",
    },
)
_HTTPX_MODULE: Any | None = None
HTTP_STREAM_MAX_BYTES = 512 * 1024 * 1024
HTTP_STREAM_CHUNK_SIZE = 64 * 1024
_MAX_IMAGE_HEADERS = 64
_IMAGE_HEADER_SECONDS = 30
_REMOTE_ERROR_BODY_MAX_BYTES = 64 * 1024
_S3_ERROR_CODE_PATTERN = re.compile(rb"<Code>\s*([A-Za-z0-9]+)\s*</Code>")
_PREFIX_RANGE = re.compile(r"bytes 0-([0-9]{1,10})/([0-9]{1,20})", re.I)


class HeaderDimensionReader(Protocol):
    def __call__(
        self, data: bytes, ext: str | None, /, *, require_complete_header: bool = False,
    ) -> tuple[int, int] | None: ...


def _require_httpx() -> Any:
    global _HTTPX_MODULE
    if _HTTPX_MODULE is None:
        import httpx

        _HTTPX_MODULE = httpx
    return _HTTPX_MODULE


def _exception_detail(exc: BaseException) -> str:
    text = str(exc).strip()
    return text or type(exc).__name__


def _remote_error_code(exc: BaseException) -> str | None:
    current: BaseException | None = exc
    seen: set[int] = set()
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        response = getattr(current, "response", None)
        if isinstance(response, dict):
            error = response.get("Error")
            if isinstance(error, dict):
                code = str(error.get("Code") or "").strip()
                if code:
                    return code
        current = current.__cause__ or current.__context__
    return None


def _remote_timeout_reason(exc: BaseException) -> bool:
    reason = getattr(exc, "reason", None)
    return isinstance(exc, (TimeoutError, socket.timeout)) or isinstance(reason, (TimeoutError, socket.timeout))


def _s3_http_error_code(response: Any) -> str | None:
    if response is None:
        return None
    header_code = str(getattr(response, "headers", {}).get("x-amz-error-code", "")).strip()
    if header_code:
        return header_code.split(":", 1)[0]

    body = bytearray()
    try:
        for chunk in response.iter_bytes(chunk_size=4096):
            if len(body) + len(chunk) > _REMOTE_ERROR_BODY_MAX_BYTES:
                return None
            body.extend(chunk)
    except (_require_httpx().HTTPError, OSError):
        # Keep the original HTTP status if the optional detail is unavailable.
        return None
    match = _S3_ERROR_CODE_PATTERN.search(body)
    return match.group(1).decode("ascii") if match else None


def _safe_range_header(value: str | None) -> str | None:
    raw = (value or "").strip()
    if not raw:
        return None
    if not raw.lower().startswith("bytes="):
        return None
    if "\r" in raw or "\n" in raw:
        return None
    return raw


@dataclass(frozen=True, slots=True)
class RemoteImage:
    data: bytes = field(repr=False)
    cacheable: bool
    capture: HeaderCapture | None = field(default=None, compare=False, repr=False)
    expires_at: float | None = None

    @classmethod
    def received(cls, data: bytes, deadline: float | None) -> RemoteImage:
        fresh = deadline is None or deadline > monotonic()
        return cls(data, fresh, expires_at=deadline if fresh else None)


@dataclass(slots=True)
class _ImageRead:
    future: Future[RemoteImage]
    jpeg_header_only: bool
    readers: int = 0
    render: _ImageRead | None = None


@dataclass(slots=True)
class RemoteMediaStream:
    path: str
    source: str
    response: Any
    max_bytes: int = HTTP_STREAM_MAX_BYTES

    @property
    def status_code(self) -> int:
        return int(getattr(self.response, "status_code", 200) or 200)

    @property
    def headers(self) -> Any:
        return getattr(self.response, "headers", {})

    def close(self) -> None:
        close = getattr(self.response, "close", None)
        if callable(close):
            close()

    @property
    def declared_too_large(self) -> bool:
        # HTTPX decodes compressed bodies. Only an identity length tells us
        # in advance how many bytes this response (or range) will deliver.
        expected = parse_content_length(self.headers.get("content-length"))
        return (
            expected is not None and expected > self.max_bytes
            and self.headers.get("content-encoding", "identity").lower() == "identity"
        )

    def _chunks(self, chunk_size: int | None) -> Iterator[bytes]:
        read = 0
        for chunk in self.response.iter_bytes(chunk_size=chunk_size):
            if not chunk:
                continue
            read += len(chunk)
            if read > self.max_bytes:
                raise RemoteMediaReadError(
                    self.path, self.source, "too_large", "remote original exceeds byte limit",
                )
            yield chunk

    def iter_bytes(self) -> Iterator[bytes]:
        with closing(self):
            yield from self._chunks(HTTP_STREAM_CHUNK_SIZE)

    def require_full_response(self) -> None:
        if self.status_code != 200 or "content-range" in self.headers:
            self.close()
            raise RemoteMediaReadError(self.path, self.source, "incomplete", "partial original")

    def _deadline(self) -> float | None:
        # Start the origin's freshness window before receiving any body bytes.
        remaining = remote_cache_lifetime(self.headers)
        return None if remaining is None else monotonic() + remaining

    def read_jpeg_header(self, limit: int) -> RemoteImage | None:
        """Accept only an exact, bounded prefix of an original within the download limit."""
        with closing(self):
            if self.status_code != 206 or self.headers.get("content-encoding", "identity").lower() != "identity":
                return None
            match = _PREFIX_RANGE.fullmatch(self.headers.get("content-range", ""))
            if not match:
                return None
            end, total = map(int, match.groups())
            if total > self.max_bytes:
                raise RemoteMediaReadError(
                    self.path, self.source, "too_large", "remote original exceeds byte limit",
                )
            size = min(total, limit)
            if end + 1 != size:
                return None
            if "content-length" in self.headers and parse_content_length(self.headers["content-length"]) != size:
                return None
            deadline = self._deadline()
            # Read one extra byte at most to detect an overlong chunked response.
            data, _ = read_remote_header_bytes(self.response, max_bytes=size + 1)
            if len(data) != size or not has_complete_jpeg_header(data):
                return None
            return RemoteImage.received(data, deadline)

    def read_image(self) -> RemoteImage:
        self.require_full_response()
        with closing(self), BytesIO() as output:
            deadline = self._deadline()
            expected = parse_content_length(self.headers.get("content-length"))
            encoded = self.headers.get("content-encoding", "identity").lower() != "identity"
            if self.declared_too_large:
                raise RemoteMediaReadError(
                    self.path, self.source, "too_large", "remote original exceeds byte limit",
                )
            # HTTPX's buffered read keeps every chunk until joining them into
            # another full-size allocation. Collect native chunks directly.
            output.writelines(self._chunks(None))
            received = self.response.num_bytes_downloaded if encoded else output.tell()
            if expected is not None and received != expected:
                raise RemoteMediaReadError(self.path, self.source, "incomplete", "truncated original")
            return RemoteImage.received(output.getvalue(), deadline)


@dataclass(slots=True)
class _RemoteClients:
    s3_lock: Lock = field(default_factory=Lock)
    s3_session: Any | None = None
    s3: Any | None = None
    s3_creations: int = 0
    http_lock: Lock = field(default_factory=Lock)
    http: Any | None = None


@dataclass(slots=True)
class MediaReadService:
    remote_header_bytes: int
    resolve_local_source: Callable[[str], str]
    is_s3_uri: Callable[[str], bool]
    is_http_url: Callable[[str], bool]
    read_dimensions_from_bytes: HeaderDimensionReader
    _clients: _RemoteClients = field(default_factory=_RemoteClients, kw_only=True, repr=False)
    _read_lock: Lock = field(default_factory=Lock, init=False)
    _reads: dict[str, _ImageRead] = field(default_factory=dict, init=False, repr=False)
    _headers: dict[bytes, HeaderCapture] = field(default_factory=dict, init=False, repr=False)
    _large_headers: set[str] = field(default_factory=set, init=False)

    @property
    def s3_client_creations(self) -> int:
        return self._clients.s3_creations

    def for_new_generation(self) -> MediaReadService:
        """Share connections without joining downloads from an older image column."""
        return replace(self, _clients=self._clients)

    def _header_dimensions(
        self,
        header: bytes | None,
        name: str,
        *,
        require_complete_header: bool = False,
    ) -> tuple[int, int] | None:
        if not header:
            return None
        ext = os.path.splitext(name)[1].lower().lstrip(".") or None
        return self.read_dimensions_from_bytes(header, ext, require_complete_header=require_complete_header)

    def get_safe_remote_header_info(
        self,
        url: str,
        name: str,
    ) -> tuple[tuple[int, int] | None, int | None]:
        header, total = get_safe_remote_header_bytes(url, max_bytes=self.remote_header_bytes)
        return self._header_dimensions(header, name), total

    def _ensure_s3_client(self) -> Any:
        clients = self._clients
        with clients.s3_lock:
            if clients.s3 is None:
                clients.s3_session, clients.s3 = create_s3_client()
                clients.s3_creations += 1
            return clients.s3

    def _ensure_http_client(self) -> Any:
        clients = self._clients
        with clients.http_lock:
            if clients.http is not None:
                return clients.http
            httpx = _require_httpx()
            clients.http = httpx.Client(
                follow_redirects=True,
                timeout=httpx.Timeout(connect=3.0, read=30.0, write=5.0, pool=5.0),
                limits=httpx.Limits(
                    max_connections=64,
                    max_keepalive_connections=32,
                    keepalive_expiry=30.0,
                ),
            )
            return clients.http

    def _http_stream(self, url: str, *, range_header: str | None = None) -> Any:
        headers = image_source_headers(range_header)
        client = self._ensure_http_client()
        request = client.build_request("GET", require_http_url(url), headers=headers)
        return client.send(request, stream=True)

    def get_presigned_url(self, s3_uri: str, expires_in: int = 3600) -> str:
        if not _S3_CLIENT_EXCEPTIONS:
            raise ImportError(S3_DEPENDENCY_ERROR)

        parsed = urlparse(s3_uri)
        bucket = parsed.netloc
        key = parsed.path.lstrip("/")
        if not bucket or not key:
            raise ValueError(f"Invalid S3 URI: {s3_uri}")

        try:
            s3_client = self._ensure_s3_client()
            return s3_client.generate_presigned_url(
                "get_object",
                Params={"Bucket": bucket, "Key": key},
                ExpiresIn=expires_in,
            )
        except _S3_CLIENT_EXCEPTIONS as exc:
            raise RuntimeError(f"Failed to presign S3 URI: {exc}") from exc

    def remote_access_url(self, source: str) -> str | None:
        try:
            return self._read_url(source, source)
        except (RemoteMediaReadError, RemoteMediaNotFoundError):
            return None

    def _read_url(self, path: str, source: str) -> str | None:
        if self.is_s3_uri(source):
            try:
                return self.get_presigned_url(source)
            except (ImportError, RuntimeError, ValueError, OSError, urllib.error.URLError) as exc:
                self._raise_remote_read_error(path, source, exc, default_category="s3")
        return source if self.is_http_url(source) else None

    def _fetch_header(self, url: str, size: int) -> tuple[bytes, int | None]:
        response = self._http_stream(url, range_header=f"bytes=0-{size - 1}")
        response.raise_for_status()
        with closing(response):
            # A server ignoring Range may already have sent a larger prefix.
            return read_remote_header_bytes(response, max_bytes=self.remote_header_bytes)

    def remote_header_info(
        self,
        source: str,
        name: str,
        *,
        path: str | None = None,
    ) -> tuple[tuple[int, int] | None, int | None]:
        logical_path = path or source
        url = self._read_url(logical_path, source)
        if url is None:
            return None, None
        suffix = os.path.splitext(extract_name(source))[1] or os.path.splitext(name)[1]
        ext = suffix.lower().lstrip(".")
        kind = "jpeg" if ext == "jpg" else ext
        maximum = self.remote_header_bytes
        initial = min(maximum, INITIAL_HEADER_BYTES.get(kind, maximum))
        with self._read_lock:
            requested = maximum if kind in self._large_headers else initial
        try:
            with self._remote_errors(logical_path, source):
                header, total = self._fetch_header(url, requested)
                if initial < maximum:
                    dims = self._header_dimensions(header[:initial], name, require_complete_header=True)
                    if dims:
                        # Leave a run of metadata-heavy photos as soon as a
                        # short prefix is sufficient again.
                        if requested == maximum:
                            with self._read_lock:
                                self._large_headers.discard(kind)
                        return dims, total
                if requested < maximum and len(header) < maximum and total != len(header):
                    # Late EXIF can swap width and height. Re-read the whole
                    # prefix to avoid combining bytes from different versions.
                    # Skip the short request on subsequent photos of this type.
                    with self._read_lock:
                        self._large_headers.add(kind)
                    header, total = self._fetch_header(url, maximum)
        except (RemoteMediaReadError, RemoteMediaNotFoundError):
            # HTTP probes are best effort. S3 permission failures must abort indexing.
            if self.is_s3_uri(source):
                raise
            return None, None
        # Keep dimensions unknown when even the maximum prefix could miss
        # rotation metadata. A later full image read supplies the true size.
        return self._header_dimensions(header, name, require_complete_header=total != len(header)), total

    def _raise_http_read_error(
        self,
        path: str,
        source: str,
        exc: urllib.error.HTTPError,
    ) -> None:
        self._raise_http_status_read_error(path, source, exc.code, cause=exc)

    def _raise_http_status_read_error(
        self,
        path: str,
        source: str,
        status_code: int,
        *,
        cause: BaseException | None = None,
        error_code: str | None = None,
    ) -> None:
        reason = error_code or f"HTTP {status_code}"
        if error_code in _S3_NOT_FOUND_CODES:
            raise RemoteMediaNotFoundError(path, source, reason) from cause
        if error_code in _S3_PERMISSION_CODES:
            raise RemoteMediaReadError(
                path,
                source,
                "permission",
                reason,
                error_code=error_code,
            ) from cause
        if status_code == _HTTP_NOT_FOUND:
            raise RemoteMediaNotFoundError(path, source, reason) from cause
        if status_code in _HTTP_PERMISSION_CODES:
            raise RemoteMediaReadError(path, source, "permission", reason) from cause
        if status_code in _HTTP_TIMEOUT_CODES:
            raise RemoteMediaReadError(path, source, "timeout", reason) from cause
        raise RemoteMediaReadError(path, source, "http", reason) from cause

    def _raise_remote_read_error(
        self,
        path: str,
        source: str,
        exc: BaseException,
        *,
        default_category: str,
    ) -> None:
        if isinstance(exc, urllib.error.HTTPError):
            self._raise_http_read_error(path, source, exc)
        detail = _exception_detail(exc)
        lower_detail = detail.lower()
        error_code = _remote_error_code(exc)
        if error_code in _S3_NOT_FOUND_CODES:
            raise RemoteMediaNotFoundError(path, source, error_code) from exc
        if error_code in _S3_PERMISSION_CODES or "credential" in lower_detail:
            raise RemoteMediaReadError(
                path,
                source,
                "permission",
                detail,
                error_code=error_code,
            ) from exc
        if _remote_timeout_reason(exc):
            raise RemoteMediaReadError(path, source, "timeout", detail) from exc
        raise RemoteMediaReadError(path, source, default_category, detail) from exc

    @contextmanager
    def _remote_errors(self, path: str, source: str) -> Iterator[None]:
        httpx = _require_httpx()
        try:
            yield
        except httpx.HTTPStatusError as exc:
            with closing(exc.response):
                error_code = _s3_http_error_code(exc.response) if self.is_s3_uri(source) else None
            self._raise_http_status_read_error(
                path,
                source,
                exc.response.status_code,
                cause=exc,
                error_code=error_code,
            )
        except httpx.TimeoutException as exc:
            raise RemoteMediaReadError(path, source, "timeout", _exception_detail(exc)) from exc
        except (httpx.HTTPError, httpx.InvalidURL, ValueError, OSError) as exc:
            category = "s3" if self.is_s3_uri(source) else "network"
            self._raise_remote_read_error(path, source, exc, default_category=category)

    def cached_image_header(self, source: str) -> ImageHeader | None:
        key = sha256(source.encode()).digest()
        with self._read_lock:
            slot = self._headers.get(key)
            if slot and slot.expires > monotonic():
                return slot.header
            self._headers.pop(key, None)
        return None

    def read_remote_image(
        self, path: str, source: str, *, lifetime: ExitStack | None = None,
    ) -> RemoteImage | None:
        return self._shared_read(path, source, lifetime=lifetime)

    def read_remote_metadata(self, path: str, source: str, fmt: str, size: int) -> RemoteImage | None:
        # PNG can carry text after IDAT, and WebP EXIF can follow the pixels.
        prefix = fmt == "jpeg" and (not size or size > INITIAL_HEADER_BYTES["jpeg"])
        return self._shared_read(path, source, jpeg_header_only=prefix)

    def _shared_read(
        self, path: str, source: str, *, lifetime: ExitStack | None = None, jpeg_header_only: bool = False,
    ) -> RemoteImage | None:
        """Metadata can join a display read. A display read must never wait for or use a prefix."""
        if not (self.is_s3_uri(source) or self.is_http_url(source)):
            return None
        with self._read_lock:
            read = self._reads.get(source)
            if read is None or (read.jpeg_header_only and not jpeg_header_only):
                incoming = _ImageRead(Future(), jpeg_header_only)
                if read is not None:
                    # If the range is ignored or incomplete, the already waiting
                    # Inspector can use this render even if its GET finishes first.
                    read.render = incoming
                read = self._reads[source] = incoming
                # Supersede old metadata, including any still being decoded by an earlier render.
                self._headers.pop(sha256(source.encode()).digest(), None)
            owner = read.readers == 0
            read.readers += 1
        held = False
        try:
            image = self._load_image(path, source, read) if owner else self._read_result(path, source, read)
            if lifetime is not None and image.cacheable and image.expires_at is None:
                # Each overlapping decoder owns its own reference. The last
                # worker releases the original, even if the first is finished.
                lifetime.callback(self._finish_read, source, read)
                held = True
            return image
        finally:
            if not held:
                self._finish_read(source, read)

    @staticmethod
    def _read_result(path: str, source: str, read: _ImageRead) -> RemoteImage:
        try:
            return read.future.result()
        except RemoteMediaNotFoundError as exc:
            raise RemoteMediaNotFoundError(path, source, exc.reason) from exc
        except RemoteMediaReadError as exc:
            raise RemoteMediaReadError(
                path, source, exc.category, exc.reason.removeprefix(f"{exc.category}: "),
                error_code=exc.error_code,
            ) from exc

    def _load_image(self, path: str, source: str, read: _ImageRead) -> RemoteImage:
        try:
            image = self._download(path, source, read)
            if image.cacheable and image.capture is None:
                expires = monotonic() + _IMAGE_HEADER_SECONDS
                if image.expires_at is not None:
                    expires = min(expires, image.expires_at)
                image = replace(image, capture=HeaderCapture(expires))
        except BaseException as exc:
            with self._read_lock:
                if self._reads.get(source) is read:
                    del self._reads[source]
            read.future.set_exception(exc)
            raise
        with self._read_lock:
            # A render may have started while the Inspector was fetching its
            # range. Never publish an older header over that response.
            if self._reads.get(source) is read:
                if image.capture is not None:
                    if len(self._headers) >= _MAX_IMAGE_HEADERS:
                        self._headers.pop(next(iter(self._headers)))
                    self._headers[sha256(source.encode()).digest()] = image.capture
                if not image.cacheable or image.expires_at is not None:
                    del self._reads[source]
        read.future.set_result(image)
        return image

    def _download(self, path: str, source: str, read: _ImageRead) -> RemoteImage:
        stream = None
        if read.jpeg_header_only:
            limit = min(self.remote_header_bytes, INITIAL_HEADER_BYTES["jpeg"])
            url = self._read_url(path, source)
            assert url is not None
            with self._remote_errors(path, source):
                response = self._http_stream(url, range_header=f"bytes=0-{limit - 1}")
                if response.status_code in (400, 416, 501):
                    response.close()
                else:
                    response.raise_for_status()
                    stream = RemoteMediaStream(path, source, response)
                    if stream.status_code == 206:
                        header = stream.read_jpeg_header(limit)
                        if header is not None:
                            return header
                        stream = None
            # An ignored range is already a full response. For an incomplete
            # prefix, re-read from byte zero rather than splice two versions.
            with self._read_lock:
                read.jpeg_header_only = False
            if read.render is not None:
                if stream is not None:
                    stream.close()
                return self._read_result(path, source, read.render)
        if stream is None:
            stream = self.open_remote_stream(path, source)
        assert stream is not None
        with self._remote_errors(path, source):
            return stream.read_image()

    def _finish_read(self, source: str, read: _ImageRead) -> None:
        with self._read_lock:
            read.readers -= 1
            if not read.readers and self._reads.get(source) is read:
                del self._reads[source]

    def read_bytes(self, path: str, source: str) -> bytes:
        image = self.read_remote_image(path, source)
        if image is not None:
            return image.data
        try:
            resolved = self.resolve_local_source(source)
        except ValueError as exc:
            raise FileNotFoundError(path) from exc
        with open(resolved, "rb") as handle:
            return handle.read()

    def open_remote_stream(
        self,
        path: str,
        source: str,
        *,
        range_header: str | None = None,
    ) -> RemoteMediaStream | None:
        url = self._read_url(path, source)
        if url is None:
            return None

        safe_range = _safe_range_header(range_header)
        with self._remote_errors(path, source):
            response = self._http_stream(url, range_header=safe_range)
            response.raise_for_status()
        stream = RemoteMediaStream(path=path, source=source, response=response)
        # Never start a full download with a cached prefix from a prior probe.
        if safe_range is None or stream.status_code != 206:
            stream.require_full_response()
        return stream
