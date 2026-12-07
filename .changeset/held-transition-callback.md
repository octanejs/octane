---
'octane': patch
---

When a suspended transition renders again, a component it mounts no longer receives a `useCallback` or function-valued `useMemo` from the dropped render. That function closed over the dropped render's refs and state, so, for example, a router `Link` mounted in that transition could ignore its first click. A function is reused only by the component instance that created it, and a memoized `lazy()` component is still reused so its load is not restarted.
