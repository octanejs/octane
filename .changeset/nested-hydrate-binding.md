---
'octane': patch
---

Hydrate a `<Hydrate>` inside another `<Hydrate>` when only the inner one uses a component or constant of the same file. Before, this threw "Reviews is not defined", and with an `independent` outer part the build stopped.
