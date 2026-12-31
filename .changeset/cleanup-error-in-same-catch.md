---
'octane': patch
---

Keep the page when a `@catch` replaces failed content and a cleanup of that content throws as well. The same `@catch` now shows the cleanup's error. Before, an effect cleanup removed the whole root, or the content of the next `@catch` further out. The error of a layout effect cleanup, an insertion effect cleanup or a ref only reached `onUncaughtError`.

The same goes for a cleanup in the fallback of a `@catch` when the user tries again, and in a `@pending` when its data is there.
