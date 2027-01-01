---
'octane': patch
---

Report an error that a `@catch` throws itself. If content failed in an update,
its `@catch` threw as well, and an outer `@catch` showed that second error,
`onCaughtError` never got it. It now gets it once.
