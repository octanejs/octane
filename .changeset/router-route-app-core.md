---
'@octanejs/app-core': minor
'@octanejs/vite-plugin': minor
'@octanejs/rsbuild-plugin': minor
---

Add `RouterRoute`, which serves an `octane/router` route tree from
`octane.config.ts`: `new RouterRoute({ path: '/', routes: '/src/routes.ts' })`.
The `routes` module default-exports the route list, or router options that
include it. The route answers its path and every path below it, behind more
specific routes.

Each request gets its own router. A POST goes through `handleRouterRequest`
(a native form's 303, a single-flight JSON response, or 403 from another
origin), and `router.load()` sets the status, redirect and head. Once the page
has rendered, the router's dehydrated state is written after it, and the
browser hydrates its router from that state, so hydration runs no loader. The
browser router starts each set of loaders inside `batchServerCalls`:
contextual `module server` reads made in the same tick go out as one request.
A `RouterRoute` hydrates fully; `hydrate: 'islands'` is rejected. The
production handler, the Vite dev server and Rsbuild all serve it.

A request path with a malformed percent escape now gets 400 from the
production handler instead of failing the request, and the built-in Node
server leaves it to the handler instead of answering 500.
