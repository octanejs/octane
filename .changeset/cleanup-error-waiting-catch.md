---
'octane': patch
---

Show the error of a cleanup when its `@catch` loads data and there is no `@pending` further out. Before, the page kept what it showed until then, even after the data was there, and only `onCaughtError` heard of the error. The same goes for an effect or a ref that throws as it starts.

If several such errors come before the data is there, the `@catch` shows the last one. A `reset` before that drops the message. If the data fails to load, the next `@catch` further out shows, as in React. If there is none, the root unmounts.

Start the request outside of the `@catch` content, or put a `@pending` around it. If every render starts a new request, the message can't show, and Octane gives up after the second one. If the `@catch` throws the promise itself instead of calling `use()`, it gives up after ten tries.

`onCaughtError` also gets the first error if that of a cleanup takes its place in a transition, while a `@pending` further out shows.
