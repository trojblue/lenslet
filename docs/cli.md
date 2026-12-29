# Lenslet command line

Use Python 3.11–3.13. The package includes the web interface. To develop Lenslet from a checkout, follow the [development setup](../DEVELOPMENT.md#development-setup).

```bash
python -m pip install lenslet
lenslet ./runs
```

Open the address in the terminal. Lenslet starts at `http://127.0.0.1:7070` and tries the next free port if needed. To choose a specific port, run `lenslet ./runs --port 8080`. Stop the server with Ctrl+C.

Use `lenslet --help` for every option, `lenslet --version` for the installed version and `lenslet rank --help` for [ranking](#rank-image-sets). The [review guide](review.md) covers navigation, sorting, annotations and exports.

## Open a dataset

### Local images and tables

Lenslet supports JPEG, PNG and WebP. It skips files and folders whose names start with a dot. A folder containing `items.parquet` opens as a table.

```bash
lenslet ~/Pictures
lenslet /data/dataset --source-column image_path
lenslet /data/items.parquet --source-column image_path --base-dir /data
lenslet /data/items.parquet --source-column image_uri --path-column display_path
```

Each command starts a separate gallery. Use `--source-column` to select the files or URLs, `--base-dir` to resolve relative file paths and `--path-column` to organize the gallery without moving files. [Choose stable paths](review.md#prepare-a-review-table) to keep annotations attached to the right images.

### Remote images and tables

The base installation reads HTTP and HTTPS images and Parquet files. Install `s3` for S3 images or tables, or `remote` for both Hugging Face and S3. Configure AWS credentials for S3.

```bash
python -m pip install "lenslet[s3]"
python -m pip install "lenslet[remote]"
```

Lenslet downloads HTTP and S3 Parquet files to temporary storage, then reads their columns with Arrow. Allow enough temporary disk space for one copy of the file. Hugging Face datasets use the Hub cache.

```bash
lenslet https://example.org/items.parquet --source-column image_path
lenslet s3://my-bucket/items.parquet --source-column image_path
lenslet org/dataset
```

Remote tables cannot normally point into the server’s local filesystem. Use `--trust-remote-paths` only with a trusted table. Set `--base-dir` to limit local reads to the intended image directory.

```bash
lenslet org/dataset --source-column image_path --trust-remote-paths --base-dir /data/images
```

If your browser can load web originals directly, **Settings → View web originals via Lenslet** lets you route them through the server instead. Previews and downloads always go through Lenslet.

## Serve a review

Keep the server running while others review images. Choose a root that contains only the data you want to share. [Folder and image links](review.md#share-a-review) control the opening view. Recipients can still browse the entire dataset.

| Option | Effect |
| --- | --- |
| `-H`, `--host` | Bind to a network address. The default is `127.0.0.1`. Use `0.0.0.0` to listen on all IPv4 interfaces. |
| `-p`, `--port` | Listen on the specified port. |
| `--share` | Create a public read-only URL. Install `cloudflared` on your PATH or set `LENSLET_CLOUDFLARED_BIN` to its executable. |
| `--allow-remote-writes` | Allow **anyone who can reach the server** to edit a writable workspace. Enable this only for trusted reviewers. |
| `--no-og-preview` | Disable the dataset image used for link previews. |
| `--no-write` | Keep workspace files in the system temporary directory. Reviewers with edit access can still save changes there. |
| `--verbose` | Show detailed server logs. |
| `--reload` | Restart on source changes during development. |

A directory workspace stores views, annotations and caches under `.lenslet/`. A local Parquet workspace uses `<table>.lenslet.json` for views, `<table>.lenslet.labels.*` for annotations and `<table>.cache/` for caches. With `--no-write`, the temporary location on Linux is usually `/tmp/lenslet/<dataset-hash>/`. Use one editable server per workspace.

## Prepare large galleries

Lenslet measures missing local image dimensions at startup with the default workspace cache. It loads missing remote dimensions as you browse. Identifying an image column can require sampling URLs without extensions.

- `--probe-dimensions` measures missing sizes when a table loads and when you switch image columns. This can require a read per remote image.
- `--dimension-cache workspace` keeps measured sizes in the workspace. Use `--dimension-cache none` or `--no-cache-dimensions` to disable dimension writes.
- `--write-source-dimensions` or `--dimension-cache source` opts into writing dimensions for the initial image column to the source Parquet file.

The thumbnail cache defaults to 200 MiB per workspace. To prepare the first 500 rows of a run before serving it, use the same budget and workspace for both commands.

```bash
lenslet review.parquet --prepare-thumbnails 500 --folder '/Run 2' --thumb-cache-mib 8192
lenslet review.parquet --thumb-cache-mib 8192
```

Preparation runs in **Date added** order, newest first, and exits. Use `--offset` to resume. The default `--remote-limit 0` skips remote rows during preparation. Raising it can download entire originals. See [thumbnail preparation](../DEVELOPMENT.md#preparing-thumbnails) for sizing, cache limits and recovery.

Use `--thumb-size` to change the standard short edge (384 pixels) or `--thumb-quality` to change WebP quality (1–100, default 70). Use `--no-thumb-cache` to disable the disk cache.

## Find similar images

For tables with existing embeddings, choose one of these installations. The first uses NumPy. The second adds FAISS for CPU search.

```bash
python -m pip install "lenslet[embeddings]"
python -m pip install "lenslet[embeddings-faiss]"
```

Lenslet detects fixed-size list columns. Use `--embedding-column` to name columns explicitly, repeating it or separating names with commas. The supported metric is cosine similarity. You can specify it per column with `--embedding-metric clip:cosine`.

Select an image and choose **Find similar** in the Inspector or image menu. Results span all folders. Click the seed filename below the gallery to adjust the search. Click the score in **Basics** to copy its full precision. **Minimum score** includes the boundary. A minimum of `1` keeps exact matches in vector direction even when lengths differ.

Use `--embedding-preload` to prepare indexes at startup. Caches live under `.lenslet/embeddings_cache/` or `<table>.cache/embeddings_cache/`. Change the location with `--embedding-cache-dir` or disable caching with `--no-embedding-cache`.

### Generate embeddings

Use a local Parquet file. Lenslet writes a separate table named `<stem>_with_<column>.parquet` and opens it. Check that the output path is free first. If the requested column already exists in the input, Lenslet skips generation.

```bash
python -m pip install "lenslet[embed]"
lenslet /data/items.parquet --source-column image_path --embed
```

The default output column is `embedding_mobilenet_v3_small`. Set `--batch-size` for inference, `--parquet-batch-size` for table reads and `--num-workers` for parallel image loading. From a source checkout, you can also generate embeddings without launching a gallery.

```bash
python scripts/embed_parquet_embeddings.py /data/items.parquet --image-column image_path
```

### Search by API

For a gallery on port 7070 with a `clip` column, query by gallery path.

```bash
curl -X POST http://127.0.0.1:7070/embeddings/search \
  -H "Content-Type: application/json" \
  -d '{"embedding":"clip","query":{"kind":"path","path":"/images/cat.jpg"},"top_k":50,"min_score":0.2}'
```

To supply your own vector, encode little-endian float32 values as `query.vector_b64`. Match the dimension of the chosen column.

```python
import base64
import numpy as np

vec = np.asarray([0.1, 0.2, 0.3], dtype="<f4")
payload = base64.b64encode(vec.tobytes()).decode("ascii")
request = {"embedding": "clip", "query": {"kind": "vector", "vector_b64": payload}}
```

## Rank image sets

Start a ranking session with a local JSON file.

```bash
lenslet rank /path/to/ranking_dataset.json --port 7071
```

Run `lenslet rank --help` to see the available options.

```text
lenslet rank <dataset.json> [options]

Options:
  -p, --port PORT              Port to listen on (default: 7070; auto-increment if in use)
  -H, --host HOST              Host to bind to (default: 127.0.0.1)
  --reload                     Enable auto-reload for development
  --results-path PATH          Optional JSONL results path (relative to dataset JSON directory)
```

Each object in the file represents one set of images.

```json
[
  {
    "instance_id": "example-1",
    "images": ["images/a.jpg", "images/b.jpg", "images/c.jpg"]
  },
  {
    "instance_id": "example-2",
    "images": ["/abs/path/x.jpg", "/abs/path/y.jpg"]
  }
]
```

### Saving and resuming

- Image paths are local filesystem paths only (absolute or relative to dataset JSON location).
- Each instance must have a unique non-empty `instance_id` and a non-empty `images` array.
- Saves are append-only JSONL entries. Default results path is `<dataset_dir>/.lenslet/ranking/<dataset_stem>.results.jsonl`.
- Keep the results file outside any served image directory. Use `--results-path` to choose its location.
- Lenslet resumes rankings when the set ID and the ordered image IDs and absolute paths match. Older entries without an image signature stay in the log but do not resume. Replacing image contents at the same paths preserves the rankings. Use a new results file for a different review.
- The session opens the first unfinished set, including a set you reopened. Once every set is complete, the session returns to the first set.
- Each set has its own save sequence. `POST /rank/save` expects `save_seq` to start at 1 and increase by one after each acknowledged save. Retrying the same ranks at the current sequence is safe. A conflicting edit returns HTTP 409 with the current ranks. Choose **Review** to compare both versions before keeping one.
- `GET /rank/export` returns the latest result for each set. Add `?completed_only=true` to include only completed sets. The **Export** button downloads this JSON.
- Each group in `final_ranks` contains the image IDs tied at one rank, in order from best to worst. When there are gaps, `rank_positions` gives the one-based rank of each group. For example, `"final_ranks": [["0", "2"], ["1"]], "rank_positions": [1, 3]` leaves the second rank empty.

### Ranking images

Select an image and choose a rank, or drag the image onto a rank. Multiple images can share a rank. After the board advances to the next photo, use **Undo** to reverse your last assignment. To return a ranked photo to the unassigned area, select it and choose **Unassign**.

Changes save automatically. If saving fails, use **Retry** before leaving the set. A read-only session lets you browse all sets and export completed rankings.

| Action | Keyboard |
| --- | --- |
| Select the previous or next photo | Left or Right arrow, or `A` or `D` |
| Assign the selected photo and advance to the next unassigned photo | `1` through `9` |
| Undo the last assignment after the board advances | `Ctrl+Z` or `Cmd+Z` |
| Inspect a photo fullscreen | `Enter` |
| Assign a rank while staying on the fullscreen photo | `1` through `9` |
| Return to the selected photo on the board | `Esc` |
| Go to the previous or next set | `Q` or `E` |

On desktop, drag the divider to resize the unassigned area or focus it and press the Up or Down arrow. Narrow screens use a fixed split. The size slider adjusts the thumbnails.
