"""Image rendering and serialization for comparison exports."""

from __future__ import annotations

import io
import json
from collections.abc import Iterable, Iterator
from contextlib import ExitStack, closing
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Literal

from fastapi import HTTPException
from PIL import Image, ImageDraw, ImageFont, PngImagePlugin

from ..time import now_iso
from .annotation_fonts import annotation_font


@dataclass(frozen=True)
class ComparisonExportRuntime:
    max_source_pixels: int
    max_stitched_pixels: int
    max_metadata_bytes: int
    max_label_chars: int
    max_gif_long_side: int
    max_gif_long_side_high_quality: int
    max_gif_bytes: int
    gif_frame_duration_ms: int
    gif_frame_duration_ms_high_quality: int
    metadata_key: str


def comparison_export_filename(reverse_order: bool, *, output_format: Literal["png", "gif"]) -> str:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")
    suffix = "_reverse" if reverse_order else ""
    extension = "gif" if output_format == "gif" else "png"
    return f"comparison{suffix}_{stamp}.{extension}"


def build_gif(
    images: Iterator[Image.Image],
    sizes: list[tuple[int, int]],
    labels: list[str],
    *,
    embed_metadata: bool,
    high_quality: bool,
    ordered_paths: list[str],
    source_formats: list[str],
    reversed_order: bool,
    runtime: ComparisonExportRuntime,
) -> bytes:
    base_frames: list[Image.Image] = []
    max_long_side = runtime.max_gif_long_side_high_quality if high_quality else runtime.max_gif_long_side
    duration_ms = runtime.gif_frame_duration_ms_high_quality if high_quality else runtime.gif_frame_duration_ms
    try:
        base_frames.extend(_gif_frames(images, sizes, labels, max_long_side))
        metadata_comment: bytes | None = None
        if embed_metadata:
            metadata_comment = _build_metadata_text(
                ordered_paths=ordered_paths,
                labels=labels,
                source_formats=source_formats,
                reversed_order=reversed_order,
                output_format="gif",
                runtime=runtime,
                gif_high_quality=high_quality,
                gif_max_long_side=max_long_side,
                gif_frame_duration_ms=duration_ms,
            ).encode("utf-8")
        for scale in (1.0, 0.94, 0.88, 0.82, 0.76, 0.7, 0.64, 0.58, 0.52, 0.46, 0.4, 0.34):
            scaled_frames = base_frames if scale == 1.0 else _scale_frames(base_frames, scale)
            try:
                for color_count in (256, 224, 192, 160, 128, 112, 96, 80, 64, 48, 32):
                    for dither in (Image.Dither.FLOYDSTEINBERG, Image.Dither.NONE):
                        encoded = _encode_gif_candidate(
                            scaled_frames,
                            colors=color_count,
                            dither=dither,
                            duration_ms=duration_ms,
                            comment=metadata_comment,
                        )
                        if len(encoded) <= runtime.max_gif_bytes:
                            return encoded
            finally:
                if scaled_frames is not base_frames:
                    for frame in scaled_frames:
                        frame.close()
        raise HTTPException(400, "gif export exceeds configured size limit")
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(500, f"failed to build comparison gif: {exc}") from exc
    finally:
        for frame in base_frames:
            frame.close()


def build_png(
    images: Iterator[Image.Image],
    sizes: list[tuple[int, int]],
    labels: list[str],
    *,
    embed_metadata: bool,
    ordered_paths: list[str],
    source_formats: list[str],
    reversed_order: bool,
    runtime: ComparisonExportRuntime,
) -> bytes:
    stitched: Image.Image | None = None
    try:
        stitched = _stitch_images_horizontally(images, sizes, labels, runtime.max_stitched_pixels)
        pnginfo: PngImagePlugin.PngInfo | None = None
        if embed_metadata:
            metadata_text = _build_metadata_text(
                ordered_paths=ordered_paths,
                labels=labels,
                source_formats=source_formats,
                reversed_order=reversed_order,
                output_format="png",
                runtime=runtime,
            )
            pnginfo = PngImagePlugin.PngInfo()
            pnginfo.add_text(runtime.metadata_key, metadata_text)
        out = io.BytesIO()
        save_kwargs: dict[str, Any] = {"format": "PNG"}
        if pnginfo is not None:
            save_kwargs["pnginfo"] = pnginfo
        stitched.save(out, **save_kwargs)
        return out.getvalue()
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(500, f"failed to build comparison image: {exc}") from exc
    finally:
        if stitched is not None:
            stitched.close()


def _build_metadata_text(
    *,
    ordered_paths: list[str],
    labels: list[str],
    source_formats: list[str],
    reversed_order: bool,
    output_format: Literal["png", "gif"],
    runtime: ComparisonExportRuntime,
    gif_high_quality: bool | None = None,
    gif_max_long_side: int | None = None,
    gif_frame_duration_ms: int | None = None,
) -> str:
    metadata_payload = {
        "tool": "lenslet.export_comparison",
        "version": 1,
        "paths": ordered_paths,
        "labels": labels,
        "source_formats": source_formats,
        "reversed": reversed_order,
        "output_format": output_format,
        "exported_at": now_iso(),
    }
    if gif_high_quality is not None:
        metadata_payload["gif_high_quality"] = gif_high_quality
    if gif_max_long_side is not None:
        metadata_payload["gif_max_long_side"] = gif_max_long_side
    if gif_frame_duration_ms is not None:
        metadata_payload["gif_frame_duration_ms"] = gif_frame_duration_ms
    metadata_text = json.dumps(metadata_payload, separators=(",", ":"), ensure_ascii=True)
    if len(metadata_text.encode("utf-8")) > runtime.max_metadata_bytes:
        raise HTTPException(400, "embedded metadata exceeds configured limit")
    return metadata_text


def _gif_frames(
    images: Iterator[Image.Image], sizes: list[tuple[int, int]], labels: list[str], max_long_side: int,
) -> Iterator[Image.Image]:
    # Measure labels at output size. Scaling a title with a large original can leave just a few pixels.
    width = max(1, max(round(w * min(1, max_long_side / max(w, h))) for w, h in sizes))
    titles = [_measure_title(label, width) for label in labels]
    title_height = max(title.height for title in titles)
    if title_height >= max_long_side:
        raise HTTPException(400, "gif export exceeds configured size limit")
    with ExitStack() as stack:
        photos: list[Image.Image] = []
        for image in images:
            photo = stack.enter_context(closing(_flatten_to_rgb(image)))
            photo.thumbnail((width, max_long_side - title_height), Image.Resampling.LANCZOS)
            photos.append(photo)
        height = max(photo.height for photo in photos)
        for photo, title in zip(photos, titles, strict=True):
            canvas = Image.new("RGB", (width, height + title_height), "white")
            canvas.paste(photo, ((width - photo.width) // 2, title_height + (height - photo.height) // 2))
            _draw_title(canvas, title, title_height)
            yield canvas


def _scale_frames(frames: list[Image.Image], scale: float) -> list[Image.Image]:
    scaled_frames: list[Image.Image] = []
    for frame in frames:
        width = max(1, int(round(frame.width * scale)))
        height = max(1, int(round(frame.height * scale)))
        scaled_frames.append(frame.resize((width, height), resample=Image.Resampling.LANCZOS))
    return scaled_frames


def _encode_gif_candidate(
    frames: list[Image.Image],
    *,
    colors: int,
    dither: Image.Dither,
    duration_ms: int,
    comment: bytes | None,
) -> bytes:
    adaptive_palette = getattr(getattr(Image, "Palette", Image), "ADAPTIVE", Image.ADAPTIVE)
    palette_frames: list[Image.Image] = []
    try:
        for frame in frames:
            palette_frames.append(
                frame.convert(mode="P", palette=adaptive_palette, colors=colors, dither=dither),
            )
        if not palette_frames:
            raise HTTPException(500, "failed to encode gif: no frames")
        first, *rest = palette_frames
        out = io.BytesIO()
        save_kwargs: dict[str, Any] = {
            "format": "GIF",
            "save_all": True,
            "append_images": rest,
            "duration": duration_ms,
            "loop": 0,
            "optimize": True,
            "disposal": 2,
        }
        if comment is not None:
            save_kwargs["comment"] = comment
        first.save(out, **save_kwargs)
        return out.getvalue()
    finally:
        for frame in palette_frames:
            frame.close()


def _flatten_to_rgb(image: Image.Image) -> Image.Image:
    """Take ownership of one detached photo and return its opaque pixels."""
    if image.mode == "RGB" and not image.has_transparency_data:
        return image
    with closing(image):
        if not image.has_transparency_data:
            return image.convert("RGB")
        rgba = image if image.mode == "RGBA" else image.convert("RGBA")
        canvas = Image.new("RGB", rgba.size, "white")
        canvas.paste(rgba, mask=rgba)
        return canvas


def _text_width(text: str, font: ImageFont.FreeTypeFont) -> int:
    left, _, right, _ = font.getbbox(text)
    return max(1, right - left)


def _split_token_to_width(
    token: str,
    *,
    font: ImageFont.FreeTypeFont,
    max_width: int,
) -> list[str]:
    if _text_width(token, font) <= max_width:
        return [token]
    chunks: list[str] = []
    current = ""
    for char in token:
        candidate = f"{current}{char}"
        if current and _text_width(candidate, font) > max_width:
            chunks.append(current)
            current = char
        else:
            current = candidate
    if current:
        chunks.append(current)
    return chunks or [""]


def _wrap_annotation_lines(
    label: str,
    *,
    font: ImageFont.FreeTypeFont,
    max_width: int,
) -> list[str]:
    lines: list[str] = []
    current = ""
    for word in label.split():
        for chunk_index, chunk in enumerate(
            _split_token_to_width(word, font=font, max_width=max_width),
        ):
            separator = " " if current and chunk_index == 0 else ""
            candidate = f"{current}{separator}{chunk}" if current else chunk
            if current and _text_width(candidate, font) > max_width:
                lines.append(current)
                current = chunk
            else:
                current = candidate
    if current:
        lines.append(current)
    return lines or [label]


def _annotation_text_layout(
    label: str, image_width: int,
) -> tuple[ImageFont.FreeTypeFont, list[str], int]:
    # A filename can contain line breaks. Only draw the lines we explicitly measured.
    label = " ".join(label.splitlines())
    padding = min(10, max(1, image_width // 12))
    max_text_width = max(1, image_width - (padding * 2))
    font = annotation_font(label, size=14)
    while True:
        if _text_width(label, font) <= max_text_width:
            return font, [label], padding
        lines = _wrap_annotation_lines(label, font=font, max_width=max_text_width)
        if font.size <= 1 or (len(lines) <= 6 and all(_text_width(line, font) <= max_text_width for line in lines)):
            return font, lines, padding
        font = font.font_variant(size=font.size - 1)


@dataclass(frozen=True)
class _Title:
    font: ImageFont.FreeTypeFont
    lines: list[tuple[str, int, int]]
    height: int


def _measure_title(label: str, width: int) -> _Title:
    font, lines, padding = _annotation_text_layout(label, width)
    positions: list[tuple[str, int, int]] = []
    y = padding
    for line in lines:
        if positions:
            y += max(1, font.size // 5)
        # A glyph's visible bounds can start above, below or left of its drawing origin.
        left, top, right, bottom = font.getbbox(line)
        x = (width - (right - left)) // 2
        positions.append((line, x - left, y - top))
        y += max(1, bottom - top)
    return _Title(font, positions, y + padding)


def _draw_title(canvas: Image.Image, title: _Title, height: int, x_offset: int = 0) -> None:
    draw = ImageDraw.Draw(canvas)
    y_offset = (height - title.height) // 2
    for text, x, y in title.lines:
        draw.text((x + x_offset, y + y_offset), text, fill="black", font=title.font)


def _stitch_images_horizontally(
    images: Iterator[Image.Image], sizes: list[tuple[int, int]], labels: list[str], max_pixels: int,
) -> Image.Image:
    titles = [_measure_title(label, width) for (width, _), label in zip(sizes, labels, strict=True)]
    title_height = max(title.height for title in titles)
    total_width = sum(width for width, _ in sizes)
    canvas_height = title_height + max(height for _, height in sizes)
    if total_width * canvas_height > max_pixels:
        raise HTTPException(400, "stitched output exceeds configured pixel limit")
    photos: Iterable[Image.Image] = map(_flatten_to_rgb, images)
    if len(sizes) == 2:
        # For a pair, finish both decoders (especially WebP) before allocating
        # the canvas. Larger sets are cheaper to paste one photo at a time.
        photos = tuple(photos)
    stitched = Image.new("RGB", (total_width, canvas_height), "white")
    x_offset = 0
    for photo, title in zip(photos, titles, strict=True):
        with closing(photo):
            stitched.paste(photo, (x_offset, title_height))
            _draw_title(stitched, title, title_height, x_offset)
            x_offset += photo.width
    return stitched
