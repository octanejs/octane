# Router

`octane/router` is a data router whose route data is signal state. It is
specified by the [octane/router RFC](https://github.com/octanejs/octane/issues/3001).
It is in beta: this page covers what ships today, and the last section lists
what the RFC still plans.

| Entry | What it holds |
| --- | --- |
| `octane/router` | Routes, the router, its components and hooks. Environment-neutral. |
| `octane/router/boundary` | `RouteBoundary`, the per-route `@try` for `pending`, `catch` and `notFound`. |
| `octane/router/server` | `routerScript`, `renderHead` and `handleRouterRequest`. |

## Define routes

Routes form a tree. A child's path is relative to its parent's, and paths use
TanStack Router syntax: `$param`, `{-$optional}` and `$` for the rest of the
path, available as `params._splat`.

```ts
import { createRouter, notFound, redirect, route } from 'octane/router';
import { RouteBoundary } from 'octane/router/boundary';
import * as v from 'valibot'; // any Standard Schema
import { Shell, Home, Thread, ThreadPending, ThreadError } from './views.tsrx';

export const thread = route('thread/$id', {
	search: v.object({ page: v.optional(v.number(), 1) }),
	beforeLoad: ({ context }) => {
		if (!context.user) throw redirect('/login');
	},
	loader: async ({ params, search, signal }) => {
		const thread = await fetchThread(params.id, search.page, { signal });
		if (!thread) throw notFound();
		return thread;
	},
	defer: { comments: ({ params }) => fetchComments(params.id) },
	head: ({ loaderData }) => ({ title: loaderData.title }),
	action: reply, // usually a `module server` function
	component: Thread,
	pending: ThreadPending,
	catch: ThreadError,
	staleTime: 30_000,
});

export const router = createRouter({
	routes: [route('/', { component: Shell, children: [route('/', { component: Home }), thread] })],
	context: { user: currentUser() },
	boundary: RouteBoundary,
});
```

Matching ranks static segments above parameters, parameters above optional
parameters, and those above a splat, at every depth, and backtracks, so
`/blog/new` wins over `/blog/$slug`. A route whose children include an index
route (`'/'` or `''`) is a layout; its index child renders at the same path.
A route whose path is only `_name` segments is a pathless layout: it wraps its
children and adds nothing to their URL, so
`route('_auth', { component: AuthLayout, children: [route('login', …)] })`
matches `/login`, and `/_auth` matches nothing.

Route options:

- **`search`** validates search params with a Standard Schema (valibot, zod,
  arktype) or a function. A child's search includes its parents'. Search
  values that are not plain strings travel as JSON, and the parsed record is
  structurally shared, so an unchanged search keeps its identity. A failure
  throws `SearchParamError` to the route's `catch`.
- **`loader`** starts when a navigation selects the route, before anything
  renders. It receives `params`, `search`, `deps`, the merged `context`, an
  abort `signal`, and `parentData(route)`, which waits for an ancestor's data
  and is the only way to add a wave.
- **Loader dependencies are inferred.** The router records which search keys a
  loader reads; a change to one reloads it, and a change to any other key does
  not. `loaderDeps: ({ search }) => ({ page: search.page })` replaces inference
  and keys a cache entry per value.
- **`beforeLoad`** runs parent first, one after another, before any loader. It
  may be async. Its result merges into `context`. It may throw `redirect(to)`
  or `notFound(data)`.
- **`defer`** declares non-critical data: one resource per key, started with
  the loader, that does not block the match. Read it in a `@try` with
  `useDeferred$('comments').get()`. `{ load, kind: 'stream' }` makes an async
  iterable a live stream.
- **`head`** contributes title, meta and links. The deepest title wins, and
  meta tags merge by `name` or `property`.
- **`action`** handles form submissions to the route (see Mutations).
- **`pending`, `catch` and `notFound`** give the route its own boundary. Without
  them, suspension and errors reach the parent's. They need
  `boundary: RouteBoundary`, so that an app without route boundaries ships no
  boundary runtime. `createRouter` throws when a route declares one without it.
- **`staleTime`** (default 0), **`gcTime`** (default 300 000 ms) and
  **`preloadStaleTime`** (default 30 000 ms) set the match cache's lifetimes.
- **`shouldReload(ctx)`** and **`tags`** narrow revalidation.
- **`snapshot: { capture, restore }`** saves ephemeral state, such as a draft,
  with the history entry, and restores it on back/forward.

`route()` returns typed accessors, so a component never repeats a path:
`thread.useLoaderData()`, `thread.useSearch()`, `thread.useParams()`,
`thread.useActionData()` and `thread.useDeferred$(key)`. They work in the
route's own component and in any component below it. `ParamsOf<'/thread/$id'>`
gives `{ id: string }`.

Augment `Register` to type the router for the whole app:
`declare module 'octane/router' { interface Register { router: typeof router; paths: '/' | '/thread/$id' } }`.
`router` types `useRouter()`. `paths` checks the targets of `Link`, `navigate`
and `preloadRoute`: each must match a registered path, with an optional search
or hash, or be relative (`./x`, `?page=2`, `#top`). `'/thread/$id'` accepts
`/thread/` followed by any string. File routes register `paths` for you.

## File routes

The Vite plugin (`octane({ routes: true })` from `octane/compiler/vite`) and
the Rspack plugin (`new OctaneRspackPlugin({ routes: true })`) generate the
route tree from the files under `src/routes`. They write it to
`src/routeTree.gen.ts` before a build, and again when a route file is added or
removed. `routes: { dir, out }` moves either path. Pass the tree to the router:

```ts
import { createRouter } from 'octane/router';
import { routeTree } from './routeTree.gen.ts';

export const router = createRouter({ routes: routeTree });
```

File names follow TanStack Router's flat routes. A `.` or a directory nests a
segment, so `thread.$id.tsrx` and `thread/$id.tsrx` are the same route.

| File | Route |
| --- | --- |
| `__root.tsrx` | The root layout, around every route |
| `index.tsrx`, `thread/index.tsrx` | `/`, `/thread` (its parent's index) |
| `thread.tsrx` | `/thread`, the layout of the routes below it |
| `thread.$id.tsrx` | `/thread/$id` |
| `{-$lang}.about.tsrx` | `/about` and `/fr/about` |
| `files/$.tsrx` | `/files/…`, the rest of the path in `params._splat` |
| `_auth.tsrx`, `_auth.login.tsrx` | A pathless layout around `/login` |
| `-components/Button.tsrx` | Nothing: a `-` prefix leaves a file or directory out |

A route nests under the nearest route file above it. When there is none, the
missing segments join its own path: `thread.$id.tsrx` with no `thread.tsrx` is
a child of the root at `thread/$id`. A `_name` segment without its own file
only groups files. Two route files that match the same URL are an error,
unless one is inside the other, as an index is inside its layout. Tests and
declaration files are not routes.

Each route file default-exports its component, and the tree imports every
component on demand, the root's included. A navigation starts a route's
imports beside its loaders and holds the current screen until both are ready;
`preloadRoute` and `Link`'s preloading start them too, and a server `load()`
waits for them, so the server render does not suspend on them. Hydration
keeps the server's nodes until the browser's imports arrive.

Beside a route file, `thread.$id.pending.tsrx`, `thread.$id.catch.tsrx` and
`thread.$id.notFound.tsrx` give the route its boundary components, also
imported on demand; they need `boundary: RouteBoundary`, as in code routes.
`thread.$id.route.ts` holds the route's other options:

```ts
// src/routes/thread.$id.route.ts
import { route } from 'octane/router';

export const Route = route('/thread/$id', {
	loader: ({ params, signal }) => fetchThread(params.id, { signal }),
});
```

It declares the route's full path, with its `_name` segments, and ends in `/`
for an index route: `route('/thread/')` for `thread/index.tsrx`. A path that
does not match the file name throws when the tree loads. The generated tree
attaches the components and children to this same `Route`, so the component
reads `Route.useLoaderData()`. A component given in the `.route.ts` file and
in its own file throws as well.

The generated file follows no formatter's style, so leave `routeTree.gen.ts`
out of formatting and linting. TanStack's `[.]` escapes, directory `route.tsx`
layouts and `posts_` un-nesting are not supported.

## Render

```tsrx
import { Link, Outlet, ScrollRestoration, useNavigation } from 'octane/router';
import { thread } from './routes.ts';

export function Shell() @{
	const navigation = useNavigation();
	<main data-busy={navigation.state !== 'idle'}>
		<ScrollRestoration />
		<nav><Link to="/thread/1">{'Thread 1'}</Link></nav>
		<Outlet />
	</main>
}

export function Thread() @{
	const data = thread.useLoaderData();
	<h1>{data.title as string}</h1>
}
```

Mount it with `createRoot(container).render(RouterProvider, { router })`.

- `<Outlet />` renders the next matched route. A route without a `component`
  renders its outlet.
- `<Link to>` renders a plain `<a href>`. An unmodified primary click navigates
  in place; a modified click, a non-`_self` target or a prevented click is left
  to the browser. `preload` is `intent` (the default: `preloadDelay` ms, 50,
  after pointer or focus arrives), `viewport`, `render` or `false`. `replace`,
  `state`, `resetScroll` and `viewTransition` pass through to `navigate`.
- Hooks: `useLoaderData()`, `useSearch()`, `useParams()`, `useLocation()`,
  `useMatch()`, `useMatches()`, `useNavigation()`, `useNavigate()`,
  `useActionData()`, `useDeferred$(key)`, `useFetcher()`, `useBlocker()`,
  `useViewTransitionState(to)` and `useRouter()`.
- `<ScrollRestoration />` saves window scroll per history entry and restores it
  on back/forward; new navigations scroll to the hash or the top unless
  `resetScroll: false`. `useScrollRestoration(ref, id)` does the same for an
  element.

## How navigation loads data

- **Every loader starts in the same tick.** A navigation matches the URL, runs
  the `beforeLoad` chain, creates one explicit signal scope per match, keyed
  `route:<id>:<params>`, and creates its loader resource, which starts the
  load, all before anything renders. Nested routes therefore load in one wave.
- **The current screen stays committed.** The navigation writes the router's
  location inside `startTransition` unless every match's data is already
  ready, so the old screen holds until the new one can show. `{ urgent: true }`
  commits at once.
- **A match that stays on screen is not reloaded.** Navigating between
  siblings loads only the changed leaf; its layouts keep their nodes. A
  search-only change renders only the location's readers.
- **Entries are cached.** A match revisited within `staleTime` commits from
  cache with no load; after it, it commits from cache and revalidates in the
  background. A link to the current URL revalidates its stale loaders. An
  entry no screen shows is disposed `gcTime` after it was last shown.
- **A superseded navigation is aborted** through the loader's `signal`, and its
  result never commits.
- **Preloading** (`<Link preload>` or `router.preloadRoute(href)`) runs the same
  matching and loaders with no transition and no render, and holds the entries
  for `preloadStaleTime`; a navigation in that window adopts them.
- **`router.invalidate({ route, tags, filter })`** and `router.refreshAll()`
  reload active loaders and mark cached ones stale.

## Navigation

- `router.navigate(href, options)` returns a promise that settles once the
  navigation has been written or cancelled. Options: `replace`, `state`,
  `shallow`, `urgent`, `resetScroll`, `viewTransition`.
- **Shallow navigation** (`shallow: true`) changes the URL and
  `location.state` without matching or loading, for modals and drawers.
- **Lifecycle:** `router.beforeNavigate(fn)` (call `event.cancel()` to stop
  it), `router.onNavigate(fn)` (a returned promise holds the commit) and
  `router.afterNavigate(fn)`, each with `{ from, to, type, shallow }`.
  `router.block(fn)` and `useBlocker(blocked)` cancel navigations, and prompt
  on unload, while blocked.
- **View transitions:** `navigate(href, { viewTransition: true })` runs the
  navigation transition tagged `nav-forward` or `nav-back` (or the `types` you
  pass), and the app wraps the outlet in `<ViewTransition>`. Pass Octane's
  `addTransitionType` as the router's `addTransitionType` option to tag them;
  it is an option so that apps without view transitions do not ship them.
- `redirect(to)` from `beforeLoad` or a loader replaces the navigation.
  `notFound(data)` renders the nearest route's `notFound`, or the router's
  `notFound` inside the root layout; an unmatched URL renders the latter too.

## Mutations

```tsrx
import { Form, useActionData, useFetcher } from 'octane/router';

export function Reply() @{
	const result = useActionData<{ ok: boolean }>();
	const like = useFetcher();
	<>
		<Form><input name="body" /><button type="submit">{'Reply'}</button></Form>
		<Form fetcher={like}><button type="submit">{'Like'}</button></Form>
	</>
}
```

- **`<Form>`** is a real `<form method="post">` posting to the route URL. It
  works before hydration and without JS (see the server section). After
  hydration the router intercepts the native `submit` and runs the deepest
  matched route's `action` with `{ params, search, formData, context, signal }`.
  `useNavigation().state` is `submitting` meanwhile, and `useActionData()`
  reads the result.
- **Forms revalidate, fetchers don't.** After a form's action, every active
  loader reloads, narrowed by `shouldReload` and `revalidate: [ids]`. A
  `useFetcher()` submission has its own `state`, `data` and `formData`, does not
  navigate, and revalidates nothing unless asked.
- **Single flight.** An action can answer revalidation itself:
  `set(route, data)` gives that route's loader its new value without a request,
  and `skip(route)` leaves a loader alone. With `singleFlight: true`, the
  router posts the submission to the route URL with
  `Accept: application/x-octane-route`; the server runs the action and the
  on-screen loaders (up to eight) and returns everything in one response.
- `fail(status, data)` returned from an action records `data` as its action
  data without revalidating; without JS, the server re-renders with `status`.
- `redirect(to)` thrown from an action navigates there.

## Server rendering and hydration

```ts
import { createMemoryHistory, createRouter, RouterProvider } from 'octane/router';
import { handleRouterRequest, renderHead, routerScript } from 'octane/router/server';

const router = createRouter({ routes, history: createMemoryHistory(url), isServer: true });
const posted = await handleRouterRequest(router, request, { buildId });
if (posted) return posted;
const { status, redirect, head } = await router.load();
if (redirect) return Response.redirect(new URL(redirect.to, request.url), redirect.status);
const { html } = renderToString(RouterProvider, { router });
// <head>${renderHead(head)}</head> … ${html}${routerScript(router)}
```

- A server router waits for `load()`, which runs `beforeLoad`, starts the
  critical loaders and awaits them (bounded by `criticalTimeoutMs`), and
  reports `status` (404 for `notFound`, a redirect's status, or an `onError`
  status), `redirect` and the merged `head`.
- `routerScript(router)` serializes each match scope's seed. A browser router
  created with `hydrate: true` reads it and seeds the same scopes, under the
  same keys, before their loaders start, so hydration runs no loader.
- `handleRouterRequest(router, request)` handles POSTs. A native form post runs
  the action and answers `303 See Other` (PRG), or returns `null` after `fail()`
  so the page re-renders with the action data. A single-flight post answers
  JSON. The on-screen keys a client sends only narrow what is returned; the
  request's own matches decide what runs.
- `buildId` on both sides turns a single-flight response from another build
  into a document navigation.
- `onError(error, { phase, routeId })` sees every `beforeLoad`, loader and
  action error and may return an HTTP status.

## In an app

`@octanejs/vite-plugin` and `@octanejs/rsbuild-plugin` serve a route tree with
a `RouterRoute` in `octane.config.ts`:

```ts
import { defineConfig, RouterRoute } from '@octanejs/vite-plugin';

export default defineConfig({
	router: { routes: [new RouterRoute({ path: '/', routes: '/src/routes.ts' })] },
});
```

`routes` is a project-root module ID. The module default-exports the route
list, or router options that include it, such as
`{ routes, notFound, boundary, singleFlight: true }`. The server and the browser
both import it. The browser learns its ID from the page, never from the config.

- **Paths:** the route answers its own path and every path below it, so
  `path: '/'` serves the whole site. Other `RenderRoute`s and `ServerRoute`s
  win where they are more specific. The route tree's paths are full paths: a
  `RouterRoute` at `/admin` matches tree paths that start with `/admin`.
- **Each request** gets a router over a memory history. A POST goes through
  `handleRouterRequest`: a native form post gets its `303`, a single-flight post
  its JSON, and a post from another origin `403`, under the same
  `server.rpc.allowedOrigins` as server functions. Otherwise `load()` gives the
  response its status, any redirect and the head. Once the page has rendered,
  the router's dehydrated state follows it as a route seed before `</body>`, so
  it includes what the render added to the match scopes.
- **The browser** waits for the document, then creates its router with
  `hydrate` set to that state, so hydration runs no loader, and renders
  `RouterProvider`. The route hydrates fully; `hydrate:
  'islands'` is rejected.
- **Server calls batch:** the app passes `batchLoaders`, which starts each set
  of loaders inside `batchServerCalls`. Contextual `module server` reads (those
  taking a `ServerCallContext`) that loaders make in the same tick, such as a
  layout's and its page's, go out as one request. A call made after an
  `await`, including after `parentData()`, is not in that batch. Neither are
  `defer` values, since one may be a stream.

## History

`createRouter` uses the browser history by default. Pass
`history: createMemoryHistory('/start')` in tests and on servers. Each entry
carries a key, which `location.key`, scroll restoration and snapshots use.

## Not yet available

These parts of the RFC are still planned:

- **Build integration (Phase 4):** the route-boundary compiler diagnostics, and
  the chunk manifest and modulepreload, for Vite and Rspack. File routes
  generate the route tree, and boundaries still come from
  `octane/router/boundary`. The `?server` import, which calls a route's
  `module server` functions without loading its component, is available now;
  see [SSR](./ssr.md).
- **app-core integration, the rest:** islands interplay and `<Hydrate>` per
  match. A `RouterRoute` hydrates fully.
- **`OCTANE_STRONG_EFFECT_NAVIGATION`**, per-route `pendingMs`/`pendingMinMs`
  (RFC Q4), devalue-typed loader data (Q3), `prerender` loaders, a devtools
  panel over `router.inspect()`, and migration guides from the React Router and
  TanStack Router ports.
- **Performance:** the `router-data` benchmark's `octane-router` target matches
  `octane-floor` on every request and wave count, but not yet its CPU time on
  synchronous navigations or its bundle size (RFC section 10).
