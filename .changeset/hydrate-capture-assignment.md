---
'octane': patch
---

Report a split `<Hydrate>` child that assigns a variable declared outside it, such as `count++`, with a clear compile error (`OCTANE_HYDRATE_CAPTURE_ASSIGNMENT`). Until now the bundler stopped with an error about a constant in generated code.
