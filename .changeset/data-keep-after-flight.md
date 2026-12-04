---
'octane': patch
---

`octane/data` keeps a prefetched or published read until its `keep` time has passed after the value lands. Before, a read whose persistent-cache restore or async validation outlasted `keep` was evicted mid-flight: the store lost the value, the next reader loaded it again, and the cache saved nothing for it.
