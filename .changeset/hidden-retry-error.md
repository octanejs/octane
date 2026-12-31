---
'octane': patch
---

A failed request inside a nested `@try` no longer sticks while the outer `@try` still shows its `@pending`. If the component gets a new request before the outer content shows, its data now appears instead of the old error, and `onCaughtError` only gets the error that shows. If the nested `@try` has no `@catch`, the outer `@catch` stays when other data arrives, and an error that nothing catches is reported instead of lost.
