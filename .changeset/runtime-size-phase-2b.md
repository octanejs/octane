---
"octane": patch
---

Split optional derived/computed signal graph and transition-fork capabilities behind `installDerivedGraph()` and `installPendingDerived()`, reducing writable-only signal bundles (`signal-counter`, `shell`, `shell_client`) by ~7.7 KB raw (~2.3 KB gzip) with zero regressions on non-signal Vite or esbuild bundles.
