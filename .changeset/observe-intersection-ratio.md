---
'octane': minor
---

Add `useIntersectionRatio(initialThresholds)` to `octane/dom`. Attach the returned
ref to one element and read its latest viewport intersection ratio in render.
The thresholds are fixed for the lifetime of the hook. The ratio is `null` until
the first observation.
