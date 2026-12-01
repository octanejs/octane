# Strong mode without general effects

> Drafted 2026-12-01 against `main` at 457ac5f5a0. **Status: PROPOSAL.**
> Nothing here is implemented. Line references will drift; function,
> diagnostic, and file names are the stable anchors.

## Summary

Strong mode would stop accepting `useEffect`, `useLayoutEffect`,
`useInsertionEffect`, and `useEffectEvent`. In their place it offers a small set
of primitives, each named after the external system it connects to: a
listener, a subscription, a timer, an observer, a measurement, a stored value,
a document attribute, an element attachment, an owned resource, and a callback
that runs after the commit an event caused.

The rule Strong would enforce:

> **In a Strong module, no authored code runs because a component rendered.**
> Authored code runs because something happened (an event, a timer, a message,
> a navigation), or inside a module-scope definition whose lifecycle Octane
> drives. What runs after a commit is decided by Octane-owned primitives with
> fixed behavior.

An effect is "run this closure after some commit, with these inferred
dependencies". That is the escape hatch. Every Strong effect diagnostic today
narrows what the closure may do after the fact. The primitives here invert
that: the author declares *what* they connect to, and Octane owns *when* it
connects, how long the connection lives, what releases it, and how its callbacks
re-enter the component.

The census below covers 159 effect call sites in application-level code and
about 1,010 in binding packages. The built-in primitives express roughly three in four of
the application sites directly. Almost every remaining site is third-party instance
lifecycle, router or renderer commit plumbing, or child registration. These
move into module-scope definitions (`defineAttachment`, `defineResource`): still
imperative code, but code that cannot see component state, must release what it
acquires, and is listed by the build. Raw effects stay available in compatibility
modules and packages, behind the coverage baseline and `strongDependencies.allow`
that already exist. There is no inline suppression.

## 1. Why ban instead of police

Strong already treats effects as the main risk. Its "Effects, state, and
dependencies" table has 14 diagnostics. `strong-effects.js` alone is 1,680
lines of lifecycle proofs, inside about 13,000 lines of Strong analysis. The
proofs reach as far as whether a `catch` clause counts as synchronous after an
`await` (`docs/differences-from-react.md`, "Optional Strong mode").

That is a deny-list over a general primitive, and it has the usual problems:

- **The proofs are bounded, so laundering is easy.** An imported helper is opaque
  to the resource-leak proof. `packages/tanstack-router/src/compiled/Matches.tsrx:43`
  is a Strong file that drops the disposer `setupScrollRestoration` returns.
  `website/src/components/HeroDemo.tsrx:26` calls `props.onLog`, which sets the
  parent's state synchronously during effect setup: a cross-component effect
  chain that no check catches.
- **Agents find the holes.** The Strong repair evals record the workarounds
  agents reach for (`packages/octane-evals/.../strong-repair-negatives.json`).
  Nine effect-based workarounds still compile and keep the bug: for example
  `strong-measured-width/{animation-frame-once,delayed-timer}`,
  `strong-managed-text/{tag-query-write,text-node-write}` and
  `strong-lazy-ref/effect-init`. In one of the nine,
  `strong-viewport-width/optional-window`, the bug sits in a lazy initializer
  beside the effect. A ban rejects all nine.
- **One effect does several jobs.** About twenty application sites combine
  unrelated purposes in one body. For example `examples/cartlane/src/App.tsrx:823`
  does storage hydration, session-key generation, a hydrated flag, and three
  listeners. `website/src/pages/home/sections/SpinScene.three.tsrx:81` combines
  pointer listeners, style writes, `matchMedia`, and an IntersectionObserver.
  The diagnostics judge the body as a whole. A primitive per external system
  splits it by construction.
- **Timing is a guess.** Authors pick `useEffect` or `useLayoutEffect` per call
  site. The binding census shows layout timing chosen mostly for *ordering*
  (registration, prop-to-store sync, latest refs), not to beat paint. It also
  finds effects on the wrong timing, such as mantine's
  `use-viewport-size.ts:20`, which flashes a wrong first frame.

The earlier strict-state plan (§6.5) kept `useEffect` on the grounds that "an
agent typing `useEffect` into a framework without it gets a less instructive
error than a targeted rule violation with a fix-it." This proposal keeps that
requirement: the ban's diagnostic *is* the targeted rule (§6.1). The compiler
already classifies effect bodies by resource kind. It would use that
classification to name the replacement and, for mechanical shapes, to apply it.

## 2. What effects are used for

### Application-level code

The census covers 159 call sites in `website/src`, `examples`,
`playground/octane`, and the routers, Start, three, and devtools packages:
111 `useEffect`, 45 `useLayoutEffect`, and 3 `useInsertionEffect`. Of these, 53
compile as Strong today. Tests, fixtures, vendored upstream copies, and Octane's
own runtime internals are excluded.

| Purpose | Sites | Strong today | Replacement in this proposal |
| --- | --- | --- | --- |
| Platform event listener | 27 | 4 | `useEventListener` |
| Store or emitter subscription | 17 | 8 | `useSubscribe`, `useSyncExternalStore`, a Signal's `watched` |
| Data fetching | 15 | 6 | `use()`, `query$`, Data (all shipped). Fire-and-forget preloads use an attachment |
| Third-party instance lifecycle | 13 | 11 | `defineAttachment` / `defineResource` |
| Write to an external system (title, head, storage, URL, telemetry) | 13 | 5 | `<title>`/`<meta>` hoisting (shipped), `useStoredState`, `<Html>`/`<Body>`, a resource |
| Registration with a parent or registry | 9 | 2 | `useRegistration` |
| Derived-state sync | 8 | 0 | Derive in render, `useLinkedState` (shipped) |
| Imperative DOM action (focus, scroll, `showModal`) | 8 | 1 | `afterCommit`, `autoFocus`, built-in attachments |
| Client-only or hydration flag | 8 | 1 | `useHydrated` |
| Notify parent / call a prop callback | 7 | 2 | Call it in the handler. Boundary `resetKeys`. Root `onHydrated` |
| Imperative command on mount or on change (navigate, submit) | 7 | 0 | The handler or loader that caused it. Router redirect |
| Unmount-only cleanup of something an event created | 6 | 2 | Arm-scoped `useTimeout`, `useAbortSignal` |
| Observers | 4 | 3 | `useResizeObserver`, `useIntersectionObserver`, `useElementSize` |
| Latest-value ref sync | 4 | 3 | Primitive handlers are always latest |
| Commit acknowledgement (router, renderer) | 4 | 2 | `afterCommit` from the cause, or a resource |
| Timers and frames | 3 | 0 | `useInterval`, `useTimeout`, `useAnimationFrame` |
| Mutation outside the own template (body class, scroll lock) | 3 | 2 | `<Body>`, `useScrollLock` |
| Measurement into state | 2 | 1 | `useLayoutSnapshot` (shipped), with `observe` |
| Animation orchestration | 1 | 0 | A resource |

There is no derived-state sync in Strong code, and every Strong fetch effect
already cancels. The current diagnostics work: what remains in Strong code is
genuine external synchronization. The question is only which shape it takes.

The evals hold 40 more sites. A ban breaks one passing reference
(`octane.strong-user-fetch`, which keeps an effect with an ignore flag) and six
passing alternatives that use effects where the reference uses
`useSyncExternalStore` or `useLayoutSnapshot`. Those must be rewritten as part
of the rollout.

### Binding packages

The raw count across `packages/` (5,204) is inflated by `upstream/` provenance
copies. Without them, the bindings have about 1,528 sites, plus about 310 calls
through wrappers such as base-ui's `useIsoLayoutEffect` (170) and floating-ui's
`useModernLayoutEffect` (40). The census fully classified 576 sites in radix,
base-ui, aria, mantine-hooks, floating-ui, hook-form, dnd-kit-core, motion, sonner,
cmdk, vaul, tanstack-query and use-sync-external-store. It skimmed 436 more in drei,
legendapp-list, lexical, recharts, xyflow, monaco-editor and react-map-gl.

Across those roughly 1,010 sites: instance lifecycle is about 15%, listeners 13%,
registration 10%, prop-to-store sync 9%, subscriptions 9%, timers 7%, external
writes 5%, measurement 5%, outside mutation 4%, latest refs 4%, presence or
animation 4%, notify parent 3.5%, focus management 3.4%, and the rest are under
3% each. At least 63 of the 576 fully classified sites (11%) exist only to return
a cleanup.

Libraries rebuild the same abstractions on effects, several times over:

| Abstraction | Reimplemented in | What it wants |
| --- | --- | --- |
| Controllable state (`useControllableState` and kin) | radix, base-ui-utils, mantine, aria, day-picker | `onChange` called from the setter, at event time |
| Latest callback (`useCallbackRef`, `useStableCallback`, `useLatest`…) | about 16 packages | One built-in latest-callback primitive |
| Isomorphic layout effect | about 24 packages | Nothing: Octane's server runtime already makes layout effects no-ops |
| Event listener (`useWindowEvent`, `useGlobalListeners`…) | mantine, aria, base-ui-utils | `useEventListener` |
| Size and resize observers | radix (3 copies), mantine, aria, dnd-kit, xyflow… | `useLayoutSnapshot({ observe })`, observer hooks |
| Dismiss layers (escape, outside click) | radix, floating-ui, base-ui, aria, mantine | A framework layer stack that knows portals |
| Presence and exit animation | radix, floating-ui, base-ui, aria, motion | `usePresence(open)` |
| Focus scope, trap, restore | radix, aria, floating-ui, base-ui, mantine, dnd-kit | `useFocusScope` over a framework scope tree |
| Scroll lock | radix, base-ui-utils, aria, vaul, floating-ui | A reference-counted `useScrollLock` |
| Isolating everything outside a modal | radix, aria, floating-ui, base-ui | Folded into the focus scope's `modal` |
| Anchored positioning | radix, floating-ui, base-ui, aria | `useAnchoredPosition` |
| Child registration and collections | radix, base-ui, floating-ui, cmdk, recharts, hook-form, xyflow, drei | `useRegistration` with tree order and child-first commit |
| Timers | mantine (8 hooks), base-ui-utils, dnd-kit, legendapp | Owned timers that are cancelled on unmount |

Bindings can stay compatibility modules. This table matters for two reasons.
First, a Strong application that uses these libraries must never need a raw
effect of its own. Second, the abstractions are where most library effects live,
so a library that adopts the primitives loses most of its effects at once.

## 3. Principles

1. **Name the external system, not the timing.** Each primitive's insertion,
   layout or passive timing, and its read or write phase, belong to the
   primitive. Application authors never choose them. A definition (§4.5) chooses
   its timing once, where it describes the system.
2. **Lifetimes are structural.** A primitive lives exactly as long as its call
   site renders: the component, an `@if` arm, an `@for` row, a nested `@{ … }`
   block. Octane's slot-keyed hooks already allow a hook behind a condition, and
   `finishEffectRender` tears down a call site a render skipped. A listener
   declared inside `@if (open)` exists exactly while `open` holds. No `enabled`
   flag is needed.
3. **Release is not optional.** Each primitive acquires and releases its own
   resource. A definition must provide `destroy`, and the compiler pairs what
   `create` acquires with what `destroy` releases.
4. **Callbacks are events.** A handler passed to a primitive always sees the
   latest render's values, so there are no dependencies on it and no need for
   `useEffectEvent`. It runs outside render and outside commit, so it may update
   state as an event handler does. An emission during acquisition is delivered
   after the commit, never inside it. An emission after release is dropped, so
   late results cannot land.
5. **Commit-time authored code cannot see component state.** Code that Octane
   runs during a commit lives in module-scope definitions. It reaches the
   component only by calling the function props it was given, and those calls
   are events (principle 4). The compiler can then enforce the absence of
   synchronous state updates and effect chains through scope alone, instead of
   by proof.
6. **The escape hatch is a file, not a comment.** Arbitrary imperative glue lives
   in a `*.external.ts` definition module, or in a compatibility module or
   package. Both appear in review and in `octane analyze`. Agents copy
   suppression comments, so there are none (strict-state plan, settled).

## 4. The primitives

Most hooks below are new. Each is built on the existing internal
`enqueueEffect` with a fixed phase, so the effect machinery stays, as it must
for `useSyncExternalStore`, `useImperativeHandle`, and `useLayoutSnapshot`.
Strong's import ban then forbids only the general public hooks.

### 4.1 Listen: external events into the component

```ts
useEventListener(target, type, handler, options?)
useSubscribe(subscribe, handler)
useInterval(handler, ms)
useTimeout(handler, ms)
useAnimationFrame(handler)
useResizeObserver(target, handler, options?)
useIntersectionObserver(target, handler, options?)
useMutationObserver(target, handler, options)
useAbortSignal(): AbortSignal
```

- **Targets.** `useEventListener` targets `window`, `document`, a
  `MediaQueryList`, `visualViewport`, any `EventTarget`, or a ref to one. Event
  types and handler parameters come from the target's event map. A ref to an
  element the same template renders reports `OCTANE_STRONG_OWN_ELEMENT_LISTENER`:
  use the native `onX` prop there.
- **Subscribe functions.** `useSubscribe` takes any `(listener) => unsubscribe`
  function, such as `router.block`, `router.afterNavigate`, `store.subscribe` or
  lexical's `editor.registerUpdateListener`. An inline `subscribe` must forward:
  a single call that passes the listener and returns its result, as in
  `(notify) => chat.subscribe(roomId, notify)`. Its inferred inputs (`roomId`)
  resubscribe when they change. `useSyncExternalStore`'s inline `subscribe` in
  Strong gets the same shape rule (`OCTANE_STRONG_SUBSCRIBE_SHAPE`).
- **Return values.** A handler that the source calls synchronously from an event
  returns its value to the source. Router blockers and lexical command handlers
  need this. If a handler is called while Octane is rendering or committing, it
  is deferred instead, and in development that call warns.
- **Timers.** `ms` is an input: changing it re-arms the timer. To pause a timer,
  put it in an arm.
- **Shared observers.** The observer hooks share one observer per distinct
  options value across the document. `createResizeObserver` already exists for
  this.
- **`useAbortSignal`.** It returns a signal that aborts when its call site
  retires. Event handlers pass it to `fetch`, to listeners and to timers they
  start. That covers the unmount-only cleanups: 6 application sites, and at least
  63 binding sites.

Lifetimes come from placement. In this example the listener exists only while
the menu is open:

```tsrx
"use strong";
import { useEventListener, useState } from 'octane';

export function Menu(props: { items: string[] }) @{
	const [open, setOpen] = useState(false);
	<div>
		<button onClick={() => setOpen(!open)}>{'Menu'}</button>
		@if (open) {
			useEventListener(document, 'keydown', (event) => {
				if (event.key === 'Escape') setOpen(false);
			});
			<ul role="menu">
				@for (const item of props.items; key item) {
					<li role="menuitem">{item as string}</li>
				}
			</ul>
		}
	</div>
}
```

A timer declared in the arm it belongs to replaces an effect whose only job was
cleanup (`website/src/hooks/use-copy.ts:15` today):

```tsrx
@if (copied) {
	useTimeout(() => setCopied(false), 1500);
	<span>{'Copied'}</span>
} @else {
	<span>{'Copy'}</span>
}
```

### 4.2 Read: external values into render

Shipped already: `useSyncExternalStore`, Signals with `{ watched }` (start at
the first committed observer, never for a discarded render, stop at the last),
`useLayoutSnapshot`, and Data's `useRead`/`useFeed`. New:

```ts
useLayoutSnapshot(measure, { initial, equal, observe })  // new option: observe
useElementSize(ref, { box, initial })
useMediaQuery(query, serverValue)
useOnline(serverValue)
useDocumentVisible(serverValue)
useHydrated()
useStoredState(key, initial, { storage, parse, serialize })
```

- **`observe`.** The option takes a ref or a list of refs, and re-measures when
  a shared ResizeObserver reports a change to one of them. Today a snapshot
  re-measures only when its component renders, so libraries keep a second
  effect with an observer. Radix has three copies of `use-size`.
- **Browser hooks.** Each has a server value, so hydration matches the server.
  The hydration render reads the server value, and the live value arrives after
  commit, as with `getServerSnapshot`. They replace effect-based browser state
  such as mantine's `use-media-query.ts:23`.
- **`useHydrated`.** The strict-state plan proposed it (§6.3). It returns
  `false` on the server and for the hydration pass, then `true`. It replaces the
  `mounted` flag, which is 8 application sites.
- **`useStoredState`.** It reads storage as an external store, using the
  `storage` event for other tabs and `initial` on the server. Its setter writes
  storage when it is called, in the event. It replaces persistence effects.

### 4.3 Write: declaring the document

`<title>`, `<meta>`, and `<link>` already hoist to the head (`runtime/head.ts`),
render on the server, and adopt from SSR markup. Strong makes them the only way
to set the document title. The `document.title` writes in
`website/src/hooks/use-title.ts:16` and in the router's `committed()` become a
`<title>`.

New: `<Html>` and `<Body>`. They are declarative portals to the document's own
elements:

```tsrx
@if (dialogOpen) {
	<Body class="modal-open" style={{ '--scrollbar-gap': gap + 'px' }} />
}
<Html lang={locale} data-theme={theme} />
```

- **Composition.** Classes from every mounted instance are combined. Other
  attributes and style properties stack: the most recently mounted value wins,
  and unmounting restores the previous one.
- **Server.** They render into the server's `<html>` and `<body>`, which no
  effect can do.
- **Scroll lock.** `useScrollLock()` is a reference-counted lock built on
  `<Body>`. It compensates for the scrollbar gap. Five libraries implement it
  today.

### 4.4 Attach: behavior scoped to one element

Callback refs already return cleanups (`runtime/refs.ts`). In Strong, a callback
ref is an **attachment**: its lifetime is the element's, and it may only do
element-scoped work. The existing checks already apply to it: no synchronous
state update (`OCTANE_STRONG_REF_STATE_UPDATE`), resource release, and managed-DOM
writes. New:

- `OCTANE_STRONG_DETACHED_ATTACHMENT` reports a callback ref that never uses its
  element. Such a ref is an effect in disguise.
- Strong caches an inline callback ref on its inferred inputs. Today a changed
  ref identity detaches and re-attaches (`replaceRef`), so an inline arrow
  re-attaches on every render.

Built-in attachments cover the element actions that application code uses
effects for:

```tsrx
<input ref={[input, focusWhen(editing)]} />
<li ref={scrollIntoViewWhen(selected, { block: 'nearest' })} />
<dialog ref={modalWhen(open)} onClose={() => setOpen(false)} />
```

### 4.5 Definitions: the sanctioned imperative zone

Some sites need imperative glue that no built-in names: a map, an editor, a
chart, a WebGL root, a sandbox, a router's scroll restoration. A **definition**
describes that glue once, at module scope:

```ts
// chart.external.ts
import { defineAttachment } from 'octane/external';
import { Chart } from 'some-chart-library';

export const lineChart = defineAttachment({
	create(canvas: HTMLCanvasElement, props: { points: Point[]; onSelect(point: Point): void }) {
		const chart = new Chart(canvas, { data: props.points });
		chart.on('select', (point) => props.onSelect(point));
		return chart;
	},
	update(chart, props, previous) {
		if (props.points !== previous.points) chart.setData(props.points);
	},
	destroy(chart) {
		chart.destroy();
	},
});
```

```tsrx
"use strong";
import { useState } from 'octane';
import { lineChart } from './chart.external';

export function Sales(props: { points: Point[] }) @{
	const [selected, setSelected] = useState<Point | null>(null);
	<canvas ref={lineChart({ points: props.points, onSelect: setSelected })} />
}
```

`defineResource` is the same idea without an element. It suits connections,
sandboxes and controllers:

```ts
export const chatRoom = defineResource({
	timing: 'passive',
	create(props: { roomId: string; onMessage(message: Message): void }, { signal }) {
		const socket = connect(props.roomId, { signal });
		socket.on('message', props.onMessage);
		return socket;
	},
	destroy(socket) {
		socket.close();
	},
});

// In a Strong component:
const room = useResource(chatRoom, { roomId, onMessage: (m) => setLog((log) => [...log, m]) });
// In a handler: room.current?.send(text)
```

The contract:

- **Placement.** A definition is an exported module-level `const` initialized
  by a direct `defineAttachment`/`defineResource` call, in a `*.external.ts` or
  `*.external.js` module. This mirrors the `octane/data` contract rules
  (`OCTANE_DATA_CONTRACT_DECLARATION` and `_MODULE`), and lets a CODEOWNERS entry
  route every new imperative zone to a human. The build lists them all:
  `octane analyze --externals`.
- **Props.** Props are explicit. Function props reach the definition as stable
  wrappers that call the latest function as an event, and that do nothing after
  `destroy`. Data props are compared shallowly. With no `update`, a change
  destroys and recreates. Function props never cause recreation.
- **Timing.** The definition chooses its timing: `'mutation'` (before any
  layout work, for library plumbing such as a router), `'layout'` (the default
  for attachments) or `'passive'`. It also chooses how it behaves when hidden:
  `hidden: 'keep' | 'release'`. three's `Canvas.tsrx:215` uses an insertion
  effect today only to get a cleanup that runs on deletion but not when Activity
  hides the subtree. That becomes `hidden: 'keep'`.
- **Handles.** `useResource` returns a handle. Like a ref, it can be read in
  events and definitions but not in render (`OCTANE_STRONG_RENDER_REF_READ`
  applies). An asynchronous `create` receives a `signal` that aborts on destroy.
- **Proofs.** The existing resource-leak proof is retargeted: whatever `create`
  acquires, `destroy` must release. `OCTANE_STRONG_FORCED_LAYOUT` applies inside
  definitions.

This is still general code. The difference from an effect is what that code
cannot reach. It cannot see component state, so it cannot cause a synchronous
cascade or an effect chain. Its inputs are explicit, so there are no stale
closures or dependency guesses. Its release is structural. And it is enumerable:
a reviewer can list every place an application touches the outside world.

### 4.6 After commit: actions caused by events

```ts
afterCommit(fn): void
```

`afterCommit` can be called from an event handler, an Action, a transition, a
primitive's handler, or a definition. It runs `fn` once, at layout time, after
the commit that applies every update scheduled earlier in the same turn. If that
work never commits, because its owner unmounts or a later update supersedes it
before commit, `fn` is dropped. Calling it during render reports
`OCTANE_STRONG_AFTER_COMMIT_PHASE`, and the runtime throws.

This is Angular's `afterNextRender`, anchored to its cause. It covers focus or
scroll after a change the user made, and scroll anchoring after a prepend: a
handler measures, sets state, and adjusts `scrollTop` in `afterCommit`. That
replaces `examples/relay/src/App.tsrx:481`, which is the `getSnapshotBeforeUpdate`
pattern. It also lets a router acknowledge a committed navigation from the
navigation itself, so no `<Committed>` component is needed
(`packages/octane/src/router/components.tsrx:84`).

```tsrx
function remove(id: string) {
	const index = rows.findIndex((row) => row.id === id);
	setRows(rows.filter((row) => row.id !== id));
	afterCommit(() => list.current?.querySelectorAll('button')[index]?.focus());
}
```

### 4.7 Interaction primitives for libraries (later phase)

The second table in §2 lists the abstractions libraries reimplement:

- dismiss layers;
- focus scopes and modal isolation;
- presence;
- anchored positioning;
- registration;
- controllable state;
- native form value bubbling.

Octane knows the component tree, portals included, and the commit order. That
lets it implement these once with guarantees that libraries cannot get from
effects:

- a layer stack ordered by the tree, not by mount order (`radix/src/DismissableLayer.ts:255`);
- registration that commits children before the parent reads them;
- focus restored before the DOM detaches.

Two of these matter before the ban, because the routers need them. These are
`useRegistration(registry, value)` and controllable state whose setter calls
`onChange` at event time. The rest can ship as a first-party package built on
§4.5, adopted binding by binding. It is not required for the ban.

### 4.8 What stays

- `useImperativeHandle` stays. It is element-adjacent, declarative, and needs no
  setup body.
- `useLayoutSnapshot`, `useLinkedState`, `useLazyRef`, and `useInitialValue` stay
  as they are.
- `useEffectEvent` leaves Strong. Its only purpose is to feed effects, and
  primitive handlers are already latest. Libraries that use it as a "latest
  callback" keep it in compatibility mode.

### 4.9 Timing and lifecycle

| Primitive | Connects | Activity hidden | Suspense re-hidden | Server |
| --- | --- | --- | --- | --- |
| `useEventListener`, `useSubscribe`, observers | At commit (layout), so no event between commit and paint is missed | Released | Released | No-op |
| Timers, `useAnimationFrame` | At commit | Released (paused) | Released | No-op |
| `useLayoutSnapshot`, `useElementSize` | Layout read pass, batched | Frozen | Frozen | `initial` |
| Browser value hooks, `useHydrated`, `useStoredState` | Snapshot | Kept | Kept | Server value |
| `<Html>`, `<Body>`, `useScrollLock` | Mutation phase | Released | Released | Rendered into the document |
| Attachments | With the ref | `keep` by default | `keep` | No-op |
| Resources | The definition's timing | The definition's `hidden` | The definition's `hidden` | No-op |
| `afterCommit` | After its cause commits | n/a | n/a | Throws |

Octane owns every layout-timed primitive, so it can order the commit's tail:
attachments and `<Body>` writes first, then batched snapshot reads, then
`afterCommit`. `useLayoutSnapshot` already batches its reads this way. Raw
`useLayoutEffect` cannot be ordered like this, because each body mixes reads and
writes in whatever order its author wrote them.

## 5. The hard cases

These are the sites the censuses found hardest to express without a general
effect. Each one needs a definition or a library primitive. None needs a raw
effect.

- **Website playground.** `website/src/pages/playground/Playground.tsrx:272` is
  one effect of 1,140 lines. It imports CodeMirror, Shiki and the compiler, builds
  editors and a sandbox, and installs controller methods on a ref. It becomes a
  `playground.external.ts` resource whose function props replace the `setState`
  calls. The code stays imperative, but it is in one reviewable module with
  explicit inputs.
- **Website table of contents.** `website/src/components/OnThisPage.tsrx`:
  - The indicator at `:203` becomes `useLayoutSnapshot(measure, { observe: [track, link] })`.
    Its result renders as `--indicator-y`/`--indicator-h` custom properties.
  - The first-placement transition suppression becomes a `data-placed`
    attribute rendered from state, or `@starting-style`.
  - The scroll spy at `:134` becomes two `useEventListener` calls plus
    `useAnimationFrame` inside an arm.
  - The click lock becomes an arm-scoped `useTimeout`.
- **Router.**
  - `Committed` becomes `afterCommit` inside `navigate`.
  - `ScrollRestoration` and `useScrollRestoration` become a resource (router
    events, `pagehide`, session storage).
  - `useBlocker` becomes `useSubscribe((check) => router.block(check), handler)`.
  - `Link`'s viewport preload becomes an attachment that wraps
    `preloadWhenVisible`. Render-mode preload becomes a resource with nothing to
    release.
- **three `Canvas`.** The size feeds become `useElementSize`. The async
  `root.configure` per prop change becomes a resource with `update` and a
  `signal`. Deletion-only cleanup becomes `hidden: 'keep'`.
- **tanstack-router `Transitioner`.** An insertion effect patches
  `router.startTransition` before descendant layout effects can navigate. Those
  descendants can be compatibility components, so the ordering still matters. It
  becomes a resource with `timing: 'mutation'`. Its history subscription becomes
  `useSubscribe`, and its per-commit promise resolution becomes `afterCommit`
  called from the navigation. This site is the strongest reason for definitions
  to keep a timing choice.
- **remix-router `routes-collector`.** It registers child-first on every render.
  That is `useRegistration`, which guarantees the order.
- **Presence and focus scopes** (radix `Presence.ts:62`, aria `FocusScope.ts`).
  These are the strongest case for §4.7. Until then they stay in compatibility
  libraries, and Strong applications use them through those libraries' public
  components.
- **Virtualizers and `useValueEffect`** (legendapp-list, aria). These are
  measure → compute → re-render loops. They stay in compatibility libraries. A
  future primitive that waits for the next commit is listed as an open question.

## 6. Enforcement

### 6.1 The ban diagnostic is a router

`OCTANE_STRONG_GENERAL_EFFECT` is an error for `useEffect`, `useLayoutEffect`,
`useInsertionEffect`, and `useEffectEvent` in a Strong module. Like
`OCTANE_STRONG_COMPAT_IMPORT` (`strong-template-policy.js`), it covers imports,
namespace access, and destructuring. The message does not say "effects are
banned". It classifies the body, using the resource taxonomy in
`strong-effects.js` and the measurement detection in `strong-fixes.js`:

```
OCTANE_STRONG_GENERAL_EFFECT: Strong modules do not use useEffect.
This effect adds a 'keydown' listener to document and removes it in cleanup.
Replace it with useEventListener(document, 'keydown', handler).
A fix is available: octane analyze --fix
```

| Body shape | Suggested replacement | Automatic fix |
| --- | --- | --- |
| A platform listener with matching removal | `useEventListener` | Yes |
| An interval or self-rescheduling timeout with clear | `useInterval` / `useTimeout` | Yes |
| An observer that sets state from size | `useElementSize` / `useLayoutSnapshot({ observe })` | Yes |
| `document.title = x` | `<title>{x}</title>` | Yes |
| A class or attribute on `document.body`/`documentElement` | `<Body>` / `<Html>` | Yes |
| Measurement copied into state | `useLayoutSnapshot` | Yes (`layoutSnapshotEdits` exists) |
| A `set*` derived from props or state | Derive in render / `useLinkedState` | Describe only |
| A fetch whose result reaches state | `use()`, `query$`, Data | Describe only |
| `setMounted(true)` | `useHydrated()` | Yes |
| `focus()` / `scrollIntoView()` gated on a value | `focusWhen` / `scrollIntoViewWhen`, or `afterCommit` in the handler that changed it | Describe only |
| A subscribe call returning its disposer | `useSubscribe` | Yes |
| A prop callback such as `onChange(value)` | Call it in the handler that changed the value | Describe only |
| Anything else | A definition in a `*.external.ts` module | Describe only |

The `octane_strong_explain` MCP tool and `llms.txt` gain the same decision table.

### 6.2 Types

Volar already rewrites a Strong module's `octane` imports to the type-only
`octane/strong` entry (`compiler/volar.js`). That entry can shadow the banned
hooks with uncallable declarations whose documentation names the replacement.
Editors then strike them through and explain them before the build runs.

### 6.3 Laundering routes to close

| Route | Status today | Proposal |
| --- | --- | --- |
| `octane/internal/client`, `export { useEffect } from 'octane'`, dynamic `import()` | Not covered by the import ban | Cover them |
| Inline `useSyncExternalStore` / `useSubscribe` subscribe with a body | Allowed | `OCTANE_STRONG_SUBSCRIBE_SHAPE`: forward only |
| A callback ref that ignores its element | Allowed | `OCTANE_STRONG_DETACHED_ATTACHMENT` |
| `readLayout`/`writeLayout` in render | Not classified as scheduling | Add them to `OCTANE_STRONG_RENDER_SIDE_EFFECT`, and allow them only in event handlers and definitions |
| An imported custom hook from a compatibility module | Opaque | Already governed by the coverage baseline and `strongDependencies` |
| A side effect hidden behind an unknown call in render | Assumed pure | Unchanged: Strong is an author assertion. The evals measure it |
| `afterCommit` called from render or commit code | n/a | Compile error and runtime throw |

### 6.4 What gets simpler

Strong diagnostics apply only to Strong modules, so a ban leaves most effect
proofs with nothing to check:

- **Retire:** `OCTANE_STRONG_EFFECT_STATE_UPDATE`, `_EFFECT_DATA_FETCH`,
  `_EFFECT_HIDDEN_DEPENDENCY`, `_EFFECT_CHAIN`, `_EFFECT_EVENT_DEPENDENCY`, and
  `_RENDER_EFFECT_EVENT_CALL`. Definitions cannot see component state, and their
  function props are fenced.
- **Narrow:** `_EXPLICIT_DEPENDENCIES` and `_UNTRACKED_EFFECT` apply only to
  `useImperativeHandle`.
- **Retarget:** `_EFFECT_RESOURCE_LEAK` checks definitions, where `create`
  acquires and `destroy` releases.

Most of `strong-effects.js`'s async cancellation proofs, including the
`catch`/`finally` rules, can be deleted. That is the long-term payoff: an
allow-list needs far less analysis than a deny-list.

## 7. Libraries and Strong dependencies

- **Who must migrate.** Packages that declare Strong modules must migrate
  before the error flips: octane/router, tanstack-router (its listed files),
  tanstack-start (`src/compiled`), three, devtools and tanstack-devtools. The
  website requires Strong dependencies with `allow: []`, so the website build is
  the acceptance test. It must have zero raw effects.
- **Compatibility packages.** They are unaffected. An application that requires
  Strong dependencies already has to name them in `allow`.
- **Warning first.** The `strong-dependencies-plan.md` open question applies: a
  new rule fails published Strong packages. So the ban starts as a warning in
  dependency modules until those packages raise their `octane` peer floor.
- **Cleanup that needs no primitive.** The isomorphic-layout-effect shims, about
  24 packages, can be deleted now, because Octane's server runtime already makes
  layout effects no-ops.

## 8. Rollout

Every enforcement change is evals-gated, as the strict-state plan settled.

1. **Measure.**
   - Add eval tasks for each primitive family: listener, subscription, timer,
     observer, stored state, `<Body>`/title, attachment, resource, and
     `afterCommit` focus.
   - Record new negatives for the routes in §6.3.
   - Run three arms: (a) today, with effects plus diagnostics; (b) primitives
     available with effects allowed; (c) primitives plus the ban.
   - Measure first-pass correctness, one-iteration recovery, and evasion rate.
2. **Ship the built-ins.** The primitives in §4.1–§4.4 and §4.6 ship as additive
   exports that work in compatibility modules too. Each sits in its own module
   off the engine's evaluation chain, so applications that do not use them pay
   nothing.
3. **Ship definitions.** `defineAttachment` and `defineResource` from
   `octane/external`, together with the `*.external.ts` check and
   `octane analyze --externals`.
4. **Migrate Strong code.** This covers:
   - octane/router (5 sites), the website (23 sites);
   - the Strong-declared packages;
   - the eval references and alternatives;
   - the Strong guide's recipes and `best-practices.md`;
   - the `data.md` example;
   - the recipe text in `strong-diagnostics.js`.
   The homepage hero sample exists to show a `useEffect` behind a condition. It
   should show a `useEventListener` or `useInterval` behind one instead: the same
   Octane property, without the escape hatch.
5. **Warn.** `OCTANE_STRONG_GENERAL_EFFECT` ships as a warning with fixes, and the
   rules ship to the MCP server.
6. **Flip to an error.** Do this after arm (c) beats arm (a) on correctness
   without a higher evasion rate. Then retire the diagnostics in §6.4.

## 9. Open questions

1. **Placement of definitions.** Should definitions be allowed only in
   `*.external.ts` modules, or anywhere at module scope? Dedicated files give
   review routing and a manifest. Module scope is lighter for libraries.
2. **`afterCommit` under transitions.** When a later urgent update commits first,
   does `fn` wait for its own lanes (proposed), or run at the next commit?
3. **Template forms.** Should `<Window onResize>` and `<Document onKeyDown>`
   exist as template forms of `useEventListener`? They fit `.tsrx` well. The hook
   is still needed in `.ts` custom hooks.
4. **Where the exports live.** The public API directive is React parity, but
   Strong already added `useLinkedState` and its siblings to `octane`. Built-ins
   could go in `octane` or in an `octane/strong` runtime entry. Definitions go in
   `octane/external`.
5. **Waiting for the next commit.** Do measure → compute → re-render loops
   (virtualizers, aria's `useValueEffect`) need a "wait for the next commit"
   primitive, or do they stay in compatibility libraries?
6. **Names.** `useSubscribe` or `useListen`; `afterCommit` or `onNextCommit`;
   `focusWhen` or `autoFocus={value}`.

## Prior art

- **Elm** has no effects in views. Subscriptions are a function of the model,
  which the runtime diffs. Commands come from `update`. Conditional hooks in
  `@if` arms give Octane the same shape: a subscription exists while a branch
  renders.
- **Svelte 5**
  - `{@attach}` attachments are element-scoped and re-run when their inputs
    change.
  - `createSubscriber` and `svelte/reactivity/window` provide browser state as
    sources.
  - `<svelte:window>`, `<svelte:document>`, `<svelte:body>`, and `<svelte:head>`
    are template targets.
  - Its documentation treats `$effect` as an escape hatch.
- **Angular**
  - `afterNextRender` runs a callback once after the next render.
  - `afterRenderEffect` splits work into `earlyRead`, `write`,
    `mixedReadWrite`, and `read` phases to avoid layout thrashing.
  - `linkedSignal` (compare `useLinkedState`) and `resource()`.
  - Guidance against using effects to propagate state.
- **Solid and Vue** converged on libraries of scoped primitives:
  `@solid-primitives`, VueUse, and Mantine's hooks. They cover almost exactly
  the families in §4.1–§4.3. That convergence is evidence that the set is small
  and stable.
- **React**: "You Might Not Need an Effect", React Compiler's
  `set-state-in-effect` lint, ref cleanup functions, `useEffectEvent`, and
  document metadata hoisting.
