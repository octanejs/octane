---
'octane': minor
---

Support `cache(fn)` and `cacheSignal()` in Universal renderers. Siblings and
Suspense retries can reuse results without a DOM. A transition preload can
also serve both DOM and Universal roots.
