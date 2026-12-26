# Valdi writer compiler

The experimental `valdi` target compiles `.tsrx` and `.tsx` components to
Valdi-style writer calls. It is opt-in and client-only. The DOM and universal
targets keep their existing compiler and runtime paths.

This package supplies the compiler, not a Valdi renderer or hook runtime. An
application must provide an adapter implementing the contract below. Compiling
successfully does not establish native rendering or lifecycle correctness.

## Select the target

```ts
import { compile } from 'octane/compiler';

const result = compile(source, 'src/Scene.tsrx', {
	mode: 'client',
	hmr: false,
	renderer: {
		id: 'valdi',
		module: '@example/valdi-adapter',
		target: 'valdi',
		server: 'unsupported',
		text: 'reject',
	},
});
```

`module` is an application-provided package or project-root module identifier.
`@example/valdi-adapter` is a placeholder, not an adapter bundled with Octane.
Generated imports are resolved by the consuming build; the compiler does not
load the adapter while compiling. The declarative registry rejects relative
`./` and `../` module identifiers.

The same target is accepted by the declarative renderer registry:

```ts
import { octane } from 'octane/compiler/vite';

octane({
	hmr: false,
	renderers: {
		registry: {
			valdi: {
				module: '@example/valdi-adapter',
				target: 'valdi',
				server: 'unsupported',
				text: 'reject',
			},
		},
		rules: [{ include: 'src/**/*.valdi.tsrx', renderer: 'valdi' }],
	},
});
```

HMR must be disabled for this target. Registry selection is a compiler facility,
not a native application build, packaging, or deployment integration.

## TypeScript output

Direct compiler integrations and `createOctaneCompiler` from
`octane/compiler/bundler` can set `output: 'ts'` alongside the Valdi renderer
and `hmr: false`. Both `.tsrx` components and plain `.ts` custom-hook modules then
produce TypeScript, with `result.lang === 'ts'`. The output contains writer calls,
not JSX. The default remains `output: 'js'`. The same option also supports
[web DOM and SSR output](./compiler-typescript-output.md); universal-renderer
TypeScript output is not yet supported. Valdi's existing client-only, HMR, and
syntax restrictions still apply.

TypeScript output retains interfaces, type aliases, type-only imports and exports,
annotations, type arguments, assertions, `satisfies`, non-null assertions, enums,
namespaces, ambient declarations, and parameter properties. The downstream
TypeScript compiler owns their erasure and runtime lowering. This mode is intended
for typed build pipelines such as Valdi's; bundler integrations still emit
JavaScript by default.

Leading comments on retained declarations, statements, and members are preserved,
including Valdi's JSDoc annotations. Leading component comments follow the generated
component declaration. Comments inside lowered templates, expression comments,
and trailing comments are not preserved. TypeScript output omits generated
indentation so that multiline annotation blocks keep their authored text even
inside nested scopes. Writer component bodies return `void`;
their authored JSX return annotation is replaced by that inferred writer result.
Props annotations, generic parameters, and explicit component-binding types remain.

The adapter must provide typed declarations for generated calls. In particular,
`defineValdiComponent` must carry the render function's props type through to its
returned descriptor, and slot-taking hooks must preserve their generic state and
callback types. Compiler tests and the public Workspace integration check against
the [published declaration contract](#published-adapter-types), including consumer
prop errors. A native renderer and its lifecycle remain the adapter's responsibility.

The returned source map has one source, the authored `.tsrx` or `.ts` file, and
includes its source content. Keep it alongside the generated code until the
downstream emit; TypeScript does not automatically compose input source maps.

### Valdi Workspace handoff

The [public Valdi companion](https://github.com/Snapchat/Valdi/blob/3ed77a5ace883991e51169168ccf3e68a7c68599/compiler/companion/src/Workspace.ts)
accepts generated TypeScript through `registerInMemoryFile`. Its constructor
takes ordinary TypeScript compiler options, rather than a source-transform or
input-map callback. Use `createOctaneCompiler({ output: 'ts', hmr: false,
renderers: ... })` with the same renderer selection for components and their
plain TypeScript hook modules.

Register each `.tsrx` result under an absolute virtual filename ending in
`.tsrx.ts`; register plain `.ts` helpers under their original filename. This lets
an unchanged `./Widget.tsrx` import resolve through TypeScript's normal lookup.
Open the registered files, then use `doEmitFile(filename, cancellationToken,
customTransformers)` or `emitFile(filename)`. The former retains the caller's
TypeScript transformers alongside Valdi's defaults. Re-registering changed
content invalidates Valdi's source-file snapshot; invalidate the corresponding
authored path in the Octane compiler as well.

For source maps, enable `inlineSourceMap` and `inlineSources` in the Workspace
options and pass **map-free `result.code`** to `registerInMemoryFile`. TypeScript
5.3.3 copies an incoming inline-map comment before appending its own, while
Valdi's `SourceMapUtils` reads the first comment. Feeding an inline Octane map
into this emit therefore selects the wrong downstream map.

After emission, create a separate inline-map carrier from `result.code` and
`result.map`, and pass that carrier and the emitted JavaScript to the companion's
`SourceMapUtils.mergeSourceMaps`. Normalize the prior map to an absolute authored
`sources[0]` and an empty `sourceRoot`; this keeps files with the same basename
distinct and avoids dependence on the downstream root. The composed map must
retain the original `sourcesContent`, and the final JavaScript must have one
source-map comment. The carrier is composition data, not the Workspace input.

The executable recipe is
[`scripts/test-valdi-typescript-build.mjs`](../scripts/test-valdi-typescript-build.mjs).
It uses the unmodified public companion at the revision linked above, rather
than a consumer's patched compiler:

```bash
node scripts/prepare-valdi-companion.mjs "$HOME/.cache/octane/valdi-companion-3ed77a5"
OCTANE_VALDI_COMPANION_DIR="$HOME/.cache/octane/valdi-companion-3ed77a5" \
  node scripts/test-valdi-typescript-build.mjs
```

Setup keeps the SDK outside the checkout, verifies immutable public source and
license hashes, and installs three exact dependencies with npm integrity checks
and lifecycle scripts disabled. A missing or mismatched SDK fails the integration
check; it never silently skips. The companion's `valdi-compiler-js` package is
not published to npm at this pin, so setup builds its Workspace dependency
closure from public source.

The check covers the real TypeScript program emit, default and supplied host
transformers, declarations/native-model annotations, plain hook import routing,
unchanged cross-file imports, repeated edits, same-basename source identity,
and composed error locations. It executes the result with the existing synthetic
writer recorder. This establishes a build handoff; Swift/native packaging,
native lifecycle behavior, and a published adapter implementation remain separate acceptance
steps.

## Adapter contract

`VALDI_COMPILER_ABI_VERSION`, exported by `octane/compiler`, identifies the
generated contract. Its initial value is `1`. Each generated module calls
`assertValdiCompilerAbi(version)` before creating prototypes or registering
components. An adapter must reject incompatible versions before any of that
work happens. Include the compiler version, ABI version, and renderer
configuration in persistent compilation cache keys.

### Published adapter types

Import `ValdiAdapter`, `ValdiWriter`, and `ValdiHookSlot` from the declaration-only
`octane/compiler/valdi` entry. It has no runtime export or DOM/Node ambient-type
dependency and also resolves with Valdi's TypeScript 5.3.3 Node10 resolver. The
same types are re-exported from `octane/compiler` for modern compiler consumers.

`ValdiAdapter<Prototype, Constructor, Key>` describes the module exports below;
`ValdiWriter<Prototype, Constructor, Key>` describes its `jsx` facade. Supply
your adapter's own opaque representations: no prototype fields, constructor
layout, or string key encoding is prescribed. For example, an adapter's
declaration module can derive its public exports without copying signatures:

```ts
import type { ValdiAdapter } from 'octane/compiler/valdi';
import type { NativePrototype, NativeConstructor, NativeKey } from './native-types';

type Adapter = ValdiAdapter<NativePrototype, NativeConstructor, NativeKey>;
export declare const jsx: Adapter['jsx'];
export declare const defineValdiComponent: Adapter['defineValdiComponent'];
export declare const getValdiComponentConstructor: Adapter['getValdiComponentConstructor'];
export declare const useState: Adapter['useState'];
export declare const __useStateWithGetter: Adapter['__useStateWithGetter'];
```

Derive the other exports the same way. For a TypeScript implementation, use
`satisfies ValdiAdapter<...>` on an object containing the module's named exports to check compatibility
while retaining its concrete types. A restricted implementation can check only
the exports it supports with `Pick<ValdiAdapter<...>, ...>`; it must reject source
or renderer configurations requiring omitted exports.

The typed component contract preserves the render function's complete callable
type (`F` to `F`), including generic parameters and overloads. This lets generated
component bindings retain their authored props API. It does not describe an
arbitrary non-callable descriptor representation. The compiler still consumes
registered components only through `getValdiComponentConstructor`; the adapter
owns the implementation and lifecycle. Preserving an overloaded callable passed
to registration does not add support for lowering overloaded component declarations.

`appendText` and `renderText` are optional on the baseline writer. They must be
present for the renderer capabilities described below. Using `satisfies` retains
implemented methods as required; an explicit declaration for a writer implementing
both can use `Required<Adapter['jsx']>`. Host refs use the existing generic attribute
methods and do not introduce a separate writer method.

These are compiler-facing hook signatures. Numeric/symbol slots trail the authored
arguments; `withSlot` provides the slot path when a spread call cannot append one.
The base `useState` contract requires a value/setter pair, while
`__useStateWithGetter` requires the third getter when the compiler can observe it.
Adapters may return a third member from the base call too. Omitted initializers
retain `undefined`, including compiler-padded and tuple-spread calls. `__methodDep`
returns an opaque dependency identity, which can be a receiver, member value, or
sentinel. Continue checking authored source with `octane-tsc`; stateful writer
setters do not independently validate all props for the current component.

Publication is checked against the actual Octane tarball with strict Bundler,
NodeNext, and Node10 consumers using only the ES2020 library. The executable
Workspace handoff above uses these same declarations. Neither check implements
or validates a native renderer.

The following exports are required when used by a compiled module:

| Export | Contract |
| --- | --- |
| `assertValdiCompilerAbi(version)` | Reject unsupported compiler ABI versions. |
| `jsx` | Stable writer facade with the methods below. |
| `defineValdiComponent(render, { hasHooks })` | Register a writer function and return an opaque component descriptor. `hasHooks` is conservative; render-time calls may invoke custom hooks. |
| `getValdiComponentConstructor(component)` | Resolve a descriptor to the constructor accepted by `jsx.beginComponent`. |
| `valdiKey(prototype, ...keys)` | Produce a stable writer key for the opaque call-site prototype and ordered key parts. Distinguish types and key boundaries; the compiler neither encodes keys nor reads prototype fields. |
| `setValdiAttributes(props)` | Apply the complete spread-attribute set to the current host, clearing previously supplied attributes that are now absent. |

These bridge exports are a new Octane-facing adapter contract, not exports
already supplied by Valdi. The `jsx` methods below follow the
[public Valdi writer surface](https://github.com/Snapchat/Valdi/blob/1ca7a06f349c6967ac93aadb814c3e3bb221e1ac/src/valdi_modules/src/valdi/valdi_core/src/JSXBootstrap.ts):

| Method | Purpose |
| --- | --- |
| `makeNodePrototype(tag, staticPairs?)` | Create an opaque host prototype. Pairs are a flat `[name, value, ...]` array. |
| `makeComponentPrototype(staticPairs?)` | Create an opaque component-props prototype. |
| `beginRender(prototype, key)` / `endRender()` | Open and close a host element. |
| `setAttribute(name, value)` | Apply an attribute with the host's normal normalization and observation behavior. |
| `setAttributeBool`, `setAttributeNumber`, `setAttributeString`, `setAttributeFunction`, `setAttributeStyle` | Apply a proven attribute kind without changing its host semantics. |
| `beginComponent(constructor, prototype, key)` / `endComponent()` | Open and close a child component. |
| `setViewModelProperty(name, value)` | Apply a dynamic component prop. |
| `setViewModelFull(props)` | Replace a component's complete spread-props set. |

Prototypes are created once per generated module. A missing key is passed as
`undefined`; explicit non-nullish keys and keyed loop paths are delegated to
`valdiKey`. Host parents establish a new child-key scope. Attribute expressions
and spread getters retain authored evaluation order; `key` is not forwarded as
a host attribute or component prop.

### Optional host text and refs

The default compiler ABI stays at 1. A renderer can opt into ABI 2 by setting
`text: 'host'` or by including `'host-ref'` in its `capabilities`. A compiled
module using either option calls `assertValdiCompilerAbi(2)` before any
prototypes are created; an ABI 1 adapter must reject it. Set these options only
after the selected adapter implements the corresponding contract.

- With `text: 'host'`, implement `jsx.appendText(value)`. It writes text under
  the current open host in authored order. Values may be dynamic; the adapter
  must accept strings and numbers, ignore nullish/boolean values, and reject
  other values visibly. It owns retaining, updating, and clearing the text.
  Use the existing `validation.textParents` and `validation.textHosts` to
  restrict where authored text and text hosts can occur. Dynamic values still
  require adapter-side checks.
- With `capabilities: ['host-ref']`, authored host refs use the existing
  generic `jsx.setAttribute('ref', value)` path. Spread refs are included in
  `setValdiAttributes(props)` after normal last-write-wins merging, with each
  getter evaluated once. The host owns ref attachment, replacement, and cleanup.
  Component refs and `children` props remain unsupported.

### Authored text sites and supported hosts

An adapter that needs identity for each authored text site may opt into
`text: 'host'` plus `capabilities: ['host-text-site']`. It must accept compiler
ABI 3 and implement `jsx.renderText(prototype, value, key)`. The compiler
creates one opaque `jsx.makeNodePrototype('#text')` per authored text site.
`key` carries the same ordered keyed-loop path as an element; outside a loop
it is `undefined` and the prototype identifies the site within its parent.
The adapter owns identity, updates, cleanup, and validation of the value.
It must accept primitive strings/numbers, ignore nullish and boolean values,
and reject other non-array values. Arrays of text values arrive unchanged as
one authored site; the adapter owns how their contents are written. Scalar
conditionals keep one site across branch changes. In an array literal that
contains JSX, each distinct JSX/text site is emitted in authored order.

This option allows a text-only root as well as text beneath an open host.
Adapters that only implement ABI 1 or 2 are rejected before prototypes are
created; append-only text retains its ABI 2 contract when this capability is
omitted. `'host-text-site'` is invalid unless `text` is `'host'`.

### Component runtime

An adapter can opt into ABI 4 with `text: 'host'` and
`capabilities: ['host-text-site', 'component-runtime']`. The generated module
checks ABI 4 before registration or prototype creation. ABI 4 requires the
host-text-site writer because `jsx.renderText` is the child sink: it must render
child values, including values returned by `createValdiChildren`. The capability
may be combined with `host-ref`; the adapter must implement each selected
contract.

A single spread of `props(...)` imported from `stylex/src/StyleX` on an intrinsic
supplies its native `style`. Component spreads, shadowed imports and
conflicting attributes keep their normal spread semantics.

ABI 4 accepts `createContext`, `useContext`, `useSyncExternalStore`, `useEffect`,
`useEffectEvent`, `useLinkedState`, `useId`, `useLayoutSnapshot`, `useLazyRef`,
`flushSync`, `ErrorBoundary`, `Suspense`, and `lazy` from `octane`, in addition
to the baseline hooks. Adapters may also export `useInitialValue`, `useReducer` and `memo`.
Each initial value has a compiler-assigned hook slot. At module scope,
`memo(Row)`, `const Row = memo(props => …)` and `export default memo(…)`
wrap a registered descriptor. The adapter handles prop comparison.
These exports are optional in `ValdiComponentRuntimeAdapter` and required
when the authored module imports them.

The layout phase API is optional in the same way: `RenderingPhase`, `getPhase`,
`readLayout`, `writeLayout`, and `flushLayoutSync`. Every module that imports it
calls the adapter, so the adapter owns the app's one queue and phase. Type-only
imports of `RenderingPhase` resolve to the adapter too, so it exports
`RenderingPhase` as both a value and a type. Follow the
[DOM runtime's contract](./tsrx-basics.md#batched-layout-reads-and-writes):
each pass runs every queued read, then every queued write, and a task that
another task queues waits for the next pass. `useLayoutSnapshot` measures in a
read pass, and `getPhase` reports the adapter's own commits as `WRITE`. Valdi
completes the layout of one frame's writes before the next frame's callback
runs, so the queue needs no layout-complete signal from the host.

If an adapter lacks an API, list its exported name in
`validation.forbiddenRuntimeImports`. For example, `['useLazyRef', 'flushSync']`
rejects those named value imports from `octane`, including aliases, and the
implicit `useLazyRef()` hook. Local hooks and type-only imports are still allowed.

If the adapter exports a native `SuspenseProps` type, add `'suspense-props'`
to its ABI 4 capabilities. TypeScript output and both editor views then resolve
`import type { SuspenseProps } from 'octane'` against the adapter module.

The adapter supplies the runtime values and compiler-selected helpers. `createValdiChildren(render)` creates a child value that retains
the authored closure and can be rendered by the adapter under its own component
scope. Component children, JSX-valued props, and render callbacks use this
contract; callbacks return a child value instead of writing into their caller's
active scope. Hooks within render callbacks or deferred JSX remain unsupported;
evaluate parent hooks in component setup and pass their results into the child.

A template block passed as a prop, such as `marker={@{ <label /> }}`,
runs its setup and renders its output each time the receiver renders the
value. A template `@switch` evaluates its condition once. Only the first
strictly matching arm, or the default when none matches, runs. Bindings
declared in an arm stay local to it.

Component tags may select a registered descriptor through props, a member
expression or a computed TSRX tag such as `<{rows[variant]} />`. The selected
descriptor supplies the contextual type of callback props and children. The compiler
evaluates a dynamic descriptor once and includes its identity in the writer key,
so replacing the descriptor cannot reuse a different component's instance.
A function used as a component tag needs module-level registration with
`defineValdiComponent` before the adapter can resolve it.

For TypeScript output and editor projections, component-facing types and values
are resolved from the adapter's native declarations. For example, `OctaneNode`
and `ReactNode` map to `ValdiChild`, component callable aliases map to
`ValdiComponent`, and `JSX` maps to the configured intrinsics module's
`jsx-runtime`. An ABI 4 adapter must expose those declarations. ABI 1–3 adapters
and modules without `component-runtime` retain their existing restrictions.

To restrict the authored intrinsic vocabulary, set
`validation: { allowedTags: ['frame', 'badge', 'text-box'] }` on a renderer.
Only lower-case intrinsic host names are checked, before prototypes are
created. Component names are unaffected; their implementations are checked
normally. An omitted list allows every otherwise-supported tag, while an
empty list allows no authored host tags. This composes with `textParents`,
`textHosts` and `hostProps`; it never overrides other target restrictions.

Editor integrations can already use `compileToVolarMappings` with
`options.renderers` and the renderer's `intrinsics` module. Use the same
default/rules as build-time compilation. The adapter is never executed during
type checking, and an authored leading JSX pragma still takes precedence.

The adapter also owns component instances, scheduling, error recovery, unmount,
hook state, and effect cleanup. Writer calls are not a transaction or a native
renderer implementation supplied by this compiler. If rendering throws, the
adapter must restore its writer and hook scopes.

### Native signals in ABI 5

To use signals with an ABI 4 adapter, add the `signal-bindings` capability
and set `signalsModule` to the adapter's signals entry. Modules that import
signals check ABI 5 before registration. Other modules keep their previous
ABI. `ValdiSignalRuntimeAdapter` describes the extra writer methods.

Use named imports for signal values. The compiler routes static imports from
`octane/signals` to that entry, `octane/signals/core` to
its `/core` subpath and client or server hooks to `/universal`. Bundle these
entries together with `octane/signals/renderer` so they share one graph.
Install owner and declaration hooks once during renderer startup. Resolve
the current render handle with `resolveCurrentSignalHandle` and subscribe
to its committed cell with `getCanonicalBindingHandle`. Attach
`attachNativeReadWitnesses` to the collector to replay cached reads and
check whether a memo is still valid.

When bundling for QuickJS, add `octane-valdi` to the bundler's resolution
conditions for all these entries. Older collectors can keep a weak-map key
alive when its value refers back to the key. This condition stores the
graph's associated values on the nodes instead. Ordinary builds keep
their existing weak maps.

Static components can use the ordinary writer. Components that can read or
bind signals use `signalJsx`. A keyed row that declares a signal gets its
own render scope. An `@try` boundary delegates rendering, pending output and
recovery to the adapter. Put hooks in child components of boundary arms.

### Template children in ABI 6 and 7

Add `template-children` to the component runtime capabilities if the adapter
implements both of these methods. With this capability, registration includes
the authored component name for diagnostics.

- `jsx.renderOnlyText(prototype, value)` receives a host text value at the
  only direct child site of an intrinsic. A single site can still produce an
  array or an empty value. With `signal-bindings`, implement the same method
  on `signalJsx`. Modules using this method require ABI 6.
- `markValdiTemplate(fn)` identifies a zero-argument JSX template passed as a
  value. Return the same function without invoking it. The adapter decides
  where to render it. Modules using this helper require ABI 7.

With this capability, a component child such as `<Slot>{read()}</Slot>`
evaluates once at each site that renders it, even when it has no siblings.
If the receiver skips the child, `read()` never runs. Inline render props
and local JSX helpers stay callable. Use `children={value}` to pass a value
or callback directly, including an imported callback.

The compiler checks the highest ABI the emitted module needs. Writers without
this capability keep their existing text and callback handling.

### Synchronous JSX helpers in ABI 4

Call a module-local helper to build a child value. Its parameters, setup,
branches and early returns behave as ordinary JavaScript. Each returned JSX
expression captures a writer body, which runs where the child renders. The
same applies to local helpers inside a component, render callbacks passed as
props, and callbacks supplied to `.map()`.

```tsrx
function label(name: string, prefix: string) {
	if (!name) return null;
	const text = prefix + name;
	return <span>{text}</span>;
}

export function Greeting(props: { name: string }) @{
	const title = label(props.name, 'Hello ');
	const fallback = () => @{ <span>Guest</span> };
	<div>
		@if (title) { <>{title}</> }
		@else { <>{fallback}</> }
	</div>
}
```

A bare child such as `{fallback}` invokes a parameterless JSX helper in a
host, a fragment, or a component body with siblings. A lone expression in
`<Slot>{fallback}</Slot>` passes `fallback` directly as the `children` prop.
Source typechecking sees the function type of `fallback` even in a sequence.
Pass `fallback()` when the receiver expects a child value. Call parameterized
helpers with their arguments. Helpers must be synchronous and hook-free. A
component can read hooks during setup and pass the resulting values to a helper.

The compiler recognizes a module helper from a direct call, `.call()`,
`.apply()`, `.map(helper)`, or a bare child in a rendered sequence. It follows
local bindings and their `const` aliases. A module function passed only as
a prop can represent a component descriptor. Use
`row={item => label(item, prefix)}` to pass a callback invoking a module
helper. Exported components and functions rendered through tags keep their
descriptor contract. Keep helpers in the same module as their callers and
use a distinct binding for a registered component.

### Hooks

The supported hooks are `useState`, `useMemo`, `useCallback`, `useLayoutEffect`,
and `useRef`. Their imports are routed to the selected adapter. They retain
Octane's compiler-assigned opaque slot convention, including conditional hooks,
dependency inference, and the third state getter.

Adapters must implement the existing generated hook helpers when used:
`hookSlots`, `withSlot`, `__useStateWithGetter`, and `__methodDep`. These are
versioned compiler-to-adapter exports, not promises about a runtime's object
layout. The compiler emits no owner-field access or host memoization protocol.
See [Octane's hook semantics](./differences-from-react.md) for the observable
state and dependency behavior.

Custom hooks that import Octane hooks must pass through the same full compiler
with the same Valdi renderer. The bundler-neutral `output: 'ts'` path does this
for plain `.ts` helpers as well as `.tsrx` components. Cover both with the
renderer registry's default or rules. The default JavaScript path's lighter
plain-module hook-slot pass does not reroute those imports; selecting the target
for a component alone does not adapt that dependency graph.

## Attribute type facts

The compiler uses conservative syntax and lexical proofs for specialized
attribute writers. A caller with a type checker may additionally supply
`valdiWriterFacts`:

```ts
import type { ValdiWriterFacts } from 'octane/compiler';

const facts: ValdiWriterFacts = {
	version: 1,
	expressions: [
		{ start: 42, end: 53, effectiveType: 'number', isNullable: false },
	],
};
```

Offsets are UTF-16 code units into the exact source passed to `compile`, with an
exclusive `end`. Each range must describe one complete authored expression.
The example offsets are illustrative, not facts for a particular component.
Supported effective types are `boolean`, `number`, `string`, `function`, and
`style`; nullability is recorded separately. Facts are trusted input and must
not be reused after source edits. Missing proofs fall back to the generic
writer. The compiler entry does not import a TypeScript checker or native SDK.

## Supported scope and diagnostics

The initial target supports stable module-level function and `const`
components, imported components, fragments, dynamic attributes, ordered
spreads, early returns, conditionals, and explicitly keyed template loops.
Mutable `let`/`var` components and writes to component bindings are rejected.
Both development and production compilation use the same external writer
contract.

A component can receive an inline synchronous render callback as a named prop or as
its single child, for example `<List row={item => <label value={item.name} />} />`
or `<List>{item => <label value={item.name} />}</List>`. The receiving
component invokes the callback inside its active writer scope. Each invocation
emits its JSX at that position. Use an expression body or return the JSX from
a block. Put hooks in a child component when a callback needs component state.
For generic receivers, provide explicit JSX type arguments when a callback
parameter’s type depends on the generic.

Unsupported constructs fail with diagnostics rather than falling back to DOM
code. These include server rendering/hydration, HMR, Octane profiling,
cross-renderer boundaries, namespace component tags, authored host `children`
props and `style`/`slot`/`slotted` elements. `@try` requires ABI 5. Dynamic component tags,
ordinary JSX component children, block props and template switches require
ABI 4. Host refs require the `host-ref` capability;
component refs remain unsupported. Unsupported spread `ref` and host `children` values are checked at
execution time. Unkeyed or asynchronous template loops and slot-keyed hooks
directly inside loops are rejected; put hooks in a keyed child component.

Raw text is rejected by default. Use a host attribute such as a label's value,
or explicitly choose `text: 'ignore'` to discard raw text. `text: 'host'` requires
the corresponding ABI 2 or 3 writer capabilities described above.

Tests execute generated modules against a small synthetic writer recorder and
check diagnostics, source maps, compiler selection, and neighboring targets.
They do not validate a native Valdi application or establish a performance win.
