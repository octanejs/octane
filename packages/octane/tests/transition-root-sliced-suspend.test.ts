/**
 * A transition with no Suspense or @try boundary above it suspends at the root,
 * which keeps the committed screen and retries once the data resolves. These
 * cases suspend in a LATER time slice: a sibling burns past the 5 ms slice
 * budget, so the component calling use() renders after the slice yields.
 *
 * Keep this file free of Suspense boundaries and of first-slice suspensions:
 * either one installs the retry machinery for the whole module, which hides a
 * later-slice suspension that fails to install it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
	act,
	createElement as h,
	createRoot,
	flushSync,
	startTransition,
	use,
	useState,
	useTransition,
	type Root,
} from 'octane';

function deferred(): { promise: Promise<string>; resolve: (value: string) => void } {
	let resolve!: (value: string) => void;
	const promise = new Promise<string>((done) => (resolve = done));
	return { promise, resolve };
}

function burnMs(ms: number): void {
	const end = performance.now() + ms;
	while (performance.now() < end) {
		// deliberate CPU work to cross the 5 ms cooperative slice budget
	}
}

function Burner() {
	burnMs(6);
	return h('i', null, 'burn');
}

/** Renders after Burner, so in the slice after the one Burner yields. */
function content(promise: Promise<string>) {
	function Lazy() {
		return h('b', null, use(promise));
	}
	return [h(Burner, { key: 'burn' }), h(Lazy, { key: 'lazy' })];
}

const roots: Array<{ root: Root; container: HTMLElement }> = [];

function mount(App: () => any): HTMLElement {
	const container = document.createElement('div');
	document.body.appendChild(container);
	const root = createRoot(container);
	flushSync(() => root.render(App, {}));
	roots.push({ root, container });
	return container;
}

afterEach(() => {
	while (roots.length > 0) {
		const { root, container } = roots.pop()!;
		root.unmount();
		container.remove();
	}
});

describe('a root transition that suspends in a later time slice', () => {
	it('keeps the committed screen pending, then commits the update once its data resolves', async () => {
		const data = deferred();
		let show!: () => void;
		function App() {
			const [on, setOn] = useState(false);
			const [isPending, start] = useTransition();
			show = () => start(() => setOn(true));
			return h(
				'div',
				null,
				h('em', null, isPending ? 'pending' : 'idle'),
				h('span', null, on ? content(data.promise) : 'off'),
			);
		}
		const container = mount(App);

		await act(async () => show());
		expect(container.textContent).toBe('pendingoff');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(container.textContent).toBe('idleburnready');
	});

	it('commits another transition the suspension held with it', async () => {
		const data = deferred();
		let setCount!: (count: number) => void;
		let setOn!: (on: boolean) => void;
		function Counter() {
			const [count, set] = useState(0);
			setCount = set;
			return h('u', null, `count ${count} `);
		}
		function Panel() {
			const [on, set] = useState(false);
			setOn = set;
			return h('span', null, on ? content(data.promise) : 'off');
		}
		const container = mount(() => h('div', null, h(Counter, null), h(Panel, null)));

		await act(async () => {
			startTransition(() => setCount(1));
			await Promise.resolve();
			startTransition(() => setOn(true));
		});
		expect(container.querySelector('span')!.textContent).toBe('off');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(container.textContent).toBe('count 1 burnready');
	});

	it('commits an urgent update while it holds, and the transition once its data resolves', async () => {
		const data = deferred();
		let setOn!: (on: boolean) => void;
		let setCount!: (count: number) => void;
		function App() {
			const [on, setOnState] = useState(false);
			const [count, setCountState] = useState(0);
			setOn = setOnState;
			setCount = setCountState;
			return h(
				'div',
				null,
				h('u', null, `count ${count} `),
				h('span', null, on ? content(data.promise) : 'off'),
			);
		}
		const container = mount(App);

		await act(async () => startTransition(() => setOn(true)));
		expect(container.textContent).toBe('count 0 off');

		await act(async () => setCount(1));
		expect(container.textContent).toBe('count 1 off');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(container.textContent).toBe('count 1 burnready');
	});
});
