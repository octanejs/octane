---
'octane': patch
---

Resolve a saved form's submission, and reset the form, when its submit button is
removed or changed while the write is pending. Before, `submit()` could reject
although the server had applied the write.
