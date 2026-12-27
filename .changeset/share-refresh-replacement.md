---
'octane': patch
---

When a write invalidates a plain read during an explicit refresh, tabs can now share the replacement request started after the write. A later refresh still requests a new value.
