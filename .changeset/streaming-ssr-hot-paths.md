---
'octane': patch
---

Optimize streaming SSR hot paths: per-pass `PASS_DEV` caching, direct sibling seed scripts in stream carriers, zero-closure `ssrTry`, early direct-`pipe()` shell flush, allocation-free single-entry frame counters, and cached `asyncIdentityKey` strings.
