---
'octane': patch
---

Preserve authored names such as `_m1` and `_b` in compiled host bindings and event handlers. A name collision could expose a ref callback or prevent ref replacement.
