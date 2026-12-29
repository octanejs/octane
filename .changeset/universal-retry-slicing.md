---
'octane': minor
---

Time-slice the retry of a suspended transition on universal roots. When the data arrives, the retry now yields to the host between components, keyed `@for` rows, and branches once its ~5 ms slice expires, as the transition's first render already does, and commits only after every component has rendered. This includes roots with an asynchronous transport, such as `@octanejs/lynx`'s background root, and roots inside a DOM boundary, such as `@octanejs/three`'s `Canvas`. Urgent work that interrupts the retry commits first. The retry then starts over, together with any newer transition, and keeps the `useMemo` promises it started with, so it doesn't wait for the same data again. A retry that reveals a fallback an urgent render committed still renders in one pass.

Also fix lost updates in Actions on universal roots. If an Action updated state again while the render of its transition had yielded, components that had already rendered kept the old value.
