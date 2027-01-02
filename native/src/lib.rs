#![forbid(unsafe_code)]

mod png;
mod stats;

use pyo3::prelude::*;

#[pymodule]
fn lenslet_native(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_function(wrap_pyfunction!(png::decode_rgb8, m)?)?;
    m.add_function(wrap_pyfunction!(stats::ordered_moments, m)?)
}
