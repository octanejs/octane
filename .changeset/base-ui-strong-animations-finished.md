---
'@octanejs/base-ui': patch
---

Declare `useAnimationsFinished` and `useOpenChangeComplete` as Strong. Strong now accepts the `flushSync` calls that commit finished callbacks, because they run in animation promise callbacks and microtasks rather than during render or an effect (octanejs/octane#3277). Neither module's source changes.
