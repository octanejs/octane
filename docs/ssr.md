# Server-side rendering

Octane ships a complete string SSR + hydration pipeline. This doc covers the
public API, how the pieces fit, and what is intentionally not built yet.

The entry points mirror React: `octane/server` is the request-time renderer
(`react-dom/server`) and `octane/static` is the static-generation renderer
(`react-dom/static`).

## Quick start

```ts
// entry-server.ts
import { prerender } from 'octane/static'; // async; awaits all Suspense data
import { App } from './App.tsrx';

export async function renderApp() {
	const { html, css } = await prerender(App, { title: 'Hi' });
	return `<!doctype html>
<html>
<head>${css}</head>
<body><div id="app">${html}</div></body>
</html>`;
}
```

```ts
// entry-client.ts
import { hydrateRoot } from 'octane';
import { App } from './App.tsrx';

hydrateRoot(document.getElementById('app')!, App, { title: 'Hi' });
```

The server build must compile components with the Octane compiler in
`mode: 'server'` (`@octanejs/vite-plugin` handles this automatically; SSR module
loading through Vite picks the server transform automatically).

Serve matching server and client compiler output. Signal control identities are
derived from authored source sites, not generated branch or loop helper names;
mixing HTML and client assets from different compiler/site-identity versions is
not a supported hydration boundary. Deploy and invalidate cached HTML/assets as
one matching build. This includes separately cached HTML fragments: key them by
the build that produced them or invalidate them when that build changes. A
document's hydration protocol marker does not validate the build of a fragment
inserted into it.

Subtrees can defer activation through [`<Hydrate>`](./deferred-hydration.md),
including native interaction capture and replay. `independent` boundaries can
activate without evaluating or hydrating their lexical parent, but their
activation still uses `hydrateRoot` and the renderer. The generated app bootstrap
also hydrates the composed root; an islands-only route that omits the shell's
client graph remains [proposed](./hydration-islands-plan.md).

If another renderer or an independent stream owns part of the server-rendered
DOM, use a permanent-static `<Hydrate split={false} when={never()}>` boundary to
preserve that range and `attachBehaviorRoot` from `octane/behavior` to attach
behavior without claiming reconciliation ownership. The
[behavior-only roots and external ownership guide](./deferred-hydration.md#behavior-only-roots-and-external-ownership)
covers range readiness, nested owners, delegated native interactions, and
disposal.

Fixed native presentation can also be authored once and adopted without the
renderer through [compiled DOM bindings](./deferred-hydration.md#compiled-presentation-on-existing-dom).
This updates declared properties on matching existing SSR nodes; structural
rendering and application event ownership remain separate.

### Share data within one server render

Wrap a loader once at module scope. Two components that call `use(getProduct(id))`
for the same ID during a render share one promise, even when Suspense retries.

```tsx
import { cache, use } from 'octane';
import { loadProduct } from './products';

const getProduct = cache(loadProduct);

function Title({ id }: { id: string }) @{
	const product = use(getProduct(id));
	<h1>{product.title}</h1>
}
```

Read hooks in the component, not inside the cached function. For example,
pass `use(Theme)` as an argument to a cached formatter. A cache hit skips the
function body, so reading context or a store there could reuse another
component's value.

Each string, static, prerender or streaming call owns a separate cache. Octane
keys results by the original function and arguments, comparing objects by
identity. The cache ends when rendering finishes, fails or is cancelled. It
does not seed the client cache.

In runtimes with `AsyncLocalStorage` (global or available through Node's
`process.getBuiltinModule`), a loader can call another cached function after
an `await` and still use the same request. Elsewhere, start shared reads before
the first `await`. Calls after it run uncached rather than risk reading data
from a different request.

### Stream data with signals

Use `query$` from `octane/signals` for data that the page needs. Read it with
`.get()` inside `@try`/`@pending`/`@catch`. While a query is waiting, the server
sends the pending content. When its first value arrives, the server sends the
ready HTML for that boundary. Separate boundaries let a fast section appear
without waiting for a slower one. If a query fails on the server, the boundary
renders its `@catch` content. If the pending content has already streamed, the
server sends the catch content as the boundary's replacement (see
[Render errors](#render-errors)).

```tsrx
import 'octane/signals';
import { title$, messages$ } from './chat-data';

export function Chat() @{
	<main>
		@try {
			<h1>{title$.get() as string}</h1>
		} @pending {
			<h1>Opening chat…</h1>
		} @catch {
			<h1>Could not load the title.</h1>
		}
		@try {
			<ul>
				@for (const message of messages$.get(); key message.id) {
					<li>{message.text as string}</li>
				}
			</ul>
		} @pending {
			<p>Loading messages…</p>
		} @catch {
			<p role="alert">Could not load messages.</p>
		}
	</main>
}
```

Here `chat-data` is your application's compiled data module: `title$` is a
`query$` returning a string, and `messages$` is a `query$` returning a list of
`{ id, text }` records. For multiple values, make the loader an async iterable
and pass `{ kind: 'stream' }` to `query$`. Each yield replaces the query's whole
value; it does not append to an array automatically. See the
[complete page and loader example](https://octanejs.dev/docs/signals#streaming-example).

The standard Octane fullstack host connects query results to the browser
automatically. It can receive them before the query module loads, so activating
the matching view does not start the same initial request again. A new selection
or an explicit refresh can still start a new request.

**Later yields carry data, not replacement HTML on every yield.** An active
view or binding displays those values. A deferred view keeps its initial server
HTML until activation, then adopts those nodes and catches up to the live data.
A stored ready snapshot on its own cannot continue a server stream: without the
matching result channel, an incomplete resource starts a new browser attempt.

This can show useful content earlier, avoid duplicate loading, and let component
code arrive later. It does not make the underlying database call faster. Result
payloads, capture code, and subscriptions also have a cost; measure the complete
page. The [conversation streaming benchmark](../benchmarks/conversation-streaming/README.md)
documents what its arrival, input-preservation, and request-reuse checks cover.

### Connect signals in a custom SSR host

When you call the streaming renderer yourself, enable query-result delivery with
`streamedSignals`. These options go in the third argument when passing a
component and its props:

```ts
import { renderToReadableStream } from 'octane/server';
import { Chat } from './Chat.tsrx';

// Called by your host for each response. It supplies the deployed build ID.
export async function renderChat(request: Request, buildId: string) {
	const identity = { buildId, documentId: crypto.randomUUID() };
	const stream = await renderToReadableStream(Chat, undefined, {
		signal: request.signal,
		streamedSignals: identity,
	});
	return { stream, identity };
}
```

The host must put the same identity in its browser bootstrap metadata and
consume `stream` as it arrives. Do not wait for `allReady` before consuming a
Web stream: backpressure can prevent it from finishing. A `buildId` identifies
matching server and client output; `documentId` identifies this response.
They are not user IDs. Query-free renders do not emit the result receiver.

Before importing modules that read document signals, install
`bootstrapStreamedSignalHydration` from `octane/hydration/streamed-signals`,
then pass its `signalOwner` to later `hydrateRoot` calls. If the host owns HTML
placement and only needs result delivery, choose `bootstrapStreamedSignalResults`
instead. Install one bridge per document. The
[custom-host example](./signals.md#server-owned-html-without-a-client-renderer)
covers the initial signal manifest, control binding, and cleanup.

Start that browser bootstrap while the response is still arriving if the page
needs live signals before the response ends. The standard host arranges this;
a custom host must arrange its own early script loading.

An envelope-owning host can place `earlySignalBootstrapScript({ nonce })` before
any bound controls or result frames, then pass `earlySignalBootstrap: 'external'`
to its fragment renderers. The script records early input and results. Live
computations still require the signal engine. Dispose the browser bridge when
its document owner ends, and keep initial-response streams finite; ongoing live
updates need a separately managed connection.

### Leading list ranges on an owned SSR host

`getLeadingHydrationListRange(host)` from `octane/hydration` returns the first
list's existing `start` and `end` comments, plus `emptyMarker` and `itemsMarker`
strings that preserve its binding receipt. It follows only consecutive leading
plain or counted wrapper ranges, without skipping content or searching later
lists or descendants. Incomplete, malformed or typed wrapper ownership boundaries
return `null`.

Use this only on the exact fully parsed host whose SSR range your application
already owns and has accepted. It discovers a boundary, not an ownership lease
or a general DOM insertion API. Preserve compiler-authored item receipts and
use the returned marker values when an owned recovery row changes an empty
list to items or is cleared before hydration. Hydrate with the corresponding
accepted rows so the renderer can adopt those same nodes.

### Run an SSG script directly

When a server or SSG entry runs outside Vite, preload Octane's compiler before
the entry point:

**Node**

```sh
node --import octane/compiler/register entry-server.ts
```

**Bun**

```sh
bun --preload octane/compiler/register entry-server.ts
```

The preload is a server-only compiler pipeline. It compiles imported `.tsrx`
and `.tsx` components, assigns hook slots in imported plain `.ts`/`.js` custom
hooks, and resolves extensionless local imports such as `./App` under Node. Node
uses synchronous `node:module.registerHooks`; Bun uses an equivalent native
runtime plugin. Node 22.22.2 or newer is required, and Bun 1.3.14 is covered by
the integration suite.

Every bare `octane` runtime import in the loaded server graph targets
`octane/server`, including authored source dependencies that keep their manual
hook slots and otherwise pass through unchanged.

Do not use this preload for a browser entry: Vite, Rsbuild, or another Octane
build integration must produce the client compilation and bundle instead.

### Development and production in Node

Resolvers that apply the `node` export condition (Node, Bun, Deno, and
server builds from Vite, webpack, or Rspack) and every `require()` load a
build in which each Octane module reads `process.env.NODE_ENV` once, while it
is first imported. Set `NODE_ENV` before the first Octane import; changing or
removing `process` afterwards does not switch modes or affect error messages.
Development checks on hot paths then cost a local read instead of a host
environment lookup.

Browser bundles resolve the default build, whose checks keep the literal
`process.env.NODE_ENV` expression for the bundler to substitute and remove.
Vite, webpack, Rspack, and esbuild's browser platform substitute it
automatically; a custom pipeline must define it (see
[Custom esbuild integrations](./getting-started.md#custom-esbuild-integrations)).
A browser environment that neither substitutes the expression nor provides a
`process` global is not supported.

## API

The three buffered renderers return `RenderResult` with `html` and `css`, plus
optional `head` and `signals` fields:

- `html` — the rendered markup, opened by a `<!--3-->` comment that names the
  hydration protocol version, including hydration markers and, when anything
  resolved, an inline `<script type="application/json" data-octane-suspense>`
  seed that hydration consumes. `hydrateRoot` renders a root whose output names
  another version, or none, on the client. Hoisted `<title>`/`<meta>`/`<link>` (rendered
  anywhere in the tree, each preceded by an adoption marker comment) are folded
  in by default — spliced into `<head>` when the render produced a document or a
  fragment beginning with an authored `<head>`, else prepended (React-19 resource
  hoisting). `hydrateRoot` accepts a container holding the whole prepended
  `html`: it moves the metadata into `document.head` and adopts it there.
  `headChannel: 'separate'` withholds
  them and returns them as `head` instead.
- `head` — the hoisted metadata on its own, present **only** under
  `headChannel: 'separate'` (see `RenderOptions`).
- `signals` — a native signal manifest, when present, containing the ready
  values represented by this result's HTML. It is a snapshot, not an ongoing
  result stream.
- `css` — deduped `<style data-octane="hash">` tags, one per style scope the
  request rendered: a component contributes one tag per children list that
  holds a `<style>` block (its output fragment, nested elements, the fragments
  of nested `@{ … }` blocks and control-flow branches, assigned templates), and
  an assigned theme block contributes its own. Rendering a captured theme class
  also collects that theme's CSS and applied dependencies, even if the class
  was read at module scope or cached during an earlier request. Unused imported
  themes do not add sheets to a response. Components inject in lexical pre-order. Place inside
  `<head>`. The client skips re-injecting any hash already present. (Kept as its
  own field because Octane has scoped CSS that React core does not.)

### `renderToString(component, props?, options?) => RenderResult` — `octane/server`

A single **synchronous** pass, no awaiting. A Suspense boundary that suspends
renders its `@pending` fallback; synchronously-resolved `use()` still seeds. Use
`prerender` when you need the data awaited. As with React's `renderToString`,
`hydrateRoot` renders a boundary the server left pending on the client, keeping
the server DOM around it, and reports it once through `onRecoverableError`.

As in React, every server renderer also takes an element in place of the
component and its props: `renderToString(<App {...props} />)` renders exactly as
`renderToString(App, props)`, so the HTML of either form hydrates through
`hydrateRoot(container, App, props)` and `hydrateRoot(container, <App {...props} />)`
alike.

#### Render errors

Octane handles render errors in authored error boundaries on the server as
well as in the browser. A `@catch` arm or `<ErrorBoundary>` fallback handles
render errors and rejected `use()` calls from its content, without reaching the
renderer's `onError`. If a streaming boundary has already sent its `@pending`
content, the server replaces it with the catch content when the rejection is
observed. An error thrown by the catch content continues to an enclosing
boundary.

`@pending` handles suspension, not errors. A `@try` with only `@pending`
passes a render error to an enclosing error boundary; a `@try` with only
`@catch`, like `<ErrorBoundary>`, passes suspension to an enclosing pending
boundary. Without a pending boundary, a synchronous render cannot complete and
an asynchronous shell waits. An error that reaches the root fails the render:
`renderToString` throws, `prerender` rejects, and a stream that has not sent its
shell fails through `onShellError` or a rejected `renderToReadableStream`.

JSX `<Suspense>` retains React-compatible server recovery when no authored error
boundary handles the failure: it reports the error through `onError`, ships its
fallback, and marks the boundary for a client render. If the fallback has
already streamed, a later instruction marks it. Hydration reports this recovery
through `onRecoverableError`; a client render error follows normal client error
boundary routing.

Running authored error boundaries during SSR is an intentional divergence from
React. It keeps pending and error states distinct and makes the same error UI
available on both sides of the render, without requiring an application to add
a loading fallback to contain a server error.

### `renderToStaticMarkup(component, props?, options?) => RenderResult` — `octane/server`

Like `renderToString` but produces clean, **non-hydratable** HTML: no
`<!--[-->`/`<!--]-->` block markers, no head-adoption markers, no suspense seed
script. For static pages / email.

### `prerender(component, props?, options?) => Promise<RenderResult>` — `octane/static`

Awaits **all** data: every `use(thenable)` resolves and Suspense boundaries
render their success arm. A rejection is a render error (see
[Render errors](#render-errors)). Use for SSG or any place that wants
fully-resolved HTML with no client fallback.

### `renderToPipeableStream(component, props?, options?)` — `octane/server`

Streaming SSR over Node-style streams (React `react-dom/server` parity, Octane
argument convention). Returns `{ pipe, abort }`; chunks buffer until
`pipe(destination)` is called. The **shell** — the full page with `@pending`
fallbacks for anything still suspended — flushes immediately; each Suspense
boundary then streams **out of order** as a hidden segment plus an inline
`$OCTRC` swap script when its data settles. A shell whose root renders
`<html>` leads the response with `<!DOCTYPE html>` (React Fizz parity —
streaming only; the buffered renderers stay doctype-free, also matching
React). Scoped styles flush with the shell
(before the body markup) and per-wave with their segment; hoisted head elements
render with the shell only. `hydrateRoot` on the client adopts the swapped-in
DOM byte-for-byte, including per-boundary `use()` value seeds. A boundary
whose segment has not arrived when hydration reaches it keeps the server's
fallback, as React leaves a pending dehydrated boundary, and the swap then
hydrates the segment's content. An update that reaches the boundary first
renders it on the client, and so does `$OCTRX`, which marks a boundary the
server's render failed, reporting it through `onRecoverableError`. Node
destinations honor `write(false)`/`drain`; destination errors or an early close
cancel the render.

A Promise or Context may also be rendered directly as a React-19-style Usable
node; nested Usables are unwrapped recursively. A pending Usable outside a
Suspense boundary delays the shell until it resolves. Streamed replacements are
parsed in their real HTML, table/select, SVG, or MathML context, so revealing a
boundary preserves both valid structure and namespace identity.

Synchronous iterable children, including generators, are materialized once and
use the same keyed hydration ranges as arrays. A thenable that settles while it
is first subscribed is unwrapped in that render without publishing a fallback.

`StreamOptions` extends `RenderOptions` with `onShellReady()`,
`onShellError(err)`, `onAllReady()`, `onHeadReady(head)`,
`onEarlyHydrationReady()`, and `injection`.
`onEarlyHydrationReady` tells a host that the shell uses signals that need
browser activation before the response finishes. It runs before the shell is
sent, after its query identities are prepared; feature-free renders do not call it.
`onHeadReady` fires only under `headChannel: 'separate'`, once, **before** the
shell is written and therefore before `onShellReady` and before
`renderToReadableStream`'s promise resolves, so a host still has time to place
the metadata in a template prefix it writes ahead of the render stream. It
carries the shell's metadata only; head elements hoisted inside a boundary that
streams later are still re-created client-side, while late-discovered Float
sheet resources ride the stream itself (see "Not built yet"). A recoverable error in
Suspense content reaches `onError`, preserves the emitted fallback, and marks
only that boundary for client rendering ([Render errors](#render-errors)). Calling `abort(reason)` reports the
reason for each abandoned pending task, preserves emitted fallbacks for client
recovery, closes the destination, and invokes `onAllReady` once as the terminal
readiness notification; an unpublished shell still fails only once through
`onShellError`.

#### `injection?: StreamInjectionSource` (Octane extension)

Merge a live stream of externally-produced HTML — typically framework data
`<script>` tags materializing as loaders settle (e.g. TanStack Start's data
stream) — into the response natively, instead of re-parsing the emitted HTML
for safe insertion points. The source is
`{ take(): string; subscribe(notify) => unsubscribe; done: Promise<void>; renderComplete?() }`:
the renderer `take()`s queued HTML and emits it verbatim, in push order, each
drain as its own transport chunk strictly **between** renderer chunks (every
such boundary is tag-complete by construction) — never before the shell.
`renderComplete()` fires exactly once when the renderer has finished producing
markup — after the last boundary segment on success, or on the abort/error
path before degraded terminal output — so a source can finalize asynchronous
serialization and then settle `done`.

When the shell is a document (`… </body></html>`), **document mode** engages:
renderer-owned leading scoped styles (one tag per style scope, deduped by
hash) and the hoisted-head buffer fold inside the authored `<head>` instead of
preceding `<html>`, and the closing tail is
split out and written **last** — injected chunks and streamed Suspense
segments land inside `<body>`, and the stream (tail included) closes only
once rendering is complete **and** `done` has settled, so late data scripts
are never dropped. (The `<!DOCTYPE html>` preamble is not injection-gated:
every streamed document render leads with it, see above.) `subscribe`
notifications drain promptly even while the render is idle awaiting `done`;
bound the wait with `signal` (a source that never settles `done` holds the
response open). A `done` rejection fails the stream through the same degraded
terminal path as `abort`. Without `injection`, streamed output is unchanged
apart from that doctype preamble (measured flat on the streaming-ssr
benchmark).

A streamed fragment that begins with an authored `<head>` receives hoisted
metadata and renderer-owned leading scoped styles inside that head. It has no
core-owned doctype and does not enter injection's document-tail mode.

### `renderToReadableStream(component, props?, options?)` — `octane/server`

The same streaming engine over web streams: resolves with a
`ReadableStream<Uint8Array>` once the shell is ready (rejects on a shell error).
Output is pull-driven and bounded by consumer backpressure; cancelling the
reader cancels the render. The stream's `allReady` promise settles when every
boundary chunk has been accepted by the consumer, so consume the stream
concurrently rather than awaiting `allReady` before reading. Same
`StreamOptions`.

### `RenderOptions`

- `streamedSignals?: { buildId, documentId, selectionGeneration?, maxFrameBytes?, maxTotalBytes?, timeoutMs? }`
  — deliver observed query attempts to the browser's streamed-result receiver.
  Use matching build/document identities in the browser bootstrap. The optional
  limits default to 4 MiB per serialized frame, 64 MiB per response, and 30 seconds
  waiting for producer progress. The timeout pauses while data is queued or waiting
  for the transport sink to accept it, and restarts for the next producer read.
  It is separate from the render's Suspense deadline and does not limit total
  response duration. Request cancellation, the inactivity timeout, and a
  cancelled reader release producers immediately, including one parked on an
  idle async iterator: the iterator's `return()` runs without waiting for its
  pending `next()`. An `async function*` upstream queues that `return()` behind
  its own pending `await`, so an idle source it wraps should also observe the
  request's abort signal.
  The automatic multiplexer permits 256 live channels, including an external
  injection source; completed, drained channels release their slot. An attempt
  observed while every slot is live is not streamed or announced, so the browser
  loads it itself; the other channels are unaffected. Repeated observation of
  the same attempt does not replay its result.
  Browser result receivers renew their inactivity timeout on accepted result
  frames; an idle channel still expires even while siblings make progress.
  Unlike the server's timeout, the browser's cannot see transport backpressure:
  it measures wall time between accepted frames, including the time a frame
  spends in transit. Give the browser bootstrap a `timeoutMs` that covers the
  server's plus the slowest expected transfer of one `maxFrameBytes` frame.
  NDJSON transports time each pending producer or network read, while browser
  queue/placement waits retain their own timeout. Byte limits and the pre-module
  mailbox's 256 selections / 512 result frames still apply: long streams need an
  installed, consuming receiver. See [custom SSR hosts](#connect-signals-in-a-custom-ssr-host).
- `initialDocumentSignals?: ScopeSeed` — share a host-emitted immutable initial
  document seed with matching root, deferred and streamed historical reads. Pass
  the same original seed to `hydrateRoot` (and independent-boundary bootstrap).
  Distinct entries remain in each boundary's manifest; this option never
  initializes live client state. See [initial document history](./signals.md#share-the-initial-document-history).
- `signalOwner?: SignalOwner` — share a request-local signal owner across sibling
  SSR regions. A supplied owner is borrowed: the host retires it when its work
  ends. Do not share mutable owners across requests.
- `earlySignalBootstrap?: 'external'` — omit the renderer's early capture script
  because the host has already emitted `earlySignalBootstrapScript()` before
  bound controls and streamed results. To capture native form commands before
  client registration, emit `earlySignalBootstrapScript({ formSubmissions: true })`
  and mark forms with `data-octane-capture-submit="behavior-id"`. Add
  `independentHydration: true` when the envelope contains independent widgets.
  See [parser-time form capture](./deferred-hydration.md#native-submissions-before-the-client-module-loads)
  for snapshots, behavior ownership, and bounded release.
- `nonce?: string` — CSP nonce stamped on every inline tag the renderer emits
  (style, suspense seed, swap-runtime, and recovery scripts). Applies to every
  buffered and streaming renderer.
- `onError?: (error) => void` — called with any error thrown during the render,
  before it propagates.
- `identifierPrefix?: string` — namespaces root-local `useId` values. Pass the
  same value to `hydrateRoot` and use distinct prefixes for sibling roots.
- `shellWitness?: (witness: ShellWitness) => void` — development only. Called
  once per construct and site that needs client code but renders outside every
  independent `<Hydrate>` island: an event handler or function form action, a
  ref, an effect or store-subscription hook, a controlled `value`/`checked` the
  user can edit, or a live signal-handle binding. Each witness names its `kind`,
  the prop, hook, or signal kind, and where known the host `tag`, the element's
  source `location`, and the rendering `component`. It reports what the render
  reaches, including a suspended `@try` arm it attempts, and never changes the
  output. The Vite dev server uses it to check
  [islands-only routes](#islands-only-routes). Production renders ignore it,
  because production compiler output erases static handler and ref props.
- `signal?: AbortSignal` — abort a suspended async/streaming render when the
  request dies; pending promises reject with `signal.reason` and streams cancel.
- `timeoutMs?: number` — per-render override of the suspense settle deadline;
  `0` disables it. Async renders only. It also bounds how long a resource reader
  may keep rethrowing thenables that have already settled.
- `headChannel?: 'fold' | 'separate'` — where hoisted `<title>`/`<meta>`/`<link>`
  go. `'fold'` (default) keeps React's resource-hoisting shape described above.
  `'separate'` withholds the metadata from `html`/the streamed shell and hands it
  over on its own: `RenderResult.head` for the buffered renderers,
  `StreamOptions.onHeadReady` for the streaming ones. A host that renders into a
  `<head>`-bearing template it owns, rather than rendering the document itself,
  needs `'separate'`: a body-only render has no `</head>` for the fold to target,
  so folding prepends the metadata into the body, where a `<title>` loses to the
  template's and a canonical or description is ignored. For a body-only render,
  `head + html` under `'separate'` is byte-identical to `html` under `'fold'`;
  folding into an authored `<head>` instead inserts the metadata inside it.

A fragment beginning with an authored `<head>` is suitable for server-only
composition when the host supplies `<html>`. It cannot be hydrated with
`hydrateRoot(document, FragmentPage)` because a Document root expects the
rendered `<html>` element. To hydrate a host-owned document, render a body-only
app with `headChannel: 'separate'`, place its metadata in the host's `<head>`,
and hydrate the app container inside `<body>`. To hydrate an entire Document,
render an `<html>` root.

### `setSsrSuspenseTimeout(ms)` / `getSsrSuspenseTimeout()`

Global default for the suspense settle deadline (10s initially). A
`use(thenable)` that never settles fails the render with a clear error instead
of hanging the request.

### `executeServerFunction(fn, body)` — `octane/server`

The metaframework's RPC executor for `module server` functions. The wire format
is devalue on both sides (so Dates/Maps/Sets/undefined/cycles round-trip): a
devalue-encoded argument array in, a devalue-encoded `{ value }` envelope out.
The Vite plugin loads it via `ssrLoadModule('octane/server')` so the executor
and the resolved server function share one SSR runtime.

Server-function requests accept only JSON `POST` bodies, require the browser's
origin to match the application, and default to a one-mebibyte encoded body
limit. Global Octane middleware runs before each action, so authentication and
authorization policies apply to server functions as well as ordinary routes.
Invalid requests never invoke the action, and internal exception messages are
not exposed in HTTP responses.

Configure larger bodies or explicitly trusted additional origins in
`octane.config.ts`:

```ts
import { defineConfig } from '@octanejs/vite-plugin';

export default defineConfig({
	server: {
		rpc: {
			maxBodyBytes: 2 * 1024 * 1024,
			allowedOrigins: ['https://admin.example.com'],
		},
	},
});
```

Origins must be complete HTTP or HTTPS origins, never wildcard, path, or
credential-bearing values. Explicitly allowed origins receive the browser's
required `POST` preflight and exact-origin CORS response headers; preflight
requests never execute authorization middleware or server actions. Forwarded
origin headers are used only when
`server.trustProxy` is explicitly enabled behind a trusted proxy. The same
policy applies to Vite, Rsbuild, and generated Node or Web Worker servers.

## How it works

- Server-compiled components are string emitters: static HTML interleaved with
  helper calls for dynamic holes, wrapped in `<!--[-->`/`<!--]-->` hydration
  markers that the client cursor walks during `hydrateRoot`.
- The server closes every range it opens. When something removes a closing
  marker before the page hydrates, such as an HTML minifier or proxy that
  strips comments, the client cannot tell where that range ends. The nearest
  Suspense or `<Hydrate>` boundary around it, or else the root, renders on the
  client instead of adopting the server HTML, and `onRecoverableError` reports
  it once (error #338). Keep comments when minifying server-rendered HTML.
- The server and the client must use the same version of these markers. A
  comment in each hydratable root's output names the protocol version the server
  wrote, even when no seed script is present. A root whose server used
  another version renders on the client instead of adopting the server HTML,
  reporting it once through `onRecoverableError` (error #348). Deploy the server
  and client bundles from the same Octane version.
- `<Activity mode="visible">` renders its children normally. A hidden Activity
  does not evaluate or serialize its children on the server; hydratable output
  retains only an empty internal range so `hydrateRoot` can build the preserved
  hidden client tree without disturbing neighboring server DOM. Static markup
  emits nothing for the hidden Activity.
- Suspense: an unresolved `use(thenable)` renders the nearest `@pending`
  fallback and suspends the pass. `prerender` awaits what suspended, caches the
  resolved values, and re-renders. To avoid re-serializing the whole static bulk
  on every level of a waterfall, it re-runs only the suspending **subtrees**
  between canonical full passes (a deep waterfall costs ~2 full passes + cheap
  subtree re-runs, not D+1 full passes). The emitted HTML always comes from a
  full pass, so hydration byte-format is identical either way. Resolved values
  are serialized into the seed script so hydration does not re-fetch or
  re-suspend. A rejection follows [render-error routing](#render-errors).
  Compiler-owned request factories consult their
  matching server-provided seed before running, while existing promises,
  contexts, and externally owned hydration promises retain their original
  ownership. Request-site metadata lives outside fulfilled values, and the
  undefined wire encoding escapes its string prefix, so sentinel-shaped user
  data remains ordinary data.
- `useId` counters are root-local. Server output is hydration-stable when the
  client passes the same `identifierPrefix`; distinct sibling roots should use
  distinct prefixes.
- Server hooks are render-only: state and reducers process bounded render-phase
  updates and expose the same current-state getter as the client, effects never
  run, and `useSyncExternalStore` reads `getServerSnapshot`.
- Renders are concurrency-safe: each pass saves and restores the ambient module
  state around its synchronous run, so overlapping requests cannot observe each
  other.
- Deep function-component trees retain bounded hook replay. Replay snapshots
  live outside the recursive invocation frame to reduce stack pressure; the
  conformance suite exercises a 1,000-level cold tree.

## SSR via the Vite plugin

`@octanejs/vite-plugin` gives file-based routing plus dev-server SSR: it matches
a route from `octane.config.ts`, loads the page module through Vite's SSR
pipeline, renders it with `renderToReadableStream()` — the shell flushes as soon
as it is ready and suspended boundaries stream in behind it — into `index.html`
around `<!--ssr-body-->` (`<!--ssr-head-->` receives the hydration data script
and the shell's hoisted `<title>`/`<meta>`/`<link>`; styles ride the stream), and
injects the hydration entry. The route renders into the template's
`<div id="root">` rather than as a document, so both dev and production request
`headChannel: 'separate'` and splice the metadata at `<!--ssr-head-->`: authored
metadata therefore lands in the real `<head>`, and hydration adopts those
elements from `document.head` instead of appending duplicates. Core's default
fold would instead prepend them inside `#root`. Note that core does not dedupe:
a `<title>` in the template and one in a component both ship, and the template's
wins by document order, so let the component own it. Route components
receive `{ params, url }`, and `router.preHydrate` names a client module whose
default export is awaited before `hydrateRoot` (e.g. an app router committing
its match tree). `module server` functions are executed through
`executeServerFunction`. For a custom server (see `examples/hacker-news`), write
your own `entry-server.ts` around `prerender()` or the streaming renderers and
serialize any app data (for example a dehydrated query-client cache) into your
own inline script. A custom server serves `module server` functions with
`createServerFunctions` ([below](#module-server-functions-in-a-custom-server)).

Development SSR validates native HTML element nesting while it renders,
including relationships that cross component boundaries. When the browser
would repair a placement before hydration (for example, a `<div>` inside a
`<p>`), Octane reports both authored locations in the server console. The check
targets parser repairs rather than the complete HTML content model, never adds
diagnostics to returned markup, and is removed from production compilation.
Hydration treats such a repair as a mismatch in development and production:
the nearest Suspense or `<Hydrate>` boundary around it, or else the root,
renders on the client instead of adopting the server HTML, and
`onRecoverableError` reports it once.

On the server, page and layout props also receive `state`, the same
request-scoped `Context.state` Map middleware populated. It is deliberately not
serialized; browser hydration receives only `{ params, url }`.

In production, `vite build` emits both bundles: hashed client assets in
`dist/client` and a self-contained SSR server at `dist/server/entry.js`
(exports `handler`/`nodeHandler`, auto-boots under `node`; preview with
`octane-preview`). The production handler streams through the same engine and
emits the same hydratable shape as dev — `server.render: 'buffered'` switches
it to the await-everything `prerender`. A deploy adapter prepares the output for
its host. `adapter: vercel()` from `@octanejs/adapter-vercel` emits Vercel's
Build Output API under `.vercel/output`. `adapter: cloudflare()` from
`@octanejs/adapter-cloudflare` switches the server bundle to a Worker target and
emits `dist/server/worker.js`; point a user-owned `wrangler.jsonc` at that entry
and configure Workers Static Assets with `directory: "./dist/client"`. Keep
Cloudflare's asset-first default, leave `assets.not_found_handling` unset or
`"none"` (both `"single-page-application"` and `"404-page"` can bypass SSR),
and enable `nodejs_compat`. The Worker passes `{ env, ctx }` through
`Context.platform` for bindings and `waitUntil`. Request abort signals reach both render modes;
the built-in Node bridge also waits for `drain` and cancels the render when the
response socket closes. Its HTTP transport negotiates streaming gzip for
eligible SSR and static text responses while preserving HEAD, partial,
pre-encoded, `no-transform`, and non-compressible responses.

The Node bridge builds each request URL from `http://` and the `Host` header,
which describe the hop it received. Behind a proxy that terminates TLS or
rewrites `Host` (Vercel Functions, nginx, a Kubernetes ingress), `Context.url`
then names a different origin than the browser's, and same-origin checks reject
legitimate requests. Set `server.trustProxy: true` when that proxy overwrites
`X-Forwarded-Proto` and `X-Forwarded-Host`: `nodeHandler`, the built-in server,
`octane-preview`, and the Vite and Rsbuild dev servers then take the URL's
scheme and host from those headers. Only the first entry of each is read. A
scheme other than `http` or `https`, or a host that is not a plain
`host[:port]`, is ignored, and the path and query always come from the request.
Leave it off when clients can reach the server directly, because they can set
these headers themselves. On Worker and other Web-standard hosts the platform
builds the URL, so there the option only affects the server-function origin
check.

The Node bridge, its static file layer, and the Vite and Rsbuild dev servers
read the request target the same way (`nodeRequestUrl` from
`@octanejs/app-core/node`). A target that starts with `/` is the whole path and
query on that origin, so `//evil.example/x` stays a path and never names
another host. An `http://` or `https://` absolute-form target
keeps its own scheme and host, as RFC 9112 requires. Any other target, such as
`*`, becomes a path under the root.

### Islands-only routes

A route whose interactive parts are all independent
[`<Hydrate>` islands](./deferred-hydration.md#independent) can skip hydrating its
shell. `hydrate: 'islands'` serves the same server-rendered document with a
second, renderer-free bootstrap entry:

```ts
export default defineConfig({
  router: {
    routes: [new RenderRoute({ path: '/', entry: '/src/App.tsrx', hydrate: 'islands' })],
  },
});
```

The shell's module, its layout, and the renderer never load in the browser. The
islands entry captures early input, joins streamed signals and the document
lifecycle, registers the page's independent islands, and then runs
`router.preHydrate`. The shell's CSS still ships with the route; its page chunk is
not preloaded. An island whose only child is a zero-argument
`'use dom bindings'` view activates without the renderer; any other island loads
the renderer through its own chunk, as before. Islands that become ready together
activate one per task, so input and paint are not held up behind all of them; see
[activation pacing](./deferred-hydration.md#activation-pacing).

When every `RenderRoute` uses `hydrate: 'islands'`, the production client build
also resolves Octane with the `octane-islands` package condition. The code that
keeps signal writes pending inside a transition, including resources and derived
values, then ships with the renderer, not the signal graph. Only renderer
transitions use it, so islands pages that load signals without the renderer
don't download it. Renderer pages and renderer islands load it alongside the
renderer and keep transition writes pending. An app that also
has fully hydrated routes keeps the default placement, so its renderer pages pay
nothing when they don't use signals. Another bundler can opt in by adding
`octane-islands` to its resolve conditions.

The shell is never hydrated, so the build rejects one that needs client work.
Outside its independent islands, the route's components may not use hooks,
event handlers, refs, controlled `value`/`checked`, ordinary `<Hydrate>`, `@try`,
signal reads or handle bindings, attribute spreads, or components Octane cannot
check, and the app may not configure `rootBoundary`. The build also fails if the
islands entry or the `preHydrate` hook reaches the renderer. This is a
conservative source check of the shell, not a semantic proof; anything it cannot
check is rejected. Client navigation into an islands-only route is not
supported, and the Rsbuild integration refuses the option for now.

The dev server also checks what each request's render reaches. When an
islands-only shell renders an event handler, ref, effect or store subscription,
editable controlled value, or live signal binding outside its independent
islands, the server warns once with the element's source location or the
component's name, and keeps serving the route. This follows components passed
by reference, aliases, spreads, and elements that helpers create, which a source
check cannot follow, but it sees only the branches a request renders.
Production servers do not run it: production compiler output drops static
handler and ref props before rendering, and the routes stream per request, so
there is no build-time render to check.

### Root boundaries, server functions, and CSP

`rootBoundary` uses importable component entries so the same pending/error UI
can be loaded by dev SSR, the production server bundle, and the browser hydrate
entry. A string selects a module's default (or first PascalCase) export; use an
`[exportName, path]` tuple for an explicit named export:

```ts
export default defineConfig({
  rootBoundary: {
    pending: '/src/RootPending.tsrx',
    catch: ['RootCatch', '/src/RootCatch.tsrx'],
  },
  // ...router
});
```

The catch component receives `{ error, reset }`; the pending component receives
no props. When both are configured, the catch boundary is closest to the route
and the pending boundary wraps it. Suspensions select the pending UI; route
render errors select the catch UI on the server and client (see
[Render errors](#render-errors)). Paths must be Vite-root paths. `index.html` must contain exactly one
`<!--ssr-head-->` marker, one `<!--ssr-body-->` marker, and one closing `</body>`
tag; builds now fail with an actionable error when that hydration contract is
malformed.

Server functions are declared and imported in the same full-compiled `.tsrx` or
`.tsx` file. The client compiler replaces the local import with an RPC stub; dev
registers it in Vite's SSR module graph, while production adds a static server
import:

```tsrx
module server {
  import { database } from './database.js';

  export async function saveName(name: string) {
    return database.users.save({ name });
  }
}

import { saveName } from 'server';
```

Only named imports/exports are supported. Arguments and results use devalue, so
Dates, Maps, Sets, `undefined`, and cyclic values survive the round trip.

On the server a component's call runs in the same process, and `use()` seeds its
result into the page, so hydration uses it without calling the server. A promise
derived from the call with `then`, `catch` or `finally` is seeded the same way;
one built by `Promise.all` or an async function is seeded as JSON, as any other
promise is. An export that takes a `ServerCallContext` returns plain data to the
browser, so server rendering fails on a result the browser could not receive,
such as a `Map` or a `BigInt`, or on a stream, which hydration cannot read back.

Another module calls a file's server functions by importing the file with a
`?server` query. It receives every export of the `module server` block and none
of the component, so a route's loader module can call them before the
component's chunk loads:

```ts
// src/routes/thread.route.ts
import { getThread } from './thread.tsrx?server';
```

The browser gets the same RPC stubs, under the same ids, as the file's own
`import … from 'server'`. On the server the import re-exports the plain
module's functions, so the block still evaluates once.

TypeScript can't resolve a query, so the Vite and Rspack plugins write
`src/serverImports.gen.d.ts`, which types each `?server` import under `src` with
the block's functions as the file's own `import … from 'server'` sees them.
`?octane-worker` imports get `src/workerImports.gen.d.ts` the same way.
Commit it, so a typecheck that runs before any build reads it. It declares one
ambient module per imported file name, such as `'*/thread.tsrx?server'`, so two
imported files that share a name can't both be typed: neither is, and the build
warns until one is renamed. An alias such as `@/routes/thread.tsrx?server` is
declared by its exact name and resolves through your tsconfig `paths`.

### Serving `octane/data` through a server function

An `octane/data` store can send every read and write through one server
function, so the app needs no data route of its own. Requests then pass the
same origin checks, body limits and middleware as any server function, and a
server render calls the same function in process, under the page's request.

Keep the handlers in a server-only module, so middleware can use them too:

```ts
// src/data.server.ts
import { createDataHandler } from 'octane/data/server';
// Exports the `books` read and the `addBook` write.
import * as Books from './books.data.ts';

export const handler = createDataHandler(
	{
		// `caller` carries the viewer middleware authenticated, for server calls and forms alike.
		context: (request, caller) => ({ viewer: caller?.viewer }),
		secret: process.env.FORM_SECRET,
		grant: ({ viewer }) => String(viewer),
	},
	// One function per contract the module exports; a missing or extra key is a type error.
	(_, defineHandler) =>
		defineHandler(Books, {
			books: (input, { viewer }) => listBooks(viewer, input),
			addBook: (input, { viewer, operationId }) => saveBook(viewer, input, operationId),
		}),
);
```

Contracts live in `*.data.ts` modules, so the build can check that every
contract the pages use has a handler; see the
[Data guide](https://octanejs.dev/docs/data).

Export one function that answers the store's requests, and open the store
with a `serverTransport` over it. Make that opener the module's default export
and name the module as the config's `data`:

```tsrx
// src/data.tsrx
module server {
	import type { ServerCallContext } from 'octane/server';
	import { handler } from './data.server.ts';

	export async function data(request: string, call: ServerCallContext) {
		return handler.serve(request, call);
	}
}

import type { Context } from '@octanejs/vite-plugin';
import { createDataStore, serverTransport, type FormSeed } from 'octane/data';
import { data } from 'server';

/** Where the forms middleware below keeps the page's form session. */
export const FORMS = 'data.forms';

export default function open(seed: string | null, context: Context | null) {
	const form = (context?.state.get(FORMS) as { form: FormSeed } | undefined)?.form;
	return createDataStore({ transport: serverTransport(data), seed, form });
}
```

With `data: '/src/data.tsrx'` in `octane.config.ts`, every render route runs
inside the store it opens, so pages call `useDataStore`, `useRead` and `store.write` with no store
code of their own:

- The server opens one store per request, after its middleware has run, with
  `seed` `null` and the request's `context`. Its in-process `data` calls run
  under that request.
- Once the page has finished rendering, streamed boundaries included, the
  store's `dehydrate()` output is written as a script just before `</body>`,
  and the store is retired when the response ends.
- The browser opens its store with that seed and `context` `null`, so
  hydration loads nothing. It waits for the document to finish parsing first,
  because the seed follows the page's content.

A data seed carries each read's age when the server finishes the render. The
browser adds the time spent in its store before a read is first used. If the
host knows how long a seed spent in transit or in an HTML cache, pass that
duration in milliseconds as `seedAge` to `createDataStore`. For example, a host
serving cached HTML can use its cache entry’s measured age. The default is zero. Server and browser clocks can differ.

`@octanejs/vite-plugin` and `@octanejs/rsbuild-plugin` both do this.

`serverTransport` encodes each request with devalue, as `httpTransport` does,
so the values a contract carries survive although a server call carries only
plain data. A call that fails rejects, so the store treats the write's outcome
as unknown, exactly as for a lost HTTP reply.

Native form submissions post to the page itself. Run them in the page's
`before` middleware: an accepted one answers with the 303 back to the page.
Keep the session in `Context.state`, where `open` above passes its `form` to the
page's store, whose seed carries it to the browser:

```ts
// octane.config.ts
import { defineConfig, RenderRoute, type Middleware } from '@octanejs/vite-plugin';
import { handler } from './src/data.server.ts';
import { FORMS } from './src/data.tsrx';

// After the middleware that authenticates `context.viewer`.
const forms: Middleware = async (context, next) => {
	const session = await handler.forms(context.request, context);
	if (session.response) return session.response;
	context.state.set(FORMS, session);
	const page = await next();
	return session.status === 200
		? page
		: new Response(page.body, { status: session.status, headers: page.headers });
};

export default defineConfig({
	data: '/src/data.tsrx',
	router: { routes: [new RenderRoute({ path: '/', entry: '/src/App.tsrx', before: [forms] })] },
});
```

### Live data with feeds

A feed keeps loaded values current as the server changes them, such as
another tab's or another user's edit. Declare one beside the reads it keeps
current. `changes` says what each event did: `put` a record as the server now
holds it, `remove` a record it deleted, set a `read`'s whole value, or
`invalidates` tags for a change the event does not carry:

```ts
export const bookChanges = feed({
	name: 'books.changes',
	event: z.object({ book: bookShape, counts }),
	changes: (event) => [
		{ put: Book, value: event.book },
		{ read: stats, value: event.counts },
	],
	// Reads to reload when the store may have missed events.
	covers: ['book', 'shelf'],
});
```

When `call.cursor` is null, the handler must yield an [opening frame](./data.md#feeds)
as soon as it can deliver subsequent changes: `{ cursor }` if it can replay,
or `{}` otherwise. Do not wait for the first change. With a requested cursor,
resume after it or yield `{ gap: true }` first if it expired. Each event frame
can include an `id` to drop duplicates and a `cursor` to resume from.
Stream the frames through a second `module server` function, and give the
store a `serverListener` over it:

```tsrx
module server {
	export function events(request: string, call: ServerCallContext) {
		return handler.listen(request, call);
	}
}

import { createDataStore, serverListener, serverTransport } from 'octane/data';
import { data, events } from 'server';

const store = createDataStore({
	transport: serverTransport(data),
	listen: serverListener(events),
});
```

A component that calls `useFeed(listen(store, bookChanges))` keeps the feed open while it is
mounted, and returns its status: `connecting`, `live`, or `offline` while it
waits to try again. Every component listening with equal parameters shares one
connection, which closes when the last one unmounts. Outside a component,
`listen(store, feed, params)` returns the same handle. A server render never
connects.

Each event applies to every read that holds its records, with no request. A
read whose load was in flight reloads, because that load may predate the
event. The store keeps nothing for a record none of its reads holds. A server
call's stream lasts at most 30 seconds, so `handler.listen` ends each
connection after 25, and the store connects again at once from its cursor. A
source with no cursor cannot resume: when its connection comes back, the store
reloads what the feed covers.

A server-rendered page is current when its reads load, and its feed connects
later. Pass the feeds the page listens to as the server store's `feeds`: before
its first read it asks each for its position, and its seed carries them, so the
browser's feed starts from there and replays a change made in between. A
handler that resumes yields its position first when `call.cursor` is null; a
feed whose handler yields none starts from the browser's connection.

```ts
createDataStore({ transport: serverTransport(data), feeds: [bookChanges] });
```

A store with `persist` saves each feed's cursor with its saved values, so the
next session resumes where the last one stopped and replays what happened
while the page was closed. A saved value that missed an event because it was
not in memory is restored stale and reloads when it is shown. If the server
render and the cache have different positions for the same feed, the browser
resumes from the page's position and refreshes the reads that feed covers.
A covered read first opened later also refreshes when it is observed.

#### Over a WebSocket or a broker

A WebSocket connection has no time limit. Give the store a `webSocketListener`,
and serve each socket with `handler.accept` once the host has upgraded the
request and authenticated it:

```ts
// In the browser
const store = createDataStore({
	transport: serverTransport(data),
	listen: webSocketListener(`wss://${location.host}/feeds`),
});

// On the server, in the host's upgrade handler (Bun, Deno, Workers or `ws`)
handler.accept(socket, request, { viewer });
```

`accept` refuses a request from another origin, because a page on any site
can open a socket with the user's cookies. A socket service with its own
protocol can still feed the store: pass `encode` to write the message that
subscribes, and `decode` to read each message as a frame. With no requested
cursor, decode the service's subscription acknowledgment as the opening frame.

`pubSubListener(subscribe, { topic, decode })` listens through a message broker
the page already uses: `subscribe(topic, deliver)` must be listening when it
returns how to stop. Each message is the event unless `decode` reads it as a
frame. A broker without retained history has no cursor, so when a dropped
subscription comes back, the store reloads what the feed covers.

### Route seeds

The `data` module is built on route seeds, which any other cache can use too.
On the server, `routeSeed(context, name, produce)` from the integration's
package hands the browser `produce()`'s text under `name`. `produce` runs once
the page has finished rendering, and not at all when the render fails; its text
is written as a JSON script just before `</body>`. In the browser,
`readRouteSeed(name)` from `@octanejs/vite-plugin/seeds` (or
`@octanejs/rsbuild-plugin/seeds`) returns that text, or `null` on a page
rendered only there. Read it once the document has finished parsing.

```ts
// A middleware: seed the request's cache once the page has rendered.
const cache: Middleware = (context, next) => {
	const queries = createQueryCache();
	context.state.set('queries', queries);
	routeSeed(context, 'queries', () => JSON.stringify(queries.dehydrate()));
	return next();
};

// In the browser:
const queries = createQueryCache(JSON.parse(readRouteSeed('queries') ?? 'null'));
```

### `module server` functions in a custom server

A server that does its own routing, such as one that also renders React pages,
serves `module server` functions with `createServerFunctions` from
`@octanejs/app-core/server-functions`. It works under any bundler that compiles
`.tsrx` for the server: `octane/compiler/vite`, `@octanejs/rspack-plugin`, or
an Octane integration. Pass the server build of each module that declares a
`module server` block, keyed by its path from the project root, as the compiler
names it:

```ts
import { createServerFunctions } from '@octanejs/app-core/server-functions';
import * as data from './data.tsrx';

const functions = createServerFunctions({
	modules: { '/src/data.tsrx': data },
	middlewares: [authenticate],
});

async function fetch(request: Request): Promise<Response> {
	// A browser's call, with the same origin checks, body limit and middleware as an Octane app.
	const call = functions.handle(request);
	if (call) return call;
	// Anything else runs through the middleware too, so the server functions a
	// page render calls run in process under the viewer it authenticated.
	return functions.respond(request, (context) => renderPage(context));
}
```

`examples/shelf` serves `octane/data` this way, with the same server built by
Vite and by Rspack.

For a strict CSP, middleware can set the documented `Context.state` key. The
raw nonce is passed to the core renderer and safely attribute-escaped on the
hydration-data and hydrate-module scripts in both dev and production:

```ts
import { OCTANE_NONCE_STATE_KEY } from '@octanejs/vite-plugin';

const cspNonce = async (context, next) => {
  context.state.set(OCTANE_NONCE_STATE_KEY, crypto.randomUUID());
  return next();
};
```

## Not built yet

These are the known gaps between Octane SSR and a full streaming SSR stack:

- **Automatic shell removal**: [islands-only routes](#islands-only-routes) are an
  explicit Vite opt-in with a conservative build check. Proving an arbitrary
  shell inert, a `none` mode for routes without islands, client navigation into
  an islands-only route, and Rsbuild support remain
  [proposed](./hydration-islands-plan.md).
- **Streamed head hoisting**: head elements and resource hints hoisted from
  INSIDE a streamed Suspense boundary don't ship in the stream (the shell
  already flushed); the client re-creates them on hydration. Float **sheet
  resources** (`<link rel="stylesheet" href precedence>` and
  `<style href precedence>`) are the exception: sheets discovered after the
  shell ride the wave chunks as real tags and the inline stream runtime hoists
  them into `document.head` with the client's precedence grouping, so late
  content is styled before hydration and no-JS consumers still get the CSS.
- **General application-data serialization**: Suspense/signal seeds and supported
  independent-island captures cross through their defined protocols. Arbitrary
  route/request state is not automatically serialized.
- **Error digests**: `onError` and the shell callbacks exist, but there are no
  React-style error digests; the page carries no error detail at all.
  Recoverable Suspense errors retain their fallback and mark that boundary for
  client rendering; a fatal post-shell error ends the stream with every
  still-pending boundary marked for client rendering.
- **Document orchestration beyond the streaming doctype**: a streamed `<html>`
  root gets the core-owned doctype described above, but core does not own
  arbitrary preamble insertion, bootstrap script/module lists, import-map
  construction, response headers, or `onHeaders`. Compose those concerns around
  the returned stream in the Vite plugin, adapter, or application server.
- ~~`prerenderToNodeStream`~~ — implemented: it resolves after the
  await-everything render completes and `prelude` streams the complete document
  bytes (scoped-style tags, then folded html). The buffered `prerender` keeps
  its `{ html, css }` shape.
- **Partial pre-rendering** (`resume`, `resumeToPipeableStream`,
  `resumeAndPrerender`, and React's postpone/prelude protocol): a documented
  non-goal — that request protocol is not part of Octane's public SSR surface.
- **Chunk-size and namespace options**: `progressiveChunkSize` does not exist
  (Octane flushes per resolution wave, not by byte thresholds) and
  `namespaceURI` is inferred from the rendered root rather than accepted as an
  option.
