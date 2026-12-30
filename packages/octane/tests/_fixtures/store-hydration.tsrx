import { createStore } from 'octane/signals/client';
import {
	Activity,
	createPortal,
	Suspense,
	use,
	useLayoutEffect,
	useState,
	useTransition,
	type startTransition,
} from 'octane';

export function makeStore() {
	return createStore('A');
}

interface Props {
	store: ReturnType<typeof makeStore>;
	label?: Promise<string>;
	gate?: { pending: boolean; promise: Promise<void> } | undefined;
	onCommit?: ((value: string) => void) | undefined;
}

export function Reader(props: Props) @{
	const value = use(props.store);
	if (props.gate?.pending) throw props.gate.promise;
	const label = props.label ? use(props.label) : '';
	useLayoutEffect(() => {
		props.onCommit?.(value);
	}, [value, props.onCommit]);
	<output>{label + value}</output>
}

export function Boundary(props: Props) @{
	<Suspense fallback={<i>Loading</i>}>
		<Reader {...props} />
	</Suspense>
}

interface PairProps extends Props {
	early: boolean;
	unrelated: boolean;
	second?: Props['store'] | undefined;
	controls?: boolean;
	ready?:
		((select: () => void, start: typeof startTransition, mark: () => void) => void) | undefined;
	reveal?: 'first' | 'bound' | 'early';
	nested?: boolean;
	activity?: boolean;
	slow?: Promise<void>;
	abort?: Promise<void> | undefined;
}

function Inner(props: PairProps) @{
	if (props.slow) use(props.slow);
	if (!props.early && props.gate?.pending) use(props.gate.promise);
	@if (props.unrelated) {
		<button>other</button>
	} @else {
		<Reader store={props.second ?? props.store} />
	}
}

function BehindGate(props: PairProps) @{
	if (props.early && props.gate?.pending) use(props.gate.promise);
	@if (props.nested) {
		<section>
			<Suspense fallback={<i>Inner</i>}>
				<Inner {...props} />
			</Suspense>
		</section>
	} @else if (props.unrelated) {
		<button>other</button>
	} @else {
		<Reader
			store={props.second ?? props.store}
			gate={props.early ? undefined : props.gate}
			onCommit={props.onCommit}
		/>
	}
}

function Sibling(props: { abort: Promise<void> | undefined }) @{
	if (props.abort) use(props.abort);
	<></>
}

function Counter() @{
	const [count, setCount] = useState(0);
	<input type="button" value={String(count)} onClick={() => setCount(count + 1)} />
}

export function PortalPair(props: Props & { target: HTMLElement }) @{
	<>
		<Pair store={props.store} gate={props.gate} early={true} unrelated={false} />
		<div>
			{createPortal(<Reader store={props.store} onCommit={props.onCommit} />, props.target)}
		</div>
	</>
}

function StateReader({ ready, reveal, store }: Pick<PairProps, 'ready' | 'reveal' | 'store'>) @{
	const early = reveal === 'early' ? use(store) : undefined;
	const [selected, setSelected] = useState(false);
	const [marked, setMarked] = useState(false);
	const [pending, start] = useTransition();
	useLayoutEffect(() => {
		const select = () => setSelected(true);
		const mark = () => setMarked(true);
		ready?.(select, start, mark);
	}, [ready, start]);
	const value = reveal ? (selected ? (early ?? use(store)) : '-') : selected ? 'B' : 'A';
	<output data-marked={String(marked)} aria-busy={pending ? 'true' : 'false'}>
		{value}
	</output>
}

export function Pair(props: PairProps) @{
	const [removed, setRemoved] = useState(false);
	<>
		@if (props.ready) {
			<StateReader {...props} />
		} @else {
			<Reader store={props.store} onCommit={props.onCommit} />
		}
		@if (!removed && props.activity) {
			<Activity mode="visible">
				<BehindGate {...props} />
			</Activity>
		} @else if (!removed) {
			<Suspense fallback={<i>Loading</i>}>
				<BehindGate {...props} />
			</Suspense>
		}
		@if (props.reveal === 'bound') {
			<Reader store={props.store} />
		}
		<Sibling abort={props.abort} />
		@if (props.controls) {
			<>
				<Counter />
				<input type="button" value="Remove" onClick={() => setRemoved(true)} />
			</>
		}
	</>
}

function Tail({ text, commit }: { text: string; commit: Props['onCommit'] }) @{
	useLayoutEffect(() => commit?.(text), [text, commit]);
	<output>{text}</output>
}

function SlicedReader(props: Props & { other: Props['store']; slow?: () => void }) @{
	const held = use(props.store);
	props.slow?.();
	const text = use(props.other);
	<>
		<output>{held}</output>
		<output>{text}</output>
		<Tail text={text} commit={props.onCommit} />
	</>
}

export function SlicedPair(props: Props & { other: Props['store']; slow?: () => void }) @{
	<>
		<SlicedReader {...props} />
		<Suspense fallback={<i>Loading</i>}>
			<BehindGate
				store={props.store}
				gate={props.gate}
				onCommit={props.onCommit}
				early={true}
				unrelated={false}
			/>
		</Suspense>
	</>
}

function Eager(props: Props & { repeat: boolean }) @{
	const [n, setN] = useState(0);
	const value = use(props.store);
	const text = props.repeat ? value + use(props.store) : value;
	if (n === 0) setN(1);
	<output>{text}</output>
}

export function ReplayPair(props: Props & { other: Props['store']; repeat: boolean }) @{
	<>
		<Eager store={props.store} repeat={props.repeat} />
		<Reader store={props.other} />
		<Suspense fallback={<i>Waiting</i>}>
			<BehindGate {...props} early={true} unrelated={false} />
		</Suspense>
	</>
}

type OnOpen = (reveal: () => void) => void;

function Opener(props: Props & { onOpen?: OnOpen | undefined }) @{
	const [open, setOpen] = useState(false);
	const reveal = () => setOpen(true);
	<>
		<button onClick={() => (props.onOpen ? props.onOpen(reveal) : reveal())}>Open</button>
		@if (open) {
			<Reader store={props.store} />
		}
	</>
}

export function UnboundPair(props: { first: Props; second: Props; onOpen?: OnOpen }) @{
	<>
		<Suspense fallback={<i>Waiting</i>}>
			<BehindGate {...props.first} early={true} unrelated={false} />
		</Suspense>
		<Suspense fallback={<i>Waiting</i>}>
			<BehindGate {...props.second} early={true} unrelated={false} />
		</Suspense>
		<Opener store={props.second.store} onOpen={props.onOpen} />
	</>
}

export function RenderProbe(props: Props & { probe: () => void }) @{
	const value = use(props.store);
	props.probe();
	<output>{value}</output>
}

interface SwitchProps extends Props {
	temporary: Props['store'];
	firstPassOnly: boolean;
}

function SwitchReader(props: SwitchProps) @{
	const [n, setN] = useState(0);
	const value = use(props.firstPassOnly && n === 0 ? props.temporary : props.store);
	if (n === 0) setN(1);
	<output>{value}</output>
}

export function SwitchPair(props: SwitchProps) @{
	<>
		<SwitchReader {...props} />
		<Suspense fallback={<i>Loading</i>}>
			<BehindGate store={props.store} early={true} unrelated={false} gate={props.gate} />
		</Suspense>
		<Opener store={props.temporary} />
	</>
}
