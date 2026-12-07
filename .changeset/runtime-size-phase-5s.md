---
'octane': patch
---

Reduce production bundle size for writable-only and root-only signal applications by moving `ScopedNode` stored-state accessors, cold retirement, and query retry off `ScopedNode.prototype`, making `readNode` a named function expression so unused state paths fold cleanly, lazily installing `TRANSITION_TASK_DRIVER` for async native producer publications, and gating structural signal instance key walks on child/list stamping.
