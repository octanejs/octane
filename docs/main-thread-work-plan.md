# Finding main-thread work that belongs in a worker: Phase 0 findings

Phase 0 of [#3479](https://github.com/octanejs/octane/issues/3479), which plans
to find handler, effect and render work that blocks the page and could run in a
[`module worker`](./module-worker.md) block. This phase asked two questions:

- **When does moving work free the page?** The `breakEven` suite in
  [`benchmarks/worker-modules`](../benchmarks/worker-modules) times each work
  shape inline and as a worker call.
- **Can a static check find that work?** `corpus.mjs` in the same directory
  prototypes the check and runs it over the repository's apps and bindings,
  and the candidates it reports are labelled by hand.

## Conclusions

1. **Object arrays almost never pay to move.** Sending object rows to a worker
   blocks the page for longer than a single pass or a sort over them takes
   inline, at every size measured. Only work that grows faster than its input
   wins: 500 ms inline becomes 5 ms of blocking at 10,000 rows.
2. **Strings and bytes pay as soon as the work takes a few milliseconds.**
   They cost almost nothing to send, and a moved `ArrayBuffer` costs nothing.
3. **A static hint can't reach the precision bar.** Of 57 handler, effect and
   `useMemo` bodies the prototype flagged, 3 were worth acting on (5%), against
   a proposed bar of 80%. The largest false-positive class, 33 bodies, loops
   over collections the UI keeps small (series, columns, wallets, key
   bindings), which only the run time can tell apart from large ones.
4. **The heaviest work in the corpus is invisible to the check as designed.**
   Markdown parsing and syntax highlighting run in render, through processor
   and highlighter objects passed as values, so no table of heavy packages
   matches them.

## Recommended changes to the plan

- **Phase 1, development timing, is the feature.** It also has to cover render,
  where the library work runs. The profiler already times component renders;
  the new timing adds handlers and effects, and the warning reads all three.
- **Phase 2's analysis explains a measured site instead of finding sites.** For
  a slow handler, effect or render, it says whether a worker would help: no
  for a single pass or sort over object arrays, yes for super-linear work,
  strings and bytes. Where a worker loses, it says what helps instead: an
  index for an accidental quadratic, or keeping the data in the worker (the
  module state of a block that is not `pooled`) so each call sends only a
  query.
- **Phase 3, the standalone Strong hint, is dropped.** Strong's hints are
  trusted because they match exact patterns, and this one would be wrong
  18 times in 19. A hint gated on a measurement is Phase 1's warning.
- **Phase 4, the "Move to module worker" action, is unchanged,** and is offered
  from the Phase 1 warning.

## When moving work frees the page

`node benchmarks/worker-modules/run.mjs --engines=chromium,webkit --suites=breakEven`
on an Apple M5 Max on AC power: Chromium 149 headless, WebKit (Safari 26.5)
from Playwright, five rounds after a warm-up, medians. Inline, the page is
blocked for the whole call. For a worker call, "blocked" is the longest page
task while it runs: sending the arguments, or receiving the result.

| Work (rows unless stated)                             | Chromium inline | Chromium blocked | WebKit inline | WebKit blocked |
| ----------------------------------------------------- | --------------: | ---------------: | ------------: | -------------: |
| 1 pass over 100,000 objects, a number out             |         0.22 ms |          22.8 ms |       0.20 ms |        44.2 ms |
| 1 pass over 100,000 objects, ⅔ of them out            |         1.39 ms |          22.7 ms |       1.14 ms |        46.2 ms |
| Sort 100,000 objects, keep 50                         |         13.4 ms |          22.3 ms |        8.7 ms |        45.9 ms |
| Sort 100,000 objects, all out                         |         14.2 ms |          30.9 ms |        8.5 ms |        45.5 ms |
| 1 pass over 6.3 M characters, a number out           |         2.14 ms |          0.51 ms |       2.66 ms |        0.24 ms |
| Parse 6.3 M characters of CSV, totals out             |         19.2 ms |          0.48 ms |       26.2 ms |        0.24 ms |
| Parse and sort 6.3 M characters of CSV, all rows out  |         46.2 ms |          15.6 ms |       31.9 ms |        11.8 ms |
| `includes` over 2,500 ids per row, 10,000 rows        |         1.89 ms |          2.02 ms |       5.76 ms |        4.86 ms |
| `filter` over all rows per row, 1,000 rows            |         5.26 ms |          0.22 ms |       2.02 ms |        0.50 ms |
| `filter` over all rows per row, 3,000 rows            |         46.7 ms |          0.58 ms |       18.4 ms |        1.50 ms |
| `filter` over all rows per row, 10,000 rows           |          501 ms |          5.09 ms |        200 ms |        5.06 ms |
| Histogram of 4 MB of pixels, copied                   |         3.24 ms |          0.29 ms |       2.78 ms |        0.20 ms |
| 3×3 blur of 4 MB of pixels, moved both ways           |         48.3 ms |          0.06 ms |       26.2 ms |        0.30 ms |

The full table, with 1,000- and 10,000-row sizes and smaller images, prints
from the same command.

- **What the page pays to send.** About 0.23 µs per object row in Chromium and
  0.45 µs in WebKit (rows of six fields, one of them a two-item array); at
  most 0.1 ms per million characters of string; 0.07 ms per MB of copied bytes; and
  nothing for moved bytes. Receiving a result of the same shape costs about the
  same.
- **The break-even for object arrays** is work of about 0.25 to 0.5 µs per row
  sent. A single pass spends 2 to 15 ns per row, and the engines' sort 90 to
  140 ns at 100,000 rows, so neither reaches it at any size. A pass over the
  other rows for each row passes it from about 1,000 rows.
- **The accidental quadratic is cheaper than it looks** when the inner scan is
  a native `includes` or `indexOf` over numbers: 25 million comparisons take
  2 to 6 ms. An index (`Set`) is the fix, not a worker.
- **A small result is the clear win,** as Phase 0 of #3422 found. The parse and
  sort row still blocks the page for 12 to 16 ms, receiving 100,000 rows.

## What a static check finds

`node benchmarks/worker-modules/corpus.mjs --labels=benchmarks/worker-modules/corpus-labels.json website examples <every framework binding in docs/packages.md>`
parses 10,027 modules: `website`, 22 example apps, and 118 bindings, Base UI
among them. Tests, upstream copies and build output are skipped.

It finds 986 loops, `JSON` calls and heavy-library calls in event handlers
(381), effects (319) and `useMemo` bodies (286), counting same-module helpers
they call:

| Shape                                   | Findings |
| --------------------------------------- | -------: |
| 1 pass                                  |      808 |
| Nested loop with a callback or loop inside |    97 |
| `JSON.parse` or `JSON.stringify`        |       37 |
| Nested loop with a native scan inside   |       28 |
| Sort                                    |       16 |
| A call into a heavy package             |        0 |

930 of them loop over objects and 1 does byte work. The other 55 are the 37
`JSON` calls and 18 loops that walk text (a `split` or `matchAll` result or a
pass over one, a regex `exec` loop, or a string's characters by index). The rule
the benchmark supports (a nested loop, or a loop over text or bytes, that
touches nothing page-only) leaves 74 candidates in 57 bodies. Each was read in
context and labelled ([`corpus-labels.json`](../benchmarks/worker-modules/corpus-labels.json),
whose line numbers are those at 204ca894e5):

| Label | Bodies | What it means |
| --- | ---: | --- |
| Worth acting on | 3 | The work beats the copy at sizes the code plausibly sees |
| Small | 33 | The collection is bounded by the UI or configuration |
| Linear | 12 | A recursive tree walk, a 2-D range that is one pass over its cells, an amortized inner `while`, or one pass over text into a result as large as its input |
| Page | 7 | Touches page, editor or GPU state, or values a structured clone can't copy, that the prototype missed |
| Index | 2 | Real n·m work over object arrays, where an index beats a worker, at sizes where it rarely matters |

The three worth acting on:

- **Recharts `Sankey`'s `computeData`** (`useMemo`): an iterative layout over
  plain nodes and links. Each node scans every link, so a `Map` of links by
  node is the first fix, and the layout can then move whole.
- **visx `layoutWordcloud`** (`useMemo`): a spiral search per word with a
  collision grid. It is pure once the page resolves the accessor functions in
  its config to numbers.
- **drei `useSpriteLoader`** (when a sprite sheet loads): a pixel scan per sprite frame
  through `getImageData`. One read of the whole sheet, moved to a worker,
  replaces it.

All three are in bindings. In the application code alone, `website` and the
examples, none of the 10 bodies flagged is worth acting on. Better analysis
could remove the "linear" and "page" classes, but not the "small" one, which
leaves the check right at best 3 times in 38 (8%).

What the check cannot see:

- **Render.** `@octanejs/markdown` calls `processSync` and `@octanejs/streamdown`
  calls `processor.runSync` in the component body, outside any `useMemo`.
- **Values.** The processor, highlighter and `astGenerator` that do the work
  arrive as objects or parameters, not as calls of an imported name.

## Limits

- One machine, headless Chromium and WebKit, one data shape per input type.
  Firefox was not measured.
- The corpus is mostly binding code; the 22 example apps are the only
  application code in it.
- One reviewer labelled the candidates, judging plausible sizes from the code
  and its callers.
