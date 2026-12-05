---
'octane': minor
---

Extend cooperative transition time-slicing inside `<Suspense>`, `@try`/`@pending`, and `<ErrorBoundary>`/`@try`/`@catch` subtrees, including transitions triggered inside visible Suspense boundaries, fresh Suspense route mounts, nested boundaries, and later-slice suspensions or error catches.
