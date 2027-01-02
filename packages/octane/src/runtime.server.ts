declare const process: { env: { NODE_ENV?: string } };

import {
	CACHE_CONTEXT,
	cacheHost,
	type CacheStorage,
	type RequestCache,
	requestCache,
	readRequest,
} from './function-cache.js';
import {
	enableUniversalCache,
	readUniversalCache,
	universalCacheScope,
} from './universal-cache.js';
import { getStoreData, type Store } from './store.js';
export { trustHTML, type TrustedHTML } from './trusted-html.js';
export { readNativeDomStyle, readNativeDomProps } from './signals/read-protocol.js';
/**
 * octane server runtime (SSR).
 *
 * The `octane/compiler` compiler, in `mode: 'server'`, emits component bodies
 * that build an HTML STRING (instead of cloning a DOM template) by calling the
 * `ssr*` helpers here, and that call these server hook implementations. The
 * server analogues of `createRoot().render()` are `renderToString` /
 * `renderToStaticMarkup` (`octane/server`) and `prerender` (`octane/static`),
 * each returning `{ html, css }` (hoisted head folded into `html`).
 *
 * Scope: static markup, dynamic text holes, attributes (incl. class / style /
 * spread), control flow (@if/@for/@switch/@try), nested components, scoped CSS
 * collection, Suspense, and the leaf hooks (state renders its initial value —
 * re-invoking the body for render-phase dispatches until it settles, as React's
 * server renderer does — effects no-op, memo runs once, ids are deterministic).
 * Every dynamic site is
 * wrapped in the hydration markers (`constants.ts`) the client `hydrateRoot`
 * cursor adopts. Events and refs are dropped (no DOM on the server); Fragment
 * refs retain their range markers only when producing hydratable output.
 */

// ---------------------------------------------------------------------------
// Per-render ambient state. A render is synchronous and single-threaded, so a
// module-global "current scope" (mirroring the client's CURRENT_SCOPE) is safe.
// ---------------------------------------------------------------------------

import { resolveHookPath } from './hook-slot-cache.js';
import { clearHostTimeout, hostNow, setHostTimeout } from './host-task.js';
import type {
	useEffect as ClientUseEffect,
	useImperativeHandle as ClientUseImperativeHandle,
} from './runtime.js';
import type {
	LayoutSnapshotOptions,
	LayoutSnapshotOptionsWithInitial,
} from './layout-snapshot-types.js';
import type { ReducerDispatch } from './reducer-dispatch.js';
import {
	bindingRootMarker,
	bindingTryArm,
	encodeBindingKey,
	type BindingKey,
} from './dom-binding-protocol.js';
import {
	BOUNDARY_CLIENT,
	BOUNDARY_CLIENT_CAUGHT,
	BOUNDARY_CATCH_GUARD,
	BOUNDARY_CLIENT_ERROR,
	BOUNDARY_CLIENT_NATIVE,
	BOUNDARY_CLIENT_SUSPENDED,
	BOUNDARY_CONTENT,
	BOUNDARY_STREAMED,
	formatUseId,
	HYDRATION_PROTOCOL_VERSION,
	HYDRATION_START,
	isRangeOpen,
	RANGE_OPEN_SOURCE,
	selfDelimits,
	STREAM_CATCH_COMMENT,
} from './hydration-protocol.js';
import { HYDRATION_SEED_ENCODER } from './hydration-seed-encoder.js';
import {
	ACTIVITY_TAG,
	// Children-block tagging shares the client's key so identity holds across
	// mixed graphs; see markChildrenBlock below.
	CHILDREN_BLOCK_TAG as CHILDREN_BLOCK,
	CONTEXT_TAG,
	// The createElement descriptor marker, so `ssrChild` can render a
	// `<Comp/>`-as-value descriptor server-side too.
	ELEMENT_TAG,
	FRAGMENT_TAG,
	LAZY_COMPONENT_TAG as LAZY_COMPONENT,
	// The createPortal descriptor marker, so a portal flowing through
	// props/children to `ssrChild` leaves its site anchor instead of tripping
	// the plain-object child throw.
	PORTAL_TAG,
	SUSPENSE_TAG,
} from './runtime-tags.js';

import {
	BLOCK_OPEN,
	BLOCK_CLOSE,
	FOR_BLOCK_OPEN_EMPTY,
	FOR_BLOCK_OPEN_ITEMS,
	EMPTY_COMMENT,
	TEXT_SEPARATOR,
	SUSPENSE_SCRIPT_ATTR,
	SUSPENSE_RESOLVED_COMMENT,
	SUSPENSE_RESOLVED_SEED_ATTR,
	SUSPENSE_RESOLVED_NATIVE_ATTR,
	SUSPENSE_SEED_WIRE_PREFIX,
	REJECTION_SENTINEL_KEY,
	EXTERNAL_HYDRATION_PROMISE,
	HYDRATION_RANGE_BOUNDARY,
	HYDRATE_STATIC_ID_COUNT_PREFIX,
	HYDRATE_STATIC_END,
	HYDRATE_ID_ATTR,
	HYDRATE_WHEN_ATTR,
	HYDRATE_ID_COUNT_ATTR,
	HYDRATE_STREAM_TOKEN_ATTR,
	HYDRATE_SEED_ATTR,
	INDEPENDENT_HYDRATE_MANIFEST_ATTR,
	HYDRATE_INDEPENDENT_ATTR,
	SIGNAL_CONTROL_ATTR,
	STREAM_BOUNDARY_ATTR,
	STREAM_SEGMENT_ATTR,
	STREAM_SEED_ATTR,
	STREAM_SCRIPT_ATTR,
	STREAM_SEED_COMMENT,
	STREAM_RESOURCE_ATTR,
	POSITIVE_NUMERIC_ATTR_PROPS,
	BOOLEAN_ATTR_PROPS,
	MUST_USE_PROPERTY_PROPS,
	VALID_ATTR_NAME,
	isEnumeratedBooleanAttr,
	cssStyleValue,
	ATTRIBUTE_ALIASES,
	SVG_ONLY_TAGS,
	// No end tag, no children — `ssrChild` descriptor serialization matches the
	// static-markup emission of `ssrEmitElement`.
	VOID_ELEMENTS,
} from './constants.js';
import { RAW_TEXT_CONTENT, READ_ONLY_VALUE_INPUT_TYPES, isSvgBooleanAttr } from './dom-tables.js';
import { STREAM_RETRY_PROP } from './stream-protocol.js';
import {
	createIndependentHydrateManifest,
	serializeIndependentHydrateManifest,
	type IndependentHydrateBuildRecord,
	type IndependentHydrateManifestTemplate,
} from './independent-hydration-protocol.js';
import { hasOwnProp } from './has-own.js';
import { headOwnershipSuffix } from './head-ownership.js';
import { resourceHintWarning, type ResourceHintHost } from './resource-hint-diagnostics.js';
import {
	ariaAttributeWarning,
	isAriaAttributeName,
	isUnknownAriaAttribute,
	unknownAriaAttributeWarning,
} from './aria-diagnostics.js';
import {
	booleanAttributeStringWarning,
	emptyResourceUrlWarning,
	hostPropertyWarning,
	invalidHostPropertiesWarning,
	unsupportedAttributeCoercionWarning,
} from './host-property-diagnostics.js';
import type { HydrateProps, HydrationStrategy } from './hydration/types.js';
import type { DescriptorChildrenMarker, PropSlotProps } from './tsrx-boundary.js';
import type { IdleHydrationOptions } from './hydration/idle.js';
import type { VisibleHydrationOptions } from './hydration/visible.js';
import {
	HYDRATE_IDLE_TIMEOUT_ATTR,
	HYDRATE_MEDIA_ATTR,
	HYDRATE_VISIBLE_MARGIN_ATTR,
	HYDRATE_VISIBLE_THRESHOLD_ATTR,
} from './hydration/strategy-attributes.js';
import { streamedSignalBootstrapJs } from './server/early-signals.js';
import { VALID_TAG_NAME, createLiteralTag } from './dynamic-tags.js';
import {
	applyElementDefaultProps,
	childElementKey,
	childrenIterator,
	describeTextareaChild,
	escapeInlineScriptContent,
	escapeMappedElementKey,
	resolveLazyDefaultProps as lazyResolvedProps,
	textareaChildText,
} from './shared-value-helpers.js';
import { escapeHtmlStyleText } from './style-values.js';

// Shared client/SSR CSS helpers (single source in css.ts so class strings and
// hyphenated style keys stay byte-equal across the two runtimes).
import {
	devWarnStyleCoercion,
	devWarnStyleProperty,
	mergeClass,
	normalizeClass,
	styleName,
	VIEW_TRANSITION_SCOPE_CSS,
	VIEW_TRANSITION_SCOPE_STYLE_ID,
} from './css.js';
import {
	invalidHtmlNestingWithAncestor,
	invalidHtmlNestingWithParent,
	invalidHtmlTextNesting,
} from './html-tree-validation.js';
import { sanitizeURL, sanitizeURLAttribute } from './sanitize-url.js';
import {
	COMPONENT_FLAG_AUTHOR_CHILDREN,
	COMPONENT_FLAG_BOUNDARY,
	COMPONENT_FLAGS_AUTHOR_BOUNDARY,
	hasComponentFlags,
	markComponentFlags,
} from './component-flags.js';
import { formatServerError } from './error-codes.server.generated.js';
import { type DebouncedScalar, validDebounce } from './debounced-value.js';
import { formAuthoringDiagnostics } from './form-diagnostics.js';
import { isRendererContext, registerServerRendererContextProvider } from './renderer-bridge.js';
import {
	defineRemovedContextMembers,
	registerContext,
	type ServerContext as Context,
	type SSRScope,
} from './context-identity.js';
export type { ServerContext as Context, SSRScope } from './context-identity.js';
import {
	validateNativeReadWitness,
	type NativeReadWitness,
} from './signals/native-read-collector.js';
import { createNativeServerReadDriver } from './signals/native-read-server.js';
import { nativeServerReads } from './signals/read-protocol.js';
import {
	NATIVE_SIGNAL_SEED_ATTR,
	NATIVE_SIGNAL_FRESH_COMMENT,
	mergeNativeSeedReads,
	captureInitialDocumentSignals,
	type NativeSeedReads,
	type NativeSignalManifest,
	type NativeSignalReference,
} from './signals/native-read-seeds.js';
import {
	captureSignalOwner,
	currentSignalOwner,
	enterSynchronousSignalOwner,
	retireSignalOwnerIdentity,
	restoreSynchronousSignalOwner,
	runWithSignalOwner,
} from './signals/owner-context.js';
import { createSignalHookSites } from './signals/declaration-path.js';
import {
	runWithServerSignalQueryAttemptObserver,
	type ServerSignalQueryAttempt,
	type ServerSignalQueryAttemptObservations,
} from './signals/query-attempt-observer.js';
import {
	SIGNAL_BINDING_IDENTITY,
	SIGNAL_HANDLE,
	type SignalBindingIdentity,
	type SignalHandle,
	type SignalOwner,
	type ScopeSeed,
	type SignalRendererOwnerIdentity,
} from './signals/types.js';
export { EXTERNAL_HYDRATION_PROMISE, HYDRATION_RANGE_BOUNDARY, normalizeClass };
export { validateNativeReadWitness };
export type { NativeSignalManifest, NativeSignalReference };

function isSignalHandle(value: unknown): value is SignalHandle<unknown> {
	return (
		(typeof value === 'object' || typeof value === 'function') &&
		value !== null &&
		(value as SignalHandle<unknown>)[SIGNAL_HANDLE] === true
	);
}

function readSignalBinding(handle: SignalHandle<unknown>): unknown {
	if (SHELL_WITNESS !== null && process.env.NODE_ENV !== 'production')
		witnessShellHost('signal', handle.kind);
	// Server bindings must contribute their historical value to the hydration
	// snapshot. Only client bindings bypass the component-wide read collector.
	if (RESOLVED !== null && !SERVER_SIGNAL_OWNER_ACTIVE) {
		return withServerSignalBinding(() => handle.get());
	}
	return handle.get();
}

function withServerSignalBinding<T>(read: () => T): T {
	ensureServerSignalOwner();
	const owner = serverSignalOwner(FRAME)!;
	const injection = (RESOLVED!.resourceOptions as StreamOptions | undefined)?.injection;
	return runWithSignalOwner(owner, () =>
		injection?.observeSignalAttempt === undefined
			? read()
			: runWithServerSignalQueryAttemptObserver(
					owner,
					(attempt) => injection.observeSignalAttempt!(attempt, captureSignalOwner(owner)),
					injection.createSignalAttemptObservations!,
					read,
				),
	);
}

function isWritableSignal(value: unknown): value is SignalHandle<unknown> & {
	readonly kind: 'signal';
	set(value: unknown): void;
} {
	return (
		isSignalHandle(value) && value.kind === 'signal' && typeof (value as any).set === 'function'
	);
}

/** @internal Compiler target for strict server reads of a direct signal binding. */
export function ssrSignalValue(value: unknown): unknown {
	return isSignalHandle(value) ? readSignalBinding(value) : value;
}

const SSR_SIGNAL_CONTROL = /* @__PURE__ */ Symbol('octane.ssr-signal-control');

interface SsrSignalControlValue {
	readonly [SSR_SIGNAL_CONTROL]: true;
	readonly value: unknown;
	readonly site: string;
	readonly owner: SignalRendererOwnerIdentity;
	readonly binding: SignalBindingIdentity;
}

function isSsrSignalControlValue(value: unknown): value is SsrSignalControlValue {
	return (
		typeof value === 'object' &&
		value !== null &&
		(value as SsrSignalControlValue)[SSR_SIGNAL_CONTROL] === true
	);
}

function unwrapSsrSignalControlValue(value: unknown): unknown {
	return isSsrSignalControlValue(value) ? value.value : value;
}

/** @internal Preserve a writable control's identity until the final JSX winner is known. */
export function ssrSignalControlValue(value: unknown, site: string): unknown {
	if (!isWritableSignal(value)) return ssrSignalValue(value);
	if (SHELL_WITNESS !== null && process.env.NODE_ENV !== 'production')
		witnessShellHost('signal', value.kind);
	if (RESOLVED !== null && !SERVER_SIGNAL_OWNER_ACTIVE) {
		return withServerSignalBinding(() => serverSignalControlValue(value, site));
	}
	return serverSignalControlValue(value, site);
}

function serverSignalControlValue(value: SignalHandle<unknown>, site: string): unknown {
	const owner = currentSignalOwner();
	if (owner === null || !('documentOwner' in owner)) return value.get();
	if (RESOLVED !== null) RESOLVED.hasSignalControls = true;
	return {
		[SSR_SIGNAL_CONTROL]: true,
		value: value.get(),
		site,
		owner,
		binding: value[SIGNAL_BINDING_IDENTITY](),
	} satisfies SsrSignalControlValue;
}

// Load-time snapshots, wrapped like the client runtime's so that a server
// bundle which never maps a list drops them instead of keeping dead reads.
const NATIVE_ARRAY_MAP = /* @__PURE__ */ (() => Array.prototype.map)();
const NATIVE_REFLECT_APPLY = Reflect.apply;
const NATIVE_ARRAY_SPECIES_GETTER = /* @__PURE__ */ (() =>
	Object.getOwnPropertyDescriptor(Array, Symbol.species)?.get)();

// The compiler passes a custom `.map()` result straight into ssrChild. Hand
// that site its row shape once: the same value may also appear in an ordinary
// child slot, where its component items have a different owner on the client.
let MAPPED_VALUE: object | null = null;

/** Server twin of the compiler's guarded native-array map ABI. */
export function mapSlot(receiver: any, method: any, callback?: (...args: any[]) => any): any {
	if (arguments.length === 3) {
		const mapped = NATIVE_REFLECT_APPLY(method, receiver, [callback]);
		MAPPED_VALUE = typeof mapped === 'object' ? mapped : null;
		return mapped;
	}
	if (
		method !== NATIVE_ARRAY_MAP ||
		!Array.isArray(receiver) ||
		Object.getPrototypeOf(receiver) !== Array.prototype ||
		hasOwnProp.call(receiver, 'constructor') ||
		Object.getOwnPropertyDescriptor(Array.prototype, 'constructor')?.value !== Array ||
		Object.getOwnPropertyDescriptor(Array, Symbol.species)?.get !== NATIVE_ARRAY_SPECIES_GETTER
	) {
		return false;
	}
	for (let index = 0; index < receiver.length; index++) {
		const descriptor = Object.getOwnPropertyDescriptor(receiver, index);
		if (descriptor === undefined || descriptor.get !== undefined) return false;
	}
	return true;
}

type ParserNamespace = 'html' | 'svg' | 'mathml';
type AttributeNamespace = ParserNamespace | 'opaque';

// Public string descriptors are HTML-ASCII-case-insensitive. Keep foreign
// namespace inference on the same contract even though the shared table stores
// SVG's canonical mixed-case spellings (for example foreignObject/clipPath).
const SVG_ONLY_LOWERCASE_TAGS = /* @__PURE__ */ new Set(
	/* @__PURE__ */ Array.from(SVG_ONLY_TAGS, (tag) => tag.toLowerCase()),
);

interface SsrElementContext {
	tag: string;
	parent: SsrElementContext | null;
	namespace: ParserNamespace;
	childrenNamespace: ParserNamespace;
	location?: string | undefined;
}

type ServerComponent<Output = string> = (props: any, scope: SSRScope, extra?: any) => Output;

/**
 * What the public render entries accept. In a split client/server build the
 * SAME module import is typed by the client-shaped virtual TSX (a unary
 * `(props) => Octane.JSX.Element`-ish function), while the server bundle
 * actually receives the server-compiled twin — so the entries accept the
 * authored component type and trust the build for the server shape.
 */
export type ServerEntryComponent = ServerComponent | ((props: any) => unknown);

export type ServerRenderNode =
	| ServerEntryComponent
	| ElementDescriptor
	| Iterable<unknown>
	| PromiseLike<unknown>
	| Context<unknown>
	| string
	| number
	| bigint
	| boolean
	| null
	| undefined;

let CURRENT_SCOPE: SSRScope | null = null;
let CATCH_ENTRY: { scope: SSRScope | null; arm: string; entered: boolean } | null = null;

function renderCatchEntry<T>(render: () => T): T {
	const previous = CATCH_ENTRY;
	CATCH_ENTRY = { scope: CURRENT_SCOPE, arm: ASYNC_SCOPE, entered: true };
	try {
		return render();
	} finally {
		CATCH_ENTRY = previous;
	}
}

/** Run binding-owned error reporting once in the current server catch pass. */
export function __runOnCatch(callback: () => void): void {
	const entry = CATCH_ENTRY;
	if (entry === null || entry.scope !== CURRENT_SCOPE || entry.arm !== ASYNC_SCOPE) {
		throw new Error(formatServerError(350));
	}
	if (entry.entered) {
		entry.entered = false;
		callback();
	}
}

// A JSX Suspense boundary only performs React-style server recovery when no
// enclosing Octane error handler can take the error. The scope identity keeps
// an independent nested render from inheriting its caller's boundary.
let ACTIVE_SSR_CATCH_SCOPE: SSRScope | null = null;

function renderWithSsrCatchScope(
	scope: SSRScope,
	tryFn: (arg: unknown, scope: SSRScope) => string,
): string {
	const previous = ACTIVE_SSR_CATCH_SCOPE;
	ACTIVE_SSR_CATCH_SCOPE = scope;
	try {
		return tryFn(undefined, scope);
	} finally {
		ACTIVE_SSR_CATCH_SCOPE = previous;
	}
}

function hasEnclosingSsrCatch(scope: SSRScope): boolean {
	const owner = ACTIVE_SSR_CATCH_SCOPE;
	if (owner === null) return false;
	for (let current: SSRScope | null = scope; current !== null; current = current.parent) {
		if (current === owner) return true;
	}
	return false;
}
// Server helpers use the same synchronous read/witness ABI without importing
// the client renderer or attaching a subscription to any shared producer.
let NATIVE_READ_COLLECTOR: ReturnType<typeof createNativeServerReadDriver> | null = null;
let NATIVE_SERVER_PASS = -1;
let NATIVE_SERVER_READS: NativeSeedReads | null = null;
let NATIVE_SERVER_FAILURES = 0;
let NATIVE_LOCAL_HOOK_DISPOSES: Array<() => void> | null = null;

/** @internal Enable invocation collection before an opted-in module renders. */
export function enableNativeReadCollection(abi = 1): void {
	if (abi !== 1) throw new Error(formatServerError(58));
	ensureNativeServerReadCollector();
}

/** @internal Compiler/runtime native-read capability version 1. */
export function beginNativeReadScope(scope: SSRScope | undefined, abi = 1): number {
	if (abi !== 1) throw new Error(formatServerError(58));
	const owner = scope ?? CURRENT_SCOPE;
	if (owner === null) return -1;
	ensureNativeServerReadCollector();
	return beginActiveNativeReadScope(owner);
}

// Internal invocation scopes must not retain the collector factory in ordinary
// server entries. Late activation still needs the same pass/detached handling.
function beginActiveNativeReadScope(owner: SSRScope): number {
	const collector = NATIVE_READ_COLLECTOR!;
	if (NATIVE_SERVER_PASS < 0 && !collector.isDetached()) NATIVE_SERVER_PASS = collector.beginPass();
	return collector.beginScope(owner);
}

function ensureNativeServerReadCollector() {
	return (NATIVE_READ_COLLECTOR ??= createNativeServerReadDriver(
		recordNativeServerReads,
		recordNativeServerFailure,
	));
}

function recordNativeServerReads(reads: NativeReadWitness): void {
	NATIVE_SERVER_READS = mergeNativeSeedReads(NATIVE_SERVER_READS, reads);
}

function recordNativeServerFailure(): void {
	NATIVE_SERVER_FAILURES++;
}

/**
 * Begin a render pass. Wherever signals exist on the server, the graph has
 * supplied its read driver (signals/server-reads.ts), so the pass collects its
 * reads for the hydration snapshot whatever this process loaded before.
 */
function beginNativeServerPass(): number {
	if (NATIVE_READ_COLLECTOR === null && nativeServerReads)
		NATIVE_READ_COLLECTOR = nativeServerReads(recordNativeServerReads, recordNativeServerFailure);
	return NATIVE_READ_COLLECTOR?.beginPass() ?? -1;
}

function finishNativeSeedCapture(
	token: number,
	previous: NativeSeedReads | null,
	merge: boolean,
): NativeSeedReads | null {
	if (token >= 0) return NATIVE_READ_COLLECTOR!.finishCapture(token, merge);
	// The first native component may install its collector inside an otherwise
	// ordinary boundary. Before installation no enclosing native scope exists,
	// so the existing pass-local collection is the capture in that case.
	const reads = NATIVE_SERVER_READS;
	NATIVE_SERVER_READS = previous;
	if (merge && reads !== null) NATIVE_SERVER_READS = NATIVE_READ_COLLECTOR!.merge(previous, reads);
	return reads;
}

function appendNativeSeedReads(reads: NativeSeedReads | null): void {
	if (reads !== null) NATIVE_READ_COLLECTOR!.append(reads);
}

/** @internal Native read context never survives an asynchronous server gap. */
export function endNativeReadScope(token: number, completed: boolean): void {
	if (token >= 0) NATIVE_READ_COLLECTOR!.endScope(token, completed);
}

/** @internal Shared automatic-cache witness ABI. */
export function beginNativeReadWitness(detached = false): number {
	return detached
		? ensureNativeServerReadCollector().beginWitness(true)
		: (NATIVE_READ_COLLECTOR?.beginWitness() ?? -1);
}

/** @internal Shared automatic-cache witness ABI. */
export function finishNativeReadWitness(
	token: number,
	completed: boolean,
): NativeReadWitness | null {
	return token < 0 ? null : NATIVE_READ_COLLECTOR!.finishWitness(token, completed);
}

/** @internal Shared automatic-cache witness ABI. */
export function replayNativeReadWitness(witness: NativeReadWitness | null | undefined): void {
	NATIVE_READ_COLLECTOR?.replay(witness);
}
// Empty compiler batches register child-only warm plans for the synchronous
// component call stack. A pending descendant batch activates the live plans;
// invokeComponentBody checkpoints keep nested renders and retries isolated.
const ACTIVE_PU_WARM_PLANS: Array<() => void> = [];
let CURRENT_PU_WARM_CLAIMS: Set<object> | null = null;
let ID_COUNTER = 0;
let ID_PREFIX = '';
let SIGNAL_INSTANCE_PREFIX = '';
type ServerSignalInstanceKey = string | Frame;
// Compiler-synthesized fragment renderers carry this invocation site. They
// render their enclosing component's JSX, so they add no instance key segment
// and keep the enclosing owner and pending list keys (runtime.ts spells the
// same constant; the client renders the same JSX through such renderers).
const RENDERER_INVOCATION_SITE = 'r:';
// A render function rendered as a child, such as a compiled nested `@{ … }`
// block, keeps its own instance for its declarations. Its owner records the
// owner it renders inside, as an inline row's does (runtime.ts spells it the same).
const TEMPLATE_INVOCATION_SITE = 't:';
// Compiled children are part of the template that authored them, not of the
// component rendering them. markChildrenBlock records the owner that template
// renders in, and the children's owner links to it (runtime.ts does the same).
// The key is local to this runtime copy, since an owner belongs to the request
// state of the copy that created it.
const CHILDREN_SIGNAL_OWNER: unique symbol = Symbol() as any;
let SIGNAL_COMPONENT_INSTANCE_KEY: ServerSignalInstanceKey = '';
let SERVER_SIGNAL_OWNER_ACTIVE = false;
let SIGNAL_CONTROL_SITE = '';
interface ServerSignalListKeys {
	parent: ServerSignalListKeys | null;
	key: unknown;
	mapped: boolean;
	signalSite: string | undefined;
	position: number;
	values: readonly ServerSignalIdentityToken[] | null;
}
// Potential bindings keep raw keys until a real read needs their wire identity.
// The recipe is persistent because a descendant frame can outlive its list arm.
const EMPTY_SIGNAL_LIST_KEYS: readonly string[] = [];
let SIGNAL_LIST_KEYS: ServerSignalListKeys | null = null;
interface InjectedStyle {
	css: string;
	nonce?: string;
}
interface StyleCollector extends Map<string, InjectedStyle> {
	/** Pristine replay copy for the current contents, released by the next write. */
	replay: Map<string, InjectedStyle> | null;
}
function newStyleCollector(): StyleCollector {
	const collector = new Map<string, InjectedStyle>() as StyleCollector;
	collector.replay = null;
	return collector;
}
let CSS: StyleCollector | null = null;
interface RegisteredStyle {
	id: string;
	css: string;
	classes: string;
	applied: string[] | null;
}
// Class strings can outlive their map or the render which read it. Keep only
// static stylesheet data here, never proxies, request props, or touch closures.
// Recreating a component-local map replaces its hash entry, so retention is
// bounded by compiled style scopes rather than the number of requests.
let REGISTERED_STYLES: Map<string, RegisteredStyle> | undefined;
// Pre-escaped ` nonce="..."` fragment for renderer-owned inline tags emitted
// during the active pass. Saved/restored with every other ambient so nested or
// concurrent server renders cannot leak a CSP nonce across requests.
let NONCE_ATTR = '';
// Emit hydration block markers (`<!--[-->…<!--]-->`) and head-adoption markers?
// True for hydratable output (renderToString / prerender / streaming); flipped
// false for the whole of a `renderToStaticMarkup` render, which produces clean,
// non-hydratable HTML (emails / static pages). It is part of the ambient pass
// snapshot so a nested hydratable render cannot inherit a static outer pass.
let MARKERS = true;
// Exact wrapper-free permanent-static Hydrate children are server-owned. Any
// ordinary Hydrate reached beneath them keeps its layout wrapper and SSR try
// shape, but publishes a never marker so pre-root interaction capture cannot
// enqueue work whose client component graph was erased.
let PERMANENT_STATIC_HYDRATE_DEPTH = 0;
// Accumulates hoisted `<head>` content (`<title>`/`<meta>`/`<link>`) during the
// active render pass (a mutable container, mirroring CSS's mutable Map, so a
// per-pass local capture keeps accumulating via `HEAD.html +=` even though
// strings are immutable). Folded into the result `html` by `spliceHead` (into
// a document or leading fragment `<head>`, else prepended).
interface HeadReplayCollections {
	hints: Set<string>;
	sheets: HeadBuffer['sheets'];
	hintHtml: HeadBuffer['hintHtml'];
	preloadXfer: HeadBuffer['preloadXfer'];
}
interface HeadBuffer {
	/** Pristine collection copies shared until the next resource write. */
	replay: HeadReplayCollections | null;
	html: string;
	/**
	 * Priority hoistables, folded ahead of everything else (React Fizz parity:
	 * ReactDOMFloat-test.js:9085). `<meta charset>` must land in the first 1024
	 * bytes for parsers to honor it without restarting; viewport affects first
	 * layout. Charset precedes viewport regardless of discovery order; each
	 * bucket keeps its own discovery order.
	 */
	charset: string;
	viewport: string;
	/** Resource-hint + Float-resource dedupe keys emitted during this pass. */
	hints: Set<string>;
	/**
	 * React Float sheet-family resources (stylesheet links + style resources),
	 * one entry per resource: href identity → its precedence and rendered tag.
	 * Map insertion order IS emit order, so the precedence groups fold in
	 * first-encounter group order at capture time, and the streaming renderer
	 * can diff INDIVIDUAL resources across waves to ship late discoveries.
	 * Null until the first sheet resource so ordinary passes pay nothing.
	 */
	sheets: Map<string, { precedence: string; html: string }> | null;
	/**
	 * Hint tags keyed for COALESCING: a preinit deletes the now-redundant
	 * preload entry before the fold (React folds preload → initialized
	 * resource on the server). Null until the first hint.
	 */
	hintHtml: Map<string, string> | null;
	/** Preload-seeded connection/integrity options for the matching preinit. */
	preloadXfer: Map<string, Record<string, unknown>> | null;
	/** Precomputed caller root namespace, unaffected by streamed useId subspaces. */
	rootSuffix: string;
}

/** Fold order: charset, viewport, hoisted head elements, hints, grouped stylesheets. */
function headHtmlWithSheets(buf: HeadBuffer): string {
	let out = buf.charset + buf.viewport + buf.html;
	if (buf.hintHtml !== null) for (const tag of buf.hintHtml.values()) out += tag;
	if (buf.sheets !== null && buf.sheets.size > 0) {
		// Group by precedence in first-encounter group order: the per-resource map
		// keeps emit order, so the first resource of each precedence opens its group.
		const groups = new Map<string, string>();
		for (const entry of buf.sheets.values())
			groups.set(entry.precedence, (groups.get(entry.precedence) ?? '') + entry.html);
		for (const group of groups.values()) out += group;
	}
	return out;
}
let HEAD: HeadBuffer | null = null;

// Depth of pending-arm (fallback) rendering. Hoistables authored inside a
// fallback are transient — the fallback is discarded at reveal, but a streamed
// head line is permanent — so ssrHeadEl suppresses while this is non-zero.
// Suppression is TRANSITIVE (React parity: ReactDOMFloat-test.js:5431): a
// completed boundary nested inside a fallback is still fallback territory, so
// nested content arms never reset the depth. Balanced by withPendingArm's
// finally; re-zeroed with each render's HEAD for crash hygiene.
let FALLBACK_HOIST_DEPTH = 0;

// Suspense (SSR Phase 4). A render pass that reaches an unresolved `use(thenable)`
// records the thenable in SUSPENDED and throws SSR_SUSPENSE; the nearest @try
// renders its @pending fallback. render()'s loop awaits everything in SUSPENDED,
// caches each outcome in RESOLVED (keyed by the FRAME path + compiler-injected
// call-site key + per-frame occurrence index), then re-renders — a later pass'
// use() finds the cached value and returns it, so the @try renders its success
// arm (or, on rejection, throws to the nearest Suspense boundary, which ships
// its fallback for a client render). SERIAL collects the
// resolved values in render (depth-first) order so the client can seed them back
// in the same order during hydration.
//
// A waterfall (each level's use() only reachable after the previous resolves)
// would otherwise cost D+1 FULL-tree passes — O(tree × D), re-serializing all
// the static bulk on every pass. Instead, when a component's use() suspends we
// record a DISCOVERY JOB { comp, props, parentScope, frame }: the innermost
// COMPONENT enclosing that use(). Between the (few) canonical full passes,
// render() re-runs just those job SUBTREES — discarding their output, only
// populating RESOLVED — so a deep waterfall becomes ~2 full passes + D cheap
// subtree re-runs instead of D+1 full passes. The emitted HTML/head/css/seeds
// always come from a normal FULL pass (never spliced), so useId, the seed
// cursor order, and head ordering are byte-identical to the retry-loop design.
//
// use() keys are scoped to the current FRAME (one per component; inline
// @if/@for/@switch stay in their component's frame) so a key is identical
// between the pass a boundary first renders, its discovery re-run, and the final
// full pass — and disjoint across component membranes, so resolved data can't
// cross between two use() sites. Keys are internal only (the client seeds by
// cursor, not by key).
//
// All of these are reinstalled fresh at the top of every pass / discovery round
// (see render()) so concurrent render() calls that interleave across an `await`
// cannot clobber one another.
interface Frame {
	parent: Frame | null;
	// This frame's index among its parent's component children (built into the
	// path); reproduced verbatim on a discovery re-run so keys stay stable.
	seg: number;
	// Monotonic counter handing the NEXT child component its `seg`.
	nextChild: number;
	// Arm/list-local child counters. The same component position can be visited
	// in multiple mutually-exclusive scopes during SSR retries; each scope must
	// retain its own ordinal just as the client retains a separate Block tree.
	scopedChildren: ScopedCounts | null;
	// Per-site use() occurrence counter (a use() in an inline @for hits the same
	// site N times → distinct keys). Lazily allocated (never for a use()-free
	// component, i.e. the common case).
	occ: ScopedCounts | null;
	// Memoized materialized path ('/seg/seg…'); segs are immutable so it's stable.
	path: string | null;
	// Whether this component already registered a discovery job this pass (dedupe
	// two sibling suspending use()s in one component to a single job).
	deferred: boolean;
	// Async control-arm scope active where this component instance was entered.
	// Discovery re-runs restore it before replaying the component so identical
	// child positions in @try content/pending arms never share cache keys.
	asyncScope: string;
	/** Parser context supplied by, or inherited through, the component call site. */
	namespace: 'html' | 'svg' | 'mathml' | undefined;
	// Potential bindings retain identity on the existing invocation frame, not
	// an owner or serialized ancestor path. Discovery jobs retain this same node.
	signalParentKey?: ServerSignalInstanceKey | undefined;
	signalInvocationSite?: string | undefined;
	signalListKeys?: ServerSignalListKeys | null | undefined;
	signalKey?: unknown;
	signalInstanceKey?: string | undefined;
}
interface Job {
	comp: ServerComponent;
	props: any;
	parentScope: SSRScope | null;
	frame: Frame;
	signalInstanceKey: ServerSignalInstanceKey;
	/** List keys a fragment renderer's frame continued (see retainRendererJobListKeys). */
	signalListKeys?: ServerSignalListKeys | null;
}
let SUSPENDED: { promise: PromiseLike<unknown>; key: string }[] | null = null;
let RESOLVED: ResolvedMap | null = null;
let SERIAL: unknown[] | null = null;

/** Move the seeds after a checkpoint out of SERIAL for a boundary's own payload. */
function isolateSerial(serialStart: number): unknown[] {
	return SERIAL === null ? [] : SERIAL.splice(serialStart);
}

/** Drop the seeds a discarded render left after a checkpoint. */
function rewindSerial(serialStart: number): void {
	if (SERIAL !== null) SERIAL.length = serialStart;
}
// The active component frame (see Frame). Never null during a render pass —
// render() installs a root frame before invoking the component.
let FRAME: Frame | null = null;
// Discovery jobs surfaced THIS pass/round (innermost suspending components).
let DEFERRED: Job[] | null = null;
// The innermost component currently rendering, so a suspending use() can capture
// it as a discovery job. Set by enterComponentFrame (and by render() for the
// root, whose bare use() has no enclosing sub-component).
let CURRENT_COMP: ServerComponent | null = null;
let CURRENT_PROPS: any = null;
let CURRENT_PARENT_SCOPE: SSRScope | null = null;
// Stable identity of the active async control-flow arm. Component frame paths
// alone cannot distinguish a child rendered at the same position in an @try's
// content and pending arms, even though those are separate client block scopes.
let ASYNC_SCOPE = '';
// DEV SSR HTML-parser context. Compiler-emitted ssrElement wrappers keep native
// elements on this stack while their children execute, including through
// component calls. The warning set is render-local and shared by canonical
// retries, so one authored relationship reports once without leaking between
// requests. Discovery passes leave it null because their output is discarded.
let CURRENT_SSR_ELEMENT: SsrElementContext | null = null;
// null = validation disabled (outside a canonical render / discovery pass),
// undefined = enabled but no warning set allocated yet.
let SSR_NESTING_WARNINGS: Set<string> | null | undefined = null;
// React's shared unknown-property cache lives for the lifetime of its module.
// Match that prop-name de-duplication across independent SSR calls. Lazily
// allocated from DEV-only branches, so optimized server bundles erase it.
let DEV_SSR_ATTRIBUTE_WARNINGS: Set<string> | null = null;
let DEV_SSR_CUSTOM_HOST_DEPTH = 0;
// Islands-only shell witness (RenderOptions.shellWitness), installed per
// canonical pass of a development render that asked for it. Null otherwise,
// including every production and discovery pass, so each witness site costs
// one null check on a branch that already drops or reads the construct. The
// environment check after it lets a production bundle drop the site entirely.
// Cached per-pass dev check so Node SSR (where bundlers leave NODE_ENV live at
// runtime) avoids repeated C++ `getenv()` lookups on hot paths. Defaults to
// `true` outside a pass so direct helper calls still observe live NODE_ENV, and
// every guarded site retains the inline production check so bundler DCE folds
// dev branches away completely.
let PASS_DEV = true;

let SHELL_WITNESS: ShellWitnessSink | null = null;

// Walk a frame to its dotted path ('' for the root). Memoized per frame.
function framePath(f: Frame): string {
	if (f.path !== null) return f.path;
	const p = f.parent === null ? '' : framePath(f.parent) + '/' + f.seg;
	f.path = p;
	return p;
}

function asyncFramePath(frame: Frame | null): string {
	return (frame === null ? '' : framePath(frame)) + ASYNC_SCOPE;
}

// Scoped counters start as a bare string for the common single-occurrence case
// (zero allocation on components with one @try/use/child scope), promote to a
// flat [key, count, …] pair list for a handful of distinct scopes, and promote
// to a Map when fan-out grows past the limit.
type ScopedCounts = string | (string | number)[] | Map<string, number>;
const SCOPED_COUNTS_ARRAY_LIMIT = 8;

function nextScopedArrayCount(counts: (string | number)[], key: string): number {
	for (let i = 0; i < counts.length; i += 2) {
		if (counts[i] === key) {
			const next = counts[i + 1] as number;
			counts[i + 1] = next + 1;
			return next;
		}
	}
	if (counts.length === SCOPED_COUNTS_ARRAY_LIMIT * 2) return -1;
	counts.push(key, 1);
	return 0;
}

function promoteScopedCounts(counts: (string | number)[], key: string): Map<string, number> {
	const promoted = new Map<string, number>();
	for (let i = 0; i < counts.length; i += 2) {
		promoted.set(counts[i] as string, counts[i + 1] as number);
	}
	promoted.set(key, 1);
	return promoted;
}

// Every scope key reaching nextFrameOccurrence/nextChildSegment under `frame`
// is frame.asyncScope or a membrane extension of it (all ASYNC_SCOPE writes
// append to, or restore toward, the active frame's scope). The suffix alone
// discriminates between this frame's scopes, so counters key on it rather than
// re-scanning a shared path prefix that grows with component depth.
function scopeSuffix(frame: Frame): string {
	const scope = ASYNC_SCOPE;
	if (PASS_DEV && process.env.NODE_ENV !== 'production' && !scope.startsWith(frame.asyncScope)) {
		throw new Error(formatServerError(65));
	}
	return scope.slice(frame.asyncScope.length);
}

function nextFrameOccurrence(frame: Frame, base: string): number {
	const key = ASYNC_SCOPE === frame.asyncScope ? base : scopeSuffix(frame) + '\0' + base;
	const counts = frame.occ;
	if (counts === null) {
		frame.occ = key;
		return 0;
	}
	if (typeof counts === 'string') {
		if (counts === key) {
			frame.occ = [key, 2];
			return 1;
		}
		frame.occ = [counts, 1, key, 1];
		return 0;
	}
	if (!Array.isArray(counts)) {
		const next = counts.get(key) ?? 0;
		counts.set(key, next + 1);
		return next;
	}
	const next = nextScopedArrayCount(counts, key);
	if (next >= 0) return next;
	frame.occ = promoteScopedCounts(counts, key);
	return 0;
}

function nextChildSegment(frame: Frame): number {
	if (ASYNC_SCOPE === frame.asyncScope) return frame.nextChild++;
	const key = scopeSuffix(frame);
	const counts = frame.scopedChildren;
	if (counts === null) {
		frame.scopedChildren = key;
		return 0;
	}
	if (typeof counts === 'string') {
		if (counts === key) {
			frame.scopedChildren = [key, 2];
			return 1;
		}
		frame.scopedChildren = [counts, 1, key, 1];
		return 0;
	}
	if (!Array.isArray(counts)) {
		const next = counts.get(key) ?? 0;
		counts.set(key, next + 1);
		return next;
	}
	const next = nextScopedArrayCount(counts, key);
	if (next >= 0) return next;
	frame.scopedChildren = promoteScopedCounts(counts, key);
	return 0;
}

function ssrScope(parent: SSRScope | null): SSRScope {
	return { parent, $$ctxValues: null };
}

function parserNamespacesForTag(
	tag: string,
	inherited: ParserNamespace,
): { namespace: ParserNamespace; childrenNamespace: ParserNamespace } {
	const semanticTag = tag.toLowerCase();
	const namespace: ParserNamespace =
		semanticTag === 'svg'
			? 'svg'
			: semanticTag === 'math'
				? 'mathml'
				: inherited === 'html' && SVG_ONLY_LOWERCASE_TAGS.has(semanticTag)
					? 'svg'
					: inherited;
	const childrenNamespace: ParserNamespace =
		semanticTag === 'foreignobject'
			? 'html'
			: semanticTag === 'svg'
				? 'svg'
				: semanticTag === 'math'
					? 'mathml'
					: inherited === 'html' && SVG_ONLY_LOWERCASE_TAGS.has(semanticTag)
						? 'svg'
						: inherited;
	return { namespace, childrenNamespace };
}

function ssrElementNamespaces(
	tag: string,
	parent: SsrElementContext | null,
): { namespace: ParserNamespace; childrenNamespace: ParserNamespace } {
	return parserNamespacesForTag(tag, parent?.childrenNamespace ?? FRAME?.namespace ?? 'html');
}

function reportInvalidHtmlNesting(message: string): void {
	const warning =
		'Octane SSR invalid HTML nesting: ' +
		message +
		'\n\nThe browser will repair this HTML before hydration. This can shift content and cause a hydration mismatch.';
	let seen = SSR_NESTING_WARNINGS;
	if (seen === null) return;
	if (seen === undefined) {
		seen = new Set();
		SSR_NESTING_WARNINGS = seen;
		if (RESOLVED !== null) RESOLVED.nestingWarnings = seen;
	}
	if (seen.has(warning)) return;
	seen.add(warning);
	console.error(warning);
}

/** Scope one native element, optionally forcing its DOM/parser namespace. */
function withSsrElementContext(
	tag: string,
	location: string | undefined,
	render: () => string,
	forcedNamespace?: ParserNamespace,
	htmlIntegrationPoint?: boolean,
): string {
	const parent = CURRENT_SSR_ELEMENT;
	const { namespace, childrenNamespace: inheritedChildrenNamespace } =
		forcedNamespace === undefined
			? ssrElementNamespaces(tag, parent)
			: { namespace: forcedNamespace, childrenNamespace: forcedNamespace };
	const childrenNamespace = htmlIntegrationPoint === true ? 'html' : inheritedChildrenNamespace;
	const semanticTag = tag.toLowerCase();
	const element: SsrElementContext = {
		tag: semanticTag,
		parent,
		namespace,
		childrenNamespace,
		location,
	};

	// Foreign-content parsing is independent of the HTML repair rules. Stop at
	// that boundary; <foreignObject> children naturally start a fresh HTML chain.
	if (
		process.env.NODE_ENV !== 'production' &&
		SSR_NESTING_WARNINGS !== null &&
		namespace === 'html' &&
		parent?.namespace === 'html'
	) {
		const parentMessage = invalidHtmlNestingWithParent(
			semanticTag,
			parent.tag,
			location,
			parent.location,
		);
		if (parentMessage !== null) reportInvalidHtmlNesting(parentMessage);

		let ancestor = parent.parent;
		const ancestors = [parent.tag];
		while (ancestor !== null && ancestor.namespace === 'html') {
			ancestors.push(ancestor.tag);
			const ancestorMessage = invalidHtmlNestingWithAncestor(
				semanticTag,
				ancestors,
				location,
				ancestor.location,
			);
			if (ancestorMessage !== null) reportInvalidHtmlNesting(ancestorMessage);
			ancestor = ancestor.parent;
		}
	}

	CURRENT_SSR_ELEMENT = element;
	try {
		return render();
	} finally {
		CURRENT_SSR_ELEMENT = parent;
	}
}

/**
 * Compiler ABI: validate and scope one native element during a DEV SSR render.
 * `clientWork` lists the element's authored props that need client code and
 * that the server output erases: its event handlers, `ref`, and a `value` or
 * `checked` the user could edit.
 */
export function ssrElement(
	tag: string,
	location: string | undefined,
	render: () => string,
	htmlIntegrationPoint?: boolean,
	clientWork?: string,
): string {
	if (!PASS_DEV || SSR_NESTING_WARNINGS === null || process.env.NODE_ENV === 'production') {
		return render();
	}
	if (clientWork !== undefined && SHELL_WITNESS !== null) {
		for (const name of clientWork.split(' ')) {
			reportShellWitness(
				name === 'ref' ? 'ref' : name === 'value' || name === 'checked' ? 'control' : 'event',
				name,
				tag.toLowerCase(),
				location,
			);
		}
	}
	return withSsrElementContext(tag, location, render, undefined, htmlIntegrationPoint);
}

/**
 * Client work a server render serialized outside every independent
 * `<Hydrate>` island (see `RenderOptions.shellWitness`).
 */
export interface ShellWitness {
	/**
	 * A delegated event handler or function form action, a ref, an effect or
	 * store-subscription hook, a controlled form value the user can edit, or a
	 * live signal-handle binding.
	 */
	readonly kind: 'event' | 'ref' | 'effect' | 'control' | 'signal';
	/** The prop (`onClick`, `ref`, `value`), hook (`useEffect`), or signal kind (`derived`). */
	readonly name: string;
	/** The host element that carries the prop or binding. */
	readonly tag?: string;
	/** `file:line:column` of that element, present in development compiler output. */
	readonly location?: string;
	/** The rendering component, or for a hook the function that called it. */
	readonly component?: string;
}

interface ShellWitnessSink {
	readonly report: (witness: ShellWitness) => void;
	/** One report per construct and site for the whole render, across passes. */
	readonly seen: Set<string>;
	/** Depth of independent Hydrate subtrees: islands activate on their own. */
	islands: number;
}

function componentName(component: ServerComponent | null): string | undefined {
	if (component === null) return undefined;
	const displayName = (component as { displayName?: unknown }).displayName;
	return typeof displayName === 'string' ? displayName : component.name || undefined;
}

/** Report one construct unless an independent island owns it or it was already reported. */
function reportShellWitness(
	kind: ShellWitness['kind'],
	name: string,
	tag: string | undefined,
	location: string | undefined,
	caller?: string,
): void {
	const sink = SHELL_WITNESS!;
	if (sink.islands !== 0) return;
	const component = caller ?? componentName(CURRENT_COMP);
	const key = kind + ' ' + name + ' ' + (tag ?? '') + ' ' + (location ?? component ?? '');
	if (sink.seen.has(key)) return;
	sink.seen.add(key);
	const witness: { -readonly [K in keyof ShellWitness]: ShellWitness[K] } = { kind, name };
	if (tag !== undefined) witness.tag = tag;
	if (location !== undefined) witness.location = location;
	if (component !== undefined) witness.component = component;
	sink.report(witness);
}

/** A prop or binding on the host element being serialized. */
function witnessShellHost(kind: ShellWitness['kind'], name: string, tag?: string): void {
	const element = CURRENT_SSR_ELEMENT;
	reportShellWitness(kind, name, tag ?? element?.tag, element?.location);
}

/**
 * An effect or subscription hook. A route's page and layout run inside its
 * root wrapper's frame, so the hook's caller names the function more exactly
 * than the frame does. Only reached for a witness, never on a static shell.
 */
function witnessShellHook(name: string, hook: Function): void {
	if (SHELL_WITNESS!.islands !== 0) return;
	let caller: string | undefined;
	const capture = (Error as { captureStackTrace?: (target: object, above: Function) => void })
		.captureStackTrace;
	if (capture !== undefined) {
		const trace: { stack?: string } = {};
		capture(trace, hook);
		// Only the hook's own caller: an anonymous frame names nothing.
		const frame = /^\s*at (?:async )?([^\s(]+) \(/.exec(trace.stack?.split('\n')[1] ?? '');
		if (frame !== null) caller = frame[1].slice(frame[1].lastIndexOf('.') + 1) || undefined;
	}
	reportShellWitness('effect', name, undefined, undefined, caller);
}

function isEventPropName(name: string): boolean {
	if (name.length < 3 || name.charCodeAt(0) !== 111 /* o */ || name.charCodeAt(1) !== 110 /* n */)
		return false;
	const c = name.charCodeAt(2);
	return c >= 65 && c <= 90;
}

/**
 * A controlled `value`/`checked` diverges without the renderer only where the
 * user can change it: React's controlled-without-a-handler rule, with the
 * native editability of readOnly (input and textarea) and disabled controls.
 */
function witnessShellControls(tag: string, prop: (name: string) => unknown): void {
	if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') return;
	if (prop('disabled') || (tag !== 'select' && (prop('readOnly') || prop('readonly')))) return;
	if (
		prop('value') != null &&
		!(tag === 'input' && READ_ONLY_VALUE_INPUT_TYPES.has(prop('type') as string))
	)
		witnessShellHost('control', 'value', tag);
	if (tag === 'input' && prop('checked') != null) witnessShellHost('control', 'checked', tag);
}

/** Compiler ABI: validate one authored static or dynamic text child in DEV SSR. */
export function ssrNestingText(value: unknown): string {
	const text = ssrText(value);
	if (PASS_DEV && process.env.NODE_ENV !== 'production' && text !== '') {
		const parent = CURRENT_SSR_ELEMENT;
		if (parent !== null && parent.namespace === 'html' && SSR_NESTING_WARNINGS !== null) {
			const message = invalidHtmlTextNesting(text, parent.tag, parent.location);
			if (message !== null) reportInvalidHtmlNesting(message);
		}
	}
	return text;
}

const NOOP = (): void => {};

/**
 * React-compatible Fragment sentinel. Value-position `<Fragment>` sites compile
 * to ordinary element descriptors in both modes; ssrChild recognizes this type
 * and flattens its children with the same wrapper/key rules as the client.
 */
export const Fragment: typeof FRAGMENT_TAG = FRAGMENT_TAG;

/**
 * React-19 `<Activity>` sentinel. Direct template sites lower to `ssrActivity`;
 * generic component and descriptor sites dispatch by this same symbol identity.
 * Its public type is component-shaped so aliases and JSX values type-check.
 */
export const Activity = ACTIVITY_TAG as unknown as (props: {
	mode?: 'visible' | 'hidden' | undefined;
	children?: unknown;
	name?: string | undefined;
	key?: string | number | bigint | null | undefined;
}) => unknown;

interface ElementDescriptor {
	$$kind: typeof ELEMENT_TAG;
	// A server ComponentBody (component-value form, e.g. `{<Comp/>}`) OR a host tag
	// string (`'li'`), produced when host JSX appears at a VALUE position (a
	// `.map(...)` callback, a render-prop arrow body, an array literal).
	type: ServerEntryComponent | string | typeof Fragment | typeof Activity;
	props: any;
	// React-style `key`, lifted out of props (consulted by the client's de-opt list
	// path on hydration; the server only renders it into markup).
	key: any;
	// React 19 ref-as-prop plus the deprecated element-level alias.
	ref: any;
	// `createElement(type, props, ...children)` children for the host form; `null`
	// for the component-value form (children flow through the component's props).
	children: any;
	/** @internal Compiler-stable component invocation identity. */
	__octaneInvocationSite?: string;
}

// Scoped descriptors keep their ordinary public shape while deferring child
// evaluation. The component serializer must pass these props through intact:
// spreading them would invoke the child accessor before entering the component.
const SCOPED_ELEMENT_PROPS = new WeakSet<object>();
const SCOPED_CHILDREN_RESOLVER = Symbol('octane.scopedChildrenResolver');
const SCOPED_VALUE_RESOLVER = Symbol('octane.scopedValueResolver');

type DeferredChildren = { [SCOPED_CHILDREN_RESOLVER]: () => unknown };
type DeferredValue = ElementDescriptor & { [SCOPED_VALUE_RESOLVER]: () => ElementDescriptor };

function getScopedChildren(this: DeferredChildren): unknown {
	return this[SCOPED_CHILDREN_RESOLVER]();
}

const SCOPED_CHILDREN_PROPERTY = { configurable: true, enumerable: true, get: getScopedChildren };

function setScopedChildrenResolver(target: object, resolve: () => unknown): void {
	Object.defineProperty(target, SCOPED_CHILDREN_RESOLVER, { value: resolve });
}

// Each deferred record keeps its resolver while sharing accessor identities.
const SCOPED_VALUE_PROPERTIES: PropertyDescriptorMap = {
	type: {
		configurable: true,
		enumerable: true,
		get(this: DeferredValue) {
			return this[SCOPED_VALUE_RESOLVER]().type;
		},
	},
	props: {
		configurable: true,
		enumerable: true,
		get(this: DeferredValue) {
			return this[SCOPED_VALUE_RESOLVER]().props;
		},
	},
	key: {
		configurable: true,
		enumerable: true,
		get(this: DeferredValue) {
			return this[SCOPED_VALUE_RESOLVER]().key;
		},
	},
	ref: {
		configurable: true,
		enumerable: true,
		get(this: DeferredValue) {
			return this[SCOPED_VALUE_RESOLVER]().ref;
		},
	},
	children: {
		configurable: true,
		enumerable: true,
		get(this: DeferredValue) {
			return this[SCOPED_VALUE_RESOLVER]().children;
		},
	},
	// Ordinary descriptors own this internal field only when a site exists, and
	// a deferred value cannot know without resolving its record. Keep it readable
	// but non-enumerable so the value enumerates the same public keys.
	__octaneInvocationSite: {
		configurable: true,
		enumerable: false,
		get(this: DeferredValue) {
			return this[SCOPED_VALUE_RESOLVER]().__octaneInvocationSite;
		},
	},
};

function restoreWritableScopedChildren(props: any, name: string, value: unknown): boolean {
	const inherited = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(props), name);
	if (inherited?.get === undefined && inherited?.set === undefined) return false;
	// An inherited accessor can write children before deferred children replace it.
	Object.defineProperty(props, 'children', {
		configurable: true,
		enumerable: true,
		writable: true,
		value,
	});
	return true;
}

/** Copy a scoped element's config and defaults without eagerly reading its children. */
function copyScopedElementConfig(type: any, config: any): any {
	// A copied __proto__ can intercept later assignments. Keep the original
	// copying/defaulting order before installing deferred children in that case.
	if (
		(config != null && hasOwnProp.call(config, '__proto__')) ||
		hasOwnProp.call(Object.prototype, 'children')
	) {
		const props = copyElementConfig(config);
		applyElementDefaultProps(type, props);
		Object.defineProperty(props, 'children', SCOPED_CHILDREN_PROPERTY);
		return props;
	}
	const props: any = {};
	let copiedChildren: unknown;
	let hasChildren = false;
	let childrenAreWritable = false;
	if (config != null) {
		for (const name in config) {
			if (name === 'key' || !hasOwnProp.call(config, name)) continue;
			if (name === 'children') {
				// Copying the config reads its getter once. Defining the accessor in
				// this position also preserves Object.keys order for spread children.
				copiedChildren = config[name];
				Object.defineProperty(props, 'children', SCOPED_CHILDREN_PROPERTY);
				hasChildren = true;
			} else {
				const value = config[name];
				if (
					hasChildren &&
					!childrenAreWritable &&
					!hasOwnProp.call(props, name) &&
					restoreWritableScopedChildren(props, name, copiedChildren)
				) {
					childrenAreWritable = true;
				}
				props[name] = value;
			}
		}
	}
	const defaults = type?.defaultProps;
	if (defaults != null) {
		for (const name in defaults) {
			if (name === 'children') {
				// The ordinary defaulting pass reads this property only when its
				// copied value is undefined. Keep that observable getter read without
				// evaluating the deferred children in our replacement accessor.
				if (
					(childrenAreWritable ? props.children : hasChildren ? copiedChildren : props.children) ===
					undefined
				) {
					const defaultChildren = defaults[name];
					copiedChildren = defaultChildren;
					if (childrenAreWritable) {
						props.children = defaultChildren;
					} else if (!hasChildren) {
						// A caller-provided __proto__ (or modified Object.prototype)
						// can intercept the original assignment. Keep that rare path's
						// setter/throw and insert the accessor at the end afterward.
						if (
							Object.getPrototypeOf(props) !== Object.prototype ||
							Object.getOwnPropertyDescriptor(Object.prototype, 'children') !== undefined
						) {
							props.children = defaultChildren;
						} else {
							Object.defineProperty(props, 'children', SCOPED_CHILDREN_PROPERTY);
							hasChildren = true;
						}
					}
				}
			} else {
				if (
					hasChildren &&
					!childrenAreWritable &&
					!hasOwnProp.call(props, name) &&
					restoreWritableScopedChildren(props, name, copiedChildren)
				) {
					childrenAreWritable = true;
				}
				if (props[name] === undefined) props[name] = defaults[name];
			}
		}
	}
	if (childrenAreWritable || !hasChildren)
		Object.defineProperty(props, 'children', SCOPED_CHILDREN_PROPERTY);
	return props;
}

function hasElementConfigKey(config: any): boolean {
	if (config == null || (typeof config !== 'object' && typeof config !== 'function')) return false;
	// React's development-only props.key warning getter is not a real key, and
	// must not be INVOKED (calling it emits React's warning). The reflective probe
	// allocates a descriptor object, so reach it only when a `key` is actually
	// present — the common no-key call now costs one lookup. Deliberately NOT
	// gated on the build mode the way the client twin is: an SSR bundle does not
	// always fold the dev-mode env check away, and reading it per call would cost
	// more than the allocation it saves.
	if (hasOwnProp.call(config, 'key')) {
		const own = Object.getOwnPropertyDescriptor(config, 'key');
		if (own?.get != null && (own.get as any).isReactWarning) return false;
	}
	return config.key !== undefined;
}

function copyElementConfig(config: any): any {
	const props: any = {};
	if (config == null) return props;
	for (const name in config) {
		if (name !== 'key' && hasOwnProp.call(config, name)) {
			props[name] = config[name];
		}
	}
	return props;
}

function finalizeElementDescriptor(descriptor: ElementDescriptor): ElementDescriptor {
	if (PASS_DEV && process.env.NODE_ENV !== 'production') {
		Object.freeze(descriptor.props);
		Object.freeze(descriptor);
	}
	return descriptor;
}

function createNativeServerScopedResolver<T>(read: () => T): () => T {
	let resolved = false;
	let resolvedScope: SSRScope | null = null;
	let resolvedWitness: NativeReadWitness | null | undefined;
	let resolvedValue: T;
	return (): T => {
		const scope = CURRENT_SCOPE;
		const token = beginNativeReadScope(undefined);
		let completed = false;
		try {
			if (
				!resolved ||
				resolvedScope !== scope ||
				(token >= 0 && resolvedWitness === undefined) ||
				!validateNativeReadWitness(resolvedWitness)
			) {
				const witnessToken = beginNativeReadWitness();
				let readCompleted = false;
				let next: T;
				let nextWitness: NativeReadWitness | null;
				try {
					next = read();
					readCompleted = true;
				} finally {
					nextWitness = finishNativeReadWitness(witnessToken, readCompleted);
				}
				resolvedScope = scope;
				resolvedWitness = token < 0 ? undefined : nextWitness;
				resolvedValue = next;
				resolved = true;
			} else if (token >= 0) {
				replayNativeReadWitness(resolvedWitness);
			}
			completed = true;
			return resolvedValue;
		} finally {
			endNativeReadScope(token, completed);
		}
	};
}

/** Server twin of the compiler-only complete JSX-record deferral helper. */
export function createScopedValue(readElement: () => ElementDescriptor): ElementDescriptor {
	let resolved: ElementDescriptor | undefined;
	let resolvedScope: SSRScope | null = null;

	const resolve = (): ElementDescriptor => {
		const scope = CURRENT_SCOPE;
		if (resolved === undefined || resolvedScope !== scope) {
			const next = readElement();
			resolvedScope = scope;
			resolved = next;
		}
		return resolved;
	};
	return scopedValueDescriptor(resolve);
}

/**
 * Server twin of the client check: argument 1 of a compiled return-JSX function
 * is the current Scope only when the renderer invokes it as a component body.
 *
 * @internal
 */
export function isRenderCall(scope: unknown): boolean {
	return scope === CURRENT_SCOPE && scope !== null;
}

/** @internal Native complete-record deferral with request-local evidence. */
export function nativeCreateScopedValue(readElement: () => ElementDescriptor): ElementDescriptor {
	return scopedValueDescriptor(createNativeServerScopedResolver(readElement));
}

function scopedValueDescriptor(resolve: () => ElementDescriptor): ElementDescriptor {
	const descriptor = { $$kind: ELEMENT_TAG } as ElementDescriptor;
	// The client and server runtimes may share a realm. Seed this module's own
	// resolver before the public accessor transitions so their distinct getters
	// do not compete for the same initial V8 map.
	Object.defineProperty(descriptor, SCOPED_VALUE_RESOLVER, { value: resolve });
	Object.defineProperty(descriptor, 'type', SCOPED_VALUE_PROPERTIES['type']);
	Object.defineProperty(descriptor, 'props', SCOPED_VALUE_PROPERTIES['props']);
	Object.defineProperty(descriptor, 'key', SCOPED_VALUE_PROPERTIES['key']);
	Object.defineProperty(descriptor, 'ref', SCOPED_VALUE_PROPERTIES['ref']);
	Object.defineProperty(descriptor, 'children', SCOPED_VALUE_PROPERTIES['children']);
	Object.defineProperty(
		descriptor,
		'__octaneInvocationSite',
		SCOPED_VALUE_PROPERTIES['__octaneInvocationSite'],
	);
	if (PASS_DEV && process.env.NODE_ENV !== 'production') Object.freeze(descriptor);
	return descriptor;
}

/** Server twin of the compiler-only scope-preserving JSX descriptor factory. */
export function createScopedElement(
	type: ServerEntryComponent | string | typeof Fragment | typeof Activity,
	props: any,
	readChildren: () => unknown,
	invocationSite?: string,
): ElementDescriptor {
	const src = (props ?? null) as any;
	const key = hasElementConfigKey(src) ? '' + src.key : null;
	const copiedProps = copyScopedElementConfig(type, src);

	let resolved = false;
	let resolvedScope: SSRScope | null = null;
	let resolvedChildren: unknown;
	const children = (): unknown => {
		const scope = CURRENT_SCOPE;
		if (!resolved || resolvedScope !== scope) {
			const nextChildren = readChildren();
			resolvedScope = scope;
			resolvedChildren = nextChildren;
			resolved = true;
		}
		return resolvedChildren;
	};
	return scopedElementDescriptor(type, copiedProps, key, children, invocationSite);
}

/** @internal Native child deferral with evidence on every resolving scope. */
export function nativeCreateScopedElement(
	type: ServerEntryComponent | string | typeof Fragment | typeof Activity,
	props: any,
	readChildren: () => unknown,
	invocationSite?: string,
): ElementDescriptor {
	const src = (props ?? null) as any;
	const key = hasElementConfigKey(src) ? '' + src.key : null;
	const copiedProps = copyScopedElementConfig(type, src);
	return scopedElementDescriptor(
		type,
		copiedProps,
		key,
		createNativeServerScopedResolver(readChildren),
		invocationSite,
	);
}

function scopedElementDescriptor(
	type: ServerEntryComponent | string | typeof Fragment | typeof Activity,
	copiedProps: any,
	key: string | null,
	children: () => unknown,
	invocationSite?: string,
): ElementDescriptor {
	setScopedChildrenResolver(copiedProps, children);
	SCOPED_ELEMENT_PROPS.add(copiedProps);
	const descriptor: ElementDescriptor = {
		$$kind: ELEMENT_TAG,
		type,
		props: copiedProps,
		key,
		ref: copiedProps.ref !== undefined ? copiedProps.ref : null,
	} as ElementDescriptor;
	if (invocationSite !== undefined) descriptor.__octaneInvocationSite = invocationSite;
	Object.defineProperty(descriptor, 'children', SCOPED_CHILDREN_PROPERTY);
	setScopedChildrenResolver(descriptor, children);
	return finalizeElementDescriptor(descriptor);
}

/** Declare a host component at module scope, e.g. const Heading = tag`h2`. */
export function tag(parts: TemplateStringsArray) {
	return createLiteralTag(parts, createElement);
}

// Server `createElement(type, props, ...children)` — produces the SAME descriptor
// shape as the client runtime's `createElement` (see runtime.ts). The compiler
// lowers VALUE-position JSX (a `.map` callback, a render-prop arrow body, an array
// literal) to this call in BOTH modes, so the same lowered call resolves to the
// client-or-server `createElement` per build, and `ssrChild` renders the result.
export function createElement(
	type: ServerEntryComponent | string | typeof Fragment | typeof Activity,
	props?: any,
	...children: any[]
): ElementDescriptor {
	return createElementFromConfig(undefined, type, props, children);
}

/** @internal Compiler-authored element descriptor with stable invocation identity. */
export function createElementAt(
	invocationSite: string,
	type: ServerEntryComponent | string | typeof Fragment | typeof Activity,
	props?: any,
	...children: any[]
): ElementDescriptor {
	return createElementFromConfig(invocationSite, type, props, children);
}

/** @internal Compiler-owned positional children; omitted children allocate no rest array. */
export function createElementFromConfig(
	invocationSite: string | undefined,
	type: ServerEntryComponent | string | typeof Fragment | typeof Activity,
	props: any,
	children?: any[],
): ElementDescriptor {
	if (typeof type === 'function' && isRendererContext(type)) {
		registerServerRendererContextProvider(renderServerContextProvider);
	}
	const src = (props ?? null) as any;
	const key = hasElementConfigKey(src) ? '' + src.key : null;
	const hasPositional = children !== undefined && children.length > 0;
	let kids = hasPositional ? (children.length === 1 ? children[0] : children) : src?.children;
	if (children !== undefined && children.length > 1) {
		POSITIONAL_CHILDREN.add(children);
		if (PASS_DEV && process.env.NODE_ENV !== 'production') Object.freeze(children);
	}
	// Lift `key` OUT of props (React semantics — key is never a real prop), and mirror
	// positional children into `props.children` for the same React element shape as the
	// client runtime. Positional children override an explicit `props.children`.
	const p = copyElementConfig(src);
	if (hasPositional) p.children = kids;
	applyElementDefaultProps(type, p);
	kids = p.children;
	const descriptor: ElementDescriptor = {
		$$kind: ELEMENT_TAG,
		type,
		props: p,
		key,
		ref: p.ref !== undefined ? p.ref : null,
		children: kids ?? null,
	};
	if (invocationSite !== undefined) descriptor.__octaneInvocationSite = invocationSite;
	return finalizeElementDescriptor(descriptor);
}

// Multiple createElement children and compiler-lowered shorthand fragments are
// fixed positional siblings, not reorderable runtime arrays. Track their wrapper
// kind exactly like the client so nested array/Fragment identity paths remain
// stable across server retries and hydration.
const POSITIONAL_CHILDREN = new WeakSet<object>();

// Server half of the client runtime's `positionalChildren` (see runtime.ts).
export function positionalChildren(children: unknown[]): unknown[] {
	POSITIONAL_CHILDREN.add(children);
	return children;
}

function isElementDescriptor(v: any): v is ElementDescriptor {
	return v != null && v.$$kind === ELEMENT_TAG;
}

function isFragmentDescriptor(value: any): value is ElementDescriptor {
	return isElementDescriptor(value) && value.type === Fragment;
}

function fragmentDescriptorChildren(value: ElementDescriptor): any[] {
	const children = value.children;
	if (children == null) return [];
	return Array.isArray(children) ? children : [children];
}

/** Server counterpart of the client's cold ref-bearing Fragment wrapper. */
function fragmentRefDescriptor(value: ElementDescriptor): ElementDescriptor {
	return {
		$$kind: ELEMENT_TAG,
		type: renderFragmentRefDescriptor,
		props: value,
		key: value.key,
		ref: null,
		children: null,
	};
}

/** Retain the exact range adopted by the client without attaching its ref. */
function renderFragmentRefDescriptor(
	descriptor: Pick<ElementDescriptor, 'ref' | 'children'>,
	scope: SSRScope,
): string {
	return ssrHtml(
		ssrFragmentMarker(true, descriptor.ref) +
			ssrChild(descriptor.children, scope) +
			ssrFragmentMarker(false),
	);
}

type SsrDeoptWrapperKind = 'array' | 'fragment';

interface PreparedSsrDeoptList {
	items: any[];
	keys: any[];
}

function ssrDeoptWrapperKind(value: any[]): SsrDeoptWrapperKind {
	return POSITIONAL_CHILDREN.has(value as object) ? 'fragment' : 'array';
}

function ssrDeoptKey(item: any, index: number): any {
	return isElementDescriptor(item) && item.key != null ? item.key : index;
}

function scopedSsrDeoptKey(
	path: readonly (string | number)[],
	item: any,
	index: number,
	key: any,
): string | number {
	const explicit = isElementDescriptor(item) && item.key != null;
	// The client's key namespaces: a plain top-level position stays a number,
	// an explicit top-level key gains a 'k' prefix, and wrapper paths are JSON
	// (always '['-prefixed). Signal identity reads these keys as list-item tokens,
	// so they must be byte-identical to the client's prepareDeoptList keys.
	if (path.length === 0) return explicit ? 'k' + String(key) : index;
	return JSON.stringify([path, explicit ? 'key' : 'index', explicit ? String(key) : index]);
}

const SSR_DEOPT_KEY_STRINGIFY = JSON.stringify;

function nestedImplicitSsrKeyPrefix(path: readonly (string | number)[]): string | null {
	// Match the client's prefix optimization only for inert wrapper paths. A
	// serializer replaced after import or toJSON hook still sees the full tuple.
	if (JSON.stringify !== SSR_DEOPT_KEY_STRINGIFY || 'toJSON' in path) return null;
	for (let i = 0; i < path.length; i++) {
		const type = typeof path[i];
		if (type !== 'string' && type !== 'number') return null;
	}
	return '[' + JSON.stringify(path) + ',"index",';
}

function appendNestedSsrDeoptKey(
	outKeys: any[],
	path: readonly (string | number)[],
	item: any,
	index: number,
	key: any,
	implicitPrefix: string | null | undefined,
): string | null | undefined {
	const explicit = isElementDescriptor(item) && item.key != null;
	if (!explicit) {
		// Reuse only within this synchronous container walk; retries and nested
		// wrappers each build their own prefix. Fully keyed lists never need one.
		if (implicitPrefix === undefined) implicitPrefix = nestedImplicitSsrKeyPrefix(path);
		if (
			implicitPrefix !== null &&
			JSON.stringify === SSR_DEOPT_KEY_STRINGIFY &&
			!('toJSON' in path)
		) {
			outKeys.push(implicitPrefix + index + ']');
			return implicitPrefix;
		}
	}
	outKeys.push(JSON.stringify([path, explicit ? 'key' : 'index', explicit ? String(key) : index]));
	return implicitPrefix;
}

// Mirror the client runtime's flattenReactChildContainer exactly: array and
// Fragment wrappers disappear from the rendered leaf list, while their nesting,
// kind, and explicit keys remain encoded into each leaf identity. Markup then has
// one hydration range per leaf inside the owning child-slot range.
function flattenSsrChildContainer(
	outItems: any[],
	outKeys: any[],
	children: any[],
	kind: SsrDeoptWrapperKind,
	path: readonly (string | number)[],
): void {
	const count = children.length;
	let implicitPrefix: string | null | undefined;
	for (let i = 0; i < count; i++) {
		const item = children[i];
		if (isFragmentDescriptor(item)) {
			if (item.ref != null || hasOwnProp.call(item.props, 'ref')) {
				outItems.push(fragmentRefDescriptor(item));
				if (path.length === 0 || count === 1) {
					outKeys.push(scopedSsrDeoptKey(path, item, i, ssrDeoptKey(item, i)));
				} else {
					implicitPrefix = appendNestedSsrDeoptKey(
						outKeys,
						path,
						item,
						i,
						ssrDeoptKey(item, i),
						implicitPrefix,
					);
				}
				continue;
			}
			const nested = fragmentDescriptorChildren(item);
			if (item.key != null) {
				flattenSsrChildContainer(outItems, outKeys, nested, 'fragment', [
					...path,
					'keyed-fragment',
					item.key,
				]);
			} else {
				const nestedPath =
					kind === 'fragment'
						? [...path, 'wrapper', count === 1 ? 0 : i]
						: count === 1
							? path
							: [...path, 'position', i, 'fragment'];
				flattenSsrChildContainer(outItems, outKeys, nested, 'fragment', nestedPath);
			}
			continue;
		}
		if (Array.isArray(item)) {
			const nestedKind = ssrDeoptWrapperKind(item);
			const nestedPath =
				nestedKind === kind
					? [...path, 'wrapper', count === 1 ? 0 : i]
					: count === 1
						? path
						: [...path, 'position', i, nestedKind];
			flattenSsrChildContainer(outItems, outKeys, item, nestedKind, nestedPath);
			continue;
		}
		outItems.push(item);
		// Keep flat lists on the small original helper; routing every leaf
		// through the nested-prefix helper regresses production SSR throughput.
		if (path.length === 0 || count === 1) {
			outKeys.push(scopedSsrDeoptKey(path, item, i, ssrDeoptKey(item, i)));
		} else {
			implicitPrefix = appendNestedSsrDeoptKey(
				outKeys,
				path,
				item,
				i,
				ssrDeoptKey(item, i),
				implicitPrefix,
			);
		}
	}
}

function prepareSsrDeoptList(value: any, includeKeyedSingle: boolean): PreparedSsrDeoptList | null {
	// Asked for EVERY serialized child, and the non-list answer (a lone component
	// descriptor, text, null) is the common one — build the two output arrays only
	// once a list regime is established. Mirrors prepareDeoptList in runtime.ts.
	if (isFragmentDescriptor(value)) {
		if (value.ref != null || hasOwnProp.call(value.props, 'ref')) {
			return {
				items: [fragmentRefDescriptor(value)],
				keys: [scopedSsrDeoptKey([], value, 0, value.key ?? 0)],
			};
		}
		const items: any[] = [];
		const keys: any[] = [];
		const path = value.key == null ? [] : ['keyed-fragment', value.key];
		flattenSsrChildContainer(items, keys, fragmentDescriptorChildren(value), 'fragment', path);
		return { items, keys };
	}
	if (Array.isArray(value)) {
		const items: any[] = [];
		const keys: any[] = [];
		flattenSsrChildContainer(items, keys, value, ssrDeoptWrapperKind(value), []);
		return { items, keys };
	}
	if (includeKeyedSingle && isElementDescriptor(value) && value.key != null) {
		return { items: [value], keys: [scopedSsrDeoptKey([], value, 0, value.key)] };
	}
	return null;
}

// Server halves of the client runtime's React-compatible element utilities
// (see runtime.ts "isValidElement / cloneElement / Children"): libraries that
// inspect or re-project descriptor children (a Radix-style Slot, recharts'
// axis-tick cloning) compile for BOTH modes, so the same imports must resolve
// under `octane/server` too. Descriptors share the client shape (ELEMENT_TAG
// is Symbol.for-keyed), so the semantics match by construction.

/** True if `v` is an element descriptor from `createElement` / JSX-at-value. */
export function isValidElement(v: unknown): v is ElementDescriptor {
	return isElementDescriptor(v);
}

/**
 * `cloneElement(element, config?, ...children)` — a new descriptor with
 * `element`'s props shallow-merged under `config` (config wins), `key`
 * overridden by `config.key`, and children replaced by any passed positionally
 * (else the original children are kept). Mirrors the client runtime's
 * semantics; like the server `createElement`, children ride in BOTH
 * `props.children` (component form) and `descriptor.children` (host form).
 */
export function cloneElement(
	element: ElementDescriptor,
	config?: any,
	...children: any[]
): ElementDescriptor {
	if (!isElementDescriptor(element)) {
		throw new Error(formatServerError(4));
	}
	// Preserve deferred children until their represented component owns the read.
	let scopedChildren: (() => unknown) | undefined;
	let scopedResolver: (() => unknown) | undefined;
	let props: any;
	if (SCOPED_ELEMENT_PROPS.has(element.props)) {
		scopedChildren = Object.getOwnPropertyDescriptor(element, 'children')!.get;
		if (scopedChildren === getScopedChildren) {
			scopedResolver = (element as ElementDescriptor & DeferredChildren)[SCOPED_CHILDREN_RESOLVER];
		} else if (scopedChildren === SCOPED_VALUE_PROPERTIES['children'].get) {
			// A scoped value wrapping a scoped element reads its own resolver.
			const get = scopedChildren;
			scopedChildren = () => get!.call(element);
		}
		props = {};
		for (const name in element.props) {
			if (name !== 'key' && name !== 'children' && hasOwnProp.call(element.props, name)) {
				props[name] = element.props[name];
			}
		}
	} else {
		props = copyElementConfig(element.props);
	}
	let key = element.key;
	let replacedChildren = false;
	if (config != null) {
		if (hasElementConfigKey(config)) key = '' + config.key;
		for (const name in config) {
			if (name === 'key') continue;
			if (name === 'ref' && config.ref === undefined) continue;
			if (hasOwnProp.call(config, name)) {
				props[name] = config[name];
				if (name === 'children') replacedChildren = true;
			}
		}
	}
	const n = children.length;
	let kids: any;
	let preserveScopedChildren = false;
	if (n === 1) {
		kids = children[0];
	} else if (n > 1) {
		POSITIONAL_CHILDREN.add(children);
		kids = children;
	} else if (scopedChildren !== undefined && !replacedChildren) {
		Object.defineProperty(
			props,
			'children',
			scopedResolver === undefined
				? { configurable: true, enumerable: true, get: scopedChildren! }
				: SCOPED_CHILDREN_PROPERTY,
		);
		if (scopedResolver !== undefined) setScopedChildrenResolver(props, scopedResolver);
		SCOPED_ELEMENT_PROPS.add(props);
		preserveScopedChildren = true;
		kids = null;
	} else {
		// No new children: reuse `config.children` (now merged into props) or the original.
		kids = 'children' in props ? props.children : element.children;
	}
	if (n > 0) props.children = kids;
	let descriptor: ElementDescriptor;
	if (preserveScopedChildren) {
		descriptor = {
			$$kind: ELEMENT_TAG,
			type: element.type,
			props,
			key,
			ref: props.ref !== undefined ? props.ref : null,
		} as ElementDescriptor;
		Object.defineProperty(
			descriptor,
			'children',
			scopedResolver === undefined
				? { configurable: true, enumerable: true, get: scopedChildren! }
				: SCOPED_CHILDREN_PROPERTY,
		);
		if (scopedResolver !== undefined) setScopedChildrenResolver(descriptor, scopedResolver);
	} else {
		descriptor = {
			$$kind: ELEMENT_TAG,
			type: element.type,
			props,
			key,
			ref: props.ref !== undefined ? props.ref : null,
			children: kids ?? null,
		};
	}
	if (element.__octaneInvocationSite !== undefined)
		descriptor.__octaneInvocationSite = element.__octaneInvocationSite;
	return finalizeElementDescriptor(descriptor);
}

function cloneAndReplaceElementKey(element: ElementDescriptor, key: string): ElementDescriptor {
	// Traversal changes only the key, never the scope that resolves its children.
	const scopedChildren = SCOPED_ELEMENT_PROPS.has(element.props);
	let descriptor: ElementDescriptor;
	if (scopedChildren) {
		const get = Object.getOwnPropertyDescriptor(element, 'children')!.get;
		const copiedGetter =
			get === SCOPED_VALUE_PROPERTIES['children'].get ? () => get!.call(element) : get;
		descriptor = {
			$$kind: ELEMENT_TAG,
			type: element.type,
			props: element.props,
			key,
			ref: element.ref,
		} as ElementDescriptor;
		Object.defineProperty(
			descriptor,
			'children',
			get === getScopedChildren
				? SCOPED_CHILDREN_PROPERTY
				: { configurable: true, enumerable: true, get: copiedGetter! },
		);
		if (get === getScopedChildren) {
			setScopedChildrenResolver(
				descriptor,
				(element as ElementDescriptor & DeferredChildren)[SCOPED_CHILDREN_RESOLVER],
			);
		}
	} else {
		descriptor = {
			$$kind: ELEMENT_TAG,
			type: element.type,
			props: element.props,
			key,
			ref: element.ref,
			children: element.children,
		};
	}
	return finalizeElementDescriptor(descriptor);
}

function iterableChildArray(value: any): any[] | null {
	if (
		value == null ||
		typeof value === 'string' ||
		Array.isArray(value) ||
		isElementDescriptor(value)
	)
		return null;
	const iterator = childrenIterator(value);
	if (iterator === null) return null;
	const out: any[] = [];
	const cursor = iterator.call(value);
	let step: IteratorResult<any>;
	while (!(step = cursor.next()).done) out.push(step.value);
	return out;
}

interface ChildrenThenable<T = any> extends PromiseLike<T> {
	status?: 'pending' | 'fulfilled' | 'rejected';
	value?: T;
	reason?: any;
}

function resolveChildrenThenable(thenable: ChildrenThenable): any {
	// Inside an SSR pass, route through use() so the active @try/Suspense
	// boundary receives the private sentinel and render() records the promise for
	// a retry. A direct public Children call has no such boundary: track the
	// thenable in React's public shape and throw the pending thenable itself,
	// never leaking Octane's server-only sentinel to userland.
	if (FRAME !== null) return use(thenable);
	if (thenable.status === undefined) {
		thenable.status = 'pending';
		thenable.then(
			(value) => {
				if (thenable.status === 'pending') {
					thenable.status = 'fulfilled';
					thenable.value = value;
				}
			},
			(reason) => {
				if (thenable.status === 'pending') {
					thenable.status = 'rejected';
					thenable.reason = reason;
				}
			},
		);
	}
	if (thenable.status === 'fulfilled') return thenable.value;
	if (thenable.status === 'rejected') throw thenable.reason;
	throw thenable;
}

function describeObjectForError(value: object): string {
	let rendered: string;
	try {
		rendered = String(value);
	} catch {
		return 'object with keys {' + Object.keys(value).join(', ') + '}';
	}
	return rendered === '[object Object]'
		? 'object with keys {' + Object.keys(value).join(', ') + '}'
		: rendered;
}

function invalidChildError(child: object): Error {
	const found = describeObjectForError(child);
	return new Error(formatServerError(3, found));
}

function mapIntoChildren(
	children: any,
	out: any[],
	escapedPrefix: string,
	nameSoFar: string,
	callback: (child: any) => any,
): number {
	let type = typeof children;
	if (type === 'undefined' || type === 'boolean') {
		children = null;
		type = 'object';
	}
	const isLeaf =
		children === null ||
		type === 'string' ||
		type === 'number' ||
		type === 'bigint' ||
		isElementDescriptor(children) ||
		(children != null && children.$$kind === PORTAL_TAG);
	if (isLeaf) {
		const child = children;
		let mapped = callback(child);
		const childKey = nameSoFar === '' ? '.' + childElementKey(child, 0) : nameSoFar;
		if (Array.isArray(mapped)) {
			mapIntoChildren(mapped, out, escapeMappedElementKey(childKey) + '/', '', (value) => value);
		} else if (mapped != null) {
			if (isElementDescriptor(mapped)) {
				const mappedKey = mapped.key;
				mapped = cloneAndReplaceElementKey(
					mapped,
					escapedPrefix +
						(mappedKey != null && (!child || child.key !== mappedKey)
							? escapeMappedElementKey('' + mappedKey) + '/'
							: '') +
						childKey,
				);
			}
			out.push(mapped);
		}
		return 1;
	}

	let count = 0;
	const nextPrefix = nameSoFar === '' ? '.' : nameSoFar + ':';
	if (Array.isArray(children)) {
		for (let i = 0; i < children.length; i++) {
			const child = children[i];
			count += mapIntoChildren(
				child,
				out,
				escapedPrefix,
				nextPrefix + childElementKey(child, i),
				callback,
			);
		}
		return count;
	}

	const iterator = childrenIterator(children);
	if (iterator !== null) {
		const cursor = iterator.call(children);
		let step: IteratorResult<any>;
		let i = 0;
		while (!(step = cursor.next()).done) {
			const child = step.value;
			count += mapIntoChildren(
				child,
				out,
				escapedPrefix,
				nextPrefix + childElementKey(child, i++),
				callback,
			);
		}
		return count;
	}

	if (type === 'object') {
		if (typeof children.then === 'function') {
			return mapIntoChildren(
				resolveChildrenThenable(children),
				out,
				escapedPrefix,
				nameSoFar,
				callback,
			);
		}
		throw invalidChildError(children);
	}
	return 0;
}

// Server half of the client runtime's React-compatible `Children` — identical
// pure descriptor-value logic (see runtime.ts for the semantics comments).
export const Children = {
	forEach(children: any, fn: (child: any, index: number) => void, context?: any): void {
		if (children == null) return;
		let index = 0;
		mapIntoChildren(children, [], '', '', (child) => {
			fn.call(context, child, index++);
			return null;
		});
	},
	map<T>(
		children: any,
		fn: (child: any, index: number) => T,
		context?: any,
	): T[] | null | undefined {
		if (children == null) return children as null | undefined;
		const out: T[] = [];
		let index = 0;
		mapIntoChildren(children, out, '', '', (child) => fn.call(context, child, index++));
		return out;
	},
	count(children: any): number {
		if (children == null) return 0;
		return mapIntoChildren(children, [], '', '', () => null);
	},
	toArray(children: any): any[] {
		const out: any[] = [];
		if (children != null) mapIntoChildren(children, out, '', '', (child) => child);
		return out;
	},
	only<T>(children: T): T {
		if (!isElementDescriptor(children)) {
			throw new Error(formatServerError(2));
		}
		return children;
	},
};

// Server half of the client runtime's `createPortal`: mints the same
// PORTAL_TAG descriptor shape; `ssrChild` renders it as a bare site anchor
// (portal content mounts into its client-side container on hydration).
export function createPortal(body: unknown, target: unknown, props: any = undefined): unknown {
	const key = typeof props === 'string' || typeof props === 'number' ? String(props) : null;
	return { $$kind: PORTAL_TAG, body, target, key, props: key === null ? props : undefined };
}

// ---------------------------------------------------------------------------
// Escaping
// ---------------------------------------------------------------------------

// Guarded escapers: a cheap pre-scan decides whether the ORIGINAL string can
// be returned with zero allocation. The regexps are deliberately non-global —
// no lastIndex to reset per call, and a nested render cannot corrupt a shared
// scan position. escapeHtml splits the pre-scan by length: a regexp .test()
// has lower fixed cost on short strings, while three memchr-backed indexOf
// scans win on long ones (crossover measured at ~32 chars). When something
// does need escaping, native replacement passes are kept — measured faster
// than an exec-loop or replace-with-callback single pass on V8 for both
// sparse and dense escape densities.
const HTML_ESCAPE_RE = /[&<>]/;

// A primitive component return is user text. Only compiler-owned HTML may
// bypass escaping; carrying the proof with the value also preserves it through
// ordinary wrappers that call another component directly.
const SERVER_HTML = Symbol.for('octane.serverHtml');
class ServerHtml {
	readonly [SERVER_HTML]: string;
	constructor(html: string) {
		this[SERVER_HTML] = html;
	}
	toString(): string {
		return this[SERVER_HTML];
	}
}

// Async component results and memoized output can outlive their rendering pass.
// Restore raw provenance through the existing branded read, keeping ordinary
// ServerHtml values and their consumption path unchanged.
class RawServerHtml {
	constructor(html: string) {
		this.html = html;
	}
	private readonly html: string;
	get [SERVER_HTML](): string {
		VT_SSR_HAS_RAW_HTML = true;
		return this.html;
	}
	toString(): string {
		return this[SERVER_HTML];
	}
}

/** @internal Brand the final serialized output of a compiled server body. */
export function ssrHtml(html: string): string {
	if (typeof html !== 'string') return html;
	if (!VT_SSR_HAS_RAW_HTML) return new ServerHtml(html) as unknown as string;
	// An async continuation runs outside a synchronous pass. Its wrapper now
	// owns this provenance; do not leave it behind for an unrelated continuation.
	if (CURRENT_SCOPE === null) VT_SSR_HAS_RAW_HTML = false;
	return new RawServerHtml(html) as unknown as string;
}

const BINDING_HTML_ROOT = /* @__PURE__ */ Symbol.for('octane.binding.html');

/** @internal Preserve the existing component range while identifying an authored binding view. */
export function ssrBindingHtml(html: string, id: string): string {
	const output = new ServerHtml(html) as ServerHtml & { [BINDING_HTML_ROOT]: string };
	output[BINDING_HTML_ROOT] = bindingRootMarker(id);
	return output as unknown as string;
}

/** @internal Match the client definition-site boundary capability. */
export function bindPresentationView<T extends Function>(
	view: T,
	_id: string,
	ownsRange = true,
): T {
	return ownsRange ? markComponentFlags(view, COMPONENT_FLAG_BOUNDARY, view.name) : view;
}

function serverComponentOutput(
	out: unknown,
	scope: SSRScope,
	owner?: SignalRendererOwnerIdentity,
	// The value a component returned, rather than a children function's output.
	returned?: boolean,
): string {
	if (out == null) return '';
	if (typeof out === 'string') return escapeHtml(out);
	if (typeof out === 'object' && SERVER_HTML in out) return (out as ServerHtml)[SERVER_HTML];
	const normalize = returned ? ssrReturnedValue : ssrChild;
	// The client renders a component's returned value inside that component's
	// own render, so a read the value makes (a scoped JSX child) resolves in the
	// component's declaration owner. Normalize the server's value there too.
	return owner === undefined
		? normalize(out, scope)
		: (invokeServerSignalComponent(normalize, out, scope, owner) as string);
}

export function escapeHtml(v: unknown): string {
	const s = typeof v === 'string' ? v : String(v);
	const needsEscape =
		s.length < 32
			? HTML_ESCAPE_RE.test(s)
			: s.indexOf('&') !== -1 || s.indexOf('<') !== -1 || s.indexOf('>') !== -1;
	if (!needsEscape) return s;
	return s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

const ATTR_ESCAPE_RE = /[&"]/;
export function escapeAttr(v: unknown): string {
	const s = typeof v === 'string' ? v : String(v);
	if (!ATTR_ESCAPE_RE.test(s)) return s;
	return s.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
}

// ---------------------------------------------------------------------------
// Codegen helpers — the compiled server body interleaves static HTML chunks
// with these calls. All return a string fragment.
// ---------------------------------------------------------------------------

let DANGER_HTML_CHILD_PROBE = 0;

function probingDangerHtmlChild(value: unknown): boolean {
	if (DANGER_HTML_CHILD_PROBE === 0) return false;
	if (value !== null && value !== undefined) {
		throw new Error(formatServerError(5));
	}
	return true;
}

/** A dynamic text hole. null/false/undefined render as empty (React parity). */
export function ssrText(v: unknown): string {
	if (probingDangerHtmlChild(v)) return '';
	if (v == null || v === false) return '';
	return escapeHtml(v);
}

/** A dynamic text hole in HTML `<style>`: raw stylesheet data. */
export function ssrStyleText(v: unknown, namespace: AttributeNamespace): string {
	if (resolveAttributeNamespace(namespace) !== 'html') return ssrText(v);
	if (probingDangerHtmlChild(v)) return '';
	if (v == null || v === false) return '';
	return escapeHtmlStyleText(v);
}

/**
 * A dynamic text hole that shares its parent with sibling nodes. The client
 * reserves one `<!>` position for it and walks later siblings from there, so
 * an empty value must still occupy one server node: the HTML parser produces
 * no Text node for '', which would shift every later sibling onto the wrong
 * server node. The empty anchor comment stands in and hydration swaps it for
 * the hole's empty Text node. Non-empty values pay nothing.
 */
export function ssrTextSlot(text: string): string {
	return text === '' ? EMPTY_COMMENT : text;
}

/** @internal A compiled body retains a separate slot for each root text literal. */
export function ssrRootTextMarker(separate: boolean): string {
	if (!MARKERS || !ssrContentParsesComments()) return '';
	return separate ? TEXT_SEPARATOR : EMPTY_COMMENT;
}

/**
 * A dynamic text hole in FIRST-CHILD position of a newline-eating element
 * (`<pre>`/`<textarea>`/`<listing>`): the HTML parser discards a newline that
 * immediately follows the opening tag, so a value starting with '\n' gets an
 * EXTRA leading newline (React's protection) — the parser eats the sacrificial
 * one and the real content round-trips intact.
 */
export function ssrTextPre(v: unknown): string {
	const s = ssrText(v);
	return s.charCodeAt(0) === 10 ? '\n' + s : s;
}

// Preserve omitted children as omitted: wrappers can merge these props over a
// separate children source. Scoped children must remain lazy. createElement
// already mirrors positional children into props, so only legacy descriptors
// with a distinct non-null children field need a repaired props object.
/** The props a component descriptor renders its component with, its children among them. */
function descriptorProps(d: ElementDescriptor): any {
	// A scoped descriptor's children getter resolves deferred children; reading
	// it here would run them in the parent's scope, before the component enters.
	if (SCOPED_ELEMENT_PROPS.has(d.props)) return d.props;
	const children = d.children;
	return children == null || children === d.props?.children ? d.props : { ...d.props, children };
}

// `keyScoped` says the caller's `child-key` membrane already encodes `d.key`.
function enterComponentDescriptor(
	d: ElementDescriptor,
	scope: SSRScope,
	keyScoped: 'key' | undefined,
	inherit: 2 | undefined,
): ComponentCall | string {
	return ssrEnterComponent(
		scope,
		d.type as ServerComponent,
		descriptorProps(d),
		d.__octaneInvocationSite,
		inherit,
		d.key ?? undefined,
		keyScoped,
	);
}

/**
 * A RENDERABLE expression hole — the value of a `{expr}` that is NOT marked as
 * definite text (`{expr as string}`). Mirrors Ripple: a `{children}` / component
 * function or element descriptor RENDERS (wrapped in a hydration block range, so
 * the client adopts it), while a primitive coerces to text. The compiler routes
 * `{x as string}` / literals / `+`-concats to `ssrText`, everything else here.
 */
export function ssrChild(
	v: unknown,
	scope: SSRScope,
	// A component's returned value. Inside the range that bounds the component's
	// output (RETURN_IN_RANGE) the client's return slot borrows that range, so
	// the value gets no range of its own, and a returned component renders
	// inside it as the slot's own Block does.
	returned?: boolean,
): string {
	const mapped = MAPPED_VALUE;
	if (mapped !== null) MAPPED_VALUE = null;
	if (isSignalHandle(v)) {
		v = readSignalBinding(v);
	}
	if (probingDangerHtmlChild(v)) return '';
	return ssrChildValue(v, scope, true, false, returned === true, mapped !== null && mapped === v);
}

function ssrReturnedValue(v: unknown, scope: SSRScope): string {
	return ssrChild(v, scope, true);
}

/** @internal Give an authored child slot an identity without adding a second hydration range. */
export function ssrBindingChild(value: unknown, scope: SSRScope, marker: string): string {
	const html = ssrChild(value, scope);
	if (!MARKERS) return html;
	// Ordinary renderables already own exactly one child-slot range. The private
	// compiled-HTML carrier is the sole unframed exception.
	const openingEnd = html.indexOf('-->');
	const framed =
		html.startsWith(BLOCK_OPEN) ||
		(html.startsWith('<!--') && openingEnd !== -1 && isRangeOpen(html.slice(4, openingEnd)));
	const content =
		framed && html.endsWith(BLOCK_CLOSE) ? html.slice(openingEnd + 3, -BLOCK_CLOSE.length) : html;
	return ssrBindingBlock(content, marker);
}

function ssrChildValue(
	v: unknown,
	scope: SSRScope,
	includeKeyedSingle: boolean,
	// No defaults: a default copies every parameter into this recursive frame.
	selfMarkItem?: boolean,
	// A component's returned value (see ssrChild).
	returned?: boolean,
	mapped?: boolean,
): string {
	if (v !== null && typeof v === 'object' && SERVER_HTML in v) {
		return (v as ServerHtml)[SERVER_HTML];
	}
	const inRange = returned && RETURN_IN_RANGE;
	// Every renderable hole serializes to ONE `<!--[-->…<!--]-->` range so the
	// client's childSlot adopts a uniform marker pair on hydration regardless of
	// whether the value is a component, an element, a primitive, or empty — and
	// an empty hole still occupies one logical node, keeping sibling cursor
	// alignment intact. `ssrComponent` already wraps its output in block markers.
	if (v == null || v === false || v === true) return inRange ? '' : ssrBlock('');
	// React 19 Usables are valid renderable nodes, not only valid arguments to
	// an explicit use() call. Unwrap recursively so a promise may resolve to a
	// Context (and a Context value may itself be another Usable) before the
	// ordinary child classifier serializes the final value. Pending thenables
	// still route through the nearest streaming/buffered Suspense boundary.
	if (
		(typeof v === 'object' || typeof v === 'function') &&
		((v as any).$$kind === CONTEXT_TAG || typeof (v as any).then === 'function')
	) {
		return ssrChildValue(
			use(v as Context<unknown> | PromiseLike<unknown>),
			scope,
			includeKeyedSingle,
			false,
			returned,
		);
	}
	const iterable = iterableChildArray(v);
	if (iterable !== null) v = iterable;
	// Arrays, iterables, Fragment descriptors, and keyed single descriptors use the client's
	// de-opt keyed-list shape: one outer child-slot range plus one range per
	// flattened leaf. Item rendering disables keyed-single preparation so the
	// descriptor cannot recursively wrap itself. A mapped component item is a
	// compiled row: its range holds the component's own.
	const preparedList = prepareSsrDeoptList(v, includeKeyedSingle);
	if (preparedList !== null) {
		return withAsyncListScope('child', () => {
			let out = '';
			for (let i = 0; i < preparedList.items.length; i++) {
				const item = preparedList.items[i];
				const key = preparedList.keys[i];
				const row = mapped && isElementDescriptor(item) && typeof item.type === 'function';
				out += withSsrDeoptItem(key, i, () => {
					const html = ssrChildValue(item, scope, false, true);
					return row ? ssrBlock(html) : html;
				});
			}
			return inRange ? out : ssrBlock(out);
		});
	}
	// A component-body / children render function, or `<Comp/>` used as a value.
	if (typeof v === 'function')
		// Bare body/children functions can be recreated every parent pass. The
		// client treats this as one child-slot body, not component-type identity.
		return ssrComponent(
			scope,
			v as ServerComponent,
			{},
			returned ? 2 : undefined,
			undefined,
			true,
			templateInvocationSite(v),
		);
	if (typeof v === 'object') {
		if ((v as any).$$kind === ELEMENT_TAG) {
			return ssrElementChild(v as ElementDescriptor, scope, inRange, selfMarkItem, returned);
		}
		// A portal as a value: its body renders into a foreign target client-side —
		// server-side the site leaves the anchor placeholder (see ssrPortal).
		if ((v as any).$$kind === PORTAL_TAG) return inRange ? ssrPortal() : ssrBlock(ssrPortal());
		// A plain object is never a renderable child — serializing `String(v)` puts
		// '[object Object]' in the markup. Throw like React so the bug is loud.
		throw invalidChildError(v as object);
	}
	return inRange ? escapeHtml(v) : ssrBlock(escapeHtml(v));
}

// An element descriptor child under its `child-key` and `child-type` identity
// membranes. A recursive createElement component renders its child inside this
// frame, so the membranes are installed here rather than through callbacks.
// HOST descriptor (`createElement('span', …)`, from value-position JSX) →
// serialize the element directly; its content REPLACES the childSlot range
// the client adopts (de-opt host children are rebuilt, not adopted in place,
// so only the outer marker pair must line up). COMPONENT descriptor →
// ssrComponent, passing `children` through (don't drop them).
function ssrElementChild(
	d: ElementDescriptor,
	scope: SSRScope,
	inRange: boolean | undefined,
	selfMarkItem: boolean | undefined,
	returned: boolean | undefined,
): string {
	const previous = ASYNC_SCOPE;
	try {
		if (d.key != null) ASYNC_SCOPE = previous + '|@child-key:' + asyncIdentityKey(d.key, true);
		ASYNC_SCOPE = ASYNC_SCOPE + '|@child-type:' + asyncIdentityKey(d.type, false);
		if (typeof d.type === 'string') {
			// Keep the established argument evaluation order and read each
			// public descriptor field exactly once. Only the ACTUAL children
			// handed to the serializer can prove a self-delimiting host.
			const type = d.type;
			const props = d.props;
			const children = d.children;
			const html = ssrHostElement(type, props, children, scope);
			return inRange || (selfMarkItem && selfDelimits(type, SSR_HOST_CHILD_BLOCKS))
				? html
				: ssrBlock(html);
		}
		return ssrRenderComponent(enterComponentDescriptor(d, scope, 'key', returned ? 2 : undefined));
	} finally {
		ASYNC_SCOPE = previous;
	}
}

// An ONLY-CHILD `{expr}` value hole (the host's sole content). A primitive
// serializes MARKERLESS — the host's bare text, which the client's `childTextHole`
// adopts as a plain Text node (no `<!--[-->…<!--]-->`, matching its markerless
// mount). An object/array/component still needs the block range (childSlot adopts
// it); empty renders nothing (the host is sole-child, so there's no sibling cursor
// to keep aligned).
export function ssrChildText(v: unknown, scope: SSRScope): string {
	// A signal's primitive value is the host's text too.
	if (isSignalHandle(v)) v = readSignalBinding(v);
	if (probingDangerHtmlChild(v)) return '';
	if (v == null || v === false || v === true) return '';
	if (typeof v === 'object' || typeof v === 'function') return ssrChild(v, scope);
	return escapeHtml(v);
}

/** An only-child primitive in HTML `<style>`: raw stylesheet text, not HTML-escaped text. */
export function ssrStyleChildText(
	v: unknown,
	scope: SSRScope,
	namespace: AttributeNamespace,
): string {
	if (resolveAttributeNamespace(namespace) !== 'html') return ssrChildText(v, scope);
	if (isSignalHandle(v)) v = readSignalBinding(v);
	if (probingDangerHtmlChild(v)) return '';
	if (v == null || v === false || v === true) return '';
	if (typeof v === 'object' || typeof v === 'function') return ssrChild(v, scope);
	return escapeHtmlStyleText(v);
}

/** @internal First-child renderable hole in a newline-eating HTML element. */
export function ssrChildTextPre(v: unknown, scope: SSRScope): string {
	const content = ssrChildText(v, scope);
	return content.charCodeAt(0) === 10 ? '\n' + content : content;
}

function rejectTextareaChild(child: unknown): never {
	throw new Error(formatServerError(336, describeTextareaChild(child, isElementDescriptor)));
}

/**
 * @internal A <textarea>'s authored children as its one markerless text, the
 * server twin of the client's `textareaText`. Textarea content is RCDATA, so a
 * `<!-- -->` separator or `<!--[-->` frame would parse as part of its default
 * value. `textHoles` marks the `{x as string}` parts with a 't'; a part that is
 * itself a signal handle is read, as the client binds it. A leading newline is
 * doubled because the parser discards one directly after the opening tag.
 */
export function ssrTextareaText(parts: unknown[], textHoles?: string): string {
	// Raw HTML probes only whether a child is present (ssrInnerHtml).
	let probing = false;
	for (const part of parts) if (probingDangerHtmlChild(part)) probing = true;
	if (probing) return '';
	let text = '';
	for (let i = 0; i < parts.length; i++) {
		let part = parts[i];
		if (isSignalHandle(part)) part = readSignalBinding(part);
		text +=
			textHoles !== undefined && textHoles.charCodeAt(i) === 116 // 't'
				? part == null || part === false
					? ''
					: String(part)
				: textareaChildText(part, rejectTextareaChild);
	}
	const escaped = escapeHtml(text);
	return escaped.charCodeAt(0) === 10 ? '\n' + escaped : escaped;
}

/** @internal First renderable child when static output has no shielding markers. */
export function ssrChildPre(v: unknown, scope: SSRScope): string {
	const content = ssrChild(v, scope);
	return content.charCodeAt(0) === 10 ? '\n' + content : content;
}

// Serialize a HOST element descriptor (`createElement('span', props, ...children)`)
// to `<tag …attrs…>…children…</tag>`, void-element aware. Mirrors the static
// emission of the compiler's `ssrEmitElement`: `className`→`class`, `style` objects
// flattened, spread-unsafe / event / ref / key / children props skipped, and
// children recursed via ssrChild (array → blocks, element/component → render,
// primitive → escaped text). `dangerouslySetInnerHTML={{__html}}`, if present, is
// raw (unescaped) content. `rawInner`, when given, is PRE-RENDERED content HTML
// (a template call site's `__schildren$N` output — see ssrComponent's string
// branch) emitted verbatim in place of the `children` recursion.
function ssrHostElement(
	tag: string,
	props: any,
	children: any,
	scope: SSRScope,
	rawInner?: string,
): string {
	// A descriptor tag is concatenated into the response verbatim — validate it
	// like React does (Invalid tag → throw) so a hostile/buggy dynamic tag (e.g.
	// 'div><img onerror=…>') can never become live markup. The client is guarded
	// by the platform itself: document.createElement throws for these names.
	if (!VALID_TAG_NAME.test(tag)) {
		throw new Error(formatServerError(30, tag));
	}
	// Public string descriptors follow HTML's ASCII case-insensitive tag
	// semantics even when the authored spelling is uppercase. Preserve that
	// spelling in the serialized tag, but normalize every behavior/safety check.
	const semanticTag = tag.toLowerCase();
	const parentElement = CURRENT_SSR_ELEMENT;
	const { namespace, childrenNamespace } = ssrElementNamespaces(semanticTag, parentElement);
	CURRENT_SSR_ELEMENT = {
		tag: semanticTag,
		parent: parentElement,
		namespace,
		childrenNamespace,
		location: undefined,
	};
	let childBlocks = false;
	try {
		const iterable = iterableChildArray(children);
		const iterableChildren = iterable !== null;
		if (iterable !== null) children = iterable;
		let attrs = '';
		let innerHTMLValue: unknown = undefined;
		let hasInnerHTMLProp = false;
		// Controlled form props (mirrors the compiled ssrEmitElement routing):
		// input maps the value/defaultValue and checked/defaultChecked cascades
		// onto the native attributes; textarea routes value/defaultValue into the
		// CONTENT position; select feeds them to the option-projection scope.
		const isCtlTag =
			semanticTag === 'input' || semanticTag === 'textarea' || semanticTag === 'select';
		if (props != null) {
			if (process.env.NODE_ENV !== 'production') {
				devValidateSsrAriaProps(props, semanticTag, namespace);
				devValidateSsrHostProps(props, semanticTag, namespace);
				devValidateSsrFormProps(semanticTag, props, children);
			}
			if (isCtlTag && SHELL_WITNESS !== null && process.env.NODE_ENV !== 'production') {
				witnessShellControls(semanticTag, (name) => props[name]);
			}
			for (const k in props) {
				const val = props[k];
				// `dangerouslySetInnerHTML` is element CONTENT, not an attribute — capture
				// it here (last write wins) and route everything else through the shared
				// filter/serializer.
				if (k === 'dangerouslySetInnerHTML') {
					hasInnerHTMLProp = true;
					innerHTMLValue = val;
					continue;
				}
				if (
					isCtlTag &&
					(k === 'value' ||
						k === 'defaultValue' ||
						(semanticTag === 'input' && (k === 'checked' || k === 'defaultChecked')))
				) {
					continue; // serialized from the cascade below / the content position
				}
				attrs += ssrAttrEntry(k, val, semanticTag, namespace);
			}
			if (semanticTag === 'input') {
				attrs += ssrValueAttr(props.value != null ? props.value : props.defaultValue);
				attrs += ssrCheckedAttr(props.checked != null ? props.checked : props.defaultChecked);
			}
		}
		const hasChildren =
			rawInner !== undefined
				? rawInner !== ''
				: children != null && children !== false && children !== true && children !== '';
		if (
			hasInnerHTMLProp &&
			innerHTMLValue != null &&
			(typeof innerHTMLValue !== 'object' || !('__html' in innerHTMLValue))
		) {
			throw new Error(formatServerError(6));
		}
		const hasDangerHTML = hasInnerHTMLProp && innerHTMLValue != null;
		if (hasDangerHTML && (children != null || (rawInner !== undefined && rawInner !== ''))) {
			throw new Error(formatServerError(5));
		}
		// Controlled <textarea>: the prop IS the content — React's contract
		// (children + defaultValue throws; children + value warns dev-side, the
		// value wins; the compiled path rejects both at compile time).
		if (
			semanticTag === 'textarea' &&
			props != null &&
			(props.value != null || props.defaultValue != null)
		) {
			if (hasChildren && props.value == null) {
				throw new Error(formatServerError(31));
			}
			const inner = ssrTextareaValue(props.value != null ? props.value : props.defaultValue);
			return '<' + tag + attrs + '>' + inner + '</' + tag + '>';
		}
		if (VOID_ELEMENTS.has(semanticTag) && hasDangerHTML) {
			throw new Error(formatServerError(7, semanticTag));
		}
		if (VOID_ELEMENTS.has(semanticTag) && !hasChildren) {
			return '<' + tag + attrs + '/>';
		}
		let inner = '';
		if (hasDangerHTML) {
			VT_SSR_HAS_RAW_HTML = true;
			const html = (innerHTMLValue as { __html?: unknown }).__html;
			const raw = html == null ? '' : String(html);
			// HTML tag names are ASCII case-insensitive on the public descriptor path
			// (`createElement('SCRIPT', …)` creates a real script in the browser too).
			inner =
				semanticTag === 'script'
					? escapeInlineScriptContent(raw)
					: semanticTag === 'style'
						? escapeEntireInlineStyleContent(raw)
						: raw;
		} else if (rawInner !== undefined) {
			inner = rawInner;
		} else if (hasChildren && semanticTag === 'textarea' && namespace === 'html') {
			// Text on both sides, like a compiled textarea (the client folds these in
			// deoptHostChildren); the newline guard below protects a leading '\n'.
			inner = escapeHtml(textareaChildText(children, rejectTextareaChild));
		} else if (hasChildren) {
			// Script-data does not decode HTML entities. A compiler-generated host
			// descriptor therefore needs the same whole-body serializer as the direct
			// template path. Join primitive arrays before escaping so a breakout token
			// split across adjacent children cannot evade the boundary guard.
			const rawText =
				semanticTag === 'script' || semanticTag === 'style' ? scriptDescriptorText(children) : null;
			if (rawText !== null) {
				inner =
					semanticTag === 'script'
						? escapeInlineScriptContent(rawText)
						: namespace === 'html'
							? escapeEntireInlineStyleContent(rawText)
							: escapeHtml(rawText);
			} else {
				// A de-opt host whose children contain COMPONENTS renders those children on the
				// client through `hostElementBody` → `childSlot` (a Block path that ADOPTS markers
				// on hydration), so they must carry the full childSlot/block marker structure —
				// emit them via `ssrChild` (the server analogue of childSlot). Pure host/text
				// children are rebuilt by the client de-opt reconciler, so they stay as plain
				// marker-less markup via `ssrDescriptorContent`.
				childBlocks = iterableChildren || serverDescNeedsBlocks(children);
				const build = () =>
					ssrInNamespace(childrenNamespace, () =>
						childBlocks
							? ssrDeoptBlockChildren(children, scope)
							: ssrDescriptorContent(children, scope),
					);
				// A controlled <select> projects `selected` onto the options serialized
				// inside its children (compiled options included — the scope is global).
				inner =
					semanticTag === 'select' &&
					props != null &&
					(props.value != null || props.defaultValue != null)
						? ssrSelectScope(props.value, props.defaultValue, !!props.multiple, build)
						: build();
			}
		}
		// <option> assembles via ssrOption so an active select scope can mark it
		// ` selected` (its value prop already serialized as a plain attribute).
		if (semanticTag === 'option') {
			return ssrOption(
				props != null && props.value != null ? props.value : undefined,
				attrs,
				inner,
			);
		}
		if (
			(semanticTag === 'pre' || semanticTag === 'textarea' || semanticTag === 'listing') &&
			inner.charCodeAt(0) === 10
		) {
			inner = '\n' + inner;
		}
		return '<' + tag + attrs + '>' + inner + '</' + tag + '>';
	} finally {
		CURRENT_SSR_ELEMENT = parentElement;
		// After the children's own hosts wrote theirs.
		SSR_HOST_CHILD_BLOCKS = childBlocks;
	}
}

// Serialize a de-opt host's component-bearing children the way the client's
// `hostElementBody` → `childSlot` adopts them. A SINGLE child is one childSlot block
// (`ssrChild`). An ARRAY routes through the de-opt keyed list (`childSlot` → `forSlot`
// → `deoptItemBody`): an OUTER childSlot block contains one range per flattened leaf.
// Pure host/text leaves receive an explicit item range. A component-bearing leaf's
// own childSlot range is coextensive with — and borrowed as — its list item range;
// adding another wrapper would leave stale server content beside the hydrated item.
function ssrDeoptBlockChildren(children: unknown, scope: SSRScope): string {
	const iterable = iterableChildArray(children);
	if (iterable !== null) children = iterable;
	const preparedList = prepareSsrDeoptList(children, true);
	if (preparedList !== null) {
		return withAsyncListScope('host-child', () => {
			let out = '';
			for (let i = 0; i < preparedList.items.length; i++) {
				const item = preparedList.items[i];
				const key = preparedList.keys[i];
				out += withSsrDeoptItem(key, i, () => {
					// A pure host is its own keyed-item boundary. Text and empty values
					// still need an explicit movable range because they do not provide
					// one stable Element root.
					// A component-bearing value already contributes the coextensive range
					// borrowed by its nested childSlot; wrapping it again would make hydration
					// mount a duplicate beside the server content.
					return serverDescNeedsBlocks(item)
						? ssrChildValue(item, scope, false)
						: ssrDeoptItemContent(item, scope);
				});
			}
			return ssrBlock(out);
		});
	}
	return ssrChild(children, scope);
}

// Server mirror of the client's `descNeedsBlocks`: true when a descriptor subtree
// contains a COMPONENT anywhere (so its de-opt host parent must serialize children
// through the block-bearing `ssrChild` path rather than plain markup).
function serverDescNeedsBlocks(v: unknown): boolean {
	// Compiled children are render functions. Like the client, borrow their
	// component range instead of adding a second keyed-item wrapper around it.
	if (typeof v === 'function') return true;
	if (v == null || typeof v !== 'object') return false;
	if ((v as any).$$kind === CONTEXT_TAG || typeof (v as any).then === 'function') return true;
	// Arrays are the ordinary descriptor-children container. Inspect their
	// descendants before the generic iterable check below; treating every array
	// as an opaque iterable forces pure host/text trees onto the block path and
	// injects hydration markers inside otherwise plain <strong>/<tspan> content.
	if (Array.isArray(v)) {
		for (let i = 0; i < v.length; i++) if (serverDescNeedsBlocks(v[i])) return true;
		return false;
	}
	// Iterables route through the same keyed-list path as arrays. Avoid consuming
	// a one-shot iterator merely to inspect it; the serializer materializes it
	// exactly once when the host content is rendered.
	if (!isElementDescriptor(v) && childrenIterator(v) !== null) return true;
	const d = v as ElementDescriptor;
	if (d.$$kind === ELEMENT_TAG) {
		// Fragment and Activity descriptors own reconcilable boundaries even when
		// all of their descendants are pure hosts/text.
		if (d.type === Fragment || d.type === Activity) return true;
		return typeof d.type === 'function' || serverDescNeedsBlocks(d.children);
	}
	// A portal renders through its own block on the client (descNeedsBlocks).
	return d.$$kind === PORTAL_TAG;
}

// Return one complete script-data string when a host descriptor contains only
// primitive text children. `null` means the descriptor needs the ordinary
// renderable-child path. This mirrors ssrDescriptorContent's primitive coercion
// and empty handling without serializing HTML entities into script data.
function scriptDescriptorText(v: unknown): string | null {
	if (v == null || v === false || v === true || v === '') return '';
	if (Array.isArray(v)) {
		let out = '';
		for (let i = 0; i < v.length; i++) {
			const part = scriptDescriptorText(v[i]);
			if (part === null) return null;
			out += part;
		}
		return out;
	}
	if (typeof v === 'object' || typeof v === 'function') return null;
	return String(v);
}

// Whether the children of the host ssrHostElement serialized last needed a
// component's range (serverDescNeedsBlocks), which selfDelimits reads for the
// item that host is, from the children value the serializer already read.
let SSR_HOST_CHILD_BLOCKS = false;

// Serialize one de-opt keyed item after its established serverDescNeedsBlocks
// routing, which found no component in it. Capture descriptor fields in
// exactly ssrDescriptorContent's ordinary evaluation order. A host is then
// exactly one element, which delimits the item (selfDelimits).
function ssrDeoptItemContent(value: unknown, scope: SSRScope): string {
	if (value !== null && typeof value === 'object' && (value as any).$$kind === ELEMENT_TAG) {
		const descriptor = value as ElementDescriptor;
		if (typeof descriptor.type === 'string') {
			const type = descriptor.type;
			const props = descriptor.props;
			const children = descriptor.children;
			return ssrHostElement(type, props, children, scope);
		}
	}
	return ssrBlock(ssrDescriptorContent(value, scope));
}

// Serialize the CONTENT inside a host descriptor (a `createElement(...)` child
// subtree) as PLAIN markup — NO childSlot block markers. Mirrors the client's
// de-opt reconciler (`reconcileDeoptChildren`), which builds the descriptor's
// children as raw DOM nodes inside the element and adopts the server's nodes
// positionally on hydration, so the inside carries no block markers. Arrays
// flatten, nested host descriptors recurse, components still render through
// `ssrComponent` (block-wrapped — a component IS a hydration boundary even inside
// de-opt markup), primitives coerce to escaped text.
//
// The client builds one Text node per primitive child, but the HTML parser merges
// adjacent server texts into one. Adjacent texts therefore get the compiled
// template path's `<!-- -->` separator (React's convention), which the client
// reconciler drops as it adopts them. Adjacency looks through nested arrays and
// empty values, so it is tracked in SSR_DESCRIPTOR_TEXT_TAIL rather than read
// back from the output, whose concatenation V8 would have to flatten per child.
function ssrDescriptorContent(v: unknown, scope: SSRScope): string {
	SSR_DESCRIPTOR_TEXT_TAIL = false;
	return ssrDescriptorPart(v, scope);
}

// Whether the de-opt content serialized so far ends with a text node. Each
// ssrDescriptorContent call starts clear, markup clears it, and empty values
// leave it unchanged.
let SSR_DESCRIPTOR_TEXT_TAIL = false;

function ssrDescriptorPart(v: unknown, scope: SSRScope): string {
	if (v == null || v === false || v === true || v === '') return '';
	if (typeof v === 'object' && SERVER_HTML in v) {
		SSR_DESCRIPTOR_TEXT_TAIL = false;
		return (v as ServerHtml)[SERVER_HTML];
	}
	if (Array.isArray(v)) {
		let out = '';
		for (let i = 0; i < v.length; i++) out += ssrDescriptorPart(v[i], scope);
		return out;
	}
	if (typeof v === 'object' && (v as any).$$kind === ELEMENT_TAG) {
		const d = v as ElementDescriptor;
		const html =
			typeof d.type === 'string'
				? ssrHostElement(d.type, d.props, d.children, scope)
				: ssrRenderComponent(enterComponentDescriptor(d, scope, undefined, undefined));
		SSR_DESCRIPTOR_TEXT_TAIL = false;
		return html;
	}
	if (typeof v === 'function') {
		// A host descriptor can receive a compiler-generated children block through
		// an uncompiled wrapper. Its transient function identity must not become part
		// of the streamed async boundary key used for a later retry.
		const html = ssrComponent(
			scope,
			v as ServerComponent,
			{},
			undefined,
			undefined,
			isChildrenBlock(v),
			templateInvocationSite(v),
		);
		SSR_DESCRIPTOR_TEXT_TAIL = false;
		return html;
	}
	if (typeof v === 'object') throw invalidChildError(v as object);
	const text = escapeHtml(v);
	if (!SSR_DESCRIPTOR_TEXT_TAIL) {
		SSR_DESCRIPTOR_TEXT_TAIL = true;
		return text;
	}
	return ssrContentParsesComments() ? TEXT_SEPARATOR + text : text;
}

// A comment in a RAW_TEXT_CONTENT host is literal text, and the parser keeps
// the whole content as one text node anyway.

// Whether the host whose content is being serialized tokenizes comments.
function ssrContentParsesComments(): boolean {
	const host = CURRENT_SSR_ELEMENT;
	return host === null || host.namespace !== 'html' || !RAW_TEXT_CONTENT.has(host.tag);
}

/**
 * Wrap a control-flow branch / for-item's HTML in hydration block markers
 * (`<!--[-->` … `<!--]-->`), so a future client hydrate cursor can find the
 * block boundaries and adopt the chosen branch. Mirrors Ripple's marker
 * protocol (shared constants in ./constants).
 */
export function ssrBlock(content: string): string {
	return MARKERS ? BLOCK_OPEN + content + BLOCK_CLOSE : String(content);
}

/** @internal Opt-in identity payload on an otherwise ordinary hydration range. */
export function ssrBindingBlock(content: string, marker: string): string {
	return MARKERS ? '<!--' + marker + '-->' + content + BLOCK_CLOSE : String(content);
}

/** @internal Authenticate keyed item identity before emitting any item HTML. */
export function ssrBindingKey(key: unknown, seen: Set<string>): string {
	const encoded = encodeBindingKey(key as BindingKey);
	if (seen.has(encoded)) throw new TypeError(formatServerError(73));
	seen.add(encoded);
	return encoded;
}

/** @internal One evaluation supplies both presentation classes and their adoption receipt. */
export function ssrBindingClass(receipt: string, values: [unknown, unknown[]]): string {
	const snapshot = [normalizeClass(values[0]), values[1].map(normalizeClass)] as const;
	const classes = [snapshot[0], ...snapshot[1]].filter(Boolean).join(' ');
	return (
		' class="' +
		escapeAttr(classes) +
		'" ' +
		receipt +
		'="' +
		escapeAttr(JSON.stringify(snapshot)) +
		'"'
	);
}

/**
 * Preserve a Fragment ref's authored evaluation order without attaching its
 * value. Hydratable output needs the exact comments its client template adopts;
 * static markup omits them along with every other hydration-only marker.
 */
export function ssrFragmentMarker(open: boolean, _ref?: unknown): string {
	return MARKERS ? (open ? '<!--frag-->' : '<!--/frag-->') : '';
}

/**
 * Server half of `<Activity mode="visible"|"hidden">`.
 *
 * Visible content renders inside one hydratable range. Hidden content is not
 * evaluated and serializes as an empty range (or an empty string for static
 * markup), matching React's server behavior while leaving the client a stable
 * range to adopt and populate offscreen during hydration.
 */
export function ssrActivity(mode: string, render: () => string): string {
	return ssrBlock(mode === 'hidden' ? '' : render());
}

/** Cold twin of the client's generic Activity body and its ordinary child slot. */
function renderActivityDescriptor(
	props: { mode?: 'visible' | 'hidden'; children?: unknown },
	scope: SSRScope,
): string {
	// Keep the accessor inside the visibility branch: scoped JSX children may
	// start data work or throw, and hidden server Activities must evaluate neither.
	return ssrHtml(ssrActivity(props.mode ?? 'visible', () => ssrChild(props.children, scope)));
}

/**
 * Wrap an @for in its single outer pair and encode which arm the server chose.
 * Markerless direct-host items make populated content indistinguishable from a
 * single-root @empty arm otherwise; one bit on the existing open comment lets
 * hydration recover server/client list-shape mismatches without extra nodes.
 */
export function ssrForBlock(content: string, hasItems: boolean): string {
	return MARKERS
		? (hasItems ? FOR_BLOCK_OPEN_ITEMS : FOR_BLOCK_OPEN_EMPTY) + content + BLOCK_CLOSE
		: String(content);
}

// URI encoders reject lone UTF-16 surrogates, while UTF-8 encoders generally
// replace them with U+FFFD (which would conflate distinct JavaScript strings).
// Encode each code unit at a fixed width instead: this is total for every JS
// string and injective over its exact UTF-16 representation.
//
// `toString(16).padStart(4, '0')` allocates two throwaway strings per CODE UNIT,
// which dominated identity-scoped descriptor rendering. Identity keys are
// overwhelmingly ASCII (site keys, prop names, route segments), so those units
// come from a prebuilt table and only the rare non-ASCII unit pays the slow
// path. The emitted bytes are unchanged.
//
// The table is built once at module load by a pure-annotated call rather than a
// top-level loop. A loop is a side effect no bundler can drop, so every server
// bundle kept it even when nothing encodes an identity.
const ASCII_ASYNC_IDENTITY_UNITS: readonly string[] = /* @__PURE__ */ Array.from(
	{ length: 128 },
	(_, code) => code.toString(16).padStart(4, '0'),
);
/**
 * @internal Exported for direct testing: a conflating or wrong-width encoding is
 * invisible through `prerender`, because occurrence tracking assigns list items
 * distinct scopes independently of the key bytes. Not re-exported from
 * `octane/server`.
 */
export function encodeAsyncIdentityString(value: string): string {
	let encoded = '';
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		encoded += code < 128 ? ASCII_ASYNC_IDENTITY_UNITS[code] : code.toString(16).padStart(4, '0');
	}
	return encoded;
}

function asyncIdentityKey(value: unknown, objectIs: boolean, positionFallback?: string): string {
	switch (typeof value) {
		case 'string': {
			if (value.length > 64 && RESOLVED !== null) {
				const ids = RESOLVED.asyncIdentities;
				let id = ids.get(value);
				if (id === undefined) {
					id = 't' + (RESOLVED.nextAsyncIdentity++).toString(36);
					ids.set(value, id);
				}
				return id;
			}
			return 's' + encodeAsyncIdentityString(value);
		}
		case 'number':
			return value === 0 && objectIs && 1 / value === -Infinity ? 'n-0' : 'n' + value;
		case 'bigint':
			return 'i' + String(value);
		case 'boolean':
			return value ? 'b1' : 'b0';
		case 'undefined':
			return 'u';
		case 'symbol':
		case 'function':
		case 'object': {
			if (value === null) return 'l';
			const ids = RESOLVED?.asyncIdentities;
			if (ids === undefined) return 'o' + encodeAsyncIdentityString(String(value));
			let id = ids.get(value);
			if (id === undefined) {
				id =
					positionFallback === undefined
						? undefined
						: RESOLVED!.asyncPositionIdentities.get(positionFallback);
				if (id === undefined) id = 'o' + (RESOLVED!.nextAsyncIdentity++).toString(36);
				ids.set(value, id);
			}
			if (positionFallback !== undefined)
				RESOLVED!.asyncPositionIdentities.set(positionFallback, id);
			return id;
		}
	}
}

function withAsyncIdentity<T>(
	siteKey: string,
	identity: unknown,
	fn: () => T,
	objectIs: boolean = false,
	positionFallback?: string,
): T {
	const prev = ASYNC_SCOPE;
	const position = prev + '|@' + siteKey;
	ASYNC_SCOPE = position + ':' + asyncIdentityKey(identity, objectIs, positionFallback);
	try {
		return fn();
	} finally {
		ASYNC_SCOPE = prev;
	}
}

function withAsyncListScope<T>(kind: string, fn: () => T): T {
	const frame = FRAME;
	const occurrence = frame === null ? 0 : nextFrameOccurrence(frame, '@list:' + kind);
	return withAsyncIdentity('list:' + kind, occurrence, fn);
}

// Serialize one de-opt list leaf. The client mounts every leaf in its own keyed
// list Block, and structural signal identity counts that Block like an @for row,
// so a component below the leaf must chain the same item token here. The
// withAsyncIdentity('item', key) membrane is inlined to share one try/finally.
function withSsrDeoptItem(key: unknown, index: number, fn: () => string): string {
	const previousScope = ASYNC_SCOPE;
	const previousSignalKeys = SIGNAL_LIST_KEYS;
	ASYNC_SCOPE = previousScope + '|@item:' + asyncIdentityKey(key, false);
	if (SERVER_SIGNAL_BINDINGS_POTENTIAL) {
		SIGNAL_LIST_KEYS = {
			parent: previousSignalKeys,
			key,
			mapped: false,
			signalSite: undefined,
			position: index,
			values: null,
		};
	}
	try {
		return fn();
	} finally {
		ASYNC_SCOPE = previousScope;
		SIGNAL_LIST_KEYS = previousSignalKeys;
	}
}

/**
 * Compiler-emitted identity membrane for one @if/@switch/@for instance. A
 * recursive component renders its child inside this frame, so the membrane is
 * entered in a completed call rather than through withAsyncIdentity's frame.
 * It restores in a catch and after the try rather than in a finally, which
 * takes more interpreter registers; ssrArm, ssrForItem and ssrRenderComponent,
 * the other frames each nesting level keeps, do the same.
 */
export function ssrControl<T>(siteKey: string, fn: () => T): T {
	const previous = ASYNC_SCOPE;
	const previousSignalControl = SIGNAL_CONTROL_SITE;
	let result: T;
	try {
		enterAsyncControl(siteKey);
		result = fn();
	} catch (error) {
		ASYNC_SCOPE = previous;
		SIGNAL_CONTROL_SITE = previousSignalControl;
		throw error;
	}
	ASYNC_SCOPE = previous;
	SIGNAL_CONTROL_SITE = previousSignalControl;
	return result;
}

function enterAsyncControl(siteKey: string): void {
	const frame = FRAME;
	const occurrence = frame === null ? 0 : nextFrameOccurrence(frame, '@control:' + siteKey);
	SIGNAL_CONTROL_SITE = siteKey;
	ASYNC_SCOPE = ASYNC_SCOPE + '|@control:' + siteKey + ':' + asyncIdentityKey(occurrence, false);
}

function enterAsyncArm(armKey: unknown, mapped = false, signalSite?: string): void {
	const previous = ASYNC_SCOPE;
	const frame = FRAME;
	// The counter key already carries the frame-relative scope suffix; embedding
	// `previous` again would only lengthen every stored key without changing the
	// (frame, scope) partition the counter counts within.
	const occurrence = frame === null ? 0 : nextFrameOccurrence(frame, '@arm-position:');
	// A freshly allocated object key has no cross-pass identity. Reuse the same
	// lexical item position only as its fallback lookup. The final scope remains
	// keyed solely by armKey, so a stable primitive/object key keeps its identity
	// when an @for reorders between streaming passes. Only object/function/symbol
	// keys ever consult the fallback (asyncIdentityKey), so primitive-keyed arms
	// skip building the position string.
	const fallbackPosition =
		armKey !== null &&
		(typeof armKey === 'object' || typeof armKey === 'function' || typeof armKey === 'symbol')
			? previous + '|@arm-position:' + occurrence
			: undefined;
	if (SERVER_SIGNAL_BINDINGS_POTENTIAL && SIGNAL_CONTROL_SITE.charCodeAt(0) === 102) {
		SIGNAL_LIST_KEYS = {
			parent: SIGNAL_LIST_KEYS,
			key: armKey,
			mapped,
			signalSite,
			position: occurrence,
			values: null,
		};
	}
	ASYNC_SCOPE = previous + '|@arm:' + asyncIdentityKey(armKey, false, fallbackPosition);
}

/**
 * Compiler-emitted identity membrane for one arm/item inside ssrControl. An arm
 * body is passed with its scope, `ssrArm(key, __sarm, __s)`, rather than in a
 * thunk, so a recursive arm keeps one less frame on the stack. A thunk ignores
 * the arguments.
 */
export function ssrArm<T>(
	armKey: unknown,
	fn: (props: undefined, scope: SSRScope) => T,
	scope?: SSRScope,
): T {
	const previous = ASYNC_SCOPE;
	const previousSignalKeys = SIGNAL_LIST_KEYS;
	let result: T;
	try {
		enterAsyncArm(armKey);
		result = fn(undefined, scope!);
	} catch (error) {
		ASYNC_SCOPE = previous;
		SIGNAL_LIST_KEYS = previousSignalKeys;
		throw error;
	}
	ASYNC_SCOPE = previous;
	SIGNAL_LIST_KEYS = previousSignalKeys;
	return result;
}

/** Invoke a compiled list body without allocating a callback per item. */
export function ssrForItem(
	armKey: unknown,
	fn: (...args: any[]) => string,
	item: unknown,
	index: number | undefined,
	scope: SSRScope,
	block: boolean,
	// No defaults here: a default copies every parameter into this recursive frame.
	mapped?: boolean,
	signalSite?: string,
): string {
	const previous = ASYNC_SCOPE;
	const previousSignalKeys = SIGNAL_LIST_KEYS;
	let html: string;
	try {
		enterAsyncArm(armKey, mapped, signalSite);
		// Preserve the authored body's parameter/default evaluation and exact
		// argument count, including an @for that declares no index binding.
		// A recursive row renders its child inside this frame, so a row with
		// signal declarations renders through its own call.
		html =
			signalSite !== undefined
				? renderSignalForItem(signalSite, previousSignalKeys, fn, item, index, scope)
				: index === undefined
					? fn(item, scope)
					: fn(item, index, scope);
	} catch (error) {
		ASYNC_SCOPE = previous;
		SIGNAL_LIST_KEYS = previousSignalKeys;
		throw error;
	}
	ASYNC_SCOPE = previous;
	SIGNAL_LIST_KEYS = previousSignalKeys;
	return block ? ssrBlock(html) : html;
}

// Inline declarations belong to the row, while child components and discovery
// retries still inherit the enclosing component's identity.
function renderSignalForItem(
	signalSite: string,
	enclosingKeys: ServerSignalListKeys | null,
	fn: (...args: any[]) => string,
	item: unknown,
	index: number | undefined,
	scope: SSRScope,
): string {
	const owner =
		RESOLVED !== null && (SERVER_SIGNAL_BINDINGS_ENABLED || RESOLVED.signalOwner !== undefined)
			? serverSignalOwner(
					FRAME,
					serverStructuralSignalInstanceKey(signalSite, undefined),
					enclosingKeys,
				)
			: undefined;
	if (owner === undefined) return index === undefined ? fn(item, scope) : fn(item, index, scope);
	const previousSignalOwnerActive = SERVER_SIGNAL_OWNER_ACTIVE;
	SERVER_SIGNAL_OWNER_ACTIVE = true;
	let previousOwner: SignalOwner | null | undefined;
	try {
		if (
			(RESOLVED?.resourceOptions as StreamOptions | undefined)?.injection?.observeSignalAttempt !==
				undefined ||
			(previousOwner = enterSynchronousSignalOwner(owner)) === undefined
		) {
			return invokeServerSignalForItem(owner, fn, item, index, scope);
		}
		return index === undefined ? fn(item, scope) : fn(item, index, scope);
	} finally {
		if (previousOwner !== undefined) restoreSynchronousSignalOwner(previousOwner);
		SERVER_SIGNAL_OWNER_ACTIVE = previousSignalOwnerActive;
	}
}

// Keep callback allocation on the host-carrier / query-observer path.
function invokeServerSignalForItem(
	owner: SignalRendererOwnerIdentity,
	fn: (...args: any[]) => string,
	item: unknown,
	index: number | undefined,
	scope: SSRScope,
): string {
	const invoke = () => (index === undefined ? fn(item, scope) : fn(item, index, scope));
	const injection = (RESOLVED?.resourceOptions as StreamOptions | undefined)?.injection;
	return runWithSignalOwner(owner, () =>
		injection?.observeSignalAttempt === undefined
			? invoke()
			: runWithServerSignalQueryAttemptObserver(
					owner,
					(attempt) => injection.observeSignalAttempt!(attempt, captureSignalOwner(owner)),
					injection.createSignalAttemptObservations!,
					invoke,
				),
	);
}

/**
 * A portal's site marker. The portal body renders into a foreign target at the
 * client, so server-side it leaves a single anchor comment placeholder.
 */
export function ssrPortal(): string {
	return EMPTY_COMMENT;
}

// An `opaque` compiler site inherits the namespace chosen for the component at
// runtime. Resolve it before applying namespace-sensitive custom-element and
// native SVG/MathML attribute rules.
function resolveAttributeNamespace(namespace: AttributeNamespace): ParserNamespace {
	return namespace === 'opaque' ? (FRAME?.namespace ?? 'html') : namespace;
}

// React's shared unknown-property validator de-duplicates by prop name for the
// lifetime of the renderer module. Discovery-only passes and calls outside a
// real render are disabled by SSR_NESTING_WARNINGS === null. Every call site is
// DEV-guarded, so this helper disappears from optimized server bundles.
function devWarnSsrAttributeOnce(name: string, message: string): void {
	if (SSR_NESTING_WARNINGS === null) return;
	const warned = (DEV_SSR_ATTRIBUTE_WARNINGS ??= new Set<string>());
	if (warned.has(name)) return;
	warned.add(name);
	console.error(message);
}

function devValidateSsrAriaProps(
	props: Record<string, unknown> | Iterable<string>,
	tag: string | undefined,
	namespace: AttributeNamespace,
): void {
	if (
		SSR_NESTING_WARNINGS === null ||
		tag === undefined ||
		(resolveAttributeNamespace(namespace) === 'html' && tag.indexOf('-') !== -1)
	) {
		return;
	}
	const names = Symbol.iterator in props ? props : Object.keys(props);
	let unknown: string[] | undefined;
	for (const name of names) {
		if (!isAriaAttributeName(name)) continue;
		const warning = ariaAttributeWarning(name, tag);
		if (warning === null) continue;
		if (!isUnknownAriaAttribute(name)) {
			devWarnSsrAttributeOnce(name, warning);
			continue;
		}
		if (DEV_SSR_ATTRIBUTE_WARNINGS?.has(name)) continue;
		(DEV_SSR_ATTRIBUTE_WARNINGS ??= new Set()).add(name);
		(unknown ??= []).push(name);
	}
	if (unknown !== undefined) {
		console.error(unknownAriaAttributeWarning(unknown, tag));
	}
}

function devValidateSsrHostProps(
	props: Record<string, unknown> | Iterable<readonly [string, unknown]>,
	tag: string | undefined,
	namespace: AttributeNamespace,
): void {
	if (
		SSR_NESTING_WARNINGS === null ||
		tag === undefined ||
		(resolveAttributeNamespace(namespace) === 'html' && tag.indexOf('-') !== -1)
	) {
		return;
	}
	const entries = Symbol.iterator in props ? props : Object.entries(props);
	const snapshot = Array.isArray(entries) ? entries : [...entries];
	if (snapshot.some(([name, value]) => name === 'is' && typeof value === 'string')) return;
	let invalid: string[] | undefined;
	for (const [name, value] of snapshot) {
		if (
			name === 'key' ||
			name === 'ref' ||
			name === 'children' ||
			name === 'class' ||
			name === 'className' ||
			name === 'style' ||
			name === 'dangerouslySetInnerHTML' ||
			isAriaAttributeName(name)
		) {
			continue;
		}
		if (name.length > 2 && name[0] === 'o' && name[1] === 'n') {
			if (typeof value === 'string') {
				const warning = hostPropertyWarning(name, value);
				if (warning !== null) devWarnSsrAttributeOnce(name, warning);
			}
			continue;
		}
		const warning = hostPropertyWarning(
			name,
			value,
			tag,
			resolveAttributeNamespace(namespace) === 'svg',
		);
		if (warning !== null) {
			devWarnSsrAttributeOnce(name, warning);
			continue;
		}
		if (typeof value !== 'function' && typeof value !== 'symbol') continue;
		if (
			typeof value === 'function' &&
			((tag === 'form' && name === 'action') ||
				((tag === 'button' || tag === 'input') && (name === 'formAction' || name === 'formaction')))
		) {
			continue;
		}
		if (DEV_SSR_ATTRIBUTE_WARNINGS?.has(name)) continue;
		(DEV_SSR_ATTRIBUTE_WARNINGS ??= new Set()).add(name);
		(invalid ??= []).push(name);
	}
	if (invalid !== undefined) console.error(invalidHostPropertiesWarning(invalid, tag));
}

/**
 * A dynamic attribute: ` name="value"`, ` name` for `true`, or '' to omit.
 * `tag` and `namespace` (when the emit site knows them) gate the tag-sensitive
 * React-parity rules: HTML custom elements get RAW attribute
 * semantics (no alias, no value tables), and the empty-URL strip exempts
 * `<a>`/`<area>` href. Mirrors the client's setAttribute policies (runtime.ts).
 */
export function ssrAttr(
	name: string,
	v: unknown,
	tag?: string,
	namespace: AttributeNamespace = 'html',
): string {
	namespace = resolveAttributeNamespace(namespace);
	const isCustomTag = namespace === 'html' && tag !== undefined && tag.indexOf('-') !== -1;
	if (
		PASS_DEV &&
		process.env.NODE_ENV !== 'production' &&
		!isCustomTag &&
		tag !== undefined &&
		DEV_SSR_CUSTOM_HOST_DEPTH === 0
	) {
		const warning = isAriaAttributeName(name)
			? ariaAttributeWarning(name, tag)
			: hostPropertyWarning(
					name === 'formaction' && v === null && (tag === 'button' || tag === 'input')
						? 'formAction'
						: name,
					v,
					tag,
					namespace === 'svg',
				);
		if (warning !== null) devWarnSsrAttributeOnce(name, warning);
	}
	// React-parity aliases (ATTRIBUTE_ALIASES, constants.ts): `htmlFor` → `for`,
	// `strokeWidth` → `stroke-width`, `xlinkHref` → `xlink:href`, … — serialize
	// the attribute the browser actually parses, byte-matching the client's
	// setAttribute writes (hydration parity). Custom elements get their props
	// VERBATIM (no alias tables) — React parity.
	if (!isCustomTag) {
		// Server markup carries browser-native autofocus even though client mounts
		// perform focus at commit without writing this attribute.
		if (name === 'autoFocus') {
			return v && typeof v !== 'function' && typeof v !== 'symbol' ? ' autofocus=""' : '';
		}
		const alias = ATTRIBUTE_ALIASES.get(name);
		if (alias !== undefined) name = alias;
		else if (
			PASS_DEV &&
			process.env.NODE_ENV !== 'production' &&
			(tag === 'button' || tag === 'input') &&
			name === 'formAction'
		) {
			name = 'formaction';
		}
	}
	// `class` / `className` clsx-compose so arrays / objects serialise the same string
	// the client writes (a nullish/false class still drops out; a truthy-but-empty
	// compose emits `class=""`, matching `el.className = ''`).
	if (name === 'class') {
		if (v == null || v === false) return '';
		const classes = normalizeClass(v);
		if (REGISTERED_STYLES !== undefined && CSS !== null) collectClassStyles(classes, CSS);
		return ' class="' + escapeAttr(classes) + '"';
	}
	// `aria-*` attributes are ENUMERATED (React parity): `false` serialises as "false"
	// and `true` as "true"; only null/undefined drops them.
	if (name.charCodeAt(0) === 97 /* a */ && name.startsWith('aria-')) {
		if (v == null || typeof v === 'function' || typeof v === 'symbol') return '';
		return ' ' + name + '="' + escapeAttr(String(v)) + '"';
	}
	// React-only warning-suppression hints never serialize (client parity).
	if (
		name === 'innerText' ||
		name === 'textContent' ||
		name === 'suppressContentEditableWarning' ||
		name === 'suppressHydrationWarning' ||
		name === 'suppressNativeChangeWarning' ||
		name === '__octaneNativeChangeDiagnostic'
	)
		return '';
	const t = typeof v;
	// spellcheck / contenteditable / draggable are ENUMERATED — a boolean
	// stringifies ("false" is a real state; absent means inherit). Global
	// attributes, so custom elements included (mirrors coerceAttrValue).
	if (t === 'boolean' && (isEnumeratedBooleanAttr(name) || (name === 'value' && !isCustomTag))) {
		return ' ' + name + '="' + v + '"';
	}
	// data-* attributes stringify booleans on EVERY element (custom included —
	// the client writes the same): `data-x={false}` → "false"; a dataset
	// consumer reads the string, so dropping/bare-ing loses the value.
	if (t === 'boolean' && name.startsWith('data-')) {
		return ' ' + name + '="' + v + '"';
	}
	// Function/symbol values are never meaningful attribute text (client parity:
	// setAttribute removes them) — stringifying a function leaks source into markup.
	if (t === 'function' || t === 'symbol') {
		// React 19 function actions are submit wiring, not invalid attribute text.
		// The compiler handles direct sites before this helper; retain the same
		// exception for descriptor/spread paths that arrive here through ssrAttrEntry.
		if (
			t === 'function' &&
			((tag === 'form' && name === 'action') ||
				((tag === 'button' || tag === 'input') && name === 'formaction'))
		) {
			if (SHELL_WITNESS !== null && PASS_DEV && process.env.NODE_ENV !== 'production')
				witnessShellHost('event', name === 'action' ? name : 'formAction', tag);
			return '';
		}
		if (PASS_DEV && process.env.NODE_ENV !== 'production' && !isCustomTag && tag !== undefined) {
			if (
				t === 'function' &&
				name.length > 2 &&
				name.charCodeAt(0) === 111 /* o */ &&
				name.charCodeAt(1) === 110 /* n */
			) {
				devWarnSsrAttributeOnce(
					name,
					`Unknown event handler property \`${name}\` was dropped — did you mean ` +
						`\`on${name.charAt(2).toUpperCase()}${name.slice(3)}\`? (lowercase on* ` +
						'attributes never write; octane delegates camelCase handlers natively)',
				);
			} else {
				devWarnSsrAttributeOnce(
					name,
					`Invalid value for prop \`${name}\` on <${tag}> tag. ` +
						'Either remove it from the element, or pass a string or number value to keep it in the DOM.',
				);
			}
		}
		return '';
	}
	if (!isCustomTag) {
		// Unknown lowercase `on*` attributes are dropped on standard elements (React
		// nulls them — an event-ish name with a string payload is markup-injection
		// surface, not an attribute). Custom elements keep them (raw semantics), and
		// the bare `on` attribute (AMP) passes. CamelCase onX events never reach
		// here — the compiler / ssrAttrEntry filter them earlier.
		if (name.length > 2 && name.charCodeAt(0) === 111 /* o */ && name.charCodeAt(1) === 110) {
			return '';
		}
		const lower = name.toLowerCase();
		// React's boolean-attr table (constants.ts): ANY truthy value serializes
		// the canonical `attr=""` presence form, falsy drops — mirroring the
		// client's coerceAttrValue byte-for-byte (hydration parity).
		if (BOOLEAN_ATTR_PROPS.has(lower)) {
			if (PASS_DEV && process.env.NODE_ENV !== 'production' && tag !== undefined) {
				const warning = booleanAttributeStringWarning(name, v);
				if (warning !== null) devWarnSsrAttributeOnce(name, warning);
			}
			return v ? ' ' + lower + '=""' : '';
		}
		// The OVERLOADED booleans (download/capture): boolean values get
		// presence semantics; everything else passes through verbatim below
		// (`download={0}` → "0", like React).
		if (t === 'boolean' && (lower === 'download' || lower === 'capture')) {
			return v ? ' ' + lower + '=""' : '';
		}
		// mustUseProperty props serialize their INITIAL state as the attribute
		// (the client's dynamic writes go to the property; the parser sets the
		// property from this attribute at creation).
		if (MUST_USE_PROPERTY_PROPS.has(lower)) {
			return v ? ' ' + lower + '=""' : '';
		}
		// Booleans on non-boolean attributes never serialize (client parity:
		// `title={true}` removes).
		if (t === 'boolean') {
			if (isSvgBooleanAttr(name) && !tag?.includes('-')) return ' ' + name + '="' + v + '"';
			if (PASS_DEV && process.env.NODE_ENV !== 'production' && tag !== undefined) {
				devWarnSsrAttributeOnce(
					name,
					`Received \`${v}\` for a non-boolean attribute \`${name}\`. ` +
						(v === true
							? `If you want to write it to the DOM, pass a string instead: ` +
								`${name}="true" or ${name}={value.toString()}.`
							: `If you used to conditionally omit it with ${name}={condition && value}, ` +
								`pass ${name}={condition ? value : undefined} instead.`),
				);
			}
			return '';
		}
		if (POSITIVE_NUMERIC_ATTR_PROPS.has(lower) && !(Number(v) >= 1)) return '';
		if ((lower === 'rowspan' || lower === 'start') && Number.isNaN(Number(v))) return '';
	}
	if (v == null || v === false) return '';
	// A plain object has no useful attribute representation. Objects with an
	// intentional toString retain their normal coercion and stay silent.
	if (
		PASS_DEV &&
		process.env.NODE_ENV !== 'production' &&
		!isCustomTag &&
		tag !== undefined &&
		t === 'object' &&
		(v as object).toString === Object.prototype.toString
	) {
		devWarnSsrAttributeOnce(
			name,
			`The provided \`${name}\` attribute is an object; it will stringify to ` +
				'"[object Object]". Pass a string (or a value with a meaningful toString) instead.',
		);
	}
	if (
		PASS_DEV &&
		process.env.NODE_ENV !== 'production' &&
		!isCustomTag &&
		tag !== undefined &&
		t === 'number' &&
		Number.isNaN(v)
	) {
		devWarnSsrAttributeOnce(
			name,
			`Received NaN for the \`${name}\` attribute. If this is expected, cast the value to a string.`,
		);
	}
	let s: string;
	if (PASS_DEV && process.env.NODE_ENV !== 'production' && !isCustomTag && tag !== undefined) {
		try {
			s = v === true ? '' : String(v);
		} catch (error) {
			devWarnSsrAttributeOnce(name, unsupportedAttributeCoercionWarning(name, v));
			throw error;
		}
	} else {
		s = v === true ? '' : String(v);
	}
	// An empty `src`/`href`/`<object data>` resolves to the CURRENT PAGE's URL — browsers would
	// re-fetch the whole document as an image/script/stylesheet. React strips
	// these; so does the client's setAttribute (element-agnostic, custom
	// elements included — and `true` coerces to '' first, exactly like the
	// client). `<a href="">`/`<area href="">` stays — an empty href is a
	// legitimate "link to this page".
	if (
		s === '' &&
		(name === 'src' ||
			(name === 'href' && tag !== undefined && tag !== 'a' && tag !== 'area') ||
			(name === 'data' && tag === 'object'))
	) {
		if (PASS_DEV && process.env.NODE_ENV !== 'production' && !isCustomTag && tag !== undefined) {
			devWarnSsrAttributeOnce('empty:' + name, emptyResourceUrlWarning(name));
		}
		return '';
	}
	if (v === true) return ' ' + name;
	return ' ' + name + '="' + escapeAttr(sanitizeURLAttribute(tag, name, s)) + '"';
}

function styleObjectToCss(obj: Record<string, unknown>): string {
	let out = '';
	for (const k in obj) {
		const val = obj[k];
		// Booleans never serialize (client parity: `fontFamily: true` clears, it
		// must not emit the literal string "true").
		if (val == null || typeof val === 'boolean') continue;
		// React parity: numeric values get `px` (except 0 / unitless / custom props).
		let serialized: string;
		if (PASS_DEV && process.env.NODE_ENV !== 'production' && SSR_NESTING_WARNINGS !== null) {
			devWarnStyleProperty(k, val, true);
			try {
				serialized = cssStyleValue(k, val);
			} catch (error) {
				devWarnStyleCoercion(k, val);
				throw error;
			}
		} else {
			serialized = cssStyleValue(k, val);
		}
		// An empty result would serialize as `color:;`, which the client never
		// produces: setProperty with an empty value removes the declaration. Emitting
		// it would make the server markup unhydratable.
		if (serialized === '') continue;
		out += styleName(k) + ':' + serialized + ';';
	}
	return out;
}

/** A dynamic `style` attribute (string cssText or an object). */
export function ssrStyle(v: unknown): string {
	if (v == null || v === false || v === '') return '';
	const css = typeof v === 'string' ? v : styleObjectToCss(v as Record<string, unknown>);
	if (!css) return '';
	return ' style="' + escapeAttr(css) + '"';
}

// VALID_ATTR_NAME (shared, constants.ts) rejects spread keys that would inject
// markup (e.g. 'x onload=alert(1)' or 'a>'); the client's setAttribute applies
// the identical gate.

// One prop entry → its ` name="value"` attribute fragment (or ''). The shared
// filter/route used by ssrHostElement's attr loop and ssrSpread: key/ref/children
// never serialize, `suppressHydrationWarning` is a client-only hydration hint,
// onX events have no server semantics (no DOM), `style` / `className` / `class`
// route to their dedicated serializers, and VALID_ATTR_NAME rejects
// injection-unsafe names. `dangerouslySetInnerHTML` is element CONTENT, not an
// attribute — callers must intercept it BEFORE routing an entry here.
function ssrAttrEntry(
	k: string,
	v: unknown,
	tag?: string,
	namespace: AttributeNamespace = 'html',
): string {
	namespace = resolveAttributeNamespace(namespace);
	if (k === 'key' || k === 'children') return '';
	if (k === 'ref') {
		if (SHELL_WITNESS !== null && process.env.NODE_ENV !== 'production' && v != null)
			witnessShellHost('ref', k, tag);
		return '';
	}
	if (
		k === 'suppressHydrationWarning' ||
		k === 'suppressContentEditableWarning' ||
		k === 'suppressNativeChangeWarning' ||
		k === '__octaneNativeChangeDiagnostic'
	)
		return '';
	if (k.length > 2 && k[0] === 'o' && k[1] === 'n' && k[2] >= 'A' && k[2] <= 'Z') {
		if (SHELL_WITNESS !== null && process.env.NODE_ENV !== 'production' && typeof v === 'function')
			witnessShellHost('event', k, tag);
		return '';
	}
	if (k === 'style') return ssrStyle(v);
	if (k === 'className' || k === 'class') return ssrAttr('class', v, tag, namespace);
	if (VALID_ATTR_NAME.test(k)) return ssrAttr(k, v, tag, namespace);
	return '';
}

type SsrAttributeSource = readonly [
	isSpread: boolean,
	sourceOrName: unknown,
	value?: unknown,
	merge?: boolean,
];

function normalizeSsrAttributeName(
	name: string,
	tag: string | undefined,
	namespace: AttributeNamespace,
): string {
	namespace = resolveAttributeNamespace(namespace);
	if (name === 'className') return 'class';
	const isCustom = namespace === 'html' && tag !== undefined && tag.indexOf('-') !== -1;
	if (!isCustom) return ATTRIBUTE_ALIASES.get(name) ?? name;
	return name;
}

function isAggregatedFormAttribute(tag: string | undefined, name: string): boolean {
	if (name === 'value' || name === 'defaultValue') {
		return tag === 'input' || tag === 'textarea' || tag === 'select';
	}
	if (tag === 'input' && (name === 'checked' || name === 'defaultChecked')) return true;
	return tag === 'select' && name === 'multiple';
}

/**
 * Resolve all serializable attributes across direct JSX writers and spread
 * snapshots. HTML parsers keep the first duplicate attribute, while JSX props
 * use last-write wins; collecting by the normalized native name before
 * serialization keeps server markup aligned with client application. Repeated
 * writes of the same JSX prop retain its first insertion position like
 * Object.assign. Distinct aliases that target one native attr still choose the
 * latest authored writer and retain that winning prop's insertion position.
 *
 * A synthesized scope-hash class (4th tuple flag) composes onto the winning
 * class identity after that last-writer fold, matching the client so a spread
 * `class` is not replaced by the hash alone.
 */
export function ssrAttrs(
	sources: readonly SsrAttributeSource[],
	tag?: string,
	namespace: AttributeNamespace = 'html',
	skipFormControls = false,
	readStyle?: (value: unknown) => unknown,
): string {
	namespace = resolveAttributeNamespace(namespace);
	interface PropWriter {
		name: string;
		value: unknown;
		firstOrder: number;
		lastOrder: number;
	}
	const props = new Map<string, PropWriter>();
	let classMerges: Array<{ rawName: string; value: unknown; order: number }> | null = null;
	let sourceOrder = 0;
	function record(rawName: unknown, value: unknown): void {
		if (typeof rawName !== 'string') return;
		const order = sourceOrder++;
		const previous = props.get(rawName);
		if (previous !== undefined) {
			previous.value = value;
			previous.lastOrder = order;
		} else {
			props.set(rawName, { name: rawName, value, firstOrder: order, lastOrder: order });
		}
	}

	for (const [isSpread, sourceOrName, directValue, merge] of sources) {
		if (!isSpread) {
			if (
				merge === true &&
				typeof sourceOrName === 'string' &&
				(sourceOrName === 'class' || sourceOrName === 'className')
			) {
				(classMerges ??= []).push({
					rawName: sourceOrName,
					value: directValue,
					order: sourceOrder++,
				});
				continue;
			}
			record(sourceOrName, directValue);
			continue;
		}
		const source = sourceOrName;
		if (source == null || (typeof source !== 'object' && typeof source !== 'function')) {
			continue;
		}
		for (const name of Object.keys(Object(source))) {
			record(name, (source as Record<string, unknown>)[name]);
		}
	}

	if ((!PASS_DEV || process.env.NODE_ENV === 'production') && classMerges === null) {
		let canonical = true;
		for (const name of props.keys()) {
			if (
				normalizeSsrAttributeName(name, tag, namespace) !== name ||
				(namespace === 'html' && name.toLowerCase() !== name)
			) {
				canonical = false;
				break;
			}
		}
		// Canonical names cannot alias another raw writer. After all source reads,
		// the original Map already holds their final values in insertion order.
		if (canonical) {
			let out = '';
			for (const { name: rawName, value } of props.values()) {
				if (
					rawName === 'dangerouslySetInnerHTML' ||
					(skipFormControls && isAggregatedFormAttribute(tag, rawName))
				)
					continue;
				out += ssrAttrEntry(
					rawName,
					readStyle !== undefined && rawName === 'style' ? readStyle(value) : value,
					tag,
					namespace,
				);
			}
			return out;
		}
	}

	// Reuse the raw writer after all source reads; its normalized name is private
	// to this resolution and the original Map is no longer consulted by name.
	const resolved = new Map<string, PropWriter>();
	let needsWinningOrderSort = false;
	// Spread writers reach the server only here; direct handler and ref props
	// were erased by the compiler (see ssrElement).
	if (
		SHELL_WITNESS !== null &&
		PASS_DEV &&
		process.env.NODE_ENV !== 'production' &&
		tag !== undefined
	) {
		for (const { name, value } of props.values()) {
			if (name === 'ref' ? value != null : isEventPropName(name) && typeof value === 'function')
				witnessShellHost(name === 'ref' ? 'ref' : 'event', name, tag);
		}
		if (skipFormControls) witnessShellControls(tag, (name) => props.get(name)?.value);
	}
	for (const writer of props.values()) {
		const { name: rawName, lastOrder } = writer;
		if (
			rawName === 'key' ||
			rawName === 'ref' ||
			rawName === 'children' ||
			rawName === 'dangerouslySetInnerHTML' ||
			rawName === 'suppressHydrationWarning' ||
			rawName === 'suppressContentEditableWarning' ||
			rawName === 'suppressNativeChangeWarning' ||
			rawName === '__octaneNativeChangeDiagnostic'
		)
			continue;
		if (skipFormControls && isAggregatedFormAttribute(tag, rawName)) continue;
		if (rawName.length > 2 && rawName[0] === 'o' && rawName[1] === 'n') {
			const c = rawName.charCodeAt(2);
			if (c >= 65 && c <= 90) continue;
		}
		const name = normalizeSsrAttributeName(rawName, tag, namespace);
		if (!VALID_ATTR_NAME.test(name)) continue;
		// Attribute identity is ASCII-case-insensitive in the HTML namespace.
		// SVG/MathML retain their case-sensitive qualified names.
		const identity = namespace === 'html' ? name.toLowerCase() : name;
		const previous = resolved.get(identity);
		if (previous !== undefined) {
			if (previous.lastOrder >= lastOrder) continue;
			// Map order already matches firstOrder unless a later raw alias replaces
			// an earlier normalized identity without moving its Map entry.
			needsWinningOrderSort = true;
		}
		writer.name =
			PASS_DEV &&
			process.env.NODE_ENV !== 'production' &&
			(rawName === 'tabIndex' || rawName === 'htmlFor')
				? rawName
				: name;
		resolved.set(identity, writer);
	}
	if (classMerges !== null) {
		for (const extra of classMerges) {
			const previous = resolved.get('class');
			if (previous !== undefined) {
				previous.value = mergeClass(previous.value, extra.value);
				previous.lastOrder = extra.order;
			} else {
				resolved.set('class', {
					name: 'class',
					value: extra.value,
					firstOrder: extra.order,
					lastOrder: extra.order,
				});
			}
		}
	}

	const style = resolved.get('style');
	if (readStyle !== undefined && style !== undefined) style.value = readStyle(style.value);
	let out = '';
	const ordered =
		(PASS_DEV && process.env.NODE_ENV !== 'production') || needsWinningOrderSort
			? [...resolved.values()]
			: resolved.values();
	if (needsWinningOrderSort) (ordered as PropWriter[]).sort((a, b) => a.firstOrder - b.firstOrder);
	if (PASS_DEV && process.env.NODE_ENV !== 'production') {
		devValidateSsrAriaProps(
			(ordered as PropWriter[]).map(({ name }) => name),
			tag,
			namespace,
		);
		devValidateSsrHostProps(
			(ordered as PropWriter[]).map(({ name, value }) => [name, value] as const),
			tag,
			namespace,
		);
		if (tag === 'form' || tag === 'button' || tag === 'input') {
			const formProps: Record<string, unknown> = Object.create(null);
			for (const { name, value } of ordered) formProps[name] = value;
			const action =
				tag === 'form' ? formProps['action'] : (formProps['formAction'] ?? formProps['formaction']);
			if (typeof action === 'function') devValidateSsrFormProps(tag, formProps);
		}
	}
	if (
		PASS_DEV &&
		process.env.NODE_ENV !== 'production' &&
		(ordered as PropWriter[]).some(({ name, value }) => name === 'is' && typeof value === 'string')
	) {
		DEV_SSR_CUSTOM_HOST_DEPTH++;
		try {
			for (const { name, value } of ordered) out += ssrAttrEntry(name, value, tag, namespace);
		} finally {
			DEV_SSR_CUSTOM_HOST_DEPTH--;
		}
	} else {
		for (const { name, value } of ordered) {
			out += ssrAttrEntry(name, value, tag, namespace);
		}
	}
	return out;
}

/**
 * Resolve direct and spread class writers to one native `class` attribute.
 * `sources` are `[isSpread, value]` pairs in authoring order. A spread only
 * participates when it actually enumerates `class` or `className`; the last
 * participating writer wins, matching the client's source-ordered setters.
 */
export function ssrClass(sources: Array<[boolean, unknown]>): string {
	let found = false;
	let value: unknown;
	for (const [isSpread, source] of sources) {
		if (!isSpread) {
			found = true;
			value = source;
			continue;
		}
		if (source == null || (typeof source !== 'object' && typeof source !== 'function')) continue;
		for (const key of Object.keys(Object(source))) {
			if (key === 'class' || key === 'className') {
				found = true;
				value = (source as Record<string, unknown>)[key];
			}
		}
	}
	return found ? ssrAttr('class', value) : '';
}

/**
 * Snapshot one JSX spread with Object.assign semantics. Only own enumerable
 * string keys participate, and getters run once at the spread's authored
 * evaluation position before later direct prop expressions.
 */
export function ssrSnapshotSpread(
	obj: unknown,
	controlSite?: string,
	deferStyle = false,
): Record<string, unknown> | null {
	if (obj == null) return null;
	const source = Object(obj) as Record<PropertyKey, unknown>;
	const snapshot: Record<string, unknown> = Object.create(null);
	// Object spread evaluates every own enumerable key, including symbols. The
	// DOM router ignores symbol props, but their getters still run at the spread's
	// authored position; retain only string keys after performing each read.
	for (const key of Reflect.ownKeys(source)) {
		if (!Object.prototype.propertyIsEnumerable.call(source, key)) continue;
		let value = source[key];
		if (typeof key !== 'string') continue;
		if (key === 'style' && deferStyle) {
			// Native style reads happen after JSX precedence chooses the winner.
			snapshot[key] = value;
			continue;
		}
		if (
			controlSite !== undefined &&
			(key === 'value' || key === 'checked') &&
			isWritableSignal(value)
		) {
			value = ssrSignalControlValue(value, controlSite);
		} else if (isSignalHandle(value)) value = readSignalBinding(value);
		else if (key === 'style' && value !== null && typeof value === 'object') {
			// Non-native SSR retains targeted binding reads, without introducing
			// native observation or allocating snapshots for ordinary styles.
			let style: Record<string, unknown> | undefined;
			for (const name of Object.keys(value)) {
				const current = (value as Record<string, unknown>)[name];
				if (!isSignalHandle(current)) continue;
				style ??= { ...(value as Record<string, unknown>) };
				style[name] = readSignalBinding(current);
			}
			if (style !== undefined) value = style;
		}
		snapshot[key] = value;
	}
	return snapshot;
}

/** A spread `{...obj}`: serialize attr-like keys; drop events/refs/key/children. */
export function ssrSpread(
	obj: unknown,
	tag?: string,
	skipClass = false,
	namespace: AttributeNamespace = 'html',
	skipFormControls = false,
): string {
	namespace = resolveAttributeNamespace(namespace);
	if (obj == null) return '';
	if (process.env.NODE_ENV !== 'production') {
		devValidateSsrAriaProps(Object(obj) as Record<string, unknown>, tag, namespace);
		devValidateSsrHostProps(Object(obj) as Record<string, unknown>, tag, namespace);
	}
	let out = '';
	for (const k of Object.keys(Object(obj))) {
		// When direct and spread class writers coexist, the compiler emits one
		// ssrClass call after all sources. Do not manufacture duplicate native
		// class attributes here: HTML parsing would keep the wrong (first) one.
		if (skipClass && (k === 'class' || k === 'className')) continue;
		// Native form controls with any spread resolve their controlled/default
		// cascades through one tag-specific helper. Skip those keys here so input
		// never sees duplicate value/checked attrs, textarea never receives a value
		// attr instead of content, and select can project its value onto options.
		if (
			skipFormControls &&
			(k === 'value' || k === 'defaultValue') &&
			(tag === 'input' || tag === 'textarea' || tag === 'select')
		)
			continue;
		if (skipFormControls && tag === 'input' && (k === 'checked' || k === 'defaultChecked'))
			continue;
		if (skipFormControls && tag === 'select' && k === 'multiple') continue;
		// A spread `dangerouslySetInnerHTML` is element content, not an attribute —
		// the compiler collects it at the emit site (compile.js `htmlSources`, which
		// feeds `ssrInnerHtml`), so the attr serializer drops it here.
		if (k === 'dangerouslySetInnerHTML') continue;
		out += ssrAttrEntry(k, (obj as Record<string, unknown>)[k], tag, namespace);
	}
	return out;
}

// Pick the effective `dangerouslySetInnerHTML` content from `[present, value]`
// sources in JSX order. A present null/undefined value disables an earlier writer;
// an omitted spread key does not. When raw HTML is active, probe dynamic children
// exactly once so only null/undefined coexist; the compiler separately reports
// definitely-present static children without evaluating their render bodies.
export function ssrInnerHtml(
	sources: readonly (readonly [boolean, unknown])[],
	renderChildren?: () => string,
	definitelyHasChildren = false,
	childrenSources: readonly (readonly [boolean, unknown])[] = [],
): string | undefined {
	for (let i = sources.length - 1; i >= 0; i--) {
		const [present, value] = sources[i];
		if (!present) continue;
		if (value == null) return undefined;
		if (typeof value !== 'object' || !('__html' in value)) {
			throw new Error(formatServerError(6));
		}
		let childValue: unknown;
		let hasChildSource = false;
		for (let childI = childrenSources.length - 1; childI >= 0; childI--) {
			if (!childrenSources[childI][0]) continue;
			hasChildSource = true;
			childValue = childrenSources[childI][1];
			break;
		}
		if (definitelyHasChildren || (hasChildSource && childValue != null)) {
			throw new Error(formatServerError(5));
		}
		if (renderChildren !== undefined) {
			DANGER_HTML_CHILD_PROBE++;
			try {
				renderChildren();
			} finally {
				DANGER_HTML_CHILD_PROBE--;
			}
		}
		const html = (value as { __html?: unknown }).__html;
		VT_SSR_HAS_RAW_HTML = true;
		return html == null ? '' : String(html);
	}
	return undefined;
}

// Like React's style-text serializer, replace only the `s` in a case-insensitive
// `<style` / `</style` token. The CSS escape keeps the stylesheet semantics while
// preventing the HTML parser from terminating the element early.
const INLINE_STYLE_TOKEN = /(<\/|<)(s)(tyle)/gi;

function escapeEntireInlineStyleContent(value: string): string {
	return value.replace(
		INLINE_STYLE_TOKEN,
		(_match, prefix: string, s: string, suffix: string) =>
			`${prefix}${s === 's' ? '\\73 ' : '\\53 '}${suffix}`,
	);
}

/**
 * Resolve source-ordered `dangerouslySetInnerHTML` writers for a script and make
 * the resulting whole-script body safe to concatenate into an HTML response.
 * `undefined` still means "no writer", preserving the normal children fallback.
 */
export function ssrScriptInnerHtml(
	sources: readonly (readonly [boolean, unknown])[],
	renderChildren?: () => string,
	definitelyHasChildren = false,
	childrenSources: readonly (readonly [boolean, unknown])[] = [],
): string | undefined {
	const html = ssrInnerHtml(sources, renderChildren, definitelyHasChildren, childrenSources);
	return html === undefined ? undefined : escapeInlineScriptContent(html);
}

function finalPresentSource(
	sources: readonly (readonly [boolean, unknown])[],
): readonly [present: boolean, value: unknown] {
	for (let i = sources.length - 1; i >= 0; i--) {
		if (sources[i][0]) return [true, sources[i][1]];
	}
	return [false, undefined];
}

/**
 * Render the effective direct/spread `children` prop for an otherwise empty
 * host. Prop-driven content is the host's sole child, so primitive text stays
 * markerless while descriptors/lists retain the normal child-slot framing.
 */
export function ssrChildrenSources(
	sources: readonly (readonly [boolean, unknown])[],
	renderFallback: () => string,
	scope: SSRScope,
	textarea = false,
): string {
	const child = finalPresentSource(sources);
	if (!child[0]) return renderFallback();
	return textarea ? ssrTextareaText([child[1]]) : ssrChildText(child[1], scope);
}

/** Serialize a compiled HTML script's string children as script data. */
export function ssrScriptChildrenSources(
	sources: readonly (readonly [boolean, unknown])[],
	renderFallback: () => string,
	scope: SSRScope,
	namespace: AttributeNamespace,
): string {
	const child = finalPresentSource(sources);
	if (!child[0]) return renderFallback();
	const value = child[1];
	if (typeof value !== 'string' || resolveAttributeNamespace(namespace) !== 'html')
		return ssrChildText(value, scope);
	return probingDangerHtmlChild(value) ? '' : escapeInlineScriptContent(value);
}

/** Serialize a compiled HTML style's children as raw stylesheet data. */
export function ssrStyleChildrenSources(
	sources: readonly (readonly [boolean, unknown])[],
	renderFallback: () => string,
	scope: SSRScope,
	namespace: AttributeNamespace,
): string {
	const child = finalPresentSource(sources);
	return child[0] ? ssrStyleChildText(child[1], scope, namespace) : renderFallback();
}

/**
 * Resolve the content of an otherwise empty ordinary host with one JSX spread.
 * The compiler has already snapshotted every enumerable own getter in authored
 * order, so direct reads here neither repeat those getters nor see inherited
 * properties. Keeping this narrow avoids source-pair arrays and fallback
 * closures while retaining React's raw-HTML validation and child-slot behavior.
 */
export function ssrSpreadContent(
	snapshot: Record<string, unknown> | null,
	scope: SSRScope,
): string {
	if (snapshot === null) return '';
	const html = snapshot['dangerouslySetInnerHTML'];
	const child = snapshot['children'];
	if (html != null) {
		if (typeof html !== 'object' || !('__html' in html)) {
			throw new Error(formatServerError(6));
		}
		if (child != null) throw new Error(formatServerError(5));
		const value = (html as { __html?: unknown }).__html;
		VT_SSR_HAS_RAW_HTML = true;
		return value == null ? '' : String(value);
	}
	return child === undefined ? '' : ssrChildText(child, scope);
}

/** Validate runtime spread/direct content props before closing a void host. */
export function ssrVoidContent(
	tag: string,
	dangerSources: readonly (readonly [boolean, unknown])[],
	childrenSources: readonly (readonly [boolean, unknown])[],
): string {
	const danger = finalPresentSource(dangerSources);
	const children = finalPresentSource(childrenSources);
	if ((danger[0] && danger[1] != null) || (children[0] && children[1] != null)) {
		throw new Error(formatServerError(8, tag));
	}
	return '';
}

// ---------------------------------------------------------------------------
// Controlled form serialization — the server halves of the client runtime's
// setValue/setChecked/setSelectValue/setDefaultValue helpers (runtime.ts).
// <input> serializes value/checked as attributes (the parser turns them into
// the DOM defaults the client mount would have written); <textarea> emits the
// value as its text content; <select> emits NO attribute — a scope stack lets
// every <option> serialized inside mark itself ` selected`.
// ---------------------------------------------------------------------------

function devValidateSsrFormProps(
	tag: string,
	props: Record<string, unknown>,
	children?: unknown,
): void {
	if (
		process.env.NODE_ENV === 'production' ||
		SSR_NESTING_WARNINGS === null ||
		CURRENT_SSR_ELEMENT === null ||
		(tag !== 'input' &&
			tag !== 'textarea' &&
			tag !== 'select' &&
			tag !== 'option' &&
			tag !== 'form' &&
			tag !== 'button')
	) {
		return;
	}
	for (const warning of formAuthoringDiagnostics(tag, props, children)) {
		console.error(warning.message);
	}
}

/** DEV-only compiler target: validate final function-action props without emitting HTML. */
export function ssrFormAuthoringDiagnostics(
	tag: string,
	sources: readonly (readonly [name: string, value: unknown])[],
): string {
	if (process.env.NODE_ENV !== 'production' && SSR_NESTING_WARNINGS !== null) {
		const props: Record<string, unknown> = Object.create(null);
		for (const [name, value] of sources) props[name] = value;
		devValidateSsrFormProps(tag, props);
		if (
			SHELL_WITNESS !== null &&
			typeof (tag === 'form' ? props['action'] : (props['formAction'] ?? props['formaction'])) ===
				'function'
		)
			witnessShellHost('event', tag === 'form' ? 'action' : 'formAction', tag);
	}
	return '';
}

/**
 * The `value` attribute for a controlled/default `<input>` value. Mirrors the
 * client's toControlledString exactly — `value={false}` serializes "false"
 * (the generic ssrAttr would DROP a false boolean); only nullish omits.
 */
export function ssrValueAttr(v: unknown): string {
	v = unwrapSsrSignalControlValue(v);
	if (v == null || typeof v === 'function' || typeof v === 'symbol') return '';
	return ' value="' + escapeAttr(typeof v === 'string' ? v : String(v)) + '"';
}

/** The `checked` attribute (presence semantics; mirrors setChecked's `!!v`). */
export function ssrCheckedAttr(v: unknown): string {
	v = unwrapSsrSignalControlValue(v);
	return v == null || !v ? '' : ' checked';
}

/**
 * Resolve `<input>`'s value/defaultValue and checked/defaultChecked cascades
 * across direct props and spreads. HTML keeps the first duplicate attribute,
 * so the compiler must emit one effective native attribute for each cascade.
 * Controlled writers win over default writers regardless of source order;
 * repeated writers of the same prop retain normal last-write-wins semantics.
 */
export function ssrInputAttrs(
	sources: Array<readonly [isSpread: boolean, sourceOrName: unknown, value?: unknown]>,
): string {
	const props = resolveFormControlSources(sources);
	if (process.env.NODE_ENV !== 'production') {
		devValidateSsrFormProps('input', {
			value: unwrapSsrSignalControlValue(props.value),
			defaultValue: unwrapSsrSignalControlValue(props.defaultValue),
			checked: unwrapSsrSignalControlValue(props.checked),
			defaultChecked: unwrapSsrSignalControlValue(props.defaultChecked),
		});
	}
	return (
		ssrValueAttr(props.value ?? props.defaultValue) +
		ssrCheckedAttr(props.checked ?? props.defaultChecked)
	);
}

type SsrFormControlSource = readonly [isSpread: boolean, sourceOrName: unknown, value?: unknown];

/** @internal Join the final writable control winners to the baked control-site key. */
export function ssrSignalControlAttrs(sources: readonly SsrFormControlSource[]): string {
	const props = resolveFormControlSources(sources);
	const controls: Array<readonly [string, string, 'value' | 'checked']> = [];
	let ownerKey: string | undefined;
	const record = (value: unknown, channel: 'value' | 'checked'): void => {
		if (!isSsrSignalControlValue(value)) return;
		const documentKey = value.owner.documentOwner.scopeKey;
		if (ownerKey !== undefined && ownerKey !== documentKey) {
			throw new Error(formatServerError(68));
		}
		ownerKey = documentKey;
		controls.push([
			value.binding.scope === 'document' ? '' : value.owner.instanceKey,
			value.binding.nodeKey,
			channel,
		]);
	};
	record(props.value, 'value');
	record(props.checked, 'checked');
	if (controls.length === 0) return '';
	return (
		' ' + SIGNAL_CONTROL_ATTR + '="' + escapeAttr(JSON.stringify([1, ownerKey, controls])) + '"'
	);
}

interface ResolvedFormControlSources {
	value: unknown;
	defaultValue: unknown;
	checked: unknown;
	defaultChecked: unknown;
	multiple: unknown;
	hasValue: boolean;
	hasDefaultValue: boolean;
	hasMultiple: boolean;
}

/** Resolve source-ordered direct/spread form writers with JSX last-write wins. */
function resolveFormControlSources(
	sources: readonly SsrFormControlSource[],
): ResolvedFormControlSources {
	const resolved: ResolvedFormControlSources = {
		value: undefined,
		defaultValue: undefined,
		checked: undefined,
		defaultChecked: undefined,
		multiple: undefined,
		hasValue: false,
		hasDefaultValue: false,
		hasMultiple: false,
	};
	for (const [isSpread, sourceOrName, directValue] of sources) {
		if (isSpread) {
			const source = sourceOrName;
			if (source == null || (typeof source !== 'object' && typeof source !== 'function')) {
				continue;
			}
			for (const name of Object.keys(Object(source))) {
				const next = (source as Record<string, unknown>)[name];
				if (name === 'value') {
					resolved.hasValue = true;
					resolved.value = next;
				} else if (name === 'defaultValue') {
					resolved.hasDefaultValue = true;
					resolved.defaultValue = next;
				} else if (name === 'checked') resolved.checked = next;
				else if (name === 'defaultChecked') resolved.defaultChecked = next;
				else if (name === 'multiple') {
					resolved.hasMultiple = true;
					resolved.multiple = next;
				}
			}
			continue;
		}
		if (sourceOrName === 'value') {
			resolved.hasValue = true;
			resolved.value = directValue;
		} else if (sourceOrName === 'defaultValue') {
			resolved.hasDefaultValue = true;
			resolved.defaultValue = directValue;
		} else if (sourceOrName === 'checked') resolved.checked = directValue;
		else if (sourceOrName === 'defaultChecked') resolved.defaultChecked = directValue;
		else if (sourceOrName === 'multiple') {
			resolved.hasMultiple = true;
			resolved.multiple = directValue;
		}
	}
	return resolved;
}

/**
 * Controlled `<textarea>` content: escaped text + the leading-newline guard
 * (the parser eats a '\n' right after the opening tag — see ssrTextPre).
 * Mirrors the client's toControlledString (booleans/numbers stringify).
 */
export function ssrTextareaValue(v: unknown): string {
	v = unwrapSsrSignalControlValue(v);
	if (v == null) return '';
	const s = escapeHtml(typeof v === 'string' ? v : String(v));
	return s.charCodeAt(0) === 10 ? '\n' + s : s;
}

/**
 * Resolve direct and spread textarea value/defaultValue writers. A nullish
 * effective value is uncontrolled and leaves ordinary authored children in
 * place, matching the client helpers' no-op for null/undefined.
 */
export function ssrTextareaValueSources(
	sources: readonly SsrFormControlSource[],
): string | undefined {
	const props = resolveFormControlSources(sources);
	if (process.env.NODE_ENV !== 'production') {
		devValidateSsrFormProps('textarea', {
			value: unwrapSsrSignalControlValue(props.value),
			defaultValue: unwrapSsrSignalControlValue(props.defaultValue),
		});
	}
	const value = props.value ?? props.defaultValue;
	return value == null ? undefined : ssrTextareaValue(value);
}

/** Serialize one effective select `multiple` attribute across JSX sources. */
export function ssrSelectAttrs(sources: readonly SsrFormControlSource[]): string {
	const props = resolveFormControlSources(sources);
	return props.hasMultiple ? ssrAttr('multiple', props.multiple, 'select') : '';
}

// The active controlled-<select> scopes. A MODULE-LEVEL stack (not an SSRScope
// field): SSR rendering is a synchronous nested call tree, so the stack
// naturally survives component boundaries and @for bodies, and try/finally
// keeps it balanced across throws/suspensions.
interface SelectScope {
	single: string | null;
	multi: Set<string> | null;
}
const SELECT_STACK: SelectScope[] = [];

/**
 * Serialize a controlled `<select>`'s children under a projection scope:
 * every `<option>` rendered inside (compiled or de-opt, any nesting) consults
 * the innermost scope via ssrOption and marks itself ` selected` on match —
 * the server analogue of the client's projectSelectValue. `value` wins over
 * `defaultValue` (the client cascade). A no-match single select needs no
 * server work: the parser selects the first option natively, matching the
 * client's first-non-disabled fallback for the overwhelmingly common case.
 */
export function ssrSelectScope(
	value: unknown,
	defaultValue: unknown,
	multiple: unknown,
	children: () => string,
): string {
	value = unwrapSsrSignalControlValue(value);
	defaultValue = unwrapSsrSignalControlValue(defaultValue);
	if (process.env.NODE_ENV !== 'production') {
		devValidateSsrFormProps('select', { value, defaultValue, multiple });
	}
	const v = value != null ? value : defaultValue;
	let frame: SelectScope;
	if (v == null) {
		frame = { single: null, multi: null };
	} else if (multiple) {
		frame = Array.isArray(v)
			? { single: null, multi: new Set(v.map((x) => String(x))) }
			: { single: null, multi: null };
	} else {
		frame = Array.isArray(v) ? { single: null, multi: null } : { single: String(v), multi: null };
	}
	SELECT_STACK.push(frame);
	try {
		return children();
	} finally {
		SELECT_STACK.pop();
	}
}

/** Resolve spread/direct select props, then project the effective value. */
export function ssrSelectScopeSources(
	sources: readonly SsrFormControlSource[],
	children: () => string,
): string {
	const props = resolveFormControlSources(sources);
	return ssrSelectScope(props.value, props.defaultValue, props.multiple, children);
}

// Reverse escapeHtml for an option's TEXT content — the React fallback compare
// key when the option carries no `value` attribute. Only the entities
// escapeHtml produces (& < >) need reversing; order matters (&amp; last).
function unescapeOptionText(s: string): string {
	if (s.indexOf('&') === -1) return s;
	return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** Return the final raw option value from the same source set as ssrAttrs. */
export function ssrOptionValueSources(sources: readonly SsrAttributeSource[]): unknown {
	let value: unknown;
	for (const [isSpread, sourceOrName, directValue] of sources) {
		if (!isSpread) {
			if (sourceOrName === 'value') value = directValue;
			continue;
		}
		const source = sourceOrName;
		if (source == null || (typeof source !== 'object' && typeof source !== 'function')) {
			continue;
		}
		if (Object.prototype.propertyIsEnumerable.call(Object(source), 'value')) {
			value = (source as Record<string, unknown>)['value'];
		}
	}
	return value;
}

/**
 * Assemble one `<option>`: `attrs` are its serialized attributes (its value
 * attribute included when present), `content` its serialized children,
 * `value` the RAW value prop (undefined = none → the option's flattened text
 * is the compare key, per React). Returns a plain option when no controlled
 * select scope is active.
 */
export function ssrOption(
	value: unknown,
	attrs: string,
	content: string,
	complexAuthoredChildren = false,
): string {
	if (process.env.NODE_ENV !== 'production' && SSR_NESTING_WARNINGS !== null) {
		if (/(?:^|\s)selected(?:\s|=|$)/i.test(attrs)) {
			devValidateSsrFormProps('option', { value, selected: true });
		}
		if (value == null && complexAuthoredChildren) {
			devValidateSsrFormProps('option', { value }, {});
		}
	}
	return '<option' + attrs + ssrOptionSelected(value, content) + '>' + content + '</option>';
}

function ssrOptionSelected(value: unknown, content: string): string {
	if (SELECT_STACK.length === 0) return '';
	const scope = SELECT_STACK[SELECT_STACK.length - 1];
	if (scope.single === null && scope.multi === null) return '';
	let key: string;
	if (value != null) {
		key = String(value);
	} else {
		// Hydration comments do not contribute to an option's visible text.
		// Actual element markup still prevents the simple-text fallback.
		const text = content.indexOf('<') === -1 ? content : content.replace(/<!--[\s\S]*?-->/g, '');
		if (text.indexOf('<') !== -1) return '';
		key = unescapeOptionText(text);
	}
	if (scope.multi !== null) return scope.multi.has(key) ? ' selected' : '';
	return scope.single === key ? ' selected' : '';
}

// ---------------------------------------------------------------------------
// Render-phase state updates. React's server renderer PROCESSES a useState/
// useReducer dispatch fired while its own component is rendering: the update is
// queued and the body re-invokes until a pass fires no dispatch (Fizz's
// `didScheduleRenderPhaseUpdate` loop, capped at 25). Dispatches from anywhere
// else — after the pass, or from a different component — are inert, exactly like
// Fizz's `componentIdentity` gate. State lives only for the enclosing body
// invocation (a suspense retry pass re-initializes, as in Fizz).
//
// Hook records are keyed by the compiler-injected call-site slot plus a per-pass
// occurrence index (the client's slot-keyed model — hooks may sit behind
// conditions, so call ORDER can differ between passes but a slot cannot). A
// custom-hook body's slot-less calls key off the enclosing `withSlot` symbol,
// and plain slot-less calls fall back to bare call order — both disambiguated
// by the occurrence index.
// ---------------------------------------------------------------------------

interface HookRec {
	value: unknown;
	/** Actions queued by render-phase dispatches, folded by the NEXT pass's hook call. */
	queue: unknown[];
	/** Stable dispatch identity across the re-render passes (as on the client). */
	dispatch: (action: unknown) => void;
}
interface GetterHookRec extends HookRec {
	/** Value after every action scheduled during the current render pass. */
	pendingValue: unknown;
	/** Reducer from the currently executing pass, used by the synchronous getter view. */
	reducer: (state: unknown, action: unknown) => unknown;
	/** Allocated only for compiler-selected third-tuple consumers. */
	getter?: () => unknown;
}
interface LinkedHookRec<Source = unknown, Value = unknown> {
	source: Source;
	value: Value;
	pendingValue: Value;
	queue: Value[];
	valueEqual: (previous: Value, next: Value) => boolean;
	dispatch: (action: Value | ((previous: Value) => Value)) => void;
	getter?: () => Value;
}
interface MemoHookRec {
	value: unknown;
	deps: readonly unknown[];
}
interface RefHookRec {
	ref: { current: unknown };
}
interface LayoutSnapshotHookRec {
	snapshot: unknown;
}
interface NativeLocalHookRec {
	nativeValue: unknown;
}
type AnyHookRec =
	| HookRec
	| LinkedHookRec<any, any>
	| MemoHookRec
	| RefHookRec
	| LayoutSnapshotHookRec
	| NativeLocalHookRec;
type ServerHookSlot = symbol | string | number;

// Server twin of the client slot ABI. Modules reserve disjoint ranges for
// numeric base-hook identities and globally composable Symbol descriptions.
let nextHookSlot = 0;
export function hookSlots(count: number): number {
	const base = nextHookSlot;
	nextHookSlot += count;
	return base;
}

interface HookPass {
	/** Slot → occurrence-indexed records, persisting across this body's passes.
	 * Allocated on first hook use — most presentational bodies never call one. */
	hooks: Map<ServerHookSlot, AnyHookRec[]> | null;
	/** Per-pass occurrence counters (fresh each pass, like Frame.occ). */
	occ: Map<ServerHookSlot, number> | null;
	/** A dispatch fired during the current pass → re-invoke the body. */
	update: boolean;
}
// The hook pass of the INNERMOST component body currently executing. Installed /
// restored synchronously around each body invocation, so a captured dispatch can
// tell "my component, mid-render" (queue) from anything else (inert).
let HOOK_PASS: HookPass | null = null;

// Whether the executing body dispatched a render-phase update, so its pass is
// discarded and replays from the settled state (replayUpdatedComponentBody).
// Its child components and boundaries do not render meanwhile, as Fizz renders
// children only after a body settles and the client's slots wait for the
// replay: React's server runs no catch arm, so a child's throw from discarded
// state would fail the render, or a Suspense boundary would report it.
function inDiscardedPass(): boolean {
	return HOOK_PASS !== null && HOOK_PASS.update;
}
// Custom-hook call-site path. A base hook reached through withSlot combines
// every enclosing custom-hook boundary with its own compiler site. This mirrors
// the client runtime: two calls to the same custom hook stay independent even
// when a conditional render-phase retry changes their occurrence order.
const HOOK_SLOT_PATH: ServerHookSlot[] = [];
// Key for slot-less hook calls outside any withSlot (plain call-order keying).
const NO_SLOT = '@state';
/** @internal Server twin of the client's signal-aware custom-hook call sites. */
export const signalHookSite = /* @__PURE__ */ createSignalHookSites(HOOK_SLOT_PATH);

function resolveHookSlot(slot: unknown): ServerHookSlot {
	const own: ServerHookSlot | undefined =
		typeof slot === 'symbol' || typeof slot === 'string' || typeof slot === 'number'
			? slot
			: undefined;
	const depth = HOOK_SLOT_PATH.length;
	if (depth === 0) return own ?? NO_SLOT;
	if (own === undefined && depth === 1) return HOOK_SLOT_PATH[0];

	return resolveHookPath(HOOK_SLOT_PATH, own, false, true);
}

// React's cap (and message shape): a dispatch that fires unconditionally during
// render never converges — fail loudly instead of hanging the render.
const MAX_RENDER_PHASE_PASSES = 25;

function basicStateReducer(s: unknown, a: unknown): unknown {
	return typeof a === 'function' ? (a as (v: unknown) => unknown)(s) : a;
}

// Keep the renderer's reference to the shared host so hooks do not need a
// global lookup or an async storage read. A nested pass can call hooks again.
let renderCacheContext: (typeof cacheHost)[typeof CACHE_CONTEXT];

function checkCachedHook(): void {
	if ((renderCacheContext ?? cacheHost[CACHE_CONTEXT])?.inCachedCall)
		throw new Error(formatServerError(377));
}

function hookPosition(slot: unknown): {
	hp: HookPass;
	list: AnyHookRec[];
	index: number;
} | null {
	checkCachedHook();
	const hp = HOOK_PASS;
	if (hp === null) return null;
	const key = resolveHookSlot(slot);
	const occ = (hp.occ ??= new Map());
	const index = occ.get(key) ?? 0;
	occ.set(key, index + 1);
	const hooks = (hp.hooks ??= new Map());
	let list = hooks.get(key);
	if (list === undefined) hooks.set(key, (list = []));
	return { hp, list, index };
}

/** @internal Server local hooks live only for this synchronous rendering pass. */
export function nativeLocalHook<T>(
	name: string,
	initialize: () => T,
	dispose: (value: T) => void,
	slot?: ServerHookSlot,
): T {
	if (CURRENT_SCOPE === null || HOOK_PASS === null) throw new Error(formatServerError(59, name));
	const { list, index } = hookPosition(slot)!;
	let record = list[index] as NativeLocalHookRec | undefined;
	if (record === undefined) {
		const value = initialize();
		list[index] = record = { nativeValue: value };
		(NATIVE_LOCAL_HOOK_DISPOSES ??= []).push(() => dispose(value));
	}
	return record.nativeValue as T;
}

// The shared useState/useReducer server cell. Getter-free hooks keep Fizz's lean
// queue: the next pass folds actions with that pass's reducer. Getter-enabled
// hooks additionally fold each action into `pendingValue` immediately so index 2
// sees scheduled state synchronously. The next pass adopts that eager result when
// the reducer is unchanged (so a functional updater/reducer runs only once), but
// replays the queue when the current render supplies a different reducer, matching
// React's current-reducer semantics.
function stateHook<S, A>(
	reducer: (s: S, a: A) => S,
	create: () => S,
	slot: unknown,
	withGetter = false,
): [S, (action: A) => void, (() => S)?] {
	const position = hookPosition(slot);
	// Defensive: a hook invoked outside any component body — single-pass shape.
	if (position === null) {
		const value = create();
		return withGetter ? [value, NOOP, () => value] : [value, NOOP];
	}
	const { hp, list, index: n } = position;
	let rec = list[n] as HookRec | undefined;
	if (rec === undefined) {
		const value = create();
		if (withGetter) {
			const r: GetterHookRec = {
				value,
				pendingValue: value,
				queue: [],
				reducer: reducer as (state: unknown, action: unknown) => unknown,
				dispatch: (action: unknown): void => {
					// Only while OUR body is the one rendering (Fizz's componentIdentity
					// gate) — a dispatch invoked after the pass, or from a descendant's
					// render, is inert on the server.
					if (hp !== HOOK_PASS) return;
					r.queue.push(action);
					// The compiler-selected third tuple member observes the latest
					// scheduled value before the bounded re-render pass commits it.
					r.pendingValue = r.reducer(r.pendingValue, action);
					hp.update = true;
				},
			};
			list[n] = rec = r;
		} else {
			const r: HookRec = {
				value,
				queue: [],
				dispatch: (action: unknown): void => {
					if (hp !== HOOK_PASS) return;
					r.queue.push(action);
					hp.update = true;
				},
			};
			list[n] = rec = r;
		}
	} else if (rec.queue.length > 0) {
		if (withGetter) {
			const getterRec = rec as GetterHookRec;
			if (getterRec.reducer === reducer) {
				rec.value = getterRec.pendingValue;
			} else {
				let value = rec.value as S;
				const queue = rec.queue;
				for (let i = 0; i < queue.length; i++) value = reducer(value, queue[i] as A);
				rec.value = value;
				getterRec.pendingValue = value;
			}
			rec.queue = [];
		} else {
			let value = rec.value as S;
			const queue = rec.queue;
			for (let i = 0; i < queue.length; i++) value = reducer(value, queue[i] as A);
			rec.queue = [];
			rec.value = value;
		}
	}
	if (!withGetter) return [rec.value as S, rec.dispatch as (action: A) => void];
	const getterRec = rec as GetterHookRec;
	getterRec.reducer = reducer as (state: unknown, action: unknown) => unknown;
	const getter = (getterRec.getter ??= () => getterRec.pendingValue) as () => S;
	return [rec.value as S, rec.dispatch as (action: A) => void, getter];
}

// Keep the large retry snapshot off the recursive component-call stack. Fizz
// supports very deep trees; retaining dozens of snapshot locals in
// invokeComponentBody's live frame would exhaust the JavaScript stack first.
// Replay snapshots copy ambient collections so a discarded pass can be rewound,
// yet in the common case every source is empty — share immutable empties rather
// than allocate a private copy per component invocation. Every consumer only
// iterates or re-copies them, and null remains the distinct "source absent"
// state (absent skips the restore; empty still clears what a discarded pass
// added). The list is frozen so an accidental write fails loudly instead of
// leaking state into an unrelated snapshot; nothing mutates the maps or sets.
// Bundlers cannot prove `Object.freeze` pure, so the annotation lets a server
// bundle without replay snapshots drop the list.
const EMPTY_SNAPSHOT_MAP: Map<never, never> = new Map<never, never>();
const EMPTY_SNAPSHOT_SET: Set<never> = new Set<never>();
const EMPTY_SNAPSHOT_LIST = /* @__PURE__ */ Object.freeze([]) as never[];

function snapshotMap<K, V>(map: Map<K, V> | null | undefined): Map<K, V> | null {
	return map == null ? null : map.size === 0 ? EMPTY_SNAPSHOT_MAP : new Map(map);
}
function snapshotSet<T>(set: Set<T> | null | undefined): Set<T> | null {
	return set == null ? null : set.size === 0 ? EMPTY_SNAPSHOT_SET : new Set(set);
}
function snapshotList<T>(list: readonly T[] | null | undefined): T[] {
	return list == null || list.length === 0 ? EMPTY_SNAPSHOT_LIST : list.slice();
}
// A populated collector often stays unchanged across hundreds of components.
// Its pristine replay copy is shared until a write invalidates it; snapshots
// already held by ancestor components keep the old copy for repeated rewinds.
// These caches belong to pass-local collectors, so nested renders and completed
// requests cannot share resources or retain each other's snapshots. Empty
// collectors still use the shared empties without allocating a memo record.
function snapshotStyles(css: StyleCollector | null): Map<string, InjectedStyle> | null {
	if (css === null || css.size === 0) return snapshotMap(css);
	return (css.replay ??= snapshotMap(css)!);
}
const EMPTY_HEAD_REPLAY: HeadReplayCollections = {
	hints: EMPTY_SNAPSHOT_SET,
	sheets: null,
	hintHtml: null,
	preloadXfer: null,
};
function snapshotHeadCollections(head: HeadBuffer | null): HeadReplayCollections | null {
	if (head === null) return null;
	if (head.replay !== null) return head.replay;
	if (
		head.hints.size === 0 &&
		head.sheets === null &&
		head.hintHtml === null &&
		head.preloadXfer === null
	)
		return EMPTY_HEAD_REPLAY;
	return (head.replay = {
		hints: snapshotSet(head.hints)!,
		sheets: snapshotMap(head.sheets),
		hintHtml: snapshotMap(head.hintHtml),
		preloadXfer: snapshotMap(head.preloadXfer),
	});
}
function snapshotVtStack(): Array<{ candidate: VtSsrCandidate; consumed: boolean }> {
	return VT_SSR_STACK.length === 0
		? EMPTY_SNAPSHOT_LIST
		: VT_SSR_STACK.map((candidate) => ({ candidate, consumed: candidate.consumed }));
}
function snapshotScopedCounts(counts: ScopedCounts | null | undefined): ScopedCounts | null {
	if (counts == null || typeof counts === 'string') return counts ?? null;
	if (Array.isArray(counts)) {
		return counts.length === 0 ? EMPTY_SNAPSHOT_LIST : counts.slice();
	}
	return snapshotMap(counts);
}
function restoreScopedCounts(snapshot: ScopedCounts | null): ScopedCounts | null {
	if (snapshot === null || typeof snapshot === 'string') return snapshot;
	// Copy, never alias: the live list mutates in place, and a snapshot must
	// restore identically on every retry that rewinds to it.
	return Array.isArray(snapshot) ? snapshot.slice() : new Map(snapshot);
}

function captureComponentReplayState(scope: SSRScope, frame: Frame | null) {
	const css = CSS;
	const head = HEAD;
	const headCollections = snapshotHeadCollections(head);
	const serial = SERIAL;
	const susp = SUSPENDED;
	const jobs = DEFERRED;
	const stream = STREAM;
	return {
		id: ID_COUNTER,
		native: NATIVE_READ_COLLECTOR?.checkpoint() ?? null,
		nativeReads: NATIVE_SERVER_READS,
		nativeReadCount: NATIVE_SERVER_READS?.reads.size ?? 0,
		nativeMixed: NATIVE_SERVER_READS?.mixed ?? false,
		nativeFailures: NATIVE_SERVER_FAILURES,
		css,
		cssEntries: snapshotStyles(css),
		head,
		headLength: head !== null ? head.html.length : 0,
		headCharsetLength: head !== null ? head.charset.length : 0,
		headViewportLength: head !== null ? head.viewport.length : 0,
		headHints: headCollections?.hints ?? null,
		headSheets: headCollections?.sheets ?? null,
		headHintHtml: headCollections?.hintHtml ?? null,
		headXfer: headCollections?.preloadXfer ?? null,
		serial,
		serialLength: serial !== null ? serial.length : 0,
		susp,
		suspLength: susp !== null ? susp.length : 0,
		jobs,
		jobsLength: jobs !== null ? jobs.length : 0,
		context: scope.$$ctxValues,
		vtTrySeq: VT_SSR_TRY_SEQ,
		vtHasCandidates: VT_SSR_HAS_CANDIDATES,
		vtStack: snapshotVtStack(),
		stream,
		streamNextId: stream?.nextId ?? 0,
		streamActiveTryKeysLength: stream?.activeTryKeys.length ?? 0,
		streamActiveOwnerKeysLength: stream?.activeOwnerKeys.length ?? 0,
		streamPassBoundaryCount: stream?.activePassBoundaryKeys?.size ?? 0,
		asyncScope: ASYNC_SCOPE,
		streamReplayCheckpoint: stream?.replay?.length ?? 0,
		frameDeferred: frame?.deferred ?? false,
		frameNextChild: frame?.nextChild ?? 0,
		frameScopedChildren: snapshotScopedCounts(frame?.scopedChildren),
		frameOccurrences: snapshotScopedCounts(frame?.occ),
	};
}

function rewindComponentReplayState(
	snapshot: ReturnType<typeof captureComponentReplayState>,
	scope: SSRScope,
	frame: Frame | null,
): void {
	ID_COUNTER = snapshot.id;
	if (snapshot.native !== null) NATIVE_READ_COLLECTOR!.rewind(snapshot.native);
	NATIVE_SERVER_READS = snapshot.nativeReads;
	NATIVE_READ_COLLECTOR?.rewindReads(
		NATIVE_SERVER_READS,
		snapshot.nativeReadCount,
		snapshot.nativeMixed,
	);
	NATIVE_SERVER_FAILURES = snapshot.nativeFailures;
	ASYNC_SCOPE = snapshot.asyncScope;
	if (snapshot.css !== null && snapshot.cssEntries !== null) {
		snapshot.css.replay = null;
		snapshot.css.clear();
		for (const [hash, sheet] of snapshot.cssEntries) snapshot.css.set(hash, sheet);
	}
	if (snapshot.head !== null && snapshot.headHints !== null) {
		snapshot.head.replay = null;
		snapshot.head.html = snapshot.head.html.slice(0, snapshot.headLength);
		snapshot.head.charset = snapshot.head.charset.slice(0, snapshot.headCharsetLength);
		snapshot.head.viewport = snapshot.head.viewport.slice(0, snapshot.headViewportLength);
		snapshot.head.hints.clear();
		for (const key of snapshot.headHints) snapshot.head.hints.add(key);
		if (snapshot.headSheets === null) snapshot.head.sheets = null;
		else {
			// Restore INTO a live map (the snapshot map itself stays pristine so a
			// second rewind from the same snapshot restores identically).
			const sheets = (snapshot.head.sheets ??= new Map());
			sheets.clear();
			for (const [href, entry] of snapshot.headSheets) sheets.set(href, entry);
		}
		if (snapshot.headHintHtml === null) snapshot.head.hintHtml = null;
		else {
			const hintHtml = (snapshot.head.hintHtml ??= new Map());
			hintHtml.clear();
			for (const [k, v] of snapshot.headHintHtml) hintHtml.set(k, v);
		}
		if (snapshot.headXfer === null) snapshot.head.preloadXfer = null;
		else {
			const xfer = (snapshot.head.preloadXfer ??= new Map());
			xfer.clear();
			for (const [k, v] of snapshot.headXfer) xfer.set(k, v);
		}
	}
	if (snapshot.serial !== null) snapshot.serial.length = snapshot.serialLength;
	if (snapshot.susp !== null) snapshot.susp.length = snapshot.suspLength;
	if (snapshot.jobs !== null) snapshot.jobs.length = snapshot.jobsLength;
	VT_SSR_TRY_SEQ = snapshot.vtTrySeq;
	VT_SSR_HAS_CANDIDATES = snapshot.vtHasCandidates;
	// Memoized HTML can survive a render-phase retry. Retain the conservative
	// raw-HTML requirement for this pass even when other output is discarded.
	VT_SSR_STACK.length = 0;
	for (const entry of snapshot.vtStack) {
		entry.candidate.consumed = entry.consumed;
		VT_SSR_STACK.push(entry.candidate);
	}
	const stream = snapshot.stream;
	if (stream !== null) {
		stream.nextId = snapshot.streamNextId;
		if (stream.activePassBoundaryKeys !== null) {
			// Discovery only appends during a pass. Trim the discarded suffix on
			// the rare retry instead of copying the growing set for every component.
			let index = 0;
			for (const key of stream.activePassBoundaryKeys) {
				if (index++ >= snapshot.streamPassBoundaryCount) stream.activePassBoundaryKeys.delete(key);
			}
		}
		stream.activeTryKeys.length = snapshot.streamActiveTryKeysLength;
		stream.activeOwnerKeys.length = snapshot.streamActiveOwnerKeysLength;
		rewindStreamBoundaryReplay(stream, snapshot.streamReplayCheckpoint);
	}
	scope.$$ctxValues = snapshot.context;
	if (frame !== null) {
		frame.deferred = snapshot.frameDeferred;
		frame.nextChild = snapshot.frameNextChild;
		frame.scopedChildren = restoreScopedCounts(snapshot.frameScopedChildren);
		frame.occ = restoreScopedCounts(snapshot.frameOccurrences);
	}
}

// Invoke a component body, re-invoking while render-phase dispatches fired
// (bounded). Each retry REWINDS everything the discarded pass emitted into the
// ambient pass state — useId numbering, suspense seed order/registrations,
// discovery jobs, head/resource hints, scoped CSS, streaming-boundary state,
// ViewTransition candidates, and frame counters — so the pass that converges is
// byte-identical to a single pass rendered directly with the settled state. A
// suspension or real error propagates as before (the discarded updates die with
// the pass; the suspense retry re-runs the initializers, exactly like Fizz).
function replayUpdatedComponentBody(
	comp: ServerComponent,
	props: any,
	scope: SSRScope,
	frame: Frame | null,
	hp: HookPass,
	snapshot: ReturnType<typeof captureComponentReplayState>,
	warmPlanCheckpoint: number,
): unknown {
	let passes = 1;
	let out: unknown;
	do {
		if (++passes > MAX_RENDER_PHASE_PASSES) {
			throw new Error(formatServerError(9));
		}
		hp.update = false;
		hp.occ = null;
		rewindComponentReplayState(snapshot, scope, frame);
		ACTIVE_PU_WARM_PLANS.length = warmPlanCheckpoint;
		out = invokeServerSignalComponent(comp, props, scope, serverSignalOwner(frame));
	} while (hp.update);
	return out;
}

type ServerSignalIdentityToken = string | { value: object | symbol; position?: number | undefined };

interface ServerOpaqueSignalKeys {
	ids: Map<string, number>;
	used: Set<number>;
	next: number;
}

function signalIdentityToken(value: unknown, position?: number): ServerSignalIdentityToken {
	if (value === null) return 'null';
	const kind = typeof value;
	return kind === 'string' || kind === 'number' || kind === 'bigint' || kind === 'boolean'
		? kind.charCodeAt(0).toString(36) + ':' + String(value)
		: kind === 'undefined'
			? 'u:'
			: { value: value as object | symbol, position };
}

function signalIdentityKey(
	token: ServerSignalIdentityToken,
	base: string,
	site: string | undefined,
	parents: readonly string[],
	componentKey: boolean,
): string {
	if (typeof token === 'string') return token;
	const resolved = RESOLVED!;
	const namespace = base + JSON.stringify([site ?? 'legacy', parents, componentKey]);
	const namespaces = (resolved.signalIdentityKeys ??= new Map());
	let keys = namespaces.get(namespace);
	if (keys === undefined) {
		keys = { ids: new Map(), used: new Set(), next: 0 };
		namespaces.set(namespace, keys);
	}
	// The request's async identity already aliases fresh object keys to their
	// lexical position across retries. Keep that alias without sharing its id
	// allocator with the client/server signal namespace.
	const value = asyncIdentityKey(token.value, false);
	let id = keys.ids.get(value);
	if (id === undefined) {
		id = token.position;
		if (id === undefined || keys.used.has(id)) {
			while (keys.used.has(keys.next)) keys.next++;
			id = keys.next++;
		}
		keys.used.add(id);
		keys.ids.set(value, id);
	}
	return 'o:' + id.toString(36);
}

function serverSignalSegmentKey(
	base: string,
	invocationSite: string | undefined,
	listKeys: ServerSignalListKeys | null,
	key: unknown,
): string {
	const tokens = resolveServerSignalListKeys(listKeys);
	let itemKeys = tokens as readonly string[];
	for (const token of tokens) {
		if (typeof token === 'string') continue;
		const values: string[] = [];
		for (const entry of tokens) {
			values.push(signalIdentityKey(entry, base, invocationSite, values, false));
		}
		itemKeys = values;
		break;
	}
	return (
		base +
		JSON.stringify([
			invocationSite ?? 'legacy',
			itemKeys,
			key != null
				? signalIdentityKey(signalIdentityToken(key), base, invocationSite, itemKeys, true)
				: '',
		])
	);
}

function serverStructuralSignalInstanceKey(
	invocationSite: string | undefined,
	key: unknown,
): string {
	// Match the client's concatenated JSON segments without re-escaping the
	// complete ancestor path at every component invocation.
	return serverSignalSegmentKey(
		resolveServerSignalInstanceKey(SIGNAL_COMPONENT_INSTANCE_KEY),
		invocationSite,
		SIGNAL_LIST_KEYS,
		key,
	);
}

function resolveServerSignalListKeys(
	keys: ServerSignalListKeys | null,
): readonly ServerSignalIdentityToken[] {
	if (keys === null) return EMPTY_SIGNAL_LIST_KEYS;
	if (keys.values !== null) return keys.values;
	const pending: ServerSignalListKeys[] = [];
	let parent: ServerSignalListKeys | null = keys;
	while (parent !== null && parent.values === null) {
		pending.push(parent);
		parent = parent.parent;
	}
	let values: readonly ServerSignalIdentityToken[] = parent?.values ?? EMPTY_SIGNAL_LIST_KEYS;
	for (let index = pending.length - 1; index >= 0; index--) {
		const entry = pending[index]!;
		values = [
			...values,
			signalIdentityToken(entry.mapped ? 'k' + String(entry.key) : entry.key, entry.position),
		];
		entry.values = values;
	}
	return values;
}

function resolveServerSignalInstanceKey(identity: ServerSignalInstanceKey): string {
	if (typeof identity === 'string') return identity;
	if (identity.signalInstanceKey !== undefined) return identity.signalInstanceKey;
	// A first read can occur at the bottom of an already-deep component stack.
	// Materialize ancestors iteratively, without adding another recursive stack.
	const pending: Frame[] = [];
	while (typeof identity !== 'string') {
		if (identity.signalInstanceKey !== undefined) {
			identity = identity.signalInstanceKey;
			break;
		}
		pending.push(identity);
		identity = identity.signalParentKey!;
	}
	for (let index = pending.length - 1; index >= 0; index--) {
		const frame = pending[index]!;
		identity = serverSignalSegmentKey(
			identity,
			frame.signalInvocationSite,
			frame.signalListKeys ?? null,
			frame.signalKey,
		);
		frame.signalInstanceKey = identity;
	}
	return identity;
}

function serverSignalOwner(
	_frame: Frame | null,
	rowInstanceKey?: string,
	enclosingKeys?: ServerSignalListKeys | null,
	enclosingOwner?: SignalRendererOwnerIdentity,
): SignalRendererOwnerIdentity | undefined {
	// An async continuation can compose cached compiled HTML outside a render pass.
	// Only an active pass may assign a request-owned signal instance.
	const resolved = RESOLVED;
	if (resolved !== null && SERVER_SIGNAL_BINDINGS_ENABLED && resolved.signalOwner === undefined) {
		ensureServerSignalOwner();
	}
	if (
		resolved === null ||
		resolved.signalOwner === undefined ||
		resolved.signalInstances === undefined
	)
		return;
	// The first opaque handle can activate bindings inside a potential-only row.
	// Its lazy owner must match the owner entered on subsequent discovery passes.
	if (rowInstanceKey === undefined && SIGNAL_LIST_KEYS?.signalSite !== undefined) {
		rowInstanceKey = serverStructuralSignalInstanceKey(SIGNAL_LIST_KEYS.signalSite, undefined);
		enclosingKeys = SIGNAL_LIST_KEYS.parent;
	}
	const instanceKey =
		(rowInstanceKey ?? resolveServerSignalInstanceKey(SIGNAL_COMPONENT_INSTANCE_KEY)) ||
		JSON.stringify([SIGNAL_INSTANCE_PREFIX, 'root']);
	let owner = resolved.signalInstances.get(instanceKey);
	if (owner === undefined) {
		const identity: {
			scopeKey: string;
			documentOwner: SignalOwner;
			instanceOwner: object;
			instanceKey: string;
			enclosingOwner?: SignalRendererOwnerIdentity | undefined;
		} = {
			scopeKey: resolved.signalOwner.scopeKey,
			documentOwner: resolved.signalOwner,
			instanceOwner: Object.freeze({}),
			instanceKey,
		};
		if (enclosingOwner !== undefined) identity.enclosingOwner = enclosingOwner;
		else if (rowInstanceKey !== undefined && enclosingKeys !== undefined) {
			// Match the client: an inline row records the owner it renders inside,
			// so captured handles from that owner do not start a request per row.
			// Server arms already render in their component's owner.
			const rowKeys = SIGNAL_LIST_KEYS;
			SIGNAL_LIST_KEYS = enclosingKeys;
			try {
				identity.enclosingOwner = serverSignalOwner(_frame);
			} finally {
				SIGNAL_LIST_KEYS = rowKeys;
			}
		}
		owner = Object.freeze(identity);
		resolved.signalInstances.set(instanceKey, owner);
	}
	return owner;
}

function ensureServerSignalOwner(): void {
	const resolved = RESOLVED!;
	if (resolved.signalOwner !== undefined && resolved.signalInstances !== undefined) return;
	const ambient = currentSignalOwner();
	resolved.signalOwner =
		ambient === null
			? Object.freeze({ scopeKey: 'octane:document' })
			: isRendererSignalOwner(ambient)
				? ambient.documentOwner
				: ambient;
	resolved.ownedSignalOwner = ambient === null;
	resolved.signalInstances = new Map();
}

function invokeServerSignalComponent(
	comp: ServerComponent,
	props: any,
	scope: SSRScope,
	owner: SignalRendererOwnerIdentity | undefined,
): unknown {
	if (owner === undefined) return comp(props ?? {}, scope, undefined);
	const invoke = () => {
		const previous = SERVER_SIGNAL_OWNER_ACTIVE;
		SERVER_SIGNAL_OWNER_ACTIVE = true;
		try {
			return comp(props ?? {}, scope, undefined);
		} finally {
			SERVER_SIGNAL_OWNER_ACTIVE = previous;
		}
	};
	const injection = (RESOLVED?.resourceOptions as StreamOptions | undefined)?.injection;
	const observe = injection?.observeSignalAttempt;
	return runWithSignalOwner(owner, () =>
		observe === undefined
			? invoke()
			: runWithServerSignalQueryAttemptObserver(
					owner,
					(attempt) => observe(attempt, captureSignalOwner(owner)),
					injection!.createSignalAttemptObservations!,
					invoke,
				),
	);
}

function invokeComponentBody(
	comp: ServerComponent,
	props: any,
	scope: SSRScope,
	frame: Frame | null,
): unknown {
	const prevHP = HOOK_PASS;
	const hp: HookPass = { hooks: null, occ: null, update: false };
	const snapshot = captureComponentReplayState(scope, frame);
	const warmPlanCheckpoint = ACTIVE_PU_WARM_PLANS.length;
	HOOK_PASS = hp;
	try {
		ACTIVE_PU_WARM_PLANS.length = warmPlanCheckpoint;
		let out: unknown = invokeServerSignalComponent(comp, props, scope, serverSignalOwner(frame));
		if (hp.update) {
			out = replayUpdatedComponentBody(comp, props, scope, frame, hp, snapshot, warmPlanCheckpoint);
		}
		return out;
	} catch (error) {
		throw normalizeThrownServerThenable(error);
	} finally {
		ACTIVE_PU_WARM_PLANS.length = warmPlanCheckpoint;
		HOOK_PASS = prevHP;
	}
}

/**
 * One component call: the render state it restores when it exits, then its own
 * bookkeeping. Server rendering recurses once per nested component, and a
 * process's first render runs in the interpreter, where every local and every
 * argument a function passes takes a slot in its stack frame. Compiled code
 * runs ssrEnterComponent to completion and passes its call to
 * ssrRenderComponent, which stays on the stack while the component's children
 * render, so the call keeps this state on one object instead of in that frame.
 * The frames each nesting level keeps bound how deeply a cold render can nest.
 */
function captureServerComponentContext(
	frame: Frame,
	inherit: boolean | 2 | undefined,
	bindingMarker: string | undefined,
	rendererListKeys: ServerSignalListKeys | null | undefined,
	enclosingOwner: SignalRendererOwnerIdentity | undefined,
	compiledOnly: true | undefined,
) {
	return {
		scope: CURRENT_SCOPE,
		frame: FRAME,
		comp: CURRENT_COMP,
		props: CURRENT_PROPS,
		parent: CURRENT_PARENT_SCOPE,
		asyncScope: ASYNC_SCOPE,
		signalInstance: SIGNAL_COMPONENT_INSTANCE_KEY,
		signalOwnerActive: SERVER_SIGNAL_OWNER_ACTIVE,
		signalControl: SIGNAL_CONTROL_SITE,
		signalListKeys: SIGNAL_LIST_KEYS,
		returnInRange: RETURN_IN_RANGE,
		hookPass: HOOK_PASS,
		bodyFrame: frame,
		// Every component gets an independent replay boundary. A body with no
		// syntactic calls can still execute user code through a getter, Proxy, or
		// coercion; that code may call hooks or schedule render-phase updates.
		bodyHookPass: { hooks: null, occ: null, update: false } as HookPass,
		replaySnapshot: null as ReturnType<typeof captureComponentReplayState> | null,
		// The warm-plan length to restore with the hook pass; -1 once restored.
		warmPlanCheckpoint: -1,
		nativeToken: -1,
		nativeCompleted: false,
		inherit,
		bindingMarker,
		rendererListKeys,
		enclosingOwner,
		compiledOnly,
		owner: undefined as SignalRendererOwnerIdentity | undefined,
		previousOwner: undefined as SignalOwner | null | undefined,
	};
}

type ComponentCall = ReturnType<typeof captureServerComponentContext>;

/**
 * Whether a range bounds the rendering component's output: its own frame, its
 * returning component's range, or for an M3 call its parent's. The client's
 * return slot borrows that range, so the component's returned value renders
 * directly inside it. A root component's output has none.
 */
let RETURN_IN_RANGE = false;

// Install a component body under an explicit frame as the innermost component,
// so a suspending use() inside it captures it as a discovery job.
function enterComponentFrame(
	comp: ServerComponent,
	props: any,
	parent: SSRScope | null,
	frame: Frame,
	// M3 inherit-range (docs/comment-marker-elision-plan.md): the call site is
	// the sole root of its parent's `@{}` body, whose own pair already bounds
	// this output — skip the frame's `<!--[-->…<!--]-->` wrap. The FRAME itself
	// is still created (use() path keys / seed order unchanged); the client's
	// componentSlot(inherit) borrows the parent range instead of adopting.
	// 2: the call is a returned value, and its component's range bounds it.
	inherit: boolean | 2 | undefined,
	instanceKey: ServerSignalInstanceKey | undefined,
	bindingMarker: string | undefined,
	// A fragment renderer's frame continues the list keys pending at its call
	// site; `undefined` starts a component's own list scope.
	rendererListKeys: ServerSignalListKeys | null | undefined,
	// The owner a template block renders inside (see TEMPLATE_INVOCATION_SITE).
	enclosingOwner: SignalRendererOwnerIdentity | undefined,
	compiledOnly: true | undefined,
): ComponentCall {
	const call = captureServerComponentContext(
		frame,
		inherit,
		bindingMarker,
		rendererListKeys,
		enclosingOwner,
		compiledOnly,
	);
	const parentScope = parent ?? call.scope;
	const scope = ssrScope(parentScope);
	CURRENT_SCOPE = scope;
	FRAME = frame;
	CURRENT_COMP = comp;
	CURRENT_PROPS = props;
	CURRENT_PARENT_SCOPE = parentScope;
	ASYNC_SCOPE = frame.asyncScope;
	RETURN_IN_RANGE = MARKERS && (inherit !== true || RETURN_IN_RANGE);
	if (instanceKey !== undefined) SIGNAL_COMPONENT_INSTANCE_KEY = instanceKey;
	SIGNAL_CONTROL_SITE = '';
	SIGNAL_LIST_KEYS = rendererListKeys ?? null;
	if (NATIVE_READ_COLLECTOR !== null) call.nativeToken = beginActiveNativeReadScope(scope);
	call.replaySnapshot = captureComponentReplayState(scope, frame);
	call.warmPlanCheckpoint = ACTIVE_PU_WARM_PLANS.length;
	HOOK_PASS = call.bodyHookPass;
	return call;
}

/**
 * Compiler ABI: render the call ssrEnterComponent returned. The output shape is
 * byte-identical to a bare invocation: the body's HTML wrapped in one hydration
 * block range. The first pass runs directly in this frame; signal owners and
 * render-phase retries are uncommon, so their work runs in separate calls.
 */
export function ssrRenderComponent(call: ComponentCall | string): string {
	// A host tag rendered during setup, or the pass is being discarded.
	if (typeof call === 'string') return call;
	let html: string;
	try {
		let out: unknown;
		if (enterComponentSignalOwner(call)) {
			out = CURRENT_COMP!(CURRENT_PROPS ?? {}, CURRENT_SCOPE!, undefined);
		} else {
			out = invokeServerSignalComponent(CURRENT_COMP!, CURRENT_PROPS, CURRENT_SCOPE!, call.owner);
		}
		if (call.previousOwner !== undefined) leaveComponentSignalOwner(call);
		if (call.bodyHookPass.update) out = replayComponentCall(call);
		leaveComponentHookPass(call);
		// The compiled body normally returns its HTML string, but a component that
		// early-returns non-template JSX (the de-opt path — e.g. a `.tsx` `if (…)
		// return <div/>`) returns a `createElement` DESCRIPTOR / array / primitive
		// instead, mirroring the client where such a return flows through the block's
		// childSlot. Normalize it the same way (ssrChild = the server childSlot), or it
		// would stringify to `[object Object]`. A returned element renders from
		// this frame, so a createElement tree keeps one less frame per level.
		const inner = call.compiledOnly
			? checkedCompiledOutput(out)
			: call.owner === undefined && out !== null && typeof out === 'object' && !(SERVER_HTML in out)
				? ssrChild(out, CURRENT_SCOPE!, true)
				: serverComponentOutput(out, CURRENT_SCOPE!, call.owner, true);
		call.nativeCompleted = true;
		html = wrapComponentHtml(call, out, inner);
	} catch (error) {
		const thrown = normalizeThrownServerThenable(error);
		exitComponentFrame(call);
		throw thrown;
	}
	exitComponentFrame(call);
	return html;
}

/** Whether the body can run directly, outside invokeServerSignalComponent. */
function enterComponentSignalOwner(call: ComponentCall): boolean {
	const owner = serverSignalOwner(FRAME, undefined, undefined, call.enclosingOwner);
	call.owner = owner;
	if (owner === undefined) return true;
	if (
		(RESOLVED?.resourceOptions as StreamOptions | undefined)?.injection?.observeSignalAttempt !==
		undefined
	)
		return false;
	const previousOwner = enterSynchronousSignalOwner(owner);
	if (previousOwner === undefined) return false;
	call.previousOwner = previousOwner;
	SERVER_SIGNAL_OWNER_ACTIVE = true;
	return true;
}

function leaveComponentSignalOwner(call: ComponentCall): void {
	SERVER_SIGNAL_OWNER_ACTIVE = call.signalOwnerActive;
	restoreSynchronousSignalOwner(call.previousOwner!);
	call.previousOwner = undefined;
}

function replayComponentCall(call: ComponentCall): unknown {
	return replayUpdatedComponentBody(
		CURRENT_COMP!,
		CURRENT_PROPS,
		CURRENT_SCOPE!,
		call.bodyFrame,
		call.bodyHookPass,
		call.replaySnapshot!,
		call.warmPlanCheckpoint,
	);
}

function leaveComponentHookPass(call: ComponentCall): void {
	ACTIVE_PU_WARM_PLANS.length = call.warmPlanCheckpoint;
	HOOK_PASS = call.hookPass;
	call.warmPlanCheckpoint = -1;
}

// Wrap the child's output in a hydration block range so the client's
// componentSlot can ADOPT it during hydration (its `<!--[-->`/`<!--]-->`
// become the slot's start/end markers, exactly like control-flow blocks).
// `renderToStaticMarkup` sets MARKERS=false — no hydration, so no markers.
// An inherit-range site (M3) skips the wrap: the parent's own pair bounds
// this output, and the client borrows it instead of adopting.
function wrapComponentHtml(call: ComponentCall, out: unknown, inner: string): string {
	if (!MARKERS || call.inherit) return inner;
	const marker =
		call.bindingMarker ??
		(out !== null && typeof out === 'object'
			? (out as { [BINDING_HTML_ROOT]?: string })[BINDING_HTML_ROOT]
			: undefined);
	return (marker === undefined ? BLOCK_OPEN : '<!--' + marker + '-->') + inner + BLOCK_CLOSE;
}

function exitComponentFrame(call: ComponentCall): void {
	if (call.previousOwner !== undefined) leaveComponentSignalOwner(call);
	if (call.warmPlanCheckpoint >= 0) leaveComponentHookPass(call);
	if (call.nativeToken >= 0)
		NATIVE_READ_COLLECTOR!.endScope(call.nativeToken, call.nativeCompleted);
	CURRENT_SCOPE = call.scope;
	FRAME = call.frame;
	CURRENT_COMP = call.comp;
	CURRENT_PROPS = call.props;
	CURRENT_PARENT_SCOPE = call.parent;
	ASYNC_SCOPE = call.asyncScope;
	SIGNAL_COMPONENT_INSTANCE_KEY = call.signalInstance;
	SERVER_SIGNAL_OWNER_ACTIVE = call.signalOwnerActive;
	SIGNAL_CONTROL_SITE = call.signalControl;
	SIGNAL_LIST_KEYS = call.signalListKeys;
	RETURN_IN_RANGE = call.returnInRange;
	if (call.rendererListKeys != null && call.bodyFrame.deferred)
		retainRendererJobListKeys(call.bodyFrame, call.rendererListKeys);
}

// A discovery job replays one frame on its own. The list keys a renderer frame
// continued are not part of the frame, so its job records them for the replay.
function retainRendererJobListKeys(frame: Frame, keys: ServerSignalListKeys): void {
	const jobs = DEFERRED;
	if (jobs === null) return;
	for (let index = jobs.length - 1; index >= 0; index--) {
		if (jobs[index]!.frame === frame) {
			jobs[index]!.signalListKeys = keys;
			return;
		}
	}
}

/**
 * Render a child component into the string: fresh scope + frame, body → HTML.
 * `inherit` (M3): the compiled call site is the sole root of its parent's
 * `@{}` body — emit WITHOUT the surrounding `<!--[-->…<!--]-->` pair (the
 * parent's own range bounds it; the client borrows that range). Applies to
 * both the component branch (frame wrap) and the string-tag branch (ssrBlock).
 */
export function ssrComponent<CompiledOnly extends true | undefined = undefined>(
	parent: SSRScope,
	// Only ordinary component frames normalize arbitrary renderable values.
	comp: ServerComponent<true extends CompiledOnly ? string : unknown> | string | typeof Activity,
	props: any,
	// true (M3): the sole root of its parent's `@{}` body. 2: the root of a
	// component's returned value, which its component's range bounds when it
	// has one (RETURN_IN_RANGE).
	inherit?: boolean | 2,
	key?: unknown,
	identityScoped?: boolean | 'key',
	invocationSite?: string,
	bindingMarker?: string,
	compiledOnly?: CompiledOnly,
): string {
	return ssrRenderComponent(
		ssrEnterComponent(
			parent,
			comp,
			props,
			invocationSite,
			inherit,
			key,
			identityScoped,
			bindingMarker,
			compiledOnly,
		),
	);
}

/**
 * Compiler ABI: ssrComponent's setup, run to completion before the component
 * renders, so a compiled call site keeps no frame of its own on the stack:
 * `ssrRenderComponent(ssrEnterComponent(…))`. Returns the entered component call,
 * or the finished HTML of a host tag or a discarded pass. The invocation site
 * comes before the arguments a call site usually leaves out, so the compiler
 * can drop those and keep the calling frame small.
 */
export function ssrEnterComponent(
	parent: SSRScope,
	comp: ServerComponent<unknown> | string | typeof Activity,
	props: any,
	invocationSite?: string,
	inherit?: boolean | 2,
	key?: unknown,
	identityScoped?: boolean | 'key',
	bindingMarker?: string,
	compiledOnly?: true,
): ComponentCall | string {
	if (inDiscardedPass()) return '';
	// A runtime-resolved Activity is a symbol, not a callable component. Keep its
	// original identity for async keys, then use the stable cold body below. A
	// spread-only key has not been split into the compiler's explicit key argument.
	// Unlike the client cold registration, SSR must also accept a public
	// `octane` Activity descriptor when this server export was tree-shaken away.
	// The shared Symbol.for identity keeps that mixed-entry path working; retaining
	// this small string-rendering wrapper does not retain the client Activity engine.
	const activity = comp === Activity;
	if (activity && key === undefined) key = props?.key;
	// A returned value renders in its component's range (RETURN_IN_RANGE), except
	// a keyed element: the client's one-item list, whose item keeps a range. A
	// renderer is the returning component's own JSX, inline wherever it renders.
	if (
		inherit === 2 &&
		(key != null || (!RETURN_IN_RANGE && invocationSite !== RENDERER_INVOCATION_SITE))
	)
		inherit = false;
	// A fragment renderer renders its enclosing component's JSX under that
	// component's identity, exactly like the inline HTML the client also folds.
	const renderer = invocationSite === RENDERER_INVOCATION_SITE;
	let signalInstanceKey: ServerSignalInstanceKey | undefined =
		!renderer && SERVER_SIGNAL_BINDINGS_ENABLED && RESOLVED !== null
			? serverStructuralSignalInstanceKey(invocationSite, key)
			: undefined;
	// Install the async-identity membrane inline instead of recursing back
	// through ssrComponent from two wrapper callbacks. The entered call restores
	// the scope outside it when the component exits.
	const previousIdentityScope = ASYNC_SCOPE;
	if (identityScoped !== true) {
		// Every pass creates a fragment renderer anew, so its function cannot find
		// what an earlier pass left pending. Its name stays the same.
		ASYNC_SCOPE =
			previousIdentityScope +
			'|@component-type:' +
			(renderer ? 'r' + (comp as ServerComponent).name : asyncIdentityKey(comp, false));
		// A descriptor reached through ssrChildValue already carries its key in
		// the enclosing `child-key` membrane; a second encoding adds no identity.
		if (key != null && identityScoped !== 'key') {
			ASYNC_SCOPE += '|@component-key:' + asyncIdentityKey(key, true);
		}
	}
	let call: ComponentCall | undefined;
	try {
		const explicitNamespace = NEXT_COMPONENT_NAMESPACE;
		NEXT_COMPONENT_NAMESPACE = null;
		if (activity) {
			comp = renderActivityDescriptor;
			// The generic component and inner Activity both own hydratable ranges.
			// This mirrors the client even for a sole-root dynamic Activity tag.
			// A returned Activity renders in its component's range instead.
			if (inherit !== 2) inherit = false;
		}
		// Boundary builtins decline inherit through their component capability bit —
		// mirrors componentSlot's
		// client-side decline exactly (member/aliased/dynamic tags resolving to
		// Suspense/ErrorBoundary/ViewTransition/Hydrate keep their pair; both sides agree
		// without retaining the concrete built-ins from this generic path).
		if (inherit === true && hasComponentFlags(comp, COMPONENT_FLAG_BOUNDARY)) inherit = false;
		// A member/dynamic tag (`<obj.tag/>`, `<{expr}/>`) can resolve to a host tag
		// STRING at runtime (e.g. MDX's `_components.h1` mapping, unoverridden). The
		// client renders these — a value-lowered `createElement(obj.tag, …)` routes
		// `typeof type === 'string'` through the de-opt host path — so the server
		// must too, instead of CALLING the string as a component body. Serialize the
		// host element inside the same single `<!--[-->…<!--]-->` range a component
		// body gets (exactly ssrChild's host-descriptor shape), so the client's
		// adoption sees one uniform block whichever kind the tag resolved to.
		// Children arrive as `props.children` — plain values/descriptors from a
		// value-position call site (ssrHostElement's content path handles those), or
		// a render FUNCTION from a template one.
		if (typeof comp === 'string') {
			const tag = comp;
			const inheritedNamespace = explicitNamespace ?? FRAME?.namespace ?? 'html';
			const childNamespace = parserNamespacesForTag(
				tag.toLowerCase(),
				inheritedNamespace,
			).childrenNamespace;
			return ssrInNamespace(childNamespace, () => {
				const kids = props?.children;
				if (typeof kids === 'function') {
					// A TEMPLATE call site compiles children to a `__schildren$N` render fn.
					// Call it directly (`(undefined, scope)`, the ssrChildrenHtml/ProviderBody
					// convention) and inline its HTML as the element's plain content — the
					// shape a static host tag emits (`<h1>hi</h1>`, holes inside carry their
					// own blocks). Routing the fn through ssrHostElement's descriptor-content
					// path would render it as a nested COMPONENT body instead: wrong calling
					// convention and a stray `<!--[-->…<!--]-->` around the element's content.
					// A non-compiled fn (a render-prop child on a tag that resolved to a
					// string) returns a descriptor, not HTML — normalize via ssrChild, exactly
					// like ssrRenderComponent normalizes a de-opt body's return.
					const out = (kids as any)(undefined, parent);
					const inner = serverComponentOutput(out, parent);
					const html = ssrHostElement(tag, props, null, parent, inner);
					return inherit ? html : ssrBlock(html);
				}
				const html = ssrHostElement(tag, props, kids, parent);
				return inherit ? html : ssrBlock(html);
			});
		}
		const pf = FRAME;
		// A fresh child frame: its `seg` is the parent's next child index (built into
		// the path so sibling instances of the same component get distinct keys). `pf`
		// is only null defensively (render() always installs a root frame); use an
		// ad-hoc root frame so keys still work.
		// Keep a potential binding's lazy recipe in its initial object shape.
		// Ordinary frames omit these fields; a first handle can still materialize
		// the retained recipe after its ancestors have already rendered.
		// Reserve the materialized cache slot too, so that first read does not
		// move the optional fields into a separately allocated property backing.
		const seg = pf === null ? 0 : nextChildSegment(pf);
		const namespace = explicitNamespace ?? pf?.namespace;
		const potentialSignalKey =
			!renderer && signalInstanceKey === undefined && SERVER_SIGNAL_BINDINGS_POTENTIAL;
		const frame: Frame = potentialSignalKey
			? {
					parent: pf,
					seg,
					nextChild: 0,
					scopedChildren: null,
					occ: null,
					path: null,
					deferred: false,
					asyncScope: ASYNC_SCOPE,
					namespace,
					signalParentKey: SIGNAL_COMPONENT_INSTANCE_KEY,
					signalInvocationSite: invocationSite,
					signalListKeys: SIGNAL_LIST_KEYS,
					signalKey: key,
					signalInstanceKey: undefined,
				}
			: {
					parent: pf,
					seg,
					nextChild: 0,
					scopedChildren: null,
					occ: null,
					path: null,
					deferred: false,
					asyncScope: ASYNC_SCOPE,
					namespace,
				};
		if (potentialSignalKey) signalInstanceKey = frame;
		// Function components are transparent to the HTML parser. Carry the active
		// namespace through arbitrary wrapper chains; an explicitly compiled host
		// transition (`<svg>`, `<math>`, or `<foreignObject>`) overrides it for the
		// next component frame through ssrComponentNS.
		call = enterComponentFrame(
			comp as ServerComponent,
			props,
			parent,
			frame,
			inherit,
			signalInstanceKey,
			bindingMarker,
			renderer ? SIGNAL_LIST_KEYS : undefined,
			// Only an enabled pass has instance declarations to resolve through it.
			typeof signalInstanceKey !== 'string'
				? undefined
				: invocationSite === TEMPLATE_INVOCATION_SITE
					? serverSignalOwner(pf)
					: invocationSite === undefined
						? childrenSignalOwner(comp)
						: authorChildrenSignalOwner(comp, props),
			compiledOnly,
		);
		call.asyncScope = previousIdentityScope;
		return call;
	} finally {
		// A host tag, or setup that threw, leaves the membrane here.
		if (call === undefined) ASYNC_SCOPE = previousIdentityScope;
	}
}

let NEXT_COMPONENT_NAMESPACE: 'html' | 'svg' | 'mathml' | null = null;

/** Compiler ABI for a component call whose output is parsed in foreign content. */
export function ssrComponentNS(
	parent: SSRScope,
	comp: ServerComponent<unknown> | string | typeof Activity,
	props: any,
	namespace: 'html' | 'svg' | 'mathml',
	inherit?: boolean | 2,
	key?: unknown,
	invocationSite?: string,
	bindingMarker?: string,
): string {
	const previous = NEXT_COMPONENT_NAMESPACE;
	NEXT_COMPONENT_NAMESPACE = namespace;
	try {
		return ssrComponent(
			parent,
			comp,
			props,
			inherit,
			key,
			undefined,
			invocationSite,
			bindingMarker,
		);
	} finally {
		NEXT_COMPONENT_NAMESPACE = previous;
	}
}

/** Server counterpart of componentSlotFromConfig's ordered config boundary. */
export function ssrComponentFromConfig(
	parent: SSRScope,
	comp: ServerComponent<unknown> | string | typeof Fragment | typeof Activity,
	config: any,
	invocationSite: string,
	namespace: 'html' | 'svg' | 'mathml' | null = null,
): string {
	const key = hasElementConfigKey(config) ? '' + config.key : undefined;
	const props = copyElementConfig(config);
	applyElementDefaultProps(comp, props);
	const body =
		comp === Fragment
			? props.ref != null || hasOwnProp.call(props, 'ref')
				? renderFragmentRefDescriptor
				: renderFragmentConfig
			: comp;
	return namespace === null
		? ssrComponent(parent, body, props, false, key, undefined, invocationSite)
		: ssrComponentNS(parent, body, props, namespace, false, key, invocationSite);
}

function renderFragmentConfig(props: { children?: unknown }, scope: SSRScope): string {
	return ssrHtml(ssrChild(props.children, scope));
}

/** Run a renderable hole under a lexically proven parser namespace. */
export function ssrInNamespace(namespace: 'html' | 'svg' | 'mathml', render: () => string): string {
	const frame = FRAME;
	if (frame === null) return render();
	const previous = frame.namespace;
	frame.namespace = namespace;
	try {
		return render();
	} finally {
		frame.namespace = previous;
	}
}

// A component's children reach the server body as a render FUNCTION (the
// compiler's `__schildren$N`, invoked `(arg, scope) => html` — see ProviderBody),
// but a value-position `.tsx` parent may instead pass a `createElement`
// DESCRIPTOR. Normalize either shape to its HTML string — the server analogue of
// the client `childrenAsBody`, so the JSX `<Suspense>`/`<ErrorBoundary>` built-ins
// render their children whichever dialect authored the parent.
function ssrChildrenHtml(children: unknown, scope: SSRScope): string {
	if (typeof children === 'function')
		return serverComponentOutput(children(undefined, scope), scope);
	return ssrChild(children, scope);
}

function streamTokenForPendingHtml(html: string): string | null {
	const stream = STREAM;
	return stream !== null && html.includes(STREAM_BOUNDARY_ATTR + '="' + stream.token + '-')
		? stream.token
		: null;
}

type InternalHydrateProps = HydrateProps & {
	readonly __independent?: {
		readonly manifestTemplate: IndependentHydrateManifestTemplate;
		readonly captures: readonly unknown[];
	};
};

function ssrIndependentHydrateSidecar(props: InternalHydrateProps, instanceId: string): string {
	const independent = props.__independent;
	if (independent === undefined) return '';
	// The island bootstrap rebuilds only serializable built-in strategies. A
	// function-form `when` or `condition()` needs the parent to re-evaluate it.
	const when = typeof props.when === 'function' ? 'dynamic' : props.when?._t;
	if (when === 'dynamic' || when === 'condition') {
		throw new Error(formatServerError(80, when));
	}
	const registry = RESOLVED?.resourceOptions?.independentHydration;
	if (registry === undefined) {
		throw new Error(formatServerError(69));
	}
	const build = registry.resolve(independent.manifestTemplate.boundaryId);
	if (build === undefined) {
		throw new Error(formatServerError(70));
	}
	const manifest = createIndependentHydrateManifest(
		independent.manifestTemplate,
		independent.captures,
		instanceId,
		registry.buildId,
		build,
	);
	return (
		'<script type="application/json" ' +
		INDEPENDENT_HYDRATE_MANIFEST_ATTR +
		NONCE_ATTR +
		'>' +
		serializeIndependentHydrateManifest(manifest) +
		'</script>'
	);
}

function withServerIndependentIdentity<T>(prefix: string, idSeed: number, render: () => T): T {
	// An independent island activates on its own, so its client work is not an
	// islands shell's (see RenderOptions.shellWitness).
	const island = SHELL_WITNESS;
	if (island !== null) island.islands++;
	const previous = SIGNAL_INSTANCE_PREFIX;
	const previousInstance = SIGNAL_COMPONENT_INSTANCE_KEY;
	const previousControl = SIGNAL_CONTROL_SITE;
	const previousListKeys = SIGNAL_LIST_KEYS;
	const previousIdPrefix = ID_PREFIX;
	const previousIdCounter = ID_COUNTER;
	SIGNAL_INSTANCE_PREFIX = prefix;
	SIGNAL_COMPONENT_INSTANCE_KEY = JSON.stringify([prefix, 'root']);
	SIGNAL_CONTROL_SITE = '';
	SIGNAL_LIST_KEYS = null;
	ID_PREFIX = prefix + '-';
	ID_COUNTER = idSeed;
	try {
		return render();
	} finally {
		SIGNAL_INSTANCE_PREFIX = previous;
		SIGNAL_COMPONENT_INSTANCE_KEY = previousInstance;
		SIGNAL_CONTROL_SITE = previousControl;
		SIGNAL_LIST_KEYS = previousListKeys;
		ID_PREFIX = previousIdPrefix;
		// The island hydrates in its own deterministic namespace. The parent
		// still reserves the IDs consumed here when it adopts the outer wrapper.
		ID_COUNTER = previousIdCounter + ID_COUNTER - idSeed;
		if (island !== null) island.islands--;
	}
}

/**
 * An independent island rebuilds its automatic strategy from the wrapper
 * because its lexical parent never re-evaluates `when` on the client. Only
 * non-default parameters are written; ordinary boundaries write none.
 */
function ssrIndependentStrategyAttrs(strategy: HydrationStrategy): string {
	const params = strategy._p;
	if (strategy._t === 'media') return ssrAttr(HYDRATE_MEDIA_ATTR, params, 'div');
	if (params === null || typeof params !== 'object') return '';
	if (strategy._t === 'idle') {
		const { timeout } = params as IdleHydrationOptions;
		return timeout === undefined ? '' : ssrAttr(HYDRATE_IDLE_TIMEOUT_ATTR, timeout, 'div');
	}
	if (strategy._t !== 'visible') return '';
	const { rootMargin, threshold } = params as VisibleHydrationOptions;
	return (
		(rootMargin === undefined ? '' : ssrAttr(HYDRATE_VISIBLE_MARGIN_ATTR, rootMargin, 'div')) +
		(threshold === undefined
			? ''
			: ssrAttr(
					HYDRATE_VISIBLE_THRESHOLD_ATTR,
					Array.isArray(threshold) ? threshold.join(',') : threshold,
					'div',
				))
	);
}

/** Serialize runtime-owned and strategy-supplied attributes for `<Hydrate>`. */
function ssrHydrateAttrs(
	id: string,
	when: HydrationStrategy | (() => HydrationStrategy),
	idCount: number,
	permanentStaticAncestor: boolean = false,
	streamToken: string | null = null,
	independent: boolean = false,
): string {
	const direct = typeof when !== 'function' && when !== null ? when : null;
	let attrs =
		ssrAttr(HYDRATE_ID_ATTR, id, 'div') +
		ssrAttr(
			HYDRATE_WHEN_ATTR,
			permanentStaticAncestor ? 'never' : (direct?._t ?? 'dynamic'),
			'div',
		) +
		ssrAttr(HYDRATE_ID_COUNT_ATTR, idCount, 'div');
	if (streamToken !== null) attrs += ssrAttr(HYDRATE_STREAM_TOKEN_ATTR, streamToken, 'div');
	if (permanentStaticAncestor) return attrs;
	if (independent && direct !== null) attrs += ssrIndependentStrategyAttrs(direct);
	const strategyAttrs = direct?._a?.();
	if (strategyAttrs === undefined) return attrs;

	for (const name of Object.keys(strategyAttrs)) {
		// Protocol attributes are renderer-owned even for a structurally-created
		// custom strategy descriptor. Do not permit it to shadow boundary state.
		if (
			name === HYDRATE_ID_ATTR ||
			name === HYDRATE_WHEN_ATTR ||
			name === HYDRATE_ID_COUNT_ATTR ||
			name === HYDRATE_STREAM_TOKEN_ATTR ||
			name === HYDRATE_SEED_ATTR ||
			name === NATIVE_SIGNAL_SEED_ATTR ||
			!VALID_ATTR_NAME.test(name)
		)
			continue;
		attrs += ssrAttr(name, strategyAttrs[name], 'div');
	}
	return attrs;
}

/**
 * `<Hydrate when={...}>...</Hydrate>` server boundary.
 *
 * The real children always render, preserving useful first-paint HTML. A
 * hydratable render surrounds them with one inner block range that the client
 * can adopt later. Child `use()` values move out of the root seed stream into a
 * direct-child data script, while their consumed `useId()` count remains in the
 * root sequence and is recorded so the eager hydration cursor can reserve it.
 * Function-form `when` is deliberately opaque on the server: evaluating it may
 * read browser state, so only a direct strategy descriptor contributes `_a()`
 * attributes and its concrete strategy kind.
 */
const PermanentStaticHydrate = /* @__PURE__ */ markComponentFlags(
	function PermanentStaticHydrate(props: HydrateProps, scope: SSRScope): string {
		// Match ordinary Hydrate's own useId. Child IDs are counted separately and
		// reserved by the client-side paired private range marker.
		useId();
		const inheritedPermanentStatic = PERMANENT_STATIC_HYDRATE_DEPTH !== 0;
		const nativeCapture = NATIVE_READ_COLLECTOR?.beginCapture() ?? -1;
		const previousNativeReads = NATIVE_SERVER_READS;
		if (nativeCapture < 0) NATIVE_SERVER_READS = null;
		PERMANENT_STATIC_HYDRATE_DEPTH++;
		try {
			// The outer static range already erases this client subtree and reserves
			// all descendant IDs. Collapse nested exact boundaries to their authored
			// children instead of leaving orphaned private sidecars.
			if (inheritedPermanentStatic || !MARKERS)
				return ssrHtml(ssrChildrenHtml(props.children, scope));
			const childIdStart = ID_COUNTER;
			const serialStart = SERIAL?.length ?? 0;
			const children = ssrBlock(
				ssrTry(
					scope,
					'jsx-static-hydrate',
					(_arg, childScope) => ssrChildrenHtml(props.children, childScope),
					null,
					SSR_RECOVER_ERRORS,
					undefined,
					false,
				),
			);
			const idCount = ID_COUNTER - childIdStart;
			rewindSerial(serialStart);
			const streamToken = streamTokenForPendingHtml(children);
			const markerToken = streamToken === null ? '' : streamToken + ':';
			const endToken = streamToken === null ? '' : ':' + streamToken;
			return ssrHtml(
				`<!--${HYDRATE_STATIC_ID_COUNT_PREFIX}${markerToken}${idCount}-->` +
					children +
					`<!--${HYDRATE_STATIC_END}${endToken}-->`,
			);
		} finally {
			// The compiler erases this client subtree. Its data cannot be borrowed
			// by a hydratable sibling that happens to use the same scope key.
			finishNativeSeedCapture(nativeCapture, previousNativeReads, false);
			PERMANENT_STATIC_HYDRATE_DEPTH--;
		}
	},
	COMPONENT_FLAGS_AUTHOR_BOUNDARY,
	'PermanentStaticHydrate',
);

const hydrate = /* @__PURE__ */ markComponentFlags(
	function Hydrate(rawProps: HydrateProps, scope: SSRScope): string {
		const props = rawProps as InternalHydrateProps;
		const id = useId();
		// The client always creates an HTMLDivElement. Force the same namespace for
		// SSR children and attribute semantics instead of inheriting SVG/MathML from
		// the call site. Direct placement in foreign content remains unsupported: an
		// HTML parser breaks a literal <div> out of <svg>/<math> before hydration.
		return ssrHtml(
			withSsrElementContext(
				'div',
				undefined,
				() =>
					ssrInNamespace('html', () => {
						if (!MARKERS) {
							return '<div>' + ssrChildrenHtml(props.children, scope) + '</div>';
						}

						const childIdStart = ID_COUNTER;
						const serialStart = SERIAL?.length ?? 0;
						const nativeCapture = NATIVE_READ_COLLECTOR?.beginCapture() ?? -1;
						const previousNativeReads = NATIVE_SERVER_READS;
						if (nativeCapture < 0) NATIVE_SERVER_READS = null;
						// The outer range belongs to Hydrate itself. ssrTry supplies the nested
						// Suspense slot/content ranges and makes a suspending child a real stream
						// boundary. `fallback` remains client-only, so the server pending arm is
						// intentionally empty.
						let children: string;
						let nativeReads: NativeSeedReads | null = null;
						try {
							const renderChildren = () =>
								ssrBlock(
									ssrTry(
										scope,
										'jsx-hydrate',
										(_arg, childScope) => ssrChildrenHtml(props.children, childScope),
										null,
										SSR_RECOVER_ERRORS,
										'html',
										false,
									),
								);
							children =
								props.__independent === undefined
									? renderChildren()
									: withServerIndependentIdentity(
											id,
											props.__independent.manifestTemplate.idSeed,
											renderChildren,
										);
						} finally {
							nativeReads = finishNativeSeedCapture(nativeCapture, previousNativeReads, false);
						}
						const idCount = ID_COUNTER - childIdStart;
						const childSeeds = isolateSerial(serialStart);
						const permanentStaticAncestor = PERMANENT_STATIC_HYDRATE_DEPTH !== 0;
						const attrs = ssrHydrateAttrs(
							id,
							props.when,
							idCount,
							permanentStaticAncestor,
							streamTokenForPendingHtml(children),
							props.__independent !== undefined,
						);
						const seedJson =
							permanentStaticAncestor || childSeeds.length === 0
								? null
								: serializeSuspenseSeedJson(childSeeds);
						const seedSidecar =
							seedJson === null || seedJson === '[]'
								? ''
								: '<script type="application/json" ' +
									HYDRATE_SEED_ATTR +
									NONCE_ATTR +
									'>' +
									seedJson +
									'</script>';
						const nativeSeeds = permanentStaticAncestor
							? undefined
							: NATIVE_READ_COLLECTOR?.serialize(nativeReads, RESOLVED?.initialDocumentSignals);
						const nativeSidecar =
							nativeSeeds === undefined ? '' : serializeNativeSignalSeeds(nativeSeeds, NONCE_ATTR);
						const independentSidecar = permanentStaticAncestor
							? ''
							: ssrIndependentHydrateSidecar(props, id);

						return (
							'<div' +
							attrs +
							// An independent island's own root hydrates its children, so they
							// name the protocol as a root's output does.
							(props.__independent === undefined
								? '>'
								: ' ' + HYDRATE_INDEPENDENT_ATTR + '="">' + PROTOCOL_MARK) +
							children +
							seedSidecar +
							nativeSidecar +
							independentSidecar +
							'</div>'
						);
					}),
				'html',
			),
		);
	},
	COMPONENT_FLAGS_AUTHOR_BOUNDARY,
	'Hydrate',
);

function initializeHydrateComponent(): ServerComponent {
	Object.defineProperty(hydrate, '__octanePermanentStatic', { value: PermanentStaticHydrate });
	return hydrate;
}

export const Hydrate: ServerComponent = /* @__PURE__ */ initializeHydrateComponent();

/**
 * `<Suspense fallback={…}>…</Suspense>` — the JSX built-in mirror of the
 * `@try { … } @pending { fallback }` directive, for authors writing JSX (e.g.
 * porting React). Emits the SAME nested-block shape the compiler's `ssrEmitTry`
 * produces for the directive: an outer try-slot `ssrBlock` around the active
 * branch's inner `ssrBlock`, so the client's `<Suspense>` (componentSlot →
 * tryBlock) adopts it byte-for-byte. A descendant `use(thenable)` that hasn't
 * resolved throws `SSR_SUSPENSE` → the `fallback` renders for this pass and
 * render()'s loop awaits + re-renders. A render error publishes the fallback,
 * reports onError, and leaves the boundary ready for a fresh client render.
 */
export const Suspense = /* @__PURE__ */ markComponentFlags(
	function Suspense(props: { fallback?: unknown; children?: unknown }, scope: SSRScope): string {
		// Routed through ssrTry so a JSX `<Suspense>` in a `.ts` binding tree is a
		// real STREAMING boundary too (registration + template sentinel), with the
		// identical nested-block shape for buffered renders.
		return ssrHtml(
			ssrTry(
				scope,
				'jsx-suspense',
				(_arg, s) => ssrChildrenHtml(props.children, s),
				(_arg, s) => ssrChild(props.fallback, s),
				SSR_RECOVER_ERRORS,
			),
		);
	},
	COMPONENT_FLAGS_AUTHOR_BOUNDARY,
	'Suspense',
	SUSPENSE_TAG,
);

// ─────────────────────────────────────────────────────────────────────────────
// View-transition SSR annotations (docs/view-transitions-plan.md Phase 5) —
// Fizz parity: the server stamps resolved `vt-*` attributes on each
// boundary's first element so a client runtime can animate streamed reveals
// before hydration, and so pre-rendered boundaries carry their classes:
//   vt-update  — always (per-type maps resolve to their `default` server-side;
//                there are no transition types during SSR).
//   vt-name / vt-share — when the boundary is explicitly named OR contains a
//                Suspense boundary (the name pairs old/new across the swap;
//                auto names derive from the stable frame path, so every
//                streaming pass mints the same name).
//   vt-enter / vt-exit — when the boundary sits at the top of a Suspense
//                CONTENT arm (it enters when streamed in) / FALLBACK arm (it
//                exits on reveal); both can apply (a fallback that is itself
//                Suspense content).
// Arm-top detection is POSITIONAL, not flag-based (compiled static elements
// emit as string concatenation — no runtime call to consult): every boundary
// stamps CANDIDATE attributes (vt-enter-x / vt-exit-x) on each direct host;
// each @try arm then CLAIMS matching direct hosts (renaming -x → real) and
// relays through nested boundaries that opt in with parentEnter/parentExit.
// Ordering makes this exact — an OUTER boundary's
// surgery runs after the arm's claim, so its candidates are never claimed by
// an arm it merely contains. Residual candidates are stripped at the final
// emission points (buffered html / stream shell / stream segments).

type VtSsrClassValue = string | Record<string, string>;
interface VtSsrProps {
	name?: string | undefined;
	scope?: 'element' | undefined;
	enter?: VtSsrClassValue | undefined;
	exit?: VtSsrClassValue | undefined;
	update?: VtSsrClassValue | undefined;
	share?: VtSsrClassValue | undefined;
	default?: VtSsrClassValue | undefined;
	parentEnter?: VtSsrClassValue | undefined;
	parentExit?: VtSsrClassValue | undefined;
	onParentEnter?: unknown;
	onParentExit?: unknown;
	children?: unknown;
}
interface VtSsrCandidate {
	name: string;
	elementScope: boolean;
	share: string;
	update: string;
	consumed: boolean;
}

let VT_SSR_TRY_SEQ = 0;
// True only when the active pass rendered a ViewTransition and therefore may
// contain residual vt-enter-x / vt-exit-x attributes. Threaded into the pass
// result so ordinary SSR can skip scanning the entire emitted HTML string.
let VT_SSR_HAS_CANDIDATES = false;
// Compiler-emitted attributes escape quotes, so their candidates can be stripped
// by a native regex. Trusted raw HTML needs the quote-aware tag/attribute walk.
// Keep this alongside candidate state through render retries and reentrancy.
let VT_SSR_HAS_RAW_HTML = false;
const VT_SSR_STACK: VtSsrCandidate[] = [];

/** Resolve a class-prop value server-side (no types → maps use `default`). */
function vtSsrResolve(
	props: VtSsrProps,
	kind: 'enter' | 'exit' | 'update' | 'share' | 'parentEnter' | 'parentExit',
): string {
	const value = props[kind];
	const resolved = typeof value === 'string' ? value : value?.['default'];
	if (resolved != null) return resolved;
	const fallback = props.default;
	return (typeof fallback === 'string' ? fallback : fallback?.['default']) ?? 'auto';
}

/** Find an opening tag's actual terminator without allocating scan state. */
function vtSsrOpenTagEnd(html: string, from: number): number {
	let quote = 0;
	for (let index = from; index < html.length; index++) {
		const code = html.charCodeAt(index);
		if (quote !== 0) {
			if (code === quote) quote = 0;
		} else if (code === 34 || code === 39) {
			quote = code;
		} else if (code === 62) {
			return index;
		}
	}
	return -1;
}

/** Walk rendered opening tags without interpreting quoted attributes or raw text as markup. */
function vtSsrMapTags(
	html: string,
	visit: (open: string, depth: number, tag: string) => string,
	visitText?: (text: string, depth: number) => void,
	visitAllElements = false,
	rootOnly = false,
): string {
	let depth = 0;
	let from = 0;
	let copied = 0;
	let out = '';
	while (from < html.length) {
		const start = html.indexOf('<', from);
		if (visitText && (!rootOnly || depth === 0))
			visitText(html.slice(from, start < 0 ? html.length : start), depth);
		if (start < 0) break;
		if (html.startsWith('<!--', start)) {
			const end = html.indexOf('-->', start + 4);
			if (end < 0) break;
			from = end + 3;
			continue;
		}
		const closing = html[start + 1] === '/';
		const nameStart = start + (closing ? 2 : 1);
		const initial = html.charCodeAt(nameStart);
		if (!((initial >= 65 && initial <= 90) || (initial >= 97 && initial <= 122))) {
			from = start + 1;
			continue;
		}
		let nameEnd = nameStart + 1;
		while (nameEnd < html.length) {
			const code = html.charCodeAt(nameEnd);
			if (!(
				(code >= 65 && code <= 90) ||
				(code >= 97 && code <= 122) ||
				(code >= 48 && code <= 57) ||
				code === 58 ||
				code === 45
			))
				break;
			nameEnd++;
		}
		const tag = html.slice(nameStart, nameEnd).toLowerCase();
		const end = vtSsrOpenTagEnd(html, nameStart + tag.length);
		if (end < 0) break;
		from = end + 1;
		if (closing) {
			depth = Math.max(0, depth - 1);
			continue;
		}
		const inert = tag === 'template' || tag === 'script' || tag === 'style' || tag === 'title';
		const isVoid = VOID_ELEMENTS.has(tag) || html[end - 1] === '/';
		if (
			(!rootOnly || depth === 0) &&
			(visitAllElements ||
				(!inert && tag !== 'link' && tag !== 'meta' && tag !== 'base' && tag !== 'option'))
		) {
			const open = html.slice(start, end + 1);
			const next = visit(open, depth, tag);
			if (next !== open) {
				out += html.slice(copied, start) + next;
				copied = end + 1;
			}
		}
		// Resource tags are not visual hosts. Templates hold inert transport markup;
		// scope validation alone visits every direct element, including stream sentinels.
		if (inert) {
			const close = new RegExp('</' + tag + '[\\t\\n\\f\\r ]*>', 'gi');
			close.lastIndex = from;
			from = close.exec(html) === null ? html.length : close.lastIndex;
			continue;
		}
		if (!isVoid) depth++;
	}
	return copied === 0 ? html : out + html.slice(copied);
}

function vtSsrInject(open: string, attrs: Array<[string, string]>): string {
	// Every injected marker starts with vt-. Most authored hosts have none;
	// only parse once when a marker might already belong to an inner boundary.
	let existing: Set<string> | undefined;
	if (/vt-/i.test(open)) {
		existing = new Set();
		vtSsrAttributes(open, (name) => {
			existing!.add(name);
		});
	}
	let inject = '';
	for (const [name, value] of attrs) {
		if (!existing?.has(name)) inject += ' ' + name + '="' + escapeAttr(value) + '"';
	}
	if (inject === '') return open;
	const insertion = open[open.length - 2] === '/' ? open.length - 2 : open.length - 1;
	return open.slice(0, insertion) + inject + open.slice(insertion);
}

/** Every direct host participates; inner boundaries retain their own classes. */
function vtSsrAnnotate(html: string, attrs: Array<[string, string]>): string {
	let index = 0;
	return vtSsrMapTags(
		html,
		(open, depth) => {
			if (depth !== 0) return open;
			const suffix = index++;
			return vtSsrInject(
				open,
				suffix === 0
					? attrs
					: attrs.map(([name, value]) => [name, name === 'vt-name' ? value + '-' + suffix : value]),
			);
		},
		undefined,
		false,
		true,
	);
}

/** HTML attribute whitespace (not arbitrary whitespace inside an attribute name). */
function vtSsrSpace(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

/** Scan actual attributes once, skipping quoted text in other attribute values. */
function vtSsrAttributes(
	open: string,
	visit: (
		name: string,
		start: number,
		end: number,
		quote: string,
		nameStart: number,
		nameEnd: number,
	) => boolean | void,
): void {
	let i = 1;
	while (i < open.length && !vtSsrSpace(open.charCodeAt(i)) && open[i] !== '/' && open[i] !== '>')
		i++;
	while (i < open.length) {
		while (vtSsrSpace(open.charCodeAt(i))) i++;
		if (i >= open.length || open[i] === '>' || open[i] === '/') break;
		const start = i;
		while (
			i < open.length &&
			!vtSsrSpace(open.charCodeAt(i)) &&
			open[i] !== '=' &&
			open[i] !== '/' &&
			open[i] !== '>'
		)
			i++;
		const nameEnd = i;
		const name = open.slice(start, i).toLowerCase();
		while (vtSsrSpace(open.charCodeAt(i))) i++;
		if (open[i] !== '=') {
			if (visit(name, nameEnd, nameEnd, '', start, nameEnd)) return;
			continue;
		}
		i++;
		while (vtSsrSpace(open.charCodeAt(i))) i++;
		const quote = open[i] === '"' || open[i] === "'" ? open[i++] : '';
		const valueStart = i;
		if (quote) {
			const closing = open.indexOf(quote, i);
			i = closing < 0 ? open.length : closing;
		} else {
			while (i < open.length && !vtSsrSpace(open.charCodeAt(i)) && open[i] !== '>') i++;
		}
		const valueEnd = i;
		if (quote) i++;
		if (visit(name, valueStart, valueEnd, quote, start, nameEnd)) return;
	}
}

/** Read one actual attribute using the shared quote-aware scanner. */
function vtSsrAttribute(
	open: string,
	wanted: string,
): { start: number; end: number; quote: string; nameStart: number; nameEnd: number } | null {
	let result: ReturnType<typeof vtSsrAttribute> = null;
	vtSsrAttributes(open, (name, start, end, quote, nameStart, nameEnd) => {
		if (name !== wanted) return;
		result = { start, end, quote, nameStart, nameEnd };
		return true;
	});
	return result;
}

/** A scope owns one host that contains, rather than replaces, streamed boundaries. */
function vtSsrAnnotateScope(html: string): string {
	let roots = 0;
	let sentinel = false;
	let text = false;
	vtSsrMapTags(
		html,
		(open, depth, tag) => {
			if (depth === 0) {
				if (tag === 'template' && vtSsrAttribute(open, STREAM_BOUNDARY_ATTR) !== null)
					sentinel = true;
				else roots++;
			}
			return open;
		},
		(value, depth) => {
			if (depth === 0 && /\S/.test(value)) text = true;
		},
		true,
		true,
	);
	const valid = roots === 1 && !sentinel && !text;
	if (valid) injectStyle(VIEW_TRANSITION_SCOPE_STYLE_ID, VIEW_TRANSITION_SCOPE_CSS);
	return vtSsrMapTags(
		html,
		(open) => vtSsrInject(open, [['vt-scope', valid ? 'element' : 'none']]),
		undefined,
		true,
		true,
	);
}

/** Resolve arm entry/exit and opt-in relays after the actual host hierarchy is known. */
function vtSsrClaimArm(html: string, kind: 'enter' | 'exit'): string {
	if (!VT_SSR_HAS_CANDIDATES) return html;
	const active: boolean[] = [];
	const eventName = 'vt-' + kind;
	const candidateName = eventName + '-x';
	const relayName = 'vt-parent-' + kind + '-x';
	return vtSsrMapTags(html, (open, depth) => {
		let candidate: string | undefined;
		let candidateEnd = -1;
		let event: string | undefined;
		let eventStart = Infinity;
		let relay: string | undefined;
		let relayEnd = -1;
		if (/vt-/i.test(open))
			vtSsrAttributes(open, (name, start, end, _quote, nameStart, nameEnd) => {
				if (name === candidateName && candidate === undefined) {
					candidate = open.slice(start, end);
					candidateEnd = nameEnd;
				} else if (name === eventName && event === undefined) {
					event = open.slice(start, end);
					eventStart = nameStart;
				} else if (name === relayName && relay === undefined) {
					relay = open.slice(start, end);
					relayEnd = nameEnd;
				}
			});
		let claimEnd = -1;
		if (depth === 0 && candidate !== undefined && candidate !== 'none') {
			claimEnd = candidateEnd;
			// Browser duplicate-attribute semantics choose the first occurrence,
			// including an authored event preceding the newly claimed candidate.
			if (candidateEnd < eventStart) event = candidate;
		}
		const parentActive = depth > 0 && active[depth - 1];
		if (parentActive && relay !== undefined && relay !== 'none' && relay !== 'auto') {
			claimEnd = relayEnd;
		}
		active[depth] =
			(event !== undefined && event !== 'none') ||
			(parentActive && (relay === undefined || relay !== 'none'));
		// Root hosts claim their event; descendants claim only a parent relay.
		// Values are already escaped and are never serialized a second time.
		return claimEnd < 0 ? open : open.slice(0, claimEnd - 2) + open.slice(claimEnd);
	});
}

// Keep the candidate prefix separate from opaque markup. A mixed alternation
// makes the native matcher inspect every ordinary tag in a large document.
const VT_SSR_STRIP = / vt-(?:parent-)?(?:enter|exit)-x="[^"]*"(?=[^<>"]*(?:"[^"]*"[^<>"]*)*>)/gi;
const VT_SSR_OPAQUE = /<!--|<(script|style|title|template)(?=[\t\n\f\r />])/gi;
const VT_SSR_CANDIDATE = /vt-(?:parent-)?(?:enter|exit)-x/i;

/** Strip staging attributes, including blocked and unclaimed relay candidates. */
function vtSsrStrip(html: string, rawHtml: boolean): string {
	if (!rawHtml) {
		let lower = html.indexOf('-x="');
		let upper = html.indexOf('-X="');
		if (lower < 0 && upper < 0) return html;
		// Cache each spelling's next match, including its absent state, so many
		// candidates never repeatedly search the suffix for the other spelling.
		const advance = (from: number): number => {
			if (lower >= 0 && lower < from) lower = html.indexOf('-x="', from);
			if (upper >= 0 && upper < from) upper = html.indexOf('-X="', from);
			return lower < 0 ? upper : upper < 0 ? lower : Math.min(lower, upper);
		};
		let candidate = advance(0);
		let from = 0;
		let copied = 0;
		let out = '';
		VT_SSR_OPAQUE.lastIndex = 0;
		let opaque: RegExpExecArray | null;
		while ((opaque = VT_SSR_OPAQUE.exec(html)) !== null) {
			const start = opaque.index;
			// Compiler attributes escape quotes but may contain literal '<'. Check
			// only opaque openers and bound the search to fresh input, so adjacent
			// component markers never repeatedly scan an attribute-free prefix.
			const attr = html.slice(from, start).lastIndexOf('="');
			if (attr >= 0 && html.indexOf('"', from + attr + 2) > start) {
				rawHtml = true;
				break;
			}
			if (candidate < start) {
				const part = html.slice(from, start);
				const next = part.replace(VT_SSR_STRIP, '');
				if (next !== part) {
					out += html.slice(copied, from) + next;
					copied = start;
				}
				candidate = advance(start);
				if (candidate < 0) return copied === 0 ? html : out + html.slice(copied);
			}
			const tag = opaque[1];
			let end: number;
			if (tag === undefined) {
				const close = html.indexOf('-->', start + 4);
				end = close < 0 ? html.length : close + 3;
			} else {
				const openingEnd = vtSsrOpenTagEnd(html, start + tag.length + 1) + 1;
				const close = html.indexOf('</' + tag + '>', openingEnd);
				if (close >= 0) end = close + tag.length + 3;
				else {
					const closing = new RegExp('</' + tag + '[\\t\\n\\f\\r ]*>', 'gi');
					closing.lastIndex = openingEnd;
					end = closing.exec(html) === null ? html.length : closing.lastIndex;
				}
			}
			if (candidate < end) {
				candidate = advance(end);
				if (candidate < 0) return copied === 0 ? html : out + html.slice(copied);
			}
			from = VT_SSR_OPAQUE.lastIndex = end;
		}
		if (!rawHtml)
			return out + html.slice(copied, from) + html.slice(from).replace(VT_SSR_STRIP, '');
	}
	if (!VT_SSR_CANDIDATE.test(html)) return html;
	return vtSsrMapTags(html, (open) => {
		if (!VT_SSR_CANDIDATE.test(open)) return open;
		let out = '';
		let copied = 0;
		vtSsrAttributes(open, (name, _start, end, quote, nameStart) => {
			if (
				name === 'vt-enter-x' ||
				name === 'vt-exit-x' ||
				name === 'vt-parent-enter-x' ||
				name === 'vt-parent-exit-x'
			) {
				// HTML accepts an attribute immediately after a quoted value. Only
				// consume the preceding byte when it actually separates attributes.
				const start = vtSsrSpace(open.charCodeAt(nameStart - 1)) ? nameStart - 1 : nameStart;
				out += open.slice(copied, start);
				copied = end + (quote ? 1 : 0);
			}
		});
		return copied === 0 ? open : out + open.slice(copied);
	});
}

/**
 * `<ViewTransition>` — the server twin of the client boundary builtin
 * (docs/view-transitions-plan.md). Renders the children transparently in the
 * same nested-block byte shape the client produces (componentSlot's comp pair
 * around the body's childSlot pair — ssrRenderComponent adds the outer
 * frame; ssrChild already frames descriptor, primitive and array children as
 * the inner childSlot range, so the explicit ssrBlock below adds it only for
 * a compiled children body or a compiler HTML carrier), stamped with the
 * Fizz-parity `vt-*` annotations described above.
 */
export const ViewTransition = /* @__PURE__ */ markComponentFlags(
	function ViewTransition(props: VtSsrProps, scope: SSRScope): string {
		VT_SSR_HAS_CANDIDATES = true;
		const explicit = typeof props.name === 'string' && props.name !== 'auto';
		const frame = FRAME;
		const cand: VtSsrCandidate = {
			elementScope: props.scope === 'element',
			name: explicit
				? (props.name as string)
				: '_O' +
					ID_PREFIX +
					(STREAM !== null ? STREAM.token + '-' : '') +
					(frame !== null ? framePath(frame).replace(/\//g, '-') : '') +
					'_',
			share: vtSsrResolve(props, 'share'),
			update: vtSsrResolve(props, 'update'),
			consumed: false,
		};
		VT_SSR_STACK.push(cand);
		const seqBefore = VT_SSR_TRY_SEQ;
		let inner: string;
		try {
			inner = ssrChildrenHtml(props.children, scope);
		} finally {
			VT_SSR_STACK.pop();
		}
		const named = explicit || (props.scope !== 'element' && VT_SSR_TRY_SEQ !== seqBefore);
		const attrs: Array<[string, string]> = [];
		if (named) attrs.push(['vt-name', cand.name]);
		attrs.push(['vt-update', cand.update]);
		// Arm candidates — claimed (renamed to vt-enter/vt-exit) by the @try arm
		// this boundary tops, stripped at emission when unclaimed.
		attrs.push(['vt-enter-x', vtSsrResolve(props, 'enter')]);
		attrs.push(['vt-exit-x', vtSsrResolve(props, 'exit')]);
		if (named) attrs.push(['vt-share', VT_SSR_TRY_SEQ !== seqBefore ? cand.update : cand.share]);
		for (const kind of ['Enter', 'Exit'] as const) {
			const prop = props[('parent' + kind) as 'parentEnter' | 'parentExit'];
			const value =
				prop === undefined
					? undefined
					: vtSsrResolve(props, ('parent' + kind) as 'parentEnter' | 'parentExit');
			const handler = props[('onParent' + kind) as 'onParentEnter' | 'onParentExit'];
			attrs.push(['vt-parent-' + kind.toLowerCase() + '-x', value ?? (handler ? 'auto' : 'none')]);
		}
		const annotated = vtSsrAnnotate(inner, attrs);
		const body = props.scope === 'element' ? vtSsrAnnotateScope(annotated) : annotated;
		// ssrChild already frames every child as one childSlot range except a compiled children body
		// and a compiler HTML carrier, which reach here unframed.
		const children = props.children;
		const unframed =
			typeof children === 'function' ||
			(children !== null && typeof children === 'object' && SERVER_HTML in children);
		return ssrHtml(unframed ? ssrBlock(body) : body);
	},
	COMPONENT_FLAGS_AUTHOR_BOUNDARY,
	'ViewTransition',
);

/**
 * Server no-op twin of the client `addTransitionType` — transition types only
 * affect client-side view-transition class resolution/callbacks; a shared
 * component calling it during SSR is legal and inert.
 */
export function addTransitionType(_type: string): void {}

/**
 * `<ErrorBoundary fallback={…}>…</ErrorBoundary>` — the JSX built-in mirror of
 * `@try { … } @catch (e) { fallback }`. Render errors use the fallback;
 * suspension belongs to an enclosing Suspense boundary. The server reset is
 * inert because a server render has no persistent boundary to retry.
 */
export const ErrorBoundary = /* @__PURE__ */ markComponentFlags(
	function ErrorBoundary(
		props: { fallback?: unknown; children?: unknown },
		scope: SSRScope,
	): string {
		return ssrHtml(
			ssrTry(
				scope,
				'jsx-error-boundary',
				(_arg, s) => ssrChildrenHtml(props.children, s),
				null,
				(error, s, reset) =>
					ssrChild(
						typeof props.fallback === 'function' && !isChildrenBlock(props.fallback)
							? (props.fallback as (error: unknown, reset: () => void) => unknown)(error, reset)
							: props.fallback,
						s,
					),
			),
		);
	},
	COMPONENT_FLAGS_AUTHOR_BOUNDARY,
	'ErrorBoundary',
);

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

export function createContext<T>(defaultValue: T): Context<T> {
	const ctx = function ProviderBody(props, scope) {
		return ssrHtml(renderServerContextProvider(ctx, props, scope));
	} as Context<T>;
	ctx.$$kind = CONTEXT_TAG;
	ctx.defaultValue = defaultValue;
	registerContext(ctx);
	if (process.env.NODE_ENV !== 'production') {
		// Mirror of the client's removed-member diagnostics (see runtime.ts).
		defineRemovedContextMembers(ctx);
	}
	return ctx;
}

/** The server counterpart of the client compiled-only context identity. */
export function createCompiledContext<T>(defaultValue: T): Context<T> {
	const ctx = function CompiledProvider(_props, _scope): string {
		throw new TypeError(formatServerError(344));
	} as Context<T>;
	ctx.$$kind = CONTEXT_TAG;
	ctx.defaultValue = defaultValue;
	registerContext(ctx);
	if (process.env.NODE_ENV !== 'production') defineRemovedContextMembers(ctx);
	return ctx;
}

export function CompiledContext<T>(
	props: { context: Context<T>; value: T; children?: unknown },
	scope: SSRScope,
): string {
	if (scope.$$ctxValues === null) scope.$$ctxValues = new Map();
	scope.$$ctxValues.set(props.context, props.value);
	const children = props.children;
	if (children == null) return ssrHtml('');
	if (!isChildrenBlock(children)) {
		throw new TypeError(formatServerError(345));
	}
	return ssrHtml(ssrChildrenHtml(children, scope));
}

function checkedCompiledOutput(out: unknown): string {
	if (out === undefined) return '';
	if (out !== null && typeof out === 'object' && SERVER_HTML in out) {
		return (out as ServerHtml)[SERVER_HTML];
	}
	throw new TypeError(formatServerError(346));
}

export function CompiledOutlet(
	props: { component: ServerComponent; props: unknown },
	scope: SSRScope,
): string {
	if (typeof props.component !== 'function') {
		throw new TypeError(formatServerError(346));
	}
	return ssrHtml(
		ssrComponent(
			scope,
			props.component,
			props.props,
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			true,
		),
	);
}

function renderServerContextProvider(
	context: unknown,
	props: { value: unknown; children?: unknown },
	renderScope: object,
): string {
	const scope = renderScope as SSRScope;
	if (scope.$$ctxValues === null) scope.$$ctxValues = new Map();
	scope.$$ctxValues.set(context, props.value);
	const children = props.children;
	if (children == null) return '';
	// `.tsrx` children are render functions; `.tsx` children are descriptors,
	// arrays, or primitives and must keep the ordinary server serializer.
	return ssrHtml(ssrChildrenHtml(children, scope));
}

function readContext<T>(ctx: Context<T>): T {
	for (let s = CURRENT_SCOPE; s !== null; s = s.parent) {
		if (s.$$ctxValues !== null && s.$$ctxValues.has(ctx)) return s.$$ctxValues.get(ctx) as T;
	}
	return ctx.defaultValue;
}

export function useContext<T>(ctx: Context<T>): T {
	checkCachedHook();
	if (ctx && (ctx as any).$$kind === CONTEXT_TAG) return readContext(ctx);
	// Same cold foreign-context path as `use()` (§6.4).
	return readHostedForeignContext(ctx, 'useContext');
}

// Sentinel thrown by `use(thenable)` on the server when the value isn't resolved
// yet. The nearest `@try` catches it and renders its `@pending` fallback (see the
// compiler's ssrEmitTry) for this pass; render()'s loop then awaits the thenable
// and re-renders. Distinct from real errors, which a Suspense boundary reports
// and leaves for a client render (see ssrTry).
const SSR_SUSPENSE = Symbol('octane.ssr.suspense');
export function ssrIsSuspense(err: unknown): boolean {
	return err === SSR_SUSPENSE;
}

function normalizeThrownServerThenable(error: unknown): unknown {
	if (error === null || typeof error !== 'object') return error;
	if (error instanceof RangeError && FRAME !== null && isStackOverflow(error)) {
		try {
			return serverStackOverflowError(error, FRAME);
		} catch {
			// Building the message needs stack too, and fails with whatever error
			// the exhausted stack produces (a regular expression compiles lazily,
			// so its overflow is a SyntaxError). Rethrow the original; the next
			// component out has more stack.
			return error;
		}
	}
	try {
		if (typeof (error as PromiseLike<unknown>).then !== 'function') return error;
	} catch {
		// An opaque rejection reason need not permit property access. Preserve it
		// as the application threw it instead of replacing it with a probe error.
		return error;
	}
	// Resource readers own their resolved values. Register only retry work, not
	// a synthetic use() occurrence or hydration seed. Each throw gets a fresh
	// registration because the same reader can discover another pending resource.
	if (SUSPENDED !== null) {
		SUSPENDED.push({ promise: error as PromiseLike<unknown>, key: '|throw#' + PU_ID++ });
	}
	const frame = FRAME;
	if (DEFERRED !== null && CURRENT_COMP !== null && frame !== null && !frame.deferred) {
		frame.deferred = true;
		DEFERRED.push({
			comp: CURRENT_COMP,
			props: CURRENT_PROPS,
			parentScope: CURRENT_PARENT_SCOPE,
			frame,
			signalInstanceKey: SIGNAL_COMPONENT_INSTANCE_KEY,
		});
	}
	return SSR_SUSPENSE;
}

// V8's and JavaScriptCore's message for an exhausted call stack.
function isStackOverflow(error: RangeError): boolean {
	return error.message.startsWith('Maximum call stack size exceeded');
}

/**
 * Server rendering recurses once per nested component and does not resume a
 * deep subtree in a fresh task as React's Fizz does, so an exhausted stack
 * fails the render. Name the nesting depth in the RangeError it surfaces. The
 * innermost component whose catch has the stack to build the message
 * converts it, keeping the original as the cause.
 */
function serverStackOverflowError(error: RangeError, frame: Frame): RangeError {
	let depth = 0;
	for (let f: Frame | null = frame; f !== null; f = f.parent) depth++;
	return new RangeError(formatServerError(378, depth), { cause: error });
}

const HYDRATION_SITE_EVENT = Symbol('octane.ssr.hydration-site');

interface HydrationSiteEvent {
	[HYDRATION_SITE_EVENT]: string | number;
	value: unknown;
}

/** A seed its thenable encoded, which the wire carries as text. */
class EncodedSeed {
	readonly text: string;
	constructor(text: string) {
		this.text = text;
	}
}

function recordHydrationSeed(
	serial: unknown[] | null,
	value: unknown,
	directSite?: string,
	thenable?: unknown,
): void {
	if (serial === null) return;
	const encode = (thenable as any)?.[HYDRATION_SEED_ENCODER];
	const text = encode ? encode(value) : undefined;
	if (text !== undefined) value = new EncodedSeed(text);
	serial.push(
		directSite === undefined
			? value
			: {
					[HYDRATION_SITE_EVENT]: directSite,
					value,
				},
	);
}

function recordSkippedHydrationSite(serial: unknown[] | null, directSite?: string): void {
	if (directSite !== undefined) recordHydrationSeed(serial, HYDRATION_SITE_EVENT, directSite);
}

function hasExternalHydrationOwner(thenable: PromiseLike<unknown>): boolean {
	try {
		return (thenable as any)[EXTERNAL_HYDRATION_PROMISE] === true;
	} catch {
		return false;
	}
}

// The `$$kind?: never` intersection rejects octane ELEMENT descriptors, whose
// promise protocol is type-level-only (the React 19 tag gate) and poisoned —
// mirrors the client runtime's `use()` (see NotAnElementDescriptor there).
export function use<T>(
	usable: Context<T> | Store<T, never> | (PromiseLike<T> & { $$kind?: never }),
	siteKey?: ServerHookSlot,
	directSite?: string,
): T;
export function use<T>(
	usable: Context<T> | Store<T, never> | (PromiseLike<T> & { $$kind?: never }),
	siteKey?: ServerHookSlot,
	directSite?: string,
): T {
	checkCachedHook();
	if (devMemoComputeDepth !== 0 && PASS_DEV && process.env.NODE_ENV !== 'production') {
		console.error(
			'Do not call use() inside a useMemo() factory. Cached factories can skip context or promise reads; call use() before useMemo() and memoize the returned value instead.',
		);
	}
	if (usable && (usable as any).$$kind === CONTEXT_TAG) {
		recordSkippedHydrationSite(SERIAL, directSite);
		return readContext(usable as Context<T>);
	}
	const externalOwner = hasExternalHydrationOwner(usable as PromiseLike<unknown>);
	const serial = externalOwner ? null : SERIAL;
	if (externalOwner) recordSkippedHydrationSite(SERIAL, directSite);
	if (usable == null || typeof (usable as any).then !== 'function') {
		if (!externalOwner) recordSkippedHydrationSite(SERIAL, directSite);
		const store = getStoreData<T>(usable);
		if (store) {
			// A client boundary can suspend before reaching this read. Record
			// which snapshots its visible HTML depends on, without sending values.
			if (MARKERS && SERIAL !== null && RESOLVED !== null) {
				const ids = (RESOLVED.storeIds ??= new Map());
				let id = ids.get(store);
				if (id === undefined) {
					id = ids.size + 1;
					ids.set(store, id);
				}
				SERIAL.push({ [HYDRATION_SITE_EVENT]: id });
			}
			return store.initial;
		}
		// Cold path: a FOREIGN host context inside a hosted server pass reads
		// through the installed host hook (§6.4); anything else diagnoses.
		return readHostedForeignContext(usable, 'use');
	}
	// A thenable. Key it by the current FRAME path + the compiler-injected
	// call-site key + a per-frame occurrence index (so a use() inside an @for gets
	// a distinct key per iteration). Scoping to the frame makes the key identical
	// between the pass a boundary first renders, its discovery re-run, and the
	// final full pass, and disjoint across component membranes.
	const base =
		siteKey === undefined
			? '@'
			: typeof siteKey === 'symbol'
				? (siteKey as symbol).toString()
				: String(siteKey);
	const frame = FRAME;
	let n = 0;
	let prefix = ASYNC_SCOPE;
	if (frame !== null) {
		n = nextFrameOccurrence(frame, base);
		prefix = asyncFramePath(frame);
	}
	const key = prefix + '|' + base + '#' + n;

	// SSR parallel-use mirror: a BATCH-registered creation resolves by THENABLE
	// IDENTITY (puMemo keeps the instance stable across passes; puBatch can't
	// know this unwrap's string key). resolvedT holds ONLY batch-registered
	// outcomes, so plain use() sites keep their exact pre-mirror string-key
	// semantics — and the occurrence bump above ALWAYS runs, keeping per-frame
	// occ indices in sync across passes whichever path resolves a site (an
	// identity hit that skipped the bump would shift every later same-base
	// site onto its predecessor's key — @for iterations share the frame).
	if (RESOLVED !== null) {
		const entryT = RESOLVED.pu.resolvedT.get(usable as PromiseLike<unknown>);
		if (entryT !== undefined) {
			// Livelock-guard consumption mark (armed only after a first strike).
			RESOLVED.pu.touched?.add(usable as PromiseLike<unknown>);
			if ('reason' in entryT) throw entryT.reason;
			recordHydrationSeed(serial, entryT.value, directSite, usable);
			return entryT.value as T;
		}
	}
	const resolved = RESOLVED;
	if (resolved !== null && resolved.has(key)) {
		const entry = resolved.get(key)!;
		const thenable = usable as PromiseLike<unknown>;
		// Keep the settled result authoritative when a replay recreates this
		// thenable, but observe the abandoned replacement so a later rejection is
		// handled. The original thenable was already observed on the suspending pass
		// and must not pay for another subscription on every replay.
		if (entry.thenable !== thenable) {
			try {
				thenable.then(NOOP, NOOP);
			} catch {}
		}
		// Rejected on a prior pass → throw. Like any render error, it ships no
		// seed: the nearest Suspense boundary discards its seeds and its client
		// render reads client data, as React's does.
		if ('reason' in entry) throw entry.reason;
		// Resolved → return it, and record it (in render order) for client seeding.
		recordHydrationSeed(serial, entry.value, directSite, usable);
		return entry.value as T;
	}
	// React-compatible instrumented thenables expose their synchronous state on
	// the thenable itself. A custom pending status still receives a no-op probe:
	// Flight-style thenables use that first subscription for lazy initialization,
	// then the streaming scheduler attaches the actual wake-up subscription.
	// Re-check after probing because a thenable may fulfill or reject inline.
	const instrumented = usable as PromiseLike<T> & {
		status?: unknown;
		value?: T;
		reason?: unknown;
	};
	let status = instrumented.status;
	const wasUninstrumented = status === undefined;
	if (status === 'fulfilled') {
		recordHydrationSeed(serial, instrumented.value, directSite, usable);
		return instrumented.value as T;
	}
	if (status === 'rejected') throw instrumented.reason;
	if (wasUninstrumented) {
		// Track an uninstrumented thenable before deciding to suspend. A custom
		// thenable may call either continuation synchronously; in that case the
		// value/error is observable in this same render and no pending arm should
		// ever be published. Native Promises settle in a microtask and continue
		// through the normal streaming retry path.
		instrumented.status = 'pending';
		instrumented.then(
			(value) => {
				if (instrumented.status === 'pending') {
					instrumented.status = 'fulfilled';
					instrumented.value = value;
				}
			},
			(reason) => {
				if (instrumented.status === 'pending') {
					instrumented.status = 'rejected';
					instrumented.reason = reason;
				}
			},
		);
		status = instrumented.status;
		if (status === 'fulfilled') {
			recordHydrationSeed(serial, instrumented.value, directSite, usable);
			return instrumented.value as T;
		}
		if (status === 'rejected') throw instrumented.reason;
	}
	if (!wasUninstrumented && typeof status === 'string') {
		instrumented.then(NOOP, NOOP);
		status = instrumented.status;
		if (status === 'fulfilled') {
			recordHydrationSeed(serial, instrumented.value, directSite, usable);
			return instrumented.value as T;
		}
		if (status === 'rejected') throw instrumented.reason;
	}
	// First time we reach this site this render — record the thenable so render()'s
	// loop can await it, then suspend so the nearest @try shows @pending this pass.
	if (SUSPENDED !== null) SUSPENDED.push({ promise: usable as PromiseLike<unknown>, key });
	// Register the innermost enclosing component as a discovery job (once per
	// component/pass), so render() can re-render just this subtree next round
	// instead of the whole tree. A bare use() at the root captures the root
	// component (CURRENT_COMP set by render()).
	if (DEFERRED !== null && CURRENT_COMP !== null && frame !== null && !frame.deferred) {
		frame.deferred = true;
		DEFERRED.push({
			comp: CURRENT_COMP,
			props: CURRENT_PROPS,
			parentScope: CURRENT_PARENT_SCOPE,
			frame,
			signalInstanceKey: SIGNAL_COMPONENT_INSTANCE_KEY,
		});
	}
	throw SSR_SUSPENSE;
}

// ---------------------------------------------------------------------------
// SSR parallel-use mirror (docs/suspense-parallel-use-plan.md Phase 5) — the
// server twins of the client's useMemo/useBatch emit. The compiler hoists
// memoized use() creations above their unwraps and registers each run in one
// batch, so a body stratum of independent fetches costs ONE network round
// instead of one per use(), and re-runs (discovery rounds, later passes)
// reuse the SAME thenable instances instead of re-firing the fetches.
// ---------------------------------------------------------------------------

// Element-wise Object.is — the client useMemo's deps contract.
function serverDepsEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
	return true;
}

// Synthetic SUSPENDED keys for batch registrations — their outcomes are
// consumed via resolvedT identity, never via this key; it only needs to be
// unique so the settle loops' per-key dedupe doesn't conflate entries.
let PU_ID = 0;

interface ServerPuCreation {
	deps: unknown[];
	value: unknown;
	site: ServerHookSlot | undefined;
	frame: Frame | null;
	nativeWitness?: NativeReadWitness | null | undefined;
}

interface ServerWarmEntry {
	deps: unknown[];
	value: unknown;
	available: boolean;
	nativeWitness?: NativeReadWitness | null | undefined;
}

type ServerMemoEvidence = ServerPuCreation | ServerWarmEntry;

interface NativeServerMemoMode {
	accept: (entry: ServerMemoEvidence) => boolean;
	replay: (entry: ServerMemoEvidence) => void;
	create: (
		compute: () => unknown,
		deps: unknown[],
		site: ServerHookSlot | undefined,
		frame: Frame | null,
	) => ServerPuCreation;
}

interface NativeServerWarmMode {
	accept: (entry: ServerMemoEvidence) => boolean;
	create: (compute: () => unknown, deps: unknown[]) => ServerWarmEntry;
}

/**
 * Cross-pass creation cache. Keyed like use(): frame path + compiler site key
 * + per-frame occurrence, so the key is identical between the pass a boundary
 * first renders, its discovery re-runs, and the final full pass. A hit with
 * equal deps returns the PRIOR pass's value — for a fetch creation that means
 * the same in-flight/settled promise instance, which is what lets puBatch and
 * use() resolve by identity and what stops re-runs duplicating network calls.
 */
export function puMemo<T>(
	fn: () => T,
	deps: unknown[],
	siteKey?: ServerHookSlot,
	native?: NativeServerMemoMode,
): T {
	const res = RESOLVED as ResolvedMap | null;
	if (res === null) return fn();
	const resolvedSiteKey = siteKey === undefined ? undefined : resolveHookSlot(siteKey);
	const base =
		resolvedSiteKey === undefined
			? '@pu'
			: typeof resolvedSiteKey === 'symbol'
				? (resolvedSiteKey as symbol).toString()
				: String(resolvedSiteKey);
	const frame = FRAME;
	let n = 0;
	let prefix = ASYNC_SCOPE;
	if (frame !== null) {
		n = nextFrameOccurrence(frame, base);
		prefix = asyncFramePath(frame);
	}
	const key = prefix + '|' + base + '#' + n;
	const hit = res.pu.created.get(key);
	if (
		hit !== undefined &&
		serverDepsEqual(hit.deps, deps) &&
		(native === undefined || native.accept(hit))
	) {
		if (native !== undefined) native.replay(hit);
		return hit.value as T;
	}
	// Warm adoption: a parent's warm walk may have prefetched this creation
	// (keyed by the shared slot symbol). Deps must match — a drift between the
	// warm-time and render-time props is a clean miss (the orphaned entry dies
	// with the render). The value is adopted once into the frame-keyed created
	// cache; its unavailable warm tombstone prevents later speculative refetches.
	if (siteKey !== undefined) {
		const wlist = res.pu.warm.get(siteKey);
		if (wlist !== undefined) {
			for (let i = 0; i < wlist.length; i++) {
				const warmed = wlist[i];
				if (serverDepsEqual(warmed.deps, deps)) {
					if (!warmed.available || (native !== undefined && !native.accept(warmed))) continue;
					warmed.available = false;
					const value = warmed.value;
					const creation: ServerPuCreation = {
						deps,
						value,
						site: resolvedSiteKey,
						frame,
					};
					if (native !== undefined) {
						creation.nativeWitness = warmed.nativeWitness;
						native.replay(creation);
					}
					res.pu.created.set(key, creation);
					return value as T;
				}
			}
		}
	}
	const creation =
		native === undefined
			? { deps, value: fn(), site: resolvedSiteKey, frame }
			: native.create(fn, deps, resolvedSiteKey, frame);
	res.pu.created.set(key, creation);
	return creation.value as T;
}

function nativeServerMemoEvidenceValid(entry: ServerMemoEvidence): boolean {
	return entry.nativeWitness !== undefined && validateNativeReadWitness(entry.nativeWitness);
}

function replayNativeServerMemo(entry: ServerMemoEvidence): void {
	replayNativeReadWitness(entry.nativeWitness);
}

function createNativeServerMemo(
	compute: () => unknown,
	deps: unknown[],
	site: ServerHookSlot | undefined,
	frame: Frame | null,
): ServerPuCreation {
	const token = beginNativeReadWitness();
	let completed = false;
	let value: unknown;
	let nativeWitness: NativeReadWitness | null;
	try {
		value = compute();
		completed = true;
	} finally {
		nativeWitness = finishNativeReadWitness(token, completed);
	}
	return { deps, value, site, frame, nativeWitness };
}

const NATIVE_SERVER_MEMO_MODE: NativeServerMemoMode = {
	accept: nativeServerMemoEvidenceValid,
	replay: replayNativeServerMemo,
	create: createNativeServerMemo,
};

/** @internal Native evidence shares the existing cross-pass creation cache. */
export function nativePuMemo<T>(fn: () => T, deps: unknown[], siteKey?: ServerHookSlot): T {
	return puMemo(fn, deps, siteKey, NATIVE_SERVER_MEMO_MODE);
}

/**
 * Register every unresolved thenable of a hoisted-creation run with the render
 * loop, then suspend ONCE — the loop awaits them together and records their
 * outcomes by identity (resolvedT), so the next pass's use() unwraps all
 * succeed in one go. Already-registered-but-unsettled thenables (streaming
 * re-passes render between waves) still force the suspend but are not pushed
 * again. Falls through silently when everything is already resolved.
 */
export function puBatch(thenables: unknown[], warm?: () => void): void {
	// Compiler registration form. Keep the plan lazy so synchronous component
	// trees perform no speculative walk and allocate no warm entries.
	if (thenables.length === 0) {
		if (warm !== undefined) ACTIVE_PU_WARM_PLANS.push(warm);
		return;
	}
	const res = RESOLVED as ResolvedMap | null;
	const pu = res !== null ? res.pu : null;
	// Livelock guard tripped (observeSuspenseWave): keep the status probes below
	// (they feed resolvedT for settled instances) but register nothing and never
	// suspend — the first unresolved use() after this call suspends under its
	// stable string key instead, and key replay completes the render.
	const disabled = pu !== null && pu.batchDisabled === true;
	let pending = false;
	for (let i = 0; i < thenables.length; i++) {
		const t = thenables[i] as PromiseLike<unknown> | null | undefined;
		if (t == null || typeof (t as any).then !== 'function') continue;
		if (pu !== null && pu.resolvedT.has(t)) {
			// Livelock-guard consumption mark (armed only after a first strike).
			pu.touched?.add(t);
			continue;
		}
		// `puBatch` runs before the corresponding use() calls, so it must perform
		// the same status probe for already-instrumented thenables. Otherwise the
		// batch suspends before use() can trigger a Flight-style lazy subscription.
		const instrumented = t as PromiseLike<unknown> & {
			status?: unknown;
			value?: unknown;
			reason?: unknown;
		};
		let status = instrumented.status;
		const wasUninstrumented = status === undefined;
		if (wasUninstrumented) {
			instrumented.status = 'pending';
			instrumented.then(
				(value) => {
					if (instrumented.status === 'pending') {
						instrumented.status = 'fulfilled';
						instrumented.value = value;
					}
				},
				(reason) => {
					if (instrumented.status === 'pending') {
						instrumented.status = 'rejected';
						instrumented.reason = reason;
					}
				},
			);
			status = instrumented.status;
		}
		if (
			!wasUninstrumented &&
			typeof status === 'string' &&
			status !== 'fulfilled' &&
			status !== 'rejected'
		) {
			instrumented.then(NOOP, NOOP);
			status = instrumented.status;
		}
		if (status === 'fulfilled') {
			pu?.resolvedT.set(t, { value: instrumented.value });
			continue;
		}
		if (status === 'rejected') {
			pu?.resolvedT.set(t, { reason: instrumented.reason });
			continue;
		}
		pending = true;
		// Re-registering a still-pending thenable on a later pass is deliberate:
		// the STREAMING loop awaits each pass's SUSPENDED list, so dropping a
		// pending entry would strand its boundary. Duplicate registrations are
		// harmless — synthetic keys are unique, and awaiting a promise twice
		// just records the same outcome twice.
		if (!disabled && SUSPENDED !== null) SUSPENDED.push({ promise: t, key: '|pu#' + PU_ID++ });
	}
	if (!pending || disabled) return;
	// About to suspend — run the warm walk first (the compiler passes the thunk
	// on the active component stack): descendant components' independent creations
	// start AND register with this round via warmMemo, so their data resolves
	// before their bodies ever run — component depth collapses to true
	// data-dependency depth. Speculative: a throwing plan just means fewer
	// prefetches.
	if (ACTIVE_PU_WARM_PLANS.length !== 0 || warm !== undefined) {
		const previousClaims = CURRENT_PU_WARM_CLAIMS;
		CURRENT_PU_WARM_CLAIMS = new Set();
		try {
			for (let i = 0; i < ACTIVE_PU_WARM_PLANS.length; i++) {
				CURRENT_PU_WARM_CLAIMS = new Set();
				try {
					ACTIVE_PU_WARM_PLANS[i]();
				} catch {
					// Independent speculative plans cannot block adjacent warming.
				}
			}
			if (warm !== undefined) {
				CURRENT_PU_WARM_CLAIMS = new Set();
				try {
					warm();
				} catch {
					/* speculative */
				}
			}
		} finally {
			CURRENT_PU_WARM_CLAIMS = previousClaims;
		}
	}
	// Same discovery-job bookkeeping as a suspending use(): register the
	// innermost enclosing component so the render loop can re-run just this
	// subtree next round.
	const frame = FRAME;
	if (DEFERRED !== null && CURRENT_COMP !== null && frame !== null && !frame.deferred) {
		frame.deferred = true;
		DEFERRED.push({
			comp: CURRENT_COMP,
			props: CURRENT_PROPS,
			parentScope: CURRENT_PARENT_SCOPE,
			frame,
			signalInstanceKey: SIGNAL_COMPONENT_INSTANCE_KEY,
		});
	}
	throw SSR_SUSPENSE;
}

// Warm-walk recursion depth cap — a backstop for recursive components the
// compiler cannot prove finite (mirrors the client's cap).
let WARM_DEPTH = 0;
const WARM_DEPTH_CAP = 64;
// Per-slot occurrence queues are render-local and must remain complete: dropping
// their FIFO head would give a repeated component a later instance's value.

/**
 * Start (and cache) one prefetched creation from a component's compiled fetch
 * plan (`Comp.__warm`). Each plan occurrence claims one matching (slot, deps)
 * entry, so later passes reuse concrete work while repeated equal-dependency
 * instances still start separately. The resulting thenable is REGISTERED with
 * the render loop so the current round awaits it — that is the whole point: the
 * descendant's data settles before its body runs, and its unwraps then resolve
 * by identity (resolvedT). Speculative: a throwing creation is simply not
 * warmed. Returns the claimed/created value so a memoized child PROP printed
 * into a warmChild plan hands the real value to the descent instead of
 * re-evaluating its creation (undefined when nothing could be claimed or
 * created — the descent then just prefetches less).
 */
export function warmMemo(
	compute: () => unknown,
	deps: unknown[],
	slot: ServerHookSlot,
	native?: NativeServerWarmMode,
): unknown {
	const res = RESOLVED;
	if (res === null) return undefined;
	const warm = res.pu.warm;
	let list = warm.get(slot);
	if (list !== undefined) {
		for (let i = 0; i < list.length; i++) {
			const entry = list[i];
			if (
				!serverDepsEqual(entry.deps, deps) ||
				CURRENT_PU_WARM_CLAIMS?.has(entry) ||
				(native !== undefined && !native.accept(entry))
			)
				continue;
			CURRENT_PU_WARM_CLAIMS?.add(entry);
			return entry.value; // this concrete occurrence already ran or warmed
		}
	}
	// A parent plan recurses through the currently-rendering source component as
	// well as earlier siblings. Claim every matching created occurrence across
	// the current render request, not only frame ancestors, before speculating.
	let activeCreation: ServerPuCreation | undefined;
	for (const created of res.pu.created.values()) {
		if (
			created.site === slot &&
			serverDepsEqual(created.deps, deps) &&
			!CURRENT_PU_WARM_CLAIMS?.has(created) &&
			(native === undefined || native.accept(created))
		) {
			activeCreation = created;
			break;
		}
	}
	if (activeCreation !== undefined) {
		CURRENT_PU_WARM_CLAIMS?.add(activeCreation);
		if (list === undefined) {
			list = [];
			warm.set(slot, list);
		}
		// available:false — the render pass owns this creation under its own
		// frame key; the tombstone only blocks a later speculative refetch. The
		// value still rides along so warm-plan PROP claims can hand it onward.
		const entry: ServerWarmEntry = { deps, value: activeCreation.value, available: false };
		if (native !== undefined) entry.nativeWitness = activeCreation.nativeWitness;
		list.push(entry);
		CURRENT_PU_WARM_CLAIMS?.add(entry);
		return activeCreation.value;
	}
	let entry: ServerWarmEntry;
	try {
		entry =
			native === undefined
				? { deps, value: compute(), available: true }
				: native.create(compute, deps);
	} catch {
		return undefined;
	}
	const value = entry.value;
	if (list === undefined) {
		list = [];
		warm.set(slot, list);
	}
	list.push(entry);
	CURRENT_PU_WARM_CLAIMS?.add(entry);
	if (
		value != null &&
		typeof (value as any).then === 'function' &&
		!res.pu.resolvedT.has(value as PromiseLike<unknown>)
	) {
		if (SUSPENDED !== null)
			SUSPENDED.push({ promise: value as PromiseLike<unknown>, key: '|pu#' + PU_ID++ });
	}
	return value;
}

function createNativeServerWarm(compute: () => unknown, deps: unknown[]): ServerWarmEntry {
	const token = beginNativeReadWitness(true);
	let completed = false;
	let value: unknown;
	let nativeWitness: NativeReadWitness | null;
	try {
		value = compute();
		completed = true;
	} finally {
		nativeWitness = finishNativeReadWitness(token, completed);
	}
	return { deps, value, available: true, nativeWitness };
}

const NATIVE_SERVER_WARM_MODE: NativeServerWarmMode = {
	accept: nativeServerMemoEvidenceValid,
	create: createNativeServerWarm,
};

/** @internal Warmed reads become request-owned only when the real body adopts them. */
export function nativeWarmMemo(
	compute: () => unknown,
	deps: unknown[],
	slot: ServerHookSlot,
): unknown {
	return warmMemo(compute, deps, slot, NATIVE_SERVER_WARM_MODE);
}

/**
 * Recurse the warm walk into a child component's compiled fetch plan
 * (`Comp.__warm`, attached by compileServerComponent when the child's
 * reachability and props are provably independent of suspended values).
 * No-ops for components without a plan.
 */
export function warmChild(comp: any, props: any): void {
	if (comp == null) return;
	const plan = comp.__warm;
	if (typeof plan !== 'function') return;
	if (WARM_DEPTH >= WARM_DEPTH_CAP) return;
	WARM_DEPTH++;
	try {
		plan(props);
	} catch {
		/* speculative */
	} finally {
		WARM_DEPTH--;
	}
}

// ---------------------------------------------------------------------------
// lazy — React's code-splitting wrapper, server semantics.
// ---------------------------------------------------------------------------

// Distinguishes lazy payloads in the render loop's suspense cache. Payload state
// lives on the wrapper itself (module-level, like the client), so the key only
// has to be unique per lazy() call — not per frame like use()'s data keys.
let LAZY_ID = 0;

function resolveLazyModule(mod: any): ServerComponent {
	let comp = mod;
	if (mod != null) {
		const defaultExport = mod.default;
		if (defaultExport !== undefined) comp = defaultExport;
	}
	if (typeof comp !== 'function' || (comp as any)[LAZY_COMPONENT] === true) {
		throw new Error(
			formatServerError(
				10,
				(comp as any)?.[LAZY_COMPONENT] === true ? 'lazy component' : typeof comp,
			),
		);
	}
	return comp as ServerComponent;
}

/**
 * React's `lazy(load)` — the server mirror of the client wrapper. Unresolved,
 * it records its promise for render()'s await loop and throws the suspense
 * sentinel, so `renderToString` emits the nearest `@pending` fallback for the
 * pass and `prerender` awaits the module and re-renders. Once fulfilled it
 * tail-calls the loaded server component. Deliberately does NOT go through
 * `use()` — a module namespace must never enter the client-seed stream
 * (`SERIAL`), which serializes resolved use() values in render order.
 */
export function lazy<C>(load: () => PromiseLike<{ default: C } | C>): C & { displayName?: string } {
	let status: 'uninitialized' | 'pending' | 'fulfilled' | 'rejected' = 'uninitialized';
	let result: any = null; // fulfilled → module value; rejected → the reason
	let promise: PromiseLike<unknown> | null = null;
	const key = '|lazy#' + LAZY_ID++;
	let displayName: string | undefined;
	let resolvedName = 'Lazy';
	const callResolved = (props: any, scope: SSRScope, extra?: any): unknown => {
		// Access `.default` only during rendering; introspection must not load the
		// module or invoke a possibly throwing accessor.
		const comp = resolveLazyModule(result);
		resolvedName = (comp as any).displayName || comp.name || 'Lazy';
		return comp(lazyResolvedProps(comp, props), scope, extra);
	};
	const lazyWrapper = (props: any, scope: SSRScope, extra?: any): unknown => {
		if (status === 'fulfilled') {
			return callResolved(props, scope, extra);
		}
		if (status === 'rejected') throw result;
		if (status === 'uninitialized') {
			try {
				const loaded = load();
				promise = loaded;
				loaded.then(
					(mod: any) => {
						if (status === 'uninitialized' || status === 'pending') {
							status = 'fulfilled';
							result = mod;
						}
					},
					(err: any) => {
						if (status === 'uninitialized' || status === 'pending') {
							status = 'rejected';
							result = err;
						}
					},
				);
			} catch (error) {
				// Do not publish a pending payload until loader and subscription setup
				// both complete. Synchronous failures are retried on the next render.
				if (status === 'uninitialized') promise = null;
				throw error;
			}
			if (status === 'uninitialized') status = 'pending';
			const settledStatus = status as 'pending' | 'fulfilled' | 'rejected';
			if (settledStatus === 'fulfilled') {
				return callResolved(props, scope, extra);
			}
			if (settledStatus === 'rejected') throw result;
		}
		// Same suspend bookkeeping as use(thenable), minus the SERIAL seed push.
		if (SUSPENDED !== null) SUSPENDED.push({ promise: promise!, key });
		const frame = FRAME;
		if (DEFERRED !== null && CURRENT_COMP !== null && frame !== null && !frame.deferred) {
			frame.deferred = true;
			DEFERRED.push({
				comp: CURRENT_COMP,
				props: CURRENT_PROPS,
				parentScope: CURRENT_PARENT_SCOPE,
				frame,
				signalInstanceKey: SIGNAL_COMPONENT_INSTANCE_KEY,
			});
		}
		throw SSR_SUSPENSE;
	};
	Object.defineProperty(lazyWrapper, LAZY_COMPONENT, {
		get() {
			return this === lazyWrapper;
		},
	});
	Object.defineProperty(lazyWrapper, 'displayName', {
		configurable: true,
		get: () => displayName ?? resolvedName,
		set: (value: string | undefined) => {
			displayName = value;
		},
	});
	return lazyWrapper as unknown as C & { displayName?: string };
}

// ---------------------------------------------------------------------------
// Hooks — server semantics. All accept the compiler-injected trailing slot
// symbol. Most ignore it (a server render has no cross-render tracking), but
// useState/useReducer key their render-phase-update records by it (see the
// stateHook machinery above ssrRenderComponent).
// ---------------------------------------------------------------------------

export function useState<T = undefined>(): [
	T | undefined,
	(next: T | undefined | ((value: T | undefined) => T | undefined)) => void,
	() => T | undefined,
];
export function useState<T>(
	initial: T | (() => T),
	slot?: ServerHookSlot,
): [T, (next: T | ((value: T) => T)) => void, () => T];
export function useState<T>(
	initial?: T | (() => T),
	slot?: ServerHookSlot,
): [T, (next: T | ((value: T) => T)) => void, () => T] {
	// Compiled calls pass a separate slot. Preserve legacy lone-slot calls outside
	// a custom path while keeping aliases' authored Symbol initial values inside it.
	if (
		slot === undefined &&
		typeof initial === 'symbol' &&
		arguments.length === 1 &&
		(HOOK_SLOT_PATH.length === 0 || MANUAL_HOOK_DRIVER?.active === true)
	) {
		slot = initial;
		initial = undefined as T;
	}
	return stateHook<T, any>(
		basicStateReducer as (s: T, a: any) => T,
		() => (typeof initial === 'function' ? (initial as () => T)() : (initial as T)),
		slot,
	) as [T, (next: any) => void, () => T];
}

/** @internal Server counterpart: no external integration callback runs during SSR. */
export function __useCommittedState<T>(
	initial: T | (() => T),
	slot: ServerHookSlot | undefined,
): [T, (next: T | ((value: T) => T)) => void, (next: T | ((value: T) => T)) => void] {
	const [value, setter] = useState(initial, slot);
	return [value, setter, setter];
}

/** Compiler-emitted useState variant for a tuple whose third member is observable. */
export function __useStateWithGetter<T>(
	initial: T | (() => T),
	slot?: ServerHookSlot,
): [T, (next: T | ((value: T) => T)) => void, () => T];
export function __useStateWithGetter<T>(
	initial: T | (() => T),
	slot?: ServerHookSlot,
): [T, (next: T | ((value: T) => T)) => void, () => T] {
	// Mirror the public hook's legacy lone-slot compatibility before creating
	// the getter cell, preserving authored alias arguments inside a custom path.
	if (
		slot === undefined &&
		typeof initial === 'symbol' &&
		arguments.length === 1 &&
		(HOOK_SLOT_PATH.length === 0 || MANUAL_HOOK_DRIVER?.active === true)
	) {
		slot = initial;
		initial = undefined as T;
	}
	return stateHook<T, any>(
		basicStateReducer as (s: T, a: any) => T,
		() => (typeof initial === 'function' ? (initial as () => T)() : initial),
		slot,
		true,
	) as [T, (next: T | ((value: T) => T)) => void, () => T];
}

export interface LinkedStatePrevious<Source, Value> {
	source: Source;
	value: Value;
}

export interface LinkedStateOptions<Source, Value> {
	sourceEqual?: (previous: Source, next: Source) => boolean;
	valueEqual?: (previous: Value, next: Value) => boolean;
}

function linkedStateHook<Source, Value>(
	source: Source,
	reconcile: (source: Source, previous: LinkedStatePrevious<Source, Value> | undefined) => Value,
	optionsOrSlot: LinkedStateOptions<Source, Value> | ServerHookSlot | undefined,
	maybeSlot: ServerHookSlot | undefined,
	withGetter: boolean,
): [Value, (next: Value | ((previous: Value) => Value)) => void, (() => Value)?] {
	const options =
		optionsOrSlot !== null && typeof optionsOrSlot === 'object' ? optionsOrSlot : undefined;
	const slot = maybeSlot ?? (options === undefined ? optionsOrSlot : undefined);
	const position = hookPosition(slot);
	if (position === null) {
		const value = reconcile(source, undefined);
		return withGetter ? [value, NOOP, () => value] : [value, NOOP];
	}

	const { hp, list, index } = position;
	let record = list[index] as LinkedHookRec<Source, Value> | undefined;
	const sourceEqual = options?.sourceEqual ?? Object.is;
	const valueEqual = options?.valueEqual ?? Object.is;
	if (record === undefined) {
		const initial = reconcile(source, undefined);
		const current: LinkedHookRec<Source, Value> = {
			source,
			value: initial,
			pendingValue: initial,
			queue: [],
			valueEqual,
			dispatch(action) {
				if (hp !== HOOK_PASS) return;
				const previous = current.pendingValue;
				const next =
					typeof action === 'function' ? (action as (previous: Value) => Value)(previous) : action;
				if (current.valueEqual(previous, next)) return;
				current.pendingValue = next;
				current.queue.push(next);
				hp.update = true;
			},
		};
		list[index] = record = current;
	} else {
		if (record.queue.length !== 0) {
			record.value = record.pendingValue;
			record.queue.length = 0;
		}
		record.valueEqual = valueEqual;
		if (!sourceEqual(record.source, source)) {
			const previous = { source: record.source, value: record.value };
			const next = reconcile(source, previous);
			record.value = valueEqual(record.value, next) ? record.value : next;
			record.pendingValue = record.value;
			record.source = source;
		}
	}

	if (!withGetter) return [record.value, record.dispatch];
	const getter = (record.getter ??= () => record.pendingValue);
	return [record.value, record.dispatch, getter];
}

// `Value` is the reconciler's return type and `Previous` the type of
// `previous.value`; the client `useLinkedState` declaration explains the split.
type LinkedStateValue<Value, Previous> = unknown extends Previous ? Value : Previous;
type LinkedStateTuple<Value> = [
	Value,
	(next: Value | ((previous: Value) => Value)) => void,
	() => Value,
];

export function useLinkedState<Source, Value extends Previous, Previous = Value>(
	source: Source,
	reconcile: (source: Source, previous: LinkedStatePrevious<Source, Previous> | undefined) => Value,
	options?: LinkedStateOptions<Source, Previous>,
	slot?: ServerHookSlot,
): LinkedStateTuple<LinkedStateValue<Value, Previous>>;
export function useLinkedState<Source, Value>(
	source: Source,
	reconcile: (source: Source, previous: LinkedStatePrevious<Source, Value> | undefined) => Value,
	optionsOrSlot?: LinkedStateOptions<Source, Value> | ServerHookSlot,
	maybeSlot?: ServerHookSlot,
): [Value, (next: Value | ((previous: Value) => Value)) => void, () => Value] {
	return linkedStateHook(source, reconcile, optionsOrSlot, maybeSlot, false) as [
		Value,
		(next: Value | ((previous: Value) => Value)) => void,
		() => Value,
	];
}

/** Compiler-emitted linked-state variant when its latest-value getter is observed. */
export function __useLinkedStateWithGetter<Source, Value extends Previous, Previous = Value>(
	source: Source,
	reconcile: (source: Source, previous: LinkedStatePrevious<Source, Previous> | undefined) => Value,
	options?: LinkedStateOptions<Source, Previous>,
	slot?: ServerHookSlot,
): LinkedStateTuple<LinkedStateValue<Value, Previous>>;
export function __useLinkedStateWithGetter<Source, Value>(
	source: Source,
	reconcile: (source: Source, previous: LinkedStatePrevious<Source, Value> | undefined) => Value,
	optionsOrSlot?: LinkedStateOptions<Source, Value> | ServerHookSlot,
	maybeSlot?: ServerHookSlot,
): [Value, (next: Value | ((previous: Value) => Value)) => void, () => Value] {
	return linkedStateHook(source, reconcile, optionsOrSlot, maybeSlot, true) as [
		Value,
		(next: Value | ((previous: Value) => Value)) => void,
		() => Value,
	];
}

export function useReducer<S, A, I = S>(
	reducer: (s: S, a: A) => S,
	initialArg: I,
	initOrSlot?: ((arg: I) => S) | symbol,
	maybeSlot?: ServerHookSlot,
): [S, ReducerDispatch<A>, () => S];
export function useReducer<S, A, I = S>(
	reducer: (s: S, a: A) => S,
	initialArg: I,
	initOrSlot?: ((arg: I) => S) | symbol | string,
	maybeSlot?: ServerHookSlot,
): [S, ReducerDispatch<A>, () => S] {
	const init = typeof initOrSlot === 'function' ? initOrSlot : undefined;
	const slot = maybeSlot !== undefined ? maybeSlot : initOrSlot;
	return stateHook<S, A>(
		reducer,
		() => (init ? init(initialArg) : (initialArg as unknown as S)),
		slot,
	) as [S, ReducerDispatch<A>, () => S];
}

/** Compiler-emitted useReducer variant for a tuple whose third member is observable. */
export function __useReducerWithGetter<S, A, I = S>(
	reducer: (s: S, a: A) => S,
	initialArg: I,
	initOrSlot?: ((arg: I) => S) | symbol,
	maybeSlot?: ServerHookSlot,
): [S, ReducerDispatch<A>, () => S];
export function __useReducerWithGetter<S, A, I = S>(
	reducer: (s: S, a: A) => S,
	initialArg: I,
	initOrSlot?: ((arg: I) => S) | symbol | string,
	maybeSlot?: ServerHookSlot,
): [S, ReducerDispatch<A>, () => S] {
	const init = typeof initOrSlot === 'function' ? initOrSlot : undefined;
	const slot = maybeSlot !== undefined ? maybeSlot : initOrSlot;
	return stateHook<S, A>(
		reducer,
		() => (init ? init(initialArg) : (initialArg as unknown as S)),
		slot,
		true,
	) as [S, ReducerDispatch<A>, () => S];
}

// Effects never run on the server. An islands shell never runs them on the
// client either, so a development render can witness each one it reaches.
export function useEffect(
	fn: Parameters<typeof ClientUseEffect>[0],
	deps?: readonly unknown[] | null,
	slot?: ServerHookSlot,
): void;
export function useEffect(): void {
	checkCachedHook();
	if (SHELL_WITNESS !== null && process.env.NODE_ENV !== 'production')
		witnessShellHook('useEffect', useEffect);
}
export function useLayoutEffect(
	fn: Parameters<typeof ClientUseEffect>[0],
	deps?: readonly unknown[] | null,
	slot?: ServerHookSlot,
): void;
export function useLayoutEffect(): void {
	checkCachedHook();
	if (SHELL_WITNESS !== null && process.env.NODE_ENV !== 'production')
		witnessShellHook('useLayoutEffect', useLayoutEffect);
}
export function useLayoutSnapshot<T>(
	measure: () => T,
	options: LayoutSnapshotOptionsWithInitial<T>,
	slot?: ServerHookSlot,
): T;
export function useLayoutSnapshot<T>(
	measure: () => T,
	options?: LayoutSnapshotOptions<T>,
	slot?: ServerHookSlot,
): T | undefined;
export function useLayoutSnapshot<T>(
	_measure: () => T,
	options?: LayoutSnapshotOptions<any> | symbol,
	slot?: ServerHookSlot,
): T | undefined {
	if (SHELL_WITNESS !== null && process.env.NODE_ENV !== 'production')
		witnessShellHook('useLayoutSnapshot', useLayoutSnapshot);
	if (typeof options === 'symbol') {
		if (slot === undefined) slot = options;
		options = undefined;
	}
	return serverLayoutSnapshot(options, slot);
}
export function useTrackedLayoutSnapshot<T>(
	measure: () => T,
	options: LayoutSnapshotOptionsWithInitial<T>,
	inputs?: readonly unknown[] | null,
	slot?: ServerHookSlot,
): T;
export function useTrackedLayoutSnapshot<T>(
	measure: () => T,
	options: LayoutSnapshotOptions<T>,
	inputs?: readonly unknown[] | null,
	slot?: ServerHookSlot,
): T | undefined;
export function useTrackedLayoutSnapshot<T>(
	_measure: () => T,
	options: LayoutSnapshotOptions<any>,
	inputs?: readonly unknown[] | null | symbol,
	slot?: ServerHookSlot,
): T | undefined {
	if (SHELL_WITNESS !== null && process.env.NODE_ENV !== 'production')
		witnessShellHook('useTrackedLayoutSnapshot', useTrackedLayoutSnapshot);
	if (slot === undefined && typeof inputs === 'symbol') slot = inputs;
	return serverLayoutSnapshot(options, slot);
}
function serverLayoutSnapshot<T>(
	options: LayoutSnapshotOptions<any> | undefined,
	slot: ServerHookSlot | undefined,
): T | undefined {
	const position = hookPosition(slot);
	if (position === null) return options?.initial;
	// A server render may retry after a render-phase update. The initial snapshot
	// belongs to the hook's first pass, just as on the client. Nothing dispatches
	// to it, so it needs no state queue or dispatcher.
	let record = position.list[position.index] as LayoutSnapshotHookRec | undefined;
	if (record === undefined) {
		record = { snapshot: options?.initial };
		position.list[position.index] = record;
	}
	return record.snapshot as T | undefined;
}
// Insertion effects inject styles the server render already emitted.
export function useInsertionEffect(
	fn: Parameters<typeof ClientUseEffect>[0],
	deps?: readonly unknown[] | null,
	slot?: ServerHookSlot,
): void;
export function useInsertionEffect(): void {
	checkCachedHook();
}
export function useImperativeHandle<T>(
	ref: Parameters<typeof ClientUseImperativeHandle<T>>[0],
	factory: () => T,
	deps?: readonly unknown[] | null,
	slot?: ServerHookSlot,
): void;
export function useImperativeHandle(): void {
	checkCachedHook();
	if (SHELL_WITNESS !== null && process.env.NODE_ENV !== 'production')
		witnessShellHook('useImperativeHandle', useImperativeHandle);
}

let devMemoComputeDepth = 0;

function memoHookValue<T>(
	input: T | (() => T),
	compute: boolean,
	depsOrSlot?: readonly unknown[] | null | ServerHookSlot,
	maybeSlot?: ServerHookSlot,
): T {
	const deps = Array.isArray(depsOrSlot) ? depsOrSlot : null;
	const slot =
		maybeSlot ?? (Array.isArray(depsOrSlot) || depsOrSlot === null ? undefined : depsOrSlot);
	// `null` means recompute every pass. Omitted dependency arrays reach the
	// runtime as compiler-inferred arrays, preserving Octane's documented API.
	if (deps === null) {
		checkCachedHook();
		return compute ? (input as () => T)() : (input as T);
	}
	const position = hookPosition(slot);
	if (position === null)
		return compute ? (input as (...deps: readonly unknown[]) => T)(...deps) : (input as T);
	let rec = position.list[position.index] as MemoHookRec | undefined;
	if (rec === undefined) {
		rec = {
			value: compute ? (input as (...deps: readonly unknown[]) => T)(...deps) : input,
			deps: deps.slice(),
		};
		position.list[position.index] = rec;
	} else if (!serverDepsEqual(rec.deps, deps)) {
		rec.value = compute ? (input as (...deps: readonly unknown[]) => T)(...deps) : input;
		rec.deps = deps.slice();
	}
	return rec.value as T;
}

export function useMemo<T>(
	compute: () => T,
	deps?: readonly unknown[] | null,
	slot?: ServerHookSlot,
): T;
export function useMemo<T>(
	compute: () => T,
	depsOrSlot?: readonly unknown[] | null | ServerHookSlot,
	maybeSlot?: ServerHookSlot,
): T {
	if (process.env.NODE_ENV !== 'production') {
		devMemoComputeDepth++;
		try {
			return memoHookValue<T>(compute, true, depsOrSlot, maybeSlot);
		} finally {
			devMemoComputeDepth--;
		}
	}
	return memoHookValue<T>(compute, true, depsOrSlot, maybeSlot);
}

export function useCallback<F>(fn: F, deps?: readonly unknown[] | null, slot?: ServerHookSlot): F;
export function useCallback<F>(
	fn: F,
	depsOrSlot?: readonly unknown[] | null | ServerHookSlot,
	maybeSlot?: ServerHookSlot,
): F {
	return memoHookValue<F>(fn, false, depsOrSlot, maybeSlot);
}

export function useRef<T = undefined>(): { current: T | undefined };
export function useRef<T>(initial: T, slot?: ServerHookSlot): { current: T };
// React 19's nullable overloads: `useRef<HTMLElement>(null)` admits its initializer.
export function useRef<T>(initial: T | null, slot?: ServerHookSlot): { current: T | null };
export function useRef<T>(
	initial: T | undefined,
	slot?: ServerHookSlot,
): { current: T | undefined };
export function useRef<T>(initial?: T, slot?: ServerHookSlot): { current: T | undefined } {
	// Legacy lone-slot calls remain valid outside custom paths. Compiled spread
	// calls use the path for identity and preserve the original argument count.
	if (
		slot === undefined &&
		typeof initial === 'symbol' &&
		arguments.length === 1 &&
		(HOOK_SLOT_PATH.length === 0 || MANUAL_HOOK_DRIVER?.active === true)
	) {
		slot = initial;
		initial = undefined;
	}
	const position = hookPosition(slot);
	if (position === null) return { current: initial };
	let rec = position.list[position.index] as RefHookRec | undefined;
	if (rec === undefined) {
		rec = { ref: { current: initial } };
		position.list[position.index] = rec;
	}
	return rec.ref as { current: T | undefined };
}

export function useLazyRef<T>(factory: () => T, slot?: symbol): { current: T };
export function useLazyRef<T>(factory: () => T, slot?: ServerHookSlot): { current: T } {
	const position = hookPosition(slot);
	if (position === null) return { current: factory() };
	let rec = position.list[position.index] as RefHookRec | undefined;
	if (rec === undefined) {
		rec = { ref: { current: factory() } };
		position.list[position.index] = rec;
	}
	return rec.ref as { current: T };
}

/** Capture a render value once for the lifetime of this hook. */
export function useInitialValue<T>(initial: T | (() => T), slot?: symbol): NoInfer<T> {
	return typeof initial === 'function'
		? useLazyRef(initial as () => T, slot).current
		: useRef(initial, slot).current;
}

/** React's `useDebugValue` — devtools-only on the client, no-op everywhere. */
export function useDebugValue(_value?: unknown, _format?: unknown, _slot?: ServerHookSlot): void;
export function useDebugValue(_value?: unknown, _format?: unknown): void {
	checkCachedHook();
}

/**
 * React DOM's `requestFormReset` — a server no-op (there is no DOM form to
 * reset; the client runtime owns the real implementation). Exported so
 * isomorphic component code resolves under the server build.
 */
export function requestFormReset(_form?: unknown): void {}

export function useId(slot?: ServerHookSlot): string;
export function useId(): string {
	checkCachedHook();
	// Same root-local namespace/counter shape as the client hydration pass.
	return formatUseId(ID_PREFIX, ID_COUNTER++);
}

function throwOnServerEffectEventCall(): never {
	throw new Error(formatServerError(11));
}

export function useEffectEvent<F extends (...args: any[]) => any>(fn: F, slot?: ServerHookSlot): F;
export function useEffectEvent<F>(_fn: F): F {
	checkCachedHook();
	// A server pass may declare an Effect Event so the same component can hydrate,
	// but invoking it during render is forbidden. React deliberately returns one
	// shared thrower here, so server-rendered Effect Event identities are not a
	// meaningful contract either.
	return throwOnServerEffectEventCall as unknown as F;
}

export function useTransition(
	slot?: ServerHookSlot,
): [boolean, (fn: () => void | Promise<unknown>) => void];
export function useTransition(): [boolean, (fn: () => void | Promise<unknown>) => void] {
	checkCachedHook();
	return [false, NOOP];
}

/** No elapsed time on the server: hydrate from the input itself. */
export function useDebouncedValue<T extends DebouncedScalar>(
	value: T,
	delayMs: number,
	slot?: symbol,
): T {
	checkCachedHook();
	if (!validDebounce(value, delayMs, slot, arguments.length))
		throw new TypeError(formatServerError(380));
	return value;
}

export function useDeferredValue<T>(value: T, ...rest: any[]): T;
export function useDeferredValue<T>(
	value: T,
	initialValueOrSlot: unknown = undefined,
	_slot?: unknown,
): T {
	checkCachedHook();
	// Optional initialValue precedes the trailing slot symbol.
	return arguments.length >= 3 ? (initialValueOrSlot as T) : value;
}

export function useSyncExternalStore<T>(
	_subscribe: unknown,
	getSnapshot: () => T,
	...rest: any[]
): T;
export function useSyncExternalStore<T>(
	_subscribe: unknown,
	getSnapshot: () => T,
	serverSnapshotOrSlot: unknown = undefined,
	_slot?: unknown,
): T {
	checkCachedHook();
	// The client subscribes in a passive effect.
	if (SHELL_WITNESS !== null && process.env.NODE_ENV !== 'production')
		witnessShellHook('useSyncExternalStore', useSyncExternalStore);
	// `getServerSnapshot` (if provided) precedes the trailing slot. A slot is never
	// a function, and a re-exported hook is called through withSlot with no slot.
	return typeof serverSnapshotOrSlot === 'function' ? serverSnapshotOrSlot() : getSnapshot();
}

export function useActionState<S>(
	action: (prevState: S, payload: any) => S | Promise<S>,
	initialState: S,
	permalinkOrSlot?: string | symbol,
	slot?: ServerHookSlot,
): [S, (payload?: any) => void, boolean];
export function useActionState<S>(
	_action: unknown,
	initialState: S,
): [S, (payload?: any) => void, boolean] {
	checkCachedHook();
	return [initialState, NOOP, false];
}

export interface FormStatus {
	pending: boolean;
	data: FormData | null;
	method: string | null;
	action: ((formData: FormData) => unknown) | string | null;
}
export function useFormStatus(slot?: ServerHookSlot): FormStatus;
export function useFormStatus(): FormStatus {
	checkCachedHook();
	return { pending: false, data: null, method: null, action: null };
}

export function useOptimistic<S>(
	passthrough: S,
): [S, (action: S | ((pendingState: S) => S)) => void];
export function useOptimistic<S, V = S>(
	passthrough: S,
	updateFn: (state: S, value: V) => S,
): [S, (value: V) => void];
export function useOptimistic<S, V = S>(
	passthrough: S,
	updateFnOrSlot: ((state: S, value: V) => S) | symbol | undefined,
	slot?: ServerHookSlot,
): [S, (value: V) => void];
export function useOptimistic<S>(passthrough: S): [S, (value: never) => void] {
	checkCachedHook();
	return [passthrough, NOOP];
}

const MEMO_OWNER = Symbol('memoOwner');
const MEMO_MARKER_DESCRIPTOR: PropertyDescriptor = {
	get(this: Function) {
		return this === (this as any)[MEMO_OWNER];
	},
};
const MEMO_DEFAULT_PROPS_DESCRIPTOR: PropertyDescriptor = {
	configurable: true,
	// Static hoisters must copy `type` along with this accessor.
	get(this: { type: (...args: any[]) => any }) {
		return (this.type as any).defaultProps;
	},
	set(this: { type: (...args: any[]) => any }, value: unknown) {
		(this.type as any).defaultProps = value;
	},
};
export function memo<C extends (...args: any[]) => any>(
	component: C,
): C & { readonly type: C; displayName?: string } {
	const memoWrapper = (props: any, scope: SSRScope, extra?: any): unknown =>
		component(props, scope, extra);
	Object.defineProperty(memoWrapper, MEMO_OWNER, { value: memoWrapper });
	Object.defineProperty(memoWrapper, 'type', { value: component });
	Object.defineProperty(memoWrapper, 'displayName', {
		configurable: true,
		writable: true,
		value: (component as any).displayName || component.name || 'Memo',
	});
	Object.defineProperty(memoWrapper, '__memo', MEMO_MARKER_DESCRIPTOR);
	Object.defineProperty(memoWrapper, 'defaultProps', MEMO_DEFAULT_PROPS_DESCRIPTOR);
	return memoWrapper as unknown as C & { readonly type: C; displayName?: string };
}

/** @internal Keep a copied static descriptor from warming an unrelated wrapper. */
export function markWarm<T extends Function>(component: T, plan: unknown): T {
	Object.defineProperty(component, '__warm', {
		configurable: true,
		get() {
			return this === component ? plan : undefined;
		},
	});
	return component;
}

// Custom-hook wrapper. The compiler emits each hook call reached THROUGH a custom
// hook as `withSlot(sym, hook, ...args)` (see runtime.ts) in BOTH modes. Keep the
// whole nested call-site path ambient while the wrapped hook runs so its base
// hooks resolve by definition site + every call boundary, rather than by a
// render-pass occurrence that can shift when a conditional call disappears.
let MANUAL_HOOK_DRIVER: { pending: ServerHookSlot | undefined; active: boolean } | null = null;

/** @internal Invoke a provider that owns the trailing hook-slot ABI. */
export function invokeManualHook<T>(
	fn: (...args: any[]) => T,
	receiver: unknown,
	args: IArguments,
): T {
	// Hoisted provider declarations need no module initialization. Establish
	// their capability on first invocation, including inside an existing call.
	const driver = (MANUAL_HOOK_DRIVER ??= {
		pending: HOOK_SLOT_PATH[HOOK_SLOT_PATH.length - 1],
		active: false,
	});
	const pending = driver.pending;
	const active = driver.active;
	driver.pending = undefined;
	driver.active = true;
	try {
		if (pending === undefined) return Reflect.apply(fn, receiver, args);
		// Forward the wrapper's arguments object directly for common arities.
		// Only larger calls need an array to append the compiler's slot.
		switch (args.length) {
			case 0:
				return fn.call(receiver, pending);
			case 1:
				return fn.call(receiver, args[0], pending);
			case 2:
				return fn.call(receiver, args[0], args[1], pending);
			case 3:
				return fn.call(receiver, args[0], args[1], args[2], pending);
			case 4:
				return fn.call(receiver, args[0], args[1], args[2], args[3], pending);
			default: {
				const forwarded = new Array(args.length + 1);
				for (let index = 0; index < args.length; index++) forwarded[index] = args[index];
				forwarded[args.length] = pending;
				return fn.apply(receiver, forwarded);
			}
		}
	} finally {
		driver.pending = pending;
		driver.active = active;
	}
}

/** @internal Adapt an expression provider that owns the trailing hook-slot ABI. */
export function manualHook<F extends (...args: any[]) => any>(fn: F, name?: string): F {
	function provider(this: unknown) {
		return invokeManualHook(fn, this, arguments);
	}
	Object.defineProperty(provider, 'name', { value: name ?? fn.name, configurable: true });
	Object.defineProperty(provider, 'length', { value: fn.length, configurable: true });
	return provider as F;
}

/** Invoke a cached optional-chain method without consulting its call/bind properties. */
export function callWithReceiver<T>(
	fn: (...args: any[]) => T,
	receiver: unknown,
	...args: any[]
): T {
	return NATIVE_REFLECT_APPLY(fn, receiver, args);
}

export function withSlot<T>(sym: ServerHookSlot, fn: (...a: any[]) => T, ...args: any[]): T;
export function withSlot<T>(sym: ServerHookSlot, fn: (...a: any[]) => T, ...args: any[]): T {
	checkCachedHook();
	const driver = MANUAL_HOOK_DRIVER;
	const pending = driver?.pending;
	const active = driver?.active ?? false;
	if (driver !== null) {
		driver.pending = sym;
		driver.active = false;
	}
	HOOK_SLOT_PATH.push(sym);
	try {
		return fn(...args);
	} finally {
		HOOK_SLOT_PATH.pop();
		if (MANUAL_HOOK_DRIVER !== null) {
			MANUAL_HOOK_DRIVER.pending =
				driver === null ? HOOK_SLOT_PATH[HOOK_SLOT_PATH.length - 1] : pending;
			MANUAL_HOOK_DRIVER.active = active;
		}
	}
}

/** Share results across this request's components, discovery and retries. */
export function cache<F extends (...args: never[]) => unknown>(fn: F): F {
	enableUniversalCache();
	return ((...args: never[]) => {
		// Server-resolved shared modules can also run in a Universal host.
		const storage = requestCache(!universalCacheScope);
		if (storage) return readRequest(storage, fn, args);
		return universalCacheScope ? readUniversalCache(fn, args) : fn.apply(null, args);
	}) as F;
}

export function cacheSignal(): AbortSignal | null {
	return null;
}

// startTransition — on the client this bumps a priority flag and schedules
// transition-priority renders; on the server there is no scheduler and a render
// is synchronous, so run the callback inline (matching the server no-op transition
// hooks: `useTransition` returns `[false, NOOP]`). An async callback's returned
// promise is ignored — SSR captures the synchronous pass only.
export function startTransition(fn: () => void | Promise<unknown>): void {
	fn();
}

// flushSync — on the client this drains the update queue synchronously around
// the callback. The server has no update queue, so only a supplied callback
// runs and its result is returned.
export function flushSync(fn?: null): undefined;
export function flushSync<T>(fn: () => T): T;
export function flushSync<T>(fn?: (() => T) | null): T | undefined {
	return fn?.();
}

// Layout phases — the server has no layout. Queued work never runs, as with
// layout effects, and the phase is always IDLE.
export { RenderingPhase } from './layout-phases.js';
export function getPhase(): 0 {
	return 0;
}
export function readLayout(_task: () => void): () => void {
	return noopLayoutCancel;
}
export { readLayout as writeLayout };
export function flushLayoutSync(): void {}
// Snapshots never measure on the server, at either timing.
export function setLayoutSnapshotTiming(_timing: 'commit' | 'frame'): void {}
// Server twin of the client adapter query: a server render never hides an owner.
export function getRendererOwnerVisibility(_scope: unknown): 'visible' {
	return 'visible';
}
function noopLayoutCancel(): void {}

/** @internal The server has no DOM event scheduler. */
export function __createDiscreteEventListener(listener: EventListener): EventListener {
	return listener;
}

// Children-block tagging — same contract as the client runtime (runtime.ts):
// the compiler tags element/text children lowered to a render function so
// `isChildrenBlock` can tell them from a user render-prop child. Both runtimes
// read CHILDREN_BLOCK from runtime-tags.ts, so the identity holds across mixed
// graphs.

/**
 * Compiler-emitted: tag a children-block render function so `isChildrenBlock`
 * recognises it. Returns the function for inline use.
 * @internal
 */
export function markChildrenBlock<T>(fn: T): T {
	if (typeof fn === 'function') {
		(fn as any)[CHILDREN_BLOCK] = true;
		if (SERVER_SIGNAL_OWNER_ACTIVE) {
			const owner = currentSignalOwner();
			if (owner !== null && isRendererSignalOwner(owner))
				(fn as any)[CHILDREN_SIGNAL_OWNER] = owner;
		}
	}
	return fn;
}

/** Server twin of the compiler-visible descriptor-children marker. */
export function descriptorChildren<T>(component: T): T & DescriptorChildrenMarker {
	return component as T & DescriptorChildrenMarker;
}

/** Server twin of the client `propSlot`. */
export function propSlot<P, K extends string>(
	_component: (props: P) => unknown,
	prop: K,
): (props: PropSlotProps<P, K>) => never {
	return () => {
		throw new Error(formatServerError(381, prop));
	};
}

/**
 * True when `value` is a compiler-generated children-block (element/text
 * children lowered to a render function) — as opposed to a user render-prop
 * function or any other value. Server twin of the client helper.
 */
export function isChildrenBlock(value: unknown): boolean {
	return typeof value === 'function' && (value as any)[CHILDREN_BLOCK] === true;
}

// Mirrors the client's childSlot: a render function rendered as a child is part
// of the template rendering it, except compiled children, which belong to the
// template that authored them.
function templateInvocationSite(body: unknown): string | undefined {
	return isChildrenBlock(body) ? undefined : TEMPLATE_INVOCATION_SITE;
}

// The owner of the template that authored compiled children, recorded by
// markChildrenBlock (runtime.ts records the same owner).
function childrenSignalOwner(body: unknown): SignalRendererOwnerIdentity | undefined {
	return isChildrenBlock(body) ? (body as any)[CHILDREN_SIGNAL_OWNER] : undefined;
}

// A context provider or boundary built-in renders compiled children inline in
// its own frame, so its owner links to their author's. The client renders a
// boundary's children in a slot or try body of their own instead, which links
// the same way (see scopeSignalOwner and createHydrateBoundaryBody).
function authorChildrenSignalOwner(
	comp: unknown,
	props: { children?: unknown } | null | undefined,
): SignalRendererOwnerIdentity | undefined {
	const owner = childrenSignalOwner(props?.children);
	return owner !== undefined &&
		((comp as any).$$kind === CONTEXT_TAG ||
			hasComponentFlags(comp, COMPONENT_FLAG_AUTHOR_CHILDREN))
		? owner
		: undefined;
}

// ---------------------------------------------------------------------------
// CSS — the compiled server body calls injectStyle(hash, css) at the top of
// each component; we accumulate into the active render's CSS map (deduped by
// hash) for the RenderResult.css field.
// ---------------------------------------------------------------------------

export function injectStyle(id: string, css: string, nonce?: string): void {
	if (CSS !== null) {
		const previous = CSS.get(id);
		// Repeated component/theme styles leave the replay generation unchanged.
		// Changed CSS or nonce still replaces the sheet without moving its order.
		if (previous !== undefined && previous.css === css && previous.nonce === nonce) return;
		if (previous === undefined) {
			// Compiled component preludes can inject a module's assigned sheet
			// before its map is read. Collect its registered dependencies first:
			// an existing collector entry must mean the entire chain is present.
			const applied = REGISTERED_STYLES?.get(id)?.applied;
			if (applied != null) {
				for (const hash of applied) {
					if (hash === id || CSS.has(hash)) continue;
					const dependency = REGISTERED_STYLES!.get(hash);
					if (dependency !== undefined) injectStyle(hash, dependency.css);
				}
			}
		}
		CSS.replay = null;
		CSS.set(id, nonce === undefined ? { css } : { css, nonce });
	}
}

/**
 * A compiled assigned `<style>` block (`const theme = <style>…</style>`) on the
 * server. Its CSS belongs to whichever request reads the map — a component in
 * another module applying `theme` or using `theme.card` — so injection happens
 * on property access into the active render's collector, after the CSS of the
 * themes this block itself applies (`applied`: every applied map, same-module
 * or imported, each a wrapper of its own, so a chain injects transitively in
 * "applied before applier" order and each sheet once). A body-less bundle
 * (`<style apply={[a, b]} />`) has no sheet — `id` and `css` are `null` — and
 * only forwards the touch. Reads outside a render do not inject anything;
 * serializing a captured class string collects its registered sheets instead.
 */
export function styleMap<T extends object>(
	id: string | null,
	css: string | null,
	map: T,
	applied: ReadonlyArray<unknown> = [],
): T {
	if (id !== null && css !== null) {
		// The compiler's plain map literal already carries the complete applied
		// chain in $class, in cascade order. Reuse it without retaining or reading
		// dependency proxies, and reuse the record for repeated local declarations.
		const classes = applied.length === 0 ? id : (map as { $class: string }).$class;
		const previous = REGISTERED_STYLES?.get(id);
		if (previous === undefined || previous.css !== css || previous.classes !== classes) {
			(REGISTERED_STYLES ??= new Map()).set(id, {
				id,
				css,
				classes,
				applied: classes === id ? null : classes.split(' '),
			});
		}
	}
	let touching = false;
	const touch = () => {
		if (CSS === null || touching) return;
		touching = true;
		try {
			for (const dependency of applied) touchStyleMap(dependency);
			if (id !== null && css !== null) injectStyle(id, css);
		} finally {
			touching = false;
		}
	};
	return new Proxy(map, {
		get(target, key, receiver) {
			touch();
			return Reflect.get(target, key, receiver);
		},
	});
}

function classWhitespace(code: number): boolean {
	return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

function collectClassStyles(classes: string, collector: StyleCollector): void {
	// Ordinary classes need only the prefix search. Inspect complete HTML class
	// tokens: a substring of an authored class is not a scoped-style carrier.
	let start = classes.indexOf('tsrx-');
	if (start === 0 && collector.has(classes)) return;
	while (start !== -1) {
		let end = start + 5;
		if (start === 0 || classWhitespace(classes.charCodeAt(start - 1))) {
			while (end < classes.length && !classWhitespace(classes.charCodeAt(end))) end++;
			const hash = classes.slice(start, end);
			if (!collector.has(hash)) {
				const style = REGISTERED_STYLES!.get(hash);
				if (style !== undefined) injectStyle(style.id, style.css);
			}
		}
		start = classes.indexOf('tsrx-', end);
	}
}

/**
 * Compiled at the top of a server component body for every imported theme it
 * applies, before its own `injectStyle` calls: reading the map injects the
 * theme's CSS first, so the applying scope's rules win the cascade.
 */
export function touchStyleMap(map: unknown): void {
	if (map !== null && typeof map === 'object') void (map as { $class?: unknown }).$class;
}

// Compiler-emitted for each hoisted `<title>`/`<meta>`/`<link>` (rendered
// anywhere in a component). Serializes the element inside a paired ownership
// marker interval that the client's headBlock adopts and appends it to the active
// render-pass head buffer (null-guarded like injectStyle, so it only collects
// during a synchronous pass). Returned as RenderResult.head and injected at
// <!--ssr-head-->.
const HEAD_VOID_ELEMENTS = new Set(['meta', 'link', 'base']);

export function ssrHeadEl(
	key: string,
	tag: string,
	attrs: Record<string, unknown> | null,
	text: unknown,
): string {
	// Returns '' so a NESTED hoist can sit in an html expression (the head write
	// happens at the authored position; the body markup gains nothing).
	// Inside a fallback (any depth — see FALLBACK_HOIST_DEPTH) the hoist is
	// dropped entirely, like React: the head outlives the fallback.
	if (HEAD === null || FALLBACK_HOIST_DEPTH !== 0) return '';
	// Paired ownership comments bound the exact adoption interval; static markup
	// is non-hydratable, so both are omitted there.
	const rootSuffix = HEAD.rootSuffix;
	const ownershipKey = MARKERS ? (rootSuffix === '' ? key : key + rootSuffix) : '';
	let s = (MARKERS ? '<!--' + ownershipKey + '-->' : '') + '<' + tag;
	if (attrs !== null) {
		for (const k in attrs) {
			// Hoisted metadata must share ordinary-host value filtering and DEV
			// diagnostics. In particular, lowercase event props and invalid booleans
			// cannot bypass ssrAttr merely because the element moved into <head>.
			s += ssrAttrEntry(k, attrs[k], tag, 'html');
		}
	}
	if (HEAD_VOID_ELEMENTS.has(tag)) {
		s += '>';
	} else {
		s += '>' + (text == null ? '' : escapeHtml(text)) + '</' + tag + '>';
	}
	if (MARKERS) s += '<!--/' + ownershipKey + '-->';
	// Priority routing (fold order: charset, viewport, everything else — see
	// HeadBuffer). Ownership markers travel with the element, so hydration
	// adoption is position-independent.
	if (tag === 'meta' && attrs !== null) {
		if (attrs['charSet'] !== undefined || attrs['charset'] !== undefined) {
			HEAD.charset += s;
			return '';
		}
		if (attrs['name'] === 'viewport') {
			HEAD.viewport += s;
			return '';
		}
	}
	HEAD.html += s;
	return '';
}

interface NamespaceHeadProps {
	headKey: string;
	tag: string;
	attrs: Record<string, unknown> | null;
	text: unknown;
}

// Server twin of runtime.ts's namespaceHead compiler ABI. An opaque component
// boundary inherits its parser namespace through FRAME. HTML children contribute
// to the render's head buffer; SVG/MathML children serialize as an ordinary host
// descriptor in the component's body range.
/** @internal Compiler-generated. */
export function namespaceHead(props: NamespaceHeadProps): ElementDescriptor | null {
	if ((FRAME?.namespace ?? 'html') !== 'html') {
		return createElement(props.tag, props.attrs, props.text);
	}
	let headAttrs: Record<string, unknown> | null = null;
	if (props.attrs !== null) {
		headAttrs = {};
		for (const key in props.attrs) {
			if (key === 'key' || key === 'ref' || key === 'class' || key === 'className') continue;
			headAttrs[key] = props.attrs[key];
		}
	}
	ssrHeadEl(props.headKey, props.tag, headAttrs, props.text);
	return null;
}

/** @internal Compiler-generated descriptor factory for namespaceHead. */
export function namespaceHeadElement(
	headKey: string,
	tag: string,
	attrs: Record<string, unknown> | null,
	text: unknown,
	authoredKey?: unknown,
): ElementDescriptor {
	const key = authoredKey !== undefined ? authoredKey : (attrs as any)?.key;
	const config: any = { headKey, tag, attrs, text };
	if (key !== undefined) config.key = key;
	return createElement(namespaceHead as unknown as ServerComponent, config);
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * The result of a buffered server render (`renderToString` / `renderToStaticMarkup`
 * / `prerender`).
 *
 * - `html` — the rendered markup. Hoisted document metadata (`<title>`/`<meta>`/
 *   `<link>`, collected via `ssrHeadEl`) is folded IN: spliced before `</head>`
 *   when the render produced a document or a leading fragment `<head>`, otherwise
 *   prepended. (React folds head resources into the document too, which is why
 *   folding is the default.)
 * - `head`, the hoisted metadata on its own, present ONLY under
 *   `headChannel: 'separate'`; `html` then excludes it. For hosts that render
 *   into a `<head>`-bearing template they own rather than rendering the
 *   document, where the fold has no `</head>` to target and would otherwise
 *   prepend metadata into the body. See `RenderOptions.headChannel`.
 * - `css` — the scoped stylesheets of the components that rendered, as
 *   ready-to-place `<style data-octane="hash">…</style>` tags (one per hash,
 *   deduped). Kept as its own field because octane has scoped CSS that React core
 *   does not; the client's `injectStyle` matches the `data-octane` hash and skips
 *   re-injecting on hydration, so the styles cross the boundary once. (Streaming
 *   has no `css` field — scoped `<style>` flushes inline with the content that
 *   uses it, as React does.)
 */
export interface RenderResult {
	html: string;
	css: string;
	head?: string;
	/** Ready native values represented by this result's own HTML. */
	signals?: NativeSignalManifest;
}

/** Options accepted by the buffered render entry points (React-shaped subset). */
export interface RenderOptions {
	/** The host already emitted earlySignalBootstrapScript before interactive HTML. */
	earlySignalBootstrap?: 'external';
	/** Shared request/account data owner borrowed across sibling SSR regions. */
	signalOwner?: SignalOwner;
	/**
	 * Immutable initial document seed emitted once by the host. Matching historical
	 * reads reference it; differing root, deferred and streamed reads keep their own
	 * entries. Pass this same initial seed to hydrateRoot, not a later live snapshot.
	 */
	initialDocumentSignals?: ScopeSeed;
	/** Automatically publish query attempts into the pre-module streamed receiver. */
	streamedSignals?: {
		readonly buildId: string;
		readonly documentId: string;
		readonly selectionGeneration?: number;
		readonly maxFrameBytes?: number;
		readonly maxTotalBytes?: number;
		readonly timeoutMs?: number;
	};
	/** Compiler/bundler records for strict independently activated Hydrate boundaries. */
	independentHydration?: {
		readonly buildId: string;
		readonly resolve: (templateBoundaryId: string) => IndependentHydrateBuildRecord | undefined;
	};
	/** Caller-controlled namespace for `useId`; use distinct prefixes for sibling roots. */
	identifierPrefix?: string;
	/**
	 * Development renders only: called once per construct and site that needs
	 * client code but renders outside every independent `<Hydrate>` island (see
	 * `ShellWitness`). An islands-only route's shell never loads its modules in
	 * the browser, so none of these would run. Production renders ignore it,
	 * since production compiler output erases static handler and ref props.
	 */
	shellWitness?: (witness: ShellWitness) => void;
	/** Called with any error thrown during the render (before it propagates). */
	onError?: (error: unknown) => void;
	/**
	 * Abort the render when the request dies: rejects the pending suspense wait
	 * with `signal.reason`. Checked before each pass and raced against the await.
	 * Async renders only (`prerender`); `renderToString` is a single sync pass.
	 */
	signal?: AbortSignal;
	/**
	 * CSP nonce stamped on every inline tag the renderer emits: the deduped
	 * `<style data-octane>` tags and the suspense seed `<script>`.
	 */
	nonce?: string | undefined;
	/**
	 * Per-render override of the global suspense settle deadline
	 * (setSsrSuspenseTimeout). 0 disables the deadline for this render. Async
	 * renders only (`prerender`).
	 */
	timeoutMs?: number;
	/**
	 * Where hoisted `<title>`/`<meta>`/`<link>` go.
	 *
	 * `'fold'` (default) keeps React's resource-hoisting shape: the metadata is
	 * spliced into `html` before `</head>` for a document or leading fragment
	 * `<head>`, and otherwise prepended. `'separate'` withholds it from `html`/the
	 * streamed shell and hands it over on its own, `RenderResult.head` for the buffered renderers,
	 * `StreamOptions.onHeadReady` for the streaming ones.
	 *
	 * A host that renders into a `<head>`-bearing template it owns (rather than
	 * rendering the document itself) needs `'separate'`: the fold has no
	 * `</head>` to find in a body-only render, so it would prepend the metadata
	 * into the body, where a `<title>` loses to the template's and a canonical or
	 * description is ignored outright.
	 */
	headChannel?: 'fold' | 'separate' | undefined;
}

// Fold into a rendered document or a fragment that leads with an authored
// <head> (the preamble shape used inside a host-owned <html>). Other fragments
// keep the prepended metadata that a host can place in its own <head>. The
// common fragment response is classified from its first bytes, never scanned.
function spliceHead(body: string, head: string, documentRoot = isDocumentRoot(body)): string {
	if (!documentRoot && (head === '' || !isLeadingHeadRoot(body)))
		return head === '' ? body : head + body;
	const headClose = documentRoot
		? body.indexOf('</head>')
		: findFragmentHeadClose(body, documentHeadInsertionPoint(body));
	if (headClose !== -1) return body.slice(0, headClose) + head + body.slice(headClose);
	if (!documentRoot) return head + body;
	const openingEnd = documentTagEnd(body, body.indexOf('<html') + 5);
	if (openingEnd !== -1)
		return body.slice(0, openingEnd) + '<head>' + head + '</head>' + body.slice(openingEnd);
	if (head === '') return body;
	return head + body;
}

function renderEntryValue(props: { value: ServerRenderNode }, scope: SSRScope): string {
	return ssrHtml(ssrChild(props.value, scope));
}

/**
 * The root component a render entry renders, with its props and options. An
 * element entry whose type is a component renders as that component's root,
 * as hydrateRoot renders it: `renderToString(<App {...props} />)` renders as
 * `renderToString(App, props)`, so both frame the root alike. Any other value
 * renders as what a root returns (renderEntryValue), and its second argument
 * is the options.
 */
function renderEntry<O>(
	entry: ServerRenderNode,
	props: any,
	options: O | undefined,
): [ServerComponent, any, O | undefined] {
	if (typeof entry === 'function') return [entry as ServerComponent, props, options];
	return isElementDescriptor(entry) && typeof entry.type === 'function'
		? [entry.type as ServerComponent, descriptorProps(entry), options ?? props]
		: [renderEntryValue, { value: entry }, options ?? props];
}

/** Guard against a `use(thenable)` that never resolves wedging the render loop. */
const MAX_SUSPENSE_PASSES = 50;

// Wall-clock bound on a single suspense await. MAX_SUSPENSE_PASSES caps the
// NUMBER of re-render passes, but it's checked BEFORE the await — so a thenable
// that never settles would leave the settle await (and the request) hung forever.
// This deadline races that await so a stuck thenable fails the render instead.
// 0 disables the deadline (await indefinitely). Configurable for tests/hosts.
let SUSPENSE_TIMEOUT_MS = 10_000;

export function setSsrSuspenseTimeout(ms: number): void {
	SUSPENSE_TIMEOUT_MS = ms;
}

export function getSsrSuspenseTimeout(): number {
	return SUSPENSE_TIMEOUT_MS;
}

const SUSPENSE_SEED_UNDEFINED_WIRE = SUSPENSE_SEED_WIRE_PREFIX + 'u';
const SUSPENSE_SEED_ESCAPED_STRING_WIRE = SUSPENSE_SEED_WIRE_PREFIX + 's';
const SUSPENSE_SEED_ENCODED_WIRE = SUSPENSE_SEED_WIRE_PREFIX + 'c';

function suspenseSeedReplacer(_key: string, value: unknown): unknown {
	if (value === undefined) return SUSPENSE_SEED_UNDEFINED_WIRE;
	if (typeof value === 'string') {
		return value.charCodeAt(0) === 0 && value.startsWith(SUSPENSE_SEED_WIRE_PREFIX)
			? SUSPENSE_SEED_ESCAPED_STRING_WIRE + value
			: value;
	}
	if (value !== null && typeof value === 'object' && value instanceof EncodedSeed) {
		return SUSPENSE_SEED_ENCODED_WIRE + value.text;
	}
	return value;
}

function serializeSuspenseSeedJson(values: unknown[], boundary = false): string {
	let wireValues: unknown[] | null = null;
	let sites: Array<[string, number]> | null = null;
	let hasSeededSite = false;
	let stores: number[] | undefined;
	for (let i = 0; i < values.length; i++) {
		let value = values[i];
		if (
			value !== null &&
			typeof value === 'object' &&
			hasOwnProp.call(value, HYDRATION_SITE_EVENT)
		) {
			wireValues ??= values.slice(0, i);
			const event = value as HydrationSiteEvent;
			const site = event[HYDRATION_SITE_EVENT];
			if (typeof site === 'number') {
				// Positive ids match this arm's reads in order. Negative ids
				// belong to nested arms whose HTML can be waiting behind it.
				if (site > 0 || boundary) (stores ??= []).push(site);
				continue;
			}
			sites ??= [];
			value = event.value;
			if (value === HYDRATION_SITE_EVENT) {
				sites.push([site, -1]);
				continue;
			}
			hasSeededSite = true;
			sites.push([site, wireValues.length]);
		}
		if (wireValues !== null) wireValues.push(value);
	}
	const actualValues = wireValues ?? values;
	// Successful untagged seeds retain the established compact array format.
	// Compiler-owned site outcomes use renderer-owned TOP-LEVEL metadata so
	// fulfilled user values cannot collide with the protocol. Unseeded site
	// outcomes matter only when a seeded site exists in the same scope;
	// otherwise the client can safely execute every request factory.
	const payload =
		!hasSeededSite && !stores
			? actualValues
			: {
					[REJECTION_SENTINEL_KEY]: {
						version: 2,
						values: actualValues,
						sites: sites ?? [],
						...(stores && { stores }),
					},
				};
	const json = JSON.stringify(payload, suspenseSeedReplacer);
	return json.indexOf('<') === -1 ? json : json.replace(/</g, '\\u003c');
}

// The comment that opens every hydratable root's output names the range
// protocol its server spoke (hydration-protocol.ts). Folded head metadata
// precedes it, so `head + html` under `headChannel: 'separate'` stays the
// folded output.
const PROTOCOL_MARK = '<!--' + HYDRATION_PROTOCOL_VERSION + '-->';

/**
 * Serialize the resolved `use(thenable)` values (in render order) into an inline
 * data `<script>` the client reads during hydration. `<` is escaped to
 * `\u003c` so the JSON payload can't terminate the `<script>` element or open
 * an HTML comment. Only emitted when at least one value was resolved.
 */
function serializeSuspenseSeeds(
	values: unknown[],
	nonceAttr: string,
	attr = SUSPENSE_SCRIPT_ATTR,
): string {
	// Encode `undefined` (which JSON drops/nulls) through the seed wire escape so a
	// `use(thenable)` that resolved to `undefined` round-trips to `undefined` on
	// the client — not `null`. Prefix-leading user strings are escaped first, so
	// neither sentinel-shaped objects nor user strings can collide with it.
	const json = serializeSuspenseSeedJson(values, attr === SUSPENSE_RESOLVED_SEED_ATTR);
	if (json === '[]') return '';
	return '<script type="application/json" ' + attr + nonceAttr + '>' + json + '</script>';
}

function serializeNativeSignalSeeds(
	signals: NativeSignalManifest,
	nonceAttr: string,
	attr = NATIVE_SIGNAL_SEED_ATTR,
): string {
	// Native values already have an unambiguous tagged JSON grammar. Apply the
	// same script-text '<' escaping as use() seeds, without their positional
	// undefined/string-prefix wire encoding.
	const json = JSON.stringify(signals).replace(/</g, '\\u003c');
	return '<script type="application/json" ' + attr + nonceAttr + '>' + json + '</script>';
}

/**
 * The buffered render pipeline (`renderToString` / `renderToStaticMarkup` /
 * `prerender`). Hoisted document-head markup (`<title>`/`<meta>`/`<link>`
 * collected by `ssrHeadEl`, each prefixed with a `<!--key-->` adoption marker)
 * folds into the result `html`; scoped stylesheets are emitted as deduped
 * `<style data-octane="hash">…</style>` tags in `css` (the client's
 * `injectStyle` matches the hash and skips re-injecting on hydration, so the
 * styles cross the boundary once).
 *
 * Suspense: a `use(thenable)` that hasn't resolved suspends the pass; `prerender`
 * awaits it and re-renders so the @try shows its resolved success arm (or, on
 * rejection, its @pending fallback marked for a client render), while
 * `renderToString` (sync) leaves the @pending fallback. Each
 * resolved value is appended as an inline data `<script>` for the client to seed.
 */
type SuspendedList = { promise: PromiseLike<unknown>; key: string }[];
type SuspenseResult = { value: unknown } | { reason: unknown };
type SuspenseOutcome = SuspenseResult & {
	/** Thenable whose settlement produced this string-keyed cached result. */
	thenable: PromiseLike<unknown>;
};
// The render-local suspense cache. `pu` carries the SSR parallel-use mirror's
// state (docs/suspense-parallel-use-plan.md Phase 5), hung off the SAME object
// so every existing threading path — pass functions, discovery rounds, both
// settle loops, ambient save/restore — carries it with no extra parameters:
//   created:   keyed CROSS-PASS creation cache (puMemo) — the same fetch
//              expression yields the SAME thenable instance on every pass, so
//              re-runs never duplicate network calls;
//   resolvedT: outcomes keyed by THENABLE IDENTITY — how batch-registered
//              thenables resolve at their later `use()` unwrap sites (a batch
//              can't know the unwraps' string keys, but puMemo makes instance
//              identity stable across passes);
type ResolvedMap = Map<string, SuspenseOutcome> & {
	requestCache?: RequestCache;
	/** Request-local store identities, shared across the shell and its boundaries. */
	storeIds?: Map<object, number>;
	/** Pending streaming subscriptions shared across this request's settle waves. */
	streamSettlements?: StreamSettlements | undefined;
	/** Recoverable buffered-boundary errors are reported once across async retries. */
	bufferedErrors?: Map<string, { error: unknown; reported: boolean }>;
	/** Resource-thrown thenables a buffered settle has seen settle (see isStalledWave). */
	settledThrows?: Set<PromiseLike<unknown>>;
	/** Undefined for externally hosted passes whose request lifetime is not owned here. */
	resourceOptions?: RenderOptions | null | undefined;
	/** Optional renderer resources; allocated only by a participating adapter. */
	resources?: ServerRenderResources | undefined;
	/** One request/account owner shared by every pass and streamed region. */
	signalOwner?: SignalOwner;
	initialDocumentSignals?: ScopeSeed | undefined;
	ownedSignalOwner?: boolean;
	signalInstances?: Map<string, SignalRendererOwnerIdentity>;
	signalIdentityKeys?: Map<string, ServerOpaqueSignalKeys>;
	hasSignalControls?: boolean;
	/** Render-local stable ids for non-primitive and long string control/list keys. */
	asyncIdentities: Map<unknown, string>;
	/** Cross-pass fallback ids for transient object keys at one lexical position. */
	asyncPositionIdentities: Map<string, string>;
	nextAsyncIdentity: number;
	/** Lazily allocated DEV SSR invalid-nesting warnings reported by this render. */
	nestingWarnings?: Set<string>;
	/** Islands-only shell witness state, allocated once a DEV render asks for it. */
	shellWitness?: ShellWitnessSink;
	pu: {
		created: Map<string, ServerPuCreation>;
		resolvedT: Map<PromiseLike<unknown>, SuspenseResult>;
		// Warm-walk prefetches (warmMemo), keyed by the creation's SLOT symbol —
		// a value is adoptable once, while its retained tombstone prevents a later
		// dependency stratum from speculatively recreating the same request.
		warm: Map<ServerHookSlot, ServerWarmEntry[]>;
		/** Livelock guard tripped (see observeSuspenseWave): puBatch stops
		 *  registering/suspending for the rest of this render so plain use()
		 *  string-key replay drives progress instead. */
		batchDisabled?: boolean;
		/** Consecutive recreation strikes + the creation-cache size at the
		 *  initial pending pass, then at each observeSuspenseWave observation. */
		recreate?: { strikes: number; prevCreated: number };
		/** Armed by observeSuspenseWave after a first strike: identity-resolved
		 *  thenables (use() / puBatch resolvedT hits) are recorded here during
		 *  the next pass so the guard can tell a legitimate waterfall stratum
		 *  (it CONSUMES the previous wave's outcomes) from ancestor recreation
		 *  (the settled instances are never referenced again). Undefined —
		 *  the common case — costs one undefined-check per identity hit. */
		touched?: Set<PromiseLike<unknown>> | undefined;
	};
};

// Server signal ownership is compiler-selected. Signal-free programs avoid
// consulting the host async context and allocate no owner or instance map.
let SERVER_SIGNAL_BINDINGS_ENABLED = false;
let SERVER_SIGNAL_BINDINGS_POTENTIAL = false;

/** @internal Compiler/runtime server signal capability version 1. */
export function enableServerSignalBindings(abi = 1, potentialOnly = false): void {
	if (abi !== 1) throw new TypeError(formatServerError(71));
	SERVER_SIGNAL_BINDINGS_POTENTIAL = true;
	if (!potentialOnly) SERVER_SIGNAL_BINDINGS_ENABLED = true;
}

function isRendererSignalOwner(owner: SignalOwner): owner is SignalRendererOwnerIdentity {
	return 'documentOwner' in owner;
}

function newResolvedMap(resourceOptions?: RenderOptions | null): ResolvedMap {
	const m = new Map() as ResolvedMap;
	if (resourceOptions !== undefined) m.resourceOptions = resourceOptions;
	if (
		SERVER_SIGNAL_BINDINGS_ENABLED ||
		resourceOptions?.signalOwner !== undefined ||
		resourceOptions?.initialDocumentSignals !== undefined
	) {
		const ambient = currentSignalOwner();
		const configured = resourceOptions?.signalOwner ?? ambient;
		m.signalOwner =
			configured === undefined || configured === null
				? Object.freeze({ scopeKey: 'octane:document' })
				: isRendererSignalOwner(configured)
					? configured.documentOwner
					: configured;
		m.ownedSignalOwner = configured === undefined || configured === null;
		m.signalInstances = new Map();
	}
	if (resourceOptions?.initialDocumentSignals !== undefined)
		m.initialDocumentSignals = captureInitialDocumentSignals(
			resourceOptions.initialDocumentSignals,
			m.signalOwner!.scopeKey,
		);
	m.asyncIdentities = new Map();
	m.asyncPositionIdentities = new Map();
	m.nextAsyncIdentity = 0;
	m.pu = { created: new Map(), resolvedT: new Map(), warm: new Map() };
	return m;
}

/** @internal Request lifetime for an optional renderer's asynchronous server work. */
export interface ServerRenderResourceContext {
	readonly signal: AbortSignal | undefined;
	readonly nonce: string | undefined;
	readonly timeoutMs: number;
	/** Release unfinished work on success, failure, cancellation, or a synchronous shell return. */
	registerCleanup(cleanup: () => void): () => void;
}

interface ServerRenderResources extends ServerRenderResourceContext {
	finished: boolean;
	cleanups: Map<() => void, () => void>;
}

/**
 * Only an owned Octane request can retain foreign work between server passes.
 * A hosted pass has no authority to observe its external renderer's completion
 * or cancellation; return null so its adapter can reject before starting work.
 */
export function getServerRenderResourceContext(): ServerRenderResourceContext | null {
	const resolved = RESOLVED;
	if (resolved === null || resolved.resourceOptions === undefined) return null;
	if (resolved.resources !== undefined) return resolved.resources;
	const options = resolved.resourceOptions;
	const resources: ServerRenderResources = {
		signal: options?.signal,
		nonce: options?.nonce,
		timeoutMs: options?.timeoutMs ?? SUSPENSE_TIMEOUT_MS,
		finished: false,
		cleanups: new Map(),
		registerCleanup(cleanup) {
			if (resources.finished) {
				cleanup();
				return NOOP;
			}
			// Registration identity, not callback identity, owns the resource.
			// Two islands may intentionally use the same cleanup function.
			const release = () => {
				resources.cleanups.delete(release);
			};
			resources.cleanups.set(release, cleanup);
			return release;
		},
	};
	resolved.resources = resources;
	return resources;
}

function releaseServerRenderResources(resolved: ResolvedMap): void {
	if (resolved.requestCache) resolved.requestCache.entries = null;
	const settlements = resolved.streamSettlements;
	if (settlements !== undefined) {
		// Promise callbacks cannot be detached, but a late outcome must not retain
		// or refill the completed request. Shared producers keep running normally.
		resolved.streamSettlements = undefined;
		settlements.resolved = null;
		settlements.wake = null;
		for (const recorder of settlements.pending.values()) recorder.keys = null;
		settlements.pending.clear();
	}
	const resources = resolved.resources;
	// Native thenable settlement callbacks can retain this cache after an abort.
	// They must not also keep a completed request's options or foreign resources.
	resolved.resourceOptions = undefined;
	resolved.initialDocumentSignals = undefined;
	if (resolved.signalInstances !== undefined) {
		for (const owner of resolved.signalInstances.values()) retireSignalOwnerIdentity(owner);
		resolved.signalInstances.clear();
	}
	resolved.signalIdentityKeys?.clear();
	if (resolved.ownedSignalOwner && resolved.signalOwner !== undefined) {
		retireSignalOwnerIdentity(resolved.signalOwner);
	}
	if (resources !== undefined) resolved.resources = undefined;
	if (resources === undefined || resources.finished) return;
	resources.finished = true;
	let failure: { error: unknown } | undefined;
	for (const [release, cleanup] of resources.cleanups) {
		resources.cleanups.delete(release);
		try {
			cleanup();
		} catch (error) {
			failure ??= { error };
		}
	}
	if (failure !== undefined) throw failure.error;
}

interface FullPassResult {
	body: string;
	head: string;
	css: string;
	serial: unknown[];
	suspended: SuspendedList;
	deferred: Job[];
	/** A bare suspension escaped the root instead of being owned by an ssrTry. */
	rootSuspended: boolean;
	/** Whether this pass rendered ViewTransition candidate attributes that need
	 *  the final residual-candidate cleanup scan. */
	vtCandidates: boolean;
	/** Whether emitted HTML may contain unescaped trusted attribute syntax. */
	rawHtml: boolean;
	/** Per-hash scoped stylesheets from this pass — the streaming renderer diffs
	 *  these against what it already flushed to emit late boundaries' styles. */
	cssEntries: Map<string, InjectedStyle>;
	/** Per-resource Float sheet tags from this pass (see HeadBuffer.sheets) —
	 *  diffed the same way so late-discovered resources ride the wave chunks. */
	sheets: Map<string, { precedence: string; html: string }> | null;
	signals?: NativeSignalManifest;
	hasSignalControls: boolean;
}

// Snapshot / install / restore the module globals around ONE synchronous pass
// (or discovery round). Everything a pass touches lives here so a concurrent
// render() that interleaves across our `await` can't observe or clobber our
// in-flight pass — the globals are always restored before we yield the tick.
interface Ambient {
	scope: SSRScope | null;
	nativePass: number;
	nativeReads: NativeSeedReads | null;
	nativeFailures: number;
	nativeLocalDisposes: Array<() => void> | null;
	warmPlans: Array<() => void>;
	warmClaims: Set<object> | null;
	id: number;
	idPrefix: string;
	signalInstancePrefix: string;
	signalComponentInstanceKey: ServerSignalInstanceKey;
	signalOwnerActive: boolean;
	signalControlSite: string;
	signalListKeys: ServerSignalListKeys | null;
	css: StyleCollector | null;
	nonceAttr: string;
	markers: boolean;
	returnInRange: boolean;
	permanentStaticHydrateDepth: number;
	head: HeadBuffer | null;
	fallbackHoistDepth: number;
	susp: SuspendedList | null;
	res: ResolvedMap | null;
	serial: unknown[] | null;
	frame: Frame | null;
	deferred: Job[] | null;
	comp: ServerComponent | null;
	props: any;
	parentScope: SSRScope | null;
	asyncScope: string;
	ssrElement: SsrElementContext | null;
	nestingWarnings: Set<string> | null | undefined;
	passDev: boolean;
	shellWitness: ShellWitnessSink | null;
	vtTrySeq: number;
	vtHasCandidates: boolean;
	vtHasRawHtml: boolean;
	vtStack: Array<{ candidate: VtSsrCandidate; consumed: boolean }>;
}
function saveAmbient(): Ambient {
	return {
		scope: CURRENT_SCOPE,
		nativePass: NATIVE_SERVER_PASS,
		nativeReads: NATIVE_SERVER_READS,
		nativeFailures: NATIVE_SERVER_FAILURES,
		nativeLocalDisposes: NATIVE_LOCAL_HOOK_DISPOSES,
		warmPlans: ACTIVE_PU_WARM_PLANS.slice(),
		warmClaims: CURRENT_PU_WARM_CLAIMS,
		id: ID_COUNTER,
		idPrefix: ID_PREFIX,
		signalInstancePrefix: SIGNAL_INSTANCE_PREFIX,
		signalComponentInstanceKey: SIGNAL_COMPONENT_INSTANCE_KEY,
		signalOwnerActive: SERVER_SIGNAL_OWNER_ACTIVE,
		signalControlSite: SIGNAL_CONTROL_SITE,
		signalListKeys: SIGNAL_LIST_KEYS,
		css: CSS,
		nonceAttr: NONCE_ATTR,
		markers: MARKERS,
		returnInRange: RETURN_IN_RANGE,
		permanentStaticHydrateDepth: PERMANENT_STATIC_HYDRATE_DEPTH,
		head: HEAD,
		fallbackHoistDepth: FALLBACK_HOIST_DEPTH,
		susp: SUSPENDED,
		res: RESOLVED,
		serial: SERIAL,
		frame: FRAME,
		deferred: DEFERRED,
		comp: CURRENT_COMP,
		props: CURRENT_PROPS,
		parentScope: CURRENT_PARENT_SCOPE,
		asyncScope: ASYNC_SCOPE,
		ssrElement: CURRENT_SSR_ELEMENT,
		nestingWarnings: SSR_NESTING_WARNINGS,
		passDev: PASS_DEV,
		shellWitness: SHELL_WITNESS,
		vtTrySeq: VT_SSR_TRY_SEQ,
		vtHasCandidates: VT_SSR_HAS_CANDIDATES,
		vtHasRawHtml: VT_SSR_HAS_RAW_HTML,
		vtStack: snapshotVtStack(),
	};
}
function restoreAmbient(a: Ambient): void {
	let disposalError: { value: unknown } | undefined;
	if (NATIVE_LOCAL_HOOK_DISPOSES !== null) {
		const disposes = NATIVE_LOCAL_HOOK_DISPOSES;
		NATIVE_LOCAL_HOOK_DISPOSES = null;
		const collector = NATIVE_READ_COLLECTOR;
		const token = collector?.pauseLifecycle() ?? -1;
		try {
			for (let i = disposes.length - 1; i >= 0; i--) {
				try {
					disposes[i]();
				} catch (error) {
					disposalError ??= { value: error };
				}
			}
		} finally {
			if (token >= 0) collector!.resumeLifecycle(token);
		}
	}
	if (NATIVE_SERVER_PASS >= 0) NATIVE_READ_COLLECTOR!.endPass(NATIVE_SERVER_PASS);
	NATIVE_SERVER_PASS = a.nativePass;
	NATIVE_SERVER_READS = a.nativeReads;
	NATIVE_SERVER_FAILURES = a.nativeFailures;
	NATIVE_LOCAL_HOOK_DISPOSES = a.nativeLocalDisposes;
	CURRENT_SCOPE = a.scope;
	ACTIVE_PU_WARM_PLANS.length = 0;
	ACTIVE_PU_WARM_PLANS.push(...a.warmPlans);
	CURRENT_PU_WARM_CLAIMS = a.warmClaims;
	ID_COUNTER = a.id;
	ID_PREFIX = a.idPrefix;
	SIGNAL_INSTANCE_PREFIX = a.signalInstancePrefix;
	SIGNAL_COMPONENT_INSTANCE_KEY = a.signalComponentInstanceKey;
	SERVER_SIGNAL_OWNER_ACTIVE = a.signalOwnerActive;
	SIGNAL_CONTROL_SITE = a.signalControlSite;
	SIGNAL_LIST_KEYS = a.signalListKeys;
	CSS = a.css;
	NONCE_ATTR = a.nonceAttr;
	MARKERS = a.markers;
	RETURN_IN_RANGE = a.returnInRange;
	PERMANENT_STATIC_HYDRATE_DEPTH = a.permanentStaticHydrateDepth;
	HEAD = a.head;
	FALLBACK_HOIST_DEPTH = a.fallbackHoistDepth;
	SUSPENDED = a.susp;
	RESOLVED = a.res;
	SERIAL = a.serial;
	FRAME = a.frame;
	DEFERRED = a.deferred;
	CURRENT_COMP = a.comp;
	CURRENT_PROPS = a.props;
	CURRENT_PARENT_SCOPE = a.parentScope;
	ASYNC_SCOPE = a.asyncScope;
	CURRENT_SSR_ELEMENT = a.ssrElement;
	SSR_NESTING_WARNINGS = a.nestingWarnings;
	PASS_DEV = a.passDev;
	SHELL_WITNESS = a.shellWitness;
	VT_SSR_TRY_SEQ = a.vtTrySeq;
	VT_SSR_HAS_CANDIDATES = a.vtHasCandidates;
	VT_SSR_HAS_RAW_HTML = a.vtHasRawHtml;
	VT_SSR_STACK.length = 0;
	for (const snapshot of a.vtStack) {
		snapshot.candidate.consumed = snapshot.consumed;
		VT_SSR_STACK.push(snapshot.candidate);
	}
	if (disposalError !== undefined) throw disposalError.value;
}

// Run ONE full canonical pass over the whole tree, synchronously within this
// tick. The emitted body/head/css/seeds always come from here (a normal full
// render), so hydration byte-format is identical whether or not discovery ran.
// A CSP nonce as an attribute fragment (` nonce="…"`) for inline `<style>`/
// `<script>` tags, or '' when no nonce is set. Empty is the common (no-CSP) case.
function nonceAttrOf(options: RenderOptions | undefined): string {
	return options?.nonce ? ' nonce="' + escapeAttr(options.nonce) + '"' : '';
}

function runFullFramedPass(
	component: ServerComponent,
	props: any,
	resolved: ResolvedMap,
	nonceAttr: string = '',
	identifierPrefix: string = '',
	markers: boolean = true,
): FullPassResult {
	const saved = saveAmbient();
	NATIVE_SERVER_PASS = beginNativeServerPass();
	NATIVE_SERVER_READS = null;
	NATIVE_SERVER_FAILURES = 0;
	NATIVE_LOCAL_HOOK_DISPOSES = null;
	ACTIVE_PU_WARM_PLANS.length = 0;
	CURRENT_PU_WARM_CLAIMS = null;
	ID_COUNTER = 0;
	ID_PREFIX = identifierPrefix;
	SIGNAL_INSTANCE_PREFIX = identifierPrefix;
	SIGNAL_COMPONENT_INSTANCE_KEY = JSON.stringify([identifierPrefix, 'root']);
	SERVER_SIGNAL_OWNER_ACTIVE = false;
	SIGNAL_CONTROL_SITE = '';
	SIGNAL_LIST_KEYS = null;
	NONCE_ATTR = nonceAttr;
	ASYNC_SCOPE = '';
	MARKERS = markers;
	RETURN_IN_RANGE = false;
	PERMANENT_STATIC_HYDRATE_DEPTH = 0;
	VT_SSR_TRY_SEQ = 0;
	VT_SSR_HAS_CANDIDATES = false;
	VT_SSR_HAS_RAW_HTML = false;
	VT_SSR_STACK.length = 0;
	const cssMap = (CSS = newStyleCollector());
	const headBuf = (HEAD = {
		replay: null,
		html: '',
		charset: '',
		viewport: '',
		hints: new Set(),
		sheets: null,
		hintHtml: null,
		preloadXfer: null,
		rootSuffix: markers ? headOwnershipSuffix(identifierPrefix) : '',
	} as HeadBuffer);
	FALLBACK_HOIST_DEPTH = 0;
	const suspended = (SUSPENDED = [] as SuspendedList);
	const serial = (SERIAL = [] as unknown[]);
	const deferred = (DEFERRED = [] as Job[]);
	RESOLVED = resolved;
	CURRENT_SSR_ELEMENT = null;
	SSR_NESTING_WARNINGS = resolved.nestingWarnings;
	PASS_DEV = process.env.NODE_ENV !== 'production';
	// A render that did not ask pays one property read; production never asks.
	const shellWitness = resolved.resourceOptions?.shellWitness;
	SHELL_WITNESS =
		shellWitness === undefined || !PASS_DEV || process.env.NODE_ENV === 'production'
			? null
			: (resolved.shellWitness ??= { report: shellWitness, seen: new Set(), islands: 0 });
	const root = ssrScope(null);
	CURRENT_SCOPE = root;
	// A root frame so use() keys resolve; the root component is the fallback
	// discovery job for a bare use() with no enclosing sub-component boundary.
	FRAME = {
		parent: null,
		seg: 0,
		nextChild: 0,
		scopedChildren: null,
		occ: null,
		path: '',
		deferred: false,
		asyncScope: '',
		namespace: undefined,
	};
	CURRENT_COMP = component;
	CURRENT_PROPS = props;
	CURRENT_PARENT_SCOPE = null;
	let body = '';
	let vtCandidates = false;
	let rawHtml = false;
	let rootSuspended = false;
	let signals: NativeSignalManifest | undefined;
	let nativePassCompleted = false;
	const nativeToken = NATIVE_READ_COLLECTOR === null ? -1 : beginActiveNativeReadScope(root);
	try {
		// Normalize the root's return the same way ssrComponent normalizes child
		// components: a compiled component returns its HTML string, but a plain
		// `.ts` root (the shape every @octanejs binding produces) returns a
		// createElement descriptor that must render through ssrChild.
		const out = invokeComponentBody(component, props, root, FRAME);
		body = serverComponentOutput(out, root, serverSignalOwner(FRAME), true);
		if (markers && out !== null && typeof out === 'object') {
			const marker = (out as { [BINDING_HTML_ROOT]?: string })[BINDING_HTML_ROOT];
			if (marker !== undefined) body = ssrBindingBlock(body, marker);
		}
		// A hydratable root's output opens with the protocol it speaks. Head
		// metadata folds in before it (isDocumentRoot, isLeadingHeadRoot).
		if (markers) body = PROTOCOL_MARK + body;
		nativePassCompleted = true;
	} catch (err) {
		err = normalizeThrownServerThenable(err);
		// A suspension with no enclosing @try unwinds to here; its thenable is
		// already in `suspended`, so fall through to the await + retry. Any other
		// throw is a genuine render failure — propagate it (the finally restores).
		if (!ssrIsSuspense(err)) throw err;
		rootSuspended = true;
	} finally {
		vtCandidates = VT_SSR_HAS_CANDIDATES;
		rawHtml = VT_SSR_HAS_RAW_HTML;
		try {
			if (nativeToken >= 0) NATIVE_READ_COLLECTOR!.endScope(nativeToken, nativePassCompleted);
			if (markers && nativePassCompleted)
				signals = NATIVE_READ_COLLECTOR?.serialize(
					NATIVE_SERVER_READS,
					RESOLVED?.initialDocumentSignals,
				);
		} finally {
			try {
				restoreAmbient(saved);
			} finally {
				// Cleanup callbacks may render too; release memo copies only after
				// they finish. Hosted results and streams can retain cssEntries.
				cssMap.replay = null;
				headBuf.replay = null;
			}
		}
	}
	if (resolved.bufferedErrors !== undefined) {
		for (const report of resolved.bufferedErrors.values()) {
			if (!report.reported) {
				report.reported = true;
				resolved.resourceOptions?.onError?.(report.error);
			}
		}
	}
	let css = '';
	for (const [hash, sheet] of cssMap) {
		css +=
			'<style data-octane="' +
			hash +
			'"' +
			(sheet.nonce === undefined ? nonceAttr : ' nonce="' + escapeAttr(sheet.nonce) + '"') +
			'>' +
			escapeEntireInlineStyleContent(sheet.css) +
			'</style>';
	}
	const result: FullPassResult = {
		body,
		head: headHtmlWithSheets(headBuf),
		css,
		serial,
		suspended,
		deferred,
		rootSuspended,
		vtCandidates,
		rawHtml,
		cssEntries: cssMap,
		sheets: headBuf.sheets,
		hasSignalControls: resolved.hasSignalControls === true,
	};
	if (signals !== undefined) result.signals = signals;
	return result;
}

// Re-run a set of discovery jobs (each an innermost suspending COMPONENT) in
// isolation, discarding their output — the emitted HTML always comes from a full
// pass. The point is only to reach the NEXT level's use() and populate RESOLVED,
// so a deep waterfall costs cheap subtree re-runs instead of full-tree re-renders.
// Returns the newly-surfaced suspensions + jobs. Ambient globals are saved /
// restored so concurrent renders stay isolated across the subsequent await.
function runDiscoveryRound(
	jobs: Job[],
	resolved: ResolvedMap,
	identifierPrefix: string,
): { suspended: SuspendedList; deferred: Job[] } {
	const saved = saveAmbient();
	NATIVE_SERVER_PASS = beginNativeServerPass();
	NATIVE_SERVER_READS = null;
	NATIVE_SERVER_FAILURES = 0;
	NATIVE_LOCAL_HOOK_DISPOSES = null;
	ACTIVE_PU_WARM_PLANS.length = 0;
	CURRENT_PU_WARM_CLAIMS = null;
	ID_COUNTER = 0;
	ID_PREFIX = identifierPrefix;
	SIGNAL_INSTANCE_PREFIX = identifierPrefix;
	SIGNAL_COMPONENT_INSTANCE_KEY = JSON.stringify([identifierPrefix, 'root']);
	SERVER_SIGNAL_OWNER_ACTIVE = false;
	SIGNAL_CONTROL_SITE = '';
	SIGNAL_LIST_KEYS = null;
	NONCE_ATTR = '';
	ASYNC_SCOPE = '';
	MARKERS = true;
	RETURN_IN_RANGE = false;
	PERMANENT_STATIC_HYDRATE_DEPTH = 0;
	VT_SSR_TRY_SEQ = 0;
	VT_SSR_HAS_CANDIDATES = false;
	VT_SSR_HAS_RAW_HTML = false;
	VT_SSR_STACK.length = 0;
	CSS = newStyleCollector();
	HEAD = {
		replay: null,
		html: '',
		charset: '',
		viewport: '',
		hints: new Set(),
		sheets: null,
		hintHtml: null,
		preloadXfer: null,
		rootSuffix: headOwnershipSuffix(identifierPrefix),
	};
	FALLBACK_HOIST_DEPTH = 0;
	const suspended = (SUSPENDED = [] as SuspendedList);
	SERIAL = [] as unknown[];
	const deferred = (DEFERRED = [] as Job[]);
	RESOLVED = resolved;
	CURRENT_SSR_ELEMENT = null;
	SSR_NESTING_WARNINGS = null;
	PASS_DEV = process.env.NODE_ENV !== 'production';
	SHELL_WITNESS = null;
	FRAME = null;
	CURRENT_COMP = null;
	CURRENT_PROPS = null;
	CURRENT_PARENT_SCOPE = null;
	try {
		for (let i = 0; i < jobs.length; i++) {
			const job = jobs[i];
			// A fresh frame reproducing the component's own path verbatim (same
			// parent chain + seg → framePath() yields the same string as the full
			// pass, so use() keys match RESOLVED across passes and rounds).
			const frame: Frame = {
				parent: job.frame.parent,
				seg: job.frame.seg,
				nextChild: 0,
				scopedChildren: null,
				occ: null,
				path: null,
				deferred: false,
				asyncScope: job.frame.asyncScope,
				namespace: undefined,
			};
			try {
				ssrRenderComponent(
					enterComponentFrame(
						job.comp,
						job.props,
						job.parentScope,
						frame,
						undefined,
						job.signalInstanceKey,
						undefined,
						job.signalListKeys,
						undefined,
						undefined,
					),
				);
			} catch (err) {
				// A bare (@try-less) use() in the job body rethrows SSR_SUSPENSE; the
				// thenable is already queued. A REAL error is DISCARDED here, not
				// propagated: discovery output is throwaway, and only the canonical
				// full pass renders the real tree, where the error can unwind to its
				// actual ancestor boundary (throwing from a discovery re-run would
				// reject render() even when an ancestor boundary handles it). The
				// error re-occurs deterministically on the final pass because its
				// use() inputs come from the same RESOLVED cache.
				if (!ssrIsSuspense(err)) continue;
			}
		}
	} finally {
		restoreAmbient(saved);
	}
	return { suspended, deferred };
}

// Race a settle await against the deadline (`timeoutMs`; 0 disables) so a
// thenable that never settles fails the render instead of hanging the request
// forever, and against the caller's AbortSignal so a dead request stops
// rendering.
async function raceSettleGuards(
	work: Promise<unknown>,
	timeoutMs: number,
	signal: AbortSignal | undefined,
): Promise<void> {
	const racers: Promise<unknown>[] = [work];
	let timer: unknown;
	let removeAbort: (() => void) | undefined;
	if (timeoutMs > 0) {
		racers.push(
			new Promise<never>((_, reject) => {
				timer = setHostTimeout(
					() => reject(new Error(formatServerError(32, timeoutMs))),
					timeoutMs,
				);
				// Don't let the deadline timer hold the event loop open if the render
				// settles first (Node-only; harmless where unref is absent).
				(timer as any)?.unref?.();
			}),
		);
	}
	if (signal) {
		racers.push(
			new Promise<never>((_, reject) => {
				const onAbort = () => reject(signal.reason);
				signal.addEventListener('abort', onAbort, { once: true });
				removeAbort = () => signal.removeEventListener('abort', onAbort);
			}),
		);
	}
	try {
		await (racers.length === 1 ? work : Promise.race(racers));
	} finally {
		clearHostTimeout(timer);
		removeAbort?.();
	}
}

function isThrownKey(key: string): boolean {
	return key.charCodeAt(0) === 124 /* '|' */ && key.startsWith('|throw#');
}

/** Every registration came from a resource reader's raw throw, not use(). */
function isThrownWave(suspended: SuspendedList): boolean {
	for (const { key } of suspended) if (!isThrownKey(key)) return false;
	return true;
}

// A buffered wave STALLS when a resource reader rethrew only thenables this
// render has already seen settle. The reader owns its value, so settling them
// again records nothing, and the retry can only succeed once the reader's own
// state changes, possibly on a later task (runBuffered paces those retries).
// Identity is the only evidence: a reader may throw a new, already-settled
// promise once per level of a cached waterfall, which is progress, not a stall.
function isStalledWave(suspended: SuspendedList, resolved: ResolvedMap): boolean {
	const seen = resolved.settledThrows;
	if (seen === undefined) return false;
	for (const { promise, key } of suspended) {
		if (!isThrownKey(key) || !seen.has(promise)) return false;
	}
	return true;
}

// Stalled retries wait on a timer after the rethrown thenables notify, so the
// timer or I/O callback that updates the reader can run first. The delay
// doubles from 1ms up to this cap, so a reader that never recovers costs about
// ten renders per second until the suspense deadline instead of one per task.
const STALLED_RETRY_MAX_DELAY_MS = 100;

/**
 * Consecutive stalled waves of one render, when the first of them settled, and
 * how many registrations it had. A stalled wave cannot advance the render by
 * itself, so it does not spend the pass budget; the stall is bounded by the
 * suspense deadline instead.
 */
interface SuspenseStall {
	waves: number;
	since: number;
	width: number;
}

// Counts a stalled wave of `width` registrations and returns how long to wait
// before retrying it, or -1 once the stall has lasted `timeoutMs`. A narrower
// wave means a stalled reader finished, so the others get a fresh deadline.
// Width only shrinks within a stall, so this restarts at most once per reader,
// and a reader cycling between settled thenables stays bounded.
function nextStalledRetryDelay(stall: SuspenseStall, timeoutMs: number, width: number): number {
	if (stall.waves === 0 || width < stall.width) {
		stall.waves = 0;
		stall.since = hostNow();
		stall.width = width;
	}
	const waves = ++stall.waves;
	const remainingMs =
		timeoutMs > 0 ? stall.since + timeoutMs - hostNow() : Number.POSITIVE_INFINITY;
	if (remainingMs <= 0) return -1;
	return Math.min(2 ** (waves - 1), STALLED_RETRY_MAX_DELAY_MS, remainingMs);
}

// Await everything a pass/round surfaced; cache each outcome in `resolved` by
// its key. Only render-local state is touched across the await. This is the
// BUFFERED pipeline's settle — nothing ships until everything resolves, so one
// settle-all per waterfall level is the fewest possible passes. The streaming
// pipeline uses settleFirstOfWave instead, so an early boundary isn't held
// hostage by a slow sibling.
async function settleSuspended(
	suspended: SuspendedList,
	resolved: ResolvedMap,
	timeoutMs: number,
	signal: AbortSignal | undefined,
): Promise<void> {
	const pu = (resolved as ResolvedMap).pu;
	// Snapshot the first pass, not an artificial -1: existing creation sites
	// are not evidence of new work on the first canonical retry.
	pu.recreate ??= { strikes: 0, prevCreated: pu.created.size };
	const settleAll = Promise.all(
		suspended.map(async ({ promise, key }) => {
			if (resolved.has(key)) return;
			// Batch registrations ('|pu#…' synthetic keys) resolve at their unwrap
			// sites by IDENTITY; plain use() entries stay string-key-only so their
			// occurrence-keyed semantics are untouched by the mirror.
			const isPu = key.charCodeAt(0) === 124 /* '|' */ && key.startsWith('|pu#');
			try {
				const outcome = { value: await promise, thenable: promise };
				resolved.set(key, outcome);
				if (isPu) pu.resolvedT.set(promise, outcome);
			} catch (reason) {
				const outcome = { reason, thenable: promise };
				resolved.set(key, outcome);
				if (isPu) pu.resolvedT.set(promise, outcome);
			}
			if (isThrownKey(key)) (resolved.settledThrows ??= new Set()).add(promise);
		}),
	);
	await raceSettleGuards(settleAll, timeoutMs, signal);
}

// One macrotask turn. Settlements triggered by the same event-loop turn (N
// timers expiring at the same deadline, a batch of IO completions) arrive as
// SEPARATE callbacks with a full microtask drain between each, so a
// microtask-only yield after the first settle cannot see the rest of the
// burst. setImmediate (Node) runs after the whole timers/poll phase — i.e.
// after every callback of the burst — with no timer clamp; setTimeout(0) is
// the portable fallback (edge runtimes without setImmediate).
const yieldMacrotask: () => Promise<void> =
	typeof setImmediate === 'function'
		? () => new Promise((resolve) => setImmediate(resolve))
		: () => new Promise((resolve) => setTimeout(resolve, 0));

interface StreamSettlementRecorder {
	promise: PromiseLike<unknown>;
	key: string;
	/** Batch registrations get a fresh synthetic key on every pass. */
	keys: Set<string> | null;
	batch: boolean;
	wave: number;
	/** Every registration is a resource reader's raw throw (see isThrownKey). */
	thrown: boolean;
	/** A thrown thenable that settled before the last full pass rethrew it. */
	settledBefore: boolean;
}

interface StreamSettlements {
	resolved: ResolvedMap | null;
	pending: Map<PromiseLike<unknown>, StreamSettlementRecorder>;
	wave: number;
	wake: (() => void) | null;
	/**
	 * Thenables whose settlement landed since the last full pass began, except
	 * resource-thrown ones that pass had already seen settle. A wave made
	 * progress only when one of its own members is here: a member the next pass
	 * no longer suspends on, or one that pass already consumed, is not progress.
	 * runStream clears it as each full pass begins.
	 */
	landed: Set<PromiseLike<unknown>>;
}

/** A member of this wave landed since the last full pass began (see StreamSettlements.landed). */
function waveLanded(suspended: SuspendedList, settlements: StreamSettlements): boolean {
	if (settlements.landed.size === 0) return false;
	for (const { promise } of suspended) if (settlements.landed.has(promise)) return true;
	return false;
}

function finishStreamSettlement(
	settlements: StreamSettlements,
	recorder: StreamSettlementRecorder,
	outcome: SuspenseOutcome,
): void {
	const resolved = settlements.resolved;
	if (resolved === null) return;
	if (!resolved.has(recorder.key)) resolved.set(recorder.key, outcome);
	if (recorder.keys !== null) {
		for (const key of recorder.keys) {
			if (!resolved.has(key)) resolved.set(key, outcome);
		}
		recorder.keys = null;
	}
	if (recorder.batch && !resolved.pu.resolvedT.has(recorder.promise)) {
		resolved.pu.resolvedT.set(recorder.promise, outcome);
	}
	if (recorder.thrown) (resolved.settledThrows ??= new Set()).add(recorder.promise);
	// A rethrown thenable that already settled records nothing its reader does
	// not own already, so it can end a wave's wait without being progress.
	if (!recorder.thrown || !recorder.settledBefore) settlements.landed.add(recorder.promise);
	settlements.pending.delete(recorder.promise);
	// Only a member of the current suspended list may end its wait. A vanished
	// branch's late result can warm replay state without starting another pass.
	if (recorder.wave === settlements.wave) settlements.wake?.();
}

function attachStreamSettlement(
	settlements: StreamSettlements,
	recorder: StreamSettlementRecorder,
): void {
	// Promise.resolve() returns native Promises directly and wraps custom
	// thenables so even synchronous thenables resume after this loop installs
	// the wave wake-up.
	Promise.resolve(recorder.promise).then(
		(value) => finishStreamSettlement(settlements, recorder, { value, thenable: recorder.promise }),
		(reason) =>
			finishStreamSettlement(settlements, recorder, { reason, thenable: recorder.promise }),
	);
}

// The STREAMING settle: await only until the FIRST unresolved thenable
// settles, then coalesce — one macrotask yield plus microtask drains — so
// everything else that landed in the same event-loop wave records into
// `resolved` too. The caller re-passes once per WAVE: on a staggered schedule
// the earliest boundary flushes at its own resolve time instead of waiting for
// the slowest sibling (a settle-all here held EVERY segment until the last
// thenable landed), while simultaneous resolutions still share one re-pass
// instead of costing a pass each.
//
// A wave STALLS when none of its members landed since the last full pass began
// (see StreamSettlements.landed), only resource-thrown thenables that pass had
// already seen settle (see isStalledWave). It still ends on the first settlement, so it may
// leave other members pending on real I/O. A stalled wave's retry is paced on
// the stall's backoff, which any settlement that can advance the render ends
// early, and the stall fails once it has lasted `timeoutMs`. Returns true for a
// stalled wave, which must not spend the caller's pass limit.
async function settleFirstOfWave(
	suspended: SuspendedList,
	resolved: ResolvedMap,
	timeoutMs: number,
	signal: AbortSignal | undefined,
	stall: SuspenseStall,
): Promise<boolean> {
	const pu = (resolved as ResolvedMap).pu;
	pu.recreate ??= { strikes: 0, prevCreated: pu.created.size };
	const settlements = (resolved.streamSettlements ??= {
		resolved,
		pending: new Map(),
		wave: 0,
		wake: null,
		landed: new Set(),
	});
	const wave = ++settlements.wave;
	let waiting = false;
	// The stalled readers among the members: the stall's width, since a wave
	// here may also hold members pending on real I/O (see nextStalledRetryDelay).
	let stale = 0;
	for (const { promise, key } of suspended) {
		if (resolved.has(key)) continue;
		let recorder = settlements.pending.get(promise);
		if (recorder === undefined) {
			const thrown = isThrownKey(key);
			recorder = {
				promise,
				key,
				keys: null,
				batch: key.startsWith('|pu#'),
				wave,
				thrown,
				settledBefore:
					thrown &&
					resolved.settledThrows?.has(promise) === true &&
					!settlements.landed.has(promise),
			};
			settlements.pending.set(promise, recorder);
			// Attach once per thenable, preserving a first-writer outcome for each
			// occurrence key. Even non-native thenables resume after this loop has
			// installed the wake-up. A shared producer never merges its use sites.
			attachStreamSettlement(settlements, recorder);
		} else {
			if (key !== recorder.key) (recorder.keys ??= new Set()).add(key);
			if (key.startsWith('|pu#')) recorder.batch = true;
			if (recorder.thrown && !isThrownKey(key)) recorder.thrown = false;
			recorder.wave = wave;
		}
		if (recorder.thrown && recorder.settledBefore) stale++;
		waiting = true;
	}
	if (!waiting) {
		stall.waves = 0;
		return false;
	}
	// A single wake-up replaces Promise.race's reaction on every still-pending
	// recorder each wave. Recording always precedes waking the next full pass.
	const first = new Promise<void>((resolve) => {
		settlements.wake = resolve;
	});
	try {
		await raceSettleGuards(first, timeoutMs, signal);
	} finally {
		settlements.wake = null;
	}
	// The winning recorder has recorded. Yield one macrotask so the rest of
	// this turn's burst fires, then drain microtasks while settlements keep
	// recording (a chained/non-native thenable needs an extra tick or two);
	// stop as soon as a drain adds nothing — stragglers get the next wave.
	await yieldMacrotask();
	let size = resolved.size;
	for (;;) {
		await Promise.resolve();
		await Promise.resolve();
		if (resolved.size === size) break;
		size = resolved.size;
	}
	// The coalesce yields sit OUTSIDE the guarded race, so an abort landing in
	// that window would otherwise hand back a normally-"settled" wave — and the
	// caller would spend a full pass (and possibly flush segments, or even
	// report allReady) on a dead request. Surface it here; the caller's catch
	// then marks pending boundaries errored exactly as a mid-race abort does.
	signal?.throwIfAborted();
	if (waveLanded(suspended, settlements)) {
		stall.waves = 0;
		return false;
	}
	const delayMs = nextStalledRetryDelay(stall, timeoutMs, stale);
	if (delayMs < 0) throw new Error(formatServerError(332, timeoutMs));
	// Other members may still be pending on real I/O. Their settlement ends the
	// wait at once instead of holding their boundaries behind this backoff.
	let timer: unknown;
	const progress = new Promise<void>((resolve) => {
		timer = setHostTimeout(resolve, delayMs);
		settlements.wake = () => {
			if (waveLanded(suspended, settlements)) resolve();
		};
	});
	try {
		await raceSettleGuards(progress, 0, signal);
	} finally {
		clearHostTimeout(timer);
		settlements.wake = null;
	}
	if (waveLanded(suspended, settlements)) {
		stall.waves = 0;
		return false;
	}
	return true;
}

// ---------------------------------------------------------------------------
// Uncached-creation livelock guard.
//
// Batch-registered thenables resolve by IDENTITY (resolvedT). A per-request
// promise CREATED in an ancestor's render and passed down through props is
// recreated by every full re-pass unless the compiler could cache the
// creation (puMemo) — each wave then settles instances the next pass never
// asks about, no boundary ever completes, and the render burns
// MAX_SUSPENSE_PASSES before erroring. This is the React-trained "uncached
// promise" shape (React's Fizz renders each boundary once, so there it only
// duplicates work instead of livelocking). The compiler memoizes inline
// creations at use() sites and in component-prop position, but shapes it
// cannot see (locals flowing into props, spreads, foreign-toolchain bodies)
// still reach the runtime — this guard keeps them terminating.
//
// Watched signature, once per settle→re-render cycle: no boundary completed,
// no new puMemo creation site was reached, no plain use() string key was
// recorded, and the new pass registers FRESH batch thenables (identities
// disjoint from the previous wave's). Carried-over registrations — a
// still-pending batch thenable re-registers on every pass by design — are
// normal batching at work, but they must only be EXCLUDED from the fresh set,
// never treated as a wave-wide veto: a slow stable fetch pending beside
// recreated sites would otherwise clear the evidence every pass while the
// recreated sites manufacture fast no-boundary waves straight into the
// MAX_SUSPENSE_PASSES error. One qualifying cycle can still be a legitimate
// waterfall level whose unwraps are trivial (un-memoized) references, so the
// first strike only ARMS consumption tracking: a real dependency stratum
// CONSUMES the settled wave's outcomes on the very next pass (identity hits
// in use()/puBatch), while a recreating ancestor never references the settled
// instances again. A second consecutive strike with zero consumption switches
// batching off for the rest of the request: puBatch stops
// registering/suspending, the first unresolved use() below it suspends under
// its stable frame-scoped STRING key instead, and key replay drives the
// render to completion — degraded (one newly recorded unwrap key per pass)
// but correct, matching what un-batched use() has always done for per-pass
// creations. (Still-pending stable work is unaffected by the switch: its
// use() suspends with the SAME thenable under a string key and resolves on
// settle exactly as un-batched code always has.)
function observeSuspenseWave(
	resolved: ResolvedMap,
	settled: SuspendedList,
	next: SuspendedList,
	boundaryProgress: boolean,
): boolean {
	const pu = resolved.pu;
	if (pu.batchDisabled === true) {
		pu.touched = undefined;
		return false;
	}
	let state = pu.recreate;
	if (state === undefined) state = pu.recreate = { strikes: 0, prevCreated: -1 };
	const createdGrew = pu.created.size !== state.prevCreated;
	state.prevCreated = pu.created.size;
	const touched = pu.touched;
	pu.touched = undefined;
	const reset = (): false => {
		state.strikes = 0;
		return false;
	};
	if (boundaryProgress || createdGrew) return reset();
	let prevPu: Set<PromiseLike<unknown>> | null = null;
	for (const { promise, key } of settled) {
		if (key.charCodeAt(0) === 124 /* '|' */ && key.startsWith('|pu#')) {
			(prevPu ??= new Set()).add(promise);
		} else if (resolved.has(key)) {
			// A plain use() key settled — that site advances next pass.
			return reset();
		}
	}
	if (prevPu === null) return reset();
	let sawFresh = false;
	for (const { promise, key } of next) {
		if (key.charCodeAt(0) !== 124 || !key.startsWith('|pu#')) continue;
		// Carried-over (still pending) and already-settled identities are not
		// recreation — but they are also not progress, so they merely don't
		// count as fresh (see the mixed-recreation note above).
		if (prevPu.has(promise) || pu.resolvedT.has(promise)) continue;
		sawFresh = true;
		break;
	}
	if (!sawFresh) return reset();
	if (touched !== undefined) {
		// Tracking was armed by the previous strike: any identity hit against
		// the settled wave means its outcomes were consumed — a real stratum.
		for (const promise of prevPu) {
			if (touched.has(promise)) return reset();
		}
	}
	if (++state.strikes < 2) {
		pu.touched = new Set(); // arm consumption tracking for the next pass
		return false;
	}
	pu.batchDisabled = true;
	// The immediate retry abandons this pass's registrations. puBatch usually
	// observes its own promises, but directly thrown resources and speculative
	// warm work may not have subscribers yet. Observe every outcome without
	// waiting or recording obsolete string-key results into the replay cache.
	for (const { promise } of next) Promise.resolve(promise).then(NOOP, NOOP);
	if (process.env.NODE_ENV !== 'production') {
		console.error(
			'octane SSR: use() thenables appear to be re-created on every render pass — ' +
				'promises created during an ancestor render and passed down (e.g. via props) ' +
				'get a fresh identity each pass, so their boundaries can never resolve by ' +
				'identity. Create the promise at its use() site, or hoist the creation out ' +
				'of render (the compiler caches analyzable inline creations automatically). ' +
				'Falling back to per-site replay for the rest of this render.',
		);
	}
	// The caller must recollect suspensions under the new per-site regime.
	// Waiting for the just-created batch would settle identities that this
	// canonical retry is about to replace again.
	return true;
}

// The await-everything render core. Runs full canonical passes interleaved with
// cheap discovery rounds until nothing suspends, then returns the final pass —
// so every `use(thenable)` is resolved and the @try success arms are rendered.
// Used by `prerender` (React's static API).
async function runBuffered(
	component: ServerComponent,
	props: any,
	options: RenderOptions | undefined,
	nonceAttr: string,
	resolved: ResolvedMap,
): Promise<FullPassResult> {
	const timeoutMs = options?.timeoutMs ?? SUSPENSE_TIMEOUT_MS;
	const signal = options?.signal;
	const identifierPrefix = options?.identifierPrefix ?? '';
	let attempt = 0;
	let lastSettled: SuspendedList | null = null;
	const stall: SuspenseStall = { waves: 0, since: 0, width: 0 };
	for (;;) {
		// Bail before doing pass work if the request already died.
		signal?.throwIfAborted();
		// A full canonical pass. If nothing suspended, this IS the answer — the
		// no-suspense fast path returns here after exactly one pass.
		let pass: FullPassResult;
		try {
			pass = withStream(null, resolved, () =>
				runFullFramedPass(component, props, resolved, nonceAttr, identifierPrefix),
			);
		} catch (err) {
			options?.onError?.(err);
			throw err;
		}
		if (pass.suspended.length === 0) return pass;
		if (lastSettled !== null && observeSuspenseWave(resolved, lastSettled, pass.suspended, false)) {
			continue;
		}
		// Between full passes, greedily discover deeper waterfall levels with cheap
		// SUBTREE re-runs (skipping the static bulk) so the NEXT full pass jumps
		// straight to canonical. A root-level boundary (job.frame.parent === null)
		// re-runs the whole tree anyway, so for those we just loop to a full pass.
		let jobs = pass.deferred;
		let pending = pass.suspended;
		for (;;) {
			// MAX bounds the TOTAL awaits (full-pass- and round-driven) so a
			// never-resolving or nondeterministic use() can't wedge the loop.
			// Stalled waves are bounded by time instead (see below).
			const stalled = isStalledWave(pending, resolved);
			if (!stalled && ++attempt > MAX_SUSPENSE_PASSES) {
				const err = new Error(
					isThrownWave(pending)
						? formatServerError(333, MAX_SUSPENSE_PASSES)
						: formatServerError(47, MAX_SUSPENSE_PASSES),
				);
				options?.onError?.(err);
				throw err;
			}
			await settleSuspended(pending, resolved, timeoutMs, signal);
			if (stalled) {
				const delayMs = nextStalledRetryDelay(stall, timeoutMs, pending.length);
				if (delayMs < 0) {
					const err = new Error(formatServerError(332, timeoutMs));
					options?.onError?.(err);
					throw err;
				}
				await raceSettleGuards(
					new Promise<void>((resolve) => setHostTimeout(resolve, delayMs)),
					0,
					signal,
				);
			} else {
				stall.waves = 0;
			}
			lastSettled = pending;
			if (jobs.length === 0 || !jobs.every((j) => j.frame.parent !== null)) break;
			const round = withStream(null, resolved, () =>
				runDiscoveryRound(jobs, resolved, identifierPrefix),
			);
			if (round.suspended.length === 0) break; // fully discovered → next full pass is canonical
			pending = round.suspended;
			jobs = round.deferred;
		}
		// Discovery rounds replay suspended subtrees with their CAPTURED props,
		// so their identity hits are stale-prop consumption, not canonical
		// progress — discard them so the livelock guard only credits identity
		// hits made by the next full pass.
		if (resolved.pu.touched !== undefined) resolved.pu.touched = new Set();
		// Loop → another full canonical pass with the now-populated cache. If it
		// still suspends (a nondeterministic render whose keys shift), it simply
		// makes progress via more full passes, bounded by MAX_SUSPENSE_PASSES.
	}
}

/** Turn a completed pass into the `{ html, css }` result (head folded in, seeds appended). */
function passToResult(
	pass: FullPassResult,
	nonceAttr: string,
	separateHead: boolean = false,
	independentHydration: boolean = false,
	externalSignalBootstrap: boolean = false,
): RenderResult {
	let body = pass.body;
	if (pass.serial.length > 0) body += serializeSuspenseSeeds(pass.serial, nonceAttr);
	if (pass.signals !== undefined) body += serializeNativeSignalSeeds(pass.signals, nonceAttr);
	if (!externalSignalBootstrap && (pass.hasSignalControls || independentHydration)) {
		body +=
			'<script ' +
			STREAM_SCRIPT_ATTR +
			nonceAttr +
			'>' +
			streamedSignalBootstrapJs(independentHydration) +
			'</script>';
	}
	// Unclaimed view-transition arm candidates strip at emission (see vtSsrStrip).
	// Stripping the two channels separately equals stripping the folded string:
	// no match spans the join. On body-only renders, `head + html` remains
	// byte-identical to folded output; authored heads change the insertion point.
	let result: RenderResult;
	if (separateHead) {
		result = {
			html: pass.vtCandidates ? vtSsrStrip(body, pass.rawHtml) : body,
			css: pass.css,
			head: pass.vtCandidates ? vtSsrStrip(pass.head, pass.rawHtml) : pass.head,
		};
	} else {
		const html = spliceHead(body, pass.head);
		result = { html: pass.vtCandidates ? vtSsrStrip(html, pass.rawHtml) : html, css: pass.css };
	}
	if (pass.signals !== undefined) result.signals = pass.signals;
	return result;
}

async function collectBufferedInjection(
	injection: StreamInjectionSource,
	signal: AbortSignal | undefined,
): Promise<string> {
	let revision = 0;
	let wake: (() => void) | undefined;
	let settled = false;
	let failed = false;
	let failure: unknown;
	const notify = (): void => {
		revision++;
		const resume = wake;
		wake = undefined;
		resume?.();
	};
	const unsubscribe = injection.subscribe(notify);
	signal?.addEventListener('abort', notify, { once: true });
	injection.done.then(
		() => {
			settled = true;
			notify();
		},
		(error) => {
			failed = true;
			failure = error;
			settled = true;
			notify();
		},
	);
	let html = '';
	try {
		injection.renderComplete?.();
		for (;;) {
			signal?.throwIfAborted();
			const chunk = injection.take();
			if (chunk !== '') {
				html += chunk;
				injection.accepted?.();
				continue;
			}
			if (settled) {
				if (failed) throw failure;
				return html;
			}
			const observed = revision;
			await new Promise<void>((resolve) => {
				wake = resolve;
				if (settled || revision !== observed) {
					wake = undefined;
					resolve();
				}
			});
		}
	} finally {
		unsubscribe();
		signal?.removeEventListener('abort', notify);
	}
}

function insertBufferedInjection(pass: FullPassResult, injection: string): void {
	if (injection === '') return;
	const tailStart = documentTailStart(pass.body);
	pass.body =
		tailStart === -1
			? pass.body + injection
			: pass.body.slice(0, tailStart) + injection + pass.body.slice(tailStart);
}

/**
 * React `react-dom/static` `prerender` — await ALL data (Suspense boundaries
 * resolve to their success arm), then return the complete `{ html, css }`. Use
 * for SSG / any place that wants fully-resolved HTML with no client fallback.
 * This is the buffered, await-everything behaviour of the old `render()`.
 */
export async function prerender(
	entryComponent: ServerRenderNode,
	props?: any,
	options?: RenderOptions,
): Promise<RenderResult> {
	let component: ServerComponent;
	[component, props, options] = renderEntry(entryComponent, props, options);
	const preparedOptions = needsAutomaticSignalInjection(options)
		? await prepareAutomaticSignalInjection(options as StreamOptions)
		: options;
	const injection = (preparedOptions as StreamOptions | undefined)?.injection;
	const cancelRender = injection === undefined ? undefined : new AbortController();
	// The producer's deadline can expire while the render is still suspended.
	// Abort the renderer's own guarded waits rather than abandoning a raced render.
	injection?.done.then(NOOP, (error) => cancelRender!.abort(error));
	const renderOptions =
		cancelRender === undefined
			? preparedOptions
			: {
					...preparedOptions,
					signal:
						preparedOptions?.signal === undefined
							? cancelRender.signal
							: AbortSignal.any([preparedOptions.signal, cancelRender.signal]),
				};
	const nonceAttr = nonceAttrOf(renderOptions);
	let resolved: ResolvedMap | undefined;
	try {
		resolved = newResolvedMap(renderOptions ?? null);
		const pass = await runBuffered(component, props, renderOptions, nonceAttr, resolved);
		if (injection !== undefined) {
			try {
				insertBufferedInjection(
					pass,
					await collectBufferedInjection(injection, renderOptions?.signal),
				);
			} catch (error) {
				renderOptions?.onError?.(error);
				throw error;
			}
		}
		return passToResult(
			pass,
			nonceAttr,
			renderOptions?.headChannel === 'separate',
			renderOptions?.independentHydration !== undefined,
			renderOptions?.earlySignalBootstrap === 'external',
		);
	} catch (error) {
		try {
			injection?.cancel?.(error);
		} catch {
			// Cleanup cannot replace the render failure or request's abort reason.
		}
		throw error;
	} finally {
		if (resolved !== undefined) releaseServerRenderResources(resolved);
	}
}

/**
 * Stream variant of {@link prerender}, mirroring React's `prerenderToNodeStream`
 * semantics: the promise resolves only after the await-everything render fully
 * completes, and `prelude` is the transport for the COMPLETE document bytes —
 * the deduped scoped-style tags first, then the folded html (the order a
 * streamed shell serves). There is no `postponed` field: Octane has no
 * postpone/resume protocol (a documented non-goal). `node:stream` loads
 * lazily on call, so edge bundles that never invoke this pay nothing.
 * `headChannel: 'separate'` has no channel to land in here and is ignored
 * (the head folds), with a development diagnostic.
 */
export async function prerenderToNodeStream(
	entryComponent: ServerRenderNode,
	props?: any,
	options?: RenderOptions,
): Promise<{ prelude: import('node:stream').Readable }> {
	if (typeof entryComponent !== 'function' && options === undefined) {
		options = props;
		props = undefined;
	}
	let resolved = options;
	if (options?.headChannel === 'separate') {
		if (process.env.NODE_ENV !== 'production') {
			console.error(
				"prerenderToNodeStream() streams one document and has no separate head channel; headChannel: 'separate' was ignored. Use prerender() for a split head.",
			);
		}
		resolved = { ...options, headChannel: undefined };
	}
	const result = await prerender(entryComponent, props, resolved);
	// The server runtime must bundle for platform-neutral (edge) targets — see
	// ssr-production-bundle.test.ts — so the node-only dependency resolves at
	// RUNTIME through process.getBuiltinModule (a plain call no bundler follows,
	// evaluated only when this node-only API is actually invoked).
	const getBuiltin = (globalThis as any).process?.getBuiltinModule as
		((id: string) => any) | undefined;
	if (getBuiltin === undefined) throw new Error(formatServerError(57));
	const { Readable } = getBuiltin('node:stream');
	const chunks: Uint8Array[] = [];
	const encoder = sharedTextEncoder();
	if (result.css !== '') chunks.push(encoder.encode(result.css));
	chunks.push(encoder.encode(result.html));
	return { prelude: Readable.from(chunks, { objectMode: false }) };
}

// ═══════════════════════════════════════════════════════════════════════════
// Hosted server rendering — react-hosted-octane-compat-plan.md §9.1.
//
// A React host (octane/react/server) runs one SYNCHRONOUS hosted attempt per
// Fizz task execution, inside the React component render. The session — kept
// by the host, keyed on Fizz's replay-stable task identity — persists the
// resolved/parallel-use maps across that island's Fizz retries, so a replayed
// pass reuses puMemo's original thenables and every settled outcome replays
// synchronously. An unhandled suspension is NOT awaited here: the attempt
// returns one identity-stable, status-stamped STRATUM aggregate that records
// outcomes into the session as they settle; the host delegates the wait to
// `React.use(stratum)` (Fizz's positional replay state — Phase 0 evidence).
// Do NOT call public renderToString for this: its bare-root suspension
// contract throws and each call owns a fresh resolved map.
// ═══════════════════════════════════════════════════════════════════════════

// Read hook for FOREIGN host contexts during a hosted pass (§6.4): the server
// wrapper reads React contexts directly (React.use) — no mirror or registry.
let HOSTED_FOREIGN_CONTEXT_READER: ((context: object) => unknown) | null = null;
let HOSTED_SESSION: HostedServerSession | null = null;

function hostedResourceHints() {
	const session = HOSTED_SESSION;
	// A nested standalone render has its own resolved map and head collector.
	return session && RESOLVED === session.resolved ? session.resourceHints : undefined;
}

function readHostedForeignContext<T>(usable: unknown, api: string): T {
	if (usable !== null && typeof usable === 'object' && HOSTED_FOREIGN_CONTEXT_READER !== null) {
		return HOSTED_FOREIGN_CONTEXT_READER(usable as object) as T;
	}
	throw new Error(formatServerError(12, api));
}

/** @internal hosted-host ABI. Opaque outside octane/react/server. */
export interface HostedServerSession {
	resolved: ResolvedMap;
	readonly resourceHints: ResourceHintHost;
	/** Identity-stable settled-work aggregates, one per suspension stratum. */
	strata: (PromiseLike<void> & { status?: string })[];
}

/** @internal hosted-host ABI. */
export function createHostedServerSession(resourceHints: ResourceHintHost): HostedServerSession {
	return { resolved: newResolvedMap(), resourceHints, strata: [] };
}

export interface HostedAttemptOptions {
	identifierPrefix?: string;
	/** CSP nonce for inline seed scripts (same contract as RenderOptions.nonce). */
	nonce?: string;
	readForeignContext?: (context: object) => unknown;
}

export type HostedAttemptResult =
	| {
			status: 'complete';
			html: string;
			/** Hoisted head output — the host must translate or reject it (§9.2). */
			head: string;
			/** Per-hash scoped stylesheets for host-level dedupe (§9.2). */
			cssEntries: Map<string, InjectedStyle>;
	  }
	| { status: 'suspended'; stratum: PromiseLike<void> };

/**
 * One stratum recorder: settles every suspended job into the session maps
 * (both string-keyed and thenable-identity parallel-use outcomes), never
 * rejects, and stamps its own status in place so a Fizz replay's
 * `React.use(stratum)` unwraps settled strata synchronously.
 * @internal hosted-host ABI.
 */
function recordHostedStratum(
	suspended: SuspendedList,
	resolved: ResolvedMap,
): PromiseLike<void> & { status?: string; value?: unknown } {
	const pu = resolved.pu;
	const recorders = suspended.map(({ promise, key }) =>
		(async () => {
			const isPu = key.startsWith('|pu#');
			try {
				const value = await promise;
				const outcome = { value, thenable: promise };
				if (!resolved.has(key)) resolved.set(key, outcome);
				if (isPu && !pu.resolvedT.has(promise)) pu.resolvedT.set(promise, outcome);
			} catch (reason) {
				const outcome = { reason, thenable: promise };
				if (!resolved.has(key)) resolved.set(key, outcome);
				if (isPu && !pu.resolvedT.has(promise)) pu.resolvedT.set(promise, outcome);
			}
		})(),
	);
	const aggregate = Promise.all(recorders).then(() => {
		aggregate.status = 'fulfilled';
		aggregate.value = undefined;
	}) as Promise<void> & { status?: string; value?: unknown };
	aggregate.status = 'pending';
	return aggregate;
}

/**
 * Run ONE synchronous hosted pass against a persistent session. Complete
 * passes return body HTML (suspense seeds appended, view-transition residue
 * stripped) plus separated head/css channels; a suspended pass registers and
 * returns its stratum. Unhandled render ERRORS throw out of this call — the
 * host lets them escape to Fizz (§9.1).
 * @internal hosted-host ABI.
 */
export function renderHostedAttempt(
	session: HostedServerSession,
	component: ServerComponent,
	props: any,
	options?: HostedAttemptOptions,
): HostedAttemptResult {
	const nonceAttr = nonceAttrOf(options as RenderOptions | undefined);
	const previousReader = HOSTED_FOREIGN_CONTEXT_READER;
	const previousSession = HOSTED_SESSION;
	HOSTED_FOREIGN_CONTEXT_READER = options?.readForeignContext ?? null;
	HOSTED_SESSION = session;
	let pass: FullPassResult;
	try {
		pass = withStream(null, session.resolved, () =>
			runFullFramedPass(
				component,
				props,
				session.resolved,
				nonceAttr,
				options?.identifierPrefix ?? '',
			),
		);
	} finally {
		HOSTED_FOREIGN_CONTEXT_READER = previousReader;
		HOSTED_SESSION = previousSession;
	}
	// Delegate to the host ONLY for a bare suspension that escaped the root.
	// A suspension OWNED by a local @try ships its @pending arm in this pass's
	// HTML (the §9.1 v1 contract: hydration/client retry completes it), so the
	// island is complete from the host's perspective.
	if (pass.rootSuspended) {
		const stratum = recordHostedStratum(pass.suspended, session.resolved);
		session.strata.push(stratum);
		return { status: 'suspended', stratum };
	}
	let body = pass.body;
	if (pass.serial.length > 0) body += serializeSuspenseSeeds(pass.serial, nonceAttr);
	if (pass.signals !== undefined) body += serializeNativeSignalSeeds(pass.signals, nonceAttr);
	if (pass.vtCandidates) body = vtSsrStrip(body, pass.rawHtml);
	return { status: 'complete', html: body, head: pass.head, cssEntries: pass.cssEntries };
}

/**
 * React `react-dom/server` `renderToString` — a SINGLE synchronous pass, no
 * awaiting. A Suspense boundary that suspends renders its fallback (the inline
 * `@try`/`@pending` arm); a bare `use(thenable)` with no enclosing boundary throws
 * instead of returning an incomplete document. Synchronously-resolved
 * `use()` in the shell still seeds. Use `prerender` when you need the data awaited.
 */
export function renderToString(
	entryComponent: ServerRenderNode,
	props?: any,
	options?: RenderOptions,
): RenderResult {
	let component: ServerComponent;
	[component, props, options] = renderEntry(entryComponent, props, options);
	options?.signal?.throwIfAborted();
	const nonceAttr = nonceAttrOf(options);
	const resolved: ResolvedMap = newResolvedMap(options ?? null);
	let pass: FullPassResult;
	try {
		pass = withStream(null, resolved, () =>
			runFullFramedPass(component, props, resolved, nonceAttr, options?.identifierPrefix ?? ''),
		);
		if (pass.rootSuspended) throw new Error(formatServerError(60));
	} catch (err) {
		options?.onError?.(err);
		throw err;
	} finally {
		releaseServerRenderResources(resolved);
	}
	return passToResult(
		pass,
		nonceAttr,
		options?.headChannel === 'separate',
		options?.independentHydration !== undefined,
		options?.earlySignalBootstrap === 'external',
	);
}

/**
 * React `react-dom/server` `renderToStaticMarkup` — a single synchronous pass
 * producing clean, NON-hydratable HTML: no `<!--[-->`/`<!--]-->` block markers,
 * no head-adoption markers, no suspense seed script. For static pages / email.
 */
export function renderToStaticMarkup(
	entryComponent: ServerRenderNode,
	props?: any,
	options?: RenderOptions,
): RenderResult {
	let component: ServerComponent;
	[component, props, options] = renderEntry(entryComponent, props, options);
	options?.signal?.throwIfAborted();
	const nonceAttr = nonceAttrOf(options);
	const resolved: ResolvedMap = newResolvedMap(options ?? null);
	let pass: FullPassResult;
	try {
		pass = withStream(null, resolved, () =>
			runFullFramedPass(
				component,
				props,
				resolved,
				nonceAttr,
				options?.identifierPrefix ?? '',
				false,
			),
		);
		if (pass.rootSuspended) throw new Error(formatServerError(60));
	} catch (err) {
		options?.onError?.(err);
		throw err;
	} finally {
		releaseServerRenderResources(resolved);
	}
	// No seeds (non-hydratable). Head is folded in without adoption markers, or
	// handed over on its own under `headChannel: 'separate'`.
	if (options?.headChannel === 'separate') {
		return {
			html: pass.vtCandidates ? vtSsrStrip(pass.body, pass.rawHtml) : pass.body,
			css: pass.css,
			head: pass.vtCandidates ? vtSsrStrip(pass.head, pass.rawHtml) : pass.head,
		};
	}
	const html = spliceHead(pass.body, pass.head);
	return { html: pass.vtCandidates ? vtSsrStrip(html, pass.rawHtml) : html, css: pass.css };
}

// ═══════════════════════════════════════════════════════════════════════════
// Streaming SSR — renderToPipeableStream / renderToReadableStream.
//
// Pass-based out-of-order streaming built on the SAME engine as `prerender`:
//
//   1. SHELL pass: one `runFullFramedPass`. A `@try` that suspends emits its
//      fallback with a leading `<template data-oct-b="opaque-id">` sentinel and
//      registers itself (keyed by frame path, so the id is stable across
//      passes). The shell flushes immediately (styles + head + body + shell
//      seeds + the inline swap runtime).
//   2. Each WAVE: await the FIRST suspended thenable to settle — coalescing
//      anything else that lands in the same event-loop turn
//      (settleFirstOfWave) — then re-run a full pass against the now-warmer
//      RESOLVED cache. `ssrTry` captures each registered boundary's
//      freshly-rendered content + its `use()` seed slice; newly-completed
//      boundaries flush as hidden parsing-safe segments followed by the swap
//      script. A nested `<template>` preserves table/select content; SVG and
//      MathML segments additionally carry their namespace container.
//      which swaps the content into the boundary's live range. Waves repeat
//      until no boundary is pending (MAX_SUSPENSE_PASSES bounds CONSECUTIVE
//      passes that complete no boundary — one pass per resolution wave is the
//      design, not a runaway, so flushing a segment resets the counter).
//
// A registered boundary ALWAYS returns its pending form (template + fallback)
// to the surrounding pass — its real content ships ONLY via its own segment, so
// a nested pending boundary inside a completed one swaps later by discovery
// order (tracked separately from its opaque id). On promise rejection the next
// pass's `use()` throws the reason, and the nearest Suspense boundary is marked
// errored: its fallback stays and `$OCTRX` tells hydration to render it fresh.
//
// Hydration: `$OCTRC` stashes the boundary's seed JSON on `window.$OCTS[id]`
// and removes the template; the client sees the boundary's `[$?id` open
// without it, scopes that boundary's seeds, and adopts the swapped-in DOM. A boundary still pending when the stream ends
// (abort/error) keeps its template: hydration client-renders that boundary, as
// React does for a boundary the server could not finish (the standard degraded
// path).
//
// Intentional scope notes (documented divergences from React Fizz):
//   - No selective hydration (octane has no synthetic event replay system).
//   - Per-WAVE full re-passes rather than per-boundary incremental renders —
//     each resolution wave costs one full pass (reusing `prerender`'s cache +
//     discovery engine), buying per-boundary delivery: a boundary streams at
//     its own resolve time, not at the round's slowest sibling.
//   - Head ELEMENTS and hints hoisted from INSIDE a streamed boundary don't
//     ship in the stream (the shell's head already flushed); the client
//     re-creates them on hydration via headBlock / the hint emitters. Float
//     SHEET resources are the exception: each wave diffs `pass.sheets` against
//     what is already on the wire and ships new tags in a hidden carrier that
//     the inline `$OCTRH` hoists into document.head — without it, late-styled
//     content would FOUC until hydration and a no-JS consumer would never
//     receive the CSS at all.
// ═══════════════════════════════════════════════════════════════════════════

interface StreamBoundary {
	/** Per-stream opaque DOM protocol key (never reused by another render). */
	id: string;
	/** Discovery order, used as the stable tiebreaker among reachable siblings. */
	order: number;
	state: 'pending' | 'guard' | 'done' | 'errored';
	/** Root-local IDs represented by an enclosing catch owner's shell content. */
	catchGuardIdCount?: number;
	/** Positional seeds represented by that content. */
	catchGuardSeedCount?: number;
	/** The sentinel is retained in the accepted shell or an immutable parent segment. */
	catchGuardCaptured?: boolean;
	/** Pending descendants to wake if the client claimed the guard before its reveal. */
	abandoned?: string[] | undefined;
	/** Recoverable render error retained for the public streaming onError callback. */
	error?: unknown;
	/** Whether this boundary's recoverable error has reached onError. */
	errorReported?: boolean | undefined;
	/** Whether its client-render recovery instruction was accepted by the transport. */
	errorFlushed?: boolean | undefined;
	/** The client graph is erased, so failure retains the authored server fallback. */
	serverOwnedStatic: boolean;
	/** Inner branch-range html (`<!--[-->…<!--]-->`) from the resolving pass. */
	html: string;
	/** Whether the accepted segment requires quote-aware candidate stripping. */
	rawHtml: boolean;
	/** Whether ViewTransition candidates were active when this segment finalized. */
	vtCandidates: boolean;
	/** This boundary's `use()` seed slice from the resolving pass. */
	seeds: unknown[];
	/** Ready native values captured with this exact accepted segment. */
	signals?: NativeSignalManifest | undefined;
	/** Number of boundary-local useIds consumed before the shell suspended. */
	pendingIdOffset: number;
	/** Namespace inherited by this boundary's content arm. */
	namespace: 'html' | 'svg' | 'mathml';
	/** Enclosing `ssrTry` keys, outermost first (including non-suspending tries). */
	ancestors: string[];
	/** Enclosing content/fallback owners used to prune vanished template paths. */
	owners: string[];
}

interface StreamState {
	boundaries: Map<string, StreamBoundary>;
	/** Candidate children by enclosing owner; stale keys are rechecked after replay. */
	boundaryChildren: Map<string, Set<string>>;
	/** Gates guard capture work; stale true values only cost one scan. */
	hasUncapturedCatchGuards: boolean;
	/** Gates errored-boundary scans when no boundary has errored in this stream. */
	hasErroredBoundaries: boolean;
	nextId: number;
	token: string;
	/** Boundary positions reached by the active full-tree pass, when tracked. */
	activePassBoundaryKeys: Set<string> | null;
	/** Content-arm nesting while the synchronous pass walks `ssrTry` calls. */
	activeTryKeys: string[];
	/** All arm owners (content/fallback) while walking nested `ssrTry` calls. */
	activeOwnerKeys: string[];
	/** Undo log scoped to one synchronous full pass; null between passes. */
	replay: StreamBoundaryReplayEntry[] | null;
	/** True once the shell has been emitted and pass.body is no longer read. */
	discardBody: boolean;
}

function hasPendingStreamBoundary(stream: StreamState): boolean {
	for (const boundary of stream.boundaries.values()) {
		if (boundary.state === 'pending') return true;
	}
	return false;
}

interface StreamBoundaryReplayEntry {
	key: string;
	boundary: StreamBoundary | undefined;
	value: StreamBoundary | undefined;
}

// Render-phase retries need the stream registry as it stood on entry to the
// component. Copying every boundary at EVERY component multiplies a full wave's
// work by the already-discovered boundary count. Checkpoint this pass-local log
// instead, recording only actual registry mutations. Boundary arrays are replaced,
// never mutated, so their previous references are sufficient for rollback.
function recordStreamBoundaryMutation(stream: StreamState, key: string): void {
	if (stream.replay === null) return;
	const boundary = stream.boundaries.get(key);
	stream.replay.push({
		key,
		boundary,
		value: boundary === undefined ? undefined : { ...boundary },
	});
}

function rewindStreamBoundaryReplay(stream: StreamState, checkpoint: number): void {
	const replay = stream.replay;
	if (replay === null) return;
	let restoredDeletion = false;
	while (replay.length > checkpoint) {
		const saved = replay.pop()!;
		if (saved.boundary === undefined) {
			stream.boundaries.delete(saved.key);
		} else {
			const boundary = saved.boundary;
			const value = saved.value!;
			Object.assign(boundary, value);
			// These optional fields can be introduced by the discarded pass.
			boundary.error = value.error;
			boundary.errorReported = value.errorReported;
			boundary.errorFlushed = value.errorFlushed;
			boundary.abandoned = value.abandoned;
			if (value.state === 'guard' && !value.catchGuardCaptured)
				stream.hasUncapturedCatchGuards = true;
			if (value.state === 'errored') stream.hasErroredBoundaries = true;
			if (!stream.boundaries.has(saved.key)) restoredDeletion = true;
			stream.boundaries.set(saved.key, boundary);
		}
	}
	if (restoredDeletion) {
		// Restoring a pruned boundary appends it to Map. Re-establish discovery
		// order only on this rare path, including recoverable-error report order.
		const ordered = [...stream.boundaries].sort((a, b) => a[1].order - b[1].order);
		stream.boundaries.clear();
		for (const [key, boundary] of ordered) stream.boundaries.set(key, boundary);
	}
}

function recordStreamBoundaryOwners(stream: StreamState, childKey: string, owners: string[]): void {
	// Retaining old memberships keeps restored owner paths reachable after replay.
	for (const owner of owners) {
		let children = stream.boundaryChildren.get(owner);
		if (children === undefined) stream.boundaryChildren.set(owner, (children = new Set()));
		children.add(childKey);
	}
}

// Every boundary id includes a render-unique token. The counter proves
// uniqueness for every stream produced by this module instance; the realm salt
// prevents a second bundled copy/server isolate from restarting at the same
// wire id when their output is composed into one document. Initialize it on the
// first stream: Workers runtimes forbid random generation during module
// evaluation. IDs deliberately expose no structure the client relies on —
// discovery order lives separately.
let STREAM_REALM_SALT: string | null = null;

function streamRealmSalt(): string {
	if (STREAM_REALM_SALT !== null) return STREAM_REALM_SALT;
	const crypto = (globalThis as any).crypto as { randomUUID?: () => string } | undefined;
	const entropy =
		crypto?.randomUUID?.().replace(/-/g, '') ??
		Date.now().toString(36) + Math.random().toString(36).slice(2);
	return (STREAM_REALM_SALT = entropy.replace(/[^a-zA-Z0-9_-]/g, ''));
}
let NEXT_STREAM_TOKEN = 0;

function createStreamToken(): string {
	return 'os' + streamRealmSalt() + '-' + (NEXT_STREAM_TOKEN++).toString(36);
}

// Active streaming render, or null (buffered/sync renders). NOT part of the
// ambient snapshot: every pass explicitly installs its stream (or null for a
// buffered pass) through withStream, so nested render entry points restore the
// enclosing registry without registering their boundaries into it.
let STREAM: StreamState | null = null;

function representedStreamBoundaryIds(html: string): Set<string> {
	const prefix = STREAM_BOUNDARY_ATTR + '="';
	const ids = new Set<string>();
	let cursor = 0;
	for (;;) {
		const at = html.indexOf(prefix, cursor);
		if (at === -1) return ids;
		cursor = at + prefix.length;
		const end = html.indexOf('"', cursor);
		if (end !== -1) ids.add(html.slice(cursor, end));
		// Preserve literal includes semantics when raw text contains nested prefixes.
	}
}

// Once a boundary finalizes, only descendant entries whose template sentinel is
// present in that FINAL segment remain reachable. A child registered while
// rendering a fallback, or in content an errored outer boundary later dropped,
// otherwise keeps the stream pending forever after its DOM template vanished.
// Judge direct registered ownership only; a deeper descendant belongs to its
// nearest registered owner, whose own segment performs the next pruning step.
function pruneUnrepresentedStreamDescendants(
	stream: StreamState,
	ownerKey: string,
	ownerHtml: string,
	abandoned?: string[],
): void {
	// Independent siblings are the common case. Without this guard every
	// completed sibling scans every other registered sibling in the wave.
	const children = stream.boundaryChildren.get(ownerKey);
	if (children === undefined) return;
	let firstChildId: string | null = null;
	let firstRepresented = false;
	let representedIds: Set<string> | null = null;
	let removed = true;
	while (removed) {
		removed = false;
		for (const childKey of children) {
			if (childKey === ownerKey) continue;
			const child = stream.boundaries.get(childKey);
			if (child === undefined) continue;
			let nearestOwner: string | null = null;
			for (let i = child.owners.length - 1; i >= 0; i--) {
				const candidate = child.owners[i];
				if (candidate === ownerKey || stream.boundaries.has(candidate)) {
					nearestOwner = candidate;
					break;
				}
			}
			if (nearestOwner !== ownerKey) continue;
			if (representedIds === null && firstChildId !== null && firstChildId !== child.id)
				representedIds = representedStreamBoundaryIds(ownerHtml);
			if (representedIds !== null) {
				if (representedIds.has(child.id)) continue;
			} else {
				if (firstChildId === null) {
					firstChildId = child.id;
					firstRepresented = ownerHtml.includes(STREAM_BOUNDARY_ATTR + '="' + child.id + '"');
				}
				if (firstRepresented) continue;
			}
			if (abandoned !== undefined && child.state === 'pending' && !child.serverOwnedStatic)
				abandoned.push(child.id);
			recordStreamBoundaryMutation(stream, childKey);
			stream.boundaries.delete(childKey);
			removed = true;
		}
	}
}

// Root suspension can abandon the entire pre-shell pass after it has already
// registered boundaries. The first complete pass defines the shell that will
// actually ship, so registrations not reached by that pass have no template
// from which a segment (or terminal recovery instruction) could be observed.
function pruneStreamBoundariesAbsentFromShell(
	stream: StreamState,
	shellBoundaryKeys: Set<string>,
): void {
	for (const key of stream.boundaries.keys()) {
		if (!shellBoundaryKeys.has(key)) stream.boundaries.delete(key);
	}
}

// A root suspension or enclosing pending boundary can discard a pass after it
// discovered a guard. Freeze its ID/seed spans when the sentinel enters the
// accepted shell or an immutable parent segment, even if that segment must wait
// behind another boundary. Scan each retained body once, only while guards await
// capture, and record mutations so a render-phase replay can undo the capture.
function captureCatchGuards(stream: StreamState, html: string): void {
	const guards = new Map<string, string>();
	for (const [key, boundary] of stream.boundaries) {
		if (boundary.state === 'guard' && !boundary.catchGuardCaptured) guards.set(boundary.id, key);
	}
	const prefix = STREAM_BOUNDARY_ATTR + '="';
	let offset = 0;
	while (guards.size !== 0) {
		const start = html.indexOf(prefix, offset);
		if (start < 0) break;
		const idStart = start + prefix.length;
		const end = html.indexOf('"', idStart);
		if (end < 0) break;
		const id = html.slice(idStart, end);
		const key = guards.get(id);
		if (key !== undefined) {
			recordStreamBoundaryMutation(stream, key);
			stream.boundaries.get(key)!.catchGuardCaptured = true;
			guards.delete(id);
		}
		offset = end + 1;
	}
	stream.hasUncapturedCatchGuards = guards.size !== 0;
}

// A boundary is one range whose opening comment, `open`, carries its state
// (hydration-protocol.ts). A presentation-binding view labels the range with
// the arm it rendered (0 content, 1 pending) instead, and its arm keeps a range
// of its own (ssrTryBody). Module scope keeps ssrTry, which runs once per
// boundary per pass, free of a per-call closure.
function ssrTryArm(
	content: string,
	open: string,
	arm: 0 | 1 | 2,
	bindingMarker: string | undefined,
): string {
	return MARKERS
		? '<!--' +
				(bindingMarker === undefined ? open : bindingMarker + arm) +
				'-->' +
				content +
				BLOCK_CLOSE
		: content;
}

/** An arm's content: directly inside its boundary's range, or a binding view's own arm range. */
function ssrTryBody(content: string, bindingMarker: string | undefined): string {
	return bindingMarker === undefined ? String(content) : ssrBlock(content);
}

// Internal JSX Suspense and hydration wrappers recover otherwise-unhandled
// server errors in their pending arm. Authored @try passes null or a catch.
const SSR_RECOVER_ERRORS = false;

/**
 * Compiled `@try` / JSX `<Suspense>` boundary. `siteKey` is the compiler's
 * source-position hash; combined with the frame path + per-frame occurrence it
 * identifies THIS boundary instance stably across streaming passes. It renders
 * one range (hydration-protocol.ts):
 *   success, @pending  → `[$:N` seed scripts, tryHtml
 *   success, no arm    → `[` tryHtml
 *   suspend, streaming → `[$?id` the sentinel, pendingHtml
 *   suspend, buffered  → `[$!sN` pendingHtml, for a client render
 *   error, @catch      → catch content, retried on the client without shipping the error
 *   error, no @catch   → rethrow, except a JSX Suspense recovery boundary
 * A boundary without a pending arm passes suspension on, as the client's
 * tryBlock does, unless the caller owns it explicitly (a `<Hydrate>` wrapper,
 * a presentation-binding view). A registered streaming boundary keeps returning
 * its pending form while the completed content or catch arm ships via its segment.
 */
function renderSsrTryFallback(
	stream: StreamState | null,
	key: string,
	armScope: string,
	scope: SSRScope,
	pendFn: ((arg: unknown, scope: SSRScope) => string) | null,
	bindingMarker: string | undefined,
	commitNative: boolean,
): string {
	const nativeCapture = NATIVE_READ_COLLECTOR?.beginCapture() ?? -1;
	const previousNativeReads = NATIVE_SERVER_READS;
	if (nativeCapture < 0) NATIVE_SERVER_READS = null;
	let completed = false;
	const prevScope = ASYNC_SCOPE;
	ASYNC_SCOPE = armScope + 'pending';
	FALLBACK_HOIST_DEPTH++;
	if (stream !== null) stream.activeOwnerKeys.push(key);
	try {
		const fallback =
			pendFn !== null
				? vtSsrClaimArm(ssrTryBody(pendFn(undefined, scope), bindingMarker), 'exit')
				: '';
		completed = true;
		return fallback;
	} finally {
		if (stream !== null) stream.activeOwnerKeys.pop();
		FALLBACK_HOIST_DEPTH--;
		ASYNC_SCOPE = prevScope;
		// A stream placeholder is always replaced or mounted fresh by the
		// client. Its reads never seed the root or the later content segment.
		finishNativeSeedCapture(nativeCapture, previousNativeReads, completed && commitNative);
	}
}

function renderSsrTryPendingForm(
	stream: StreamState | null,
	key: string,
	armScope: string,
	scope: SSRScope,
	entry: StreamBoundary | undefined,
	pendFn: ((arg: unknown, scope: SSRScope) => string) | null,
	bindingMarker: string | undefined,
	nativeFresh: boolean,
	freshReason: string,
	serialStart: number,
	boundaryIds: boolean,
	outerIdCounter: number,
): string {
	// In post-shell waves at shell level, pass.body is discarded; skip rendering
	// placeholders for already-completed boundaries and for still-pending/errored
	// boundaries that have no nested streaming descendants in their fallback.
	if (
		stream !== null &&
		stream.discardBody &&
		stream.activeTryKeys.length === 0 &&
		entry !== undefined &&
		(entry.state === 'done' ||
			((entry.state === 'pending' || entry.state === 'errored') &&
				!stream.boundaryChildren.has(key)))
	) {
		return '';
	}
	let fallback: string;
	if (entry !== undefined && entry.state === 'done') {
		// Once content completes, the fallback is permanently unobservable, but
		// its HTML still supplies the balanced placeholder shape for this pass.
		// Snapshot every pass-local output/work queue it can touch and rewind in
		// `finally`: a nested @try may catch its own suspension and return normally,
		// so cleanup cannot live only in the outer-suspension catch path.
		const suspendedStart = SUSPENDED?.length ?? 0;
		const nativeCapture = NATIVE_READ_COLLECTOR?.beginCapture() ?? -1;
		const previousNativeReads = NATIVE_SERVER_READS;
		if (nativeCapture < 0) NATIVE_SERVER_READS = null;
		const deferredStart = DEFERRED?.length ?? 0;
		const fallbackSerialStart = SERIAL?.length ?? 0;
		const css = CSS;
		const cssSnapshot = snapshotStyles(css);
		const head = HEAD;
		const headCollections = snapshotHeadCollections(head);
		const headHtml = head?.html;
		const headCharset = head?.charset;
		const headViewport = head?.viewport;
		const headHints = headCollections?.hints ?? null;
		const headSheets = headCollections?.sheets ?? null;
		const headHintHtml = headCollections?.hintHtml ?? null;
		const headXfer = headCollections?.preloadXfer ?? null;
		const vtTrySeq = VT_SSR_TRY_SEQ;
		const vtHasCandidates = VT_SSR_HAS_CANDIDATES;
		const vtStack = snapshotVtStack();
		const previousStream = STREAM;
		STREAM = null;
		try {
			fallback = renderSsrTryFallback(null, key, armScope, scope, pendFn, bindingMarker, false);
		} catch (error) {
			// A direct suspension has no nested pending arm whose HTML can be kept.
			// The outer template remains balanced with an empty fallback range.
			// Inline resource reads can throw before a component normalizes them;
			// the finally below discards their registration along with use() work.
			error = normalizeThrownServerThenable(error);
			if (!ssrIsSuspense(error)) throw error;
			fallback = '';
		} finally {
			STREAM = previousStream;
			finishNativeSeedCapture(nativeCapture, previousNativeReads, false);
			if (SUSPENDED !== null) SUSPENDED.length = suspendedStart;
			if (DEFERRED !== null) DEFERRED.length = deferredStart;
			rewindSerial(fallbackSerialStart);
			if (css !== null && cssSnapshot !== null) {
				css.replay = null;
				css.clear();
				for (const [hash, sheet] of cssSnapshot) css.set(hash, sheet);
			}
			if (head !== null && headHints !== null) {
				head.replay = null;
				head.html = headHtml!;
				head.charset = headCharset!;
				head.viewport = headViewport!;
				head.hints.clear();
				for (const hint of headHints) head.hints.add(hint);
				if (headSheets === null) head.sheets = null;
				else {
					const sheets = (head.sheets ??= new Map());
					sheets.clear();
					for (const [href, sheetEntry] of headSheets) sheets.set(href, sheetEntry);
				}
				if (headHintHtml === null) head.hintHtml = null;
				else {
					const hintHtml = (head.hintHtml ??= new Map());
					hintHtml.clear();
					for (const [k, v] of headHintHtml) hintHtml.set(k, v);
				}
				if (headXfer === null) head.preloadXfer = null;
				else {
					const xfer = (head.preloadXfer ??= new Map());
					xfer.clear();
					for (const [k, v] of headXfer) xfer.set(k, v);
				}
			}
			VT_SSR_TRY_SEQ = vtTrySeq;
			VT_SSR_HAS_CANDIDATES = vtHasCandidates;
			// The fallback HTML still supplies the transport placeholder, so its
			// raw-HTML requirement survives even though its side effects do not.
			VT_SSR_STACK.length = 0;
			for (const snapshot of vtStack) {
				snapshot.candidate.consumed = snapshot.consumed;
				VT_SSR_STACK.push(snapshot.candidate);
			}
		}
	} else {
		fallback = renderSsrTryFallback(
			stream,
			key,
			armScope,
			scope,
			pendFn,
			bindingMarker,
			entry === undefined && !nativeFresh,
		);
	}
	if (entry !== undefined) {
		return ssrTryArm(
			'<template ' + STREAM_BOUNDARY_ATTR + '="' + entry.id + '"></template>' + fallback,
			BOUNDARY_STREAMED + entry.id,
			1,
			bindingMarker,
		);
	}
	if (pendFn === null) fallback = '';
	if (!MARKERS || !nativeFresh) return ssrTryArm(fallback, HYDRATION_START, 1, bindingMarker);
	// This body cannot be replayed from ready values alone. Remove its
	// positional seeds too; the fresh client body must not shift a sibling's
	// use() cursor. Its original useId range remains reserved by the marker.
	rewindSerial(serialStart);
	const idCount = Math.max(0, ID_COUNTER - (boundaryIds ? 0 : outerIdCounter));
	return bindingMarker === undefined
		? ssrTryArm(fallback, BOUNDARY_CLIENT + freshReason + idCount, 1, bindingMarker)
		: ssrTryArm(
				'<!--' + NATIVE_SIGNAL_FRESH_COMMENT + idCount + '-->' + fallback,
				HYDRATION_START,
				1,
				bindingMarker,
			);
}

export function ssrTry(
	scope: SSRScope,
	siteKey: string,
	tryFn: (arg: unknown, scope: SSRScope) => string,
	pendFn: ((arg: unknown, scope: SSRScope) => string) | null,
	catchOrRecover:
		| ((error: unknown, scope: SSRScope, reset: () => void) => string)
		| null
		| typeof SSR_RECOVER_ERRORS = null,
	namespace: 'html' | 'svg' | 'mathml' = FRAME?.namespace ?? 'html',
	propagateSuspense = pendFn === null,
	bindingMarker?: string,
): string {
	const catchFn = catchOrRecover || null;
	if (inDiscardedPass()) return '';
	VT_SSR_TRY_SEQ++;
	// Consume the nearest un-consumed outer ViewTransition candidate: its
	// name/share/update propagate onto this boundary's streamed content chunk
	// so the old/new captures pair across the swap (Fizz vt-* parity).
	let vtOuter: VtSsrCandidate | null = null;
	if (VT_SSR_STACK.length > 0) {
		const top = VT_SSR_STACK[VT_SSR_STACK.length - 1];
		if (!top.consumed && !top.elementScope) {
			top.consumed = true;
			vtOuter = top;
		}
	}
	const stream = STREAM;
	// Boundary identity is needed in buffered renders too: descendants rendered
	// at the same component position in content/pending arms are separate client
	// block scopes and must not share server use()/puMemo caches across passes.
	const frame = FRAME;
	const base = '@try:' + siteKey;
	let occurrence = 0;
	if (frame !== null) {
		occurrence = nextFrameOccurrence(frame, base);
	}
	const key = asyncFramePath(frame) + '|' + base + '#' + occurrence;
	const outerAsyncScope = ASYNC_SCOPE;
	const armScope = outerAsyncScope + '|@arm:' + siteKey + '#' + occurrence.toString(36) + ':';
	let entry: StreamBoundary | undefined;
	const serialStart = SERIAL?.length ?? 0;
	let ancestorKeys: string[] = EMPTY_SNAPSHOT_LIST;
	let ownerKeys: string[] = EMPTY_SNAPSHOT_LIST;
	let entryRecorded = false;
	if (stream !== null) {
		stream.activePassBoundaryKeys?.add(key);
		entry = stream.boundaries.get(key);
		if (
			stream.discardBody &&
			stream.activeTryKeys.length === 0 &&
			entry !== undefined &&
			entry.state === 'done' &&
			entry.catchGuardIdCount === undefined &&
			!stream.boundaryChildren.has(key)
		) {
			return '';
		}
		ancestorKeys = snapshotList(stream.activeTryKeys);
		ownerKeys = snapshotList(stream.activeOwnerKeys);
		if (entry !== undefined) {
			if (ownerKeys.length !== 0) recordStreamBoundaryOwners(stream, key, ownerKeys);
			const pendingMetadataChanged =
				entry.state === 'pending' &&
				(entry.ancestors !== ancestorKeys || entry.owners !== ownerKeys);
			if (entry.namespace !== namespace || pendingMetadataChanged) {
				recordStreamBoundaryMutation(stream, key);
				entryRecorded = true;
				entry.namespace = namespace;
				if (pendingMetadataChanged) {
					entry.ancestors = ancestorKeys;
					entry.owners = ownerKeys;
				}
			}
		}
	}
	// A boundary that actually suspends owns a useId namespace derived from its
	// opaque stream id. That keeps sibling/content IDs independent of resolution
	// order and prevents a pending branch from shifting already-flushed shell IDs.
	// Non-suspending boundaries retain the ordinary root-local sequential format.
	const outerIdPrefix = ID_PREFIX;
	const outerIdCounter = ID_COUNTER;
	let boundaryIds = false;
	if (entry !== undefined && entry.catchGuardIdCount === undefined) {
		ID_PREFIX = outerIdPrefix + 'b' + entry.id + '-';
		ID_COUNTER = 0;
		boundaryIds = true;
	}
	let nativeFresh = false;
	// Why the client renders an arm the server could not finish: it read values
	// that cannot be sent, which the client does not report, or it suspended or
	// threw, which the client reports once.
	let freshReason = BOUNDARY_CLIENT_NATIVE;
	const nativeFailureStart = NATIVE_SERVER_FAILURES;
	try {
		try {
			// A ViewTransition at the top of the CONTENT arm enters when the content
			// streams in — claim its vt-enter candidate.
			const nativeCapture = NATIVE_READ_COLLECTOR?.beginCapture() ?? -1;
			const previousNativeReads = NATIVE_SERVER_READS;
			if (nativeCapture < 0) NATIVE_SERVER_READS = null;
			let nativeReads: NativeSeedReads | null = null;
			let inner: string;
			ASYNC_SCOPE = armScope + 'content';
			if (stream !== null) {
				stream.activeTryKeys.push(key);
				stream.activeOwnerKeys.push(key);
			}
			try {
				const rawInner =
					catchFn === null ? tryFn(undefined, scope) : renderWithSsrCatchScope(scope, tryFn);
				inner = vtSsrClaimArm(ssrTryBody(rawInner, bindingMarker), 'enter');
			} finally {
				if (stream !== null) {
					stream.activeOwnerKeys.pop();
					stream.activeTryKeys.pop();
				}
				ASYNC_SCOPE = outerAsyncScope;
				nativeReads = finishNativeSeedCapture(nativeCapture, previousNativeReads, false);
			}
			if (
				stream !== null &&
				catchFn !== null &&
				(entry?.catchGuardIdCount !== undefined ||
					(entry === undefined && stream.boundaryChildren.has(key)))
			) {
				// A child may fail after this content has reached the shell. Keep an
				// address for the enclosing catch without delaying the child's reveal.
				if (entry === undefined) {
					const order = stream.nextId++;
					entry = {
						id: stream.token + '-' + order.toString(36),
						order,
						state: 'guard',
						catchGuardIdCount: 0,
						catchGuardSeedCount: 0,
						catchGuardCaptured: false,
						serverOwnedStatic: PERMANENT_STATIC_HYDRATE_DEPTH !== 0,
						html: '',
						rawHtml: false,
						vtCandidates: false,
						seeds: [],
						pendingIdOffset: 0,
						namespace,
						ancestors: ancestorKeys,
						owners: ownerKeys,
					};
					recordStreamBoundaryMutation(stream, key);
					entryRecorded = true;
					stream.boundaries.set(key, entry);
					stream.hasUncapturedCatchGuards = true;
					if (ownerKeys.length !== 0) recordStreamBoundaryOwners(stream, key, ownerKeys);
				}
				if (!entry.catchGuardCaptured) {
					if (!entryRecorded) {
						recordStreamBoundaryMutation(stream, key);
						entryRecorded = true;
					}
					entry.catchGuardIdCount = Math.max(0, ID_COUNTER - outerIdCounter);
					entry.catchGuardSeedCount = (SERIAL?.length ?? serialStart) - serialStart;
				}
				appendNativeSeedReads(nativeReads);
				return ssrTryArm(
					'<template ' + STREAM_BOUNDARY_ATTR + '="' + entry.id + '"></template>' + inner,
					BOUNDARY_CATCH_GUARD + entry.id,
					0,
					bindingMarker,
				);
			}
			if (entry !== undefined) {
				// Registered (was pending in an earlier pass): capture the content +
				// this boundary's seed slice for its segment; the surrounding pass
				// keeps seeing the pending form so the shell shape stays stable.
				if (entry.state === 'pending') {
					if (!entryRecorded) {
						recordStreamBoundaryMutation(stream!, key);
						entryRecorded = true;
					}
					if (!entry.serverOwnedStatic)
						entry.signals = NATIVE_READ_COLLECTOR?.serialize(
							nativeReads,
							RESOLVED?.initialDocumentSignals,
						);
					entry.state = 'done';
					entry.rawHtml = VT_SSR_HAS_RAW_HTML;
					entry.vtCandidates = VT_SSR_HAS_CANDIDATES || vtOuter !== null;
					entry.html =
						vtOuter !== null
							? vtSsrAnnotate(inner, [
									['vt-name', vtOuter.name],
									['vt-update', vtOuter.update],
									['vt-share', vtOuter.update],
								])
							: inner;
					const seeds = isolateSerial(serialStart);
					if (!entry.serverOwnedStatic) entry.seeds = seeds;
					pruneUnrepresentedStreamDescendants(stream!, key, entry.html);
					if (stream!.hasUncapturedCatchGuards) captureCatchGuards(stream!, entry.html);
				} else {
					// Later passes re-render from cache; the segment already has these.
					isolateSerial(serialStart);
				}
				ID_COUNTER = entry.pendingIdOffset;
				return renderSsrTryPendingForm(
					stream,
					key,
					armScope,
					scope,
					entry,
					pendFn,
					bindingMarker,
					nativeFresh,
					freshReason,
					serialStart,
					boundaryIds,
					outerIdCounter,
				);
			}
			// Accepted boundary reads still belong to this result's HTML and its
			// revision checks. The sidecar also keeps them available to a boundary
			// that hydrates after the root's adoption frame has been released.
			appendNativeSeedReads(nativeReads);
			if (MARKERS && pendFn !== null) {
				// Reserve sequential IDs and isolate positional use() seeds from siblings.
				// A client-owned promise can suspend even though the server resolved it.
				const idCount = ID_COUNTER - outerIdCounter;
				const seeds = isolateSerial(serialStart);
				// A parent can suspend before discovering this boundary. Preserve
				// its dependencies separately from the parent's positional reads.
				if (SERIAL && RESOLVED?.storeIds) {
					for (const seed of seeds) {
						const site = (seed as HydrationSiteEvent | null)?.[HYDRATION_SITE_EVENT];
						if (typeof site === 'number') SERIAL.push({ [HYDRATION_SITE_EVENT]: -Math.abs(site) });
					}
				}
				const native = NATIVE_READ_COLLECTOR?.serialize(
					nativeReads,
					RESOLVED?.initialDocumentSignals,
				);
				const sidecars =
					(seeds.length === 0
						? ''
						: serializeSuspenseSeeds(seeds, NONCE_ATTR, SUSPENSE_RESOLVED_SEED_ATTR)) +
					(native === undefined
						? ''
						: serializeNativeSignalSeeds(native, NONCE_ATTR, SUSPENSE_RESOLVED_NATIVE_ATTR));
				return bindingMarker === undefined
					? ssrTryArm(sidecars + inner, BOUNDARY_CONTENT + idCount, 0, bindingMarker)
					: ssrTryArm(
							'<!--' + SUSPENSE_RESOLVED_COMMENT + idCount + '-->' + sidecars + inner,
							HYDRATION_START,
							0,
							bindingMarker,
						);
			}
			return ssrTryArm(inner, HYDRATION_START, 0, bindingMarker);
		} catch (e) {
			nativeFresh = NATIVE_SERVER_FAILURES !== nativeFailureStart;
			e = normalizeThrownServerThenable(e);
			if (ssrIsSuspense(e)) {
				if (propagateSuspense) throw e;
				if (stream !== null) {
					// Drop seeds pushed by the partially-rendered body — they belong to
					// the boundary's own slice once it completes.
					rewindSerial(serialStart);
					if (entry === undefined) {
						const pendingIdOffset = Math.max(0, ID_COUNTER - outerIdCounter);
						ID_PREFIX = outerIdPrefix;
						ID_COUNTER = outerIdCounter;
						boundaryIds = false;
						const order = stream.nextId++;
						entry = {
							id: stream.token + '-' + order.toString(36),
							order,
							state: 'pending',
							serverOwnedStatic: PERMANENT_STATIC_HYDRATE_DEPTH !== 0,
							html: '',
							rawHtml: false,
							vtCandidates: false,
							seeds: [],
							pendingIdOffset,
							namespace,
							ancestors: ancestorKeys,
							owners: ownerKeys,
						};
						recordStreamBoundaryMutation(stream, key);
						entryRecorded = true;
						stream.boundaries.set(key, entry);
						if (ownerKeys.length !== 0) recordStreamBoundaryOwners(stream, key, ownerKeys);
						ID_PREFIX = outerIdPrefix + 'b' + entry.id + '-';
						ID_COUNTER = pendingIdOffset;
						boundaryIds = true;
					} else {
						ID_COUNTER = entry.pendingIdOffset;
					}
				} else if (PERMANENT_STATIC_HYDRATE_DEPTH === 0 && bindingMarker === undefined) {
					// A buffered render cannot finish this boundary in this pass. If the
					// pass ships (renderToString cannot wait; prerender retries instead),
					// its @pending arm goes out marked for a client render, as React
					// marks a boundary it could not finish (`<!--$!-->`). A
					// presentation-binding view adopts its pending arm instead.
					nativeFresh = true;
					freshReason = BOUNDARY_CLIENT_SUSPENDED;
				}
				return renderSsrTryPendingForm(
					stream,
					key,
					armScope,
					scope,
					entry,
					pendFn,
					bindingMarker,
					nativeFresh,
					freshReason,
					serialStart,
					boundaryIds,
					outerIdCounter,
				);
			}
			if (catchFn !== null) {
				// The failed body's positional values cannot seed a sibling, and the
				// client retries this boundary with its own data and error. Never send
				// the server error or catch-arm values as hydration seeds.
				rewindSerial(serialStart);
				if (entry?.catchGuardIdCount !== undefined) {
					if (entry.catchGuardCaptured) {
						ID_PREFIX = outerIdPrefix + 'b' + entry.id + '-';
						ID_COUNTER = 0;
						boundaryIds = true;
					} else {
						// No retained output contains this guard: render the catch inline
						// instead of sending a replacement for an absent sentinel.
						pruneUnrepresentedStreamDescendants(stream!, key, '');
						if (!entryRecorded) {
							recordStreamBoundaryMutation(stream!, key);
							entryRecorded = true;
						}
						stream!.boundaries.delete(key);
						entry = undefined;
					}
				}
				const nativeCapture = NATIVE_READ_COLLECTOR?.beginCapture() ?? -1;
				const previousNativeReads = NATIVE_SERVER_READS;
				if (nativeCapture < 0) NATIVE_SERVER_READS = null;
				let caught: string;
				ASYNC_SCOPE = armScope + 'catch';
				if (stream !== null) {
					stream.activeTryKeys.push(key);
					stream.activeOwnerKeys.push(key);
				}
				try {
					caught = ssrTryBody(
						renderCatchEntry(() => catchFn(e, scope, NOOP)),
						bindingMarker,
					);
				} finally {
					if (stream !== null) {
						stream.activeOwnerKeys.pop();
						stream.activeTryKeys.pop();
					}
					ASYNC_SCOPE = outerAsyncScope;
					finishNativeSeedCapture(nativeCapture, previousNativeReads, false);
					rewindSerial(serialStart);
				}
				if (entry !== undefined) {
					if (entry.state === 'pending' || entry.state === 'guard') {
						if (!entryRecorded) {
							recordStreamBoundaryMutation(stream!, key);
							entryRecorded = true;
						}
						entry.state = 'done';
						entry.rawHtml = VT_SSR_HAS_RAW_HTML;
						entry.vtCandidates = VT_SSR_HAS_CANDIDATES;
						entry.html =
							(entry.serverOwnedStatic
								? ''
								: '<!--' +
									STREAM_CATCH_COMMENT +
									(entry.catchGuardIdCount === undefined
										? ''
										: ':' + entry.catchGuardIdCount + ':' + entry.catchGuardSeedCount) +
									'-->') + caught;
						const abandoned = entry.catchGuardIdCount === undefined ? undefined : [];
						pruneUnrepresentedStreamDescendants(stream!, key, entry.html, abandoned);
						if (abandoned?.length) entry.abandoned = abandoned;
						if (stream!.hasUncapturedCatchGuards) captureCatchGuards(stream!, entry.html);
					}
					if (entry.catchGuardIdCount !== undefined) {
						ID_PREFIX = outerIdPrefix;
						ID_COUNTER = outerIdCounter + entry.catchGuardIdCount;
						boundaryIds = false;
						return ssrTryArm('', BOUNDARY_CATCH_GUARD + entry.id, 0, bindingMarker);
					}
					ID_COUNTER = entry.pendingIdOffset;
					return renderSsrTryPendingForm(
						stream,
						key,
						armScope,
						scope,
						entry,
						pendFn,
						bindingMarker,
						nativeFresh,
						freshReason,
						serialStart,
						boundaryIds,
						outerIdCounter,
					);
				}
				const idCount = Math.max(0, ID_COUNTER - outerIdCounter);
				return bindingMarker === undefined
					? ssrTryArm(caught, BOUNDARY_CLIENT + BOUNDARY_CLIENT_CAUGHT + idCount, 2, bindingMarker)
					: ssrTryArm(
							'<!--' + STREAM_CATCH_COMMENT + ':' + idCount + '-->' + caught,
							HYDRATION_START,
							2,
							bindingMarker,
						);
			}
			// Only a Suspense boundary, or one that owns its suspension and already
			// registered it, recovers.
			if (
				catchOrRecover !== SSR_RECOVER_ERRORS ||
				hasEnclosingSsrCatch(scope) ||
				(pendFn === null && entry === undefined)
			)
				throw e;
			if (stream !== null) {
				// Fizz keeps a Suspense shell valid when its primary content throws:
				// publish the fallback, report the error, and mark this boundary for a
				// client render. A buffered boundary uses a fresh-arm marker below.
				rewindSerial(serialStart);
				if (entry === undefined && PERMANENT_STATIC_HYDRATE_DEPTH !== 0) throw e;
				if (entry === undefined) {
					const pendingIdOffset = Math.max(0, ID_COUNTER - outerIdCounter);
					ID_PREFIX = outerIdPrefix;
					ID_COUNTER = outerIdCounter;
					boundaryIds = false;
					const order = stream.nextId++;
					entry = {
						id: stream.token + '-' + order.toString(36),
						order,
						state: 'errored',
						serverOwnedStatic: false,
						error: e,
						html: '',
						rawHtml: false,
						vtCandidates: false,
						seeds: [],
						pendingIdOffset,
						namespace,
						ancestors: ancestorKeys,
						owners: ownerKeys,
					};
					recordStreamBoundaryMutation(stream, key);
					entryRecorded = true;
					stream.boundaries.set(key, entry);
					stream.hasErroredBoundaries = true;
					if (ownerKeys.length !== 0) recordStreamBoundaryOwners(stream, key, ownerKeys);
					ID_PREFIX = outerIdPrefix + 'b' + entry.id + '-';
					ID_COUNTER = pendingIdOffset;
					boundaryIds = true;
				} else if (entry.state === 'pending') {
					if (!entryRecorded) {
						recordStreamBoundaryMutation(stream, key);
						entryRecorded = true;
					}
					entry.state = 'errored';
					entry.error = e;
					stream.hasErroredBoundaries = true;
					ID_COUNTER = entry.pendingIdOffset;
				} else if (entry.state === 'errored') {
					ID_COUNTER = entry.pendingIdOffset;
				} else {
					throw e;
				}
				const fallback = renderSsrTryPendingForm(
					stream,
					key,
					armScope,
					scope,
					entry,
					pendFn,
					bindingMarker,
					nativeFresh,
					freshReason,
					serialStart,
					boundaryIds,
					outerIdCounter,
				);
				pruneUnrepresentedStreamDescendants(stream, key, fallback);
				return fallback;
			}
			if (PERMANENT_STATIC_HYDRATE_DEPTH === 0) {
				// A buffered Suspense boundary can retry on hydration just like a
				// streamed boundary. Discard failed-content seeds and mark only this
				// arm for a fresh client render; surrounding server hosts still adopt.
				// A presentation-binding view rebuilds the arm without a report.
				rewindSerial(serialStart);
				const reports = RESOLVED?.bufferedErrors ?? (RESOLVED!.bufferedErrors = new Map());
				if (!reports.has(key)) reports.set(key, { error: e, reported: false });
				nativeFresh = true;
				if (bindingMarker === undefined) freshReason = BOUNDARY_CLIENT_ERROR;
				return renderSsrTryPendingForm(
					stream,
					key,
					armScope,
					scope,
					entry,
					pendFn,
					bindingMarker,
					nativeFresh,
					freshReason,
					serialStart,
					boundaryIds,
					outerIdCounter,
				);
			}
			throw e;
		}
	} finally {
		ASYNC_SCOPE = outerAsyncScope;
		if (boundaryIds) {
			ID_PREFIX = outerIdPrefix;
			ID_COUNTER = outerIdCounter;
		}
	}
}

// The inline client swap runtime, emitted ONCE (before the first segment).
// $OCTRC(id, namespaceCarrier): stash the segment's seed JSON on window.$OCTS, remove the
// fallback (template's siblings up to the balanced block close), move the
// segment's children into place, and remove the template, whose boundary's
// `[$?id` open now scopes the seeds (a binding view's range gets an
// `<!--oct-seed:id-->` scoping comment instead). `id` is the full render-scoped opaque
// key, so both document queries and the seed stash remain disjoint when output
// from multiple streams is composed into one page. $OCTRX(id) marks the
// boundary errored (hydration client-renders that boundary, as React does).
// Either calls the retry a hydrated client left on the boundary's open
// (STREAM_RETRY_PROP), as React's `$RC` calls `_reactRetry`. Error
// instructions that arrive before a queued parent reveal are retained until
// insertion exposes their sentinel; transport order alone does not imply DOM
// availability when an optional animation driver delays the parent swap. A
// truthy second argument removes only a server-owned permanent-static sentinel,
// retaining its already-flushed fallback because no client graph can recover it.
let STREAM_RUNTIME_JS: string | undefined;
// A claimed catch guard cannot replace client-owned DOM. Its abandoned pending
// descendants still need their normal retry notification; their opaque IDs use
// only the stream token's alphanumeric, underscore, and hyphen alphabet.
const STREAM_ABANDON_ATTR = 'data-oct-abandon';
function streamRuntimeJs(): string {
	return (STREAM_RUNTIME_JS ??=
		'(function(){if(window.$OCTRC)return;var d=document;var S=window.$OCTS=window.$OCTS||{},E;' +
		// The range grammar (hydration-protocol.ts): `]` closes, and isRangeOpen
		// as RANGE_OPEN_SOURCE opens, including the @for, binding and boundary
		// kinds a fallback can render directly.
		'var M=function(v,c){return c==="]"?v===c:/' +
		RANGE_OPEN_SOURCE +
		'/.test(v)};' +
		// Share parser/range rules with the optional driver; the base swap owns
		// transport even when animation prepares its carrier before insertion.
		// The JSON carrier's markup is renderer output, so under Trusted Types it
		// parses through this script's own `octane-stream` policy (the client
		// runtime owns `octane`), created on first use (trusted-types.ts).
		'var H,P=function(s){var q=s.firstElementChild;if(q&&q.localName==="script"&&q.hasAttribute("' +
		STREAM_SCRIPT_ATTR +
		'")){var z=d.createElement("template");try{if(H===void 0)try{var T=window.trustedTypes;H=T?T.createPolicy("octane-stream",{createHTML:function(h){return h}}):null}catch(e){H=null}var x=JSON.parse(q.textContent);z.innerHTML=H?H.createHTML(x):x;return z.content;}catch(e){return null;}}return s;};' +
		'var C=function(c,nc){if(!nc)return c;var n=c.firstElementChild;while(n&&n.localName==="script")n=n.nextElementSibling;return n;};' +
		'window.$OCTRC=function(id,nc){' +
		"var t=d.querySelector('template[" +
		STREAM_BOUNDARY_ATTR +
		"=\"'+id+'\"]');" +
		"var s=d.querySelector('[" +
		STREAM_SEGMENT_ATTR +
		"=\"'+id+'\"]');" +
		'if(!s)return;if(!t){var a=s.getAttribute("' +
		STREAM_ABANDON_ATTR +
		'");s.remove();if(a){a=a.split(",");for(var i=0;i<a.length;i++)X(a[i],0,1);}return;}' +
		'var c=P(s);if(!c)return;' +
		'for(var k=s.firstElementChild;k;){var kn=k.nextElementSibling;if(k.localName==="script"){if(k.hasAttribute("' +
		STREAM_SEED_ATTR +
		'")){S[id]=k.textContent;k.parentNode.removeChild(k);}else if(k.hasAttribute("' +
		NATIVE_SIGNAL_SEED_ATTR +
		'")){S[id+"$signals"]=k.textContent;k.parentNode.removeChild(k);}}k=kn;}' +
		'c=C(c,nc);if(!c)return;' +
		'var n=t.nextSibling,depth=1;' +
		'while(n){var x=n.nextSibling,v=n.nodeType===8?n.data:null;' +
		'if(M(v,"["))depth++;else if(M(v,"]")){depth--;if(depth===0)break;}' +
		'n.parentNode.removeChild(n);n=x;}' +
		'var p=t.parentNode;' +
		'while(c.firstChild)p.insertBefore(c.firstChild,n);' +
		// A boundary's own open names it (`[$?id`). A binding view's range
		// records its arm instead, so it scopes its seeds by a comment.
		'var o=t.previousSibling;if(o.data.charAt(1)==="' +
		BOUNDARY_STREAMED.charAt(1) +
		'")p.removeChild(t);else p.replaceChild(d.createComment("' +
		STREAM_SEED_COMMENT +
		'"+id),t);' +
		's.parentNode.removeChild(s);if(o.' +
		STREAM_RETRY_PROP +
		')o.' +
		STREAM_RETRY_PROP +
		'();if(E){var errors=E;E=undefined;for(var i=0;i<errors.length;i++)X(errors[i][0],errors[i][1]);}};' +
		'window.$OCTRC.marker=M;window.$OCTRC.parse=P;window.$OCTRC.content=C;' +
		'var X=window.$OCTRX=function(id,so,visibleOnly){' +
		"var t=d.querySelector('template[" +
		STREAM_BOUNDARY_ATTR +
		"=\"'+id+'\"]');" +
		'if(t){if(so)t.remove();else{t.setAttribute("data-oct-err",visibleOnly?"c":"");var o=t.previousSibling;if(o.' +
		STREAM_RETRY_PROP +
		')o.' +
		STREAM_RETRY_PROP +
		'()}}else if(!visibleOnly)(E||(E=[])).push([id,so]);};' +
		// $OCTRH(id): hoist a wave carrier's Float sheet tags into document.head.
		// With a live client runtime (window.$OCTFR, installed once client Float
		// resource state exists) each tag is handed over so ONE authority keeps
		// deduping and ordering; otherwise insert directly under the client's
		// precedence policy — append to the tag's group, open a new group after
		// the last existing one, else append to head.
		'window.$OCTRH=function(id){' +
		"var c=d.querySelector('[" +
		STREAM_RESOURCE_ATTR +
		"=\"'+id+'\"]');" +
		'if(!c)return;var n;' +
		'while((n=c.firstElementChild)){c.removeChild(n);' +
		'if(window.$OCTFR){window.$OCTFR(n);continue;}' +
		'var p=n.getAttribute("data-precedence"),' +
		'g=d.head.querySelectorAll("link[data-precedence],style[data-precedence]"),' +
		't=g.length?g[g.length-1]:null,x=null;' +
		'for(var i=0;i<g.length;i++)if(g[i].getAttribute("data-precedence")===p)x=g[i];' +
		'if(x)x.after(n);else if(t)t.after(n);else d.head.appendChild(n);}' +
		'c.remove();};' +
		'})();');
}

/**
 * Optional streaming animation driver. The ordinary swap remains the transport
 * authority: animation only schedules that same swap after the old snapshot.
 * Native handles are shared with hydration per document or persistent element
 * owner. Siblings can overlap, while a containing capture waits for its active
 * children. A new child waits only for its ancestor's old snapshot to complete.
 * A batch enters every element callback before starting a document capture;
 * otherwise the document's rendering freeze can prevent those callbacks from
 * entering. All participating callbacks then publish the same swap plan once.
 */
let STREAM_VIEW_TRANSITION_RUNTIME_JS: string | undefined;
function streamViewTransitionRuntimeJs(): string {
	return (STREAM_VIEW_TRANSITION_RUNTIME_JS ??= `(function(){
var w=window,d=document;
if(w.$OCTVT)return;
w.$OCTVT=true;
var reveal=w.$OCTRC,queue=[],scheduled=false,callbackOnly=new WeakSet(),ready=new WeakSet(),waitReady=new WeakSet(),waitFinish=new WeakSet();
w.$OCTRC=function(id,nc){
 if(typeof d.startViewTransition!=="function"&&typeof Element.prototype.startViewTransition!=="function"){reveal(id,nc);return;}
 queue.push([id,nc]);later();
};
function later(){if(queue.length&&!scheduled){scheduled=true;queueMicrotask(function(){scheduled=false;drain();});}}
function watch(handle,untilReady){
 var watched=untilReady?waitReady:waitFinish;
 if(watched.has(handle))return;
 watched.add(handle);
 if(untilReady)handle.ready.then(function(){ready.add(handle);later();},function(){watch(handle,false);});
 else handle.finished.then(later,later);
}
function ownerOf(t){
 var scope=t.closest("[vt-scope]");
 return scope?(scope.getAttribute("vt-scope")==="element"?scope:null):d;
}
function blocked(owner){
 var handle=d.__octaneViewTransition,blocked=false;
 if(handle&&!(owner&&owner!==d&&ready.has(handle))){watch(handle,!!owner&&owner!==d);blocked=true;}
 var scopes=d.__octaneViewTransitionScopes;
 if(scopes)scopes.forEach(function(active,element){
  if(!owner||owner===d||owner===element||owner.contains(element)){watch(active,false);blocked=true;}
  else if(element.contains(owner)&&!ready.has(active)){watch(active,true);blocked=true;}
 });
 return blocked;
}
function drain(){
 if(!queue.length)return;
 var selected=[],pending=[],groups=[],owners=new Map();
 for(var i=0;i<queue.length;i++){
  var item=queue[i],t=d.querySelector('template[${STREAM_BOUNDARY_ATTR}="'+item[0]+'"]'),owner=t?ownerOf(t):null;
  if(blocked(owner)){pending.push(item);continue;}
  selected.push(item);
  var group=owners.get(owner);
  if(!group){group={owner:owner,items:[],restore:[],changed:new Set(),prepared:[],arrived:false};owners.set(owner,group);groups.push(group);}
  group.items.push(item);
 }
 queue=pending;
 if(!selected.length)return;
 var committed=false,animated=false,images=[],resourceWait;
 function commit(){
  if(committed)return resourceWait;
  committed=true;for(var i=0;i<selected.length;i++)reveal(selected[i][0],selected[i][1]);
  if(!animated)return;
  var blockers=[],cleanups=[];
  d.documentElement.clientHeight;
  if(d.fonts&&d.fonts.status!=="loaded")blockers.push(d.fonts.ready);
  for(var i=0;i<images.length;i++){
   var img=images[i],bounds=img.getBoundingClientRect();
   if(!img.complete&&bounds.bottom>0&&bounds.right>0&&bounds.top<w.innerHeight&&bounds.left<w.innerWidth){
    blockers.push(new Promise(function(resolve){
     var image=img;image.addEventListener("load",resolve);image.addEventListener("error",resolve);
     cleanups.push(function(){image.removeEventListener("load",resolve);image.removeEventListener("error",resolve);});
    }));
   }
  }
  images.length=0;
  if(blockers.length)resourceWait=new Promise(function(resolve){
   var timer=setTimeout(done,500),settled=false;
   function done(){if(settled)return;settled=true;clearTimeout(timer);for(var i=0;i<cleanups.length;i++)cleanups[i]();cleanups.length=0;resolve();}
   Promise.all(blockers).then(done,done);
  });
  return resourceWait;
 }
 function reset(group){
  var restore=group.restore;
  for(var i=restore.length-1;i>=0;i--){
   var entry=restore[i],el=entry[0],style=el.style;
   if(style.getPropertyValue("view-transition-name")===entry[5]&&style.getPropertyPriority("view-transition-name")===entry[8]){
    if(entry[1])style.setProperty("view-transition-name",entry[1],entry[2]);
    else style.removeProperty("view-transition-name");
   }
   if(style.getPropertyValue("view-transition-class")===entry[6]&&style.getPropertyPriority("view-transition-class")===entry[9]){
    if(entry[3])style.setProperty("view-transition-class",entry[3],entry[4]);
    else style.removeProperty("view-transition-class");
   }
   if(!style.length&&!entry[7])el.removeAttribute("style");
  }
  restore.length=0;group.changed.clear();
 }
 function prepare(group){
  var owner=group.owner,restore=group.restore,changed=group.changed,appearing=new Map();
  if(!owner||typeof owner.startViewTransition!=="function")return;
  function owns(el,content){
   for(var node=el;node&&node.nodeType===1;node=node.parentElement){
    if(node===owner)return true;
    if(node.getAttribute("vt-scope")==="element")return false;
    if(node===content)return true;
   }
   return owner===d;
  }
  function apply(el,attr,content){
   var cls=el.getAttribute(attr);
   if(!cls||cls==="none"||changed.has(el)||!owns(el,content))return;
   var style=el.style;
   if(!style)return;
   var explicit=el.getAttribute("vt-name"),name=explicit||("_OT_"+restore.length+"_");
   var entry=[el,style.getPropertyValue("view-transition-name"),style.getPropertyPriority("view-transition-name"),style.getPropertyValue("view-transition-class"),style.getPropertyPriority("view-transition-class"),"","",el.hasAttribute("style")];
   if(el!==owner||explicit)style.setProperty("view-transition-name",w.CSS.escape(name));
   if(cls!=="auto")style.setProperty("view-transition-class",cls);
   entry[5]=style.getPropertyValue("view-transition-name");entry[6]=style.getPropertyValue("view-transition-class");
   entry[8]=style.getPropertyPriority("view-transition-name");entry[9]=style.getPropertyPriority("view-transition-class");
   restore.push(entry);changed.add(el);
  }
  function descendants(el,attr,content){
   var nodes=el.querySelectorAll("["+attr+"]");
   for(var i=0;i<nodes.length;i++)apply(nodes[i],attr,content);
  }
  for(var k=0;k<group.items.length;k++){
   var id=group.items[k][0],nc=group.items[k][1];
   var t=d.querySelector('template[${STREAM_BOUNDARY_ATTR}="'+id+'"]');
   var s=d.querySelector('[${STREAM_SEGMENT_ATTR}="'+id+'"]');
   if(!t||!s)continue;
   var parent=t.parentNode,rect=parent.getBoundingClientRect();
   if(!rect.width&&!rect.height&&!rect.left&&!rect.top)continue;
   var parsed=reveal.parse(s);
   if(!parsed)continue;
   if(parsed!==s)s.firstElementChild.replaceWith(parsed);
   var content=reveal.content(s,nc);
   if(!content)continue;
   group.prepared.push([t,content,parent]);
   var matches=content.querySelectorAll("[vt-share]");
   for(var i=0;i<matches.length;i++)if(matches[i].getAttribute("vt-share")!=="none"&&owns(matches[i],content))appearing.set(matches[i].getAttribute("vt-name"),matches[i]);
   var pendingImages=content.querySelectorAll('img[src]:not([loading="lazy"])');
   for(var i=0;i<pendingImages.length;i++)if(owns(pendingImages[i],content))images.push(pendingImages[i]);
  }
  function pair(el){
   if(!owns(el))return false;
   var other=appearing.get(el.getAttribute("vt-name"));
   if(other&&el.getAttribute("vt-share")&&el.getAttribute("vt-share")!=="none"){
    apply(el,"vt-share");apply(other,"vt-share",other.closest('[${STREAM_SEGMENT_ATTR}]'));appearing.delete(el.getAttribute("vt-name"));return true;
   }
   return false;
  }
  for(var k=0;k<group.prepared.length;k++){
   var t=group.prepared[k][0],content=group.prepared[k][1],parent=group.prepared[k][2];
   var node=t.nextSibling,depth=1;
   while(node){
    if(node.nodeType===8){
     var v=node.data;
     if(reveal.marker(v,"["))depth++;else if(reveal.marker(v,"]")&&!--depth)break;
    }else if(node.nodeType===1){
     if(!pair(node))apply(node,"vt-exit");
     matches=node.querySelectorAll("[vt-share]");for(var j=0;j<matches.length;j++)pair(matches[j]);
     descendants(node,"vt-parent-exit");
    }
    node=node.nextSibling;
   }
   for(var el=content.firstElementChild;el;el=el.nextElementSibling){apply(el,"vt-enter",content);descendants(el,"vt-parent-enter",content);}
   do{
    for(var sibling=parent.firstElementChild;sibling;sibling=sibling.nextElementSibling)apply(sibling,"vt-update");
    if(parent===owner)break;
    parent=parent.parentNode;
   }while(parent&&parent.nodeType===1&&parent.getAttribute("vt-update")!=="none");
  }
  if(owner!==d&&group.prepared.length)apply(owner,"vt-update");
 }
 var captures=[],documentGroup=null,elementsToEnter=0,remaining=0,resolveGate,rejectGate;
 var gate=new Promise(function(resolve,reject){resolveGate=resolve;rejectGate=reject;});
 gate.catch(function(){});
 for(var i=0;i<groups.length;i++){
  try{prepare(groups[i]);}catch(error){reset(groups[i]);}
  if(groups[i].restore.length){captures.push(groups[i]);if(groups[i].owner===d)documentGroup=groups[i];else elementsToEnter++;}
 }
 remaining=captures.length;animated=remaining>0;
 if(!remaining){images.length=0;commit();later();return;}
 function arrive(group){
  if(group.arrived)return gate;
  group.arrived=true;remaining--;
  if(group.owner!==d&&!--elementsToEnter&&documentGroup)start(documentGroup);
  if(!remaining){try{Promise.resolve(commit()).then(resolveGate,rejectGate);}catch(error){rejectGate(error);}}
  return gate;
 }
 function start(group){
  if(group.started)return;group.started=true;
  var owner=group.owner,transition,startNative=owner.startViewTransition,update=function(){return arrive(group);};
  try{
   if(callbackOnly.has(startNative))transition=startNative.call(owner,update);
   else{
    try{transition=startNative.call(owner,{update:update,types:[]});}
    catch(error){
     if(!(error instanceof TypeError))throw error;
     transition=startNative.call(owner,update);callbackOnly.add(startNative);
    }
   }
   if(owner===d)d.__octaneViewTransition=transition;
   else (d.__octaneViewTransitionScopes||(d.__octaneViewTransitionScopes=new Map())).set(owner,transition);
   transition.ready.then(function(){ready.add(transition);reset(group);later();},function(){reset(group);});
   function complete(){
    reset(group);
    if(owner===d){if(d.__octaneViewTransition===transition)d.__octaneViewTransition=null;}
    else{var scopes=d.__octaneViewTransitionScopes;if(scopes&&scopes.get(owner)===transition)scopes.delete(owner);}
    drain();
   }
   transition.finished.then(complete,complete);
  }catch(error){reset(group);arrive(group);if(!error||(error.name!=="AbortError"&&error.name!=="InvalidStateError"))console.error(error);}
 }
 for(var i=0;i<captures.length;i++)if(captures[i].owner!==d)start(captures[i]);
 if(!elementsToEnter&&documentGroup&&!documentGroup.arrived)start(documentGroup);
}
})();`);
}

interface StreamSink {
	/**
	 * Returns a promise only when the transport applies pressure. `terminal`
	 * permits the final degraded-boundary markers after an external abort; a
	 * disconnected/cancelled consumer still rejects it. `onUnaccepted` is only
	 * called when an external abort rejects before web enqueue or Node
	 * `dest.write`; Node writes that returned false already accepted bytes. The
	 * `recovery` mode accepts writes after external abort but respects demand.
	 */
	write(
		chunk: string,
		terminal?: boolean | 'recovery',
		onUnaccepted?: (chunk: string) => void,
	): void | Promise<void>;
	shellReady(hasPending: boolean): void;
	shellError(err: unknown): void;
	allReady(): void;
	fatal(err: unknown): void;
}

/**
 * A live source of externally-produced HTML (typically framework data
 * `<script>` tags materializing as loaders settle) merged natively into a
 * streamed render. Octane emits injected HTML verbatim, in push order, each
 * drain as its own transport chunk strictly BETWEEN renderer chunks — never
 * before the shell, and (for document renders) before the held
 * `</body></html>` tail. The stream stays open until `done` settles.
 *
 * This is an Octane extension (React's Fizz owns its data injection
 * internally); it exists so frameworks like TanStack Start can merge their
 * data stream without re-parsing the HTML byte stream for safe insertion
 * points — every boundary between renderer chunks is tag-complete by
 * construction.
 */
export interface StreamInjectionSource {
	/** @internal Pending query authority must precede shell-time module execution. */
	takeInitialSelections?(): string;
	/** This source emits validated renderer frames and needs the pre-module mailbox. */
	readonly streamedRenderer?: true | undefined;
	/** @internal Automatic query-attempt sink installed by streamedSignals. */
	readonly observeSignalAttempt?: (
		attempt: ServerSignalQueryAttempt,
		run: <T>(callback: () => T) => T,
	) => void;
	/** @internal Server-only mirrors paired with the automatic attempt sink. */
	readonly createSignalAttemptObservations?: () => ServerSignalQueryAttemptObservations;
	/**
	 * Pull all queued HTML (concatenated, verbatim). Called at emission
	 * boundaries and after `subscribe` notifications; return '' when empty.
	 */
	take(): string;
	/**
	 * Optional transport acknowledgement for demand-driven producers. Called
	 * after the string returned by take() has been accepted by the renderer's
	 * sink. A producer may defer its next iterator pull until this callback.
	 */
	accepted?(): void;
	/** Release this response's producer when rendering fails or its request is canceled. */
	cancel?(reason: unknown): void;
	/**
	 * The source notifies when new HTML is queued; the renderer then drains
	 * promptly — even while the render itself is idle awaiting `done`.
	 * Returns an unsubscribe function; the renderer unsubscribes on
	 * completion, abort, and failure.
	 */
	subscribe(notify: () => void): () => void;
	/**
	 * The renderer holds the document tail and the stream close until this
	 * settles. A rejection fails the stream through the fatal path (after the
	 * shell, mirroring abort: degraded terminal completion).
	 */
	done: Promise<void>;
	/**
	 * Called exactly once when the renderer has finished producing markup —
	 * after the last boundary segment on success, or on the abort/error path
	 * before degraded terminal output. Sources that finalize asynchronously
	 * (e.g. a serialization stream that must flush its remainder) key that
	 * work here and settle `done` when it completes.
	 */
	renderComplete?(): void;
}

export interface StreamOptions extends RenderOptions {
	onShellReady?: () => void;
	/**
	 * The initial shell uses signals requiring activation before document EOF.
	 * Called before shell publication, after its query authority is serialized.
	 * Feature-free renders do not call this hook.
	 */
	onEarlyHydrationReady?: () => void;
	onShellError?: (err: unknown) => void;
	onAllReady?: () => void;
	/**
	 * Receives the shell's hoisted `<title>`/`<meta>`/`<link>` under
	 * `headChannel: 'separate'`, called once BEFORE the shell is written and
	 * therefore before `onShellReady` and before `renderToReadableStream`'s
	 * promise resolves, so a host still has time to place the metadata in the
	 * template prefix it writes ahead of the render stream. Never called under
	 * the default `'fold'`, where the metadata rides the shell.
	 *
	 * Only the shell's metadata: head elements hoisted from inside a Suspense
	 * boundary that streams later are re-created client-side on hydration,
	 * while late-discovered Float sheet resources ride the stream itself (see
	 * docs/ssr.md).
	 */
	onHeadReady?: (head: string) => void;
	/** Merge externally-produced HTML into the stream (see StreamInjectionSource). */
	injection?: StreamInjectionSource;
}

function needsAutomaticSignalInjection(options: RenderOptions | undefined): boolean {
	return (
		options?.streamedSignals !== undefined &&
		(options as StreamOptions | undefined)?.injection?.observeSignalAttempt === undefined
	);
}

async function prepareAutomaticSignalInjection(options: StreamOptions): Promise<StreamOptions> {
	const config = options.streamedSignals!;
	const { createAutomaticStreamedSignalInjection } = await import('./server/streamed-signals.js');
	return {
		...options,
		injection: createAutomaticStreamedSignalInjection(
			{ ...config, nonce: options.nonce },
			options.injection,
		),
	};
}

// No static Node import: edge runtimes may supply their own async context,
// or support only the synchronous part of a render.
function createCacheStorage(): CacheStorage | undefined {
	const host = globalThis as typeof globalThis & { AsyncLocalStorage?: new () => CacheStorage };
	const Storage: (new () => CacheStorage) | undefined =
		host.AsyncLocalStorage ?? host.process?.getBuiltinModule?.('async_hooks')?.AsyncLocalStorage;
	if (Storage) return new Storage();
}

function withStream<T>(stream: StreamState | null, resolved: ResolvedMap, fn: () => T): T {
	const context = (cacheHost[CACHE_CONTEXT] ??= {
		current: undefined,
		storage: undefined,
		inCachedCall: false,
	});
	renderCacheContext = context;
	const storage = (context.storage ??= createCacheStorage());
	// An externally hosted pass has no request lifetime of its own. It
	// must still shadow an outer render rather than borrow its cache.
	const request =
		resolved.resourceOptions === undefined
			? undefined
			: (resolved.requestCache ??= { entries: undefined });
	const previous = context.current;
	const wasCalling = context.inCachedCall;
	context.inCachedCall = false;
	const prev = STREAM;
	STREAM = stream;
	context.current = storage ? null : request;
	try {
		return storage ? storage.run(request, fn) : fn();
	} finally {
		context.current = previous;
		context.inCachedCall = wasCalling;
		STREAM = prev;
	}
}

// For document renders under external injection, the closing `</body></html>`
// is split out of the shell and held until both the render and the injection
// source finish. De-opt block markers interleave with the closing tags
// (`</body><!--]--></html><!--]-->`), so a true document suffix is `</body>`
// followed by nothing but comments/whitespace and one `</html>`.
const DOCUMENT_TAIL_RE = /^<\/body>(?:\s|<!--[^]*?-->)*<\/html>(?:\s|<!--[^]*?-->)*$/;
function documentTailStart(body: string): number {
	const index = body.lastIndexOf('</body>');
	if (index === -1) return -1;
	return DOCUMENT_TAIL_RE.test(body.slice(index)) ? index : -1;
}

// A document render's markup is the root `<html>` element wrapped only by
// hydration block markers — a prefix scan bounded by wrapper depth, so the
// common fragment path pays a few byte compares, not a body scan. Streaming
// renders of a document lead with `<!DOCTYPE html>` (React parity: Fizz emits
// the doctype whenever the root renders `<html>`, and its test harness treats
// a doctype-less `<html>` as "almost certainly a bug in React" — per
// ReactDOMFizzServer-test.js:237, React canary b740af2). Buffered
// renderToString/renderToStaticMarkup stay doctype-free, also per React.
let SHARED_TEXT_ENCODER: TextEncoder | null = null;
function sharedTextEncoder(): TextEncoder {
	return (SHARED_TEXT_ENCODER ??= new TextEncoder());
}

const STREAM_BOUNDARY_TEMPLATE_OPEN = '<template ' + STREAM_BOUNDARY_ATTR + '="';
const BOUNDARY_CAUGHT_PREFIX = BOUNDARY_CLIENT + BOUNDARY_CLIENT_CAUGHT;
const BINDING_SUSPENSE_COMMENT_OPEN = '<!--' + SUSPENSE_RESOLVED_COMMENT;
const BINDING_CATCH_COMMENT_OPEN = '<!--' + STREAM_CATCH_COMMENT + ':';

function skipCommentWithPrefix(body: string, i: number, prefix: string): number {
	if (!body.startsWith(prefix, i)) return i;
	const end = body.indexOf('-->', i + prefix.length);
	return end === -1 ? i : end + 3;
}

function skipEmptyStreamBoundaryTemplate(body: string, i: number, expectedId?: string): number {
	if (!body.startsWith(STREAM_BOUNDARY_TEMPLATE_OPEN, i)) return i;
	const idStart = i + STREAM_BOUNDARY_TEMPLATE_OPEN.length;
	if (expectedId !== undefined) {
		const rest = expectedId + '"></template>';
		return body.startsWith(rest, idStart) ? idStart + rest.length : i;
	}
	const closeStart = body.indexOf('"></template>', idStart);
	if (closeStart <= idStart) return i;
	for (let j = idStart; j < closeStart; j++) {
		const ch = body.charCodeAt(j);
		if (ch === 34 /* " */ || ch === 60 /* < */ || ch === 62 /* > */) return i;
	}
	return closeStart + 13;
}

function skipLeadingDocumentPreamble(body: string): number {
	let i = body.startsWith(PROTOCOL_MARK) ? PROTOCOL_MARK.length : 0;
	while (body.startsWith('<!--[', i)) {
		const end = body.indexOf('-->', i + 5);
		if (end === -1) break;
		const data = body.slice(i + 4, end);
		const isCatchGuard = data.startsWith(BOUNDARY_CATCH_GUARD);
		const isCaught = data.startsWith(BOUNDARY_CAUGHT_PREFIX);
		const tryArm = bindingTryArm(data);
		// Never treat a pending or client-fallback arm as the document root.
		if (
			data.startsWith(BOUNDARY_STREAMED) ||
			(data.startsWith(BOUNDARY_CLIENT) && !isCatchGuard && !isCaught) ||
			tryArm === 1
		) {
			break;
		}
		i = end + 3;
		if (isCatchGuard) {
			const guardId = data.slice(BOUNDARY_CATCH_GUARD.length);
			if (guardId !== '') i = skipEmptyStreamBoundaryTemplate(body, i, guardId);
		} else if (tryArm === 0) {
			i = skipEmptyStreamBoundaryTemplate(body, i);
			i = skipCommentWithPrefix(body, i, BINDING_SUSPENSE_COMMENT_OPEN);
		} else if (tryArm === 2) {
			i = skipCommentWithPrefix(body, i, BINDING_CATCH_COMMENT_OPEN);
		}
	}
	return i;
}

function isDocumentRoot(body: string): boolean {
	const i = skipLeadingDocumentPreamble(body);
	if (!body.startsWith('<html', i)) return false;
	const next = body.charCodeAt(i + 5);
	return next === 62 /* > */ || next === 32 || next === 9 || next === 10 || next === 13;
}

// A fragment can author its own leading <head> even when a surrounding server
// template supplies <html>. That head receives hoisted metadata, but does not
// make this an <html> root or cause the streaming doctype to be emitted.
function isLeadingHeadRoot(body: string): boolean {
	const i = skipLeadingDocumentPreamble(body);
	if (!body.startsWith('<head', i)) return false;
	const next = body.charCodeAt(i + 5);
	return next === 62 /* > */ || next === 32 || next === 9 || next === 10 || next === 13;
}

// Locate the insertion point just inside a document's opening <head> tag —
// where renderer-owned leading styles and hoisted head elements belong in
// document mode. Quote-aware so an attribute value containing '>' cannot
// truncate the tag.
function documentHeadInsertionPoint(body: string): number {
	let searchFrom = 0;
	for (;;) {
		const start = body.indexOf('<head', searchFrom);
		if (start === -1) return -1;
		const next = body.charCodeAt(start + 5);
		if (next === 62 /* > */) return start + 6;
		if (next === 32 || next === 9 || next === 10 || next === 13) {
			return documentTagEnd(body, start + 6);
		}
		searchFrom = start + 5;
	}
}

function documentTagEnd(body: string, from: number): number {
	let quote = 0;
	for (let i = from; i < body.length; i++) {
		const code = body.charCodeAt(i);
		if (quote !== 0) {
			if (code === quote) quote = 0;
		} else if (code === 34 /* " */ || code === 39 /* ' */) quote = code;
		else if (code === 62 /* > */) return i + 1;
	}
	return -1;
}

// Only a leading fragment <head> takes this path. Quoted attributes, comments,
// and raw script/style text can contain "</head>" without closing the element.
// Walk markup tags (quote-aware via documentTagEnd) rather than searching raw
// bytes; ordinary fragments never pay for a body scan.
function findFragmentHeadClose(body: string, from: number): number {
	while (from !== -1) {
		const start = body.indexOf('<', from);
		if (start === -1) return -1;
		if (body.startsWith('<!--', start)) {
			const end = body.indexOf('-->', start + 4);
			if (end === -1) return -1;
			from = end + 3;
			continue;
		}
		if (body.startsWith('</head>', start)) return start;
		const end = documentTagEnd(body, start + 1);
		if (end === -1) return -1;
		let rawClose: string | null = null;
		if (body.startsWith('<script', start)) {
			const next = body.charCodeAt(start + 7);
			if (next === 62 || next === 32 || next === 9 || next === 10 || next === 13)
				rawClose = '</script>';
		} else if (body.startsWith('<style', start)) {
			const next = body.charCodeAt(start + 6);
			if (next === 62 || next === 32 || next === 9 || next === 10 || next === 13)
				rawClose = '</style>';
		}
		if (rawClose !== null) {
			const rawEnd = body.indexOf(rawClose, end);
			if (rawEnd === -1) return -1;
			from = rawEnd + rawClose.length;
		} else from = end;
	}
	return -1;
}

const SCRIPT_TAG_TEST_RE = /<\/?script/i;
const SCRIPT_TAG_ESCAPE_RE = /<(\/?script)/gi;

function segmentChunk(b: StreamBoundary, nonceAttr: string, beforeReveal = ''): string {
	let seedScript = '';
	if (b.seeds.length > 0) {
		const json = serializeSuspenseSeedJson(b.seeds, true);
		if (json !== '[]') {
			seedScript =
				'<script type="application/json" ' +
				STREAM_SEED_ATTR +
				nonceAttr +
				'>' +
				json +
				'</script>';
		}
	}
	if (b.signals !== undefined) seedScript += serializeNativeSignalSeeds(b.signals, nonceAttr);
	// ViewTransition arm candidates are renderer-only staging attributes. Strip
	// them while this is still markup: once the parsing-safe carrier below turns
	// the segment into a JSON string, vtSsrStrip can no longer recognize quoted
	// HTML attributes inside it.
	const html = b.vtCandidates ? vtSsrStrip(b.html, b.rawHtml) : b.html;
	const content =
		b.namespace === 'svg'
			? '<svg>' + html + '</svg>'
			: b.namespace === 'mathml'
				? '<math>' + html + '</math>'
				: html;
	const hasNamespaceCarrier = b.namespace === 'html' ? '' : ',1';
	// The resolved arm may contain trusted raw HTML with a literal `</template>`.
	// Putting it directly inside the protocol carrier would let the HTML parser
	// terminate that carrier early and strand nodes outside the revealed content.
	// Store the markup as script-safe JSON and parse it into a detached template
	// in $OCTRC instead; seed scripts are already `<`-escaped JSON and ride as
	// direct siblings inside the hidden carrier so they are never double-escaped.
	// Escape both script-token directions: a closing token could terminate the
	// carrier, while `<!--<script` could otherwise enter the HTML tokenizer's
	// double-escaped state and swallow its real closing tag.
	const rawPayload = JSON.stringify(content);
	const payload = SCRIPT_TAG_TEST_RE.test(rawPayload)
		? rawPayload.replace(SCRIPT_TAG_ESCAPE_RE, '\\u003c$1')
		: rawPayload;
	return (
		'<div hidden ' +
		STREAM_SEGMENT_ATTR +
		'="' +
		b.id +
		'"' +
		(b.abandoned === undefined
			? ''
			: ' ' + STREAM_ABANDON_ATTR + '="' + b.abandoned.join(',') + '"') +
		'><script type="application/json" ' +
		STREAM_SCRIPT_ATTR +
		nonceAttr +
		'>' +
		payload +
		'</script>' +
		seedScript +
		'</div><script ' +
		STREAM_SCRIPT_ATTR +
		nonceAttr +
		'>' +
		beforeReveal +
		'$OCTRC("' +
		b.id +
		'"' +
		hasNamespaceCarrier +
		')</script>'
	);
}

/**
 * Float sheet resources discovered after the shell flushed: the REAL tags ride
 * the wave inside a hidden carrier — a consumer without JS still gets working
 * CSS, since stylesheet links and style tags apply from body — and the inline
 * `$OCTRH` call hoists them into document.head with the client's precedence
 * grouping, ahead of the wave's segment reveals so revealed content is styled.
 */
function floatResourceChunk(tags: string, carrierId: string, nonceAttr: string): string {
	return (
		'<div hidden ' +
		STREAM_RESOURCE_ATTR +
		'="' +
		escapeAttr(carrierId) +
		'">' +
		tags +
		'</div><script ' +
		STREAM_SCRIPT_ATTR +
		nonceAttr +
		'>$OCTRH(' +
		JSON.stringify(carrierId).replace(/</g, '\\u003c') +
		')</script>'
	);
}

function boundaryErrorChunk(b: StreamBoundary, nonceAttr: string): string {
	const serverOwnedStatic = b.serverOwnedStatic ? ',1' : '';
	return (
		'<script ' +
		STREAM_SCRIPT_ATTR +
		nonceAttr +
		'>$OCTRX(' +
		JSON.stringify(b.id).replace(/</g, '\\u003c') +
		serverOwnedStatic +
		')</script>'
	);
}

function createInjectionCanceler(
	injection: StreamInjectionSource | undefined,
): (error: unknown) => void {
	if (injection === undefined) return NOOP;
	let cancelled = false;
	return (error) => {
		if (cancelled) return;
		cancelled = true;
		try {
			injection.cancel?.(error);
		} catch {
			// Producer cleanup cannot replace the render failure.
		}
	};
}

/** The shared streaming engine both public APIs drive. */
async function runStream(
	component: ServerComponent,
	props: any,
	options: StreamOptions | undefined,
	sink: StreamSink,
	resolved: ResolvedMap,
	cancelInjection: (error: unknown) => void,
): Promise<void> {
	const timeoutMs = options?.timeoutMs ?? SUSPENSE_TIMEOUT_MS;
	const signal = options?.signal;
	const nonceAttr = nonceAttrOf(options);
	const identifierPrefix = options?.identifierPrefix ?? '';
	const stream: StreamState = {
		boundaries: new Map(),
		boundaryChildren: new Map(),
		hasUncapturedCatchGuards: false,
		hasErroredBoundaries: false,
		nextId: 0,
		token: createStreamToken(),
		activePassBoundaryKeys: null,
		activeTryKeys: [],
		activeOwnerKeys: [],
		replay: null,
		discardBody: false,
	};
	const renderFullPass = (
		trackBoundaryKeys: boolean,
	): {
		pass: FullPassResult;
		boundaryKeys: Set<string> | null;
	} => {
		const boundaryKeys = trackBoundaryKeys ? new Set<string>() : null;
		// This pass consumes everything that has landed (see StreamSettlements.landed).
		resolved.streamSettlements?.landed.clear();
		const previousBoundaryKeys = stream.activePassBoundaryKeys;
		const previousReplay = stream.replay;
		stream.activePassBoundaryKeys = boundaryKeys;
		stream.replay = [];
		try {
			return {
				pass: withStream(stream, resolved, () =>
					runFullFramedPass(component, props, resolved, nonceAttr, identifierPrefix),
				),
				boundaryKeys,
			};
		} finally {
			stream.activePassBoundaryKeys = previousBoundaryKeys;
			stream.replay = previousReplay;
		}
	};
	// ── External injection (cold path: every hook below no-ops when absent) ──
	const injection = options?.injection;
	// Early fatal paths can return before `done` is awaited; observe it up
	// front so a later rejection never surfaces as an unhandled rejection.
	if (injection !== undefined) injection.done.then(NOOP, NOOP);
	let injectionCompleted = false;
	const completeInjection: () => void =
		injection === undefined
			? NOOP
			: () => {
					if (injectionCompleted) return;
					injectionCompleted = true;
					injection.renderComplete?.();
				};
	let injectionUnsubscribe: (() => void) | undefined;
	let injectionFailure: unknown;
	let injectionFailed = false;
	const unacceptedInjection: string[] | undefined = injection === undefined ? undefined : [];
	const rememberUnaccepted: (chunk: string) => void =
		injection === undefined
			? NOOP
			: (chunk) => {
					unacceptedInjection!.push(chunk);
				};
	let signalInjectionFailure: (() => void) | undefined;
	const failInjection = (err: unknown): void => {
		// An external abort rejects a sink write before it was accepted. Its
		// payload is terminal salvage, not a failure of the injection source.
		if (signal?.aborted && err === signal.reason) return;
		if (injectionFailed) return;
		injectionFailed = true;
		injectionFailure = err;
		signalInjectionFailure?.();
	};
	// Injection drains interleave with render writes from OUTSIDE the wave
	// loop (subscribe notifications can fire while the loop awaits a wave or
	// the done promise). A single promise chain gives all writes a total
	// order while each write still surfaces its own backpressure/failure to
	// its caller. Without injection, writes go to the sink directly — the
	// established path, no chain, no extra microtasks.
	let writeChain: Promise<void> | null = injection === undefined ? null : Promise.resolve();
	const write: (
		chunk: string,
		terminal?: boolean | 'recovery',
		onUnaccepted?: (chunk: string) => void,
	) => void | Promise<void> =
		injection === undefined
			? (chunk, terminal) => sink.write(chunk, terminal)
			: (chunk, terminal, onUnaccepted) => {
					const operation = writeChain!.then(() => sink.write(chunk, terminal, onUnaccepted));
					writeChain = operation.then(NOOP, NOOP);
					return operation;
				};
	const drainInjection = (): void | Promise<void> => {
		if (injection === undefined || injectionFailed) return;
		let html: string;
		try {
			html = injection.take();
		} catch (err) {
			failInjection(err);
			return;
		}
		if (!html) return;
		const written = write(html, false, rememberUnaccepted);
		if (written === undefined) {
			injection.accepted?.();
			return;
		}
		return (written as Promise<void>).then(() => {
			injection.accepted?.();
		});
	};
	const recoveryInjection: ((error: unknown) => Promise<string>) | undefined =
		injection === undefined
			? undefined
			: async (error) => {
					let queued = '';
					if (!injectionFailed) {
						try {
							queued = injection.take();
						} catch {
							// Preserve already-taken output even if the final pull fails.
						}
					}
					// Preserve recovery bytes before releasing their producer. Cleanup
					// must not wait for an aborted request's consumer to resume reading.
					cancelInjection(error);
					if (signal?.aborted) {
						await writeChain;
						// Pending notification writes can reject before web enqueue or
						// Node dest.write. Replay each taken chunk through demand; only
						// the final recovery markers bypass pressure.
						for (const html of unacceptedInjection!) {
							const replay = write(html, 'recovery');
							if (replay !== undefined) await replay;
						}
						unacceptedInjection!.length = 0;
					}
					if (queued !== '' && signal?.aborted) {
						const replay = write(queued, 'recovery');
						if (replay !== undefined) await replay;
						return '';
					}
					return queued;
				};
	const notifyInjection = (): void => {
		const drained = drainInjection();
		// Notifications write outside the render loop; surface their transport
		// failure even when no later render chunk needs to pass through the gate.
		if (drained !== undefined) drained.catch(failInjection);
	};
	/** Resolves when `done` settles; rejects on abort, take() failure, or done rejection. */
	const waitForInjectionDone = (): Promise<void> =>
		new Promise<void>((resolve, reject) => {
			let settled = false;
			const finish = (fn: () => void): void => {
				if (settled) return;
				settled = true;
				signal?.removeEventListener('abort', onAbort);
				signalInjectionFailure = undefined;
				fn();
			};
			const onAbort = (): void => finish(() => reject(signal!.reason));
			signalInjectionFailure = () => finish(() => reject(injectionFailure));
			if (injectionFailed) return finish(() => reject(injectionFailure));
			if (signal?.aborted) return onAbort();
			signal?.addEventListener('abort', onAbort, { once: true });
			injection!.done.then(
				() => finish(resolve),
				(err) => finish(() => reject(err)),
			);
		});

	/** Float sheet hrefs already on the wire (shell head fold or a wave carrier). */
	const flushedSheets = new Set<string>();
	let resourceChunkSeq = 0;
	const flushedSegments = new Set<string>();
	const observedDone = new Set<string>();
	const reachableDoneSegments = (): StreamBoundary[] => {
		const done: StreamBoundary[] = [];
		// Flat sibling boundaries (no nested owners): every done boundary is
		// immediately reachable in one pass, and discovery order is already sorted.
		if (stream.boundaryChildren.size === 0) {
			let lastOrder = -1;
			let sorted = true;
			for (const boundary of stream.boundaries.values()) {
				if (boundary.state !== 'done' || flushedSegments.has(boundary.id)) continue;
				if (boundary.order < lastOrder) sorted = false;
				lastOrder = boundary.order;
				done.push(boundary);
			}
			if (!sorted) done.sort((a, b) => a.order - b.order);
			return done;
		}
		const reachable = new Set(flushedSegments);
		for (;;) {
			const next: StreamBoundary[] = [];
			// Selection only reads renderer-owned records; no render or transport
			// callback can change the registry during this scan.
			for (const boundary of stream.boundaries.values()) {
				if (boundary.state !== 'done' || reachable.has(boundary.id)) continue;
				let visible = true;
				for (let i = boundary.ancestors.length - 1; i >= 0; i--) {
					const ancestor = stream.boundaries.get(boundary.ancestors[i]);
					if (ancestor !== undefined && ancestor.state !== 'guard') {
						visible = reachable.has(ancestor.id);
						break;
					}
				}
				if (visible) next.push(boundary);
			}
			next.sort((a, b) => a.order - b.order);
			if (next.length === 0) return done;
			for (const boundary of next) {
				done.push(boundary);
				reachable.add(boundary.id);
			}
		}
	};
	const reportRecoverableBoundaryErrors = (): void => {
		if (!stream.hasErroredBoundaries) return;
		for (const boundary of stream.boundaries.values()) {
			if (boundary.state !== 'errored' || boundary.errorReported) continue;
			boundary.errorReported = true;
			options?.onError?.(boundary.error);
		}
	};
	const reachableErroredBoundaries = (): StreamBoundary[] => {
		if (!stream.hasErroredBoundaries) return [];
		const errors: StreamBoundary[] = [];
		for (const boundary of stream.boundaries.values()) {
			if (boundary.state !== 'errored' || boundary.errorFlushed) continue;
			let visible = true;
			for (let i = boundary.ancestors.length - 1; i >= 0; i--) {
				const ancestor = stream.boundaries.get(boundary.ancestors[i]);
				if (ancestor !== undefined && ancestor.state !== 'guard') {
					visible = flushedSegments.has(ancestor.id);
					break;
				}
			}
			if (visible) errors.push(boundary);
		}
		return errors.sort((a, b) => a.order - b.order);
	};
	const flushRecoverableBoundaryErrors = (): void | Promise<void> => {
		const errors = reachableErroredBoundaries();
		if (errors.length === 0) return;
		let chunk = '';
		for (const boundary of errors) chunk += boundaryErrorChunk(boundary, nonceAttr);
		const errorWrite = write(chunk);
		const markFlushed = (): void => {
			for (const boundary of errors) boundary.errorFlushed = true;
		};
		if (errorWrite === undefined) {
			markFlushed();
			return;
		}
		return errorWrite.then(markFlushed);
	};

	let pass: FullPassResult;
	let shellBoundaryKeys: Set<string> | null;
	let preShellSuspended: SuspendedList = [];
	// One-shot retry when batching is disabled. Keep it across shell publication
	// so the final root retry cannot strand the same obsolete batch in the
	// boundary loop. Both loops retain their abort checks and attempt bounds.
	let retryWithoutSettling = false;
	// Consecutive stalled waves (see settleFirstOfWave). A stalled wave does not
	// spend either loop's pass limit; publishing the shell or completing a
	// boundary is progress, so each ends the stall.
	const stall: SuspenseStall = { waves: 0, since: 0, width: 0 };
	try {
		signal?.throwIfAborted();
		({ pass, boundaryKeys: shellBoundaryKeys } = renderFullPass(true));
		preShellSuspended = pass.suspended;
		// An AbortSignal can fire from user code during the shell pass. It is still
		// a pre-shell abort: do not publish the fallback produced later in that pass.
		signal?.throwIfAborted();
		// A bare Usable outside @try/Suspense blocks the shell. Fizz waits for it
		// and retries the root; emitting this pass would otherwise complete with an
		// empty response even though resumable work was recorded. Bound the retry
		// chain independently from later per-boundary streaming waves.
		let rootAttempts = 0;
		while (pass.rootSuspended) {
			if (pass.suspended.length === 0) {
				throw new Error(formatServerError(34));
			}
			if (++rootAttempts > MAX_SUSPENSE_PASSES) {
				throw new Error(
					isThrownWave(pass.suspended)
						? formatServerError(335, MAX_SUSPENSE_PASSES)
						: formatServerError(35, MAX_SUSPENSE_PASSES),
				);
			}
			const settledWave = pass.suspended;
			if (
				!retryWithoutSettling &&
				(await settleFirstOfWave(settledWave, resolved, timeoutMs, signal, stall))
			) {
				rootAttempts--;
			}
			({ pass, boundaryKeys: shellBoundaryKeys } = renderFullPass(true));
			preShellSuspended = pass.suspended;
			retryWithoutSettling = observeSuspenseWave(resolved, settledWave, pass.suspended, false);
			signal?.throwIfAborted();
		}
		stall.waves = 0;
		if (shellBoundaryKeys !== null) pruneStreamBoundariesAbsentFromShell(stream, shellBoundaryKeys);
	} catch (err) {
		try {
			completeInjection();
		} catch {
			// Keep the shell failure; source finalization is best effort here.
		}
		const reports = signal?.aborted ? Math.max(1, preShellSuspended.length) : 1;
		for (let i = 0; i < reports; i++) options?.onError?.(err);
		sink.shellError(err);
		return;
	}
	try {
		reportRecoverableBoundaryErrors();
	} catch (err) {
		try {
			completeInjection();
		} catch {
			// The callback already failed; still release the injection source.
		}
		throw err;
	}
	// SHELL: styles first (so painted fallbacks are styled), hoisted head, body,
	// the shell-scope seed script, then the swap runtime iff anything is pending.
	// Every Float sheet the shell pass collected rides the shell head fold
	// (or onHeadReady under the separate head channel) — record it so wave
	// diffs never re-ship one.
	if (pass.sheets !== null) for (const key of pass.sheets.keys()) flushedSheets.add(key);
	const emittedCss = new Set(pass.cssEntries.keys());
	const leadingStyles = pass.css;
	// Streaming DOCUMENT renders always lead with `<!DOCTYPE html>` — React
	// Fizz parity, injection or not (buffered renderers stay doctype-free,
	// also per React; see isDocumentRoot).
	//
	// DOCUMENT MODE (external injection + the shell renders a document)
	// additionally restructures the shell: the closing tail is split out and
	// written LAST — injected chunks and streamed segments then land inside
	// <body> before it (streamed segments otherwise trail `</html>`, which
	// browsers reparent but external merge layers must not re-parse around) —
	// and renderer-owned leading styles + hoisted head elements move inside
	// the authored <head> instead of preceding `<html>`. The tail carries only
	// closing tags + block markers, so it needs no vt stripping. Without
	// injection the shell shape is otherwise unchanged.
	//
	// Under `headChannel: 'separate'` the metadata is withheld from every shell
	// shape above and handed to `onHeadReady` instead, BEFORE the shell is
	// written, a host composing a template prefix around this stream has not
	// emitted its `<head>` yet at that point, so it can still place the metadata
	// there.
	// The shell is vt-stripped as a whole below, so the withheld head is stripped
	// here to keep both channels equivalent to the folded shell.
	const separateHead = options?.headChannel === 'separate';
	if (separateHead) {
		try {
			options?.onHeadReady?.(pass.vtCandidates ? vtSsrStrip(pass.head, pass.rawHtml) : pass.head);
		} catch (err) {
			try {
				completeInjection();
			} catch {
				// The head callback already failed; still release the source.
			}
			throw err;
		}
	}
	const shellHead = separateHead ? '' : pass.head;
	const documentRoot = isDocumentRoot(pass.body);
	let shell = documentRoot ? '<!DOCTYPE html>' : '';
	let heldDocumentTail = '';
	if (injection !== undefined && documentRoot) {
		const tailStart = documentTailStart(pass.body);
		if (tailStart !== -1) {
			heldDocumentTail = pass.body.slice(tailStart);
			const bodyHtml = spliceHead(pass.body.slice(0, tailStart), '');
			const headInsert = documentHeadInsertionPoint(bodyHtml);
			shell +=
				headInsert !== -1
					? bodyHtml.slice(0, headInsert) + leadingStyles + shellHead + bodyHtml.slice(headInsert)
					: leadingStyles + shellHead + bodyHtml;
		} else {
			shell += spliceHead(pass.body, leadingStyles + shellHead);
		}
	} else {
		const shellPrefix = leadingStyles + shellHead;
		shell += documentRoot
			? spliceHead(pass.body, shellPrefix, true)
			: shellPrefix === ''
				? pass.body
				: spliceHead(pass.body, shellPrefix, false);
	}
	if (pass.serial.length > 0) shell += serializeSuspenseSeeds(pass.serial, nonceAttr);
	if (pass.signals !== undefined) shell += serializeNativeSignalSeeds(pass.signals, nonceAttr);
	let recordsControls = options?.earlySignalBootstrap === 'external';
	if (
		!recordsControls &&
		(injection?.streamedRenderer === true ||
			pass.hasSignalControls ||
			options?.independentHydration !== undefined)
	) {
		recordsControls = true;
		shell +=
			'<script ' +
			STREAM_SCRIPT_ATTR +
			nonceAttr +
			'>' +
			streamedSignalBootstrapJs(options?.independentHydration !== undefined) +
			'</script>';
	}
	if (injection?.takeInitialSelections !== undefined) shell += injection.takeInitialSelections();
	const anyPending = stream.boundaries.size > 0;
	let sentViewTransitions = pass.vtCandidates;
	if (anyPending)
		shell +=
			'<script ' +
			STREAM_SCRIPT_ATTR +
			nonceAttr +
			'>' +
			streamRuntimeJs() +
			(sentViewTransitions ? streamViewTransitionRuntimeJs() : '') +
			'</script>';
	try {
		if (
			injection?.streamedRenderer === true ||
			pass.hasSignalControls ||
			options?.independentHydration !== undefined
		) {
			options?.onEarlyHydrationReady?.();
		}
		const shellWrite = write(pass.vtCandidates ? vtSsrStrip(shell, pass.rawHtml) : shell);
		if (shellWrite !== undefined) await shellWrite;
		if (stream.hasUncapturedCatchGuards) captureCatchGuards(stream, pass.body);
	} catch (err) {
		try {
			completeInjection();
		} catch {
			// The shell write already failed; source finalization is best effort.
		}
		options?.onError?.(err);
		sink.shellError(err);
		return;
	}
	try {
		sink.shellReady(hasPendingStreamBoundary(stream));
	} catch (err) {
		try {
			completeInjection();
		} catch {
			// Preserve the shell callback failure for the stream's rejection.
		}
		throw err;
	}
	if (injection !== undefined) {
		// Subscribe only once the shell is on the wire: injected HTML must never
		// precede it. HTML queued before this point is picked up by the initial
		// drain below.
		try {
			injectionUnsubscribe = injection.subscribe(notifyInjection);
		} catch (err) {
			failInjection(err);
		}
		notifyInjection();
	}

	let suspended = pass.suspended;
	// `attempt` counts CONSECUTIVE passes that completed no boundary. One pass
	// per resolution wave is the design (10 staggered cards legitimately take
	// ~10 passes), so this bound can't cap TOTAL passes the way the buffered
	// loop does — flushing a segment resets it. It still trips on what it's
	// for: an intra-boundary waterfall deeper than MAX (parity with the
	// buffered bound) and the nondeterministic-key runaway, which never
	// completes its boundary. Stalled waves are refunded (see settleFirstOfWave).
	let attempt = 0;
	try {
		// A bare root suspension may have delayed the shell long enough for an
		// earlier nested boundary to finish. Its final pass still emits that
		// boundary's pending form, so deliver the already-ready segment immediately
		// after the shell instead of waiting for a pending sibling that may not exist.
		const initiallyDone = reachableDoneSegments();
		if (initiallyDone.length > 0) {
			let chunk = '';
			for (const boundary of initiallyDone) chunk += segmentChunk(boundary, nonceAttr);
			const segmentWrite = write(pass.vtCandidates ? vtSsrStrip(chunk, pass.rawHtml) : chunk);
			if (segmentWrite !== undefined) await segmentWrite;
			for (const boundary of initiallyDone) {
				flushedSegments.add(boundary.id);
				observedDone.add(boundary.id);
			}
		}
		const initialErrorWrite = flushRecoverableBoundaryErrors();
		if (initialErrorWrite !== undefined) await initialErrorWrite;
		stream.discardBody = true;
		while (hasPendingStreamBoundary(stream)) {
			signal?.throwIfAborted();
			if (suspended.length === 0) {
				throw new Error(formatServerError(36));
			}
			if (++attempt > MAX_SUSPENSE_PASSES) {
				throw new Error(
					isThrownWave(suspended)
						? formatServerError(334, MAX_SUSPENSE_PASSES)
						: formatServerError(48, MAX_SUSPENSE_PASSES),
				);
			}
			const settledWave = suspended;
			if (
				!retryWithoutSettling &&
				(await settleFirstOfWave(settledWave, resolved, timeoutMs, signal, stall))
			) {
				attempt--;
			}
			pass = renderFullPass(false).pass;
			suspended = pass.suspended;
			reportRecoverableBoundaryErrors();
			let chunk = '';
			for (const [hash, sheet] of pass.cssEntries) {
				if (emittedCss.has(hash)) continue;
				emittedCss.add(hash);
				chunk +=
					'<style data-octane="' +
					hash +
					'"' +
					(sheet.nonce === undefined ? nonceAttr : ' nonce="' + escapeAttr(sheet.nonce) + '"') +
					'>' +
					escapeEntireInlineStyleContent(sheet.css) +
					'</style>';
			}
			// Float sheet resources this pass discovered that are not on the wire
			// yet — a suspended arm registers its sheets before its use() throws, so
			// a still-pending child boundary's sheet ships with its PARENT's reveal
			// wave (React hoists partial-boundary resources the same way) and CSS
			// fetches start as early as possible. Resources are page-global and
			// retained by contract, so shipping ahead of the reveal is safe.
			if (pass.sheets !== null) {
				let resourceTags = '';
				for (const [key, entry] of pass.sheets) {
					if (flushedSheets.has(key)) continue;
					flushedSheets.add(key);
					resourceTags += entry.html;
				}
				if (resourceTags !== '') {
					chunk += floatResourceChunk(
						resourceTags,
						stream.token + '-r' + resourceChunkSeq++,
						nonceAttr,
					);
				}
			}
			let madeProgress = false;
			for (const boundary of stream.boundaries.values()) {
				if (boundary.state === 'done' && !observedDone.has(boundary.id)) {
					observedDone.add(boundary.id);
					madeProgress = true;
				}
			}
			if (madeProgress) {
				// A boundary completed — this wave was legitimate.
				attempt = 0;
				stall.waves = 0;
			}
			retryWithoutSettling = observeSuspenseWave(resolved, settledWave, suspended, madeProgress);

			// A nested boundary's template may live inside an enclosing boundary's
			// not-yet-flushed segment. Build a topological emission order: roots and
			// shell-reachable siblings first, then children whose nearest registered
			// ancestor is already flushed or earlier in this same chunk. Browser script
			// execution then introduces each child template before its `$OCTRC` call.
			const done = reachableDoneSegments();
			if (!sentViewTransitions && pass.vtCandidates && done.length > 0) {
				sentViewTransitions = true;
				chunk +=
					'<script ' +
					STREAM_SCRIPT_ATTR +
					nonceAttr +
					'>' +
					streamViewTransitionRuntimeJs() +
					'</script>';
			}
			for (const b of done) {
				// The first signal-bound control can arrive after the shell. Record its
				// input from the script that reveals it, so it is never shown without.
				const record =
					!recordsControls && pass.hasSignalControls && b.html.includes(SIGNAL_CONTROL_ATTR);
				if (record) recordsControls = true;
				chunk += segmentChunk(b, nonceAttr, record ? streamedSignalBootstrapJs() : '');
			}
			if (chunk !== '') {
				const segmentWrite = write(pass.vtCandidates ? vtSsrStrip(chunk, pass.rawHtml) : chunk);
				if (segmentWrite !== undefined) await segmentWrite;
				// A boundary isn't considered flushed until the transport accepted its
				// chunk through any active backpressure gate.
				for (const b of done) flushedSegments.add(b.id);
			}
			const errorWrite = flushRecoverableBoundaryErrors();
			if (errorWrite !== undefined) await errorWrite;
		}
	} catch (err) {
		// Abort / timeout / render/write failure after the shell: mark every
		// boundary whose segment was not accepted. A live consumer receives these
		// through the same pressure gate; a disconnected consumer rejects and the
		// renderer simply stops.
		let pendingBoundaryCount = 0;
		for (const boundary of stream.boundaries.values()) {
			if (boundary.state === 'pending' && !flushedSegments.has(boundary.id)) pendingBoundaryCount++;
		}
		const reports = signal?.aborted ? Math.max(1, pendingBoundaryCount) : 1;
		for (let i = 0; i < reports; i++) options?.onError?.(err);
		// Rendering ends here, degraded — the source still gets its completion
		// signal so upstream finalization (serialization flush, timers) is not
		// stranded waiting on a render that will never finish. Unsubscribe FIRST:
		// a notify fired by that finalization would otherwise drain the queue
		// into a chained write that post-abort can only reject, losing the HTML
		// the terminal salvage below still delivers.
		if (injection !== undefined) {
			injectionUnsubscribe?.();
			injectionUnsubscribe = undefined;
			try {
				completeInjection();
			} catch {
				// The stream is already failing; the source's error cannot improve it.
			}
		}
		let tail = '';
		if (recoveryInjection !== undefined) {
			try {
				tail = await recoveryInjection(err);
			} catch {
				// A disconnected consumer cannot receive the remaining HTML.
			}
		}
		for (const b of stream.boundaries.values()) {
			if (b.state !== 'guard' && !flushedSegments.has(b.id) && !b.errorFlushed)
				tail += boundaryErrorChunk(b, nonceAttr);
		}
		// Best-effort well-formedness under injection: the held document tail
		// still closes <body>/<html> after the degraded-boundary markers.
		if (heldDocumentTail !== '') tail += heldDocumentTail;
		if (tail !== '') {
			try {
				const terminalWrite = write(tail, true);
				if (terminalWrite !== undefined) await terminalWrite;
			} catch {
				// The transport is already gone; there is nowhere to send recovery.
			}
		}
		sink.fatal(err);
		return;
	}
	if (injection !== undefined) {
		// Rendering is complete but the injection source may still be producing
		// (subscribe notifications keep draining through the write chain while
		// we wait). The stream — and a document's held tail — close only once
		// `done` settles; abort and source failures route through the same
		// degraded terminal path as a mid-render abort.
		try {
			completeInjection();
		} catch (err) {
			failInjection(err);
		}
		try {
			await waitForInjectionDone();
			const finalDrain = drainInjection();
			if (finalDrain !== undefined) await finalDrain;
			// A notification may already have taken the last HTML while its write
			// waits for consumer demand. No final drain remains to await in that case.
			await writeChain;
			if (injectionFailed) throw injectionFailure;
			if (heldDocumentTail !== '') {
				// Restore the held tail only if the transport rejected before
				// enqueueing it; Node may reject after accepting bytes under pressure.
				const tailChunk = heldDocumentTail;
				heldDocumentTail = '';
				const tailWrite = write(tailChunk, false, (unaccepted) => {
					heldDocumentTail = unaccepted;
				});
				if (tailWrite !== undefined) await tailWrite;
			}
		} catch (err) {
			options?.onError?.(err);
			// Unsubscribe before salvaging so a late notify cannot drain the
			// queue into a chained write this degraded close will never deliver.
			injectionUnsubscribe?.();
			injectionUnsubscribe = undefined;
			let terminal = '';
			try {
				terminal = await recoveryInjection!(err);
			} catch {
				// A disconnected consumer cannot receive the remaining HTML.
			}
			terminal += heldDocumentTail;
			if (terminal !== '') {
				try {
					const terminalWrite = write(terminal, true);
					if (terminalWrite !== undefined) await terminalWrite;
				} catch {
					// The transport is already gone; there is nowhere to send the tail.
				}
			}
			sink.fatal(err);
			return;
		}
		injectionUnsubscribe?.();
	}
	sink.allReady();
}

/**
 * React `react-dom/server` `renderToPipeableStream` (Node streams). Returns
 * `{ pipe, abort }`; chunks buffer until `pipe(destination)` is called.
 * `onShellReady` fires once the shell (fallbacks included) has been produced;
 * `onAllReady` once every boundary has streamed. Octane signature convention:
 * `(Component, props?, options?)`.
 */
export function renderToPipeableStream(
	entryComponent: ServerRenderNode,
	props?: any,
	options?: StreamOptions,
): {
	pipe: <T extends { write(chunk: string): unknown; end(): unknown }>(destination: T) => T;
	abort: (reason?: unknown) => void;
} {
	let component: ServerComponent;
	[component, props, options] = renderEntry(entryComponent, props, options);
	interface Destination {
		write(chunk: string): unknown;
		end(): unknown;
		destroy?: (error: unknown) => unknown;
		once?: (event: string, listener: (...args: any[]) => void) => unknown;
		off?: (event: string, listener: (...args: any[]) => void) => unknown;
		removeListener?: (event: string, listener: (...args: any[]) => void) => unknown;
	}

	const controller = new AbortController();
	let removeOuterAbort: (() => void) | undefined;
	if (options?.signal) {
		const outer = options.signal;
		if (outer.aborted) controller.abort(outer.reason);
		else {
			const onAbort = () => controller.abort(outer.reason);
			outer.addEventListener('abort', onAbort, { once: true });
			removeOuterAbort = () => outer.removeEventListener('abort', onAbort);
		}
	}
	let destination: Destination | null = null;
	let pendingPipeDest: Destination | null = null;
	const buffered: {
		chunk: string;
		terminal: boolean | 'recovery';
		onUnaccepted?: (chunk: string) => void;
	}[] = [];
	let ended = false;
	let closed = false;
	let endCalled = false;
	let pipeCalled = false;
	let writeGate: Promise<void> | null = null;
	let shellFailure: { error: unknown } | null = null;

	const destinationFailure = (reason: unknown): void => {
		if (closed) return;
		closed = true;
		const error = reason ?? new Error(formatServerError(38));
		// A stream with no pending boundaries can finish rendering before `pipe()`
		// supplies its destination. There is then no active runStream await to
		// observe the abort, so surface late write/end failures here directly.
		if (ended) options?.onError?.(error);
		if (!controller.signal.aborted) {
			controller.abort(error);
		}
	};

	const finishEnd = (): void => {
		if (!ended || destination === null || writeGate !== null || endCalled || closed) return;
		endCalled = true;
		try {
			if (shellFailure !== null && destination.destroy !== undefined) {
				// No shell exists to hydrate. Fail the transport instead of reporting
				// an empty response as successful; the render callbacks already ran.
				closed = true;
				destination.destroy(shellFailure.error);
				return;
			}
			destination.end();
		} catch (err) {
			destinationFailure(err);
		}
	};

	const waitForDrain = (dest: Destination, allowAborted = false): Promise<void> => {
		// A recovery write can close the destination synchronously inside
		// dest.write(false), before these one-shot listeners are installed.
		if (allowAborted && closed) return Promise.reject(new Error(formatServerError(38)));
		if (dest.once === undefined) {
			return Promise.reject(new TypeError(formatServerError(39)));
		}
		return new Promise<void>((resolve, reject) => {
			let settled = false;
			const remove = (event: string, listener: (...args: any[]) => void): void => {
				if (dest.off !== undefined) dest.off(event, listener);
				else dest.removeListener?.(event, listener);
			};
			const cleanup = (): void => {
				remove('drain', onDrain);
				remove('error', onError);
				remove('close', onClose);
				controller.signal.removeEventListener('abort', onAbort);
			};
			const finish = (fn: () => void): void => {
				if (settled) return;
				settled = true;
				cleanup();
				fn();
			};
			const onDrain = () => finish(resolve);
			const onError = (err: unknown) =>
				finish(() => {
					destinationFailure(err);
					reject(err);
				});
			const onClose = () =>
				finish(() => {
					const err = new Error(formatServerError(38));
					if (!endCalled) destinationFailure(err);
					reject(err);
				});
			const onAbort = () => finish(() => reject(controller.signal.reason));
			dest.once!('drain', onDrain);
			dest.once!('error', onError);
			dest.once!('close', onClose);
			if (!allowAborted) {
				if (controller.signal.aborted) onAbort();
				else controller.signal.addEventListener('abort', onAbort, { once: true });
			}
		});
	};

	const writeNow = (
		chunk: string,
		terminal: boolean | 'recovery',
		onUnaccepted?: (chunk: string) => void,
	): void | Promise<void> => {
		const dest = destination!;
		if (closed) return Promise.reject(new Error(formatServerError(40)));
		if (terminal === false && controller.signal.aborted) {
			onUnaccepted?.(chunk);
			return Promise.reject(controller.signal.reason);
		}
		let accepted: unknown;
		try {
			accepted = dest.write(chunk);
		} catch (err) {
			destinationFailure(err);
			return Promise.reject(err);
		}
		// `write(false)` still accepted the bytes. Normal chunks wait for drain
		// before rendering more; a terminal recovery marker can call end()
		// immediately and let the Writable flush its already-buffered final bytes.
		return accepted === false && terminal !== true
			? waitForDrain(dest, terminal === 'recovery')
			: undefined;
	};

	const trackWrite = (operation: Promise<void>): Promise<void> => {
		// The normalized gate serializes later writes even when this operation
		// rejects. The original promise remains observable by runStream.
		const gate = operation.then(
			() => {},
			() => {},
		);
		writeGate = gate;
		gate.then(() => {
			if (writeGate === gate) {
				writeGate = null;
				finishEnd();
			}
		});
		// Buffered shell writes are initiated by pipe(), not awaited by runStream;
		// turn their failure into render cancellation and consume the rejection.
		operation.catch((err) => {
			if (!controller.signal.aborted) destinationFailure(err);
		});
		return operation;
	};

	const queueWrite = (
		chunk: string,
		terminal: boolean | 'recovery' = false,
		onUnaccepted?: (chunk: string) => void,
	): void | Promise<void> => {
		if (destination === null) {
			buffered.push(
				onUnaccepted === undefined ? { chunk, terminal } : { chunk, terminal, onUnaccepted },
			);
			return;
		}
		if (writeGate !== null) {
			const operation = writeGate.then(() => writeNow(chunk, terminal, onUnaccepted));
			return trackWrite(operation);
		}
		const operation = writeNow(chunk, terminal, onUnaccepted);
		return operation === undefined ? undefined : trackWrite(operation);
	};

	const attachDestination = (nodeDest: Destination): void => {
		destination = nodeDest;
		if (nodeDest.once !== undefined) {
			nodeDest.once('error', (err: unknown) => destinationFailure(err));
			nodeDest.once('close', () => {
				// close after our end() is the normal Writable lifecycle. Before
				// end(), it means the consumer disconnected and rendering must stop.
				if (!endCalled) destinationFailure(new Error(formatServerError(38)));
			});
		}
		// Chunks accepted into the pre-pipe buffer remain deliverable even if
		// abort() ran meanwhile (the final item is the degraded $OCTRX tail).
		for (const item of buffered) {
			queueWrite(
				item.chunk,
				item.terminal === 'recovery' ? 'recovery' : item.terminal || controller.signal.aborted,
				item.onUnaccepted,
			);
		}
		buffered.length = 0;
		finishEnd();
	};
	const flushEnd = (): void => {
		if (ended) return;
		ended = true;
		removeOuterAbort?.();
		finishEnd();
	};
	let started = false;
	const beginRender = (preparedOptions: StreamOptions | undefined): void => {
		const renderOptions = { ...preparedOptions, signal: controller.signal };
		const cancelInjection = createInjectionCanceler(renderOptions.injection);
		let resolved: ResolvedMap;
		try {
			resolved = newResolvedMap(renderOptions);
		} catch (err) {
			cancelInjection(err);
			shellFailure = { error: err };
			try {
				options?.onError?.(err);
			} finally {
				try {
					options?.onShellError?.(err);
				} finally {
					flushEnd();
				}
			}
			return;
		}
		void runStream(
			component,
			props,
			renderOptions,
			{
				write(chunk, terminal, onUnaccepted) {
					return queueWrite(chunk, terminal, onUnaccepted);
				},
				shellReady(hasPending) {
					options?.onShellReady?.();
					// Direct pipe(): flush the buffered shell onto the destination before
					// runStream sets up wave settlement listeners/timers so TTFB is not
					// delayed by pending-boundary bookkeeping.
					if (hasPending && pendingPipeDest !== null && destination === null) {
						const nodeDest = pendingPipeDest;
						pendingPipeDest = null;
						attachDestination(nodeDest);
					}
				},
				shellError(err) {
					cancelInjection(err);
					releaseServerRenderResources(resolved);
					shellFailure = { error: err };
					options?.onShellError?.(err);
					flushEnd();
				},
				allReady() {
					releaseServerRenderResources(resolved);
					options?.onAllReady?.();
					flushEnd();
				},
				fatal(err) {
					cancelInjection(err);
					releaseServerRenderResources(resolved);
					options?.onAllReady?.();
					flushEnd();
				},
			},
			resolved,
			cancelInjection,
		).catch((err) => {
			cancelInjection(err);
			releaseServerRenderResources(resolved);
			options?.onError?.(err);
			flushEnd();
		});
	};
	const startRender = (): void => {
		if (started) return;
		started = true;
		if (needsAutomaticSignalInjection(options)) {
			void prepareAutomaticSignalInjection(options!).then(beginRender, (error) => {
				shellFailure = { error };
				options?.onShellError?.(error);
				options?.onError?.(error);
				flushEnd();
			});
		} else beginRender(options);
	};
	// Fizz callbacks never run before the caller receives the `{ pipe, abort }`
	// handle. Starting from a microtask preserves that ordering when the caller
	// waits for onShellReady; an immediate pipe() starts synchronously so existing
	// direct-pipe consumers still receive the shell without an extra turn.
	queueMicrotask(startRender);
	return {
		pipe(dest) {
			if (pipeCalled) throw new Error(formatServerError(41));
			pipeCalled = true;
			const nodeDest = dest as Destination;
			// Produce the shell into the pre-pipe buffer first. Besides retaining the
			// established synchronous direct-pipe behavior for late destination errors,
			// this prevents destination pressure from delaying shell readiness itself.
			pendingPipeDest = nodeDest;
			try {
				startRender();
			} finally {
				pendingPipeDest = null;
			}
			if (destination === null) attachDestination(nodeDest);
			return dest;
		},
		abort(reason?: unknown) {
			if (!ended) controller.abort(reason ?? new Error(formatServerError(42)));
		},
	};
}

/**
 * React `react-dom/server` `renderToReadableStream` (web streams). Resolves
 * with the ReadableStream once the shell is ready (rejects on a shell error);
 * the stream's `allReady` promise settles when every boundary chunk has been
 * accepted under consumer backpressure. A consumer that pauses pulling also
 * pauses `allReady`; read concurrently when waiting for it.
 */
export function renderToReadableStream(
	entryComponent: ServerRenderNode,
	props?: any,
	options?: StreamOptions,
): Promise<ReadableStream<Uint8Array> & { allReady: Promise<void> }> {
	let component: ServerComponent;
	[component, props, options] = renderEntry(entryComponent, props, options);
	if (needsAutomaticSignalInjection(options)) {
		return prepareAutomaticSignalInjection(options!).then((prepared) =>
			renderToReadableStream(component, props, prepared),
		);
	}
	return new Promise((resolveShell, rejectShell) => {
		const encoder = sharedTextEncoder();
		const renderController = new AbortController();
		let removeOuterAbort: (() => void) | undefined;
		if (options?.signal) {
			const outer = options.signal;
			if (outer.aborted) renderController.abort(outer.reason);
			else {
				const onAbort = () => renderController.abort(outer.reason);
				outer.addEventListener('abort', onAbort, { once: true });
				removeOuterAbort = () => outer.removeEventListener('abort', onAbort);
			}
		}
		let readableController!: ReadableStreamDefaultController<Uint8Array>;
		let wakeDemand: (() => void) | null = null;
		let consumerCancelled = false;
		let cancelReason: unknown;
		let closed = false;
		let allReadyResolve!: () => void;
		let allReadyReject!: (err: unknown) => void;
		const allReady = new Promise<void>((res, rej) => {
			allReadyResolve = res;
			allReadyReject = rej;
		});
		// A stream consumer may never read `allReady`; don't let its rejection
		// surface as an unhandled rejection on the abort path.
		allReady.catch(() => {});
		const wakeWriter = (): void => {
			const wake = wakeDemand;
			wakeDemand = null;
			wake?.();
		};
		const stream = new ReadableStream<Uint8Array>({
			start(c) {
				readableController = c;
			},
			pull() {
				wakeWriter();
			},
			cancel(reason) {
				if (closed) return;
				consumerCancelled = true;
				cancelReason = reason ?? new Error(formatServerError(43));
				removeOuterAbort?.();
				renderController.abort(cancelReason);
				wakeWriter();
			},
		}) as ReadableStream<Uint8Array> & { allReady: Promise<void> };
		stream.allReady = allReady;
		let shellDone = false;
		let terminal = false;
		let released = false;
		let callbackFailure: { error: unknown } | undefined;

		const waitForDemand = (allowAborted = false): Promise<void> =>
			new Promise<void>((resolve, reject) => {
				let settled = false;
				const cleanup = (): void => {
					renderController.signal.removeEventListener('abort', onAbort);
				};
				const finish = (fn: () => void): void => {
					if (settled) return;
					settled = true;
					cleanup();
					if (wakeDemand === onDemand) wakeDemand = null;
					fn();
				};
				const onDemand = () => finish(resolve);
				const onAbort = () => finish(() => reject(renderController.signal.reason));
				wakeDemand = onDemand;
				if (!allowAborted) {
					if (renderController.signal.aborted) onAbort();
					else renderController.signal.addEventListener('abort', onAbort, { once: true });
				}
			});

		const writeReadable = (
			chunk: string,
			terminal: boolean | 'recovery' = false,
			onUnaccepted?: (chunk: string) => void,
		): void | Promise<void> => {
			if (closed || consumerCancelled) {
				return Promise.reject(cancelReason ?? new Error(formatServerError(44)));
			}
			if (terminal === false && renderController.signal.aborted) {
				onUnaccepted?.(chunk);
				return Promise.reject(renderController.signal.reason);
			}
			const bytes = encoder.encode(chunk);
			if (terminal === true) {
				// Recovery is the sole bounded-pressure exception: enqueue at most one
				// final $OCTRX chunk even when the shell fills the high-water mark. That
				// keeps abort/error `allReady` rejection deterministic without losing
				// the browser's post-shell client-render marker.
				readableController.enqueue(bytes);
				return;
			}
			if ((readableController.desiredSize ?? 0) > 0) {
				readableController.enqueue(bytes);
				return;
			}
			return (async () => {
				try {
					while ((readableController.desiredSize ?? 0) <= 0) {
						await waitForDemand(terminal === 'recovery');
						if (closed || consumerCancelled) {
							throw cancelReason ?? new Error(formatServerError(44));
						}
					}
					readableController.enqueue(bytes);
				} catch (err) {
					if (!consumerCancelled && renderController.signal.aborted) onUnaccepted?.(chunk);
					throw err;
				}
			})();
		};

		const closeReadable = (): void => {
			if (closed || consumerCancelled) return;
			closed = true;
			removeOuterAbort?.();
			wakeWriter();
			try {
				readableController.close();
			} catch {
				/* already closed */
			}
		};

		const renderOptions = { ...options, signal: renderController.signal };
		if (options?.onError !== undefined) {
			// An observer must not interrupt the renderer's recovery or leave the
			// shell/allReady promises pending. Keep its first failure for settlement.
			renderOptions.onError = (error) => {
				try {
					options.onError!(error);
				} catch (err) {
					callbackFailure ??= { error: err };
				}
			};
		}
		const cancelInjection = createInjectionCanceler(renderOptions.injection);
		let resolved: ResolvedMap | undefined;
		const release = (): void => {
			if (released) return;
			released = true;
			if (resolved !== undefined) releaseServerRenderResources(resolved);
		};
		const settleFailure = (error: unknown): void => {
			if (terminal) return;
			terminal = true;
			cancelInjection(error);
			try {
				release();
			} catch (err) {
				error = err;
			}
			const reason = callbackFailure === undefined ? error : callbackFailure.error;
			if (!shellDone) rejectShell(reason);
			allReadyReject(reason);
			closeReadable();
		};
		try {
			resolved = newResolvedMap(renderOptions);
		} catch (err) {
			renderOptions.onError?.(err);
			try {
				options?.onShellError?.(err);
			} catch (callbackError) {
				settleFailure(callbackError);
				return;
			}
			settleFailure(err);
			return;
		}
		runStream(
			component,
			props,
			renderOptions,
			{
				write(chunk, terminal, onUnaccepted) {
					return writeReadable(chunk, terminal, onUnaccepted);
				},
				shellReady() {
					options?.onShellReady?.();
					shellDone = true;
					resolveShell(stream);
				},
				shellError(err) {
					try {
						release();
						options?.onShellError?.(err);
					} catch (callbackError) {
						settleFailure(callbackError);
						return;
					}
					settleFailure(err);
				},
				allReady() {
					if (terminal) return;
					try {
						release();
						options?.onAllReady?.();
					} catch (err) {
						renderOptions.onError?.(err);
						settleFailure(err);
						return;
					}
					terminal = true;
					if (callbackFailure === undefined) allReadyResolve();
					else allReadyReject(callbackFailure.error);
					closeReadable();
				},
				fatal(err) {
					settleFailure(err);
				},
			},
			resolved,
			cancelInjection,
		).catch((err) => {
			renderOptions.onError?.(err);
			settleFailure(err);
		});
	});
}

// ---------------------------------------------------------------------------
// Resource hints — server mirrors of React DOM's preload / preinit /
// preconnect / prefetchDNS. Each emits one deduped tag into the render's HEAD
// buffer (folded into <head> / flushed with the streaming shell). The
// `data-oct-hint` key matches the client's dedupe set, so a hydrating client
// call for the same resource is a no-op.
// ---------------------------------------------------------------------------

function emitHeadHint(key: string, html: string): void {
	if (HEAD === null) return;
	if (HEAD.hints.has(key)) return;
	HEAD.replay = null;
	HEAD.hints.add(key);
	(HEAD.hintHtml ??= new Map()).set(key, html);
}

/** The option keys React recognizes on resource hints; everything else drops. */
const KNOWN_HINT_OPTIONS = new Set([
	'as',
	'crossOrigin',
	'integrity',
	'nonce',
	'type',
	'fetchPriority',
	'referrerPolicy',
	'imageSrcSet',
	'imageSizes',
	'media',
]);

function hintAttrs(
	opts: Record<string, unknown> | undefined,
	skipAs: boolean,
	tag: 'link' | 'script',
): string {
	let out = '';
	if (opts == null) return out;
	for (const k in opts) {
		if (!KNOWN_HINT_OPTIONS.has(k)) continue;
		if (skipAs && k === 'as') continue;
		const v = (opts as any)[k];
		if (v == null || v === false) continue;
		const name = k === 'crossOrigin' ? 'crossorigin' : k.toLowerCase();
		if (v === true) {
			out += ' ' + name;
		} else {
			const value = typeof v === 'string' ? v : String(v);
			out += ' ' + name + '="' + escapeAttr(sanitizeURLAttribute(tag, name, value)) + '"';
		}
	}
	return out;
}

function coerceHintHref(href: unknown): string | null {
	return typeof href === 'string' && href !== '' ? href : null;
}

/** React DOM `preload(href, {as, …})`. */
export function preload(href: string, options: { as: string } & Record<string, unknown>): void {
	const hints = hostedResourceHints();
	if (hints) return hints.preload(href, options);
	if (process.env.NODE_ENV !== 'production') {
		const warning = resourceHintWarning('preload', href, options);
		if (warning !== null) console.error(warning);
	}
	const value = coerceHintHref(href);
	if (value === null) return;
	if (
		options === null ||
		typeof options !== 'object' ||
		!options.as ||
		typeof options.as !== 'string'
	)
		return;
	const as = options.as;
	// Fonts must be fetched anonymously to be reusable by CSS — enforced
	// regardless of the caller's crossOrigin, matching React and the client.
	if (as === 'font') options = { ...options, crossOrigin: '' };
	// Mirror the client's one-way upgrade: once the matching resource is live in
	// this pass (Float resource or preinit), the preload adds nothing. A preload
	// that comes FIRST seeds connection/integrity options for the preinit and is
	// coalesced away when the preinit lands (see the hintHtml delete there).
	if (HEAD !== null) {
		if (as === 'style' && HEAD.hints.has('sheet:' + value)) {
			const existing = HEAD.sheets?.get(value);
			if (existing === undefined || !existing.html.startsWith('<style')) return;
			// Inline CSS cannot consume an external stylesheet preload. Compiler
			// discovery may register the style ahead of its component's setup, but
			// the two distinct resources must both survive regardless of that order.
			if (process.env.NODE_ENV !== 'production' && HEAD.hints.has('dev-inline-style:' + value)) {
				console.error(
					'A <style> resource with href "' +
						value +
						'" follows a stylesheet preload for the same href. ' +
						'Inline styles cannot consume a stylesheet preload; remove the preload or use a stylesheet link.',
				);
			}
		}
		// One executable per src across BOTH script forms (classic and module),
		// matching the client's unified identity set.
		if (as === 'script' && (HEAD.hints.has('script:' + value) || HEAD.hints.has('module:' + value)))
			return;
		// Match the metadata to the accepted hint, including an option-free
		// first preload; a later equivalent call cannot seed new options.
		if ((as === 'style' || as === 'script') && !HEAD.hints.has('preload:' + as + ':' + value)) {
			let subset: Record<string, unknown> | null = null;
			for (const k of ['crossOrigin', 'integrity', 'nonce', 'fetchPriority', 'referrerPolicy']) {
				const v = (options as any)[k];
				if (v != null) (subset ??= {})[k] = v;
			}
			if (subset !== null) {
				HEAD.replay = null;
				(HEAD.preloadXfer ??= new Map()).set(as + ':' + value, subset);
			}
		}
	}
	const imageSrcSet = as === 'image' ? options['imageSrcSet'] : undefined;
	const key =
		typeof imageSrcSet === 'string' && imageSrcSet !== ''
			? 'preload:image:' + imageSrcSet + '::' + String(options['imageSizes'] ?? '')
			: 'preload:' + as + ':' + value;
	const safeHref = sanitizeURL(value);
	const omitHref = typeof imageSrcSet === 'string' && imageSrcSet !== '';
	emitHeadHint(
		key,
		'<link rel="preload"' +
			(omitHref ? '' : ' href="' + escapeAttr(safeHref) + '"') +
			hintAttrs(options, false, 'link') +
			' data-oct-hint="' +
			escapeAttr(key) +
			'">',
	);
}

/** React DOM `preinit(href, {as: 'style'|'script', …})`. */
/**
 * React DOM `preinit(href, {as, …})` — routes through the Float resource emits
 * so preinit and the rendered resource forms share ONE identity per pass
 * (stylesheets join the precedence groups; scripts dedupe against
 * `<script async src>`), mirroring the client.
 */
export function preinit(href: string, options: { as: string } & Record<string, unknown>): void {
	const hints = hostedResourceHints();
	if (hints) return hints.preinit(href, options);
	if (process.env.NODE_ENV !== 'production') {
		const warning = resourceHintWarning('preinit', href, options);
		if (warning !== null) console.error(warning);
	}
	const value = coerceHintHref(href);
	if (value === null) return;
	if (options === null || typeof options !== 'object') return;
	const as = options?.as;
	if (as !== 'style' && as !== 'script') return;
	let seeded: Record<string, unknown> | null = null;
	if (HEAD !== null) {
		// Preinit may remove an existing hint/transfer even when the resource
		// itself was already emitted, so invalidate before those deletions.
		HEAD.replay = null;
		const xfer = HEAD.preloadXfer?.get(as + ':' + value);
		if (xfer !== undefined) {
			seeded = xfer;
			HEAD.preloadXfer!.delete(as + ':' + value);
		}
		// Coalesce the now-redundant preload out of the fold (React folds
		// preload → initialized resource on the server).
		HEAD.hintHtml?.delete('preload:' + as + ':' + value);
		HEAD.hints.delete('preload:' + as + ':' + value);
	}
	if (as === 'style') {
		ssrStylesheetResource({
			...seeded,
			...options,
			as: undefined,
			href: value,
			precedence: (options as any).precedence ?? 'default',
		});
	} else {
		ssrScriptResource({ ...seeded, ...options, as: undefined, href: undefined, src: value });
	}
}

/** React DOM `preconnect(href, {crossOrigin?})`. */
export function preconnect(href: string, options?: { crossOrigin?: string }): void {
	const hints = hostedResourceHints();
	if (hints) return hints.preconnect(href, options);
	if (process.env.NODE_ENV !== 'production') {
		const warning = resourceHintWarning('preconnect', href, options);
		if (warning !== null) console.error(warning);
	}
	const value = coerceHintHref(href);
	if (value === null) return;
	if (options !== null && typeof options !== 'object') options = undefined;
	else if (options?.crossOrigin !== undefined && typeof options.crossOrigin !== 'string') {
		options = undefined;
	}
	const corsMode =
		(options as any)?.crossOrigin == null ? '<none>' : String((options as any).crossOrigin);
	const key = 'preconnect:' + corsMode + ':' + value;
	const safeHref = sanitizeURL(value);
	emitHeadHint(
		key,
		'<link rel="preconnect" href="' +
			escapeAttr(safeHref) +
			'"' +
			hintAttrs(options, false, 'link') +
			' data-oct-hint="' +
			escapeAttr(key) +
			'">',
	);
}

/** React DOM `prefetchDNS(href)`. */
export function prefetchDNS(href: string): void {
	const hints = hostedResourceHints();
	if (hints) {
		if (process.env.NODE_ENV !== 'production' && arguments.length > 1)
			return Reflect.apply(hints.prefetchDNS, undefined, arguments);
		return hints.prefetchDNS(href);
	}
	if (process.env.NODE_ENV !== 'production') {
		const warning = resourceHintWarning('prefetchDNS', href, arguments[1], arguments.length > 1);
		if (warning !== null) console.error(warning);
	}
	const value = coerceHintHref(href);
	if (value === null) return;
	const key = 'dns-prefetch:' + value;
	const safeHref = sanitizeURL(value);
	emitHeadHint(
		key,
		'<link rel="dns-prefetch" href="' +
			escapeAttr(safeHref) +
			'" data-oct-hint="' +
			escapeAttr(key) +
			'">',
	);
}

/** Attribute serialization for Float resources; href/src/rel/async/precedence are owned by the emit. */
function resourceAttrs(attrs: Record<string, unknown>, tag: 'link' | 'script'): string {
	let out = '';
	for (const k in attrs) {
		if (k === 'precedence' || k === 'href' || k === 'src' || k === 'rel' || k === 'async') continue;
		const v = (attrs as any)[k];
		if (v == null || v === false || typeof v === 'function') continue;
		const name = k === 'crossOrigin' ? 'crossorigin' : k.toLowerCase();
		if (v === true) out += ' ' + name;
		else out += ' ' + name + '="' + escapeAttr(sanitizeURLAttribute(tag, name, String(v))) + '"';
	}
	return out;
}

/**
 * Compiler target for `<link rel="stylesheet" href precedence>` (React Float).
 * Dedupes by href across the pass; groups by precedence in first-encounter
 * order (the HeadBuffer.sheets Map), folded after the ordinary head content.
 */
export function ssrStylesheetResource(
	attrs: Record<string, unknown> | null,
	invalidReason?: string,
): string {
	if (process.env.NODE_ENV !== 'production' && invalidReason !== undefined) {
		let conflict: string;
		if (invalidReason === 'missing-href') {
			conflict = 'requires a non-empty string `href`';
		} else if (invalidReason === 'empty-href') {
			conflict = 'has an empty `href`; a stylesheet resource requires a non-empty string `href`';
		} else {
			const props =
				invalidReason === 'onLoad+onError' ? '`onLoad` and `onError`' : '`' + invalidReason + '`';
			conflict = 'also has ' + props + ', which requires an independently managed stylesheet';
		}
		console.error(
			'A <link rel="stylesheet"> with `precedence` ' +
				conflict +
				'. It will not be hoisted or deduplicated; remove the conflicting prop or `precedence`.',
		);
		return '';
	}
	if (HEAD === null || attrs == null) return '';
	const href = attrs['href'];
	if (typeof href !== 'string' || href === '') return '';
	const key = 'sheet:' + href;
	if (HEAD.hints.has(key)) return '';
	HEAD.replay = null;
	HEAD.hints.add(key);
	const precedence = attrs['precedence'] == null ? '' : String(attrs['precedence']);
	const tag =
		'<link rel="stylesheet" href="' +
		escapeAttr(sanitizeURL(href)) +
		'" data-precedence="' +
		escapeAttr(precedence) +
		'"' +
		resourceAttrs(attrs, 'link') +
		'>';
	// Attribute coercion may render a child and capture another checkpoint.
	// Invalidate again at the final write after all caller-controlled reads.
	HEAD.replay = null;
	const sheets = (HEAD.sheets ??= new Map());
	sheets.set(href, { precedence, html: tag });
	return '';
}

/**
 * Compiler target for `<style href precedence>` (React Float style resource).
 * Shares the stylesheet dedupe namespace and precedence grouping with link
 * resources; the CSS is raw `<style>` text (never HTML-escaped — entities do
 * not decode inside style raw text), so content that could close the tag fails
 * closed with a dev diagnostic instead of truncating the document.
 */
export function ssrStyleResource(
	attrs: Record<string, unknown> | null,
	css: string,
	development?: boolean,
): string {
	if (HEAD === null || attrs == null) return '';
	const href = attrs['href'];
	if (typeof href !== 'string' || href === '') return '';
	if (process.env.NODE_ENV !== 'production' && development === true && /\s/.test(href)) {
		console.error(
			'A <style> resource href must not contain whitespace because it identifies the style ' +
				'during hydration; received "' +
				href +
				'".',
		);
	}
	if (/<\/style/i.test(css)) {
		if (process.env.NODE_ENV !== 'production') {
			console.error(
				'octane SSR: a <style href precedence> resource contains "</style" and cannot be ' +
					'serialized safely; the resource was skipped. Load it as a stylesheet link instead.',
			);
		}
		return '';
	}
	const key = 'sheet:' + href;
	if (HEAD.hints.has(key)) return '';
	if (process.env.NODE_ENV !== 'production' && development === true) {
		if (HEAD.hints.has('preload:style:' + href)) {
			console.error(
				'A <style> resource with href "' +
					href +
					'" follows a stylesheet preload for the same href. ' +
					'Inline styles cannot consume a stylesheet preload; remove the preload or use a stylesheet link.',
			);
		}
		HEAD.hints.add('dev-inline-style:' + href);
	}
	HEAD.replay = null;
	HEAD.hints.add(key);
	const precedence = attrs['precedence'] == null ? '' : String(attrs['precedence']);
	const tag =
		'<style data-precedence="' +
		escapeAttr(precedence) +
		'" data-href="' +
		escapeAttr(href) +
		'"' +
		resourceAttrs(attrs, 'link') +
		'>' +
		css +
		'</style>';
	// Attribute coercion may render a child and capture another checkpoint.
	// Invalidate again at the final write after all caller-controlled reads.
	HEAD.replay = null;
	const sheets = (HEAD.sheets ??= new Map());
	sheets.set(href, { precedence, html: tag });
	return '';
}

/** Compiler target for `<script async src>` resources (React Float). */
export function ssrScriptResource(attrs: Record<string, unknown> | null): string {
	if (HEAD === null || attrs == null) return '';
	const src = attrs['src'];
	if (typeof src !== 'string' || src === '') return '';
	const key = 'script:' + src;
	// One executable per src per pass, across the classic and module forms.
	if (HEAD.hints.has(key) || HEAD.hints.has('module:' + src)) return '';
	HEAD.replay = null;
	HEAD.hints.add(key);
	HEAD.html +=
		'<script src="' +
		escapeAttr(sanitizeURL(src)) +
		'" async data-oct-res=""' +
		resourceAttrs(attrs, 'script') +
		'></script>';
	return '';
}

/** React DOM `preloadModule(href, options?)` — `<link rel="modulepreload">`, keyed by href. */
export function preloadModule(href: string, options?: Record<string, unknown>): void {
	const hints = hostedResourceHints();
	if (hints) return hints.preloadModule(href, options);
	if (process.env.NODE_ENV !== 'production') {
		const warning = resourceHintWarning('preloadModule', href, options);
		if (warning !== null) console.error(warning);
	}
	const value = coerceHintHref(href);
	if (value === null) return;
	if (options === null || typeof options !== 'object') options = undefined;
	else if ('as' in options && typeof options['as'] !== 'string') {
		options = { ...options, as: undefined };
	}
	// A module that preinitModule OR a classic Float script already executes in
	// this pass needs no preload — one executable identity per src.
	if (HEAD !== null && (HEAD.hints.has('module:' + value) || HEAD.hints.has('script:' + value)))
		return;
	const key = 'modulepreload:' + value;
	const safeHref = sanitizeURL(value);
	emitHeadHint(
		key,
		'<link rel="modulepreload" href="' +
			escapeAttr(safeHref) +
			'"' +
			hintAttrs(options, false, 'link') +
			' data-oct-hint="' +
			escapeAttr(key) +
			'">',
	);
}

/**
 * React DOM `preinitModule(href, options?)` — `<script type="module" async src>`.
 * Only the `script` destination exists for module preinit; others fail closed.
 */
export function preinitModule(
	href: string,
	options?: { as?: string } & Record<string, unknown>,
): void {
	const hints = hostedResourceHints();
	if (hints) return hints.preinitModule(href, options);
	if (process.env.NODE_ENV !== 'production') {
		const warning = resourceHintWarning('preinitModule', href, options);
		if (warning !== null) console.error(warning);
	}
	const value = coerceHintHref(href);
	if (value === null) return;
	if (options != null && typeof options !== 'object') return;
	if ((options?.as ?? 'script') !== 'script') return;
	if (HEAD !== null && HEAD.hints.has('script:' + value)) return;
	const key = 'module:' + value;
	const safeHref = sanitizeURL(value);
	emitHeadHint(
		key,
		'<script type="module" src="' +
			escapeAttr(safeHref) +
			'" async' +
			hintAttrs(options, true, 'script') +
			' data-oct-hint="' +
			escapeAttr(key) +
			'"></script>',
	);
}
