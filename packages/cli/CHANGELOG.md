# @octanejs/cli

## 0.5.1

### Patch Changes

- 232dc0f: `octane analyze` lists the calls that reach the same line of another module under that line, instead of repeating the error for each call. With `compiler.strongImports`, those diagnostics also carry a `cause` with the line they reach.
- 21b904c: Decode arguments in normalized Octane error URLs and pasted messages.
- 504db5b: Preserve comments between JSONC property names, colons and values when doctor fixes configuration files.
- 0195f7f: Detect duplicate Octane runtimes that direct dependencies resolve from pnpm's virtual store.
- da1fea7: Evaluate SemVer comparators that have whitespace between the operator and version.
- 781feaa: Read multiple TypeScript configuration bases in doctor, honoring their precedence and the project's own compiler options.
- fe07b80: Check partial versions and wildcards in `octane doctor` peer ranges correctly, so Vite 8.1.5 satisfies `8.x` and fails `>8`.
- ad34df0: `compiler.strongImports` now also reports in editors, `tsrx-tsc`, and TypeScript 7 with
  `@tsrx/content-mapper`. When `octane.config.ts` sets `strongImports: true`, they check
  imported calls in `.tsrx` files and apply `strong: true`, including its JSX types, to
  modules without a `"use strong"` directive. Write both settings as literal values. Other
  projects see no change.

## 0.5.0

### Minor Changes

- e940942: Add `compiler.strongImports`, which checks imported functions that a Strong
  component or hook calls during render. A call that reaches a clock, randomness,
  or a browser global in application source is reported at the call, with the line
  it reaches. Packages stay trusted. It is off by default and does not change compiled
  output.
- b145de1: `compiler.strongImports` now follows imports that an alias resolves to application
  source, such as `@/format`. Vite, Rspack, and Rsbuild builds use the bundler's own
  resolver, and `octane analyze` reads `paths` from `tsconfig.json`.

## 0.4.6

### Patch Changes

- 64fae12: `octane doctor --scope changed --base <ref>` takes the merge base with that branch or commit instead of `origin/HEAD`. Without a remote default branch, the base is `HEAD`, so commits made during a task were not part of the change and a run could pass with exit 0 over them; passing the commit the task started from checks them. `--base` is a usage error when git finds no merge base with it, and without `--scope changed`.

## 0.4.5

### Patch Changes

- a3b0013: Honor the last JSON flag when reporting CLI errors and ignore JSON flags passed after the argument terminator.
- 26160c0: `octane doctor` now checks code as well as setup, scores the project, and can check only your change.

  - It reports every finding `octane analyze` reports, across `.tsrx` and Octane-owned `.tsx` modules. In modules that have not opted into Strong mode, it also reports Strong checks as advisory findings, and it reports uses of deprecated `octane` and `@octanejs/*` APIs. Rules come from the installed `octane`; an `octane` too old to ship them gets compiler findings from the CLI's own copy.
  - Each finding has a category, a severity, its fix, and a docs link, and the run ends with a 0–100 score. JSON adds `findings`, `score`, `rulesSource`, `octaneVersion`, `skipped`, `partial`, and `scope`, and keeps every existing field.
  - `--scope changed` reports only the code findings your change introduced against the merge base, with the score before and after. Setup checks still run.
  - Behavior change: doctor now exits with code 3 when a code finding has error severity, as `octane analyze` does, and the JSON `ok` field is `false` in the same case (`summary` still counts setup checks only). `--only` and `--category` still run setup checks alone, and `--fix` still repairs setup only.
- 9a4a749: Read JSONC configuration files saved with a UTF-8 byte order mark so the CLI can detect their TypeScript settings.

## 0.4.4

### Patch Changes

- d46ad90: Strong mode reports signal writes (`.set()`), component state/reducer updates, and DOM writes inside `derived$` computations at compile time (`OCTANE_STRONG_DERIVED_WRITE`), whether the `derived$` is declared at module scope, in a store factory, or inside a component. Async `derived$` loaders awaiting `fetch` or `module server` functions and writes in `action$` or event handlers remain valid.
- 77c4f90: Strong mode rejects a static `id` on an element that every row of an `@for` renders (`OCTANE_STRONG_FOR_STATIC_ID`). Such a list puts duplicate IDs in the document, and a label or ARIA attribute that points at one finds only the first row. Call `useId()` in the row, or derive the ID from the row's key.

  Strong mode also checks code in an `@for` row that depends on the item, such as `{item ? ref.current : null}`. It treated the item as always `undefined` and skipped that code.
- f77b289: Strong mode rejects reassigning a component-local or hook-local `let` or `var` after render (`OCTANE_STRONG_LOCAL_REASSIGNMENT`) — in event handlers, effects, cleanups, ref callbacks, timers, microtasks, promise callbacks, or after an `await`. Reassignment during render, in synchronous render callbacks (known array methods, IIFEs), and on locals declared inside the callback itself remains valid.
- 0d2386b: `octane analyze --fix` no longer rewrites `{cond && <X />}` to `@if` where that changes behavior: when the JSX contains a component with children or calls a hook, or when the `&&` is directly inside a component. `OCTANE_STRONG_LOGICAL_JSX` still reports these, and the change is left to you. After `&&` a component receives its children as a value, a string or an element, and a hook belongs to the enclosing component. In an `@if` arm the component receives a render block, and the hook's state ends when the arm hides.
- 9ec0f43: Strong mode rejects `{cond && <JSX>}` in `.tsrx` template children (`OCTANE_STRONG_LOGICAL_JSX`) in favor of `@if` and attaches a deterministic `--fix` suggestion. Using `@if` routes conditional markup through compiled template branches and prevents falsy numbers like `0` or `NaN` from leaking as text. The React codemod also wraps unproven `&&` JSX guards in Strong migrations with `@{ const child = ...; <>{child}</> }` so numeric children, single evaluation, and TypeScript narrowing are preserved.
- 3b6ecc2: Add Strong mode compiler diagnostics for renderer-mismatched hook imports (`OCTANE_STRONG_WRONG_RENDERER_HOOK`), prop mutation during render (`OCTANE_STRONG_RENDER_PROP_MUTATION`), module-level variable writes during render (`OCTANE_STRONG_RENDER_MODULE_STATE_WRITE`), conditional or post-early-return hooks in React mode (`OCTANE_STRONG_REACT_HOOK_ORDER`), missing captured values in explicit `useMemo` dependency arrays (`OCTANE_STRONG_EXPLICIT_DEPENDENCIES`), component definitions created during render (`OCTANE_STRONG_NESTED_COMPONENT`), and JSX created inside a JavaScript `try/catch` during render (`OCTANE_STRONG_TRY_JSX`), update the CLI and MCP Strong diagnostic catalogs and migration skill, and align `@octanejs/remix-router` and `@octanejs/tanstack-router` Strong modules with the new checks.

## 0.4.3

### Patch Changes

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
- 8c9bcf3: Strong mode now checks Octane's built-in hooks when a module reaches them through another module that only re-exports or renames them, such as `export { useLayoutEffect as useIsoLayoutEffect } from 'octane'`, `export const useX = React.useLayoutEffect`, or an SSR guard whose server branch is a function that does nothing. A call through such an import reports exactly what a direct call reports. Hooks with bodies of their own stay trusted.

  - The bundler compiler follows each `use*` import of a Strong module through re-exports, `export *`, and module `const` aliases, in the same package or another one, and passes what it proves to the compiler as `builtinHookImports`. Vite, Rspack, and Rsbuild builds get the checks without configuration, and every module the walk reads is watched.
  - `octane analyze` passes the same facts, so `--strong-preview` and Strong runs report these findings too.
  - `compile`, `collectDiagnostics`, `slotHooks`, and `compileToVolarMappings` accept `builtinHookImports` directly. A single module compiled without it, or an import that goes through a bundler alias, is still trusted.
  - Only Strong diagnostics read these facts, so compiled output does not change.
- 7d026c4: Strong mode now accepts `flushSync` where it does its job: in event handlers, interval and external subscription callbacks, and pending promise callbacks, where later code in the same task must observe an update. It no longer reports `OCTANE_STRONG_COMPAT_IMPORT` for a `flushSync` import or namespace access. `unstable_batchedUpdates` and `StrictMode` are still compatibility imports.

  The new `OCTANE_STRONG_FLUSH_SYNC` error reports a `flushSync` call that runs during render, including in updaters, reducers, and render callbacks, or in effect setup or cleanup or a callback ref. These are the places where the runtime already reports the call in development. Callbacks that setup defers with `startTransition`, `queueMicrotask`, `Promise.resolve().then`, `setTimeout`, `requestAnimationFrame`, or `requestIdleCallback` count as setup, as they do for state updates. The check follows local helpers, aliases, and Effect Events.

  Updates inside a `flushSync` callback are checked as if the callback ran where `flushSync` is called. A continuation of pending work in an effect therefore still needs the cleanup proof that `OCTANE_STRONG_EFFECT_DATA_FETCH` asks for, and the callback cannot hide it. Compiled output does not change.

## 0.4.2

### Patch Changes

- 26cfcb9: Strong mode treats a signal write as a state update. `.set()` on a handle whose
  name ends in `$` now reports the same diagnostics as a state setter call: during
  render (`OCTANE_STRONG_RENDER_STATE_UPDATE`), synchronously in effect setup or a
  callback ref (`OCTANE_STRONG_EFFECT_STATE_UPDATE`, `OCTANE_STRONG_REF_STATE_UPDATE`),
  inside a state or signal updater (`OCTANE_STRONG_IMPURE_UPDATER`), and after a
  request an effect starts without cleanup (`OCTANE_STRONG_EFFECT_DATA_FETCH`). A
  module function that writes a signal is checked only where a component or hook
  calls it while rendering, so actions called from event handlers stay valid.

## 0.4.1

### Patch Changes

- a5e5561: `createDataHandler` throws when it is given a `secret` shorter than 16 bytes, or an empty one such as a blank environment variable gives, instead of signing form tokens with a guessable key or failing on every form. The `data` template says how long `FORMS_SECRET` must be.

## 0.4.0

### Minor Changes

- 9170304: `octane create --template data` (and `npm create octane -- --template data`, or `octane init --mode data`) scaffolds the `fullstack` app with `octane/data`: a reading list at `/books` that loads and adds books through a data worker. It writes the contracts (`src/books.data.ts`), their handler (`src/server/data.ts`), the module server function the store calls (`src/data.tsrx`), the data client the build makes the data worker from (`src/data.client.ts`, with `dataClient` in `vite.config.ts`), and the config's `data` module (`src/store.ts`), and installs `zod`. The server renders the list in a store per request and seeds the page with it; the browser's store, opened with `openDataStore` over the data worker, starts from that seed, so hydration loads nothing. Adding a book is a native form (`form` fields on `addBook`, and the handler's `forms` middleware before `/books`), so it works before the page hydrates and without JavaScript; set `FORMS_SECRET` to sign its tokens across server processes.

### Patch Changes

- 930e83a: Fix `octane doctor` failing to find shared TypeScript configurations hoisted to a parent `node_modules` directory.

## 0.3.6

### Patch Changes

- 08303f1: Add Motion's `useInView` hook to `@octanejs/motion` and enable the codemod to migrate it when the binding exports it.

## 0.3.5

### Patch Changes

- 9507c7b: Add the whole-program `octane/data` contract check and the generated `octane/data/manifest`. Once an app imports `octane/data/manifest` (or sets `data: true` on the Vite or Rspack plugin), the build checks each module's contracts and reports contracts no `createDataHandler` serves, contracts served twice, names shared across `*.data.ts` modules, and unused contracts. The manifest exports `contracts`, `writes`, and `identity`. `octane analyze` runs the same checks, and `contractIdentity` is exported from `octane/data`.
- aea2f15: Check React Motion imports and re-exports against the Octane Motion binding's catalog. Keep requests for missing exports or an unknown namespace on their original entry points and report a binding error.

## 0.3.4

### Patch Changes

- 21f3bbf: Packages can declare Strong mode in their package.json with `"octane": { "strong": true }`, or with a list of paths such as `["src"]`. Declared modules compile under Strong in every consumer. Applications can require Strong dependencies with `compiler.strongDependencies: { require: true, allow: [] }` (needs `compiler.strong`). The build then fails with `OCTANE_STRONG_DEPENDENCY` at any import that reaches a non-Strong module in another Octane package, or an `octane/react` boundary, unless `allow` names the package or `"octane/react"`. `octane analyze` reports the same errors, and `--strong-dependencies` now shares the compiler's walk.
- 3378352: Strong mode reports `OCTANE_STRONG_READ_ONLY_STATE` when a declaration takes a
  `useState` value and discards its setter. Derive render values from their inputs
  and use `useRef` or `useLazyRef` for values kept for events or effects. The TanStack
  Devtools binding now keeps its imperative instance in a lazy ref.

## 0.3.3

### Patch Changes

- d62c24e: `octane init` turns off `rewriteRelativeImportExtensions` when the effective tsconfig enables it: TypeScript reports TS2876 for every relative `.tsrx` import it is asked to rewrite, and the bundler emits the app. For an existing bundler config it names the `@vitejs/plugin-react` call that `octane()` replaces, and, when the project has `.tsrx` files, tells a TanStack Router plugin to pass `enableRouteGeneration: false`, because its generator finds only `.ts`, `.tsx`, `.js`, and `.jsx` routes and would regenerate the route tree without them. In a Vite+ project whose config declares a `run.tasks` entry named like a script `init` would add, such as `typecheck`, it adds no script, which `vp run` would refuse beside the task, and names the command the task should run.
- a222919: Map `@legendapp/list/react` to `@octanejs/legendapp-list` in the binding catalog, so `@octanejs/codemod` rewrites its imports to the binding instead of reporting the package as unported.
- 0c8ec2f: Map `@pierre/diffs/react` to `@octanejs/pierre-diffs` in the binding catalog, so `@octanejs/codemod` rewrites `@pierre/diffs/react` imports to the binding and leaves the other `@pierre/diffs` entries as they are.
- 134d36c: Map `@pierre/trees/react` to `@octanejs/pierre-trees` in the binding catalog, so `@octanejs/codemod` rewrites `@pierre/trees/react` imports to the binding and leaves `@pierre/trees` imports in place.

## 0.3.2

### Patch Changes

- 0bdbad9: Check each migrated binding subpath against what the binding exports. An import such as `@base-ui/react/dialog` that the binding serves no longer reports a "check that it exists" warning, and one it does not serve, such as `zustand/middleware/immer`, is now an error naming the missing export. The CLI's binding catalog records each binding's export subpaths for this check.
- 0bdbad9: Map `@daypicker/react`, react-day-picker v10's new package name, to `@octanejs/day-picker` in the binding catalog, so `@octanejs/codemod` rewrites its imports to the binding.

## 0.3.1

### Patch Changes

- 2b78b6b: Map `@effect/atom-react` to `@octanejs/effect-atom` in the binding catalog, so `@octanejs/codemod` rewrites `@effect/atom-react` imports to the binding.

## 0.3.0

### Minor Changes

- 722b602: Export the binding catalog as `@octanejs/cli/data`, `octane analyze --fix`'s
  edit application as `@octanejs/cli/fix`, and the project helpers `findRoot` and
  `scanSourceFiles` from the package root, so `@octanejs/codemod` finds sources,
  maps React packages, and applies compiler fixes exactly as the CLI does.

  Project scans skip `out/` as build output, as they already skipped `dist/` and
  `build/`.

### Patch Changes

- 3430ec0: Fixes from migrating Memos and T3 Code:

  - A text field that spreads a component's rest props (a shadcn-style `Input` or
    `Textarea`) takes `onChange` out of the rest and passes it as `onInput`, so
    controlled fields keep updating per keystroke. Before, the spread passed it
    through as Octane's native `change`, which fires on blur. A spread the codemod
    cannot prove safe is reported.
  - `React.ReactNode`, `React.FC` and the other names of React's global namespace,
    written without an import, map to Octane's types.
  - `forwardRef` type arguments are rewritten like any other type, so
    `React.ComponentPropsWithoutRef<"div">` no longer survives the migration.
  - `e.target` becomes `e.currentTarget` in a handler a component passes on to a
    form control, as the project's types say (`<Input onChange={(e) => …}>`), in
    handlers annotated with a union of controls, and in `onFocus`/`onBlur`.
  - Declaration files are migrated: `declare module 'react' { namespace JSX }`
    custom-element typing moves to `octane/jsx-runtime`, and other augmentations
    of React's types are reported.
  - A package is reported as needing a binding only when the entry imported needs
    React: a package whose export map hides `package.json` is read from disk, and
    one with a `./react` entry needs a binding only there.
  - A component that reads its `children` as an element (`render={children}`,
    `cloneElement`, `Children.only`, `isValidElement`) is marked
    `descriptorChildren`, so its callers pass elements as React does, and its
    call sites in the module keep conditional children as expressions.
  - Added imports use the module's own quote style.
  - `@octanejs/cli` exports `readInstalled`, which reads an installed package's
    manifest without going through its export map.
- d6f5536: Add Octane ports of the legacy dnd kit API, one package per upstream package: `@octanejs/dnd-kit-core` (`@dnd-kit/core` 6.3.1), `@octanejs/dnd-kit-sortable` (`@dnd-kit/sortable` 10.0.0), `@octanejs/dnd-kit-modifiers` (`@dnd-kit/modifiers` 9.0.0), `@octanejs/dnd-kit-utilities` (`@dnd-kit/utilities` 3.2.2), and `@octanejs/dnd-kit-accessibility` (`@dnd-kit/accessibility` 3.1.1). They cover `DndContext`, `DragOverlay`, `useDraggable`/`useDroppable`, the sensors and collision algorithms, `SortableContext`/`useSortable` with the sorting strategies and `arrayMove`, the `restrictTo*` and snap modifiers, and the `CSS`/DOM helpers. One difference from React: sensor activator handlers receive the native DOM event, because Octane has no synthetic events.

  The binding catalog maps each `@dnd-kit/*` package to its port, so `@octanejs/codemod` and `octane bindings` resolve them.
- 4fc96cf: Add `@octanejs/hot-toast`, an Octane port of `react-hot-toast` 2.6.1: the `toast` API and
  every variant, `Toaster`, `ToastBar`, `ToastIcon`, the icon components, `useToaster`,
  `useToasterStore`, `resolveValue` and the `/headless` entry. The binding catalog now maps
  `react-hot-toast` to it, so `@octanejs/codemod` rewrites `react-hot-toast` imports to the
  binding instead of reporting a package with no binding.
- 58ddff8: Map `next-themes` to `@octanejs/next-themes` in the binding catalog, so `@octanejs/codemod` rewrites `next-themes` imports to the binding.
- b4e303d: Ship TypeScript declarations for the CLI, React codemod and MCP server, including their public subpath exports.
- 86cf9cb: The binding catalog lists `@octanejs/use-sync-external-store`, so `@octanejs/codemod` maps
  `use-sync-external-store` imports, such as `use-sync-external-store/with-selector`, to it.

## 0.2.4

### Patch Changes

- eadfb51: Let `octane init` select a supported TypeScript release and configure the content mapper for TypeScript 7.1.
- 861096c: Compare prerelease version identifiers in SemVer order when checking dependency peer ranges, so doctor does not incorrectly reject versions such as `beta.10` against a `>=beta.2` minimum.

## 0.2.3

### Patch Changes

- d8e2d9f: Add `octane analyze --strong-dependencies`. It lists, by package, the Octane modules that Strong modules import from other packages, directly or through re-exports, which compile without Strong mode. It also lists the `octane/react` (ReactCompat) boundaries those imports reach. The report never fails the run.
- a133016: `octane analyze` no longer reads an `import` or `export` written inside a template literal or a comment, such as a code sample, as a real statement. A sample that mentions `octane/react` no longer counts as a ReactCompat boundary, and a module that mentions `octane` only in a sample no longer counts toward Strong coverage. `--strong-dependencies` also follows an import that a module only re-exports under another name, through `export const X = ns.Member`, `export { binding as X }`, or `export default binding`. It now reports the module that defines the component, not the entry that renames it.
- 74f22dd: `octane analyze --strong-dependencies` now follows the imports of every Strong module it reaches in a dependency, not only those of the project's own Strong modules. A non-Strong module, or an `octane/react` boundary, behind a Strong dependency module is reported. Previously the report stopped at the first Strong layer, so an empty report did not prove that everything the project renders is Strong.

## 0.2.2

### Patch Changes

- 3557100: Point `octane analyze` parse failures at their line and column, and drop the
  parser's own `(line:column)` from the message.

  A failure whose `loc` is a `{ start, end }` range was reported at 1:1. That
  covers template diagnostics such as two outputs in one code block, and every
  parse failure from `@tsrx/oxc` before 0.20. A syntax error that ends its message
  with its position repeated it, as in `2:11  Unexpected token (2:10)`.

## 0.2.1

### Patch Changes

- 8996380: Move `@tsrx/oxc` from a dependency to an optional peer. Projects that use the
  Octane compiler in Node, including through Vite, Rspack, or Rsbuild, must
  install `@tsrx/oxc@0.16.0` in the project using the compiler. Applications that
  use only the Octane runtime do not need it.

  The Octane CLI installs the compatible compiler peer when creating or setting
  up an application.

## 0.2.0

### Minor Changes

- 6651f44: `octane analyze` reports every Strong violation in a file instead of the first, and analyzes `.tsx` modules whose JSX goes to Octane by default. `--strong-preview` compiles every module as if Strong mode were on and counts what it would reject by code, without failing on modules that are not Strong yet. `--fix` applies the compiler's suggested edits, such as React's lazy ref initialization to `useLazyRef` and `useMemo`/`useCallback` to plain declarations. `octane explain` also explains Strong diagnostic codes, with their replacements and migration recipes.

### Patch Changes

- 6651f44: Strong mode now rejects a synchronous state update in a host element's callback ref with `OCTANE_STRONG_REF_STATE_UPDATE`. Octane calls a callback ref while the element commits, before paint, so the check follows the effect setup rules. It covers inline and local functions, a state setter passed as the ref, and functions in a `ref={[...]}` list. When the callback copies a DOM measurement into state, the error names `useLayoutSnapshot`. Updates the ref defers to `requestAnimationFrame`, a timer with a positive delay, or an observer or event listener stay legal, and a component's `ref` prop is not checked. `octane explain` and the MCP server's `octane_strong_explain` describe the new code and its migration recipe.

## 0.1.0

### Minor Changes

- 09565b4: Add a Strong coverage baseline to `octane analyze`, and analyze modules under `compiler.strong`.

  - `octane analyze --strong-baseline init` records every module that compiles
    without Strong mode in `octane-strong-baseline.json`. While the file exists,
    every run fails on a module that is neither Strong nor listed
    (`OCTANE_STRONG_COVERAGE_REGRESSION`), such as one whose `"use strong"` was
    deleted, and on a listed name that is now Strong, gone, or no longer compiled
    by Octane (`OCTANE_STRONG_COVERAGE_STALE`). `--strong-baseline update` only
    removes names, so a new exception is always a reviewed edit to the file.
  - `octane analyze` now reads `compiler.strong` from `octane.config.ts` and
    analyzes the modules it reaches in Strong mode, as the build does. Before,
    those modules were analyzed without their Strong diagnostics.
  - A compiler error that carries its own code, such as a Strong rule, is
    reported under that code instead of `OCTANE_PARSE_ERROR`, so `--code` can
    select it.

## 0.0.12

### Patch Changes

- 45ee943: Include the headless BlockNote binding in the maintained React-to-Octane package catalog.

## 0.0.11

### Patch Changes

- 5ead1ff: Add owner-bound signal declarations, async derivations and keyed streams, direct native signal bindings, and independent hydration infrastructure. Add request-local server-call context, bounded streamed RPC, and explicitly batched independent reads. Preserve operation identity and cancellation boundaries across navigation and uncertain acknowledgements.

  Allow a later widget activation to retry a failed framework-loaded stylesheet
  without discarding queued interactions or revealing the widget before CSS loads.

  Support renderer-free global signal and streamed-state activation for hosts that
  retain server-owned HTML. Adopt initial document seeds before behavior reads,
  preserve early edits, bind native control properties without reconciliation, and
  let envelope owners emit the early capture script before interactive markup
  without duplicating it in rendered fragments.

  Catalog the new core runtime diagnostics while preserving their error classes,
  and verify the published streaming bootstrap subpath and inline script export.

  Keep individual and batched server calls on the page's origin when an authored
  base element points to another origin.

  Keep reusable DOM, CSS, and component prop types scalar while allowing direct
  signal bindings at native JSX sites, preserving existing binding consumers.
  Use scalar public props for Zag's state-machine normalization results and
  to-print's imperative iframe options.

## 0.0.10

### Patch Changes

- 888e71d: Declare imported and lifecycle-owned Anime.js surfaces and recommend direct upstream imports for vanilla APIs in the package documentation and CLI binding catalog. Existing convenience exports remain supported.
- 527358c: Complete the remaining Strong compiler checks for fetch-driven effects, effect chains, prop-derived initial state, explicit and null dependencies, manual memo hooks, JSX list mapping, index keys, suppression props, trusted HTML, and compatibility imports. Preserve equivalent dependency arrays as hints and report them without failing strict CLI analysis. Add compiler-owned declaration caching for Strong authoring, the `trustHTML`/`TrustedHTML` API, and nominal Strong JSX types while preserving compatibility modules.

  Strong opt-in intentionally changes generated code for eligible hook-input declarations: their identities are cached in development and production until inferred inputs change. It also normalizes proven built-in hook aliases and infers dependencies for unshadowed `undefined` placeholders. This applies to both the directive and the global `strong: true` option. Ordinary callbacks and mutable values retain their authored evaluation and lifetime. The keyed `@for` migration applies to `.tsrx`; keyed JSX mapping remains supported in `.tsx`.

  CLI JSON reports include the hint count even when it is zero, and MDX diagnostic types represent errors, warnings, and hints.

  The eager prop-state check covers both `useState(value)` and `useReducer(reducer, value)`. A lazy state initializer or explicit third reducer initializer declares a deliberate initial capture. Subscription and timer callbacks keep their event-driven semantics and are excluded from effect-chain writes.

## 0.0.9

### Patch Changes

- 8adc693: Add an opt-in experimental scoped signal engine backed by Alien Signals 3.2.0, with owned async resources, retained values, ready-state adoption, and native compiler read tracking. Expose the `nativeReads` compiler option through the application and bundler integrations while preserving explicit hook dependency arrays and the external Alien Signals binding.

  The experiment is not a stable API or a release recommendation. Local derived and async hooks remain deferred, and the accompanying evidence distinguishes supplemental compiler, runtime, and browser checks from the acceptance gates for the locked workspace.

  Expose native read ownership and cached activity metadata through the existing DevTools inspector without evaluating signals or retaining a global graph registry. Match the private compiler ABI's CommonJS entry points to the public runtime so native SSR reads use one protocol instance.

  Collect native reads around actual component invocation, including parameter defaults and indirect returns. Track and replay native reads in inferred memos, preserve deferred element inspection and rendering, and revoke live retained results when a contributing data owner retires. Keep held Suspense output, refs, effects, and native subscriptions together until replacement work is accepted.

  Avoid duplicate native collection setup when invocation collection already owns the scope, while preserving independent child retirement, observer restoration, write guards, and stored-value witness replay.

  Preserve nested Suspense ref lifetimes, finish caught deletion cleanup before replacement effects connect, and reveal the latest urgent state when it supersedes every held state update. Register native compiler and server hook diagnostics in the production error catalog and CLI explanations.

## 0.0.8

### Patch Changes

- b3537b4: Register `@octanejs/textarea-autosize` in the CLI and MCP migration mappings.

## 0.0.7

### Patch Changes

- d275405: Generate disposable SPA application roots in the form recognized by Octane's production compiler, reducing scaffolded application bundle size without changing reusable root behavior.

## 0.0.6

### Patch Changes

- e814506: Finish the install when pnpm blocks a dependency build script.

  pnpm refuses to run a dependency's install script until the project records a
  decision about it, and since 11.0 it says so by failing the command, after the
  packages are already on disk. `octane init` and `octane create` read any
  non-zero exit as a dead install and stopped there, which left the dependencies
  installed and the dev dependencies missing: the generated app had no bundler,
  and `pnpm dev` died on `Cannot find package 'vite'`. Scaffolding a `fullstack`
  app with pnpm 11 hit this every time, since `esbuild` reaches that tree and
  carries an install script.

  Installs driven by the scaffold now name the build scripts the generated app
  needs, passing `--allow-build=esbuild` to pnpm: that install script is how
  vite's platform binary arrives. Only that package is approved, so a build script
  arriving through some other dependency stays the user's decision. pnpm older
  than 10.4 does not take the flag and the install is retried without it, and
  `--allow-build` is never passed to npm, yarn, or bun, which would read it as a
  package name.

  A blocked build script the CLI did not name no longer aborts the run either. The
  packages installed, so setup continues and the pending decision is reported
  under `Do this by hand` as a `pnpm approve-builds` step.

## 0.0.5

### Patch Changes

- bd8bb1b: Require Node.js 22.22.2 or newer across Octane's published packages.

  Add the `octane/compiler/register` preload for running server and SSG scripts
  directly with Node or Bun. It compiles imported `.tsrx`/`.tsx` modules and
  plain TypeScript custom hooks in server mode without a Vite build. Bun also
  targets bare `octane` imports at `octane/server` in pass-through authored source
  dependencies, including packages that manage their hook slots manually.

## 0.0.4

### Patch Changes

- 522c083: Scaffold a landing page instead of a placeholder, and give `fullstack` the
  routes that justify its name.

  `octane create` and `octane init` previously wrote an `App.tsrx` reading "Hello
  from Octane", and `fullstack` differed from `spa` only by an `octane.config.ts`
  carrying a single route — so the template that exists to demonstrate routing,
  SSR and hydration demonstrated none of them, and the first thing a new project
  showed was a placeholder to delete.

  Both templates now open on a landing page: the Octane mark, and cards linking
  into the documentation. `fullstack` additionally scaffolds `/counter`, which
  arrives server-rendered and becomes interactive on hydration, a `Layout.tsrx`
  the two pages share, and a `GET /api/health` `ServerRoute` — a handler returning
  a `Response` rather than a component, which is the half of the app layer `spa`
  has no equivalent for.

  The palette, typography and card styling are octanejs.dev's own, so a scaffolded
  app and the documentation look like one thing. `src/styles.css` carries the
  tokens and both colour schemes and the shell links it; each component keeps its
  own scoped `<style>`. No CSS framework, nothing to uninstall.

  The stylesheet is linked from the shell rather than imported by a component,
  because a CSS import is injected by JavaScript in dev and the tokens would
  arrive after the server-rendered markup that reads them. When `init` runs
  against a project that kept its own `index.html`, it writes the stylesheet and
  states the `<link>` to add, the same way it already states the SSR markers.

  `tsconfig.json` now includes `octane.config.ts`, so a route entry naming an
  export that does not exist fails `typecheck` rather than at request time.

  `octane init --mode fullstack` no longer writes an entry component into a
  project that brought its own `octane.config.ts`. The pages belong to the routes
  this command declares; that config names its own entries, which may not be these
  files at all, so writing them produced components nothing routed to. A missing
  entry in someone's own config stays `octane doctor`'s to report.

## 0.0.3

### Patch Changes

- 8c72c58: Reject arguments after a bare `--` instead of dropping them.

  No command reads the tokens after `--`, so every one of them was discarded in
  silence. That is reachable by an ordinary route: npm consumes the `--` itself
  and forwards what follows, so `npm create octane app -- --template spa` is the
  correct npm spelling, and the identical line under pnpm or yarn hands the `--`
  through to the CLI. The flags then vanished and the run failed reporting that
  `--template` was required, naming the one flag that was sitting in the caller's
  command line.

  Those tokens are now a usage error that names them and says which package
  managers need the `--`. A command that wants to read them declares
  `passthrough`, and a bare `--` with nothing after it discards nothing and stays
  valid.

## 0.0.2

### Patch Changes

- 5ec8998: Add `octane create` and `create-octane`, and give `octane init` the files an app
  needs to actually run.

  `npm create octane my-app` now scaffolds a project from an empty directory.
  There are two templates, matching the two shapes `octane init` already knew:
  `spa` for a client-only app, and `fullstack` for routing, server rendering, and
  a production build.

  The scaffold is `octane create`, a command in the CLI. The published
  `create-octane` is only the entry point: `npm create octane` arrives with the
  project name as the first argument, so its bin puts `create` in front of argv
  and hands over. Everything else, including the two templates and the files
  themselves, is shared with `octane init`, which does the same work against a
  project that already exists.

  Leave an argument off and you are asked for it, so `npm create octane` on its
  own walks through a project name, offered as `octane-app`, and a template. A
  flag always wins over a question, and with nothing to answer on, a missing
  argument is a usage error rather than a prompt nobody can see.

  On a terminal it still lists what it will write and install and asks to confirm,
  the same as running `octane init` yourself. Declining leaves nothing behind: the
  directory and the manifest it had created are removed and it says so, rather
  than reporting a project that was never written.

  Installing goes through the manager that ran the command, read from
  `npm_config_user_agent`, so `pnpm create octane` installs with pnpm rather than
  answering a pnpm user with a `package-lock.json`. The next steps it prints name
  that manager too, and quote the directory, since a name with a space in it is
  accepted and `cd My App!` is not a command anyone can paste. After
  `--no-install` they point at the package list `init` printed, rather than at an
  `install` that would resolve a manifest with nothing in it yet. For this `init`
  gains `--package-manager <name>`, which also covers running it by hand in a
  project that has no lockfile to detect yet.

  One other CLI fix came out of that. `--yes` now means "stop asking" on a
  terminal too, for every kind of question rather than only the confirm: it was
  consulted once the CLI had decided nobody was watching, so typing it in a real
  shell did nothing, and `octane create --yes` then blocked on the very questions
  the flag was meant to answer. A question with no default has nothing to answer
  with, so it is still asked.

  The package entry exports what it did before. `resolveMode` and
  `PACKAGE_MANAGERS` were briefly added for a caller that drove `main` from
  another package, and that caller no longer exists.

  `ctx.ui` gains `text`, the free-text prompt the project name needs. An empty
  submission means the offered default, so accepting it by pressing enter and
  typing it out land in the same place.

  Both templates are deliberately bare: one component, no styling, and the
  smallest config that runs. A scaffolded project also passes its own
  `prettier --check` from the first commit, which meant generating the files in
  Prettier's own default style rather than the repository's.

  `init` now writes a `.prettierrc` registering `@tsrx/prettier-plugin`, and
  installs it along with `prettier`, because Prettier cannot parse `.tsrx` without
  it. A project that already has a Prettier config keeps it, and is told which
  plugin to add, the same rule already applied to a bundler config. Which config
  gets read follows Prettier's own search order, so the `prettier` field of
  package.json wins over a config file when a project has both. A field holding a
  path is followed to the file it names, and one naming a shareable config is
  reported as settings this command cannot read.

  `init` also installs `typescript`, at the range `@tsrx/typescript-plugin`
  declares as its peer, read from the plugin once it is on disk rather than
  chosen here. It is a required peer of the plugin that ships `tsrx-tsc`, and
  nothing in the toolchain carries a compiler of its own, so npm and pnpm install
  it themselves but yarn does not: `yarn create octane` used to produce a project
  whose `typecheck` script died on `Cannot find module 'typescript'`. Naming the
  package with no range is not the fix either, since that takes the newest major,
  which `tsrx-tsc` cannot start under. With `--no-install` the range cannot be
  read yet, so the package is named in the list to install by hand instead.

  A directory has to be empty, except that a fresh `.git` is allowed,
  since `mkdir app && cd app && git init` is a common way to start and holds no
  work to protect. A name that lands on an existing file is reported as one,
  rather than read as a directory and thrown as `ENOTDIR`.

  `octane init` itself wrote no HTML shell and no client entry, in either mode.
  That left `--mode spa` with a wired-up bundler, no entry component, and nothing
  for `vite` to open, while `--mode fullstack` produced a project whose production
  build failed outright, because `@octanejs/vite-plugin` requires an `index.html`
  once `octane.config.ts` declares routes. Both modes now get an `index.html`, spa
  also gets a `src/main.ts` that mounts `App` into `#root`, and the entry
  component is written for spa as well as fullstack. Every one of those files is
  written only when it is absent, and spa adds the component only alongside the
  entry that imports it, so a project keeping its own `src/main.ts` does not
  collect one nothing references.

  The fullstack shell carries the `<!--ssr-head-->` and `<!--ssr-body-->` markers
  the server renderer requires, and no entry script, since the plugin injects
  hydration itself. When a project already has an `index.html` without those
  markers, init names the ones to add rather than editing the file, which is the
  same rule it already followed for an existing bundler config.

## 0.0.1

### Patch Changes

- 574da4d: New package: the `octane` command line.

  ```bash
  pnpm add -D @octanejs/cli

  octane init          # wire Octane into an existing project
  octane doctor --fix  # find and repair what breaks Octane quietly
  octane mcp add       # register the MCP server with Claude Code, Codex, Cursor
  ```

  Octane is a compiler framework, so its misconfigurations mostly fail _quietly_.
  Two copies of `octane` in one tree break hooks and context without raising
  anything, because hook state is keyed per runtime instance. A missing
  `jsxImportSource` degrades rather than errors. A `declare module '*.tsrx'` shim
  silences resolution instead of fixing it, turning every component import into
  `any`, including your own exports. Running plain `tsc` over `.tsrx` mis-handles
  every file. There are also two distinct integration paths,
  `octane/compiler/vite` and `@octanejs/vite-plugin`, and nothing tells you which
  one you actually wired, or that you wired both.

  `octane doctor` is 20 checks over exactly those failure modes, grouped so the
  cause is reported above its symptoms. `--fix` repairs only the ones whose
  remedy is unambiguous, and edits files as text splices, so the comments and
  formatting in your `tsconfig.json` survive. Everything else prints the exact
  change to make rather than guessing at it. Two checks that need an AST to be
  trustworthy, hooks in a plain JS loop and native `onChange` on text inputs, are
  deliberately absent: the compiler already errors on the first, and a doctor that
  cries wolf gets ignored.

  `octane add react-hook-form` resolves the React package to the binding that
  ports it and prints that binding's supported surface and its known divergences
  from `status.json`. When nothing ports it, it says so instead of installing
  something adjacent. `octane explain` takes the whole minified production error,
  `Minified Octane error #3; visit .../errors/3?args[]=...`, and rebuilds the full
  development message with its arguments substituted back in.

  `octane mcp add` prefers each client's own CLI (`claude mcp add`, `codex mcp
add`) because those tools own their config schema, and falls back to a
  read-merge-backup-write when there is no CLI, as for Cursor and VS Code. A
  config file that is missing, empty, or not valid JSON is treated as empty rather
  than crashed on: `~/.cursor/mcp.json` is commonly present and unparseable. Run
  inside an Octane checkout it also sets `OCTANE_REPO_ROOT`, which is what gates
  the MCP server's maintainer tools.

  Every command is fully drivable by flags and emits one JSON document under
  `--json`, so agents and CI use the same code path a human does. Prompts only
  fill in _missing_ input and only in a real terminal; in a pipe or under `CI` a
  missing answer is a usage error naming the flag that would have supplied it,
  never a hang. Exit codes are fixed: `0` success, `1` failure, `2` usage, `3`
  doctor found error-severity problems.

  Adding a command is one entry in `src/kernel/registry.js` plus one module. The
  entry holds the name and summary so `--help` lists everything without importing
  anything; the module holds the flags and `run`, and help text is derived from
  that spec rather than written by hand. The binding and error-code catalogs ship
  as a snapshot generated from this repository by `pnpm cli:data`, checked in CI,
  because the CLI runs against user projects rather than this checkout.
