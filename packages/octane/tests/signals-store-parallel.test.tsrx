// Behavioral port of testParallelStoreTransitions in react/react#38728:
// https://github.com/react/react/blob/7e52f52e80bbfaad4a277140805ed4943cf28918/packages/react-reconciler/src/__tests__/ReactUseStore-test.js#L1452-L1512
import { expect, it, onTestFinished } from 'vitest';
import { startTransition, Suspense, use, useTransition } from 'octane';
import { createStore } from 'octane/signals/client';
import { deferred } from './_fixtures/signals-async-controls.js';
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
			<button id={name} onClick={() => start(() => store.update(1))}>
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
		await act(() => startTransition(() => shared.update(1)));
		await act(() => startTransition(() => independent.update(1)));
		expect(view.container.textContent).toBe('A0B0C0');
		await act(() => gates[first].resolve());
		expect(view.container.textContent).toBe('A0B0C0');
		await act(() => gates[first === 'A' ? 'C' : 'A'].resolve());
		expect(view.container.textContent).toBe('A1B0C1');
		await act(() => gates.B.resolve());
		expect(view.container.textContent).toBe('A1B1C1');
	},
);
