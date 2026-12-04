---
'@octanejs/base-ui': patch
---

Make `useFloating` and the floating focus manager Strong-ready, and declare `useFloating` Strong. The floating tree keeps each node's floating context by id, so `useFloating` writes it only when the context changes instead of after every commit. The focus manager's initial-focus and return-focus effects run their bodies as Effect Events.
