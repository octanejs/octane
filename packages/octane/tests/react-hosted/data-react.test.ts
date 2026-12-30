/**
 * `octane/data/react`: the store's guarantees, observed from a real React 19
 * tree. Two components that read the same store show the same value, the same
 * pending edit and the same rollback.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import * as React from 'react';
import { flushSync } from 'react-dom';
import { renderToString } from 'react-dom/server';
import { createRoot, type Root } from 'react-dom/client';
import {
	createDataStore,
	memoryStorage,
	read,
	type DataReply,
	type DataStore,
} from '../../src/data/index.js';
import {
	DataProvider,
	useDataStore,
	useForm,
	useRead,
	useReadSnapshot,
} from '../../src/data/react.js';
import { createServer, setDone, todos } from '../_data-todos.js';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const act: <T>(scope: () => T | Promise<T>) => Promise<T> = (React as any).act;
const h = React.createElement;

function Titles() {
	const list = useRead(useDataStore().read(todos, undefined));
	return h('ul', null, ...list.map((todo) => h('li', { key: todo.id }, todo.title)));
}

function DoneCount() {
	const { value } = useReadSnapshot(useDataStore().read(todos, undefined));
	return h('output', null, value ? String(value.filter((todo) => todo.done).length) : '…');
}

let submit: (input: { id: string; done: boolean }) => Promise<unknown>;
function Toggle() {
	const store = useDataStore();
	submit = (input) => store.write(setDone, input);
	return null;
}

class Boundary extends React.Component<{ children?: React.ReactNode }, { message: string }> {
	override state = { message: '' };
	static getDerivedStateFromError(error: Error) {
		return { message: error.message };
	}
	override render() {
		return this.state.message ? h('p', null, this.state.message) : this.props.children;
	}
}

let root: Root | undefined;
let container: HTMLElement;

async function mount(store: DataStore) {
	container = document.createElement('div');
	root = createRoot(container);
	await act(() =>
		root!.render(
			h(
				DataProvider,
				{ store },
				h(
					Boundary,
					null,
					h(React.Suspense, { fallback: h('p', null, 'Loading') }, h(Titles), h(Toggle)),
					h(DoneCount),
				),
			),
		),
	);
}

afterEach(() => {
	root?.unmount();
	root = undefined;
});

describe('octane/data/react', () => {
	it('directs JavaScript snapshot callers to useReadSnapshot before reading the handle', () => {
		const handle = createDataStore({ transport: createServer().transport }).read(todos);
		const getSnapshot = vi.spyOn(handle, 'getSnapshot');
		function Legacy() {
			// @ts-expect-error JavaScript callers can still pass the removed options.
			useRead(handle, { suspend: false, fetch: false });
			return null;
		}
		expect(() => renderToString(h(Legacy))).toThrow(/useReadSnapshot/);
		expect(getSnapshot).not.toHaveBeenCalled();
	});

	it('keeps a first reader suspended after a live failure until a late cache can restore', async () => {
		vi.stubGlobal('crypto', webcrypto);
		const storage = memoryStorage();
		const secret = 'a session secret of at least sixteen bytes';
		const persist = { storage, partition: 'reader', key: secret };
		const before = createDataStore({ transport: createServer().transport, persist });
		await before.prefetch(todos, undefined);
		await before.dispose();
		const key = Promise.withResolvers<string>();
		const live = Promise.withResolvers<DataReply>();
		const transport = vi.fn(() => live.promise);
		const concurrent = read({ name: todos.name, output: todos.output, restore: 'concurrent' });
		const store = createDataStore({ transport, persist: { ...persist, key: () => key.promise } });
		function CachedTitles() {
			const list = useRead(useDataStore().read(concurrent));
			return h('output', null, list[0]?.title);
		}
		container = document.createElement('div');
		root = createRoot(container);
		try {
			await act(() =>
				root!.render(
					h(
						DataProvider,
						{ store },
						h(
							Boundary,
							null,
							h(React.Suspense, { fallback: h('p', null, 'Loading') }, h(CachedTitles)),
						),
					),
				),
			);
			await act(async () => {
				live.reject(new Error('offline'));
			});
			expect(container.textContent).toBe('Loading');
			await act(async () => {
				key.resolve(secret);
				await new Promise((resolve) => setTimeout(resolve, 30));
			});
			expect(container.querySelector('output')?.textContent).toBe('Tides');
			expect(transport).toHaveBeenCalledTimes(1);
		} finally {
			await act(() => root!.unmount());
			root = undefined;
			await store.dispose();
			vi.unstubAllGlobals();
		}
	});

	it('clears a mounted form after its store retires', async () => {
		const contract = { ...setDone, form: { id: 'text', done: 'checkbox' } as const };
		const store = createDataStore({
			transport: createServer().transport,
			form: {
				token: 'token',
				nonce: 'page',
				outcome: {
					write: contract.name,
					key: '',
					pending: false,
					values: { id: 'previous account' },
					issues: {},
					error: 'invalid',
				},
			},
		});
		function Fields() {
			const form = useForm(contract);
			return h('form', form.attrs, h('output', null, form.values['id'] ?? 'empty'), form.hidden());
		}
		container = document.createElement('div');
		root = createRoot(container);
		await act(() => root!.render(h(DataProvider, { store }, h(Boundary, null, h(Fields)))));
		expect(container.querySelector('output')?.textContent).toBe('previous account');
		await act(() => store.retire());
		expect(container.querySelector('output')?.textContent).toBe('empty');
		expect(container.querySelectorAll('input')).toHaveLength(0);
		const submit = new Event('submit', { bubbles: true, cancelable: true });
		await act(async () => {
			container.querySelector('form')!.dispatchEvent(submit);
		});
		expect(submit.defaultPrevented).toBe(true);
	});

	it('suspends until the first value and shares one load between components', async () => {
		const server = createServer();
		await mount(createDataStore({ transport: server.transport }));
		await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

		expect(container.querySelector('li')!.textContent).toBe('Tides');
		expect(container.querySelector('output')!.textContent).toBe('0');
		expect(server.log).toEqual(['list']);
	});

	it('shows an edit in every component at once and rolls it back when refused', async () => {
		const server = createServer();
		await mount(createDataStore({ transport: server.transport }));
		await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

		// The edit is on screen before any reply: flushSync renders inside the submitting task.
		let saved!: Promise<unknown>;
		await act(async () => {
			flushSync(() => {
				saved = submit({ id: 'a', done: true });
			});
			expect(container.querySelector('output')!.textContent).toBe('1');
			await saved;
		});
		expect(container.querySelector('output')!.textContent).toBe('1');

		// The row is gone on the server, so the next edit is refused.
		server.rows.length = 0;
		let refused!: Promise<unknown>;
		await act(async () => {
			flushSync(() => {
				refused = submit({ id: 'a', done: false }).catch((error) => error);
			});
			expect(container.querySelector('output')!.textContent).toBe('0');
			await refused;
		});
		expect(await refused).toMatchObject({ code: 'missing' });
		expect(container.querySelector('output')!.textContent).toBe('1');
		expect(container.querySelector('li')!.textContent).toBe('Tides');
	});

	it('sends a failed first load to the error boundary', async () => {
		await mount(createDataStore({ transport: () => Promise.reject(new Error('offline')) }));
		await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

		expect(container.textContent).toBe('offline');
	});
});
