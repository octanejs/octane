// Behavioral ports from react/react#38728. References below are to
// https://github.com/react/react/blob/7e52f52e80bbfaad4a277140805ed4943cf28918/packages/react-reconciler/src/__tests__/ReactUseStoreConsistency-test.js
import { expect, it, onTestFinished, vi } from 'vitest';
import {
	cache,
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

function render(App: () => void) {
	const view = mount(App);
	onTestFinished(view.unmount);
	return view;
}

function transition(fn: () => void) {
	// Let a replacement retry held work in its own host task.
	return act(async () => {
		startTransition(fn);
	});
}

// Per ReactUseStoreConsistency-test.js:727.
it('reads one committed store and one updated store in the same component', async () => {
	const a = createStore(0);
	const b = createStore(0);
	const gate = deferred<void>();
	function App() @{
		const first = use(a);
		const pair = first + ':' + use(b);
		if (first === 1) use(gate.promise);
		<output>{pair}</output>
	}
	const view = render(App);
	await transition(() => a.update(1));
	await transition(() => b.update(1));
	expect(view.container.textContent).toBe('0:1');
	await act(() => gate.resolve());
	expect(view.container.textContent).toBe('1:1');
});

// Per ReactUseStoreConsistency-test.js:821,826,831.
it.each([
	// OCTANE DIVERGENCE: writes to one hook always commit together, like store writes.
	['hooks', 'Home'],
	['new boundary', 'Destination Loading'],
	['revealed boundary', 'Home'],
])('keeps related updates together during navigation with %s', async (mode, pending) => {
	const store = createStore(0);
	const gate = deferred<void>();
	const never = new Promise<void>(() => {});
	let start!: () => void, first!: () => void, second!: () => void, navigate!: () => void;
	function Detail({ value, companion }: { value: number; companion: number }) @{
		if (companion === 2) use(gate.promise);
		<output>{value + ':' + companion}</output>
	}
	function App() @{
		const [state, setState] = useState(0);
		const [b, setB] = useState(0);
		const [c, setC] = useState(0);
		const [companion, setCompanion] = useState(0);
		const [away, setAway] = useState(false);
		const write = mode === 'hooks' ? setState : store.update;
		const value = mode === 'hooks' ? state : use(store);
		useLayoutEffect(() => {
			start = () => setB(1);
			first = () => {
				write(1);
				setC(1);
			};
			second = () => {
				write(2);
				setCompanion(2);
			};
			navigate = () => {
				setB(2);
				setC(2);
				setAway(true);
			};
		}, []);
		if (b === 1 || c === 1) use(never);
		<Suspense fallback={<i>Outer</i>}>
			@if (away) {
				<>
					<span>{'Destination '}</span>
					@if (mode === 'new boundary') {
						<Suspense fallback={<i>Loading</i>}>
							<Detail value={value} companion={companion} />
						</Suspense>
					} @else {
						<Detail value={value} companion={companion} />
					}
				</>
			} @else {
				<p>Home</p>
			}
		</Suspense>
	}
	const view = render(App);
	// Navigation replaces both suspended updates, connecting the later companion write.
	await transition(start);
	await transition(first);
	await transition(second);
	expect(view.container.textContent).toBe('Home');
	await transition(navigate);
	expect(view.container.textContent).toBe(pending);
	await act(() => gate.resolve());
	expect(view.container.textContent).toBe('Destination 2:2');
});

// Per ReactUseStoreConsistency-test.js:836.
it('reduces a layout write from the newly committed value', async () => {
	const store = createStore(0, (n, amount: number) => n + amount);
	const commits: number[] = [];
	function Reader() @{
		const value = use(store);
		useLayoutEffect(() => {
			commits.push(value);
			if (value === 10) store.update(1);
		}, [value]);
		<output>{String(value)}</output>
	}
	const view = render(Reader);
	await transition(() => store.update(10));
	expect(commits).toEqual([0, 10, 11]);
	expect(view.container.textContent).toBe('11');
});

// Per ReactUseStoreConsistency-test.js:852.
// Suspend the second sibling to interrupt each pass without React's test scheduler.
it('keeps siblings in sync across repeated invalidations of a suspended render', async () => {
	const store = createStore(0, (n, amount: number) => n + amount);
	const ready = deferred<void>();
	const commits = new Set<string>();
	function Reader({ block }: { block: boolean }) @{
		const value = use(store);
		if (block && value > 0) use(ready.promise);
		useLayoutEffect(() => {
			if (value > 0) commits.add(view.container.textContent!);
		}, [value]);
		<span>{String(value)}</span>
	}
	function Pair() @{
		<>
			<Reader block={false} />/<Reader block={true} />
		</>
	}
	const view = render(Pair);
	for (let i = 0; i < 12; i++) {
		await transition(() => store.update(1));
		expect(view.container.textContent).toBe('0/0');
	}
	await act(() => ready.resolve());
	expect(view.container.textContent).toBe('12/12');
	expect([...commits]).toEqual(['12/12']);
});

// Per ReactUseStoreConsistency-test.js:873.
it('commits a queued action result with both its subscribed and its unread store', async () => {
	const summary = createStore(0);
	const detail = createStore(0);
	const first = deferred<void>();
	const second = deferred<void>();
	onTestFinished(() => second.resolve());
	const commits: string[] = [];
	async function action(_: number, next: number) {
		if (next === 1) await first.promise;
		else {
			summary.update(next);
			detail.update(next);
			await second.promise;
		}
		return next;
	}
	let dispatch!: (n: number) => void;
	function App() @{
		const [result, update] = useActionState(action, 0);
		const [show, setShow] = useState(false);
		const text = result + '/' + use(summary) + '/' + (show ? use(detail) : '-');
		useLayoutEffect(() => {
			dispatch = update;
			if (show) commits.push(text);
		}, [show, text]);
		<button onClick={() => setShow(true)}>{text}</button>
	}
	const view = render(App);
	await transition(() => {
		dispatch(1);
		dispatch(2);
	});
	await act(() => first.resolve());
	view.click('button');
	// OCTANE DIVERGENCE: separate turns can publish completed actions independently.
	expect(view.container.textContent).toBe('1/0/0');
	await act(() => second.resolve());
	expect(commits).toEqual(['1/0/0', '2/2/2']);
	expect(view.container.textContent).toBe('2/2/2');
});

// Per ReactUseStoreConsistency-test.js:920.
// OCTANE DIVERGENCE: queued dispatches start their own transitions, even after a native click.
it('holds a queued store write while its action result suspends', async () => {
	const store = createStore(0);
	const first = deferred<number>();
	const resource = deferred<void>();
	const commits: string[] = [];
	let dispatch!: (next: number) => void, reveal!: () => void;
	function action(_: number, next: number) {
		if (next === 1) return first.promise;
		store.update(next);
		return next;
	}
	function App() @{
		const [result, update] = useActionState(action, 0);
		const [show, setShow] = useState(false);
		useLayoutEffect(() => {
			dispatch = update;
			reveal = () => setShow(true);
		}, []);
		if (result === 2) use(resource.promise);
		const pair = result + '/' + (show ? use(store) : '-');
		useLayoutEffect(() => {
			if (show) commits.push(pair);
		}, [show, pair]);
		<button onClick={() => dispatch(2)}>{pair}</button>
	}
	const view = render(App);
	await transition(() => {
		dispatch(1);
	});
	await act(() => {
		(view.find('button') as HTMLButtonElement).click();
	});
	await act(() => first.resolve(0));
	await transition(reveal);
	expect(view.container.textContent).toBe('0/-');
	await act(() => resource.resolve());
	expect(commits).toEqual(['2/2']);
	expect(view.container.textContent).toBe('2/2');
});

// Per ReactUseStoreConsistency-test.js:960.
it('reveals hidden hook state with its companion store after suspension', async () => {
	const store = createStore(0);
	const gate = deferred<void>();
	const commits: string[] = [];
	let block!: () => void, advance!: () => void;
	function Reader() @{
		const [blocked, setBlocked] = useState(false);
		const [revision, setRevision] = useState(0);
		const pair = revision + '/' + use(store);
		if (blocked) use(gate.promise);
		useLayoutEffect(() => {
			block = () => setBlocked(true);
			advance = () => setRevision(2);
			commits.push(pair);
		}, [pair]);
		<output>{pair}</output>
	}
	function App() @{
		<Suspense fallback={<i>waiting</i>}>
			<Reader />
		</Suspense>
	}
	const view = render(App);
	flushSync(block);
	expect(view.find('i').textContent).toBe('waiting');
	await transition(() => store.update(1));
	await act(async () => {
		advance();
		store.update(2);
		gate.resolve();
	});
	expect(view.container.textContent).toBe('2/2');
	expect(commits).toEqual(['0/0', '2/2']);
});

// Per ReactUseStoreConsistency-test.js:1003.
it('subscribes both siblings even when the second shares a cached result', async () => {
	const store = createStore(0);
	const compute = vi.fn((value: number) => String(value));
	const format = cache(compute);
	function Child() @{
		<span>{format(use(store)) as string}</span>
	}
	function Pair() @{
		<>
			<Child />/<Child />
		</>
	}
	const view = render(Pair);
	expect(view.container.textContent).toBe('0/0');
	await act(() => store.update(1));
	expect(view.container.textContent).toBe('1/1');
	expect(compute.mock.calls).toEqual([[0], [1]]);
});

// Per ReactUseStoreConsistency-test.js:1022.
it('reveals the last revision while a transition started by its layout effect waits', async () => {
	const detail = createStore(0);
	const waiting = deferred<void>();
	function App() @{
		const [summary, setSummary] = useState(0);
		const [show, setShow] = useState(false);
		function advance(n: number) {
			startTransition(() => {
				setSummary(n);
				detail.update(n);
			});
		}
		useLayoutEffect(() => {
			if (summary === 1) advance(2);
		}, [summary]);
		if (summary === 2) use(waiting.promise);
		const text = summary + '/' + (show ? use(detail) : '-');
		<>
			<button class="advance" onClick={() => advance(1)} />
			<button class="show" onClick={() => setShow(true)}>
				{text}
			</button>
		</>
	}
	const view = render(App);
	await act(() => view.click('.advance'));
	expect(view.container.textContent).toBe('1/-');
	view.click('.show');
	expect(view.container.textContent).toBe('1/1');
	await act(() => waiting.resolve());
	expect(view.container.textContent).toBe('2/2');
});

// Per ReactUseStoreConsistency-test.js:1051.
it('retains undefined and null for an urgent first read after linking pending writes', async () => {
	const first = createStore<number | undefined>(undefined);
	const second = createStore<number | null>(null);
	const gate = deferred<void>();
	const commits: [boolean, boolean, boolean, number | undefined, number | null][] = [];
	let writeFirst!: () => void, writeSecond!: () => void, writeBoth!: () => void;
	function App() @{
		const [show, setShow] = useState(false);
		const [a, setA] = useState(false);
		const [b, setB] = useState(false);
		const [both, setBoth] = useState(false);
		useLayoutEffect(() => {
			writeFirst = () => {
				first.update(1);
				setA(true);
			};
			writeSecond = () => {
				second.update(2);
				setB(true);
			};
			writeBoth = () => {
				first.update(3);
				second.update(3);
				setBoth(true);
			};
		}, []);
		if (a || b) use(gate.promise);
		const pair = show ? ([use(first), use(second)] as const) : null;
		useLayoutEffect(() => {
			if (pair) commits.push([a, b, both, ...pair]);
		}, [show, a, b, both, pair]);
		<button onClick={() => setShow(true)} />
	}
	const view = render(App);
	await transition(writeFirst);
	await transition(writeSecond);
	await transition(writeBoth);
	view.click('button');
	expect(commits).toEqual([[false, false, false, undefined, null]]);
	await act(async () => gate.resolve());
	expect(commits).toEqual([
		[false, false, false, undefined, null],
		[true, true, true, 3, 3],
	]);
});

// Per ReactUseStoreConsistency-test.js:1101.
it('never reveals half a pair when an action restores the hidden value', async () => {
	const store = createStore(0);
	const gate = deferred<void>();
	const never = new Promise<void>(() => {});
	const commits = new Set<string>();
	let write!: (n: number) => void, block!: (v: boolean) => void;
	function Reader() @{
		const [n, set] = useState(0);
		const pair = n + '/' + use(store);
		useLayoutEffect(() => {
			write = (v) => {
				set(v);
				store.update(v);
			};
			commits.add(pair);
		}, [pair]);
		<output>{pair}</output>
	}
	function Gate() @{
		const [hidden, set] = useState(false);
		useLayoutEffect(() => {
			block = set;
		}, []);
		if (hidden) use(never);
		<Reader />
	}
	function App() @{
		<Suspense fallback={<i>waiting</i>}>
			<Gate />
		</Suspense>
	}
	const view = render(App);
	flushSync(() => block(true));
	expect(view.find('i').textContent).toBe('waiting');
	await act(async () => {
		startTransition(() => write(1));
		await Promise.resolve();
		startTransition(() => {
			write(0);
			return gate.promise;
		});
	});
	flushSync(() => block(false));
	expect(view.container.textContent).toBe('0/0');
	await act(() => gate.resolve());
	expect(view.container.textContent).toBe('0/0');
	expect([...commits]).toEqual(['0/0']);
});

// Per ReactUseStoreConsistency-test.js:1155.
it('rejects reading a store inside a cached function', () => {
	const store = createStore(1);
	const read = cache(() => use(store));
	function Child() @{
		<output>{String(read())}</output>
	}
	expect(() => mount(Child)).toThrow(/cannot be called inside a function wrapped by `cache\(\)`/);
});

// Per ReactUseStoreConsistency-test.js:1174.
// OCTANE DIVERGENCE: flushSync drains both priorities, including the explicit transition.
it('publishes urgent state with its store when flushSync also drains a transition', () => {
	const store = createStore(0);
	const commits: string[] = [];
	function App() @{
		const [urgent, setUrgent] = useState(0);
		const [slow, setSlow] = useState(0);
		const text = urgent + '/' + slow + '/' + use(store);
		function write() {
			store.update(1);
			setUrgent(1);
			startTransition(() => setSlow(1));
		}
		useLayoutEffect(() => {
			commits.push(text);
		}, [text]);
		<button onClick={write}>{text}</button>
	}
	const view = render(App);
	view.click('button');
	expect(commits).toEqual(['0/0/0', '1/1/1']);
});

// Per ReactUseStoreConsistency-test.js:1207.
it.each(['owner', 'child'])(
	'applies an optimistic increment to the committed value on the first read in the %s',
	async (reader) => {
		const count = createStore(0);
		const commits: string[] = [];
		const ready = deferred<void>();
		onTestFinished(() => ready.resolve());
		function Child({ increment }: { increment: number }) @{
			const base = use(count);
			const value = base + increment;
			if (base === 1 && value === 1) use(ready.promise);
			useLayoutEffect(() => {
				commits.push(base + '/' + value);
			}, [base, value]);
			<span>{String(value)}</span>
		}
		function App() @{
			const [show, setShow] = useState(false);
			const base = show && reader === 'owner' ? use(count) : 0;
			const [value, add] = useOptimistic(base);
			function click() {
				setShow(true);
				startTransition(() => add((n) => n + 1));
				count.update(1);
			}
			if (base === 1 && value === 1) use(ready.promise);
			useLayoutEffect(() => {
				if (show && reader === 'owner') commits.push(base + '/' + value);
			}, [show, base, value]);
			<button onClick={click}>
				@if (show && reader === 'child') {
					<Child increment={value} />
				} @else {
					<>{String(value)}</>
				}
			</button>
		}
		const view = render(App);
		(view.find('button') as HTMLButtonElement).click();
		await Promise.resolve();
		expect(view.container.textContent).toBe('1');
		await act(async () => {});
		expect(view.container.textContent).toBe('1');
		await act(() => ready.resolve());
		expect(view.container.textContent).toBe('1');
		expect(commits).toEqual(['0/1', '1/1']);
	},
);

it.each([false, true])(
	'keeps an action pending while its result suspends (store: %s)',
	async (writes) => {
		const store = createStore(0);
		const gate = deferred<void>();
		const resource = deferred<void>();
		onTestFinished(() => resource.resolve());
		let run!: () => void;
		function App() @{
			const [result, dispatch, pending] = useActionState(async () => {
				await gate.promise;
				if (writes) store.update(1);
				return 1;
			}, 0);
			if (result === 1) use(resource.promise);
			const text = (pending ? 'waiting' : 'ready') + result + (writes ? '/' + use(store) : '');
			useLayoutEffect(() => {
				run = dispatch;
			}, []);
			<p>{text}</p>
		}
		const view = render(App);
		await transition(() => {
			run();
		});
		expect(view.container.textContent).toBe(writes ? 'waiting0/0' : 'waiting0');
		await act(async () => gate.resolve());
		expect(view.container.textContent).toBe(writes ? 'waiting0/0' : 'waiting0');
		await act(async () => resource.resolve());
		expect(view.container.textContent).toBe(writes ? 'ready1/1' : 'ready1');
	},
);
