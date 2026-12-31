import { Activity, memo, use, useEffect, useState, useTransition } from 'octane';

/** What a test uses to drive a page. */
export interface Remote {
	/** The setters of the components on the page, by name. */
	set: any;
	/** One promise per key, like a cache. */
	load: (key: string) => Promise<string>;
	/** If set, each card calls it in an effect after it has rendered. */
	onShow?: (id: string) => void;
}

type PageProps = { title?: string | undefined; remote: Remote };

function Shown(props: { id: string; remote: Remote }) @{
	useEffect(() => props.remote.onShow?.(props.id));
}

const Card = memo(function Card(props: { id: string; label?: string; remote: Remote }) @{
	const [key, set] = useState('');
	props.remote.set[props.id] = set;
	<p>
		{(key === '' ? 'closed ' : `${use(props.remote.load(key))} `) as string}
		{props.label}
		@if (props.remote.onShow) {
			<Shown id={props.id} remote={props.remote} />
		}
	</p>
});

const Count = memo(function Count(props: { remote: Remote }) @{
	const [count, setCount] = useState(0);
	props.remote.set.count = setCount;
	<b>{`${count} ` as string}</b>
});

export function Page(props: PageProps) @{
	const [note, setNote] = useState('');
	props.remote.set.note = setNote;
	<main>
		<h1>{`${props.title} ${note}` as string}</h1>
		<Card id="left" remote={props.remote} />
		<Card id="right" remote={props.remote} />
		<Count remote={props.remote} />
	</main>
}

export function PageWithFallback(props: PageProps) @{
	const [note, setNote] = useState('');
	props.remote.set.note = setNote;
	<main>
		<h1>{`${props.title} ${note}` as string}</h1>
		<Card id="left" remote={props.remote} />
		@try {
			<Card id="right" remote={props.remote} />
		} @pending {
			<p>{'loading '}</p>
		}
	</main>
}

const IDS = ['left', 'right'];

export function List(props: PageProps) @{
	<main>
		<h1>{`${props.title} ` as string}</h1>
		@for (const id of IDS; key id) {
			<Card id={id} remote={props.remote} />
		}
		<Count remote={props.remote} />
	</main>
}

/** Loads data itself, around a list and a counter. */
export function Around(props: PageProps) @{
	const [key, set] = useState('');
	props.remote.set.left = set;
	<main>
		{(key === '' ? 'closed ' : `${use(props.remote.load(key))} `) as string}
		@for (const id of ['right']; key id) {
			<Card id={id} remote={props.remote} />
		}
		<Count remote={props.remote} />
	</main>
}

const Section = memo(function Section(props: { remote: Remote }) @{
	const [open, setOpen] = useState(true);
	props.remote.set.open = setOpen;
	<section>
		@if (open) {
			<Card id="left" remote={props.remote} />
		}
	</section>
});

export function Removable(props: PageProps) @{
	<main>
		<Section remote={props.remote} />
		<Count remote={props.remote} />
	</main>
}

function Detail(props: { name: string; remote: Remote }) @{
	<p>{`${use(props.remote.load(props.name))} ` as string}</p>
}

// Calls no hooks, so it renders as a part of the component around it.
function Frame(props: { name: string; remote: Remote }) @{
	<div>
		<Detail name={props.name} remote={props.remote} />
	</div>
}

const Details = memo(function Details(props: { remote: Remote }) @{
	const [name, set] = useState('');
	props.remote.set.name = set;
	<section>
		@if (name !== '') {
			<Frame name={name as string} remote={props.remote} />
		}
	</section>
});

export function Openable(props: PageProps) @{
	<main>
		<Details remote={props.remote} />
		<Count remote={props.remote} />
	</main>
}

export function WithFallback(props: PageProps & { last?: boolean }) @{
	<main>
		@if (!props.last) {
			<Card id="left" remote={props.remote} />
		}
		@try {
			<Card id="right" remote={props.remote} />
		} @pending {
			<p>{'loading '}</p>
		}
		@if (props.last) {
			<Card id="left" remote={props.remote} />
		}
	</main>
}

function Group(props: PageProps & { id: string }) @{
	const [count, setCount] = useState(0);
	props.remote.set[`${props.id} count`] = setCount;
	<li>
		{`${count} ` as string}
		<Card id={props.id} label={`(${props.title}) `} remote={props.remote} />
	</li>
}

export function Groups(props: PageProps) @{
	<ul>
		@for (const id of IDS; key id) {
			<Group id={id} title={props.title} remote={props.remote} />
		}
	</ul>
}

function Link(props: { ids: string[]; remote: Remote }) @{
	const [pending, start] = useTransition();
	props.remote.set.navigate = start;
	<li>
		{(pending ? 'opening ' : '') as string}
		@for (const id of props.ids; key id) {
			<Card id={id} remote={props.remote} />
		}
	</li>
}

const LINKS = [['left'], ['right']];

export function Links(props: PageProps) @{
	<ul>
		{`${props.title} ` as string}
		@for (const ids of LINKS; key ids[0]) {
			<Link ids={ids} remote={props.remote} />
		}
	</ul>
}

const Order = memo(function Order(props: { remote: Remote }) @{
	const [name, set] = useState('');
	props.remote.set.order = set;
	<ul>
		@if (name !== '') {
			<>
				<Detail name={`head ${name}`} remote={props.remote} />
				<Detail name={`lines ${name}`} remote={props.remote} />
			</>
		}
	</ul>
});

/** A closed tab with a counter, a card and an order in it, and a card next to it. */
export function Tab(props: PageProps) @{
	const [open, setOpen] = useState(false);
	props.remote.set.open = setOpen;
	<main>
		<Activity mode={open ? 'visible' : 'hidden'}>
			<Count remote={props.remote} />
			<Card id="left" remote={props.remote} />
			<Order remote={props.remote} />
		</Activity>
		<Card id="right" remote={props.remote} />
	</main>
}
