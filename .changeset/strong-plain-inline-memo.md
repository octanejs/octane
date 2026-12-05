---
"octane": patch
---

Production client builds now inline `useMemo`, `useCallback`, and Strong's declaration caches in Strong `.ts`/`.js` modules, as they already did in ordinary modules, instead of leaving them as runtime hook calls.
