---
'octane': patch
---

Converge replicas when two tabs reload the same read and the replies land in reverse order, after a feed invalidation or an explicit refresh. A tab whose own reload started first now takes the other tab's newer value once its reload lands, instead of keeping the older value marked fresh.
