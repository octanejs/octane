import {
	Suspense,
	ErrorBoundary,
	use,
	useEffect,
	useLayoutEffect,
	useLayoutSnapshot,
	useState,
} from 'octane';

export function Suspender(props) @{
	const v = use(props.promise);
	<span id="v">{('v:' + v) as string}</span>
}

export function SuspenseHost(props) @{
	<Suspense fallback="loading">
		<ErrorBoundary fallback="caught">
			<UpdateSuspender promise={props.promise} />
		</ErrorBoundary>
	</Suspense>
}

function UpdateSuspender(props) @{
	const [pending, setPending] = useState(false);
	<section>
		<button id="suspend" onClick={() => setPending(true)}>
			suspend
		</button>
		@if (pending) {
			<Suspender promise={props.promise} />
		} @else {
			<span id="ready">ready</span>
		}
	</section>
}

// Inline JSX fallback — exercises the component-prop JSX lowering.
export function SuspenseHostJsx(props) @{
	<Suspense fallback={<span id="fb">spinner</span>}>
		<ErrorBoundary fallback="caught">
			<Suspender promise={props.promise} />
		</ErrorBoundary>
	</Suspense>
}

function Thrower(props) @{
	if (props.bang) {
		throw new Error('boom');
	}
	<span id="ok">ok</span>
}

export function ErrorHost(props) @{
	<ErrorBoundary fallback={(e) => 'caught:' + (e as Error).message}>
		<Thrower bang={props.bang} />
	</ErrorBoundary>
}

interface SuspendingErrorFallbackProps {
	promise: Promise<string>;
	read: () => string;
	usePromise: boolean;
	log: string[];
}

function SuspendingErrorFallback(props: SuspendingErrorFallbackProps) @{
	const value = props.usePromise ? use(props.promise) : props.read();
	useLayoutEffect(() => {
		props.log.push('mount');
		return () => {
			props.log.push('unmount');
		};
	}, []);
	<span id="suspended-error-fallback">{value as string}</span>
}

// Keep the imported literal ErrorBoundary: its compiler lowering uses errorBlock,
// unlike a dynamic boundary descriptor, which uses the general tryBlock path.
export function SuspendingErrorFallbackHost(props: SuspendingErrorFallbackProps) @{
	<Suspense fallback={<span id="outer-error-pending">{'outer loading'}</span>}>
		<ErrorBoundary
			fallback={
				<SuspendingErrorFallback
					promise={props.promise}
					read={props.read}
					usePromise={props.usePromise}
					log={props.log}
				/>
			}
		>
			<Thrower bang={true} />
		</ErrorBoundary>
	</Suspense>
}

function ResetThrower(props) @{
	if (props.state.failed) throw new Error('reset me');
	<span id="reset-ok">recovered</span>
}

export function ResetErrorHost(props) @{
	<ErrorBoundary
		fallback={(error, reset) => (
			<button
				id="reset-error"
				onClick={() => {
					props.state.failed = false;
					reset();
				}}
			>
				{'retry:' + (error as Error).message}
			</button>
		)}
	>
		<ResetThrower state={props.state} />
	</ErrorBoundary>
}

export function RetainedResetErrorHost(props) @{
	<ErrorBoundary
		resetRef={props.resetRef}
		fallback={(error) => <span id="retained-reset-error">{'caught:' + String(error)}</span>}
	>
		<ResetThrower state={props.state} />
	</ErrorBoundary>
}

export function RetainedResetSuspenseHost(props) @{
	<ErrorBoundary resetRef={props.resetRef} fallback="error">
		<Suspense fallback={<span id="retained-pending">pending</span>}>
			<Suspender promise={props.promise} />
		</Suspense>
	</ErrorBoundary>
}

interface EffectFailureProps {
	phase: 'layout' | 'passive';
}

function EffectFailure(props: EffectFailureProps) @{
	if (props.phase === 'layout') {
		useLayoutEffect(() => {
			throw new Error('layout failed');
		}, []);
	} else {
		useEffect(() => {
			throw new Error('passive failed');
		}, []);
	}
	<span id="effect-before-error">{'before effect'}</span>
}

export function EffectErrorHost(props: EffectFailureProps) @{
	<ErrorBoundary
		fallback={(error: unknown) => (
			<strong id="effect-error">{(error as Error).message as string}</strong>
		)}
	>
		<EffectFailure phase={props.phase} />
	</ErrorBoundary>
}

function EffectFallback(props: { log: string[] }) @{
	useLayoutEffect(() => {
		props.log.push('layout');
	}, []);
	useEffect(() => {
		props.log.push('passive');
	}, []);
	<strong
		ref={(node) => {
			props.log.push(node ? 'attach' : 'detach');
		}}
	>
		caught
	</strong>
}

export function LayoutErrorHost(props: { fail: boolean; log: string[] }) @{
	<ErrorBoundary fallback={<EffectFallback log={props.log} />}>
		<span
			ref={(node) => {
				props.log.push(node ? 'primary' : 'release');
			}}
		>
			ready
		</span>
		@if (props.fail) {
			<>
				<EffectFailure phase="layout" />
				<EffectFailure phase="layout" />
			</>
		}
	</ErrorBoundary>
}

export function ErrorDialog() @{
	<button autoFocus>close</button>
}

function VersionFallback(props: { version: number; log: string[] }) @{
	useLayoutEffect(() => {
		props.log.push('version ' + props.version);
	}, [props.version]);
	<strong>caught</strong>
}

export function QueuedUpdateLayoutErrorHost(props: { log: string[] }) @{
	const [version, setVersion] = useState(0);
	useLayoutEffect(() => setVersion(1), []);
	<ErrorBoundary fallback={<VersionFallback version={version} log={props.log} />}>
		<EffectFailure phase="layout" />
	</ErrorBoundary>
}

function LoggedPassiveFailure(props: { log: string[] }) @{
	useEffect(() => {
		props.log.push('passive throws');
		throw new Error('passive failed');
	}, []);
	<span>ready</span>
}

export function RootReplacedPassiveErrorHost(props: { log: string[]; replace: () => void }) @{
	useLayoutEffect(() => props.replace(), []);
	<ErrorBoundary fallback={<EffectFallback log={props.log} />}>
		<LoggedPassiveFailure log={props.log} />
	</ErrorBoundary>
}

export function RootReplacement(props: { log: string[]; container: Element }) @{
	useLayoutEffect(() => {
		props.log.push('layout with ' + props.container.textContent);
	}, []);
	<p>replaced</p>
}

function MeasurementFailure(props: { log: string[] }) @{
	useLayoutSnapshot(() => {
		throw new Error('measurement failed');
	});
	<span
		ref={(node) => {
			props.log.push(node ? 'primary' : 'release');
		}}
	/>
}

function MeasuredFallback() @{
	const text = useLayoutSnapshot(() => 'measured', { initial: 'initial' });
	<strong>{text as string}</strong>
}

export function MeasurementErrorHost(props: { log: string[] }) @{
	<ErrorBoundary fallback={<MeasuredFallback />}>
		<MeasurementFailure log={props.log} />
	</ErrorBoundary>
}

interface BoundaryLifecycleProps {
	fail: boolean;
	log: string[];
	hostRef?: (node: Element | null) => void;
	onCleanup?: () => void;
}

function BoundaryLifecycleChild(props: BoundaryLifecycleProps) @{
	useLayoutEffect(() => {
		props.log.push('setup');
		return () => {
			props.log.push('cleanup');
			props.onCleanup?.();
		};
	}, []);
	if (props.fail) throw new Error('lifecycle failed');
	<span id="boundary-primary" ref={props.hostRef}>
		{'primary'}
	</span>
}

export function LifecycleErrorHost(props: BoundaryLifecycleProps) @{
	<ErrorBoundary
		fallback={(error: unknown) => (
			<strong id="lifecycle-error">{(error as Error).message as string}</strong>
		)}
	>
		<BoundaryLifecycleChild
			fail={props.fail}
			log={props.log}
			hostRef={props.hostRef}
			onCleanup={props.onCleanup}
		/>
	</ErrorBoundary>
}

interface BoundaryRefProps {
	keep: boolean;
	hostRef: (node: Element | null) => void;
}

function RemovableRef(props: BoundaryRefProps) @{
	<section>
		@if (props.keep) {
			<span id="boundary-ref" ref={props.hostRef}>
				{'ref'}
			</span>
		}
		<span id="boundary-ref-sibling">{'sibling'}</span>
	</section>
}

export function RefDetachErrorHost(props: BoundaryRefProps) @{
	<ErrorBoundary
		fallback={(error: unknown) => (
			<strong id="ref-error">{(error as Error).message as string}</strong>
		)}
	>
		<RemovableRef keep={props.keep} hostRef={props.hostRef} />
	</ErrorBoundary>
}
