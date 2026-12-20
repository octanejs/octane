---
'octane': patch
---

Check pending reads for invalidated entities before showing their results. A replica's first read of an invalidated tag now asks for a fresh result.
