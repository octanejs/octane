---
'octane': patch
---

Share overlapping reads when a feed event or confirmed write makes several
replicas reload the same data. A request started before the change cannot
satisfy the reload.
