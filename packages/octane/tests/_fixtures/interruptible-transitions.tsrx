import {
	createContext,
	memo,
	startTransition,
	use,
	useContext,
	useDeferredValue,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	useTransition,
	type OctaneNode,
} from 'octane';

function burn(ms: number): void {
	if (ms <= 0) return;
	const end = performance.now() + ms;
	while (performance.now() < end) {
		// Deterministic CPU work to cross the 5 ms cooperative slice budget.
	}
}

export interface SlicedListControls {
	setUrgent: (value: string) => void;
	startQuery: (query: string) => void;
	setItems: (items: Array<{ id: number; label: string }>, transition?: boolean) => void;
}

interface SlowRowProps {
	id: number;
	label: string;
	workMs: number;
	failAt?: number | undefined;
	onRender?: ((id: number, label: string) => void) | undefined;
}

function SlowRow(props: SlowRowProps) @{
	if (props.failAt !== undefined && props.id === props.failAt) {
		throw new Error(`row ${props.id} boom`);
	}
	burn(props.workMs);
	props.onRender?.(props.id, props.label);
	<li data-id={String(props.id)}>{`${props.label}:${props.id}`}</li>
}

const MemoSlowRow = memo(SlowRow);
const baseStyle = { color: 'blue' };

function StyledRow(props: SlowRowProps) @{
	// An overlapping declaration in the spread requires a whole-style write.
	const style =
		props.id === 8 && props.label === 'new'
			? { ...baseStyle, marginTop: 1, paddingTop: 7 }
			: baseStyle;
	burn(props.workMs);
	props.onRender?.(props.id, props.label);
	<li
		style={{ ...style, marginTop: props.label === 'new' ? 8 : 2 }}
	>{`${props.label}:${props.id}`}</li>
}
const MemoStyledRow = memo(StyledRow);

// Even rows stage only styles. Odd rows queue a binding between the two styles.
function NestedStyledRow(props: SlowRowProps) @{
	burn(props.workMs);
	props.onRender?.(props.id, props.label);
	const margin = props.label === 'new' ? 8 : 2;
	<li style={{ ...baseStyle, marginTop: margin }} title={props.id % 2 ? props.label : ''}>
		<div style={{ ...baseStyle, marginTop: margin }}>fixed</div>
	</li>
}
const MemoNestedStyledRow = memo(NestedStyledRow);

function StatefulRow(props: SlowRowProps) @{
	const [suffix, setSuffix] = useState('');
	burn(props.workMs);
	props.onRender?.(props.id, props.label);
	<li onClick={() => setSuffix('x')}>{`${props.label}${suffix}:${props.id}`}</li>
}
const MemoStatefulRow = memo(StatefulRow);

export function SharedOwnerApp(props: {
	start: (setPage: (page: string) => void) => void;
	onRender: SlowRowProps['onRender'];
	changesFirst?: boolean;
	mode?: string;
}) @{
	const DefaultRow =
		props.mode === 'nested styles'
			? MemoNestedStyledRow
			: props.mode === 'style'
				? MemoStyledRow
				: props.mode === 'state'
					? MemoStatefulRow
					: MemoSlowRow;
	const [draft, setDraft] = useState('');
	const [page, setPage] = useState('old');
	const [pending, start] = useTransition();
	props.start((value) => start(() => setPage(value)));

	<section>
		<input
			value={draft}
			onInput={(event: Event) => setDraft((event.currentTarget as HTMLInputElement).value)}
		/>
		<span>{draft as string}</span>
		<b>{pending ? 'pending' : page}</b>
		<ul>
			@for (const id of Array.from({ length: 18 }, (_, i) => i); key id) {
				const Row =
					props.mode === 'mixed styles' && (id === 1 || id === 8) ? MemoStyledRow : DefaultRow;
				<Row
					id={id}
					label={props.changesFirst && id === 0 ? page + draft : page}
					workMs={2}
					onRender={props.onRender}
				/>
			}
		</ul>
	</section>
}

interface SlowForListProps {
	items: Array<{ id: number; label: string }>;
	workMs: number;
	failAt?: number | undefined;
	onRender?: ((id: number, label: string) => void) | undefined;
}

const SlowForList = memo(function SlowForList(props: SlowForListProps) @{
	<ul data-list="rows">
		@for (const item of props.items; key item.id) {
			<SlowRow
				id={item.id}
				label={item.label}
				workMs={props.workMs}
				failAt={props.failAt}
				onRender={props.onRender}
			/>
		}
	</ul>
});

interface SlicedTransitionAppProps {
	count: number;
	workMs: number;
	initialItems?: Array<{ id: number; label: string }>;
	expose?: (controls: SlicedListControls) => void;
	onRowRender?: (id: number, label: string) => void;
	onCommit?: (snapshot: { input: string; query: string; pending: boolean; rows: number }) => void;
	onEffect?: (query: string) => void;
}

export function SlicedTransitionApp(props: SlicedTransitionAppProps) @{
	const [isPending, start] = useTransition();
	const [input, setInput] = useState('');
	const [query, setQuery] = useState('');
	const [items, setItems] = useState<Array<{ id: number; label: string }>>(
		() => props.initialItems ?? [],
	);

	props.expose?.({
		setUrgent: (value: string) => setInput(value),
		startQuery: (next: string) => {
			start(() => {
				setQuery(next);
				setItems(
					Array.from({ length: props.count }, (_, id) => ({
						id,
						label: next,
					})),
				);
			});
		},
		setItems: (nextItems, transition = true) => {
			if (transition) {
				start(() => {
					setQuery(nextItems[0]?.label ?? '');
					setItems(nextItems);
				});
			} else {
				setQuery(nextItems[0]?.label ?? '');
				setItems(nextItems);
			}
		},
	});

	useLayoutEffect(() => {
		props.onCommit?.({ input, query, pending: isPending, rows: items.length });
	}, null);

	useEffect(() => {
		props.onEffect?.(query);
	}, [query]);

	<section>
		<input
			id="search"
			value={input}
			onInput={(event: Event) => {
				const next = (event.currentTarget as HTMLInputElement).value;
				setInput(next);
				start(() => {
					setQuery(next);
					setItems(
						Array.from({ length: props.count }, (_, id) => ({
							id,
							label: next,
						})),
					);
				});
			}}
		/>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="query">{query as string}</span>
		<SlowForList items={items} workMs={props.workMs} onRender={props.onRowRender} />
	</section>
}

interface DeferredListAppProps {
	count: number;
	workMs: number;
	expose?: (controls: { setUrgent: (v: string) => void }) => void;
	onRowRender?: (id: number, label: string) => void;
	onCommit?: (snapshot: { input: string; deferred: number }) => void;
}

export function DeferredListApp(props: DeferredListAppProps) @{
	const [input, setInput] = useState('');
	const deferredCount = useDeferredValue(props.count, 0);
	const items = Array.from({ length: deferredCount }, (_, id) => ({ id, label: 'def' }));

	props.expose?.({ setUrgent: setInput });

	useLayoutEffect(() => {
		props.onCommit?.({ input, deferred: deferredCount });
	}, null);

	<section>
		<input
			id="deferred-input"
			value={input}
			onInput={(event: Event) => setInput((event.currentTarget as HTMLInputElement).value)}
		/>
		<span id="deferred-count">{String(deferredCount)}</span>
		<SlowForList items={items} workMs={props.workMs} onRender={props.onRowRender} />
	</section>
}

interface SlowCardProps {
	id: number;
	label: string;
	workMs: number;
	onRender?: ((id: number) => void) | undefined;
}

function SlowCard(props: SlowCardProps) @{
	burn(props.workMs);
	props.onRender?.(props.id);
	<div data-card={String(props.id)}>{`${props.label}#${props.id}`}</div>
}

interface ComponentTreeAppProps {
	workMs: number;
	expose?: (setLabel: (next: string) => void) => void;
	onCardRender?: (id: number) => void;
	onCommit?: (label: string) => void;
}

export function ComponentTreeApp(props: ComponentTreeAppProps) @{
	const [label, setLabel] = useState('init');
	props.expose?.((next: string) => startTransition(() => setLabel(next)));

	useLayoutEffect(() => {
		props.onCommit?.(label);
	}, null);

	<section>
		<span id="tree-label">{label as string}</span>
		@if (label !== 'init') {
			<div id="cards">
				<SlowCard id={0} label={label} workMs={props.workMs} onRender={props.onCardRender} />
				<SlowCard id={1} label={label} workMs={props.workMs} onRender={props.onCardRender} />
				<SlowCard id={2} label={label} workMs={props.workMs} onRender={props.onCardRender} />
				<SlowCard id={3} label={label} workMs={props.workMs} onRender={props.onCardRender} />
				<SlowCard id={4} label={label} workMs={props.workMs} onRender={props.onCardRender} />
				<SlowCard id={5} label={label} workMs={props.workMs} onRender={props.onCardRender} />
				<SlowCard id={6} label={label} workMs={props.workMs} onRender={props.onCardRender} />
				<SlowCard id={7} label={label} workMs={props.workMs} onRender={props.onCardRender} />
			</div>
		}
	</section>
}

interface GuardedSlicedListProps {
	count: number;
	workMs: number;
	failAt: number;
	expose?: ((trigger: (label: string) => void) => void) | undefined;
	onRowRender?: ((id: number) => void) | undefined;
}

function GuardedListInner(props: GuardedSlicedListProps) @{
	const [label, setLabel] = useState('');
	props.expose?.((next: string) => startTransition(() => setLabel(next)));
	const items = label === '' ? [] : Array.from({ length: props.count }, (_, id) => ({ id, label }));
	<SlowForList
		items={items}
		workMs={props.workMs}
		failAt={props.failAt}
		onRender={(id) => props.onRowRender?.(id)}
	/>
}

export function GuardedSlicedListApp(props: GuardedSlicedListProps) @{
	@try {
		<GuardedListInner
			count={props.count}
			workMs={props.workMs}
			failAt={props.failAt}
			expose={props.expose}
			onRowRender={props.onRowRender}
		/>
	} @catch (error) {
		<p id="caught">{(error as Error).message}</p>
	}
}

export interface CatchDeferredSiblingControls {
	fail: () => void;
}

function SlowLead(props: { failing: boolean; workMs: number }) @{
	if (props.failing) burn(props.workMs);
	<span id="lead">{props.failing ? 'failing' : 'ready'}</span>
}

// A Block of its own, so once the lead spends the budget the slice defers it.
function DeferredSibling(props: {
	failing: boolean;
	onRender?: ((failing: boolean) => void) | undefined;
}) @{
	const [label] = useState('later');
	props.onRender?.(props.failing);
	if (props.failing) throw new Error('deferred sibling failed');
	<span id="later">{label}</span>
}

// Hookless, so it renders in its parent's Block in the same pass.
function SyncThrower(props: { failing: boolean }) @{
	if (props.failing) throw new Error('sync sibling failed');
	<span id="sync">{'ready'}</span>
}

export function CatchDeferredSiblingApp(props: {
	workMs: number;
	expose: (controls: CatchDeferredSiblingControls) => void;
	onDeferredRender?: ((failing: boolean) => void) | undefined;
}) @{
	const [failing, setFailing] = useState(false);
	props.expose({ fail: () => startTransition(() => setFailing(true)) });
	@try {
		<>
			<SlowLead failing={failing} workMs={props.workMs} />
			<DeferredSibling failing={failing} onRender={props.onDeferredRender} />
			<SyncThrower failing={failing} />
		</>
	} @catch (error) {
		<p id="caught">{(error as Error).message}</p>
	}
}

export function UrgentPeerApp(props: {
	expose: (setCount: (n: number) => void) => void;
	onCommit: (n: number) => void;
}) @{
	const [count, setCount] = useState(0);
	props.expose(setCount);
	useLayoutEffect(() => {
		props.onCommit(count);
	}, null);
	<output id="peer">{String(count)}</output>
}

interface SuspendableRowProps {
	id: number;
	label: string;
	workMs: number;
	suspendAt?: number | undefined;
	promise?: Promise<string> | null | undefined;
	onRender?: ((id: number, label: string) => void) | undefined;
}

function SuspendableRow(props: SuspendableRowProps) @{
	burn(props.workMs);
	let suffix = '';
	if (props.suspendAt !== undefined && props.id === props.suspendAt && props.promise) {
		suffix = `:${use(props.promise)}`;
	}
	props.onRender?.(props.id, props.label);
	<li data-id={String(props.id)}>{`${props.label}:${props.id}${suffix}`}</li>
}

export interface SuspenseSliceControls {
	setUrgent: (value: string) => void;
	startQuery: (query: string, promise?: Promise<string> | null) => void;
}

export function SuspenseSlicedUpdateApp(props: {
	count: number;
	workMs: number;
	suspendAt?: number | undefined;
	expose: (controls: SuspenseSliceControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [urgent, setUrgent] = useState('u0');
	const [query, setQuery] = useState('init');
	const [promise, setPromise] = useState<Promise<string> | null>(null);

	props.expose({
		setUrgent,
		startQuery: (next: string, nextPromise: Promise<string> | null = null) => {
			start(() => {
				setQuery(next);
				setPromise(nextPromise);
			});
		},
	});

	const items =
		query === 'init'
			? [{ id: 0, label: 'init' }]
			: Array.from({ length: props.count }, (_, id) => ({ id, label: query }));

	<section>
		<span id="urgent">{urgent as string}</span>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="query">{query as string}</span>
		@try {
			<ul data-list="suspense-rows">
				@for (const item of items; key item.id) {
					<SuspendableRow
						id={item.id}
						label={item.label}
						workMs={props.workMs}
						suspendAt={props.suspendAt}
						promise={promise}
						onRender={props.onRowRender}
					/>
				}
			</ul>
		} @pending {
			<p id="pending">loading</p>
		}
	</section>
}

function InsideSuspensePanel(props: {
	count: number;
	workMs: number;
	expose: (controls: SuspenseSliceControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [urgent, setUrgent] = useState('u0');
	const [query, setQuery] = useState('init');

	props.expose({
		setUrgent,
		startQuery: (next: string) => {
			start(() => setQuery(next));
		},
	});

	const items =
		query === 'init'
			? [{ id: 0, label: 'init' }]
			: Array.from({ length: props.count }, (_, id) => ({ id, label: query }));

	<div>
		<span id="urgent">{urgent as string}</span>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<ul data-list="inside-suspense">
			@for (const item of items; key item.id) {
				<SlowRow
					id={item.id}
					label={item.label}
					workMs={props.workMs}
					onRender={props.onRowRender}
				/>
			}
		</ul>
	</div>
}

export function InsideSuspenseTransitionApp(props: {
	count: number;
	workMs: number;
	expose: (controls: SuspenseSliceControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	@try {
		<InsideSuspensePanel
			count={props.count}
			workMs={props.workMs}
			expose={props.expose}
			onRowRender={props.onRowRender}
		/>
	} @pending {
		<p id="pending">loading</p>
	}
}

export function FreshSuspenseRouteApp(props: {
	count: number;
	workMs: number;
	suspendAt?: number | undefined;
	expose: (controls: SuspenseSliceControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [urgent, setUrgent] = useState('u0');
	const [tab, setTab] = useState('home');
	const [promise, setPromise] = useState<Promise<string> | null>(null);

	props.expose({
		setUrgent,
		startQuery: (next: string, nextPromise: Promise<string> | null = null) => {
			start(() => {
				setTab(next);
				setPromise(nextPromise);
			});
		},
	});

	const items = Array.from({ length: props.count }, (_, id) => ({ id, label: tab }));

	<section>
		<span id="urgent">{urgent as string}</span>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="tab">{tab as string}</span>
		@if (tab === 'home') {
			<p id="home">home</p>
		} @else {
			@try {
				<ul data-list="route-rows">
					@for (const item of items; key item.id) {
						<SuspendableRow
							id={item.id}
							label={item.label}
							workMs={props.workMs}
							suspendAt={props.suspendAt}
							promise={promise}
							onRender={props.onRowRender}
						/>
					}
				</ul>
			} @pending {
				<p id="pending">loading-route</p>
			}
		}
	</section>
}

export function OuterOriginErrorBoundaryApp(props: {
	count: number;
	workMs: number;
	failAt: number;
	expose: (trigger: (label: string) => void) => void;
	onRowRender?: ((id: number) => void) | undefined;
}) @{
	const [label, setLabel] = useState('');
	props.expose((next: string) => startTransition(() => setLabel(next)));
	const items = label === '' ? [] : Array.from({ length: props.count }, (_, id) => ({ id, label }));

	<section>
		<span id="outer-label">{label as string}</span>
		@try {
			<SlowForList
				items={items}
				workMs={props.workMs}
				failAt={props.failAt}
				onRender={(id) => props.onRowRender?.(id)}
			/>
		} @catch (error) {
			<p id="caught">{(error as Error).message}</p>
		}
		<span id="outer-sibling">{`after:${label}`}</span>
	</section>
}

export function NestedSuspenseSliceApp(props: {
	count: number;
	workMs: number;
	suspendAt?: number | undefined;
	expose: (controls: SuspenseSliceControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [urgent, setUrgent] = useState('u0');
	const [query, setQuery] = useState('init');
	const [promise, setPromise] = useState<Promise<string> | null>(null);

	props.expose({
		setUrgent,
		startQuery: (next: string, nextPromise: Promise<string> | null = null) => {
			start(() => {
				setQuery(next);
				setPromise(nextPromise);
			});
		},
	});

	const items =
		query === 'init'
			? [{ id: 0, label: 'init' }]
			: Array.from({ length: props.count }, (_, id) => ({ id, label: query }));

	<section>
		<span id="urgent">{urgent as string}</span>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="query">{query as string}</span>
		@try {
			<div data-outer="true">
				<span id="outer-copy">{query as string}</span>
				@try {
					<ul data-list="nested-rows">
						@for (const item of items; key item.id) {
							<SuspendableRow
								id={item.id}
								label={item.label}
								workMs={props.workMs}
								suspendAt={props.suspendAt}
								promise={promise}
								onRender={props.onRowRender}
							/>
						}
					</ul>
				} @pending {
					<p id="inner-pending">inner-loading</p>
				}
			</div>
		} @pending {
			<p id="outer-pending">outer-loading</p>
		}
	</section>
}

export function SuspenseWithCatchSiblingApp(props: {
	count: number;
	workMs: number;
	failAt: number;
	expose: (trigger: (label: string) => void) => void;
}) @{
	const [label, setLabel] = useState('init');
	props.expose((next: string) => startTransition(() => setLabel(next)));
	const items =
		label === 'init'
			? [{ id: 0, label: 'init' }]
			: Array.from({ length: props.count }, (_, id) => ({ id, label }));

	<section>
		<span id="before">{`before:${label}`}</span>
		@try {
			<SlowForList items={items} workMs={props.workMs} failAt={props.failAt} />
		} @pending {
			<p id="pending">loading</p>
		} @catch (error) {
			<p id="caught">{(error as Error).message}</p>
		}
		<span id="after">{`after:${label}`}</span>
	</section>
}

function EffectfulLead(props: {
	label: string;
	onEffect: (label: string) => void;
	onRefEvent: (event: string) => void;
}) @{
	useLayoutEffect(() => {
		props.onEffect(props.label);
	}, [props.label]);

	const refFn = (el: HTMLDivElement | null) => {
		props.onRefEvent(`${props.label}:${el ? 'attach' : 'detach'}`);
	};

	<div id="lead" ref={refFn}>
		{props.label as string}
	</div>
}

export function SlicedCatchCapturedWorkApp(props: {
	count: number;
	workMs: number;
	failAt: number;
	expose: (trigger: (label: string) => void) => void;
	onLeadEffect: (label: string) => void;
	onLeadRef: (event: string) => void;
}) @{
	const [label, setLabel] = useState('init');
	props.expose((next: string) => startTransition(() => setLabel(next)));
	const items =
		label === 'init'
			? [{ id: 0, label: 'init' }]
			: Array.from({ length: props.count }, (_, id) => ({ id, label }));
	const catchItems = Array.from({ length: 12 }, (_, id) => ({ id, label: 'fallback' }));

	<section>
		<span id="before">{`before:${label}`}</span>
		@try {
			<div>
				<EffectfulLead label={label} onEffect={props.onLeadEffect} onRefEvent={props.onLeadRef} />
				<SlowForList items={items} workMs={props.workMs} failAt={props.failAt} />
			</div>
		} @pending {
			<p id="pending">loading</p>
		} @catch (error) {
			<div id="caught-box">
				<p id="caught">{(error as Error).message}</p>
				<SlowForList items={catchItems} workMs={2} />
			</div>
		}
		<span id="after">{`after:${label}`}</span>
	</section>
}

export function TwoSiblingSuspenseApp(props: {
	count: number;
	workMs: number;
	suspendSecondAt?: number | undefined;
	expose: (controls: SuspenseSliceControls) => void;
}) @{
	const [isPending, start] = useTransition();
	const [urgent, setUrgent] = useState('u0');
	const [query, setQuery] = useState('init');
	const [promise, setPromise] = useState<Promise<string> | null>(null);

	props.expose({
		setUrgent,
		startQuery: (next: string, nextPromise: Promise<string> | null = null) => {
			start(() => {
				setQuery(next);
				setPromise(nextPromise);
			});
		},
	});

	const items =
		query === 'init'
			? [{ id: 0, label: 'init' }]
			: Array.from({ length: props.count }, (_, id) => ({ id, label: query }));

	<section>
		<span id="urgent">{urgent as string}</span>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		@try {
			<ul id="first-list">
				@for (const item of items; key item.id) {
					<SuspendableRow id={item.id} label={`first:${item.label}`} workMs={props.workMs} />
				}
			</ul>
		} @pending {
			<p id="pending-1">loading-1</p>
		}
		@try {
			<ul id="second-list">
				@for (const item of items; key item.id) {
					<SuspendableRow
						id={item.id}
						label={`second:${item.label}`}
						workMs={props.workMs}
						suspendAt={props.suspendSecondAt}
						promise={promise}
					/>
				}
			</ul>
		} @pending {
			<p id="pending-2">loading-2</p>
		}
	</section>
}

export interface HiddenRevealSliceControls {
	setUrgent: (value: string) => void;
	openRoute: (
		route: string,
		promise1: Promise<string> | null,
		promise2?: Promise<string> | null,
	) => void;
	startRoute: (
		route: string,
		promise1: Promise<string> | null,
		promise2?: Promise<string> | null,
	) => void;
}

function RevealedRows(props: {
	route: string;
	count: number;
	workMs: number;
	promise1: Promise<string> | null;
	promise2: Promise<string> | null;
	suspend2At?: number | undefined;
	failAt?: number | undefined;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	onLeadEffect?: ((label: string) => void) | undefined;
	onLeadRef?: ((event: string) => void) | undefined;
}) @{
	const first = props.promise1 ? use(props.promise1) : 'sync';
	const label = `${props.route}:${first}`;
	const items = Array.from({ length: props.count }, (_, id) => ({ id, label }));

	<div id="revealed-box">
		<EffectfulLead
			label={label}
			onEffect={(l) => props.onLeadEffect?.(l)}
			onRefEvent={(e) => props.onLeadRef?.(e)}
		/>
		<ul id="revealed-list">
			@for (const item of items; key item.id) {
				@if (props.failAt !== undefined && item.id === props.failAt) {
					<SlowRow
						id={item.id}
						label={item.label}
						workMs={props.workMs}
						failAt={props.failAt}
						onRender={props.onRowRender}
					/>
				} @else {
					<SuspendableRow
						id={item.id}
						label={item.label}
						workMs={props.workMs}
						suspendAt={props.suspend2At}
						promise={props.promise2}
						onRender={props.onRowRender}
					/>
				}
			}
		</ul>
	</div>
}

export function SuspenseHiddenRevealApp(props: {
	count: number;
	workMs: number;
	suspend2At?: number | undefined;
	failAt?: number | undefined;
	expose: (controls: HiddenRevealSliceControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	onLeadEffect?: ((label: string) => void) | undefined;
	onLeadRef?: ((event: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [urgent, setUrgent] = useState('u0');
	const [route, setRoute] = useState('home');
	const [promise1, setPromise1] = useState<Promise<string> | null>(null);
	const [promise2, setPromise2] = useState<Promise<string> | null>(null);

	props.expose({
		setUrgent,
		openRoute: (next, p1, p2 = null) => {
			setRoute(next);
			setPromise1(p1);
			setPromise2(p2);
		},
		startRoute: (next, p1, p2 = null) => {
			start(() => {
				setRoute(next);
				setPromise1(p1);
				setPromise2(p2);
			});
		},
	});

	<section>
		<span id="urgent">{urgent as string}</span>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="route">{route as string}</span>
		@if (route === 'home') {
			<p id="home">home</p>
		} @else {
			@try {
				<RevealedRows
					route={route}
					count={props.count}
					workMs={props.workMs}
					promise1={promise1}
					promise2={promise2}
					suspend2At={props.suspend2At}
					failAt={props.failAt}
					onRowRender={props.onRowRender}
					onLeadEffect={props.onLeadEffect}
					onLeadRef={props.onLeadRef}
				/>
			} @pending {
				<p id="pending">{`loading:${route}`}</p>
			} @catch (error) {
				<p id="caught">{(error as Error).message}</p>
			}
		}
	</section>
}

function SlowSingleRootPanel(props: {
	id: string;
	promise: Promise<string>;
	workMs: number;
	onRender?: (() => void) | undefined;
}) @{
	const value = use(props.promise);
	if (props.workMs > 0) burn(props.workMs);
	props.onRender?.();
	<span id={props.id}>{value as string}</span>
}

function SlowSingleRootPanels(props: {
	first: Promise<string>;
	second: Promise<string>;
	workMs: number;
	onFirst?: (() => void) | undefined;
	onSecond?: (() => void) | undefined;
}) @{
	<main id="pair-main">
		<SlowSingleRootPanel
			id="lead-single-root"
			promise={props.first}
			workMs={props.workMs}
			onRender={props.onFirst}
		/>
		<SlowSingleRootPanel
			id="tail-single-root"
			promise={props.second}
			workMs={0}
			onRender={props.onSecond}
		/>
	</main>
}

export function SlowSingleRootPairApp(props: {
	first: Promise<string>;
	second: Promise<string>;
	workMs: number;
	onFirst?: (() => void) | undefined;
	onSecond?: (() => void) | undefined;
}) @{
	<section>
		@try {
			<SlowSingleRootPanels
				first={props.first}
				second={props.second}
				workMs={props.workMs}
				onFirst={props.onFirst}
				onSecond={props.onSecond}
			/>
		} @pending {
			<p id="pair-pending">pair-loading</p>
		}
	</section>
}

export interface DisjointWorkReuseControls {
	startQuery: (query: string) => void;
	setUrgent: (value: string) => void;
	setPanelUrgent?: ((query: string) => void) | undefined;
}

function DisjointDraftSibling(props: {
	exposeSet: (set: (v: string) => void) => void;
	onFirstInput?: (() => void) | undefined;
	onLayout?: ((value: string) => void) | undefined;
	throwOn?: string | undefined;
}) @{
	const [text, setText] = useState('');
	props.exposeSet(setText);
	if (props.throwOn !== undefined && text === props.throwOn) {
		throw new Error(`boom:${text}`);
	}
	useLayoutEffect(() => {
		props.onLayout?.(text);
	}, [text]);
	const firedRef = useRef(false);
	<div id="disjoint-draft">
		<input
			id="disjoint-input"
			value={text}
			onInput={(e) => {
				const next = (e.target as HTMLInputElement).value;
				setText(next);
				if (!firedRef.current) {
					firedRef.current = true;
					props.onFirstInput?.();
				}
			}}
		/>
		<span id="disjoint-text">{text as string}</span>
	</div>
}

function DisjointSlicedListPanel(props: {
	count: number;
	workMs: number;
	exposeStart: (start: (q: string) => void, setUrgent: (q: string) => void) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [query, setQuery] = useState('');
	props.exposeStart(
		(next: string) => start(() => setQuery(next)),
		(next: string) => setQuery(next),
	);
	const items = query ? Array.from({ length: props.count }, (_, id) => ({ id, label: query })) : [];
	<div id="disjoint-panel">
		<span id="disjoint-status">{isPending ? 'pending' : 'idle'}</span>
		<span id="disjoint-query">{query as string}</span>
		<ul id="disjoint-rows">
			@for (const item of items; key item.id) {
				<SlowRow
					id={item.id}
					label={item.label}
					workMs={props.workMs}
					onRender={props.onRowRender}
				/>
			}
		</ul>
	</div>
}

export function DisjointWorkReuseApp(props: {
	count: number;
	workMs: number;
	expose: (controls: DisjointWorkReuseControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	onDraftLayout?: ((value: string) => void) | undefined;
	throwOnDraft?: string | undefined;
}) @{
	let startQuery: ((q: string) => void) | undefined;
	let setPanelUrgent: ((q: string) => void) | undefined;
	let setUrgent: ((v: string) => void) | undefined;
	const publish = () => {
		if (startQuery !== undefined && setUrgent !== undefined) {
			props.expose({ startQuery, setUrgent, setPanelUrgent });
		}
	};
	<section>
		@try {
			<>
				<DisjointDraftSibling
					exposeSet={(fn) => {
						setUrgent = fn;
						publish();
					}}
					onLayout={props.onDraftLayout}
					throwOn={props.throwOnDraft}
				/>
				<DisjointSlicedListPanel
					count={props.count}
					workMs={props.workMs}
					exposeStart={(startFn, urgentFn) => {
						startQuery = startFn;
						setPanelUrgent = urgentFn;
						publish();
					}}
					onRowRender={props.onRowRender}
				/>
			</>
		} @catch (err) {
			<p id="disjoint-caught">{(err as Error).message}</p>
		}
	</section>
}

export function DisjointSuspenseRevealApp(props: {
	count: number;
	workMs: number;
	promise: Promise<string>;
	onFirstInput?: (() => void) | undefined;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	exposeSet?: ((set: (v: string) => void) => void) | undefined;
}) @{
	<section>
		<DisjointDraftSibling
			exposeSet={(fn) => props.exposeSet?.(fn)}
			onFirstInput={props.onFirstInput}
		/>
		@try {
			<RevealedRows
				route="details"
				count={props.count}
				workMs={props.workMs}
				promise1={props.promise}
				promise2={null}
				onRowRender={props.onRowRender}
			/>
		} @pending {
			<p id="disjoint-pending">loading</p>
		}
	</section>
}

export interface ParentReuseControls {
	startQuery: (query: string) => void;
	setUrgent: (value: string) => void;
}

const ThemeContext = createContext('light');

function LocalDraftBase(props: {
	label: string;
	exposeSet: (set: (v: string) => void) => void;
	readTheme?: boolean | undefined;
	parentQuery?: string | undefined;
}) @{
	const [text, setText] = useState('');
	const theme = props.readTheme ? useContext(ThemeContext) : '';
	props.exposeSet(setText);
	<div id="parent-draft">
		<input
			id="parent-input"
			value={text}
			onInput={(e) => setText((e.target as HTMLInputElement).value)}
		/>
		<span id="parent-label">{props.label as string}</span>
		<span id="parent-text">{text as string}</span>
		@if (props.readTheme) {
			<span id="parent-theme">{theme as string}</span>
		}
		@if (props.parentQuery !== undefined) {
			<span id="parent-echo">{props.parentQuery as string}</span>
		}
	</div>
}

const MemoLocalDraft = memo(LocalDraftBase);

export function ParentOwnedTransitionMemoApp(props: {
	count: number;
	workMs: number;
	expose: (controls: ParentReuseControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [query, setQuery] = useState('');
	const exposeSetRef = useRef<(set: (v: string) => void) => void>(() => {});
	const setUrgentRef = useRef<((v: string) => void) | null>(null);
	const startQueryRef = useRef((next: string) => {
		start(() => setQuery(next));
	});
	exposeSetRef.current = (fn: (v: string) => void) => {
		setUrgentRef.current = fn;
		props.expose({
			startQuery: startQueryRef.current,
			setUrgent: fn,
		});
	};
	const stableExpose = useRef((fn: (v: string) => void) => exposeSetRef.current(fn)).current;
	if (setUrgentRef.current !== null) {
		props.expose({
			startQuery: startQueryRef.current,
			setUrgent: setUrgentRef.current,
		});
	}
	const items = query ? Array.from({ length: props.count }, (_, id) => ({ id, label: query })) : [];
	<section>
		<MemoLocalDraft label="notes" exposeSet={stableExpose} />
		<span id="parent-status">{isPending ? 'pending' : 'idle'}</span>
		<span id="parent-query">{query as string}</span>
		<ul id="parent-rows">
			@for (const item of items; key item.id) {
				<SlowRow
					id={item.id}
					label={item.label}
					workMs={props.workMs}
					onRender={props.onRowRender}
				/>
			}
		</ul>
	</section>
}

function DeferredPageBody(props: {
	query: string;
	count: number;
	workMs: number;
	exposeSet: (set: (v: string) => void) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const deferredQuery = useDeferredValue(props.query);
	const items = deferredQuery
		? Array.from({ length: props.count }, (_, id) => ({ id, label: deferredQuery }))
		: [];
	<section>
		<MemoLocalDraft label="deferred-memo" exposeSet={props.exposeSet} />
		<span id="parent-query">{deferredQuery as string}</span>
		<ul id="parent-rows">
			@for (const item of items; key item.id) {
				<SlowRow
					id={item.id}
					label={item.label}
					workMs={props.workMs}
					onRender={props.onRowRender}
				/>
			}
		</ul>
	</section>
}

export function ParentOwnedDeferredMemoApp(props: {
	count: number;
	workMs: number;
	expose: (controls: ParentReuseControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [query, setQuery] = useState('');
	const setUrgentRef = useRef<((v: string) => void) | null>(null);
	const exposeSetRef = useRef<(set: (v: string) => void) => void>(() => {});
	exposeSetRef.current = (fn: (v: string) => void) => {
		setUrgentRef.current = fn;
		props.expose({
			startQuery: setQuery,
			setUrgent: fn,
		});
	};
	const stableExpose = useRef((fn: (v: string) => void) => exposeSetRef.current(fn)).current;
	if (setUrgentRef.current !== null) {
		props.expose({
			startQuery: setQuery,
			setUrgent: setUrgentRef.current,
		});
	}
	<DeferredPageBody
		query={query}
		count={props.count}
		workMs={props.workMs}
		exposeSet={stableExpose}
		onRowRender={props.onRowRender}
	/>
}

function AutoMemoShell({ content }: { content: OctaneNode }) @{
	<div id="auto-shell">{content}</div>
}

export function ParentOwnedAutoMemoShellApp(props: {
	count: number;
	workMs: number;
	expose: (controls: ParentReuseControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	children?: OctaneNode;
}) @{
	const [isPending, start] = useTransition();
	const [query, setQuery] = useState('');
	const content = props.children;
	props.expose({
		startQuery: (next: string) => start(() => setQuery(next)),
		setUrgent: () => {},
	});
	const items = query ? Array.from({ length: props.count }, (_, id) => ({ id, label: query })) : [];
	<section>
		<AutoMemoShell content={content} />
		<span id="parent-status">{isPending ? 'pending' : 'idle'}</span>
		<span id="parent-query">{query as string}</span>
		<ul id="parent-rows">
			@for (const item of items; key item.id) {
				<SlowRow
					id={item.id}
					label={item.label}
					workMs={props.workMs}
					onRender={props.onRowRender}
				/>
			}
		</ul>
	</section>
}

export function ParentOwnedAutoMemoApp(props: {
	count: number;
	workMs: number;
	expose: (controls: ParentReuseControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	let startQuery: ((q: string) => void) | undefined;
	let setUrgent: ((v: string) => void) | undefined;
	const publish = () => {
		if (startQuery !== undefined && setUrgent !== undefined) {
			props.expose({ startQuery, setUrgent });
		}
	};
	<ParentOwnedAutoMemoShellApp
		count={props.count}
		workMs={props.workMs}
		expose={(c) => {
			startQuery = c.startQuery;
			publish();
		}}
		onRowRender={props.onRowRender}
	>
		<LocalDraftBase
			label="auto-shell"
			exposeSet={(fn) => {
				setUrgent = fn;
				publish();
			}}
		/>
	</ParentOwnedAutoMemoShellApp>
}

function ParentLayoutWithTransition(props: {
	count: number;
	workMs: number;
	exposeStart: (start: (q: string) => void) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	children?: OctaneNode;
}) @{
	const [isPending, start] = useTransition();
	const [query, setQuery] = useState('');
	props.exposeStart((next: string) => start(() => setQuery(next)));
	const items = query ? Array.from({ length: props.count }, (_, id) => ({ id, label: query })) : [];
	<section>
		{props.children}
		<span id="parent-status">{isPending ? 'pending' : 'idle'}</span>
		<span id="parent-query">{query as string}</span>
		<ul id="parent-rows">
			@for (const item of items; key item.id) {
				<SlowRow
					id={item.id}
					label={item.label}
					workMs={props.workMs}
					onRender={props.onRowRender}
				/>
			}
		</ul>
	</section>
}

export function ParentOwnedChildrenPassthroughApp(props: {
	count: number;
	workMs: number;
	expose: (controls: ParentReuseControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	let startQuery: ((q: string) => void) | undefined;
	let setUrgent: ((v: string) => void) | undefined;
	const publish = () => {
		if (startQuery !== undefined && setUrgent !== undefined) {
			props.expose({ startQuery, setUrgent });
		}
	};
	<ParentLayoutWithTransition
		count={props.count}
		workMs={props.workMs}
		exposeStart={(fn) => {
			startQuery = fn;
			publish();
		}}
		onRowRender={props.onRowRender}
	>
		<LocalDraftBase
			label="children"
			exposeSet={(fn) => {
				setUrgent = fn;
				publish();
			}}
		/>
	</ParentLayoutWithTransition>
}

export function ParentOwnedContextMutationApp(props: {
	count: number;
	workMs: number;
	expose: (controls: ParentReuseControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [query, setQuery] = useState('');
	const [theme, setTheme] = useState('light');
	const exposeSetRef = useRef<(set: (v: string) => void) => void>(() => {});
	const setUrgentRef = useRef<((v: string) => void) | null>(null);
	const startQueryRef = useRef((next: string) => {
		start(() => {
			setTheme('dark');
			setQuery(next);
		});
	});
	exposeSetRef.current = (fn: (v: string) => void) => {
		setUrgentRef.current = fn;
		props.expose({
			startQuery: startQueryRef.current,
			setUrgent: fn,
		});
	};
	const stableExpose = useRef((fn: (v: string) => void) => exposeSetRef.current(fn)).current;
	if (setUrgentRef.current !== null) {
		props.expose({
			startQuery: startQueryRef.current,
			setUrgent: setUrgentRef.current,
		});
	}
	const items = query ? Array.from({ length: props.count }, (_, id) => ({ id, label: query })) : [];
	<ThemeContext value={theme}>
		<section>
			<MemoLocalDraft label="ctx" exposeSet={stableExpose} readTheme={true} />
			<span id="parent-status">{isPending ? 'pending' : 'idle'}</span>
			<span id="parent-query">{query as string}</span>
			<ul id="parent-rows">
				@for (const item of items; key item.id) {
					<SlowRow
						id={item.id}
						label={item.label}
						workMs={props.workMs}
						onRender={props.onRowRender}
					/>
				}
			</ul>
		</section>
	</ThemeContext>
}

export function ParentOwnedUnmemoizedChildApp(props: {
	count: number;
	workMs: number;
	expose: (controls: ParentReuseControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [query, setQuery] = useState('');
	const exposeSetRef = useRef<(set: (v: string) => void) => void>(() => {});
	const setUrgentRef = useRef<((v: string) => void) | null>(null);
	const startQueryRef = useRef((next: string) => {
		start(() => setQuery(next));
	});
	exposeSetRef.current = (fn: (v: string) => void) => {
		setUrgentRef.current = fn;
		props.expose({
			startQuery: startQueryRef.current,
			setUrgent: fn,
		});
	};
	const stableExpose = useRef((fn: (v: string) => void) => exposeSetRef.current(fn)).current;
	if (setUrgentRef.current !== null) {
		props.expose({
			startQuery: startQueryRef.current,
			setUrgent: setUrgentRef.current,
		});
	}
	const items = query ? Array.from({ length: props.count }, (_, id) => ({ id, label: query })) : [];
	<section>
		<LocalDraftBase label="changing" exposeSet={stableExpose} parentQuery={query} />
		<span id="parent-status">{isPending ? 'pending' : 'idle'}</span>
		<span id="parent-query">{query as string}</span>
		<ul id="parent-rows">
			@for (const item of items; key item.id) {
				<SlowRow
					id={item.id}
					label={item.label}
					workMs={props.workMs}
					onRender={props.onRowRender}
				/>
			}
		</ul>
	</section>
}

export function ParentOwnedRetiredMemoApp(props: {
	count: number;
	workMs: number;
	expose: (controls: ParentReuseControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [query, setQuery] = useState('');
	const [showDraft, setShowDraft] = useState(true);
	const exposeSetRef = useRef<(set: (v: string) => void) => void>(() => {});
	const setUrgentRef = useRef<((v: string) => void) | null>(null);
	const startQueryRef = useRef((next: string) => {
		start(() => {
			setShowDraft(false);
			setQuery(next);
		});
	});
	exposeSetRef.current = (fn: (v: string) => void) => {
		setUrgentRef.current = fn;
		props.expose({
			startQuery: startQueryRef.current,
			setUrgent: fn,
		});
	};
	const stableExpose = useRef((fn: (v: string) => void) => exposeSetRef.current(fn)).current;
	if (setUrgentRef.current !== null) {
		props.expose({
			startQuery: startQueryRef.current,
			setUrgent: setUrgentRef.current,
		});
	}
	const items = query ? Array.from({ length: props.count }, (_, id) => ({ id, label: query })) : [];
	<section>
		@if (showDraft) {
			<MemoLocalDraft label="retiring" exposeSet={stableExpose} />
		}
		<span id="parent-status">{isPending ? 'pending' : 'idle'}</span>
		<span id="parent-query">{query as string}</span>
		<ul id="parent-rows">
			@for (const item of items; key item.id) {
				<SlowRow
					id={item.id}
					label={item.label}
					workMs={props.workMs}
					onRender={props.onRowRender}
				/>
			}
		</ul>
	</section>
}

export function ParentOwnedEffectAndErrorBoundaryApp(props: {
	count: number;
	workMs: number;
	expose: (controls: ParentReuseControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	onEffect?: ((query: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [query, setQuery] = useState('');
	const exposeSetRef = useRef<(set: (v: string) => void) => void>(() => {});
	const setUrgentRef = useRef<((v: string) => void) | null>(null);
	const startQueryRef = useRef((next: string) => {
		start(() => setQuery(next));
	});
	exposeSetRef.current = (fn: (v: string) => void) => {
		setUrgentRef.current = fn;
		props.expose({
			startQuery: startQueryRef.current,
			setUrgent: fn,
		});
	};
	const stableExpose = useRef((fn: (v: string) => void) => exposeSetRef.current(fn)).current;
	if (setUrgentRef.current !== null) {
		props.expose({
			startQuery: startQueryRef.current,
			setUrgent: setUrgentRef.current,
		});
	}
	useEffect(() => {
		if (query !== '') props.onEffect?.(query);
	}, [query]);
	const items = query ? Array.from({ length: props.count }, (_, id) => ({ id, label: query })) : [];
	<section>
		<MemoLocalDraft label="sibling-try" exposeSet={stableExpose} />
		<button type="button" id="parent-action" onClick={() => startQueryRef.current(`${query}!`)}>
			{isPending ? 'pending' : `ready:${query}`}
		</button>
		<span id="parent-status">{isPending ? 'pending' : 'idle'}</span>
		<span id="parent-query">{query as string}</span>
		@try {
			<ul id="parent-rows">
				@for (const item of items; key item.id) {
					<SlowRow
						id={item.id}
						label={item.label}
						workMs={props.workMs}
						onRender={props.onRowRender}
					/>
				}
			</ul>
		} @catch (err) {
			<p id="parent-caught">{err instanceof Error ? err.message : String(err)}</p>
		}
	</section>
}

export function ParentOwnedEnclosingErrorBoundaryApp(props: {
	count: number;
	workMs: number;
	expose: (controls: ParentReuseControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [query, setQuery] = useState('');
	const exposeSetRef = useRef<(set: (v: string) => void) => void>(() => {});
	const setUrgentRef = useRef<((v: string) => void) | null>(null);
	const startQueryRef = useRef((next: string) => {
		start(() => setQuery(next));
	});
	exposeSetRef.current = (fn: (v: string) => void) => {
		setUrgentRef.current = fn;
		props.expose({
			startQuery: startQueryRef.current,
			setUrgent: fn,
		});
	};
	const stableExpose = useRef((fn: (v: string) => void) => exposeSetRef.current(fn)).current;
	if (setUrgentRef.current !== null) {
		props.expose({
			startQuery: startQueryRef.current,
			setUrgent: setUrgentRef.current,
		});
	}
	const items = query ? Array.from({ length: props.count }, (_, id) => ({ id, label: query })) : [];
	<section>
		<span id="parent-status">{isPending ? 'pending' : 'idle'}</span>
		<span id="parent-query">{query as string}</span>
		@try {
			<div>
				<MemoLocalDraft label="inside-try" exposeSet={stableExpose} />
				<ul id="parent-rows">
					@for (const item of items; key item.id) {
						<SlowRow
							id={item.id}
							label={item.label}
							workMs={props.workMs}
							onRender={props.onRowRender}
						/>
					}
				</ul>
			</div>
		} @catch (err) {
			<p id="parent-caught">{err instanceof Error ? err.message : String(err)}</p>
		}
	</section>
}

export interface IntraForControls {
	startLabel: (label: string, reorder?: boolean) => void;
	setUrgent: (value: string) => void;
}

const IntraForMemoRow = memo(function IntraForMemoRow(props: {
	id: number;
	label?: string | undefined;
	exposeSet?: ((fn: (v: string) => void) => void) | undefined;
}) @{
	const [urgent, setUrgent] = useState('m0');
	if (props.exposeSet !== undefined) props.exposeSet(setUrgent);
	<li
		data-label={props.label}
		data-memo-id={String(props.id)}
		id={props.id === 0 ? 'intra-memo-urgent' : undefined}
	>
		{props.id === 0 ? (urgent as string) : `m:${props.id}`}
	</li>
});

const IntraForUpdatingRow = memo(function IntraForUpdatingRow(props: {
	id: number;
	label: string;
	workMs: number;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	burn(props.workMs);
	props.onRowRender?.(props.id, props.label);
	<li data-update-id={String(props.id)}>{`${props.label}:${props.id}`}</li>
});

export function IntraForMixedListApp(props: {
	memoCount: number;
	updateCount: number;
	workMs: number;
	memoAfter?: boolean | undefined;
	changeTail?: 'props' | 'move' | 'replace' | undefined;
	expose: (controls: IntraForControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [state, setState] = useState({ label: 'init', reorder: false });
	const urgentRef = useRef<((v: string) => void) | null>(null);
	const stableExpose = useRef((fn: (v: string) => void) => {
		urgentRef.current = fn;
	}).current;
	const memoItems = Array.from({ length: props.memoCount }, (_, id) => ({
		key: `m:${id}`,
		id,
		updating: false,
	}));
	const updateItems = Array.from({ length: props.updateCount }, (_, id) => ({
		key: `u:${id}`,
		id,
		updating: true,
	}));
	if (state.label !== 'init') {
		if (props.changeTail === 'move') memoItems.reverse();
		if (props.changeTail === 'replace') memoItems[0]!.key = 'replacement';
	}
	const items = state.reorder
		? [memoItems[0]!, updateItems[0]!, ...memoItems.slice(1), ...updateItems.slice(1)]
		: props.memoAfter
			? [...updateItems, ...memoItems]
			: [...memoItems, ...updateItems];
	props.expose({
		startLabel: (label: string, reorder = false) => start(() => setState({ label, reorder })),
		setUrgent: (v: string) => urgentRef.current?.(v),
	});
	<section>
		<span id="intra-status">{isPending ? 'pending' : 'idle'}</span>
		<span id="intra-label">{state.label as string}</span>
		<ul id="intra-rows">
			@for (const item of items; key item.key) {
				@if (item.updating) {
					<IntraForUpdatingRow
						id={item.id}
						label={state.label}
						workMs={props.workMs}
						onRowRender={props.onRowRender}
					/>
				} @else {
					<IntraForMemoRow
						label={props.changeTail === 'props' ? state.label : 'init'}
						id={item.id}
						exposeSet={item.id === 0 ? stableExpose : undefined}
					/>
				}
			}
		</ul>
	</section>
}

export interface KeyedPrefixEdgeControls {
	startItems: (
		items: Array<{ key: string; label: string }>,
		promise?: Promise<string> | null,
	) => void;
	setUrgentItems?: ((items: Array<{ key: string; label: string }>) => void) | undefined;
	setDisjointUrgent?: ((value: string) => void) | undefined;
}

const KeyedPrefixEdgeRow = memo(function KeyedPrefixEdgeRow(props: {
	rowKey: string;
	label: string;
	workMs: number;
	throwKey?: string | undefined;
	suspendKey?: string | undefined;
	promise?: Promise<string> | null | undefined;
	onRender?: ((key: string, label: string) => void) | undefined;
}) @{
	burn(props.workMs);
	props.onRender?.(props.rowKey, props.label);
	if (props.throwKey === props.rowKey && props.label !== 'init') {
		throw new Error(`boom:${props.rowKey}`);
	}
	const resolved =
		props.suspendKey === props.rowKey && props.promise != null ? use(props.promise) : '';
	<li data-row-key={props.rowKey}>
		{resolved ? `${props.label}:${props.rowKey}:${resolved}` : `${props.label}:${props.rowKey}`}
	</li>
});

const KeyedEdgeDisjointSibling = memo(function KeyedEdgeDisjointSibling(props: {
	exposeSet: (set: (v: string) => void) => void;
}) @{
	const [val, setVal] = useState('u0');
	props.exposeSet(setVal);
	<span id="edge-disjoint">{val as string}</span>
});

export function KeyedPrefixEdgeApp(props: {
	initial: Array<{ key: string; label: string }>;
	workMs: number;
	throwKey?: string | undefined;
	suspendKey?: string | undefined;
	expose: (controls: KeyedPrefixEdgeControls) => void;
	onRender?: ((key: string, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [state, setState] = useState<{
		items: Array<{ key: string; label: string }>;
		promise: Promise<string> | null;
	}>({ items: props.initial, promise: null });
	const disjointRef = useRef<((v: string) => void) | null>(null);
	const stableExpose = useRef((fn: (v: string) => void) => {
		disjointRef.current = fn;
	}).current;
	props.expose({
		startItems: (items, promise = null) => start(() => setState({ items, promise })),
		setUrgentItems: (items) => setState({ items, promise: null }),
		setDisjointUrgent: (v) => disjointRef.current?.(v),
	});
	<section>
		<span id="edge-status">{isPending ? 'pending' : 'idle'}</span>
		<KeyedEdgeDisjointSibling exposeSet={stableExpose} />
		@try {
			<ul id="edge-rows">
				@for (const item of state.items; key item.key) {
					<KeyedPrefixEdgeRow
						rowKey={item.key}
						label={item.label}
						workMs={props.workMs}
						throwKey={props.throwKey}
						suspendKey={props.suspendKey}
						promise={state.promise}
						onRender={props.onRender}
					/>
				}
			</ul>
		} @pending {
			<p id="edge-pending">loading</p>
		} @catch (err) {
			<p id="edge-caught">{(err as Error).message}</p>
		}
	</section>
}

export function IntraForTryBoundaryApp(props: {
	updateCount: number;
	memoAfter: boolean;
	workMs: number;
	expose: (controls: IntraForControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [isPending, start] = useTransition();
	const [label, setLabel] = useState('init');
	const urgentRef = useRef<((v: string) => void) | null>(null);
	const stableExpose = useRef((fn: (v: string) => void) => {
		urgentRef.current = fn;
	}).current;
	const items = [
		{ key: 'm:0', id: 0, updating: false },
		...Array.from({ length: props.updateCount }, (_, id) => ({
			key: `u:${id}`,
			id,
			updating: true,
		})),
	];
	if (props.memoAfter) items.push(items.shift()!);
	props.expose({
		startLabel: (next: string) => start(() => setLabel(next)),
		setUrgent: (v: string) => urgentRef.current?.(v),
	});
	<section>
		<span id="try-intra-status">{isPending ? 'pending' : 'idle'}</span>
		<span id="try-intra-label">{label as string}</span>
		@try {
			<ul id="try-intra-rows">
				@for (const item of items; key item.key) {
					@if (item.updating) {
						<IntraForUpdatingRow
							id={item.id}
							label={label}
							workMs={props.workMs}
							onRowRender={props.onRowRender}
						/>
					} @else {
						<IntraForMemoRow id={0} exposeSet={stableExpose} />
					}
				}
			</ul>
		} @catch (err) {
			<p id="try-intra-caught">{(err as Error).message}</p>
		}
	</section>
}

export interface MultiOriginControls {
	startQuery: (query: string) => void;
	setUrgent: (value: string) => void;
}

type RegisterOrigin = (id: number, setQuery: (query: string) => void) => void;

type OriginCommit = ((id: number, query: string) => void) | undefined;

function OriginLabel(props: { id: number; register: RegisterOrigin; onCommit?: OriginCommit }) @{
	const [query, setQuery] = useState('init');
	props.register(props.id, setQuery);
	useLayoutEffect(() => props.onCommit?.(props.id, query), [query]);
	<output id={`origin-label-${props.id}`}>{query as string}</output>
}

function OriginPanel(props: {
	count: number;
	workMs: number;
	register: RegisterOrigin;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	onCommit?: OriginCommit;
}) @{
	const [query, setQuery] = useState('init');
	props.register(-1, setQuery);
	useLayoutEffect(() => props.onCommit?.(-1, query), [query]);
	<ul id="origin-rows">
		@for (const id of Array.from({ length: props.count }, (_, i) => i); key id) {
			<SlowRow id={id} label={query} workMs={props.workMs} onRender={props.onRowRender} />
		}
	</ul>
}

function OriginUrgentPeer(props: { expose: (setUrgent: (value: string) => void) => void }) @{
	const [value, setValue] = useState('');
	props.expose(setValue);
	<span id="origin-urgent">{value}</span>
}

function OriginPendingStatus(props: { expose: (start: (fn: () => void) => void) => void }) @{
	const [isPending, start] = useTransition();
	props.expose(start);
	<span id="origin-status">{isPending ? 'pending' : 'idle'}</span>
}

/**
 * One transition updates several sibling components, each its own render origin,
 * ahead of a slow sibling that yields mid-slice.
 */
export function MultiOriginTransitionApp(props: {
	count: number;
	workMs: number;
	expose: (controls: MultiOriginControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
	onCommit?: OriginCommit;
}) @{
	const setters = useRef(new Map<number, (query: string) => void>()).current;
	const register = useRef<RegisterOrigin>((id, setQuery) => {
		setters.set(id, setQuery);
	}).current;
	const handles = useRef<{
		start: ((fn: () => void) => void) | null;
		urgent: ((value: string) => void) | null;
	}>({ start: null, urgent: null }).current;
	props.expose({
		startQuery: (next: string) =>
			handles.start!(() => {
				for (const setQuery of setters.values()) setQuery(next);
			}),
		setUrgent: (value: string) => handles.urgent!(value),
	});
	<section>
		<OriginPendingStatus expose={(start) => (handles.start = start)} />
		<OriginUrgentPeer expose={(setUrgent) => (handles.urgent = setUrgent)} />
		<OriginLabel id={0} register={register} onCommit={props.onCommit} />
		<OriginLabel id={1} register={register} onCommit={props.onCommit} />
		<OriginPanel
			count={props.count}
			workMs={props.workMs}
			register={register}
			onRowRender={props.onRowRender}
			onCommit={props.onCommit}
		/>
	</section>
}

function DeferredOriginDetail(props: { id: number; value: string }) @{
	const shown = useDeferredValue(props.value, 'placeholder');
	<span id={`deferred-origin-detail-${props.id}`}>{shown}</span>
}

function DeferredOriginLabel(props: { id: number; query: string }) @{
	const deferred = useDeferredValue(props.query);
	// Mounted by the deferred pass, a nested deferred value adopts its final
	// value: only the outermost level shows an initial value.
	<>
		<output id={`deferred-origin-label-${props.id}`}>{deferred}</output>
		@if (deferred !== 'init') {
			<DeferredOriginDetail id={props.id} value={`detail-${deferred}`} />
		}
	</>
}

function DeferredOriginPanel(props: {
	query: string;
	count: number;
	workMs: number;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const deferred = useDeferredValue(props.query);
	<ul id="deferred-origin-rows">
		@for (const id of Array.from({ length: props.count }, (_, i) => i); key id) {
			<SlowRow id={id} label={deferred} workMs={props.workMs} onRender={props.onRowRender} />
		}
	</ul>
}

/** useDeferredValue in several sibling components: each deferred render is its own origin. */
export function MultiOriginDeferredApp(props: {
	count: number;
	workMs: number;
	expose: (controls: MultiOriginControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [query, setQuery] = useState('init');
	const handles = useRef<{ urgent: ((value: string) => void) | null }>({ urgent: null }).current;
	props.expose({
		startQuery: setQuery,
		setUrgent: (value: string) => handles.urgent!(value),
	});
	<section>
		<OriginUrgentPeer expose={(setUrgent) => (handles.urgent = setUrgent)} />
		<DeferredOriginLabel id={0} query={query} />
		<DeferredOriginLabel id={1} query={query} />
		<DeferredOriginPanel
			query={query}
			count={props.count}
			workMs={props.workMs}
			onRowRender={props.onRowRender}
		/>
	</section>
}

function SlowOriginPanel(props: {
	name: string;
	count: number;
	workMs: number;
	register: RegisterOrigin;
	id: number;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [query, setQuery] = useState('init');
	props.register(props.id, setQuery);
	<ul id={`slow-origin-${props.name}`}>
		@for (const id of Array.from({ length: props.count }, (_, i) => i); key id) {
			<SlowRow
				id={id}
				label={`${props.name}-${query}`}
				workMs={props.workMs}
				onRender={props.onRowRender}
			/>
		}
	</ul>
}

/** Two slow sibling origins: the first finishes in a resumed slice before the second yields. */
export function TwoSlowOriginsApp(props: {
	count: number;
	workMs: number;
	expose: (controls: MultiOriginControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const setters = useRef(new Map<number, (query: string) => void>()).current;
	const register = useRef<RegisterOrigin>((id, setQuery) => {
		setters.set(id, setQuery);
	}).current;
	const handles = useRef<{ urgent: ((value: string) => void) | null }>({ urgent: null }).current;
	props.expose({
		startQuery: (next: string) =>
			startTransition(() => {
				for (const setQuery of setters.values()) setQuery(next);
			}),
		setUrgent: (value: string) => handles.urgent!(value),
	});
	<section>
		<OriginUrgentPeer expose={(setUrgent) => (handles.urgent = setUrgent)} />
		<SlowOriginPanel
			name="a"
			id={0}
			count={props.count}
			workMs={props.workMs}
			register={register}
			onRowRender={props.onRowRender}
		/>
		<SlowOriginPanel
			name="b"
			id={1}
			count={props.count}
			workMs={props.workMs}
			register={register}
			onRowRender={props.onRowRender}
		/>
	</section>
}

/** A root whose props a transition replaces through root.render. */
export function RootRequestOriginApp(props: {
	query: string;
	count: number;
	workMs: number;
	exposeUrgent: (setUrgent: (value: string) => void) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	<section>
		<OriginUrgentPeer expose={props.exposeUrgent} />
		<output id="root-origin-label">{props.query}</output>
		<ul id="root-origin-rows">
			@for (const id of Array.from({ length: props.count }, (_, i) => i); key id) {
				<SlowRow id={id} label={props.query} workMs={props.workMs} onRender={props.onRowRender} />
			}
		</ul>
	</section>
}

function TryOriginLabel(props: { register: RegisterOrigin; onRender: (query: string) => void }) @{
	const [query, setQuery] = useState('init');
	props.register(0, setQuery);
	props.onRender(query);
	<output id="try-origin-label">{query as string}</output>
}

function TryOriginSlowWrapper(props: {
	workMs: number;
	register: RegisterOrigin;
	onRender: (query: string) => void;
}) @{
	burn(props.workMs);
	<div>
		<TryOriginLabel register={props.register} onRender={props.onRender} />
	</div>
}

/**
 * A transition origin inside a resolved @try, behind a slow sibling-free
 * wrapper: the boundary renders the origin, so the slice can yield before the
 * origin's own render.
 */
export function TryOriginApp(props: {
	workMs: number;
	expose: (controls: MultiOriginControls) => void;
	onRender: (query: string) => void;
}) @{
	const setters = useRef(new Map<number, (query: string) => void>()).current;
	const register = useRef<RegisterOrigin>((id, setQuery) => {
		setters.set(id, setQuery);
	}).current;
	const handles = useRef<{
		start: ((fn: () => void) => void) | null;
		urgent: ((value: string) => void) | null;
	}>({ start: null, urgent: null }).current;
	props.expose({
		startQuery: (next: string) => handles.start!(() => setters.get(0)!(next)),
		setUrgent: (value: string) => handles.urgent!(value),
	});
	<section>
		<OriginPendingStatus expose={(start) => (handles.start = start)} />
		@try {
			<div>
				<OriginUrgentPeer expose={(setUrgent) => (handles.urgent = setUrgent)} />
				<TryOriginSlowWrapper workMs={props.workMs} register={register} onRender={props.onRender} />
			</div>
		} @pending {
			<p>loading</p>
		}
	</section>
}

function HiddenRevealOriginLabel(props: {
	register: RegisterOrigin;
	onRender: (query: string) => void;
}) @{
	const [query, setQuery] = useState('init');
	props.register(0, setQuery);
	props.onRender(query);
	<output id="hidden-origin-label">{query as string}</output>
}

function HiddenRevealGate(props: { promise: Promise<string> }) @{
	const value = use(props.promise);
	<span id="hidden-origin-gate">{value}</span>
}

/**
 * A transition updates a component inside a boundary still showing @pending:
 * the boundary's reveal replays it, so the slice that parks has the boundary
 * as its origin and the updated component inside it.
 */
export function HiddenRevealOriginApp(props: {
	promise: Promise<string>;
	count: number;
	workMs: number;
	expose: (controls: MultiOriginControls) => void;
	onRender: (query: string) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const setters = useRef(new Map<number, (query: string) => void>()).current;
	const register = useRef<RegisterOrigin>((id, setQuery) => {
		setters.set(id, setQuery);
	}).current;
	const handles = useRef<{ urgent: ((value: string) => void) | null }>({ urgent: null }).current;
	props.expose({
		startQuery: (next: string) => startTransition(() => setters.get(0)!(next)),
		setUrgent: (value: string) => handles.urgent!(value),
	});
	<section>
		<OriginUrgentPeer expose={(setUrgent) => (handles.urgent = setUrgent)} />
		@try {
			<div>
				<HiddenRevealOriginLabel register={register} onRender={props.onRender} />
				<HiddenRevealGate promise={props.promise} />
				<ul id="hidden-origin-rows">
					@for (const id of Array.from({ length: props.count }, (_, i) => i); key id) {
						<SlowRow id={id} label="row" workMs={props.workMs} onRender={props.onRowRender} />
					}
				</ul>
			</div>
		} @pending {
			<p id="hidden-origin-pending">loading</p>
		}
	</section>
}

function DeferredSlowPanel(props: {
	name: string;
	query: string;
	count: number;
	workMs: number;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const deferred = useDeferredValue(props.query);
	<div id={`deferred-slow-${props.name}`}>
		@if (deferred !== 'init') {
			<DeferredOriginDetail id={props.name === 'a' ? 10 : 11} value={`detail-${deferred}`} />
		}
		<ul>
			@for (const id of Array.from({ length: props.count }, (_, i) => i); key id) {
				<SlowRow
					id={id}
					label={`${props.name}-${deferred}`}
					workMs={props.workMs}
					onRender={props.onRowRender}
				/>
			}
		</ul>
	</div>
}

/** Two slow deferred origins: the first finishes in a resumed slice before the second yields. */
export function TwoDeferredOriginsApp(props: {
	count: number;
	workMs: number;
	expose: (controls: MultiOriginControls) => void;
	onRowRender?: ((id: number, label: string) => void) | undefined;
}) @{
	const [query, setQuery] = useState('init');
	const handles = useRef<{ urgent: ((value: string) => void) | null }>({ urgent: null }).current;
	props.expose({
		startQuery: setQuery,
		setUrgent: (value: string) => handles.urgent!(value),
	});
	<section>
		<OriginUrgentPeer expose={(setUrgent) => (handles.urgent = setUrgent)} />
		<DeferredSlowPanel
			name="a"
			query={query}
			count={props.count}
			workMs={props.workMs}
			onRowRender={props.onRowRender}
		/>
		<DeferredSlowPanel
			name="b"
			query={query}
			count={props.count}
			workMs={props.workMs}
			onRowRender={props.onRowRender}
		/>
	</section>
}

const PreemptedTheme = createContext('light');

export function PreemptedThemeReader(props: {
	id: number;
	mark?: number | undefined;
	onRender?: ((id: number, theme: string) => void) | undefined;
}) @{
	const theme = useContext(PreemptedTheme);
	props.onRender?.(props.id, theme);
	<b data-mark={props.mark}>{theme}</b>
}

function PreemptedRow(props: { content: OctaneNode; workMs: number }) @{
	burn(props.workMs);
	<li>{props.content}</li>
}

export interface PreemptedProviderControls {
	startTheme: (theme: string) => void;
	setUrgent: (value: number) => void;
}

// Readers arrive as element values, so a row re-render reaches each one through
// the identity-equal value-position bailout rather than re-running it.
export function PreemptedProviderApp(props: {
	readers: OctaneNode[];
	workMs: number;
	expose: (controls: PreemptedProviderControls) => void;
}) @{
	const [theme, setTheme] = useState('light');
	const [urgent, setUrgent] = useState(0);
	const [isPending, start] = useTransition();
	props.expose({ startTheme: (next) => start(() => setTheme(next)), setUrgent });
	<section>
		<p id="preempted-status">{isPending ? 'pending' : 'idle'}</p>
		<p id="preempted-urgent">{urgent}</p>
		<PreemptedTheme value={theme}>
			<ul id="preempted-readers">
				@for (const reader of props.readers) {
					<PreemptedRow content={reader} workMs={props.workMs} />
				}
			</ul>
		</PreemptedTheme>
	</section>
}

const PreemptedUrgentTheme = createContext('u0');

function PreemptedUrgentReader() @{
	const value = useContext(PreemptedUrgentTheme);
	<i class="urgent-reader">{value}</i>
}

function PreemptedMemoRow(props: {
	id: number;
	sel: number;
	workMs: number;
	last: boolean;
	onRowRender: (id: number) => void;
	onReaderRender: (id: number, theme: string) => void;
}) @{
	burn(props.workMs);
	props.onRowRender(props.id);
	<li>
		<PreemptedThemeReader id={props.id} mark={props.sel} onRender={props.onReaderRender} />
		{props.id === props.sel ? 'on' : 'off'}
		@if (props.last) {
			<PreemptedUrgentReader />
		}
	</li>
}

export interface PreemptedMemoOwnerControls {
	select: (id: number) => void;
	setUrgent: (value: string) => void;
	setNote: (value: string) => void;
}

const PreemptedMemoList = memo(function PreemptedMemoList(props: {
	count: number;
	workMs: number;
	sel: number;
	onRowRender: (id: number) => void;
	onReaderRender: (id: number, theme: string) => void;
}) @{
	const ids = Array.from({ length: props.count }, (_, id) => id);
	<ul id="preempted-memo-rows">
		@for (const id of ids; key id) {
			<PreemptedMemoRow
				id={id}
				sel={props.sel}
				workMs={props.workMs}
				last={id === props.count - 1}
				onRowRender={props.onRowRender}
				onReaderRender={props.onReaderRender}
			/>
		}
	</ul>
});

// Every row reads the unchanged PreemptedTheme; only the last row reads the
// urgent context, so rows a paused attempt reaches first never record it.
export function PreemptedMemoOwnerApp(props: {
	count: number;
	workMs: number;
	expose: (controls: PreemptedMemoOwnerControls) => void;
	onRowRender: (id: number) => void;
	onReaderRender: (id: number, theme: string) => void;
}) @{
	const [sel, setSel] = useState(-1);
	const [urgent, setUrgent] = useState('u0');
	const [note, setNote] = useState('');
	const [isPending, start] = useTransition();
	props.expose({ select: (id) => start(() => setSel(id)), setUrgent, setNote });
	<section>
		<p id="preempted-memo-status">{isPending ? 'pending' : 'idle'}</p>
		<p id="preempted-memo-note">{note}</p>
		<PreemptedTheme value="light">
			<PreemptedUrgentTheme value={urgent}>
				<PreemptedMemoList
					count={props.count}
					workMs={props.workMs}
					sel={sel}
					onRowRender={props.onRowRender}
					onReaderRender={props.onReaderRender}
				/>
			</PreemptedUrgentTheme>
		</PreemptedTheme>
	</section>
}

const PreemptedCondTheme = createContext('light');

// The selected row skips its context read, so a render that selects it
// records no read for that row.
function PreemptedCondReader(props: {
	id: number;
	sel: number;
	onRender: (id: number, value: string) => void;
}) @{
	const value = props.id === props.sel ? 'none' : useContext(PreemptedCondTheme);
	props.onRender(props.id, value);
	<b>{value}</b>
}

function PreemptedCondRow(props: {
	id: number;
	sel: number;
	workMs: number;
	onRender: (id: number, value: string) => void;
}) @{
	burn(props.workMs);
	<li>
		<PreemptedCondReader id={props.id} sel={props.sel} onRender={props.onRender} />
	</li>
}

const PreemptedCondList = memo(function PreemptedCondList(props: {
	count: number;
	sel: number;
	workMs: number;
	onRender: (id: number, value: string) => void;
}) @{
	const ids = Array.from({ length: props.count }, (_, id) => id);
	<ul id="preempted-cond-rows">
		@for (const id of ids; key id) {
			<PreemptedCondRow id={id} sel={props.sel} workMs={props.workMs} onRender={props.onRender} />
		}
	</ul>
});

export interface PreemptedCondControls {
	select: (id: number) => void;
	darken: (deselect: boolean) => void;
}

export function PreemptedCondApp(props: {
	count: number;
	workMs: number;
	expose: (controls: PreemptedCondControls) => void;
	onRender: (id: number, value: string) => void;
}) @{
	const [theme, setTheme] = useState('light');
	const [sel, setSel] = useState(-1);
	const [isPending, start] = useTransition();
	props.expose({
		select: (id) => start(() => setSel(id)),
		darken: (deselect) => {
			setTheme('dark');
			if (deselect) setSel(-1);
		},
	});
	<section>
		<p id="preempted-cond-status">{isPending ? 'pending' : 'idle'}</p>
		<PreemptedCondTheme value={theme}>
			<PreemptedCondList
				count={props.count}
				sel={sel}
				workMs={props.workMs}
				onRender={props.onRender}
			/>
		</PreemptedCondTheme>
	</section>
}

export interface DeferredMemoRowsControls {
	toggle: () => void;
}

function DeferredMemoRow(props: { id: number }) @{
	<li>{String(props.id)}</li>
}
const DeferredMemoCell = memo(DeferredMemoRow);

function deferredMemoRowId(id: number, workMs: number): number {
	// Spend the slice budget on the second row's prop, so the render yields
	// after that row begins mounting and before its sole child does.
	if (id === 1) burn(workMs);
	return id;
}

const DeferredMemoRowList = memo(function DeferredMemoRowList(props: {
	large: boolean;
	workMs: number;
}) @{
	const rows = props.large ? [0, 1] : [0];
	<ul>
		@for (const id of rows; key id) {
			<DeferredMemoCell id={deferredMemoRowId(id, props.workMs)} />
		}
	</ul>
});

export function DeferredMemoRowsApp(props: {
	workMs: number;
	expose: (controls: DeferredMemoRowsControls) => void;
}) @{
	const [large, setLarge] = useState(false);
	const show = useDeferredValue(large);
	props.expose({ toggle: () => setLarge((value) => !value) });
	<section aria-busy={large !== show} data-count={show ? '2' : '1'}>
		<DeferredMemoRowList large={show} workMs={props.workMs} />
	</section>
}

export interface RemovedRevealControls {
	outer: (promise: Promise<string>) => void;
	inner: (promise: Promise<string>) => void;
	removePage: () => void;
	setCount: (count: number) => void;
}

/** A page with nested `@pending`s, and a counter beside it. */
export function RemovedRevealApp(props: { controls: RemovedRevealControls }) @{
	const [shown, setShown] = useState(true);
	props.controls.removePage = () => setShown(false);
	<main>
		@if (shown) {
			@try {
				<section>
					<RemovedRevealLoader {...props} name="outer" />
					@try {
						<div>
							<RemovedRevealRow label="row" />
							<RemovedRevealLoader {...props} name="inner" />
							<RemovedRevealRow label="row" />
						</div>
					} @pending {
						<p>{'loading part '}</p>
					}
				</section>
			} @pending {
				<p>{'loading page '}</p>
			}
		}
		<RemovedRevealCounter {...props} />
	</main>
}

function RemovedRevealLoader(props: { controls: RemovedRevealControls; name: 'outer' | 'inner' }) @{
	const [promise, setPromise] = useState<Promise<string> | null>(null);
	props.controls[props.name] = setPromise;
	<RemovedRevealRow label={promise ? use(promise) : props.name} />
}

function RemovedRevealCounter(props: { controls: RemovedRevealControls }) @{
	const [count, setCount] = useState(0);
	props.controls.setCount = setCount;
	<div>
		@for (const id of [1, 2, 3]; key id) {
			<RemovedRevealRow label={`count ${count}`} />
		}
	</div>
}

function RemovedRevealRow(props: { label: string }) @{
	<p>{`${props.label} ` as string}</p>
}
