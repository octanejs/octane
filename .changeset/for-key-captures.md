---
'octane': patch
---

Let the key of a `@for` in returned JSX, or used as a value, read its component's locals and props. A local threw `ReferenceError` on the client, and `props` read another object, so rows kept their state when the key changed.
