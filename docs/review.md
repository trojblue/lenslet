# Review a dataset

Start with [a folder or Parquet table](../README.md). For command options and remote sources, see the [command line guide](cli.md).

1. **Order the review.** Put each run in its own folder. The tree lists `Run 2` before `Run 10`. Choose **Filename** in ascending order to see `step_2.png` before `step_10.png`. For a curated table, choose **Table order** to follow the input rows.
2. **Inspect a photo.** Double-click it or select it and press Enter. Left and Right follow the order you opened, including across pages. Press Esc to return to the grid. On a touch screen, tap once to select and again to open.
3. **Compare images.** Ctrl-click a second photo (Cmd-click on Mac) or use **Select**, then press `C` or choose **Compare**. Drag the divider. Click the zoom readout to fit both images and center the divider.
4. **Record decisions.** In a writable workspace, use keys `1`–`5` to rate the selection and `0` to clear ratings. Use the Inspector for notes and tags. Click a value in **Basics** to copy it.
5. **Review the results.** Sort by **Star rating** to see five-star images first. Reverse the order to start with one star. Ties follow filename order. Unrated images stay at the end.

Use the slider beside **Grid** and **Justified rows** to set a target thumbnail size. Lenslet fits whole images across each row, so small adjustments can leave the layout unchanged. In a small window, open the toolbar menu for controls that no longer fit.

Reload the gallery in the same tab to resume at the visible row with the selection cleared. Back and Forward remember where you stopped in each search or sort. A colleague opening the gallery link starts at the first result. Share an image link to point them to a particular example.

Filenames and dimensions are centered below each image by default. In **Settings**, turn on **Single-line captions** for a shorter, left-aligned row.

Hover over a photo to reveal the magnifier in its lower right corner. Rest the pointer on the magnifier for a preview or click it to open the viewer. On a touchscreen, tap a photo to reveal its magnifier. To hide it, turn off **Show magnifier** in **Settings**.

## Browse large images

The magnifier and single-image viewer use compressed previews by default. Each preview is a still image up to 2,048 pixels on its longest side. For large originals in smaller windows, Lenslet can use a 1,280-pixel copy. Zooming to **1:1** shows the pixels of that copy. To inspect original pixels or play animated PNG and WebP files, turn off **Settings → Use compressed previews**. Your browser remembers the choice.

Lenslet reads the source on the server to prepare a preview. The first view can take longer than repeat visits. If a preview fails, the viewer lets you retry a temporary failure without silently transferring the original. Choose **Image actions → Download original** in the viewer to get the original file. Compare and ranking still use original images.

Click the result count or press **G** to go to a position in the current order. Positions start at 1. For example, in a result of 50,790 images, enter `50000` to jump near the end. In **Select** mode or with several images selected, the jump keeps your picks. If selection controls hide the count, open a photo’s menu and choose **Go to position**.

In the viewer, use **←** and **→** to follow the current order. Hold an arrow to move quickly. If images load more slowly than you move, release the key to load the destination. Press **G** or click the position beside the arrows to jump directly to a photo, even on another page. On narrow screens the position sits beside the filename.

If you rate a photo out of your filter, you can still step back to it until you leave the viewer. **Previous order** means the grid has changed while you were reviewing. The arrows and position still follow the sequence you opened. If a jump falls outside the part Lenslet has loaded, return to the grid for the new order.

**Copy image link in grid order** opens the same photo in the updated results. For a photo marked **Outside results**, use **Copy image link in full folder** to share it with its neighbors.

Small tiles automatically request lighter thumbnails when the display and crop allow it. Increasing the size can sharpen them in place. The server reuses larger thumbnails it already has. The compressed preview setting controls the viewer and magnifier separately.

When reviewing in sequence, try **Settings → Preload local thumbnails**. During a pause, Lenslet prepares up to 12 more thumbnails in your direction of travel, one at a time. This is off by default. Each batch can read up to 256 MiB of local files on the server, even if you later skip those images. It skips HTTP, S3 and files of unknown size.

If you revisit many photos, give the server more disk space for thumbnails. For example, `lenslet review.parquet --thumb-cache-mib 8192` allows up to 8 GiB in the workspace. Use the same setting when you reopen it. To [prepare thumbnails](../DEVELOPMENT.md#preparing-thumbnails) before sharing the gallery, run the same command with `--prepare-thumbnails 500` first.

## Prepare a review table

A table can point to local files, HTTP URLs and S3 objects. For example, put the file paths in `image_path`, the names you want to show in `display_path` and the scores in numeric columns.

```bash
lenslet review.parquet --source-column image_path --path-column display_path --base-dir .
```

Use `--source-column` for the file or URL and `--path-column` for a unique display path like `Run 2/step_10.png`. Keep those paths stable across revisions. Lenslet uses them to match annotations to images. **Table order** preserves the relative order of the rows available in the current image column.

Lenslet adds suffixes such as `-2` to repeated paths. A row with a missing image can reserve a name, so switching columns can leave gaps in the numbering. If an older review used duplicate paths, check its annotations against the images before continuing. A path alone cannot identify which duplicate a reviewer meant.

For exact identifiers, open **Other table fields** in the Inspector. If a numeric field contains an integer outside ±9,007,199,254,740,991 or a decimal that would change when converted to a browser number, Lenslet keeps it as text and excludes that field from numeric sorts and charts.

## Inspect scores

Choose **Multiple fields…** in the sort menu when you want one measurement to break ties in another. For example, sort by star rating from high to low, then by error from low to high. Choose **Apply sort**. You can use up to four fields, including an applied score. Each field puts missing values last in either direction. The next field breaks exact ties, including two missing values.

The count covers the entire filtered result. Changing the sort alone keeps the same images. Choose **Table order** to return to the original row sequence. Your ratings, notes, tags, filters and applied formula stay in place. If a shared link refers to a missing sort field, use **Reset sort** to continue.

Sort by a metric to see its value beside each filename or below it, where space allows. A dash means the image has no score. The ≈ symbol marks a rounded value.

Use the narrow chart on the right edge of the gallery to jump to a score anywhere in the filtered results. Drag to preview a value and release to see the nearest image. With the chart focused, use the arrow keys to preview, Enter to jump and Esc to cancel. If you have several images selected, a jump keeps your picks. Press Space to add the focused image.

Open **Metrics** to choose a field. Drag across its histogram or enter a minimum, a maximum or both. Each chart counts images with a value for that field across the full result, so its count can differ from the gallery total. Select an image to see its score. Lenslet normally displays up to eight decimal places. Very small scores and narrow intervals retain enough detail to distinguish them. Copy a score or focus an applied bound to get its exact value.

To find gaps in a measurement, choose **Only missing** beside its histogram. This replaces the range for that field and keeps the other filters. A measured zero counts as a value. Choose **Show all** to clear the field’s filter.

Under **Attributes**, text filters apply when you pause typing, press Enter or leave the field. Press Esc while typing to cancel an edit.

Use **Derived** to combine fields. Set a weight and a missing-value rule for each term. Check the preview and choose **Sort by score**. If the name matches a source column, Lenslet adds “Derived” to the score label so you can tell the two apart.

While editing a formula, check how many loaded images the preview covers. **Apply** updates the formula and keeps the current sort. Each input chart shows the population used to normalize that term. It reflects the search and filters on source fields, before any cutoff on the calculated score. The applied score chart covers the full matching result after that cutoff, even after you switch to another sort. Missing measurements can leave some images without a score.

In the viewer, **Apply** lets you check a revised score and keep stepping through the same sequence. **Sort by score** keeps the photo open and switches the arrows to its place in the new order. If the new score puts the photo outside your filter, the arrows stop. Use **Back** to see the updated grid.

To stop sorting by score, choose another field or **Table order** in the sort menu. This keeps your formula, filters and annotations. On small screens, **Sort by score** closes the editor so you can start inspecting images. You can reopen **Derived** where you left it.

## Save annotations together

Give everyone a link to the same editable server. Lenslet allows one writer per workspace. Reviewers can work at the same time. Ratings, notes and tags stay with each image when you change the order or clear a filter.

In a folder review, annotations follow the file path. If a file disappears during a refresh, its annotations return with it. Use a new path for a replacement image that needs a separate review.

If two reviewers change the same field, check the values in the Inspector and choose **Keep mine** or **Keep theirs**.

Before closing the tab or stopping the server, open **Sync status** and wait for **Saved**. If it reports a storage problem, keep the tab and server open. Lenslet retries pending writes as storage recovers. If the Inspector offers **Retry save**, use it and check **Sync status** again.

If you reload with unsaved edits, the same tab can offer to recover them. Review the image and choose **Save changes** or **Save rating**. For a repeated edit, check the image count and expand the list to see which files the decision affects. Choose **Full text** to inspect a long note. Recovery depends on browser storage and a normal page exit. Closing the tab, a crash or a very large batch can lose edits that have yet to save.

## Export a review

| What you need | Where to find it |
| --- | --- |
| All annotations in a folder | Choose **Export folder metadata** in the folder menu. The file follows the chosen order and includes subfolders and images hidden by filters. |
| Annotations for a subset | Select the images and choose **Export selection metadata** in the image menu. Check the selected count first. |
| Original files | Choose **Download original** for one image or **Download ZIP** for multiple images. The ZIP keeps the gallery folder structure and the original file contents, including embedded metadata. |
| A labeled comparison | In the Inspector, enter one line per image under **Export labels**. Use **Export PNG** for up to 12 images or **Export GIF** for up to 24. |

Selection exports follow the order you picked the images. Turn off **Compare in selection order** in **Settings** to use gallery order. **Metadata differences** compares the first six images. Ratings, notes and tags apply to the whole selection.

CSV and JSON include `path`, `folder`, `name`, `star`, `type`, `size`, `width`, `height`, `tags` and `notes`. Source URLs and extra table columns stay out of the export. Join on the gallery path to recover your measurements from the original table. A dimension that Lenslet has yet to measure is blank in CSV and `null` in JSON. For a table with missing sizes, start Lenslet with `--probe-dimensions` to measure them up front.

One ZIP can hold up to 65,535 distinct images and must be under 2 GiB. Each remote image must fit the 512 MiB download limit. The server prepares the whole archive before sending it. If a file is unavailable, retry or remove that image from the selection. Use smaller batches when browser memory is limited.

## Work from the keyboard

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

## Share a review

**Choose the scope first.** A folder or image link points into the dataset the server is currently serving. Reviewers can still open its other folders. To share only one run, start Lenslet with that run as the root. Give each active review a separate address or port.

- **Local network.** `lenslet ./runs --host 0.0.0.0 --port 7070` listens on all IPv4 interfaces. Open the server’s network address in your browser before copying a link. A link to `127.0.0.1` points to the recipient’s own machine.
- **Public URL.** `lenslet ./runs --share` uses `cloudflared` to print a public, read-only link. Keep the server running.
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

Saved views describe all matching results in gallery order. To keep just your picks in their chosen sequence, [export the selection](#export-a-review) or [start a separate review from a ZIP](../QUICKSTART_API.md#review-only-your-picks).

The viewer shows the folder with the filename so you can tell identical names in different runs apart. Click a shortened label to see the full path. Open **Sync status** and click an image under **Recent edits** to copy its path in the gallery.

Edits from other reviewers appear while you work. [Resolve conflicts and check that your changes are saved](#save-annotations-together) before closing the tab.

On tables with a choice of image columns, changing the column affects everyone. If a link refers to a different column, Lenslet warns the recipient and opens the folder without applying the old view.
