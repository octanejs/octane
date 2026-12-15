---
'octane': patch
---

Keep `useDeferredValue` content in step with overlapping requests. Selecting a new value while the previous value's deferred render was still suspended could commit the new deferred value around the held `@try` boundary, which then kept showing the oldest content even after every request resolved.
