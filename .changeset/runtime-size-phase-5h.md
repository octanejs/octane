---
'octane': patch
---

Decouple Suspense-free inline `<Hydrate>` boundaries and independent islands from `runtime/suspense.ts` via an optional hydrate-suspense driver and dedicated `__HydrateSplit` entry, dropping unused Suspense, try-block, and hidden-reveal runtime code from deferred-hydration bundles.
