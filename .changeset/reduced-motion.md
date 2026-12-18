---
'octane': minor
---

Add `useReducedMotion()` to `octane/dom`. The hook follows the browser's
reduced-motion preference. It returns `null` on the server, during initial
hydration or when `matchMedia` is unavailable. Check for `false` before
enabling nonessential motion.
