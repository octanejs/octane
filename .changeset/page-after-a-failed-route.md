---
'@octanejs/tanstack-router': patch
---

Show the next page after a route that failed, with the compiled router. If a route threw `notFound()` while it rendered and showed its own `notFoundComponent`, the next page was blank, and so was every page after it until a reload. If a route showed its own `errorComponent`, a next route without one showed the error page of the root route.

A `notFound()` from a route with neither of them now shows the nearest `notFoundComponent` above it, or else the default error page. From a route that has only an `errorComponent`, it shows the default error page, as with the ordinary router. All of these left the page blank. A navigation that ends in the default error page also finishes.
