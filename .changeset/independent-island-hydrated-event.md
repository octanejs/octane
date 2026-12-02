---
'octane': minor
---

Independent `<Hydrate>` widgets now dispatch a bubbling `octane:hydrated` event on their wrapper, once, after their first commit has run their mount effects and before captured input replays. An independent boundary never calls `onHydrated`, since its parent may never run on the client, so this event is how a page observes when each widget activates. Both activation paths fire it, the renderer and a `'use dom bindings'` program. A widget whose first render suspends fires it when that render commits, and one removed before it commits never fires it.
