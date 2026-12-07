---
'octane': patch
---

Reuse paused time-sliced transition and Suspense hidden-reveal work across disjoint urgent subtree commits, replace per-row frontier rollback and hide-walk closures with zero-closure opcodes and static walkers, and defer discrete-event hidden-reveal retries off the input microtask onto the transition host task.
