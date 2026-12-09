# `module worker`: Phase 0 findings and design

Status: draft for review, 2026-12-08. Phase 0 of #3422. The measurements come
from [`benchmarks/worker-modules`](../benchmarks/worker-modules/README.md).

A `module worker { … }` block in a `.tsrx` file runs in a web worker. The page
imports its exports with `import { f } from 'worker'` and calls them as async
functions. #3422 has the proposal and the phases. Phase 0 had three open
questions, and this document answers them with measurements:

1. **Cost.** What does a worker call cost, compared with running the same code
   on the page?
2. **Threads.** One worker for the whole page, or one per file?
3. **Bundling.** Can worker code be built as part of the page's build, or does it
   need a build of its own?

## Recommendations

- **Transport.** Use `postMessage` with structured clone, plus transferable
  buffers. Use SharedArrayBuffer only for the abort flag, and only when the
  page is `crossOriginIsolated`.
- **Threads.** One host worker per page, started on a page's first worker call.
  It imports each file's worker chunk by URL the first time a function in that
  file is called.
- **Bundling (Vite).** Build worker code in the page's own build, as chunks it
  emits, the way the data worker is built today. Every chunk the worker can
  reach, through static or dynamic imports, must get no `modulepreload`
  dependencies. Fallback: one worker per file, built by Vite's own worker
  bundling.
- **Guidance for users.** Worker calls suit work that takes more than a few
  milliseconds and returns a small result. The page still pays to receive a
  large result, about half the cost of a `structuredClone` of it.

## Method

Chromium 149 (new headless) and WebKit 26.5, both from Playwright 1.61, ran on
an Apple M5 Max. The pages were served cross-origin isolated, which gives
5 µs (Chromium) and 20 µs (WebKit) timers. Without isolation, the timers are
100 µs and 1 ms. Each call time is a round's total divided by its calls, and
the table shows the median of 7 rounds.

**Longest page task** is the widest gap between ticks of a `MessageChannel`
loop on the page during the calls. That gap is the longest time the page could
not respond. It includes deserializing replies, which WebKit does before the
`message` handler runs, so timing `event.data` would miss that cost. It is the
worst case of the batch, so it can include a GC pause.

Firefox is not measured: Playwright's Firefox cannot launch inside the agent
sandbox that ran this. To fill that gap, run
`node benchmarks/worker-modules/run.mjs --engines=firefox`.

## What a call costs

The rows are book-shaped objects: an id, a title, an author, a price, two tags
and a flag.

| Call                                | Chromium round trip | Chromium longest page task | WebKit round trip | WebKit longest page task |
| ----------------------------------- | ------------------: | -------------------------: | ----------------: | -----------------------: |
| Empty                               |            0.011 ms |                   0.045 ms |          0.026 ms |                   0.1 ms |
| Empty, 1,000 in flight (per call)   |            0.003 ms |                          — |          0.002 ms |                        — |
| 1,000 rows in, a number out         |             0.39 ms |                    0.19 ms |           0.54 ms |                   1.3 ms |
| 10,000 rows in, a number out        |             3.56 ms |                    1.79 ms |           5.40 ms |                  3.76 ms |
| 10,000 rows out                     |             3.84 ms |                    1.79 ms |           6.22 ms |                  2.08 ms |
| 10,000 rows in and back out         |             7.79 ms |                    5.25 ms |          11.21 ms |                  5.38 ms |
| 8 MB `ArrayBuffer`, copied          |             1.57 ms |                    1.07 ms |           0.89 ms |                  0.42 ms |
| 8 MB `ArrayBuffer`, transferred both ways |       0.07 ms |                    0.04 ms |           0.06 ms |                  0.12 ms |

- **The fixed cost is small:** 10 to 30 µs a call, and 2 to 3 µs once calls
  overlap. One message each way needs no batching.
- **Data size sets the cost.** In Chromium the page spends 1.7 ms sending
  10,000 rows (the time inside `postMessage`), against 3.6 ms for a full
  `structuredClone` of them on the page. That is about half, because the worker
  deserializes them. Receiving is the same in reverse.
- **Transferring buffers makes them nearly free.** `transfer()` is therefore
  worth having in the first version.

## CPU-bound work: on the page or in the worker

The workload is a CSV string with one line per row. `summarize` parses it and
returns totals per author, so its result is small. `sortRows` parses and sorts
it, so its result is as large as its input.

| Work                     | Chromium inline (page blocked) | Chromium worker total | Chromium longest page task | WebKit inline | WebKit worker total | WebKit longest page task |
| ------------------------ | -----------------------------: | --------------------: | -------------------------: | ------------: | ------------------: | -----------------------: |
| `summarize` 10,000 rows  |                        1.55 ms |               1.74 ms |                    0.04 ms |       1.82 ms |             1.96 ms |                  0.08 ms |
| `summarize` 100,000 rows |                        17.2 ms |               18.4 ms |                    0.47 ms |       28.3 ms |             23.9 ms |                  0.24 ms |
| `sortRows` 10,000 rows   |                        3.22 ms |               5.55 ms |                    1.18 ms |       2.28 ms |             6.36 ms |                  1.10 ms |
| `sortRows` 100,000 rows  |                        37.4 ms |               73.2 ms |                    15.2 ms |       31.3 ms |             83.8 ms |                  11.5 ms |

- **A small result is the clear win.** The page is blocked for under 0.5 ms
  instead of 17 to 28 ms, and the call takes about as long as running inline.
- **A large result costs twice the latency.** The page still spends 35 to 40%
  of the inline time receiving it. The guide should say: return what the page
  will render, not intermediate data, and transfer typed arrays.

## Starting workers

| Step                                                | Chromium | WebKit |
| --------------------------------------------------- | -------: | -----: |
| First worker ready (host and two modules)           |  4.4 ms  | 4.8 ms |
| Another worker ready (one empty module)             |  1.5 ms  | 1.3 ms |
| One more empty module imported into a running worker |  0.4 ms  | 0.6 ms |
| JavaScript memory per idle worker                    | ~285 KB  |    —   |

These were served from localhost, so they leave out network time. In
production, fetching a file's worker chunk takes the same time whether a new
worker loads it or the running host imports it. The memory figure comes from
`performance.measureUserAgentSpecificMemory()`, which counts JavaScript heaps
only, not thread stacks or engine overhead.

Neither number decides one worker against one per file. What decides it:

- **One host:** code shared by several files' worker blocks loads and runs
  once, one place owns the worker's lifecycle, and module state in a block
  exists once per page whichever page module calls it.
- **One per file:** functions from different files run in parallel.

That parallelism is better offered later as an opt-in pool for stateless
functions. Until then, calls queue on one thread, including calls that
parallel `use()` starts together.

## Aborting a call that never yields

A 1 s loop that never yields was aborted 50 ms in.

| Abort by                                                         | Chromium                      | WebKit                        |
| ---------------------------------------------------------------- | ----------------------------- | ----------------------------- |
| Message                                                          | 949 ms: the loop never saw it | 949 ms: the loop never saw it |
| Shared `Int32Array` flag polled by the loop                      | 0.08 ms                       | 0.12 ms                       |
| Loop speed when polling every 10,000 iterations, against no flag | 1.00×                         | 1.00×                         |
| Loop speed when polling every 100 iterations, against no flag    | 0.98×                         | 1.00×                         |

`SharedArrayBuffer` exists only in a cross-origin isolated page in both
engines, and both have `Atomics.waitAsync`. An abort message reaches the worker
only when the running call awaits something. The page's promise can still
reject at once, but the worker keeps using a core until the call returns.

Proposed `WorkerCallContext`:

- **`signal`:** a real `AbortSignal` that the abort message aborts, for code
  that awaits or calls `fetch`.
- **`aborted`:** a getter that a loop can poll. When the page is cross-origin
  isolated it reads the call's shared flag with `Atomics.load`. Otherwise it
  returns `signal.aborted`, which changes only between awaits. The guide
  documents the COOP/COEP headers that enable the flag.

## Bundling

The fixture is a page and a worker block that share `shared.ts`. The block
dynamically imports `lazy.ts`, which the page also imports dynamically. It was
built four ways with Vite 8.1.5 and run in Chromium and WebKit.

| Build                                                    | Runs in both engines | Copies of the shared module | What it needs                                                                                     |
| -------------------------------------------------------- | -------------------- | --------------------------: | ------------------------------------------------------------------------------------------------- |
| Same build, emitted chunks                               | No: `document is not defined` | 1 | Vite wraps the block's `import()` in its preload helper, which inserts `<link>` elements.           |
| Same build, no preloads for the worker's chunks          | Yes                  | 1 | The data worker's fix in `compiler/vite.js`, extended to follow dynamic imports. Emit each file's chunk with `preserveSignature: 'strict'`, because an app build drops entry exports. |
| Separate build with a generated registry of every file   | Yes                  | 1 (identical chunks happened to share a hash) | The registry has to be complete when Vite builds the worker. Vite does that while transforming the worker's first importer, before the rest of the page is known. |
| One worker per file, through Vite's worker bundling      | Yes                  | 2 | The plugin must also be in `worker.plugins`, since Vite runs only those on worker bundles. The generated entry needs a path of its own, because Vite drops a worker URL's query. One thread per file. |

**Recommendation for Vite: the same build.**

- **It reuses an existing mechanism.** The data worker is already an emitted
  chunk with the preload exemption.
- **Shared code downloads once.**
- **No registry is needed.** Each file's chunk is emitted when its `.tsrx` is
  transformed, and its stub passes the chunk's URL to the host.

Two costs:

- **Shared chunks lose preload hints.** A chunk loaded by both the page and the
  worker loses, on the page, the preload hints for its own dynamic imports.
- **The walk has to change.** The data worker's walk follows static imports
  only. Worker modules must follow dynamic imports too, or the worker crashes
  as in the first row.

**Not covered here:**
- CSS imported from worker code (proposed: a compile error).
- Dev mode (proposed: serve the host from plugin middleware, as the data worker
  is served).
- Rspack, whose chunk loading at runtime differs by target. Phase 4 has to show
  that a worker entry can import per-file chunks by URL there, or fall back to
  one worker per file.

## Settled from #3422

The rest of #3422's proposal stands:

- **Calls:** `(...args) => Promise<Awaited<R>>`, with synchronous exports
  allowed.
- **Values:** structured clone.
- **Transfer:** a `transfer()` marker.
- **Isolation:** the `module server` capture rule, with no renderer imports.
- **Server rendering:** calls run in the same process. `use()` seeds a
  result for hydration as devalue text, so a structured clone survives.
- **Cross-file imports:** a query other than Vite's `?worker`.

Phase 0 adds one rule: a file's worker chunk is a different module id from its
cross-file import, which gives the page stubs.

## Open questions

1. **A worker stuck in a loop.** When a call is aborted and has not returned
   after a timeout, should the host terminate and restart the worker? That
   loses every worker block's state on the page.
2. **Rspack's chunk loading.** See Bundling above.
3. **Firefox numbers.** Not measured; see Method.

## Next

Phase 1 is upstream. `@tsrx/core`'s `platform.serverModule` takes one
`{ blockName, importSpecifier }`. It needs to take a list, so `module server`
and `module worker` can both lower for types in one file.
