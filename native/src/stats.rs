//! Ordered, scaled Welford statistics. Keep the arithmetic in lenslet.metrics
//! identical, including at subnormal inputs and opposite finite extremes.

use pyo3::{exceptions::PyValueError, prelude::*, types::PyBytes};

fn power_of_two(magnitude: f64) -> f64 {
    let bits = magnitude.to_bits();
    if magnitude.is_normal() {
        f64::from_bits(bits & (0x7ff << 52))
    } else {
        f64::from_bits(1 << (63 - bits.leading_zeros()))
    }
}

#[pyfunction]
pub(super) fn ordered_moments(chunks: &Bound<'_, PyAny>) -> PyResult<(usize, f64, f64, f64, f64)> {
    let (mut count, mut limit, mut scale) = (0, 0.0, 0.0);
    let (mut origin, mut offset, mut m2) = (0.0, 0.0, 0.0);
    for chunk in chunks.try_iter()? {
        let data = chunk?;
        let (values, tail) = data.cast::<PyBytes>()?.as_bytes().as_chunks::<8>();
        if !tail.is_empty() {
            return Err(PyValueError::new_err("Expected whole 64-bit values."));
        }
        for value in values {
            let value = f64::from_ne_bytes(*value);
            if !value.is_finite() {
                continue;
            }
            let magnitude = value.abs();
            if magnitude > 0.0 && magnitude >= limit {
                let next = power_of_two(magnitude);
                let ratio = scale / next;
                origin *= ratio;
                offset *= ratio;
                m2 *= ratio * ratio;
                scale = next;
                limit = 2.0 * scale;
            }
            let scaled = if scale == 0.0 { 0.0 } else { value / scale };
            if count == 0 {
                origin = scaled;
            }
            let centered = scaled - origin;
            count += 1;
            let delta = centered - offset;
            offset += delta / count as f64;
            m2 += delta * (centered - offset);
        }
    }
    Ok((count, scale, origin, offset, m2))
}
