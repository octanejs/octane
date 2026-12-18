---
'octane': patch
---

Converge replicas after a feed invalidation when concurrent reads complete in reverse order. A background reload considers newer shared responses after its own reply settles, including when a prefetch joins that reload, while explicit refreshes retain their existing behavior.
