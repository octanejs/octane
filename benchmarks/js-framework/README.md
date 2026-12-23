# js-framework-benchmark — octane

DOM-based benchmark that mirrors the canonical
[js-framework-benchmark](https://github.com/krausest/js-framework-benchmark)
suite, plus a **keyed-reorder matrix** extension (`run-reorder.mjs`) that
sweeps list permutations the canonical suite never touches. Drives the shared
button + table fixture against `octane` and times each operation via
Playwright.

The [benchmark runner](../bench.mjs) builds and starts the fixtures for both
suites. The Playwright harnesses can also drive servers you start yourself.

## Layout

```
benchmarks/js-framework/
├── octane-tsrx/    # Vite app, dev server on :5176 — octane authored in .tsrx
├── octane-jsx/     # Vite app, dev server on :5177 — same app authored in React-style .tsx
├── react/          # Vite app, dev server on :5175 — canonical keyed react-hooks
├── ripple/         # Vite app, dev server on :5178 — keyed ripple (ported to current syntax)
├── solid/          # Vite app, dev server on :5179 — Solid 2.0 (keyed <For>, production build)
├── vue-vapor/      # Vite app, dev server on :5180 — Vue 3.6 Vapor (<script setup vapor> SFC)
├── preact/         # Vite app, dev server on :5260 — native Preact hooks
├── svelte/         # Vite app, dev server on :5271 — Svelte 5 runes + keyed #each
├── inferno/        # Vite app, dev server on :5320 — native Inferno
├── run.mjs             # Playwright harness — the canonical krausest ops
├── run-reorder.mjs     # Playwright harness — the keyed-reorder matrix (see below)
├── package.json        # umbrella; depends on playwright
├── results/            # output / scratch
└── README.md           # this file
```

Both harnesses compare octane-tsrx / octane-jsx / react / preact / ripple /
solid / svelte / vue-vapor / inferno, with octane-tsrx as the ratio baseline.

The octane app is authored **twice** over the same octane core — once in `.tsrx`
(directive syntax) and once in React-style `.tsx` (JSX). Both emit the same DOM
and expose the same button + table contract:

- **`octane-tsrx`** — `@for (const row of items; key row.id)` compiles to octane's
  keyed `forBlock` fast path: a compiled per-item body, targeted per-row updates,
  host node identity preserved across re-renders.
- **`octane-jsx`** — `items.map((row) => <tr key={row.id}>…)` now lowers to the
  **same** `forBlock` fast path (the compiler recognizes a keyed JSX `.map` and
  compiles it like `@for`), so the jsx/tsrx ratio is ~1.0 — the React-JSX
  backwards-compat path carries no list-reconciliation penalty here.
- Both Octane fixtures expose `window.__benchFlush` through public `flushSync`.
  The harness calls it inside each timed click so a scheduled Octane commit is
  included in the duration.
- **`react`** — the canonical [keyed react-hooks][rh] implementation, the
  reference VDOM baseline. `dispatch` is wrapped in `flushSync` so React commits
  inside the discrete click (the harness times only the synchronous click; React
  18 otherwise schedules the commit afterward — see the note in its `main.jsx`).
- **`ripple`** — the [keyed ripple][rp] implementation, ported to current ripple
  syntax (`function … @{}`, `@for (…; key)`, `{expr}`). A fine-grained foil: each
  row's `label` is a `Tracked<string>`, so `update` mutates labels in place. Its
  handlers are wrapped in `flushSync` for the same sync-commit reason as react.
- **`solid`** — Solid 2.0 (keyed `<For>` over a `createSignal` row array); each
  handler calls `flush()` after the signal set for the same sync-commit reason.
- **`vue-vapor`** — the official [keyed vue-vapor][vv] implementation (Vue 3.6
  Vapor mode: a `<script setup vapor>` SFC, no VDOM), copied verbatim and
  extended with the reorder matrix. Its authoring model is fine-grained like
  ripple's: rows are a `shallowRef` array mutated in place + `triggerRef` for
  add/remove/swap, and each row's `label` is its own `shallowRef`, so `update`
  mutates labels per-cell with no array diff. Two suite-local adaptations:
  (1) Vue flushes on a microtask with **no public sync flush**, so the fixture
  exposes `window.__benchFlush = () => nextTick()` and both harnesses extend
  the timed click window until it resolves (the scheduling hop is Vue's own
  commit cost); (2) the official entry pins `vue@3.6.0-alpha.2` (when vapor
  still shipped in the main entry) — we track the current 3.6 beta, where the
  default bundler entry has no vapor runtime, so `vue` is aliased to a small
  shim over `@vue/runtime-vapor` + `@vue/runtime-dom`
  (see `vue-vapor/src/vue-shim.js`).

[rh]: https://github.com/krausest/js-framework-benchmark/tree/master/frameworks/keyed/react-hooks
[rp]: https://github.com/krausest/js-framework-benchmark/tree/master/frameworks/keyed/ripple
[vv]: https://github.com/krausest/js-framework-benchmark/tree/master/frameworks/keyed/vue-vapor

### Preact and Svelte 5 references

- **`preact`** (`:5260`) is a native Preact hooks implementation using keyed
  JSX rows. The harness awaits Preact's queued microtask commit inside each timed
  click; it is not a React-alias build.
- **`svelte`** (`:5271`) is a runes-mode Svelte 5 implementation using a raw
  row array, keyed `#each`, modern event attributes, and public `flushSync`.

## Quick start

```bash
# 1. From the repo root, install + sync workspaces:
pnpm install

# 2. Production-build, preview, and drive all nine targets:
node benchmarks/bench.mjs --quick js-framework js-framework-reorder
node benchmarks/bench.mjs js-framework js-framework-reorder
```

To drive just one dialect, pass a `TARGETS` env (see `run.mjs`). Both harnesses
accept an iterations argv (`node run.mjs 3` for a quick smoke pass) and write a
machine-readable copy of the results when `BENCH_JSON=<path>` is set
(milliseconds; one `ops` map per target; a failed gate still writes the file
with a top-level `"failed"` field).

For the older **1,000-row clear** comparison, use `CLEAR_1K=1` with `run.mjs`.
It defaults to 5 warmups and 15 measured samples. Set `CPU_THROTTLE=4` to apply
Chromium's 4× CPU throttle to every target:

```bash
CLEAR_1K=1 CPU_THROTTLE=4 TARGETS='[{"name":"octane-tsrx","url":"http://localhost:5176/","ready":"#run"}]' node benchmarks/js-framework/run.mjs
```

This diagnostic reports `clear_1k` under the separate `js-framework-clear-1k`
suite name. The canonical `clear` operation still starts from 10,000 rows.

This local in-page click timer excludes paint and browser automation latency;
its numbers should not be compared directly with the official benchmark's
Chrome timeline measurements.

Output is a table of median + min millis per operation: `run`, `replace`,
`add`, `update`, `select`, `swap`, `remove`, `runlots`, `select_lots`, `clear`.
Local `select`, `swap`, and `select_lots` samples use the paired PR harness's
bounded calibration to target about 20 ms per batch, followed by untimed
per-operation warmup. Durations are divided by the number of committed clicks.
This moves these short operations away from Chromium's 0.1 ms clock quantum.
Selection alternates rows; swaps use an odd count so a no-op cannot pass the
identity gate. Every click retains its adapter's synchronous or awaited commit.
JSON includes `repeat` and `sampleMs` to expose the batch size and median duration.

Only these reversible operations are batched locally. Repeating `remove` shrinks
the table, and repeating `update` grows labels, so their work would depend on the
target's calibrated batch size. They and the other operations retain single-click
samples. The paired PR harness still shares its counts across base/head, keeping
its existing protocol. Re-record local selection/swap timing baselines after this
change; warm batch averages are a different measurement from isolated clicks.

The harness uses `page.evaluate(el.click)` to fire clicks synchronously inside
the page — avoids per-click CDP IPC overhead (~10ms each on Chromium) so the
numbers reflect the renderer's wall time, not Playwright transport. Each timed
sample also verifies its DOM change immediately after its timer ends, before
another scheduler turn can commit. Before warmup, each target receives the same
seeded `Math.random` stream so generated label lengths and allocation patterns
cannot drift between dialects.

Selection samples alternate between the fifth and sixth rows so every click
changes the selected key instead of measuring an equal-value state bailout.
`select_lots` reuses the 10,000 rows from `runlots` and alternates between rows
5,000 and 5,001, moving list-wide selection work above the browser's timer
resolution. Its same-run TSRX/JSX ratio protects compiler-proven keyed selection
without depending on machine-specific absolute timings. After each timed
selection, an untimed correctness gate verifies that exactly the clicked row
carries the selected class.

After all timed samples, both Octane dialects also mount 1,000 and 10,000 rows,
append 1,000 or 100 rows, and prepend or insert 100 rows into the middle under
deterministic browser DOM instrumentation. Each row must retain its ordinary
direct insertion into the connected table body: detached fragments reduced DOM
API calls but measurably slowed Chromium's real mount time. The gate checks row
count, insertion position and order, survivor DOM identity, connectivity,
delegated events, and selection, then uses precise production call coverage in
a separate `--jitless` browser to guard reduced per-row framework work without
depending on minified helper names or contaminating wall-clock measurements.

### Implicit de-opt list key work gate

The opt-in `unkeyed` mode of `style-work.mjs` checks the production de-opt list
path with 1,000 unkeyed host descriptors and an explicit key `"0"`. The rows
cross a compiled `.tsrx` child hole, so the scoped key helper runs once per row. An
unrelated update supplies fresh descriptors; the gate checks row order and DOM
identity, typed uncontrolled input values, focus, and separation between the
implicit index zero and explicit key `"0"`. Chromium precise coverage counts
the production helper calls. The readable production asset also identifies
whether top-level implicit keys concatenate a string for each of the 1,000
rows or use the numeric index. This is a deterministic source-work check, not
a wall-time or measured heap-allocation comparison.

```bash
# From the repo root, build the separate fixture under the ignored
# octane-tsrx/dist/unkeyed-work directory:
pnpm --filter octane-tsrx-jsbench exec vite build --config vite.config.unkeyed.js
pnpm --filter octane-tsrx-jsbench exec vite preview --config vite.config.unkeyed.js --host 127.0.0.1 --port 5316 --strictPort

# In another terminal, require the numeric-key candidate:
WORK_MODE=unkeyed WORK_REQUIRE_NUMERIC=1 TARGET_URL=http://127.0.0.1:5316/unkeyed-work.html node benchmarks/js-framework/style-work.mjs
```

Omit `WORK_REQUIRE_NUMERIC=1` to check an unchanged upstream baseline. Set
`WORK_JSON=/path/to/result.json` to retain the machine-readable gate result.

### Nested de-opt list key work gate

The opt-in `nested` mode uses three independent 1,000-row descriptor lists through
the same compiled `.tsrx` child hole. One list is wrapped in a same-kind array
with a top-level sibling, giving its implicit leaves a real nested path; the
second stays flat as a no-work control. A third uses the nested shape with every
row explicitly keyed, measuring whether its siblings reuse one wrapper prefix.
Each also contains a separate explicit key `"0"`; in the
first two modes it sits beside implicit index zero. An unrelated update uses a
different, prebuilt descriptor generation, so descriptor construction is outside timing.
The gate checks order, complete inner HTML, survivor DOM identity, typed
uncontrolled inputs, and focus. It also reverses and restores the fully keyed
siblings, checking exact survivor identity and order through both operations.
A `JSON.stringify` observer installed before
the production module loads reports calls for nested implicit identities,
full nested explicit tuples, individual explicit key JSON escaping, and shared
wrapper-path serialization. Observation finishes in a separate browser context
before the clean timing run.

From the repository root, build the separate fixture while the runtime is at
the baseline revision. This uses the normal minified production build:

```bash
cd benchmarks/js-framework/octane-tsrx
../../../node_modules/.bin/vite build --config vite.config.nested.js --outDir dist/nested-work-baseline
../../../node_modules/.bin/vite preview --config vite.config.nested.js --outDir dist/nested-work-baseline --host 127.0.0.1 --port 5317 --strictPort
```

From a second terminal at the repository root, record the baseline:

```bash
WORK_MODE=nested WORK_EXPECT_NESTED_JSON=0 WORK_EXPECT_PATH_JSON=1 WORK_EXPECT_MIXED_EXPLICIT_TUPLES=1 WORK_EXPECT_MIXED_EXPLICIT_VALUES=0 WORK_EXPECT_EXPLICIT_TUPLES=1001 WORK_EXPECT_EXPLICIT_VALUES=0 WORK_EXPECT_EXPLICIT_PATH=0 TARGET_URL=http://127.0.0.1:5317/nested-work.html WORK_JSON=/tmp/nested-baseline.json node benchmarks/js-framework/style-work.mjs 30
```

After a runtime change, build with `--outDir dist/nested-work-candidate`, serve
that directory on port 5318, and run the same command with
`WORK_EXPECT_NESTED_JSON=0`, `WORK_EXPECT_PATH_JSON=1`, `TARGET_URL=http://127.0.0.1:5318/nested-work.html`,
`WORK_EXPECT_EXPLICIT_TUPLES=0`, `WORK_EXPECT_EXPLICIT_VALUES=1001`,
`WORK_EXPECT_EXPLICIT_PATH=1`, `WORK_EXPECT_MIXED_EXPLICIT_TUPLES=0`,
`WORK_EXPECT_MIXED_EXPLICIT_VALUES=1`, and `WORK_EXPECTED_HTML_SHA` set to the
baseline output's `htmlSha`. Keep both built bundles and servers fixed; repeat
the identical runner in A–B–B–A order
for timing comparisons. Each of 30 samples measures eight toggled updates,
dividing the elapsed time by eight. The flat and mostly implicit nested lists
measure browser load and any cost shifted to the existing implicit path. Timing
differences within the control variation are inconclusive; the JSON call counts
and observable state are deterministic gates.

On 2026-09-12 (Darwin arm64, Node 26.4.0), the frozen baseline and candidate
production bundles passed the same HTML, DOM identity, input, focus, and reorder
checks (`htmlSha` `64dd26ca…9427d92ed1650`). Per update, the fully keyed list
changed from 1,001 full tuple JSON calls to one wrapper-path JSON call and 1,001
scalar key JSON calls. The implicit list retained one path JSON call and no
implicit tuple calls; the flat list made none. Bundle JS grew from 166,305 to
166,409 bytes (+104); `gzip -n` grew from 53,557 to 53,586 bytes (+29).

| Run | Fully keyed median / p95 (ms) | Nested implicit median / p95 (ms) | Flat median / p95 (ms) |
| --- | ---: | ---: | ---: |
| Baseline A1 | 0.550 / 0.575 | 0.550 / 0.575 | 0.500 / 0.550 |
| Candidate B1 | 0.5625 / 0.6000 | 0.5500 / 0.6000 | 0.5125 / 0.5500 |
| Candidate B2 | 0.5750 / 0.6125 | 0.5625 / 0.6000 | 0.5125 / 0.5500 |
| Baseline A2 | 0.5500 / 0.6000 | 0.5375 / 0.5875 | 0.5000 / 0.5250 |

The fully keyed median divided by the flat control was 1.10/1.10 for A1/A2
and 1.10/1.12 for B1/B2. This fixture establishes less repeated wrapper-path
serialization, but its timings do not establish a latency gain. These timings
are environment-specific, and each row uses 30 samples of eight updates.

### List key callback work (opt-in)

`WORK_MODE=key-callback` builds and serves a separate fixture with three cases:
512 four-row descriptor lists, 512 four-row native mapped lists, and a compiled
2,048-row `@for` control. Equivalent descriptor/data generations are prepared
before timing. The compiled control retains its row objects across distinct
array generations to exercise pure survivor walks. Mapped generations alternate
numeric and equivalent string keys to protect normalization. Mount, unrelated
update, keyed reorder, and restore must preserve row order, complete inner HTML,
survivor nodes, typed inputs, and focus.

The work observer parses readable production output to locate the two key
callback expressions in the list renderer. Jitless Chromium precise **parent
block** coverage counts executions of those expressions; callback invocation
counts would instead scale with rows and are not a creation count. This gate
reports executed source construction sites, not V8 heap allocations. A second
browser without coverage runs the same semantic checks and timing against a
minified production bundle. The compiled `@for` case guards cost added to the
shared reconciler.

Freeze the baseline's readable and minified artifacts before changing runtime
code; the label selects an ignored `octane-tsrx/dist/key-callback-{label}/`
directory. Run these commands from the repository root:

```bash
WORK_MODE=key-callback WORK_BUILD_LABEL=baseline node benchmarks/js-framework/style-work.mjs 0 --build-only
WORK_MODE=key-callback WORK_BUILD_LABEL=baseline WORK_EXPECT_CALLBACKS=512 WORK_JSON=/tmp/key-callback-baseline.json node benchmarks/js-framework/style-work.mjs 30 --no-build
```

Build the candidate separately, then pass the baseline's `semanticSha` to check
all phases' complete markup. The candidate gate requires zero key callback
constructions in each list case:

```bash
WORK_MODE=key-callback WORK_BUILD_LABEL=candidate node benchmarks/js-framework/style-work.mjs 0 --build-only
WORK_MODE=key-callback WORK_BUILD_LABEL=candidate WORK_EXPECTED_HTML_SHA=YOUR_BASELINE_SHA WORK_JSON=/tmp/key-callback-candidate.json node benchmarks/js-framework/style-work.mjs 30 --no-build
```

Zero samples run only semantic/work checks. Once both full gates pass, add
`--timing-only` to skip repeating the jitless observer while retaining all clean
semantic checks. Keep artifacts fixed and compare identical `--no-build` runs
in A–B–B–A order. Update and reorder cases have 16 warmup operations and 30
samples of eight operations, except the very cheap pure compiled update uses
256 operations per sample for timer resolution. `--compiled-update-only` isolates
that timing while retaining every semantic case. Override
`WORK_COMPILED_UPDATE_BATCH=8` to examine the shorter warmup run. Mount has four
warmups and 30 single-mount samples, with unmount cleanup outside timing. Output includes median/p95 latency,
Node/Chromium versions, artifact checksums, and minified raw/gzip JS bytes.
Differences within control or process variance are inconclusive.

Measured on 2026-09-11 against frozen baseline
`2a667f91b538d028c30ba198b807ed5db373ebb3`, Node 26.4.0, Chromium
149.0.7827.55, Darwin 25.6.0 arm64. Four fresh processes per revision ran in
A–B–B–A–A–B–B–A order without concurrent tests. Ranges below are the per-process
median latencies in milliseconds; the pure compiled update uses the separate
256-operation comparison. Other cells use the original eight-operation run.

| Case | Operation | Baseline median range (ms) | Candidate median range (ms) |
| --- | --- | --- | --- |
| 512 descriptor lists | Mount | 5.200–6.000 | 5.400–5.600 |
| 512 descriptor lists | Update | 1.325–1.637 | 1.325–1.450 |
| 512 descriptor lists | Reorder | 14.613–15.875 | 14.513–14.888 |
| 512 mapped lists | Mount | 3.900–4.200 | 3.700–4.100 |
| 512 mapped lists | Update | 0.475–0.588 | 0.487–0.488 |
| 512 mapped lists | Reorder | 13.750–15.425 | 13.638–14.100 |
| Compiled 2,048-row control | Mount | 3.000–3.500 | 2.800–3.100 |
| Compiled 2,048-row control | Pure update (256 per sample) | 0.0090–0.0102 | 0.0094–0.0102 |
| Compiled 2,048-row control | Reorder | 14.625–15.938 | 14.625–16.125 |

All ranges overlap, so these timings support no throughput claim. The original
short compiled-update run had quantized medians of 0.0125 ms baseline versus
0.0250 ms candidate. Increasing the batch also increases optimization exposure,
so the steady result does not rule out an early-run cost. A focused three-way
comparison found identical approximately 0.0082 ms steady medians for baseline,
the shared helper, and an inline-dispatch alternative. The inline alternative's
short-run medians ranged from 0.0125 to 0.0250 ms and added another 226 raw / 78
gzip bytes, providing no consistent benefit for the extra duplication.

Deterministic work fell from 512 to zero executed callback constructions for
**each** descriptor-list phase and independently for **each** mapped-list phase.
Only one of the two source branches executes per list. The compiled control
executes neither branch. Both revisions pass every order, identity, input, focus,
and observed/minified parity gate; the combined complete-markup SHA-256 is
`d07aceedd3930d72653bfc9a08da00722199d3a8ea61f69325c470172a3b01a4`.

Minified fixture JS changed from 176,950 to 177,057 raw bytes and 56,488 to 56,526
gzip bytes (+107 / +38). Asset-set SHA-256 values are
`6a5fca951bdd27d1e1eb3dad0d9372b69859daaa0e29d0336af7da7de40372b9` (baseline)
and `6b19ce09eb24956a00c0da2bdb26557b3bba227ed65aa1b4c2e3492e549522a8` (candidate).

#### Guarded component-map compatibility check

The hydration regression also exposed an existing compiler mismatch: native map
item roots could use a lite scope, while a later custom-map result needs a full
component slot. Guarded component-map roots now use compatible slots in both
modes. The unchanged regression failed before this correction and passes in dev
and production afterwards.

For both a simple hookless mapped component and the nested-input fixture,
standard production and server output were byte-identical. Dev output grew by
5 bytes and production with `autoMemo: false` by 17 bytes as the call changed
from a lite scope to a full component slot. Those modes pay the additional slot
bookkeeping required to preserve identity across dispatch changes; these byte
counts are not a heap-allocation measurement. Ordinary component `@for` output
was unchanged in all four modes. Rebuilding the production work gate after the
compiler correction reproduced the exact candidate bundle and readable-source
checksums above, so its recorded work and timing evidence remains applicable.

### Leading inline style spreads (opt-in)

The `literals` mode includes two imported runtime style objects followed by
`fontWeight` and `color` expressions. `leadingSpread` exercises that inline
literal; `leadingGeneric` evaluates the same object as an ordinary style value.
`collisionSpread` and `collisionGeneric` add a prefix `color` key, checking the
fallback that preserves the key's original insertion position. All four cases
verify complete CSS declarations, labels, selection, and surviving DOM nodes on
mount, one-row selection, two-row selection changes, and unrelated updates.

The optimized literal still snapshots and diffs its spread prefix. Only the
fixed suffix uses scalar comparisons and direct setters after mount. A prefix
collision keeps the complete object diff. Chromium precise coverage counts
previous/current object-diff property visits and setter calls separately from
CSSOM writes. These counts establish work removed from the generic diff, not
heap allocation counts or browser layout savings. Full-object mount and
collision fallback can do more object construction than the generic control.

Freeze readable production builds from each compiler revision before measuring:

```bash
cd benchmarks/js-framework/octane-tsrx-naive
node ../../../node_modules/vite/bin/vite.js build --config vite.style-literals.config.js --outDir dist/style-literals-baseline
node ../../../node_modules/vite/bin/vite.js preview --config vite.style-literals.config.js --outDir dist/style-literals-baseline --host 127.0.0.1 --port 5333 --strictPort
```

Build the candidate into `dist/style-literals-candidate`, then serve it on 5334.
Run the gates from the repository root; change the URL and remove
`WORK_EXPECT_SPREADS_OPTIMIZED=0` for the candidate:

```bash
WORK_CASES=leadingSpread,leadingGeneric,collisionSpread,collisionGeneric WORK_EXPECT_SPREADS_OPTIMIZED=0 TARGET_URL=http://127.0.0.1:5333/style-literals.html WORK_JSON=/tmp/style-spreads-baseline.json node benchmarks/js-framework/style-literals-work.mjs
```

The baseline switch changes only expected work, never the fixtures. The expected
candidate reduces both old-key and new-key scans from 4,000 to 2,000 per update
in `leadingSpread`; its two suffix setters run only for changed rows. Both
generic controls and the collision fallback retain 4,000 scans in each direction.
CSSOM writes remain identical in all cases: 4,000 on mount, two or four for
selection, and zero for an unrelated update.

For timing, build each revision again with `--minify esbuild` and a separate
output directory, then serve those artifacts on separate ports. Set
`WORK_SAMPLES=30` and `WORK_TIMING_URL` to the corresponding minified URL while
`TARGET_URL` stays on the readable artifact used for work coverage. Timing uses
a separate browser without coverage or CSSOM instrumentation, two warmup trials,
and a fresh context for each sample. This measures mounting and the first update,
not a warmed long-running application's steady-state throughput. Keep artifacts
fixed, run A–B–B–A without concurrent tests, and compare the generic controls
before claiming a timing benefit. Omit `WORK_CASES` to retain the original literal
and duplicate-key gates as well.

For a bounded comparison with closer controls, alternate baseline/candidate URLs
within each sample and rotate the four modes each round. Both artifacts must
pass the same post-timer CSS and DOM assertions. `pairedMedianRatio` is the
median candidate/baseline ratio of those adjacent samples;
`controlAdjustedMedianRatio` divides each pair by its same-round generic control:

```bash
WORK_CASES=leadingSpread,leadingGeneric,collisionSpread,collisionGeneric WORK_TIMING_OPERATIONS=select_another,unrelated_update WORK_SAMPLES=15 TARGET_URL=http://127.0.0.1:5334/style-literals.html WORK_TIMING_URL=http://127.0.0.1:5336/style-literals.html WORK_TIMING_BASELINE_URL=http://127.0.0.1:5335/style-literals.html WORK_JSON=/tmp/style-spreads-paired.json node benchmarks/js-framework/style-literals-work.mjs
```

## Keyed-reorder matrix (`run-reorder.mjs`)

The canonical suite only ever reorders two rows (`swap`). `run-reorder.mjs`
drives the second jumbotron button row every fixture exposes — pure
permutations / splices of the current keyed 1k list, always applied through
the state setter (never in-place mutation):

| op                          | shape                                                       |
| --------------------------- | ----------------------------------------------------------- |
| `reverse`                   | `rows.toReversed()` — every survivor moves                  |
| `shuffle`                   | seeded Fisher–Yates; the seed advances deterministically per click (module-level mulberry32, fixed seed 42 — identical permutations across all nine targets) |
| `rotatef`                   | rotate forward by 1 — last row to front                     |
| `rotateb`                   | rotate backward by 1 — first row to end                     |
| `prepend100` / `append100`  | 100 fresh-id rows at head / tail                            |
| `insertmid100`              | 100 fresh-id rows at index `length/2`                       |
| `removefirst`               | drop row 0                                                  |
| `removeevery10`             | drop every 10th row                                         |
| `displace{3,4,5,6,8}`       | **displace_k**: move the FIRST k rows (as a group, order preserved) to the END — survivors stay relatively ordered, exactly k rows displaced |

**Headline framing — rotate is the LIS-vs-lastPlacedIndex differentiator.**
Octane's keyed reconciler computes a minimal move set via LIS; React's uses
`lastPlacedIndex`. On `rotatef` (last row moved to the front) the two diverge
maximally: React's first-placed child pins `lastPlacedIndex` at the old tail
index, so **every one of the 999 survivors** is physically moved, while LIS
moves exactly **1** node. The `differential/` test suite can't see this (it
compares final innerHTML, which is identical); this harness's wall time can.
Do NOT read `prepend100` as an LIS win — React handles prepended NEW items
with zero survivor moves, so both strategies are minimal there.

**displace_k and the K_DISP bracket.** `runtime.ts` (~line 8341) has a
small-displacement shortcut in `reconcileKeyed`: when every old item survives
and at most `K_DISP = 4` middle positions changed, it computes the move set
directly in O(K_DISP) instead of paying the LIS pass's O(N) allocation +
back-walk. The k ∈ {3, 4, 5, 6, 8} sweep brackets that threshold from both
sides, so a regression in either the shortcut or the LIS fallback shows up as
a step between adjacent k columns. (Note the shortcut's trigger counts
*changed positions* after prefix/suffix trimming — a group-move-to-end shifts
every position, so per the current code these ops are expected to exercise
the LIS pass with a k-node move set; the sweep documents whichever path fires
and keeps the boundary pinned.)

Two methodology points, both visible in the harness source:

Before each timer starts, both harnesses collect garbage and synchronously
finish pending style and layout of the current table. This keeps a fresh
`#run` reset comparable with a table that has already received a frame; a settle
sleep alone does not guarantee that layout happened. Only preparation moves
outside the timer: clicks, all repeated permutations and any awaited scheduler
flushes retain their measured boundaries. No additional post-operation paint
wait is introduced. Re-record local timing baselines after this methodology
change; see [browser sample preparation](../README.md#browser-sample-preparation).

- **Inner-loop timing.** The tiny ops (rotate / displace_k / remove\*) are far
  below `performance.now()` resolution for a single click, so each timed
  sample loops N clicks and divides. The length-preserving ops (reverse,
  shuffle, rotate, displace) calibrate N per target until a sample takes about
  20 ms (reverse is self-inverse; shuffle reseeds per click, so repeated clicks
  are valid work); `meta.clicksPerSample` records each N. The remove ops keep
  N=20 and the 100-row inserts N=1. Caveat: `removeevery10` decays 1000 → ~122
  rows across its 20 clicks, so its number is the mean over that decaying
  sequence — comparable across targets, not to a single 1000-row click. Every
  sample starts from a fresh 1k `#run` (reset outside the timed window).
- **Paired targets.** Every target's page stays open in one browser, each in
  its own context, and each sample round visits all targets in a rotating
  order. The two sides of a ratio guard are measured within the same round, so
  runner drift moves both.
- **Identity gate** (uibench-style), run once per op outside the timed loop:
  every `<tr>` is stamped with `tr.__benchId = <row id>` before the op; after
  one click the harness asserts every surviving row id is rendered by the
  SAME `<tr>` node (the framework *moved* the row, it didn't rebuild it) and
  that DOM order equals data order (the op — including the shared shuffle
  stream — is replayed on the pre-click id list). A gate failure is recorded
  per `(target, op)`: that op is skipped for that target (its DOM is wrong, so a
  timing number would be garbage) and shown as `GATE FAIL` in the table, but the
  run continues so every other target/op still produces a full matrix. If ANY
  op failed, the run prints the failures, writes `BENCH_JSON` with a top-level
  `failed` field and that target's `meta.identityGate: "fail: <op>[, …]"`, and
  exits 1. A fully-clean run reports `meta.identityGate: "pass"` for every
  target and exits 0.

  **Former ripple failures.** ripple 0.3.x failed the gate on `prepend100` and
  `insertmid100`, the two ops that insert a run of 100 *new* keys *before*
  surviving keys: its keyed reconciler interleaved them
  (`[new0, old0, new1, old1, …]`). The catalog's ripple 0.4.0 passes every op,
  so `bench.mjs` no longer waives this suite and any identity failure is fatal.

- **Bounded reorder-scratch gate.** After all timing samples, Octane's two
  dialects repeat reverse, rotation, shuffle, and small-displacement operations
  over 1,000 and 10,000 keyed rows. A transparent typed-array constructor trap
  rejects allocations after the initial warmup while independently checking
  survivor identity and final order. A contiguous append must remain
  allocation-free, an oversized 18,000-row reorder must not evict reusable
  storage, and an explicit browser garbage collection bounds retained observed
  scratch backing storage to 128 KiB.

Run it against the same eight targets as `run.mjs`:

```bash
node run-reorder.mjs           # 8 iterations
node run-reorder.mjs 16        # longer sample
# or: pnpm --filter octane-js-framework-benchmarks bench:reorder
```

A bad number here points at `reconcileKeyed` (`packages/octane/src/runtime.ts`):
the prefix/suffix walks (rotate defeats both), the small-displacement shortcut
vs LIS-pass boundary (displace sweep), survivor-splice + mount interleaving
(`insertmid100`), and the linked-list relink paths (`removeevery10` mixes
survivors and unmounts).

## Comparing against an external baseline

To compare octane against another live target (e.g. the inferno-next bench at
`inferno/benchmarks/inferno-next/` on its dev port 5175), pass a `TARGETS` env:

```bash
TARGETS='[
  {"name":"octane",  "url":"http://localhost:5176/", "ready":"#run"},
  {"name":"inferno-next","url":"http://localhost:5175/", "ready":"#run"}
]' node run.mjs
```

The harness prints a side-by-side table, then a pairwise ratio block treating the
FIRST target as the baseline:

```
inferno-next / octane ratio (median; <1 means inferno-next faster):
  run      1.07x  -- slower
  update   0.92x  ++ faster
  …
```

## What this fixture exercises

The `Main.tsrx` / `Main.tsx` source is intentionally tuned to the surface that
octane's compiler optimizes (both dialects compile to the same output):

- **Auto-callback transform**: top-level handlers (`run`, `runLots`, `add`,
  `clear`, `update`, `swap`) only close over `setItems` / `setSelected` (stable
  `useState` setters) → compiler wraps them in `useCallback([setter])`. Button
  `$$click` slots never reassign after first mount.
- **Stable event-bundle**: per-row `onClick={() => select(row.id)}` and
  `onClick={() => remove(row)}` arrows compile to `{ fn: select, args: [row.id] }`
  bundles. Re-renders with the same row identity skip the property write entirely
  — load-bearing for the `swap` row.
- **Keyed `@for` reconciliation**: `@for (const row of items; key row.id)` drives
  LIS-based reorder; `swap` only mutates the two affected rows.
- **V8 hidden-class shape**: the `Block` class shape is preserved (see
  [`feedback_inferno_next_perf`](../../packages/octane/audit/) memory).

## Methodology caveats

- Numbers depend on your CPU, browser version, and dev-vs-build mode. The harness
  loads the Vite dev server by default (not the production-built bundle), so JS
  code size and `optimize` flags are NOT what you'd ship — useful for iteration,
  not for absolute scoring.
- For "publishable" numbers, build first
  (`pnpm --filter octane-tsrx-jsbench build`, likewise `octane-jsx-jsbench`),
  then `pnpm --filter octane-tsrx-jsbench preview` to serve the production output,
  then run the harness against that.
- Chromium is the default browser; results on Firefox / WebKit differ.
