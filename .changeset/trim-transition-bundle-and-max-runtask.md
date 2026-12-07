---
'octane': patch
---

Reduce transition bundle size by unifying sliced list mounting and splitting Suspense-only transition helpers onto a lazy driver, and trim first-keystroke time-slicing latency in `Activity`, `Suspense`, event delegation, and unkeyed list reconciliation.
