---
'octane': minor
---

Add experimental `createStore(initial, reducer?)` and `use(store)` for shared
state backed by Signals. Components subscribe to the stores they read and
`store.update` schedules a transition by default.
