---
'octane': patch
---

Fix `useDeferredValue` next to a component that waits for data without a `@try` around it. The copy could keep the old value for good, and in a hidden `<Activity>` a copy with an initial value could render again and again until the data arrived.
