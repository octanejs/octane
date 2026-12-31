# @octanejs/mcp-server

## 0.6.4

### Patch Changes

- 86a91c8: Start the server when it is run through npx on Linux and macOS. The start check did not follow the symlink that npm puts in `node_modules/.bin` there, so the server ended at once without a message.
- Updated dependencies [232dc0f]
- Updated dependencies [21b904c]
- Updated dependencies [504db5b]
- Updated dependencies [0195f7f]
- Updated dependencies [da1fea7]
- Updated dependencies [781feaa]
- Updated dependencies [fe07b80]
- Updated dependencies [ad34df0]
  - @octanejs/cli@0.5.1

## 0.6.3

### Patch Changes

- Updated dependencies [e940942]
- Updated dependencies [b145de1]
  - @octanejs/cli@0.5.0

## 0.6.2

### Patch Changes

- aa0869e: Outside the Octane monorepo, the server's initialization instructions now also tell agents to typecheck with `tsrx-tsc` and call `octane_doctor` with scope `changed` before reporting a change done. Hosts that defer tool loading show an agent only tool names, so an agent that never calls `octane_engineering_plan` did not see these checks. `octane_doctor` now rejects arguments it does not define, such as `cwd` or `root` for `projectRoot`, instead of dropping them and checking the server's working directory. The `@modelcontextprotocol/sdk` floor rises from `^1.21.0` to `^1.23.0`: SDK 1.21 and 1.22 cannot read the server's zod 4 schemas, so every tool call failed on them.

## 0.6.1

### Patch Changes

- af32117: `octane_engineering_plan` and the `build-octane-software` skill now tell application and library work to typecheck with `tsrx-tsc`, through the project's `typecheck` script when it runs `tsrx-tsc`. Plain `tsc` cannot read `.tsrx`: it reports `.tsrx` imports as missing modules and checks none of their types. Inside the Octane monorepo, every plan's validation commands now include a typecheck: `pnpm typecheck:files` with the changed paths when the full `pnpm typecheck` is not already listed. `octane_validate_plan` leaves out paths that no longer exist, which the script would reject.
- 8e860a4: Explain how to replace a timer that copies a scalar into state with
  `useDebouncedValue` in the Strong migration guide and recipe catalog.

## 0.6.0

### Minor Changes

- d25e2cc: Add an `octane_doctor` tool that runs `octane doctor --json` on the project and returns its report, so an agent can check its change without installing `@octanejs/cli`. `scope` is `changed` by default and takes a `base`. `octane_engineering_plan` now asks application and library work to run it before handoff. The `octane-doctor` skill calls the tool first, and its command-line fallback is `npx @octanejs/cli doctor`, because the `octane` package installs no `octane` command.

## 0.5.1

### Patch Changes

- 64fae12: The `octane-doctor` skill tells an agent that when `scope.baseKind` is `HEAD` its commits are not checked, and to run again with `--base` and the commit the task started from.

## 0.5.0

### Minor Changes

- 9fcbff2: Add the "Move to module worker" action. Where the development long-task warning
  says a worker helps a slow handler, effect or render in a Strong module, the
  `octane_move_to_worker` MCP tool, or `moveToWorker` from `octane/compiler` in an
  editor, moves that work into an export of the file's `module worker` block and
  calls it in its place. A handler reads its event fields and calls
  `preventDefault()` before the call and keeps only its latest call's result; an
  effect aborts its call from its cleanup; a `useMemo` callback or render region
  reads the result with `use()`. Where a worker would not help, it returns the
  warning's verdict and changes nothing.

### Patch Changes

- 117a556: Accept `runtime-object-shapes` as a benchmark suite, the runner's untimed V8 fast-properties gate for the native-read witness record.

## 0.4.2

### Patch Changes

- ba68452: Time event handlers, effects, effect cleanups and component renders in
  development, and warn about long tasks.

  A development build now measures the main-thread self time of each delegated
  event handler, effect body and cleanup, and component render: its own time, less
  the timed calls nested in it. A call over 50 ms, the Long Tasks API threshold,
  logs one console warning per call site, naming the handler's element, the effect
  hook or the component, with its source location. The warning is silent when
  `NODE_ENV` is `test`, and production builds contain none of this code.

  Profile builds also keep the times per call site, with each effect located at
  its own line: `profiler.timings()` returns calls, total and maximum self time,
  calls over 16 ms and calls over 50 ms. The DevTools Profiler tab lists the
  slowest call sites, and the agent driver's `perf()` (the MCP `octane_app_perf`
  tool) reports them since its previous call.
- 26160c0: Add the `octane-doctor` skill. It tells an agent to run `octane doctor --scope changed` before finishing a change, fix what the change introduced from each finding's fix text and docs link, and keep the score from dropping without editing unrelated code, adding `"use strong"`, or adding suppressions. `build-octane-software` now ends by pointing at it.

## 0.4.1

### Patch Changes

- ce94c74: Fix three reports of the MCP agent driver. `octane_app_hydration` now names the component that rendered a mismatch. Before, it named the dev HMR wrapper (`wrapper`) of an exported component, the parent of a hookless child, or a generated body such as `__then$3` for a mismatch inside `@if`, `@try` or `<Suspense>`, and an attribute or markup mismatch had no `source`. `octane_app_state` reports a `derived$` or `query$` whose inputs changed since it last ran as `stale`, where it showed the old value as `ready`. `octane_app_tree` puts its source locations in a second YAML document with quoted entries, so the whole output parses as YAML. The devtools hook's `sourceFor()` no longer throws when a component's `displayName` getter throws; that component is named `Unknown`.

## 0.4.0

### Minor Changes

- d8c26f6: Extend the MCP agent driver (`@octanejs/mcp-server`) and runtime devtools hook (`octane/agent`, `__OCTANE_DEVTOOLS__`) with:

  - `.tsrx` source locations (`file:line` and owning components) in `octane_app_tree` (via `sourceFor`).
  - Active signal keys, kinds (`signal$`, `derived$`, `query$`), status, and values in `octane_app_state` (via `__OCTANE_DEVTOOLS__.getSignals()`).
  - Per-component render count deltas and DOM mutation counts since the last call via `octane_app_perf` (reading from `__OCTANE_PROFILER__`).
  - Structured hydration mismatch reports (`kind`, `component`, `expected`, `actual`, `source`, `message`) via `octane_app_hydration` (reading from `__OCTANE_DEVTOOLS__.getHydrationMismatches()`).

### Patch Changes

- d46ad90: Strong mode reports signal writes (`.set()`), component state/reducer updates, and DOM writes inside `derived$` computations at compile time (`OCTANE_STRONG_DERIVED_WRITE`), whether the `derived$` is declared at module scope, in a store factory, or inside a component. Async `derived$` loaders awaiting `fetch` or `module server` functions and writes in `action$` or event handlers remain valid.
- 77c4f90: Strong mode rejects a static `id` on an element that every row of an `@for` renders (`OCTANE_STRONG_FOR_STATIC_ID`). Such a list puts duplicate IDs in the document, and a label or ARIA attribute that points at one finds only the first row. Call `useId()` in the row, or derive the ID from the row's key.

  Strong mode also checks code in an `@for` row that depends on the item, such as `{item ? ref.current : null}`. It treated the item as always `undefined` and skipped that code.
- f77b289: Strong mode rejects reassigning a component-local or hook-local `let` or `var` after render (`OCTANE_STRONG_LOCAL_REASSIGNMENT`) — in event handlers, effects, cleanups, ref callbacks, timers, microtasks, promise callbacks, or after an `await`. Reassignment during render, in synchronous render callbacks (known array methods, IIFEs), and on locals declared inside the callback itself remains valid.
- 0d2386b: `octane analyze --fix` no longer rewrites `{cond && <X />}` to `@if` where that changes behavior: when the JSX contains a component with children or calls a hook, or when the `&&` is directly inside a component. `OCTANE_STRONG_LOGICAL_JSX` still reports these, and the change is left to you. After `&&` a component receives its children as a value, a string or an element, and a hook belongs to the enclosing component. In an `@if` arm the component receives a render block, and the hook's state ends when the arm hides.
- 9ec0f43: Strong mode rejects `{cond && <JSX>}` in `.tsrx` template children (`OCTANE_STRONG_LOGICAL_JSX`) in favor of `@if` and attaches a deterministic `--fix` suggestion. Using `@if` routes conditional markup through compiled template branches and prevents falsy numbers like `0` or `NaN` from leaking as text. The React codemod also wraps unproven `&&` JSX guards in Strong migrations with `@{ const child = ...; <>{child}</> }` so numeric children, single evaluation, and TypeScript narrowing are preserved.
- 3b6ecc2: Add Strong mode compiler diagnostics for renderer-mismatched hook imports (`OCTANE_STRONG_WRONG_RENDERER_HOOK`), prop mutation during render (`OCTANE_STRONG_RENDER_PROP_MUTATION`), module-level variable writes during render (`OCTANE_STRONG_RENDER_MODULE_STATE_WRITE`), conditional or post-early-return hooks in React mode (`OCTANE_STRONG_REACT_HOOK_ORDER`), missing captured values in explicit `useMemo` dependency arrays (`OCTANE_STRONG_EXPLICIT_DEPENDENCIES`), component definitions created during render (`OCTANE_STRONG_NESTED_COMPONENT`), and JSX created inside a JavaScript `try/catch` during render (`OCTANE_STRONG_TRY_JSX`), update the CLI and MCP Strong diagnostic catalogs and migration skill, and align `@octanejs/remix-router` and `@octanejs/tanstack-router` Strong modules with the new checks.

## 0.3.17

### Patch Changes

- 6cdd6a0: Expose the base-ui-components benchmark through the MCP benchmark tool.
- b4a5a99: Strong mode no longer lets a deferral hide a state update or signal write from
  the effect setup check. Effect setup and callback refs now report
  `OCTANE_STRONG_EFFECT_STATE_UPDATE` and `OCTANE_STRONG_REF_STATE_UPDATE` for a
  write in a callback they schedule with `setTimeout` at any delay,
  `requestAnimationFrame`, or `requestIdleCallback`, as they already did for
  `queueMicrotask` and a zero-delay `setTimeout`. This covers `window.` and bound or
  destructured aliases, nested frames, and self-rescheduling timer and frame loops.
  The diagnostics now point the write at the event handler that causes the change,
  or the reducer or transition that handler starts, which also starts any delay.
  `setInterval` callbacks and timers scheduled from an event handler are unchanged.
- 7d026c4: Strong mode now accepts `flushSync` where it does its job: in event handlers, interval and external subscription callbacks, and pending promise callbacks, where later code in the same task must observe an update. It no longer reports `OCTANE_STRONG_COMPAT_IMPORT` for a `flushSync` import or namespace access. `unstable_batchedUpdates` and `StrictMode` are still compatibility imports.

  The new `OCTANE_STRONG_FLUSH_SYNC` error reports a `flushSync` call that runs during render, including in updaters, reducers, and render callbacks, or in effect setup or cleanup or a callback ref. These are the places where the runtime already reports the call in development. Callbacks that setup defers with `startTransition`, `queueMicrotask`, `Promise.resolve().then`, `setTimeout`, `requestAnimationFrame`, or `requestIdleCallback` count as setup, as they do for state updates. The check follows local helpers, aliases, and Effect Events.

  Updates inside a `flushSync` callback are checked as if the callback ran where `flushSync` is called. A continuation of pending work in an effect therefore still needs the cleanup proof that `OCTANE_STRONG_EFFECT_DATA_FETCH` asks for, and the callback cannot hide it. Compiled output does not change.

## 0.3.16

### Patch Changes

- 26cfcb9: Strong mode treats a signal write as a state update. `.set()` on a handle whose
  name ends in `$` now reports the same diagnostics as a state setter call: during
  render (`OCTANE_STRONG_RENDER_STATE_UPDATE`), synchronously in effect setup or a
  callback ref (`OCTANE_STRONG_EFFECT_STATE_UPDATE`, `OCTANE_STRONG_REF_STATE_UPDATE`),
  inside a state or signal updater (`OCTANE_STRONG_IMPURE_UPDATER`), and after a
  request an effect starts without cleanup (`OCTANE_STRONG_EFFECT_DATA_FETCH`). A
  module function that writes a signal is checked only where a component or hook
  calls it while rendering, so actions called from event handlers stay valid.

## 0.3.15

### Patch Changes

- e036eff: Accept `chat-switching` in the benchmark runner tool.

## 0.3.14

### Patch Changes

- 8a8df44: Accept `router-data` as a benchmark suite, the runner's new suite that drives data routers (Octane, React Router, TanStack Router, SvelteKit) through nested loaders, preload, search, mutation and cached back navigations.

## 0.3.13

### Patch Changes

- 4ebd92d: Accept `alien-signals-upstream` as a benchmark suite, the runner's new suite that runs alien-signals' own benchmarks against the signal engine.

## 0.3.12

### Patch Changes

- 7a917ac: Add an agent driver. `@octanejs/mcp-server` gains nine `octane_app_*` tools that drive one page of an Octane app's Vite development server in Chromium: open it, read its accessibility tree and component state, tap and type, move its clock, screenshot it and read its logs. The page loads the new `octane/agent` entry ahead of the app's own scripts, so `octane/testing`'s test clock owns the runtime's time from boot and nothing moves between two operations until the agent advances, steps a frame or settles the clock. Playwright is an optional peer dependency, needed only by these tools.

## 0.3.11

### Patch Changes

- ad6cb45: The benchmark tool accepts the new `layout-churn` suite.
- 283ba08: Map `@tanstack/react-store` and `@tanstack/ai-react` to the official TanStack adapters `@tanstack/octane-store` and `@tanstack/ai-octane`.
- 3378352: Strong mode reports `OCTANE_STRONG_READ_ONLY_STATE` when a declaration takes a
  `useState` value and discards its setter. Derive render values from their inputs
  and use `useRef` or `useLazyRef` for values kept for events or effects. The TanStack
  Devtools binding now keeps its imperative instance in a lazy ref.

## 0.3.10

### Patch Changes

- a222919: Map `@legendapp/list/react` to `@octanejs/legendapp-list` in the binding catalog, so `@octanejs/codemod` rewrites its imports to the binding instead of reporting the package as unported.
- 0c8ec2f: Map `@pierre/diffs/react` to `@octanejs/pierre-diffs` in the binding catalog, so `@octanejs/codemod` rewrites `@pierre/diffs/react` imports to the binding and leaves the other `@pierre/diffs` entries as they are.
- 134d36c: Map `@pierre/trees/react` to `@octanejs/pierre-trees` in the binding catalog, so `@octanejs/codemod` rewrites `@pierre/trees/react` imports to the binding and leaves `@pierre/trees` imports in place.

## 0.3.9

### Patch Changes

- 0bdbad9: Map `@daypicker/react`, react-day-picker v10's new package name, to `@octanejs/day-picker` in the binding catalog, so `@octanejs/codemod` rewrites its imports to the binding.

## 0.3.8

### Patch Changes

- 2b78b6b: Map `@effect/atom-react` to `@octanejs/effect-atom` in the binding catalog, so `@octanejs/codemod` rewrites `@effect/atom-react` imports to the binding.

## 0.3.7

### Patch Changes

- d6f5536: Add Octane ports of the legacy dnd kit API, one package per upstream package: `@octanejs/dnd-kit-core` (`@dnd-kit/core` 6.3.1), `@octanejs/dnd-kit-sortable` (`@dnd-kit/sortable` 10.0.0), `@octanejs/dnd-kit-modifiers` (`@dnd-kit/modifiers` 9.0.0), `@octanejs/dnd-kit-utilities` (`@dnd-kit/utilities` 3.2.2), and `@octanejs/dnd-kit-accessibility` (`@dnd-kit/accessibility` 3.1.1). They cover `DndContext`, `DragOverlay`, `useDraggable`/`useDroppable`, the sensors and collision algorithms, `SortableContext`/`useSortable` with the sorting strategies and `arrayMove`, the `restrictTo*` and snap modifiers, and the `CSS`/DOM helpers. One difference from React: sensor activator handlers receive the native DOM event, because Octane has no synthetic events.

  The binding catalog maps each `@dnd-kit/*` package to its port, so `@octanejs/codemod` and `octane bindings` resolve them.
- 4fc96cf: Add `@octanejs/hot-toast`, an Octane port of `react-hot-toast` 2.6.1: the `toast` API and
  every variant, `Toaster`, `ToastBar`, `ToastIcon`, the icon components, `useToaster`,
  `useToasterStore`, `resolveValue` and the `/headless` entry. The binding catalog now maps
  `react-hot-toast` to it, so `@octanejs/codemod` rewrites `react-hot-toast` imports to the
  binding instead of reporting a package with no binding.
- 58ddff8: Map `next-themes` to `@octanejs/next-themes` in the binding catalog, so `@octanejs/codemod` rewrites `next-themes` imports to the binding.
- 1e143d7: Guide authors through measuring streamed interactions and checking repeated updates across owner replacement.
- b4e303d: Ship TypeScript declarations for the CLI, React codemod and MCP server, including their public subpath exports.
- 86cf9cb: The React bridge names `@octanejs/use-sync-external-store` as the binding for
  `use-sync-external-store`.

## 0.3.6

### Patch Changes

- 5e63f5e: Expose the defect-resolution skill to agents working in the Octane repository.

## 0.3.5

### Patch Changes

- 479118f: Compile direct inline `@{ ... }` component props in Strong DOM templates as render-only bodies, without authored arrow wrappers or element descriptors. Preserve narrow dependencies for simple captured leaves, and keep setup, context, state, and cleanup owned by each receiving insertion. Ordinary JSX and blocks in other value positions retain their descriptor behavior.

  Expose the `render-values` benchmark through the MCP benchmark tool.
- 55139ec: Strong mode now compiles only `.tsrx`, `.ts`, and `.js` modules. A `.tsx` or `.jsx` module reports `OCTANE_STRONG_TSX_MODULE` when its own `"use strong"` directive or the application's `compiler.strong` setting reaches it, because its JSX lowers to element descriptors that render through the generic descriptor renderer instead of compiled templates. Rename the module to `.tsrx` and write its markup as template JSX, with keyed `@for` blocks in place of `.map()` lists. A module without JSX can stay `.ts` or `.js`, where `root.render(App, props)` renders an entry point. Installed dependencies keep their own mode.

  `OCTANE_STRONG_ELEMENT_API` now applies to every Strong module. `collectDiagnostics` and `octane analyze --strong-preview` still list a `.tsx` module's other Strong findings next to the new code, so the conversion's remaining work shows up at once. The Strong migration recipes, the MCP server's recipes and skills, and the docs examples are written as `.tsrx`.

## 0.3.4

### Patch Changes

- 3d5994c: Keep Strong-mode ref arrays and immutable object/array props stable when their
  inputs are unchanged, including object literals assigned to a local before
  being passed to a component. Local values used during setup or captured by
  callbacks keep their ordinary JavaScript lifetime. Allow `useMemo` and
  `useCallback` in Strong mode with inferred, explicit, or null dependencies so
  authors can choose when to recompute a value or recreate a callback.

## 0.3.3

### Patch Changes

- 384b600: Map `@tanstack/react-pacer`, `@tanstack/react-hotkeys`, and `@tanstack/react-table` to the official TanStack adapters `@tanstack/octane-pacer`, `@tanstack/octane-hotkeys`, and `@tanstack/octane-table`.

## 0.3.2

### Patch Changes

- 0a8c27c: Expose the `concise-code` maintainer skill through `octane_skill` when the MCP
  server runs against an Octane repository checkout.
- 3557100: The `migrate-to-strong` skill now tells you to typecheck with `tsrx-tsc`, the
  command the `typecheck` script from `octane init` runs. It used to name
  `octane-tsc`, a tool that exists only inside the Octane repository.
- 40fdefd: Expose the `perf-review` maintainer skill through `octane_skill` when the MCP
  server runs against an Octane repository checkout.
- 7540c35: Register the TanStack Query Devtools binding in the MCP React-package bridge and keep its published binding catalog complete.

## 0.3.1

### Patch Changes

- 62e6448: Fix Strong mode rejecting effect setup that reads or writes a ref's `current`
  or calls a state getter. Neither is an effect dependency: a ref holds a value
  the effect uses without re-running, and a getter reads the latest state without
  subscribing. Strong mode reported both as `OCTANE_STRONG_EFFECT_HIDDEN_DEPENDENCY`,
  so previous-value refs, ref counters, a `Map` of callback-ref elements, a
  `useLazyRef` store, and `getCount()` failed to compile in `useEffect`,
  `useLayoutEffect`, and `useInsertionEffect` setup. They now compile as they do
  in React. The diagnostic still reports a reassigned module variable read in
  effect setup, and render-time ref reads and writes and state getter calls stay
  errors.

## 0.3.0

### Minor Changes

- 6651f44: Add the `octane_strong_explain` tool and the `migrate-to-strong` skill. Given an `OCTANE_STRONG_*` code, in full or without its prefix and in any case, the tool returns what the diagnostic detects, its replacement, its docs URL, and before/after recipes for the React idiom it rejects. Given a recipe id such as `lazy-ref`, it returns that recipe, and with no arguments it returns the index of codes and recipes. An unknown code returns an error that lists the closest codes. The skill walks an agent through migrating a module or app to Strong mode, from `octane analyze --strong-preview` to the coverage baseline, and lists the changes that only hide a diagnostic. Bridge reports now name the Strong mode replacement for `useRef`, `useLayoutEffect`, `useMemo`, and `useCallback`. The new `@octanejs/mcp-server/strong` export serves the same explanations to other hosts.

### Patch Changes

- 6651f44: Strong mode now rejects a synchronous state update in a host element's callback ref with `OCTANE_STRONG_REF_STATE_UPDATE`. Octane calls a callback ref while the element commits, before paint, so the check follows the effect setup rules. It covers inline and local functions, a state setter passed as the ref, and functions in a `ref={[...]}` list. When the callback copies a DOM measurement into state, the error names `useLayoutSnapshot`. Updates the ref defers to `requestAnimationFrame`, a timer with a positive delay, or an observer or event listener stay legal, and a component's `ref` prop is not checked. `octane explain` and the MCP server's `octane_strong_explain` describe the new code and its migration recipe.

## 0.2.35

### Patch Changes

- 1c44df5: Require Strong effect cleanup to actually cancel or ignore asynchronous state updates. `OCTANE_STRONG_EFFECT_DATA_FETCH` now covers any state update after an `await` or in a `.then`, `.catch`, or `.finally` callback of effect-owned work, not only `fetch`. The returned cleanup must abort an `AbortController` whose `signal` reaches the request, or assign a flag declared in the effect that guards the update after the last `await`. Empty, opaque, and unconnected cleanups, component- or module-scoped flags, and ref flags are errors. Compatibility modules and emitted code are unchanged.
- f151614: Add `OCTANE_STRONG_EFFECT_HIDDEN_DEPENDENCY`. Strong effect setup may no longer call a state getter, read `current` from a value ref, or read a reassigned module `let` or `var`, because none of them is an inferred dependency. Refs attached with `ref=` or passed to a call, component, or hook remain readable, and reads in cleanup, deferred callbacks, and `useEffectEvent` callbacks remain valid. Compatibility modules and emitted code are unchanged.
- f151614: Add `OCTANE_STRONG_EFFECT_RESOURCE_LEAK`. Platform resources acquired in Strong effect setup must be released by the returned cleanup: event listeners on browser targets, `matchMedia` lists, attached elements, and connections (by matching `removeEventListener` or an aborted signal), `on<event>` handler properties, intervals and self-rescheduling timers, `ResizeObserver`, `IntersectionObserver`, `MutationObserver`, and `PerformanceObserver`, `WebSocket`, `EventSource`, and `BroadcastChannel`, and geolocation watches. User objects' subscriptions stay legal. Compatibility modules and emitted code are unchanged.
- 1c44df5: Close zero-delay and custom-hook bypasses of Strong's synchronous effect update check. `OCTANE_STRONG_EFFECT_STATE_UPDATE` now treats callbacks that run before the next paint as effect setup: `startTransition`, a `useTransition` start function, `queueMicrotask`, `.then`/`.catch`/`.finally` on `Promise.resolve(value)` or `Promise.reject()`, `setTimeout` without a positive delay, and code after an `await` that resumes without waiting on any path, such as `await null` or `await (flag ? load() : null)`. It also follows state tuples, updaters, callbacks, and `useTransition` tuples and start functions returned by same-module custom hooks, giving each hook call its own state, in `.tsrx`, `.tsx`, and plain TypeScript modules. `requestAnimationFrame`, timers with a positive delay, and external subscription callbacks remain event-driven. Compatibility modules and emitted code are unchanged.

## 0.2.34

### Patch Changes

- 45ee943: Include the headless BlockNote binding in the maintained React-to-Octane package catalog.

## 0.2.33

### Patch Changes

- 3f43780: Avoid quadratic option copying when preparing controlled multi-select updates for View Transitions, while preserving native selection behavior and commit isolation.

  Expose the controlled select projection benchmark through the MCP benchmark tool.

## 0.2.32

### Patch Changes

- 3a859dd: Specialize DOM binding child programs for explicitly fixed primitive props so unused presentation branches do not ship. Caller propagation is opt-in through `domBindingFixedProps`; default child requests remain generic and shared. Dynamic values, literal defaults, DOM adoption, and renderer hydration handoff retain their existing behavior.

  Expose the fixed-prop binding benchmark in the MCP benchmark tool alongside the unified runner.

## 0.2.31

### Patch Changes

- 5ead1ff: Expose the conversation-streaming benchmark through the MCP benchmark command.

## 0.2.30

### Patch Changes

- ede01de: Accept native signal handles in DOM styles, including individual CSS properties and whole style values. Direct template styles update without rerunning component setup, and preserve signal cleanup, Suspense, server rendering, and hydration. Export `SignalCSSProperties` for signal-aware style objects while keeping `CSSProperties` compatible with ordinary CSS consumers.

  Keep binding CSS compatibility aliases pointed at plain `CSSProperties` when their layout helpers consume ordinary CSS values.

  Expose the signal style regression benchmark through the MCP benchmark tool.
- cece195: Reuse unchanged populated SSR replay snapshots and pending streaming settlement
  recorders across retry waves. Preserve metadata rollback, promise identity,
  cancellation, and request cleanup. Add the SSR replay and streaming benchmark
  suite to repository automation.
- 248af4e: Expose the client hot-path benchmark suite through repository automation, with
  deterministic branch hydration-lookup and descriptor-key work guards.
- 7d4dc4f: Reduce universal renderer prop-shape churn, materialization allocations, repeated feature scans, and unnecessary compact-list traversal while preserving keyed identity, transactional callbacks, and transport contracts. Expose the universal measurement suites through MCP.
- Reduce repeated runtime work on the client and server. Empty descriptor hosts skip
  child-list scratch arrays, passive-effect batches reuse their scheduling callback,
  and identical server styles reuse their records and replay snapshots.

  Expose the runtime-style-dedup, empty-host-children, and passive-scheduling
  benchmark suites through the MCP benchmark tool.
- 13604b9: Avoid temporary boundary-collection copies during streaming SSR completion,
  error and abort scans, and reuse immutable CSS/head snapshots for completed
  boundaries. Extend the benchmark catalog with the final SSR and client coverage
  investigations from the runtime performance audit.
- 527358c: Complete the remaining Strong compiler checks for fetch-driven effects, effect chains, prop-derived initial state, explicit and null dependencies, manual memo hooks, JSX list mapping, index keys, suppression props, trusted HTML, and compatibility imports. Preserve equivalent dependency arrays as hints and report them without failing strict CLI analysis. Add compiler-owned declaration caching for Strong authoring, the `trustHTML`/`TrustedHTML` API, and nominal Strong JSX types while preserving compatibility modules.

  Strong opt-in intentionally changes generated code for eligible hook-input declarations: their identities are cached in development and production until inferred inputs change. It also normalizes proven built-in hook aliases and infers dependencies for unshadowed `undefined` placeholders. This applies to both the directive and the global `strong: true` option. Ordinary callbacks and mutable values retain their authored evaluation and lifetime. The keyed `@for` migration applies to `.tsrx`; keyed JSX mapping remains supported in `.tsx`.

  CLI JSON reports include the hint count even when it is zero, and MDX diagnostic types represent errors, warnings, and hints.

  The eager prop-state check covers both `useState(value)` and `useReducer(reducer, value)`. A lazy state initializer or explicit third reducer initializer declares a deliberate initial capture. Subscription and timer callbacks keep their event-driven semantics and are excluded from effect-chain writes.
- 777cef3: Align ViewTransition with React 19.3: fix activation classes, type maps, authored
  style restoration, mutation and layout detection, nested sharing, instance refs,
  and callback cleanup at animation finish. Forward native transition types, keep
  unanimated controls interactive, and wait for relevant resources and navigation.
  Animate streamed Suspense reveals with coordinated hydration and client updates.

  Prepare ViewTransition renders with staged DOM commits so snapshot activation uses the finished boundary props while preserving existing node identity and committed lifecycle visibility.

  Keep ordinary DOM operations on an inline native receiver path to avoid per-node staging helper calls when no ViewTransition is active.

  Skip inactive staging calls during effect and scope cleanup, including Activity and Suspense deactivation after a ViewTransition has completed.

  Add opt-in `scope="element"` boundaries with local names and pseudo-element handles,
  independent sibling and nested animations, coordinated streamed reveals, and
  normal DOM commits when native element transitions are unavailable.

  Expose the ViewTransition bundle and native-work benchmark through the MCP benchmark tools.

## 0.2.29

### Patch Changes

- fdb790a: Keep nested scoped JSX responsive to context changes, isolate hooks and memo caches across independently compiled render bodies, and invalidate stale output when lazy bodies change. Preserve component ownership across mixed compilation modes. Expose the production body-ownership benchmark through MCP.
- 8e5ca22: Preserve accepted scoped descriptor children when Providers change host/component child shapes. Reuse known descriptor event names and reduce delegation arrays, child traversal, redundant persistent host writes, repeated form source resolution, and select option reads while preserving live DOM, event, and form-control behavior. Expose the descriptor-renderer benchmark suite through the MCP server.
- ade5be8: Reduce compiler-generated handler, branch capture, and server rendering overhead while preserving event, branch, and SSR evaluation semantics.

  Expose the compiler-output benchmark suite through the MCP benchmark tool.

- 1e12db7: Reduce hook path resolution, optional-argument handling, state getter lookups, and warm-plan bookkeeping. Reuse external-store subscription dependencies when the subscriber is unchanged. Add deterministic Hooks performance diagnostics to the benchmark catalog.
- 6284156: Reduce scheduler batch bookkeeping and skip ref sorting for sibling-only attachment queues, preserving update ordering, effect lifecycle checks, and render-loop limits. Expose deterministic scheduling benchmarks through the MCP benchmark catalog.
- 3c1cc55: Restore enumerable symbol values when a root render suspends and preserve keyed
  row state when an urgent update shares a batch with a suspended removal. Reduce row
  input and retirement bookkeeping, and reuse the live DOM value already read
  when journaling descriptor text updates. Expose the root transaction benchmark
  suite through the MCP server.
- 8a45222: Reduce DOM attribute, spread-prop, template mounting, metadata, and delegated-event work while preserving hydration, rollback, native event descriptors, and custom-element connection behavior.

  Expose the DOM attribute, template mount, and spread host benchmark suites through the MCP benchmark tool.

## 0.2.28

### Patch Changes

- 432b25b: Expose the update-bindings skill in repository mode and route binding maintenance by source ownership, preserving direct upstream imports and copied-code evidence requirements.

## 0.2.27

### Patch Changes

- de3f2e6: Index universal owner drafts only when a render reads an earlier owner's hook or ref, preserving fast reads of the newest draft and the latest draft after retries.
  Expose the new universal draft lookup benchmark in the MCP suite catalog.
- 3606d04: Keep distinct client and server `memo()` wrappers on stable property shapes while preserving live defaults and static-hoisting behavior.
  Expose the memo wrapper shape benchmark in the MCP suite catalog.
- 1c28da5: Keep scoped JSX element and value descriptors on stable property shapes while preserving deferred children, cloning, and server rendering behavior.
  Expose the scoped descriptor benchmark in the MCP suite catalog.
- 1298a69: Reject known ambient browser-state reads during Strong renders with `OCTANE_STRONG_RENDER_AMBIENT_READ`, including browser handle aliases and `globalThis` property reads outside known standard language builtins. Preserve shadowing, events, effects, external-store snapshot callbacks, and lazy state initialization, and document how to render subscribed snapshots safely across server and client.
- 856febc: Reject render-time reads of reassigned module-scope `let` and `var` bindings in Strong modules with source-located diagnostics. Keep compatibility modules and event, effect, and deferred reads unchanged, and document the snapshot-safe alternative.
- 236d4b5: Reject render-time reads of `useRef.current` in Strong modules with a source-located diagnostic, while retaining event and effect reads and compatibility-mode behavior. Document the rule in Octane's authoring guidance and MCP skill.
- a8f34fd: Reject render-time calls to known state getters from `useState`, `useReducer`, and `useLinkedState` in Strong modules, with source-located diagnostics. Keep event, effect, deferred, and compatibility-mode calls legal and document the snapshot-safe render pattern.

## 0.2.26

### Patch Changes

- 0ba4016: Reuse fresh universal owner draft collections during the first render pass instead of replacing them immediately.
  Expose the new owner-draft benchmark in the MCP benchmark suite catalog.

## 0.2.25

### Patch Changes

- 1846318: Recognize the current `@base-ui/react` package name when locating Octane's Base UI binding.

  Recognize `@base-ui/utils` as the published `@octanejs/base-ui-utils` binding.

## 0.2.24

### Patch Changes

- 44d50db: Recognize exported element-kind symbols as introspection labels during binding preflight, while continuing to reject unsupported renderer use. Register the verified octane-is binding for react-is.

## 0.2.23

### Patch Changes

- 2527340: Register the Sanity content and Thinking Orbs packages in the React-to-Octane
  binding catalog.

## 0.2.22

### Patch Changes

- 8adc693: Expose the scoped signals and native reads benchmark suites through the benchmark tool schema.

## 0.2.21

### Patch Changes

- bba4cd0: Cache small complete CSS results while mapping routes through a shared Vite
  manifest graph. Expose the accompanying client-asset benchmark through the
  Octane MCP benchmark tool.
- 3ca30fc: Cache configured root membership and the sorted language-service root list in TypeScript-backed text inference so repeated warm snapshots no longer scale with unrelated project roots, and expose the regression benchmark through the MCP benchmark runner.
- 37a8ca1: Expose the conditional JSX return compiler benchmark through the MCP benchmark
  runner.
- 922df8c: Skip manifest-cache scans for ordinary watched source changes while preserving package-manifest, full-reset, and diagnostic invalidation behavior. Expose the accompanying manifest-cache invalidation benchmark through the Octane MCP benchmark tool.
- 9dda682: Match static application routes without regular expressions and normalize each
  request method once per dispatch. Expose the accompanying router benchmark
  through the Octane MCP benchmark tool.
- 8a8afd8: Cache shared ancestry while ordering batched component updates so deeply nested render waves do not repeatedly walk the same parent chains.

  Expose the scheduler-depth benchmark through the Octane MCP benchmark tool.

- a014043: Expose the UIbench benchmark suite through the Octane MCP benchmark tool.
- 4a4996e: Treat `"use strong"` as an author assertion that every user-authored render call
  is a pure projection of immutable snapshots and witnessed inputs. Condition
  local, dynamic, ordinary hook-shaped, callback-bearing, constructed, and tagged
  call shapes without React hook-name heuristics, while preserving compiler-proven
  hook setup, compatibility-mode live receivers, and changing event captures.
  Witness callable and receiver identities alongside explicit inputs, compare
  memoized component and ordinary-list projection inputs with `Object.is`, and
  preserve optional, aliased, cyclic, function-valued, or lexically shadowed
  setup-hook paths. Add
  bounded diagnostics for detectable state-snapshot mutations, cross-row writes
  from retained keyed scopes, and impure clock or random reads, and document the
  assumptions the production memoizer trusts.

  Expose the template-call memoization benchmark through the Octane MCP benchmark
  tool.

## 0.2.20

### Patch Changes

- af0d999: Drain queued behavior-root interactions with amortized cursor compaction and
  constant-time pending-adoption bookkeeping so late modules and separately
  settling async adoptions stay linear while preserving FIFO and reentrant delivery.
  Expose the accompanying browser benchmark through the Octane MCP benchmark tool.
- 7e62361: Expose the development form-diagnostics benchmark through the MCP benchmark tool.
- 4393bea: Expose the TSrX component-graph compilation benchmark through the MCP benchmark tool.

## 0.2.19

### Patch Changes

- 7535acd: Deduplicate binding hook sub-slot derivation behind Octane's shared helper while preserving each binding's slotless and symbol-identity behavior.

## 0.2.18

### Patch Changes

- 1a99f1b: Add the deterministic React-library port workflow, preserve the previous skill-name alias, and update React rewrite classifications.
- 409682b: Expose the Activity benchmark through the MCP benchmark tool.

## 0.2.17

### Patch Changes

- 64c004a: Expose the hook-store-composition benchmark through the MCP benchmark tool.
- 922b2d4: Expose the universal external-store benchmark through the MCP benchmark tool.
- 489a886: Expose the hook-memo allocation benchmark through the MCP benchmark tool.

## 0.2.16

### Patch Changes

- 371d9f9: Register `@octanejs/alien-signals` in the MCP binding catalogs.
- b3537b4: Register `@octanejs/textarea-autosize` in the CLI and MCP migration mappings.
- 87394b4: Register `@octanejs/pdf` in the MCP binding catalogs.
- 89a3b1d: Register `@octanejs/popper` in the MCP binding catalogs.

## 0.2.15

### Patch Changes

- 677182d: Expose the deterministic minimal-import bundle reachability benchmark through
  the MCP server.
- 9374c55: Expose the SPA navigation benchmark through the Octane benchmark MCP tool.

## 0.2.14

### Patch Changes

- 7a6fba3: Expose the new `svg-dashboard` benchmark suite through the MCP server: a
  hand-rolled-SVG observability dashboard rendered byte-identically by octane,
  react, solid, and svelte fixtures, stressing path-`d`/transform churn, keyed
  reconciliation inside `<svg>`, foreignObject namespace push/pop, portal
  tooltips into an SVG overlay, and the `createElement` icon de-opt path.

## 0.2.13

### Patch Changes

- 25c82b0: Expose the deterministic minimal-import bundle reachability benchmark through
  the MCP server.

## 0.2.12

### Patch Changes

- 48e2397: Keep universal state updates proportional to their retained owner subtree: a leaf `setState` replays only its owning component, keyed-list item state and several owners updated by one event replay their nearest shared component ancestor instead of the root, updates under an idle `@try`/Suspense boundary stay scoped (active episodes and retained-hidden content still replay from the root, and a scoped render error falls back so the boundary catches it), structural updates that insert, reorder, or remove hosts commit through the scope's physical frame, compact leaf rows driven by list state update within their owning list component, and scoped commits edit the accepted listener tables in place instead of cloning them. Also avoid cloning the object driver's full instance map when preparing a small host batch, and expose the corresponding benchmark through the MCP server.

## 0.2.11

### Patch Changes

- bd8bb1b: Require Node.js 22.22.2 or newer across Octane's published packages.

  Add the `octane/compiler/register` preload for running server and SSG scripts
  directly with Node or Bun. It compiles imported `.tsrx`/`.tsx` modules and
  plain TypeScript custom hooks in server mode without a Vite build. Bun also
  targets bare `octane` imports at `octane/server` in pass-through authored source
  dependencies, including packages that manage their hook slots manually.

## 0.2.10

### Patch Changes

- f8e5a00: Port guidance now asks for the pinned upstream source and its tests. `bridge-react-package`, the `octane_bridge_react_package` plan steps, and the `octane_engineering_plan` gates for binding paths all require bridging module by module from a pinned copy of the upstream release, covering its exports rather than the demo path, running that release's own suite as the parity oracle where it ships one, and recording whatever parity cannot reach as a divergence.

## 0.2.9

### Patch Changes

- 1b3f441: Correct the React component migration guidance to use the supported TSRX switch case and default clause grammar.

## 0.2.8

### Patch Changes

- cca6ee5: Initialization instructions are now one orienting sentence plus a pointer to
  `octane_engineering_plan`, instead of a standing mandate restating the
  correctness, performance-evidence and self-review gates in every session. The
  gates are unchanged and still returned in full by that tool.

  Repo skills are read from `.rulesync/skills` rather than the deleted `.ai/skills`,
  and `octane_project_map` returns the generated `AGENTS.md`. Four tool
  descriptions were reworded from what they do to when to call them.

## 0.2.7

### Patch Changes

- 9d4b8c0: Expose the deterministic Lynx preview/IFR bundle-size suite through the
  benchmark runner tool.

## 0.2.6

### Patch Changes

- 2f2a204: Expose the Lynx list-allocation suite through the benchmark tool's validated
  suite list.
- a88f9ea: Add a Cloudflare Workers adapter for full-stack Octane apps. Vite and Rsbuild
  can now emit a Worker-targeted server bundle and a streaming module Worker for
  Workers Static Assets, with Cloudflare bindings and execution context available
  through request-scoped middleware and server-route context.

  Initialize streaming SSR token entropy on the first render so module evaluation
  remains valid in runtimes that prohibit random generation in global scope.

## 0.2.5

### Patch Changes

- 07511e4: Keep `onChange` native while adding compile-time and development-runtime text-host
  diagnostics, explicit commit intent, and correct controlled checkbox/radio
  restoration through native change. Use native `input` events for Base UI text
  controls while preserving the number field's form-facing native change commit,
  propagate authored-source diagnostics through MDX compilation and Vite, and make
  Octane's bridge tooling target React-style text-host event wiring without rewriting
  component callbacks or non-text controls.
- 693bc7b: Add always-on engineering guidance, a production-grade Octane software skill, and
  structured performance and self-review gates for coding agents.

## 0.2.4

### Patch Changes

- c4df384: Refresh the MCP server's repository knowledge to current main: `octane_benchmark` drives the unified runner (`node benchmarks/bench.mjs`) with the full 22-suite manifest, including the React-hosted island and Three renderer/size suites, and a `quick` smoke-pass option; path triage and validation planning cover the Vercel deploy adapter, the evals package, the metaframework plugins, and the website with their vitest projects; the React-API compatibility map corrects stale entries (`lazy` and `useDebugValue` exist, `renderToStaticMarkup` and the streaming `renderToPipeableStream`/`renderToReadableStream` ship under `octane/server`); and the bundled skills reflect controlled inputs matching React, compiler-inferred dependency arrays, the hooks-in-loops compile error, streaming SSR, the production SSR build (`octane-preview`, `@octanejs/adapter-vercel`), and the full bindings table.
- 01a20fb: Add a `./bridge` subpath export and `bridgeReportFromSource(source, { packageName })`, a filesystem-free variant of `bridgeReport` for hosted consumers that scan pasted source instead of an installed package.

## 0.2.3

### Patch Changes

- 15bad71: Add the Apollo Client 4.2.6 binding for Octane, including the complete client
  hook and query-reference surface, Suspense integration, public declarations,
  testing exports, and an Octane `MockedProvider`. Register Apollo in the MCP
  compatibility catalog.
- b41a91a: Add a bundler-neutral Octane compiler and app core, a low-level Rspack 2
  compiler integration, and a full Rsbuild 2 metaframework plugin with routing,
  streaming SSR, hydration, HMR, production client/server builds, preview, and
  adapter support. Keep the existing Vite integration on the same shared core.
- 95872c1: Add the `@octanejs/i18next` binding, porting react-i18next 17.0.9 hooks,
  providers, rich translations, ICU declarations, HOCs, Suspense namespace
  loading, and SSR integration onto Octane while reusing i18next unchanged.

  Teach the MCP binding registry to route react-i18next users to the maintained
  Octane package.

- 2c90d45: Add Redux Toolkit and RTK Query bindings for Octane, including generated query,
  mutation, infinite-query, prefetch, ApiProvider, and dynamic-middleware hooks.
  Register the binding in the MCP compatibility catalog and binding documentation.
- f96a1f9: Add the `@octanejs/sonner` port of Sonner 2.0.7, including the complete toast
  API, Toaster UI and styles, promise and custom toasts, targeted toaster support,
  SSR/hydration support, and differential parity coverage against real Sonner on
  React. Register the new binding with the MCP package bridge.
- d173805: Keep MCP package routing and hook guidance synchronized with the complete
  workspace binding inventory and the public state-hook tuple, and declare the
  Node 22 minimum runtime.

## 0.2.2

### Patch Changes

- 4c7a5ed: `octane_bindings` / `KNOWN_BINDINGS` now covers all fourteen published
  `@octanejs/*` bindings (adds hook-form, base-ui, recharts, redux,
  testing-library, mdx), and the test suite derives the expected set from the
  workspace manifests so the map can no longer drift silently.

## 0.2.1

### Patch Changes

- 3431ec3: Rework the MCP server around Octane users, not just repo maintainers. Skills now ship
  inside the npm package (previously they were read from `.ai/`, which only exists in the
  monorepo checkout, so a globally installed server was broken): `bridge-react-package`,
  `migrate-react-component`, `react-divergences`, and `setup-ssr`. New tools:
  `octane_bridge_react_package` statically scans any React package (or source directory)
  for React API usage and returns an Octane compatibility report with a verdict and a
  step-by-step bridge plan; `octane_bindings` lists the official `@octanejs/*` ports.
  Maintainer tools (project map, triage, validation plan, benchmarks, issue context) now
  register only when the server detects an octane monorepo checkout. Path triage and the
  docs learn about the `radix` binding and the MCP server package itself.
