# Worker modules (Phase 0 of #3422)

Measurements behind [`docs/worker-modules-plan.md`](../../docs/worker-modules-plan.md).
Neither script needs a build of Octane. Both use Playwright and Vite from
`benchmarks/news`.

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
- **`cpu`:** CSV parsing inline against the same call in the worker.
- **`startup`:** the first worker, another worker, and one more module imported
  into a running worker.
- **`memory`:** JavaScript memory per idle worker. Chromium only.
- **`abort`:** a 1 s call that never yields, aborted by message and by a shared
  flag.

```bash
node benchmarks/worker-modules/run.mjs                         # Chromium, Firefox, WebKit
node benchmarks/worker-modules/run.mjs --engines=chromium,webkit
node benchmarks/worker-modules/run.mjs --quick --json=results.json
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
