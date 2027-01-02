import { memo, use, useDeferredValue, useState, useTransition } from 'octane';

/** What a test uses to drive a page. */
export interface Remote {
	/** The setters of the page and its parts, by name. */
	set: any;
	/** The page's own `useTransition`. */
	start: (fn: () => void) => void;
	/** One promise per key, like a cache. */
	load: (key: string) => Promise<string>;
	/** Each row calls it when it renders. */
	work: () => void;
}

type TabProps = { tab: string; remote: Remote };

function Results(props: TabProps) @{
	<p>{(props.tab === 'first' ? 'first data' : use(props.remote.load(props.tab))) as string}</p>
}

function Count(props: { remote: Remote }) @{
	const [count, setCount] = useState(1);
	props.remote.set.count = setCount;
	<p>{`count ${count}` as string}</p>
}

/** Shows its title at once, and the whole page waits for its results. */
function Panel(props: TabProps) @{
	const title = useDeferredValue(props.tab, 'preview');
	<section>
		<h2>{title as string}</h2>
		<Results tab={props.tab} remote={props.remote} />
	</section>
}

export function PanelPage(props: { remote: Remote }) @{
	const [tab, setTab] = useState('first');
	const [open, setOpen] = useState(true);
	const [pending, start] = useTransition();
	Object.assign(props.remote.set, { tab: setTab, open: setOpen });
	props.remote.start = start;
	<main>
		<h1>{pending ? 'pending' : 'idle'}</h1>
		@if (open) {
			<Panel tab={tab} remote={props.remote} />
		}
		<Count remote={props.remote} />
	</main>
}

const Search = memo(function Search(props: TabProps) @{
	const query = useDeferredValue(props.tab);
	<section>
		<h2>{query as string}</h2>
		@try {
			<Results tab={query} remote={props.remote} />
		} @pending {
			<p>{'loading'}</p>
		}
	</section>
});

function Card(props: { id: string; remote: Remote }) @{
	const [key, setKey] = useState('none');
	props.remote.set[props.id] = setKey;
	const ready = key === 'none' || key === 'closed';
	<p>{(ready ? `card ${key}` : use(props.remote.load(key))) as string}</p>
}

function Row(props: { remote: Remote }) @{
	props.remote.work();
	<li />
}

const ROWS = [1, 2, 3, 4, 5, 6];

/** A search beside two cards. The whole page waits for the data of the left one, which has no `@try`. */
export function CardPage(props: { remote: Remote }) @{
	const [tab, setTab] = useState('first');
	const [pending, start] = useTransition();
	props.remote.set.tab = setTab;
	props.remote.start = start;
	<main>
		<h1>{pending ? 'pending' : 'idle'}</h1>
		<Search tab={tab} remote={props.remote} />
		<ul>
			@for (const row of ROWS; key row) {
				<Row remote={props.remote} />
			}
		</ul>
		<Card id="left" remote={props.remote} />
		@try {
			<div>
				<Count remote={props.remote} />
				<Card id="right" remote={props.remote} />
			</div>
		} @pending {
			<p>{'loading'}</p>
		}
	</main>
}

function Searches(props: { left: string; right: string; remote: Remote }) @{
	const left = useDeferredValue(props.left);
	const right = useDeferredValue(props.right);
	<>
		@try {
			<Results tab={left} remote={props.remote} />
		} @pending {
			<p>{'loading'}</p>
		}
		@try {
			<Results tab={right} remote={props.remote} />
		} @pending {
			<p>{'loading'}</p>
		}
	</>
}

/** Two searches in one component. The whole page waits for the data of the card, which has no `@try`. */
export function SearchesPage(props: { remote: Remote }) @{
	const [left, setLeft] = useState('first');
	const [right, setRight] = useState('first');
	Object.assign(props.remote.set, { left: setLeft, right: setRight });
	<main>
		<Searches left={left} right={right} remote={props.remote} />
		<Card id="card" remote={props.remote} />
	</main>
}

/** Its own state and its own `useTransition`. Its title comes from `root.render`. */
export function TitlePage(props: { title?: string; remote: Remote }) @{
	const [tab, setTab] = useState('first');
	const [pending, start] = useTransition();
	props.remote.set.tab = setTab;
	props.remote.start = start;
	<main>
		<h1>{pending ? 'pending' : 'idle'}</h1>
		<h2>{(props.title ?? 'old title') as string}</h2>
		<ul>
			@for (const row of ROWS; key row) {
				<Row remote={props.remote} />
			}
		</ul>
		@try {
			<Results tab={tab} remote={props.remote} />
		} @pending {
			<p>{'loading'}</p>
		}
	</main>
}
