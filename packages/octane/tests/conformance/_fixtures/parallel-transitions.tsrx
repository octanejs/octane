import {
	ViewTransition,
	use,
	useDeferredValue,
	useOptimistic,
	useState,
	useTransition,
} from 'octane';

export interface TextCache {
	read(key: string): Promise<string>;
}

interface CounterProps {
	name: string;
	cache: TextCache;
}

function AsyncText(props: { cache: TextCache; text: string }) @{
	const text = use(props.cache.read(props.text));
	<span class="text">{text}</span>
}

// One transition per counter: each click increments its own queue inside its
// own startTransition, and renders text that suspends until the test resolves it.
function Counter(props: CounterProps) @{
	const [n, setN] = useState(0);
	const [optimistic, setOptimistic] = useOptimistic(String(n), (_: string, next: string) => next);
	const [isPending, start] = useTransition();
	<div class={props.name}>
		<button
			class="go"
			onClick={() =>
				start(() => {
					setOptimistic('saving');
					setN((x) => x + 1);
				})
			}
		>
			{'go'}
		</button>
		<span class="pending">{isPending ? 'pending' : 'idle'}</span>
		<span class="optimistic">{optimistic}</span>
		<AsyncText cache={props.cache} text={`${props.name}: ${n}`} />
	</div>
}

export function SeparateBoundaries(props: { cache: TextCache }) @{
	<main>
		@try {
			<Counter name="a" cache={props.cache} />
		} @pending {
			<span class="fallback-a">{'loading a'}</span>
		}
		@try {
			<Counter name="b" cache={props.cache} />
		} @pending {
			<span class="fallback-b">{'loading b'}</span>
		}
	</main>
}

export function SharedBoundary(props: { cache: TextCache }) @{
	<main>
		@try {
			<>
				<Counter name="a" cache={props.cache} />
				<Counter name="b" cache={props.cache} />
			</>
		} @pending {
			<span class="fallback">{'loading'}</span>
		}
	</main>
}

export function ThreeCounters(props: { cache: TextCache }) @{
	<main>
		@try {
			<>
				<Counter name="a" cache={props.cache} />
				<Counter name="b" cache={props.cache} />
				<Counter name="c" cache={props.cache} />
			</>
		} @pending {
			<span class="fallback">{'loading'}</span>
		}
	</main>
}

export function ViewTransitionBoundaries(props: { cache: TextCache }) @{
	<main>
		<ViewTransition>
			<section>
				@try {
					<Counter name="a" cache={props.cache} />
				} @pending {
					<span class="fallback-a">{'loading a'}</span>
				}
			</section>
		</ViewTransition>
		<ViewTransition>
			<section>
				@try {
					<Counter name="b" cache={props.cache} />
				} @pending {
					<span class="fallback-b">{'loading b'}</span>
				}
			</section>
		</ViewTransition>
	</main>
}

// A boundary whose content comes from root props: `root.render` in a transition
// folds no hook work, so its hold has no batch.
export function PropAndCounter(props: { cache: TextCache; text: string }) @{
	<main>
		@try {
			<div class="u">
				<AsyncText cache={props.cache} text={props.text} />
			</div>
		} @pending {
			<span class="fallback-u">{'loading u'}</span>
		}
		@try {
			<Counter name="b" cache={props.cache} />
		} @pending {
			<span class="fallback-b">{'loading b'}</span>
		}
	</main>
}

// ReactDeferredValue-test.js: the initial value and the deferred final value
// each suspend on a sibling, under a root with no Suspense boundary.
export function DeferredSiblings(props: { cache: TextCache }) @{
	const text = useDeferredValue('Final', 'Loading...');
	<>
		<AsyncText cache={props.cache} text={text} />{' '}
		<AsyncText cache={props.cache} text={`Sibling: ${text}`} />
	</>
}

export interface ValuesControls {
	set: Record<'state' | 'other' | 'query' | 'note' | 'hidden', (value: string) => void>;
	startA(fn: () => void): void;
	startB(fn: () => void): void;
}

interface ValuesProps {
	cache: TextCache;
	controls: ValuesControls;
	root: string;
}

function Value(props: { cache: TextCache; text: string }) @{
	const [, value] = props.text.split(' ');
	<i>{(value === '0' ? props.text : use(props.cache.read(props.text))) as string}</i>
}

function BoundaryValue(props: { cache: TextCache; text: string }) @{
	@try {
		<Value {...props} />
	} @pending {
		<i class="fallback">{'loading'}</i>
	}
}

function StateValue(props: {
	name: 'state' | 'other';
	cache: TextCache;
	controls: ValuesControls;
}) @{
	const [value, setValue] = useState('0');
	props.controls.set[props.name] = setValue;
	<Value cache={props.cache} text={`${props.name} ${value}`} />
}

function useValues(controls: ValuesControls) {
	const [query, setQuery] = useState('0');
	const [note, setNote] = useState('note');
	const [hidden, setHidden] = useState('');
	const [a, startA] = useTransition();
	const [b, startB] = useTransition();
	Object.assign(controls.set, { query: setQuery, note: setNote, hidden: setHidden });
	Object.assign(controls, { startA, startB });
	return { query, hidden, text: `${note}${a ? ' A' : ''}${b ? ' B' : ''}` };
}

function SharedValues(props: ValuesProps & { query: string; hidden: string }) @{
	const query = useDeferredValue(props.query);
	@try {
		<>
			<Value cache={props.cache} text={`root ${props.root}`} />
			<Value cache={props.cache} text={`query ${query}`} />
			@if (props.hidden !== 'other') {
				<StateValue name="other" cache={props.cache} controls={props.controls} />
			}
			@if (props.hidden !== 'state') {
				<StateValue name="state" cache={props.cache} controls={props.controls} />
			}
		</>
	} @pending {
		<i class="fallback">{'loading'}</i>
	}
}

/** One boundary that waits for a root prop, a deferred value and the states of two components. */
export function ValuesPage(props: ValuesProps) @{
	const { query, hidden, text } = useValues(props.controls);
	<main>
		<i>{text as string}</i>
		<SharedValues {...props} query={query} hidden={hidden} />
	</main>
}

/** The deferred value and the root prop, each in a boundary of its own. */
export function SeparateValuesPage(props: ValuesProps) @{
	const { query: latest, hidden, text } = useValues(props.controls);
	const query = useDeferredValue(latest);
	<main>
		<i>{text as string}</i>
		<BoundaryValue cache={props.cache} text={`query ${query}`} />
		@if (hidden !== 'root') {
			<BoundaryValue cache={props.cache} text={`root ${props.root}`} />
		}
	</main>
}
