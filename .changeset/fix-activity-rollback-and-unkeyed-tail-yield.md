---
'octane': patch
---

Preserve committed hidden `<Activity>` `useInsertionEffect` state when a Suspense-free transition slice is preempted, and yield before unmounting truncated tails in `reconcileUnkeyed` once the slice budget is exhausted.
