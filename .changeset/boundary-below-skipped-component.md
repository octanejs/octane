---
'octane': patch
---

Show the fallback of `<ErrorBoundary>` or `@catch` when a component inside it
throws because a context changed. If a component in between was skipped, the
boundary didn't get the error and the whole page was removed. That happened below
`memo`, and without `memo` when the provider takes `children`: for example when a
visitor signs out and a component still reads `user.name`.
