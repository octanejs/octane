---
"octane": patch
---

Split optional derived/computed signal graph and transition-fork capabilities behind `installDerivedGraph()` and `installPendingDerived()`, and gate native-read deferred-ref replay behind `NATIVE_REF_DRIVER`, reducing writable-only signal bundles (`signal-counter`) by ~9.2 KB raw (~2.8 KB gzip) without changing derived, resource, transition, or ref semantics.
