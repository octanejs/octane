// Behavioral ports of react/react#38728. Cases refer to
// https://github.com/react/react/blob/7e52f52e80bbfaad4a277140805ed4943cf28918/packages/react-reconciler/src/__tests__/ReactUseStoreConsistency-test.js
import { expect, it, onTestFinished, vi } from 'vitest';
import {
	Activity,
	createRoot,
	flushSync,
	startTransition,
	use,
	useLayoutEffect,
	useRef,
	useState,
	useTransition,
} from 'octane';
import { createScope } from 'octane/signals';
import { createStore, SignalWriteError, type Store } from 'octane/signals/client';
import { act, mount } from './_helpers';
import { deferred } from './_fixtures/signals-async-controls.js';

function Reader({ store }: { store: Store<number> }) @{
	<output>{String(use(store))}</output>
}

function Pair({
	store,
	layouts,
	blocked,
}: {
	store: Store<number>;
	layouts: string[];
	blocked?: Promise<void>;
}) @{
	const ref = useRef<HTMLDivElement>(null);
	const value = use(store);
	if (value === 10 && blocked) use(blocked);
	useLayoutEffect(() => {
		layouts.push(ref.current!.textContent!);
	}, [value]);
	<div ref={ref}>
		<output>{String(value)}</output>/<Reader store={store} />
	</div>
}

function Control({ ready }: { ready: (start: typeof startTransition) => void }) @{
	const [, start] = useTransition();
	useLayoutEffect(() => ready(start), []);
	<></>
}

// Per ReactUseStoreConsistency-test.js:432,447.
it.each(['startTransition', 'useTransition', 'transition after implicit'])(
	'a first read in the same event skips a %s write',
	async (mode) => {
		const store = createStore(1);
		const layouts: string[] = [];
		const root = createRoot(document.createElement('div'));
		onTestFinished(() => root.unmount());
		let start!: typeof startTransition;
		function ready(fn: typeof startTransition) {
			start = fn;
		}
		if (mode === 'useTransition') await act(() => root.render(Control, { ready }));
		else start = startTransition;
		await act(() => {
			if (mode === 'transition after implicit') store.update(0);
			start(() => store.update(2));
			flushSync(() => root.render(Pair, { store, layouts }));
		});
		expect(layouts).toEqual(['1/1', '2/2']);
	},
);

it('preserves explicit priority when a signal links the transition before its first store write', async () => {
	const scope = createScope({ scopeKey: 'before-store' });
	onTestFinished(() => scope.dispose());
	const peer$ = scope.signal$('peer', 0);
	const store = createStore(1);
	const layouts: string[] = [];
	const root = createRoot(document.createElement('div'));
	onTestFinished(() => root.unmount());
	await act(() => {
		startTransition(() => peer$.set(1));
		startTransition(() => {
			peer$.set(2);
			store.update(2);
		});
		flushSync(() => root.render(Pair, { store, layouts }));
	});
	expect(layouts).toEqual(['1/1', '2/2']);
});

it('keeps a standalone write implicit when its reducer catches a rejected nested write', async () => {
	const other = createStore(0);
	const store = createStore(0, (n, amount: number) => {
		expect(() => other.update(amount)).toThrow(SignalWriteError);
		return n + amount;
	});
	const layouts: string[] = [];
	store.update(1);
	const view = mount(Pair, { store, layouts });
	onTestFinished(view.unmount);
	await act(() => {});
	expect(layouts).toEqual(['1/1']);
});

// Per ReactUseStoreConsistency-test.js:182,255.
it('waits for both actions even when the first write had no reader', async () => {
	const store = createStore(0);
	const first = deferred<void>();
	const second = deferred<void>();
	const layouts: string[] = [];
	onTestFinished(() => {
		first.resolve();
		second.resolve();
	});
	startTransition(() => {
		store.update(1);
		return first.promise;
	});
	const view = mount(Pair, { store, layouts });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('0/0');
	await act(() =>
		startTransition(() => {
			store.update(2);
			return second.promise;
		}),
	);
	await act(() => second.resolve());
	expect(layouts).toEqual(['0/0']);
	await act(() => first.resolve());
	expect(layouts).toEqual(['0/0', '2/2']);
});

// Per ReactUseStoreConsistency-test.js:493,497.
it.each(['before', 'after'])('a nested write %s await waits for the outer action', async (when) => {
	const store = createStore(1);
	const gate = deferred<void>();
	const layouts: string[] = [];
	const view = mount(Pair, { store, layouts });
	onTestFinished(view.unmount);
	onTestFinished(() => gate.resolve());
	await act(() =>
		startTransition(async () => {
			if (when === 'after') await Promise.resolve();
			startTransition(() => store.update(2));
			await gate.promise;
		}),
	);
	expect(layouts).toEqual(['1/1']);
	await act(() => gate.resolve());
	expect(layouts).toEqual(['1/1', '2/2']);
});

// Per ReactUseStoreConsistency-test.js:517,521.
it.each(['throw', 'rejection'])(
	'an action %s preserves accepted writes for the first reader',
	async (failure) => {
		const store = createStore(1);
		const error = new Error('action failed');
		const report = vi.fn();
		vi.stubGlobal('reportError', report);
		onTestFinished(() => {
			vi.unstubAllGlobals();
		});
		await act(() =>
			startTransition(() => {
				store.update(2);
				if (failure === 'rejection') return Promise.reject(error);
				throw error;
			}),
		);
		expect(report).toHaveBeenCalledWith(error);
		const view = mount(Pair, { store, layouts: [] });
		onTestFinished(view.unmount);
		expect(view.container.textContent).toBe('2/2');
	},
);

type Controls = {
	set?: (value: number | ((n: number) => number)) => void;
	block?: (value: number) => void;
};

function Comparison({
	store,
	controls,
	first,
	latest,
	layouts,
}: {
	store: Store<number>;
	controls: Controls;
	first: Promise<void>;
	latest: Promise<void> | undefined;
	layouts: string[];
}) @{
	const value = use(store);
	const [state, set] = useState(0);
	const [blocked, block] = useState(0);
	useLayoutEffect(() => {
		controls.set = set;
		controls.block = block;
	}, []);
	const text = value + '/' + state;
	useLayoutEffect(() => {
		layouts.push(text);
	}, [text]);
	if (blocked === 1 || state === 1 || value === 10) use(first);
	if (state === 11 && latest) use(latest);
	<output>{text}</output>
}

const add = (n: number, delta: number) => n + delta;

function mountComparison(store: Store<number>, latest?: Promise<void>) {
	const controls: Controls = {};
	const first = deferred<void>();
	const layouts: string[] = [];
	const view = mount(Comparison, { store, controls, layouts, first: first.promise, latest });
	onTestFinished(view.unmount);
	return { view, layouts, first, set: controls.set!, block: controls.block! };
}

// Per ReactUseStoreConsistency-test.js:287,369,378,420,426.
it.each([
	['replacement', 'ordinary'],
	['replacement', 'two waits'],
	['reduction', 'two waits'],
	['replacement', 'retry'],
	['reduction', 'retry'],
])('keeps a %s paired with state across suspended updates (%s)', async (kind, scenario) => {
	const reduce = kind === 'reduction';
	const store = reduce ? createStore(0, add) : createStore(0);
	const latest = scenario === 'retry' ? deferred<void>() : null;
	const { view, layouts, first, set, block } = mountComparison(store, latest?.promise);
	const write = (n: number) => {
		store.update(n);
		set(reduce ? (previous) => previous + n : n);
	};
	if (scenario === 'two waits') await act(async () => startTransition(() => block(1)));
	if (scenario !== 'ordinary') await act(async () => startTransition(() => write(1)));
	expect(layouts).toEqual(['0/0']);
	await act(async () => {
		if (scenario === 'ordinary') write(1);
		startTransition(() => {
			write(reduce ? 10 : 11);
			if (scenario === 'two waits') block(2);
		});
	});
	if (latest) {
		expect(layouts).toEqual(['0/0']);
		await act(() => first.resolve());
		expect(layouts).toEqual(['0/0']);
		await act(() => latest.resolve());
	}
	expect(layouts).toEqual(['0/0', '11/11']);
	expect(view.container.textContent).toBe('11/11');
});

// Per ReactUseStoreConsistency-test.js:652,696.
it.each(['replace', 'explicit', 'add'])(
	'keeps the suspended state update across later store writes (%s)',
	async (mode) => {
		const store =
			mode === 'add'
				? createStore(0, add)
				: mode === 'explicit'
					? createStore(0, (_: number, n: number) => n)
					: createStore(0);
		const { layouts, first, set } = mountComparison(store);
		await act(() =>
			startTransition(() => {
				store.update(1);
				set(1);
			}),
		);
		if (mode === 'add') await act(() => store.update(10));
		else {
			await act(() => flushSync(() => store.update(2)));
			await act(() => startTransition(() => store.update(3)));
		}
		expect(layouts).toEqual(['0/0']);
		await act(() => first.resolve());
		expect(layouts).toEqual(['0/0', mode === 'add' ? '11/1' : '3/1']);
	},
);

function OnRemoval({ store }: { store: Store<number> }) @{
	useLayoutEffect(() => () => store.update(11), []);
	<></>
}

function Cleanup({ store, layouts }: { store: Store<number>; layouts: string[] }) @{
	<>
		@if (use(store) === 0) {
			<OnRemoval store={store} />
		}
		<Pair store={store} layouts={layouts} />
	</>
}

// Per ReactUseStoreConsistency-test.js:525.
it('preserves the next write from a layout cleanup during commit', async () => {
	const store = createStore(0);
	const layouts: string[] = [];
	const view = mount(Cleanup, { store, layouts });
	onTestFinished(view.unmount);
	await act(() => startTransition(() => store.update(1)));
	expect(layouts).toEqual(['0/0', '1/1', '11/11']);
});

function HiddenMessage({ store }: { store: Store<Promise<string>> }) @{
	const text = use(use(store));
	<output>{text as string}</output>
}

function Hidden({ store, mode }: { store: Store<Promise<string>>; mode: 'hidden' | 'visible' }) @{
	<Activity mode={mode}>
		<HiddenMessage store={store} />
	</Activity>
}

// Per ReactUseStoreConsistency-test.js:688. The replacement, not the
// unresolved request from prerender, must supply the first visible content.
it('reveals a replacement resource after the first hidden reader suspended', async () => {
	const first = deferred<string>();
	const store = createStore(first.promise);
	const view = mount(Hidden, { store, mode: 'hidden' as const });
	onTestFinished(view.unmount);
	await act(() => store.update(Promise.resolve('ready')));
	view.update(Hidden, { store, mode: 'visible' as const });
	await act(() => {});
	expect(view.find('output').textContent).toBe('ready');
	await act(() => first.resolve('stale'));
	expect(view.find('output').textContent).toBe('ready');
});

// Per ReactUseStoreConsistency-test.js:48,245,250,556,600,605.
// Suspend the first reader before its sibling instead of yielding the scheduler.
it.each([
	['implicit', 'replacement'],
	['flushSync', 'replacement'],
	['implicit', 'reduction'],
	['flushSync', 'reduction'],
])('%s %s supersedes an incomplete pair', async (mode, kind) => {
	const reduce = kind === 'reduction';
	const blocked = deferred<void>();
	const reductions: number[] = [];
	const store = reduce
		? createStore(0, (n: number, v: number) => {
				reductions.push(n + v);
				return n + v;
			})
		: createStore(0);
	const layouts: string[] = [];
	const view = mount(Pair, { store, layouts, blocked: blocked.promise });
	onTestFinished(view.unmount);
	await act(() => {
		store.update(1);
		startTransition(() => store.update(reduce ? 9 : 10));
	});
	expect(layouts).toEqual(['0/0']);
	const write = () => store.update(reduce ? 1 : 11);
	if (mode === 'flushSync') flushSync(write);
	else await act(async () => write());
	expect(layouts).toEqual(['0/0', '11/11']);
	await act(() => blocked.resolve());
	expect(view.container.textContent).toBe('11/11');
	if (reduce) expect(reductions).toEqual([1, 10, 11]);
});

// Per ReactUseStoreConsistency-test.js:105,115,190. Urgent state commits
// must read the published store until its transition can finish.
it.each(['ordinary', 'flushSync', 'state only'])(
	'interrupts a suspended write with %s state',
	async (mode) => {
		const store = createStore(0);
		const { view, layouts, first, set } = mountComparison(store);
		const write = (n: number) => {
			store.update(n);
			set(n);
		};
		await act(async () => startTransition(() => write(10)));
		expect(layouts).toEqual(['0/0']);
		if (mode === 'flushSync') flushSync(() => write(2));
		else if (mode === 'ordinary') await act(async () => write(2));
		else flushSync(() => set(2));
		if (mode === 'state only') expect(layouts).toEqual(['0/0', '0/2']);
		else expect(layouts).toEqual(mode === 'flushSync' ? ['0/0', '2/2'] : ['0/0', '0/2', '2/2']);
		await act(() => first.resolve());
		expect(view.container.textContent).toBe(mode === 'state only' ? '10/2' : '2/2');
	},
);
