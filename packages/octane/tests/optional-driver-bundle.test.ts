import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { build, parseAst, type Rolldown } from 'vite';
import { octane } from 'octane/compiler/vite';
import {
	type DeclarationRange,
	resolveDeclarationRanges,
	retainedDeclarations,
	topLevelDeclarations,
} from '../../../benchmarks/bundle-size/hydration-free-gates.mjs';
import { evaluateCompiledFixtureCode } from './_server-fixture.js';

// Optional capabilities install a module-level driver or stage when an
// application first uses them. Vite's default production build drops what those
// variables guard from an application that never uses the capability, but only
// while the runtime reads each one in a form its minifier can fold (see the
// driver declarations in runtime.ts). The oracle is the bundle's source map: a
// declaration is retained exactly when some generated code maps into it.
const SOURCE = resolve(import.meta.dirname, '../src');
const PACKAGE_ROOT = resolve(import.meta.dirname, '..');
const OPTIONAL_DECLARATIONS = [
	// ViewTransition and the layout phase its native update defers.
	'VIEW_TRANSITION_DRIVER',
	'DEFERRED_LAYOUT_DRIVER',
	// Suspense and Activity visibility, and effect reconnection on reveal.
	'SCHEDULED_VISIBILITY_DRIVER',
	'activityRefState',
	'EFFECT_RECONNECT_CONTEXT',
	// Signals read natively by compiled components, and a renderer path behind it.
	'NATIVE_READ_DRIVER',
	'beginActiveNativeReadScope',
];
const ROOT_ERROR_DECLARATIONS = [
	'ROOT_ERROR_HANDLERS',
	'registerEnabledRootErrorHandlers',
	'registeredReportCaughtError',
	'registeredReportUncaughtError',
	'registeredEnqueueInlineCaughtError',
	'registeredPublishInlineCaughtErrorReports',
];
// What a @catch needs only inside a hidden @pending or <Activity>.
const HIDDEN_CATCH_DECLARATIONS = [
	'SCHEDULED_VISIBILITY_DRIVER',
	'findScheduledVisibilityOwner',
	'hideCatchArm',
	'rehideTryBlock',
	'unmountHiddenArm',
	'withRegisteredRefDetachSuppression',
	'collectVisibleSubtreeRefs',
];
const CAPTURE_DECLARATIONS = ['CAPTURE_DISPATCH', 'runCaptureDispatch'];
const TRANSITION_HOOK_DECLARATIONS = [
	'foldTransitionUpdate',
	'queueTransitionUpdate',
	'transitionMemoCells',
	'dropTransitionRender',
	'keepTransitionWork',
];
const TRANSITION_SUSPENSE_DECLARATIONS = ['retryTransitionHolder'];
const COMMIT_DECLARATIONS = ['drainQueuedEffectEventUpdates', 'drainQueuedStoreSyncs'];
const FORM_COMMIT_DECLARATIONS = [
	'drainQueuedControlledSyncs',
	'snapshotSubmitDispatch',
	'publishRegisteredManualFormPending',
	'flushFormResets',
];
const REF_DECLARATIONS = [
	'drainQueuedRefAttaches',
	'drainQueuedRefDetaches',
	'detachRegisteredSubtreeRefs',
	'detachDeoptTreeRefs',
	'withRegisteredRefDetachSuppression',
];
const OFFSCREEN_CAPTURE_DECLARATIONS = [
	'createRootOffscreenCapture',
	'createOffscreenCapture',
	'spliceOffscreenCapture',
	'discardOffscreenCapture',
	'recordCapturedRender',
];
const HOST_SPREAD_SIGNAL_DECLARATIONS = [
	'enableSignalBindings',
	'bindCompiledSignalHostPropSources',
	'deferScopeSignalOwner',
];
const OPTIONAL_SIGNAL_GRAPH_DECLARATIONS = [
	{ name: 'AdoptionFrameImpl', source: 'signals/engine.ts' },
	{ name: 'decodeSeed', source: 'signals/engine.ts' },
	{ name: 'encodeSignalValue', source: 'data-encoding.ts' },
	{ name: 'snapshotSignalValue', source: 'data-encoding.ts' },
	{ name: 'decodeSignalValue', source: 'data-encoding.ts' },
	{ name: 'PlainCell', source: 'signals/graph.ts' },
	{ name: 'PlainComputed', source: 'signals/graph.ts' },
	{ name: 'EffectNode', source: 'signals/graph.ts' },
	{ name: 'updatePlain', source: 'signals/graph.ts' },
];
const OPTIONAL_SHELL_CAPABILITY_DECLARATIONS = [
	{ name: 'attachViewTransitionRef', source: 'runtime/view-transition.ts' },
	{ name: 'drainRegisteredMutationEffects', source: 'runtime/effects.ts' },
	{ name: 'applyRefValue', source: 'runtime/refs.ts' },
	{ name: 'attachLiveFragmentRef', source: 'runtime/engine.ts' },
	{ name: 'moveBlockBefore', source: 'runtime/lists.ts' },
	{ name: 'moveNativeNodeBefore', source: 'dom-focused-move.ts' },
	{ name: 'mountCatchArm', source: 'runtime/suspense.ts' },
];
const OPTIONAL_HYDRATION_DECLARATIONS = [
	{ name: 'PresentationAdoptionMiss', source: 'runtime.ts' },
	{ name: 'parseSeedJson', source: 'runtime.ts' },
	{ name: 'createHydrationUseSeeds', source: 'runtime.ts' },
	{ name: 'createHydrationChildSlots', source: 'runtime.ts' },
	{ name: 'createHydrationOptionalDom', source: 'runtime.ts' },
	{ name: 'createHydrationSuspense', source: 'runtime.ts' },
	{ name: 'renderInitialSuspenseHydration', source: 'runtime.ts' },
	{ name: 'restampCtxDeps', source: 'runtime.ts' },
	{ name: 'ctxDirectChanged', source: 'runtime.ts' },
	{ name: 'reconnectBailedEffects', source: 'runtime.ts' },
];
const PHASE1_OPTIONAL_DECLARATIONS = [
	{ name: 'captureInitialDocumentSignals', source: 'signals/native-read-seeds.ts' },
	{ name: 'parseNativeSignalManifest', source: 'signals/native-adoption.ts' },
	{ name: 'handOverSignalRetryScope', source: 'runtime/signal-owners.ts' },
	{ name: 'clearSignalRetryOwners', source: 'runtime/signal-owners.ts' },
	{ name: 'supersedeSignalRetryOwners', source: 'runtime/signal-owners.ts' },
	{ name: 'recordRealWarmMemo', source: 'runtime/engine.ts' },
	{ name: 'adoptMemoEntry', source: 'runtime/hooks.ts' },
	{ name: 'removePassthroughItemRange', source: 'runtime/lists.ts' },
];
const PHASE2A_OPTIONAL_DECLARATIONS = [
	{ name: 'vtPrepareScopeBoundary', source: 'runtime/view-transition.ts' },
	{ name: 'vtFireCallback', source: 'runtime/view-transition.ts' },
	{ name: 'ViewTransitionPseudoElement', source: 'runtime/view-transition.ts' },
	{ name: 'vtRelayOutermost', source: 'runtime/view-transition.ts' },
	{ name: 'addTransitionHookToBatch', source: 'runtime/transitions.ts' },
	{ name: 'splitsTransitionCue', source: 'runtime/transitions.ts' },
	{ name: 'renderTransitionFall', source: 'runtime/render.ts' },
	{ name: 'createHydrateSlot', source: 'runtime/hydrate-boundary.ts' },
	{ name: 'installHydrateBoundary', source: 'runtime/hydrate-boundary.ts' },
	{ name: 'notifyHydrateBoundary', source: 'runtime/hydrate-boundary.ts' },
];
const PHASE2B_OPTIONAL_DECLARATIONS = [
	{ name: 'evaluate', source: 'signals/graph.ts' },
	{ name: 'checkDirty', source: 'signals/graph.ts' },
	{ name: 'shallowPropagate', source: 'signals/graph.ts' },
	{ name: 'releaseRetainedOwners', source: 'signals/graph.ts' },
	{ name: 'retainOwners', source: 'signals/graph.ts' },
	{ name: 'revokeRetainedValues', source: 'signals/graph.ts' },
	{ name: 'notifyScoped', source: 'signals/graph.ts' },
	{ name: 'forkDerived', source: 'signals/pending.ts' },
	{ name: 'enlistDerived', source: 'signals/pending.ts' },
	{ name: 'reprepareSlots', source: 'signals/pending.ts' },
	{ name: 'filterDerivedInstalls', source: 'signals/pending.ts' },
	{ name: 'presentedShadows', source: 'signals/pending.ts' },
];
const PHASE3A_OPTIONAL_DECLARATIONS = [
	{ name: 'attachArrayRefLeaf', source: 'runtime/refs.ts' },
	{ name: 'attachHostedArrayRefLeaf', source: 'runtime/refs.ts' },
	{ name: 'placeMarker', source: 'runtime/commit.ts' },
	{ name: 'retainDiscardedWarmMemos', source: 'runtime/use.ts' },
	{ name: 'displacedWithin', source: 'runtime/hydration-presentation.ts' },
	{ name: 'noteRecoverableHydrationError', source: 'runtime/roots.ts' },
	{ name: 'deactivateScope', source: 'runtime/activity.ts' },
	{ name: 'snapshotSubtreeEffectDeps', source: 'runtime/suspense.ts' },
	{ name: 'restoreSubtreeEffectDeps', source: 'runtime/suspense.ts' },
	{ name: 'discardSubtreeRefAttachesFrom', source: 'runtime/refs.ts' },
	{ name: 'placeCommitRefs', source: 'runtime/refs.ts' },
	{ name: 'createNativeReadRefTracker', source: 'signals/native-read-client.ts' },
	{ name: 'replayNativeUnpublishedRefs', source: 'runtime/signal-owners.ts' },
	{ name: 'retryWokenTransitions', source: 'runtime/engine.ts' },
	{ name: 'sameOwners', source: 'signals/graph.ts' },
	{ name: 'addOwner', source: 'signals/graph.ts' },
];
const PHASE3B_OPTIONAL_DECLARATIONS = [
	{ name: 'createPendingSignals', source: 'signals/pending.ts' },
	{ name: 'promoteSlots', source: 'signals/pending.ts' },
	{ name: 'PendingSlot', source: 'signals/pending.ts' },
	{ name: 'readEarlySignalValue', source: 'signals/early-values.ts' },
	{ name: 'associateSignalOwnerDocument', source: 'signals/early-values.ts' },
	{ name: 'initialScopeSeed', source: 'signals/engine.ts' },
	{ name: 'retainedScopeSeed', source: 'signals/engine.ts' },
	{ name: 'consumeScopeSeed', source: 'signals/engine.ts' },
	{ name: 'suspendRootRender', source: 'runtime/render.ts' },
	{ name: 'discardSignalRetryItem', source: 'runtime/render.ts' },
	{ name: 'retainSignalRetryScope', source: 'runtime/signal-owners.ts' },
	{ name: 'pruneSignalRetryVisit', source: 'runtime/signal-owners.ts' },
	{ name: 'takeSignalRetryVisit', source: 'runtime/signal-owners.ts' },
	{ name: 'retainNativeRetryReads', source: 'runtime/signal-owners.ts' },
	{ name: 'clearSignalRetryOwners', source: 'runtime/signal-owners.ts' },
	{ name: 'signalRetryBoundary', source: 'runtime/signal-owners.ts' },
	{ name: 'forEachSubtreeChild', source: 'runtime/activity.ts' },
	{ name: 'SuspenseException', source: 'runtime/use.ts' },
	{ name: 'useThenable', source: 'runtime/use.ts' },
	{ name: 'openRows', source: 'runtime/lists.ts' },
	{ name: 'closeRows', source: 'runtime/lists.ts' },
	{ name: 'collectRows', source: 'runtime/lists.ts' },
];
const PHASE4A_OPTIONAL_DECLARATIONS = [
	{ name: 'dispatchDelegated', source: 'runtime/events.ts' },
	{ name: 'dispatchDelegatedCapture', source: 'runtime/events.ts' },
	{ name: 'buildDelegatedPath', source: 'runtime/events.ts' },
	{ name: 'prepareDelegatedEvent', source: 'runtime/events.ts' },
	{ name: 'invokeEventSlot', source: 'runtime/events.ts' },
	{ name: 'DISCRETE_EVENTS', source: 'event-names.js' },
	{ name: 'captureFocusSelection', source: 'runtime/commit.ts' },
	{ name: 'restoreFocusSelection', source: 'runtime/commit.ts' },
	{ name: 'captureContentEditableSelection', source: 'runtime/commit.ts' },
	{ name: 'contentEditablePosition', source: 'runtime/commit.ts' },
	{ name: 'activeElementForDocument', source: 'runtime/commit.ts' },
	{ name: 'restoreFocusedMovements', source: 'runtime/commit.ts' },
	{ name: 'captureQueuedFocusSelection', source: 'runtime/commit.ts' },
	{ name: 'restoreQueuedFocusSelection', source: 'runtime/commit.ts' },
	{ name: 'placeRoots', source: 'runtime/commit.ts' },
	{ name: 'placeRun', source: 'runtime/engine.ts' },
	{ name: 'unmountSlot', source: 'runtime/block.ts' },
	{ name: 'releaseLiteArm', source: 'runtime/block.ts' },
];
const PHASE4B_OPTIONAL_DECLARATIONS = [
	{ name: 'stopDelegatedPropagation', source: 'runtime/events.ts' },
	{ name: 'stopImmediateNativePropagation', source: 'runtime/events.ts' },
	{ name: 'delegatedFrameFor', source: 'runtime/events.ts' },
	{ name: 'LiteBlockImpl', source: 'runtime/block.ts' },
	{ name: 'findTryHandler', source: 'runtime/suspense.ts' },
	{ name: 'resolveTeardownHandler', source: 'runtime/block.ts' },
	{ name: 'discardHookFolds', source: 'runtime/block.ts' },
	{ name: 'restoreRenderPhaseUpdate', source: 'runtime/block.ts' },
	{ name: 'commitHookCells', source: 'runtime/hooks.ts' },
	{ name: 'publishHookCell', source: 'runtime/hooks.ts' },
	{ name: 'rehomeSlot', source: 'runtime/commit.ts' },
	{ name: 'replaceSharedBlockBoundary', source: 'runtime/branches.ts' },
	{ name: 'commitQueuedBag', source: 'runtime/commit.ts' },
	{ name: 'reportEffectError', source: 'runtime/engine.ts' },
	{ name: 'drainEffectEventCommitActions', source: 'runtime/effects.ts' },
	{ name: 'drainCommitRefs', source: 'runtime/engine.ts' },
	{ name: 'finishEffectCommit', source: 'runtime/engine.ts' },
];
const PHASE5A_OPTIONAL_DECLARATIONS = [
	{ name: 'drainRegisteredPassivePhase', source: 'runtime/engine.ts' },
	{ name: 'drainRegisteredPassiveUnmounts', source: 'runtime/effects.ts' },
	{ name: 'scheduleRegisteredPassiveFlush', source: 'runtime/effects.ts' },
	{ name: 'flushPassivePostPaint', source: 'runtime/effects.ts' },
	{ name: 'schedulePostPaint', source: 'runtime/effects.ts' },
	{ name: 'drainPostPaint', source: 'runtime/effects.ts' },
	{ name: 'cancelPostPaint', source: 'runtime/effects.ts' },
	{ name: 'initPostAfterPaint', source: 'runtime/effects.ts' },
	{ name: 'runRegisteredLayoutEffects', source: 'runtime/effects.ts' },
	{ name: 'isHandlerBundle', source: 'runtime/events.ts' },
	{ name: 'prepareRegisteredPortalEventOwners', source: 'runtime/events.ts' },
	{ name: 'PORTAL_EVENT_PATH_LENGTH', source: 'runtime/events.ts' },
	{ name: '_delegatedCapture', source: 'runtime/events.ts' },
	{ name: 'finishCaptureDispatch', source: 'runtime/events.ts' },
];
const PHASE5B_OPTIONAL_DECLARATIONS = [
	{ name: 'delegatedEventFlags', source: 'event-names.js' },
	{ name: 'delegateEvents', source: 'runtime/events.ts' },
	{ name: 'clearFlushedTransitions', source: 'runtime/transitions.ts' },
	{ name: 'canInheritAsyncAction', source: 'runtime/transitions.ts' },
	{ name: 'reapplyFragmentBindings', source: 'runtime/engine.ts' },
	{ name: 'settleNestedUpdateChain', source: 'runtime/engine.ts' },
	{ name: 'countPassiveUpdate', source: 'runtime/engine.ts' },
	{ name: 'rethrowAfterControlledRestore', source: 'runtime/engine.ts' },
	{ name: 'projectSelectValue', source: 'runtime/forms.ts' },
];
const PHASE5C_OPTIONAL_DECLARATIONS = [
	{ name: 'scopeSignalOwner', source: 'runtime/signal-owners.ts' },
	{ name: 'resolveSignalInstanceKey', source: 'runtime/signal-owners.ts' },
	{ name: 'stampSignalInstanceKey', source: 'runtime/signal-owners.ts' },
	{ name: 'retainSignalRetryScope', source: 'runtime/signal-owners.ts' },
	{ name: 'pruneSignalRetryVisit', source: 'runtime/signal-owners.ts' },
	{ name: 'trackSignalRetryListKeys', source: 'runtime/signal-owners.ts' },
	{ name: 'createHydrationSlots', source: 'runtime/hydration.ts' },
	{ name: 'cursorIn', source: 'runtime/hydration.ts' },
	{ name: 'ssrForMarkerState', source: 'runtime/templates.ts' },
	{ name: 'installPresentationHydrationDriver', source: 'runtime/drivers.ts' },
];
const PHASE5D_OPTIONAL_DECLARATIONS = [
	{ name: 'isElementDescriptor', source: 'runtime/elements.ts' },
	{ name: 'ROOT_RENDERABLE_BODY', source: 'runtime/roots.ts' },
	{ name: 'EMPTY_ROOT_BODY', source: 'runtime/roots.ts' },
	{ name: 'ACTIVE_WARM_PLANS', source: 'runtime/engine.ts' },
	{ name: 'isSuspenseException', source: 'runtime/use.ts' },
];
const PHASE5E_OPTIONAL_DECLARATIONS = [
	{ name: 'frontierRootMount', source: 'runtime/roots.ts' },
	{ name: 'finishCaptureDispatch', source: 'runtime/events.ts' },
	{ name: 'createNativeReadPublications', source: 'signals/native-read-client.ts' },
	{ name: 'nativeReadInvocation', source: 'signals/native-read-client.ts' },
	{ name: 'nativeReadEnclosingInvocation', source: 'signals/native-read-client.ts' },
	{ name: 'attachClientNativeReadWitnesses', source: 'signals/native-read-client.ts' },
	{ name: 'attachNativeReadWitnesses', source: 'signals/native-read-collector.ts' },
	{ name: 'installDescriptorSameCapture', source: 'signals/facade.ts' },
	{ name: 'setNodeQueuedAt', source: 'signals/graph.ts' },
	{ name: 'getNodeWakeup', source: 'signals/graph.ts' },
	{ name: 'setNodeWakeup', source: 'signals/graph.ts' },
	{ name: 'setNodeInvalidateAttempt', source: 'signals/graph.ts' },
	{ name: 'setNodeRetryRequest', source: 'signals/graph.ts' },
];
const PHASE5F_OPTIONAL_DECLARATIONS = [
	{ name: 'setFormAction', source: 'runtime/actions.ts' },
	{ name: 'handleFormSubmit', source: 'runtime/actions.ts' },
	{ name: 'startTransition', source: 'runtime/transitions.ts' },
	{ name: 'ensureTransitionDrivers', source: 'runtime/drivers.ts' },
	{ name: 'beginTransitionSlice', source: 'runtime/transitions.ts' },
	{ name: 'setFormControlAttr', source: 'runtime/host-props.ts' },
	{ name: 'setAutoFocus', source: 'runtime/forms.ts' },
	{ name: 'queueSignalHostControlAdoption', source: 'runtime/signal-bindings.ts' },
	{ name: 'snapshotHydrationControl', source: 'hydration/control-capture.ts' },
	{ name: 'consumeHydrationControl', source: 'hydration/control-capture.ts' },
	{ name: 'installEarlyControlBridge', source: 'signals/early-values.ts' },
];
const PHASE5G_OPTIONAL_DECLARATIONS = [
	{ name: 'setInputProps', source: 'runtime/host-props.ts' },
	{ name: 'FragmentInstance', source: 'runtime/refs.ts' },
	{ name: 'mountFragmentRef', source: 'runtime/refs.ts' },
	{ name: 'enableDescriptorCapabilities', source: 'runtime/elements.ts' },
];
const PHASE5H_OPTIONAL_DECLARATIONS = [
	{ name: 'tryBlockCore', source: 'runtime/suspense.ts' },
	{ name: 'mountTry', source: 'runtime/suspense.ts' },
	{ name: 'handleSuspense', source: 'runtime/suspense.ts' },
	{ name: 'switchToCatch', source: 'runtime/suspense.ts' },
	{ name: 'suspenseRetryBatchForSubtree', source: 'runtime/suspense.ts' },
	{ name: 'findScheduledVisibilityOwner', source: 'runtime/suspense.ts' },
	{ name: 'renderVisibleTry', source: 'runtime/render.ts' },
	{ name: 'attemptHiddenReveal', source: 'runtime/render.ts' },
	{ name: 'createHydrateBoundaryBody', source: 'runtime/hydrate-boundary.ts' },
	{ name: 'hydrateBoundaryRange', source: 'runtime/hydrate-boundary.ts' },
];
const PHASE5I_OPTIONAL_DECLARATIONS = [
	{ name: 'childSlot', source: 'runtime/child-slots.ts' },
	{ name: 'componentSlotFunction', source: 'runtime/component-slots.ts' },
	{ name: 'componentSlotVoid', source: 'runtime/component-slots.ts' },
	{ name: 'tryMemoBail', source: 'runtime/component-slots.ts' },
	{ name: 'reconcileKeyed', source: 'runtime/lists.ts' },
	{ name: 'markWarm', source: 'runtime/use.ts' },
	{ name: 'registerWarmPlan', source: 'runtime/use.ts' },
	{ name: 'warmChild', source: 'runtime/use.ts' },
];
const PHASE5J_OPTIONAL_DECLARATIONS = [
	{ name: 'installHydrateInteraction', source: 'hydration/hydrate-interaction-driver.ts' },
	{ name: 'replayHydrateIntents', source: 'hydration/hydrate-interaction-driver.ts' },
	{ name: 'handleEarlyHydrationIntent', source: 'hydration/event-capture.ts' },
	{ name: 'constructHydrationReplayEvent', source: 'hydration/replay-event.ts' },
	{ name: 'collectHydrateContexts', source: 'runtime/hydrate-boundary.ts' },
	{ name: 'serverHydrateContexts', source: 'runtime/hydrate-boundary.ts' },
	{ name: 'forgetShadowedContexts', source: 'runtime/hydrate-boundary.ts' },
	{ name: 'beginHydrateStreamWait', source: 'runtime/hydrate-boundary.ts' },
	{ name: 'hasPendingHydrateStreamReveal', source: 'runtime/hydrate-boundary.ts' },
	{ name: 'beginHydratePreload', source: 'runtime/hydrate-boundary.ts' },
	{ name: 'beginProceduralHydratePrefetch', source: 'runtime/hydrate-boundary.ts' },
	{ name: 'waitForHydratePrefetchStrategy', source: 'runtime/hydrate-boundary.ts' },
	{ name: 'failHydrateBoundary', source: 'runtime/hydrate-boundary.ts' },
	{ name: '__PermanentStaticHydrate', source: 'runtime/hydrate-boundary.ts' },
	{ name: 'preservePermanentStaticHydrationRange', source: 'runtime/hydrate-boundary.ts' },
];
const PHASE5K_OPTIONAL_DECLARATIONS = [
	{ name: 'FragmentInstance', source: 'runtime/refs.ts' },
	{ name: 'mountFragmentRef', source: 'runtime/refs.ts' },
	{ name: 'fragmentDirectNodes', source: 'runtime/refs.ts' },
	{ name: 'renderFragmentRefDescriptor', source: 'runtime/deopt.ts' },
	{ name: 'fragmentRefDescriptor', source: 'runtime/deopt.ts' },
	{ name: 'fragmentHostVisible', source: 'runtime/suspense.ts' },
	{ name: 'HIDDEN_ACTIVITY_NODES', source: 'runtime/suspense.ts' },
	{ name: 'findHiddenActivity', source: 'runtime/suspense.ts' },
	{ name: 'lis', source: 'runtime/lists.ts' },
	{ name: 'moveBlockBefore', source: 'runtime/lists.ts' },
	{ name: 'moveFocusedNodeBefore', source: 'runtime/lists.ts' },
	{ name: 'refreshMatchingRowBindings', source: 'runtime/lists.ts' },
	{ name: 'componentSlotImpl', source: 'runtime/component-slots.ts' },
	{ name: 'noteDeoptRef', source: 'runtime/deopt.ts' },
	{ name: 'markInputCheckedness', source: 'runtime/deopt.ts' },
	{ name: 'sweepAdoptedLeftovers', source: 'runtime/deopt.ts' },
	{ name: 'isHostBlock', source: 'runtime/deopt.ts' },
	{ name: 'requestReset', source: 'runtime/suspense.ts' },
];
const PHASE5L_OPTIONAL_DECLARATIONS = [
	{ name: 'ensureHydrationChildSlots', source: 'runtime/drivers.ts' },
	{ name: 'ensureHydrationSlots', source: 'runtime/drivers.ts' },
	{ name: 'forSlotLinks', source: 'runtime/commit.ts' },
	{ name: 'depsEqual', source: 'runtime/lists.ts' },
];
const PHASE5M_OPTIONAL_DECLARATIONS = [
	{ name: 'promoteMemoAncestry', source: 'runtime/context.ts' },
	{ name: 'markerlessBranchRoots', source: 'runtime/branches.ts' },
	{ name: 'dangerouslySetInnerHTMLOwnsChild', source: 'runtime/host-props.ts' },
	{ name: 'drainStoreSyncs', source: 'runtime/engine.ts' },
];
const PHASE5N_OPTIONAL_DECLARATIONS = [
	{ name: 'switchToCatchInner', source: 'runtime/suspense.ts' },
	{ name: 'commitResumeInner', source: 'runtime/render.ts' },
	{ name: 'attemptHiddenRevealInner', source: 'runtime/render.ts' },
	{ name: 'wrapVisibleTrySlice', source: 'runtime/render.ts' },
	{ name: 'hideTryContentAndMountPending', source: 'runtime/suspense.ts' },
	{ name: 'findSuspenseHiddenTry', source: 'runtime/suspense.ts' },
	{ name: 'dropCaptureWindow', source: 'runtime/component-slots.ts' },
	{ name: 'rollbackTransitionJournal', source: 'runtime/commit.ts' },
	{ name: 'hideActivityRefs', source: 'runtime/engine.ts' },
	{ name: 'suspendHiddenActivity', source: 'runtime/activity.ts' },
	{ name: 'withholdHiddenActivityInsertions', source: 'runtime/render.ts' },
];
const PHASE5P_OPTIONAL_DECLARATIONS = [
	{ name: 'buildGraphBridge', source: 'signals/graph.ts' },
	{ name: 'restorePending', source: 'signals/graph.ts' },
	{ name: 'publishNode', source: 'signals/graph.ts' },
	{ name: 'commitState', source: 'signals/graph.ts' },
	{ name: 'sameState', source: 'signals/graph.ts' },
	{ name: 'isPlainReady', source: 'signals/graph.ts' },
	{ name: 'releaseRetention', source: 'signals/graph.ts' },
	{ name: 'invalidateNode', source: 'signals/graph.ts' },
];
const PHASE5Q_OPTIONAL_DECLARATIONS = [
	{ name: 'registerActivityPortal', source: 'runtime/activity.ts' },
	{ name: 'registerActivityRef', source: 'runtime/activity.ts' },
	{ name: 'findActivityRefOwners', source: 'runtime/activity.ts' },
	{ name: 'registerActivityInsertionEffect', source: 'runtime/activity.ts' },
	{ name: 'nodeAfterPortalRange', source: 'runtime/deopt.ts' },
	{ name: 'drainQueueWithFocus', source: 'runtime/engine.ts' },
	{ name: 'isAggregatedFormControlProp', source: 'runtime/host-props.ts' },
	{ name: 'isInputControlProp', source: 'runtime/host-props.ts' },
];
const PHASE5R_OPTIONAL_DECLARATIONS = [
	{ name: 'reconcileUnkeyed', source: 'runtime/lists.ts' },
	{ name: 'renderLiteListItem', source: 'runtime/render.ts' },
];
const PHASE5S_OPTIONAL_DECLARATIONS = [
	{ name: 'getNodeState', source: 'signals/graph.ts' },
	{ name: 'setNodeState', source: 'signals/graph.ts' },
	{ name: 'getNodeLastState', source: 'signals/graph.ts' },
	{ name: 'setNodeLastState', source: 'signals/graph.ts' },
	{ name: 'buildNodeState', source: 'signals/graph.ts' },
	{ name: 'storeNodeStates', source: 'signals/graph.ts' },
	{ name: 'retireNodeCold', source: 'signals/graph.ts' },
	{ name: 'retryNode', source: 'signals/graph.ts' },
	{ name: 'isValidLink', source: 'signals/graph.ts' },
	{ name: 'readNode', source: 'signals/graph.ts' },
	{ name: 'observeRead', source: 'signals/graph.ts' },
	{ name: 'strictValue', source: 'signals/graph.ts' },
	{ name: 'readyState', source: 'signals/graph.ts' },
	{ name: 'retiredSnapshot', source: 'signals/graph.ts' },
	{ name: 'SignalIdleError', source: 'signals/errors.ts' },
	{ name: 'queueTransitionBlock', source: 'runtime/transitions.ts' },
	{ name: 'adoptTransitionQueue', source: 'runtime/engine.ts' },
	{ name: 'upgradeTransitionBlock', source: 'runtime/engine.ts' },
	{ name: 'scheduleTransitionTask', source: 'runtime/engine.ts' },
	{ name: 'postHostTask', source: 'host-task.ts' },
	{ name: 'structuralSignalInstanceKey', source: 'runtime/signal-owners.ts' },
	{ name: 'signalIdentityKey', source: 'runtime/signal-owners.ts' },
	{ name: 'signalIdentityToken', source: 'runtime/signal-owners.ts' },
];
const PHASE5T_CORE_OPTIONAL_DECLARATIONS = [
	{ name: 'bumpContextEpoch', source: 'context-epoch.ts' },
	{ name: 'beginBindingEvent', source: 'dom-binding-handoff.ts' },
	{ name: 'markBindingEvent', source: 'dom-binding-handoff.ts' },
	{ name: 'HOST_CONTEXT_REQUEST_TAG', source: 'runtime/context.ts' },
	{ name: 'createHostContextRequest', source: 'runtime/context.ts' },
];
const PHASE5T_SIGNAL_OPTIONAL_DECLARATIONS = [
	{ name: 'setObserverObserved', source: 'signals/graph.ts' },
	{ name: 'presentQueued', source: 'signals/graph.ts' },
	{ name: 'stopScopeEffects', source: 'signals/graph.ts' },
	{ name: 'hasNativeReadCapture', source: 'signals/native-read-client.ts' },
	{ name: 'NATIVE_TRANSITION_CONSUMER', source: 'signals/read-protocol.ts' },
	{ name: 'presentNativeBatch', source: 'signals/read-protocol.ts' },
	{ name: 'seedKey', source: 'signals/engine.ts' },
	{ name: 'retainNativeRetryReads', source: 'runtime/signal-owners.ts' },
];
const ranges = resolveDeclarationRanges(
	(source: string) => readFileSync(join(SOURCE, source), 'utf8'),
	(text: string, source: string) => parseAst(text, { lang: 'ts' }, source),
	[
		...[
			...OPTIONAL_DECLARATIONS,
			...ROOT_ERROR_DECLARATIONS,
			...HIDDEN_CATCH_DECLARATIONS,
			...CAPTURE_DECLARATIONS,
			...TRANSITION_HOOK_DECLARATIONS,
			...TRANSITION_SUSPENSE_DECLARATIONS,
			...COMMIT_DECLARATIONS,
			...FORM_COMMIT_DECLARATIONS,
			...REF_DECLARATIONS,
			...OFFSCREEN_CAPTURE_DECLARATIONS,
			...HOST_SPREAD_SIGNAL_DECLARATIONS,
		].map((name) => ({
			name,
			source: 'runtime.ts',
		})),
		...OPTIONAL_SIGNAL_GRAPH_DECLARATIONS,
		...OPTIONAL_SHELL_CAPABILITY_DECLARATIONS,
		...OPTIONAL_HYDRATION_DECLARATIONS,
		...PHASE1_OPTIONAL_DECLARATIONS,
		...PHASE2A_OPTIONAL_DECLARATIONS,
		...PHASE2B_OPTIONAL_DECLARATIONS,
		...PHASE3A_OPTIONAL_DECLARATIONS,
		...PHASE3B_OPTIONAL_DECLARATIONS,
		...PHASE4A_OPTIONAL_DECLARATIONS,
		...PHASE4B_OPTIONAL_DECLARATIONS,
		...PHASE5A_OPTIONAL_DECLARATIONS,
		...PHASE5B_OPTIONAL_DECLARATIONS,
		...PHASE5C_OPTIONAL_DECLARATIONS,
		...PHASE5D_OPTIONAL_DECLARATIONS,
		...PHASE5E_OPTIONAL_DECLARATIONS,
		...PHASE5F_OPTIONAL_DECLARATIONS,
		...PHASE5G_OPTIONAL_DECLARATIONS,
		...PHASE5H_OPTIONAL_DECLARATIONS,
		...PHASE5I_OPTIONAL_DECLARATIONS,
		...PHASE5J_OPTIONAL_DECLARATIONS,
		...PHASE5K_OPTIONAL_DECLARATIONS,
		...PHASE5L_OPTIONAL_DECLARATIONS,
		...PHASE5M_OPTIONAL_DECLARATIONS,
		...PHASE5N_OPTIONAL_DECLARATIONS,
		...PHASE5P_OPTIONAL_DECLARATIONS,
		...PHASE5Q_OPTIONAL_DECLARATIONS,
		...PHASE5R_OPTIONAL_DECLARATIONS,
		...PHASE5S_OPTIONAL_DECLARATIONS,
		...PHASE5T_CORE_OPTIONAL_DECLARATIONS,
		...PHASE5T_SIGNAL_OPTIONAL_DECLARATIONS,
		{ name: 'DerivedBinding', source: 'signals/computations.ts' },
		{ name: 'presentDerivedView', source: 'signals/computations.ts' },
		{ name: 'presentScalarView', source: 'signals/scalar-computations.ts' },
		{ name: 'promoteDeclarationView', source: 'signals/graph.ts' },
		{ name: 'installPendingDerived', source: 'signals/pending.ts' },
		{ name: 'CandidateUnsupportedError', source: 'signals/transition-state.ts' },
		{ name: 'applyDerivedBridge', source: 'signals/graph.ts' },
		{ name: 'declarationViewFork', source: 'signals/graph.ts' },
		{ name: 'initializeScopeRetention', source: 'signals/engine.ts' },
		{ name: 'SIGNAL_OWNER_ACTIVE', source: 'signals/signal-flags.ts' },
		{ name: 'setEventHandler', source: 'runtime/hydration-presentation.ts' },
		{ name: 'consumeBindingEvent', source: 'dom-binding-handoff.ts' },
		{ name: 'beginBindingEvent', source: 'dom-binding-handoff.ts' },
		{ name: 'initEpochCell', source: 'context-epoch.ts' },
		{ name: 'EPOCH_CELL', source: 'context-epoch.ts' },
		{ name: 'HostClockTimer', source: 'host-task.ts' },
		{ name: 'RenderingPhase', source: 'layout-phases.ts' },
		{ name: 'transitionActionBatchForUpdate', source: 'runtime/transitions.ts' },
		{ name: 'ensureHydrationSuspense', source: 'runtime/drivers.ts' },
		{ name: 'takeNativeFreshArm', source: 'runtime/signal-owners.ts' },
		{ name: 'reserveHydrationIds', source: 'runtime/hydrate-boundary.ts' },
		{ name: 'discardServerArm', source: 'runtime/suspense.ts' },
	],
);

const PLAIN_APP = `import { createRoot, flushSync, useState } from 'octane';

function Row(props) @{
	<li ref={props.onRef}>{props.label as string}</li>
}

function List(props) @{
	const [items, setItems] = useState(props.items);
	<div>
		<button onClick={() => setItems([...items].reverse())}>{'reverse'}</button>
		<ul>@for (const item of items; key item) { <Row label={item} onRef={props.onRef} /> }</ul>
	</div>
}

export function run(container) {
	const refs = [];
	const root = createRoot(container);
	const onRef = (el) => {
		if (el !== null) refs.push(el.textContent);
	};
	flushSync(() => root.render(List, { items: ['a', 'b', 'c'], onRef }));
	const before = container.textContent;
	flushSync(() => container.querySelector('button').click());
	const after = container.textContent;
	root.unmount();
	return { before, after, refs, empty: container.childNodes.length === 0 };
}
`;

const NO_CALLBACK_ERROR_APP = `import { createRoot, flushSync, useLayoutEffect, useState } from 'octane';
let fail, cleanups = 0;
function Child() @{
	const [failed, setFailed] = useState(false);
	fail = () => setFailed(true);
	useLayoutEffect(() => () => { cleanups++; }, []);
	if (failed) throw new Error('child-boom');
	<span>ready</span>
}
function View() @{
	@try { <Child /> } @catch(error) { <strong>{'caught:' + error.message as string}</strong> }
}
export function run(container) {
	const root = createRoot(container);
	try {
		root.render(View);
		flushSync(() => {});
		const before = container.textContent;
		flushSync(() => fail());
		return { before, after: container.textContent, cleanups };
	} finally {
		root.unmount();
	}
}
`;

// A part and the cleanup after it both throw.
const FAILING_CLEANUP_VIEW = `import { useInsertionEffect, useState } from 'octane';
export const api = { refs: [], ref: (el) => { api.refs.push(el !== null); } };
function Child() @{
	const [failed, setFailed] = useState(false);
	api.fail = () => setFailed(true);
	useInsertionEffect(() => () => { throw new Error('cleanup-boom'); }, []);
	if (failed) throw new Error('child-boom');
	<span ref={() => {}}>ready</span>
}
export function View() @{
	@try { <Child /> } @catch (error) { <strong ref={api.ref}>{'caught:' + error.message as string}</strong> }
}
`;
const FAILING_CLEANUP_APP = `import { createRoot, flushSync } from 'octane';
import { View, api } from './View.tsrx';
export function run(container) {
	const root = createRoot(container), logs = [], consoleError = console.error;
	console.error = (error) => { logs.push(error.message); };
	try {
		flushSync(() => root.render(View));
		const before = container.textContent;
		flushSync(() => api.fail());
		return { before, after: container.textContent, logs };
	} finally {
		console.error = consoleError;
		root.unmount();
	}
}
`;
const LATE_PENDING_APP = `import { createRoot, flushSync } from 'octane';
import { View, api } from './View.tsrx';
const shown = (container) => [...container.querySelectorAll('span, strong, em, u')]
	.filter((el) => el.style.display !== 'none').map((el) => el.textContent).join('|');
export async function run(container) {
	const root = createRoot(container), logs = [], consoleError = console.error;
	console.error = (error) => { logs.push(error.message); };
	try {
		flushSync(() => root.render(View));
		const early = shown(container);
		const { Later } = await import('./Later.tsrx');
		flushSync(() => root.render(Later, { view: View, data: null }));
		const before = shown(container);
		const data = Promise.resolve('data');
		flushSync(() => root.render(Later, { view: View, data }));
		const pending = shown(container);
		flushSync(() => api.fail());
		const failed = shown(container), refs = api.refs.length;
		await data;
		flushSync(() => root.render(Later, { view: View, data: null }));
		return { early, before, pending, failed, refs, after: shown(container), refsAfter: [...api.refs], logs };
	} finally {
		console.error = consoleError;
		root.unmount();
	}
}
`;
const LATE_PENDING_VIEW = `import { use } from 'octane';
function Loads(props) @{
	if (props.data !== null) use(props.data);
	<u>loaded</u>
}
export function Later(props) @{
	@try {
		<><Loads data={props.data} /><props.view /></>
	} @pending {
		<em>loading</em>
	}
}
`;

const CAPABILITIES_APP = `import { Activity, Suspense, ViewTransition, createRoot, flushSync, useEffect } from 'octane';
import { signal$ } from 'octane/signals';

const count$ = signal$(0);

function Readout() @{
	<span>{String(count$.get()) as string}</span>
}

function Counter() @{
	useEffect(() => {}, []);
	<button onClick={() => count$.set(count$.get() + 1)}><Readout /></button>
}

function App() @{
	<ViewTransition>
		<Suspense fallback={<p>{'loading'}</p>}>
			<Activity mode="visible"><Counter /></Activity>
		</Suspense>
	</ViewTransition>
}

export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const before = container.textContent;
	flushSync(() => container.querySelector('button').click());
	const after = container.textContent;
	root.unmount();
	return { before, after, empty: container.childNodes.length === 0 };
}
`;

const LATE_CUSTOM_HOOK_APP = `import { createRoot, flushSync, useState } from 'octane';

function useCounter(initial) {
	const [value, setValue] = useState(initial);
	return { value, increment: () => setValue(value + 1) };
}

function useNestedCounter(initial, fail) {
	const counter = useCounter(initial);
	if (fail) throw new Error('caught');
	return counter;
}

function App(props) @{
	const [direct, setDirect] = useState(0);
	let left, right, failure = '';
	if (props.show) {
		try { left = useNestedCounter(10, props.fail); }
		catch (error) { failure = error.message; }
		right = useNestedCounter(20, false);
	}
	<div>
		<button id="direct" onClick={() => setDirect(direct + 1)}>{String(direct)}</button>
		<output>{failure as string}</output>
		@if (left) { <button id="left" onClick={left.increment}>{String(left.value)}</button> }
		@if (right) { <button id="right" onClick={right.increment}>{String(right.value)}</button> }
	</div>
}

export function run(container) {
	const root = createRoot(container);
	const snapshots = [];
	const snapshot = () => snapshots.push(Array.from(container.querySelectorAll('button, output'), el => el.textContent));
	try {
		flushSync(() => root.render(App, { show: false }));
		flushSync(() => container.querySelector('#direct').click());
		snapshot();
		flushSync(() => root.render(App, { show: true, fail: true }));
		snapshot();
		flushSync(() => container.querySelector('#right').click());
		flushSync(() => root.render(App, { show: true, fail: false }));
		snapshot();
		flushSync(() => container.querySelector('#left').click());
		snapshot();
		flushSync(() => root.render(App, { show: false }));
		snapshot();
		flushSync(() => root.render(App, { show: true, fail: false }));
		snapshot();
	} finally {
		root.unmount();
	}
	return { snapshots, empty: container.childNodes.length === 0 };
}
`;

const LATE_FORM_COMMIT_APP = `import { createRoot, flushSync } from 'octane';

function Idle() @{ <p>idle</p> }

function Fields(props) @{
	<form>
		<select id="controlled" value={props.value} onChange={() => {}}>
			@for (const value of props.options; key value) { <option value={value}>{value as string}</option> }
		</select>
		<select id="defaulted" defaultValue={props.defaultValue}>
			@for (const value of props.options; key value) { <option value={value}>{value as string}</option> }
		</select>
		<input id="focused" autoFocus />
	</form>
}

function Launcher(props) @{ <div ref={props.onReady} /> }

export function run(container) {
	const target = document.createElement('div');
	document.body.append(target);
	const root = createRoot(container);
	const owner = createRoot(target);
	try {
		flushSync(() => owner.render(Idle));
		const before = target.textContent;
		flushSync(() => root.render(Launcher, { onReady: (node) => {
			if (node !== null) owner.render(Fields, { value: 'b', defaultValue: 'b', options: ['a', 'b'] });
		} }));
		const controlled = target.querySelector('#controlled');
		const defaulted = target.querySelector('#defaulted');
		const mounted = [controlled.value, defaulted.value, document.activeElement.id];
		const defaults = Array.from(defaulted.options, option => option.defaultSelected);
		defaulted.value = 'a';
		target.querySelector('form').reset();
		const reset = defaulted.value;
		flushSync(() => owner.render(Fields, { value: 'c', defaultValue: 'a', options: ['b', 'c'] }));
		return { before, mounted, defaults, reset, updated: controlled.value, sameSelect: target.querySelector('#controlled') === controlled };
	} finally {
		owner.unmount();
		root.unmount();
		target.remove();
	}
}
`;

const LATE_MANUAL_FORM_APP = `import { createRoot, flushSync, startTransition, useFormStatus, useTransition } from 'octane';

function Idle() @{ <p>idle</p> }

function Status() @{
	const status = useFormStatus();
	<output>{status.pending ? 'pending:' + status.method + ':' + status.data?.get('draft') : 'idle'}</output>
}

function Form(props) @{
	const [pending, start] = useTransition();
	<form method="post" onSubmit={event => { event.preventDefault(); props.begin(start); }}>
		<input name="draft" defaultValue="kept" />
		<Status />
		<span>{pending ? 'working' : 'ready'}</span>
	</form>
}

export async function run(container) {
	let releaseFirst, releaseSecond;
	const first = new Promise(resolve => { releaseFirst = resolve; });
	const second = new Promise(resolve => { releaseSecond = resolve; });
	const settle = async () => {
		for (let i = 0; i < 30; i++) await Promise.resolve();
		flushSync(() => {});
	};
	const root = createRoot(container);
	try {
		flushSync(() => root.render(Idle));
		const before = container.textContent;
		flushSync(() => root.render(Form, { begin(start) {
			start(() => first);
			startTransition(() => second);
		} }));
		const snapshots = [];
		const snapshot = () => snapshots.push(container.textContent);
		snapshot();
		flushSync(() => container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
		await settle();
		snapshot();
		releaseFirst();
		await settle();
		snapshot();
		releaseSecond();
		await settle();
		snapshot();
		return { before, snapshots };
	} finally {
		releaseFirst();
		releaseSecond();
		root.unmount();
	}
}
`;

const LATE_EFFECT_APP = `import { createRoot, flushSync, useEffect, useInsertionEffect, useLayoutEffect } from 'octane';

function Effects(props) @{
	if (props.enabled) {
		useInsertionEffect(() => {
			props.record('insertion+');
			return () => props.record('insertion-');
		}, []);
		useLayoutEffect(() => {
			props.record('layout+');
			props.connected.push(props.container.querySelector('[data-effect]')?.isConnected ?? false);
			return () => props.record('layout-');
		}, []);
		useEffect(() => {
			props.record('passive+');
			return () => props.record('passive-');
		}, []);
	}
	if (props.fail) throw new Error('aborted');
	<p data-effect="">{String(props.enabled)}</p>
}

function Trigger(props) @{
	<span ref={node => { if (node !== null) props.open(); }}>trigger</span>
}

export async function run(container, scenario) {
	const events = [], snapshots = [], connected = [], errors = [];
	const record = event => events.push(event);
	const root = createRoot(container);
	const other = document.createElement('div');
	document.body.append(other);
	let childRoot;
	const show = (enabled, fail = false) => flushSync(() => root.render(Effects, {
		enabled, fail, record, connected, container,
	}));
	const waitFor = async (event, count) => {
		const deadline = Date.now() + 2000;
		while (events.filter(value => value === event).length < count) {
			if (Date.now() >= deadline) throw new Error('Missing scheduled ' + event);
			await new Promise(resolve => setTimeout(resolve, 5));
		}
	};
	try {
		if (scenario === 'conditional') {
			show(false);
			snapshots.push(events.slice());
			show(true);
			snapshots.push(events.slice());
			await waitFor('passive+', 1);
			show(false);
			snapshots.push(events.slice());
			await waitFor('passive-', 1);
			show(true);
			await waitFor('passive+', 2);
		} else if (scenario === 'reentrant') {
			root.render(Trigger, { open() {
				childRoot = createRoot(other);
				childRoot.render(Effects, { enabled: true, record, connected, container: other });
			} });
			await waitFor('passive+', 1);
		} else {
			try { show(true, true); } catch (error) { errors.push(error.message); }
			snapshots.push(events.slice());
			show(true);
			await waitFor('passive+', 1);
		}
		root.unmount();
		childRoot?.unmount();
		await waitFor('passive-', scenario === 'conditional' ? 2 : 1);
		return { events, snapshots, connected, errors, empty: container.childNodes.length === 0 && other.childNodes.length === 0 };
	} finally {
		root.unmount();
		childRoot?.unmount();
		other.remove();
	}
}
`;

const LATE_CAPTURE_RESTORE_APP = `import { createElement, createRoot, flushSync } from 'octane';

export async function run(container) {
	const log = [], edits = [];
	const root = createRoot(container);
	const bubble = event => log.push('bubble:' + event.currentTarget.value);
	const capture = event => log.push('capture:' + event.target.value);
	const show = active => {
		const props = {};
		// An omitted property keeps initial registration genuinely bubble-only.
		if (active) props.onInputCapture = capture;
		flushSync(() => root.render(createElement('section', props,
			createElement('input', { value: '', onInput: bubble }))));
	};
	try {
		show(false);
		const input = container.querySelector('input');
		input.focus();
		input.value = 'warm';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		await Promise.resolve();
		const before = { log: log.slice(), value: input.value };
		show(true);
		input.addEventListener('input', event => {
			log.push('native:' + input.value);
			event.stopPropagation();
		});
		for (const value of ['late', 'again']) {
			input.value = value;
			input.dispatchEvent(new Event('input', { bubbles: true }));
			const during = input.value;
			await Promise.resolve();
			edits.push({ during, restored: input.value });
		}
		const same = input === container.querySelector('input');
		const focused = document.activeElement === input;
		root.unmount();
		return { before, log, edits, same, focused, empty: container.childNodes.length === 0 };
	} finally {
		root.unmount();
	}
}
`;

const UPDATER_TRANSITION_APP = `import { createRoot, flushSync, startTransition, useLinkedState, useState } from 'octane';

function View(props) @{
	const [value, update, read] = props.linked
		? useLinkedState(0, (source) => source)
		: useState(0);
	props.bind(update, read);
	<output>{String(value)}</output>
}

export async function run(container, kind) {
	let update, read, release, started = false;
	const gate = new Promise(resolve => { release = resolve; });
	const root = createRoot(container);
	try {
		root.render(View, { linked: kind === 'linked', bind: (setter, getter) => { update = setter; read = getter; } });
		const before = container.textContent;
		update(previous => {
			if (!started) {
				started = true;
				startTransition(async () => { await gate; });
			}
			return previous + 1;
		});
		flushSync(() => {});
		const pending = { text: container.textContent, value: read() };
		release();
		for (let tick = 0; tick < 20 && container.textContent !== '1'; tick++) {
			await new Promise(resolve => setTimeout(resolve, 0));
			flushSync(() => {});
		}
		const settled = { text: container.textContent, value: read() };
		root.unmount();
		return { before, pending, settled, empty: container.childNodes.length === 0 };
	} finally {
		release();
		root.unmount();
	}
}
`;

const LATE_COMMIT_HOOKS_APP = `import { createRoot, flushSync, useEffectEvent, useLayoutEffect, useSyncExternalStore } from 'octane';

function Plain() @{ <p>plain</p> }

function EventReader(props) @{
	const event = useEffectEvent(() => props.value);
	props.remember(event);
	useLayoutEffect(() => { props.record(event()); }, [props.value]);
	<p>{String(props.value)}</p>
}

function StoreReader(props) @{
	const value = useSyncExternalStore(props.store.subscribe, props.store.get);
	<p>{String(value)}</p>
}

function LayoutWriter(props) @{
	useLayoutEffect(() => props.store.set(props.value), [props.store, props.value]);
	<span />
}

function StoreApp(props) @{
	<div><StoreReader store={props.store} /><LayoutWriter store={props.store} value={props.value} /></div>
}

function makeStore(initial) {
	let value = initial;
	const listeners = new Set();
	return {
		get: () => value,
		set(next) { value = next; for (const notify of listeners) notify(); },
		subscribe(notify) { listeners.add(notify); return () => listeners.delete(notify); },
	};
}

export function run(container, scenario) {
	const root = createRoot(container);
	const snapshots = [], observed = [];
	flushSync(() => root.render(Plain));
	snapshots.push(container.textContent);
	try {
		if (scenario === 'event') {
			let first;
			const remember = event => { first ??= event; };
			const record = value => observed.push(value);
			flushSync(() => root.render(EventReader, { value: 1, remember, record }));
			snapshots.push(first());
			flushSync(() => root.render(EventReader, { value: 2, remember, record }));
			snapshots.push(first());
			flushSync(() => root.render(EventReader, { value: 3, remember, record }));
			snapshots.push(first());
		} else {
			const firstStore = makeStore(0);
			flushSync(() => root.render(StoreApp, { store: firstStore, value: 5 }));
			snapshots.push(container.textContent);
			const node = container.querySelector('p');
			const nextStore = makeStore(10);
			flushSync(() => root.render(StoreApp, { store: nextStore, value: 11 }));
			snapshots.push(container.textContent);
			observed.push(container.querySelector('p') === node);
		}
	} finally {
		root.unmount();
	}
	return { snapshots, observed, empty: container.childNodes.length === 0 };
}
`;

const NO_REFS_APP = `import { createRoot, flushSync, useState } from 'octane';
function App() @{
	const [count, setCount] = useState(0);
	<button onClick={() => setCount(count + 1)}>{String(count)}</button>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const before = container.textContent;
	flushSync(() => container.querySelector('button').click());
	const after = container.textContent;
	root.unmount();
	return { before, after, empty: container.childNodes.length === 0 };
}
`;

const LATE_REFS_APP = `import { createRoot, flushSync, useLayoutEffect } from 'octane';
function App(props) @{
	useLayoutEffect(() => { props.layout(props.objectRef.current?.textContent ?? null); }, [props.show]);
	@if (props.show) { <div ref={props.refs}>ref</div> }
	@else { <p>plain</p> }
}
export function run(container) {
	const root = createRoot(container), objectRef = { current: null };
	const calls = [], layouts = [], snapshots = [];
	const callback = node => {
		if (node === null) { calls.push('null'); return; }
		calls.push('attach:' + node.isConnected);
		return () => calls.push('cleanup');
	};
	const refs = [objectRef, callback], layout = value => layouts.push(value);
	const render = show => flushSync(() => root.render(App, { show, refs, objectRef, layout }));
	render(false);
	snapshots.push(container.textContent);
	render(true);
	snapshots.push(objectRef.current === container.querySelector('div'));
	render(false);
	snapshots.push(objectRef.current === null);
	render(true);
	snapshots.push(objectRef.current === container.querySelector('div'));
	root.unmount();
	return { snapshots, calls, layouts, cleared: objectRef.current === null, empty: container.childNodes.length === 0 };
}
`;

const LATE_SPREAD_REFS_APP = `import { createRoot, flushSync, use } from 'octane';
function Wait(props) @{
	if (props.pending !== null) use(props.pending);
	<span>ready</span>
}
function App(props) @{
	@try {
		<><div {...props.attrs}>target</div><Wait pending={props.pending} /></>
	} @pending {
		<p id="pending-ref">loading</p>
	}
}
export async function run(container, scenario) {
	let release;
	const emptyAttrs = { id: 'spread-ref' };
	const gate = new Promise(resolve => { release = resolve; });
	const root = createRoot(container), calls = [];
	let cleanups = 0;
	flushSync(() => root.render(App, { attrs: emptyAttrs, pending: null }));
	const node = container.querySelector('#spread-ref');
	const ref = value => {
		calls.push(value === null ? 'null' : value === node ? 'attach' : 'wrong-node');
		if (value !== null) return () => { cleanups++; };
	};
	const attrs = { ...emptyAttrs, ref };
	flushSync(() => root.render(App, { attrs, pending: null }));
	const committed = calls.slice();
	flushSync(() => root.render(App, { attrs, pending: gate }));
	const pending = container.querySelector('#pending-ref')?.textContent;
	const callsAtHide = calls.slice();
	const cleanupsAtHide = cleanups;
	let retained = false, revealed = false;
	if (scenario !== 'discard') {
		release();
		await gate;
		flushSync(() => root.render(App, { attrs, pending: null }));
		retained = container.querySelector('#spread-ref') === node;
		revealed = container.querySelector('#pending-ref') === null && node.style.display !== 'none';
	}
	root.unmount();
	return { committed, pending, callsAtHide, cleanupsAtHide, calls, cleanups, retained, revealed, empty: container.childNodes.length === 0 };
}
`;

// A renderable hole dispatches element descriptors only in a bundle with a
// factory that builds one. The descriptor renderer and the branches of the hole
// and list code that only a descriptor factory enables (ELEMENT_DESCRIPTORS,
// HOST_BODY) are ranges of the source: a bundle retains one exactly when
// some generated code maps into it.
const parseSource = (text: string, source: string) => parseAst(text, { lang: 'ts' }, source);
// The host renderer, Fragment handling and descriptor list-item updates.
const DESCRIPTOR_DECLARATIONS = [
	'reconcileDeoptHost',
	'reconcileDeoptChildren',
	'hostElementBody',
	'isFragmentDescriptor',
	'fragmentDescriptorChildren',
	'adoptsPureHost',
	'buildDeoptAdoptQueue',
	'unchangedScopedHostDescriptor',
	'updateDeoptComponent',
	'promoteSelfMarkedItem',
	'itemRange',
	'landItemPair',
];
const DESCRIPTOR_GUARDS = new Set([
	'ELEMENT_DESCRIPTORS',
	'HOST_BODY',
	'hostBody',
	'isElementDescriptor',
	'isHostDescriptor',
]);

// The statement or value a test selects only when a descriptor can be present:
// a guard, a call to it, a `guard !== null` check, or either side of an `&&`
// chain.
function descriptorBranchRanges(source: string) {
	const text = readFileSync(join(SOURCE, source), 'utf8');
	const lineStarts = [0];
	for (let index = text.indexOf('\n'); index !== -1; index = text.indexOf('\n', index + 1))
		lineStarts.push(index + 1);
	const position = (offset: number) => {
		let line = lineStarts.length - 1;
		while (lineStarts[line] > offset) line--;
		return [line, offset - lineStarts[line]];
	};
	const enables = (test: any): boolean =>
		(test?.type === 'Identifier' && DESCRIPTOR_GUARDS.has(test.name)) ||
		(test?.type === 'CallExpression' && enables(test.callee)) ||
		(test?.type === 'BinaryExpression' &&
			test.operator === '!==' &&
			test.right?.type === 'Literal' &&
			test.right.value === null &&
			enables(test.left)) ||
		(test?.type === 'LogicalExpression' &&
			test.operator === '&&' &&
			(enables(test.left) || enables(test.right)));
	const requiresMapSlots = (test: any): boolean =>
		(test?.type === 'Identifier' && test.name === 'MAP_SLOTS_USED') ||
		(test?.type === 'LogicalExpression' &&
			test.operator === '&&' &&
			(requiresMapSlots(test.left) || requiresMapSlots(test.right)));
	const ranges: DeclarationRange[] = [];
	const visit = (node: any) => {
		if (node === null || typeof node !== 'object') return;
		if (Array.isArray(node)) return node.forEach(visit);
		// A descriptor-only declaration is checked whole; `mappedDeoptItemBody` and
		// `MAP_SLOTS_USED`-guarded branches are only retained when `mapSlot` itself
		// is present in the bundle.
		if (
			(node.type === 'FunctionDeclaration' &&
				(DESCRIPTOR_DECLARATIONS.includes(node.id?.name) ||
					node.id?.name === 'mappedDeoptItemBody')) ||
			((node.type === 'IfStatement' || node.type === 'ConditionalExpression') &&
				requiresMapSlots(node.test))
		)
			return;
		const branch =
			(node.type === 'IfStatement' || node.type === 'ConditionalExpression') && enables(node.test)
				? node.consequent
				: null;
		// A bare identifier or literal arm carries no code of its own to retain.
		if (branch !== null && branch.type !== 'Identifier' && branch.type !== 'Literal') {
			const [startLine, startColumn] = position(branch.start);
			const [endLine, endColumn] = position(branch.end);
			ranges.push({
				name: `${source}:${startLine + 1}`,
				source,
				startLine,
				startColumn,
				endLine,
				endColumn,
			});
		}
		for (const key in node) if (key !== 'loc' && key !== 'range') visit(node[key]);
	};
	visit(parseSource(text, source));
	return ranges;
}
const holeRanges = [
	...resolveDeclarationRanges(
		(source: string) => readFileSync(join(SOURCE, source), 'utf8'),
		parseSource,
		DESCRIPTOR_DECLARATIONS.map((name) => ({ name, source: 'runtime.ts' })),
	),
	...descriptorBranchRanges('runtime/child-slots.ts'),
	...descriptorBranchRanges('runtime/deopt.ts'),
];

// Strong-mode components whose holes hold text, numbers, arrays of text and
// compiled children, and one that returns a portal. Typed props cannot reach
// the compiler, so each is a renderable hole.
const STRONG_HOLES_APP = `"use strong";
import { createPortal, useState } from 'octane';

function Card(props: { title: string; children: unknown }) @{
	<article>
		<h2>{props.title}</h2>
		{props.children}
	</article>
}

function Row(props: { message: { author: string; body: string; tags: string[] } }) @{
	<li>
		<b>{props.message.author}</b>
		{props.message.body}
		<span>{props.message.tags}</span>
	</li>
}

function Panel(props: { target: Element; text: string }) {
	return createPortal(Card, props.target, { title: props.text, children: null });
}

export function Feed(props: { messages: any[]; status: string | null; set: Set<string>; target: Element }) @{
	const [count, setCount] = useState(0);
	<section>
		<button onClick={() => setCount(count + 1)}>{count}</button>
		<Card title="feed">
			<p>{props.status}</p>
			<p>{props.set}</p>
		</Card>
		<ul>
			@for (const message of props.messages; key message.id) {
				<Row message={message} />
			}
		</ul>
		<Panel target={props.target} text={props.status ?? 'idle'} />
	</section>
}
`;

const HOLES_ENTRY = `import { createRoot, flushSync } from 'octane';
import { Feed } from './App.tsrx';
export function run(container) {
	const target = document.createElement('div');
	document.body.append(target);
	const root = createRoot(container);
	const props = (tags, status) => ({
		messages: [{ id: 1, author: 'ada', body: 'hi', tags }],
		status,
		set: new Set(['x', 'y']),
		target,
	});
	flushSync(() => root.render(Feed, props(['a', 'b'], null)));
	const before = container.textContent;
	flushSync(() => container.querySelector('button').click());
	flushSync(() => root.render(Feed, props(['a', 'b', 'c'], 'live')));
	const after = container.textContent;
	const portal = target.textContent;
	root.unmount();
	target.remove();
	return { before, after, portal, empty: container.childNodes.length === 0 };
}
`;

const DESCRIPTOR_APP = `import { Fragment, createElement, createPortal, createRoot, flushSync } from 'octane';
function Item(props) { return createElement('em', null, props.label); }
export function run(container) {
	const target = document.createElement('div');
	document.body.append(target);
	const root = createRoot(container);
	const view = (labels) => createElement('ul', null, labels.map((label) =>
		createElement(Fragment, { key: label }, createElement(Item, { label }), ' ', createPortal(label, target, label))));
	flushSync(() => root.render(() => view(['a', 'b'])));
	flushSync(() => root.render(() => view(['b', 'a', 'c'])));
	const text = container.textContent + '|' + target.textContent;
	root.unmount();
	target.remove();
	return text;
}
`;

const roots: string[] = [];
afterAll(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// An ordinary production build of the application: Vite's default minifier,
// with the runtime bundled from source the way a consumer compiles it.
async function buildApp(source: string, files: Record<string, string> = {}, entry = 'App.tsrx') {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'octane-optional-drivers-')));
	roots.push(root);
	mkdirSync(join(root, 'node_modules'));
	symlinkSync(PACKAGE_ROOT, join(root, 'node_modules/octane'), 'dir');
	writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
	for (const [file, contents] of Object.entries({ ...files, [entry]: source }))
		writeFileSync(join(root, file), contents);
	const result = await build({
		root,
		configFile: false,
		logLevel: 'silent',
		mode: 'production',
		plugins: [octane({ hmr: false })],
		define: {
			__OCTANE_PROFILE_ENABLED__: 'false',
			'process.env.NODE_ENV': JSON.stringify('production'),
		},
		build: {
			write: false,
			sourcemap: true,
			target: 'esnext',
			lib: { entry: join(root, entry), formats: ['es'] },
			// A split Hydrate and an app's own import() stay in the one chunk that runs.
			rolldownOptions: { output: { codeSplitting: false } },
		},
	});
	const output = (Array.isArray(result) ? result : [result]).flatMap((item) => {
		if (!('output' in item)) throw new Error('Expected a one-shot Vite build.');
		return item.output;
	});
	const chunks = output.filter((item): item is Rolldown.OutputChunk => item.type === 'chunk');
	expect(chunks).toHaveLength(1);
	const [chunk] = chunks;
	if (chunk.map === null) throw new Error('Expected a source map.');
	return { retained: retainedDeclarations(chunk.map, ranges), chunk };
}

// The bundle carries its own runtime, so it imports nothing from the test's.
async function run(
	chunk: Rolldown.OutputChunk,
	scenario?: string,
	options?: { isolatedDocument?: boolean },
) {
	const app = evaluateCompiledFixtureCode(chunk.code, chunk.fileName, 'client', undefined);
	// Bundles that install document-level hydration event capture keep capture
	// listeners on their ownerDocument, so isolate them to their own document to
	// avoid cross-bundle listener interference between independent builds.
	const ownerDoc = options?.isolatedDocument
		? document.implementation.createHTMLDocument('bundle')
		: document;
	const container = ownerDoc.createElement('div');
	ownerDoc.body.append(container);
	try {
		return await app['run'](container, scenario);
	} finally {
		container.remove();
	}
}

describe('optional capability drivers in production bundles', { timeout: 60_000 }, () => {
	it('omits ref consumers and offscreen capture when no ref queue, commit work, or boundary can use them', async () => {
		const { retained, chunk } = await buildApp(NO_REFS_APP);
		expect(await run(chunk)).toEqual({ before: '0', after: '1', empty: true });
		expect(REF_DECLARATIONS.filter((name) => retained.has(name))).toEqual([]);
		expect(OFFSCREEN_CAPTURE_DECLARATIONS.filter((name) => retained.has(name))).toEqual([]);
	});

	it('activates late ref attachments and releases every mounted ref at commit without retaining subtree-detach helpers', async () => {
		const { retained, chunk } = await buildApp(LATE_REFS_APP);
		expect(await run(chunk)).toEqual({
			snapshots: ['plain', true, true, true],
			calls: ['attach:true', 'cleanup', 'attach:true', 'cleanup'],
			layouts: [null, 'ref', null, 'ref'],
			cleared: true,
			empty: true,
		});
		expect(retained.has('drainQueuedRefAttaches')).toBe(true);
		expect(retained.has('drainQueuedRefDetaches')).toBe(true);
		expect(retained.has('detachRegisteredSubtreeRefs')).toBe(false);
		expect(retained.has('withRegisteredRefDetachSuppression')).toBe(false);
		expect(retained.has('createOffscreenCapture')).toBe(false);
		expect(retained.has('recordCapturedRender')).toBe(false);
	});

	it('omits ref consumers in a ref-free Suspense app while resolving suspended content', async () => {
		const { retained, chunk } = await buildApp(`import { createRoot, flushSync, use } from 'octane';
function Wait(props) @{
	const text = use(props.pending);
	<span id="done">{text as string}</span>
}
function App(props) @{
	@try { <Wait pending={props.pending} /> } @pending { <em id="loading">loading</em> }
}
export async function run(container) {
	let release;
	const pending = new Promise(resolve => { release = resolve; });
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App, { pending }));
		const whilePending = container.textContent;
		release('ready');
		await pending;
		for (let i = 0; i < 50 && container.querySelector('#loading') !== null; i++) {
			await new Promise(resolve => setTimeout(resolve, 10));
		}
		return { whilePending, after: container.textContent };
	} finally {
		root.unmount();
	}
}
`);
		expect(await run(chunk)).toEqual({ whilePending: 'loading', after: 'ready' });
		expect(REF_DECLARATIONS.filter((name) => retained.has(name))).toEqual([]);
	});

	it('suppresses aborted-mount ref detaches without breaking independent root unmounts or retaining subtree-detach helpers', async () => {
		const { retained, chunk } = await buildApp(`import { createRoot, flushSync } from 'octane';
function Other(props) @{
	<span ref={props.onRef}>other</span>
}
function AbortedChild(props) @{
	<div ref={props.onRef}>aborted</div>
}
function Thrower() @{
	throw new Error('mount-boom');
}
function AbortingApp(props) @{
	<div>
		<AbortedChild onRef={props.onAbortedRef} />
		<Thrower />
	</div>
}
export function run(container) {
	const otherContainer = document.createElement('div');
	document.body.append(otherContainer);
	const otherCalls = [], abortedCalls = [];
	const otherRoot = createRoot(otherContainer);
	const abortRoot = createRoot(container);
	let caught = null;
	try {
		flushSync(() => otherRoot.render(Other, {
			onRef: (node) => { otherCalls.push(node === null ? 'null' : 'attach'); },
		}));
		try {
			flushSync(() => abortRoot.render(AbortingApp, {
				onAbortedRef: (node) => { abortedCalls.push(node === null ? 'null' : 'attach'); },
			}));
		} catch (err) {
			caught = err instanceof Error ? err.message : String(err);
		}
		otherRoot.unmount();
		return { caught, abortedCalls, otherCalls };
	} finally {
		abortRoot.unmount();
		otherRoot.unmount();
		otherContainer.remove();
	}
}
`);
		expect(await run(chunk)).toEqual({
			caught: 'mount-boom',
			abortedCalls: [],
			otherCalls: ['attach', 'null'],
		});
		expect(retained.has('detachRegisteredSubtreeRefs')).toBe(false);
		expect(retained.has('detachDeoptTreeRefs')).toBe(false);
		expect(retained.has('withRegisteredRefDetachSuppression')).toBe(false);
	});

	it('rolls back late-capture effect-event actions when a render retries after installing capture mid-body', async () => {
		const { chunk } =
			await buildApp(`import { createRoot, flushSync, useLinkedState, useState } from 'octane';
export function run(container) {
	let getCommitted;
	function RetryLinked(props) @{
		const [step, setStep] = useState(0);
		if (step === 0) {
			const [, , getVal] = useLinkedState(props.source, (src) => src);
			getCommitted = getVal;
			if (props.source === 'next') setStep(1);
		}
		<span>{(step + ':' + props.source) as string}</span>
	}
	const root = createRoot(container);
	try {
		flushSync(() => root.render(RetryLinked, { source: 'init' }));
		const before = getCommitted();
		flushSync(() => root.render(RetryLinked, { source: 'next' }));
		return { before, text: container.textContent, committed: getCommitted() };
	} finally {
		root.unmount();
	}
}
`);
		expect(await run(chunk)).toEqual({ before: 'init', text: '1:next', committed: 'init' });
	});

	it.each(['reveal', 'discard'])(
		'keeps a late spread ref live through Suspense %s',
		async (scenario) => {
			const { retained, chunk } = await buildApp(LATE_SPREAD_REFS_APP);
			const result = await run(chunk, scenario);
			expect(result.committed).toEqual(['attach']);
			expect(result.callsAtHide).toEqual(['attach']);
			expect(result.cleanupsAtHide).toBe(1);
			expect(result.pending).toBe('loading');
			expect(result.empty).toBe(true);
			if (scenario === 'reveal') {
				expect(result.retained).toBe(true);
				expect(result.revealed).toBe(true);
				expect(result.calls).toEqual(['attach', 'attach']);
				expect(result.cleanups).toBe(2);
			} else {
				expect(result.calls).toEqual(result.callsAtHide);
				expect(result.cleanups).toBe(1);
			}
			expect(retained.has('detachRegisteredSubtreeRefs')).toBe(true);
			expect(retained.has('withRegisteredRefDetachSuppression')).toBe(true);
		},
	);

	it('ships none of their code in an application that uses none of them', async () => {
		const { retained, chunk } = await buildApp(PLAIN_APP);
		expect(
			[
				...OPTIONAL_DECLARATIONS,
				...ROOT_ERROR_DECLARATIONS,
				...CAPTURE_DECLARATIONS,
				...TRANSITION_HOOK_DECLARATIONS,
				...TRANSITION_SUSPENSE_DECLARATIONS,
				...COMMIT_DECLARATIONS,
				...FORM_COMMIT_DECLARATIONS,
			].filter((name) => retained.has(name)),
		).toEqual([]);
		expect(await run(chunk)).toEqual({
			before: 'reverseabc',
			after: 'reversecba',
			refs: ['a', 'b', 'c'],
			empty: true,
		});
	});

	it('commits boundary recovery and cleanup when root reporting is absent from production', async () => {
		const { retained, chunk } = await buildApp(NO_CALLBACK_ERROR_APP);
		expect(await run(chunk)).toEqual({ before: 'ready', after: 'caught:child-boom', cleanups: 1 });
		expect(ROOT_ERROR_DECLARATIONS.filter((name) => retained.has(name))).toEqual([]);
	});

	it('logs the error that the one of a cleanup replaces, without root reporting or Suspense code', async () => {
		const { retained, chunk } = await buildApp(FAILING_CLEANUP_APP, {
			'View.tsrx': FAILING_CLEANUP_VIEW,
		});
		expect(await run(chunk)).toEqual({
			before: 'ready',
			after: 'caught:cleanup-boom',
			logs: ['child-boom'],
		});
		const unused = [...ROOT_ERROR_DECLARATIONS, ...HIDDEN_CATCH_DECLARATIONS];
		expect(unused.filter((name) => retained.has(name))).toEqual([]);
	});

	it('hides a @catch whose @pending comes with a part that loads later', async () => {
		const { retained, chunk } = await buildApp(LATE_PENDING_APP, {
			'View.tsrx': FAILING_CLEANUP_VIEW,
			'Later.tsrx': LATE_PENDING_VIEW,
		});
		expect(await run(chunk)).toEqual({
			early: 'ready',
			before: 'loaded|ready',
			pending: 'loading',
			failed: 'loading',
			refs: 0,
			after: 'loaded|caught:cleanup-boom',
			refsAfter: [true],
			// The failed part goes when the @catch shows, so the @catch shows the second cleanup's
			// error, and only the error that it replaces is logged.
			logs: ['cleanup-boom', 'child-boom'],
		});
		expect(HIDDEN_CATCH_DECLARATIONS.filter((name) => !retained.has(name))).toEqual([]);
	});

	it('reconciles arbitrary imported returns without retaining unused root reporting', async () => {
		const { retained, chunk } = await buildApp(
			`import {createRoot,createElement,flushSync} from 'octane';
import View from './View.ts';
export function run(container) {
 const root=createRoot(container);
 root.render(View,{value:createElement('main',null,createElement('input'), 'first')});
 const main=container.firstElementChild,input=main.querySelector('input');input.value='draft';input.focus();
 root.render(View,{value:createElement('main',null,createElement('input'), 'second')});flushSync(()=>{});
 const updated={text:container.textContent,retained:main===container.firstElementChild&&input===main.querySelector('input'),draft:input.value,focused:document.activeElement===input};
 root.render(View,{value:[createElement('strong',null,'array'),' tail']});flushSync(()=>{});
 const array={text:container.textContent,tag:container.firstElementChild.tagName};
 root.render(View,{value:'text'});flushSync(()=>{});const text=container.textContent;
 root.render(View,{value:null});flushSync(()=>{});const cleared=container.textContent===''&&container.childElementCount===0;
 root.unmount();return {updated,array,text,cleared,empty:container.childNodes.length===0};
}`,
			{ 'View.ts': 'export default function View(props) { return props.value; }' },
			'entry.ts',
		);
		expect(await run(chunk)).toEqual({
			updated: { text: 'second', retained: true, draft: 'draft', focused: true },
			array: { text: 'array tail', tag: 'STRONG' },
			text: 'text',
			cleared: true,
			empty: true,
		});
		expect(ROOT_ERROR_DECLARATIONS.filter((name) => retained.has(name))).toEqual([]);
	});

	it('restores stopped input edits after capture handlers are first added to a live root', async () => {
		const { chunk, retained } = await buildApp(LATE_CAPTURE_RESTORE_APP);
		expect(await run(chunk)).toEqual({
			before: { log: ['bubble:warm'], value: '' },
			log: ['bubble:warm', 'capture:late', 'native:late', 'capture:again', 'native:again'],
			edits: [
				{ during: 'late', restored: '' },
				{ during: 'again', restored: '' },
			],
			same: true,
			focused: true,
			empty: true,
		});
		expect(CAPTURE_DECLARATIONS.filter((name) => !retained.has(name))).toEqual([]);
	});

	it.each(['state', 'linked'])(
		'holds the first async transition opened by a %s updater until it settles',
		async (kind) => {
			const { retained, chunk } = await buildApp(UPDATER_TRANSITION_APP);
			expect(await run(chunk, kind)).toEqual({
				before: '0',
				pending: { text: '0', value: 1 },
				settled: { text: '1', value: 1 },
				empty: true,
			});
			expect(TRANSITION_HOOK_DECLARATIONS.filter((name) => !retained.has(name))).toEqual([]);
			expect(TRANSITION_SUSPENSE_DECLARATIONS.filter((name) => retained.has(name))).toEqual([]);
		},
	);

	it('keeps each driver in an application that uses its capability', async () => {
		const { retained, chunk } = await buildApp(CAPABILITIES_APP);
		expect(OPTIONAL_DECLARATIONS.filter((name) => !retained.has(name))).toEqual([]);
		expect(await run(chunk)).toEqual({ before: '0', after: '1', empty: true });
	});

	it('keeps explicitly slotted hooks in their keyed row when a parent capture changes', async () => {
		// Use an isolated bundle: unrelated drivers can already install the row scope.
		const { chunk } = await buildApp(`'use strong';
import { createRoot, flushSync, useInitialValue } from 'octane';
import { withSlot as callAt } from 'octane/internal/client';

const site = Symbol('row');
function rowAttrs(label, prefix) {
	return { title: prefix + useInitialValue(label) };
}

function App(props) @{
	<ul>
		@for (const row of props.rows; key row.id) {
			<li {...callAt(site, rowAttrs, row.label, props.prefix)}>{row.label as string}</li>
		}
	</ul>
}

export function run(container) {
	const root = createRoot(container);
	function render(rows, prefix) {
		flushSync(() => root.render(App, { rows, prefix }));
		return Array.from(container.querySelectorAll('li'), node => node.title);
	}
	const rows = [{ id: 1, label: 'A' }, { id: 2, label: 'B' }];
	try {
		return [
			render(rows, 'first:'),
			render(rows, 'next:'),
			render([{ id: 2, label: 'new B' }, { id: 1, label: 'new A' }], 'last:'),
		];
	} finally {
		root.unmount();
	}
}
`);
		expect(await run(chunk)).toEqual([
			['first:A', 'first:B'],
			['next:A', 'next:B'],
			['last:B', 'last:A'],
		]);
	});

	it('preserves direct and nested state when custom hooks first run during a later render', async () => {
		const { chunk } = await buildApp(LATE_CUSTOM_HOOK_APP);
		expect(await run(chunk)).toEqual({
			snapshots: [
				['1', ''],
				['1', 'caught', '20'],
				['1', '', '10', '21'],
				['1', '', '11', '21'],
				['1', ''],
				['1', '', '11', '21'],
			],
			empty: true,
		});
	});

	it.each([
		{ scenario: 'event', snapshots: ['plain', 1, 2, 3], observed: [1, 2, 3] },
		{ scenario: 'store', snapshots: ['plain', '5', '11'], observed: [true] },
	])(
		'preserves late $scenario hook commits after a plain root',
		async ({ scenario, ...expected }) => {
			const { retained, chunk } = await buildApp(LATE_COMMIT_HOOKS_APP);
			expect(await run(chunk, scenario)).toEqual({ ...expected, empty: true });
			expect(COMMIT_DECLARATIONS.filter((name) => !retained.has(name))).toEqual([]);
		},
	);

	it('commits the first late select defaults and autofocus opened from another root’s ref', async () => {
		const { retained, chunk } = await buildApp(LATE_FORM_COMMIT_APP);
		expect(await run(chunk)).toEqual({
			before: 'idle',
			mounted: ['b', 'b', 'focused'],
			defaults: [false, true],
			reset: 'b',
			updated: 'c',
			sameSelect: true,
		});
		expect(retained.has('drainQueuedControlledSyncs')).toBe(true);
	});

	it('keeps a late manual submit pending until its public and hook transitions settle', async () => {
		const { retained, chunk } = await buildApp(LATE_MANUAL_FORM_APP);
		expect(await run(chunk)).toEqual({
			before: 'idle',
			snapshots: ['idleready', 'pending:post:keptworking', 'pending:post:keptworking', 'idleready'],
		});
		expect(retained.has('snapshotSubmitDispatch')).toBe(true);
		expect(retained.has('publishRegisteredManualFormPending')).toBe(true);
	});

	const cycle = ['insertion+', 'layout+', 'passive+', 'insertion-', 'layout-', 'passive-'];
	it.each([
		{
			scenario: 'conditional',
			events: [...cycle, ...cycle],
			snapshots: [[], cycle.slice(0, 2), cycle.slice(0, 5)],
			connected: [true, true],
			errors: [],
		},
		{ scenario: 'reentrant', events: cycle, snapshots: [], connected: [true], errors: [] },
		{ scenario: 'aborted', events: cycle, snapshots: [[]], connected: [true], errors: ['aborted'] },
	])(
		'preserves the first $scenario effect lifecycle and its cleanup',
		async ({ scenario, ...expected }) => {
			const { chunk } = await buildApp(LATE_EFFECT_APP);
			expect(await run(chunk, scenario)).toEqual({ ...expected, empty: true });
		},
	);
});

describe('renderable holes in production bundles', { timeout: 60_000 }, () => {
	it('ships no descriptor code when no factory can build a descriptor', async () => {
		const { chunk } = await buildApp(HOLES_ENTRY, { 'App.tsrx': STRONG_HOLES_APP }, 'entry.ts');
		expect([...retainedDeclarations(chunk.map!, holeRanges)]).toEqual([]);
		expect(await run(chunk)).toEqual({
			before: '0feedxyadahiab',
			after: '1feedlivexyadahiabc',
			portal: 'live',
			empty: true,
		});
	});

	it('keeps all of it in an application that builds element descriptors', async () => {
		const { chunk } = await buildApp(DESCRIPTOR_APP, {}, 'entry.ts');
		const retained = retainedDeclarations(chunk.map!, holeRanges);
		// The oracle sees every range the other case denies.
		expect(holeRanges.filter(({ name }) => !retained.has(name)).map(({ name }) => name)).toEqual(
			[],
		);
		// `mappedDeoptItemBody` is only reachable via compiled `mapSlot`, not plain descriptors.
		const mappedRange = resolveDeclarationRanges(
			(source: string) => readFileSync(join(SOURCE, source), 'utf8'),
			parseSource,
			[{ name: 'mappedDeoptItemBody', source: 'runtime.ts' }],
		);
		expect([...retainedDeclarations(chunk.map!, mappedRange)]).toEqual([]);
		expect(await run(chunk)).toBe('b a c |bac');
	});

	it('ships no childSlot, return-reconciliation, or keyed-list code for compiled boundaries, void lazy routes, and void portals', async () => {
		const boundaryShellRanges = resolveDeclarationRanges(
			(source: string) => readFileSync(join(SOURCE, source), 'utf8'),
			parseSource,
			[
				'componentSlotVoid',
				'portalVoid',
				'componentSlotFunction',
				'childSlot',
				'renderReturnedValue',
				'disposeReturnSlot',
				'clearChildContent',
				'deoptItemBody',
				'mappedDeoptItemBody',
				'reconcileKeyed',
				'renderPortalState',
				'genericPortalBody',
			].map((name) => ({ name, source: 'runtime.ts' })),
		);

		const root = realpathSync(mkdtempSync(join(tmpdir(), 'octane-strong-boundaries-')));
		roots.push(root);
		mkdirSync(join(root, 'node_modules'));
		symlinkSync(PACKAGE_ROOT, join(root, 'node_modules/octane'), 'dir');
		writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
		writeFileSync(
			join(root, 'LazyPage.tsrx'),
			`"use strong";
export default function LazyPage(props: { count: number }) @{
	<p class="lazy">{'lazy:' + props.count as string}</p>
}
`,
		);
		writeFileSync(
			join(root, 'App.tsrx'),
			`"use strong";
import { ErrorBoundary, Suspense, ViewTransition, createPortal, lazy, useState } from 'octane';

const LazyPage = lazy(() => import('./LazyPage.tsrx'));

function StatefulChild(props: { label: string }) @{
	const [clicks, setClicks] = useState(0);
	<button class="child-btn" onClick={() => setClicks((c) => c + 1)}>
		{props.label + ':' + clicks as string}
	</button>
}

export function App(props: { target: Element }) @{
	const [count, setCount] = useState(0);
	<main>
		<button class="inc" onClick={() => setCount((c) => c + 1)}>{'inc:' + count as string}</button>
		<ViewTransition>
			<StatefulChild label={'v' + count} />
		</ViewTransition>
		<ViewTransition />
		<ErrorBoundary fallback={@{ <em class="err">err</em> }}>
			<Suspense fallback={@{ <span class="fb">loading</span> }}>
				<LazyPage count={count} />
			</Suspense>
		</ErrorBoundary>
		{createPortal(() => @{ <aside class="portal">{'p:' + count as string}</aside> }, props.target)}
	</main>
}
`,
		);
		writeFileSync(
			join(root, 'entry.ts'),
			`import { createRoot, flushSync } from 'octane';
import { App } from './App.tsrx';

export async function run(container: Element) {
	const target = document.createElement('div');
	document.body.append(target);
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App, { target }));
		const loading = container.querySelector('.fb')?.textContent ?? null;
		const childBtn = container.querySelector('.child-btn') as HTMLButtonElement;
		flushSync(() => childBtn.click());
		for (let i = 0; i < 20 && !container.querySelector('.lazy'); i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		const beforeLazy = container.querySelector('.lazy')?.textContent ?? null;
		const beforeChild = childBtn.textContent;
		const beforePortal = target.querySelector('.portal')?.textContent ?? null;
		flushSync(() => (container.querySelector('.inc') as HTMLButtonElement).click());
		const afterChildBtn = container.querySelector('.child-btn');
		return {
			loading,
			beforeLazy,
			beforeChild,
			beforePortal,
			sameChildNode: afterChildBtn === childBtn,
			afterChild: afterChildBtn?.textContent ?? null,
			afterLazy: container.querySelector('.lazy')?.textContent ?? null,
			afterPortal: target.querySelector('.portal')?.textContent ?? null,
		};
	} finally {
		root.unmount();
		target.remove();
	}
}
`,
		);
		const result = await build({
			root,
			configFile: false,
			logLevel: 'silent',
			mode: 'production',
			plugins: [octane({ hmr: false })],
			define: {
				__OCTANE_PROFILE_ENABLED__: 'false',
				'process.env.NODE_ENV': JSON.stringify('production'),
			},
			build: {
				write: false,
				sourcemap: true,
				target: 'esnext',
				lib: { entry: join(root, 'entry.ts'), formats: ['es'] },
			},
		});
		const output = (Array.isArray(result) ? result : [result]).flatMap((item) => {
			if (!('output' in item)) throw new Error('Expected a one-shot Vite build.');
			return item.output;
		});
		const chunks = output.filter((item): item is Rolldown.OutputChunk => item.type === 'chunk');
		// LazyPage must remain a separate code-split chunk.
		expect(chunks.length).toBeGreaterThanOrEqual(2);
		const retained = new Set<string>();
		for (const chunk of chunks) {
			if (chunk.map) {
				for (const name of retainedDeclarations(chunk.map, boundaryShellRanges)) retained.add(name);
			}
		}
		expect(retained.has('componentSlotVoid')).toBe(true);
		expect(retained.has('portalVoid')).toBe(true);
		expect(
			[
				'componentSlotFunction',
				'childSlot',
				'renderReturnedValue',
				'disposeReturnSlot',
				'clearChildContent',
				'deoptItemBody',
				'mappedDeoptItemBody',
				'reconcileKeyed',
				'renderPortalState',
				'genericPortalBody',
			].filter((name) => retained.has(name)),
		).toEqual([]);

		// Evaluate the emitted chunks in dependency order (static imports first,
		// then dynamic lazy chunks, then the entry chunk).
		const chunkByFile = new Map(chunks.map((c) => [c.fileName, c]));
		const evaluated = new Map<string, Record<string, any>>();
		const evalChunk = (fileName: string): Record<string, any> => {
			const cached = evaluated.get(fileName);
			if (cached !== undefined) return cached;
			const ch = chunkByFile.get(fileName)!;
			const deps: Record<string, Record<string, any>> = {};
			for (const imp of ch.imports) deps[`./${imp}`] = evalChunk(imp);
			const code = ch.code.replace(
				/import\((['"])(\.\/[^'"]+)\1\)/g,
				(_m, _q, spec: string) => `Promise.resolve(__runtimeModules[${JSON.stringify(spec)}])`,
			);
			for (const imp of ch.dynamicImports) deps[`./${imp}`] = evalChunk(imp);
			const exports = evaluateCompiledFixtureCode(code, ch.fileName, 'client', deps);
			evaluated.set(fileName, exports);
			return exports;
		};
		const entryChunk = chunks.find((c) => c.isEntry)!;
		const mod = evalChunk(entryChunk.fileName);
		const container = document.createElement('div');
		document.body.append(container);
		try {
			expect(await mod['run'](container)).toEqual({
				loading: 'loading',
				beforeLazy: 'lazy:0',
				beforeChild: 'v0:1',
				beforePortal: 'p:0',
				sameChildNode: true,
				afterChild: 'v1:1',
				afterLazy: 'lazy:1',
				afterPortal: 'p:1',
			});
			expect(container.childNodes.length).toBe(0);
		} finally {
			container.remove();
		}
	});

	it('drops signal-binding host machinery for signal-free spreads while keeping signal-document spreads reactive', async () => {
		const { retained: plainRetained, chunk: plainChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function Field(props) @{
	<div {...props.host}>
		<input {...props.control} />
	</div>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(Field, {
			host: { 'data-tone': 'warm' },
			control: { value: 'a', onInput: () => {} },
		}));
		const first = [container.firstElementChild.getAttribute('data-tone'), container.querySelector('input').value];
		flushSync(() => root.render(Field, {
			host: { 'data-tone': 'cool' },
			control: { value: 'b', onInput: () => {} },
		}));
		const second = [container.firstElementChild.getAttribute('data-tone'), container.querySelector('input').value];
		return { first, second };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(plainChunk)).toEqual({
			first: ['warm', 'a'],
			second: ['cool', 'b'],
		});
		expect(HOST_SPREAD_SIGNAL_DECLARATIONS.filter((name) => plainRetained.has(name))).toEqual([]);

		// A module that enables the signal document (via octane/signals/client) without
		// enableSignalBindings must still route host spreads through signal binding.
		const { retained: signalRetained, chunk: signalChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { useSignal$ } from 'octane/signals/client';
function Field(props) @{
	const draft$ = useSignal$('start');
	props.expose(draft$);
	<input {...{ value: draft$ }} />
}
export function run(container) {
	const root = createRoot(container);
	let handle;
	try {
		flushSync(() => root.render(Field, { expose: (s) => { handle = s; } }));
		const input = container.querySelector('input');
		const before = input.value;
		flushSync(() => handle.set('updated'));
		const after = input.value;
		return { before, after };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(signalChunk)).toEqual({ before: 'start', after: 'updated' });
		expect(signalRetained.has('bindCompiledSignalHostPropSources')).toBe(true);
	});

	it('omits optional signal graph capabilities in a useSignal$-only bundle and activates them when created', async () => {
		const { retained: minimalRetained, chunk: minimalChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { useSignal$ } from 'octane/signals/client';
function Counter() @{
	const count$ = useSignal$(1);
	<button onClick={() => count$.set(count$.get() + 1)}>{count$.get() as string}</button>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(Counter));
		const before = container.textContent;
		flushSync(() => container.querySelector('button').click());
		const after = container.textContent;
		return { before, after };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(minimalChunk)).toEqual({ before: '1', after: '2' });
		expect(
			OPTIONAL_SIGNAL_GRAPH_DECLARATIONS.map(({ name }) => name).filter((name) =>
				minimalRetained.has(name),
			),
		).toEqual([]);
		expect(minimalRetained.has('attachLiveFragmentRef')).toBe(false);
		expect(minimalRetained.has('applyRefValue')).toBe(false);

		const { retained: fullRetained, chunk: fullChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { createScope, useSignal$ } from 'octane/signals/client';
function Counter() @{
	const count$ = useSignal$(1);
	<button onClick={() => count$.set(count$.get() + 1)}>{count$.get() as string}</button>
}
export function run(container) {
	const root = createRoot(container);
	const scope = createScope({ scopeKey: 'late-capabilities' });
	try {
		flushSync(() => root.render(Counter));
		const before = container.textContent;
		const cell$ = scope.signal$(null, 2);
		const lean$ = scope.derived$(null, () => cell$.get() * 10);
		const keyed$ = scope.signal$('k', 3);
		const plain$ = scope.derived$('d', () => keyed$.get() + lean$.get());
		const seen = [];
		const stop = scope.effect(() => { seen.push(plain$.get()); });
		cell$.set(4);
		keyed$.set(5);
		const seed = scope.serialize();
		const frame = scope.beginAdoption(seed);
		const adopted = frame.run(() => keyed$.get());
		frame.release();
		stop();
		return { before, seen, adopted };
	} finally {
		scope.dispose();
		root.unmount();
	}
}`,
		);
		expect(await run(fullChunk)).toEqual({ before: '1', seen: [23, 43, 45], adopted: 5 });
		for (const { name } of OPTIONAL_SIGNAL_GRAPH_DECLARATIONS) {
			expect(fullRetained.has(name), name).toBe(true);
		}
	});

	it('omits ViewTransition ref/effects, catch-arm, and keyed-move machinery until used', async () => {
		const { retained: leanRetained, chunk: leanChunk } = await buildApp(
			`import { createRoot, flushSync, ViewTransition } from 'octane';
function App() @{
	<ViewTransition>
		@try {
			<p>{'ready'}</p>
		} @pending {
			<p>{'loading'}</p>
		}
	</ViewTransition>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		return container.textContent;
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(leanChunk)).toBe('ready');
		expect(
			OPTIONAL_SHELL_CAPABILITY_DECLARATIONS.map(({ name }) => name).filter((name) =>
				leanRetained.has(name),
			),
		).toEqual([]);

		// Opting into <ViewTransition ref={...}>, @catch, and keyed list reorder retains
		// each capability and preserves its observable runtime semantics.
		const { retained: fullRetained, chunk: fullChunk } = await buildApp(
			`import { createRoot, flushSync, useState, ViewTransition } from 'octane';
function Boom(props) @{
	if (props.fail) throw new Error('boom');
	<span>{'ok'}</span>
}
const vtRefEvents = [];
const vtRef = (inst) => {
	vtRefEvents.push(inst !== null ? 'attach' : 'detach');
	return () => vtRefEvents.push('cleanup');
};
function App() @{
	const [fail, setFail] = useState(false);
	const [items, setItems] = useState(['a', 'b', 'c']);
	<div>
		<ViewTransition ref={vtRef}>
			@try {
				<Boom fail={fail} />
			} @pending {
				<span>{'wait'}</span>
			} @catch (err) {
				<span class="caught">{String(err.message) as string}</span>
			}
		</ViewTransition>
		<ul>
			@for (const item of items; key item) {
				<li>{item as string}</li>
			}
		</ul>
		<button id="fail" onClick={() => setFail(true)}>{'fail'}</button>
		<button id="rev" onClick={() => setItems([...items].reverse())}>{'rev'}</button>
	</div>
}
export function run(container) {
	const root = createRoot(container);
	let beforeList, afterList, caught;
	try {
		flushSync(() => root.render(App));
		beforeList = [...container.querySelectorAll('li')].map((el) => el.textContent).join('');
		flushSync(() => container.querySelector('#rev').click());
		afterList = [...container.querySelectorAll('li')].map((el) => el.textContent).join('');
		flushSync(() => container.querySelector('#fail').click());
		caught = container.querySelector('.caught')?.textContent ?? null;
	} finally {
		root.unmount();
	}
	return { beforeList, afterList, caught, vtRefEvents };
}`,
		);
		expect(await run(fullChunk)).toEqual({
			beforeList: 'abc',
			afterList: 'cba',
			caught: 'boom',
			vtRefEvents: ['attach', 'cleanup'],
		});
		for (const name of [
			'attachViewTransitionRef',
			'drainRegisteredMutationEffects',
			'applyRefValue',
			'moveBlockBefore',
			'moveNativeNodeBefore',
			'mountCatchArm',
		]) {
			expect(fullRetained.has(name), name).toBe(true);
		}
	});

	it('omits unused hydration sub-drivers, presentation handoff, and seed parsing from default-options hydrating apps', async () => {
		const { retained: leanRetained, chunk: leanChunk } = await buildApp(
			`import { flushSync, hydrateRoot, useState } from 'octane';
function App() @{
	const [count, setCount] = useState(0);
	<main><button onClick={() => setCount((c) => c + 1)}>{String(count) as string}</button></main>
}
export function run(container) {
	container.innerHTML = '<!--3--><main><button>0</button></main>';
	const serverBtn = container.querySelector('button');
	const root = hydrateRoot(container, <App />);
	try {
		const adopted = container.querySelector('button') === serverBtn;
		const before = serverBtn.textContent;
		flushSync(() => serverBtn.click());
		const after = serverBtn.textContent;
		return { adopted, before, after };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(leanChunk)).toEqual({ adopted: true, before: '0', after: '1' });
		expect(
			OPTIONAL_HYDRATION_DECLARATIONS.map(({ name }) => name).filter((name) =>
				leanRetained.has(name),
			),
		).toEqual([]);

		const { retained: fullRetained, chunk: fullChunk } = await buildApp(
			`import { flushSync, hydrateRoot, use, useState } from 'octane';
const pending = new Promise(() => {});
function Seeded(props) @{
	const value = use(pending);
	<div><span>{'v:'}{value as string}</span><p>{props.slot}</p></div>
}
function App() @{
	const [label, setLabel] = useState('child');
	<main>
		@try {
			<Seeded slot={label} />
		} @pending {
			<span>{'loading'}</span>
		}
		<button onClick={() => setLabel('updated')}>{'go'}</button>
	</main>
}
export function run(container) {
	container.innerHTML =
		'<!--3--><main><!--[$:0--><script data-octane-suspense-seeds type="application/json">["seeded"]</script><!--[--><div><span>v:<!-- -->seeded</span><p>child</p></div><!--]--><!--]--><button>go</button></main>';
	const serverSpan = container.querySelector('span');
	const root = hydrateRoot(container, <App />, { bindingLeases: [] });
	try {
		const adopted = container.querySelector('span') === serverSpan;
		const before = container.querySelector('div')?.textContent ?? null;
		flushSync(() => container.querySelector('button').click());
		const after = container.querySelector('div')?.textContent ?? null;
		return { adopted, before, after };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(fullChunk)).toEqual({
			adopted: true,
			before: 'v:seededchild',
			after: 'v:seededupdated',
		});
		for (const name of [
			'PresentationAdoptionMiss',
			'parseSeedJson',
			'createHydrationUseSeeds',
			'createHydrationChildSlots',
			'createHydrationOptionalDom',
			'createHydrationSuspense',
			'renderInitialSuspenseHydration',
		]) {
			expect(fullRetained.has(name), name).toBe(true);
		}
	});

	it('omits native signal hydration seeds and retry handoff in a useSignal$-only hydrating app while preserving implicit signal child holes', async () => {
		const { retained: leanRetained, chunk: leanChunk } = await buildApp(
			`import { flushSync, hydrateRoot } from 'octane';
import { useSignal$ } from 'octane/signals/client';
function Counter() @{
	const count$ = useSignal$(0);
	<main>
		<p>{String(count$.get()) as string}</p>
		<button onClick={() => count$.set(count$.get() + 1)}>{'inc'}</button>
	</main>
}
export function run(container) {
	container.innerHTML = '<!--3--><main><p>0</p><button>inc</button></main>';
	const serverP = container.querySelector('p');
	const root = hydrateRoot(container, Counter);
	try {
		const adopted = container.querySelector('p') === serverP;
		const before = serverP.textContent;
		flushSync(() => container.querySelector('button').click());
		const after = serverP.textContent;
		return { adopted, before, after };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(leanChunk)).toEqual({ adopted: true, before: '0', after: '1' });
		expect(
			[
				'captureInitialDocumentSignals',
				'parseNativeSignalManifest',
				'decodeSignalValue',
				'handOverSignalRetryScope',
				'clearSignalRetryOwners',
				'supersedeSignalRetryOwners',
			].filter((name) => leanRetained.has(name)),
		).toEqual([]);

		// Passing a useSignal$ handle directly into a renderable child hole still
		// works without pulling seedable-scope native hydration manifest decoding.
		const { retained: childRetained, chunk: childChunk } = await buildApp(
			`import { flushSync, hydrateRoot } from 'octane';
import { useSignal$ } from 'octane/signals/client';
function Counter() @{
	const count$ = useSignal$(0);
	<main>
		<p>{count$}</p>
		<button onClick={() => count$.set(count$.get() + 1)}>{'inc'}</button>
	</main>
}
export function run(container) {
	container.innerHTML = '<!--3--><main><p>0</p><button>inc</button></main>';
	const serverP = container.querySelector('p');
	const root = hydrateRoot(container, Counter);
	try {
		const adopted = container.querySelector('p') === serverP;
		const before = serverP.textContent;
		flushSync(() => container.querySelector('button').click());
		const after = serverP.textContent;
		return { adopted, before, after };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(childChunk)).toEqual({ adopted: true, before: '0', after: '1' });
		expect(
			['captureInitialDocumentSignals', 'parseNativeSignalManifest', 'decodeSignalValue'].filter(
				(name) => childRetained.has(name),
			),
		).toEqual([]);
	});

	it('omits warm-memo machinery in a useMemo-only app and drops passthrough list cleanup in client-only keyed lists', async () => {
		const { retained, chunk } = await buildApp(
			`import { createRoot, flushSync, useMemo, useState } from 'octane';
function App() @{
	const [n, setN] = useState(1);
	const items = useMemo(() => [n, n + 1], [n]);
	<div>
		<button onClick={() => setN((v) => v + 1)}>{'next'}</button>
		<ul>@for (const item of items; key item) { <li>{String(item) as string}</li> }</ul>
	</div>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		const before = container.querySelector('ul').textContent;
		flushSync(() => container.querySelector('button').click());
		const after = container.querySelector('ul').textContent;
		return { before, after };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(chunk)).toEqual({ before: '12', after: '23' });
		expect(
			['recordRealWarmMemo', 'adoptMemoEntry', 'removePassthroughItemRange'].filter((name) =>
				retained.has(name),
			),
		).toEqual([]);
	});

	it('omits ViewTransition scope, callback, relay, and transition-hook machinery until used', async () => {
		const { retained: leanRetained, chunk: leanChunk } = await buildApp(
			`import { createRoot, flushSync, startTransition, useState, ViewTransition } from 'octane';
function App() @{
	const [n, setN] = useState(0);
	<ViewTransition>
		<button onClick={() => startTransition(() => setN((v) => v + 1))}>{String(n) as string}</button>
	</ViewTransition>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		const before = container.textContent;
		flushSync(() => container.querySelector('button').click());
		const after = container.textContent;
		return { before, after };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(leanChunk)).toEqual({ before: '0', after: '1' });
		expect(
			[
				'vtPrepareScopeBoundary',
				'vtFireCallback',
				'ViewTransitionPseudoElement',
				'vtRelayOutermost',
				'addTransitionHookToBatch',
				'splitsTransitionCue',
				'renderTransitionFall',
			].filter((name) => leanRetained.has(name)),
		).toEqual([]);

		const { retained: fullRetained, chunk: fullChunk } = await buildApp(
			`import { createRoot, flushSync, useState, useTransition, ViewTransition } from 'octane';
function App() @{
	const [n, setN] = useState(0);
	const [isPending, start] = useTransition();
	<ViewTransition scope="element" onUpdate={() => {}} parentEnter="slide">
		<section>
			<button onClick={() => start(() => setN((v) => v + 1))}>{(isPending ? 'pending' : String(n)) as string}</button>
		</section>
	</ViewTransition>
}
export async function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		const scoped = container.querySelector('section')?.getAttribute('vt-scope');
		flushSync(() => container.querySelector('button').click());
		const pending = container.textContent;
		await Promise.resolve();
		flushSync(() => {});
		return { scoped, pending, settled: container.textContent };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(fullChunk)).toEqual({ scoped: 'element', pending: 'pending', settled: '1' });
		for (const name of [
			'vtPrepareScopeBoundary',
			'vtFireCallback',
			'ViewTransitionPseudoElement',
			'vtRelayOutermost',
			'addTransitionHookToBatch',
			'splitsTransitionCue',
			'renderTransitionFall',
		]) {
			expect(fullRetained.has(name), name).toBe(true);
		}
	});

	it('keeps falling-edge ordering for useFormStatus with plain startTransition', async () => {
		const { retained, chunk } = await buildApp(
			`import { createRoot, flushSync, startTransition, useFormStatus, useLayoutEffect, useState } from 'octane';
const log = [];
function Status() @{
	const { pending } = useFormStatus();
	useLayoutEffect(() => { log.push('status:' + pending); }, [pending]);
	<span>{(pending ? 'pending' : 'idle') as string}</span>
}
function App(props) @{
	const [n, setN] = useState(0);
	useLayoutEffect(() => { log.push('state:' + n); }, [n]);
	<form onSubmit={(e) => {
		e.preventDefault();
		startTransition(async () => {
			await props.gate;
			setN((v) => v + 1);
		});
	}}>
		<Status />
		<p>{String(n) as string}</p>
	</form>
}
export async function run(container) {
	let release;
	const gate = new Promise((r) => { release = r; });
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App, { gate }));
		log.length = 0;
		flushSync(() => container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
		const during = container.textContent;
		release();
		for (let i = 0; i < 20; i++) await Promise.resolve();
		flushSync(() => {});
		return { during, after: container.textContent, log: log.slice() };
	} finally {
		release();
		root.unmount();
	}
}`,
		);
		expect(await run(chunk)).toEqual({
			during: 'pending0',
			after: 'idle1',
			log: ['status:true', 'status:false', 'state:1'],
		});
		expect(retained.has('renderTransitionFall')).toBe(true);
		expect(retained.has('addTransitionHookToBatch')).toBe(false);
	});

	it('omits deferred Hydrate strategy and replay machinery in an independent-only Hydrate bundle', async () => {
		const { retained, chunk } = await buildApp(
			`import { flushSync, hydrateRoot } from 'octane';
import { __HydrateIndependent } from 'octane/internal/client';
function App() @{
	<main>
		<__HydrateIndependent __independent={{}} when={{ _t: 'visible' }} />
	</main>
}
export function run(container) {
	container.innerHTML = '<!--3--><main><!--[--><div data-octane-hydrate-id="o-0" data-octane-hydrate-when="visible" data-octane-hydrate-independent="" data-octane-hydrate-id-count="2"><span>island</span></div><!--]--></main>';
	const serverDiv = container.querySelector('div');
	const root = hydrateRoot(container, App);
	try {
		flushSync(() => {});
		return {
			adopted: container.querySelector('div') === serverDiv,
			text: serverDiv.textContent,
			countAttrRemoved: !serverDiv.hasAttribute('data-octane-hydrate-id-count'),
		};
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(chunk)).toEqual({ adopted: true, text: 'island', countAttrRemoved: true });
		expect(
			['createHydrateSlot', 'installHydrateBoundary', 'notifyHydrateBoundary'].filter((name) =>
				retained.has(name),
			),
		).toEqual([]);
	});

	it('omits derived signal graph and derived pending machinery in writable-only signal bundles', async () => {
		const { retained: writableRetained, chunk: writableChunk } = await buildApp(
			`import { createRoot, flushSync, startTransition } from 'octane';
import { signal$ } from 'octane/signals';
const count$ = signal$(0);
function App() @{
	<main>
		<span>{String(count$.get()) as string}</span>
	</main>
}
export async function run(container) {
	let release;
	const gate = new Promise((r) => { release = r; });
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		const before = container.textContent;
		startTransition(async () => {
			count$.set((v) => v + 10);
			await gate;
		});
		const duringTransition = container.textContent;
		flushSync(() => count$.set((v) => v + 1));
		const afterUrgent = container.textContent;
		release();
		for (let i = 0; i < 20; i++) await Promise.resolve();
		flushSync(() => {});
		return { before, duringTransition, afterUrgent, settled: container.textContent };
	} finally {
		release();
		root.unmount();
	}
}`,
		);
		expect(await run(writableChunk)).toEqual({
			before: '0',
			duringTransition: '0',
			afterUrgent: '1',
			settled: '11',
		});
		expect(
			PHASE2B_OPTIONAL_DECLARATIONS.map(({ name }) => name).filter((name) =>
				writableRetained.has(name),
			),
		).toEqual([]);

		const { retained: fullRetained, chunk: fullChunk } = await buildApp(
			`import { createRoot, flushSync, startTransition, useRef } from 'octane';
import { derived$, signal$ } from 'octane/signals';
const count$ = signal$(1);
const doubled$ = derived$(() => count$.get() * 2);
function App(props) @{
	const spanRef = useRef(null);
	props.onRef(spanRef);
	<main>
		<span ref={spanRef}>{String(doubled$.get()) as string}</span>
	</main>
}
export async function run(container) {
	let release;
	const gate = new Promise((r) => { release = r; });
	let seenRef;
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App, { onRef: (r) => { seenRef = r; } }));
		const before = container.textContent;
		startTransition(async () => {
			count$.set((v) => v + 2);
			await gate;
		});
		const duringTransition = container.textContent;
		release();
		for (let i = 0; i < 20; i++) await Promise.resolve();
		flushSync(() => {});
		return {
			before,
			duringTransition,
			settled: container.textContent,
			refConnected: seenRef?.current?.tagName === 'SPAN',
		};
	} finally {
		release();
		root.unmount();
	}
}`,
		);
		expect(await run(fullChunk)).toEqual({
			before: '2',
			duringTransition: '2',
			settled: '6',
			refConnected: true,
		});
		for (const { name } of PHASE2B_OPTIONAL_DECLARATIONS) {
			expect(fullRetained.has(name), name).toBe(true);
		}
	});

	it('drops dead recursive helpers, ref/effect Suspense walks, and unused tracking/ref-replay code until needed', async () => {
		const { retained: leanRetained, chunk: leanChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { signal$ } from 'octane/signals';
const count$ = signal$(0);
function App() @{
	@try {
		<button type="button" onClick={() => count$.set((v) => v + 1)}>{String(count$.get()) as string}</button>
	} @pending {
		<p>{'loading'}</p>
	}
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		const before = container.textContent;
		flushSync(() => container.querySelector('button').click());
		return { before, after: container.textContent };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(leanChunk)).toEqual({ before: '0', after: '1' });
		expect(
			['EFFECT_RECONNECT_CONTEXT', ...PHASE3A_OPTIONAL_DECLARATIONS.map(({ name }) => name)].filter(
				(name) => leanRetained.has(name),
			),
		).toEqual([]);

		// Signals rendered BEFORE the first ref attaches must still activate lazy
		// native-read ref tracking and Suspense hide/reveal effect+ref lifecycles.
		const { retained: activeRetained, chunk: activeChunk } = await buildApp(
			`import { createRoot, flushSync, use, useLayoutEffect } from 'octane';
import { createScope } from 'octane/signals';

const foreignScope = createScope({ scopeKey: 'phase3a-foreign' });
const localScope = createScope({ scopeKey: 'phase3a-local' });
const foreign$ = foreignScope.signal$('v', 10);
const derived$ = localScope.derived$('d', () => foreign$.get() * 2);

let resumePromise = null;
function Inner(props) @{
	if (resumePromise !== null) use(resumePromise);
	useLayoutEffect(() => {
		props.log.push('layout:' + derived$.get());
		return () => props.log.push('cleanup');
	}, [derived$.get()]);
	<span ref={props.onRef}>{String(derived$.get()) as string}</span>
}
function App(props) @{
	// Read signal BEFORE any element ref is created so ensureNativeReadDriver()
	// executes while REF_ATTACH_DRIVER is still null.
	const seen = derived$.get();
	<div>
		<em>{String(seen) as string}</em>
		@try {
			<Inner log={props.log} onRef={props.onRef} />
		} @pending {
			<p>{'pending'}</p>
		}
	</div>
}
export async function run(container) {
	const log = [];
	const onRef = (el) => {
		log.push(el ? 'ref:' + el.textContent : 'ref:null');
	};
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App, { log, onRef }));
		const span = container.querySelector('span');
		let resolve;
		resumePromise = new Promise((r) => { resolve = r; });
		flushSync(() => foreign$.set((v) => v + 10));
		const suspendedHidden = span.style.display === 'none' && container.querySelector('p')?.textContent === 'pending';
		resumePromise = null;
		resolve();
		await new Promise((r) => setTimeout(r, 150));
		flushSync(() => {});
		return {
			suspendedHidden,
			revealedVisible: span.style.display === '' && container.querySelector('p') === null,
			revealed: container.textContent,
			log: [...log],
		};
	} finally {
		root.unmount();
		localScope.dispose();
		foreignScope.dispose();
	}
}`,
		);
		expect(await run(activeChunk)).toEqual({
			suspendedHidden: true,
			revealedVisible: true,
			revealed: '4040',
			log: ['ref:20', 'layout:20', 'cleanup', 'ref:null', 'ref:40', 'layout:40'],
		});
		for (const name of [
			'EFFECT_RECONNECT_CONTEXT',
			'deactivateScope',
			'snapshotSubtreeEffectDeps',
			'restoreSubtreeEffectDeps',
			'discardSubtreeRefAttachesFrom',
			'placeCommitRefs',
			'createNativeReadRefTracker',
			'replayNativeUnpublishedRefs',
			'sameOwners',
			'addOwner',
		]) {
			expect(activeRetained.has(name), name).toBe(true);
		}
	});

	it('drops pending-world, early-values, seed, and suspension machinery in writable-only signal apps while preserving rollback and derived suspense', async () => {
		// 1. Lean writable-only signal app: no transitions, hydration, seeds, or suspense.
		// Still exercises stale-write rollback via ROOT_ROLLBACK without ROOT_SUSPENSE.
		const { retained: leanRetained, chunk: leanChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { signal$ } from 'octane/signals';
const count$ = signal$(0);
let renders = 0;
function Counter() @{
	renders++;
	const current = count$.get();
	<div>
		<span>{String(current) as string}</span>
		<button type="button" onClick={() => count$.set((v) => v + 1)}>{'inc'}</button>
	</div>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(Counter));
		const before = container.querySelector('span').textContent;
		flushSync(() => container.querySelector('button').click());
		const after = container.querySelector('span').textContent;
		return { before, after, renders };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(leanChunk)).toEqual({ before: '0', after: '1', renders: 2 });
		expect(
			PHASE3B_OPTIONAL_DECLARATIONS.map(({ name }) => name).filter((name) =>
				leanRetained.has(name),
			),
		).toEqual([]);

		// 2. Derived signal that suspends and retries in a createRoot app WITHOUT <Suspense>
		// or startTransition: must activate ROOT_SUSPENSE via installDerivedGraph while still
		// dropping pending.ts and early-values.ts.
		const { retained: derivedRetained, chunk: derivedChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { derived$, signal$ } from 'octane/signals';
const step$ = signal$(0);
let release = () => {};
const asyncValue$ = derived$(() => {
	const step = step$.get();
	if (step === 0) return 'initial';
	return new Promise((resolve) => {
		release = () => resolve('resolved:' + step);
	});
});
function View() @{
	<p>{String(asyncValue$.get()) as string}</p>
}
export async function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(View));
		const initial = container.textContent;
		flushSync(() => step$.set(1));
		const whilePending = container.textContent;
		release();
		await new Promise((r) => setTimeout(r, 100));
		flushSync(() => {});
		return { initial, whilePending, afterResolve: container.textContent };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(derivedChunk)).toEqual({
			initial: 'initial',
			whilePending: 'initial',
			afterResolve: 'resolved:1',
		});
		expect(derivedRetained.has('suspendRootRender')).toBe(true);
		expect(derivedRetained.has('retainSignalRetryScope')).toBe(true);
		for (const name of [
			'createPendingSignals',
			'promoteSlots',
			'PendingSlot',
			'readEarlySignalValue',
			'associateSignalOwnerDocument',
			'initialScopeSeed',
			'retainedScopeSeed',
			'consumeScopeSeed',
		]) {
			expect(derivedRetained.has(name), name).toBe(false);
		}

		// 3. Writable signal + startTransition where signal$ renders BEFORE startTransition runs:
		// must lazily activate pending.ts via pendingHostRegistered + factory.
		const { retained: transitionRetained, chunk: transitionChunk } = await buildApp(
			`import { createRoot, flushSync, startTransition } from 'octane';
import { signal$ } from 'octane/signals';
const count$ = signal$(1);
function View() @{
	<span>{String(count$.get()) as string}</span>
}
export async function run(container) {
	const root = createRoot(container);
	let release = () => {};
	const gate = new Promise((r) => { release = r; });
	try {
		flushSync(() => root.render(View));
		const before = container.textContent;
		startTransition(async () => {
			count$.set(2);
			await gate;
		});
		const during = container.textContent;
		release();
		for (let i = 0; i < 20; i++) await Promise.resolve();
		flushSync(() => {});
		return { before, during, after: container.textContent };
	} finally {
		release();
		root.unmount();
	}
}`,
		);
		expect(await run(transitionChunk)).toEqual({
			before: '1',
			during: '1',
			after: '2',
		});
		expect(transitionRetained.has('createPendingSignals')).toBe(true);
		expect(transitionRetained.has('promoteSlots')).toBe(true);
	});

	it('drops event delegation, focus restoration, discrete-event tables, and unused list/slot teardown until needed', async () => {
		// 1. Static event-free, slot-free, list-free app drops all 18 Phase 4A declarations.
		const { retained: staticRetained, chunk: staticChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function Hello(props) @{
	<main><h1>{props.title as string}</h1></main>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(Hello, { title: 'a' }));
		const before = container.textContent;
		flushSync(() => root.render(Hello, { title: 'b' }));
		return { before, after: container.textContent };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(staticChunk)).toEqual({ before: 'a', after: 'b' });
		expect(
			PHASE4A_OPTIONAL_DECLARATIONS.map(({ name }) => name).filter((name) =>
				staticRetained.has(name),
			),
		).toEqual([]);

		// 2. Late delegated event registration (root mounts BEFORE a component with onClick renders)
		// must attach listeners to already-registered roots via _delegationTargets.
		const { retained: lateEventRetained, chunk: lateEventChunk } = await buildApp(
			`import { createRoot, flushSync, useState } from 'octane';
function Clicker() @{
	const [n, setN] = useState(0);
	<button type="button" onClick={() => setN((v) => v + 1)}>{String(n) as string}</button>
}
function Shell(props) @{
	<div>
		@if (props.ready) {
			<Clicker />
		} @else {
			<span>{'idle'}</span>
		}
	</div>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(Shell, { ready: false }));
		const before = container.textContent;
		flushSync(() => root.render(Shell, { ready: true }));
		flushSync(() => container.querySelector('button').click());
		return { before, after: container.textContent };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(lateEventChunk)).toEqual({ before: 'idle', after: '1' });
		expect(lateEventRetained.has('dispatchDelegated')).toBe(true);
		expect(lateEventRetained.has('buildDelegatedPath')).toBe(true);
		expect(lateEventRetained.has('captureFocusSelection')).toBe(false);
		expect(lateEventRetained.has('DISCRETE_EVENTS')).toBe(false);

		// 3. Keyed @for reorder installs FOCUS_ENABLED and preserves input focus + selection.
		const { retained: focusRetained, chunk: focusChunk } = await buildApp(
			`import { createRoot, flushSync, useState } from 'octane';
function List() @{
	const [rows, setRows] = useState(['alpha', 'beta']);
	<div>
		<button type="button" onClick={() => setRows((r) => [...r].reverse())}>{'flip'}</button>
		@for (const id of rows; key id) {
			<input data-id={id} defaultValue={id} />
		}
	</div>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(List));
		const input = container.querySelector('input[data-id="beta"]');
		input.focus();
		input.setSelectionRange(1, 3);
		flushSync(() => container.querySelector('button').click());
		const order = [...container.querySelectorAll('input')].map((el) => el.getAttribute('data-id'));
		return {
			order,
			keptFocus: document.activeElement === input,
			selection: [input.selectionStart, input.selectionEnd],
		};
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(focusChunk)).toEqual({
			order: ['beta', 'alpha'],
			keptFocus: true,
			selection: [1, 3],
		});
		expect(focusRetained.has('captureFocusSelection')).toBe(true);
		expect(focusRetained.has('restoreFocusSelection')).toBe(true);
		expect(focusRetained.has('DISCRETE_EVENTS')).toBe(false);

		// 4. useSyncExternalStore installs STORE_SYNC_ENABLED and retains DISCRETE_EVENTS.
		const { retained: storeRetained, chunk: storeChunk } = await buildApp(
			`import { createRoot, flushSync, useState, useSyncExternalStore } from 'octane';
let value = 0;
const listeners = new Set();
const subscribe = (fn) => {
	listeners.add(fn);
	return () => listeners.delete(fn);
};
const setStore = (next) => {
	value = next;
	for (const fn of listeners) fn();
};
function StoreView() @{
	const v = useSyncExternalStore(subscribe, () => value);
	<span>{String(v) as string}</span>
}
function Host() @{
	const [show, setShow] = useState(false);
	<div>
		<button type="button" onClick={() => setShow(true)}>{'mount'}</button>
		@if (show) {
			<StoreView />
		}
	</div>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(Host));
		// Discrete click mounts StoreView: commit-time store sync subscribes before passive flush.
		flushSync(() => container.querySelector('button').click());
		const mounted = container.querySelector('span').textContent;
		const subscribedImmediately = listeners.size === 1;
		flushSync(() => setStore(1));
		return { mounted, subscribedImmediately, after: container.querySelector('span').textContent };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(storeChunk)).toEqual({
			mounted: '0',
			subscribedImmediately: true,
			after: '1',
		});
		expect(storeRetained.has('DISCRETE_EVENTS')).toBe(true);
	});

	it('drops event propagation helpers, LiteBlockImpl, catch/teardown handlers, hook-cell rollback, slot rehoming, staged bags, and commit-work slow paths until needed', async () => {
		// 1. Static client app drops all 17 Phase 4B declarations.
		const { retained: staticRetained, chunk: staticChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function Hello() @{
	<main><h1>{'hello'}</h1></main>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(Hello));
		return container.textContent;
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(staticChunk)).toBe('hello');
		expect(
			PHASE4B_OPTIONAL_DECLARATIONS.map(({ name }) => name).filter((name) =>
				staticRetained.has(name),
			),
		).toEqual([]);

		// 2. Static hydrateRoot app also drops all 17 Phase 4B declarations (including commitEffects slow path).
		const { retained: hydrateRetained, chunk: hydrateChunk } = await buildApp(
			`import { hydrateRoot, flushSync } from 'octane';
function Hello() @{
	<main><h1>{'hydrated'}</h1></main>
}
export function run(container) {
	container.innerHTML = '<main><h1>hydrated</h1></main>';
	const root = hydrateRoot(container, Hello);
	try {
		flushSync(() => {});
		return container.textContent;
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(hydrateChunk)).toBe('hydrated');
		expect(
			PHASE4B_OPTIONAL_DECLARATIONS.map(({ name }) => name).filter((name) =>
				hydrateRetained.has(name),
			),
		).toEqual([]);

		// 3. @try/@catch catches both render errors and unmount/teardown cleanup throws,
		// and rolls back render-phase useState updates on throw.
		const { retained: catchRetained, chunk: catchChunk } = await buildApp(
			`import { createRoot, flushSync, useState, useLayoutEffect } from 'octane';
function Bomb(props) @{
	const [n, setN] = useState(0);
	useLayoutEffect(() => {
		return () => {
			if (props.throwCleanup) throw new Error('cleanup-boom');
		};
	}, [props.throwCleanup]);
	if (props.throwRender) {
		setN(99);
		throw new Error('render-boom');
	}
	<span>{String(n) as string}</span>
}
function App(props) @{
	<div>
		@try {
			@if (props.show) {
				<Bomb throwRender={props.throwRender} throwCleanup={props.throwCleanup} />
			} @else {
				<em>{'gone'}</em>
			}
		} @catch (err) {
			<p>{(err as Error).message}</p>
		}
	</div>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App, { show: true, throwRender: false, throwCleanup: true }));
		const mounted = container.textContent;
		// Hide Bomb: its cleanup throws and must be caught by @catch via resolveTeardownHandler.
		flushSync(() => root.render(App, { show: false, throwRender: false, throwCleanup: true }));
		const afterCleanup = container.textContent;
		// Fresh root exercising render-phase setState rollback + @catch.
		const r2 = createRoot(document.createElement('div'));
		const c2 = document.createElement('div');
		const r3 = createRoot(c2);
		try {
			flushSync(() => r3.render(App, { show: true, throwRender: true, throwCleanup: false }));
			return { mounted, afterCleanup, afterRenderError: c2.textContent };
		} finally {
			r2.unmount();
			r3.unmount();
		}
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(catchChunk)).toEqual({
			mounted: '0',
			afterCleanup: 'cleanup-boom',
			afterRenderError: 'render-boom',
		});
		expect(catchRetained.has('findTryHandler')).toBe(true);
		expect(catchRetained.has('resolveTeardownHandler')).toBe(true);
		expect(catchRetained.has('discardHookFolds')).toBe(true);
		expect(catchRetained.has('commitHookCells')).toBe(true);

		// 4. Delegated stopPropagation, lite @if branches, and dynamic binding bags work end-to-end.
		const { retained: interactiveRetained, chunk: interactiveChunk } = await buildApp(
			`import { createRoot, flushSync, useState } from 'octane';
function App() @{
	const [label, setLabel] = useState('a');
	const [alt, setAlt] = useState(false);
	const [outerClicks, setOuterClicks] = useState(0);
	<div onClick={() => setOuterClicks((n) => n + 1)}>
		<button
			type="button"
			onClick={(e) => {
				e.stopPropagation();
				setLabel('b');
				setAlt((v) => !v);
			}}
		>
			{label as string}
		</button>
		@if (alt) {
			<strong>{'alt'}</strong>
		} @else {
			<span>{'base'}</span>
		}
		<i>{String(outerClicks) as string}</i>
	</div>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		const before = container.textContent;
		flushSync(() => container.querySelector('button').click());
		return { before, after: container.textContent };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(interactiveChunk)).toEqual({ before: 'abase0', after: 'balt0' });
		expect(interactiveRetained.has('stopDelegatedPropagation')).toBe(true);
		expect(interactiveRetained.has('commitQueuedBag')).toBe(true);
		expect(interactiveRetained.has('findTryHandler')).toBe(false);
		expect(interactiveRetained.has('resolveTeardownHandler')).toBe(false);
	});

	it('splits layout vs passive effect drivers, drops unused commit sub-queues, and omits capture/portal/bundle event paths until used', async () => {
		// 1. Layout-only app with plain function click handler drops passive/post-paint,
		// commit-action/effect-event/store-sync, capture, portal-event, and handler-bundle paths.
		const { retained: layoutRetained, chunk: layoutChunk } = await buildApp(
			`import { createRoot, flushSync, useLayoutEffect, useState } from 'octane';
const log = [];
function App() @{
	const [n, setN] = useState(0);
	useLayoutEffect(() => {
		log.push('layout:' + n);
		return () => log.push('cleanup:' + n);
	}, [n]);
	const inc = () => setN((v) => v + 1);
	<button type="button" onClick={inc}>{String(n) as string}</button>
}
export function run(container) {
	log.length = 0;
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		flushSync(() => container.querySelector('button').click());
		const text = container.textContent;
		root.unmount();
		return { text, log: [...log] };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(layoutChunk)).toEqual({
			text: '1',
			log: ['layout:0', 'cleanup:0', 'layout:1', 'cleanup:1'],
		});
		expect(layoutRetained.has('drainRegisteredMutationEffects')).toBe(true);
		expect(layoutRetained.has('runRegisteredLayoutEffects')).toBe(true);
		for (const name of [
			'drainRegisteredPassivePhase',
			'drainRegisteredPassiveUnmounts',
			'scheduleRegisteredPassiveFlush',
			'flushPassivePostPaint',
			'schedulePostPaint',
			'drainPostPaint',
			'cancelPostPaint',
			'initPostAfterPaint',
			'drainEffectEventCommitActions',
			'drainQueuedEffectEventUpdates',
			'drainQueuedStoreSyncs',
			'stopImmediateNativePropagation',
			'prepareRegisteredPortalEventOwners',
			'PORTAL_EVENT_PATH_LENGTH',
			'_delegatedCapture',
			'runCaptureDispatch',
			'finishCaptureDispatch',
			'isHandlerBundle',
		]) {
			expect(layoutRetained.has(name), `layout-only app should drop ${name}`).toBe(false);
		}

		// 2. Passive-only app drops mutation/layout drains and unused event paths while
		// still running useEffect setup + cleanup.
		const { retained: passiveRetained, chunk: passiveChunk } = await buildApp(
			`import { createRoot, flushSync, useEffect, useState } from 'octane';
import { drainPassiveEffects } from 'octane/internal/client';
const log = [];
function App() @{
	const [n, setN] = useState(0);
	useEffect(() => {
		log.push('passive:' + n);
		return () => log.push('cleanup:' + n);
	}, [n]);
	const inc = () => setN((v) => v + 1);
	<button type="button" onClick={inc}>{String(n) as string}</button>
}
export function run(container) {
	log.length = 0;
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		drainPassiveEffects();
		flushSync(() => container.querySelector('button').click());
		drainPassiveEffects();
		const text = container.textContent;
		root.unmount();
		return { text, log: [...log] };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(passiveChunk)).toEqual({
			text: '1',
			log: ['passive:0', 'cleanup:0', 'passive:1', 'cleanup:1'],
		});
		expect(passiveRetained.has('drainRegisteredPassivePhase')).toBe(true);
		expect(passiveRetained.has('drainRegisteredPassiveUnmounts')).toBe(true);
		expect(passiveRetained.has('scheduleRegisteredPassiveFlush')).toBe(true);
		for (const name of [
			'drainRegisteredMutationEffects',
			'runRegisteredLayoutEffects',
			'drainEffectEventCommitActions',
			'drainQueuedEffectEventUpdates',
			'drainQueuedStoreSyncs',
			'stopImmediateNativePropagation',
			'prepareRegisteredPortalEventOwners',
			'PORTAL_EVENT_PATH_LENGTH',
			'_delegatedCapture',
			'runCaptureDispatch',
			'finishCaptureDispatch',
			'isHandlerBundle',
		]) {
			expect(passiveRetained.has(name), `passive-only app should drop ${name}`).toBe(false);
		}

		// 3. App using capture, portals, lifted handler bundles, and useEffectEvent retains
		// those paths and preserves full React semantics.
		const { retained: fullRetained, chunk: fullChunk } = await buildApp(
			`import { createPortal, createRoot, flushSync, useEffectEvent, useLayoutEffect, useState } from 'octane';
const trace = [];
function App(props) @{
	const [count, setCount] = useState(0);
	const readCount = useEffectEvent(() => count);
	useLayoutEffect(() => {
		trace.push('ev:' + readCount());
	}, [props.tick]);
	const handleBump = (n) => {
		props.onBump(n);
		setCount((c) => c + 1);
	};
	<div
		onClickCapture={() => trace.push('capture')}
		onClick={() => trace.push('bubble')}
	>
		<button id="bump" type="button" onClick={() => handleBump(count)}>
			{String(count) as string}
		</button>
		{createPortal(
			<button id="portal-btn" type="button" onClick={() => trace.push('portal:' + count)}>
				{'portal'}
			</button>,
			props.portalHost,
		)}
	</div>
}
export function run(container) {
	trace.length = 0;
	const portalHost = document.createElement('div');
	document.body.appendChild(portalHost);
	const root = createRoot(container);
	try {
		const onBump = (n) => trace.push('bump:' + n);
		flushSync(() => root.render(App, { tick: 0, portalHost, onBump }));
		flushSync(() => container.querySelector('#bump').click());
		flushSync(() => root.render(App, { tick: 1, portalHost, onBump }));
		flushSync(() => portalHost.querySelector('#portal-btn').click());
		return [...trace];
	} finally {
		root.unmount();
		portalHost.remove();
	}
}`,
		);
		expect(await run(fullChunk)).toEqual([
			'ev:0',
			'capture',
			'bump:0',
			'bubble',
			'ev:1',
			'capture',
			'portal:1',
			'bubble',
		]);
		expect(fullRetained.has('runCaptureDispatch')).toBe(true);
		expect(fullRetained.has('stopImmediateNativePropagation')).toBe(true);
		expect(fullRetained.has('prepareRegisteredPortalEventOwners')).toBe(true);
		expect(fullRetained.has('isHandlerBundle')).toBe(true);
		expect(fullRetained.has('drainQueuedEffectEventUpdates')).toBe(true);
	});

	it('uses static restore/submit event flags and drops unused form syncs, transition helpers, and fragment/passive bookkeeping until needed', async () => {
		// 1. Controlled text input drops dynamic event-names tables, capture/select/sync
		// machinery, transition helpers, fragment reapply, and passive bookkeeping while
		// still clamping rejected user edits back to the controlled value.
		const { retained: textRetained, chunk: textChunk } = await buildApp(
			`import { createRoot, flushSync, useState } from 'octane';
function App() @{
	const [val, setVal] = useState('fixed');
	<input
		type="text"
		value={val}
		onInput={(e) => {
			if (e.currentTarget.value.startsWith('ok:')) setVal(e.currentTarget.value);
		}}
	/>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		const input = container.querySelector('input');
		input.value = 'rejected';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		const clamped = input.value;
		input.value = 'ok:yes';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		return { clamped, accepted: input.value };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(textChunk)).toEqual({ clamped: 'fixed', accepted: 'ok:yes' });
		for (const name of [
			'delegatedEventFlags',
			'DISCRETE_EVENTS',
			'delegateEvents',
			'_delegatedCapture',
			'drainQueuedControlledSyncs',
			'projectSelectValue',
			'clearFlushedTransitions',
			'canInheritAsyncAction',
			'reapplyFragmentBindings',
			'settleNestedUpdateChain',
			'countPassiveUpdate',
		]) {
			expect(textRetained.has(name), `controlled text input should drop ${name}`).toBe(false);
		}

		// 2. autoFocus-only app focuses on mount via drainQueuedControlledSyncs while
		// dropping select projection (projectSelectValue) and controlled restore rethrow.
		const { retained: afRetained, chunk: afChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function App() @{
	<button id="af" type="button" autoFocus>{'focus'}</button>
}
export function run(container) {
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		return document.activeElement === container.querySelector('#af');
	} finally {
		root.unmount();
		container.remove();
	}
}`,
		);
		expect(await run(afChunk)).toBe(true);
		expect(afRetained.has('drainQueuedControlledSyncs')).toBe(true);
		expect(afRetained.has('projectSelectValue')).toBe(false);
		expect(afRetained.has('rethrowAfterControlledRestore')).toBe(false);

		// 3. Function form action uses static submit flags (drops delegatedEventFlags &
		// DISCRETE_EVENTS), and checkbox + select + Fragment ref + startTransition work end-to-end.
		const { retained: formRetained, chunk: formChunk } = await buildApp(
			`import { Fragment, createRoot, flushSync, startTransition, useState } from 'octane';
let submitted = null;
function App() @{
	const [checked, setChecked] = useState(false);
	const [choice, setChoice] = useState('b');
	const [label, setLabel] = useState('initial');
	const fragRef = { current: null };
	<form action={(fd) => { submitted = fd.get('choice'); }}>
		<Fragment ref={fragRef}>
			<input id="cb" type="checkbox" checked={checked} onChange={(e) => setChecked(e.currentTarget.checked)} />
			<select id="sel" name="choice" value={choice} onChange={(e) => setChoice(e.currentTarget.value)}>
				<option value="a">{'A'}</option>
				<option value="b">{'B'}</option>
			</select>
			<button id="tr" type="button" onClick={() => startTransition(() => setLabel('transitioned'))}>
				{label as string}
			</button>
		</Fragment>
	</form>
}
export async function run(container) {
	submitted = null;
	document.body.appendChild(container);
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		const sel = container.querySelector('#sel');
		const cb = container.querySelector('#cb');
		const initialSel = sel.value;
		cb.click();
		flushSync(() => {});
		container.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
		flushSync(() => container.querySelector('#tr').click());
		for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
		flushSync(() => {});
		return {
			initialSel,
			checked: cb.checked,
			submitted,
			label: container.querySelector('#tr').textContent,
		};
	} finally {
		root.unmount();
		container.remove();
	}
}`,
		);
		expect(await run(formChunk)).toEqual({
			initialSel: 'b',
			checked: true,
			submitted: 'b',
			label: 'transitioned',
		});
		expect(formRetained.has('delegatedEventFlags')).toBe(false);
		expect(formRetained.has('DISCRETE_EVENTS')).toBe(false);
		expect(formRetained.has('projectSelectValue')).toBe(true);
		expect(formRetained.has('reapplyFragmentBindings')).toBe(true);
		expect(formRetained.has('clearFlushedTransitions')).toBe(true);
	});

	it('decouples plain root options from signal owners and double-keys slot-only hydration helpers', async () => {
		// 1. Signal-free app with plain root options ({ onUncaughtError, onCaughtError, identifierPrefix })
		// keeps error callbacks and identifierPrefix while dropping signal-owner machinery.
		const { retained: plainErrRetained, chunk: plainErrChunk } = await buildApp(
			`import { createRoot, ErrorBoundary, flushSync, useId } from 'octane';
function Boom() @{
	throw new Error('boom-caught');
}
function App() @{
	const id = useId();
	<div>
		<span id="uid">{id as string}</span>
		<ErrorBoundary fallback={(err) => <p id="fb">{(err as Error).message as string}</p>}>
			<Boom />
		</ErrorBoundary>
	</div>
}
function Crash() @{
	throw new Error('boom-uncaught');
}
export function run(container) {
	const caught = [];
	const uncaught = [];
	const hostA = container.appendChild(document.createElement('section'));
	const hostB = container.appendChild(document.createElement('section'));
	const rootA = createRoot(hostA, {
		identifierPrefix: 'app-',
		onCaughtError: (err) => caught.push(err.message),
	});
	const rootB = createRoot(hostB, {
		onUncaughtError: (err) => uncaught.push(err.message),
	});
	try {
		flushSync(() => rootA.render(App));
		flushSync(() => rootB.render(Crash));
		return {
			uid: hostA.querySelector('#uid').textContent,
			fb: hostA.querySelector('#fb').textContent,
			caught,
			uncaught,
		};
	} finally {
		rootA.unmount();
		rootB.unmount();
		hostA.remove();
		hostB.remove();
	}
}`,
		);
		const plainErrResult = (await run(plainErrChunk)) as {
			uid: string;
			fb: string;
			caught: string[];
			uncaught: string[];
		};
		expect(plainErrResult.uid).toContain('app-');
		expect(plainErrResult.fb).toBe('boom-caught');
		expect(plainErrResult.caught).toEqual(['boom-caught']);
		expect(plainErrResult.uncaught).toEqual(['boom-uncaught']);
		for (const name of [
			'scopeSignalOwner',
			'resolveSignalInstanceKey',
			'stampSignalInstanceKey',
			'retainSignalRetryScope',
			'pruneSignalRetryVisit',
			'trackSignalRetryListKeys',
		]) {
			expect(plainErrRetained.has(name), `plain-options app should drop ${name}`).toBe(false);
		}

		// 2. Simple slot-free hydrating app with plain options drops slot hydration, list
		// marker helpers, signal owners, and presentation hydration driver.
		const { retained: hydSimpleRetained, chunk: hydSimpleChunk } = await buildApp(
			`import { flushSync, hydrateRoot } from 'octane';
function Simple(props) @{
	<main id="s">{props.value as string}</main>
}
export function run(container) {
	const recoverable = [];
	container.innerHTML = '<!--3--><main id="s">server</main>';
	const first = container.firstElementChild;
	const root = hydrateRoot(container, Simple, { value: 'server' }, {
		identifierPrefix: 'ssr-',
		onRecoverableError: (err) => recoverable.push(err),
	});
	try {
		const adopted = container.firstElementChild === first;
		flushSync(() => root.render(Simple, { value: 'client' }));
		return { adopted, text: container.textContent, recoverable: recoverable.length };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(hydSimpleChunk)).toEqual({
			adopted: true,
			text: 'client',
			recoverable: 0,
		});
		for (const name of [
			'createHydrationSlots',
			'cursorIn',
			'ssrForMarkerState',
			'scopeSignalOwner',
			'stampSignalInstanceKey',
			'installPresentationHydrationDriver',
		]) {
			expect(hydSimpleRetained.has(name), `slot-free hydrating app should drop ${name}`).toBe(
				false,
			);
		}

		// 3. Hydrating app with @for and explicit signalOwner retains slot hydration,
		// ssrForMarkerState, and scopeSignalOwner, and preserves runtime semantics.
		const { retained: hydFullRetained, chunk: hydFullChunk } = await buildApp(
			`import { flushSync, hydrateRoot } from 'octane';
import { currentSignalOwner } from 'octane/signals';
function ListApp(props) @{
	const key = currentSignalOwner()?.scopeKey ?? 'none';
	<ul>
		@for (const item of props.items; key item) {
			<li>{(key + ':' + item) as string}</li>
		}
	</ul>
}
export function run(container) {
	container.innerHTML =
		'<!--3--><ul><!--[f1--><li>owned:a</li><li>owned:b</li><!--]--></ul>';
	const firstLi = container.querySelector('li');
	const root = hydrateRoot(
		container,
		ListApp,
		{ items: ['a', 'b'] },
		{ signalOwner: { scopeKey: 'owned' } },
	);
	try {
		const adopted = container.querySelector('li') === firstLi;
		flushSync(() => root.render(ListApp, { items: ['b', 'a'] }));
		return {
			adopted,
			texts: Array.from(container.querySelectorAll('li'), (n) => n.textContent),
		};
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(hydFullChunk)).toEqual({
			adopted: true,
			texts: ['owned:b', 'owned:a'],
		});
		expect(hydFullRetained.has('createHydrationSlots')).toBe(true);
		expect(hydFullRetained.has('ssrForMarkerState')).toBe(true);
		expect(hydFullRetained.has('scopeSignalOwner')).toBe(true);
	});

	it('drops offscreen capture from plain hydrating roots, descriptor/generic root fallback from void roots, and suspense/list retry checks from non-suspending bundles', async () => {
		// 1. Plain hydrating void root without effects/refs/signals/boundaries drops
		// CAPTURE_DRIVER, element descriptors, and generic root renderable fallback
		// while preserving adoption, mismatch fallback, and root updates.
		const { retained: hydLeanRetained, chunk: hydLeanChunk } = await buildApp(
			`import { flushSync, hydrateRoot } from 'octane';
function View(props) @{
	<main id="v">{props.label as string}</main>
}
export function run(container) {
	const hostA = container.appendChild(document.createElement('div'));
	const hostB = container.appendChild(document.createElement('div'));
	hostA.innerHTML = '<!--3--><main id="v">server</main>';
	hostB.innerHTML = '<!--3--><section id="wrong">stale</section>';
	const serverMain = hostA.firstElementChild;
	const recoverable = [];
	const rootA = hydrateRoot(hostA, View, { label: 'server' });
	const rootB = hydrateRoot(
		hostB,
		View,
		{ label: 'fallback' },
		{ onRecoverableError: (err) => recoverable.push(Boolean(err)) },
	);
	try {
		const adopted = hostA.firstElementChild === serverMain;
		flushSync(() => rootA.render(View, { label: 'updated' }));
		return {
			adopted,
			aText: hostA.textContent,
			bText: hostB.textContent,
			bTag: hostB.firstElementChild?.tagName,
		};
	} finally {
		rootA.unmount();
		rootB.unmount();
		hostA.remove();
		hostB.remove();
	}
}`,
		);
		expect(await run(hydLeanChunk)).toEqual({
			adopted: true,
			aText: 'updated',
			bText: 'fallback',
			bTag: 'MAIN',
		});
		for (const name of [
			'createRootOffscreenCapture',
			'spliceOffscreenCapture',
			'discardOffscreenCapture',
			'isElementDescriptor',
			'ROOT_RENDERABLE_BODY',
			'EMPTY_ROOT_BODY',
			'trackSignalRetryListKeys',
		]) {
			expect(hydLeanRetained.has(name), `plain hydrating void root should drop ${name}`).toBe(
				false,
			);
		}

		// 2. Hydrating root WITH useLayoutEffect lazily installs capture via
		// installCommitWork so an aborted mismatch attempt never leaks its effect.
		const { retained: hydEffectRetained, chunk: hydEffectChunk } = await buildApp(
			`import { flushSync, hydrateRoot, useLayoutEffect } from 'octane';
const events = [];
function EffectView(props) @{
	useLayoutEffect(() => {
		events.push('mount:' + props.label);
		return () => events.push('unmount:' + props.label);
	}, [props.label]);
	<main>{props.label as string}</main>
}
export function run(container) {
	container.innerHTML = '<!--3--><section>wrong</section>';
	const root = hydrateRoot(container, EffectView, { label: 'ok' }, { onRecoverableError() {} });
	try {
		flushSync(() => {});
		const mounted = [...events];
		const text = container.textContent;
		root.unmount();
		return { mounted, afterUnmount: [...events], text };
	} catch (e) {
		root.unmount();
		throw e;
	}
}`,
		);
		expect(await run(hydEffectChunk)).toEqual({
			mounted: ['mount:ok'],
			afterUnmount: ['mount:ok', 'unmount:ok'],
			text: 'ok',
		});
		expect(hydEffectRetained.has('spliceOffscreenCapture')).toBe(true);

		// 3. Generic createRoot rendering a primitive/host descriptor retains
		// ROOT_RENDERABLE_BODY and renders cleanly, whereas an ErrorBoundary + @for
		// void root drops isSuspenseException, ROOT_RENDERABLE_BODY, and
		// trackSignalRetryListKeys.
		const { retained: genericRetained, chunk: genericChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render('hello-root'));
		const first = container.textContent;
		flushSync(() => root.render(null));
		return { first, cleared: container.textContent };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(genericChunk)).toEqual({ first: 'hello-root', cleared: '' });
		expect(genericRetained.has('ROOT_RENDERABLE_BODY')).toBe(true);

		const { retained: errListRetained, chunk: errListChunk } = await buildApp(
			`import { createRoot, ErrorBoundary, flushSync, useState } from 'octane';
function Row(props) @{
	if (props.id === 'bad') throw new Error('row-boom');
	<li>{props.id as string}</li>
}
function List() @{
	const [ids, setIds] = useState(['a', 'b']);
	<div>
		<button onClick={() => setIds(['b', 'bad'])}>{'go'}</button>
		<ErrorBoundary fallback={(e) => <p>{('caught:' + e.message) as string}</p>}>
			<ul>
				@for (const id of ids; key id) {
					<Row id={id} />
				}
			</ul>
		</ErrorBoundary>
	</div>
}
export function run(container) {
	const root = createRoot(container, { onCaughtError() {} });
	try {
		flushSync(() => root.render(List));
		const before = Array.from(container.querySelectorAll('li'), (n) => n.textContent);
		flushSync(() => container.querySelector('button').click());
		return { before, after: container.querySelector('p')?.textContent };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(errListChunk)).toEqual({ before: ['a', 'b'], after: 'caught:row-boom' });
		for (const name of [
			'isSuspenseException',
			'ROOT_RENDERABLE_BODY',
			'EMPTY_ROOT_BODY',
			'trackSignalRetryListKeys',
		]) {
			expect(errListRetained.has(name), `ErrorBoundary+@for void root should drop ${name}`).toBe(
				false,
			);
		}

		// 4. Non-suspending component whose child props trigger compiler-emitted
		// registerWarmPlan must neither push into ACTIVE_WARM_PLANS nor retain it.
		const { retained: warmFreeRetained, chunk: warmFreeChunk } = await buildApp(
			`import { createRoot, flushSync, useState } from 'octane';
function makeItems(n) { return ['item-' + n]; }
function Child(props) @{
	<span>{props.items[0] as string}</span>
}
function Wrapper(props) @{
	<Child items={makeItems(props.n)} />
}
function App() @{
	const [n, setN] = useState(1);
	const [open, setOpen] = useState(true);
	<div>
		<button id="toggle" onClick={() => setOpen((v) => !v)}>{'toggle'}</button>
		<button id="inc" onClick={() => setN((v) => v + 1)}>{'inc'}</button>
		@if (open) { <Wrapper n={n} /> }
	</div>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		const first = container.querySelector('span')?.textContent;
		flushSync(() => container.querySelector('#toggle').click());
		const closed = container.querySelector('span');
		flushSync(() => container.querySelector('#inc').click());
		flushSync(() => container.querySelector('#toggle').click());
		return { first, closed: closed === null, reopened: container.querySelector('span')?.textContent };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(warmFreeChunk)).toEqual({
			first: 'item-1',
			closed: true,
			reopened: 'item-2',
		});
		expect(warmFreeRetained.has('ACTIVE_WARM_PLANS')).toBe(false);
		expect(warmFreeRetained.has('recordRealWarmMemo')).toBe(false);
	});

	it('splits native-read publications, witnesses, invocation lookup, and cold ScopedNode accessors, and gates frontierRootMount and capture restore', async () => {
		// A transition renders in host tasks and passive effects flush after
		// paint, so on a loaded runner either can land after any fixed sleep.
		// Fixtures poll for the state they assert; a regression still fails at
		// the deadline.
		const UNTIL = `async function until(done) {
	const deadline = performance.now() + 2000;
	while (!done() && performance.now() < deadline) await new Promise((r) => setTimeout(r, 10));
}`;
		// 1. A module-signal counter (no effects, refs, derived$, query$, memo
		// witnesses, Suspense, or transitions) drops publication tracking, witness
		// collection, declaration-invocation lookup, Descriptor same-capture, cold
		// ScopedNode helpers, and frontierRootMount while keeping reactive updates live.
		const { retained: signalOnlyRetained, chunk: signalOnlyChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { signal$ } from 'octane/signals';
const count$ = signal$(1);
function Counter() @{
	<button onClick={() => count$.set(count$.get() + 1)}>{String(count$.get()) as string}</button>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(Counter));
		const before = container.textContent;
		flushSync(() => container.querySelector('button').click());
		return { before, after: container.textContent };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(signalOnlyChunk)).toEqual({ before: '1', after: '2' });
		for (const name of [
			'frontierRootMount',
			'createNativeReadPublications',
			'nativeReadInvocation',
			'nativeReadEnclosingInvocation',
			'attachClientNativeReadWitnesses',
			'attachNativeReadWitnesses',
			'installDescriptorSameCapture',
			'setNodeQueuedAt',
			'getNodeWakeup',
			'setNodeWakeup',
			'setNodeInvalidateAttempt',
			'setNodeRetryRequest',
		]) {
			expect(signalOnlyRetained.has(name), `signal$-only app should drop ${name}`).toBe(false);
		}

		// 2. A signal app with derived$, useMemo witness, useEffect, and useRef
		// retains and exercises publications, witnesses, same-capture, and
		// declaration-invocation lookup end to end.
		const { retained: fullSignalRetained, chunk: fullSignalChunk } = await buildApp(
			`import { createRoot, flushSync, useEffect, useMemo, useRef, useState } from 'octane';
import { derived$, signal$ } from 'octane/signals';
const events = [];
${UNTIL}
function FullSignal() @{
	const [factor, setFactor] = useState(2);
	const count$ = signal$(3);
	const scaled$ = derived$(() => count$.get() * factor);
	const label = useMemo(() => 'v=' + scaled$.get());
	const ref = useRef(null);
	useEffect(() => {
		events.push('effect:' + (ref.current?.tagName ?? 'none') + ':' + label);
		return () => events.push('cleanup:' + label);
	}, [label]);
	<div>
		<span ref={ref}>{label as string}</span>
		<button id="sig" onClick={() => count$.set(count$.get() + 1)}>{'sig'}</button>
		<button id="fac" onClick={() => setFactor((v) => v + 1)}>{'fac'}</button>
	</div>
}
export async function run(container) {
	events.length = 0;
	const root = createRoot(container);
	try {
		flushSync(() => root.render(FullSignal));
		await Promise.resolve();
		const first = container.querySelector('span')?.textContent;
		flushSync(() => container.querySelector('#sig').click());
		await Promise.resolve();
		const second = container.querySelector('span')?.textContent;
		flushSync(() => container.querySelector('#fac').click());
		// Passive effects flush after paint: wait for the shown label's effect.
		await until(() => events.at(-1) === 'effect:SPAN:' + container.querySelector('span')?.textContent);
		const third = container.querySelector('span')?.textContent;
		return { first, second, third, events: [...events] };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(fullSignalChunk)).toEqual({
			first: 'v=6',
			second: 'v=8',
			third: 'v=12',
			events: [
				'effect:SPAN:v=6',
				'cleanup:v=6',
				'effect:SPAN:v=8',
				'cleanup:v=8',
				'effect:SPAN:v=12',
			],
		});
		for (const name of [
			'createNativeReadPublications',
			'attachNativeReadWitnesses',
			'installDescriptorSameCapture',
			'nativeReadInvocation',
		]) {
			expect(fullSignalRetained.has(name), `full signal app should retain ${name}`).toBe(true);
		}

		// 3. A capture-handler app without controlled inputs runs capture+bubble in
		// order while dropping finishCaptureDispatch; a transition initial mount
		// retains frontierRootMount and commits its root cleanly.
		const { retained: captureRetained, chunk: captureChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
const order = [];
function App() @{
	<div onClickCapture={() => order.push('capture')} onClick={() => order.push('bubble')}>
		<button>{'tap'}</button>
	</div>
}
export function run(container) {
	order.length = 0;
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		container.querySelector('button').click();
		return [...order];
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(captureChunk)).toEqual(['capture', 'bubble']);
		expect(captureRetained.has('finishCaptureDispatch')).toBe(false);
		expect(captureRetained.has('frontierRootMount')).toBe(false);

		const { retained: transitionRetained, chunk: transitionChunk } = await buildApp(
			`import { createRoot, startTransition } from 'octane';
function App() @{
	<p>{'transition-root'}</p>
}
${UNTIL}
export async function run(container) {
	const root = createRoot(container);
	try {
		startTransition(() => root.render(App));
		await until(() => container.textContent !== '');
		return container.textContent;
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(transitionChunk)).toBe('transition-root');
		expect(transitionRetained.has('frontierRootMount')).toBe(true);

		// 4. Writable-only signal$ (derivedRefresh === null) inside startTransition
		// releases pending ScopedNode shadows without corrupting the observer queue,
		// and preserves root native publication tracking across a render before
		// COMMIT_WORK activates.
		const { chunk: pendingWritableChunk } = await buildApp(
			`import { createRoot, flushSync, startTransition, useEffect, useState } from 'octane';
import { signal$ } from 'octane/signals';
const count$ = signal$(1);
const log = [];
let lateRenders = 0;
${UNTIL}
function LateEffect() @{
	const rev = ++lateRenders;
	useEffect(() => {
		log.push('effect:' + rev);
	}, []);
	<em>{'late'}</em>
}
function Toggle() @{
	const [show, setShow] = useState(false);
	<div>
		<button id="show" onClick={() => setShow(true)}>{'show'}</button>
		@if (show) {
			<LateEffect />
		}
	</div>
}
function App() @{
	<div>
		<span id="val">{String(count$.get()) as string}</span>
		<Toggle />
	</div>
}
export async function run(container) {
	log.length = 0;
	lateRenders = 0;
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		const initial = container.querySelector('#val')?.textContent;
		startTransition(() => {
			count$.set(2);
		});
		// Let the transition commit before the click, so nothing preempts it.
		await until(() => container.querySelector('#val')?.textContent !== initial);
		const afterTransition = container.querySelector('#val')?.textContent;
		flushSync(() => container.querySelector('#show').click());
		// Advance the root generation before passive effects flush so the stamped
		// publication rejects the stale effect and re-renders LateEffect.
		count$.set(3);
		root.render(App);
		await until(() => log.length !== 0);
		return {
			initial,
			afterTransition,
			afterSync: container.querySelector('#val')?.textContent,
			log: [...log],
		};
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(pendingWritableChunk)).toEqual({
			initial: '1',
			afterTransition: '2',
			afterSync: '3',
			log: ['effect:2'],
		});
	});

	it('gates form actions, controlled-form attrs, autoFocus, and hydration control capture out of non-form spreads and descriptors', async () => {
		// 1. A compiled non-form host spread (`<div {...props} />`) drops form
		// actions, transitions/time-slicing, controlled-form attr routing,
		// autoFocus, and hydration control-capture cycles.
		const { retained: divSpreadRetained, chunk: divSpreadChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function Box(props) @{
	<div {...props.attrs} />
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(Box, { attrs: { 'data-step': 'one', children: 'hi' } }));
		const first = [container.firstElementChild?.getAttribute('data-step'), container.textContent];
		flushSync(() => root.render(Box, { attrs: { 'data-step': 'two', children: 'bye' } }));
		const second = [container.firstElementChild?.getAttribute('data-step'), container.textContent];
		return { first, second };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(divSpreadChunk)).toEqual({
			first: ['one', 'hi'],
			second: ['two', 'bye'],
		});
		for (const name of [
			'setFormAction',
			'handleFormSubmit',
			'startTransition',
			'ensureTransitionDrivers',
			'beginTransitionSlice',
			'setFormControlAttr',
			'setAutoFocus',
			'queueSignalHostControlAdoption',
			'snapshotHydrationControl',
			'consumeHydrationControl',
			'installEarlyControlBridge',
		]) {
			expect(divSpreadRetained.has(name), `non-form spread should drop ${name}`).toBe(false);
		}

		// 2. Compiled form/input/button spreads install and run form actions,
		// controlled value restoration, and autoFocus end to end.
		const { retained: formSpreadRetained, chunk: formSpreadChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
const submitted = [];
function FormSpread(props) @{
	<form {...props.form}>
		<input {...props.input} />
		<button {...props.button}>{'submit'}</button>
	</form>
}
export function run(container) {
	submitted.length = 0;
	const root = createRoot(container);
	try {
		flushSync(() => root.render(FormSpread, {
			form: { action: (fd) => submitted.push(fd.get('field')) },
			input: { name: 'field', value: 'locked', onInput: () => {} },
			button: { type: 'submit', autoFocus: true },
		}));
		const input = container.querySelector('input');
		const button = container.querySelector('button');
		const focused = document.activeElement === button;
		input.value = 'typed';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		const restored = input.value;
		const ev = new Event('submit', { bubbles: true, cancelable: true });
		container.querySelector('form').dispatchEvent(ev);
		return { focused, restored, prevented: ev.defaultPrevented, submitted: [...submitted] };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(formSpreadChunk)).toEqual({
			focused: true,
			restored: 'locked',
			prevented: true,
			submitted: ['locked'],
		});
		expect(formSpreadRetained.has('setFormAction')).toBe(true);
		expect(formSpreadRetained.has('setFormControlAttr')).toBe(true);
		expect(formSpreadRetained.has('setAutoFocus')).toBe(true);

		// 3. Value-position JSX descriptors classify host capabilities by tag:
		// `<div {...props} />` drops form actions/controls/autoFocus, while
		// `<input value=... />` and `<button autoFocus />` retain and run them.
		const { retained: divDescRetained, chunk: divDescChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function App(props) @{
	const box = <div {...props.attrs}>{'ok'}</div>;
	<section>{box}</section>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App, { attrs: { 'data-kind': 'card' } }));
		return [container.querySelector('div')?.getAttribute('data-kind'), container.textContent];
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(divDescChunk)).toEqual(['card', 'ok']);
		for (const name of [
			'setFormAction',
			'handleFormSubmit',
			'setFormControlAttr',
			'setAutoFocus',
		]) {
			expect(divDescRetained.has(name), `div descriptor should drop ${name}`).toBe(false);
		}

		const { retained: ctrlDescRetained, chunk: ctrlDescChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function App(props) @{
	const field = <input value={props.value} onInput={() => {}} />;
	const btn = <button autoFocus>{'go'}</button>;
	<div>{field}{btn}</div>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App, { value: 'pinned' }));
		const input = container.querySelector('input');
		const btn = container.querySelector('button');
		const focused = document.activeElement === btn;
		input.value = 'changed';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		return { focused, restored: input.value };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(ctrlDescChunk)).toEqual({ focused: true, restored: 'pinned' });
		expect(ctrlDescRetained.has('setFormControlAttr')).toBe(true);
		expect(ctrlDescRetained.has('setAutoFocus')).toBe(true);
		expect(ctrlDescRetained.has('handleFormSubmit')).toBe(false);
	});

	it('installs form, control, and autoFocus capabilities for polymorphic dynamic string tags only when props can select them', async () => {
		// 1. A dynamic componentSlot tag with only non-form props drops form actions,
		// controlled-form attrs, and autoFocus even though hostStringTagBody is kept.
		const { retained: plainDynamicRetained, chunk: plainDynamicChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function Poly(props) @{
	const Tag = props.as;
	<Tag className="badge">{props.label}</Tag>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(Poly, { as: 'span', label: 'ok' }));
		return [container.firstElementChild?.localName, container.firstElementChild?.className, container.textContent];
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(plainDynamicChunk)).toEqual(['span', 'badge', 'ok']);
		for (const name of [
			'setFormAction',
			'handleFormSubmit',
			'setFormControlAttr',
			'setAutoFocus',
		]) {
			expect(plainDynamicRetained.has(name), `non-form dynamic tag should drop ${name}`).toBe(
				false,
			);
		}

		// 2. Polymorphic dynamic string tags resolving to form, textarea, select,
		// button, and input retain and execute function actions, controlled value
		// restoration, and autoFocus (both direct props and spread props).
		const { retained: formDynamicRetained, chunk: formDynamicChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
const submitted = [];
function PolyForm(props) @{
	const FormTag = props.formTag;
	const TextareaTag = props.textareaTag;
	const SelectTag = props.selectTag;
	const ButtonTag = props.buttonTag;
	const InputTag = props.inputTag;
	<FormTag action={props.onAction}>
		<TextareaTag name="note" value="pinned-note" onInput={() => {}} />
		<SelectTag name="plan" value="pro" onChange={() => {}}>
			<option value="free">{'Free'}</option>
			<option value="pro">{'Pro'}</option>
		</SelectTag>
		<InputTag {...props.inputProps} />
		<ButtonTag type="submit" autoFocus>{'Go'}</ButtonTag>
	</FormTag>
}
export function run(container) {
	submitted.length = 0;
	const root = createRoot(container);
	try {
		flushSync(() => root.render(PolyForm, {
			formTag: 'form',
			textareaTag: 'textarea',
			selectTag: 'select',
			buttonTag: 'button',
			inputTag: 'input',
			onAction: (fd) => submitted.push([fd.get('note'), fd.get('plan'), fd.get('alias')]),
			inputProps: { name: 'alias', value: 'ada', onInput: () => {} },
		}));
		const textarea = container.querySelector('textarea');
		const select = container.querySelector('select');
		const input = container.querySelector('input');
		const button = container.querySelector('button');
		const focused = document.activeElement === button;
		textarea.value = 'edited';
		textarea.dispatchEvent(new Event('input', { bubbles: true }));
		select.value = 'free';
		select.dispatchEvent(new Event('change', { bubbles: true }));
		input.value = 'grace';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		const ev = new Event('submit', { bubbles: true, cancelable: true });
		container.querySelector('form').dispatchEvent(ev);
		return {
			focused,
			textareaRestored: textarea.value,
			selectRestored: select.value,
			inputRestored: input.value,
			prevented: ev.defaultPrevented,
			submitted: [...submitted],
		};
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(formDynamicChunk)).toEqual({
			focused: true,
			textareaRestored: 'pinned-note',
			selectRestored: 'pro',
			inputRestored: 'ada',
			prevented: true,
			submitted: [['pinned-note', 'pro', 'ada']],
		});
		expect(formDynamicRetained.has('setFormAction')).toBe(true);
		expect(formDynamicRetained.has('setFormControlAttr')).toBe(true);
		expect(formDynamicRetained.has('setAutoFocus')).toBe(true);
	});

	it('gates ordered input props out of non-input descriptors and specializes static createElement/cloneElement capabilities', async () => {
		// 1. Compiled .tsx with non-input host descriptors drops setInputProps
		// (forms.ts), while an <input> descriptor retains and runs ordered props.
		const { retained: tsxNoInputRetained, chunk: tsxNoInputChunk } = await buildApp(
			`/** @jsxImportSource octane */
import { createRoot, flushSync } from 'octane';
function List(props: { items: string[] }) {
	return <ul>{props.items.map((item) => <li key={item} data-item={item}>{item}</li>)}</ul>;
}
export function run(container: HTMLElement) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(<List items={['a', 'b']} />));
		return [...container.querySelectorAll('li')].map((el) => el.getAttribute('data-item'));
	} finally {
		root.unmount();
	}
}`,
			{},
			'App.tsx',
		);
		expect(await run(tsxNoInputChunk)).toEqual(['a', 'b']);
		for (const name of [
			'setInputProps',
			'setFormAction',
			'handleFormSubmit',
			'startTransition',
			'setFormControlAttr',
			'setAutoFocus',
			'FragmentInstance',
		]) {
			expect(tsxNoInputRetained.has(name), `non-input .tsx should drop ${name}`).toBe(false);
		}

		const { retained: tsxInputRetained, chunk: tsxInputChunk } = await buildApp(
			`/** @jsxImportSource octane */
import { createRoot, flushSync } from 'octane';
function Slider(props: { value: number }) {
	const field = <input type="range" min={0} max={200} value={props.value} onInput={() => {}} />;
	return <div>{field}</div>;
}
export function run(container: HTMLElement) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(<Slider value={150} />));
		const input = container.querySelector('input') as HTMLInputElement;
		return { type: input.type, max: input.max, value: input.value };
	} finally {
		root.unmount();
	}
}`,
			{},
			'App.tsx',
		);
		expect(await run(tsxInputChunk)).toEqual({ type: 'range', max: '200', value: '150' });
		expect(tsxInputRetained.has('setInputProps')).toBe(true);
		expect(tsxInputRetained.has('setFormControlAttr')).toBe(true);
		expect(tsxInputRetained.has('handleFormSubmit')).toBe(false);

		// 2. Plain .ts module using createElement + useMemo (whole-AST memo path)
		// with non-form host tags, module components, and createContext drops all
		// form/action/transition/FragmentRef capabilities.
		const { retained: plainCreateRetained, chunk: plainCreateChunk } = await buildApp(
			`import { createContext, createElement as h, createRoot, flushSync, useContext, useMemo } from 'octane';
const Theme = createContext('light');
function Row(props: { label: string }) {
	const theme = useContext(Theme);
	const text = useMemo(() => theme + ':' + props.label, [theme, props.label]);
	return h('li', { 'data-row': props.label }, text);
}
function App(props: { items: string[] }) {
	return h(
		Theme,
		{ value: 'dark' },
		h('ul', { id: 'plain-list' }, ...props.items.map((label) => h(Row, { key: label, label }))),
	);
}
export function run(container: HTMLElement) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(h(App, { items: ['x', 'y'] })));
		return [...container.querySelectorAll('li')].map((el) => el.textContent);
	} finally {
		root.unmount();
	}
}`,
			{},
			'App.ts',
		);
		expect(await run(plainCreateChunk)).toEqual(['dark:x', 'dark:y']);
		for (const name of [
			'enableDescriptorCapabilities',
			'setInputProps',
			'setFormAction',
			'handleFormSubmit',
			'startTransition',
			'setFormControlAttr',
			'setAutoFocus',
			'FragmentInstance',
			'mountFragmentRef',
		]) {
			expect(
				plainCreateRetained.has(name),
				`non-form createElement .ts module should drop ${name}`,
			).toBe(false);
		}

		// 3. cloneElement with a static `{ ref }` config installs Fragment refs
		// without pulling form actions, transitions, or ordered input props.
		const { retained: cloneRefRetained, chunk: cloneRefChunk } = await buildApp(
			`import { Fragment, cloneElement, createElement, createRoot, flushSync } from 'octane';
function App(props: { fragRef: { current: any } }) {
	const base = createElement(Fragment, null, createElement('span', null, 'cloned'));
	return createElement('div', null, cloneElement(base, { ref: props.fragRef }));
}
export function run(container: HTMLElement) {
	const root = createRoot(container);
	const fragRef = { current: null as any };
	try {
		flushSync(() => root.render(createElement(App, { fragRef })));
		return {
			text: container.querySelector('span')?.textContent,
			hasFragmentRef: typeof fragRef.current?.getClientRects === 'function',
		};
	} finally {
		root.unmount();
	}
}`,
			{},
			'App.ts',
		);
		expect(await run(cloneRefChunk)).toEqual({ text: 'cloned', hasFragmentRef: true });
		expect(cloneRefRetained.has('FragmentInstance')).toBe(true);
		expect(cloneRefRetained.has('handleFormSubmit')).toBe(false);
		expect(cloneRefRetained.has('setInputProps')).toBe(false);
		expect(cloneRefRetained.has('enableDescriptorCapabilities')).toBe(false);

		// 4. Escaping createElement reference and shadowed Fragment/component
		// parameters still install full capabilities and execute form actions.
		const { retained: escapeRetained, chunk: escapeChunk } = await buildApp(
			`import { Fragment, createElement, createRoot, flushSync } from 'octane';
function Row() { return createElement('span', null, 'row'); }
function App({ Fragment, Row, onAction }: { Fragment: any; Row: any; onAction: (fd: FormData) => void }) {
	const dyn = createElement;
	return createElement(
		Fragment,
		{ action: onAction },
		dyn('input', { name: 'who', value: 'ada', onInput: () => {} }),
		createElement(Row, { type: 'submit', autoFocus: true }, 'go'),
	);
}
export function run(container: HTMLElement) {
	const submitted: unknown[] = [];
	const root = createRoot(container);
	try {
		flushSync(() =>
			root.render(
				createElement(App, {
					Fragment: 'form',
					Row: 'button',
					onAction: (fd: FormData) => submitted.push(fd.get('who')),
				}),
			),
		);
		const input = container.querySelector('input') as HTMLInputElement;
		const button = container.querySelector('button') as HTMLButtonElement;
		const focused = document.activeElement === button;
		input.value = 'changed';
		input.dispatchEvent(new Event('input', { bubbles: true }));
		const ev = new Event('submit', { bubbles: true, cancelable: true });
		container.querySelector('form')!.dispatchEvent(ev);
		return { focused, restored: input.value, prevented: ev.defaultPrevented, submitted };
	} finally {
		root.unmount();
	}
}`,
			{},
			'App.ts',
		);
		expect(await run(escapeChunk)).toEqual({
			focused: true,
			restored: 'ada',
			prevented: true,
			submitted: ['ada'],
		});
		expect(escapeRetained.has('enableDescriptorCapabilities')).toBe(true);
		expect(escapeRetained.has('setFormAction')).toBe(true);
		expect(escapeRetained.has('setInputProps')).toBe(true);
	});

	it('drops Suspense and tryBlock from Suspense-free inline Hydrate bundles while retaining them for Suspense and Hydrate fallback', async () => {
		const { retained: plainHydrateRetained, chunk: plainHydrateChunk } = await buildApp(
			`import { flushSync, Hydrate, hydrateRoot, useState } from 'octane';
import { initializeHydrationEventCapture, interaction } from 'octane/hydration';
function DeferredButton(props) @{
	const [label, setLabel] = useState('dormant');
	<button id="phase5h-btn" onClick={() => { props.onActivate(); setLabel('active'); }}>{label as string}</button>
}
function App(props) @{
	<main>
		<Hydrate when={interaction()} split={false}>
			<DeferredButton onActivate={props.onActivate} />
		</Hydrate>
	</main>
}
export async function run(container) {
	container.innerHTML =
		'<!--3--><main><!--[--><div data-octane-hydrate-id=":in-0:" data-octane-hydrate-when="interaction" data-octane-hydrate-id-count="0"><!--[--><!--[--><!--[--><button id="phase5h-btn">dormant</button><!--]--><!--]--><!--]--></div><!--]--></main>';
	let clicks = 0;
	const button = container.querySelector('#phase5h-btn');
	initializeHydrationEventCapture(container.ownerDocument);
	button.click();
	const root = hydrateRoot(container, App, { onActivate: () => { clicks++; } });
	flushSync(() => {});
	await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
	const result = {
		adopted: container.querySelector('#phase5h-btn') === button,
		after: button.textContent,
		clicks,
	};
	root.unmount();
	return result;
}`,
		);
		expect(await run(plainHydrateChunk, undefined, { isolatedDocument: true })).toEqual({
			adopted: true,
			after: 'active',
			clicks: 1,
		});
		expect(plainHydrateRetained.has('hydrateBoundaryRange')).toBe(true);
		for (const name of [
			'tryBlockCore',
			'mountTry',
			'handleSuspense',
			'switchToCatch',
			'suspenseRetryBatchForSubtree',
			'findScheduledVisibilityOwner',
			'renderVisibleTry',
			'attemptHiddenReveal',
			'createHydrationSuspense',
			'createHydrateBoundaryBody',
		]) {
			expect(
				plainHydrateRetained.has(name),
				`Suspense-free inline Hydrate should drop ${name}`,
			).toBe(false);
		}

		// Inline Hydrate combined with Suspense (or public Hydrate with fallback)
		// installs the Suspense driver and handles suspension/reveal end to end.
		const { retained: suspenseHydrateRetained, chunk: suspenseHydrateChunk } = await buildApp(
			`import { flushSync, Hydrate, Suspense, createRoot, use } from 'octane';
import { load } from 'octane/hydration';
function AsyncLabel(props) @{
	const text = use(props.pending);
	<span id="phase5h-ready">{text as string}</span>
}
function App(props) @{
	<Hydrate when={load()} split={false} fallback={<em id="phase5h-fb">loading</em>}>
		<Suspense fallback={<em id="phase5h-inner-fb">inner</em>}>
			<AsyncLabel pending={props.pending} />
		</Suspense>
	</Hydrate>
}
export async function run(container) {
	let release;
	const pending = new Promise((resolve) => { release = resolve; });
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App, { pending }));
		const whilePending = container.textContent;
		release('hydrated');
		await pending;
		for (let i = 0; i < 50 && container.querySelector('#phase5h-inner-fb') !== null; i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		return { whilePending, after: container.textContent };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(suspenseHydrateChunk)).toEqual({ whilePending: 'inner', after: 'hydrated' });
		expect(suspenseHydrateRetained.has('tryBlockCore')).toBe(true);
		expect(suspenseHydrateRetained.has('mountTry')).toBe(true);
		expect(suspenseHydrateRetained.has('handleSuspense')).toBe(true);

		// Inline Hydrate with child `use()` and NO `<Suspense>` still installs the
		// hydrate-suspense driver so initial hydration suspends without discarding
		// server DOM and resolves cleanly once the promise fulfills.
		const { retained: useOnlyHydrateRetained, chunk: useOnlyHydrateChunk } = await buildApp(
			`import { flushSync, Hydrate, hydrateRoot, use, useState } from 'octane';
import { load } from 'octane/hydration';
function AsyncLeaf(props) @{
	const text = use(props.pending);
	const [clicked, setClicked] = useState(false);
	<button id="phase5h-use-btn" onClick={() => setClicked(true)}>
		{(clicked ? 'clicked' : text) as string}
	</button>
}
function App(props) @{
	<main>
		<Hydrate when={load()} split={false}>
			<AsyncLeaf pending={props.pending} />
		</Hydrate>
	</main>
}
export async function run(container) {
	container.innerHTML =
		'<!--3--><main><!--[--><div data-octane-hydrate-id=":in-0:" data-octane-hydrate-when="load" data-octane-hydrate-id-count="0"><!--[--><!--[--><!--[--><button id="phase5h-use-btn">resolved</button><!--]--><!--]--><!--]--></div><!--]--></main>';
	let release;
	const pending = new Promise((resolve) => { release = resolve; });
	const button = container.querySelector('#phase5h-use-btn');
	const root = hydrateRoot(container, App, { pending });
	try {
		flushSync(() => {});
		await new Promise((resolve) => setTimeout(resolve, 20));
		const whileSuspended = button.textContent;
		release('resolved');
		await pending;
		for (let i = 0; i < 50; i++) {
			flushSync(() => button.click());
			if (button.textContent === 'clicked') break;
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		return {
			whileSuspended,
			after: button.textContent,
			adopted: container.querySelector('#phase5h-use-btn') === button,
		};
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(useOnlyHydrateChunk)).toEqual({
			whileSuspended: 'resolved',
			after: 'clicked',
			adopted: true,
		});
		expect(useOnlyHydrateRetained.has('tryBlockCore')).toBe(true);
	});

	// An app that only renders inline Hydrates has no Suspense code. A split
	// Hydrate or lazy() can bring it in after an inline one has rendered.
	it.each([
		['a split Hydrate', '<Hydrate when={load()}><Text label={props.label} /></Hydrate>', 'null'],
		[
			'a late lazy()',
			'{props.Late ? <props.Late label={props.label} /> : null}',
			'lazy(() => Promise.resolve({ default: Text }))',
		],
	])('keeps updating an inline Hydrate that rendered before %s', async (_, child, late) => {
		const { chunk } = await buildApp(
			`import { createRoot, flushSync, Hydrate, lazy, useState } from 'octane';
import { load } from 'octane/hydration';
function Counter(props) @{
	const [count, setCount] = useState(0);
	<button onClick={() => setCount(count + 1)}>{(props.label + count) as string}</button>
}
function Text(props) @{
	<i>{props.label as string}</i>
}
function App(props) @{
	<main>
		<Hydrate when={load()} split={false}>
			<Counter label={props.label} />
			${child}
		</Hydrate>
	</main>
}
export async function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App, { label: 'a' }));
		const button = container.querySelector('button');
		flushSync(() => button.click());
		const Late = ${late};
		flushSync(() => root.render(App, { label: 'b', Late }));
		for (let i = 0; i < 50 && !container.querySelector('i'); i++)
			await new Promise((resolve) => setTimeout(resolve, 10));
		flushSync(() => root.render(App, { label: 'c', Late }));
		return { text: container.textContent, kept: container.querySelector('button') === button };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(chunk, undefined, { isolatedDocument: true })).toEqual({
			text: 'c1c',
			kept: true,
		});
	});

	it('propagates same-file memo void-component, void-root, and warm-plan proofs while staying conservative for value-returning and async targets', async () => {
		const { retained: memoVoidRetained, chunk: memoVoidChunk } = await buildApp(
			`import { createContext, createRoot, flushSync, memo, useContext, useState } from 'octane';
const ThemeContext = createContext('light');
function ContextReader(props) @{
	const theme = useContext(ThemeContext);
	<span id={props.id}>{\`\${props.label}:\${theme}\` as string}</span>
}
function CustomLeaf(props) @{
	<b id="custom-leaf">{\`\${props.tag}:\${props.ignored}\` as string}</b>
}
const Reader = memo(ContextReader);
const ChainedReader = memo(Reader);
const CustomReader = memo(CustomLeaf, (prev, next) => prev.tag === next.tag);
const InlineMemo = memo((props) => @{
	<em id="inline-memo">{props.text as string}</em>
});
function App() @{
	const [theme, setTheme] = useState('light');
	const [tick, setTick] = useState(0);
	const [tag, setTag] = useState('v1');
	<ThemeContext value={theme}>
		<section>
			<Reader id="r1" label="direct" />
			<ChainedReader id="r2" label="chained" />
			<CustomReader tag={tag} ignored={tick} />
			<InlineMemo text={\`inline-\${tag}\`} />
			<button id="bump-tick" onClick={() => setTick((n) => n + 1)}>tick</button>
			<button id="toggle-theme" onClick={() => setTheme((t) => (t === 'light' ? 'dark' : 'light'))}>theme</button>
			<button id="bump-tag" onClick={() => setTag('v2')}>tag</button>
		</section>
	</ThemeContext>
}
const MemoApp = memo(App);
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(MemoApp));
		const initial = {
			r1: container.querySelector('#r1')?.textContent,
			r2: container.querySelector('#r2')?.textContent,
			custom: container.querySelector('#custom-leaf')?.textContent,
			inline: container.querySelector('#inline-memo')?.textContent,
		};
		// Custom comparator returns true while tag stays 'v1', so ignored stays 0.
		flushSync(() => container.querySelector('#bump-tick').click());
		const afterTick = {
			custom: container.querySelector('#custom-leaf')?.textContent,
		};
		// Context update pierces both direct and chained memo walls.
		flushSync(() => container.querySelector('#toggle-theme').click());
		const afterTheme = {
			r1: container.querySelector('#r1')?.textContent,
			r2: container.querySelector('#r2')?.textContent,
		};
		// Changing tag defeats the custom comparator and updates inline memo too.
		flushSync(() => container.querySelector('#bump-tag').click());
		const afterTag = {
			custom: container.querySelector('#custom-leaf')?.textContent,
			inline: container.querySelector('#inline-memo')?.textContent,
		};
		return { initial, afterTick, afterTheme, afterTag };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(memoVoidChunk)).toEqual({
			initial: {
				r1: 'direct:light',
				r2: 'chained:light',
				custom: 'v1:0',
				inline: 'inline-v1',
			},
			afterTick: {
				custom: 'v1:0',
			},
			afterTheme: {
				r1: 'direct:dark',
				r2: 'chained:dark',
			},
			afterTag: {
				custom: 'v2:1',
				inline: 'inline-v2',
			},
		});
		expect(memoVoidRetained.has('componentSlotVoid')).toBe(true);
		expect(memoVoidRetained.has('tryMemoBail')).toBe(true);
		for (const name of [
			'childSlot',
			'componentSlotFunction',
			'reconcileKeyed',
			'markWarm',
			'registerWarmPlan',
			'warmChild',
			'ROOT_RENDERABLE_BODY',
		]) {
			expect(memoVoidRetained.has(name), `same-file memo void bundle should drop ${name}`).toBe(
				false,
			);
		}

		// Soundness: value-returning targets, async `use()` targets, and reassigned
		// targets (both `let` and `function` declarations) must stay conservative
		// (keep componentSlotFunction / warm plans) and execute correctly end to end.
		const { retained: conservativeRetained, chunk: conservativeChunk } = await buildApp(
			`import { createRoot, flushSync, memo, Suspense, use } from 'octane';
function ValueLeaf(props) {
	return \`value:\${props.n}\`;
}
function AsyncLeaf(props) @{
	const text = use(props.pending);
	<span id="memo-async">{text as string}</span>
}
function ReassignedFn() @{
	<span>never</span>
}
ReassignedFn = ValueLeaf;
let ReassignedTarget = function InitialVoid() @{
	<span>initial</span>
};
const MemoValue = memo(ValueLeaf);
const MemoAsync = memo(AsyncLeaf);
const MemoReassignedFn = memo(ReassignedFn);
const MemoReassigned = memo(ReassignedTarget);
ReassignedTarget = ValueLeaf;
function App(props) @{
	<main>
		<p id="memo-val"><MemoValue n={props.n} /></p>
		<p id="memo-reassigned-fn"><MemoReassignedFn n={props.n} /></p>
		<p id="memo-reassigned"><MemoReassigned n={props.n} /></p>
		<Suspense fallback={<em id="memo-fb">loading</em>}>
			<MemoAsync pending={props.pending} />
		</Suspense>
	</main>
}
export async function run(container) {
	let release;
	const pending = new Promise((resolve) => { release = resolve; });
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App, { n: 42, pending }));
		const whilePending = {
			val: container.querySelector('#memo-val')?.textContent,
			reassignedFn: container.querySelector('#memo-reassigned-fn')?.textContent,
			reassigned: container.querySelector('#memo-reassigned')?.textContent,
			fb: container.querySelector('#memo-fb')?.textContent,
		};
		release('ready');
		await pending;
		for (let i = 0; i < 50 && container.querySelector('#memo-async') === null; i++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		return {
			whilePending,
			asyncText: container.querySelector('#memo-async')?.textContent,
		};
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(conservativeChunk)).toEqual({
			whilePending: {
				val: 'value:42',
				reassignedFn: 'value:42',
				reassigned: 'initial',
				fb: 'loading',
			},
			asyncText: 'ready',
		});
		expect(conservativeRetained.has('componentSlotFunction')).toBe(true);
		expect(conservativeRetained.has('markWarm')).toBe(true);
		expect(conservativeRetained.has('warmChild')).toBe(true);
	});

	it('drops interaction capture, prefetch, stream-wait, permanent-static, and context capture from non-interaction Hydrate bundles while retaining each when needed', async () => {
		// 1. Non-interaction `<Hydrate when={visible()} split={false}>`: drops
		//    interaction capture/replay, prefetch/preload, stream-wait,
		//    permanent-static, and context capture while hydrating via
		//    IntersectionObserver end to end.
		const { retained: visibleRetained, chunk: visibleChunk } = await buildApp(
			`import { flushSync, Hydrate, hydrateRoot, useState } from 'octane';
import { visible } from 'octane/hydration';
function Counter() @{
	const [count, setCount] = useState(0);
	<button id="phase5j-vis-btn" onClick={() => setCount((n) => n + 1)}>{\`count:\${count}\` as string}</button>
}
function App() @{
	<main>
		<Hydrate when={visible()} split={false}>
			<Counter />
		</Hydrate>
	</main>
}
export async function run(container) {
	container.innerHTML =
		'<!--3--><main><!--[--><div data-octane-hydrate-id=":in-0:" data-octane-hydrate-when="visible" data-octane-hydrate-id-count="0"><!--[--><!--[--><!--[--><button id="phase5j-vis-btn">count:0</button><!--]--><!--]--><!--]--></div><!--]--></main>';
	const button = container.querySelector('#phase5j-vis-btn');
	let triggerVisible = null;
	const OrigIO = globalThis.IntersectionObserver;
	globalThis.IntersectionObserver = class {
		constructor(cb) {
			this._cb = cb;
		}
		observe(el) {
			triggerVisible = () => this._cb([{ isIntersecting: true, target: el }]);
		}
		unobserve() {}
		disconnect() {}
	};
	const root = hydrateRoot(container, App);
	try {
		flushSync(() => {});
		await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
		const dormantClick = (() => {
			button.click();
			return button.textContent;
		})();
		triggerVisible();
		await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
		flushSync(() => button.click());
		return {
			adopted: container.querySelector('#phase5j-vis-btn') === button,
			dormantClick,
			afterVisibleClick: button.textContent,
		};
	} finally {
		root.unmount();
		globalThis.IntersectionObserver = OrigIO;
	}
}`,
		);
		expect(await run(visibleChunk, undefined, { isolatedDocument: true })).toEqual({
			adopted: true,
			dormantClick: 'count:0',
			afterVisibleClick: 'count:1',
		});
		expect(visibleRetained.has('hydrateBoundaryRange')).toBe(true);
		for (const name of [
			'installHydrateInteraction',
			'replayHydrateIntents',
			'handleEarlyHydrationIntent',
			'constructHydrationReplayEvent',
			'collectHydrateContexts',
			'serverHydrateContexts',
			'forgetShadowedContexts',
			'forEachSubtreeChild',
			'beginHydrateStreamWait',
			'hasPendingHydrateStreamReveal',
			'beginHydratePreload',
			'beginProceduralHydratePrefetch',
			'waitForHydratePrefetchStrategy',
			'failHydrateBoundary',
			'__PermanentStaticHydrate',
			'preservePermanentStaticHydrationRange',
		]) {
			expect(
				visibleRetained.has(name),
				`non-interaction visible() Hydrate should drop ${name}`,
			).toBe(false);
		}

		// 2. Soundness: nested `interaction()` inside a dormant `visible()`
		//    `<Hydrate split={false}>` still installs the interaction driver at
		//    module load so clicking the inner button wakes and replays through
		//    the dormant outer boundary.
		const { retained: nestedRetained, chunk: nestedChunk } = await buildApp(
			`import { flushSync, Hydrate, hydrateRoot, useState } from 'octane';
import { interaction, visible } from 'octane/hydration';
function InnerButton() @{
	const [clicked, setClicked] = useState(false);
	<button id="phase5j-nested-btn" onClick={() => setClicked(true)}>{(clicked ? 'replayed' : 'dormant') as string}</button>
}
function App() @{
	<main>
		<Hydrate when={visible()} split={false}>
			<section>
				<Hydrate when={interaction()} split={false}>
					<InnerButton />
				</Hydrate>
			</section>
		</Hydrate>
	</main>
}
export async function run(container) {
	container.innerHTML =
		'<!--3--><main><!--[--><div data-octane-hydrate-id=":in-0:" data-octane-hydrate-when="visible" data-octane-hydrate-id-count="1"><!--[--><!--[--><section><!--[--><div data-octane-hydrate-id=":in-1:" data-octane-hydrate-when="interaction" data-octane-hydrate-id-count="0"><!--[--><!--[--><!--[--><button id="phase5j-nested-btn">dormant</button><!--]--><!--]--><!--]--></div><!--]--></section><!--]--><!--]--></div><!--]--></main>';
	const button = container.querySelector('#phase5j-nested-btn');
	const OrigIO = globalThis.IntersectionObserver;
	globalThis.IntersectionObserver = class {
		observe() {}
		unobserve() {}
		disconnect() {}
	};
	const root = hydrateRoot(container, App);
	try {
		flushSync(() => {});
		await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
		button.click();
		for (let i = 0; i < 40 && button.textContent !== 'replayed'; i++) {
			await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 5)));
		}
		return {
			adopted: container.querySelector('#phase5j-nested-btn') === button,
			after: button.textContent,
		};
	} finally {
		root.unmount();
		globalThis.IntersectionObserver = OrigIO;
	}
}`,
		);
		expect(await run(nestedChunk, undefined, { isolatedDocument: true })).toEqual({
			adopted: true,
			after: 'replayed',
		});
		expect(nestedRetained.has('installHydrateInteraction')).toBe(true);
		expect(nestedRetained.has('replayHydrateIntents')).toBe(true);

		// 3. Soundness: dynamic/custom `when={props.when}` + `prefetch` + context
		//    updates across a dormant `<Hydrate split={false}>` retain their
		//    drivers and preserve server context captures across activation.
		const { retained: dynamicRetained, chunk: dynamicChunk } = await buildApp(
			`import { createContext, flushSync, Hydrate, hydrateRoot, useContext, useState } from 'octane';
const ThemeContext = createContext('light');
function Leaf() @{
	const theme = useContext(ThemeContext);
	<span id="phase5j-dyn-leaf">{theme as string}</span>
}
function App(props) @{
	const [theme, setTheme] = useState('light');
	<main>
		<ThemeContext value={theme}>
			<button id="phase5j-theme-btn" onClick={() => setTheme('dark')}>flip</button>
			<Hydrate when={props.when} prefetch={props.prefetch} split={false}>
				<Leaf />
			</Hydrate>
		</ThemeContext>
	</main>
}
export async function run(container) {
	container.innerHTML =
		'<!--3--><main><!--[--><button id="phase5j-theme-btn">flip</button><!--[--><div data-octane-hydrate-id=":in-0:" data-octane-hydrate-when="interaction" data-octane-hydrate-id-count="0"><!--[--><!--[--><!--[--><span id="phase5j-dyn-leaf">light</span><!--]--><!--]--><!--]--></div><!--]--><!--]--></main>';
	const leaf = container.querySelector('#phase5j-dyn-leaf');
	let prefetchRan = false;
	const when = {
		_t: 'interaction',
		_s: ({ element, gate }) => {
			const onDbl = () => gate?.resolve();
			element?.addEventListener('dblclick', onDbl);
			return () => element?.removeEventListener('dblclick', onDbl);
		},
	};
	const prefetch = () => {
		prefetchRan = true;
	};
	const root = hydrateRoot(container, App, { when, prefetch });
	try {
		flushSync(() => {});
		await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
		const beforeFlip = leaf.textContent;
		flushSync(() => container.querySelector('#phase5j-theme-btn').click());
		for (let i = 0; i < 40 && leaf.textContent !== 'dark'; i++) {
			await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 5)));
		}
		return {
			adopted: container.querySelector('#phase5j-dyn-leaf') === leaf,
			prefetchRan,
			beforeFlip,
			afterFlip: leaf.textContent,
		};
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(dynamicChunk, undefined, { isolatedDocument: true })).toEqual({
			adopted: true,
			prefetchRan: true,
			beforeFlip: 'light',
			afterFlip: 'dark',
		});
		expect(dynamicRetained.has('installHydrateInteraction')).toBe(true);
		expect(dynamicRetained.has('beginProceduralHydratePrefetch')).toBe(true);
		expect(dynamicRetained.has('serverHydrateContexts')).toBe(true);

		// 4. Soundness: a split/public `<Hydrate>` boundary whose parent module has
		//    no `<Suspense>` or `use()` still claims and removes its server
		//    `data-octane-hydrate-seed` sidecar on initial hydration (before
		//    activation loads or runs the child) and feeds it to `use()`.
		const { chunk: seededSplitChunk } = await buildApp(
			`import { flushSync, Hydrate, hydrateRoot, use } from 'octane';
import { load } from 'octane/hydration';
function SeededLeaf(props) @{
	const text = use(props.pending);
	<span id="phase5j-seed-leaf">{text as string}</span>
}
function App(props) @{
	<main>
		<Hydrate when={load()} fallback={<em>loading</em>} split={false}>
			<SeededLeaf pending={props.pending} />
		</Hydrate>
	</main>
}
export async function run(container) {
	container.innerHTML =
		'<!--3--><main><!--[--><div data-octane-hydrate-id=":in-0:" data-octane-hydrate-when="load" data-octane-hydrate-id-count="0"><!--[--><!--[--><!--[--><span id="phase5j-seed-leaf">from-seed</span><!--]--><!--]--><!--]--><script type="application/json" data-octane-hydrate-seed>["from-seed"]</script></div><!--]--></main>';
	const leaf = container.querySelector('#phase5j-seed-leaf');
	// Never-resolving promise: succeeds only if the server seed sidecar was claimed.
	const pending = new Promise(() => {});
	const root = hydrateRoot(container, App, { pending });
	try {
		flushSync(() => {});
		await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
		return {
			adopted: container.querySelector('#phase5j-seed-leaf') === leaf,
			text: leaf.textContent,
			sidecarRemoved: container.querySelector('script[data-octane-hydrate-seed]') === null,
		};
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(seededSplitChunk, undefined, { isolatedDocument: true })).toEqual({
			adopted: true,
			text: 'from-seed',
			sidecarRemoved: true,
		});
	});

	it('gates FragmentInstance on public Fragment, positional list reorder on keyed lists, descriptor branches on ELEMENT_DESCRIPTORS, and requestReset on catch arms', async () => {
		// 1. Dynamic `<Tag {...props} />` without importing `Fragment`: drops
		//    FragmentInstance, renderFragmentRefDescriptor, and Activity visibility hooks.
		const { retained: noFragRetained, chunk: noFragChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function renderTag(Tag, props) {
	return <Tag {...props} />;
}
function App(props) {
	return renderTag(props.tag, props.attrs);
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App, { tag: 'div', attrs: { id: 'phase5k-no-frag', 'data-k': '1' } }));
	const el = container.querySelector('#phase5k-no-frag');
	const before = el.getAttribute('data-k');
	flushSync(() => root.render(App, { tag: 'div', attrs: { id: 'phase5k-no-frag', 'data-k': '2' } }));
	const kept = container.querySelector('#phase5k-no-frag') === el;
	const after = el.getAttribute('data-k');
	root.unmount();
	return { before, after, kept, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(noFragChunk)).toEqual({ before: '1', after: '2', kept: true, empty: true });
		for (const name of [
			'FragmentInstance',
			'mountFragmentRef',
			'fragmentDirectNodes',
			'renderFragmentRefDescriptor',
			'fragmentRefDescriptor',
			'fragmentHostVisible',
			'HIDDEN_ACTIVITY_NODES',
			'findHiddenActivity',
		]) {
			expect(
				noFragRetained.has(name),
				`dynamic tag without Fragment import should drop ${name}`,
			).toBe(false);
		}

		// 2. Soundness: dynamic `<Tag {...props} />` in one module combined with
		//    `Fragment` imported in another module retains FragmentInstance and
		//    attaches a live FragmentInstance to `ref.current`.
		const { retained: withFragRetained, chunk: withFragChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { renderTag } from './tag.tsrx';
import { FRAG } from './frag.ts';
function App(props) {
	return renderTag(FRAG, { ref: props.fragRef, children: props.label });
}
export function run(container) {
	const root = createRoot(container);
	const fragRef = { current: null };
	flushSync(() => root.render(App, { fragRef, label: 'inside-frag' }));
	const attached = fragRef.current !== null && typeof fragRef.current.focus === 'function';
	const text = container.textContent;
	root.unmount();
	return { attached, detached: fragRef.current === null, text, empty: container.childNodes.length === 0 };
}`,
			{
				'tag.tsrx': `export function renderTag(Tag, props) {
	return <Tag {...props} />;
}`,
				'frag.ts': `import { Fragment } from 'octane';
export const FRAG = Fragment;`,
			},
		);
		expect(await run(withFragChunk)).toEqual({
			attached: true,
			detached: true,
			text: 'inside-frag',
			empty: true,
		});
		expect(withFragRetained.has('FragmentInstance')).toBe(true);
		expect(withFragRetained.has('renderFragmentRefDescriptor')).toBe(true);

		// 3. Descriptor-free spread bundle drops LIS reorder, componentSlotImpl,
		//    and descriptor-only host helpers while still rendering, updating,
		//    and shrinking arrays, nested arrays, and bare render-function children.
		const { retained: spreadRetained, chunk: spreadChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function SpreadBox(props) @{
	<div id="phase5k-spread" {...props.attrs} />
}
export function run(container) {
	const root = createRoot(container);
	const fnChild = () => 'fn';
	flushSync(() =>
		root.render(SpreadBox, { attrs: { 'data-step': '1', children: ['a', ['b', 'c'], fnChild] } }),
	);
	const first = container.querySelector('#phase5k-spread').textContent;
	flushSync(() =>
		root.render(SpreadBox, { attrs: { 'data-step': '2', children: ['x', ['y'], fnChild] } }),
	);
	const second = container.querySelector('#phase5k-spread').textContent;
	flushSync(() => root.render(SpreadBox, { attrs: { 'data-step': '3', children: ['only'] } }));
	const third = container.querySelector('#phase5k-spread').textContent;
	root.unmount();
	return { first, second, third, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(spreadChunk)).toEqual({
			first: 'abcfn',
			second: 'xyfn',
			third: 'only',
			empty: true,
		});
		for (const name of [
			'lis',
			'moveBlockBefore',
			'moveFocusedNodeBefore',
			'refreshMatchingRowBindings',
			'componentSlotImpl',
			'noteDeoptRef',
			'markInputCheckedness',
			'sweepAdoptedLeftovers',
			'isHostBlock',
		]) {
			expect(spreadRetained.has(name), `descriptor-free spread bundle should drop ${name}`).toBe(
				false,
			);
		}

		// 4. Soundness: keyed portal list (with no `@for` and no `createElement`)
		//    still enables keyed reordering so reordered portals preserve state
		//    and keep their host list order intact, and `@try/@catch` retains `requestReset`.
		const { retained: portalKeyedRetained, chunk: portalKeyedChunk } = await buildApp(
			`import { createPortal, createRoot, flushSync, useState } from 'octane';
function PortalItem(props) @{
	const [count, setCount] = useState(0);
	<button id={props.id as string} onClick={() => setCount(count + 1)}>{(props.label + ':' + count) as string}</button>
}
function PortalList(props) @{
	<div id="phase5k-portal-host">{props.items}</div>
}
export function run(container) {
	const target = container.ownerDocument.createElement('section');
	container.append(target);
	const host = container.ownerDocument.createElement('div');
	container.append(host);
	const root = createRoot(host);
	const pA = createPortal((_p, s) => PortalItem({ id: 'p-a', label: 'A' }, s), target, 'a');
	const pB = createPortal((_p, s) => PortalItem({ id: 'p-b', label: 'B' }, s), target, 'b');
	flushSync(() => root.render(PortalList, { items: [pA, pB] }));
	const btnA = target.querySelector('#p-a');
	const btnB = target.querySelector('#p-b');
	flushSync(() => btnA.click());
	// Reorder keyed portals alongside in-flow text so the host list must move blocks.
	flushSync(() => root.render(PortalList, { items: [pB, 'mid', pA] }));
	flushSync(() => root.render(PortalList, { items: [pA, 'end'] }));
	const result = {
		keptA: target.querySelector('#p-a') === btnA,
		textA: btnA.textContent,
		removedB: target.querySelector('#p-b') === null,
		hostText: host.querySelector('#phase5k-portal-host').textContent,
	};
	root.unmount();
	return { ...result, targetEmpty: target.childNodes.length === 0 };
}`,
		);
		expect(await run(portalKeyedChunk)).toEqual({
			keptA: true,
			textA: 'A:1',
			removedB: true,
			hostText: 'end',
			targetEmpty: true,
		});
		expect(portalKeyedRetained.has('lis')).toBe(true);
		expect(portalKeyedRetained.has('moveBlockBefore')).toBe(true);

		const { retained: catchOnlyRetained, chunk: catchOnlyChunk } = await buildApp(
			`import { createRoot, flushSync, useState } from 'octane';
function Bomb(props) @{
	if (props.boom) throw new Error('phase5k-boom');
	<span id="phase5k-ok">{'ok'}</span>
}
function App() @{
	const [boom, setBoom] = useState(true);
	<main>
		@try {
			<Bomb boom={boom} />
		} @catch (_err, reset) {
			<button id="phase5k-reset" onClick={() => { setBoom(false); reset(); }}>{'retry'}</button>
		}
	</main>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const before = container.textContent;
	flushSync(() => container.querySelector('#phase5k-reset').click());
	const after = container.textContent;
	root.unmount();
	return { before, after, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(catchOnlyChunk)).toEqual({ before: 'retry', after: 'ok', empty: true });
		expect(catchOnlyRetained.has('requestReset')).toBe(true);

		// 5. Soundness: a dynamic string tag `<Tag ref={...} />` with no element
		//    descriptors still enables DESCRIPTOR_HOSTS_USED so its ref detaches
		//    on tag flip and unmount.
		const { chunk: stringTagRefChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function DynamicTag(props) @{
	const Tag = props.tag;
	<Tag ref={props.onRef}>{'hi'}</Tag>
}
export function run(container) {
	const root = createRoot(container);
	const log = [];
	const onRef = (el) => log.push(el ? el.tagName : null);
	flushSync(() => root.render(DynamicTag, { tag: 'b', onRef }));
	flushSync(() => root.render(DynamicTag, { tag: 'i', onRef }));
	root.unmount();
	return { log, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(stringTagRefChunk)).toEqual({
			log: ['B', null, 'I', null],
			empty: true,
		});
	});

	it('drops client-only hydration sub-drivers, forSlotLinks, and mapSlot depsEqual while keeping hydrating, mapSlot, and rollback paths sound', async () => {
		// 1. Client-only childSlot + positional list bundle drops hydration sub-drivers,
		//    forSlotLinks, and mapSlot depsEqual while rendering/updating cleanly.
		const { retained: clientRetained, chunk: clientChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function Host(props) @{
	<div id="phase5l-host">{props.children}</div>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(Host, { children: ['a', 'b'] }));
	const first = container.querySelector('#phase5l-host').textContent;
	flushSync(() => root.render(Host, { children: ['a', 'c', 'd'] }));
	const second = container.querySelector('#phase5l-host').textContent;
	flushSync(() => root.render(Host, { children: 'plain' }));
	const third = container.querySelector('#phase5l-host').textContent;
	root.unmount();
	return { first, second, third, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(clientChunk)).toEqual({
			first: 'ab',
			second: 'acd',
			third: 'plain',
			empty: true,
		});
		for (const name of [
			'ensureHydrationChildSlots',
			'ensureHydrationSlots',
			'forSlotLinks',
			'depsEqual',
		]) {
			expect(clientRetained.has(name), `client-only childSlot bundle should drop ${name}`).toBe(
				false,
			);
		}

		// 2. Soundness: hydrating a childSlot with an array and component still retains
		//    the hydration sub-drivers and adopts server DOM without rebuilding.
		const { retained: hydrateRetained, chunk: hydrateChunk } = await buildApp(
			`import { hydrateRoot, flushSync } from 'octane';
function Item(props) @{
	<span class="p5l-item">{props.text as string}</span>
}
function App(props) @{
	<div id="phase5l-ssr">{props.content}</div>
}
export function run(container) {
	container.innerHTML = '<!--3--><div id="phase5l-ssr"><!--[--><!--[--><span class="p5l-item">one</span><!--]--><!--[--><span class="p5l-item">two</span><!--]--><!--]--></div>';
	const firstSpan = container.querySelector('.p5l-item');
	const root = hydrateRoot(container, App, {
		content: [(_p, s) => Item({ text: 'one' }, s), (_p, s) => Item({ text: 'two' }, s)],
	});
	const adopted = container.querySelector('.p5l-item') === firstSpan;
	flushSync(() => root.render(App, { content: 'updated' }));
	const after = container.querySelector('#phase5l-ssr').textContent;
	root.unmount();
	return { adopted, after, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(hydrateChunk)).toEqual({ adopted: true, after: 'updated', empty: true });
		expect(hydrateRetained.has('ensureHydrationChildSlots')).toBe(true);
		expect(hydrateRetained.has('ensureHydrationSlots')).toBe(true);

		// 3. Soundness: compiled JSX array.map() (`mapSlot`) with closed-over deps enables
		//    MAP_SLOTS_USED, retains depsEqual, and updates rows when deps change.
		const { retained: mapRetained, chunk: mapChunk } = await buildApp(
			`/** @jsxImportSource octane */
import { createRoot, flushSync, useState } from 'octane';
function App() {
	const [prefix, setPrefix] = useState('p1');
	const [items, setItems] = useState([{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }]);
	return (
		<div>
			<button id="p5l-dep" onClick={() => setPrefix('p2')}>dep</button>
			<button id="p5l-rev" onClick={() => setItems([...items].reverse())}>rev</button>
			<ul id="p5l-map">{items.map((item) => <li key={item.id}>{prefix}:{item.label}</li>)}</ul>
		</div>
	);
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(<App />));
	const initial = container.querySelector('#p5l-map').textContent;
	flushSync(() => container.querySelector('#p5l-dep').click());
	const afterDep = container.querySelector('#p5l-map').textContent;
	flushSync(() => container.querySelector('#p5l-rev').click());
	const afterRev = container.querySelector('#p5l-map').textContent;
	root.unmount();
	return { initial, afterDep, afterRev, empty: container.childNodes.length === 0 };
}`,
			{},
			'entry.tsx',
		);
		expect(await run(mapChunk)).toEqual({
			initial: 'p1:Ap1:B',
			afterDep: 'p2:Ap2:B',
			afterRev: 'p2:Bp2:A',
			empty: true,
		});
		expect(mapRetained.has('depsEqual')).toBe(true);

		// 4. Soundness: keyed list inside a transition that suspends retains forSlotLinks
		//    and rolls back a middle insertion cleanly until the suspension resolves.
		const { retained: rollbackRetained, chunk: rollbackChunk } = await buildApp(
			`import { createRoot, flushSync, startTransition, Suspense, use, useState } from 'octane';
let resolveGate;
const gate = new Promise((r) => { resolveGate = r; });
function Row(props) @{
	if (props.item === 'B') use(gate);
	<li>{props.item as string}</li>
}
function App() @{
	const [items, setItems] = useState(['A', 'C']);
	<div>
		<button id="p5l-ins" onClick={() => startTransition(() => setItems(['A', 'B', 'C']))}>{'ins'}</button>
		<Suspense fallback={<span>{'loading'}</span>}>
			<ul id="p5l-list">@for (const item of items; key item) { <Row item={item} /> }</ul>
		</Suspense>
	</div>
}
export async function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const before = container.querySelector('#p5l-list').textContent;
	container.querySelector('#p5l-ins').click();
	await Promise.resolve();
	await new Promise((r) => setTimeout(r, 20));
	const whileHeld = container.querySelector('#p5l-list').textContent;
	resolveGate('ok');
	await gate;
	await new Promise((r) => setTimeout(r, 20));
	const afterResolve = container.querySelector('#p5l-list').textContent;
	root.unmount();
	return { before, whileHeld, afterResolve, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(rollbackChunk)).toEqual({
			before: 'AC',
			whileHeld: 'AC',
			afterResolve: 'ABC',
			empty: true,
		});
		expect(rollbackRetained.has('forSlotLinks')).toBe(true);
	});

	it('drops focus preservation, keyed reorder, memo-ancestry promotion, branch retargeting, raw-HTML, and store-sync paths from non-keyed childSlot bundles while keeping each capability sound when used', async () => {
		// 1. Non-keyed client-only childSlot app with flat + nested arrays drops
		//    focus preservation, LIS/moveBlockBefore, promoteMemoAncestry/forEachSubtreeChild,
		//    markerlessBranchRoots, dangerouslySetInnerHTMLOwnsChild, and drainStoreSyncs
		//    while reconciling updates, append/pop, nested insert/remove, and empty<->fill cleanly.
		const { retained: plainRetained, chunk: plainChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function App(props) @{
	<div id="p5m-box">{props.content}</div>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App, { content: [['a', 'b'], ['c']] }));
	const step1 = container.querySelector('#p5m-box').textContent;
	flushSync(() => root.render(App, { content: [['a'], ['c', 'd']] }));
	const step2 = container.querySelector('#p5m-box').textContent;
	flushSync(() => root.render(App, { content: [] }));
	const step3 = container.querySelector('#p5m-box').textContent;
	flushSync(() => root.render(App, { content: ['x', 'y'] }));
	const step4 = container.querySelector('#p5m-box').textContent;
	root.unmount();
	return { step1, step2, step3, step4, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(plainChunk)).toEqual({
			step1: 'abc',
			step2: 'acd',
			step3: '',
			step4: 'xy',
			empty: true,
		});
		for (const name of [
			'captureFocusSelection',
			'captureContentEditableSelection',
			'restoreFocusSelection',
			'lis',
			'moveBlockBefore',
			'promoteMemoAncestry',
			'forEachSubtreeChild',
			'markerlessBranchRoots',
			'dangerouslySetInnerHTMLOwnsChild',
			'drainStoreSyncs',
		]) {
			expect(plainRetained.has(name), `plain childSlot app should drop ${name}`).toBe(false);
		}

		// 2. Soundness: keyed component descriptor array installs focus preservation
		//    and retains lis/moveBlockBefore, preserving focus on an input across a reorder.
		const { retained: keyedRetained, chunk: keyedChunk } = await buildApp(
			`/** @jsxImportSource octane */
import { createRoot, flushSync, useState } from 'octane';
function Row(props) @{
	<input id={'p5m-' + props.id} value={props.id as string} />
}
function App() {
	const [order, setOrder] = useState(['a', 'b', 'c']);
	return (
		<div>
			<button id="p5m-rev" onClick={() => setOrder(['c', 'b', 'a'])}>rev</button>
			<div id="p5m-rows">{order.map((id) => <Row key={id} id={id} />)}</div>
		</div>
	);
}
export function run(container) {
	const root = createRoot(container);
	document.body.appendChild(container);
	try {
		flushSync(() => root.render(<App />));
		const inputA = container.querySelector('#p5m-a');
		inputA.focus();
		const focusedBefore = document.activeElement === inputA;
		flushSync(() => container.querySelector('#p5m-rev').click());
		const focusedAfter = document.activeElement === inputA;
		const ids = [...container.querySelectorAll('#p5m-rows input')].map((el) => el.id);
		root.unmount();
		return { focusedBefore, focusedAfter, ids, empty: container.childNodes.length === 0 };
	} finally {
		container.remove();
	}
}`,
			{},
			'entry.tsx',
		);
		expect(await run(keyedChunk)).toEqual({
			focusedBefore: true,
			focusedAfter: true,
			ids: ['p5m-c', 'p5m-b', 'p5m-a'],
			empty: true,
		});
		expect(keyedRetained.has('captureFocusSelection')).toBe(true);
		expect(keyedRetained.has('restoreFocusSelection')).toBe(true);
		expect(keyedRetained.has('lis')).toBe(true);
		expect(keyedRetained.has('moveBlockBefore')).toBe(true);

		// 3. Soundness: Context + memo retains promoteMemoAncestry and forEachSubtreeChild
		//    and propagates context updates through a memoized boundary.
		const { retained: ctxRetained, chunk: ctxChunk } = await buildApp(
			`import { createContext, createRoot, flushSync, memo, useContext, useState } from 'octane';
const Theme = createContext('light');
function Leaf() @{
	const theme = useContext(Theme);
	<span id="p5m-theme">{theme as string}</span>
}
const Wall = memo(function Wall() @{
	<Leaf />
});
function App() @{
	const [theme, setTheme] = useState('light');
	<div>
		<button id="p5m-toggle" onClick={() => setTheme('dark')}>{'go'}</button>
		<Theme value={theme}><Wall /></Theme>
	</div>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const before = container.querySelector('#p5m-theme').textContent;
	flushSync(() => container.querySelector('#p5m-toggle').click());
	const after = container.querySelector('#p5m-theme').textContent;
	root.unmount();
	return { before, after, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(ctxChunk)).toEqual({ before: 'light', after: 'dark', empty: true });
		expect(ctxRetained.has('promoteMemoAncestry')).toBe(true);
		expect(ctxRetained.has('forEachSubtreeChild')).toBe(true);

		// 4. Soundness: dangerouslySetInnerHTML and useSyncExternalStore arm their
		//    hoisted flags and retain dangerouslySetInnerHTMLOwnsChild / drainStoreSyncs.
		const { retained: capRetained, chunk: capChunk } = await buildApp(
			`import { createRoot, flushSync, useSyncExternalStore } from 'octane';
import { drainPassiveEffects } from 'octane/internal/client';
let value = 'v1';
const listeners = new Set();
const subscribe = (cb) => {
	listeners.add(cb);
	return () => listeners.delete(cb);
};
function App() @{
	const snap = useSyncExternalStore(subscribe, () => value);
	<div>
		<span id="p5m-snap">{snap as string}</span>
		<div id="p5m-html" dangerouslySetInnerHTML={{ __html: '<b>' + snap + '</b>' }} />
	</div>
}
export function run(container) {
	value = 'v1';
	listeners.clear();
	const root = createRoot(container);
	flushSync(() => root.render(App));
	drainPassiveEffects();
	const beforeSnap = container.querySelector('#p5m-snap').textContent;
	const beforeHtml = container.querySelector('#p5m-html').innerHTML;
	value = 'v2';
	flushSync(() => {
		for (const cb of listeners) cb();
	});
	const afterSnap = container.querySelector('#p5m-snap').textContent;
	const afterHtml = container.querySelector('#p5m-html').innerHTML;
	root.unmount();
	return { beforeSnap, beforeHtml, afterSnap, afterHtml, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(capChunk)).toEqual({
			beforeSnap: 'v1',
			beforeHtml: '<b>v1</b>',
			afterSnap: 'v2',
			afterHtml: '<b>v2</b>',
			empty: true,
		});
		expect(capRetained.has('drainStoreSyncs')).toBe(true);
	});

	it('decouples Activity visibility and lazy ref/portal/effect tracking from Suspense while keeping both initialization orders and full Activity capabilities sound', async () => {
		// 1. Activity-only bundle drops the Suspense/Try/Catch visibility driver,
		//    rollbackTransitionJournal, and unused ref/portal/insertion-effect registration
		//    while toggling hidden<->visible and updating state while hidden.
		const { retained: activityRetained, chunk: activityChunk } = await buildApp(
			`import { Activity, createRoot, flushSync, useState } from 'octane';
function Body(props) @{
	const [n, setN] = useState(0);
	<div id="p5n-body">
		<span id="p5n-val">{props.label + ':' + n}</span>
		<button id="p5n-inc" onClick={() => setN((v) => v + 1)}>{'+'}</button>
	</div>
}
function App() @{
	const [mode, setMode] = useState('hidden');
	const [label, setLabel] = useState('a');
	<div>
		<button id="p5n-mode" onClick={() => setMode((m) => (m === 'hidden' ? 'visible' : 'hidden'))}>{'m'}</button>
		<button id="p5n-lbl" onClick={() => setLabel('b')}>{'l'}</button>
		<Activity mode={mode}><Body label={label} /></Activity>
	</div>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const body = container.querySelector('#p5n-body');
	const hidden1 = body.style.display === 'none';
	flushSync(() => container.querySelector('#p5n-lbl').click());
	const hiddenUpdated = container.querySelector('#p5n-val').textContent === 'b:0' && body.style.display === 'none';
	flushSync(() => container.querySelector('#p5n-mode').click());
	const shown = body.style.display === '';
	flushSync(() => container.querySelector('#p5n-inc').click());
	const afterInc = container.querySelector('#p5n-val').textContent;
	flushSync(() => container.querySelector('#p5n-mode').click());
	const rehidden = body.style.display === 'none';
	root.unmount();
	return { hidden1, hiddenUpdated, shown, afterInc, rehidden, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(activityChunk)).toEqual({
			hidden1: true,
			hiddenUpdated: true,
			shown: true,
			afterInc: 'b:1',
			rehidden: true,
			empty: true,
		});
		for (const name of [
			'tryBlockCore',
			'mountTry',
			'handleSuspense',
			'switchToCatch',
			'switchToCatchInner',
			'commitResumeInner',
			'attemptHiddenReveal',
			'attemptHiddenRevealInner',
			'renderVisibleTry',
			'wrapVisibleTrySlice',
			'hideTryContentAndMountPending',
			'findScheduledVisibilityOwner',
			'findSuspenseHiddenTry',
			'findTryHandler',
			'dropCaptureWindow',
			'rollbackTransitionJournal',
			'hideActivityRefs',
			'deactivateScope',
			'suspendHiddenActivity',
			'withholdHiddenActivityInsertions',
		]) {
			expect(activityRetained.has(name), `activity-only app should drop ${name}`).toBe(false);
		}

		// 2. Soundness: Activity hides FIRST, then Suspense mounts, suspends, and reveals
		//    (ensures ensureScheduledVisibilityDriver upgrades the Activity driver in place
		//    without losing rehide/retryActivity).
		const { retained: orderARetained, chunk: orderAChunk } = await buildApp(
			`import { Activity, Suspense, createRoot, flushSync, use, useState } from 'octane';
let resolveGate;
const gate = new Promise((r) => { resolveGate = r; });
function AsyncLeaf() @{
	const text = use(gate);
	<span id="p5n-async">{text as string}</span>
}
function HiddenPanel(props) @{
	<div id="p5n-panel">{props.msg as string}</div>
}
function App() @{
	const [showSuspense, setShowSuspense] = useState(false);
	const [msg, setMsg] = useState('v1');
	<div>
		<button id="p5n-open" onClick={() => setShowSuspense(true)}>{'open'}</button>
		<button id="p5n-msg" onClick={() => setMsg('v2')}>{'msg'}</button>
		<Activity mode="hidden"><HiddenPanel msg={msg} /></Activity>
		@if (showSuspense) {
			<Suspense fallback={<span id="p5n-fb">{'loading'}</span>}>
				<AsyncLeaf />
			</Suspense>
		}
	</div>
}
export async function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	flushSync(() => container.querySelector('#p5n-open').click());
	const fallback = container.querySelector('#p5n-fb')?.textContent ?? null;
	resolveGate('ready');
	await gate;
	await new Promise((r) => setTimeout(r, 20));
	const resolved = container.querySelector('#p5n-async')?.textContent ?? null;
	flushSync(() => container.querySelector('#p5n-msg').click());
	const panel = container.querySelector('#p5n-panel');
	const stillHidden = panel.textContent === 'v2' && panel.style.display === 'none';
	root.unmount();
	return { fallback, resolved, stillHidden, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(orderAChunk)).toEqual({
			fallback: 'loading',
			resolved: 'ready',
			stillHidden: true,
			empty: true,
		});
		expect(orderARetained.has('attemptHiddenReveal')).toBe(true);
		expect(orderARetained.has('findScheduledVisibilityOwner')).toBe(true);

		// 3. Soundness: Activity with ref, useInsertionEffect, useLayoutEffect, and createPortal
		//    lazily activates ref/portal/effect tracking and disconnects/reconnects cleanly.
		const { retained: fullActRetained, chunk: fullActChunk } = await buildApp(
			`import { Activity, createPortal, createRoot, flushSync, useInsertionEffect, useLayoutEffect, useState } from 'octane';
const log = [];
function Inner(props) @{
	useInsertionEffect(() => {
		log.push('ins+');
		return () => log.push('ins-');
	}, []);
	useLayoutEffect(() => {
		log.push('lay+');
		return () => log.push('lay-');
	}, []);
	<div id="p5n-inner" ref={(el) => log.push(el ? 'ref+' : 'ref-')}>
		{createPortal(<em id="p5n-portal">{'p'}</em>, props.portalHost)}
	</div>
}
function App(props) @{
	const [mode, setMode] = useState('visible');
	<div>
		<button id="p5n-tog" onClick={() => setMode((m) => (m === 'visible' ? 'hidden' : 'visible'))}>{'t'}</button>
		<Activity mode={mode}><Inner portalHost={props.portalHost} /></Activity>
	</div>
}
export function run(container) {
	log.length = 0;
	const portalHost = document.createElement('div');
	const root = createRoot(container);
	flushSync(() => root.render(App, { portalHost }));
	const portalVisibleBefore = portalHost.querySelector('#p5n-portal').style.display === '';
	flushSync(() => container.querySelector('#p5n-tog').click());
	const portalHidden = portalHost.querySelector('#p5n-portal').style.display === 'none';
	flushSync(() => container.querySelector('#p5n-tog').click());
	const portalShownAgain = portalHost.querySelector('#p5n-portal').style.display === '';
	root.unmount();
	return { portalVisibleBefore, portalHidden, portalShownAgain, log: [...log], empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(fullActChunk)).toEqual({
			portalVisibleBefore: true,
			portalHidden: true,
			portalShownAgain: true,
			log: ['ins+', 'ref+', 'lay+', 'lay-', 'ref-', 'ref+', 'lay+', 'ins-', 'lay-', 'ref-'],
			empty: true,
		});
		expect(fullActRetained.has('hideActivityRefs')).toBe(true);
		expect(fullActRetained.has('deactivateScope')).toBe(true);
	});

	it('drops focus, keyed-reorder, and ordered-input paths from unkeyed descriptors and non-input dynamic tags while keeping keyed, spread, Children, and input-prop paths sound', async () => {
		// 1. Unkeyed component descriptors in renderable holes drop focus preservation,
		//    keyed list reordering (lis/moveBlockBefore), and ordered input props.
		const { retained: unkeyedRetained, chunk: unkeyedChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function Badge(props) @{
	<em id="p5o-badge">{props.label as string}</em>
}
function Status(props) {
	return props.ready ? <Badge label="ready" /> : 'pending';
}
function App(props) @{
	<section id="p5o-box">
		<p>{props.items}</p>
		<Status ready={props.items.length > 1} />
	</section>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App, { items: ['a'] }));
	const before = container.textContent;
	flushSync(() => root.render(App, { items: ['a', 'b'] }));
	const after = container.textContent;
	root.unmount();
	return { before, after, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(unkeyedChunk)).toEqual({
			before: 'apending',
			after: 'abready',
			empty: true,
		});
		for (const name of [
			'captureFocusSelection',
			'captureContentEditableSelection',
			'restoreFocusSelection',
			'lis',
			'moveBlockBefore',
			'setInputProps',
			'isOrderedInputProp',
		]) {
			expect(unkeyedRetained.has(name), `unkeyed descriptor app should drop ${name}`).toBe(false);
		}

		// 2. JSX component wrappers/sentinels (Suspense, lazy, const arrow) and a
		//    dynamic tag with no ordered input props omit ordered input props and
		//    keyed list reordering.
		const { retained: jsxWrapperRetained, chunk: jsxWrapperChunk } = await buildApp(
			`/** @jsxImportSource octane */
import { Suspense, createRoot, flushSync, lazy } from 'octane';
const LazyLeaf = lazy(() => Promise.resolve({ default: Leaf }));
function Leaf(props) {
	return <span id="p5o-leaf">{props.text}</span>;
}
const Shell = (props) => {
	const Tag = props.tag;
	return (
		<Suspense fallback={<p>loading</p>}>
			<Tag id="p5o-dyn">
				<Leaf text={props.text} />
			</Tag>
		</Suspense>
	);
};
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(<Shell tag="section" text="hello" />));
	const tag = container.querySelector('#p5o-dyn')?.tagName;
	const text = container.querySelector('#p5o-leaf')?.textContent;
	void LazyLeaf;
	root.unmount();
	return { tag, text, empty: container.childNodes.length === 0 };
}`,
			{},
			'entry.tsx',
		);
		expect(await run(jsxWrapperChunk)).toEqual({
			tag: 'SECTION',
			text: 'hello',
			empty: true,
		});
		for (const name of ['setInputProps', 'isOrderedInputProp', 'lis']) {
			expect(
				jsxWrapperRetained.has(name),
				`non-input unkeyed JSX wrapper app should drop ${name}`,
			).toBe(false);
		}

		// 3. Soundness: spread component descriptor, Children.toArray synthesized keys,
		//    and dynamic tag with ordered input props all retain their capabilities.
		const { retained: spreadKeyRetained, chunk: spreadKeyChunk } = await buildApp(
			`/** @jsxImportSource octane */
import { createRoot, flushSync, useState } from 'octane';
function Row(props) @{
	<input id={'p5o-s-' + props.id} value={props.id as string} />
}
function App() {
	const [order, setOrder] = useState(['a', 'b', 'c']);
	return (
		<div>
			<button id="p5o-rev" onClick={() => setOrder(['c', 'b', 'a'])}>rev</button>
			<div id="p5o-rows">
				{order.map((id) => {
					const rowProps = { key: id, id };
					return <Row {...rowProps} />;
				})}
			</div>
		</div>
	);
}
export function run(container) {
	const root = createRoot(container);
	document.body.appendChild(container);
	try {
		flushSync(() => root.render(<App />));
		const inputA = container.querySelector('#p5o-s-a');
		inputA.focus();
		const focusedBefore = document.activeElement === inputA;
		flushSync(() => container.querySelector('#p5o-rev').click());
		const focusedAfter = document.activeElement === inputA;
		const ids = [...container.querySelectorAll('#p5o-rows input')].map((el) => el.id);
		root.unmount();
		return { focusedBefore, focusedAfter, ids, empty: container.childNodes.length === 0 };
	} finally {
		container.remove();
	}
}`,
			{},
			'entry.tsx',
		);
		expect(await run(spreadKeyChunk)).toEqual({
			focusedBefore: true,
			focusedAfter: true,
			ids: ['p5o-s-c', 'p5o-s-b', 'p5o-s-a'],
			empty: true,
		});
		expect(spreadKeyRetained.has('captureFocusSelection')).toBe(true);
		expect(spreadKeyRetained.has('lis')).toBe(true);
		expect(spreadKeyRetained.has('moveBlockBefore')).toBe(true);

		const { retained: dynamicInputRetained, chunk: dynamicInputChunk } = await buildApp(
			`/** @jsxImportSource octane */
import { Children, createRoot, flushSync, useState } from 'octane';
function App() {
	const [checked, setChecked] = useState(true);
	const Tag = 'input';
	const items = Children.toArray([<span key="1">one</span>, <span key="2">two</span>]);
	return (
		<div>
			<Tag id="p5o-check" type="checkbox" checked={checked} onChange={() => setChecked((v) => !v)} />
			<div id="p5o-items">{items}</div>
		</div>
	);
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(<App />));
	const input = container.querySelector('#p5o-check');
	const initialChecked = input.checked;
	const text = container.querySelector('#p5o-items').textContent;
	root.unmount();
	return { initialChecked, text, empty: container.childNodes.length === 0 };
}`,
			{},
			'entry.tsx',
		);
		expect(await run(dynamicInputChunk)).toEqual({
			initialChecked: true,
			text: 'onetwo',
			empty: true,
		});
		expect(dynamicInputRetained.has('setInputProps')).toBe(true);
		expect(dynamicInputRetained.has('lis')).toBe(true);
		expect(dynamicInputRetained.has('captureFocusSelection')).toBe(true);

		// 4. Soundness: compiled `.map()` with destructured row bindings (no `@for`)
		//    retains `refreshMatchingRowBindings` via `MAP_SLOTS_USED` so surviving
		//    rows with stable item identity refresh mutated destructured fields.
		const { retained: mapBindingsRetained, chunk: mapBindingsChunk } = await buildApp(
			`import { createRoot, flushSync, useState } from 'octane';
function App() @{
	const [rows, setRows] = useState([
		{ id: 1, label: 'old' },
		{ id: 2, label: 'keep' },
	]);
	<div id="p5o-map">
		<button id="p5o-mut" onClick={() => setRows((prev) => { prev[0].label = 'new'; return prev.slice(); })}>
			{'mut'}
		</button>
		<ul id="p5o-list">
			{rows.map(({ id, label }) => <li key={id}>{label as string}</li>)}
		</ul>
	</div>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const before = container.querySelector('#p5o-list').textContent;
	flushSync(() => container.querySelector('#p5o-mut').click());
	const after = container.querySelector('#p5o-list').textContent;
	root.unmount();
	return { before, after, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(mapBindingsChunk)).toEqual({
			before: 'oldkeep',
			after: 'newkeep',
			empty: true,
		});
		expect(mapBindingsRetained.has('refreshMatchingRowBindings')).toBe(true);
	});

	it('drops native-read witnesses on read-free signal declarations, lazy graphBridge, and stored-state helpers in writable-only signal bundles while keeping witnessed initializers, transitions, and derived/transaction graphs sound', async () => {
		// 1. Writable-only signal$(0) without transitions drops witness attachment,
		//    graphBridge, restorePending, and stored-state machinery while keeping
		//    handle identity across re-renders and reactive updates.
		const { retained: writableRetained, chunk: writableChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { signal$ } from 'octane/signals';
const seenHandles = [];
function Counter(props) @{
	const count$ = signal$(0);
	seenHandles.push(count$);
	<button id="p5p-btn" onClick={() => count$.set(count$.get() + 1)}>
		{props.prefix + ':' + count$.get()}
	</button>
}
export function run(container) {
	seenHandles.length = 0;
	const root = createRoot(container);
	flushSync(() => root.render(Counter, { prefix: 'a' }));
	const before = container.querySelector('#p5p-btn').textContent;
	flushSync(() => container.querySelector('#p5p-btn').click());
	const afterClick = container.querySelector('#p5p-btn').textContent;
	flushSync(() => root.render(Counter, { prefix: 'b' }));
	const afterProp = container.querySelector('#p5p-btn').textContent;
	const sameHandle = seenHandles.length >= 2 && seenHandles[0] === seenHandles[seenHandles.length - 1];
	root.unmount();
	return { before, afterClick, afterProp, sameHandle, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(writableChunk)).toEqual({
			before: 'a:0',
			afterClick: 'a:1',
			afterProp: 'b:1',
			sameHandle: true,
			empty: true,
		});
		for (const name of [
			'attachNativeReadWitnesses',
			'buildGraphBridge',
			'restorePending',
			'publishNode',
			'commitState',
			'sameState',
			'isPlainReady',
			'releaseRetention',
			'invalidateNode',
		]) {
			expect(writableRetained.has(name), `writable-only signal app should drop ${name}`).toBe(
				false,
			);
		}

		// 2. Soundness: auto-calculated expression reading a signal under Strong
		//    mode retains attachNativeReadWitnesses and stays reactive when the
		//    source signal updates.
		const { retained: witnessedRetained, chunk: witnessedChunk } = await buildApp(
			`'use strong';
import { createRoot, flushSync } from 'octane';
import { signal$ } from 'octane/signals';
const source$ = signal$(10);
function readDoubled$() {
	return source$.get() * 2;
}
function App() @{
	const doubled = readDoubled$();
	<div id="p5p-w">
		<span id="p5p-wval">{String(doubled) as string}</span>
		<button id="p5p-wbtn" onClick={() => source$.set(source$.get() + 5)}>{'inc'}</button>
	</div>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const before = container.querySelector('#p5p-wval').textContent;
	flushSync(() => container.querySelector('#p5p-wbtn').click());
	const after = container.querySelector('#p5p-wval').textContent;
	root.unmount();
	return { before, after, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(witnessedChunk)).toEqual({ before: '20', after: '30', empty: true });
		expect(witnessedRetained.has('attachNativeReadWitnesses')).toBe(true);

		// 3. Soundness: signal$ + derived$ + startTransition lazily installs graphBridge
		//    and stored states, and forks/commits transition signal writes cleanly.
		const { retained: txRetained, chunk: txChunk } = await buildApp(
			`import { createRoot, flushSync, startTransition } from 'octane';
import { derived$, signal$ } from 'octane/signals';
function App() @{
	const count$ = signal$(1);
	const doubled$ = derived$(() => count$.get() * 2);
	<button id="p5p-tx" onClick={() => startTransition(() => count$.set(count$.get() + 1))}>
		{String(doubled$.get()) as string}
	</button>
}
export async function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const before = container.querySelector('#p5p-tx').textContent;
	container.querySelector('#p5p-tx').click();
	const deadline = performance.now() + 2000;
	while (container.querySelector('#p5p-tx').textContent === before && performance.now() < deadline) {
		await new Promise((r) => setTimeout(r, 10));
	}
	const after = container.querySelector('#p5p-tx').textContent;
	root.unmount();
	return { before, after, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(txChunk)).toEqual({ before: '2', after: '4', empty: true });
		expect(txRetained.has('buildGraphBridge')).toBe(true);
		expect(txRetained.has('publishNode')).toBe(true);
		expect(txRetained.has('sameState')).toBe(true);
		expect(txRetained.has('attachNativeReadWitnesses')).toBe(false);
	});

	it('drops focus, Activity tracking/portal helpers, drainCommitRefs, and form-control spread checks when unused while keeping ref commits, Activity unmount/remount, and form spreads sound', async () => {
		// 1. Plain Activity (no @for, refs, insertion effects, or portals) drops focus
		//    preservation, Activity tracking/portal helpers, and drainCommitRefs while
		//    preserving state across visible -> hidden -> visible toggles.
		const { retained: actRetained, chunk: actChunk } = await buildApp(
			`import { Activity, createRoot, flushSync, useState } from 'octane';
function Panel() @{
	const [n, setN] = useState(0);
	<button id="p5q-inc" onClick={() => setN((v) => v + 1)}>{String(n) as string}</button>
}
function App() @{
	const [mode, setMode] = useState('visible');
	<div>
		<button id="p5q-tog" onClick={() => setMode((m) => (m === 'visible' ? 'hidden' : 'visible'))}>{'t'}</button>
		<Activity mode={mode}><Panel /></Activity>
	</div>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	flushSync(() => container.querySelector('#p5q-inc').click());
	flushSync(() => container.querySelector('#p5q-tog').click());
	const hiddenDisplay = container.querySelector('#p5q-inc').style.display;
	flushSync(() => container.querySelector('#p5q-tog').click());
	const shownDisplay = container.querySelector('#p5q-inc').style.display;
	const count = container.querySelector('#p5q-inc').textContent;
	root.unmount();
	return { hiddenDisplay, shownDisplay, count, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(actChunk)).toEqual({
			hiddenDisplay: 'none',
			shownDisplay: '',
			count: '1',
			empty: true,
		});
		for (const name of [
			'captureFocusSelection',
			'restoreFocusSelection',
			'drainQueueWithFocus',
			'registerActivityPortal',
			'registerActivityRef',
			'findActivityRefOwners',
			'registerActivityInsertionEffect',
			'nodeAfterPortalRange',
			'drainCommitRefs',
		]) {
			expect(actRetained.has(name), `plain Activity app should drop ${name}`).toBe(false);
		}

		// 2. Soundness: callback ref calling setState during commit retains drainCommitRefs
		//    and flushes the ref-caused state update cleanly, and detaches on unmount.
		const { retained: refRetained, chunk: refChunk } = await buildApp(
			`import { createRoot, flushSync, useState } from 'octane';
const events = [];
function App() @{
	const [tag, setTag] = useState('none');
	<div id="p5q-ref" ref={(el) => {
		events.push(el ? el.tagName : 'null');
		if (el && tag === 'none') setTag(el.tagName);
	}}>{tag as string}</div>
}
export function run(container) {
	events.length = 0;
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const text = container.querySelector('#p5q-ref').textContent;
	root.unmount();
	return { text, events: [...events], empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(refChunk)).toEqual({
			text: 'DIV',
			events: ['DIV', 'null', 'DIV', 'null'],
			empty: true,
		});
		expect(refRetained.has('drainCommitRefs')).toBe(true);

		// 3. Soundness: <Activity> unmount + same-tick remount preserves lazy ref tracking
		//    and portal/insertion-effect registration cleanly.
		const { retained: actFullRetained, chunk: actFullChunk } = await buildApp(
			`import { Activity, createPortal, createRoot, flushSync, useInsertionEffect } from 'octane';
const log = [];
function Leaf(props) @{
	useInsertionEffect(() => {
		log.push('ins+');
		return () => log.push('ins-');
	}, []);
	<div ref={(el) => log.push(el ? 'ref+' : 'ref-')}>
		{createPortal(<span id="p5q-p">{'ok'}</span>, props.portalHost)}
	</div>
}
function App(props) @{
	@if (props.show) {
		<Activity mode={props.mode}><Leaf portalHost={props.portalHost} /></Activity>
	}
}
export async function run(container) {
	log.length = 0;
	const portalHost = document.createElement('div');
	const root = createRoot(container);
	flushSync(() => root.render(App, { show: true, mode: 'visible', portalHost }));
	flushSync(() => root.render(App, { show: false, mode: 'visible', portalHost }));
	flushSync(() => root.render(App, { show: true, mode: 'visible', portalHost }));
	await Promise.resolve();
	flushSync(() => root.render(App, { show: true, mode: 'hidden', portalHost }));
	const portalHidden = portalHost.querySelector('#p5q-p').style.display === 'none';
	root.unmount();
	return { portalHidden, log: [...log], empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(actFullChunk)).toEqual({
			portalHidden: true,
			log: ['ins+', 'ref+', 'ins-', 'ref-', 'ins+', 'ref+', 'ref-', 'ins-'],
			empty: true,
		});
		expect(actFullRetained.has('registerActivityRef')).toBe(true);
		expect(actFullRetained.has('registerActivityInsertionEffect')).toBe(true);
		expect(actFullRetained.has('registerActivityPortal')).toBe(true);
		expect(actFullRetained.has('nodeAfterPortalRange')).toBe(true);

		// 4. Soundness: non-form spread drops isAggregatedFormControlProp/isInputControlProp
		//    while an input spread retains them and applies controlled value cleanly.
		const { retained: divSpreadRetained, chunk: divSpreadChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function Box(props) @{
	<div id="p5q-div" {...props.attrs} />
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(Box, { attrs: { 'data-x': '1' } }));
	const val = container.querySelector('#p5q-div').getAttribute('data-x');
	root.unmount();
	return { val, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(divSpreadChunk)).toEqual({ val: '1', empty: true });
		expect(divSpreadRetained.has('isAggregatedFormControlProp')).toBe(false);
		expect(divSpreadRetained.has('isInputControlProp')).toBe(false);

		const { retained: inputSpreadRetained, chunk: inputSpreadChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
function Field(props) @{
	<input id="p5q-in" {...props.attrs} />
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(Field, { attrs: { type: 'text', value: 'hello' } }));
	const val = container.querySelector('#p5q-in').value;
	root.unmount();
	return { val, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(inputSpreadChunk)).toEqual({ val: 'hello', empty: true });
		expect(inputSpreadRetained.has('isAggregatedFormControlProp')).toBe(true);
		expect(inputSpreadRetained.has('isInputControlProp')).toBe(true);
	});

	it('splits reconcileKeyed, placeRoots, and renderLiteListItem out of unkeyed childSlot bundles while keeping nested arrays, component state, safe list clears, suspending newly-mounted rows, keyed reorders, and portal children sound', async () => {
		// 1. Unkeyed array + nested array + mode switch to text drops keyed reconciler
		//    and batch-clear machinery while preserving unkeyed component state.
		const { retained: unkeyedRetained, chunk: unkeyedChunk } = await buildApp(
			`import { createRoot, flushSync, useState } from 'octane';
let nextId = 0;
function Tag(props) @{
	const [id] = useState(() => ++nextId);
	<span>{\`\${props.label}:\${id}\` as string}</span>
}
function List(props) @{
	<div id="p5r-list">{props.items}</div>
}
export function run(container) {
	nextId = 0;
	const root = createRoot(container);
	flushSync(() => root.render(List, { items: [[<Tag label="a" />, <Tag label="b" />], [<Tag label="c" />, <Tag label="d" />]] }));
	const s1 = container.querySelector('#p5r-list').textContent;
	flushSync(() => root.render(List, { items: [[<Tag label="a" />], [<Tag label="c2" />, <Tag label="d2" />, <Tag label="e" />]] }));
	const s2 = container.querySelector('#p5r-list').textContent;
	flushSync(() => root.render(List, { items: [] }));
	const s3 = container.querySelector('#p5r-list').textContent;
	flushSync(() => root.render(List, { items: ['x', 'y'] }));
	const s4 = container.querySelector('#p5r-list').textContent;
	flushSync(() => root.render(List, { items: 'plain' }));
	const s5 = container.querySelector('#p5r-list').textContent;
	root.unmount();
	return { s1, s2, s3, s4, s5, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(unkeyedChunk)).toEqual({
			s1: 'a:1b:2c:3d:4',
			s2: 'a:1c2:3d2:4e:5',
			s3: '',
			s4: 'xy',
			s5: 'plain',
			empty: true,
		});
		for (const name of ['reconcileKeyed', 'placeRoots', 'renderLiteListItem']) {
			expect(unkeyedRetained.has(name), `unkeyed childSlot app should drop ${name}`).toBe(false);
		}
		expect(unkeyedRetained.has('reconcileUnkeyed')).toBe(true);

		// 2. Keyed descriptor list retains reconcileKeyed and preserves state across reorders.
		const { retained: keyedRetained, chunk: keyedChunk } = await buildApp(
			`import { createRoot, flushSync, useState } from 'octane';
let nextId = 0;
function Row(props) @{
	const [id] = useState(() => ++nextId);
	<span>{\`\${props.label}:\${id}\` as string}</span>
}
function List(props) @{
	<div id="p5r-keyed">{props.items}</div>
}
export function run(container) {
	nextId = 0;
	const root = createRoot(container);
	flushSync(() => root.render(List, { items: [<Row key="a" label="a" />, <Row key="b" label="b" />] }));
	const s1 = container.querySelector('#p5r-keyed').textContent;
	flushSync(() => root.render(List, { items: [<Row key="b" label="B" />, <Row key="a" label="A" />] }));
	const s2 = container.querySelector('#p5r-keyed').textContent;
	root.unmount();
	return { s1, s2, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(keyedChunk)).toEqual({
			s1: 'a:1b:2',
			s2: 'B:2A:1',
			empty: true,
		});
		expect(keyedRetained.has('reconcileKeyed')).toBe(true);

		// 3. Portal descriptors inside arrays/host descriptors keep working when
		//    createPortal runs before any portal slot has mounted (PORTAL_CHILD guard).
		const { chunk: portalChunk } = await buildApp(
			`import { createPortal, createRoot, flushSync } from 'octane';
function App(props) @{
	<div id="p5r-host">{[createPortal(<span id="p5r-p">{props.text as string}</span>, props.target, 'k1')]}</div>
}
export function run(container) {
	const target = document.createElement('div');
	const root = createRoot(container);
	flushSync(() => root.render(App, { text: 'one', target }));
	const before = target.textContent;
	flushSync(() => root.render(App, { text: 'two', target }));
	const after = target.textContent;
	root.unmount();
	return { before, after, targetEmpty: target.childNodes.length === 0, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(portalChunk)).toEqual({
			before: 'one',
			after: 'two',
			targetEmpty: true,
			empty: true,
		});

		// 4. Unkeyed teardown/clear uses safe batch clear (clearItems teardown bracket:
		//    a throwing row cleanup still runs later rows' cleanups with DOM attached)
		//    and a newly mounted unkeyed row suspending under Suspense stops reconciling
		//    cleanly until resolved.
		const { chunk: clearBracketChunk } = await buildApp(
			`import { createRoot, flushSync, useLayoutEffect } from 'octane';
const log = [];
const errors = [];
function Row(props) @{
	useLayoutEffect(() => () => {
		const el = document.querySelector('#p5r-row-' + props.label);
		log.push('clean:' + props.label + ':' + Boolean(el && el.isConnected));
		if (props.fail) throw new Error('cleanup-' + props.label);
	}, []);
	<span id={'p5r-row-' + props.label as string}>{props.label as string}</span>
}
function App(props) @{
	<div id="p5r-clear">{props.items}</div>
}
export function run(container) {
	log.length = 0;
	errors.length = 0;
	document.body.appendChild(container);
	try {
		const root = createRoot(container, { onUncaughtError: (err) => errors.push(err.message) });
		flushSync(() => root.render(App, { items: [<Row label="a" fail={true} />, <Row label="b" fail={false} />] }));
		flushSync(() => root.render(App, { items: [] }));
		const afterEmpty = container.querySelector('#p5r-clear').textContent;
		flushSync(() => root.render(App, { items: [<Row label="c" fail={true} />, <Row label="d" fail={false} />] }));
		flushSync(() => root.render(App, { items: 'done' }));
		const afterSwitch = container.querySelector('#p5r-clear').textContent;
		root.unmount();
		return { afterEmpty, afterSwitch, log: [...log], errors: [...errors], empty: container.childNodes.length === 0 };
	} finally {
		container.remove();
	}
}`,
		);
		expect(await run(clearBracketChunk)).toEqual({
			afterEmpty: '',
			afterSwitch: 'done',
			log: ['clean:a:true', 'clean:b:true', 'clean:c:true', 'clean:d:true'],
			errors: ['cleanup-a', 'cleanup-c'],
			empty: true,
		});

		const { retained: suspenseUnkeyedRetained, chunk: suspenseUnkeyedChunk } = await buildApp(
			`import { Suspense, createRoot, flushSync, use } from 'octane';
const mounted = [];
function Row(props) @{
	mounted.push(props.label);
	<span>{props.label as string}</span>
}
function AsyncRow(props) @{
	const text = use(props.promise);
	<em>{text as string}</em>
}
function App(props) @{
	<div id="p5r-s">
		<Suspense fallback={<i id="p5r-fb">{'loading'}</i>}>
			{props.items}
		</Suspense>
	</div>
}
export async function run(container) {
	mounted.length = 0;
	let resolveRow;
	const p = new Promise((r) => { resolveRow = r; });
	const root = createRoot(container);
	flushSync(() => root.render(App, { items: [<Row label="a" />, <Row label="b" />] }));
	const s1 = container.querySelector('#p5r-s').textContent;
	flushSync(() => root.render(App, { items: [<Row label="a" />, <Row label="b" />, <AsyncRow promise={p} />, <Row label="d" />] }));
	const dMountedWhileSuspended = mounted.includes('d');
	const hasFallback = container.querySelector('#p5r-fb') !== null;
	resolveRow('ready');
	await p;
	const deadline = performance.now() + 2000;
	while (container.querySelector('#p5r-fb') !== null && performance.now() < deadline) {
		await new Promise((r) => setTimeout(r, 15));
	}
	flushSync(() => {});
	const fallbackGone = container.querySelector('#p5r-fb') === null;
	const resolved = container.querySelector('#p5r-s').textContent;
	root.unmount();
	return { s1, dMountedWhileSuspended, hasFallback, fallbackGone, resolved, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(suspenseUnkeyedChunk)).toEqual({
			s1: 'ab',
			dMountedWhileSuspended: false,
			hasFallback: true,
			fallbackGone: true,
			resolved: 'abreadyd',
			empty: true,
		});
		expect(suspenseUnkeyedRetained.has('reconcileKeyed')).toBe(false);
		expect(suspenseUnkeyedRetained.has('reconcileUnkeyed')).toBe(true);
	});

	it('Phase 5S: writable-only root signals drop stored-state, producer task queue, and structural key paths while preserving all signal semantics', async () => {
		// 1. Root writable signal$ exercises get/set/latest/snapshot/subscribe/retire
		//    while dropping stored-state, transition-task, and structural-key paths.
		const { chunk: counterChunk, retained: counterRetained } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { ScopeDisposedError, signal$ } from 'octane/signals';
const out = {};
let subCalls = 0;
let stopSub;
const checks = [];
function App() @{
	const count$ = signal$(1);
	<button
		id="p5s-btn"
		onClick={() => {
			if (checks.length > 0) {
				try { count$.latest(-1); } catch (e) { out.retiredError = e instanceof ScopeDisposedError; }
				try { count$.snapshot(); } catch (e) { out.retiredSnapError = e instanceof ScopeDisposedError; }
				return;
			}
			if (!stopSub) stopSub = count$.subscribe(() => { subCalls++; });
			out.latestBefore = count$.latest(-1);
			out.snapBefore = count$.snapshot();
			out.snapFrozen = Object.isFrozen(out.snapBefore);
			count$.set((n) => n + 1);
			out.latestAfter = count$.latest(-1);
			out.snapAfter = count$.snapshot();
		}}
	>
		{String(count$.get()) as string}
	</button>
}
export async function run(container) {
	subCalls = 0;
	stopSub = undefined;
	checks.length = 0;
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const btn = container.querySelector('#p5s-btn');
	const before = btn.textContent;
	btn.click();
	await Promise.resolve();
	const after = btn.textContent;
	stopSub();
	const handler = btn.$oclick;
	root.unmount();
	checks.push(1);
	handler();
	return {
		before,
		after,
		latestBefore: out.latestBefore,
		latestAfter: out.latestAfter,
		snapBefore: out.snapBefore,
		snapAfter: out.snapAfter,
		snapFrozen: out.snapFrozen,
		subCalls,
		retiredError: out.retiredError,
		retiredSnapError: out.retiredSnapError,
		empty: container.childNodes.length === 0,
	};
}`,
		);
		expect(await run(counterChunk)).toEqual({
			before: '1',
			after: '2',
			latestBefore: 1,
			latestAfter: 2,
			snapBefore: {
				status: 'ready',
				value: 1,
				refreshing: false,
				connection: 'none',
				complete: true,
			},
			snapAfter: {
				status: 'ready',
				value: 2,
				refreshing: false,
				connection: 'none',
				complete: true,
			},
			snapFrozen: true,
			subCalls: 1,
			retiredError: true,
			retiredSnapError: true,
			empty: true,
		});
		for (const { name } of PHASE5S_OPTIONAL_DECLARATIONS) {
			expect(
				counterRetained.has(name),
				`${name} should drop from writable-only root signal app`,
			).toBe(false);
		}

		// 2. Sibling child components and @for rows preserve distinct signal instances
		//    via STRUCTURAL_SIGNAL_INSTANCE_KEY_USED and FOR_SLOTS_USED.
		const { chunk: instancesChunk, retained: instancesRetained } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { signal$ } from 'octane/signals';
function Counter(props) @{
	const count$ = signal$(props.start);
	<button id={'p5s-c-' + props.id as string} onClick={() => count$.set(count$.get() + 1)}>
		{String(count$.get()) as string}
	</button>
}
function App() @{
	const rows = ['x', 'y'];
	<div>
		<Counter id="a" start={10} />
		<Counter id="b" start={20} />
		@for (const r of rows; key r) {
			const row$ = signal$(r);
			<button id={'p5s-r-' + r as string} onClick={() => row$.set(row$.get() + '!')}>
				{row$.get() as string}
			</button>
		}
	</div>
}
export async function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	container.querySelector('#p5s-c-a').click();
	container.querySelector('#p5s-r-y').click();
	await Promise.resolve();
	const result = {
		a: container.querySelector('#p5s-c-a').textContent,
		b: container.querySelector('#p5s-c-b').textContent,
		rx: container.querySelector('#p5s-r-x').textContent,
		ry: container.querySelector('#p5s-r-y').textContent,
	};
	root.unmount();
	return { ...result, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(instancesChunk)).toEqual({
			a: '11',
			b: '20',
			rx: 'x',
			ry: 'y!',
			empty: true,
		});
		expect(instancesRetained.has('structuralSignalInstanceKey')).toBe(true);

		// 3. Async derived$ producer publication lazily installs TRANSITION_TASK_DRIVER
		//    and query$.retry() installs ScopedNode.prototype.retry on demand.
		const { chunk: asyncChunk, retained: asyncRetained } = await buildApp(
			`import { createRoot, flushSync, Suspense } from 'octane';
import { derived$, query$ } from 'octane/signals';
let calls = 0;
let retryRef;
function App() @{
	const d$ = derived$(async () => 'async-ok');
	const q$ = query$(() => 'item', async (id) => {
		calls++;
		return id + ':' + calls;
	});
	retryRef = () => q$.retry({ pending: true });
	<Suspense fallback={<span id="p5s-fb">{'loading'}</span>}>
		<div id="p5s-out">{(d$.get() + '|' + q$.get()) as string}</div>
	</Suspense>
}
export async function run(container) {
	calls = 0;
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const wait = async (expected) => {
		const deadline = performance.now() + 2000;
		while (container.querySelector('#p5s-out')?.textContent !== expected && performance.now() < deadline) {
			await new Promise((r) => setTimeout(r, 15));
		}
	};
	await wait('async-ok|item:1');
	const first = container.querySelector('#p5s-out')?.textContent;
	retryRef();
	await wait('async-ok|item:2');
	const second = container.querySelector('#p5s-out')?.textContent;
	root.unmount();
	return { first, second, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(asyncChunk)).toEqual({
			first: 'async-ok|item:1',
			second: 'async-ok|item:2',
			empty: true,
		});
		expect(asyncRetained.has('retryNode')).toBe(true);
		expect(asyncRetained.has('queueTransitionBlock')).toBe(true);

		// 4. Hydrated writable-only app (NATIVE_ADOPTION_ENABLED without STORED_STATE_USED)
		//    clears materialized stored snapshots on writes and retirement.
		const { chunk: hydratedChunk } = await buildApp(
			`import { createRoot, flushSync, hydrateRoot } from 'octane';
import { signal$ } from 'octane/signals';
const out = {};
let checkRetired = false;
function App() @{
	const count$ = signal$(1);
	<button
		id="p5s-h-btn"
		onClick={() => {
			if (checkRetired) {
				try {
					out.retiredLatest = count$.latest(-1);
				} catch {
					out.retiredLatestThrew = true;
				}
				try {
					out.retiredSnap = count$.snapshot();
				} catch {
					out.retiredSnapThrew = true;
				}
				return;
			}
			out.latestBefore = count$.latest(-1);
			out.snapBefore = count$.snapshot().value;
			count$.set((n) => n + 1);
			out.latestAfter = count$.latest(-1);
			out.snapAfter = count$.snapshot().value;
		}}
	>
		{String(count$.get()) as string}
	</button>
}
export async function run(container) {
	checkRetired = false;
	const warm = document.createElement('div');
	const warmRoot = createRoot(warm);
	flushSync(() => warmRoot.render(App));
	warmRoot.unmount();
	container.innerHTML =
		'<!--3--><button id="p5s-h-btn">1</button><script type="application/json" data-octane-native-signals>{"version":1,"scopes":[]}</script>';
	const btn = container.querySelector('#p5s-h-btn');
	const root = hydrateRoot(container, <App />);
	const adopted = container.querySelector('#p5s-h-btn') === btn;
	flushSync(() => btn.click());
	const afterText = btn.textContent;
	const handler = btn.$oclick;
	root.unmount();
	checkRetired = true;
	handler();
	return {
		adopted,
		afterText,
		latestBefore: out.latestBefore,
		snapBefore: out.snapBefore,
		latestAfter: out.latestAfter,
		snapAfter: out.snapAfter,
		retiredLatestThrew: out.retiredLatestThrew === true,
		retiredSnapThrew: out.retiredSnapThrew === true,
	};
}`,
		);
		expect(await run(hydratedChunk)).toEqual({
			adopted: true,
			afterText: '2',
			latestBefore: 1,
			snapBefore: 1,
			latestAfter: 2,
			snapAfter: 2,
			retiredLatestThrew: true,
			retiredSnapThrew: true,
		});
	});

	it('Phase 5T: trims core host/epoch/handoff hooks and optional signal machinery while keeping watched, effects, children owners, transitions, and controlled presentation sound', async () => {
		// 1. Minimal writable-only signal counter drops all Phase 5T core and signal declarations.
		const { chunk: minimalChunk, retained: minimalRetained } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { signal$ } from 'octane/signals';
function App() @{
	const count$ = signal$(0);
	<button id="p5t-min" onClick={() => count$.set(count$.get() + 1)}>{String(count$.get()) as string}</button>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const before = container.querySelector('#p5t-min').textContent;
	flushSync(() => container.querySelector('#p5t-min').click());
	const after = container.querySelector('#p5t-min').textContent;
	root.unmount();
	return { before, after, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(minimalChunk)).toEqual({ before: '0', after: '1', empty: true });
		for (const { name } of [
			...PHASE5T_CORE_OPTIONAL_DECLARATIONS,
			...PHASE5T_SIGNAL_OPTIONAL_DECLARATIONS,
		]) {
			expect(
				minimalRetained.has(name),
				`${name} should drop from minimal writable-only signal app`,
			).toBe(false);
		}

		// 2. Public scope with watched(), scope.effect(), and debug trace works end to end.
		const { chunk: scopeChunk, retained: scopeRetained } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { createScope } from 'octane/signals';
export function run(container) {
	const log = [];
	const scope = createScope({ scopeKey: 'p5t-scope', debug: { traceLimit: 16 } });
	const count$ = scope.signal$('count', 1, {
		watched() {
			log.push('watch');
			return () => log.push('unwatch');
		},
	});
	const seen = [];
	scope.effect(() => {
		seen.push(count$.get());
		return () => log.push('effect-cleanup');
	});
	function View() @{
		<button id="p5t-scope-btn" onClick={() => count$.set(count$.get() + 1)}>
			{String(count$.get()) as string}
		</button>
	}
	const root = createRoot(container);
	flushSync(() => root.render(View));
	const before = container.querySelector('#p5t-scope-btn').textContent;
	flushSync(() => container.querySelector('#p5t-scope-btn').click());
	const after = container.querySelector('#p5t-scope-btn').textContent;
	const traceTypes = scope.inspect().trace.map((e) => e.type);
	root.unmount();
	scope.dispose();
	return { before, after, seen, log, hasWriteTrace: traceTypes.includes('write') };
}`,
		);
		expect(await run(scopeChunk)).toEqual({
			before: '1',
			after: '2',
			seen: [1, 2],
			log: ['watch', 'effect-cleanup', 'unwatch', 'effect-cleanup'],
			hasWriteTrace: true,
		});
		expect(scopeRetained.has('setObserverObserved')).toBe(true);
		expect(scopeRetained.has('stopScopeEffects')).toBe(true);

		// 3. Compiled children through a wrapper + Context preserve declaring signal owner,
		//    and startTransition updates a signal read before the first transition ran.
		const { chunk: transitionChunk, retained: transitionRetained } = await buildApp(
			`import { createContext, createRoot, flushSync, startTransition, useContext } from 'octane';
import { signal$ } from 'octane/signals';
const Theme = createContext('light');
function Wrapper(props) @{
	<Theme value={props.theme}>
		<section>{props.children}</section>
	</Theme>
}
function Card(props) @{
	const count$ = signal$(props.start);
	const theme = useContext(Theme);
	<Wrapper theme={props.theme}>
		<button
			id={'p5t-card-' + props.id as string}
			onClick={() => startTransition(() => count$.set(count$.get() + 1))}
		>
			{(theme + ':' + count$.get()) as string}
		</button>
	</Wrapper>
}
function App() @{
	<div>
		<Card id="a" start={1} theme="dark" />
		<Card id="b" start={10} theme="dark" />
	</div>
}
export async function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const before = [
		container.querySelector('#p5t-card-a').textContent,
		container.querySelector('#p5t-card-b').textContent,
	];
	const first = container.querySelector('#p5t-card-a');
	first.click();
	for (let i = 0; i < 200 && first.textContent === before[0]; i++) await new Promise((r) => setTimeout(r, 10));
	const after = [
		container.querySelector('#p5t-card-a').textContent,
		container.querySelector('#p5t-card-b').textContent,
	];
	root.unmount();
	return { before, after, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(transitionChunk)).toEqual({
			before: ['light:1', 'light:10'],
			after: ['light:2', 'light:10'],
			empty: true,
		});
		expect(transitionRetained.has('NATIVE_TRANSITION_CONSUMER')).toBe(true);
		expect(transitionRetained.has('bumpContextEpoch')).toBe(true);

		// 4. Controlled input + signal subscription dispatching an input event exercises
		//    presentNativeBatch / presentQueued.
		const { chunk: controlledChunk, retained: controlledRetained } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { signal$ } from 'octane/signals';
function App() @{
	const value$ = signal$('init');
	<input
		id="p5t-input"
		value={value$.get()}
		onInput={(e) => {
			if (e.target.value !== 'blocked') value$.set(e.target.value);
		}}
	/>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const input = container.querySelector('#p5t-input');
	input.value = 'ok';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	const accepted = input.value;
	input.value = 'blocked';
	input.dispatchEvent(new Event('input', { bubbles: true }));
	const restored = input.value;
	root.unmount();
	return { accepted, restored };
}`,
		);
		expect(await run(controlledChunk)).toEqual({ accepted: 'ok', restored: 'ok' });
		expect(controlledRetained.has('presentNativeBatch')).toBe(true);
		expect(controlledRetained.has('presentQueued')).toBe(true);

		// 5. NativeReadDriver installed while ROOT_SUSPENSE is still false still forwards
		//    suspended reads to retainNativeRetryReads once derived$ enables ROOT_SUSPENSE
		//    later, and lite parent stand-ins normalize cleanly.
		const { chunk: lateSuspenseChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { derived$, signal$ } from 'octane/signals';
const mode$ = signal$('wait');
const show$ = signal$(false);
let release;
function LazyReader() @{
	const mode = mode$.get();
	const data$ = derived$(() => {
		if (mode$.get() === 'wait') return new Promise((r) => { release = () => r('resolved'); });
		return 'fast:' + mode$.get();
	});
	<span id="p5t-late-out">{(mode + '|' + data$.get()) as string}</span>
}
function LiteWrap(props) @{
	<div id="p5t-lite">
		@if (props.show) {
			<LazyReader />
		}
	</div>
}
function App() @{
	const local$ = signal$(0);
	<div>
		<button id="p5t-show" onClick={() => show$.set(true)}>{String(show$.get()) as string}</button>
		<button id="p5t-fast" onClick={() => mode$.set('go')}>{String(local$.get()) as string}</button>
		<LiteWrap show={show$.get()} />
	</div>
}
export async function run(container) {
	const root = createRoot(container);
	// Initial mount reads only writable signals while ROOT_SUSPENSE is still false.
	flushSync(() => root.render(App));
	const initialOut = container.querySelector('#p5t-late-out');
	// Showing LazyReader installs derived$ (flipping ROOT_SUSPENSE true) and suspends.
	flushSync(() => container.querySelector('#p5t-show').click());
	const whileSuspended = container.querySelector('#p5t-late-out');
	// Mutating the writable signal read before suspension triggers retry via retainNativeRetryReads.
	flushSync(() => container.querySelector('#p5t-fast').click());
	for (let i = 0; i < 200 && !container.querySelector('#p5t-late-out'); i++) await new Promise((r) => setTimeout(r, 10));
	const afterFast = container.querySelector('#p5t-late-out')?.textContent ?? null;
	root.unmount();
	return {
		initialOut: initialOut === null,
		whileSuspended: whileSuspended === null,
		afterFast,
		empty: container.childNodes.length === 0,
	};
}`,
		);
		expect(await run(lateSuspenseChunk)).toEqual({
			initialOut: true,
			whileSuspended: true,
			afterFast: 'go|fast:go',
			empty: true,
		});
	});

	it('drops Suspense-only transition hold and discrete-reveal helpers from Suspense-free transition apps while keeping both init orders sound with Suspense', async () => {
		const { retained: noSuspenseRetained, chunk: noSuspenseChunk } = await buildApp(
			`import { Activity, createRoot, startTransition, useState } from 'octane';
function Rows(props) @{
	@for (const id of props.items; key id) {
		<li>{(props.label + ':' + id) as string}</li>
	}
}
function App() @{
	const [label, setLabel] = useState('v1');
	const items = label === 'v1' ? [0] : [0, 1, 2];
	<div>
		<button id="go" onClick={() => startTransition(() => setLabel('v2'))}>{'go'}</button>
		<ul id="list"><Activity mode="hidden"><Rows label={label} items={items} /></Activity></ul>
	</div>
}
export async function run(container) {
	const root = createRoot(container);
	root.render(App);
	container.querySelector('#go').click();
	const deadline = performance.now() + 2000;
	while (container.querySelectorAll('#list li').length !== 3) {
		if (performance.now() > deadline) throw new Error('transition timed out');
		await new Promise((r) => setTimeout(r, 10));
	}
	const texts = Array.from(container.querySelectorAll('#list li'), (el) => el.textContent);
	root.unmount();
	return texts;
}`,
		);
		expect(await run(noSuspenseChunk)).toEqual(['v2:0', 'v2:1', 'v2:2']);
		for (const dropped of [
			'retryTransitionHolder',
			'unsuspendTransitionHolder',
			'holdsUnrenderedTransition',
			'wakeHeldTransitions',
			'deferDiscreteHiddenReveal',
			'markDiscreteMicrotask',
		]) {
			expect(noSuspenseRetained.has(dropped), `unexpectedly retained ${dropped}`).toBe(false);
		}

		// Transition initialized before Suspense, and Suspense initialized before transition:
		// both must install TRANSITION_SUSPENSE_DRIVER and hold/reveal cleanly.
		const { chunk: bothOrdersChunk } = await buildApp(
			`import { createRoot, use, useState, useTransition } from 'octane';
function Reader(props) @{
	const val = use(props.resource);
	<span class="val">{val as string}</span>
}
function TransitionFirst(props) @{
	const [isPending, start] = useTransition();
	const [res, setRes] = useState(props.initial);
	<div id="tf">
		<span class="pending">{String(isPending) as string}</span>
		<button class="go" onClick={() => start(() => setRes(props.next))}>{'go'}</button>
		@try {
			<Reader resource={res} />
		} @pending {
			<span class="fb">{'loading'}</span>
		}
	</div>
}
export async function run(container) {
	let resolveNext;
	const initial = Promise.resolve('first');
	const next = new Promise((r) => { resolveNext = () => r('second'); });
	const root = createRoot(container);
	root.render(TransitionFirst, { initial, next });
	await new Promise((r) => setTimeout(r, 30));
	const before = container.querySelector('#tf .val')?.textContent;
	container.querySelector('#tf .go').click();
	await new Promise((r) => setTimeout(r, 30));
	const heldVal = container.querySelector('#tf .val')?.textContent;
	const heldPending = container.querySelector('#tf .pending')?.textContent;
	resolveNext();
	const deadline = performance.now() + 2000;
	while (container.querySelector('#tf .val')?.textContent !== 'second' || container.querySelector('#tf .pending')?.textContent !== 'false') {
		if (performance.now() > deadline) throw new Error('reveal timed out');
		await new Promise((r) => setTimeout(r, 10));
	}
	const afterVal = container.querySelector('#tf .val')?.textContent;
	const afterPending = container.querySelector('#tf .pending')?.textContent;
	root.unmount();
	return { before, heldVal, heldPending, afterVal, afterPending };
}`,
		);
		expect(await run(bothOrdersChunk)).toEqual({
			before: 'first',
			heldVal: 'first',
			heldPending: 'true',
			afterVal: 'second',
			afterPending: 'false',
		});
	});

	it('Phase 5U: sync-only scalar derived$ drops DerivedBinding, pending derived hooks, and scope adoption while preserving thrown thenables, Scope.derived$ suspension, transitions, and lifecycle freeze/resume', async () => {
		// 1. Scalar derived$ (using +, multi-statement scalar block, ++, and sequence expressions)
		//    updates across signal writes and prop-driven redeclarations while dropping async derived,
		//    pending transition hooks, and scope adoption.
		const { retained: scalarRetained, chunk: scalarChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { derived$, signal$ } from 'octane/signals';
const count$ = signal$(1);
function Card(props) @{
	const sum$ = derived$(() => count$.get() + props.step);
	const block$ = derived$(() => {
		let n = sum$.get();
		if (n > 5) return ++n;
		return (count$.get(), n + 10);
	});
	<div id="p5u-scalar">
		<span class="sum">{String(sum$.get()) as string}</span>
		<span class="block">{String(block$.get()) as string}</span>
		<button id="p5u-inc" onClick={() => count$.set((v) => v + 1)}>{'inc'}</button>
	</div>
}
export function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(Card, { step: 2 }));
		const initial = container.querySelector('.sum').textContent + '|' + container.querySelector('.block').textContent;
		flushSync(() => container.querySelector('#p5u-inc').click());
		const afterClick = container.querySelector('.sum').textContent + '|' + container.querySelector('.block').textContent;
		flushSync(() => root.render(Card, { step: 5 }));
		const afterProp = container.querySelector('.sum').textContent + '|' + container.querySelector('.block').textContent;
		return { initial, afterClick, afterProp };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(scalarChunk)).toEqual({
			initial: '3|13',
			afterClick: '4|14',
			afterProp: '7|8',
		});
		expect(scalarRetained.has('presentScalarView')).toBe(true);
		expect(scalarRetained.has('promoteDeclarationView')).toBe(true);
		expect(scalarRetained.has('suspendRootRender')).toBe(true);
		for (const dropped of [
			'DerivedBinding',
			'presentDerivedView',
			'installPendingDerived',
			'CandidateUnsupportedError',
			'applyDerivedBridge',
			'declarationViewFork',
			'initializeScopeRetention',
			'consumeScopeSeed',
			'initialScopeSeed',
			'retainedScopeSeed',
		]) {
			expect(scalarRetained.has(dropped), `scalar derived$ should drop ${dropped}`).toBe(false);
		}

		// 2a. A helper call throwing a raw thenable inside a scalar derived$ (+ and block)
		//     still drops DerivedBinding while suspending and resuming a Suspense-free root cleanly.
		const { retained: helperThrowRetained, chunk: helperThrowChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { derived$, signal$ } from 'octane/signals';
const ready$ = signal$(false);
let release;
const gate = new Promise((r) => { release = r; });
function readCache$() {
	if (!ready$.get()) throw gate;
	return 41;
}
function App(props) @{
	const plus$ = derived$(() => readCache$() + props.delta);
	const block$ = derived$(() => {
		const n = readCache$();
		return n + props.delta + 1;
	});
	<span id="p5u-helper-throw">{(plus$.get() + '|' + block$.get()) as string}</span>
}
export async function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App, { delta: 1 }));
		const whilePending = container.querySelector('#p5u-helper-throw');
		ready$.set(true);
		release();
		await new Promise((r) => setTimeout(r, 40));
		const afterResume = container.querySelector('#p5u-helper-throw')?.textContent ?? null;
		return { whilePending: whilePending === null, afterResume };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(helperThrowChunk)).toEqual({
			whilePending: true,
			afterResume: '42|43',
		});
		expect(helperThrowRetained.has('DerivedBinding')).toBe(false);
		expect(helperThrowRetained.has('suspendRootRender')).toBe(true);

		// 2b. Keyed Scope.derived$ throwing a raw thenable in a Suspense-free root suspends and resumes cleanly.
		const { retained: scopeThrowRetained, chunk: scopeThrowChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { createScope } from 'octane/signals';
const scope = createScope({ scopeKey: 'p5u-plain-derived' });
const ready$ = scope.signal$('ready', false);
let release;
const gate = new Promise((r) => { release = r; });
const val$ = scope.derived$('val', () => {
	if (!ready$.get()) throw gate;
	return 99;
});
function App() @{
	<span id="p5u-scope-throw">{String(val$.get()) as string}</span>
}
export async function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		const whilePending = container.querySelector('#p5u-scope-throw');
		ready$.set(true);
		release();
		await new Promise((r) => setTimeout(r, 40));
		const afterResume = container.querySelector('#p5u-scope-throw')?.textContent ?? null;
		return { whilePending: whilePending === null, afterResume };
	} finally {
		root.unmount();
		scope.dispose();
	}
}`,
		);
		expect(await run(scopeThrowChunk)).toEqual({
			whilePending: true,
			afterResume: '99',
		});
		expect(scopeThrowRetained.has('suspendRootRender')).toBe(true);

		// 2c. Explicit throw inside a derived$ block stays on DerivedBinding and suspends/resumes
		//     a root render cleanly even without <Suspense>.
		const { retained: throwRetained, chunk: throwChunk } = await buildApp(
			`import { createRoot, flushSync } from 'octane';
import { derived$, signal$ } from 'octane/signals';
const ready$ = signal$(false);
let release;
const gate = new Promise((r) => { release = r; });
function App() @{
	const val$ = derived$(() => {
		if (!ready$.get()) throw gate;
		return 42;
	});
	<span id="p5u-throw">{String(val$.get()) as string}</span>
}
export async function run(container) {
	const root = createRoot(container);
	try {
		flushSync(() => root.render(App));
		const whilePending = container.querySelector('#p5u-throw');
		ready$.set(true);
		release();
		await new Promise((r) => setTimeout(r, 40));
		const afterResume = container.querySelector('#p5u-throw')?.textContent ?? null;
		return { whilePending: whilePending === null, afterResume };
	} finally {
		root.unmount();
	}
}`,
		);
		expect(await run(throwChunk)).toEqual({
			whilePending: true,
			afterResume: '42',
		});
		expect(throwRetained.has('DerivedBinding')).toBe(true);
		expect(throwRetained.has('suspendRootRender')).toBe(true);

		// 3. Scalar derived$ created before startTransition activates pending host still installs
		//    installPendingDerived + applyDerivedBridge and keeps committed DOM during async transition.
		const { retained: transRetained, chunk: transChunk } = await buildApp(
			`import { createRoot, flushSync, startTransition } from 'octane';
import { derived$, signal$ } from 'octane/signals';
const count$ = signal$(1);
function App(props) @{
	const doubled$ = derived$(() => count$.get() + props.bias);
	<main><span id="p5u-t">{String(doubled$.get()) as string}</span></main>
}
export async function run(container) {
	let release;
	const gate = new Promise((r) => { release = r; });
	const root = createRoot(container);
	try {
		// Initial mount creates the scalar derived$ BEFORE startTransition registers pending host.
		flushSync(() => root.render(App, { bias: 10 }));
		const before = container.querySelector('#p5u-t').textContent;
		startTransition(async () => {
			count$.set((v) => v + 5);
			await gate;
		});
		const during = container.querySelector('#p5u-t').textContent;
		flushSync(() => count$.set((v) => v + 1));
		const afterUrgent = container.querySelector('#p5u-t').textContent;
		release();
		for (let i = 0; i < 20; i++) await Promise.resolve();
		flushSync(() => {});
		return {
			before,
			during,
			afterUrgent,
			settled: container.querySelector('#p5u-t').textContent,
		};
	} finally {
		release?.();
		root.unmount();
	}
}`,
		);
		expect(await run(transChunk)).toEqual({
			before: '11',
			during: '11',
			afterUrgent: '12',
			settled: '17',
		});
		expect(transRetained.has('installPendingDerived')).toBe(true);
		expect(transRetained.has('applyDerivedBridge')).toBe(true);

		// 4. Scalar derived$ with installSignalDocumentLifecycle freezes on persisted pagehide and resumes live updates on pageshow.
		const { chunk: lifecycleChunk } = await buildApp(
			`import { installSignalDocumentLifecycle } from 'octane/hydration/streamed-signals';
import { derived$, runWithSignalOwner, signal$ } from 'octane/signals';
const count$ = signal$(1);
const plusOne$ = derived$(() => count$.get() + 1);
export function run() {
	const lifecycle = installSignalDocumentLifecycle({
		document,
		buildId: 'b1',
		documentId: 'd1',
		readIdentity: () => ({ buildId: 'b1', documentId: 'd1' }),
	});
	try {
		const owner = lifecycle.signalOwner;
		const initial = runWithSignalOwner(owner, () => plusOne$.get());
		const hide = new Event('pagehide');
		Object.defineProperty(hide, 'persisted', { value: true });
		window.dispatchEvent(hide);
		runWithSignalOwner(owner, () => count$.set(10));
		const whileFrozen = runWithSignalOwner(owner, () => plusOne$.get());
		const show = new Event('pageshow');
		Object.defineProperty(show, 'persisted', { value: true });
		window.dispatchEvent(show);
		const afterResume = runWithSignalOwner(owner, () => plusOne$.get());
		return { initial, whileFrozen, afterResume };
	} finally {
		lifecycle.dispose();
	}
}`,
		);
		expect(await run(lifecycleChunk)).toEqual({
			initial: 2,
			whileFrozen: 2,
			afterResume: 11,
		});
	});

	it('preserves committed hidden Activity useInsertionEffect state when a Suspense-free transition slice is preempted', async () => {
		const { chunk, retained } = await buildApp(
			`import { Activity, createRoot, useInsertionEffect, useState, useTransition } from 'octane';
let mounts = 0;
let cleanups = 0;
let v2FirstRenders = 0;
let urgentQueued = false;
let triggerUrgent;
function StableEffect() @{
	useInsertionEffect(() => {
		mounts++;
		return () => {
			cleanups++;
		};
	}, []);
	<span class="stable">{'ok'}</span>
}
function SlowRow(props) @{
	if (props.label !== 'init') {
		if (props.id === 0) v2FirstRenders++;
		const end = performance.now() + 2;
		while (performance.now() < end) {}
		if (!urgentQueued) {
			urgentQueued = true;
			const ch = new MessageChannel();
			ch.port1.onmessage = () => triggerUrgent();
			ch.port2.postMessage(null);
		}
	}
	<li>{(props.label + ':' + props.id) as string}</li>
}
function App() @{
	const [urgent, setUrgent] = useState(0);
	const [label, setLabel] = useState('init');
	const [isPending, start] = useTransition();
	triggerUrgent = () => setUrgent((u) => u + 1);
	const items = Array.from({ length: 16 }, (_, id) => ({ id }));
	<div>
		<span id="urgent">{String(urgent) as string}</span>
		<span id="status">{(isPending ? 'pending' : 'idle') as string}</span>
		<button id="go" onClick={() => start(() => setLabel('v2'))}>{'go'}</button>
		<Activity mode="hidden">
			<StableEffect />
			<ul id="rows">
				@for (const item of items; key item.id) {
					<SlowRow id={item.id} label={label} />
				}
			</ul>
		</Activity>
	</div>
}
export async function run(container) {
	mounts = 0;
	cleanups = 0;
	v2FirstRenders = 0;
	urgentQueued = false;
	const root = createRoot(container);
	root.render(App);
	const mountDeadline = performance.now() + 2000;
	while (mounts !== 1 || container.querySelectorAll('#rows li').length !== 16) {
		if (performance.now() > mountDeadline) throw new Error('hidden activity initial prerender timed out');
		await new Promise((r) => setTimeout(r, 10));
	}
	const initial = { mounts, cleanups };
	container.querySelector('#go').click();
	const deadline = performance.now() + 2000;
	while (
		container.querySelector('#urgent')?.textContent !== '1' ||
		container.querySelector('#status')?.textContent !== 'idle' ||
		container.querySelector('#rows li')?.textContent !== 'v2:0'
	) {
		if (performance.now() > deadline) throw new Error('preempted hidden activity transition timed out');
		await new Promise((r) => setTimeout(r, 10));
	}
	const after = {
		mounts,
		cleanups,
		preempted: v2FirstRenders >= 2,
		urgent: container.querySelector('#urgent')?.textContent,
		first: container.querySelector('#rows li')?.textContent,
	};
	root.unmount();
	return { initial, after, unmountedCleanups: cleanups };
}`,
		);
		expect(await run(chunk)).toEqual({
			initial: { mounts: 1, cleanups: 0 },
			after: { mounts: 1, cleanups: 0, preempted: true, urgent: '1', first: 'v2:0' },
			unmountedCleanups: 1,
		});
		expect(retained.has('retryTransitionHolder')).toBe(false);
	});

	it('drops signal owner, binding handoff, context epoch, layout phase, test clock, transition batch, and hydration suspense machinery from apps that do not use them', async () => {
		// 1. Signal-free, context-free, transition-free interactive app drops event
		//    owner registration, binding-event handoff, context-epoch init,
		//    RenderingPhase, HostClockTimer, and transitionActionBatchForUpdate.
		const { retained: plainRetained, chunk: plainChunk } = await buildApp(
			`import { createRoot, flushSync, useState } from 'octane';
function Counter() @{
	const [count, setCount] = useState(0);
	<button id="t5-btn" onClick={() => setCount(count + 1)}>
		{String(count) as string}
	</button>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(Counter));
	const before = container.querySelector('#t5-btn').textContent;
	flushSync(() => container.querySelector('#t5-btn').click());
	const after = container.querySelector('#t5-btn').textContent;
	root.unmount();
	return { before, after, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(plainChunk)).toEqual({ before: '0', after: '1', empty: true });
		for (const name of [
			'SIGNAL_OWNER_ACTIVE',
			'setEventHandler',
			'consumeBindingEvent',
			'beginBindingEvent',
			'initEpochCell',
			'EPOCH_CELL',
			'HostClockTimer',
			'RenderingPhase',
			'transitionActionBatchForUpdate',
		]) {
			expect(plainRetained.has(name), `plain interactive app should drop ${name}`).toBe(false);
		}

		// 2. Hydration-free ErrorBoundary app drops hydration suspense, native fresh
		//    arm claiming, hydration id reservation, and server arm discard while
		//    catching and recovering from render throws cleanly.
		const { retained: errRetained, chunk: errChunk } = await buildApp(
			`import { createRoot, ErrorBoundary, flushSync, useState } from 'octane';
function Boom(props) @{
	if (props.fail) throw new Error('boom');
	<span id="t5-ok">{'ok'}</span>
}
function App() @{
	const [fail, setFail] = useState(false);
	<div>
		<button id="t5-fail" onClick={() => setFail(true)}>{'fail'}</button>
		<ErrorBoundary
			fallback={(err, reset) => (
				<button
					id="t5-reset"
					onClick={() => {
						setFail(false);
						reset();
					}}
				>
					{(err as Error).message}
				</button>
			)}
		>
			<Boom fail={fail} />
		</ErrorBoundary>
	</div>
}
export function run(container) {
	const root = createRoot(container);
	flushSync(() => root.render(App));
	const before = container.querySelector('#t5-ok')?.textContent ?? null;
	flushSync(() => container.querySelector('#t5-fail').click());
	const caught = container.querySelector('#t5-reset')?.textContent ?? null;
	flushSync(() => container.querySelector('#t5-reset').click());
	const recovered = container.querySelector('#t5-ok')?.textContent ?? null;
	root.unmount();
	return { before, caught, recovered, empty: container.childNodes.length === 0 };
}`,
		);
		expect(await run(errChunk)).toEqual({
			before: 'ok',
			caught: 'boom',
			recovered: 'ok',
			empty: true,
		});
		for (const name of [
			'ensureHydrationSuspense',
			'takeNativeFreshArm',
			'reserveHydrationIds',
			'discardServerArm',
		]) {
			expect(errRetained.has(name), `client-only ErrorBoundary app should drop ${name}`).toBe(
				false,
			);
		}
	});
});
