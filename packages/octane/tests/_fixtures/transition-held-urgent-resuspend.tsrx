import { memo, use, useState, useTransition, useSyncExternalStore } from 'octane';

interface StoreProps {
	store: { get: () => number; subscribe: (listener: () => void) => () => void };
	promiseFor: (value: number) => PromiseLike<number>;
	bindStart: (start: (fn: () => void) => void) => void;
}

function PendingProbe() @{
	const [isPending] = useTransition();
	<span id="pending">{isPending ? 'pending' : 'idle'}</span>
}

function Child(props: StoreProps) @{
	const value = useSyncExternalStore(props.store.subscribe, props.store.get);
	const [, start] = useTransition();
	props.bindStart(start);
	const v = use(props.promiseFor(value));
	<span id="content">{('content-' + v) as string}</span>
}

export function HeldUrgentResuspend(props: StoreProps) @{
	<div>
		<PendingProbe />
		@try {
			<Child promiseFor={props.promiseFor} store={props.store} bindStart={props.bindStart} />
		} @pending {
			<span id="fallback">{'fallback'}</span>
		}
	</div>
}

interface HeldStateProps {
	promiseFor: (value: number) => PromiseLike<number>;
	bindSetters: (transition: (value: number) => void, urgent: (value: number) => void) => void;
}

function StateChild(props: HeldStateProps) @{
	const [value, setValue] = useState(1);
	const [, start] = useTransition();
	props.bindSetters((next) => start(() => setValue(next)), setValue);
	const resolved = use(props.promiseFor(value));
	<span id="content">{('content-' + resolved) as string}</span>
}

export function HeldStateUrgentResuspend(props: HeldStateProps) @{
	<div>
		<PendingProbe />
		@try {
			<StateChild promiseFor={props.promiseFor} bindSetters={props.bindSetters} />
		} @pending {
			<span id="fallback">fallback</span>
		}
	</div>
}

export function HeldUrgentBodyResuspend(props: StoreProps) @{
	const [, start] = useTransition();
	props.bindStart(start);
	<div>
		<PendingProbe />
		@try {
			const value = useSyncExternalStore(props.store.subscribe, props.store.get);
			const v = use(props.promiseFor(value));
			<span id="content">{('content-' + v) as string}</span>
		} @pending {
			<span id="fallback">{'fallback'}</span>
		}
	</div>
}

export function FreshUrgentSuspend(props: {
	promiseFor: (value: number) => PromiseLike<number>;
	value: number;
}) @{
	<div>
		@try {
			const v = use(props.promiseFor(props.value));
			<span id="content">{('content-' + v) as string}</span>
		} @pending {
			<span id="fallback">{'fallback'}</span>
		}
	</div>
}

type Text = string | Promise<string>;

export interface NestedSetters {
	start: (fn: () => void) => void;
	tab: (value: number) => void;
	filter: (value: number) => void;
	list: (value: Text) => void;
	summary: (value: Text) => void;
	footer: (value: number) => void;
}

function NestedList(props: { set: NestedSetters }) @{
	const [list, setList] = useState<Text>('list 1');
	props.set.list = setList;
	const shown = typeof list === 'string' ? list : use(list);
	<li>{shown as string}</li>
}

function NestedResults(props: { set: NestedSetters }) @{
	const [filter, setFilter] = useState(1);
	props.set.filter = setFilter;
	<ul>
		<li>{`filter ${filter}` as string}</li>
		@try {
			<NestedList set={props.set} />
		} @pending {
			<li>{'list fallback'}</li>
		}
	</ul>
}

function NestedSummary(props: { set: NestedSetters }) @{
	const [summary, setSummary] = useState<Text>('summary 1');
	props.set.summary = setSummary;
	const shown = typeof summary === 'string' ? summary : use(summary);
	<p>{shown as string}</p>
}

function NestedFooter(props: { set: NestedSetters }) @{
	const [footer, setFooter] = useState(1);
	props.set.footer = setFooter;
	<footer>{`footer ${footer}` as string}</footer>
}

export function NestedHolds(props: { set: NestedSetters; first?: NestedSetters }) @{
	const [isPending, start] = useTransition();
	const [tab, setTab] = useState(1);
	props.set.start = start;
	props.set.tab = setTab;
	<div>
		<span id="pending">{isPending ? 'pending' : 'idle'}</span>
		<h1>{`tab ${tab}` as string}</h1>
		@try {
			<section>
				@if (props.first) {
					<NestedResults set={props.first} />
				}
				<NestedResults set={props.set} />
				<NestedSummary set={props.set} />
			</section>
		} @pending {
			<span id="fallback">{'fallback'}</span>
		}
		<NestedFooter set={props.set} />
	</div>
}

export function FailsOnUpdate(props: { bind: (fail: (value: boolean) => void) => void }) @{
	const [fails, setFails] = useState(false);
	props.bind(setFails);
	if (fails) throw new Error('render failed');
	<p>{'ready'}</p>
}

export type MarkedName = 'head' | 'filter' | 'list' | 'note' | 'footer' | 'title' | 'menu';

export interface MarkedSetters {
	start: (fn: () => void) => void;
	tab: (value: number) => void;
	text: Record<MarkedName, (value: Text) => void>;
	mark: Record<MarkedName, (value: string) => void>;
	rendered?: (name: MarkedName) => void;
}

function MarkedPending(props: { set: MarkedSetters }) @{
	const [isPending, start] = useTransition();
	props.set.start = start;
	<span id="pending">{isPending ? 'pending ' : 'idle '}</span>
}

// Two states, so that two transitions can update it without sharing one.
function MarkedText(props: { set: MarkedSetters; name: MarkedName }) @{
	const [text, setText] = useState<Text>('1');
	const [mark, setMark] = useState('');
	props.set.text[props.name] = setText;
	props.set.mark[props.name] = setMark;
	props.set.rendered?.(props.name);
	const shown = typeof text === 'string' ? text : use(text);
	<span>{`${props.name} ${shown}${mark} ` as string}</span>
}
const MemoText = memo(MarkedText);

// `isPending` has a component of its own, so its change renders nothing else.
export function MarkedHolds(props: { set: MarkedSetters; label?: string; menu?: boolean }) @{
	const [tab, setTab] = useState(1);
	props.set.tab = setTab;
	<div>
		<MarkedPending set={props.set} />
		<h1>{`${props.label ?? 'tab'} ${tab} ` as string}</h1>
		<MarkedText set={props.set} name="head" />
		@try {
			<section>
				<MarkedText set={props.set} name="filter" />
				<MarkedText set={props.set} name="list" />
			</section>
		} @pending {
			<span id="fallback">{'fallback '}</span>
		}
		<MarkedText set={props.set} name="note" />
		<MemoText set={props.set} name="footer" />
		@if (props.menu) {
			@try {
				<nav>
					<MarkedText set={props.set} name="title" />
					<MemoText set={props.set} name="menu" />
				</nav>
			} @pending {
				<span>{'menu fallback '}</span>
			}
		}
	</div>
}

export interface TextPart {
	name: MarkedName | 'top' | 'bottom';
	memo?: boolean;
	parts?: TextPart[];
}

// A boundary around a list of texts and of other such boundaries.
export function TextGroup(props: { set: MarkedSetters; parts: TextPart[] }) @{
	@try {
		<div>
			@for (const part of props.parts; key part.name) {
				const Part: any = part.parts ? TextGroup : part.memo ? MemoText : MarkedText;
				<Part set={props.set} name={part.name} parts={part.parts} />
			}
		</div>
	} @pending {
		<span>{'group fallback '}</span>
	}
}

export function GroupedTexts(props: { set: MarkedSetters; parts: TextPart[] }) @{
	<div>
		<MarkedPending set={props.set} />
		<TextGroup set={props.set} parts={props.parts} />
		<MarkedText set={props.set} name="note" />
	</div>
}

function SlowRow(props: { version: number; work: () => void }) @{
	props.work();
	<li>{`row ${props.version} ` as string}</li>
}

export function SlowRows(props: {
	bind: (set: (version: number) => void) => void;
	work: () => void;
}) @{
	const [version, setVersion] = useState(1);
	props.bind(setVersion);
	<ul>
		@for (const row of [1, 2, 3]; key row) {
			<SlowRow version={version} work={props.work} />
		}
	</ul>
}

export interface DetailSetters extends NestedSetters {
	detail: (value: Text) => void;
}

function Detail(props: { detail: Text }) @{
	const shown = typeof props.detail === 'string' ? props.detail : use(props.detail);
	<p id="detail">{shown as string}</p>
}

// The panel asks for its new data once the transition is over.
export function DetailAfterTransition(props: { set: DetailSetters }) @{
	const [isPending, start] = useTransition();
	const [detail, setDetail] = useState<Text>('detail 1');
	props.set.start = start;
	props.set.detail = setDetail;
	<div>
		<span id="pending">{isPending ? 'pending' : 'idle'}</span>
		@try {
			<Detail detail={isPending ? 'detail 1' : detail} />
		} @pending {
			<span id="detail-fallback">{'detail fallback'}</span>
		}
		@try {
			<section>
				<NestedSummary set={props.set} />
				<NestedResults set={props.set} />
			</section>
		} @pending {
			<span id="fallback">{'fallback'}</span>
		}
	</div>
}
