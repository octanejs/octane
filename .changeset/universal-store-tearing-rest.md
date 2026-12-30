---
'octane': patch
---

In universal renderers, show one value of a store read with `use(store)`, or of a signal, when it changes while a transition is still rendering. Components that the transition adds could briefly show the old value next to the new one.

Also don't keep the `@catch` content of an error on screen when the store value that caused it changed before the transition finished. The component now renders with the current value, which also works for `useSyncExternalStore`.
