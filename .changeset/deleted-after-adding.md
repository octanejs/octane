---
'octane': patch
---

Remove a new record from your lists when somebody else deletes it, also while a detail page for
another deleted record is open. That page's failed load kept the store from forgetting your finished
write, and lists went on showing the record until they loaded again.
