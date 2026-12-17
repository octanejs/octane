---
'octane': minor
---

**Breaking:** Experimental shared stores now use `createStore(initial)` and
`store.set(value)` on both client and server. Replace `store.update(value)` with
`store.set(value)`. Reads with `use(store)` are unchanged.

The reducer overload is gone. If you dispatched actions, move the reducer to
the state owner and pass the resulting value to `set`. Don't pass an updater
function: the store saves functions as values.
