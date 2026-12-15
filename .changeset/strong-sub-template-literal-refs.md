---
'octane': patch
---

Keep a Strong ref array or literal prop stable inside a nested `() => @{ … }` template, a `@{ … }` child block, or a render function. These templates rebuilt the array on every render, so a callback ref was cleaned up and attached again on each update even when its members were unchanged.
