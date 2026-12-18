---
'octane': patch
---

Remove the abort listener in `pushed` when built-in feed listeners (`webSocketListener` and `pubSubListener`) end normally or fail, and return early when the signal is already aborted.
