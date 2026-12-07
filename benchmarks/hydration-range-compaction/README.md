# Hydration range adoption

This Node/jsdom suite renders and hydrates a production-built Octane component
chain whose wrappers all adopt the same interactive leaf. The 64- and
512-wrapper cases share one process and alternate measurement order. The
reported `hydrate_per_100_wrappers` metric measures per-wrapper hydration cost
over one shared server range, without mixing server rendering, HTML parsing,
interaction, or unmount into the timed interval.

Every sample verifies that the server renders the whole chain in one range at
any depth (each component's returned value renders inside its caller's range),
that hydration keeps the server-created button and every server comment (the
same nodes, in order, with none added), handles a real delegated click, and removes the complete tree on
unmount.

```bash
node benchmarks/hydration-range-compaction/run.mjs
node benchmarks/bench.mjs --quick hydration-range-compaction
```
