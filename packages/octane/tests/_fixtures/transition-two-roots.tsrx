import { use, useLayoutEffect, useState, useSyncExternalStore, useTransition } from 'octane';
import { createScope } from 'octane/signals';

/** What a test uses to drive both roots. The keys are the names of the roots. */
export interface Page {
	setState: Record<string, (label: string) => void>;
	start: Record<string, (fn: () => void) => void>;
	/** One promise per key, like a cache. */
	load: (key: string) => Promise<string>;
	/** Each row calls it when it renders. */
	work: (name: string, label: string) => void;
}

export interface PartProps {
	name: string;
	page: Page;
	/** Set by `root.render`. Without it the part shows its own state. */
	label?: string;
}

interface LabelProps {
	name: string;
	label: string;
	page: Page;
}

function Data(props: LabelProps) @{
	const ready = props.label === 'old';
	<b>{(ready ? 'no data' : use(props.page.load(`${props.name} ${props.label}`))) as string}</b>
}

function Row(props: LabelProps) @{
	props.page.work(props.name, props.label);
	<li />
}

/** A root with a label, an indicator, slow rows and the data of its label. */
export function Part(props: PartProps) @{
	const [state, setState] = useState('old');
	const [pending, start] = useTransition();
	const label = props.label ?? state;
	props.page.setState[props.name] = setState;
	props.page.start[props.name] = start;
	<main>
		<h1>{label as string}</h1>
		<p>{pending ? 'pending' : 'idle'}</p>
		<ul>
			@for (const row of [1, 2, 3]; key row) {
				<Row name={props.name} label={label} page={props.page} />
			}
		</ul>
		@try {
			<Data name={props.name} label={label} page={props.page} />
		} @pending {
			<b>{'loading'}</b>
		}
	</main>
}

/** A root with two boundaries: one waits for the props, one for the state. */
export function TwoWaits(props: PartProps) @{
	const [state, setState] = useState('old');
	const [pending, start] = useTransition();
	props.page.setState[props.name] = setState;
	props.page.start[props.name] = start;
	<main>
		<h1>{`${props.label} and ${state}` as string}</h1>
		<p>{pending ? 'pending' : 'idle'}</p>
		@try {
			<Data name="props" label={props.label!} page={props.page} />
		} @pending {
			<b>{'loading'}</b>
		}
		@try {
			<Data name="state" label={state} page={props.page} />
		} @pending {
			<b>{'loading'}</b>
		}
	</main>
}

/** A signal that the pages read. */
export function createShared$<T>(key: string, initial: T) {
	const scope = createScope({ scopeKey: key });
	const value$ = scope.signal$('value', initial);
	return { scope, value$, set: (value: T) => scope.set(value$, value) };
}

type Shared<T> = ReturnType<typeof createShared$<T>>;

/** Like `Part`, with a signal that both roots read. */
export function SignalPart(props: PartProps & { shared: Shared<string> }) @{
	<section>
		<i>{props.shared.scope.get(props.shared.value$) as string}</i>
		<Part name={props.name} page={props.page} label={props.label} />
	</section>
}

export interface Store {
	subscribe: (listener: () => void) => () => void;
	get: () => string;
}

function StoreText(props: { store: Store }) @{
	const value = useSyncExternalStore(props.store.subscribe, props.store.get);
	<i>{value as string}</i>
}

/** Like `Part`, with a store that it reads twice. The second reader is new with the new label. */
export function StorePart(props: PartProps & { store: Store }) @{
	<section>
		<StoreText store={props.store} />
		<Part name={props.name} page={props.page} label={props.label} />
		@if (props.label === 'new') {
			<StoreText store={props.store} />
		}
	</section>
}

/** One root with a counter. Each count runs `effect` in a layout effect. */
export function LayoutPart(props: PartProps & { visible: Shared<boolean>; effect: () => void }) @{
	const [label, setLabel] = useState('old');
	const [count, setCount] = useState(0);
	const [pending, start] = useTransition();
	const visible = props.visible.scope.get(props.visible.value$);
	props.page.setState[props.name] = setLabel;
	props.page.setState.count = () => setCount((value) => value + 1);
	props.page.start[props.name] = start;
	useLayoutEffect(() => {
		if (count > 0) props.effect();
	}, [count]);
	<main>
		<h1>{`${label} ${count}` as string}</h1>
		<p>{pending ? 'pending' : 'idle'}</p>
		@try {
			@if (visible) {
				<Data name={props.name} label={label} page={props.page} />
			} @else {
				<b>{'hidden'}</b>
			}
		} @pending {
			<b>{'loading'}</b>
		}
	</main>
}
