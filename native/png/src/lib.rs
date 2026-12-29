//! Decode one immutable PNG into packed RGB bytes, optionally averaging
//! 2–5 input rows per output row before the caller's final Lanczos pass.

#![forbid(unsafe_code)]

use png::{BitDepth, ColorType, Decoder};
use pyo3::{exceptions::PyValueError, prelude::*, types::PyBytes};
use std::io::Cursor;

// Pillow processes trailing metadata during load_end. A late text entry can
// change the color profile or fail the caller's text decompression limits.
// Inspect chunk headers only and leave every such file to the regular path.
fn ends_with_pixels(mut chunks: &[u8]) -> bool {
    let mut in_pixels = false;
    // Bound preflight work while the caller still holds the interpreter lock.
    for _ in 0..16_384 {
        let [a, b, c, d, kind @ ..] = chunks else {
            return false;
        };
        let size = u32::from_be_bytes([*a, *b, *c, *d]) as usize;
        if chunks.len() < 12 || size > chunks.len() - 12 {
            return false;
        }
        match &kind[..4] {
            b"IDAT" => in_pixels = true,
            b"IEND" | b"acTL" | b"fcTL" | b"fdAT" | b"tRNS" => return false,
            _ if in_pixels => return false,
            _ => {}
        }
        chunks = &chunks[size + 12..];
        if chunks.is_empty() {
            return in_pixels;
        }
    }
    false
}

fn supported(input: &[u8], (w, h): (usize, usize), factor: usize) -> bool {
    (1..=5).contains(&factor)
        && (1..=32_768).contains(&w)
        && (1..=32_768).contains(&h)
        && w * h <= 32_000_000
        && w.div_ceil(factor) * h.div_ceil(factor) <= 12_000_000
        && (45..=96_000_000).contains(&input.len())
        && input.starts_with(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR")
        && input[16..20] == (w as u32).to_be_bytes()
        && input[20..24] == (h as u32).to_be_bytes()
        && input[24..29] == [8, 2, 0, 0, 0]
        && input.ends_with(b"\x00\x00\x00\x00IEND\xaeB\x60\x82")
        && ends_with_pixels(&input[33..input.len() - 12])
}

fn reduce_rows<const STEP: usize>(
    reader: &mut png::Reader<Cursor<&[u8]>>,
    (w, h): (usize, usize),
    out: &mut [u8],
) -> Option<()> {
    let mut sums = vec![0u16; w * 3];
    for (y, dst) in out.chunks_exact_mut(w.div_ceil(STEP) * 3).enumerate() {
        let height = (h - y * STEP).min(STEP);
        sums.fill(0);
        for _ in 0..height {
            let row = reader.next_row().ok()??;
            if row.data().len() != sums.len() {
                return None;
            }
            for (total, v) in sums.iter_mut().zip(row.data()) {
                *total += *v as u16;
            }
        }
        let (columns, _) = sums.as_chunks::<3>();
        let (output, _) = dst.as_chunks_mut::<3>();
        for (pixels, out_pixel) in columns.chunks(STEP).zip(output) {
            let area = (pixels.len() * height) as u16;
            // Match Pillow's fixed-point rounding, including incomplete
            // edge boxes. The only possible box areas are products of 1–5.
            let bias = area / 2 - u16::from(!area.is_power_of_two());
            let mut rgb = [bias; 3];
            for pixel in pixels {
                for i in 0..3 {
                    rgb[i] += pixel[i];
                }
            }
            for i in 0..3 {
                out_pixel[i] = (rgb[i] / area) as u8;
            }
        }
    }
    Some(())
}

fn decode(input: &[u8], size: (usize, usize), factor: usize, out: &mut [u8]) -> Option<()> {
    let mut decoder = Decoder::new(Cursor::new(input));
    // Pillow already owns metadata and color management.
    decoder.set_ignore_text_chunk(true);
    decoder.set_ignore_iccp_chunk(true);
    decoder.ignore_checksums(false);
    let mut reader = decoder.read_info().ok()?;
    let info = reader.info();
    if (info.width as usize, info.height as usize) != size
        || info.trns.is_some()
        || info.animation_control.is_some()
        || reader.output_color_type() != (ColorType::Rgb, BitDepth::Eight)
        || reader.output_buffer_size()? != size.0 * size.1 * 3
    {
        return None;
    }
    match factor {
        1 => {
            reader.next_frame(out).ok()?;
        }
        2 => reduce_rows::<2>(&mut reader, size, out)?,
        3 => reduce_rows::<3>(&mut reader, size, out)?,
        4 => reduce_rows::<4>(&mut reader, size, out)?,
        5 => reduce_rows::<5>(&mut reader, size, out)?,
        _ => return None,
    }
    reader.finish().ok()?;
    Some(())
}

/// Return packed RGB pixels for one non-interlaced RGB8 PNG.
/// ValueError means the caller should use the regular Pillow path.
#[pyfunction(signature=(data,size,factor=1))]
fn decode_rgb8<'py>(
    py: Python<'py>,
    data: &[u8],
    size: (usize, usize),
    factor: usize,
) -> PyResult<Bound<'py, PyBytes>> {
    let rejected = || PyValueError::new_err("Unsupported or invalid PNG");
    if !supported(data, size, factor) {
        return Err(rejected());
    }
    let count = size.0.div_ceil(factor) * size.1.div_ceil(factor) * 3;
    PyBytes::new_with(py, count, |output| {
        py.detach(|| decode(data, size, factor, output))
            .ok_or_else(rejected)
    })
}

#[pymodule]
fn lenslet_png(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(decode_rgb8, m)?)
}
