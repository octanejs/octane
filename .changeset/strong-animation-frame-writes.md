---
'octane': patch
'@octanejs/cli': patch
'@octanejs/mcp-server': patch
---

Strong mode no longer lets a deferral hide a state update or signal write from
the effect setup check. Effect setup and callback refs now report
`OCTANE_STRONG_EFFECT_STATE_UPDATE` and `OCTANE_STRONG_REF_STATE_UPDATE` for a
write in a callback they schedule with `setTimeout` at any delay,
`requestAnimationFrame`, or `requestIdleCallback`, as they already did for
`queueMicrotask` and a zero-delay `setTimeout`. This covers `window.` and bound or
destructured aliases, nested frames, and self-rescheduling timer and frame loops.
The diagnostics now point the write at the event handler that causes the change,
or the reducer or transition that handler starts, which also starts any delay.
`setInterval` callbacks and timers scheduled from an event handler are unchanged.
