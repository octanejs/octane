import * as devalue from 'devalue';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
	createDataStore,
	DataError,
	DataRetiredError,
	DataUncertainError,
	entity,
	feed,
	httpTransport,
	listen,
	memoryStorage,
	pubSubListener,
	receive,
	read,
	view,
	write,
	type DataReply,
	type DataStore,
	type PersistOptions,
	type ReadHandle,
	type Transport,
	type Write,
} from '../src/data/index.js';
import { createDataHandler } from '../src/data/server.js';
import { loading } from '../src/data/store.js';
import { installTestClock } from 'octane/testing';
import {
	addTodo,
	createServer,
	firstTodo,
	holdOneReply,
	isTodo,
	renameTodo,
	removeTodo,
	schema,
	setAllDone,
	setDone,
	Todo,
	todoPages,
	todos,
	type TodoItem,
} from './_data-todos.js';

/** Observe a read and wait for its first value. */
async function observe<T>(handle: { getSnapshot(): { value: T | undefined }; subscribe: any }) {
	const notify = vi.fn();
	const stop = handle.subscribe(notify);
	await vi.waitFor(() => expect(handle.getSnapshot().value).toBeDefined());
	return { notify, stop };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A list whose selector names its entity only while it holds rows. */
const optionalTodos = read({
	name: todos.name,
	output: todos.output,
	tags: ['list'],
	fresh: 60_000,
	entities: (rows) => (rows.length ? Todo.from(rows) : []),
});

/** The same rows in an object, whose shape says nothing about the entity it shows while empty. */
const optionalPage = read({
	name: todos.name,
	output: {
		'~standard': {
			version: 1,
			vendor: 'test',
			validate: (value: unknown) => ({ value: { rows: value as TodoItem[] } }),
		},
	},
	tags: ['list'],
	fresh: 60_000,
	entities: ({ rows }) => (rows.length ? Todo.from(rows) : []),
});

/** An entity none of the shared reads select. */
const Note = entity(
	'note',
	schema<{ id: string }>((value) => typeof value?.id === 'string'),
);
const addNote = write({
	name: 'notes.add',
	input: schema<{ text: string }>((value) => typeof value?.text === 'string'),
	creates: Note,
	draft: (_, id) => ({ id }),
});

describe('octane/data store', () => {
	it('wakes a suspended first reader when a replacement refresh supplies the value', async () => {
		const count = read({
			name: 'count',
			output: schema<number>((value) => typeof value === 'number'),
			cancel: true,
			persist: false,
		});
		const older = Promise.withResolvers<DataReply>();
		const newer = Promise.withResolvers<DataReply>();
		const transport = vi
			.fn<Transport>()
			.mockImplementationOnce(() => older.promise)
			.mockImplementationOnce(() => newer.promise);
		const store = createDataStore({ transport });
		const handle = store.read(count);
		let awake = false;
		const suspended = loading(store, handle).then(() => (awake = true));
		try {
			await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
			const refresh = handle.refresh();
			await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
			expect(awake).toBe(false);
			newer.resolve({ ok: true, value: 42 });
			await refresh;
			await settled();
			expect(handle.getSnapshot()).toMatchObject({ status: 'ready', value: 42 });
			expect(awake).toBe(true);
			older.resolve({ ok: true, value: 10 });
			await suspended;
			expect(handle.getSnapshot().value).toBe(42);
		} finally {
			older.resolve({ ok: true, value: 10 });
			newer.resolve({ ok: true, value: 42 });
			await suspended;
			await store.dispose();
		}
	});

	it.each(['invalidate', 'forget', 'refused publication'] as const)(
		'reloads a superseded first read before waking its suspended reader (%s)',
		async (cause) => {
			const count = read({
				name: 'count',
				output: schema<number>((value) => typeof value === 'number'),
				tags: ['count'],
				cancel: true,
				persist: false,
			});
			const older = Promise.withResolvers<DataReply>();
			const newer = Promise.withResolvers<DataReply>();
			const transport = vi
				.fn<Transport>()
				.mockImplementationOnce(() => older.promise)
				.mockImplementationOnce(() => newer.promise);
			const store = createDataStore({ transport });
			const handle = store.read(count);
			const snapshots: Array<ReturnType<typeof handle.getSnapshot>> = [];
			const waiting = loading(store, handle).then(() => snapshots.push(handle.getSnapshot()));
			try {
				await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
				if (cause === 'invalidate') store.invalidate(['count']);
				else if (cause === 'forget') await store.forget(count, undefined);
				else
					await expect(
						store.publish(count, undefined, 'invalid' as unknown as number),
					).rejects.toThrow();
				await settled();
				expect(snapshots).toEqual([]);
				await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
				newer.resolve({ ok: true, value: 42 });
				await waiting;
				expect(snapshots).toEqual([expect.objectContaining({ status: 'ready', value: 42 })]);
			} finally {
				older.resolve({ ok: true, value: 10 });
				newer.resolve({ ok: true, value: 42 });
				await store.dispose();
				await waiting;
			}
		},
	);

	it.each(['retire', 'dispose'] as const)('signals retirement once when %s starts', async (end) => {
		const store = createDataStore({ transport: createServer().transport });
		const signal = store.retirementSignal;
		const notifications: boolean[] = [];
		signal.addEventListener('abort', () => notifications.push(store.retired));

		const cleanup = store[end]();
		expect(notifications).toEqual([true]);
		expect(store.retirementSignal).toBe(signal);
		expect(signal.aborted).toBe(true);
		expect(signal.reason).toBeInstanceOf(DataRetiredError);
		expect(signal.reason?.cause).not.toBe('owner-lost');
		await cleanup;
		await store.retire();
		expect(notifications).toEqual([true]);
	});

	it('lets a paused reader follow a live reader without keeping its fetches active', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const handle = store.read(todos);
		const titles: Array<string | undefined> = [];
		const stop = handle.subscribe(() => titles.push(handle.getSnapshot().value?.[0]?.title), {
			fetch: false,
		});
		await settled();
		expect(server.log).toEqual([]);
		expect(handle.getSnapshot().status).toBe('pending');

		const live = await observe(handle);
		expect(titles.at(-1)).toBe('Tides');
		live.stop();
		server.rows[0]!.title = 'Atoll';
		await store.write(setDone, { id: 'a', done: true });
		store.invalidate(['todo']);
		await settled();
		expect(handle.getSnapshot().value?.[0]?.done).toBe(true);
		expect(titles.at(-1)).toBe('Tides');
		expect(server.log).toEqual(['list', 'setDone true']);

		await handle.refresh();
		expect(titles.at(-1)).toBe('Atoll');
		const forgotten = store.forget(todos, undefined);
		expect(titles.at(-1)).toBeUndefined();
		await forgotten;
		await store.publish(todos, undefined, server.rows);
		expect(titles.at(-1)).toBe('Atoll');
		await store.retire();
		expect(titles.at(-1)).toBeUndefined();
		stop();
	});

	it('does no network work until a read is observed, and shares one load', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);

		expect(list.getSnapshot().status).toBe('pending');
		expect(list.getSnapshot()).toBe(list.getSnapshot());
		expect(server.log).toEqual([]);

		list.subscribe(() => {});
		store.read(todos, undefined).subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		expect(server.log).toEqual(['list']);
		expect(list.getSnapshot().value).toEqual([{ id: 'a', title: 'Tides', done: false }]);
	});

	it('keeps distinct wire inputs separate while sharing equivalent plain objects', async () => {
		const query = read({
			name: 'lookup',
			input: schema<unknown>(() => true),
			output: schema<number>(() => true),
		});
		let calls = 0;
		const store = createDataStore({ transport: async () => ({ ok: true, value: ++calls }) });
		const cyclic: unknown[] = [];
		cyclic.push(cyclic);
		const inputs = [
			cyclic,
			new Map([['q', 1]]),
			new Map([['q', 2]]),
			{},
			new Set([1]),
			null,
			NaN,
			{ x: undefined },
			'2020-01-01T00:00:00.000Z',
			new Date('2020-01-01'),
			1n,
			{ a: 1, b: 2 },
			// Primitives and flat objects that print alike but are different inputs.
			1,
			'1',
			0,
			-0,
			true,
			'true',
			'null',
			Object.assign(Object.create(null), { a: 1, b: 2 }),
			{ a: 'b","c":1' },
			{ a: 'b', c: 1 },
			{ 'a,b': 1 },
			{ a: { b: 1 } },
		];
		for (const input of inputs) await store.prefetch(query, input);
		expect(inputs.map((input) => store.read(query, input).getSnapshot().value)).toEqual(
			inputs.map((_, i) => i + 1),
		);
		expect(store.read(query, { b: 2, a: 1 })).toBe(store.read(query, { a: 1, b: 2 }));
		expect(store.read(query, { a: 'b', c: 1 })).toBe(store.read(query, { c: 1, a: 'b' }));
		await store.retire();
	});

	it('keeps a value whose retention is longer than a timer can wait', async () => {
		const server = createServer();
		const kept = read({ ...todos, keep: Infinity, fresh: Infinity } as any) as typeof todos;
		const store = createDataStore({ transport: server.transport });
		await store.prefetch(kept, undefined);
		await new Promise((resolve) => setTimeout(resolve, 20));
		await store.prefetch(kept, undefined);
		expect(store.read(kept).getSnapshot().status).toBe('ready');
		expect(server.log).toEqual(['list']);
		await store.retire();
	});

	it('prefetches once until a reader shows the value, then reloads by age', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		// Hovering a link, then the route it opens: its reader shows the first load.
		await store.prefetch(todos, undefined);
		await store.prefetch(todos, undefined);
		const list = store.read(todos, undefined);
		const stop = list.subscribe(() => {});
		await settled();
		expect(server.log).toEqual(['list']);
		stop();
		await store.prefetch(todos, undefined);
		expect(server.log).toEqual(['list', 'list']);
		await store.retire();
	});

	it('rejoins the current read when an evicted handle is observed or refreshed', async () => {
		const clock = installTestClock();
		try {
			const server = createServer();
			const contract = { ...todos, keep: 5, fresh: 60_000 };
			const store = createDataStore({ transport: server.transport });
			const old = store.read(contract, undefined);
			await store.prefetch(contract, undefined);
			await clock.advance(6);
			const current = store.read(contract, undefined);
			const stop = current.subscribe(() => {});
			const stopOld = old.subscribe(() => {});
			await store.prefetch(contract, undefined);
			expect(server.log).toEqual(['list', 'list']);
			server.rows[0]!.title = 'Atoll';
			await old.refresh();
			expect(current.getSnapshot().value?.[0]?.title).toBe('Atoll');
			expect(old.getSnapshot()).toBe(current.getSnapshot());
			stopOld();
			stop();
			await store.retire();
		} finally {
			clock.uninstall();
		}
	});

	it('calls the transport after the synchronous work that started a load', async () => {
		const server = createServer();
		const calls: string[] = [];
		const store = createDataStore({
			transport: (request, signal) => {
				calls.push(request.name);
				return server.transport(request, signal);
			},
		});

		// A component that reads unloaded data starts the load while it renders.
		const load = store.prefetch(todos, undefined);
		expect(calls).toEqual([]);
		await load;
		expect(calls).toEqual(['todos.list']);
	});

	it('shows a patch in every view at once and settles it in one round trip', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		const first = store.read(firstTodo, undefined);
		await observe(list);
		await observe(first);
		server.log.length = 0;

		const saved = store.write(setDone, { id: 'a', done: true });
		// Same task as the call: no reply has arrived yet.
		expect(list.getSnapshot().value![0].done).toBe(true);
		expect(first.getSnapshot().value!.todo.done).toBe(true);

		await saved;
		await settled();
		// The write's response carried both reads, so neither reloaded.
		expect(server.log).toEqual(['setDone true', 'list', 'first']);
		expect(list.getSnapshot().value![0].done).toBe(true);
		expect(list.getSnapshot().stale).toBe(true);
		expect(list.getSnapshot().refreshing).toBe(false);
	});

	it('uses the operation ID as the new row ID, and removes a row by ID', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		await observe(list);

		const added = store.write(addTodo, { title: 'Night tides' });
		const optimistic = list.getSnapshot().value![1];
		expect(optimistic).toMatchObject({ title: 'Night tides', done: false });
		await added;
		await settled();
		expect(list.getSnapshot().value).toHaveLength(2);
		expect(list.getSnapshot().value![1].id).toBe(optimistic.id);
		expect(server.rows[1].id).toBe(optimistic.id);

		const removed = store.write(removeTodo, { id: 'a' });
		expect(list.getSnapshot().value!.map((todo) => todo.id)).toEqual([optimistic.id]);
		await removed;
		await settled();
		expect(list.getSnapshot().value!.map((todo) => todo.id)).toEqual([optimistic.id]);
	});

	it.each(['refresh', 'prefetch'])(
		'drops a confirmed draft missing from a newer %s',
		async (load) => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			const list = store.read({ ...todos, fresh: Infinity });
			try {
				await list.refresh();
				held.hold();
				const add = store.write(addTodo, { title: 'Gone' });
				await held.answered;
				server.rows.pop();
				if (load === 'refresh') await list.refresh();
				else {
					store.invalidate(['todo']);
					await store.prefetch(todos, undefined);
				}
				expect(list.getSnapshot().value?.[1]?.title).toBe('Gone');
				held.release();
				await add;
				expect(list.getSnapshot().value).toEqual(server.rows);
				expect(store.dehydrate()).not.toContain('Gone');
			} finally {
				held.release();
				await store.dispose();
			}
		},
	);

	describe('an edit that reaches the server after a refresh read its rows', () => {
		/** A list and a store whose writes reach the server once `send` is called. */
		function lateWrites({ transport }: { transport: Transport } = createServer()) {
			const sent = Promise.withResolvers<void>();
			let offline = false;
			const store = createDataStore({
				async transport(request, signal) {
					if (request.kind === 'write') await sent.promise;
					else if (offline) throw new Error('offline');
					return transport(request, signal);
				},
			});
			return {
				store,
				list: store.read({ ...todos, fresh: Infinity }),
				send: sent.resolve,
				offline: (value: boolean) => (offline = value),
			};
		}

		/** Subscribe to a read. Returns every state it shows, as its titles, with `+` for done. */
		function record(handle: ReadHandle<TodoItem[]>, options?: { fetch: boolean }) {
			const shown: string[] = [];
			const look = () => {
				const { value } = handle.getSnapshot();
				const rows = value?.map(({ title, done }) => title + (done ? '+' : '')).join(', ');
				if (rows !== undefined && rows !== shown.at(-1)) shown.push(rows);
			};
			handle.subscribe(look, options);
			look();
			return shown;
		}

		it.each<[string, Write<any, any>, object, string]>([
			['a changed row', setDone, { id: 'a', done: true }, 'Tides+'],
			['a renamed row', renameTodo, { id: 'a', title: 'Edited' }, 'Edited'],
			['a new row', addTodo, { title: 'Waves' }, 'Tides, Waves'],
			['a removed row', removeTodo, { id: 'a' }, ''],
		])('keeps %s on screen until the reload lands', async (_, write, input, edited) => {
			const { store, list, send } = lateWrites();
			const page = store.read({ ...todoPages, fresh: Infinity }, undefined);
			const shown = [record(list), record(page)];
			await Promise.all([list.refresh(), page.refresh()]);
			const edit = store.write(write, input);
			await Promise.all([list.refresh(), page.refresh()]);
			send();
			await edit;
			await vi.waitFor(() => {
				for (const handle of [list, page])
					expect(handle.getSnapshot()).toMatchObject({ refreshing: false, stale: false });
			});
			expect(shown).toEqual([
				['Tides', edited],
				['Tides', edited],
			]);
			await store.dispose();
		});

		it('keeps a rename whose refresh read other changes', async () => {
			const server = createServer();
			server.rows.push({ id: 'b', title: 'Waves', done: false });
			const { store, list, send } = lateWrites(server);
			const shown = record(list);
			await list.refresh();
			const edit = store.write(renameTodo, { id: 'a', title: 'Edited' });
			for (const row of server.rows) row.done = true;
			await list.refresh();
			send();
			await edit;
			await vi.waitFor(() => expect(list.getSnapshot().stale).toBe(false));
			expect(shown).toEqual(['Tides, Waves', 'Edited, Waves', 'Edited+, Waves+']);
			await store.dispose();
		});

		it('shows what the refresh read if the reload fails, and the edit no more', async () => {
			const server = createServer();
			const { store, list, send, offline } = lateWrites(server);
			const shown = record(list);
			// A read from before the edit still needs it.
			await Promise.all([list.refresh(), store.prefetch(firstTodo, undefined)]);
			const edit = store.write(setDone, { id: 'a', done: true });
			await list.refresh();
			offline(true);
			send();
			await edit;
			await vi.waitFor(() => expect(list.getSnapshot().error).toBeDefined());
			expect(shown).toEqual(['Tides', 'Tides+', 'Tides']);
			offline(false);
			server.rows[0] = { id: 'a', title: 'Newer', done: false };
			await list.refresh();
			expect(shown).toEqual(['Tides', 'Tides+', 'Tides', 'Newer']);
			await store.dispose();
		});

		it('does not show it again to a paused reader that resumes', async () => {
			const server = createServer();
			const { store, list, send } = lateWrites(server);
			await Promise.all([list.refresh(), store.prefetch(firstTodo, undefined)]);
			const shown = record(list, { fetch: false });
			const edit = store.write(setDone, { id: 'a', done: true });
			await list.refresh();
			send();
			await edit;
			expect(shown).toEqual(['Tides', 'Tides+', 'Tides']);
			server.rows[0] = { id: 'a', title: 'Newer', done: false };
			list.subscribe(() => {});
			await vi.waitFor(() => expect(list.getSnapshot().stale).toBe(false));
			expect(shown).toEqual(['Tides', 'Tides+', 'Tides', 'Newer']);
			await store.dispose();
		});

		it.each([null, undefined])(
			'sends a create whose input is %s, and keeps its row',
			async (input) => {
				const rows = [{ id: 'a', title: 'Tides', done: false }];
				const addEmpty = write({
					name: 'todos.addEmpty',
					input: schema<null | undefined>((value) => value === input),
					creates: Todo,
					draft: (_, id) => ({ id, title: 'Waves', done: false }),
				});
				const { store, list, send } = lateWrites({
					async transport(request) {
						if (request.kind === 'read') return { ok: true, value: structuredClone(rows) };
						rows.push({ id: request.operationId!, title: 'Waves', done: false });
						return { ok: true, value: undefined };
					},
				});
				const shown = record(list);
				await list.refresh();
				const edit = store.write(addEmpty, input);
				await list.refresh();
				send();
				await edit;
				await vi.waitFor(() =>
					expect(list.getSnapshot()).toMatchObject({ refreshing: false, stale: false }),
				);
				expect(list.getSnapshot().value).toEqual(rows);
				expect(shown).toEqual(['Tides', 'Tides, Waves']);
				await store.dispose();
			},
		);

		it.each<[string, string[], string[]]>([
			['shows later changes', ['Later', 'Tides'], ['Later+', 'Tides+']],
			['keeps the edit over an earlier copy', ['Tides'], ['Edited+']],
		])('%s that a feed brings before the reload lands', async (_, titles, expected) => {
			const server = createServer();
			let reload: Promise<void> | undefined;
			const { store, list, send } = lateWrites({
				async transport(request, signal) {
					const reply = await server.transport(request, signal);
					if (request.kind === 'read') await reload;
					return reply;
				},
			});
			const shown = record(list);
			await list.refresh();
			const edit = store.write(renameTodo, { id: 'a', title: 'Edited' });
			await list.refresh();
			const landing = Promise.withResolvers<void>();
			reload = landing.promise;
			send();
			await edit;
			expect(shown.splice(0)).toEqual(['Tides', 'Edited']);
			for (const title of titles)
				receive(store, [{ put: Todo, value: { id: 'a', title, done: true } }]);
			expect(shown).toEqual(expected);
			server.rows[0] = { id: 'a', title: expected.at(-1)!.slice(0, -1), done: true };
			landing.resolve();
			await vi.waitFor(() => expect(list.getSnapshot().stale).toBe(false));
			expect(shown).toEqual(expected);
			await store.dispose();
		});

		it('does not bring back a new row that a feed removes from a list that had it', async () => {
			const rows = [{ id: 'a', title: 'Tides', done: false }];
			let reload: Promise<void> | undefined;
			const { store, list, send } = lateWrites({
				async transport({ kind, name }) {
					if (kind === 'write') return { ok: true, value: undefined };
					// The other list's refresh runs before the write reaches the server.
					const missed = name === 'todos.other' && !reload;
					await reload;
					return { ok: true, value: structuredClone(missed ? rows.slice(0, 1) : rows) };
				},
			});
			const other = store.read({ ...todos, name: 'todos.other', fresh: Infinity });
			const shown = record(list);
			record(other);
			await Promise.all([list.refresh(), other.refresh()]);
			const edit = store.write(addTodo, { title: 'Waves' });
			const added = list.getSnapshot().value![1]!;
			rows.push(added);
			await Promise.all([list.refresh(), other.refresh()]);
			const landing = Promise.withResolvers<void>();
			reload = landing.promise;
			send();
			await edit;
			rows.pop();
			receive(store, [{ remove: Todo, id: added.id }]);
			expect(shown).toEqual(['Tides', 'Tides, Waves', 'Tides']);
			landing.resolve();
			await vi.waitFor(() => expect(list.getSnapshot().stale).toBe(false));
			expect(shown).toEqual(['Tides', 'Tides, Waves', 'Tides']);
			await store.dispose();
		});

		it('shows a later change that another read brings before its own reload lands', async () => {
			const server = createServer();
			const landing = Promise.withResolvers<void>();
			let confirmed = false;
			const { store, list, send } = lateWrites({
				async transport(request, signal) {
					const reply = await server.transport(request, signal);
					if (request.kind === 'write') {
						confirmed = true;
						server.rows[0]!.title = 'Later';
					} else if (confirmed && request.name === todos.name) await landing.promise;
					return reply;
				},
			});
			const page = store.read({ ...todoPages, fresh: Infinity }, undefined);
			const shown = [record(list), record(page)];
			await Promise.all([list.refresh(), page.refresh()]);
			const edit = store.write(renameTodo, { id: 'a', title: 'Edited' });
			await Promise.all([list.refresh(), page.refresh()]);
			send();
			await edit;
			await vi.waitFor(() => expect(page.getSnapshot().stale).toBe(false));
			expect(list.getSnapshot().stale).toBe(true);
			expect(shown).toEqual([
				['Tides', 'Edited', 'Later'],
				['Tides', 'Edited', 'Later'],
			]);
			landing.resolve();
			await store.dispose();
		});

		it.each<[string, Write<any, any>, object, string]>([
			['a changed row', setDone, { id: 'a', done: true }, 'Tides+'],
			['a renamed row', renameTodo, { id: 'a', title: 'Edited' }, 'Edited'],
			['a new row', addTodo, { title: 'Waves' }, 'Tides, Waves'],
			['a removed row', removeTodo, { id: 'a' }, ''],
		])('keeps %s on screen in a read opened after the edit', async (_, write, input, edited) => {
			for (const opened of ['list', 'page']) {
				const { store, list, send } = lateWrites();
				const page = store.read({ ...todoPages, fresh: Infinity }, undefined);
				const [first, second] = opened === 'page' ? [list, page] : [page, list];
				record(first);
				await first.refresh();
				const edit = store.write(write, input);
				// Its first load still misses the edit.
				const shown = record(second);
				await vi.waitFor(() => expect(second.getSnapshot().status).toBe('ready'));
				send();
				await edit;
				await vi.waitFor(() => {
					for (const handle of [list, page])
						expect(handle.getSnapshot()).toMatchObject({ refreshing: false, stale: false });
				});
				expect(shown).toEqual([edited]);
				await store.dispose();
			}
		});

		it('drops a new row the list leaves out without another request', async () => {
			const log: string[] = [];
			const handler = createDataHandler({}, (handle) => [
				handle(todos, () => (log.push('list'), [{ id: 'a', title: 'Tides', done: false }])),
				handle(addTodo, () => void log.push('add')),
			]);
			const { store, list, send } = lateWrites({
				transport: httpTransport('https://app.test/data', {
					fetch: (url, init) => handler(new Request(url as string, init)),
				}),
			});
			const shown = record(list);
			await list.refresh();
			const edit = store.write(addTodo, { title: 'Waves' });
			await list.refresh();
			log.length = 0;
			send();
			await edit;
			await vi.waitFor(() => expect(shown).toEqual(['Tides', 'Tides, Waves', 'Tides']));
			await settled();
			// The reply to the write brings the list along.
			expect(log).toEqual(['add', 'list']);
			await store.dispose();
		});
	});

	it.each(['changed', 'added'])(
		'keeps a row %s since a bundled page was read, even after forgetting its newer list',
		async (change) => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			const page = store.read({ ...todoPages, fresh: Infinity }, undefined);
			const stop = page.subscribe(() => {});
			try {
				await store.prefetch(todoPages, undefined);
				const row = server.rows[0]!;
				if (change === 'added') server.rows.pop();
				held.hold();
				const edit = store.write(setAllDone, { done: false });
				await held.answered;
				if (change === 'added') server.rows.push(row);
				row.done = true;
				await store.prefetch(todos, undefined);
				await store.forget(todos, undefined);
				expect(page.getSnapshot().value).toEqual(server.rows);
				held.release();
				await edit;
				await settled();
				expect(page.getSnapshot().value).toEqual(server.rows);
			} finally {
				held.release();
				stop();
				await store.dispose();
			}
		},
	);

	it('keeps a row from the page of a later write when an earlier write replies last', async () => {
		const any = schema<unknown>(() => true);
		const pages = [
			{ ...todoPages, name: 'pages.first', tags: ['first'], fresh: Infinity },
			{ ...todoPages, name: 'pages.second', tags: ['second'], fresh: Infinity },
		];
		const earlier = write({ name: 'earlier', input: any, invalidates: ['second'] });
		const later = write({ name: 'later', input: any, invalidates: ['first'] });
		const row = { id: 'a', title: 'Old', done: false };
		const renamed = { ...row, title: 'New' };
		let rows = [row];
		const replies: (() => void)[] = [];
		const store = createDataStore({
			transport: async (request) => {
				if (request.kind === 'read') return { ok: true, value: rows };
				const refreshed = request.refresh!.map((item) => ({ ...item, value: rows }));
				await new Promise<void>((resolve) => replies.push(resolve));
				return { ok: true, value: undefined, refreshed };
			},
		});
		const [first, second] = pages.map((page) => store.read(page, undefined));
		const stops = [first!, second!].map((page) => page.subscribe(() => {}));
		try {
			for (const page of pages) await store.prefetch(page, undefined);
			const sent = store.write(earlier, null);
			await settled();
			rows = [renamed];
			const next = store.write(later, null);
			await settled();
			replies[1]!();
			await next;
			await vi.waitFor(() => expect(first!.getSnapshot().value).toEqual(rows));
			replies[0]!();
			await sent;
			await vi.waitFor(() => expect(second!.getSnapshot()).toMatchObject({ value: rows }));
			await settled();
			for (const page of [first!, second!])
				expect(page.getSnapshot()).toMatchObject({ value: rows, stale: false });
		} finally {
			for (const stop of stops) stop();
			await store.dispose();
		}
	});

	it('removes only the rejected edit and keeps newer server data', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		await observe(list);

		// The row is renamed and then deleted remotely, so the write is refused.
		server.rows[0].title = 'Night tides';
		await list.refresh();
		server.rows.length = 0;
		const saved = store.write(setDone, { id: 'a', done: true });
		expect(list.getSnapshot().value![0]).toMatchObject({ title: 'Night tides', done: true });

		await expect(saved).rejects.toMatchObject({ name: 'DataError', code: 'missing' });
		expect(list.getSnapshot().value![0]).toMatchObject({ title: 'Night tides', done: false });
	});

	it('never validates on the client alone: the server refuses forged input', async () => {
		const server = createServer();
		const reply = await server.transport(
			{ kind: 'write', name: 'todos.setDone', input: { id: 'a', done: 'yes' }, operationId: 'x' },
			new AbortController().signal,
		);
		expect(reply).toMatchObject({ ok: false, code: 'invalid' });
		expect(server.log).toEqual([]);

		const store = createDataStore({ transport: server.transport });
		await expect(store.write(setDone, { id: 'a', done: 'yes' as any })).rejects.toBeInstanceOf(
			DataError,
		);
		expect(server.log).toEqual([]);
	});

	it('keeps a committed write with an invalid server output uncertain until its receipt is known', async () => {
		const positive = schema<number>((value) => typeof value === 'number' && value > 0);
		const mark = write({
			name: setDone.name,
			input: setDone.input,
			patches: Todo,
			output: positive,
		});
		const applied: string[] = [];
		const handler = createDataHandler({}, (handle) => [
			handle(todos, () => [{ id: 'a', title: 'Tides', done: applied.length > 0 }]),
			handle(mark, (_input, call) => {
				applied.push(call.operationId);
				return 0;
			}),
		]);
		const store = createDataStore({
			transport: handler.transport(new Request('https://app.test/')),
		});
		const list = store.read(todos, undefined);
		await observe(list);

		const result = await store.write(mark, { id: 'a', done: true }).catch((error) => error);
		expect(result).toBeInstanceOf(DataUncertainError);
		expect(applied).toEqual([result.operationId]);
		expect(list.getSnapshot().value![0].done).toBe(true);
		store.settle(result.operationId, true);
		await vi.waitFor(() => expect(list.getSnapshot().refreshing).toBe(false));
		expect(list.getSnapshot().value![0].done).toBe(true);
		expect(applied).toHaveLength(1);
	});

	it('keeps an uncertain edit without counting it twice, until its outcome is named', async () => {
		const server = createServer();
		let dropReply = true;
		const transport: Transport = async (request, signal) => {
			const reply = await server.transport(request, signal);
			if (request.kind === 'write' && dropReply) throw new Error('connection reset');
			return reply;
		};
		const store = createDataStore({ transport });
		const list = store.read(todos, undefined);
		await observe(list);

		// The server commits the write; only the reply is lost.
		const error = (await store
			.write(addTodo, { title: 'Night tides' })
			.catch((thrown) => thrown)) as DataUncertainError;
		expect(error).toBeInstanceOf(DataUncertainError);
		expect(server.rows).toHaveLength(2);
		expect(list.getSnapshot().value).toHaveLength(2);

		// A reload that already includes the write shows it once, not twice.
		await list.refresh();
		expect(list.getSnapshot().value).toHaveLength(2);

		store.settle(error.operationId, true);
		await vi.waitFor(() => expect(list.getSnapshot().refreshing).toBe(false));
		expect(list.getSnapshot().value).toHaveLength(2);

		// A write that did not land is removed when a lookup says so.
		dropReply = false;
		const lost: Transport = () => Promise.reject(new Error('offline'));
		const offline = createDataStore({
			transport: (request, signal) =>
				request.kind === 'write' ? lost(request, signal) : server.transport(request, signal),
		});
		const offlineList = offline.read(todos, undefined);
		await observe(offlineList);
		const failed = (await offline
			.write(removeTodo, { id: 'a' })
			.catch((thrown) => thrown)) as DataUncertainError;
		expect(offlineList.getSnapshot().value).toHaveLength(1);
		offline.settle(failed.operationId, false);
		expect(offlineList.getSnapshot().value).toHaveLength(2);
	});

	it('can settle a write when its transport rejected with a DataError after committing', async () => {
		const server = createServer();
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.kind === 'write') throw new DataError('unreadable');
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		await observe(list);
		const error = await store.write(setDone, { id: 'a', done: true }).catch((reason) => reason);
		if (!(error instanceof DataUncertainError)) throw new Error('expected an uncertain write');
		expect(list.getSnapshot().value![0].done).toBe(true);
		store.settle(error.operationId, true);
		await vi.waitFor(() => expect(list.getSnapshot().refreshing).toBe(false));
		expect(server.log.filter((line) => line.startsWith('setDone'))).toEqual(['setDone true']);
	});

	it('sends writes to one entity in the order they were submitted', async () => {
		const server = createServer();
		let writes = 0;
		const store = createDataStore({
			// The first write is the slowest to reach the server.
			transport: async (request, signal) => {
				if (request.kind === 'write' && writes++ === 0) await new Promise((r) => setTimeout(r, 20));
				return server.transport(request, signal);
			},
		});
		const list = store.read(todos, undefined);
		await observe(list);

		const sent = [true, false].map((done) => store.write(setDone, { id: 'a', done }));
		expect(list.getSnapshot().value![0].done).toBe(false);
		await Promise.all(sent);
		await settled();

		expect(server.log.filter((line) => line.startsWith('setDone'))).toEqual([
			'setDone true',
			'setDone false',
		]);
		expect(server.rows[0].done).toBe(false);
		expect(list.getSnapshot().value![0].done).toBe(false);
	});

	it('still sends a later edit to a record after an earlier edit to it is refused', async () => {
		const server = createServer();
		let writes = 0;
		const store = createDataStore({
			transport: async (request, signal) => {
				if (request.kind === 'write' && writes++ === 0) {
					await new Promise((resolve) => setTimeout(resolve, 20));
					return { ok: false, code: 'conflict' };
				}
				return server.transport(request, signal);
			},
		});
		const list = store.read(todos, undefined);
		await observe(list);

		const first = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
		const second = store.write(setDone, { id: 'a', done: false });
		expect(await first).toMatchObject({ name: 'DataError', code: 'conflict' });
		await second;
		await settled();

		// Order is kept, but the second edit does not depend on the first succeeding.
		expect(server.log.filter((line) => line.startsWith('setDone'))).toEqual(['setDone false']);
		expect(list.getSnapshot().value![0].done).toBe(false);
	});

	it('keeps a confirmed edit visible until a value that includes it arrives', async () => {
		const server = createServer();
		let release!: () => void;
		let held = false;
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				// This service returns no refreshed reads, and its reload is slow.
				if (request.kind === 'write') return { ok: true, value: undefined };
				if (held) await new Promise<void>((resolve) => (release = resolve));
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		await observe(list);
		held = true;

		await store.write(setDone, { id: 'a', done: true });
		expect(list.getSnapshot()).toMatchObject({ refreshing: true });
		expect(list.getSnapshot().value![0].done).toBe(true);

		await vi.waitFor(() => expect(release).toBeDefined());
		release();
		await vi.waitFor(() => expect(list.getSnapshot().refreshing).toBe(false));
		expect(list.getSnapshot().value![0].done).toBe(true);
	});

	it('does not let a superseded reply overwrite a newer value', async () => {
		const server = createServer();
		let releaseFirst!: () => void;
		let reads = 0;
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (reads++ === 0) await new Promise<void>((resolve) => (releaseFirst = resolve));
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(releaseFirst).toBeDefined());

		server.rows[0].title = 'Night tides';
		await list.refresh();
		expect(list.getSnapshot().value![0].title).toBe('Night tides');

		releaseFirst();
		await settled();
		expect(list.getSnapshot().value![0].title).toBe('Night tides');
	});

	it('serves a fresh value without reloading and keeps a stale one visible while it reloads', async () => {
		const clock = installTestClock();
		try {
			const server = createServer();
			const fresh = read({ ...todos, name: 'todos.list', fresh: 1_000 } as any) as typeof todos;
			const store = createDataStore({ transport: server.transport });
			const list = store.read(fresh, undefined);
			const stop = list.subscribe(() => {});
			await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
			stop();

			list.subscribe(() => {})();
			expect(server.log).toEqual(['list']);

			await clock.advance(999);
			list.subscribe(() => {})();
			expect(server.log).toEqual(['list']);

			await clock.advance(1);
			list.subscribe(() => {});
			expect(list.getSnapshot()).toMatchObject({ status: 'ready', refreshing: true });
			expect(list.getSnapshot().value).toHaveLength(1);
			await vi.waitFor(() => expect(list.getSnapshot().refreshing).toBe(false));
			expect(server.log).toEqual(['list', 'list']);
		} finally {
			clock.uninstall();
		}
	});

	it('keeps a newer row in a stale list after the view that loaded it expires', async () => {
		const clock = installTestClock();
		try {
			const server = createServer();
			server.rows.push({ id: 'b', title: 'Other', done: false });
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			await store.prefetch(todos, undefined);
			const conditional = {
				...firstTodo,
				entities: ({ todo }: { todo: TodoItem }) => (todo.title === 'New' ? [] : Todo.from(todo)),
			};
			await store.prefetch(conditional, undefined);
			const original = store.read(todos, undefined).getSnapshot().value![0];
			server.rows[0].title = 'New';
			await store.prefetch({ ...todoPages, keep: 10 }, undefined);
			const list = store.read(todos, undefined);
			const detail = store.read(conditional, undefined);
			expect(list.getSnapshot().value?.[0].title).toBe('New');

			server.rows.length = 0;
			held.hold();
			const refused = store.write(setDone, { id: 'a', done: true });
			await held.answered;
			await clock.advance(10);
			store.invalidate(['todo']);
			expect(list.getSnapshot()).toMatchObject({
				stale: true,
				value: [{ title: 'New', done: true }, { title: 'Other' }],
			});

			held.release();
			await expect(refused).rejects.toMatchObject({ code: 'missing' });
			expect(list.getSnapshot().value?.[0]).toMatchObject({ title: 'New', done: false });
			expect(detail.getSnapshot().value?.todo).toMatchObject({ title: 'New', done: false });

			receive(store, [{ put: Todo, value: { id: 'b', title: 'Updated', done: true } }]);
			expect(list.getSnapshot().value?.map((row) => row.title)).toEqual(['New', 'Updated']);
			receive(store, [{ put: Todo, value: original }]);
			expect(list.getSnapshot().value?.[0].title).toBe('Tides');
			await store.forget(conditional, undefined);
			server.rows.push({ id: 'a', title: 'Later', done: true });
			await store.prefetch({ ...todoPages, keep: 10 }, undefined);
			await clock.advance(10);
			store.invalidate(['todo']);
			expect(list.getSnapshot().value?.[0].title).toBe('Later');
		} finally {
			clock.uninstall();
		}
	});

	it.each(['refresh', 'offline', 'put', 'remove', 'fallback'])(
		'orders an evicted row against a validating feed (%s)',
		async (scenario) => {
			const offline = scenario === 'offline' || scenario === 'fallback';
			const direct = scenario === 'put' || scenario === 'remove';
			const clock = installTestClock();
			const server = createServer();
			const held = holdOneReply((request, signal) =>
				offline && request.name === todos.name && server.rows[0].title === 'Latest'
					? Promise.resolve({ ok: false, code: 'offline' })
					: server.transport(request, signal),
			);
			const validating = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const applied = Promise.withResolvers<void>();
			const updates = feed({
				name: 'updates',
				covers: [],
				event: {
					'~standard': {
						...Todo.one['~standard'],
						async validate(value) {
							validating.resolve();
							await release.promise;
							return Todo.one['~standard'].validate(value);
						},
					},
				},
				changes(value) {
					applied.resolve();
					if (scenario === 'remove') return { remove: Todo, id: value.id };
					return { put: Todo, value };
				},
			});
			const store = createDataStore({
				transport: held.transport,
				async *listen(_, signal) {
					yield { event: { id: 'a', title: 'Earlier', done: false } };
					if (!signal.aborted) await new Promise((done) => signal.addEventListener('abort', done));
				},
			});
			const list = store.read({ ...todos, fresh: Infinity });
			await store.prefetch(todos, undefined);
			const page = { ...todoPages, keep: 10 };
			if (scenario === 'refresh') await store.prefetch(page, undefined);
			const stop = listen(store, updates).subscribe(() => {});
			try {
				await validating.promise;
				server.rows[0].title = 'Latest';
				let pending;
				if (!direct) {
					held.hold();
					pending = list.refresh();
					await held.answered;
				}
				if (direct || scenario === 'fallback') {
					await store.read(page).refresh();
					await clock.advance(10);
				}
				release.resolve();
				await applied.promise;
				if (scenario === 'offline') await store.prefetch(page, undefined);
				await clock.advance(10);
				held.release();
				await pending;
				expect(list.getSnapshot()).toMatchObject({ value: [{ title: 'Latest' }], stale: offline });
			} finally {
				stop();
				clock.uninstall();
			}
		},
	);

	it.each([
		['put', 'put'],
		['list', 'put'],
		['put', 'list'],
		['detail', 'list'],
		['detail', 'other row'],
	])('orders queued %s and %s frames', async (first, second) => {
		const partial = second === 'other row';
		const fallback = second === 'list' || partial;
		const clock = installTestClock();
		const server = createServer();
		let offline = false;
		const held = holdOneReply((request, signal) =>
			offline ? Promise.resolve({ ok: false, code: 'offline' }) : server.transport(request, signal),
		);
		const validating = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let deliver!: (value: TodoItem) => void;
		const store = createDataStore({
			transport: held.transport,
			listen: pubSubListener((_, send) => {
				deliver = send;
				return () => {};
			}),
		});
		const applied = Promise.withResolvers<void>();
		const updates = feed({
			name: 'queued',
			covers: [],
			event: {
				'~standard': {
					...Todo.one['~standard'],
					async validate(value) {
						if ((value as TodoItem).title === 'Second') {
							validating.resolve();
							await release.promise;
						}
						return Todo.one['~standard'].validate(value);
					},
				},
			},
			changes(value) {
				if (value.title === 'Seed')
					return { read: todos, input: undefined, value: [value, { ...value, id: 'b' }] };
				if (value.title === 'Second') applied.resolve();
				const action = value.title === 'Second' ? second : first;
				if (action === 'detail')
					return { read: firstTodo, input: undefined, value: { todo: value } };
				if (action === 'list') return { read: todos, input: undefined, value: [value] };
				return { put: Todo, value };
			},
		});
		await store.prefetch(todos, undefined);
		await store.prefetch(firstTodo, undefined);
		await store.prefetch({ ...todoPages, keep: 10 }, undefined);
		const stop = listen(store, updates).subscribe(() => {});
		try {
			if (partial) deliver({ id: 'a', title: 'Seed', done: false });
			deliver({ id: 'a', title: 'First', done: false });
			deliver({ id: partial ? 'b' : 'a', title: 'Second', done: false });
			await validating.promise;
			let pending;
			if (fallback) {
				offline = true;
				held.hold();
				pending = store.read(todos).refresh();
				await held.answered;
			}
			await clock.advance(10);
			release.resolve();
			await applied.promise;
			held.release();
			await pending;
			expect(
				store
					.read(todos)
					.getSnapshot()
					.value?.map((row) => row.title),
			).toEqual(partial ? ['First', 'Second'] : ['Second']);
			expect(store.read(firstTodo).getSnapshot().value?.todo.title).toBe(
				fallback ? 'First' : 'Second',
			);
		} finally {
			stop();
			clock.uninstall();
		}
	});

	it('keeps a newer row when a delayed list refresh lands after view eviction', async () => {
		const clock = installTestClock();
		try {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			const conditional = {
				...todos,
				entities: (rows: TodoItem[]) => (rows[0]?.title === 'New' ? [] : Todo.from(rows)),
			};
			const list = store.read(conditional);
			await list.refresh();
			held.hold();
			const pending = list.refresh();
			await held.answered;
			server.rows[0].title = 'New';
			await store.prefetch({ ...todoPages, keep: 10 }, undefined);
			await clock.advance(10);
			held.release();
			await pending;
			expect(list.getSnapshot().value?.[0].title).toBe('New');
			await store.forget(conditional, undefined);
			receive(store, [{ put: Todo, value: { ...server.rows[0], title: 'Later' } }]);
		} finally {
			clock.uninstall();
		}
	});

	it('lands an unobserved load even when retention is short, and reloads cleanly after eviction', async () => {
		const server = createServer();
		const brief = read({ ...todos, keep: 5 } as any) as typeof todos;
		const store = createDataStore({
			transport: async (request, signal) => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				// Like fetch, this transport fails a request whose signal was aborted.
				signal.throwIfAborted();
				return server.transport(request, signal);
			},
		});
		const list = store.read(brief, undefined);

		await store.prefetch(brief, undefined);
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', error: undefined });

		// Retention ends, the entry is dropped, and observing it again starts a clean load.
		await new Promise((resolve) => setTimeout(resolve, 20));
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
		expect(list.getSnapshot().error).toBeUndefined();
	});

	it.each([
		['answers', false],
		['fails', false],
		['answers', true],
	] as const)(
		'finishes a prefetch with its own load when a subscriber then starts one that %s later (replaced first: %s)',
		async (next, replaced) => {
			const first = Promise.withResolvers<DataReply>();
			const second = Promise.withResolvers<DataReply>();
			const transport = vi.fn<Transport>(() => second.promise).mockReturnValueOnce(first.promise);
			const store = createDataStore({ transport });
			const contract = { ...todos, tags: ['list'], fresh: 0 };
			if (replaced) transport.mockReturnValueOnce(first.promise);
			const list = store.read(contract);
			const later = vi.fn();
			let started = false;
			list.subscribe(() => {
				if (started || !list.getSnapshot().value) return;
				started = true;
				void store.prefetch(contract, undefined).then(later, later);
			});
			const settled = vi.fn();
			void store.prefetch(contract, undefined).then(() => settled('done'), settled);
			await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
			if (replaced) {
				store.invalidate(['list']);
				await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
			}
			first.resolve({ ok: true, value: [] });
			await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(replaced ? 3 : 2));
			await new Promise((resolve) => setTimeout(resolve, 5));
			expect(settled.mock.calls).toEqual([['done']]);
			expect(later).not.toHaveBeenCalled();
			second.resolve(next === 'fails' ? { ok: false, code: 'offline' } : { ok: true, value: [] });
			await vi.waitFor(() => expect(later).toHaveBeenCalled());
			expect(settled.mock.calls).toEqual([['done']]);
			await store.dispose();
		},
	);

	it('finishes a prefetch whose replacement a feed answered, not with a load started after that', async () => {
		const transport = vi.fn<Transport>(
			(_, signal) =>
				new Promise((_, reject) =>
					signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
				),
		);
		const store = createDataStore({ transport });
		const contract = { ...todos, tags: ['list'] };
		const settled = vi.fn();
		const later = vi.fn();
		void store.prefetch(contract, undefined).then(settled);
		store.invalidate(['list']);
		receive(store, [{ read: contract, value: [] }]);
		store.invalidate(['list']);
		void store.prefetch(contract, undefined).then(later);
		await new Promise((resolve) => setTimeout(resolve, 5));
		expect(settled).toHaveBeenCalled();
		expect(later).not.toHaveBeenCalled();
		await store.dispose();
	});

	it('stops showing a value to a mounted reader once it expires', async () => {
		vi.useFakeTimers();
		try {
			const server = createServer();
			const shortLived = read({ ...todos, fresh: 10_000, expire: 1_000 } as any) as typeof todos;
			const store = createDataStore({ transport: server.transport });
			const list = store.read(shortLived, undefined);
			const notify = vi.fn();
			list.subscribe(notify);
			await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
			notify.mockClear();

			vi.advanceTimersByTime(1_000);
			expect(list.getSnapshot()).toMatchObject({ status: 'pending', value: undefined });
			expect(notify).toHaveBeenCalled();
			await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
			expect(server.log).toEqual(['list', 'list']);
		} finally {
			vi.useRealTimers();
		}
	});

	it('reloads for the next reader after a value expired or was evicted unobserved', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const options = { ...todos, fresh: 10_000 };
		const cases = [
			read({ ...options, name: 'todos.list', expire: 10 } as any) as typeof todos,
			read({ ...options, name: 'todos.list', keep: 5, expire: 30 } as any) as typeof todos,
		];
		for (const [index, contract] of cases.entries()) {
			const list = store.read(contract, { case: index } as any);
			await store.prefetch(contract, { case: index } as any);
			expect(list.getSnapshot().status).toBe('ready');
			server.log.length = 0;

			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(list.getSnapshot().value).toBeUndefined();
			list.subscribe(() => {});
			await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
			expect(server.log).toContain('list');
		}
	});

	it('restarts a first load that may predate a write which only names tags', async () => {
		const server = createServer();
		const reindex = write({
			name: 'todos.setDone',
			input: { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } },
			invalidates: ['todo'],
		});
		const releases: Array<() => void> = [];
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.kind === 'read') await new Promise<void>((resolve) => releases.push(resolve));
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(releases).toHaveLength(1));

		// The first load read `done: false`; the write lands before that reply is delivered.
		await store.write(reindex, { id: 'a', done: true });
		await vi.waitFor(() => expect(releases).toHaveLength(2));
		for (const release of releases) release();
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
		expect(list.getSnapshot().value![0].done).toBe(true);
	});

	it.each([
		{ write: 'removal', when: 'loading' },
		{ write: 'create', when: 'loading' },
		{ write: 'create', when: 'idle' },
	])(
		'rechecks an observed empty list that names no entity after a $write confirms while it is $when',
		async ({ write, when }) => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			if (write === 'create') server.rows.length = 0;
			await store.publish(optionalTodos, undefined, []);
			const list = store.read(optionalTodos);
			list.subscribe(() => {});
			if (when === 'loading') {
				held.hold();
				store.invalidate(['list']);
				await held.answered;
			}
			await (write === 'create'
				? store.write(addTodo, { title: 'Waves' })
				: store.write(removeTodo, { id: 'a' }));
			held.release();
			await vi.waitFor(() =>
				expect(list.getSnapshot()).toMatchObject({
					value: server.rows,
					stale: false,
					refreshing: false,
				}),
			);
			expect(server.rows).toHaveLength(write === 'create' ? 1 : 0);
			await store.dispose();
		},
	);

	it.each([
		{ shape: 'list', list: optionalTodos, empty: [] },
		{ shape: 'object', list: optionalPage, empty: { rows: [] } },
	])(
		'does not show a removed row as current when a prefetch of an empty $shape replies late',
		async ({ list, empty }: { list: any; empty: unknown }) => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			await store.publish(list, undefined, []);
			store.invalidate(['list']);
			held.hold();
			const pending = store.prefetch(list, undefined);
			await held.answered;
			await store.write(removeTodo, { id: 'a' });
			held.release();
			await pending;
			const handle = store.read(list, undefined);
			expect(handle.getSnapshot().value).toEqual(empty);
			await store.prefetch(list, undefined);
			expect(handle.getSnapshot()).toMatchObject({ value: empty, stale: false });
			await store.dispose();
		},
	);

	it.each([
		{ shape: 'list', list: optionalTodos },
		{ shape: 'object', list: optionalPage },
	])(
		'leaves an empty $shape alone when a write changes another entity',
		async ({ list }: { list: any }) => {
			const requests: string[] = [];
			const store = createDataStore({
				transport: async ({ name }) => {
					requests.push(name);
					return { ok: true, value: null };
				},
			});
			await store.publish(list, undefined, []);
			const handle = store.read(list, undefined);
			handle.subscribe(() => {});
			const before = handle.getSnapshot();
			await store.write(addNote, { text: 'Low tide' });
			await settled();
			expect(requests).toEqual([addNote.name]);
			// A new value would wake a component that writes whenever its list changes.
			expect(handle.getSnapshot()).toBe(before);
			await store.dispose();
		},
	);

	it.each([
		{ shape: 'list', list: optionalTodos },
		{ shape: 'object', list: optionalPage },
	])(
		'keeps the value of a $shape that is still empty after a write to its entity',
		async ({ list }: { list: any }) => {
			const row = { id: 'a', title: 'Tides', done: false };
			const requests: string[] = [];
			const store = createDataStore({
				transport: async ({ kind, name }) => {
					requests.push(name);
					return { ok: true, value: kind === 'write' ? row : [] };
				},
			});
			await store.publish(list, undefined, [row]);
			await store.publish(list, undefined, []);
			const handle = store.read(list, undefined);
			handle.subscribe(() => {});
			const before = handle.getSnapshot().value;
			await store.write(addTodo, { title: 'Elsewhere' });
			await vi.waitFor(() => expect(handle.getSnapshot().refreshing).toBe(false));
			expect(requests).toEqual([addTodo.name, list.name]);
			// A component that writes whenever its list changes would never stop otherwise.
			expect(handle.getSnapshot()).toMatchObject({ value: before, stale: false });
			expect(handle.getSnapshot().value).toBe(before);
			await store.dispose();
		},
	);

	it('shows a created row in an emptied list whose selector needs a real row', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = {
			...optionalTodos,
			entities: (rows: TodoItem[]) =>
				rows.flatMap((row) => (row.title.trim() ? Todo.from(row) : [])),
		};
		await store.publish(list, undefined, []);
		await store.publish(list, undefined, [...server.rows]);
		server.rows.length = 0;
		await store.publish(list, undefined, []);
		const handle = store.read(list);
		handle.subscribe(() => {});
		await store.write(addTodo, { title: 'Waves' });
		await vi.waitFor(() =>
			expect(handle.getSnapshot()).toMatchObject({ value: [{ title: 'Waves' }], stale: false }),
		);
		await store.dispose();
	});

	it('does not restart an unrelated first load when a write confirms', async () => {
		const server = createServer();
		const settings = read({
			name: 'settings',
			output: { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } },
		});
		let settingsLoads = 0;
		let release!: () => void;
		const store = createDataStore({
			transport: async (request, signal) => {
				if (request.name !== 'settings') return server.transport(request, signal);
				settingsLoads++;
				await new Promise<void>((resolve) => (release = resolve));
				return { ok: true, value: { theme: 'dark' } };
			},
		});
		const list = store.read(todos, undefined);
		await observe(list);
		const page = store.read(settings, undefined);
		page.subscribe(() => {});

		await store.write(setDone, { id: 'a', done: true });
		await settled();
		release();
		await vi.waitFor(() => expect(page.getSnapshot().status).toBe('ready'));
		expect(settingsLoads).toBe(1);
	});

	describe('a first load while this tab keeps writing', () => {
		const addNumbered = write({
			name: 'todos.addNumbered',
			input: schema<{ title: string }>((value) => typeof value?.title === 'string'),
			output: Todo.one,
			creates: Todo,
			draft: (input, id) => ({ id, title: input.title, done: false }),
			serverId: (row) => row.id,
		});

		/** Three todos on a server that applies a write at once, and answers a read, as it was when asked, on `reply()`. */
		function slowReads(persist?: PersistOptions) {
			const clock = installTestClock();
			const server = {
				rows: ['a', 'b', 'c'].map((id) => ({ id, title: id, done: false })),
				/** Set to answer writes with this instead of applying them. */
				refusal: undefined as Promise<DataReply> | undefined,
				/** Set to apply writes only once this resolves. */
				queue: undefined as Promise<void> | undefined,
			};
			const loads: { reply(): Promise<void> }[] = [];
			const store = createDataStore({
				persist,
				transport: async ({ kind, name, input, operationId }) => {
					if (kind === 'write') await server.queue;
					const { rows, refusal } = server;
					if (kind === 'read') {
						const { promise, resolve } = Promise.withResolvers<DataReply>();
						const value =
							name === firstTodo.name
								? { todo: rows[0] }
								: name === 'receipt'
									? { applied: true }
									: rows;
						loads.push({
							reply() {
								resolve({ ok: true, value });
								return clock.advance(0);
							},
						});
						return promise;
					}
					if (refusal) return refusal;
					const { id, ...fields } = input as TodoItem;
					if (name === removeTodo.name) server.rows = rows.filter((row) => row.id !== id);
					else if (name === addTodo.name)
						server.rows = [...rows, { ...fields, id: operationId!, done: false }];
					else if (name === addNumbered.name) {
						const value = { ...fields, id: '7', done: false };
						server.rows = [...rows, value];
						return { ok: true, value };
					} else
						server.rows = rows.map((row) =>
							row.id === (id ?? row.id) ? { ...row, ...fields } : row,
						);
					return Promise.resolve({ ok: true, value: server.rows.find((row) => row.id === id) });
				},
			});
			onTestFinished(() => {
				void store.dispose();
				clock.uninstall();
			});
			/** Observe a read until writes have kept its first load starting over for two seconds. */
			const overdue = async (handle: ReadHandle<unknown>) => {
				handle.subscribe(() => {});
				await clock.advance(0);
				await store.write(renameTodo, { id: 'c', title: 'c1' });
				await clock.advance(2000);
				expect(loads).toHaveLength(2);
			};
			const todosAs = (kind: string): ReadHandle<TodoItem[]> =>
				kind === 'view'
					? store.read({ ...todoPages, fresh: Infinity }, { limit: 10 })
					: store.read({ ...todos, fresh: Infinity });
			return { clock, server, loads, store, overdue, todosAs };
		}

		const changes = {
			'an edit whose reply has the record': (store: DataStore) =>
				store.write(renameTodo, { id: 'a', title: 'a1' }),
			'an edit whose reply has none': (store: DataStore) =>
				store.write(setDone, { id: 'a', done: true }),
			'a removal': (store: DataStore) => store.write(removeTodo, { id: 'b' }),
			'a new record': (store: DataStore) => store.write(addTodo, { title: 'd' }),
		};

		it.each(
			(Object.keys(changes) as (keyof typeof changes)[]).flatMap((change) => [
				{ kind: 'list', change },
				{ kind: 'view', change },
			]),
		)('shows a $kind with $change', async ({ kind, change }) => {
			const { clock, server, loads, store, overdue, todosAs } = slowReads();
			const list = todosAs(kind);
			await overdue(list);
			await changes[change](store);
			expect(loads).toHaveLength(2);
			await loads[1]!.reply();
			expect(list.getSnapshot()).toMatchObject({ value: server.rows, stale: true });
			await clock.advance(250);
			expect(loads).toHaveLength(3);
			await loads[2]!.reply();
			expect(list.getSnapshot()).toMatchObject({ value: server.rows, stale: false });
			await clock.advance(5000);
			expect(loads).toHaveLength(3);
		});

		const earlier = {
			...changes,
			'a new record that gets its ID from the server': (store: DataStore) =>
				store.write(addNumbered, { title: 'd' }),
		};

		it.each(
			(Object.keys(earlier) as (keyof typeof earlier)[]).flatMap((change) =>
				['list', 'view'].flatMap((kind) => [
					{ kind, change, when: 'during' },
					{ kind, change, when: 'after' },
				]),
			),
		)(
			'shows a $kind with $change, sent before the load and confirmed $when it',
			async ({ kind, change, when }) => {
				const { clock, server, loads, store, overdue, todosAs } = slowReads();
				const list = todosAs(kind);
				const { promise, resolve } = Promise.withResolvers<void>();
				server.queue = promise;
				const written = earlier[change](store);
				await clock.advance(0);
				server.queue = undefined;
				await overdue(list);
				if (when === 'after') {
					await store.write(renameTodo, { id: 'c', title: 'c2' });
					await loads[1]!.reply();
				}
				expect(loads).toHaveLength(2);
				resolve();
				await written;
				if (when === 'during') await loads[1]!.reply();
				expect(list.getSnapshot()).toMatchObject({ value: server.rows, stale: true });
				await clock.advance(250);
				expect(loads).toHaveLength(3);
				await loads[2]!.reply();
				expect(list.getSnapshot()).toMatchObject({ value: server.rows, stale: false });
			},
		);

		it.each(['first load', 'reload'])(
			'keeps a record off an open view that somebody else removes during the late %s of another read',
			async (kind) => {
				const { clock, server, loads, store, todosAs } = slowReads();
				const open = todosAs('view');
				open.subscribe(() => {});
				await clock.advance(0);
				await loads[0]!.reply();
				if (kind === 'first load') {
					todosAs('list').subscribe(() => {});
					await clock.advance(0);
					await store.write(renameTodo, { id: 'c', title: 'c1' });
					await clock.advance(2000);
				} else {
					const other = store.read({ ...todoPages, fresh: Infinity }, { limit: 9 });
					other.subscribe(() => {});
					await clock.advance(0);
					await loads[1]!.reply();
					void other.refresh();
					await clock.advance(0);
					for (const load of [2, 3]) {
						const value = { id: 'c', title: `c${load}`, done: false };
						server.rows = [...server.rows.slice(0, 2), value];
						receive(store, [{ put: Todo, value }]);
						await loads[load]!.reply();
						if (load === 2) await clock.advance(2000);
					}
					expect(other.getSnapshot().stale).toBe(true);
				}
				await store.write(addNumbered, { title: 'd' });
				expect(open.getSnapshot().value).toEqual(server.rows);
				server.rows = server.rows.slice(0, 3);
				receive(store, [{ remove: Todo, id: '7' }]);
				expect(open.getSnapshot()).toMatchObject({ value: server.rows, stale: false });
			},
		);

		it.each(['list', 'view'])(
			'shows the last of two edits in an early %s, although the first has no answer',
			async (kind) => {
				const { server, loads, store, overdue, todosAs } = slowReads();
				const list = todosAs(kind);
				await overdue(list);
				server.refusal = Promise.reject(new TypeError('Failed to fetch'));
				await expect(store.write(renameTodo, { id: 'a', title: 'a1' })).rejects.toThrow();
				server.refusal = undefined;
				await store.write(renameTodo, { id: 'a', title: 'a2' });
				expect(loads).toHaveLength(2);
				await loads[1]!.reply();
				expect(list.getSnapshot()).toMatchObject({ value: server.rows, stale: true });
			},
		);

		it.each(['list', 'view'])(
			'shows what the server has in an open %s after a later edit, although an earlier one has no answer',
			async (kind) => {
				const { clock, server, loads, store, todosAs } = slowReads();
				const list = todosAs(kind);
				list.subscribe(() => {});
				await clock.advance(0);
				await loads[0]!.reply();
				server.refusal = Promise.reject(new TypeError('Failed to fetch'));
				const lost = await store.write(setDone, { id: 'a', done: true }).catch((error) => error);
				server.refusal = undefined;
				expect(list.getSnapshot().value![0]).toEqual({ id: 'a', title: 'a', done: true });
				await store.write(renameTodo, { id: 'a', title: 'a2' });
				if (kind === 'list') await loads[1]!.reply();
				expect(server.rows[0]).toEqual({ id: 'a', title: 'a2', done: false });
				expect(list.getSnapshot().value).toEqual(server.rows);

				store.settle(lost.operationId, true, { id: 'a', title: 'a', done: true });
				expect(list.getSnapshot().value).toEqual(server.rows);
				await clock.advance(250);
				await loads.at(-1)!.reply();
				expect(list.getSnapshot()).toMatchObject({ value: server.rows, stale: false });
			},
		);

		it.each(['list', 'view'])(
			'shows the last of three quick edits in an early %s while the second one is on its way',
			async (kind) => {
				const { clock, server, loads, store, overdue, todosAs } = slowReads();
				const list = todosAs(kind);
				await overdue(list);
				const [first, second] = [0, 1].map(() => Promise.withResolvers<void>());
				server.queue = first!.promise;
				const edits = ['first', 'second', 'third'].map((title) =>
					store.write(renameTodo, { id: 'a', title }),
				);
				await clock.advance(0);
				server.queue = second!.promise;
				first!.resolve();
				await edits[0];
				await clock.advance(0);
				await loads[1]!.reply();
				const title = () => list.getSnapshot().value!.find(({ id }) => id === 'a')!.title;
				expect(title()).toBe('third');
				second!.resolve();
				await Promise.all(edits);
				expect(title()).toBe('third');
			},
		);

		const durable = (storage: PersistOptions['storage']): PersistOptions => ({
			storage,
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			journal: {
				writes: [addTodo, renameTodo],
				receipt: read({
					name: 'receipt',
					input: schema<{ operationId: string }>((value) => !!value),
					output: schema<{ applied: boolean }>((value) => !!value),
				}),
			},
		});

		it('lists two new records as they were made, although the first is saved before it is sent', async () => {
			const { loads, store, overdue, todosAs } = slowReads(durable(memoryStorage()));
			const list = todosAs('list');
			list.subscribe(() => {});
			// The store reads its journal before it loads anything.
			await vi.waitFor(() => expect(loads).toHaveLength(1));
			await overdue(list);
			await Promise.all([
				store.write(addTodo, { title: 'first' }),
				store.write(addNumbered, { title: 'second' }),
			]);
			expect(loads).toHaveLength(2);
			await loads[1]!.reply();
			const titles = list.getSnapshot().value!.map(({ title }) => title);
			expect(titles).toEqual(['a', 'b', 'c1', 'first', 'second']);
		});

		it('shows the last of two edits from before a restart, although its receipt comes first', async () => {
			const storage = memoryStorage();
			let saved = 0;
			const persist = durable({
				...storage,
				async commit(...changes) {
					await storage.commit(...changes);
					saved++;
				},
			});
			const before = createDataStore({ transport: () => new Promise(() => {}), persist });
			onTestFinished(() => void before.dispose());
			for (const title of ['first', 'last'])
				before.write(renameTodo, { id: 'a', title }).catch(() => {});
			await vi.waitFor(() => expect(saved).toBe(2));

			const { clock, loads, store, todosAs } = slowReads(persist);
			await vi.waitFor(() => expect(loads).toHaveLength(2));
			const [first, last] = loads;
			const list = todosAs('list');
			list.subscribe(() => {});
			await vi.waitFor(() => expect(loads).toHaveLength(3));
			await store.write(addNumbered, { title: 'd' });
			await clock.advance(2000);
			expect(loads).toHaveLength(4);
			await last!.reply();
			await first!.reply();
			expect(loads).toHaveLength(4);
			await loads[3]!.reply();
			const titles = list.getSnapshot().value!.map(({ title }) => title);
			expect(titles).toEqual(['last', 'b', 'c', 'd']);
		});

		it('shows the last of two edits after a restart, although the first has no answer', async () => {
			const persist = durable(memoryStorage());
			const saved = { ...todos, fresh: Infinity, persist: true };
			const start = (transport: Parameters<typeof createDataStore>[0]['transport']) => {
				const store = createDataStore({ persist, transport });
				onTestFinished(() => void store.dispose());
				const list = store.read(saved);
				list.subscribe(() => {});
				return { store, list };
			};
			let row = { id: 'a', title: 'a', done: false };
			const before = start(async ({ kind, input }) => {
				if (kind === 'read') return { ok: true, value: [row] };
				if ((input as TodoItem).title === 'first') throw new TypeError('Failed to fetch');
				row = { ...row, ...(input as TodoItem) };
				return { ok: true, value: row };
			});
			await vi.waitFor(() => expect(before.list.getSnapshot().value).toEqual([row]));
			const edit = (title: string) => before.store.write(renameTodo, { id: 'a', title });
			await expect(edit('first')).rejects.toThrow();
			await edit('last');
			await vi.waitFor(() => expect(before.list.getSnapshot().stale).toBe(false));
			await before.store.dispose();

			const asked: string[] = [];
			const after = start(({ name }) => {
				asked.push(name);
				return new Promise(() => {});
			});
			await vi.waitFor(() => expect(asked).toContain('receipt'));
			await vi.waitFor(() => expect(after.list.getSnapshot().value).toEqual([row]));
			expect(row.title).toBe('last');
		});

		it('keeps the last of three edits after a restart, although the receipt of the first comes first', async () => {
			const persist = durable(memoryStorage());
			const start = (transport: Parameters<typeof createDataStore>[0]['transport']) => {
				const store = createDataStore({ persist, transport });
				onTestFinished(() => void store.dispose());
				const list = store.read({ ...todos, fresh: Infinity, persist: true });
				list.subscribe(() => {});
				return { store, title: () => list.getSnapshot().value?.[0]!.title };
			};
			let row = { id: 'a', title: 'a', done: false };
			const answer = Promise.withResolvers<void>();
			const sent: string[] = [];
			const before = start(async ({ kind, input }) => {
				if (kind === 'read') return { ok: true, value: [row] };
				const { title } = input as TodoItem;
				sent.push(title);
				if (title === 'first') throw new TypeError('Failed to fetch');
				if (title === 'third') return new Promise(() => {});
				await answer.promise;
				row = { ...row, title };
				return { ok: true, value: row };
			});
			await vi.waitFor(() => expect(before.title()).toBe('a'));
			const edit = (title: string) => before.store.write(renameTodo, { id: 'a', title });
			const { operationId } = await edit('first').catch((error) => error);
			const second = edit('second');
			edit('third').catch(() => {});
			answer.resolve();
			await second;
			await vi.waitFor(() => expect(sent).toContain('third'));
			await before.store.dispose();

			const asked: string[] = [];
			const receipt = Promise.withResolvers<DataReply>();
			const after = start(async ({ kind, name, input }) => {
				asked.push(name);
				if (kind === 'read' && name === todos.name) return { ok: true, value: [row] };
				return (input as { operationId: string }).operationId === operationId
					? receipt.promise
					: new Promise(() => {});
			});
			await vi.waitFor(() => expect(asked).toContain('receipt'));
			await vi.waitFor(() => expect(after.title()).toBe('third'));
			asked.length = 0;
			receipt.resolve({ ok: true, value: { applied: true } });
			// The receipt makes the list load again.
			await vi.waitFor(() => expect(asked).toContain(todos.name));
			expect(after.title()).toBe('third');
		});

		it('shows a record that I removed and added again after a restart, although the removal still had no answer', async () => {
			const restore = write({
				name: 'todos.restore',
				input: Todo.one,
				output: Todo.one,
				creates: Todo,
				draft: (input) => input,
				serverId: (row) => row.id,
			});
			const { journal, ...options } = durable(memoryStorage());
			const persist = { ...options, journal: { ...journal!, writes: [removeTodo] } };
			const row = { id: 'a', title: 'a', done: false };
			const sent: string[] = [];
			const start = (answered: string[]) => {
				const store = createDataStore({
					persist,
					transport: ({ name }) => {
						sent.push(name);
						return answered.includes(name)
							? Promise.resolve({ ok: true, value: name === restore.name ? row : [row] })
							: new Promise(() => {});
					},
				});
				onTestFinished(() => void store.dispose());
				const list = store.read({ ...todos, fresh: Infinity, persist: true });
				list.subscribe(() => {});
				return { store, value: () => list.getSnapshot().value };
			};
			const before = start([todos.name, restore.name]);
			await vi.waitFor(() => expect(before.value()).toEqual([row]));
			before.store.write(removeTodo, { id: 'a' }).catch(() => {});
			expect(before.value()).toEqual([]);
			await vi.waitFor(() => expect(sent).toContain(removeTodo.name));
			await before.store.write(restore, row);
			await before.store.dispose();

			const after = start([]);
			await vi.waitFor(() => expect(after.value()).toEqual([row]));
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(after.value()).toEqual([row]);
		});

		it('keeps a record that no longer matches off a view once no other view holds it', async () => {
			const { clock, server, loads, store, todosAs } = slowReads();
			const all = store.read({ ...todoPages, fresh: Infinity, keep: 100 }, { limit: 10 });
			const close = all.subscribe(() => {});
			const unfinished = store.read(
				view({
					name: 'todos.unfinished',
					of: Todo,
					where: ({ done }) => !done,
					order: [['title', 'asc']],
					limit: 10,
					fresh: Infinity,
				}),
			);
			unfinished.subscribe(() => {});
			await clock.advance(0);
			await loads[0]!.reply();
			await loads[1]!.reply();
			todosAs('list').subscribe(() => {});
			await clock.advance(0);
			await store.write(renameTodo, { id: 'c', title: 'c1' });
			await clock.advance(2000);
			await store.write(addNumbered, { title: 'd' });
			expect(unfinished.getSnapshot().value).toEqual(server.rows);

			receive(store, [{ put: Todo, value: { id: '7', title: 'd', done: true } }]);
			expect(unfinished.getSnapshot().value).toHaveLength(3);
			close();
			await clock.advance(100);
			receive(store, [{ put: Todo, value: { id: 'a', title: 'a1', done: false } }]);
			expect(unfinished.getSnapshot().value!.map(({ title }) => title)).toEqual(['a1', 'b', 'c1']);
		});

		it.each(['list', 'view'])(
			'shows the old rows of a %s for one load after a write that only names tags',
			async (kind) => {
				const { clock, server, loads, store, overdue, todosAs } = slowReads();
				const list = todosAs(kind);
				await overdue(list);
				const { rows } = server;
				await store.write(setAllDone, { done: true });
				expect(loads).toHaveLength(2);
				await loads[1]!.reply();
				expect(list.getSnapshot()).toMatchObject({ value: rows, stale: true });
				await clock.advance(250);
				expect(loads).toHaveLength(3);
				await loads[2]!.reply();
				expect(list.getSnapshot()).toMatchObject({ value: server.rows, stale: false });
			},
		);

		it.each(['list', 'view'])(
			'puts a record back into a %s when its removal is refused',
			async (kind) => {
				const { server, loads, store, overdue, todosAs } = slowReads();
				const list = todosAs(kind);
				await overdue(list);
				await store.write(setDone, { id: 'a', done: true });
				const { promise, resolve } = Promise.withResolvers<DataReply>();
				server.refusal = promise;
				const removal = store.write(removeTodo, { id: 'b' });
				await loads[1]!.reply();
				expect(list.getSnapshot().value!.map(({ id }) => id)).toEqual(['a', 'c']);
				resolve({ ok: false, code: 'forbidden' });
				await expect(removal).rejects.toThrow();
				expect(list.getSnapshot().value).toEqual(server.rows);
			},
		);

		it('loads once more instead of showing a removed record that a read selects alone', async () => {
			const { server, loads, store, overdue } = slowReads();
			const first = store.read({ ...firstTodo, fresh: Infinity });
			await overdue(first);
			await store.write(removeTodo, { id: 'a' });
			expect(loads).toHaveLength(2);
			await loads[1]!.reply();
			expect(first.getSnapshot().status).toBe('pending');
			expect(loads).toHaveLength(3);
			await loads[2]!.reply();
			expect(first.getSnapshot()).toMatchObject({ value: { todo: server.rows[0] }, stale: false });
		});

		it('starts over 20 times at most', async () => {
			const { clock, server, loads, store, todosAs } = slowReads();
			const list = todosAs('list');
			list.subscribe(() => {});
			await clock.advance(0);
			for (let i = 0; i < 30; i++) await store.write(addTodo, { title: `d${i}` });
			expect(loads).toHaveLength(21);
			await loads[20]!.reply();
			expect(list.getSnapshot()).toMatchObject({ value: server.rows, stale: true });
			await clock.advance(250);
			expect(loads).toHaveLength(22);
		});
	});

	it("sends the caller's input, so a schema that transforms it validates on the server too", async () => {
		const received: unknown[] = [];
		const rename = write({
			name: 'rename',
			// Accepts a string and produces a number; its own output would be refused.
			input: {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate: (value) =>
						typeof value === 'string'
							? { value: Number(value) }
							: { issues: [{ message: 'expected a string' }] },
				},
			},
		});
		const handler = createDataHandler({}, (handle) => [
			handle(rename, (input) => void received.push(input)),
		]);
		const store = createDataStore({
			transport: httpTransport('https://app.test/data', {
				fetch: (url, init) => handler(new Request(url as string, init)),
			}),
		});

		await store.write(rename, '42' as any);
		expect(received).toEqual([42]);
	});

	it('retires queued writes before invoking their transport', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const first = store.write(setDone, { id: 'a', done: true });
		const second = store.write(setDone, { id: 'a', done: false });
		store.retire();

		await Promise.all(
			[first, second].map((result) => expect(result).rejects.toBeInstanceOf(DataRetiredError)),
		);
		expect(server.log).toEqual([]);
	});

	it.each([
		['applied', { ok: true, value: undefined }, true],
		['refused', { ok: false, code: 'missing' }, false],
		['lost the reply to', null, true],
	] as const)(
		'names a write in flight at retirement that the server %s only if the server may have it',
		async (_, reply, named) => {
			const sent: Array<string | undefined> = [];
			const answer = Promise.withResolvers<DataReply>();
			const store = createDataStore({
				transport: ({ operationId }) => (sent.push(operationId), answer.promise),
			});
			const outcome = (id: string, done: boolean): Promise<DataRetiredError> =>
				store.write(setDone, { id, done }).then(
					() => Promise.reject(new Error('expected the write to fail')),
					(error) => error,
				);
			const inFlight = outcome('a', true);
			const queued = outcome('a', false);
			await vi.waitFor(() => expect(sent).toHaveLength(1));
			const sameTurn = outcome('b', true);
			store.retire();
			if (reply) answer.resolve(reply);
			else answer.reject(new Error('connection reset'));

			const errors = await Promise.all([inFlight, queued, sameTurn]);
			for (const error of errors) expect(error).toBeInstanceOf(DataRetiredError);
			expect(errors.map((error) => error.operationId)).toEqual([
				named ? sent[0] : undefined,
				undefined,
				undefined,
			]);
			expect(sent).toHaveLength(1);
		},
	);

	it('names a write the server applied when the store retires while its reply is checked', async () => {
		let sent: string | undefined;
		const store = createDataStore({
			transport: async ({ operationId }) => ((sent = operationId), { ok: true, value: null }),
		});
		const checked = write({
			name: 'checked',
			input: schema<null>(() => true),
			output: {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate: async () => (void store.retire(), { value: null }),
				},
			},
		});
		const error = await store.write(checked, null).catch((thrown) => thrown);
		expect(error).toBeInstanceOf(DataRetiredError);
		expect(sent).toBeDefined();
		expect(error.operationId).toBe(sent);
	});

	it('refuses work for a retired account and ignores its late replies', async () => {
		const server = createServer();
		let release!: () => void;
		const store = createDataStore({
			transport: async (request, signal) => {
				await new Promise<void>((resolve) => (release = resolve));
				return server.transport(request, signal);
			},
		});
		const list = store.read(todos, undefined);
		const notify = vi.fn();
		list.subscribe(notify);

		// A callback that began under this account still holds this store.
		const lateInvalidate = () => store.invalidate(['todo']);
		// Let the read reach the transport before retiring its account.
		await vi.waitFor(() => expect(release).toBeDefined());
		store.retire();
		release();
		await settled();

		expect(list.getSnapshot().status).toBe('pending');
		expect(lateInvalidate).toThrow(DataRetiredError);
		// A render still holding the retired store sees nothing and starts nothing.
		const stale = store.read(todos, undefined);
		stale.subscribe(() => {});
		expect(stale.getSnapshot().status).toBe('pending');
		await settled();
		// Only the load that started before retirement reached the server.
		expect(server.log).toEqual(['list']);
		expect(() => store.write(setDone, { id: 'a', done: true })).toThrow(DataRetiredError);
	});

	it('rejects a request from another origin', async () => {
		const server = createServer();
		const response = await server.handler(
			new Request('https://app.test/data', {
				method: 'POST',
				headers: { origin: 'https://evil.test' },
				body: '[]',
			}),
		);
		expect(response.status).toBe(403);
		expect(server.log).toEqual([]);
	});
});

describe('octane/data server render and hydration', () => {
	const page = new Request('https://app.test/');

	/** Render on the server: load in process, render for `elapsed` ms, then hand the client its seed. */
	async function serverRender(
		server: ReturnType<typeof createServer>,
		contract = todos,
		elapsed = 0,
	) {
		const store = createDataStore({ transport: server.handler.transport(page) });
		await store.prefetch(contract, undefined);
		if (elapsed) vi.advanceTimersByTime(elapsed);
		const seed = store.dehydrate();
		store.retire();
		return seed;
	}

	it('loads in process on the server, and hydrates without waiting or loading again', async () => {
		const server = createServer();
		const seed = await serverRender(server);
		expect(server.log).toEqual(['list']);

		const client = createDataStore({ transport: server.transport, seed });
		const list = client.read(todos, undefined);
		// The first render reads the server's value synchronously.
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', value: [{ title: 'Tides' }] });
		list.subscribe(() => {});
		await settled();
		expect(server.log).toEqual(['list']);

		// The adopted value is ordinary state: edits apply over it.
		const saved = client.write(setDone, { id: 'a', done: true });
		expect(list.getSnapshot().value![0].done).toBe(true);
		await saved;
	});

	it.each([0, 1])(
		'keeps an optimistic edit across streamed pages, page %i first',
		async (first) => {
			const server = createServer();
			const pageRead = read({
				name: 'pages',
				input: schema<number>(Number.isInteger),
				output: todos.output,
				entities: (rows) => Todo.from(rows),
				fresh: Infinity,
			});
			const rendering = createDataStore({
				transport: server.transport,
				form: { token: 'private-token', nonce: 'nonce', outcome: null },
			});
			await rendering.publish(todos, undefined, [{ ...server.rows[0], title: 'private-row' }]);
			for (const i of [0, 1]) {
				await rendering.publish(pageRead, i, [
					...server.rows,
					{ id: String(i), title: 'page-' + i, done: false },
				]);
			}
			const chunk = (i: number) => rendering.dehydrateReads([rendering.read(pageRead, i)]);
			const earlier = chunk(first);
			const later = chunk(1 - first);
			expect(earlier).not.toContain('private');
			expect(later).not.toContain('page-' + first);

			const held = holdOneReply(server.transport);
			const client = createDataStore({ transport: held.transport });
			const handles = [client.read(pageRead, first), client.read(pageRead, 1 - first)];
			const accept = client.seedReceiver(handles);
			const shown = handles.map((handle) => {
				const values: boolean[] = [];
				handle.subscribe(
					() => {
						const row = handle.getSnapshot().value?.[0];
						if (row) values.push(row.done);
					},
					{ fetch: false },
				);
				return values;
			});
			accept(earlier);
			held.hold();
			const saved = client.write(setDone, { id: 'a', done: true });
			await held.answered;
			accept(later);
			accept(earlier);
			expect(shown.map((values) => values.at(-1))).toEqual([true, true]);
			expect(shown[1]).not.toContain(false);
			held.release();
			await saved;
			await client.prefetch(todos, undefined);
			expect(server.log).toEqual(['setDone true', 'list']);
			await client.retire();
			await rendering.retire();
		},
	);

	it('checks the receiving version, schema and remaining lifetime independently', async () => {
		vi.useFakeTimers();
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		const client = createDataStore({ transport: server.transport });
		try {
			const list = { ...todos, version: 'v2', expire: 100, fresh: 50 };
			const wrong = { ...list, name: 'wrong' };
			await rendering.publish(list, undefined, server.rows);
			await rendering.publish(wrong, undefined, server.rows);
			await rendering.publish(firstTodo, undefined, { todo: server.rows[0] });
			vi.advanceTimersByTime(40);
			const chunk = rendering.dehydrateReads([
				rendering.read(list),
				rendering.read(wrong),
				rendering.read(firstTodo),
			]);
			const good = client.read(list);
			const incompatible = client.read({ ...wrong, version: 'v1' });
			const invalid = client.read({
				...firstTodo,
				output: schema<{ todo: TodoItem }>(() => false),
			});
			const accept = client.seedReceiver([good, incompatible, invalid]);
			accept(chunk, 60);
			expect(good.getSnapshot().status).toBe('pending');
			accept(chunk, 20);
			expect(good.getSnapshot()).toMatchObject({ status: 'ready', stale: true });
			expect(incompatible.getSnapshot().status).toBe('pending');
			expect(invalid.getSnapshot().status).toBe('pending');
			vi.advanceTimersByTime(40);
			accept(chunk);
			expect(good.getSnapshot().status).toBe('pending');
		} finally {
			await client.retire();
			await rendering.retire();
			vi.useRealTimers();
		}
	});

	it('isolates a validator that transforms a shared chunk value in place', async () => {
		const count = read({
			name: 'count',
			output: {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate(value) {
						const counter = value as { count: number };
						counter.count++;
						return { value: counter };
					},
				},
			},
		});
		const total = read({ name: 'total', output: schema<{ count: number }>(() => true) });
		const transport: Transport = async () => ({ ok: true, value: { count: 1 } });
		const rendering = createDataStore({ transport });
		const client = createDataStore({ transport });
		try {
			await rendering.prefetch(count, undefined);
			await rendering.publish(total, undefined, rendering.read(count).getSnapshot().value!);
			const handle = client.read(count);
			const sibling = client.read(total);
			client.seedReceiver([handle, sibling])(
				rendering.dehydrateReads([rendering.read(count), rendering.read(total)]),
			);
			expect(sibling.getSnapshot().value).toEqual({ count: 2 });
			expect(handle.getSnapshot().status).toBe('pending');
			await client.prefetch(count, undefined);
			expect(handle.getSnapshot().value).toEqual({ count: 2 });
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it('skips a throwing entity selector without losing later reads in a chunk', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		const client = createDataStore({ transport: server.transport });
		try {
			await rendering.prefetch(todos, undefined);
			await rendering.prefetch(firstTodo, undefined);
			const broken = client.read({
				...todos,
				entities: () => {
					throw new Error('unsupported result');
				},
			});
			const first = client.read(firstTodo);
			client.seedReceiver([broken, first])(
				rendering.dehydrateReads([rendering.read(todos), rendering.read(firstTodo)]),
			);
			expect(broken.getSnapshot().status).toBe('pending');
			expect(first.getSnapshot().value?.todo).toEqual(server.rows[0]);
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it('keeps intervening invalidations, loads, erasure and retirement ahead of a chunk', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(todos, undefined);
		const chunk = rendering.dehydrateReads([rendering.read(todos)]);
		server.rows[0]!.title = 'Live';
		const held = holdOneReply(server.transport);
		const client = createDataStore({ transport: held.transport });
		const list = client.read(todos);
		const accept = client.seedReceiver([list]);
		client.invalidate(['todo']);
		accept(chunk);
		expect(list.getSnapshot().status).toBe('pending');

		const navigation = client.seedReceiver([list]);
		held.hold();
		const load = client.prefetch(todos, undefined);
		await held.answered;
		navigation(chunk);
		expect(list.getSnapshot().status).toBe('pending');
		held.release();
		await load;
		navigation(chunk);
		expect(list.getSnapshot().value?.[0]?.title).toBe('Live');
		await client.forget(todos, undefined);
		navigation(chunk);
		expect(list.getSnapshot().status).toBe('pending');
		await client.retire();
		navigation(chunk);
		expect(list.getSnapshot().value).toBeUndefined();
		await rendering.retire();
	});

	it('fills an empty read invalidated before the request without clearing the invalidation', async () => {
		const server = createServer();
		const list = { ...todos, tags: ['list'], fresh: Infinity };
		const rendering = createDataStore({ transport: server.transport });
		const client = createDataStore({ transport: server.transport });
		try {
			const handle = client.read(list);
			client.invalidate(['list']);
			const accept = client.seedReceiver([handle]);
			await rendering.prefetch(list, undefined);
			accept(rendering.dehydrateReads([rendering.read(list)]));
			expect(handle.getSnapshot()).toMatchObject({ value: server.rows, stale: true });
			server.rows[0]!.title = 'Live';
			await client.prefetch(list, undefined);
			expect(handle.getSnapshot()).toMatchObject({ value: server.rows, stale: false });
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it.each(['forgotten', 'evicted'])(
		'keeps a projected row until its last reader leaves after its view is %s',
		async (release) => {
			vi.useFakeTimers();
			const page = { ...todoPages, keep: 20 };
			const server = createServer();
			const client = createDataStore({ transport: server.transport });
			const rendering = createDataStore({ transport: server.transport });
			try {
				await client.prefetch(todos, undefined);
				await rendering.prefetch(firstTodo, undefined);
				server.rows[0]!.title = 'New';
				await client.prefetch(page, undefined);
				const list = client.read(todos);
				expect(list.getSnapshot().value?.[0]?.title).toBe('New');
				const first = client.read(firstTodo);
				const accept = client.seedReceiver([first]);
				if (release === 'forgotten') await client.forget(page, undefined);
				else vi.advanceTimersByTime(20);
				accept(rendering.dehydrateReads([rendering.read(firstTodo)]));
				expect(first.getSnapshot().value?.todo.title).toBe('New');
				await client.forget(firstTodo, undefined);
				client.invalidate(['todo']);
				expect(list.getSnapshot().value?.[0]?.title).toBe('New');
				await client.forget(todos, undefined);
				server.rows.length = 0;
				await rendering.prefetch(page, undefined);
				const empty = client.read(page);
				client.seedReceiver([empty])(rendering.dehydrateReads([rendering.read(page)]));
				expect(empty.getSnapshot().value).toEqual([]);
			} finally {
				await client.retire();
				await rendering.retire();
				vi.useRealTimers();
			}
		},
	);

	it('rejects a streamed detail when a delayed view conflicts with a newer list', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const client = createDataStore({ transport: held.transport });
		const rendering = createDataStore({ transport: server.transport });
		try {
			await rendering.prefetch(firstTodo, undefined);
			held.hold();
			const page = client.prefetch(todoPages, undefined);
			await held.answered;
			server.rows[0]!.title = 'Updated';
			await client.prefetch(todos, undefined);
			held.release();
			await page;
			const detail = client.read(firstTodo);
			client.seedReceiver([detail])(rendering.dehydrateReads([rendering.read(firstTodo)]));
			expect(client.read(todos).getSnapshot().value?.[0]?.title).toBe('Updated');
			expect(detail.getSnapshot().status).toBe('pending');
			await client.prefetch(firstTodo, undefined);
			expect(detail.getSnapshot().value?.todo.title).toBe('Updated');
		} finally {
			held.release();
			await client.retire();
			await rendering.retire();
		}
	});

	it.each(['live', 'streamed', 'startup'])(
		'rejects conflicting list and view seeds (%s)',
		async (source) => {
			const server = createServer();
			const rendering = createDataStore({ transport: server.transport });
			await rendering.prefetch(firstTodo, undefined);
			await rendering.prefetch(todoPages, undefined);
			const client = createDataStore({
				transport: server.transport,
				seed: source === 'startup' ? rendering.dehydrate() : undefined,
			});
			try {
				const older = rendering.dehydrateReads([
					rendering.read(firstTodo),
					rendering.read(todoPages),
				]);
				server.rows[0]!.title = 'New';
				if (source === 'live') await client.prefetch(todos, undefined);
				else {
					await rendering.publish(todos, undefined, server.rows);
					client.seedReceiver([client.read(todos)])(
						rendering.dehydrateReads([rendering.read(todos)]),
					);
				}
				const first = client.read(firstTodo);
				const page = client.read(todoPages);
				const accept = client.seedReceiver([first, page]);
				accept(older);
				expect(first.getSnapshot().status).toBe('pending');
				expect(page.getSnapshot().status).toBe('pending');
				await rendering.read(firstTodo).refresh();
				accept(rendering.dehydrateReads([rendering.read(firstTodo), rendering.read(todoPages)]));
				expect(first.getSnapshot().value?.todo.title).toBe('New');
				expect(page.getSnapshot().value?.[0]?.title).toBe('New');
			} finally {
				await client.retire();
				await rendering.retire();
			}
		},
	);

	it('keeps a confirmed edit through an older refresh when an unrelated receiver opens', async () => {
		const unfinished = view({
			name: 'unfinished',
			of: Todo,
			where: (row) => !row.done,
			order: [['title', 'asc']],
			limit: 2,
		});
		const mark = write({ name: 'mark', input: setDone.input, output: Todo.one, patches: Todo });
		const count = read({ name: 'count', output: schema<number>(Number.isInteger) });
		let row = { id: 'a', title: 'Tides', done: false };
		const held = holdOneReply(async (request) => {
			if (request.kind === 'write') return { ok: true, value: (row = { ...row, done: true }) };
			return { ok: true, value: row.done ? [] : [row] };
		});
		const client = createDataStore({ transport: held.transport });
		try {
			await client.prefetch(unfinished, undefined);
			const handle = client.read(unfinished);
			held.hold();
			const refresh = handle.refresh();
			await held.answered;
			await client.write(mark, { id: 'a', done: true });
			expect(handle.getSnapshot().value).toEqual([]);
			client.seedReceiver([client.read(count)]);
			held.release();
			await refresh;
			expect(handle.getSnapshot().value).toEqual([]);
		} finally {
			held.release();
			await client.retire();
		}
	});

	it('accepts a streamed detail matching a live list after the record returned', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		const client = createDataStore({ transport: server.transport });
		try {
			receive(client, [{ remove: Todo, id: 'a' }]);
			server.rows[0]!.title = 'Returned';
			await client.prefetch(todos, undefined);
			await rendering.prefetch(firstTodo, undefined);
			const detail = client.read(firstTodo);
			client.seedReceiver([detail])(rendering.dehydrateReads([rendering.read(firstTodo)]));
			expect(detail.getSnapshot().value?.todo).toEqual(server.rows[0]);
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it('does not replay a confirmed edit over a newer streamed detail', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		const client = createDataStore({ transport: server.transport });
		try {
			await client.prefetch(todos, undefined);
			await client.write(renameTodo, { id: 'a', title: 'Edited' });
			server.rows[0]!.title = 'Newer';
			await client.prefetch(todoPages, undefined);
			await rendering.prefetch(firstTodo, undefined);
			const first = client.read({ ...firstTodo, fresh: Infinity });
			client.seedReceiver([first])(rendering.dehydrateReads([rendering.read(firstTodo)]));
			expect(first.getSnapshot().status).toBe('pending');
			await client.prefetch(firstTodo, undefined);
			expect(first.getSnapshot().value?.todo.title).toBe('Newer');
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it('keeps a paused detail seed when a retained edit only touches another ID', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		const client = createDataStore({ transport: server.transport });
		try {
			const other = { id: 'b', title: 'Other', done: false };
			server.rows.push(other);
			await client.prefetch(todos, undefined);
			await client.write(renameTodo, { id: 'a', title: 'Edited' });
			await rendering.publish(firstTodo, undefined, { todo: other });
			const detail = client.read(firstTodo);
			detail.subscribe(() => {}, { fetch: false });
			client.seedReceiver([detail])(rendering.dehydrateReads([rendering.read(firstTodo)]));
			expect(detail.getSnapshot().value?.todo).toEqual(other);
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it('does not append a deleted record from a retained create to a streamed list or view', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		const client = createDataStore({ transport: server.transport });
		try {
			await client.prefetch(firstTodo, undefined);
			await client.write(addTodo, { title: 'Created' });
			const created = server.rows.pop()!;
			receive(client, [{ remove: Todo, id: created.id }]);
			await client.prefetch(todoPages, undefined);
			const input = { limit: 1 };
			await rendering.prefetch(todos, undefined);
			await rendering.prefetch(todoPages, input);
			const list = client.read(todos);
			const page = client.read(todoPages, input);
			client.seedReceiver([list, page])(
				rendering.dehydrateReads([rendering.read(todos), rendering.read(todoPages, input)]),
			);
			expect(list.getSnapshot().status).toBe('pending');
			expect(page.getSnapshot().status).toBe('pending');
			await client.prefetch(todos, undefined);
			expect(list.getSnapshot().value).toEqual(server.rows);
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it('lets the first prefetch replace the queued reload of a streamed window', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		const client = createDataStore({ transport: server.transport });
		try {
			await rendering.prefetch(todoPages, undefined);
			await client.prefetch(todoPages, { limit: 1 });
			receive(client, [{ remove: Todo, id: 'a' }]);
			server.rows[0]!.id = 'b';
			const page = client.read(todoPages);
			page.subscribe(() => {}, { fetch: false });
			client.seedReceiver([page])(rendering.dehydrateReads([rendering.read(todoPages)]));
			expect(page.getSnapshot().value).toEqual([]);
			await client.prefetch(todoPages, undefined);
			expect(page.getSnapshot().value).toEqual(server.rows);
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it.each([0, 60_000])(
		'lets a prefetch replace the queued reload of a loaded window that lost its rows (fresh: %s)',
		async (fresh) => {
			const server = createServer();
			for (let id = 10; id < 60; id++)
				server.rows.push({ id: String(id), title: `Urchin ${id}`, done: false });
			const client = createDataStore({ transport: server.transport });
			const pages = { ...todoPages, fresh };
			try {
				await client.prefetch(pages, undefined);
				const page = client.read(pages);
				page.subscribe(() => {}, { fetch: false });
				const gone = server.rows.splice(0, 40);
				receive(
					client,
					gone.map(({ id }) => ({ remove: Todo, id })),
				);
				expect(page.getSnapshot().value).toEqual([]);
				await client.prefetch(pages, undefined);
				expect(page.getSnapshot().value).toEqual(server.rows.slice(0, 2));
				expect(server.log).toEqual(['page 0', 'page 0']);
			} finally {
				await client.retire();
			}
		},
	);

	it('keeps a known removal ahead of a streamed window despite unrelated feed removals', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(todoPages, undefined);
		const client = createDataStore({ transport: server.transport });
		try {
			await client.prefetch(todoPages, { limit: 1 });
			receive(client, [{ remove: Todo, id: 'a' }]);
			const others = Array.from({ length: 1024 }, (_, i) => ({ ...server.rows[0], id: String(i) }));
			await client.publish(todos, undefined, others);
			receive(
				client,
				others.map(({ id }) => ({ remove: Todo, id })),
			);
			const page = client.read(todoPages);
			client.seedReceiver([page])(rendering.dehydrateReads([rendering.read(todoPages)]));
			expect(page.getSnapshot().value).toEqual([]);
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it('does not let a startup view undo a removal for a streamed detail', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(todoPages, undefined);
		const client = createDataStore({ transport: server.transport, seed: rendering.dehydrate() });
		try {
			await rendering.prefetch(firstTodo, undefined);
			const chunk = rendering.dehydrateReads([rendering.read(firstTodo)]);
			receive(client, [{ remove: Todo, id: 'a' }]);
			const page = client.read(todoPages);
			const detail = client.read(firstTodo);
			const accept = client.seedReceiver([detail]);
			accept(chunk);
			expect(detail.getSnapshot().status).toBe('pending');
			server.rows[0]!.title = 'Returned';
			await page.refresh();
			accept(chunk);
			expect(detail.getSnapshot().value?.todo.title).toBe('Returned');
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it.each(['view feed', 'list feed', 'unheld feed', 'view refresh'])(
		'rejects a seed containing a row removed before the receiver opened (%s)',
		async (source) => {
			const server = createServer();
			const rendering = createDataStore({ transport: server.transport });
			const client = createDataStore({ transport: server.transport });
			try {
				await rendering.prefetch(firstTodo, undefined);
				await rendering.prefetch(todoPages, undefined);
				if (source === 'list feed') await client.prefetch(todos, undefined);
				else if (source !== 'unheld feed') await client.prefetch(todoPages, undefined);
				if (source === 'view refresh') {
					server.rows.length = 0;
					await client.read(todoPages).refresh();
				} else receive(client, [{ remove: Todo, id: 'a' }]);
				const first = client.read(firstTodo);
				const page = client.read(todoPages);
				client.seedReceiver([first, page])(
					rendering.dehydrateReads([rendering.read(firstTodo), rendering.read(todoPages)]),
				);
				expect(first.getSnapshot().status).toBe('pending');
				if (source === 'list feed' || source === 'unheld feed')
					expect(page.getSnapshot().status).toBe('pending');
				else expect(page.getSnapshot().value).toEqual([]);
			} finally {
				await client.retire();
				await rendering.retire();
			}
		},
	);

	it.each(['live', 'streamed', 'changed', 'loading'])(
		'does not resurrect an expired %s row in a new empty chunk',
		async (source) => {
			vi.useFakeTimers();
			const server = createServer();
			const list = { ...todoPages, fresh: Infinity, expire: 100 };
			const rendering = createDataStore({ transport: server.transport });
			const held = holdOneReply(server.transport);
			const client = createDataStore({ transport: held.transport });
			try {
				const handle = client.read(list);
				const send = async () => {
					const accept = client.seedReceiver([handle]);
					await rendering.prefetch(list, undefined);
					accept(rendering.dehydrateReads([rendering.read(list)]));
				};
				if (source === 'live') await client.prefetch(list, undefined);
				else await send();
				expect(handle.getSnapshot().value).toHaveLength(1);
				if (source === 'changed')
					receive(client, [{ put: Todo, value: { ...server.rows[0]!, title: 'Edited' } }]);
				vi.advanceTimersByTime(100);
				expect(handle.getSnapshot().status).toBe('pending');
				if (source === 'loading') {
					held.hold();
					void client.prefetch(firstTodo, undefined);
					await held.answered;
				}
				server.rows.length = 0;
				await send();
				if (source === 'changed' || source === 'loading') {
					expect(handle.getSnapshot().status).toBe('pending');
					await client.prefetch(list, undefined);
				}
				expect(handle.getSnapshot()).toMatchObject({ value: [], stale: false });
			} finally {
				held.release();
				await client.retire();
				await rendering.retire();
				vi.useRealTimers();
			}
		},
	);

	it('rechecks a streamed window that omits a row from a confirmed list', async () => {
		const server = createServer();
		const list = { ...todoPages, fresh: Infinity };
		const rendering = createDataStore({ transport: async () => ({ ok: true, value: [] }) });
		const client = createDataStore({ transport: server.transport });
		try {
			await rendering.prefetch(list, undefined);
			await client.prefetch(todos, undefined);
			const handle = client.read(list);
			client.seedReceiver([handle])(rendering.dehydrateReads([rendering.read(list)]));
			expect(handle.getSnapshot().stale).toBe(true);
			await client.prefetch(list, undefined);
			expect(handle.getSnapshot()).toMatchObject({ value: server.rows, stale: false });
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it.each(['changed', 'removed'])(
		'does not present an invalidated row as fresh when a new chunk says it was %s',
		async (change) => {
			const server = createServer();
			const list = { ...todoPages, fresh: Infinity };
			const rendering = createDataStore({ transport: server.transport });
			const client = createDataStore({ transport: server.transport });
			try {
				await client.prefetch(list, undefined);
				client.invalidate(['todo']);
				if (change === 'changed') server.rows[0]!.title = 'New';
				else server.rows.length = 0;
				const input = { limit: 1 };
				const handle = client.read(list, input);
				const accept = client.seedReceiver([handle]);
				await rendering.prefetch(list, input);
				accept(rendering.dehydrateReads([rendering.read(list, input)]));
				expect(handle.getSnapshot().stale).toBe(true);
				await client.prefetch(list, input);
				expect(handle.getSnapshot()).toMatchObject({ value: server.rows, stale: false });
			} finally {
				await client.retire();
				await rendering.retire();
			}
		},
	);

	it('omits a view whose saved bound still contains a removed row', async () => {
		const rendering = createDataStore({
			transport: async () => ({ ok: true, value: [{ id: 'a', title: 'Tides', done: false }] }),
		});
		const one = view({ name: 'one', of: Todo, order: [['title', 'asc']], limit: 1, max: 1 });
		try {
			await rendering.prefetch(one, undefined);
			const list = rendering.read(one);
			expect(rendering.dehydrateReads([list])).toContain('Tides');
			receive(rendering, [{ remove: Todo, id: 'a' }]);
			expect(rendering.dehydrateReads([list])).not.toContain('Tides');
		} finally {
			await rendering.retire();
		}
	});

	it('seeds a second view without replacing a shared record from the first window', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		const input = { offset: 0, limit: 1 };
		await rendering.prefetch(todoPages, input);
		const older = rendering.dehydrateReads([rendering.read(todoPages, input)]);
		const startup = rendering.dehydrate();
		server.rows[0]!.done = true;
		await rendering.prefetch(todoPages, undefined);
		const newer = rendering.dehydrateReads([rendering.read(todoPages)]);
		const client = createDataStore({ transport: server.transport });
		const first = client.read(todoPages);
		const second = client.read(todoPages, input);
		const accept = client.seedReceiver([first, second]);
		accept(newer);
		accept(older);
		expect(first.getSnapshot().value?.[0]?.done).toBe(true);
		expect(second.getSnapshot().value?.[0]?.done).toBe(true);
		await client.retire();
		const hydrated = createDataStore({ transport: server.transport, seed: startup });
		const streamed = hydrated.read(todoPages);
		hydrated.seedReceiver([streamed])(newer);
		expect(hydrated.read(todoPages, input).getSnapshot().value?.[0]?.done).toBe(true);
		expect(streamed.getSnapshot().value?.[0]?.done).toBe(true);
		await hydrated.retire();
		await rendering.retire();
	});

	it('does not restore a feed removal from an unopened seeded page', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(todoPages, undefined);
		const client = createDataStore({ transport: server.transport, seed: rendering.dehydrate() });
		await client.prefetch(todos, undefined);
		server.rows.length = 0;
		receive(client, [{ remove: Todo, id: 'a' }]);

		const page = client.read(todoPages);
		expect(page.getSnapshot().value ?? []).toEqual([]);
		await client.prefetch(todoPages, undefined);
		expect(page.getSnapshot().value).toEqual([]);
		await client.retire();
		await rendering.retire();
	});

	it.each(['empty selection', 'unheld replacement'])(
		'reloads a seeded page after an %s',
		async (change) => {
			const server = createServer();
			const page = { ...todoPages, fresh: Infinity };
			const rendering = createDataStore({ transport: server.transport });
			await rendering.prefetch(page, undefined);
			const client = createDataStore({ transport: server.transport, seed: rendering.dehydrate() });
			await rendering.retire();

			if (change === 'empty selection') {
				server.rows.length = 0;
				const list = {
					...todos,
					entities: (rows: TodoItem[]) => (rows.length ? Todo.from(rows) : []),
				};
				await client.prefetch(list, undefined);
			} else {
				server.rows[0]!.title = 'Revised';
				receive(client, [{ read: todos, input: undefined, value: server.rows }]);
			}

			expect(client.read(page).getSnapshot().status).toBe('pending');
			await client.prefetch(page, undefined);
			expect(client.read(page).getSnapshot().value).toEqual(server.rows);
			await client.retire();
		},
	);

	it('keeps an unrelated page seeded when a held list is replaced', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(todoPages, undefined);
		const client = createDataStore({ transport: server.transport, seed: rendering.dehydrate() });
		await rendering.retire();

		const archived = read({ name: 'archive', output: entity('archived', Todo.schema).list });
		await client.publish(archived, undefined, []);
		receive(client, [{ read: archived, input: undefined, value: server.rows }]);
		expect(client.read(todoPages).getSnapshot().value).toEqual(server.rows);
		await client.retire();
	});

	it('keeps a removal out of the seeded page a detail subscriber opens during notification', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(todoPages, undefined);
		await rendering.prefetch(firstTodo, undefined);
		const client = createDataStore({ transport: server.transport, seed: rendering.dehydrate() });
		const detail = client.read({ ...firstTodo, fresh: Infinity });
		const stop = detail.subscribe(() => client.read(todoPages), { fetch: false });

		server.rows.length = 0;
		receive(client, [{ remove: Todo, id: 'a' }, { invalidates: ['todo'] }]);
		expect(client.read(todoPages).getSnapshot().value ?? []).toEqual([]);
		stop();
		await client.retire();
		await rendering.retire();
	});

	it('keeps a removal out of the seeded page opened by a replacement’s abort listener', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(todoPages, undefined);
		const count = read({ name: 'count', output: schema<number>((v) => typeof v === 'number') });
		const sent = Promise.withResolvers<void>();
		const client = createDataStore({
			seed: rendering.dehydrate(),
			transport(request, signal) {
				if (request.name !== count.name) return server.transport(request, signal);
				const answer = Promise.withResolvers<DataReply>();
				signal.addEventListener('abort', () => {
					client.read(todoPages);
					answer.resolve({ ok: true, value: 1 });
				});
				sent.resolve();
				return answer.promise;
			},
		});
		const loading = client.prefetch(count, undefined);
		await sent.promise;
		server.rows.length = 0;
		receive(client, [
			{ remove: Todo, id: 'a' },
			{ read: count, input: undefined, value: 2 },
		]);
		await loading;
		await client.prefetch(todoPages, undefined);
		expect(client.read(todoPages).getSnapshot().value).toEqual([]);
		await client.retire();
		await rendering.retire();
	});

	it('does not restore a removed row from an unopened seeded list', async () => {
		const server = createServer();
		const client = createDataStore({
			transport: server.transport,
			seed: await serverRender(server),
		});
		await client.write(removeTodo, { id: 'a' });

		await client.prefetch(todos, undefined);
		expect(client.read(todos).getSnapshot().value).toEqual([]);
		await client.retire();
	});

	it.each(['todo', 'todos:all'])(
		'reloads a seeded list after a bulk write invalidates %s',
		async (tag) => {
			const server = createServer();
			const list = { ...todos, tags: ['todos:all'] };
			const seed = await serverRender(server, list);
			const client = createDataStore({ transport: server.transport, seed });
			await client.write({ ...setAllDone, invalidates: [tag] }, { done: true });
			await client.prefetch(list, undefined);
			expect(client.read(list).getSnapshot().value?.[0]?.done).toBe(true);
			await client.retire();
		},
	);

	it('rechecks an empty seeded selection after a write invalidates its tag', async () => {
		const server = createServer();
		server.rows.length = 0;
		const list = {
			...todos,
			tags: ['todos:all'],
			entities: (rows: TodoItem[]) => (rows.length ? Todo.from(rows) : []),
		};
		const seed = await serverRender(server, list);
		const client = createDataStore({ transport: server.transport, seed });
		await client.write({ ...addTodo, invalidates: ['todos:all'] }, { title: 'New' });
		await client.prefetch(list, undefined);
		expect(client.read(list).getSnapshot().value).toMatchObject([{ title: 'New' }]);
		await client.retire();
	});

	it('does not restore a rejected seeded page from disk after eviction', async () => {
		const server = createServer();
		const persist = {
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
		};
		const page = { ...todoPages, fresh: Infinity, persist: true };
		const first = createDataStore({ transport: server.transport, persist });
		await first.prefetch(page, undefined);
		const seed = first.dehydrate();
		await first.dispose();

		server.rows.length = 0;
		const client = createDataStore({ transport: server.transport, persist, seed });
		await client.prefetch(page, { limit: 3 });
		const brief = { ...page, keep: 0 };
		const stop = client.read(brief).subscribe(() => {}, { fetch: false });
		stop();
		await settled();
		await client.prefetch(page, undefined);
		expect(client.read(page).getSnapshot().value).toEqual([]);
		expect(client.read(page, { limit: 3 }).getSnapshot().value).toEqual([]);
		await client.retire();
	});

	it('does not replay an older confirmed edit over a newer row in a seeded detail', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.publish(firstTodo, undefined, { todo: { ...server.rows[0]!, title: 'C' } });
		const client = createDataStore({ transport: server.transport, seed: rendering.dehydrate() });
		await client.prefetch(todos, undefined);
		await client.write(renameTodo, { id: 'a', title: 'B' });
		server.rows[0]!.title = 'C';
		await client.prefetch(todoPages, undefined);

		const detail = { ...firstTodo, fresh: Infinity };
		await client.prefetch(detail, undefined);
		expect(client.read(detail).getSnapshot().value?.todo.title).toBe('C');
		await client.retire();
		await rendering.retire();
	});

	it('hydrates a route that prefetches its reads without loading them again', async () => {
		const server = createServer();
		const seed = await serverRender(server);
		const client = createDataStore({ transport: server.transport, seed });
		// The route's own prefetch runs on the hydrating page too, before any component reads.
		await client.prefetch(todos, undefined);
		const list = client.read(todos, undefined);
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', value: [{ title: 'Tides' }] });
		list.subscribe(() => {});
		await settled();
		expect(server.log).toEqual(['list']);

		// Once the value has been shown, a prefetch reloads it by age, as a new reader does.
		await client.prefetch(todos, undefined);
		expect(server.log).toEqual(['list', 'list']);
		await client.retire();
	});

	it('loads only the read whose units changed, even when both builds accept numbers', async () => {
		const duration = read({
			name: 'duration',
			input: schema<string>((value) => typeof value === 'string'),
			output: schema<number>(Number.isInteger),
			fresh: Infinity,
			version: 'milliseconds',
		});
		const count = { ...duration, name: 'count', version: 'items' };
		const transport = vi.fn<Transport>(async () => ({ ok: true, value: 1 }));
		const server = createDataStore({ transport });
		await server.publish(duration, 'event', 1000);
		await server.publish(count, 'event', 3);
		await server.publish(todos, undefined, [{ id: 'a', title: 'Tides', done: false }]);

		const seed = server.dehydrate();
		// Older tabs adopt everything in `reads` without checking the version.
		expect(devalue.parse(seed).reads).toMatchObject([{ name: todos.name }]);
		const client = createDataStore({ seed, transport });
		const seconds = { ...duration, version: 'seconds' };
		expect(client.read(count, 'event').getSnapshot().value).toBe(3);
		expect(client.read(todos).getSnapshot().value?.[0]?.title).toBe('Tides');
		const elapsed = client.read(seconds, 'event');
		expect(elapsed.getSnapshot().status).toBe('pending');
		await client.prefetch(seconds, 'event');
		expect(elapsed.getSnapshot()).toMatchObject({ status: 'ready', value: 1, stale: false });
		expect(transport).toHaveBeenCalledOnce();
		await Promise.all([server.retire(), client.retire()]);
	});

	it.each([
		['an older server', {}, 'ready'],
		['a malformed version', { version: null }, 'pending'],
	] as const)('treats only a missing version as the default: %s', async (_, fields, status) => {
		const server = createServer();
		const seed = devalue.stringify({
			reads: [{ name: todos.name, age: 0, value: server.rows, ...fields }],
		});
		const old = createDataStore({ seed, transport: server.transport });
		const current = createDataStore({ seed, transport: server.transport });
		expect(old.read(todos).getSnapshot().status).toBe(status);
		const changed = { ...todos, version: 'open-only' };
		expect(current.read(changed).getSnapshot().status).toBe('pending');
		await Promise.all([old.retire(), current.retire()]);
	});

	it('refreshes a read invalidated before the server sent its seed', async () => {
		const server = createServer();
		const contract = { ...todos, tags: ['shelf'], fresh: 60_000 };
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(contract, undefined);
		rendering.invalidate(['shelf']);
		const client = createDataStore({ transport: server.transport, seed: rendering.dehydrate() });
		const list = client.read(contract, undefined);
		expect(list.getSnapshot().stale).toBe(true);
		const stop = list.subscribe(() => {});
		await vi.waitFor(() => expect(server.log).toEqual(['list', 'list']));
		stop();
		await rendering.retire();
		await client.retire();
	});

	it.each([-86_400_000, 86_400_000])(
		'counts elapsed client time and supplied seed age with a client clock skew of %i ms',
		async (skew) => {
			vi.useFakeTimers();
			try {
				const server = createServer();
				const contract = { ...todos, expire: 100, fresh: 100 };
				const seed = await serverRender(server, contract);
				vi.setSystemTime(Date.now() + skew);
				const open = (seedAge?: number) =>
					createDataStore({ transport: server.transport, seed, seedAge });
				const immediately = open();
				expect(immediately.read(contract, undefined).getSnapshot().status).toBe('ready');
				const late = open();
				const inTransit = open(75);
				vi.advanceTimersByTime(30);
				expect(inTransit.read(contract, undefined).getSnapshot().status).toBe('pending');
				vi.advanceTimersByTime(70);
				expect(late.read(contract, undefined).getSnapshot().status).toBe('pending');
				await Promise.all([immediately.retire(), late.retire(), inTransit.retire()]);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it('falls back to a load when asynchronous seed validation rejects', async () => {
		const server = createServer();
		const seed = await serverRender(server);
		const output = {
			'~standard': {
				...todos.output['~standard'],
				async validate(value: unknown) {
					if ((value as TodoItem[])[0]?.title === 'Tides') throw new Error('old value');
					return { value: value as TodoItem[] };
				},
			},
		};
		server.rows[0]!.title = 'Atoll';
		const contract = { ...todos, output };
		const client = createDataStore({ transport: server.transport, seed });
		await client.prefetch(contract, undefined);
		expect(client.read(contract, undefined).getSnapshot().value?.[0]?.title).toBe('Atoll');
		await settled();
		await client.retire();
	});

	it('runs the same validation in process as over HTTP', async () => {
		const server = createServer();
		const transport = server.handler.transport(page);
		const reply = await transport(
			{ kind: 'write', name: 'todos.setDone', input: { id: 'a', done: 'yes' }, operationId: 'x' },
			new AbortController().signal,
		);
		expect(reply).toMatchObject({ ok: false, code: 'invalid' });
		expect(server.log).toEqual([]);
	});

	it("keeps the server value's age, so freshness and expiry count from the server load", async () => {
		vi.useFakeTimers();
		try {
			const server = createServer();
			const timed = read({ ...todos, fresh: 1_000, expire: 3_000 } as any) as typeof todos;
			// The rest of the page took 600 ms to render after the value loaded.
			const seed = await serverRender(server, timed, 600);
			const client = createDataStore({ transport: server.transport, seed });
			const list = client.read(timed, undefined);
			list.subscribe(() => {})();
			expect(list.getSnapshot()).toMatchObject({ status: 'ready', stale: false });

			vi.advanceTimersByTime(400);
			expect(list.getSnapshot().stale).toBe(false);
			// Snapshots are cached between changes; the next observer sees its age.
			const stop = list.subscribe(() => {});
			expect(list.getSnapshot()).toMatchObject({ status: 'ready', refreshing: true });
			stop();

			// Expiry fires 3 s after the server load, not 3 s after hydration.
			vi.advanceTimersByTime(2_000);
			expect(list.getSnapshot().status).toBe('pending');
		} finally {
			vi.useRealTimers();
		}
	});

	it('loads normally when a value expired during the render or no longer matches the schema', async () => {
		vi.useFakeTimers();
		try {
			const server = createServer();
			const timed = read({ ...todos, expire: 500 } as any) as typeof todos;
			const seed = await serverRender(server, timed, 500);
			const expired = createDataStore({ transport: server.transport, seed });
			expect(expired.read(timed, undefined).getSnapshot().status).toBe('pending');
		} finally {
			vi.useRealTimers();
		}

		// The client is a newer build whose schema refuses the value the server sent.
		const server = createServer();
		const seed = await serverRender(server);
		const stricter = read({
			...todos,
			output: {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate: () => ({ issues: [{ message: 'needs a revision' }] }),
				},
			},
		} as any) as typeof todos;
		const client = createDataStore({ transport: server.transport, seed });
		const list = client.read(stricter, undefined);
		expect(list.getSnapshot().status).toBe('pending');
	});

	it('writes a seed that cannot close the script element it is embedded in', async () => {
		const server = createServer();
		server.rows[0].title = '</script><script>alert(1)</script>';
		const seed = await serverRender(server);
		expect(seed).not.toContain('<');

		const client = createDataStore({ transport: server.transport, seed });
		expect(client.read(todos, undefined).getSnapshot().value![0].title).toBe(
			'</script><script>alert(1)</script>',
		);
	});
});

describe('octane/data server-assigned IDs and server transactions', () => {
	/** A server that assigns its own IDs and can refuse a title, holding create replies until released. */
	function assigningServer(refuse = '') {
		const rows: TodoItem[] = [];
		const log: string[] = [];
		const held: Array<() => void> = [];
		let next = 0;
		const handler = createDataHandler({}, (handle) => [
			handle(todos, () => rows.map((row) => ({ ...row }))),
			handle(addAssigned, (input) => {
				log.push(`add ${input.title}`);
				if (input.title === refuse) throw new DataError('duplicate');
				const row = { id: `srv-${++next}`, title: input.title, done: false };
				rows.push(row);
				return { ...row };
			}),
			handle(setDone, (input) => {
				log.push(`setDone ${input.id} ${input.done}`);
				const row = rows.find((item) => item.id === input.id);
				if (!row) throw new DataError('missing');
				row.done = input.done;
			}),
		]);
		const http = httpTransport('https://app.test/data', {
			fetch: (url, init) => handler(new Request(url as string, init)),
		});
		// Creates wait until released; the store calls its transport asynchronously,
		// so a release may come before the create has reached the transport.
		let released = false;
		const transport: Transport = async (request, signal) => {
			if (request.name === 'todos.addAssigned' && !released)
				await new Promise<void>((resolve) => held.push(resolve));
			return http(request, signal);
		};
		const release = () => {
			released = true;
			held.splice(0).forEach((resolve) => resolve());
		};
		return { rows, log, transport, release };
	}

	const addAssigned = write({
		name: 'todos.addAssigned',
		input: schema<{ title: string }>((value) => typeof value?.title === 'string'),
		output: schema<TodoItem>(isTodo),
		creates: Todo,
		draft: (input, id) => ({ id, title: input.title, done: false }),
		serverId: (row) => row.id,
	});

	it('holds an edit to a new record until the server names it, then sends it with that ID', async () => {
		const server = assigningServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		const added = store.write(addAssigned, { title: 'Tides' });
		const local = list.getSnapshot().value![0].id;
		const starred = store.write(setDone, { id: local, done: true });
		expect(list.getSnapshot().value).toEqual([{ id: local, title: 'Tides', done: true }]);
		await settled();
		// The create is still on its way, and the edit waits for it.
		expect(server.log).toEqual([]);

		server.release();
		await Promise.all([added, starred]);
		await vi.waitFor(() => expect(list.getSnapshot().refreshing).toBe(false));
		expect(server.log).toEqual(['add Tides', 'setDone srv-1 true']);
		expect(server.rows).toEqual([{ id: 'srv-1', title: 'Tides', done: true }]);
		expect(list.getSnapshot().value).toEqual([{ id: 'srv-1', title: 'Tides', done: true }]);
	});

	it('refuses edits to a record whose create was refused, without sending them', async () => {
		const server = assigningServer('Tides');
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		const added = store.write(addAssigned, { title: 'Tides' }).catch((error) => error);
		const local = list.getSnapshot().value![0].id;
		const starred = store.write(setDone, { id: local, done: true }).catch((error) => error);
		server.release();

		expect(await added).toMatchObject({ code: 'duplicate' });
		expect(await starred).toMatchObject({ name: 'DataError', code: 'dependency' });
		expect(server.log).toEqual(['add Tides']);
		expect(list.getSnapshot().value).toEqual([]);
	});

	it('keeps edits waiting while a create is uncertain, and sends them once a lookup settles it', async () => {
		const server = assigningServer();
		let dropCreate = true;
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.name === 'todos.addAssigned' && dropCreate) throw new Error('connection reset');
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		const added = store.write(addAssigned, { title: 'Tides' }).catch((error) => error);
		const local = list.getSnapshot().value![0].id;
		const starred = store.write(setDone, { id: local, done: true });
		server.release();
		const error = (await added) as DataUncertainError;
		expect(error).toBeInstanceOf(DataUncertainError);
		await settled();
		expect(server.log).toEqual(['add Tides']);

		// A receipt lookup found the created record.
		dropCreate = false;
		store.settle(error.operationId, true, { ...server.rows[0] });
		await starred;
		expect(server.log).toEqual(['add Tides', 'setDone srv-1 true']);
		expect(server.rows[0]).toMatchObject({ id: 'srv-1', done: true });
	});

	it('keeps writes to a created record in order across the server naming it', async () => {
		const server = assigningServer();
		let setDones = 0;
		const store = createDataStore({
			transport: async (request, signal) => {
				// The first edit is the slowest to arrive.
				if (request.name === 'todos.setDone' && setDones++ === 0) {
					await new Promise((resolve) => setTimeout(resolve, 30));
				}
				return server.transport(request, signal);
			},
		});
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		const added = store.write(addAssigned, { title: 'Tides' });
		const local = list.getSnapshot().value![0].id;
		const starred = store.write(setDone, { id: local, done: true });
		server.release();
		await added;
		// The view now shows the server's ID; an edit through it queues behind the first.
		const unstarred = store.write(setDone, { id: 'srv-1', done: false });
		// A stale handler still holding the operation ID is rewritten and queued too.
		const stale = store.write(setDone, { id: local, done: false });
		await Promise.all([starred, unstarred, stale]);
		expect(server.log).toEqual([
			'add Tides',
			'setDone srv-1 true',
			'setDone srv-1 false',
			'setDone srv-1 false',
		]);
		expect(server.rows[0].done).toBe(false);
	});

	it('ends writes waiting on a create when the store is retired', async () => {
		const server = assigningServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		void store.write(addAssigned, { title: 'Tides' }).catch(() => {});
		const local = list.getSnapshot().value![0].id;
		const starred = store.write(setDone, { id: local, done: true });
		store.retire();
		const error = await starred.catch((thrown) => thrown);
		expect(error).toBeInstanceOf(DataRetiredError);
		expect((error as DataRetiredError).operationId).toBeUndefined();
		server.release();
		await settled();
		expect(server.log).not.toContainEqual(expect.stringMatching(/^setDone/));
	});

	it('marks stale only the inputs whose computed tags an invalidation names', async () => {
		const project = read({
			name: 'project',
			input: schema<string>((v) => typeof v === 'string'),
			output: schema<string>((v) => typeof v === 'string'),
			tags: (id) => [`project:${id}`],
		});
		const loads: string[] = [];
		const store = createDataStore({
			transport: async (request) => {
				loads.push(request.input as string);
				return { ok: true, value: `${request.input} v${loads.length}` };
			},
		});
		const a = store.read(project, 'a');
		const b = store.read(project, 'b');
		await observe(a);
		await observe(b);

		store.invalidate(['project:a']);
		await vi.waitFor(() => expect(a.getSnapshot().value).toBe('a v3'));
		await settled();
		expect(loads).toEqual(['a', 'b', 'a']);
		expect(b.getSnapshot().value).toBe('b v2');

		// A static tag still names every input.
		const all = read({
			name: 'projects',
			input: schema<string>((v) => typeof v === 'string'),
			output: schema<string>((v) => typeof v === 'string'),
			tags: ['project'],
		});
		store.read(all, 'a').subscribe(() => {});
		store.read(all, 'b').subscribe(() => {});
		await vi.waitFor(() => expect(loads).toHaveLength(5));
		store.invalidate(['project']);
		await vi.waitFor(() => expect(loads).toHaveLength(7));
	});

	it.each([
		['todo', 'direct'],
		['other', 'direct'],
		['todo', 'feed'],
		['other', 'feed'],
	])('checks %s against entities discovered by a pending read (%s)', async (tag, via) => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const store = createDataStore({ transport: held.transport });
		const list = { ...todos, fresh: Infinity };
		held.hold();
		const first = store.prefetch(list, undefined);
		await held.answered;
		server.rows[0]!.title = 'Waves';
		const invalidates = [tag, ...Array.from({ length: 513 }, (_, i) => `project:${i}`)];
		if (via === 'feed') receive(store, [{ invalidates }]);
		else store.invalidate(invalidates);
		const next = store.prefetch(list, undefined);
		held.release();
		await next;
		const result = store.read(list).getSnapshot();
		expect(result.stale).toBe(false);
		expect(result.value![0]!.title).toBe(tag === 'todo' ? 'Waves' : 'Tides');
		await first;
		await store.dispose();
	});

	it.each([
		{ tag: 'todo', via: 'direct', refreshing: true },
		{ tag: 'todo', via: 'feed', refreshing: true },
		{ tag: 'other', via: 'direct', refreshing: true },
		{ tag: 'todo', via: 'direct', refreshing: false },
		{ tag: 'other', via: 'direct', refreshing: false },
	])(
		'checks a pending publication for an invalidated type it first selects ($tag, $via, refreshing: $refreshing)',
		async ({ tag, via, refreshing }) => {
			const row = { id: 'a', title: 'Tides', done: false };
			const gate = Promise.withResolvers<void>();
			const list = read({
				name: todos.name,
				output: {
					'~standard': {
						version: 1,
						vendor: 'test',
						async validate(raw: unknown) {
							const value = raw as TodoItem[];
							if (value.length) await gate.promise;
							return { value };
						},
					},
				},
				entities: (rows) => (rows.length ? Todo.from(rows) : []),
				fresh: Infinity,
			});
			const transport = vi.fn<Transport>(async () => ({ ok: true, value: [] }));
			const store = createDataStore({ transport });
			await store.publish(list, undefined, []);
			const handle = store.read(list);
			if (refreshing) {
				transport.mockImplementationOnce(() => new Promise(() => {}));
				void handle.refresh();
				await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
			}
			const publishing = store.publish(list, undefined, [row]);
			if (via === 'feed') receive(store, [{ invalidates: [tag] }]);
			else store.invalidate([tag]);
			gate.resolve();
			await publishing;
			await settled();
			const { value, stale } = handle.getSnapshot();
			if (tag === 'other') expect({ value, stale }).toEqual({ value: [row], stale: false });
			else expect({ value, stale }).toEqual({ value: [], stale: !refreshing });
			// Only a refresh or an observer reloads at once; an idle list is left stale.
			expect(transport).toHaveBeenCalledTimes(refreshing ? (tag === 'other' ? 1 : 2) : 0);
			await store.dispose();
		},
	);

	it('invalidates and refreshes only the reads a write computes tags for from its input', async () => {
		const project = read({
			name: 'project',
			input: schema<string>((v) => typeof v === 'string'),
			output: schema<string>((v) => typeof v === 'string'),
			tags: (id) => [`project:${id}`],
		});
		const rename = write({
			name: 'rename',
			input: schema<{ id: string; title: string }>((v) => typeof v?.id === 'string'),
			invalidates: (input) => [`project:${input.id}`],
		});
		const titles: Record<string, string> = { a: 'Atlas', b: 'Bramble' };
		const requests: unknown[] = [];
		const store = createDataStore({
			transport: async (request) => {
				if (request.kind === 'read') {
					requests.push(['read', request.input]);
					return { ok: true, value: titles[request.input as string]! };
				}
				const { id, title } = request.input as { id: string; title: string };
				titles[id] = title;
				requests.push(['write', request.refresh]);
				return { ok: true, value: null };
			},
		});
		const a = store.read(project, 'a');
		const b = store.read(project, 'b');
		await observe(a);
		await observe(b);

		await store.write(rename, { id: 'b', title: 'Briar' });
		await vi.waitFor(() => expect(b.getSnapshot().value).toBe('Briar'));
		await settled();
		expect(requests).toEqual([
			['read', 'a'],
			['read', 'b'],
			['write', [{ name: 'project', input: 'b' }]],
			['read', 'b'],
		]);
		expect(a.getSnapshot().value).toBe('Atlas');
	});

	it('keeps a write to one round trip when its feed already supplied the same read', async () => {
		const counts = read({
			name: 'counts',
			tags: ['todo'],
			output: schema<{ done: number }>((v) => typeof v?.done === 'number'),
		});
		const requests: string[] = [];
		const store = createDataStore({
			transport: async (request) => {
				requests.push(request.kind);
				if (request.kind === 'read') return { ok: true, value: { done: 0 } };
				receive(store, [{ read: counts, value: { done: 1 } }]);
				return {
					ok: true,
					value: { id: 'a', title: 'Tides', done: true },
					refreshed: [{ name: counts.name, input: undefined, value: { done: 1 } }],
				};
			},
		});
		const count = store.read(counts, undefined);
		await observe(count);
		await store.write(setDone, { id: 'a', done: true });
		await settled();
		expect(requests).toEqual(['read', 'write']);
		expect(count.getSnapshot().value).toEqual({ done: 1 });
	});

	it('rechecks the whole read if a partial feed edit overtakes a validating write refresh', async () => {
		let resume!: () => void;
		let hold = false;
		const listRead = read({
			name: todos.name,
			entities: (list: TodoItem[]) => Todo.from(list),
			output: {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate: async (value: unknown) => {
						if (hold) {
							hold = false;
							await new Promise<void>((resolve) => (resume = resolve));
						}
						return { value: value as TodoItem[] };
					},
				},
			},
		});
		const add = write({ name: addTodo.name, input: addTodo.input, invalidates: ['todo'] });
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(listRead, undefined);
		await observe(list);
		hold = true;
		await store.write(add, { title: 'New book' });
		await vi.waitFor(() => expect(resume).toBeDefined());
		server.rows[0]!.title = 'Renamed';
		receive(store, [{ put: Todo, value: { ...server.rows[0]! } }]);
		resume();
		await vi.waitFor(() => expect(list.getSnapshot().value).toEqual(server.rows));
	});

	it('rechecks a shared read when concurrent writes deliver their refreshed values out of order', async () => {
		const server = createServer();
		const releases: Array<() => void> = [];
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.kind === 'write') await new Promise<void>((resolve) => releases.push(resolve));
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		await observe(list);

		const first = store.write(addTodo, { title: 'First' });
		await vi.waitFor(() => expect(releases).toHaveLength(1));
		const second = store.write(addTodo, { title: 'Second' });
		await vi.waitFor(() => expect(releases).toHaveLength(2));
		releases[1]!();
		await second;
		const seen: string[][] = [];
		const stop = list.subscribe(() => seen.push(list.getSnapshot().value!.map((row) => row.title)));
		releases[0]!();
		await first;
		await settled();

		expect(list.getSnapshot().value).toEqual(server.rows);
		expect(seen.every((titles) => titles.includes('Second'))).toBe(true);
		stop();
	});

	it.each([
		{ via: 'write', during: 'delivery' },
		{ via: 'write', during: 'validation' },
		{ via: 'feed', during: 'delivery' },
		{ via: 'feed', during: 'validation' },
	])(
		'does not restore a row removed by a $via during $during of a write that returns an older list',
		async ({ via, during }) => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const validating = Promise.withResolvers<void>();
			const validated = Promise.withResolvers<void>();
			const list = read({
				name: todos.name,
				tags: ['list'],
				fresh: Infinity,
				entities: (rows: TodoItem[]) => (rows.length ? Todo.from(rows) : []),
				output: {
					'~standard': {
						version: 1,
						vendor: 'test',
						async validate(value: unknown) {
							const rows = value as TodoItem[];
							if (rows.length) {
								validating.resolve();
								await validated.promise;
							}
							return { value: rows };
						},
					},
				},
			});
			const finishAll = write({
				name: setAllDone.name,
				input: setAllDone.input,
				invalidates: ['list'],
			});
			const store = createDataStore({ transport: held.transport });
			await store.publish(list, undefined, []);
			const handle = store.read(list);
			handle.subscribe(() => {});

			held.hold();
			const finishing = store.write(finishAll, { done: true });
			await held.answered;
			if (during === 'validation') {
				held.release();
				await validating.promise;
			}
			if (via === 'write') await store.write(removeTodo, { id: 'a' });
			else {
				server.rows.length = 0;
				receive(store, [{ remove: Todo, id: 'a' }]);
			}
			held.release();
			validated.resolve();
			await finishing;
			await settled();
			await vi.waitFor(() =>
				expect(handle.getSnapshot()).toMatchObject({ value: [], stale: false, refreshing: false }),
			);
			await store.dispose();
		},
	);

	/** An observed, stale list. A write's reply has aborted its load and is still validating. */
	async function replacedLoad(rows?: TodoItem[], valid = true) {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const validating = Promise.withResolvers<void>();
		const validated = Promise.withResolvers<void>();
		let writing = false;
		const list = read({
			name: todos.name,
			tags: ['list'],
			fresh: Infinity,
			entities: (rows: TodoItem[]) => (rows.length ? Todo.from(rows) : []),
			output: {
				'~standard': {
					version: 1,
					vendor: 'test',
					async validate(value: unknown) {
						if (writing) {
							writing = false;
							validating.resolve();
							await validated.promise;
							if (!valid) return { issues: [{ message: 'does not match' }] };
						}
						return { value: value as TodoItem[] };
					},
				},
			},
		});
		const requests: string[] = [];
		const store = createDataStore({
			transport: (request, signal) => {
				requests.push(request.name);
				return held.transport(request, signal);
			},
		});
		if (rows) await store.publish(list, undefined, rows);
		const handle = store.read(list);
		const stop = handle.subscribe(() => {});
		held.hold();
		store.invalidate(['list']);
		await held.answered;
		writing = true;
		await store.write({ ...setAllDone, invalidates: ['list'] }, { done: true });
		await validating.promise;
		requests.length = 0;
		return { server, store, list, handle, stop, requests, validate: validated.resolve };
	}

	it.each([
		{ list: 'empty', rows: [], put: Note, valid: false },
		{ list: 'filled', rows: [{ id: 'a', title: 'Old', done: false }], put: Todo, valid: true },
	])(
		'loads a stale list once when feed events overtake the write reply that replaced its load ($list, valid: $valid)',
		async ({ rows, put, valid }) => {
			const { server, store, handle, requests, validate } = await replacedLoad(rows, valid);
			for (const title of ['Waves', 'Shoals']) {
				server.rows[0]!.title = title;
				receive(store, [{ put, value: { ...server.rows[0]! } }]);
			}
			validate();
			await vi.waitFor(() =>
				expect(handle.getSnapshot()).toMatchObject({
					value: server.rows,
					stale: false,
					refreshing: false,
				}),
			);
			await settled();
			expect(requests).toEqual([todos.name]);
			await store.dispose();
		},
	);

	it.each([
		{ list: 'loading', rows: undefined, put: Note },
		{ list: 'empty', rows: [], put: Note },
		{ list: 'empty', rows: [], put: Todo },
	])(
		'shows the $list list a write returned without a load when a feed sends a $put.name meanwhile',
		async ({ rows, put }) => {
			const { server, store, handle, requests, validate } = await replacedLoad(rows);
			receive(store, [{ put, value: { ...server.rows[0]! } }]);
			validate();
			await settled();
			expect(handle.getSnapshot()).toMatchObject({
				value: server.rows,
				stale: false,
				refreshing: false,
			});
			expect(requests).toEqual([]);
			await store.dispose();
		},
	);

	it('leaves a stale list for its next reader when a feed event overtakes a write reply no one observes', async () => {
		const old = { id: 'a', title: 'Old', done: false };
		const { server, store, handle, stop, requests, validate } = await replacedLoad([old]);
		stop();
		receive(store, [{ put: Todo, value: { ...old, title: 'Newer' } }]);
		validate();
		await settled();
		expect(handle.getSnapshot()).toMatchObject({
			value: [{ title: 'Newer' }],
			stale: true,
			refreshing: false,
		});
		expect(requests).toEqual([]);
		handle.subscribe(() => {});
		await vi.waitFor(() =>
			expect(handle.getSnapshot()).toMatchObject({ value: server.rows, stale: false }),
		);
		await store.dispose();
	});

	it('does not load a stale list forgotten while the write reply that replaced its load validates', async () => {
		const { store, list, handle, requests, validate } = await replacedLoad([]);
		await store.forget(list, undefined);
		validate();
		await settled();
		expect(handle.getSnapshot()).toMatchObject({ status: 'pending', value: undefined });
		expect(requests).toEqual([]);
		await store.dispose();
	});

	it('makes no extra request for a cached read whose entities are known', async () => {
		const number = schema<number>((value) => typeof value === 'number');
		const settings = read({ name: 'settings', output: number, fresh: Infinity });
		const total = read({ name: 'total', output: number, fresh: Infinity, tags: ['total'] });
		const addCounted = { ...addNote, invalidates: ['total'] };
		const requests: string[] = [];
		const store = createDataStore({
			transport: async (request) => {
				requests.push(request.name);
				receive(store, [{ put: Note, value: { id: 'n' } }]);
				return {
					ok: true,
					value: null,
					refreshed: [{ name: total.name, input: undefined, value: 2 }],
				};
			},
		});
		const rows = [{ id: 'a', title: 'Tides', done: false }];
		await store.publish(settings, undefined, 0);
		await store.publish(total, undefined, 1);
		await store.publish(optionalTodos, undefined, rows);
		const reads = [store.read(settings), store.read(total), store.read(optionalTodos)];
		for (const handle of reads) handle.subscribe(() => {});

		await store.write(addCounted, { text: 'Low tide' });
		await settled();
		expect(requests).toEqual([addNote.name]);
		expect(reads.map((handle) => handle.getSnapshot())).toMatchObject([
			{ value: 0, stale: false },
			{ value: 2, stale: false },
			{ value: rows, stale: false },
		]);
		await store.dispose();
	});

	it('adopts every read a reply carries before notifying any reader', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		const first = store.read(firstTodo, undefined);
		const seen: boolean[] = [];
		list.subscribe(() => {
			// A reader of one view must never see the other mid-transaction.
			const listTitle = list.getSnapshot().value?.[0]?.title;
			const firstTitle = first.getSnapshot().value?.todo.title;
			if (listTitle !== undefined && firstTitle !== undefined) seen.push(listTitle === firstTitle);
		});
		first.subscribe(() => {});
		await vi.waitFor(() => expect(first.getSnapshot().status).toBe('ready'));
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		// The row changes on the server outside the store, then a write returns both reads.
		server.rows[0].title = 'Night tides';
		seen.length = 0;
		await store.write(setDone, { id: 'a', done: true });
		await vi.waitFor(() => expect(list.getSnapshot().value![0].title).toBe('Night tides'));
		await vi.waitFor(() => expect(first.getSnapshot().value!.todo.title).toBe('Night tides'));
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every(Boolean)).toBe(true);
	});
});

describe('octane/data publish and forget', () => {
	/** Validates asynchronously: a list whose first title is 'Older' takes longest. */
	const slow = read({
		name: 'todos.list',
		output: {
			'~standard': {
				version: 1,
				vendor: 'test',
				validate: (value: any) =>
					new Promise<{ value: TodoItem[] }>((resolve) =>
						setTimeout(() => resolve({ value }), value[0].title === 'Older' ? 20 : 0),
					),
			},
		},
		entities: (list: TodoItem[]) => Todo.from(list),
	});

	/** A server whose writes wait until the returned function is called. */
	function holdingWrites(server: ReturnType<typeof createServer>) {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const transport: Transport = async (request, signal) => {
			if (request.kind === 'write') await gate;
			return server.transport(request, signal);
		};
		return { transport, release };
	}

	it('shows a published value to readers, and a delayed older reply does not replace it', async () => {
		const server = createServer();
		let releaseRead!: () => void;
		let held = false;
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (held) await new Promise<void>((resolve) => (releaseRead = resolve));
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		const { notify } = await observe(list);
		held = true;
		void list.refresh();
		await vi.waitFor(() => expect(releaseRead).toBeDefined());

		notify.mockClear();
		await store.publish(todos, undefined, [{ id: 'a', title: 'Night tides', done: true }]);
		expect(notify).toHaveBeenCalled();
		expect(list.getSnapshot()).toMatchObject({
			status: 'ready',
			refreshing: false,
			value: [{ id: 'a', title: 'Night tides', done: true }],
		});

		releaseRead();
		await settled();
		expect(list.getSnapshot().value![0].title).toBe('Night tides');
	});

	it('keeps the later publish when an earlier one finishes validating last', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(slow, undefined);
		await observe(list);

		const older = store.publish(slow, undefined, [{ id: 'a', title: 'Older', done: false }]);
		const newer = store.publish(slow, undefined, [{ id: 'a', title: 'Newer', done: false }]);
		await Promise.all([older, newer]);
		expect(list.getSnapshot().value![0].title).toBe('Newer');
		// The confirmed value too, which the next change to any reader would show.
		expect(store.dehydrate()).toContain('Newer');
		expect(store.dehydrate()).not.toContain('Older');
	});

	it('lets a read asked for while a publish validates wait for it, not load over it', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(slow, undefined);
		const published = store.publish(slow, undefined, [{ id: 'a', title: 'Live', done: false }]);
		await Promise.all([published, store.prefetch(slow, undefined)]);
		await observe(list);
		expect(list.getSnapshot().value![0].title).toBe('Live');
		expect(server.log).toEqual([]);
	});

	it.each([
		['settles', true],
		['rolls back', false],
	])('%s a pending edit over a published value', async (_, applied) => {
		const server = createServer();
		const { transport, release } = holdingWrites(server);
		const store = createDataStore({ transport });
		const list = store.read(todos, undefined);
		await observe(list);

		server.rows[0].title = 'Night tides';
		// A refused write: the record was deleted on the server.
		if (!applied) server.rows.length = 0;
		const saved = store.write(setDone, { id: 'a', done: true });
		await store.publish(todos, undefined, [{ id: 'a', title: 'Night tides', done: false }]);
		expect(list.getSnapshot().value![0]).toMatchObject({ title: 'Night tides', done: true });

		release();
		await saved.catch(() => {});
		await settled();
		expect(list.getSnapshot().value![0]).toMatchObject({ title: 'Night tides', done: applied });
	});

	it('refuses a value its schema refuses, a view, and a retired store', async () => {
		const store = createDataStore({ transport: createServer().transport });
		await expect(store.publish(todos, undefined, [{ id: 'a' }])).rejects.toBeDefined();
		const open = view({
			name: 'todos.open',
			of: Todo,
			where: (todo) => !todo.done,
			order: [['title', 'asc']],
		});
		expect(() => store.publish(open, {}, [])).toThrow(TypeError);
		void store.retire();
		expect(() => store.publish(todos, undefined, [])).toThrow(DataRetiredError);
		expect(() => store.forget(todos, undefined)).toThrow(DataRetiredError);
	});

	it('shows a forgotten read pending without reloading it, until it is asked for again', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		const first = store.read(firstTodo, undefined);
		const { notify } = await observe(list);
		await observe(first);
		server.log.length = 0;

		notify.mockClear();
		await store.forget(todos, undefined);
		expect(notify).toHaveBeenCalled();
		expect(list.getSnapshot().status).toBe('pending');
		expect(first.getSnapshot().value!.todo.title).toBe('Tides');
		await settled();
		expect(server.log).toEqual([]);

		await store.prefetch(todos, undefined);
		expect(list.getSnapshot().value).toEqual([{ id: 'a', title: 'Tides', done: false }]);
		expect(server.log).toEqual(['list']);
	});
});
