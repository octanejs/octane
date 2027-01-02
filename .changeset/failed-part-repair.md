---
'octane': patch
---

Show a part again when an update repairs it while its `@catch` still waits for data and a `@pending` further out shows. The update was lost, and the error appeared as soon as the data was there. As in React, the part keeps its state, and `onCaughtError` only gets the error if the `@catch` shows. An error of an effect, a ref or a cleanup in that part is always reported.
