from __future__ import annotations

from collections.abc import Callable, Iterable, Iterator
from contextlib import contextmanager
import io
import json
from os import PathLike
from pathlib import Path
from typing import Any, BinaryIO, TypeAlias
import zlib

from PIL import Image, PngImagePlugin, ExifTags, UnidentifiedImageError

from ..storage.image_header import HeaderCapture, ImageHeader, PngTextChunk, png_text_chunks


ImageMetadataInput: TypeAlias = str | PathLike[str] | BinaryIO | ImageHeader


_QUICK_FIELDS = ("parameters", "Software", "prompt", "Description")
# Pillow fields take priority, then the first matching EXIF tag in this order.
_QUICK_EXIF_FIELDS = {
    "Software": "Software",
    "ImageDescription": "Description",
    "UserComment": "parameters",
    "XPComment": "Description",
    "Comment": "Description",
}
_PNG_QFTY_META_KEY = "qfty_meta"


def _normalize_quick_view_scalar(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (bytes, bytearray)):
        return _decode_bytes(bytes(value)).strip()
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(value).strip()


def _is_absolute_path_like(value: str) -> bool:
    if value.startswith(("/", "\\")):
        return True
    return len(value) > 2 and value[1] == ":" and value[2] in ("/", "\\")


def _format_model_value(value: Any) -> str:
    text = _normalize_quick_view_scalar(value)
    if _is_absolute_path_like(text):
        return Path(text).name or text
    return text


def _format_lora_value(value: Any) -> str:
    if isinstance(value, dict):
        formatted: list[str] = []
        for raw_name, raw_weight in value.items():
            name = _format_model_value(raw_name)
            if not name:
                continue
            weight = _normalize_quick_view_scalar(raw_weight)
            if weight and weight not in ("1", "1.0", "1.00"):
                formatted.append(f"{name} ({weight})")
            else:
                formatted.append(name)
        return ", ".join(formatted)
    if isinstance(value, (list, tuple, set)):
        formatted = [_format_lora_value(item) for item in value]
        return ", ".join(item for item in formatted if item)
    return _format_model_value(value)


def _parse_qfty_meta_payload(value: Any) -> dict[str, Any]:
    if isinstance(value, dict):
        return value
    text = _normalize_quick_view_scalar(value)
    if not text:
        return {}
    try:
        parsed = json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _extract_qfty_meta_payload(
    pil_info: dict[str, Any],
    found_text_chunks: list[dict[str, str]],
) -> dict[str, Any]:
    payload = _parse_qfty_meta_payload(pil_info.get(_PNG_QFTY_META_KEY))
    if payload:
        return payload
    for chunk in found_text_chunks:
        if chunk.get("keyword") != _PNG_QFTY_META_KEY:
            continue
        payload = _parse_qfty_meta_payload(chunk.get("text"))
        if payload:
            return payload
    return {}


def _build_png_quick_view_defaults(
    pil_info: dict[str, Any],
    quick_fields: dict[str, Any],
    found_text_chunks: list[dict[str, str]],
) -> dict[str, str]:
    meta = _extract_qfty_meta_payload(pil_info, found_text_chunks)

    def first(format_value: Callable[[Any], str], keys: tuple[str, ...], *fallback: str) -> str:
        for fields, names in ((meta, keys), (quick_fields, fallback)):
            for name in names:
                if name in fields and (value := format_value(fields[name])):
                    return value
        return ""

    return {
        "prompt": first(
            _normalize_quick_view_scalar, ("prompt", "prompt_t2i", "prompt_i2i"),
            "prompt", "Description", "parameters",
        ),
        "model": first(
            _format_model_value, ("model", "model_name", "model_dir", "ckpt", "i2i_model_path"), "Software",
        ),
        "lora": first(_format_lora_value, ("lora", "loras", "t2i_loras", "i2i_loras"), "lora"),
    }


@contextmanager
def _metadata_stream(file_obj: ImageMetadataInput, label: str) -> Iterator[BinaryIO | ImageHeader]:
    if isinstance(file_obj, ImageHeader):
        yield file_obj
    elif isinstance(file_obj, (str, PathLike)):
        if label == "WebP":
            # The WebP decoder consumes the entire input. Read it once so that
            # Pillow's format probes cannot cause a second full-size allocation.
            with io.BytesIO(Path(file_obj).read_bytes()) as source:
                yield source
        else:
            # JPEG stops at the first scan. PNG visits every chunk header,
            # so let the filesystem choose read-ahead for sequential access.
            with open(file_obj, "rb", buffering=16 * 1024 if label == "JPEG" else -1) as source:
                yield source
    elif getattr(file_obj, "seekable", lambda: False)() and file_obj.tell() == 0:
        if not isinstance(file_obj.read(0), bytes):
            raise TypeError("metadata reader file-like input must return bytes")
        yield file_obj
    else:
        data = file_obj.read()
        if not isinstance(data, bytes):
            raise TypeError("metadata reader file-like input must return bytes")
        with io.BytesIO(data) as source:
            yield source


def _pillow_error(label: str, error: Exception) -> dict[str, str]:
    if isinstance(error, OSError) and error.errno is not None:
        raise error
    # Pillow includes the local file handle (and original path) on failed identification.
    detail = "cannot identify image file" if isinstance(error, UnidentifiedImageError) else str(error)
    return {"_error": f"Pillow failed to open {label}: {detail}"}


def _decode_bytes(value: bytes) -> str:
    try:
        return value.decode()
    except UnicodeDecodeError:
        return value.decode("latin-1")


def _decode_exif_user_comment(value: bytes) -> str:
    # Each UserComment encoding designator occupies eight bytes, including padding.
    if len(value) >= 8:
        for prefix, encoding in ((b"ASCII", "ascii"), (b"UNICODE", "utf-16-le"), (b"JIS", "shift_jis")):
            if value.startswith(prefix):
                return value[8:].decode(encoding, "replace").rstrip("\x00")
    return _decode_bytes(value)


def _decode_exif_value(value: Any, tag_name: str | None = None) -> Any:
    if isinstance(value, (bytes, bytearray)):
        raw = bytes(value)
        if tag_name == "UserComment":
            return _decode_exif_user_comment(raw)
        if tag_name and tag_name.startswith("XP"):
            return raw.decode("utf-16-le", "replace").rstrip("\x00")
        return _decode_bytes(raw)
    if isinstance(value, (list, tuple, set)):
        return [_decode_exif_value(v, tag_name) for v in value]
    if isinstance(value, dict):
        return {str(k): _decode_exif_value(v, tag_name) for k, v in value.items()}
    if hasattr(value, "numerator") and hasattr(value, "denominator"):
        try:
            return float(value)
        except (TypeError, ValueError, ZeroDivisionError):
            return str(value)
    return value


def _normalize_pil_info(info: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in info.items():
        if k in ("exif", "icc_profile") and isinstance(v, (bytes, bytearray)):
            out[k] = f"bytes[{len(v)}]"
        elif isinstance(v, PngImagePlugin.PngInfo):
            out[k] = "PngInfo(...)"
        elif isinstance(v, (bytes, bytearray, list, tuple, set, dict)):
            out[k] = _decode_exif_value(v)
        else:
            out[k] = v
    return out


def _exif_to_dict(exif: Image.Exif) -> dict[str, Any]:
    if not exif:
        return {}
    out: dict[str, Any] = {}
    for tag_id, value in exif.items():
        tag_name = ExifTags.TAGS.get(tag_id, str(tag_id))
        if tag_name == "GPSInfo" and isinstance(value, dict):
            gps_out = {}
            for gps_id, gps_val in value.items():
                gps_name = ExifTags.GPSTAGS.get(gps_id, str(gps_id))
                gps_out[gps_name] = _decode_exif_value(gps_val, gps_name)
            out[tag_name] = gps_out
            continue
        out[tag_name] = _decode_exif_value(value, tag_name)
    return out


def _build_quick_fields(pil_info: dict[str, Any], exif: dict[str, Any] | None = None) -> dict[str, Any]:
    fields = {key: pil_info[key] for key in _QUICK_FIELDS if key in pil_info}
    if exif:
        for tag, key in _QUICK_EXIF_FIELDS.items():
            if tag in exif:
                fields.setdefault(key, exif[tag])
    return fields


@contextmanager
def _exif_image(file_obj: BinaryIO | ImageHeader, capture: HeaderCapture | None) -> Iterator[Image.Image]:
    if isinstance(file_obj, ImageHeader):
        # Pillow resolves JPEG/WebP EXIF and XMP orientation from .info alone.
        # Keep parsing lazy without retaining a decoder, pixels or a file handle.
        image = Image.Image()
        image.info = file_obj.info.copy()
        yield image
    else:
        with Image.open(file_obj) as image:
            if capture:
                capture.remember(image, file_obj)
            yield image


def _read_exif_image_info(
    file_obj: ImageMetadataInput, label: str, capture: HeaderCapture | None,
) -> dict[str, Any]:
    with _metadata_stream(file_obj, label) as source:
        try:
            with _exif_image(source, capture) as img:
                pil_info = _normalize_pil_info(img.info)
                exif = _exif_to_dict(img.getexif())
                xmp_raw = img.info.get("xmp") or img.info.get("XML:com.adobe.xmp")
                xmp = _decode_bytes(xmp_raw) if isinstance(xmp_raw, (bytes, bytearray)) else xmp_raw
        except (OSError, TypeError, ValueError) as e:
            pil_info = _pillow_error(label, e)
            exif = {}
            xmp = None
    return {
        "exif": exif,
        "xmp": xmp,
        "pil_info": pil_info,
        "quick_fields": _build_quick_fields(pil_info, exif),
    }


def _parse_png_text_chunks(chunks: Iterable[PngTextChunk]) -> list[dict[str, str]]:
    result = []
    for kind, data in chunks:
        try:
            key, payload = data.split(b"\0", 1)
            chunk = {"type": kind.decode("ascii"), "keyword": key.decode("latin-1")}
            if kind == b"iTXt":
                # Two compression bytes, then language, translated key and UTF-8 text.
                language, translated, text = payload[2:].split(b"\0", 2)
                if payload[:2] == b"\x01\x00":
                    text = zlib.decompress(text)
                chunk["language_tag"] = language.decode("ascii", "replace")
                chunk["translated_keyword"] = translated.decode("utf-8", "replace")
                chunk["text"] = text.decode("utf-8", "replace")
            else:
                if kind == b"zTXt":
                    if not payload.startswith(b"\0"):
                        continue
                    payload = zlib.decompress(payload[1:])
                chunk["text"] = payload.decode("latin-1")
        except (ValueError, zlib.error):
            # One incomplete text chunk must not hide later metadata.
            continue
        result.append(chunk)
    return result


def read_png_info(file_obj: ImageMetadataInput, *, capture: HeaderCapture | None = None) -> dict[str, Any]:
    """Return the original PNG's text, Pillow fields and Quick View values."""
    with _metadata_stream(file_obj, "PNG") as source:
        if isinstance(source, ImageHeader):
            found_text_chunks = _parse_png_text_chunks(source.png_text)
            pil_info = _normalize_pil_info(source.info)
        else:
            # Parse Pillow's fields while the first block is still buffered.
            # Revisiting it after the text scan can cost a multi-MiB FSx read.
            end = source.seek(0, 2)
            try:
                with Image.open(source, formats=("PNG",)) as img:
                    pil_info = _normalize_pil_info(img.info)
                    if capture:
                        capture.remember(img, source)
            except (OSError, TypeError, ValueError) as e:
                pil_info = _pillow_error("PNG", e)
            # A successful capture already scanned the text after the last IDAT.
            header = capture.header if capture else None
            chunks = header.png_text if header and header.format == "png" else png_text_chunks(source, end=end)
            found_text_chunks = _parse_png_text_chunks(chunks)

    quick_fields = _build_quick_fields(pil_info)
    for chunk in found_text_chunks:
        if chunk["keyword"] in _QUICK_FIELDS:
            quick_fields.setdefault(chunk["keyword"], chunk["text"])

    quick_view_defaults = _build_png_quick_view_defaults(pil_info, quick_fields, found_text_chunks)

    return {
        "found_text_chunks": found_text_chunks,
        "pil_info": pil_info,
        "quick_fields": quick_fields,
        "quick_view_defaults": quick_view_defaults,
    }


def read_jpeg_info(file_obj: ImageMetadataInput, *, capture: HeaderCapture | None = None) -> dict[str, Any]:
    return _read_exif_image_info(file_obj, "JPEG", capture)


def read_webp_info(file_obj: ImageMetadataInput, *, capture: HeaderCapture | None = None) -> dict[str, Any]:
    return _read_exif_image_info(file_obj, "WebP", capture)
