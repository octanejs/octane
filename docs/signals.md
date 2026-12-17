# Signals

`octane/signals` is Octane's stable, renderer-independent API for writable state, derived values, keyed async sources, and streams. `signal$`, `derived$`, and `query$` are declaration facades: the compiler assigns their stable source identities, while the current request, document or feature instance owns their cells. A `.ts` or `.tsrx` module that only declares signals stays renderer-free. Compiled browser modules can read and write global signals without creating a renderer root. Server reads/writes require a request owner; there is no mutable process-global fallback.

**Every module that consumes native signal reads needs its own runtime import** from `octane/signals`, `octane/signals/client`, or `octane/signals/server`. For example, a component that calls `count$.get()` during rendering needs this import even if it receives the handle through props or imports it from another file. The same rule applies when a component calls a helper that reads signals. If the module does not use a named signals API, add `import 'octane/signals';`. A type-only import or a `$` name alone does not enable native-read compilation. No signal-specific compiler option is needed.

The compiler reports `OCTANE_NATIVE_SIGNAL_IMPORT` when it can identify a native signal read during rendering from the module's source, such as a read of a prop typed with a locally imported `SignalHandle<T>`. It cannot prove every read through opaque cross-module or untyped values, so the absence of this error does not mean the runtime import is optional.

Direct DOM bindings are distinct from native signal reads. A handle rendered directly in an ordinary hole, such as `{props.label as string}`, binds only in a module with an import from `octane/signals` (a type-only `SignalHandle` import is enough and does not enable native reads), while `$`-named expressions bind everywhere; the `opaqueSignalHandles` compiler option restores direct bindings in every module for untyped components fed by a lazily loaded signals engine.

The [website guide](https://octanejs.dev/docs/signals) introduces the API, including a [complete streaming SSR example](https://octanejs.dev/docs/signals#streaming-example) and its [performance benefits](https://octanejs.dev/docs/signals#streaming-performance). This reference describes ownership, availability, and hydration in more detail. The [original implementation evidence](experimental-scoped-signals-evidence.md) and [implementation plan](https://github.com/octanejs/octane/blob/d94b3448ec694f5d2f76d975befd8f26e4d5b2e3/docs/plans/2026-08-27-experimental-scoped-async-signals-plan.md) are historical records.

The existing `@octanejs/alien-signals` binding remains a separate API. Explicit hook dependency arrays keep their existing meaning; inferred `useMemo` calls also track native reads made by their callback.

## Data ownership and immediate reads

The author-facing declarations separate writable data from read-only computation:

```ts
import { derived$, query$, signal$, skip } from 'octane/signals';

declare function fetchUser(
	id: string,
	options: { signal: AbortSignal; previous?: { id: string; name: string } },
): Promise<{ id: string; name: string }>;
declare function fetchPreview(id: string, options: { signal: AbortSignal }): Promise<string>;

const selectedId$ = signal$(null as string | null);
const draft$ = signal$('');
const user$ = query$(
	() => selectedId$.get() ?? skip,
	(id, { signal, previous }) => fetchUser(id, { signal, previous }),
);
const label$ = derived$(() => user$.get().name);
const preview$ = derived$(async ({ read, signal }) => {
	const user = await read(user$);
	return fetchPreview(user.id, { signal });
});
```

`signal$(initial)` is writable, and a function initial value is data. Setter functions retain updater semantics, so `handler$.set(() => nextHandler)` stores `nextHandler`. `derived$(compute)` is read-only and accepts an immediate value, a Promise, an `AsyncIterable`, or a Promise of an `AsyncIterable`. Its zero-argument synchronous path remains immediate. `query$(select, load)` tracks the synchronous selector and deduplicates canonical selected arguments within its owner. An optional trailing `{ key }` supplies explicit identity: `signal$('', { key: 'draft' })`, `derived$(() => draft$.get().length, { key: 'length' })`, or `query$(select, load, { key: 'user' })`. This replaces positional authored keys; `signal$('draft')` always stores the string. Uncompiled declarations need an explicit nonempty key. Existing `sync` and `kind` options share that trailing options object.

Authored writable declarations also accept the Scope cell options `equals` and `watched`. A zero-argument derived declaration can use those options when it asserts `sync: true`:

```ts
const point$ = signal$({ x: 0 }, { equals: (a, b) => a.x === b.x });
const copy$ = derived$(() => ({ x: point$.get().x }), {
	sync: true,
	equals: (a, b) => a.x === b.x,
	watched: () => connect(), // return the disconnect function
});
```

The first cell resolved for an owner and compiler site or explicit key owns those option closures for its lifetime; rerendering does not replace them. Equality retains the previous ready reference and suppresses downstream work. `watched` starts at the first committed observer, stops at the last observer or owner retirement, and never starts for a discarded render. Reads without an observer do not start it. A derived declaration configured with either option must return synchronously; Promise and async-iterable results are rejected. Use an explicit Scope or a resource for asynchronous work.

Module declarations resolve to request-local cells on the server and document-local cells in the browser. Declarations inside a compiler-identified stable feature instance resolve to that instance instead. Only authored component invocations shape that identity: the host elements and fragments a component returns, in `.tsx` or `.tsrx`, add no level of their own, so a component's cells do not depend on how its JSX is written or compiled. A component's directive arms (`@try`, `@pending`, `@catch`, `@if`, `@switch`), keyed `@for` rows and nested `@{ … }` blocks are part of its template: a handle the component declares resolves to the component's cell wherever the template or a derived computation reads it, so one declaration and selection starts one query. That holds for a nested block in JSX the component returns, too. The children a component writes between another component's tags belong to its template as well, as `.tsx` children the parent evaluates do: they read the component's cells wherever the receiving component renders them, including through `<Suspense>`, `<ErrorBoundary>`, `<ViewTransition>`, `<Hydrate>`, a context provider, or another component's forwarded children. An arm, row or nested block owns only the declarations it evaluates itself, and retires them when it is removed. A declaration inside a custom hook also belongs to that hook's call site, following Octane's hook rules: two calls of one hook own separate cells, and a call skipped by a condition keeps its cells for the instance's lifetime. The compiler assigns these call sites from their authored position, so server and browser builds agree on each cell for seeds and streamed results. It assigns them in modules with a runtime signals import and, in other modules Octane compiles, for calls to hooks whose local or imported name ends in `$`; a call compiled outside both shares its declaration's cell, as before. A child component that receives a handle as a value, such as a prop, resolves it in its own instance. A function the body creates closes over the body's declarations instead. A method call such as `result$.reset()` on a `const` declaration of the enclosing component or hook body uses the cell of the instance, arm or row that declared it, wherever and whenever the function runs: in an event handler or render callback passed to a child, in an effect, or after `await` with no owner at all. Once that declaring owner retires, the call throws `ScopeDisposedError`. The functions a `signal$`, `derived$`, `query$` or Scope factory receives are producers, and they keep resolving through the owner whose cell they compute. A derived handle that a child receives therefore still computes from the child's cells. Independent roots in one document therefore see the same module state without sharing state across requests or documents. Retiring an instance fences its work; unmounting one root does not retire document-global state.

The explicit `createScope` surface remains available for manually managed data lifetimes:

```ts
import { createScope } from 'octane/signals';

const account = createScope({ scopeKey: 'account:42' });
const count$ = account.signal$('count', 0);
const doubled$ = account.derived$('doubled', () => count$.get() * 2);

account.batch(() => {
	count$.set(2);
	console.log(doubled$.get()); // 4, immediately
	count$.set((previous) => previous + 1);
});

const stop = doubled$.subscribe(() => console.log(doubled$.get()));
// subscribe does not deliver an initial notification.
count$.set(4);
stop();

// Retire this data owner when the account/session actually ends.
account.dispose();
```

`scope.asyncSignal$` is removed. Import `createResource(scope, key, describe)` for
an eager resource with an explicit owner, or use the normal owner-optional
`query$` declaration. Query construction is selected statically by these callers;
an application importing only synchronous scope behavior does not retain query
producers. There is no replacement compatibility method or runtime installation.

Keys are nonempty strings, unique within one scope. Two scopes with the same textual `scopeKey` still own separate state. A handle can read itself, or its owning scope can read it with `scope.get(handle$)`; a different scope cannot impersonate that owner. Derived computations may read handles belonging to another scope without taking ownership of them.

`scope.effect(run)` runs `run` at once, tracking the signals it reads, and runs it again after the batch that changes any of them. A function `run` returns is called before the next run and when the effect stops. `scope.effect` returns a function that stops the effect; the scope also stops its effects first when it is disposed, so their cleanups still read its values. An effect that reads a signal whose owner has retired stops silently. An effect lives until it is stopped or its scope is disposed, even when nothing else references the signals it reads.

```ts
const stop = account.effect(() => {
	const handle = setInterval(() => console.log(count$.get()), 1000);
	return () => clearInterval(handle);
});
```

A `null` key declares a keyless value: `account.signal$(null, 0)` or `account.derived$(null, () => count$.get() * 2)`. A keyless signal is not serialized, seeded, adopted, inspected or staged by a transition, and takes no entry in the scope's key table. A keyless derived value belongs to no scope and records no provenance. Use keys for anything that crosses the server boundary or should appear in `scope.inspect()`; use keyless values for local graphs that only the client computes.

A keyless `derived$` tracks the signals read while its computation runs. If it returns an action such as `{ disabled: busy$.get(), readDraft: () => draft$.get() }`, a change to `busy$` updates the action. The caller can keep `readDraft` and invoke it later to read the current draft. If the draft also determines whether the action is disabled, read it while computing `disabled`, for example `disabled: busy$.get() || draft$.get().length === 0`.

For an application that uses only keyless values, import `createKeylessScope` from `octane/signals/core`. This entry bundles the local signal graph, with effects, synchronous batches, undoable transactions and families. Its handles work with `octane/signals/react` and can participate in computations and transactions alongside handles from `createScope`. Use `createScope` for named values, serialization, adoption and transitions.

```ts
import { createKeylessScope } from 'octane/signals/core';

const draft = createKeylessScope({ scopeKey: 'draft' });
const title$ = draft.signal$(null, 'Untitled');
const length$ = draft.derived$(null, () => title$.get().length);
const edit = draft.transaction(() => title$.set('Notes'));
console.log(length$.get()); // 5
edit.undo();
draft.dispose();
```

`observeSignalChanges((handle, phase) => { ... })` observes writes and live value changes across signal scopes while diagnostics are active. It returns a stop function, passes only the handle and `write` or `change` metadata, and does not subscribe to or activate handles. Callbacks run untracked and cannot write signals; their errors do not interrupt the graph. A write that leaves a value equal still emits `write`, but does not emit `change`.

`createFamily(scope, create, options?)` keeps one keyless member per logical key, so the key set can grow and shrink while the program runs without growing the scope's key table:

```ts
import { createFamily } from 'octane/signals';

const row = createFamily(account, (id: string) => account.signal$(null, { id, done: false }));
const cell = createFamily(
	account,
	([r, c]: [number, number]) => account.derived$(null, () => `${row.get(`${r}`).get().id}:${c}`),
	{ keyOf: ([r, c]) => `${r}:${c}`, idle: 30_000 },
);

row.get('a').set((previous) => ({ ...previous, done: true })); // created on first get, then the same member
row.delete('a'); // evict and retire it; a later row.get('a') creates a new one
```

`create` must return a new keyless `signal$(null, …)` or `derived$(null, …)` handle of the family's scope. Keys match as a `Map` matches them, or by the value `keyOf` returns. A member is evicted by `delete`, by `clear`, by the scope's disposal, or, with `idle`, that many milliseconds after it was last observed, as a `watched` hook counts observers (an effect, a subscription or a renderer binding, directly or through derived values); an observer that returns in time keeps it, and a derived value nothing observes does not. Eviction retires the member as a scope's disposal retires its signals: reading it throws `ScopeDisposedError`, renderer bindings and `useSignalValue` invalidate once and then find it retired, public subscriptions end silently, effects that read it stop, and a derived member lets go of its dependencies, so an evicted member can be collected. Evicting is a write, so a computation or render cannot do it. An application that uses neither `createFamily` nor `createSignalMap` ships no family code. Members are keyless, so a family's state is not serialized or seeded across the server boundary.

### Sparse signal maps

Use `createSignalMap` when each reader needs one key and saving needs all
currently defined entries. Each key addresses a writable signal. Setting
`undefined` clears the choice without disconnecting readers.

```ts
import { createScope, createSignalMap } from 'octane/signals';

const scope = createScope({ scopeKey: 'rows' });
const choices = createSignalMap<string, boolean>(scope);
const row = choices.get('Worked');
const edit = scope.transaction(() => row.set(false));
const saved = choices.snapshot(); // Map { 'Worked' => false }
edit.undo(); // choices.snapshot() is empty; saved is unchanged
edit.redo();
```

Read `choices.get(id).get()` in a component. Use `snapshot()` for an imperative
save: it returns a fresh, shallow, **untracked** map, not a subscription to
future additions. It visits only defined entries, even inside a batch or a
transaction started by another scope. Undo and redo restore values, not
iteration order. Keep display order separately.

Members are keyless: writes are immediate, not staged by transitions or
included in hydration seeds. The map retains a cell while it has a value
(including `false`) or a connected reader. When both are gone, it drops the
entry synchronously, or as the enclosing batch drains so that nested
transactions still record one change per key. No timer or garbage collection
is involved in removing the entry.

A handle still addresses its key after release. A subsequent `get` of an
empty, unconnected key can return a different handle, so compare keys, not
handle identity. Handles, cached computations and undo receipts can keep
objects alive independently of the map. Release those references when you
no longer need them.

### Opt in to family hydration

A family remains transient by default. To send selected string-keyed members to the client, reserve one keyed snapshot per family namespace and keep the members keyless. Capture only the values selected for the response, after server writes and before `scope.serialize()`; recreate the same namespace in a client scope seeded with that response. Both the namespace and each member key have unambiguous identities: the namespace is a JSON tuple used as a reserved scope key, while member keys remain separate entries rather than concatenated strings.

```ts
import { createFamily, createScope, type FamilyOptions, type Scope } from 'octane/signals';

function seededFamily$<T>(
	scope: Scope,
	namespace: string,
	initial: (id: string) => T,
	options?: Pick<FamilyOptions<string>, 'idle'>,
) {
	const snapshot$ = scope.signal$<[string, T][]>(JSON.stringify(['family', namespace]), []);
	let selected = new Map(snapshot$.get());
	const family = createFamily(
		scope,
		(id: string) => scope.signal$(null, selected.has(id) ? selected.get(id)! : initial(id)),
		options,
	);
	return {
		family,
		capture(ids: readonly string[]) {
			const entries: [string, T][] = ids.map((id) => [id, family.get(id).get()]);
			selected = new Map(entries);
			snapshot$.set(entries);
		},
	};
}

const rows$ = seededFamily$(server, 'rows', () => 'server default', { idle: 30_000 });
rows$.family.get('a').set('server value');
rows$.capture(['a']);
const seed = server.serialize();
const client = createScope({ scopeKey: server.scopeKey, seed });
seededFamily$(client, 'rows', () => 'client default').family.get('a').get(); // 'server value'
```

This recipe uses exact string member keys and accepts only the `idle` family option; it does not support custom `keyOf` aliases. Reserve the `JSON.stringify(['family', namespace])` scope keys for this recipe, and use a distinct namespace for each family in a scope. Send each request's seed only to its matching client scope. Values must be serializable by `scope.serialize()`. A selected member recreated after eviction starts from its last captured value; call `capture([])` to discard that snapshot, or capture a new selection to replace it. This uses one keyed node per family regardless of the number of members created or evicted. Captures are explicit snapshots, so later member writes are not included until captured again.

### Writes and observers

Writes use `Object.is` equality and become visible immediately. Pass `{ equals }` as the third argument to `scope.signal$` or `scope.derived$` to treat more values as unchanged: `account.signal$('filter', [], { equals: sameItems })`. When `equals(previous, next)` returns true, the signal keeps `previous`, by reference, and nothing downstream recomputes, re-renders or is notified. Values `Object.is` already finds equal are never passed to it, a derived value's first result and its first after an error are never compared, and it runs untracked and must not write signals. A transition's write compares against the pending value. Nested batches defer notifications until the outer synchronous batch ends. `scope.action(fn)` preserves `this`, arguments, and the return value while applying that same batching rule. It does not untrack reads, roll back earlier writes on an exception, or keep a batch open across `await`.

Pass `{ watched }` to start work only while something observes a signal. `watched()` runs, untracked, when the signal gains its first observer: an effect, a subscriber or a rendered binding that reads it, directly or through derived values. The function it returns runs when the last observer leaves or the scope is disposed, and the next first observer runs `watched` again. A read with no observer, including one through a derived value nothing observes, neither starts it nor keeps it running. Return a `scope.effect` stop to connect an external source that follows other signals: the effect restarts its subscription when they change and its stop disconnects it. A synchronous write inside `watched` is what the first observer reads. An error thrown by `watched` or its cleanup is reported through `reportError` and does not fail the read, stop or disposal that ran it.

```ts
import { ScopeDisposedError } from 'octane/signals';

function subscribeSafely<T>(
	start: (publish: (value: T) => void) => (() => void) | Promise<() => void>,
	publish: (value: T) => void,
) {
	let active = true;
	let cleanup: (() => void) | undefined;
	const fail = (error: unknown) => {
		active = false;
		if (typeof reportError === 'function') reportError(error);
		else console.error(error);
	};
	let setup: (() => void) | Promise<() => void>;
	try {
		setup = start((value) => {
			if (active) publish(value);
		});
	} catch (error) {
		active = false;
		if (error instanceof ScopeDisposedError) throw error;
		fail(error);
		return () => {};
	}
	if (typeof setup === 'function') cleanup = setup;
	else
		void setup
			.then((stop) => {
				if (active) cleanup = stop;
				else stop();
			})
			.catch(fail);
	return () => {
		active = false;
		cleanup?.();
	};
}

const messages$ = account.signal$<Message[]>('messages', [], {
	watched: () =>
		account.effect(() =>
			subscribeSafely<Message[]>(
				(publish) => chat.subscribe(room$.get(), publish),
				(messages) => messages$.set(messages),
			),
		),
});
```

The fence belongs to each effect run: it ignores callbacks from a replaced or stopped subscription, installs synchronous cleanup immediately, and runs asynchronously acquired cleanup even if it arrives after the effect stopped. Rejected setup or late cleanup is reported through `reportError`.

`scope.transaction(fn)` is a batch that can be rolled back. If `fn` throws, or returns a promise, every signal it changed takes back its previous value before the batch ends, and the error is rethrown. No subscriber, effect or render sees a failed write: an effect that read one inside the transaction may run again, reading the restored values. Otherwise it returns `{ value, changes, undo, redo }`. `value` is what `fn` returned. `changes` lists each signal it changed once, as `{ signal$, previous, next }`, in the order it first wrote them, and leaves out one it wrote back to where it started. `undo()` writes the previous values back, last change first, and `redo()` writes the next values again, each in one batch, skipping signals whose scope has retired. A transaction inside another one joins it: an inner failure rolls back only the inner writes, and an outer failure rolls back both. An `undo` or `redo` inside a transaction is recorded like any write. A restored value is the exact previous reference, even when `equals` finds it equal to the value it replaces. Writes a transition stages are not recorded, but a rollback puts back a pending transition value that an urgent write in the transaction applied to. `scope.batch` is unchanged and keeps its writes when its callback throws.

```ts
const edit = account.transaction(() => {
	title$.set(draft.title);
	tags$.set(draft.tags);
	if (!validate(title$.get(), tags$.get())) throw new Error('Invalid draft');
});
history.push(edit);
// later
history.pop()?.undo();
```

An explicit renderer `startTransition` or `useTransition` Action is different from `scope.action`: a signal written inside it keeps its committed value and gains a pending value for that transition, the way a state update joins the transition's update queue. Derived and query values computed from it are pending with it. Committed reads, public subscriptions and DOM bindings keep the committed values. The components that read them render with the transition, and those renders, like the transition's own synchronous callback, read the pending values. The transition then suspends, holds and commits as its state updates do, and `isPending` stays true until it finishes. When it does, its signals commit: DOM bindings update first, and each subscriber hears of the change once. A boundary's configured timeout may show its fallback; the transition's signals commit when that boundary reveals its content. An urgent write commits immediately, and the transition's own update applies on top of it when it commits, as React rebases state updates. Two transitions that write the same signal, or a value derived from it, commit together.

Direct async Action setters join the renderer's existing in-flight Action batch, including function-valued form actions. Delegated user events, `flushSync`, insertion or layout effect callbacks, and unwrapped Effect Events retain urgent behavior. To keep an Effect Event invoked after `await` in the pending Action, wrap the call in `startTransition(() => effectEvent())`. The pending read context is synchronous: it is not installed globally across `await`. Functional setters evaluate against the pending value, while ordinary reads outside the transition's synchronous callback and its renders continue to observe committed state. `scope.action` alone does not import or install a renderer scheduler.

Transitions cover writable, derived, and query producers, including streams after their first value, and state that came from the server. A transition can change the selection of a query that a seed or a streamed result supplied during hydration: the adopted result stays committed while the new selection loads privately, and the server's channel hands its authority to the browser's request only when the transition commits. Returning to the adopted selection before then reuses the server result without loading it again. A transition started while hydration still holds a scope's adoption frame, such as from a hydrating layout effect, holds the components that presented the server values until it commits, so adoption never moves them past the screen they showed. Scopes suspended by the document lifecycle still refuse transition candidates.

The legacy `scope.derived$` callback remains synchronous. Facade `derived$` adds Promise and stream attempts. Derived evaluation, updater callbacks, selectors, native rendering, and historical adoption reject signal writes. Untracking a loader does not remove this separate write guard. [Strong mode](https://octanejs.dev/docs/strong-mode) reports these writes at compile time as it reports a state setter call: `.set()` on a handle whose name ends in `$` during render (`OCTANE_STRONG_RENDER_STATE_UPDATE`), synchronously in effect setup or a callback ref (`OCTANE_STRONG_EFFECT_STATE_UPDATE`, `OCTANE_STRONG_REF_STATE_UPDATE`), or inside a state or signal updater (`OCTANE_STRONG_IMPURE_UPDATER`). A module function that writes a signal is checked only where a component or hook calls it while rendering. A delegated event listener is not part of a render, even when the browser dispatches it synchronously from a render's DOM write (for example blur when a render disables a focused input). It may write signals, its reads are not render dependencies, and the rest of the render stays guarded. Plain values can be objects, but deep mutation is not tracked; replace a value to publish a change.

Explicit scopes own their producers independently of UI consumers. Unmounting one component removes its native subscriptions; it does not destroy shared resources used by another component. `dispose()` is idempotent and revokes requests, closes streams, releases dependency links and historical leases, and clears retained values. Surviving handles then throw `ScopeDisposedError`. Public subscriptions end silently on disposal.

## Server-owned HTML without a client renderer

An envelope-owning host can emit `earlySignalBootstrapScript({ nonce })` from
`octane/server` before exposing bound controls or streamed results, then pass
`earlySignalBootstrap: 'external'` to its fragment renderers to avoid duplicate
scripts. This inline script captures input/results without importing modules.
Live derivations and async behavior additionally require the renderer-free
signal engine; include that delivery in the eager byte budget.

Before importing modules that read document signals, call
`bootstrapStreamedSignalResults({ buildId, documentId, initialSignals })` from
`octane/hydration/streamed-signals`. `initialSignals` is the initial response's
native manifest, not a later cached HTML frame. It initializes unread document
state once; early user edits take precedence. Late or duplicate initial state
installation throws rather than rewinding live state. Native component roots,
if added later, use the returned `signalOwner`; none is required for behavior.
`installSignalDocumentLifecycle` accepts `readIdentity` for a host-owned identity
carrier; a null, changed or throwing identity read fails closed on persisted
restore. Deliberately custom `signalOwner` objects stay explicit and require
`runWithSignalOwner` around their behavior callbacks.

This result-only bootstrap accepts signal results without shipping Octane's DOM
region-placement implementation. Use the existing `bootstrapStreamedSignalHydration`
instead when the host calls `receiver.registerRegion` to let Octane place streamed
HTML. Both use the same document ownership, validation, bounded delivery and
lifecycle rules; choose one bootstrap per document. The result-only receiver
validates placement frames and their order but never applies their HTML.

For an existing server-owned control, bind its property without reconciliation:

```ts
import { bindSignalControl } from 'octane/signals';
import { draft$ } from './state';

const stop = bindSignalControl(document.querySelector('textarea')!, 'value', draft$);
// Dispose before replacing the node. For an accepted hydration handoff, offer
// this cleanup in controlLeases instead of calling it early.
// stop();
```

`value` supports text inputs, textareas and selects; `checked` supports checkbox/radio inputs.
Writable handles adopt captured early edits and receive native writeback.
Compiled writable controls require [matching server/client builds](./ssr.md#quick-start),
including controls nested inside conditional fragments or keyed lists.
Readonly handles only project their value; neither mode sets HTML `readOnly`.
The host retains structural ownership. No synthetic input, form-reset manager,
radio-group manager or renderer root is installed. Initial pending/error reads
throw and release the adapter's resources. Retain and call the returned cleanup.

The cleanup remains callable and also carries an explicit handoff capability.
A fixed textarea presentation using `value={unbound(draft$)}` can pass it in
`hydrateRoot`'s `controlLeases`, alongside its `bindingLeases`. A suspended or
declined attempt leaves the early owner active; only an accepted matching
takeover retires it. See [presentation handoff](./deferred-hydration.md#optional-handoff-to-normal-hydration)
for the supported shape and ownership requirements.

Use the same bundled engine instance for early and later consumers. Loading an
independently bundled second copy is not a state handoff. For synchronous native
actions, load the responsible controller early; deferred replay cannot recreate
expired transient user activation.

## Async resources, retries, and streams

Prefer `query$` for new keyed sources. A selector result of `skip` produces an idle snapshot and does not start the loader. `undefined` is still a valid selected key. `refetch()` keeps a usable same-selection result visible with `refreshing: true`; `reset()` deliberately returns strict reads to pending presentation. Loaders receive the prior ready value as optional `previous` and a fresh attempt `AbortSignal`.

```ts
import { createResource, createScope, query } from 'octane/signals';

const account = createScope({ scopeKey: 'account:42' });
const selectedId$ = account.signal$('selected-id', 1);

const userQuery = query('user', async (id: number, { signal }) => {
	const response = await fetch(`/api/users/${id}`, { signal });
	if (!response.ok) throw new Error(`User request failed: ${response.status}`);
	return response.json() as Promise<{ id: number; name: string }>;
});

const user$ = createResource(account, 'user', () => userQuery(selectedId$.get()));
const card$ = account.derived$('card', () => ({
	id: selectedId$.get(),
	name: user$.get().name,
}));

selectedId$.set(2);
const previousCard = card$.latest(null);
user$.retry(); // Quiet refresh if the selected request still has a usable value.
user$.retry({ pending: true }); // Strict reads suspend until the new result.
```

The description runs eagerly and tracks its synchronous reads. The loader, including its synchronous prefix, is untracked. Equivalent canonical query arguments share an in-flight request within one data scope. Retrying a shared entry retries it for all selectors of that entry. Distinct owners do not share requests. Incompatible loader definitions under the same query key are rejected.

Every attempt has a revocable publishing lease. An obsolete resolve, rejection, stream yield, or completion cannot publish after selection changes, retry, or disposal, even if the producer ignores cancellation. Entries are removed when no resource selects them; there is no idle cache of every historical request key.

A `query$` declared in a component captures that render's props and locals in its selector and loader. Each render declares the cell again, and that render reads the selection its own selector makes. An equal canonical selection keeps the committed request and adopts the new closures, including a new inline loader, without refetching. A changed selection starts the new request privately for that render. If the renderer accepts the render, the cell switches to that request and releases the previous one, aborting it when nothing else selects it. A render the renderer discards, such as a held transition or a suspended attempt, never changes what committed readers see. The pending request stays with the cell so the retried render adopts it instead of starting it again. A newer selection replaces it. So does a newer attempt that renders a different component, key or arm in the owner's place, or completes without it: the owner retires and its request aborts. A place that attempt has not reached keeps its request. A closure from an earlier render, such as a stale event handler, never rebinds the cell.

Cancellation callbacks are untracked producer code. If abort or iterator cleanup retires the scope, the canceled caller cannot start replacement work. If cleanup retries synchronously, that nested attempt keeps its lease even if its loader immediately fails.

Request arguments and serialized values accept undefined, null, booleans, finite numbers, strings, dense arrays, and acyclic plain objects with enumerable string data properties. Object keys are canonicalized; undefined and negative zero remain distinct. Accessors, symbols, custom prototypes, sparse arrays, cycles, and nonfinite numbers are rejected. Request arguments are copied and frozen before loading, so mutating the caller's object cannot change an in-flight identity.

A stream query uses `query(key, loader, { kind: 'stream' })`, where the loader returns an async iterable or a promise of one. Before its first yield the resource is pending and connecting. A yield makes it ready and open; normal completion keeps the last value and marks it closed and complete. Completing without any yield is an error. Cancellation requests both abort and iterator closure. Iterator factory, `next()`, and result-accessor failures become resource errors.

Renderer integrations attach an already-validated early result channel with `attachStreamedSignalResult(receiver, owner, identity)`. The adapter binds the exact document, instance, node, selection generation, and attempt before attaching. Frames or a receiver failure may arrive before the query module evaluates; they remain bounded by the receiver and settle the later local query without starting a duplicate browser request. A changed selection, attempt, or retired owner rejects the channel instead of reviving it. This is renderer infrastructure, not an application data-loading API.

## Optimistic actions

`optimistic$(source$)` layers operation-owned tentative values over a writable or query source. A write must belong to `action$`; the first write pins the exact owner, current `requestKey`, and concrete selection generation, so changing selection cannot move an overlay to another record or resurrect it after an A→B→A transition.

```ts
import { action$, optimistic$ } from 'octane/signals';

const visibleUser$ = optimistic$(user$, {
	compareAuthority: (incoming, current) => incoming.revision - current.revision,
});
const save = action$('user.save', async (operation, name: string) => {
	const id = user$.get().id;
	visibleUser$.set((user) => ({ ...user, name }));
	try {
		const authoritative = await updateUser({
			id,
			name,
			operationId: operation.id,
		});
		operation.adopt(authoritative);
	} catch (error) {
		if (mayHaveReachedServer(error)) return operation.uncertain();
		throw error;
	}
});
```

An updater passed to `set` is replayed over each newer source value, as `useOptimistic` rebases its updates: a pending edit stays visible on top of a refetch, a stream value or a direct write to the source, and the source's own changes show through it. Overlays apply in the order their operations first wrote. A plain value replaces whatever is below it. While the source has no ready value, the last view stands in for it.

The action's synchronous prefix is batched. After `await`, opaque helpers use `operation.set(visibleUser$, update)` because ambient operation state is deliberately not carried across arbitrary async code. A definitive rejection removes only that operation's overlay. `operation.adopt(value)` updates only the still-matching pinned source selection; it cannot overwrite a later selection. `operation.until(read, { timeout })` observes pinned authority with its own overlay excluded.

For concurrent server writes, configure `compareAuthority(incoming, current)` before dispatch. It must be pure and return a finite number: positive means strictly newer; zero or negative settles the successful operation and removes only its overlay without replacing authority. Comparison uses the current source value, not an optimistic overlay. Thus receipts for revisions 2 then 1 leave authority at revision 2 while both operations settle. Operation IDs and client request order do not establish server freshness.

Handles for the same owner/source share that policy. Omitted options reuse an existing comparator; a different explicit comparator function is a configuration error. Without a comparator, adoption retains arrival-order behavior for unversioned/local uses and cannot guarantee monotonic server revisions. Independently fetched or streamed authority still needs its own freshness policy; this option governs action receipts, not every source update.

An action only receives the arguments supplied when it is invoked. If its handler is deferred, snapshot the command's inputs in an eager handler and pass them through [behavior capture](./deferred-hydration.md#capturing-command-input-before-deferred-work). Live input handoff preserves the newest editor state, not each earlier Save's payload. A captured submission must not reread the latest draft or rewind the editor when it runs.

`operation.uncertain()` returns an identifiable `{ status: 'uncertain', operationId }` receipt and keeps the overlay for explicit reconciliation. A thrown transport error with code `OCTANE_RPC_UNCERTAIN` is wrapped as `ActionUncertainError` with the operation ID and original cause. Neither path retries a mutation. Use `isActionUncertain(value)` to distinguish both forms. The operation ID is ordinary serializable input for an application server call; the transport does not invent durable idempotency or receipt storage.

Retain the operation if the application needs in-memory reconciliation after an uncertain response. Once an authorized receipt lookup establishes the outcome, call that operation's `adopt(authoritativeValue)` or `reject()`. Adoption still requires the original live owner and exact selection; rejection removes only that operation's overlay, including after supersession. Confirmed and rejected operations are terminal. `until` rejects on selection supersession or retirement, and stops when the operation receives a definitive response; another record's data cannot confirm the old write. This does not persist operations across reloads or perform the receipt lookup automatically.

## Availability and retained values

| Read                                   | Contract                                                                                                                          |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `handle$.get()` / `scope.get(handle$)` | Return the current ready value, throw its pending thenable, idle error, or source error.                                          |
| `handle$.latest(fallback)`             | Return the whole last successful computation, or the fallback if none exists. This result need not have appeared in committed UI. |
| `handle$.snapshot()`                   | Return an immutable idle, pending, ready, or error record. Ready records have `value`; error records have `error`.                |
| `scope.isPending(() => handle$.get())` | Catch pending thenables and return a boolean; other errors still throw.                                                           |

Snapshots also expose `refreshing`, `connection`, `complete`, and an optional request identity. Undefined, null, false, and empty strings are usable values, not pending sentinels. A stream can be ready while its producer is incomplete. Ready derived snapshots aggregate activity from their dependencies.

A synchronous computation can also throw a thenable, as a resource reader does, to wait on it. The value is pending until that thenable settles; the computation then runs again and its readers are notified. A thenable that has already settled cannot report a change, so a computation that throws it again stays pending until a signal it reads changes.

An async `derived$` attempt may use its context's `read(handle$)` for a dependency discovered after `await`. Changing any attempt dependency revokes publication, aborts the attempt signal, closes an active iterator, and starts a new attempt. A producer that ignores abort still cannot publish an obsolete resolution, rejection, yield, or completion. A Promise that resolves to an async iterable is unwrapped before any value is published.

`latest` retains one complete _calculation result_, not an arbitrary mixture of old and new fields. Keep the identity and commands that belong to that result in the same projection. For example, a retained card for item 1 must not carry item 2's delete command while item 2 loads. A successfully calculated object can be retained while one of its next inputs is pending. Ordinary errors preserve that last result, but `latest` never hides a retired owner or an incompatible/released historical frame. Resource retry and UI error-boundary reset remain separate operations.

Live retained results remain valid only while every contributing data owner is alive, including owners reached through nested derived reads. Retiring an originating owner invalidates the result even after a new pending branch stops reading that owner. It also wakes pending consumers so retirement cannot leave a view waiting forever. Equal replacement values still replace their ownership provenance. Serialization rejects a retained value whose live origin has retired, including during reentrant cancellation callbacks.

`isPending` asks whether its authored expression can produce a value. `scope.isPending(() => resource$.get())` returns true while that strict read suspends; `scope.isPending(() => resource$.latest('loading'))` returns false when the fallback or retained value succeeds. It does not convert ordinary errors into pending. Use snapshots to inspect background refresh or stream activity.

## TSRX components and existing hooks

Native JSX attributes and individual object-style properties accept signal handles. Reusable types such as `CSSProperties`, `HTMLAttributes`, `SVGProps`, `ComponentProps`, and `JSX` imported from `octane` keep their scalar value types, so components can read and calculate with those values. Components that accept handles must declare that capability explicitly with `SignalHandle<T>`, or use the binding-aware `JSX.IntrinsicElements` types from `octane/jsx-runtime` when forwarding host props.

Controlled textareas preserve native Undo/Redo grouping while keeping their reset
baseline synchronized with the current value. Updating the existing text node
avoids replacing it between accepted edits. This applies to writable signals,
sampled values, and ordinary state. A different programmatic value still updates
the live value, and native form reset keeps the textarea and model consistent.

`useSignal$` is available from `octane/signals/client`; server compilation selects `octane/signals/server`. It uses the existing compiler-assigned hook slot and the real component scope's cleanup:

```tsrx
import { useMemo } from 'octane';
import { useSignal$ } from 'octane/signals/client';

export function Counter() @{
	const count$ = useSignal$(0);
	const label = useMemo(() => String(count$.get()));
	<button onClick={() => count$.set((value) => value + 1)}>{label as string}</button>
}
```

When a component receives its signal reader through props and has no signal API binding to import, import the signals module for its native-read compilation:

```tsrx
import { useMemo } from 'octane';
import 'octane/signals';

export function Reader(props: { read$: () => string }) @{
	const value = useMemo(() => props.read$());
	<output>{value as string}</output>
}
```

The import must be a runtime import; `import type` does not enable native reads.

Native reads use Octane's existing component scopes, blocks, scheduling, and acceptance machinery. The compiler carries read evidence through its own memoization and deferred values. A stable signal handle alone is not evidence that its value is unchanged. Committed subscriptions remain alive until replacement work is accepted, and discarded work releases its provisional subscriptions.

Signal-consuming renderer modules activate a versioned private runtime capability before rendering. The runtime then collects reads around the actual component invocation, before parameter defaults and destructuring execute. Setup reads also remain tracked when a function returns an intermediate JSX variable or an explicit `createElement` result. A compiled `@{}` body needs no bracket of its own, because the renderer already collects for the scope it renders. The brackets other compiled JSX functions carry join that same invocation; they never create a second subscription owner. Compile native consumers and their custom hooks through the standard Octane toolchain so inferred memo caches carry native read evidence.

Use `$` for signal bindings and functions that return native signals or hide live native reads. In a module with a runtime signals import, compiler naming diagnostics recognize the branded API and statically known native-capability aliases and helpers. Optional TypeScript name validation is separate and can diagnose imported signal types without enabling native reads. Neither check renames old bindings or ordinary properties merely because they end in `$`. Opaque imported functions can exceed static naming analysis; compiler-owned caches must still preserve reads observed at runtime.

An inferred memo tracks its lexical dependencies and the native reads made while computing its result. A cache hit replays that read evidence so the component remains subscribed:

```ts
const formatted = useMemo(() => formatCount(count$.get()));
```

For an explicit dependency array, sample values during rendering:

```ts
const count = count$.get();
const formatted = useMemo(() => formatCount(count), [count]);
useEffect(() => recordCount(count), [count]);
```

Known native reads hidden inside a `useMemo` callback with fixed dependencies are diagnosed; `[count$]` observes the stable handle, not its changing value. The explicit `null` dependency form remains the existing every-render escape. Effects and event callbacks read imperatively and do not create render subscriptions. Explicit arrays are never rewritten. Imported aliases, namespace calls, and plain custom-hook modules use the same inferred memo contract.

Naming diagnostics and hook-slot assignment are separate analyses. Native hook-slot recognition follows direct named imports, including import aliases ending in `$`, and non-computed namespace calls. Further local aliases introduced by `const` assignments or namespace destructuring are not canonicalized as native hook sites.

The handle remains stable for that hook lifetime. Letting it escape does not transfer ownership; it is unusable after its component scope is retired. Conditional hooks follow Octane's existing call-site slot rules; plain JavaScript loop hooks remain invalid. Server-local signals end with their render pass and do not enter shared-state seeds.

Local `useDerived$` and local async hooks are not part of the API. A `derived$` or `query$` declared in a component body follows that body's renders instead. The compiler lists the render values its closures and options capture, as it infers an omitted hook dependency list. A render whose captured values are all `Object.is`-equal to the accepted ones keeps the accepted definition without running it again, so a derived object keeps its identity and an effect that depends on it does not rerun. Signals read inside the closures are tracked as graph dependencies, not as captured values. A handle from a `signal$` declared in the same body with no key or a literal key names one cell for the instance's lifetime and is not listed. A body creates new handles on every render, so any other captured handle, such as another local `derived$` or `query$` handle or a handle passed as a prop, is compared by the cell it resolves to. It is unchanged while it resolves to the same accepted cell, and changed when its key selects another cell or when this render presents a redeclared definition of that cell, so the declaration reads the definition its render presents. A declaration without this list reevaluates on every render. That covers an uncompiled call. It also covers a declaration whose closure captures a variable or class initialized after it, including the variable whose own initializer contains the declaration, or a variable that is assigned again. In each case the value where the declaration runs is not the one the closure later reads. A render that captured a changed value stages its declaration: the render evaluates its own closure in a private view of the cell, and the cell adopts it only when the renderer accepts that render. A discarded or speculative render never mutates the committed computation. Committed readers, transitive derived values, and memoized children that hold an earlier handle keep the accepted definition. A synchronous `derived$` result is recomputed from the changed captured values. Asynchronous `derived$` work has no selection identity to share with a retried render. A render that may be discarded therefore keeps presenting the committed value; asynchronous work its closure starts becomes the cell's attempt only if that render is accepted. Once a cell's result is asynchronous, a later closure is adopted for its next restart from a signal it reads; captured render values alone do not restart it. Use `query$` for asynchronous work keyed by render values, and `scope.derived$` for explicitly owned computations.

A declaration that captures a value its body creates on every render, such as an inline object or function, runs again on every render. When the renderer accepts the render, a result equal to the accepted one publishes nothing: the same value, the same error, or a read still waiting on the same pending dependencies. A result that never compares equal, such as a new object or a new error, notifies the cell's readers again, and a reader's render declares it again. That cycle spends the nested-update budget of the update that started it, as a layout effect that updates state on every pass does, and fails with the maximum update depth error in production and development rather than rendering without end. Create such a value outside the component, or keep it stable across renders.

A Suspense boundary's first attempt that has not committed restarts its hooks when its parent renders it with new inputs, but keeps its `query$` requests. The new attempt re-selects each query from its own inputs: an equal selection shares the request already in flight, and a changed one starts its own request and aborts the earlier one. A component that declares a `signal$` or an asynchronous `derived$` restarts its cells with the attempt, because neither can follow new inputs.

### Signal-valued styles

DOM `style` accepts native signal handles as property values, using the actual CSS
property names:

```tsrx
import { useSignal$ } from 'octane/signals/client';

export function Position(props) @{
	const left$ = useSignal$(0);
	const right$ = useSignal$(0);
	<div style={{ ...props.style, left: left$, right: right$ }} />
}
```

For a direct template style, signal changes update the style binding without
rerunning component setup. The binding uses the normal scheduler, CSS value
rules, Suspense, and hydration. Numeric lengths receive `px`; unitless values,
custom properties, `!important`, and property removal retain their normal behavior.
You can also pass a signal containing an entire style object, CSS string, or `null`.
Unmounting releases subscriptions without disposing shared signals.

Use `SignalCSSProperties` from `octane` for types that accept signal-valued CSS
properties. `CSSProperties` describes ordinary CSS values for compatibility with
libraries that consume them. The `$` naming rule still applies to signal bindings
and ordinary JavaScript object fields; inline DOM style keys use CSS names.

Hosts with JSX prop spreads or duplicate attributes, and stored return-JSX
elements, retain their existing render scopes and source-order resolution. Their
styles also accept signals, but may rerun that broader scope. Explicit `.get()`
reads continue to subscribe the scope that executes them. Other DOM attributes
continue to use explicit reads.

### Stored element compatibility

The primary native component path remains compiled `@{}` TSRX. Ordinary `return <…>` syntax inside a `.tsrx` file is also supported, with different stored-value behavior and measured costs.

Stored JSX resolves its dynamic element record and children in the represented render scope. Inspecting its `type`, `props`, or children outside rendering does not freeze those reads for later rendering. The compiler uses the existing descriptor path for ordinary return-JSX functions in both client and server modes; `@{}` bodies keep their compiled template path. Returned subtrees containing compiler-only syntax, such as document-head metadata and template directives, retain their compiled fragment descriptor while deferring its read expressions. Their inspection exposes that fragment's existing descriptor ABI, not an ordinary host record. This distinction has a runtime cost and is measured separately from engine costs.

Styled native returned fragments use an inspectable `Fragment` descriptor, including static and empty fragments. This lets server styles enter the current request when a stored fragment renders. Unstyled static fragments retain their positional-array representation. Styles are not queued globally for a later, unrelated server render.

## React components

`octane/signals/react` reads the same handles from React 19 components with no Octane compiler. It imports only `react` (an optional peer); `octane/signals` itself stays renderer-free.

- `useSignalValue(handle$)` subscribes with `useSyncExternalStore`. Its subscribe and snapshot callbacks are stable per handle, so a new handle resubscribes and an unchanged one does not. It subscribes as a renderer binding, not through the public `subscribe`: when the handle's scope retires, the component re-reads and the read throws `ScopeDisposedError` to the nearest error boundary instead of showing a retired value. A derived value re-renders its readers only when the value changes.
- `RetainedSignalProvider` supplies defaults for retained readers below it: `getServerSnapshot(handle$)` resolves a historical snapshot, and `retainOnHide` controls Activity retention. Nested providers inherit omitted fields, and explicit hook arguments override provider defaults. Without a provider, retained readers use the live server snapshot and retain on hide.
- `useRetainedSignalValue(handle$, getServerSnapshot?, retainOnHide?)` keeps a mounted reader subscribed while React Activity hides it. Watched sources stay active, and the component reads the latest value when revealed. Removing a hidden reader or replacing its handle releases its subscription after commit. Pass `false` as the third argument to disconnect on hide. If a disconnected reader returns, it subscribes during layout so two switching Activities can hand off a shared watched source. Initially hidden trees begin observing when React first connects their passive effects.
- `useOptionalRetainedSignalValue(handleOrFallback)` reads a retained handle when present and returns a primitive fallback exactly when inactive, without subscribing. A live handle may itself contain `null`; that value is preserved. It uses the same provider defaults as `useRetainedSignalValue`.
- `useSignalSubscription(source, retainOnHide?)` provides the same Activity lifecycle when you supply custom snapshots. Pass its result as the subscribe function for one `useSyncExternalStore` call in the same component, for example `useSyncExternalStore(subscribe, () => items$.get().length, getServerCount)`. The source can be a signal handle, a stable `(notify) => cleanup` function that attaches the signal listener, or `null` while the snapshot returns a plain fallback. Changing the source releases its previous subscription. Its retention argument also inherits from `RetainedSignalProvider` when omitted.
- A store from `createStore` is not a handle. `storeBinding(store)` from `octane/signals/renderer` returns a stable `subscribe` to pass here and a `getSnapshot` of the store's committed value: `useSyncExternalStore(useSignalSubscription(binding.subscribe), binding.getSnapshot, getServerCity)`.
- By default the server snapshot is the live handle read. Render each request with its own scope, serialize it, and hydrate with `createScope({ scopeKey, seed })`; this is sufficient if live state has not advanced before hydration. If it can advance, pass `useSignalValue(handle$, getServerSnapshot)` a stable historical snapshot. React uses that callback on the server and during hydration, then catches up to the live handle through the regular subscription.
- A read that throws throws from the component: a pending async handle suspends, and a failed one reaches the error boundary.
- `SignalScopeProvider` passes a scope to `useSignalScope()`. It borrows the scope and never disposes it. The application creates one per root or request and disposes it after unmounting the tree that reads it. React does not own scopes here: a scope created during render is lost when StrictMode or Suspense discards that render, and one created in an effect is missing from the first render and from SSR.

When React replaces nested `RetainedSignalProvider` subtrees under the same surviving provider in one commit, retained readers hand off their shared watched dependencies. A departing reader stops notifying React on unsubscribe. Its producer can stay connected through the incoming subtree's passive effects, including when that subtree reads a different handle. This keeps shared sources running across the switch. The last incoming provider drains those releases in the same passive pass. A custom cleanup that throws during the handoff reaches the error boundary above that provider. Set `retainOnHide` to `false` on an outgoing reader if its cleanup must precede incoming subscriptions. A removal with no replacement keeps its usual cleanup timing.

For a seeded scope, an adoption frame supplies that historical read without rewinding live state:

```tsx
const scope = createScope({ scopeKey, seed });
const name$ = scope.signal$('name', '');
const frame = scope.beginAdoption(seed);

function Name() {
  return <span>{useSignalValue(name$, () => frame.run(() => name$.get()))}</span>;
}
```

Create the frame outside React render and retain it until every boundary that needs its historical snapshot has hydrated, including delayed Suspense boundaries. Release it after those boundaries complete, or when the root unmounts; do not release it from a parent layout effect while a child boundary can still hydrate. The application owns the frame and the borrowed scope. The callback must return the same snapshot for repeated hydration reads; for decoded objects, read from the retained frame rather than decoding again.

## Server rendering and historical adoption

For streaming pages, read queries inside separate `@try`/`@pending`/`@catch`
boundaries. The server sends the page shell with placeholders first, then the
first ready HTML for each boundary. Later yields from a stream query travel as
data; an active view or binding displays them. Each yield is the whole next
value, not an instruction to append HTML or array items.

The standard fullstack host connects this result delivery automatically. A
custom host opts in with the renderer's `streamedSignals` option and installs
the browser bridge before importing signal consumers. See the
[SSR setup and examples](./ssr.md#stream-data-with-signals).

Use request-local data scopes on the server. Native completed reads produce a versioned, tagged seed manifest, including the exact read channel: strict value, retained `latest`, or ready snapshot. Equal textual scope keys in one presented graph must identify the same owner. A retained result keeps the query identity that produced it, not the current pending selection's arguments.

Client adoption reads immutable historical frames while live state continues independently. It never rewinds a live writable value or populates a live derived cache with an older result. Root, delayed-island, and streamed-segment adoption own separate leases, released after accepted layout work. On release, a component renders again only if a value it read changed: the live value is no longer `Object.is`-equal to the server's, or a snapshot read's status or activity changed. Otherwise its reads move to live state without rendering, and later writes render it as usual. A decoded object or array is a new copy, so a component that read one renders again. A matching completed resource seed avoids a duplicate client load. A resource seed for a request the client no longer selects, because its props or state differ from the server's, is not presented: the client loads its own selection as if unseeded, and adoption keeps the server's nodes while reporting any text that changed as a recoverable hydration mismatch. An incomplete ready seed alone starts a new quiet client attempt; with a matching streamed-result channel, the client joins the existing server attempt and receives its later values. The server producer itself stays on the server.

The engine also exposes `scope.serialize()` and `scope.beginAdoption(seed)` for explicit embedding. A frame's synchronous `run(read)` installs that owner's historical view, `retain()` acquires another independent lease, and `release()` ends one lease. Nested reads of other shared owners require their frames too. Releasing a frame affects presentation validity, not live data.

A serialized seed is an explicit copy of data, not a live cross-owner reference. Its decoded historical values belong to the adopting owner and its frame leases. The wire format does not transport another process's live ownership identities; retiring an original owner does not retroactively erase a seed that was already copied.

Pending producers and error objects are not transported. Native pending/catch arms that cannot be seeded are marked for fresh rendering within their owned hydration range. An unexpected missing native channel triggers hydration recovery rather than becoming an application error or silently combining historical and live reads. Completed output that directly samples a pending/error snapshot, or converts pending demand into an `isPending` result, is unsupported by the ready-state transport and receives a diagnostic. Use a pending boundary or a serializable `latest` projection instead.

### Share the initial document history

A custom host can emit one initial document `ScopeSeed`, then supply that seed as
`initialDocumentSignals` to both the server renderer and `hydrateRoot`. The
renderer snapshots it once per request. The client snapshots it once per root,
and deferred `<Hydrate>` boundaries and streamed Suspense arms borrow that
immutable history when they activate.

```ts
import { renderToString } from 'octane/server';
import { createScope, runWithSignalOwner } from 'octane/signals';
import { App, route$ } from './view.tsrx';

const request = createScope({ scopeKey: 'octane:document' });
runWithSignalOwner(request, () => route$.set('thread'));
const initialDocumentSignals = request.serialize();
const rendered = renderToString(App, {}, {
  signalOwner: request,
  initialDocumentSignals,
});
// Emit initialDocumentSignals once in the host's early document bootstrap,
// before rendered.html. Escape bootstrap JSON for its HTML/script context.
```

`route$` is a compiled module declaration such as `signal$('home')`. Each
matching native manifest references the seed's exact signal key and read
channel. Matching includes the complete encoded entry, including query identity
and readiness metadata; equal displayed text alone is insufficient. A read that
differs from the initial seed keeps its own entry. A manifest contains only the
historical reads its own HTML needs, so an unrelated initial entry does not
silently become available during that boundary's adoption.

For a host using the streamed-result bridge, initialize the live document once
from that original seed before importing consumers:

```ts
import { hydrateRoot } from 'octane';
import { bootstrapStreamedSignalResults } from 'octane/hydration/streamed-signals';

// The host installed the parser-time signal/selection bootstrap earlier.
const page = bootstrapStreamedSignalResults({
  buildId,
  documentId,
  initialSignals: { version: 1, scopes: [initialDocumentSignals] },
});
const { App } = await import('./view.tsrx');
const root = hydrateRoot(container, App, {}, {
  signalOwner: page.signalOwner,
  initialDocumentSignals,
});
```

`initialDocumentSignals` must retain the original response's seed, with the same
build, document and owner authority on both sides. Do not replace it with a
snapshot of later live state. The seed's scope key must match `signalOwner`'s
document owner; omitted owners use `octane:document`. Hydration history does not
initialize the live owner. An existing write before activation remains live:
the boundary first adopts its server value through accepted refs and layout
work, then reconciles with current state after commit. Later streamed results
continue through the existing owner and do not reinstall this seed.

Pass `initialDocumentSignals` and the same `signalOwner` to
`bootstrapIndependentHydration` or `registerIndependentHydrationIsland` for
parent-free boundaries. Registration captures the seed before delayed module
loading, and activation forwards it to its own hydration root. Root unmount
releases the root's retained history without retiring the borrowed data owner.

Without this option, native transport remains the existing version 1 manifest.
When at least one entry matches, the renderer emits a version 2
`NativeSignalManifest`: `scopes` carries distinct entries and `initialDocument`
carries `{ scopeKey, entries: [{ key, read }] }` references. Missing seeds,
unresolved references, duplicate references and overlapping reference/entry
history are rejected. The host's early bootstrap always carries the full
version 1 seed; a compact rendered manifest is not a document initialization
seed.

`createStreamedRegionPlacementFrame` packages a standalone historical frame.
If its render used compact history, also provide `initialDocumentSignals` in
its placement options so the helper can materialize the exact full history
required by that protocol. Standalone placement frames still transport their
own historical values. Their HTML keeps its compact native sidecars, so pass
the original seed again when hydrating the placed content.

## Inspection and current limits

`scope.inspect()` returns metadata about nodes, dependencies, subscriptions, request activity, adoption leases, and retirement. It does not evaluate dormant computations or include values and callbacks. Tracing is off by default; `createScope({ scopeKey, debug: { traceLimit: 256 } })` enables a bounded metadata-only trace.

DevTools can inspect native reads when profiling is enabled. Historical performance measurements are in the [implementation evidence](experimental-scoped-signals-evidence.md). Scoped ownership, async coordination, and retained values have costs beyond raw Alien Signals; engine measurements alone do not establish browser rendering speed.

The supported native rendering targets are the DOM client and server, and universal renderers that declare the `signal-bindings` capability (see below). Deep stores, mutation journals, cross-root atomic reveal, cross-realm handoff, and native reads in other non-DOM hosts are outside this API.

## Universal renderers

A universal renderer config that lists `signal-bindings` in `capabilities` accepts modules with a runtime signals import. Other universal renderers still reject them with `OCTANE_NATIVE_READ_TARGET`.

- Import `createStore` from `octane/signals/client` and `use` from `octane` as in a DOM component. The compiler selects `octane/signals/universal` and the renderer’s own `use`. Pass the same store to both renderers to share its value. A store write started in the synchronous part of a Universal action stays pending until the action settles. Later writes replace the pending value. A replacement in a DOM transition follows that transition’s timing. Each renderer schedules its own readers; the roots need not paint together.
- If a Universal component reads a store and suspends before it mounts, changing the store retries the suspended content. For example, a reader using `use(use(store))` can show the replacement value while the original promise is still pending.
- A signal handle passed as a host prop (`<label value={count$} />`) or rendered as a child (`{count$}`) binds that host directly. The host mounts with the signal's current value; a write publishes one `update` command for each bound host in a binding-only batch, without rendering the component again. Writes in the same task are coalesced into one batch on the root's microtask, and a write while a render is pending waits for that commit.
- A read during render (`count$.get()`) subscribes the component when its render commits. A change renders the component again through the root's ordinary scheduling, as a state update does; a later render that no longer reads a signal drops its subscription.
- Bound hosts follow the experimental host-binding rules: an ordinary prop (not `ref`, `key`, `children` or an event), a local direct root (no transport or DOM bridge), and an update-only host without lifecycle callbacks. A signal whose value is an element is not bound; read it during render instead. A handle passed as an event handler fails with an error that names the function to write instead (`onPress={(event) => handler$.get()(event)}`).
- A `style` object whose values include signal handles binds as one source: a write to any of them publishes one `update` with the whole style, without rendering the component again. In a template program the style stays a structured program value.
- `useSignal$` works in universal modules: the compiler routes `octane/signals/client` and `octane/signals/server` to `octane/signals/universal`, whose `useSignal$` keeps the signal in a component-local cell of the universal owner. The cell is created once, disposed when the component unmounts and kept while an Activity hides it. Calling that entry before a signals module enabled native reads throws `useSignal$ in a universal renderer module requires a renderer with the signal-bindings capability.`
- Global signals need a document owner. Without a DOM document, a universal module's `__enableSignalDocument(1, true)` (emitted by the compiler) gives the host one document-scoped owner; on a DOM page the document's owner is used as before.
- With the `scoped-styles` capability, a dynamic `class` in a signals module goes through `universalScopedClass(value, scope)`, which appends the scope classes at runtime, so a class handle stays bound. Rows that only call it remain memoizable.
- Rows of an `@for` in a signals module are not compacted into leaf lists, since their values can carry handles. A handle in a template-program slot stays in the program: rows mount as one program run carrying the current values, and the binding attaches to the row's host and slot, so a write updates only the bound program node.
