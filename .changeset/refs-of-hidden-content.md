---
'octane': patch
---

Give each ref its element once when it shows, and take it back once when it's hidden.

If an update showed a new element, or changed a ref, and other content in the same `@try` waited for data, the ref could be called with `null` before it ever got its element. That also happened to a callback that returns a cleanup, so `ref={(element) => { element.addEventListener(…); return () => … }}` threw an error. If the update was a transition and the content failed, the old ref never gave its element back, and its listener stayed.

Also, if the update that shows a hidden `<Activity>` changes a ref from a spread, the ref from before no longer gets the element.
