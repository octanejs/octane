# Services

A function names the service it needs, and a plug-in decides what stands behind
the name. This is the first step of the `@inject` proposal
([#4010](https://github.com/octanejs/octane/issues/4010)): services and
plug-ins as plain functions, on the server, with no compiler change. The
browser and worker sides, `lazy` and `or` are not built yet.

## Declare a service

A service is a key and a type. It says nothing about where it comes from.

```ts
// services.ts
import { service } from 'octane/inject';

export const Db = service<Database>('db');
export const Notes = service<{ add(id: string, text: string): Promise<Note> }>('notes');
export const Words = service<{ stamp(iso: string): string }>('words', { each: 'request' });
```

A service lives as long as the server. With `each: 'request'` the server makes
one per request, for what differs between readers.

## Provide it

```ts
// plugins.ts
import { provides } from 'octane/inject';

export const notes = provides(Notes, {
	needs: [Db],
	async setup({ use, provide, undo }) {
		const notes = await openNotes(use(Db));
		undo(() => notes.close());
		provide(Notes, notes);
	},
});

export const words = provides(Words, {
	each: ({ request }) => wordsFor(localeOf(request)),
});
```

- `setup` runs once, after the services in `needs`. `use` returns one of them,
  `provide` hands over the service, and `undo` registers what runs when the
  plug-in stops, last registered first.
- `each` runs the first time a request asks, and its result is reused for the
  rest of that request. It is synchronous, so `take()` returns the service and
  not a promise. It also receives `use` and `undo`; its `undo` runs when the
  request is over.
- `provides(Clock, () => systemClock)` is short for a `setup` that needs nothing.

## Put a plug-in in a service file

A plug-in can live in any module. To keep it out of the browser's bundle, put it
in the `module server` block of a `.service.tsrx` file, as a function named
`plugin`:

```tsrx
// notes.service.tsrx
module server {
	import { provides } from 'octane/inject';
	import { Db, Notes } from './services.ts';
	import { openNotes } from './notes.ts';

	export function plugin() {
		return provides(Notes, {
			needs: [Db],
			async setup({ use, provide, undo }) {
				const notes = await openNotes(use(Db));
				undo(() => notes.close());
				provide(Notes, notes);
			},
		});
	}
}
```

A block cannot read the file around it, so the service's key comes from a
module the block imports. The compiler registers every function a block exports
as an endpoint; the `services` middleware below answers 404 to a browser that
calls a service file's `plugin`.

## Start a host and connect it to requests

There is no list of services. The host starts empty, and the build gathers the
service files:

```ts
// octane.config.ts
import { services } from '@octanejs/app-core';
import { defineConfig } from '@octanejs/vite-plugin';
import { createServiceHost, pluginsOf } from 'octane/inject/host';

const host = createServiceHost();
await host.add(
	...pluginsOf(import.meta.glob('./src/**/*.service.tsrx', { query: '?server', eager: true })),
);
await host.ready();

export default defineConfig({
	middlewares: [services(host)],
	// ...router
});
```

A server that does its own routing passes the same middleware to
`createServerFunctions`.

`add` takes plug-ins in any order and in any number of calls. Each starts once
the services in its `needs` exist, and one whose needs are missing waits.
`ready()` fails if any is still waiting, and names what is missing. `stop()`
stops each plug-in before what it needs.

The host refuses, with the names involved:

| Refusal | `code` |
| --- | --- |
| A need that nothing provides, at `ready()` or when a request asks | `OCTANE_SERVICE_MISSING` |
| Plug-ins that need each other in a circle | `OCTANE_SERVICE_CYCLE` |
| A place plug-in that needs a per-request service | `OCTANE_SERVICE_LIFETIME` |
| A second plug-in for one service, unless it comes through `replace` | `OCTANE_SERVICE_DUPLICATE` |
| `use` of a service missing from `needs` | `OCTANE_SERVICE_UNDECLARED` |
| A `setup` that provides nothing, twice, or another service | `OCTANE_SERVICE_PROVIDE` |
| An `each` that returns a promise | `OCTANE_SERVICE_ASYNC` |

## Take a service

```ts
import { take } from 'octane/inject';

export async function addNote(id: string, text: string) {
	return take(Notes).add(id, text);
}
```

`take()` works wherever a request is running after the `services` middleware:
`module server` functions, routes, later middleware, and the page render,
including sections that stream in later. A page and the server functions it
calls share one per-request service. Outside a request, such as while a module
loads, `take()` throws.

A component asks under the name `inject`, which is the same function:

```tsrx
import { inject } from 'octane/inject';

export function NoteLine({ note }: { note: Note }) @{
	const words = inject(Words);
	<p>{words.stamp(note.createdAt) as string}</p>
}
```

For now this works while the server draws the component. The browser has no
services yet, so use it in components that only the server draws, such as the
shell of an islands-only route.

## Replace a plug-in while requests run

```ts
await host.replace(provides(Db, { setup: openReplica }));
```

`replace` starts the new plug-in, then restarts every plug-in that reaches it
through `needs`, since each holds what it was given. If any of them fails to
start, nothing changes. `add` works the same way for requests: one that is
already running does not see what was added after it began.

- A request keeps the services it started with until its response body is
  complete, however long it streams. That includes the request that called
  `replace`.
- New requests get the new plug-ins at once.
- The old plug-ins stop, dependents first, once the last request that could see
  them is over, or after `drain` milliseconds (30 seconds by default;
  `createServiceHost({ drain })`).

For a short time the old and the new plug-in are both open. Whatever the old
one held in memory is not carried over, so a plug-in that owns data must store
it somewhere both can reach.

A service is matched by its key, not by the object `service()` returned, so it
resolves across the separate module graphs a dev server keeps.
