---
'octane': patch
---

`prefetch()` now loads again when an invalidation or a gap in a feed interrupts it, even if nothing else reads the value, and waits for the new value. Before, it finished with the old value or with none.
