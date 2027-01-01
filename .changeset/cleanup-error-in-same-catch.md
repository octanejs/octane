---
'octane': patch
---

Keep the page when a `@catch` replaces failed content and a cleanup of that content throws as well. The same `@catch` now shows the cleanup's error. Before, an effect cleanup removed the whole root, or the content of the next `@catch` further out. The error of a layout effect cleanup, an insertion effect cleanup or a ref only reached `onUncaughtError`.

The same goes for a cleanup in the fallback of a `@catch` when the user tries again, and in a `@pending` when its data is there.

`onCaughtError` gets such an error at once, even while the `@catch` waits for its own data.

If a ref cleanup throws because a `@pending` hides its content, the `@catch` shows the error, and the other refs still detach. Before, the error only reached the console, and the refs after it stayed attached. The message waits until the `@pending` is done. Before, the one of a layout effect cleanup already showed next to "loading".

If several effects or refs fail in one commit, an error whose whole `@try` has already left goes to `console.error` when there is no `onCaughtError`.

Without an `onCaughtError`, `console.error` gets the errors that no `@catch` shows: one of a cleanup while the `@catch` is still hidden, and the first error once that of a cleanup has taken its place.
