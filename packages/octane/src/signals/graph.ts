import { NodeMap, storeColdOnNode } from '#octane/signals/node-storage';
import { formatClientError } from '../error-codes.client.generated.js';
import {
	NATIVE_ADOPTION_ENABLED,
	PRESENT_DURING_FLUSH_USED,
	SIGNAL_EFFECTS_USED,
	SIGNAL_LEAN_COMPUTED_USED,
	SIGNAL_MAP_USED,
	SIGNAL_SCOPE_DERIVED_USED,
	SIGNAL_PENDING_USED,
	SIGNAL_STORED_STATE_USED as STORED_STATE_USED,
	SIGNAL_TRACKING_USED,
	SIGNAL_WATCHED_USED,
	markSignalEffectsUsed,
	markSignalLeanComputedUsed,
	markSignalScopeDerivedUsed,
	markSignalStoredStateUsed,
	markSignalTrackingUsed,
	markSignalWatchedUsed,
} from './signal-flags.js';
import { installRootSuspense } from '../rollback-flag.js';
import {
	candidateHooks,
	graphBridge,
	pendingHostRegistered,
	pendingSignals,
	pendingWorld,
	registerGraphBridge,
	withCommittedSignals,
	type CandidateContext,
	type GraphBridge,
	type PendingSlotLike,
} from './transition-state.js';
import {
	assertAlive,
	ScopeDisposedError,
	SignalCycleError,
	SignalFrameError,
	SignalIdleError,
	SignalWriteError,
} from './errors.js';
export { assertAlive } from './errors.js';
import {
	CHANGE_OBSERVED,
	READ_HISTORICAL,
	READ_OBSERVED,
	READS_SPECIAL,
	WRITE_GUARDED,
	WRITE_JOURNALED,
	REACTIVE_DIRTY,
	REACTIVE_MUTABLE,
	REACTIVE_NONE,
	REACTIVE_PENDING,
	REACTIVE_SLOW,
	REACTIVE_HAS_COLD,
	REACTIVE_FAILED,
	REACTIVE_QUEUED,
	REACTIVE_KEYLESS_CELL,
	REACTIVE_DETACHED,
	REACTIVE_CUSTOM_EQUALS,
	REACTIVE_SPECULATIVE,
	REACTIVE_EFFECT,
	REACTIVE_KEYLESS_COMPUTED,
	REACTIVE_OBSERVER,
	REACTIVE_VALUE_ONLY,
	REACTIVE_SIGNAL,
	REACTIVE_STORED_STATE,
	REACTIVE_HAS_PENDING,
	REACTIVE_UNREAD_THENABLE,
	REACTIVE_SCOPED_STATIC,
	REACTIVE_RECURSED,
	REACTIVE_RECURSED_CHECK,
	REACTIVE_WATCHING,
} from './graph-flags.js';
import {
	NATIVE_DOM_VALUE,
	forwardNativeTransitionConsumer,
	getNativeReadObserver,
	setSignalMode,
	signalMode,
	getNativeAdoptionResolver,
	isNativeAdoptionMiss,
	endNativeWriteGuard,
	isNativeWriteGuarded,
	nativeReadSerializer,
	reportNativeRead,
	setNativeAdoptionResolver,
	setNativeReadObserver,
	NATIVE_TRANSITION_CONSUMER,
	type NativeTransitionNotify,
	type NativeReadInspection,
	type NativeReadSource,
	type NativeReadSubscription,
	type NativeSerializedScope,
} from './read-protocol.js';
import {
	SIGNAL_BINDING_READ,
	SIGNAL_BINDING_SUBSCRIBE,
	SIGNAL_BINDING_RETIRED,
	SIGNAL_BINDING_IDENTITY,
	SIGNAL_HANDLE,
	type AdoptionFrame,
	type ConnectionState,
	type ScopeSeed,
	type SignalChange,
	type SignalChangeObserver,
	type SignalEquals,
	type SignalHandle,
	type SignalSnapshot,
	type SignalTraceEvent,
	type SignalTransaction,
	type WritableSignal,
} from './types.js';
import { isThenable } from './handle-protocol.js';

let changeObservers: Set<{ observer: SignalChangeObserver }> | undefined;
let changeReporter: typeof reportChange | null = null;
let reportingChange = false;

/** Observe metadata-only writes and committed changes without subscribing to or activating a signal. */
export function observeSignalChanges(observer: SignalChangeObserver): () => void {
	if (typeof observer !== 'function') throw new TypeError(formatClientError(165));
	changeReporter = reportChange;
	const subscription = { observer };
	(changeObservers ??= new Set()).add(subscription);
	setSignalMode(CHANGE_OBSERVED, true);
	return () => {
		changeObservers?.delete(subscription);
		if (changeObservers?.size === 0) {
			changeObservers = undefined;
			setSignalMode(CHANGE_OBSERVED, false);
		}
	};
}

function reportChange(signal: SignalHandle<unknown>, phase: 'write' | 'change'): void {
	if (reportingChange || changeObservers === undefined) return;
	reportingChange = true;
	try {
		for (const { observer } of changeObservers) {
			try {
				untrack(() => pure(() => observer(signal, phase)));
			} catch {
				// Diagnostics cannot interrupt signal evaluation or delivery.
			}
		}
	} finally {
		reportingChange = false;
	}
}

export interface GraphOwner {
	readonly scopeKey: string;
	readonly epoch: number;
	readonly retired: boolean;
	/** Optional document freeze barrier; ordinary owners never allocate one. */
	readonly readBarrier?: Promise<void> | undefined;
	readonly observers: Set<SignalObserver>;
	/** Keyless cells that gained a reader, whose readers retirement must reach. */
	heldCells: Set<PlainCell> | undefined;
	/** Cached single-element provenance set; lazily populated on first foreign read. */
	ownerSet?: ReadonlySet<GraphOwner> | undefined;
	readonly seedable: boolean;
	/** Trace events retained; zero when tracing is off. */
	readonly traceLimit: number;
	/** Holds a writable or asynchronous derived cell that new render inputs cannot re-select. */
	unkeyedState?: boolean;
	beginAdoption(seed: ScopeSeed): AdoptionFrame;
	trace(type: SignalTraceEvent['type'], node?: ScopedNode): void;
}

export interface CandidateProducer {
	dispose(): void;
	/** Rebind work to a later accepted declaration before its next evaluation. */
	refreshDeclaration?(): void;
	/** Explicit async reads complement the synchronous graph edges. */
	dependencies?(): Iterable<ScopedNode>;
	prepare():
		| { status: 'ready'; receipt: CandidateProducerReceipt }
		| { status: 'pending'; waiting: PromiseLike<unknown> }
		| { status: 'error'; error: unknown }
		| { status: 'invalid' };
}

export interface CandidateProducerReceipt {
	validate(): boolean;
	publish(): () => void;
	/** Canonical revisions are installed; transfer leases without evaluating readers. */
	accept?(): void;
}

export { CandidateUnsupportedError } from './transition-state.js';
export type { CandidateContext } from './transition-state.js';

export type SignalReadMode = 'value' | 'latest' | 'snapshot';

declare const __OCTANE_PROFILE_ENABLED__: boolean;

// Dependency graph algorithms adapted from Alien Signals 3.2.1 (MIT), Johnson Chu.
// Upstream: stackblitz/alien-signals@8734d386d925025d0e99419bd9161c17b112c5ee, src/system.ts.
// The package LICENSE includes the upstream copyright and permission notice.
interface ReactiveNode {
	deps?: Link | undefined;
	depsTail?: Link | undefined;
	subs?: Link | undefined;
	subsTail?: Link | undefined;
	flags: ReactiveFlags;
	_notify?(): void;
	_update?(): boolean;
	_propagate?(firstSub: Link, innerWrite: boolean): void;
}

interface Link {
	version: number;
	dep: ReactiveNode;
	sub: ReactiveNode;
	prevSub: Link | undefined;
	nextSub: Link | undefined;
	prevDep: Link | undefined;
	nextDep: Link | undefined;
}

type ReactiveFlags = number;

export interface NodeState<T = unknown> {
	readonly snapshot: SignalSnapshot<T>;
	readonly waiting?: PromiseLike<unknown> | undefined;
	readonly resolveWaiting?: () => void;
	/** Foreign lifetimes sampled by this result, independent of its current dependencies. */
	readonly owners?: ReadonlySet<GraphOwner>;
}

interface Wakeup {
	readonly promise: Promise<void>;
	settled: boolean;
	resolve(): void;
	/** The thenable the latest evaluation threw, if one did. */
	thrown?: object;
	/** The node waiting on that thenable, held only until the wait ends. */
	node?: ScopedNode | undefined;
}

type Work = ScopedNode | SignalObserver | (() => void);

let activeNode: ScopedNode | EffectNode | PlainComputed | undefined;
let activeOwners: Set<GraphOwner> | undefined;
let trackingCycle = 0;
let idleInputs: Set<ReactiveNode> | undefined;
let executionDepth = 0;
let pureDepth = 0;
let runningWatchHook = false;
/**
 * What a computation's reads leave in `activeOwners` when one presented a
 * node's state, whose activity may matter, and none had a foreign owner: so a
 * computation that read only plain values finishes with `activeOwners` unset.
 */
const STATE_READ: Set<GraphOwner> = /* @__PURE__ */ new Set();

/** Record that the computation being evaluated read a value of `owner`. */
function addOwner(owner: GraphOwner): void {
	// A keyless derived value or an effect belongs to no scope and keeps no provenance.
	if (activeNode!.owner === undefined) return;
	if (activeOwners === undefined || activeOwners === STATE_READ) {
		activeOwners = (owner.ownerSet ??= new Set([owner])) as Set<GraphOwner>;
		return;
	}
	if (activeOwners.has(owner)) return;
	// Size-1 sets are always shared owner singletons; copy on write when a second owner joins.
	if (activeOwners.size === 1) activeOwners = new Set(activeOwners);
	activeOwners.add(owner);
}
let batchDepth = 0;
let flushing = false;
/** While an owner retires: the one error state its nodes and their dependents present. */
let retirement: { readonly snapshot: ReturnType<typeof retiredSnapshot> } | undefined;
let historicalReader: ((node: ScopedNode, read: SignalReadMode) => NodeState | undefined) | null =
	null;
/**
 * The work the open batch delivers when it ends, in the order it was queued. A
 * node or observer holds its position (`queuedAt`), so it is queued once and
 * leaves in place; a slot whose work left is undefined.
 */
const queue: Array<Work | undefined> = [];
let queueIndex = 0;
let queueLength = 0;
/** The batch's effects, delivered after the rest of its work, in the order they were queued. */
const effectQueue: Array<EffectNode | undefined> = [];
let effectIndex = 0;
let effectLength = 0;
/** The notices of retiring owners still in the queue, so observers that share one queue it once. */
const queuedNotices = new Set<() => void>();
const settledThrown = new WeakSet<object>();
const retainedOwners = new WeakMap<ScopedNode, ReadonlySet<GraphOwner>>();
const retainedNodes = new WeakMap<GraphOwner, Set<ScopedNode>>();

// Reusable flat traversal stacks: zero per-depth { value, prev } heap allocations.
const propagateStack: Array<Link | undefined> = [];
let propagateStackTop = 0;
const checkStack: Array<Link | undefined> = [];
let checkStackTop = 0;

// Optional graph capability drivers. Hot per-node dispatch uses prototype
// methods (_notify, _update, _propagate, _run, _fresh, _refresh, _refreshObserver,
// _linkDetached, _reconnect, _disconnect) installed on each node class/prototype
// by its creator so unused machinery tree-shakes in both esbuild and Rollup while
// V8 TurboFan keeps hot call sites monomorphic and inlineable.
let watchDriver: {
	link(dep: ReactiveNode, sub: ReactiveNode): void;
	/** null releases an observer already marked speculative. */
	unlink(dep: ReactiveNode, sub: ReactiveNode | null): void;
	retire(node: PlainCell | PlainComputed): void;
} | null = null;
let journal: Journal | null = null;
let cellEquals: NodeMap<ScopedNode | PlainCell, SignalEquals<any>> | null = null;
let declarationViews: NodeMap<ScopedNode, DeclarationView> | null = null;

let plainDerivedUpdate: typeof updatePlain | null = null;
export function installPlainDerived(): void {
	if (plainDerivedUpdate !== null) return;
	markSignalScopeDerivedUsed();
	installDerivedGraph();
	plainDerivedUpdate = updatePlain;
	const prototype = ScopedNode.prototype;
	prototype._update = updateScopedPlain;
	prototype._fresh = freshPlain;
}

let derivedRefresh: typeof refreshDerived | null = null;
let derivedReleaseRetainedOwners: typeof releaseRetainedOwners | null = null;
let derivedRetainOwners: typeof retainOwners | null = null;
let derivedRevokeRetainedValues: typeof revokeRetainedValues | null = null;
let derivedRecordOwners: typeof recordOwners | null = null;
let derivedWithOwners: typeof withOwners | null = null;
let derivedSameOwners: typeof sameOwners | null = null;
let untrackActive: typeof runWithoutActive | null = null;
let derivedBridgePatch: (() => ((bridge: GraphBridge) => void) | null) | null = null;

function applyDerivedBridge(bridge: GraphBridge): void {
	bridge.propagate = propagate;
	bridge.shallowPropagate = shallowPropagate;
	bridge.releaseRetainedOwners = releaseRetainedOwners;
	bridge.retainOwners = retainOwners;
	bridge.declarationViewFork = declarationViewFork;
	bridge.isDeclarationView = isDeclarationView;
}

// Set when any non-value-only live ScopedNode can exist (derived/async cells,
// pending transition shadows, historical/seeded states, or publishNode).
// Writable-only bundles keep every live ScopedNode value-only and fold
// publishNode, commitState, sameState, isPlainReady, and releaseRetention away.
export function enableStoredStates(): void {
	markSignalStoredStateUsed();
}

function propagateScoped(this: ScopedNode, firstSub: Link, innerWrite: boolean): void {
	propagate(firstSub, innerWrite);
}

export function installDerivedGraph(): void {
	if (derivedRefresh !== null) return;
	markSignalStoredStateUsed();
	markSignalTrackingUsed();
	installRootSuspense();
	derivedRefresh = refreshDerived;
	derivedReleaseRetainedOwners = releaseRetainedOwners;
	derivedRetainOwners = retainOwners;
	derivedRevokeRetainedValues = revokeRetainedValues;
	derivedRecordOwners = recordOwners;
	derivedWithOwners = withOwners;
	derivedSameOwners = sameOwners;
	untrackActive = runWithoutActive;
	const prototype = ScopedNode.prototype;
	prototype._notify = notifyScoped;
	prototype._propagate = propagateScoped;
	if (prototype._update === undefined) prototype._update = updateScopedGeneral;
	derivedBridgePatch = () => (pendingHostRegistered ? applyDerivedBridge : null);
	if (pendingHostRegistered && graphBridge !== undefined) {
		applyDerivedBridge(graphBridge);
	}
}

export function stopScopeEffects(ring: EffectNode): void {
	if (SIGNAL_EFFECTS_USED) ring._stopRing();
}

// Below `derivedRefresh` so writable-only bundles fold ScopedNode queue access.
function enqueueNode(node: ScopedNode): void {
	if (!derivedRefresh) return;
	if (getNodeQueuedAt(node) !== 0) return;
	queue[queueLength] = node;
	setNodeQueuedAt(node, ++queueLength);
}

function dequeue(work: ScopedNode | SignalObserver): void {
	if (!(work.flags & REACTIVE_OBSERVER)) {
		if (!derivedRefresh) return;
		const node = work as ScopedNode;
		const at = getNodeQueuedAt(node);
		if (at === 0) return;
		queue[at - 1] = undefined;
		setNodeQueuedAt(node, 0);
		return;
	}
	const observer = work as SignalObserver;
	const at = observer.queuedAt;
	if (at === 0) return;
	queue[at - 1] = undefined;
	observer.queuedAt = 0;
}

function notifyScoped(this: ScopedNode): void {
	this.revision++;
	const wakeup = getNodeWakeup(this);
	if (wakeup !== undefined) {
		wakeup.resolve();
		setNodeWakeup(this, undefined);
	}
	if (retirement) retireState(this);
	this.owner.trace('invalidate', this);
	const attempt = getNodeInvalidateAttempt(this);
	if (attempt) {
		if (candidateHooks.defer) {
			queue[queueLength++] = () => {
				// An accepted read can already have replaced this producer.
				if (getNodeInvalidateAttempt(this) === attempt) attempt();
			};
		} else attempt();
		enqueueNode(this);
	} else if (this.kind === 'async') enqueueNode(this);
}

export interface SignalGraph {
	unlink: typeof unlink;
	propagate: typeof propagate;
	shallowPropagate: typeof shallowPropagate;
}

function linkDependency(dep: ReactiveNode, sub: ReactiveNode, version: number): void {
	const prevDep = sub.depsTail;
	if (prevDep !== undefined && prevDep.dep === dep) {
		return;
	}
	if (SIGNAL_LEAN_COMPUTED_USED && sub.flags & REACTIVE_DETACHED) {
		(sub as PlainComputed)._linkDetached(dep, prevDep);
		return;
	}
	const nextDep = prevDep !== undefined ? prevDep.nextDep : sub.deps;
	if (nextDep !== undefined && nextDep.dep === dep) {
		nextDep.version = version;
		sub.depsTail = nextDep;
		return;
	}
	const prevSub = dep.subsTail;
	if (prevSub !== undefined && prevSub.version === version && prevSub.sub === sub) {
		return;
	}
	addLink(dep, sub, version, prevDep, nextDep, prevSub);
}

/** Detached (idle keyless) dependency tracking kept out of linkDependency so the hot path inlines. */
function linkDetached(dep: ReactiveNode, sub: ReactiveNode, prevDep: Link | undefined): void {
	const version = (dep as ScopedNode).revision;
	if (idleInputs) {
		if (idleInputs.has(dep)) return;
		idleInputs.add(dep);
	}
	if (
		!(dep.flags & REACTIVE_KEYLESS_CELL) &&
		((dep.flags & (REACTIVE_DETACHED | REACTIVE_DIRTY | REACTIVE_PENDING)) !== REACTIVE_DETACHED ||
			(dep as PlainComputed).checkedAt !== inputVersion)
	)
		(sub as PlainComputed).checkedAt = -1;
	const nextDep = prevDep !== undefined ? prevDep.nextDep : sub.deps;
	if (nextDep !== undefined && nextDep.dep === dep) {
		nextDep.version = version;
		sub.depsTail = nextDep;
		return;
	}
	addLink(dep, sub, version, prevDep, nextDep, undefined);
}

/**
 * The edge linkDependency found nowhere: kept out of it, so the reuse checks every
 * tracked read makes stay small enough to inline into the read.
 */
function addLink(
	dep: ReactiveNode,
	sub: ReactiveNode,
	version: number,
	prevDep: Link | undefined,
	nextDep: Link | undefined,
	prevSub: Link | undefined,
): void {
	// With no subscriber tail to deduplicate repeated idle reads, index
	// consumed inputs only when the next dependency cannot be reused.
	if (SIGNAL_LEAN_COMPUTED_USED && prevDep && sub.flags & REACTIVE_DETACHED && !idleInputs) {
		idleInputs = new Set();
		for (let link: Link | undefined = prevDep; link; link = link.prevDep) idleInputs.add(link.dep);
		if (idleInputs.has(dep)) return;
		idleInputs.add(dep);
	}
	const newLink = (sub.depsTail = {
		version,
		dep,
		sub,
		prevDep,
		nextDep,
		prevSub,
		nextSub: undefined,
	});
	if (nextDep !== undefined) {
		nextDep.prevDep = newLink;
	}
	if (prevDep !== undefined) {
		prevDep.nextDep = newLink;
	} else {
		sub.deps = newLink;
	}
	if (SIGNAL_LEAN_COMPUTED_USED && sub.flags & REACTIVE_DETACHED) {
		newLink.prevSub = undefined;
		return;
	}
	if (SIGNAL_LEAN_COMPUTED_USED && dep.flags & REACTIVE_DETACHED)
		(dep as PlainComputed)._reconnect();
	attachLink(newLink, prevSub);
}

function attachLink(newLink: Link, prevSub: Link | undefined): void {
	const { dep, sub } = newLink;
	dep.subsTail = newLink;
	newLink.prevSub = prevSub;
	if (plainCellReady && !prevSub && dep.flags & REACTIVE_KEYLESS_CELL) {
		const cell = dep as PlainCell;
		(cell.owner.heldCells ??= new Set()).add(cell);
		if (SIGNAL_MAP_USED) cell._retain?.();
	}
	if (prevSub !== undefined) {
		prevSub.nextSub = newLink;
	} else {
		dep.subs = newLink;
	}
	// Last: a first observer's `watched` may write the node it starts.
	if (watchDriver) watchDriver.link(dep, sub);
}

function unlink(link: Link, sub = link.sub): Link | undefined {
	// The dependency's list lets go first, in a call that makes none of its own,
	// and `sub.deps` before any other call. An exhausted native stack can stop
	// any call, and a stop that runs again finds the link only through `sub.deps`.
	detachLink(link);
	const { dep, prevDep, nextDep } = link;
	if (nextDep !== undefined) {
		nextDep.prevDep = prevDep;
	} else {
		sub.depsTail = prevDep;
	}
	if (prevDep !== undefined) {
		prevDep.nextDep = nextDep;
	} else {
		sub.deps = nextDep;
	}
	detached(dep, sub);
	if (SIGNAL_LEAN_COMPUTED_USED && !dep.subs && (dep.flags & REACTIVE_KEYLESS_COMPUTED) !== 0)
		(dep as PlainComputed)._disconnect();
	return nextDep;
}

/** Takes the link out of its dependency's list. It makes no call, so the native stack cannot stop it partway. */
function detachLink(link: Link): void {
	const { dep, nextSub, prevSub } = link;
	if (nextSub !== undefined) {
		nextSub.prevSub = prevSub;
	} else {
		dep.subsTail = prevSub;
	}
	if (prevSub !== undefined) {
		prevSub.nextSub = nextSub;
	} else {
		// Scopes retain their producers independently of subscriber count.
		dep.subs = nextSub;
	}
}

/** What a dependency releases once `sub` no longer subscribes to it. */
function detached(dep: ReactiveNode, sub: ReactiveNode): void {
	if (plainCellReady && !dep.subs && dep.flags & REACTIVE_KEYLESS_CELL) {
		const cell = dep as PlainCell;
		cell.owner.heldCells?.delete(cell);
		if (SIGNAL_MAP_USED) cell._release?.();
	}
	if (watchDriver) watchDriver.unlink(dep, sub);
}

/** Finish obsolete dependencies while the computation still rejects recursive reads. */
function unlinkObsolete(node: ReactiveNode, first: Link): void {
	// Idle inputs have no reverse links or watch hooks to release.
	if (node.flags & REACTIVE_DETACHED) {
		if (node.depsTail) node.depsTail.nextDep = undefined;
		else {
			node.deps = undefined;
			node.flags &= ~REACTIVE_DETACHED;
		}
		return;
	}
	let obsolete: Link | undefined = first;
	try {
		do {
			obsolete = unlink(obsolete, node);
		} while (obsolete !== undefined);
	} catch (error) {
		node.flags &= ~REACTIVE_RECURSED_CHECK;
		throw error;
	}
}

function propagate(link: Link, innerWrite: boolean): void {
	let next = link.nextSub;
	const base = propagateStackTop;
	let top = base;
	try {
		do {
			const sub = link.sub;
			let flags = sub.flags;

			if (
				!(flags & (REACTIVE_RECURSED_CHECK | REACTIVE_RECURSED | REACTIVE_DIRTY | REACTIVE_PENDING))
			) {
				sub.flags = innerWrite
					? flags | (REACTIVE_PENDING | REACTIVE_RECURSED)
					: flags | REACTIVE_PENDING;
			} else if (!(flags & (REACTIVE_RECURSED_CHECK | REACTIVE_RECURSED))) {
				flags = REACTIVE_NONE;
			} else if (!(flags & REACTIVE_RECURSED_CHECK)) {
				sub.flags = (flags & ~REACTIVE_RECURSED) | REACTIVE_PENDING;
			} else if (!(flags & (REACTIVE_DIRTY | REACTIVE_PENDING)) && isValidLink(link, sub)) {
				sub.flags = flags | (REACTIVE_RECURSED | REACTIVE_PENDING);
				if (runningWatchHook && flags & REACTIVE_EFFECT) sub._notify!();
				flags &= REACTIVE_MUTABLE;
			} else {
				flags = REACTIVE_NONE;
			}

			if (flags & REACTIVE_WATCHING) {
				propagateStackTop = top;
				sub._notify!();
			}

			if (flags & REACTIVE_MUTABLE) {
				const subSubs = (sub as ReactiveNode).subs;
				if (subSubs !== undefined) {
					const nextSub = (link = subSubs).nextSub;
					if (nextSub !== undefined) {
						if (next !== undefined) propagateStack[top++] = next;
						next = nextSub;
					}
					continue;
				}
			}

			if ((link = next!) !== undefined) {
				next = link.nextSub;
				continue;
			}

			if (top > base) {
				link = propagateStack[--top]!;
				propagateStack[top] = undefined;
				next = link.nextSub;
				continue;
			}

			break;
		} while (true);
	} catch (error) {
		while (top > base) propagateStack[--top] = undefined;
		propagateStackTop = base;
		throw error;
	}
	propagateStackTop = base;
}

/**
 * Single-pass propagation for a committed write: direct subscribers of the
 * written node are marked DIRTY immediately (avoiding a second shallowPropagate
 * pass), and their descendants are marked PENDING via propagate().
 */
function propagateDirty(subs: Link, innerWrite: boolean): void {
	let direct: Link | undefined = subs;
	do {
		const directSub = direct.sub;
		const directFlags = directSub.flags;
		let recurse = false;

		if (
			!(
				directFlags &
				(REACTIVE_RECURSED_CHECK | REACTIVE_RECURSED | REACTIVE_DIRTY | REACTIVE_PENDING)
			)
		) {
			directSub.flags = innerWrite
				? directFlags | (REACTIVE_DIRTY | REACTIVE_RECURSED)
				: directFlags | REACTIVE_DIRTY;
			if (directFlags & REACTIVE_WATCHING) directSub._notify!();
			recurse = (directFlags & REACTIVE_MUTABLE) !== 0;
		} else if (!(directFlags & (REACTIVE_RECURSED_CHECK | REACTIVE_RECURSED))) {
			if (!(directFlags & REACTIVE_DIRTY)) {
				directSub.flags = directFlags | REACTIVE_DIRTY;
				if (directFlags & REACTIVE_WATCHING) directSub._notify!();
			}
		} else if (!(directFlags & REACTIVE_RECURSED_CHECK)) {
			directSub.flags = (directFlags & ~REACTIVE_RECURSED) | REACTIVE_DIRTY;
			if (directFlags & REACTIVE_WATCHING) directSub._notify!();
			recurse = (directFlags & REACTIVE_MUTABLE) !== 0;
		} else if (
			(derivedRefresh || SIGNAL_LEAN_COMPUTED_USED || SIGNAL_EFFECTS_USED) &&
			!(directFlags & (REACTIVE_DIRTY | REACTIVE_PENDING)) &&
			isValidLink(direct, directSub)
		) {
			directSub.flags = directFlags | (REACTIVE_RECURSED | REACTIVE_DIRTY);
			if (runningWatchHook && directFlags & REACTIVE_EFFECT) directSub._notify!();
			recurse = (directFlags & REACTIVE_MUTABLE) !== 0;
		} else if ((directFlags & (REACTIVE_PENDING | REACTIVE_DIRTY)) === REACTIVE_PENDING) {
			directSub.flags = directFlags | REACTIVE_DIRTY;
		}

		if ((derivedRefresh || SIGNAL_LEAN_COMPUTED_USED) && recurse) {
			const firstSub = directSub.subs;
			if (firstSub !== undefined) {
				// Fast path for a single non-mutable leaf subscriber (signal -> computed -> effect/observer):
				// marks it PENDING and notifies inline without entering propagate() per chain.
				if (firstSub.nextSub === undefined) {
					const leaf = firstSub.sub;
					const leafFlags = leaf.flags;
					if (
						!(
							leafFlags &
							(REACTIVE_MUTABLE |
								REACTIVE_RECURSED_CHECK |
								REACTIVE_RECURSED |
								REACTIVE_DIRTY |
								REACTIVE_PENDING)
						)
					) {
						leaf.flags = innerWrite
							? leafFlags | (REACTIVE_PENDING | REACTIVE_RECURSED)
							: leafFlags | REACTIVE_PENDING;
						if (leafFlags & REACTIVE_WATCHING) leaf._notify!();
						direct = direct.nextSub;
						continue;
					}
				}
				directSub._propagate!(firstSub, innerWrite);
			}
		}

		direct = direct.nextSub;
	} while (direct !== undefined);
}

function checkDirty(link: Link, sub: ReactiveNode): boolean {
	const base = checkStackTop;
	let top = base;
	let dirty = false;

	try {
		top: do {
			const dep = link.dep;
			const flags = dep.flags;

			if (sub.flags & REACTIVE_DIRTY) {
				dirty = true;
			} else if (
				(flags & (REACTIVE_MUTABLE | REACTIVE_DIRTY)) ===
				(REACTIVE_MUTABLE | REACTIVE_DIRTY)
			) {
				const subs = dep.subs!;
				checkStackTop = top;
				if (dep._update!()) {
					if (subs.nextSub !== undefined) {
						shallowPropagate(subs);
					}
					dirty = true;
				}
			} else if (
				(flags & (REACTIVE_MUTABLE | REACTIVE_PENDING)) ===
				(REACTIVE_MUTABLE | REACTIVE_PENDING)
			) {
				checkStack[top++] = link;
				link = dep.deps!;
				sub = dep;
				continue;
			}

			if (!dirty) {
				const nextDep = link.nextDep;
				if (nextDep !== undefined) {
					link = nextDep;
					continue;
				}
			}

			while (top > base) {
				link = checkStack[--top]!;
				checkStack[top] = undefined;
				if (dirty) {
					const subs = sub.subs!;
					checkStackTop = top;
					if (sub._update!()) {
						if (subs.nextSub !== undefined) {
							shallowPropagate(subs);
						}
						sub = link.sub;
						continue;
					}
					dirty = false;
				} else {
					sub.flags &= ~REACTIVE_PENDING;
				}
				sub = link.sub;
				const nextDep = link.nextDep;
				if (nextDep !== undefined) {
					link = nextDep;
					continue top;
				}
			}

			checkStackTop = base;
			return !!((dirty || sub.flags & REACTIVE_DIRTY) && sub.flags);
		} while (true);
	} catch (error) {
		while (top > base) checkStack[--top] = undefined;
		checkStackTop = base;
		throw error;
	}
}

function shallowPropagate(link: Link): void {
	do {
		const sub = link.sub;
		const flags = sub.flags;
		if ((flags & (REACTIVE_PENDING | REACTIVE_DIRTY)) === REACTIVE_PENDING) {
			sub.flags = flags | REACTIVE_DIRTY;
			if ((flags & (REACTIVE_WATCHING | REACTIVE_RECURSED_CHECK)) === REACTIVE_WATCHING) {
				sub._notify!();
			}
		}
	} while ((link = link.nextSub!) !== undefined);
}

function isValidLink(checkLink: Link, sub: ReactiveNode): boolean {
	let link = sub.depsTail;
	while (link !== undefined) {
		if (link === checkLink) {
			return true;
		}
		link = link.prevDep;
	}
	return false;
}

/** Whether a signal write in the current synchronous context would be rejected. */
export function isSignalReadOnly(): boolean {
	return (
		pureDepth !== 0 ||
		(activeNode !== undefined && (activeNode.flags & REACTIVE_KEYLESS_COMPUTED) !== 0) ||
		isNativeWriteGuarded()
	);
}

export function assertWritable(): void {
	if (isSignalReadOnly()) throw new SignalWriteError();
}

export function setHistoricalReader(
	read: ((node: ScopedNode, read: SignalReadMode) => NodeState | undefined) | undefined,
): typeof read {
	if (read !== undefined) markSignalStoredStateUsed();
	const previous = historicalReader ?? undefined;
	historicalReader = read ?? null;
	setSignalMode(READ_HISTORICAL, read !== undefined);
	return previous;
}

export function pure<T>(read: () => T): T {
	pureDepth++;
	try {
		return read();
	} finally {
		pureDepth--;
	}
}

function runWithoutActive<T>(run: () => T, guardKeyless: boolean): T {
	const previousNode = activeNode;
	// A keyless derived value's computation rejects writes by being the active node.
	const guard =
		guardKeyless &&
		previousNode !== undefined &&
		(previousNode.flags & REACTIVE_KEYLESS_COMPUTED) !== 0;
	if (guard) pureDepth++;
	activeNode = undefined;
	try {
		return run();
	} finally {
		activeNode = previousNode;
		if (guard) pureDepth--;
	}
}

/** Untracking never relaxes the separate computation/render write guard. */
export function untrack<T>(run: () => T): T {
	const previousObserver = setNativeReadObserver(null);
	try {
		return untrackActive ? untrackActive(run, true) : run();
	} finally {
		setNativeReadObserver(previousObserver);
	}
}

/** Cancellation callbacks observe committed state, even while a shadow evaluates. */
export function untrackCommitted<T>(run: () => T): T {
	return withCommittedSignals(() => untrack(run));
}

export function startSignalBatch(): void {
	batchDepth++;
}

export function endSignalBatch(): void {
	// Most batches queue nothing: a write nothing observes, or a read-only action.
	if (--batchDepth === 0 && (queueLength | effectLength) !== 0) flush();
}

/** Keep one journal address through nested writes, including rollback. */
export function afterSignalBatch(release: () => void): void {
	if (batchDepth) queue[queueLength++] = release;
	else release();
}

export function signalBatch<T>(run: () => T): T {
	startSignalBatch();
	try {
		return run();
	} finally {
		endSignalBatch();
	}
}

function flush(): void {
	if (flushing) return;
	flushing = true;
	// Delivery is untracked: nothing a subscriber reads becomes a dependency of the
	// computation or render, if any, whose batch ended here.
	const previousNode = SIGNAL_TRACKING_USED ? activeNode : undefined;
	const previousObserver = signalMode & READ_OBSERVED ? setNativeReadObserver(null) : null;
	if (SIGNAL_TRACKING_USED) activeNode = undefined;
	let firstError: unknown;
	let failed = false;
	try {
		// One failing delivery does not stop the rest: the drain resumes after it.
		while (true) {
			try {
				drain();
				break;
			} catch (error) {
				if (!failed) firstError = error;
				failed = true;
			}
		}
	} finally {
		flushing = false;
		queueIndex = queueLength = effectIndex = effectLength = 0;
		if (SIGNAL_TRACKING_USED) activeNode = previousNode;
		if (previousObserver !== null) setNativeReadObserver(previousObserver);
	}
	if (failed) throw firstError;
}

/**
 * Deliver the queue in order, then each effect, which the effects' own queue keeps
 * monomorphic; work either queues meanwhile joins the same pass.
 */
function drain(): void {
	while (true) {
		while (queueIndex < queueLength) {
			const work = queue[queueIndex];
			queue[queueIndex++] = undefined;
			if (work === undefined) continue;
			if (typeof work === 'function') {
				// A notice that ran can be queued again, as any other work can.
				if (queuedNotices.size !== 0) queuedNotices.delete(work);
				work();
			} else if (work.flags & REACTIVE_OBSERVER) {
				(work as SignalObserver).queuedAt = 0;
				runObserver(work as SignalObserver);
			} else if (derivedRefresh) {
				setNodeQueuedAt(work as ScopedNode, 0);
				if (!(work as ScopedNode).owner.retired) derivedRefresh(work as ScopedNode);
			}
		}
		if (!SIGNAL_EFFECTS_USED || effectIndex === effectLength) return;
		while (effectIndex < effectLength && queueIndex === queueLength) {
			const effect = effectQueue[effectIndex]!;
			effectQueue[effectIndex++] = undefined;
			effect._run();
		}
	}
}

/**
 * Deliver the queued presentation (native) observers now, ahead of the rest of
 * the batch: a promoted transition updates its DOM bindings before any public
 * subscriber hears of it (pending.ts).
 */
function presentQueued(promoting: boolean): void {
	let firstError: unknown;
	let failed = false;
	untrack(() => {
		for (let at = queueIndex; at < queueLength; at++) {
			const work = queue[at];
			if (!(work instanceof SignalObserver) || !work.native) continue;
			// Leave render subscriptions in the batch until the commit accepts
			// their pending reads. Acceptance releases the old subscription, so
			// a reader that already rendered this value won't render it twice.
			if (
				promoting &&
				(work.notify as NativeTransitionNotify | undefined)?.[NATIVE_TRANSITION_CONSUMER]
			)
				continue;
			dequeue(work);
			try {
				runObserver(work);
			} catch (error) {
				if (!failed) firstError = error;
				failed = true;
			}
		}
	});
	if (failed) throw firstError;
}

/**
 * A subscriber the graph is still delivering can dispatch an event, whose batch
 * then closes without a flush: flush never recurses into subscribers. Before
 * that event restores a controlled field, its presentation observers run, so
 * the renders its writes caused are admitted first. Public subscribers still
 * wait for the outer flush.
 */
export function presentDuringFlush(): void {
	if (PRESENT_DURING_FLUSH_USED && flushing && batchDepth === 0) presentQueued(false);
}

export function readyState<T>(
	value: T,
	activity?: {
		refreshing?: boolean | undefined;
		connection?: ConnectionState | undefined;
		complete?: boolean;
		requestKey?: string | undefined;
	},
): NodeState<T> {
	const refreshing = activity?.refreshing ?? false;
	const connection = activity?.connection ?? 'none';
	const complete = activity?.complete ?? true;
	const requestKey = activity?.requestKey;
	return {
		snapshot:
			requestKey === undefined
				? { status: 'ready', value, refreshing, connection, complete }
				: { status: 'ready', value, refreshing, connection, complete, requestKey },
	};
}

export function errorState(
	error: unknown,
	connection: ConnectionState = 'none',
	requestKey?: string,
): NodeState<never> {
	return {
		snapshot: {
			status: 'error',
			error,
			refreshing: false,
			connection,
			complete: false,
			...(requestKey === undefined ? {} : { requestKey }),
		},
	};
}

/**
 * The error snapshot the nodes of a retired owner present. A read of one of
 * those nodes is refused before it reaches its state, so most are never looked
 * at, and an Error captures a stack: the error is built when first read.
 */
function retiredSnapshot(scopeKey: string) {
	let error: ScopeDisposedError | undefined;
	return {
		status: 'error' as const,
		refreshing: false,
		connection: 'none' as const,
		complete: false,
		get error(): ScopeDisposedError {
			return (error ??= new ScopeDisposedError(scopeKey));
		},
	};
}

export function pendingState(
	waiting: PromiseLike<unknown>,
	connection: ConnectionState = 'none',
	requestKey?: string,
	resolveWaiting?: () => void,
): NodeState<never> {
	return {
		snapshot: {
			status: 'pending',
			refreshing: false,
			connection,
			complete: false,
			...(requestKey === undefined ? {} : { requestKey }),
		},
		waiting,
		...(resolveWaiting ? { resolveWaiting } : {}),
	};
}

export function idleState(): NodeState<never> {
	return {
		snapshot: {
			status: 'idle',
			refreshing: false,
			connection: 'none',
			complete: false,
		},
	};
}

function sameOwners(a: NodeState, b: NodeState): boolean {
	if (a.owners === b.owners) return true;
	if ((a.owners?.size ?? 0) !== (b.owners?.size ?? 0)) return false;
	if (a.owners) for (const owner of a.owners) if (!b.owners?.has(owner)) return false;
	return true;
}

export function sameState(a: NodeState | undefined, b: NodeState): boolean {
	if (!a) return false;
	const left = a.snapshot;
	const right = b.snapshot;
	if (
		left.status !== right.status ||
		left.refreshing !== right.refreshing ||
		left.connection !== right.connection ||
		left.complete !== right.complete ||
		left.requestKey !== right.requestKey
	) {
		return false;
	}
	const same =
		left.status === 'ready' && right.status === 'ready'
			? Object.is(left.value, right.value)
			: left.status === 'error' && right.status === 'error'
				? Object.is(left.error, right.error)
				: a.waiting === b.waiting;
	return same && (!derivedSameOwners || derivedSameOwners(a, b));
}

function withOwners<T>(
	state: NodeState<T>,
	owners: ReadonlySet<GraphOwner> | undefined,
): NodeState<T> {
	return owners?.size ? { ...state, owners } : state;
}

function recordOwners(node: ScopedNode, state: NodeState): void {
	const consumer = activeNode;
	if (!consumer) return;
	if (node.owner !== consumer.owner) addOwner(node.owner);
	if (state.owners) {
		for (const owner of state.owners) {
			if (owner !== consumer.owner) addOwner(owner);
		}
	}
}

function releaseRetainedOwners(node: ScopedNode): void {
	const owners = retainedOwners.get(node);
	if (!owners) return;
	retainedOwners.delete(node);
	for (const owner of owners) {
		const nodes = retainedNodes.get(owner);
		nodes?.delete(node);
		if (!nodes?.size) retainedNodes.delete(owner);
	}
}

export function releaseRetention(node: ScopedNode): void {
	if (derivedReleaseRetainedOwners && getNodeLastState(node)?.owners)
		derivedReleaseRetainedOwners(node);
	setNodeLastState(node, undefined);
	node.last = undefined;
	node.hasLast = false;
}

/**
 * Settle a node's waiter, then present the retirement, to be read again, and
 * retain nothing. Disposal runs this for every node, so it never builds a
 * value-only node's state only to replace it: once built, that state is plain
 * and ready, with no waiter and no owners.
 */
function retireState(node: ScopedNode): void {
	getStoredState(node)?.resolveWaiting?.();
	node.valueOnly = false;
	node.flags = (node.flags & ~REACTIVE_VALUE_ONLY) | REACTIVE_DIRTY;
	setStoredState(node, retirement);
	releaseRetention(node);
}

function retainOwners(node: ScopedNode): void {
	const owners = getNodeLastState(node)?.owners;
	if (!owners || retainedOwners.get(node) === owners) return;
	releaseRetainedOwners(node);
	retainedOwners.set(node, owners);
	for (const owner of owners) {
		let nodes = retainedNodes.get(owner);
		if (!nodes) retainedNodes.set(owner, (nodes = new Set()));
		nodes.add(node);
	}
}

function revokeRetainedValues(owner: GraphOwner): void {
	const nodes = retainedNodes.get(owner);
	if (!nodes) return;
	for (const node of nodes) {
		const origins = getNodeState(node)?.owners;
		let surviving: Set<GraphOwner> | undefined;
		if (origins) {
			for (const origin of origins) {
				if (!origin.retired) (surviving ??= new Set()).add(origin);
			}
		}
		// This state stays readable on a live node, so it is an ordinary error state.
		commitState(node, withOwners(errorState(retirement!.snapshot.error), surviving));
		if (node.subs) propagateDirty(node.subs, executionDepth !== 0);
	}
	retainedNodes.delete(owner);
}

function createWakeup(): Wakeup {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	const wakeup: Wakeup = {
		promise,
		settled: false,
		resolve() {
			wakeup.node = undefined;
			if (wakeup.settled) return;
			wakeup.settled = true;
			resolve();
		},
	};
	return wakeup;
}

/**
 * A pending read's waiting promise settles once its value may have changed, and
 * its readers then read it again. A computation's thrown thenable settling is
 * such a change, so the node waiting on it evaluates again rather than present
 * the same pending read with a waiting promise that has already settled.
 */
function settleThrown(wakeup: Wakeup, thrown: object): void {
	settledThrown.add(thrown);
	// A later evaluation waits on another thenable.
	if (wakeup.thrown !== thrown) return;
	const node = wakeup.node;
	if (node === undefined) wakeup.resolve();
	else signalBatch(() => invalidateNode(node));
}

/** A node's rarely held parts (see ScopedNode.#cold). One class, so every node's side object shares a shape. */
class ColdState<T> {
	declare storedState: NodeState<T> | undefined;
	declare storedLastState: NodeState<T> | undefined;
	declare queuedAt: number;
	declare invalidateAttempt: (() => void) | undefined;
	declare wakeup: Wakeup | undefined;
	declare nativeSource: NativeReadSource | undefined;
	declare nativeLatestSource: NativeReadSource | undefined;
	declare nativeSnapshotSource: NativeReadSource | undefined;
	declare retryRequest: ((options?: { pending?: boolean }) => void) | undefined;
	declare pending: PendingSlotLike | undefined;

	constructor() {
		this.storedState = undefined;
		this.storedLastState = undefined;
		this.queuedAt = 0;
		this.invalidateAttempt = undefined;
		this.wakeup = undefined;
		this.nativeSource = undefined;
		this.nativeLatestSource = undefined;
		this.nativeSnapshotSource = undefined;
		this.retryRequest = undefined;
		this.pending = undefined;
	}
}

// Downleveling #cold to a WeakMap would retain a node through its read channels.
// The native build keeps the private brand but stores cold values on the node.
const nodeCold = storeColdOnNode ? /* @__PURE__ */ new NodeMap<ScopedNode, ColdState<any>>() : null;

export class ScopedNode<T = any> implements SignalHandle<T>, ReactiveNode {
	/** Recognize a native node without observing an arbitrary imported value. */
	static hasNativeBrand(value: object): value is ScopedNode {
		return #cold in value;
	}

	/** A branded node's transition slot, read without running a getter. */
	static pendingSlotOf(node: ScopedNode): PendingSlotLike | undefined {
		return ScopedNode.coldOf(node)?.pending;
	}

	/** A branded node's stored state, read without running a getter. */
	static storedStateOf(node: ScopedNode): NodeState | undefined {
		return ScopedNode.coldOf(node)?.storedState;
	}

	/**
	 * Whether the cell's own `equals` finds two values Object.is told apart
	 * equal. Such a write keeps the previous value and notifies no one.
	 */
	isEqual(previous: T, next: T): boolean {
		// setEquals marks every cell it gives one REACTIVE_SLOW.
		const equals = cellEquals && this.flags & REACTIVE_SLOW ? cellEquals.get(this) : undefined;
		return equals !== undefined && !restoring && untrack(() => equals(previous, next));
	}

	declare readonly [SIGNAL_HANDLE]: true;
	declare flags: ReactiveFlags;
	declare subs: ReactiveNode['subs'];
	declare subsTail: ReactiveNode['subsTail'];
	declare deps: ReactiveNode['deps'];
	declare depsTail: ReactiveNode['depsTail'];
	declare revision: number;
	declare last: T | undefined;
	/**
	 * A node whose state is plain and ready is value-only: a writable cell, or a
	 * computation whose result has no dependency activity or foreign owners.
	 * `last` holds its value, and its current state, which is also its retained
	 * state, is the plain ready state of that value. Writes, plain results and
	 * value reads never build that state; `state` and `lastState` build it once
	 * on demand. Assigning either stores explicit states, as a pending, failed
	 * or async node holds, so assign them before changing `last`.
	 */
	declare valueOnly: boolean;
	declare hasLast: boolean;
	declare readonly owner: GraphOwner;
	declare readonly key: string;
	declare readonly kind: 'signal' | 'derived' | 'async';
	declare compute: ((target: ScopedNode<T>) => NodeState<T>) | undefined;
	/**
	 * The synchronous computation behind `compute`, when `compute` only runs it
	 * and presents its result (derivedState). `updatePlain` calls it directly.
	 */
	declare plain: (() => T) | undefined;
	/**
	 * What only some nodes hold (stored states, a waiter, native read channels,
	 * a transition slot, a queue position), allocated on the first such value.
	 * A plain cell or computation never has one, which keeps it small. It is
	 * also the brand `hasNativeBrand` tests.
	 */
	#cold: ColdState<T> | undefined;

	/** Read cold storage without allocating or installing a private-method brand on instances. */
	static coldOf<T>(node: ScopedNode<T>): ColdState<T> | undefined {
		return nodeCold ? nodeCold.get(node) : node.#cold;
	}

	/** Allocate cold storage on demand without installing a private-method brand on instances. */
	static warmCold<T>(node: ScopedNode<T>): ColdState<T> {
		node.flags |= REACTIVE_HAS_COLD;
		if (nodeCold) {
			let cold = nodeCold.get(node);
			if (cold === undefined) nodeCold.set(node, (cold = new ColdState<T>()));
			return cold;
		}
		return node.#cold ?? (node.#cold = new ColdState<T>());
	}

	declare _notify?: () => void;
	declare _update?: () => boolean;
	declare _propagate?: (firstSub: Link, innerWrite: boolean) => void;
	declare _fresh?: () => boolean;

	/** Whether the node is being computed; RECURSED_CHECK marks exactly that span. */
	get evaluating(): boolean {
		return (this.flags & REACTIVE_RECURSED_CHECK) !== 0;
	}

	/** Installed on the prototype by query bindings (setNodeRetryRequest). */
	declare retry: (options?: { pending?: boolean }) => void;

	/** This node's native read channel for `read`, created on first use. */
	nativeReadSource(read: SignalReadMode): NativeReadSource {
		const cold = ScopedNode.warmCold(this);
		if (read === 'value') return (cold.nativeSource ??= createNativeSource(this, read));
		if (read === 'latest') return (cold.nativeLatestSource ??= createNativeSource(this, read));
		return (cold.nativeSnapshotSource ??= createNativeSource(this, read));
	}

	constructor(owner: GraphOwner, key: string, kind: 'signal' | 'derived' | 'async') {
		this.#cold = undefined;
		this.flags =
			REACTIVE_MUTABLE |
			REACTIVE_WATCHING |
			REACTIVE_DIRTY |
			(kind === 'signal' ? REACTIVE_SIGNAL : 0) |
			(owner.traceLimit !== 0 ? REACTIVE_SLOW : 0);
		this.subs = undefined;
		this.subsTail = undefined;
		this.deps = undefined;
		this.depsTail = undefined;
		this.revision = 0;
		this.last = undefined;
		this.valueOnly = false;
		this.hasLast = false;
		(this as { owner: GraphOwner }).owner = owner;
		(this as { key: string }).key = key;
		(this as { kind: 'signal' | 'derived' | 'async' }).kind = kind;
		this.compute = undefined;
		this.plain = undefined;
	}

	get(): T {
		return readValue(this);
	}

	declare [SIGNAL_BINDING_READ]: () => T;
	declare [SIGNAL_BINDING_SUBSCRIBE]: (
		notify: () => void,
		onRetire?: () => void,
		speculative?: boolean,
	) => NativeReadSubscription;
	declare [SIGNAL_BINDING_RETIRED]: () => boolean;
	declare [SIGNAL_BINDING_IDENTITY]: () => { scope: 'instance'; nodeKey: string };
	declare [NATIVE_DOM_VALUE]: () => T;

	set(value: T | ((previous: T) => T)): void {
		// The common write, in the shape of alien-signals': a value, not an updater,
		// for a current cell of a live, untraced owner, outside any computation, guard
		// or transition. It changes nothing but the value and what depends on it.
		if (
			(signalMode & (WRITE_GUARDED | WRITE_JOURNALED | CHANGE_OBSERVED)) === 0 &&
			pureDepth === 0 &&
			(activeNode === undefined || (activeNode.flags & REACTIVE_KEYLESS_COMPUTED) === 0) &&
			(this.flags &
				(REACTIVE_SIGNAL |
					REACTIVE_VALUE_ONLY |
					REACTIVE_DIRTY |
					REACTIVE_PENDING |
					REACTIVE_SLOW |
					REACTIVE_HAS_PENDING)) ===
				(REACTIVE_SIGNAL | REACTIVE_VALUE_ONLY) &&
			typeof value !== 'function' &&
			(!pendingSignals || pendingSignals.batch() === null)
		) {
			if (
				!(this.last === value
					? value !== 0 || 1 / (this.last as number) === 1 / (value as number)
					: value !== value && this.last !== this.last)
			) {
				storeValue(this, value);
				const subs = this.subs;
				if (subs !== undefined) {
					batchDepth++;
					try {
						propagateDirty(subs, executionDepth !== 0);
					} finally {
						batchDepth--;
					}
				}
			}
			if (batchDepth === 0 && (queueLength | effectLength) !== 0) flush();
			return;
		}
		assertAlive(this.owner);
		assertWritable();
		if (this.kind !== 'signal') throw new TypeError(formatClientError(164));
		if (changeReporter && signalMode & CHANGE_OBSERVED) changeReporter(this, 'write');
		const pending = pendingSignals;
		if (pending) {
			const batch = pending.batch();
			if (batch !== null) {
				pending.write(this, value, batch);
				return;
			}
		}
		startSignalBatch();
		try {
			refresh(this);
			const previous =
				STORED_STATE_USED && !this.valueOnly
					? strictValue(getNodeState(this)!, this.key)
					: (this.last as T);
			const next =
				typeof value === 'function'
					? untrack(() => pure(() => (value as (previous: T) => T)(previous)))
					: value;
			if (!Object.is(previous, next) && !this.isEqual(previous, next)) {
				if (journal && !journal.has(this)) journal.add(this, previous);
				writeValue(this, next);
				if (changeReporter && signalMode & CHANGE_OBSERVED) changeReporter(this, 'change');
				this.owner.trace('write', this);
			}
			// A pending transition value re-applies the update on top, even an
			// update that leaves committed state equal. A transaction records the
			// pending value first, and its rollback puts that back rather than
			// rebasing again.
			const slot = pending ? ScopedNode.pendingSlotOf(this) : undefined;
			if (slot !== undefined && restoring !== ROLLING_BACK) {
				if (journal && !journal.has(slot))
					journal.add(slot, strictValue(refreshNode(slot.shadow!), this.key));
				pending!.rebase(this, value);
			}
		} finally {
			endSignalBatch();
		}
	}

	latest(): T | undefined;
	latest<F>(fallback: F): T | F;
	latest<F>(fallback?: F): T | F | undefined {
		if (!STORED_STATE_USED && !NATIVE_ADOPTION_ENABLED) {
			refresh(this);
			trackRead(this, 'latest');
			return this.last as T;
		}
		const state = readNode(this, 'latest');
		if (state.snapshot.status === 'ready') return state.snapshot.value;
		if (
			state.snapshot.status === 'error' &&
			(state.snapshot.error instanceof ScopeDisposedError ||
				state.snapshot.error instanceof SignalFrameError ||
				isNativeAdoptionMiss(state.snapshot.error))
		) {
			throw state.snapshot.error;
		}
		return fallback;
	}

	snapshot(): SignalSnapshot<T> {
		// Internal state is replaced, never mutated. Freeze only when exposed;
		// ordinary value reads and dependency checks need no public snapshot work.
		if (!STORED_STATE_USED && !NATIVE_ADOPTION_ENABLED) {
			refresh(this);
			trackRead(this, 'snapshot');
			return Object.freeze({
				status: 'ready',
				value: this.last as T,
				refreshing: false,
				connection: 'none',
				complete: true,
			});
		}
		return Object.freeze(readNode(this, 'snapshot').snapshot);
	}

	subscribe(notify: () => void): () => void {
		assertAlive(this.owner);
		assertWritable();
		if (typeof notify !== 'function') throw new TypeError(formatClientError(165));
		return attachObserver(this, notify, false);
	}
}

// Standalone cold-state helpers so writable-only bundles tree-shake unused
// derived, query, wakeup, and transition fields off ScopedNode.prototype, while
// reading through `keyed.Node` so keyless-only bundles still drop ScopedNode.
function coldOf<T>(node: ScopedNode<T>): ColdState<T> | undefined {
	return node.flags & REACTIVE_HAS_COLD ? keyed!.Node.coldOf(node) : undefined;
}
function warmCold<T>(node: ScopedNode<T>): ColdState<T> {
	return keyed!.Node.warmCold(node);
}
function buildNodeState<T>(node: ScopedNode<T>): void {
	if (!STORED_STATE_USED && !NATIVE_ADOPTION_ENABLED) return;
	const cold = warmCold(node);
	cold.storedState = cold.storedLastState = readyState(node.last as T);
	node.flags |= REACTIVE_STORED_STATE;
}

/** Leave value-only: the built states become ordinary stored states. */
function storeNodeStates<T>(node: ScopedNode<T>): void {
	if (coldOf(node)?.storedState === undefined) buildNodeState(node);
	node.valueOnly = false;
	node.flags &= ~REACTIVE_VALUE_ONLY;
}

export function getNodeState<T>(node: ScopedNode<T>): NodeState<T> | undefined {
	if (node.valueOnly && coldOf(node)?.storedState === undefined) buildNodeState(node);
	const stored = coldOf(node)?.storedState;
	if (stored !== undefined) return stored;
	return node.owner.retired
		? ({ snapshot: retiredSnapshot(node.owner.scopeKey) } as unknown as NodeState<T>)
		: undefined;
}

export function setNodeState<T>(node: ScopedNode<T>, state: NodeState<T> | undefined): void {
	if (node.valueOnly) storeNodeStates(node);
	setStoredState(node, state);
}

export function getNodeLastState<T>(node: ScopedNode<T>): NodeState<T> | undefined {
	return node.valueOnly ? getNodeState(node) : coldOf(node)?.storedLastState;
}

export function setNodeLastState<T>(node: ScopedNode<T>, state: NodeState<T> | undefined): void {
	if (node.valueOnly) storeNodeStates(node);
	setStoredLastState(node, state);
}

/** Tear down cold state during owner retirement without allocating one for plain nodes. */
function retireNodeCold(node: ScopedNode): void {
	const cold = coldOf(node);
	if (cold === undefined) return;
	if (pendingSignals && cold.pending !== undefined) pendingSignals.drop(cold.pending);
	if (derivedRefresh) {
		if (cold.queuedAt !== 0) dequeue(node);
		const wakeup = cold.wakeup;
		if (wakeup !== undefined) {
			wakeup.resolve();
			cold.wakeup = undefined;
		}
		cold.storedState?.resolveWaiting?.();
		if (derivedReleaseRetainedOwners && cold.storedLastState?.owners)
			derivedReleaseRetainedOwners(node);
		cold.invalidateAttempt = undefined;
		cold.retryRequest = undefined;
	}
	cold.storedState = undefined;
	cold.storedLastState = undefined;
}

function retryNode(this: ScopedNode, options?: { pending?: boolean }): void {
	assertAlive(this.owner);
	const retryRequest = coldOf(this)?.retryRequest;
	if (retryRequest === undefined) throw new TypeError(formatClientError(163));
	retryRequest(options);
}

function getStoredState<T>(node: ScopedNode<T>): NodeState<T> | undefined {
	return coldOf(node)?.storedState;
}
function setStoredState<T>(node: ScopedNode<T>, state: NodeState<T> | undefined): void {
	if (state !== undefined) {
		warmCold(node).storedState = state;
		node.flags |= REACTIVE_STORED_STATE;
	} else {
		const cold = coldOf(node);
		if (cold !== undefined) {
			cold.storedState = undefined;
			if (cold.storedLastState === undefined) node.flags &= ~REACTIVE_STORED_STATE;
		}
	}
}
function getStoredLastState<T>(node: ScopedNode<T>): NodeState<T> | undefined {
	return coldOf(node)?.storedLastState;
}
function setStoredLastState<T>(node: ScopedNode<T>, state: NodeState<T> | undefined): void {
	if (state !== undefined) {
		warmCold(node).storedLastState = state;
		node.flags |= REACTIVE_STORED_STATE;
	} else {
		const cold = coldOf(node);
		if (cold !== undefined) {
			cold.storedLastState = undefined;
			if (cold.storedState === undefined) node.flags &= ~REACTIVE_STORED_STATE;
		}
	}
}
function dropStoredStates(node: ScopedNode): void {
	const cold = coldOf(node);
	if (cold !== undefined) cold.storedState = cold.storedLastState = undefined;
	node.flags &= ~REACTIVE_STORED_STATE;
}
function getNodeQueuedAt(node: ScopedNode): number {
	return coldOf(node)?.queuedAt ?? 0;
}
function setNodeQueuedAt(node: ScopedNode, at: number): void {
	if (at !== 0) warmCold(node).queuedAt = at;
	else {
		const cold = coldOf(node);
		if (cold !== undefined) cold.queuedAt = 0;
	}
}
function getNodeInvalidateAttempt(node: ScopedNode): (() => void) | undefined {
	return coldOf(node)?.invalidateAttempt;
}
export function setNodeInvalidateAttempt(
	node: ScopedNode,
	invalidate: (() => void) | undefined,
): void {
	if (invalidate !== undefined) warmCold(node).invalidateAttempt = invalidate;
	else {
		const cold = coldOf(node);
		if (cold !== undefined) cold.invalidateAttempt = undefined;
	}
}
function getNodeWakeup(node: ScopedNode): Wakeup | undefined {
	return coldOf(node)?.wakeup;
}
function setNodeWakeup(node: ScopedNode, wakeup: Wakeup | undefined): void {
	if (wakeup !== undefined) warmCold(node).wakeup = wakeup;
	else {
		const cold = coldOf(node);
		if (cold !== undefined) cold.wakeup = undefined;
	}
}
export function setNodeRetryRequest(
	node: ScopedNode,
	retry: ((options?: { pending?: boolean }) => void) | undefined,
): void {
	if (retry !== undefined) {
		if (keyed && keyed.Node.prototype.retry === undefined) keyed.Node.prototype.retry = retryNode;
		warmCold(node).retryRequest = retry;
	} else {
		const cold = coldOf(node);
		if (cold !== undefined) cold.retryRequest = undefined;
	}
}

// Capture these alongside the class, before a caller can replace a public
// read and later load a separately compiled hydration consumer.
export const hasScopedNodeBrand = /* @__PURE__ */ (() => ScopedNode.hasNativeBrand)();
export const originalScopedNodeGet = /* @__PURE__ */ (() => ScopedNode.prototype.get)();
export const scopedNodePendingSlot = /* @__PURE__ */ (() => ScopedNode.pendingSlotOf)();
export const scopedNodeStoredState = /* @__PURE__ */ (() => ScopedNode.storedStateOf)();

/** Inspect only cached metadata; never refresh a dormant or invalidated node. */
export function inspectNativeNode(node: ScopedNode, read: SignalReadMode): NativeReadInspection {
	const dependencies: { scopeKey: string; key: string }[] = [];
	for (let link = node.deps; link; link = link.nextDep) {
		if (link.dep instanceof ScopedNode) {
			dependencies.push({ scopeKey: link.dep.owner.scopeKey, key: link.dep.key });
		}
	}
	const state = getNodeState(node);
	return {
		scopeKey: node.owner.scopeKey,
		key: node.key,
		read,
		kind: node.kind,
		status: state?.snapshot.status ?? 'unevaluated',
		revision: node.revision,
		epoch: node.owner.epoch,
		retired: node.owner.retired,
		historical: false,
		retained: node.hasLast,
		refreshing: state?.snapshot.refreshing ?? false,
		connection: state?.snapshot.connection ?? 'none',
		complete: state?.snapshot.complete ?? false,
		dependencies,
	};
}

function createNativeSource(node: ScopedNode, read: SignalReadMode): NativeReadSource {
	if (pendingSignals) {
		const pending = keyed!.Node.pendingSlotOf(node);
		if (pending !== undefined && pending.shadow === node) return pendingSignals.source(node, read);
	}
	return new GraphReadSource(node, read, declarationViews ? declarationViews.get(node) : undefined);
}

/**
 * A node's native read channel for one read mode (ScopedNode.nativeReadSource).
 * A declaration view's channel forwards to its canonical cell's once promoted,
 * so witnesses taken during the render stay valid. The view and its canonical
 * cell share one owner.
 */
class GraphReadSource implements NativeReadSource {
	/** DevTools metadata, installed on the prototype only in profiling builds. */
	declare inspect?: () => NativeReadInspection;

	constructor(
		readonly node: ScopedNode,
		readonly read: SignalReadMode,
		readonly view: DeclarationView | undefined,
	) {}

	/** Private proof used only by an opted native projection observer. */
	__matchesNativeDomHandle(handle: unknown): boolean {
		return (
			this.read === 'value' &&
			this.view === undefined &&
			handle === this.node &&
			this.node[NATIVE_DOM_VALUE] === ScopedNode.prototype[NATIVE_DOM_VALUE]
		);
	}

	/** The promoted view's canonical channel, or undefined while this one is live. */
	canonicalSource(): NativeReadSource | undefined {
		if (!declarationViews) return undefined;
		const view = this.view;
		return view?.promoted ? view.canonical.nativeReadSource(this.read) : undefined;
	}

	refreshDerived(): boolean {
		if (!SIGNAL_SCOPE_DERIVED_USED) return false;
		const node = this.node;
		return (
			this.read === 'value' &&
			this.view === undefined &&
			node.plain !== undefined &&
			!(signalMode & (READS_SPECIAL | CHANGE_OBSERVED)) &&
			(node.flags &
				(REACTIVE_VALUE_ONLY | REACTIVE_WATCHING | REACTIVE_SLOW | REACTIVE_RECURSED_CHECK)) ===
				REACTIVE_VALUE_ONLY &&
			node._fresh!()
		);
	}

	getVersion(): number {
		const view = this.view;
		if (declarationViews && view !== undefined) {
			const canonical = this.canonicalSource();
			if (canonical)
				return canonical.getVersion() === view.canonicalRevision ? view.viewRevision : NaN;
			if (view.retired) return NaN;
		}
		const node = this.node;
		// A quiet node is not told of a change, so while one may have reached it no
		// earlier read of it can be reused.
		const flags = node.flags;
		if (!(flags & REACTIVE_WATCHING) && flags & (REACTIVE_DIRTY | REACTIVE_PENDING)) return NaN;
		// A render that reads the node's pending state cannot reuse a committed read.
		return pendingWorld && pendingWorld.hides(node) ? NaN : node.revision;
	}

	subscribe(notify: () => void, speculative?: boolean): NativeReadSubscription {
		const canonical = declarationViews ? this.canonicalSource() : undefined;
		if (canonical) return canonical.subscribe(notify, speculative);
		assertAlive(this.node.owner);
		const derived =
			SIGNAL_SCOPE_DERIVED_USED &&
			this.read === 'value' &&
			this.view === undefined &&
			this.node.plain !== undefined;
		return attachObserver(this.node, notify, derived ? 'derived' : true, speculative);
	}

	serialize(revision: number): readonly NativeSerializedScope[] | undefined {
		if (!nativeReadSerializer) return undefined;
		const canonical = this.canonicalSource();
		if (canonical)
			return revision === this.view!.viewRevision
				? canonical.serialize?.(this.view!.canonicalRevision)
				: undefined;
		const node = this.node;
		return node.revision === revision ? nativeReadSerializer(node, this.read) : undefined;
	}

	retired(): boolean {
		return this.node.owner.retired;
	}
}

// Named function expression so self-recursion inside `frame.run` cannot keep
// readNode (and observeRead/getNodeState/readyState/RetiredSnapshot) alive when
// writable-only bundles fold every caller away.
export const readNode = function readNode<T>(
	node: ScopedNode<T>,
	read: SignalReadMode = 'value',
): NodeState<T> {
	assertAlive(node.owner);
	const historical = historicalReader
		? (historicalReader(node, read) as NodeState<T> | undefined)
		: undefined;
	if (historical) return historical;
	if (!historicalReader && node.owner.seedable) {
		const frame = getNativeAdoptionResolver()?.(node.owner);
		if (frame) return frame.run(() => readNode(node, read));
	}
	if (pendingWorld) node = pendingWorld.resolve(node);
	refresh(node);
	return observeRead(node, read);
};

/** readNode after its node is current: track the read and present its state. */
function observeRead<T>(node: ScopedNode<T>, read: SignalReadMode): NodeState<T> {
	trackRead(node, read);
	const state = getNodeState(node)!;
	const observed =
		read === 'latest' && state.snapshot.status !== 'ready'
			? (getNodeLastState(node) ?? state)
			: state;
	if (derivedRefresh && activeNode && activeOwners === undefined) activeOwners = STATE_READ;
	// Retirement marks the owner before invoking user cancellation callbacks.
	// A reentrant read must not expose its old value before graph teardown runs.
	if (derivedRefresh && observed.owners) for (const owner of observed.owners) assertAlive(owner);
	if (derivedRecordOwners && activeNode) derivedRecordOwners(node, observed);
	return observed;
}

function trackRead(node: ScopedNode, read: SignalReadMode): void {
	if (SIGNAL_TRACKING_USED && activeNode) linkDependency(node, activeNode, trackingCycle);
	if (getNativeReadObserver()) reportNativeRead(node.nativeReadSource(read), node.revision);
}

/**
 * strictValue(readNode(node), node.key) that never builds a value-only node's
 * state. Pending, historical and adoption reads take readNode itself.
 */
export function readValue<T>(node: ScopedNode<T>): T {
	// The common read: a value-only node in a live owner, read while nothing presents
	// another value or collects reads. A stale plain computation is brought up to date
	// here; anything else (a node being computed, a re-entered or retired one) goes on.
	if ((signalMode & (READS_SPECIAL | CHANGE_OBSERVED)) === 0) {
		const flags = node.flags;
		if (
			(flags &
				(REACTIVE_VALUE_ONLY |
					REACTIVE_DIRTY |
					REACTIVE_PENDING |
					REACTIVE_RECURSED |
					REACTIVE_RECURSED_CHECK |
					REACTIVE_SLOW)) ===
				REACTIVE_VALUE_ONLY ||
			((flags &
				(REACTIVE_VALUE_ONLY | REACTIVE_RECURSED | REACTIVE_RECURSED_CHECK | REACTIVE_SLOW)) ===
				REACTIVE_VALUE_ONLY &&
				node.plain !== undefined &&
				node._fresh!())
		) {
			if (SIGNAL_TRACKING_USED && activeNode) {
				const reader = activeNode;
				linkDependency(node, reader, trackingCycle);
				// A plain ready state carries no owners of its own.
				if (derivedRefresh && node.owner !== reader.owner) addOwner(node.owner);
			}
			return node.last as T;
		}
	}
	return readCollected(node);
}

/**
 * Bring a value-only plain computation up to date as refresh() would; installed
 * on ScopedNode.prototype by installPlainDerived so writable-only and scalar
 * bundles fold it, checkDirty, and shallowPropagate out completely.
 */
function freshPlain(this: ScopedNode): boolean {
	const flags = this.flags;
	if (!(flags & (REACTIVE_DIRTY | REACTIVE_PENDING))) return true;
	let dirty = (flags & REACTIVE_DIRTY) !== 0;
	if (!dirty) {
		// Dependency checks belong to the computation's pure read boundary (see refresh).
		pureDepth++;
		try {
			dirty = checkDirty(this.deps!, this);
		} catch (error) {
			pureDepth--;
			throw error;
		}
		pureDepth--;
		if (!dirty) this.flags = flags & ~REACTIVE_PENDING;
	}
	if (dirty && updatePlain(this) && this.subs !== undefined) shallowPropagate(this.subs);
	return (
		(this.flags & (REACTIVE_VALUE_ONLY | REACTIVE_DIRTY | REACTIVE_PENDING)) === REACTIVE_VALUE_ONLY
	);
}

/** readValue() while a render collects reads, or for anything but a plain value. */
function readCollected<T>(node: ScopedNode<T>): T {
	if (
		node.valueOnly &&
		(node.flags & CURRENT) === REACTIVE_MUTABLE &&
		!node.owner.retired &&
		presentsLive()
	) {
		if (SIGNAL_TRACKING_USED && activeNode) {
			const reader = activeNode;
			linkDependency(node, reader, trackingCycle);
			if (derivedRefresh && node.owner !== reader.owner) addOwner(node.owner);
		}
		if (getNativeReadObserver()) reportNativeRead(node.nativeReadSource('value'), node.revision);
		return node.last as T;
	}
	return readOtherValue(node);
}

/**
 * Object.is. Hot comparisons write it out in place instead: one shared helper
 * gathers every value type's comparison feedback, which makes each of them
 * slower than a site that only ever compares, say, numbers.
 */
function same(a: unknown, b: unknown): boolean {
	return a === b ? a !== 0 || 1 / (a as number) === 1 / (b as number) : a !== a && b !== b;
}

/** The flags a read tests: a current node has only REACTIVE_MUTABLE of them. */
const CURRENT =
	REACTIVE_MUTABLE |
	REACTIVE_DIRTY |
	REACTIVE_PENDING |
	REACTIVE_RECURSED |
	REACTIVE_RECURSED_CHECK;

/** Whether reads see live nodes as they are: no transition world, history or adoption frame. */
function presentsLive(): boolean {
	return (signalMode & (READS_SPECIAL & ~READ_OBSERVED)) === 0;
}

function readOtherValue<T>(node: ScopedNode<T>): T {
	if (
		(STORED_STATE_USED || NATIVE_ADOPTION_ENABLED) &&
		(pendingWorld || historicalReader || (node.owner.seedable && getNativeAdoptionResolver()))
	)
		return strictValue(readNode(node), node.key);
	refresh(node);
	if (STORED_STATE_USED && !node.valueOnly)
		return strictValue(observeRead(node, 'value'), node.key);
	trackRead(node, 'value');
	// A plain ready state carries no owners of its own.
	if (derivedRefresh && activeNode && node.owner !== activeNode.owner) addOwner(node.owner);
	return node.last as T;
}

/** A new writable cell's initial value, retained as its latest value too. */
export function initializeValue<T>(node: ScopedNode<T>, value: T): void {
	node.valueOnly = true;
	node.flags |= REACTIVE_VALUE_ONLY;
	node.last = value;
	node.hasLast = true;
}

/** commitState(node, readyState(value)) for a value-only node: no state to settle. */
function storeValue(node: ScopedNode, value: unknown): void {
	node.last = value;
	if ((STORED_STATE_USED || NATIVE_ADOPTION_ENABLED) && node.flags & REACTIVE_STORED_STATE)
		dropStoredStates(node);
	node.revision++;
}

/** After committing a plain ready state, keep only its value. */
function dropStates(node: ScopedNode): void {
	node.valueOnly = true;
	node.flags |= REACTIVE_VALUE_ONLY;
	if (node.flags & REACTIVE_STORED_STATE) dropStoredStates(node);
}

/** publishNode(node, readyState(value)) for a writable cell, which stays value-only. */
function writeValue<T>(node: ScopedNode<T>, value: T): void {
	if (STORED_STATE_USED && !node.valueOnly) {
		publishNode(node, readyState(value));
		dropStates(node);
		return;
	}
	storeValue(node, value);
	if (node.subs) propagateDirty(node.subs, executionDepth !== 0);
}

export function strictValue<T>(state: NodeState<T>, key = 'idle'): T {
	const snapshot = state.snapshot;
	if (snapshot.status === 'ready') return snapshot.value;
	if (snapshot.status === 'error') throw snapshot.error;
	if (snapshot.status === 'idle') throw new SignalIdleError(key);
	throw state.waiting;
}

/** Set while a targeted binding, not a render, reads a historical value. */
export let historicalBindingRead = false;

/** Track historical lease release, but keep live binding reads out of the broad collector. */
export function readSignalBinding<T>(handle$: SignalHandle<T>): T {
	if (STORED_STATE_USED || NATIVE_ADOPTION_ENABLED) {
		const resolveAdoption = getNativeAdoptionResolver();
		if (
			(historicalReader || resolveAdoption) &&
			handle$ instanceof ScopedNode &&
			handle$.owner.seedable &&
			(historicalReader || resolveAdoption?.(handle$.owner))
		) {
			// A historical read must witness its lease ending so the renderer can
			// reconcile the adopted DOM with already-newer live state. Ordinary live
			// binding reads still subscribe only to their targeted graph node below,
			// so an unchanged release drops this read rather than moving it live.
			const previous = historicalBindingRead;
			historicalBindingRead = true;
			try {
				return handle$.get();
			} finally {
				historicalBindingRead = previous;
			}
		}
	}
	const observer = setNativeReadObserver(null);
	try {
		return handle$.get();
	} finally {
		setNativeReadObserver(observer);
	}
}

/**
 * The live source and revision `readNode(node, read)` would report outside a
 * render, when that read presents what the ready `presented` state did: the
 * same value, and for a snapshot read the same state. Value and latest reads
 * cannot observe activity metadata. Like a committed read, this may evaluate.
 */
export function unchangedLiveRead(
	node: ScopedNode,
	read: SignalReadMode,
	presented: NodeState,
): { live: NativeReadSource; version: number } | undefined {
	if (node.owner.retired || (pendingWorld && pendingWorld.hides(node))) return undefined;
	let state = refreshNode(node);
	if (read === 'latest' && state.snapshot.status !== 'ready')
		state = getNodeLastState(node) ?? state;
	const live = state.snapshot;
	if (
		read === 'snapshot'
			? !sameState(presented, state)
			: live.status !== 'ready' ||
				!Object.is(live.value, (presented.snapshot as { value: unknown }).value)
	)
		return undefined;
	return {
		live: node.nativeReadSource(read),
		version: node.revision,
	};
}

export function refreshNode<T>(node: ScopedNode<T>): NodeState<T> {
	refresh(node);
	return getNodeState(node)!;
}

function refresh(node: ScopedNode): void {
	assertAlive(node.owner);
	if (!derivedRefresh) {
		const current = node.flags;
		if (current & (REACTIVE_DIRTY | REACTIVE_PENDING | REACTIVE_RECURSED)) {
			node.flags = REACTIVE_MUTABLE | REACTIVE_WATCHING | (current & REACTIVE_SCOPED_STATIC);
		}
		return;
	}
	derivedRefresh(node);
}

function refreshDerived(node: ScopedNode): void {
	// A plain computation being updated is marked by its flags alone (updatePlain).
	if (node.evaluating || (node.plain !== undefined && node.flags & REACTIVE_RECURSED_CHECK))
		throw new SignalCycleError(node.key);
	// A current node, the common read, has nothing to check or evaluate.
	const current = node.flags;
	if (!(current & (REACTIVE_DIRTY | REACTIVE_PENDING))) {
		if (current & REACTIVE_RECURSED) node.flags = current & ~REACTIVE_RECURSED;
		return;
	}
	// Dirty dependency checks may execute an async description and its loader
	// before derivedState runs. They belong to the same pure read boundary as
	// the computation, including when this derived value was previously cached.
	const guarded = node.kind === 'derived';
	if (guarded) pureDepth++;
	try {
		let iterations = 0;
		while (true) {
			const flags = node.flags;
			if (
				flags & REACTIVE_DIRTY ||
				(flags & REACTIVE_PENDING && (!node.deps || checkDirty(node.deps, node)))
			) {
				if (++iterations > 100) throw new SignalCycleError(node.key);
				if (node._update!() && node.subs) shallowPropagate(node.subs);
				if (node.flags & (REACTIVE_DIRTY | REACTIVE_PENDING)) continue;
			} else {
				node.flags &= ~REACTIVE_PENDING;
			}
			node.flags &= ~REACTIVE_RECURSED;
			break;
		}
	} finally {
		if (guarded) pureDepth--;
	}
}

function evaluate(node: ScopedNode, stabilizing?: boolean): boolean {
	if (!node.compute) {
		node.flags = REACTIVE_MUTABLE | REACTIVE_WATCHING | (node.flags & REACTIVE_SCOPED_STATIC);
		return true;
	}
	if (historicalReader || getNativeAdoptionResolver()) return evaluateLiveNode(node, stabilizing);
	const pending = pendingWorld;
	const world = pending ? pending.enter(node) : undefined;
	const previousNode = activeNode;
	const previousOwners = activeOwners;
	const previousObserver = setNativeReadObserver(null);
	node.depsTail = undefined;
	node.flags =
		REACTIVE_MUTABLE |
		REACTIVE_WATCHING |
		REACTIVE_RECURSED_CHECK |
		(node.flags & REACTIVE_SCOPED_STATIC);
	activeNode = node;
	activeOwners = undefined;
	trackingCycle++;
	executionDepth++;
	let next: NodeState | undefined;
	let failure = NO_FAILURE;
	let owners: Set<GraphOwner> | undefined;
	try {
		next = node.compute(node);
	} catch (error) {
		failure = error;
	} finally {
		executionDepth--;
		// compute() reassigned activeOwners, which this function narrowed to undefined.
		owners = activeOwners as Set<GraphOwner> | undefined;
		activeOwners = previousOwners;
		activeNode = previousNode;
		setNativeReadObserver(previousObserver);
		const tail = (node as ReactiveNode).depsTail;
		const obsolete = tail ? tail.nextDep : node.deps;
		if (obsolete) unlinkObsolete(node, obsolete);
		node.flags &= ~REACTIVE_RECURSED_CHECK;
		if (pending) pending.leave(world, node);
	}
	if (node.flags & REACTIVE_RECURSED) {
		if (next === PLAIN_RESULT) plainValue = undefined;
		return stabilizing ? false : stabilizeScoped(node);
	}
	const changed = settle(node, failure === NO_FAILURE ? next! : thrownState(node, failure), owners);
	// A native read collects through evaluate rather than updatePlain. Give
	// the same live plain value the same revision semantics on either path.
	if (SIGNAL_SCOPE_DERIVED_USED && node.plain !== undefined && presentsLive()) quietPlain(node);
	return changed;
}

/** What a computation that threw leaves: pending on a thenable, failed on anything else. */
function thrownState(node: ScopedNode, error: unknown): NodeState {
	if (!isThenable(error)) return errorState(error);
	let wakeup = getNodeWakeup(node);
	if (!wakeup || wakeup.settled) {
		wakeup = createWakeup();
		setNodeWakeup(node, wakeup);
	}
	// The thenable retains the node only while the node waits on it.
	wakeup.node = node;
	if (wakeup.thrown !== error) {
		wakeup.thrown = error;
		// A thenable that already settled cannot report a change: rethrowing it
		// waits for a dependency instead of evaluating again on every microtask.
		if (!settledThrown.has(error)) {
			const settled = () => settleThrown(wakeup, error);
			Promise.resolve(error).then(settled, settled);
		}
	}
	return pendingState(wakeup.promise);
}

const NO_FAILURE: unknown = {};

/**
 * `compute`, returning the derived node's previous value instead of a result
 * `equals` finds equal to it, so the node keeps that reference and its plain
 * Object.is comparison reports no change. A node with no value yet, or one
 * that failed, compares nothing.
 */
export function computeEqual<T>(
	node: ScopedNode<T> | PlainComputed<T>,
	compute: () => T,
	equals: SignalEquals<T>,
): () => T {
	// A keyless node holds its value or error in `last`; until its first result,
	// and from a failure until its next, `last` is NO_FAILURE.
	if (node.flags & REACTIVE_KEYLESS_COMPUTED) (node as PlainComputed<T>).last = NO_FAILURE;
	return () => equalComputedValue(node, compute(), equals);
}

/** Compare only after obsolete watched dependencies have finished their cleanup. */
export function equalComputedValue<T>(
	node: ScopedNode<T> | PlainComputed<T>,
	next: T,
	equals: SignalEquals<T>,
): T {
	if (node.flags & REACTIVE_RECURSED) return next;
	const previous =
		node.flags & REACTIVE_KEYLESS_COMPUTED
			? (node as PlainComputed<T>).last
			: readyValueOf(node as ScopedNode<T>);
	if (previous === NO_FAILURE || same(previous, next)) return next;
	const tail = node.depsTail;
	const obsolete = tail ? tail.nextDep : node.deps;
	if (obsolete) unlinkObsolete(node, obsolete);
	if (node.flags & REACTIVE_RECURSED) return next;
	return untrack(() => equals(previous as T, next)) ? (previous as T) : next;
}

/** A keyed node's ready value, or NO_FAILURE when it has none. */
function readyValueOf(node: ScopedNode): unknown {
	if (node.valueOnly) return node.last;
	const snapshot = getStoredState(node)?.snapshot;
	return snapshot?.status === 'ready' ? snapshot.value : NO_FAILURE;
}

/**
 * evaluate() for a plain computation while reads see live nodes and no render
 * collects them, in the shape of alien-signals' update: no world to enter, no
 * native observer to set aside, no wrapper to call through. A computation that
 * read only plain values and returned one stores it here; a throw, a thenable,
 * a read that presented a state or a foreign owner settles as evaluate() does.
 * Writes are rejected (pureDepth); a cycle is caught by the RECURSED_CHECK flag.
 */
function updatePlain(node: ScopedNode, stabilizing?: boolean): boolean {
	node.depsTail = undefined;
	node.flags =
		REACTIVE_MUTABLE |
		REACTIVE_RECURSED_CHECK |
		(node.flags & (REACTIVE_WATCHING | REACTIVE_SCOPED_STATIC));
	const previousNode = activeNode;
	const previousOwners = activeOwners;
	activeNode = node;
	activeOwners = undefined;
	pureDepth++;
	let value: unknown;
	let failure = NO_FAILURE;
	let owners: Set<GraphOwner> | undefined;
	try {
		++trackingCycle;
		value = node.plain!();
	} catch (error) {
		failure = error;
	}
	pureDepth--;
	owners = activeOwners as Set<GraphOwner> | undefined;
	activeNode = previousNode;
	activeOwners = previousOwners;
	const tail = (node as ReactiveNode).depsTail;
	const obsolete = tail ? tail.nextDep : node.deps;
	if (obsolete) unlinkObsolete(node, obsolete);
	const flags = (node.flags &= ~REACTIVE_RECURSED_CHECK);
	if (flags & REACTIVE_RECURSED) return stabilizing ? false : stabilizeScoped(node);
	if (failure === NO_FAILURE && owners === undefined && !isThenable(value)) {
		if (flags & REACTIVE_VALUE_ONLY) {
			if (
				node.last === value
					? value !== 0 || 1 / (node.last as number) === 1 / (value as number)
					: value !== value && node.last !== node.last
			)
				return false;
			storeValue(node, value);
			return true;
		}
		if (!(flags & REACTIVE_STORED_STATE)) {
			// First evaluation of a plain derived node with all value-only deps: avoid settlePlain/derivedResult.
			let allPlain = true;
			for (let link = node.deps; link !== undefined; link = link.nextDep) {
				if (!(link.dep.flags & REACTIVE_VALUE_ONLY)) {
					allPlain = false;
					break;
				}
			}
			if (allPlain) {
				node.valueOnly = true;
				node.hasLast = true;
				node.last = value;
				node.revision++;
				let nextFlags = flags | REACTIVE_VALUE_ONLY;
				if (
					(!(flags & REACTIVE_HAS_COLD) || getNodeWakeup(node) === undefined) &&
					node.owner.traceLimit === 0
				)
					nextFlags &= ~REACTIVE_WATCHING;
				node.flags = nextFlags;
				return true;
			}
		}
	}
	return settlePlain(node, failure, value, owners);
}

/** Discard watched-setup rounds before publishing; every retry compares with the committed state. */
function stabilizeScoped(node: ScopedNode): boolean {
	let rounds = 0;
	while (true) {
		if (++rounds > 100) throw new SignalCycleError(node.key);
		const changed =
			plainDerivedUpdate && node.plain !== undefined && (signalMode & READS_SPECIAL) === 0
				? plainDerivedUpdate(node, true)
				: evaluate(node, true);
		if (!(node.flags & REACTIVE_RECURSED)) return changed;
	}
}

/** updatePlain() for anything but a plain result; the node may stay quiet only with one. */
function settlePlain(
	node: ScopedNode,
	failure: unknown,
	value: unknown,
	owners: Set<GraphOwner> | undefined,
): boolean {
	node.flags |= REACTIVE_WATCHING;
	const changed =
		failure !== NO_FAILURE
			? settle(node, thrownState(node, failure), owners)
			: isThenable(value)
				? settle(node, errorState(new TypeError(formatClientError(166))), owners)
				: settle(node, derivedResult(node, value), owners);
	quietPlain(node);
	return changed;
}

function quietPlain(node: ScopedNode): void {
	// A node with a plain value is quiet: a change that reaches it marks it stale
	// without telling it (notifyNode), and its native readers learn that it may
	// have changed from its flags (GraphReadSource.getVersion). A waiter or a trace
	// still needs telling.
	if (node.valueOnly && getNodeWakeup(node) === undefined && node.owner.traceLimit === 0)
		node.flags &= ~REACTIVE_WATCHING;
}

/** Prototype `_update` installed by installDerivedGraph (never references updatePlain). */
function updateScopedGeneral(this: ScopedNode): boolean {
	if (changeReporter && signalMode & CHANGE_OBSERVED) {
		const changed = evaluate(this);
		if (changed && this.kind !== 'signal') changeReporter(this, 'change');
		return changed;
	}
	return evaluate(this);
}

/** Prototype `_update` installed by installPlainDerived (calls updatePlain directly). */
function updateScopedPlain(this: ScopedNode): boolean {
	if (this.plain !== undefined && (signalMode & (READS_SPECIAL | CHANGE_OBSERVED)) === 0)
		return updatePlain(this);
	if (changeReporter && signalMode & CHANGE_OBSERVED) {
		const changed =
			this.plain !== undefined && (signalMode & READS_SPECIAL) === 0
				? updatePlain(this)
				: evaluate(this);
		if (changed && this.kind !== 'signal') changeReporter(this, 'change');
		return changed;
	}
	return evaluate(this);
}

/** Commit what a computation left; returns whether the node's value or state changed. */
function settle(node: ScopedNode, next: NodeState, owners: Set<GraphOwner> | undefined): boolean {
	// Only foreign provenance keeps a plain result in a stored state.
	const plain = next === PLAIN_RESULT && !owners?.size;
	if (next === PLAIN_RESULT) {
		const value = plainValue;
		plainValue = undefined;
		// A first result, like a value-only node's, has no stored state to settle.
		if (plain && (node.valueOnly || getStoredState(node) === undefined)) {
			if (node.valueOnly) {
				if (Object.is(node.last, value)) return false;
			} else {
				if (getStoredLastState(node)?.owners) releaseRetainedOwners(node);
				node.valueOnly = true;
				node.flags |= REACTIVE_VALUE_ONLY;
				node.hasLast = true;
			}
			storeValue(node, value);
			return true;
		}
		next = owners?.size
			? {
					snapshot: {
						status: 'ready',
						value,
						refreshing: false,
						connection: 'none',
						complete: true,
					},
					owners,
				}
			: readyState(value);
	} else {
		next = withOwners(next, owners);
	}
	// A pending/error branch cannot make a revoked retained value usable again.
	// A complete new computation can replace it and establish new provenance.
	const existingState = getNodeState(node);
	if (
		next.snapshot.status !== 'ready' &&
		existingState?.snapshot.status === 'error' &&
		existingState.snapshot.error instanceof ScopeDisposedError
	) {
		next = withOwners(errorState(existingState.snapshot.error), next.owners);
	}
	if (sameState(existingState, next)) return false;
	commitState(node, next);
	if (plain) dropStates(node);
	return true;
}

function evaluateLiveNode(node: ScopedNode, stabilizing?: boolean): boolean {
	// First-use declarations can create live graph nodes while the renderer is
	// presenting a historical seed. Their computations still need live inputs
	// and dependency edges; the enclosing read retains its historical channel.
	const previousReader = setHistoricalReader(undefined);
	const previousAdoption = setNativeAdoptionResolver(null);
	try {
		return evaluate(node, stabilizing);
	} finally {
		setNativeAdoptionResolver(previousAdoption);
		setHistoricalReader(previousReader);
	}
}

function commitState<T>(node: ScopedNode<T>, next: NodeState<T>): void {
	const previous = getNodeState(node);
	setNodeState(node, next);
	node.revision++;
	if (next.snapshot.status === 'ready') {
		if (
			derivedReleaseRetainedOwners &&
			previous?.snapshot.status !== 'ready' &&
			getNodeLastState(node)?.owners
		)
			derivedReleaseRetainedOwners(node);
		node.last = next.snapshot.value;
		setNodeLastState(node, next);
		node.hasLast = true;
	} else if (
		next.snapshot.status === 'error' &&
		(next.snapshot.error instanceof ScopeDisposedError ||
			next.snapshot.error instanceof SignalFrameError ||
			isNativeAdoptionMiss(next.snapshot.error))
	) {
		releaseRetention(node);
	} else if (derivedRetainOwners && getNodeLastState(node)?.owners) {
		derivedRetainOwners(node);
	}
	if (next.snapshot.status !== 'pending') previous?.resolveWaiting?.();
	// A node waits on its wakeup only while its state presents it; a thenable it
	// threw earlier no longer decides its value. Readers of that read look again.
	const wakeup = derivedRefresh ? getNodeWakeup(node) : undefined;
	if (wakeup && next.waiting !== wakeup.promise) {
		wakeup.resolve();
		setNodeWakeup(node, undefined);
	}
}

export function publishNode<T>(node: ScopedNode<T>, next: NodeState<T>): void {
	const currentState = getNodeState(node);
	if (derivedWithOwners && node.kind === 'async' && currentState?.owners)
		next = derivedWithOwners(next, currentState.owners);
	if (sameState(currentState, next)) return;
	commitState(node, next);
	if (node.subs) propagateDirty(node.subs, executionDepth !== 0);
}

/** An explicit source retry invalidates even a cached description failure. */
export function invalidateNode(node: ScopedNode): void {
	node.flags |= REACTIVE_DIRTY;
	node.revision++;
	if (derivedRefresh) {
		getNodeWakeup(node)?.resolve();
		setNodeWakeup(node, undefined);
	}
	if (node.subs) {
		if (node._propagate) node._propagate(node.subs, executionDepth !== 0);
		else propagateDirty(node.subs, executionDepth !== 0);
	}
}

/**
 * Run a redeclared definition once without subscribing anyone, reporting the
 * nodes it read. A caller whose result and reads match the committed cell can
 * adopt the definition without a private view or a second evaluation.
 */
export function readsDuring<T>(owner: GraphOwner, run: () => T): { value: T; reads: ScopedNode[] } {
	installDerivedGraph();
	const probe = new ScopedNode(owner, '', 'derived');
	probe.flags |= REACTIVE_SLOW;
	const previousNode = activeNode;
	const previousOwners = activeOwners;
	const previousObserver = setNativeReadObserver(null);
	activeNode = probe;
	activeOwners = undefined;
	trackingCycle++;
	pureDepth++;
	try {
		const value = run();
		const reads: ScopedNode[] = [];
		for (let link = probe.deps; link; link = link.nextDep) reads.push(link.dep as ScopedNode);
		return { value, reads };
	} finally {
		pureDepth--;
		activeNode = previousNode;
		activeOwners = previousOwners;
		setNativeReadObserver(previousObserver);
		while (probe.deps) unlink(probe.deps, probe);
	}
}

/** The committed cell already depends on exactly these nodes, in this order. */
export function readsMatch(node: ScopedNode, reads: readonly ScopedNode[]): boolean {
	let index = 0;
	for (let link = node.deps; link; link = link.nextDep)
		if (link.dep !== reads[index++]) return false;
	return index === reads.length;
}

/** A private node evaluated from a probe's result depends on what the probe read. */
export function linkReads(node: ScopedNode, reads: readonly ScopedNode[]): void {
	for (const dep of reads) linkDependency(dep, node, ++trackingCycle);
}

/**
 * Re-run a computation whose definition changed, relinking its dependencies.
 * Unlike invalidateNode, an unchanged result keeps its revision, so readers
 * that already presented it are not rendered again.
 */
export function reevaluateNode(node: ScopedNode): void {
	const revision = node.revision;
	node.flags |= REACTIVE_DIRTY;
	refresh(node);
	if (node.revision !== revision && node.subs) propagateDirty(node.subs, executionDepth !== 0);
}

export function derivedState<T>(node: ScopedNode<T>, read: () => T): NodeState<T> {
	installDerivedGraph();
	const value = pure(read);
	if (isThenable(value)) throw new TypeError(formatClientError(166));
	return derivedResult(node, value);
}

/** Returned by a computation, through evaluate(), for a plain ready `plainValue`. */
const PLAIN_RESULT = {} as NodeState;
let plainValue: unknown;

/**
 * derivedValueState(node, value) for a computation's result, which only
 * evaluate() receives: with no dependency activity, the node stays value-only.
 */
export function derivedResult<T>(node: ScopedNode<T>, value: T): NodeState<T> {
	for (let link = node.deps; link && node.depsTail; link = link.nextDep) {
		const dep = link.dep as ScopedNode;
		const snapshot = dep.valueOnly ? undefined : getNodeState(dep)?.snapshot;
		if (snapshot && (snapshot.refreshing || !snapshot.complete || snapshot.connection !== 'none'))
			return derivedValueState(node, value);
		if (link === node.depsTail) break;
	}
	plainValue = value;
	return PLAIN_RESULT as NodeState<T>;
}

export function derivedValueState<T>(
	node: ScopedNode<T>,
	value: T,
	activity?: Pick<SignalSnapshot<T>, 'refreshing' | 'complete' | 'connection'>,
	additionalDependencies?: Iterable<ScopedNode>,
): NodeState<T> {
	let refreshing = false;
	let complete = true;
	let connection: ConnectionState = 'none';
	if (activity) {
		refreshing = activity.refreshing;
		complete = activity.complete;
		connection = activity.connection;
	}
	for (let link = node.deps; link && node.depsTail; link = link.nextDep) {
		// A value-only cell is plain and ready, so it adds no activity.
		const dep = link.dep as ScopedNode;
		const dependency = dep.valueOnly ? undefined : getNodeState(dep)?.snapshot;
		if (dependency) {
			refreshing ||= dependency.refreshing;
			complete &&= dependency.complete;
			if (dependency.connection === 'open') connection = 'open';
			else if (connection !== 'open' && dependency.connection === 'connecting')
				connection = 'connecting';
			else if (connection === 'none' && dependency.connection === 'closed') connection = 'closed';
		}
		if (link === node.depsTail) break;
	}
	if (additionalDependencies) {
		for (const node of additionalDependencies) {
			const dependency = node.valueOnly ? undefined : getNodeState(node)?.snapshot;
			if (!dependency) continue;
			refreshing ||= dependency.refreshing;
			complete &&= dependency.complete;
			if (dependency.connection === 'open') connection = 'open';
			else if (connection !== 'open' && dependency.connection === 'connecting')
				connection = 'connecting';
			else if (connection === 'none' && dependency.connection === 'closed') connection = 'closed';
		}
	}
	return readyState(value, { refreshing, complete, connection });
}

/** Only a live derived read can ask the renderer to check a pending invalidation. */
type NativeObserver = boolean | 'derived';

export class SignalObserver implements ReactiveNode {
	// Assigned in constructor, aligned with PlainCell/PlainComputed/EffectNode (flags@0, deps@3, depsTail@4).
	declare flags: ReactiveFlags;
	declare notify: ((checkDerived?: boolean) => void) | undefined;
	declare node: ScopedNode | undefined;
	declare deps: ReactiveNode['deps'];
	declare depsTail: ReactiveNode['depsTail'];
	/** This observer's place in the batch's queue, counted from one; zero when it is not queued. */
	declare queuedAt: number;
	declare readonly native: NativeObserver;
	/**
	 * What a public subscriber last heard of: the plain ready value of a
	 * value-only node while `plain`, otherwise the state in `previous`.
	 */
	declare plain: boolean;
	declare value: unknown;
	declare previous: NodeState | undefined;

	constructor(
		node: ScopedNode | undefined,
		notify: (() => void) | undefined,
		native: NativeObserver,
		previous: NodeState | undefined,
	) {
		this.flags = REACTIVE_WATCHING | REACTIVE_OBSERVER;
		this.notify = notify;
		this.node = node;
		this.deps = undefined;
		this.depsTail = undefined;
		this.queuedAt = 0;
		this.native = native;
		this.plain = false;
		this.value = undefined;
		this.previous = previous;
	}

	/** Installed on the prototype by setWatched when watched hooks are used. */
	declare setObserved: (observed: boolean) => void;

	_notify(): void {
		if (this.queuedAt !== 0) return;
		queue[queueLength] = this;
		this.queuedAt = ++queueLength;
	}
}

function setObserverObserved(this: SignalObserver, observed: boolean): void {
	if (!this.node || !this.flags || observed === !(this.flags & REACTIVE_SPECULATIVE)) return;
	if (observed) {
		this.flags &= ~REACTIVE_SPECULATIVE;
		if (watchDriver) watchDriver.link(this.node, this);
	} else {
		// A watched cleanup can dispose this reader and unlink the edge again.
		this.flags |= REACTIVE_SPECULATIVE;
		if (watchDriver) watchDriver.unlink(this.node, null);
	}
}

/** Whether `state` is the plain ready state of `value`, as a value-only node's is. */
function isPlainReady(state: NodeState | undefined, value: unknown): boolean {
	if (state === undefined || state.owners?.size) return false;
	const snapshot = state.snapshot;
	return (
		snapshot.status === 'ready' &&
		!snapshot.refreshing &&
		snapshot.connection === 'none' &&
		snapshot.complete &&
		snapshot.requestKey === undefined &&
		Object.is(snapshot.value, value)
	);
}

/**
 * Bring a public subscriber's node up to date and record what it now presents.
 * Returns whether that equals what the subscriber last heard of, by sameState,
 * without building a value-only node's state.
 */
function observeCurrent(observer: SignalObserver, observed: ScopedNode): boolean {
	const flags = observed.flags;
	if (SIGNAL_LEAN_COMPUTED_USED && flags & REACTIVE_KEYLESS_COMPUTED) {
		const node = observed as unknown as PlainComputed;
		try {
			node._refresh();
		} catch {
			// A failure is what the subscriber hears of; its readers see the error.
		}
		const value = node.last;
		const ready = !(node.flags & REACTIVE_FAILED);
		if (observer.plain === ready && same(observer.value, value)) return true;
		observer.plain = ready;
		observer.value = value;
		observer.previous = undefined;
		return false;
	}
	if (flags & REACTIVE_KEYLESS_CELL) {
		const node = observed as unknown as PlainCell;
		if (observer.plain && Object.is(observer.value, node.last)) return true;
		observer.plain = true;
		observer.value = node.last;
		return false;
	}
	return keyed!.observe(observer, observed);
}

function observeScoped(observer: SignalObserver, node: ScopedNode): boolean {
	// Bringing a node up to date tracks no read, so it needs no untracking.
	if (!(
		node.valueOnly &&
		(signalMode & (READS_SPECIAL | CHANGE_OBSERVED)) === 0 &&
		!(node.flags & (REACTIVE_RECURSED | REACTIVE_RECURSED_CHECK | REACTIVE_SLOW)) &&
		(!(node.flags & (REACTIVE_DIRTY | REACTIVE_PENDING)) ||
			(node.plain !== undefined && node._fresh!()))
	))
		refresh(node);
	if (STORED_STATE_USED && !node.valueOnly) {
		const state = getNodeState(node)!;
		if (observer.plain ? isPlainReady(state, observer.value) : sameState(observer.previous, state))
			return true;
		observer.plain = false;
		observer.value = undefined;
		observer.previous = state;
		return false;
	}
	const value = node.last;
	if (
		observer.plain
			? Object.is(observer.value, value)
			: STORED_STATE_USED && isPlainReady(observer.previous, value)
	)
		return true;
	observer.plain = true;
	observer.value = value;
	observer.previous = undefined;
	return false;
}

export function attachObserver(
	node: ScopedNode,
	notify: () => void,
	native: NativeObserver,
	speculative = false,
): NativeReadSubscription {
	const observer = new SignalObserver(node, notify, native, undefined);
	if (SIGNAL_WATCHED_USED && speculative) observer.flags |= REACTIVE_SPECULATIVE;
	// A public subscriber hears of changes from what its node presents now.
	if (!native) observeCurrent(observer, node);
	// Link last: no call follows it, so an exhausted native stack cannot leave
	// a linked observer whose stop never reached the caller.
	// A keyless derived value has no owner to stop its subscribers.
	node.owner?.observers.add(observer);
	try {
		linkDependency(node, observer, ++trackingCycle);
	} catch (error) {
		stopObserver(observer);
		throw error;
	}
	const dispose: NativeReadSubscription = () => stopObserver(observer);
	if (SIGNAL_WATCHED_USED && speculative) dispose.observation = observer;
	return dispose;
}

/** Internal attempt dependency subscription; callers already hold a graph lease. */
export function subscribeNode(node: ScopedNode, notify: () => void): () => void {
	untrack(() => refreshNode(node));
	return attachObserver(node, notify, true);
}

function runObserver(observer: SignalObserver): void {
	const node = observer.node;
	if (!node || !observer.flags) return;
	const pending = observer.flags & (REACTIVE_PENDING | REACTIVE_DIRTY);
	observer.flags = REACTIVE_WATCHING | REACTIVE_OBSERVER | (observer.flags & REACTIVE_SPECULATIVE);
	if (!observer.native) {
		const flags = node.flags;
		if (
			observer.plain &&
			(SIGNAL_LEAN_COMPUTED_USED &&
			(flags &
				(REACTIVE_KEYLESS_COMPUTED |
					REACTIVE_RECURSED_CHECK |
					REACTIVE_FAILED |
					REACTIVE_DETACHED)) ===
				REACTIVE_KEYLESS_COMPUTED
				? (node as unknown as PlainComputed)._refreshObserver(flags)
				: (signalMode & (READS_SPECIAL | CHANGE_OBSERVED)) === 0 &&
					((flags &
						(REACTIVE_VALUE_ONLY |
							REACTIVE_DIRTY |
							REACTIVE_PENDING |
							REACTIVE_RECURSED |
							REACTIVE_RECURSED_CHECK |
							REACTIVE_SLOW)) ===
						REACTIVE_VALUE_ONLY ||
						((flags &
							(REACTIVE_VALUE_ONLY |
								REACTIVE_RECURSED |
								REACTIVE_RECURSED_CHECK |
								REACTIVE_SLOW)) ===
							REACTIVE_VALUE_ONLY &&
							node.plain !== undefined &&
							node._fresh!())))
		) {
			const value = node.last;
			if (
				observer.value === value
					? value !== 0 || 1 / (observer.value as number) === 1 / (value as number)
					: value !== value && observer.value !== observer.value
			)
				return;
			observer.value = value;
		} else if (observeCurrent(observer, node)) return;
	}
	// Its callers deliver untracked.
	const notify = observer.notify;
	if (notify) {
		if (SIGNAL_SCOPE_DERIVED_USED && observer.native === 'derived' && pending === REACTIVE_PENDING)
			notify(true);
		else notify();
	}
}

/**
 * A keyless writable signal, `scope.signal$(null, initial)`: the shape of
 * alien-signals' signal (its graph links, flags, value and owner), joined to the
 * same graph as every other node. Nothing serializes, inspects or reseeds it,
 * and a transition does not stage its writes: they apply at once. Its scope
 * owns it, so it stops answering once the scope retires.
 */
export class PlainCell<T = any> implements ReactiveNode {
	/** Only sparse map cells resolve a key and retain it for the lifetime of a reverse edge. */
	_current?(): PlainCell<T>;
	_retain?(): void;
	_release?(): void;
	// Assigned in the constructor, not as class fields, which would compile a separate
	// initializer function: a cell is as cheap to create as alien-signals' signal.
	declare subs: ReactiveNode['subs'];
	declare subsTail: ReactiveNode['subsTail'];
	declare flags: ReactiveFlags;
	declare revision: number;
	declare last: T;
	declare readonly owner: GraphOwner;
	declare readonly valueOnly: true;
	declare readonly kind: 'signal';
	declare readonly key: '';
	declare readonly deps: undefined;
	declare readonly depsTail: undefined;
	declare readonly [SIGNAL_HANDLE]: true;
	declare [SIGNAL_BINDING_READ]: () => T;
	declare [SIGNAL_BINDING_SUBSCRIBE]: (
		notify: () => void,
		onRetire?: () => void,
		speculative?: boolean,
	) => NativeReadSubscription;
	declare [SIGNAL_BINDING_RETIRED]: () => boolean;
	declare [SIGNAL_BINDING_IDENTITY]: () => { readonly scope: 'instance'; readonly nodeKey: '' };
	declare [NATIVE_DOM_VALUE]: () => T;

	// Every keyless node starts flags, then subs or run, then deps: graph walks read
	// one field of mixed node kinds, and a shared offset keeps that read a single load.
	constructor(last: T, owner: GraphOwner) {
		if (!plainCellReady) installPlainCell();
		this.flags = REACTIVE_MUTABLE | REACTIVE_KEYLESS_CELL | REACTIVE_VALUE_ONLY | REACTIVE_SIGNAL;
		this.subs = undefined;
		this.subsTail = undefined;
		this.revision = 0;
		this.last = last;
		(this as { owner: GraphOwner }).owner = owner;
	}

	get(): T {
		if ((signalMode & READS_SPECIAL) === 0 && !this.owner.retired) {
			const reader = activeNode;
			if (reader !== undefined) {
				linkDependency(this, reader, trackingCycle);
				if (this.owner !== reader.owner) addOwner(this.owner);
			}
			return this.last;
		}
		return readCellOther(this);
	}

	set(value: T | ((previous: T) => T)): void {
		// The common write, kept small so propagate inlines into it: a value, outside
		// any computation, guard or effect, to a live cell with default equality.
		if (
			signalMode === 0 &&
			pureDepth === 0 &&
			activeNode === undefined &&
			typeof value !== 'function' &&
			!(this.flags & REACTIVE_CUSTOM_EQUALS) &&
			!this.owner.retired
		) {
			if (
				this.last === value
					? value !== 0 || 1 / (this.last as number) === 1 / (value as number)
					: value !== value && this.last !== this.last
			)
				return;
			this.last = value;
			this.revision++;
			inputVersion++;
			const subs = this.subs;
			if (subs === undefined) return;
			batchDepth++;
			try {
				propagateDirty(subs, executionDepth !== 0);
			} catch (error) {
				batchDepth--;
				throw error;
			}
			if (--batchDepth === 0 && (queueLength | effectLength) !== 0) flush();
			return;
		}
		writeCell(this, value);
	}

	latest(): T | undefined;
	latest<F>(fallback: F): T | F;
	latest(): T {
		assertAlive(this.owner);
		return this.last;
	}

	snapshot(): SignalSnapshot<T> {
		assertAlive(this.owner);
		return Object.freeze(readyState(this.last).snapshot);
	}

	/** Subscriptions do not deliver an initial notification. */
	subscribe(notify: () => void): () => void {
		assertAlive(this.owner);
		assertWritable();
		if (typeof notify !== 'function') throw new TypeError(formatClientError(165));
		return attachObserver(this as unknown as ScopedNode, notify, false);
	}
}

let plainCellReady = false;
function installPlainCell(): void {
	plainCellReady = true;
	const prototype = PlainCell.prototype;
	Object.defineProperties(prototype, {
		valueOnly: { value: true },
		kind: { value: 'signal' },
		key: { value: '' },
		deps: { value: undefined },
		depsTail: { value: undefined },
		[SIGNAL_HANDLE]: { get: () => true },
	});
	prototype[SIGNAL_BINDING_READ] = function () {
		assertAlive(this.owner);
		return SIGNAL_MAP_USED ? currentCell(this).last : this.last;
	};
	prototype[SIGNAL_BINDING_SUBSCRIBE] = function (
		notify: () => void,
		onRetire?: () => void,
		speculative?: boolean,
	): NativeReadSubscription {
		assertAlive(this.owner);
		const cell = SIGNAL_MAP_USED ? currentCell(this) : this;
		return attachObserver(
			cell as unknown as ScopedNode,
			onRetire === undefined ? notify : () => (cell.owner.retired ? onRetire() : notify()),
			true,
			speculative,
		);
	};
	prototype[SIGNAL_BINDING_RETIRED] = function (): boolean {
		return this.owner.retired;
	};
	prototype[SIGNAL_BINDING_IDENTITY] = function () {
		return { scope: 'instance' as const, nodeKey: '' };
	};
	prototype[NATIVE_DOM_VALUE] = function () {
		return this.get();
	};
}

function writeCell<T>(cell: PlainCell<T>, value: T | ((previous: T) => T)): void {
	// Outside any computation, guard or effect the write needs no further check.
	if (signalMode !== 0 || pureDepth !== 0 || activeNode !== undefined) {
		if (
			(signalMode & WRITE_GUARDED) !== 0 ||
			pureDepth !== 0 ||
			(activeNode !== undefined && (activeNode.flags & REACTIVE_KEYLESS_COMPUTED) !== 0)
		)
			throw new SignalWriteError();
	}
	assertAlive(cell.owner);
	if (changeReporter && signalMode & CHANGE_OBSERVED)
		changeReporter(cell as unknown as SignalHandle<unknown>, 'write');
	const next =
		typeof value === 'function'
			? untrack(() => pure(() => (value as (previous: T) => T)(cell.last)))
			: value;
	if (
		!same(cell.last, next) &&
		!(
			cell.flags & REACTIVE_CUSTOM_EQUALS &&
			!restoring &&
			untrack(() => cellEquals!.get(cell)!(cell.last, next))
		)
	) {
		if (journal && !journal.has(cell)) journal.add(cell, cell.last);
		cell.last = next;
		cell.revision++;
		inputVersion++;
		if (signalMode & CHANGE_OBSERVED)
			if (changeReporter) changeReporter(cell as unknown as SignalHandle<unknown>, 'change');
		const subs = cell.subs;
		if (subs !== undefined) {
			batchDepth++;
			try {
				propagateDirty(subs, executionDepth !== 0);
			} finally {
				batchDepth--;
			}
		}
	}
	if (batchDepth === 0 && (queueLength | effectLength) !== 0) flush();
}

type JournalNode = ScopedNode | PlainCell | PendingSlotLike;
type JournalEntry = { node: JournalNode; previous: unknown; next: unknown };

/**
 * The open transaction's journal: each writable signal it changed, in the order
 * of its first change, and the value it had before. Writes leave their fast
 * paths while WRITE_JOURNALED is set, so only a transaction's writes record.
 */
class Journal {
	declare readonly entries: JournalEntry[];
	declare private nodes: Set<JournalNode> | undefined;

	constructor() {
		this.entries = [];
		this.nodes = undefined;
	}

	has(node: JournalNode): boolean {
		const nodes = this.nodes;
		if (nodes !== undefined) return nodes.has(node);
		const entries = this.entries;
		for (let i = 0; i < entries.length; i++) if (entries[i].node === node) return true;
		return false;
	}

	add(node: JournalNode, previous: unknown): void {
		const entries = this.entries;
		// Small edits can check the journal directly. Bound the scan when a batch grows.
		let nodes = this.nodes;
		if (entries.length === 8) {
			nodes = this.nodes = new Set();
			for (const entry of entries) nodes.add(entry.node);
		}
		nodes?.add(node);
		entries.push({ node, previous, next: undefined });
	}
}

/**
 * While a transaction restores values a write compares by identity alone. An
 * undo or redo is an urgent write; a rollback also leaves pending values alone.
 */
let restoring: 0 | typeof RESTORING | typeof ROLLING_BACK = 0;
const RESTORING = 1;
const ROLLING_BACK = 2;

/**
 * Run `write` in a batch that records each signal it changes. If `write`
 * throws, or returns a promise, the signals it changed take back their values
 * before the batch ends, so no subscriber hears of them. A nested transaction's
 * changes join its parent's journal when it commits.
 */
export function signalTransaction<T>(write: () => T): SignalTransaction<T> {
	const parent = journal;
	const own = (journal = new Journal());
	setSignalMode(WRITE_JOURNALED, true);
	startSignalBatch();
	try {
		let value: T;
		try {
			value = write();
			if (isThenable(value)) throw new TypeError(formatClientError(369));
		} catch (error) {
			// Restoring records nothing: what the parent had before is still current.
			journal = null;
			setSignalMode(WRITE_JOURNALED, false);
			restore(own.entries, 'rollback');
			throw error;
		} finally {
			journal = parent;
			setSignalMode(WRITE_JOURNALED, parent !== null);
		}
		const changes: SignalChange[] = [];
		// Compact the journal into a private replay list, skipping pending and canceled
		// writes. Only the entries survive commit, independent of the public changes.
		const replay = own.entries;
		for (const entry of replay) {
			const { node, previous } = entry;
			if (parent !== null && !parent.has(node)) parent.add(node, previous);
			if (!(node instanceof PlainCell || isScopedNode(node))) continue;
			const next = node.last;
			if (!Object.is(previous, next)) {
				changes.push({ signal$: node as unknown as WritableSignal<unknown>, previous, next });
				entry.next = next;
				replay[changes.length - 1] = entry;
			}
		}
		if (replay.length !== changes.length) replay.length = changes.length;
		return {
			value,
			changes,
			undo: () => signalBatch(() => restore(replay, 'undo')),
			redo: () => signalBatch(() => restore(replay, 'redo')),
		};
	} finally {
		endSignalBatch();
	}
}

/**
 * Write each live signal's value exactly, even one its `equals` finds equal,
 * and put back each pending transition value a rollback recorded, if its
 * transition is still pending.
 */
function restore(entries: readonly JournalEntry[], mode: 'undo' | 'redo' | 'rollback'): void {
	restoring = mode === 'rollback' ? ROLLING_BACK : RESTORING;
	const redo = mode === 'redo';
	try {
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[redo ? i : entries.length - 1 - i];
			const key = entry.node;
			const value = redo ? entry.next : entry.previous;
			if (key instanceof PlainCell || isScopedNode(key)) {
				if (!key.owner.retired) key.set(() => value);
			} else if (keyed !== undefined) {
				restorePending(key, value);
			}
		}
	} finally {
		restoring = 0;
	}
}

/**
 * Compare a writable cell's writes with `equals` too, which only a rare cell
 * has. Its writes leave the fast path for the one that consults it, so the
 * common write never looks for one.
 */
export function setEquals<T>(cell: ScopedNode<T> | PlainCell<T>, equals: SignalEquals<T>): void {
	(cellEquals ??= new NodeMap()).set(cell, equals);
	cell.flags |= cell instanceof PlainCell ? REACTIVE_CUSTOM_EQUALS : REACTIVE_SLOW;
}

function matchesKeylessNativeDomHandle(this: NativeReadSource, handle: unknown): boolean {
	return (
		(handle instanceof PlainCell &&
			handle[NATIVE_DOM_VALUE] === PlainCell.prototype[NATIVE_DOM_VALUE] &&
			cellChannels.get(SIGNAL_MAP_USED ? currentCell(handle) : handle) === this) ||
		(handle instanceof PlainComputed &&
			handle[NATIVE_DOM_VALUE] === PlainComputed.prototype[NATIVE_DOM_VALUE] &&
			leanChannels.get(handle) === this)
	);
}
// An entirely keyless idle graph cannot change until a write or retirement.
let inputVersion = 0;
const cellChannels = /* @__PURE__ */ new NodeMap<PlainCell, NativeReadSource>();

// Forward-only reads don't retain empty map entries. A replacement may have
// the same numeric revision as the old cell, but cannot validate its read.
function currentCell(node: PlainCell): PlainCell;
function currentCell(node: ReactiveNode): ReactiveNode;
function currentCell(node: ReactiveNode): ReactiveNode {
	return (node as PlainCell)._current?.() ?? node;
}

function cellChannel(cell: PlainCell): NativeReadSource {
	let channel = cellChannels.get(cell);
	if (channel === undefined) {
		channel = {
			__matchesNativeDomHandle: matchesKeylessNativeDomHandle,
			getVersion: () => (SIGNAL_MAP_USED && currentCell(cell) !== cell ? NaN : cell.revision),
			subscribe(notify, speculative) {
				assertAlive(cell.owner);
				const live = SIGNAL_MAP_USED ? currentCell(cell) : cell;
				return attachObserver(live as unknown as ScopedNode, notify, true, speculative);
			},
			retired: () => cell.owner.retired,
		} as NativeReadSource & { __matchesNativeDomHandle: typeof matchesKeylessNativeDomHandle };
		cellChannels.set(cell, channel);
	}
	return channel;
}

/**
 * Without a downstream reader, only the forward dependencies belong to the
 * cached computation. Their link versions record what it read until it rejoins
 * the push graph. Drop sibling pointers too, so they cannot retain other readers.
 */
function disconnect(node: PlainComputed): void {
	if (node.flags & REACTIVE_DETACHED) return;
	const root = node;
	// A retirement hook may disconnect a reader before its source is invalidated.
	root.checkedAt = retirement ? -1 : inputVersion;
	let pending: PlainComputed[] | undefined;
	do {
		if (node.deps && !(node.flags & (REACTIVE_DETACHED | REACTIVE_RECURSED_CHECK))) {
			node.flags |= REACTIVE_DETACHED;
			for (let link: Link | undefined = node.deps; link; link = link.nextDep) {
				const dep = link.dep;
				link.version = (dep as ScopedNode).revision;
				detachLink(link);
				detached(dep, node);
				link.prevSub = link.nextSub = undefined;
				if (!dep.subs && dep instanceof PlainComputed) {
					if (dep.flags & (REACTIVE_DIRTY | REACTIVE_PENDING)) root.checkedAt = -1;
					dep.checkedAt = -1;
					(pending ??= []).push(dep);
				} else if (!(dep.flags & REACTIVE_KEYLESS_CELL)) {
					// Keyed or still connected inputs can change independently of keyless writes.
					root.checkedAt = -1;
				}
			}
		}
		if (!pending?.length) return;
		node = pending.pop()!;
	} while (true);
}

// Restore inputs before readers, so pending changes and watched counts propagate
// up the chain. Use an explicit stack like checkDirty for deep dependency graphs.
function reconnect(node: PlainComputed): void {
	let stack: Link[] | undefined;
	node.flags &= ~REACTIVE_DETACHED;
	let link = node.deps;
	while (link) {
		if (SIGNAL_MAP_USED) {
			const live = currentCell(link.dep);
			if (live !== link.dep) {
				// Only empty cells are released. Another reader can retain a different
				// empty cell between the read and subscribe, without a write. Rebase
				// that unchanged read instead of leaving a dirty node with no notice.
				const next = live as PlainCell;
				if ((link.dep as PlainCell).revision === link.version && next.last === undefined) {
					link.version = next.revision;
				} else {
					link.sub.flags |= REACTIVE_DIRTY;
				}
				link.dep = live;
			}
		}
		const dep = link.dep as ScopedNode;
		if (dep.flags & REACTIVE_DETACHED) {
			dep.flags &= ~REACTIVE_DETACHED;
			(stack ??= []).push(link);
			link = dep.deps;
			continue;
		}
		attachLink(link, dep.subsTail);
		if (dep.revision !== link.version || dep.owner?.retired) link.sub.flags |= REACTIVE_DIRTY;
		else if (dep.flags & (REACTIVE_PENDING | REACTIVE_DIRTY)) link.sub.flags |= REACTIVE_PENDING;
		link.version = -1;
		link = link.nextDep ?? stack?.pop();
	}
}

// Validate an idle chain from its inputs up. Reuse forward links during
// computation. A live or keyed input needs the regular push-graph checks.
function refreshIdle(node: PlainComputed): boolean {
	let parent: Link | undefined;
	let parents: Link[] | undefined;
	let link = node.deps;
	try {
		while (link) {
			const dep = link.dep as PlainCell | PlainComputed;
			if (dep.flags & REACTIVE_RECURSED_CHECK) throw new SignalCycleError('');
			if (dep.flags & (REACTIVE_DIRTY | REACTIVE_PENDING)) return false;
			if (dep.flags & REACTIVE_DETACHED) {
				if ((dep as PlainComputed).checkedAt !== inputVersion) {
					if (parent) (parents ??= []).push(parent);
					// A new branch of the input can try to read this unfinished parent.
					node.flags |= REACTIVE_RECURSED_CHECK;
					parent = link;
					node = dep as PlainComputed;
					link = node.deps;
					continue;
				}
			} else if (!(dep.flags & REACTIVE_KEYLESS_CELL) || dep.owner?.retired) return false;

			if (dep.revision !== link.version || (SIGNAL_MAP_USED && currentCell(dep) !== dep)) {
				node.checkedAt = inputVersion;
				if (!parent) {
					node.flags |= REACTIVE_DIRTY;
					return true;
				}
				node._update();
				if (
					node.checkedAt !== inputVersion ||
					!(node.flags & REACTIVE_DETACHED) ||
					node.flags & REACTIVE_DIRTY
				)
					return false;
			} else if (link.nextDep) {
				link = link.nextDep;
				continue;
			} else {
				node.checkedAt = inputVersion;
			}
			link = parent;
			if (link) {
				node = link.sub as PlainComputed;
				node.flags &= ~REACTIVE_RECURSED_CHECK;
				parent = parents?.pop();
			}
		}
		return true;
	} finally {
		while (parent) {
			parent.sub.flags &= ~REACTIVE_RECURSED_CHECK;
			parent = parents?.pop();
		}
	}
}

// The common idle read has only live, unchanged inputs. It needs no graph edits.
function inputsCurrent(node: PlainComputed): boolean {
	if (node.checkedAt === inputVersion) return true;
	for (let link = node.deps; link; link = link.nextDep) {
		const dep = link.dep as ScopedNode;
		if (
			dep.flags & (REACTIVE_DETACHED | REACTIVE_DIRTY | REACTIVE_PENDING) ||
			dep.revision !== link.version ||
			(SIGNAL_MAP_USED && currentCell(dep) !== dep) ||
			dep.owner?.retired
		)
			return false;
	}
	return true;
}

/**
 * Retire one keyless node, as its scope's retirement would: native views
 * invalidate once, public subscriptions end silently, and every other reader
 * recomputes, where reading it throws ScopeDisposedError. A cell moves to
 * `retired`, a retired owner of the same shape as its own, so its fast paths
 * keep their single check. A derived value lets go of its dependencies. Only
 * signal families call this, so applications without them ship none of it.
 * Callers batch, so the invalidations run once this returns.
 */
export function retireKeyless(
	node: PlainCell | PlainComputed,
	retired: GraphOwner,
	scopeKey: string,
): void {
	for (let link = node.subs; link !== undefined;) {
		const sub = link.sub;
		link = link.nextSub;
		if (!(sub instanceof SignalObserver)) continue;
		const notice = sub.native ? sub.notify : undefined;
		if (notice !== undefined && !queuedNotices.has(notice)) {
			queuedNotices.add(notice);
			queue[queueLength++] = notice;
		}
		stopObserver(sub);
	}
	const subs = node.subs;
	if (subs !== undefined) {
		propagateDirty(subs, executionDepth !== 0);
		while (node.subs) unlink(node.subs);
	}
	// Its observation has ended; a retained handle must not keep its hooks, or what they hold.
	if (watchDriver) watchDriver.retire(node);
	if (node instanceof PlainCell) {
		inputVersion++;
		(node as { owner: GraphOwner }).owner = retired;
		node.last = undefined;
		return;
	}
	if (node.flags & REACTIVE_DETACHED) node.deps = node.depsTail = undefined;
	else while (node.deps) unlink(node.deps, node);
	inputVersion++;
	node.revision++;
	node.getter = () => {
		throw new ScopeDisposedError(scopeKey);
	};
	node.last = undefined;
	node.flags = REACTIVE_MUTABLE | REACTIVE_DIRTY | REACTIVE_KEYLESS_COMPUTED | REACTIVE_VALUE_ONLY;
}

/** The native read source a render took from a keyless derived value, if one did. */
export function leanSource(node: PlainComputed): NativeReadSource | undefined {
	return leanChannels.get(node);
}

/** A node's own `watched` hook, which a family keeps when it adds its own. */
export function watchedHook(node: ReactiveNode): WatchHook['watched'] | undefined {
	return watchDriver ? getHook(node)?.watched : undefined;
}

/**
 * Observer counts for the nodes a `watched` hook depends on: the hooked node and
 * everything that reads it, directly or through derived values. Every reader of a
 * counted node is counted too, from the link that makes it one. A node counts the
 * readers that observe: effects and subscribers, and counted derived values that
 * something observes. Keyed derived values keep their links when unobserved, as scopes
 * own their producers, so this count rather than a link decides `watched`.
 * Installed by the first hook, so a graph without one checks a driver per link
 * and unlink and ships none of this.
 */
// Only nodes with a lifecycle need a record. Other nodes just forward observation.
type Observation = WatchHook | number;
let observations: NodeMap<ReactiveNode, Observation>;

interface WatchHook {
	count: number;
	watched: () => void | (() => void);
	cleanup: void | (() => void);
	generation: number;
	active: boolean;
}

export function setWatched(
	node: ScopedNode | PlainCell | PlainComputed,
	watched: WatchHook['watched'],
): void {
	if (!watchDriver) {
		markSignalWatchedUsed();
		SignalObserver.prototype.setObserved = setObserverObserved;
		observations = new NodeMap();
		pendingHooks = [];
		watchDriver = {
			link(dep, sub) {
				const state = observations.get(dep);
				if (state !== undefined) countLink(dep, sub, state);
			},
			unlink(dep, sub) {
				const state = observations.get(dep);
				if (state !== undefined && (sub === null || observing(sub)))
					changeObservation(dep, state, -1);
			},
			// Its readers keep their links until they next read it; its observation ends now.
			retire(cell) {
				const hook = getHook(cell);
				if (hook) {
					stopWatch(hook);
					observations.set(cell, hook.count);
				}
			},
		};
	}
	countObservers(node, { count: 0, watched, cleanup: undefined, generation: 0, active: false });
}

function getHook(node: ReactiveNode): WatchHook | undefined {
	const state = observations.get(node);
	return typeof state === 'object' ? state : undefined;
}

function observing(sub: ReactiveNode): boolean {
	const state = observations.get(sub);
	const count = typeof state === 'object' ? state.count : state;
	return count !== undefined
		? count > 0
		: (sub.flags & (REACTIVE_MUTABLE | REACTIVE_WATCHING | REACTIVE_SPECULATIVE)) ===
				REACTIVE_WATCHING;
}

/** Starts counting a node's observers; none of its own dependencies is counted yet. */
function countObservers(node: ReactiveNode, hook?: WatchHook): void {
	let count = 0;
	for (let link = node.subs; link; link = link.nextSub) {
		const sub = link.sub;
		if (sub.flags & REACTIVE_MUTABLE && !observations.has(sub)) countObservers(sub);
		if (observing(sub)) count++;
	}
	if (hook) hook.count = count;
	observations.set(node, hook ?? count);
	if (count && hook) startWatch(node, hook);
}

function countLink(dep: ReactiveNode, sub: ReactiveNode, state: Observation): void {
	if (sub.flags & REACTIVE_MUTABLE && !observations.has(sub)) countObservers(sub);
	if (!observing(sub)) return;
	// A computation has not consumed its newly linked dependency yet. Hide that
	// edge from recursive-write checks while setup publishes its initial value;
	// writes to dependencies consumed earlier still invalidate the computation.
	const tail = sub.depsTail;
	const hide = !!(sub.flags & REACTIVE_RECURSED_CHECK) && tail?.dep === dep;
	if (hide) sub.depsTail = tail!.prevDep;
	try {
		changeObservation(dep, state, 1);
	} finally {
		if (hide && (tail!.prevDep ? tail!.prevDep.nextDep === tail : sub.deps === tail))
			sub.depsTail = tail;
	}
	// Starting a source can synchronously invalidate the derived value being
	// linked. Finish that read before its new observer sees the value.
	if (dep.flags & (REACTIVE_DIRTY | REACTIVE_PENDING) && !(dep.flags & REACTIVE_RECURSED_CHECK)) {
		if (SIGNAL_LEAN_COMPUTED_USED && dep.flags & REACTIVE_KEYLESS_COMPUTED)
			(dep as PlainComputed)._refresh();
		else if (isScopedNode(dep)) refresh(dep);
	}
}

// Nested transitions append their own hooks after those of the calling transition.
let pendingHooks: ReactiveNode[];

/** Count the whole dependency tree before a hook can synchronously rewire it. */
function changeObservation(node: ReactiveNode, state: Observation, delta: 1 | -1): void {
	const start = pendingHooks.length;
	try {
		collectHooks(node, state, delta);
		for (let i = start; i < pendingHooks.length; i++) {
			const hooked = pendingHooks[i]!;
			const hook = getHook(hooked);
			if (!hook) continue;
			if (delta === 1 && hook.count > 0) startWatch(hooked, hook);
			else if (delta === -1 && hook.count === 0) stopWatch(hook);
		}
	} finally {
		// Popping keeps the small backing store reusable. Truncate after a wide traversal.
		if (pendingHooks.length > 64) pendingHooks.length = start;
		else while (pendingHooks.length > start) pendingHooks.pop();
	}
}

/** Only a first or last reader changes its sources' counts. Start sources first, stop them last. */
function collectHooks(node: ReactiveNode, state: Observation, delta: 1 | -1): void {
	const hasHook = typeof state === 'object';
	const count = (hasHook ? state.count : state) + delta;
	if (hasHook) state.count = count;
	else observations.set(node, count);
	if (count !== (delta === 1 ? 1 : 0)) return;
	if (delta === -1 && hasHook) pendingHooks.push(node);
	for (let link = node.deps; link; link = link.nextDep) {
		const depState = observations.get(link.dep);
		if (depState !== undefined) collectHooks(link.dep, depState, delta);
	}
	if (delta === 1 && hasHook) pendingHooks.push(node);
}

function startWatch(node: ReactiveNode, hook: WatchHook): void {
	if (hook.active) return;
	hook.active = true;
	const generation = ++hook.generation;
	const cleanup = runHook(hook.watched);
	if (hook.generation === generation && observations.get(node) === hook) hook.cleanup = cleanup;
	else if (typeof cleanup === 'function') runHook(cleanup);
}

function stopWatch(hook: WatchHook): void {
	if (!hook.active) return;
	hook.active = false;
	hook.generation++;
	const cleanup = hook.cleanup;
	hook.cleanup = undefined;
	if (typeof cleanup === 'function') runHook(cleanup);
}

/**
 * A hook runs inside another node's link or unlink, so its error is reported rather
 * than thrown: the read, stop or disposal that reached it still completes.
 */
function runHook(hook: () => void | (() => void)): void | (() => void) {
	// A committed observer can gain or lose a dependency while a derived value
	// is being checked, and a direct DOM binding subscribes while it renders.
	// Its lifecycle is imperative even inside that pure read or guarded render,
	// so a source may publish its current value as it starts.
	const previousNode = activeNode;
	const previousDepth = pureDepth;
	const previousHook = runningWatchHook;
	const previousGuard = isNativeWriteGuarded();
	activeNode = undefined;
	pureDepth = 0;
	runningWatchHook = true;
	if (previousGuard) endNativeWriteGuard(false);
	try {
		return untrack(hook);
	} catch (error) {
		const report = (globalThis as { reportError?: (error: unknown) => void }).reportError;
		if (typeof report === 'function') report(error);
		else console.error(error);
	} finally {
		activeNode = previousNode;
		pureDepth = previousDepth;
		runningWatchHook = previousHook;
		if (previousGuard) endNativeWriteGuard(true);
	}
}

function readCellOther<T>(cell: PlainCell<T>): T {
	assertAlive(cell.owner);
	const reader = activeNode;
	if (reader !== undefined) {
		linkDependency(cell, reader, trackingCycle);
		if (cell.owner !== reader.owner) addOwner(cell.owner);
	}
	if (getNativeReadObserver()) {
		const channel = cellChannel(cell);
		reportNativeRead(channel, cell.revision);
	}
	return cell.last;
}

/**
 * A keyless derived value, `scope.derived$(null, compute)`: the shape of
 * alien-signals' computed, joined to the same graph. It belongs to no scope:
 * it keeps no provenance and is never serialized, inspected, reseeded or staged
 * by a transition. A throw is rethrown to its readers until a dependency
 * changes; a thrown thenable is rethrown and computed again on the next read.
 */
export class PlainComputed<T = any> implements ReactiveNode {
	// Assigned in the constructor, as PlainCell's are.
	declare deps: ReactiveNode['deps'];
	declare depsTail: ReactiveNode['depsTail'];
	declare subs: ReactiveNode['subs'];
	declare subsTail: ReactiveNode['subsTail'];
	declare flags: ReactiveFlags;
	declare revision: number;
	declare checkedAt: number;
	declare last: unknown;
	declare getter: () => T;
	declare readonly valueOnly: true;
	declare readonly kind: 'derived';
	declare readonly key: '';
	declare readonly owner: undefined;
	declare readonly plain: undefined;
	declare readonly [SIGNAL_HANDLE]: true;
	declare [SIGNAL_BINDING_READ]: () => T;
	declare [SIGNAL_BINDING_SUBSCRIBE]: (
		notify: () => void,
		onRetire?: () => void,
		speculative?: boolean,
	) => NativeReadSubscription;
	declare [SIGNAL_BINDING_IDENTITY]: () => { readonly scope: 'instance'; readonly nodeKey: '' };
	declare [NATIVE_DOM_VALUE]: () => T;

	constructor(getter: () => T) {
		if (!leanComputedReady) installLeanComputed();
		this.flags =
			REACTIVE_MUTABLE | REACTIVE_DIRTY | REACTIVE_KEYLESS_COMPUTED | REACTIVE_VALUE_ONLY;
		this.subs = undefined;
		this.subsTail = undefined;
		this.deps = undefined;
		this.depsTail = undefined;
		this.revision = 0;
		this.checkedAt = -1;
		this.last = undefined;
		this.getter = getter;
	}

	_update(): boolean {
		return this.flags & (REACTIVE_FAILED | REACTIVE_DETACHED) ||
			signalMode & (READ_OBSERVED | CHANGE_OBSERVED)
			? updateLeanTracked(this)
			: recomputeLean(this);
	}

	_propagate(firstSub: Link, innerWrite: boolean): void {
		propagate(firstSub, innerWrite);
	}

	_refresh(): void {
		refreshLean(this);
	}

	_refreshObserver(flags: ReactiveFlags): boolean {
		if (flags & (REACTIVE_DIRTY | REACTIVE_PENDING)) {
			let dirty = (flags & REACTIVE_DIRTY) !== 0;
			if (!dirty) {
				pureDepth++;
				try {
					dirty = checkDirty(this.deps!, this);
				} catch {
					pureDepth--;
					return false;
				}
				pureDepth--;
				if (!dirty) this.flags = flags & ~REACTIVE_PENDING;
			}
			if (dirty && this._update() && this.subs !== undefined) shallowPropagate(this.subs);
		}
		return (this.flags & REACTIVE_FAILED) === 0;
	}

	_linkDetached(dep: ReactiveNode, prevDep: Link | undefined): void {
		linkDetached(dep, this, prevDep);
	}

	_reconnect(): void {
		reconnect(this);
	}

	_disconnect(): void {
		disconnect(this);
	}

	get(): T {
		const flags = this.flags;
		if (
			(flags &
				(REACTIVE_DIRTY |
					REACTIVE_PENDING |
					REACTIVE_RECURSED_CHECK |
					REACTIVE_FAILED |
					REACTIVE_DETACHED)) !==
				0 &&
			(flags !==
				(REACTIVE_MUTABLE | REACTIVE_DETACHED | REACTIVE_KEYLESS_COMPUTED | REACTIVE_VALUE_ONLY) ||
				this.checkedAt !== inputVersion)
		)
			refreshLean(this, true);
		const reader = activeNode;
		if (reader !== undefined) linkDependency(this, reader, trackingCycle);
		if ((signalMode & READ_OBSERVED) !== 0) reportLeanRead(this);
		return this.last as T;
	}

	latest(): T | undefined;
	latest<F>(fallback: F): T | F;
	latest<F>(fallback?: F): T | F | undefined {
		try {
			refreshLean(this);
		} catch {
			return fallback;
		}
		return this.last as T;
	}

	snapshot(): SignalSnapshot<T> {
		try {
			refreshLean(this);
		} catch (error) {
			return Object.freeze(
				isThenable(error) ? pendingState(error).snapshot : errorState(error).snapshot,
			) as SignalSnapshot<T>;
		}
		return Object.freeze(readyState(this.last as T).snapshot);
	}

	/** Subscriptions do not deliver an initial notification. */
	subscribe(notify: () => void): () => void {
		assertWritable();
		if (typeof notify !== 'function') throw new TypeError(formatClientError(165));
		return attachObserver(this as unknown as ScopedNode, notify, false);
	}
}

let leanComputedReady = false;
function installLeanComputed(): void {
	leanComputedReady = true;
	markSignalScopeDerivedUsed();
	markSignalLeanComputedUsed();
	markSignalTrackingUsed();
	untrackActive = runWithoutActive;
	const prototype = PlainComputed.prototype;
	Object.defineProperties(prototype, {
		valueOnly: { value: true },
		kind: { value: 'derived' },
		key: { value: '' },
		owner: { value: undefined },
		plain: { value: undefined },
		[SIGNAL_HANDLE]: { get: () => true },
	});
	prototype[SIGNAL_BINDING_READ] = function () {
		const observer = setNativeReadObserver(null);
		try {
			return this.get();
		} finally {
			setNativeReadObserver(observer);
		}
	};
	prototype[SIGNAL_BINDING_SUBSCRIBE] = function (
		notify: () => void,
		_onRetire?: () => void,
		speculative?: boolean,
	): NativeReadSubscription {
		return attachObserver(this as unknown as ScopedNode, notify, true, speculative);
	};
	prototype[SIGNAL_BINDING_IDENTITY] = function () {
		return { scope: 'instance' as const, nodeKey: '' };
	};
	prototype[NATIVE_DOM_VALUE] = function () {
		return this.get();
	};
}

const leanChannels = /* @__PURE__ */ new NodeMap<PlainComputed, NativeReadSource>();

function leanChannel(node: PlainComputed): NativeReadSource {
	let channel = leanChannels.get(node);
	if (channel === undefined) {
		channel = {
			__matchesNativeDomHandle: matchesKeylessNativeDomHandle,
			refreshDerived() {
				const flags = node.flags;
				if (
					signalMode & READS_SPECIAL ||
					flags & (REACTIVE_RECURSED_CHECK | REACTIVE_DETACHED | REACTIVE_FAILED)
				)
					return false;
				if (node._refreshObserver(flags)) return true;
				// A check isn't the read that suspends. Deliver its thenable to
				// the component before allowing the next read to retry.
				if (node.flags & REACTIVE_FAILED && node.flags & REACTIVE_DIRTY)
					node.flags = (node.flags & ~REACTIVE_DIRTY) | REACTIVE_UNREAD_THENABLE;
				return false;
			},
			// Not told of a change, so while one may have reached it no earlier read is reusable.
			getVersion: () => {
				if (node.flags & REACTIVE_RECURSED_CHECK) return NaN;
				if (node.flags & REACTIVE_DETACHED && !inputsCurrent(node)) {
					reconnect(node);
					disconnect(node);
				}
				return node.flags & (REACTIVE_DIRTY | REACTIVE_PENDING) ? NaN : node.revision;
			},
			subscribe: (notify, speculative) =>
				attachObserver(node as unknown as ScopedNode, notify, 'derived', speculative),
		} as NativeReadSource & { __matchesNativeDomHandle: typeof matchesKeylessNativeDomHandle };
		leanChannels.set(node, channel);
	}
	return channel;
}

function reportLeanRead(node: PlainComputed): void {
	const channel = leanChannel(node);
	reportNativeRead(channel, node.revision);
}

/** Bring a keyless derived value up to date, or rethrow what its computation threw. */
function refreshLean(node: PlainComputed, trackFailure = false): void {
	if (node.flags & REACTIVE_RECURSED_CHECK) throw new SignalCycleError('');
	if (node.flags & REACTIVE_DETACHED) {
		if (
			!(node.flags & (REACTIVE_DIRTY | REACTIVE_PENDING)) &&
			(node.checkedAt === inputVersion || refreshIdle(node) || inputsCurrent(node))
		) {
			if (!(node.flags & (REACTIVE_DIRTY | REACTIVE_FAILED))) return;
		} else reconnect(node);
	}
	const flags = node.flags;
	if (flags & (REACTIVE_DIRTY | REACTIVE_PENDING)) {
		let dirty = (flags & REACTIVE_DIRTY) !== 0;
		if (!dirty) {
			pureDepth++;
			try {
				dirty = checkDirty(node.deps!, node);
			} finally {
				pureDepth--;
			}
			if (!dirty) node.flags = flags & ~REACTIVE_PENDING;
		}
		if (dirty && node._update() && node.subs !== undefined) shallowPropagate(node.subs);
	}
	if (
		!(node.flags & REACTIVE_DETACHED) &&
		!node.subs &&
		(!trackFailure || !activeNode || activeNode.flags & REACTIVE_DETACHED)
	)
		disconnect(node);
	if (node.flags & REACTIVE_FAILED) {
		if (node.flags & REACTIVE_UNREAD_THENABLE)
			node.flags = (node.flags & ~REACTIVE_UNREAD_THENABLE) | REACTIVE_DIRTY;
		if (trackFailure) {
			if (activeNode !== undefined) linkDependency(node, activeNode, trackingCycle);
			if ((signalMode & READ_OBSERVED) !== 0) reportLeanRead(node);
		}
		if (node.flags & REACTIVE_FAILED) throw node.last;
	}
}

/** Only a watched write that invalidates an active computation needs stabilization. */
function stabilizeLean(node: PlainComputed, previous: unknown): boolean {
	let rounds = 0;
	do {
		if (++rounds > 100) throw new SignalCycleError('');
		node.last = previous;
		recomputeLeanDetached(node, true);
	} while (node.flags & REACTIVE_RECURSED);
	return (node.flags & REACTIVE_FAILED) !== 0 || !same(previous, node.last);
}

/** Record an error thrown by a keyless computation, kept out of recomputeLean so the hot path inlines. */
function failLean(node: PlainComputed, error: unknown): unknown {
	// A thrown thenable is computed again once its readers retry.
	node.flags |= isThenable(error) ? REACTIVE_FAILED | REACTIVE_DIRTY : REACTIVE_FAILED;
	return error;
}

/** Rare recomputeLean exit when the computation failed or was invalidated mid-run. */
function finishLeanSpecial(
	node: PlainComputed,
	previous: unknown,
	value: unknown,
	threw: boolean,
	flags: ReactiveFlags,
): boolean {
	if (threw) {
		value = failLean(node, value);
		flags = node.flags;
	}
	const changed = (flags & REACTIVE_FAILED) !== 0 || !same(previous, value);
	if (changed) node.last = value;
	const committed = flags & REACTIVE_RECURSED ? stabilizeLean(node, previous) : changed;
	if (committed) node.revision++;
	return committed;
}

/** Recompute a connected keyless derived value; kept compact so TurboFan inlines it into checkDirty. */
function recomputeLean(node: PlainComputed): boolean {
	node.depsTail = undefined;
	node.flags =
		REACTIVE_MUTABLE | REACTIVE_RECURSED_CHECK | REACTIVE_KEYLESS_COMPUTED | REACTIVE_VALUE_ONLY;
	const previousNode = activeNode;
	// Being the active node rejects writes (assertWritable) and keeps no provenance (addOwner).
	activeNode = node;
	let value: unknown;
	let threw = false;
	try {
		++trackingCycle;
		value = node.getter();
	} catch (error) {
		value = error;
		threw = true;
	}
	activeNode = previousNode;
	const tail = node.depsTail as Link | undefined;
	const obsolete = tail !== undefined ? tail.nextDep : node.deps;
	if (obsolete !== undefined) unlinkObsolete(node, obsolete);
	const flags = (node.flags &= ~REACTIVE_RECURSED_CHECK);
	const previous = node.last;
	if (threw || (flags & REACTIVE_RECURSED) !== 0) {
		return finishLeanSpecial(node, previous, value, threw, flags);
	}
	if (
		previous === value
			? value !== 0 || 1 / (previous as number) === 1 / (value as number)
			: value !== value && previous !== previous
	)
		return false;
	node.last = value;
	node.revision++;
	return true;
}

/** Recompute a detached or stabilizing keyless derived value, saving idleInputs across nested runs. */
function recomputeLeanDetached(node: PlainComputed, inStabilization?: boolean): boolean {
	node.depsTail = undefined;
	node.flags =
		REACTIVE_MUTABLE |
		REACTIVE_RECURSED_CHECK |
		REACTIVE_KEYLESS_COMPUTED |
		REACTIVE_VALUE_ONLY |
		(node.flags & REACTIVE_DETACHED);
	const previousInputs = idleInputs;
	idleInputs = undefined;
	const previousNode = activeNode;
	activeNode = node;
	let value: unknown;
	try {
		++trackingCycle;
		value = node.getter();
	} catch (error) {
		value = failLean(node, error);
	} finally {
		idleInputs = previousInputs;
		activeNode = previousNode;
		const tail = node.depsTail as Link | undefined;
		const obsolete = tail !== undefined ? tail.nextDep : node.deps;
		if (obsolete !== undefined) unlinkObsolete(node, obsolete);
		node.flags &= ~REACTIVE_RECURSED_CHECK;
	}
	const previous = node.last;
	const changed = (node.flags & REACTIVE_FAILED) !== 0 || !same(previous, value);
	if (changed) node.last = value;
	if (inStabilization) return changed;
	const committed = node.flags & REACTIVE_RECURSED ? stabilizeLean(node, previous) : changed;
	if (committed) node.revision++;
	return committed;
}

function updateLeanTracked(node: PlainComputed): boolean {
	// After a failure any result is a change: the held error equals no value.
	if (node.flags & REACTIVE_FAILED) node.last = NO_FAILURE;
	// A render collecting reads must not see this computation's own reads.
	const observer = (signalMode & READ_OBSERVED) !== 0 ? setNativeReadObserver(null) : null;
	let changed: boolean;
	try {
		changed = node.flags & REACTIVE_DETACHED ? recomputeLeanDetached(node) : recomputeLean(node);
	} finally {
		if (observer !== null) setNativeReadObserver(observer);
	}
	if (changed && signalMode & CHANGE_OBSERVED)
		if (changeReporter) changeReporter(node as unknown as SignalHandle<unknown>, 'change');
	return changed;
}

/**
 * A scope's effect: a computation run for what it does, not for a value. It runs
 * at once, tracking what it reads, and again in the batch's delivery once any of
 * that changes, after its previous run's cleanup. Its runs may write signals.
 */
export class EffectNode implements ReactiveNode {
	// Assigned in the constructor, as PlainCell's are.
	declare deps: ReactiveNode['deps'];
	declare depsTail: ReactiveNode['depsTail'];
	declare flags: ReactiveFlags;
	declare cleanup: (() => void) | undefined;
	/** Neighbours in its scope's ring of effects, which the scope stops when it retires. */
	declare prev: EffectNode | undefined;
	declare next: EffectNode | undefined;
	declare run: (() => void | (() => void)) | undefined;
	declare readonly owner: undefined;

	constructor(run: (() => void | (() => void)) | undefined) {
		if (!effectReady) installEffectReady();
		this.flags = REACTIVE_WATCHING | REACTIVE_EFFECT;
		this.run = run;
		this.cleanup = undefined;
		this.deps = undefined;
		this.depsTail = undefined;
		this.prev = undefined;
		this.next = undefined;
	}

	_notify(): void {
		if (this.flags & REACTIVE_QUEUED) return;
		this.flags |= REACTIVE_QUEUED;
		effectQueue[effectLength++] = this;
	}

	/** Run an effect whose dependencies a change reached, if one of them did change. */
	_run(): void {
		// A stopped effect can still sit in the queue.
		if (this.run === undefined) return;
		// Delivered, it can be queued again even if its cleanup or check throws below.
		const flags = (this.flags &= ~REACTIVE_QUEUED);
		if (!(flags & REACTIVE_DIRTY)) {
			if (!(flags & REACTIVE_PENDING) || this.deps === undefined) {
				this.flags = REACTIVE_WATCHING | REACTIVE_EFFECT;
				return;
			}
			// Bringing dependencies up to date is a read, as refresh() makes it.
			let dirty: boolean;
			pureDepth++;
			try {
				dirty = checkDirty(this.deps, this);
			} catch (error) {
				pureDepth--;
				if (error instanceof ScopeDisposedError) return stopEffect(this);
				throw error;
			}
			pureDepth--;
			if (!dirty) {
				this.flags = REACTIVE_WATCHING | REACTIVE_EFFECT;
				return;
			}
		}
		executeEffect(this);
	}

	_stopRing(): void {
		while (this.next !== this) stopEffect(this.next!);
	}
}

let effectReady = false;
function installEffectReady(): void {
	effectReady = true;
	markSignalEffectsUsed();
	markSignalTrackingUsed();
	untrackActive = runWithoutActive;
	// An effect keeps no provenance: its reads see no owner of its own.
	Object.defineProperty(EffectNode.prototype, 'owner', { value: undefined });
}

/** A ring of effects, entered through `head`, a sentinel that never runs. */
export function addEffect(head: EffectNode, effect: EffectNode): void {
	markSignalEffectsUsed();
	const last = head.prev!;
	effect.prev = last;
	effect.next = head;
	last.next = effect;
	head.prev = effect;
}

export function effectRing(): EffectNode {
	const head = new EffectNode(undefined);
	head.prev = head.next = head;
	return head;
}

function unlinkEffectObsolete(effect: EffectNode, obsolete: Link): void {
	let link: Link | undefined = obsolete;
	do {
		link = unlink(link, effect);
	} while (link !== undefined);
}

function finishEffectError(
	effect: EffectNode,
	previousNode: ScopedNode | EffectNode | PlainComputed | undefined,
	error: unknown,
): void {
	executionDepth--;
	activeNode = previousNode;
	effect.flags &= ~REACTIVE_RECURSED_CHECK;
	const tail = effect.depsTail as Link | undefined;
	const obsolete = tail !== undefined ? tail.nextDep : effect.deps;
	if (obsolete !== undefined) unlinkEffectObsolete(effect, obsolete);
	// An owner it read has retired: like a public subscription, the effect ends silently.
	if (error instanceof ScopeDisposedError) {
		effect.run = undefined;
		stopEffect(effect);
		return;
	}
	if (effect.run === undefined) stopEffect(effect);
	throw error;
}

export function executeEffect(effect: EffectNode): void {
	const run = effect.run;
	if (run === undefined) return;
	const cleanup = effect.cleanup;
	if (cleanup !== undefined) {
		// Watching again first: if the cleanup throws, the next change still reaches it.
		effect.flags = REACTIVE_WATCHING | REACTIVE_EFFECT;
		effect.cleanup = undefined;
		untrack(cleanup);
	}
	effect.depsTail = undefined;
	effect.flags = REACTIVE_WATCHING | REACTIVE_RECURSED_CHECK | REACTIVE_EFFECT;
	const previousNode = activeNode;
	activeNode = effect;
	executionDepth++;
	let next: void | (() => void);
	try {
		++trackingCycle;
		next = run();
	} catch (error) {
		finishEffectError(effect, previousNode, error);
		return;
	}
	executionDepth--;
	activeNode = previousNode;
	effect.flags &= ~REACTIVE_RECURSED_CHECK;
	if (typeof next === 'function') effect.cleanup = next;
	const tail = effect.depsTail as Link | undefined;
	const obsolete = tail !== undefined ? tail.nextDep : effect.deps;
	if (obsolete !== undefined) unlinkEffectObsolete(effect, obsolete);
	if (effect.run === undefined) stopEffect(effect);
}

/** Stop an effect: it runs its last cleanup and never runs again. */
export function stopEffect(effect: EffectNode): void {
	effect.run = undefined;
	const prev = effect.prev;
	if (prev !== undefined) {
		prev.next = effect.next;
		effect.next!.prev = prev;
		effect.prev = effect.next = undefined;
	}
	while (effect.deps) unlink(effect.deps, effect);
	effect.flags = REACTIVE_NONE;
	const cleanup = effect.cleanup;
	effect.cleanup = undefined;
	if (cleanup !== undefined) untrack(cleanup);
}

/** A retiring owner keeps the observer in its set, which it then clears at once. */
export function stopObserver(observer: SignalObserver, retiring?: boolean): void {
	const node = observer.node;
	if (!node) return;
	const at = observer.queuedAt;
	if (at !== 0) {
		queue[at - 1] = undefined;
		observer.queuedAt = 0;
	}
	if (!retiring) node.owner?.observers.delete(observer);
	while (observer.deps) unlink(observer.deps, observer);
	// Cleared last, so a stop the native stack interrupts can run again.
	observer.flags = REACTIVE_NONE;
	observer.node = undefined;
	observer.notify = undefined;
	observer.previous = undefined;
	observer.value = undefined;
}

/**
 * A redeclared facade presents one render's new definition through a private
 * node in the same owner. It is not registered by key, so committed readers,
 * seeds and candidate frames never observe it. Acceptance installs its state in
 * the canonical node and moves the render's consumers there; its native sources
 * then forward, so witnesses taken during the render stay valid.
 */
interface DeclarationView {
	readonly canonical: ScopedNode;
	/** A candidate frame forks a view exactly like the cell it presents. */
	readonly fork: DeclarationViewFork;
	retired: boolean;
	promoted: boolean;
	viewRevision: number;
	canonicalRevision: number;
}

export type DeclarationViewFork = (
	target: ScopedNode,
	context: CandidateContext,
) => CandidateProducer | undefined;

export function createDeclarationView<T>(
	canonical: ScopedNode<T>,
	fork?: (target: ScopedNode<T>, context: CandidateContext) => CandidateProducer | undefined,
): ScopedNode<T> {
	installDerivedGraph();
	const view = new ScopedNode<T>(canonical.owner, canonical.key, canonical.kind);
	// Retained values survive a changed definition, as they survive a changed selection.
	view.last = canonical.last;
	setNodeLastState(view, getNodeLastState(canonical));
	view.hasLast = canonical.hasLast;
	const record: DeclarationView = {
		canonical,
		fork: fork as DeclarationViewFork,
		retired: false,
		promoted: false,
		viewRevision: NaN,
		canonicalRevision: NaN,
	};
	// Its native sources forward once accepted; they are created on first read.
	(declarationViews ??= new NodeMap()).set(view, record);
	return view;
}

/** Bind a staged declaration to the cell that survives acceptance or discard. */
export function getCanonicalBindingHandle<T>(handle: SignalHandle<T>): SignalHandle<T> {
	return declarationViews?.get(handle as ScopedNode)?.canonical ?? handle;
}

export function isDeclarationView(node: unknown): boolean {
	return declarationViews?.has(node as ScopedNode) === true;
}

/** The fork of a live view, or undefined for any other unregistered node. */
export function declarationViewFork(node: ScopedNode): DeclarationViewFork | undefined {
	const record = declarationViews?.get(node);
	return record === undefined || record.retired ? undefined : record.fork;
}

/** A promoted or released view no longer stands for its render's handle. */
export function isRetiredDeclarationView(node: unknown): boolean {
	return declarationViews?.get(node as ScopedNode)?.retired === true;
}

function retireDeclarationView(view: ScopedNode, record: DeclarationView): void {
	record.retired = true;
	const pending =
		SIGNAL_PENDING_USED && pendingSignals ? keyed!.Node.pendingSlotOf(view) : undefined;
	if (pending !== undefined) pendingSignals!.drop(pending);
	dequeue(view);
	// A retired view never evaluates again. Its readers still wake when the
	// thenable it threw settles, without that thenable retaining the view.
	const wakeup = getNodeWakeup(view);
	if (wakeup) wakeup.node = undefined;
	view.compute = undefined;
	setNodeInvalidateAttempt(view, undefined);
	while (view.deps) unlink(view.deps, view);
	view.flags =
		REACTIVE_MUTABLE | REACTIVE_WATCHING | REACTIVE_SLOW | (view.flags & REACTIVE_SCOPED_STATIC);
}

/**
 * Whether committed readers could tell the view's result from the cell's. A
 * render that redeclares a cell on every pass presents the same pending read or
 * error through a new view each time, and publishing it would render those
 * readers, and redeclare the cell, again without end. An equal result keeps the
 * cell's own snapshot instead.
 *
 * A pending view with a different waiter may keep the committed presentation
 * if its wakeup is live, the committed cell is current, and dependency order
 * and owner provenance match. The accepted view transfers its own waiter so
 * subsequent reads do not follow the displaced pending source.
 */
function sameViewResult(node: ScopedNode, view: ScopedNode, state: NodeState): boolean {
	const committed = getNodeState(node);
	if (committed === undefined) return false;
	if (sameState(committed, state)) return true;
	if (
		committed.snapshot.status !== 'pending' ||
		state.snapshot.status !== 'pending' ||
		node.flags & (REACTIVE_DIRTY | REACTIVE_PENDING) ||
		!sameState(committed, { ...state, waiting: committed.waiting })
	)
		return false;
	const previousWakeup = getNodeWakeup(node);
	const viewWakeup = getNodeWakeup(view);
	if (
		!previousWakeup ||
		!viewWakeup ||
		previousWakeup.settled ||
		viewWakeup.settled ||
		committed.waiting !== previousWakeup.promise ||
		state.waiting !== viewWakeup.promise
	)
		return false;
	let link = node.deps;
	for (let read = view.deps; read; read = read.nextDep) {
		if (link === undefined || link.dep !== read.dep) return false;
		link = link.nextDep;
	}
	return link === undefined;
}

/** The caller has already transferred producer authority from the view's binding. */
export function promoteDeclarationView(view: ScopedNode, node: ScopedNode): void {
	const record = declarationViews?.get(view);
	if (record === undefined || record.retired || record.canonical !== node) return;
	dequeue(view);
	const state = getNodeState(view);
	// A settled view waiter cannot represent a current pending result. Re-read
	// the accepted definition before presenting it to committed consumers.
	const viewWakeup = getNodeWakeup(view);
	const settledPending =
		state?.snapshot.status === 'pending' &&
		viewWakeup !== undefined &&
		viewWakeup.promise === state.waiting &&
		viewWakeup.settled;
	// An evaluated view may also have been invalidated by one of its graph
	// dependencies before acceptance, whatever it presented; preserve that
	// evidence on the cell.
	const invalidated = state === undefined ? 0 : view.flags & (REACTIVE_DIRTY | REACTIVE_PENDING);
	const retry = Boolean(invalidated || settledPending);
	const currentChanged = state !== undefined && !sameViewResult(node, view, state);
	while (node.deps) unlink(node.deps, node);
	for (let link = view.deps; link; link = link.nextDep)
		linkDependency(link.dep, node, ++trackingCycle);
	const viewLastState = getNodeLastState(view);
	const nodeLastState = getNodeLastState(node);
	const retainedChanged =
		node.hasLast !== view.hasLast ||
		!Object.is(node.last, view.last) ||
		(viewLastState ? !sameState(nodeLastState, viewLastState) : nodeLastState !== undefined);
	// Transfer the accepted view waiter and wake readers of the displaced state.
	// The cell then waits on what the view's evaluation threw.
	if (currentChanged) {
		const previousWakeup = getNodeWakeup(node);
		commitState(node, state);
		if (state.snapshot.status === 'pending' && previousWakeup?.promise !== state.waiting) {
			previousWakeup?.resolve();
			const nextWakeup = viewWakeup?.promise === state.waiting ? viewWakeup : undefined;
			setNodeWakeup(node, nextWakeup);
			if (nextWakeup) {
				setNodeWakeup(view, undefined);
				nextWakeup.node = node;
			}
		}
	} else {
		const nodeState = getNodeState(node);
		if (
			state?.snapshot.status === 'pending' &&
			nodeState?.snapshot.status === 'pending' &&
			viewWakeup?.promise === state.waiting &&
			getNodeWakeup(node) !== viewWakeup
		) {
			const previousWakeup = getNodeWakeup(node);
			setNodeState(node, { ...state, snapshot: nodeState.snapshot });
			setNodeWakeup(node, viewWakeup);
			setNodeWakeup(view, undefined);
			if (viewWakeup) viewWakeup.node = node;
			previousWakeup?.resolve();
		}
	}
	if (getNodeLastState(node)?.owners !== viewLastState?.owners) releaseRetainedOwners(node);
	node.last = view.last;
	setNodeLastState(node, viewLastState);
	node.hasLast = view.hasLast;
	const finalState = getNodeState(node);
	if (finalState && finalState.snapshot.status !== 'ready') retainOwners(node);
	if (!currentChanged && (retainedChanged || retry)) node.revision++;
	releaseRetainedOwners(view);
	// A view nobody read has no state to install; the cell evaluates its new definition.
	const unevaluated = state === undefined;
	node.flags =
		REACTIVE_MUTABLE |
		REACTIVE_WATCHING |
		invalidated |
		(unevaluated || settledPending ? REACTIVE_DIRTY : 0) |
		(node.flags & REACTIVE_SCOPED_STATIC);
	// Committed consumers learn the accepted state first. The render's own
	// consumers already presented it; move them without another notification.
	if (!retry && (currentChanged || retainedChanged || unevaluated) && node.subs) {
		propagateDirty(node.subs, executionDepth !== 0);
	}
	retireDeclarationView(view, record);
	for (let link = view.subs; link;) {
		const next = link.nextSub;
		const sub = link.sub;
		unlink(link, sub);
		if (sub instanceof SignalObserver) sub.node = node;
		linkDependency(node, sub, ++trackingCycle);
		link = next;
	}
	record.promoted = true;
	record.viewRevision = view.revision;
	record.canonicalRevision = retry ? NaN : node.revision;
	// The accepted render presented an invalidated result; its moved consumers
	// must retry against the current definition as well.
	if (retry && node.subs) {
		propagateDirty(node.subs, executionDepth !== 0);
	}
}

/** Discard a view nobody accepted. Its remaining consumers belong to discarded renders. */
export function releaseDeclarationView(view: ScopedNode): void {
	const record = declarationViews?.get(view);
	if (record === undefined || record.retired) return;
	retireDeclarationView(view, record);
	let retries: (() => void)[] | undefined;
	while (view.subs) {
		const sub = view.subs.sub;
		if (sub instanceof SignalObserver) {
			if (sub.native && sub.notify) (retries ??= []).push(sub.notify);
			stopObserver(sub);
		} else unlink(view.subs, sub);
	}
	releaseRetention(view);
	// A retained retry read re-renders against the current definition. A newer
	// render usually releases the view, so notify after it rather than inside it.
	if (retries)
		queueMicrotask(() => {
			for (const retry of retries) untrack(retry);
		});
}

export function retireGraph(owner: GraphOwner, nodes: Iterable<ScopedNode>): void {
	inputVersion++;
	const previous = STORED_STATE_USED || SIGNAL_LEAN_COMPUTED_USED ? retirement : undefined;
	if (STORED_STATE_USED || SIGNAL_LEAN_COMPUTED_USED)
		retirement = { snapshot: retiredSnapshot(owner.scopeKey) };
	try {
		for (const observer of owner.observers) {
			// Public subscriptions end silently. Native views must invalidate once so
			// a mounted consumer cannot keep displaying a retired owner's values.
			const notice = observer.native ? observer.notify : undefined;
			if (notice !== undefined && !queuedNotices.has(notice)) {
				queuedNotices.add(notice);
				queue[queueLength++] = notice;
			}
			stopObserver(observer, true);
		}
		// Deleting each observer while iterating would rehash the set as it shrinks.
		owner.observers.clear();
		if (derivedRevokeRetainedValues) derivedRevokeRetainedValues(owner);
		const watched = !!watchDriver;
		for (const node of nodes) {
			if (
				(STORED_STATE_USED || NATIVE_ADOPTION_ENABLED || pendingSignals || derivedRefresh) &&
				node.flags & REACTIVE_HAS_COLD
			)
				retireNodeCold(node);
			node.revision++;
			node.valueOnly = false;
			node.last = undefined;
			node.hasLast = false;
			node.compute = undefined;
			node.plain = undefined;
			if (
				derivedRefresh ||
				SIGNAL_LEAN_COMPUTED_USED ||
				SIGNAL_EFFECTS_USED ||
				pendingSignals ||
				watched
			) {
				if (watched) {
					if (node.subs) {
						propagateDirty(node.subs, executionDepth !== 0);
						// Readers first, so a watched node stops before its sources do.
						while (node.subs) unlink(node.subs);
					}
					while (node.deps) unlink(node.deps, node);
				} else {
					const subs = node.subs;
					if (subs !== undefined) {
						let hasForeignSub = false;
						for (let link: Link | undefined = subs; link !== undefined; link = link.nextSub) {
							if ((link.sub as ScopedNode).owner !== owner) {
								hasForeignSub = true;
								break;
							}
						}
						if (hasForeignSub) {
							for (let link: Link | undefined = node.subs; link !== undefined;) {
								const next = link.nextSub;
								if ((link.sub as ScopedNode).owner === owner) unlink(link, link.sub);
								link = next;
							}
							if (node.subs !== undefined) {
								propagateDirty(node.subs, executionDepth !== 0);
								while (node.subs !== undefined) unlink(node.subs);
							}
						} else {
							node.subs = node.subsTail = undefined;
						}
					}
					const deps =
						derivedRefresh || SIGNAL_LEAN_COMPUTED_USED || SIGNAL_EFFECTS_USED
							? node.deps
							: undefined;
					if (deps !== undefined) {
						for (let link: Link | undefined = deps; link !== undefined;) {
							const next: Link | undefined = link.nextDep;
							const dep = link.dep;
							if ((dep as ScopedNode).owner !== owner) {
								detachLink(link);
								detached(dep, node);
								if (
									SIGNAL_LEAN_COMPUTED_USED &&
									!dep.subs &&
									(dep.flags & REACTIVE_KEYLESS_COMPUTED) !== 0
								)
									(dep as PlainComputed)._disconnect();
							}
							link = next;
						}
						node.deps = node.depsTail = undefined;
					}
				}
			}
			node.flags = REACTIVE_NONE;
		}
		// A keyless cell's readers learn of it as they would of a keyed node: their next
		// read of it throws ScopeDisposedError, which stops an effect.
		const held = plainCellReady ? owner.heldCells : undefined;
		if (held !== undefined) {
			owner.heldCells = undefined;
			for (const cell of held) {
				if (watchDriver) watchDriver.retire(cell);
				const subs = cell.subs;
				if (subs !== undefined) propagateDirty(subs, executionDepth !== 0);
			}
		}
	} finally {
		if (STORED_STATE_USED || SIGNAL_LEAN_COMPUTED_USED) retirement = previous;
	}
}

// Full scopes install their keyed operations when their engine loads. Keyless
// nodes use the same dependency links, delivery queues and transaction journal.
let keyed:
	| {
			Node: typeof ScopedNode;
			observe: typeof observeScoped;
	  }
	| undefined;

function isScopedNode(node: unknown): node is ScopedNode {
	return keyed !== undefined && node instanceof keyed.Node;
}

// Computed class keys are observable operations to bundlers. Install the keyed
// node's symbol protocol together with its engine, allowing a core consumer to
// drop the entire class.
function installKeyedBindings(prototype: ScopedNode): void {
	Object.defineProperty(prototype, SIGNAL_HANDLE, { get: () => true });
	prototype[SIGNAL_BINDING_READ] = function () {
		return readSignalBinding(this);
	};

	prototype[SIGNAL_BINDING_SUBSCRIBE] = function (
		notify: () => void,
		onRetire?: () => void,
		speculative?: boolean,
	): NativeReadSubscription {
		assertAlive(this.owner);
		// An optional native lease can end when its exact owner retires. A live
		// computation throwing ScopeDisposedError still uses normal invalidation.
		return attachObserver(
			this,
			onRetire === undefined
				? notify
				: forwardNativeTransitionConsumer(notify, () =>
						this.owner.retired ? onRetire() : notify(),
					),
			true,
			speculative,
		);
	};

	prototype[SIGNAL_BINDING_RETIRED] = function (): boolean {
		return this.owner.retired;
	};

	prototype[SIGNAL_BINDING_IDENTITY] = function () {
		return { scope: 'instance' as const, nodeKey: this.key };
	};

	prototype[NATIVE_DOM_VALUE] = function () {
		return this.get();
	};
}

function buildGraphBridge(): GraphBridge {
	markSignalStoredStateUsed();
	const bridge: GraphBridge = {
		ScopedNode,
		getNodeState,
		setNodeState,
		getNodeLastState,
		setNodeLastState,
		unlink,
		propagateWritable: (subs) => propagateDirty(subs, false),
		propagate: undefined,
		shallowPropagate: undefined,
		historical: () => !!historicalReader,
		assertAlive,
		link: (from, to) => {
			linkDependency(from, to, ++trackingCycle);
		},
		removeQueued: dequeue,
		strictValue,
		refreshNode,
		pure,
		untrack,
		signalBatch,
		presentQueued: () => presentQueued(true),
		publishNode,
		invalidateNode,
		readyState,
		commitState,
		sameState,
		releaseRetainedOwners: undefined,
		retainOwners: undefined,
		releaseRetention,
		attachObserver,
		declarationViewFork: undefined,
		isDeclarationView: undefined,
	};
	derivedBridgePatch?.()?.(bridge);
	return bridge;
}

export function installKeyedGraph(): void {
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		GraphReadSource.prototype.inspect = function (this: GraphReadSource) {
			return this.canonicalSource()?.inspect!() ?? inspectNativeNode(this.node, this.read);
		};
	installKeyedBindings(ScopedNode.prototype);
	keyed = {
		Node: ScopedNode,
		observe: observeScoped,
	};
	registerGraphBridge(() => (pendingHostRegistered ? buildGraphBridge() : null!));
}

function restorePending(slot: PendingSlotLike, value: unknown): void {
	if (keyed!.Node.pendingSlotOf(slot.node) === slot && !slot.node.owner.retired)
		publishNode(slot.shadow!, readyState(value));
}
