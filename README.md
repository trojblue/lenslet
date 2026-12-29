# Lenslet

Lenslet serves an image directory or a Parquet table as a browser gallery. Inspect model outputs side by side, sort by dataset metrics and share a review with teammates. Ratings, notes and tags live in the workspace. The original images stay unchanged.

With Python 3.10–3.13 installed, run these commands from a directory that contains a folder named `runs` with your images.

```bash
pip install lenslet
lenslet ./runs
```

Open the address printed in the terminal. See [Review a dataset](#review-a-dataset) for ordering and keyboard controls, [Share a review](#share-a-review) for links and permissions, or [Installation](#installation) to run the current source.

![Lenslet showing Run 2 sorted by confidence, with a score histogram, scene categories and a reviewer’s rating and notes for the selected image.](docs/images/lenslet-review.jpg)

The example uses [Unsplash photos](https://unsplash.com/license) with synthetic scores and annotations.

## Features

- Review local images, S3 objects and HTTP URLs together. Group them by folder or by a display path in a table.
- Filter by ratings, tags, categories and numeric ranges. Sort by up to four measurements, including a score you define.
- Find similar images across folders using embeddings, with optional FAISS acceleration.
- Save a shared view, annotate a selection, download originals or export the review as CSV, JSON, PNG or GIF.
- [Rank sets of images](#ranking-mode-mvp) with ties, automatic saves and resume.

## Review a dataset

1. **Order the review.** Put each run in its own folder. The tree lists `Run 2` before `Run 10`. Choose **Filename** in ascending order to see `step_2.png` before `step_10.png`. For a curated table, choose **Table order** to follow the input rows.
2. **Inspect a photo.** Double-click it or select it and press Enter. Left and Right follow the order you opened, including across pages. Press Esc to return to the grid. On a touch screen, tap once to select and again to open.
3. **Compare images.** Ctrl-click a second photo (Cmd-click on Mac) or use **Select**, then press `C` or choose **Compare**. Drag the divider. Click the zoom readout to fit both images and center the divider.
4. **Record decisions.** In a writable workspace, use keys `1`–`5` to rate the selection and `0` to clear ratings. Use the Inspector for notes and tags. Click a value in **Basics** to copy it.
5. **Review the results.** Sort by **Star rating** to see five-star images first. Reverse the order to start with one star. Ties follow filename order. Unrated images stay at the end.

Use the slider beside **Grid** and **Justified rows** to set a target thumbnail size. Lenslet fits whole images across each row, so small adjustments can leave the layout unchanged. In a small window, open the toolbar menu for controls that no longer fit.

Reload the gallery in the same tab to resume at the visible row with the selection cleared. Back and Forward remember where you stopped in each search or sort. A colleague opening the gallery link starts at the first result. Share an image link to point them to a particular example.

Filenames and dimensions are centered below each image by default. In **Settings**, turn on **Single-line captions** for a shorter, left-aligned row.

Hover over a photo to reveal the magnifier in its lower right corner. Rest the pointer on the magnifier for a preview or click it to open the viewer. On a touchscreen, tap a photo to reveal its magnifier. To hide it, turn off **Show magnifier** in **Settings**.

### Browse large images

The magnifier and single-image viewer use compressed previews by default. Each preview is a still image up to 2,048 pixels on its longest side. For large originals in smaller windows, Lenslet can use a 1,280-pixel copy. Zooming to **1:1** shows the pixels of that copy. To inspect original pixels or play animated PNG and WebP files, turn off **Settings → Use compressed previews**. Your browser remembers the choice.

Lenslet reads the source on the server to prepare a preview. The first view can take longer than repeat visits. If a preview fails, the viewer lets you retry a temporary failure without silently transferring the original. Choose **Image actions → Download original** in the viewer to get the original file. Compare and ranking still use original images.

Click the result count or press **G** to go to a position in the current order. Positions start at 1. For example, in a result of 50,790 images, enter `50000` to jump near the end. In **Select** mode or with several images selected, the jump keeps your picks. If selection controls hide the count, open a photo’s menu and choose **Go to position**.

In the viewer, use **←** and **→** to follow the current order. Hold an arrow to move quickly. If images load more slowly than you move, release the key to load the destination. Press **G** or click the position beside the arrows to jump directly to a photo, even on another page. On narrow screens the position sits beside the filename.

If you rate a photo out of your filter, you can still step back to it until you leave the viewer. **Previous order** means the grid has changed while you were reviewing. The arrows and position still follow the sequence you opened. If a jump falls outside the part Lenslet has loaded, return to the grid for the new order.

**Copy image link in grid order** opens the same photo in the updated results. For a photo marked **Outside results**, use **Copy image link in full folder** to share it with its neighbors.

Small tiles automatically request lighter thumbnails when the display and crop allow it. Increasing the size can sharpen them in place. The server reuses larger thumbnails it already has. The compressed preview setting controls the viewer and magnifier separately.

When reviewing in sequence, try **Settings → Preload local thumbnails**. During a pause, Lenslet prepares up to 12 more thumbnails in your direction of travel, one at a time. This is off by default. Each batch can read up to 256 MiB of local files on the server, even if you later skip those images. It skips HTTP, S3 and files of unknown size.

If you revisit many photos, give the server more disk space for thumbnails. For example, `lenslet review.parquet --thumb-cache-mib 8192` allows up to 8 GiB in the workspace. Use the same setting when you reopen it. To [prepare thumbnails](DEVELOPMENT.md#preparing-thumbnails) before sharing the gallery, run the same command with `--prepare-thumbnails 500` first.

### Prepare a review table

Use `--source-column` for the file or URL and `--path-column` for a unique display path like `Run 2/step_10.png`. Keep those paths stable across revisions. Lenslet uses them to match annotations to images. **Table order** preserves the relative order of the rows available in the current image column.

Lenslet adds suffixes such as `-2` to repeated paths. A row with a missing image can reserve a name, so switching columns can leave gaps in the numbering. If an older review used duplicate paths, check its annotations against the images before continuing. A path alone cannot identify which duplicate a reviewer meant.

For exact identifiers, open **Other table fields** in the Inspector. If a numeric field contains an integer outside ±9,007,199,254,740,991 or a decimal that would change when converted to a browser number, Lenslet keeps it as text and excludes that field from numeric sorts and charts.

### Inspect scores

Choose **Multiple fields…** in the sort menu when you want one measurement to break ties in another. For example, sort by star rating from high to low, then by error from low to high. Choose **Apply sort**. You can use up to four fields, including an applied score. Each field puts missing values last in either direction. The next field breaks exact ties, including two missing values.

The count covers the entire filtered result. Changing the sort alone keeps the same images. Choose **Table order** to return to the original row sequence. Your ratings, notes, tags, filters and applied formula stay in place. If a shared link refers to a missing sort field, use **Reset sort** to continue.

Sort by a metric to see its value beside each filename or below it, where space allows. A dash means the image has no score. The ≈ symbol marks a rounded value.

Use the narrow chart on the right edge of the gallery to jump to a score anywhere in the filtered results. Drag to preview a value and release to see the nearest image. With the chart focused, use the arrow keys to preview, Enter to jump and Esc to cancel. If you have several images selected, a jump keeps your picks. Press Space to add the focused image.

Open **Metrics** to choose a field. Drag across its histogram or enter a minimum, a maximum or both. Each chart counts images with a value for that field across the full result, so its count can differ from the gallery total. Select an image to see its score. The ≈ sign marks a rounded reading. Copy the score or focus an applied bound to get the exact value.

To find gaps in a measurement, choose **Only missing** beside its histogram. This replaces the range for that field and keeps the other filters. A measured zero counts as a value. Choose **Show all** to clear the field’s filter.

Under **Attributes**, text filters apply when you pause typing, press Enter or leave the field. Press Esc while typing to cancel an edit.

Use **Derived** to combine fields. Set a weight and a missing-value rule for each term. Check the preview and choose **Sort by score**. If the name matches a source column, Lenslet adds “Derived” to the score label so you can tell the two apart.

While editing a formula, check how many loaded images the preview covers. **Apply** updates the formula and keeps the current sort. Each input chart shows the population used to normalize that term. It reflects the search and filters on source fields, before any cutoff on the calculated score. The applied score chart covers the full matching result after that cutoff, even after you switch to another sort. Missing measurements can leave some images without a score.

In the viewer, **Apply** lets you check a revised score and keep stepping through the same sequence. **Sort by score** keeps the photo open and switches the arrows to its place in the new order. If the new score puts the photo outside your filter, the arrows stop. Use **Back** to see the updated grid.

To stop sorting by score, choose another field or **Table order** in the sort menu. This keeps your formula, filters and annotations. On small screens, **Sort by score** closes the editor so you can start inspecting images. You can reopen **Derived** where you left it.

### Save annotations together

Give everyone a link to the same editable server. Lenslet allows one writer per workspace. Reviewers can work at the same time. Ratings, notes and tags stay with each image when you change the order or clear a filter.

If two reviewers change the same field, check the values in the Inspector and choose **Keep mine** or **Keep theirs**. Before closing the tab or stopping the server, open **Sync status** and wait for **Saved**.

If you reload with unsaved edits, the same tab can offer to recover them. Review the image and choose **Save changes** or **Save rating**. For a repeated edit, check the image count and expand the list to see which files the decision affects. Choose **Full text** to inspect a long note. Recovery depends on browser storage and a normal page exit. Closing the tab, a crash or a very large batch can lose edits that have yet to save.

### Export a review

| What you need | Where to find it |
| --- | --- |
| All annotations in a folder | Choose **Export folder metadata** in the folder menu. The file follows the chosen order and includes subfolders and images hidden by filters. |
| Annotations for a subset | Select the images and choose **Export selection metadata** in the image menu. Check the selected count first. |
| Original files | Choose **Download original** for one image or **Download ZIP** for multiple images. The ZIP keeps the gallery folder structure and the original file contents, including embedded metadata. |
| A labeled comparison | In the Inspector, enter one line per image under **Export labels**. Use **Export PNG** for up to 12 images or **Export GIF** for up to 24. |

Selection exports follow the order you picked the images. Turn off **Compare in selection order** in **Settings** to use gallery order. **Metadata differences** compares the first six images. Ratings, notes and tags apply to the whole selection.

CSV and JSON include `path`, `folder`, `name`, `star`, `type`, `size`, `width`, `height`, `tags` and `notes`. Source URLs and extra table columns stay out of the export. Join on the gallery path to recover your measurements from the original table. A dimension that Lenslet has yet to measure is blank in CSV and `null` in JSON. For a table with missing sizes, start Lenslet with `--probe-dimensions` to measure them up front.

One ZIP can hold up to 65,535 distinct images and must be under 2 GiB. Each remote image must fit the 512 MiB download limit. The server prepares the whole archive before sending it. If a file is unavailable, retry or remove that image from the selection. Use smaller batches when browser memory is limited.

### Work from the keyboard

Focus a photo to use these shortcuts. On a Mac, use Cmd in place of Ctrl and Option in place of Alt. You can also find shortcuts in **Settings**.

In **Select** mode, tap images in order or move with the arrow keys and press Space to pick them. Use the corner magnifier or press Enter to inspect a photo. On a touchscreen, use **Open in viewer** in an unselected photo’s menu to inspect it without adding it to your picks. Esc returns to your picks. Ratings in the viewer apply only to the open image.

| In the gallery | Keys |
| --- | --- |
| Move one image or one screen | Arrow keys or Page Up and Page Down |
| Move focus while keeping your picks | Ctrl with the arrow keys |
| Move to the first or last image in the row | Home or End |
| Jump to the start or the last loaded image | Ctrl+Home or Ctrl+End |
| Go to a position in the full result | G |
| Toggle an image in the selection | Space |
| Compare two or more selected images | C |
| Extend the selection | Shift with the arrow keys, or Shift-click |
| Add a range to earlier picks | Ctrl+Shift with the arrow keys, or Ctrl+Shift-click |
| Select all **loaded** images | Ctrl+A. If the count is partial, load more and select again. |
| Open the focused image or return to the grid | Enter or Esc |
| Search the gallery | `/` to search, then Enter or Down to focus a result |
| Toggle the folder panel or Inspector | Ctrl+B or Ctrl+Alt+B |

In Search, press Esc to clear the text. If you have no selection and the order and filters are unchanged, this brings you back to the row you were reviewing.

In the viewer, Compare and full-screen ranking, press `Z` to switch between fit and actual size. Press `+` or `−` to zoom and Shift with the arrow keys to pan.

In **Compare**, hold `1` to see image A or `2` to see image B. You can also press and hold either side of the image. Release to restore the divider. Both sides zoom together. If the button reads **A 1:1**, image A sets the scale. Image B uses the same multiple of its own fit size.

### Share a review

**Choose the scope first.** A folder or image link points into the dataset the server is currently serving. Reviewers can still open its other folders. To share only one run, start Lenslet with that run as the root. Give each active review a separate address or port.

- **Local network.** `lenslet ./runs --host 0.0.0.0 --port 7070` listens on all IPv4 interfaces. Open the server’s network address in your browser before copying a link. A link to `127.0.0.1` points to the recipient’s own machine.
- **Public URL.** `lenslet ./runs --share` prints a public, read-only link. Keep the server running.
- **Remote annotation.** With either command, adding `--allow-remote-writes` lets **anyone who can reach the server** change a writable workspace. Use this only where you trust everyone with access.

| What to send | How to get the link |
| --- | --- |
| A run in the chosen order | Open the run's menu and choose **Copy folder link**, or **Copy view link** after sorting. With active filters, **Copy full folder link** opens the entire run in that order. |
| A specific result | Choose **Copy image link in results** to keep the shareable search and filters, or **Copy image link in full folder** to browse the entire run from that photo. With no filters, choose **Copy image link**. |
| A filtered view | Choose **Copy view link** from the active folder's menu. To include the active tool, copy the browser address. Check the address before sharing it. |
| Similar images | Use **Copy view link** on **All images** when searching from a photo. The link repeats the search against the current dataset. |

Lenslet omits note filters, source URL filters and pasted vectors from links. **Copy view link** is unavailable when a link would omit part of the result. Back and Forward can reopen recent vector results in the same tab. After a reload or a change of dataset, enter the vector again.

In **Smart folders**, choose **Save view**, name the view and select **Save shared folder**. Everyone with workspace access can read the search, filters and sort, including any text in a note filter.

In a read-only session, choose **Export view** and then **Export JSON**. The download contains only the current view. Check its search and filters before sharing. To add it to a writable workspace with matching paths and fields, send the single `views[0]` object to `POST /views`. Sending the file to `PUT /views` replaces all saved views.

Saved views describe all matching results in gallery order. To keep just your picks in their chosen sequence, [export the selection](#export-a-review) or [start a separate review from a ZIP](QUICKSTART_API.md#review-only-your-picks).

The viewer shows the folder with the filename so you can tell identical names in different runs apart. Click a shortened label to see the full path. Open **Sync status** and click an image under **Recent edits** to copy its path in the gallery.

Edits from other reviewers appear while you work. If two people change the same value, review the conflict and choose **Keep mine** or **Keep theirs**. If the save fails, use **Retry save** before closing the tab.

On tables with a choice of image columns, changing the column affects everyone. If a link refers to a different column, Lenslet warns the recipient and opens the folder without applying the old view.

## Installation

```bash
pip install lenslet
```

Tested source install for the pinned Python 3.13 runtime stack used in this repo:

```bash
python -m pip install -c constraints/runtime-py313.txt -e .
python -m pip install -c constraints/runtime-py313.txt -e ".[dev]"
```

Fresh development checkout, including frontend packages and Playwright Chromium:

```bash
python scripts/setup_dev.py
```

On Linux, this also asks Playwright to install Chromium system packages so browser smokes work in fresh containers. Use `--skip-browser-system-deps` if your OS packages are managed separately.

Optional extras:

```bash
# Remote parquet/Hugging Face table loading
pip install "lenslet[remote]"

# NumPy-only similarity search
pip install "lenslet[embeddings]"

# FAISS-accelerated similarity search (CPU)
pip install "lenslet[embeddings-faiss]"

# CPU embedding inference for --embed
pip install "lenslet[embed]"
```

## Usage

### Command Line Interface

```bash
lenslet /path/to/images
```

Then open the URL printed in the terminal (default http://127.0.0.1:7070, or the next available port).

**Options:**

```bash
lenslet <directory|table.parquet|org/dataset|s3://.../table.parquet> [options]

Options:
  -p, --port PORT              Port to listen on (default: 7070; auto-increment if in use)
  -H, --host HOST              Host to bind to (default: 127.0.0.1)
  --thumb-size SIZE            Thumbnail short edge in pixels (default: 384)
  --thumb-quality QUALITY      Thumbnail WebP quality 1-100 (default: 70)
  --source-column NAME         Column to load image paths from in table mode
  --path-column NAME           Column to use as Lenslet logical paths in table mode
  --base-dir PATH              Base directory for resolving relative paths in table mode
  --dimension-cache MODE       Cache dimensions in workspace, source, or none
  --write-source-dimensions    Opt in to writing dimensions back into source Parquet
  --no-cache-dimensions        Disable workspace and source dimension cache writes
  --probe-dimensions           Probe missing image dimensions during table load
  --thumb-cache-mib N          Disk budget for thumbnails in MiB (default: 200)
  --no-thumb-cache             Disable the disk cache for thumbnails
  --prepare-thumbnails N       Prepare up to N gallery rows and exit
  --folder PATH                Start preparation in this gallery folder
  --offset N                   Skip the first N rows when preparing
  --remote-limit N             Allow up to N remote rows during preparation
  --no-og-preview              Disable dataset-based social preview image
  --no-write                   Use a temp workspace under /tmp/lenslet (keeps source read-only)
  --trust-remote-paths         Allow remote parquet/HF tables to read local filesystem paths
  --embedding-column NAME      Embedding column name (repeatable, comma-separated allowed)
  --embedding-metric NAME:METRIC
                               Embedding metric override (repeatable)
  --embedding-preload          Preload embedding indexes on startup
  --no-embedding-cache         Disable embedding cache
  --embedding-cache-dir PATH   Override embedding cache directory
  --embed                      Run CPU embedding inference on a parquet file before launch
  --batch-size SIZE            Embedding inference batch size (used with --embed)
  --parquet-batch-size SIZE    Rows per parquet batch (used with --embed)
  --num-workers N              Parallel image loading workers (used with --embed)
  --reload                     Enable auto-reload for development
  --share                      Create a public share URL via cloudflared
  --allow-remote-writes        Allow anyone who can reach the server to modify workspace data
  --verbose                    Show detailed server logs
  -v, --version                Show version and exit
```

For a large table of S3 or HTTP images, the CLI loads missing dimensions as you browse. It can sample extensionless URLs to identify the image column. The default workspace cache also measures missing local image sizes at startup.

If your browser can load a table’s images directly from web URLs, turn on **Settings → View web originals via Lenslet** to display originals through the Lenslet server. Previews and downloads always go through Lenslet.

Use `--probe-dimensions` to measure missing sizes before browsing and when you switch image columns. This can take time on remote storage. Use `--write-source-dimensions` only when you want Lenslet to measure the initial image column and write those sizes into the Parquet file.

**Examples:**

```bash
# Serve images from your Pictures folder
lenslet ~/Pictures

# Use a custom port
lenslet ~/Photos --port 8080

# Make accessible on local network
lenslet ~/Images --host 0.0.0.0 --port 7070

# Create a public share URL (prints a trycloudflare.com link)
lenslet ~/Images --share

# Explicitly allow anyone with the public URL to edit workspace data
lenslet ~/Images --share --allow-remote-writes

# Start from a Parquet workspace (paths can be local, s3://, or https://)
lenslet /data/items.parquet --source-column image_path --base-dir /data

# Use separate physical source and logical display path columns
lenslet /data/items.parquet --source-column image_uri --path-column display_path

# Start from a folder containing items.parquet
lenslet /data/dataset --source-column image_path

# Start from a Hugging Face dataset repo (org/dataset)
lenslet incantor/dit03-twitter-niji7-5k-filtering-metrics --share

# Start from a remote Parquet file
# Requires: pip install "lenslet[remote]"
lenslet s3://my-bucket/items.parquet --source-column image_path

# Allow a trusted remote Parquet/HF table to reference local files on this machine
# Security-sensitive: only use with datasets you trust; add --base-dir to bound local reads.
lenslet incantor/my-dataset --source-column image_path --trust-remote-paths --base-dir /data/images

# Add embeddings to a local Parquet file before launching
# Requires: pip install "lenslet[embed]"
lenslet /data/items.parquet --source-column image_path --embed
```

### Ranking Mode (MVP)

Run ranking mode with a dataset JSON:

```bash
lenslet rank /path/to/ranking_dataset.json --port 7071
```

`rank` options:

```bash
lenslet rank <dataset.json> [options]

Options:
  -p, --port PORT              Port to listen on (default: 7070; auto-increment if in use)
  -H, --host HOST              Host to bind to (default: 127.0.0.1)
  --reload                     Enable auto-reload for development
  --results-path PATH          Optional JSONL results path (relative to dataset JSON directory)
```

Dataset JSON shape:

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

Ranking mode constraints and semantics:

- Image paths are local filesystem paths only (absolute or relative to dataset JSON location).
- Each instance must have a unique non-empty `instance_id` and a non-empty `images` array.
- Saves are append-only JSONL entries. Default results path is `<dataset_dir>/.lenslet/ranking/<dataset_stem>.results.jsonl`.
- Keep the results file outside any served image directory. Use `--results-path` to choose its location.
- Lenslet resumes rankings when the set ID and the ordered image IDs and absolute paths match. Older entries without an image signature stay in the log but do not resume. Replacing image contents at the same paths preserves the rankings. Use a new results file for a different review.
- The session opens the first unfinished set, including a set you reopened. Once every set is complete, the session returns to the first set.
- Each set has its own save sequence. `POST /rank/save` expects `save_seq` to start at 1 and increase by one after each acknowledged save. Retrying the same ranks at the current sequence is safe. A conflicting edit returns HTTP 409 with the current ranks. Choose **Review** to compare both versions before keeping one.
- `GET /rank/export` returns the latest result for each set. Add `?completed_only=true` to include only completed sets. The **Export** button downloads this JSON.
- Each group in `final_ranks` contains the image IDs tied at one rank, in order from best to worst. When there are gaps, `rank_positions` gives the one-based rank of each group. For example, `"final_ranks": [["0", "2"], ["1"]], "rank_positions": [1, 3]` leaves the second rank empty.

#### Ranking images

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

### Embedding Similarity Search

Lenslet detects fixed-size list embedding columns in `items.parquet`. You can also specify them with `--embedding-column`. Select an image and choose **Find similar** in the Inspector or the image menu. Matches come from all folders. Click the seed filename below the gallery to adjust a photo search. In **Basics**, click the similarity score to copy its full precision. **Minimum score** includes the boundary. A minimum of `1` keeps exact matches in vector direction, even when the vector lengths differ.

```bash
# Search by selected image path
curl -X POST http://127.0.0.1:7070/embeddings/search \
  -H "Content-Type: application/json" \
  -d '{"embedding":"clip","query":{"kind":"path","path":"/images/cat.jpg"},"top_k":50,"min_score":0.2}'
```

```python
# Encode a float32 vector (little-endian) for query.vector_b64
import base64
import numpy as np

vec = np.asarray([0.1, 0.2, 0.3], dtype="<f4")
payload = base64.b64encode(vec.tobytes()).decode("ascii")
request = {"embedding": "clip", "query": {"kind": "vector", "vector_b64": payload}}
```

Embedding caches live under `.lenslet/embeddings_cache/` (or `<parquet>.cache/embeddings_cache/`) unless you override with `--embedding-cache-dir`.

For a one-shot embedding write without launching Lenslet, run:

```bash
python scripts/embed_parquet_embeddings.py /data/items.parquet --image-column image_path
```

### Programmatic API (Python/Jupyter)

For a runnable example, open the [review notebook](examples/notebook_example.ipynb) or follow the [Python quick start](QUICKSTART_API.md). Both launchers open read-only galleries. To collect annotations, [save the rows to Parquet](QUICKSTART_API.md#save-ratings-notes-and-tags) and serve the table from the command line.

Use `launch_table` for a list of rows, a pandas DataFrame or a PyArrow table. In a notebook, put the rows in the order you want someone to review them.

```python
import lenslet

rows = [
    {"path": "Run 2/Reference.png", "source": "step_160.png", "steps": 160},
    {"path": "Run 2/Fast.png", "source": "step_8.png", "steps": 8},
]
server = lenslet.launch_table(
    rows,
    lenslet.TableLaunchOptions(source_column="source", path_column="path", base_dir="runs"),
)
```

Open [Run 2 in table order](http://127.0.0.1:7070/?sort=builtin%3Arow%3Aasc#/Run%202) when the server is ready. For named folders without extra columns, use `server = lenslet.launch({"Run 2": ["runs/step_8.png"]})` instead.

Keep the returned process so you can stop just that gallery before reusing the port.

```python
server.terminate()
server.join()
```

In a script, put the launch call under `if __name__ == "__main__":`. Set `blocking=True` in the launch options to serve in the current process until Ctrl+C.

## Module Map (Post-Refactor Baseline)

The current architecture keeps a small public entry surface and pushes mode-specific behavior into server, storage, and ranking subdomains.

Backend entrypoints and runtime assembly:

- `src/lenslet/server.py` - public import facade for app builders and a few compatibility helpers.
- `src/lenslet/web/app/factory.py` - browse-mode app construction for directory, table, dataset, and pre-built storage launches.
- `src/lenslet/web/app/builder.py` and `src/lenslet/web/app/base.py` - shared FastAPI assembly and app defaults.
- `src/lenslet/web/runtime.py` - runtime collaborator assembly (`AppRuntime`, caches, broker, snapshotter).
- `src/lenslet/web/lifecycle.py` - FastAPI startup/shutdown callback registry.
- `src/lenslet/web/context.py` - request/app context wiring.
- `src/lenslet/web/browse.py` - browse payload building, folder traversal, recursive cache warming, and search helpers.
- `src/lenslet/web/media.py` - file and thumbnail response helpers.
- `src/lenslet/web/metadata.py` - PNG/JPEG/WebP metadata parsing for API responses.
- `src/lenslet/web/thumbs.py` - thumbnail worker scheduling.
- `src/lenslet/web/export/response.py` and `src/lenslet/web/export/rendering.py` - comparison export request handling and image serialization.
- `src/lenslet/web/og/data.py`, `src/lenslet/web/og/style.py`, and `src/lenslet/web/og/rendering.py` - OG preview sampling, import-safe style constants, and image rendering helpers.
- `src/lenslet/web/sync/labels.py` - label-state persistence and snapshot writing.
- `src/lenslet/web/sync/events.py` - SSE event broker and replay helpers.
- `src/lenslet/web/sync/presence.py` - presence leases, scope counts, and replay state.
- `src/lenslet/web/presence_runtime.py` - presence metrics, diagnostics payloads, and prune-loop runtime ownership.
- `src/lenslet/web/paths.py`, `src/lenslet/web/sidecars.py`, `src/lenslet/web/request_headers.py`, and `src/lenslet/web/time.py` - shared web path, sidecar payload, request header, and time helpers.
- `src/lenslet/web/auth.py` and `src/lenslet/web/permissions.py` - mutation policy and trusted-origin checks.
- `src/lenslet/web/frontend.py` - frontend asset mounting.
- `src/lenslet/degraded.py` - shared reporting for optional feature degradation.

Route modules:

- `src/lenslet/web/routes/common.py` - folders, search, metadata, export, file, thumb, and event routes.
- `src/lenslet/web/routes/presence.py` - presence join/move/leave lifecycle and diagnostics.
- `src/lenslet/web/routes/views.py` - workspace view persistence routes.
- `src/lenslet/web/routes/embeddings.py` - embedding discovery and similarity search routes.
- `src/lenslet/web/routes/index.py` - frontend shell and OG tag injection.
- `src/lenslet/web/routes/og.py` - OG image generation and cache wiring.

Web cache modules:

- `src/lenslet/web/cache/signals.py` - best-effort cache failure reporting.
- `src/lenslet/web/cache/browse.py` - recursive browse cache memory/disk persistence.
- `src/lenslet/web/cache/thumbs.py` - thumbnail cache disk persistence.
- `src/lenslet/web/cache/og.py` - OG image cache disk persistence.

Storage backends and collaborators:

- `src/lenslet/storage/base.py` - shared browse/storage protocols and contract helpers.
- `src/lenslet/storage/local/__init__.py` - filesystem-backed read-only primitives.
- `src/lenslet/storage/memory/__init__.py` - local browse storage with in-memory indexes, thumbs, and metadata.
- `src/lenslet/storage/source/backed.py` - shared dataset/table behavior for source-backed media.
- `src/lenslet/storage/source/state.py` - source catalog and row-index state models.
- `src/lenslet/storage/source/catalog.py` - source/path lookup and scoped item traversal.
- `src/lenslet/storage/source/media.py` - local, HTTP, and S3 media reads plus remote error mapping.
- `src/lenslet/storage/table/__init__.py` - public table storage package facade.
- `src/lenslet/storage/table/storage.py` - `TableStorage` and table-backed browse storage implementation.
- `src/lenslet/storage/dataset/__init__.py` - in-memory dataset-map browse storage for the programmatic API.
- `src/lenslet/storage/table/schema.py` - source-column detection and schema coercion.
- `src/lenslet/storage/source/paths.py` - source URI/path normalization and local-path safety checks.
- `src/lenslet/storage/image_media.py` - media sniffing, thumbnail building, and dimension extraction.
- `src/lenslet/storage/index_assembly.py` - shared folder-index assembly primitives.
- `src/lenslet/storage/table/index.py` and `src/lenslet/storage/table/row_scan.py` - table index assembly and row scan orchestration.
- `src/lenslet/storage/table/launch.py`, `src/lenslet/storage/table/launch_sources.py`, and `src/lenslet/storage/table/pyarrow_runtime.py` - parquet launch preparation, source detection, root inference, lazy pyarrow loading, and width/height cache writes.
- `src/lenslet/storage/source/probe.py` and `src/lenslet/storage/source/probe_headers.py` - remote header and dimension probing.

Other backend domains:

- `src/lenslet/cli/main.py` - thin argv dispatcher.
- `src/lenslet/cli/browse.py` and `src/lenslet/cli/rank.py` - focused browse and ranking command implementations.
- `src/lenslet/workspace.py` - workspace paths, persisted views, snapshots, and labels log helpers.
- `src/lenslet/indexing_status.py` and `src/lenslet/storage/local/preindex.py` - indexing lifecycle and local preindex support.
- `src/lenslet/embeddings/dependencies.py` - lazy numpy/faiss/pyarrow loaders for embedding search.
- `src/lenslet/ranking/` - ranking-mode backend, persistence, validation, and CLI helpers.

Frontend decomposition seams:

- `frontend/src/app/` - top-level shell, routing mode, presence sync, and layout state.
- `frontend/src/api/` - browser API client, SSE wiring, and request-budget helpers.
- `frontend/src/features/browse/` - grid, filters, folder navigation, and browse-state model.
- `frontend/src/features/inspector/` - inspector sections, compare/export actions, and metadata diffing.
- `frontend/src/features/ranking/` - ranking-mode board and session state.
- `frontend/src/shared/` and `frontend/src/theme/` - shared UI primitives, hooks, and theme persistence.

## Maintainer Workflows

Run the fixed acceptance matrix from repo root:

```bash
python scripts/lint_repo.py
pytest -q tests/web/sync/test_presence_lifecycle.py tests/web/hotpath/test_hotpath_sprint_s2.py tests/web/hotpath/test_hotpath_sprint_s3.py tests/web/hotpath/test_hotpath_sprint_s4.py tests/web/app/test_refresh.py tests/web/routes/test_folder_recursive.py tests/web/sync/test_collaboration_sync.py tests/web/export/test_compare_export_endpoint.py tests/web/metadata/test_metadata_endpoint.py tests/embeddings/test_embeddings_search.py tests/embeddings/test_embeddings_cache.py tests/storage/table/test_table_security.py tests/storage/source/test_remote_worker_scaling.py tests/storage/table/test_parquet_ingestion.py
pytest -q tests/ranking/test_ranking_backend.py tests/cli/test_ranking_cli.py
python - <<'PY'
import lenslet.server as server
import lenslet.storage.table as table
import lenslet.web.media as media
assert hasattr(server, 'create_app')
assert hasattr(server, 'create_app_from_datasets')
assert hasattr(server, 'create_app_from_table')
assert hasattr(server, 'create_app_from_storage')
assert hasattr(server, 'HotpathTelemetry')
assert hasattr(server, 'LocalAppOptions')
assert hasattr(server, 'DatasetAppOptions')
assert hasattr(server, 'TableAppOptions')
assert hasattr(server, 'StorageAppOptions')
assert hasattr(server, 'og')
assert hasattr(media, 'file_response')
assert hasattr(media, 'thumb_response_async')
assert hasattr(table, 'TableStorage')
assert hasattr(table, 'load_parquet_table')
assert hasattr(table, 'load_parquet_schema')
print('import-contract-ok')
PY
cd frontend
npm run test -- src/app/__tests__/appShellHelpers.test.ts src/app/__tests__/presenceActivity.test.ts src/app/__tests__/presenceUi.test.ts src/features/inspector/__tests__/exportComparison.test.tsx src/features/browse/model/__tests__/filters.test.ts src/features/browse/model/__tests__/prefetchPolicy.test.ts src/api/__tests__/client.events.test.ts src/api/__tests__/client.presence.test.ts src/api/__tests__/client.exportComparison.test.ts
npm run test -- src/app/model/__tests__/appMode.test.ts src/features/ranking/model/__tests__/board.test.ts src/features/ranking/model/__tests__/session.test.ts
npx tsc --noEmit
cd ..
python -m scripts.browser.gui_smoke.acceptance
python -m build
```

For browser-level large-tree performance checks (40k images across 10k folders), install Chromium once and run:

```bash
python -m playwright install chromium
python -m scripts.browser.large_tree.smoke \
  --dataset-dir data/fixtures/large_tree_40k \
  --output-json data/fixtures/large_tree_40k_smoke_result.json
```

After frontend changes, ship deterministic packaged assets:

```bash
cd frontend && npm run build && cd ..
rsync -a --delete frontend/dist/ src/lenslet/frontend/
```

## Gallery API

- `POST /folders/query` pages through ordered results. For a metric sort, pass a finite `anchor_value` to center the page on the nearest score. Ties follow gallery order. Omit `anchor_path`, `window_paths` and `offset` for that request.
  To return to a particular image, pass its `anchor_path`. By default Lenslet centers the image in a full page. To restore a grid row, use `anchor_before` with the path to request the number of preceding images, from zero to `limit - 1`. The last page may be shorter.
- `POST /folders/facets` provides counts and distributions for the full matching population.
- `GET /folders?recursive=1` returns the full recursive list in one response. Use `count_only` when you only need the total.
- `GET /thumb` serves a gallery thumbnail. `GET /preview` serves a display copy. Both take a gallery `path`.
- `GET /file` serves one original. `POST /file/archive` takes a JSON object with a `paths` array in download order.
- `GET /health` reports the workspace, permissions, indexing progress and the current event position. See [Development](DEVELOPMENT.md) for the gallery's live update and build contracts.

## Notes

- Directory workspaces keep saved views, annotations and caches under `.lenslet/`. Parquet workspaces use `<table>.lenslet.json` for views, `<table>.lenslet.labels.*` for annotations and `<table>.cache/` for caches.
- `--no-write` moves workspace files to `/tmp/lenslet/<dataset-hash>/`. Users with edit access can still save annotations there.
- Dimension and embedding caches now use version 3. The first visit with an older cache rebuilds the affected entries.
- Lenslet supports JPEG, PNG and WebP. It skips files and folders whose names start with a dot.

<details>
<summary>Earlier screenshots and project scorecard</summary>

![Earlier Lenslet screenshot](https://github.com/user-attachments/assets/920463b1-3a91-44eb-bf90-85e426cf7357)
![Earlier Lenslet screenshot](https://github.com/user-attachments/assets/c2a743ea-72d1-4b32-bc4a-ef7146f88ddf)

![Earlier project scorecard showing 91.1 overall and 88.9 strict](scorecard.png)

</details>

## License

MIT License
