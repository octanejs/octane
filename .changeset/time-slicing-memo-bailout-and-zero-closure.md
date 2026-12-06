---
'octane': patch
---

Preserve committed `memo` bailout validity when preempting paused cooperative transition slices (preventing synchronous full-list re-renders during urgent input), and eliminate per-row and per-slice runtime closure allocations in `deferBlockIfYielded`, `scheduleTransitionTask`, and `resumePausedTransitions`.
