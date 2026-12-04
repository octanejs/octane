---
'@octanejs/base-ui': patch
'@octanejs/base-ui-utils': patch
'@octanejs/floating-ui': patch
'@octanejs/tanstack-router': patch
'@octanejs/tanstack-start': patch
'@octanejs/three': patch
---

Close each Strong declaration over its own imports, so a Strong module no longer loads a module of the same package that compiles without Strong mode. Each newly declared module already passes Strong mode unchanged.

- `@octanejs/base-ui` declares `merge-props` and the Collapsible panel and trigger data attributes. `floating-ui-react/types.ts` leaves the declaration, because it re-exports the non-Strong `floating-ui-react` barrel.
- `@octanejs/base-ui-utils`: the `./store` entry module leaves the declaration, because it re-exports the non-Strong `StoreInspector`.
- `@octanejs/floating-ui` moves `deepEqual`, `getDPR`, and `roundByDPR` into their own module, so `useFloating` stops loading the hook helpers, and declares that module and `internal.ts`.
- `@octanejs/tanstack-router` declares its asset-key, router-context, and history-state modules.
- `@octanejs/tanstack-start` declares its client `hydrateStart` module.
- `@octanejs/three` declares the core driver, props, attach, constructor, catalogue, and event modules, and the web `measure` module.
