---
'octane': patch
---

Keep `prefetch()` waiting for the load, restore or publication that replaces the one it joined, instead of finishing early or hanging. A read with `cancel: true` now keeps that load even if its last subscriber leaves as the load starts. An invalidated request now stops even if a subscriber throws, and a queued window reload no longer cancels a newer prefetch, which loads the missing rows even while the window is fresh. A prefetch whose restore is replaced no longer waits for storage to open. A reply that arrives out of date after the saved copy expired is now requested again without waiting for storage.
