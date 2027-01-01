---
'octane': patch
---

With a `rootBoundary` in `octane.config.ts`, a page or layout that returns JSX becomes interactive. The browser dropped what the page returned, so it only showed the server's HTML, and a page rendered in the browser stayed empty. A function as the child of `<Suspense>`, `<Hydrate>` or a context now renders what it returns, too.
