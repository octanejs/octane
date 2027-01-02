// Scheduler, root transactions and the commit pipeline
//
// The update queue and flush, root render transactions and their journal, the
// commit and effect pipeline, transition scheduling, the ViewTransition commit
// and root creation. These functions assign each other's module-scope bindings,
// which only the declaring module may do, so they share this module. It
// evaluates after the drivers it reads.

import {
	drainRefDetaches,
	storeSyncQueue,
	placeCommitRefs,
	LAYOUT_CASCADE_LIMIT,
	refDetachQueue,
	type RefStateUpdate,
	blockSubtreeDisposed,
	discardSubtreeRefAttachesFrom,
	markRefUnattached,
	attachRef,
	commitRef,
	type FragmentInstance,
} from './refs.js';
import { DISCRETE_EVENTS } from '../event-names.js';
import { CHILDREN_BLOCK_TAG } from '../runtime-tags.js';
import { hydrationStarted, hydrating } from '../hydration-flag.js';
import { renderSlice } from '../render-slice.js';
import { type BindingHandoff, releaseBindingHandoff } from '../dom-binding-handoff.js';
import { bumpContextEpoch } from '../context-epoch.js';
import { HOST_CLOCK, postHostTask, setHostTimeout } from '../host-task.js';
// Only setLayoutSnapshotTiming names the queue's functions, so bundles that
// never call it drop them; bundle-size/run-minimal.mjs checks that.
import {
	flushLayoutSync,
	queuePhase,
	readLayout,
	writeLayout,
	type RenderingPhase,
} from '../layout-phases.js';
import { hasPendingHostBudget } from '../host-budget.js';
import type { LayoutSnapshotTiming } from '../layout-snapshot-types.js';
import {
	__profileEffect,
	__profileRootRolledBack,
	__profileJournalRolledBack,
	__profileRootEnter,
	__profileRootCommitted,
	__profileRootExit,
	__profileDrain,
	__profileFlushPriority,
	__profileDrainEnd,
	__profileCount,
	ProfileCounter,
	__profileFlush,
	__profileSchedule,
	__profileTrackComponent,
} from '../profiling.js';
import {
	__devtoolsSetTransitionCount,
	__devtoolsNotifyFlush,
	__devtoolsSetNameResolver,
	__devtoolsSetChildWalker,
	__devtoolsRegisterRoot,
	__devtoolsUnregisterRoot,
} from '../devtools-hook.js';
import { formatClientError } from '../error-codes.client.generated.js';
import { rebaseNativeRead } from '../signals/native-read-client.js';
import type { NativeReadWitness } from '../signals/native-read-collector.js';
import {
	heldSlot,
	type PendingHold,
	type PendingSlotLike,
	pendingSignals,
} from '../signals/transition-state.js';
import {
	nativeProducerPublication,
	nativeSignalHydration as NATIVE_SIGNAL_HYDRATION,
	registerNativeReadRebase,
	beginNativeBatch,
	endNativeBatch,
	nativeBatchHooks,
	runNativeBatch,
} from '../signals/read-protocol.js';
import {
	NATIVE_PRODUCER_PUBLICATION_USED,
	SIGNAL_SCOPE_DERIVED_USED,
	STORE_HYDRATION_USED as STORE_USED,
	signalPendingEntry,
} from '../signals/signal-flags.js';
import type { NativeSignalManifest } from '../signals/native-read-seeds.js';
import {
	type NativeAdoptionState,
	createNativeAdoptionState,
	parseNativeSignalManifest,
} from '../signals/native-adoption.js';
import { retireSignalOwnerIdentity } from '../signals/owner-context.js';
import { signalDocumentEnabled } from '../signals/document-owner.js';
import type { SignalOwner, SignalRendererOwnerIdentity } from '../signals/types.js';
import { inspectDevtoolsChildScopes, inspectDevtoolsName } from './profile-probes.js';
import type {
	ComponentBody,
	EffectFn,
	Cleanup,
	HookSlot,
	Scope,
	OutputHandler,
	RootIdState,
	Block,
	EffectSlot,
	PendingEffect,
	TransitionActionBatch,
	RootRenderOwner,
	RootRenderTransaction,
	SlotNext,
	ViewTransitionProps,
	StoreInst,
	RefAttach,
	SuspenseRefEntry,
	OffscreenCapture,
	HydrateSlot,
	TrySlot,
	TryHandler,
	ActivitySlot,
	RootContainer,
} from './types.js';
import {
	REF_ATTACH_DRIVER,
	FRAGMENT_REF_TRAMPOLINE,
	CAPTURE_DRIVER,
	installCapture,
	drainRefAttaches,
	TRANSITION_TASK_DRIVER,
	TRANSITION_TASK_FACTORY,
	setTransitionTaskDriver,
	TRANSITION_ROOT_DRIVER,
	TRANSITION_SUSPENSE_DRIVER,
	SCHEDULED_VISIBILITY_DRIVER,
	HOSTED_REF_DRIVER,
	RENDERER_REGION_OWNER_COUNT,
	activityRefState,
	drainEffectEventUpdates,
	drainMutationEffects,
	runLayoutEffects,
	drainDeferredPassiveUnmounts,
	schedulePassiveFlush,
	NATIVE_READ_DRIVER,
	NATIVE_READ_PUBLICATIONS,
	resolveSlot,
	CONTROLLED_RESTORE_DRIVER,
	drainControlledSyncs,
	SUBMIT_DISPATCH_DRIVER,
	FORM_RESET_DRIVER,
	VT_SCOPE_DRIVER,
	VT_CALLBACK_DRIVER,
	TRANSITION_HOOK_DRIVER,
	installTransitionHookDriver,
	SIGNAL_COMMIT_RETRY,
	HYDRATION_DRIVER,
	HYDRATION_SUSPENSE,
	PRESENTATION_HYDRATION_DRIVER,
	registerRootOptions,
	reportCaughtError,
	reportUncaughtError,
	publishInlineCaughtErrorReports,
	ensureTransitionDrivers,
	installActivityVisibilityDriver,
	MANUAL_HOOK_DRIVER,
	noop,
	TRANSITION_JOURNAL,
	TRANSITION_JOURNAL_DEPTH,
	ROOT_RENDER_ROLLBACK,
	markRootRenderRollback,
	BAGS_STAGED,
	CLIENT_CACHE_DRIVER,
	UNATTACHED_REFS,
} from './drivers.js';
import {
	ELEMENT_DESCRIPTORS,
	GENERIC_ROOTS_USED,
	ACTIVITY_SLOTS_USED,
	CONTROLLED_SYNCS_USED,
	markWarmEver,
	ROOT_SIGNAL_OPTIONS,
	COMMIT_WORK,
	MUTATION_EFFECTS,
	PASSIVE_EFFECTS,
	EFFECT_EVENT_UPDATES_USED,
	EFFECT_EVENT_ACTIONS_USED,
	CATCH_ARM_ENABLED,
	HOOK_CELLS_USED,
	COMMIT_ERROR_REPORTED,
	STORE_SYNC_ENABLED,
	markStoreSyncEnabled,
	CONTEXT_USED,
} from '../capability-flags.js';
import {
	clearSignalRetryOwners,
	runWithBlockSignalOwner,
	acceptNativeCapture,
	captureRenderPhaseUpdate,
	renderBlock,
} from './signal-owners.js';
import {
	PASSIVE,
	INSERTION,
	LAYOUT,
	effectQueues,
	passiveScheduled,
	inNestedUpdateCallback,
	discardSubtreeRefAttaches,
	type DeferredLayoutDriver,
	type DeferredLayoutCapture,
	captureDeferredPassives,
	restoreDeferredPassives,
	releaseDeferredPassives,
	drainPassiveEffects,
	hasPendingWork,
	hasScheduledWork,
	blockIsAncestorOf,
	compareEffectPostOrder,
	compareRefPostOrder,
	postOrderHostRefs,
	fireEffectCleanup,
	nativeEffectPublicationCurrent,
	drainEffectEventCommitActions,
	pendingPassiveUnmounts,
	checkStoreChanged,
	drainQueuedStoreSyncs,
} from './effects.js';
import {
	type VTHandle,
	vtStartNative,
	type VTOwner,
	type VTDocument,
	type VtRec,
	type VtGroup,
	type ViewTransitionDriver,
	VT_REGISTRY,
	VT_DIRTY,
	VT_CAPTURE,
	vtProps,
	vtGetName,
	vtScopeForBlock,
	vtCaptureElements,
	vtMarkDirtyFromCurrentBlock,
	vtRevertNames,
	vtCreateRecord,
	vtObserveChanges,
	vtWaitForResources,
	vtReportError,
	vtPruneStaticDimensions,
	vtOwnerDocument,
	vtBeginCapture,
	vtRegisterHandle,
	vtCompleteCapture,
	vtFinishHandle,
	vtQueuedOwners,
	vtActiveHandles,
	vtWaitForHandles,
	vtInterruptPreparing,
	vtInterrupt,
	queueAllTransition,
	queuedTransitionCue,
	vtHasActiveHandles,
	vtNativeAvailable,
	vtWouldWrap,
	vtDrainPassivesBeforeCapture,
	vtPrepareGroup,
	vtFinalizeGroup,
	vtPreview,
	vtLeaving,
	vtPendingCaptureElements,
	vtContains,
} from './view-transition.js';
import {
	ensureHooks,
	registerHookCleanup,
	missingSlot,
	slotStack,
	type StateSlot,
	type StateSetter,
	commitHookCells,
	foldHookQueue,
	queueHookUpdate,
	markRootUpdated,
	inInactiveSubtree,
	useEffect,
	type MemoHookEntry,
	publishMemoEntry,
	usesSubslots,
	enqueueStoreSync,
	subscribeToStore,
} from './hooks.js';
import { type WarmEntry, warmCacheForOwner, blockIsAncestor } from './use.js';
import {
	createTransitionActionBatch,
	inCommitCallback,
	canInheritAsyncAction,
	transitionActionBatchForUpdate,
	transitionBatchReady,
	noteTransitionBlock,
	undoWithPausedTransition,
	FLUSHED_TRANSITION_BATCHES,
	CONSUMED_TRANSITION_BLOCKS,
	clearFlushedTransitions,
	scheduleTransitionBatch,
	flushTransitionActionBatchIfReady,
	finishTransitionHookBatch,
	type TransitionHold,
	raiseHeldTransitionBatch,
	releaseTransitionHookHolder,
	HELD_TRANSITIONS,
	type WarmHarvestEntry,
	rootTransitionBatch,
	rootRequestBatch,
	type queueTransitionBlock,
	queueTransitionFall,
	startTransition,
	type TransitionHookSlot,
	reportTransitionError,
	type DeferredSlot,
	postDeferredSwaps,
	truncateSliceUnwind,
} from './transitions.js';
import { CURSOR } from './hydration.js';
import { type PortalSlot, installPortalEvents } from './portals.js';
import {
	blockRare,
	createBlock,
	invalidateRender,
	RENDER_CHECK_READS,
	RENDER_INVALID,
	RENDER_VALID,
	type LiteBlockImpl,
	unmountBlock,
	resetScopeChildren,
} from './block.js';
import {
	type findScheduledVisibilityOwner,
	type hideCatchArm,
	type unmountHiddenArm,
	type holdHiddenRef,
	handleStepError,
	findHiddenActivity,
	findCatchPlace,
	findTryHandler,
	handleRenderError,
	markContentSpent,
} from './suspense.js';
import {
	RETAINED_SIGNAL_OWNERS,
	CURRENT_SCOPE,
	CURRENT_BLOCK,
	CURRENT_WARM_EPISODE,
	ROOT_RENDER_TRANSACTION,
	ROOT_DISCARD_STAMP,
	beginRootRender,
	endRootRender,
	landRenderSliceWrites,
	preserveRootCreatedDom,
	effectEventQueue,
	effectEventCommitActions,
	WIP_CAPTURE,
	type renderVisibleTry,
	type attemptHiddenReveal,
	renderHiddenActivity,
} from './render.js';
import {
	type Root,
	type RootOptions,
	type InlineCaughtErrorReport,
	ROOT_RENDERABLE_BODY,
	frontierRootMount,
	clearRootContainer,
	releaseRootContainer,
	warnRootRenderSecondArgument,
} from './roots.js';
import { PRESENTATION_HYDRATION, PRESENTATION_PREPARATIONS } from './hydration-presentation.js';
import { isElementDescriptor } from './elements.js';
import {
	componentSourceLoc,
	warnRootUnmountArgument,
	warnRootLifecycleUnmount,
	validateRootHtmlNesting,
	beginTiming,
	endEffectTiming,
	TIMED_EFFECT,
	TIMED_CLEANUP,
} from './diagnostics.js';
import { discardOffscreenCapture, HMR, type HmrMeta } from './component-slots.js';
import {
	rehideActivityAfterDescendantRender,
	forEachSubtreeChild,
	collectVisibleSubtreeRefs,
} from './activity.js';
import {
	withRefDetachSuppression,
	JOURNAL_PROP,
	JOURNAL_CREATED,
	JOURNAL_UNDO,
	JOURNAL_EVENT_OWNER,
	BAG_SIZE,
	BAG_POOL,
	commitQueuedBag,
	queueFrontier,
	noteFrontierMember,
	queueRootDeletion,
	dropRootOps,
	journalObjectOnce,
	rollbackTransitionJournal,
	type FocusSelectionSnapshot,
	captureFocusSelection,
	type FocusSelectionBatch,
	captureQueuedFocusSelection,
	restoreQueuedFocusSelection,
	restoreFocusedMovements,
} from './commit.js';
import { getFirstChild } from './templates.js';
import { type SubmitDispatchRec } from './actions.js';
import {
	retireHostRange,
	_portalEventRanges,
	_eventRoots,
	reportListenerError,
	unregisterDelegationTarget,
	_dispatchDepth,
	DISCRETE_DISPATCH_COUNT,
	CAPTURE_SLOTS,
	type PortalEventBoundary,
	ACTIVE_SUBMIT_DISPATCH,
} from './events.js';
import { hasControlledSyncs } from './forms.js';
import { ROOT_ROLLBACK, ROOT_SUSPENSE, installRootSuspense } from '../rollback-flag.js';
import { FOCUS_ENABLED, installFocusPreservation } from '../focus-flag.js';

// The consumer's bundler substitutes the whole Node environment expression below,
// so the source guard must stay written out literally. Declared module-locally — never
// `declare global`, which would ship in the tarball — so this file type-checks in
// a browser app that has no `@types/node`.
declare const process: { env: { NODE_ENV?: string } };

declare const __OCTANE_PROFILE_ENABLED__: boolean;

export let VIEW_TRANSITION_DRIVER: ViewTransitionDriver | null = null;
/** Renderer listeners own update priority, not delegated DOM propagation. */
export let RENDERER_DISCRETE_EVENT_DEPTH = 0;
export let DEFERRED_LAYOUT_DRIVER: DeferredLayoutDriver | null = null;

type LayoutSnapshots = Map<HookSlot, PendingEffect>;
type LayoutSnapshotUpdate = { effect: PendingEffect; publish: Cleanup };

// The hook registers the driver so clients without snapshots can omit the read path.
export let LAYOUT_SNAPSHOT_DRIVER: {
	effects: WeakMap<EffectFn, Block>;
	pending: LayoutSnapshots | null;
	stage: typeof enqueueLayoutSnapshot;
	measure: typeof drainLayoutSnapshots;
} | null = null;

/** The layout queue, as `setLayoutSnapshotTiming('frame')` hands it to the engine. */
interface LayoutFrameQueue {
	read: (task: () => void) => void;
	write: (task: () => void) => void;
	flush: () => void;
}

// Set while snapshots measure in the layout queue's READ pass instead of at
// the end of each commit (#2309). Only `setLayoutSnapshotTiming` installs it,
// so apps that never call it do not ship the queue.
export let FRAME_SNAPSHOT_DRIVER: (LayoutFrameQueue & { pending: LayoutSnapshots | null }) | null =
	null;

export type { LayoutSnapshotTiming };

/**
 * Choose when every `useLayoutSnapshot` in the document measures.
 *
 * - `'commit'` (the default) measures at the end of each commit, so a changed
 *   snapshot has rendered when `flushSync` returns.
 * - `'frame'` measures in the next frame's `readLayout` pass, together with
 *   any other queued reads. Changed snapshots commit in the following
 *   `writeLayout` pass, and the measurements that commit queues run in a later
 *   pass of the same frame. Use it on hosts whose layout is asynchronous, or
 *   to keep snapshots out of commits that `flushSync` waits for.
 *
 * Snapshots already waiting for a measurement switch with the setting.
 */
export function setLayoutSnapshotTiming(timing: LayoutSnapshotTiming): void {
	const previous = FRAME_SNAPSHOT_DRIVER;
	FRAME_SNAPSHOT_DRIVER =
		timing === 'frame'
			? { read: readLayout, write: writeLayout, flush: flushLayoutSync, pending: null }
			: null;
	// Snapshots waiting for the old queue's read pass measure with the next commit
	// (or in the new queue) instead. That queued read then finds nothing to do.
	const waiting = previous ? previous.pending : null;
	if (waiting === null) return;
	previous!.pending = null;
	for (const effect of waiting.values()) enqueueLayoutSnapshot(effect);
}

// A ViewTransition's drain renders without committing: its root transactions
// commit inside the native update callback (vtFlush).
export let HOLDING_ROOT_COMMITS = false;
let drainStoreSyncs: typeof drainQueuedStoreSyncs = noop;
// Set at module load when `useSyncExternalStore` is retained, so bundles
// without it drop storeSyncQueue, DISCRETE_EVENTS, and discrete-flush checks.
function storeSyncEntry<T>(entry: T): T {
	markStoreSyncEnabled();
	return entry;
}
// Hydration-only state: client paths read it behind `hydrationStarted`.
export let NATIVE_ADOPTION_RELEASES: NativeAdoptionState[] | null = null;

export function retireRendererSignalOwner(owner: SignalOwner): void {
	// Renderer deletion is lifecycle work, even when an enclosing native render
	// discovered it. Keep authored writes guarded; pause only this disposal.
	EFFECT_EVENT_LIFECYCLE_DEPTH++;
	const frame = NATIVE_READ_DRIVER ? NATIVE_READ_DRIVER.pauseLifecycle() : -1;
	try {
		retireSignalOwnerIdentity(owner);
	} finally {
		if (frame >= 0) NATIVE_READ_DRIVER!.resumeLifecycle(frame);
		EFFECT_EVENT_LIFECYCLE_DEPTH--;
	}
}

export function scheduleNativeRead(target: Block, checkReads?: boolean): void {
	// The adapter records the real owning Block separately from lightweight
	// Scope proxies. Native reads and suspended retry leases share this path.
	const check =
		SIGNAL_SCOPE_DERIVED_USED &&
		checkReads &&
		!inFlush &&
		// Only another derived check can share the bailout. A pending valid
		// block may already have a state update that needs the body.
		target.renderStatus === (target.pending ? RENDER_CHECK_READS : RENDER_VALID);
	invalidateRender(target, target);
	// Native reads belong to a versioned publication frame. Invalidating an
	// already-held primary retries that frame coherently; it does not supersede
	// the user's transition like an urgent hook/store update.
	// `X && X.y` rather than `X?.y`: a minifier folds the guard when the driver is unused.
	const retainPriority =
		ROOT_SUSPENSE &&
		SCHEDULED_VISIBILITY_DRIVER &&
		SCHEDULED_VISIBILITY_DRIVER.holdsNativeRead !== null &&
		TRANSITION_ROOT_DRIVER &&
		SCHEDULED_VISIBILITY_DRIVER.holdsNativeRead(target)
			? true
			: false;
	if (retainPriority) TRANSITION_DEPTH++;
	try {
		// A notification delivered during a flush, such as an accepted render
		// publishing its redeclared derived$ or query$, is a consequence of that
		// flush. Like an update from a layout effect, it spends the flush's
		// nested-update budget, so a render whose acceptance changes what it reads
		// fails with the depth error instead of rendering again without end.
		const producer = NATIVE_PRODUCER_PUBLICATION_USED
			? nativeProducerPublication &&
				!inFlush &&
				!inCommitCallback() &&
				_dispatchDepth === 0 &&
				RENDERER_DISCRETE_EVENT_DEPTH === 0
			: false;
		// Native producers share the landed host-task queue without installing
		// the transition root or offscreen-rendering capabilities.
		if (producer && !TRANSITION_TASK_DRIVER && TRANSITION_TASK_FACTORY)
			setTransitionTaskDriver(TRANSITION_TASK_FACTORY());
		scheduleRender(target, inFlush, false, producer);
		if (check && !producer && target.pendingMode === 'urgent' && !target.pendingDeferred)
			target.renderStatus = RENDER_CHECK_READS;
	} finally {
		if (retainPriority) TRANSITION_DEPTH--;
	}
}

export function ownNativeAdoption(
	scope: Scope,
	manifest: NativeSignalManifest | string,
	consume?: () => void,
): NativeAdoptionState {
	const renderOwner = scope.block.idState.renderOwner;
	const initial = renderOwner?.initialDocumentSignals;
	const signalOwner = renderOwner?.signalOwner;
	const initialScopeKey =
		((signalOwner as SignalRendererOwnerIdentity | undefined)?.documentOwner ?? signalOwner)
			?.scopeKey ?? 'octane:document';
	let state: NativeAdoptionState | null | undefined = NATIVE_SIGNAL_HYDRATION
		? createNativeAdoptionState(
				typeof manifest === 'string' ? parseNativeSignalManifest(manifest) : manifest,
				initial,
				initialScopeKey,
			)
		: undefined;
	// The signal engine can arrive inside this attempt after a lazy import.
	// Delay only that case; loaded signal apps still validate before adopting.
	let registeredFinish = false;
	const finish = (discarded: boolean): void => {
		if (discarded) adoption.release();
		else {
			// Keep historical reads alive through the accepted ref/layout callbacks.
			// Release then schedules ordinary live reconciliation as the next render
			// for each reader whose live value differs from what it presented.
			(NATIVE_ADOPTION_RELEASES ??= []).push(adoption);
			consume?.();
		}
	};
	const registerFinish = (): void => {
		if (registeredFinish) return;
		registeredFinish = true;
		if (WIP_CAPTURE === null) finish(false);
		else (WIP_CAPTURE.renderCleanups ??= []).push(finish);
	};
	const adoption: NativeAdoptionState = state ?? {
		resolve(owner) {
			if (state === null || !NATIVE_SIGNAL_HYDRATION) return undefined;
			if (state === undefined) {
				installCapture();
				state = createNativeAdoptionState(
					typeof manifest === 'string' ? parseNativeSignalManifest(manifest) : manifest,
					initial,
					initialScopeKey,
				);
				registerFinish();
			}
			return state.resolve(owner);
		},
		release() {
			state?.release();
			state = null;
		},
	};
	// Release moves an unchanged committed read live instead of rendering again.
	registerNativeReadRebase(rebaseNativeRead);
	registerHookCleanup(scope, () => {
		adoption.release();
		if (!ROOT_RENDER_ROLLBACK || scope.block.idState.renderOwner?.disposed) consume?.();
	});
	if (NATIVE_SIGNAL_HYDRATION) {
		installCapture();
		registerFinish();
	} else if (consume !== undefined) {
		registerFinish();
	}
	return adoption;
}

export function releaseNativeAdoptions(): void {
	const pending = NATIVE_ADOPTION_RELEASES;
	if (pending === null) return;
	NATIVE_ADOPTION_RELEASES = null;
	for (const adoption of pending) adoption.release();
}
// Compiler-emitted child-only warm plans register on the synchronous component
// render stack. A descendant's first pending batch runs the active plans while
// every ancestor frame and its props are still live; render entry/exit
// checkpoints below provide stack discipline. Flat [block, plan, props] triples
// avoid allocating a record for every render that has reachable async children.
export const ACTIVE_WARM_PLANS: any[] = [];
export const DOM_ROOT_DISPOSERS = new WeakMap<Block, () => void>();
// Public root diagnostics need to distinguish an ordinary imperative unmount
// from one requested by an effect setup/cleanup while commit lifecycle work is active.
// Passive effects may drain outside `inFlush`, so that scheduler flag alone is
// insufficient for the observable root warning.
export let EFFECT_BODY_DEPTH = 0;
export let CURRENT_EFFECT_PHASE = -1;
// Recovery starts after all callbacks in the current commit/passive pass finish.
// Successful commits allocate no error queue.
let EFFECT_COMMIT_DEPTH = 0;
// The EFFECT_COMMIT_DEPTH at which the innermost passive drain, and the
// innermost layout snapshot read pass, is running: `getPhase` reports a commit
// as WRITE unless it is one of these. A commit nested inside either is deeper.
let PASSIVE_COMMIT_LEVEL = 0;
let MEASURE_COMMIT_LEVEL = 0;
// root.unmount() removes a tree outside any commit. `getPhase` reports WRITE there.
let ROOT_TEARDOWN_DEPTH = 0;
let COMMIT_PHASE_ERRORS: Array<{
	block: Block | null;
	error: unknown;
	handler?: TryHandler | null | undefined;
	/** The content around the @try that can show it. */
	place: Block | null;
	attach: boolean;
}> | null = null;
// Callback refs are commit-phase callbacks too. Track them separately from
// effect callbacks so an attach that repeatedly schedules its owner participates
// in the same bounded nested-update policy without conflating arbitrary commit
// plumbing (notably useSyncExternalStore consistency checks) with user callbacks.
export let REF_CALLBACK_DEPTH = 0;
// Octane discovers deletion destroys while reconciling a parent, but those
// callbacks are semantically mutation-phase work. Effect Events may be called
// from them even though CURRENT_SCOPE still reflects the eager parent render.
export let EFFECT_EVENT_LIFECYCLE_DEPTH = 0;

export function runEffectLifecycleCallback(callback: Cleanup, scope: Scope | null = null): void {
	EFFECT_EVENT_LIFECYCLE_DEPTH++;
	const nativeFrame = NATIVE_READ_DRIVER ? NATIVE_READ_DRIVER.pauseLifecycle() : -1;
	try {
		if (
			signalDocumentEnabled ||
			(ROOT_SIGNAL_OPTIONS && scope?.block.idState.renderOwner?.signalOwner !== undefined)
		)
			runWithBlockSignalOwner(scope, callback);
		else callback();
	} finally {
		if (nativeFrame >= 0) NATIVE_READ_DRIVER!.resumeLifecycle(nativeFrame);
		EFFECT_EVENT_LIFECYCLE_DEPTH--;
	}
}

// Layout/passive/insertion cleanups are commit callbacks just like their setup
// bodies. Keep their scheduled updates in the same bounded nested-update chain,
// while leaving runEffectLifecycleCallback's Effect Event permission intact.
export function runEffectCleanupCallback(
	callback: Cleanup,
	phase: number = -1,
	scope: Scope | null = null,
): void {
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		__profileEffect(phase, true, callback, scope);
	const previousPhase = CURRENT_EFFECT_PHASE;
	CURRENT_EFFECT_PHASE = phase;
	EFFECT_BODY_DEPTH++;
	if (
		process.env.NODE_ENV !== 'production' ||
		(typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
	)
		beginTiming();
	try {
		runEffectLifecycleCallback(callback, scope);
	} finally {
		if (
			process.env.NODE_ENV !== 'production' ||
			(typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		)
			endEffectTiming(TIMED_CLEANUP, phase, scope);
		EFFECT_BODY_DEPTH--;
		CURRENT_EFFECT_PHASE = previousPhase;
	}
}

// ---------------------------------------------------------------------------
// Scheduler — React-18-shaped automatic batching: urgent work flushes in a
// microtask, transition work in a later host task (TRANSITION_QUEUE)
// ---------------------------------------------------------------------------

export const QUEUE: Block[] = [];
// Destructive drains compact or clear QUEUE while user render code may re-enter
// another drain. Readers use this epoch to discard cursors into the old layout.
export let QUEUE_REINDEX_EPOCH = 0;
export let scheduled = false;
// A root's hydration attempt requests the flush here; per-update schedulers
// set the flag inline rather than add a call.
export function requestFlush(): void {
	scheduled = true;
	queueMicrotask(flush);
}
export let syncFlush = false; // flushSync sets this to drain the queue synchronously
// True while a flush commits discrete work, until it ends: work a discrete
// delegated dispatch left scheduled (DISCRETE_DISPATCH_COUNT moved since the last
// flush or flushSync drain), an update that armed the flush during a native
// discrete event (React reads `window.event`), or a flushSync drain whose
// callback queued work. React commits such updates in its sync lane and flushes
// their passive effects in the commit; here only useSyncExternalStore follows it,
// by subscribing in the commit (drainQueuedStoreSyncs, #3095). scheduleRender
// inlines its check so an update adds no call; the colder arm sites share
// markDiscreteFlush.
export let DISCRETE_FLUSH = false;
let SEEN_DISCRETE_DISPATCHES = 0;
function markDiscreteFlush(): void {
	if (!STORE_SYNC_ENABLED) return;
	const event = typeof window === 'undefined' ? undefined : window.event;
	if (event !== undefined && DISCRETE_EVENTS.has(event.type)) DISCRETE_FLUSH = true;
}
// True while a flush (drainQueue/commitEffects) is on the stack. A flushSync
// that lands during it — a handler's own flushSync, or maybeFlushDiscrete when a
// controlled restore is pending for a DISCRETE event the browser dispatches
// SYNCHRONOUSLY inside a commit-phase DOM mutation (Chrome fires `blur`/
// `focusout`/`change` from removeChild when the focused element's subtree is
// torn down) — must NOT drain re-entrantly: the outer removal walk
// holds cached sibling pointers, and a nested commit mutating the same range
// corrupts it (removeChild: "not a child"). React's rule ("flushSync was called
// from inside a lifecycle method… cannot flush when already rendering"): run
// the callback, let the ambient flush pick up whatever it scheduled.
export let inFlush = false;
// Transition-priority renders and native producer refreshes wait here for a host
// task of their own instead of the microtask flush (#1864, G1), as React renders
// a transition lane in a Scheduler task. The urgent commit before them can then
// paint and the host can deliver input first, and a burst of ready
// continuations (an Action backlog, a transition started after each `await`)
// renders once rather than once per microtask hop. The microtask flush never
// drains this queue; the task, flushSync and act() do. An urgent update to a
// waiting block moves it onto the microtask flush. A pending cue for a waiting
// block does not: the block is queued in both places, and the microtask flush
// renders only its cue (renderTransitionCue).
export const TRANSITION_QUEUE: Block[] = [];
// Blocks whose pending cue was scheduled outside a flush (markTransitionCue); the
// microtask flush renders them at urgent priority (splitTransitionCue). They hold
// until a drain empties or reindexes QUEUE, while TRANSITION_CUE_EPOCH is current.
export const TRANSITION_CUES: Block[] = [];
// The live posted task's id, or 0. A flush that absorbs the queue retires that
// task, so transitions scheduled afterwards post a task of their own rather than
// joining one posted before input that arrived in between.
let transitionTask = 0;
let transitionTaskIds = 0;
// Transition completions waiting for the drain that renders their work
// (queueTransitionFall), as pairs: the batch, then its synchronous callback's
// submit record (or null), or undefined for an async Action, whose settle
// released the rest already. A drain that adopts the queue arms them
// (armTransitionFalls), and the armed pairs settle once that drain's renders are
// done (settleTransitionFalls).
export const TRANSITION_FALLS: Array<TransitionActionBatch | SubmitDispatchRec | null | undefined> =
	[];
export const ARMED_TRANSITION_FALLS: typeof TRANSITION_FALLS = [];
export let TRANSITION_FALL_DRAIN = 0;
export let TRANSITION_FALL_FROM = 0;
// Set while a posted transition task runs (the transition flush, or the
// useDeferredValue swap). That task already follows the urgent commit, so
// transition work it schedules, including from the passive effects drained
// before its render, joins its own flush rather than posting another task.
export let TRANSITION_TASK_ACTIVE = false;

/**
 * The task path, installed by transitions or native component readers. An
 * application using neither capability does not retain the queue or its poster.
 */
export interface TransitionTaskDriver {
	queue: typeof queueTransitionBlock;
	adopt: typeof adoptTransitionQueue;
	upgrade: typeof upgradeTransitionBlock;
}

/** Depth of nested startTransition() calls currently on the call stack. */
export let TRANSITION_DEPTH = 0;
/**
 * Number of async transition actions whose returned promise has not yet settled.
 * `TRANSITION_DEPTH` only covers the SYNCHRONOUS slice of a `startTransition`
 * callback; for an `async` action it is already 0 by the time the continuation
 * after the first `await` runs, so post-await setters would otherwise schedule
 * at urgent priority. Keeping this count elevated across the in-flight window
 * preserves Octane's automatic post-await transition priority. Caveat: it's a
 * process-global window, so an unrelated update outside a known callback
 * boundary (see canInheritAsyncAction) while an async action is pending is also
 * tagged transition — perfect per-action scoping would need AsyncContext, which
 * isn't available in the browser target.
 */
export let ASYNC_TRANSITION_COUNT = 0;

/** Whether the current update has transition priority. */
export function isTransitionUpdateContext(): boolean {
	return TRANSITION_ROOT_DRIVER
		? TRANSITION_DEPTH > 0 || (ASYNC_TRANSITION_COUNT > 0 && canInheritAsyncAction())
		: false;
}

/**
 * @internal Adapt a renderer-owned discrete native listener to the DOM scheduler.
 * Its ordinary updates remain urgent during an async Action and commit before
 * the listener returns; task-held transitions keep their own scheduling.
 */
export function __createDiscreteEventListener(listener: EventListener): EventListener {
	return (event) => {
		const batch = beginNativeBatch();
		RENDERER_DISCRETE_EVENT_DEPTH++;
		try {
			listener(event);
		} finally {
			try {
				endNativeBatch(batch);
			} finally {
				RENDERER_DISCRETE_EVENT_DEPTH--;
			}
		}
		if (!inFlush) flush();
	};
}

/** Slots whose batches finished, promoted by the next commit (promotePendingSignals). */
export let PENDING_SIGNAL_PROMOTIONS: PendingHold[] | null = null;

export function queuePendingSignalPromotion(slots: PendingHold[]): void {
	if (PENDING_SIGNAL_PROMOTIONS === null) PENDING_SIGNAL_PROMOTIONS = slots;
	else PENDING_SIGNAL_PROMOTIONS.push(...slots);
	// A flush promotes them with the commit it drains.
	if (!inFlush && CURRENT_BLOCK === null) promotePendingSignals();
	else if (!scheduled) {
		scheduled = true;
		queueMicrotask(flush);
	}
}

export function promotePendingSignals(): void {
	const slots = PENDING_SIGNAL_PROMOTIONS;
	if (slots === null) return;
	PENDING_SIGNAL_PROMOTIONS = null;
	if (STORE_USED) {
		// The commit owns the queue now. Compact it in order, balancing
		// createSlot once for each private store collected before promotion.
		let next = 0;
		for (const hold of slots) {
			const slot = heldSlot(hold);
			if (slot) slots[next++] = slot;
			else pendingSignals!.drop(undefined);
		}
		slots.length = next;
	}
	pendingSignals!.promote(slots as PendingSlotLike[]);
}

/**
 * Ordinary state updates dispatched during the synchronous slice of an async
 * transition Action must not become committed UI before the Action settles.
 * React renders those updates in a transition lane while an urgent render
 * exposes `isPending` against the last committed state. Their hook updates are
 * queued under this batch, which no render folds until the returned promise
 * settles (transitionBatchReady). Synchronous transitions flush their batch
 * before returning and therefore keep their existing scheduling behavior.
 *
 * `useOptimistic` deliberately does not use this batch: optimistic values are
 * the explicit in-flight surface and must remain visible while the Action is
 * pending.
 */
export let ACTIVE_TRANSITION_ACTION_BATCH: TransitionActionBatch | null = null;
/** The entangled batch shared by explicit transitions while an Action is awaiting. */
export let IN_FLIGHT_TRANSITION_ACTION_BATCH: TransitionActionBatch | null = null;

export function flushTransitionActionBatch(batch: TransitionActionBatch): void {
	if (batch.flushed) return;
	batch.flushed = true;
	if (IN_FLIGHT_TRANSITION_ACTION_BATCH === batch) {
		IN_FLIGHT_TRANSITION_ACTION_BATCH = null;
	}
	// An entangled batch renders once the batch it joined has every member.
	const root = rootTransitionBatch(batch);
	if (root !== batch) root.waiting--;
	// Either a member or the root's own Action can be the last to flush.
	// A linked store can still have a holder on a member, not the root.
	if (ROOT_SUSPENSE && root.members !== null && root.flushed && root.waiting === 0) {
		const store = STORE_USED && root.storeWrite !== undefined;
		if (root.suspended || store) wakeBatchHolders(root, store && syncFlush);
	}
	if (transitionBatchReady(root)) scheduleTransitionBatch(root, true);
}
/**
 * True while a deferred swap schedules its block or retries the update
 * that mounted it. scheduleRender copies it onto the scheduled block as
 * `pendingDeferred`: the "deferred lane" bit that lets a useDeferredValue
 * mounting inside that pass skip its own preview state (React's
 * anti-waterfall — only the first level defers).
 */
let DEFERRED_SPAWN = false;
/**
 * Outstanding transition WORK count — incremented when startTransition fires,
 * decremented when its renders commit (and again for any tryBlock that holds
 * the transition pending while suspended). Devtools reports it; useTransition
 * and useOptimistic track their own Action batches instead.
 */
export let TRANSITION_PENDING_COUNT = 0;
/**
 * Batches each holder keeps waiting: a Suspense boundary or root whose
 * dropped render suspended on them (dropTransitionRender). A held batch keeps
 * its hooks pending and no render folds it until its holder retries it
 * (retryTransitionHolder). A boundary can hold its root's request too.
 */
export let TRANSITION_HOLDERS: Map<object, TransitionHold> | null = null;
/** Holders a new update woke, retried in the transition task once that update committed. */
let WOKEN_TRANSITION_HOLDERS: Set<object> | null = null;
/** Released batches waiting for that task, as (batch, render, fall) triples (retryTransitionBatch). */
let RETRIED_TRANSITION_BATCHES: Array<TransitionActionBatch | boolean> | null = null;
/** Released root requests waiting for that task, as (owner, generation) pairs (retryRootRequest). */
let RETRIED_ROOT_REQUESTS: Array<RootRenderOwner | number> | null = null;

/** `holder`'s hold, suspending its work again if it had stopped (unsuspendTransitionHolder). */
export function suspendingTransitionHold(holder: object): TransitionHold {
	const holders = (TRANSITION_HOLDERS ??= new Map());
	let hold = holders.get(holder);
	if (hold === undefined)
		holders.set(
			holder,
			(hold = {
				batches: new Map(),
				suspends: true,
				request: -1,
				requestBatch: null,
				rootStamp: -1,
				wakeable: null,
			}),
		);
	else if (!hold.suspends) {
		// The holder suspended its retried work again.
		hold.suspends = true;
		for (const held of hold.batches.keys()) held.suspended++;
	}
	return hold;
}

export function holdTransitionBatch(holder: object, batch: TransitionActionBatch): void {
	const hold = suspendingTransitionHold(holder);
	// A retry can suspend on a new promise without adding another hold.
	const previous = hold.batches.size;
	hold.batches.set(batch, (holder as TrySlot).pendingThenable ?? null);
	if (hold.batches.size === previous) return;
	batch.pendingHolds = (batch.pendingHolds ?? 0) + 1;
	if (hold.suspends) batch.suspended++;
	raiseHeldTransitionBatch(batch);
}

/**
 * Render a held root request again at transition priority, returning false
 * when a later request or its commit replaced it (a new generation). Inside a
 * render or flush the retry waits for the transition task, as
 * retryTransitionBatch does.
 */
export function retryRootRequest(owner: RootRenderOwner, generation: number): boolean {
	if (owner.disposed || owner.generation !== generation) return false;
	if (inFlush || CURRENT_BLOCK !== null) {
		(RETRIED_ROOT_REQUESTS ??= []).push(owner, generation);
		scheduleTransitionTask();
		return true;
	}
	TRANSITION_DEPTH++;
	try {
		owner.retry();
	} finally {
		TRANSITION_DEPTH--;
	}
	return true;
}

/**
 * Render a batch a hold released, and queue its falling edge with that render.
 * Inside a render or flush, the urgent work there commits first: the retry
 * waits for the transition task, as React renders the transition lane later.
 */
export function retryTransitionBatch(
	batch: TransitionActionBatch,
	render: boolean,
	fall: boolean,
): void {
	if (inFlush || CURRENT_BLOCK !== null) {
		(RETRIED_TRANSITION_BATCHES ??= []).push(batch, render, fall);
		scheduleTransitionTask();
		return;
	}
	TRANSITION_DEPTH++;
	try {
		if (render && transitionBatchReady(batch)) {
			if (TRANSITION_CELL_HARVEST !== null) reapplyTransitionMemoCells();
			scheduleTransitionBatch(batch, false);
		}
		if (fall) queueTransitionFall(batch, undefined);
	} finally {
		TRANSITION_DEPTH--;
	}
}

/**
 * A boundary that shows its timeout fallback lets the held work commit around
 * it. That work renders in the transition task, after the fallback's commit and
 * its effects, as React renders a transition lane after the commit before it.
 */
export function unsuspendTransitionHolder(holder: object): void {
	const hold = TRANSITION_HOLDERS?.get(holder);
	if (hold === undefined || !hold.suspends) return;
	hold.suspends = false;
	for (const batch of hold.batches.keys())
		if (--batch.suspended === 0) {
			(RETRIED_TRANSITION_BATCHES ??= []).push(batch, true, false);
			scheduleTransitionTask();
		}
	if (hold.request !== -1) {
		(RETRIED_ROOT_REQUESTS ??= []).push(
			(holder as TrySlot).parentBlock.idState.renderOwner!,
			hold.request,
		);
		scheduleTransitionTask();
	}
}
// Pending-state hook publications are runtime-owned render work. When a hook
// publishes while another component is rendering, its scheduled refresh must
// not be diagnosed as a userland cross-component render update.
let TRANSITION_HOOK_PUBLISH_DEPTH = 0;

/** Schedule a hook's urgent publication; its batch may finish while a boundary renders. */
export function scheduleHookPublication(block: Block): void {
	TRANSITION_HOOK_PUBLISH_DEPTH++;
	try {
		scheduleUrgentRender(block);
	} finally {
		TRANSITION_HOOK_PUBLISH_DEPTH--;
	}
}

/** The scheduled Block drainQueue is rendering, while transitions are in use. */
export let TRANSITION_ORIGIN: Block | null = null;
export function setTransitionOrigin(block: Block | null): void {
	TRANSITION_ORIGIN = block;
}

/** Values dropped transition renders created, adoptable by a later transition render. */
export let TRANSITION_HARVEST: WarmHarvestEntry[] | null = null;
/** Inline memo cells a dropped render published: (cells, base, published, restored). */
let TRANSITION_CELL_HARVEST: any[] | null = null;

export function harvestTransitionWarmValues(origin: Block): void {
	const owner = origin.idState.renderOwner;
	const harvest = (scope: Scope): void => {
		const cache = scope.block.rare?.warmCache;
		if (cache !== undefined) {
			for (const [slot, list] of cache) {
				for (let i = 0; i < list.length; i++) {
					const entry = list[i];
					if (entry.available) {
						const harvested: WarmHarvestEntry = {
							slot,
							deps: entry.deps,
							value: entry.value,
							taken: false,
							owner,
							hooks: undefined,
						};
						if (entry.nativeWitness !== undefined) harvested.nativeWitness = entry.nativeWitness;
						(TRANSITION_HARVEST ??= []).push(harvested);
					}
				}
			}
		}
		forEachSubtreeChild(scope, harvest);
	};
	harvest(origin);
}

/**
 * A retry publishes the inline memo cells its dropped round computed again,
 * oldest first, wherever no later render replaced the restored values: the
 * compiled cache check computes before it publishes, so these cells cannot be
 * adopted on a miss the way hook-map entries are.
 */
function reapplyTransitionMemoCells(): void {
	const harvest = TRANSITION_CELL_HARVEST!;
	TRANSITION_CELL_HARVEST = null;
	for (let i = harvest.length - 4; i >= 0; i -= 4) {
		const cells = harvest[i] as any[];
		const base = harvest[i + 1] as number;
		const published = harvest[i + 2] as any[];
		const restored = harvest[i + 3] as any[];
		let unchanged = true;
		for (let j = 0; unchanged && j < restored.length; j++)
			unchanged = Object.is(cells[base + j], restored[j]);
		if (unchanged) for (let j = 0; j < published.length; j++) cells[base + j] = published[j];
	}
}

/** Restore the memo entries and cells a transaction replaced, newest first. */
export function restoreTransitionMemos(transaction: RootRenderTransaction, harvest: boolean): void {
	const memos = transaction.memos;
	if (memos === null) return;
	transaction.memos = null;
	for (let i = memos.length - 3; i >= 0; i -= 3) {
		const target = memos[i];
		const key = memos[i + 1];
		const previous = memos[i + 2];
		if (Array.isArray(target)) {
			if (harvest)
				(TRANSITION_CELL_HARVEST ??= []).push(
					target,
					key,
					target.slice(key, key + previous.length),
					previous,
				);
			for (let j = 0; j < previous.length; j++) target[key + j] = previous[j];
			continue;
		}
		const published = target.get(key) as MemoHookEntry | undefined;
		if (harvest && published !== undefined && published.deps !== undefined) {
			const harvested: WarmHarvestEntry = {
				slot: key,
				deps: published.deps,
				value: published.value,
				taken: false,
				owner: transaction.owner,
				hooks: target,
			};
			if (published.nativeWitness !== undefined) harvested.nativeWitness = published.nativeWitness;
			(TRANSITION_HARVEST ??= []).push(harvested);
			markWarmEver();
		}
		if (previous === undefined) target.delete(key);
		else target.set(key, previous);
	}
}

/**
 * Render the work `holder` held at transition priority, publishing its falling
 * edge with it: a render that suspends again holds it again. A root also
 * retries its latest request, which the held state may sit below. Returns
 * whether `holder` held anything.
 */
export function retryTransitionHolder(
	holder: TrySlot | RootRenderOwner,
	ping?: TrySlot['pendingThenable'],
): boolean {
	if (TRANSITION_HOLDERS?.has(holder) !== true) return false;
	if ((holder as TrySlot).__kind === 'trySlotSlot')
		return releaseTransitionHookHolder(holder, true, ping);
	tickTransitionCount(-1);
	releaseTransitionHookHolder(holder);
	TRANSITION_DEPTH++;
	try {
		(holder as RootRenderOwner).retry();
	} finally {
		TRANSITION_DEPTH--;
	}
	return true;
}

/**
 * A new update can unblock a held transition (React's markRootUpdated). Render
 * it again in the transition task, after the update commits on its own. A
 * boundary keeps isPending until it commits that work.
 */
export function wakeHeldTransitions(block: Block): void {
	const owner = block.idState.renderOwner;
	for (const holder of TRANSITION_HOLDERS!.keys()) {
		if (
			(holder as TrySlot).__kind === 'trySlotSlot'
				? (holder as TrySlot).parentBlock.idState.renderOwner === owner
				: holder === owner
		)
			(WOKEN_TRANSITION_HOLDERS ??= new Set()).add(holder);
	}
	if (WOKEN_TRANSITION_HOLDERS !== null) scheduleTransitionTask();
}

/**
 * A batch that joined a held one is a new update to the held work (React's
 * markRootUpdated). Its holders render it again in the transition task, so the
 * newest value can reveal without waiting for the data the held render
 * suspended on.
 */
function wakeBatchHolders(root: TransitionActionBatch, sync: boolean): void {
	if (!TRANSITION_HOLDERS) return;
	let retries: (TrySlot | RootRenderOwner)[] | undefined;
	for (const [holder, hold] of TRANSITION_HOLDERS) {
		for (const held of hold.batches.keys())
			if (rootTransitionBatch(held) === root) {
				if (sync && hold.suspends) (retries ??= []).push(holder as TrySlot | RootRenderOwner);
				else (WOKEN_TRANSITION_HOLDERS ??= new Set()).add(holder);
				break;
			}
	}
	// A retry can suspend again and reinsert its holder into the live map.
	if (retries) for (const holder of retries) retryTransitionHolder(holder);
	if (WOKEN_TRANSITION_HOLDERS !== null) scheduleTransitionTask();
}

/** The transition task renders the work held back while urgent work committed. */
function retryWokenTransitions(): void {
	const woken = WOKEN_TRANSITION_HOLDERS;
	WOKEN_TRANSITION_HOLDERS = null;
	if (woken !== null) {
		for (const holder of woken) {
			if ((holder as TrySlot).__kind === 'trySlotSlot') unsuspendTransitionHolder(holder);
			else retryTransitionHolder(holder as RootRenderOwner);
		}
	}
	const retried = RETRIED_TRANSITION_BATCHES;
	RETRIED_TRANSITION_BATCHES = null;
	if (retried !== null) {
		for (let i = 0; i < retried.length; i += 3)
			retryTransitionBatch(
				retried[i] as TransitionActionBatch,
				retried[i + 1] as boolean,
				retried[i + 2] as boolean,
			);
	}
	const requests = RETRIED_ROOT_REQUESTS;
	RETRIED_ROOT_REQUESTS = null;
	if (requests !== null)
		for (let i = 0; i < requests.length; i += 2)
			retryRootRequest(requests[i] as RootRenderOwner, requests[i + 1] as number);
}

/**
 * The root whose commit ops are running, and the generation they commit for.
 * A same-component root.render from a mutation-phase callback (a custom
 * element's) supersedes retry generations, not this commit: it refreshes the
 * generation, and the commit finishes first, as React's does.
 */
export let COMMITTING_OWNER: RootRenderOwner | null = null;
let COMMITTING_GENERATION = 0;

/** Makes earlier retries of `owner` stale. A commit of it that is running and current goes on. */
export function nextRootGeneration(owner: RootRenderOwner): number {
	const commits = COMMITTING_OWNER === owner && COMMITTING_GENERATION === owner.generation;
	const generation = ++owner.generation;
	if (commits) {
		COMMITTING_GENERATION = generation;
		if (NATIVE_READ_PUBLICATIONS) NATIVE_READ_PUBLICATIONS.renumberPublication(owner);
	}
	return generation;
}

/** The index of the commit op running, recorded by the refs it queues (RefAttach.op). */
export let COMMIT_OP = 0;

export interface RootRenderFrame {
	transaction: RootRenderTransaction;
	previous: RootRenderTransaction | null;
	capture: OffscreenCapture | null;
	discardStamp: number;
	abortedUnmount: Scope | null;
}
export let ROOT_RENDER_TRANSACTIONS: RootRenderTransaction[] = [];

/** @internal Opaque retry episode, without retaining an abandoned Scope. */
export function getRootRenderRetryKey(scope: Scope, retryOnly = false): object | null {
	const owner = scope.block.idState.renderOwner;
	if (owner === undefined || owner.disposed || (retryOnly && !owner.transaction?.rootRequest))
		return null;
	return (owner.retryKey ??= {});
}

export function journalUndo(undo: () => void): void {
	if (TRANSITION_JOURNAL) TRANSITION_JOURNAL.push(JOURNAL_UNDO, undo, null, null);
}

export function journalRootProperty(target: object, key: PropertyKey, oldValue: unknown): void {
	if (!TRANSITION_JOURNAL || ROOT_RENDER_TRANSACTION === null || ROOT_RENDER_ROLLBACK) return;
	TRANSITION_JOURNAL.push(JOURNAL_PROP, target, key, oldValue);
}

/**
 * Save a structurally changed slot's record. Its DOM changes at commit, or in
 * DOM the render created (#2043), so a dropped render left the range as it was.
 */
export function journalRootSlot(state: object): void {
	if (
		!TRANSITION_JOURNAL ||
		ROOT_RENDER_TRANSACTION === null ||
		ROOT_RENDER_TRANSACTION.aborted ||
		ROOT_RENDER_ROLLBACK
	)
		return;
	journalObjectOnce(state);
}

/**
 * Whether hydration runs in a root's hydrating attempt. An attempt that
 * suspends rolls back and retries over the server DOM, so what it changes
 * there joins the root journal and its diagnostics wait for its commit: the
 * attempt that commits reports them once. Strict presentation adoption never
 * undoes the early owner's live DOM (see journalRootSlot).
 */
export function inRootHydrationAttempt(): boolean {
	const transaction = ROOT_RENDER_TRANSACTION;
	return (
		transaction !== null &&
		transaction.hydrating === true &&
		!transaction.aborted &&
		!ROOT_RENDER_ROLLBACK &&
		PRESENTATION_HYDRATION?.revision === undefined
	);
}

/** A queued deletion is already absent from this root's logical render tree. */
export function retireRootBlock(block: Block): void {
	const transaction = ROOT_RENDER_TRANSACTION;
	if (
		transaction === null ||
		transaction.aborted ||
		ROOT_RENDER_ROLLBACK ||
		block.idState.renderOwner !== transaction.owner
	)
		return;
	retireBlocks(block, transaction, true);
}

/**
 * Add `first` (and with `!single`, its following list rows) to the
 * transaction's retired set. The scheduler skips queued work at or below a
 * retired Block (drainQueue), and a held ViewTransition reads the set for what
 * leaves (vtPreview). A Block with no pending work, scope state, children or
 * signal authority can have none queued, so it stays out unless the
 * ViewTransition driver is installed. One loop: a bulk clear visits every row.
 */
export function retireBlocks(
	first: Block | null,
	transaction: RootRenderTransaction,
	single: boolean,
): void {
	// A truthiness read, which an application without the driver folds away.
	const all = VIEW_TRANSITION_DRIVER ? true : false;
	for (let block = first; block !== null; block = single ? null : block.nextSibling) {
		if (
			!all &&
			!block.pending &&
			!block.rare?.updateError &&
			block.hooks === null &&
			block.effectSlots === null &&
			block.cleanups === null &&
			block.children === null &&
			block._slots === null &&
			block.signalOwner === undefined &&
			!block.signalTokenEscaped
		)
			continue;
		(transaction.retired ??= new Set()).add(block);
		if (block.pending) {
			journalRootProperty(block, 'pending', block.pending);
			block.pending = false;
		}
	}
}

/**
 * Land a fresh run's rows, whose members applySlotNext then rehomes. Each node
 * goes in on its own, as React places each new row: a custom element in a
 * row connects before the next row arrives.
 */
export function placeRun(parent: Node, frag: DocumentFragment, anchor: Node): void {
	const from = frag;
	const into = parent;
	for (let node = from.firstChild; node !== null; node = from.firstChild)
		into.insertBefore(node, anchor);
	(frag as any).$$next = undefined;
}

export function isCreatedInRootRender(transaction: RootRenderTransaction, block: Block): boolean {
	return block.createdStamp === transaction.createdStamp;
}

/** A rolled-back attempt's Block: its scope goes; its DOM never reached the page. */
export function undoCreatedInRootRender(block: Block): void {
	const refCheckpoint = refDetachQueue.length;
	unmountBlock(block, false);
	refDetachQueue.length = refCheckpoint;
}

export function createdInRootRender(block: Block): void {
	const transaction = ROOT_RENDER_TRANSACTION;
	// isCreatedInRootRender, inline: every mounted Block passes here.
	if (
		transaction === null ||
		ROOT_RENDER_ROLLBACK ||
		block.createdStamp === transaction.createdStamp
	)
		return;
	// Child Blocks inherit their parent's renderOwner; root/hydration entry uses
	// that root's owner. Reentrant frames reuse owner.transaction, so a Block
	// cannot be created by two live transactions with different stamps.
	block.createdStamp = transaction.createdStamp;
	// A Block that hydration creates adopts server DOM, which a rollback keeps
	// for the next attempt, as a root's hydrating attempt does (undoCreatedInRootRender).
	if (
		(hydrationStarted && PRESENTATION_HYDRATION?.revision !== undefined) ||
		(block.kind !== 'portal' && !transaction.hydrating && hydrating && CURSOR !== null)
	)
		preserveRootCreatedDom(block);
	(transaction.created ??= []).push(block);
	// The root window discards a Block together with a parent this attempt also
	// created, so it needs no creation entry. The parent's creation undo unmounts
	// the subtree it can reach, and rollbackRootRender sweeps `created` for the
	// rest, such as a portal whose content suspended before its slot was
	// registered, or an arm a restored slot no longer names. When that parent is
	// its own parentBlock, renderBlockInner skips its render entries too: the
	// parent's entries invalidate the committed path above it. A nested boundary
	// window replays only its own entries and has no sweep, so it keeps them all,
	// as do hydration and adopted DOM, where ROOT_DISCARD_STAMP is -1. A hookless
	// child's stand-in is not a Block; its owner's teardown reaches what is
	// created below it.
	if (TRANSITION_JOURNAL) {
		let parent = TRANSITION_JOURNAL_DEPTH === 1 ? block.parentBlock : null;
		if (parent !== null && !parent.block) parent = (parent as unknown as LiteBlockImpl).ownerBlock;
		if (parent === null || parent.createdStamp !== ROOT_DISCARD_STAMP)
			TRANSITION_JOURNAL.push(JOURNAL_CREATED, block, null, null);
	}
}

/**
 * Drop a root render. A feature that can drop one installs the journal
 * (installRootRollback), which the rollback replays. Without it, a render is
 * dropped only with its root's teardown, an uncaught error or an unmount, so
 * what it changed needs no restoring: it commits nothing, and what it created
 * goes now.
 */
export function rollbackRootRender(
	transaction: RootRenderTransaction,
	preserveValid?: boolean,
): void {
	if (transaction.aborted) return;
	transaction.aborted = true;
	// Its hook-cell folds never publish: their updates stay queued.
	transaction.cells = null;
	transaction.rehides = null;
	if (
		(signalDocumentEnabled || ROOT_SIGNAL_OPTIONS) &&
		ROOT_SUSPENSE &&
		transaction.owner.retrySignalOwners !== undefined &&
		transaction.owner.retrySignalOwners !== RETAINED_SIGNAL_OWNERS
	)
		clearSignalRetryOwners(transaction.owner);
	const frame = beginRootRender(transaction.owner);
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		__profileRootRolledBack();
	const previousRollback = ROOT_ROLLBACK ? markRootRenderRollback(true) : false;
	try {
		// A transaction that began before the rollback was installed has no log.
		const log = transaction.log;
		if (ROOT_ROLLBACK && log !== null) {
			const owner = transaction.owner.current;
			if (owner !== null) rollbackTransitionJournal(0, owner, preserveValid);
			else {
				if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
					__profileJournalRolledBack(log.length / 4);
				for (let i = log.length - 4; i >= 0; i -= 4) {
					if (log[i] === JOURNAL_UNDO) log[i + 1]();
					else if (log[i] === JOURNAL_CREATED) undoCreatedInRootRender(log[i + 1]);
					else if (log[i] === JOURNAL_EVENT_OWNER) log[i + 1].$$signalOwner = log[i + 2];
				}
				log.length = 0;
			}
			// Slot snapshots restore render state, but cannot restore a transition
			// hold the parked reveal has already released outside the journal.
			if (transaction.hostEventReveals !== undefined)
				for (const reveal of transaction.hostEventReveals)
					if (reveal.releasedHold && reveal.state.stagedCapture === reveal.capture)
						reveal.state.transitionHeld = false;
			// After the replay, which can restore a bag's queued state.
			dropRootOps(transaction, 0, 0);
		} else transaction.ops.length = 0;
		// A Block discarded with its parent has no creation entry
		// (createdInRootRender). Unmount any its parent's undo did not reach.
		const created = transaction.created;
		if (created !== null)
			for (let i = created.length - 1; i >= 0; i--)
				if (!created[i].disposed) undoCreatedInRootRender(created[i]);
		if (CAPTURE_DRIVER) CAPTURE_DRIVER.discard(transaction.capture);
	} finally {
		if (ROOT_ROLLBACK) markRootRenderRollback(previousRollback);
		endRootRender(frame);
	}
}

export function retireDetachedBindingLeases(owner: RootRenderOwner): void {
	for (const lease of owner.bindingLeases!) {
		// An invalid accepted host fences its original live scope. Replacement
		// retires that scope even if its externally moved host remains contained.
		const preparation =
			lease.host !== undefined && !lease.active()
				? PRESENTATION_PREPARATIONS.get(lease)
				: undefined;
		if (
			preparation !== undefined
				? !preparation.scope.block.disposed
				: owner.bindingContainer!.contains(lease.anchor)
		)
			continue;
		retireBindingLease(owner, lease);
	}
}

/** End an early binding's lease: its cleanup runs once and it stops presenting. */
export function retireBindingLease(owner: RootRenderOwner, lease: BindingHandoff): void {
	if (!owner.bindingLeases!.delete(lease)) return;
	PRESENTATION_PREPARATIONS.delete(lease);
	releaseBindingHandoff(lease);
	try {
		lease.retire();
	} catch (error) {
		if (!reportUncaughtError(owner.current, error)) console.error(error);
	}
}

/**
 * An explicit unmount must not first accept a speculative early takeover that
 * interrupting a deferred native update would publish: the refs of each
 * prepared presentation, which the unmount detaches without publishing.
 */
export function unmountPresentationRefs(owner: RootRenderOwner): SuspenseRefEntry[] | null {
	let refs: SuspenseRefEntry[] | null = null;
	for (const lease of owner.bindingLeases!) {
		const frame = PRESENTATION_PREPARATIONS.get(lease);
		if (frame?.revision !== undefined) collectVisibleSubtreeRefs(frame.scope, (refs ??= []));
	}
	return refs;
}

/** An unmounted root ends its leases: offered controls return, early bindings retire. */
export function releaseRootLeases(owner: RootRenderOwner, root: Block | null): void {
	if (owner.controlLeases !== undefined) {
		for (const lease of owner.controlLeases.values())
			if (lease !== undefined) lease.owner = undefined;
		owner.controlLeases.clear();
	}
	if (owner.bindingLeases !== undefined) {
		for (const lease of owner.bindingLeases) {
			releaseBindingHandoff(lease);
			PRESENTATION_PREPARATIONS.delete(lease);
			try {
				if (!owner.preservePresentation) lease.retire();
			} catch (error) {
				if (!reportUncaughtError(root, error)) console.error(error);
			}
		}
		owner.bindingLeases.clear();
	}
}

/** Publish a resumed arm's handlers before commit callbacks can observe it. */
export function acceptHydrationHostEvents(transaction: RootRenderTransaction): boolean {
	const hostEvents = transaction.capture!.hostEvents!;
	transaction.capture!.hostEvents = undefined;
	const owner = transaction.owner;
	const previousOwner = COMMITTING_OWNER;
	const previousGeneration = COMMITTING_GENERATION;
	const shared = previousOwner === owner && previousGeneration === owner.generation;
	COMMITTING_OWNER = owner;
	COMMITTING_GENERATION = owner.generation;
	let failed: { recover: (error: unknown) => void; error: unknown } | undefined;
	let stale: boolean;
	try {
		for (const install of hostEvents) {
			if (owner.disposed || owner.generation !== COMMITTING_GENERATION) break;
			try {
				const undo = install();
				// A later installer may revoke this acceptance. Undo belongs to this
				// transaction even though no render frame is active here.
				if (undo !== undefined) transaction.log!.push(JOURNAL_UNDO, undo, null, null);
			} catch (error) {
				if (install.recover === undefined) throw error;
				failed = { recover: install.recover, error };
				break;
			}
		}
		stale = owner.disposed || owner.generation !== COMMITTING_GENERATION;
	} finally {
		COMMITTING_OWNER = previousOwner;
		if (!shared) COMMITTING_GENERATION = previousGeneration;
	}
	if (failed === undefined && !stale) return true;
	if (!transaction.aborted) rollbackRootRender(transaction);
	if (owner.transaction === transaction) owner.transaction = null;
	if (!owner.disposed) {
		if (stale) owner.retry();
		else {
			const recoveryGeneration = owner.generation;
			failed!.recover(failed!.error);
			// Recovering the failed arm does not recover unrelated root work.
			// Its fallback may itself replace the root, superseding this retry.
			if (!owner.disposed && owner.generation === recoveryGeneration) {
				if (transaction.rootRequest) owner.retry();
				else if (transaction.hostEventReveals !== undefined) {
					// This transaction may have consumed a resolved parent's reveal.
					// Its parked capture was transferred and discarded during rollback;
					// render the recovered subtree again instead of replaying that capture.
					for (const { state, capture } of transaction.hostEventReveals) {
						if (owner.disposed || owner.generation !== recoveryGeneration) break;
						if (
							ROOT_SUSPENSE &&
							state.branch === 2 &&
							state.stagedCapture === capture &&
							state.pendingThenable === null
						)
							SCHEDULED_VISIBILITY_DRIVER!.reveal!(state, 'urgent');
					}
				}
				// The rollback kept the transitions' hook updates queued but discarded
				// the render that applied them. A root request renders them again with
				// it; otherwise queue this root's blocks of each folded batch now: a
				// later render that consumes an update leaves its block nothing to do.
				if (transaction.batches !== null && !transaction.rootRequest) {
					TRANSITION_DEPTH++;
					try {
						for (const batch of transaction.batches) {
							const root = rootTransitionBatch(batch);
							if (transitionBatchReady(root)) scheduleTransitionBatch(root, false, owner);
						}
					} finally {
						TRANSITION_DEPTH--;
					}
				}
			}
		}
	}
	return false;
}

/**
 * Commit every finished root render, in order. Each runs its queued commit ops
 * in render order (the mutation phase); a deletion cleanup that unmounts the
 * root ends that commit, as its remaining entries name dead DOM.
 */
export function commitRootRenders(): void {
	if (HOLDING_ROOT_COMMITS) {
		if (renderSlice) landRenderSliceWrites(renderSlice);
		return;
	}
	// Finished transitions' signals promote before this commit accepts the
	// renders that read them; committed readers hear of it once it ends.
	// Pending signals queue promotions only once the transition drivers install
	// their host. That driver is sticky, unlike the queue every promotion resets,
	// so bundles without transitions fold this.
	const promoting = TRANSITION_ROOT_DRIVER ? PENDING_SIGNAL_PROMOTIONS !== null : false;
	const signals = promoting ? beginNativeBatch() : null;
	try {
		if (promoting) promotePendingSignals();
		const transactions = ROOT_RENDER_TRANSACTIONS;
		if (transactions.length !== 0) ROOT_RENDER_TRANSACTIONS = [];
		for (const transaction of transactions) {
			// A root still rendering (a nested flushSync) commits when its render ends.
			if (transaction.rendering !== 0) {
				ROOT_RENDER_TRANSACTIONS.push(transaction);
				continue;
			}
			const owner = transaction.owner;
			if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
				__profileRootEnter(transaction, owner);
			try {
				// A hold reached outside a drained origin (dropTransitionRender).
				if (transaction.holders !== null && TRANSITION_ROOT_DRIVER)
					TRANSITION_ROOT_DRIVER.drop(transaction);
				if (transaction.aborted || owner.disposed) {
					if (owner.transaction === transaction) owner.transaction = null;
					continue;
				}
				// This is the native acceptance point. Validate before any deletion,
				// ref, or effect callback can observe the render. A later callback
				// write starts another transaction and does not revoke this snapshot.
				const capture = transaction.capture;
				if (
					capture !== null &&
					((PRESENTATION_HYDRATION_DRIVER &&
						!PRESENTATION_HYDRATION_DRIVER.currentPresentations(capture)) ||
						(NATIVE_READ_DRIVER && !NATIVE_READ_DRIVER.validateCapture(capture)))
				) {
					const presentationChanged = PRESENTATION_HYDRATION_DRIVER
						? !PRESENTATION_HYDRATION_DRIVER.currentPresentations(capture)
						: false;
					rollbackRootRender(transaction);
					if (owner.transaction === transaction) owner.transaction = null;
					if (!owner.disposed) {
						owner.wakeable = null;
						owner.generation++;
						if (presentationChanged && PRESENTATION_HYDRATION_DRIVER)
							PRESENTATION_HYDRATION_DRIVER.retryPresentations(capture);
						else owner.retry();
					}
					continue;
				}
				if (
					HYDRATION_SUSPENSE &&
					capture !== null &&
					capture.hostEvents !== undefined &&
					!HYDRATION_SUSPENSE.acceptHostEvents(transaction)
				)
					continue;
				if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
					__profileRootCommitted(transaction);
				if (owner.transaction === transaction) owner.transaction = null;
				// The root request committed, unless a held transition keeps it waiting.
				if (
					transaction.rootRequest &&
					(!TRANSITION_ROOT_DRIVER || TRANSITION_HOLDERS?.has(owner) !== true)
				) {
					owner.wakeable = null;
					owner.generation++;
					// A later request no longer supersedes this one's transition.
					owner.requestBatch = null;
				}
				if (
					owner.wakeable === null &&
					(!TRANSITION_ROOT_DRIVER ||
						!TRANSITION_ROOT_DRIVER.paused ||
						!TRANSITION_ROOT_DRIVER.isPaused(owner))
				) {
					if (CLIENT_CACHE_DRIVER) CLIENT_CACHE_DRIVER.release(owner, transaction);
					owner.retryKey = null;
					if (ROOT_SUSPENSE) owner.nativeRetry?.clear();
					// Claimed owners belong to accepted scopes. Unvisited branches from
					// an earlier pending attempt have no continuing consumer.
					if (
						(signalDocumentEnabled || ROOT_SIGNAL_OPTIONS) &&
						ROOT_SUSPENSE &&
						owner.retrySignalOwners !== undefined
					)
						clearSignalRetryOwners(owner);
				}
				const deferredNativeAcceptance = capture !== null && acceptNativeCapture(capture, owner);
				if (HOOK_CELLS_USED && transaction.cells !== null) commitHookCells(transaction.cells);
				// Values dropped rounds created were for work that has now committed.
				if (
					TRANSITION_ROOT_DRIVER &&
					transaction.batches !== null &&
					(TRANSITION_HOLDERS === null || TRANSITION_HOLDERS.size === 0)
				)
					TRANSITION_HARVEST = TRANSITION_CELL_HARVEST = null;
				// The mutation phase precedes the incoming ref/layout publication.
				let acceptedGeneration = owner.generation;
				const ops = transaction.ops;
				// A ref a commit op queues joins the render's at the op's place.
				const refsAt = REF_ATTACH_DRIVER ? refAttachQueue.length : 0;
				if (ops.length !== 0) {
					const previousOwner = COMMITTING_OWNER;
					const previousGeneration = COMMITTING_GENERATION;
					// When a cleanup throws, its @catch commits inside the commit that is running.
					// Both stay current, or none.
					const shared = previousOwner === owner && previousGeneration === acceptedGeneration;
					COMMITTING_OWNER = owner;
					COMMITTING_GENERATION = acceptedGeneration;
					try {
						for (let i = 0; i < ops.length; i += 2) {
							if (owner.disposed || owner.generation !== COMMITTING_GENERATION) break;
							const op = ops[i];
							const target = ops[i + 1];
							const bag = BAGS_STAGED ? op === commitQueuedBag : false;
							COMMIT_OP = i;
							try {
								// A commit function's `careful` flag, as bagDone passes it.
								const careful = TRANSITION_JOURNAL
									? true
									: _dispatchDepth !== 0 && CAPTURE_SLOTS.length !== 0;
								if (BAGS_STAGED && bag) {
									// commitQueuedBag, inline.
									const next = target.next;
									next[(target.$ &= BAG_SIZE) + 2](target, next, careful);
								} else op(target, careful);
							} catch (error) {
								// React routes a commit-phase error to the nearest boundary and keeps
								// committing; the failed bag's state was cleared before its first write.
								// A structural entry's cleanups already route their own errors.
								if (!BAGS_STAGED || !bag) throw error;
								if (SIGNAL_COMMIT_RETRY ? !SIGNAL_COMMIT_RETRY(target, error) : true)
									reportEffectError(target.next[target.$ & BAG_SIZE].block, error);
							}
							// While the pool is short, an idle bag returns its cells and holds `C`
							// again: a queued bag's entry always names its staged cells. They go
							// back empty: the pool, or a later bag with fewer cells, would otherwise
							// keep this bag, its DOM and its Scope alive after a removal.
							if (BAGS_STAGED && bag && BAG_POOL.length < 8 && target.$ <= BAG_SIZE) {
								const next = target.next;
								target.next = next[target.$ + 2];
								for (let c = target.$ + 2; c >= 0; c--) next[c] = undefined;
								BAG_POOL.push(next);
							}
						}
						acceptedGeneration = COMMITTING_GENERATION;
					} finally {
						ops.length = 0;
						COMMITTING_OWNER = previousOwner;
						if (!shared) COMMITTING_GENERATION = previousGeneration;
						COMMIT_OP = 0;
						// Everything this commit retired has left the document (retireEventHostTree).
						if (previousOwner === null) retiringHostsSince = 0;
						if (ACTIVITY_SLOTS_USED && transaction.rehides !== null && !owner.disposed) {
							for (const activity of transaction.rehides)
								SCHEDULED_VISIBILITY_DRIVER!.rehide!(activity, true);
						}
					}
				}
				if (REF_ATTACH_DRIVER && NATIVE_READ_PUBLICATIONS)
					NATIVE_READ_PUBLICATIONS.pruneDeferredRefs(owner);
				if (owner.disposed || owner.generation !== acceptedGeneration) {
					if (CAPTURE_DRIVER) CAPTURE_DRIVER.discard(capture);
					continue;
				}
				if (ROOT_SUSPENSE && MISSED.size !== 0)
					// After the flush that newer updates have scheduled.
					queueMicrotask(() => queueMicrotask(requeueMissed));
				const split = REF_ATTACH_DRIVER ? refAttachQueue.length : 0;
				// The ops above can hide content, or attach the refs of content they show.
				if (REF_ATTACH_DRIVER && NATIVE_READ_PUBLICATIONS && capture !== null)
					NATIVE_READ_PUBLICATIONS.replayDeferredRefs(capture, owner);
				if (CAPTURE_DRIVER && capture !== null)
					CAPTURE_DRIVER.splice(capture, deferredNativeAcceptance);
				if (REF_ATTACH_DRIVER && split > refsAt) placeCommitRefs(refsAt, split);
				if (
					PRESENTATION_HYDRATION_DRIVER &&
					owner.bindingLeases !== undefined &&
					owner.bindingLeases.size > 0
				) {
					// A successful replacement may remove a still-dormant leased view.
					PRESENTATION_HYDRATION_DRIVER.retireDetachedBindingLeases(owner);
				}
			} finally {
				if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
					__profileRootExit();
				// Committed or dropped, its queue is empty: the owner's next transaction
				// reuses it rather than allocating one.
				if (transaction.ops.length === 0 && owner.transaction !== transaction)
					owner.spareOps = transaction.ops;
			}
		}
	} finally {
		if (promoting) endNativeBatch(signals);
	}
	if (renderSlice) landRenderSliceWrites(renderSlice);
}
/** True while the wrapped drain (the update callback's flushWork) runs. */
export let VT_DRAIN = false;

/**
 * Transition types staged by addTransitionType() for the CURRENT transition
 * batch — captured (and reset) by the flush that commits the batch, whether
 * wrapped (vtFlush hands them to class resolution + callbacks) or not.
 */
let VT_PENDING_TYPES: string[] = [];

export function vtScheduleQueuedWork(): void {
	if ((QUEUE.length > 0 || ROOT_RENDER_TRANSACTIONS.length > 0) && !scheduled) {
		scheduled = true;
		queueMicrotask(flush);
	}
}

// An Action cue alone, even one that keeps transition priority, publishes
// before native capture. Only this optional capability owns it.
export let VT_ACTION_CUE = false;

/** Install the concrete driver only when a ViewTransition-facing API survives. */
export function ensureViewTransitionDriver(): ViewTransitionDriver {
	if (VIEW_TRANSITION_DRIVER) return VIEW_TRANSITION_DRIVER;
	// A held commit drops when its root is replaced or unmounted meanwhile.
	installRootSuspense();
	installFocusPreservation();
	const driver: ViewTransitionDriver = {
		addType(type) {
			if (VT_PENDING_TYPES.indexOf(type) === -1) VT_PENDING_TYPES.push(type);
		},
		routeFlush() {
			// A previous commit's passives can add urgent work or another owner.
			// Choose priority and affected native handles only after they run.
			if (VT_CAPTURE === null && QUEUE.length > 0 && !vtDrainPassivesBeforeCapture()) {
				vtInterrupt();
				return false;
			}
			if (VT_CAPTURE !== null) {
				if (
					(DEFERRED_LAYOUT_DRIVER && DEFERRED_LAYOUT_DRIVER.holdsPendingQueue()) ||
					queueAllTransition()
				)
					return true;
				if (QUEUE.length > 0 || ROOT_RENDER_TRANSACTIONS.length > 0) vtInterruptPreparing();
				return false;
			}
			if (!vtHasActiveHandles()) {
				if (!vtWouldWrap()) return false;
				vtFlush();
				return true;
			}
			// A flush with nothing to render mutates nothing an animation captured.
			if (QUEUE.length === 0 && ROOT_RENDER_TRANSACTIONS.length === 0) return false;
			const owners = vtQueuedOwners();
			const handles = vtActiveHandles(owners);
			if (handles.size > 0) {
				if (queueAllTransition()) return vtWaitForHandles(handles, owners);
				vtInterruptPreparing(owners);
				return false;
			}
			if (!vtWouldWrap()) return false;
			vtFlush();
			return true;
		},
		markActionCue() {
			if (!syncFlush && !inFlush) VT_ACTION_CUE = true;
		},
		endCue() {
			VT_ACTION_CUE = false;
		},
		shouldClearTypesAfterFlush() {
			VT_ACTION_CUE = false;
			if (VT_PENDING_TYPES.length === 0) return false;
			for (let i = 0; i < QUEUE.length; i++) {
				// A pending cue leaves the types for its transition's task.
				if (QUEUE[i].pendingMode === 'transition' && !queuedTransitionCue(QUEUE[i])) return true;
			}
			return false;
		},
		clearTypes() {
			VT_PENDING_TYPES = [];
		},
		interrupt: vtInterruptPreparing,
		refreshPendingOwner(owner) {
			const transaction = owner.transaction;
			if (transaction !== null && transaction.heldGeneration !== undefined)
				transaction.heldGeneration = owner.generation;
		},
		wouldWrap: vtWouldWrap,
		wrapResume(work, getBlocks) {
			if (inFlush || VT_DRAIN || (hydrating && CURSOR !== null) || typeof document === 'undefined')
				return false;
			// A resume commits pending render work in its layout drain too. Flush
			// the previous commit's passives before choosing either owners or waits,
			// then include every sibling update those passives scheduled. Transitions
			// waiting for their task join the commit that drains here, so one view
			// transition captures them; they are adopted only by a drain that runs.
			const passivesSettled = vtDrainPassivesBeforeCapture();
			const capture = VT_CAPTURE;
			const resumed = getBlocks?.() ?? [];
			const queued = TRANSITION_QUEUE.length === 0 ? QUEUE : QUEUE.concat(TRANSITION_QUEUE);
			const blocks = queued.length === 0 ? resumed : [...new Set([...resumed, ...queued])];
			const owners = vtQueuedOwners(blocks);
			if (!passivesSettled || (QUEUE.length > 0 && !queueAllTransition())) {
				// An urgent sibling keeps its priority. A still-open passive cascade
				// can touch further owners, so only that fallback interrupts all scopes.
				if (passivesSettled) vtInterruptPreparing(owners);
				else vtInterrupt();
				adoptTransitionQueue(true);
				work();
				flushWork();
				return true;
			}
			const handles = vtActiveHandles(owners);
			if (capture !== null || handles.size > 0) {
				vtWaitForHandles(handles, owners);
				const resume = (): void => {
					if (!driver.wrapResume(work, getBlocks)) work();
				};
				const waits: Promise<void>[] = [];
				if (capture !== null) waits.push(capture.ready);
				for (const handle of handles) waits.push(handle.finished);
				Promise.allSettled(waits).then(resume);
				return true;
			}
			if (!vtNativeAvailable(owners)) return false;
			vtFlush(
				() => {
					adoptTransitionQueue(true);
					work();
					if (QUEUE.length > 0 || ROOT_RENDER_TRANSACTIONS.length > 0) flushWork();
				},
				owners,
				blocks,
			);
			return true;
		},
		unregister(block) {
			if (block.rare !== null && block.rare.vt !== null) {
				if (VT_SCOPE_DRIVER) VT_SCOPE_DRIVER.release(block);
				VT_REGISTRY.delete(block);
			}
		},
		markDirty() {
			if (VT_DRAIN) vtMarkDirtyFromCurrentBlock();
		},
		queueAllTransition,
		renderBoundary(block, props) {
			const rare = blockRare(block);
			if (TRANSITION_JOURNAL) journalRootProperty(rare, 'vt', rare.vt);
			if (rare.vt === null) {
				// Visibility snapshots decide activation: retained Activity boundaries
				// can enter/exit without changing this mounted-boundary registration.
				rare.vt = props;
				VT_REGISTRY.add(block);
			} else {
				rare.vt = props;
			}
		},
	};
	VIEW_TRANSITION_DRIVER = driver;
	return driver;
}

export function tickTransitionCount(delta: number): void {
	TRANSITION_PENDING_COUNT += delta;
	if (TRANSITION_PENDING_COUNT < 0) TRANSITION_PENDING_COUNT = 0;
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		__devtoolsSetTransitionCount(TRANSITION_PENDING_COUNT);
}
// Commit actions that must run after the callback bodies above publish. Activity
// uses this for visible→hidden deactivation+DOM hiding so its cleanup sees the
// fresh body while the range is still connected. Actions share the render/WIP
// transaction below, so an aborted enclosing render drops them. An inline catch
// can return a report for this commit's post-layout phase, after its refs connect.
export type EffectEventCommitAction = () => InlineCaughtErrorReport | void;
export const refAttachQueue: RefAttach[] = [];
// A Fragment can re-point its ref during a render-phase replay before the mount
// commit drains. Preserve that existing live-read contract with a shared callback
// trampoline. The common drain does not need to identify Fragment instances, and
// they do not allocate a getter closure.
export function attachLiveFragmentRef(instance: FragmentInstance): void {
	// Portal slots mount after the fragment binding but before commit. Publish all
	// logically owned child handles before handing the instance to its callback.
	instance._reapply();
	attachRef(instance._currentRef, instance, undefined, instance._ownerBlock);
}

/** @internal Preserve the owning renderer's scheduler without racing a staged commit. */
export function scheduleRenderCleanup(
	schedule: (callback: () => void) => void,
	receiver: unknown,
	cleanup: () => void,
	onDiscard?: () => void,
): void {
	if (ROOT_RENDER_TRANSACTION !== null) installCapture();
	if (WIP_CAPTURE === null) {
		schedule.call(receiver, cleanup);
	} else {
		(WIP_CAPTURE.renderCleanups ??= []).push((discarded) => {
			// Release abandoned cross-renderer ownership before a native wakeable
			// can retry, even when the other renderer delays its own abort work.
			try {
				if (discarded) onDiscard?.();
			} finally {
				schedule.call(receiver, cleanup);
			}
		});
	}
}

// Live fragment refs need a commit-time child diff even before a listener or
// observer is installed: each current first-level host child exposes its owning
// FragmentInstances through `reactFragments`. Apps without fragment refs keep
// the same single-size-check commit fast path.
export const activeFragments = new Set<FragmentInstance>();

function reapplyFragmentBindings(): void {
	if (activeFragments.size === 0) return;
	for (const fi of activeFragments) fi._reapply();
}

// ─────────────────────────────────────────────────────────────────────────────
// React-parity act() environment flag.
//
// `IS_OCTANE_ACT_ENVIRONMENT` is the opt-in dev signal that scheduler updates
// happening outside `act(...)` should be reported. Test setups flip it on once
// (mirrors React's IS_REACT_ACT_ENVIRONMENT). `actScopeDepth` counts how deep
// we are inside an active `act()` call; non-zero suppresses the warning.
// `syncFlush` (set by flushSync) also suppresses — code inside flushSync is by
// definition handling its own scheduling.
// ─────────────────────────────────────────────────────────────────────────────
let IS_OCTANE_ACT_ENVIRONMENT = false;
export let actScopeDepth = 0;
// Active callback transactions are distinct from the asynchronous drain of an
// already-returned synchronous act call. Only the former batch nested helpers.
let actCallbackDepth = 0;
let asyncActCallbackDepth = 0;
let actErrors: unknown[] | null = null;

/** Whether a testing helper is executing within an active act callback. */
export function isInActScope(): boolean {
	return actCallbackDepth !== 0 || asyncActCallbackDepth !== 0;
}

/**
 * Test-environment opt-in. When true, scheduleRender() calls that happen
 * outside a flushSync or an act() callback emit a console.error mirroring
 * React's "An update to X was not wrapped in act(...)" message. Default
 * false so production / non-test code never warns.
 */
export function setIsOctaneActEnvironment(value: boolean): void {
	IS_OCTANE_ACT_ENVIRONMENT = value;
}

function isActEnvironment(): boolean {
	return (
		IS_OCTANE_ACT_ENVIRONMENT ||
		(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean })
			.IS_REACT_ACT_ENVIRONMENT === true
	);
}

const NESTED_UPDATE_LIMIT = 50;
const ACT_DRAIN_LIMIT = NESTED_UPDATE_LIMIT + 50;
let UPDATE_CHAIN_ID = 0;
// The synchronous-callback budget (BlockRare.updateCount) has its own chain.
// It restarts with every user update chain and after any outermost commit when
// no synchronous-callback update was scheduled since the previous one. That is
// React's rule: commitRootImpl resets nestedUpdateCount when a commit leaves no
// sync work. The flag also sees a passive effect's own flushSync update, which
// lands between outermost commits. Each passive-driven commit therefore gets a
// fresh budget, while UPDATE_CHAIN_ID keeps the passive warning counting the
// whole cascade.
let NESTED_UPDATE_CHAIN_ID = 0;
let NESTED_UPDATE_SCHEDULED = false;
// Passive effects drained before a render join it, so a passive cascade that
// re-measures in a layout effect would spend one sync update per step on the
// same chain. When a block exhausts its budget while passive effects wait, they
// are held for this chain (see scheduleRender) until a commit settles without them.
let HELD_PASSIVE_CHAIN = -1;
let PASSIVE_UPDATE_COUNTS: WeakMap<Block, { chain: number; count: number }> | null = null;

function warnPassiveUpdateDepth(): void {
	console.error(
		'Maximum update depth exceeded. Check the dependencies of effects that schedule state updates.',
	);
}

function countPassiveUpdate(block: Block): void {
	if (process.env.NODE_ENV === 'production') return;
	const counts = (PASSIVE_UPDATE_COUNTS ??= new WeakMap());
	let state = counts.get(block);
	if (state === undefined || state.chain !== UPDATE_CHAIN_ID) {
		state = { chain: UPDATE_CHAIN_ID, count: 0 };
		counts.set(block, state);
	}
	if (++state.count === NESTED_UPDATE_LIMIT + 1) warnPassiveUpdateDepth();
}

function settleNestedUpdateChain(): void {
	// A hold that ends in a settled commit proves the exhausted budget was spent
	// by a passive cascade riding along with each re-measure. React warns about
	// that cascade without throwing, and so does Octane.
	if (process.env.NODE_ENV !== 'production' && HELD_PASSIVE_CHAIN === NESTED_UPDATE_CHAIN_ID)
		warnPassiveUpdateDepth();
	NESTED_UPDATE_CHAIN_ID++;
}

export class MaximumUpdateDepthError extends Error {
	declare report?: typeof reportListenerError;
}

// Keep attribution and default reporting specific to the failing update chain.
let UPDATE_DEPTH_CAUSES: WeakMap<
	Block,
	{ chain: number; message: string; report?: typeof reportListenerError }
> | null = null;

export function maximumUpdateDepthError(block?: Block): Error {
	const rare = block?.rare;
	// Error ignores options that aren't an object, such as a plain `true`.
	const error = new MaximumUpdateDepthError(
		formatClientError(1),
		rare?.updateError as ErrorOptions,
	);
	if (rare) {
		// A render that is dropped hasn't shown this error.
		journalRootProperty(rare, 'updateError', rare.updateError);
		rare.updateError = false;
	}
	if ((process.env.NODE_ENV !== 'production' || LAYOUT_SNAPSHOT_DRIVER) && block !== undefined) {
		const cause = UPDATE_DEPTH_CAUSES?.get(block);
		if (cause !== undefined) {
			UPDATE_DEPTH_CAUSES!.delete(block);
			if (cause.chain === block.rare?.updateChain) {
				if (process.env.NODE_ENV !== 'production') error.message += ` ${cause.message}`;
				if (cause.report) error.report = cause.report;
			}
		}
	}
	return error;
}

/** Spend one commit-callback update from the block's nested-update budget. */
function countNestedUpdate(block: Block, flushed: boolean | undefined): void {
	const rare = blockRare(block);
	if (rare.updateChain !== NESTED_UPDATE_CHAIN_ID) {
		rare.updateChain = NESTED_UPDATE_CHAIN_ID;
		rare.updateCount = 0;
	}
	if (++rare.updateCount > NESTED_UPDATE_LIMIT) {
		exhaustNestedUpdates(block, rare.updateCount);
		if (process.env.NODE_ENV !== 'production' && flushed && rare.updateError)
			attributeSignalUpdateDepth(block);
	}
}

function exhaustNestedUpdates(block: Block, count: number): void {
	// Exhausted while passive effects wait to join the next render: hold
	// them so that render carries only this budget's updates. A passive
	// cascade re-measuring once per step settles, and its commit starts a
	// fresh chain. A real loop schedules again and throws below. Only an
	// outermost commit can settle the chain and release the hold, so work
	// driven from a passive effect (flushSync there) keeps the plain error.
	if (
		count === NESTED_UPDATE_LIMIT + 1 &&
		EFFECT_COMMIT_DEPTH <= 1 &&
		CURRENT_EFFECT_PHASE !== PASSIVE &&
		PASSIVE_EFFECTS &&
		(effectQueues[PASSIVE].length > 0 || pendingPassiveUnmounts.length > 0)
	) {
		HELD_PASSIVE_CHAIN = NESTED_UPDATE_CHAIN_ID;
	} else {
		HELD_PASSIVE_CHAIN = -1;
		blockRare(block).updateError = true;
	}
}

function attributeSignalUpdateDepth(block: Block): void {
	const source = componentSourceLoc(block.body);
	(UPDATE_DEPTH_CAUSES ??= new WeakMap()).set(block, {
		chain: block.rare?.updateChain ?? -1,
		message:
			`Signals read by ${componentName(block)}${source ? ` (${source})` : ''} changed every time ` +
			'its render was accepted. A component-local derived$ or query$ runs again on every render ' +
			'when it captures a value created during render, such as an inline object or function, and ' +
			'a result that never compares equal, such as a new object or error, notifies its readers ' +
			'again. Create the captured value outside the component or keep it stable across renders.',
	});
}

let CROSS_RENDER_WARNINGS: WeakMap<ComponentBody, WeakSet<ComponentBody>> | null = null;

export function componentName(block: Block): string {
	let body = block.body as ComponentBody & { displayName?: string };
	// A displayName assigned to the public wrapper is user-authored and wins
	// over the wrapped body's fallback name.
	if (body.displayName) return body.displayName;
	// The dev compiler installs an identity-stable HMR wrapper around exported
	// components. Diagnostics should name the authored body it delegates to, not
	// the generated `wrapper` implementation.
	const hmr = (body as any)[HMR] as HmrMeta | undefined;
	if (hmr !== undefined) body = hmr.fn as typeof body;
	return body.displayName || body.name || 'Unknown';
}

/**
 * DEV and profile builds: the body that each hookless child's scope, and its
 * LiteBlockImpl stand-in, renders (componentSlotLite).
 */
export const LITE_BODIES: WeakMap<Scope, ComponentBody> | null =
	process.env.NODE_ENV === 'production' &&
	!(typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		? null
		: /* @__PURE__ */ new WeakMap();

/**
 * DEV and profile builds, for devtools sourceFor(), long-task warnings and
 * profiler timings: the components enclosing `scope`, innermost first, at most
 * `max` of them, each with its dev-compiled `__oct_src` declaration site.
 * Control-flow arms and portals are skipped: only root and component blocks
 * and hookless child scopes render a component body. A component's element
 * children compile to a body that renders inside the component receiving
 * them; the chain marks it `children`, located at the element that passes
 * them, and does not count it toward `max`.
 */
export function sourceComponents(
	scope: unknown,
	max = Infinity,
): Array<{ name: string; loc: unknown; children?: true }> {
	const chain: Array<{ name: string; loc: unknown; children?: true }> = [];
	for (let s = scope as Scope | null, found = 0; s != null && found < max;) {
		const block = s as Partial<Block>;
		const body =
			LITE_BODIES?.get(s) ??
			(block.kind === 'root' || block.kind === 'dynamic' ? block.body : undefined);
		if (body !== undefined) {
			let loc: unknown;
			let name = 'Unknown';
			let children = false;
			try {
				loc = (body as any).__oct_src ?? (body as any)[HMR]?.fn.__oct_src;
				children = (body as any)[CHILDREN_BLOCK_TAG] === true;
			} catch {
				// A user proxy/getter must not break a devtools lookup.
			}
			try {
				name = componentName({ body } as Block);
			} catch {
				// Nor a throwing displayName getter, which a hydration report reads too.
			}
			if (children) chain.push({ name, loc, children });
			else {
				chain.push({ name, loc });
				found++;
			}
		}
		s = s.parent ?? block.parentBlock ?? null;
	}
	return chain;
}

function warnCrossComponentRenderUpdate(target: Block, source: Block): void {
	if (process.env.NODE_ENV === 'production') return;
	// A hookless child renders in its parent's block, under its own scope.
	const lite =
		CURRENT_SCOPE !== null && CURRENT_SCOPE !== source
			? LITE_BODIES!.get(CURRENT_SCOPE)
			: undefined;
	const body = lite ?? source.body;
	const warnings = (CROSS_RENDER_WARNINGS ??= new WeakMap());
	let sources = warnings.get(target.body);
	if (sources === undefined) warnings.set(target.body, (sources = new WeakSet()));
	if (sources.has(body)) return;
	sources.add(body);
	console.error(
		`Cannot update a component (\`${componentName(target)}\`) while rendering a different component ` +
			`(\`${componentName(lite === undefined ? source : ({ body } as Block))}\`). ` +
			'Move the update out of the rendering component body.',
	);
}

/**
 * `flushed`: a signal notification delivered during a flush (see scheduleNativeRead).
 * `cue`: useTransition or useActionState raising isPending, or useOptimistic
 * showing a value. These renders are the transition's in-flight surface, which
 * React renders in an urgent lane: they keep the microtask flush and render at
 * urgent priority there (splitTransitionCue), so they commit before the
 * transition work they announce, over its committed state. That work keeps its
 * task even when it belongs to the cue's own block (upgradeTransitionBlock).
 * `background`: a native producer refresh shares task admission without
 * changing its existing render/Suspense priority.
 */
export function scheduleRender(
	block: Block,
	flushed?: boolean,
	cue?: boolean,
	background?: boolean,
): void {
	if (block.disposed) return;
	if (process.env.NODE_ENV !== 'production' && CURRENT_EFFECT_PHASE === INSERTION) {
		console.error(
			'useInsertionEffect must not schedule state updates. Move this work to a layout or passive effect.',
		);
	}
	// Test-env warning: a state update happened with no flushSync or act()
	// scope around it. The test will likely assert on stale DOM and fail
	// confusingly; surface the cause directly.
	if (
		process.env.NODE_ENV !== 'production' &&
		isActEnvironment() &&
		actScopeDepth === 0 &&
		!syncFlush
	) {
		// eslint-disable-next-line no-console
		console.error(
			`An update to ${componentName(block)} was not wrapped in act(...).\n\n` +
				'When testing, code that causes state updates should be wrapped into act(...):\n\n' +
				'  act(() => {\n' +
				'    /* fire events that update state */\n' +
				'  });\n' +
				'  /* assert on the output */\n\n' +
				"This ensures you're testing the behavior the user would see in the browser.",
		);
	}
	// Capture the caller's priority — setters inside startTransition() see
	// TRANSITION_DEPTH > 0 and tag the render as 'transition'. An urgent setter
	// arriving for a block already queued at 'transition' upgrades it.
	// A RENDER-PHASE self-update (setState while this block's own body is on the
	// stack — CURRENT_BLOCK is only non-null inside renderBlock) inherits the
	// in-progress render's priority AND deferred bit instead of defaulting to
	// urgent. React parity: render-phase updates render in the current pass's
	// lanes, so a transition render that syncs state from props replays at
	// transition priority (and useDeferredValue in the replay doesn't defer) —
	// per ReactDeferredValue-test.js:232.
	const renderPhaseSelf = CURRENT_BLOCK === block;
	// A deletion is discovered while reconciling the deleting parent's output, so
	// CURRENT_BLOCK still names that parent while the removed subtree's destroys and
	// cleanups run (the same reason Effect Events are permitted from them). Those
	// are mutation-phase callbacks — React runs them in commitDeletionEffects — so
	// an update they schedule for a surviving component is legal, not a render-phase
	// cross-component update.
	// A hookless child renders inside its parent's block (componentSlotLite), with
	// its own scope: a parent setter it calls is another component's update too.
	const renderPhaseOther =
		CURRENT_BLOCK !== null &&
		(!renderPhaseSelf || CURRENT_SCOPE !== block) &&
		TRANSITION_HOOK_PUBLISH_DEPTH === 0 &&
		EFFECT_EVENT_LIFECYCLE_DEPTH === 0;
	if (renderPhaseOther) {
		block.crossRenderUpdate = true;
		warnCrossComponentRenderUpdate(block, CURRENT_BLOCK!);
	}
	// Ordinary updates should not pay for Action caller classification.
	const mode: 'urgent' | 'transition' =
		(TRANSITION_ROOT_DRIVER &&
			(TRANSITION_DEPTH > 0 || ASYNC_TRANSITION_COUNT > 0) &&
			isTransitionUpdateContext()) ||
		(renderPhaseSelf && block.currentRenderMode === 'transition')
			? 'transition'
			: 'urgent';
	if (CLIENT_CACHE_DRIVER && CURRENT_BLOCK === null && block.idState.renderOwner)
		CLIENT_CACHE_DRIVER.schedule(block.idState.renderOwner);
	const deferred = DEFERRED_SPAWN || (renderPhaseSelf && block.currentRenderDeferred);
	if (DEFERRED_LAYOUT_DRIVER) DEFERRED_LAYOUT_DRIVER.schedulePending(block);
	if (block.pending) {
		// A coalesced hook or store update still needs the body.
		if (SIGNAL_SCOPE_DERIVED_USED && block.renderStatus === RENDER_CHECK_READS)
			block.renderStatus = RENDER_INVALID;
		if (TRANSITION_ROOT_DRIVER && !background && TRANSITION_QUEUE.length !== 0)
			TRANSITION_TASK_DRIVER!.upgrade(block, mode, cue);
		if (mode === 'urgent') {
			block.pendingMode = 'urgent';
			block.pendingDeferred = false;
		}
		return;
	}
	if (PASSIVE_EFFECTS && CURRENT_EFFECT_PHASE === PASSIVE && (!syncFlush || inFlush)) {
		// Passive cascades yield between commits. Warn in development, but let a
		// finite chain converge; synchronous callbacks retain the hard loop guard.
		// A flushSync drain that runs pending passives before its render (inFlush)
		// does not make their updates synchronous, as in React. A flushSync that a
		// passive effect calls from a post-paint or act() drain still does: its
		// callback runs before inFlush is set.
		countPassiveUpdate(block);
	} else if (flushed || inNestedUpdateCallback()) {
		NESTED_UPDATE_SCHEDULED = true;
		countNestedUpdate(block, flushed);
	} else if (CURRENT_BLOCK === null) {
		// A user/root update starts a new chain. This prevents fifty unrelated
		// events, roots, or wide-batch members from sharing the recursion budget
		// while preserving the count across scheduler drains for callback-scheduled
		// work. Updates scheduled while rendering inherit the active chain: otherwise an
		// effect -> render-phase update -> effect cycle could reset its budget on
		// every pass. Pure render-phase loops retain the separate drain guard below.
		// The block's recorded chain predates the new id, so its next commit
		// callback update restarts the count; clear any pending error now. A Block
		// without the record already reads as a fresh chain.
		UPDATE_CHAIN_ID++;
		++NESTED_UPDATE_CHAIN_ID;
		if (block.rare !== null) {
			block.rare.updateCount = 0;
			block.rare.updateError = false;
		}
	}
	block.pending = true;
	block.pendingMode = mode;
	block.pendingDeferred = deferred;
	if (
		(background || mode === 'transition') &&
		TRANSITION_TASK_DRIVER &&
		TRANSITION_TASK_DRIVER.queue(block, cue)
	)
		return;
	QUEUE.push(block);
	if (syncFlush) return;
	if (!scheduled) {
		scheduled = true;
		queueMicrotask(flush);
		if (STORE_SYNC_ENABLED) {
			const event = typeof window === 'undefined' ? undefined : window.event;
			if (event !== undefined && DISCRETE_EVENTS.has(event.type)) DISCRETE_FLUSH = true;
		}
	}
}

/** Schedule an urgent update independently of any ambient Action. */
export function scheduleUrgentRender(block: Block): void {
	runUrgent(scheduleRender, block);
}

/**
 * @internal Run `fn(arg)` outside any ambient or async transition, so the
 * updates it schedules are urgent: an external store's notification, like
 * useSyncExternalStore's, is never held by the transition that caused it.
 */
export function runUrgent<A>(fn: (arg: A) => void, arg: A): void {
	const depth = TRANSITION_DEPTH;
	const asyncCount = ASYNC_TRANSITION_COUNT;
	TRANSITION_DEPTH = 0;
	ASYNC_TRANSITION_COUNT = 0;
	try {
		fn(arg);
	} finally {
		TRANSITION_DEPTH = depth;
		ASYNC_TRANSITION_COUNT = asyncCount;
	}
}

/**
 * An urgent update or a pending cue queues a waiting block on the microtask
 * flush, which renders it over its committed cells and keeps its transition
 * render for the task, in whichever order the two arrive (renderTransitionCue).
 * The urgent render therefore commits the previous transition state, as React
 * renders urgent lanes before the transition lane (#3221).
 */
export function upgradeTransitionBlock(
	block: Block,
	mode: 'urgent' | 'transition',
	cue?: boolean,
): void {
	// flushSync adopts the whole queue itself. Its drain can give work back.
	if (syncFlush && !inFlush) return;
	if (mode === 'transition' && !inFlush && CURRENT_BLOCK === null && !TRANSITION_TASK_ACTIVE) {
		// Outside a flush a transition-priority block is queued in exactly one
		// place, or in both once its cue and its transition work are split.
		const waiting = TRANSITION_QUEUE.indexOf(block) !== -1;
		if (cue) {
			if (!waiting || QUEUE.indexOf(block) !== -1) return;
			QUEUE.push(block);
			if (!scheduled) {
				scheduled = true;
				queueMicrotask(flush);
			}
		} else if (!waiting) {
			// The work waits for the task even when an urgent update queued the
			// block first: the drain decides whether to render the two apart.
			TRANSITION_QUEUE.push(block);
			scheduleTransitionTask();
		}
		return;
	}
	if (mode !== 'urgent' && !cue) return;
	if (TRANSITION_QUEUE.indexOf(block) === -1) return;
	// The block stays waiting: the drain renders the urgent update over its
	// committed cells and leaves the transition work for the task, or takes the
	// work over when the two cannot be split (splitTransitionCue).
	QUEUE.push(block);
	if (!scheduled && !syncFlush) {
		scheduled = true;
		queueMicrotask(flush);
		markDiscreteFlush();
	}
}

export function scheduleTransitionTask(): void {
	if (transitionTask !== 0) return;
	const id = (transitionTask = ++transitionTaskIds);
	postHostTask(() => {
		if (transitionTask !== id) return;
		transitionTask = 0;
		TRANSITION_TASK_ACTIVE = true;
		try {
			if (
				ROOT_SUSPENSE &&
				TRANSITION_ROOT_DRIVER &&
				(WOKEN_TRANSITION_HOLDERS || RETRIED_TRANSITION_BATCHES || RETRIED_ROOT_REQUESTS)
			)
				retryWokenTransitions();
			adoptTransitionQueue(true);
			flush();
		} finally {
			TRANSITION_TASK_ACTIVE = false;
		}
	});
}

/**
 * Move waiting transition renders onto the flush about to run. A flush that
 * drains them (`drain`: the task, flushSync, act(), and the discrete-event and
 * view-transition flushes) also arms their completions. An urgent flush that
 * only takes them over leaves those completions a task of their own, as React
 * keeps `setPending(false)` in the transition lane.
 */
export function adoptTransitionQueue(drain?: boolean): void {
	transitionTask = 0;
	for (let i = 0; i < TRANSITION_QUEUE.length; i++) QUEUE.push(TRANSITION_QUEUE[i]);
	TRANSITION_QUEUE.length = 0;
	// Rendered-cue marks only matter while their blocks wait; release the blocks.
	RENDERED_CUES.length = 0;
	if (TRANSITION_ROOT_DRIVER && TRANSITION_FALLS.length !== 0) {
		if (drain === true) TRANSITION_ROOT_DRIVER.armFalls();
		else scheduleTransitionTask();
	}
	// Woken holds retry in a task of their own, after this drain's commit.
	if (
		ROOT_SUSPENSE &&
		TRANSITION_ROOT_DRIVER &&
		(WOKEN_TRANSITION_HOLDERS || RETRIED_TRANSITION_BATCHES || RETRIED_ROOT_REQUESTS)
	)
		scheduleTransitionTask();
}

/**
 * Settle the armed completions once the drain's renders have decided their
 * holds (drainQueue), returning whether that queued more renders. A hook whose
 * block rendered nothing in the drain publishes its falling edge here, and that
 * render joins the same commit (renderTransitionFall). A root that suspended
 * discards the drain's renders in it, including a falling edge already shown
 * and any this would queue, so such a completion waits for the next task.
 */
export function settleTransitionFalls(): boolean {
	const armed = ARMED_TRANSITION_FALLS;
	if (armed.length === 0) return false;
	const from = QUEUE.length;
	for (let i = 0; i < armed.length; i += 2) {
		const batch = armed[i] as TransitionActionBatch;
		const submit = armed[i + 1] as SubmitDispatchRec | null | undefined;
		if (TRANSITION_HOOK_DRIVER && batch.falling) {
			if (discardsTransitionFall(batch)) {
				TRANSITION_HOOK_DRIVER.cancelFall(batch);
				TRANSITION_FALLS.push(batch, submit);
				scheduleTransitionTask();
				continue;
			}
			batch.falling = false;
		}
		if (submit !== undefined) {
			tickTransitionCount(-1);
			if (SUBMIT_DISPATCH_DRIVER && submit !== null) SUBMIT_DISPATCH_DRIVER.settle(submit);
			if (FORM_RESET_DRIVER) FORM_RESET_DRIVER();
		}
		batch.workComplete = true;
		// The falling edge is transition work: if its render suspends, it holds.
		TRANSITION_DEPTH++;
		finishTransitionHookBatch(batch);
		TRANSITION_DEPTH--;
	}
	armed.length = 0;
	TRANSITION_FALL_DRAIN = DRAIN_ID;
	TRANSITION_FALL_FROM = from;
	return QUEUE.length !== from;
}

/** Whether a suspended root discarded this drain's renders of a hook of the batch. */
function discardsTransitionFall(batch: TransitionActionBatch): boolean {
	return (
		batch.hook!.block.idState.renderOwner?.transaction?.aborted === true ||
		batch.hooks?.some((hook) => hook.block.idState.renderOwner?.transaction?.aborted === true) ===
			true
	);
}

// Monotonic id per drainQueue pass, paired with Block.drainStamp/drainRenders
// for the render-phase-update loop guard. 25 matches React's cap.
export let DRAIN_ID = 0;
export const RENDER_PHASE_UPDATE_LIMIT = 25;
export const RENDERED_CUES: Block[] = [];

function belongsToBlockTree(block: Block, root: Block): boolean {
	for (let current: Block | null = block; current !== null; current = current.parentBlock) {
		if (current === root) return true;
	}
	return false;
}

/**
 * Hydration is one synchronous commit. A render-phase state update must therefore
 * replay before adoption finishes; otherwise the first attempt compares its
 * throwaway value against converged server HTML and publishes a false mismatch.
 * Drain only this root's queued descendants, leaving pre-existing work for other
 * roots in the ordinary scheduler queue.
 *
 * Under `holdCrossRenderUpdates` (hydration), an update that a render
 * scheduled for another component (crossRenderUpdate) stays queued too. The
 * server ignores such an update, so its HTML shows the state before it, as
 * React's does, and React applies it only after the hydration it interrupted
 * commits: replaying it here would hydrate the updated output against server
 * DOM that never rendered it.
 */
export function drainHydrationRenderPhaseUpdates(
	root: Block,
	holdCrossRenderUpdates = false,
): void {
	let renders: Map<Block, number> | null = null;
	let read = 0;
	let write = 0;
	let reindexEpoch = QUEUE_REINDEX_EPOCH;
	try {
		// Partition in place while reading the live length: target renders can
		// append more target (or foreign) work, which belongs to this same pass.
		while (read < QUEUE.length) {
			const block = QUEUE[read++];
			if (!belongsToBlockTree(block, root) || (holdCrossRenderUpdates && block.crossRenderUpdate)) {
				QUEUE[write++] = block;
				continue;
			}
			if ((!block.pending && !block.rare?.updateError) || block.disposed) continue;
			try {
				if (block.rare?.updateError) throw maximumUpdateDepthError(block);

				const seen = (renders ??= new Map()).get(block) ?? 0;
				const crossRenderUpdate = block.crossRenderUpdate;
				if (seen >= (crossRenderUpdate ? NESTED_UPDATE_LIMIT : RENDER_PHASE_UPDATE_LIMIT)) {
					throw crossRenderUpdate ? maximumUpdateDepthError() : new Error(formatClientError(9));
				}
				renders.set(block, seen + 1);
				block.crossRenderUpdate = false;
				renderBlock(block);
			} catch (error) {
				handleRenderError(block, error);
			}
			// User render code can synchronously enter another hydration or flushSync.
			// Its dense queue layout supersedes every cursor from this traversal.
			if (reindexEpoch !== QUEUE_REINDEX_EPOCH) {
				reindexEpoch = QUEUE_REINDEX_EPOCH;
				read = 0;
				write = 0;
			}
		}
	} finally {
		if (reindexEpoch === QUEUE_REINDEX_EPOCH) {
			// If rendering aborts, keep the unread suffix after the foreign entries
			// already retained. Both groups preserve their original relative order.
			while (read < QUEUE.length) {
				QUEUE[write++] = QUEUE[read++];
			}
			QUEUE.length = write;
			QUEUE_REINDEX_EPOCH++;
		}
	}
}

// Order a render wave so each queued ancestor renders before its queued
// descendants, where its cascade can consume or remove their standalone
// updates, while unrelated blocks keep their queue order. Rendering every
// shallower block first instead would move a deeper block behind later
// unrelated ones, and the commit runs the refs and effects of disjoint subtrees
// in render order (comparePostOrder), so siblings at different depths would
// commit out of tree order. No user code runs during this sort. Negative drain
// stamps temporarily reuse the loop-guard fields: a queued block holds -1 until
// it is placed, and any other real block on a walked path holds 0, meaning no
// unplaced queued ancestor remains above it. The positive drain id resets both
// before a block executes. Two walks over each unknown path avoid allocating a
// path stack or collections.
function sortRenderWave(wave: Block[], drainId: number): Block[] {
	const stamp = -drainId;
	for (let i = 0; i < wave.length; i++) {
		wave[i].drainStamp = stamp;
		wave[i].drainRenders = -1;
	}
	let next = 0;
	for (let i = 0; i < wave.length; i++) {
		const start = wave[i];
		if (start.drainRenders !== -1) continue;
		let above = 0;
		let current = start.parentBlock;
		while (current !== null && (current.drainStamp !== stamp || current.drainRenders === -1)) {
			if (current.drainStamp === stamp) above++;
			current = current.parentBlock;
		}
		// Place those ancestors outermost first, then `start`.
		let position = next + above;
		current = start.parentBlock;
		while (current !== null && (current.drainStamp !== stamp || current.drainRenders === -1)) {
			if (current.drainStamp === stamp) current.drainRenders = --position;
			// Lite ancestry proxies intentionally have no scheduler fields.
			else if (current.drainStamp !== undefined) {
				current.drainStamp = stamp;
				current.drainRenders = 0;
			}
			current = current.parentBlock;
		}
		start.drainRenders = next + above;
		next += above + 1;
	}
	wave.sort(compareWaveOrder);
	// Only startTransition creates transition-priority work, and it installs the driver.
	if (TRANSITION_ROOT_DRIVER) TRANSITION_ROOT_DRIVER.placeUrgent(wave);
	return wave;
}

function compareWaveOrder(a: Block, b: Block): number {
	return a.drainRenders - b.drainRenders;
}

// Visibility-owner scheduling is optional: roots without Suspense or hidden
// Activity must not retain either feature's concrete reveal implementation.
export interface ScheduledVisibilityDriver {
	find: typeof findScheduledVisibilityOwner;
	holdsNativeRead: typeof holdsNativeRead | null;
	reveal: typeof attemptHiddenReveal | null;
	visible: typeof renderVisibleTry | null;
	// For a @try that a @pending further out hides.
	unmountArm: typeof unmountHiddenArm | null;
	hideArm: typeof hideCatchArm | null;
	holdRef: typeof holdHiddenRef | null;
	// A hidden Activity's re-hide and re-render, set by activityBlock
	// (ensureActivityVisibilityDriver) before it hides one. A Suspense boundary
	// reaches them only through a hidden Activity it found, so roots that never
	// render <Activity> do not retain them.
	rehide: typeof rehideActivityAfterDescendantRender | null;
	retryActivity: typeof renderHiddenActivity | null;
}

function findActivityVisibilityOwner(block: Block | null, includeActivity: boolean) {
	return includeActivity ? findHiddenActivity(block) : null;
}

/** activityBlock only: it is the one place an Activity becomes hidden. */
export function ensureActivityVisibilityDriver(): void {
	installActivityVisibilityDriver(
		findActivityVisibilityOwner as typeof findScheduledVisibilityOwner,
		rehideActivityAfterDescendantRender,
		renderHiddenActivity,
	);
}

export function holdsNativeRead(block: Block): boolean {
	for (const state of HELD_TRANSITIONS) {
		const primary = state.tryBlock;
		if (
			state.transitionHeld &&
			state.hiddenDom === null &&
			primary !== null &&
			(primary === block || blockIsAncestorOf(primary, block) || blockIsAncestorOf(block, primary))
		)
			return true;
	}
	return false;
}

function captureDrainError(
	block: Block,
	err: unknown,
	pendingError: { err: any; all: any[] } | null,
	updated = block,
): {
	pendingError: { err: any; all: any[] } | null;
	uncaughtRoot: Block | null;
	uncaught: unknown;
} {
	try {
		handleStepError(block, err, updated);
		return { pendingError, uncaughtRoot: null, uncaught: undefined };
	} catch (unhandled) {
		const transaction = block.idState.renderOwner?.transaction;
		if (transaction != null) {
			if (CLIENT_CACHE_DRIVER) CLIENT_CACHE_DRIVER.release(transaction.owner);
			rollbackRootRender(transaction);
			transaction.holders = null;
		}
		const reported =
			PRESENTATION_HYDRATION_DRIVER &&
			PRESENTATION_HYDRATION_DRIVER.isPresentationMiss(unhandled) &&
			Object.prototype.hasOwnProperty.call(unhandled, 'failure')
				? unhandled.failure
				: unhandled;
		if (!reportUncaughtError(block, reported)) {
			if (pendingError === null) pendingError = { err: reported, all: [reported] };
			else {
				pendingError.all.push(reported);
				pendingError.err =
					typeof AggregateError === 'function'
						? new AggregateError(pendingError.all, formatClientError(13))
						: pendingError.all[0];
			}
		}
		let root: Block = block;
		while (root.parentBlock !== null) root = root.parentBlock;
		const uncaughtRoot = root.kind === 'root' && !root.disposed ? root : null;
		return { pendingError, uncaughtRoot, uncaught: uncaughtRoot !== null ? unhandled : undefined };
	}
}

function teardownUncaughtRoot(uncaughtRoot: Block, uncaught: unknown): void {
	if (
		PRESENTATION_HYDRATION_DRIVER &&
		PRESENTATION_HYDRATION_DRIVER.isPresentationMiss(uncaught) &&
		uncaughtRoot.idState.renderOwner !== undefined
	) {
		uncaughtRoot.idState.renderOwner.preservePresentation = true;
		DOM_ROOT_DISPOSERS.get(uncaughtRoot)?.();
	} else unmountBlock(uncaughtRoot);
}

let resumePendingError: { err: any; all: any[] } | null = null;
let resumeUncaught: unknown;

function onResumePausedError(block: Block, err: unknown, updated: Block): Block | null {
	const r = captureDrainError(block, err, resumePendingError, updated);
	resumePendingError = r.pendingError;
	resumeUncaught = r.uncaught;
	return r.uncaughtRoot;
}

function onResumePausedTeardown(root: Block): void {
	teardownUncaughtRoot(root, resumeUncaught);
}

/**
 * Per root, the Blocks whose update a suspended attempt left off the screen (true if
 * it is urgent), and those it waits in.
 */
export const MISSED = new Map<
	RootRenderOwner,
	{ updates: Map<Block, boolean>; waiting: (Block | null)[] }
>();

/** Any render of a Block shows its update, and tells whether it still waits. */
const unseen = (block: Block | null): boolean =>
	block !== null &&
	!block.disposed &&
	(block.pendingMode !== null || block.renderStatus === RENDER_INVALID);

/**
 * Queue the updates again that a suspended attempt left off the screen, once their
 * root no longer waits or a Block it waits in has rendered without waiting or is
 * gone: that Block's promise may never settle. With `ask`, only tell if there are any.
 */
function releaseMissed(ask: boolean): boolean {
	for (const [owner, { updates, waiting }] of MISSED) {
		for (const block of updates.keys()) if (!unseen(block)) updates.delete(block);
		if (
			// A retry would replace the newer root.render() that waits for its turn.
			(owner.request !== null && owner.current!.pending) ||
			(owner.wakeable !== null && waiting.every(unseen))
		)
			continue;
		const held = TRANSITION_HOLDERS?.has(owner) === true;
		for (const [block, urgent] of updates) {
			// A hidden Activity catches up when it shows.
			if (findHiddenActivity(block) !== null) continue;
			// The updates of a transition that waits stay together.
			if (!urgent && held) continue;
			if (ask) return true;
			if (!urgent) {
				TRANSITION_DEPTH++;
				scheduleRender(block);
				TRANSITION_DEPTH--;
			} else if (block === owner.current && !(held && rootRequestBatch(owner)))
				// The attempt can have lost new root props too. A held transition brings its own.
				owner.retry();
			else scheduleRender(block);
			updates.delete(block);
		}
		if (updates.size === 0) MISSED.delete(owner);
	}
	return false;
}

/** After a commit. The updates can wait again: newer ones, also from its effects, go first. */
function requeueMissed(): void {
	if (!releaseMissed(true)) return;
	drainPassivesBeforeRender();
	if (QUEUE.length !== 0) flush();
	releaseMissed(false);
}

// Drain QUEUE. Order ancestors before descendants so a parent's cascade coalesces
// queued descendants regardless of the order their setStates ran. The flush is
// synchronous, so we sort and drain the LIVE array in place — no per-flush snapshot
// allocation, no O(n) shift re-indexing. The sort runs only on batches (>1 block),
// so the common single-update flush reorders nothing and pays no depth-walk.
// Returns the unhandled render error(s) to surface after commit — multiple
// failed roots in one flush aggregate like React (AggregateError).
function drainQueue(): { err: any } | null {
	if (TRANSITION_ROOT_DRIVER) TRANSITION_ROOT_DRIVER.drainYielded = false;
	let pendingError: { err: any; all: any[] } | null = null;
	let activitiesToRehide: Set<ActivitySlot> | null = null;
	const drainId = ++DRAIN_ID;
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		__profileDrain(drainId);
	if (
		TRANSITION_ROOT_DRIVER &&
		TRANSITION_TASK_ACTIVE &&
		!syncFlush &&
		!hydrating &&
		!HOLDING_ROOT_COMMITS &&
		TRANSITION_ROOT_DRIVER.hasPaused()
	) {
		resumePendingError = pendingError;
		resumeUncaught = undefined;
		const yielded = TRANSITION_ROOT_DRIVER.resumePaused(
			onResumePausedError,
			onResumePausedTeardown,
		);
		pendingError = resumePendingError;
		resumePendingError = null;
		resumeUncaught = undefined;
		if (yielded) {
			QUEUE_REINDEX_EPOCH++;
			if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
				__profileDrainEnd();
			return pendingError;
		}
	}
	if (TRANSITION_ROOT_DRIVER && STORE_USED && ARMED_TRANSITION_FALLS.length !== 0)
		TRANSITION_ROOT_DRIVER.deferOverlappingStores();
	if (QUEUE.length > 1) sortRenderWave(QUEUE, drainId);
	// Iterate by index. A render may enqueue MORE work (e.g. a setState during
	// render) — it appends to QUEUE, and `i < QUEUE.length` is re-evaluated every
	// step, so those are drained in this same pass. The loop only exits once i has
	// reached the (possibly grown) end, so the truncation below clears only
	// fully-processed blocks. Re-entrant additions render in append order rather
	// than re-sorted, which at worst costs a redundant render in a rare case.
	// Transition completions settle at the end, once this pass has decided their
	// holds, and the renders they schedule join it (settleTransitionFalls).
	for (
		let i = 0;
		i < QUEUE.length || (TRANSITION_ROOT_DRIVER && TRANSITION_ROOT_DRIVER.settleFalls());
		i++
	) {
		const block = QUEUE[i];
		// Skip if an ancestor's cascade already re-rendered this block this flush
		// (renderBlock cleared its `pending`) — avoids a redundant standalone render.
		// A max-depth flag is not redundant work, however: it must still surface
		// after an ancestor coalesces the flagged child's pending render.
		if (!block.pending && !block.rare?.updateError) continue;
		if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
			__profileFlushPriority(
				block.pendingDeferred ? 2 : block.pendingMode === 'transition' ? 1 : 0,
			);
		block.pending = false;
		if (block.disposed) {
			if (block.rare !== null) block.rare.updateError = false;
			continue;
		}
		// Every queued origin in this root belongs to the same commit attempt.
		// Once one suspends, later siblings must not publish a partial screen.
		const rootTransaction = block.idState.renderOwner?.transaction;
		if (rootTransaction?.aborted === true) continue;
		const retired = rootTransaction?.retired;
		if (retired !== null && retired !== undefined && retired.size !== 0) {
			// Retained DOM is still connected for rollback and deletion cleanups,
			// but queued descendants of a retired subtree must not render. Only
			// roots with an actual deferred deletion pay this ancestor walk.
			let current: Block | null = block;
			while (current !== null && !retired.has(current)) current = current.parentBlock;
			if (current !== null) continue;
		}
		const crossRenderUpdate = block.crossRenderUpdate;
		block.crossRenderUpdate = false;
		const wasTransition = block.pendingMode === 'transition';
		// A pending cue whose transition work waits for the task renders alone.
		const render =
			(TRANSITION_ROOT_DRIVER ? TRANSITION_ROOT_DRIVER.splitCue(block, i) : undefined) ??
			renderBlock;
		// A visible @try renders its whole body for a transition in it. For a universal
		// root's own transition that would give the root, and other roots in the @try,
		// new props: an urgent render, which starts their transitions over without end.
		const visibilityOwner = SCHEDULED_VISIBILITY_DRIVER
			? SCHEDULED_VISIBILITY_DRIVER.find(
					block,
					true,
					wasTransition && block.rare?.keepsTransitions
						? undefined
						: (block.pendingMode ?? 'urgent'),
				)
			: null;
		let hiddenActivity: ActivitySlot | null = null;
		let hiddenTry: TrySlot | null = null;
		let visibleTry: TrySlot | null = null;
		if (visibilityOwner !== null) {
			if (ROOT_SUSPENSE && visibilityOwner.__kind === 'trySlotSlot') {
				if (visibilityOwner.hiddenDom === null) visibleTry = visibilityOwner;
				else hiddenTry = visibilityOwner;
			} else if (ACTIVITY_SLOTS_USED && visibilityOwner.__kind === 'activityBlockSlot')
				hiddenActivity = visibilityOwner;
		}
		// A flushSync, unlike the drain of act(), leaves the transition work of a
		// hidden @try to its task, as React renders a transition lane.
		if (
			TRANSITION_ROOT_DRIVER &&
			wasTransition &&
			hiddenTry !== null &&
			syncFlush &&
			(actScopeDepth === 0 || isInActScope())
		) {
			TRANSITION_ROOT_DRIVER.returnWork(block);
			continue;
		}
		const owner = block.idState.renderOwner;
		if (
			SIGNAL_SCOPE_DERIVED_USED &&
			block.renderStatus === RENDER_CHECK_READS &&
			(visibilityOwner !== null || owner?.request)
		)
			block.renderStatus = RENDER_INVALID;
		const freshRootTx = owner !== undefined && owner.transaction === null;
		const disjointBypass =
			TRANSITION_ROOT_DRIVER &&
			TRANSITION_ROOT_DRIVER.paused &&
			owner !== undefined &&
			!wasTransition &&
			!TRANSITION_TASK_ACTIVE &&
			!syncFlush &&
			!hydrating &&
			!HOLDING_ROOT_COMMITS &&
			!VT_DRAIN &&
			TRANSITION_ROOT_DRIVER.canBypassPaused(owner, block, visibilityOwner);
		if (disjointBypass && TRANSITION_ROOT_DRIVER) TRANSITION_ROOT_DRIVER.setDisjointOwner(owner);
		const rootFrame = beginRootRender(owner);
		if (disjointBypass && TRANSITION_ROOT_DRIVER) TRANSITION_ROOT_DRIVER.setDisjointOwner(null);
		// The root an error no boundary handled tears down, once its frame closes.
		let uncaughtRoot: Block | null = null;
		let uncaught: unknown;
		let browserError: MaximumUpdateDepthError | undefined;
		let sliceArmed = false;
		let sliceStartedAt = 0;
		let didSliceYield = false;
		const originDeferred = TRANSITION_ROOT_DRIVER ? block.pendingDeferred : false;
		// Whose boundaries get an error of this render. Rendering a whole @try or
		// Activity can fail outside this block, where its own boundaries don't apply.
		let failedFrom = block;
		try {
			// Entering the frame can land a held ViewTransition commit (beginRootRender),
			// and that commit or its layout cascade can delete this block.
			if (block.disposed) continue;
			if (CLIENT_CACHE_DRIVER && rootFrame) CLIENT_CACHE_DRIVER.claim(rootFrame.transaction);
			// A first render scheduled by startTransition, or a retry of a mount
			// that suspended, runs after makeRoot's construction window. Its hooks
			// and partial DOM still belong to this uncommitted attempt, and must
			// be discarded if it suspends.
			if ((ROOT_SUSPENSE || TRANSITION_ROOT_DRIVER) && block.kind === 'root' && !block.mounted) {
				createdInRootRender(block);
				frontierRootMount(block);
			}
			if (block.rare?.updateError) throw maximumUpdateDepthError(block);
			// Guarded render-phase updates (derived state) converge in a couple of
			// passes; an unguarded one re-queues its own block forever. Cap per-block
			// renders within one drain so the loop throws (catchable by @try /
			// ErrorBoundary, like React's equivalent) instead of hanging. A hidden
			// boundary retry must obey the same limit as an ordinary render.
			if (block.drainStamp === drainId) {
				if (
					++block.drainRenders >
					(crossRenderUpdate ? NESTED_UPDATE_LIMIT : RENDER_PHASE_UPDATE_LIMIT)
				) {
					throw crossRenderUpdate ? maximumUpdateDepthError() : new Error(formatClientError(9));
				}
			} else {
				block.drainStamp = drainId;
				block.drainRenders = 1;
			}
			if (
				ACTIVITY_SLOTS_USED &&
				hiddenActivity !== null &&
				hiddenActivity.pendingThenable !== null
			) {
				failedFrom = hiddenActivity.block!;
				SCHEDULED_VISIBILITY_DRIVER!.retryActivity!(hiddenActivity, true, block);
				continue;
			}
			// A hold drops the transaction for the batches this origin folds.
			if (TRANSITION_ROOT_DRIVER) TRANSITION_ORIGIN = block;
			if (
				TRANSITION_ROOT_DRIVER &&
				TRANSITION_TASK_ACTIVE &&
				!syncFlush &&
				!hydrating &&
				!HOLDING_ROOT_COMMITS &&
				owner !== undefined &&
				block.pendingMode === 'transition'
			) {
				sliceArmed = true;
				sliceStartedAt = TRANSITION_ROOT_DRIVER.beginSlice(block);
			}
			// An update to a block inside a SUSPENSE-HIDDEN subtree (its boundary's
			// committed host content is hidden while the fallback shows) must retry
			// the WHOLE boundary. The hidden render and fallback/reveal decision stay
			// one transaction. React parity: setState on a suspended component
			// retries the render; if it no longer suspends (an external store flipped
			// before the suspending promise resolved), the boundary reveals now.
			if (ROOT_SUSPENSE && hiddenTry !== null) {
				let revealMode: 'urgent' | 'transition' | undefined = block.pendingMode ?? 'urgent';
				let revealReason: 'update' | 'parent' | 'retry' = 'update';
				if (TRANSITION_SUSPENSE_DRIVER) {
					const deferred =
						block.pendingMode === 'transition'
							? TRANSITION_SUSPENSE_DRIVER.takeDeferredReveal(hiddenTry)
							: (TRANSITION_SUSPENSE_DRIVER.clearDeferredReveal(hiddenTry), undefined);
					if (deferred !== undefined) {
						revealMode = deferred.mode;
						revealReason = deferred.reason;
					}
				}
				// The retry renders from the outermost hidden @try.
				for (let outer: TrySlot | null = hiddenTry; outer !== null;) {
					failedFrom = outer.parentBlock;
					outer = SCHEDULED_VISIBILITY_DRIVER!.find(failedFrom, false);
				}
				SCHEDULED_VISIBILITY_DRIVER!.reveal!(hiddenTry, revealMode, revealReason, false, block);
				continue;
			}
			if (ACTIVITY_SLOTS_USED && hiddenActivity !== null)
				SCHEDULED_VISIBILITY_DRIVER!.retryActivity!(hiddenActivity, false, block, true);
			else if (ROOT_SUSPENSE && visibleTry !== null) {
				failedFrom = visibleTry.parentBlock;
				SCHEDULED_VISIBILITY_DRIVER!.visible!(visibleTry, block);
			} else if (owner !== undefined && owner.current === block && owner.request !== null) {
				const request = owner.request;
				owner.request = null;
				const mode = block.pendingMode ?? 'urgent';
				block.pendingMode = null;
				request(mode);
			} else render(block);
		} catch (err) {
			if (TRANSITION_ROOT_DRIVER && sliceArmed) truncateSliceUnwind(0, err);
			if (TRANSITION_ROOT_DRIVER && TRANSITION_ROOT_DRIVER.paused && owner !== undefined)
				TRANSITION_ROOT_DRIVER.preempt(owner);
			// Give the nearest ErrorBoundary / @try @catch a chance to handle the
			// render error before letting it escape. If no boundary catches it (or
			// the boundary rethrows), handleRenderError throws the unhandled error;
			// surface it AFTER the other roots in this flush have committed, and
			// tear down the failed root (React unmounts the root tree on uncaught
			// render errors).
			try {
				if (TRANSITION_ROOT_DRIVER && sliceArmed) handleStepError(failedFrom, err);
				// The block around a whole @try didn't render now: its own mode is an old one.
				else if (failedFrom === block) handleRenderError(block, err);
				else handleRenderError(failedFrom, err, wasTransition ? 'transition' : 'urgent');
			} catch (unhandled) {
				const transaction = block.idState.renderOwner?.transaction;
				if (transaction != null) {
					if (CLIENT_CACHE_DRIVER) CLIENT_CACHE_DRIVER.release(transaction.owner);
					rollbackRootRender(transaction);
					transaction.holders = null;
				}
				const reported =
					PRESENTATION_HYDRATION_DRIVER &&
					PRESENTATION_HYDRATION_DRIVER.isPresentationMiss(unhandled) &&
					Object.prototype.hasOwnProperty.call(unhandled, 'failure')
						? unhandled.failure
						: unhandled;
				if (!reportUncaughtError(block, reported)) {
					if (
						LAYOUT_SNAPSHOT_DRIVER &&
						syncFlush &&
						actScopeDepth === 0 &&
						reported instanceof MaximumUpdateDepthError &&
						reported.report
					)
						browserError = reported;
					else if (pendingError === null) pendingError = { err: reported, all: [reported] };
					else {
						pendingError.all.push(reported);
						pendingError.err =
							typeof AggregateError === 'function'
								? new AggregateError(pendingError.all, formatClientError(13))
								: pendingError.all[0];
					}
				}
				let root: Block = block;
				while (root.parentBlock !== null) root = root.parentBlock;
				if (root.kind === 'root' && !root.disposed) {
					uncaughtRoot = root;
					uncaught = unhandled;
				}
			}
		} finally {
			// A transition render that suspended into a hold drops its transaction
			// before the drain settles its completions (dropTransitionRender).
			const transaction = ROOT_RENDER_TRANSACTION;
			if (
				TRANSITION_ROOT_DRIVER &&
				sliceArmed &&
				TRANSITION_ROOT_DRIVER.finishSlice(
					owner!,
					transaction,
					block,
					hiddenTry?.tryBlock ?? visibleTry?.tryBlock ?? hiddenActivity?.block ?? block,
					freshRootTx,
					originDeferred,
					i,
					sliceStartedAt,
					uncaughtRoot !== null,
					failedFrom,
				)
			) {
				QUEUE_REINDEX_EPOCH++;
				didSliceYield = true;
			}
			if (
				!didSliceYield &&
				TRANSITION_ROOT_DRIVER &&
				transaction !== null &&
				transaction.holders !== null
			)
				TRANSITION_ROOT_DRIVER.drop(transaction);
			// A descendant render can replace an Activity's direct host root. The
			// Activity itself did not render, so reapply its visual hide after the
			// complete attempt (including a captured error or Suspense retry).
			// Attach to this root's open transaction when one exists so another
			// root's commit or a later slice yield on this root cannot run rehide
			// prematurely or drop it.
			if (
				ACTIVITY_SLOTS_USED &&
				hiddenActivity !== null &&
				!didSliceYield &&
				uncaughtRoot === null
			) {
				if (transaction !== null) {
					if (!transaction.aborted) (transaction.rehides ??= new Set()).add(hiddenActivity);
				} else (activitiesToRehide ??= new Set()).add(hiddenActivity);
			}
			TRANSITION_ORIGIN = null;
			endRootRender(rootFrame);
			// The failed attempt writes nothing while its frame is open: the
			// teardown of its committed tree runs after it closes.
			if (uncaughtRoot !== null && !uncaughtRoot.disposed) {
				if (
					PRESENTATION_HYDRATION_DRIVER &&
					PRESENTATION_HYDRATION_DRIVER.isPresentationMiss(uncaught) &&
					uncaughtRoot.idState.renderOwner !== undefined
				) {
					uncaughtRoot.idState.renderOwner.preservePresentation = true;
					DOM_ROOT_DISPOSERS.get(uncaughtRoot)?.();
				} else unmountBlock(uncaughtRoot);
			}
			// Browser error listeners must see the failed root already removed.
			if (LAYOUT_SNAPSHOT_DRIVER && browserError) browserError.report!(browserError);
		}
		if (TRANSITION_ROOT_DRIVER && didSliceYield) {
			const hadOtherCommits = ROOT_RENDER_TRANSACTIONS.length !== 0;
			if (hadOtherCommits) {
				commitRootRenders();
				if (activitiesToRehide !== null) {
					for (const activity of activitiesToRehide) SCHEDULED_VISIBILITY_DRIVER!.rehide!(activity);
				}
				if (PENDING_SIGNAL_PROMOTIONS !== null) promotePendingSignals();
			}
			TRANSITION_ROOT_DRIVER.drainYielded = !hadOtherCommits;
			if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
				__profileDrainEnd();
			return pendingError;
		}
	}
	QUEUE.length = 0;
	QUEUE_REINDEX_EPOCH++;
	if (HOLDING_ROOT_COMMITS) {
		// The held commit re-scans these once it lands (commitHeldRootRenders).
		if (ACTIVITY_SLOTS_USED && activitiesToRehide !== null)
			for (const activity of activitiesToRehide) (HELD_REHIDES ??= new Set()).add(activity);
		if (renderSlice) landRenderSliceWrites(renderSlice);
	} else {
		commitRootRenders();
		// Several sibling setters can share one hidden range. Re-scan it once after
		// the wave's commit inserted its content, before refs or layout effects can
		// observe it. No Activity update means no collection on the ordinary path.
		if (ACTIVITY_SLOTS_USED && activitiesToRehide !== null) {
			for (const activity of activitiesToRehide) SCHEDULED_VISIBILITY_DRIVER!.rehide!(activity);
		}
		// Batches that finished during that commit.
		if (TRANSITION_ROOT_DRIVER && PENDING_SIGNAL_PROMOTIONS !== null) promotePendingSignals();
	}
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		__profileDrainEnd();
	return pendingError;
}

export function flushDiscrete(): void {
	const effectPhase = CURRENT_EFFECT_PHASE;
	CURRENT_EFFECT_PHASE = -1;
	try {
		flush();
	} finally {
		CURRENT_EFFECT_PHASE = effectPhase;
	}
}

export function flush(): void {
	scheduled = false;
	// Re-entrancy backstop (see `inFlush`): a flush landing inside an active
	// flush re-arms the scheduler instead of draining over the outer walk.
	if (inFlush) {
		if (
			!scheduled &&
			(QUEUE.length > 0 ||
				ROOT_RENDER_TRANSACTIONS.length > 0 ||
				(LAYOUT_SNAPSHOT_DRIVER ? LAYOUT_SNAPSHOT_DRIVER.pending !== null : false))
		) {
			scheduled = true;
			queueMicrotask(flush);
		}
		return;
	}
	// A discrete event can synchronously drain work after its microtask was
	// armed. An empty render queue alone is not enough: first mounts/hydration
	// still need their commit, and refs/Fragment bindings are intentionally not
	// included in hasPendingWork(). Retained Actions and ViewTransition also
	// carry flush-finalization work outside those queues. Transition renders
	// waiting for their task are not this flush's work.
	if (
		!hasScheduledWork() &&
		(!REF_ATTACH_DRIVER || (refDetachQueue.length === 0 && refAttachQueue.length === 0)) &&
		(!FRAGMENT_REF_TRAMPOLINE || activeFragments.size === 0) &&
		(!TRANSITION_ROOT_DRIVER ||
			(FLUSHED_TRANSITION_BATCHES.length === 0 &&
				!(TRANSITION_TASK_ACTIVE && TRANSITION_ROOT_DRIVER.hasPaused()))) &&
		!VIEW_TRANSITION_DRIVER
	) {
		DISCRETE_FLUSH = false;
		SEEN_DISCRETE_DISPATCHES = DISCRETE_DISPATCH_COUNT;
		if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
			__devtoolsNotifyFlush();
		return;
	}
	// The optional driver owns all concrete ViewTransition state/implementation.
	// A client that never retains the feature sees only this null check.
	try {
		if (VIEW_TRANSITION_DRIVER && VIEW_TRANSITION_DRIVER.routeFlush()) return;
		flushWork();
	} catch (error) {
		// Promise-driven renders can run before act's task checkpoint. Preserve
		// their errors for the awaited act result instead of reporting an uncaught
		// microtask error while resolving the test helper successfully.
		if (actScopeDepth === 0) throw error;
		(actErrors ??= []).push(error);
	}
}

// The scheduler already captures document focus once per render pass. Reuse
// that snapshot while moving keyed nodes so ordinary unfocused reconciliation
// never performs an extra activeElement read.
export let renderingFocus: FocusSelectionBatch = null;
export let renderingFocusMoves: Array<{
	snapshot: FocusSelectionSnapshot;
	ancestors: Array<{ element: HTMLElement; left: number; top: number }>;
}> | null = null;

function drainQueueWithFocus(snapshots: FocusSelectionBatch): { err: any } | null {
	if (snapshots === null && renderingFocus === null) return drainQueue();
	const previous = renderingFocus;
	const previousMoves = renderingFocusMoves;
	renderingFocus = snapshots;
	renderingFocusMoves = null;
	try {
		return drainQueue();
	} finally {
		try {
			if (renderingFocusMoves !== null) restoreFocusedMovements();
		} finally {
			renderingFocusMoves = previousMoves;
			renderingFocus = previous;
		}
	}
}

export function captureFocusedMovement(
	parent: Node,
	snapshots: Exclude<FocusSelectionBatch, null>,
): void {
	let snapshot: FocusSelectionSnapshot | null = null;
	if (Array.isArray(snapshots)) {
		for (let i = 0; i < snapshots.length; i++) {
			if (snapshots[i].focused.ownerDocument === parent.ownerDocument) {
				snapshot = snapshots[i];
				break;
			}
		}
	} else if (snapshots.focused.ownerDocument === parent.ownerDocument) {
		snapshot = snapshots;
	}
	if (snapshot === null || !parent.contains(snapshot.focused)) return;
	if (renderingFocusMoves !== null) {
		for (let i = 0; i < renderingFocusMoves.length; i++) {
			if (renderingFocusMoves[i].snapshot === snapshot) return;
		}
	}
	const ancestors: Array<{ element: HTMLElement; left: number; top: number }> = [];
	for (
		let ancestor = snapshot.focused.parentElement;
		ancestor !== null;
		ancestor = ancestor.parentElement
	) {
		ancestors.push({
			element: ancestor,
			left: ancestor.scrollLeft,
			top: ancestor.scrollTop,
		});
	}
	(renderingFocusMoves ??= []).push({ snapshot, ancestors });
}

export function markLayoutSnapshotEffect(fn: EffectFn): EffectFn {
	(LAYOUT_SNAPSHOT_DRIVER ??= {
		effects: new WeakMap(),
		pending: null,
		stage: enqueueLayoutSnapshot,
		measure: drainLayoutSnapshots,
	}).effects.set(fn, CURRENT_BLOCK!);
	return fn;
}

function enqueueLayoutSnapshot(effect: PendingEffect): void {
	// A superseded entry must not replace the callback from a later commit.
	if (!layoutSnapshotIsCurrent(effect)) return;
	const frame = FRAME_SNAPSHOT_DRIVER;
	// A ViewTransition captures its new state when its update callback returns,
	// so snapshots committed there measure with the commit, as without the queue.
	if (frame && !VT_DRAIN) {
		if (frame.pending === null) {
			frame.pending = new Map();
			frame.read(() => {
				const snapshots = frame.pending;
				frame.pending = null;
				if (snapshots !== null) drainLayoutSnapshots(snapshots, frame);
			});
		}
		frame.pending.set(effect.slot, effect);
		return;
	}
	(LAYOUT_SNAPSHOT_DRIVER!.pending ??= new Map()).set(effect.slot, effect);
	// Detached boundary commits can run without a surrounding scheduler drain.
	if (!inFlush && !syncFlush && !scheduled) requestFlush();
}

function layoutSnapshotIsCurrent(
	effect: PendingEffect,
	slot = effect.scope.hooks?.get(effect.slot) as EffectSlot | undefined,
): boolean {
	return (
		slot?.revision === effect.revision &&
		!effect.scope.block.disposed &&
		!inInactiveSubtree(effect.scope.block)
	);
}

/**
 * Measure `snapshots` together, then publish the changed ones. With `frame`,
 * this runs in the layout queue's READ pass, and the changes commit in its
 * WRITE pass. That commit stages the next measurements, which the queue reads
 * in its next pass of the same frame.
 */
function drainLayoutSnapshots(
	snapshots: LayoutSnapshots,
	frame: LayoutFrameQueue | null = null,
): boolean {
	const nativeFrame = NATIVE_READ_DRIVER ? NATIVE_READ_DRIVER.pauseLifecycle() : -1;
	const transitionDepth = TRANSITION_DEPTH;
	const actionBatch = ACTIVE_TRANSITION_ACTION_BATCH;
	TRANSITION_DEPTH = 0;
	ACTIVE_TRANSITION_ACTION_BATCH = null;
	const measureLevel = MEASURE_COMMIT_LEVEL;
	MEASURE_COMMIT_LEVEL = ++EFFECT_COMMIT_DEPTH;
	try {
		const updates: LayoutSnapshotUpdate[] = [];
		try {
			for (const effect of snapshots.values()) {
				const slot = effect.scope.hooks?.get(effect.slot) as EffectSlot | undefined;
				if (!layoutSnapshotIsCurrent(effect, slot)) {
					snapshots.delete(effect.slot);
					continue;
				}
				runEffectBody(effect, updates);
				// A later pass of this cascade measures every snapshot still pending.
				// A tracked one measures again only when a commit changes its inputs.
				if (slot!.deps !== undefined) snapshots.delete(effect.slot);
			}
		} finally {
			MEASURE_COMMIT_LEVEL = measureLevel;
		}
		// Publish only after the whole read batch.
		if (updates.length > 0) {
			if (frame) frame.write(() => flushSync(() => publishLayoutSnapshots(updates)));
			else return publishLayoutSnapshots(updates);
		}
		return false;
	} catch (error) {
		if (!frame) LAYOUT_SNAPSHOT_DRIVER!.pending = null;
		throw error;
	} finally {
		TRANSITION_DEPTH = transitionDepth;
		ACTIVE_TRANSITION_ACTION_BATCH = actionBatch;
		try {
			if (nativeFrame >= 0) NATIVE_READ_DRIVER!.resumeLifecycle(nativeFrame);
		} finally {
			finishEffectCommit();
		}
	}
}

// A feedback loop can alternate between owners, with each snapshot comparing
// equal on intervening passes. Charge each root once per corrective batch.
let snapshotPass = 0;
const snapshotDepth = /* @__PURE__ */ new WeakMap<
	object,
	{ chain: number; pass: number; count: number }
>();

function countSnapshotPass(block: Block, pass: number): boolean {
	const root = block.idState.renderOwner ?? block.idState;
	let depth = snapshotDepth.get(root);
	if (!depth) {
		depth = { chain: -1, pass: 0, count: 0 };
		snapshotDepth.set(root, depth);
	}
	if (depth.chain !== NESTED_UPDATE_CHAIN_ID) {
		depth.chain = NESTED_UPDATE_CHAIN_ID;
		depth.count = 0;
	}
	if (depth.pass !== pass) {
		depth.pass = pass;
		depth.count++;
	}
	if (depth.count <= NESTED_UPDATE_LIMIT) return false;
	exhaustNestedUpdates(block, depth.count);
	if (!block.rare?.updateError) return false;
	// A boundary's fallback can start its own measurements in this chain.
	depth.count = 0;
	let message = '';
	if (process.env.NODE_ENV !== 'production') {
		const source = componentSourceLoc(block.body);
		message = `useLayoutSnapshot in ${componentName(block)}${source ? ` (${source})` : ''} did not converge. Check whether rendering one measurement changes another.`;
	}
	(UPDATE_DEPTH_CAUSES ??= new WeakMap()).set(block, {
		chain: NESTED_UPDATE_CHAIN_ID,
		message,
		report: reportListenerError,
	});
	return true;
}

// These updates belong to the synchronous layout cascade even though the
// measurements have returned.
function publishLayoutSnapshots(updates: LayoutSnapshotUpdate[]): boolean {
	const pass = ++snapshotPass;
	let exceeded = false;
	const previousPhase = CURRENT_EFFECT_PHASE;
	CURRENT_EFFECT_PHASE = LAYOUT;
	EFFECT_BODY_DEPTH++;
	try {
		for (const { effect, publish } of updates) {
			if (!layoutSnapshotIsCurrent(effect)) continue;
			try {
				publish();
				// A control-flow scope can have a different block from the state setter.
				const owner = LAYOUT_SNAPSHOT_DRIVER!.effects.get(effect.fn!)!;
				if (countSnapshotPass(owner, pass)) exceeded = true;
			} catch (error) {
				if (error instanceof MaximumUpdateDepthError) throw error;
				reportEffectError(effect.scope.block, error);
			}
		}
	} finally {
		EFFECT_BODY_DEPTH--;
		CURRENT_EFFECT_PHASE = previousPhase;
	}
	return exceeded;
}

function drainLayoutUpdates(pendingError: { err: any } | null): { err: any } | null {
	for (let guard = 0; ; guard++) {
		let exceeded = false;
		if (QUEUE.length === 0 && ROOT_RENDER_TRANSACTIONS.length === 0) {
			if (!LAYOUT_SNAPSHOT_DRIVER || LAYOUT_SNAPSHOT_DRIVER.pending === null) break;
			exceeded = LAYOUT_SNAPSHOT_DRIVER.measure(LAYOUT_SNAPSHOT_DRIVER.pending);
			if (QUEUE.length === 0 && ROOT_RENDER_TRANSACTIONS.length === 0) {
				LAYOUT_SNAPSHOT_DRIVER.pending = null;
				// A fallback for a failed measurement still has to commit.
				if (syncFlush) commitEffects();
				if (
					QUEUE.length === 0 &&
					ROOT_RENDER_TRANSACTIONS.length === 0 &&
					LAYOUT_SNAPSHOT_DRIVER.pending === null
				) {
					if (EFFECT_COMMIT_DEPTH === 0) settleNestedUpdateChain();
					break;
				}
			}
		}
		// Deliver a queued snapshot depth error through the normal render boundary
		// before flushSync returns. Allow only that one extra drain.
		if (guard > LAYOUT_CASCADE_LIMIT || (guard === LAYOUT_CASCADE_LIMIT && !exceeded)) break;
		if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
			__profileCount(ProfileCounter.CASCADE_LAYOUT);
		if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
			__profileCount(ProfileCounter.CASCADE_LAYOUT_DEPTH, guard + 1);
		// Layout-driven updates belong to the same commit, including when the
		// scheduler started it. Publish their final DOM before observer delivery.
		drainPassivesBeforeRender();
		if (TRANSITION_ROOT_DRIVER && TRANSITION_ROOT_DRIVER.hasPaused())
			TRANSITION_ROOT_DRIVER.preemptQueued(false);
		const focused = FOCUS_ENABLED && QUEUE.length !== 0 ? captureQueuedFocusSelection() : null;
		const pausedTransitionTask = TRANSITION_ROOT_DRIVER ? TRANSITION_TASK_ACTIVE : false;
		if (pausedTransitionTask) TRANSITION_TASK_ACTIVE = false;
		let error: { err: any } | null;
		try {
			error = FOCUS_ENABLED ? drainQueueWithFocus(focused) : drainQueue();
		} finally {
			if (pausedTransitionTask) TRANSITION_TASK_ACTIVE = true;
		}
		if (FOCUS_ENABLED && focused !== null) restoreQueuedFocusSelection(focused);
		if (error !== null && pendingError === null) pendingError = error;
		commitEffects();
	}
	return pendingError;
}

function rethrowAfterControlledRestore(error: unknown): never {
	try {
		if (CONTROLLED_RESTORE_DRIVER) CONTROLLED_RESTORE_DRIVER.restore();
	} finally {
		// A restoration failure must not replace the render/commit failure.
		throw error;
	}
}

/**
 * The flush body proper — render+mutate drain plus the effect commit. Shared
 * verbatim by the plain flush() path and the view-transition update callback
 * (vtFlush), so both drain with identical semantics.
 */
function flushWork(): void {
	try {
		inFlush = true;
		if (SEEN_DISCRETE_DISPATCHES !== DISCRETE_DISPATCH_COUNT) {
			SEEN_DISCRETE_DISPATCHES = DISCRETE_DISPATCH_COUNT;
			DISCRETE_FLUSH = true;
		}
		if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
			__profileFlush();
		// Batches flushed so far belong to the drain below, unless their renders
		// still wait for the transition task (FLUSHED_TRANSITION_BATCHES).
		const flushedTransitions = TRANSITION_ROOT_DRIVER
			? FLUSHED_TRANSITION_BATCHES.length > 0
			: false;
		// addTransitionType types belong to the transition batch this drain commits:
		// an UNWRAPPED drain (no boundary, no startViewTransition, flushSync) that
		// contains transition work consumes them too — they must not leak into a
		// later, unrelated wrapped flush. (vtFlush captures them before its update
		// callback runs flushWork, so the wrapped path never reaches this.)
		const clearViewTransitionTypes =
			!!VIEW_TRANSITION_DRIVER && VIEW_TRANSITION_DRIVER.shouldClearTypesAfterFlush();
		try {
			if (TRANSITION_ROOT_DRIVER && TRANSITION_ROOT_DRIVER.hasPaused())
				TRANSITION_ROOT_DRIVER.preemptQueued(TRANSITION_TASK_ACTIVE);
			// React parity: pending PASSIVE effects from an earlier commit flush BEFORE the next
			// render begins (React's flushPassiveEffects-at-render-start). Without this, a
			// cascade that mounts new children (e.g. a layout-effect-driven Presence reveal)
			// merges the earlier commit's passive effects (e.g. an event dispatch) into the same
			// drain as the new children's listener-attach effects — re-ordering them child-first
			// and letting a child observe an event announcing its own mount.
			if (QUEUE.length > 0) drainPassivesBeforeRender();
			const focused = FOCUS_ENABLED && QUEUE.length !== 0 ? captureQueuedFocusSelection() : null;
			let pendingError = FOCUS_ENABLED ? drainQueueWithFocus(focused) : drainQueue();
			if (!TRANSITION_ROOT_DRIVER || !TRANSITION_ROOT_DRIVER.drainYielded) {
				if (FOCUS_ENABLED && focused !== null) restoreQueuedFocusSelection(focused);
				commitEffects();
				if (
					!HOLDING_ROOT_COMMITS &&
					(!DEFERRED_LAYOUT_DRIVER || !DEFERRED_LAYOUT_DRIVER.capturing()) &&
					(QUEUE.length > 0 ||
						ROOT_RENDER_TRANSACTIONS.length > 0 ||
						(LAYOUT_SNAPSHOT_DRIVER ? LAYOUT_SNAPSHOT_DRIVER.pending !== null : false))
				)
					pendingError = drainLayoutUpdates(pendingError);
			}
			if (pendingError !== null) throw pendingError.err;
		} finally {
			inFlush = false;
			DISCRETE_FLUSH = false;
			const hasPaused = TRANSITION_ROOT_DRIVER ? TRANSITION_ROOT_DRIVER.hasPaused() : false;
			if (
				TRANSITION_ROOT_DRIVER &&
				(flushedTransitions || FLUSHED_TRANSITION_BATCHES.length > 0) &&
				TRANSITION_QUEUE.length === 0 &&
				!hasPaused
			)
				clearFlushedTransitions();
			if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
				__devtoolsNotifyFlush();
			if (clearViewTransitionTypes && !hasPaused) VIEW_TRANSITION_DRIVER!.clearTypes();
		}
	} catch (error) {
		if (CONTROLLED_RESTORE_DRIVER) rethrowAfterControlledRestore(error);
		throw error;
	}
	if (CONTROLLED_RESTORE_DRIVER) CONTROLLED_RESTORE_DRIVER.restore();
}

/** Activities a held drain re-hides once its commit lands (drainQueue). */
let HELD_REHIDES: Set<ActivitySlot> | null = null;

/**
 * Release what a ViewTransition's drain held, for its native update: a root
 * unmounted or replaced while the commit waited drops its render. A render
 * the update's own callbacks start joins what stays.
 */
function releaseHeldRootRenders(held: RootRenderTransaction[]): RootRenderTransaction[] {
	const live: RootRenderTransaction[] = [];
	for (const transaction of held) {
		transaction.held = false;
		const owner = transaction.owner;
		if (owner.disposed || owner.generation !== transaction.heldGeneration) {
			if (!transaction.aborted) {
				rollbackRootRender(transaction);
				if (owner.transaction === transaction) owner.transaction = null;
			}
			continue;
		}
		// An early presentation that changed while the commit waited prepares
		// again before the update's own callbacks can join its render.
		const capture = transaction.capture;
		if (
			PRESENTATION_HYDRATION_DRIVER &&
			capture !== null &&
			capture.presentations !== undefined &&
			(!PRESENTATION_HYDRATION_DRIVER.currentPresentations(capture) ||
				(NATIVE_READ_DRIVER && !NATIVE_READ_DRIVER.validateCapture(capture)))
		) {
			rollbackRootRender(transaction);
			if (owner.transaction === transaction) owner.transaction = null;
			owner.generation++;
			PRESENTATION_HYDRATION_DRIVER.retryPresentations(capture);
			// Rollback restored the preceding root props as well as child scopes.
			// Reapply this still-current public request, including its gate.
			if (transaction.rootRequest) owner.retry();
			continue;
		}
		live.push(transaction);
	}
	return live;
}

/**
 * Commit what a ViewTransition's drain held, inside its native update. Its
 * layout phase waits in `layout` (completeDeferredLayouts).
 */
function commitHeldRootRenders(held: RootRenderTransaction[], layout: DeferredLayoutCapture): void {
	const later = ROOT_RENDER_TRANSACTIONS;
	ROOT_RENDER_TRANSACTIONS = held;
	const focus = held.length === 0 ? null : captureHeldFocusSelection(held);
	const previous = renderingFocus;
	const previousMoves = renderingFocusMoves;
	renderingFocus = focus;
	renderingFocusMoves = null;
	try {
		commitRootRenders();
	} finally {
		try {
			if (renderingFocusMoves !== null) restoreFocusedMovements();
		} finally {
			renderingFocusMoves = previousMoves;
			renderingFocus = previous;
			ROOT_RENDER_TRANSACTIONS = later.concat(ROOT_RENDER_TRANSACTIONS);
		}
	}
	if (focus !== null) restoreQueuedFocusSelection(focus);
	const rehides = HELD_REHIDES;
	HELD_REHIDES = null;
	if (rehides !== null)
		for (const activity of rehides) SCHEDULED_VISIBILITY_DRIVER!.rehide!(activity);
	if (TRANSITION_ROOT_DRIVER && PENDING_SIGNAL_PROMOTIONS !== null) promotePendingSignals();
	// A custom-element callback may synchronously replace a root during the
	// mutation phase. Accept that root's work before resource readiness.
	acceptDeferredRootTransactions(layout);
}

function captureHeldFocusSelection(held: RootRenderTransaction[]): FocusSelectionBatch {
	let snapshots: FocusSelectionBatch = null;
	const documents: Document[] = [];
	for (const transaction of held) {
		const doc = transaction.owner.current?.parentNode.ownerDocument;
		if (doc == null || documents.includes(doc)) continue;
		documents.push(doc);
		const snapshot = captureFocusSelection(doc);
		if (snapshot === null) continue;
		if (snapshots === null) snapshots = snapshot;
		else if (Array.isArray(snapshots)) snapshots.push(snapshot);
		else snapshots = [snapshots, snapshot];
	}
	return snapshots;
}

/** One logical batch publishes once, even when several native scopes capture it. */
function vtFlush(
	work: () => void = flushWork,
	queuedOwners?: Set<VTOwner> | null,
	queuedBlocks?: readonly Block[],
): void {
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		__profileCount(ProfileCounter.VIEW_TRANSITION_FLUSH);
	// Both callers settle prior passives before choosing priority and owners.
	// Do not drain again after an explicit resume batch has been snapshotted.
	// `vtQueuedOwners` returns null for an unknown owner, so only an omitted
	// argument takes the default.
	if (queuedOwners === undefined) queuedOwners = vtQueuedOwners();
	if (queuedBlocks === undefined) queuedBlocks = QUEUE.slice();
	const types = VT_PENDING_TYPES;
	VT_PENDING_TYPES = [];
	const groups = new Map<VTOwner, VtGroup>();
	// A portal may first reveal its destination during preparation. Retain old
	// metadata, but defer layout/CSS reads for owners outside the queued batch.
	let unmeasured: Map<
		VTOwner,
		Array<{ block: Block; props: ViewTransitionProps | null; els: Element[]; name: string | null }>
	> | null = null;
	let discoveredOwners: Set<VTOwner> | null = null;
	let hasScopedBoundary = false;
	const getGroup = (owner: VTOwner): VtGroup => {
		let group = groups.get(owner);
		if (group !== undefined) return group;
		group = {
			owner,
			recs: [],
			records: new Map(),
			styles: new Map(),
			visibleBefore: new Set(),
			planned: new Map(),
			acts: [],
			animations: [],
			cleanups: [],
			warnedNames: new Set(),
			handle: null,
			session: null,
			arrived: false,
			settled: false,
			interrupted: false,
			skipRequested: false,
			restoreRoot: null,
			// A newly mounted/replaced scope has no old root to snapshot. Never
			// promote its contents to a document animation as a fallback.
			valid:
				typeof owner.startViewTransition === 'function' &&
				(!VT_SCOPE_DRIVER ||
					owner.nodeType === 9 ||
					(owner.isConnected && (owner as Element).getAttribute('vt-scope') === 'element')),
		};
		groups.set(owner, group);
		return group;
	};
	// React's commit walk measures only boundaries on the changed path, inside it,
	// or within one host of its siblings (commitNestedViewTransitions). Others
	// start no native transition, even when none is left to animate.
	const sources = queuedBlocks;
	const rootOf = (block: Block): Block => {
		while (block.parentBlock !== null) block = block.parentBlock;
		return block;
	};
	const related = (block: Block): boolean =>
		sources.length === 0 ||
		sources.some(
			(source) =>
				source === block ||
				blockIsAncestorOf(source, block) ||
				(rootOf(source) === rootOf(block) &&
					vtContains(block.parentNode.parentNode ?? block.parentNode, source.parentNode)),
		);
	let unrelated: Set<Block> | null = null;
	for (const block of VT_REGISTRY) {
		if (block.disposed) {
			VT_REGISTRY.delete(block);
			continue;
		}
		if (VT_SCOPE_DRIVER && vtProps(block)?.scope === 'element') hasScopedBoundary = true;
		const owner = vtScopeForBlock(block);
		if (owner === null) continue;
		if (queuedOwners !== null && !queuedOwners.has(owner)) {
			if (typeof owner.startViewTransition !== 'function') continue;
			const els = vtCaptureElements(block, owner);
			if (els.length === 0) continue;
			const props = vtProps(block);
			const name =
				props?.name != null && props.name !== 'auto'
					? props.name
					: props?.scope === 'element'
						? null
						: vtGetName(block, props);
			const before = (unmeasured ??= new Map()).get(owner);
			const record = { block, props, els, name };
			if (before === undefined) unmeasured.set(owner, [record]);
			else before.push(record);
			continue;
		}
		if (!related(block)) {
			(unrelated ??= new Set()).add(block);
			continue;
		}
		const group = getGroup(owner);
		if (!group.valid) continue;
		const els = vtCaptureElements(block, owner);
		if (els.length === 0) continue;
		group.visibleBefore.add(block);
		const rec = vtCreateRecord(block, els, group.styles);
		group.recs.push(rec);
		group.records.set(block, rec);
	}
	VT_DIRTY.clear();
	let interrupted = false;
	let workDone = false;
	let updateDone = false;
	let drainError: { error: unknown } | null = null;
	const rethrowDrainError = (): void => {
		if (drainError !== null) throw drainError.error;
	};
	let layoutCapture: DeferredLayoutCapture | null = null;
	let passivesReleased = false;
	let cancelWait: (() => void) | null = null;
	let resolveUpdate!: () => void;
	let rejectUpdate!: (error: unknown) => void;
	const updateResult = new Promise<void>((resolve, reject) => {
		resolveUpdate = resolve;
		rejectUpdate = reject;
	});
	// A native start may throw before returning a consumer of this promise.
	updateResult.catch(() => {});
	const capture = vtBeginCapture(interrupt);
	// The batch renders now and commits in the native update. Until then its
	// root transactions are held, so the old capture reads the DOM as it was.
	let held: RootRenderTransaction[] = [];
	// An interruption the drain itself causes waits for the drain's end.
	let draining = true;
	let interruptRequested = false;
	HOLDING_ROOT_COMMITS = true;
	VT_DRAIN = true;
	try {
		work();
	} catch (error) {
		drainError = { error };
	} finally {
		HOLDING_ROOT_COMMITS = false;
		held = ROOT_RENDER_TRANSACTIONS;
		ROOT_RENDER_TRANSACTIONS = [];
		for (const transaction of held) {
			transaction.held = true;
			transaction.heldGeneration = transaction.owner.generation;
		}
		try {
			// Plan against the DOM the held commit will leave.
			const preview = vtPreview(held);
			for (const block of VT_REGISTRY) {
				if (block.disposed) continue;
				if (VT_SCOPE_DRIVER && vtProps(block)?.scope === 'element') hasScopedBoundary = true;
				const owner = vtScopeForBlock(block);
				if (
					owner === null ||
					unrelated?.has(block) ||
					(queuedOwners !== null &&
						!queuedOwners.has(owner) &&
						!queuedBlocks.some((source) => blockIsAncestorOf(source, block)))
				)
					continue;
				if (vtPendingCaptureElements(block, owner, preview).length > 0)
					getGroup(owner).planned.set(block, vtProps(block));
			}
			if (unmeasured !== null)
				for (const owner of groups.keys())
					if (unmeasured.has(owner)) (discoveredOwners ??= new Set()).add(owner);
			if (discoveredOwners !== null) {
				// Existing destination boundaries survive even when they belong to
				// another root and were not themselves rendered by this batch.
				for (const block of VT_REGISTRY) {
					if (block.disposed) continue;
					const owner = vtScopeForBlock(block);
					if (
						owner !== null &&
						discoveredOwners.has(owner) &&
						vtPendingCaptureElements(block, owner, preview).length > 0
					)
						groups.get(owner)!.planned.set(block, vtProps(block));
				}
			}
			if (VT_SCOPE_DRIVER) {
				for (const group of groups.values()) {
					if (
						group.owner.nodeType !== 9 &&
						(!group.owner.isConnected ||
							vtLeaving(group.owner, preview) ||
							(group.owner as Element).getAttribute('vt-scope') !== 'element')
					)
						group.valid = false;
				}
			}
		} catch (error) {
			drainError ??= { error };
		} finally {
			VT_DRAIN = false;
			draining = false;
		}
	}
	if (discoveredOwners !== null) {
		// Measure the committed old hosts using saved ownership/props rather
		// than the blocks' already-rendered next state.
		for (const owner of discoveredOwners) {
			const group = groups.get(owner)!;
			if (!group.valid) continue;
			for (const before of unmeasured!.get(owner)!) {
				const rec = vtCreateRecord(
					before.block,
					before.els,
					group.styles,
					before.props,
					owner,
					before.name ??
						(VT_SCOPE_DRIVER ? VT_SCOPE_DRIVER.scopeName(owner as HTMLElement) : 'root'),
				);
				group.visibleBefore.add(before.block);
				group.recs.push(rec);
				group.records.set(before.block, rec);
			}
		}
	}
	unmeasured = null;
	const participants = [...groups.values()].filter(
		(group) =>
			group.valid && (!hasScopedBoundary || group.recs.length > 0 || group.planned.size > 0),
	);
	const documents = new Map<VTDocument, VtRec[]>();
	const captureOwners = new Set(participants.map((group) => group.owner));
	for (const group of participants) {
		const owner = vtOwnerDocument(group.owner);
		const recs = documents.get(owner);
		if (recs === undefined) documents.set(owner, [...group.recs]);
		else recs.push(...group.recs);
	}
	const restore = (group: VtGroup): void => {
		vtRevertNames(group.recs);
		group.restoreRoot?.();
		group.restoreRoot = null;
	};
	const commit = (): Map<VTDocument, MutationRecord[]> => {
		const mutations = new Map<VTDocument, MutationRecord[]>();
		if (workDone) return mutations;
		workDone = true;
		for (const group of participants) restore(group);
		const observers = [...documents].map(
			([owner, recs]) => [owner, vtObserveChanges(owner, recs)] as const,
		);
		VT_DRAIN = true;
		layoutCapture = beginDeferredLayoutCapture(
			() => vtInterrupt(),
			participants.length > 0 && !passivesReleased,
		);
		const previousFlush = inFlush;
		inFlush = true;
		held = releaseHeldRootRenders(held);
		try {
			try {
				commitHeldRootRenders(held, layoutCapture);
			} finally {
				commitEffects();
			}
		} catch (error) {
			drainError ??= { error };
		} finally {
			inFlush = previousFlush;
			endDeferredLayoutCapture(layoutCapture);
			VT_DRAIN = false;
		}
		for (const [owner, observe] of observers) mutations.set(owner, observe());
		return mutations;
	};
	const completeLayout = (): void => {
		if (layoutCapture === null || layoutCapture.completed) return;
		const observers = [...documents].map(([owner, recs]) => vtObserveChanges(owner, recs));
		VT_DRAIN = true;
		try {
			if (CLIENT_CACHE_DRIVER) CLIENT_CACHE_DRIVER.layout(held, true);
			completeDeferredLayouts(layoutCapture, interrupted);
		} catch (error) {
			drainError ??= { error };
		} finally {
			if (CLIENT_CACHE_DRIVER) CLIENT_CACHE_DRIVER.layout(held, false);
			VT_DRAIN = false;
			for (const observe of observers) observe();
		}
	};
	const releasePassives = (): void => {
		if (passivesReleased) return;
		passivesReleased = true;
		if (PASSIVE_EFFECTS && layoutCapture !== null) releaseDeferredPassives(layoutCapture);
	};
	const update = (): void => {
		if (updateDone) return;
		updateDone = true;
		const before = [...documents.keys()].map((owner) => ({
			owner,
			fontsLoaded: owner.fonts?.status === 'loaded',
			navigation: (
				owner.defaultView as
					| (Window & {
							navigation?: { transition?: { finished: Promise<unknown> } | null };
					  })
					| null
			)?.navigation?.transition,
		}));
		const mutations = commit();
		const resources: Promise<void>[] = [];
		for (const item of before) {
			const waiting = vtWaitForResources(
				item.owner,
				item.fontsLoaded,
				mutations.get(item.owner) ?? [],
				captureOwners,
			);
			if (waiting !== null) resources.push(waiting);
		}
		const finalize = (): void => {
			if (!interrupted) {
				let blocksByOwner: Map<VTOwner, Block[]> | undefined;
				if (participants.length > 1 || unrelated !== null) {
					blocksByOwner = new Map();
					for (const group of participants) blocksByOwner.set(group.owner, []);
					for (const block of VT_REGISTRY) {
						// An unrelated boundary has no old capture, so finalize would read it as entering.
						if (block.disposed || unrelated?.has(block)) continue;
						const owner = vtScopeForBlock(block);
						if (owner !== null) blocksByOwner.get(owner)?.push(block);
					}
				}
				for (const group of participants) {
					if (!group.interrupted && !group.settled)
						vtFinalizeGroup(group, types, blocksByOwner?.get(group.owner));
				}
			}
			if (drainError !== null) throw drainError.error;
		};
		const afterResources = (): void | Promise<void> => {
			completeLayout();
			if (interrupted) return;
			const navigation = before.flatMap((item) =>
				item.navigation == null ? [] : [item.navigation.finished],
			);
			if (navigation.length > 0) return Promise.allSettled(navigation).then(finalize);
			finalize();
		};
		try {
			const waiting =
				resources.length > 0
					? Promise.allSettled(resources).then(afterResources)
					: afterResources();
			if (waiting === undefined) {
				resolveUpdate();
				return;
			}
			Promise.race([
				waiting,
				new Promise<void>((resolve) => {
					cancelWait = resolve;
				}),
			]).then(
				() => {
					cancelWait = null;
					resolveUpdate();
				},
				(error) => {
					cancelWait = null;
					rejectUpdate(error);
				},
			);
		} catch (error) {
			rejectUpdate(error);
		}
	};
	function interrupt(): void {
		if (draining) {
			interruptRequested = true;
			return;
		}
		if (interrupted) return;
		interrupted = true;
		cancelWait?.();
		commit();
		completeLayout();
		releasePassives();
		for (const group of participants) {
			group.interrupted = true;
			group.skipRequested = true;
			restore(group);
			group.handle?.skipTransition();
		}
		resolveUpdate();
		vtCompleteCapture(capture);
	}
	// The tree was prepared before any native capture, so a render error is
	// already known here. It belongs to the caller exactly as on an unwrapped
	// commit (uncaught, or collected by act()); publish the prepared work and
	// rethrow rather than starting an animation whose rejection would demote
	// the error to a recoverable report.
	if (drainError !== null || interruptRequested) {
		interrupt();
		if (drainError === null) return;
		throw drainError.error;
	}
	if (participants.length === 0) {
		commit();
		completeLayout();
		resolveUpdate();
		vtCompleteCapture(capture);
		rethrowDrainError();
		return;
	}
	let pendingReady = participants.length;
	let pendingFinished = participants.length;
	let documentsStarted = false;
	let elementsStarted = false;
	const ready = (): void => {
		if (--pendingReady === 0) vtCompleteCapture(capture);
	};
	const finish = (group: VtGroup): void => {
		if (group.settled) return;
		group.settled = true;
		restore(group);
		for (const cleanup of group.cleanups) {
			try {
				cleanup();
			} catch (error) {
				vtReportError(error, group.recs, group.skipRequested);
			}
		}
		group.cleanups.length = 0;
		for (const animation of group.animations) {
			try {
				animation.cancel();
			} catch (error) {
				vtReportError(error, group.recs, group.skipRequested);
			}
		}
		group.animations.length = 0;
		if (group.session !== null) vtFinishHandle(group.session);
		if (--pendingFinished === 0) releasePassives();
	};
	const progress = (): void => {
		if (!elementsStarted) return;
		// A document callback can block a later element callback. Enter every
		// element callback before starting documents, then publish the shared plan.
		if (!documentsStarted) {
			if (
				VT_SCOPE_DRIVER &&
				participants.some((group) => group.owner.nodeType !== 9 && !group.arrived)
			)
				return;
			documentsStarted = true;
			for (const group of participants) if (group.owner.nodeType === 9) start(group);
		}
		if (participants.every((group) => group.arrived)) {
			if (participants.every((group) => group.settled)) interrupt();
			else update();
		}
	};
	const start = (group: VtGroup): void => {
		let reported = false;
		let reportedError: unknown;
		const report = (error: unknown): void => {
			if (reported && error === reportedError) return;
			reported = true;
			reportedError = error;
			vtReportError(error, group.recs, group.skipRequested, group.planned.keys());
		};
		let handle: VTHandle;
		try {
			handle = vtStartNative(
				group.owner,
				() => {
					group.arrived = true;
					progress();
					return updateResult;
				},
				types,
			);
		} catch (error) {
			report(error);
			group.arrived = true;
			group.interrupted = true;
			restore(group);
			ready();
			finish(group);
			progress();
			return;
		}
		group.handle = handle;
		const session = (group.session = vtRegisterHandle(group.owner, handle, () => {
			group.interrupted = true;
			group.skipRequested = true;
			restore(group);
			releasePassives();
		}));
		if (group.skipRequested || interrupted) handle.skipTransition();
		handle.ready
			.then(
				() => {
					restore(group);
					if (group.interrupted || group.settled) return;
					capture.committed = true;
					session.release = releasePassives;
					if (VT_CALLBACK_DRIVER) {
						for (const activation of group.acts) {
							if (group.interrupted || group.settled) break;
							const cleanup = VT_CALLBACK_DRIVER.fire(activation.kind, activation.rec, types);
							if (cleanup !== undefined) group.cleanups.push(cleanup);
						}
					}
					const owner = vtOwnerDocument(group.owner);
					const root =
						group.owner.nodeType === 9 ? owner.documentElement : (group.owner as Element);
					for (const animation of root.getAnimations?.({ subtree: true }) ?? []) {
						const effect = animation.effect as (KeyframeEffect & { pseudoElement?: string }) | null;
						if (effect?.target === root && effect.pseudoElement?.startsWith('::view-transition')) {
							group.animations.push(animation);
							vtPruneStaticDimensions(effect, owner);
						}
					}
				},
				(error) => {
					group.arrived = true;
					group.interrupted = true;
					restore(group);
					progress();
					report(drainError === null ? error : drainError.error);
				},
			)
			.catch(report)
			.then(ready);
		handle.finished.then(
			() => finish(group),
			(error) => {
				finish(group);
				report(drainError === null ? error : drainError.error);
			},
		);
	};
	const startCaptures = (): void => {
		if (interrupted) return;
		// Preparation can move a portal into an owner that was absent from the
		// queued tree. Keep its DOM plan private until that owner is available.
		const handles = vtActiveHandles(captureOwners);
		if (handles.size > 0) {
			vtWaitForHandles(handles, captureOwners);
			Promise.allSettled([...handles].map((handle) => handle.finished)).then(startCaptures);
			return;
		}
		for (const group of participants) vtPrepareGroup(group, types);
		if (VT_SCOPE_DRIVER)
			for (const group of participants) if (group.owner.nodeType !== 9) start(group);
		elementsStarted = true;
		progress();
		if (participants.every((group) => group.settled) && drainError !== null) throw drainError.error;
	};
	startCaptures();
}

/** Drain pending passive effects ahead of a render pass (see flush()). */
function drainPassivesBeforeRender(): void {
	if (PASSIVE_EFFECTS && (effectQueues[PASSIVE].length > 0 || pendingPassiveUnmounts.length > 0)) {
		if (DEFERRED_LAYOUT_DRIVER && DEFERRED_LAYOUT_DRIVER.holdPassivesBeforeRender()) return;
		drainPassiveEffects();
	}
}

/**
 * Runs the optional callback and synchronously drains scheduled renders and
 * insertion/layout work.
 * Newly queued passive effects retain Octane's post-paint scheduling. Bypasses the microtask-batched flush — used by the benchmark
 * timing rig to measure operation wall-clock without microtask coalescing. Also the
 * controlled-restore commit path: maybeFlushDiscrete flushes through here at the
 * outermost boundary of a discrete event that armed a controlled `value`/`checked`
 * restore, so the restore compares the DOM against freshly committed state.
 */
export function flushSync(fn?: null): undefined;
export function flushSync<T>(fn: () => T): T;
export function flushSync<T>(fn?: (() => T) | null): T | void {
	const callback = fn ?? noop;
	if (
		process.env.NODE_ENV !== 'production' &&
		(CURRENT_BLOCK !== null || EFFECT_BODY_DEPTH > 0 || REF_CALLBACK_DEPTH > 0)
	) {
		console.error(
			'flushSync was called while rendering or running a lifecycle callback. Move the call to an event or scheduled task.',
		);
	}
	// Already inside a flush — a DISCRETE event the browser dispatched
	// synchronously from a commit-phase DOM mutation (maybeFlushDiscrete), or a
	// user flushSync inside a lifecycle. React cannot flush while already
	// rendering: run the callback and let the AMBIENT flush drain whatever it
	// schedules — drainQueue picks up mid-pass appends, and the microtask
	// scheduler backstops work queued after the render pass (see `inFlush`).
	// The engine registers its batch hooks once; bundles without it call fn directly.
	//
	// A `readLayout` task is the same case: a commit there would write between
	// the queued reads, so its updates commit in the microtask after the queue.
	// 1 is RenderingPhase.READ: a literal keeps that object out of every bundle.
	if (process.env.NODE_ENV !== 'production' && queuePhase === 1) {
		console.error(
			'flushSync was called from a readLayout task. Its updates commit after the queued layout work, so that the remaining reads do not each lay out again.',
		);
	}
	if (inFlush || queuePhase === 1) return nativeBatchHooks ? runNativeBatch(callback) : callback();
	// A preparing view transition is skipped so the sync drain can commit now.
	// A running animation survives; the urgent update changes the live DOM under it.
	if (VIEW_TRANSITION_DRIVER) VIEW_TRANSITION_DRIVER.interrupt();
	const prevSync = syncFlush;
	const prevDiscrete = DISCRETE_FLUSH;
	const queuedBefore = QUEUE.length + ROOT_RENDER_TRANSACTIONS.length;
	syncFlush = true;
	let result: T | void;
	try {
		try {
			// Only writes inside the callback can take over a dehydrated arm.
			const firstBatch = STORE_USED && hydrationStarted ? FLUSHED_TRANSITION_BATCHES.length : 0;
			result = nativeBatchHooks ? runNativeBatch(callback) : callback();
			if (STORE_USED && hydrationStarted && HYDRATION_SUSPENSE) {
				for (let i = firstBatch; i < FLUSHED_TRANSITION_BATCHES.length; i++)
					HYDRATION_SUSPENSE.flushStores(FLUSHED_TRANSITION_BATCHES[i]);
			}
			// Work the callback queued is sync, as in React; work already waiting is
			// not, unless a discrete dispatch left it (maybeFlushDiscrete drains here).
			if (
				QUEUE.length + ROOT_RENDER_TRANSACTIONS.length > queuedBefore ||
				SEEN_DISCRETE_DISPATCHES !== DISCRETE_DISPATCH_COUNT
			) {
				SEEN_DISCRETE_DISPATCHES = DISCRETE_DISPATCH_COUNT;
				DISCRETE_FLUSH = true;
			}
			// flushSync drains both priorities, including transitions waiting for their task.
			if (TRANSITION_ROOT_DRIVER) TRANSITION_ROOT_DRIVER.preemptAll();
			if (TRANSITION_TASK_DRIVER) TRANSITION_TASK_DRIVER.adopt(true);
			// `inFlush` guards only the DRAIN below, not fn(): a nested flushSync
			// inside fn still flushes inline (React isn't "rendering" during the
			// callback), while one landing inside the drain defers (guard above).
			inFlush = true;
			// The drain is a commit of its own, outside the phase of an effect that
			// called flushSync: its ref callbacks and store checks are not passive work.
			const effectPhase = CURRENT_EFFECT_PHASE;
			CURRENT_EFFECT_PHASE = -1;
			let pendingError: { err: any } | null = null;
			try {
				// Drain anything scheduled by fn (same ancestor-first, coalescing drain as flush()).
				// Octane drains insertion + layout synchronously. Newly queued passive
				// effects retain the documented post-paint policy in commitEffects.
				if (QUEUE.length > 0) drainPassivesBeforeRender();
				const focused = FOCUS_ENABLED && QUEUE.length !== 0 ? captureQueuedFocusSelection() : null;
				pendingError = FOCUS_ENABLED ? drainQueueWithFocus(focused) : drainQueue();
				if (FOCUS_ENABLED && focused !== null) restoreQueuedFocusSelection(focused);
				commitEffects();
				// A sync-committed effect (a LAYOUT effect calling setState) can schedule MORE
				// renders. While `syncFlush` is set, scheduleRender pushes to QUEUE without arming a
				// microtask. React's flushSync drains such layout-effect cascades SYNCHRONOUSLY —
				// needed so derived layout state (e.g. a presence/exit-animation gate) is committed
				// before flushSync returns. Revisiting a block does not prove a loop:
				// finite layout measurements can update the same parent several times.
				// Drain those passes before DOM observers can see intermediate state.
				// The existing nested-update guard and LAYOUT_CASCADE_LIMIT bound loops;
				// any remaining work retains its per-chain count in the async scheduler.
				// Keep both queue checks inline to avoid extra calls on ordinary commits.
				if (
					QUEUE.length > 0 ||
					ROOT_RENDER_TRANSACTIONS.length > 0 ||
					(LAYOUT_SNAPSHOT_DRIVER ? LAYOUT_SNAPSHOT_DRIVER.pending !== null : false)
				)
					pendingError = drainLayoutUpdates(pendingError);
			} finally {
				inFlush = false;
				if (VIEW_TRANSITION_DRIVER) VIEW_TRANSITION_DRIVER.endCue();
				if (
					TRANSITION_ROOT_DRIVER &&
					(FLUSHED_TRANSITION_BATCHES.length !== 0 || CONSUMED_TRANSITION_BLOCKS !== null) &&
					TRANSITION_QUEUE.length === 0 &&
					!TRANSITION_ROOT_DRIVER.hasPaused()
				)
					clearFlushedTransitions();
				CURRENT_EFFECT_PHASE = effectPhase;
				if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
					__devtoolsNotifyFlush();
			}
			if (
				!scheduled &&
				(QUEUE.length > 0 ||
					ROOT_RENDER_TRANSACTIONS.length > 0 ||
					(LAYOUT_SNAPSHOT_DRIVER ? LAYOUT_SNAPSHOT_DRIVER.pending !== null : false))
			) {
				scheduled = true;
				queueMicrotask(flush);
			}
			if (pendingError !== null) throw pendingError.err;
		} finally {
			syncFlush = prevSync;
			DISCRETE_FLUSH = prevDiscrete;
		}
	} catch (error) {
		if (CONTROLLED_RESTORE_DRIVER) rethrowAfterControlledRestore(error);
		throw error;
	}
	if (CONTROLLED_RESTORE_DRIVER) CONTROLLED_RESTORE_DRIVER.restore();
	return result;
}

// Queued detach positions by target: one index, or every index once a target has
// several. Reused, so a commit that both detaches and attaches allocates nothing.
const DETACHES_BY_TARGET = /* @__PURE__ */ new Map<unknown, number | number[]>();

/**
 * A host can render again before its commit drains its refs, since a
 * cross-component render-time update joins the drain. A ref from its earlier
 * pass then has both an attach and a detach queued, and React never calls a ref
 * whose attach did not commit. A committed ref that a later pass restores queues
 * the same pair in the other order. Per (ref, target), queued detaches and
 * attaches alternate, so each pair nets to nothing: drop both. A Fragment's mount
 * attach reads its ref when it runs, so it pairs with its instance's first
 * queued detach. An Activity reveal queues that attach too, for an instance
 * whose committed ref may still be connected; that one pairs with nothing.
 */
function dropUncommittedRefPairs(
	detaches: any[],
	skipped: RefAttach[] | null,
	attaches = refAttachQueue,
): void {
	const byTarget = DETACHES_BY_TARGET;
	for (let i = 0; i < detaches.length; i += 4) {
		const queued = byTarget.get(detaches[i + 1]);
		if (queued === undefined) byTarget.set(detaches[i + 1], i);
		else if (typeof queued === 'number') byTarget.set(detaches[i + 1], [queued, i]);
		else queued.push(i);
	}
	// Earlier skipped attaches own the first matching detaches. The current
	// attach queue may contain a later occurrence of the same pair.
	if (skipped !== null) pairRefAttaches(detaches, skipped);
	pairRefAttaches(detaches, attaches);
	byTarget.clear();
}

/**
 * Drop the ref work of a render whose content stays as it rendered. A ref from before that
 * render still gets its detach, and one that only got as far as the queue isn't attached.
 */
export function dropRefWork(capture: OffscreenCapture, attachesFrom = 0, detachesFrom = 0): void {
	const attaches = capture.refs.splice(attachesFrom);
	const detaches = capture.detaches?.splice(detachesFrom) ?? [];
	dropUncommittedRefPairs(detaches, null, attaches);
	for (const entry of attaches) markRefUnattached(entry);
	const target = WIP_CAPTURE === null ? refDetachQueue : (WIP_CAPTURE.detaches ??= []);
	for (const entry of detaches) target.push(entry);
}

function pairRefAttaches(detaches: any[], attaches: RefAttach[]): void {
	const byTarget = DETACHES_BY_TARGET;
	let write = 0;
	for (let read = 0; read < attaches.length; read++) {
		const entry = attaches[read];
		const queued = byTarget.get(entry.el);
		if (queued !== undefined) {
			const live =
				FRAGMENT_REF_TRAMPOLINE !== null &&
				entry.ref === FRAGMENT_REF_TRAMPOLINE &&
				(activityRefState ? activityRefState.get(entry.el)?.connected : null) == null;
			if (typeof queued === 'number') {
				if (live || detaches[queued] === entry.ref) {
					detaches[queued] = null;
					byTarget.delete(entry.el);
					continue;
				}
			} else {
				const k = live ? 0 : queued.findIndex((i) => detaches[i] === entry.ref);
				if (k !== -1 && k < queued.length) {
					detaches[queued[k]] = null;
					queued.splice(k, 1);
					continue;
				}
			}
		}
		attaches[write++] = entry;
	}
	attaches.length = write;
}

export function drainQueuedRefDetaches(): void {
	if (refDetachQueue.length === 0) return;
	const q = refDetachQueue.splice(0);
	const skipped = HOSTED_REF_DRIVER ? HOSTED_REF_DRIVER.skipped : null;
	if (REF_ATTACH_DRIVER && (refAttachQueue.length !== 0 || skipped !== null))
		dropUncommittedRefPairs(q, skipped);
	for (let i = 0; i < q.length; i += 4) {
		try {
			REF_CALLBACK_DEPTH++;
			try {
				commitRef(q[i], null, q[i + 1]);
			} finally {
				REF_CALLBACK_DEPTH--;
			}
		} catch (err) {
			if (err instanceof MaximumUpdateDepthError) throw err;
			// A throwing ref detach must not abort the commit (the remaining detaches
			// + attaches still run) — route to the deletion's boundary like React,
			// reporting through the owning root's callbacks either way.
			const handler = q[i + 2] as TryHandler | null;
			const owner = q[i + 3] as Block | null;
			if (handler !== null) {
				reportEffectError(owner, err, handler);
			} else if (!reportUncaughtError(owner, err)) console.error(err);
		}
	}
}

/** Drain queued mount ref attaches in React's post-order (descendant-before-ancestor). */
export function drainQueuedRefAttaches(): void {
	if (refAttachQueue.length === 0) return;
	const q = refAttachQueue.splice(0);
	// ES stable sort preserves the queue's DFS/source order for disjoint subtrees;
	// comparePostOrder moves only descendants ahead of their queued ancestors.
	// Entries with one immediate parent are siblings (or on the same block), so
	// every comparison is zero and their existing block order is already final.
	// postOrderHostRefs then orders the hosts within each block.
	if (q.length > 1) {
		const parent = q[0].block?.parentBlock ?? null;
		for (let i = 1; i < q.length; i++) {
			if ((q[i].block?.parentBlock ?? null) !== parent) {
				q.sort(compareRefPostOrder);
				break;
			}
		}
		postOrderHostRefs(q);
	}
	const pending =
		HOSTED_REF_DRIVER && RENDERER_REGION_OWNER_COUNT ? HOSTED_REF_DRIVER.iterate(q) : q;
	for (const r of pending) {
		// Skip attaches whose owning subtree was unmounted earlier in THIS flush
		// (e.g. a try boundary caught a mount-time throw and ran unmountBlock +
		// the ref-detach cleanup). Without this guard the deferred attach would
		// re-run on a torn-down node — firing a callback ref on a dead element and
		// resurrecting an object ref the cleanup just nulled.
		if (blockSubtreeDisposed(r.block)) continue;
		if (NATIVE_READ_PUBLICATIONS && !NATIVE_READ_PUBLICATIONS.publicationCurrent(r)) {
			NATIVE_READ_PUBLICATIONS.deferRef(
				r,
				r.el,
				FRAGMENT_REF_TRAMPOLINE !== null && r.ref === FRAGMENT_REF_TRAMPOLINE
					? (r.el as FragmentInstance)._currentRef
					: r.ref,
			);
			continue;
		}
		// The commit's writes set the ref of a spread, also in hidden content.
		if (
			UNATTACHED_REFS !== null &&
			SCHEDULED_VISIBILITY_DRIVER &&
			SCHEDULED_VISIBILITY_DRIVER.holdRef &&
			SCHEDULED_VISIBILITY_DRIVER.holdRef(r)
		)
			continue;
		const activity = activityRefState ? activityRefState.get(r.el) : undefined;
		if (activity !== undefined && findHiddenActivity(r.block) !== null) {
			activity.hidden = true;
			continue;
		}
		try {
			if (NATIVE_READ_PUBLICATIONS) NATIVE_READ_PUBLICATIONS.forgetUnpublishedRef(r.el);
			REF_CALLBACK_DEPTH++;
			try {
				commitRef(r.ref, r.el, undefined, r.block);
			} finally {
				REF_CALLBACK_DEPTH--;
			}
		} catch (err) {
			if (err instanceof MaximumUpdateDepthError) throw err;
			const handler = findTryHandler(r.block);
			if (handler) {
				reportEffectError(r.block, err, handler, true);
			} else if (!reportUncaughtError(r.block, err)) console.error(err);
		}
	}
}
let refStateUpdates: Map<StateSlot<unknown>, RefStateUpdate> | null = null;
let collectingRefStateUpdates = false;

function drainCommitRefs(
	initialUpdates: Map<StateSlot<unknown>, RefStateUpdate> | null = null,
): void {
	const previousUpdates = refStateUpdates;
	const previousCollecting = collectingRefStateUpdates;
	refStateUpdates = initialUpdates;
	collectingRefStateUpdates = true;
	try {
		if (drainRefDetaches) drainRefDetaches();
		drainRefAttaches();
	} finally {
		const updates = refStateUpdates as Map<StateSlot<unknown>, RefStateUpdate> | null;
		refStateUpdates = previousUpdates;
		collectingRefStateUpdates = previousCollecting;
		if (updates !== null) {
			// These are still ref-caused updates even though the callbacks have
			// returned. Preserve their recursion budget and profiling provenance.
			REF_CALLBACK_DEPTH++;
			try {
				for (const [state, update] of updates) {
					if (update.block.disposed || Object.is(state.value, update.previous)) continue;
					if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
						__profileSchedule(update.block, 'state', update.profileSlot);
					scheduleRender(update.block);
				}
			} finally {
				REF_CALLBACK_DEPTH--;
			}
		}
	}
}

// Optional commit-phase capture. Ordinary renders allocate nothing and take
// only the null guards below. A captured mutation phase has already committed
// its DOM; its layout phase must complete before another commit starts effects.
let DEFERRED_LAYOUT_CAPTURE: DeferredLayoutCapture | null = null;
let PENDING_DEFERRED_LAYOUT: DeferredLayoutCapture | null = null;
let COMPLETING_DEFERRED_LAYOUT: DeferredLayoutCapture | null = null;
let DEFERRED_LAYOUT_HELD_WORK: Set<Block> | null = null;

function ensureDeferredLayoutDriver(): void {
	if (!DEFERRED_LAYOUT_DRIVER) {
		DEFERRED_LAYOUT_DRIVER = {
			beforeCommit() {
				const pending = PENDING_DEFERRED_LAYOUT;
				if (pending === null || DEFERRED_LAYOUT_CAPTURE !== null) return;
				try {
					pending.onInterrupt?.();
				} finally {
					completeDeferredLayouts(pending, true);
				}
			},
			capturing: () => DEFERRED_LAYOUT_CAPTURE !== null,
			defer(mutationBatch, caughtReports) {
				const capture = DEFERRED_LAYOUT_CAPTURE;
				if (capture === null) return false;
				deferCommitLayout(capture, mutationBatch, caughtReports);
				return true;
			},
			schedulePending(block) {
				// A new ref/layout write promotes an already queued block into this
				// synchronous cascade. Untouched foreign work keeps its later batch.
				const capture = DEFERRED_LAYOUT_CAPTURE;
				if (capture !== null) (capture.pendingWork ??= new Set()).add(block);
				else if (PENDING_DEFERRED_LAYOUT?.pendingWork?.delete(block) && !scheduled) {
					// The original microtask yielded for resources. A later write to
					// that same pending block must arm a fresh interruption check.
					scheduled = true;
					queueMicrotask(flush);
				}
				if (DEFERRED_LAYOUT_HELD_WORK?.delete(block)) QUEUE.push(block);
			},
			discardRefs(root) {
				const capture = PENDING_DEFERRED_LAYOUT;
				if (REF_ATTACH_DRIVER && capture !== null)
					discardSubtreeRefAttachesFrom(capture.refs, root);
			},
			holdPassivesBeforeRender() {
				const capture = COMPLETING_DEFERRED_LAYOUT;
				if (capture === null) return false;
				if (PASSIVE_EFFECTS) captureDeferredPassives(capture);
				return true;
			},
			holdsPendingQueue() {
				const capture = PENDING_DEFERRED_LAYOUT;
				if (
					capture === null ||
					capture.completed ||
					(QUEUE.length === 0 && ROOT_RENDER_TRANSACTIONS.length === 0)
				)
					return false;
				for (const block of QUEUE) if (capture.pendingWork?.has(block) !== true) return false;
				for (const transaction of ROOT_RENDER_TRANSACTIONS)
					if (capture.transactions?.has(transaction) !== true) return false;
				return true;
			},
			recordRootTransaction(transaction) {
				const capture = DEFERRED_LAYOUT_CAPTURE;
				if (capture !== null) (capture.transactions ??= new Set()).add(transaction);
			},
		};
	}
}

function beginDeferredLayoutCapture(
	onInterrupt?: () => void,
	retainPassives = false,
): DeferredLayoutCapture {
	ensureDeferredLayoutDriver();
	const previous = PENDING_DEFERRED_LAYOUT;
	if (previous !== null && DEFERRED_LAYOUT_CAPTURE === null) {
		try {
			previous.onInterrupt?.();
		} finally {
			completeDeferredLayouts(previous, true);
		}
	}
	const capture: DeferredLayoutCapture = {
		commits: [],
		refs: [],
		refUpdates: null,
		stores: [],
		adoptions: [],
		passives: [],
		passiveUnmounts: [],
		retainPassives,
		onInterrupt,
		pendingWork: null,
		transactions: null,
		completed: false,
	};
	DEFERRED_LAYOUT_CAPTURE = capture;
	PENDING_DEFERRED_LAYOUT = capture;
	return capture;
}

function endDeferredLayoutCapture(capture: DeferredLayoutCapture): void {
	if (DEFERRED_LAYOUT_CAPTURE === capture) DEFERRED_LAYOUT_CAPTURE = null;
}

function deferCommitLayout(
	capture: DeferredLayoutCapture,
	mutationBatch: PendingEffect[] | null,
	caughtReports: InlineCaughtErrorReport[] | null,
): void {
	if (mutationBatch !== null || caughtReports !== null)
		capture.commits.push({ mutationBatch, caughtReports });
	// Detaches remain in the mutation phase. Keep ref-caused state writes
	// coalesced with the eventual attaches without retaining ambient state over
	// the asynchronous readiness interval.
	const previousUpdates = refStateUpdates;
	const previousCollecting = collectingRefStateUpdates;
	refStateUpdates = capture.refUpdates;
	collectingRefStateUpdates = true;
	try {
		if (drainRefDetaches) drainRefDetaches();
	} finally {
		capture.refUpdates = refStateUpdates;
		refStateUpdates = previousUpdates;
		collectingRefStateUpdates = previousCollecting;
		for (const ref of refAttachQueue) capture.refs.push(ref);
		refAttachQueue.length = 0;
		if (STORE_SYNC_ENABLED) {
			for (const store of storeSyncQueue) capture.stores.push(store);
			storeSyncQueue.length = 0;
		}
		if (hydrationStarted && NATIVE_ADOPTION_RELEASES !== null) {
			for (const adoption of NATIVE_ADOPTION_RELEASES) capture.adoptions.push(adoption);
			NATIVE_ADOPTION_RELEASES = null;
		}
		if (PASSIVE_EFFECTS) captureDeferredPassives(capture);
	}
}

/** Accept only roots rendered synchronously by this native mutation phase. */
/** Commit one root's finished transaction now, leaving the others queued. */
function commitRootAlone(transaction: RootRenderTransaction): void {
	const others = ROOT_RENDER_TRANSACTIONS.filter((queued) => queued !== transaction);
	ROOT_RENDER_TRANSACTIONS = [transaction];
	try {
		commitRootRenders();
	} finally {
		ROOT_RENDER_TRANSACTIONS = others.concat(ROOT_RENDER_TRANSACTIONS);
	}
}

function acceptDeferredRootTransactions(capture: DeferredLayoutCapture): void {
	if (capture.transactions === null || ROOT_RENDER_TRANSACTIONS.length === 0) return;
	const foreign: RootRenderTransaction[] = [];
	const owned: RootRenderTransaction[] = [];
	for (const transaction of ROOT_RENDER_TRANSACTIONS) {
		if (capture.transactions.has(transaction)) owned.push(transaction);
		else foreign.push(transaction);
	}
	if (owned.length === 0) return;
	ROOT_RENDER_TRANSACTIONS = owned;
	try {
		commitRootRenders();
	} finally {
		ROOT_RENDER_TRANSACTIONS = foreign.concat(ROOT_RENDER_TRANSACTIONS);
	}
}

/** Complete at most once, either after readiness or before interrupting work. */
function completeDeferredLayouts(capture: DeferredLayoutCapture, interrupted = false): void {
	if (capture.completed) {
		if (PASSIVE_EFFECTS && interrupted) releaseDeferredPassives(capture);
		return;
	}
	try {
		capture.completed = true;
		if (interrupted) capture.retainPassives = false;
		if (PENDING_DEFERRED_LAYOUT === capture) PENDING_DEFERRED_LAYOUT = null;
		const previousFlush = inFlush;
		inFlush = true;
		const previousCompleting = COMPLETING_DEFERRED_LAYOUT;
		const previousHeldWork = DEFERRED_LAYOUT_HELD_WORK;
		// This capture must settle only its own reads and corrective writes.
		const previousSnapshots = LAYOUT_SNAPSHOT_DRIVER ? LAYOUT_SNAPSHOT_DRIVER.pending : null;
		if (LAYOUT_SNAPSHOT_DRIVER) LAYOUT_SNAPSHOT_DRIVER.pending = null;
		const heldWork: Block[] = [];
		if (!interrupted) {
			const queued = QUEUE.splice(0);
			for (const block of queued) {
				if (capture.pendingWork?.has(block)) QUEUE.push(block);
				else heldWork.push(block);
			}
		}
		capture.pendingWork = null;
		const heldTransactions: RootRenderTransaction[] = [];
		if (!interrupted) {
			const transactions = ROOT_RENDER_TRANSACTIONS;
			ROOT_RENDER_TRANSACTIONS = [];
			for (const transaction of transactions) {
				if (capture.transactions?.has(transaction)) ROOT_RENDER_TRANSACTIONS.push(transaction);
				else heldTransactions.push(transaction);
			}
			QUEUE_REINDEX_EPOCH++;
			COMPLETING_DEFERRED_LAYOUT = capture;
			DEFERRED_LAYOUT_HELD_WORK = new Set(heldWork);
		}
		const nativeFrame = NATIVE_READ_DRIVER ? NATIVE_READ_DRIVER.pauseLifecycle() : -1;
		// These are the commit's own refs and layout effects, so they run outside any
		// transition, as in commitEffects. An interruption from a commit flushed
		// inside startTransition must not stage their updates into that transition.
		const transitionDepth = TRANSITION_DEPTH;
		const actionBatch = ACTIVE_TRANSITION_ACTION_BATCH;
		TRANSITION_DEPTH = 0;
		ACTIVE_TRANSITION_ACTION_BATCH = null;
		EFFECT_COMMIT_DEPTH++;
		try {
			if (REF_ATTACH_DRIVER || drainRefDetaches) {
				// A direct root commit can arrive while readiness was pending. Its live
				// ref attaches must stay after those from the already committed mutation.
				const laterRefs = REF_ATTACH_DRIVER ? refAttachQueue.splice(0) : null;
				if (REF_ATTACH_DRIVER) {
					for (const ref of capture.refs) refAttachQueue.push(ref);
					capture.refs.length = 0;
				}
				try {
					drainCommitRefs(capture.refUpdates);
				} finally {
					capture.refUpdates = null;
					if (laterRefs !== null) for (const ref of laterRefs) refAttachQueue.push(ref);
				}
			}
			if (FRAGMENT_REF_TRAMPOLINE) reapplyFragmentBindings();
			for (const commit of capture.commits) {
				if (commit.mutationBatch !== null) runLayoutEffects(commit.mutationBatch);
				if (commit.caughtReports !== null) publishInlineCaughtErrorReports(commit.caughtReports);
			}
			capture.commits.length = 0;
			for (const adoption of capture.adoptions) adoption.release();
			capture.adoptions.length = 0;
			if (STORE_SYNC_ENABLED) {
				const laterStores = storeSyncQueue.splice(0);
				for (const store of capture.stores) storeSyncQueue.push(store);
				capture.stores.length = 0;
				try {
					drainStoreSyncs(capture.passives);
				} finally {
					for (const store of laterStores) storeSyncQueue.push(store);
				}
			}
			if (PASSIVE_EFFECTS && interrupted) restoreDeferredPassives(capture);
			if (
				QUEUE.length > 0 ||
				ROOT_RENDER_TRANSACTIONS.length > 0 ||
				(LAYOUT_SNAPSHOT_DRIVER ? LAYOUT_SNAPSHOT_DRIVER.pending !== null : false)
			) {
				const error = drainLayoutUpdates(null);
				if (error !== null) throw error.err;
			}
		} finally {
			capture.commits.length = 0;
			capture.refs.length = 0;
			capture.refUpdates = null;
			// A throwing layout callback must not strand resource leases or passive
			// cleanup. Return unfinished queues to the normal recovery commit.
			if (hydrationStarted && capture.adoptions.length > 0) {
				const pending = (NATIVE_ADOPTION_RELEASES ??= []);
				for (const adoption of capture.adoptions) pending.push(adoption);
				capture.adoptions.length = 0;
			}
			if (STORE_SYNC_ENABLED) {
				for (const store of capture.stores) storeSyncQueue.push(store);
				capture.stores.length = 0;
			}
			if (PASSIVE_EFFECTS) {
				if (capture.retainPassives) captureDeferredPassives(capture);
				else restoreDeferredPassives(capture);
			}
			if (!interrupted) {
				for (const block of heldWork) {
					if (DEFERRED_LAYOUT_HELD_WORK!.has(block) && block.pending && !block.disposed)
						QUEUE.push(block);
				}
				ROOT_RENDER_TRANSACTIONS = heldTransactions.concat(ROOT_RENDER_TRANSACTIONS);
				QUEUE_REINDEX_EPOCH++;
			}
			if (LAYOUT_SNAPSHOT_DRIVER && previousSnapshots !== null) {
				const remaining = LAYOUT_SNAPSHOT_DRIVER.pending;
				if (remaining !== null) {
					for (const [slot, effect] of remaining) previousSnapshots.set(slot, effect);
				}
				LAYOUT_SNAPSHOT_DRIVER.pending = previousSnapshots;
			}
			COMPLETING_DEFERRED_LAYOUT = previousCompleting;
			DEFERRED_LAYOUT_HELD_WORK = previousHeldWork;
			TRANSITION_DEPTH = transitionDepth;
			ACTIVE_TRANSITION_ACTION_BATCH = actionBatch;
			try {
				if (nativeFrame >= 0) NATIVE_READ_DRIVER!.resumeLifecycle(nativeFrame);
			} finally {
				try {
					finishEffectCommit();
				} finally {
					inFlush = previousFlush;
					// Pending snapshot reads need a scheduler turn after capture completion.
					if (
						!scheduled &&
						LAYOUT_SNAPSHOT_DRIVER !== null &&
						LAYOUT_SNAPSHOT_DRIVER.pending !== null
					)
						requestFlush();
				}
			}
		}
	} catch (error) {
		rethrowAfterControlledRestore(error);
	}
	if (CONTROLLED_RESTORE_DRIVER) CONTROLLED_RESTORE_DRIVER.restore();
}

export function commitEffects(): void {
	if (HOLDING_ROOT_COMMITS) return;
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		__profileCount(ProfileCounter.COMMIT_EFFECTS);
	// No-work fast path: every commit queue the drains below consume is empty —
	// the common case for a hydration adoption or an effect-free app's flush.
	// One combined check (module-scope length reads, same emptiness conditions
	// each drain tests individually) keeps the whole drain pipeline off this
	// path; only the passive hand-off below can still apply. INVARIANT: a drain
	// added to this function must also add its has-work condition here, or its
	// work is silently skipped whenever the other queues are empty. Its producer
	// must also install COMMIT_WORK: without it every queue is empty, so a bundle
	// whose producers are all absent drops the drains below.
	if (
		!COMMIT_WORK ||
		((!EFFECT_EVENT_UPDATES_USED || effectEventQueue.length === 0) &&
			(!EFFECT_EVENT_ACTIONS_USED || effectEventCommitActions.length === 0) &&
			(!MUTATION_EFFECTS ||
				(effectQueues[INSERTION].length === 0 && effectQueues[LAYOUT].length === 0)) &&
			(!REF_ATTACH_DRIVER || (refDetachQueue.length === 0 && refAttachQueue.length === 0)) &&
			(!STORE_SYNC_ENABLED || storeSyncQueue.length === 0) &&
			(!FRAGMENT_REF_TRAMPOLINE || activeFragments.size === 0) &&
			(!CONTROLLED_SYNCS_USED || !hasControlledSyncs()) &&
			(!hydrationStarted || NATIVE_ADOPTION_RELEASES === null))
	) {
		if (DEFERRED_LAYOUT_DRIVER && DEFERRED_LAYOUT_DRIVER.defer(null, null)) return;
		if (!COMMIT_WORK && hydrationStarted && NATIVE_ADOPTION_RELEASES !== null) {
			if (DEFERRED_LAYOUT_DRIVER) DEFERRED_LAYOUT_DRIVER.beforeCommit();
			const nativeFrame = NATIVE_READ_DRIVER ? NATIVE_READ_DRIVER.pauseLifecycle() : -1;
			const transitionDepth = TRANSITION_DEPTH;
			const actionBatch = ACTIVE_TRANSITION_ACTION_BATCH;
			TRANSITION_DEPTH = 0;
			ACTIVE_TRANSITION_ACTION_BATCH = null;
			EFFECT_COMMIT_DEPTH++;
			try {
				HYDRATION_DRIVER!.releaseNativeAdoptions();
			} finally {
				TRANSITION_DEPTH = transitionDepth;
				ACTIVE_TRANSITION_ACTION_BATCH = actionBatch;
				if (nativeFrame >= 0) NATIVE_READ_DRIVER!.resumeLifecycle(nativeFrame);
				if (BAGS_STAGED || COMMIT_ERROR_REPORTED) finishEffectCommit();
				else EFFECT_COMMIT_DEPTH--;
			}
		}
		if (
			DEFERRED_LAYOUT_DRIVER &&
			PASSIVE_EFFECTS &&
			(effectQueues[PASSIVE].length > 0 || pendingPassiveUnmounts.length > 0)
		)
			DEFERRED_LAYOUT_DRIVER.beforeCommit();
		if (
			PASSIVE_EFFECTS &&
			(effectQueues[PASSIVE].length > 0 || pendingPassiveUnmounts.length > 0) &&
			!passiveScheduled
		) {
			schedulePassiveFlush();
		}
		// Close this commit's share of the sync-callback chain inline: commits
		// are hot, and only a settled hold needs the out-of-line path.
		if (EFFECT_COMMIT_DEPTH === 0) {
			if (NESTED_UPDATE_SCHEDULED) NESTED_UPDATE_SCHEDULED = false;
			else if (!LAYOUT_SNAPSHOT_DRIVER || LAYOUT_SNAPSHOT_DRIVER.pending === null) {
				if (PASSIVE_EFFECTS && HELD_PASSIVE_CHAIN === NESTED_UPDATE_CHAIN_ID)
					settleNestedUpdateChain();
				else NESTED_UPDATE_CHAIN_ID++;
			}
		}
		return;
	}
	if (DEFERRED_LAYOUT_DRIVER) DEFERRED_LAYOUT_DRIVER.beforeCommit();
	const nativeFrame = NATIVE_READ_DRIVER ? NATIVE_READ_DRIVER.pauseLifecycle() : -1;
	// Like React, a commit clears the ambient transition: one flushed inside a
	// startTransition callback does not make its callbacks' updates transitions
	// or stage them into that Action. See inCommitCallback.
	const transitionDepth = TRANSITION_DEPTH;
	const actionBatch = ACTIVE_TRANSITION_ACTION_BATCH;
	TRANSITION_DEPTH = 0;
	ACTIVE_TRANSITION_ACTION_BATCH = null;
	EFFECT_COMMIT_DEPTH++;
	try {
		// React publishes every Effect Event body before any insertion/layout effect
		// can call an already-registered wrapper. Entries from failed or suspended
		// renders are filtered by their block's completed render version.
		if (EFFECT_EVENT_UPDATES_USED) drainEffectEventUpdates();
		// Activity visible→hidden work is transactionally deferred until the event
		// bodies above publish. Its layout cleanup therefore sees the fresh body while
		// the preserved DOM range is still connected, then the action hides that range.
		const caughtReports = EFFECT_EVENT_ACTIONS_USED ? drainEffectEventCommitActions() : null;
		// Controlled-form commit work FIRST: select projections must see the
		// options this render just built, and the dev missing-onInput check must
		// see the element's full listener set (see drainControlledSyncs).
		if (CONTROLLED_SYNCS_USED) drainControlledSyncs();
		// Mutation phase (React's commitMutationEffects): a per-scope walk over the
		// merged insertion+layout queues — each scope's insertion destroys, insertion
		// bodies, then its layout DESTROYS. Layout bodies wait for the layout phase
		// below; the returned batch carries them across the ref work.
		const mutationBatch = MUTATION_EFFECTS ? drainMutationEffects() : null;
		if (DEFERRED_LAYOUT_DRIVER && DEFERRED_LAYOUT_DRIVER.defer(mutationBatch, caughtReports))
			return;
		// Teardown ref detaches fire before this commit's attaches (mutation → layout),
		// so a ref moving between elements cycles null → new-node in one commit.
		if (REF_ATTACH_DRIVER || drainRefDetaches) drainCommitRefs();
		if (FRAGMENT_REF_TRAMPOLINE) reapplyFragmentBindings();
		// Layout phase (React's commitLayoutEffects): bodies only — every layout
		// cleanup already fired in the mutation walk, ref attaches just landed, so a
		// layout body sees populated refs and connected DOM.
		if (MUTATION_EFFECTS && mutationBatch !== null) runLayoutEffects(mutationBatch);
		if (EFFECT_EVENT_ACTIONS_USED && caughtReports !== null)
			publishInlineCaughtErrorReports(caughtReports);
		if (hydrationStarted) HYDRATION_DRIVER!.releaseNativeAdoptions();
		// After layout effects (so a sibling layout effect that mutates+notifies the
		// store has already run), reconcile each uSES consumer's committed snapshot
		// against the store and re-render any that tore. Mirrors React draining its
		// store-consistency checks right after commitLayoutEffects.
		if (STORE_SYNC_ENABLED) drainStoreSyncs();
		if (
			PASSIVE_EFFECTS &&
			(effectQueues[PASSIVE].length > 0 || pendingPassiveUnmounts.length > 0) &&
			!passiveScheduled
		) {
			schedulePassiveFlush();
		}
		// Only an outermost commit closes the chain. Commits nested in another
		// commit or in a passive drain (flushSync from a passive effect) never reset it.
		if (EFFECT_COMMIT_DEPTH === 1) {
			if (NESTED_UPDATE_SCHEDULED) NESTED_UPDATE_SCHEDULED = false;
			else if (!LAYOUT_SNAPSHOT_DRIVER || LAYOUT_SNAPSHOT_DRIVER.pending === null) {
				if (PASSIVE_EFFECTS && HELD_PASSIVE_CHAIN === NESTED_UPDATE_CHAIN_ID)
					settleNestedUpdateChain();
				else NESTED_UPDATE_CHAIN_ID++;
			}
		}
	} finally {
		TRANSITION_DEPTH = transitionDepth;
		ACTIVE_TRANSITION_ACTION_BATCH = actionBatch;
		if (nativeFrame >= 0) NATIVE_READ_DRIVER!.resumeLifecycle(nativeFrame);
		finishEffectCommit();
	}
}

function throwPendingActErrors(): void {
	const errors = actErrors;
	actErrors = null;
	if (errors !== null)
		throw errors.length === 1 ? errors[0] : new AggregateError(errors, formatClientError(64));
}

function mergePendingActErrors(error: unknown): unknown {
	const errors = actErrors;
	actErrors = null;
	return errors === null ? error : new AggregateError([...errors, error], formatClientError(64));
}

/**
 * Resolves true when it ran a task the installed test clock held. act() runs
 * clock work that is due now, and never moves the clock's time.
 */
function actCheckpoint(): Promise<boolean> {
	// A task runs after the entire promise queue, regardless of middleware chain
	// depth. MessageChannel also remains live when a test freezes timeout clocks.
	return new Promise((resolve, reject) => {
		const channel = new MessageChannel();
		channel.port1.onmessage = () => {
			channel.port1.close();
			channel.port2.close();
			try {
				resolve(HOST_CLOCK ? HOST_CLOCK.step() : false);
			} catch (error) {
				reject(error);
			}
		};
		channel.port2.postMessage(null);
	});
}

/**
 * Wrap test code that triggers updates so all of
 * the scheduled work commits before the assertion phase runs.
 *
 * Two callback modes:
 *  - SYNC callback → all scheduled work (renders + INSERTION/LAYOUT/PASSIVE
 *    effects) is flushed SYNCHRONOUSLY before act returns, so
 *    `act(() => setState(...)); expect(...)` works WITHOUT awaiting — the
 *    dominant pattern in ported React test suites. Nested callbacks join the
 *    outer callback's transaction. The returned promise also drains promise
 *    work and carries the callback's result. Callback and render errors reject
 *    it rather than escaping through the scheduler.
 *  - ASYNC callback (returns a thenable) → awaited, then the scheduler is
 *    drained across microtask ticks until quiescent (renders, effects,
 *    microtask chains from `use(promise)` / transition retries, and
 *    transition renders and useDeferredValue swaps, which wait for their own
 *    host task).
 *
 * While the act() scope is active, scheduleRender's "update outside act(...)"
 * dev warning is suppressed (see `IS_OCTANE_ACT_ENVIRONMENT` and
 * `setIsOctaneActEnvironment`).
 *
 * Complete promise checkpoints, bounded by ACT_DRAIN_LIMIT iterations,
 * drains cascades like `use(promise)` → status flip → retry → renderBlock
 * that wouldn't settle in a single tick.
 */
export function act<T>(fn: () => T | Promise<T>): Promise<T> {
	const nested = isInActScope();
	actScopeDepth++;
	actCallbackDepth++;
	let result: T | Promise<T>;
	try {
		result = fn();
	} catch (err) {
		actScopeDepth--;
		return Promise.reject(mergePendingActErrors(err));
	} finally {
		actCallbackDepth--;
	}
	if (result !== null && typeof result === 'object' && typeof (result as any).then === 'function') {
		asyncActCallbackDepth++;
		return (async () => {
			try {
				let value: T;
				try {
					value = await (result as Promise<T>);
				} finally {
					asyncActCallbackDepth--;
				}
				if (nested) return value;
				for (let i = 0; i < ACT_DRAIN_LIMIT; i++) {
					const clockRan = await actCheckpoint();
					if (FRAME_SNAPSHOT_DRIVER && FRAME_SNAPSHOT_DRIVER.pending !== null)
						FRAME_SNAPSHOT_DRIVER.flush();
					throwPendingActErrors();
					const hadWork =
						clockRan ||
						hasPendingWork() ||
						DEFERRED_SWAPS !== null ||
						transitionTask !== 0 ||
						(TRANSITION_ROOT_DRIVER ? TRANSITION_ROOT_DRIVER.hasPaused() : false) ||
						hasPendingHostBudget();
					drainPassiveEffects();
					if (!hadWork && !hasPendingWork()) return value;
				}
				throw new Error(formatClientError(14, ACT_DRAIN_LIMIT));
			} catch (error) {
				throw mergePendingActErrors(error);
			} finally {
				actScopeDepth--;
			}
		})();
	}
	if (nested) {
		actScopeDepth--;
		return Promise.resolve(result as T);
	}
	// Sync callback: flush synchronously BEFORE returning (flushSync drains the
	// render queue + commit-phase effects; drainPassiveEffects the post-paint
	// queue) so assertions immediately after a non-awaited act() observe
	// committed state — React's sync-act contract. Work driven by MICROTASKS
	// the callback queued (an in-flight thenable from `use(promise)`, an
	// awaited async validation) can't be reached synchronously; the returned
	// promise continues the async drain for callers that DO await.
	try {
		for (let i = 0; i < ACT_DRAIN_LIMIT; i++) {
			// A transition-lane drain that would be wrapped in a view transition must
			// route through flush() — flushSync is the urgent path and deliberately
			// SKIPS the wrap. Under the test mock, startViewTransition runs its update
			// callback synchronously, so this stays a synchronous drain; a REAL async
			// startViewTransition under sync act() cannot be awaited here (use the
			// async act form, which drains through the scheduled microtask flush).
			// Transitions waiting for their task join this drain, wrapped or not.
			if (TRANSITION_ROOT_DRIVER) TRANSITION_ROOT_DRIVER.preemptAll();
			if (TRANSITION_TASK_DRIVER) TRANSITION_TASK_DRIVER.adopt(true);
			if (VIEW_TRANSITION_DRIVER && VIEW_TRANSITION_DRIVER.wouldWrap()) flush();
			else flushSync(() => {});
			// Frame-timed snapshots measure in the layout queue; act runs it now.
			if (FRAME_SNAPSHOT_DRIVER && FRAME_SNAPSHOT_DRIVER.pending !== null)
				FRAME_SNAPSHOT_DRIVER.flush();
			throwPendingActErrors();
			drainPassiveEffects();
			if (!hasPendingWork()) break;
			if (i === ACT_DRAIN_LIMIT - 1) {
				throw new Error(formatClientError(14, ACT_DRAIN_LIMIT));
			}
		}
	} catch (err) {
		// Flush/commit failures follow the same thenable contract as callback
		// failures. Balance the scope here because the async continuation below
		// is never created on this path.
		actScopeDepth--;
		return Promise.reject(mergePendingActErrors(err));
	}
	return (async () => {
		try {
			for (let i = 0; i < ACT_DRAIN_LIMIT; i++) {
				const clockRan = await actCheckpoint();
				if (FRAME_SNAPSHOT_DRIVER && FRAME_SNAPSHOT_DRIVER.pending !== null)
					FRAME_SNAPSHOT_DRIVER.flush();
				throwPendingActErrors();
				const hadWork =
					clockRan ||
					hasPendingWork() ||
					DEFERRED_SWAPS !== null ||
					transitionTask !== 0 ||
					(TRANSITION_ROOT_DRIVER ? TRANSITION_ROOT_DRIVER.hasPaused() : false) ||
					hasPendingHostBudget();
				drainPassiveEffects();
				if (!hadWork && !hasPendingWork()) return result as T;
			}
			throw new Error(formatClientError(14, ACT_DRAIN_LIMIT));
		} catch (error) {
			throw mergePendingActErrors(error);
		} finally {
			actScopeDepth--;
		}
	})();
}

function finishEffectCommit(): void {
	if (--EFFECT_COMMIT_DEPTH !== 0 || COMMIT_PHASE_ERRORS === null) return;
	const errors = COMMIT_PHASE_ERRORS;
	COMMIT_PHASE_ERRORS = null;
	// A @catch shows the last of its errors. That's the one of a ref, although refs attach before
	// the layout effects run.
	errors.sort((a, b) => +a.attach - +b.attach);
	for (const { block, error, handler, place, attach } of errors)
		// The whole @try has left since then, by an update or an earlier error. Further out, this
		// error would replace that one.
		if (place !== null && place.disposed) {
			if (!reportCaughtError(block, error)) console.error(error);
		} else reportEffectError(block, error, handler, attach);
	// flushSync arms no microtask to commit the fallbacks. Queued renders and pending
	// snapshots already lead to a commit that covers them, so do not add one before it.
	if (
		syncFlush &&
		QUEUE.length === 0 &&
		ROOT_RENDER_TRANSACTIONS.length === 0 &&
		(LAYOUT_SNAPSHOT_DRIVER ? LAYOUT_SNAPSHOT_DRIVER.pending === null : true)
	)
		commitEffects();
}

/**
 * Hand an error of an effect or a ref to its @catch. During a commit it waits for the end: the
 * content that the @catch mounts would miss the rest of this commit, and its effects with it.
 */
export function reportEffectError(
	block: Block | null,
	error: unknown,
	capturedHandler?: TryHandler | null,
	attach = false,
): void {
	if (EFFECT_COMMIT_DEPTH > 0) {
		const place = findCatchPlace(block);
		(COMMIT_PHASE_ERRORS ??= []).push({ block, error, handler: capturedHandler, place, attach });
		// Its @catch is an update of this chain, as in React. Otherwise a fallback that resets at once
		// could go round without end.
		NESTED_UPDATE_SCHEDULED = true;
		return;
	}
	const handler =
		capturedHandler !== undefined
			? capturedHandler
			: CATCH_ARM_ENABLED
				? findTryHandler(block)
				: null;
	if (CATCH_ARM_ENABLED && handler !== null) {
		// Cleanups bring their handler. They run only once, so their errors can't wait for a hidden
		// @catch that may never show.
		const cleanup = !!capturedHandler && !attach;
		const caught = handler(error, undefined, cleanup);
		if (caught !== false) {
			reportCaughtError(block, error, cleanup ? undefined : caught);
			return;
		}
	}
	let root = block;
	while (root !== null && root.parentBlock !== null) root = root.parentBlock;
	if (root !== null && root.kind === 'root' && !root.disposed) {
		unmountBlock(root);
		// Layout/passive failures can occur after this commit's normal ref drain.
		// Complete deletion before the error callback observes the failed root.
		if (drainRefDetaches) drainRefDetaches();
	}
	if (!reportUncaughtError(block, error)) console.error(error);
}

/** Run a queued effect's body and stash its returned cleanup on the slot. */
export function runEffectBody(e: PendingEffect, snapshotUpdates?: LayoutSnapshotUpdate[]): void {
	if (e.fn === null) return;
	let cleanup: void | Cleanup;
	const slot = e.scope.hooks?.get(e.slot) as EffectSlot | undefined;
	if (slot === undefined || slot.revision !== e.revision) return;
	if (!nativeEffectPublicationCurrent(e, slot)) return;
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		__profileEffect(e.phase, false, e);
	slot.connectedFn = e.fn;
	slot.connectedArgs = e.args;
	slot.disconnected = false;
	try {
		const previousPhase = CURRENT_EFFECT_PHASE;
		CURRENT_EFFECT_PHASE = e.phase;
		EFFECT_BODY_DEPTH++;
		if (
			process.env.NODE_ENV !== 'production' ||
			(typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		)
			beginTiming();
		try {
			// Spread deps as positional args (see PendingEffect.args). A no-deps
			// effect has args === undefined, which apply accepts as zero arguments.
			// eslint-disable-next-line prefer-spread
			cleanup =
				signalDocumentEnabled ||
				(ROOT_SIGNAL_OPTIONS && e.scope.block.idState.renderOwner?.signalOwner !== undefined)
					? runWithBlockSignalOwner(e.scope, () => e.fn!.apply(null, e.args as []))
					: e.fn.apply(null, e.args as []);
		} finally {
			if (
				process.env.NODE_ENV !== 'production' ||
				(typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
			)
				endEffectTiming(TIMED_EFFECT, e.phase, e.scope, e.slot);
			EFFECT_BODY_DEPTH--;
			CURRENT_EFFECT_PHASE = previousPhase;
		}
	} catch (err) {
		if (err instanceof MaximumUpdateDepthError) throw err;
		// Route effect errors to the nearest enclosing tryBlock, if any.
		reportEffectError(e.scope.block, err);
		return;
	}
	if (
		process.env.NODE_ENV !== 'production' &&
		cleanup !== undefined &&
		typeof cleanup !== 'function'
	) {
		const name =
			e.phase === PASSIVE
				? 'useEffect'
				: e.phase === LAYOUT
					? 'useLayoutEffect'
					: 'useInsertionEffect';
		const thenable = cleanup !== null && typeof (cleanup as any).then === 'function';
		console.error(
			name +
				' must return a cleanup function or nothing.' +
				(thenable
					? ' Start asynchronous work inside the effect and return its cleanup separately.'
					: ''),
		);
	}
	if (typeof cleanup === 'function') {
		if (snapshotUpdates !== undefined) {
			snapshotUpdates.push({ effect: e, publish: cleanup });
			return;
		}
		// The slot owns its LATEST cleanup: unmountScope's effect-slot walk (and
		// deactivateScope's hide walk) read + clear it, so a dep-changed effect's
		// stale cleanup can never replay at teardown.
		slot.cleanup = cleanup;
	}
}

/**
 * Passive phase — React's flushPassiveEffects: first the DEFERRED destroys of
 * unmounted scopes (commitPassiveUnmountEffects processes deletions in the
 * same pass), then commit-wide cleanups-before-bodies over the queued entries.
 * Snapshot-and-splice up front for the same re-entrancy contract as
 * drainMutationEffects (see its comment).
 */
export function drainRegisteredPassivePhase(): void {
	// Held passives wait for the queued render that settles the exhausted chain;
	// its commit re-arms the post-paint drain (see scheduleRender).
	if (HELD_PASSIVE_CHAIN === NESTED_UPDATE_CHAIN_ID) {
		if (QUEUE.length !== 0) return;
		// That render already ran, in a commit nested inside a deferred layout
		// completion, so no outermost commit closed the chain. Close it here
		// rather than strand the held effects.
		settleNestedUpdateChain();
	}
	const passiveLevel = PASSIVE_COMMIT_LEVEL;
	PASSIVE_COMMIT_LEVEL = ++EFFECT_COMMIT_DEPTH;
	try {
		drainDeferredPassiveUnmounts();
		const pending = effectQueues[PASSIVE];
		if (pending.length === 0) return;
		const q = pending.splice(0);
		q.sort(compareEffectPostOrder);
		for (let i = 0; i < q.length; i++) {
			const e = q[i];
			if (e.scope.block.disposed || (e.fn !== null && inInactiveSubtree(e.scope.block))) continue;
			fireEffectCleanup(e);
		}
		for (let i = 0; i < q.length; i++) {
			const e = q[i];
			if (e.scope.block.disposed || inInactiveSubtree(e.scope.block)) continue;
			runEffectBody(e);
		}
	} finally {
		PASSIVE_COMMIT_LEVEL = passiveLevel;
		finishEffectCommit();
	}
}

/**
 * The layout phase the caller runs in (#2309).
 *
 * - READ: a `readLayout` task, or a `useLayoutSnapshot` measurement.
 * - WRITE: a `writeLayout` task, or a commit: its DOM mutations, refs,
 *   insertion and layout effects and store syncs, and a root's unmount. An
 *   event the browser fires from inside one reports WRITE too.
 * - IDLE: everything else, including renders, passive effects and event
 *   handlers. A render touches no DOM the page shows.
 */
export function getPhase(): RenderingPhase {
	// Literals, so a bundle without the queue keeps no RenderingPhase object.
	const IDLE = 0;
	const READ = 1;
	const WRITE = 2;
	if (queuePhase !== IDLE) return queuePhase;
	// Applying a commit's DOM mutations, or removing a root's tree, wherever
	// either was started: a passive effect or a measurement may unmount a root.
	if (COMMITTING_OWNER !== null || ROOT_TEARDOWN_DEPTH !== 0) return WRITE;
	if (EFFECT_COMMIT_DEPTH === 0) return IDLE;
	if (EFFECT_COMMIT_DEPTH === MEASURE_COMMIT_LEVEL) return READ;
	return EFFECT_COMMIT_DEPTH === PASSIVE_COMMIT_LEVEL ? IDLE : WRITE;
}

// Only bindings opting into committed state allocate this companion setter.
// Keeping it outside the ordinary state cell preserves every useState record's shape.
const COMMITTED_STATE_SETTERS = /* @__PURE__ */ new WeakMap<StateSetter<any>, StateSetter<any>>();

/**
 * @internal Binding state whose third setter accepts a state value/updater and
 * commits the ordinary scheduled batch before an external integration callback.
 * The batch can include eligible work in other roots and previously queued
 * effects, even if the state update is a no-op. Unrelated transitions waiting
 * for their host task are not adopted. Normal ViewTransition routing decides
 * which active owners an urgent update affects. An ambient render or commit
 * owns updates made during it.
 */
export function __useCommittedState<T>(
	initial: T | (() => T),
	slot: HookSlot | undefined,
): [T, StateSetter<T>, StateSetter<T>] {
	const state = readStateHook(initial, slot, false);
	const setter = state.setter;
	let committed = COMMITTED_STATE_SETTERS.get(setter);
	if (committed === undefined) {
		const block = CURRENT_BLOCK!;
		committed = (next: T | ((previous: T) => T)) => {
			if (block.disposed) return;
			// A nested commit can invalidate the active DOM walk. Its ambient
			// render/commit already owns this update, just as it owns flushSync's.
			if (CURRENT_BLOCK !== null || inFlush) {
				setter(next);
				return;
			}
			const previousSync = syncFlush;
			const previousTransition = TRANSITION_DEPTH;
			const previousAction = ACTIVE_TRANSITION_ACTION_BATCH;
			syncFlush = true;
			TRANSITION_DEPTH = 0;
			ACTIVE_TRANSITION_ACTION_BATCH = null;
			try {
				setter(next);
				syncFlush = false;
				// The setter suppressed scheduling while it forced urgent priority.
				// If this owner was already waiting for a transition task, perform the
				// same per-owner upgrade an ordinary urgent setter would have made.
				if (
					TRANSITION_ROOT_DRIVER &&
					block.pending &&
					block.pendingMode === 'urgent' &&
					TRANSITION_QUEUE.length !== 0
				)
					TRANSITION_TASK_DRIVER!.upgrade(block, 'urgent');
				flush();
			} finally {
				syncFlush = previousSync;
				TRANSITION_DEPTH = previousTransition;
				ACTIVE_TRANSITION_ACTION_BATCH = previousAction;
			}
		};
		COMMITTED_STATE_SETTERS.set(setter, committed);
	}
	return [state.queue === null ? state.value : foldHookQueue(state, null), setter, committed];
}

/** Both tuple forms consume the same resolved cell without a second hook lookup. */
function recordRefStateUpdate<T>(
	cell: StateSlot<T>,
	block: Block,
	computed: T,
	slot: HookSlot,
): void {
	const updates = (refStateUpdates ??= new Map());
	const state = cell as StateSlot<unknown>;
	if (!updates.has(state)) {
		const update: RefStateUpdate = { block, previous: cell.value };
		if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
			update.profileSlot = slot;
		updates.set(state, update);
	}
	cell.value = computed;
}

export function readStateHook<T>(
	initial: T | (() => T) | undefined,
	slot: HookSlot | undefined,
	loneArgument: boolean,
): StateSlot<T> {
	// Compiled base calls supply the slot separately, padding omitted initial
	// values with undefined. Manual providers retain the legacy lone-slot form;
	// automatic aliases (including bound/forwarding functions) receive authored
	// args, so their lone Symbol is an initial value. An explicit second argument
	// also stays unambiguous when a binding forwards undefined.
	if (
		slot === undefined &&
		typeof initial === 'symbol' &&
		loneArgument &&
		(slotStack.length === 0 || (MANUAL_HOOK_DRIVER && MANUAL_HOOK_DRIVER.active))
	) {
		slot = initial as unknown as symbol;
		initial = undefined as T;
	}
	slot = resolveSlot(slot);
	if (slot === undefined) missingSlot('useState');
	const scope = CURRENT_SCOPE!;
	const block = CURRENT_BLOCK!;
	let s = scope.hooks?.get(slot) as StateSlot<T> | undefined;
	if (s === undefined) {
		const initVal = typeof initial === 'function' ? (initial as () => T)() : (initial as T);
		s = {
			value: initVal,
			base: initVal,
			queue: null,
			last: null,
			stamp: 0,
			at: 0,
			setter: (next) => {
				if (block.disposed) return;
				const cell = s!;
				// The idle eager path: compute now, bail when equal, and write an urgent
				// value directly. Once work is queued, a functional update must observe
				// the next render's inputs instead.
				if (cell.queue === null && !(block.pending && typeof next === 'function')) {
					let computed: T;
					try {
						computed = typeof next === 'function' ? (next as (p: T) => T)(cell.value) : next;
					} catch {
						// An eager computation is only an optimization. Retry a failure in
						// render so the component's error boundary owns the exception.
						queueHookUpdate(
							cell,
							block,
							TRANSITION_ROOT_DRIVER ? transitionActionBatchForUpdate(block) : null,
							next,
							'state',
							slot,
						);
						return;
					}
					// Select after evaluating the updater: user code can open an Action.
					// A handler or flushSync outside any Action selects none (inline).
					const batch = TRANSITION_ROOT_DRIVER
						? ACTIVE_TRANSITION_ACTION_BATCH === null && (_dispatchDepth > 0 || syncFlush)
							? null
							: transitionActionBatchForUpdate(block)
						: null;
					if (Object.is(computed, cell.value)) return;
					if (batch === null) {
						if (collectingRefStateUpdates && REF_CALLBACK_DEPTH > 0) {
							recordRefStateUpdate(cell, block, computed, slot);
							return;
						}
						if (CURRENT_BLOCK === block) captureRenderPhaseUpdate(cell);
						cell.value = computed;
						if (
							!block.disposed &&
							typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' &&
							__OCTANE_PROFILE_ENABLED__
						)
							__profileSchedule(block, 'state', slot);
						scheduleRender(block);
						if (ROOT_SUSPENSE && TRANSITION_HOLDERS !== null && TRANSITION_HOLDERS.size !== 0)
							markRootUpdated(block);
						return;
					}
					queueHookUpdate(cell, block, batch, next, 'state', slot);
					return;
				}
				queueHookUpdate(
					cell,
					block,
					TRANSITION_ROOT_DRIVER ? transitionActionBatchForUpdate(block) : null,
					next,
					'state',
					slot,
				);
			},
			getter: undefined,
		};
		ensureHooks(scope).set(slot, s);
	}
	return s;
}

/**
 * React 18+ `useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot?)`.
 *
 * Mirrors React's contract: subscribe is called on mount with an
 * `onStoreChange` callback; the returned function unsubscribes on unmount
 * (and on subscribe identity change). `getSnapshot()` is called on every
 * render to return the current snapshot. When the store calls
 * `onStoreChange`, the component re-renders and `getSnapshot()` runs again.
 *
 * `getServerSnapshot` IS used: on the server it supplies the SSR snapshot, and
 * during client hydration the first read uses it (see below) so the adopted DOM
 * matches the server value before the commit-time store-sync reconciles any
 * client/server difference. Client-only builds discard the capability method
 * that supplies this state.
 *
 * Implementation. A single identity-stable `inst` cell (StoreInst) holds the
 * last-COMMITTED snapshot, the latest getSnapshot, the block's forceUpdate, and a
 * stable onStoreChange handler. Two derived sub-slots host it: `<slot>:uses:inst`
 * (the cell, in the hooks map) and `<slot>:uses:effect` (the passive subscribe
 * effect). The value-sync that reconciles the render-read snapshot at commit does
 * NOT go through a layout effect — it rides the dedicated, sort-free
 * `storeSyncQueue` (drainStoreSyncs, run after the layout phase). Two payoffs:
 *
 *  1. The commit-sync entry carries no cleanup and never reorders, so the generic
 *     effect machinery (deps compare, PendingEffect alloc, post-order sort,
 *     per-entry cleanup/finalizer bookkeeping) is skipped for it.
 *  2. The enqueue is GATED: a re-render whose snapshot is Object.is-unchanged (and
 *     whose store wasn't swapped) enqueues NOTHING, even with a fresh inline
 *     getSnapshot every render (the dominant zustand/query pattern). getSnapshot is
 *     refreshed in RENDER instead of at commit, so onStoreChange always dedups
 *     against the freshest read while unchanged renders stay allocation-free.
 *
 * DIVERGENCE FROM REACT (documented in docs/react-parity-migration-plan.md):
 * React's updateSyncExternalStore re-pushes updateStoreInstance whenever
 * `inst.getSnapshot !== getSnapshot`, giving a commit-time snapshot re-read even
 * when the value was unchanged. We drop that: a store that mutates WITHOUT
 * notifying in the render→commit window is no longer caught on a render where ONLY
 * getSnapshot identity changed. Octane's synchronous renderer closes React's
 * motivating concurrent-interleaving window, and any store that actually notifies
 * is unaffected (onStoreChange uses the render-fresh getSnapshot).
 */
let DID_WARN_UNCACHED_SNAPSHOT = false;

function useSyncExternalStoreImpl<T>(
	subscribe: (onStoreChange: () => void) => () => void,
	getSnapshot: () => T,
	getServerSnapshot?: () => T,
	slot?: HookSlot,
): T;
function useSyncExternalStoreImpl<T>(
	subscribe: (onStoreChange: () => void) => () => void,
	getSnapshot: () => T,
	serverSnapshotOrSlot: (() => T) | HookSlot | undefined = undefined,
	lastSlot?: HookSlot,
): T {
	// React-19 shape: `useSyncExternalStore(subscribe, getSnapshot,
	// getServerSnapshot?)`. The compiler appends the hook slot as the
	// LAST argument. Count arguments, including an explicitly passed undefined,
	// to distinguish an authored server snapshot from the trailing slot without
	// materializing a rest array on every render. A slot is never a function: a
	// re-exported hook is called through withSlot, with no trailing slot.
	const count = arguments.length;
	const getServerSnapshot =
		typeof serverSnapshotOrSlot === 'function' ? (serverSnapshotOrSlot as () => T) : undefined;
	let slot = (
		count > 4
			? arguments[count - 1]
			: count === 4
				? lastSlot
				: getServerSnapshot
					? undefined
					: serverSnapshotOrSlot
	) as HookSlot | undefined;
	// Its cells sit under keys derived from the slot (usesSubslots), never at it.
	slot = resolveSlot(slot, true);
	if (slot === undefined) missingSlot('useSyncExternalStore');
	const subs = usesSubslots(slot);

	// Fresh read on every render — the anti-tearing snapshot. DURING HYDRATION the
	// first read uses getServerSnapshot (if provided) so the adopted DOM matches the
	// server value; the commit-time store-sync then re-checks getSnapshot() and
	// forces an update if the client value differs (React's hydrate-then-sync).
	// The capability branch is inert, and its implementation is dropped, in client-only builds.
	const readSnapshot =
		hydrating && CURSOR !== null && getServerSnapshot !== undefined
			? getServerSnapshot
			: getSnapshot;
	const value = readSnapshot();
	if (
		process.env.NODE_ENV !== 'production' &&
		!DID_WARN_UNCACHED_SNAPSHOT &&
		!Object.is(value, readSnapshot())
	) {
		DID_WARN_UNCACHED_SNAPSHOT = true;
		console.error(
			'The ' +
				(readSnapshot === getSnapshot ? 'getSnapshot' : 'getServerSnapshot') +
				' result must be cached to avoid an infinite update loop.',
		);
	}

	const scope = CURRENT_SCOPE!;
	let inst = scope.hooks?.get(subs.inst) as StoreInst<T> | undefined;
	if (inst === undefined) {
		drainStoreSyncs = drainQueuedStoreSyncs;
		// MOUNT — create the stable cell once (useEffectEvent's mount-once pattern).
		// forceUpdate schedules the block directly (identical to a useState setter,
		// which also captures CURRENT_BLOCK at mount and calls scheduleRender —
		// disposed blocks no-op via scheduleRender's guard).
		const block = CURRENT_BLOCK!;
		const created: StoreInst<T> = {
			value,
			getSnapshot,
			pending: value,
			rendered: value,
			subscribe,
			effectDeps: null,
			forceUpdate:
				typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__
					? () => {
							if (!block.disposed) __profileSchedule(block, 'external-store', slot);
							scheduleUrgentRender(block);
						}
					: () => scheduleUrgentRender(block),
			onStoreChange: () => {
				if (block.disposed) return;
				// An urgent, non-deferred render already queued for this owner will
				// read every reached store again. Repeated notifications in the same
				// task need not run selectors merely to rediscover that pending work.
				// Do not skip transition/deferred upgrades or render-phase diagnostics;
				// renderBlock also clears pending before the body, so a notification
				// after its snapshot read can still request a replay. Profiling and
				// unwrapped-act diagnostics retain the ordinary scheduling path.
				// A pending derived-read check is not such a render: it skips the
				// body, and this store, when the derived values stay equal.
				if (
					CURRENT_BLOCK === null &&
					block.pending &&
					block.pendingMode === 'urgent' &&
					!block.pendingDeferred &&
					!(SIGNAL_SCOPE_DERIVED_USED && block.renderStatus === RENDER_CHECK_READS) &&
					!(typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__) &&
					(process.env.NODE_ENV === 'production' ||
						!isActEnvironment() ||
						actScopeDepth !== 0 ||
						syncFlush)
				) {
					return;
				}
				if (checkStoreChanged(created)) created.forceUpdate();
			},
			block,
			queued: false,
			connected: null,
			early: null,
		};
		inst = created;
		created.effectDeps = [created, subscribe];
		ensureHooks(scope).set(subs.inst, inst);
		// An owner removed before its passive effect runs never adopts the
		// commit-time subscription, so its unmount releases that subscription.
		registerHookCleanup(scope, () => {
			const early = created.early;
			created.early = null;
			if (typeof early === 'function') early();
		});
		// Always enqueue on mount: the first commit must run the tear check — for
		// hydrate-then-sync, and for any store mutation in the render→commit window.
		enqueueStoreSync(inst, value, subscribe);
	} else {
		// UPDATE — advance getSnapshot in RENDER (not at commit) so onStoreChange
		// dedups against the freshest read; this is what lets an unchanged snapshot
		// with an unstable inline getSnapshot enqueue nothing. Queue a commit-sync
		// ONLY when the read snapshot moved off the last-committed value, or the store
		// was swapped — an unchanged snapshot pushes nothing (the optimization).
		// A dropped render restores the selector the screen still shows (#1341).
		if (inst.getSnapshot !== getSnapshot) {
			journalRootProperty(inst, 'getSnapshot', inst.getSnapshot);
			inst.getSnapshot = getSnapshot;
		}
		inst.rendered = value;
		if (!Object.is(value, inst.value) || subscribe !== inst.subscribe) {
			enqueueStoreSync(inst, value, subscribe);
		}
	}

	// Subscription lifecycle stays a real passive effect — it owns the unsubscribe
	// cleanup (re-subscribe on store swap, unsubscribe on unmount) a bare queue
	// entry can't carry. A new or swapped store is subscribed earlier, by the
	// commit-time store sync, and this effect adopts that subscription (#3095). inst is identity-stable, so the deps `[inst, subscribe]`
	// fire exactly when the old `[subscribe]` deps did. Body is the module-level
	// deps-as-args fn (cast: EffectFn is nominally zero-arg, but the effect drain applies
	// the deps positionally — see subscribeToStore). Keep the pair immutable once
	// passed to the effect slot; a failed swap may leave this pointer on inst, but
	// the next render compares subscribe again before sharing it with useEffect.
	if (inst.effectDeps![1] !== subscribe) inst.effectDeps = [inst, subscribe];
	useEffect(subscribeToStore as unknown as EffectFn, inst.effectDeps!, subs.effect);

	return value;
}

export const useSyncExternalStore: typeof useSyncExternalStoreImpl =
	/* @__PURE__ */ storeSyncEntry(useSyncExternalStoreImpl);

/**
 * The speculative renderer owns scopes only until the early lease is accepted.
 * The attempt changed no server DOM, so its retry adopts afresh.
 */
export function discardHydratePresentation(state: HydrateSlot, capture: OffscreenCapture): void {
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		__profileCount(ProfileCounter.ROLLBACK_HYDRATION);
	const refs: SuspenseRefEntry[] = [];
	collectVisibleSubtreeRefs(state.block, refs);
	discardOffscreenCapture(capture);
	for (const frame of capture.presentations ?? [])
		if (PRESENTATION_PREPARATIONS.get(frame.lease) === frame)
			PRESENTATION_PREPARATIONS.delete(frame.lease);
	// These scopes never acquired the visible DOM. In a new root transaction,
	// ordinary unmount(false) means deferred parent-owned deletion, not rollback.
	const previousRollback = markRootRenderRollback(true);
	try {
		withRefDetachSuppression(refs, () => resetScopeChildren(state.block, false));
	} finally {
		markRootRenderRollback(previousRollback);
	}
	state.block.mounted = false;
	state.block.deoptNode = null;
	state.hydrated = false;
	state.serverActivationStarted = false;
}
export let CURRENT_WARM: Map<HookSlot, WarmEntry[]> | null = null;
export let CURRENT_WARM_CLAIMS: Set<object> | null = null;

// A real memo that executes while an ancestor warm plan is live represents one
// concrete component occurrence. Retain an unavailable entry for this episode
// so a later sibling's suspension does not speculatively refetch it. Repeated
// same-site instances intentionally append repeated entries; a warm walk claims
// them in traversal order.
export function recordRealWarmMemo(slot: HookSlot, deps: any[], source: MemoHookEntry): boolean {
	const block = CURRENT_BLOCK;
	if (block === null) return false;
	let owner: Block | null = null;
	for (let i = 0; i < ACTIVE_WARM_PLANS.length; i += 3) {
		const planBlock = ACTIVE_WARM_PLANS[i] as Block;
		if (!blockIsAncestor(planBlock, block)) continue;
		owner = planBlock;
		break;
	}
	if (owner === null) return false;
	const cache = warmCacheForOwner(owner);
	let list = cache.get(slot);
	if (list === undefined) {
		list = [];
		cache.set(slot, list);
	}
	const entry: WarmEntry = { deps, value: undefined, available: false, source };
	list.push(entry);
	source.warmRecord = entry;
	markWarmEver();
	return true;
}

/** Activate every registered plan that encloses the throwing batch. The cache
 * lives on the outermost participating block, making warmed entries visible to
 * adjacent descendants as well as the source branch. */
export function runActiveWarmPlans(local?: () => void): void {
	const block = CURRENT_BLOCK!;
	// Render checkpoints restore the registration stack after nested renders.
	// Freeze its current end so a plan cannot activate newly registered work here.
	const end = ACTIVE_WARM_PLANS.length;
	let first = 0;
	let owner = block;
	for (; first < end; first += 3) {
		const planBlock = ACTIVE_WARM_PLANS[first] as Block;
		if (blockIsAncestor(planBlock, block)) {
			owner = planBlock;
			break;
		}
	}
	if (first === end && local === undefined) return;
	// Cache above adjacent siblings, reusing an enclosing owner's current cache.
	const cache = warmCacheForOwner(owner);
	markWarmEver();
	const previous = CURRENT_WARM;
	const previousClaims = CURRENT_WARM_CLAIMS;
	CURRENT_WARM = cache;
	try {
		for (let i = first; i < end; i += 3) {
			if (i !== first && !blockIsAncestor(ACTIVE_WARM_PLANS[i] as Block, block)) continue;
			CURRENT_WARM_CLAIMS = new Set();
			try {
				(ACTIVE_WARM_PLANS[i + 1] as (props: any) => void)(ACTIVE_WARM_PLANS[i + 2]);
			} catch {
				// Each speculative plan is independent. One throwing getter or
				// creation must not prevent adjacent plans from warming.
			}
		}
		if (local !== undefined) {
			CURRENT_WARM_CLAIMS = new Set();
			try {
				local();
			} catch {
				// Speculative and independent from the registered ancestor plans.
			}
		}
	} catch {
		// Warming is speculative; failed bookkeeping must not break its render.
	} finally {
		CURRENT_WARM = previous;
		CURRENT_WARM_CLAIMS = previousClaims;
	}
}

export function publishNativeMemoEntry<T>(
	scope: Scope,
	slot: HookSlot,
	deps: any[] | undefined,
	value: T,
	witness: NativeReadWitness | null,
): T {
	publishMemoEntry(scope, slot, deps, value, witness);
	// A native creation can suspend on its own, without any descendant warm
	// plan. Opted-in first mounts use the same occurrence queue as warming;
	// ordinary useMemo and already-mounted scopes allocate nothing here.
	const entry = scope.hooks!.get(slot) as MemoHookEntry;
	if (!scope.mounted && deps !== undefined && entry.warmRecord === undefined) {
		let owner = CURRENT_BLOCK!;
		while (!owner.rare?.suspenseHandler && owner.parentBlock !== null) owner = owner.parentBlock;
		const cache = warmCacheForOwner(owner);
		let list = cache.get(slot);
		if (list === undefined) cache.set(slot, (list = []));
		const record: WarmEntry = { deps, value: undefined, available: false, source: entry };
		list.push(record);
		entry.warmRecord = record;
		entry.warmEpisode = CURRENT_WARM_EPISODE;
		markWarmEver();
	}
	return value;
}

// Epoch of this task's first removed host root (retireEventHostTree); 0 when none
// is pending. Older stamps belong to nodes already detached and are ignored.
export let retiringHostsSince = 0;

/**
 * Take a subtree that a committed deletion is about to detach out of delegated
 * dispatch. Detaching a focused host dispatches focusout synchronously, and so
 * does a deletion cleanup that moves focus, so a deletion stamps the top-level
 * nodes it detaches before any of its cleanups run: a host below a stamp starts
 * no handler, whichever component owns it. Every stamped node is detached
 * within the same task, so the stamp only needs to outlive the task.
 */
export function retireEventHostTree(node: Node): void {
	(node as any).$$retiredEpoch = ++eventRootEpoch;
	if (retiringHostsSince === 0) {
		retiringHostsSince = eventRootEpoch;
		// A commit detaches what it retires before it ends, and resets the epoch
		// then (commitRootRenders); a retirement outside one lasts its task.
		if (COMMITTING_OWNER === null)
			queueMicrotask(() => {
				retiringHostsSince = 0;
			});
	}
}
export let portalEventTargetCount = 0;
export let eventRootEpoch = 0;

export function changeEventRootMembership(target: Node, delta: number): void {
	const previous = _eventRoots.get(target);
	_eventRoots.set(target, {
		count: (previous?.count || 0) + delta,
		since: ++eventRootEpoch,
		previous,
	});
	if (previous !== undefined) {
		// A native event keeps its original route even if a handler unmounts or
		// remounts a root. Retain membership history through this native delivery,
		// then release it. Only root lifecycle changes allocate/schedule here;
		// events retain a number, never a snapshot holding root DOM nodes alive.
		setHostTimeout(() => {
			const current = _eventRoots.get(target);
			if (current !== undefined) current.previous = undefined;
		}, 0);
	}
}

export function registerPortalEventRange(target: Node, portal: PortalSlot): void {
	installPortalEvents();
	let ranges = _portalEventRanges.get(target);
	if (ranges === undefined) {
		ranges = new Set();
		_portalEventRanges.set(target, ranges);
		portalEventTargetCount++;
		eventRootEpoch++;
	}
	ranges.add(portal);
	(portal.start as PortalEventBoundary).$$portalEventRange = portal;
	(portal.end as PortalEventBoundary).$$portalEventStart = portal.start as PortalEventBoundary;
}

export function unregisterPortalEventRange(target: Node, portal: PortalSlot): void {
	const start = portal.start as PortalEventBoundary | null;
	const end = portal.end as PortalEventBoundary | null;
	// Clear, never `delete`: deleting an expando from a DOM wrapper drops it into
	// dictionary mode (a fresh property dictionary per marker, every teardown).
	// resolvePortalEventOwner reads both fields with `!== undefined`.
	if (start?.$$portalEventRange === portal) start.$$portalEventRange = undefined;
	if (end?.$$portalEventStart === start) end.$$portalEventStart = undefined;
	const ranges = _portalEventRanges.get(target);
	if (ranges === undefined) return;
	ranges.delete(portal);
	if (ranges.size === 0) {
		_portalEventRanges.delete(target);
		portalEventTargetCount--;
		eventRootEpoch++;
	}
}

export function endDetachedBoundaryRender(frame: RootRenderFrame | null): void {
	if (frame === null) return;
	endRootRender(frame);
	// A catch reached from deletion cleanup can open a new transaction during
	// the flush. Finish its teardown before the interrupted commit publishes refs
	// or effects from the now-abandoned replacement.
	if (ROOT_RENDER_TRANSACTION === null) commitRootRenders();
	// A timeout or passive error can enter without any scheduled Block. Its
	// captured ref/effect work still needs the existing commit drain to run. A
	// held drain's commit runs that work itself.
	if (!syncFlush && !scheduled && !HOLDING_ROOT_COMMITS) {
		scheduled = true;
		queueMicrotask(flush);
	}
}

function failSyncTransition(
	err: unknown,
	actionBatch: TransitionActionBatch,
	submitRec: SubmitDispatchRec | null,
	hook?: TransitionHookSlot,
): void {
	if (SUBMIT_DISPATCH_DRIVER && SUBMIT_DISPATCH_DRIVER.holdError(err, actionBatch, hook)) {
		queueTransitionFall(actionBatch, submitRec);
		return;
	}
	tickTransitionCount(-1);
	if (SUBMIT_DISPATCH_DRIVER && submitRec !== null) SUBMIT_DISPATCH_DRIVER.settle(submitRec);
	// Don't strand resets queued before the throw — they'd fire on an unrelated
	// later transition's settle otherwise. (flushFormResets self-guards if an
	// outer transition window is still open.)
	if (FORM_RESET_DRIVER) FORM_RESET_DRIVER();
	actionBatch.workComplete = true;
	finishTransitionHookBatch(actionBatch);
	reportTransitionError(err, hook);
}

export function runTransition(
	fn: () => void | Promise<unknown>,
	hook?: TransitionHookSlot,
	store?: boolean,
): void {
	// Install the optional off-screen swap graph before any listener or user
	// update can observe transition priority.
	ensureTransitionDrivers();
	// Bump the priority flag FIRST so any scheduleRender calls fired by the
	// listener notification (and by fn itself) are tagged as transition.
	TRANSITION_DEPTH++;
	const parentActionBatch = ACTIVE_TRANSITION_ACTION_BATCH;
	const pendingActionBatch = IN_FLIGHT_TRANSITION_ACTION_BATCH;
	const actionBatch = parentActionBatch ?? pendingActionBatch ?? createTransitionActionBatch();
	const ownsActionBatch = parentActionBatch === null && pendingActionBatch === null;
	// An earlier hook or signal write may have already linked this action.
	if (STORE_USED && store && actionBatch.storeWrite === undefined)
		rootTransitionBatch(actionBatch).storeWrite = ownsActionBatch ? 'implicit' : 'explicit';
	ACTIVE_TRANSITION_ACTION_BATCH = actionBatch;
	const nested = hook !== undefined && hook.calls;
	if (TRANSITION_HOOK_DRIVER && hook !== undefined) {
		// One that the hook's own Action makes isn't a new attempt: its error still shows.
		if (!nested && (hook.actions === 0 || !canInheritAsyncAction())) {
			hook.starts++;
			// It replaces an error that still waits to show.
			if (hook.queue !== null) TRANSITION_HOOK_DRIVER.queueError(actionBatch, hook, undefined);
		}
		TRANSITION_HOOK_DRIVER.add(actionBatch, hook);
		TRANSITION_HOOK_DRIVER.publish(actionBatch);
	}
	// A transition started synchronously during a form's submit dispatch
	// entangles with that form's status (manual-action useFormStatus activation —
	// see publishRegisteredManualFormPending). Registered here; every settle path below
	// notifies the record exactly once.
	let submitRec = SUBMIT_DISPATCH_DRIVER ? ACTIVE_SUBMIT_DISPATCH : null;
	const initialWork = submitRec?.updates;
	if (submitRec !== null) {
		submitRec.transitions++;
	}
	let result: unknown;
	try {
		tickTransitionCount(+1);
		if (hook !== undefined) hook.calls = true;
		try {
			result = fn();
			if (result != null && typeof (result as { then?: unknown }).then === 'function') {
				actionBatch.pendingActions++;
				IN_FLIGHT_TRANSITION_ACTION_BATCH = actionBatch;
			} else if (submitRec && hook === undefined && initialWork === submitRec.updates) {
				// A synchronous preload alone schedules no form work.
				submitRec.transitions--;
				submitRec = null;
			}
			if (ownsActionBatch) {
				actionBatch.closed = true;
				flushTransitionActionBatchIfReady(actionBatch);
			}
		} catch (error) {
			if (ownsActionBatch) {
				actionBatch.closed = true;
				flushTransitionActionBatchIfReady(actionBatch);
			}
			throw error;
		} finally {
			ACTIVE_TRANSITION_ACTION_BATCH = parentActionBatch;
			TRANSITION_DEPTH--;
			if (hook !== undefined) hook.calls = nested;
		}
	} catch (err) {
		failSyncTransition(err, actionBatch, submitRec, hook);
		return;
	}
	if (result != null && typeof (result as { then?: unknown }).then === 'function') {
		attachAsyncTransition(result as Promise<unknown>, actionBatch, submitRec, hook);
	} else {
		// Synchronous callback: decrement once the drain that renders the queued
		// work this transition produced has decided its holds — a render that held
		// the transition open by suspending incremented the count itself via
		// handleSuspense, so the net count stays > 0 (settleTransitionFalls).
		queueTransitionFall(actionBatch, submitRec);
	}
}

function attachAsyncTransition(
	promise: Promise<unknown>,
	actionBatch: TransitionActionBatch,
	submitRec: SubmitDispatchRec | null,
	hook?: TransitionHookSlot,
): void {
	// React 19 Actions parity: an async callback returns a promise. Keep the
	// transition pending until that promise settles — the awaited
	// continuation (and any setters after `await`) resumes on a later
	// microtask, AFTER a fixed queueMicrotask decrement would have already
	// dropped isPending. Decrement exactly once on settle (fulfil OR reject).
	// ASYNC_TRANSITION_COUNT stays elevated across the same window so setters
	// fired after the `await` schedule at transition priority (TRANSITION_DEPTH
	// is already 0 by then — the synchronous slice has returned).
	ASYNC_TRANSITION_COUNT++;
	const start = hook?.starts;
	if (hook !== undefined) hook.actions++;
	let settled = false;
	const settle = () => {
		if (settled) return;
		settled = true;
		actionBatch.pendingActions--;
		flushTransitionActionBatchIfReady(actionBatch);
		// Notify pending listeners while the async priority window is still
		// active, so their render cannot upgrade the just-promoted Action batch
		// to urgent before a suspending transition render gets to hold its DOM.
		tickTransitionCount(-1);
		ASYNC_TRANSITION_COUNT--;
		if (hook !== undefined) hook.actions--;
		if (SUBMIT_DISPATCH_DRIVER && submitRec !== null) SUBMIT_DISPATCH_DRIVER.settle(submitRec);
		// The action window (may have) closed — apply queued requestFormReset()s.
		if (FORM_RESET_DRIVER) FORM_RESET_DRIVER();
		// isPending falls with the render of the Action's promoted updates.
		queueTransitionFall(actionBatch, undefined);
	};
	promise.then(settle, (error) => {
		settle();
		// The newest start of a hook decides what shows, as in React.
		if (hook?.starts !== start) console.error(error);
		else if (!SUBMIT_DISPATCH_DRIVER || !SUBMIT_DISPATCH_DRIVER.holdError(error, actionBatch, hook))
			reportTransitionError(error, hook);
	});
}

function useTransitionImpl(
	slot?: HookSlot,
): [boolean, (fn: () => void | Promise<unknown>) => void] {
	slot = resolveSlot(slot);
	if (slot === undefined) missingSlot('useTransition');
	const scope = CURRENT_SCOPE!;
	const block = CURRENT_BLOCK!;
	let s = scope.hooks?.get(slot) as TransitionHookSlot | undefined;
	if (s === undefined) {
		const hook = createTransitionHook(scope, block, (pending) => {
			hook.tentative = false;
			if (hook.isPending === pending || block.disposed) return;
			hook.isPending = pending;
			TRANSITION_HOOK_PUBLISH_DEPTH++;
			try {
				if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
					__profileSchedule(block, 'transition-pending', slot);
				// The rising edge is a pending cue; the falling edge is transition work.
				if (pending) TRANSITION_HOOK_DRIVER!.markCue(block);
				scheduleRender(block, false, pending);
			} finally {
				TRANSITION_HOOK_PUBLISH_DEPTH--;
			}
		});
		s = hook;
		if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
			hook.profileSlot = slot;
		ensureHooks(scope).set(slot, hook);
		// An in-flight batch keeps referencing an unmounted hook until it
		// finishes; publish() ignores a disposed block, and the batch releases the
		// reference when its Action settles. No unmount-time cleanup is needed.
	}
	throwTransitionError(s);
	return [s.isPending, s.start];
}

/** A form with an Action has one too: its component throws the Action's error (throwFormError). */
export function createTransitionHook(
	scope: Scope,
	block: Block,
	publish: TransitionHookSlot['publish'],
): TransitionHookSlot {
	installTransitionHookDriver();
	ensureTransitionDrivers();
	const hook: TransitionHookSlot = {
		value: undefined,
		base: undefined,
		queue: null,
		last: null,
		stamp: 0,
		at: 0,
		error: undefined,
		starts: 0,
		calls: false,
		actions: 0,
		logs: false,
		isPending: false,
		scope,
		block,
		pendingBatches: 0,
		tentative: false,
		// Also once the component is gone, as in React: fn can update other parts.
		start: (fn) => runTransition(fn, hook),
		publish,
	};
	return hook;
}

/** The error of the hook's newest Action, for this render. */
export function readTransitionError(s: TransitionHookSlot): { value: unknown } | undefined {
	return s.queue === null ? s.value : foldHookQueue(s, null);
}

/** The component renders: throw that error, if there is one. */
export function throwTransitionError(s: TransitionHookSlot): void {
	const failed = readTransitionError(s);
	if (failed === undefined) return;
	const block = s.block;
	// A dropped render hasn't shown it. Without a @catch, the root reports it.
	if (findTryHandler(block) !== null) journalRootProperty(s, 'error', s.error);
	s.error = undefined;
	if (CATCH_ARM_ENABLED) markContentSpent(block);
	throw failed.value;
}

export const useTransition: (
	slot?: HookSlot,
) => [boolean, (fn: () => void | Promise<unknown>) => void] =
	/* @__PURE__ */ signalPendingEntry(useTransitionImpl);

/**
 * Slots whose deferred swap waits for the posted host task, or null when none
 * is queued (spawnDeferredSwap). Async act() keeps draining while it is set.
 */
let DEFERRED_SWAPS: Array<DeferredSlot<any>> | null = null;

/**
 * Schedule the deferred current→next swap in a later host task (#1864). A
 * microtask swap shared the urgent commit's checkpoint, so the browser could
 * neither paint that commit nor deliver the next keystroke before the
 * expensive deferred render. The post is armed from a microtask, after the
 * spawning commit and its layout effects, so the swap queues behind any task
 * that commit posted, as React's Scheduler task does. Urgent renders before
 * the task only retarget `s.next`: a fast typist's skipped values never render
 * deferred.
 *
 * The task does not make the deferred render interruptible. Once it starts it
 * renders and commits to completion (there is no time-slicing), so input that
 * arrives during it waits. The re-render runs at transition priority and won't
 * tear down the prior DOM if the swapped-in value suspends. DEFERRED_SPAWN
 * tags the pass as a DEFERRED render (Block.pendingDeferred) so a
 * useDeferredValue mounting inside it adopts its final value directly instead
 * of waterfalling its own preview (React: only the first level defers).
 */
export function spawnDeferredSwap<T>(s: DeferredSlot<T>): void {
	s.scheduled = true;
	if (DEFERRED_SWAPS !== null) {
		DEFERRED_SWAPS.push(s);
		return;
	}
	DEFERRED_SWAPS = [s];
	queueMicrotask(postDeferredSwaps);
}

export function runDeferredSwaps(): void {
	const slots = DEFERRED_SWAPS;
	DEFERRED_SWAPS = null;
	if (slots === null) return;
	// Every swap schedules its render here, so they all join the one flush
	// that ends this task rather than posting another.
	TRANSITION_TASK_ACTIVE = true;
	let roots: RootRenderOwner[] | null = null;
	try {
		for (let i = 0; i < slots.length; i++) {
			const root = swapDeferredValue(slots[i]);
			if (root !== null && !(roots ??= []).includes(root)) roots.push(root);
		}
		// One deferred attempt per held root. A second would roll back the first,
		// and its suspension would stop watching the attempt that spawned both.
		if (roots !== null)
			for (const root of roots) {
				if (root.current === null || root.current.disposed) root.retry(true);
				else {
					// Retry the held update, not just the root's committed props. A shared
					// write must retry all its readers in the same deferred pass.
					DEFERRED_SPAWN = true;
					try {
						retryTransitionHolder(root);
					} finally {
						DEFERRED_SPAWN = false;
					}
				}
			}
		if (QUEUE.length > 0) flush();
	} finally {
		TRANSITION_TASK_ACTIVE = false;
	}
}

/** Swap `s`, or return the held root its rolled-back render left to retry deferred. */
function swapDeferredValue<T>(s: DeferredSlot<T>): RootRenderOwner | null {
	// A duplicate entry finds `scheduled` clear.
	if (!s.scheduled) return null;
	s.scheduled = false;
	if (s.block.disposed) {
		// A rolled-back mount can race its preview (suspendRootRender). A real
		// unmount or an older attempt must not wake a different held update.
		const owner = s.block.idState.renderOwner;
		if (!owner || owner.wakeable === null) return null;
		if (owner.current === null || owner.current.disposed) return owner;
		return TRANSITION_HOLDERS?.get(owner)?.rootStamp === s.block.createdStamp ? owner : null;
	}
	if (Object.is(s.value, s.next)) {
		// Only a paused render may have the value. If it drops, the swap is due again,
		// unless the last one is held: its retry renders the value.
		if (s.swap === null || !rootTransitionBatch(s.swap).pendingHolds)
			undoWithPausedTransition(s.block.idState.renderOwner, () => spawnDeferredSwap(s));
		return null;
	}
	// Set the flag INSIDE the callback so it wraps only the scheduleRender
	// for the deferred block: startTransition synchronously notifies
	// useTransition listeners (tickTransitionCount) BEFORE running fn, and
	// those listeners scheduleRender their own blocks — which must NOT be
	// tagged as deferred passes.
	startTransition(() => {
		DEFERRED_SPAWN = true;
		try {
			// A hold of this transition renders the swap again when it retries.
			const batch = ACTIVE_TRANSITION_ACTION_BATCH!;
			noteTransitionBlock(rootTransitionBatch(batch), s.block);
			s.swap = batch;
			s.swapValue = s.next;
			if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__) {
				__profileSchedule(s.block, 'deferred-value', s.profileSlot);
				scheduleRender(s.block);
			} else scheduleRender(s.block);
		} finally {
			DEFERRED_SPAWN = false;
		}
	});
	return null;
}

/** Disconnect the committed identities, including refs replaced by this render. */
export function hideActivityRefs(activity: ActivitySlot): void {
	if (!activity.hasRefs || activityRefState === null) return;
	const block = activity.block!;
	const state = activityRefState;
	const refs: SuspenseRefEntry[] = [];
	// A render can clear a ref prop before disappearance commits. Include its
	// still-connected identity even when the current manifest now says null.
	collectVisibleSubtreeRefs(block, refs, state);
	for (const entry of refs) {
		if (blockSubtreeDisposed(entry.scope.block)) continue;
		let record = state.get(entry.el);
		if (record === undefined) {
			record = { connected: null, hidden: false };
			state.set(entry.el, record);
		}
		const connected = record.connected;
		// Publish hidden ownership before invoking user code: a cleanup may
		// synchronously unmount this tree or an independent root.
		record.hidden = true;
		if (connected !== null) {
			try {
				REF_CALLBACK_DEPTH++;
				try {
					commitRef(connected, null, entry.el);
				} finally {
					REF_CALLBACK_DEPTH--;
				}
			} catch (err) {
				if (err instanceof MaximumUpdateDepthError) throw err;
				const handler = findTryHandler(entry.scope.block, true);
				if (handler !== null) {
					reportEffectError(entry.scope.block, err, handler);
				} else if (!reportUncaughtError(entry.scope.block, err)) console.error(err);
			}
		}
	}
	// The same commit can also have unmounted an element whose ref it was to attach.
	dropUncommittedRefPairs(refDetachQueue, null);
	discardSubtreeRefAttaches(block);
}

// Shared Root factory behind both `createRoot` and `hydrateRoot`. The
// `rootBlock`/`currentBody` parameters are the live state captured by the
// returned closures: `createRoot` starts them `null` (the block is created
// lazily on the first `.render()`), while `hydrateRoot` passes in the
// already-hydrated block + its body so the FIRST post-hydration `.render()`
// with the SAME component hits the same-body fast path (props update) and never
// wipes the adopted server DOM. This factory NEVER touches the hydration-only
// capability state — that runs once, inside `hydrateRoot`. Keeping that state out
// of this shared factory preserves client-only dead-code elimination.
export function makeRoot(
	container: RootContainer,
	rootBlock: Block | null,
	currentBody: ComponentBody | null,
	currentKey: any,
	idState: RootIdState,
	outputHandler: OutputHandler | null,
	ownerToken: object | null,
	signalOwner: SignalOwner | undefined,
	errorOptions?: RootOptions,
): Root {
	let root!: Root;
	let unmounted = false;
	let nestedRootRenderChain = -1;
	let nestedRootRenderCount = 0;
	const registerRootDisposer = (block: Block): void => {
		let disposing = false;
		DOM_ROOT_DISPOSERS.set(block, () => {
			if (disposing || rootBlock !== block) return;
			disposing = true;
			try {
				root.unmount();
			} finally {
				disposing = false;
			}
		});
	};
	const renderOwner: RootRenderOwner = {
		current: rootBlock,
		container,
		signalOwner,
		retry: noop,
		request: null,
		requestBatch: null,
		generation: 0,
		wakeable: null,
		retryKey: null,
		transaction: null,
		disposed: false,
		spareOps: [],
		hasNativePublication: false,
	};
	idState.renderOwner = renderOwner;
	const renderResolved = (
		body: ComponentBody,
		props: any,
		nextKey: any,
		mode?: 'urgent' | 'transition',
		deferred = false,
	): void => {
		if (unmounted) return;
		// Root render entry can carry contexts bumped outside provideContext —
		// react-hosted mirrors publish version bumps between React commits, then
		// commit through root.render → this path. Advance the shared epoch so the
		// $$ctxDepsEpoch fast path can never mask those stale recorded versions.
		// ponytail: process-global catch-all — every root.render stales all stamps
		// and defeats compilerCacheContext's previous===current guard for one
		// rescan cycle, even with no context change (react islands pay it per
		// commit). Upgrade: bump at the publish site (react/index.ts) so the
		// epoch tracks only real bumps; kept here because src/react is out of
		// scope and the catch-all also covers unknown external bumpers.
		if (CONTEXT_USED) bumpContextEpoch();
		// Same component as the live root (incl. a just-hydrated root): update
		// props in place and schedule. This is a NORMAL client render — `hydrating`
		// is already false, so renderBlock reuses the adopted DOM, not rebuilds it.
		if (
			rootBlock &&
			!rootBlock.disposed &&
			currentBody === body &&
			Object.is(currentKey, nextKey)
		) {
			const block = rootBlock;
			renderOwner.request = (renderMode) => {
				renderOwner.transaction!.rootRequest = true;
				const previousProps = block.props;
				if (previousProps !== props) journalRootProperty(block, 'props', previousProps);
				block.props = props;
				block.pendingMode = renderMode;
				renderBlock(block);
			};
			if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
				__profileSchedule(rootBlock, 'root-render');
			scheduleRender(rootBlock);
			return;
		}
		if (
			TRANSITION_ROOT_DRIVER &&
			mode === undefined &&
			rootBlock !== null &&
			!rootBlock.disposed &&
			isTransitionUpdateContext()
		) {
			renderOwner.request = (nextMode) => renderResolved(body, props, nextKey, nextMode);
			scheduleRender(rootBlock);
			return;
		}
		// A direct synchronous mount/replacement mutates before the scheduler's
		// commit guard. Finish any earlier deferred layout while its DOM is intact.
		// Transition-priority requests remain queued and retain their own capture.
		if (!inFlush && CURRENT_BLOCK === null && mode === undefined && !isTransitionUpdateContext()) {
			if (VIEW_TRANSITION_DRIVER) VIEW_TRANSITION_DRIVER.interrupt();
			if (unmounted) return;
		}
		let frame = beginRootRender(renderOwner);
		renderOwner.transaction!.rootRequest = true;
		const previousRoot = rootBlock;
		const previousBody = currentBody;
		const previousKey = currentKey;
		const staged =
			container.nodeType !== 9 &&
			previousRoot !== null &&
			previousRoot.mounted &&
			!previousRoot.disposed &&
			!isCreatedInRootRender(renderOwner.transaction!, previousRoot);
		const oldFirst = staged ? getFirstChild(container) : null;
		const oldLast = staged ? container.lastChild : null;
		if (TRANSITION_JOURNAL)
			journalUndo(() => {
				rootBlock = previousRoot;
				currentBody = previousBody;
				currentKey = previousKey;
				renderOwner.current = previousRoot;
				if (previousRoot !== null) registerRootDisposer(previousRoot);
			});
		try {
			if (rootBlock) {
				DOM_ROOT_DISPOSERS.delete(rootBlock);
				if (!staged) unmountBlock(rootBlock);
				rootBlock = null;
				currentBody = null;
				currentKey = null;
			}
			let start: Comment | null = null;
			let end: Comment | null = null;
			// A mount builds off-document and lands at its commit as one insert: at
			// once for a synchronous mount, with a later commit for one inside a
			// render, a commit callback or a transition. The container's previous
			// content still leaves first.
			let frontier: SlotNext | null = null;
			if (staged) {
				// A genuine root identity change mounts once beside the outgoing
				// screen, built off-document: its commit inserts it after the outgoing
				// screen, whose focused hosts stay connected until then.
				start = document.createComment('root');
				end = document.createComment('/root');
				frontier = (queueFrontier(null, container, null) as any).$$next as SlotNext;
				frontier.frag!.append(start, end);
			} else if (hydrationStarted && renderOwner.hydrationFallback !== undefined) {
				frontier = renderOwner.hydrationFallback(false);
			} else {
				// A client root builds off-document, a document container included,
				// even while another root hydrates around it (its Blocks render with
				// that adoption suspended).
				frontier = (queueFrontier(null, container, null) as any).$$next as SlotNext;
				// The container's previous content leaves as the mount lands, all but
				// a document's doctype (clearRootContainer).
				frontier.out.push(() => clearRootContainer(container), null, null);
			}
			rootBlock = createBlock(
				'root',
				null,
				frontier === null ? container : frontier.frag!,
				start,
				end,
				body,
				props,
				undefined,
				outputHandler,
			);
			if (frontier !== null) {
				frontier.owner = rootBlock;
				noteFrontierMember(frontier.frag!, rootBlock);
			}
			if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
				__profileTrackComponent(rootBlock, body);
			rootBlock.idState = idState;
			renderOwner.current = rootBlock;
			createdInRootRender(rootBlock);
			if (registerRootOptions) registerRootOptions(rootBlock, errorOptions);
			registerRootDisposer(rootBlock);
			if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__) {
				__devtoolsSetNameResolver(inspectDevtoolsName);
				__devtoolsSetChildWalker(inspectDevtoolsChildScopes);
				__devtoolsRegisterRoot(
					rootBlock as unknown as import('../devtools-hook.js').DevtoolsScopeLike,
				);
			}
			currentBody = body;
			currentKey = nextKey;
			// React parity: render() inside a transition never commits synchronously
			// — schedule at transition priority so the commit is view-transition-
			// wrappable (boundaries mounting WITH the initial content enter-animate,
			// e.g. a Suspense fallback appearing under a <ViewTransition>).
			const transitionMount =
				TRANSITION_ROOT_DRIVER && mode === undefined && isTransitionUpdateContext();
			// A renderer-owned discrete listener still commits an urgent mount at
			// its listener boundary while an Action is pending.
			if (
				TRANSITION_ROOT_DRIVER &&
				(transitionMount ||
					(mode === undefined && ASYNC_TRANSITION_COUNT > 0 && RENDERER_DISCRETE_EVENT_DEPTH > 0))
			) {
				rootBlock.pending = true;
				rootBlock.pendingMode = transitionMount ? 'transition' : 'urgent';
				if (
					TRANSITION_TASK_DRIVER &&
					rootBlock.pendingMode === 'transition' &&
					TRANSITION_TASK_DRIVER.queue(rootBlock)
				)
					return;
				QUEUE.push(rootBlock);
				if (!syncFlush && !scheduled) {
					scheduled = true;
					queueMicrotask(flush);
					markDiscreteFlush();
				}
				return;
			}
			const mountedRoot = rootBlock;
			mountedRoot.pendingMode = mode ?? null;
			mountedRoot.pendingDeferred = deferred;
			try {
				if (CLIENT_CACHE_DRIVER) CLIENT_CACHE_DRIVER.claim(renderOwner.transaction!);
				renderBlock(mountedRoot);
				// Mount-time self-updates are part of this first commit. Replay before
				// queued effects can publish the discarded initial state.
				if (QUEUE.length > 0) drainHydrationRenderPhaseUpdates(mountedRoot);
				if (process.env.NODE_ENV !== 'production') {
					validateRootHtmlNesting(container, body, frontier?.frag ?? container);
				}
			} catch (error) {
				let failed = false;
				try {
					handleRenderError(mountedRoot, error);
				} catch (unhandled) {
					failed = true;
					error = unhandled;
					const transaction = renderOwner.transaction;
					if (transaction !== null) rollbackRootRender(transaction);
					// Without a journal nothing restores the screen this mount replaces,
					// so it goes with the failed one, as a restored one would below.
					if (!ROOT_ROLLBACK && staged && !previousRoot!.disposed) unmountBlock(previousRoot!);
					// Match the scheduled-render failure path: discard the failed tree
					// before surfacing the error, but keep the public root reusable for a
					// later recovery render. In particular, effects registered before the
					// throw belong to an aborted render and must never reach a later flush.
					// A root created with onUncaughtError consumes its own report here
					// too — the synchronous first mount is still "the flush" for this
					// render, so the option must not behave differently from a scheduled
					// render's unhandled error.
					if (rootBlock !== null && !rootBlock.disposed) unmountBlock(rootBlock);
				}
				// The render closes before the root releases the DOM it leaves:
				// rendering writes none.
				endRootRender(frame);
				frame = null;
				if (!failed) {
					if (renderOwner.wakeable === null) root.unmount();
					return;
				}
				if (hydrationStarted) renderOwner.hydrationFallback?.(true);
				if (CLIENT_CACHE_DRIVER) CLIENT_CACHE_DRIVER.release(renderOwner);
				if (!reportUncaughtError(mountedRoot, error)) throw error;
				return;
			}
			if (staged) {
				retireRootBlock(previousRoot!);
				queueRootDeletion(previousRoot, oldFirst, oldLast);
			}
			// First render commits effects on next microtask flush.
			if (!syncFlush && !scheduled) {
				scheduled = true;
				queueMicrotask(flush);
				markDiscreteFlush();
			}
		} finally {
			endRootRender(frame);
			if (ROOT_RENDER_TRANSACTION === null) {
				if (!inFlush) commitRootRenders();
				// A mount from a commit callback lands with the flush's next commit,
				// unless a deferred layout holds that flush: then it lands now.
				else if (
					DEFERRED_LAYOUT_DRIVER &&
					DEFERRED_LAYOUT_DRIVER.holdsPendingQueue() &&
					renderOwner.transaction !== null
				)
					commitRootAlone(renderOwner.transaction);
			}
		}
	};
	root = {
		render(bodyOrElement: unknown, props?: any) {
			if (unmounted) throw new Error(formatClientError(29));
			if (
				!inFlush &&
				CURRENT_BLOCK === null &&
				!inNestedUpdateCallback() &&
				!isTransitionUpdateContext()
			) {
				if (VIEW_TRANSITION_DRIVER) VIEW_TRANSITION_DRIVER.interrupt();
				if (unmounted) return;
			}
			if (inNestedUpdateCallback() || CURRENT_BLOCK !== null) {
				if (nestedRootRenderChain !== UPDATE_CHAIN_ID) {
					nestedRootRenderChain = UPDATE_CHAIN_ID;
					nestedRootRenderCount = 0;
				}
				if (++nestedRootRenderCount > NESTED_UPDATE_LIMIT) {
					// Surface the failure through the ordinary render-error path on the
					// next drain. Throwing directly here could be swallowed by effect
					// error routing or unwind an active render replacement half-finished.
					if (rootBlock !== null && !rootBlock.disposed) {
						blockRare(rootBlock).updateError = true;
						scheduleRender(rootBlock);
					}
					return;
				}
			} else {
				UPDATE_CHAIN_ID++;
				NESTED_UPDATE_CHAIN_ID++;
				nestedRootRenderChain = UPDATE_CHAIN_ID;
				nestedRootRenderCount = 0;
			}
			// React-style `render(<App foo={x}/>)` arrives as an element descriptor:
			// unwrap to (type, props). The `render(body, props)` form passes through.
			let body: ComponentBody;
			let nextKey: any = null;
			if (ELEMENT_DESCRIPTORS && isElementDescriptor(bodyOrElement)) {
				if (arguments.length > 1) warnRootRenderSecondArgument(props, container);
				nextKey = bodyOrElement.key ?? null;
				if (!GENERIC_ROOTS_USED || typeof bodyOrElement.type === 'function') {
					body = bodyOrElement.type as ComponentBody;
					props = bodyOrElement.props;
				} else {
					// Host JSX at a root is a normal React renderable. Feed the whole
					// descriptor to the return-value reconciler instead of calling its tag.
					body = ROOT_RENDERABLE_BODY;
					props = bodyOrElement;
				}
			} else if (!GENERIC_ROOTS_USED || typeof bodyOrElement === 'function') {
				// OCTANE API: a compiled component body plus props is a supported root
				// overload, unlike React where a bare function is an invalid child.
				body = bodyOrElement as ComponentBody;
			} else {
				body = ROOT_RENDERABLE_BODY;
				if (typeof bodyOrElement === 'symbol') {
					if (process.env.NODE_ENV !== 'production') {
						console.error(
							`Symbols are not valid as an Octane child.\n  root.render(${String(bodyOrElement)})`,
						);
					}
					props = null;
				} else {
					props = bodyOrElement;
				}
			}
			// This request supersedes the previous one, and its transition.
			if (TRANSITION_ROOT_DRIVER) TRANSITION_ROOT_DRIVER.supersedeRequest(renderOwner, true);
			// A same-component props refresh can update the retained screen while
			// its state transition still waits. Keep that wakeup, but retry it using
			// the new props below. Identity changes discard the old held state.
			const keepTransition = TRANSITION_ROOT_DRIVER
				? TRANSITION_HOLDERS?.has(renderOwner) === true &&
					rootBlock !== null &&
					!rootBlock.disposed &&
					currentBody === body &&
					Object.is(currentKey, nextKey)
				: false;
			if (!keepTransition) {
				if (TRANSITION_ROOT_DRIVER) TRANSITION_ROOT_DRIVER.discard(renderOwner);
				renderOwner.generation++;
				renderOwner.wakeable = null;
			}
			if (
				rootBlock !== null &&
				!rootBlock.disposed &&
				currentBody === body &&
				Object.is(currentKey, nextKey)
			) {
				// A same-component request supersedes retry generations without
				// invalidating a prepared commit for that still-current root.
				// Identity replacements and unmounts never refresh its receipt.
				if (VIEW_TRANSITION_DRIVER) VIEW_TRANSITION_DRIVER.refreshPendingOwner(renderOwner);
				if (COMMITTING_OWNER === renderOwner) COMMITTING_GENERATION = renderOwner.generation;
			}
			if (ROOT_SUSPENSE) renderOwner.nativeRetry?.clear();
			if (
				(signalDocumentEnabled || ROOT_SIGNAL_OPTIONS) &&
				ROOT_SUSPENSE &&
				renderOwner.retrySignalOwners !== undefined
			)
				clearSignalRetryOwners(renderOwner);
			if (SUBMIT_DISPATCH_DRIVER && ACTIVE_SUBMIT_DISPATCH && ACTIVE_TRANSITION_ACTION_BATCH)
				ACTIVE_SUBMIT_DISPATCH.updates++;
			if (CLIENT_CACHE_DRIVER) CLIENT_CACHE_DRIVER.schedule(renderOwner);
			renderOwner.retryKey = null;
			renderOwner.request = null;
			if (renderOwner.transaction?.aborted === true) renderOwner.transaction = null;
			renderOwner.retry = (deferred) =>
				renderResolved(body, props, nextKey, deferred ? 'transition' : undefined, deferred);
			renderResolved(body, props, nextKey);
		},
		unmount() {
			if (arguments.length > 0) warnRootUnmountArgument();
			if (unmounted) return;
			// Interrupting a deferred native update can publish it synchronously.
			// An explicit unmount must not first accept a speculative early takeover.
			// Only a hydrateRoot root holds leases.
			const presentationRefs =
				PRESENTATION_HYDRATION_DRIVER && renderOwner.bindingLeases !== undefined
					? PRESENTATION_HYDRATION_DRIVER.unmountPresentationRefs(renderOwner)
					: null;
			if (presentationRefs !== null) renderOwner.generation++;
			// Public unmount owns a synchronous subscription/ref teardown even when
			// the preceding mutation was waiting for resources before layout.
			if (
				!inFlush &&
				CURRENT_BLOCK === null &&
				!inNestedUpdateCallback() &&
				EFFECT_EVENT_LIFECYCLE_DEPTH === 0
			) {
				if (VIEW_TRANSITION_DRIVER) VIEW_TRANSITION_DRIVER.interrupt();
				if (unmounted) return;
			}
			// A public, externally initiated unmount is a new update boundary. Its
			// effect cleanups may schedule other live roots, and must not inherit a
			// nearly-exhausted chain from earlier work. Nested unmounts during an
			// active render/commit lifecycle keep the current chain instead.
			if (
				!inFlush &&
				CURRENT_BLOCK === null &&
				!inNestedUpdateCallback() &&
				EFFECT_EVENT_LIFECYCLE_DEPTH === 0
			) {
				UPDATE_CHAIN_ID++;
				NESTED_UPDATE_CHAIN_ID++;
			}
			if (
				process.env.NODE_ENV !== 'production' &&
				!renderOwner.preservePresentation &&
				(inFlush ||
					CURRENT_BLOCK !== null ||
					EFFECT_BODY_DEPTH > 0 ||
					EFFECT_EVENT_LIFECYCLE_DEPTH > 0)
			) {
				warnRootLifecycleUnmount();
			}
			unmounted = true;
			renderOwner.disposed = true;
			if (PRESENTATION_HYDRATION_DRIVER)
				PRESENTATION_HYDRATION_DRIVER.releaseRootLeases(renderOwner, rootBlock);
			if (ROOT_SUSPENSE) renderOwner.nativeRetry?.clear();
			if (
				(signalDocumentEnabled || ROOT_SIGNAL_OPTIONS) &&
				ROOT_SUSPENSE &&
				renderOwner.retrySignalOwners !== undefined
			)
				clearSignalRetryOwners(renderOwner);
			if (CLIENT_CACHE_DRIVER) CLIENT_CACHE_DRIVER.release(renderOwner);
			renderOwner.retry = noop;
			if (TRANSITION_ROOT_DRIVER) {
				TRANSITION_ROOT_DRIVER.supersedeRequest(renderOwner, false);
				TRANSITION_ROOT_DRIVER.discard(renderOwner);
			}
			renderOwner.generation++;
			renderOwner.wakeable = null;
			renderOwner.request = null;
			if (renderOwner.transaction !== null) rollbackRootRender(renderOwner.transaction);
			ROOT_TEARDOWN_DEPTH++;
			try {
				if (rootBlock) {
					DOM_ROOT_DISPOSERS.delete(rootBlock);
					if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
						__devtoolsUnregisterRoot(
							rootBlock as unknown as import('../devtools-hook.js').DevtoolsScopeLike,
						);
					// Skip the per-Block DOM walk recursion (~3 removeChild ops × every
					// Block in the tree). Run cleanups + scope teardown only, then clear
					// the container in one shot. Portals self-detach during the recursive
					// teardown because their DOM lives in a foreign target — see the
					// portalSlotSlot branch in unmountScope. This also deliberately makes
					// unmount safe after external DOM removal instead of surfacing the
					// renderer-specific NotFoundError React happens to expose. Its content
					// retires before any cleanup runs, even a presentation left in place:
					// its handlers belong to this root.
					retireHostRange(getFirstChild(container), null);
					if (PRESENTATION_HYDRATION_DRIVER && presentationRefs !== null)
						PRESENTATION_HYDRATION_DRIVER.withRefDetachSuppression(presentationRefs, () =>
							unmountBlock(rootBlock!, false),
						);
					else unmountBlock(rootBlock!, false);
					// Root unmount runs outside any flush, so no commit follows — drain the
					// teardown ref detaches queued above directly.
					if (drainRefDetaches) drainRefDetaches();
					if (!renderOwner.preservePresentation) clearRootContainer(container);
					// Public unmount ends the subscription lifetime synchronously.
					// Normal reconciler deletions retain their deferred passive phase.
					drainDeferredPassiveUnmounts();
					rootBlock = null;
					currentBody = null;
					currentKey = null;
				}
			} finally {
				ROOT_TEARDOWN_DEPTH--;
				// An unresolved wakeable may retain its ping indefinitely. Leave it
				// only the disposed owner token, not a tree, hydration closure or props.
				idState.signalState?.opaqueKeys?.clear();
				if (NATIVE_READ_DRIVER) {
					renderOwner.hasNativePublication = false;
					if (COMMIT_WORK && NATIVE_READ_PUBLICATIONS)
						NATIVE_READ_PUBLICATIONS.clearDeferredRefs(renderOwner);
				}
				renderOwner.current = null;
				renderOwner.container = null;
				renderOwner.retry = noop;
				renderOwner.adopt = undefined;
				renderOwner.initialDocumentSignals = undefined;
				renderOwner.retryKey = null;
				renderOwner.transaction = null;
				unregisterDelegationTarget(container, true);
				releaseRootContainer(container, ownerToken);
			}
		},
	};
	if (rootBlock !== null) {
		registerRootDisposer(rootBlock);
		// Only hydrateRoot starts with an existing block. A suspended adoption
		// retries with fresh scopes while keeping the same server nodes and Root.
		renderOwner.adopt = (block) => {
			if (rootBlock !== null) DOM_ROOT_DISPOSERS.delete(rootBlock);
			rootBlock = block;
			renderOwner.current = block;
			registerRootDisposer(block);
		};
	}
	return root;
}
