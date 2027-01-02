# Optional Lenslet acceleration

The standard Lenslet wheel and source distribution use Python, Arrow and Pillow. This separate extension speeds up two operations in a source checkout.

## Build and check

Use the virtual environment where you run Lenslet. Install Rust 1.88 or later with Cargo and run these commands at the repository root. The tests require the development dependencies.

```sh
python -m pip install ./native
python -c "from lenslet_native import decode_rgb8, ordered_moments"
python -m pytest tests/storage/helpers/test_png_decoder.py tests/storage/table/test_query_distributions.py tests/storage/table/test_table_query_engine.py
```

The build uses Maturin and a locked Cargo dependency graph. You can run the compiled extension without installing Rust on the server.

## Normalized scores

Restart Lenslet after installation. The table engine uses the extension to calculate population statistics when the rows in a normalized score change. It visits the same values in the same order as the Python calculation. Each block contains at most 256 double precision numbers. The server checks for cancellation between blocks. Python computes the final mean correction and deviation in both modes.

To return to the standard implementation, run `python -m pip uninstall lenslet-native` and restart Lenslet.

## PNG previews

Large opaque RGB PNGs benefit most on the first visit to a folder. Start Lenslet with the decoder enabled.

```sh
LENSLET_NATIVE_PNG=1 lenslet /path/to/photos
```

Omit the flag on the next launch to go back to Pillow for decoding. If the module cannot load, Lenslet logs a warning and continues with Pillow. Downloads still deliver the original file.

Pillow opens the image and supplies its metadata. The extension decodes a single, non-interlaced, opaque 8-bit RGB image. For thumbnail reductions by 2, 3, 4 or 5 on both axes, it averages rows while decoding. The last partial box on each edge keeps its original weight. Pillow performs the final resize, color conversion, rotation and encoding. The decoder never registers a Pillow plugin.

The extension declines inputs larger than 96 million bytes, 32 million pixels or 32,768 pixels on either axis. It limits the intermediate raster to 12 million pixels and the preflight check to 16,384 chunk headers. Animated images, trailing metadata and unsupported formats take the regular Pillow path. A file that falls back after inspection may cost an extra read. Measure on the image mix and storage you use before enabling this option on a shared server.

The Rust module uses [png](https://docs.rs/png/0.18.1/png/) and [PyO3](https://docs.rs/pyo3/0.30.1/pyo3/). The tested build uses CPython 3.11–3.13 on x86-64 Linux.
