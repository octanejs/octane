// Production public-import reachability: build and execute each independent
// feature entry, assert what it may and may not retain, and report its
// deterministic byte totals.
//
//   node run-minimal.mjs [scenario...]
//
// Bytes are reported, never gated: the pull request benchmark comment lists
// every change. The reachability assertions fail the run.
//
// Each bundler builds the way its users ship. Vite scenarios use Vite 8's
// default client minifier (`'oxc'`); Vite's `'esbuild'` mode would turn off
// Rolldown's own minifier and the dead-code elimination that comes with it.
// esbuild scenarios represent esbuild users and keep esbuild's `minify: true`.
// Each split scenario builds a multi-chunk ESM application whose
// `codeSplitting` groups put Octane's runtime and signal engine in chunks of
// their own, and reports each group's chunk beside the whole application.
process.env.NODE_ENV = 'production';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync, constants as zlib, gzipSync } from 'node:zlib';
import { build as buildEsbuild } from 'esbuild';
import { createOctaneCompiler } from 'octane/compiler/bundler';
import { octane } from 'octane/compiler/vite';
import { build as buildVite, parseAst } from 'vite';
import { appComponent, clientEntry } from '../../packages/cli/src/commands/init/templates.js';
import { verifyScenario } from './verify-reachability.mjs';
import { selectMinimalScenarios } from './minimal-gates.mjs';
import { RENDER_ROLLBACK_DECLARATIONS, RENDER_ROLLBACK_NAMES } from './render-rollback-gates.mjs';
import {
	exportedNames,
	isRuntimeModule,
	renderedRuntimeExports,
	resolveDeclarationRanges,
	retainedDeclarations,
} from './hydration-free-gates.mjs';

const directory = path.dirname(fileURLToPath(import.meta.url));
const repository = path.resolve(directory, '../..');
const fixtures = path.join(directory, 'fixtures/minimal');
const existingScenarios = [
	['capture-only', 'ts'],
	['cli-spa-starter', 'ts'],
	['root-static-specialized', 'ts'],
	['root-chained-jsx', 'tsx'],
	['root-static', 'tsrx'],
	['root-static-local', 'tsrx'],
	['root-callback-local', 'tsrx'],
	['hooks-state', 'tsrx'],
	['signal-counter', 'tsrx'],
	['signal-instance-derived', 'tsrx'],
	['prop-attributes', 'tsrx'],
	['host-spread', 'tsrx'],
	['context', 'tsrx'],
	['guarded-component-tag', 'tsrx'],
	['context-arms', 'tsrx'],
	['memo-context', 'tsrx'],
	['controlled-input', 'tsrx'],
	['hydrate-root', 'tsrx'],
	['deferred-hydration', 'tsrx'],
	['hydrate-frame', 'ts'],
	['suspense-transition', 'tsrx'],
	['activity-only', 'tsrx'],
	['activity-transition', 'tsrx'],
	['render-errors', 'tsrx'],
	['server-hooks', 'ts'],
	['server-render', 'ts'],
	['component-owned-effects', 'ts'],
	['descriptor-children', 'ts'],
	['renderable-holes', 'tsrx'],
	['reexported-components', 'tsrx'],
	['binding-vanilla', 'ts'],
	['binding-hooks', 'tsrx'],
];
// Renderer clients that never hydrate. A @try boundary must not retain the
// streamed-boundary sentinel validator that only a hydrating mount consults.
const streamClaimFreeClientScenarios = new Set([
	'cli-spa-starter',
	'root-static-specialized',
	'root-chained-jsx',
	'root-static',
	'root-static-local',
	'root-callback-local',
	'hooks-state',
	'prop-attributes',
	'context',
	'suspense-transition',
	'activity-only',
	'activity-transition',
]);
const signalFreeClientScenarios = new Set([
	'cli-spa-starter',
	'root-static-specialized',
	'root-chained-jsx',
	'root-static',
	'root-static-local',
	'root-callback-local',
	'hooks-state',
	'prop-attributes',
	'context',
	'hydrate-root',
	'deferred-hydration',
	'suspense-transition',
	'activity-only',
	'activity-transition',
	'render-errors',
]);
// Renderer clients that never hydrate and render no binding view. A dynamic
// text hole must not retain the hydration range-marker validator for them.
const markerFreeClientScenarios = new Set([
	'cli-spa-starter',
	'root-chained-jsx',
	'prop-attributes',
	'context',
	'suspense-transition',
	'binding-mantine-hooks',
	'binding-usehooks-ts',
]);
const bindingScenarios = [
	{
		id: 'binding-base-ui',
		extension: 'ts',
		package: '@octanejs/base-ui',
		forbidden: /\/packages\/base-ui\/src\/(?:dialog|popover)(?:\.ts$|\/)/,
	},
	{
		id: 'binding-aria',
		extension: 'ts',
		package: '@octanejs/aria',
		forbidden:
			/\/packages\/aria\/src\/(?:numberfield\/useNumberField|radio\/useRadio|menu\/useMenu)\.ts$/,
	},
	{
		id: 'binding-motion',
		extension: 'ts',
		package: '@octanejs/motion',
		forbidden: /\/packages\/motion\/src\/(?:context|useSpring)\.ts$/,
	},
	{
		id: 'binding-radix',
		extension: 'ts',
		package: '@octanejs/radix',
		forbidden: /\/packages\/radix\/src\/(?:Dialog|Popover)\.ts$/,
	},
	{
		id: 'binding-floating-ui',
		extension: 'ts',
		package: '@octanejs/floating-ui',
		forbidden: /\/packages\/floating-ui\/src\/(?:context|tree|FloatingPortal)\.ts$/,
	},
	{
		id: 'binding-mantine-hooks',
		extension: 'tsrx',
		package: '@octanejs/mantine-hooks',
		forbidden: /\/packages\/mantine-hooks\/src\/use-(?:local|session)-storage\//,
	},
	{
		id: 'binding-apollo-client',
		extension: 'tsrx',
		package: '@octanejs/apollo-client',
		forbidden:
			/\/packages\/apollo-client\/src\/react\/hooks\/use(?:Query|Mutation|SuspenseQuery)\.js$/,
	},
	{
		id: 'binding-usehooks-ts',
		extension: 'tsrx',
		package: '@octanejs/usehooks-ts',
		forbidden: /\/packages\/usehooks-ts\/src\/timing\.ts$/,
	},
];
// Keep the fixture in the router workspace so both public entries resolve there.
const guestDirectory = path.join(repository, 'packages/tanstack-router/tests/_fixtures/guest-home');
const guestHome = {
	id: 'guest-home',
	name: 'guest-home',
	bundler: 'vite-split',
	entry: path.join(guestDirectory, 'client.ts'),
	server: path.join(guestDirectory, 'server.ts'),
};
const splitShell = path.join(directory, 'fixtures/split-shell');
const scenarios = [
	...existingScenarios.map(([id, extension]) => ({
		id,
		name: id,
		extension,
		bundler: 'vite',
	})),
	{
		id: 'split-shell',
		name: 'split-shell',
		bundler: 'vite-split',
		entry: path.join(splitShell, 'client.ts'),
		server: path.join(splitShell, 'server.ts'),
	},
	guestHome,
	{
		...guestHome,
		name: 'guest-home-compiled',
		resolve: {
			alias: [
				{ find: /^@octanejs\/tanstack-router$/, replacement: '@octanejs/tanstack-router/compiled' },
			],
		},
	},
	...['vite', 'esbuild'].map((bundler) => ({
		id: 'behavior-root',
		name: `behavior-root-${bundler}`,
		extension: 'ts',
		bundler,
	})),
	...bindingScenarios.flatMap((scenario) =>
		['vite', 'esbuild'].map((bundler) => ({
			...scenario,
			name: `${scenario.id}-${bundler}`,
			bundler,
		})),
	),
];
const nativeArrayGuardExports = new Set([
	'mapSlot',
	'compilerCacheMappedArray',
	'compilerCacheImmutableArrayFilter',
]);
// A bare intrinsic read, not a call such as `Array.prototype.map.call(...)`.
const nativeArraySnapshot = /Array\.prototype\.(?:map|filter)(?![\w$.(])|Symbol\.species/;
const productionDefines = {
	__OCTANE_PROFILE_ENABLED__: 'false',
	'process.env.NODE_ENV': JSON.stringify('production'),
};
const compiler = createOctaneCompiler({ root: directory });
// runtime.ts's exports: the names scenarios assert a build renders or drops.
const runtimeSurface = exportedNames(
	parseAst(fs.readFileSync(path.join(repository, 'packages/octane/src/runtime.ts'), 'utf8'), {
		lang: 'ts',
	}),
);
const stat = (value) => ({ median: value, min: value, samples: 1 });
const forbidden = [
	['React', /\/node_modules\/react(?:-dom)?\//],
	['Octane React compatibility', /\/packages\/octane\/src\/react\//],
	['server runtime', /\/packages\/octane\/src\/(?:runtime\.server\.ts|server\/)/],
	['profiling', /\/packages\/octane\/src\/profiling\.ts$/],
	['devtools', /\/packages\/octane\/src\/[^/]*devtools[^/]*\.[jt]s$/],
	['devalue', /\/node_modules\/devalue\//],
	['unused package metadata', /\/packages\/octane\/(?:package\.json|src\/version\.ts)$/],
];

function verifyBindingSideEffectsInventory() {
	const ariaBootstrap = [
		'./src/index.ts',
		'./src/interactions/useFocusVisible.ts',
		'./src/utils/runAfterTransition.ts',
	];
	for (const scenario of bindingScenarios) {
		const packageDirectory = path.join(
			repository,
			'packages',
			scenario.package.slice('@octanejs/'.length),
		);
		const manifest = JSON.parse(
			fs.readFileSync(path.join(packageDirectory, 'package.json'), 'utf8'),
		);
		assert.equal(
			manifest.name,
			scenario.package,
			`${scenario.id}: incorrect published package inventory`,
		);
		if (scenario.package !== '@octanejs/aria') {
			assert.equal(
				manifest.sideEffects,
				false,
				`${scenario.package}: reviewed modules must remain pure`,
			);
			continue;
		}
		assert.deepEqual(
			manifest.sideEffects,
			ariaBootstrap,
			`${scenario.package}: browser bootstrap changed its reviewed side-effect allowlist`,
		);
		for (const allowed of ariaBootstrap) {
			const filename = path.resolve(packageDirectory, allowed);
			assert.equal(
				filename.startsWith(packageDirectory + path.sep) && fs.statSync(filename).isFile(),
				true,
				`${scenario.package}: declared browser bootstrap source is missing: ${allowed}`,
			);
			assert.equal(
				manifest.files.some(
					(included) => allowed === `./${included}` || allowed.startsWith(`./${included}/`),
				),
				true,
				`${scenario.package}: declared browser bootstrap source is missing from the published package: ${allowed}`,
			);
		}
	}
	for (const packageName of [
		'rainbowkit',
		'nuqs',
		'testing-library',
		'recharts',
		'styled-components',
	]) {
		const manifest = JSON.parse(
			fs.readFileSync(path.join(repository, 'packages', packageName, 'package.json'), 'utf8'),
		);
		assert.notEqual(
			manifest.sideEffects,
			false,
			`${manifest.name}: genuinely effectful modules must not be globally marked pure`,
		);
	}
}

verifyBindingSideEffectsInventory();

const selectedScenarios = selectMinimalScenarios(process.argv.slice(2), scenarios);
// Existing semantic controls exercise synchronous and passive effect lifetimes.
// Hidden maps measure retained implementation bodies even after inlining.
const effectControls = {
	'root-static-specialized': [],
	'hooks-state': [
		'drainRegisteredMutationEffects',
		'runRegisteredLayoutEffects',
		'finishEffectRender',
		'runEffectCleanupCallback',
	],
	'binding-hooks': [
		'drainRegisteredPassivePhase',
		'drainRegisteredPassiveUnmounts',
		'scheduleRegisteredPassiveFlush',
	],
};
// Optional runtime implementations follow the features that create them. A
// control that uses each feature proves the source-map oracle still sees it.
const signalOwnerDeclarations = [
	'scopeSignalOwner',
	'resolveSignalInstanceKey',
	'retainSignalRetryScope',
	'pruneSignalRetryVisit',
	'trackSignalRetryListKeys',
];
// Only host element factories install the host descriptor renderer. Holes over
// text, arrays and component descriptors keep the shared list path.
const hostDescriptorRenderer = [
	'reconcileDeoptHost',
	'reconcileDeoptChildren',
	'hostElementBody',
	'setHostProps',
];
// A recorded context read installs the dependency checks and memo() its bail;
// a bundle that never binds a renderer region drops the bridge lookups.
const contextDependencyDeclarations = [
	'ctxBailDepsClean',
	'restampCtxDeps',
	'refreshBlockForContext',
];
const memoBailDeclarations = ['tryMemoBail', 'shallowEqualProps'];
const orderedInputDeclarations = ['setInputProps', 'setInputConstraints'];
// The layout queue ships only to apps that call it or setLayoutSnapshotTiming,
// although the engine imports it to read its phase.
const layoutQueueDeclarations = ['readLayout', 'writeLayout', 'flushLayoutSync'];
const nonTransitionSignalDeclarations = [
	'createPendingSignals',
	'promoteSlots',
	'PendingSlot',
	'PendingSource',
	'readEarlySignalValue',
	'associateSignalOwnerDocument',
	'initialScopeSeed',
	'retainedScopeSeed',
	'consumeScopeSeed',
];
const writableOnlySignalDeclarations = [
	...nonTransitionSignalDeclarations,
	'suspendRootRender',
	'discardSignalRetryItem',
	'retainSignalRetryScope',
	'pruneSignalRetryVisit',
	'takeSignalRetryVisit',
	'retainNativeRetryReads',
	'clearSignalRetryOwners',
	'signalRetryBoundary',
	'forEachSubtreeChild',
	'SuspenseException',
	'useThenable',
	'suspensionOnAll',
	'openRows',
	'closeRows',
	'collectRows',
	'retainDiscardedWarmMemos',
];
const eventDelegationDeclarations = [
	'dispatchDelegated',
	'dispatchDelegatedCapture',
	'buildDelegatedPath',
	'prepareDelegatedEvent',
	'invokeEventSlot',
	'stopDelegatedPropagation',
	'stopImmediateNativePropagation',
	'delegatedFrameFor',
];
const focusPreservationDeclarations = [
	'captureFocusSelection',
	'restoreFocusSelection',
	'captureContentEditableSelection',
	'contentEditablePosition',
	'activeElementForDocument',
	'restoreFocusedMovements',
	'captureQueuedFocusSelection',
	'restoreQueuedFocusSelection',
];
const listAndSlotTeardownDeclarations = [
	'placeRoots',
	'placeRun',
	'unmountSlot',
	'releaseLiteArm',
	'rehomeSlot',
	'replaceSharedBlockBoundary',
];
const catchHandlerDeclarations = ['findTryHandler', 'resolveTeardownHandler'];
const hookCellDeclarations = [
	'discardHookFolds',
	'restoreRenderPhaseUpdate',
	'commitHookCells',
	'publishHookCell',
];
const commitWorkSlowPathDeclarations = ['drainEffectEventCommitActions', 'drainCommitRefs'];
const passiveEffectDeclarations = [
	'drainRegisteredPassivePhase',
	'drainRegisteredPassiveUnmounts',
	'scheduleRegisteredPassiveFlush',
	'flushPassivePostPaint',
	'schedulePostPaint',
	'drainPostPaint',
	'cancelPostPaint',
	'initPostAfterPaint',
];
const mutationEffectDeclarations = ['drainRegisteredMutationEffects', 'runRegisteredLayoutEffects'];
const captureAndPortalEventDeclarations = [
	'stopImmediateNativePropagation',
	'prepareRegisteredPortalEventOwners',
	'PORTAL_EVENT_PATH_LENGTH',
	'_delegatedCapture',
	'runCaptureDispatch',
	'finishCaptureDispatch',
];
const phase5bUnusedDeclarations = [
	'delegatedEventFlags',
	'delegateEvents',
	'clearFlushedTransitions',
	'canInheritAsyncAction',
	'reapplyFragmentBindings',
	'settleNestedUpdateChain',
	'countPassiveUpdate',
];
const phase5dCaptureDeclarations = [
	'createRootOffscreenCapture',
	'spliceOffscreenCapture',
	'discardOffscreenCapture',
];
const phase5dVoidRootDeclarations = [
	'isElementDescriptor',
	'ROOT_RENDERABLE_BODY',
	'EMPTY_ROOT_BODY',
];
const phase5eSignalOnlyDeclarations = [
	'createNativeReadPublications',
	'nativeReadInvocation',
	'nativeReadEnclosingInvocation',
	'installDescriptorSameCapture',
	'setNodeQueuedAt',
	'getNodeWakeup',
	'setNodeWakeup',
	'setNodeInvalidateAttempt',
	'setNodeRetryRequest',
];
const phase5fNonFormSpreadDeclarations = [
	'setFormAction',
	'handleFormSubmit',
	'startTransition',
	'ensureTransitionDrivers',
	'beginTransitionSlice',
	'setFormControlAttr',
	'restoreControlledElement',
	'setAutoFocus',
	'queueSignalHostControlAdoption',
	'snapshotHydrationControl',
	'consumeHydrationControl',
	'installEarlyControlBridge',
];
const phase5hDeferredHydrationDeclarations = [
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
];
const phase5jDeferredHydrationDeclarations = [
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
];
const phase5kPositionalListDeclarations = [
	'lis',
	'moveBlockBefore',
	'moveFocusedNodeBefore',
	'refreshMatchingRowBindings',
	'sweepAdoptedLeftovers',
];
const phase5kDescriptorFreeDeclarations = [
	...phase5kPositionalListDeclarations,
	'componentSlotImpl',
	'noteDeoptRef',
	'markInputCheckedness',
	'isHostBlock',
];
const phase5lClientOnlyHydrationDeclarations = [
	'ensureHydrationChildSlots',
	'ensureHydrationSlots',
];
const phase5lClientChildListDeclarations = [
	...phase5lClientOnlyHydrationDeclarations,
	'forSlotLinks',
	'depsEqual',
];
const phase5mContextFreeDeclarations = [
	'promoteMemoAncestry',
	'forEachSubtreeChild',
	'drainStoreSyncs',
];
const phase5mNoDynamicHostPropsDeclarations = ['dangerouslySetInnerHTMLOwnsChild'];
const phase5mBranchFreeDeclarations = ['markerlessBranchRoots'];
const phase5nActivitySuspenseFreeDeclarations = [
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
	'hideActivityRefs',
	'deactivateScope',
	'suspendHiddenActivity',
	'withholdHiddenActivityInsertions',
];
const optionalSignalGraphDeclarations = [
	'AdoptionFrameImpl',
	'decodeSeed',
	'PlainCell',
	'PlainComputed',
	'EffectNode',
	'updatePlain',
	'evaluate',
	'checkDirty',
	'shallowPropagate',
	'releaseRetainedOwners',
	'retainOwners',
	'revokeRetainedValues',
	'notifyScoped',
	'sameOwners',
	'addOwner',
	'forkDerived',
	'enlistDerived',
	'reprepareSlots',
	'filterDerivedInstalls',
	'presentedShadows',
	'attachArrayRefLeaf',
	'attachHostedArrayRefLeaf',
	'createNativeReadRefTracker',
	'replayNativeUnpublishedRefs',
	'retryWokenTransitions',
	'releaseTransitionHookHolder',
	'finishTransitionHookBatch',
	'placeMarker',
];
const phase5pSignalTransitionFreeDeclarations = [
	'attachNativeReadWitnesses',
	'buildGraphBridge',
	'restorePending',
];
const phase5pWritableOnlySignalDeclarations = [
	...phase5pSignalTransitionFreeDeclarations,
	'publishNode',
	'commitState',
	'sameState',
	'isPlainReady',
	'releaseRetention',
	'invalidateNode',
];
const phase5qActivityTrackingDeclarations = [
	'registerActivityPortal',
	'registerActivityRef',
	'findActivityRefOwners',
	'registerActivityInsertionEffect',
	'nodeAfterPortalRange',
];
const phase5rUnkeyedChildListDeclarations = ['reconcileKeyed', 'placeRoots', 'renderLiteListItem'];
const phase5sRootOnlySignalDeclarations = [
	'structuralSignalInstanceKey',
	'signalIdentityKey',
	'signalIdentityToken',
];
const phase5sWritableOnlySignalDeclarations = [
	'getNodeState',
	'setNodeState',
	'getNodeLastState',
	'setNodeLastState',
	'buildNodeState',
	'storeNodeStates',
	'setStoredState',
	'setStoredLastState',
	'dropStoredStates',
	'retireNodeCold',
	'retryNode',
	'isValidLink',
	'readNode',
	'observeRead',
	'strictValue',
	'readyState',
	'retiredSnapshot',
	'SignalIdleError',
	'queueTransitionBlock',
	'inCommitCallback',
	'adoptTransitionQueue',
	'upgradeTransitionBlock',
	'scheduleTransitionTask',
	'postHostTask',
];
const phase5tCoreDeclarations = [
	'bumpContextEpoch',
	'beginBindingEvent',
	'markBindingEvent',
	'HOST_CONTEXT_REQUEST_TAG',
	'createHostContextRequest',
];
const phase5tSignalDeclarations = [
	'setObserverObserved',
	'presentQueued',
	'stopScopeEffects',
	'hasNativeReadCapture',
	'NATIVE_TRANSITION_CONSUMER',
	'presentNativeBatch',
	'seedKey',
];
const phase5uScalarDerivedDeclarations = [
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
];
const featureControls = {
	// Streaming SSR's document-root check reads only a @try marker's arm, so
	// server rendering keeps that narrow reader and drops the full marker parser
	// with its item-key decoder.
	'server-render': {
		dropped: ['parseBindingMarker', 'decodeBindingKey'],
		kept: ['bindingTryArm'],
	},
	'descriptor-children': {
		dropped: [
			'renderPortalChild',
			'bindImplicitSignalChild',
			'useContextInternal',
			...contextDependencyDeclarations,
			...memoBailDeclarations,
			...orderedInputDeclarations,
			...phase5fNonFormSpreadDeclarations,
			'FragmentInstance',
			'mountFragmentRef',
			'rendererRegionOwnerForBlock',
			'collectRetiredSignalRetryOwners',
			...phase5lClientChildListDeclarations,
			...phase5mContextFreeDeclarations,
			'refreshMatchingRowBindings',
			'renderLiteListItem',
		],
		kept: ['childSlot', 'tryImplicitBail', 'isElementDescriptor', ...hostDescriptorRenderer],
	},
	'renderable-holes': {
		dropped: [
			...hostDescriptorRenderer,
			...focusPreservationDeclarations,
			...phase5kPositionalListDeclarations,
			...orderedInputDeclarations,
			...phase5lClientChildListDeclarations,
			...phase5mContextFreeDeclarations,
			...phase5mNoDynamicHostPropsDeclarations,
			...phase5rUnkeyedChildListDeclarations,
		],
		kept: ['childSlot', 'renderPreparedChildList', 'reconcileUnkeyed'],
	},
	// Components imported through a plain `.ts` re-export index keep their void
	// proof, so no generic component slot can resolve a host string tag.
	'reexported-components': {
		dropped: ['hostStringTagBody', ...hostDescriptorRenderer],
		kept: ['componentSlotLite', 'componentSlotVoid'],
	},
	// A runtime-chosen component under a typeof-function guard cannot be a host
	// string, so it skips the generic slot's host-tag renderer.
	'guarded-component-tag': {
		dropped: [
			'hostStringTagBody',
			...hostDescriptorRenderer,
			...focusPreservationDeclarations,
			...phase5kPositionalListDeclarations,
			...phase5lClientChildListDeclarations,
			...phase5mContextFreeDeclarations,
			...phase5mNoDynamicHostPropsDeclarations,
			...phase5rUnkeyedChildListDeclarations,
		],
		kept: ['componentSlotFunction'],
	},
	context: {
		dropped: [
			...signalOwnerDeclarations,
			'stampSignalInstanceKey',
			...memoBailDeclarations,
			'rendererRegionOwnerForBlock',
			...layoutQueueDeclarations,
		],
		kept: ['useContextInternal', ...contextDependencyDeclarations],
	},
	// A provider in a directive arm is as private as one in the template, so it
	// needs neither the generic child slot nor the host descriptor renderer.
	'context-arms': {
		dropped: [
			'childSlot',
			...hostDescriptorRenderer,
			...phase5lClientOnlyHydrationDeclarations,
			'forSlotLinks',
		],
		kept: ['useContextInternal'],
	},
	'memo-context': {
		dropped: [
			'childSlot',
			'componentSlotFunction',
			'reconcileKeyed',
			'markWarm',
			'registerWarmPlan',
			'warmChild',
			'hostStringTagBody',
			...hostDescriptorRenderer,
			...orderedInputDeclarations,
		],
		kept: [...contextDependencyDeclarations, ...memoBailDeclarations, 'componentSlotVoid'],
	},
	'host-spread': {
		dropped: [
			...orderedInputDeclarations,
			...signalOwnerDeclarations,
			...focusPreservationDeclarations,
			...phase5fNonFormSpreadDeclarations,
			...phase5kDescriptorFreeDeclarations,
			...phase5lClientChildListDeclarations,
			...phase5mContextFreeDeclarations,
			...phase5mBranchFreeDeclarations,
			'bindCompiledSignalHostPropSources',
			'bindImplicitSignalChild',
			'isAggregatedFormControlProp',
			'isInputControlProp',
			...phase5rUnkeyedChildListDeclarations,
		],
		kept: ['setHostProps', 'commitPlainHostSources'],
	},
	'root-static': {
		dropped: [
			...focusPreservationDeclarations,
			...phase5kDescriptorFreeDeclarations,
			...phase5lClientChildListDeclarations,
			...phase5mContextFreeDeclarations,
			...phase5mNoDynamicHostPropsDeclarations,
			...phase5mBranchFreeDeclarations,
			...phase5rUnkeyedChildListDeclarations,
			...phase5tCoreDeclarations,
		],
		kept: ['childSlot', 'renderReturnedValue'],
	},
	// Only a controlled select value installs the select projection, and static
	// restore flags keep dynamic event classification out of text-input bundles.
	'controlled-input': {
		dropped: [
			'projectSelectValue',
			'restoreCheckedState',
			...orderedInputDeclarations,
			...phase5bUnusedDeclarations,
			...phase5dCaptureDeclarations,
			...phase5dVoidRootDeclarations,
			'ACTIVE_WARM_PLANS',
			'isSuspenseException',
			'trackSignalRetryListKeys',
			'DISCRETE_EVENTS',
			'_delegatedCapture',
			'drainQueuedControlledSyncs',
			'frontierRootMount',
		],
		kept: ['restoreControlledElement'],
	},
	'signal-counter': {
		dropped: [
			'childSlot',
			'bindSignalChild',
			'frontierRootMount',
			...optionalSignalGraphDeclarations,
			...writableOnlySignalDeclarations,
			...phase5eSignalOnlyDeclarations,
			...phase5pWritableOnlySignalDeclarations,
			...phase5sRootOnlySignalDeclarations,
			...phase5sWritableOnlySignalDeclarations,
			...phase5tCoreDeclarations,
			...phase5tSignalDeclarations,
			'retainNativeRetryReads',
			'drainCommitRefs',
		],
		kept: ['enableSignalBindings'],
	},
	'root-static-specialized': {
		dropped: [
			...eventDelegationDeclarations,
			...focusPreservationDeclarations,
			...listAndSlotTeardownDeclarations,
			...catchHandlerDeclarations,
			...hookCellDeclarations,
			...commitWorkSlowPathDeclarations,
			...phase5bUnusedDeclarations,
			...phase5dCaptureDeclarations,
			...phase5dVoidRootDeclarations,
			'frontierRootMount',
			'ACTIVE_WARM_PLANS',
			'isSuspenseException',
			'trackSignalRetryListKeys',
			'rethrowAfterControlledRestore',
			'finishEffectCommit',
			'LiteBlockImpl',
			'commitQueuedBag',
			'reportEffectError',
			'DISCRETE_EVENTS',
		],
		kept: ['renderBlockInner'],
	},
	'cli-spa-starter': {
		dropped: [
			...eventDelegationDeclarations,
			...catchHandlerDeclarations,
			...phase5lClientOnlyHydrationDeclarations,
			'forSlotLinks',
			'DISCRETE_EVENTS',
		],
		kept: ['captureFocusSelection', 'restoreFocusSelection'],
	},
	'hydrate-root': {
		dropped: [
			...eventDelegationDeclarations,
			...focusPreservationDeclarations,
			...listAndSlotTeardownDeclarations,
			...catchHandlerDeclarations,
			...hookCellDeclarations,
			...commitWorkSlowPathDeclarations,
			...phase5dCaptureDeclarations,
			...phase5dVoidRootDeclarations,
			...phase5tCoreDeclarations,
			'trackSignalRetryListKeys',
			'createHydrationSlots',
			'cursorIn',
			'ssrForMarkerState',
			'LiteBlockImpl',
			'DISCRETE_EVENTS',
		],
		kept: ['renderBlockInner'],
	},
	'hooks-state': {
		dropped: [
			...layoutQueueDeclarations,
			...focusPreservationDeclarations,
			...listAndSlotTeardownDeclarations,
			...catchHandlerDeclarations,
			...passiveEffectDeclarations,
			...captureAndPortalEventDeclarations,
			...phase5bUnusedDeclarations,
			...phase5dVoidRootDeclarations,
			...phase5tCoreDeclarations,
			'frontierRootMount',
			'ACTIVE_WARM_PLANS',
			'isSuspenseException',
			'trackSignalRetryListKeys',
			'rethrowAfterControlledRestore',
			'drainEffectEventCommitActions',
			'drainQueuedEffectEventUpdates',
			'drainQueuedStoreSyncs',
			'drainCommitRefs',
			'LiteBlockImpl',
			'DISCRETE_EVENTS',
			'frontierRootMount',
		],
		kept: [
			'dispatchDelegated',
			'buildDelegatedPath',
			'stopDelegatedPropagation',
			'commitHookCells',
			'drainRegisteredMutationEffects',
			'runRegisteredLayoutEffects',
			'spliceOffscreenCapture',
		],
	},
	'binding-hooks': {
		dropped: [
			...mutationEffectDeclarations,
			...captureAndPortalEventDeclarations,
			'drainEffectEventCommitActions',
			'drainQueuedEffectEventUpdates',
			'drainCommitRefs',
			'isHandlerBundle',
		],
		kept: [
			'drainRegisteredPassivePhase',
			'drainRegisteredPassiveUnmounts',
			'scheduleRegisteredPassiveFlush',
			'drainQueuedStoreSyncs',
			'DISCRETE_EVENTS',
		],
	},
	'component-owned-effects': {
		dropped: [
			...passiveEffectDeclarations,
			...mutationEffectDeclarations,
			...captureAndPortalEventDeclarations,
			'drainEffectEventCommitActions',
			'drainQueuedEffectEventUpdates',
			'drainQueuedStoreSyncs',
			'isHandlerBundle',
		],
		kept: ['renderBlockInner'],
	},
	// Only an entry that can drop a render installs its rollback; an error
	// boundary, an uncaught error and a failed root replacement need none. A
	// catch-only @try is an error boundary, so it ships no tryBlock either.
	'suspense-transition': {
		dropped: ['requestReset', ...phase5lClientOnlyHydrationDeclarations],
		kept: [
			...RENDER_ROLLBACK_NAMES,
			'tryBlockCore',
			'mountTry',
			'handleSuspense',
			'renderVisibleTry',
			'attemptHiddenReveal',
		],
	},
	'activity-only': {
		dropped: [
			'wrapHiddenActivitySlice',
			'wrapSliceBoundary',
			'truncateSliceUnwind',
			'beginTransitionSlice',
			'finishTransitionSlice',
			'resumePausedTransitions',
			'rollbackTransitionJournal',
			...phase5nActivitySuspenseFreeDeclarations,
			...focusPreservationDeclarations,
			...phase5qActivityTrackingDeclarations,
			'drainQueueWithFocus',
			'drainCommitRefs',
		],
		kept: ['activityBlockImpl', 'renderHiddenActivity'],
	},
	'activity-transition': {
		dropped: [
			'requestReset',
			...phase5nActivitySuspenseFreeDeclarations,
			...phase5qActivityTrackingDeclarations,
			'drainCommitRefs',
		],
		kept: [
			'activityBlockImpl',
			'renderHiddenActivity',
			'wrapHiddenActivitySlice',
			'wrapSliceBoundary',
			'truncateSliceUnwind',
			'beginTransitionSlice',
			'finishTransitionSlice',
			'resumePausedTransitions',
		],
	},
	'deferred-hydration': {
		dropped: [...phase5hDeferredHydrationDeclarations, ...phase5jDeferredHydrationDeclarations],
		kept: ['hydrateBoundaryRange', 'activateHydrateBoundary'],
	},
	'render-errors': {
		dropped: [
			...RENDER_ROLLBACK_NAMES,
			...signalOwnerDeclarations,
			...phase5lClientOnlyHydrationDeclarations,
			'forSlotLinks',
			'stampSignalInstanceKey',
			'isSuspenseException',
			'ROOT_RENDERABLE_BODY',
			'EMPTY_ROOT_BODY',
			'tryBlockImpl',
			'frontierRootMount',
		],
		kept: ['rollbackRootRender', 'errorBlock', 'reconcileKeyed', 'findTryHandler'],
	},
	'signal-instance-derived': {
		dropped: [
			...nonTransitionSignalDeclarations,
			...phase5pSignalTransitionFreeDeclarations,
			...phase5sRootOnlySignalDeclarations,
			...phase5tCoreDeclarations,
			...phase5tSignalDeclarations,
			...phase5uScalarDerivedDeclarations,
			'createNativeReadPublications',
			'setNodeRetryRequest',
		],
		kept: [
			'enableSignalBindings',
			'installDerivedGraph',
			'presentScalarView',
			'promoteDeclarationView',
			'suspendRootRender',
			'installDescriptorSameCapture',
			'nativeReadInvocation',
		],
	},
	// Module declarations are never declared again, so no view stages them, and
	// its portal has no Fragment ref to own it.
	'hydrate-frame': {
		dropped: [
			'presentDerivedView',
			'promoteDeclarationView',
			'registerFragmentPortalOwners',
			'registerValuePortalFragmentOwners',
		],
		kept: [
			'renderPortalChild',
			'bindImplicitSignalChild',
			...signalOwnerDeclarations,
			'stampSignalInstanceKey',
			'createHydrationSlots',
			'placeMarker',
		],
	},
};
const effectDeclarations = Object.values(effectControls).flat();
const featureDeclarations = [
	...new Set(Object.values(featureControls).flatMap(({ dropped, kept }) => [...dropped, ...kept])),
];
// `node scripts/split-runtime.mjs order` scores runtime module orders against
// each Rolldown scenario's chunk and source map, which it reads from here.
const MAP_DIR = process.env.BUNDLE_SIZE_MAP_DIR;
const mappedScenario = (id) =>
	Boolean(MAP_DIR) || Object.hasOwn(effectControls, id) || Object.hasOwn(featureControls, id);
// The split shell uses neither ViewTransition nor Activity, so its runtime chunk
// must drop their optional drivers as a single bundle does; renderBlockInner is
// the control that proves the source-map oracle sees the chunk.
const splitControls = {
	dropped: [
		'VIEW_TRANSITION_DRIVER',
		'DEFERRED_LAYOUT_DRIVER',
		'activityRefState',
		'renderHiddenActivity',
		'rehideActivityAfterDescendantRender',
	],
	kept: ['renderBlockInner'],
};
// Feature controls declared outside runtime.ts, by their owning module.
const declarationSources = {
	parseBindingMarker: 'dom-binding-protocol.ts',
	decodeBindingKey: 'dom-binding-protocol.ts',
	bindingTryArm: 'dom-binding-protocol.ts',
	DerivedBinding: 'signals/computations.ts',
	presentDerivedView: 'signals/computations.ts',
	presentScalarView: 'signals/scalar-computations.ts',
	promoteDeclarationView: 'signals/graph.ts',
	applyDerivedBridge: 'signals/graph.ts',
	declarationViewFork: 'signals/graph.ts',
	installPendingDerived: 'signals/pending.ts',
	CandidateUnsupportedError: 'signals/transition-state.ts',
	initializeScopeRetention: 'signals/engine.ts',
	AdoptionFrameImpl: 'signals/engine.ts',
	decodeSeed: 'signals/engine.ts',
	PlainCell: 'signals/graph.ts',
	PlainComputed: 'signals/graph.ts',
	EffectNode: 'signals/graph.ts',
	updatePlain: 'signals/graph.ts',
	evaluate: 'signals/graph.ts',
	checkDirty: 'signals/graph.ts',
	shallowPropagate: 'signals/graph.ts',
	releaseRetainedOwners: 'signals/graph.ts',
	retainOwners: 'signals/graph.ts',
	revokeRetainedValues: 'signals/graph.ts',
	notifyScoped: 'signals/graph.ts',
	sameOwners: 'signals/graph.ts',
	addOwner: 'signals/graph.ts',
	forkDerived: 'signals/pending.ts',
	enlistDerived: 'signals/pending.ts',
	reprepareSlots: 'signals/pending.ts',
	filterDerivedInstalls: 'signals/pending.ts',
	presentedShadows: 'signals/pending.ts',
	attachArrayRefLeaf: 'runtime/refs.ts',
	attachHostedArrayRefLeaf: 'runtime/refs.ts',
	createNativeReadRefTracker: 'signals/native-read-client.ts',
	replayNativeUnpublishedRefs: 'runtime/signal-owners.ts',
	retryWokenTransitions: 'runtime/engine.ts',
	releaseTransitionHookHolder: 'runtime/transitions.ts',
	finishTransitionHookBatch: 'runtime/transitions.ts',
	placeMarker: 'runtime/commit.ts',
	createPendingSignals: 'signals/pending.ts',
	promoteSlots: 'signals/pending.ts',
	PendingSlot: 'signals/pending.ts',
	PendingSource: 'signals/pending.ts',
	readEarlySignalValue: 'signals/early-values.ts',
	associateSignalOwnerDocument: 'signals/early-values.ts',
	initialScopeSeed: 'signals/engine.ts',
	retainedScopeSeed: 'signals/engine.ts',
	consumeScopeSeed: 'signals/engine.ts',
	discardSignalRetryItem: 'runtime/render.ts',
	takeSignalRetryVisit: 'runtime/signal-owners.ts',
	retainNativeRetryReads: 'runtime/signal-owners.ts',
	clearSignalRetryOwners: 'runtime/signal-owners.ts',
	signalRetryBoundary: 'runtime/signal-owners.ts',
	stampSignalInstanceKey: 'runtime/signal-owners.ts',
	createHydrationSlots: 'runtime/hydration.ts',
	cursorIn: 'runtime/hydration.ts',
	ssrForMarkerState: 'runtime/templates.ts',
	forEachSubtreeChild: 'runtime/activity.ts',
	useThenable: 'runtime/use.ts',
	suspensionOnAll: 'runtime/use.ts',
	openRows: 'runtime/lists.ts',
	closeRows: 'runtime/lists.ts',
	collectRows: 'runtime/lists.ts',
	retainDiscardedWarmMemos: 'runtime/use.ts',
	dispatchDelegated: 'runtime/events.ts',
	dispatchDelegatedCapture: 'runtime/events.ts',
	buildDelegatedPath: 'runtime/events.ts',
	prepareDelegatedEvent: 'runtime/events.ts',
	invokeEventSlot: 'runtime/events.ts',
	stopDelegatedPropagation: 'runtime/events.ts',
	stopImmediateNativePropagation: 'runtime/events.ts',
	prepareRegisteredPortalEventOwners: 'runtime/events.ts',
	PORTAL_EVENT_PATH_LENGTH: 'runtime/events.ts',
	_delegatedCapture: 'runtime/events.ts',
	runCaptureDispatch: 'runtime/events.ts',
	finishCaptureDispatch: 'runtime/events.ts',
	isHandlerBundle: 'runtime/events.ts',
	delegateEvents: 'runtime/events.ts',
	delegatedFrameFor: 'runtime/events.ts',
	captureFocusSelection: 'runtime/commit.ts',
	restoreFocusSelection: 'runtime/commit.ts',
	captureContentEditableSelection: 'runtime/commit.ts',
	contentEditablePosition: 'runtime/commit.ts',
	activeElementForDocument: 'runtime/commit.ts',
	restoreFocusedMovements: 'runtime/commit.ts',
	captureQueuedFocusSelection: 'runtime/commit.ts',
	restoreQueuedFocusSelection: 'runtime/commit.ts',
	placeRoots: 'runtime/commit.ts',
	placeRun: 'runtime/engine.ts',
	unmountSlot: 'runtime/block.ts',
	releaseLiteArm: 'runtime/block.ts',
	rehomeSlot: 'runtime/commit.ts',
	replaceSharedBlockBoundary: 'runtime/branches.ts',
	findTryHandler: 'runtime/suspense.ts',
	resolveTeardownHandler: 'runtime/block.ts',
	discardHookFolds: 'runtime/block.ts',
	restoreRenderPhaseUpdate: 'runtime/block.ts',
	commitHookCells: 'runtime/hooks.ts',
	publishHookCell: 'runtime/hooks.ts',
	drainEffectEventCommitActions: 'runtime/effects.ts',
	drainQueuedEffectEventUpdates: 'runtime/effects.ts',
	drainQueuedStoreSyncs: 'runtime/effects.ts',
	drainRegisteredMutationEffects: 'runtime/effects.ts',
	runRegisteredLayoutEffects: 'runtime/effects.ts',
	drainRegisteredPassivePhase: 'runtime/engine.ts',
	drainRegisteredPassiveUnmounts: 'runtime/effects.ts',
	scheduleRegisteredPassiveFlush: 'runtime/effects.ts',
	flushPassivePostPaint: 'runtime/effects.ts',
	schedulePostPaint: 'runtime/effects.ts',
	drainPostPaint: 'runtime/effects.ts',
	cancelPostPaint: 'runtime/effects.ts',
	initPostAfterPaint: 'runtime/effects.ts',
	drainCommitRefs: 'runtime/engine.ts',
	finishEffectCommit: 'runtime/engine.ts',
	LiteBlockImpl: 'runtime/block.ts',
	commitQueuedBag: 'runtime/commit.ts',
	reportEffectError: 'runtime/engine.ts',
	reapplyFragmentBindings: 'runtime/engine.ts',
	settleNestedUpdateChain: 'runtime/engine.ts',
	countPassiveUpdate: 'runtime/engine.ts',
	rethrowAfterControlledRestore: 'runtime/engine.ts',
	clearFlushedTransitions: 'runtime/transitions.ts',
	canInheritAsyncAction: 'runtime/transitions.ts',
	drainQueuedControlledSyncs: 'runtime/forms.ts',
	createRootOffscreenCapture: 'runtime/refs.ts',
	spliceOffscreenCapture: 'runtime/component-slots.ts',
	discardOffscreenCapture: 'runtime/component-slots.ts',
	isElementDescriptor: 'runtime/elements.ts',
	ROOT_RENDERABLE_BODY: 'runtime/roots.ts',
	EMPTY_ROOT_BODY: 'runtime/roots.ts',
	ACTIVE_WARM_PLANS: 'runtime/engine.ts',
	isSuspenseException: 'runtime/use.ts',
	frontierRootMount: 'runtime/roots.ts',
	createNativeReadPublications: 'signals/native-read-client.ts',
	nativeReadInvocation: 'signals/native-read-client.ts',
	nativeReadEnclosingInvocation: 'signals/native-read-client.ts',
	installDescriptorSameCapture: 'signals/facade.ts',
	setNodeQueuedAt: 'signals/graph.ts',
	getNodeWakeup: 'signals/graph.ts',
	setNodeWakeup: 'signals/graph.ts',
	setNodeInvalidateAttempt: 'signals/graph.ts',
	setNodeRetryRequest: 'signals/graph.ts',
	setFormAction: 'runtime/actions.ts',
	handleFormSubmit: 'runtime/actions.ts',
	startTransition: 'runtime/transitions.ts',
	ensureTransitionDrivers: 'runtime/drivers.ts',
	beginTransitionSlice: 'runtime/transitions.ts',
	setFormControlAttr: 'runtime/host-props.ts',
	restoreControlledElement: 'runtime/forms.ts',
	commitPlainHostSources: 'runtime/render.ts',
	setAutoFocus: 'runtime/forms.ts',
	FragmentInstance: 'runtime/refs.ts',
	mountFragmentRef: 'runtime/refs.ts',
	queueSignalHostControlAdoption: 'runtime/signal-bindings.ts',
	snapshotHydrationControl: 'hydration/control-capture.ts',
	consumeHydrationControl: 'hydration/control-capture.ts',
	installEarlyControlBridge: 'signals/early-values.ts',
	tryBlockCore: 'runtime/suspense.ts',
	mountTry: 'runtime/suspense.ts',
	handleSuspense: 'runtime/suspense.ts',
	switchToCatch: 'runtime/suspense.ts',
	suspenseRetryBatchForSubtree: 'runtime/suspense.ts',
	findScheduledVisibilityOwner: 'runtime/suspense.ts',
	renderVisibleTry: 'runtime/render.ts',
	attemptHiddenReveal: 'runtime/render.ts',
	createHydrationSuspense: 'runtime/hydration.ts',
	createHydrateBoundaryBody: 'runtime/hydrate-boundary.ts',
	hydrateBoundaryRange: 'runtime/hydrate-boundary.ts',
	collectHydrateContexts: 'runtime/hydrate-boundary.ts',
	serverHydrateContexts: 'runtime/hydrate-boundary.ts',
	forgetShadowedContexts: 'runtime/hydrate-boundary.ts',
	beginHydrateStreamWait: 'runtime/hydrate-boundary.ts',
	hasPendingHydrateStreamReveal: 'runtime/hydrate-boundary.ts',
	beginHydratePreload: 'runtime/hydrate-boundary.ts',
	beginProceduralHydratePrefetch: 'runtime/hydrate-boundary.ts',
	waitForHydratePrefetchStrategy: 'runtime/hydrate-boundary.ts',
	failHydrateBoundary: 'runtime/hydrate-boundary.ts',
	__PermanentStaticHydrate: 'runtime/hydrate-boundary.ts',
	preservePermanentStaticHydrationRange: 'runtime/hydrate-boundary.ts',
	activateHydrateBoundary: 'runtime/render.ts',
	lis: 'runtime/lists.ts',
	moveBlockBefore: 'runtime/lists.ts',
	moveFocusedNodeBefore: 'runtime/lists.ts',
	refreshMatchingRowBindings: 'runtime/lists.ts',
	sweepAdoptedLeftovers: 'runtime/deopt.ts',
	componentSlotImpl: 'runtime/component-slots.ts',
	noteDeoptRef: 'runtime/deopt.ts',
	markInputCheckedness: 'runtime/deopt.ts',
	isHostBlock: 'runtime/deopt.ts',
	renderReturnedValue: 'runtime/block.ts',
	requestReset: 'runtime/suspense.ts',
	ensureHydrationChildSlots: 'runtime/drivers.ts',
	ensureHydrationSlots: 'runtime/drivers.ts',
	forSlotLinks: 'runtime/commit.ts',
	depsEqual: 'runtime/lists.ts',
	promoteMemoAncestry: 'runtime/context.ts',
	markerlessBranchRoots: 'runtime/branches.ts',
	dangerouslySetInnerHTMLOwnsChild: 'runtime/host-props.ts',
	drainStoreSyncs: 'runtime/engine.ts',
	switchToCatchInner: 'runtime/suspense.ts',
	commitResumeInner: 'runtime/render.ts',
	attemptHiddenRevealInner: 'runtime/render.ts',
	wrapVisibleTrySlice: 'runtime/render.ts',
	hideTryContentAndMountPending: 'runtime/suspense.ts',
	findSuspenseHiddenTry: 'runtime/suspense.ts',
	dropCaptureWindow: 'runtime/component-slots.ts',
	rollbackTransitionJournal: 'runtime/commit.ts',
	hideActivityRefs: 'runtime/engine.ts',
	deactivateScope: 'runtime/activity.ts',
	suspendHiddenActivity: 'runtime/activity.ts',
	withholdHiddenActivityInsertions: 'runtime/render.ts',
	attachNativeReadWitnesses: 'signals/native-read-collector.ts',
	buildGraphBridge: 'signals/graph.ts',
	restorePending: 'signals/graph.ts',
	publishNode: 'signals/graph.ts',
	commitState: 'signals/graph.ts',
	sameState: 'signals/graph.ts',
	isPlainReady: 'signals/graph.ts',
	releaseRetention: 'signals/graph.ts',
	invalidateNode: 'signals/graph.ts',
	installDerivedGraph: 'signals/graph.ts',
	registerActivityPortal: 'runtime/activity.ts',
	registerActivityRef: 'runtime/activity.ts',
	findActivityRefOwners: 'runtime/activity.ts',
	registerActivityInsertionEffect: 'runtime/activity.ts',
	nodeAfterPortalRange: 'runtime/deopt.ts',
	drainQueueWithFocus: 'runtime/engine.ts',
	isAggregatedFormControlProp: 'runtime/host-props.ts',
	isInputControlProp: 'runtime/host-props.ts',
	reconcileUnkeyed: 'runtime/lists.ts',
	renderLiteListItem: 'runtime/render.ts',
	structuralSignalInstanceKey: 'runtime/signal-owners.ts',
	signalIdentityKey: 'runtime/signal-owners.ts',
	signalIdentityToken: 'runtime/signal-owners.ts',
	getNodeState: 'signals/graph.ts',
	setNodeState: 'signals/graph.ts',
	getNodeLastState: 'signals/graph.ts',
	setNodeLastState: 'signals/graph.ts',
	buildNodeState: 'signals/graph.ts',
	storeNodeStates: 'signals/graph.ts',
	setStoredState: 'signals/graph.ts',
	setStoredLastState: 'signals/graph.ts',
	dropStoredStates: 'signals/graph.ts',
	retireNodeCold: 'signals/graph.ts',
	retryNode: 'signals/graph.ts',
	isValidLink: 'signals/graph.ts',
	readNode: 'signals/graph.ts',
	observeRead: 'signals/graph.ts',
	strictValue: 'signals/graph.ts',
	readyState: 'signals/graph.ts',
	retiredSnapshot: 'signals/graph.ts',
	SignalIdleError: 'signals/errors.ts',
	queueTransitionBlock: 'runtime/transitions.ts',
	inCommitCallback: 'runtime/transitions.ts',
	adoptTransitionQueue: 'runtime/engine.ts',
	upgradeTransitionBlock: 'runtime/engine.ts',
	scheduleTransitionTask: 'runtime/engine.ts',
	postHostTask: 'host-task.ts',
	bumpContextEpoch: 'context-epoch.ts',
	beginBindingEvent: 'dom-binding-handoff.ts',
	markBindingEvent: 'dom-binding-handoff.ts',
	HOST_CONTEXT_REQUEST_TAG: 'runtime/context.ts',
	createHostContextRequest: 'runtime/context.ts',
	setObserverObserved: 'signals/graph.ts',
	presentQueued: 'signals/graph.ts',
	stopScopeEffects: 'signals/graph.ts',
	hasNativeReadCapture: 'signals/native-read-client.ts',
	NATIVE_TRANSITION_CONSUMER: 'signals/read-protocol.ts',
	presentNativeBatch: 'signals/read-protocol.ts',
	seedKey: 'signals/engine.ts',
	retainNativeRetryReads: 'runtime/signal-owners.ts',
	markWarm: 'runtime/use.ts',
	registerWarmPlan: 'runtime/use.ts',
	warmChild: 'runtime/use.ts',
	delegatedEventFlags: 'event-names.js',
	DISCRETE_EVENTS: 'event-names.js',
	...Object.fromEntries(layoutQueueDeclarations.map((name) => [name, 'layout-phases.ts'])),
	...Object.fromEntries(RENDER_ROLLBACK_DECLARATIONS.map(({ name, source }) => [name, source])),
};
const runtimeRanges = (names) =>
	resolveDeclarationRanges(
		(source) => fs.readFileSync(path.join(repository, 'packages/octane/src', source), 'utf8'),
		(text, source) => parseAst(text, { lang: 'ts' }, source),
		names.map((name) => ({ name, source: declarationSources[name] ?? 'runtime.ts' })),
	);
const effectRanges = selectedScenarios.some(({ id }) => mappedScenario(id))
	? runtimeRanges([...effectDeclarations, ...featureDeclarations])
	: [];
const splitRanges = selectedScenarios.some(({ bundler }) => bundler === 'vite-split')
	? runtimeRanges([...splitControls.dropped, ...splitControls.kept])
	: [];

const payload = { suite: 'bundle-reachability', iterations: 1, targets: [] };

function cliStarterPlugin(entry) {
	const component = path.join(fixtures, 'cli-spa-starter-App.tsrx');
	return {
		name: 'octane-reachability-generated-cli-starter',
		enforce: 'pre',
		resolveId(source, importer) {
			if (source === entry) return entry;
			if (source === './App.tsrx' && importer === entry) return component;
			return null;
		},
		load(id) {
			if (id === component) return appComponent('spa');
			if (id !== entry) return null;
			return `${clientEntry}
export function run(container) {
	const page = container.querySelector('main.page');
	const title = page?.querySelector('h1');
	const quickStart = container.querySelector('a[href="https://octanejs.dev/docs/quick-start"]');
	return {
		page: page !== null,
		title: title?.textContent,
		quickStart: quickStart?.querySelector('.link-title')?.textContent,
		quickStartHref: quickStart?.getAttribute('href'),
		links: container.querySelectorAll('a').length,
		styled: page !== null && getComputedStyle(page).display === 'flex',
	};
}
`;
		},
	};
}

// A scenario with a `<id>.server.ts` companion hydrates real server markup: the
// companion's `render()` runs from a production server build of the same
// application modules, and its HTML is handed to the measured client bundle.
// The server build itself is never measured.
async function renderServerMarkup({ id, server, resolve }) {
	const entry = server ?? path.join(fixtures, `${id}.server.ts`);
	if (!fs.existsSync(entry)) return undefined;
	const result = await buildVite({
		configFile: false,
		root: directory,
		mode: 'production',
		logLevel: 'error',
		plugins: [octane({ hmr: false })],
		define: productionDefines,
		ssr: { noExternal: true },
		resolve,
		build: {
			write: false,
			ssr: entry,
			minify: false,
			target: 'esnext',
			// A lazy route's chunk is inlined: the server bundle is one module.
			rollupOptions: { output: { format: 'esm', codeSplitting: false } },
		},
	});
	const built = Array.isArray(result) ? result : [result];
	const chunks = built[0].output.filter((file) => file.type === 'chunk');
	assert.equal(chunks.length, 1, `${id}: expected one server bundle`);
	const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octane-reachability-ssr-'));
	try {
		const file = path.join(outDir, 'server.mjs');
		fs.writeFileSync(file, chunks[0].code);
		const { render } = await import(pathToFileURL(file).href);
		const html = await render();
		assert.equal(typeof html, 'string', `${id}: server render must return markup`);
		return html;
	} finally {
		fs.rmSync(outDir, { recursive: true, force: true });
	}
}

// A production application's cache groups: the signal engine, then the rest of
// the octane package. Everything else is application code.
const splitGroups = [
	{ name: 'octane-signals-engine', test: /\/packages\/octane\/src\/signals\//, priority: 2 },
	{ name: 'octane-runtime', test: /\/packages\/octane\/src\//, priority: 1 },
];

// jsdom runs classic scripts only, so the emitted chunks are linked into one
// script as they are, with no tree shaking or minification of their code.
async function linkChunks(chunks, entryChunk) {
	const prefix = '\0split-chunk:';
	const files = new Map(chunks.map((chunk) => [chunk.fileName, chunk.code]));
	const result = await buildVite({
		configFile: false,
		root: directory,
		logLevel: 'error',
		plugins: [
			{
				name: 'octane-reachability-split-chunks',
				// Chunk file names and their imports are POSIX on every platform.
				resolveId(source, importer) {
					if (source.startsWith(prefix)) return source;
					if (!importer?.startsWith(prefix)) return null;
					const file = path.posix.join(path.posix.dirname(importer.slice(prefix.length)), source);
					return files.has(file) ? prefix + file : null;
				},
				load(id) {
					return id.startsWith(prefix) ? files.get(id.slice(prefix.length)) : null;
				},
			},
		],
		build: {
			write: false,
			minify: false,
			target: 'esnext',
			lib: { entry: entryChunk.fileName, formats: ['iife'], name: '__OCTANE_REACHABILITY__' },
			rollupOptions: { input: prefix + entryChunk.fileName, treeshake: false },
		},
	});
	const built = Array.isArray(result) ? result : [result];
	const linked = built[0].output.filter((file) => file.type === 'chunk');
	assert.equal(linked.length, 1, 'the linked chunks must form one script');
	return linked[0].code;
}

async function buildSplitScenario(scenario, entry) {
	const result = await buildVite({
		configFile: false,
		root: directory,
		mode: 'production',
		logLevel: 'error',
		plugins: [octane({ hmr: false })],
		define: productionDefines,
		resolve: scenario.resolve,
		build: {
			write: false,
			minify: 'oxc',
			sourcemap: 'hidden',
			target: 'esnext',
			modulePreload: false,
			rollupOptions: {
				input: entry,
				preserveEntrySignatures: 'exports-only',
				output: { format: 'es', codeSplitting: { groups: splitGroups } },
			},
		},
	});
	const built = Array.isArray(result) ? result : [result];
	const chunks = built[0].output.filter((file) => file.type === 'chunk');
	const [runtime, signals] = ['octane-runtime', 'octane-signals-engine'].map((group) => {
		const found = chunks.filter((chunk) => chunk.name === group);
		assert.equal(found.length, 1, `${scenario.name}: expected one ${group} chunk`);
		return found[0];
	});
	for (const chunk of chunks) {
		if (chunk === runtime || chunk === signals) continue;
		const octaneModule = Object.keys(chunk.modules).find((id) =>
			id.includes('/packages/octane/src/'),
		);
		assert.equal(
			octaneModule,
			undefined,
			`${scenario.name}: application chunk ${chunk.fileName} holds ${octaneModule}`,
		);
	}
	const retained = retainedDeclarations(runtime.map, splitRanges);
	assert.deepEqual(
		[
			...splitControls.dropped.filter((name) => retained.has(name)),
			...splitControls.kept.filter((name) => !retained.has(name)),
		],
		[],
		`${scenario.name}: the runtime chunk must drop unused optional drivers and keep its control`,
	);
	const entryChunk = chunks.find((chunk) => chunk.isEntry);
	const modules = chunks.flatMap((chunk) => Object.keys(chunk.modules));
	const files = chunks.map((chunk) => chunk.code);
	return {
		code: files.join('\n'),
		executable: await linkChunks(chunks, entryChunk),
		rows: [
			{ name: scenario.name, files },
			{
				name: `${scenario.name}-runtime`,
				files: [runtime.code],
				modules: Object.keys(runtime.modules),
			},
			{
				name: `${scenario.name}-signals`,
				files: [signals.code],
				modules: Object.keys(signals.modules),
			},
		],
		modules,
		runtimeExports: renderedRuntimeExports(runtime.modules, runtimeSurface),
	};
}

async function buildScenario(scenario, entry) {
	if (scenario.bundler === 'vite-split') return buildSplitScenario(scenario, entry);
	if (scenario.bundler === 'esbuild') {
		const result = await buildEsbuild({
			absWorkingDir: repository,
			entryPoints: [entry],
			bundle: true,
			write: false,
			format: 'iife',
			globalName: '__OCTANE_REACHABILITY__',
			platform: 'browser',
			target: 'esnext',
			minify: true,
			treeShaking: true,
			metafile: true,
			logLevel: 'silent',
			define: productionDefines,
			plugins: [
				{
					name: 'octane-reachability-source',
					setup(build) {
						build.onLoad({ filter: /\.(?:tsrx|[jt]sx?)$/ }, ({ path: filename }) => {
							const template = filename.endsWith('.tsrx');
							// Authored dependencies use their own package manifest to select
							// compilation, including providers with explicit hook slots.
							const source = fs.readFileSync(filename, 'utf8');
							const result = compiler.transform(source, filename, {
								environment: 'client',
								hmr: false,
								dev: false,
								profile: false,
							});
							if (template) {
								assert.equal(
									result?.kind,
									'compile',
									`${scenario.name}: uncompiled Octane template`,
								);
							}
							if (result === null || result.kind === 'none') return null;
							// Match Vite: compiled `.ts`/`.tsx` output keeps TypeScript with
							// runtime semantics (`enum`), which the TS loader then lowers.
							// Compiled `.tsrx` output is JavaScript.
							return {
								contents: result.code,
								loader: template ? 'js' : path.extname(filename).slice(1),
							};
						});
					},
				},
			],
		});
		assert.equal(result.outputFiles.length, 1, `${scenario.name}: unexpected executable outputs`);
		const output = Object.values(result.metafile.outputs);
		assert.equal(output.length, 1, `${scenario.name}: unexpected production dependency outputs`);
		const modules = Object.entries(output[0].inputs)
			.filter(([, input]) => input.bytesInOutput > 0)
			.map(([id]) => path.resolve(repository, id));
		return { code: result.outputFiles[0].text, modules, runtimeExports: [] };
	}

	const result = await buildVite({
		configFile: false,
		root: directory,
		mode: 'production',
		logLevel: 'error',
		plugins: [
			...(scenario.id === 'cli-spa-starter' ? [cliStarterPlugin(entry)] : []),
			octane({ hmr: false }),
		],
		define: productionDefines,
		build: {
			write: false,
			minify: 'oxc',
			sourcemap: mappedScenario(scenario.id) ? 'hidden' : false,
			target: 'esnext',
			lib: {
				entry,
				formats: ['iife'],
				name: '__OCTANE_REACHABILITY__',
			},
		},
	});
	const built = Array.isArray(result) ? result : [result];
	assert.equal(built.length, 1, `${scenario.name}: expected exactly one production build`);
	const chunks = built[0].output.filter((file) => file.type === 'chunk');
	assert.equal(chunks.length, 1, `${scenario.name}: expected exactly one executable bundle`);
	const chunk = chunks[0];
	assert.deepEqual(
		chunk.imports,
		[],
		`${scenario.name}: unexpected external production dependency`,
	);
	assert.deepEqual(
		chunk.dynamicImports,
		[],
		`${scenario.name}: deferred dependency escaped the measured production bundle`,
	);
	const modules = Object.entries(chunk.modules)
		.filter(([, module]) => !scenario.package || module.renderedLength > 0)
		.map(([id]) => id);
	const emittedModules = Object.entries(chunk.modules)
		.filter(([, module]) => module.renderedLength > 0)
		.map(([id]) => id);
	const serverRuntimeModule = modules.find((id) =>
		id.endsWith('/packages/octane/src/runtime.server.ts'),
	);
	const streamModule = modules.find((id) => id.endsWith('/packages/octane/src/stream-protocol.ts'));
	const hookPathModule = modules.find((id) =>
		id.endsWith('/packages/octane/src/hook-slot-cache.ts'),
	);
	if (MAP_DIR) {
		fs.writeFileSync(path.join(MAP_DIR, `${scenario.id}.js`), chunk.code);
		fs.writeFileSync(path.join(MAP_DIR, `${scenario.id}.js.map`), chunk.map.toString());
	}
	return {
		code: chunk.code,
		modules,
		emittedModules,
		runtimeExports: renderedRuntimeExports(
			Object.fromEntries(modules.map((id) => [id, chunk.modules[id]])),
			runtimeSurface,
		),
		serverRuntimeExports: serverRuntimeModule
			? chunk.modules[serverRuntimeModule].renderedExports
			: [],
		streamExports: streamModule ? chunk.modules[streamModule].renderedExports : [],
		hookPathExports: hookPathModule ? chunk.modules[hookPathModule].renderedExports : [],
		effects: chunk.map ? retainedDeclarations(chunk.map, effectRanges) : null,
	};
}

try {
	for (const scenario of selectedScenarios) {
		const { id, name } = scenario;
		const serverScenario = id.startsWith('server-');
		const entry = scenario.entry ?? path.join(fixtures, `${id}.${scenario.extension}`);
		const {
			code,
			executable = code,
			rows = [{ name, files: [code] }],
			modules,
			emittedModules = modules,
			runtimeExports,
			serverRuntimeExports = [],
			streamExports = [],
			hookPathExports = [],
			effects,
		} = await buildScenario(scenario, entry);
		if (Object.hasOwn(featureControls, id)) {
			assert.ok(effects, `${name}: missing feature reachability map`);
			const { dropped, kept } = featureControls[id];
			assert.deepEqual(
				[
					...dropped.filter((name) => effects.has(name)),
					...kept.filter((name) => !effects.has(name)),
				],
				[],
				`${name}: optional runtime implementations must follow their features`,
			);
		}
		if (Object.hasOwn(effectControls, id)) {
			assert.ok(effects, `${name}: missing effect reachability map`);
			const required = effectControls[id];
			assert.deepEqual(
				required.length === 0
					? effectDeclarations.filter((name) => effects.has(name))
					: required.filter((name) => !effects.has(name)),
				[],
				`${name}: effect implementation must follow actual effect registration`,
			);
		}
		if (id === 'hooks-state' || id === 'binding-hooks') {
			assert.equal(
				hookPathExports.includes('resolveHookPath'),
				id === 'binding-hooks',
				`${name}: only custom-hook calls should retain composed hook paths`,
			);
		}
		for (const [label, pattern] of forbidden) {
			if (serverScenario && label === 'server runtime') continue;
			const leaked = modules.find((id) => pattern.test(id));
			assert.equal(leaked, undefined, `${name}: ${label} reached the production bundle: ${leaked}`);
		}
		if (signalFreeClientScenarios.has(id)) {
			assert.deepEqual(
				emittedModules.filter((module) =>
					/\/packages\/octane\/src\/signals\/transition-(?:candidate|action|coordinator)\.[jt]s$/.test(
						module,
					),
				),
				[],
				`${name}: signal-free client retained the concrete native transition implementation`,
			);
		}
		// hydrate-root is the control: a hydrating client keeps the validator, so
		// its export name still identifies it.
		if (streamClaimFreeClientScenarios.has(id) || id === 'hydrate-root') {
			assert.equal(
				streamExports.includes('isRendererStreamBoundaryTemplate'),
				id === 'hydrate-root',
				id === 'hydrate-root'
					? `${name}: the streamed-boundary validator was renamed; update this reachability check`
					: `${name}: a client that never hydrates retained the streamed-boundary validator`,
			);
		}
		if (id === 'prop-attributes') {
			assert.deepEqual(
				emittedModules.filter((module) =>
					/\/packages\/octane\/src\/(?:dom-tables\.js|hydration\/control-capture\.ts)$/.test(
						module,
					),
				),
				[],
				`${name}: statically named attribute bindings retained the generic attribute or control-restore writers`,
			);
		}
		if (markerFreeClientScenarios.has(id)) {
			assert.deepEqual(
				emittedModules.filter((module) =>
					module.endsWith('/packages/octane/src/dom-binding-protocol.ts'),
				),
				[],
				`${name}: a client that never hydrates retained the binding-marker validator`,
			);
		}
		const hasRuntime = modules.some(isRuntimeModule);
		const hasServerRuntime = modules.some((module) =>
			module.endsWith('/packages/octane/src/runtime.server.ts'),
		);
		const hasVanillaStore = modules.some((id) => /\/node_modules\/zustand\//.test(id));
		// Both runtimes snapshot native array intrinsics at load for their mapped
		// list guards. A bundle that renders none of those guards must drop the
		// snapshots instead of keeping their reads as dead statements.
		if (
			scenario.bundler === 'vite' &&
			!scenario.package &&
			(hasRuntime || hasServerRuntime) &&
			![...runtimeExports, ...serverRuntimeExports].some((name) =>
				nativeArrayGuardExports.has(name),
			)
		) {
			const snapshot = nativeArraySnapshot.exec(code)?.[0];
			assert.equal(
				snapshot,
				undefined,
				`${name}: a bundle that never maps a list retained the native array snapshot \`${snapshot}\``,
			);
		}
		if (serverScenario) {
			assert.equal(hasServerRuntime, true, `${name}: public server import omitted its runtime`);
			assert.equal(hasRuntime, false, `${name}: unrelated client runtime reached server entry`);
			if (id === 'server-hooks') {
				assert.equal(
					modules.some((id) => id.endsWith('/packages/octane/src/dom-tables.js')),
					false,
					`${name}: unrelated DOM namespace tables reached isolated server helpers`,
				);
			}
			// The async-identity encoder reads an ASCII unit table built at module
			// load. A bundle without the encoder must drop the table; server-render
			// keeps the encoder, so it proves the pattern still matches. Oxc prints
			// string literals as template literals, so the quote may be a backtick.
			const encodesIdentities = serverRuntimeExports.includes('encodeAsyncIdentityString');
			if (id === 'server-render') {
				assert.equal(
					encodesIdentities,
					true,
					`${name}: the async-identity encoder was renamed or left server rendering; update this reachability check`,
				);
			}
			assert.equal(
				/\.toString\(16\)\.padStart\(4,\s*["'`]0["'`]\)/.test(code),
				encodesIdentities,
				encodesIdentities
					? `${name}: the async-identity encoder no longer formats code units; update this reachability check`
					: `${name}: a server bundle that never encodes an async identity retained its ASCII unit table`,
			);
		} else if (
			id === 'capture-only' ||
			id === 'behavior-root' ||
			id === 'binding-vanilla' ||
			id === 'binding-floating-ui'
		) {
			assert.equal(hasRuntime, false, `${name}: unrelated client runtime reached isolated entry`);
		} else if (id !== 'binding-motion' && id !== 'binding-aria') {
			assert.equal(hasRuntime, true, `${name}: executable feature omitted the client runtime`);
		}
		if (id === 'behavior-root') {
			assert.deepEqual(
				modules.filter((id) => /\/packages\/octane\/src\/compiler\//.test(id)),
				[],
				`${name}: compiler reached the behavior-only production bundle`,
			);
		}
		if (
			id === 'root-static-specialized' ||
			id === 'root-chained-jsx' ||
			id === 'root-static-local' ||
			id === 'root-callback-local' ||
			id === 'cli-spa-starter' ||
			(id === 'binding-apollo-client' && scenario.bundler === 'vite')
		) {
			assert.equal(
				runtimeExports.includes('__createVoidRoot') ||
					runtimeExports.includes('__createVoidRootDefaultOptions'),
				true,
				`${name}: the compiled application root lost compiler specialization`,
			);
			assert.equal(
				runtimeExports.includes('createRoot'),
				false,
				`${name}: the generic reusable-root API reached the specialized entry`,
			);
		} else if (id === 'root-static') {
			assert.equal(
				runtimeExports.includes('createRoot') ||
					runtimeExports.includes('__createRootDefaultOptions'),
				true,
				`${name}: the reusable root lost its returned-value contract`,
			);
			assert.equal(
				runtimeExports.includes('__createVoidRoot') ||
					runtimeExports.includes('__createVoidRootDefaultOptions'),
				false,
				`${name}: the reusable root was replaced by the void contract`,
			);
		} else if (name === 'component-owned-effects') {
			assert.equal(
				runtimeExports.includes('__vtSeen'),
				false,
				`${name}: an unused sibling retained the optional ViewTransition runtime`,
			);
		}
		if (id === 'binding-vanilla' || id === 'binding-hooks') {
			assert.equal(hasVanillaStore, true, `${name}: real Zustand vanilla store was externalized`);
		} else {
			assert.equal(hasVanillaStore, false, `${name}: unused binding reached the client bundle`);
		}
		if (scenario.forbidden) {
			const leaked = modules.filter((module) => scenario.forbidden.test(module));
			assert.deepEqual(
				leaked,
				[],
				`${name}: unrelated ${scenario.package} exports reached the production bundle`,
			);
		}

		const snapshot = await verifyScenario(id, executable, await renderServerMarkup(scenario));
		// A row's files are fetched separately, so each compresses on its own.
		for (const row of rows) {
			const measured = { raw: 0, gzip: 0, brotli: 0 };
			for (const file of row.files) {
				const bytes = Buffer.from(file);
				measured.raw += bytes.length;
				measured.gzip += gzipSync(bytes, { level: zlib.Z_BEST_COMPRESSION }).length;
				measured.brotli += brotliCompressSync(bytes, {
					params: { [zlib.BROTLI_PARAM_QUALITY]: zlib.BROTLI_MAX_QUALITY },
				}).length;
			}
			payload.targets.push({
				name: row.name,
				ops: Object.fromEntries(
					Object.entries(measured).map(([metric, value]) => [metric, stat(value)]),
				),
				meta: {
					modules: (row.modules ?? modules).map((id) =>
						id.startsWith(repository + path.sep) ? path.relative(repository, id) : id,
					),
					hasRuntime,
					hasServerRuntime,
					hasVanillaStore,
					...(scenario.package ? { bundler: scenario.bundler, package: scenario.package } : null),
					...(id.startsWith('root-static') || id === 'cli-spa-starter' ? { runtimeExports } : null),
					snapshot,
				},
			});
			console.log(
				`${row.name.padEnd(32)} raw ${String(measured.raw).padStart(6)}  ` +
					`gzip ${String(measured.gzip).padStart(5)}  brotli ${String(measured.brotli).padStart(5)}`,
			);
		}
	}
} catch (error) {
	payload.failed = error?.stack ?? String(error);
	console.error(`REACHABILITY FAIL: ${payload.failed}`);
	process.exitCode = 1;
} finally {
	if (process.env.BENCH_JSON) {
		fs.writeFileSync(process.env.BENCH_JSON, JSON.stringify(payload, null, '\t') + '\n');
	}
}
