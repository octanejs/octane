---
'octane': patch
---

Converge replicas when two tabs load the same read and the replies land in reverse order, whether the loads follow a feed invalidation, an explicit refresh or an aged value. A tab whose own load started first now takes the other tab's newer value once its load lands, instead of keeping the older value marked fresh.
