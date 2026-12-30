import {
	lazy,
	memo,
	startTransition,
	use,
	useCallback,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
} from 'octane';

// A handler that only works once its own instance has mounted, like a router
// link whose navigate() ignores calls made before its layout effect ran.
function MountedButton(props: { log: string[] }) @{
	const mounted = useRef(false);
	useLayoutEffect(() => {
		mounted.current = true;
	}, []);
	const onClick = useCallback(() => {
		props.log.push(mounted.current ? 'mounted' : 'unmounted');
	}, [props.log]);
	<button id="mounted-button" onClick={onClick}>
		{'go'}
	</button>
}

function MountedMemoButton(props: { log: string[] }) @{
	const mounted = useRef(false);
	useLayoutEffect(() => {
		mounted.current = true;
	}, []);
	const onClick = useMemo(
		() => () => {
			props.log.push(mounted.current ? 'mounted' : 'unmounted');
		},
		[props.log],
	);
	<button id="mounted-button" onClick={onClick}>
		{'go'}
	</button>
}

function Reader(props: { promise: PromiseLike<string> }) @{
	const value = use(props.promise);
	<output id="held-read">{value as string}</output>
}

export function HeldTransitionCallback(props: {
	log: string[];
	memo: boolean;
	initial: PromiseLike<string>;
	next: PromiseLike<string>;
	start: { current: (() => void) | null };
}) @{
	const [show, setShow] = useState(false);
	const [promise, setPromise] = useState(props.initial);
	props.start.current = () =>
		startTransition(() => {
			setShow(true);
			setPromise(props.next);
		});
	<main>
		@if (show) {
			@if (props.memo) {
				<MountedMemoButton log={props.log} />
			} @else {
				<MountedButton log={props.log} />
			}
		}
		<Reader promise={promise} />
	</main>
}

function MemoLazyHost(props: { load: () => PromiseLike<any>; wrap: boolean }) @{
	const Lazy = useMemo(
		() => (props.wrap ? memo(lazy(props.load)) : lazy(props.load)),
		[props.load, props.wrap],
	);
	<Lazy />
}

export function HeldTransitionLazy(props: {
	load: () => PromiseLike<any>;
	wrap: boolean;
	start: { current: (() => void) | null };
}) @{
	const [show, setShow] = useState(false);
	props.start.current = () => startTransition(() => setShow(true));
	<main>
		@if (show) {
			<MemoLazyHost load={props.load} wrap={props.wrap} />
		} @else {
			<p>{'before'}</p>
		}
	</main>
}
