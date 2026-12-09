---
'octane': minor
'@octanejs/cli': patch
'@octanejs/mcp-server': patch
---

Strong mode rejects reassigning a component-local or hook-local `let` or `var` after render (`OCTANE_STRONG_LOCAL_REASSIGNMENT`) — in event handlers, effects, cleanups, ref callbacks, timers, microtasks, promise callbacks, or after an `await`. Reassignment during render, in synchronous render callbacks (known array methods, IIFEs), and on locals declared inside the callback itself remains valid.
