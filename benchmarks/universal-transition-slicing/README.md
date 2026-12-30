# Time-sliced universal transitions

A universal root renders a transition in slices of about 5 ms, so the host can
handle input in between ([#3459](https://github.com/octanejs/octane/issues/3459)).
Only the render is sliced. Building the transaction (`createTransaction`) and
committing it still run in one go, in the same task as the last slice. This
Node-only suite measures how much slicing shortens the longest task, what it
costs, what is left unsliced, and how long an urgent update waits. It also times
the retry of a suspended transition, and list rows that never yield.

```bash
node benchmarks/universal-transition-slicing/run.mjs 30
node benchmarks/bench.mjs --quick universal-transition-slicing
```

## Workload

An app holds a counter and a list of 10,000 row components, each with three
hosts. Every sample mounts a fresh root, collects garbage, and times one
transition:

- `update`: every row gets a new prop;
- `mount`: the list goes from empty to 10,000 rows;
- `urgent`: as `update`, but the counter changes as the transition's first task
  starts. The change is delivered in the next host task, as input is;
- `retry`: as `update`, but the list suspends on one promise before rendering a
  row. The promise then resolves, and only the retry is timed;
- `leaf_update` and `leaf_mount`: as `update` and `mount`, but each row is one
  host with no component, rendered by the `universalFor` call the compiler emits
  for such an `@for`. A driver that declares `compilerLeafProps`, as Three's and
  this suite's do, renders these rows without yielding between them. A direct
  root keeps them in compact form. A transported root can't, so it builds each
  row's host. The keys are increasing numbers, the cheapest kind to check.

`longest_task` depends on where the last slice happens to end, by up to one 5 ms
slice. So the first row also spends 0, 1, 2, 3 or 4 ms in turn, which spreads
the samples over that range and adds about 2 ms to every target's `busy`. Use a
multiple of five iterations. Leaf rows have no component, so they skip this.

`direct-*` targets commit synchronously to the object driver. `async-*` targets
use an asynchronous transport that acknowledges each batch in a microtask, the
root type Lynx uses. `*-whole` targets are the control: the same transition in
the same host task, but drained by `flushUniversalSync()` or `flushTransport()`,
which finish it without yielding.

Each sample checks the final tree, that an update keeps its hosts, and that
every row rendered once (a sliced `urgent` renders the first rows twice).
`update` and `mount` check that only the sliced root yielded, so the run fails
if a sliced render never yields. It does not fail if only later slices stop
yielding: `tasks` and `longest_task` show that. `urgent` also checks that the
counter committed by itself while the transition was paused, and that the
transition then started over. `retry` checks that the transition suspended
before any row rendered; its retry may yield or not. The `leaf_*` operations
check that only the direct root can keep rows compact.

## What the numbers mean

Durations are medians in milliseconds.

| Operation | Meaning |
| --- | --- |
| `longest_task` | The longest host task, with its microtasks. Input cannot be handled during it. |
| `first_task` | The first host task. The task that spends the budget also claims every row it has not rendered, so it runs past 5 ms, and by more for a longer list. |
| `busy` | From the start of the first task to the end of the last. Only the suite's check for the final commit runs in between, for about 0.06 ms, so sliced against whole is the overhead of slicing. |
| `render` | `leaf_*` only: from the start of the first task to the last row's render, without the transaction or the commit. |
| `unsliced` | From the last row's render to the end of the task: the part that slicing cannot split today. The next three rows break it down. |
| `transaction` | Octane's part of `createTransaction`, up to the call into the driver. |
| `host` | The object driver staging (inside `createTransaction`) and applying the batch. |
| `publish` | The rest of the commit, after the host has applied the batch. |
| `tasks` | Host tasks used. |
| `allocated` | MiB allocated during the transition. |
| `urgent_latency` | From the first task's start, when the update arrives, until the host shows it. It includes waiting for that slice to end. |
| `urgent_update` | From delivery of the update until the host shows it. |

The second table has ratios. `*_vs_whole` compares each sliced sample with the
control that ran next to it. `*_vs_longest_task` is a share of the same sample's
longest task. Compare runs by these: a busy machine moves the durations much
more than the ratios.

## Recorded results

Node 24.19.0, macOS arm64 (Apple M3), 2026-12-27: the middle of five runs of 30
samples each.

| ms | direct-sliced | direct-whole | async-sliced | async-whole |
| --- | ---: | ---: | ---: | ---: |
| `update_longest_task` | 37.3 | 49.1 | 36.7 | 49.1 |
| `update_first_task` | 9.1 | 49.1 | 9.1 | 49.1 |
| `update_busy` | 49.8 | 49.1 | 50.4 | 49.1 |
| `update_unsliced` | 35.2 | 35.6 | 35.0 | 35.0 |
| `update_transaction` | 19.0 | 18.7 | 18.9 | 18.5 |
| `update_host` | 6.3 | 6.3 | 6.2 | 6.3 |
| `update_publish` | 9.7 | 10.4 | 9.8 | 10.4 |
| `mount_longest_task` | 69.7 | 80.2 | 69.9 | 80.6 |
| `mount_first_task` | 7.4 | 80.2 | 7.4 | 80.6 |
| `mount_busy` | 81.4 | 80.2 | 81.3 | 80.6 |
| `mount_unsliced` | 68.1 | 68.7 | 67.9 | 68.6 |
| `mount_transaction` | 19.1 | 19.1 | 19.0 | 19.1 |
| `mount_host` | 33.9 | 34.0 | 34.1 | 34.1 |
| `mount_publish` | 14.8 | 15.5 | 14.8 | 15.6 |
| `urgent_latency` | 10.7 | 47.9 | 18.1 | 51.3 |
| `urgent_update` | 1.9 | 0.1 | 9.3 | 3.2 |

- Slicing shortened the longest task by 25-26% for `update` and 14% for
  `mount`, for 1-2% more busy time.
- About 96-97% of the longest task that remains is unsliced. Octane's part of
  `createTransaction` is 52% of it for `update` and 27% for `mount`, and that is
  the most that slicing it could take off. The rest of the unsliced work, about
  16 ms and 49 ms here, would stay in one task.
- An urgent update that arrived in the first slice reached the host in 11 ms
  instead of 48 ms on a direct root, and in 18 ms instead of 51 ms on an
  asynchronous transport. The transported root renders the update from the root,
  so the list component runs again, though its rows don't.

Between those runs, `longest_task` and `busy` moved by up to 5%, their ratios to
the control by up to 3%, and `transaction`'s share of the longest task by up to
4%. Direct `urgent_update` is short enough to move by 29%.

Retries and leaf rows, 2026-12-28, the same machine: the middle of five runs of
30 samples each. The machine had other work; each run started with the CPU at
least 75% idle and averaged at least 60% idle.

| ms | direct-sliced | direct-whole | async-sliced | async-whole |
| --- | ---: | ---: | ---: | ---: |
| `retry_longest_task` | 48.5 | 48.5 | 48.4 | 48.3 |
| `retry_busy` | 48.5 | 48.5 | 48.4 | 48.3 |
| `retry_tasks` | 1 | 1 | 1 | 1 |
| `leaf_update_render` | 1.1 | 1.0 | 2.9 | 3.3 |
| `leaf_update_longest_task` | 9.0 | 8.9 | 11.1 | 11.5 |
| `leaf_mount_render` | 0.8 | 0.8 | 3.0 | 2.8 |
| `leaf_mount_longest_task` | 17.1 | 17.3 | 19.9 | 19.9 |

- A retry still renders whole: one task of about 50 ms, sliced target or not.
- 10,000 compact rows (`direct-*`) render in about 1 ms, and 10,000 leaf rows
  built one by one (`async-*`) in about 3 ms. Both need a driver that declares
  `compilerLeafProps`. Three's does, and its root is direct. The transaction and
  commit take most of the task. The sliced and whole targets run the same code
  here.

Between those runs, `longest_task` moved by up to 17% and `render` by up to 39%,
which is under 0.9 ms. The middle run read every duration in the first table
within about 5%, except direct `urgent_update`, which is too short to repeat.

## What it does not show

- The rows do almost no work of their own. Heavier components add to the part
  that is sliced, so an app gains more from slicing than this workload does.
- The object driver checks every batch and is not a real host. `host` says
  nothing about Three, Lynx or a device, and the async transport leaves out
  serialization and thread hops.
- Garbage collection is kept out of the samples by a large young generation, so
  the durations don't include it. `allocated` shows the difference in garbage.
- `urgent_latency` is for an update that arrives in the first slice. One that
  arrives as the last task starts waits for all of `longest_task`.
- The timings are of warmed-up code. The first render in a process is slower.
- Roots inside a DOM boundary, such as Three's `Canvas`, share the DOM's slices
  and are not covered. Nor are compiled template rows, which Lynx uses.
