---
'octane': patch
---

Universal Suspense now retries when a store read by suspended content changes.
Replacing a pending promise with ready content no longer waits for the old promise to settle.
