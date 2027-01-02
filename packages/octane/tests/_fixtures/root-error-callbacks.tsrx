// Fixtures for the React 19 root error-callback options (onCaughtError /
// onUncaughtError on createRoot/hydrateRoot). Each host pairs a thrower with
// (or without) a boundary so the tests can drive both report channels through
// the render and passive-effect paths.
import {
	Activity,
	createElement,
	ErrorBoundary,
	Suspense as CaughtSuspense,
	use,
	useCallback,
	useEffect,
	useLayoutEffect,
	useState,
} from 'octane';
import { HYDRATION_RANGE_BOUNDARY } from 'octane/internal/client';
import type { ComponentBody } from 'octane';

interface CaughtFallbackOptions {
	fallbackRef?: { current: HTMLSpanElement | null };
	onFallbackLayout?: () => void;
	fallbackError?: Error;
}

export interface ParentErrorProps extends CaughtFallbackOptions {
	error: Error | null;
}

function ParentDrivenThrower(props: ParentErrorProps) @{
	if (props.error !== null) throw props.error;
	<span>ok</span>
}

function caughtRenderText(error: unknown): string {
	return 'caught:' + (error as Error).message;
}

export function CaughtRenderFallback(props: { error: unknown } & CaughtFallbackOptions) @{
	if (props.fallbackError !== undefined) throw props.fallbackError;
	useLayoutEffect(() => props.onFallbackLayout?.(), [props.onFallbackLayout]);
	<span data-error-fallback ref={props.fallbackRef}>
		{caughtRenderText(props.error) as string}
	</span>
}

function renderCaughtFallback(error: unknown, props: CaughtFallbackOptions) {
	return createElement(CaughtRenderFallback, {
		error,
		fallbackRef: props.fallbackRef,
		onFallbackLayout: props.onFallbackLayout,
		fallbackError: props.fallbackError,
	});
}

export function LiteralCaughtParentError(props: ParentErrorProps) @{
	<ErrorBoundary fallback={(error: unknown) => renderCaughtFallback(error, props)}>
		<ParentDrivenThrower error={props.error} />
	</ErrorBoundary>
}

export function DescriptorCaughtParentError(props: ParentErrorProps) {
	return createElement(ErrorBoundary, {
		fallback: (error: unknown) => renderCaughtFallback(error, props),
		children: createElement(ParentDrivenThrower, { error: props.error }),
	});
}

export function InlineCaughtParentError(props: ParentErrorProps) @{
	@try {
		<ParentDrivenThrower error={props.error} />
	} @catch (error: unknown, _reset: () => void) {
		<CaughtRenderFallback
			error={error}
			fallbackRef={props.fallbackRef}
			onFallbackLayout={props.onFallbackLayout}
			fallbackError={props.fallbackError}
		/>
	}
}

export function PassthroughCaughtRoot(props: ParentErrorProps) @{
	<InlineCaughtParentError {...props} />
}

PassthroughCaughtRoot[HYDRATION_RANGE_BOUNDARY] = 'passthrough';

export function ParentDrivenCaughtHost(
	props: {
		boundary: ComponentBody<ParentErrorProps>;
		error: Error;
		initiallyThrow: boolean;
		tailError?: Error;
	} & CaughtFallbackOptions,
) @{
	const [bang, setBang] = useState(props.initiallyThrow);
	const Boundary = props.boundary;
	<main>
		<button data-trigger="boundary-error" onClick={() => setBang(true)}>
			trigger
		</button>
		<Boundary
			error={bang ? props.error : null}
			fallbackRef={props.fallbackRef}
			onFallbackLayout={props.onFallbackLayout}
			fallbackError={props.fallbackError}
		/>
		<CaughtHostTail failed={bang} error={props.tailError} />
	</main>
}

function CaughtHostTail(props: { failed: boolean; error?: Error }) @{
	if (props.failed && props.error !== undefined) throw props.error;
	<span>{props.failed ? 'tail:failed' : 'tail:ready'}</span>
}

export function LayoutResetCaughtHost(props: { error: Error } & CaughtFallbackOptions) @{
	const [failed, setFailed] = useState(true);
	<main>
		<ErrorBoundary
			fallback={(error: unknown, reset: () => void) =>
				renderCaughtFallback(error, {
					fallbackRef: props.fallbackRef,
					onFallbackLayout: () => {
						props.onFallbackLayout?.();
						setFailed(false);
						reset();
					},
				})
			}
		>
			<ParentDrivenThrower error={failed ? props.error : null} />
		</ErrorBoundary>
		<CaughtHostTail failed={failed} />
	</main>
}

export interface HiddenCaughtActions {
	fail: () => void;
	wait: () => void;
}

interface HiddenCaughtProps extends CaughtFallbackOptions {
	api: HiddenCaughtActions;
	error: Error;
	initial: Promise<string>;
	pending: Promise<string>;
}

function IndependentlyCaughtOwner(props: HiddenCaughtProps) @{
	const [failed, setFailed] = useState(false);
	props.api.fail = () => setFailed(true);
	@try {
		<ParentDrivenThrower error={failed ? props.error : null} />
	} @catch (error: unknown, _reset: () => void) {
		<CaughtRenderFallback
			error={error}
			fallbackRef={props.fallbackRef}
			onFallbackLayout={props.onFallbackLayout}
		/>
	}
}

function IndependentlyPendingSibling(props: HiddenCaughtProps) @{
	const [promise, setPromise] = useState(props.initial);
	props.api.wait = () => setPromise(props.pending);
	const value = use(promise);
	<span>{value as string}</span>
}

export function HiddenInlineCaughtHost(props: HiddenCaughtProps) @{
	@try {
		<main>
			<IndependentlyCaughtOwner {...props} />
			<span>|</span>
			<IndependentlyPendingSibling {...props} />
		</main>
	} @pending {
		<span>outer loading</span>
	}
}

export interface FailingRefProps extends CaughtFallbackOptions {
	api: { toggle: () => void };
	on: 'mount' | 'unmount';
	error: Error;
}

function FailingRefContent(props: FailingRefProps) @{
	const [shown, setShown] = useState(props.on === 'unmount');
	props.api.toggle = () => setShown(!shown);
	const ref = useCallback((element: HTMLSpanElement | null) => {
		if (element !== null && props.on === 'mount') throw props.error;
		return () => {
			if (props.on === 'unmount') throw props.error;
		};
	}, []);
	@if (shown) {
		<span {ref}>content</span>
	}
}

export function FailingRefHost(props: FailingRefProps) @{
	@try {
		<FailingRefContent {...props} />
	} @catch (error) {
		<CaughtRenderFallback
			{error}
			fallbackRef={props.fallbackRef}
			onFallbackLayout={props.onFallbackLayout}
		/>
	}
}

type FailingPart = { phase: 'ref' | 'layout'; error: Error };

function FailsInCommit(props: FailingPart) @{
	const ref = useCallback((element: HTMLSpanElement | null) => {
		if (element !== null && props.phase === 'ref') throw props.error;
	}, []);
	useLayoutEffect(() => {
		if (props.phase === 'layout') throw props.error;
	}, []);
	<span {ref}>content</span>
}

function RunsLayoutEffect(props: { run: () => void }) @{
	useLayoutEffect(() => props.run(), []);
	<i />
}

export interface FailingPartsProps {
	api: { show: () => void };
	parts: FailingPart[];
	inner: FailingPart | null;
	onLayout: () => void;
}

export function FailingPartsHost(props: FailingPartsProps) @{
	const [shown, setShown] = useState(false);
	props.api.show = () => setShown(true);
	@try {
		@if (shown) {
			<>
				@for (const part of props.parts; key part.error.message) {
					<FailsInCommit {...part} />
				}
				@if (props.inner !== null) {
					@try {
						<FailsInCommit {...props.inner} />
					} @catch (error) {
						<p>{('inner ' + caughtRenderText(error)) as string}</p>
					}
				}
				<RunsLayoutEffect run={props.onLayout} />
			</>
		}
	} @catch (error) {
		<p>{('outer ' + caughtRenderText(error)) as string}</p>
	}
}

export interface HidingCleanupProps {
	api: { hide: () => void; show: () => void; fail: () => void };
	by: 'activity' | 'suspense';
	phase: 'passive' | 'layout' | 'ref';
	error: Error;
	caught: boolean;
	data: Promise<string>;
	details: Promise<string> | null;
	/** Puts the cleanup and the other ref into the content of the @catch. */
	inCatch?: boolean;
	otherRef?: (element: Element | null) => void;
	catchRef?: (element: Element | null) => void;
	ownPending?: boolean;
	/** The error of a second cleanup beside the first one. */
	second?: Error;
	/** The own @pending shows instead of the outer one, and its cleanup throws this. */
	loadingError?: Error;
}

function FailingCleanup(props: Pick<HidingCleanupProps, 'phase' | 'error'>) @{
	useLayoutEffect(
		() => () => {
			if (props.phase === 'layout') throw props.error;
		},
		[],
	);
	useEffect(
		() => () => {
			if (props.phase === 'passive') throw props.error;
		},
		[],
	);
	const ref = useCallback(
		() => () => {
			if (props.phase === 'ref') throw props.error;
		},
		[],
	);
	<span {ref}>content</span>
}

function LoadedText(props: { promise: Promise<string> }) @{
	const value = use(props.promise);
	<span>{value as string}</span>
}

function RenderFails() @{
	throw new Error('render-boom');
	<i />
}

function CleanupAndRef(props: HidingCleanupProps) @{
	<>
		<FailingCleanup {...props} />
		@if (props.second) {
			<FailingCleanup phase={props.phase} error={props.second} />
		}
		@if (props.loadingError) {
			<LoadsOnHide {...props} />
		}
		<b ref={props.otherRef} />
		<FailsOnDemand api={props.api} />
	</>
}

function HidingTryContent(props: HidingCleanupProps) @{
	@if (props.inCatch) {
		<RenderFails />
	} @else {
		<CleanupAndRef {...props} />
	}
}

function HidingCatchContent(props: HidingCleanupProps & { caughtError: unknown }) @{
	<p ref={props.catchRef}>
		{caughtRenderText(props.caughtError) as string}
		@if (props.inCatch) {
			<CleanupAndRef {...props} />
		}
		@if (props.details !== null) {
			<LoadedText promise={props.details} />
		}
	</p>
}

function OwnLoading(props: { error?: Error }) @{
	useLayoutEffect(
		() => () => {
			if (props.error) throw props.error;
		},
		[],
	);
	<span>own loading</span>
}

function HidingCleanupRow(props: HidingCleanupProps) @{
	@if (props.caught && props.ownPending) {
		@try {
			<HidingTryContent {...props} />
		} @pending {
			<OwnLoading error={props.loadingError} />
		} @catch (error) {
			<HidingCatchContent {...props} caughtError={error} />
		}
	} @else if (props.caught) {
		@try {
			<HidingTryContent {...props} />
		} @catch (error) {
			<HidingCatchContent {...props} caughtError={error} />
		}
	} @else {
		<FailingCleanup {...props} />
	}
}

function LoadsOnHide(props: { api: { hide?: () => void }; data: Promise<string> }) @{
	const [loads, setLoads] = useState(false);
	props.api.hide = () => setLoads(true);
	@if (loads) {
		<LoadedText promise={props.data} />
	}
}

function HiddenByActivity(props: HidingCleanupProps) @{
	const [hidden, setHidden] = useState(false);
	props.api.hide = () => setHidden(true);
	props.api.show = () => setHidden(false);
	<Activity mode={hidden ? 'hidden' : 'visible'}>
		<HidingCleanupRow {...props} />
	</Activity>
}

export function HidingCleanupHost(props: HidingCleanupProps) @{
	<main>
		<span>{'beside|'}</span>
		@if (props.by === 'activity') {
			<HiddenByActivity {...props} />
		} @else {
			@try {
				// No element of its own around them: each one gets hidden itself.
				<>
					@if (!props.loadingError) {
						<LoadsOnHide {...props} />
					}
					<HidingCleanupRow {...props} />
				</>
			} @pending {
				<span>outer loading</span>
			}
		}
	</main>
}

export function HidingCatchContentHost(props: HidingCleanupProps) @{
	@try {
		<HidingCleanupHost {...props} />
	} @catch (error) {
		<span>{('outer ' + caughtRenderText(error)) as string}</span>
	}
}

export interface WaitingCatchProps extends Pick<HidingCleanupProps, 'phase' | 'error' | 'details'> {
	api: { fail: () => void; remove: () => void; hide?: () => void };
	data?: Promise<string>;
}

function FailsOnDemand(props: { api: { fail: () => void }; text?: string }) @{
	const [failed, setFailed] = useState(false);
	props.api.fail = () => setFailed(true);
	if (failed) throw new Error('render-boom');
	<i>{(props.text ?? '') as string}</i>
}

export function WaitingCatchHost(props: WaitingCatchProps) @{
	const [removed, setRemoved] = useState(false);
	props.api.remove = () => setRemoved(true);
	@try {
		<>
			@if (props.data) {
				<LoadsOnHide api={props.api} data={props.data} />
			}
			@if (removed) {
				<span>removed</span>
			} @else {
				@try {
					<section>
						<FailingCleanup {...props} />
						<FailsOnDemand api={props.api} text="|ready" />
					</section>
				} @catch (error) {
					<LoadedText promise={props.details!} />
				}
			}
		</>
	} @pending {
		<span>outer loading</span>
	} @catch (error) {
		<span>{('outer ' + caughtRenderText(error)) as string}</span>
	}
}

/** The root waits for the @catch: its @pending can't show, and none is further out. */
export function RootWaitsForCatchHost(props: WaitingCatchProps) @{
	@try {
		@try {
			<section>
				<FailingCleanup {...props} />
				<FailsOnDemand api={props.api} text="|ready|" />
				<LoadsOnHide api={props.api} data={props.data!} />
			</section>
		} @pending {
			<span>parts loading</span>
		}
	} @pending {
		<span>loading</span>
	} @catch (error) {
		<LoadedText promise={props.details!} />
	}
}

export interface FailsBetweenSectionsProps extends Pick<HidingCleanupProps, 'error'> {
	api: {
		fail: () => void;
		remove: () => void;
		before: (count: number) => void;
		after: (count: number) => void;
		reset?: () => void;
	};
	ownPending: boolean;
	/** The error of a second cleanup, which runs when the @catch takes the place of the content. */
	restError?: Error;
	/** The error of a second cleanup, which fails after the commit. */
	lateError?: Error;
	/** What the @catch loads for an error message, and for what came back. It shows at once if there is nothing. */
	details: Record<string, Promise<string> | undefined>;
	/** What an area in the @catch loads, which has a @pending of its own. */
	area?: () => Promise<string>[];
	onCommit: (entry: string) => void;
}

function CountingSection(
	props: Pick<FailsBetweenSectionsProps, 'api' | 'onCommit'> & { side: 'before' | 'after' },
) @{
	const [count, setCount] = useState(0);
	const { api, onCommit, side } = props;
	api[side] = setCount;
	const ref = useCallback((element: HTMLElement | null) => {
		if (element !== null) onCommit(side + ' ref');
	}, []);
	useLayoutEffect(() => {
		onCommit(side + ' layout ' + count);
	}, [count]);
	useEffect(() => {
		onCommit(side + ' effect ' + count);
	}, [count]);
	<section>
		<b>{count as number}</b>
		<ul>
			@for (const item of Array.from({ length: count }, (_, index) => index); key item) {
				<li>{item as number}</li>
			}
		</ul>
		<input value={String(count)} onChange={() => {}} />
		@if (count === 1) {
			<i {ref}>one</i>
		}
	</section>
}

function FailingContent(props: FailsBetweenSectionsProps) @{
	const [removed, setRemoved] = useState(false);
	props.api.remove = () => setRemoved(true);
	<>
		@if (removed) {
			<span>removed</span>
		} @else {
			<>
				<FailingCleanup phase="layout" error={props.error} />
				@if (props.lateError) {
					<FailingCleanup phase="passive" error={props.lateError} />
				}
				<FailsOnDemand api={props.api} text="|ready" />
			</>
		}
		@if (props.restError) {
			<FailingCleanup phase="layout" error={props.restError} />
		}
	</>
}

function DetailsOfError(props: { error: Error; details: FailsBetweenSectionsProps['details'] }) @{
	const details = props.details[props.error.message];
	const text = details ? use(details) : 'at once';
	const more = props.details[text];
	<span>{(props.error.message + ' ' + text + (more ? ' ' + use(more) : '')) as string}</span>
}

function LoadedArea(props: { load: () => Promise<string>[] }) @{
	const texts = props.load().map((text) => use(text));
	<i>{texts.join(' ') as string}</i>
}

/** One commit updates both sections and replaces the content between them. */
export function FailsBetweenSectionsHost(props: FailsBetweenSectionsProps) @{
	<>
		<CountingSection api={props.api} onCommit={props.onCommit} side="before" />
		<div>
			@if (props.ownPending) {
				@try {
					<FailingContent {...props} />
				} @pending {
					<span>loading</span>
				} @catch (error) {
					<DetailsOfError error={error as Error} details={props.details} />
				}
			} @else {
				@try {
					<FailingContent {...props} />
				} @catch (error, reset) {
					props.api.reset = reset;
					<>
						@if (props.area) {
							@try {
								<LoadedArea load={props.area} />
							} @pending {
								<i>loading</i>
							}
						}
						<DetailsOfError error={error as Error} details={props.details} />
					</>
				}
			}
		</div>
		<CountingSection api={props.api} onCommit={props.onCommit} side="after" />
	</>
}

export interface FailingCatchProps extends Pick<HidingCleanupProps, 'phase' | 'error'> {
	api: WaitingCatchProps['api'];
	onCatchRender: () => void;
}

function CatchFails(props: Pick<FailingCatchProps, 'onCatchRender'>) @{
	props.onCatchRender();
	throw new Error('catch-boom');
	<i />
}

export function FailingCatchHost(props: FailingCatchProps) @{
	<main>
		<span>{'beside|'}</span>
		@try {
			<section>
				<FailingCleanup {...props} />
				<FailsOnDemand api={props.api} text="|ready" />
			</section>
		} @catch (error) {
			<CatchFails onCatchRender={props.onCatchRender} />
		}
	</main>
}

export interface ReparkCaughtActions {
	wait: () => void;
	replace: () => void;
}

interface SuspenseReparkCaughtProps extends CaughtFallbackOptions {
	api: ReparkCaughtActions;
	firstError: Error;
	secondError: Error;
	initial: Promise<string>;
	pending: Promise<string>;
}

function ReparkPendingSibling(props: { promise: Promise<string> }) @{
	const value = use(props.promise);
	<span>{('|' + value) as string}</span>
}

export function SuspenseReparkCaughtHost(props: SuspenseReparkCaughtProps) @{
	const [second, setSecond] = useState(false);
	const [promise, setPromise] = useState(props.initial);
	props.api.wait = () => setPromise(props.pending);
	props.api.replace = () => setSecond(true);
	<CaughtSuspense fallback={<span>outer loading</span>}>
		<main>
			@if (second) {
				<DescriptorCaughtParentError
					error={props.secondError}
					fallbackRef={props.fallbackRef}
					onFallbackLayout={props.onFallbackLayout}
				/>
			} @else {
				<DescriptorCaughtParentError
					error={props.firstError}
					fallbackRef={props.fallbackRef}
					onFallbackLayout={props.onFallbackLayout}
				/>
			}
			<ReparkPendingSibling promise={promise} />
		</main>
	</CaughtSuspense>
}

interface InterruptedActivityCaughtProps extends ParentErrorProps {
	mode: 'hidden' | 'visible';
	promise: Promise<string> | null;
	siblingOutside: boolean;
}

function ActivityCaughtPendingSibling(props: { promise: Promise<string> | null }) @{
	const value = props.promise === null ? 'initial' : use(props.promise);
	<span>{('|' + value) as string}</span>
}

function ActivityCaughtContents(props: InterruptedActivityCaughtProps) @{
	<section>
		<DescriptorCaughtParentError
			error={props.error}
			fallbackRef={props.fallbackRef}
			onFallbackLayout={props.onFallbackLayout}
		/>
		@if (!props.siblingOutside) {
			<ActivityCaughtPendingSibling promise={props.promise} />
		}
	</section>
}

export function InterruptedActivityCaughtHost(props: InterruptedActivityCaughtProps) @{
	<CaughtSuspense fallback={<span>outer loading</span>}>
		<main>
			<span>shell|</span>
			<Activity mode={props.mode}>
				<ActivityCaughtContents {...props} />
			</Activity>
			@if (props.siblingOutside) {
				<ActivityCaughtPendingSibling promise={props.promise} />
			}
		</main>
	</CaughtSuspense>
}

let bumpRender: (() => void) | null = null;
export function triggerRenderThrow(): void {
	bumpRender!();
}

function RenderThrower() @{
	const [bang, setBang] = useState(false);
	bumpRender = () => setBang(true);
	if (bang) {
		throw new Error('render-boom');
	}
	<span id="ok">ok</span>
}

export function CaughtHost() @{
	<ErrorBoundary fallback={(e: unknown) => 'caught:' + (e as Error).message}>
		<RenderThrower />
	</ErrorBoundary>
}

function CleanedUpThrower(props: { cleanup: () => void }) @{
	useLayoutEffect(() => props.cleanup, []);
	<RenderThrower />
}

export function CleanedUpCaughtHost(props: { cleanup: () => void }) @{
	@try {
		<CleanedUpThrower cleanup={props.cleanup} />
	} @catch {
		<span>{'caught'}</span>
	}
}

export function UncaughtHost() @{
	<main>
		<RenderThrower />
	</main>
}

// Throws during the FIRST render — exercises the synchronous initial-mount
// error path (the first root.render() mounts synchronously in Octane) and the
// hydration render path, both of which must honor onUncaughtError.
export function MountThrower() @{
	throwOnMount();
}

function RenderRecord(props: { record: () => void }) @{
	props.record();
	<i />
}

// Records during render, after content of its own, then throws on mount.
export function RecordingMountThrower(props: { record: () => void }) @{
	<section>
		<b>{'before'}</b>
		<RenderRecord record={props.record} />
		<MountThrower />
	</section>
}

function throwOnMount(): string {
	throw new Error('mount-boom');
}

// Teardown-phase throwers: a passive-effect cleanup and a callback-ref cleanup
// that throw during deletion. Deletion-phase errors route to the enclosing
// boundary when one exists; otherwise they are the uncaught teardown channel.
export function CleanupThrower() @{
	useEffect(() => {
		return () => {
			throw new Error('cleanup-boom');
		};
	}, []);
	<span id="ct">ct</span>
}

export function CleanupHost() @{
	<main>
		<CleanupThrower />
	</main>
}

let removeCleanupThrower: (() => void) | null = null;
export function triggerCleanupThrowerRemoval(): void {
	removeCleanupThrower!();
}

export function CaughtCleanupHost() @{
	const [on, setOn] = useState(true);
	removeCleanupThrower = () => setOn(false);
	<ErrorBoundary fallback="cleanup-caught">
		@if (on) {
			<CleanupThrower />
		} @else {
			<span id="off">off</span>
		}
	</ErrorBoundary>
}

function RefThrower() @{
	<span
		id="rt"
		ref={(_el) => {
			return () => {
				throw new Error('ref-boom');
			};
		}}
	/>
}

export function RefCleanupHost() @{
	<main>
		<RefThrower />
	</main>
}

// Interactive recovery probe: a recovered root must keep its container's event
// delegation, so a click on freshly rendered content still reaches handlers.
export function ClickCounter() @{
	const [n, setN] = useState(0);
	<button id="counter" onClick={() => setN(n + 1)}>
		{'n:' + n}
	</button>
}

let bumpEffect: (() => void) | null = null;
export function triggerEffectThrow(): void {
	bumpEffect!();
}

function EffectThrower() @{
	const [bang, setBang] = useState(false);
	bumpEffect = () => setBang(true);
	useEffect(() => {
		if (bang) {
			throw new Error('effect-boom');
		}
	}, [bang]);
	<span id="eok">eok</span>
}

export function CaughtEffectHost() @{
	<ErrorBoundary fallback="effect-caught">
		<EffectThrower />
	</ErrorBoundary>
}

export interface FailingFallbackApi {
	failContent(channel: 'render' | 'layout'): void;
	failFallback(error: Error): void;
}

function ContentOfFailingFallback(props: { api: FailingFallbackApi }) @{
	const [channel, setChannel] = useState('');
	props.api.failContent = setChannel;
	if (channel === 'render') throw new Error('content');
	useLayoutEffect(() => {
		if (channel === 'layout') throw new Error('content');
	}, [channel]);
	<span>ok</span>
}

function FailingFallback(props: {
	api: FailingFallbackApi;
	error: unknown;
	fail?: (error: unknown) => unknown;
	text?: Promise<string> | undefined;
}) @{
	const [later, setLater] = useState<Error | null>(null);
	props.api.failFallback = setLater;
	if (props.fail) throw props.fail(props.error);
	if (later !== null) throw later;
	<span>{(caughtRenderText(props.error) + (props.text ? use(props.text) : '')) as string}</span>
}

/** Three boundaries. `fail` holds what the fallbacks throw, from the inside out. */
export function FailingFallbackHost(props: {
	api: FailingFallbackApi;
	fail: ((error: unknown) => unknown)[];
	text?: Promise<string>;
}) @{
	const { api, fail, text } = props;
	@try {
		@try {
			@try {
				<ContentOfFailingFallback {api} />
			} @catch (error) {
				<FailingFallback {api} {error} fail={fail[0]} />
			}
		} @catch (error) {
			<FailingFallback {api} {error} fail={fail[1]} {text} />
		}
	} @catch (error) {
		<FailingFallback {api} {error} />
	}
}

export function UncaughtEffectHost() @{
	<main>
		<EffectThrower />
	</main>
}
