---
'octane': patch
---

Report a split `<Hydrate>` child that assigns a variable declared outside it, such as `count++`, with a clear compile error (`OCTANE_HYDRATE_CAPTURE_ASSIGNMENT`). It could never work: Vite stopped with an error about a constant in generated code, and with Rsbuild the page was built, but the assignment failed in the browser with "Assignment to constant variable".
