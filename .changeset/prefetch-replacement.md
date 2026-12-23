---
'octane': patch
---

For reads without an entity selector, keep `prefetch()` waiting for the replacement when invalidation cancels a live request, even if no subscriber remains.
