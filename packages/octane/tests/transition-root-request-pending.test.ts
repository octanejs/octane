/**
 * A root.render inside a transition belongs to that transition, as React queues
 * it in the transition's lane: `useTransition`'s isPending (and a useOptimistic
 * value) stays until the request commits, including while the new tree is held
 * suspended. A later root.render supersedes the held request: a transition one
 * carries the earlier transition with it, and an urgent one ends it.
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
	useOptimistic,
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

function forget(root: Root): void {
	roots.splice(
		roots.findIndex((handle) => handle.root === root),
		1,
	);
}

afterEach(() => {
	while (roots.length > 0) {
		const { root, container } = roots.pop()!;
		root.unmount();
		container.remove();
	}
});

type Props = { label: string; promise: Promise<string> | null };

describe.each([
	['the first slice', 0],
	['a later slice', 6],
])('a root.render-only transition that suspends in %s', (_, burn) => {
	function Body({ promise }: { promise: Promise<string> | null }) {
		return h(
			Suspense,
			{ fallback: h('s', null, 'fallback') },
			h(Burner, { ms: burn }),
			promise ? h(Lazy, { promise }) : h('b', null, 'none'),
		);
	}

	it('keeps a child useTransition pending until the request commits', async () => {
		const data = deferred();
		const log: string[] = [];
		let go!: () => void;
		let root!: Root;
		function Indicator({ label }: { label: string }) {
			const [isPending, start] = useTransition();
			go = () => start(() => root.render(App, { label: 'v2', promise: data.promise }));
			useEffect(() => {
				log.push(`${label} ${isPending ? 'pending' : 'idle'}`);
			});
			return h('u', null, isPending ? '*' : '-');
		}
		function App({ label, promise }: Props) {
			return h(
				'div',
				null,
				h('em', null, `${label} `),
				h(Indicator, { label }),
				h(Body, { promise }),
			);
		}
		const handle = mount(App, { label: 'v1', promise: null });
		root = handle.root;

		await act(async () => go());
		expect(handle.container.textContent).toBe('v1 *burnnone');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(handle.container.textContent).toBe('v2 -burnready');
		expect(log).toEqual(['v1 idle', 'v1 pending', 'v2 idle']);
	});

	it('shows the pending state of a root component whose own request is held', async () => {
		const data = deferred();
		const log: string[] = [];
		let go!: () => void;
		let root!: Root;
		function App({ label, promise }: Props) {
			const [isPending, start] = useTransition();
			go = () => start(() => root.render(App, { label: 'v2', promise: data.promise }));
			useEffect(() => {
				log.push(`${label} ${isPending ? 'pending' : 'idle'}`);
			});
			return h(
				'div',
				null,
				h('em', null, `${label} `),
				h('u', null, isPending ? '*' : '-'),
				h(Body, { promise }),
			);
		}
		const handle = mount(App, { label: 'v1', promise: null });
		root = handle.root;

		await act(async () => go());
		expect(handle.container.textContent).toBe('v1 *burnnone');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(handle.container.textContent).toBe('v2 -burnready');
		expect(log).toEqual(['v1 idle', 'v1 pending', 'v2 idle']);
	});

	it('keeps useTransition pending while a root with no boundary holds the request', async () => {
		const data = deferred();
		const log: string[] = [];
		let go!: () => void;
		let root!: Root;
		function Indicator({ label }: { label: string }) {
			const [isPending, start] = useTransition();
			go = () => start(() => root.render(App, { label: 'v2', promise: data.promise }));
			useEffect(() => {
				log.push(`${label} ${isPending ? 'pending' : 'idle'}`);
			});
			return h('u', null, isPending ? '*' : '-');
		}
		function App({ label, promise }: Props) {
			return h(
				'div',
				null,
				h('em', null, `${label} `),
				h(Indicator, { label }),
				h(Burner, { ms: burn }),
				promise ? h(Lazy, { promise }) : h('b', null, 'none'),
			);
		}
		const handle = mount(App, { label: 'v1', promise: null });
		root = handle.root;

		await act(async () => go());
		expect(handle.container.textContent).toBe('v1 *burnnone');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(handle.container.textContent).toBe('v2 -burnready');
		expect(log).toEqual(['v1 idle', 'v1 pending', 'v2 idle']);
	});
});

it('renders a root component cue together with its non-suspending request', async () => {
	// OCTANE DIVERGENCE: a pending cue renders the transition's work with it when
	// that work is not hook state (docs/differences-from-react.md, Scheduler), so
	// the cue shows the new props. React logs `v1 pending` before `v2 idle`.
	const log: string[] = [];
	let go!: () => void;
	let root!: Root;
	function App({ label }: { label: string }) {
		const [isPending, start] = useTransition();
		go = () => start(() => root.render(App, { label: 'v2' }));
		useEffect(() => {
			log.push(`${label} ${isPending ? 'pending' : 'idle'}`);
		});
		return h('div', null, h('em', null, `${label} `), h('u', null, isPending ? '*' : '-'));
	}
	const handle = mount(App, { label: 'v1' });
	root = handle.root;

	await act(async () => go());
	expect(handle.container.textContent).toBe('v2 -');
	expect(log).toEqual(['v1 idle', 'v2 pending', 'v2 idle']);
});

// Two useTransition hooks in the root's tree, and a request that suspends in a
// Suspense boundary or, without one, at the root.
function setup(boundary: boolean) {
	const log: string[] = [];
	const ctx = {
		log,
		start: null as unknown as (fn: () => void | Promise<unknown>) => void,
		start2: null as unknown as (fn: () => void | Promise<unknown>) => void,
		root: null as unknown as Root,
		container: null as unknown as HTMLElement,
		render: null as unknown as (label: string, promise: Promise<string> | null) => void,
	};
	function First({ label }: { label: string }) {
		const [isPending, start] = useTransition();
		ctx.start = start;
		useEffect(() => {
			log.push(`${label} ${isPending ? 'pending' : 'idle'}`);
		});
		return h('u', null, isPending ? '*' : '-');
	}
	function Second({ label }: { label: string }) {
		const [isPending, start] = useTransition();
		ctx.start2 = start;
		useEffect(() => {
			log.push(`${label} B${isPending ? 'pending' : 'idle'}`);
		});
		return h('u', null, isPending ? '+' : '.');
	}
	function App({ label, promise }: Props) {
		const content = promise ? h(Lazy, { promise }) : h('b', null, 'none');
		return h(
			'div',
			null,
			h('em', null, `${label} `),
			h(First, { label }),
			h(Second, { label }),
			boundary ? h(Suspense, { fallback: h('s', null, 'fallback') }, content) : content,
		);
	}
	const handle = mount(App, { label: 'v1', promise: null });
	ctx.root = handle.root;
	ctx.container = handle.container;
	ctx.render = (label, promise) => handle.root.render(App, { label, promise });
	return ctx;
}

describe.each([
	['in a Suspense boundary', true],
	['at the root', false],
])('a held transition root.render that suspends %s', (_, boundary) => {
	it.each([
		['a plain', false],
		['a flushSync', true],
	])('ends when %s urgent root.render replaces it', async (__, sync) => {
		const c = setup(boundary);
		const never = deferred();
		await act(async () => c.start(() => c.render('v2', never.promise)));
		expect(c.container.textContent).toBe('v1 *.none');

		await act(async () => {
			if (sync) flushSync(() => c.render('v3', null));
			else c.render('v3', null);
		});
		await act(async () => {});
		expect(c.container.textContent).toBe('v3 -.none');
		expect(c.log.filter((entry) => !entry.includes(' B')).at(-1)).toBe('v3 idle');
	});

	it('ignores the abandoned data when it resolves after an urgent root.render', async () => {
		const c = setup(boundary);
		const data = deferred();
		await act(async () => c.start(() => c.render('v2', data.promise)));
		await act(async () => c.render('v3', null));
		await act(async () => {});
		expect(c.container.textContent).toBe('v3 -.none');
		const settled = [...c.log];

		await act(async () => data.resolve('late'));
		await act(async () => {});
		expect(c.container.textContent).toBe('v3 -.none');
		expect(c.log).toEqual(settled);
	});

	it('ends with a later transition root.render that commits', async () => {
		const c = setup(boundary);
		const never = deferred();
		await act(async () => c.start(() => c.render('v2', never.promise)));
		await act(async () => c.start2(() => c.render('v3', null)));
		expect(c.container.textContent).toBe('v3 -.none');
		expect(c.log.slice(-2).sort()).toEqual(['v3 Bidle', 'v3 idle']);
	});

	it('ends with a later transition root.render once that one resolves', async () => {
		const c = setup(boundary);
		const never = deferred();
		const data = deferred();
		await act(async () => c.start(() => c.render('v2', never.promise)));
		await act(async () => c.start2(() => c.render('v3', data.promise)));
		expect(c.container.textContent).toBe('v1 *+none');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(c.container.textContent).toBe('v3 -.ready');
	});

	it('renders the last of two requests in one transition', async () => {
		const c = setup(boundary);
		const never = deferred();
		const data = deferred();
		await act(async () =>
			c.start(() => {
				c.render('v2', never.promise);
				c.render('v3', data.promise);
			}),
		);
		expect(c.container.textContent).toBe('v1 *.none');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(c.container.textContent).toBe('v3 -.ready');
	});

	it('does not tie a later transition to one that already committed', async () => {
		const c = setup(boundary);
		const data = deferred();
		await act(async () => c.start(() => c.render('v2', null)));
		expect(c.container.textContent).toBe('v2 -.none');

		await act(async () => c.start2(() => c.render('v3', data.promise)));
		expect(c.container.textContent).toBe('v2 -+none');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(c.container.textContent).toBe('v3 -.ready');
	});

	it('commits the transition hook work in another root, then ends when the root unmounts', async () => {
		const c = setup(boundary);
		const never = deferred();
		const otherLog: string[] = [];
		let start!: (fn: () => void) => void;
		let setCount!: (n: number) => void;
		function Other() {
			const [count, set] = useState(0);
			const [isPending, startOther] = useTransition();
			setCount = set;
			start = startOther;
			useEffect(() => {
				otherLog.push(`${count} ${isPending ? 'pending' : 'idle'}`);
			});
			return h('i', null, `${count}${isPending ? '*' : '-'}`);
		}
		const other = mount(Other, {});

		await act(async () =>
			start(() => {
				setCount(1);
				c.render('v2', never.promise);
			}),
		);
		expect(c.container.textContent).toBe('v1 -.none');
		// The update to the other root commits; the held request keeps the
		// transition pending, as a held hook update in another root would.
		expect(other.container.textContent).toBe('1*');

		forget(c.root);
		await act(async () => c.root.unmount());
		await act(async () => {});
		expect(other.container.textContent).toBe('1-');
		expect(otherLog.at(-1)).toBe('1 idle');
	});

	it('keeps the screen and isPending for a request made after an Action awaits', async () => {
		// OCTANE DIVERGENCE: a root.render after `await` in an Action joins the
		// pending Action, as Octane's other post-await updates do, so it holds the
		// screen. React renders it at default priority and shows the fallback.
		const c = setup(boundary);
		const gate = deferred();
		const data = deferred();
		await act(async () =>
			c.start(async () => {
				await gate.promise;
				c.render('v2', data.promise);
			}),
		);
		await act(async () => gate.resolve('go'));
		await act(async () => {});
		expect(c.container.textContent).toBe('v1 *.none');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(c.container.textContent).toBe('v2 -.ready');
	});
});

it('keeps a useOptimistic value until a held transition root.render commits', async () => {
	const data = deferred();
	let root!: Root;
	let go!: () => void;
	function Badge() {
		const [value, addOptimistic] = useOptimistic('saved');
		go = () =>
			startTransition(() => {
				addOptimistic('saving');
				root.render(App, { label: 'v2', promise: data.promise });
			});
		return h('u', null, `${value} `);
	}
	function App({ label, promise }: Props) {
		return h(
			'div',
			null,
			h('em', null, `${label} `),
			h(Badge, null),
			h(
				Suspense,
				{ fallback: h('s', null, 'fallback') },
				promise ? h(Lazy, { promise }) : h('b', null, 'none'),
			),
		);
	}
	const handle = mount(App, { label: 'v1', promise: null });
	root = handle.root;

	await act(async () => go());
	expect(handle.container.textContent).toBe('v1 saving none');

	await act(async () => data.resolve('ready'));
	await act(async () => {});
	expect(handle.container.textContent).toBe('v2 saved ready');
});
