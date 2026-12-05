import {
	Activity,
	startTransition,
	use,
	useEffect,
	useInsertionEffect,
	useLayoutEffect,
	useState,
	useTransition,
} from 'octane';

function burn(ms: number): void {
	if (ms <= 0) return;
	const end = performance.now() + ms;
	while (performance.now() < end) {
		// Deterministic CPU work to cross the 5 ms cooperative slice budget.
	}
}

interface SlowActivityRowProps {
	id: number;
	label: string;
	workMs: number;
	suspendAt?: number | undefined;
	promise?: Promise<string> | null | undefined;
	onRender?: ((id: number, label: string) => void) | undefined;
	onLayout?: ((id: number) => void) | undefined;
	onRef?: ((id: number, attached: boolean) => void) | undefined;
	onInsertion?: ((id: number, label: string) => void) | undefined;
}

function SlowActivityRow(props: SlowActivityRowProps) @{
	burn(props.workMs);
	let suffix = '';
	if (props.suspendAt !== undefined && props.id === props.suspendAt && props.promise) {
		suffix = `:${use(props.promise)}`;
	}
	if (props.onInsertion) {
		useInsertionEffect(() => {
			props.onInsertion!(props.id, props.label);
		}, [props.label]);
	}
	if (props.onLayout) {
		useLayoutEffect(() => {
			props.onLayout!(props.id);
		}, [props.label]);
	}
	const refFn = props.onRef
		? (el: HTMLLIElement | null) => props.onRef!(props.id, el !== null)
		: undefined;
	props.onRender?.(props.id, props.label);
	<li data-id={String(props.id)} ref={refFn}>{`${props.label}:${props.id}${suffix}`}</li>
}

function HiddenInsertionLead(props: { label: string; onInsertion: (label: string) => void }) @{
	useInsertionEffect(() => {
		props.onInsertion(props.label);
	}, [props.label]);
	<li id="hidden-lead">{`lead:${props.label}`}</li>
}

export interface HiddenActivityMountControls {
	setUrgent: (value: string) => void;
	startMountHidden: (label: string, promise?: Promise<string> | null) => void;
	setMode: (mode: 'visible' | 'hidden', transition?: boolean) => void;
}

/**
 * Mounts direct @for <li> children inside <Activity mode="hidden"> (no wrapper element)
 * so every row produced across Slice 1, Slice 2, ... must be individually hidden at commit.
 */
export function FreshHiddenActivityApp(props: {
	count: number;
	workMs: number;
	suspendAt?: number | undefined;
	expose: (controls: HiddenActivityMountControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	onRowInsertion?: ((id: number, label: string) => void) | undefined;
	onLeadInsertion?: ((label: string) => void) | undefined;
	onOuterInsertion?: ((label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [urgent, setUrgent] = useState('u0');
	const [mounted, setMounted] = useState(false);
	const [mode, setModeState] = useState<'visible' | 'hidden'>('hidden');
	const [label, setLabel] = useState('init');
	const [promise, setPromise] = useState<Promise<string> | null>(null);

	props.expose({
		setUrgent,
		startMountHidden: (nextLabel: string, nextPromise: Promise<string> | null = null) => {
			start(() => {
				setMounted(true);
				setModeState('hidden');
				setLabel(nextLabel);
				setPromise(nextPromise);
			});
		},
		setMode: (nextMode: 'visible' | 'hidden', transition = false) => {
			if (transition) start(() => setModeState(nextMode));
			else setModeState(nextMode);
		},
	});

	if (props.onOuterInsertion) {
		useInsertionEffect(() => {
			props.onOuterInsertion!(label);
		}, [label]);
	}

	const items = Array.from({ length: props.count }, (_, id) => ({ id, label }));

	<section>
		<span id="urgent">{urgent as string}</span>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="label">{label as string}</span>
		<ul id="direct-host">
			@if (mounted) {
				<Activity mode={mode}>
					@if (props.onLeadInsertion) {
						<HiddenInsertionLead label={label} onInsertion={props.onLeadInsertion} />
					}
					@for (const item of items; key item.id) {
						<SlowActivityRow
							id={item.id}
							label={item.label}
							workMs={props.workMs}
							suspendAt={props.suspendAt}
							promise={promise}
							onRender={props.onRowRender}
							onInsertion={props.onRowInsertion}
						/>
					}
				</Activity>
			}
		</ul>
		<span id="after">{`after:${label}`}</span>
	</section>
}

export interface InsideHiddenActivityControls {
	setUrgent: (value: string) => void;
	startHiddenUpdate: (label: string) => void;
	reveal: (transition?: boolean) => void;
}

function HiddenActivityPanel(props: {
	count: number;
	workMs: number;
	exposeInner: (fn: (label: string) => void) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	onRowLayout?: ((id: number) => void) | undefined;
	onRowRef?: ((id: number, attached: boolean) => void) | undefined;
}) @{
	const [label, setLabel] = useState('init');
	props.exposeInner((next: string) => startTransition(() => setLabel(next)));
	const items =
		label === 'init'
			? [{ id: 0, label: 'init' }]
			: Array.from({ length: props.count }, (_, id) => ({ id, label }));

	@for (const item of items; key item.id) {
		<SlowActivityRow
			id={item.id}
			label={item.label}
			workMs={props.workMs}
			onRender={props.onRowRender}
			onLayout={props.onRowLayout}
			onRef={props.onRowRef}
		/>
	}
}

export function InsideHiddenActivityApp(props: {
	count: number;
	workMs: number;
	expose: (controls: InsideHiddenActivityControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	onRowLayout?: ((id: number) => void) | undefined;
	onRowRef?: ((id: number, attached: boolean) => void) | undefined;
}) @{
	const [urgent, setUrgent] = useState('u0');
	const [mode, setMode] = useState<'visible' | 'hidden'>('hidden');
	let triggerInner: ((label: string) => void) | null = null;

	props.expose({
		setUrgent,
		startHiddenUpdate: (next: string) => triggerInner?.(next),
		reveal: (transition = false) => {
			if (transition) startTransition(() => setMode('visible'));
			else setMode('visible');
		},
	});

	<section>
		<span id="urgent">{urgent as string}</span>
		<span id="mode">{mode as string}</span>
		<ul id="panel-host">
			<Activity mode={mode}>
				<HiddenActivityPanel
					count={props.count}
					workMs={props.workMs}
					exposeInner={(fn) => (triggerInner = fn)}
					onRowRender={props.onRowRender}
					onRowLayout={props.onRowLayout}
					onRowRef={props.onRowRef}
				/>
			</Activity>
		</ul>
	</section>
}

export interface RevealActivityControls {
	setUrgent: (value: string) => void;
	startReveal: () => void;
	startHide: () => void;
}

export function RevealActivityApp(props: {
	count: number;
	workMs: number;
	expose: (controls: RevealActivityControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	onRowLayout?: ((id: number) => void) | undefined;
	onRowRef?: ((id: number, attached: boolean) => void) | undefined;
	onPassive?: ((mode: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [urgent, setUrgent] = useState('u0');
	const [mode, setMode] = useState<'visible' | 'hidden'>('hidden');

	props.expose({
		setUrgent,
		startReveal: () => start(() => setMode('visible')),
		startHide: () => start(() => setMode('hidden')),
	});

	const items = Array.from({ length: props.count }, (_, id) => ({ id, label: 'tab' }));

	<section>
		<span id="urgent">{urgent as string}</span>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="mode">{mode as string}</span>
		<ul id="reveal-host">
			<Activity mode={mode}>
				<RevealPassiveProbe mode={mode} onPassive={props.onPassive} />
				@for (const item of items; key item.id) {
					<SlowActivityRow
						id={item.id}
						label={item.label}
						workMs={props.workMs}
						onRender={props.onRowRender}
						onLayout={props.onRowLayout}
						onRef={props.onRowRef}
					/>
				}
			</Activity>
		</ul>
	</section>
}

function RevealPassiveProbe(props: {
	mode: string;
	onPassive?: ((mode: string) => void) | undefined;
}) @{
	useEffect(() => {
		props.onPassive?.(`mount:${props.mode}`);
		return () => props.onPassive?.(`cleanup:${props.mode}`);
	}, []);
	<span id="probe">{props.mode as string}</span>
}

export interface SiblingHiddenActivitiesControls {
	startMountBoth: (label: string, promiseB: Promise<string>) => void;
}

export function SiblingHiddenActivitiesApp(props: {
	count: number;
	workMs: number;
	suspendAtB: number;
	expose: (controls: SiblingHiddenActivitiesControls) => void;
	onRowRender?: ((branch: 'A' | 'B', id: number) => void) | undefined;
	onInsertion?: ((entry: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [mounted, setMounted] = useState(false);
	const [label, setLabel] = useState('init');
	const [promiseB, setPromiseB] = useState<Promise<string> | null>(null);

	props.expose({
		startMountBoth: (nextLabel: string, nextPromise: Promise<string>) => {
			start(() => {
				setMounted(true);
				setLabel(nextLabel);
				setPromiseB(nextPromise);
			});
		},
	});

	const items = Array.from({ length: props.count }, (_, id) => ({ id, label }));

	<section>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="label">{label as string}</span>
		<ul id="host-a">
			@if (mounted) {
				<Activity mode="hidden">
					@for (const item of items; key item.id) {
						<SlowActivityRow
							id={item.id}
							label={`A:${item.label}`}
							workMs={props.workMs}
							onRender={(id) => props.onRowRender?.('A', id)}
							onInsertion={(id, l) => props.onInsertion?.(`${l}:${id}`)}
						/>
					}
				</Activity>
			}
		</ul>
		<ul id="host-b">
			@if (mounted) {
				<Activity mode="hidden">
					<HiddenInsertionLead
						label={`B-lead:${label}`}
						onInsertion={(l) => props.onInsertion?.(l)}
					/>
					@for (const item of items; key item.id) {
						<SlowActivityRow
							id={item.id}
							label={`B:${item.label}`}
							workMs={props.workMs}
							suspendAt={props.suspendAtB}
							promise={promiseB}
							onRender={(id) => props.onRowRender?.('B', id)}
							onInsertion={(id, l) => props.onInsertion?.(`${l}:${id}`)}
						/>
					}
				</Activity>
			}
		</ul>
	</section>
}

export interface YieldThenSuspendControls {
	startMount: (label: string, promise: Promise<string>) => void;
}

/**
 * Inside one hidden <Activity>, @for yields in Slice 1 and a direct later sibling
 * suspends synchronously in that same slice via use(promise).
 */
export function YieldThenSuspendHiddenActivityApp(props: {
	count: number;
	workMs: number;
	expose: (controls: YieldThenSuspendControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	onRowInsertion?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [mounted, setMounted] = useState(false);
	const [label, setLabel] = useState('init');
	const [promise, setPromise] = useState<Promise<string> | null>(null);

	props.expose({
		startMount: (nextLabel: string, nextPromise: Promise<string>) => {
			start(() => {
				setMounted(true);
				setLabel(nextLabel);
				setPromise(nextPromise);
			});
		},
	});

	const items = Array.from({ length: props.count }, (_, id) => ({ id, label }));

	<section>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="label">{label as string}</span>
		<ul id="yield-suspend-host">
			@if (mounted) {
				<Activity mode="hidden">
					@for (const item of items; key item.id) {
						<SlowActivityRow
							id={item.id}
							label={item.label}
							workMs={props.workMs}
							onRender={props.onRowRender}
							onInsertion={props.onRowInsertion}
						/>
					}
					@if (promise) {
						<li id="tail">{use(promise) as string}</li>
					}
				</Activity>
			}
		</ul>
		<span id="after">{`after:${label}`}</span>
	</section>
}

export interface SameRootHiddenAndYieldControls {
	startBoth: (nextLabel: string) => void;
}

function FastHiddenChild(props: { exposeSet: (fn: (label: string) => void) => void }) @{
	const [label, setLabel] = useState('h0');
	props.exposeSet(setLabel);
	<>
		@if (label !== 'h0') {
			<li id="fast-hidden-added">{label as string}</li>
		}
		<li id="fast-hidden-base">{label as string}</li>
	</>
}

function SlowVisibleSibling(props: {
	count: number;
	workMs: number;
	exposeSet: (fn: (label: string) => void) => void;
}) @{
	const [label, setLabel] = useState('v0');
	props.exposeSet(setLabel);
	const items =
		label === 'v0'
			? [{ id: 0, label: 'v0' }]
			: Array.from({ length: props.count }, (_, id) => ({ id, label }));
	<ul id="visible-slow-list">
		@for (const item of items; key item.id) {
			<SlowActivityRow id={item.id} label={item.label} workMs={props.workMs} />
		}
	</ul>
}

/**
 * Queues a synchronous hidden-<Activity> child update BEFORE a slow visible sibling
 * on the same root in one transition, so the hidden update completes in Slice 1 and
 * the later visible sibling yields.
 */
export function SameRootHiddenThenYieldApp(props: {
	count: number;
	workMs: number;
	expose: (controls: SameRootHiddenAndYieldControls) => void;
}) @{
	let setHidden: ((label: string) => void) | null = null;
	let setVisible: ((label: string) => void) | null = null;

	props.expose({
		startBoth: (nextLabel: string) => {
			startTransition(() => {
				setHidden?.(nextLabel);
				setVisible?.(nextLabel);
			});
		},
	});

	<section>
		<ul id="hidden-fast-host">
			<Activity mode="hidden">
				<FastHiddenChild exposeSet={(fn) => (setHidden = fn)} />
			</Activity>
		</ul>
		<SlowVisibleSibling
			count={props.count}
			workMs={props.workMs}
			exposeSet={(fn) => (setVisible = fn)}
		/>
	</section>
}

export function SimpleVisibleRootApp(props: {
	expose: (setLabel: (label: string) => void) => void;
}) @{
	const [label, setLabel] = useState('r0');
	props.expose(setLabel);
	<div id="other-root">{label as string}</div>
}

export interface NestedYieldOuterSuspendControls {
	startMount: (label: string, promise: Promise<string>) => void;
}

/**
 * Outer hidden <Activity> contains a nested hidden <Activity> whose lead insertion
 * effect runs and whose @for yields in Slice 1, followed by a sibling that suspends
 * synchronously in Slice 1 (triggering truncateSliceUnwind on the outer Activity).
 */
export function NestedYieldThenOuterSuspendApp(props: {
	count: number;
	workMs: number;
	expose: (controls: NestedYieldOuterSuspendControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	onLeadInsertion?: ((label: string) => void) | undefined;
	onRowInsertion?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [mounted, setMounted] = useState(false);
	const [label, setLabel] = useState('init');
	const [promise, setPromise] = useState<Promise<string> | null>(null);

	props.expose({
		startMount: (nextLabel: string, nextPromise: Promise<string>) => {
			start(() => {
				setMounted(true);
				setLabel(nextLabel);
				setPromise(nextPromise);
			});
		},
	});

	const items = Array.from({ length: props.count }, (_, id) => ({ id, label }));

	<section>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="label">{label as string}</span>
		<ul id="outer-nested-host">
			@if (mounted) {
				<Activity mode="hidden">
					<Activity mode="hidden">
						<HiddenInsertionLead label={label} onInsertion={(l) => props.onLeadInsertion?.(l)} />
						@for (const item of items; key item.id) {
							<SlowActivityRow
								id={item.id}
								label={item.label}
								workMs={props.workMs}
								onRender={props.onRowRender}
								onInsertion={props.onRowInsertion}
							/>
						}
					</Activity>
					@if (promise) {
						<li id="outer-tail">{use(promise) as string}</li>
					}
				</Activity>
			}
		</ul>
		<span id="after">{`after:${label}`}</span>
	</section>
}

export interface HiddenYieldThenErrorControls {
	startCrash: () => void;
}

function AlwaysThrow() @{
	throw new Error('sibling-boom');
	<span />
}

/**
 * Inside a @try/@catch boundary, a hidden <Activity> runs a lead insertion effect and
 * yields in Slice 1, then a later sibling throws a JS error caught by @catch.
 */
export function HiddenYieldThenErrorBoundaryApp(props: {
	count: number;
	workMs: number;
	expose: (controls: HiddenYieldThenErrorControls) => void;
	onLeadInsertion: (label: string) => void;
	onRowInsertion: (id: number, label: string) => void;
}) @{
	const [isPending, start] = useTransition();
	const [armed, setArmed] = useState(false);

	props.expose({
		startCrash: () => start(() => setArmed(true)),
	});

	const items = Array.from({ length: props.count }, (_, id) => ({ id, label: 'boom' }));

	<section>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		@try {
			@if (armed) {
				<ul id="crash-host">
					<Activity mode="hidden">
						<HiddenInsertionLead label="boom" onInsertion={props.onLeadInsertion} />
						@for (const item of items; key item.id) {
							<SlowActivityRow
								id={item.id}
								label={item.label}
								workMs={props.workMs}
								onInsertion={props.onRowInsertion}
							/>
						}
					</Activity>
					<AlwaysThrow />
				</ul>
			} @else {
				<span id="ok">ok</span>
			}
		} @catch (err) {
			<span id="caught">{(err as Error).message}</span>
		}
	</section>
}
