---
'octane': patch
---

In Strong mode, a ternary that selects an explicit `@{ … }` component prop now
passes a render block just like a directly supplied block. Its body runs in the
receiving scope. Plain JSX alternatives remain inspectable elements.
