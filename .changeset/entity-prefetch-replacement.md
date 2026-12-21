---
'octane': patch
---

Keep `prefetch()` waiting when invalidation replaces an entity read. Recheck a reply that first identifies an entity changed by a feed or a confirmed write during the request.
