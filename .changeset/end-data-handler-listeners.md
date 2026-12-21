---
'octane': patch
---

Clear `call.signal.onabort` when an explicitly fenced in-process call settles
so a later sign-out or request cancellation does not run its callback.
Listeners registered with `addEventListener` still need explicit cleanup.
