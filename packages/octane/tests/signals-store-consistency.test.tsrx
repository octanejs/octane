// Behavioral ports of https://github.com/react/react/blob/7e52f52e80bbfaad4a277140805ed4943cf28918/packages/react-reconciler/src/__tests__/ReactUseStoreConsistency-test.js
import { expect, it, onTestFinished } from 'vitest';
import {
	flushSync,
	startTransition,
	Suspense,
	use,
	useActionState,
	useLayoutEffect,
	useOptimistic,
	useState,
} from 'octane';
import { createStore } from 'octane/signals/client';
import { act, mount } from './_helpers';
import { deferred } from './_fixtures/signals-async-controls.js';

function Peer({ pending }: { pending?: Promise<void> }) @{
	if (pending) use(pending);
	<div>{pending ? 'done' : 'ready'}</div>
}

// Per ReactUseStoreConsistency-test.js:1237.
it('keeps a first read consistent with state while another root holds an older transition', async () => {
	const detail = createStore(0);
	const pending = deferred<void>();
	onTestFinished(() => pending.resolve());
	const commits: string[] = [];
	let update!: (n: number) => void;
	let reveal!: () => void;
	function App() @{
		const [revision, set] = useState(0);
		const [visible, show] = useState(false);
		const text = revision + '/' + (visible ? use(detail) : '-');
		useLayoutEffect(() => {
			update = set;
			reveal = () => show(true);
			commits.push(text);
		}, [text]);
		<output>{text}</output>
	}
	const view = mount(App);
	onTestFinished(view.unmount);
	const peer = mount(Peer, {});
	onTestFinished(peer.unmount);
	await act(() =>
		startTransition(() => {
			detail.update(1);
			peer.root.render(Peer, { pending: pending.promise });
		}),
	);
	await act(() =>
		startTransition(() => {
			update(2);
			detail.update(2);
		}),
	);
	expect(view.container.textContent).toBe('2/-');
	flushSync(reveal);
	expect(commits).toEqual(['0/-', '2/-', '2/2']);
	expect(peer.container.textContent).toBe('ready');
	await act(() => pending.resolve());
	expect(peer.container.textContent).toBe('done');
});

// https://github.com/react/react/blob/d78144c0bc14ebd3ea4b67bb242075c9a36a1783/packages/react-reconciler/src/__tests__/ReactUseStoreRoots-test.js#L159-L218
// Neither store has a reader when the second event overlaps the navigation.
it.each([
	[1, 'before', 'event'],
	[1, 'after', 'event'],
	[2, 'before', 'event'],
	[2, 'after', 'event'],
	[2, 'before', 'flushSync'],
	[2, 'after', 'layout'],
	[2, 'before', 'layout'],
	[2, 'before', 'earlier event'],
	[2, 'after', 'later event'],
	[2, 'after', 'same event'],
	[2, 'after', 'immediate reveal'],
	[1, 'unrelated', 'event'],
] as const)(
	'reveals unread stores together (shared=%i, %s detail, %s)',
	async (second, order, mode) => {
		const shared = createStore(0);
		const detail = createStore(0);
		const unrelated = createStore(0);
		const pending = deferred<void>();
		onTestFinished(() => pending.resolve());
		const commits: [boolean, string][] = [];
		let navigate!: () => void;
		let reveal!: () => void;
		function App() @{
			const [page, setPage] = useState(false);
			const [show, setShow] = useState(false);
			if (page) use(pending.promise);
			const text = show ? [use(shared), use(detail), use(unrelated)].join('/') : '-';
			useLayoutEffect(() => {
				navigate = () => setPage(true);
				reveal = () => setShow(true);
				commits.push([page, text]);
			}, [page, text]);
			<output>{text}</output>
		}
		function write() {
			if (order === 'before') shared.update(second);
			detail.update(2);
			if (order === 'after') shared.update(second);
		}
		function WriteOnMount() @{
			useLayoutEffect(write, []);
			<span />
		}
		const written = deferred<void>();
		function SplitWrite() @{
			const [n, setN] = useState(0);
			useLayoutEffect(() => {
				shared.update(second);
				// Wake the writer so detail joins the active drain, not the queue.
				setN(1);
				detail.update(2);
				written.resolve();
			}, []);
			<span>{n as number}</span>
		}
		const view = mount(App);
		onTestFinished(view.unmount);
		await act(() =>
			startTransition(() => {
				shared.update(1);
				navigate();
			}),
		);
		if (mode === 'layout' && order === 'before') {
			const writer = mount(Peer, {});
			onTestFinished(writer.unmount);
			writer.root.render(SplitWrite);
			await written.promise;
		} else if (mode === 'layout') {
			const writer = mount(WriteOnMount);
			onTestFinished(writer.unmount);
			await act(() => {});
		} else if (mode === 'flushSync') await act(() => flushSync(write));
		else if (mode === 'immediate reveal') {
			await act(() => {
				write();
				flushSync(reveal);
			});
			expect(view.container.textContent).toBe('0/0/0');
		} else if (mode === 'earlier event') {
			unrelated.update(3);
			await Promise.resolve();
			write();
		} else if (mode === 'later event' || mode === 'same event') {
			write();
			if (mode === 'later event') await Promise.resolve();
			unrelated.update(3);
		} else await act(write);
		if (mode === 'earlier event' || mode === 'later event' || mode === 'same event') {
			await act(() => {});
		} else await act(() => unrelated.update(3));
		if (mode !== 'immediate reveal') await act(() => flushSync(reveal));
		const preview = mode === 'same event' ? '0/0/0' : order === 'unrelated' ? '0/2/3' : '0/0/3';
		expect(view.container.textContent).toBe(preview);
		await act(() => pending.resolve());
		const final = second + '/2/3';
		expect(commits).toEqual([
			[false, '-'],
			...(mode === 'immediate reveal' ? [[false, '0/0/0']] : []),
			[false, preview],
			[true, final],
		]);
		expect(view.container.textContent).toBe(final);
	},
);

function createPair(blocked: (revision: number) => boolean, initialDetail = 0) {
	const summary = createStore(0);
	const detail = createStore(initialDetail);
	const gate = deferred<void>();
	onTestFinished(() => gate.resolve());
	const commits: string[] = [];
	let reveal!: () => void;
	function App() @{
		const [visible, show] = useState(false);
		const n = use(summary);
		const text = n + '/' + (visible ? use(detail) : '-');
		if (blocked(n)) use(gate.promise);
		useLayoutEffect(() => {
			reveal = () => show(true);
			commits.push(text);
		}, [text]);
		<output>{text}</output>
	}
	return { summary, detail, gate, commits, reveal: () => reveal(), App };
}

function mountPair(blocked: (n: number) => boolean, initialDetail = 0) {
	const pair = createPair(blocked, initialDetail);
	const view = mount(pair.App);
	onTestFinished(view.unmount);
	return { ...pair, view };
}

it('keeps an unread layout write with a mounted reader that suspends next', async () => {
	const { summary, detail, gate, reveal, commits, view } = mountPair((n) => n === 1);
	function Writer() @{
		useLayoutEffect(() => {
			detail.update(1);
			summary.update(1);
		}, []);
		<span />
	}
	const writer = mount(Writer);
	onTestFinished(writer.unmount);
	await act(() => {});
	flushSync(reveal);
	expect(view.container.textContent).toBe('0/0');
	await act(() => gate.resolve());
	expect(commits).toEqual(['0/-', '0/0', '1/1']);
});

// Per ReactUseStoreConsistency-test.js:1287,1332,1337. Octane retains the
// committed signal even when a peer root is still pending. A first reader
// may show the previous pair, never just the newer detail.
it.each(['summary first', 'detail first', 'late shared first', 'late detail first', 'explicit'])(
	'reveals the committed pair during a suspended replacement (%s)',
	async (order) => {
		const late = order.startsWith('late');
		const { summary, detail, gate, commits, reveal, view } = mountPair(
			(n) => n === 2,
			late ? 1 : 0,
		);
		const shared = late ? createStore(0) : detail;
		const peer = mount(Peer, {});
		onTestFinished(peer.unmount);
		await act(() => {
			summary.update(1);
			shared.update(1);
			startTransition(() => peer.root.render(Peer, { pending: gate.promise }));
		});
		expect(view.container.textContent).toBe('1/-');
		function replace() {
			if (order === 'detail first') detail.update(2);
			summary.update(2);
			if (order === 'late shared first') shared.update(2);
			if (order !== 'detail first') detail.update(2);
			if (order === 'late detail first') shared.update(2);
		}
		await act(() => (order === 'explicit' ? startTransition(replace) : replace()));
		flushSync(reveal);
		expect(view.container.textContent).toBe('1/1');
		expect(peer.container.textContent).toBe('ready');
		await act(() => gate.resolve());
		expect(commits).toEqual(['0/-', '1/-', '1/1', '2/2']);
	},
);

it('stops a synchronous replacement when the root suspends again', async () => {
	const first = deferred<void>();
	const second = deferred<void>();
	onTestFinished(() => first.resolve());
	onTestFinished(() => second.resolve());
	const store = createStore(0);
	let attempts = 0;
	function App() @{
		const n = use(store);
		if (n === 1) use(first.promise);
		// Bound the repro: a live hold iterator can revisit a reinserted root.
		if (n === 2 && ++attempts < 5) use(second.promise);
		<p>{String(n)}</p>
	}
	const view = mount(App);
	onTestFinished(view.unmount);
	await act(() => store.update(1));
	flushSync(() => store.update(2));
	expect(view.container.textContent).toBe('0');
	expect(attempts).toBeGreaterThan(0);
	await act(() => second.resolve());
	expect(view.container.textContent).toBe('2');
	await act(() => first.resolve());
	expect(view.container.textContent).toBe('2');
});

// Per ReactUseStoreConsistency-test.js:1558.
it('reveals the last committed pair after two rounds of overlapping writes', async () => {
	const { summary, detail, gate, commits, reveal, view } = mountPair((n) => n === 1 || n >= 3);
	for (const n of [1, 2, 3, 4]) {
		await act(async () => {
			detail.update(n);
			summary.update(n);
		});
	}
	flushSync(reveal);
	expect(view.container.textContent).toBe('2/2');
	await act(() => gate.resolve());
	expect(commits).toEqual(['0/-', '2/-', '2/2', '4/4']);
});

it.each([
	['roots', 'first'],
	['roots', 'second'],
	['boundaries', 'first'],
	['boundaries', 'second'],
])('reveals independent %s without tearing (%s pair resolves first)', async (layout, order) => {
	const a = createPair((n) => n === 1);
	const b = createPair((n) => n === 1);
	const Left = a.App;
	const Right = b.App;
	function Screen() @{
		<>
			<Suspense fallback={<i>left</i>}>
				<Left />
			</Suspense>
			<Suspense fallback={<i>right</i>}>
				<Right />
			</Suspense>
		</>
	}
	if (layout === 'roots') {
		onTestFinished(mount(Left).unmount);
		onTestFinished(mount(Right).unmount);
	} else onTestFinished(mount(Screen).unmount);
	await act(() => {
		a.summary.update(1);
		a.detail.update(1);
		b.summary.update(1);
		b.detail.update(1);
	});
	flushSync(() => {
		a.reveal();
		b.reveal();
	});
	const [ready, waiting] = order === 'first' ? [a, b] : [b, a];
	const hidden = ['0/-', '0/0'];
	const shown = [...hidden, '1/1'];
	expect(ready.commits).toEqual(hidden);
	await act(() => ready.gate.resolve());
	expect(ready.commits).toEqual(shown);
	expect(waiting.commits).toEqual(hidden);
	await act(() => waiting.gate.resolve());
	expect(waiting.commits).toEqual(shown);
});

it.each(['before', 'after'])(
	'keeps a first read %s a later action behind both waits',
	async (order) => {
		const { summary, detail, gate, reveal, view, commits } = mountPair((n) => n === 1);
		const action = deferred<void>();
		onTestFinished(() => action.resolve());
		await act(() => {
			summary.update(1);
			detail.update(1);
		});
		if (order === 'before') flushSync(reveal);
		await act(() =>
			startTransition(() => {
				detail.update(2);
				return action.promise;
			}),
		);
		if (order === 'after') flushSync(reveal);
		expect(view.container.textContent).toBe('0/0');
		await act(() => gate.resolve());
		expect(view.container.textContent).toBe('0/0');
		await act(() => action.resolve());
		expect(commits).toEqual(['0/-', '0/0', '1/2']);
	},
);

it('lets independent readers commit and releases the unseen write on unmount', async () => {
	const { summary, detail, view } = mountPair((n) => n === 1);
	const other = createStore(0);
	const late = createStore(0);
	function Other() @{
		<p>{String(use(other))}</p>
	}
	const peer = mount(Other);
	onTestFinished(peer.unmount);
	await act(() => {
		summary.update(1);
		other.update(1);
		late.update(1);
		detail.update(1);
	});
	expect(view.container.textContent).toBe('0/-');
	expect(peer.container.textContent).toBe('1');
	function Late() @{
		<p>{String(use(late))}</p>
	}
	await act(() => peer.root.render(Late));
	expect(peer.container.textContent).toBe('1');
	const action = deferred<void>();
	onTestFinished(() => action.resolve());
	await act(async () => {
		startTransition(() => {
			late.update(2);
			return action.promise;
		});
	});
	flushSync(() => peer.root.render(Late));
	expect(peer.container.textContent).toBe('1');
	await act(() => action.resolve());
	expect(peer.container.textContent).toBe('2');
	await act(() => view.unmount());
	function Detail() @{
		<p>{String(use(detail))}</p>
	}
	await act(() => peer.root.render(Detail));
	expect(peer.container.textContent).toBe('1');
	await act(() => detail.update(2));
	expect(peer.container.textContent).toBe('2');
});

// Per ReactUseStoreConsistency-test.js:1394.
it('unblocks a suspended first reader without waiting for its original resource', async () => {
	const value = createStore(new Promise<string>(() => {}));
	const action = deferred<void>();
	onTestFinished(() => action.resolve());
	function Page() @{
		const text = use(use(value));
		<p>{text as string}</p>
	}
	const view = mount(Peer, {});
	onTestFinished(view.unmount);
	await act(() =>
		startTransition(() => {
			value.update(Promise.resolve('new page'));
			return action.promise;
		}),
	);
	await act(() => view.root.render(Page));
	expect(view.container.textContent).toBe('ready');
	await act(() => action.resolve());
	expect(view.container.textContent).toBe('new page');
});

// Per ReactUseStoreConsistency-test.js:1421,1426,1431. Use one queue of object
// updates for the class case: Octane has function components only.
// A suspended page defers a local update or optimistic revert. When the
// action writes the store after await, the primary content reveals both.
it.each(['hooks', 'object state', 'optimistic'])(
	'reveals both sides of a deferred action with %s',
	async (mode) => {
		const optimistic = mode === 'optimistic';
		const detail = createStore(0);
		const pending = deferred<void>();
		onTestFinished(() => pending.resolve());
		const commits: string[] = [];
		let navigate!: (page: number) => void;
		let update!: (n: number) => void;
		function Read({ revision, page }: { revision: number; page: number }) @{
			const text = revision + '/' + use(detail);
			if (page === 1) use(pending.promise);
			useLayoutEffect(() => {
				commits.push(text);
			}, [text]);
			<output>{text}</output>
		}
		function Page() @{
			const [n, set] = useState(0);
			const [temp, add] = useOptimistic(0);
			const [page, setPage] = useState(0);
			useLayoutEffect(() => {
				update = optimistic ? add : set;
				navigate = setPage;
			}, []);
			<Read revision={optimistic ? temp : n} page={page} />
		}
		function ObjectPage() @{
			const [state, set] = useState({ revision: 0, page: 0 });
			useLayoutEffect(() => {
				update = (revision) => set((prev) => ({ ...prev, revision }));
				navigate = (page) => set((prev) => ({ ...prev, page }));
			}, []);
			<Read {...state} />
		}
		const Body = mode === 'object state' ? ObjectPage : Page;
		function Screen() @{
			<Suspense fallback={<i>Loading</i>}>
				<Body />
			</Suspense>
		}
		const view = mount(Screen);
		onTestFinished(view.unmount);
		await act(async () => {
			startTransition(async () => {
				update(1);
				await pending.promise;
				detail.update(1);
			});
		});
		const before = optimistic ? '1/0' : '0/0';
		const after = optimistic ? '0/1' : '1/1';
		expect(view.container.textContent).toBe(before);
		flushSync(() => navigate(1));
		expect(view.find('i').textContent).toBe('Loading');
		commits.length = 0;
		await act(async () => {
			pending.resolve();
			await pending.promise;
			await Promise.resolve();
			navigate(2);
		});
		expect(view.container.textContent).toBe(after);
		expect(commits).toContain(after);
		for (const text of commits) expect([before, after]).toContain(text);
	},
);

// Per ReactUseStoreConsistency-test.js:1506. Octane commits queued action
// results separately. The first can commit, but the second must wait for
// the resource. A child can reveal detail without retrying the parent.
it.each(['parent', 'child'])(
	'waits for the suspended action result on a %s reveal',
	async (reader) => {
		const summary = createStore(0);
		const detail = createStore(0);
		const first = deferred<void>();
		const second = deferred<void>();
		const resource = deferred<void>();
		onTestFinished(() => resource.resolve());
		const commits: string[] = [];
		let dispatch!: (n: number) => void;
		let reveal!: () => void;
		async function action(_: number, next: number) {
			if (next === 1) await first.promise;
			else {
				await second.promise;
				summary.update(next);
				detail.update(next);
			}
			return next;
		}
		function Detail({ prefix, visible }: { prefix: string; visible: boolean }) @{
			const [show, setShow] = useState(false);
			const text = prefix + '/' + (visible || show ? use(detail) : '-');
			useLayoutEffect(() => {
				if (reader === 'child') reveal = () => setShow(true);
				commits.push(text);
			}, [text]);
			<output>{text}</output>
		}
		function App() @{
			const [result, update] = useActionState(action, 0);
			const [show, setShow] = useState(false);
			if (result === 2) use(resource.promise);
			const prefix = result + '/' + use(summary);
			useLayoutEffect(() => {
				dispatch = update;
				if (reader === 'parent') reveal = () => setShow(true);
			}, [prefix]);
			<Detail prefix={prefix} visible={show} />
		}
		const view = mount(App);
		onTestFinished(view.unmount);
		await act(() =>
			startTransition(() => {
				dispatch(1);
				dispatch(2);
			}),
		);
		await act(async () => first.resolve());
		await act(async () => second.resolve());
		flushSync(reveal);
		expect(view.container.textContent).toBe('1/0/0');
		await act(async () => resource.resolve());
		expect(view.container.textContent).toBe('2/2/2');
		expect(commits).toEqual(['0/0/-', '1/0/-', '1/0/0', '2/2/2']);
	},
);
