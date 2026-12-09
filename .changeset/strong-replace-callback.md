---
'octane': patch
---

Strong mode treats the replacement function passed to `replace` or `replaceAll` with a regular expression pattern as part of render, like a known array method's callback. Reassigning a component-local `let` inside it no longer reports `OCTANE_STRONG_LOCAL_REASSIGNMENT`, and a state update, `Math.random()` or `Date.now()` inside it during render is now reported.
