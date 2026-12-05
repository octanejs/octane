---
'octane': patch
---

In `octane/data`, suspended readers, prefetches and refreshes can now finish from a replacement value even when the original request never answers. Readers can join a write reply while the store validates it.

If a subscriber starts another load when a value arrives, `loadMore()`, `refresh()` and `prefetch()` can finish with the result they already received. The new load can cancel when its last subscriber leaves unless another caller still needs it.
