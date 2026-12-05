# Cooperative time-slicing benchmarks

Two complementary benchmarks track Octane's cooperative time-slicing and urgent-input
preemption across `startTransition`, `useDeferredValue`, `<Suspense>` / `@try`, and
`<Activity mode="hidden">`:

1. **`run.mjs` — Browser responsiveness (Octane vs. React 19.2.7)** in production headless
   Chromium under 6× CPU throttling, driving 16 trusted keystrokes (`"responsive input"`,
   10 ms apart) into a controlled `<input>` while rendering 100 × 2 ms rows across 4
   workloads (`deferred-list`, `transition-list`, `suspense-transition-list`,
   `activity-prerender`).
2. **`work.mjs` — Deterministic Node allocation & slice-count probe** using a virtual
   `performance.now()` step clock (`1.5 ms` per row against the `5 ms` cooperative slice
   budget) and post-tree-shake AST instrumentation (`benchmarks/hook-memo/instrument.mjs`)
   to count exact row renders, host tasks, and runtime creations (`functions`, `arrays`,
   `objects`, `constructors`) across 8 steady-state cycles × 40 rows with zero wall-clock
   jitter.

## Running

```bash
# Both browser (Octane vs. React 19) and deterministic Node work probe via bench.mjs
node benchmarks/bench.mjs --quick time-slicing
node benchmarks/bench.mjs time-slicing

# Browser responsiveness only (custom sample count / CPU throttling / scenario filter)
node benchmarks/time-slicing/run.mjs --quick
node benchmarks/time-slicing/run.mjs 5 --cpu=6
node benchmarks/time-slicing/run.mjs --quick --scenario=suspense-transition-list,activity-prerender

# Deterministic Node slice-allocation probe only
node benchmarks/time-slicing/work.mjs

# Minimal <Activity> bundle-size & tree-shaking reachability controls
node benchmarks/bundle-size/run-minimal.mjs activity-only activity-transition
```

## Baseline measurements

Measured on macOS arm64, Node v24.18.0, headless Chromium 149.0.7827.55 (1 excluded
warmup + 3 measured samples, 6× CPU throttling, 100 rows × 2 ms):

| Scenario | Target | Completion (ms) | Max RunTask (ms) | Event Timing p99 (ms) | Max Input Gap (ms) | Inputs Before Done | Frames / Paints |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `deferred-list` | octane | 543.9 | 12.4 | 16.0 | 25.5 | 16 | 65 / 32 |
| `deferred-list` | react | 541.0 | 9.7 | 16.0 | 26.1 | 16 | 65 / 32 |
| `transition-list` | octane | 563.7 | 15.9 | 16.0 | 28.4 | 16 | 67 / 32 |
| `transition-list` | react | 544.9 | 9.3 | 16.0 | 25.4 | 16 | 65 / 32 |
| `suspense-transition-list` | octane | 558.6 | 13.5 | 16.0 | 28.1 | 16 | 66 / 32 |
| `suspense-transition-list` | react | 537.0 | 8.2 | <16.0 | 25.3 | 16 | 65 / 32 |
| `activity-prerender` | octane | 552.1 | 15.7 | 16.0 | 28.4 | 16 | 65 / 32 |
| `activity-prerender` | react | 541.3 | 11.0 | 16.0 | 27.5 | 16 | 66 / 62 |

Deterministic Node slice-allocation counts (8 steady-state cycles × 40 rows, virtual clock
`1.5 ms`/row for sliced cases, `0 ms` for `no_yield_list`):

| Scenario | Row Renders | Host Tasks | Runtime Functions | Runtime Arrays | Runtime Objects | Runtime Constructors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `no_yield_list` | 320 | 16 | 16 | 145 | 48 | 24 |
| `sliced_list` | 320 | 88 | 592 | 153 | 128 | 96 |
| `preempted_list` | 672 | 96 | 896 | 265 | 176 | 120 |
| `sliced_suspense` | 320 | 88 | 664 | 361 | 152 | 96 |
| `sliced_activity` | 320 | 88 | 648 | 297 | 144 | 96 |

Minimal `<Activity>` reachability bundles (`benchmarks/bundle-size/run-minimal.mjs`):

| Scenario | Raw (B) | Gzip (B) | Brotli (B) | Slicing helpers |
| --- | ---: | ---: | ---: | --- |
| `activity-only` | 76,923 | 25,845 | 23,406 | Dropped (0 B) |
| `activity-transition` | 119,635 | 39,531 | 35,315 | Retained |
