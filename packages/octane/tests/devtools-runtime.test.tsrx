import { describe, expect, it, afterEach } from 'vitest';
import { createRoot, useState } from 'octane';
import { createScope } from 'octane/signals';
import { act, mount } from './_helpers';
import type { OctaneDevtoolsHook } from '../src/devtools-hook';

function Leaf(props) @{
	<span>{props.count as string}</span>
}

function CounterApp() @{
	const [count, setCount] = useState(0);
	<div>
		<button onClick={() => setCount(count + 1)}>inc</button>
		<Leaf count={count} />
	</div>
}

function hook(): OctaneDevtoolsHook {
	const h = (globalThis as any).__OCTANE_DEVTOOLS__ as OctaneDevtoolsHook | undefined;
	if (!h) throw new Error('devtools hook not installed');
	return h;
}

describe('runtime devtools instrumentation (profile build)', () => {
	afterEach(() => {
		// leave the global installed; each mount registers/unregisters its own root
	});

	it('registers a mounted root and exposes it as a named tree', () => {
		const { unmount } = mount(<CounterApp />);
		const roots = hook().getTree();
		const app = roots.find((r) => r.name === 'CounterApp');
		expect(app).toBeDefined();
		expect(app!.kind).toBe('root');
		unmount();
		expect(
			hook()
				.getTree()
				.some((r) => r.name === 'CounterApp'),
		).toBe(false);
	});

	it('fires flush subscribers once per scheduler flush', () => {
		let flushes = 0;
		const off = hook().subscribe(() => {
			flushes++;
		});
		const { container, unmount } = mount(<CounterApp />);
		const before = flushes;
		act(() => {
			(container.querySelector('button') as HTMLButtonElement).click();
		});
		expect(flushes).toBeGreaterThan(before);
		off();
		unmount();
	});

	it('notifies subscribers when an effect-free first render reaches its deferred commit', async () => {
		await Promise.resolve();
		const container = document.createElement('div');
		document.body.appendChild(container);
		const root = createRoot(container);
		let off = () => {};
		try {
			root.render(CounterApp);
			const observedTrees: string[][] = [];
			off = hook().subscribe(() => {
				observedTrees.push(
					hook()
						.getTree()
						.map((entry) => entry.name),
				);
			});
			expect(container.querySelector('span')?.textContent).toBe('0');
			expect(observedTrees).toEqual([]);

			await Promise.resolve();

			expect(observedTrees.some((names) => names.includes('CounterApp'))).toBe(true);
		} finally {
			off();
			root.unmount();
			container.remove();
		}
	});

	it('notifies subscribers when a script-dispatched click reaches its microtask commit', async () => {
		const rendered = mount(<CounterApp />);
		let off = () => {};
		try {
			await Promise.resolve();
			const button = rendered.find('button') as HTMLButtonElement;
			button.click();
			// The click's update stays batched until the dispatching script yields.
			expect(rendered.find('span').textContent).toBe('0');

			const observedTrees: string[][] = [];
			off = hook().subscribe(() => {
				observedTrees.push(
					hook()
						.getTree()
						.map((entry) => entry.name),
				);
			});
			expect(observedTrees).toEqual([]);
			await Promise.resolve();

			expect(observedTrees.some((names) => names.includes('CounterApp'))).toBe(true);
			expect(rendered.find('span').textContent).toBe('1');
		} finally {
			off();
			rendered.unmount();
		}
	});

	it('reports a derived value whose inputs changed since it last ran as stale', () => {
		// Mounting a root installs the hook.
		mount(<CounterApp />).unmount();
		const cart = createScope({ scopeKey: 'devtools-stale' });
		try {
			const quantity$ = cart.signal$('quantity', 1);
			const total$ = cart.derived$('total', () => quantity$.get() * 10);
			const label$ = cart.derived$('label', () => `total ${total$.get()}`);
			const signals = () =>
				Object.fromEntries(
					hook()
						.getSignals()
						.filter((entry) => entry.scopeKey === 'devtools-stale')
						.map(({ key, status, value }) => [key, { status, value }]),
				);

			expect(signals()).toEqual({
				quantity: { status: 'ready', value: 1 },
				total: { status: 'unevaluated', value: undefined },
				label: { status: 'unevaluated', value: undefined },
			});
			expect(label$.get()).toBe('total 10');
			quantity$.set(3);
			// `total` read `quantity` itself, `label` through `total`: both keep the
			// values from before the change until something reads them.
			expect(signals()).toEqual({
				quantity: { status: 'ready', value: 3 },
				total: { status: 'stale', value: 10 },
				label: { status: 'stale', value: 'total 10' },
			});
			expect(label$.get()).toBe('total 30');
			expect(signals()).toEqual({
				quantity: { status: 'ready', value: 3 },
				total: { status: 'ready', value: 30 },
				label: { status: 'ready', value: 'total 30' },
			});
		} finally {
			cart.dispose();
		}
	});

	it('reports a derived value that never ran as unevaluated, and one holding an error as error', () => {
		mount(<CounterApp />).unmount();
		const signals = (scopeKey: string) =>
			Object.fromEntries(
				hook()
					.getSignals()
					.filter((entry) => entry.scopeKey === scopeKey)
					.map(({ key, status }) => [key, status]),
			);
		const server = createScope({ scopeKey: 'devtools-seeded' });
		const serverN$ = server.signal$('n', 2);
		const serverDoubled$ = server.derived$('doubled', () => serverN$.get() * 2);
		expect(serverDoubled$.get()).toBe(4);
		const seed = server.serialize();
		server.dispose();
		// A client scope holds the server's value before its own computation runs.
		const client = createScope({ scopeKey: 'devtools-seeded', seed });
		const prices = createScope({ scopeKey: 'devtools-prices' });
		try {
			const n$ = client.signal$('n', 2);
			client.derived$('doubled', () => n$.get() * 2);
			expect(signals('devtools-seeded')).toEqual({ n: 'ready', doubled: 'unevaluated' });

			const price$ = prices.signal$('price', 2);
			const total$ = client.derived$('total', () => price$.get() * 10);
			expect(total$.get()).toBe(20);
			// Its input's scope is gone: reading it throws, as the report says.
			prices.dispose();
			expect(signals('devtools-seeded').total).toBe('error');
			expect(() => total$.get()).toThrow();
		} finally {
			prices.dispose();
			client.dispose();
		}
	});
});
