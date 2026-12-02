---
'octane': patch
---

A removed row or component can now be garbage-collected after an update to it committed. The commit returned that update's pending cells to a shared pool without clearing them, so the pool, or a later template that reused the cells, kept the removed bindings, their DOM and their scope alive.
