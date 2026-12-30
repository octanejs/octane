---
'octane': patch
---

Hydrate a `<Hydrate>` inside another `<Hydrate>` when only the inner one uses a component or constant of the same file. Before, the page threw "… is not defined", and with an `independent` outer part the build could stop. The same goes for a component that one `<Hydrate>` uses and another shows only in static content (`split={false} when={never()}`).
