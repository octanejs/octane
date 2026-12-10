---
'octane': minor
---

Time-slice transition renders on universal roots with an asynchronous transport, such as `@octanejs/lynx`'s background root. A paused render takes no batch version until its last slice commits, so urgent work or a direct `renderAsync()` that preempts it keeps the host's acknowledgements in order, and `flushTransport()` finishes a paused render without yielding.
