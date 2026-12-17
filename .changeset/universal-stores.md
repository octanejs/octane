---
'octane': minor
---

Universal renderers with `signal-bindings` now support `createStore(initial)`,
`use(store)` and `store.set(value)`. A DOM root and a Universal root can read
the same store. Unmounting either root leaves the other subscribed.
