---
'octane': patch
---

Fix transitions next to a `useDeferredValue` that loads. When `start` from `useTransition` ran while a component below the hook still waited for the data of its deferred value, the transition's change didn't show when the data arrived, and `isPending` stayed `true` until the next update. A deferred value in a `memo` component also stayed old for good if its data arrived while an `<Activity>` hid it.
