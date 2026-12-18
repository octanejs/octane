---
'octane': patch
---

Fix Valdi components declared alongside other bindings in one statement, such as `export const size = 2, Badge = () => <badge />;`. Each one is now registered as a component, so it renders through `<Badge />` from another module. Before, it compiled to a plain JSX helper, and a non-exported or `memo` one failed to compile.
