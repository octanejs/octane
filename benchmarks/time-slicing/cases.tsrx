import { Activity, memo, use, useRef, useState, useTransition } from 'octane';

export type BindListControls = (controls: {
	startLabel: (label: string) => void;
	setUrgent: (value: string) => void;
	openPending?: (promise: Promise<string>) => void;
}) => void;

interface RowProps {
	id: number;
	label: string;
	onRow: (id: number, label: string) => void;
}

function Row(props: RowProps) @{
	props.onRow(props.id, props.label);
	<li data-id={String(props.id)}>{`${props.label}:${props.id}`}</li>
}

const MemoRows = memo(function MemoRows(props: {
	count: number;
	label: string;
	onRow: (id: number, label: string) => void;
}) @{
	const items =
		props.label === 'init'
			? []
			: Array.from({ length: props.count }, (_, id) => ({ id, label: props.label }));
	<ul id="rows">
		@for (const item of items; key item.id) {
			<Row id={item.id} label={item.label} onRow={props.onRow} />
		}
	</ul>
});

const MemoHiddenRows = memo(function MemoHiddenRows(props: {
	count: number;
	label: string;
	onRow: (id: number, label: string) => void;
}) @{
	const items =
		props.label === 'init'
			? []
			: Array.from({ length: props.count }, (_, id) => ({ id, label: props.label }));
	<ul id="rows">
		<Activity mode="hidden">
			@for (const item of items; key item.id) {
				<Row id={item.id} label={item.label} onRow={props.onRow} />
			}
		</Activity>
	</ul>
});

export function ListTransitionBench(props: {
	count: number;
	onRow: (id: number, label: string) => void;
	bind: BindListControls;
}) @{
	const [isPending, start] = useTransition();
	const [urgent, setUrgent] = useState('u0');
	const [label, setLabel] = useState('init');

	props.bind({
		startLabel: (next: string) => start(() => setLabel(next)),
		setUrgent,
	});

	<section>
		<span id="urgent">{urgent as string}</span>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="label">{label as string}</span>
		<MemoRows count={props.count} label={label} onRow={props.onRow} />
	</section>
}

export function SuspenseTransitionBench(props: {
	count: number;
	onRow: (id: number, label: string) => void;
	bind: BindListControls;
}) @{
	const [isPending, start] = useTransition();
	const [urgent, setUrgent] = useState('u0');
	const [label, setLabel] = useState('init');

	props.bind({
		startLabel: (next: string) => start(() => setLabel(next)),
		setUrgent,
	});

	<section>
		<span id="urgent">{urgent as string}</span>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="label">{label as string}</span>
		@try {
			<MemoRows count={props.count} label={label} onRow={props.onRow} />
		} @pending {
			<span id="fallback">{'loading'}</span>
		}
	</section>
}

export function ActivityPrerenderBench(props: {
	count: number;
	onRow: (id: number, label: string) => void;
	bind: BindListControls;
}) @{
	const [isPending, start] = useTransition();
	const [urgent, setUrgent] = useState('u0');
	const [label, setLabel] = useState('init');

	props.bind({
		startLabel: (next: string) => start(() => setLabel(next)),
		setUrgent,
	});

	<section>
		<span id="urgent">{urgent as string}</span>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="label">{label as string}</span>
		<MemoHiddenRows count={props.count} label={label} onRow={props.onRow} />
	</section>
}

const MemoRevealRows = memo(function MemoRevealRows(props: {
	count: number;
	resource: Promise<string> | null;
	onRow: (id: number, label: string) => void;
}) @{
	const label = props.resource ? use(props.resource) : 'init';
	const items =
		label === 'init' ? [] : Array.from({ length: props.count }, (_, id) => ({ id, label }));
	<div>
		<span id="label">{label as string}</span>
		<ul id="rows">
			@for (const item of items; key item.id) {
				<Row id={item.id} label={item.label} onRow={props.onRow} />
			}
		</ul>
	</div>
});

export function SuspenseRevealBench(props: {
	count: number;
	onRow: (id: number, label: string) => void;
	bind: BindListControls;
}) @{
	const [isPending, start] = useTransition();
	const [urgent, setUrgent] = useState('u0');
	const [resource, setResource] = useState<Promise<string> | null>(null);

	props.bind({
		startLabel: (next: string) => start(() => setResource(Promise.resolve(next))),
		openPending: (promise: Promise<string>) => {
			setResource(promise);
		},
		setUrgent,
	});

	<section>
		<span id="urgent">{urgent as string}</span>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		@try {
			<MemoRevealRows count={props.count} resource={resource} onRow={props.onRow} />
		} @pending {
			<span id="fallback">{'loading'}</span>
		}
	</section>
}

export type BindMixedListControls = (controls: {
	startLabel: (label: string) => void;
	setUrgent: (value: string) => void;
}) => void;

const MemoSiblingRow = memo(function MemoSiblingRow(props: {
	id: number;
	bindUrgent?: ((setUrgent: (value: string) => void) => void) | undefined;
}) @{
	const [urgent, setUrgent] = useState('m0');
	if (props.bindUrgent !== undefined) props.bindUrgent(setUrgent);
	<li data-memo-id={String(props.id)} id={props.id === 0 ? 'mixed-urgent' : undefined}>
		{props.id === 0 ? (urgent as string) : `m:${props.id}`}
	</li>
});

const UpdatingSiblingRow = memo(function UpdatingSiblingRow(props: {
	id: number;
	label: string;
	onRow: (id: number, label: string) => void;
}) @{
	props.onRow(props.id, props.label);
	<li data-update-id={String(props.id)}>{`${props.label}:${props.id}`}</li>
});

export function MixedListBench(props: {
	count: number;
	onRow: (id: number, label: string) => void;
	bind: BindMixedListControls;
}) @{
	const [isPending, start] = useTransition();
	const [label, setLabel] = useState('init');
	const urgentSetterRef = useRef<((value: string) => void) | null>(null);
	const bindFirstUrgent = useRef((setter: (value: string) => void) => {
		urgentSetterRef.current = setter;
	}).current;
	const items = Array.from({ length: props.count * 2 }, (_, idx) =>
		idx < props.count
			? { key: `m:${idx}`, id: idx, updating: false }
			: { key: `u:${idx - props.count}`, id: idx - props.count, updating: true },
	);

	props.bind({
		startLabel: (next: string) => start(() => setLabel(next)),
		setUrgent: (value: string) => urgentSetterRef.current?.(value),
	});

	<section>
		<span id="status">{isPending ? 'pending' : 'idle'}</span>
		<span id="label">{label as string}</span>
		<ul id="mixed-rows">
			@for (const item of items; key item.key) {
				@if (item.updating) {
					<UpdatingSiblingRow id={item.id} label={label} onRow={props.onRow} />
				} @else {
					<MemoSiblingRow id={item.id} bindUrgent={item.id === 0 ? bindFirstUrgent : undefined} />
				}
			}
		</ul>
	</section>
}
