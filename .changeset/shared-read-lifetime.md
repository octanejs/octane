---
'octane': patch
---

In `octane/data`, suspended readers, prefetches and refreshes can now finish from a replacement value even when the original request never answers. Readers can join a write reply while the store validates it.
