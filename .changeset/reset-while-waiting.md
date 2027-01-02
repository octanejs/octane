---
'octane': patch
---

Show the content again after a "Try again" button calls `reset()` and the content has to load first: without a loading state around it, the error stayed for good, even once the data had arrived.
