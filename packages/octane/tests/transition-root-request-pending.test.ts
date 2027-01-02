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
	useDeferredValue,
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

// A test library renders like this, and looks at the page inside the callback.
it.each<[string, (fn: () => void) => unknown]>([
	['flushSync', flushSync],
	['act', act],
])('renders a request in %s although the callback that makes it still runs', async (_name, run) => {
	const { root, container } = mount(Burner, { ms: 0 });
	const seen: Array<string | null> = [];
	const show = (tree: any) =>
		startTransition(() => {
			run(() => root.render(tree));
			seen.push(container.textContent);
		});
	show(h(Suspense, { fallback: 'loading' }, h(Lazy, { promise: new Promise<string>(() => {}) })));
	show(h('p', null, 'next page'));
	expect(seen).toEqual(['loading', 'next page']);
	await act(async () => {});
	expect(container.textContent).toBe('next page');
});

it('shows an urgent update while a request of the same flushSync waits for an open Action', async () => {
	const saved = deferred();
	const data = deferred();
	let setQuery!: (query: string) => void;
	function Search() {
		const [query, set] = useState('a');
		setQuery = set;
		return h('p', null, query, h(Results, { query: useDeferredValue(query) }));
	}
	const Results = ({ query }: { query: string }) =>
		h(Suspense, null, query === 'a' ? ' old' : h(Lazy, { promise: data.promise }));
	const Page = ({ title }: { title: string }) => h('main', null, title, h(Search));
	const { root, container } = mount(Page, { title: 'one ' });
	startTransition(async () => void (await saved.promise));
	flushSync(() => {
		setQuery('b');
		startTransition(() => root.render(h(Page, { title: 'two ' })));
	});
	expect(container.textContent).toBe('one b old');
	await act(() => saved.resolve(''));
	await act(() => data.resolve(' new'));
	expect(container.textContent).toBe('two b new');
});

it('shows the last of two requests of a new root while an Action is open', async () => {
	const saved = deferred();
	const container = document.createElement('div');
	const root = createRoot(container);
	startTransition(async () => void (await saved.promise));
	await act(() =>
		startTransition(() => {
			root.render(h('p', null, 'first'));
			root.render(h('p', null, 'second'));
		}),
	);
	expect(container.textContent).toBe('second');
	await act(() => saved.resolve(''));
	expect(container.textContent).toBe('second');
	root.unmount();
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

describe('a root.render transition that also updates hook state', () => {
	// The root's tree shows two transition indicators and a counter; another root
	// shows data a transition can suspend on.
	function setupPair() {
		const ctx = {
			start: null as unknown as (fn: () => void) => void,
			start2: null as unknown as (fn: () => void) => void,
			setCount: null as unknown as (n: number) => void,
			setData: null as unknown as (promise: Promise<string> | null) => void,
		};
		function First() {
			const [isPending, start] = useTransition();
			ctx.start = start;
			return h('u', null, isPending ? '*' : '-');
		}
		function Second() {
			const [isPending, start] = useTransition();
			ctx.start2 = start;
			return h('u', null, isPending ? '+' : '.');
		}
		function Counter() {
			const [count, setCount] = useState(0);
			ctx.setCount = setCount;
			return h('i', null, String(count));
		}
		function App({ label, promise }: Props) {
			return h(
				'div',
				null,
				h('em', null, `${label} `),
				h(First, null),
				h(Second, null),
				h(Counter, null),
				h(
					Suspense,
					{ fallback: h('s', null, 'fallback') },
					promise ? h(Lazy, { promise }) : h('b', null, 'none'),
				),
			);
		}
		function Other() {
			const [promise, setData] = useState<Promise<string> | null>(null);
			ctx.setData = setData;
			return h(
				Suspense,
				{ fallback: 'fallback' },
				promise ? h(Lazy, { promise }) : h('b', null, 'idle'),
			);
		}
		const main = mount(App, { label: 'v1', promise: null });
		const other = mount(Other, {});
		const render = (label: string, promise: Promise<string> | null) =>
			main.root.render(App, { label, promise });
		return { ctx, main, other, render };
	}

	it('holds its same-root hook update with the request, without tearing', async () => {
		const { ctx, main, render } = setupPair();
		const data = deferred();
		await act(async () =>
			ctx.start(() => {
				ctx.setCount(1);
				render('v2', data.promise);
			}),
		);
		expect(main.container.textContent).toBe('v1 *.0none');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(main.container.textContent).toBe('v2 -.1ready');
	});

	it('does not tie a later request to a committed request whose transition waits elsewhere', async () => {
		const { ctx, main, other, render } = setupPair();
		const never = deferred();
		await act(async () =>
			ctx.start(() => {
				render('v2', null);
				ctx.setData(never.promise);
			}),
		);
		// The request committed; the other root keeps the transition pending.
		expect(main.container.textContent).toBe('v2 *.0none');
		expect(other.container.textContent).toBe('idle');

		await act(async () => ctx.start2(() => render('v3', null)));
		expect(main.container.textContent).toBe('v3 *.0none');
	});

	it('ends with an urgent root.render once its other held work resolves', async () => {
		const { ctx, main, other, render } = setupPair();
		const never = deferred();
		const data = deferred();
		await act(async () =>
			ctx.start(() => {
				ctx.setData(data.promise);
				render('v2', never.promise);
			}),
		);
		await act(async () => render('v3', null));
		expect(main.container.textContent).toBe('v3 *.0none');
		expect(other.container.textContent).toBe('idle');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(main.container.textContent).toBe('v3 -.0none');
		expect(other.container.textContent).toBe('ready');
	});
});

it('shows the cue of a second transition whose request supersedes a held one', async () => {
	let first!: (fn: () => void) => void;
	let second!: (fn: () => void) => void;
	function App({ label, promise }: Props) {
		const [pending1, start1] = useTransition();
		const [pending2, start2] = useTransition();
		first = start1;
		second = start2;
		return h(
			'div',
			null,
			`${label} `,
			pending1 ? '*' : '-',
			pending2 ? '+' : '.',
			h(Suspense, { fallback: 'fallback' }, promise ? h(Lazy, { promise }) : 'none'),
		);
	}
	const { root, container } = mount(App, { label: 'v1', promise: null });
	const never = deferred();
	const data = deferred();

	await act(async () => first(() => root.render(App, { label: 'v2', promise: never.promise })));
	expect(container.textContent).toBe('v1 *.none');

	await act(async () => second(() => root.render(App, { label: 'v3', promise: data.promise })));
	expect(container.textContent).toBe('v1 *+none');

	await act(async () => data.resolve('ready'));
	await act(async () => {});
	expect(container.textContent).toBe('v3 -.ready');
});

describe.each([
	['both in a Suspense boundary', true, true],
	['both at the root', false, false],
	['A in a boundary and B at the root', true, false],
	['A at the root and B in a boundary', false, true],
])('a transition that root.renders two roots that suspend %s', (_, boundaryA, boundaryB) => {
	// Each root shows its label, its own useTransition indicator and its data,
	// suspending in a boundary or, without one, at the root. The transition starts
	// from root B's hook, so B's indicator shows whether the transition is still
	// pending while root A's request is superseded.
	function setupRoots() {
		const starts: Record<string, (fn: () => void) => void> = {};
		function App({ label, promise }: Props) {
			const [isPending, start] = useTransition();
			starts[label[0]] = start;
			const content = promise ? h(Lazy, { promise }) : 'none';
			return h(
				'div',
				null,
				`${label} `,
				isPending ? '*' : '-',
				(label[0] === 'A' ? boundaryA : boundaryB)
					? h(Suspense, { fallback: 'fallback' }, content)
					: content,
			);
		}
		const a = mount(App, { label: 'A1', promise: null });
		const b = mount(App, { label: 'B1', promise: null });
		const dataA = deferred();
		const dataB = deferred();
		const render = (handle: typeof a, label: string, promise: Promise<string> | null) =>
			handle.root.render(App, { label, promise });
		const text = () => `${a.container.textContent} | ${b.container.textContent}`;
		const start = async () => {
			await act(async () =>
				starts.B(() => {
					render(a, 'A2', dataA.promise);
					render(b, 'B2', dataB.promise);
				}),
			);
			expect(text()).toBe('A1 -none | B1 *none');
		};
		return { a, b, starts, dataA, dataB, render, text, start };
	}

	it('keeps the other root held and pending when an urgent root.render supersedes one', async () => {
		const t = setupRoots();
		await t.start();
		await act(async () => t.render(t.a, 'A3', null));
		await act(async () => {});
		expect(t.text()).toBe('A3 -none | B1 *none');

		await act(async () => t.dataB.resolve('ready'));
		await act(async () => {});
		expect(t.text()).toBe('A3 -none | B2 -ready');
	});

	it('keeps the other root held and pending when a later transition supersedes one', async () => {
		// OCTANE DIVERGENCE: the later transition entangles with the held one, so
		// root A's indicator stays pending with it. React keeps each root's lanes
		// apart and shows `A3 -none` here.
		const t = setupRoots();
		await t.start();
		await act(async () => t.starts.A(() => t.render(t.a, 'A3', null)));
		expect(t.text()).toBe('A3 *none | B1 *none');

		await act(async () => t.dataB.resolve('ready'));
		await act(async () => {});
		expect(t.text()).toBe('A3 -none | B2 -ready');
	});

	it('keeps the other root held and pending when one root unmounts', async () => {
		const t = setupRoots();
		await t.start();
		forget(t.a.root);
		await act(async () => t.a.root.unmount());
		await act(async () => {});
		expect(t.text()).toBe(' | B1 *none');

		await act(async () => t.dataB.resolve('ready'));
		await act(async () => {});
		expect(t.text()).toBe(' | B2 -ready');
	});

	it.each([
		['A', 'B'],
		['B', 'A'],
	])('commits each root when its data resolves, %s first', async (firstRoot) => {
		// OCTANE DIVERGENCE: isPending stays raised until the whole transition
		// commits. React lets root B's indicator fall once B commits.
		const t = setupRoots();
		await t.start();
		const [first, second] = firstRoot === 'A' ? [t.dataA, t.dataB] : [t.dataB, t.dataA];
		await act(async () => first.resolve('ready'));
		await act(async () => {});
		expect(t.text()).toBe(firstRoot === 'A' ? 'A2 -ready | B1 *none' : 'A1 -none | B2 *ready');

		await act(async () => second.resolve('ready'));
		await act(async () => {});
		expect(t.text()).toBe('A2 -ready | B2 -ready');
	});
});

describe.each([
	['in a Suspense boundary', true],
	['at the root', false],
])('a transition that renders two roots, each held %s', (_, boundary) => {
	// Superseding one root's request leaves the other root's held request alone.
	it.each([
		['an urgent root.render replaces one', (a: ReturnType<typeof setup>) => a.render('v3', null)],
		[
			'a later transition root.render replaces one',
			(a: ReturnType<typeof setup>) => a.start2(() => a.render('v3', null)),
		],
		[
			'one unmounts',
			(a: ReturnType<typeof setup>) => {
				forget(a.root);
				a.root.unmount();
			},
		],
	])('keeps the other root pending when %s', async (__, supersede) => {
		const a = setup(boundary);
		const b = setup(boundary);
		const never = deferred();
		const data = deferred();
		await act(async () =>
			b.start(() => {
				a.render('v2', never.promise);
				b.render('v2', data.promise);
			}),
		);
		expect(a.container.textContent).toBe('v1 -.none');
		expect(b.container.textContent).toBe('v1 *.none');

		await act(async () => supersede(a));
		await act(async () => {});
		expect(b.container.textContent).toBe('v1 *.none');

		await act(async () => data.resolve('ready'));
		await act(async () => {});
		expect(b.container.textContent).toBe('v2 -.ready');
		expect(b.log.filter((entry) => !entry.includes(' B'))).toEqual([
			'v1 idle',
			'v1 pending',
			'v2 idle',
		]);
	});
});
