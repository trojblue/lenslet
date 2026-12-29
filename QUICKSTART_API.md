# Review images from Python or Jupyter

[Run the example notebook](examples/notebook_example.ipynb) to compare three local images without downloading a dataset. It generates the images in a temporary directory.

Install Lenslet in the Python 3.10–3.13 environment that runs your notebook or script. For a checkout, follow the [source installation instructions](README.md#installation).

```bash
pip install lenslet
```

## Open a run in a specific order

Use `launch_table` with a list of rows, a pandas DataFrame or a PyArrow table. Put the rows in review order. Replace the `source` filenames below with the names of three images in your `runs` directory.

```python
import lenslet

rows = [
    {"source": "step_160.png", "path": "Run 2/Reference.png", "steps": 160},
    {"source": "step_8.png", "path": "Run 2/Fast.png", "steps": 8},
    {"source": "step_32.png", "path": "Run 2/Balanced.png", "steps": 32},
]
options = lenslet.TableLaunchOptions(
    source_column="source",
    path_column="path",
    base_dir="runs",
)
server = lenslet.launch_table(rows, options)
```

- `source` tells Lenslet which file to read. Relative paths start at `base_dir`.
- `path` gives each image a unique name within its gallery folder. You can label images without renaming files.
- `steps` is a numeric column you can sort by. Keep scores and other measurements as numbers.

Open [Run 2 in table order](http://127.0.0.1:7070/?sort=builtin%3Arow%3Aasc#/Run%202) after the server starts. You should see **Reference**, **Fast**, then **Balanced**. From the base address, open **Run 2** and choose **Table order** in the sort menu to get the same result.

1. Choose **steps** in ascending order to put **Fast** first.
2. Click **Fast**, then Ctrl-click **Balanced** (Cmd-click on Mac). Choose **Compare** and drag the divider.
3. Press Esc. To save a comparison, enter one line per image under **Export labels** in the Inspector and choose **Export PNG**.
4. Choose **Table order** to return to the original sequence.

## Stop one gallery

Both Python launchers return a `multiprocessing.Process` by default. Keep a separate handle and port for each running gallery. Run this in another cell before reusing the port, rerunning the launch cell or restarting the kernel.

```python
server.terminate()
server.join()
```

If the address is already in use, set `port=7071` in the options and use that port in the link. The process starts in the background, so the first page load can take a few seconds.

## Open named lists

Use `launch` to group files by folder. Each key names a folder. For a specific order or per-image measurements, use `launch_table`.

```python
import lenslet

datasets = {
    "Reference": ["runs/step_160.png"],
    "Candidates": ["runs/step_8.png", "runs/step_32.png"],
}
folder_server = lenslet.launch(datasets, lenslet.LaunchOptions(port=7071))
```

Open the printed address. When finished, call `folder_server.terminate()` and then `folder_server.join()`.

## Run a script

Put the launch call inside the main guard so a new Python process can import the script safely. With `blocking=True`, the server runs in the current process until you press Ctrl+C. A blocking launch returns `None` on normal shutdown.

```python
import lenslet

if __name__ == "__main__":
    datasets = {"Run 2": ["runs/step_8.png", "runs/step_32.png"]}
    lenslet.launch(datasets, lenslet.LaunchOptions(blocking=True))
```

## Save ratings, notes and tags

Both Python launchers serve read-only galleries. To collect annotations, save the rows in a new Parquet file. Use a fresh filename if `review.parquet` already exists.

```python
import pyarrow as pa
import pyarrow.parquet as pq

with open("review.parquet", "xb") as output:
    pq.write_table(pa.Table.from_pylist(rows), output)
```

From the same directory, open the table with the [command line](README.md#command-line-interface). Lenslet stores annotations beside the table.

```bash
lenslet review.parquet --source-column source --path-column path --base-dir runs
```

## Review only your picks

To share a handpicked sequence, turn on **Compare in selection order** in **Settings**, pick the images in order and choose **Download ZIP**. The archive contains the original files, including embedded metadata. Check that the recipient can see everything in those files.

In a new directory, put the ZIP you just exported beside this script. Use the archive's filenames because Lenslet can rename entries to avoid collisions.

```python
from pathlib import Path
from zipfile import ZipFile

import pyarrow as pa
import pyarrow.parquet as pq

folder = Path("picked-images")
folder.mkdir()
with ZipFile("lenslet-originals.zip") as archive:
    rows = [
        {"path": item.filename, "source": item.filename}
        for item in archive.infolist() if not item.is_dir()
    ]
    archive.extractall(folder)
with open("picks.parquet", "xb") as output:
    pq.write_table(pa.Table.from_pylist(rows), output)
```

Start a new workspace on a separate port.

```bash
lenslet picks.parquet --source-column source --path-column path --base-dir picked-images --port 7722
```

In **All images**, sort by **Table order** ascending, then [share the review](README.md#share-a-review) using **Copy view link**. This workspace has its own annotations. The original table's scores and Lenslet edits stay in the original workspace.

## Options and remote files

Both `LaunchOptions` and `TableLaunchOptions` default to `host="127.0.0.1"`, `port=7070`, `thumb_size=384` pixels on the short edge and `thumb_quality=70` for WebP. With those defaults, dense grids can use a smaller 256-pixel rendition. Changing either thumbnail setting fixes the server to the configured profile. Set `verbose=True` for server logs.

Both launchers measure missing remote image sizes as you browse. For a large gallery, pass known `width` and `height` columns to `launch_table` to show those sizes immediately. Set `probe_remote_dimensions=True` in either options class to read missing sizes before the gallery opens. That can add a network request for every distinct remote image.

You can mix local files, HTTP or HTTPS URLs and S3 URIs. For S3 images, configure AWS credentials and install the S3 extra. For remote Parquet or Hugging Face tables in the CLI, install the remote extra.

```bash
pip install "lenslet[s3]"      # S3 images
pip install "lenslet[remote]"  # Remote tables
```

Run [the example script](examples/programmatic_api_example.py) from a directory containing `runs/*.png`. See the [Python API](README.md#programmatic-api-pythonjupyter) and [module map](README.md#module-map-post-refactor-baseline) for details.
