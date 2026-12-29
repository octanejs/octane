---
octane: patch
---

Retry a page whose refresh failed before loading the next page, even while its
confirmed rows are still available. Keep `more` true so the last page can be retried.
