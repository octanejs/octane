---
'octane': patch
---

Keep `prefetch()` waiting for the load, restore or publication that replaces the one it joined, instead of finishing early or hanging. An invalidated request now stops even if a subscriber throws, and a queued window reload no longer cancels a newer prefetch.
