---
'octane': patch
---

Keep `prefetch()` waiting for the replacement when invalidation cancels a read, even if no subscriber remains.
