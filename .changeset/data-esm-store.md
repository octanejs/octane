---
'octane': patch
---

Resolve `octane/data` and `octane/data/server` to the same ES modules for `import` and `require()`. This fixes cold `useRead` calls during React and Octane server rendering without prefetching.
