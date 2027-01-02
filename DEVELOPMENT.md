# Development Guide

Start with [development setup](#development-setup). Use the [module map](#module-map) and [gallery API](#gallery-api) to trace a request. For a release, follow [publishing](#publishing).

## Project Structure

```
lenslet/
├── src/lenslet/                    # Main package (pip installable)
│   ├── server.py                   # Public FastAPI facade (stable exports)
│   ├── web/                        # FastAPI app factory, runtime, routes, media, cache, sync
│   ├── cli/
│   │   ├── __main__.py             # `python -m lenslet.cli`
│   │   ├── main.py                 # CLI dispatcher
│   │   ├── browse.py               # Browse CLI implementation
│   │   └── rank.py                 # Ranking CLI implementation
│   ├── storage/
│   │   ├── base.py                 # Storage protocol
│   │   ├── local/
│   │   │   ├── __init__.py         # Read-only filesystem storage
│   │   │   └── preindex.py         # Local preindex support
│   │   ├── memory/                 # Local browse storage and cache helpers
│   │   ├── table/                  # TableStorage facade, launch, schema, and row-scan helpers
│   │   ├── source/                 # Source-backed media, path, catalog, and probe helpers
│   │   ├── image_media.py          # Media sniffing and dimensions
│   │   └── index_assembly.py       # Shared browse index assembly
│   └── frontend/                   # Bundled React UI (built assets)
│
├── frontend/                       # Frontend source (React + Vite)
│   └── src/
│       ├── api/                     # API client
│       ├── app/
│       │   ├── AppShell.tsx         # App composition
│       │   ├── hooks/               # App domain hooks
│       │   └── model/               # Pure selectors
│       └── features/
│           ├── inspector/           # Inspector facade + sections/hooks/model
│           └── metrics/             # Metrics facade + components/hooks/model
│
├── pyproject.toml
├── README.md
└── DEVELOPMENT.md
```

## Development Setup

### Installing for Development

```bash
# Clone repository
git clone https://github.com/trojblue/lenslet.git
cd lenslet

# Install the reviewed runtime and development tools on Python 3.11–3.13
python -m pip install -c constraints/runtime-py313.txt -e ".[dev]"
```

For a fresh checkout that also needs frontend dependencies and browser smoke support:

```bash
python scripts/setup_dev.py
```

The setup script installs `.[dev]`, runs `npm ci --ignore-scripts` in `frontend/`, and installs Playwright Chromium. On Linux it uses Playwright's `--with-deps` mode by default. Pass `--skip-browser-system-deps` when those packages are already managed elsewhere.

### Updating dependencies

Keep the supported Python ranges in `pyproject.toml`. The exact versions in
[`constraints/runtime-py313.txt`](constraints/runtime-py313.txt) reproduce the
runtime and development tools tested on Linux with Python 3.11–3.13. The
setup script uses this file by default. It does not pin optional extras.
Regenerate the list on Python 3.13 with
`uv pip compile pyproject.toml --extra dev --no-header --no-annotate`. Use
`--exclude-newer YYYY-MM-DD` to review a dated set of releases. Check the
diff, publisher records and advisories before installing. Run the tests on
each supported Python minor, including a clean install without optional extras.

The gallery uses HTTPX for remote media. [Starlette's TestClient](https://www.starlette.dev/testclient/)
uses HTTPX2 in the development environment. Keep both test paths covered.
For frontend updates, review the lockfile diff, run `npm ci --ignore-scripts`,
`npm audit` and `npm audit signatures` in `frontend/`, then rebuild the packaged UI.

### Frontend Development

Start the [Lenslet backend](#running-the-backend) in a separate terminal, then run the React app with Vite.

```bash
cd frontend

# Install dependencies
npm ci --ignore-scripts

# Start dev server (with proxy to backend)
npm run dev

# Build for production
npm run build
```

Open the URL Vite prints, usually `http://localhost:5173`. Leave `VITE_API_BASE` unset so Vite proxies API requests to `http://127.0.0.1:7070`. If Lenslet starts on a different port, match it when starting Vite, for example `LENSLET_DEV_BACKEND_PORT=7071 npm run dev`.

The proxy preserves the browser’s origin. Lenslet’s default write policy treats the Vite port as read-only for workspace edits. To test saves, [build and mirror the frontend](#update-the-frontend) and open the URL printed by Lenslet.

#### UI controls

See [Review a dataset](docs/review.md) and [Work from the keyboard](docs/review.md#work-from-the-keyboard) for the gallery and viewer controls. Check both docked and temporary panels against the [presentation contract](docs/DESIGN_SYSTEM.md).

### Running the Backend

For development with auto-reload:

```bash
lenslet /path/to/test/images --reload
```

Or run the server directly:

```bash
python -m lenslet.cli /path/to/images --reload
```

## Architecture

### Module map

Backend paths below are relative to `src/lenslet/`. Start at the public interface for the workflow, then follow the request into the relevant domain.

| Area | Where to look |
| --- | --- |
| Entry points | `api.py` exposes the Python launchers. `cli/main.py` dispatches to `cli/browse.py` or `cli/rank.py`. `server.py` is the public FastAPI facade. |
| App setup | `web/app/factory.py` selects the directory, table, dataset or storage builder. `web/app/builder.py` and `web/app/base.py` assemble the app. `web/runtime.py` creates the broker, label writer, caches and work queues. `web/lifecycle.py` manages startup and shutdown. |
| Requests | `web/routes/common.py` registers the folder, search, export, item, media, table settings and event routes. Other modules in `web/routes/` handle presence, views, embeddings, the app shell and link previews. Check `web/auth.py` and `web/permissions.py` for write access. |
| Folders and tables | `storage/base.py` defines storage protocols. `storage/local/` and `storage/memory/` serve directories. `storage/dataset/` handles named lists. `storage/source/` shares path resolution, catalogs, probes and media reads between datasets and tables. |
| Parquet launch | `storage/table/launch.py`, `launch_sources.py`, `schema.py` and `pyarrow_runtime.py` prepare the table. `image_columns.py` samples the image choices. `index.py`, `row_scan.py` and `row_store.py` build the browse index. |
| Ordered results | Start in `web/routes/folders.py`. Under `storage/table/`, follow requests through `query_coordinator.py`, `query_engine.py` and `query_execution.py`. Numeric filters and distributions live in `query_numeric.py` and `query_distributions.py`. `lenslet.metrics` defines derived scores and their population statistics. |
| Media | `web/media.py`, `web/thumbs.py` and `web/preview.py` serve originals, thumbnails and display copies. `web/metadata.py` reads metadata. `web/cache/`, `web/export/` and `web/og/` handle caches, comparisons and link previews. |
| Shared reviews | `workspace.py` owns workspace paths and saved views. In `web/sync/`, `labels.py` and `persistence.py` handle the annotation log and snapshots. `events.py` and `presence.py` handle replay and presence. |
| Optional workflows | `embeddings/` handles feature vectors, search and optional dependencies. `ranking/` owns ranking sessions, validation, persistence and export. |

The React 18 source is under `frontend/src/`. Vite packages it for the Python server.

| Area | Where to look |
| --- | --- |
| App and requests | `app/` composes the shell, routing and shared state. `api/` handles HTTP, event streams and request budgets. TanStack Query manages server data. |
| Gallery | `features/browse/` owns the virtualized grid, filters and folder navigation. `features/metrics/` owns distributions and derived scores. |
| Review tools | `features/inspector/` owns annotations, metadata and comparison exports. `features/ranking/` owns the ranking board and session state. |
| Presentation | `shared/` and `theme/` hold common controls, styles and persisted themes. Check the [design system](docs/DESIGN_SYSTEM.md) before changing what appears during a transition. |

### Gallery API

- `POST /folders/query` pages through ordered results. For a metric sort, pass a finite `anchor_value` to center the page on the nearest score. Ties follow gallery order. Omit `anchor_path`, `window_paths` and `offset` for that request.
  To return to an image, pass its `anchor_path`. By default Lenslet centers the image in a full page. To restore a grid row, use `anchor_before` with the path to request the number of preceding images, from zero to `limit - 1`. The last page may be shorter.
- `POST /folders/facets` provides counts and distributions for the full matching population. See [gallery reads and live updates](#gallery-reads-and-live-updates) for paging during concurrent edits.
- `GET /folders?path=<path>` - List folder contents
  - Recursive mode uses `recursive=1` and returns the full recursive payload in one response.
  - `count_only=1` returns the recursive count without materializing the item payload.
  - The active folder query contract is `path`, `recursive`, and `count_only`.
- `GET /table/source-columns` - Read the active image column and available choices. Sample counts describe the current source publication and refresh on a column change. Check `table_launch_status.can_switch_source` in `GET /health` before offering a change.
- `POST /table/source-column` - Set `source_column` for everyone viewing this table. Workspace editors and browsers matching a configured `trusted_write_origins` entry can switch. This lets local notebook owners choose images while annotations stay read-only.
- `GET /item?path=<path>` - Read an image’s annotations, metadata and current `version`.
  - Only the read includes `table_fields`, `exif`, `hash` and `original_position`. PATCH and PUT replies, conflicts and saved retries contain the annotation revision. Keep image details from the matching path and source column. Use `GET /item/detail` for dimensions when indexing skipped the initial probe.
  - Before editing, check `can_write` in `GET /health` from the same client and origin. Default local writes require a trusted browser origin.
- `PATCH /item?path=<path>` - Edit annotations in a shared review.
  - Send the version you read in `If-Match` or `base_version`. Change only the intended fields with `set_star`, `set_notes`, `set_tags`, `add_tags` or `remove_tags`.
  - Include the original values of the fields you change in `before` to [protect edits across restarts](#protecting-edits-across-column-changes-and-restarts).
  - Give each edit a unique `Idempotency-Key`. After a lost response or a storage HTTP 503, the edit may already be queued. Retry with the same key, path, body and preconditions. Reusing a cached key for a different edit returns HTTP 400.
  - A stale version or mismatched `before` value returns HTTP 409 with the conflicting annotations in `current`. Check for competing edits before applying your changes to that version with a new key.
  - A successful response includes the updated `sidecar` and its `persistence` status. A pending edit has reached the workspace log and still needs a disk sync. Check `GET /sync/state` for durable progress.
- `PUT /item?path=<path>` - Replace annotations together. Include `star`, `notes`, `tags` and the original `version` or `If-Match` header. To clear values, send `null` for the rating, `""` for notes and `[]` for tags. Use `PATCH` for partial edits.
- `GET /thumb?path=<path>` - Get or generate a thumbnail. A small tile can request `compact=1`. See [Preparing thumbnails](#preparing-thumbnails) for the size and reuse rules.
- `GET /preview?path=<path>` - Get a still image up to 2,048 pixels on the long edge for compressed viewing. Keep downloads on `/file`.
  - Supply one `edge` value, either `1280` or `2048` (default). The browser chooses the smaller copy for originals longer than 2,048 pixels when the fitted photo needs at most 896 physical pixels on its long edge. For hover, both the magnifier and the viewer must qualify.
  - The viewer can prepare up to two images on each side when their reported originals are at most 1 MiB each. For larger or unknown sizes it can prepare one compressed preview in the direction of travel. Loading a preview can require a full source read.
  - A cacheable remote preview that covers the configured thumbnail size can serve the returning gallery and Inspector. The server reports its decoded pixel count in `X-Lenslet-Thumbnail-Preview-Pixels`. The browser limits how many such pixels it retains and skips previews marked `no-store`.
  - With a live connection and an open Inspector, Lenslet also prepares the next small local photo’s details. The same subscriptions receive peer edits before that photo appears.
- `GET /file?path=<path>` - Get the original file. Lenslet serves local files directly and streams supported remote responses. Other storage backends can return the original bytes.
  - Prefetch callers must use `x-lenslet-prefetch: viewer|compare`
- `POST /file/archive` accepts a JSON object with a `paths` array in download order. See [export limits](docs/review.md#export-a-review).
- `GET /search?q=<query>` searches items by text.
- `POST /embeddings/search` accepts [queries by image path or vector](docs/cli.md#search-by-api).
- `GET /health` reports the workspace, permissions, indexing progress and current event position.
  - Includes hotpath counters/timers under `hotpath.counters` and `hotpath.timers_ms`

#### Gallery identity and lifetime

Use `Workspace.views_path` to locate a saved gallery without starting the server. Construct the workspace with the same directory or Parquet path and any explicit workspace override. Relative paths are fixed when the workspace opens. Temporary and memory-only workspaces have no durable location to recover after the host disappears.

| Scope | How Lenslet uses it |
| --- | --- |
| Open gallery | `GET /health` returns `workspace_id`. Send it as `X-Lenslet-Workspace` to reject requests if the server address starts serving a different collection. A table replacement can change this value even when the saved view file stays put. |
| Browser document | Send `X-Lenslet-Client-Session` and `X-Lenslet-Query-Revision` together on folder queries and facets. Generate a new owner per document and use a separate owner for each independent analysis. Keep the revision for pages of the same query and increment it when the criteria change. |
| Annotation | `request_actor_id` sets `updated_by` on a write. It records the last editing session. Tabs can share that session, so the field cannot identify an individual reviewer or attribute each rating separately. |
| Live connection | A presence lease tracks one page. A restart can invalidate it. Rejoin without the old lease after `invalid_lease`. Event streams follow the broker across folder refreshes and release the previous index. |

For a storage backend, return a detached annotation from `get_sidecar_readonly(path)`. Apply a replacement with `set_sidecar(path, sidecar)`. At startup, `restore_sidecars(records)` loads committed `PersistedSidecarRecord` values together. These methods update memory. Send live edits through `PATCH /item` for conflict checks, journal writes and notifications.

#### Protecting edits across column changes and restarts

For table edits, read `source_column_id` and `source_publication` together from `GET /table/source-columns`. Send the ID when present as `X-Lenslet-Image-Column` and the publication as `X-Lenslet-Image-Publication` on PATCH and PUT. The ID stays stable for links. The publication changes on restart, on every column switch and when a folder index is rebuilt. Read the pair again after a `table-source` event. If HTTP 409 reports `image_column_changed`, refresh the column and let the reviewer decide what to save.

For indexed directories, send the live column and publication guards on requests just as for a table. Keep the directory itself as the owner of browser history and drafts. An internal index can appear after an empty directory gains its first image.

After a storage failure, another edit can reuse an unflushed revision number. For PATCH, include the original values of the fields being edited in `before`, such as `{"before":{"notes":"Clouds"},"set_notes":"Rain","base_version":3}`. For `set_tags`, include the entire original list. For `add_tags` and `remove_tags`, include only the affected tags that were originally present. The browser sends these optional checks automatically.

## Building and Testing

### Browser Harness Change Gate

Browser harnesses under `scripts/browser/`, browse-cache code, and web route hotspots should not absorb helper-only churn. Before editing those areas, record the issue-specific root cause, the expected open-issue reduction, and the validation command that will prove the browser-facing behavior changed. If the expected reduction is zero, keep the change out of those hotspots and fix the owning product/runtime code instead.

### Skip Debt Gate

Permanent skips and wontfix entries in the Desloppify plan should stay rare and reviewable. Before adding a permanent skip, record the concrete blocker, why fixing it now would be lower value than the live queue, and the condition that should trigger review. When skipped debt grows or survives multiple scans, inspect `desloppify plan queue --include-skipped` before adding more skips so stale wontfix items do not distort prioritization.

### Test the CLI

```bash
# Install the reviewed runtime on Python 3.11–3.13
python -m pip install -c constraints/runtime-py313.txt -e .

# Test with sample data
lenslet /path/to/images --port 7070
```

See [Build the release files](#build-the-release-files) for package checks.

### Update the Frontend

After frontend changes, rebuild and copy the bundle. With a local gallery running on port 7070, check that the server returns the HTML and manifest.

```bash
# Build frontend
cd frontend
npm run build
cd ..

# Deterministic mirror into packaged assets
rsync -a --delete frontend/dist/ src/lenslet/frontend/

# Smoke-check packaged shell response
curl -fsS http://127.0.0.1:7070/index.html > /dev/null
curl -fsS http://127.0.0.1:7070/manifest.json > /dev/null
```

Keep Vite's `manifest.json`, the HTML and the hashed assets from the same build.
The browse route reads the manifest to preload the gallery. Ranking uses the
generic shell. If a review tool fails to load, Retry checks the running shell
against the manifest before requesting its stylesheet and script again. A
different build requires a page reload. Keep the manifest in release packages
and verify the gallery through the packaged server. Browsers can reuse the
versioned scripts, styles and font under `/assets/` for a year. Keep the
content hash in their names when changing the build configuration.

The UI preloads one local font. Lenslet Sans is a subset of IBM Plex Sans
3.201 with the comparison signs used by filters, approximate scores and
the arrows used to review whitespace edits. Vite builds the font from
`frontend/src/assets/lenslet-sans.woff2`. Its OFL license ships from
`frontend/public/fonts/OFL.txt`. To regenerate the font, follow
[`scripts/subset_ui_font.py`](scripts/subset_ui_font.py). Normal builds
use the checked-in WOFF2 file.

### Acceptance matrix

Run the focused checks below from the repository root. For releases, run the full suites with `python -m pytest -q tests` and `npm --prefix frontend test -- --run` as well.

```bash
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
npm run test -- src/app/__tests__/appShellHelpers.test.ts src/lib/__tests__/recentEdits.test.ts src/app/__tests__/presenceUi.test.ts src/features/inspector/__tests__/exportComparison.test.tsx src/features/browse/model/__tests__/filters.test.ts src/features/browse/model/__tests__/prefetchPolicy.test.ts src/api/__tests__/client.events.test.ts src/api/__tests__/client.presence.test.ts src/api/__tests__/client.exportComparison.test.ts
npm run test -- src/app/model/__tests__/appMode.test.ts src/features/ranking/model/__tests__/board.test.ts src/features/ranking/model/__tests__/session.test.ts
npx tsc --noEmit
cd ..
python -m scripts.browser.gui_smoke.acceptance
python scripts/lint_repo.py
```

With the [large-tree fixture](scripts/browser/large_tree/) available, check a gallery with 40,000 images in 10,000 folders.

```bash
python -m playwright install chromium
python -m scripts.browser.large_tree.smoke \
  --dataset-dir data/fixtures/large_tree_40k \
  --output-json data/fixtures/large_tree_40k_smoke_result.json
```

### Measuring filters on wide Parquet tables

```bash
python -m scripts.perf.table_intervals --rows 250000 --repetitions 20 --expanded --page-size 256 --output-json /tmp/intervals.json
```

The probe builds a temporary gallery with 90 numeric fields and 10 strings, including eight text fields varying from 5 to 500 characters. It moves an inclusive 118-row window, narrows a metric interval, combines the interval with a category and exercises a four-field sort with ties. `--expanded` also tests 23 charts and one category in a single request.

Each sample times two consecutive in-process requests for the page and its distributions. A Python reference checks the returned paths, projected values, match counts, category totals and every histogram bin outside the timer. Compare `latency_ms.combined` across runs on the same machine. Startup and the first request pair for each case are reported separately. Network transfer, image decoding and browser rendering need a live browser run.

The probe writes the fixture in a separate process so the writer cannot warm Arrow's allocator before `startup_ms` starts. Compare startup in fresh processes when reviewing PyArrow upgrades. On Linux, the first read of this wide table was substantially slower with PyArrow 25.0.1 and 26.0.1 than with 24.0.0. Repeated reads hid the difference.

Use 256 to measure the first page after a fresh metric or category filter in an open gallery of more than 1,000 images with no selected photo or saved position. Omit `--page-size` to measure a full 1,000-item page. Both sizes use the entire filtered population for counts and charts.

## Preparing thumbnails

Start Lenslet with enough disk space to cover the images you plan to revisit. The default budget is 200 MiB per workspace. To estimate a larger budget, multiply the average size of a representative thumbnail by the number of images. At 25 KiB each, 250,000 thumbnails take about 6 GiB plus filesystem overhead. The first new thumbnail write after startup checks existing files and trims the cache to fit. Opening the gallery and reading hits can leave it above a newly lowered budget.

Prepare the first images people will see before starting the server. Keep the same workspace, source column, thumbnail settings and budget in both commands.

```bash
lenslet review.parquet --prepare-thumbnails 500 --folder '/Run 2' --thumb-cache-mib 8192
lenslet review.parquet --thumb-cache-mib 8192
```

The first command prepares a directory, a directory with `items.parquet` or a local Parquet file and exits. The count covers gallery rows, including descendants, in default **Date added** order with the newest first. Aliases share a thumbnail. For the next window add `--offset 500`. For a temporary workspace include `--no-write` in both commands.

Preparation reuses existing thumbnails and stops before evicting any. Only one preparation command can use a thumbnail cache at a time. Finish preparing before serving because a running gallery can evict entries independently.

If the cache fills, increase the budget and resume at the printed offset. If the order changed, start at zero. Ctrl-C prints the retry offset while active reads finish. An interruption or failure returns a nonzero status and keeps completed thumbnails. Lenslet checks each disk record as it reads it and regenerates damaged entries on demand.

By default preparation skips HTTP and S3 images. Adding `--remote-limit 20` permits up to 20 remote rows within the window. Each can transfer an entire original. Lenslet excludes HTTP responses with a finite lifetime or restrictions on shared reuse from the disk cache. A running server can reuse a time-limited response in memory while it remains fresh. For mutable sources without a lifetime, change the source URL when replacing the image.

Some tables need a remote header sample to identify images with no file extension. That sample can fall outside the requested window. In this case use the running server instead. A recognized `s3key` column can skip that sample.

The standard profile produces WebP thumbnails up to 384 pixels on the short edge at quality 70. At the default settings, a grid tile needing up to 205 physical pixels on that edge can request `/thumb?path=…&compact=1`. Lenslet reuses a warm standard image or generates a 256-pixel WebP at quality 80 from the source. Only compact responses include `X-Lenslet-Thumbnail: compact`. Both renditions share the workspace budget. Offline preparation uses the standard profile.

To measure a running server from a source checkout, use `python -m scripts.perf.warm_thumbnails --port 7070 --folder '/Run 2' --limit 500`. This sends live requests and can evict older entries.

The grid normally allows six simultaneous thumbnail requests. While scrolling quickly it can use up to ten on HTTP/2 or HTTP/3 if a batch of six transfers shows spare bandwidth and most of the wait occurs on the network. This requires same-origin resource timing, the server's `Server-Timing` headers and a browser reporting a fast connection with data saving off. Once the limit increases, overlapping transfers can keep the extra slots if they sustain over 12 Mbit/s and network wait still dominates. Requests already in flight can finish as the limit drops. A proxy can omit these headers without affecting correctness.

For HTTP and S3 tables with a live event stream, the grid also accounts for the cost of reading originals. On HTTP/1.1 a thumbnail that takes at least 90 ms of server work and 80% of the transfer time on the server reduces the budget to four. This leaves room for the event stream and a foreground request such as opening a photo or saving an edit.

Four consecutive expensive reads trigger a smaller lookahead on any protocol. Each must take at least 150 ms of server work and 60% of the total request time on the server, with at least one taking 350 ms. During fast scrolling the grid lets current requests finish and keeps one incoming thumbnail in flight. When scrolling settles it loads visible rows at normal priority and prefetches one row ahead. A cache hit or a fast response restores the usual lookahead. Keyboard jumps and explicit image requests keep their priority.

### Optional acceleration for normalized scores and PNGs

The standard Lenslet package runs without Rust. In a source checkout, install the [optional extension](native/README.md) into Lenslet's environment with `python -m pip install ./native`. Restart Lenslet to use the faster calculation of population statistics for normalized table metrics. The extension also includes a PNG decoder. Set `LENSLET_NATIVE_PNG=1` at launch to enable that decoder for large RGB PNGs. Other formats, transparency and animated PNGs still use Pillow. Both modes use the same thumbnail cache.

## Gallery reads and live updates

- Page through `/folders/query` for ordered folder exports. Keep the sort and image column fixed through the last page. Use count-only reads for totals and `/folders/facets` for distributions.
- Advance by the number of returned items. Join consecutive pages only when the offsets meet and both `order_token` and `filtered_total` agree. If a collaborator changes the order between requests, the grid keeps the settled window and refreshes it once. A second change during recovery leaves a manual retry.
- In a partial viewer visit, a local rating can remove a photo from the filtered grid at the same time as a peer changes other rows. The viewer checks this with a one-item query and `order_check`. Each entry describes an insertion or removal at a zero-based position in the current order before any changes. The server returns `adjusted_order_token` for the reconstructed sequence. Extend the visit only if the current and reconstructed tokens match the grid and viewer respectively. This check never writes to the gallery.
- Key recursive reads separately from direct folder reads. Limit full-file prefetch to Viewer and Compare. Thumbnails and visible file details can supply dimensions for the matching image column.
- The CLI and Python launchers defer remote dimensions by default. The workspace cache can fill missing local dimensions on launch. Explicit Parquet writes measure the initial column, while `--probe-dimensions` applies to every selected column. When embedding the lower-level table or dataset app directly, use `probe_remote_dimensions=False` for on-demand remote reads.
- Group header probes by exact source within one index build. Thumbnails, previews and metadata can share an active download within the same image column. Keep signed query parameters distinct and release the original bytes when the readers finish.
- Without a reusable header or active download, `/metadata` requests the first 16 KiB of a remote JPEG larger than 16 KiB or of unknown size. If the server ignores `Range`, Lenslet uses that full response. If the range is invalid or the JPEG header extends beyond it, Lenslet reads the original from byte zero. PNG and WebP metadata can require the entire file.
- Direct browser loads and `/file` use separate streams. With `Cache-Control: no-store`, Lenslet discards the image and metadata after the active reads finish. If the origin also ignores `Range`, opening an original from the grid with the Inspector visible can transfer the full file three times, once each for the thumbnail, original and metadata.
- Read `/health` before the first gallery query. Start `/events` with the returned `presence.replay_epoch` as `epoch` and `presence.replay_newest_event_id` as `last_event_id` (zero for an empty stream). Keep that cursor in the page. Another tab can be ahead of this one.
- A reconnect replays later events in order. If the server restarted or the cursor fell behind the buffer, `sync-required` supplies the new position. Refresh the visible queries, expire inactive results and keep local drafts. Check the [presentation contract](docs/DESIGN_SYSTEM.md) before changing this transition.
- Use `web.serve.run_browse_server` for CLI and notebook galleries. It ends open event streams before Uvicorn waits for requests to finish so the label writer can flush on shutdown.
- Run one editable server per workspace. Connect all reviewers to that server. A second editable app fails to open because each writer would allocate its own event IDs. Read-only apps can still load saved annotations. `--no-write` uses a separate temporary workspace.
- The app locks `.lenslet/labels.lock` for folders or `<table>.lenslet.labels.lock` for Parquet files before loading annotations. The OS releases the lock when the handle closes. Leave the file in place. When embedding Lenslet, run the app's ASGI lifespan through shutdown before creating its replacement.
- The writer appends each accepted edit to the log before returning success. It schedules a disk sync after 125 ms without edits or when the oldest pending edit reaches 250 ms, whichever comes first. Disk I/O can take longer. A machine or storage failure can still lose pending changes.
- The synced log and snapshot together hold the saved annotations. The writer takes a snapshot when the log reaches 5 MB and before trimming it. Explicit flushes, workspace changes and shutdown also checkpoint outstanding edits. Keep both files when moving a workspace.
- For a pending PATCH with an `accepted_event`, wait for `GET /sync/state` to report a `durable_watermark` with the same `boot_epoch` and an equal or higher `event_id`. After a restart, check `restored_watermarks` for an exact epoch match. The server reports up to eight previous sessions represented in its restored log and snapshot.
- PUT returns the sidecar alone. An unchanged PATCH may also lack an event ID. In either case, wait for `state=saved` on the same server. If the server restarts or the outcome of a PUT is uncertain, read `GET /item` again and compare the current annotations before retrying.
- In a newly opened writable tab, show **Saving…** while the workspace writer reports a positive `pending_count`, even when those edits predate the replay cursor. The count alone cannot identify paths to recover after a restart.
- On page exit, a writable tab can pass unresolved edits to the next load in `sessionStorage`. The tab consumes the recovery record once. It holds up to 1,000,000 UTF-16 code units. Shared notes use one copy of each distinct text, with an 8,000,000-unit limit across expanded note values. Each photo keeps its own previous values for conflict checks. It needs a matching workspace and image column. A killed tab can miss the exit event and the browser may deny storage.


## Development Philosophy

Following the "minimal, fast, boring (on purpose)" principles:

1. **Do the simplest thing that works**
2. **Fail fast, fail loud**
3. **Zero clever wrappers**
4. **Data over code** (store rules in JSON, not code)
5. **Explicit over implicit**

### Code Guidelines

- Keep functions under 50 lines when possible
- Prefer composition over inheritance
- Use type hints throughout
- No global state in the backend
- Frontend state should be in TanStack Query cache

### Performance Targets

- Time to first gallery render: < 2s cold start
- Thumbnail generation: < 100ms per image
- Directory indexing: > 1000 images/sec (stat-only)
- Memory usage: < 100MB + (thumbnails x 15KB)

## Publishing

Set `project.version` in `pyproject.toml` to a new version. Choose one that is unused on both [PyPI](https://pypi.org/project/lenslet/#history) and [GitHub](https://github.com/trojblue/lenslet/releases). Check the README, screenshot, documentation links and release notes against the build.

Run the [acceptance matrix](#acceptance-matrix) from the repository root. If the frontend changed, [rebuild and mirror it](#update-the-frontend) before testing. Confirm that `git status` shows only intended changes, then commit and push them.

### Build the release files

Use Python 3.13 with the development dependencies, [uv](https://docs.astral.sh/uv/) and a clean checkout of the intended commit. Keep the versioned output separate from previous builds.

```bash
version=$(python -c 'import tomllib; print(tomllib.load(open("pyproject.toml", "rb"))["project"]["version"])')
out="dist/$version"
wheel="$out/lenslet-$version-py3-none-any.whl"
sdist="$out/lenslet-$version.tar.gz"
python -m build --outdir "$out"
uvx twine check --strict "$wheel" "$sdist"
```

Check the CLI and imports in a fresh environment. Confirm the version matches and open a test gallery using the installed executable.

```bash
check_dir=$(mktemp -d)
uv venv --python 3.13 "$check_dir/venv"
uv pip install --python "$check_dir/venv/bin/python" "$wheel"
"$check_dir/venv/bin/lenslet" --version
"$check_dir/venv/bin/python" -c 'import lenslet, lenslet.server, lenslet.storage.table'
"$check_dir/venv/bin/lenslet" /path/to/test/images --no-write
```

### GitHub release

From the same shell, use the tested commit and attach the wheel and source archive. Use the release editor to review the notes, tag and files before publishing.

```bash
gh release create "v$version" "$wheel" "$sdist" --target "$(git rev-parse HEAD)" --draft --title "Lenslet $version" --generate-notes
```

### PyPI release

Upload the same two files after verifying the GitHub release. If Twine prompts for a PyPI API token, enter it at the prompt. Keep it out of shell history.

```bash
uvx twine upload --repository pypi "$wheel" "$sdist"
```

Confirm the version, both files and the rendered project description on PyPI. Test installation by version in a new environment.

## Contributing

1. Follow the development philosophy above
2. Keep PRs focused and under 400 lines
3. Test with real image directories
4. Maintain performance budgets
5. No clever abstractions

## License

MIT License
