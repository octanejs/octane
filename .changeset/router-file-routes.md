---
'octane': minor
'@octanejs/rspack-plugin': minor
---

Add file routes to `octane/router`. With `routes: true`, the Vite plugin
(`octane/compiler/vite`) and the Rspack plugin generate `src/routeTree.gen.ts`
from the route files under `src/routes`, named as in TanStack Router's flat
routes. They write it before a build, and again when a route file is added or
removed. Each route's component, and its `pending`, `catch` and `notFound`
components, is imported on demand. A navigation, `preloadRoute` and a server
`load()` start those imports beside the loaders, and a navigation holds the
current screen until both are ready. A `name.route.ts` file beside a route
holds its other options as `export const Route = route('/full/path', { … })`,
and the tree attaches the route's files and children to that `Route`.

The generated tree registers its paths on `Register`, and the new `Href` type
checks `Link`, `navigate` and `preloadRoute` targets against them. Code routes
can register `paths` themselves. A route whose path is only `_name` segments
is now a pathless layout: it wraps its children and adds nothing to their URL.
Before, it matched `/_name`.
