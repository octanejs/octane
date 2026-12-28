---
'octane': minor
---

Time-slice the retry of a suspended transition on universal roots. When the data arrives, the retry now yields to the host between components, keyed `@for` rows, and branches once its ~5 ms slice expires, as the transition's first render already does, and commits only after every component has rendered. This includes roots with an asynchronous transport, such as `@octanejs/lynx`'s background root, and roots inside a DOM boundary, such as `@octanejs/three`'s `Canvas`. Urgent work that interrupts the retry commits first, and the retry then starts over, reusing the data it had waited for. A retry that reveals a fallback an urgent render committed still renders in one pass. Outside a DOM boundary, a newer transition waits for a retry that has started, and still renders if that retry throws.
