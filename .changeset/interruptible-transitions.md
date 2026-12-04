---
'octane': minor
---

Add cooperative time-slicing and urgent preemption for transitions and `useDeferredValue`. Transition renders now yield between components, `@for` items, and dynamic branches when a ~5 ms frame slice expires or input is pending, rolling back and resuming or restarting cleanly when urgent updates, controlled inputs, or `flushSync` preempt them. Non-transition bundles fold out all slicing machinery at zero runtime or byte cost.
