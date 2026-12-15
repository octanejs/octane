---
'octane': patch
---

Keep each write's input and optimistic patch together when a caller reuses an object. This prevents a store from showing an edit to one record and saving it to another.
