import { ErrorBoundary, use, useState, useCallback, useEffect, useLayoutEffect } from 'octane';
import { __runOnCatch } from 'octane/internal/client';

// Inner component that throws on render when `props.bang` is true.
function ThrowsOnRender(props) @{
	if (props.bang) {
		throw new Error('render boom');
	}
	<p class="ok">{'rendered'}</p>
}

// Inner component that registers a useEffect that throws after mount.
function ThrowsInEffect(props) @{
	useEffect(
		(trigger) => {
			if (trigger) throw new Error('effect boom');
		},
		[props.bang],
	);
	<p class="ok">{'ok-for-now'}</p>
}

// Boundary catches render errors. Reset button re-attempts the try body.
export function RenderBoundary(props) @{
	<>
		@try {
			<div class="ok-wrap">
				<ThrowsOnRender bang={props.bang} />
			</div>
		} @catch (err, reset) {
			<div class="caught">
				<span class="msg">{err.message as string}</span>
				<button onClick={() => reset()}>{'retry'}</button>
			</div>
		}
	</>
}

// The catch arm records the reset function it receives on each render.
export function ResetIdentityBoundary(props: { label: string; resets: Array<() => void> }) @{
	@try {
		<ThrowsOnRender bang={true} />
	} @catch (err, reset) {
		props.resets.push(reset);
		<p class="caught">{props.label as string}</p>
	}
}

interface ReportingBoundaryProps {
	bang: boolean;
	label: string;
	state: { reported?: unknown };
	report: (error: unknown) => void;
	fromChild?: boolean;
}

function NestedCatchReporter(props: { report: (error: unknown) => void }) @{
	__runOnCatch(() => props.report('nested child'));
	<p>nested callback ran</p>
}

export function ReportingBoundary(props: ReportingBoundaryProps) @{
	@try {
		@try {
			<ThrowsOnRender bang={props.bang} />
		} @catch (error, reset) {
			if (!props.fromChild) __runOnCatch(() => props.report(error));
			<div class="reported-catch" data-reported={String(props.state.reported === error)}>
				@if (props.fromChild) {
					<NestedCatchReporter report={props.report} />
				}
				<span>{(props.label + ':' + (error as Error).message) as string}</span>
				<button onClick={() => reset()}>retry</button>
			</div>
		}
	} @catch (error) {
		<p class="reporting-outer">{String(error)}</p>
	}
}

// Boundary catches effect errors too.
export function EffectBoundary(props) @{
	<>
		@try {
			<div class="ok-wrap">
				<ThrowsInEffect bang={props.bang} />
			</div>
		} @catch (err) {
			<div class="caught">
				<span class="msg">{err.message as string}</span>
			</div>
		}
	</>
}

export interface ResetsAtOnceProps {
	from: 'ref' | 'layout effect';
	/** How often the part still fails. */
	state: { fails: number };
	version?: number;
}

function FailsInCommit({ from, state }: ResetsAtOnceProps) @{
	const fail = (at: string) => {
		if (at === from && state.fails-- > 0) throw new Error('part');
	};
	const ref = useCallback((element: Element | null) => {
		if (element !== null) fail('ref');
	}, []);
	useLayoutEffect(() => fail('layout effect'), []);
	<p class="ok" {ref}>
		ok
	</p>
}

function ResetsInLayoutEffect(props: { reset: () => void }) @{
	useLayoutEffect(() => props.reset(), []);
	<p>again</p>
}

export function ResetsAtOnce(props: ResetsAtOnceProps) @{
	@try {
		@try {
			<FailsInCommit key={props.version} {...props} />
		} @catch (_, reset) {
			<ResetsInLayoutEffect {reset} />
		}
	} @catch (error) {
		<>
			<p class="outer">{(error as Error).message}</p>
			<p class="cause">{((error as Error).cause as Error).message}</p>
		</>
	}
}

// Nested boundaries — outer is fallback; inner handles its own subtree first.
function AlwaysThrows() @{
	throw new Error('always');
	<p>{'never'}</p>
}

export function Nested() @{
	<>
		@try {
			<div class="outer">
				@try {
					<AlwaysThrows />
				} @catch (err) {
					<span class="inner-msg">{('inner: ' + err.message) as string}</span>
				}
			</div>
		} @catch (err) {
			<span class="outer-msg">{('outer: ' + err.message) as string}</span>
		}
	</>
}

// Boundary with state that should survive when the boundary stays in `try`.
export function StatefulInside() @{
	const [n, setN] = useState(0);
	<>
		@try {
			<div class="wrap">
				<button id="inc" onClick={() => setN(n + 1)}>
					{n as string}
				</button>
			</div>
		} @catch (err) {
			<span class="caught">{err.message as string}</span>
		}
	</>
}

// A boundary component renders its children through a fragment hole, because
// a bare `{children}` as the try body is a JavaScript block, not a hole.
function ChildrenBoundary(props) @{
	@try {
		<>{props.children}</>
	} @catch (err) {
		<span class="caught">{err.message as string}</span>
	}
}

export function ChildrenBoundaryHost(props) @{
	<div class="host">
		<ChildrenBoundary>
			<ThrowsOnRender bang={props.bang} />
		</ChildrenBoundary>
	</div>
}

type Reload = { request(): Promise<string>; again(reset: () => void): void };

function Orders(props: Reload) @{
	<p class="ok">{use(props.request()) as string}</p>
}

function Retry(props: Reload & { error: Error; reset: () => void }) @{
	<button onClick={() => props.again(props.reset)}>{props.error.message as string}</button>
}

export function ReloadInCatch(props: Reload) @{
	@try {
		<Orders {...props} />
	} @catch (error, reset) {
		<Retry {...props} error={error as Error} reset={reset} />
	}
}

export function ReloadInErrorBoundary(props: Reload) @{
	<ErrorBoundary
		fallback={(error, reset) => <Retry {...props} error={error as Error} reset={reset} />}
	>
		<Orders {...props} />
	</ErrorBoundary>
}

export function ReloadBelowPending(props: Reload & { page: (props: Reload) => unknown }) @{
	const Page = props.page;
	@try {
		<Page request={props.request} again={props.again} />
	} @pending {
		<p class="wait">loading</p>
	}
}
