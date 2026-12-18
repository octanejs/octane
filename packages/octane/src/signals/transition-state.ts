import type { DerivedBinding } from './computations.js';
import type {
	CandidateProducer,
	DeclarationViewFork,
	GraphOwner,
	NodeState,
	ScopedNode,
	SignalGraph,
	SignalObserver,
	SignalReadMode,
} from './graph.js';
import type { NativeReadSource, NativeReadSubscription } from './read-protocol.js';
import { READ_PENDING, setSignalMode } from './read-protocol.js';
import { markSignalPendingUsed } from './signal-flags.js';
import type { ResourceBinding } from './requests.js';

/**
 * The graph operations pending.ts and the server seed serializer need. The
 * graph registers them, so pending state can live with the renderer
 * (`octane-islands`, see action-capability.ts) and a server render that never
 * creates a signal never loads the graph, without either importing it.
 *
 * Derived-only operations start `undefined` and are populated by
 * `installDerivedGraph()`, keeping every property declared up front (fixed
 * shape) while allowing writable-only bundles to omit the derived engine.
 */
export interface GraphBridge {
	ScopedNode: typeof import('./graph.js').ScopedNode;
	getNodeState<T>(node: ScopedNode<T>): NodeState<T> | undefined;
	setNodeState<T>(node: ScopedNode<T>, state: NodeState<T> | undefined): void;
	getNodeLastState<T>(node: ScopedNode<T>): NodeState<T> | undefined;
	setNodeLastState<T>(node: ScopedNode<T>, state: NodeState<T> | undefined): void;
	unlink: SignalGraph['unlink'];
	propagateWritable(subs: NonNullable<ScopedNode['subs']>): void;
	propagate: SignalGraph['propagate'] | undefined;
	shallowPropagate: SignalGraph['shallowPropagate'] | undefined;
	historical(): boolean;
	assertAlive(owner: GraphOwner): void;
	link(from: ScopedNode, to: ScopedNode | SignalObserver): void;
	removeQueued(node: ScopedNode): void;
	strictValue<T>(state: NodeState<T>, key?: string): T;
	refreshNode<T>(node: ScopedNode<T>): NodeState<T>;
	pure<T>(read: () => T): T;
	untrack<T>(read: () => T): T;
	signalBatch<T>(read: () => T): T;
	presentQueued(): void;
	publishNode<T>(node: ScopedNode<T>, state: NodeState<T>): void;
	invalidateNode(node: ScopedNode): void;
	readyState<T>(value: T): NodeState<T>;
	commitState(node: ScopedNode, state: NodeState): void;
	sameState(a: NodeState | undefined, b: NodeState): boolean;
	releaseRetainedOwners: ((node: ScopedNode) => void) | undefined;
	retainOwners: ((node: ScopedNode) => void) | undefined;
	releaseRetention(node: ScopedNode): void;
	attachObserver(
		node: ScopedNode,
		notify: () => void,
		native: boolean,
		speculative?: boolean,
	): NativeReadSubscription;
	declarationViewFork: ((node: ScopedNode) => DeclarationViewFork | undefined) | undefined;
	isDeclarationView: ((node: unknown) => boolean) | undefined;
}

/** Set by registerPendingHost so bundles without transitions fold pending.ts and graphBridge away. */
export let pendingHostRegistered = false;
export let graphBridge: GraphBridge;
let graphBridgeFactory: (() => GraphBridge) | null = null;
export function registerGraphBridge(create: () => GraphBridge): void {
	graphBridgeFactory ??= create;
	if (pendingHostRegistered && graphBridge === undefined) graphBridge = create();
}

/**
 * What the renderer's transitions tell pending signals (runtime.ts installs it
 * with startTransition). Batches are the renderer's own records; the graph only
 * passes them back.
 */
export interface PendingHost {
	/** The transition batch a write joins, or null for an urgent write. */
	batch(): object | null;
	/**
	 * Whether the current read sees `batch`: true for a transition render that
	 * folds it, 'action' for its synchronous transition callback, or undefined
	 * outside both, as at commit. Test truthiness for visibility; exact `true`
	 * excludes Action reads.
	 */
	visible(batch: object): boolean | 'action' | undefined;
	root(batch: object): object;
	/** Commit two batches together, as transitions that update one hook cell are. */
	entangle(into: object, from: object): void;
	/** A Block that reads a node pending in `batch` renders with it. */
	consume(batch: object, block: object): void;
	/** Promote `slot` when `batch` finishes. */
	hold(batch: object, slot: PendingSlotLike): void;
}

/** A node's pending state (pending.ts), opaque to the graph and the renderer. */
export interface PendingSlotLike {
	readonly node: ScopedNode;
	readonly shadow: ScopedNode | undefined;
	batch: object;
	/** Refresh private work when its owning binding accepts a new declaration. */
	refreshDeclaration(): void;
}

export type PendingHold =
	| PendingSlotLike
	| {
			readonly ref: { deref(): PendingSlotLike | undefined };
			readonly observers: GraphOwner['observers'];
	  };

export function heldSlot(hold: PendingHold): PendingSlotLike | undefined {
	return 'node' in hold ? hold : hold.ref.deref();
}

/** A forked binding runs and resolves its reads in its slot's batch. */
export interface CandidateContext {
	run<T>(callback: () => T): T;
	resolve<T>(node: ScopedNode<T>): ScopedNode<T>;
	canonical<T>(node: ScopedNode<T>): ScopedNode<T>;
}

/** The graph's entry points into pending.ts. */
export interface PendingSignals {
	host: PendingHost | undefined;
	/** The batch a write joins, or null when it is urgent. */
	batch(): object | null;
	write(node: ScopedNode, value: unknown, batch: object): void;
	/** An urgent write re-applies on top of the node's pending value. */
	rebase(node: ScopedNode, value: unknown): void;
	resolve<T>(node: ScopedNode<T>): ScopedNode<T>;
	/** Entered around every evaluation while any slot is live; returns the outer world. */
	enter(node: ScopedNode): unknown;
	leave(world: unknown, node: ScopedNode): void;
	/** A committed node whose pending state the current read sees instead. */
	hides(node: ScopedNode): boolean;
	source(shadow: ScopedNode, read: SignalReadMode): NativeReadSource;
	drop(slot: PendingSlotLike | undefined): void;
	promote(slots: readonly PendingSlotLike[]): void;
}

/** Installed once both the renderer's transitions and the pending code are present. */
export let pendingSignals: PendingSignals | null = null;
/** pendingSignals while any node is pending: reads consult it only then. */
export let pendingWorld: PendingSignals | null = null;
let implementationFactory: (() => PendingSignals) | null = null;
let implementation: PendingSignals | null = null;
let host: PendingHost | null = null;

// Signals can load before or after the renderer's first transition. Deferring
// `createPendingSignals()` and `graphBridge` behind factories guarded by
// `pendingHostRegistered` lets single-bundle builds without transitions drop
// pending.ts and transition-only graph bridge operations completely, while
// multi-chunk and esbuild builds still activate whichever side loads second.
function activate(): void {
	if (!implementationFactory || !host) return;
	if (graphBridge === undefined && graphBridgeFactory !== null) graphBridge = graphBridgeFactory();
	const impl = (implementation ??= implementationFactory());
	impl.host = host;
	pendingSignals = impl;
}

export function registerPendingSignals(create: () => PendingSignals): void {
	implementationFactory ??= create;
	if (host) activate();
}

export function registerPendingHost(value: PendingHost): void {
	markSignalPendingUsed();
	pendingHostRegistered = true;
	host = value;
	if (implementationFactory) activate();
}

export function setPendingWorld(live: boolean): void {
	pendingWorld = live ? pendingSignals : null;
	setSignalMode(READ_PENDING, pendingWorld !== null);
}

/** Writes and reads inside are urgent and committed, whatever transition is active. */
export let committedSignals = 0;
export function withCommittedSignals<T>(callback: () => T): T {
	committedSignals++;
	try {
		return callback();
	} finally {
		committedSignals--;
	}
}

/** Internal capability refusal, distinct from an authored TypeError. */
export class CandidateUnsupportedError extends TypeError {}

/**
 * What only pending state uses, consulted by the graph and the binding modules.
 * pending.ts and its candidate producers (candidate-producers.ts) install these,
 * so a bundle that carries neither carries none of their code. Every field is
 * declared up front: the graph reads this object on invalidation, and its shape
 * never changes.
 */
export const candidateHooks: {
	/** Promotion runs its graph's producer invalidation after the graph settles. */
	defer: boolean;
	/** Forks a resource (requests.ts) into a private candidate. */
	resource?: ((this: ResourceBinding, target: ScopedNode) => CandidateProducer) | undefined;
	/** Forks a general derived binding (computations.ts) into a private candidate. */
	derived?:
		| ((
				this: DerivedBinding<any>,
				target: ScopedNode,
				context: CandidateContext,
		  ) => CandidateProducer)
		| undefined;
} = { defer: false, resource: undefined, derived: undefined };
