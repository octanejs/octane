---
'octane': patch
---

Keep the page when a `@catch` replaces failed content and a cleanup of that content throws as well. The same `@catch` now shows the cleanup's error. Before, an effect cleanup removed the whole root, or the content of the next `@catch` further out. The error of a layout effect cleanup, an insertion effect cleanup or a ref only reached `onUncaughtError`.

The same goes for a cleanup in the fallback of a `@catch` when the user tries again, and in a `@pending` when its data is there.

`onCaughtError` gets such an error at once, even while the `@catch` waits for its own data.

If the `@catch` waits for data when a cleanup throws, the update that ran the cleanup still goes through. Before, an update that removed a part with a failing layout effect cleanup stopped halfway: content further down the page kept its old text, lists and input values for good, and no effects ran.

If a ref cleanup throws because a `@pending` hides its content, the `@catch` shows the error, and the other refs still detach. Before, the error only reached the console, and the refs after it stayed attached. The message waits until the `@pending` is done. Before, the one of a layout effect cleanup already showed next to "loading".

If several effects or refs fail in one commit, an error whose whole `@try` has already left goes to `console.error` when there is no `onCaughtError`.

`onCaughtError` also gets the first error if that of the cleanup takes its place while the `@catch` still waits for its data. Without an `onCaughtError`, `console.error` gets it, and the errors of cleanups that no `@catch` shows.
