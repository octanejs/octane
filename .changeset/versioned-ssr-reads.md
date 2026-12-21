---
'octane': patch
---

Check each read's `version` when adopting server-rendered data. A mismatch
loads that read normally without discarding other compatible values.
