# Time-sliced universal transitions

A universal root renders a transition in slices of about 5 ms, so the host can
handle input in between ([#3459](https://github.com/octanejs/octane/issues/3459)).
Only the render is sliced. Building the transaction (`createTransaction`) and
committing it still run in one go, in the same task as the last slice. This
Node-only suite measures how much slicing shortens the longest task, what it
costs, what is left unsliced, and how long an urgent update waits.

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
  starts. The change is delivered in the next host task, as input is.

`longest_task` depends on where the last slice happens to end, by up to one 5 ms
slice. So the first row also spends 0, 1, 2, 3 or 4 ms in turn, which spreads
the samples over that range and adds about 2 ms to every target's `busy`. Use a
multiple of five iterations.

`direct-*` targets commit synchronously to the object driver. `async-*` targets
use an asynchronous transport that acknowledges each batch in a microtask, the
root type Lynx uses. `*-whole` targets are the control: the same transition in
the same host task, but drained by `flushUniversalSync()` or `flushTransport()`,
which finish it without yielding.

Each sample checks the final tree, that an update keeps its hosts, that every
row rendered once, and that only the sliced root yielded. `urgent` also checks
that the counter committed by itself while the transition was paused, and that
the transition then started over. If slicing stops working, the run fails.

## What the numbers mean

Durations are medians in milliseconds.

| Operation | Meaning |
| --- | --- |
| `longest_task` | The longest host task, with its microtasks. Input cannot be handled during it. |
| `first_task` | The first host task. The task that spends the budget also claims every row it has not rendered, so it runs past 5 ms, and by more for a longer list. |
| `busy` | From the start of the first task to the end of the last. Only the suite's check for the final commit runs in between, for about 0.06 ms, so sliced against whole is the overhead of slicing. |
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
- Roots inside a DOM boundary, such as Three's `Canvas`, share the DOM's slices
  and are not covered. Retries of suspended content, compact list rows and
  compiler leaf rows still render whole and are not covered either.
