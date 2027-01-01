import {
	Activity,
	ErrorBoundary,
	memo,
	use,
	useEffect,
	useLayoutEffect,
	useState,
	useTransition,
} from 'octane';

export interface PageProps {
	/** What is around the part. */
	kind:
		| 'only @catch'
		| 'own @pending'
		| 'behind a memo'
		| 'two @catch'
		| 'ErrorBoundary'
		| 'beside another part'
		| '@catch that fails';
	/** Nothing around the part has a @pending. */
	alone?: boolean;
	/** The data of the fallback. */
	data: Promise<string>;
	log: string[];
	set: Setters;
}

export interface Setters {
	/** The part fails on 'bad', and waits for a promise. */
	part: (state: string | Promise<string>) => void;
	click: () => void;
	/** Start an action of the part. */
	save: (action: () => Promise<void>) => void;
	name: (name: string) => void;
	/** This is next to the part, and waits for a promise. */
	other: (state: string | Promise<string>) => void;
	/** The same, inside a @pending with the part. */
	near: (state: string | Promise<string>) => void;
	reset: () => void;
	/** The part fails for a reason outside of the page. */
	outage?: boolean;
	/** This one fails as soon as the part is hidden or its state changes. */
	broken?: 'effect' | 'cleanup' | 'late cleanup' | undefined;
	/** Show another page. */
	leave: () => void;
}

function useLog(log: string[], name: string) {
	useLayoutEffect(() => {
		log.push(name + ' laid out');
		return () => {
			log.push(name + ' hidden');
		};
	}, []);
	useEffect(() => {
		log.push(name + ' connected');
		return () => {
			log.push(name + ' gone');
		};
	}, []);
}

function Part(props: PageProps & { name: string }) @{
	const [state, setState] = useState<string | Promise<string>>('ready');
	const [clicks, setClicks] = useState(0);
	const [, save] = useTransition();
	props.set.part = setState;
	props.set.click = () => setClicks((count) => count + 1);
	props.set.save = save;
	useLog(props.log, 'part');
	useLayoutEffect(() => {
		if (props.set.broken === 'effect') throw new Error('effect failed');
		return () => {
			if (props.set.broken === 'cleanup') throw new Error('cleanup failed');
		};
	}, [state]);
	useEffect(
		() => () => {
			if (props.set.broken === 'late cleanup') throw new Error('cleanup failed');
		},
		[],
	);
	if (state === 'bad' || props.name === 'bad' || props.set.outage) throw new Error('part failed');
	const text = typeof state === 'string' ? state : use(state);
	const [ref] = useState(() => (node: HTMLElement | null) => {
		props.log.push(node === null ? 'part detached' : 'part attached');
	});
	<p ref={ref}>{(props.name + ' ' + text + ', ' + clicks + ' clicks. ') as string}</p>
}

function Sorry(props: PageProps & { reset: () => void }) @{
	props.set.reset = props.reset;
	useLog(props.log, 'fallback');
	<p>{('sorry, ' + use(props.data) + '. ') as string}</p>
}

function Broken() @{
	throw new Error('fallback failed');
}

const Memo = memo(OnlyCatch);

function OnlyCatch(props: PageProps & { name: string }) @{
	@try {
		<Part {...props} />
	} @catch (_error, reset) {
		<Sorry {...props} reset={reset} />
	}
}

function Panel(props: PageProps) @{
	const [name, setName] = useState('part');
	props.set.name = setName;
	@if (props.kind === 'own @pending') {
		@try {
			<Part {...props} name={name} />
		} @pending {
			<p>{'loading part. '}</p>
		} @catch (_error, reset) {
			<Sorry {...props} reset={reset} />
		}
	} @else if (props.kind === 'behind a memo') {
		<Memo {...props} name={name} />
	} @else if (props.kind === 'two @catch') {
		@try {
			@try {
				<Part {...props} name={name} />
			} @catch {
				<Broken />
			}
		} @catch (_error, reset) {
			<Sorry {...props} reset={reset} />
		}
	} @else if (props.kind === 'ErrorBoundary') {
		<ErrorBoundary
			fallback={(_error: unknown, reset: () => void) => <Sorry {...props} reset={reset} />}
		>
			<Part {...props} name={name} />
		</ErrorBoundary>
	} @else if (props.kind === 'beside another part') {
		@try {
			<Pair {...props} name={name} />
		} @catch (_error, reset) {
			<Sorry {...props} reset={reset} />
		}
	} @else if (props.kind === '@catch that fails') {
		@try {
			<Part {...props} name={name} />
		} @catch {
			<Broken />
		}
	} @else {
		<OnlyCatch {...props} name={name} />
	}
}

function Pair(props: PageProps & { name: string }) @{
	const [state, setState] = useState<string | Promise<string>>('near');
	props.set.near = setState;
	@try {
		<>
			<Part {...props} />
			<Near state={state} />
		</>
	} @pending {
		<p>{'loading part. '}</p>
	}
}

function Near(props: { state: string | Promise<string> }) @{
	const text = typeof props.state === 'string' ? props.state : use(props.state);
	<p>{(text + '. ') as string}</p>
}

function Other(props: PageProps) @{
	const [state, setState] = useState<string | Promise<string>>('other');
	props.set.other = setState;
	const text = typeof state === 'string' ? state : use(state);
	<p>{(text + '. ') as string}</p>
}

function Parts(props: PageProps) @{
	<>
		<Panel {...props} />
		<Other {...props} />
	</>
}

export function Page(props: PageProps) @{
	const [left, setLeft] = useState(false);
	props.set.leave = () => setLeft(true);
	<main>
		@if (left) {
			<p>{'next page. '}</p>
		} @else if (props.alone) {
			<Parts {...props} />
		} @else {
			@try {
				<Parts {...props} />
			} @pending {
				<p>{'loading. '}</p>
			}
		}
	</main>
}

export interface Row {
	count: number;
	fails: boolean;
	hidden: boolean;
	waits: boolean;
}

export interface RowProps {
	data: Promise<string>;
	late: Promise<string>;
	set: { row(next: Partial<Row>): void };
}

function Cell(props: { name: string; count: number }) @{
	<p title={`${props.name}${props.count}`}>
		{`${props.name}${props.count} ` as string}
		@if (props.name !== '') {
			@if (props.count % 2 === 0) {
				<b>{'even '}</b>
			}
		}
		@if (props.count % 2 === 0) {
			<b>{'left '}</b>
		} @else {
			<i>{'right '}</i>
		}
		@for (const key of props.count % 2 === 0 ? [1, 2, 3] : [3, 1]; key key) {
			<span>{String(key)}</span>
		}
	</p>
}

/** It changes its title, its text and its branch before it fails. */
function Failing(props: Row) @{
	<>
		<Cell name="part" count={props.count} />
		<Last {...props} />
	</>
}

function Last(props: Row) @{
	if (props.fails) throw new Error('part failed');
	<i />
}

function Waiting(props: RowProps & Row) @{
	<p>{props.waits ? use(props.late) : 'here'}</p>
}

/** The cells around a part change in the update in which it fails. */
export function Beside(props: RowProps) @{
	const [row, setRow] = useState<Row>({ count: 0, fails: false, hidden: false, waits: false });
	props.set.row = (next) => setRow((old) => ({ ...old, ...next }));
	<Activity mode={row.hidden ? 'hidden' : 'visible'}>
		@try {
			<>
				<Waiting {...props} {...row} />
				@try {
					<>
						<Cell name="a" count={row.count} />
						<Failing {...row} />
						<Cell name="b" count={row.count} />
					</>
				} @pending {
					<p>{'loading part'}</p>
				} @catch (error) {
					<p>{use(props.data)}</p>
				}
			</>
		} @pending {
			<p>{'loading'}</p>
		}
	</Activity>
}

export interface RequestProps {
	refs: { callback: (node: Element | null) => void; cleanup: () => () => void };
	set: { request(promise: Promise<string>): void; late(promise: Promise<string>): void };
}

/** The `@pending` of a request has refs, and a part beside it can wait as well. */
export function Requests(props: RequestProps) @{
	const [request, setRequest] = useState<Promise<string> | null>(null);
	const [late, setLate] = useState<Promise<string> | null>(null);
	props.set.request = setRequest;
	props.set.late = setLate;
	@try {
		<>
			<Loaded promise={late} />
			@try {
				<Loaded promise={request} />
			} @pending {
				<p>
					<b ref={props.refs.callback} />
					<i ref={props.refs.cleanup} />
					{'loading part'}
				</p>
			} @catch (error) {
				<p>{(error as Error).message as string}</p>
			}
		</>
	} @pending {
		<p>{'loading'}</p>
	}
}

function Loaded(props: { promise: Promise<string> | null }) @{
	<p>{props.promise ? use(props.promise) : 'here'}</p>
}
