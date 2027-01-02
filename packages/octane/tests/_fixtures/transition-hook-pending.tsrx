import { Activity, memo, use, useDeferredValue, useState, useTransition } from 'octane';

export type Start = (fn: () => void | Promise<unknown>) => void;

export function PendingPair(props: { bind: (first: Start, second: Start) => void }) @{
	const [first, startFirst] = useTransition();
	const [second, startSecond] = useTransition();
	props.bind(startFirst, startSecond);
	<span>{String(first) + ':' + String(second)}</span>
}

export type SearchControls = {
	setQuery(query: string): void;
	setNote(note: string): void;
	setCount(count: number): void;
	setHidden(hidden: boolean): void;
	startPage: Start;
	startOther: Start;
	startCount: Start;
};

type SearchProps = {
	controls: SearchControls;
	load(query: string): Promise<string>;
};

function Results(props: { query: string; load: SearchProps['load'] }) @{
	const results = props.query === 'a' ? 'results a' : (use(props.load(props.query)) as string);
	<li>{results as string}</li>
}

function Search(props: { query: string; load: SearchProps['load'] }) @{
	const query = useDeferredValue(props.query);
	<ul>
		@try {
			<Results query={query} load={props.load} />
		} @pending {
			<li>{'loading'}</li>
		}
	</ul>
}

function Count(props: { controls: SearchControls }) @{
	const [count, setCount] = useState(1);
	const [pending, start] = useTransition();
	props.controls.setCount = setCount;
	props.controls.startCount = start;
	if (count < 0) throw new Error('bad count');
	<p>{`count ${count}${pending ? ' pending' : ''}` as string}</p>
}

/** The search and the count below one component whose hooks start the transitions. */
export function SearchPage(props: SearchProps) @{
	const [query, setQuery] = useState('a');
	const [note, setNote] = useState('note');
	const [pending, start] = useTransition();
	const [other, startOther] = useTransition();
	Object.assign(props.controls, { setQuery, setNote, startPage: start, startOther });
	<main>
		<h1>{`${note}${pending ? ' pending' : ''}${other ? ' other' : ''}` as string}</h1>
		<Search query={query} load={props.load} />
		@try {
			<Count controls={props.controls} />
		} @catch (_error) {
			<p>{'count failed'}</p>
		}
	</main>
}

const MemoSearch = memo(Search);

/** The same with a `memo` search, which only a change of its own props has to reach, and which can be hidden. */
export function MemoSearchPage(props: SearchProps) @{
	const [query, setQuery] = useState('a');
	const [note, setNote] = useState('note');
	const [hidden, setHidden] = useState(false);
	const [pending, start] = useTransition();
	Object.assign(props.controls, { setQuery, setNote, setHidden, startPage: start });
	<main>
		<h1>{`${note}${pending ? ' pending' : ''}` as string}</h1>
		<Activity mode={hidden ? 'hidden' : 'visible'}>
			<MemoSearch query={query} load={props.load} />
		</Activity>
		<Count controls={props.controls} />
	</main>
}

const MemoButton = memo(function SaveButton(props: { controls: SearchControls }) @{
	const [pending, start] = useTransition();
	props.controls.startPage = start;
	<button>{pending ? 'saving' : 'save'}</button>
});

/** The state and its data are in the page, the hook that changes them in a `memo` child. */
export function ButtonPage(props: SearchProps) @{
	const [query, setQuery] = useState('a');
	props.controls.setQuery = setQuery;
	<main>
		<MemoButton controls={props.controls} />
		@try {
			<Results query={query} load={props.load} />
		} @pending {
			<li>{'loading'}</li>
		}
	</main>
}

type RowProps = { index: number; pending: boolean; render(index: number, pending: boolean): void };

function SlowRow(props: RowProps) @{
	props.render(props.index, props.pending);
	<li>{props.pending ? '-' : '+'}</li>
}

const ROWS = Array.from({ length: 30 }, (_, index) => index);

/** Every row shows whether the page is pending, so that alone takes several slices. */
export function SlowPage(props: { controls: SearchControls; render: RowProps['render'] }) @{
	const [pending, start] = useTransition();
	props.controls.startPage = start;
	<main>
		<h1>{pending ? 'pending' : 'idle'}</h1>
		<Count controls={props.controls} />
		@for (const index of ROWS; key index) {
			<SlowRow index={index} pending={pending} render={props.render} />
		}
	</main>
}

function Dialog(props: { bind: (start: Start) => void }) @{
	const [, start] = useTransition();
	props.bind(start);
	<dialog>Save?</dialog>
}

export function PageWithDialog(props: {
	bindStart: (start: Start) => void;
	bind: (setOpen: (open: boolean) => void, setResult: (result: string) => void) => void;
}) @{
	const [open, setOpen] = useState(true);
	const [result, setResult] = useState('none');
	const [pending] = useTransition();
	props.bind(setOpen, setResult);
	<main>
		@if (open) {
			<Dialog bind={props.bindStart} />
		}
		<p>{result + ':' + String(pending)}</p>
	</main>
}
