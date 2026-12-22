---
'octane': patch
---

Fix `useSyncExternalStore` showing a stale value when the store changes while the component is only waiting to re-check derived signals it reads. This happened when a derived value recomputed to an equal result and the store then delivered a new value, for example when a store sends its current value as its subscription connects.
