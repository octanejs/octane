---
'octane': patch
---

Stop a `@catch` that goes round without end. If a ref or a layout effect always throws, and the fallback calls `reset()` as soon as it shows, the page froze. After 50 tries, the next `@catch` further out now shows "Maximum update depth exceeded". Its `cause` is the error that the part throws.
