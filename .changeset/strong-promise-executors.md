---
'octane': patch
---

Apply Strong render checks inside synchronous `new Promise` executors and allow them to reassign render-local variables before the constructor returns.
