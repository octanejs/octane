---
octane: patch
---

Reduce client runtime and signal bundle size by moving optional native-read publication receipts, deferred-ref tracking, witness collection, and declaration-invocation lookup out of the base native-read driver, moving cold `ScopedNode` accessors and `Descriptor[SIGNAL_SAME_CAPTURE]` off base prototypes, and gating `frontierRootMount`, Activity drain bookkeeping, ref-suppression wrappers, and capture-dispatch controlled restores behind their existing capability flags.
