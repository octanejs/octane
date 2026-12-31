import { Activity, memo, use, useState } from 'octane';

export type Setters = Record<
	'total' | 'key' | 'child' | 'page' | 'mode' | 'clicked',
	(value: any) => void
>;

interface Props {
	load: (key: string) => Promise<string>;
	set: Setters;
	/** What reads the key: `Orders`, `MemoOrders` or `Both`. */
	body?: any;
}

/** Asks for data as soon as it has a key, and comes before the panels. */
function Total(props: Props) @{
	const [key, setKey] = useState('');
	props.set.total = setKey;
	<b>{(key && (use(props.load(key)) as string)) as string}</b>
}

export function Orders(props: Props & { k: string }) @{
	<i>{(props.k + ':' + (use(props.load(props.k)) as string)) as string}</i>
}

export const MemoOrders = memo(Orders);

export function Both(props: Props & { k: string }) @{
	const first = use(props.load(props.k + '1')) as string;
	const second = use(props.load(props.k + '2')) as string;
	<i>{(props.k + ':' + first + '+' + second) as string}</i>
}

function Panel(props: Props) @{
	const [key, setKey] = useState('');
	props.set.key = setKey;
	const Body = props.body;
	@if (key) {
		<Body {...props} k={key} />
	}
}

/** The panel's key is a state of the panel. */
export function OwnKey(props: Props) @{
	props.set.page = useState('')[1];
	<>
		<button onClick={() => props.set.clicked('')}>{'go'}</button>
		@try {
			<main>
				<Total {...props} />
				<Panel {...props} />
			</main>
		} @pending {
			<p>{'wait'}</p>
		}
	</>
}

/** The panel's key comes from above the `@try`. */
export function PageKey(props: Props) @{
	const [key, setKey] = useState('');
	const Body = props.body;
	props.set.key = setKey;
	props.set.page = useState('')[1];
	@try {
		<main>
			<Total {...props} />
			@if (key) {
				<Body {...props} k={key} />
			}
		</main>
	} @pending {
		<p>{'wait'}</p>
	}
}

export function Hidden(props: Props) @{
	const [mode, setMode] = useState('hidden' as 'hidden' | 'visible');
	props.set.mode = setMode;
	<Activity {mode}>
		<main>
			<Total {...props} />
			<Panel {...props} />
		</main>
	</Activity>
}

export function HiddenPageKey(props: Props) @{
	const [mode, setMode] = useState('hidden' as 'hidden' | 'visible');
	const [key, setKey] = useState('');
	const Body = props.body;
	props.set.mode = setMode;
	props.set.key = setKey;
	<Activity {mode}>
		<main>
			<Total {...props} />
			@if (key) {
				<Body {...props} k={key} />
			}
		</main>
	</Activity>
}

function Child(props: Props) @{
	const [key, setKey] = useState('');
	props.set.child = setKey;
	<b>{(key && (use(props.load(key)) as string)) as string}</b>
}

function Parent(props: Props) @{
	const [key, setKey] = useState('');
	props.set.key = setKey;
	const value = key && (use(props.load(key)) as string);
	<>
		<i>{(key + ':' + value) as string}</i>
		<Child {...props} />
	</>
}

/** The component with the key asks for the data itself. */
export function OwnRequest(props: Props) @{
	@try {
		<main>
			<Total {...props} />
			<Parent {...props} />
		</main>
	} @pending {
		<p>{'wait'}</p>
	}
}

function Section(props: Props) @{
	@try {
		<Panel {...props} />
	} @pending {
		<p>{'wait inside'}</p>
	}
}

/** The panel has a `@try` of its own. */
export function Nested(props: Props) @{
	props.set.page = useState('')[1];
	@try {
		<main>
			<Total {...props} />
			<Section {...props} />
		</main>
	} @pending {
		<p>{'wait'}</p>
	}
}
