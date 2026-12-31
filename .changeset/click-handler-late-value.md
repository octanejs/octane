---
'octane': patch
---

Fix pages that failed while rendering with "Cannot read properties of null (reading 'id')" because of a handler such as `onClick={() => save(user.id)}`, before `user` was loaded and before any click. A handler that calls a global function of a script that loads later failed the same way.

Such handlers also no longer pass the value from the last render instead of the value at the click. This affected variables, props and parameters that are assigned again without a render, fields of objects, imported variables that their own module changes, and globals such as `location.href` or `document.title`.
