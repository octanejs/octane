---
'octane': minor
---

Add `useTrackedLayoutSnapshot(measure, options, inputs?)`, a `useLayoutSnapshot` that measures only after a commit where one of its inputs changed. Unchanged inputs skip the measurement entirely. Omitted inputs are inferred from the values the measurement reads, as an effect's are; an explicit array is compared entry by entry with `Object.is` and never rewritten; `null` measures after every commit. It runs in the same batched read pass as `useLayoutSnapshot`, Strong mode applies the same measurement checks and owns its inputs as it does an effect's, and the server and first hydration render return `initial`. `useLayoutSnapshot` is unchanged.
