---
'octane': patch
---

Fix transitions that wait for data. When `start` from `useTransition` ran while a component below the hook still loaded the data of a `useDeferredValue`, the transition's change didn't show when the data arrived, and `isPending` stayed `true` until the next update. `isPending` also stayed `true` if an outer `@try` showed its fallback while the transition waited, or if another update replaced the data it waited for. If the end of such a transition asks for new data, the old content now stays on screen while it loads, instead of a fallback. A deferred value in a `memo` component also stayed old for good if its data arrived while an `<Activity>` hid it.
