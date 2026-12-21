---
'octane': patch
---

Clear `call.signal.onabort` when an explicitly fenced in-process read or write
and its nested reads settle so a later cancellation does not run the callback.
Listeners registered with `addEventListener` still need explicit cleanup.
