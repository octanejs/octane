import { formatClientError } from '../error-codes.client.generated.js';
import {
	SIGNAL_PENDING_USED,
	markNativeAdoptionEnabled,
	markNativeDomValueUsed,
	markNativeProducerPublicationUsed,
	markPresentDuringFlushUsed,
} from './signal-flags.js';
import type { AdoptionFrame, ConnectionState, ScopeSeed, SignalHandle } from './types.js';
import type { ScopedNode, SignalReadMode } from './graph.js';
import type { createNativeServerReadDriver } from './native-read-server.js';

/** Explicit async reads own an observer edge instead of a synchronous graph edge. */
export const SIGNAL_DEPENDENT_NODE: unique symbol =
	/* @__PURE__ */ Symbol('octane.signalDependent');
export type SignalDependencyNotify = (() => void) & { [SIGNAL_DEPENDENT_NODE]?: ScopedNode };

/**
 * Implemented by handles a compiled declaration can capture: whether a closure
 * that reads this handle in `owner` reads the same cell as one that captured
 * `committed`, so the committed definition still applies (see redeclaration).
 */
export const SIGNAL_SAME_CAPTURE: unique symbol = /* @__PURE__ */ Symbol(
	'octane.signalSameCapture',
);
export interface SignalCapture {
	[SIGNAL_SAME_CAPTURE](committed: unknown, owner: object): boolean;
}

/**
 * The renderer Block a native read subscription renders. A transition that
 * writes what it reads renders that Block with its batch (pending.ts); other
 * subscribers, public ones included, hear only of the batch's commit.
 */
export const NATIVE_TRANSITION_CONSUMER: unique symbol = /* @__PURE__ */ Symbol(
	'octane.transitionConsumer',
);

export type NativeTransitionNotify = (() => void) & {
	[NATIVE_TRANSITION_CONSUMER]?: object;
};

/** Preserve presentation identity when an owner or lifetime wraps a subscription. */
export function forwardNativeTransitionConsumer<T extends () => void>(
	notify: NativeTransitionNotify,
	wrapped: T,
): T {
	if (!SIGNAL_PENDING_USED) return wrapped;
	const consumer = notify[NATIVE_TRANSITION_CONSUMER];
	if (consumer !== undefined)
		(wrapped as NativeTransitionNotify)[NATIVE_TRANSITION_CONSUMER] = consumer;
	return wrapped;
}

/**
 * One authored render that may still be discarded. A redeclared facade stages
 * its new definition here instead of mutating committed graph state.
 */
export interface SignalDeclarationStage {
	/** Runs once: `false` when the renderer accepts the render, `true` when it discards it. */
	settle(callback: (discarded: boolean) => void): void;
}

let declarationStageResolver:
	((declaring?: number) => SignalDeclarationStage | undefined) | undefined;

/**
 * A renderer reports its speculative render; no resolver means declarations
 * apply at once. `declaring` names the invocation that evaluated the
 * declaration; while that invocation is still rendering, its stage applies.
 */
export function registerSignalDeclarationStage(
	resolver: (declaring?: number) => SignalDeclarationStage | undefined,
): void {
	declarationStageResolver = resolver;
}

export function currentSignalDeclarationStage(
	declaring?: number,
): SignalDeclarationStage | undefined {
	return declarationStageResolver?.(declaring);
}

let declarationInvocation = 0;

/**
 * A number unique to the render invocation evaluating declarations, or 0
 * outside one. Unlike its stage, reading it allocates nothing.
 */
export function currentSignalDeclarationInvocation(): number {
	return declarationInvocation;
}

/** The renderer enters an invocation, or restores the one it returns to. */
export function setSignalDeclarationInvocation(invocation: number): number {
	const previous = declarationInvocation;
	declarationInvocation = invocation;
	return previous;
}

/** Detached DevTools metadata. Reading it must never evaluate or expose a value. */
export interface NativeReadInspection {
	readonly scopeKey: string;
	readonly key: string;
	readonly read: 'value' | 'latest' | 'snapshot';
	readonly kind: 'signal' | 'derived' | 'async';
	readonly status: 'idle' | 'ready' | 'pending' | 'error' | 'unevaluated';
	readonly revision: number;
	readonly generation?: number;
	readonly epoch: number;
	readonly retired: boolean;
	readonly historical: boolean;
	readonly retained: boolean;
	readonly refreshing: boolean;
	readonly connection: ConnectionState;
	readonly complete: boolean;
	readonly dependencies: readonly { readonly scopeKey: string; readonly key: string }[];
}

/**
 * The engine reports native reads through this renderer-free channel. Keeping
 * the channel separate from either runtime lets the engine run without DOM or
 * server dependencies, and lets compiled native readers select their renderer.
 */
/** A native subscription can track invalidation before its render is accepted. */
export interface NativeReadSubscription {
	(): void;
	observation?: { setObserved(observed: boolean): void };
}

export interface NativeReadSource {
	/** The underlying scoped node, when this channel has a single one. */
	readonly node?: ScopedNode | null;
	/**
	 * A conservative invalidation revision. Reading it must not evaluate user
	 * computations. A historical source reports its lease revision independently
	 * of the live source whose value was captured.
	 */
	getVersion(): number;
	/** At render time only, bring an ordinary derived value current before validating its revision. */
	refreshDerived?(): boolean;
	/** Subscribe without evaluating a user computation; speculative reads do not observe. */
	subscribe(notify: () => void, speculative?: boolean): NativeReadSubscription;
	/** Ready values from the observed revision, without running computations. */
	serialize?(observedVersion: number): readonly NativeSerializedScope[] | undefined;
	/** Whether the data scope this source reads has retired. Never evaluates. */
	retired?(): boolean;
	/**
	 * On-demand DevTools metadata for a currently referenced source, with no
	 * global graph registry. Present only in profiling builds.
	 */
	inspect?: (() => NativeReadInspection) | undefined;
}

export type NativeReadObserver = (source: NativeReadSource, version: number) => void;

let nativeReadObserver: NativeReadObserver | null = null;
let nativeDomBoundary = 0;
let nativeWriteGuarded = false;

import {
	CHANGE_OBSERVED,
	READ_ADOPTING,
	READ_HISTORICAL,
	READ_OBSERVED,
	READ_PENDING,
	READS_SPECIAL,
	WRITE_GUARDED,
	WRITE_JOURNALED,
} from './graph-flags.js';
export {
	CHANGE_OBSERVED,
	READ_ADOPTING,
	READ_HISTORICAL,
	READ_OBSERVED,
	READ_PENDING,
	READS_SPECIAL,
	WRITE_GUARDED,
	WRITE_JOURNALED,
};
export let signalMode = 0;

export function setSignalMode(bit: number, on: boolean): void {
	signalMode = on ? signalMode | bit : signalMode & ~bit;
}

/** Private protocol implemented on native handles, never inferred from a get method. */
export const NATIVE_DOM_VALUE: unique symbol = Symbol('octane.nativeDomValue');

export function readNativeDomValue<T>(value: T): T extends SignalHandle<infer V> ? V : T;
export function readNativeDomValue(value: any): any {
	markNativeDomValueUsed();
	return value !== null && typeof value === 'object' && NATIVE_DOM_VALUE in value
		? nativeReadObserver === null
			? value[NATIVE_DOM_VALUE]()
			: readObservedNativeDomValue(value)
		: value;
}

function readObservedNativeDomValue(value: any): any {
	const observer = nativeReadObserver as NativeReadObserver & {
		__domBoundary?: number;
		__domHandle?: unknown;
		__domResolved?: unknown;
		__domSource?: NativeReadSource | undefined;
	};
	if (observer.__domBoundary === undefined) return value[NATIVE_DOM_VALUE]();
	const boundary = observer.__domBoundary;
	const handle = observer.__domHandle;
	const resolved = observer.__domResolved;
	const source = observer.__domSource;
	observer.__domBoundary = ++nativeDomBoundary;
	observer.__domHandle = observer.__domResolved = value;
	observer.__domSource = undefined;
	try {
		return value[NATIVE_DOM_VALUE]();
	} finally {
		observer.__domBoundary = boundary;
		observer.__domHandle = handle;
		observer.__domResolved = resolved;
		observer.__domSource = source;
	}
}

/** Snapshot values so later writes can diff against the last applied style. */
export function readNativeDomStyle(value: any): any {
	value = readNativeDomValue(value);
	if (value === null || typeof value !== 'object') return value;
	const result: Record<string, unknown> = Object.create(null);
	for (const name in value) result[name] = readNativeDomValue(value[name]);
	return result;
}

export function readNativeDomProps(props: Record<string, unknown>): Record<string, unknown> {
	return 'style' in props ? { ...props, style: readNativeDomStyle(props['style']) } : props;
}

/** A renderer supplies historical data only for a data scope actually read. */
export interface NativeAdoptionOwner {
	readonly scopeKey: string;
	beginAdoption(seed: ScopeSeed): AdoptionFrame;
}

/** Exact ownership accompanies renderer serialization but is never sent on the wire. */
export interface NativeSerializedScope {
	readonly owner: NativeAdoptionOwner;
	readonly seed: ScopeSeed;
}

/**
 * Serializes a graph source's observed subgraph (seed-serialization.ts). Only
 * the server read driver serializes sources, and it supplies this first, so a
 * client bundle keeps no serializer although every graph source names it.
 */
export let nativeReadSerializer:
	| ((node: ScopedNode, read: SignalReadMode) => readonly NativeSerializedScope[] | undefined)
	| null = null;

export function supplyNativeReadSerializer(
	serializer: NonNullable<typeof nativeReadSerializer>,
): void {
	nativeReadSerializer = serializer;
}

/**
 * The server read driver's factory. The graph supplies it outside the browser
 * (server-reads.ts), so a server render collects its reads whenever signals
 * exist, and a server bundle with no signals keeps no collector.
 */
export let nativeServerReads: typeof createNativeServerReadDriver | null = null;

export function supplyNativeServerReads(factory: typeof createNativeServerReadDriver): void {
	nativeServerReads = factory;
}

export type NativeAdoptionResolver = (owner: NativeAdoptionOwner) => AdoptionFrame | undefined;
let nativeAdoptionResolver: NativeAdoptionResolver | null = null;

// Hydration and signals can load in either order. Record only availability
// here: the signal engine must not make renderer seed decoding reachable.
export let nativeSignalHydration = false;
export let nativeAdoptionEnabled = false;
/** Set by hydration or early-control capture when pre-module edits can exist. */
export let earlySignalValuesEnabled = false;
let signalDeclarationsEnabled = false;
let earlySignalHydrationStarter: (() => void) | null = null;

export function registerNativeSignalHydration(): void {
	nativeSignalHydration = true;
}

export function enableNativeAdoption(): void {
	nativeAdoptionEnabled = true;
	markNativeAdoptionEnabled();
}

export function enableEarlySignalValues(): void {
	earlySignalValuesEnabled = true;
}

/** Only declarations can consume pre-module edits when their cells are created. */
export function registerEarlySignalHydration(): void {
	signalDeclarationsEnabled = true;
	// A subsequently loaded declaration module claims already queued native edits.
	if (earlySignalHydrationStarter) earlySignalHydrationStarter();
}

/** Only a hydration entry can supply the control-capture bridge. */
export function startEarlySignalHydration(start: () => void): void {
	earlySignalValuesEnabled = true;
	earlySignalHydrationStarter = start;
	if (signalDeclarationsEnabled) start();
}

/**
 * Brands hydration control-flow errors, this one and the renderer's refused
 * early presentation, so that a boundary can pass one through without naming
 * either class, which a bundle that never hydrates would then retain.
 */
export const ADOPTION_CONTROL: unique symbol = /* @__PURE__ */ Symbol('octane.adoptionControl');
/** Brands NativeAdoptionMiss alone, for signal state that must recognize it. */
const NATIVE_ADOPTION_MISS: unique symbol = /* @__PURE__ */ Symbol('octane.nativeAdoptionMiss');

/** Internal hydration control flow, never an application error-boundary value. */
export class NativeAdoptionMiss extends Error {
	// Assigned in the constructor: a computed class field would keep the class in
	// every bundle, since a bundler cannot drop a class whose keys it must evaluate.
	declare readonly [ADOPTION_CONTROL]: true;
	declare readonly [NATIVE_ADOPTION_MISS]: true;
	readonly scopeKey: string;
	readonly nodeKey: string;
	readonly read: 'value' | 'latest' | 'snapshot';

	constructor(scopeKey: string, nodeKey: string, read: 'value' | 'latest' | 'snapshot' = 'value') {
		super(formatClientError(194, read, scopeKey, nodeKey));
		this[ADOPTION_CONTROL] = this[NATIVE_ADOPTION_MISS] = true;
		this.name = 'NativeAdoptionMiss';
		this.scopeKey = scopeKey;
		this.nodeKey = nodeKey;
		this.read = read;
	}
}

/**
 * Whether `error` is a NativeAdoptionMiss (or a subclass). Signal state tests
 * the brand, so a bundle that never hydrates keeps no class.
 */
export function isNativeAdoptionMiss(error: unknown): boolean {
	return (
		(error as { [NATIVE_ADOPTION_MISS]?: true } | null | undefined)?.[NATIVE_ADOPTION_MISS] === true
	);
}

let nativeAdoptionMissClass: typeof NativeAdoptionMiss | null = null;

/**
 * The miss a signal read throws while an installed resolver cannot serve it.
 * Only a hydration pass installs a resolver, and hydration first calls
 * supplyNativeAdoptionMiss, so the class stays out of bundles that never
 * hydrate, although every signal read can reach this function.
 */
export function nativeAdoptionMiss(
	scopeKey: string,
	nodeKey: string,
	read: 'value' | 'latest' | 'snapshot',
): NativeAdoptionMiss {
	return new nativeAdoptionMissClass!(scopeKey, nodeKey, read);
}

/** Hydration only, before it installs any resolver. */
export function supplyNativeAdoptionMiss(): void {
	nativeAdoptionMissClass = NativeAdoptionMiss;
}

export function getNativeAdoptionResolver(): NativeAdoptionResolver | null {
	return nativeAdoptionResolver;
}

/** The caller restores the previous resolver in a synchronous finally block. */
export function setNativeAdoptionResolver(
	resolver: NativeAdoptionResolver | null,
): NativeAdoptionResolver | null {
	const previous = nativeAdoptionResolver;
	nativeAdoptionResolver = resolver;
	setSignalMode(READ_ADOPTING, resolver !== null);
	return previous;
}

/** A historical read whose adoption lease just ended. */
export interface NativeReadRelease {
	readonly historical: NativeReadSource;
	/** A targeted binding holds its own live subscription, so its read is dropped, not moved. */
	readonly binding: boolean;
	/**
	 * When a live read would now present what the historical read did, the live
	 * source and revision that read would report; otherwise undefined. This may
	 * evaluate the live node, so only a subscriber that can move its read asks.
	 */
	successor(): { readonly live: NativeReadSource; readonly version: number } | undefined;
}

/**
 * Moves a renderer consumer's committed historical read to its unchanged live
 * successor and returns true, so adopting unchanged data renders nothing
 * again. Release notifies every subscriber this returns false for.
 */
export type NativeReadRebase = (notify: () => void, release: NativeReadRelease) => boolean;

/** Installed by hydration that adopts native reads; null keeps every release a notification. */
export let nativeReadRebase: NativeReadRebase | null = null;

export function registerNativeReadRebase(rebase: NativeReadRebase): void {
	nativeReadRebase = rebase;
}

export interface NativeBatchHooks {
	startBatch(): void;
	endBatch(): void;
	present(): void;
}

export let nativeBatchHooks: NativeBatchHooks | null = null;

/** Engine registration does not make either renderer import the graph package. */
export function registerNativeBatchHooks(hooks: NativeBatchHooks): void {
	nativeBatchHooks = hooks;
}

/** Return the exact engine pair so nested registration cannot unbalance a batch. */
export function beginNativeBatch(): NativeBatchHooks | null {
	const hooks = nativeBatchHooks;
	hooks?.startBatch();
	return hooks;
}

export function endNativeBatch(hooks: NativeBatchHooks | null): void {
	hooks?.endBatch();
}

export function presentNativeBatch(): void {
	markPresentDuringFlushUsed();
	nativeBatchHooks?.present();
}

export function runNativeBatch<T>(callback: () => T): T {
	const hooks = beginNativeBatch();
	try {
		return callback();
	} finally {
		endNativeBatch(hooks);
	}
}

/** Only DOM admission coalesces; graph publication remains synchronous. */
export let nativeProducerPublication = false;

/** Keep the context active through the graph batch's subscriber notifications. */
export function publishNativeProducer<T>(callback: () => T): T {
	markNativeProducerPublicationUsed();
	const previous = nativeProducerPublication;
	nativeProducerPublication = true;
	try {
		return runNativeBatch(callback);
	} finally {
		nativeProducerPublication = previous;
	}
}

/** Report the revision actually read, including reads that subsequently throw. */
export function reportNativeRead(source: NativeReadSource, version: number): void {
	nativeReadObserver?.(source, version);
}

export function getNativeReadObserver(): NativeReadObserver | null {
	return nativeReadObserver;
}

/** The caller restores the returned observer in a synchronous finally block. */
export function setNativeReadObserver(
	observer: NativeReadObserver | null,
): NativeReadObserver | null {
	const previous = nativeReadObserver;
	nativeReadObserver = observer;
	setSignalMode(READ_OBSERVED, observer !== null);
	return previous;
}

/**
 * Render/adoption purity is independent of dependency collection. Disabling
 * collection for a loader or snapshot must not permit it to write during a
 * render. Like the read observer, this guard must never span an async gap.
 */
export function beginNativeWriteGuard(): boolean {
	const previous = nativeWriteGuarded;
	nativeWriteGuarded = true;
	setSignalMode(WRITE_GUARDED, true);
	return previous;
}

export function endNativeWriteGuard(previous: boolean): void {
	nativeWriteGuarded = previous;
	setSignalMode(WRITE_GUARDED, previous);
}

export function isNativeWriteGuarded(): boolean {
	return nativeWriteGuarded;
}
