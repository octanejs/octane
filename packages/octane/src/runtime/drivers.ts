// Optional-capability drivers
//
// The module-scope slots that core code tests by truthiness to reach an
// optional capability, and every function that assigns one. A bundle that never
// installs a capability never writes its slot, and oxc then drops the code the
// slot guards, but only in reads below the slot's declaration. This module
// evaluates before every module that reads them, so every read is below its
// slot. ESM lets only the declaring module assign a binding, so each installer
// lives here too.

import { hydrating, startHydration } from '../hydration-flag.js';
import { RESTORE_EVENT_LIST, RESTORE_EVENT_FLAGS } from '../event-names.js';
import { __devtoolsSetNativeReadInspector } from '../devtools-hook.js';
import { formatClientError } from '../error-codes.client.generated.js';
import {
	type NativeReadDriver,
	type NativeReadPublications,
	attachClientNativeReadWitnesses,
	createNativeReadDriver,
	createNativeReadPublications,
	createNativeReadRefTracker,
} from '../signals/native-read-client.js';
import type { NativeReadWitnessController } from '../signals/native-read-collector.js';
import {
	registerSignalDeclarationStage,
	supplyNativeAdoptionMiss,
} from '../signals/read-protocol.js';
import {
	NATIVE_PRODUCER_PUBLICATION_USED,
	markSignalOwnerActive,
} from '../signals/signal-flags.js';
import { enableSignalDocument } from '../signals/document-owner.js';
import type { VtScopeDriver, VtCallbackDriver, VtRelayDriver } from './view-transition.js';
import type {
	HookSlot,
	EffectEventCell,
	Scope,
	Block,
	TransitionActionBatch,
	RootRenderOwner,
	RootRenderTransaction,
	RefAttach,
	UncommittedRefAttaches,
	SuspenseRefEntry,
	OffscreenCapture,
	EffectSlot,
} from './types.js';
import {
	currentSignalDeclarationStage,
	inspectNativeReadScope,
	replayNativeUnpublishedRefs,
	retainNativeRetryReads,
} from './signal-owners.js';
import {
	createRootOffscreenCapture,
	blockSubtreeDisposed,
	type ActivityRefState,
	type FragmentInstance,
} from './refs.js';
import {
	scheduleNativeRead,
	releaseNativeAdoptions,
	EFFECT_EVENT_LIFECYCLE_DEPTH,
	type TransitionTaskDriver,
	COMMIT_OP,
	journalRootProperty,
	journalUndo,
	retireDetachedBindingLeases,
	unmountPresentationRefs,
	releaseRootLeases,
	refAttachQueue,
	upgradeTransitionBlock,
	adoptTransitionQueue,
	settleTransitionFalls,
	type ScheduledVisibilityDriver,
	holdsNativeRead,
	drainQueuedRefAttaches,
	drainRegisteredPassivePhase,
	recordRealWarmMemo,
} from './engine.js';
import {
	scheduleRegisteredPassiveFlush,
	drainQueuedEffectEventUpdates,
	drainRegisteredMutationEffects,
	runRegisteredLayoutEffects,
	drainRegisteredPassiveUnmounts,
} from './effects.js';
import {
	checkHookOwner,
	ensureHooks,
	registerHookCleanup,
	missingSlot,
	slotStack,
	slotlessFrames,
	resolveCustomSlot,
} from './hooks.js';
import {
	type TransitionRootDriver,
	type TransitionSuspenseDriver,
	type TransitionWait,
	installPendingSignalHost,
	transitionMemoCells,
	foldTransitionUpdate,
	queueTransitionUpdate,
	dropTransitionRender,
	answerStop,
	dropStop,
	holdError,
	fallbackStop,
	holdsUnrenderedTransition,
	waitsFor,
	wakeRoot,
	waitsAt,
	hasTurns,
	takeTurns,
	settleTurns,
	discardHeldRoot,
	supersedeRootRequest,
	requestWaits,
	requestCommitted,
	placeUrgentBeforeTransitions,
	queueTransitionBlock,
	splitsTransitionCue,
	splitTransitionCue,
	returnTransitionWork,
	armTransitionFalls,
	deferOverlappingStores,
	cancelTransitionFall,
	addTransitionHookToBatch,
	publishTransitionHookBatch,
	queueTransitionError,
	fallTransitionHook,
	markTransitionCue,
	beginTransitionSlice,
	finishTransitionSlice,
	resumePausedTransitions,
	checkSliceYield,
	deferSliceWork,
	deferBlockIfYielded,
	recordSliceBailout,
	inhibitSlice,
	hasPausedTransitions,
	isOwnerPaused,
	canBypassPausedForBlock,
	setDisjointUrgentOwner,
	preemptPausedTransition,
	preemptQueuedPausedTransitions,
	preemptAllPausedTransitions,
	setPendingPausedReveal,
	hasDeferredHiddenReveal,
	takeDeferredHiddenReveal,
	clearDeferredHiddenReveal,
	markDiscreteMicrotask,
	deferDiscreteHiddenReveal,
} from './transitions.js';
import { blockRare, enqueueEffectEventUpdate, keepTransitionWork } from './block.js';
import type { LiteBlockImpl } from './block.js';
import {
	findScheduledVisibilityOwner,
	hideCatchArm,
	holdHiddenRef,
	releaseHeldTransition,
	unmountHiddenArm,
} from './suspense.js';
import {
	CURRENT_SCOPE,
	CURRENT_BLOCK,
	ROOT_RENDER_TRANSACTION,
	ROOT_DISCARD_STAMP,
	WIP_CAPTURE,
	setWipCapture,
	renderVisibleTry,
	attemptHiddenReveal,
	renderTransitionFall,
} from './render.js';
import {
	type RootOptions,
	type RootErrorHandlers,
	registeredReportCaughtError,
	registeredPublishInlineCaughtErrorReports,
	registeredReportUncaughtError,
} from './roots.js';
import {
	PresentationAdoptionMiss,
	retryPresentationMiss,
	presentationMiss,
	currentPresentations,
	retryPresentations,
	presentationRange,
} from './hydration-presentation.js';
import { retryPendingCommit, bindImplicitSignalChild } from './signal-bindings.js';
import {
	registerActivityRef,
	registerActivityInsertionEffect,
	registerActivityPortal,
	detachDeoptTreeRefs,
} from './activity.js';
import {
	BAG_SIZE,
	BAG_STAGED,
	BAG_QUEUED,
	BAG_POOL,
	bagResume,
	commitQueuedBag,
	JOURNAL_OPS,
	withRefDetachSuppression,
} from './commit.js';
import {
	snapshotSubmitDispatch,
	publishRegisteredManualFormPending,
	settleSubmitTransition,
	flushFormResets,
} from './actions.js';
import { type HandlerBundle, EMPTY_ARGS, __delegateEvents } from './events.js';
import {
	type tryMemoBail,
	spliceOffscreenCapture,
	discardOffscreenCapture,
} from './component-slots.js';
import { reconcileKeyed } from './lists.js';
import {
	reconcileDeoptHost,
	hostElementBody,
	adoptsPureHost,
	landHostPair,
	unchangedScopedHostDescriptor,
	buildDeoptAdoptQueue,
	placeUpgradedList,
} from './deopt.js';
import {
	maybeFlushDiscrete,
	UNCONTROLLED,
	type ControlledState,
	type DevFormCheck,
	controlledDelivery,
	beginControlledDelivery,
	DEV_FORM_CHECK_MARK,
	DEV_FORM_CHECK_GENERATION,
	renderControlledState,
	drainQueuedControlledSyncs,
	restoreControlledStates,
	maybeEnqueueRestore,
} from './forms.js';
import {
	type HydrationUseSeeds,
	type HydrationChildSlots,
	type HydrationOptionalDom,
	type HydrationSuspense,
	type HydrationSlots,
	createHydrationUseSeeds,
	createHydrationChildSlots,
	createHydrationOptionalDom,
	createHydrationSuspense,
	createHydrationSlots,
} from './hydration.js';
import { ROOT_SUSPENSE, installRootRollback, installRootSuspense } from '../rollback-flag.js';
import {
	COMMIT_WORK,
	markCommitWork,
	enableCatchArm,
	markEffectEventUpdatesUsed,
	markEffectEventActionsUsed,
	markControlledSyncsUsed,
	enableKeyedLists,
	markMutationEffectsUsed,
	markPassiveEffectsUsed,
	enableDescriptorHosts,
	markActivitySlotsUsed,
	markRootSignalOptions,
	markSignalBindingsEnabled,
} from '../capability-flags.js';

// The consumer's bundler substitutes the whole Node environment expression below,
// so the source guard must stay written out literally. Declared module-locally — never
// `declare global`, which would ship in the tarball — so this file type-checks in
// a browser app that has no `@types/node`.
declare const process: { env: { NODE_ENV?: string } };

declare const __OCTANE_PROFILE_ENABLED__: boolean;

// Live region-owner roots (WeakMap exposes no size). Ordinary apps never bind
// one, so every bridge lookup's caller first tests this count by truthiness:
// one integer test per read, and a bundle without bindRendererRegionOwner
// never assigns it and omits the lookups.
export let RENDERER_REGION_OWNER_COUNT = 0;
export function updateRendererRegionOwnerCount(delta: 1 | -1): void {
	RENDERER_REGION_OWNER_COUNT += delta;
	if (delta > 0) enableCatchArm();
}

// Every producer of commit-phase callbacks installs this before its first
// entry: effect slots, external-store checks, Effect Events, commit actions
// (Activity and Suspense hides, linked state, signal control adoption), ref
// attaches and detaches (Fragment refs queue one), and controlled forms. A
// bundle with none never writes it, so a commit, and the capture that carries
// its work, skips those phases.
export function installCommitWork(): void {
	markCommitWork();
	installCapture();
}

// Creator-installed offscreen-capture driver. A bundle with no commit work,
// boundaries, hydration, or signals never assigns it, so beginRootRender,
// commitRootTransactions, and rollbackRootRender fold out capture allocation,
// splicing, and discard completely.
export interface CaptureDriver {
	createRoot(): OffscreenCapture;
	splice(capture: OffscreenCapture, deferredNativeAcceptance?: boolean): void;
	discard(capture: OffscreenCapture | null): void;
}
export let CAPTURE_DRIVER: CaptureDriver | null = null;

export function installCapture(): void {
	if (!CAPTURE_DRIVER) {
		CAPTURE_DRIVER = {
			createRoot: createRootOffscreenCapture,
			splice: spliceOffscreenCapture,
			discard: discardOffscreenCapture,
		};
	}
	if (
		WIP_CAPTURE === null &&
		ROOT_RENDER_TRANSACTION !== null &&
		ROOT_RENDER_TRANSACTION.capture === null
	) {
		const capture = createRootOffscreenCapture();
		ROOT_RENDER_TRANSACTION.capture = capture;
		setWipCapture(capture);
	}
}

// Ref queues own commit and subtree visibility work. Install before either
// queue publishes its first entry, including deferred or unpublished refs.
// Suspense/Activity reveal walks call REF_ATTACH_DRIVER instead of
// queueRefAttach directly so ref-free apps never retain the ref runtime.
export let REF_ATTACH_DRIVER: typeof queueRefAttach | null = null;
export let drainRefAttaches: typeof drainQueuedRefAttaches = noop;
// Creator-installed de-opt host ref teardown walker. Only `noteDeoptRef`
// (when a de-opt descriptor actually carries a ref) installs it, so compiled
// apps and ref-free de-opt apps skip per-DOM-node teardown walks and drop the
// walker completely.
export let DEOPT_REF_DETACH: typeof detachDeoptTreeRefs | null = null;
export function installDeoptRefDetach(): void {
	DEOPT_REF_DETACH = detachDeoptTreeRefs;
}
// Root scope of an aborted mount currently being torn down. Guards against
// firing ref detaches for uncommitted work without retaining subtree ref walks.
export let ABORTED_UNMOUNT_ROOT: Scope | null = null;

export function setAbortedUnmountRoot(root: Scope | null): void {
	ABORTED_UNMOUNT_ROOT = root;
}

// Optional capabilities install these drivers and stages. An application that
// never uses one never assigns its variable, so its minifier can drop the code
// the variable guards. Vite emits top-level `let` as `var` (Rolldown's
// `topLevelVar`), and oxc drops that code only when the never-assigned `var` is
// declared above every read and each read tests its truthiness: `if (D)`,
// `D && D.f()`, or `D ? D.f() : x`. `D !== null`, `D?.f()`, and a plain local
// copy keep the code, so a local copy that must stay is `D ? D : null`. Hence
// these declarations sit here, away from their features. Read every optional
// driver in this module that way, NATIVE_READ_DRIVER included.
export let TRANSITION_TASK_DRIVER: TransitionTaskDriver | null = null;
export let TRANSITION_TASK_FACTORY: (() => TransitionTaskDriver | null) | null = null;
export let TRANSITION_ROOT_DRIVER: TransitionRootDriver | null = null;
export let TRANSITION_SUSPENSE_DRIVER: TransitionSuspenseDriver | null = null;
export let SCHEDULED_VISIBILITY_DRIVER: ScheduledVisibilityDriver | null = null;
// Time-slicing state for transition host tasks. Only transitions.ts writes
// these via setSliceState, so bundles without transitions fold every
// `if (SLICE_ACTIVE)` / `if (SLICE_YIELDED)` guard to false.
export let SLICE_ACTIVE = false;
export let SLICE_YIELDED = false;
/** What transitions wait for in each root. It stays null until one has to wait (holdAttempt). */
export let TRANSITION_WAITS: Set<TransitionWait> | null = null;
export function transitionWaits(): Set<TransitionWait> {
	return (TRANSITION_WAITS ??= new Set());
}
export function setSliceState(active: boolean, yielded: boolean): void {
	SLICE_ACTIVE = active;
	SLICE_YIELDED = yielded;
}

interface HostedRefDriver {
	readonly skipped: RefAttach[] | null;
	iterate(queue: RefAttach[]): IterableIterator<RefAttach>;
	discardSubtree(root: Block): void;
	finishRetirement(roots: readonly Block[]): void;
}
export let HOSTED_REF_DRIVER: HostedRefDriver | null = null;

export function installHostedRefDriver(driver: HostedRefDriver): void {
	HOSTED_REF_DRIVER ??= driver;
}

// The root render journal. A root render updates its scopes' records in place
// while its DOM writes wait for the commit (#2043), so only a feature that can
// drop a render needs those updates undone: Suspense and use(), lazy,
// hydration, native-read validation and ViewTransition holds. Each installs
// the journal before its first render (rollback-flag.ts). Without one,
// nothing assigns the state below, so every journal write folds away, and a
// render ends in its commit or in its root's teardown: an uncaught error or an
// unmount, which needs nothing undone (rollbackRootRender).
/** Flat undo log, four slots per entry: kind, target, a, b. */
export let TRANSITION_JOURNAL: any[] | null = null;
/** Bags already captured in the open window, so each is snapshotted once. */
export let TRANSITION_JOURNAL_BAGS: Map<object, number> | null = null;
export let TRANSITION_JOURNAL_CHECKPOINT = 0;
/** Bag snapshots use one stamp per rollback window, including nested boundaries. */
export let TRANSITION_JOURNAL_BAG_WINDOW = 0;
let NEXT_TRANSITION_JOURNAL_BAG_WINDOW = 0;
/** Open windows: 1 in a root render. Boundaries nest, and only the outermost may drop the log. */
export let TRANSITION_JOURNAL_DEPTH = 0;
/** Ops length when the innermost open window began; 0 for the root window. */
export let OPS_CHECKPOINT = 0;
const OPS_CHECKPOINTS: number[] = [];
const TRANSITION_JOURNAL_WINDOWS: number[] = [];
const TRANSITION_JOURNAL_BAG_WINDOWS: number[] = [];
/** A rollback is replaying the journal: what it undoes journals and queues nothing. */
export let ROOT_RENDER_ROLLBACK = false;
/** The windows root render frames interrupted, six slots each; frames nest. */
const ROOT_JOURNAL_FRAMES: any[] = [];

/** Open a root render frame's journal window, saving the one it interrupts (beginRootRender). */
export function enterRootJournal(transaction: RootRenderTransaction): void {
	ROOT_JOURNAL_FRAMES.push(
		TRANSITION_JOURNAL,
		TRANSITION_JOURNAL_BAGS,
		TRANSITION_JOURNAL_CHECKPOINT,
		TRANSITION_JOURNAL_BAG_WINDOW,
		TRANSITION_JOURNAL_DEPTH,
		OPS_CHECKPOINT,
	);
	if (transaction.log === null) {
		transaction.log = [];
		transaction.bags = new Map();
		transaction.bagWindow = ++NEXT_TRANSITION_JOURNAL_BAG_WINDOW;
	}
	TRANSITION_JOURNAL = transaction.log;
	TRANSITION_JOURNAL_BAGS = transaction.bags;
	TRANSITION_JOURNAL_CHECKPOINT = 0;
	TRANSITION_JOURNAL_BAG_WINDOW = transaction.bagWindow;
	TRANSITION_JOURNAL_DEPTH = 1;
	OPS_CHECKPOINT = 0;
}

/** Restore the window the closing root render frame interrupted (endRootRender). */
export function exitRootJournal(): void {
	const frames = ROOT_JOURNAL_FRAMES;
	// A frame that began before the journal was installed entered no window.
	// Frames nest, so every frame entered since has already left.
	if (frames.length === 0) return;
	OPS_CHECKPOINT = frames.pop();
	TRANSITION_JOURNAL_DEPTH = frames.pop();
	TRANSITION_JOURNAL_BAG_WINDOW = frames.pop();
	TRANSITION_JOURNAL_CHECKPOINT = frames.pop();
	TRANSITION_JOURNAL_BAGS = frames.pop();
	TRANSITION_JOURNAL = frames.pop();
}

/** Open a nested window and return the checkpoint to roll back to (armTransitionJournal). */
export function openJournalWindow(): number {
	TRANSITION_JOURNAL ??= [];
	TRANSITION_JOURNAL_BAGS ??= new Map();
	TRANSITION_JOURNAL_WINDOWS.push(TRANSITION_JOURNAL_CHECKPOINT);
	TRANSITION_JOURNAL_BAG_WINDOWS.push(TRANSITION_JOURNAL_BAG_WINDOW);
	TRANSITION_JOURNAL_CHECKPOINT = TRANSITION_JOURNAL.length;
	TRANSITION_JOURNAL_BAG_WINDOW = ++NEXT_TRANSITION_JOURNAL_BAG_WINDOW;
	TRANSITION_JOURNAL_DEPTH++;
	const checkpoint = TRANSITION_JOURNAL.length;
	OPS_CHECKPOINTS.push(OPS_CHECKPOINT);
	const transaction = ROOT_RENDER_TRANSACTION;
	if (transaction !== null) {
		OPS_CHECKPOINT = transaction.ops.length;
		TRANSITION_JOURNAL.push(
			JOURNAL_OPS,
			transaction,
			OPS_CHECKPOINT,
			transaction.retired?.size ?? 0,
		);
	}
	return checkpoint;
}

/** Re-enter a yielded boundary's existing journal window without pushing a duplicate JOURNAL_OPS. */
export function reenterJournalWindow(
	checkpoint: number,
	bagWindow: number,
	opsCheckpoint: number,
): void {
	TRANSITION_JOURNAL_WINDOWS.push(TRANSITION_JOURNAL_CHECKPOINT);
	TRANSITION_JOURNAL_BAG_WINDOWS.push(TRANSITION_JOURNAL_BAG_WINDOW);
	OPS_CHECKPOINTS.push(OPS_CHECKPOINT);
	TRANSITION_JOURNAL_CHECKPOINT = checkpoint;
	TRANSITION_JOURNAL_BAG_WINDOW = bagWindow;
	OPS_CHECKPOINT = opsCheckpoint;
	TRANSITION_JOURNAL_DEPTH++;
}

/** Close the window openJournalWindow opened (disarmTransitionJournal). */
export function closeJournalWindow(): void {
	TRANSITION_JOURNAL_CHECKPOINT = TRANSITION_JOURNAL_WINDOWS.pop()!;
	TRANSITION_JOURNAL_BAG_WINDOW = TRANSITION_JOURNAL_BAG_WINDOWS.pop()!;
	OPS_CHECKPOINT = OPS_CHECKPOINTS.pop()!;
	if (--TRANSITION_JOURNAL_DEPTH === 0) {
		TRANSITION_JOURNAL = null;
		TRANSITION_JOURNAL_BAGS = null;
	}
}

/** Mark a rollback's replay (rollbackRootRender), returning the previous mark. */
export function markRootRenderRollback(rolling: boolean): boolean {
	const previous = ROOT_RENDER_ROLLBACK;
	ROOT_RENDER_ROLLBACK = rolling;
	return previous;
}
// Record actual committed ref identities only when an Activity is in use. A
// hidden render may already have replaced its manifest's ref before cleanup;
// the committed identity is the one that must be disconnected exactly once.
export let activityRefState: WeakMap<Element | FragmentInstance, ActivityRefState> | null = null;
// Cells install their own commit drains so apps without these hooks can omit them.
// Captured updates already passed cell creation and use the same live drains.
export function installEffectEventActions(): void {
	markEffectEventActionsUsed();
	installCommitWork();
}
export let drainEffectEventUpdates: typeof drainQueuedEffectEventUpdates = noop;
// Only effect hooks publish effect slots, so each phase family installs only
// its own commit drains, keeping layout-only and passive-only apps separate.
export let drainMutationEffects: typeof drainRegisteredMutationEffects = () => null;
export let runLayoutEffects: typeof runRegisteredLayoutEffects = noop;
export let drainPassivePhase: typeof drainRegisteredPassivePhase = noop;
export let drainDeferredPassiveUnmounts: typeof drainRegisteredPassiveUnmounts = noop;
export let schedulePassiveFlush: typeof scheduleRegisteredPassiveFlush = noop;
// Only an effect slot queues effects, passive unmounts or a render's effect
// retirement, and every scope.effectSlots comes from enqueueEffect.
export function installMutationEffectDrivers(): void {
	markMutationEffectsUsed();
	installCommitWork();
	drainMutationEffects = drainRegisteredMutationEffects;
	runLayoutEffects = runRegisteredLayoutEffects;
}
export function installPassiveEffectDrivers(): void {
	markPassiveEffectsUsed();
	installCommitWork();
	drainPassivePhase = drainRegisteredPassivePhase;
	drainDeferredPassiveUnmounts = drainRegisteredPassiveUnmounts;
	schedulePassiveFlush = scheduleRegisteredPassiveFlush;
}

// Native reads are a compiler-selected capability. Ordinary applications keep
// only driver tests at renderer boundaries, which their minifier removes; no
// Alien graph, consumer maps, callbacks, or per-Scope fields are allocated by
// the default runtime.
export let NATIVE_READ_DRIVER: NativeReadDriver | null = null;
let NATIVE_READ_PUBLICATIONS_FACTORY: (() => NativeReadPublications) | null = null;
export let NATIVE_READ_PUBLICATIONS: NativeReadPublications | null = null;
export let NATIVE_READ_WITNESSES: NativeReadWitnessController | null = null;
// Installed only by cache(fn). No per-root or per-block fields for other applications.
interface ClientCacheDriver {
	schedule(owner: RootRenderOwner): void;
	suspend(transaction: RootRenderTransaction): void;
	claim(transaction: RootRenderTransaction): void;
	release(owner: RootRenderOwner, commit?: RootRenderTransaction): void;
	layout(transactions: RootRenderTransaction[], active: boolean): void;
	hold(boundary: object): void;
	reveal(boundary: object): void;
}

export let CLIENT_CACHE_DRIVER: ClientCacheDriver | null = null;
export function installClientCache(driver: ClientCacheDriver): void {
	CLIENT_CACHE_DRIVER = driver;
}

// Until withSlot first runs, the private path stack is empty. Direct component
// hooks use their own slot; only custom-hook callers retain path composition.
export let resolveSlot: (slot: HookSlot | undefined, derived?: boolean) => HookSlot | undefined = (
	slot,
) => {
	if (process.env.NODE_ENV !== 'production' && slot !== undefined) checkHookOwner();
	return slot;
};

// Swap the slot resolver only on a cache miss. use() and useContext() have
// no slots, so they consult the same throwing function directly.
export let rejectCachedHook: (() => never) | undefined;

function invalidCacheHook(): never {
	throw new Error(formatClientError(377));
}

export function callCachedFunction(fn: (...args: any[]) => unknown, args: unknown[]): unknown {
	const previous = resolveSlot;
	const previousGuard = rejectCachedHook;
	resolveSlot = rejectCachedHook = invalidCacheHook;
	try {
		return fn.apply(null, args);
	} finally {
		resolveSlot = previous;
		rejectCachedHook = previousGuard;
	}
}

// Only controlled bindings install event restoration. Keeping its concrete
// entry points at that owner lets event-only applications drop the restore
// graph without adding a wrapper call to dispatch. Read the live capability:
// a native target listener can arm the first control after root capture.
export let CONTROLLED_RESTORE_DRIVER: {
	begin: typeof beginControlledDelivery;
	delivery: typeof controlledDelivery;
	enqueue: typeof maybeEnqueueRestore;
	finish: typeof maybeFlushDiscrete;
	restore: typeof restoreControlledStates;
} | null = null;
// Install before queued work drains or a submit transition publishes pending status.
// Keep the call targets stable after installation, including after rollback.
export let drainControlledSyncs: typeof drainQueuedControlledSyncs = noop;
export let TRANSITION_FALL_RENDER: typeof renderTransitionFall | null = null;
export function installTransitionFallRender(): void {
	TRANSITION_FALL_RENDER = renderTransitionFall;
}
export let SUBMIT_DISPATCH_DRIVER: {
	snapshot: typeof snapshotSubmitDispatch;
	publish: typeof publishRegisteredManualFormPending;
	settle: typeof settleSubmitTransition;
} | null = null;
export function installSubmitDispatchDriver(): void {
	installTransitionFallRender();
	SUBMIT_DISPATCH_DRIVER ??= {
		snapshot: snapshotSubmitDispatch,
		publish: publishRegisteredManualFormPending,
		settle: settleSubmitTransition,
	};
}
export let FORM_RESET_DRIVER: typeof flushFormResets | null = null;
export function installFormResetDriver(): void {
	installTransitionFallRender();
	FORM_RESET_DRIVER = flushFormResets;
}
/** Installed when a warm plan registers so apps without warm plans drop recordRealWarmMemo. */
export let WARM_RECORD: typeof recordRealWarmMemo | null = null;
export function installWarmRecord(): void {
	WARM_RECORD = recordRealWarmMemo;
}
/** Installed by useTransition / useActionState / useOptimistic so plain startTransition-only apps drop hook pending cues and falling-edge machinery. */
export let TRANSITION_HOOK_DRIVER: {
	add: typeof addTransitionHookToBatch;
	publish: typeof publishTransitionHookBatch;
	queueError: typeof queueTransitionError;
	cancelFall: typeof cancelTransitionFall;
	fall: typeof fallTransitionHook;
	splitsCue: typeof splitsTransitionCue;
	markCue: typeof markTransitionCue;
	finishPending(batch: TransitionActionBatch): void;
} | null = null;
export function installTransitionHookDriver(): void {
	installTransitionFallRender();
	TRANSITION_HOOK_DRIVER ??= {
		add: addTransitionHookToBatch,
		publish: publishTransitionHookBatch,
		queueError: queueTransitionError,
		cancelFall: cancelTransitionFall,
		fall: fallTransitionHook,
		splitsCue: splitsTransitionCue,
		markCue: markTransitionCue,
		finishPending(batch) {
			batch.hooksPending = false;
			const hook = batch.hook!;
			if (--hook.pendingBatches === 0) hook.publish(false, batch);
			const hooks = batch.hooks;
			if (hooks !== null) {
				for (let i = 0; i < hooks.length; i++) {
					if (--hooks[i].pendingBatches === 0) hooks[i].publish(false, batch);
				}
			}
		},
	};
}
/** Installed by ViewTransition scope="element" (or public ViewTransition) so document-only VT apps drop element-scope machinery. */
export let VT_SCOPE_DRIVER: VtScopeDriver | null = null;
export function setVtScopeDriver(driver: VtScopeDriver): void {
	VT_SCOPE_DRIVER = driver;
}
/** Installed by ViewTransition on* callbacks (or public ViewTransition) so callback-free VT apps drop ViewTransitionPseudoElement & callback dispatch. */
export let VT_CALLBACK_DRIVER: VtCallbackDriver | null = null;
export function setVtCallbackDriver(driver: VtCallbackDriver): void {
	VT_CALLBACK_DRIVER = driver;
}
/** Installed by ViewTransition parentEnter/parentExit props (or public ViewTransition) so relay-free VT apps drop nested relay traversal. */
export let VT_RELAY_DRIVER: VtRelayDriver | null = null;
export function setVtRelayDriver(driver: VtRelayDriver): void {
	VT_RELAY_DRIVER = driver;
}
/** Installed by mountFragmentRef when a Fragment ref is created. */
export let FRAGMENT_REF_TRAMPOLINE: ((instance: any) => void) | null = null;
export function installFragmentRefTrampoline(fn: (instance: any) => void): void {
	FRAGMENT_REF_TRAMPOLINE = fn;
}
/**
 * The host element descriptor renderer. Host descriptors are built only by an
 * element factory (createHostElement, a scoped element record, the public
 * factories) or by compiled JSX whose tag can resolve to a host string, and
 * each installs this first (enableHostDescriptors). Renderable values reach
 * the renderer only through it, so a bundle whose values are compiled bodies,
 * component descriptors, text, arrays and empties retains neither the renderer
 * nor the generic attribute and controlled-form writers it calls.
 *
 * Each entry point is its own binding rather than a field of one driver
 * object: bundles that install the renderer reach every one of them, and a
 * minifier can shorten a binding's name but not a property's. HOST_BODY is
 * set exactly when the renderer is installed, so it doubles as that check.
 */
/** The stable body of a host descriptor whose subtree needs Blocks. */
export let HOST_BODY: typeof hostElementBody | null = null;
/** Reconcile a host descriptor against the node at its position. */
export let HOST_RECONCILE: typeof reconcileDeoptHost | null = null;
/** Whether a raw host element can become a descriptor's Block's element. */
export let HOST_ADOPTS: typeof adoptsPureHost | null = null;
/** Place an adopted host's new marker pair around it at commit. */
export let HOST_LAND_PAIR: typeof landHostPair | null = null;
/** Whether a deferred host shell still resolves to its committed record. */
export let HOST_UNCHANGED: typeof unchangedScopedHostDescriptor | null = null;
/** An upgraded host's raw children, keyed for its first list to adopt. */
export let HOST_ADOPT_QUEUE: typeof buildDeoptAdoptQueue | null = null;
/** Commit an upgraded host's first list over the children it adopted. */
export let HOST_PLACE_UPGRADED: typeof placeUpgradedList | null = null;
/** @internal Installed by every site that can create a host element descriptor. */
export function enableHostDescriptors(): void {
	// The public factories install on every call; later calls stay one check.
	if (HOST_BODY) return;
	enableDescriptorHosts();
	HOST_BODY = hostElementBody;
	HOST_RECONCILE = reconcileDeoptHost;
	HOST_ADOPTS = adoptsPureHost;
	HOST_LAND_PAIR = landHostPair;
	HOST_UNCHANGED = unchangedScopedHostDescriptor;
	HOST_ADOPT_QUEUE = buildDeoptAdoptQueue;
	HOST_PLACE_UPGRADED = placeUpgradedList;
}

// Only memo() marks a memo boundary, so it installs the bail that compares the
// boundary's props, and applications without memo() skip that call per update.
export let MEMO_BAIL: typeof tryMemoBail | null = null;
export function installMemoBail(bail: typeof tryMemoBail): void {
	MEMO_BAIL = bail;
}
export let SIGNAL_CHILD: typeof bindImplicitSignalChild | null = null;
// A signal binding's commit-time read can find its handle pending since render.
// Signal bindings install the retry; other bundles report every commit error.
export let SIGNAL_COMMIT_RETRY: typeof retryPendingCommit | null = null;

/**
 * Hydration work that outlives a pass: preserved `<Hydrate>` activations,
 * native-signal adoptions released at commit, and early binding presentations
 * with their leases. Only the hydration entry points install it
 * (installHydrationDriver), and client paths reach it only behind
 * `hydrationStarted`, so a bundle that never hydrates references none of these
 * implementations, whether or not its minifier folds the flag. It holds only
 * what every client path reaches. The presentation ABI that compiled binding
 * views call (beginPresentationHydration and its writers) keeps its bodies out
 * of the driver, so that hydrating bundles without binding views keep none.
 */
export interface HydrationDriver {
	/** A commit's accepted native-signal adoptions end after its layout phase. */
	releaseNativeAdoptions(): void;
}
export let HYDRATION_DRIVER: HydrationDriver | null = null;

/**
 * Early-binding presentation handoff work. Installed only when a hydrateRoot
 * call passes `bindingLeases` or `controlLeases`, so default-options hydrating
 * apps drop the presentation-handoff and lease-teardown machinery.
 */
export interface PresentationHydrationDriver {
	/** Whether every early presentation a capture prepared is still current. */
	currentPresentations(capture: OffscreenCapture): boolean;
	retryPresentations(capture: OffscreenCapture): void;
	/** A committed root retires the leases of early bindings it removed. */
	retireDetachedBindingLeases(owner: RootRenderOwner): void;
	/** An unmounting root's prepared presentations' refs, or null. */
	unmountPresentationRefs(owner: RootRenderOwner): SuspenseRefEntry[] | null;
	/** Suppress teardown detaches for refs that never published (unmountPresentationRefs). */
	withRefDetachSuppression: typeof withRefDetachSuppression;
	/** An unmounted root ends its control and binding leases. */
	releaseRootLeases(owner: RootRenderOwner, root: Block | null): void;
	isPresentationMiss(error: unknown): error is PresentationAdoptionMiss;
	retryPresentationMiss: typeof retryPresentationMiss;
	/** An early presentation refuses its takeover (PresentationAdoptionMiss). */
	presentationMiss(retry?: boolean): never;
	/** The lease's range a binding text or slot of an early presentation adopts. */
	presentationRange: typeof presentationRange;
}
export let PRESENTATION_HYDRATION_DRIVER: PresentationHydrationDriver | null = null;
export function installPresentationHydrationDriver(): void {
	installCapture();
	PRESENTATION_HYDRATION_DRIVER ??= {
		currentPresentations,
		retryPresentations,
		retireDetachedBindingLeases,
		unmountPresentationRefs,
		withRefDetachSuppression,
		releaseRootLeases,
		isPresentationMiss: (error): error is PresentationAdoptionMiss =>
			error instanceof PresentationAdoptionMiss,
		retryPresentationMiss,
		presentationMiss,
		presentationRange,
	};
}

// Double-keyed feature hydration sub-drivers. `installHydrationDriver()` (only
// reachable from hydration entry points) supplies each factory, while each
// feature module calls `ensureHydration*()` behind its hydration guard:
// - Client-only bundles (Vite & esbuild) never reach `installHydrationDriver()`,
//   so they drop every hydration factory body completely.
// - Hydrating bundles without a feature (Vite/oxc) never call its `ensure*()`,
//   so its `_USED` flag is never written and oxc folds its factory to `null`.
let HYDRATION_USE_SEEDS_FACTORY: (() => HydrationUseSeeds) | null = null;
let HYDRATION_USE_SEEDS_USED = false;
export let HYDRATION_USE_SEEDS: HydrationUseSeeds | null = null;
export function ensureHydrationUseSeeds(): HydrationUseSeeds {
	HYDRATION_USE_SEEDS_USED = true;
	return (HYDRATION_USE_SEEDS ??= HYDRATION_USE_SEEDS_FACTORY!());
}

let HYDRATION_CHILD_SLOTS_FACTORY: (() => HydrationChildSlots) | null = null;
let HYDRATION_CHILD_SLOTS_USED = false;
export let HYDRATION_CHILD_SLOTS: HydrationChildSlots | null = null;
export function ensureHydrationChildSlots(): HydrationChildSlots {
	HYDRATION_CHILD_SLOTS_USED = true;
	return (HYDRATION_CHILD_SLOTS ??= HYDRATION_CHILD_SLOTS_FACTORY!());
}

let HYDRATION_OPTIONAL_DOM_FACTORY: (() => HydrationOptionalDom) | null = null;
let HYDRATION_OPTIONAL_DOM_USED = false;
export let HYDRATION_OPTIONAL_DOM: HydrationOptionalDom | null = null;
export function ensureHydrationOptionalDom(): HydrationOptionalDom {
	HYDRATION_OPTIONAL_DOM_USED = true;
	return (HYDRATION_OPTIONAL_DOM ??= HYDRATION_OPTIONAL_DOM_FACTORY!());
}

let HYDRATION_SUSPENSE_FACTORY: (() => HydrationSuspense) | null = null;
let HYDRATION_SUSPENSE_USED = false;
export let HYDRATION_SUSPENSE: HydrationSuspense | null = null;
export function ensureHydrationSuspense(): HydrationSuspense {
	HYDRATION_SUSPENSE_USED = true;
	installCapture();
	return (HYDRATION_SUSPENSE ??= HYDRATION_SUSPENSE_FACTORY!());
}

let HYDRATION_SLOTS_FACTORY: (() => HydrationSlots) | null = null;
let HYDRATION_SLOTS_USED = false;
export let HYDRATION_SLOTS: HydrationSlots | null = null;
export function ensureHydrationSlots(): HydrationSlots {
	HYDRATION_SLOTS_USED = true;
	return (HYDRATION_SLOTS ??= HYDRATION_SLOTS_FACTORY!());
}

// Only root entry points whose ABI permits options install these. Plain-option
// entries (error callbacks / identifierPrefix only) install error handlers
// without setting ROOT_SIGNAL_OPTIONS, so signal-free apps drop signal-owner
// and presentation-lease machinery even when passing onUncaughtError/etc.
export let ROOT_ERROR_HANDLERS: WeakMap<Block, RootErrorHandlers> | null = null;
export let registerRootOptions: typeof registerEnabledRootErrorHandlers | null = null;
export function installRootErrorOptions(): void {
	registerRootOptions = registerEnabledRootErrorHandlers;
}
export function installRootOptions(): void {
	registerRootOptions = registerEnabledRootErrorHandlers;
	markRootSignalOptions();
}
export let reportCaughtError: typeof registeredReportCaughtError = () => false;
export let reportUncaughtError: typeof registeredReportUncaughtError = () => false;
export let publishInlineCaughtErrorReports: typeof registeredPublishInlineCaughtErrorReports = noop;

/** @internal Compiler/runtime module-signal capability version 1. */
export function enableSignalBindings(abi = 1, potentialOnly = false): void {
	if (abi !== 1) throw new TypeError(formatClientError(74));
	markSignalBindingsEnabled();
	installCapture();
	markSignalOwnerActive();
	SIGNAL_CHILD = bindImplicitSignalChild;
	SIGNAL_COMMIT_RETRY = retryPendingCommit;
	if (!potentialOnly) enableSignalDocument(abi);
}

export function ensureNativeReadPublications(): NativeReadPublications {
	return (NATIVE_READ_PUBLICATIONS ??= NATIVE_READ_PUBLICATIONS_FACTORY!());
}

export function ensureNativeReadWitnesses(): NativeReadWitnessController {
	return (NATIVE_READ_WITNESSES ??= attachClientNativeReadWitnesses(ensureNativeReadDriver()));
}

export function setTransitionTaskDriver(driver: TransitionTaskDriver | null): void {
	if (driver !== null) TRANSITION_TASK_DRIVER = driver;
}

export function ensureNativeReadDriver(): NativeReadDriver {
	if (NATIVE_READ_DRIVER) return NATIVE_READ_DRIVER;
	// A render whose native reads changed before its commit is dropped.
	installRootRollback();
	installCapture();
	registerSignalDeclarationStage(currentSignalDeclarationStage);
	// Installed through this factory so signal-free esbuild bundles never pull
	// transition-task helpers from scheduleNativeRead, while writable-only Vite
	// bundles fold NATIVE_PRODUCER_PUBLICATION_USED to false.
	TRANSITION_TASK_FACTORY ??= () =>
		NATIVE_PRODUCER_PUBLICATION_USED
			? {
					queue: queueTransitionBlock,
					adopt: adoptTransitionQueue,
					upgrade: upgradeTransitionBlock,
				}
			: null;
	// Installed through this factory so signal-free esbuild bundles never pull
	// publication or deferred-ref helpers from acceptNativeCapture/drainRefAttaches.
	NATIVE_READ_PUBLICATIONS_FACTORY ??= () =>
		COMMIT_WORK
			? createNativeReadPublications(() =>
					REF_ATTACH_DRIVER
						? createNativeReadRefTracker({
								replayRefs: (capture, owner) =>
									replayNativeUnpublishedRefs(
										capture as OffscreenCapture,
										owner as RootRenderOwner,
									),
								refDisposed: (entry) => blockSubtreeDisposed((entry as RefAttach).block),
							})
						: null,
				)
			: null!;
	NATIVE_READ_DRIVER = createNativeReadDriver({
		capture: () => WIP_CAPTURE,
		cleanup: registerHookCleanup,
		schedule: scheduleNativeRead,
		suspended: (block, reads) => {
			if (ROOT_SUSPENSE) retainNativeRetryReads(block, reads);
		},
	});
	if (typeof __OCTANE_PROFILE_ENABLED__ !== 'undefined' && __OCTANE_PROFILE_ENABLED__)
		__devtoolsSetNativeReadInspector(inspectNativeReadScope);
	return NATIVE_READ_DRIVER;
}

export function ensureTransitionDrivers(): void {
	if (!TRANSITION_ROOT_DRIVER) {
		installRootRollback();
		TRANSITION_ROOT_DRIVER = {
			fold: foldTransitionUpdate,
			queue: queueTransitionUpdate,
			memoCells: transitionMemoCells,
			keep: keepTransitionWork,
			splitCue: splitTransitionCue,
			returnWork: returnTransitionWork,
			armFalls: armTransitionFalls,
			deferOverlappingStores,
			settleFalls: settleTransitionFalls,
			drop(transaction, resumed) {
				if (ROOT_SUSPENSE) ensureTransitionSuspense();
				return dropTransitionRender(transaction, resumed);
			},
			discard: discardHeldRoot,
			supersedeRequest: supersedeRootRequest,
			requestWaits,
			requestCommitted,
			placeUrgent: placeUrgentBeforeTransitions,
			drainYielded: false,
			paused: false,
			beginSlice: beginTransitionSlice,
			finishSlice: finishTransitionSlice,
			resumePaused: resumePausedTransitions,
			checkYield: checkSliceYield,
			defer: deferSliceWork,
			deferIfYielded: deferBlockIfYielded,
			recordBailout: recordSliceBailout,
			inhibit: inhibitSlice,
			hasPaused: hasPausedTransitions,
			isPaused: isOwnerPaused,
			canBypassPaused: canBypassPausedForBlock,
			setDisjointOwner: setDisjointUrgentOwner,
			preempt: preemptPausedTransition,
			preemptQueued: preemptQueuedPausedTransitions,
			preemptAll: preemptAllPausedTransitions,
		};
		installPendingSignalHost();
		if (ROOT_SUSPENSE && SCHEDULED_VISIBILITY_DRIVER?.reveal != null) ensureTransitionSuspense();
	}
	TRANSITION_TASK_DRIVER ??= {
		queue: queueTransitionBlock,
		adopt: adoptTransitionQueue,
		upgrade: upgradeTransitionBlock,
	};
}

function ensureTransitionSuspense(): TransitionSuspenseDriver | null {
	if (!ROOT_SUSPENSE || !TRANSITION_ROOT_DRIVER) return null;
	return (TRANSITION_SUSPENSE_DRIVER ??= {
		answer: answerStop,
		drop: dropStop,
		holdError,
		fallback: fallbackStop,
		holdsUnrendered: holdsUnrenderedTransition,
		waitsFor,
		wake: wakeRoot,
		waitsAt,
		hasTurns,
		takeTurns,
		settleTurns,
		setPausedReveal: setPendingPausedReveal,
		hasDeferredReveal: hasDeferredHiddenReveal,
		takeDeferredReveal: takeDeferredHiddenReveal,
		clearDeferredReveal: clearDeferredHiddenReveal,
		markDiscrete: markDiscreteMicrotask,
		deferDiscreteReveal: deferDiscreteHiddenReveal,
	});
}

export function ensureScheduledVisibilityDriver(): void {
	const driver = (SCHEDULED_VISIBILITY_DRIVER ??= {
		find: findScheduledVisibilityOwner,
		holdsNativeRead: null,
		reveal: null,
		visible: null,
		release: null,
		unmountArm: null,
		hideArm: null,
		holdRef: null,
		rehide: null,
		retryActivity: null,
	});
	if (driver.reveal === null) {
		driver.find = findScheduledVisibilityOwner;
		driver.holdsNativeRead = holdsNativeRead;
		driver.reveal = attemptHiddenReveal;
		driver.visible = renderVisibleTry;
		driver.release = releaseHeldTransition;
		driver.unmountArm = unmountHiddenArm;
		driver.hideArm = hideCatchArm;
		driver.holdRef = holdHiddenRef;
		if (ROOT_SUSPENSE && TRANSITION_ROOT_DRIVER) ensureTransitionSuspense();
	}
}

export function installActivityVisibilityDriver(
	find: ScheduledVisibilityDriver['find'],
	rehide: NonNullable<ScheduledVisibilityDriver['rehide']>,
	retryActivity: NonNullable<ScheduledVisibilityDriver['retryActivity']>,
): void {
	if (SCHEDULED_VISIBILITY_DRIVER === null) {
		SCHEDULED_VISIBILITY_DRIVER = {
			find,
			holdsNativeRead: null,
			reveal: null,
			visible: null,
			release: null,
			unmountArm: null,
			hideArm: null,
			holdRef: null,
			rehide,
			retryActivity,
		};
	} else {
		SCHEDULED_VISIBILITY_DRIVER.rehide = rehide;
		SCHEDULED_VISIBILITY_DRIVER.retryActivity = retryActivity;
	}
}

/**
 * The refs in hidden or dropped content that aren't attached, by element. Nothing detaches
 * them, and showing the content attaches them.
 */
export let UNATTACHED_REFS: UncommittedRefAttaches | null = null;
/** Mark the `ref` of an element, or none. If the render is dropped, the old mark is back. */
export function setUnattachedRef(el: Element | FragmentInstance, ref?: any): void {
	const refs = (UNATTACHED_REFS ??= new WeakMap());
	const before = refs.get(el);
	if (before === ref) return;
	if (TRANSITION_JOURNAL) journalUndo(() => refs.set(el, before));
	refs.set(el, ref);
}

/**
 * Compiler-emitted on a host element's ref MOUNT. Defers the attach until commit
 * (drainRefAttaches) so the node is connected when a callback ref fires and
 * ref.current is set before layout effects run. Each entry records its owning
 * `block`; drainRefAttaches preserves enqueue order for disjoint subtrees and
 * only reorders ancestor/descendant pairs for child-before-parent ordering.
 * Ref identity UPDATES queue here too (paired with a queueRefDetach of the old
 * ref), so within one commit every detach drains before every attach — a ref
 * hopping between elements never ends null, whichever binding updates first.
 */
export function queueRefAttach(scope: Scope, ref: any, el: Element | FragmentInstance): void {
	if (UNATTACHED_REFS !== null && UNATTACHED_REFS.has(el)) setUnattachedRef(el);
	if (!REF_ATTACH_DRIVER) {
		REF_ATTACH_DRIVER = queueRefAttach;
		drainRefAttaches = drainQueuedRefAttaches;
		installCommitWork();
	}

	// A lite stand-in has no `block`; the real one around it owns the ref.
	const block = scope.block ?? (scope as unknown as LiteBlockImpl).ownerBlock;
	activityRefCreated?.(block, el);
	const transaction = ROOT_RENDER_TRANSACTION;
	const entry: RefAttach = {
		ref,
		el,
		block,
		op: transaction !== null ? transaction.ops.length : COMMIT_OP,
	};
	(WIP_CAPTURE !== null ? WIP_CAPTURE.refs : refAttachQueue).push(entry);
	if (WIP_CAPTURE === null && NATIVE_READ_PUBLICATIONS) {
		const owner = block.idState.renderOwner;
		if (owner !== undefined) NATIVE_READ_PUBLICATIONS.stampQueuedPublication(owner, entry);
	}
}
// Only manual-slot provider invocations install this capability. Ordinary custom
// hooks keep their authored arguments; an actual provider adapter consumes the
// pending call-site slot even when reached through a bound or forwarding alias.
export let MANUAL_HOOK_DRIVER: { pending: HookSlot | undefined; active: boolean } | null = null;

/** @internal Invoke a provider that owns the trailing hook-slot ABI. */
export function invokeManualHook<T>(
	fn: (...args: any[]) => T,
	receiver: unknown,
	args: IArguments,
): T {
	// Hoisted provider declarations need no module initialization. Establish
	// their capability on first invocation, including inside an existing call.
	const driver = (MANUAL_HOOK_DRIVER ??= {
		pending: slotStack[slotStack.length - 1],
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

export function withSlot<T>(sym: HookSlot, fn: (...a: any[]) => T, ...args: any[]): T;
export function withSlot<T>(sym: HookSlot, fn: (...a: any[]) => T, ...args: any[]): T {
	// A custom hook inside a cached call must not replace its throwing resolver.
	if (rejectCachedHook) rejectCachedHook();
	resolveSlot = resolveCustomSlot;
	const driver = MANUAL_HOOK_DRIVER;
	const pending = driver?.pending;
	const active = driver?.active ?? false;
	if (driver !== null) {
		driver.pending = sym;
		driver.active = false;
	}
	slotStack.push(sym);
	if (process.env.NODE_ENV !== 'production') slotlessFrames[slotStack.length - 1] = 0;
	try {
		return fn(...args);
	} finally {
		slotStack.pop();
		if (MANUAL_HOOK_DRIVER !== null) {
			// A provider can first be invoked inside this call. In that case the
			// previous path predates the capability and has no manual body active.
			MANUAL_HOOK_DRIVER.pending = driver === null ? slotStack[slotStack.length - 1] : pending;
			MANUAL_HOOK_DRIVER.active = active;
		}
	}
}

export let EFFECT_EVENT_INVOCATION_DEPTH = 0;

/**
 * React 19 `useEffectEvent` — returns a fresh wrapper each render whose shared
 * cell invokes the latest COMMITTED `fn`. Effect Events are non-reactive (the
 * compiler omits them from inferred dependencies), but their wrapper identity
 * is intentionally not stable. Publishing the cell in commit prevents a
 * suspended or failed render from leaking an uncommitted closure.
 */
export function useEffectEvent<F extends (...args: any[]) => any>(fn: F, slot?: HookSlot): F;
export function useEffectEvent<F extends (...args: any[]) => any>(fn: F, slot?: HookSlot): F {
	slot = resolveSlot(slot);
	if (slot === undefined) missingSlot('useEffectEvent');
	const scope = CURRENT_SCOPE!;
	// The rendering Block versions the attempt. A lite Scope's stand-in never
	// renders on its own, so its version would never commit.
	const block = CURRENT_BLOCK!;
	const rare = blockRare(block);
	if (rare.eventRender === 0) rare.eventRender = 1;
	let s = scope.hooks?.get(slot) as EffectEventCell | undefined;
	if (s === undefined) {
		markEffectEventUpdatesUsed();
		installCommitWork();
		drainEffectEventUpdates = drainQueuedEffectEventUpdates;
		s = { impl: fn, active: true };
		ensureHooks(scope).set(slot, s);
		const cell = s;
		registerHookCleanup(scope, () => {
			cell.active = false;
		});
	} else {
		enqueueEffectEventUpdate({
			cell: s,
			nextImpl: fn,
			block,
			renderVersion: rare.eventRender,
		});
	}
	const cell = s;
	return ((...args: any[]) => {
		if (CURRENT_SCOPE !== null && EFFECT_EVENT_LIFECYCLE_DEPTH === 0) {
			throw new Error(formatClientError(11));
		}
		EFFECT_EVENT_INVOCATION_DEPTH++;
		try {
			return cell.impl.apply(undefined, args);
		} finally {
			EFFECT_EVENT_INVOCATION_DEPTH--;
		}
	}) as F;
}

/**
 * Hydration entry points only: this runtime is about to hydrate, so install
 * the driver for hydration state that outlives a pass (HydrationDriver) and
 * set the sticky flag that guards it. Only a pass installs a native adoption
 * resolver, under which a signal read the server did not serialize throws
 * NativeAdoptionMiss, so the class is supplied here too.
 */
export function installHydrationDriver(): void {
	startHydration();
	// A hydration attempt that misses or suspends (including raw thrown wakeables)
	// is dropped and retried. Commit-work, presentation, signal, and boundary paths
	// install capture on demand.
	installRootSuspense();
	supplyNativeAdoptionMiss();
	HYDRATION_DRIVER ??= {
		releaseNativeAdoptions,
	};
	HYDRATION_USE_SEEDS_FACTORY ??= () =>
		HYDRATION_USE_SEEDS_USED ? createHydrationUseSeeds() : null!;
	HYDRATION_CHILD_SLOTS_FACTORY ??= () =>
		HYDRATION_CHILD_SLOTS_USED ? createHydrationChildSlots() : null!;
	HYDRATION_OPTIONAL_DOM_FACTORY ??= () =>
		HYDRATION_OPTIONAL_DOM_USED ? createHydrationOptionalDom() : null!;
	HYDRATION_SUSPENSE_FACTORY ??= () =>
		HYDRATION_SUSPENSE_USED ? createHydrationSuspense() : null!;
	HYDRATION_SLOTS_FACTORY ??= () => (HYDRATION_SLOTS_USED ? createHydrationSlots() : null!);
}

let activityRefCreated: ((block: Block, target: Element | FragmentInstance) => void) | null = null;
export let activityInsertionEffectCreated: ((block: Block, effect: EffectSlot) => void) | null =
	null;
export let activityRefOwners: WeakMap<Block, boolean> | null = null;
let liveActivityCount = 0;

export function noop(): void {}

export function queueControlledCommit<T>(queue: T[], item: T): void {
	if (drainControlledSyncs === noop) {
		markCommitWork();
		markControlledSyncsUsed();
		drainControlledSyncs = drainQueuedControlledSyncs;
	}
	queue.push(item);
	if (ROOT_RENDER_TRANSACTION !== null)
		journalUndo(() => {
			const index = queue.lastIndexOf(item);
			if (index !== -1) queue.splice(index, 1);
		});
}

let devFormLifetimes: WeakMap<Scope, { active: boolean }> | undefined;

function devFormLifetime(owner: Scope): { active: boolean } {
	const lifetimes = (devFormLifetimes ??= new WeakMap());
	let lifetime = lifetimes.get(owner);
	if (lifetime === undefined || !lifetime.active) {
		lifetime = { active: !owner.block.disposed };
		lifetimes.set(owner, lifetime);
		if (lifetime.active) {
			const current = lifetime;
			if (ROOT_RENDER_TRANSACTION !== null && owner.cleanups === null)
				journalRootProperty(owner, 'cleanups', null);
			const cleanups = (owner.cleanups ??= []);
			const retire = () => {
				current.active = false;
			};
			cleanups.push(retire);
			// A rollback can restore the cleanup list without running this callback.
			if (ROOT_RENDER_TRANSACTION !== null)
				journalUndo(() => {
					retire();
					const index = cleanups.lastIndexOf(retire);
					if (index !== -1) cleanups.splice(index, 1);
				});
		}
	}
	return lifetime;
}

export function queueDevFormCheck(queue: DevFormCheck[], el: Element, owner: Scope | null): void {
	if (drainControlledSyncs === noop) {
		markCommitWork();
		markControlledSyncsUsed();
		drainControlledSyncs = drainQueuedControlledSyncs;
	}
	const check = { element: el, lifetime: owner === null ? null : devFormLifetime(owner) };
	queue.push(check);
	if (ROOT_RENDER_TRANSACTION !== null) {
		const host = el as any;
		const generation = DEV_FORM_CHECK_GENERATION;
		journalUndo(() => {
			const index = queue.lastIndexOf(check);
			if (index !== -1) queue.splice(index, 1);
			// The element can be retried in this same diagnostic generation. Roll back
			// the stamp alongside the queue entry so that retry is not deduplicated.
			if (host[DEV_FORM_CHECK_MARK] === generation) delete host[DEV_FORM_CHECK_MARK];
		});
	}
}

export function armControlledBase(el: Element): ControlledState {
	let ctrl = renderControlledState(el);
	if (ctrl === undefined) {
		CONTROLLED_RESTORE_DRIVER ??= {
			begin: beginControlledDelivery,
			delivery: controlledDelivery,
			enqueue: maybeEnqueueRestore,
			finish: maybeFlushDiscrete,
			restore: restoreControlledStates,
		};
		ctrl = {
			v: UNCONTROLLED,
			c: -1,
			sv: null,
			sawV: false,
			sawC: false,
			sawDC: false,
			dvv: UNCONTROLLED,
			composing: false,
			compositionEndTask: undefined,
			queued: false,
			formSeen: false,
			formMultiple: false,
			formChildren: false,
		};
		(el as any).$$ctrl = ctrl;
		// The restore pass rides the delegated dispatchers — an armed control
		// must hear its native edit events even when NO component listens
		// (React attaches root listeners eagerly; octane delegates lazily).
		__delegateEvents(RESTORE_EVENT_LIST, RESTORE_EVENT_FLAGS);
	}
	return ctrl;
}

// Only applications using Activity retain portal visibility bookkeeping.
export let activityPortalCreated: ((block: Block) => void) | null = null;
let activityTrackingGeneration = 0;

export function ensureActivityRefState(): WeakMap<Element | FragmentInstance, ActivityRefState> {
	return (activityRefState ??= new WeakMap());
}

export function ensureActivityRefOwners(): WeakMap<Block, boolean> {
	return (activityRefOwners ??= new WeakMap());
}

export function retainActivityTracking(): void {
	markActivitySlotsUsed();
	if (liveActivityCount++ === 0) {
		// A hidden Activity withholds its subtree's insertion effects from the
		// queue it read before rendering that subtree. A capture installed later,
		// by the subtree's first effect hook, would take those effects instead.
		installCapture();
		activityTrackingGeneration++;
		activityPortalCreated = registerActivityPortal;
		activityRefCreated = registerActivityRef;
		activityInsertionEffectCreated = registerActivityInsertionEffect;
	}
}

export function releaseActivityTracking(): void {
	if (--liveActivityCount !== 0) return;
	activityRefCreated = null;
	activityInsertionEffectCreated = null;
	activityPortalCreated = null;
	const generation = activityTrackingGeneration;
	// The block's cleanup runs before descendant ref teardowns. Keep their
	// committed records until this synchronous deletion/commit finishes, then
	// remove the optional hooks entirely. A new Activity cancels this release.
	queueMicrotask(() => {
		if (liveActivityCount === 0 && activityTrackingGeneration === generation) {
			activityRefState = null;
			activityRefOwners = null;
		}
	});
}

function registerEnabledRootErrorHandlers(root: Block, options: RootOptions | undefined): void {
	if (options === undefined) return;
	const { onCaughtError, onUncaughtError, onRecoverableError } = options;
	if (
		onCaughtError === undefined &&
		onUncaughtError === undefined &&
		onRecoverableError === undefined
	) {
		return;
	}
	if (ROOT_ERROR_HANDLERS === null) {
		reportCaughtError = registeredReportCaughtError;
		reportUncaughtError = registeredReportUncaughtError;
		publishInlineCaughtErrorReports = registeredPublishInlineCaughtErrorReports;
	}
	(ROOT_ERROR_HANDLERS ??= new WeakMap()).set(root, {
		onCaughtError,
		onUncaughtError,
		onRecoverableError,
	});
}

export let BAGS_STAGED = false;

/**
 * Record one binding the compiled template found changed, or any binding of a
 * resumed bag (the bag itself when it equals the committed value, so a later
 * render can revert a cell).
 *
 * A compiled handler bundle compares itself in the template and, when it changed
 * or its bag resumed, passes its callback against the bag as its committed
 * value, then itself and its captures (or, for arity N, its argument array): it
 * records the whole pending bundle, so the commit function tests its first cell
 * alone. A resumed bundle that did not change commits its own values back. A
 * handler's signal authority refreshes in the template, through
 * setEventHandler, which this recorder never names: a template without
 * handlers does not retain it.
 *
 * Lives below `TRANSITION_JOURNAL` alongside `BAGS_STAGED` so oxc folds the
 * journal check when absent and assigning `BAGS_STAGED` needs no helper call
 * on the first staged update.
 */
// Keyed list reconciliation driver. Only @for, mapSlot, keyed descriptors, and
// portals install it; unkeyed de-opt arrays use the compact positional
// reconciler in lists.ts so non-keyed childSlot bundles drop reconcileKeyed.
export let KEYED_RECONCILER: typeof reconcileKeyed | null = null;

export function installKeyedReconciler(): void {
	enableKeyedLists();
	KEYED_RECONCILER = reconcileKeyed;
}

export function bagRecord(
	s: Scope,
	next: any[] | null,
	cell: number,
	value: unknown,
	committed: unknown,
	bundle?: HandlerBundle,
	a0?: unknown,
	a1?: unknown,
): any[] | null {
	const bag = s.slots[0] as any;
	const changed = value !== committed;
	if (next === null) {
		// The render's first record stages the bag, inline: a changed row costs
		// its recorders and `C` alone.
		let state = bag.$;
		if (!changed && state <= BAG_SIZE) return null;
		const size = state & BAG_SIZE;
		if (state > BAG_SIZE) next = bagResume(bag);
		else {
			next = bag.next;
			if (typeof next === 'function') {
				// Kept packed: the commit function reads every cell. A longer pooled
				// array's extra cells go unread.
				const commit = next;
				next = bag.next = BAG_POOL.pop() ?? [];
				while (next.length < size + 3) next.push(bag);
				next[size + 2] = commit;
			}
			// A loop, not fill(): a builtin call costs more than a few cells.
			for (let i = size - 1; i >= 0; i--) next![i] = bag;
			bag.$ = state |= BAG_STAGED;
		}
		// A render that may be dropped queues `C` now, a resumed bag included;
		// one that cannot commits it from the template's trailing bagDone.
		const transaction = ROOT_RENDER_TRANSACTION;
		if (
			(state & BAG_QUEUED) === 0 &&
			transaction !== null &&
			!hydrating &&
			((TRANSITION_JOURNAL && TRANSITION_JOURNAL_DEPTH !== 1) ||
				s.block.createdStamp !== ROOT_DISCARD_STAMP)
		) {
			next![size] = s;
			next![size + 1] = transaction.ops.length;
			bag.$ = state | BAG_QUEUED;
			BAGS_STAGED = true;
			transaction.ops.push(commitQueuedBag, bag);
		}
	}
	next![cell] = changed ? value : bag;
	if (bundle !== undefined) {
		const args = bundle.args;
		if (args !== EMPTY_ARGS) next![cell + 1] = changed ? a0 : bag;
		if (args === 2 || args === -2) next![cell + 2] = changed ? a1 : bag;
	}
	return next;
}
