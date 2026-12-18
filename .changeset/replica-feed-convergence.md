---
'octane': patch
---

Converge replicas after a feed invalidation when concurrent reads complete in reverse order. A background reload considers a newer shared response after its own reply settles, while explicit refreshes retain their existing behavior.
