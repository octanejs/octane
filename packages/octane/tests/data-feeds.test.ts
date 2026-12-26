/**
 * Feeds: server events that keep a store's loaded values current. The store
 * listens while anything observes a feed, shares one connection, applies each
 * event to every read that holds its records, and reloads what it may have
 * missed.
 */
import * as devalue from 'devalue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createDataStore,
	entity,
	feed,
	listen,
	pubSubListener,
	read,
	receive,
	serverListener,
	webSocketListener,
	write,
	type DataStore,
	type FeedFrame,
	type FeedRequest,
	type Listener,
	type ReadHandle,
	type Transport,
} from '../src/data/index.js';
import {
	addTodo,
	createServer,
	firstTodo,
	setDone,
	isTodo,
	schema,
	Todo,
	todoChanges,
	todoPages,
	todos,
	type TodoItem,
} from './_data-todos.js';
import { createDataHandler, type DataServer, type FeedSocket } from '../src/data/server.js';

type TodoEvent =
	{ kind: 'put'; todo: TodoItem } | { kind: 'remove'; id: string } | { kind: 'added' };

const changes = feed({
	name: 'todos.changes',
	event: schema<TodoEvent>(
		(value) =>
			(value?.kind === 'put' && isTodo(value.todo)) ||
			(value?.kind === 'remove' && typeof value.id === 'string') ||
			value?.kind === 'added',
	),
	changes: (event) =>
		event.kind === 'put'
			? { put: Todo, value: event.todo }
			: event.kind === 'remove'
				? { remove: Todo, id: event.id }
				: { invalidates: ['todo'] },
	covers: ['todo'],
});

interface Connection {
	readonly request: FeedRequest;
	readonly signal: AbortSignal;
	send(frame: FeedFrame): void;
	/** End the connection, cleanly or with `error`. */
	end(error?: unknown): void;
}

/** A listener whose connections the test drives frame by frame. */
function scripted() {
	const connections: Connection[] = [];
	const listener: Listener = (request, signal) => ({
		async *[Symbol.asyncIterator]() {
			const queue: FeedFrame[] = [];
			let wake: () => void = () => {};
			let ended = false;
			let failure: unknown;
			connections.push({
				request,
				signal,
				send: (frame) => (queue.push(frame), wake()),
				end: (error) => ((ended = true), (failure = error), wake()),
			});
			signal.addEventListener('abort', () => ((ended = true), wake()));
			while (true) {
				while (queue.length === 0 && !ended) await new Promise<void>((resolve) => (wake = resolve));
				if (queue.length > 0) yield queue.shift()!;
				else if (failure !== undefined) throw failure;
				else return;
			}
		},
	});
	return { listener, connections };
}

function setup(transport?: Transport) {
	const server = createServer();
	const { listener, connections } = scripted();
	const store = createDataStore({ transport: transport ?? server.transport, listen: listener });
	return { server, store, connections };
}

/** Observe a read until the test ends; returns its value once it has one. */
async function observed<T>(handle: ReadHandle<T>): Promise<() => T> {
	stops.push(handle.subscribe(() => {}));
	await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('ready'));
	return () => handle.getSnapshot().value!;
}

const stops: Array<() => void> = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('feeds', () => {
	it.each(['remove', 'put', 'feed remove', 'two edits', 'included'] as const)(
		'rechecks a list when a feed list received before a newer edit finishes validating (%s)',
		async (edit) => {
			const row = { id: 'a', title: 'Old', done: false };
			const other = { ...row, id: 'b' };
			const renamed = { ...row, title: 'New' };
			const included = edit === 'included';
			const latest = edit === 'put' ? [renamed] : included ? [renamed, other] : [];
			const validating = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const applied = Promise.withResolvers<void>();
			const list = { ...todos, fresh: Infinity };
			const lists = feed({
				name: 'lists',
				covers: [],
				event: {
					'~standard': {
						...todos.output['~standard'],
						async validate(value) {
							validating.resolve();
							await release.promise;
							return todos.output['~standard'].validate(value);
						},
					},
				},
				changes(value) {
					applied.resolve();
					return { read: list, value };
				},
			});
			const removals = feed({
				name: 'removals',
				covers: [],
				event: schema<string>((value) => typeof value === 'string'),
				changes: (id) => ({ remove: Todo, id }),
			});
			const pushes = new Map<string, (value: unknown) => void>();
			const store = createDataStore({
				transport: async () => ({ ok: true, value: latest }),
				listen: pubSubListener((name, push) => {
					pushes.set(name, push);
					return () => {};
				}),
			});
			await store.publish(list, undefined, edit === 'two edits' ? [row, other] : [row]);
			const handle = store.read(list);
			stops.push(listen(store, lists).subscribe(() => {}));
			stops.push(listen(store, removals).subscribe(() => {}));
			pushes.get('lists')!(included ? latest : [row]);
			await validating.promise;
			if (edit === 'feed remove') pushes.get('removals')!('a');
			else if (edit === 'put' || included) receive(store, [{ put: Todo, value: renamed }]);
			else {
				receive(store, [{ remove: Todo, id: 'a' }]);
				// The late list lacks this row, but it still has the one removed before it.
				if (edit === 'two edits') receive(store, [{ remove: Todo, id: 'b' }]);
			}
			await vi.waitFor(() => expect(handle.getSnapshot().value?.[0]?.title).toBe(latest[0]?.title));
			release.resolve();
			await applied.promise;
			await settle();
			expect(handle.getSnapshot()).toMatchObject({ value: latest, stale: !included });
			await handle.refresh();
			expect(handle.getSnapshot()).toMatchObject({ value: latest, stale: false });
			await store.dispose();
		},
	);

	it('rechecks a list that shows the last edit but lacks one that finished validating after it', async () => {
		const row = { id: 'a', title: 'Old', done: false };
		const other = { ...row, id: 'b' };
		const renamed = { ...other, title: 'New' };
		const list = { ...todos, fresh: Infinity };
		const gates = new Map<string, PromiseWithResolvers<void>>();
		const pushes = new Map<string, (value: unknown) => void>();
		const slow = (name: string, change: Parameters<typeof receive>[1][number]) => {
			const gate = Promise.withResolvers<void>();
			gates.set(name, gate);
			return feed({
				name,
				covers: [],
				event: {
					'~standard': {
						version: 1 as const,
						vendor: 'test',
						validate: async (value: unknown) => {
							await gate.promise;
							return { value };
						},
					},
				},
				changes: () => change,
			});
		};
		const store = createDataStore({
			transport: async () => ({ ok: true, value: [renamed] }),
			listen: pubSubListener((name, push) => {
				pushes.set(name, push);
				return () => {};
			}),
		});
		await store.publish(list, undefined, [row, other]);
		const handle = store.read(list);
		for (const source of [
			slow('lists', { read: list, value: [row, renamed] }),
			slow('removals', { remove: Todo, id: 'a' }),
		])
			stops.push(listen(store, source).subscribe(() => {}));
		pushes.get('lists')!(0);
		pushes.get('removals')!(0);
		receive(store, [{ put: Todo, value: renamed }]);
		gates.get('removals')!.resolve();
		await vi.waitFor(() => expect(handle.getSnapshot().value).toEqual([renamed]));
		gates.get('lists')!.resolve();
		await settle();
		expect(handle.getSnapshot()).toMatchObject({ value: [renamed], stale: true });
		await store.dispose();
	});

	const lists = [
		{ name: todos.name, read: (store: DataStore) => store.read(todos) },
		{ name: todoPages.name, read: (store: DataStore) => store.read(todoPages) },
	];

	it('keeps a feed removal when a pending publication first selects the removed row', async () => {
		const list = read({
			name: 'todos.optional',
			output: todos.output,
			fresh: 60_000,
			entities: (rows) => (rows.length ? Todo.from(rows) : []),
		});
		const { store } = setup();
		const handle = store.read(list);
		const rows = [{ id: 'a', title: 'Buy milk', done: false }];
		await store.publish(list, undefined, []);

		const pending = store.publish(list, undefined, rows);
		receive(store, [{ remove: Todo, id: 'a' }]);
		await pending;
		expect(handle.getSnapshot()).toMatchObject({ value: [], stale: true });

		// A later publication can restore the row despite a change to a different type.
		const other = entity('other', schema<TodoItem>(isTodo));
		const later = store.publish(list, undefined, rows);
		receive(store, [{ remove: other, id: 'a' }]);
		await later;
		expect(handle.getSnapshot()).toMatchObject({ value: rows, stale: false });
		await store.dispose();
	});

	it('keeps a newer publication started while selecting a row removed by a feed', async () => {
		const { store } = setup();
		const latest = [{ id: 'b', title: 'New', done: false }];
		let replacement: Promise<void> | undefined;
		const list = read({
			name: 'todos.replaced',
			output: todos.output,
			entities(rows) {
				if (rows[0]?.id === 'a') replacement ??= store.publish(list, undefined, latest);
				return rows.length ? Todo.from(rows) : [];
			},
		});
		await store.publish(list, undefined, []);
		const pending = store.publish(list, undefined, [{ id: 'a', title: 'Old', done: false }]);
		receive(store, [{ remove: Todo, id: 'a' }]);
		await pending;
		await replacement;
		expect(store.read(list).getSnapshot().value).toEqual(latest);
		await store.dispose();
	});

	const count = read({ name: 'count', output: schema<number>((v) => typeof v === 'number') });

	async function countedList(transport?: Transport) {
		const list = { ...todos, tags: ['list'], fresh: Infinity };
		const { store, server } = setup(transport);
		await store.publish(list, undefined, [server.rows[0]]);
		await store.publish(count, undefined, 1);
		const rows = store.read(list);
		const total = store.read(count);
		const seen: number[][] = [];
		const observe = () => seen.push([rows.getSnapshot().value!.length, total.getSnapshot().value!]);
		const remove = (...tags: string[]) =>
			receive(store, [
				{ remove: Todo, id: server.rows[0].id },
				{ read: count, value: 0 },
				{ invalidates: ['list', ...tags] },
			]);
		return { store, rows, total, seen, observe, remove };
	}

	it.each([false, true])(
		'shows a feed removal and the new count together when invalidating the list (fetch: %s)',
		async (fetch) => {
			const { rows, seen, observe, remove } = await countedList();
			stops.push(rows.subscribe(observe, { fetch }));
			remove();
			expect(seen).toEqual([[0, 0]]);
		},
	);

	it('makes the whole frame visible before an aborted request delivers another change', async () => {
		const pending = read({ name: 'pending', output: todos.output, tags: ['pending'] });
		const started = Promise.withResolvers<void>();
		const { store, total, seen, observe, remove } = await countedList(async (_, signal) => {
			signal.addEventListener('abort', () => receive(store, [{ read: count, value: 2 }]), {
				once: true,
			});
			started.resolve();
			return new Promise(() => {});
		});
		stops.push(store.read(pending).subscribe(() => {}));
		stops.push(total.subscribe(observe, { fetch: false }));
		await started.promise;
		remove('pending');
		expect(seen).toEqual([
			[0, 0],
			[0, 2],
		]);
	});

	it.each(['none', 'remove', 'put', 'view'] as const)(
		'keeps the latest rows after two failed refreshes with queued lists (%s)',
		async (between) => {
			const delayed = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const connected = Promise.withResolvers<(value: number) => void>();
			const started = Promise.withResolvers<void>();
			const offline = { ok: false, code: 'offline' } as const;
			const finish = Promise.withResolvers<typeof offline>();
			const validating = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const applied = Promise.withResolvers<void>();
			const number = schema<number>(Number.isInteger);
			const updates = feed({
				name: 'updates',
				covers: [],
				event: {
					'~standard': {
						...number['~standard'],
						async validate(value) {
							if (value === 1) {
								delayed.resolve();
								await resume.promise;
							} else if (value === 2) {
								validating.resolve();
								await release.promise;
							}
							return number['~standard'].validate(value);
						},
					},
				},
				changes(value) {
					if (value === 2) applied.resolve();
					return { read: todos, value: [{ id: 'a', title: String(value), done: false }] };
				},
			});
			let requests = 0;
			const store = createDataStore({
				listen: pubSubListener((_, push) => {
					connected.resolve(push);
					return () => {};
				}),
				async transport(request) {
					if (request.name === todoPages.name) return { ok: true, value: first, start: 0 };
					if (++requests === 1) return offline;
					started.resolve();
					return finish.promise;
				},
			});
			const first = [{ id: 'a', title: '0', done: false }];
			if (between === 'view') await store.prefetch(todoPages, undefined);
			await store.publish(todos, undefined, first);
			const handle = store.read(todos);
			const pages = store.read(todoPages);
			const stop = listen(store, updates).subscribe(() => {});
			try {
				const push = await connected.promise;
				push(1);
				push(2);
				await delayed.promise;
				await handle.refresh();
				resume.resolve();
				await validating.promise;
				if (between === 'remove') receive(store, [{ remove: Todo, id: 'a' }]);
				if (between === 'put')
					receive(store, [{ put: Todo, value: { id: 'a', title: '3', done: false } }]);
				const retry = handle.refresh();
				await started.promise;
				release.resolve();
				await applied.promise;
				finish.resolve(offline);
				await retry;
				const titles = handle.getSnapshot().value?.map((row) => row.title);
				expect(titles).toEqual({ none: ['2'], view: ['2'], remove: [], put: ['3'] }[between]);
				if (between === 'view')
					expect(pages.getSnapshot().value?.map((row) => row.title)).toEqual(['2']);
			} finally {
				stop();
				await store.dispose();
			}
		},
	);

	it('keeps the second queued update as stale when the refresh and retry fail', async () => {
		const number = schema<number>(Number.isInteger);
		const count = read({ name: 'count', output: number, fresh: Infinity });
		const delayed = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const connected = Promise.withResolvers<(value: number) => void>();
		const started = Promise.withResolvers<void>();
		const offline = { ok: false, code: 'offline' } as const;
		const finish = Promise.withResolvers<typeof offline>();
		const validating = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const applied = Promise.withResolvers<void>();
		const updates = feed({
			name: 'updates',
			covers: [],
			event: {
				'~standard': {
					...number['~standard'],
					async validate(value) {
						if (value === 1) {
							delayed.resolve();
							await resume.promise;
						} else if (value === 2) {
							validating.resolve();
							await release.promise;
						}
						return number['~standard'].validate(value);
					},
				},
			},
			changes(value) {
				if (value === 2) applied.resolve();
				return { read: count, value };
			},
		});
		let requests = 0;
		const store = createDataStore({
			listen: pubSubListener((_, push) => {
				connected.resolve(push);
				return () => {};
			}),
			async transport() {
				if (++requests === 1) return offline;
				started.resolve();
				return finish.promise;
			},
		});
		const handle = store.read(count);
		const stop = listen(store, updates).subscribe(() => {});
		try {
			const push = await connected.promise;
			push(1);
			push(2);
			await delayed.promise;
			await handle.refresh();
			resume.resolve();
			await validating.promise;
			const retry = handle.refresh();
			await started.promise;
			release.resolve();
			await applied.promise;
			finish.resolve(offline);
			await retry;
			expect(handle.getSnapshot()).toMatchObject({
				value: 2,
				stale: true,
				error: { code: 'offline' },
			});
		} finally {
			stop();
			await store.dispose();
		}
	});

	it.each(lists)(
		'keeps a rename from the feed when an earlier write returns $name',
		async ({ read }) => {
			const server = createServer();
			let release!: () => void;
			const { store } = setup(async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.kind === 'write') await new Promise<void>((resolve) => (release = resolve));
				return reply;
			});
			const list = await observed(read(store));
			const writing = store.write(setDone, { id: 'a', done: true });
			await vi.waitFor(() => expect(release).toBeDefined());
			server.rows[0].title = 'Atoll';
			receive(store, [{ put: Todo, value: { ...server.rows[0] } }]);
			expect(list()[0]!.title).toBe('Atoll');
			release();
			await writing;
			await settle();
			expect(list()[0]).toEqual(server.rows[0]);
		},
	);

	it.each(lists)(
		'does not resurrect a row removed before the first reply containing it reaches $name',
		async ({ read }) => {
			const server = createServer();
			let release!: () => void;
			const { store } = setup(async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.kind === 'write') await new Promise<void>((resolve) => (release = resolve));
				return reply;
			});
			const list = await observed(read(store));
			const add = write({ name: addTodo.name, input: addTodo.input, invalidates: ['todo'] });
			const writing = store.write(add, { title: 'New row' });
			await vi.waitFor(() => expect(release).toBeDefined());
			const removed = server.rows.pop()!;
			receive(store, [{ remove: Todo, id: removed.id }]);
			expect(list()).toEqual(server.rows);
			release();
			await writing;
			await settle();
			expect(list()).toEqual(server.rows);
		},
	);

	it('shows a changed record in every read that holds it, with no request', async () => {
		const { server, store, connections } = setup();
		const list = await observed(store.read(todos, undefined));
		const first = await observed(store.read(firstTodo, undefined));
		const page = await observed(store.read(todoPages, undefined));
		stops.push(listen(store, changes).subscribe(() => {}));
		const loads = server.log.length;

		connections[0]!.send({ event: { kind: 'put', todo: { id: 'a', title: 'Atoll', done: true } } });
		await vi.waitFor(() => expect(list()).toEqual([{ id: 'a', title: 'Atoll', done: true }]));
		expect(first()).toEqual({ todo: { id: 'a', title: 'Atoll', done: true } });
		expect(page()).toEqual([{ id: 'a', title: 'Atoll', done: true }]);

		// An app's own subscription applies the same changes.
		receive(store, [{ put: Todo, value: { id: 'a', title: 'Lagoon', done: true } }]);
		expect(first()).toEqual({ todo: { id: 'a', title: 'Lagoon', done: true } });
		expect(server.log.length).toBe(loads);
	});

	it("puts a new record into a view's window and takes a removed one out of every list", async () => {
		const { server, store, connections } = setup();
		const list = await observed(store.read(todos, undefined));
		const page = await observed(store.read(todoPages, undefined));
		stops.push(listen(store, changes).subscribe(() => {}));
		const loads = server.log.length;

		connections[0]!.send({
			event: { kind: 'put', todo: { id: 'b', title: 'Amber', done: false } },
		});
		await vi.waitFor(() => expect(page().map((todo) => todo.title)).toEqual(['Amber', 'Tides']));

		connections[0]!.send({ event: { kind: 'remove', id: 'a' } });
		await vi.waitFor(() => expect(page().map((todo) => todo.title)).toEqual(['Amber']));
		expect(list()).toEqual([]);
		expect(server.log.length).toBe(loads);
	});

	it.each([1, 2])(
		'keeps a valid stale list when a removal violates its minimum size %i',
		async (minimum) => {
			const initial = Array.from({ length: minimum }, (_, index) => ({
				id: String(index),
				title: 'Initial',
				done: false,
			}));
			const latest = initial.map((row) => ({ ...row, id: 'new-' + row.id }));
			const list = read({
				name: 'todos.minimum',
				output: schema<TodoItem[]>(
					(value) => Array.isArray(value) && value.length >= minimum && value.every(isTodo),
				),
				entities: (rows) => Todo.from(rows),
				fresh: 60_000,
			});
			const store = createDataStore({ transport: async () => ({ ok: true, value: latest }) });
			const handle = store.read(list);
			await store.publish(list, undefined, initial);

			receive(store, [{ remove: Todo, id: initial[0]!.id }]);
			expect(handle.getSnapshot()).toMatchObject({ value: initial, stale: true });

			await handle.refresh();
			expect(handle.getSnapshot()).toMatchObject({ value: latest, stale: false });
			await store.dispose();
		},
	);

	it('reloads rather than exposing an unchecked removal with an async output schema', async () => {
		const initial = [{ id: 'a', title: 'Initial', done: false }];
		const latest = [{ id: 'b', title: 'Replacement', done: false }];
		const list = read({
			name: 'todos.asyncMinimum',
			output: {
				'~standard': {
					version: 1,
					vendor: 'test',
					async validate(value) {
						if (!Array.isArray(value) || value.length === 0 || !value.every(isTodo))
							throw new Error('Expected at least one todo');
						return { value: value as TodoItem[] };
					},
				},
			},
			entities: (rows: TodoItem[]) => Todo.from(rows),
			fresh: 60_000,
		});
		const store = createDataStore({ transport: async () => ({ ok: true, value: latest }) });
		const handle = store.read(list);
		await store.publish(list, undefined, initial);

		receive(store, [{ remove: Todo, id: 'a' }]);
		expect(handle.getSnapshot()).toMatchObject({ value: initial, stale: true });
		await handle.refresh();
		expect(handle.getSnapshot()).toMatchObject({ value: latest, stale: false });
		await store.dispose();
	});

	it('reloads when a removal would need to transform a confirmed read again', async () => {
		const rows = [
			{ id: 'a', title: 'Initial', done: false },
			{ id: 'b', title: 'Remaining', done: false },
		];
		const initial = { rows, count: 2 };
		const latest = { rows: rows.slice(1), count: 1 };
		const list = read({
			name: 'todos.summary',
			output: {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate(value) {
						const input = value as typeof initial;
						return { value: { ...input, count: input.rows.length } };
					},
				},
			},
			entities: (value) => Todo.from(value.rows),
			fresh: 60_000,
		});
		const store = createDataStore({ transport: async () => ({ ok: true, value: latest }) });
		const handle = store.read(list);
		await store.publish(list, undefined, initial);

		receive(store, [{ remove: Todo, id: 'a' }]);
		expect(handle.getSnapshot()).toMatchObject({ value: initial, stale: true });
		await handle.refresh();
		expect(handle.getSnapshot()).toMatchObject({ value: latest, stale: false });
		await store.dispose();
	});

	it('a valid removal keeps its remaining row when the schema returns an equivalent clone', async () => {
		const initial = [
			{ id: 'a', title: 'Initial', done: false },
			{ id: 'b', title: 'Remaining', done: false },
		];
		const list = read({
			name: 'todos.cloned',
			output: {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate(value) {
						return { value: (value as TodoItem[]).map((row) => ({ ...row })) };
					},
				},
			},
			entities: (rows) => Todo.from(rows),
			fresh: 60_000,
		});
		const transport = vi.fn<Transport>(async () => ({ ok: true, value: initial.slice(1) }));
		const store = createDataStore({ transport });
		const handle = store.read(list);
		await store.publish(list, undefined, initial);
		const remaining = handle.getSnapshot().value![1];

		receive(store, [{ remove: Todo, id: 'a' }]);
		expect(handle.getSnapshot()).toMatchObject({ value: [remaining], stale: false });
		expect(handle.getSnapshot().value![0]).toBe(remaining);
		expect(transport).not.toHaveBeenCalled();
		await store.dispose();
	});

	it.each([1, 2])(
		'keeps rows an in-place validator changes while checking a removal (minimum %i)',
		async (minimum) => {
			const initial = [
				{ id: 'a', title: 'Initial', done: false },
				{ id: 'b', title: 'Remaining', done: false },
			];
			let checking = false;
			const list = read({
				name: 'todos.inPlace',
				output: schema<TodoItem[]>((value) => {
					const rows = value as TodoItem[];
					if (checking) for (const row of rows) row.title += ' (checked)';
					return rows.length >= minimum;
				}),
				entities: (rows) => Todo.from(rows),
				fresh: 60_000,
			});
			const store = createDataStore({ transport: async () => ({ ok: true, value: initial }) });
			const handle = store.read(list);
			await store.publish(list, undefined, structuredClone(initial));

			checking = true;
			receive(store, [{ remove: Todo, id: 'a' }]);
			// The check changed what it was given, so the held list stays until it reloads.
			expect(handle.getSnapshot()).toMatchObject({ value: initial, stale: true });
			await store.dispose();
		},
	);

	it('stops editing held reads when validating a removal retires the store', async () => {
		const initial = [
			{ id: 'a', title: 'Initial', done: false },
			{ id: 'b', title: 'Remaining', done: false },
		];
		let duringEdit: (() => void) | undefined;
		const checked = read({
			name: 'todos.retiring',
			output: schema<TodoItem[]>((value) => {
				duringEdit?.();
				return Array.isArray(value);
			}),
			entities: (rows) => Todo.from(rows),
			fresh: 60_000,
		});
		const { store } = setup();
		await store.publish(checked, undefined, initial);
		await store.publish(todos, undefined, initial);
		const later = store.read(todos);
		const seen = vi.fn();
		later.subscribe(seen, { fetch: false });
		duringEdit = () => void store.retire();

		receive(store, [{ remove: Todo, id: 'a' }]);
		// Retirement notifies once. An edit after it would notify again.
		expect(seen).toHaveBeenCalledTimes(1);
		expect(later.getSnapshot().status).toBe('pending');
	});

	it('stops applying a frame when validating its first removal retires the store', async () => {
		const list = read({
			name: 'todos.retiringFrame',
			output: schema<TodoItem[]>((value) => {
				duringEdit?.();
				return Array.isArray(value);
			}),
			entities: (rows) => Todo.from(rows),
			fresh: 60_000,
		});
		let duringEdit: (() => void) | undefined;
		const { store, server } = setup();
		const row = { id: 'a', title: 'Initial', done: false };
		await store.publish(list, undefined, [row, { ...row, id: 'b' }]);
		const handle = store.read(list);
		handle.subscribe(() => {}, { fetch: false });
		server.log.length = 0;
		const checks = vi.fn(() => void store.retire());
		duringEdit = checks;
		const id = vi.fn(() => 'b');
		receive(store, [
			{ remove: Todo, id: 'a' },
			{
				remove: Todo,
				get id() {
					return id();
				},
			},
		]);
		expect(checks).toHaveBeenCalledTimes(1);
		expect(id).not.toHaveBeenCalled();
		expect(handle.getSnapshot().status).toBe('pending');
	});

	it('does not overwrite a newer replacement made during removal validation', async () => {
		const initial = [
			{ id: 'a', title: 'Initial', done: false },
			{ id: 'b', title: 'Remaining', done: false },
		];
		const latest = [{ id: 'c', title: 'Replacement', done: false }];
		let duringEdit: (() => void) | undefined;
		const list = read({
			name: 'todos.reentrantRemoval',
			output: {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate(value) {
						const replace = duringEdit;
						duringEdit = undefined;
						replace?.();
						return { value: value as TodoItem[] };
					},
				},
			},
			entities: (rows) => Todo.from(rows),
			fresh: 60_000,
		});
		const store = createDataStore({ transport: async () => ({ ok: true, value: latest }) });
		const handle = store.read(list);
		await store.publish(list, undefined, initial);
		duringEdit = () => receive(store, [{ read: list, value: latest }]);

		receive(store, [{ remove: Todo, id: 'a' }]);
		expect(handle.getSnapshot()).toMatchObject({ value: latest, stale: false });
		await store.dispose();
	});

	it('reloads a window lower in a view when a new record lands above it', async () => {
		const { server, store, connections } = setup();
		server.rows.splice(
			0,
			1,
			...Array.from({ length: 30 }, (_, at) => ({
				id: `r${at}`,
				title: `r${String(at).padStart(2, '0')}`,
				done: false,
			})),
		);
		const page = await observed(store.read(todoPages, { offset: 24, limit: 2 }));
		stops.push(listen(store, changes).subscribe(() => {}));
		expect(page().map((todo) => todo.title)).toEqual(['r24', 'r25']);

		const added = { id: 'n', title: 'a new first', done: false };
		server.rows.push(added);
		connections[0]!.send({ event: { kind: 'put', todo: added } });
		await vi.waitFor(() => expect(page().map((todo) => todo.title)).toEqual(['r23', 'r24']));
	});

	it('reloads a read whose load in flight the server answered before a removal', async () => {
		const server = createServer();
		let hold: Promise<void> | null = null;
		const { store, connections } = setup(async (request, signal) => {
			const reply = await server.transport(request, signal);
			await hold;
			return reply;
		});
		const handle = store.read(todos, undefined);
		const list = await observed(handle);
		stops.push(listen(store, changes).subscribe(() => {}));

		let release!: () => void;
		hold = new Promise((resolve) => (release = resolve));
		void handle.refresh();
		await vi.waitFor(() => expect(server.log.filter((entry) => entry === 'list')).toHaveLength(2));
		// The server removes the record after answering that reload, and reports it.
		server.rows.splice(0, 1);
		connections[0]!.send({ event: { kind: 'remove', id: 'a' } });
		await vi.waitFor(() => expect(server.log.filter((entry) => entry === 'list')).toHaveLength(3));
		hold = null;
		release();
		await vi.waitFor(() => expect(list()).toEqual([]));
		await settle();
		expect(list()).toEqual([]);
	});

	it("replaces a read's value it holds, and keeps none it does not", async () => {
		const count = read({
			name: 'todos.count',
			input: schema<{ done: boolean }>((value) => typeof value?.done === 'boolean'),
			output: schema<number>((value) => typeof value === 'number'),
		});
		const counted = feed({
			name: 'todos.counted',
			event: schema<{ open: number; done: number }>(() => true),
			changes: (event) => [
				{ read: count, input: { done: false }, value: event.open },
				{ read: count, input: { done: true }, value: event.done },
			],
			covers: [],
		});
		const requests: string[] = [];
		const { store, connections } = setup(async (request) => {
			requests.push(request.name);
			return { ok: true, value: 1 };
		});
		const open = await observed(store.read(count, { done: false }));
		stops.push(listen(store, counted).subscribe(() => {}));

		connections[0]!.send({ event: { open: 4, done: 2 } });
		await vi.waitFor(() => expect(open()).toBe(4));
		expect(requests).toEqual(['todos.count']);
		// The store never held the other count, so the event left nothing for it.
		expect(store.read(count, { done: true }).getSnapshot().status).toBe('pending');
	});

	it('leaves a read the store forgot pending when its record changes', async () => {
		const { server, store } = setup();
		const handle = store.read(firstTodo, undefined);
		await observed(handle);
		const list = await observed(store.read(todos, undefined));
		const loads = server.log.length;

		await store.forget(firstTodo, undefined);
		receive(store, [{ put: Todo, value: { id: 'a', title: 'Atoll', done: true } }]);

		// The change reaches the read that still holds the record, and only it.
		expect(list()).toEqual([{ id: 'a', title: 'Atoll', done: true }]);
		expect(handle.getSnapshot().status).toBe('pending');
		expect(server.log.length).toBe(loads);
	});

	it('shows a change to the record a reload put in place of another', async () => {
		const { server, store } = setup();
		const list = await observed(store.read(todos, undefined));
		const first = await observed(store.read(firstTodo, undefined));

		server.rows[0] = { id: 'b', title: 'Brine', done: false };
		await Promise.all([
			store.read(todos, undefined).refresh(),
			store.read(firstTodo, undefined).refresh(),
		]);
		receive(store, [{ put: Todo, value: { id: 'b', title: 'Basalt', done: true } }]);

		expect(list()).toEqual([{ id: 'b', title: 'Basalt', done: true }]);
		expect(first()).toEqual({ todo: { id: 'b', title: 'Basalt', done: true } });
	});

	it('reaches every read of a record, and not one the store forgot', async () => {
		const one = read({
			name: 'todos.one',
			input: schema<{ id: string }>((value) => typeof value?.id === 'string'),
			output: schema<TodoItem>(isTodo),
			entities: (todo) => Todo.from(todo),
		});
		const rows = {
			a: { id: 'a', title: 'Tides', done: false },
			b: { id: 'b', title: 'Brine', done: false },
		};
		const { store } = setup(async (request) => ({
			ok: true,
			value:
				request.name === todos.name
					? [rows.a]
					: request.name === firstTodo.name
						? { todo: rows.a }
						: rows[(request.input as { id: 'a' | 'b' }).id],
		}));
		const list = await observed(store.read(todos, undefined));
		const first = await observed(store.read(firstTodo, undefined));
		const a = await observed(store.read(one, { id: 'a' }));
		const b = store.read(one, { id: 'b' });
		await observed(b);

		const atoll = { id: 'a', title: 'Atoll', done: true };
		receive(store, [{ put: Todo, value: atoll }]);
		expect([list(), first(), a()]).toEqual([[atoll], { todo: atoll }, atoll]);

		await store.forget(one, { id: 'b' });
		receive(store, [{ put: Todo, value: { id: 'b', title: 'Basalt', done: true } }]);
		expect(b.getSnapshot().status).toBe('pending');
	});

	it('applies an event once when its ID arrives again', async () => {
		const { store, connections } = setup();
		const list = await observed(store.read(todos, undefined));
		stops.push(listen(store, changes).subscribe(() => {}));

		const renamed = (title: string) => ({ kind: 'put', todo: { id: 'a', title, done: false } });
		connections[0]!.send({ id: 'e1', event: renamed('Atoll') });
		connections[0]!.send({ id: 'e1', event: renamed('Duplicate') });
		connections[0]!.send({ id: 'e2', event: renamed('Lagoon') });
		await vi.waitFor(() => expect(list()[0]!.title).toBe('Lagoon'));
		connections[0]!.send({ id: 'e1', event: renamed('Duplicate') });
		await settle();
		expect(list()[0]!.title).toBe('Lagoon');
	});

	it('reloads what it covers after a gap, or an event it cannot read', async () => {
		const { server, store, connections } = setup();
		const list = await observed(store.read(todos, undefined));
		stops.push(listen(store, changes).subscribe(() => {}));
		const reloads = () => server.log.filter((entry) => entry === 'list').length;

		server.rows[0]!.title = 'Atoll';
		connections[0]!.send({ gap: true });
		await vi.waitFor(() => expect(list()[0]!.title).toBe('Atoll'));
		expect(reloads()).toBe(2);

		server.rows[0]!.title = 'Lagoon';
		connections[0]!.send({ event: { kind: 'put', todo: { id: 'a', title: '', done: false } } });
		await vi.waitFor(() => expect(list()[0]!.title).toBe('Lagoon'));
		expect(reloads()).toBe(3);
	});

	it("reloads tagged reads an event's change does not carry", async () => {
		const { server, store, connections } = setup();
		const list = await observed(store.read(todos, undefined));
		stops.push(listen(store, changes).subscribe(() => {}));

		server.rows.push({ id: 'b', title: 'Kelp', done: false });
		connections[0]!.send({ event: { kind: 'added' } });
		await vi.waitFor(() => expect(list().map((todo) => todo.id)).toEqual(['a', 'b']));
	});

	it('resumes from its cursor, and reloads after a connection that had none comes back', async () => {
		const { server, store, connections } = setup();
		const list = await observed(store.read(todos, undefined));
		const handle = listen(store, changes);
		stops.push(handle.subscribe(() => {}));
		expect(handle.getSnapshot().status).toBe('connecting');
		expect(connections[0]!.request.cursor).toBeNull();

		connections[0]!.send({ cursor: 'c1' });
		await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('live'));
		const reloads = server.log.length;
		// A clean end reconnects at once, from the cursor, and nothing reloads.
		connections[0]!.end();
		await vi.waitFor(() => expect(connections).toHaveLength(2));
		expect(connections[1]!.request.cursor).toBe('c1');
		connections[1]!.send({ event: { kind: 'remove', id: 'a' } });
		await vi.waitFor(() => expect(list()).toEqual([]));
		expect(server.log.length).toBe(reloads);

		// Without a cursor, a connection that comes back may have missed events.
		const live = setup();
		const shown = await observed(live.store.read(todos, undefined));
		stops.push(listen(live.store, changes).subscribe(() => {}));
		live.connections[0]!.send({ event: { kind: 'added' } });
		await vi.waitFor(() =>
			expect(live.server.log.filter((entry) => entry === 'list')).toHaveLength(2),
		);
		live.server.rows[0]!.title = 'Atoll';
		live.connections[0]!.end();
		await vi.waitFor(() => expect(live.connections).toHaveLength(2));
		live.connections[1]!.send({ id: 'hello' });
		await vi.waitFor(() => expect(shown()[0]!.title).toBe('Atoll'));
	});

	it.each(['ends', 'fails', 'loses its last observer'])(
		'refreshes a quiet feed when its first connection %s before opening',
		async (mode) => {
			const { store, connections, server } = setup();
			const list = await observed(store.read(todos, undefined));
			const handle = listen(store, changes);
			const stop = handle.subscribe(() => {});
			if (mode === 'loses its last observer') {
				stop();
				stops.push(handle.subscribe(() => {}));
			} else {
				stops.push(stop);
				vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
				try {
					connections[0]!.end(mode === 'fails' ? new Error('offline') : undefined);
					await vi.advanceTimersByTimeAsync(1000);
				} finally {
					vi.useRealTimers();
				}
			}
			server.rows[0]!.title = 'Atoll';
			connections[1]!.send({});
			await vi.waitFor(() => expect(list()[0]!.title).toBe('Atoll'));
		},
	);

	it('shares one connection, and closes it when the last observer leaves', async () => {
		const { store, connections } = setup();
		const handle = listen(store, changes);
		expect(listen(store, changes)).toBe(handle);
		const stopFirst = handle.subscribe(() => {});
		const stopSecond = handle.subscribe(() => {});
		expect(connections).toHaveLength(1);

		connections[0]!.send({ cursor: 'c1' });
		await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('live'));
		stopFirst();
		expect(connections[0]!.signal.aborted).toBe(false);
		stopSecond();
		expect(connections[0]!.signal.aborted).toBe(true);

		stops.push(handle.subscribe(() => {}));
		expect(connections).toHaveLength(2);
		expect(connections[1]!.request.cursor).toBe('c1');
	});

	it('ignores a gap after the last observer leaves while being told the stream is live', async () => {
		const { store, connections, server } = setup();
		await observed(store.read(todos, undefined));
		const handle = listen(store, changes);
		const leave = handle.subscribe(() => {
			if (handle.getSnapshot().status === 'live') leave();
		});
		connections[0]!.send({ gap: true, cursor: 'discarded' });
		await vi.waitFor(() => expect(connections[0]!.signal.aborted).toBe(true));
		const finish = handle.subscribe(() => {});
		expect(connections[1]!.request.cursor).toBeNull();
		expect(server.log).toEqual(['list']);
		finish();
	});

	it('refreshes a cursorless reconnect even if the last observer leaves on its opening gap', async () => {
		const { store, connections, server } = setup();
		const list = await observed(store.read(todos, undefined));
		const handle = listen(store, changes);
		const stop = handle.subscribe(() => {});
		connections[0]!.send({});
		await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('live'));
		stop();

		server.rows[0]!.title = 'Atoll';
		const leave = handle.subscribe(() => {
			if (handle.getSnapshot().status === 'live') leave();
		});
		connections[1]!.send({ gap: true });
		await vi.waitFor(() => expect(list()[0]!.title).toBe('Atoll'));
		expect(connections[1]!.signal.aborted).toBe(true);
	});

	it('ignores a frame whose validation finishes after its connection was replaced', async () => {
		const { store, connections } = setup();
		const title = read({ name: 'title', output: schema<string>((v) => typeof v === 'string') });
		await store.publish(title, undefined, 'initial');
		let release!: () => void;
		const stream = feed({
			name: 'titles',
			event: {
				'~standard': {
					version: 1,
					vendor: 'test',
					async validate(value) {
						if (value === 'old') await new Promise<void>((resolve) => (release = resolve));
						return { value: String(value) };
					},
				},
			},
			changes: (value) => ({ read: title, value }),
			covers: [],
		});
		const state = store.read(title, undefined);
		const handle = listen(store, stream);
		const leave = handle.subscribe(() => {});
		connections[0]!.send({ event: 'old', cursor: 'one' });
		await vi.waitFor(() => expect(release).toBeTypeOf('function'));
		leave();
		const leaveAgain = handle.subscribe(() => {});
		connections[1]!.send({ event: 'new', cursor: 'two' });
		await vi.waitFor(() => expect(state.getSnapshot().value).toBe('new'));
		release();
		await settle();
		expect(state.getSnapshot().value).toBe('new');
		leaveAgain();
		stops.push(handle.subscribe(() => {}));
		expect(connections[2]!.request.cursor).toBe('two');
	});

	it('keeps feeds with other parameters apart, each in its own order', async () => {
		const room = feed({
			name: 'room',
			params: schema<{ room: string }>((value) => typeof value?.room === 'string'),
			event: schema<{ title: string }>((value) => typeof value?.title === 'string'),
			changes: (event, params) => ({
				put: Todo,
				value: { id: params.room, title: event.title, done: false },
			}),
			covers: [],
		});
		const { store, connections } = setup();
		const list = await observed(store.read(todos, undefined));
		stops.push(listen(store, room, { room: 'a' }).subscribe(() => {}));
		stops.push(listen(store, room, { room: 'b' }).subscribe(() => {}));
		expect(connections.map((connection) => connection.request.params)).toEqual([
			{ room: 'a' },
			{ room: 'b' },
		]);

		connections[0]!.send({ event: { title: 'One' } });
		connections[1]!.send({ event: { title: 'Elsewhere' } });
		connections[0]!.send({ event: { title: 'Two' } });
		await vi.waitFor(() => expect(list()[0]!.title).toBe('Two'));
	});

	it('reports a failed connection, and closes its connection when the store retires', async () => {
		const { store, connections } = setup();
		const handle = listen(store, changes);
		stops.push(handle.subscribe(() => {}));
		const error = new Error('offline');
		connections[0]!.end(error);
		await vi.waitFor(() => expect(handle.getSnapshot()).toEqual({ status: 'offline', error }));

		const other = setup();
		stops.push(listen(other.store, changes).subscribe(() => {}));
		void other.store.retire();
		expect(other.connections[0]!.signal.aborted).toBe(true);
	});
});

/**
 * A WebSocket class whose sockets connect in memory to `server.accept`, as a
 * host's upgrade handler would, for a page on `origin`.
 */
function sockets(server: DataServer, origin: string, viewer: string) {
	const closed: number[] = [];
	class MemorySocket extends EventTarget {
		readonly peer: FeedSocket;
		constructor(url: string | URL) {
			super();
			const listeners = {
				message: [] as Array<(event: { data: unknown }) => void>,
				close: [] as Array<() => void>,
			};
			let open = true;
			const finish = (code: number) => {
				if (!open) return;
				open = false;
				closed.push(code);
				for (const listener of listeners.close) listener();
				// As in a browser, a completed close handshake is clean whatever its code.
				const event = Object.assign(new Event('close'), { code, wasClean: true });
				queueMicrotask(() => this.dispatchEvent(event));
			};
			this.peer = {
				send: (data) =>
					queueMicrotask(
						() => open && this.dispatchEvent(Object.assign(new Event('message'), { data })),
					),
				close: (code = 1000) => finish(code),
				addEventListener: (type: 'message' | 'close', listener: any) =>
					listeners[type].push(listener),
			};
			this.close = (code = 1000) => finish(code);
			this.send = (data: string) =>
				queueMicrotask(() => {
					for (const listener of listeners.message) listener({ data });
				});
			// The upgrade request, over HTTPS as the host receives it.
			const request = new Request(String(url).replace(/^wss:/, 'https:'), { headers: { origin } });
			// The handshake completes, and the page sees `open`, before the server reads the upgrade.
			queueMicrotask(() => {
				this.dispatchEvent(new Event('open'));
				server.accept(this.peer, request, { viewer });
			});
		}
		close: (code?: number) => void;
		send: (data: string) => void;
	}
	return { WebSocket: MemorySocket as unknown as typeof WebSocket, closed };
}

describe('feed presets', () => {
	it.each(['server call', 'custom socket'])(
		'refreshes on a quiet reconnect only once the %s subscription is active',
		async (mode) => {
			const server = createServer();
			const disconnect = Promise.withResolvers<void>();
			const subscribed = Promise.withResolvers<void>();
			let connections = 0;
			const handler = createDataHandler({}, (handle) => [
				handle(todoChanges, async function* (_, { signal }) {
					if (++connections === 1) {
						yield {};
						await disconnect.promise;
						return;
					}
					await subscribed.promise;
					yield {};
					if (!signal.aborted)
						await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
				}),
			]);
			const request = new Request('https://app.test/feeds');
			const store = createDataStore({
				transport: server.transport,
				listen:
					mode === 'server call'
						? serverListener((text, options) =>
								handler.listen(text, { request, signal: options!.signal!, viewer: 'ada' }),
							)
						: webSocketListener('wss://app.test/feeds', {
								WebSocket: sockets(handler, 'https://app.test', 'ada').WebSocket,
								encode: (request) => devalue.stringify(request),
								decode: (text) => devalue.parse(String(text)),
							}),
			});
			const list = await observed(store.read(todos, undefined));
			const handle = listen(store, todoChanges);
			stops.push(
				handle.subscribe(() => {}),
				disconnect.resolve,
				subscribed.resolve,
			);
			await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('live'));
			expect(server.log).toEqual(['list']);
			disconnect.resolve();
			await vi.waitFor(() => expect(connections).toBe(2));

			// An edit after the connection opens but before the source subscribes produces no event.
			server.rows[0]!.title = 'Atoll';
			subscribed.resolve();
			await vi.waitFor(() => expect(list()[0]!.title).toBe('Atoll'));
		},
	);

	function feedServer() {
		const heard: Array<{ viewer: string; signal: AbortSignal }> = [];
		let push: (todo: TodoItem) => void = () => {};
		const handler = createDataHandler(
			{ context: (_request, caller) => ({ viewer: String(caller?.viewer) }) },
			(handle) => [
				handle(todos, () => [{ id: 'a', title: 'Tides', done: false }]),
				handle(todoChanges, async function* (_, { viewer, signal }) {
					heard.push({ viewer, signal });
					const next = () =>
						new Promise<TodoItem | null>((resolve) => {
							push = resolve;
							signal.addEventListener('abort', () => resolve(null), { once: true });
						});
					let pending = next();
					yield {};
					while (!signal.aborted) {
						const todo = await pending;
						if (!todo) return;
						pending = next();
						yield { event: todo };
					}
				}),
			],
		);
		return { handler, heard, push: (todo: TodoItem) => push(todo) };
	}

	it('streams a feed over a WebSocket, for the viewer the host authenticated, until the store stops', async () => {
		const { handler, heard, push } = feedServer();
		const { WebSocket, closed } = sockets(handler, 'https://app.test', 'ada');
		const store = createDataStore({
			transport: handler.transport(new Request('https://app.test/')),
			listen: webSocketListener('wss://app.test/feeds', { WebSocket }),
		});
		const list = await observed(store.read(todos, undefined));
		const handle = listen(store, todoChanges);
		const stop = handle.subscribe(() => {});
		await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('live'));
		await vi.waitFor(() => expect(heard).toHaveLength(1));
		expect(heard[0]!.viewer).toBe('ada');

		push({ id: 'a', title: 'Atoll', done: false });
		await vi.waitFor(() => expect(list()[0]!.title).toBe('Atoll'));

		stop();
		await vi.waitFor(() => expect(heard[0]!.signal.aborted).toBe(true));
		expect(closed).toEqual([1000]);
	});

	it('refuses a socket opened from another origin', async () => {
		const { handler, heard } = feedServer();
		const { WebSocket, closed } = sockets(handler, 'https://evil.test', 'ada');
		const store = createDataStore({
			transport: handler.transport(new Request('https://app.test/')),
			listen: webSocketListener('wss://app.test/feeds', { WebSocket }),
		});
		const handle = listen(store, todoChanges);
		stops.push(handle.subscribe(() => {}));
		await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('offline'));
		expect(closed[0]).toBe(1008);
		expect(heard).toEqual([]);
		// It waits before trying again rather than reconnecting at once.
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(closed).toEqual([1008]);
	});

	it("resumes the page's feed from before the server render read its values", async () => {
		const rows: TodoItem[] = [{ id: 'a', title: 'Tides', done: false }];
		const events: TodoItem[] = [];
		const order: string[] = [];
		let wake = () => {};
		const handler = createDataHandler({}, (handle) => [
			handle(todos, () => {
				order.push('read');
				return rows.map((row) => ({ ...row }));
			}),
			handle(todoChanges, async function* (_, { cursor, signal }) {
				let seen = cursor === null ? events.length : Number(cursor);
				if (cursor === null) {
					// A slow position: the render's first read still waits for it.
					await new Promise((resolve) => setTimeout(resolve, 20));
					order.push('position');
				}
				yield { cursor: String(seen) };
				while (!signal.aborted) {
					while (seen < events.length) {
						const event = events[seen++]!;
						yield { event, cursor: String(seen) };
					}
					await new Promise<void>((resolve) => {
						wake = resolve;
						signal.addEventListener('abort', () => resolve(), { once: true });
					});
				}
			}),
		]);
		const page = new Request('https://app.test/');
		const rendering = createDataStore({ transport: handler.transport(page), feeds: [todoChanges] });
		await rendering.prefetch(todos, undefined);
		// The position is taken first, so no change can fall between it and the value.
		expect(order).toEqual(['position', 'read']);
		const seed = rendering.dehydrate();
		// A browser from the previous release must be able to resume this page.
		expect(new Map(devalue.parse(seed).cursors).get(todoChanges.name + '\nundefined')).toBe('0');
		void rendering.retire();

		// Renamed after the server read it, before the browser connects.
		rows[0] = { id: 'a', title: 'Atoll', done: false };
		events.push(rows[0]);
		wake();

		const { WebSocket } = sockets(handler, 'https://app.test', 'ada');
		const store = createDataStore({
			transport: handler.transport(page),
			seed,
			listen: webSocketListener('wss://app.test/feeds', { WebSocket }),
		});
		const list = await observed(store.read(todos, undefined));
		expect(list()[0]!.title).toBe('Tides');
		stops.push(listen(store, todoChanges).subscribe(() => {}));
		await vi.waitFor(() => expect(list()[0]!.title).toBe('Atoll'));
		expect(order).toEqual(['position', 'read']);
	});

	it('skips a queued position request when the render retires before dispatch', async () => {
		const transport = vi.fn<Transport>();
		const store = createDataStore({ transport, feeds: [todoChanges] });
		await store.retire();
		expect(transport).not.toHaveBeenCalled();
	});

	it('resumes a feed from the cursor seeded by an older server', async () => {
		const { listener, connections } = scripted();
		const store = createDataStore({
			listen: listener,
			transport: createServer().transport,
			seed: devalue.stringify({
				reads: [],
				cursors: [[todoChanges.name + '\nundefined', 'before-render']],
			}),
		});
		stops.push(listen(store, todoChanges).subscribe(() => {}));
		await vi.waitFor(() => expect(connections[0]?.request.cursor).toBe('before-render'));
	});

	it("stops a server render's position request when its store retires", async () => {
		let signal: AbortSignal | undefined;
		const store = createDataStore({
			transport: (request, given) => {
				signal = given;
				return new Promise(() => {});
			},
			feeds: [todoChanges],
		});
		await vi.waitFor(() => expect(signal).toBeDefined());
		expect(signal!.aborted).toBe(false);
		void store.retire();
		expect(signal!.aborted).toBe(true);
	});

	it("listens through the page's own broker, one subscription per topic, live once subscribed", async () => {
		const topics = new Map<string, Set<(message: unknown) => void>>();
		const broker = (topic: string, deliver: (message: unknown) => void) => {
			if (!topics.has(topic)) topics.set(topic, new Set());
			topics.get(topic)!.add(deliver);
			return () => topics.get(topic)!.delete(deliver);
		};
		const live = createDataStore({
			transport: async () => ({ ok: true, value: [{ id: 'a', title: 'Tides', done: false }] }),
			listen: pubSubListener(broker),
		});
		const list = await observed(live.read(todos, undefined));
		const handle = listen(live, todoChanges);
		const stop = handle.subscribe(() => {});
		await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('live'));
		expect(topics.get('todos.changes')!.size).toBe(1);

		for (const deliver of topics.get('todos.changes')!)
			deliver({ id: 'a', title: 'Atoll', done: false });
		await vi.waitFor(() => expect(list()[0]!.title).toBe('Atoll'));
		stop();
		await vi.waitFor(() => expect(topics.get('todos.changes')!.size).toBe(0));
	});
});
