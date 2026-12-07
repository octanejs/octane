---
'octane': patch
---

Reuse paused time-sliced transition work across urgent updates inside bailed-out descendants (`memo`, `children` passthrough, and compiler auto-memoized shells) under a shared parent, and split cold diff/error/async paths out of `reconcileKeyed`, `drainQueue`, `runTransition`, and `placeDeoptChildren` to cut first-input latency.
