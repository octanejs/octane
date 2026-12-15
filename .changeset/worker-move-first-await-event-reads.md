---
'octane': patch
---

The "Move to module worker" action reads the event before the worker call when the handler's first `await` statement reads it, as in `await save(sum, event.currentTarget.value)`. That read used to stay after the call, where `currentTarget` is null, so a Strong module no longer compiled after the move. Its check for code that waits on the result also sees a `current` destructured by a `for (… of …)` assignment, a callback chosen by a conditional or `??`/`||`, and a scroll or viewport value read through an alias of `window`.
