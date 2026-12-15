---
'octane': patch
---

Reject a write if its public input fields change while asynchronous validation runs. This prevents a store from showing an edit to one record and saving it to another.
