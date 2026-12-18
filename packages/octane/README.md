# What is octane?

[![status: beta](https://img.shields.io/badge/status-beta-yellow)](https://www.npmjs.com/package/octane)
[![npm version](https://img.shields.io/npm/v/octane?logo=npm)](https://www.npmjs.com/package/octane)
[![npm downloads](https://img.shields.io/npm/dm/octane?logo=npm&label=downloads)](https://www.npmjs.com/package/octane)

Octane is a fast, JavaScript UI framework, and the successor to
[Inferno](https://github.com/infernojs/inferno). It gives you the React API you
already know, a compiler that keeps the runtime small and fast, no rules of
hooks, and no hand-maintained dependency arrays in the common case. Omit a hook's
dependency list and the compiler derives it from the closure; explicit arrays
retain React semantics, while `null` means every render. Built-in hook calls
retain this inference inside compiler-processed custom hooks, including those in
plain `.ts`/`.js` modules. Inferring a dependency argument at a call to a custom
wrapper is narrower: the wrapper must be locally declared in a fully compiled
`.tsrx`/`.tsx` module and transparently forward its callback and final dependency
parameter to a supported hook. This package ships both the runtime and compiler,
with the compiler exposed at `octane/compiler`.

To use the compiler in Node, including through the Vite, Rspack, or Rsbuild
integrations, install its optional parser peer in your project:

```bash
pnpm add @tsrx/oxc@0.24.0
```

Applications that use only the Octane runtime do not need this peer.

[Signals](https://octanejs.dev/docs/signals) are stable. Import `signal$`,
`derived$` and `query$` from `octane/signals` for writable state, derived values
and keyed async sources, `useSignal$` from `octane/signals/client` for
component-owned state, or `createScope` for explicitly owned scopes with effects,
transactions and families. Each module that consumes native signal reads needs
its own runtime import from `octane/signals`, `octane/signals/client`, or
`octane/signals/server`. No extra compiler option is needed. React components
read the same handles through `octane/signals/react`.

For per-key reads and a synchronous snapshot of only the defined entries,
use [`createSignalMap`](../../docs/signals.md#sparse-signal-maps).

[`octane/data`](https://octanejs.dev/docs/data) is the data layer for
server-owned data. Declare reads, writes, views and feeds as contracts, serve
them with `createDataHandler` from `octane/data/server`, and read them through
one store from Octane (`octane/data/octane`) or React (`octane/data/react`)
components. The store shows optimistic edits and rolls them back, seeds
hydration from a server render, applies realtime feeds, persists encrypted
values for offline use, and can share one owner across tabs.

## Experimental shared stores

Import `createStore` from `octane/signals/client` and read it with `use` from
`octane`. The server compiler redirects the factory to `octane/signals/server`.
Use that entry directly in uncompiled server code.
For Universal renderers with `signal-bindings`, the compiler redirects the same
import to `octane/signals/universal`. DOM and Universal components can read the
same store instance with `use(store)`.
Each component subscribes to the stores it reads, including in a condition or loop.

```tsx
import { use } from 'octane';
import { createStore } from 'octane/signals/client';

const destination = createStore('London');

export function Destination() {
	const city = use(destination);
	return <button onClick={() => destination.set('Kyoto')}>{city}</button>;
}
```

`store.set(value)` replaces the value for all readers, including readers in
other roots. It stores a function as a value rather than calling it as an
updater. A consumer that only reads a store can accept `Store<T, never>`.

Call `store.set` from an event or effect. Writing during client or server
rendering throws `SignalWriteError`. Writes run in transitions by default.
Wrap a write in `flushSync` when the DOM needs to reflect it immediately.
For a controlled input, keep the text in local state or update it synchronously.
Otherwise the input can revert to its previous value until the transition commits.

A host that renders outside Octane, such as a React tree, reads a store through
`storeBinding(store)` from `octane/signals/renderer`. Its `getSnapshot` returns
the committed value, so a pending update shows only once its transition
commits. Its `subscribe` notifies then and returns a cleanup function. Each call
for the same store returns the same binding. The host supplies its own server
snapshot.

```tsx
import { useSyncExternalStore } from 'react';
import { storeBinding } from 'octane/signals/renderer';
import { useSignalSubscription } from 'octane/signals/react';

const binding = storeBinding(city);

function Destination({ serverCity }: { serverCity: string }) {
	const subscribe = useSignalSubscription(binding.subscribe);
	const name = useSyncExternalStore(subscribe, binding.getSnapshot, () => serverCity);
	return <span>{name}</span>;
}
```

A store uses a private signal. It can have readers in multiple roots. The server
and initial hydration render the value passed to `createStore`. If a visible
Suspense boundary still shows that server snapshot, other readers of the same
store in that root wait for the boundary to hydrate or unmount. Other roots
and identified stores update independently.

Hydration matches stores by request-local numbers. A boundary can suspend
before a store has any live readers. Until the client identifies that store,
a newly mounted reader of another unidentified store in that root can wait
too. Create request-specific stores per request and supply the same initial
value on the client.

## Sharing a request across client components

Use `cache(fn)` when independent components need the same result. For example,
a product page can start loading a product in a transition. Its title and price
can then read the same promise, including when Suspense retries the render.

```tsx
import { cache, startTransition, use } from 'octane';

const getProduct = cache(async (id: string) => {
	const response = await fetch('/products/' + encodeURIComponent(id));
	if (!response.ok) throw new Error('Product unavailable');
	return response.json() as Promise<{ title: string; price: string }>;
});

function select(id: string, show: (id: string) => void) {
	startTransition(() => {
		void getProduct(id);
		show(id);
	});
}

function Title({ id }: { id: string }) @{
	const product = use(getProduct(id));
	<h1>{product.title}</h1>
}
```

Octane keys a call by the original function and its arguments. Objects and
functions match by identity. A returned promise, a value or a thrown error
can be reused while work is pending. A thrown promise allows another attempt
once it settles. Keep hooks and `use()` in the component since a cache hit
skips the function body.

A fallback or hidden Activity can keep results for its own retries. A later
independent update can fetch fresh data after the work commits. Ordinary
promise reads still use Octane's existing compiler optimizations.

Universal renderers support the same `cache` and `cacheSignal` imports. Siblings
and Suspense retries can reuse results even without a DOM. To preload a result
for multiple roots, call the cached function in the transition that updates
them. In Node, calling it outside a render or a Universal transition runs the
function each time.

On the server, each render gets its own cache. Siblings and Suspense retries
can share the same promise without sharing it with another request or sending
it to the client. Calls after an `await` require async context support to reuse
the result. `cacheSignal()` returns `null`.

## Dynamically selected compiled views

In a template, use `CompiledOutlet` when all dynamically selected components
render compiled Octane output. It owns the selected view inside the surrounding
tree: hooks, contexts, hydration, and cleanup follow their usual lifetimes.

```tsx
import { CompiledContext, CompiledOutlet, createCompiledContext, useContext } from 'octane';

const Route = createCompiledContext<string>('home');

function Page({ name }: { name: string }) @{
  <h1>{name + ': ' + useContext(Route)}</h1>
}

export function Shell({ screen, name, route }) @{
  <CompiledContext context={Route} value={route}>
    <CompiledOutlet key={route} component={screen ?? Page} props={{ name }} />
  </CompiledContext>
}
```

An unchanged component and key retain state; changing either replaces the view
and runs its cleanups. Use `@try` / `@pending` around the outlet when the
selected component may suspend. The outlet accepts only a function whose output
is compiled; it throws for host strings or bodies that return descriptors or
plain text (including an explicit `null` return). Use an ordinary
dynamic JSX tag when arbitrary renderables are intentional.

`createCompiledContext` creates a context read by `use` or `useContext`.
Provide it through `CompiledContext` with children authored between the
template tags. Rendering the context itself as a provider is an error. Existing
`createContext` providers continue to accept both compiled and descriptor
children; compiled contexts are a separate, opt-in contract.

Custom Node build pipelines can opt into project-aware string-child inference
through `octane/compiler/typescript`. See the
[type-aware text compilation guide](https://github.com/octanejs/octane/blob/main/docs/compiler-text-inference.md).

Vite builds can fold proven immutable CSS-module class strings into templates.
See the [CSS-module constants guide](https://github.com/octanejs/octane/blob/main/docs/compiler-css-module-constants.md)
for the provider contract and stylesheet-loading guarantees.

Custom native integrations can opt into the experimental
[Valdi writer compiler](https://github.com/octanejs/octane/blob/main/docs/valdi-compiler.md).
It requires an application-provided adapter; Octane does not bundle a Valdi
runtime or native build integration.

Direct Node or Bun server scripts can preload `octane/compiler/register` to
compile imported Octane components without going through Vite. See the
[SSR guide](https://github.com/octanejs/octane/blob/main/docs/ssr.md#run-an-ssg-script-directly).

Applications that stream or update their own server-rendered DOM can import
`attachBehaviorRoot` from `octane/behavior`. Behavior-only roots attach native
interactions and disposable behavior without creating a component root or
taking ownership of the existing markup. See the
[external ownership guide](https://github.com/octanejs/octane/blob/main/docs/deferred-hydration.md#behavior-only-roots-and-external-ownership).

For fixed native presentation, the experimental compiler-backed `adoptBindings`
API updates declared properties on existing SSR nodes without importing the
renderer. See [compiled DOM bindings](https://github.com/octanejs/octane/blob/main/docs/deferred-hydration.md#compiled-presentation-on-existing-dom)
for explicit template eligibility, typed activation and lifetime ownership.

For the full story, see the
[main README](https://github.com/octanejs/octane#readme).

## React interoperability

`octane/react` exports both hosting directions: `ReactCompat` runs real React
components inside Octane, and `OctaneCompat` runs compiled Octane components
inside React 19. `ReactCompat` needs matching React and React DOM versions,
19.2 or newer in the React 19 series.

```tsrx
// App.tsrx — compiled by Octane.
import { ReactCompat } from 'octane/react';
import { Counter } from './Counter.react';

export function App() @{
	<ReactCompat><Counter start={3} /></ReactCompat>
}
```

`Counter.react.tsx` stays an ordinary React module, using hooks from `react` and
React's JSX transform with `/** @jsxImportSource react */`. Native `.tsrx`
components stay with Octane. In a mixed build, use `requireDirective: true` with
both compilers and mark Octane-owned `.tsx` and hook helper modules with
`/** @jsxImportSource octane */`. Do not alias React to Octane.

React retains its own state, events, refs, and component types, including class,
`memo`, `lazy`, and `forwardRef` components. Use
`bridgeReactContext(OctaneContext, ReactContext)` and `ReactCompat`'s `contexts`
prop to map native context into React. Within `OctaneCompat`, Octane's `use` or
`useContext` can read a real React context directly.

For streamed React layouts, [`createReactCompatHost`](https://github.com/octanejs/octane/blob/main/docs/react-compat.md#binding-a-streamed-react-host)
lets a Strong template derive presentation properties of a native element while React hydrates its children in place.

Both server implementations are exported from `octane/react/server`. Octane's
server compiler selects that entry automatically; React-owned server entries
that bypass it must select it explicitly. Each renderer commits its own work:
Octane transitions and `flushSync()` do not synchronously commit a
React root. The [React interoperability guide](https://octanejs.dev/docs/react-compat)
and [full ReactCompat reference](https://github.com/octanejs/octane/blob/main/docs/react-compat.md)
cover setup, pending updates, SSR buffering, hydration, and nesting limits.

## Builds without function-valued form actions

A spread on a form, button or input can supply a function even when the
template never mentions `action` or `formAction`. If your app and its
dependencies only use native actions or `onSubmit`, your bundler can omit
submit interception. With Vite, set the following build option.

```js
define: { __OCTANE_FUNCTION_FORM_ACTIONS__: false }
```

Passing a function as a form or submitter action then raises a client error.
URL actions, `onSubmit`, and explicit transition APIs keep working. Leave the
option unset for full form action support. The transition scheduler can drop
out of a bundle only when nothing else uses it.

## Browser compatibility

See the [browser support guide](https://octanejs.dev/docs/browser-support) for
recommended targets, required browser APIs, and optional fallbacks.

Configure your application's build target for the browser engines you support.
The Rsbuild integration's `modules` target includes Chromium 87 and Samsung
Internet 14; Samsung Internet can also be selected directly with targets such as
`samsung24`. Samsung Internet versions do not match their Chromium engine
versions, and Android System WebView is updated independently from the browser.

Build targets transpile JavaScript syntax; they do not polyfill application Web
APIs. Features such as native `inert` may require a polyfill on older supported
browsers. Validate text entry with the keyboards, languages, and browser or
WebView versions your application supports.

Octane is beta software. It is ready to build with, but its APIs may still
change before 1.0.

## License

MIT
