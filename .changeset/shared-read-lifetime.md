---
'octane': patch
---

In `octane/data`, suspended readers, prefetches and refreshes can now finish from a replacement value even when the original request never answers. Readers can join a write reply while the store validates it.

If a subscriber starts another load when a value arrives, callers that already have their result no longer keep that load running after its last subscriber leaves.
