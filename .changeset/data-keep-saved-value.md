---
'octane': patch
---

Keep a saved value when an `invalidate()`, a write, a feed event or a refused `publish()` interrupts its restore. Before, the saved copy was deleted, so it was gone at the next start if the reload failed too. The next start shows the kept copy as stale and loads.
