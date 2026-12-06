---
'octane': patch
---

Decouple `<Activity>` visibility scheduling from Suspense so Suspense-free `<Activity>` bundles drop `tryBlock`, `handleSuspense`, `attemptHiddenReveal`, `renderVisibleTry`, `rollbackTransitionJournal`, `hideActivityRefs`, `deactivateScope`, and `withholdHiddenActivityInsertions` cleanly while preserving full semantics across all Activity/Suspense initialization orders.
