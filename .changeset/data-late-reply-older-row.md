---
'octane': patch
---

Keep a newer record in views when the reply to an earlier write arrives after it, from the server or through `settle()`, and reload them to learn which one came last. Before, the older record replaced it and stayed.
