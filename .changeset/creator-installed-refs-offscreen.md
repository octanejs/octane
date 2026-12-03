---
"octane": patch
---

Install subtree ref detach and offscreen capture drivers from their creators so production bundles drop unused ref-walk and capture machinery when those capabilities are absent:

- Replace the eager `detachSubtreeRefs` and `withRefDetachSuppression` driver writes in `queueRefAttach` with a creator-installed `REF_ATTACH_DRIVER` guard, and keep `detachRegisteredSubtreeRefs`'s recursion on a local inner helper so `oxc` drops it completely in ref-free bundles (including ref-free Suspense/hydration shells).
- Replace `unmountScope`'s `collectVisibleSubtreeRefs` + `withRefDetachSuppression` allocation on aborted mounts with a scoped `ABORTED_UNMOUNT_ROOT` guard that preserves independent root unmounts and renders without retaining `activity.ts` or `withRegisteredRefDetachSuppression` in ref-only client bundles.
- Gate `beginRootRender`, `commitRootTransactions`, and `rollbackRootRender`'s root `OffscreenCapture` creation/splice/discard behind a creator-installed `CAPTURE_DRIVER` (installed lazily on first commit work, hydration, signals, or boundary) and gate `renderedBlocks` tracking behind `NON_ROOT_CAPTURE`.
