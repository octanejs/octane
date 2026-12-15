---
'octane': patch
---

Avoid re-rendering a component when its only update is a synchronous derived signal that still has the same value. This also respects a custom `equals` comparison and keeps other queued updates intact.
