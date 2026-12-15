# Runtime object shapes

Production-runtime probes for the remaining hidden-class and array findings in
[issue #981](https://github.com/octanejs/octane/issues/981). These benchmarks
observe private records; correctness tests assert public hook values, memo
identity, DOM identity, hydration adoption, refs, and cleanup.

- [Hook records and measured tradeoffs](HOOKS.md)
- [Memo, keyed-list, and namespace arrays](ARRAYS.md)
- [Compiler memo regions](../hook-memo/README.md)

## Inputs

Use a frozen baseline and candidate bundle built with identical settings and
dependencies. The recorded baseline is `fa11c10556338420dc686a2e93bf1b5787099b30`.
From each isolated checkout, bundle its authored runtime:

```sh
node --input-type=module - <<'JS'
import { build } from 'esbuild';
await build({
  entryPoints: ['packages/octane/src/runtime.ts'],
  outfile: '/tmp/runtime.mjs', // Use a distinct baseline/candidate destination.
  bundle: true, format: 'esm', platform: 'neutral', target: 'esnext',
  define: { 'process.env.NODE_ENV': '"production"' }, minify: false,
});
JS
```

The probes print runtime hashes. Timing uses untouched production bundles;
structural interception, V8 intrinsics, and heap snapshots never run in a timing
sample. Run timing processes without concurrent builds or tests.

## Host, list, and render-capture records

```sh
node benchmarks/runtime-object-shapes/run.mjs /tmp/baseline/runtime.mjs /tmp/records-before.json --observe
node benchmarks/runtime-object-shapes/run.mjs /tmp/candidate/runtime.mjs /tmp/records-after.json
```

The launcher supplies `--allow-natives-syntax --expose-gc`. The default gate
requires one map per family; `--observe` records the baseline without that gate.
Actual records are sampled after four warmup rounds and twelve rounds execute
ordinary lists, keyed selection, and the guarded native-map entry. Both list
constructor sites are exercised. Root commits are flushed before inspecting ref
publication. The fixture checks keyed input identity and typed values after a
reorder, host identity, fresh callable children, changed props, balanced ref
cleanup, scheduled cleanup, and empty DOM after unmount.

Recorded on Node 26.4.0 / V8 14.6.202.34-node.21:

| Actual record | Baseline maps across modes | Candidate maps | Baseline bytes | Candidate bytes |
| --- | ---: | ---: | ---: | ---: |
| Host, no callable children | 2 | 1 | 88 | 80 |
| Host, callable children | 2 | 1 | 112 | 80 |
| Ordinary list | 3 | 1 | 120 | 136 |
| Selection or native-map list | 3 | 1 | 160 | 136 |
| Root capture, plain / detach / cleanup / both | 4 | 1 | 120 | 112 |

Bytes are actual heap-snapshot shallow size plus the record's property backing
array. They exclude DOM, closures, nested collections, allocator fragmentation,
and peak GC memory. Optional capture arrays and Sets remain lazy. Seeding fields
does not allocate those collections. Offscreen captures use the same constructor
as root captures; the table samples root captures only.

Both builds produce semantic SHA-256
`2a6000b6335ec95631f70f64b72f85e69036f286150e6008bdfdb0392cd26298`.
No application latency or total heap reduction is inferred from these structural
measurements. Ordinary lists and unused hook cells reserve more memory; the hook
report gives the full costs and measured transition benefit.

## Correctness controls

Focused development and production validation covers host children appearing,
updating, disappearing, and remounting; keyed selection and fallback-to-native
hydration; and a suspended foreign renderer with a delayed cleanup scheduler.
Deliberately initializing the host's callable body to `null` fails when the input
should appear. Treating an abandoned capture as committed fails the foreign
renderer retry with a duplicate-owner error. Both mutations fail in both modes,
and the restored four cases pass. The full four-file group passes 270 tests.

Removing only the two list constructors' seeded optional fields from a separate
bundle makes the structural guard fail with three list maps instead of one.
That negative control changes no shared source. Behavioral tests continue to
allow alternative internal layouts that preserve the same observable contract.

## Native-read witness record

`native-read-witness.mjs` is the `runtime-object-shapes` suite in
`benchmarks/bench.mjs`. It bundles `native-read-collector.ts` with the package's
esbuild, attaches witnesses, and runs nested, detached, and replayed witnesses
for twelve rounds. Inside an open witness it enters a scope for another owner,
a nested render of the same owner, and a suspended region; inside a detached
witness it enters helper scopes before and after a nested component render.
Witness contents and each owner's collected reads are the semantic control.
Dropping the collector's owner-change, render, or leave-time base update, the
leave-time detached restore, or the detached reset on render fails it. The base
reset in `suspend` has no observable effect in this probe. It matters only for a
`replay` that runs directly in a region suspended inside a detached witness,
which this probe does not exercise. `dictionary_records` counts which of the shared witness
record, the controller, and the collector fail V8's `%HasFastProperties`; the
`witness-work` reference makes those zero-ratio guards.

Once witnesses are attached (always on the server, after the first memo witness
on the client), every scope and native read touches the shared record. #3319
gave it a `get detached()` accessor, which put the literal in dictionary mode
and made attached collection two to three times slower in the collector
microbenchmark. `BENCH_SOURCE_REF` substitutes the collector from a Git
revision; `--observe` records a revision without failing.

```sh
node benchmarks/runtime-object-shapes/native-read-witness.mjs
BENCH_SOURCE_REF=9fcbff2e3 node benchmarks/runtime-object-shapes/native-read-witness.mjs --observe
```
