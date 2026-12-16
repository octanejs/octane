---
'octane': patch
---

Skip an unnecessary render when a component reads several synchronous derived signals and all their values stay equal. A change to any of the values or a queued state update still renders the component.
