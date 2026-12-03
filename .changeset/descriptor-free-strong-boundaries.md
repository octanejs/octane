---
'octane': patch
---

Reduce production bundle size for compiled `.tsrx` / Strong-mode apps by keeping generic child-slot, return-value reconciliation, and keyed-list machinery unreachable from compiled boundaries, void lazy routes, and compiled portals:

- Lower direct `<ViewTransition>` tags (without spread or explicit `children` props) to an internal compiled boundary (`__ViewTransition`) that renders compiled children through `componentSlotChildren` without retaining `childSlot`, and treat `<ViewTransition>` as transparent in parallel-use warming so it never retains the generic `ViewTransition` component.
- Extend void-component import discovery and proof checks to top-level `lazy(() => import('./...'))` bindings so lazy `.tsrx` routes with void default exports compile to `componentSlotVoid` instead of `componentSlotFunction` while preserving separate code-split chunks.
- Lower compiled `@{ … }` and inline-JSX `createPortal(...)` calls on the client to `portalVoid`, avoiding `normalizePortalBody`, `genericPortalBody`, `childSlot`, and `renderReturnedValue`.
- Lower direct `<Suspense>` tags with Strong compiled `@{ … }` or empty (`null`/`boolean`/`""`/omitted) fallbacks to an internal compiled boundary (`__Suspense`) that renders children and fallback without retaining `childSlot` or `childrenTryBlock` while preserving the `'Suspense'` boundary name and SSR/hydration wire format, and accept bare `fallback={@{ … }}` in `<ErrorBoundary>` lowering.
- Guard `deoptItemBody`'s self-marked host-item helpers behind `HOST_BODY` and pass `mappedDeoptItemBody` directly from `mapSlot` so descriptor-free holes and non-`mapSlot` bundles drop those unused helpers.

On the `.tsrx` app-shell bundle benchmark, total gzipped size drops 17.0% on the client-only shell (`84,873` → `70,466` B) and 13.0% on the hydrated shell (`103,418` → `89,940` B), with mixed-dependency compat `.tsx` and dynamic descriptor paths unchanged.
