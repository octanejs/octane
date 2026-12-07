---
'octane': patch
---

Exit `reconcileKeyed` prefix walks in O(1) with a single reused continuation once a cooperative transition slice yields, enable safe intra-`@for` paused-work reuse for bailed memoized rows ahead of the yield point, and trim redundant transition journal-inspection helpers to reduce transition bundle size.
