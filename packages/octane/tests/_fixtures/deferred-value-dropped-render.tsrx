import { Activity, memo, use, useDeferredValue, useState, useTransition } from 'octane';

/** What a test uses to drive a page. */
export interface Remote {
	/** The setters of the page and its cards, by name. */
	set: any;
	/** One promise per key, like a cache. */
	load: (key: string) => Promise<string>;
	/** Each component calls it when it renders. */
	work: (name: string) => void;
}

const Card = memo(function Card(props: { id: string; remote: Remote }) @{
	const [key, set] = useState('');
	props.remote.set[props.id] = set;
	props.remote.work('card');
	<p>{(key === '' ? 'closed ' : `${use(props.remote.load(key))} `) as string}</p>
});

function Copy(props: { tab: string; remote: Remote }) @{
	const copy = useDeferredValue(props.tab);
	props.remote.work('copy');
	<h1>{`${props.tab} ${copy} ` as string}</h1>
}

/** A tab with a deferred copy, above two cards. */
export function Page(props: { remote: Remote }) @{
	const [tab, setTab] = useState('first');
	props.remote.set.tab = setTab;
	<main>
		<Copy tab={tab} remote={props.remote} />
		<Card id="left" remote={props.remote} />
		<Card id="right" remote={props.remote} />
	</main>
}

function Preview(props: { tab: string; remote: Remote }) @{
	const copy = useDeferredValue(props.tab, 'preview');
	props.remote.work('copy');
	<h1>{`${props.tab} ${copy} ` as string}</h1>
}

/**
 * Like `Page`, but the copy starts with a preview and can be hidden. The page
 * only rendered again and again with a `@try` somewhere on it.
 */
export function Hideable(props: { remote: Remote; mode: 'visible' | 'hidden' }) @{
	const [tab, setTab] = useState('first');
	const [mode, setMode] = useState(props.mode);
	props.remote.set.tab = setTab;
	props.remote.set.mode = setMode;
	<main>
		<Activity mode={mode}>
			<Preview tab={tab} remote={props.remote} />
		</Activity>
		<Card id="left" remote={props.remote} />
		<Card id="right" remote={props.remote} />
		@try {
			<i />
		} @pending {
			<b />
		}
	</main>
}

function Results(props: { tab: string; remote: Remote }) @{
	<p>
		{(props.tab === 'first' ? 'first data ' : `${use(props.remote.load(props.tab))} `) as string}
	</p>
}

const Search = memo(function Search(props: { tab: string; remote: Remote }) @{
	const copy = useDeferredValue(props.tab);
	props.remote.work('copy');
	<section>
		<h1>{`${props.tab} ${copy} ` as string}</h1>
		@try {
			<Results tab={copy} remote={props.remote} />
		} @pending {
			<b />
		}
	</section>
});

function Note(props: { remote: Remote }) @{
	const [note, setNote] = useState('empty');
	props.remote.set.note = setNote;
	props.remote.work('note');
	<p>{note as string}</p>
}

/** A tab whose results load for a deferred copy, with a note and a card beside them. */
export function Tabs(props: { remote: Remote }) @{
	const [tab, setTab] = useState('first');
	const [isPending, start] = useTransition();
	props.remote.set.tab = setTab;
	props.remote.set.start = start;
	<main>
		<Search tab={tab} remote={props.remote} />
		<i>{(isPending ? 'busy ' : '') as string}</i>
		<Note remote={props.remote} />
		<Card id="left" remote={props.remote} />
	</main>
}
