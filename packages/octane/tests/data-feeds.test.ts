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
	feed,
	listen,
	pubSubListener,
	read,
	receive,
	serverListener,
	webSocketListener,
	write,
	type DataReply,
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
	it.each([todos, todoPages])(
		'keeps a rename from the feed when an earlier write returns $name',
		async (read) => {
			const server = createServer();
			let release!: () => void;
			const { store } = setup(async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.kind === 'write') await new Promise<void>((resolve) => (release = resolve));
				return reply;
			});
			const list = await observed(store.read(read, undefined));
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

	it.each([todos, todoPages])(
		'does not resurrect a row removed before the first reply containing it reaches $name',
		async (read) => {
			const server = createServer();
			let release!: () => void;
			const { store } = setup(async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.kind === 'write') await new Promise<void>((resolve) => (release = resolve));
				return reply;
			});
			const list = await observed(store.read(read, undefined));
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

	it.each(['incoming', 'cached', 'projection', 'fallback', 'offline'])(
		'keeps a refresh live when entity selection throws during replacement (%s)',
		async (mode) => {
			const refused = mode === 'incoming' ? 2 : 1;
			let reject = false;
			const count = read({
				name: 'todos.count',
				output: schema<number>(Number.isInteger),
				entities(value) {
					if (reject && value === refused) throw new Error('bad selection');
					return [];
				},
				fresh: Infinity,
			});
			const started = Promise.withResolvers<AbortSignal>();
			const reply = Promise.withResolvers<DataReply>();
			const closed = Promise.withResolvers<void>();
			const updates = feed({
				name: 'todos.counts',
				event: count.output,
				covers: [],
				changes(value) {
					reply.resolve(
						mode === 'offline' ? { ok: false, code: 'offline' } : { ok: true, value: 3 },
					);
					return { read: count, value };
				},
			});
			let loads = 0;
			const store = createDataStore({
				async transport(request, signal) {
					if (request.name === todoPages.name)
						return { ok: true, value: [{ id: 'a', title: 'one', done: false }] };
					if (++loads > 1) return { ok: true, value: 3 };
					started.resolve(signal);
					return reply.promise;
				},
				listen: serverListener(async function* () {
					yield devalue.stringify({ event: 4 });
					await closed.promise;
				}),
			});
			const handle = store.read(count);
			// A shared table makes the snapshot project the cached selection.
			if (mode === 'projection') await store.prefetch(todoPages, undefined);
			await store.publish(count, undefined, 1);
			const pending = handle.refresh();
			const signal = await started.promise;
			reject = true;
			expect(() => receive(store, [{ read: count, value: 2 }])).toThrow('bad selection');
			expect(signal.aborted).toBe(false);
			reject = mode !== 'incoming' && mode !== 'cached';
			if (mode === 'fallback' || mode === 'offline')
				stops.push(listen(store, updates).subscribe(() => {}));
			else reply.resolve({ ok: true, value: 3 });
			if (reject) {
				if (mode === 'offline') await pending;
				else await expect(pending).rejects.toThrow('bad selection');
				expect(handle.getSnapshot()).toMatchObject({
					value: 1,
					refreshing: false,
					error: expect.any(Error),
				});
				reject = false;
				await store.prefetch(count, undefined);
			} else await pending;
			expect(handle.getSnapshot()).toMatchObject({ value: 3, refreshing: false, stale: false });
			closed.resolve();
			await store.dispose();
		},
	);

	it('projects the cached value only once when a refresh fails offline', async () => {
		let calls: number | undefined;
		const count = read({
			name: 'todos.count',
			output: schema<number>(Number.isInteger),
			entities() {
				if (calls !== undefined && ++calls > 1) throw new Error('selected twice');
				return [];
			},
		});
		const { store } = setup(async (request) =>
			request.name === todoPages.name
				? { ok: true, value: [{ id: 'a', title: 'one', done: false }] }
				: { ok: false, code: 'offline' },
		);
		const handle = store.read(count);
		await store.publish(count, undefined, 1);
		await store.prefetch(todoPages, undefined);
		const pending = handle.refresh();
		calls = 0;
		await pending;
		expect(calls).toBe(1);
		expect(handle.getSnapshot()).toMatchObject({ refreshing: false, error: { code: 'offline' } });
		await store.dispose();
	});

	it('projects the confirmed rows once when a recheck discards its buffered fallback', async () => {
		const rows = (title: string) => [{ id: 'a', title, done: false }];
		let calls: number | undefined;
		let loads = 0;
		const list = read({
			name: 'todos.list',
			output: todos.output,
			entities(items) {
				if (calls !== undefined && items[0]?.title === 'reply' && ++calls === 2)
					void handle.refresh();
				return Todo.from(items);
			},
		});
		const first = Promise.withResolvers<DataReply>();
		const last = Promise.withResolvers<DataReply>();
		const recheck = Promise.withResolvers<void>();
		const buffered = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const updates = feed({
			name: 'updates',
			event: todos.output,
			covers: [],
			changes(value) {
				if (loads === 1) first.resolve({ ok: true, value: rows('reply') });
				else buffered.resolve();
				return { read: list, value };
			},
		});
		const store = createDataStore({
			async transport(request) {
				if (request.name === todoPages.name) return { ok: true, value: rows('initial') };
				if (++loads === 1) return first.promise;
				if (loads > 2) return { ok: true, value: rows('unexpected') };
				recheck.resolve();
				return last.promise;
			},
			listen: serverListener(async function* () {
				yield devalue.stringify({ event: rows('first') });
				await recheck.promise;
				yield devalue.stringify({ event: rows('second') });
				await closed.promise;
			}),
		});
		await store.prefetch(todoPages, undefined);
		const handle = store.read(list);
		const pending = handle.refresh();
		const stop = listen(store, updates).subscribe(() => {});
		await buffered.promise;
		calls = 0;
		last.resolve({ ok: false, code: 'offline' });
		await pending;
		expect(calls).toBe(1);
		expect(loads).toBe(2);
		expect(handle.getSnapshot()).toMatchObject({
			value: rows('reply'),
			error: { code: 'offline' },
		});
		stop();
		closed.resolve();
		await store.dispose();
	});

	it('keeps a shared row put during selection of a feed replacement', async () => {
		const rows = (title: string) => [{ id: 'a', title, done: false }];
		let edited = false;
		const list = read({
			name: 'todos.list',
			output: todos.output,
			entities(items) {
				if (!edited && items[0]?.title === 'outer') {
					edited = true;
					receive(store, [{ put: Todo, value: rows('inner')[0]! }]);
				}
				return Todo.from(items);
			},
		});
		const { store } = setup(async () => ({ ok: true, value: rows('initial') }));
		await store.prefetch(todoPages, undefined);
		await store.publish(list, undefined, rows('initial'));
		receive(store, [{ read: list, value: rows('outer') }]);
		expect(store.read(list).getSnapshot().value).toEqual(rows('inner'));
		expect(store.read(todoPages).getSnapshot().value).toEqual(rows('inner'));
		await store.dispose();
	});

	it('reuses the cached selection when a kept feed base is rewritten by a newer shared row', async () => {
		const rows = (title: string) => [{ id: 'a', title, done: false }];
		let pending: Promise<void> | undefined;
		let afterReceive = false;
		let innerSelections = 0;
		const list = read({
			name: 'todos.list',
			output: todos.output,
			entities(items) {
				if (items[0]?.title === 'outer') {
					receive(store, [{ put: Todo, value: rows('inner')[0]! }]);
					pending = handle.refresh();
				} else if (afterReceive && items[0]?.title === 'inner' && ++innerSelections < 5) {
					void handle.refresh();
				}
				return Todo.from(items);
			},
			fresh: Infinity,
		});
		const transport = vi
			.fn<Transport>()
			.mockResolvedValueOnce({ ok: true, value: rows('initial') })
			.mockResolvedValueOnce({ ok: true, value: rows('reply') });
		const { store } = setup(transport);
		await store.prefetch(todoPages, undefined);
		const handle = store.read(list);
		await store.publish(list, undefined, []);
		receive(store, [{ read: list, value: rows('outer') }]);
		afterReceive = true;
		await pending;
		expect(innerSelections).toBe(0);
		expect(transport).toHaveBeenCalledTimes(2);
		expect(handle.getSnapshot()).toMatchObject({
			value: rows('reply'),
			stale: false,
			refreshing: false,
		});
		await store.dispose();
	});

	it.each([
		{ priorRefresh: false, valid: false },
		{ priorRefresh: false, valid: true },
		{ priorRefresh: true, valid: false },
		{ priorRefresh: true, valid: true },
	])(
		'keeps a feed replacement when selection publishes the same read (priorRefresh: $priorRefresh, valid: $valid)',
		async ({ priorRefresh, valid }) => {
			let published: Promise<void> | undefined;
			let selectedFeed = 0;
			const count = read({
				name: 'todos.count',
				output: schema<number>(Number.isInteger),
				entities(value) {
					if (value === 2) {
						selectedFeed++;
						published ??= store.publish(count, undefined, (valid ? 3 : 'bad') as any);
					}
					return [];
				},
				fresh: Infinity,
			});
			const transport = vi.fn<Transport>(async () => ({ ok: false, code: 'offline' }));
			const { store } = setup(transport);
			const handle = store.read(count);
			await store.publish(count, undefined, 1);
			const pending = priorRefresh ? handle.refresh() : undefined;
			receive(store, [{ read: count, value: 2 }]);
			expect(handle.getSnapshot()).toMatchObject({ value: 2, stale: true, refreshing: true });
			if (valid) await published;
			else await expect(published).rejects.toThrow();
			await pending;
			expect(selectedFeed).toBe(1);
			expect(handle.getSnapshot()).toMatchObject({
				value: valid ? 3 : 2,
				stale: !valid,
				refreshing: false,
			});
			await store.dispose();
		},
	);

	it.each(['older put', 'queued put then list', 'queued reply', 'queued failure'])(
		'orders shared rows when selection starts a refresh (%s)',
		async (mode) => {
			const rows = (title: string) => [{ id: 'a', title, done: false }];
			let pending: Promise<void> | undefined;
			const list = read({
				name: 'todos.feed',
				output: todos.output,
				entities(items) {
					if (items[0]?.title === 'feed') pending ??= handle.refresh();
					return Todo.from(items);
				},
				fresh: Infinity,
			});
			const ready = Promise.withResolvers<(item: TodoItem) => void>();
			const reply = Promise.withResolvers<DataReply>();
			const replaced = Promise.withResolvers<void>();
			const edits = feed({
				name: 'edits',
				event: Todo.one,
				covers: [],
				changes(value) {
					if (value.title === 'feed') {
						replaced.resolve();
						return { read: list, value: [value] };
					}
					reply.resolve({ ok: false, code: 'offline' });
					return { put: Todo, value };
				},
			});
			let loads = 0;
			const store = createDataStore({
				async transport(request) {
					if (request.name === todoPages.name) return { ok: true, value: rows('initial') };
					if (++loads > 1 || mode === 'queued failure') return { ok: false, code: 'offline' };
					return mode === 'queued reply' ? { ok: true, value: rows('reply') } : reply.promise;
				},
				listen: pubSubListener((_, deliver) => {
					ready.resolve(deliver);
					return () => {};
				}),
			});
			await store.prefetch(todoPages, undefined);
			const page = store.read(todoPages, undefined);
			const handle = store.read(list);
			const stop = listen(store, edits).subscribe(() => {});
			const push = await ready.promise;
			if (mode === 'older put' || mode === 'queued put then list') push(rows('older')[0]!);
			else {
				store.read(todos);
				void handle.refresh();
				receive(store, [{ read: todos, value: rows('older') }]);
			}
			if (mode === 'queued put then list') {
				push(rows('feed')[0]!);
				await replaced.promise;
			} else receive(store, [{ read: list, value: rows('feed') }]);
			expect(page.getSnapshot().value).toEqual(rows('feed'));
			await pending;
			const expected = rows(mode === 'queued reply' ? 'reply' : 'feed');
			expect(loads).toBe(1);
			expect(handle.getSnapshot().value).toEqual(expected);
			expect(page.getSnapshot().value).toEqual(expected);
			stop();
			await store.dispose();
		},
	);

	it.each(['reply', 'offline', 'nested', 'later push', 'buffered'])(
		'keeps the latest update behind a refresh requested during selection (%s)',
		async (mode) => {
			const offline = mode !== 'reply';
			const number = schema<number>((value) => typeof value === 'number');
			const count = read({
				name: 'todos.count',
				output: number,
				entities(value) {
					if (value === 1 && mode === 'nested') replace();
					if (value === 2) void handle.refresh();
					return [];
				},
				fresh: Infinity,
			});
			const ready = Promise.withResolvers<(value: number) => void>();
			const reply = Promise.withResolvers<DataReply>();
			const updates = feed({
				name: 'todos.counts',
				event: number,
				covers: [],
				changes(value) {
					if (mode === 'nested') void handle.refresh();
					reply.resolve(offline ? { ok: false, code: 'offline' } : { ok: true, value: 3 });
					return { read: count, value };
				},
			});
			const closed = Promise.withResolvers<void>();
			const store = createDataStore({
				transport: () => reply.promise,
				listen:
					mode === 'buffered'
						? serverListener(async function* () {
								yield devalue.stringify({ event: 4 });
								await closed.promise;
							})
						: pubSubListener((_, deliver) => {
								ready.resolve(deliver);
								return () => {};
							}),
			});
			const handle = store.read(count);
			const replace = () => receive(store, [{ read: count, value: 2 }]);
			const stop = listen(store, updates).subscribe(() => {});
			const push = mode === 'buffered' ? undefined : await ready.promise;
			const pending = handle.refresh();
			const later = mode === 'buffered' || mode === 'later push';
			if (!later) push!(1);
			if (mode !== 'nested') replace();
			if (mode === 'later push') {
				push!(4);
				void handle.refresh();
			}
			await pending;
			expect(handle.getSnapshot()).toMatchObject({
				value: later ? 4 : offline ? 2 : 3,
				stale: offline,
				error: offline ? { code: 'offline' } : undefined,
			});
			stop();
			closed.resolve();
			await store.dispose();
		},
	);

	it.each(['reply', 'offline', 'publish', 'refresh'])(
		'does not select the same cached value again after refresh (%s)',
		async (mode) => {
			const offline = mode === 'offline';
			const refreshes: Promise<void>[] = [];
			let live = false;
			const count = read({
				name: 'todos.count',
				output: schema<number>((value) => typeof value === 'number'),
				entities(value) {
					if (live && value === 1 && refreshes.length < 3) refreshes.push(handle.refresh());
					return [];
				},
				fresh: Infinity,
			});
			const transport = vi
				.fn<Transport>()
				.mockResolvedValueOnce(offline ? { ok: false, code: 'offline' } : { ok: true, value: 3 })
				.mockResolvedValue({ ok: true, value: 3 });
			const { store } = setup(transport);
			const handle = store.read(count);
			await store.publish(count, undefined, 1);
			live = true;
			if (mode === 'refresh') await handle.refresh();
			else receive(store, [{ read: count, value: 2 }]);
			if (mode === 'publish') await store.publish(count, undefined, 3);
			expect(refreshes).toHaveLength(1);
			await Promise.all(refreshes);
			expect(transport).toHaveBeenCalledTimes(mode === 'publish' ? 0 : mode === 'refresh' ? 2 : 1);
			expect(handle.getSnapshot()).toMatchObject({
				value: offline ? 2 : 3,
				stale: offline,
				refreshing: false,
				error: offline ? { code: 'offline' } : undefined,
			});
			await store.dispose();
		},
	);

	it('reuses the cached selection when a failed refresh applies a buffered feed', async () => {
		let selections: number | undefined;
		const count = read({
			name: 'todos.count',
			output: schema<number>(Number.isInteger),
			entities(value) {
				if (value === 1 && selections !== undefined && ++selections < 5) void handle.refresh();
				return [];
			},
		});
		const buffered = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const updates = feed({
			name: 'todos.counts',
			event: count.output,
			covers: [],
			changes(value) {
				buffered.resolve();
				return { read: count, value };
			},
		});
		const transport = vi.fn<Transport>(async () => {
			await buffered.promise;
			return { ok: false, code: 'offline' };
		});
		const store = createDataStore({
			transport,
			listen: serverListener(async function* () {
				yield devalue.stringify({ event: 2 });
				await closed.promise;
			}),
		});
		const handle = store.read(count);
		await store.publish(count, undefined, 1);
		selections = 0;
		const pending = handle.refresh();
		const stop = listen(store, updates).subscribe(() => {});
		await pending;
		expect(transport).toHaveBeenCalledTimes(2);
		expect(selections).toBe(1);
		expect(handle.getSnapshot()).toMatchObject({ value: 2, refreshing: false, stale: true });
		stop();
		closed.resolve();
		await store.dispose();
	});

	it.each([false, true])(
		'reuses the cached selection across feed replacements (queued %s)',
		async (queued) => {
			const number = schema<number>((value) => typeof value === 'number');
			const refreshes: Promise<void>[] = [];
			let live = false;
			const count = read({
				name: 'todos.count',
				output: number,
				entities(value) {
					if (live && value === 1) refreshes.push(handle.refresh());
					return [];
				},
				fresh: Infinity,
			});
			const ready = Promise.withResolvers<(value: number) => void>();
			const started = Promise.withResolvers<void>();
			const last = Promise.withResolvers<void>();
			const updates = feed({
				name: 'todos.counts',
				event: number,
				covers: [],
				changes(value) {
					if (value === 3) last.resolve();
					return { read: count, value };
				},
			});
			const store = createDataStore({
				async transport() {
					started.resolve();
					await last.promise;
					return { ok: false, code: 'offline' };
				},
				listen: pubSubListener((_, deliver) => {
					ready.resolve(deliver);
					return () => {};
				}),
			});
			const handle = store.read(count);
			await store.publish(count, undefined, 1);
			live = true;
			const stop = listen(store, updates).subscribe(() => {});
			const push = await ready.promise;
			push(2);
			if (!queued) await started.promise;
			push(3);
			await last.promise;
			await Promise.all(refreshes);
			expect(refreshes).toHaveLength(1);
			expect(handle.getSnapshot()).toMatchObject({ value: 3, stale: queued, refreshing: false });
			stop();
			await store.dispose();
		},
	);

	it.each([false, true])(
		'fills a read when selection starts a prefetch (cached %s)',
		async (cached) => {
			let prefetch: Promise<void> | undefined;
			const count = read({
				name: 'todos.count',
				output: schema<number>((value) => typeof value === 'number'),
				tags: ['count'],
				entities(value) {
					if (value === 2) prefetch = store.prefetch(count, undefined);
					return [];
				},
				fresh: Infinity,
			});
			const { store } = setup(async () => ({ ok: false, code: 'offline' }));
			const handle = store.read(count);
			if (cached) {
				await store.publish(count, undefined, 1);
				store.invalidate(['count']);
			}
			receive(store, [{ read: count, value: 2 }]);
			await prefetch;
			expect(handle.getSnapshot()).toMatchObject({ value: 2, stale: false, error: undefined });
			await store.dispose();
		},
	);

	it.each(['direct', 'push', 'direct then buffered'])(
		'keeps an update received after a confirmed reply when a recheck fails (%s)',
		async (mode) => {
			const number = schema<number>(Number.isInteger);
			const count = read({
				name: 'todos.count',
				output: number,
				entities(value) {
					if (value === 4) void handle.refresh();
					return [];
				},
				fresh: Infinity,
			});
			const reply = Promise.withResolvers<DataReply>();
			const rechecking = Promise.withResolvers<void>();
			const replaced = Promise.withResolvers<DataReply>();
			const ready = Promise.withResolvers<(value: number) => void>();
			const buffered = Promise.withResolvers<void>();
			const closed = Promise.withResolvers<void>();
			const updates = (name: string) =>
				feed({
					name,
					event: number,
					covers: [],
					changes(value) {
						if (value === 2) reply.resolve({ ok: true, value: 3 });
						if (value === 1) replaced.resolve({ ok: false, code: 'offline' });
						return { read: count, value };
					},
				});
			const stream = serverListener(async function* () {
				yield devalue.stringify({ event: 2 });
				await buffered.promise;
				if (mode === 'direct then buffered') yield devalue.stringify({ event: 1 });
				await closed.promise;
			});
			const pushes = pubSubListener((_, deliver) => {
				ready.resolve(deliver);
				return () => {};
			});
			const store = createDataStore({
				transport: vi
					.fn<Transport>()
					.mockReturnValueOnce(reply.promise)
					.mockImplementationOnce(() => {
						rechecking.resolve();
						return new Promise(() => {});
					})
					.mockImplementationOnce(() => {
						buffered.resolve();
						return mode === 'direct then buffered'
							? replaced.promise
							: Promise.resolve({ ok: false, code: 'offline' });
					}),
				listen: (request, signal) => (request.name === 'stream' ? stream : pushes)(request, signal),
			});
			const handle = store.read(count);
			const pending = handle.refresh();
			const stop = listen(store, updates('stream')).subscribe(() => {});
			const off = listen(store, updates('push')).subscribe(() => {});
			const push = await ready.promise;
			await rechecking.promise;
			if (mode === 'push') push(4);
			else receive(store, [{ read: count, value: 4 }]);
			await pending;
			expect(handle.getSnapshot()).toMatchObject({
				value: 4,
				stale: true,
				error: { code: 'offline' },
			});
			stop();
			off();
			closed.resolve();
			await store.dispose();
		},
	);

	it('keeps a newer fallback delivered while a selector replaces a refresh', async () => {
		const count = read({
			name: 'todos.count',
			output: schema<number>((value) => typeof value === 'number'),
			entities(value) {
				if (value > 1) void handle.refresh();
				return [];
			},
			fresh: Infinity,
		});
		const started = Promise.withResolvers<AbortSignal>();
		let first = true;
		const { store } = setup((_, signal) => {
			if (!first) return Promise.resolve({ ok: false, code: 'offline' });
			first = false;
			started.resolve(signal);
			return new Promise(() => {});
		});
		const handle = store.read(count);
		await store.publish(count, undefined, 1);
		const pending = handle.refresh();
		const signal = await started.promise;
		signal.addEventListener('abort', () => receive(store, [{ read: count, value: 3 }]));
		receive(store, [{ read: count, value: 2 }]);
		await pending;
		expect(handle.getSnapshot()).toMatchObject({
			value: 3,
			stale: true,
			error: { code: 'offline' },
		});
		await store.dispose();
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
	function feedServer() {
		const heard: Array<{ viewer: string; signal: AbortSignal }> = [];
		let push: (todo: TodoItem) => void = () => {};
		const handler = createDataHandler(
			{ context: (_request, caller) => ({ viewer: String(caller?.viewer) }) },
			(handle) => [
				handle(todos, () => [{ id: 'a', title: 'Tides', done: false }]),
				handle(todoChanges, async function* (_, { viewer, signal }) {
					heard.push({ viewer, signal });
					while (!signal.aborted) {
						const todo = await new Promise<TodoItem | null>((resolve) => {
							push = resolve;
							signal.addEventListener('abort', () => resolve(null), { once: true });
						});
						if (todo) yield { event: todo };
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
