# Lenslet documentation

Start with the [gallery quick start](../README.md). For a first review without a dataset, run the [example notebook](../examples/notebook_example.ipynb).

| Guide | What it covers |
| --- | --- |
| [Review images](review.md) | Inspect scores, navigate large galleries, resolve conflicting edits and export results. |
| [Command line](cli.md) | Serve folders or tables, prepare thumbnails, search by embedding and rank image sets. |
| [Python and Jupyter](../QUICKSTART_API.md) | Present ordered runs, launch a gallery from a notebook and prepare a writable review. |
| [Development](../DEVELOPMENT.md) | Set up a checkout, locate modules, use the gallery API and test a release. |
| [Performance study](performance/) | Compare four releases, inspect measurements and see which workloads improved. |
| [Design system](DESIGN_SYSTEM.md) | Keep media, labels and controls consistent through loading and navigation. |

## Active vs Historical

- Active working docs live directly under `docs/` (for example current execution plans and dev notes).
- Historical agent-era material lives under `docs/agents_archive/`.
- Move completed dated plans, reviews, audits, and stale architecture notes into `docs/agents_archive/`.
- Treat `docs/agents_archive/` as reference only, not current source-of-truth, unless a task explicitly asks for historical context.

## Ralph Workspaces

- Ralph run workspaces live under `docs/ralph/`.
- Default naming convention: `docs/ralph/<YYYYMMDD_slug>/`.
- See `docs/ralph/README.md` for workspace contents.
