import {
	flushSync,
	getRootRenderRetryKey,
	readContextFromScope,
	renderClientContextProvider,
	scheduleRenderCleanup,
	startTransition as startDomTransition,
	TRANSITION_ROOT_DRIVER,
	useInsertionEffect as useDomInsertionEffect,
	useLayoutEffect as useDomLayoutEffect,
	useRendererThenable as useDomRendererThenable,
	useState as useDomState,
	type Context,
	type Scope,
} from './runtime.js';
import { blockRare } from './runtime/block.js';
import {
	isRendererRegion,
	type RendererRegion,
	type UniversalBoundaryMetadata,
	type UniversalComponent,
	type UniversalContext,
	type UniversalPausedRender,
	type UniversalPreparedAttempt,
	type UniversalRoot,
	type UniversalSuspendedAttempt,
} from './universal-core.js';
import { registerClientRendererBridge } from './renderer-bridge.js';

const UNIVERSAL_BOUNDARY = Symbol.for('octane.universal.boundary');

interface HostBoundaryProps {
	root: UniversalRoot;
	component?: UniversalComponent<any>;
	props?: any;
	/** Compiler-owned `children` form used by statically declared boundaries. */
	children?: RendererRegion;
}

/** A paused attempt is a transition render the DOM's own slice yielded. */
type BoundaryAttempt = UniversalPreparedAttempt | UniversalPausedRender;

interface BoundaryOwner {
	readContext<T>(context: UniversalContext<T>): T;
	invalidate(transition: boolean): void;
	/** Whether a pending arm's retry waits until the DOM shows this boundary. */
	holdRetry(): boolean;
	setHidden(hidden: boolean): void;
	shouldYield(): boolean;
	/** Prepares the root; `invalidated`: the root has scheduled work to render. */
	prepareRoot(prepare: (invalidated: boolean) => BoundaryAttempt): BoundaryAttempt;
	/** Aborts an attempt the DOM discarded or keeps hidden, starting no DOM transition. */
	abortDiscarded(abort: () => void): void;
}

interface BoundaryRoot extends UniversalRoot {
	setBridge(owner: BoundaryOwner): void;
	clearBridge(owner: BoundaryOwner): void;
	__prepareBoundaryScheduled(
		component: UniversalComponent<any>,
		props: any,
		slice: boolean,
	): {
		readonly attempt: BoundaryAttempt;
		readonly transition: boolean;
		readonly projectedThenable: PromiseLike<unknown> | null;
	};
	__resumeBoundary(paused: UniversalPausedRender): BoundaryAttempt | null;
	__abortBoundary(attempt: UniversalPausedRender | UniversalSuspendedAttempt): void;
	__scheduleMicrotask(callback: () => void): void;
	__runCommitTasks(tasks: readonly (() => void)[]): void;
}

interface HostBoundaryState {
	root: BoundaryRoot;
	owner: BoundaryOwner;
	/** The DOM owner reached layout commit; this does not imply that a host batch ran. */
	ownerCommitted: boolean;
	/** The DOM owner installed its deletion lifetime, including while Suspense-hidden. */
	lifetimeCommitted: boolean;
	/** A suspended attempt reached insertion commit and retained the bridge for retry. */
	suspensionRetained: boolean;
	/** A retained suspended attempt later failed while preparing its retry. */
	retryErrored: boolean;
	/** An urgent update of the root was rendered, but not committed yet. */
	urgentOpen: boolean;
	pending: BoundaryAttempt | null;
}

function abortAttempt(root: BoundaryRoot, attempt: BoundaryAttempt): void {
	if (attempt.status === 'paused' || attempt.status === 'suspended') root.__abortBoundary(attempt);
	else attempt.abort();
}

const boundaryStates = new WeakMap<Scope, HostBoundaryState>();
// A root-held attempt may discard its initial DOM Scope before any effect
// commits. Carry only its ownership fact into the authoritative root retry;
// neither the abandoned Scope nor its context bridge belongs to the new mount.
const rootRetryOwnership = new WeakMap<object, WeakSet<UniversalRoot>>();
const BOUNDARY_INVALIDATE_SLOT = Symbol('octane.universal.boundary.invalidate');
const BOUNDARY_COMMIT_SLOT = Symbol('octane.universal.boundary.commit');
const BOUNDARY_ATTEMPT_LIFETIME_SLOT = Symbol('octane.universal.boundary.attempt-lifetime');
const BOUNDARY_LIFETIME_SLOT = Symbol('octane.universal.boundary.lifetime');
const BOUNDARY_VISIBLE_SLOT = Symbol('octane.universal.boundary.visible');

function assertRendererId(value: unknown): asserts value is string {
	if (typeof value !== 'string' || value.trim() === '') {
		throw new TypeError('Host boundary renderer must be a non-empty renderer id.');
	}
}

/** Coordinate real mixed-renderer owners without charging DOM-only roots. */
export function registerUniversalHostBridge(): void {
	registerClientRendererBridge(renderClientContextProvider, flushSync);
}

export function createUniversalHostBoundary(renderer: string): ((
	props: HostBoundaryProps,
	scope: Scope,
) => void) & {
	readonly [UNIVERSAL_BOUNDARY]: UniversalBoundaryMetadata;
} {
	assertRendererId(renderer);
	registerUniversalHostBridge();
	const boundary = ((props: HostBoundaryProps, scope: Scope) => {
		if (props.root.renderer !== renderer) {
			throw new Error(
				`Universal boundary ${JSON.stringify(renderer)} received root ${JSON.stringify(props.root.renderer)}.`,
			);
		}
		let component = props.component;
		let componentProps = props.props;
		if (props.children !== undefined) {
			const region = props.children;
			if (!isRendererRegion(region)) {
				throw new TypeError(
					`Universal boundary ${JSON.stringify(renderer)} expected compiler-owned renderer-region children.`,
				);
			}
			if (region.ownerRenderer !== 'dom' || region.childRenderer !== renderer) {
				throw new Error(
					`Universal boundary ${JSON.stringify(renderer)} cannot mount region ${JSON.stringify(region.ownerRenderer)} -> ${JSON.stringify(region.childRenderer)}.`,
				);
			}
			if (component !== undefined) {
				throw new Error(
					'A universal boundary cannot receive both component and renderer-region children.',
				);
			}
			component = region.component as UniversalComponent<any>;
			componentProps = region.props;
		}
		if (component === undefined) {
			throw new Error(
				`Universal boundary ${JSON.stringify(renderer)} requires a component or renderer-owned children.`,
			);
		}
		let state = boundaryStates.get(scope);
		const retryKey = getRootRenderRetryKey(scope, true);
		const retryingRootSuspension =
			retryKey !== null && rootRetryOwnership.get(retryKey)?.delete(props.root) === true;
		const [, invalidate] = useDomState(0, BOUNDARY_INVALIDATE_SLOT);
		if (state === undefined) {
			let rootInvalidated = false;
			// Whether the root raises an invalidation while this boundary prepares it,
			// and its lane: null for none, false once any is urgent.
			let preparing = false;
			let deferred: boolean | null = null;
			let discarding = false;
			let hidden = false;
			let heldRetry = false;
			const rerender = () => invalidate((value) => value + 1);
			const owner: BoundaryOwner = {
				readContext<T>(context: UniversalContext<T>) {
					return readContextFromScope(scope, context as Context<T>);
				},
				invalidate(transition) {
					rootInvalidated = true;
					if (preparing) deferred = deferred !== false && transition;
					// The root's transitions render in a DOM transition, so in the DOM's
					// transition task, after the urgent commit before them can paint.
					else if (transition) {
						if (!discarding) startDomTransition(rerender);
					} else rerender();
				},
				// The DOM drops what a hidden boundary renders, which gives the root this
				// retry back. Raising it again at once would loop.
				holdRetry() {
					return (heldRetry = hidden);
				},
				// The DOM can show the boundary without rendering it.
				setHidden(value) {
					hidden = value;
					if (!hidden && heldRetry) owner.invalidate(false);
				},
				// The root's transition render shares the budget of the DOM transition
				// slice rendering this boundary.
				shouldYield() {
					return TRANSITION_ROOT_DRIVER ? TRANSITION_ROOT_DRIVER.checkYield() : false;
				},
				prepareRoot(prepare) {
					const invalidated = rootInvalidated;
					rootInvalidated = false;
					heldRetry = false;
					preparing = true;
					try {
						return prepare(invalidated);
					} finally {
						preparing = false;
						// A superseded attempt requeues its transitions as this render
						// prepares. Re-rendering the boundary now would supersede this
						// render's attempt in turn, and raise the same invalidation again,
						// so the boundary renders again once this render commits. If the DOM
						// discards it or keeps it hidden, abortDiscarded applies instead.
						if (deferred !== null) {
							const transition = deferred;
							deferred = null;
							scheduleRenderCleanup(state!.root.__scheduleMicrotask, state!.root, () => {
								if (boundaryStates.get(scope) !== state) return;
								if (!transition || state!.pending === null) owner.invalidate(transition);
							});
						}
					}
				},
				// The DOM renders this boundary again when it renders the work it
				// discarded or shows the content it hides: once the Suspense settles,
				// the Activity is visible, or a preempted transition restarts. The
				// transitions the abort requeues wait for that render. A DOM transition
				// started now would render the same work again at once, and loop.
				abortDiscarded(abort) {
					discarding = true;
					try {
						abort();
					} finally {
						discarding = false;
					}
				},
			};
			state = {
				root: props.root as BoundaryRoot,
				owner,
				ownerCommitted: false,
				lifetimeCommitted: false,
				suspensionRetained: false,
				retryErrored: false,
				urgentOpen: false,
				pending: null,
			};
			boundaryStates.set(scope, state);
			blockRare(scope.block).keepsTransitions = true;
			state.root.setBridge(owner);
		} else if (state.root !== props.root) {
			throw new Error('Changing the root owned by a mounted universal boundary is not supported.');
		}
		const retryingRetainedSuspension = state.suspensionRetained;
		const failPrepare = (error: unknown): void => {
			if (retryingRetainedSuspension) state!.retryErrored = true;
			if (!state!.ownerCommitted) {
				boundaryStates.delete(scope);
				if (retryingRootSuspension && !state!.lifetimeCommitted) {
					// No insertion effect could install this initial owner's deletion
					// lifetime. A failed retained retry must still close its root, while
					// a first prepare failure continues to leave the root reusable.
					state!.root.__runCommitTasks([
						() => {
							throw error;
						},
						() => state!.root.unmount(),
						() => state!.root.clearBridge(state!.owner),
					]);
				}
				state!.root.clearBridge(state!.owner);
			}
		};
		let attempt: BoundaryAttempt;
		let transitionAttempt = false;
		let projectedThenable: PromiseLike<unknown> | null = null;
		try {
			attempt = state.owner.prepareRoot((invalidated) => {
				if (!invalidated) return state!.root.prepare(component, componentProps);
				const { urgentOpen } = state!;
				const preparation = state!.root.__prepareBoundaryScheduled(
					component,
					componentProps,
					!urgentOpen,
				);
				transitionAttempt = preparation.transition;
				projectedThenable = preparation.projectedThenable;
				if (!transitionAttempt) state!.urgentOpen = true;
				else if (urgentOpen && preparation.attempt.status === 'suspended') {
					// The transition waits for data. The urgent update can't wait with it.
					transitionAttempt = false;
					return state!.root.prepare(component, componentProps);
				}
				return preparation.attempt;
			});
		} catch (error) {
			failPrepare(error);
			throw error;
		}
		state.pending = attempt;
		if (attempt.status === 'paused') {
			// The root's transition render yielded with this DOM transition slice. The
			// slice's deferred work resumes it, all before this render commits, and
			// a throw there reaches the DOM boundary that a throw here would. Once
			// the DOM render commits or is discarded, scheduleRenderCleanup below
			// aborts a render the DOM never resumed.
			const driver = TRANSITION_ROOT_DRIVER!;
			const paused = attempt;
			const resume = (): void => {
				if (state!.pending !== paused) return;
				let next: BoundaryAttempt | null;
				try {
					next = state!.root.__resumeBoundary(paused);
				} catch (error) {
					failPrepare(error);
					throw error;
				}
				if (next === null) return;
				if (next.status === 'paused') driver.defer(resume, undefined, scope.block);
				else state!.pending = attempt = next;
			};
			driver.defer(resume, undefined, scope.block);
		}
		useDomLayoutEffect(
			() => {
				if (state!.pending !== attempt) return;
				try {
					if (attempt.status === 'prepared') {
						attempt.commit();
						state!.urgentOpen = false;
					}
					// Suspension commits the DOM owner's lifetime without accepting a
					// universal host batch. Retain its bridge so settlement can retry with
					// the same context and error owner.
					state!.ownerCommitted = true;
					state!.pending = null;
				} catch (error) {
					boundaryStates.delete(scope);
					state!.pending = null;
					try {
						state!.root.unmount();
					} finally {
						state!.root.clearBridge(state!.owner);
					}
					throw error;
				}
			},
			[attempt],
			BOUNDARY_COMMIT_SLOT,
		);
		// The DOM disconnects layout effects while it hides their content.
		const { owner } = state;
		useDomLayoutEffect(
			() => {
				owner.setHidden(false);
				return () => owner.setHidden(true);
			},
			[owner],
			BOUNDARY_VISIBLE_SLOT,
		);
		// Host-root ownership must survive DOM Suspense/Activity deactivation.
		// Mark each attempt separately: a prepared attempt that reaches insertion
		// commit owns the root even if a later sibling suspends before layout. A
		// self-suspended attempt retains only its retry bridge; deleting that owner
		// before a successful retry must leave the still-uncommitted root reusable.
		useDomInsertionEffect(
			() => {
				if (attempt.status === 'prepared') {
					state!.lifetimeCommitted = true;
					state!.suspensionRetained = false;
				} else if (attempt.status === 'suspended') {
					state!.suspensionRetained = true;
				}
			},
			[attempt],
			BOUNDARY_ATTEMPT_LIFETIME_SLOT,
		);
		// Insertion effects stay connected while retained content is hidden and
		// clean up only on actual deletion, which is exactly the owner lifetime.
		useDomInsertionEffect(
			() => {
				return () => {
					// Resolve through the map defensively so a failed render can never
					// leave a newer owner bridge captured by this effect's first closure.
					const ownedState = boundaryStates.get(scope) ?? state!;
					const mustUnmount =
						ownedState.ownerCommitted || ownedState.lifetimeCommitted || ownedState.retryErrored;
					boundaryStates.delete(scope);
					ownedState.lifetimeCommitted = false;
					ownedState.suspensionRetained = false;
					ownedState.retryErrored = false;
					const pending = ownedState.pending;
					ownedState.pending = null;
					ownedState.root.__runCommitTasks([
						() => {
							if (pending !== null) abortAttempt(ownedState.root, pending);
						},
						() => {
							if (mustUnmount) ownedState.root.unmount();
						},
						() => ownedState.root.clearBridge(ownedState.owner),
					]);
				};
			},
			[],
			BOUNDARY_LIFETIME_SLOT,
		);
		scheduleRenderCleanup(
			state.root.__scheduleMicrotask,
			state.root,
			() => {
				if (state!.pending !== attempt) return;
				state!.pending = null;
				state!.root.__runCommitTasks([
					() => state!.owner.abortDiscarded(() => abortAttempt(state!.root, attempt)),
					() => {
						// Preserve either a prepared deletion lifetime or a suspended retry
						// bridge when insertion committed before layout was skipped. Only an
						// attempt with neither marker was abandoned before owning anything.
						if (!state!.ownerCommitted && !state!.lifetimeCommitted && !state!.suspensionRetained) {
							if (boundaryStates.get(scope) === state) boundaryStates.delete(scope);
							state!.root.clearBridge(state!.owner);
						}
					},
				]);
			},
			() => {
				if (
					scope.block.disposed &&
					!state!.ownerCommitted &&
					!state!.lifetimeCommitted &&
					!state!.suspensionRetained
				) {
					// The DOM retry may run before the foreign scheduler's abort. Clear
					// the dead scope's bridge now; prepare() supersedes its old attempt,
					// and the delayed clearBridge remains guarded by owner identity.
					if (boundaryStates.get(scope) === state) boundaryStates.delete(scope);
					state!.root.clearBridge(state!.owner);
				}
			},
		);
		// A root-level suspension has no universal @pending arm of its own. Project
		// it through the DOM owner so the nearest authored DOM @pending boundary can
		// hide the Canvas shell and render its fallback. The queued abort above
		// releases the attempt transaction; an insertion-committed owner retains
		// its bridge so settlement retries through the DOM boundary.
		if (projectedThenable === null && attempt.status === 'suspended' && !transitionAttempt) {
			projectedThenable = attempt.thenable;
		}
		if (projectedThenable !== null) {
			const key = getRootRenderRetryKey(scope);
			if (key !== null) {
				let roots = rootRetryOwnership.get(key);
				if (roots === undefined) rootRetryOwnership.set(key, (roots = new WeakSet()));
				roots.add(state.root);
			}
			useDomRendererThenable(projectedThenable);
		}
	}) as ((props: HostBoundaryProps, scope: Scope) => void) & {
		readonly [UNIVERSAL_BOUNDARY]: UniversalBoundaryMetadata;
	};
	Object.defineProperty(boundary, UNIVERSAL_BOUNDARY, {
		value: Object.freeze({
			id: `dom->${renderer}`,
			ownerRenderer: 'dom',
			childRenderer: renderer,
			childrenProp: 'children',
		}),
	});
	return boundary;
}
