---
'octane': patch
---

Fix two cooperative time-slicing edge cases surfaced by browser and Node responsiveness benchmarks: allow `<Suspense>` / `@try` boundaries to time-slice when native signal read collection (`NATIVE_READ_DRIVER`) is enabled, and check `checkSliceYield()` between resumed tasks in `resumePausedTransitions` and `wrapSliceBoundary` so multi-slice updates of existing keyed lists yield cleanly across every subsequent 5 ms slice.
