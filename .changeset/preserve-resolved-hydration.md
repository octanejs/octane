---
'octane': patch
---

Preserve hydration data when wrapping a `module server` or `module worker` call in `Promise.resolve()`. Direct and chained calls now keep values such as `Map` and `BigInt` without a second request.
