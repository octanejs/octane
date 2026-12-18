---
'octane': minor
---

Add `useIsIntersecting()` to `octane/dom`. Attach the returned ref to one
element and read the browser's intersection flag at threshold zero. The flag
starts as `null` and includes viewport edge contact even when the ratio is zero.
