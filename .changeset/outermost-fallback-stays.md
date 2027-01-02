---
'octane': patch
---

Remove what an outermost `<Suspense>` shows when the `key` around it changes after hydration. In a TanStack Start app with a `shellComponent` whose document had waited for data, the old page or "loading" stayed next to the new page for good. The same goes for the message of a `@catch` that fails itself and is replaced by that of an outer one.
