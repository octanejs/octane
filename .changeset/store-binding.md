---
'octane': minor
---

Add `storeBinding(store)` to `octane/signals/renderer`. It gives a host that renders outside Octane, such as a React tree using `useSyncExternalStore`, a stable `subscribe` and a `getSnapshot` of the store's committed value. Writes still go through `store.update`.
