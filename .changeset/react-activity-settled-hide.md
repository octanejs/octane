---
'octane': patch
---

Keep insertion effects installed when React Activity hides a settled OctaneCompat island. The initial hide now skips rendering unchanged content. Hidden updates and Suspense retries still render.
