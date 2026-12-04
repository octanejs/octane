# Skill: Octane's intentional divergences from React

Use this when behavior differs from React and you need to decide whether it is a
bug or by design. Do not "fix" these toward React.

## No rules of hooks — except plain JS loops

Hooks are tracked by compiler-assigned call-site slot, not call order. A hook may
sit behind a condition or after an early return; code that relies on hook-order
errors firing does not apply. The one restriction: a slot-keyed hook inside a
plain JS loop is a **compile error** (every iteration would share the one
call-site slot). Loop with the keyed `@for` template directive or extract a
child component instead. `use()` and `useContext` are exempt (call-order /
context-identity keyed, not slot-keyed).

## Dependency arrays are compiler-inferred when omitted

Omitting the array on `useEffect`, `useLayoutEffect`, `useInsertionEffect`,
`useMemo`, `useCallback`, or `useImperativeHandle` does not mean "every render"
— the compiler derives dependencies from lexical captures, omitting stable hook
results (state setters/dispatchers, refs, state getters, `useEffectEvent`
results). Locally declared custom hooks in full-compiled `.tsrx`/`.tsx` modules
also qualify when they transparently forward a callback and final dependency
parameter to one of those hooks; plain `.ts`/`.js`, imported/method, or
transforming wrappers require an explicit list. Explicit arrays keep React's
exact behavior and are never rewritten; `null` explicitly means run or
recompute after every render.

## State hooks expose a current-state getter

`useState` and `useReducer` have a stable third tuple member
(`[state, update, getState]`) that reads the latest scheduled hook-cell value.
Ordinary two-item destructures keep the allocation-free React shape.

## Strong mode reads render snapshots

Strong modules use inferred dependencies and automatic memoization: omit effect
dependency arguments. For effects, equivalent explicit arrays are hints;
conflicting arrays and `null` are errors. `useMemo` and `useCallback` allow
explicit dependency control; omitted dependencies are inferred and `null` runs
every render. Avoid chains of effects linked by
state. An effect may not update state synchronously, including through
`startTransition`, `queueMicrotask`, a settled promise, a zero-delay timer, or
an await of a non-promise (`OCTANE_STRONG_EFFECT_STATE_UPDATE`); an effect that
copies a DOM measurement into state becomes
`useLayoutSnapshot(() => measure(), { initial })`. A state update after an
`await` or promise callback needs cleanup that aborts the request's
`AbortController` or sets a flag the update checks
(`OCTANE_STRONG_EFFECT_DATA_FETCH`). Effect setup may not read a reassigned
module variable (`OCTANE_STRONG_EFFECT_HIDDEN_DEPENDENCY`); use state or
`useEffectEvent`. It may read and write a ref's `current` and call a state
getter; neither is a dependency.
Platform listeners, intervals, observers, connections, and geolocation watches
acquired in setup must be released by the cleanup
(`OCTANE_STRONG_EFFECT_RESOURCE_LEAK`). Use `useLinkedState` for prop-driven state;
use a lazy `useState` initializer or an explicit third `useReducer` initializer
for deliberate initial capture. Strong compiles `.tsrx`, `.ts`, and `.js` only
(a `.tsx` or `.jsx` module reports `OCTANE_STRONG_TSX_MODULE`); render lists
with keyed `@for` and stable item IDs, never position keys. DOM suppression props
and Octane compatibility imports (`unstable_batchedUpdates`, `StrictMode`) are
errors. `flushSync` is an error during render, in effect setup or cleanup, and in
callback refs (`OCTANE_STRONG_FLUSH_SYNC`); call it from an event handler. Native text `onChange` warnings become errors.
Strong DOM JSX requires `dangerouslySetInnerHTML={trustHTML(trustedString)}`;
`trustHTML` marks trust and does not sanitize. Strong `.tsrx` selects branded JSX
types automatically.

In a module with `"use strong"` or application-wide Strong enabled, reading a
`useRef` object's `current` while rendering is a compiler error
(`OCTANE_STRONG_RENDER_REF_READ`). Calling a known third-tuple state getter
while rendering is also an error (`OCTANE_STRONG_RENDER_STATE_GETTER_CALL`): it
can read scheduled state that differs from the render snapshot. Reading a
reassigned module-scope `let` or `var` during render is an error too
(`OCTANE_STRONG_RENDER_MODULE_STATE_READ`), since the variable can change
without a witnessed render input. Pass the ref directly to a `ref` prop and
render from the state tuple's first member. Create a value once with
`useLazyRef(() => create())` instead of React's `if (ref.current === null)`
initialization, and render from a DOM measurement with `useLayoutSnapshot`.
Move changing module values into state or context, or pass an immutable
snapshot as a prop. Read the ref or call
the getter in an event, effect cleanup, Effect Event, or deferred callback;
effect setup may read refs attached to elements.
Compatibility modules keep their existing behavior.

Reading unshadowed `window`, `document`, `localStorage`, `sessionStorage`,
`navigator`, `location`, or `matchMedia` while rendering reports
`OCTANE_STRONG_RENDER_AMBIENT_READ`. This includes `typeof` guards, constant
browser handle aliases, and `globalThis` property reads except known standard
language builtins. Computed `globalThis` properties whose names are unknown also
report the error. Local shadowing, scalar module snapshots, the `globalThis`
object itself, and standard language builtins such as `globalThis.JSON` remain valid.
The analysis does not generally prove aliases obtained through defaults,
returned values, containers, arbitrary deeper properties, or imports. Those
values still have to satisfy the render-snapshot contract.

Use `useSyncExternalStore` with a server snapshot for changing browser state;
browser reads inside its snapshot callbacks remain legal. Events, effects,
deferred callbacks, lazy `useState` or `useReducer` initializers, and
`useLazyRef` factories may also read browser state. Lazy initialization still
runs during server rendering: guard unavailable browser APIs there and ensure
server and client initial output agrees. A guard in an ordinary render
calculation still reads ambient state and is rejected.

Look up any `OCTANE_STRONG_*` code with the `octane_strong_explain` tool, and
follow the `migrate-to-strong` skill to move a module or app to Strong mode.

## Controlled inputs match React — on native events

Controlled `value`/`checked` follow React's semantics exactly: the prop drives
the DOM property and reasserts on every commit and after discrete events;
`defaultValue`/`defaultChecked` are the uncontrolled escape hatch. But there is
no synthetic event layer: `onInput` is the per-keystroke handler for text
controls, and native `change` fires on blur/commit. Do not add a synthetic
`onChange` normalization.

The compiler warning `OCTANE_NATIVE_TEXT_ONCHANGE` points out a statically known
text host with `onChange`/`onChangeCapture` but no usable input handler; development
runtime checking covers unresolved final props on uncontrolled text controls. This
is migration guidance only. Deliberate native text commit behavior uses the
non-serialized `suppressNativeChangeWarning` host hint. Selects, checkables, custom
elements, and component callbacks remain quiet.

## Native delegated events

`onClick`, `onInput`, `onSubmit` etc. are real DOM events via delegation, not a
synthetic layer. Timing, bubbling, and `event.target` semantics match the
platform, not React's wrapper.

## Parallel `use()` — no suspense waterfalls

The compiler unconditionally memoizes `use()`
argument creations per call site, starts provably-independent fetches together,
suspends once per stratum, and prefetches independent descendant fetch trees.
React runs the same code as a serial waterfall — do not "fix" fetch-start
timing, batch replay counts, or prefetch behavior toward React. True data
dependencies stay sequential; unwrap order, hydration-seed order, and rejection
routing match React.

## Keyed reconciler moves differ

Reconciliation is LIS-based (minimal DOM moves), not React's `lastPlacedIndex`.
The final DOM and survivor node identity are guaranteed identical to React; the
set of physically moved nodes is not. Tests asserting which nodes moved will
diverge; tests asserting final order and identity will pass.

## Synchronous first root mount and root API extensions

The first `root.render()` mounts synchronously, so render-then-unmount in one
outer batch can expose intermediate DOM that React's concurrent root elides.
`root.render(App, props)` is supported alongside `root.render(<App />)`. A root
whose managed DOM was externally removed unmounts safely instead of throwing
the browser's incidental `NotFoundError`.

## `lazy()` accepts bare components

React's `{ default }` module shape works, and Octane additionally accepts a
component directly from the loader. Suspense and ViewTransition are ordinary
components, so wrapping them in `lazy()` is valid; nested lazy wrappers are not.

## Scoped styles are sibling-scoped

A `<style>` block with raw CSS is TSRX template syntax, not a global stylesheet
as in React. It is a child of an element or a fragment and is scoped to its
siblings, not to the `@{ … }` body around it: it styles the items beside it and
everything below them — never the element that contains it —
selectors are rewritten with the hash of that children list and the hash is
stamped on those siblings and their descendants. To style an element, make the
block and the element fragment siblings (`<><style>…</style><div>…</div></>`);
a `@{ … }` or directive body holds one output node, so wrap the block and the
output in a fragment there too. Nested scopes stack their hashes outer to
inner; several blocks among the same children share one hash; `:global(…)` opts
out. `const theme = <style>…</style>` yields a class map (`$class` plus one key
per class) and `<style apply={theme} />` applies it to the items beside it,
with `apply={[a, b]}` composing. A theme must be declared before its applier.
The CSS of a control-flow branch is always emitted; only the stamping follows
the branch. A raw-CSS block is allowed only inside a `@{ … }` or
`@if`/`@for`/`@switch`/`@try` body; plain TSX keeps React's rule, where
`<style>{css}</style>` is an ordinary element passed through untouched. Only
`<style href precedence>` keeps React's Float semantics. Do not port this to
CSS Modules or a CSS-in-JS runtime.

## class / className composes clsx-style

Strings, numbers, arrays, objects, and nesting compose into a class string;
falsy parts drop out. React coerces an array to `"a,b"`; Octane yields `"a b"`.

## Not present at all

- Class components (rewrite as function components).
- Server Components / `'use client'` / `'use server'`.
- StrictMode double-invoke (renders and effects run once).
- `forwardRef` (refs are props, React 19 style).
- SuspenseList, Profiler, findDOMNode.

## Everything else matches

Observable hook, effect, Suspense, and transition semantics match React,
including effect ordering (child-first on mount, parent-first cleanup on
deletion), `Object.is` state bailouts, batching, and `useId` stability across
server render and hydration. `useDebugValue` exists as an accepted no-op.
