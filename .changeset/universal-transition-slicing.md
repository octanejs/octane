---
'octane': minor
---

Time-slice universal transition renders. A transition or deferred render in a universal root's host task now yields to the host between components, keyed `@for` rows, and branches once its ~5 ms slice expires, and commits only after every component has rendered. Urgent work, a newer transition, or a direct `root.render()` restarts a paused render; `flushUniversalSync`, `act()`, and a 5 s starvation deadline finish it without yielding. A retry of suspended content, compact list rows, and compiler leaf rows still render whole.
