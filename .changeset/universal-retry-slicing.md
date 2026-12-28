---
'octane': minor
---

Time-slice the retry of a suspended transition on universal roots. When the data arrives, the retry now yields to the host between components, keyed `@for` rows, and branches once its ~5 ms slice expires, as the transition's first render already does, and commits only after every component has rendered. This includes roots with an asynchronous transport, such as `@octanejs/lynx`'s background root, and roots inside a DOM boundary, such as `@octanejs/three`'s `Canvas`. Urgent work that interrupts the retry commits first. The retry then starts over, together with any newer transition, and reuses the data its components had already requested. A transition's first render that is interrupted now does so too. A retry that reveals a fallback an urgent render committed still renders in one pass.

In a transition, setting state to the value that another transition already has pending now counts as an update. It was skipped before, so if the other transition failed, the newer one could commit without it.
