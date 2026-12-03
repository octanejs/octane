---
'octane': patch
'@octanejs/cli': patch
'@octanejs/mcp-server': patch
---

Strong mode no longer lets `requestAnimationFrame` hide a state update or signal
write from the effect setup check. A frame callback runs before the next paint,
so effect setup and callback refs now report `OCTANE_STRONG_EFFECT_STATE_UPDATE`
and `OCTANE_STRONG_REF_STATE_UPDATE` for a write inside one, as they already did
for `queueMicrotask` and a zero-delay `setTimeout`. This covers
`window.requestAnimationFrame`, a bound or destructured alias, nested frames, and
self-rescheduling frame loops. The diagnostics now point the write at the event
handler that causes the change, or the reducer or transition that handler starts.
A frame scheduled from an event handler is unchanged.
