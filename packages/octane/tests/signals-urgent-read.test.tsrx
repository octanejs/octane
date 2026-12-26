import { expect, it, onTestFinished, vi } from 'vitest';
import {
	startTransition,
	Suspense,
	useCallback,
	useLayoutEffect,
	useState,
	useSyncExternalStore,
} from 'octane';
import { createScope, readSignalBinding, type SignalHandle } from 'octane/signals';
import { act, mount } from './_helpers';
import { deferred } from './_fixtures/signals-async-controls.js';

function Reader({ count$ }: { count$: SignalHandle<number> }) @{
	<output>{String(count$.get())}</output>
}

function Counter({
	count$,
	commit,
}: {
	count$: SignalHandle<number>;
	commit: (n: number) => void;
}) @{
	const [show, setShow] = useState(false);
	const count = count$.get();
	useLayoutEffect(() => {
		commit(count);
	}, null);
	<button onClick={() => setShow(true)}>
		{String(count)}
		@if (show) {
			<Reader count$={count$} />
		}
	</button>
}

for (const key of [null, 'count']) {
	it(`keeps an equal ${key === null ? 'keyless' : 'named'} derived read out of the next commit`, async () => {
		const scope = createScope({ scopeKey: 'equal' });
		onTestFinished(() => scope.dispose());
		const left$ = scope.signal$(null, 1);
		const right$ = scope.signal$(null, 1);
		const useLeft$ = scope.signal$(null, true);
		const count$ = scope.derived$(key, () => (useLeft$.get() ? left$ : right$).get());
		const commit = vi.fn();
		const view = mount(Counter, { count$, commit });
		onTestFinished(view.unmount);
		expect(view.container.textContent).toBe('1');
		commit.mockClear();

		await act(() => useLeft$.set(false));
		await act(() => left$.set(2));
		expect(commit).not.toHaveBeenCalled();
		await act(() => right$.set(3));
		expect(view.container.textContent).toBe('3');
	});
}

function Page({
	page$,
	total$,
	commit,
}: {
	page$: SignalHandle<number>;
	total$: SignalHandle<number>;
	commit: () => void;
}) @{
	const page = page$.get();
	const total = total$.get();
	useLayoutEffect(commit, null);
	<output>
		{page}/{total}
	</output>
}

it('skips the commit when two derived reads of the same source stay equal', async () => {
	const scope = createScope({ scopeKey: 'pages' });
	onTestFinished(() => scope.dispose());
	const result$ = scope.signal$(null, { page: 1, total: 2, loading: false });
	const page$ = scope.derived$(null, () => result$.get().page);
	const total$ = scope.derived$(null, () => result$.get().total);
	const commit = vi.fn();
	const view = mount(Page, { page$, total$, commit });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('1/2');
	commit.mockClear();

	await act(() => result$.set({ page: 1, total: 2, loading: true }));
	expect(commit).not.toHaveBeenCalled();
	await act(() => result$.set({ page: 1, total: 3, loading: false }));
	expect(view.container.textContent).toBe('1/3');
	await act(() => result$.set({ page: 2, total: 3, loading: false }));
	expect(view.container.textContent).toBe('2/3');
});

it('keeps the previous equal value across writes without dropping a queued state update', async () => {
	const scope = createScope({ scopeKey: 'coalesced' });
	onTestFinished(() => scope.dispose());
	const input$ = scope.signal$(null, 1);
	const count$ = scope.derived$(null, () => input$.get(), {
		equals: (a, b) => a % 2 === b % 2,
	});
	const commit = vi.fn();
	const view = mount(Counter, { count$, commit });
	onTestFinished(view.unmount);
	commit.mockClear();
	await act(() => {
		input$.set(2);
		input$.set(3);
	});
	expect(view.container.textContent).toBe('1');
	expect(commit).not.toHaveBeenCalled();
	await act(() => {
		input$.set(5);
		(view.find('button') as HTMLButtonElement).click();
	});
	expect(view.container.textContent).toBe('11');
	await act(() => input$.set(6));
	expect(view.container.textContent).toBe('66');
});

it('preserves a state update queued before an equal derived read', async () => {
	const scope = createScope({ scopeKey: 'state-first' });
	onTestFinished(() => scope.dispose());
	const input$ = scope.signal$(null, 1);
	const count$ = scope.derived$(null, () => input$.get() % 2);
	const view = mount(Counter, { count$, commit: vi.fn() });
	onTestFinished(view.unmount);
	await act(() => {
		(view.find('button') as HTMLButtonElement).click();
		input$.set(3);
	});
	expect(view.container.textContent).toBe('11');
});

function PendingCounter({ count$ }: { count$: SignalHandle<number> }) @{
	<Suspense fallback={<em>Loading</em>}>
		<Counter count$={count$} commit={() => {}} />
	</Suspense>
}

it('suspends on the first pending read of a changed keyless derivation', async () => {
	const scope = createScope({ scopeKey: 'pending' });
	onTestFinished(() => scope.dispose());
	const input$ = scope.signal$(null, 1);
	const gate = deferred<void>();
	const then = vi.spyOn(gate.promise, 'then');
	onTestFinished(() => gate.resolve());
	let first = true;
	const count$ = scope.derived$(null, () => {
		const value = input$.get();
		if (value === 2 && first) {
			first = false;
			throw gate.promise;
		}
		return value;
	});
	const view = mount(PendingCounter, { count$ });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('1');
	await act(() => input$.set(2));
	// A keyless read can retry immediately. Suspense must have received
	// the first promise even if the retry is ready before fallback paints.
	expect(then).toHaveBeenCalled();
	await act(() => gate.resolve());
	expect(view.container.textContent).toBe('2');
});

it('keeps a named derived reader live after a transition commits', async () => {
	const scope = createScope({ scopeKey: 'promoted' });
	onTestFinished(() => scope.dispose());
	const input$ = scope.signal$('input', 1);
	const count$ = scope.derived$('count', () => input$.get() * 2);
	const view = mount(Counter, { count$, commit: vi.fn() });
	onTestFinished(view.unmount);
	startTransition(() => input$.set(2));
	expect(view.container.textContent).toBe('2');
	await act(() => {});
	expect(view.container.textContent).toBe('4');
	await act(() => input$.set(3));
	expect(view.container.textContent).toBe('6');
});

it('keeps urgent signal readers together and presents a queued transition once', async () => {
	const scope = createScope({ scopeKey: 'counter' });
	onTestFinished(() => scope.dispose());
	const count$ = scope.signal$('count', 1);
	const commits: number[] = [];
	const view = mount(Counter, { count$, commit: (n: number) => commits.push(n) });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('1');

	startTransition(() => count$.set(2));
	(view.find('button') as HTMLButtonElement).click();
	await Promise.resolve();
	expect(view.container.textContent).toBe('11');
	await act(() => {});
	expect(view.container.textContent).toBe('22');
	expect(commits).toEqual([1, 1, 2]);
});

// A source kept current only while someone listens, which delivers its current
// value when a listener connects: a lazily connected feed, or a
// BehaviorSubject-style store.
function connectingStore() {
	let upstream = 0;
	let value = 0;
	let listener: (() => void) | null = null;
	return {
		publish(next: number) {
			upstream = next;
			if (listener === null) return;
			value = next;
			listener();
		},
		subscribe(notify: () => void) {
			listener = notify;
			value = upstream;
			notify();
			return () => {
				listener = null;
			};
		},
		read: () => value,
	};
}

type ConnectingStore = ReturnType<typeof connectingStore>;

function StoreReader({
	reads,
	store,
	expose,
}: {
	reads: SignalHandle<number>[];
	store: ConnectingStore;
	expose?: (set: (n: number) => void) => void;
}) @{
	const [local, setLocal] = useState(0);
	expose?.(setLocal);
	const parity = reads.map((read$) => read$.get()).join(',');
	const value = useSyncExternalStore(store.subscribe, store.read);
	<output>{parity + '|' + local + '|' + value}</output>
}

for (const count of [1, 2]) {
	it(`renders a store change delivered on subscribe while ${count} equal derived read${count === 1 ? ' is' : 's are'} pending`, async () => {
		const scope = createScope({ scopeKey: 'connect-' + count });
		onTestFinished(() => scope.dispose());
		const input$ = scope.signal$(null, 1);
		const reads = Array.from({ length: count }, () => scope.derived$(null, () => input$.get() % 2));
		const store = connectingStore();
		const view = mount(StoreReader, { reads, store });
		onTestFinished(view.unmount);
		const parity = reads.map(() => '1').join(',');
		expect(view.container.textContent).toBe(parity + '|0|0');
		// Before the subscription effect runs: an equal derived value wakes the
		// reader, and the store changes while nothing listens.
		input$.set(3);
		store.publish(1);
		await act(() => {});
		expect(view.container.textContent).toBe(parity + '|0|1');
	});
}

it('renders a store change delivered on subscribe while a state update is pending', async () => {
	const store = connectingStore();
	let setLocal!: (n: number) => void;
	const view = mount(StoreReader, { reads: [], store, expose: (set) => (setLocal = set) });
	onTestFinished(view.unmount);
	setLocal(1);
	store.publish(1);
	await act(() => {});
	expect(view.container.textContent).toBe('|1|1');
});

function useConnectedSignal(handle$: SignalHandle<string>) {
	const subscribe = useCallback((notify: () => void) => handle$.subscribe(notify), [handle$]);
	const read = useCallback(() => readSignalBinding(handle$), [handle$]);
	return useSyncExternalStore(subscribe, read);
}

function Thanks({
	author$,
	thanks$,
}: {
	author$: SignalHandle<string>;
	thanks$: SignalHandle<string>;
}) @{
	const author = author$.get();
	const thanks = useConnectedSignal(thanks$);
	<output>{author + ': ' + thanks}</output>
}

it('renders a watched signal that connects after an equal derived read woke its reader', async () => {
	const scope = createScope({ scopeKey: 'feed' });
	onTestFinished(() => scope.dispose());
	const roster$ = scope.signal$(null, ['Ash', 'Kit']);
	const author$ = scope.derived$(null, () => roster$.get()[0]);
	// The feed updates the signal only while it is watched, and sends its
	// current value when a watcher connects.
	let upstream = 0;
	let listener: ((n: number) => void) | null = null;
	const count$ = scope.signal$(null, upstream, {
		watched() {
			listener = (n) => count$.set(n);
			listener(upstream);
			return () => {
				listener = null;
			};
		},
	});
	const thanks$ = scope.derived$(null, () => `${count$.get()} thanks`);
	const view = mount(Thanks, { author$, thanks$ });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('Ash: 0 thanks');
	roster$.set(['Ash', 'Bo']);
	upstream = 1;
	listener?.(upstream);
	await act(() => {});
	expect(view.container.textContent).toBe('Ash: 1 thanks');
});
