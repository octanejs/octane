# Worker modules (Phase 0 of #3422 and #3479)

Measurements behind [`docs/worker-modules-plan.md`](../../docs/worker-modules-plan.md)
and [`docs/main-thread-work-plan.md`](../../docs/main-thread-work-plan.md).
Neither browser script needs a build of Octane. Both use Playwright and Vite
from `benchmarks/news`.

## `run.mjs`: call cost, startup, abort

Plain ES modules in `page/`, served by a small Node server. Pages under `/iso/`
are cross-origin isolated (COOP + COEP), and pages under `/plain/` are not.

- `host.js` is the worker host the build would generate, and `client.js` is the
  page-side stub.
- `work.js` holds the functions a `module worker` block would export.

Suites:

- **`calls`:** each payload shape as sequential calls. Reports the round trip,
  the page's time in `postMessage` plus reading `event.data`, the longest page
  task during the calls, and one `structuredClone` of the same data on the page.
- **`startup`:** the first worker, another worker, and one more module imported
  into a running worker.
- **`memory`:** JavaScript memory per idle worker. Chromium only.
- **`abort`:** a 1 s call that never yields, aborted by message and by a shared
  flag.
- **`breakEven`:** each work shape in `shapes.js` (one pass, sort, a pass per
  row, a per-pixel filter) over objects, strings and bytes, with small and
  large results, inline against a worker call. It reports how long the page
  is blocked each way. Its CSV rows reproduce the CPU table in
  `docs/worker-modules-plan.md`.

```bash
node benchmarks/worker-modules/run.mjs                         # Chromium, Firefox, WebKit
node benchmarks/worker-modules/run.mjs --engines=chromium,webkit
node benchmarks/worker-modules/run.mjs --quick --json=results.json
node benchmarks/worker-modules/run.mjs --engines=chromium,webkit --suites=breakEven
```

## `bundle.mjs`: how worker code builds

It builds `bundle/` four ways with Vite and runs each in Chromium and WebKit:

- in the page's own build, with and without the data worker's preload
  exemption;
- as a separate worker build with a registry;
- as one worker per file through Vite's worker bundling.

It reports which chunks the worker loads, whether any of them reach for
`document`, and whether the worker call succeeds.

```bash
node benchmarks/worker-modules/bundle.mjs [--engines=chromium,webkit]
```

## `corpus.mjs`: what a static check would flag

A prototype of #3479's check, not the check itself. It parses modules with
Octane's parser and finds the loops, `JSON` calls and heavy-library calls that
event handlers, effects and `useMemo` bodies run, including in same-module
helpers they call. It classifies each by the shapes `breakEven` measures, and
records whether the loop touches anything that exists only on the page.

It prints the candidates the benchmark supports moving, each with a snippet.
`--all` prints every finding. `--labels` scores the candidates against the hand
labels in `corpus-labels.json`, which were made at the commit it names, so line
numbers drift as the corpus changes.

```bash
node benchmarks/worker-modules/corpus.mjs website examples packages/base-ui
node benchmarks/worker-modules/corpus.mjs --labels=benchmarks/worker-modules/corpus-labels.json --json=out.json website examples packages/base-ui
```
