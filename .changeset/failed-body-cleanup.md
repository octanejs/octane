---
'octane': patch
---

When a component in a `@try` throws, clean up the content that the same update was removing. Its effect and ref cleanups now run, its portals leave the page, and it can no longer take the whole page with it later.
