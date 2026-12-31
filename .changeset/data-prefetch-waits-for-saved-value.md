---
'octane': patch
---

Keep a `prefetch()` waiting for a saved value when a later `refresh()` fails while the store is still restoring it. Before, the prefetch ended without a value.
