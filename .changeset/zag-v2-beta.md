---
'@octanejs/zag': minor
---

Move the Zag binding to the Zag v2 beta, `2.0.0-next.9`. This is a breaking change: component packages such as `@zag-js/dialog` must be on the same v2 version, and they have their own API changes.

`useMachine`, `normalizeProps`, `Portal`, `mergeProps` and `useSyncExternalStore` are still exported and called the same way. A service's functions now keep their identity between renders, events sent before a machine starts run once it does, and machine effects can use `watchEffect`. `@zag-js/store` is no longer a dependency. See the package README for moving from v1.
