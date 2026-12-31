---
'octane': patch
---

Reload the views of a record when somebody else changed it while a write was out and the write's reply arrives after that change, from the server or through `settle()`. Your edit stays on screen until the reload lands. Before, the older record from the reply replaced the change and stayed.
