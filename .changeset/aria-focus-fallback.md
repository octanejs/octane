---
'@octanejs/aria': patch
---

Fix FocusScope restoration when the opener is removed. Skip surviving ancestor scopes with no focusable elements and stop safely if none has a target.
