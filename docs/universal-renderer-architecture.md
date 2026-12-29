# Universal renderer architecture

Status: **experimental executable client architecture**

This document defines the implemented renderer seam intended for
`@octanejs/three` and, later, a ByteDance Lynx/native renderer. It is
deliberately narrower than a general rewrite of Octane's client runtime. The
existing DOM compiler and runtime remain the production renderer; the
universal path is a separate compiler target and runtime module until non-DOM
evidence justifies sharing more machinery.

The separate [Valdi writer target](./valdi-compiler.md) emits calls to an
application-provided writer adapter instead of universal host plans. It does
not change the universal renderer's runtime or ownership model described here.

The central decision is:

> Renderer selection happens while lowering a template. DOM templates keep
> their existing direct codegen. A non-DOM template lowers to an immutable
> static host plan plus dynamic slots and is executed by a separate universal
> core. A renderer driver may expose DOM-like create/update/insert/remove
> operations, but it does not impersonate a DOM and does not own logical tree
> topology.

This answers the tempting simplification directly: most of the seam **can and
should** live at the template boundary. It does not require adding a renderer
field or virtual host calls to every DOM `Block`. A small core-owned topology
and transaction layer is still required because ordering, keyed virtual ranges,
abandonment, refs, and effects are semantics across template operations. A
driver-only DOM facade cannot infer those semantics without fake
`parentNode`/`nextSibling`/comment/fragment objects or mutations during an
uncommitted render attempt.

## 1. Goals and non-goals

The universal client target establishes and proves these seams:

- a dependency-free, declarative renderer registry and ordered filename
  resolver shared by direct compilation, language tooling, Vite, Rspack, and
  Rsbuild;
- a compiler-selected universal target that emits static host plans and
  dynamic value slots instead of runtime JSX or a VDOM;
- normal component composition, props/children, spreads, fragments, early
  returns, template directives, hooks, context, refs, effects, error owners,
  and Suspense owners on that target;
- core-owned logical host records and marker-free ranges;
- a per-root staged transaction that produces one ordered host batch per
  successful commit;
- optional synchronous and asynchronously acknowledged transport boundaries
  around that batch, with a structured-clone loopback proof;
- a non-DOM object driver that proves create, update, insert, move, remove,
  public refs, identity preservation, teardown, commit, and abort;
- renderer-classified event listeners whose committed batch representation is
  transportable and whose in-process dispatch retains the logical owner;
- statically declared renderer-owned props in both DOM-to-universal and
  universal-to-DOM directions, without changing `Block` or guessing renderer
  identity from dynamic ancestry;
- renderer-declared text, visibility, intrinsic-type, and client-only server
  policies plus same-renderer portal support shared by the compiler and bundler
  adapters;
- prepared host acceptance, stable-ID public-instance recreation, host
  lifecycle/local callbacks, prop codecs and resource handles, nested event
  scopes, and retained Activity/Suspense ownership;
- source maps, HMR, profiling, and parallel-`use()` planning on the universal
  compiler branch.

The current implementation does **not**:

- embed React Reconciler or claim complete React Three Fiber, Drei, native, or
  WebGPU parity;
- replace or generalize the DOM compiler/runtime;
- implement a Lynx runtime, Rspeedy integration, or a production worker/native
  host adapter beyond the proving message channel;
- define renderer-neutral style sheets, assets, layout measurement, live host
  serialization/adoption, or cross-renderer portal targets;
- project a universal child suspension or DOM-owner Activity state across a
  mixed-renderer boundary; those are Three integration gates rather than
  partial properties of the host-neutral core;
- promise React Reconciler compatibility;
- make the published experimental universal ABI a stable or supported renderer
  SDK for third-party authors.

## 2. Audit of current ownership

### Compiler and DOM runtime

`packages/octane/src/compiler/compile.js` owns TSRX parsing, hook transforms,
static-template extraction, and the two established codegen modes:

- `mode: "client"` emits direct template-clone DOM code and imports the normal
  `octane` runtime;
- `mode: "server"` emits HTML/streaming SSR code and imports `octane/server`.

The client path is intentionally specialized. Host fragments become hoisted
HTML templates; generated bodies clone and walk concrete DOM nodes and invoke
specialized runtime helpers. Preserving that output is an architectural
constraint, not merely a migration convenience.

`packages/octane/src/runtime.ts` confirms that `Block` is not a renderer-neutral
component record. It is a DOM mount/range record with a `Node` parent,
start/end markers, hydration state, marker ownership, portal behavior,
DOM-specific Activity hiding, and view-transition data. The scheduler, context,
hooks, and effects are intertwined with that representation, but adding a host
vtable to it would put branches and fields on every normal DOM path and would
still leave non-DOM ranges pretending to be nodes.

Consequently, universal rendering does not modify `Block`, `BlockKind`, the DOM
plan shape, or normal DOM helper calls. The mixed-renderer boundary is an
ordinary DOM component/scope that owns a separate universal root.

### Bundler-neutral app configuration

`packages/app-core` owns application configuration independent of a particular
bundler. Renderer selection belongs in its `compiler` section. Config loading
normalizes serializable renderer data; it must not import or execute a renderer
factory. The normalized value can be included in production configuration and
in cache keys without pulling compiler transforms or renderer graphs into the
server runtime.

### Compiler adapters

`packages/octane/src/compiler/bundler.js` owns canonical module IDs, source
eligibility, package discovery, and transform options common to bundlers.
`packages/octane/src/compiler/vite.js` is a Vite adapter over that compiler.
`@octanejs/rspack-plugin` reaches the same bundler-neutral compiler from its
loader, and `@octanejs/rsbuild-plugin` configures that Rspack plugin for its
client/server environments.

Renderer resolution therefore belongs above the adapter-specific HMR dialect.
Vite may still request `hmr: "vite"` and Rspack may request
`hmr: "webpack"`, but the same normalized config and canonical filename must
produce the same renderer descriptor before either dialect reaches codegen.
Rsbuild inherits the Rspack result rather than owning another renderer
resolver.

Language tooling may import the dependency-free resolver directly. It must not
need to instantiate Vite, Rspack, or the full compiler to decide which intrinsic
namespace and target apply to a file.

### Conflicts found in the original DOM-only source

The original source made several DOM-only assumptions that the universal
implementation makes explicit rather than silently working around:

- direct `compile()` originally accepted only client DOM and server HTML modes;
- the Vite adapter described every client module as using the DOM runtime;
- Rspack's loader option surface and Rsbuild's forwarding path had no shared
  renderer descriptor;
- universal SSR/serialization does not exist;
- DOM portals and `Activity` use real DOM ranges and cannot be inherited by a
  native driver;
- the DOM `Block` shape is observably unsuitable as a universal logical record.

The resolution is an additive compiler option and separate runtime, not a
reinterpretation of those DOM contracts.

## 3. Renderer configuration and resolution

The experimental app configuration is declarative:

```ts
export default defineConfig({
	compiler: {
		renderers: {
			registry: {
				three: {
					module: '@octanejs/three/renderer',
					target: 'universal',
					server: 'client-only',
					intrinsics: '@octanejs/three/intrinsics',
					text: 'ignore',
					capabilities: ['visibility', 'portal'],
				},
				object: {
					module: '/src/testing/object-renderer.js',
					target: 'universal',
					text: 'host',
					capabilities: ['visibility'],
				},
			},
			default: 'dom',
			rules: [
				{
					include: 'src/scenes/**/*.{tsrx,tsx}',
					exclude: '**/*.dom.tsrx',
					renderer: 'three',
				},
			],
			boundaries: {
				'@octanejs/three': {
					Canvas: {
						ownerRenderer: 'dom',
						childRenderer: 'three',
						prop: 'children',
						server: 'omit-child',
					},
				},
			},
		},
	},
});
```

The normalized shape is equivalent to:

```ts
interface ResolvedRendererConfig {
	readonly default: string;
	readonly registry: Readonly<
		Record<
			string,
			{
				readonly module: string;
				readonly target: 'dom' | 'universal';
				readonly server: 'render' | 'client-only' | 'unsupported';
				readonly intrinsics?: string;
				readonly text: 'reject' | 'ignore' | 'host';
				readonly capabilities: readonly string[];
			}
		>
	>;
	readonly rules: readonly {
		readonly include: readonly string[];
		readonly exclude: readonly string[];
		readonly renderer: string;
	}[];
	readonly boundaries: Readonly<
		Record<
			string,
			Readonly<
				Record<
					string,
					{
						readonly ownerRenderer: string;
						readonly childRenderer: string;
						readonly prop: string;
						readonly server?: 'omit-child';
					}
				>
			>
		>
	>;
	readonly signature: string;
}
```

Normative resolution rules:

1. `dom` is built in with `server: "render"` and `text: "host"`; it cannot be
   replaced, assigned universal capabilities, or aliased to a universal target.
2. A string registry entry means a universal renderer with
   `server: "unsupported"`, `text: "reject"`, and no capabilities.
3. Renderer aliases are stable lowercase IDs. Renderer module IDs are package
   IDs or project-root IDs, not importer-relative paths or executable config.
4. Filenames are canonical project-relative module IDs with forward slashes.
   Query/hash suffixes do not participate in matching.
5. Rules are ordered and the first matching rule wins. An `exclude` only skips
   its own rule; later rules still participate.
6. Pattern sets and registry keys are canonicalized for a stable signature,
   but rule declaration order is preserved because it is semantic.
7. `server`, `text`, `intrinsics`, and sorted/deduplicated `capabilities` are
   serializable descriptor data and participate in the stable signature.
8. Boundary metadata is keyed by stable package/project-root module ID and
   export name. It declares a distinct owner renderer, child renderer, one
   JavaScript prop name, and optionally `server: "omit-child"`. Omission is
   legal only from a server-renderable owner into a client-only child.
9. An unknown renderer, malformed pattern, unsupported key, or attempt to
   replace `dom` fails during config normalization.
10. No match selects `default`, which itself must name a registry entry.

`normalizeRendererConfig()` and `resolveRendererForFile()` live in the
dependency-free `octane/compiler/renderers` subpath and are re-exported from
the bundler-neutral compiler surface. `@octanejs/app-core` stores the normalized
form in the resolved app config. This is the single resolver for direct tests,
Vite, Rspack, Rsbuild, and Volar virtual files.

The normalized signature is part of transform cache identity. A renderer
module ID is intentionally data, not a callback: changing it changes the
signature and invalidates compilation in every adapter. `rsbuild dev` watches
the Octane config and its imported helpers with Rsbuild's `reload-server` mode
so all Rspack compilers are reconstructed atomically with the new renderer
snapshot.

The boundary table is also normalized and included in that signature. Vite
loads `compiler.renderers` before constructing its compiler plugin and watches
the config dependency graph; Rspack and Rsbuild forward the same normalized
registry and boundary table. Direct compilation and all three integrations
therefore make the same lexical target decision.

### Server-mode rule

Renderer identity resolution is environment-independent. A file cannot become
DOM merely because it entered a server graph. A universal renderer with
`server: "unsupported"` still fails with a serialization/hydration capability
diagnostic. A `client-only` module instead becomes an export-preserving inert
server stub: authored imports, declarations, and setup never execute. The DOM
owner must declare `server: "omit-child"` on the matching boundary; after that
region is removed, any remaining live import/re-export use fails at its authored
location. Side-effect-only imports become no-ops.

The neutral compiler, Vite, Rspack, and Rsbuild attach the same stable client
reference identity to the client module and server stub. Adapter manifests
record that identity beside its concrete browser chunks; the normal client app
graph still owns execution. This is graph/hydration ownership, not
serialization of the universal host tree. Raw Rspack proves the graph split and
reference metadata. Vite and Rsbuild own the application hydration lifecycle
and prove that the existing DOM shell is adopted while exactly one client
region is mounted.

## 4. Compiler contract

The experimental direct-compiler inputs are:

```ts
interface CompilerRendererDescriptor {
	readonly id: string;
	readonly module: string;
	readonly target: 'dom' | 'universal';
	readonly server: 'render' | 'client-only' | 'unsupported';
	readonly intrinsics?: string;
	readonly text: 'reject' | 'ignore' | 'host';
	readonly capabilities: readonly string[];
}

interface CompilerRendererBoundary {
	readonly ownerRenderer: string;
	readonly childRenderer: string;
	readonly prop: string;
	readonly server?: 'omit-child';
}

compile(source, filename, {
	mode: 'client',
	renderer: descriptor,
	rendererBoundaries: normalizedConfig.boundaries,
	rendererRegistry: normalizedConfig.registry,
});
```

Adapters pass `renderer` only for a non-DOM selection. Omitting it follows the
exact pre-existing DOM branch. Passing the built-in DOM descriptor must not be
used as an excuse to rewrite the normal DOM path. Direct compilation passes the
normalized boundary table and registry together whenever a module may contain
an explicitly renderer-owned prop; omitting both retains the byte-identical
no-boundary path.

For a universal descriptor, the compiler:

1. runs the shared TSRX parsing, type erasure, hook-slot, dependency, and
   component analysis that is host independent;
2. lowers host JSX into immutable `host`, `range`, `text`, and `slot` plan
   records while emitting component, props, children, directive, context, and
   keyed-value records for dynamic topology;
3. hoists static host structure once per module and gives each local/imported
   component a stable compiled identity;
4. emits current dynamic expressions as a compact values vector;
5. wraps compiled components with renderer identity metadata and normal
   hook-owner semantics;
6. preserves the normal dependency inference, HMR dialect, profiling metadata,
   and parallel-`use()` warm plans;
7. imports the internal universal ABI from the selected renderer module ID.

A representative shape is:

```ts
const plan = universalPlan('three', {
	kind: 'host',
	type: 'mesh',
	props: { castShadow: true },
	bindings: [['position', 0]],
	children: [
		{
			kind: 'host',
			type: 'boxGeometry',
			bindings: [['args', 1]],
		},
	],
});

export const Box = defineUniversalComponent(
	'three',
	(props) => universalValue(plan, [props.position, props.args]),
	{ module: '@octanejs/three/renderer' },
);
```

This is an explanatory form, not a stable emitted-code golden. The important
ABI is static plan plus dynamic values, not these local variable names.

There is no runtime JSX descriptor walk. A static element is represented once
in the plan; only its dynamic slots are reevaluated. Nested components are
compiler-emitted component records, and render bodies are stable child-region
records. Keyed template control flow uses explicit keys — or a positional key
the compiler synthesizes when `@for` omits `key` — and produces logical
ranges when an item has more than one root.

The selected renderer module is expected to provide the compiler ABI helpers,
normally by re-exporting the experimental universal core alongside
renderer-specific entry points. Universal lowering runs the resulting
JSX-free module through the existing client hook/dependency transform and then
retargets only universal runtime imports to the selected renderer module. DOM
helpers intentionally remain imported from `octane` when a reverse renderer
region contains DOM code. A universal renderer module must re-export the
universal hook/runtime and plan ABI used by the source. The compiler does not
load the renderer module during configuration or compilation. This keeps
configuration cacheable and lets a renderer package define its intrinsic
TypeScript surface without installing a compiler plugin callback.

The lowering is fail-closed. Before the second pass, the compiler proves that
no unowned JSX/TSRX remains in setup statements, dynamic expressions, arrow
functions, or other module declarations. It also validates named `octane`
runtime imports against the universal runtime. Unsupported JSX or hooks
diagnose at the original source location; they can never be erased by the DOM
compiler or turn into an accidental DOM fallback.

### Implemented client syntax

The executable universal target accepts normal Octane component composition:

- local and imported function components, props, render-body children,
  fragments, arrays, null, primitives, and legal early/non-JSX returns;
- JSX anywhere in a module, as in the DOM target. A JSX expression outside a
  component (a module value, a registry entry, a registration, route, or test
  callback) lowers to a renderable value, and a callback that returns it stays
  an ordinary function. A function declared in any statement list, including a
  factory's or callback's body, becomes a component when its own return is JSX,
  exactly as in component setup; a multi-declarator statement declares such a
  component on its own. Render a component through a declared binding
  (`const Screen = () => <view />`), not an inline callback;
- ordered host and component spreads, including later-property precedence,
  `children`, `key`, `ref`, `undefined` removal, and callback replacement;
- `@if`/`@else`, `@switch`/`@case`/`@default`, keyed `@for` with `@empty`, and
  `@try`/`@pending`/`@catch`;
- compiler-assigned hook slots, inferred dependencies, context
  Providers/consumers, refs, insertion/layout/passive effects, suspension,
  error ownership, HMR, profiling, and parallel-`use()` planning;
- `<Activity mode="visible"|"hidden">` when the selected renderer declares
  `visibility`, with retained hosts and renderer-owned effect/event semantics.
- `Children.toArray`/`Children.map` and the `descriptorChildren` marker, so a
  shared `.tsrx` component that enumerates its children compiles for universal
  renderers; scoped blocks and control flow stay opaque single entries.
- `createPortal(children, target)` descriptors, whose execution requires the
  active driver's `portals` capability; renderer metadata may advertise
  `portal` for tooling while component/context/error/effect ownership stays at
  the authored location and only physical host placement is redirected through
  an opaque driver target handle.

Scoped `<style>` (the sibling-scope style model, where a block styles its
siblings and everything below them, with `$class` and `apply`, DOM-only today), cross-renderer portals, async template collections, and live
universal server output remain capability gaps and diagnose rather than
silently changing targets. Static authored text follows the selected
descriptor's `host`/`ignore`/`reject` policy; dynamic primitive materialization
is checked again against the active driver. Renderer-specific host/property
validation belongs to renderer capability metadata or the driver, not to DOM
attribute, class, or style rules in the universal core.

Volar prints a file-local `@jsxImportSource` pragma as part of the mapped
type-only output. Without an explicit override, a leading authored pragma
wins, followed by the selected descriptor's `intrinsics`; DOM files default
to Octane's JSX types (or `octane/strong` in strong mode). DOM and non-DOM files
can therefore assign conflicting types to names such as `line`, `path`,
`audio`, and `source` without merging into a process-global namespace.

Editor integrations that check shared sources against a portable JSX surface
can pass `intrinsics` to `compileToVolarMappings`:

```ts
compileToVolarMappings(source, filename, {
  renderers,
  intrinsics: '@example/portable-intrinsics',
});
```

The type-only override takes precedence over an authored pragma and the
renderer defaults. The chosen renderer and its diagnostics still describe
the runtime target. The override changes neither runtime compilation nor the
original source, and mappings still refer to authored TSRX positions.

Universal source maps compose the lowered intermediate map back to the
original TSRX source. Boundary lowering likewise preserves the authored file
as `sourcesContent`, including when a universal-to-DOM region needs a second
DOM compilation pass.

### DOM byte-identity invariant

With no renderer config, with a config that resolves a file to `dom`, and
before/after adding universal support, normal client DOM output must be
byte-identical for the same compile options. In particular:

- no host interface call appears in a DOM template;
- no renderer ID is stored on ordinary DOM `Block`/`Scope` objects;
- no universal helper is imported by a DOM module;
- DOM SSR output and hydration markers are unchanged;
- existing HMR, profiling, production-slot, and source-map branches retain
  their current behavior.

## 5. Universal plan and root contracts

The types live under the experimental `octane/universal` subpath. They are
exported so the object driver and renderer packages can be implemented, but
they are not yet a compatibility promise.

### Immutable plan

```ts
type UniversalPlanNode =
	| {
			readonly kind: 'host';
			readonly type: string;
			readonly props?: Readonly<Record<string, unknown>>;
			readonly bindings?: readonly (readonly [name: string, slot: number])[];
			readonly propsSlot?: number;
			readonly children?: readonly UniversalPlanNode[];
	  }
	| { readonly kind: 'text'; readonly value?: string; readonly slot?: number }
	| { readonly kind: 'slot'; readonly slot: number }
	| { readonly kind: 'range'; readonly children: readonly UniversalPlanNode[] }
	| {
			readonly kind: 'component';
			readonly renderer: string;
			readonly component?: UniversalComponent;
			readonly componentSlot?: number;
			readonly propsSlot?: number;
			readonly keySlot?: number;
			readonly children?: readonly UniversalPlanNode[];
	  }
	| {
			readonly kind: 'if';
			readonly conditionSlot: number;
			readonly then: UniversalPlanNode;
			readonly else?: UniversalPlanNode;
	  }
	| {
			readonly kind: 'switch';
			readonly valueSlot: number;
			readonly cases: readonly (readonly [unknown, UniversalPlanNode])[];
			readonly default?: UniversalPlanNode;
	  };

interface UniversalPlan {
	readonly renderer: string;
	readonly root: UniversalPlanNode;
}
```

`host` is a renderer intrinsic, not necessarily a node. `range` is logical and
never reaches a driver as a comment or fragment. `slot` may materialize a
primitive, another plan value, a nested component, a keyed list, an array, or
emptiness. Dynamic records implement component props/children, conditional
branches, keyed loops, try/pending/catch ownership, and Providers without
turning the template back into JSX. Plan construction validates and freezes
static records so a renderer cannot observe a half-mutated plan.

Same-renderer portals enter that plan as an opaque renderable descriptor rather
than a host node:

```ts
interface UniversalPortalValue {
	readonly children: UniversalRenderable;
	readonly target: unknown;
	// Plus a private immutable runtime discriminator.
}

declare function createPortal(
	children: UniversalRenderable,
	target: unknown,
): UniversalPortalValue;
```

The raw target remains local to materialization and target preparation. It is
never treated as a host, serialized as a host prop, or inserted into logical
children.

### Logical records

Each universal root owns records with a core ID, key, kind, host type/props,
logical parent, and ordered logical children. Range and portal records have no
physical host instance. Flattening a range yields its physical host descendants
only when commands are planned for a concrete parent. A portal is instead a
logical placement boundary: its descendants flatten beneath its registered
target handle and never leak into the authored physical parent.

This topology provides three things a driver must not emulate:

- the before-position for insertion or movement through a marker-free range;
- survivor identity for keyed multi-root values;
- the committed baseline against which an uncommitted draft is reconciled.

A keyed range reorder reuses records and nested component owners when key,
record kind, host type, and component identity are compatible. It may emit
explicit `move` commands, but it never deletes and recreates a surviving host
or hook owner merely because a sibling range moved. Correct final order and
survivor public-instance/hook identity are guaranteed.

### Driver and commands

The deliberately small driver surface is DOM-like in vocabulary, not in data
model:

```ts
interface UniversalPortalTargetHandle {
	readonly $$kind: 'octane.universal.portal-target';
	readonly renderer: string;
	readonly root: number;
	readonly id: string | number;
}

type UniversalHostParent = number | null | UniversalPortalTargetHandle;

type UniversalHostCommand =
	| { op: 'create'; id: number; type: string; props: Readonly<Record<string, unknown>> }
	| { op: 'update'; id: number; props: Readonly<Record<string, unknown>> }
	| { op: 'recreate'; id: number; type: string; props: Readonly<Record<string, unknown>> }
	| { op: 'insert' | 'move'; parent: UniversalHostParent; id: number; before: number | null }
	| {
			op: 'event';
			id: number;
			type: string;
			listener: { id: number; priority: 'discrete' | 'continuous' | 'default' } | null;
	  }
	| {
			op: 'lifecycle' | 'local-callback';
			id: number;
			type: string;
			listener: { id: number } | null;
	  }
	| { op: 'visibility'; id: number; state: 'hidden' | 'visible' }
	| { op: 'remove'; parent: UniversalHostParent; id: number }
	| { op: 'destroy'; id: number };

interface UniversalHostBatch {
	readonly renderer: string;
	readonly version: number;
	readonly commands: readonly UniversalHostCommand[];
}

interface UniversalPortalTargetRegistration {
	readonly handle: UniversalPortalTargetHandle;
	release(): void;
}

interface UniversalPortalTargetContext<Container> {
	readonly container: Container;
	readonly renderer: string;
	readonly target: unknown;
	readonly transported: boolean;
	createPortalTargetHandle(id: string | number): UniversalPortalTargetHandle;
}

interface UniversalPortalCapability<Container> {
	prepareTarget(
		context: UniversalPortalTargetContext<Container>,
	): UniversalPortalTargetRegistration;
}

interface UniversalHostDriver<Container, PublicInstance> {
	readonly id: string;
	readonly capabilities?: {
		readonly text?: 'reject' | 'ignore' | 'host';
		readonly localHostCallbacks?: boolean;
		readonly visibility?: boolean;
		readonly mutableBatches?: boolean;
	};
	readonly events?: {
		classify(name: string): {
			type: string;
			priority?: 'discrete' | 'continuous' | 'default';
		} | null;
	};
	readonly updates?: {
		classify(type: string, previous: object, next: object): 'update' | 'recreate';
	};
	readonly mutations?: UniversalHostMutationCapability;
	readonly portals?: UniversalPortalCapability<Container>;
	prepareBatch(
		container: Container,
		batch: UniversalHostBatch,
		context: UniversalHostCommitContext,
	): UniversalPreparedHostBatch;
	getPublicInstance(container: Container, id: number): PublicInstance | null;
}

interface UniversalPreparedHostBatch {
	apply(): void;
	afterAccept?(): void;
	abort(): void;
}

interface UniversalAsyncPreparedHostBatch {
	apply(
		acknowledge: (message: UniversalTransportAcknowledgement) => void,
	): Promise<void>;
	afterAccept?(): void;
	abort(): void;
}

interface UniversalHostCommitContext {
	invokeLocalCallback(listener: number, args: readonly unknown[]): unknown;
}
```

`parent: null` means the root container. A numeric parent names a core host
record. A portal parent is an opaque, immutable handle minted by the current
root through the driver's `prepareTarget()` call; the raw target never enters a
host batch. IDs and `before` references otherwise name core records, not driver
object identity. `remove` detaches a live instance; `destroy` releases its
renderer-owned resources. `recreate` keeps the core ID and logical children
while replacing the public instance, transferring final placement, callback/ref
ownership, and disposal in one accepted commit. `visibility` changes physical
presentation without deleting logical ownership.

Portal target registration is transactional. The core validates that the
returned handle was minted for the active renderer and root, reuses a committed
registration when a rerender resolves to the same handle, and calls `release()`
exactly once when staged work aborts or fails, an accepted portal is removed or
retargeted, or the root unmounts. Retained Suspense keeps the committed target
registration and hidden host identity until reveal or deletion.

`transported` tells the capability whether commands will cross the optional
commit transport. Only the opaque handle may appear there. A transport-capable
renderer can map a serializable/root-registered target token to that handle; a
local-object renderer must reject instead of sharing its target object. The
Three driver therefore rejects transported `Object3D` targets and also rejects
stale, foreign-root, and concurrently cross-root targets before host mutation.

`version` is a monotonic prepared-batch sequence, so aborted attempts may leave
gaps in the versions observed by a driver. Drivers order accepted batches by
their increasing values and must not interpret a gap as a missing commit.

`prepareBatch()` validates and may stage host resources without mutating the
public host. It returns an abortable token. `apply()` is the acceptance point;
after it begins, a thrown error is an accepted commit fault rather than a
rejected preparation. `abort()` releases unpublished staged ownership exactly
once. Both synchronous and asynchronous prepared tokens may expose
`afterAccept()`, which the core calls after publishing listener ownership and
before lifecycle, ref, and layout delivery. A synchronous driver's
`afterAccept()` is the only phase that may invoke classified local host callbacks
through its commit context. An asynchronous token receives no such context, so
its `afterAccept()` is adapter-local work only and never enters a transport
message.

Events are an explicit optional driver capability. `classify()` decides which
prop names are renderer events, supplies the renderer-facing type and priority,
and leaves every other callback/property under ordinary prop semantics. The
core emits listener IDs and priority metadata in `event` commands; handlers
themselves remain on the logical owner. Update, replacement, removal, and host
teardown all update the registry transactionally. An in-process driver can
dispatch the ID synchronously against the committed public instance, while a
future transport can serialize the descriptor and return that ID with its
native payload. This is not DOM delegation and does not create a React
synthetic-event layer.

One platform event may call `root.eventScope(priority, fn)` to pin the accepted
listener table while it delivers target, ancestor, hover, or missed listener
IDs. Nested scopes must keep the same priority, and scheduled work flushes once
when the outer scope closes. A transported event message carries one priority
and an ordered delivery list; `dispatchTransportEvent()` validates its root and
accepted batch version before expanding the whole message inside one such scope.

Host props pass through a codec as serializable values, root-scoped resource
handles, or explicit unsupported results. Each encoding call receives its own
context; codecs may retain its host type, prop name, input value, and resource
handle factory across later props and renders. The input value remains the
caller's value, while a successful `value` result is cloned for the host batch.
Event, lifecycle, and local-callback
functions become listener IDs rather than entering a batch. Styles, asset
loading, layout, and specialized collection attachment remain optional
extensions rather than mandatory methods every driver must fake.

### Root transaction

```ts
interface UniversalRoot<P> {
	readonly renderer: string;
	prepare(component: UniversalComponent<P>, props: P): UniversalPreparedAttempt;
	render(component: UniversalComponent<P>, props: P): UniversalPreparedAttempt;
	renderAsync(component: UniversalComponent<P>, props: P): Promise<UniversalPreparedAttempt>;
	eventScope<T>(priority: UniversalEventPriority, run: () => T): T;
	dispatchEvent(listener: number, payload: unknown): unknown;
	dispatchTransportEvent(message: UniversalTransportEventMessage): readonly unknown[];
	flushTransport(): Promise<void>;
	unmount(): void;
	unmountAsync(): Promise<void>;
}

interface UniversalTransaction {
	readonly status: 'prepared' | 'committed' | 'aborted';
	readonly batch: UniversalHostBatch;
	commit(): void;
	commitAsync(): Promise<void>;
	abort(): void;
}
```

During `prepare`, the core evaluates the component, materializes a blueprint,
prepares any portal target registrations, reconciles draft records, and stages:

- ordered host commands;
- root-scoped portal registrations and their release paths;
- the next logical topology and hook cells;
- ref detach/attach work;
- insertion, layout, and passive effect work.

It then asks the driver/transport to prepare the immutable batch. This may
allocate unpublished host resources, but it cannot mutate the public host.
Suspension returns a suspended attempt and retains the last committed topology.
A thrown render error discards the draft. A newer prepare aborts the older
prepared transaction. Explicit abort discards all staged work and invokes the
prepared token's abort path, so all three paths produce zero visible host
mutation and zero leaked staged instances.

A successful commit has this phase ordering:

1. exactly one prepared token `apply()` acceptance;
2. publish logical topology, listener ownership, and committed hook state;
3. invoke `afterAccept()` local callbacks;
4. insertion-effect cleanups and creates;
5. layout-effect cleanups and old ref detach work;
6. deliver host lifecycles after final placement;
7. public ref attaches and layout-effect creates;
8. passive cleanups followed by passive creates in a later microtask if the
   hook/root is still current.

Pending passive work is flushed before the next universal render attempt. This
keeps two same-turn commits distinct instead of dropping or merging the first
commit's passive phase. Cleanup walks retain the previous render's declaration
order even when removed hooks and dependency-changed hooks share a phase.

Universal roots use the host's standard `queueMicrotask` by default. A runtime
without that global must pass `scheduleMicrotask` in `UniversalRootOptions` so
updates, retries, passive work, and asynchronous error propagation keep the
host scheduler's ordering and error channel. Transition and deferred renders
wait for a host task of their own instead, posted as the DOM runtime posts
its transition task (`scheduler.postTask`, then `MessageChannel`, then
`setTimeout`). A runtime can pass `scheduleTask`; one with no timers and no
`scheduleTask` renders that work on its microtask scheduler.

Within the host batch, the core orders creates/updates/recreates, callback and
event descriptors, detach/removes, placements (`insert`/`move`), descendant-
first hides, ancestor-first reveals, and final destroys so every referenced
instance exists before placement and no destroyed instance remains attached.

The driver must validate atomically so commit rejection cannot leave a partial
host tree. Cleanup/ref/effect work is deliberately held until host acceptance:
a rejecting driver leaves the previous logical topology, refs, and effects
intact. Once accepted, user callbacks may still throw; the transaction is then
finalized as host-committed and removed from the root's pending slot. The core
continues later ref/layout work before rethrowing the first callback error, so a
throwing insertion effect or layout cleanup cannot strand an accepted host
tree with permanently unattached refs. Such an error is a commit-phase fault,
not an abandoned render attempt.

`render()` is the synchronous convenience form: prepare and immediately commit
when preparation succeeds. `unmount()` emits one final remove/destroy batch,
runs insertion/layout cleanups and detaches refs synchronously, defers mounted
passive cleanups, and disposes the root owner.

### Optional transport

```ts
interface UniversalCommitTransport<Container> {
	readonly mode?: 'sync';
	prepareBatch(
		container: Container,
		batch: UniversalHostBatch,
		prepareLocally: (batch: UniversalHostBatch) => UniversalPreparedHostBatch,
	): UniversalPreparedHostBatch;
}

interface UniversalAsyncCommitTransport<Container> {
	readonly mode: 'async';
	prepareBatch(
		container: Container,
		batch: UniversalHostBatch,
		identity: {
			protocol: 1;
			renderer: string;
			root: number;
			version: number;
		},
	): UniversalAsyncPreparedHostBatch;
}
```

Three can omit a transport and mutate its scene graph synchronously. A future
Lynx driver may serialize the ordered batch, coalesce platform messages, or
hand it to another thread. Legacy transports preserve the synchronous prepared
token. An asynchronous transport instead returns a token whose `apply()` takes
an acknowledgement callback and returns a completion promise. It deliberately
does not receive the synchronous `prepareLocally` closure: a local token would
introduce a second, conflicting acceptance point beside the remote
acknowledgement. For the same reason, creating an async-transport root with a
driver that declares `localHostCallbacks` is rejected; async `afterAccept()` has
no core callback-invocation capability.

The callback is the irreversible acceptance point. Promise rejection before it
is a rejected preparation: the accepted host tree, listener table, refs, and
effects remain unchanged and staged ownership aborts. Scheduled event work,
including a render already placed on the async chain, and suspended replay state
remain paused while teardown awaits acknowledgement and resume if teardown is
rejected. Rejection after acknowledgement is a commit
fault: accepted topology remains public, the async token's local
`afterAccept()` runs, lifecycle/ref/layout delivery finishes, and the completion
promise rejects without rollback. During accepted teardown `afterAccept()` runs
before logical disposal, effect cleanup, and ref detachment. Resolution without
acknowledgement is a protocol error.

The proving adapter uses a real asynchronous `MessageChannel`. Every commit,
acknowledgement, completion, rejection, fault, and event message carries protocol,
renderer, root, and batch version identity. The host accepts strictly increasing
versions but permits gaps from abandoned preparations. The client accepts an
acknowledgement only for its pending root/version and accepts an event only for
the currently accepted version. Wrong protocol, renderer, root, duplicate, and
stale messages cannot publish work.

Messages use the structured-clone value domain rather than JSON. When a root has
any transport, an ordinary prop without a renderer codec is cloned through the
same strict serializable-value validator; functions, symbols, cycles, and class
instances fail before the message is sent. Renderer event and lifecycle functions
stay in the core-owned table and cross only as listener IDs. Resource and portal
targets cross only as validated root-scoped handles.

`commitAsync()`, `renderAsync()`, and `unmountAsync()` are the acknowledged direct-
root entry points. Refs, lifecycle callbacks, layout effects, and teardown
cleanups become visible only in the acknowledgement callback, after the adapter
has installed its cloned public-instance/layout snapshot. `flushTransport()`
waits for state work scheduled by transported events and settled Suspense
replays. If teardown is provisional, a flush first waits for its completion
without consuming the direct caller's error, then drains any work resumed by a
pre-acknowledgement rejection or stops after accepted teardown. Such work waits
behind a direct transaction already awaiting acknowledgement, then renders
against the latest accepted component and props.
Repeated `unmountAsync()` calls share the in-flight teardown promise through
remote completion, including any post-acknowledgement fault. The existing
synchronous methods and transports retain their behavior; a root configured
with an async transport fails clearly if a synchronous commit/render/unmount
entry point is used. Async mixed DOM-boundary ownership remains a later
scheduler integration gate rather than pretending a DOM layout effect can await
a remote host.

## 6. Nested owners and renderer identity

Every compiled nested function component has its own universal owner record.
That owner holds compiler-assigned hook cells, context ancestry, error and
pending ownership, refs, insertion/layout/passive effects, suspended retry
subscriptions, and keyed identity. Component render bodies and Providers are
logical ranges rather than physical driver hosts. Deleting or replacing a
subtree disposes owners deterministically; reordering compatible keyed
component ranges preserves the owner, hook state, and public host instances.

Hook mutations use transaction-local copy-on-write state. A suspended, thrown,
superseded, or explicitly aborted attempt cannot publish draft hook cells,
effect/ref work, event handlers, or host allocation. `@try` owns sticky caught
state and a reset callback, and `@pending` may retain the prior committed range
while a retry is pending. Context Providers and consumers work between
universal owners and inherit a bridged DOM ancestry when entered through a DOM
boundary.

That copy-on-write state includes a render-phase write to a `useRef` object's
`current`. Until the attempt commits, code outside it, such as an event handler
or a timer, reads the committed value, and a discarded attempt discards the
write. An event delivered between `prepare()` and commit runs the committed
handler, so its props, state, and refs all come from the same committed render.
Work that must observe the new values, such as mutating a host-owned data
source, belongs in a layout effect, which runs after commit publishes hook
state, not in the render body.

Visibility is inherited through owner records. Hidden Activity and retained
Suspense hosts keep logical/public identity, resources, state, and insertion
effects while public refs, layout/passive effects, and event delivery disconnect.
Initially hidden hosts do not publish refs; reveal attaches the latest ref to
the preserved public instance. A recycling driver's physical attachment
notification cannot reconnect a logically hidden ref. Hidden Activity contains
suspension and retains its accepted range without activating an outer fallback;
ordinary errors still reach the enclosing error boundary. Retained Suspense's
fallback is a coexisting visible owner, not a replacement for its hidden
primary, and repeated pending renders cannot duplicate either range. Host
visibility commands are capability-gated and transactional, so an aborted or
rejected transition leaves the accepted tree unchanged. See the
[Activity audit](./activity-audit.md) for the React reference and executable
coverage.

The universal runtime preserves Octane's compiler-assigned slot model,
dependency inference, current-state getter, and parallel-`use()` behavior.
Hook and HMR updates batch through the universal root's microtask scheduler;
`flushUniversalSync` lets a renderer package drain direct roots inside its own
host scheduler boundary. The Three package composes that drain with Octane's
DOM `flushSync`/`act`, so direct Three roots and DOM-owned `Canvas` boundaries
settle under one public scheduling call without making DOM scheduling part of
the universal ABI.

For fine-grained native host updates, `universalHostBinding(source, select)`
accepts a source with `get()` and `subscribe(notify)` methods as an ordinary host
property value. A scoped `signal$` from `octane/signals` is one such source.
The root shares one subscription per source, reads a notified source once for
its bound hosts, and publishes changed selected properties in an accepted host batch. This
updates the host without rerunning the component or its effects; a later
component render reads the latest source value. Bindings are released when
their host is replaced, hidden, or unmounted. They are opt-in for local direct
roots and host properties the driver can update in place. Transported roots,
DOM-owned bridges, event props, and specialized compact `universalFor` leaf
descriptors do not support this path. In-process codec-free drivers without an
update classifier or transport can also supply `driver.mutations`
(`commitTextUpdate`, `commitPropUpdate`, `resetAfterCommit`, and optional
two-phase `prepareStyleEntry` / `commitStyleEntry`) to apply host-binding
updates without building a command batch, and `capabilities.mutableBatches` to
skip `Object.freeze` on transient batches and props.

Both of these optional host paths stay out of renderers that never use them.
The first `universalHostBinding()` call installs the subscription, flush, and
binding-only transaction code, so a root without bindings never reaches it.
Template programs are opted into by the driver: the `templateProgramMount`,
`templateProgramRuns`, and `collapsedTemplateMount` capabilities take effect
only when the driver also passes `templates: universalHostTemplates`. Without
it those trees mount and update through ordinary host commands. The Lynx
background driver passes it; Three does not, and so ships none of the program
preparation, collapsed-template, or compact template update code.

Transition, deferred, action, and form updates queue in lane-tagged transition
batches. Urgent work renders first on the microtask flush, and transition work
rebases over it in a later host task, time-sliced (§6). `memo` does not yet
provide a render bailout; that optimization gap does not weaken transactional
ownership.

Renderer identity is explicit at every durable boundary:

- resolved config yields renderer/module/target plus server, text, intrinsic,
  and capability metadata for a filename;
- a compiled universal component carries immutable renderer metadata;
- every static plan carries its renderer ID;
- a universal root owns the driver and renderer ID;
- every batch carries that ID;
- a host boundary carries owner-renderer/child-renderer metadata.

The root checks component metadata, plan materialization checks plan identity,
the boundary checks its root, and the driver checks root/container/batch
identity. Development diagnostics name both sides of a mismatch.

There is no mutable `currentRenderer` used to choose host behavior. The
universal hook implementation may use a synchronous render-attempt cursor in
the same way a hook runtime needs a current owner, but renderer identity comes
from that attempt's root owner and is never changed to select a nested host.
Durable callbacks close over the owner:

- state/reducer setters schedule their root owner;
- a suspended thenable schedules that same owner when it settles;
- refs and effects stay on the transaction/root that prepared them;
- a mixed-boundary invalidation closes over its DOM scope owner;
- an async retry re-enters through the owning root rather than consulting a
  process-global renderer.

A settled thenable's first observed settlement retries on its own microtask, so
ordinary data reveals immediately. A retry can suspend again on a thenable
already seen to settle. That happens when its owner publishes `status` on a
later task, or when `use()` reads a status React does not recognize, such as
router-core's `'resolved'`. In that case the retry waits for the thenable's next
notification, then yields one macrotask, as the DOM runtime and React's
Scheduler do. Retrying on the microtask would re-render forever and starve the
timer or native callback that ends the suspension. Local and root replays,
transition holds, hidden Activity, and suspensions a reverse-region DOM child
routes to its universal owner all share this subscription. It still goes
through `then`, so a reusable custom wakeable is not polled. `use()`
instruments only a thenable with no `status`. It leaves any status it did not
write untouched and treats it as pending, matching React's `trackUsedThenable`.
A universal root hosted in a DOM boundary also resumes through the DOM
runtime's listeners, so both runtimes must pace for that path. See
[retry pacing](../packages/octane/audit/SUSPENSE_DIVERGENCE.md#13-retry-pacing-after-an-already-settled-wakeable).

Transition work renders in a later host task, as the DOM runtime's does. So
does a suspended transition's retry once its data settles, unless the retry
also reveals a fallback an urgent render committed: that reveal keeps the
microtask.

A transition render in that task yields to the host between owners (components,
keyed `@for` rows, and scoped branches) once its ~5 ms budget is spent, and
resumes in the root's next task. Yielding claims each remaining owner, which
fixes its identity and position, and queues the continuation that renders it;
continuations run in the order an unsliced render would reach them. A paused
render is a staged attempt: nothing reaches the host until its last owner has
rendered. Urgent work, a newer transition, or a direct `render()` reaching the
root while it is paused discards it, requeues its transitions, and starts over.
A drain (`flushUniversalSync`, `act`, or a transported root's
`flushTransport()`) finishes it without yielding, as does the first task after
it has been paused for 5 s. On an asynchronous transport (Lynx), the batch
version is taken when the last slice commits, so a preempted render consumes
none and the host acknowledges versions in order. A render that discards its
output, through a throw or a render-phase update, first runs what it deferred,
so slicing changes neither what renders nor which error a boundary catches.
An update that a running Action adds to a transition whose render is paused also
starts that render over: the owners it has passed would miss the update.

A suspended transition's retry in that task yields the same way, and its 5 s
count from the retry. Pausing it only lets work arrive in between, and that work
does what it does when it reaches the root just before the retry. A newer
transition waits for the retry. Urgent work or a direct `render()` cancels it,
and one render then takes every scheduled transition, within the retry's 5 s. An
uncaught error in the retry, or in that render, ends every scheduled transition.
A store that changes in a newer transition or a running Action does not cancel
the retry, so owners it has already rendered show the old value in its commit.

The render that starts over has the `useMemo` promises the retry started with, so
it does not wait for the same data again. Promises that the retry's own slices
created are requested again; their `cache()` results stay with the transition. A
compact list's rows and compiler leaf rows still render whole
([#3459](https://github.com/octanejs/octane/issues/3459)).

A root inside a DOM boundary, such as Three's `Canvas`, renders transition work
as a DOM transition of its owner, in the DOM's transition task: the boundary
re-renders inside `startTransition`, and the root's render yields when the DOM
slice rendering it spends its budget. The DOM resumes it in that slice's
deferred work, before the DOM render commits, so a throw in a later slice
reaches the same DOM boundary. A DOM render that preempts or discards the
boundary's render discards the paused root render with it, which restarts with
the boundary's next render. There a newer transition discards a paused retry too,
and both render together. A direct render, such as a `Canvas` prop change or its
first mount, still renders whole. Queued transition work
carries the root owner and renderer identity exactly as urgent updates do;
introducing a mutable renderer switch is not an option.

## 7. Explicit mixed-renderer boundaries

File rules select a lexical default; they do not implicitly reinterpret an
arbitrary child. Switching renderer is an explicit boundary owned by a
renderer package. The implemented package-facing authoring form is:

```tsx
<Canvas>
	<Scene overlayTarget={overlayRoot} />
</Canvas>

// Inside Scene.three.tsrx:
<group>
	<mesh />
	<DOMRegion target={overlayTarget}>
		<button>DOM overlay</button>
	</DOMRegion>
</group>
```

Here `Canvas.children` is declared as `dom -> three`, and
`DOMRegion.children` is a separate `three -> dom` boundary. The declarations
live in normalized compiler configuration under stable module/export
identities. The static analyzer resolves default, named, aliased, and namespace
imports, respects lexical shadowing and type-only imports, and lowers only the
declared prop. This is package/module metadata, not ancestry guessing,
bundler-private metadata, or a mutable runtime renderer switch.

A concrete `Canvas` component owns and creates its renderer root, so application
authors do not pass a low-level root prop in this form. The executable object
proof uses exactly this wrapper shape. `createUniversalHostBoundary(renderer)`
is the lower-level primitive used inside that wrapper and deliberately accepts
an already-created root so a real renderer package controls its container,
driver, and resource lifetime. In the reverse direction, `DOMRegion` receives
an explicit `HTMLElement` or ref target and owns one child container plus one
ordinary DOM root below it.

For example:

```ts
compiler: {
	renderers: {
		boundaries: {
			'@octanejs/three': {
				Canvas: {
					ownerRenderer: 'dom',
					childRenderer: 'three',
					prop: 'children',
					server: 'omit-child',
				},
				DOMRegion: {
					ownerRenderer: 'three',
					childRenderer: 'dom',
					prop: 'children',
				},
			},
		},
	},
}
```

Ordinary JSX precedence still applies. An explicit boundary prop after a
spread is representable and wins. A later spread that could replace the
renderer-owned prop is rejected with a source diagnostic; the compiler does
not guess at runtime. Nested declared boundaries are independently lowered by
their owning renderer.

The compiler replaces each region with an opaque stable descriptor:

```ts
interface RendererRegion<P> {
	readonly ownerRenderer: string;
	readonly childRenderer: string;
	readonly component: unknown;
	readonly props: P;
}
```

`rendererRegion(owner, child, component, props)` validates that the identities
are distinct and that the child body is executable. The compiler keeps the
component stable and puts render-time captures in `props`, so an owner update
does not reset the child tree. For DOM-to-universal regions it emits a
universal plan/component directly. For universal-to-DOM regions it reserves
the explicit region during universal lowering, then runs that region alone
through the normal DOM compiler. This shared descriptor is the mechanism from
which both `Canvas` and the low-level `DOMRegion` host follow; no tag name is
hard-coded. A future Drei `Html` port can build positioning and occlusion policy
on this seam without changing the descriptor.

`createUniversalHostBoundary(renderer)` exposes runtime metadata with this
shape:

```ts
interface UniversalBoundaryMetadata {
	readonly id: string;
	readonly ownerRenderer: string;
	readonly childRenderer: string;
	readonly childrenProp: string;
}
```

The experimental DOM boundary receives an already-created universal root and
the compiler-owned region in `children` (the direct `component`/`props` form is
also available to low-level callers). It is an ordinary void DOM component:

1. render calls `root.prepare()` and therefore performs no host mutation;
2. it reads parent context through the existing DOM `useContext` owner;
3. it commits the prepared transaction from the boundary's existing DOM layout
   effect, so an abandoned DOM render never commits the object host;
4. render errors thrown by the universal component continue through the
   surrounding DOM error route;
5. universal refs attach and universal layout effects run inside that boundary
   layout commit, before later ancestor layout effects;
6. boundary cleanup unbridges and unmounts the universal root.

Because the DOM boundary intentionally adds no `Block` rollback field, it
installs a same-turn abandonment guard for each prepared or suspended attempt.
A successful synchronous DOM layout commit disarms the guard. If a later
sibling throws and that layout commit never occurs, the guard aborts the
attempt and releases initial root ownership before an async retry can mutate
the object host. A future concurrent/off-screen boundary protocol should
replace this guard with explicit DOM WIP rollback registration.

No `Block` field, `BlockKind`, fake node, marker, or DOM plan change is needed.
Universal state updates call the captured boundary invalidator, which schedules
the existing owning DOM scope and prepares the next external transaction.

On suspension, the boundary keeps the previously committed external host tree
(or an empty tree on initial mount), commits nothing, and schedules the
boundary owner after settlement. It does not yet project universal suspension
into the parent DOM `@pending` UI or inherit DOM transition-hold timing. That
is a separate boundary protocol gate. Likewise, wrapping the DOM boundary in a
DOM `<Activity>` does not yet propagate inherited visibility into the external
root; portable Activity inside the universal renderer is implemented, while
cross-boundary offscreen ownership remains a Three integration gate.

Parent context, error ownership, suspension retry, and deterministic teardown
remain attached to the component owners on both sides. A universal root under
the DOM boundary reads an enclosing DOM Provider and routes synchronous render
errors to its enclosing DOM owner; nested universal Providers and
`@try`/`@pending` owners operate inside the region. The reverse descriptor
contains a normally compiled DOM component. Three's `DOMRegion` mounts it into
one owned child container below the explicit target while preserving the
universal owner that supplied it. Moving the target preserves that container,
DOM root, local state, and node identity; deletion unmounts and removes it.

`DOMRegion` is not Drei `Html` and is not the WebXR DOM Overlay API. It defines
no positioning, occlusion, transforms, styling, or layout contract; those are
higher-level renderer-package concerns.

Live universal host serialization and adoption remain unsupported. A renderer
with `server: "unsupported"` still fails rather than compiling as DOM. A
`client-only` renderer instead preserves exports through an inert server stub,
omits its declared child region from the DOM SSR body, and links the shell to a
single client-region client graph while recording stable manifest identity.

## 8. Object renderer proof

The object driver is an executable protocol probe, not a proposed application
renderer. Its container holds an ordered root `children` array, a map of public
instances, and the committed batches. Each public instance has a stable core
ID, type, props, and ordered child array.

Before touching the live container, the driver simulates and validates every
command against copied IDs/relationships. Only a valid full batch is applied,
then recorded once. This proves the atomic driver contract without DOM nodes.

The object driver and executable fixtures demonstrate:

- initial create and insert;
- props update without identity replacement;
- public-instance recreation under a stable logical ID, with child transfer,
  old/new ref churn, local callback cleanup/setup, and post-placement lifecycle;
- insertion before an existing sibling;
- keyed movement, including a multi-root logical range, with survivor object
  identity and nested component hook ownership preserved;
- local and imported nested components, props/children, spreads, every normal
  template directive, Providers/consumers, early returns, errors, and retained
  suspension;
- remove followed by resource destroy;
- public callback/object ref attachment after commit, detachment on accepted
  hide/change/teardown, and reconnection of the current ref on reveal;
- insertion/layout/passive effect ordering around the batch;
- prepared-token abort, render error, and suspension with no public mutation
  and exact staged-resource release;
- a live allocated-instance count that remains unchanged across abandoned
  attempts;
- event classification, registration, replacement, removal, dispatch against a
  committed public instance, nested delivery scopes, priority metadata, and
  teardown;
- Activity and retained Suspense visibility with host/state identity,
  capability failure, ref/effect/event behavior, fallback coexistence, reveal,
  rejection, and aborted/rejected transactions;
- one recorded batch for each successful root commit and one teardown batch.

The asynchronous loopback proof adds a separate client/public snapshot around
the object host. A real `MessageChannel` structured-clones batches and replies,
so the receiving host cannot observe source object identity or callback
functions. Its executable cases cover delayed acknowledgement, pre-ack
rejection, post-ack fault, acknowledged teardown, native event scopes,
root/version rejection, and ref/layout visibility.

The portal half of the wire claim remains covered by
`universal-portals.test.ts`: that focused driver structured-clones every batch
and proves that only the opaque root-scoped portal handle, never its raw target
object, reaches placement commands.

A focused portal-capable proof driver separately demonstrates physical target
isolation, logical context and host identity, retargeting, retained Suspense,
opaque transported handles, foreign-handle rejection, and exact registration
release across abort, supersession, host rejection, removal, and unmount. The
plain object driver intentionally rejects portal-parent commands because it
does not declare that capability.

Text is represented as a `#text` host only because the object driver declares a
text capability. Materialization rejects a driver that has not opted into that
capability. The spelling is an internal convention for this proof, not a
requirement that Three or Lynx allocate text nodes.

## 9. Optional capabilities and extensions

The core protocol is intentionally smaller than a browser. A renderer must
declare, implement, or reject these independently.

| Capability | Implemented behavior | Remaining contract gate |
| --- | --- | --- |
| Text | Registry and driver policies independently choose `host`, `ignore`, or `reject`; static authored text diagnoses at compile time and dynamic primitives fail at materialization when unsupported. | A concrete renderer defines whether and how it allocates/updates text hosts. |
| Events | Driver classification lowers event props to listener-ID/priority commands; replacement, removal, teardown, owner-routed dispatch, and scoped multi-listener delivery are transactional. The local Three driver supplies the R3F-shaped ray/pointer surface. | A transported renderer must serialize native delivery/priority semantics. There is deliberately no synthetic event layer. |
| Styles | `scoped-styles` delivers ordered module-owned CSS through the renderer module; see below. | The adapter supplies host CSS registration/removal. Style props remain renderer-specific. |
| Assets | No prepare-time asset allocation. | Add cancellable/resource-owned capabilities whose acquisition is staged or externally cached. |
| Visibility / `Activity` | Core-owned Activity and retained Suspense issue capability-gated visibility commands, retain identity/resources/insertion effects, and disconnect public refs, events, and layout/passive effects. Hidden Activity contains suspension without replacing the visible shell; reveal reconnects the current refs. Three maps visibility onto `Object3D.visible`, and its client pending/error projection is implemented. | Cross-boundary DOM-owner Activity propagation remains separate from local Three visibility. |
| Portal | `createPortal` creates a logical range whose hosts are placed under an opaque, root-scoped driver target handle. Registration, stable reuse, retarget, retained Suspense, abort, rejected preparation, removal, and teardown are transactional. Three Milestone 6 supplies borrowed `Object3D` targets, R3F-style state/event enclaves, nested context, shared frame/interaction state, and physical Three event bubbling. | Transported renderers must resolve serializable target tokens without sharing local objects; cross-renderer portals remain unsupported. |
| Hydration / serialization | Client-only renderers preserve server exports, omit declared regions, and expose stable manifest identity for one client mount without serializing the host tree. | A live renderer serializer/adopter must define seed identity and mismatch behavior separately; absence remains valid. |
| Layout measurement | Local public instances are available after commit. A transported adapter installs a cloned public/layout snapshot before acknowledgement; refs and layout effects run only after that acknowledgement. A renderer whose host reads committed layout synchronously declares `layout-snapshot` for `useLayoutSnapshot` and the layout phase API; see below. | A native renderer may add an explicitly asynchronous measure capability; it must not imply synchronous access to a remote live object. Lynx does not declare `layout-snapshot`. |
| Specialized collections | Not forced into generic child insertion. | Add renderer-namespaced commands/capabilities for Three `attach`, render lists, native collections, or other ownership models. |

The serializable descriptor capabilities are compiler/tooling metadata; driver
capabilities are independently checked at the owning root. The compiler now
fails closed for Activity and authored text when statically knowable, while the
prop codec and driver catch runtime values. It still cannot prove every
renderer-specific host type or property. Unsupported cases must produce a
renderer-naming diagnostic, never a DOM interpretation.

### Scoped CSS for universal renderers

A renderer that can consume CSS opts in with `capabilities: ['scoped-styles']`.
The compiler uses the same scope pass as DOM/SSR: lexical sibling/descendant
scopes, `tsrx-*` classes, conservative selector pruning, class composition,
assigned theme maps (`$class` and selector keys), `style(expr)`, and `apply`
(including imported themes) have the same semantics. The renderer must apply
`class` values to its host's CSS class facility; `class-name-alias` can also
canonicalize authored `className` to `class`.

For example, a NativeScript integration can configure:

```js
const nativeRenderer = {
  id: 'nativescript',
  target: 'universal',
  module: '@example/nativescript/renderer',
  text: 'reject',
  capabilities: ['scoped-styles', 'class-name-alias'],
};
```

The renderer module re-exports `octane/universal/native` (which includes
`normalizeClass`) and supplies `registerUniversalStyles`. Its public ABI is:

```ts
interface UniversalStyleSheet {
  readonly id: string; // the tsrx-* scope class, not the ownership key
  readonly css: string;
}
type RegisterUniversalStyles = (
  moduleId: string,
  sheets: readonly UniversalStyleSheet[],
) => () => void;
```

The compiler calls this export once at module evaluation with the complete
ordered sheet array, before component declarations. For instance:

```ts
// Authored:
export function Card() @{
  <><style>.card { color: red; }</style><view class="card" /></>
}
// Emitted delivery (illustrative hash):
const disposeStyles = registerUniversalStyles('/src/Card.native.tsrx', [
  { id: 'tsrx-ab123456', css: '.card.tsrx-ab123456 { color: red; }' },
]);
```

`moduleId` is the compiler filename; a renderer-owned boundary specialization
adds `#__octaneRendererRegionN` so sibling regions have separate owners. Build
integrations must supply stable, unique filenames across updates. The scope
hash can change when source positions change; it is never the module owner.
Sheets arrive in lexical pre-order, matching DOM emission. Across modules,
initial evaluation order determines registration order; adapters should retain
an owner's position when replacing it in place. No global cross-module cascade
order is promised after a disposed module is registered again.

`createUniversalStyleRegistry` from `octane/universal/native` or
`octane/universal` implements the registration ABI without browser globals:

```ts
import { createUniversalStyleRegistry } from 'octane/universal/native';
export * from 'octane/universal/native';
export const registerUniversalStyles = createUniversalStyleRegistry(
  (moduleId, sheets) => replaceTaggedCss(moduleId, sheets),
);
```

`replaceTaggedCss` is adapter code. It must synchronously replace **all** CSS
owned by that module, in array order, and remove it for an empty array. For
NativeScript, the adapter can remove the module's old tag with
`removeTaggedAdditionalCSS` and add the ordered CSS under that tag with
`addTaggedAdditionalCSS`. Keep the registry singleton in the renderer realm,
not in individual roots or component instances. It skips identical sets and
makes cleanup idempotent; an old evaluation's disposer cannot remove a newer
registration. A replacement callback that throws must leave its previous host
state intact; registration does not swallow errors or roll back host writes.

Ownership is per module evaluation, not per mount: repeated component instances,
updates, aborted renders, and root unmounts do not register or remove CSS.
Production CSS persists for the realm's lifetime. Vite and webpack HMR call the
returned disposer during module disposal, then register the replacement set on
reevaluation. Vite also drains module cleanup on `hot.prune` when the module
leaves the import graph. This removes deleted blocks, changed hashes, and CSS
from modules that lose every style block. Imported themes retain their declaring module's
ownership. Themes must be declared inside the universal region or in a module
compiled for that renderer. CSS is not transported across renderer boundaries;
statically identifiable captures of owner-local themes (including aliases)
diagnose rather than producing unmatched classes. HMR may briefly remove CSS between disposal and reevaluation; failed
replacement evaluation does not restore the disposed styles.

This capability accepts static raw CSS in TSRX blocks. It does not implement
browser `<style>{expression}</style>`, Float stylesheet resources, CSS asset
loading, preprocessors, or CSS dialect translation. Browser style elements/resources
with this capability diagnose at compile time. Unsupported renderers continue
to reject scoped blocks, including themes and `apply`, with a capability
message. Host CSS selector/property support remains the adapter's responsibility.
DOM and SSR delivery remain unchanged; this ABI does not add universal SSR or
hydration support.

### Layout snapshots and layout phases

A renderer whose host can read its committed layout synchronously, from a ref's
public instance, opts in with `capabilities: ['layout-snapshot']`. Its modules
may then import `useLayoutSnapshot`, `getPhase`, `RenderingPhase`, `readLayout`,
`writeLayout`, `flushLayoutSync` and `setLayoutSnapshotTiming` from `octane`.
The compiler routes them to the renderer module, which re-exports them from
`octane/universal/native` or `octane/universal`. Without the capability these
imports are a compile error that names it. Lynx does not declare it: its
background thread cannot read layout synchronously.

The contract is the DOM runtime's (see `docs/tsrx-basics.md`), with a universal
commit in place of a DOM commit:

- A component's snapshot measures after every commit that rendered it, in one
  read pass that follows all the layout effects of that commit. A changed
  snapshot schedules an urgent update, as a layout effect's state update does,
  so it has rendered when `flushUniversalSync` returns. Measurements skip hidden
  Activity and retained Suspense content, and errors go to the nearest
  `@catch`.
- `setLayoutSnapshotTiming('frame')` measures in the layout queue's
  `readLayout` pass instead and commits changed snapshots in its `writeLayout`
  pass. Use it when the host lays out after the commit but before the next
  frame. `flushUniversalAct` runs the queue while snapshots wait for it.
  Snapshots already waiting for a frame when the timing changes still measure
  in that frame.
- `getPhase()` returns `READ` in a `readLayout` task and a measurement. It
  returns `WRITE` in a `writeLayout` task and during a commit: host mutations,
  refs, lifecycle callbacks, insertion and layout effects, and a root's
  unmount. Renders, passive effects and event handlers are `IDLE`.
- `flushUniversalSync` called from a `readLayout` task does not commit there;
  its updates commit in the microtask after the queue.

There is one layout queue per app. The DOM runtime and every universal entry
export the same queue, so DOM and universal reads share one read pass, and a
native adapter that batches host layout work should queue it there. The
timing setting and `getPhase` are per runtime: the universal ones see universal
commits, and the DOM ones see DOM commits.

## 10. Invariants

The architecture is acceptable only while these invariants hold:

1. The normal DOM path is byte-identical and has no universal dispatch cost.
2. Renderer selection for a normalized config/filename is independent of
   Vite, Rspack, Rsbuild, HMR dialect, and path separator.
3. Renderer switching is lexical and explicit. A child never inherits from a
   mutable process-global renderer.
4. A universal root, component, plan, boundary, batch, driver, and container
   agree on renderer identity before visible mutation.
5. The universal core owns logical ordering and virtual ranges. Drivers own
   host instances and resources, not fake topology nodes.
6. Preparing a render may stage through `prepareBatch`, but cannot mutate the
   public host or run user ref/effect/lifecycle/local-callback commit work.
7. Suspension, render error, supersession, explicit abort, and rejected
   preparation commit zero host commands and release every unpublished staged
   resource exactly once.
8. Every successful universal commit reaches the host as one ordered batch.
9. The committed logical topology advances only with the accepted batch.
10. Reordering a keyed range preserves compatible survivor host identity and
    produces the requested final order without physical comment markers.
11. Public refs attach only after their instances exist and are logically
    visible, detach only after the hide/replacement/removal batch is accepted
    and before any replacement ref attaches, and never observe an abandoned
    draft. Physical reattachment does not override logical visibility.
12. A mixed boundary reads context and routes render errors through its owning
    DOM scope; its host commit is gated by that scope's layout commit.
13. Renderer events become visible only with their accepted host batch;
    replacement, removal, teardown, and abandoned attempts cannot leave stale
    dispatchable listeners.
14. Renderer-owned child regions are selected from stable module/export
    metadata and carry explicit owner/child identities in both directions.
15. Unsupported browser/native concepts are capability failures, not methods
    every driver must fake.
16. A client-only module's authored server setup never executes; its stable
    client reference matches across adapters, and only an explicitly omitted
    boundary region may consume its exports in a server owner.
17. A transported batch and every reply agree on protocol, renderer, root, and
    version. Versions increase across accepted batches, while abandoned-version
    gaps are valid.
18. No transported message contains a shared object or function. Ordinary props
    are structured-clone values, and renderer-owned objects cross only as
    validated resource/portal handles.
19. A pre-ack transport rejection publishes nothing. Once acknowledged, the
    accepted host topology, listener table, refs, and layout work finish even if
    the host subsequently reports a commit fault.

## 11. Validation gates

The implementation is maintained with focused executable tests at these
observation boundaries:

| Gate | Required evidence |
| --- | --- |
| DOM isolation | Existing DOM compiler goldens are byte-equal when renderer config is omitted or resolves to `dom`. Existing DOM runtime tests remain unchanged. |
| Direct compiler selection | The same source emits DOM output for `dom`, universal helper imports/plan output for a universal descriptor, rejects unsupported server mode, and produces an inert export-preserving stub for client-only mode. |
| Shared config | Normalization, first-match/exclude behavior, server/text/intrinsic/capability metadata, path canonicalization, and stable signatures are tested without a bundler. |
| Adapter parity | Direct bundler compiler, Vite, Rspack loader/plugin, and Rsbuild choose the same descriptor for the same normalized config and canonical filename. |
| Logical ranges | A keyed multi-root range reorders without marker hosts and preserves public-instance identity. |
| Component ownership | Local/imported nested components, hooks, Providers, errors, suspension, refs, and effects retain/dispose the correct keyed owner. |
| Template composition | Host/component spreads, early returns, fragments, arrays/primitives, and every supported directive execute without runtime JSX. |
| Atomic attempts | Suspension, render error, superseded prepare, explicit abort, and rejected host preparation leave the accepted tree, commits, refs, effects, and committed-resource ownership unchanged; staged resources abort once. |
| Batch boundary | Each successful render contributes exactly one ordered batch; teardown contributes one final batch when hosts exist. |
| Mutation vocabulary | Create/update/recreate/insert/move/visibility/remove/destroy plus listener/lifecycle/local-callback descriptors are exercised through the object driver's public tree. |
| Identity diagnostics | Component/plan/root/boundary/container/driver mismatches fail with both expected and received renderer IDs in development. |
| Mixed ownership | A DOM parent provides context to an object child; child render errors reach the DOM error owner; ref and effect ordering straddle the single object commit correctly; DOM unmount tears the external root down. |
| Renderer regions | Imported aliases and stable module/export metadata lower `Canvas`-shaped DOM-to-universal children and explicit-target `DOMRegion` universal-to-DOM children through the same descriptor mechanism. |
| Events | Registration, replacement, removal, scoped multi-listener dispatch, priority, teardown, and abandoned work are observable on the object driver's public surface. |
| Retained ownership | Activity and Suspense prove host/state/resource identity, visibility, ref disconnection/reconnection, insertion retention, layout/passive disconnection, event suppression, hidden-Activity suspension containment, fallback coexistence, reveal/reject, and capability failure. |
| Client-only graph | Neutral, Vite, Rspack, and Rsbuild builds remove server imports/regions, preserve exports without authored execution, reject live use, and agree on client-reference/manifest identity; raw Rspack proves graph split and Vite/Rsbuild prove one client mount over an adopted DOM shell. |
| Compiler facilities | Universal maps point to authored TSRX; HMR, profiling, and parallel-`use()` plans remain executable; Volar chooses file-local intrinsics without global merging; the DOM golden stays byte-identical. |
| Capability gates | Text and Activity/visibility compile only under explicit policies. Portal descriptors materialize normally, renderer metadata may advertise them for tooling, and preparation requires an active driver target capability. Missing capabilities and every unsupported renderer concept fail clearly. |
| Portals | Public target placement, stable identity, logical context, retained Suspense, retargeting, invalid/foreign scope diagnostics, registration release, and Three state/event behavior are covered without exposing raw targets in transported batches. |
| Asynchronous transport | A real `MessageChannel` proves structured-cloned values/handles/listener IDs, delayed acknowledgement, pre-ack rejection, post-ack fault, teardown, scoped native-event delivery, stale protocol/root/version rejection, version gaps, and acknowledgement-gated ref/layout visibility. |

Repository-wide typechecking and formatting remain required after the focused
compiler/runtime/adapter suites. A user-facing experimental config or package
export receives a patch changeset even though the ABI is not stable.

## 12. Migration phases

### Implemented foundation, composition, and renderer-SDK slice

The shared resolver, compile-option plumbing, nested universal owner graph,
static-plan and directive lowering, transactional root, event descriptor
protocol, prepared host acceptance, object driver, and renderer-region lowering
are implemented. Normal componentized client authoring—including
`Canvas`-shaped DOM-to-universal and `DOMRegion` reverse child regions—is
executable rather than an RFC-only design. Stable-ID recreation, host
lifecycle/local callbacks, prop codecs,
event scopes, retained visibility, transactional portal target handles,
client-only server graphs/manifests, and file-local intrinsic catalogues are
executable. Universal maps compose to TSRX, the high-level Vite plugin loads the
same renderer config early, and the Vite/Rspack/Rsbuild paths share normalized
target and boundary decisions.

The remaining foundation limitations are capability/scheduler boundaries:

- live universal host serialization/adoption, cross-renderer portals, async
  template collections, and neutral live layout measurement are not
  implemented;
- mixed-boundary suspension retains committed external content but does not yet
  drive the parent renderer's fallback or transition-hold timing, and a DOM
  Activity does not yet propagate offscreen state into an external root;
- `memo` has no universal bailout optimization;
- `DOMRegion` proves physical reverse-DOM mounting and target moves, but it has
  no positioning, occlusion, styling, or layout contract; a future Drei `Html`
  port owns those policies;
- the driver/plan/helper/event/boundary ABI remains experimental until real
  renderer and transport implementations validate disposal, attachment, frame
  scheduling, and delivery semantics.

### Implemented: `@octanejs/three` proving renderer through Milestone 8

The real Three package now exercises the implemented seam locally:

The R3F compatibility target, ABI gates, implementation phases, effort, and
validation matrix are tracked in [`three-port-plan.md`](./three-port-plan.md).

- a typed Three intrinsic catalogue and concrete `Canvas` root/container;
- Three object creation, prop application/diffing, insert/move/remove, disposal,
  and public instances;
- renderer-specific `attach`/collection ownership rather than encoding it as
  fake children;
- frame invalidation and layout/effect timing;
- classification and delivery of Three ray/pointer events through the universal
  event capability;
- asset/Suspense ownership plus same-renderer portals with local state/event
  enclaves and ownership-safe teardown;
- client-only Canvas streaming/hydration, direct `HTMLCanvasElement` and
  `OffscreenCanvas` roots, context-recovery invalidation, controlled XR loop
  ownership, and compatible/reconstructing universal HMR; and
- the low-level `DOMRegion` host, which mounts a compiled reverse DOM region
  into an owned container below an explicit target, preserves it across target
  moves, and tears it down deterministically.

This local proof and the asynchronous loopback transport jointly validate the
minimum renderer SDK vocabulary. They still do not stabilize the ABI for third-
party authors; a real native implementation must validate platform collections,
resource lifetime, scheduling, and delivery behavior first.

### Phase 3: transport and Lynx/native proof

Use Rsbuild/Rspeedy as the bundler path but preserve the same renderer resolver.
The structured-clone command schema, root/version sequencing, acknowledgement,
pre-/post-accept failure split, native-style event delivery, and layout
visibility point now have an executable loopback proof. A Lynx/native package
must apply that contract to platform visibility and collection capabilities and
decide which roots support serialization or hydration; absence remains a valid
declared capability.

This phase must prove renderer/root identity across the thread boundary. A
message may carry IDs and versions, but receiving it must never consult a
mutable global renderer.

### Phase 4: scheduler/parity expansion and API stabilization

Integrate universal updates with transition lanes, DOM-parent Suspense
projection, error behavior for asynchronous transport faults, Activity if a
portable contract emerges, devtools, and any justified shared hook
scheduler pieces. Re-run size/performance evidence before moving anything into
the DOM hot path. Publish a renderer SDK only after both Three and one
transported/native renderer agree on the stable minimum.

## 13. Rejected alternatives

### React Reconciler

React Reconciler would import Fiber's runtime VDOM, mutation lifecycle, lane
model, and host-config assumptions into a compiler-first framework. It would
discard Octane's static-template advantage, duplicate Octane's hook/scheduler
semantics, and make renderer progress depend on an unstable React-internal API.
Compatibility with React Three Fiber's implementation is not worth replacing
Octane's architecture; API familiarity can be built at the Three package layer.

### Solid's ten-operation universal interface verbatim

Solid correctly demonstrates compiler-selected renderer imports, which this
implementation adopts. Its small DOM-shaped operation set is not sufficient verbatim for
Octane's requirements: it leaves ordering/topology in objects that behave like
nodes, has no Octane render-attempt transaction, and does not express
marker-free keyed multi-root ranges or an optional serialized commit batch.
The lesson is registry-selected codegen, not ten mandatory fake-DOM methods.

### Svelte's unmerged universal-renderer proposal verbatim

Svelte's work highlights two useful lessons adopted here: renderer identity
must propagate explicitly, and static trees require target-specific lowering
rather than a runtime JSX escape hatch. Its proposal is unmerged and tied to
Svelte's generated lifecycle/effect model. It does not directly supply Octane's
hook ownership, `Block` integration, staged refs/effects, or transported commit
contract, so it is prior art rather than an ABI.

### A fake DOM driver

Teaching Three or Lynx objects to expose `parentNode`, `nextSibling`, comments,
fragments, and DOM insertion semantics moves framework bookkeeping into every
driver and makes virtual ranges physical. It also tempts the compiler/runtime
to mutate during render because DOM methods are immediate. Core-owned records
and ranges are smaller, testable without a browser, and serialize naturally.

### Generalizing the existing DOM `Block` and plan

This would add renderer identity, host virtual calls, and non-DOM cases to the
hottest and most mature path. The current `Block` contract fundamentally
contains DOM `Node` parents/markers, hydration, view transitions, and DOM
Activity behavior; abstracting the type would not remove those assumptions.
It would risk codegen-byte regressions and hidden-class/performance regressions
before any real non-DOM renderer exists.

The implemented boundary proves that sharing context/error/effect ownership does
not require sharing host records. If later measurements show a scheduler or
hook cell can be reused safely, it can be extracted after evidence from two
renderers; the DOM representation itself remains specialized.

## 14. Decision checkpoints before publishing

The published experimental contract remains unstable until all of these have
evidence:

- Three validates host creation, disposal, special attachment, events, layout,
  assets, and renderer-owned children without fake nodes;
- a transported renderer validates batch serialization and acknowledgement;
- concrete Three `Canvas` and `DOMRegion` components validate physical container
  and resource ownership on both already-compiled boundary directions;
- transition and Suspense semantics are specified across a boundary;
- capability diagnostics are usable from the compiler and language tooling;
- DOM byte size and performance remain unaffected;
- two renderer implementations agree that the core driver surface is the
  minimum rather than an object-driver artifact.

Until then, config types, `octane/universal`, boundary metadata, helper imports,
plan records, command ordering, and capability names may change in patch
releases. The current architectural commitment is template-level selection,
explicit renderer identity, core-owned logical topology, staged one-batch
commit, and an untouched optimized DOM path.
