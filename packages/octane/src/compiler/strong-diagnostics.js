// The catalog of Strong diagnostics: what each code detects, what replaces the
// rejected pattern, and migration recipes for React idioms Strong rejects.
//
// It is data only and nothing in the compiler imports it. `pnpm sync`
// (scripts/generate-strong-diagnostics.mjs) renders it into the website's
// Strong mode page, docs/strong-compiler-checks.md, llms.txt, the MCP server,
// and the CLI's `octane explain`. tests/compiler/strong-diagnostics-catalog.test.ts
// keeps it exhaustive: every code the compiler or CLI can report has an entry,
// and every recipe's `before` reports its codes while its `after` compiles.
//
// The `data` section is the octane/data contract check. It is not part of
// Strong mode: it applies to `.tsx` too and is reported by
// compiler/data-contracts.js. It shares this catalog so its codes render into
// the same reference and `octane explain` without a second generator.
//
// Text is Markdown. Recipe sources are complete `.tsrx` modules without the
// `"use strong"` directive, which the test and the renderers add.

/** @typedef {'Security' | 'Bugs' | 'Performance' | 'Accessibility' | 'Maintainability'} StrongCategory */

/** @typedef {'effects' | 'state' | 'render' | 'templates' | 'dom' | 'coverage' | 'data'} StrongSectionId */

/**
 * @typedef {Object} StrongDiagnostic
 * @property {string} code
 * @property {StrongSectionId} section
 * @property {'error' | 'hint'} severity the strongest severity the code reports
 * @property {StrongCategory} category what the code protects, in React Doctor's five groups
 * @property {'advisory' | 'opt-in-only'} [doctor] whether `octane doctor` reports the code in modules
 *   that have not opted into Strong (`advisory`) or only in modules that have (`opt-in-only`).
 *   The `data` section is not Strong and has no class.
 * @property {string} detects
 * @property {string} replacement
 * @property {readonly string[]} [primitives] Octane APIs the replacement names
 */

/**
 * @typedef {Object} StrongRecipe
 * @property {string} id
 * @property {string} title
 * @property {string} react the rejected idiom, in one line
 * @property {string} strong its replacement, in one line
 * @property {readonly string[]} codes every error code `before` reports, and any hint it teaches
 * @property {string} before
 * @property {string} after
 * @property {string} note
 */

/** @type {readonly { id: StrongSectionId, title: string }[]} */
export const STRONG_DIAGNOSTIC_SECTIONS = [
	{ id: 'effects', title: 'Effects, state, and dependencies' },
	{ id: 'state', title: 'State values, updaters, and subscriptions' },
	{ id: 'render', title: 'Render snapshots and determinism' },
	{ id: 'templates', title: 'Lists, templates, and compatibility APIs' },
	{ id: 'dom', title: 'DOM ownership and trusted HTML' },
	{ id: 'coverage', title: 'Coverage' },
	{ id: 'data', title: 'Data contracts (the octane/data check, not Strong mode)' },
];

/** @type {readonly StrongDiagnostic[]} */
export const STRONG_DIAGNOSTICS = [
	{
		code: 'OCTANE_STRONG_EFFECT_STATE_UPDATE',
		section: 'effects',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			"Effect setup calls a state updater or a signal handle's `.set()` synchronously. This includes updaters and callbacks returned by same-module custom hooks, and callbacks that only defer setup: `startTransition`, a `useTransition` start function, `queueMicrotask`, `.then`/`.catch`/`.finally` on `Promise.resolve(value)` or `Promise.reject()`, `setTimeout` with any delay, `requestAnimationFrame`, `requestIdleCallback`, and code after an `await` that resumes without waiting on any path, such as `await null` or `await (flag ? load() : null)`.",
		replacement:
			'Move the update into the event handler that causes the change, or into the reducer or transition that handler starts, and start any delay there. To debounce a scalar, use `useDebouncedValue(value, delayMs)`. Derive the value during render, or use `useLinkedState` when state follows another value. Compute a signal from other values with `derived$`, or load it with `query$`. When the effect copies a measurement of the committed DOM into state, render from `useLayoutSnapshot` instead, or from `useTrackedLayoutSnapshot` to measure only when its inputs change. Interval and external subscription callbacks remain event-driven.',
		primitives: [
			'useLinkedState',
			'useDebouncedValue',
			'useLayoutSnapshot',
			'useTrackedLayoutSnapshot',
			'derived$',
			'query$',
		],
	},
	{
		code: 'OCTANE_STRONG_REF_STATE_UPDATE',
		section: 'effects',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			"A host element's callback ref calls a state updater or a signal handle's `.set()` synchronously: an inline or local function, a state setter passed as the ref, or a function in a `ref={[...]}` list. Octane calls a callback ref while the element commits, before paint, so it follows the effect setup rules, and callbacks it defers, such as `startTransition`, `queueMicrotask`, `setTimeout` with any delay, `requestAnimationFrame`, and `requestIdleCallback`, count too. A component's `ref` prop is not checked, because the component decides when to call it.",
		replacement:
			'Pass a ref object to keep the element, and read it from effects and event handlers. When the callback copies a measurement of the element into state, render from `useLayoutSnapshot` instead. Observer, listener, and interval callbacks the ref attaches remain event-driven.',
		primitives: ['useRef', 'useLayoutSnapshot'],
	},
	{
		code: 'OCTANE_STRONG_EFFECT_DATA_FETCH',
		section: 'effects',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'A state update runs after an `await`, or in a `.then`, `.catch`, or `.finally` callback, of work the effect started, and the returned cleanup does not provably cancel or ignore it. An async effect callback returns a promise, so it cannot return cleanup.',
		replacement:
			'Read asynchronous render data with `use()` or a query binding. For external synchronization, abort an `AbortController` whose `signal` is passed to the request, or set a flag declared in the effect from its cleanup and check it before the update.',
		primitives: ['use'],
	},
	{
		code: 'OCTANE_STRONG_EFFECT_HIDDEN_DEPENDENCY',
		section: 'effects',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			"Synchronous effect setup reads a reassigned module `let` or `var`. It is not an inferred dependency, so the effect does not re-run when it changes, and every instance shares it. Calling a state getter and reading or writing a ref's `current` in an effect stay legal; neither is a dependency.",
		replacement:
			'Keep the value in state, a prop, or context and read its snapshot, or move the non-reactive read into a `useEffectEvent` callback. Octane never double-invokes effects, so `didInit` guards are unnecessary.',
		primitives: ['useEffectEvent'],
	},
	{
		code: 'OCTANE_STRONG_EFFECT_RESOURCE_LEAK',
		section: 'effects',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'Effect setup acquires a platform listener, timer, observer, connection, or geolocation watch that the returned cleanup does not release. A `useLayoutSnapshot` or `useTrackedLayoutSnapshot` measurement is checked like effect setup, but its return value is the snapshot, so it can never release one.',
		replacement:
			'Release it in the returned cleanup. Acquire resources for a snapshot in a separate effect.',
	},
	{
		code: 'OCTANE_STRONG_LAYOUT_SNAPSHOT_ASYNC',
		section: 'effects',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'A `useLayoutSnapshot` or `useTrackedLayoutSnapshot` measurement is an `async` or generator function. It returns a new promise or iterator on every measurement, so the snapshot never converges.',
		replacement:
			'Return the measurement synchronously, and read asynchronous render data with `use()` or a query binding.',
		primitives: ['useLayoutSnapshot', 'use'],
	},
	{
		code: 'OCTANE_STRONG_LAYOUT_SNAPSHOT_WRITE',
		section: 'effects',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'A `useLayoutSnapshot` or `useTrackedLayoutSnapshot` measurement writes to an element the template renders: its style, class, attributes, children, or scroll offset. Octane runs the queued measurements together so the browser lays out once, and a write between them makes every later read lay out again.',
		replacement:
			'Return the measurement only. Render the value from the snapshot, or move the write to `useLayoutEffect`.',
		primitives: ['useLayoutSnapshot', 'useLayoutEffect'],
	},
	{
		code: 'OCTANE_STRONG_FORCED_LAYOUT',
		section: 'effects',
		severity: 'hint',
		category: 'Performance',
		doctor: 'advisory',
		detects:
			'A function writes to an element the template renders (its style, class, attributes, children, or scroll offset) and then reads its layout, such as `offsetHeight` or `getBoundingClientRect()`, before the browser has laid out. The read makes the browser lay out synchronously. In a loop that does both, every pass lays out again. A read whose value is dropped, such as `void element.offsetHeight`, is a deliberate flush and is not reported.',
		replacement:
			'Read first, then write. In a loop, read every value in one pass and write in a second. Leave the read where it is when the value depends on the write.',
	},
	{
		code: 'OCTANE_STRONG_EFFECT_CHAIN',
		section: 'effects',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			"An effect reads state written by another effect's own execution or promise continuation in the same component.",
		replacement:
			'Derive the value during render, use `useLinkedState`, or combine the external synchronization in one effect. External subscription and timer callbacks remain event-driven updates.',
		primitives: ['useLinkedState'],
	},
	{
		code: 'OCTANE_STRONG_UNLINKED_PROP_STATE',
		section: 'effects',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'An eager `useState` initializer or two-argument `useReducer` initial state is derived from component props.',
		replacement:
			'Use `useLinkedState(source, reconcile)` for state that follows a source. Use `useState(() => initialValue)` or an explicit third `useReducer` initializer for a deliberate initial capture.',
		primitives: ['useLinkedState'],
	},
	{
		code: 'OCTANE_STRONG_EXPLICIT_DEPENDENCIES',
		section: 'effects',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			"An effect, imperative handle, or tracked layout snapshot dependency argument differs from the compiler's inferred inputs, or cannot be proven equivalent; or an explicit `useMemo` dependency array omits a captured reactive value. An effect array the compiler proves equivalent is reported as a **hint** instead, and its authored behavior is preserved.",
		replacement:
			'Omit the dependency argument so the compiler infers inputs, or include every captured reactive value in an explicit `useMemo` dependency list.',
	},
	{
		code: 'OCTANE_STRONG_REACT_HOOK_ORDER',
		section: 'effects',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'In React mode (a `/** @jsxImportSource react */` module, a React renderer target, or a React-rendered component such as a `ReactCompat` island), an order-sensitive React hook or custom hook is called conditionally, in a loop, or after an early return or throw. Native Octane components are unaffected because Octane keys hooks by call-site slot.',
		replacement:
			'Move the hook call to the top level of the React component or custom hook, above any early return, or use `use()` for conditional reads.',
		primitives: ['use'],
	},
	{
		code: 'OCTANE_STRONG_UNTRACKED_EFFECT',
		section: 'effects',
		severity: 'error',
		category: 'Performance',
		doctor: 'advisory',
		detects:
			'An effect, imperative handle, or tracked layout snapshot receives `null` dependencies, or omits them while its callback reads a binding declared after the hook, or a variable the component assigns after the hook or from a nested function. Inference cannot read that value where the hook is called, so the hook would run on every render.',
		replacement:
			'Omit the argument so the compiler tracks reactive inputs. Declare and finish assigning what the hook reads before calling it, or keep a changing value in state or a ref.',
	},
	{
		code: 'OCTANE_STRONG_EFFECT_EVENT_DEPENDENCY',
		section: 'effects',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'advisory',
		detects: 'A statically known Effect Event is listed in an explicit hook dependency array.',
		replacement: 'Remove it. Effect Events are non-reactive, so they never belong in dependencies.',
		primitives: ['useEffectEvent'],
	},
	{
		code: 'OCTANE_STRONG_AUTOMATIC_MEMO_UNSUPPORTED',
		section: 'effects',
		severity: 'error',
		category: 'Performance',
		doctor: 'advisory',
		detects:
			'A module compiled through the `manualSlots` integration option has a declaration Strong compilation would cache. That option cannot allocate the extra hook slots the cache needs.',
		replacement:
			'Compile the module through the normal Octane integration, or keep it in compatibility mode.',
	},
	{
		code: 'OCTANE_STRONG_IMPURE_UPDATER',
		section: 'state',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'A `useState`, `useLinkedState`, or signal `.set()` updater, a `useReducer` reducer, or a `useOptimistic` reducer calls `fetch`, schedules a timer, microtask, or promise callback, updates state or writes a signal, calls a state getter or Effect Event, reads or writes `useRef.current`, reads a browser global or reassigned module variable, or calls `Date.now()`, `Math.random()`, `performance.now()`, or `new Date()`. Octane can run updaters and reducers more than once.',
		replacement:
			'Do the side effect or nondeterministic read in the event handler, effect, or Action, and pass its result in: `const now = Date.now(); setValue((current) => current + now)`.',
	},
	{
		code: 'OCTANE_STRONG_SNAPSHOT_MUTATION',
		section: 'state',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			"A state value is mutated outside render: in an event handler, effect, cleanup, deferred callback, or an updater or reducer's own state argument. Covers assignments, updates, `delete`, destructuring targets, `Object.assign` and `Reflect.set`-style targets, array mutators on state initialized with an array literal, and `Map`/`Set` mutators on state created with `new Map()` or `new Set()`.",
		replacement:
			'Pass a new value, for example `setItems([...items, item])` or `setItems((current) => [...current, item])`. Keep mutable objects in `useRef`, or create one with `useLazyRef`.',
		primitives: ['useLazyRef'],
	},
	{
		code: 'OCTANE_STRONG_STALE_STATE_UPDATE',
		section: 'state',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'After an `await`, or in a timer or promise callback, a setter or dispatch argument reads the render snapshot of the same state, including through a local computed from it, a copied alias, or a closure.',
		replacement:
			'Use the updater form, `setValue((current) => current + 1)`, compute from the state a reducer receives, or read the latest value with the state getter (the third tuple member).',
	},
	{
		code: 'OCTANE_STRONG_READ_AFTER_SET',
		section: 'state',
		severity: 'hint',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'A function calls a state setter or reducer dispatch as a statement, then reads that state later in the same block or a nested one, for example `setDraft(""); if (draft) send(draft)` or `setCount(count + 1); log(count)`. The read sees the render snapshot, not the value just set. Reads in the setter argument, in updater functions, in nested functions, through the state getter, through a parameter or local alias, and in a sibling branch are not reported.',
		replacement:
			'Compute the next value once and use it for both: `const next = count + 1; setCount(next); log(next)`. When the old value is what you mean, name it first: `const previous = count; setCount(0); log(previous)`.',
	},
	{
		code: 'OCTANE_STRONG_READ_ONLY_STATE',
		section: 'state',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'advisory',
		detects:
			'A declaration takes the value from a `useState` call and discards its setter, for example `const [value] = useState(initial)` or `const value = useState(initial)[0]`. This includes lazy initializers.',
		replacement:
			'Derive render values from their inputs. Use `useInitialValue(value)` for a deliberate initial render snapshot. Pass a factory to initialize lazily. Use `useRef(value)` or `useLazyRef(() => createValue())` for mutable values kept for events or effects.',
		primitives: ['useInitialValue', 'useRef', 'useLazyRef'],
	},
	{
		code: 'OCTANE_STRONG_WRITE_ONLY_STATE',
		section: 'state',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'advisory',
		detects:
			'A state tuple whose value is elided, unused, or read only to compute its own next value, whose getter is absent or unused, and whose setter is used. This is the force-update pattern, including `useReducer((x) => x + 1, 0)` and `useState(0)[1]`.',
		replacement:
			'Subscribe with `useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)` and render its snapshot, or remove the unused state.',
		primitives: ['useSyncExternalStore'],
	},
	{
		code: 'OCTANE_STRONG_DERIVED_WRITE',
		section: 'state',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'A `derived$` computation writes to a signal (`.set()`), calls a component state updater or reducer dispatch, or performs a DOM write (such as `textContent`, `innerHTML`, `className`, `classList`, `style`, `setAttribute`, `appendChild`, `scrollTop`, or `document.title`), whether the `derived$` is declared at module scope, inside a store factory, or inside a component, and both before and after `await` in an async `derived$`. Async `derived$` loaders that await `fetch` or `module server` functions without writing, and writes inside `action$` or event handlers, remain valid.',
		replacement:
			'Return the derived value without writing to signals, state, or the DOM. Perform writes from an `action$`, event handler, or effect instead.',
		primitives: ['derived$', 'action$'],
	},
	{
		code: 'OCTANE_STRONG_LOCAL_REASSIGNMENT',
		section: 'state',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'advisory',
		detects:
			'A `let` or `var` declared in a component or hook body is assigned or updated (`=`, compound assignment, `++`/`--`, destructuring target, or `for…in`/`for…of` target) inside code that runs after render: an event handler, effect setup or cleanup, ref callback, timer, microtask, promise callback, or code after an `await`. Reassignment during render, inside synchronous render callbacks (known array methods, IIFEs), or on a local declared inside the callback itself remains valid.',
		replacement:
			'Keep values read during render in `useState` or `useSignal$`, and values read only by events and effects in `useRef`.',
		primitives: ['useState', 'useSignal$', 'useRef'],
	},
	{
		code: 'OCTANE_STRONG_UNCACHED_STORE_SNAPSHOT',
		section: 'state',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'Every return of a `useSyncExternalStore` `getSnapshot` or `getServerSnapshot` provably allocates: an object or array literal, `.map()`, `.filter()`, or another array copy, `Object.keys()`-style results, a standard constructor, or a same-module function or local constant that does so.',
		replacement:
			'Return a value the store keeps, such as its current state object, or read each field with its own `useSyncExternalStore` call.',
		primitives: ['useSyncExternalStore'],
	},
	{
		code: 'OCTANE_STRONG_RENDER_STATE_UPDATE',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			"A `useState`, `useReducer`, or `useLinkedState` updater, or a signal handle's `.set()`, is called during render, including inside callbacks that known array methods run synchronously. A signal handle is a value whose name ends in `$`, such as `count$` or `props.value$`. A module function that writes a signal is checked only where a component or hook calls it while rendering, so actions called from events stay valid.",
		replacement:
			'Update state or write the signal in an event handler. Use `useLinkedState` when state needs to reset or change with another value, and `derived$` for a value computed from other signals or props.',
		primitives: ['useLinkedState', 'derived$'],
	},
	{
		code: 'OCTANE_STRONG_RENDER_STATE_GETTER_CALL',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'A known third-tuple state getter is called during render. It can return scheduled state that differs from the render snapshot.',
		replacement:
			'Render from the first tuple member. Call the getter in an event, effect, or deferred callback for the latest scheduled state.',
	},
	{
		code: 'OCTANE_STRONG_RENDER_REF_READ',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			"A `useRef` or `useLazyRef` object's `current` is read during render, including React's lazy initialization test `if (ref.current === null)`.",
		replacement:
			'Read the ref in an event or effect, or render from state or `useLinkedState`. Create a value once with `useLazyRef(() => value)`, and render from a DOM measurement with `useLayoutSnapshot`. Pass the ref itself to a `ref` prop as usual.',
		primitives: ['useLazyRef', 'useLayoutSnapshot', 'useLinkedState'],
	},
	{
		code: 'OCTANE_STRONG_RENDER_REF_WRITE',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			"A `useRef` object's `current` is assigned during render, including React's lazy initialization `ref.current = create()` and `ref.current ??= create()`, and the latest-value pattern `latest.current = value`.",
		replacement:
			'Create a value once with `useLazyRef(() => create())`. Read the latest props or state from an effect with `useEffectEvent`. Otherwise move the write to an event or effect, or express the value as state. `octane analyze --fix` rewrites the lazy initialization idiom.',
		primitives: ['useLazyRef', 'useEffectEvent'],
	},
	{
		code: 'OCTANE_STRONG_RENDER_MODULE_STATE_READ',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'A reassigned module-scope `let` or `var` is read during render. It can change without a witnessed render input.',
		replacement:
			'Move the changing value into state or context, or pass an immutable snapshot as a prop.',
	},
	{
		code: 'OCTANE_STRONG_RENDER_MODULE_STATE_WRITE',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'A module-level variable is assigned or mutated during render (including property writes, deletions, and known array, `Map`, or `Set` mutators), even when the component never reads it back.',
		replacement:
			'Keep per-instance data in component state or a ref, or perform module-level updates from an event handler or effect.',
	},
	{
		code: 'OCTANE_STRONG_RENDER_AMBIENT_READ',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'Unshadowed `window`, `document`, `localStorage`, `sessionStorage`, `navigator`, `location`, or `matchMedia` is read during render, including `typeof` guards and constant browser handle aliases, and `globalThis` properties other than standard language builtins.',
		replacement:
			'Subscribe with `useSyncExternalStore` and a server snapshot for live browser state. Read a one-time value in an effect or a lazy `useState` initializer; lazy initializers also run during server rendering, so guard browser APIs there and keep server and client output the same.',
		primitives: ['useSyncExternalStore'],
	},
	{
		code: 'OCTANE_STRONG_RENDER_SNAPSHOT_MUTATION',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects: 'A provable state snapshot is mutated during render.',
		replacement: 'Derive a local copy, or pass a new value to the state updater from an event.',
	},
	{
		code: 'OCTANE_STRONG_RENDER_PROP_MUTATION',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'A component prop is mutated during render, directly, through destructuring or a local alias, through a synchronous helper call, or via `Object.assign`, `Reflect.set`, or an array mutator. Mutating a fresh local copy remains valid.',
		replacement:
			'Derive a fresh local copy such as `{ ...item, name: next }` or `[...items]`, or request the change through a callback prop.',
	},
	{
		code: 'OCTANE_STRONG_RETAINED_ROW_MUTATION',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'A retained keyed `@for` row mutates a binding declared outside that row. A retained row does not re-run when its item is unchanged.',
		replacement:
			'Build mutable data before the `@for`, or derive each row only from its item. Fresh setup-local and row-local scratch data remain valid.',
	},
	{
		code: 'OCTANE_STRONG_RENDER_IMPURE_CALL',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'Unshadowed `Date.now()`, `Math.random()`, `performance.now()`, `Date()`, `new Date()`, `crypto.randomUUID()`, or `crypto.getRandomValues()` during render, including inside callbacks that known array methods run synchronously. A `key` or `@for` key built from one of these gets its own message.',
		replacement:
			'Read time or randomness in an event handler or effect and store the result in state, or pass it in as a prop. Use `useId()` for element IDs. Give each list item a stable ID from its data, such as `item.id`.',
		primitives: ['useId'],
	},
	{
		code: 'OCTANE_STRONG_RENDER_LOCALE_FORMAT',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'During render, `toLocaleString()`, `toLocaleDateString()`, or `toLocaleTimeString()` on a provable `Date` without both a locale and a visible `timeZone` option; `toString()` or `toTimeString()` on a provable `Date`; an `Intl` service constructed without a locale (a `DateTimeFormat` also needs a `timeZone`); or a call on a module-level formatter created that way.',
		replacement:
			"Pass an explicit locale and time zone, for example `toLocaleString('en-US', { timeZone: 'UTC' })` or `new Intl.DateTimeFormat(locale, { timeZone })`. Otherwise format in an event or effect and render the stored text.",
	},
	{
		code: 'OCTANE_STRONG_RENDER_SIDE_EFFECT',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'Unshadowed `setTimeout()`, `setInterval()`, `queueMicrotask()`, `requestAnimationFrame()`, or `requestIdleCallback()` during render, directly, on `window` or `globalThis`, or through an unreassigned alias. Lazy state and ref initializers are part of render for this check.',
		replacement:
			'Schedule the work from an event handler, or from an effect that cancels it in cleanup. Defining a callback that schedules later stays valid; calling it during render does not.',
	},
	{
		code: 'OCTANE_STRONG_RENDER_EFFECT_EVENT_CALL',
		section: 'render',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects: 'A statically known `useEffectEvent` result is called during render.',
		replacement: 'Call it from an effect, or from a later event or subscription callback.',
		primitives: ['useEffectEvent'],
	},
	{
		code: 'OCTANE_STRONG_MAP_JSX',
		section: 'templates',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'advisory',
		detects: 'In `.tsrx`, a `.map()` callback returns JSX, including known local callback aliases.',
		replacement: 'Use `@for` with a stable item key. Data-only mapping remains valid.',
	},
	{
		code: 'OCTANE_STRONG_LOGICAL_JSX',
		section: 'templates',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'advisory',
		detects:
			'In `.tsrx`, a template child expression renders JSX through `&&` short-circuiting (`{cond && <X />}`, including parenthesized JSX and `&&` chains). `&&` outside template children, `||`, `??`, and ternaries remain valid.',
		replacement:
			'Use `@if (cond) { <X /> }`. Falsy numbers such as `0` or `NaN` render nothing under `@if` instead of `"0"` or `"NaN"`. `octane analyze --fix` applies this rewrite when no comments sit between the tokens and the rewrite keeps behavior. It leaves JSX that contains a component with children or a hook call, and `&&` directly inside a component: in an `@if` arm a component receives a render block as `children` instead of a value, and the state of a hook ends when the arm hides.',
	},
	{
		code: 'OCTANE_STRONG_INDEX_KEY',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'An `@for` key uses the loop position as its identity, including arithmetic or text derived from the index.',
		replacement:
			'Use an item ID that survives insertion, removal, and reordering. Looking up an item ID, such as `items[index].id`, remains valid.',
	},
	{
		code: 'OCTANE_STRONG_SINGLE_ITEM_FOR',
		section: 'templates',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'advisory',
		detects:
			'An `@for` iterates a one-item array literal, such as `@for (const item of [value]; key item)`, or a `const` holding one that nothing but `@for` headers reads. A one-row loop is a workaround for a keyed remount or a local binding.',
		replacement:
			'To remount a subtree when a value changes, wrap it in `<Fragment key={value}>…</Fragment>` or put `key` on its only element or component. To render one value, render it directly. Literals with two or more items and spreads stay valid.',
	},
	{
		code: 'OCTANE_STRONG_FOR_STATIC_ID',
		section: 'templates',
		severity: 'error',
		category: 'Accessibility',
		doctor: 'advisory',
		detects:
			'A DOM element that every row of an `@for` renders has a static `id`: a string literal, a template literal, or a `const` holding one. The document then holds duplicate IDs, and a `<label>`, `aria-labelledby`, or `aria-describedby` that points at one finds only the first row.',
		replacement:
			"Call `useId()` in the row, which gives each row its own ID, or derive the ID from the row's key. The check skips `@if`, `@switch`, `@pending`, and `@catch` arms and a row that can end early, because a single row may be the only one to render them. A static ID there is still a duplicate once two rows render it.",
		primitives: ['useId'],
	},
	{
		code: 'OCTANE_STRONG_HOOK_LOCALITY',
		section: 'templates',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'advisory',
		detects:
			'In `.tsrx`, a built-in hook value, or an effect that depends on it, is declared outside the sole nested `@{…}` block that uses it.',
		replacement:
			'Move the hook into that block, before the JSX or local effect that uses its value. Hooks used only by conditional, keyed, switch, or try arms may stay in the parent scope to keep that lifetime.',
	},
	{
		code: 'OCTANE_STRONG_EVENT_HANDLER_LOCALITY',
		section: 'templates',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'advisory',
		detects:
			'In `.tsrx`, a named native event handler is declared outside the sole deeper nested `@{…}` block that contains its direct `onX` use.',
		replacement: 'Move the handler into that block, before the JSX that uses it, or inline it.',
	},
	{
		code: 'OCTANE_STRONG_DIRECTIVE_PLACEMENT',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'`"use strong"` appears somewhere other than the module\'s directive prologue, such as inside a function or after an import. It applies to a whole module, so the misplaced directive enables nothing.',
		replacement: 'Move `"use strong"` to the top of the file, before imports or other code.',
	},
	{
		code: 'OCTANE_STRONG_TSX_MODULE',
		section: 'templates',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'advisory',
		detects:
			'A `.tsx` or `.jsx` module is Strong, through its own `"use strong"` directive or the application\'s `compiler.strong` setting. Its JSX lowers to element descriptors, which render through the generic descriptor renderer instead of compiled templates. Installed dependencies keep their own mode.',
		replacement:
			'Rename the module to `.tsrx` and write its markup as template JSX, with `@if`, `@for`, `@switch`, and `@try` blocks for control flow. A module without JSX can be `.ts` or `.js`; `root.render(App, props)` renders an entry point without JSX.',
	},
	{
		code: 'OCTANE_STRONG_SUPPRESSION_PROP',
		section: 'templates',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'opt-in-only',
		detects:
			'A DOM intrinsic uses `suppressHydrationWarning` or `suppressNativeChangeWarning`, including statically visible object spreads.',
		replacement:
			'Fix the mismatch or use the intended native event. Component props with these names are unaffected.',
	},
	{
		code: 'OCTANE_NATIVE_TEXT_ONCHANGE',
		section: 'templates',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'opt-in-only',
		detects:
			'A native text `onChange` handler, which fires on blur rather than per edit. The compatibility-mode warning is an error in Strong mode.',
		replacement:
			'Use `onInput` for per-edit changes. Native checkbox, radio, and select `onChange` semantics stay valid.',
	},
	{
		code: 'OCTANE_STRONG_COMPAT_IMPORT',
		section: 'templates',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'opt-in-only',
		detects:
			'Imports or known namespace accesses for `unstable_batchedUpdates` or `StrictMode` from `octane`.',
		replacement: 'Use normal Octane scheduling and component semantics.',
	},
	{
		code: 'OCTANE_STRONG_FLUSH_SYNC',
		section: 'templates',
		severity: 'error',
		category: 'Performance',
		doctor: 'advisory',
		detects:
			'A `flushSync` call that runs during render, including in render callbacks, updaters, and reducers, or in effect setup or cleanup or a callback ref. These run as part of a render or commit, where the runtime also reports `flushSync` in development. Callbacks that setup defers count as setup, as they do for `OCTANE_STRONG_EFFECT_STATE_UPDATE`.',
		replacement:
			'Call `flushSync` from the event handler that causes the update, or from an interval, external subscription, or pending promise callback, when later code in the same task must observe the commit. The updates inside its callback follow the rules of the code that calls it.',
	},
	{
		code: 'OCTANE_STRONG_RENDERER_SCOPE',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		doctor: 'opt-in-only',
		detects:
			'A template or recognized component accepts extra or rest parameters, reads its implicit `arguments` or `this`, binds or references `__s`, `__block` or `__extra`, or calls direct `eval`. These can expose private renderer inputs, including through deferred handlers.',
		replacement:
			'Accept one props parameter and destructure values from it. Object rest inside props is supported. Alias conflicting prop names. Use ordinary functions for helpers or handlers that need their own arguments or receiver.',
	},
	{
		code: 'OCTANE_STRONG_ELEMENT_API',
		section: 'templates',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'advisory',
		detects:
			'Imports or known namespace accesses for `createElement`, `cloneElement`, `isValidElement`, `Children`, or `descriptorChildren` from `octane`, or for `jsx`, `jsxs`, `jsxDEV`, or `Fragment` from an Octane JSX runtime entry. The module creates or inspects element descriptors, which render through the generic descriptor renderer instead of compiled templates.',
		replacement:
			'Write template JSX, pass the component itself (`icon={Plus}`), or pass a `() => @{ … }` render function. Type-only imports such as `ElementDescriptor` stay valid.',
	},
	{
		code: 'OCTANE_STRONG_WRONG_RENDERER_HOOK',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'A hook imported from `react` or `react-dom` (including aliased, destructured, or namespace calls) is called in a component or hook rendered by Octane, or an `octane` hook is called in a React-rendered component. Type imports, shadowed bindings, and React-rendered components in the same file stay valid.',
		replacement:
			'Import hooks from `octane` in Octane templates and hooks, and from `react` or `react-dom` in React-rendered components.',
	},
	{
		code: 'OCTANE_STRONG_NESTED_COMPONENT',
		section: 'templates',
		severity: 'error',
		category: 'Performance',
		doctor: 'advisory',
		detects:
			'A component function (or `memo`/`lazy` wrapper) is defined during render and rendered as `<Child />`, creating a new component identity on every render so its subtree unmounts and remounts. Local helpers called as ordinary functions remain valid.',
		replacement:
			'Move the component declaration to module scope and pass changing values as props.',
	},
	{
		code: 'OCTANE_STRONG_TRY_JSX',
		section: 'templates',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'JSX is constructed directly inside a JavaScript `try`/`catch` block during render. A JS `try`/`catch` cannot catch errors thrown while rendering child components. Ordinary non-JSX `try`/`catch`, `try`/`finally`, and native `@try`/`@catch` template boundaries remain valid.',
		replacement:
			'Catch child render errors with a `@try`/`@catch` template boundary or `<ErrorBoundary>`, and keep JS `try`/`catch` around non-JSX work.',
		primitives: ['ErrorBoundary'],
	},
	{
		code: 'OCTANE_STRONG_MANAGED_DOM_WRITE',
		section: 'dom',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			'A write through a ref to what the template owns on its element: its children, its class, an attribute it sets, or a `style` property it sets.',
		replacement: 'Render the value from state or props in the template.',
	},
	{
		code: 'OCTANE_STRONG_RAW_HTML_WRITE',
		section: 'dom',
		severity: 'error',
		category: 'Security',
		doctor: 'advisory',
		detects:
			'`innerHTML`, `outerHTML`, `insertAdjacentHTML()`, or `setHTMLUnsafe()` on an element Octane renders. A direct empty-string `innerHTML` assignment is allowed on a self-closing HTML element with one local object ref and no JSX spread, children, raw HTML, or custom-element props, when only such elements, never a fragment, component, or directive, sit between it and the component root.',
		replacement:
			'Use `dangerouslySetInnerHTML={trustHTML(html)}` for trusted or already sanitized HTML.',
		primitives: ['trustHTML'],
	},
	{
		code: 'OCTANE_STRONG_OWN_MARKUP_QUERY',
		section: 'dom',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'advisory',
		detects:
			'`document.getElementById()`, `querySelector()`, `querySelectorAll()`, or `getElementsByClassName()` with a literal selector that matches a literal `id` or class rendered by the same component.',
		replacement: 'Attach a ref to the element and use `ref.current` in the event or effect.',
	},
	{
		code: 'OCTANE_STRONG_DEFERRED_CURRENT_TARGET',
		section: 'dom',
		severity: 'error',
		category: 'Bugs',
		doctor: 'advisory',
		detects:
			"An event handler on a rendered element reads its event's `currentTarget` after it has returned: after an `await`, or in a timer or promise callback. `currentTarget` names the element only while the event is dispatched, so the read is empty.",
		replacement:
			'Capture the element with `const element = event.currentTarget` at the top of the handler and use `element` afterwards.',
	},
	{
		code: 'OCTANE_STRONG_UNTRUSTED_HTML',
		section: 'dom',
		severity: 'error',
		category: 'Security',
		doctor: 'advisory',
		detects: "A visibly raw value is passed to a Strong DOM intrinsic's `dangerouslySetInnerHTML`.",
		replacement:
			"Pass `trustHTML(html)` after applying the application's sanitization policy. `trustHTML` marks trust and does not sanitize.",
		primitives: ['trustHTML'],
	},
	{
		code: 'OCTANE_STRONG_COVERAGE_REGRESSION',
		section: 'coverage',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'opt-in-only',
		detects:
			"`octane analyze` with an `octane-strong-baseline.json`: a module compiles without Strong mode and is not listed. It is new, or it lost its directive or moved out of `compiler.strong`'s reach.",
		replacement:
			'Add `"use strong"` before its imports, or enable `compiler.strong`, and fix what Strong then reports.',
	},
	{
		code: 'OCTANE_STRONG_COVERAGE_STALE',
		section: 'coverage',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'opt-in-only',
		detects:
			'A module listed in `octane-strong-baseline.json` is now Strong, no longer exists, or is no longer compiled by Octane. A stale name would let that module leave Strong mode again unnoticed.',
		replacement: 'Run `octane analyze --strong-baseline update`.',
	},
	{
		code: 'OCTANE_STRONG_DEPENDENCY',
		section: 'coverage',
		severity: 'error',
		category: 'Maintainability',
		doctor: 'opt-in-only',
		detects:
			"With `compiler.strongDependencies.require`, an application import reaches a module in another Octane package that compiles without Strong mode, directly, through re-exports, or behind that package's own Strong modules, or it reaches an `octane/react` (ReactCompat) boundary. The build fails at the import, and `octane analyze` reports the same error.",
		replacement:
			'Make the package Strong and declare it with `"octane": { "strong": true }` or a list of its Strong paths in its package.json, or name the package (or `"octane/react"`) in `compiler.strongDependencies.allow`.',
	},
	{
		code: 'OCTANE_DATA_CONTRACT_DECLARATION',
		section: 'data',
		severity: 'error',
		category: 'Bugs',
		detects:
			"A call to `entity`, `read`, `view`, `write`, or `feed` from `octane/data` is not the whole initializer of an exported module-level `const`, its `name` (or an entity's first argument) is not a string literal, its options object spreads another object, or two contracts share a name, in one module or across the application's contract modules. The build cannot list a contract it cannot read without running the module.",
		replacement:
			"Declare each contract as `export const setRead = write({ name: 'books.setRead', … })` in a `*.data.ts` module. Instead of building contracts in a function, declare one contract whose `input` carries the value.",
	},
	{
		code: 'OCTANE_DATA_CONTRACT_MODULE',
		section: 'data',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A contract is declared in a module whose file name does not end in `.data.ts` or `.data.js`, or a contract module has a top-level statement other than an import, a type, or a `const` declaration or export, or imports values from `octane/server` or `octane/data/server`. The browser and the server both import a contract module, so it must stay inert.',
		replacement:
			'Move the contracts into a `*.data.ts` module, and move statements that run for effect, and server imports, into a module that imports the contracts.',
	},
	{
		code: 'OCTANE_DATA_CONTRACT_ARGUMENT',
		section: 'data',
		severity: 'error',
		category: 'Bugs',
		detects:
			"A contract site, such as `store.write`, `store.read`, `useForm`, `handle`, `pages`, `listen`, `view({ of })`, a feed change's `put`, or the store options `feeds`, `journal.writes`, and `journal.receipt`, receives a contract chosen at runtime: a conditional, a logical expression, or a computed member such as `contracts[name]`. Sites are matched by method, import, or property name, never by the receiver.",
		replacement:
			'Name one contract binding at the site, such as `store.write(setRead, input)`, and pass the varying value in its input. A handler for several contracts may loop over an inline array of them: `[books, unread].map((list) => handle(list, …))`.',
	},
	{
		code: 'OCTANE_DATA_CONTRACT_ESCAPE',
		section: 'data',
		severity: 'error',
		category: 'Bugs',
		detects:
			'A contract binding is used somewhere other than a contract site, an inline array a site loops over, an import or export, a type, or the object of a property read: for example passed to an app helper, stored in a variable, array, or map, or passed as a prop. The build could no longer find every use of the contract.',
		replacement:
			'Pass a callback that names the contract, such as `submit(session, (store) => store.write(setRead, input))`, or move code that must take any contract into a module outside the check.',
	},
	{
		code: 'OCTANE_DATA_CONTRACT_UNHANDLED',
		section: 'data',
		severity: 'error',
		category: 'Bugs',
		detects:
			"A read, view, write, or feed is used by the app, such as in `store.read` or `useForm`, but no `handle(…)` or `defineHandler(…)` in any `createDataHandler` serves it, or two of them do. The build checks the whole application, so a client build sees the server's handlers. Development builds report it as a warning.",
		replacement:
			'Serve each contract once: `handle(setRead, (input, call) => …)` inside `createDataHandler`, or `defineHandler(Books, { … })` for every contract `Books` exports.',
	},
	{
		code: 'OCTANE_DATA_CONTRACT_UNUSED',
		section: 'data',
		severity: 'hint',
		category: 'Bugs',
		detects:
			'A contract nothing in the application uses: a read, view, write, or feed no module calls, though a handler may serve it, or an entity no contract names.',
		replacement: 'Remove the contract and its handler, or use it from the app.',
	},
];

/** @type {readonly StrongRecipe[]} */
export const STRONG_RECIPES = [
	{
		id: 'initial-value',
		title: 'Capture an initial render value',
		react: 'const [value] = useState(() => initial);',
		strong: 'const value = useInitialValue(() => initial);',
		codes: ['OCTANE_STRONG_READ_ONLY_STATE'],
		before: `import { useState } from 'octane';
export function Example({ initial }: { initial: string }) @{
  const [value] = useState(() => initial);
  <p>{value as string}</p>
}`,
		after: `import { useInitialValue } from 'octane';
export function Example({ initial }: { initial: string }) @{
  const value = useInitialValue(() => initial);
  <p>{value as string}</p>
}`,
		note: 'The factory captures the initial value for this mount. Use a derived value when it should follow later inputs.',
	},
	{
		id: 'next-state-value',
		title: 'Use the value you just set',
		react: "setDraft(''); if (draft) send(draft);",
		strong: "const message = draft; setDraft(''); if (message) send(message);",
		codes: ['OCTANE_STRONG_READ_AFTER_SET'],
		before: `import { useState } from 'octane';
export function Composer({ send }: { send: (text: string) => void }) @{
  const [draft, setDraft] = useState('');
  <form
    onSubmit={(event) => {
      event.preventDefault();
      setDraft('');
      if (draft) send(draft);
    }}
  >
    <input value={draft} onInput={(event) => setDraft(event.currentTarget.value)} />
  </form>
}`,
		after: `import { useState } from 'octane';
export function Composer({ send }: { send: (text: string) => void }) @{
  const [draft, setDraft] = useState('');
  <form
    onSubmit={(event) => {
      event.preventDefault();
      const message = draft;
      setDraft('');
      if (message) send(message);
    }}
  >
    <input value={draft} onInput={(event) => setDraft(event.currentTarget.value)} />
  </form>
}`,
		note: 'A setter schedules a re-render; it does not change the value this render captured. Naming the value once makes clear which one each read means, and it stays correct if the code is reordered.',
	},
	{
		id: 'lazy-ref',
		title: 'Create a value once',
		react: 'if (ref.current === null) ref.current = new Store();',
		strong: 'const ref = useLazyRef(() => new Store());',
		codes: ['OCTANE_STRONG_RENDER_REF_READ', 'OCTANE_STRONG_RENDER_REF_WRITE'],
		before: `import { useRef } from 'octane';
import { Store } from './store';

export function Cart() @{
	const store = useRef<Store | null>(null);
	if (store.current === null) store.current = new Store();
	<button onClick={() => store.current?.add()}>Add</button>
}
`,
		after: `import { useLazyRef } from 'octane';
import { Store } from './store';

export function Cart() @{
	const store = useLazyRef(() => new Store());
	<button onClick={() => store.current.add()}>Add</button>
}
`,
		note: '`useLazyRef` runs its factory once, when the hook cell is created, and keeps the ref on later renders. The factory follows the rules of a lazy `useState` initializer. `octane analyze --fix` applies this rewrite when the `useRef` declaration directly precedes the `if`.',
	},
	{
		id: 'layout-measurement',
		title: 'Render from a DOM measurement',
		react: 'useLayoutEffect(() => setWidth(el.current.offsetWidth));',
		strong: 'const width = useLayoutSnapshot(() => el.current?.offsetWidth ?? 0, { initial: 0 });',
		codes: ['OCTANE_STRONG_EFFECT_STATE_UPDATE'],
		before: `import { useLayoutEffect, useRef, useState } from 'octane';

export function Label({ text }: { text: string }) @{
	const el = useRef<HTMLSpanElement>(null);
	const [width, setWidth] = useState(0);
	useLayoutEffect(() => {
		setWidth(el.current?.offsetWidth ?? 0);
	});
	<span ref={el}>{text + ' (' + width + 'px)'}</span>
}
`,
		after: `import { useLayoutSnapshot, useRef } from 'octane';

export function Label({ text }: { text: string }) @{
	const el = useRef<HTMLSpanElement>(null);
	const width = useLayoutSnapshot(() => el.current?.offsetWidth ?? 0, { initial: 0 });
	<span ref={el}>{text + ' (' + width + 'px)'}</span>
}
`,
		note: '`useLayoutSnapshot` measures after each commit and re-renders before paint only when the value changes. `initial` is the value for the first render and for server rendering. It does not observe later resizes: subscribe to those with an observer in an effect.',
	},
	{
		id: 'tracked-layout-measurement',
		title: 'Measure the DOM when a value changes',
		react: 'useLayoutEffect(() => setLeft(tabFor(selected).offsetLeft), [selected]);',
		strong:
			'const left = useTrackedLayoutSnapshot(() => tabFor(selected)?.offsetLeft ?? 0, { initial: 0 });',
		codes: ['OCTANE_STRONG_EFFECT_STATE_UPDATE'],
		before: `import { useLayoutEffect, useRef, useState } from 'octane';

export function Tabs({ tabs, selected }: { tabs: string[]; selected: string }) @{
	const list = useRef<HTMLDivElement>(null);
	const [left, setLeft] = useState(0);
	useLayoutEffect(() => {
		const tab = list.current?.querySelector<HTMLElement>(\`[data-value="\${selected}"]\`);
		setLeft(tab?.offsetLeft ?? 0);
	}, [selected]);
	<div ref={list} style={{ '--indicator-left': left + 'px' }}>
		@for (const tab of tabs; key tab) {
			<button data-value={tab}>{tab}</button>
		}
	</div>
}
`,
		after: `import { useRef, useTrackedLayoutSnapshot } from 'octane';

export function Tabs({ tabs, selected }: { tabs: string[]; selected: string }) @{
	const list = useRef<HTMLDivElement>(null);
	const left = useTrackedLayoutSnapshot(
		() => list.current?.querySelector<HTMLElement>(\`[data-value="\${selected}"]\`)?.offsetLeft ?? 0,
		{ initial: 0 },
	);
	<div ref={list} style={{ '--indicator-left': left + 'px' }}>
		@for (const tab of tabs; key tab) {
			<button data-value={tab}>{tab}</button>
		}
	</div>
}
`,
		note: '`useTrackedLayoutSnapshot` measures in the same batched read pass as `useLayoutSnapshot`, but only after a commit where one of its inputs changed; otherwise the measurement does not run. The compiler infers the inputs from the values the measurement reads, as it does for an effect, so this one measures again when `selected` changes. A local ref is not an input. Use `useLayoutSnapshot` for a value that can change on any commit.',
	},
	{
		id: 'ref-measurement',
		title: 'Measure an element from a callback ref',
		react: '<span ref={(el) => { if (el) setWidth(el.offsetWidth); }}>',
		strong: 'const width = useLayoutSnapshot(() => el.current?.offsetWidth ?? 0, { initial: 0 });',
		codes: ['OCTANE_STRONG_REF_STATE_UPDATE'],
		before: `import { useState } from 'octane';

export function Label({ text }: { text: string }) @{
	const [width, setWidth] = useState(0);
	<span
		ref={(el) => {
			if (el) setWidth(el.offsetWidth);
		}}
	>
		{text + ' (' + width + 'px)'}
	</span>
}
`,
		after: `import { useLayoutSnapshot, useRef } from 'octane';

export function Label({ text }: { text: string }) @{
	const el = useRef<HTMLSpanElement>(null);
	const width = useLayoutSnapshot(() => el.current?.offsetWidth ?? 0, { initial: 0 });
	<span ref={el}>{text + ' (' + width + 'px)'}</span>
}
`,
		note: 'A callback ref runs while the element commits, so a state update there renders the component a second time before paint. `useLayoutSnapshot` reads the element after layout on every commit and re-renders only when the measurement changes. To follow resizes that happen without a commit, attach a `ResizeObserver` from the ref or an effect; its callback may update state.',
	},
	{
		id: 'latest-ref',
		title: 'Read the latest props from an effect',
		react: 'const latest = useRef(onTick); latest.current = onTick;',
		strong: 'const tick = useEffectEvent(onTick);',
		codes: ['OCTANE_STRONG_RENDER_REF_WRITE'],
		before: `import { useEffect, useRef } from 'octane';

export function Ticker({ onTick }: { onTick: () => void }) @{
	const latest = useRef(onTick);
	latest.current = onTick;
	useEffect(() => {
		const id = setInterval(() => latest.current(), 1000);
		return () => clearInterval(id);
	}, []);
	<span>Ticking</span>
}
`,
		after: `import { useEffect, useEffectEvent } from 'octane';

export function Ticker({ onTick }: { onTick: () => void }) @{
	const tick = useEffectEvent(onTick);
	useEffect(() => {
		const id = setInterval(() => tick(), 1000);
		return () => clearInterval(id);
	});
	<span>Ticking</span>
}
`,
		note: 'An Effect Event always calls the latest `onTick` without making the effect depend on it.',
	},
	{
		id: 'debounced-value',
		title: 'Wait for a value to settle',
		react:
			'useEffect(() => { const id = setTimeout(() => setResult(query), 250); return () => clearTimeout(id); }, [query]);',
		strong: 'const result = useDebouncedValue(query, 250);',
		codes: ['OCTANE_STRONG_EFFECT_STATE_UPDATE'],
		before: `import { useEffect, useState } from 'octane';

export function Search({ query }: { query: string }) @{
	const [result, setResult] = useState(() => query);
	useEffect(() => {
		const id = setTimeout(() => setResult(query), 250);
		return () => clearTimeout(id);
	});
	<output>{result}</output>
}
`,
		after: `import { useDebouncedValue } from 'octane';

export function Search({ query }: { query: string }) @{
	const result = useDebouncedValue(query, 250);
	<output>{result}</output>
}
`,
		note: 'The first value is immediate. Each change restarts the wait. Keep the input bound to `query` and render the slower part from `result`.',
	},
	{
		id: 'prop-state',
		title: 'Keep editable state in sync with a prop',
		react: 'useEffect(() => setName(user.name), [user.name]);',
		strong: 'const [name, setName] = useLinkedState(user.id, () => user.name);',
		codes: ['OCTANE_STRONG_EFFECT_STATE_UPDATE'],
		before: `import { useEffect, useState } from 'octane';

export function NameField({ user }: { user: { id: string; name: string } }) @{
	const [name, setName] = useState('');
	useEffect(() => {
		setName(user.name);
	});
	<input value={name} onInput={(event) => setName(event.currentTarget.value)} />
}
`,
		after: `import { useLinkedState } from 'octane';

export function NameField({ user }: { user: { id: string; name: string } }) @{
	const [name, setName] = useLinkedState(user.id, () => user.name);
	<input value={name} onInput={(event) => setName(event.currentTarget.value)} />
}
`,
		note: '`useLinkedState` resets the editable value in the same render whenever its source changes, so there is no frame with the stale value.',
	},
	{
		id: 'browser-state',
		title: 'Render live browser state',
		react: 'const wide = window.innerWidth > 800;',
		strong: 'const wide = useSyncExternalStore(subscribe, getWide, () => false);',
		codes: ['OCTANE_STRONG_RENDER_AMBIENT_READ'],
		before: `export function Layout() @{
	const wide = window.innerWidth > 800;
	<main class={wide ? 'wide' : 'narrow'}>Content</main>
}
`,
		after: `import { useSyncExternalStore } from 'octane';

function subscribe(notify: () => void) {
	window.addEventListener('resize', notify);
	return () => window.removeEventListener('resize', notify);
}

function getWide() {
	return window.innerWidth > 800;
}

export function Layout() @{
	const wide = useSyncExternalStore(subscribe, getWide, () => false);
	<main class={wide ? 'wide' : 'narrow'}>Content</main>
}
`,
		note: 'The server snapshot is rendered on the server and during hydration, so both agree.',
	},
	{
		id: 'random-id',
		title: 'Generate an element ID',
		react: "const id = 'field-' + Math.random();",
		strong: 'const id = useId();',
		codes: ['OCTANE_STRONG_RENDER_IMPURE_CALL'],
		before: `export function Field({ label }: { label: string }) @{
	const id = 'field-' + Math.random().toString(36).slice(2);
	<label for={id}>
		{label as string}
		<input id={id} />
	</label>
}
`,
		after: `import { useId } from 'octane';

export function Field({ label }: { label: string }) @{
	const id = useId();
	<label for={id}>
		{label as string}
		<input id={id} />
	</label>
}
`,
		note: '`useId` is stable across renders and matches between server and client.',
	},
	{
		id: 'row-id',
		title: 'Give each row its own element ID',
		react: '<input id="qty" /> in a list row',
		strong: 'const id = useId(); <input id={id} />',
		codes: ['OCTANE_STRONG_FOR_STATIC_ID'],
		before: `export function Cart({ items }: { items: { id: string; qty: number }[] }) @{
	<ul>
		@for (const item of items; key item.id) {
			<li>
				<label for="qty">Quantity</label>
				<input id="qty" defaultValue={item.qty} />
			</li>
		}
	</ul>
}
`,
		after: `import { useId } from 'octane';

export function Cart({ items }: { items: { id: string; qty: number }[] }) @{
	<ul>
		@for (const item of items; key item.id) {
			const id = useId();
			<li>
				<label for={id}>Quantity</label>
				<input id={id} defaultValue={item.qty} />
			</li>
		}
	</ul>
}
`,
		note: 'Each `@for` row has its own hook scope, so `useId` returns a different ID in every row.',
	},
	{
		id: 'effect-fetch',
		title: 'Load data in an effect',
		react: 'useEffect(() => { load(id).then(setData); }, [id]);',
		strong:
			'let ignore = false; load(id).then((p) => { if (!ignore) setName(p.name); }); return () => { ignore = true; };',
		codes: ['OCTANE_STRONG_EFFECT_DATA_FETCH'],
		before: `import { useEffect, useState } from 'octane';
import { load } from './api';

export function Profile({ id }: { id: string }) @{
	const [name, setName] = useState('');
	useEffect(() => {
		load(id).then((profile) => setName(profile.name));
	});
	<p>{name as string}</p>
}
`,
		after: `import { useEffect, useState } from 'octane';
import { load } from './api';

export function Profile({ id }: { id: string }) @{
	const [name, setName] = useState('');
	useEffect(() => {
		let ignore = false;
		load(id).then((profile) => {
			if (!ignore) setName(profile.name);
		});
		return () => {
			ignore = true;
		};
	});
	<p>{name as string}</p>
}
`,
		note: 'Without the flag, a slow response for an old `id` can overwrite a newer one. For data the render needs, `use()` or a query binding avoids the effect entirely.',
	},
	{
		id: 'force-update',
		title: 'Re-render when an external store changes',
		react: 'const [, forceUpdate] = useReducer((x) => x + 1, 0);',
		strong: 'const value = useSyncExternalStore(store.subscribe, store.get, store.get);',
		codes: ['OCTANE_STRONG_WRITE_ONLY_STATE'],
		before: `import { useEffect, useReducer } from 'octane';
import { store } from './store';

export function Count() @{
	const [, forceUpdate] = useReducer((x: number) => x + 1, 0);
	useEffect(() => store.subscribe(() => forceUpdate()));
	<span>{String(store.get())}</span>
}
`,
		after: `import { useSyncExternalStore } from 'octane';
import { store } from './store';

export function Count() @{
	const count = useSyncExternalStore(store.subscribe, store.get, store.get);
	<span>{String(count)}</span>
}
`,
		note: '`useSyncExternalStore` re-checks the snapshot after commit, so a change between render and subscription is not lost.',
	},
	{
		id: 'trusted-html',
		title: 'Render trusted HTML',
		react: 'dangerouslySetInnerHTML={{ __html: html }}',
		strong: 'dangerouslySetInnerHTML={trustHTML(sanitize(html))}',
		codes: ['OCTANE_STRONG_UNTRUSTED_HTML'],
		before: `import { sanitize } from './sanitize';

export function Article({ html }: { html: string }) @{
	<article dangerouslySetInnerHTML={{ __html: sanitize(html) }} />
}
`,
		after: `import { trustHTML } from 'octane';
import { sanitize } from './sanitize';

export function Article({ html }: { html: string }) @{
	<article dangerouslySetInnerHTML={trustHTML(sanitize(html))} />
}
`,
		note: '`trustHTML` marks the value as trusted; it does not sanitize. Call it only on sanitized or already trusted HTML.',
	},
	{
		id: 'wrong-renderer-hook',
		title: 'Import hooks from Octane in Octane templates',
		react: "import { useState } from 'react';",
		strong: "import { useState } from 'octane';",
		codes: ['OCTANE_STRONG_WRONG_RENDERER_HOOK'],
		before: `import { useState } from 'react';

export function Counter() @{
	const [count, setCount] = useState(0);
	<button onClick={() => setCount(count + 1)}>{String(count)}</button>
}
`,
		after: `import { useState } from 'octane';

export function Counter() @{
	const [count, setCount] = useState(0);
	<button onClick={() => setCount(count + 1)}>{String(count)}</button>
}
`,
		note: 'An Octane template renders under Octane’s dispatcher, not React’s, so calling a hook imported from `react` fails at mount time.',
	},
	{
		id: 'try-error-boundary',
		title: 'Catch child render errors with an error boundary',
		react: 'try { return <Child />; } catch { return <p>Error</p>; }',
		strong: '@try { <Child /> } @catch (error) { <p>Error</p> }',
		codes: ['OCTANE_STRONG_TRY_JSX'],
		before: `export function Panel({ Child }: { Child: () => any }) @{
	let content: any;
	try {
		content = <Child />;
	} catch {
		content = <p>Failed</p>;
	}
	<div>{content}</div>
}
`,
		after: `export function Panel({ Child }: { Child: () => any }) @{
	<div>
		@try {
			<Child />
		} @catch {
			<p>Failed</p>
		}
	</div>
}
`,
		note: 'Evaluating `<Child />` only constructs a descriptor; child rendering happens later, so a JavaScript `try`/`catch` never catches errors thrown inside `Child`.',
	},
	{
		id: 'derived-write',
		title: 'Compute derived values without writing inside derived$',
		react:
			'const doubled$ = derived$(() => { other$.set(count$.get()); return count$.get() * 2; });',
		strong: 'const doubled$ = derived$(() => count$.get() * 2);',
		codes: ['OCTANE_STRONG_DERIVED_WRITE'],
		before: `import { derived$, signal$ } from 'octane/signals';

const count$ = signal$(0);
const last$ = signal$(0);
export const doubled$ = derived$(() => {
	const next = count$.get() * 2;
	last$.set(next);
	return next;
});
`,
		after: `import { derived$, signal$ } from 'octane/signals';

const count$ = signal$(0);
export const doubled$ = derived$(() => count$.get() * 2);
`,
		note: 'Writing a signal inside `derived$` throws `SignalWriteError` (error 152) at runtime, and mutating component state or the DOM turns a pure derivation into a side effect. Return the derived value and move writes to an `action$`, event handler, or effect.',
	},
	{
		id: 'logical-jsx',
		title: 'Conditionally render template markup with @if',
		react: '<div>{count && <Badge count={count} />}</div>',
		strong: '<div>@if (count) { <Badge count={count} /> }</div>',
		codes: ['OCTANE_STRONG_LOGICAL_JSX'],
		before: `function Badge({ count }: { count: number }) @{
	<span>{String(count)}</span>
}

export function Counter({ count }: { count: number }) @{
	<div>{count && <Badge count={count} />}</div>
}
`,
		after: `function Badge({ count }: { count: number }) @{
	<span>{String(count)}</span>
}

export function Counter({ count }: { count: number }) @{
	<div>@if (count) { <Badge count={count} /> }</div>
}
`,
		note: '`{count && <Badge />}` renders `"0"` when `count` is `0` and `"NaN"` when it is `NaN`. `@if` compiles to a template branch and renders nothing for any falsy condition. `octane analyze --fix` applies this rewrite unless it could change what a component receives as `children` or how long a hook keeps its state.',
	},
	{
		id: 'local-reassignment',
		title: 'Keep mutable state across renders',
		react: 'let open = false; <button onClick={() => (open = !open)} />',
		strong:
			'const [open, setOpen] = useState(false); <button onClick={() => setOpen((v) => !v)} />',
		codes: ['OCTANE_STRONG_LOCAL_REASSIGNMENT'],
		before: `export function Disclosure() @{
	let open = false;
	<div>
		<button onClick={() => (open = !open)}>Toggle</button>
		@if (open) {
			<p>Details</p>
		}
	</div>
}
`,
		after: `import { useState } from 'octane';

export function Disclosure() @{
	const [open, setOpen] = useState(false);
	<div>
		<button onClick={() => setOpen((current) => !current)}>Toggle</button>
		@if (open) {
			<p>Details</p>
		}
	</div>
}
`,
		note: 'Reassigning a component-local `let` or `var` after render does not trigger a re-render, and the next render resets it. Use `useState` or `useSignal$` when rendering reads the value, or `useRef` when only events and effects read it.',
	},
];
