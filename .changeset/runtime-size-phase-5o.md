---
'octane': patch
---

Decouple unkeyed element descriptors from keyed-list reordering and focus preservation via `enableKeyedDescriptors`, tighten `enableOrderedInputProps` on dynamic tags to ordered-input props/spreads, and align JSX `descriptorTagKind` component classification with `element-capabilities.js` (`Suspense`, `Activity`, `ViewTransition`, `ErrorBoundary`, `Hydrate`, `memo`, `lazy`, `createContext`, `forwardRef`, and immutable `const` components).
