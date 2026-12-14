import { createStore, Suspense, use, useLayoutEffect, useState } from 'octane';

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
	nested?: boolean;
	abort?: Promise<void> | undefined;
}

function BehindGate(props: PairProps) @{
	if (props.early && props.gate?.pending) use(props.gate.promise);
	@if (props.unrelated) {
		<button>other</button>
	} @else if (props.nested) {
		<Suspense fallback={<i>Inner</i>}>
			<Reader store={props.second ?? props.store} />
		</Suspense>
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

export function Pair(props: PairProps) @{
	const [removed, setRemoved] = useState(false);
	<>
		<Reader store={props.store} onCommit={props.onCommit} />
		@if (!removed) {
			<Suspense fallback={<i>Loading</i>}>
				<BehindGate {...props} />
			</Suspense>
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
