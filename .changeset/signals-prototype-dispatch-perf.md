---
'octane': patch
---

Restore Octane Signals runtime performance by replacing hot-path mutable driver indirections with monomorphic prototype dispatch, direct `flush()` active-node tracking, a single-leaf propagation fast path, and bitmask-guarded cold-state checks while preserving Phase 5 tree-shaking boundaries.
