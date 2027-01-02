---
'octane': patch
---

A call or a property read that is the direct child of a component in returned JSX, such as `<Theme value={name}>{readTheme()}</Theme>`, now gives the same result on the server and in the browser. Before, the server evaluated it outside `<Theme>` and the browser inside it, so hydration could throw the page away. A `<Suspense>` around such a call now also shows its fallback on the server. In an app that uses signals, the server no longer runs such a call a second time outside the component.
