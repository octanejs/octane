// Transitions
//
// Transition action batches, holds and retries, pending signals, the transition
// memo harvest, startTransition and useDeferredValue.

// Evaluates after the module it names; runtime.ts explains the chain.
import { isSuspenseException } from './use.js';
import { saveInterruptedRows, clearInterruptedRows } from './component-slots.js';
import { isStoreOwner } from '../store.js';
import { ROOT_SUSPENSE } from '../rollback-flag.js';
import { hydrating, hydrationStarted } from '../hydration-flag.js';
import { postHostTask } from '../host-task.js';
import { __profileSchedule, __profileCount, ProfileCounter } from '../profiling.js';
import { hasNativeReadCapture } from '../signals/native-read-client.js';
import type { NativeReadWitness } from '../signals/native-read-collector.js';
import { type PendingHost, registerPendingHost } from '../signals/transition-state.js';
import { signalPendingEntry, STORE_HYDRATION_USED as STORE_USED } from '../signals/signal-flags.js';
import { installRendererSignalActions } from '#octane/signal-actions/renderer';
import type {
	HookSlot,
	Scope,
	Block,
	QueuedCell,
	TransitionActionBatch,
	RootRenderOwner,
	RootRenderTransaction,
	TrySlot,
} from './types.js';
import type { ForSlot, ForSliceRange } from './lists.js';
import {
	HYDRATION_SUSPENSE,
	SUBMIT_DISPATCH_DRIVER,
	TRANSITION_TASK_DRIVER,
	TRANSITION_ROOT_DRIVER,
	TRANSITION_HOOK_DRIVER,
	TRANSITION_FALL_RENDER,
	SCHEDULED_VISIBILITY_DRIVER,
	NATIVE_READ_DRIVER,
	MEMO_BAIL,
	EFFECT_EVENT_INVOCATION_DEPTH,
	SLICE_ACTIVE,
	TRANSITION_WAITS,
	transitionWaits,
	SLICE_YIELDED,
	setSliceState,
	resolveSlot,
	ensureTransitionDrivers,
	TRANSITION_JOURNAL,
} from './drivers.js';
import { renderBlock } from './signal-owners.js';
import type { ScheduledVisibilityOwner } from './suspense.js';
import {
	EFFECT_BODY_DEPTH,
	CURRENT_EFFECT_PHASE,
	REF_CALLBACK_DEPTH,
	QUEUE,
	QUEUE_REINDEX_EPOCH,
	requestFlush,
	syncFlush,
	inFlush,
	HOLDING_ROOT_COMMITS,
	VT_DRAIN,
	TRANSITION_QUEUE,
	TRANSITION_CUES,
	TRANSITION_FALLS,
	ARMED_TRANSITION_FALLS,
	TRANSITION_FALL_DRAIN,
	TRANSITION_FALL_FROM,
	TRANSITION_TASK_ACTIVE,
	PENDING_SIGNAL_PROMOTIONS,
	promotePendingSignals,
	queuePendingSignalPromotion,
	ACTIVE_TRANSITION_ACTION_BATCH,
	RENDERER_DISCRETE_EVENT_DEPTH,
	IN_FLIGHT_TRANSITION_ACTION_BATCH,
	flushTransitionActionBatch,
	retryTransitionBatch,
	retryRootRequest,
	isTransitionUpdateContext,
	TRANSITION_ORIGIN,
	setTransitionOrigin,
	TRANSITION_HARVEST,
	harvestTransitionWarmValues,
	restoreTransitionMemos,
	ROOT_RENDER_TRANSACTIONS,
	rollbackRootRender,
	commitRootRenders,
	tickTransitionCount,
	scheduleRender,
	scheduleTransitionTask,
	adoptTransitionQueue,
	settleTransitionFalls,
	DRAIN_ID,
	RENDERED_CUES,
	runTransition,
	spawnDeferredSwap,
	runDeferredSwaps,
} from './engine.js';
import { PASSIVE, blockIsAncestorOf } from './effects.js';
import {
	ensureHooks,
	missingSlot,
	CUE_RENDERS,
	queueHookUpdate,
	registerHookCleanup,
	latestHookValue,
	inInactiveSubtree,
} from './hooks.js';
import { RENDER_VALID, RENDERED_CUE_DRAIN, invalidateRender, keepTransitionWork } from './block.js';
import {
	CURRENT_SCOPE,
	CURRENT_BLOCK,
	CURRENT_WARM_EPISODE,
	setCurrentWarmEpisode,
	ROOT_RENDER_TRANSACTION,
	WIP_CAPTURE,
	beginRootRender,
	endRootRender,
	armTransitionFall,
} from './render.js';
import { owningBlock } from './branches.js';
import {
	atCommit,
	journalObjectOnce,
	JOURNAL_BAG,
	JOURNAL_PROP,
	JOURNAL_CREATED,
	JOURNAL_RENDER,
	JOURNAL_UNDO,
	JOURNAL_INPUTS,
	JOURNAL_OPS,
	JOURNAL_FRONTIER_MOUNT,
	JOURNAL_FRESH_SLOT,
} from './commit.js';
import { EPOCH_CELL } from '../context-epoch.js';
import type { SubmitDispatchRec } from './actions.js';
import { _dispatchDepth, reportListenerError, ACTIVE_SUBMIT_DISPATCH } from './events.js';

declare const __OCTANE_PROFILE_ENABLED__: boolean;

let TRANSITION_CUE_EPOCH = -1;

// ---------------------------------------------------------------------------
// Transitions — React 18 priority lanes, simplified to two levels.
// ---------------------------------------------------------------------------

/**
 * Transition holds and cue scheduling. Every path that can create
 * transition-priority work runs through startTransition(), which installs this
 * driver before raising TRANSITION_DEPTH. Until then no render runs at
 * transition priority and no hook update carries a batch, so a missing driver
 * means what an installed one would report: nothing held and nothing to drop.
 * A Suspense-only application therefore does not retain it.
 */
export interface TransitionRootDriver {
	fold: typeof foldTransitionUpdate;
	queue: typeof queueTransitionUpdate;
	memoCells: typeof transitionMemoCells;
	keep: typeof keepTransitionWork;
	splitCue: typeof splitTransitionCue;
	returnWork: typeof returnTransitionWork;
	armFalls: typeof armTransitionFalls;
	deferOverlappingStores: typeof deferOverlappingStores;
	settleFalls: typeof settleTransitionFalls;
	drop: typeof dropTransitionRender;
	discard: typeof discardHeldRoot;
	supersedeRequest: typeof supersedeRootRequest;
	requestWaits: typeof requestWaits;
	requestCommitted: typeof requestCommitted;
	placeUrgent: typeof placeUrgentBeforeTransitions;
	drainYielded: boolean;
	paused: boolean;
	beginSlice: typeof beginTransitionSlice;
	finishSlice: typeof finishTransitionSlice;
	resumePaused: typeof resumePausedTransitions;
	checkYield: typeof checkSliceYield;
	defer: typeof deferSliceWork;
	deferIfYielded: typeof deferBlockIfYielded;
	recordBailout: typeof recordSliceBailout;
	inhibit: typeof inhibitSlice;
	hasPaused: typeof hasPausedTransitions;
	isPaused: typeof isOwnerPaused;
	canBypassPaused: typeof canBypassPausedForBlock;
	setDisjointOwner: typeof setDisjointUrgentOwner;
	preempt: typeof preemptPausedTransition;
	preemptQueued: typeof preemptQueuedPausedTransitions;
	preemptAll: typeof preemptAllPausedTransitions;
}

/** Suspense-only transition holds and deferred hidden reveals (dropped without ROOT_SUSPENSE). */
export interface TransitionSuspenseDriver {
	answer: typeof answerStop;
	drop: typeof dropStop;
	holdError: typeof holdError;
	fallback: typeof fallbackStop;
	holdsUnrendered: typeof holdsUnrenderedTransition;
	waitsFor: typeof waitsFor;
	wake: typeof wakeRoot;
	waitsAt: typeof waitsAt;
	hasTurns: typeof hasTurns;
	takeTurns: typeof takeTurns;
	settleTurns: typeof settleTurns;
	setPausedReveal: typeof setPendingPausedReveal;
	hasDeferredReveal: typeof hasDeferredHiddenReveal;
	takeDeferredReveal: typeof takeDeferredHiddenReveal;
	clearDeferredReveal: typeof clearDeferredHiddenReveal;
	markDiscrete: typeof markDiscreteMicrotask;
	deferDiscreteReveal: typeof deferDiscreteHiddenReveal;
}

/**
 * One queued hook-cell update. An urgent update (`batch` null) applies in every
 * render; a transition update applies only in a transition render once its
 * batch is ready (transitionBatchReady).
 */
export interface HookUpdate {
	batch: TransitionActionBatch | null;
	action: unknown;
	next: HookUpdate | null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Pending signals (#2043).
//
// A signal written inside a transition keeps its committed state and gets one
// pending slot tagged with the write's batch (signals/pending.ts). Committed
// readers, subscriptions and DOM bindings keep reading committed state. The
// Blocks that read it render with the batch, at transition priority, and a
// transition render that folds a ready batch reads its slots, exactly as it
// folds its hook updates, so a hold keeps them pending with the rest of the
// batch. When the batch and every batch entangled into it finish, the slots
// promote before the commit that presents them accepts its reads, and their
// committed readers hear of it once that commit ends.
// ─────────────────────────────────────────────────────────────────────────────

function coversStoreReader(blocks: Block[], block: Block): boolean {
	const reader = owningBlock(block);
	for (const owner of blocks) if (owner === reader || blockIsAncestorOf(owner, reader)) return true;
	return false;
}

/**
 * Whether the current read sees `batch`'s pending signals (PendingHost.visible):
 * a render folds them exactly when it folds the batch's hook updates.
 */
function pendingSignalVisible(batch: object): boolean | 'action' | undefined {
	const block = CURRENT_BLOCK;
	if (block === null) {
		const active = ACTIVE_TRANSITION_ACTION_BATCH;
		return active === null
			? undefined
			: rootTransitionBatch(active) === rootTransitionBatch(batch as TransitionActionBatch)
				? 'action'
				: false;
	}
	const transition = block.currentRenderMode === 'transition';
	const write = rootTransitionBatch(batch as TransitionActionBatch);
	let root = write;
	// Match the suspended reader, not just its root: two sibling
	// boundaries can reveal different pairs independently.
	if (STORE_USED && root.storePeers) {
		for (const peer of root.storePeers.keys()) {
			if (coversStoreReader(peer.blocks, block)) {
				root = rootTransitionBatch(peer);
				break;
			}
		}
	}
	// An explicit transition and an optimistic cue both have a committed
	// screen to preserve, even if this is the store's first reader. An
	// unrelated implicit write with no readers can still publish immediately.
	const queued =
		!transition &&
		((TRANSITION_QUEUE.length !== 0 && root.blocks.length !== 0) ||
			(STORE_USED &&
				((root.storeWrite === 'explicit' && !root.workComplete) ||
					(root.storeWrite === 'implicit' &&
						TRANSITION_CUE_EPOCH === QUEUE_REINDEX_EPOCH &&
						coversStoreReader(TRANSITION_CUES, block)))));
	if (
		!queued &&
		(root === write || transitionBatchReady(write)) &&
		foldTransitionUpdate(root, transition, ROOT_RENDER_TRANSACTION)
	) {
		// Once a reader presents this write, its value is the new base even
		// when other possible companions remain suspended.
		if (STORE_USED && write.storePeers?.size && ROOT_RENDER_TRANSACTION !== null)
			ROOT_RENDER_TRANSACTION.ops.push(commitUnreadStore, write);
		return true;
	}
	// A reader that arrived after the write missed the original subscription
	// walk. Enlist it only if this render commits, so it switches with its siblings.
	if (!transition && ROOT_RENDER_TRANSACTION !== null) {
		const reader = owningBlock(block);
		if (root !== write || !root.blocks.includes(reader))
			ROOT_RENDER_TRANSACTION.ops.push(joinPendingSignalReader, [root, reader, write]);
	}
	return false;
}

function joinPendingSignalReader([batch, reader, write]: [
	TransitionActionBatch,
	Block,
	TransitionActionBatch,
]): void {
	const root = rootTransitionBatch(batch);
	if (reader.disposed || root.signals === null) return;
	// Only the accepted read identifies the companion. Later writes to
	// either store must now wait for both, including an open Action.
	if (STORE_USED && batch !== write) entangleTransitionBatches(root, write);
	if (root.blocks.includes(reader)) return;
	// With no original readers there was no scheduled render to keep the
	// falling edge behind this urgent commit. Reuse the pending cue's epoch.
	if (STORE_USED && root.storeWrite === 'explicit' && !root.blocks.length && !root.workComplete)
		root.cueEpoch = QUEUE_REINDEX_EPOCH;
	noteTransitionBlock(root, reader);
	// An open Action schedules the whole batch when it settles. An already
	// scheduled batch needs its late reader added to the same task.
	if (transitionBatchReady(root) && TRANSITION_QUEUE.length !== 0)
		queuePausedBlock(reader, false, false);
}

// A standalone store update may suspend before reaching another store
// written in either order in this drain. Preserve that store's committed
// value until its first reader identifies a suspended companion. Don't
// entangle unrelated roots just because both suspended in the same drain.
function deferUnreadStores(
	peer: TransitionActionBatch,
	writes: typeof TRANSITION_FALLS,
	stride = 2,
): void {
	let unread: Set<TransitionActionBatch> | undefined;
	for (let i = 0; i < writes.length; i += stride) {
		const write = writes[i] as TransitionActionBatch;
		if (write.storeWrite !== 'implicit') continue;
		const batch = rootTransitionBatch(write);
		if (batch.storeWrite !== 'implicit' || batch.blocks.length || !batch.signals || batch === peer)
			continue;
		const peers = (batch.storePeers ??= new Map());
		if (peers.has(peer)) continue;
		(unread ??= new Set()).add(batch);
		peers.set(peer, unread);
	}
	if (unread)
		onTransitionBatchFinished(peer, () => {
			for (const batch of unread) {
				batch.storePeers!.delete(peer);
				settleTransitionSignals(batch);
			}
		});
}

// The same event can split across the queued and armed completions, and
// different events can drain together. Record candidates before routing them.
let storeEvent: TransitionActionBatch[] | undefined;

function noteStoreWrite(write: TransitionActionBatch): void {
	if (!write.merged && (write.blocks.length || !write.signals)) return;
	if (!storeEvent) {
		const writes: TransitionActionBatch[] = [];
		storeEvent = writes;
		queueMicrotask(() => {
			if (writes === storeEvent) deferOverlappingStores();
		});
	}
	storeEvent.push(write);
}

// A synchronous drain must close the event before a first reader renders
// or the empty drain publishes a write. Otherwise the microtask closes it.
export function deferOverlappingStores(): void {
	const writes = storeEvent;
	storeEvent = undefined;
	if (!writes || writes.length < 2) return;
	let overlaps: Set<TransitionActionBatch> | undefined;
	for (const write of writes) {
		if (!write.merged) continue;
		const peer = rootTransitionBatch(write);
		if (peer.held && !peer.finished) (overlaps ??= new Set()).add(peer);
	}
	if (overlaps) for (const peer of overlaps) deferUnreadStores(peer, writes, 1);
}

function commitUnreadStore(write: TransitionActionBatch): void {
	// A prior commit op can have transferred its slots to a held batch.
	if (write.merged || !write.storePeers?.size) return;
	forgetStorePeers(write);
	settleTransitionSignals(write);
}

// An adopted write is no longer a candidate for other roots. An
// unrelated unresolved peer must not retain its new owner.
function forgetStorePeers(batch: TransitionActionBatch): void {
	if (!batch.storePeers) return;
	for (const unread of batch.storePeers.values()) unread.delete(batch);
	batch.storePeers.clear();
}

/** A batch's signals promote once its work and holds are over and every batch entangled into it has flushed. */
function settleTransitionSignals(batch: TransitionActionBatch): void {
	const root = rootTransitionBatch(batch);
	const slots = root.signals;
	if (!slots || !root.finished || root.waiting !== 0 || (STORE_USED && root.storePeers?.size))
		return;
	root.signals = null;
	queuePendingSignalPromotion(slots);
}

export function installPendingSignalHost(): void {
	const host: PendingHost = {
		batch: transitionActionBatchForUpdate,
		visible: pendingSignalVisible,
		root: rootTransitionBatch as PendingHost['root'],
		entangle: entangleTransitionBatches as PendingHost['entangle'],
		consume(batch, block) {
			// A hookless component's stand-in renders with the Block that owns it.
			const owner = owningBlock(block as Block);
			invalidateRender(owner, owner);
			noteTransitionBlock(rootTransitionBatch(batch as TransitionActionBatch), owner);
		},
		hold(batch, slot) {
			const root = rootTransitionBatch(batch as TransitionActionBatch);
			if (root.signals === null) return queuePendingSignalPromotion([slot]);
			// The store's node owns its slot. Don't keep discarded values alive
			// just because a peer is suspended. The existing observer set keeps
			// even late host subscriptions alive until they unsubscribe.
			const owner = slot.node.owner;
			const hold =
				STORE_USED && isStoreOwner(owner) && typeof WeakRef === 'function'
					? { ref: new WeakRef(slot), observers: owner.observers }
					: slot;
			(root.signals ??= []).push(hold);
		},
	};
	registerPendingHost(host);
	installRendererSignalActions();
}

export function createTransitionActionBatch(): TransitionActionBatch {
	return {
		blocks: [],
		storeWrite: undefined,
		pendingActions: 0,
		closed: false,
		flushed: false,
		stamp: 0,
		origin: null,
		held: false,
		cueRendered: false,
		merged: null,
		members: null,
		waiting: 0,
		finished: false,
		finishListeners: null,
		suspended: 0,
		hook: null,
		hooks: null,
		hooksPending: false,
		falling: false,
		cueEpoch: -1,
	};
}

/**
 * Insertion and layout effect callbacks and callback refs run synchronously
 * inside a commit, so no post-await Action continuation can be on the stack.
 * Like React, their updates are urgent and never join an in-flight Action;
 * commitEffects also clears any transition the commit inherited. A transition
 * started inside the callback still owns its own updates. Store consistency
 * checks need no case here: external-store updates already schedule urgently.
 */
export function inCommitCallback(): boolean {
	return (EFFECT_BODY_DEPTH > 0 && CURRENT_EFFECT_PHASE !== PASSIVE) || REF_CALLBACK_DEPTH > 0;
}

/** Callback boundaries do not infer ownership from an unrelated in-flight Action. */
export function canInheritAsyncAction(): boolean {
	return (
		!syncFlush &&
		_dispatchDepth === 0 &&
		RENDERER_DISCRETE_EVENT_DEPTH === 0 &&
		EFFECT_EVENT_INVOCATION_DEPTH === 0 &&
		!inCommitCallback()
	);
}

/**
 * The batch an update joins. A state update passes its Block: a render-phase
 * update belongs to the render processing it, never to an Action.
 */
export function transitionActionBatchForUpdate(block?: Block): TransitionActionBatch | null {
	if (!TRANSITION_ROOT_DRIVER || CURRENT_BLOCK === block) return null;
	if (ACTIVE_TRANSITION_ACTION_BATCH !== null) return ACTIVE_TRANSITION_ACTION_BATCH;
	// AsyncContext is not available in the browser target, so post-await Action
	// continuations share the one entangled in-flight batch. Delegated handlers
	// (including continuous events), Effect Events, flushSync and commit callbacks
	// opt out. An explicit transition still wins above.
	return IN_FLIGHT_TRANSITION_ACTION_BATCH !== null && canInheritAsyncAction()
		? IN_FLIGHT_TRANSITION_ACTION_BATCH
		: null;
}

/**
 * A transition render folds a batch once its synchronous callback has returned
 * and its Actions have settled, unless a dropped render holds it waiting for
 * data (dropTransitionRender): React's suspended lanes.
 */
export function transitionBatchReady(
	batch: TransitionActionBatch,
	owner?: RootRenderOwner,
): boolean {
	batch = rootTransitionBatch(batch);
	if (awaitsAction(batch)) return false;
	if (batch.suspended === 0) return true;
	// Each root shows a transition once its own data is there. Signals are shared by every root.
	if (owner === undefined || batch.signals) return false;
	for (const wait of TRANSITION_WAITS ?? [])
		if (
			wait.phase === WAITS &&
			wait.folded &&
			wait.owner === owner &&
			rootTransitionBatch(wait.batch) === batch
		)
			return false;
	return true;
}

/** Record a Block whose render must process this batch's queued work. */
export function noteTransitionBlock(batch: TransitionActionBatch, block: Block): void {
	if (SUBMIT_DISPATCH_DRIVER && ACTIVE_SUBMIT_DISPATCH) ACTIVE_SUBMIT_DISPATCH.updates++;
	if (batch.blocks.indexOf(block) === -1) batch.blocks.push(block);
}

/**
 * Batches whose renders the current flush scheduled, newest last, for decisions
 * about those renders (hasQueuedTransitionCells). CONSUMED_TRANSITION_BLOCKS
 * records the list length when a Block's own render consumed every earlier one.
 * Both are cleared when a flush completes with no transition render waiting.
 */
export const FLUSHED_TRANSITION_BATCHES: TransitionActionBatch[] = [];
export let CONSUMED_TRANSITION_BLOCKS: Map<Block, number> | null = null;

/** Render a ready batch's blocks at transition priority. */
export function clearFlushedTransitions(): void {
	SLICE_STARTS = null;
	if (MEMO_BAIL) clearInterruptedRows();
	FLUSHED_TRANSITION_BATCHES.length = 0;
	CONSUMED_TRANSITION_BLOCKS = null;
}

export function scheduleTransitionBatch(
	batch: TransitionActionBatch,
	fresh: boolean,
	owner?: RootRenderOwner,
): void {
	if (batch.blocks.length === 0 || awaitsAction(batch)) return;
	if (MEMO_BAIL && fresh) clearInterruptedRows(batch);
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__) {
		// A queued update that settles on the committed value is not a cause.
		const profile = batch.profile;
		if (profile !== undefined) {
			for (let i = 0; i < profile.length; i += 4) {
				const cell = profile[i] as QueuedCell;
				if (profile[i + 2] === 'reducer' || !Object.is(latestHookValue(cell, null), cell.value))
					__profileSchedule(
						profile[i + 1] as Block,
						profile[i + 2] as string,
						profile[i + 3] as HookSlot,
					);
			}
		}
	}
	for (const block of batch.blocks) {
		const root = block.idState.renderOwner;
		if (block.disposed || (owner !== undefined && root !== owner)) continue;
		if (!transitionBatchReady(batch, root)) continue;
		// Only newly ready work supersedes the previous attempt's deadline.
		if (fresh) SLICE_STARTS?.delete(block);
		if (root?.current === block && rootRequestBatch(root) === batch) root.retry();
		else scheduleRender(block);
		// A block already queued for its pending cue keeps this update for the task.
		if (TRANSITION_TASK_DRIVER) TRANSITION_TASK_DRIVER.upgrade(block, 'transition');
	}
	// After scheduling: those renders have not consumed this batch yet.
	FLUSHED_TRANSITION_BATCHES.push(batch);
}

export function flushTransitionActionBatchIfReady(batch: TransitionActionBatch): void {
	if (batch.closed && batch.pendingActions === 0) flushTransitionActionBatch(batch);
}

/** Subscribe to the lifetime of one transition batch, including any holds it acquires. */
export function onTransitionBatchFinished(
	batch: TransitionActionBatch,
	listener: () => void,
): () => void {
	let listeners = batch.finishListeners;
	if (listeners === null) batch.finishListeners = listeners = new Set();
	listeners.add(listener);
	return () => {
		const current = batch.finishListeners;
		if (current === null) return;
		current.delete(listener);
		if (current.size === 0) batch.finishListeners = null;
	};
}

function publishTransitionBatchFinished(batch: TransitionActionBatch): void {
	const listeners = batch.finishListeners;
	if (listeners === null) return;
	batch.finishListeners = null;
	for (const listener of listeners) {
		try {
			listener();
		} catch (error) {
			console.error(error);
		}
	}
}

/**
 * Count `batch` toward `hook`'s pending indicator. Idempotent per batch: a hook
 * joins once however many nested starts it performs inside the same batch, and
 * a batch counted in its hooks stays counted until it finishes.
 */
export function addTransitionHookToBatch(
	batch: TransitionActionBatch,
	hook: TransitionHookSlot,
): void {
	if (batch.hook === null) batch.hook = hook;
	else if (batch.hook !== hook) {
		const hooks = batch.hooks;
		if (hooks === null) batch.hooks = [hook];
		else if (hooks.includes(hook)) return;
		else hooks.push(hook);
	} else return;
	if (batch.hooksPending) {
		// The batch is already counted in its earlier hooks; count the newcomer.
		hook.pendingBatches++;
		batch.cueEpoch = QUEUE_REINDEX_EPOCH;
		hook.publish(true);
	}
}

/** Publish the rising edge to every hook of `batch` and count the batch once. */
export function publishTransitionHookBatch(batch: TransitionActionBatch): void {
	const hook = batch.hook;
	if (hook === null || batch.hooksPending) return;
	batch.hooksPending = true;
	batch.cueEpoch = QUEUE_REINDEX_EPOCH;
	hook.pendingBatches++;
	hook.publish(true);
	const hooks = batch.hooks;
	if (hooks !== null) {
		for (let i = 0; i < hooks.length; i++) {
			hooks[i].pendingBatches++;
			hooks[i].publish(true);
		}
	}
}

/** Whether a wait, or an open Action, keeps `root` and its entangled group from ending. */
export function waitsForGroup(root: TransitionActionBatch): boolean {
	return root.suspended !== 0 || !!root.pendingHolds || awaitsAction(root);
}

/**
 * Whether `root` waits for the end of a callback or an Action in its group. As in React, one that
 * has set each of its states back to the value on screen keeps nothing waiting.
 */
function awaitsAction(root: TransitionActionBatch): boolean {
	return (!root.flushed || root.waiting !== 0) && changesState(root);
}

function changesState(batch: TransitionActionBatch): boolean {
	const { updates, signals, storeWrite, members } = batch;
	if (!batch.flushed) {
		if (updates === undefined || signals || storeWrite !== undefined) return true;
		for (let i = 0; i < updates.length; i += 2) {
			const cell = updates[i] as QueuedCell | null;
			if (
				!(updates[i + 1] as Block).disposed &&
				(cell === null ||
					(cell.last !== null &&
						(typeof cell.last.action === 'function' || !Object.is(cell.last.action, cell.value))))
			)
				return true;
		}
	}
	return members?.some(changesState) === true;
}

// Named function expression so self-recursion alone cannot keep it when
// TRANSITION_ROOT_DRIVER folds away.
export const finishTransitionHookBatch = function finishTransitionHookBatch(
	batch: TransitionActionBatch,
): void {
	if (!batch.workComplete || batch.pendingActions !== 0 || (batch.pendingHolds ?? 0) !== 0) return;
	const root = rootTransitionBatch(batch);
	if (!root.finished) {
		if (waitsForGroup(root)) return;
		// An entangled batch finishes with the batch it joined, and can be the last that one needs.
		if (root !== batch) return finishTransitionHookBatch(root);
	}
	batch.finished = true;
	publishTransitionBatchFinished(batch);
	if (TRANSITION_HOOK_DRIVER && batch.hooksPending) TRANSITION_HOOK_DRIVER.finishPending(batch);
	const members = batch.members;
	if (members !== null)
		for (let i = 0; i < members.length; i++) finishTransitionHookBatch(members[i]);
	settleTransitionSignals(batch);
};

/** A wait holds its transition back, its render runs or is paused, or only a fallback keeps isPending. */
const WAITS = 0;
const RENDERS = 1;
const FALLBACK = 2;

/**
 * One transition that waits in one root: its last render there stopped and was dropped
 * (dropTransitionRender). The wait lasts until the transition's next render in that root ends.
 */
export interface TransitionWait {
	batch: TransitionActionBatch;
	owner: RootRenderOwner;
	/**
	 * The boundaries, or the root, where that render stopped, each with the promise it needs:
	 * null once the promise settled, undefined while the boundary shows its timeout fallback.
	 */
	stops: Map<TrySlot | RootRenderOwner, PromiseLike<unknown> | null | undefined>;
	/** Written by setWaitPhase only, with the two counts on the transition. */
	phase: typeof WAITS | typeof RENDERS | typeof FALLBACK;
	/** Whether it renders again in a transition task (takeTurns). */
	turn: boolean;
	/** Whether that render had hook updates of the transition, not just the root's request. */
	folded: boolean;
	/** The owner generation of the root request in that render, or -1. */
	request: number;
	/** The suspended root render whose discarded mounts can still spawn a deferred pass. */
	stamp: number;
}

/**
 * The only writer of the two counts: `pendingHolds` keeps isPending of the wait's own transition,
 * `suspended` keeps its whole entangled group from rendering. A wait that renders counts in neither,
 * so isPending can fall with the content.
 */
function setWaitPhase(wait: TransitionWait, phase: TransitionWait['phase']): void {
	const { batch, owner } = wait;
	const pends = +(phase !== RENDERS) - +(wait.phase !== RENDERS);
	batch.pendingHolds = (batch.pendingHolds ?? 0) + pends;
	if (wait.folded)
		rootTransitionBatch(batch).suspended += +(phase === WAITS) - +(wait.phase === WAITS);
	if (wait.stops.has(owner)) tickTransitionCount(pends);
	wait.phase = phase;
}

/**
 * A dropped render stopped at `holders`: `batch` waits for what they need now, and for nothing from
 * before its turn. Its root request and its hook updates can render, and stop, one after the other.
 */
function holdAttempt(
	transaction: RootRenderTransaction,
	batch: TransitionActionBatch,
	holders: object[],
	folded: boolean,
	request: number,
): void {
	const owner = transaction.owner;
	const waits = transitionWaits();
	let wait: TransitionWait | undefined;
	for (const other of waits) if (other.batch === batch && other.owner === owner) wait = other;
	if (wait === undefined)
		waits.add(
			(wait = {
				batch,
				owner,
				stops: new Map(),
				phase: RENDERS,
				turn: false,
				folded,
				request,
				stamp: -1,
			}),
		);
	const more = wait.phase === WAITS;
	setWaitPhase(wait, RENDERS);
	const stops: TransitionWait['stops'] = new Map();
	// A boundary that shows its timeout fallback keeps isPending until it reveals.
	for (const [stop, wakeable] of wait.stops)
		if (more || wakeable === undefined) stops.set(stop, wakeable);
	for (const holder of holders as (TrySlot | RootRenderOwner)[])
		if (holder === owner) {
			stops.set(owner, owner.wakeable);
			if (folded) wait.stamp = transaction.createdStamp;
		} else if ((holder as TrySlot).transitionHeld)
			stops.set(holder, (holder as TrySlot).pendingThenable);
	wait.stops = stops;
	wait.turn = false;
	wait.folded = folded || (more && wait.folded);
	if (!more || request !== -1) wait.request = request;
	setWaitPhase(wait, WAITS);
	raiseHeldTransitionBatch(batch);
}

/** Let `wait` render again in a transition task, as React marks a suspended lane pinged. */
function giveTurn(wait: TransitionWait): void {
	if (wait.phase !== WAITS) return;
	wait.turn = true;
	scheduleTransitionTask();
}

function needsMore(wait: TransitionWait): boolean {
	for (const wakeable of wait.stops.values()) if (wakeable) return true;
	return false;
}

/**
 * `wakeable` settled at `stop`. Returns what other transitions still need there, or undefined if
 * none waited for it.
 */
export function answerStop(
	stop: TrySlot | RootRenderOwner,
	wakeable: object,
): PromiseLike<unknown> | null | undefined {
	let answered = false;
	let next: PromiseLike<unknown> | null = null;
	for (const wait of TRANSITION_WAITS ?? []) {
		const needed = wait.stops.get(stop);
		if (needed === wakeable) {
			answered = true;
			wait.stops.set(stop, null);
			if (!needsMore(wait)) giveTurn(wait);
		} else next ??= needed ?? null;
	}
	return answered ? next : undefined;
}

/** `stop` shows its content, another arm or nothing any more: no transition waits there. */
export function dropStop(stop: TrySlot): void {
	for (const wait of TRANSITION_WAITS ?? []) {
		if (!wait.stops.delete(stop) || needsMore(wait)) continue;
		if (wait.phase !== FALLBACK) giveTurn(wait);
		// Everything else rendered when the fallback appeared, or renders in the turn it got then.
		else if (wait.stops.size === 0 && !wait.turn) {
			endWait(wait);
			finishTransitionHookBatch(wait.batch);
		}
	}
}

/** `stop` shows its timeout fallback: the transition renders around it, and only isPending stays. */
export function fallbackStop(stop: TrySlot): void {
	for (const wait of TRANSITION_WAITS ?? [])
		if (wait.stops.has(stop)) {
			wait.stops.set(stop, undefined);
			if (needsMore(wait)) continue;
			giveTurn(wait);
			setWaitPhase(wait, FALLBACK);
		}
}

/**
 * Whether the error of a transition waits. As in React, it does while another one keeps the whole
 * root waiting, and an update can still prevent it.
 */
export function holdError(transaction: RootRenderTransaction): boolean {
	if (!waitsAt(transaction.owner) || originBatches(transaction).length === 0) return false;
	(transaction.holders ??= []).push(transaction.owner);
	return true;
}

function endWait(wait: TransitionWait): void {
	setWaitPhase(wait, RENDERS);
	TRANSITION_WAITS!.delete(wait);
	for (const stop of wait.stops.keys()) leaveStop(wait, stop);
}

/** `wait` no longer needs `stop`. A boundary that nothing else waits for holds nothing any more. */
function leaveStop(wait: TransitionWait, stop: TrySlot | RootRenderOwner): void {
	wait.stops.delete(stop);
	if (stop === wait.owner || (stop as TrySlot).hiddenDom !== null || waitsAt(stop)) return;
	SCHEDULED_VISIBILITY_DRIVER?.release?.(stop as TrySlot);
	(stop as TrySlot).pendingThenable = null;
}

/**
 * An update can replace what any transition of its root waits for (React's markRootUpdated), and so
 * can the commit of another transition.
 */
export function wakeRoot(owner: RootRenderOwner | undefined): void {
	for (const wait of TRANSITION_WAITS ?? []) if (wait.owner === owner) giveTurn(wait);
}

/** So can an update that joins a waiting transition, or its entangled group. */
export function wakeBatch(group: TransitionActionBatch, sync: boolean): void {
	for (const wait of TRANSITION_WAITS ?? [])
		if (rootTransitionBatch(wait.batch) === group) giveTurn(wait);
	if (sync) renderGroup(group);
}

/** Whether a transition waits at `stop`, or anywhere, after the root render `stamp` if given. */
export function waitsAt(stop: TrySlot | RootRenderOwner | null, stamp?: number): boolean {
	for (const wait of TRANSITION_WAITS ?? [])
		if (
			wait.phase !== RENDERS &&
			(stop === null || wait.stops.has(stop)) &&
			(stamp === undefined || wait.stamp === stamp)
		)
			return true;
	return false;
}

/** Whether a transition stopped at `stop` for `wakeable` in its last render. */
export function waitsFor(stop: TrySlot, wakeable: object): boolean {
	for (const wait of TRANSITION_WAITS ?? []) if (wait.stops.get(stop) === wakeable) return true;
	return false;
}

/** Whether `batch` waits, or renders after a wait. */
export function isHeldTransition(batch: TransitionActionBatch): boolean {
	for (const wait of TRANSITION_WAITS ?? [])
		if (rootTransitionBatch(wait.batch) === rootTransitionBatch(batch)) return true;
	return false;
}

/** Whether a transition needs the next task: for its turn, or (`rendered`) to end its wait. */
export function hasTurns(rendered: boolean): boolean {
	for (const wait of TRANSITION_WAITS ?? [])
		if (wait.turn || (rendered && wait.phase === RENDERS)) return true;
	return false;
}

/**
 * Render one waiting transition, with those entangled into it, once nothing else is queued. In one
 * render, the first that stops would drop the others with it. flushSync and act()
 * only take one that has all it waited for (`free`): a timeout fallback commits before the
 * transition renders around it.
 */
export function takeTurns(free: boolean): void {
	for (const wait of TRANSITION_WAITS ?? []) {
		const group = rootTransitionBatch(wait.batch);
		// A component that reads a store for the first time waits with the store's transition.
		if (
			!(STORE_USED && group.storeWrite) &&
			(QUEUE.length !== 0 || TRANSITION_QUEUE.length !== 0 || hasPausedTransitions())
		)
			return;
		// Nothing renders if, for example, the group also waits in another root.
		if (wait.turn && !(free && (wait.phase === FALLBACK || needsMore(wait)))) renderGroup(group);
	}
}

function renderGroup(group: TransitionActionBatch): void {
	const waits: TransitionWait[] = [];
	for (const wait of TRANSITION_WAITS ?? [])
		if (wait.turn && rootTransitionBatch(wait.batch) === group) {
			wait.turn = false;
			waits.push(wait);
			let phase: TransitionWait['phase'] = RENDERS;
			for (const wakeable of wait.stops.values()) if (wakeable === undefined) phase = FALLBACK;
			setWaitPhase(wait, phase);
		}
	retryTransitionBatch(group, true, false);
	for (const { owner, request, stops } of waits)
		// A root that stopped has a new generation, but still its latest request.
		if (request !== -1) retryRootRequest(owner, stops.has(owner) ? owner.generation : request);
	// isPending falls with that render, not before it.
	for (const { batch } of waits) if (!batch.pendingHolds) retryTransitionBatch(batch, false, true);
}

/** Render what waits at a suspended root now. */
export function retryHeldRoot(owner: RootRenderOwner): void {
	for (const wait of TRANSITION_WAITS ?? [])
		if (wait.phase === WAITS && wait.stops.has(owner)) {
			wait.turn = true;
			renderGroup(rootTransitionBatch(wait.batch));
		}
}

/**
 * The task's renders are done. A transition that stopped again waits again. Every other wait ends,
 * once no boundary shows its fallback for it.
 */
export function settleTurns(): void {
	for (const wait of TRANSITION_WAITS ?? []) {
		if (wait.phase === WAITS || wait.turn) continue;
		const group = rootTransitionBatch(wait.batch);
		// A slice, in this root or another, left some of its renders for the next task.
		if (batchTouchesPaused(group) || batchHasPendingBlock(group)) {
			scheduleTransitionTask();
			continue;
		}
		setWaitPhase(wait, RENDERS);
		for (const [stop, wakeable] of wait.stops) if (wakeable !== undefined) leaveStop(wait, stop);
		if (wait.stops.size !== 0) {
			setWaitPhase(wait, FALLBACK);
			continue;
		}
		TRANSITION_WAITS!.delete(wait);
		// After a timeout fallback, no later render ends the transition.
		finishTransitionHookBatch(group);
	}
}

/** A held batch and the batches entangled into it stay pending until it finishes. */
export function raiseHeldTransitionBatch(batch: TransitionActionBatch): void {
	batch.finished = false;
	if (TRANSITION_HOOK_DRIVER && batch.hook !== null) {
		// The drain rendering this batch's work held it: isPending stays raised.
		if (batch.falling) TRANSITION_HOOK_DRIVER.cancelFall(batch);
		// A finished batch that a later round re-holds becomes pending again.
		TRANSITION_HOOK_DRIVER.publish(batch);
	}
	const members = batch.members;
	if (members !== null)
		for (let i = 0; i < members.length; i++) raiseHeldTransitionBatch(members[i]);
}

// ── Commit coordination (entangled transitions) ─────────────────────────────
// React commits a transition's whole tree atomically. Octane's documented model
// is narrower: it coordinates per-boundary reveals, while ordinary pre-timeout
// same-identity renders retain the global-WIP divergence documented in
// SUSPENSE_DIVERGENCE.md #4. In particular, fallback-hidden boundaries can prove
// their whole primary ready under a captured retry and reveal their DOM + public
// ref/layout lifecycle together; without coordination A would reveal while B's
// fallback remained visible.
//
// `HELD_TRANSITIONS` is the set of boundaries currently holding prior content for an
// in-flight transition (transitionHeld === true). `STAGED_REVEALS` is the subset
// whose current retry is staged waiting for the rest. A fallback-hidden retry joins
// only after its entire body completes (not merely its first thenable). Held
// boundaries that hold a common batch form a group (stagedRevealGroup), as React
// renders and commits each transition lane on its own (parallel transitions,
// React 19.3): when every member of a group is staged, `flushStagedReveals`
// commits it while unrelated groups keep holding. Abandoning a held boundary
// (urgent supersede / error / unmount) removes it and re-checks, so the remaining
// group isn't stranded waiting on a boundary that will never resolve.
export const HELD_TRANSITIONS = new Set<TrySlot>();
export const STAGED_REVEALS = new Set<TrySlot>();

/**
 * A group of held boundaries that is fully staged, or null, skipping the groups
 * already `flushed` and adding the result's members to it. Boundaries that hold
 * a common batch form a group, transitively. Boundaries with no hold (their
 * transition folded no hook work and applied no root request, or their hold is
 * being retried) form one group of their own, the barrier before parallel
 * transitions, and never join a batch's group. A boundary holding only a root
 * request reveals by retrying it, alone. Runs when a boundary stages, on a
 * handful of boundaries.
 */
export function stagedRevealGroup(flushed: Set<TrySlot>): TrySlot[] | null {
	// A group still waiting is scanned again on the next call: flushing another
	// group can make it ready.
	const seen = new Set<TrySlot>();
	for (const start of STAGED_REVEALS) {
		if (seen.has(start) || flushed.has(start)) continue;
		const group = [start];
		// A sole held boundary is its own group, with or without a hold.
		if (HELD_TRANSITIONS.size !== 1 || !HELD_TRANSITIONS.has(start)) {
			if (!waitsAt(start)) {
				for (const other of HELD_TRANSITIONS)
					if (other !== start && !waitsAt(other)) group.push(other);
			} else
				for (const member of group)
					for (const { stops } of TRANSITION_WAITS!)
						if (stops.has(member))
							for (const stop of stops.keys())
								if (HELD_TRANSITIONS.has(stop as TrySlot) && !group.includes(stop as TrySlot))
									group.push(stop as TrySlot);
		}
		for (const member of group) seen.add(member);
		if (group.every((member) => STAGED_REVEALS.has(member))) {
			for (const member of group) flushed.add(member);
			return group;
		}
	}
	return null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Transition holds (#2029).
//
// A transition render folds its ready batches' hook updates into the root
// transaction (foldHookQueue). When it suspends into a hold, a Suspense boundary
// keeping committed content or a root with no boundary, the whole transaction
// is dropped once that origin's render returns (dropTransitionRender): the
// journal restores DOM and renderer state, the folded cells are discarded, and
// the updates simply stay queued. The boundaries or root that held become the
// batches' holders. A held batch keeps its hooks pending and no render folds it
// (React's suspended lanes) until a holder retries it: its data settled, or a
// new update reached its root (React's markRootUpdated). The retry renders the
// batches' blocks at transition priority and commits the whole screen in one
// flush, or suspends again and goes around.
//
// A `root.render` request rendered at transition priority is held work too, as
// React keeps it in the root's update queue: the drop restores the root's
// committed props, and each holding boundary keeps the request until it
// retries it (retryRootRequest). The retry renders the owner's latest request,
// unless a later request or its commit already replaced the held one.
//
// Memo state gets a second copy for a dropped render only. The hook-map entries
// and inline memo cells a transition render replaces are recorded on its
// transaction. A drop restores the committed copies, so a render of the
// committed inputs still hits them, and harvests the dropped copies, so the
// retry adopts the requests the dropped render already started instead of
// creating them again (adoptWarmEntry, adoptHarvestedCells). Warm-walk creations
// join the same harvest, because each round mints a fresh warm episode.
//
// Urgent work rendered in a dropped transaction is lost with it: a pending cue
// rendered together with its transition (flushSync, act(), a discrete event),
// or an unrelated urgent origin. The drop renders the drain's urgent origins
// again, and on a batch's first hold every origin, so the committed screen
// shows the cue.
// ─────────────────────────────────────────────────────────────────────────────

export interface WarmHarvestEntry {
	slot: HookSlot;
	deps: any[];
	value: any;
	taken: boolean;
	/** Only the held root's own later renders adopt it. */
	owner: RootRenderOwner | undefined;
	/** The hook map of the scope that created it, when that scope survives the drop. */
	hooks: Map<HookSlot, unknown> | undefined;
	nativeWitness?: NativeReadWitness | null;
}

/** Whether a memo write belongs to a transition render that a hold may drop. */
export function inTransitionRender(): boolean {
	return (
		ROOT_RENDER_TRANSACTION !== null &&
		CURRENT_BLOCK !== null &&
		CURRENT_BLOCK.currentRenderMode === 'transition'
	);
}

/** Publish a hook-map memo entry, keeping the committed one for a dropped render. */
export function setMemoEntry(scope: Scope, slot: HookSlot, entry: unknown): void {
	const hooks = ensureHooks(scope);
	if (TRANSITION_ROOT_DRIVER && inTransitionRender())
		(ROOT_RENDER_TRANSACTION!.memos ??= []).push(hooks, slot, hooks.get(slot));
	hooks.set(slot, entry);
}

/** The compiled inline-memo ABI publishes `length` cells from `base` (see Transition holds). */
export function transitionMemoCells(cells: any[], base: number, length: number): void {
	(ROOT_RENDER_TRANSACTION!.memos ??= []).push(cells, base, cells.slice(base, base + length));
}

/** The batch a transition update's batch entangled into (entangleTransitionBatches). */
export function rootTransitionBatch(batch: TransitionActionBatch): TransitionActionBatch {
	while (batch.merged !== null) batch = batch.merged;
	return batch;
}

/**
 * Two batches that update one hook cell commit together, as React entangles
 * transitions that share an update queue: `from` folds, holds and schedules as
 * part of `into`, and its hooks stay pending until `into` finishes. Returns the
 * batch they render as.
 */
export function entangleTransitionBatches(
	into: TransitionActionBatch,
	from: TransitionActionBatch,
): TransitionActionBatch {
	into = rootTransitionBatch(into);
	from = rootTransitionBatch(from);
	if (into === from) return into;
	if (STORE_USED) {
		if (from.storeWrite === 'explicit') into.storeWrite = 'explicit';
		forgetStorePeers(from);
	}
	from.merged = into;
	(into.members ??= []).push(from);
	// A previously flushed group can still be waiting on a newer member.
	// Each such member decrements the final root when it flushes.
	into.waiting += from.waiting + (from.flushed ? 0 : 1);
	// The waits of the whole group keep it from rendering (setWaitPhase).
	into.suspended += from.suspended;
	from.suspended = 0;
	for (const block of from.blocks) noteTransitionBlock(into, block);
	const signals = from.signals;
	if (signals) {
		from.signals = undefined;
		if (into.signals === null) queuePendingSignalPromotion(signals);
		else (into.signals ??= []).push(...signals);
	}
	// Settle only after transferring the signals and counting pending work.
	if (STORE_USED && from.blocks.length && into.storePeers?.size) commitUnreadStore(into);
	return into;
}

/**
 * Whether a render folds a queued transition update (see foldHookQueue). A
 * transaction that folds it holds its batch if a hold drops that transaction.
 */
export function foldTransitionUpdate(
	batch: TransitionActionBatch,
	transition: boolean,
	transaction: RootRenderTransaction | null,
): boolean {
	if (
		!transitionBatchReady(batch, transaction?.owner) ||
		(!transition &&
			CUE_RENDERS.length !== 0 &&
			CUE_RENDERS[CUE_RENDERS.length - 1] === CURRENT_BLOCK)
	)
		return false;
	if (transaction !== null) {
		const root = rootTransitionBatch(batch);
		if (
			hydrationStarted &&
			STORE_USED &&
			transaction.owner.storeHydration?.pending.size &&
			HYDRATION_SUSPENSE?.holdStoreBatch(transaction.owner, root)
		)
			return false;
		noteTransitionBatch(transaction, root);
	}
	return true;
}

/** Entangle `batch` into the transition before it in one hook, if that one still goes on. */
export function joinEarlierTransition(
	earlier: TransitionActionBatch | null | undefined,
	batch: TransitionActionBatch,
): TransitionActionBatch {
	const ended = !earlier || rootTransitionBatch(earlier).finished;
	return entangleTransitionBatches(ended ? batch : earlier, batch);
}

/**
 * An update of `batch` joined the queue of a root. As in React, all transitions of one hook show
 * together there: each of them ends in its one isPending state.
 */
function joinTransition(
	batch: TransitionActionBatch,
	owner: RootRenderOwner | undefined,
): TransitionActionBatch {
	for (const hook of [batch.hook, ...(batch.hooks ?? [])])
		if (hook?.block.idState.renderOwner === owner) {
			joinEarlierTransition(hook!.joined, batch);
			hook!.joined = batch;
		}
	return rootTransitionBatch(batch);
}

/**
 * A transition update joined `cell`'s queue (enqueueHookUpdate). Every batch
 * with an update in one queue commits as one (entangleTransitionBatches), and
 * the batch renders `block` when it is ready.
 */
export function queueTransitionUpdate(
	cell: QueuedCell,
	batch: TransitionActionBatch,
	block: Block,
	type: 'state' | 'reducer' | 'action-state' | 'transition-pending',
	slot: HookSlot,
): void {
	let into = joinTransition(batch, block.idState.renderOwner);
	for (let update: HookUpdate | null = cell.queue; update !== null; update = update.next)
		if (update.batch !== null) into = entangleTransitionBatches(update.batch, into);
	noteTransitionBlock(into, block);
	(batch.updates ??= []).push(type === 'state' ? cell : null, block);
	// A transition reports its cause when its work renders (scheduleTransitionBatch).
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		(into.profile ??= []).push(cell, block, type, slot);
}

/** A transaction that folds a batch's updates holds the batch if it is dropped. */
export function noteTransitionBatch(
	transaction: RootRenderTransaction,
	batch: TransitionActionBatch,
): void {
	batch.origin = TRANSITION_ORIGIN;
	if (batch.stamp === transaction.createdStamp) return;
	batch.stamp = transaction.createdStamp;
	(transaction.batches ??= []).push(batch);
}

/** The batches that the origin rendering now has folded, or all of them outside a drain. */
function originBatches(transaction: RootRenderTransaction): TransitionActionBatch[] {
	const origin = TRANSITION_ORIGIN;
	return transaction.batches?.filter((batch) => origin === null || batch.origin === origin) ?? [];
}

/**
 * Drop a transaction whose transition render suspended into a hold (see
 * Transition holds). Returns false when there is nothing to hold: no hook work
 * was folded and no root request applied, or every holder already stopped
 * holding, and the transaction then commits as before, with any boundary
 * holding on its own.
 *
 * `resumed`: a resumed time slice suspended (resumePausedTransitions). No origin
 * is drained then, and the drains that rendered the transaction's origins have
 * ended, so it holds every batch and any root request the transaction applied
 * at transition priority.
 */
export function dropTransitionRender(transaction: RootRenderTransaction, resumed = false): boolean {
	const holders = transaction.holders!;
	transaction.holders = null;
	const owner = transaction.owner;
	// A drained origin holds the batches its own render folded; other
	// transitions in the drain render again and can still commit.
	const origin = TRANSITION_ORIGIN;
	let batches = originBatches(transaction);
	// So does the root request it applied at transition priority; after a resumed
	// slice, whichever origin applied it.
	const root = owner.current;
	let requestBatch = transaction.rootRequest ? rootRequestBatch(owner) : null;
	const request =
		transaction.rootRequest &&
		root !== null &&
		(resumed || origin === root || (requestBatch !== null && batches.includes(requestBatch))) &&
		root.currentRenderMode === 'transition';
	if (!request) requestBatch = null;
	if (owner.disposed) return false;
	if (batches.length === 0 && !request) {
		// A render that stopped at a visible boundary must not commit around it, whatever it was for.
		if (origin === null || !holders.some((holder) => (holder as TrySlot).transitionHeld))
			return false;
		batches = [finishedTransition(origin)];
	}
	// A transition can read a held store before or after folding a hook.
	// Drop just this origin's work. Retrying the entire root would replace
	// sibling server arms that never read this store.
	if (hydrationStarted && STORE_USED && holders.length === 0 && HYDRATION_SUSPENSE) {
		// A standalone write already masks just the reader. Holding the slot
		// too would hide the divergence from a later transition.
		let held = false;
		for (const batch of batches)
			if (batch.storeWrite !== 'implicit' && HYDRATION_SUSPENSE.holdStoreBatch(owner, batch, true))
				held = true;
		if (!held) return false;
		renderDroppedTransaction(transaction, true);
		return true;
	}
	// A root that suspended retries its request itself (suspendRootRender).
	let live = false;
	for (const holder of holders)
		if (
			(holder as TrySlot).__kind === 'trySlotSlot'
				? (holder as TrySlot).transitionHeld
				: batches.length !== 0 || requestBatch !== null
		)
			live = true;
	if (!live) return false;
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		__profileCount(ProfileCounter.ROLLBACK_TRANSITION);
	if (TRANSITION_HARVEST !== null)
		for (let i = 0; i < TRANSITION_HARVEST.length; i++) TRANSITION_HARVEST[i].taken = false;
	let first = false;
	for (const batch of batches) {
		if (STORE_USED && batch.storeWrite === 'implicit') {
			deferUnreadStores(batch, ARMED_TRANSITION_FALLS);
			// In a layout effect the first write can still be queued when a
			// mounted reader suspends on the second one.
			if (!batch.held && TRANSITION_FALLS.length) deferUnreadStores(batch, TRANSITION_FALLS);
		}
		if (!batch.held) first = batch.held = true;
	}
	// A pending cue rendered with the request it announces is lost with it, as is
	// urgent work: the origins holding a cue no drop has rendered again render again.
	renderDroppedTransaction(
		transaction,
		first,
		requestBatch !== null && takeRequestCues(requestBatch) ? requestBatch : null,
	);
	const generation = request ? owner.generation : -1;
	// What stopped in one render shows together.
	for (const batch of batches) entangleTransitionBatches(batches[0], batch);
	for (const batch of batches)
		holdAttempt(
			transaction,
			batch,
			holders,
			true,
			requestBatch === null || batch === requestBatch ? generation : -1,
		);
	// The request's transition can still render its hook updates in other roots.
	if (request && (requestBatch === null ? batches.length === 0 : !batches.includes(requestBatch)))
		holdAttempt(
			transaction,
			requestBatch ?? finishedTransition(),
			holders,
			requestBatch !== null &&
				requestBatch.blocks.some((b) => b !== root && b.idState.renderOwner === owner),
			generation,
		);
	// Signals are shared by every root. Another root that rendered a batch with
	// pending signals that this one now holds waits with it, rather than commit
	// those signals alone.
	for (const other of ROOT_RENDER_TRANSACTIONS)
		if (
			other !== transaction &&
			!other.aborted &&
			other.batches !== null &&
			other.batches.some((batch) => batch.signals && batches.includes(batch))
		)
			renderDroppedTransaction(other, true);
	return true;
}

/** The owner of a root request whose transition is over, or of a render of `origin` that has none. */
function finishedTransition(origin?: Block): TransitionActionBatch {
	const batch = createTransitionActionBatch();
	batch.closed = batch.flushed = batch.held = batch.workComplete = true;
	if (origin) batch.blocks.push(origin);
	return batch;
}

/**
 * Roll a dropped transaction back and render this drain's origins in it again:
 * every origin (`all`), or only its urgent ones and those holding a hook of
 * `cues`, whose work the drop lost.
 */
function renderDroppedTransaction(
	transaction: RootRenderTransaction,
	all: boolean,
	cues: TransitionActionBatch | null = null,
): void {
	const owner = transaction.owner;
	restoreTransitionMemos(transaction, true);
	// If the transition waited before, its parts still show what they did: a memo can skip them.
	if (!transaction.aborted) rollbackRootRender(transaction, !all);
	// Later origins in this drain render, and commit, in a transaction of their own.
	if (owner.transaction === transaction) owner.transaction = null;
	// The scheduled Blocks this drain rendered in the dropped transaction.
	for (let i = 0, end = QUEUE.length; i < end; i++) {
		const origin = QUEUE[i];
		if (origin.drainStamp !== DRAIN_ID || origin.disposed || origin.idState.renderOwner !== owner)
			continue;
		harvestTransitionWarmValues(origin);
		if (
			all ||
			origin.currentRenderMode === 'urgent' ||
			(cues !== null && holdsBatchHook(cues, origin))
		)
			scheduleRender(origin);
	}
}

/** Whether a boundary holds transition work that the render in progress did not fold. */
export function holdsUnrenderedTransition(state: TrySlot): boolean {
	for (const wait of TRANSITION_WAITS ?? [])
		if (
			wait.phase !== RENDERS &&
			wait.stops.has(state) &&
			// Any render of the root's request renders its latest one.
			(wait.folded ||
				(!ROOT_RENDER_TRANSACTION?.rootRequest && wait.owner.generation === wait.request))
		)
			return true;
	return false;
}

// ── Root requests in transitions ─────────────────────────────────────────────
// A root.render inside a transition belongs to that transition, as React queues
// it on the root in the transition's lane, the lane of `setPending(false)`. The
// owner records the transition's batch (supersedeRootRequest). A dropped render
// of the request makes the batch wait (holdAttempt), so isPending stays raised
// until the request commits. That wait keeps the batch pending but not
// suspended: its turn renders the request again (retryRootRequest), and the
// transition's hook work elsewhere still renders as it would beside a held hook
// update. React keeps each root's updates in
// one queue, so a later request supersedes the held one: a transition request
// entangles the earlier transition with its own, and an urgent one ends it.
// ─────────────────────────────────────────────────────────────────────────────

/** The unfinished transition of the owner's latest root request, or null. */
export function rootRequestBatch(owner: RootRenderOwner): TransitionActionBatch | null {
	const batch = owner.requestBatch;
	if (batch === null) return null;
	const root = rootTransitionBatch(batch);
	return root.finished ? null : root;
}

/**
 * Whether `batch` or a batch entangled into it has hooks whose cue no dropped
 * render of a request has rendered again yet, marking them all. A transition a
 * later request entangles brings a cue of its own.
 */
function takeRequestCues(batch: TransitionActionBatch): boolean {
	let fresh = !batch.cueRendered;
	batch.cueRendered = true;
	const members = batch.members;
	if (members !== null)
		for (let i = 0; i < members.length; i++) if (takeRequestCues(members[i])) fresh = true;
	return fresh;
}

/** Whether `block` holds a hook of `batch` or of a batch entangled into it. */
function holdsBatchHook(batch: TransitionActionBatch, block: Block): boolean {
	if (batch.hook?.block === block || batch.hooks?.some((hook) => hook.block === block) === true)
		return true;
	const members = batch.members;
	if (members !== null)
		for (let i = 0; i < members.length; i++) if (holdsBatchHook(members[i], block)) return true;
	return false;
}

/**
 * A new root.render (`render`), or the root's unmount, supersedes its latest
 * request: the root's holders stop holding that request's transition, which
 * falls with the next drain unless another root it rendered still holds it. A
 * transition request entangles that transition into its own, so both stay
 * pending until the new request commits; an urgent one ends it.
 */
export function supersedeRootRequest(owner: RootRenderOwner, render: boolean): void {
	if (owner.current !== null) SLICE_STARTS?.delete(owner.current);
	const previous = rootRequestBatch(owner);
	const batch = render && isTransitionUpdateContext() ? transitionActionBatchForUpdate() : null;
	// Until a root shows something, its requests render at once.
	const root = owner.current?.mounted && !owner.current.disposed ? owner.current : null;
	owner.requestBatch = root === null ? null : batch;
	owner.followsUrgent = urgentRequestWaits(owner);
	if (batch !== null && root !== null) {
		noteTransitionBlock(joinTransition(batch, owner), root);
		(batch.updates ??= []).push(null, root);
	}
	if (previous === null) return;
	releaseRequestHolds(owner, previous);
	if (batch === null) return;
	entangleTransitionBatches(previous, batch);
}

/**
 * Whether the owner's latest request can't render yet: its transition renders it together with its
 * other updates (scheduleTransitionBatch), and after an earlier urgent request (requestCommitted).
 */
export function requestWaits(owner: RootRenderOwner): boolean {
	const batch = rootRequestBatch(owner);
	if (batch === null) return false;
	// The callback that made it still runs, and called flushSync or act.
	const open = inFlush && ACTIVE_TRANSITION_ACTION_BATCH !== null && batch.suspended === 0;
	return (!open && !transitionBatchReady(batch, owner)) || urgentRequestWaits(owner);
}

function urgentRequestWaits(owner: RootRenderOwner): boolean {
	const root = owner.current;
	return owner.request !== null && root!.pending && root!.pendingMode !== 'transition';
}

/** A later request no longer supersedes this one. After an urgent one, a transition's can still come. */
export function requestCommitted(owner: RootRenderOwner): void {
	if (owner.requestBatch !== null && owner.followsUrgent) {
		owner.followsUrgent = false;
		retryRootRequest(owner, owner.generation);
	} else owner.requestBatch = null;
}

function releaseRequestHolds(owner: RootRenderOwner, batch: TransitionActionBatch): void {
	for (const wait of TRANSITION_WAITS ?? []) {
		// Another root the transition rendered keeps waiting for its own request.
		if (wait.owner !== owner || wait.request === -1 || rootTransitionBatch(wait.batch) !== batch)
			continue;
		wait.request = -1;
		if (wait.folded) continue;
		endWait(wait);
		if (!wait.batch.pendingHolds) retryTransitionBatch(wait.batch, false, true);
	}
}

/** A replaced or unmounted root abandons what it held. */
export function discardHeldRoot(owner: RootRenderOwner): void {
	preemptPausedTransition(owner, false);
	if (!ROOT_SUSPENSE) return;
	for (const wait of TRANSITION_WAITS ?? [])
		if (wait.stops.has(owner)) {
			endWait(wait);
			finishTransitionHookBatch(wait.batch);
		}
}

// ─────────────────────────────────────────────────────────────────────────────
// Interruptible transition time-slicing.
//
// A transition host task renders synchronously on the JS call stack while under
// its ~5 ms budget (SLICE_BUDGET_MS). Once the budget expires or the browser
// reports pending input, SLICE_YIELDED flips true and the active stack unwinds,
// appending remaining child/list continuations to SLICE_UNWIND in DFS pre-order.
// Reversing SLICE_UNWIND onto a LIFO work stack preserves exact DFS pre-order
// across slices. No live DOM, committed hook cells, effects, or refs publish
// until the final slice finishes (#2043). An overlapping or superseding update for
// the same root preempts the paused slice by rolling back its RootRenderTransaction
// and re-queueing its origins and transition falls.
// ─────────────────────────────────────────────────────────────────────────────

const SLICE_BUDGET_MS = 5;
const SLICE_EXPIRATION_MS = 5000;

type SliceTask = (() => void) | Block | number;
type SliceTaskTarget = Block | ForSlot | ForSliceRange | SliceTask[];

export interface PendingHiddenReveal {
	state: TrySlot;
	mode: 'urgent' | 'transition' | undefined;
	reason: 'update' | 'parent' | 'retry';
}

interface PausedTransition {
	owner: RootRenderOwner;
	transaction: RootRenderTransaction;
	work: SliceTask[];
	origin: Block;
	subtreeRoot: Block;
	/** Whose boundaries get an error of a later step, as in drainQueue. */
	failedFrom: Block;
	singleOrigin: boolean;
	originDeferred: boolean;
	deferredSameRoot: Block[] | null;
	warmEpisode: number;
	startedAt: number;
	requeueReveal: PendingHiddenReveal | null;
	bailedBlocks: Set<Block> | null;
	contextMutated: boolean;
}

// Rollback discards the transaction, but its queued updates still have the
// original deadline. A new batch or root request gets a fresh start instead.
let SLICE_STARTS: WeakMap<Block, number> | null = null;
let PAUSED_TRANSITIONS: Map<RootRenderOwner, PausedTransition> | null = null;
let DEFERRED_HIDDEN_REVEALS: WeakMap<TrySlot, PendingHiddenReveal> | null = null;
let PENDING_PAUSED_REVEAL: PendingHiddenReveal | null = null;
let SLICE_TASK_TARGETS: WeakMap<() => void, SliceTaskTarget> | null = null;
const PAUSED_ARMED_FALLS: typeof ARMED_TRANSITION_FALLS = [];
let DISJOINT_URGENT_OWNER: RootRenderOwner | null = null;

export function setDisjointUrgentOwner(owner: RootRenderOwner | null): void {
	DISJOINT_URGENT_OWNER = owner;
}

export function isOwnerPaused(owner: RootRenderOwner): boolean {
	return PAUSED_TRANSITIONS !== null && PAUSED_TRANSITIONS.has(owner);
}

function isBlockObj(v: any): v is Block {
	return v?.parentBlock !== undefined;
}

function blockInSubtree(b: Block | null | undefined, root: Block): boolean {
	return b != null && (b === root || blockIsAncestorOf(root, b));
}

function blockOverlaps(a: Block | null | undefined, b: Block): boolean {
	return a != null && (a === b || blockIsAncestorOf(a, b) || blockIsAncestorOf(b, a));
}

function findRowInForSlot(block: Block, stopAt: Block, slot: ForSlot): Block | null {
	for (let p: Block | null = block; p !== null && p !== stopAt; p = p.parentBlock) {
		if (p.forSlot === slot) return p;
	}
	return null;
}

function slotTouchesSubtree(
	target: any,
	root: Block,
	subtree: Block,
	extra: any,
	propKey?: any,
): boolean {
	const k = target.__kind;
	if (k === 'componentSlot' || k === 'branchSlot') {
		const b = target.block as Block | null | undefined;
		const prev = propKey !== undefined ? extra : extra?.block;
		return blockInSubtree(b, root) || (prev !== b && isBlockObj(prev) && blockOverlaps(prev, root));
	}
	if (k === 'trySlotSlot' || k === 'errorSlotSlot') {
		return (
			blockInSubtree(target.parentBlock, root) ||
			blockOverlaps(target.block, root) ||
			blockOverlaps(target.tryBlock, root) ||
			(propKey !== undefined
				? isBlockObj(extra) && blockOverlaps(extra, root)
				: extra != null &&
					(blockOverlaps(extra.block, root) || blockOverlaps(extra.tryBlock, root)))
		);
	}
	if (propKey === undefined) return true;
	if (k === 'forBlockSlot')
		return (
			propKey !== 'env' &&
			propKey !== 'cachedDeps' &&
			propKey !== 'selectionItems' &&
			findRowInForSlot(root, subtree, target as ForSlot) !== null
		);
	return (
		k !== 'childSlot' ||
		blockInSubtree(target.block, root) ||
		(target.forSlot != null &&
			findRowInForSlot(root, subtree, target.forSlot as ForSlot) !== null) ||
		blockInSubtree(target.portal?.block, root)
	);
}

function logTouchesSubtree(log: any[] | null, root: Block, subtree: Block): boolean {
	if (log === null) return false;
	for (let i = 0; i < log.length; i += 4) {
		const tag = log[i];
		const target = log[i + 1];
		switch (tag) {
			case JOURNAL_RENDER:
			case JOURNAL_INPUTS:
			case JOURNAL_CREATED:
				if (blockInSubtree(target as Block, root)) return true;
				break;
			case JOURNAL_FRONTIER_MOUNT:
			case JOURNAL_FRESH_SLOT:
				if (blockInSubtree((target as Scope).block, root)) return true;
				break;
			case JOURNAL_BAG:
				if (isBlockObj(log[i + 3])) {
					if (blockInSubtree(log[i + 3], root)) return true;
					break;
				}
			// fall through
			case JOURNAL_PROP: {
				if (target == null || typeof target !== 'object') return true;
				const isProp = tag === JOURNAL_PROP;
				if ('__kind' in target) {
					if (
						slotTouchesSubtree(
							target,
							root,
							subtree,
							isProp ? log[i + 3] : log[i + 2],
							isProp ? log[i + 2] : undefined,
						)
					)
						return true;
				} else if (isProp && 'parentBlock' in target) {
					if (blockInSubtree(target as Block, root)) return true;
				} else if (isBlockObj(target.block)) {
					if (blockInSubtree(target.block, root)) return true;
				} else {
					return true;
				}
				break;
			}
			case JOURNAL_UNDO: {
				const ownerSlot = log[i + 3];
				if (ownerSlot?.__kind === 'forBlockSlot') {
					if (findRowInForSlot(root, subtree, ownerSlot as ForSlot) !== null) return true;
					break;
				}
				return true;
			}
			case JOURNAL_OPS:
				// Nested journal-window bookmark on the transaction; writes inside
				// the window emit their own journal entries checked above.
				break;
			default:
				// Conservatively reject JOURNAL_EVENT_OWNER or any unattributed journal
				// entry that could touch the urgent subtree.
				return true;
		}
	}
	return false;
}

const enum SliceOverlap {
	None,
	UnvisitedRow,
	Conflict,
}

function sliceWorkOverlap(
	work: SliceTask[],
	root: Block,
	subtree: Block,
	overlap = SliceOverlap.None,
): SliceOverlap {
	for (let i = 0; i < work.length; i++) {
		const item = work[i];
		if (typeof item === 'number') continue;
		if (typeof item === 'function') {
			const target = SLICE_TASK_TARGETS?.get(item);
			if (target === undefined) return SliceOverlap.Conflict;
			if (Array.isArray(target)) {
				overlap = sliceWorkOverlap(target, root, subtree, overlap);
				if (overlap === SliceOverlap.Conflict) return overlap;
			} else if ('__kind' in target) {
				if (target.__kind === 'forRange') {
					if (blockInSubtree(target.owner, root)) return SliceOverlap.Conflict;
					const row = findRowInForSlot(root, subtree, target.slot);
					if (row !== null && row.itemIndex >= target.from) {
						if (row !== root || overlap !== SliceOverlap.None) return SliceOverlap.Conflict;
						overlap = SliceOverlap.UnvisitedRow;
					}
				} else if (target.__kind === 'forBlockSlot') {
					if (findRowInForSlot(root, subtree, target) !== null) return SliceOverlap.Conflict;
				}
			} else if (blockOverlaps(target as Block, root)) {
				return SliceOverlap.Conflict;
			}
		} else if (blockOverlaps(item as Block, root)) {
			return SliceOverlap.Conflict;
		}
	}
	return overlap;
}

function findUntouchedDescendant(
	paused: PausedTransition,
	urgentRoot: Block,
	allowUnvisited: boolean,
): Block | null {
	const subtree = paused.subtreeRoot;
	if (paused.contextMutated || !blockIsAncestorOf(subtree, urgentRoot)) return null;
	let bailed: Block | null = null;
	let row: Block | null = null;
	for (let p: Block | null = urgentRoot; p !== null && p !== subtree; p = p.parentBlock) {
		if (paused.bailedBlocks?.has(p)) bailed = p;
		if (allowUnvisited && p.forSlot && p !== urgentRoot) row = p;
	}
	// A prefix continuation hasn't read the remaining keys or written their
	// rows yet. It will reconcile those rows from the latest committed state,
	// even if the suffix turns out to move or replace the edited row.
	const untouched = bailed ?? row;
	if (untouched === null || untouched.disposed) return null;
	const expected = bailed === null ? SliceOverlap.UnvisitedRow : SliceOverlap.None;
	if (sliceWorkOverlap(paused.work, untouched, subtree) !== expected) return null;
	const tx = paused.transaction;
	if (tx.retired !== null && tx.retired.size !== 0) {
		for (const retired of tx.retired) {
			if (blockOverlaps(retired, untouched)) return null;
		}
	}
	if (logTouchesSubtree(tx.log, untouched, subtree)) return null;
	return untouched;
}

function isSafeArmedBlock(
	other: Block,
	urgentRoot: Block,
	subtree: Block,
	untouched: Block | null,
): boolean {
	return (
		!blockOverlaps(urgentRoot, other) ||
		(untouched !== null && blockInSubtree(other, subtree) && blockIsAncestorOf(other, untouched))
	);
}

function canReusePausedWork(paused: PausedTransition): boolean {
	const tx = paused.transaction;
	if (
		!paused.singleOrigin ||
		tx.aborted ||
		tx.holders !== null ||
		tx.rootRequest ||
		tx.hydrating === true ||
		paused.owner.request !== null ||
		paused.subtreeRoot.disposed
	)
		return false;
	const capture = tx.capture;
	if (
		capture !== null &&
		(capture.stores.length !== 0 ||
			capture.presentations !== undefined ||
			capture.hostEvents !== undefined ||
			(NATIVE_READ_DRIVER && hasNativeReadCapture(NATIVE_READ_DRIVER, capture)))
	)
		return false;
	return true;
}

function canBypassPausedEntry(
	paused: PausedTransition,
	block: Block,
	visibilityOwner: ScheduledVisibilityOwner | null,
): boolean {
	if (!canReusePausedWork(paused)) return false;
	const urgentRoot =
		visibilityOwner === null
			? block
			: visibilityOwner.__kind === 'trySlotSlot'
				? visibilityOwner.tryBlock
				: visibilityOwner.block;
	if (urgentRoot === null) return false;
	const subtree = paused.subtreeRoot;
	let untouched: Block | null = null;
	if (blockOverlaps(urgentRoot, subtree)) {
		untouched = findUntouchedDescendant(paused, urgentRoot, visibilityOwner === null);
		if (untouched === null) return false;
	}
	if (paused.deferredSameRoot !== null) {
		for (let k = 0; k < paused.deferredSameRoot.length; k++) {
			if (blockOverlaps(urgentRoot, paused.deferredSameRoot[k])) return false;
		}
	}
	for (let k = 0; k < PAUSED_ARMED_FALLS.length; k += 2) {
		const batch = PAUSED_ARMED_FALLS[k] as TransitionActionBatch;
		if (
			batch.hook !== null &&
			batch.hook.tentative &&
			!isSafeArmedBlock(batch.hook.block, urgentRoot, subtree, untouched)
		)
			return false;
		if (batch.hooks !== null) {
			for (const hook of batch.hooks) {
				if (hook.tentative && !isSafeArmedBlock(hook.block, urgentRoot, subtree, untouched))
					return false;
			}
		}
		for (let j = 0; j < batch.blocks.length; j++) {
			if (!isSafeArmedBlock(batch.blocks[j], urgentRoot, subtree, untouched)) return false;
		}
	}
	for (let k = 0; k < TRANSITION_QUEUE.length; k++) {
		if (blockOverlaps(urgentRoot, TRANSITION_QUEUE[k])) return false;
	}
	if (
		FLUSHED_TRANSITION_BATCHES.length !== 0 &&
		(hasQueuedTransitionCells(block) ||
			(urgentRoot !== block && hasQueuedTransitionCells(urgentRoot)) ||
			(untouched !== null &&
				untouched !== block &&
				untouched !== urgentRoot &&
				hasQueuedTransitionCells(untouched)))
	)
		return false;
	return true;
}

export function canBypassPausedForBlock(
	owner: RootRenderOwner,
	block: Block,
	visibilityOwner: ScheduledVisibilityOwner | null,
): boolean {
	if (PAUSED_TRANSITIONS === null || PAUSED_TRANSITIONS.size === 0) return false;
	const paused = PAUSED_TRANSITIONS.get(owner);
	if (paused === undefined) return false;
	return canBypassPausedEntry(paused, block, visibilityOwner);
}

export function setPendingPausedReveal(reveal: PendingHiddenReveal | null): void {
	PENDING_PAUSED_REVEAL = reveal;
}

export function hasDeferredHiddenReveal(state: TrySlot): boolean {
	return DEFERRED_HIDDEN_REVEALS?.has(state) === true;
}

export function takeDeferredHiddenReveal(state: TrySlot): PendingHiddenReveal | undefined {
	const reveal = DEFERRED_HIDDEN_REVEALS?.get(state);
	if (reveal !== undefined) DEFERRED_HIDDEN_REVEALS!.delete(state);
	return reveal;
}

export function clearDeferredHiddenReveal(state: TrySlot): void {
	DEFERRED_HIDDEN_REVEALS?.delete(state);
}

let DISCRETE_MICROTASK_ACTIVE = false;
let discreteMicrotaskQueued = false;

function clearDiscreteMicrotask(): void {
	DISCRETE_MICROTASK_ACTIVE = false;
	discreteMicrotaskQueued = false;
}

export function markDiscreteMicrotask(): void {
	DISCRETE_MICROTASK_ACTIVE = true;
	if (!discreteMicrotaskQueued) {
		discreteMicrotaskQueued = true;
		queueMicrotask(clearDiscreteMicrotask);
	}
}

/**
 * `unqueued`: the caller knows the block is not pending, so the scan is skipped.
 * A stale entry for it may still sit in a queue; the second push is harmless
 * because the drain skips blocks that are not pending when it reaches them.
 */
function queuePausedBlock(
	block: Block,
	deferred: boolean,
	intoActiveDrain: boolean,
	unqueued = false,
): void {
	CONSUMED_TRANSITION_BLOCKS?.delete(block);
	if (!block.pending) {
		block.pending = true;
		block.pendingMode = 'transition';
		block.pendingDeferred = deferred;
	} else if (!intoActiveDrain && deferred && block.pendingMode === 'transition') {
		block.pendingDeferred = true;
	}
	const q = intoActiveDrain ? QUEUE : TRANSITION_QUEUE;
	if (unqueued || q.indexOf(block) === -1) q.push(block);
}

export function deferDiscreteHiddenReveal(
	state: TrySlot,
	mode: 'urgent' | 'transition' | undefined,
	reason: 'update' | 'parent' | 'retry',
): boolean {
	if (!DISCRETE_MICROTASK_ACTIVE) return false;
	const tryBlock = state.tryBlock;
	if (tryBlock === null || tryBlock.disposed || state.hiddenDom === null) return false;
	(DEFERRED_HIDDEN_REVEALS ??= new WeakMap()).set(state, { state, mode, reason });
	queuePausedBlock(tryBlock, false, false);
	scheduleTransitionTask();
	return true;
}
const SLICE_UNWIND: SliceTask[] = [];
let SLICE_BAILED_BLOCKS: Set<Block> | null = null;
let sliceStartCtxEpoch = 0;
let RESUMING_SLICE_OWNER: RootRenderOwner | null = null;
let SLICE_INHIBIT = 0;
let inhibitedYielded = false;
let sliceDeadline = 0;
let sliceChecks = 0;

interface NavigatorScheduling {
	isInputPending?: () => boolean;
}
let hostScheduling: NavigatorScheduling | null | undefined;

function sliceNow(): number {
	return typeof performance === 'object' ? performance.now() : Date.now();
}

function hasPendingHostInput(): boolean {
	if (hostScheduling === undefined) {
		const s =
			typeof navigator === 'object'
				? (navigator as Navigator & { scheduling?: NavigatorScheduling }).scheduling
				: undefined;
		hostScheduling = typeof s?.isInputPending === 'function' ? s : null;
	}
	return hostScheduling !== null && hostScheduling.isInputPending!();
}

export function beginTransitionSlice(origin: Block | null, paused?: PausedTransition): number {
	const now = sliceNow();
	const start = paused?.startedAt ?? (origin === null ? now : (SLICE_STARTS?.get(origin) ?? now));
	if (!paused && origin !== null) SLICE_STARTS?.delete(origin);
	SLICE_UNWIND.length = 0;
	// A reveal that pauses inside a resumed slice belongs to that slice's entry.
	if (ROOT_SUSPENSE) PENDING_PAUSED_REVEAL = null;
	SLICE_BAILED_BLOCKS = paused?.bailedBlocks ?? null;
	sliceStartCtxEpoch = EPOCH_CELL.value;
	inhibitedYielded = false;
	// Prevent starvation under continuous unrelated urgent input on the same root.
	sliceDeadline = now - start >= SLICE_EXPIRATION_MS ? Infinity : now + SLICE_BUDGET_MS;
	sliceChecks = 0;
	setSliceState(true, false);
	return start;
}

export function recordSliceBailout(block: Block): void {
	if (
		!SLICE_ACTIVE ||
		SLICE_INHIBIT > 0 ||
		block === CURRENT_BLOCK ||
		block.disposed ||
		!block.mounted ||
		block.renderStatus !== RENDER_VALID ||
		(WIP_CAPTURE !== null && !WIP_CAPTURE.rootTransaction)
	)
		return;
	(SLICE_BAILED_BLOCKS ??= new Set()).add(block);
}

export function inhibitSlice(delta: 1 | -1): void {
	if (delta === 1) {
		if (SLICE_INHIBIT++ === 0 && SLICE_YIELDED) {
			inhibitedYielded = true;
			setSliceState(SLICE_ACTIVE, false);
		}
	} else if (--SLICE_INHIBIT === 0 && inhibitedYielded) {
		inhibitedYielded = false;
		if (SLICE_ACTIVE) setSliceState(true, true);
	}
}

export function checkSliceYield(): boolean {
	if (
		!SLICE_ACTIVE ||
		SLICE_INHIBIT > 0 ||
		(WIP_CAPTURE !== null && WIP_CAPTURE.sliceable !== true)
	)
		return false;
	if (SLICE_YIELDED) return true;
	if (sliceDeadline === Infinity) return false;
	if (sliceNow() >= sliceDeadline || ((++sliceChecks & 7) === 0 && hasPendingHostInput())) {
		setSliceState(true, true);
		return true;
	}
	return false;
}

let SLICE_DISCARDS: WeakMap<() => void, (suspense: boolean) => void> | null = null;

function discardSliceTasks(tasks: SliceTask[], from: number, suspense: boolean): void {
	if (SLICE_DISCARDS !== null) {
		for (let i = tasks.length - 1; i >= from; i--) {
			const task = tasks[i];
			if (typeof task !== 'function') continue;
			const cleanup = SLICE_DISCARDS.get(task);
			if (cleanup !== undefined) {
				SLICE_DISCARDS.delete(task);
				cleanup(suspense);
			}
		}
	}
	if (tasks.length > from) tasks.length = from;
}

function runSliceTask(work: SliceTask[]): void {
	const item = work.pop()!;
	if (typeof item === 'function') {
		item();
		return;
	}
	const flags = work.pop() as number;
	const block = item as Block;
	if (block.disposed) return;
	block.pendingMode = (flags & 2) !== 0 ? 'urgent' : 'transition';
	block.pendingDeferred = (flags & 1) !== 0;
	renderBlock(block);
}

export function sliceUnwindLength(): number {
	return SLICE_UNWIND.length;
}

export function truncateSliceUnwind(mark: number, error?: unknown): void {
	discardSliceTasks(SLICE_UNWIND, mark, isSuspenseException(error));
}

export function wrapSliceBoundary(
	mark: number,
	onEnter: (() => void) | null,
	onExit: (() => void) | null,
	onDone: (() => void) | null,
	onThrow: (error: unknown) => void,
	onDiscard?: ((suspense: boolean) => void) | null,
	// Ends only the task that threw, when it returns true; the work after it runs.
	absorb?: (error: unknown) => boolean,
): void {
	const boundaryWork: SliceTask[] = [];
	while (SLICE_UNWIND.length > mark) boundaryWork.push(SLICE_UNWIND.pop()!);
	const resume = (): void => {
		onEnter?.();
		try {
			const baseMark = SLICE_UNWIND.length;
			let threw = false;
			try {
				while (boundaryWork.length !== 0 && !SLICE_YIELDED) {
					const subMark = SLICE_UNWIND.length;
					try {
						runSliceTask(boundaryWork);
					} catch (error) {
						if (absorb === undefined || !absorb(error)) throw error;
						discardSliceTasks(SLICE_UNWIND, subMark, isSuspenseException(error));
					}
					while (SLICE_UNWIND.length > subMark) boundaryWork.push(SLICE_UNWIND.pop()!);
					if (
						ROOT_RENDER_TRANSACTION !== null &&
						(ROOT_RENDER_TRANSACTION.aborted || ROOT_RENDER_TRANSACTION.holders?.length)
					)
						break;
					if (boundaryWork.length !== 0 && checkSliceYield()) break;
				}
			} catch (error) {
				threw = true;
				SLICE_DISCARDS?.delete(resume);
				const suspense = isSuspenseException(error);
				discardSliceTasks(SLICE_UNWIND, baseMark, suspense);
				discardSliceTasks(boundaryWork, 0, suspense);
				inhibitSlice(1);
				try {
					onThrow(error);
				} finally {
					inhibitSlice(-1);
				}
			}
			if (
				!threw &&
				(ROOT_RENDER_TRANSACTION === null ||
					(!ROOT_RENDER_TRANSACTION.aborted && !ROOT_RENDER_TRANSACTION.holders?.length))
			) {
				if (boundaryWork.length !== 0) SLICE_UNWIND.push(resume);
				else {
					SLICE_DISCARDS?.delete(resume);
					onDone?.();
				}
			}
		} finally {
			onExit?.();
		}
	};
	(SLICE_DISCARDS ??= new WeakMap()).set(resume, (suspense: boolean) => {
		discardSliceTasks(boundaryWork, 0, suspense);
		onDiscard?.(suspense);
	});
	(SLICE_TASK_TARGETS ??= new WeakMap()).set(resume, boundaryWork);
	SLICE_UNWIND.push(resume);
}

export function deferSliceWork(
	fn: () => void,
	onDiscard?: (suspense: boolean) => void,
	target?: Block | ForSlot | ForSliceRange,
): void {
	if (onDiscard !== undefined) (SLICE_DISCARDS ??= new WeakMap()).set(fn, onDiscard);
	if (target !== undefined) (SLICE_TASK_TARGETS ??= new WeakMap()).set(fn, target);
	SLICE_UNWIND.push(fn);
}

export function deferBlockIfYielded(block: Block): boolean {
	if (hydrating || !checkSliceYield()) return false;
	if (SLICE_BAILED_BLOCKS !== null) SLICE_BAILED_BLOCKS.delete(block);
	const flags =
		(CURRENT_BLOCK?.currentRenderMode === 'urgent' ? 2 : 0) |
		(CURRENT_BLOCK?.currentRenderDeferred ? 1 : 0);
	SLICE_UNWIND.push(block, flags);
	return true;
}

function flushSliceUnwind(work: SliceTask[]): void {
	while (SLICE_UNWIND.length !== 0) work.push(SLICE_UNWIND.pop()!);
}

export function hasPausedTransitions(): boolean {
	return PAUSED_TRANSITIONS !== null && PAUSED_TRANSITIONS.size !== 0;
}

/** Run `undo` if the paused render of `owner` is dropped. */
export function undoWithPausedTransition(
	owner: RootRenderOwner | null | undefined,
	undo: () => void,
): void {
	const paused = owner && PAUSED_TRANSITIONS?.get(owner);
	paused?.transaction.log?.push(JOURNAL_UNDO, undo, null, null);
}

function parkPausedTransition(paused: PausedTransition): void {
	if (paused.owner.transaction === paused.transaction) paused.owner.transaction = null;
	(PAUSED_TRANSITIONS ??= new Map()).set(paused.owner, paused);
	if (TRANSITION_ROOT_DRIVER) TRANSITION_ROOT_DRIVER.paused = true;
	scheduleTransitionTask();
}

function batchTouchesPaused(batch: TransitionActionBatch): boolean {
	if (PAUSED_TRANSITIONS !== null) {
		for (const pausedOwner of PAUSED_TRANSITIONS.keys()) {
			if (batchTouchesOwner(batch, pausedOwner)) return true;
		}
	}
	return false;
}

function batchHasPendingBlock(batch: TransitionActionBatch): boolean {
	for (let i = 0; i < batch.blocks.length; i++) {
		const b = batch.blocks[i];
		if (!b.disposed && b.pending) return true;
	}
	return false;
}

function restoreNonPausedPendingHook(hook: TransitionHookSlot, owner: RootRenderOwner): void {
	const hookOwner = hook.block.idState.renderOwner;
	if (
		hookOwner !== undefined &&
		hookOwner !== owner &&
		!PAUSED_TRANSITIONS?.has(hookOwner) &&
		hook.block.pending
	)
		restoreAbortedFallHook(hook);
}

function resetFallingBatch(batch: TransitionActionBatch): void {
	if (!batch.falling) return;
	batch.falling = false;
	if (batch.hook !== null) restoreAbortedFallHook(batch.hook);
	batch.hooks?.forEach(restoreAbortedFallHook);
}

function deferUnreadQueueToTask(fromIndex: number, owner: RootRenderOwner): Block[] | null {
	let deferredSameRoot: Block[] | null = null;
	let urgentRemaining: Block[] | null = null;
	for (let k = fromIndex; k < QUEUE.length; k++) {
		const b = QUEUE[k];
		if (b.disposed) continue;
		if (b.pendingMode === 'urgent') {
			(urgentRemaining ??= []).push(b);
		} else {
			if (TRANSITION_QUEUE.indexOf(b) === -1) TRANSITION_QUEUE.push(b);
			if (b.idState.renderOwner === owner) (deferredSameRoot ??= []).push(b);
		}
	}
	QUEUE.length = 0;
	if (urgentRemaining !== null) {
		for (let k = 0; k < urgentRemaining.length; k++) QUEUE.push(urgentRemaining[k]);
		requestFlush();
	}
	for (let k = 0; k < ARMED_TRANSITION_FALLS.length; k += 2) {
		const batch = ARMED_TRANSITION_FALLS[k] as TransitionActionBatch;
		const submit = ARMED_TRANSITION_FALLS[k + 1] as SubmitDispatchRec | null | undefined;
		if (
			!batchTouchesOwner(batch, owner) &&
			!batchTouchesPaused(batch) &&
			batchHasPendingBlock(batch)
		) {
			// This batch belongs to a non-paused root whose blocks were just deferred
			// back to TRANSITION_QUEUE without rendering. Restore its pending flag so
			// an urgent render on that root does not prematurely commit isPending=false.
			resetFallingBatch(batch);
			TRANSITION_FALLS.push(batch, submit);
		} else {
			if (batch.falling) {
				if (batch.hook !== null) restoreNonPausedPendingHook(batch.hook, owner);
				batch.hooks?.forEach((hook) => restoreNonPausedPendingHook(hook, owner));
			}
			PAUSED_ARMED_FALLS.push(batch, submit);
		}
	}
	ARMED_TRANSITION_FALLS.length = 0;
	return deferredSameRoot;
}

function batchTouchesOwner(batch: TransitionActionBatch, owner: RootRenderOwner): boolean {
	if (batch.hook !== null && batch.hook.block.idState.renderOwner === owner) return true;
	if (batch.hooks !== null) {
		for (const hook of batch.hooks) {
			if (hook.block.idState.renderOwner === owner) return true;
		}
	}
	for (let i = 0; i < batch.blocks.length; i++) {
		if (batch.blocks[i].idState.renderOwner === owner) return true;
	}
	return false;
}

function releasePausedArmedFalls(owner: RootRenderOwner, intoActiveDrain: boolean): boolean {
	if (PAUSED_ARMED_FALLS.length === 0) return false;
	const releaseAll = PAUSED_TRANSITIONS === null || PAUSED_TRANSITIONS.size === 0;
	let keep = 0;
	let returnedToQueue = false;
	for (let i = 0; i < PAUSED_ARMED_FALLS.length; i += 2) {
		const batch = PAUSED_ARMED_FALLS[i] as TransitionActionBatch;
		const submit = PAUSED_ARMED_FALLS[i + 1] as SubmitDispatchRec | null | undefined;
		if (releaseAll || batchTouchesOwner(batch, owner)) {
			resetFallingBatch(batch);
			if (intoActiveDrain) armTransitionFall(batch, submit);
			else {
				TRANSITION_FALLS.push(batch, submit);
				returnedToQueue = true;
			}
		} else {
			PAUSED_ARMED_FALLS[keep++] = batch;
			PAUSED_ARMED_FALLS[keep++] = submit;
		}
	}
	PAUSED_ARMED_FALLS.length = keep;
	return returnedToQueue;
}

export function finishTransitionSlice(
	owner: RootRenderOwner,
	transaction: RootRenderTransaction | null,
	origin: Block,
	subtreeRoot: Block,
	singleOrigin: boolean,
	originDeferred: boolean,
	queueIndex: number,
	startedAt: number,
	hadUncaught: boolean,
	failedFrom: Block,
): boolean {
	const yielded = SLICE_YIELDED;
	const requeueReveal = ROOT_SUSPENSE ? PENDING_PAUSED_REVEAL : null;
	const bailedBlocks = SLICE_BAILED_BLOCKS;
	const contextMutated = EPOCH_CELL.value !== sliceStartCtxEpoch;
	if (ROOT_SUSPENSE) PENDING_PAUSED_REVEAL = null;
	SLICE_BAILED_BLOCKS = null;
	setSliceState(false, false);
	if (
		yielded &&
		SLICE_UNWIND.length !== 0 &&
		transaction !== null &&
		!transaction.aborted &&
		// A masked store read (empty holders) is not a suspension. Finish
		// the origin before deciding whether it folded a linked update.
		!transaction.holders?.length &&
		!hadUncaught
	) {
		const revealBlock = requeueReveal?.state.tryBlock;
		const effectiveOrigin = revealBlock ?? origin;
		noteParkedOrigins(transaction, owner, queueIndex, effectiveOrigin, originDeferred);
		const deferredSameRoot = queueIndex >= 0 ? deferUnreadQueueToTask(queueIndex + 1, owner) : null;
		const work: SliceTask[] = [];
		flushSliceUnwind(work);
		const txIndex = ROOT_RENDER_TRANSACTIONS.indexOf(transaction);
		if (txIndex !== -1) ROOT_RENDER_TRANSACTIONS.splice(txIndex, 1);
		if (transaction.batches !== null)
			(SLICE_STARTS ??= new WeakMap()).set(effectiveOrigin, startedAt);
		parkPausedTransition({
			owner,
			transaction,
			work,
			origin: effectiveOrigin,
			subtreeRoot: revealBlock ?? subtreeRoot,
			failedFrom,
			singleOrigin,
			originDeferred,
			deferredSameRoot,
			warmEpisode: (effectiveOrigin as any).__warmEpisode ?? 0,
			startedAt,
			requeueReveal,
			bailedBlocks,
			contextMutated,
		});
		return true;
	}
	discardSliceTasks(SLICE_UNWIND, 0, transaction?.holders !== null);
	return false;
}

/**
 * Record what a slice that parks `transaction` rendered into it: the origins
 * this drain rendered before the yielding one (`QUEUE[0..queueIndex)`, with
 * renderDroppedTransaction's filter), then the paused origin as the slice saw
 * it. The drain clears QUEUE once it parks (deferUnreadQueueToTask), and a
 * parked transaction can outlive several drains, gaining origins in each, so
 * the map lives on the transaction. A block recorded again keeps its first
 * place, so the restart renders in the original order, and takes its latest
 * render's priority.
 *
 * Flags are the drain-time priority: 2 urgent, 1 deferred. A drained origin
 * that has rendered since holds it in currentRenderMode; one a boundary renders
 * for it (a visible @try) may not have rendered yet, and still holds it in
 * pendingMode, which only its own render clears. The slice is armed only for a
 * transition origin, so the paused one is a transition with its own deferred bit.
 */
function noteParkedOrigins(
	transaction: RootRenderTransaction,
	owner: RootRenderOwner,
	queueIndex: number,
	pausedOrigin: Block,
	pausedDeferred: boolean,
): void {
	const origins = (transaction.origins ??= new Map());
	for (let k = 0; k < queueIndex; k++) {
		const block = QUEUE[k];
		if (block.drainStamp !== DRAIN_ID || block.idState.renderOwner !== owner) continue;
		const drained = block.pendingMode !== null;
		const urgent = (drained ? block.pendingMode : block.currentRenderMode) === 'urgent';
		const deferred = drained ? block.pendingDeferred : block.currentRenderDeferred;
		origins.set(block, (urgent ? 2 : 0) | (deferred ? 1 : 0));
	}
	origins.set(pausedOrigin, pausedDeferred ? 1 : 0);
}

/**
 * Re-queue the origins a rolled-back parked transaction rendered: the rollback
 * keeps their hook updates queued (engine.ts rollbackRootRender) but discards
 * the renders that applied them. A pending block is already queued, so it is
 * skipped without a scan.
 */
function requeueParkedOrigins(
	transaction: RootRenderTransaction,
	owner: RootRenderOwner,
	intoActiveDrain: boolean,
): void {
	const origins = transaction.origins;
	if (origins === null) return;
	transaction.origins = null;
	for (const [block, flags] of origins) {
		if (block.disposed || block.pending || block.idState.renderOwner !== owner) continue;
		if ((flags & 2) !== 0) scheduleRender(block);
		else queuePausedBlock(block, (flags & 1) !== 0, intoActiveDrain, true);
	}
}

function rollbackPausedTx(
	owner: RootRenderOwner,
	tx: RootRenderTransaction,
	preserveValid?: boolean,
): void {
	const prevTx = owner.transaction;
	owner.transaction = tx;
	try {
		if (!tx.aborted) rollbackRootRender(tx, preserveValid);
	} finally {
		owner.transaction = prevTx === tx ? null : prevTx;
	}
}

function requeuePausedOrigin(paused: PausedTransition, intoActiveDrain: boolean): void {
	const origin = paused.origin;
	if (origin.disposed) return;
	if (ROOT_SUSPENSE && paused.requeueReveal !== null) {
		(DEFERRED_HIDDEN_REVEALS ??= new WeakMap()).set(
			paused.requeueReveal.state,
			paused.requeueReveal,
		);
	}
	queuePausedBlock(origin, paused.originDeferred, intoActiveDrain);
}

function abortPausedEntry(
	paused: PausedTransition,
	requeue: boolean,
	intoActiveDrain: boolean,
): boolean {
	const owner = paused.owner;
	const tx = paused.transaction;
	const returnedFalls = releasePausedArmedFalls(owner, intoActiveDrain);
	if (
		MEMO_BAIL &&
		requeue &&
		!intoActiveDrain &&
		SLICE_STARTS?.has(paused.origin) &&
		!paused.contextMutated &&
		canReusePausedWork(paused)
	)
		saveInterruptedRows(tx);
	restoreTransitionMemos(tx, requeue);
	rollbackPausedTx(owner, tx, true);
	discardSliceTasks(paused.work, 0, false);
	if (requeue && !owner.disposed) {
		// In render order; the paused origin's latest record carries its slice's priority.
		requeueParkedOrigins(tx, owner, intoActiveDrain);
		requeuePausedOrigin(paused, intoActiveDrain);
		// The rollback restored the root's previous props: render its latest request again.
		if (tx.rootRequest) retryRootRequest(owner, owner.generation);
	}
	return returnedFalls;
}

export function resumePausedTransitions(
	onError: (block: Block, err: unknown, updated: Block) => Block | null,
	onTeardown: (root: Block) => void,
): boolean {
	while (PAUSED_TRANSITIONS !== null && PAUSED_TRANSITIONS.size !== 0) {
		const paused = PAUSED_TRANSITIONS.values().next().value as PausedTransition;
		PAUSED_TRANSITIONS.delete(paused.owner);
		if (TRANSITION_ROOT_DRIVER) TRANSITION_ROOT_DRIVER.paused = PAUSED_TRANSITIONS.size !== 0;
		const owner = paused.owner;
		if (owner.disposed || paused.origin.disposed || paused.subtreeRoot.disposed) {
			// The origins that survive still carry the transition's work.
			restoreTransitionMemos(paused.transaction, !owner.disposed);
			rollbackPausedTx(owner, paused.transaction);
			discardSliceTasks(paused.work, 0, false);
			if (!owner.disposed) {
				requeueParkedOrigins(paused.transaction, owner, true);
				if (paused.transaction.rootRequest) retryRootRequest(owner, owner.generation);
			}
			releasePausedArmedFalls(owner, true);
			continue;
		}
		if (owner.transaction !== null && owner.transaction !== paused.transaction) {
			abortPausedEntry(paused, true, true);
			continue;
		}
		RESUMING_SLICE_OWNER = owner;
		owner.transaction = paused.transaction;
		const rootFrame = beginRootRender(owner);
		RESUMING_SLICE_OWNER = null;
		const prevWarmEpisode = CURRENT_WARM_EPISODE;
		setCurrentWarmEpisode(paused.warmEpisode);
		setTransitionOrigin(paused.origin);
		beginTransitionSlice(paused.origin, paused);
		let uncaughtRoot: Block | null = null;
		let yieldedPaused = false;
		try {
			while (paused.work.length !== 0 && !SLICE_YIELDED) {
				runSliceTask(paused.work);
				flushSliceUnwind(paused.work);
				if (paused.transaction.aborted || paused.transaction.holders?.length) break;
				if (paused.work.length !== 0 && checkSliceYield()) break;
			}
		} catch (err) {
			const suspense = isSuspenseException(err);
			discardSliceTasks(SLICE_UNWIND, 0, suspense);
			discardSliceTasks(paused.work, 0, suspense);
			// As in drainQueue, an error that leaves a whole @try is for those around it.
			const { failedFrom, origin, subtreeRoot } = paused;
			const updated = subtreeRoot.rare?.trySlot ? subtreeRoot.parentBlock! : origin;
			uncaughtRoot = onError(failedFrom, err, updated);
		} finally {
			const bailedBlocks = SLICE_BAILED_BLOCKS;
			const contextMutated = paused.contextMutated || EPOCH_CELL.value !== sliceStartCtxEpoch;
			SLICE_BAILED_BLOCKS = null;
			setSliceState(false, false);
			setTransitionOrigin(null);
			setCurrentWarmEpisode(prevWarmEpisode);
			const tx = paused.transaction;
			if (!tx.aborted && !tx.holders?.length && uncaughtRoot === null && paused.work.length !== 0) {
				paused.bailedBlocks = bailedBlocks;
				paused.contextMutated = contextMutated;
				flushSliceUnwind(paused.work);
				endRootRender(rootFrame);
				const moreSameRoot = deferUnreadQueueToTask(0, owner);
				if (moreSameRoot !== null) {
					if (paused.deferredSameRoot === null) paused.deferredSameRoot = moreSameRoot;
					else {
						for (let k = 0; k < moreSameRoot.length; k++) {
							if (paused.deferredSameRoot.indexOf(moreSameRoot[k]) === -1)
								paused.deferredSameRoot.push(moreSameRoot[k]);
						}
					}
				}
				parkPausedTransition(paused);
				yieldedPaused = true;
			} else {
				SLICE_STARTS?.delete(paused.origin);
				const suspended = tx.holders !== null;
				discardSliceTasks(SLICE_UNWIND, 0, suspended);
				discardSliceTasks(paused.work, 0, suspended);
				// Through the driver, as drainQueue drops, so the holders' retry can
				// release what they hold (ensureTransitionSuspense).
				if (suspended) TRANSITION_ROOT_DRIVER!.drop(tx, true);
				if (!tx.aborted && ROOT_RENDER_TRANSACTIONS.indexOf(tx) === -1)
					ROOT_RENDER_TRANSACTIONS.push(tx);
				if (tx.aborted && owner.transaction === tx) owner.transaction = null;
				endRootRender(rootFrame);
				if (uncaughtRoot !== null && !uncaughtRoot.disposed) onTeardown(uncaughtRoot);
			}
		}
		if (yieldedPaused) {
			const hadOtherCommits = ROOT_RENDER_TRANSACTIONS.length !== 0;
			if (hadOtherCommits) {
				commitRootRenders();
				if (PENDING_SIGNAL_PROMOTIONS !== null) promotePendingSignals();
			}
			TRANSITION_ROOT_DRIVER!.drainYielded = !hadOtherCommits;
			return true;
		}
	}
	if (PAUSED_ARMED_FALLS.length !== 0) {
		for (let k = 0; k < PAUSED_ARMED_FALLS.length; k++)
			ARMED_TRANSITION_FALLS.push(PAUSED_ARMED_FALLS[k]);
		PAUSED_ARMED_FALLS.length = 0;
	}
	return false;
}

export function preemptQueuedPausedTransitions(intoActiveDrain: boolean): void {
	if (PAUSED_TRANSITIONS === null || PAUSED_TRANSITIONS.size === 0) return;
	const allowDisjoint =
		!intoActiveDrain && !syncFlush && !hydrating && !HOLDING_ROOT_COMMITS && !VT_DRAIN;
	for (let i = 0; i < QUEUE.length; i++) {
		const block = QUEUE[i];
		const owner = block.idState.renderOwner;
		if (owner === undefined) continue;
		const paused = PAUSED_TRANSITIONS.get(owner);
		if (paused === undefined) continue;
		if (intoActiveDrain) {
			if (paused.deferredSameRoot !== null && paused.deferredSameRoot.indexOf(block) !== -1)
				continue;
		} else if (allowDisjoint && block.pendingMode !== 'transition') {
			const visibilityOwner = SCHEDULED_VISIBILITY_DRIVER
				? SCHEDULED_VISIBILITY_DRIVER.find(block, true, 'urgent')
				: null;
			if (canBypassPausedEntry(paused, block, visibilityOwner)) continue;
		}
		preemptPausedTransition(owner, true, intoActiveDrain);
	}
	for (let i = 0; i < ROOT_RENDER_TRANSACTIONS.length; i++)
		preemptPausedTransition(ROOT_RENDER_TRANSACTIONS[i].owner, true, intoActiveDrain);
}

function restoreAbortedFallHook(hook: TransitionHookSlot): void {
	if (!hook.tentative) return;
	// The paused render never committed, so the DOM still shows isPending=true.
	// Restore the slot flag directly without scheduling a spurious cue render.
	hook.tentative = false;
	hook.fell = null;
	hook.isPending = true;
}

export function preemptPausedTransition(
	owner: RootRenderOwner,
	requeue = true,
	intoActiveDrain = false,
): void {
	if (
		RESUMING_SLICE_OWNER === owner ||
		DISJOINT_URGENT_OWNER === owner ||
		PAUSED_TRANSITIONS === null
	)
		return;
	const paused = PAUSED_TRANSITIONS.get(owner);
	if (paused === undefined) return;
	PAUSED_TRANSITIONS.delete(owner);
	if (TRANSITION_ROOT_DRIVER) TRANSITION_ROOT_DRIVER.paused = PAUSED_TRANSITIONS.size !== 0;
	const returnedFalls = abortPausedEntry(paused, requeue, intoActiveDrain);
	if (
		!intoActiveDrain &&
		((requeue && !owner.disposed) || returnedFalls || TRANSITION_QUEUE.length !== 0)
	)
		scheduleTransitionTask();
}

export function preemptAllPausedTransitions(requeue = true, intoActiveDrain = false): void {
	if (PAUSED_TRANSITIONS === null || PAUSED_TRANSITIONS.size === 0) return;
	for (const owner of [...PAUSED_TRANSITIONS.keys()])
		preemptPausedTransition(owner, requeue, intoActiveDrain);
}

/**
 * Hold a render for the shared host task (see TRANSITION_QUEUE).
 * Work scheduled inside a render or flush belongs to the drain already on the
 * stack. A pending cue keeps the microtask flush, which renders it at urgent
 * priority (markTransitionCue).
 */
export function queueTransitionBlock(block: Block, cue?: boolean): boolean {
	// The block is not queued, so a render consumed the work of every batch
	// flushed so far (hasQueuedTransitionCells).
	if (FLUSHED_TRANSITION_BATCHES.length !== 0 && CURRENT_BLOCK !== block)
		(CONSUMED_TRANSITION_BLOCKS ??= new Map()).set(block, FLUSHED_TRANSITION_BATCHES.length);
	if (syncFlush || inFlush || CURRENT_BLOCK !== null || cue || TRANSITION_TASK_ACTIVE) return false;
	TRANSITION_QUEUE.push(block);
	scheduleTransitionTask();
	return true;
}

/**
 * Whether a queued block renders only its pending cue now, at urgent priority,
 * apart from any transition work. A pure cue (TRANSITION_CUES) has no transition
 * work of its own. A cue whose block also has transition work waiting in the
 * task queue (upgradeTransitionBlock) renders alone when that work is queued
 * hook updates, which the cue's urgent render leaves queued. A Suspense or
 * Activity boundary that owns the render, or a pending root request, keeps the
 * combined render at transition priority, as does work that is not hook state.
 * View Transition routing asks this too, since a split cue is urgent work.
 */
export function splitsTransitionCue(block: Block): boolean {
	if (syncFlush || TRANSITION_TASK_ACTIVE || block.pendingMode !== 'transition') return false;
	const waiting = TRANSITION_QUEUE.indexOf(block) !== -1;
	if (
		!waiting &&
		(TRANSITION_CUE_EPOCH !== QUEUE_REINDEX_EPOCH || TRANSITION_CUES.indexOf(block) === -1)
	)
		return false;
	// A pure cue that gained queued hook work from a transition scheduled in this
	// flush renders that work with it.
	if (hasQueuedTransitionCells(block) !== waiting) return false;
	return splitsOwner(block);
}

/** Whether neither a pending root request nor a boundary owns the block's render. */
function splitsOwner(block: Block): boolean {
	const owner = block.idState.renderOwner;
	return (
		(owner === undefined || owner.current !== block || owner.request === null) &&
		(!SCHEDULED_VISIBILITY_DRIVER ||
			SCHEDULED_VISIBILITY_DRIVER.find(block, true, 'urgent') === null)
	);
}

/**
 * Choose how the drain renders a queued block. A pending cue renders at urgent
 * priority, as React renders `isPending` and optimistic values in an urgent lane:
 * descendants with transition work waiting show their committed cells
 * (renderBlockInner) and keep that work for the task. A split cue also shows
 * its own block's committed cells (renderTransitionCue), and so does an urgent
 * update to a block with ready transition hook work. Otherwise the drain's own
 * render consumes any transition work the block also has waiting.
 */
export function splitTransitionCue(block: Block, position: number): typeof renderBlock | undefined {
	// Release an earlier drain's cues at the next drained block.
	if (TRANSITION_HOOK_DRIVER && TRANSITION_CUE_EPOCH !== QUEUE_REINDEX_EPOCH)
		TRANSITION_CUES.length = 0;
	// Renders queued as the drain's completions settled are falling edges.
	if (
		TRANSITION_FALL_RENDER &&
		TRANSITION_FALL_DRAIN === DRAIN_ID &&
		position >= TRANSITION_FALL_FROM
	)
		return TRANSITION_FALL_RENDER;
	if (block.pendingMode !== 'transition') {
		// An urgent update to a block with ready transition hook work it has not
		// rendered yet renders over its committed cells first (#3221).
		if (
			FLUSHED_TRANSITION_BATCHES.length !== 0 &&
			hasQueuedTransitionCells(block) &&
			splitsOwner(block)
		)
			return renderTransitionCue;
		// Otherwise this render takes over any work the block has waiting.
		if (TRANSITION_QUEUE.length === 0) return;
	} else if (TRANSITION_HOOK_DRIVER && TRANSITION_HOOK_DRIVER.splitsCue(block)) {
		block.pendingMode = 'urgent';
		if (TRANSITION_QUEUE.indexOf(block) === -1) return;
		// An urgent ancestor may already have rendered this cue in the drain.
		return RENDERED_CUE_DRAIN === DRAIN_ID && RENDERED_CUES.indexOf(block) !== -1
			? keepTransitionPending
			: renderTransitionCue;
	}
	const index = TRANSITION_QUEUE.indexOf(block);
	if (index !== -1) {
		TRANSITION_QUEUE.splice(index, 1);
		if (TRANSITION_QUEUE.length === 0) adoptTransitionQueue();
	}
}

/**
 * Record a pending cue its hook schedules outside a render, flush, or the
 * transition task (TRANSITION_CUES), so the microtask flush renders it at urgent
 * priority (splitTransitionCue). Hooks call this, not scheduleRender, so native
 * readers that share the task queue never reach it.
 */
export function markTransitionCue(block: Block): void {
	if (syncFlush || inFlush || CURRENT_BLOCK !== null || TRANSITION_TASK_ACTIVE) return;
	if (TRANSITION_CUE_EPOCH !== QUEUE_REINDEX_EPOCH) {
		TRANSITION_CUE_EPOCH = QUEUE_REINDEX_EPOCH;
		TRANSITION_CUES.length = 0;
	}
	TRANSITION_CUES.push(block);
}

/** A split cue that already rendered keeps its block waiting for the transition task. */
function keepTransitionPending(block: Block): void {
	block.pending = true;
	block.pendingMode = 'transition';
}

/** Whether a ready batch flushed since this block's last render queued hook work for it. */
function hasQueuedTransitionCells(block: Block): boolean {
	const batches = FLUSHED_TRANSITION_BATCHES;
	for (let i = CONSUMED_TRANSITION_BLOCKS?.get(block) ?? 0; i < batches.length; i++) {
		if (
			batches[i].blocks.indexOf(block) !== -1 &&
			transitionBatchReady(batches[i], block.idState.renderOwner)
		)
			return true;
	}
	return false;
}

/**
 * Render a split pending cue or urgent update (splitTransitionCue) at urgent
 * priority, which folds only the block's urgent updates, as an urgent ancestor
 * renders a child whose transition is queued, then leave the block pending at
 * transition priority. React likewise renders the urgent lane first: a
 * transition that then suspends does so inside revealed content and holds it.
 * Its work renders in the task it waits for, or later in this drain when a
 * flushSync, act() or discrete drain adopted it (but see returnTransitionWork).
 */
function renderTransitionCue(block: Block): void {
	const pendingDeferred = block.pendingDeferred;
	const queueEpoch = QUEUE_REINDEX_EPOCH;
	block.pendingDeferred = false;
	CUE_RENDERS.push(block);
	try {
		renderBlock(block);
	} finally {
		CUE_RENDERS.pop();
		keepTransitionWork(block, pendingDeferred, queueEpoch);
		// Also when the render suspended or threw: scheduleRender takes a pending
		// Block for queued, so one without a queue entry would never render again.
		if (block.pending && TRANSITION_QUEUE.indexOf(block) === -1) QUEUE.push(block);
	}
}

/**
 * Give transition work that a flushSync adopted back to its task, with the
 * completions its drain armed for it or for transitions that changed nothing.
 * Until then another update can replace what the work shows.
 */
export function returnTransitionWork(block: Block): void {
	block.pending = true;
	TRANSITION_QUEUE.push(block);
	scheduleTransitionTask();
	for (let i = 0; i < ARMED_TRANSITION_FALLS.length;) {
		const batch = ARMED_TRANSITION_FALLS[i] as TransitionActionBatch;
		const { blocks } = rootTransitionBatch(batch);
		if (blocks.length === 0 || blocks.includes(block)) {
			if (TRANSITION_HOOK_DRIVER && batch.falling) TRANSITION_HOOK_DRIVER.cancelFall(batch);
			TRANSITION_FALLS.push(...ARMED_TRANSITION_FALLS.splice(i, 2));
		} else i += 2;
	}
}

/**
 * After the drain's ancestor-first sort (sortRenderWave), a wave that holds both
 * priorities (a drain that adopted waiting transitions) renders each urgent block before its outermost queued ancestor at transition
 * priority, over its committed props, as React renders the urgent lane before
 * the transition lane. The ancestor's transition render then renders it again
 * and can hold (#3221). Blocks moved earlier keep their order.
 */
export function placeUrgentBeforeTransitions(wave: Block[]): void {
	let transition = false;
	for (let i = 0; i < wave.length && !transition; i++)
		transition = wave[i].pendingMode === 'transition';
	if (!transition) return;
	for (let i = 0; i < wave.length; i++) {
		const block = wave[i];
		if (block.pendingMode === 'transition') continue;
		// The walk runs outward, so the last ancestor found is the outermost.
		let target = -1;
		for (let a = block.parentBlock; a !== null; a = a.parentBlock) {
			if (a.pending && a.pendingMode === 'transition') {
				const index = wave.indexOf(a);
				if (index !== -1 && index < i) target = index;
			}
		}
		if (target === -1) continue;
		wave.splice(i, 1);
		wave.splice(target, 0, block);
	}
}

/**
 * Queue a transition's completion for the drain that renders its work: for a
 * synchronous callback, the pending count, form status and form resets it holds,
 * then isPending's falling edge. React carries `setPending(false)` in the
 * transition lane with the transition's own updates, so both commit in one
 * render, and a transition that suspends into a hold stays pending.
 */
export function queueTransitionFall(
	batch: TransitionActionBatch,
	submit: SubmitDispatchRec | null | undefined,
): void {
	// A retry or async completion (undefined submit) isn't a fresh write.
	if (STORE_USED && submit !== undefined && batch.storeWrite === 'implicit') noteStoreWrite(batch);
	// Work scheduled inside a flush or the task joins the drain on the stack
	// (queueTransitionBlock), which settles the completion with it, unless that
	// drain also renders the cue announcing it.
	if (
		QUEUE.length !== 0 &&
		(syncFlush || inFlush || CURRENT_BLOCK !== null || TRANSITION_TASK_ACTIVE) &&
		batch.cueEpoch !== QUEUE_REINDEX_EPOCH
	)
		armTransitionFall(batch, submit);
	else {
		TRANSITION_FALLS.push(batch, submit);
		scheduleTransitionTask();
	}
}

/** Arm the waiting completions for the drain adopting their work (adoptTransitionQueue). */
export function armTransitionFalls(): void {
	const falls = TRANSITION_FALLS;
	let waiting = 0;
	for (let i = 0; i < falls.length; i += 2) {
		const batch = falls[i] as TransitionActionBatch;
		// A flushSync or act() drain can render a cue with the transition it
		// announces. The cue commits first, and its falling edge takes a later
		// task. That drain advances the epoch, so the edge waits only once.
		if (
			batch.cueEpoch === QUEUE_REINDEX_EPOCH &&
			(QUEUE.length !== 0 || (STORE_USED && batch.storeWrite === 'explicit'))
		) {
			falls[waiting++] = batch;
			falls[waiting++] = falls[i + 1];
		} else armTransitionFall(batch, falls[i + 1] as SubmitDispatchRec | null | undefined);
	}
	falls.length = waiting;
	if (waiting !== 0) scheduleTransitionTask();
	// Nothing renders in this drain, so nothing can hold these batches.
	if (QUEUE.length === 0 && ARMED_TRANSITION_FALLS.length !== 0 && !hasPausedTransitions()) {
		if (STORE_USED) deferOverlappingStores();
		settleTransitionFalls();
	}
}

/**
 * When this batch is the last a hook counts, the render its block has queued in
 * the drain shows the falling edge. That render carries the transition's own
 * updates, as React's transition lane renders `setPending(false)` with them. A
 * hold on the batch raises it again (cancelTransitionFall). A hook whose block
 * has no render queued publishes its edge when the drain settles, after every
 * hold the drain's renders decide.
 */
export function fallTransitionHook(hook: TransitionHookSlot, batch: TransitionActionBatch): void {
	if (hook.pendingBatches !== 1 || !hook.isPending || !hook.block.pending) return;
	hook.isPending = false;
	hook.tentative = true;
	hook.fell = batch;
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		__profileSchedule(hook.block, 'transition-pending', hook.profileSlot);
}

/** A render in the drain suspended into a hold of this falling batch. */
export function cancelTransitionFall(batch: TransitionActionBatch): void {
	batch.falling = false;
	raiseTransitionHook(batch.hook!);
	batch.hooks?.forEach(raiseTransitionHook);
}

function raiseTransitionHook(hook: TransitionHookSlot): void {
	if (!hook.tentative) return;
	// A queued render reads the raised value. A render that already showed the
	// falling edge renders the cue again.
	if (hook.block.pending) {
		hook.tentative = false;
		hook.fell = null;
		hook.isPending = true;
	} else hook.publish(true);
}

// ---------------------------------------------------------------------------
// startTransition / useTransition — React 18 priority transitions.
//
// `startTransition(fn)` runs `fn` synchronously; any setters called inside
// it schedule transition-priority renders. When a transition-priority render
// of an already-committed try block suspends, we keep the prior DOM mounted
// instead of swapping to the pending fallback. `useTransition` returns
// `[isPending, start]` so a component can show "loading" cues without
// tearing down the current view.
// ---------------------------------------------------------------------------

function startTransitionImpl(fn: () => void | Promise<unknown>): void {
	runTransition(fn);
}

export const startTransition: (fn: () => void | Promise<unknown>) => void =
	/* @__PURE__ */ signalPendingEntry(startTransitionImpl);

export const startStoreTransition = /* @__PURE__ */ signalPendingEntry((update: () => void) =>
	runTransition(update, undefined, true),
);

export interface TransitionHookSlot extends QueuedCell {
	/** The error that the component throws (queueTransitionError). */
	value: { value: unknown } | undefined;
	/** An error that hasn't shown yet. */
	error: { value: unknown } | undefined;
	/** How often it has started. Only the newest Action's error shows. */
	starts: number;
	/** Its callback is running. */
	calls: boolean;
	/** How many of its Actions haven't settled. */
	actions: number;
	/** An error that still waits when the component goes is logged. */
	logs: boolean;
	isPending: boolean;
	scope: Scope;
	block: Block;
	/**
	 * Action batches this hook started or was re-held into that have not
	 * finished. The batches themselves list their hooks; the hook only needs
	 * the count to publish its falling edge, so no per-hook collection exists.
	 */
	pendingBatches: number;
	/** isPending shows a falling edge its drain has yet to settle (fallTransitionHook). */
	tentative: boolean;
	/** The finished transition whose falling edge no render has shown yet (useTransition). */
	fell: TransitionActionBatch | null;
	/** Its last transition that updated its root (joinTransition). */
	joined: TransitionActionBatch | null;
	/** Profile-build-only hook source; the assignment is erased in normal bundles. */
	profileSlot?: HookSlot;
	start: (fn: () => void | Promise<unknown>) => void;
	publish: (pending: boolean, batch?: TransitionActionBatch) => void;
}

export function reportTransitionError(error: unknown, hook?: TransitionHookSlot): void {
	if (TRANSITION_HOOK_DRIVER && hook !== undefined && !hook.block.disposed) {
		// Hook-started Actions belong to their rendering owner. Re-enter its
		// ordinary error path so boundary/root recovery and reporting happen at
		// the same publication point as other render failures. A transition of
		// its own, so other Actions that still run don't hold it back.
		const batch = createTransitionActionBatch();
		TRANSITION_HOOK_DRIVER.queueError(batch, hook, { value: error });
		TRANSITION_HOOK_DRIVER.add(batch, hook);
		TRANSITION_HOOK_DRIVER.publish(batch);
		batch.closed = true;
		flushTransitionActionBatchIfReady(batch);
		queueTransitionFall(batch, undefined);
	} else reportListenerError(error);
}

/**
 * The component throws the error when it renders. If a new start replaces the
 * error before that, or the component goes, it goes to the console.
 */
export function queueTransitionError(
	batch: TransitionActionBatch,
	hook: TransitionHookSlot,
	error: { value: unknown } | undefined,
): void {
	if (hook.error !== undefined) console.error(hook.error.value);
	hook.error = error;
	queueHookUpdate(hook, hook.block, batch, error, 'transition-pending', hook.profileSlot!);
	if (hook.logs) return;
	hook.logs = true;
	registerHookCleanup(hook.scope, () => {
		if (hook.error !== undefined) console.error(hook.error.value);
		hook.error = undefined;
	});
}

// ---------------------------------------------------------------------------
// useDeferredValue — React 18. Returns the latest value normally; when value
// changes, returns the PREVIOUS value (synchronously) and schedules a
// transition-priority re-render where it'll return the new value. Because
// the re-render runs at transition priority, a suspending consumer (via use())
// keeps the prior DOM mounted instead of flashing a fallback.
// ---------------------------------------------------------------------------

export interface DeferredSlot<T> {
	value: T; // committed value (what we return)
	next: T; // latest pending value
	scheduled: boolean;
	block: Block;
	/** The transition of the last swap, and the value it renders (hasHeldDeferredSwap). */
	swap: TransitionActionBatch | null;
	swapValue: T | undefined;
	/** Profile-build-only hook source; the assignment is erased in normal bundles. */
	profileSlot?: HookSlot;
	/**
	 * Whether this slot's LAST render ran inside a hidden <Activity>/suspended
	 * subtree. Revealing a hidden tree is a fresh mount for this hook (React:
	 * the prerendered tree has no on-screen "previous" value to defer to), so
	 * the first visible render after hidden re-runs mount semantics.
	 */
	wasHidden: boolean;
}

export function postDeferredSwaps(): void {
	postHostTask(runDeferredSwaps);
}

/** A held swap of the current value renders again when it retries; do not spawn another. */
function hasHeldDeferredSwap(slot: DeferredSlot<unknown>): boolean {
	return (
		slot.swap !== null &&
		rootTransitionBatch(slot.swap).suspended !== 0 &&
		Object.is(slot.swapValue, slot.next)
	);
}

export function useDeferredValue<T>(value: T, ...rest: any[]): T;
export function useDeferredValue<T>(
	value: T,
	initialValueOrSlot: T | HookSlot | undefined = undefined,
	lastSlot?: HookSlot,
): T {
	// React-19 shape: `useDeferredValue(value, initialValue?)`. The compiler
	// appends the hook slot last. Argument count distinguishes an authored
	// initialValue (even undefined or a symbol) from the compiler slot.
	const count = arguments.length;
	let slot = (count > 3 ? arguments[count - 1] : count === 3 ? lastSlot : initialValueOrSlot) as
		HookSlot | undefined;
	slot = resolveSlot(slot);
	if (slot === undefined) missingSlot('useDeferredValue');
	const hasInitial = count >= 3;
	const initialValue = hasInitial ? (initialValueOrSlot as T) : undefined;
	const scope = CURRENT_SCOPE!;
	const block = CURRENT_BLOCK!;
	const hidden = inInactiveSubtree(block);
	let s = scope.hooks?.get(slot) as DeferredSlot<T> | undefined;
	if (s === undefined) {
		ensureTransitionDrivers();
		if (hasInitial && !block.currentRenderDeferred) {
			// First render returns the user's initialValue; if it differs from
			// `value`, schedule a deferred re-render to swap to `value`. Mirrors
			// React's "useDeferredValue with initialValue" contract: a UI that
			// wants to show stable initial content while the expensive `value`
			// computation settles in the background.
			s = {
				value: initialValue as T,
				next: value,
				scheduled: false,
				block,
				swap: null,
				swapValue: undefined,
				wasHidden: hidden,
			};
			if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
				s.profileSlot = slot;
			ensureHooks(scope).set(slot, s);
			if (!Object.is(initialValue as T, value)) spawnDeferredSwap(s);
			return initialValue as T;
		}
		// No initialValue — or mounting INSIDE an already-spawned deferred pass,
		// where the OUTER preview already covered the loading state, so the final
		// value is adopted directly (React's anti-waterfall: only the first
		// useDeferredValue level defers — ReactDeferredValue-test.js:564).
		s = {
			value: value,
			next: value,
			scheduled: false,
			block,
			swap: null,
			swapValue: undefined,
			wasHidden: hidden,
		};
		if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
			s.profileSlot = slot;
		ensureHooks(scope).set(slot, s);
		return value;
	}
	if (inTransitionRender()) journalObjectOnce(s);
	s.next = value;
	const wasHidden = s.wasHidden;
	s.wasHidden = hidden;
	if (Object.is(s.value, value)) return s.value;
	// Hidden-prerender update, or the first render after a hidden→visible
	// reveal: React treats the (re)appearing tree as a fresh mount for this
	// hook — there is no on-screen "previous" value to defer to
	// (ReactDeferredValue-test.js:746/:848/:894). Re-run mount semantics:
	// show the NEW preview and spawn the swap, or adopt the value directly
	// when there is no initialValue (or this is already a deferred pass).
	const mounts = hidden || wasHidden;
	if (
		mounts &&
		hasInitial &&
		!block.currentRenderDeferred &&
		!Object.is(initialValue as T, value)
	) {
		s.value = initialValue as T;
		// Not from a dropped render: while the root waits, each attempt would ask again.
		atCommit(spawnDeferredSwap, s);
		return initialValue as T;
	}
	// If the CURRENT render is already at transition priority, don't defer —
	// commit the new value immediately. Matches React's `useDeferredValue does
	// not defer during a transition` semantics — both Original and Deferred
	// values update in the same paint.
	if (block.currentRenderMode === 'transition') {
		// The swap's own render: a hold of it holds the swap's transition. So does
		// the held swap's retry once an urgent update has scheduled a newer value's
		// swap: the retry renders that value first, and committing it around the
		// held boundary would leave the boundary on stale content with no batch
		// to retry. Another transition's render doesn't touch a swap that waits.
		if (
			s.swap !== null &&
			ROOT_RENDER_TRANSACTION !== null &&
			transitionBatchReady(s.swap, ROOT_RENDER_TRANSACTION.owner) &&
			(Object.is(s.swapValue, value) || (s.scheduled && isHeldTransition(s.swap)))
		)
			noteTransitionBatch(ROOT_RENDER_TRANSACTION, rootTransitionBatch(s.swap));
		// Nothing renders this value again if the render is dropped: a memo above must
		// not skip the block then.
		else TRANSITION_JOURNAL?.push(JOURNAL_RENDER, block, true, null);
	} else if (!mounts) {
		if (!s.scheduled && !hasHeldDeferredSwap(s)) spawnDeferredSwap(s);
		return s.value;
	}
	s.value = value;
	return value;
}
