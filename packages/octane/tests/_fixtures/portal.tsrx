import {
	Fragment,
	useMemo,
	useState,
	createContext,
	use,
	createPortal,
	startTransition,
	useEffect,
	useLayoutEffect,
} from 'octane';

export const Theme = createContext('light');

export type PortalPlacementMode = 'portal' | 'null' | 'inline';

export interface PortalPlacementControls {
	setMode(mode: PortalPlacementMode): void;
	rerender(): void;
}

interface PortalTargetProps {
	target: Element;
}

interface PortalPlacementProps extends PortalTargetProps {
	initialMode: PortalPlacementMode;
	bind(controls: PortalPlacementControls): void;
}

const PlacementMode = createContext<PortalPlacementMode>('portal');

export function PortalledChild() @{
	const theme = use(Theme);
	<span class="child">{theme as string}</span>
}

// React-shape: createPortal(children, target) at JSX child position.
// The compiler recognises the literal call and lowers to a `portal()` runtime
// call with no descriptor allocation.
//
// The sub-template that used to be `<tsrx>…</tsrx>` is now an arrow whose
// body is a `@{}` block (an `ArrowFunctionExpression` with a `JSXCodeBlock`
// body). Same compile-time semantics: the body is rendered inside the portal
// target rather than at the call site.
export function Modal(props) @{
	<section class="modal-anchor">
		{createPortal(() => @{
			<div class="modal">
				<PortalledChild />
			</div>
		}, props.target)}
	</section>
}

export function App(props) @{
	const [open, setOpen] = useState(true);
	<div class="app-root">
		<button onClick={() => setOpen(!open)}>{'toggle'}</button>
		<Theme value="dark">
			@if (open) {
				<Modal target={props.target} />
			}
		</Theme>
	</div>
}

// React's most common authoring shape: an INLINE element (no arrow, no @{})
// as the portal body. The compiler hoists the element into a sub-template
// render fn (same lowering as an @if branch body) — previously this printed
// the raw JSX into the emitted portal() call, producing invalid output.
export function InlineModal(props) @{
	const [n, setN] = useState(0);
	<section class="inline-anchor">
		<button id="bump" onClick={() => setN(n + 1)}>
			{'bump'}
		</button>
		{createPortal(<div class="inline-modal">{'count:' + n}</div>, props.target)}
	</section>
}

function PortalOwnedStateChild() {
	const [updated, setUpdated] = useState(false);
	if (updated) {
		return <section data-slot="portal-owned-child">{'updated'}</section>;
	}
	return (
		<button data-slot="portal-owned-child" onClick={() => setUpdated(true)}>
			{'initial'}
		</button>
	);
}

export function PortalOwnedStateApp(props: PortalTargetProps) @{
	<div data-slot="portal-owner">{createPortal(<PortalOwnedStateChild />, props.target)}</div>
}

function PlacementFirstChild(props: PortalTargetProps) {
	const mode = use(PlacementMode);
	if (mode === 'portal') {
		return createPortal(<div data-slot="portalled">{'PORTALLED'}</div>, props.target);
	}
	if (mode === 'null') return null;
	return <div data-slot="first">{'FIRST'}</div>;
}

export function PortalPlacementApp(props: PortalPlacementProps) @{
	const [mode, setMode] = useState<PortalPlacementMode>(props.initialMode);
	const [tick, setTick] = useState(0);
	props.bind({
		setMode,
		rerender: () => setTick(tick + 1),
	});
	<PlacementMode value={mode}>
		<div data-slot="parent" data-tick={tick as string}>
			<PlacementFirstChild target={props.target} />
			<main data-slot="second">{'SECOND'}</main>
			<aside data-slot="third">{'THIRD'}</aside>
		</div>
	</PlacementMode>
}

export interface KeyedPortalControls {
	setId(id: number): void;
	transitionTo(id: number): void;
}

interface KeyedPortalProps extends PortalTargetProps {
	bind(controls: KeyedPortalControls): void;
	log(entry: string): void;
	load?: (id: number) => Promise<string>;
}

function KeyedDialog(props: { id: number; log(entry: string): void }) @{
	useLayoutEffect(() => {
		props.log('layout:' + props.id);
		return () => props.log('layout-cleanup:' + props.id);
	}, []);
	useEffect(() => {
		props.log('passive:' + props.id);
		return () => props.log('passive-cleanup:' + props.id);
	}, []);
	<button class="keyed-dialog" data-id={String(props.id)}>
		{'dialog ' + props.id}
	</button>
}

function KeyedStatus(props: { id: number; load(id: number): Promise<string> }) @{
	const status = use(props.load(props.id));
	<span class="keyed-status">{status as string}</span>
}

function KeyedPortalOwner(props: KeyedPortalProps) @{
	const [id, setId] = useState(0);
	props.bind({ setId, transitionTo: (next) => startTransition(() => setId(next)) });
	<div
		class="keyed-owner"
		onClick={(event: MouseEvent) => {
			props.log('click:' + (event.target as Element).getAttribute('data-id'));
		}}
	>
		{createPortal(<KeyedDialog id={id} log={props.log} />, props.target, id)}
		@if (props.load !== undefined) {
			<KeyedStatus id={id} load={props.load} />
		}
	</div>
}

// The portal's third argument is its key: every id change replaces the whole
// portal subtree while its owner stays mounted. With `load`, a sibling after
// the portal can suspend a transition that has already rebuilt it.
export function KeyedPortalApp(props: KeyedPortalProps) @{
	<div>
		@try {
			<KeyedPortalOwner {...props} />
		} @pending {
			<span class="keyed-fallback">{'loading'}</span>
		}
	</div>
}

interface SuspendingPortalProps extends PortalTargetProps {
	shape: 'none' | 'value' | 'element' | 'inline';
	promise: Promise<number>;
	log(entry: string): void;
}

function SuspendingPortalBody(props: Pick<SuspendingPortalProps, 'promise' | 'log'>) @{
	const memo = useMemo(() => {
		props.log('memo');
		return 7;
	}, []);
	const [state] = useState(() => {
		props.log('state');
		return 1;
	});
	const value = use(props.promise);
	<b class="after-suspend">{value + memo + state}</b>
}

export function SuspendingPortalApp(props: SuspendingPortalProps) @{
	<div class="host">
		@try {
			<>
				@if (props.shape === 'value') {
					<>
						{createPortal(
							<SuspendingPortalBody promise={props.promise} log={props.log} />,
							props.target,
						)}
					</>
				}
				@if (props.shape === 'element') {
					<i class="anchor">
						{createPortal(
							<SuspendingPortalBody promise={props.promise} log={props.log} />,
							props.target,
						)}
					</i>
				}
				@if (props.shape === 'inline') {
					<SuspendingPortalBody promise={props.promise} log={props.log} />
				}
			</>
		} @pending {
			<em class="fallback">{'loading'}</em>
		}
	</div>
}

interface LatePortalProps extends PortalTargetProps {
	open: boolean;
	promise: Promise<number>;
}

function LatePortalBody(props: { promise: Promise<number> }) @{
	const value = use(props.promise);
	<form class="late">
		<input name="nextSibling" />
		<portal-meter />
		{value as unknown as string}
	</form>
}

export function LatePortalOrderApp(props: LatePortalProps) @{
	<div class="host">
		{createPortal(<i class="first">{'first'}</i>, props.target)}
		@try {
			<span class="in">
				@if (props.open) {
					<>{createPortal(<LatePortalBody promise={props.promise} />, props.target)}</>
				}
			</span>
		} @pending {
			<em class="fallback">{'loading'}</em>
		}
		{createPortal(<i class="last">{'last'}</i>, props.target)}
	</div>
}

function SuspendingMarked(props: { cls: string; promise: Promise<number> }) @{
	const value = use(props.promise);
	<b class={props.cls}>{value as unknown as string}</b>
}

interface MountedPortalSuspendProps extends PortalTargetProps {
	promise: Promise<number>;
}

// Portals A then B share one target. A is mounted, then suspends in an update.
export function MountedPortalSuspendApp(props: MountedPortalSuspendProps) @{
	<div class="host">
		@try {
			<>{createPortal(<SuspendingMarked cls="a" promise={props.promise} />, props.target)}</>
		} @pending {
			<em class="fallback">{'loading'}</em>
		}
		{createPortal(<i class="b">{'b'}</i>, props.target)}
	</div>
}

interface DiscardedRetryProps extends PortalTargetProps {
	open: boolean;
	sibling: boolean;
	promise: Promise<number>;
	siblingPromise: Promise<number>;
}

function HeldSibling(props: { promise: Promise<number> }) @{
	const value = use(props.promise);
	<u class="sibling">{value as unknown as string}</u>
}

// B is committed; A opens later and suspends; an update then makes A's value
// ready and also renders a sibling outside A's boundary that suspends, so the
// root render, A's retry included, is discarded.
export function DiscardedRetryApp(props: DiscardedRetryProps) @{
	<div class="host">
		{createPortal(<i class="b">{'b'}</i>, props.target)}
		@try {
			<span class="in">
				@if (props.open) {
					<>{createPortal(<SuspendingMarked cls="a" promise={props.promise} />, props.target)}</>
				}
			</span>
		} @pending {
			<em class="fallback">{'loading'}</em>
		}
		@if (props.sibling) {
			<HeldSibling promise={props.siblingPromise} />
		}
	</div>
}

export function StaticPortalC(props: PortalTargetProps) @{
	<>{createPortal(<i class="c">{'c'}</i>, props.target)}</>
}

interface TwoStagePortalProps extends PortalTargetProps {
	first: Promise<number>;
	load(id: number): Promise<number>;
}

function TwoStageBody(props: { first: Promise<number>; load(id: number): Promise<number> }) @{
	const id = use(props.first);
	const value = use(props.load(id));
	<b class="a">{(id + value) as unknown as string}</b>
}

// A suspends twice in a row on its first mount; B is mounted after it.
export function TwoStagePortalApp(props: TwoStagePortalProps) @{
	<div class="host">
		@try {
			<>{createPortal(<TwoStageBody first={props.first} load={props.load} />, props.target)}</>
		} @pending {
			<em class="fallback">{'loading'}</em>
		}
		{createPortal(<i class="b">{'b'}</i>, props.target)}
	</div>
}

function FragmentRead(props: { promise: Promise<number> }) @{
	const value = use(props.promise);
	<b class="late">{value as unknown as string}</b>
}

interface FragmentPortalProps extends PortalTargetProps {
	promise: Promise<number>;
}

// A's body is a Fragment with a ref whose tail suspends; B is mounted after it.
export function FragmentPortalSuspendApp(props: FragmentPortalProps) @{
	<div class="host">
		@try {
			<>
				{createPortal(
					<Fragment ref={() => {}}>
						<i class="a">{'a'}</i>
						<FragmentRead promise={props.promise} />
					</Fragment>,
					props.target,
				)}
			</>
		} @pending {
			<em class="fallback">{'loading'}</em>
		}
		{createPortal(<i class="b">{'b'}</i>, props.target)}
	</div>
}
