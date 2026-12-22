---
'octane': patch
---

Strong mode reports a resource leak when successive synchronous `forEach` callbacks in an effect overwrite a live handle before releasing it.
