---
'octane': patch
---

Keep the long-task advice for a slow call in a Strong module accurate. A slow
`useImperativeHandle`, `useLayoutSnapshot`, `useTrackedLayoutSnapshot` or
`useSyncExternalStore` callback no longer gets the advice written for a
`useEffect` beside it. A long handler or render body no longer slows the
development compile: one with 400 statements took about 12 seconds and now
compiles in under a tenth of a second. After a hot update leaves a component
with no advice, its warning no longer shows the advice from before the edit.
