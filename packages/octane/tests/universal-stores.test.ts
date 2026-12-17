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
	startTransition as startUniversalTransition,
	type UniversalComponent,
} from 'octane/universal';
import { act, mount } from './_helpers';
import { deferred } from './_fixtures/signals-async-controls.js';
import {
	createStore as createObjectStore,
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
