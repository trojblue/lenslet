# Lenslet

Lenslet turns an image folder or Parquet table into a browser gallery. Filter by model scores, annotate images and share an ordered review. Your edits stay separate from the original images.

Lenslet runs on Python 3.11–3.13. Replace `./runs` with your image folder.

```bash
python -m pip install lenslet
lenslet ./runs
```

Open the address printed in the terminal, usually `http://127.0.0.1:7070`.

![A Lenslet gallery sorted by confidence, with a histogram on the left and the selected photo’s rating, notes and scores on the right](https://raw.githubusercontent.com/trojblue/lenslet/main/docs/images/lenslet-review.jpg)

[Unsplash photos](https://unsplash.com/license) with sample scores and annotations.

## Review a dataset

| Task | How |
| --- | --- |
| Inspect | Double-click a thumbnail. Use `←` and `→` to follow the current order, `G` to jump to a position and `Esc` to return. |
| Filter | In **Metrics**, drag across a histogram or enter bounds. Counts include matches beyond the visible page. |
| Sort | Order by up to four fields or combine scores in **Derived**. Choose **Table order** to restore the row sequence and keep your edits. |
| Annotate | Select images and press `1`–`5` to rate them. Add notes and tags in the Inspector. Export annotations as CSV or JSON. |
| Compare | Select two images and press `C` to compare them. For larger sets, [rank images with ties](https://github.com/trojblue/lenslet/blob/main/docs/cli.md#rank-image-sets). |

The viewer opens a compressed preview by default. For original pixels or animation, turn off **Settings → Use compressed previews**. **Download original** always retrieves the source file.

## Open a Parquet table

Suppose `review.parquet` describes two images in `./runs`.

| file | path | score |
| --- | --- | ---: |
| b.png | Run 2/Ref.png | 0.95 |
| a.png | Run 2/Test.png | 0.81 |

```bash
lenslet review.parquet \
  --source-column file \
  --path-column path \
  --base-dir runs
```

Lenslet reads `runs/b.png` and displays it as **Run 2/Ref.png**. Sort by **score** in ascending order to review the lowest scores first. Keep each display path unique and stable so annotations stay with the right image.

You can also [open ordered runs from Python or Jupyter](https://github.com/trojblue/lenslet/blob/main/QUICKSTART_API.md) or [try the example notebook](https://github.com/trojblue/lenslet/blob/main/examples/notebook_example.ipynb). The notebook creates its own sample images.

## Share a review

Start Lenslet with only the files you intend to share. A link to a filtered view still lets recipients browse the rest of the served dataset.

- On a trusted network, run `lenslet ./runs --host 0.0.0.0` and open the server’s network address. With `cloudflared` installed, create a public read-only URL with `lenslet ./runs --share`.
- Choose **Copy view link** in the folder menu to share your filters and sort order.
- To collect annotations, run one server with `--allow-remote-writes`. **Anyone who can reach it can edit the workspace.** Wait for **Saved** in **Sync status** before stopping the server.

## Guides

- [Reviewing images](https://github.com/trojblue/lenslet/blob/main/docs/review.md) covers shortcuts, large galleries, score formulas, conflicts and exports.
- [Command line](https://github.com/trojblue/lenslet/blob/main/docs/cli.md) covers local files, S3, HTTP, Hugging Face, similarity search and ranking.
- [Development](https://github.com/trojblue/lenslet/blob/main/DEVELOPMENT.md) covers installation from source, the gallery API, tests and releases.
- [Performance study](https://github.com/trojblue/lenslet/tree/main/docs/performance) compares filtering, image loading and saving edits across Lenslet 0.4 through 0.6.0.

Lenslet is available under the MIT License.
