---
'octane': patch
---

Reload the views of a record when somebody else changed it while a write was out and the write's reply arrives after that change, from the server or through `settle()`. The views could keep the older record. They show the reply first, then what the server has.
