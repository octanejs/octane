---
'octane': minor
---

Add experimental `createStore(initial, reducer?)` from `octane/signals/client`
and `use(store)` from `octane` for shared state backed by Signals. Components
subscribe to the stores they read and `store.update` schedules a transition
by default.
