// Behavioral ports of https://github.com/react/react/blob/7e52f52e80bbfaad4a277140805ed4943cf28918/packages/react-reconciler/src/__tests__/ReactUseStore-test.js
import { expect, it, onTestFinished } from 'vitest';
import { createRoot, startTransition, use, useLayoutEffect, useState } from 'octane';
import { createStore, type Store } from 'octane/signals/client';
import { storeBinding } from 'octane/signals/renderer';
import { startTransition as startUniversalTransition } from 'octane/universal/native';
import { act, collectGarbage, mount } from './_helpers';
import { deferred } from './_fixtures/signals-async-controls.js';

function Peer({ pending }: { pending?: Promise<void> }) @{
	if (pending) use(pending);
	<div>{pending ? 'done' : 'ready'}</div>
}

it('only retains observed writes while a Universal action waits', async () => {
	const gate = deferred<void>();
	onTestFinished(() => gate.resolve());
	const seen: number[] = [];
	let ref!: WeakRef<object>;
	startUniversalTransition(() => {
		const value = {};
		ref = new WeakRef(value);
		createStore<object | null>(null).set(value);
		const observed = createStore(1);
		observed.set(2);
		const binding = storeBinding(observed);
		binding.subscribe(() => seen.push(binding.getSnapshot()));
		return gate.promise;
	});
	await collectGarbage();
	expect(ref.deref()).toBeUndefined();
	expect(seen).toEqual([]);
	await act(() => gate.resolve());
	expect(seen).toEqual([2]);
});

// A second write to shared links otherwise unread stores to this suspended render.
async function holdTransition() {
	const shared = createStore(0);
	const gate = deferred<void>();
	const view = mount(Peer, {});
	onTestFinished(view.unmount);
	onTestFinished(() => gate.resolve());
	await act(() =>
		startTransition(() => {
			shared.set(1);
			view.root.render(Peer, { pending: gate.promise });
		}),
	);
	return { shared, gate, view };
}

it('releases discarded unread stores while their shared transition is still suspended', async () => {
	const { shared, gate, view } = await holdTransition();
	// A weak store handle alone cannot tell us whether its private signal
	// still retains the pending value.
	const refs: WeakRef<object>[] = [];
	for (let i = 0; i < 20; i++) {
		await act(() =>
			startTransition(() => {
				const fresh = createStore<object | null>(null);
				const value = { i };
				refs.push(new WeakRef(value));
				fresh.set(value);
				shared.set(i + 2);
			}),
		);
	}
	await collectGarbage();
	expect(view.container.textContent).toBe('ready');
	expect(storeBinding(shared).getSnapshot()).toBe(0);
	expect(refs.filter((ref) => ref.deref() !== undefined)).toHaveLength(0);
	await act(() => gate.resolve());
	expect(view.container.textContent).toBe('done');
	expect(storeBinding(shared).getSnapshot()).toBe(21);
});

it.each(['before', 'after'])(
	'notifies a host that subscribed %s dispatch even if it drops its handle',
	async (when) => {
		const { shared, gate } = await holdTransition();
		const notifications: number[] = [];
		function subscribe(store: Store<number>) {
			const binding = storeBinding(store);
			binding.subscribe(() => notifications.push(binding.getSnapshot()));
		}
		await act(() =>
			startTransition(() => {
				const store = createStore(0);
				if (when === 'before') subscribe(store);
				store.set(1);
				shared.set(2);
				if (when === 'after') subscribe(store);
			}),
		);
		await collectGarbage();
		expect(notifications).toEqual([]);
		await act(() => gate.resolve());
		expect(notifications).toEqual([1]);
	},
);

it('releases the last host subscription while the write is still pending', async () => {
	const { shared, gate } = await holdTransition();
	let ref!: WeakRef<object>;
	await act(() =>
		startTransition(() => {
			const store = createStore<object | null>(null);
			const stop = storeBinding(store).subscribe(() => {});
			const value = {};
			ref = new WeakRef(value);
			store.set(value);
			shared.set(2);
			stop();
		}),
	);
	await collectGarbage();
	expect(ref.deref()).toBeUndefined();
	await act(() => gate.resolve());
});

it('releases the previous value of a linked store after its last pending render finishes', async () => {
	// The initial value is intentionally retained for hydration.
	const detail = createStore<{ text: string } | null>(null);
	let ref!: WeakRef<object>;
	await act(() => {
		const previous = { text: 'old' };
		detail.set(previous);
		ref = new WeakRef(previous);
	});
	const { shared, gate, view } = await holdTransition();
	await act(() =>
		startTransition(() => {
			detail.set({ text: 'new' });
			shared.set(2);
		}),
	);
	expect(view.container.textContent).toBe('ready');
	expect(storeBinding(detail).getSnapshot()?.text).toBe('old');
	await act(() => gate.resolve());
	expect(view.container.textContent).toBe('done');
	await collectGarbage();
	expect(ref.deref()).toBeUndefined();
	expect(storeBinding(detail).getSnapshot()?.text).toBe('new');
});

function ReaderWithGate({ store, pending }: { store: Store<number>; pending?: Promise<void> }) @{
	const value = use(store);
	if (value === 0 && pending) use(pending);
	<output>{String(value)}</output>
}

it.each([false, true])(
	'releases an unmounted root while its store lives (suspended: %s)',
	async (suspended) => {
		const store = createStore(0);
		async function renderAndDispose() {
			const container = document.createElement('div');
			const root = createRoot(container);
			const pending = suspended ? new Promise<void>(() => {}) : undefined;
			await act(() => startTransition(() => root.render(ReaderWithGate, { store, pending })));
			expect(container.textContent).toBe(suspended ? '' : '0');
			await act(() => root.unmount());
			return new WeakRef(container);
		}
		const ref = await renderAndDispose();
		await collectGarbage();
		expect(ref.deref()).toBeUndefined();
		await act(() => store.set(1));
		expect(storeBinding(store).getSnapshot()).toBe(1);
	},
);

it('keeps a suspended first reader subscribed while its root is live', async () => {
	const store = createStore(0);
	const container = document.createElement('div');
	const root = createRoot(container);
	onTestFinished(() => root.unmount());
	const pending = new Promise<void>(() => {});
	await act(() => startTransition(() => root.render(ReaderWithGate, { store, pending })));
	expect(container.textContent).toBe('');
	await collectGarbage();
	await act(() => store.set(1));
	expect(container.textContent).toBe('1');
});

// The peer last rendered alongside the removed store. Hiding the reader
// does not rerender the peer.
it.each([false, true])(
	'releases a store when its last reader disappears (live peer: %s)',
	async (withPeer) => {
		const peer = withPeer ? createStore('a') : null;
		let removed: Store<{ text: string }> | null = createStore({ text: 'b' });
		const ref = new WeakRef(removed);
		let last!: WeakRef<object>;
		function Reader() @{
			const value = use(removed!);
			<output>{value.text as string}</output>
		}
		function Toggle() @{
			const [show, setShow] = useState(true);
			<>
				<button onClick={() => setShow(false)} />
				@if (show) {
					<Reader />
				}
			</>
		}
		function App() @{
			const label = peer ? use(peer) : '';
			<main>
				{label as string}
				<Toggle />
			</main>
		}
		const view = mount(App);
		onTestFinished(view.unmount);
		expect(view.container.textContent).toBe(peer ? 'ab' : 'b');
		await act(() => {
			peer?.set('a1');
			removed!.set({ text: 'b1' });
		});
		expect(view.container.textContent).toBe(peer ? 'a1b1' : 'b1');
		await act(() => {
			const value = { text: 'b2' };
			last = new WeakRef(value);
			removed!.set(value);
		});
		expect(view.container.textContent).toBe(peer ? 'a1b2' : 'b2');
		view.click('button');
		removed = null;
		await collectGarbage();
		expect(ref.deref()).toBeUndefined();
		expect(last.deref()).toBeUndefined();
		expect(view.container.textContent).toBe(peer ? 'a1' : '');
		if (peer) {
			await act(() => peer.set('a2'));
			expect(view.container.textContent).toBe('a2');
		}
	},
);

// Check the payload too: a detached setter could retain the underlying signal.
it('releases a store updated after its owner unmounts without another commit', async () => {
	let set: Store<{ n: number }>['set'] | undefined;
	let ref!: WeakRef<object>;
	let last!: WeakRef<object>;
	function Owner() @{
		const [store] = useState(() => createStore({ n: 0 }));
		const value = use(store);
		useLayoutEffect(() => {
			ref = new WeakRef(store);
			set = store.set;
		}, []);
		<output>{String(value.n)}</output>
	}
	const view = mount(Owner);
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('0');
	await act(() => view.root.render(null));
	expect(view.container.textContent).toBe('');
	await act(() =>
		startTransition(() => {
			const value = { n: 1 };
			last = new WeakRef(value);
			set!(value);
		}),
	);
	set = undefined;
	await collectGarbage();
	expect(ref.deref()).toBeUndefined();
	expect(last.deref()).toBeUndefined();
	expect(view.container.textContent).toBe('');
});
