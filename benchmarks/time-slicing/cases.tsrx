import { Activity, memo, useState, useTransition } from 'octane';

export type BindListControls = (controls: {
	startLabel: (label: string) => void;
	setUrgent: (value: string) => void;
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
