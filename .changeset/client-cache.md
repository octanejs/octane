---
'octane': minor
---

Add `cache(fn)` to share client requests across transition preloads, renders
and Suspense retries. `cacheSignal()` returns `null`. The server wrapper
passes calls through without caching them.
