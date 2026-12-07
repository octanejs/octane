# Cooperative time-slicing benchmarks

Three complementary benchmarks track Octane's cooperative time-slicing and urgent-input
preemption across `startTransition`, `useDeferredValue`, `<Suspense>` / `@try`, and
`<Activity mode="hidden">`:

1. **`run.mjs` — Browser responsiveness (Octane vs. React 19.2.7)** in production headless
   Chromium under 6× CPU throttling, driving 16 trusted keystrokes (`"responsive input"`,
   10 ms apart) into a controlled `<input>` while rendering 100 × 2 ms rows across 6
   workloads (`deferred-list`, `transition-list`, `transition-list-update`,
   `suspense-transition-list`, `suspense-reveal`, `activity-prerender`).
2. **`mixed-list.mjs` — Mixed-list post-yield scaling (400 / 800 / 1,600 rows per group)**
   in production headless Chromium under 1× and 6× CPU throttling: mounts `N` unchanged
   `memo` siblings before `N` updating rows under one parent, queues an urgent edit to the
   first memoized sibling via `MessageChannel` from the first updating row while burning
   ~5 ms to force a yield, measures transition-start → urgent text in the DOM, and checks
   that the urgent edit survives the final commit.
3. **`work.mjs` — Deterministic Node allocation & slice-count probe** using a virtual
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

# Mixed-list scaling (400 / 800 / 1,600 rows per group, 1x and 6x CPU)
node benchmarks/time-slicing/mixed-list.mjs --quick
node benchmarks/time-slicing/mixed-list.mjs 32 --cpu=1,6 --groups=400,800,1600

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
| `deferred-list` | octane | 561.2 | 12.3 | 16.0 | 27.9 | 16 | 67 / 32 |
| `deferred-list` | react | 515.0 | 9.2 | 16.0 | 23.9 | 16 | 63 / 32 |
| `transition-list` | octane | 534.1 | 12.6 | 16.0 | 27.8 | 16 | 64 / 32 |
| `transition-list` | react | 515.6 | 8.0 | <16.0 | 24.6 | 16 | 62 / 32 |
| `transition-list-update` | octane | 546.7 | 14.8 | 16.0 | 25.3 | 16 | 65 / 32 |
| `transition-list-update` | react | 547.1 | 8.9 | 16.0 | 26.5 | 16 | 66 / 32 |
| `suspense-transition-list` | octane | 553.6 | 15.2 | 16.0 | 30.9 | 16 | 66 / 32 |
| `suspense-transition-list` | react | 528.6 | 9.0 | 16.0 | 25.3 | 16 | 64 / 32 |
| `suspense-reveal` | octane | 567.4 | 13.8 | 16.0 | 27.9 | 16 | 68 / 32 |
| `suspense-reveal` | react | 516.7 | 7.9 | <16.0 | 25.1 | 16 | 62 / 32 |
| `activity-prerender` | octane | 534.6 | 12.8 | 16.0 | 28.2 | 16 | 64 / 32 |
| `activity-prerender` | react | 515.4 | 8.4 | 16.0 | 26.5 | 16 | 62 / 60 |

Deterministic Node slice-allocation counts (8 steady-state cycles × 40 rows, virtual clock
`1.5 ms`/row for sliced cases, `0 ms` for `no_yield_list`):

| Scenario | Row Renders | Host Tasks | Runtime Functions | Runtime Arrays | Runtime Objects | Runtime Constructors |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `no_yield_list` | 320 | 16 | 16 | 145 | 48 | 24 |
| `sliced_list` | 320 | 88 | 160 | 153 | 128 | 96 |
| `preempted_list` | 352 | 96 | 176 | 265 | 176 | 120 |
| `sliced_suspense` | 320 | 88 | 232 | 361 | 152 | 96 |
| `sliced_suspense_reveal` | 320 | 88 | 1600 | 458 | 256 | 184 |
| `sliced_activity` | 320 | 88 | 216 | 297 | 144 | 96 |

Minimal `<Activity>` reachability bundles (`benchmarks/bundle-size/run-minimal.mjs`):

| Scenario | Raw (B) | Gzip (B) | Brotli (B) | Slicing helpers |
| --- | ---: | ---: | ---: | --- |
| `activity-only` | 76,750 | 25,746 | 23,251 | Dropped (0 B) |
| `activity-transition` | 119,714 | 39,529 | 35,277 | Retained |
