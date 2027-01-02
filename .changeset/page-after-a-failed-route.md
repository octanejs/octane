---
'@octanejs/tanstack-router': patch
---

Show the next page after a route that failed, with the compiled router. If a route threw `notFound()` while it rendered and showed its own `notFoundComponent`, the next page was blank, and so was every page after it until a reload. If a route showed its own `errorComponent`, a next route without one showed the error page of the root route.

A `notFound()` from a route without a `notFoundComponent` now shows the one of the root route, or else the default error page. Both left the page blank. A navigation that ends in the default error page also finishes.
