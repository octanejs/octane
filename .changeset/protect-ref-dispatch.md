---
'octane': patch
---

Prevent authored bindings from intercepting generated custom-hook calls and host ref attachment, replacement or cleanup. Keep first-intersection delivery bound to the hook's own committed event.
