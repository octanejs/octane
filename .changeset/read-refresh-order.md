---
'octane': patch
---

A read handle's `refresh()` now skips requests that started before the call,
including requests from other tabs. If a later refresh replaces the request,
both calls wait for the replacement. Tabs still share journal receipts.
