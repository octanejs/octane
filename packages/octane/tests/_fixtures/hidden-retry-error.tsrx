import { createContext, use, useEffect, useState, useTransition } from 'octane';

export interface Setters {
	list: (key: string) => void;
	orders: (key: string) => void;
	total: (key: string) => void;
	note: (key: string) => void;
	count: (key: string) => void;
	filter: (key: string) => void;
	page: (page: number) => void;
	reset: () => void;
	/** Runs an update as a transition of the page. */
	start: (update: () => void) => void;
}

interface Props {
	/** Returns the request for a key. */
	load: (key: string) => Promise<string>;
	log: string[];
	logRefs?: boolean;
	set: Setters;
}

function Orders(props: Props & { list: string }) @{
	const [key, setKey] = useState('');
	props.set.orders = setKey;
	useEffect(
		() => () => {
			props.log.push('orders closed');
		},
		[],
	);
	const shown = props.list + key;
	const [ref] = useState(() => (node: HTMLElement | null) => {
		props.log.push(node === null ? 'orders detached' : 'orders attached');
	});
	<b ref={props.logRefs ? ref : undefined}>
		{(shown === '' ? 'no orders' : use(props.load(shown))) as string}
	</b>
}

function Total(props: Props) @{
	const [key, setKey] = useState('');
	props.set.total = setKey;
	<i>{(key === '' ? 'no total' : use(props.load(key))) as string}</i>
}

interface CaughtProps extends Props {
	/** The inner @catch throws again, or waits for a request of its own. */
	inCatch?: 'throw' | 'wait';
	/** Another @try around the orders passes their error on, with or without a @pending. */
	nested?: 'catch' | 'pending';
	/** What the @catch of that one does. */
	inNested?: 'throw' | 'wait';
}

function Failed(props: CaughtProps & { error: unknown; reset?: () => void }) @{
	if (props.reset) props.set.reset = props.reset;
	const [request] = useState(() => (props.inCatch === 'wait' ? props.load('reason') : null));
	const message = (props.error as Error | undefined)?.message ?? 'no reason';
	if (props.inCatch === 'throw') throw new Error(message + ' again');
	const [ref] = useState(() => (node: HTMLElement | null) => {
		props.log.push(node === null ? 'error detached' : 'error attached');
	});
	<p ref={ref}>{(request === null ? message : use(request)) as string}</p>
}

/** The inner boundary catches its own error. */
export function CaughtInside(props: CaughtProps) @{
	const [list, setList] = useState('');
	props.set.list = setList;
	@try {
		<main>
			@try {
				@if (props.nested === 'catch') {
					@try {
						<Orders {...props} list={list} />
					} @catch (error) {
						<Failed {...props} inCatch={props.inNested ?? 'throw'} error={error} />
					}
				} @else if (props.nested === 'pending') {
					<section>
						@try {
							<Orders {...props} list={list} />
						} @pending {
							<p>{'Loading nested orders'}</p>
						} @catch (error) {
							<Failed {...props} inCatch={props.inNested ?? 'throw'} error={error} />
						}
						<Count {...props} />
					</section>
				} @else {
					<Orders {...props} list={list} />
				}
			} @pending {
				<p>{'Loading orders'}</p>
			} @catch (error, reset) {
				<Failed {...props} error={error} reset={reset} />
			}
			<Total {...props} />
		</main>
	} @pending {
		<p>{'Loading'}</p>
	} @catch (error) {
		<p>{(error as Error).message as string}</p>
	}
}

function Note(props: Props) @{
	const [key, setKey] = useState('');
	props.set.note = setKey;
	<i>{(key === '' ? 'no note' : use(props.load(key))) as string}</i>
}

function Count(props: Props) @{
	const [key, setKey] = useState('');
	props.set.count = setKey;
	<i>{(key === '' ? 'no count' : use(props.load(key))) as string}</i>
}

const Filter = createContext('');

function Filtered(props: Props & { list: string }) @{
	const filter = use(Filter);
	<Rows {...props} list={filter + props.list} />
}

/** Has no hooks. */
function Rows(props: Props & { list: string }) @{
	<section>
		<Note {...props} />
		<Orders {...props} />
	</section>
}

/** A component of its own holds the inner boundary, so a retry of the outer one renders it anew. */
function Panel(props: CaughtProps) @{
	const [list, setList] = useState('');
	props.set.list = setList;
	@try {
		<Filtered {...props} list={list} />
	} @pending {
		<p>{'Loading orders'}</p>
	} @catch (error) {
		<Failed {...props} error={error} />
	}
}

interface InPanelProps extends CaughtProps {
	/** A third boundary sits between the two. */
	middle?: boolean;
	onClick?: () => void;
}

function Middle(props: InPanelProps) @{
	@try {
		<section>
			<Panel {...props} />
			<Count {...props} />
		</section>
	} @pending {
		<p>{'Loading panel'}</p>
	}
}

/** A click leaves the page around it as it is. */
function Clicks(props: { onClick: (() => void) | undefined }) @{
	const [clicks, setClicks] = useState(0);
	<button
		onClick={() => {
			setClicks((count) => count + 1);
			props.onClick?.();
		}}
	>
		{('clicks ' + clicks) as string}
	</button>
}

export function CaughtInPanel(props: InPanelProps) @{
	const [filter, setFilter] = useState('');
	props.set.filter = setFilter;
	<div>
		<Clicks onClick={props.onClick} />
		<Filter value={filter}>
			@try {
				<main>
					@if (props.middle) {
						<Middle {...props} />
					} @else {
						<Panel {...props} />
					}
					<Total {...props} />
				</main>
			} @pending {
				<p>{'Loading'}</p>
			}
		</Filter>
	</div>
}

/** Another boundary around it all, which a transition can keep on screen. */
export function InsideTransition(props: CaughtProps) @{
	const [isPending, start] = useTransition();
	const [page, setPage] = useState(1);
	props.set.page = setPage;
	props.set.start = (update) =>
		start(() => {
			setPage(2);
			update();
		});
	<div>
		<p>{((isPending ? 'next after ' : 'page ') + page) as string}</p>
		@try {
			<section>
				<CaughtInside {...props} />
				<Note {...props} />
			</section>
		} @pending {
			<p>{'Loading page'}</p>
		}
	</div>
}

/** The inner boundary leaves its error to the outer one. */
export function CaughtOutside(props: Props & { totalFirst?: boolean }) @{
	@try {
		<main>
			@if (props.totalFirst) {
				<Total {...props} />
			}
			@try {
				<Orders {...props} list="" />
			} @pending {
				<p>{'Loading orders'}</p>
			}
			@if (!props.totalFirst) {
				<Total {...props} />
			}
		</main>
	} @pending {
		<p>{'Loading'}</p>
	} @catch (error) {
		<p>{(error as Error).message as string}</p>
	}
}

/** Nothing catches the error, which can pass a boundary that shows its content. */
export function NotCaught(props: Props & { nested?: boolean }) @{
	@try {
		<main>
			@if (props.nested) {
				@try {
					<Uncaught {...props} />
				} @pending {
					<p>{'Loading section'}</p>
				}
			} @else {
				<Uncaught {...props} />
			}
			<Total {...props} />
		</main>
	} @pending {
		<p>{'Loading'}</p>
	}
}

function Uncaught(props: Props) @{
	@try {
		<Orders {...props} list="" />
	} @pending {
		<p>{'Loading orders'}</p>
	}
}

function Broken(props: { error: unknown }) @{
	if (props.error !== null) throw props.error;
	<b>{'works'}</b>
}

/** The inner boundary passes an error of the first render on. */
export function PassedOn(props: { error: unknown }) @{
	@try {
		<main>
			@try {
				<Broken error={props.error} />
			} @pending {
				<p>{'Loading'}</p>
			}
		</main>
	} @catch (error) {
		<p>{(error as Error).message as string}</p>
	}
}
