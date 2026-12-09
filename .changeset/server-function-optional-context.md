---
'octane': patch
---

A `module server` function declared with an optional context, such as `context?: ServerCallContext`, can now be called from the page in editors and `octane-tsc`, with or without call options. Before, its parameters were typed `never`, so every call was an error.
