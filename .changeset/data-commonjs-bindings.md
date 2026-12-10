---
'octane': patch
---

Fix cold `useRead` calls when loading Octane Data with `require()`. The React and Octane bindings now share the CommonJS store, so server rendering can fetch a pending read without prefetching it first.
