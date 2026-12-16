---
'octane': patch
---

A portal body that suspends under `@try` or `<Suspense>` now keeps its hook state for the retry.

The body's `useMemo` and `useState` initialisers used to run a second time when the boundary retried, because the portal was only registered after its first render finished. The same component rendered inline already ran them once. A portal is now registered before its body first renders, so a retry resumes the same block, for both `{createPortal(...)}` in an element and a `createPortal(...)` value in a slot.

A portal that suspends on its first mount still lands after what its target already holds when it resolves, and a portal that was already mounted keeps its place when an update suspends.
