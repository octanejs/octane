import { formatClientError } from '../error-codes.client.generated.js';
import type { DerivedBinding } from './computations.js';
import type { ScopeImpl } from './engine.js';
import type {
	CandidateProducer,
	CandidateProducerReceipt,
	NodeState,
	ScopedNode,
	SignalObserver,
} from './graph.js';
import {
	REACTIVE_DIRTY,
	REACTIVE_HAS_PENDING,
	REACTIVE_MUTABLE,
	REACTIVE_PENDING,
	REACTIVE_SCOPED_STATIC,
	REACTIVE_WATCHING,
} from './graph-flags.js';
import {
	NATIVE_TRANSITION_CONSUMER,
	SIGNAL_DEPENDENT_NODE,
	type NativeReadSource,
	type NativeTransitionNotify,
	type SignalDependencyNotify,
} from './read-protocol.js';
import {
	candidateHooks,
	CandidateUnsupportedError,
	committedSignals,
	graphBridge as graph,
	setPendingWorld,
	withCommittedSignals,
	type CandidateContext,
	type PendingSignals,
	type PendingSlotLike,
} from './transition-state.js';

// Signal writes inside a transition keep fork semantics on the renderer's
// update-queue model (#2043). A node written or derived inside a transition
// batch keeps its committed state and at most one pending slot, tagged with
// that batch. Committed readers, subscriptions and DOM bindings keep reading
// the committed state; a render that folds the batch, and the transition's own
// synchronous callback, read the slot's shadow node instead. A batch that
// touches a node already pending in another batch entangles with it, as
// transitions that update one hook queue do, so a slot only ever presents one
// world. An urgent write updates committed state and re-applies on top of the
// pending value (React's rebase). When the batch finishes, its slots promote
// into committed state and their readers hear of it once; a slot whose owner
// retires is dropped.

/**
 * What the current read sees: undefined asks the renderer (pendingSignals.host);
 * null is committed state, inside a committed computation; a batch is the one
 * a shadow computes for.
 */
let world: object | null | undefined;
let live = 0;
// A promotion can reenter from a committed cancellation callback. Only its
// explicitly refreshed pending computation may read that batch at the inherited
// committed depth; nested cancellation callbacks still see committed state.
let reprepareCommittedDepth = 0;
let reprepareBatch: object | undefined;
let pending: PendingSignals | null = null;

let pendingForkDerived: typeof forkDerived | null = null;
let pendingEnlistDerived: typeof enlistDerived | null = null;
let pendingEnterDerived: typeof enterDerived | null = null;
let pendingLeaveDerived: typeof leaveDerived | null = null;
let pendingReprepareSlots: typeof reprepareSlots | null = null;
let pendingFilterInstalls: typeof filterDerivedInstalls | null = null;
let pendingBeforeCommit: typeof beforeDerivedCommit | null = null;
let pendingAfterCommit: typeof afterDerivedCommit | null = null;
let pendingPropagateDerived: typeof propagateDerived | null = null;

/**
 * Installed when derived or resource cells exist (or in `octane-islands`
 * renderer bundles) so writable-only signal bundles omit derived/resource
 * candidate forking, dependency-graph enlistment, repreparation, and subgraph
 * promotion.
 */
export function installPendingDerived(): void {
	if (pendingForkDerived !== null) return;
	pendingForkDerived = forkDerived;
	pendingEnlistDerived = enlistDerived;
	pendingEnterDerived = enterDerived;
	pendingLeaveDerived = leaveDerived;
	pendingReprepareSlots = reprepareSlots;
	pendingFilterInstalls = filterDerivedInstalls;
	pendingBeforeCommit = beforeDerivedCommit;
	pendingAfterCommit = afterDerivedCommit;
	pendingPropagateDerived = propagateDerived;
}

function inWorld<T>(batch: object, callback: () => T): T {
	const previous = world;
	world = batch;
	try {
		return callback();
	} finally {
		world = previous;
	}
}

class PendingSlot implements PendingSlotLike, CandidateContext {
	/** The private node presenting the pending state; a computation forks it on its first pending read. */
	shadow: ScopedNode | undefined = undefined;
	producer: CandidateProducer | undefined = undefined;
	/** A direct synchronous Action read owns this result independently of a render. */
	actionRead = false;
	/** Installing into committed state with the rest of its batch (promoteSlots). */
	promoting = false;
	dead = false;

	constructor(
		readonly node: ScopedNode,
		public batch: object,
	) {}

	refreshDeclaration(): void {
		this.producer?.refreshDeclaration?.();
	}

	run<T>(callback: () => T): T {
		return inWorld(this.batch, callback);
	}

	resolve<T>(node: ScopedNode<T>): ScopedNode<T> {
		return this.run(() => resolve(node));
	}

	canonical<T>(node: ScopedNode<T>): ScopedNode<T> {
		return canonical(node);
	}
}

/**
 * A shadow's native read channel. A render that read the pending state keeps
 * its witness valid once the slot promotes, until the committed node changes
 * again; a dropped slot's witness is stale. Subscriptions move with the
 * shadow's readers (release).
 */
class PendingSource implements NativeReadSource {
	private committed = NaN;
	private presented = NaN;

	constructor(
		private readonly slot: PendingSlot,
		private readonly shadow: ScopedNode,
	) {}

	getVersion(): number {
		const slot = this.slot;
		if (!slot.dead)
			return pending!.host!.visible(slot.batch) === false ? NaN : this.shadow.revision;
		return slot.node.revision === this.committed ? this.presented : NaN;
	}

	subscribe(notify: () => void, speculative?: boolean) {
		return graph.attachObserver(
			this.slot.dead ? this.slot.node : this.shadow,
			notify,
			true,
			speculative,
		);
	}

	retired(): boolean {
		return this.slot.node.owner.retired;
	}

	settle(installed: boolean): void {
		if (!installed) return;
		this.committed = this.slot.node.revision;
		this.presented = this.shadow.revision;
	}
}

function getPending(node: ScopedNode): PendingSlot | undefined {
	return graph.ScopedNode.pendingSlotOf(node) as PendingSlot | undefined;
}

function setPending(node: ScopedNode, slot: PendingSlot | undefined): void {
	if (slot !== undefined) {
		graph.ScopedNode.warmCold(node).pending = slot;
		node.flags |= REACTIVE_HAS_PENDING;
	} else {
		const cold = graph.ScopedNode.coldOf(node);
		if (cold !== undefined) cold.pending = undefined;
		node.flags &= ~REACTIVE_HAS_PENDING;
	}
}

function isShadow(node: ScopedNode): boolean {
	const slot = getPending(node);
	return slot !== undefined && slot.shadow === node;
}

function canonical<T>(node: ScopedNode<T>): ScopedNode<T> {
	const slot = getPending(node);
	return slot !== undefined && slot.shadow === node ? slot.node : node;
}

function sees(slot: PendingSlot): boolean | 'action' {
	const host = pending!.host!;
	if (world !== undefined && world !== null && host.root(world) === host.root(slot.batch))
		return true;
	return host.visible(slot.batch) ?? false;
}

function sameRoot(a: object, b: object): boolean {
	const host = pending!.host!;
	return host.root(a) === host.root(b);
}

function readsRepreparedWorld(): boolean {
	return (
		reprepareBatch !== undefined &&
		committedSignals === reprepareCommittedDepth &&
		world !== undefined &&
		world !== null &&
		sameRoot(world, reprepareBatch)
	);
}

function createSlot(node: ScopedNode, batch: object): PendingSlot {
	const slot = new PendingSlot(node, batch);
	setPending(node, slot);
	if (live++ === 0) setPendingWorld(true);
	pending!.host!.hold(batch, slot);
	return slot;
}

/** The slot's shadow, starting from committed state. Every graph owner is a scope (engine.ts). */
function fork(slot: PendingSlot): ScopedNode {
	const node = slot.node;
	const owner = node.owner as ScopeImpl;
	const registered = owner.nodes.get(node.key) === node;
	const view = !registered && pendingForkDerived ? graph.declarationViewFork?.(node) : undefined;
	if ((!registered && view === undefined) || owner.readBarrier)
		throw new CandidateUnsupportedError(formatClientError(364));
	const shadow = new graph.ScopedNode(owner, node.key, node.kind);
	setPending(shadow, slot);
	graph.setNodeState(shadow, graph.getNodeState(node));
	shadow.last = node.last;
	graph.setNodeLastState(shadow, graph.getNodeLastState(node));
	shadow.hasLast = node.hasLast;
	slot.shadow = shadow;
	if (pendingForkDerived) {
		try {
			pendingForkDerived(slot, shadow, owner, view);
		} catch (error) {
			release(slot, false);
			throw error;
		}
	}
	return shadow;
}

function forkDerived(
	slot: PendingSlot,
	shadow: ScopedNode,
	owner: ScopeImpl,
	view: ReturnType<NonNullable<typeof graph.declarationViewFork>>,
): void {
	const node = slot.node;
	if (view !== undefined) slot.producer = view(shadow, slot);
	else {
		const resource = owner.resources?.get(node);
		const binding = resource === undefined ? owner.derivedBindings?.get(node) : undefined;
		if (resource !== undefined) slot.producer = candidateHooks.resource!.call(resource, shadow);
		else if (binding !== undefined) {
			// A scalar binding forks itself; a general derived binding has a producer.
			const forkBinding = binding.forkCandidate ?? candidateHooks.derived;
			if (!forkBinding) throw new CandidateUnsupportedError(formatClientError(136));
			slot.producer = forkBinding.call(binding as DerivedBinding<unknown>, shadow, slot);
		} else {
			shadow.compute = node.compute;
			shadow.plain = node.plain;
		}
	}
}

function enlist(start: ScopedNode, batch: object): void {
	if (pendingEnlistDerived) {
		pendingEnlistDerived(start, batch);
		return;
	}
	const host = pending!.host!;
	const consumeReader = (notify: () => void): void => {
		const block = (notify as NativeTransitionNotify)[NATIVE_TRANSITION_CONSUMER];
		if (block !== undefined) host.consume(batch, block);
	};
	const frames = (start.owner as ScopeImpl | undefined)?.frames;
	if (frames?.size) for (const frame of frames) frame.readers(start, consumeReader);
	for (let link = start.subs; link !== undefined; link = link.nextSub) {
		const notify = (link.sub as SignalObserver).notify as NativeTransitionNotify | undefined;
		if (notify !== undefined) consumeReader(notify);
	}
}

/**
 * Mark what reads a newly pending writable: computations become pending in the
 * same batch, or entangle it with theirs, and a rendered reader renders with it.
 */
function enlistDerived(start: ScopedNode, batch: object): void {
	const host = pending!.host!;
	const visited = new Set<ScopedNode>([start]);
	const stack = [start];
	const visit = (node: ScopedNode): void => {
		if (visited.has(node)) return;
		visited.add(node);
		const slot = getPending(node);
		if (slot === undefined) createSlot(node, batch);
		else {
			if (!sameRoot(slot.batch, batch)) host.entangle(slot.batch, batch);
			// A shadow that read the committed node reads its pending state now.
			if (slot.shadow === node) {
				graph.invalidateNode(node);
				return;
			}
		}
		stack.push(node);
	};
	const consumeReader = (notify: () => void): void => {
		const block = (notify as NativeTransitionNotify)[NATIVE_TRANSITION_CONSUMER];
		if (block !== undefined) host.consume(batch, block);
	};
	while (stack.length !== 0) {
		const node = stack.pop()!;
		// A hydrating reader presents the node through an adoption frame, not a
		// graph link. It renders with the batch too, so the transition holds it
		// rather than committing past the screen it presented.
		const frames = (node.owner as ScopeImpl | undefined)?.frames;
		if (frames?.size) for (const frame of frames) frame.readers(node, consumeReader);
		for (let link = node.subs; link !== undefined; link = link.nextSub) {
			const sub = link.sub;
			if (sub instanceof graph.ScopedNode) {
				visit(sub);
				continue;
			}
			const notify = (sub as SignalObserver).notify as
				(NativeTransitionNotify & SignalDependencyNotify) | undefined;
			if (notify === undefined) continue;
			const dependent = notify[SIGNAL_DEPENDENT_NODE];
			if (dependent !== undefined) visit(dependent);
			const block = notify[NATIVE_TRANSITION_CONSUMER];
			if (block !== undefined) host.consume(batch, block);
		}
	}
}

function evaluateUpdater(batch: object, value: (previous: unknown) => unknown, previous: unknown) {
	return inWorld(batch, () => graph.untrack(() => graph.pure(() => value(previous))));
}

function write(node: ScopedNode, value: unknown, batch: object): void {
	let slot = getPending(node);
	const previous = graph.strictValue(graph.refreshNode(slot?.shadow ?? node), node.key);
	// Functional updates apply in order on top of the pending value, and read
	// the world of the batch that queued them.
	const next =
		typeof value === 'function'
			? evaluateUpdater(batch, value as (previous: unknown) => unknown, previous)
			: value;
	const equal = Object.is(previous, next) || node.isEqual(previous, next);
	graph.signalBatch(() => {
		if (slot === undefined) {
			// An equal write queues nothing.
			if (equal) return;
			slot = createSlot(node, batch);
			fork(slot);
			enlist(node, batch);
		} else if (!sameRoot(slot.batch, batch)) pending!.host!.entangle(slot.batch, batch);
		// An equal value keeps the pending value's reference.
		graph.publishNode(slot.shadow!, graph.readyState(equal ? previous : next));
	});
}

function rebase(node: ScopedNode, value: unknown): void {
	const slot = getPending(node)!;
	const shadow = slot.shadow!;
	const previous = graph.strictValue(graph.refreshNode(shadow), node.key);
	const next =
		typeof value === 'function'
			? evaluateUpdater(slot.batch, value as (previous: unknown) => unknown, previous)
			: value;
	if (!Object.is(previous, next) && !node.isEqual(previous, next))
		graph.publishNode(shadow, graph.readyState(next));
}

function resolve<T>(node: ScopedNode<T>): ScopedNode<T> {
	if (world === null || (committedSignals !== 0 && !readsRepreparedWorld()) || graph.historical())
		return node;
	let slot = getPending(node);
	if (slot === undefined) {
		if (!pendingForkDerived || node.kind === 'signal') return node;
		// Evaluating a computation marks it pending when it reads pending state (leave).
		graph.refreshNode(node);
		slot = getPending(node);
		if (slot === undefined) return node;
	}
	if (slot.shadow === node) return node;
	const visible = sees(slot);
	if (!visible) return node;
	// A shadow that reads another batch's pending state commits with it.
	if (world !== undefined && !sameRoot(world, slot.batch))
		pending!.host!.entangle(world, slot.batch);
	const shadow = slot.shadow ?? fork(slot);
	if (world === undefined && visible === 'action') slot.actionRead = true;
	return shadow as ScopedNode<T>;
}

function enter(node: ScopedNode): unknown {
	return pendingEnterDerived ? pendingEnterDerived(node) : world;
}

function enterDerived(node: ScopedNode): unknown {
	const previous = world;
	const slot = getPending(node);
	// A committed computation reads committed state, whoever reads it. A render's
	// declaration view presents that render, so it keeps the reader's world.
	world =
		slot !== undefined && slot.shadow === node
			? slot.batch
			: graph.isDeclarationView?.(node)
				? previous
				: null;
	return previous;
}

function leave(previous: unknown, node: ScopedNode): void {
	if (pendingLeaveDerived) pendingLeaveDerived(previous, node);
}

function leaveDerived(previous: unknown, node: ScopedNode): void {
	world = previous as object | null | undefined;
	if (isShadow(node)) return;
	// A computation that read pending state is pending in the same batch.
	for (let link = node.deps; link !== undefined; link = link.nextDep) {
		const dependency = link.dep as ScopedNode;
		const slot = getPending(dependency);
		if (slot === undefined || slot.shadow === dependency) continue;
		const own = getPending(node);
		if (own === undefined) createSlot(node, slot.batch);
		else if (!sameRoot(own.batch, slot.batch)) pending!.host!.entangle(own.batch, slot.batch);
	}
}

function hides(node: ScopedNode): boolean {
	if (world === null || (committedSignals !== 0 && !readsRepreparedWorld())) return false;
	const slot = getPending(node);
	return slot !== undefined && slot.shadow !== node && !!sees(slot);
}

/** Move a released shadow's remaining readers to its committed node. */
function moveReaders(slot: PendingSlot): void {
	const { node, shadow } = slot;
	for (let link = shadow!.subs; link !== undefined;) {
		const next = link.nextSub;
		const sub = link.sub;
		graph.unlink(link, sub);
		if (pendingForkDerived && sub instanceof graph.ScopedNode) {
			// A shadow installing with this one already reads the committed node.
			// Any other computes again; a view keeps reading the node.
			if (!isShadow(sub)) graph.link(node, sub);
			else if (!getPending(sub)!.promoting) graph.invalidateNode(sub);
		} else {
			const observer = sub as SignalObserver;
			observer.node = node;
			graph.link(node, observer);
		}
		link = next;
	}
}

function finishSlot(): void {
	if (--live === 0) setPendingWorld(false);
}

function release(slot: PendingSlot, installed: boolean): void {
	if (slot.dead) return;
	slot.dead = true;
	const { node, shadow } = slot;
	if (getPending(node) === slot) setPending(node, undefined);
	finishSlot();
	if (shadow === undefined) return;
	graph.removeQueued(shadow);
	while (shadow.deps) graph.unlink(shadow.deps, shadow);
	if (shadow.subs !== undefined) moveReaders(slot);
	const shadowCold = graph.ScopedNode.coldOf(shadow);
	if (shadowCold !== undefined) {
		for (const source of [
			shadowCold.nativeSource,
			shadowCold.nativeLatestSource,
			shadowCold.nativeSnapshotSource,
		])
			(source as PendingSource | undefined)?.settle(installed);
	}
	graph.releaseRetention(shadow);
	// A thenable the shadow threw must not retain it, or its owner, once released.
	if (shadowCold?.wakeup) shadowCold.wakeup.node = undefined;
	shadow.compute = undefined;
	const producer = slot.producer;
	slot.producer = undefined;
	// Producer aborts run user code; every graph edge is already gone.
	if (producer !== undefined) withCommittedSignals(() => producer.dispose());
}

function drop(slot: PendingSlotLike | undefined): void {
	// A collected private store has no graph edges left to detach.
	if (slot === undefined) finishSlot();
	else release(slot as PendingSlot, false);
}

interface Install {
	readonly slot: PendingSlot;
	readonly state: NodeState;
	readonly receipt: CandidateProducerReceipt | undefined;
}

/** The pending state a slot can make committed, or undefined to drop it. */
function installable(slot: PendingSlot): Install | undefined {
	const { node, shadow } = slot;
	if (shadow === undefined || node.owner.retired) return undefined;
	const state = graph.getNodeState(shadow);
	if (state === undefined) return undefined;
	if (node.kind === 'signal') return { slot, state, receipt: undefined };
	// Install only a result the batch read and whose inputs are still current.
	// A pending presentation also needs a producer or live graph wakeup to own it.
	if (shadow.flags & (REACTIVE_DIRTY | REACTIVE_PENDING) || state.snapshot.status === 'idle')
		return undefined;
	if (state.snapshot.status === 'pending') {
		const wakeup = graph.ScopedNode.coldOf(shadow)?.wakeup;
		if (wakeup ? wakeup.promise !== state.waiting || wakeup.settled : slot.producer === undefined)
			return undefined;
	}
	if (slot.producer === undefined) return { slot, state, receipt: undefined };
	const outcome = slot.producer.prepare();
	return outcome.status === 'ready' && outcome.receipt.validate()
		? { slot, state, receipt: outcome.receipt }
		: undefined;
}

/** Whether an Action or surviving reader owns this presentation directly. */
function presentationRoot(slot: PendingSlot): boolean {
	if (slot.actionRead) return true;
	for (let link = slot.shadow!.subs; link !== undefined; link = link.nextSub) {
		const sub = link.sub;
		const dependent =
			sub instanceof graph.ScopedNode
				? sub
				: ((sub as SignalObserver).notify as SignalDependencyNotify | undefined)?.[
						SIGNAL_DEPENDENT_NODE
					];
		if (dependent === undefined || !isShadow(dependent)) return true;
	}
	return false;
}

function reprepare(slot: PendingSlot, shadow: ScopedNode): void {
	if (committedSignals === 0) {
		graph.refreshNode(shadow);
		return;
	}
	const previousDepth = reprepareCommittedDepth;
	const previousBatch = reprepareBatch;
	reprepareCommittedDepth = committedSignals;
	reprepareBatch = slot.batch;
	try {
		graph.refreshNode(shadow);
	} finally {
		reprepareCommittedDepth = previousDepth;
		reprepareBatch = previousBatch;
	}
}

/** Shadows read by an Action or surviving reader, including their dependencies. */
function presentedShadows(
	installs: readonly Install[],
	shadows: ReadonlySet<ScopedNode>,
): Set<ScopedNode> {
	const presented = new Set<ScopedNode>();
	for (const { slot } of installs) if (presentationRoot(slot)) presented.add(slot.shadow!);
	// Set iteration visits dependencies added during the walk exactly once.
	for (const shadow of presented) {
		for (let link = shadow.deps; link !== undefined; link = link.nextDep) {
			const dependency = link.dep as ScopedNode;
			if (shadows.has(dependency)) presented.add(dependency);
		}
		const producer = getPending(shadow)!.producer;
		if (producer?.dependencies)
			for (const dependency of producer.dependencies())
				if (shadows.has(dependency)) presented.add(dependency);
	}
	return presented;
}

function reprepareSlots(candidates: readonly PendingSlot[]): void {
	// Reprepare live readers in their pending world while request forks still
	// own their leases. Their current definitions discover the dependencies
	// that must survive; obsolete reads never grant publication authority.
	for (const slot of candidates) {
		const shadow = slot.shadow;
		if (
			!slot.dead &&
			!slot.node.owner.retired &&
			shadow &&
			shadow.flags & (REACTIVE_DIRTY | REACTIVE_PENDING) &&
			presentationRoot(slot)
		)
			reprepare(slot, shadow);
	}
}

function filterDerivedInstalls(slots: readonly PendingSlot[], dropped: PendingSlot[]): Install[] {
	let installs: Install[] = [];
	for (const slot of slots) {
		if (slot.dead) continue;
		const install = installable(slot);
		if (install === undefined) dropped.push(slot);
		else installs.push(install);
	}
	// An installed computation must have read only committed or installed nodes.
	for (let stable = false; !stable;) {
		stable = true;
		const shadows = new Set(installs.map((install) => install.slot.shadow!));
		// A dropped presentation can remove demand for its dependencies, so rebuild each pass.
		let presented: Set<ScopedNode> | undefined;
		installs = installs.filter((install) => {
			if (
				install.state.snapshot.status === 'pending' &&
				!(presented ??= presentedShadows(installs, shadows)).has(install.slot.shadow!)
			) {
				dropped.push(install.slot);
				stable = false;
				return false;
			}
			for (let link = install.slot.shadow!.deps; link !== undefined; link = link.nextDep) {
				const dependency = link.dep as ScopedNode;
				if (isShadow(dependency) && !shadows.has(dependency)) {
					dropped.push(install.slot);
					stable = false;
					return false;
				}
			}
			return true;
		});
	}
	return installs;
}

function beforeDerivedCommit(install: Install, releases: (() => void)[]): void {
	const { slot, receipt } = install;
	const { node, shadow } = slot as { node: ScopedNode; shadow: ScopedNode };
	if (receipt !== undefined) releases.push(receipt.publish());
	if (node.kind !== 'signal') {
		node.depsTail = undefined;
		for (let link = shadow.deps; link !== undefined; link = link.nextDep)
			graph.link(canonical(link.dep as ScopedNode), node);
		const tail = (node as ScopedNode).depsTail;
		let obsolete = tail ? tail.nextDep : node.deps;
		while (obsolete) obsolete = graph.unlink(obsolete, node);
	}
}

function afterDerivedCommit(node: ScopedNode, shadow: ScopedNode, state: NodeState): void {
	const shadowCold = graph.ScopedNode.coldOf(shadow);
	const wakeup = shadowCold?.wakeup;
	if (wakeup && wakeup.promise === state.waiting) {
		// commitState already resolved any committed wakeup displaced by this waiter.
		shadowCold!.wakeup = undefined;
		graph.ScopedNode.warmCold(node).wakeup = wakeup;
		wakeup.node = node;
	}
	if (graph.getNodeLastState(node)?.owners !== graph.getNodeLastState(shadow)?.owners)
		graph.releaseRetainedOwners?.(node);
}

function propagateDerived(changed: readonly ScopedNode[]): void {
	const propagate = graph.propagate;
	if (propagate === undefined) {
		for (const node of changed) if (node.subs) graph.propagateWritable(node.subs);
		return;
	}
	const shallow = graph.shallowPropagate!;
	const deferred = candidateHooks.defer;
	candidateHooks.defer = true;
	try {
		for (const node of changed) {
			if (node.subs) {
				propagate(node.subs, false);
				shallow(node.subs);
			}
		}
	} finally {
		candidateHooks.defer = deferred;
	}
}

function promote(slots: readonly PendingSlotLike[]): void {
	graph.signalBatch(() => {
		const candidates = slots as readonly PendingSlot[];
		if (pendingReprepareSlots) pendingReprepareSlots(candidates);
		withCommittedSignals(() => promoteSlots(candidates));
		// DOM bindings present the batch before any public subscriber hears of it,
		// once the batch ends outside committed scope.
		graph.presentQueued();
	});
}

function promoteSlots(slots: readonly PendingSlot[]): void {
	const dropped: PendingSlot[] = [];
	let installs: Install[];
	if (pendingFilterInstalls) {
		installs = pendingFilterInstalls(slots, dropped);
	} else {
		installs = [];
		for (const slot of slots) {
			if (slot.dead) continue;
			const { node, shadow } = slot;
			const state =
				shadow === undefined || node.owner.retired ? undefined : graph.getNodeState(shadow);
			if (state === undefined) dropped.push(slot);
			else installs.push({ slot, state, receipt: undefined });
		}
	}
	for (const { slot } of installs) slot.promoting = true;
	// Readers of a dropped shadow read the committed node from now on, and
	// presented something it may not: they hear of it.
	for (const slot of dropped) {
		const read = slot.shadow?.subs !== undefined;
		release(slot, false);
		if (read && !slot.node.owner.retired) graph.invalidateNode(slot.node);
	}
	// Guard installed nodes from propagation through their old and new edges.
	// Alien still owns frontier traversal; every changed node propagates once.
	for (const { slot } of installs) slot.node.flags |= REACTIVE_DIRTY;
	const changed: ScopedNode[] = [];
	const releases: (() => void)[] = [];
	for (const install of installs) {
		const { slot, state } = install;
		const { node, shadow } = slot as { node: ScopedNode; shadow: ScopedNode };
		if (pendingBeforeCommit) pendingBeforeCommit(install, releases);
		const { last, hasLast } = shadow;
		const lastState = graph.getNodeLastState(shadow);
		const nodeState = graph.getNodeState(node);
		const nodeLastState = graph.getNodeLastState(node);
		const currentChanged =
			nodeState?.snapshot !== state.snapshot || !graph.sameState(nodeState, state);
		const retainedChanged =
			node.hasLast !== hasLast ||
			!Object.is(node.last, last) ||
			(lastState ? !graph.sameState(nodeLastState, lastState) : nodeLastState !== undefined);
		if (currentChanged) graph.commitState(node, state);
		if (pendingAfterCommit) pendingAfterCommit(node, shadow, state);
		node.last = last;
		graph.setNodeLastState(node, lastState);
		node.hasLast = hasLast;
		if (pendingAfterCommit && state.snapshot.status !== 'ready') graph.retainOwners?.(node);
		// An unchanged error/idle snapshot can still expose a new latest
		// value. Native witnesses and latest-derived consumers must advance.
		if (!currentChanged && retainedChanged) node.revision++;
		if (currentChanged || retainedChanged) changed.push(node);
	}
	if (pendingPropagateDerived) {
		pendingPropagateDerived(changed);
	} else {
		for (const node of changed) {
			if (node.subs) graph.propagateWritable(node.subs);
		}
	}
	for (const { slot } of installs)
		slot.node.flags =
			REACTIVE_MUTABLE | REACTIVE_WATCHING | (slot.node.flags & REACTIVE_SCOPED_STATIC);
	try {
		if (pendingBeforeCommit) for (const { receipt } of installs) receipt?.accept?.();
	} finally {
		// The shadow's readers move to the committed node without hearing of the
		// change they already presented.
		for (const { slot } of installs) release(slot, true);
		for (const release of releases) release();
	}
}

export function createPendingSignals(): PendingSignals {
	return (pending ??= {
		host: undefined,
		batch: () => (committedSignals !== 0 ? null : pending!.host!.batch()),
		write,
		rebase,
		resolve,
		enter,
		leave,
		hides,
		source: (shadow) => new PendingSource(getPending(shadow)!, shadow),
		drop,
		promote,
	});
}
