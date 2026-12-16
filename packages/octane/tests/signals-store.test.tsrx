// Behavioral ports from react/react#38728. Line numbers refer to
// https://github.com/react/react/blob/487b0a9ba5cb53b47560a3e0125e4e858acdc516/packages/react-reconciler/src/__tests__/ReactUseStore-test.js
import { expect, it, onTestFinished, vi } from 'vitest';
import { createStore, SignalWriteError, type Store } from 'octane/signals/client';
import { flushSync, startTransition, Suspense, use, useLayoutEffect, useState } from 'octane';
import { act, mount } from './_helpers';
import { deferred } from './_fixtures/signals-async-controls.js';

// This must be the first store created in this module so a previous reader
// cannot have already activated native collection.
function LocalCounter({ initial }: { initial: number }) @{
	const [store, setStore] = useState(() => createStore(initial));
	const count = use(store);
	<>
		<button class="add" onClick={() => store.update(count + 1)}>
			{String(count)}
		</button>
		<button class="reset" onClick={() => setStore(createStore(initial))}>
			Reset
		</button>
	</>
}

it('keeps a store created by a state initializer across renders', () => {
	const view = mount(LocalCounter, { initial: 1 });
	onTestFinished(view.unmount);
	view.click('.add');
	expect(view.find('.add').textContent).toBe('2');
	view.update(LocalCounter, { initial: 10 });
	view.click('.add');
	expect(view.find('.add').textContent).toBe('3');
	view.click('.reset');
	expect(view.find('.add').textContent).toBe('10');
});

function Reader({ store }: { store: Store<number> }) @{
	<output>{String(use(store))}</output>
}

function Greeting({ store }: { store: Store<() => string> }) @{
	const greet = use(store);
	<p>{greet() as string}</p>
}

// Per ReactUseStore-test.js:230,248.
it('accepts writes before the first read and keeps functions as values', async () => {
	const store = createStore<() => string>(() => 'first');
	expect(Reflect.ownKeys(store)).toEqual(['update']);
	await act(() => store.update(() => 'second'));
	const view = mount(Greeting, { store });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('second');
	await act(() => store.update(() => 'third'));
	expect(view.container.textContent).toBe('third');
});

// Per ReactUseStore-test.js:796.
it('rejects a store read outside a component', () => {
	const store = createStore(1);
	expect(() => use(store)).toThrow(/outside a component render/);
});

// Per ReactUseStore-test.js:3735.
it('throws reducer errors to the caller and preserves the last successful update', async () => {
	const store = createStore(1, (total, amount: number) => {
		if (amount < 0) throw new Error('Negative amount');
		return total + amount;
	});
	expect(() => store.update(-1)).toThrow('Negative amount');
	const view = mount(Reader, { store });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('1');
	await act(() => {
		store.update(2);
		expect(() => store.update(-1)).toThrow('Negative amount');
	});
	expect(view.container.textContent).toBe('3');
	await act(() => store.update(4));
	expect(view.container.textContent).toBe('7');
});

function List({
	stores,
	commit,
}: {
	stores: Store<number>[];
	commit: (values: number[]) => void;
}) @{
	const values: number[] = [];
	for (const store of stores) values.push(use(store));
	useLayoutEffect(() => commit(values));
	<output>{values.join(',') as string}</output>
}

// Per ReactUseStore-test.js:309,367,428,479.
it('follows only the stores still read after a loop changes order or length', async () => {
	const a = createStore(1);
	const b = createStore(2);
	const commit = vi.fn();
	const view = mount(List, { stores: [a, b], commit });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('1,2');
	view.update(List, { stores: [b, a], commit });
	await act(() => a.update(3));
	expect(view.container.textContent).toBe('2,3');
	view.update(List, { stores: [b], commit });
	expect(commit).toHaveBeenLastCalledWith([2]);
	commit.mockClear();
	await act(() => {
		a.update(4);
		b.update(2);
	});
	expect(commit).not.toHaveBeenCalled();
	await act(() => b.update(5));
	expect(view.container.textContent).toBe('5');
});

// Per ReactUseStore-test.js:1377,4065.
it('reduces once at dispatch and synchronously includes a pending increment', async () => {
	const add = vi.fn((total: number, amount: number) => total + amount);
	const store = createStore(0, add);
	const view = mount(Reader, { store });
	onTestFinished(view.unmount);
	store.update(10);
	expect(add.mock.calls).toEqual([[0, 10]]);
	expect(view.container.textContent).toBe('0');
	flushSync(() => store.update(1));
	expect(view.container.textContent).toBe('11');
	await act(() => {});
	expect(add.mock.calls).toEqual([
		[0, 10],
		[10, 1],
	]);
	expect(view.container.textContent).toBe('11');
});

function Label({ store }: { store: Store<number> }) @{
	const [label, setLabel] = useState('Count');
	function click() {
		store.update(1);
		setLabel('Total');
		store.update(2);
	}
	<button onClick={click}>{label + ':' + use(store)}</button>
}

// Per ReactUseStore-test.js:839.
it('commits urgent state ahead of store writes in the same event', async () => {
	const view = mount(Label, { store: createStore(0) });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('Count:0');
	// mount().click and act would drain the transition along with the urgent work.
	(view.find('button') as HTMLButtonElement).click();
	await Promise.resolve();
	expect(view.container.textContent).toBe('Total:0');
	await act(() => {});
	expect(view.container.textContent).toBe('Total:2');
});

function Pair({ store, show }: { store: Store<number>; show: boolean }) @{
	<>
		<Reader store={store} />
		@if (show) {
			<Reader store={store} />
		}
	</>
}

// Per ReactUseStore-test.js:1738,2004.
it('mounts a new reader at the committed value until its sibling can switch too', async () => {
	const store = createStore(1);
	const gate = deferred<void>();
	const view = mount(Pair, { store, show: false });
	onTestFinished(view.unmount);
	onTestFinished(() => gate.resolve());
	const values = () => view.findAll('output').map((node) => node.textContent);
	startTransition(() => {
		store.update(2);
		return gate.promise;
	});
	view.update(Pair, { store, show: true });
	expect(values()).toEqual(['1', '1']);
	await act(() => gate.resolve());
	expect(values()).toEqual(['2', '2']);
});

function RevealReader({ store, onCommit }: { store: Store<number>; onCommit: () => void }) @{
	const [show, setShow] = useState(false);
	useLayoutEffect(() => {
		if (show) onCommit();
	});
	<button onClick={() => setShow(true)} aria-label="Show another reader">
		@if (show) {
			<Reader store={store} />
		}
	</button>
}

function InitialReader({ store, onCommit }: { store: Store<number>; onCommit: () => void }) @{
	const value = use(store);
	useLayoutEffect(() => {
		if (value === 2) onCommit();
	});
	<output>{String(value)}</output>
}

function UrgentPair(props: { store: Store<number>; onCommit: () => void }) @{
	<>
		<InitialReader {...props} />
		<RevealReader {...props} />
	</>
}

// Per ReactUseStore-test.js:1738,2004.
it.each([false, true])(
	'keeps an urgent new reader in sync with its sibling through a transition (held: %s)',
	async (held) => {
		const store = createStore(1);
		const layouts: (string | null)[] = [];
		const view = mount(UrgentPair, {
			store,
			onCommit: () => {
				layouts.push(view.container.textContent);
			},
		});
		onTestFinished(view.unmount);
		expect(view.container.textContent).toBe('1');
		const gate = held ? deferred<void>() : null;
		if (gate) {
			onTestFinished(() => gate.resolve());
			startTransition(() => {
				store.update(2);
				return gate.promise;
			});
		} else store.update(2);
		(view.find('button') as HTMLButtonElement).click();
		await Promise.resolve();
		expect(layouts).toEqual(['11']);
		expect(view.container.textContent).toBe('11');
		await act(() => gate?.resolve());
		expect(layouts).toEqual(['11', '22']);
		expect(view.container.textContent).toBe('22');
	},
);

// Per ReactUseStore-test.js:230,2442. A write with no readers is independent of
// pending work on another store in a separate root.
it.each([false, true])(
	'keeps an unread write visible on first mount with unrelated work queued: %s',
	async (queued) => {
		const store = createStore(1);
		const unrelated = createStore(3);
		const other = mount(Reader, { store: unrelated });
		onTestFinished(other.unmount);
		const view = mount(RevealReader, { store, onCommit: () => {} });
		onTestFinished(view.unmount);
		if (queued) unrelated.update(4);
		store.update(2);
		(view.find('button') as HTMLButtonElement).click();
		await Promise.resolve();
		const first = view.container.textContent;
		await act(() => {});
		expect([first, view.container.textContent]).toEqual(['2', '2']);
		expect(other.container.textContent).toBe(queued ? '4' : '3');
	},
);

function Conditional({ store, show }: { store: Store<number>; show: boolean }) @{
	const value = show ? use(store) : 'hidden';
	<output>{String(value)}</output>
}

// Per ReactUseStore-test.js:394,1488,2258.
it('skips all pending writes on an urgent first read, then sees the newest write', async () => {
	const store = createStore(0);
	const gate = deferred<void>();
	const view = mount(Conditional, { store, show: false });
	onTestFinished(view.unmount);
	onTestFinished(() => gate.resolve());
	expect(view.container.textContent).toBe('hidden');
	startTransition(() => {
		store.update(1);
		return gate.promise;
	});
	store.update(2);
	view.update(Conditional, { store, show: true });
	expect(view.container.textContent).toBe('0');
	await act(() => gate.resolve());
	expect(view.container.textContent).toBe('2');
});

function Message({ store }: { store: Store<Promise<string>> }) @{
	const text = use(use(store));
	<p>{text as string}</p>
}

function Inbox({ store }: { store: Store<Promise<string>> }) @{
	<Suspense fallback={<em>Loading</em>}>
		<Message store={store} />
	</Suspense>
}

// Per ReactUseStore-test.js:2890,2935.
it('retries a suspended first reader before its obsolete promise resolves', async () => {
	const obsolete = deferred<string>();
	const store = createStore(obsolete.promise);
	const view = mount(Inbox, { store });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('Loading');
	await act(() => store.update(Promise.resolve('Ready')));
	expect(view.container.textContent).toBe('Ready');
	await act(() => obsolete.resolve('Stale'));
	expect(view.container.textContent).toBe('Ready');
});

function Selection({ selected }: { selected: Store<Store<number>> }) @{
	<output>{String(use(use(selected)))}</output>
}

// Per ReactUseStore-test.js:448.
it('follows the selected store and observes its later updates', async () => {
	const a = createStore(1);
	const b = createStore(2);
	const selected = createStore(a);
	const view = mount(Selection, { selected });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('1');
	await act(() => selected.update(b));
	expect(view.container.textContent).toBe('2');
	await act(() => b.update(3));
	expect(view.container.textContent).toBe('3');
	await act(() => selected.update(a));
	expect(view.container.textContent).toBe('1');
});

// Per ReactUseStore-test.js:1488,1791.
it('holds a companion write until the newest overlapping transition can reveal', async () => {
	const store = createStore(Promise.resolve('A'));
	const companion = createStore(0);
	const second = deferred<string>();
	const third = deferred<string>();
	const inbox = mount(Inbox, { store });
	onTestFinished(inbox.unmount);
	const badge = mount(Reader, { store: companion });
	onTestFinished(badge.unmount);
	const pair = () => [inbox.container.textContent, badge.container.textContent];
	await act(() => {});
	expect(pair()).toEqual(['A', '0']);
	await act(() =>
		startTransition(() => {
			store.update(second.promise);
			companion.update(1);
		}),
	);
	expect(pair()).toEqual(['A', '0']);
	await act(() => store.update(third.promise));
	await act(() => second.resolve('B'));
	expect(pair()).toEqual(['A', '0']);
	await act(() => third.resolve('C'));
	expect(pair()).toEqual(['C', '1']);
});

// octanejs/octane#3572: the newer write must not wait for the promise it replaced.
it('reveals the newest overlapping transition before the superseded promise resolves', async () => {
	const store = createStore(Promise.resolve('A'));
	const companion = createStore(0);
	const second = deferred<string>();
	const third = deferred<string>();
	const inbox = mount(Inbox, { store });
	onTestFinished(inbox.unmount);
	const badge = mount(Reader, { store: companion });
	onTestFinished(badge.unmount);
	const pair = () => [inbox.container.textContent, badge.container.textContent];
	await act(() => {});
	await act(() =>
		startTransition(() => {
			store.update(second.promise);
			companion.update(1);
		}),
	);
	await act(() => store.update(third.promise));
	expect(pair()).toEqual(['A', '0']);
	await act(() => third.resolve('C'));
	expect(pair()).toEqual(['C', '1']);
	await act(() => second.resolve('B'));
	expect(pair()).toEqual(['C', '1']);
});

// octanejs/octane#3572: the superseded promise stays pending throughout, held
// by a Suspense boundary or by a root with none.
it.each([
	[false, true],
	[true, true],
	[false, false],
	[true, false],
])(
	'reveals a write that replaces a pending one while it stays pending (ready: %s, boundary: %s)',
	async (ready, boundary) => {
		const store = createStore(Promise.resolve('A'));
		const unrelated = createStore(0);
		const pending = deferred<string>();
		const next = deferred<string>();
		const inbox = mount(boundary ? Inbox : Message, { store });
		onTestFinished(inbox.unmount);
		const other = mount(Reader, { store: unrelated });
		onTestFinished(other.unmount);
		const texts = () => [inbox.container.textContent, other.container.textContent];
		await act(() => {});
		await act(() => store.update(pending.promise));
		await act(() => store.update(ready ? Promise.resolve('C') : next.promise));
		await act(() => unrelated.update(1));
		expect(texts()).toEqual([ready ? 'C' : 'A', '1']);
		await act(() => next.resolve('C'));
		expect(texts()).toEqual(['C', '1']);
	},
);

// OCTANE DIVERGENCE: unlike react/react#38728, a store can have readers in multiple roots.
it('keeps the surviving reader live after the other root unmounts', async () => {
	const store = createStore(0);
	const old = mount(Reader, { store });
	const output = old.find('output');
	const current = mount(Reader, { store });
	onTestFinished(current.unmount);
	store.update(1);
	old.unmount();
	await act(() => store.update(2));
	expect(current.container.textContent).toBe('2');
	expect(output.textContent).toBe('0');
});

function Status({
	revision,
	data,
}: {
	revision: Store<number>;
	data: { message: Promise<string> };
}) @{
	const version = use(revision);
	const message = use(data.message);
	<output>{String(version) + message}</output>
}

function StatusBoundary(props: { revision: Store<number>; data: { message: Promise<string> } }) @{
	<Suspense fallback={<i>Waiting</i>}>
		<Status {...props} />
	</Suspense>
}

// A batch of independent use() calls may suspend before its individual unwraps.
it('retries a store read preceding a pending use in the same batch', async () => {
	const revision = createStore(1);
	const data = { message: deferred<string>().promise };
	const view = mount(StatusBoundary, { revision, data });
	onTestFinished(view.unmount);
	expect(view.container.textContent).toBe('Waiting');
	data.message = Promise.resolve(' ready');
	await act(() => revision.update(2));
	expect(view.container.textContent).toBe('2 ready');
});

function WriteOnMount({ store }: { store: Store<number> }) @{
	useLayoutEffect(() => store.update(2), []);
	<></>
}

function LayoutPair({
	store,
	commit,
}: {
	store: Store<number>;
	commit: (values: number[]) => void;
}) @{
	<>
		<WriteOnMount store={store} />
		<List stores={[store]} commit={commit} />
	</>
}

// Per ReactUseStore-test.js:598.
it('catches a layout write from a sibling mounted before the reader', async () => {
	const commit = vi.fn();
	const view = mount(LayoutPair, { store: createStore(1), commit });
	onTestFinished(view.unmount);
	await act(() => {});
	expect(commit.mock.calls).toEqual([[[1]], [[2]]]);
	expect(view.container.textContent).toBe('2');
});

// Per ReactUseStore-test.js:862,4667.
it('batches implicit and explicit transitions in dispatch order', async () => {
	const store = createStore(0);
	const commit = vi.fn();
	const view = mount(List, { stores: [store, store], commit });
	onTestFinished(view.unmount);
	commit.mockClear();
	await act(() => {
		for (let i = 1; i <= 100; i++) store.update(i);
		startTransition(() => store.update(101));
		store.update(102);
		startTransition(() => store.update(103));
	});
	expect(commit.mock.calls).toEqual([[[103, 103]]]);
});

// Per ReactUseStore-test.js:4342,4437.
it('preserves a pending write when the last reader unmounts', async () => {
	const store = createStore(1);
	const view = mount(Reader, { store });
	store.update(2);
	view.unmount();
	await act(() => {});
	const next = mount(Reader, { store });
	onTestFinished(next.unmount);
	expect(next.container.textContent).toBe('2');
	await act(() => store.update(3));
	expect(next.container.textContent).toBe('3');
});

function Mailboxes({ a, b }: { a: Store<Promise<string>>; b: Store<Promise<string>> }) @{
	<>
		<Inbox store={a} />
		<Inbox store={b} />
	</>
}

// Per ReactUseStore-test.js:1586.
it('reveals independent store transitions in separate boundaries as each resolves', async () => {
	const a = createStore(Promise.resolve('A'));
	const b = createStore(Promise.resolve('B'));
	const first = deferred<string>();
	const second = deferred<string>();
	const view = mount(Mailboxes, { a, b });
	onTestFinished(view.unmount);
	await act(() => {});
	expect(view.container.textContent).toBe('AB');
	await act(() => a.update(first.promise));
	await act(() => b.update(second.promise));
	expect(view.container.textContent).toBe('AB');
	await act(() => second.resolve('b'));
	expect(view.container.textContent).toBe('Ab');
	await act(() => first.resolve('a'));
	expect(view.container.textContent).toBe('ab');
});

it('rejects dispatch from a store reducer', () => {
	const other = createStore(0);
	const store = createStore(0, (total, amount: number) => {
		other.update(amount);
		return total + amount;
	});
	expect(() => store.update(1)).toThrow(SignalWriteError);
});

// Octane uses the native input event for text edits. Port of
// https://github.com/react/react/blob/7e52f52e80bbfaad4a277140805ed4943cf28918/packages/react-dom/src/__tests__/ReactDOMStore-test.js#L388-L436
it.each([
	{ initial: '', edit: 'hello', accept: true },
	{ initial: 'locked', edit: 'changed', accept: false },
])(
	'restores a store-controlled input until its transition commits (accept: $accept)',
	async ({ initial, edit, accept }) => {
		const store = createStore(initial);
		function Field() @{
			const value = use(store);
			<input
				value={value}
				onInput={(event: Event) => {
					if (accept) store.update((event.currentTarget as HTMLInputElement).value);
				}}
			/>
		}
		const view = mount(Field);
		onTestFinished(view.unmount);
		const input = view.find('input') as HTMLInputElement;
		expect(input.value).toBe(initial);
		await act(() => {
			input.value = edit;
			input.dispatchEvent(new Event('input', { bubbles: true }));
			expect(input.value).toBe(initial);
		});
		expect(view.find('input')).toBe(input);
		expect(input.value).toBe(accept ? edit : initial);
	},
);
