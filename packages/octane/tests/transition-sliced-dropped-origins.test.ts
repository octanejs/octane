/**
 * A transition that suspends inside an already-visible Suspense boundary keeps
 * the committed screen and commits the whole transition once its data resolves.
 * That must hold whether the suspension happens in the first time slice or in a
 * later one (a sibling burns past the 5 ms slice budget first), including for
 * work the transition rendered before it yielded that has no hook update of its
 * own to retry, such as a transition root.render.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
	Suspense,
	act,
	createElement as h,
	createRoot,
	flushSync,
	startTransition,
	use,
	useEffect,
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

function Burner({ ms }: { ms: number }) {
	burnMs(ms);
	return h('i', null, 'burn');
}

function Lazy({ promise }: { promise: Promise<string> }) {
	return h('b', null, use(promise));
}

const roots: Array<{ root: Root; container: HTMLElement }> = [];

function mount(App: (props: any) => any, props: any): { root: Root; container: HTMLElement } {
	const container = document.createElement('div');
	document.body.appendChild(container);
	const root = createRoot(container);
	flushSync(() => root.render(App, props));
	const handle = { root, container };
	roots.push(handle);
	return handle;
}

afterEach(() => {
	while (roots.length > 0) {
		const { root, container } = roots.pop()!;
		root.unmount();
		container.remove();
	}
});

describe.each([
	['the first slice', 0],
	['a later slice', 6],
])('a transition that suspends in a visible boundary in %s', (_, burn) => {
	it('stays pending until its root.render commits with the suspended update', async () => {
		const data = deferred();
		const committed: string[] = [];
		let go!: () => void;
		let root!: Root;
		function Panel({ label }: { label: string }) {
			const [on, setOn] = useState(false);
			const [isPending, start] = useTransition();
			go = () =>
				start(() => {
					setOn(true);
					root.render(App, { label: 'v2' });
				});
			useEffect(() => {
				committed.push(`${label} ${isPending ? 'pending' : 'idle'}`);
			});
			return h(
				Suspense,
				{ fallback: h('s', null, 'fallback') },
				on
					? [h(Burner, { key: 'burn', ms: burn }), h(Lazy, { key: 'lazy', promise: data.promise })]
					: 'off',
			);
		}
		function App({ label }: { label: string }) {
			return h('div', null, h('em', null, `${label} `), h(Panel, { label }));
		}
		const handle = mount(App, { label: 'v1' });
		root = handle.root;
		const { container } = handle;

		await act(async () => go());
		expect(container.textContent).toBe('v1 off');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(container.textContent).toBe('v2 burnready');
		expect(committed).toEqual(['v1 idle', 'v1 pending', 'v2 idle']);
	});

	function RootApp({ label, promise }: { label: string; promise: Promise<string> | null }) {
		return h(
			'div',
			null,
			h('em', null, `${label} `),
			h(
				Suspense,
				{ fallback: h('s', null, 'fallback') },
				h(Burner, { ms: burn }),
				promise ? h(Lazy, { promise }) : h('b', null, 'none'),
			),
		);
	}

	it('keeps a suspended root.render transition off screen until its data resolves', async () => {
		const data = deferred();
		const { root, container } = mount(RootApp, { label: 'v1', promise: null });

		await act(async () => {
			startTransition(() => root.render(RootApp, { label: 'v2', promise: data.promise }));
		});
		expect(container.textContent).toBe('v1 burnnone');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(container.textContent).toBe('v2 burnready');
	});

	it('keeps an urgent root.render that replaced the held one after its data resolves', async () => {
		const data = deferred();
		const { root, container } = mount(RootApp, { label: 'v1', promise: null });

		await act(async () => {
			startTransition(() => root.render(RootApp, { label: 'v2', promise: data.promise }));
		});
		flushSync(() => root.render(RootApp, { label: 'v3', promise: null }));
		expect(container.textContent).toBe('v3 burnnone');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(container.textContent).toBe('v3 burnnone');
	});

	it('abandons the held root.render when the root unmounts', async () => {
		const data = deferred();
		const handle = mount(RootApp, { label: 'v1', promise: null });

		await act(async () => {
			startTransition(() => handle.root.render(RootApp, { label: 'v2', promise: data.promise }));
		});
		roots.splice(roots.indexOf(handle), 1);
		handle.root.unmount();

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(handle.container.textContent).toBe('');
		handle.container.remove();
	});
});
