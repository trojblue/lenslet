# Optional PNG decoder

This extension speeds up the first render of large opaque RGB PNGs in Lenslet. It is most useful on a cold thumbnail cache. Using it won’t reduce the size of the file read from storage or change the bytes delivered by the download button.

## Build from the Lenslet repository

Start at the root of a source checkout with Lenslet installed in a virtual environment. Install a recent stable Rust toolchain with Cargo, then build the local extension in the same Python environment.

```sh
python -m pip install ./native/png
python -m pytest tests/storage/helpers/test_png_decoder.py
LENSLET_NATIVE_PNG=1 lenslet /path/to/photos
```

The test command requires the development dependencies. The second test exercises the real extension and should run without a skip. The local project uses Maturin and a locked Cargo dependency graph. No Rust tools are required to run the compiled extension.

The environment flag is checked at startup. Omit it on the next launch to go back to Pillow. If Lenslet cannot import the optional module, it logs a warning at startup and continues with Pillow.

## What changes

Pillow opens the image and supplies its metadata. The extension decodes a single, non-interlaced, opaque 8-bit RGB image. For thumbnail reductions by 2, 3, 4 or 5 on both axes, it averages rows while decoding. The last partial box on each edge keeps its original weight. Pillow performs the final resize, color conversion, rotation and encoding. The decoder never registers a Pillow plugin.

The extension declines inputs larger than 96 million bytes, 32 million pixels or 32,768 pixels on either axis. It limits the intermediate raster to 12 million pixels and the preflight check to 16,384 chunk headers. Animated images, trailing metadata and unsupported formats take the regular Pillow path. A file that falls back after inspection may cost an extra read. Measure on the image mix and storage you use before enabling this option on a shared server.

The Rust module uses [png](https://docs.rs/png/0.18.1/png/) and [PyO3](https://docs.rs/pyo3/0.30.1/pyo3/). The tested build uses CPython 3.10–3.13 on x86-64 Linux.
