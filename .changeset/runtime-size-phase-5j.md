---
'octane': patch
---

Decouple optional `<Hydrate>` capabilities (interaction capture and replay, prefetch and split-chunk loading, stream-boundary waiting, permanent-static preservation, and dormant context snapshotting) behind optional drivers so non-interaction and non-prefetch `<Hydrate split={false}>` bundles omit unused hydration machinery.
