# Lenslet performance from 0.4 to 0.6.0

[Read the illustrated study (PDF)](lenslet-performance.pdf) or explore the [summary statistics](summary.csv) and [individual measurements (compressed CSV)](observations.csv.gz).

The biggest change in filtering came in 0.5.0. On a 250,000-row table, returning the first 48 images and four histograms took 19 ms at the median, down from 1.2 seconds in 0.4. The next large gain came after an edit. In 0.6.0 the server could reuse an ordering or a score when the edited field had no bearing on it.

## How long did reviewers wait?

Each cell shows the median in milliseconds. The first four rows time the server. The fifth measures the browser, and the last includes the wait for the server to confirm a durable save.

| Operation | 0.4 | 0.5.0 | 0.5.1 | 0.6.0 |
| --- | ---: | ---: | ---: | ---: |
| First query after opening a table | 1,487 | 152 | 138 | 119 |
| Filter, sort on one key and return four charts | 1,204 | 19.0 | 18.2 | 16.9 |
| Filter, sort on four keys and return charts and rating counts | Unavailable | 31.1 | 34.6 | 28.3 |
| Refresh the four-key results after a rating | Unavailable | 19.1 | 21.3 | 4.26 |
| Fill the visible grid after scrolling forward | 667 | 383 | 358 | 308 |
| Confirm a save on shared storage | 3,726 | 3,670 | 3,672 | 141 |

The four-key median rose in 0.5.1 even as its 95th percentile fell. The increase did not repeat when both 0.5 versions used the same dependencies. The report also covers slower jumps after scrolling, a case where a faster typical result hid a longer wait for some reviewers.

## What the measurements cover

- **Table queries** used 90 numeric inputs, ten variable-length text columns and four image fields. Each version ran 20 interval changes in four fresh processes. The single-key median includes the first query in each process. Query times exclude opening the table, network transfer and painting the results.
- **Image browsing** used 120 generated PNGs of about 20 MB each in Chromium at 1,366 × 768. Each release used its default layout. The number of visible images and the resolution of the viewer image changed between releases.
- **Saving** used four clients editing separate items in a 4,096-row gallery. Confirmation required a reply and a durable event covering the edit. Reopening each workspace verified every note, rating and tag set.

The study compares [0.4](https://github.com/trojblue/lenslet/commit/0f65b224eb50b3c1c7ce642eab36b1e2fd9e16dc), [0.5.0](https://github.com/trojblue/lenslet/tree/v0.5.0), [0.5.1](https://github.com/trojblue/lenslet/tree/v0.5.1) and [0.6.0](https://github.com/trojblue/lenslet/tree/v0.6.0) on one Linux host. The fixtures are synthetic. Use the timings to identify costs worth measuring on your own storage, network and data.

## Read the data

The CSVs cover the new four-release experiments. The PDF labels earlier release trials separately. In the summary, `n` counts observations and `processes` counts runs. The 95th percentile uses the nearest rank. With fewer than 20 samples it equals the largest observation. Actions in one process share caches.

The `single` and `multi` groups cover one-key and four-key ordering. The `score` and `rated` groups calculate a normalized score without and with rating counts. The `browser` and `direct` groups compare viewer behavior with a bandwidth cap and over localhost. Only the viewer portion of the browser route was throttled. The `local` and `shared` groups cover writes. The `control` group reruns four-key queries under matched dependencies.

Some rows summarize the same observations. For example, `single.first_query` and `single.remaining_queries` together make up `single.page_charts`. Keep their counts separate when aggregating the data.
