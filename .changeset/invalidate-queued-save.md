---
'octane': patch
---

Keep an evicted read stale in `octane/data` when its tag is invalidated before
the store saves it. A later session can show the cached value while it reloads.
