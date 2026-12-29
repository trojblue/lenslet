from __future__ import annotations

from collections.abc import Iterable, Iterator
from contextlib import contextmanager
import io
import json
from os import PathLike
from pathlib import Path
from typing import Any, BinaryIO, Dict, List, TypeAlias
import zlib

from PIL import Image, PngImagePlugin, ExifTags, UnidentifiedImageError

from ..storage.image_header import HeaderCapture, ImageHeader, PngTextChunk, png_text_chunks


ImageMetadataInput: TypeAlias = str | PathLike[str] | BinaryIO | ImageHeader


_EXIF_TAGS = ExifTags.TAGS
_EXIF_GPS_TAGS = ExifTags.GPSTAGS
_QUICK_FIELDS = ("parameters", "Software", "prompt", "Description")
_QUICK_EXIF_FIELDS = ("Software", "ImageDescription", "UserComment", "XPComment", "Comment")
_PNG_QFTY_META_KEY = "qfty_meta"


def _empty_quick_view_defaults() -> Dict[str, str]:
    return {
        "prompt": "",
        "model": "",
        "lora": "",
    }


def _normalize_quick_view_scalar(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, (bytes, bytearray)):
        return _decode_bytes(bytes(value)).strip()
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    return str(value).strip()


def _is_absolute_path_like(value: str) -> bool:
    if value.startswith(("/", "\\")):
        return True
    return len(value) > 2 and value[1] == ":" and value[2] in ("/", "\\")


def _format_model_value(value: Any) -> str:
    text = _normalize_quick_view_scalar(value)
    if not text:
        return ""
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


def _parse_qfty_meta_payload(value: Any) -> Dict[str, Any]:
    if isinstance(value, dict):
        return value
    text = _normalize_quick_view_scalar(value)
    if not text:
        return {}
    try:
        parsed = json.loads(text)
    except (json.JSONDecodeError, TypeError):
        return {}
    if isinstance(parsed, dict):
        return parsed
    return {}


def _extract_qfty_meta_payload(
    pil_info: Dict[str, Any],
    found_text_chunks: List[Dict[str, Any]],
) -> Dict[str, Any]:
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


def _first_non_empty(values: list[str]) -> str:
    for value in values:
        if value:
            return value
    return ""


def _build_png_quick_view_defaults(
    pil_info: Dict[str, Any],
    quick_fields: Dict[str, Any],
    found_text_chunks: List[Dict[str, Any]],
) -> Dict[str, str]:
    quick_view_defaults = _empty_quick_view_defaults()
    qfty_meta = _extract_qfty_meta_payload(pil_info, found_text_chunks)

    quick_view_defaults["prompt"] = _first_non_empty([
        _normalize_quick_view_scalar(qfty_meta.get("prompt")),
        _normalize_quick_view_scalar(qfty_meta.get("prompt_t2i")),
        _normalize_quick_view_scalar(qfty_meta.get("prompt_i2i")),
        _normalize_quick_view_scalar(quick_fields.get("prompt")),
        _normalize_quick_view_scalar(quick_fields.get("Description")),
        _normalize_quick_view_scalar(quick_fields.get("parameters")),
    ])
    quick_view_defaults["model"] = _first_non_empty([
        _format_model_value(qfty_meta.get("model")),
        _format_model_value(qfty_meta.get("model_name")),
        _format_model_value(qfty_meta.get("model_dir")),
        _format_model_value(qfty_meta.get("ckpt")),
        _format_model_value(qfty_meta.get("i2i_model_path")),
        _format_model_value(quick_fields.get("Software")),
    ])
    quick_view_defaults["lora"] = _first_non_empty([
        _format_lora_value(qfty_meta.get("lora")),
        _format_lora_value(qfty_meta.get("loras")),
        _format_lora_value(qfty_meta.get("t2i_loras")),
        _format_lora_value(qfty_meta.get("i2i_loras")),
        _format_lora_value(quick_fields.get("lora")),
    ])
    return quick_view_defaults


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
    for enc in ("utf-8", "latin-1"):
        decoded = _decode_bytes_with(value, enc)
        if decoded is not None:
            return decoded
    return repr(value)


def _decode_bytes_with(value: bytes, encoding: str) -> str | None:
    try:
        return value.decode(encoding)
    except (LookupError, UnicodeDecodeError):
        return None


def _decode_exif_user_comment(value: bytes) -> str:
    # EXIF UserComment: 8-byte code prefix + comment data
    if len(value) >= 8:
        prefix = value[:8]
        body = value[8:]
        if prefix.startswith(b"ASCII"):
            return body.decode("ascii", "replace").rstrip("\x00")
        if prefix.startswith(b"UNICODE"):
            for enc in ("utf-16-le", "utf-16-be", "utf-8"):
                decoded = _decode_bytes_with_errors(body, enc, "replace")
                if decoded is not None:
                    return decoded.rstrip("\x00")
            return _decode_bytes(body)
        if prefix.startswith(b"JIS"):
            return body.decode("shift_jis", "replace").rstrip("\x00")
    return _decode_bytes(value)


def _decode_bytes_with_errors(value: bytes, encoding: str, errors: str) -> str | None:
    try:
        return value.decode(encoding, errors)
    except (LookupError, UnicodeDecodeError):
        return None


def _decode_exif_value(value: Any, tag_name: str | None = None) -> Any:
    if isinstance(value, (bytes, bytearray)):
        raw = bytes(value)
        if tag_name == "UserComment":
            return _decode_exif_user_comment(raw)
        if tag_name and tag_name.startswith("XP"):
            # XP* fields are UTF-16LE null-terminated
            try:
                return raw.decode("utf-16-le", "replace").rstrip("\x00")
            except UnicodeDecodeError:
                return _decode_bytes(raw)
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


def _normalize_pil_info(info: Dict[str, Any]) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for k, v in info.items():
        if k in ("exif", "icc_profile") and isinstance(v, (bytes, bytearray)):
            out[k] = f"bytes[{len(v)}]"
            continue
        if isinstance(v, PngImagePlugin.PngInfo):
            out[k] = "PngInfo(...)"
            continue
        if isinstance(v, (bytes, bytearray)):
            out[k] = _decode_bytes(bytes(v))
            continue
        if isinstance(v, (list, tuple, set)):
            out[k] = [_decode_exif_value(item) for item in v]
            continue
        if isinstance(v, dict):
            out[k] = {str(kk): _decode_exif_value(vv) for kk, vv in v.items()}
            continue
        out[k] = v
    return out


def _exif_to_dict(exif) -> Dict[str, Any]:
    if not exif:
        return {}
    out: Dict[str, Any] = {}
    for tag_id, value in exif.items():
        tag_name = _EXIF_TAGS.get(tag_id, str(tag_id))
        if tag_name == "GPSInfo" and isinstance(value, dict):
            gps_out = {}
            for gps_id, gps_val in value.items():
                gps_name = _EXIF_GPS_TAGS.get(gps_id, str(gps_id))
                gps_out[gps_name] = _decode_exif_value(gps_val, gps_name)
            out[tag_name] = gps_out
            continue
        out[tag_name] = _decode_exif_value(value, tag_name)
    return out


def _build_quick_fields(pil_info: Dict[str, Any], exif: Dict[str, Any]) -> Dict[str, Any]:
    quick_fields: Dict[str, Any] = {}
    for field in _QUICK_FIELDS:
        if field in pil_info:
            quick_fields[field] = pil_info[field]
    for field in _QUICK_EXIF_FIELDS:
        if field in exif:
            if field == "UserComment" and "parameters" not in quick_fields:
                quick_fields["parameters"] = exif[field]
            elif field == "ImageDescription" and "Description" not in quick_fields:
                quick_fields["Description"] = exif[field]
            elif field in ("XPComment", "Comment") and "Description" not in quick_fields:
                quick_fields["Description"] = exif[field]
            elif field == "Software" and "Software" not in quick_fields:
                quick_fields["Software"] = exif[field]
    return quick_fields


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


def _parse_png_text_chunks(chunks: Iterable[PngTextChunk]) -> List[Dict[str, Any]]:
    parsers = {b"tEXt": _parse_png_text_chunk, b"zTXt": _parse_png_ztxt_chunk, b"iTXt": _parse_png_itxt_chunk}
    out: List[Dict[str, Any]] = []
    for kind, data in chunks:
        chunk = parsers[kind](data)
        if chunk is not None:
            out.append(chunk)
    return out


def _parse_png_text_chunk(cdata: bytes) -> dict[str, str] | None:
    # Latin-1: key\0value
    try:
        null_idx = cdata.index(b"\x00")
        key = cdata[:null_idx].decode("latin-1", "replace")
        text = cdata[null_idx + 1:].decode("latin-1", "replace")
    except (ValueError, UnicodeDecodeError):
        return None
    return {"type": "tEXt", "keyword": key, "text": text}


def _parse_png_ztxt_chunk(cdata: bytes) -> dict[str, str] | None:
    # key\0compression_method(1) + compressed data
    try:
        null_idx = cdata.index(b"\x00")
        key = cdata[:null_idx].decode("latin-1", "replace")
        method = cdata[null_idx + 1:null_idx + 2]
        comp = cdata[null_idx + 2:]
        if method != b"\x00":
            return None
        text = zlib.decompress(comp).decode("latin-1", "replace")
    except (ValueError, UnicodeDecodeError, zlib.error):
        return None
    return {"type": "zTXt", "keyword": key, "text": text}


def _parse_png_itxt_chunk(cdata: bytes) -> dict[str, str] | None:
    # UTF-8: key\0flag(1)\0method(1)\0lang\0translated\0text
    try:
        i0 = cdata.index(b"\x00")
        key = cdata[:i0].decode("latin-1", "replace")
        comp_flag = cdata[i0 + 1:i0 + 2]
        comp_method = cdata[i0 + 2:i0 + 3]
        rest = cdata[i0 + 3:]

        i1 = rest.index(b"\x00")
        language_tag = rest[:i1].decode("ascii", "replace")
        rest2 = rest[i1 + 1:]

        i2 = rest2.index(b"\x00")
        translated_keyword = rest2[:i2].decode("utf-8", "replace")
        text_bytes = rest2[i2 + 1:]

        if comp_flag == b"\x01" and comp_method == b"\x00":
            text = zlib.decompress(text_bytes).decode("utf-8", "replace")
        else:
            text = text_bytes.decode("utf-8", "replace")
    except (ValueError, UnicodeDecodeError, zlib.error):
        return None
    return {
        "type": "iTXt",
        "keyword": key,
        "language_tag": language_tag,
        "translated_keyword": translated_keyword,
        "text": text,
    }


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

    # Build quick_fields from commonly-used metadata keys
    quick_fields: Dict[str, Any] = {}
    for field in _QUICK_FIELDS:
        if field in pil_info:
            quick_fields[field] = pil_info[field]
    for chunk in found_text_chunks:
        keyword = chunk.get("keyword", "")
        if keyword in _QUICK_FIELDS and keyword not in quick_fields:
            quick_fields[keyword] = chunk.get("text", "")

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
