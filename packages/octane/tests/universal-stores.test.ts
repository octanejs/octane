// Behavioral ports from react/react#38728:
// https://github.com/react/react/blob/98a58fcec8d1e75fe6af046611fd25bd640180aa/packages/react-reconciler/src/__tests__/ReactUseStoreMultipleRenderers-test.js
import { describe, expect, it, onTestFinished } from 'vitest';
import { startTransition, use } from 'octane';
import type { Store } from 'octane/signals/client';
import { storeBinding } from 'octane/signals/renderer';
import {
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	defineUniversalComponent,
	universalTry,
	use as useUniversal,
	startTransition as startUniversalTransition,
	type UniversalComponent,
} from 'octane/universal';
import { act, collectGarbage, mount } from './_helpers';
import { deferred } from './_fixtures/signals-async-controls.js';
import {
	createStore as createObjectStore,
	Inbox,
	KeepsPair,
	KeptInbox,
	Mailbox,
	Message,
	Nested,
	type MessageProps,
	ObjectReader,
} from './_fixtures/universal-stores.object.tsrx';

// A static Signals client import would enable DOM read collection before
// the first test even mounts its Universal store.
const { createStore } = await import('octane/signals/client');
type Count = Store<number> | null;

function DOMReader({ store }: { store: Count }) {
	return store ? String(use(store)) : 'Nothing';
}

function mountDOM(store: Count) {
	const view = mount(DOMReader, { store });
	return {
		read: () => view.container.textContent,
		show: (next: Count) => view.update(DOMReader, { store: next }),
		unmount: view.unmount,
	};
}

function mountObject(store: Count) {
	const container = createObjectContainer();
	// Run the object host's transition tasks on the same queue that act drains.
	const root = createUniversalRoot(container, createObjectDriver(), {
		scheduleTask: queueMicrotask,
	});
	const reader = ObjectReader as unknown as UniversalComponent<{ store: Count }>;
	const show = (next: Count) => root.render(reader, { store: next });
	show(store);
	return {
		read: () => container.children[0].props['title'],
		show,
		unmount: () => root.unmount(),
	};
}

it('guards a Universal store even before its first DOM read', async () => {
	const store = createObjectStore(1);
	let error: unknown;
	const view = mount(() => {
		try {
			store.set(0);
		} catch (cause) {
			error = cause;
		}
		return String(use(store));
	});
	onTestFinished(view.unmount);
	expect(error).toMatchObject({ name: 'SignalWriteError' });
	expect(view.container.textContent).toBe('1');
	await act(() => store.set(2));
	expect(view.container.textContent).toBe('2');
});

it('still updates the reader when a host subscriber throws', async () => {
	const store = createObjectStore(1);
	const view = mountObject(store);
	onTestFinished(view.unmount);
	const fault = new Error('host error');
	onTestFinished(
		storeBinding(store).subscribe(() => {
			throw fault;
		}),
	);
	await act(() => {
		expect(() => store.set(2)).toThrow(fault);
	});
	expect(view.read()).toBe('2');
});

it.each([
	['DOM', true],
	['DOM', false],
	['Universal', true],
	['Universal', false],
] as const)(
	'lets a later DOM action publish its own write to a %s store (DOM resolves first: %s)',
	async (origin, domFirst) => {
		const store = (origin === 'DOM' ? createStore : createObjectStore)(1);
		const independent = createObjectStore(1);
		const readIndependent = storeBinding(independent).getSnapshot;
		const universal = deferred<void>();
		const dom = deferred<void>();
		onTestFinished(() => universal.resolve());
		onTestFinished(() => dom.resolve());
		const left = mountDOM(store);
		const right = mountObject(store);
		onTestFinished(left.unmount);
		onTestFinished(right.unmount);
		const pair = () => [left.read(), right.read()];
		await act(() =>
			startUniversalTransition(async () => {
				store.set(2);
				independent.set(2);
				await universal.promise;
			}),
		);
		await act(() =>
			startTransition(async () => {
				store.set(3);
				await dom.promise;
			}),
		);
		expect(pair()).toEqual(['1', '1']);
		expect(readIndependent()).toBe(1);
		await act(() => (domFirst ? dom : universal).resolve());
		// A DOM action only takes over the store it wrote.
		expect(readIndependent()).toBe(domFirst ? 1 : 2);
		expect(pair()).toEqual(domFirst ? ['3', '3'] : ['1', '1']);
		await act(() => (domFirst ? universal : dom).resolve());
		expect(pair()).toEqual(['3', '3']);
		expect(readIndependent()).toBe(2);
	},
);

it('publishes both stores together and keeps a later subscriber write', async () => {
	const left = createStore(1);
	const right = createObjectStore(1);
	const read = storeBinding(right).getSnapshot;
	const seen: number[] = [];
	const next = deferred<void>();
	onTestFinished(() => next.resolve());
	onTestFinished(
		storeBinding(left).subscribe(() => {
			seen.push(read());
			startUniversalTransition(async () => {
				right.set(4);
				await next.promise;
			});
		}),
	);
	const gate = deferred<void>();
	onTestFinished(() => gate.resolve());
	await act(() =>
		startUniversalTransition(async () => {
			left.set(2);
			right.set(2);
			await gate.promise;
			right.set(3);
		}),
	);
	expect([storeBinding(left).getSnapshot(), read()]).toEqual([1, 1]);
	await act(() => gate.resolve());
	expect(seen).toEqual([3]);
	expect(read()).toBe(3);
	await act(() => next.resolve());
	expect(read()).toBe(4);
	await act(() => left.set(5));
	expect(storeBinding(left).getSnapshot()).toBe(5);
});

describe.each([
	['DOM', createStore, createObjectStore, startTransition, mountDOM, mountObject],
	['Universal', createObjectStore, createStore, startUniversalTransition, mountObject, mountDOM],
] as const)('%s reader', (_name, create, otherCreate, transition, here, there) => {
	it.each(['local', 'other'])(
		'holds a write to a store from the %s renderer until the action finishes',
		async (origin) => {
			const store = (origin === 'local' ? create : otherCreate)(1);
			// Run unrelated work on the other scheduler before revealing the reader.
			const otherTransition =
				transition === startTransition ? startUniversalTransition : startTransition;
			const warm = there(null);
			onTestFinished(warm.unmount);
			await act(() =>
				otherTransition(() => {
					warm.show(otherCreate(0));
				}),
			);
			expect(warm.read()).toBe('0');

			const first = here(null);
			onTestFinished(first.unmount);
			expect(first.read()).toBe('Nothing');
			first.show(store);
			expect(first.read()).toBe('1');
			const gate = deferred<void>();
			onTestFinished(() => gate.resolve());
			await act(() =>
				transition(async () => {
					store.set(2);
					await gate.promise;
				}),
			);
			const during = there(store);
			onTestFinished(during.unmount);
			expect([first.read(), during.read()]).toEqual(['1', '1']);
			await act(() => gate.resolve());
			expect(during.read()).toBe('2');
			expect(first.read()).toBe('2');
			const second = there(store);
			onTestFinished(second.unmount);
			expect(second.read()).toBe('2');
		},
	);

	it('updates both renderers and keeps the other reader live after unmount', async () => {
		const store = create(1);
		const second = there(store);
		onTestFinished(second.unmount);
		const first = here(store);
		try {
			expect([first.read(), second.read()]).toEqual(['1', '1']);
			await act(() => store.set(3));
			expect([first.read(), second.read()]).toEqual(['3', '3']);
		} finally {
			first.unmount();
		}
		await act(() => store.set(2));
		expect(second.read()).toBe('2');
	});
});

// Suspended reader ports from react/react#38728:
// https://github.com/react/react/blob/98a58fcec8d1e75fe6af046611fd25bd640180aa/packages/react-reconciler/src/__tests__/ReactUseStore-test.js#L2622-L2952
function fulfilled(value: string) {
	return Object.assign(Promise.resolve(value), { status: 'fulfilled' as const, value });
}

function objectRoot() {
	const container = createObjectContainer();
	const root = createUniversalRoot(container, createObjectDriver(), {
		scheduleTask: queueMicrotask,
	});
	onTestFinished(() => root.unmount());
	return { root, read: () => container.children.map((node) => node.props['title']).join('/') };
}

function mailbox(component = Inbox) {
	const { root, read } = objectRoot();
	const view = component as unknown as UniversalComponent<MessageProps>;
	const pending = deferred<string>();
	onTestFinished(() => pending.resolve('Obsolete'));
	return {
		pending,
		read,
		show: (props: MessageProps) => root.render(view, props),
		prepare: (props: MessageProps) => root.prepare(view, props),
	};
}

it.each([
	['fallback', Inbox, createObjectStore, 'Loading'],
	['root', Message, createStore, ''],
] as const)(
	'retries a suspended store reader at the %s before its first promise settles',
	async (_, component, makeStore, initial) => {
		const box = mailbox(component);
		const store = makeStore(box.pending.promise);
		box.show({ store });
		expect(box.read()).toBe(initial);
		const next = deferred<string>();
		await act(() => store.set(next.promise));
		expect(box.read()).toBe(initial);
		await act(() => next.resolve('Ready'));
		expect(box.read()).toBe('Ready');
		await act(() => box.pending.resolve('Obsolete'));
		expect(box.read()).toBe('Ready');
		await act(() => store.set(Promise.resolve('Next')));
		expect(box.read()).toBe('Next');
	},
);

it('retries a new reader in a mounted boundary when its store becomes ready', async () => {
	const box = mailbox();
	const store = createStore(box.pending.promise);
	box.show({ store: null });
	expect(box.read()).toBe('Nothing');
	box.show({ store });
	await act(() => store.set(fulfilled('Result')));
	expect(box.read()).toBe('Result');
});

it.each([
	['a transition', 'equal props'],
	['a write to another store', 'equal props'],
	['an urgent update its compare ignores', 'compare'],
	['an urgent update of a provider around it', 'provider'],
] as const)('keeps a memoized store reader live through %s', async (update, kept) => {
	const { root, read } = objectRoot();
	const [setup, content, other] = [1, 1, 1].map((value) => createObjectStore(value));
	let setTick!: (tick: number) => void;
	const register = (set: typeof setTick) => {
		setTick = set;
	};
	const props = { kept, setup, content, other, register };
	root.render(KeepsPair as unknown as UniversalComponent<typeof props>, props);
	let tick = 0;
	let written = 1;
	const updateAround = () =>
		act(() => {
			if (update === 'a write to another store') other.set(++written);
			else if (update === 'a transition') startUniversalTransition(() => setTick(++tick));
			else setTick(++tick);
		});
	await updateAround();
	await updateAround();
	expect(read()).toBe(`tick ${tick} ${written}/setup 1/content 1`);
	await act(() => setup.set(2));
	expect(read()).toBe(`tick ${tick} ${written}/setup 2/content 1`);
	await updateAround();
	await act(() => content.set(2));
	expect(read()).toBe(`tick ${tick} ${written}/setup 2/content 2`);
});

it('rests while a message waits beside a memoized reader whose store changed', async () => {
	const { root, read } = objectRoot();
	const count = createObjectStore(1);
	const gate = deferred<string>();
	let renders = 0;
	const show = (gate?: Promise<string>) =>
		act(() => {
			root.render(KeptInbox as unknown as UniversalComponent<MessageProps & { count: Count }>, {
				count,
				store: null,
				gate,
				// Fails instead of hanging the suite.
				onRead() {
					if (++renders > 100) throw new Error('Rendered without end.');
				},
			});
		});
	await show();
	await show(gate.promise);
	await act(() => count.set(2));
	await show(gate.promise);
	expect(renders).toBeLessThan(10);
	await act(() => gate.resolve('Ready'));
	expect(read()).toBe('2/Ready');
	expect(renders).toBeLessThan(10);
});

it.each([true, false])(
	'updates retry subscriptions even when the wakeable stays the same (switch: %s)',
	async (switchStore) => {
		const box = mailbox();
		const gate = box.pending.promise;
		const first = createObjectStore(gate);
		const second = createObjectStore(gate);
		let renders = 0;
		const onRead = () => {
			renders++;
		};
		box.show({ store: first, onRead });
		box.show({ store: switchStore ? second : null, gate, onRead });
		const before = renders;
		await act(() => first.set(Promise.resolve('Stale')));
		expect(renders).toBe(before);
		expect(box.read()).toBe('Loading');
		await act(() => second.set(Promise.resolve('Ready')));
		expect(box.read()).toBe(switchStore ? 'Ready' : 'Loading');
	},
);

it('catches a store change between preparing and committing a fallback', async () => {
	const box = mailbox();
	const store = createObjectStore(box.pending.promise);
	const prepared = box.prepare({ store });
	store.set(Promise.resolve('Ready'));
	if (prepared.status !== 'prepared') throw new Error('expected a prepared fallback');
	await act(() => prepared.commit());
	expect(box.read()).toBe('Ready');
});

it('catches up a suspended reader when an intervening render is abandoned', async () => {
	const box = mailbox();
	const store = createObjectStore(box.pending.promise);
	box.show({ store });
	const prepared = box.prepare({ store: null });
	await act(() => store.set(Promise.resolve('Ready')));
	expect(box.read()).toBe('Loading');
	await act(() => prepared.abort());
	expect(box.read()).toBe('Ready');
});

it('retries the outer boundary if the inner fallback also suspends', async () => {
	const { root, read } = objectRoot();
	const ready = createObjectStore(false);
	const gate = deferred<string>();
	onTestFinished(() => gate.resolve('Obsolete'));
	root.render(
		Nested as unknown as UniversalComponent<{ ready: Store<boolean>; gate: Promise<string> }>,
		{ ready, gate: gate.promise },
	);
	expect(read()).toBe('Outer');
	await act(() => ready.set(true));
	expect(read()).toBe('Ready');
});

it.each([false, true])(
	'keeps a store retry with its suspending companion state (displaced: %s)',
	async (displaced) => {
		const { root, read } = objectRoot();
		const pending = deferred<string>();
		const after = deferred<string>();
		onTestFinished(() => pending.resolve('Obsolete'));
		onTestFinished(() => after.resolve('After'));
		const store = createObjectStore(pending.promise);
		let setLabel!: (label: Promise<string>) => void;
		const register = (set: typeof setLabel) => {
			setLabel = set;
		};
		root.render(
			Mailbox as unknown as UniversalComponent<{ store: typeof store; register: typeof register }>,
			{ store, register },
		);
		expect(read()).toBe('Before/Loading');
		if (displaced) {
			// Restore the fallback after publication, while this batch is still active.
			const attempt = root.prepare(Inbox as unknown as UniversalComponent<MessageProps>, {
				store: null,
			});
			onTestFinished(storeBinding(store).subscribe(() => attempt.abort()));
		}
		await act(() =>
			startUniversalTransition(() => {
				store.set(fulfilled('Ready'));
				setLabel(after.promise);
			}),
		);
		expect(read()).toBe('Before/Loading');
		await act(() => after.resolve('After'));
		expect(read()).toBe('After/Ready');
	},
);

it('waits for the action that replaces the suspended value', async () => {
	const box = mailbox();
	const store = createObjectStore(box.pending.promise);
	box.show({ store });
	const action = deferred<void>();
	onTestFinished(() => action.resolve());
	await act(() =>
		startUniversalTransition(() => {
			store.set(fulfilled('Ready'));
			return action.promise;
		}),
	);
	expect(box.read()).toBe('Loading');
	await act(() => action.resolve());
	expect(box.read()).toBe('Ready');
});

it.each(['boundary', 'root'])(
	'releases an unmounted %s while both the store and its promise remain live',
	async (kind) => {
		const pending = deferred<string>();
		const store = createObjectStore(pending.promise);
		// Use a host component so the dev hot-reload registry can't keep it alive.
		const read = () => {
			useUniversal(useUniversal(store));
			return null;
		};
		const scene = defineUniversalComponent('object', () =>
			kind === 'boundary' ? universalTry(read, () => null) : read(),
		);
		function removed() {
			const container = createObjectContainer();
			const root = createUniversalRoot(container, createObjectDriver());
			root.render(scene, {});
			root.unmount();
			return new WeakRef(container);
		}
		const ref = removed();
		await collectGarbage();
		expect(ref.deref()).toBeUndefined();
		await act(() => store.set(fulfilled('Ready')));
		await act(() => pending.resolve('Obsolete'));
	},
);
