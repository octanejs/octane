import {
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
