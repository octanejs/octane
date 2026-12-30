# `module worker` blocks

A `module worker { … }` block in a `.tsrx` file runs in a web worker. The page
imports its exports with `import { f } from 'worker'` and calls them as async
functions. Other files import them from `./file.tsrx?octane-worker`.

```tsrx
module worker {
	import type { WorkerCallContext } from 'octane/worker';

	export function summarize(rows: number[], context: WorkerCallContext) {
		let total = 0;
		for (let i = 0; i < rows.length && !context.aborted; i++) {
			total += rows[i];
			if (i % 10_000 === 0) context.progress(i / rows.length);
		}
		return total;
	}
}

import { use } from 'octane';
import { summarize } from 'worker';

export function Total(props: { rows: number[] }) @{
	const total = use(summarize(props.rows));
	<p>{String(total)}</p>
}
```

- **Calls.** Each export is called as `(...args) => Promise<result>`, even when
  it is synchronous, and a generator returns an async iterator
  ([streaming](#streaming-results)). One worker, served under the app's base
  path (Vite's `base`, Rspack's `output.publicPath`), which may be on
  [another origin](#serving-the-worker-from-another-origin), serves every
  block on the page, so calls run one at a time, unless the export is
  [pooled](#running-calls-in-parallel). Editors and `octane-tsc` type each
  import that way; `WorkerFunction` from `octane/worker` names the type.
- **Loading.** In a production build, the worker's one file holds every block
  the page calls and the modules they import, so the worker starts with one
  request. A block's code still runs on its first call, so a block that throws
  while loading fails only its own calls. The file is
  `_octane/worker-<hash>.js`, and its hash changes whenever its contents do,
  so serve it as immutable, like the build's other hashed files. The
  [`octane/data`](./data.md) worker, `_octane/data-worker.js`, keeps its name,
  so don't cache all of `_octane/` that way. A page that is already open
  starts the worker on its first call, so keep the previous deploy's worker
  file for a while, as you would its other hashed files. The dev server serves
  the worker at `_octane/worker.js`, as an Rspack build with hot updates does,
  and on Vite's the worker imports each block when it is first called. On the
  dev server, an edit that reaches a block's code starts a new worker: module
  state resets and calls in flight reject.
- **Imports from other files.** TypeScript can't resolve a query, so the Vite
  and Rspack plugins write `src/workerImports.gen.d.ts`, which types each
  `?octane-worker` import under `src`, and `src/sharedWorkerImports.gen.d.ts`
  for [`?octane-shared-worker`](#sharing-one-worker-between-tabs) imports. It works like `serverImports.gen.d.ts`
  for `?server` imports (see [server rendering](./ssr.md)): commit it, and give
  two files imported this way different file names.
- **Values.** Arguments and results are structured clones. `transfer(value,
  buffers)` from `octane/worker` moves `buffers` instead of copying them. A
  function argument stays on the page, and the worker
  [calls it back](#calling-back-the-page).
- **Server rendering.** On the server an export runs in the same process, and
  `use()` seeds its result, so hydration uses it without calling the worker.
  `use(stats(rows).then(pick))` seeds the derived value the same way, as do
  `catch` and `finally`. A promise built from the call by `Promise.all` or an
  async function is seeded as JSON, as any other promise is, so a `Map` or
  `Date` in its value does not survive.
- **Imports.** A block may import `octane/worker` and ordinary modules, but not
  the renderer or CSS.
- **Globals.** Editors and `octane-tsc` type a block's globals as its worker
  has them, while the page's code in the same file keeps the DOM's: `self` is
  a `DedicatedWorkerGlobalScope` (a `SharedWorkerGlobalScope` in a
  [shared block](#sharing-one-worker-between-tabs)), and a page global the
  worker lacks, such as `document` or `window`, is a type error. Both scope
  types can be imported from `octane/worker`. The block's own bindings and
  imports keep their types.
- **Server functions.** A block may import a file's `module server` functions
  through `./file.tsrx?server` and call them as the page does: the worker
  calls the page's own server, even when it is
  [served from another origin](#serving-the-worker-from-another-origin), so
  the server's middleware and origin checks apply. A
  worker has no document to wait on, so its first call also loads the code
  that reads the reply, which a page loads once it is idle. On the server, the
  export calls them in process, under the page's request.

## Call context

An export may take a `WorkerCallContext` as its last parameter. The page passes
`WorkerCallOptions` in its place:

```ts
summarize(rows, { signal: controller.signal, onProgress: (value) => setDone(value) });
```

| Context member | What it does |
| --- | --- |
| `signal` | Aborted when the page aborts its `signal`. The page's call rejects at once; the worker hears of it only when the call awaits. |
| `aborted` | For a loop that never awaits. In a cross-origin isolated page it reads a flag the page shares with the call, so it turns true at once. Elsewhere it is `signal.aborted`, which changes only between awaits. |
| `progress(value)` | Reports a number to the page's `onProgress`. The page hears at most one report every 16 ms, always the latest, and the last report before the call returns. Without an `onProgress` a report costs nothing. On the server it does nothing, since hydration takes the result without calling the worker. |

Without cross-origin isolation, an aborted call's loop keeps its core busy
until it returns, though the page has already moved on. Isolation lets the loop
stop as soon as it next reads `aborted`.

## Streaming results

A generator export, `function*` or `async function*`, sends the page each value
it yields. The page's call returns an async iterator at once, without `await`:

```tsrx
module worker {
	export async function* matches(rows: string[], query: string) {
		for (let i = 0; i < rows.length; i += 1000) {
			yield rows.slice(i, i + 1000).filter((row) => row.includes(query));
		}
	}
}
```

```ts
for await (const batch of matches(rows, query)) show(batch);
```

- **Pull.** As with any generator, nothing runs until the first `next()`, and
  each `next()` runs the worker's generator to its next `yield`. It never runs
  ahead of the page, so a stream may be endless. Each value costs a round trip,
  so yield batches rather than single rows.
- **Stopping.** `break`, `return()` and `throw()` reach the worker's generator,
  so its `finally` blocks run before the loop exits. Aborting the call's
  `signal` rejects the step the page is waiting for at once, or else the next
  one, and the generator's `finally` blocks run once it reaches its `yield`.
- **Values.** Yielded values, the return value and the values the page passes to
  `next(value)` are structured clones, and `transfer` works on each.
- **Workers.** Between steps the worker runs other calls. A pooled stream counts
  as busy until it ends, so other pooled calls prefer another worker.
- **Server rendering.** On the server a generator runs in the same process.
  `use()` cannot read a stream, so nothing is seeded for hydration.

Only generator functions stream. A function that returns some other async
iterable fails as any call does whose result cannot be copied.

## Calling back the page

A function the page passes as an argument stays on the page. The worker gets a
function that calls it back there and returns a promise of its result:

```tsrx
module worker {
	export async function importRows(text: string, keep: (row: Row) => Promise<boolean>) {
		const kept = [];
		for (const row of parseCsv(text)) if (await keep(row)) kept.push(row);
		return kept;
	}
}
```

```ts
const rows = await importRows(text, (row) => row.total > 0);
```

- **Results.** Each call back is a round trip. The page's function may return
  its result or a promise of it, and the worker's promise rejects if it throws.
  A worker that needs no answer need not await it. Declare a callback parameter
  as returning a promise, as the worker sees it.
- **Values.** The arguments the worker passes and the result the page returns
  are structured clones, and `transfer` works on both.
- **Lifetime.** A callback works while its call runs, until a generator's stream
  ends. Called after the call returns, it rejects with an error naming the
  export. Once the page aborts the call, it rejects with the abort reason, and
  the page's function no longer runs.
- **Which arguments.** Only an argument that is itself a function calls back.
  A function inside an object or array is still a value, and the call fails as
  any call does whose arguments cannot be copied.
- **Server rendering.** On the server the export calls the page's function in
  the same process, with copies, under the same rules.

## Running calls in parallel

Wrap an export in `pooled` from `octane/worker` to let calls started together
run on separate workers:

```tsrx
module worker {
	import { pooled } from 'octane/worker';

	export const resize = pooled((image: ImageData, width: number) => scale(image, width));
}
```

A pooled call runs on the least busy worker. While every worker is busy it
starts another, up to one per spare core (`navigator.hardwareConcurrency - 1`),
with the limit kept between one and four. A browser that does not report
`hardwareConcurrency` gets one worker. A worker still running a call the page
aborted counts as busy. Every call to an export that is not pooled still runs on
the first worker.

Each worker loads its own copy of the block, so a pooled function must not rely
on module state that another call left behind. Module state used by exports
that are not pooled still exists once per page. On the server, `pooled` changes
nothing: every export runs in the same process.

## Sharing one worker between tabs

A `module sharedWorker { … }` block runs in one SharedWorker that every tab of
the app shares, so its module state exists once for all of them. The page
imports its exports from `'sharedWorker'`, and other files from
`./file.tsrx?octane-shared-worker`, and calls them as it calls a `module
worker`'s, with the same context, streams, callbacks and types.

```tsrx
module sharedWorker {
	const seen = new Set<string>();

	export function visit(id: string) {
		seen.add(id);
		return seen.size;
	}
}

import { visit } from 'sharedWorker';
```

- **Which tabs share it.** Every shared block is in one file,
  `_octane/shared-worker-<hash>.js` in a build and `_octane/shared-worker.js`
  on the dev server, and a browser shares a worker between the tabs of one
  origin that start it from the same URL and name. Tabs of two deploys get
  two workers. `sharedWorkerScope(key)` from `octane/worker` gives the tabs
  that set the same key a worker of their own, such as one per signed-in user.
  Call it before the first call, and again whenever the key changes: a change
  rejects the tab's calls in flight, and the old worker's replies never reach
  it.
- **Each tab's calls are its own.** A tab's aborts, progress, callbacks and
  streams reach only its own calls. When a tab closes, the worker aborts that
  tab's calls (their `signal` aborts), stops its streams and rejects its
  callbacks, and the other tabs keep the worker.
- **When the worker stops.** The browser stops the worker once no tab uses it,
  and may stop it sooner: WebKit stops it once the tab that started it has
  gone, at once on macOS and on Linux at times when another tab leaves after
  it ([#3599](https://github.com/octanejs/octane/issues/3599)). A call it never
  answered rejects with
  ``Worker function `f` did not return: the shared worker stopped.``, and the
  next call starts a new worker, whose module state starts again. Octane never
  sends a call twice, so a call that changes data either ran or failed. Keep
  what the app must not lose in storage such as IndexedDB. A tab learns the
  worker has stopped through a lock the worker names when the tab connects. A
  worker that hasn't named it 30 seconds after the tab connected counts as
  stopped too.
- **Blocks calling blocks.** A shared block that imports another file's
  shared exports calls them in the same worker, on the one copy every tab
  shares.
- **One writer.** Tabs call the worker independently, so two calls to one
  export can run together, interleaving at each `await`. Where only one should
  write at a time, take a Web Lock in the block:
  `navigator.locks.request('save', () => save(rows))`.
- **Without SharedWorker.** A browser with no `SharedWorker` or no Web Locks
  runs the file as each tab's own dedicated worker, so nothing is shared
  between tabs. A block that must know can check `'onconnect' in self`.
- **Hot updates.** On the dev server, an edit that reaches a shared block's
  code closes the worker for every tab, and each tab's next call starts the
  new one.
- **Server rendering.** There is one shared worker per browser, not per
  request, so a shared block never runs on the server. Its calls reject there
  with ``Shared worker function `f` runs only in the browser.``, so call them
  from effects and events, not from `use()` while rendering on the server.
- **Limits.** A shared block can't export a `pooled` function
  (`OCTANE_SHARED_WORKER_MODULE_POOLED`), since one worker runs it for every
  tab. It can't start from [another origin](#serving-the-worker-from-another-origin),
  so serve it from the page's origin. Its imports and exports follow the
  `module worker` rules, reported with `OCTANE_SHARED_WORKER_MODULE_*` codes.
  The page shares no memory with it, so `context.aborted` follows
  `signal.aborted`. Its scope has no `postMessage`, which editors report.

### Serving them from the data worker

An app with an [`octane/data` owner](data.md#cross-tab-owner) already runs a
SharedWorker per account, `_octane/data-worker.js`. Its build can serve the
shared blocks from that worker too, so a tab's calls and its store share one
worker, and a block can import the module that holds the worker's
authenticated connection instead of opening another:

```ts
octane({ dataWorker: 'src/data-worker.ts', sharedWorkerHost: 'dataWorker' });
```

`sharedWorkerHost: 'dataWorker'` is an option of `octane()` from
`octane/compiler/vite` and `@octanejs/vite-plugin`, and of
`OctaneRspackPlugin`, and needs `dataWorker` or `dataClient`. The data worker
bundles the shared blocks, loads each on its first call, and serves a tab's
calls on a port apart from its store's, with the same guarantees as above.

- **Scope.** Set `sharedWorkerScope(key)` to the name the tab opens its store
  with, such as the account it passes `openDataStore`: the tab then joins the
  worker `sharedOwner(key)` starts. A tab with another key, or none, starts a
  data worker of its own for its calls, which serves no store. The owner's
  account fence doesn't cover shared calls, so a block that must know the
  account checks it itself.
- **Deploys.** The data worker serves only the blocks it was built with. Every
  deploy's tabs join the data worker running at its stable path, so a tab of a
  deploy whose blocks changed finds an older build's worker, which refuses its
  calls. The tab then runs them in its build's own host,
  `_octane/shared-worker-<hash>.js`, which every build still emits. A tab's
  calls wait until a worker accepts them, so none runs twice. The new tabs'
  stores keep the old data worker running, so their calls stay in their own
  host until every tab of the app has closed.
- **Liveness.** The calls keep their Web Locks, and the store its heartbeats.
  The worker answers both on one thread, so a call that runs for seconds
  without awaiting also delays the store's heartbeats: keep long CPU work in a
  `module worker`.
- **Dev server.** The dev server serves the blocks from the data worker too,
  until an edit reaches one. The data worker keeps the code it loaded, so from
  then on each tab runs its calls in `_octane/shared-worker.js`, which hot
  updates restart as before.

## Cross-origin isolation

A page is cross-origin isolated (`crossOriginIsolated` is true) when its
document is served with both headers, and its workers with the second:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

Isolation has costs, which is why Octane never requires it:

- **Cross-origin resources.** Images, scripts, fonts and iframes from other
  origins load only if they opt in with `Cross-Origin-Resource-Policy` or CORS.
- **Popups.** A cross-origin popup, such as an OAuth sign-in, loses its
  `window.opener` link to the page.

Where those costs are acceptable, send the headers:

- **Vite.** `octane({ crossOriginIsolation: true })` adds them to the dev and
  preview servers' responses, the worker's included. The plugin also
  sends any `server.headers` you set with the worker, so setting them yourself
  works too.
- **Rsbuild and Rspack.** Set `server.headers` in the Rsbuild config, or
  `devServer.headers` in the Rspack config.
- **Production.** Send them from your server or host for the page and for
  the worker's file, `_octane/worker-<hash>.js` under its base path. A worker
  served without the embedder policy fails to start in an isolated page, and
  its calls reject.

## Serving the worker from another origin

An app whose base is on another origin, such as a CDN's, serves the worker
from there too: Vite's `base: 'https://cdn.example.com/app/'`, Rsbuild's
`output.assetPrefix`, or Rspack's `output.publicPath`. A page can't start a
worker from another origin's script, so it starts one from a `blob:` URL of
its own, which imports the worker's file.

- **CORS.** The other origin must answer the worker's file with
  `Access-Control-Allow-Origin`, set to the page's origin or `*`. A Vite page
  already needs this, since it loads its own modules from there the same way.
  Rsbuild and Rspack pages load classic scripts by default, which don't.
  Without the header the worker fails to load, and its calls reject.
- **Content Security Policy.** A page with a CSP must allow `blob:` in
  `worker-src`, or in the directive it falls back to.
- **Which builds.** The plugins add the `blob:` start only to builds whose base
  may be on another origin: a Vite `base` that is a URL, or any base with
  `experimental.renderBuiltUrl`, and an Rspack `output.publicPath` that isn't
  a path from the site root, such as a URL, `auto` or a relative path. Other
  builds leave it out. A page on the worker's own origin still starts the
  worker from its file.
- **`self.location`.** In the worker it is the `blob:` URL, against which a
  relative URL, such as `fetch('data.json')`, doesn't resolve. Write
  `new URL('./data.json', import.meta.url)` instead, which the bundlers resolve
  to the file's own URL.
- **Rspack's `publicPath: 'auto'`.** The worker works its public path out from
  `self.location`, so a block's assets would load from the page's origin. Set
  `output.publicPath` to the other origin's URL.

The `octane/data` worker can't start this way, so serve it from the page's
origin. It is a SharedWorker, which tabs share only when they start it from
the same URL, and each tab would make a different `blob:` URL.
