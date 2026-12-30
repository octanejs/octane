// Behavioral port of testParallelStoreTransitions in react/react#38728:
// https://github.com/react/react/blob/7e52f52e80bbfaad4a277140805ed4943cf28918/packages/react-reconciler/src/__tests__/ReactUseStore-test.js#L1452-L1512
import { expect, it, onTestFinished } from 'vitest';
import {
	startTransition,
	Suspense,
	use,
	useDeferredValue,
	useLayoutEffect,
	useState,
	useTransition,
} from 'octane';
import { createStore } from 'octane/signals/client';
import { deferred, type Deferred } from './_fixtures/signals-async-controls.js';
import { act, mount } from './_helpers';

// React resolves B first. Also exercise the reverse order in both layouts.
it.each([
	['shared', 'A'],
	['shared', 'B'],
	['separate', 'A'],
	['separate', 'B'],
] as const)(
	'finishes independent store transitions with %s Suspense boundaries (%s first)',
	async (mode, first) => {
		const stores = { A: createStore(0), B: createStore(0) };
		const gates = { A: deferred<void>(), B: deferred<void>() };
		onTestFinished(() => gates.A.resolve());
		onTestFinished(() => gates.B.resolve());

		function Value({ name, count }: { name: 'A' | 'B'; count: number }) @{
			if (count === 1) use(gates[name].promise);
			<span>{(name + count) as string}</span>
		}
		function Counter({ name }: { name: 'A' | 'B' }) @{
			const store = stores[name];
			const count = use(store);
			const [pending, start] = useTransition();
			<button id={name} onClick={() => start(() => store.set(1))}>
				{pending ? 'Pending ' : ''}
				<Value name={name} count={count} />
			</button>
		}
		function Shared() @{
			<Suspense fallback={<i>Loading</i>}>
				<Counter name="A" /> <Counter name="B" />
			</Suspense>
		}
		function Separate() @{
			<>
				<Suspense fallback={<i>Loading A</i>}>
					<Counter name="A" />
				</Suspense>{' '}
				<Suspense fallback={<i>Loading B</i>}>
					<Counter name="B" />
				</Suspense>
			</>
		}

		const view = mount(mode === 'shared' ? Shared : Separate);
		onTestFinished(view.unmount);
		expect(view.container.textContent).toBe('A0 B0');
		await act(() => (view.find('#A') as HTMLButtonElement).click());
		expect(view.container.textContent).toBe('Pending A0 B0');
		await act(() => (view.find('#B') as HTMLButtonElement).click());
		expect(view.container.textContent).toBe('Pending A0 Pending B0');

		await act(() => gates[first].resolve());
		const intermediate = view.container.textContent;
		await act(() => gates[first === 'A' ? 'B' : 'A'].resolve());
		expect(view.container.textContent).toBe('A1 B1');
		expect(intermediate).toBe(first === 'A' ? 'A1 Pending B0' : 'Pending A0 B1');
	},
);

it.each(['A', 'C'] as const)(
	'reveals a transition spanning two boundaries while B waits (%s first)',
	async (first) => {
		const shared = createStore(0);
		const independent = createStore(0);
		const gates = { A: deferred<void>(), B: deferred<void>(), C: deferred<void>() };
		onTestFinished(() => {
			for (const gate of Object.values(gates)) gate.resolve();
		});
		function Reader({ name, count }: { name: 'A' | 'B' | 'C'; count?: number }) @{
			const value = count ?? use(independent);
			if (value) use(gates[name].promise);
			<span>{(name + value) as string}</span>
		}
		// Reading once in the parent lets A and C suspend in the same render.
		function App() @{
			const count = use(shared);
			<>
				<Suspense fallback={<i>Loading</i>}>
					<Reader name="A" count={count} />
					<Reader name="B" />
				</Suspense>
				<Suspense fallback={<i>Loading</i>}>
					<Reader name="C" count={count} />
				</Suspense>
			</>
		}
		const view = mount(App);
		onTestFinished(view.unmount);
		await act(() => startTransition(() => shared.set(1)));
		await act(() => startTransition(() => independent.set(1)));
		expect(view.container.textContent).toBe('A0B0C0');
		await act(() => gates[first].resolve());
		expect(view.container.textContent).toBe('A0B0C0');
		await act(() => gates[first === 'A' ? 'C' : 'A'].resolve());
		expect(view.container.textContent).toBe('A1B0C1');
		await act(() => gates.B.resolve());
		expect(view.container.textContent).toBe('A1B1C1');
	},
);

// ReactUseStore-test.js at https://github.com/react/react/blob/98a58fcec8d1e75fe6af046611fd25bd640180aa/packages/react-reconciler/src/__tests__/ReactUseStore-test.js#L944-L1051
it('does not defer a store transition a second time', async () => {
	const store = createStore('A');
	const commits: string[] = [];
	function Reader() @{
		const value = use(store);
		const pair = value + '/' + useDeferredValue(value);
		useLayoutEffect(() => {
			commits.push(pair);
		});
		<output>{pair}</output>
	}
	const view = mount(Reader);
	onTestFinished(view.unmount);
	await act(() => store.set('B'));
	expect(commits).toEqual(['A/A', 'B/B']);
	expect(view.container.textContent).toBe('B/B');
});

// Unlike a suspended first render, this root already shows Home when Results mounts.
it.each([
	['store', 'Final'],
	['store', 'Loading'],
	['shared store', 'Final'],
	['state', 'Final'],
	['state', 'Loading'],
] as const)(
	'reveals the ready deferred siblings after a %s update (%s first)',
	async (source, first) => {
		const store = createStore('Home');
		const commits: string[] = [];
		const gates: Record<string, Deferred<void>> = {
			Loading: deferred<void>(),
			Final: deferred<void>(),
			'Sibling: Loading': deferred<void>(),
			'Sibling: Final': deferred<void>(),
		};
		const resolve = (name: string) => act(() => gates[name].resolve());
		let show!: () => void;
		function AsyncText({ text }: { text: string }) @{
			use(gates[text].promise);
			<span>{text}</span>
		}
		function Results({ state }: { state: string }) @{
			const value = source === 'state' ? state : use(store);
			const text = useDeferredValue(value, 'Loading');
			useLayoutEffect(() => {
				commits.push(value + '/' + text);
			});
			<>
				<AsyncText text={text} /> <AsyncText text={'Sibling: ' + text} />
			</>
		}
		function App() @{
			const [state, setState] = useState('Home');
			const value = source === 'state' ? state : use(store);
			useLayoutEffect(() => {
				show = () => startTransition(() => setState('Final'));
			});
			@if (value === 'Home') {
				<span>Home</span>
			} @else {
				<Results state={state} />
			}
		}
		const view = mount(App);
		onTestFinished(view.unmount);
		expect(view.container.textContent).toBe('Home');
		// Retrying just one reader in deferred mode would let the other
		// suspend the same write on its preview again.
		const peer = source === 'shared store' ? mount(App) : null;
		if (peer) onTestFinished(peer.unmount);
		await act(() => (source === 'state' ? show() : store.set('Final')));
		await resolve('Final');
		await resolve('Loading');
		expect(view.container.textContent).toBe('Home');
		await resolve('Sibling: ' + first);
		expect(view.container.textContent).toBe(first + ' Sibling: ' + first);
		if (peer) expect(peer.container.textContent).toBe('Final Sibling: Final');
		await resolve(first === 'Final' ? 'Sibling: Loading' : 'Sibling: Final');
		expect(view.container.textContent).toBe('Final Sibling: Final');
		const expected = first === 'Final' ? ['Final/Final'] : ['Final/Loading', 'Final/Final'];
		expect(commits).toEqual(peer ? [...expected, ...expected] : expected);
	},
);
