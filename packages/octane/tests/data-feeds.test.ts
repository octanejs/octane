/**
 * Feeds: server events that keep a store's loaded values current. The store
 * listens while anything observes a feed, shares one connection, applies each
 * event to every read that holds its records, and reloads what it may have
 * missed.
 */
import * as devalue from 'devalue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createDataOwner,
	createDataStore,
	createReplica,
	entity,
	feed,
	listen,
	memoryStorage,
	pubSubListener,
	read,
	receive,
	webSocketListener,
	write,
	type DataStore,
	type FeedFrame,
	type FeedRequest,
	type Listener,
	type ReadHandle,
	type Transport,
} from '../src/data/index.js';
import { loading } from '../src/data/store.js';
import {
	addTodo,
	createServer,
	holdOneReply,
	removeTodo,
	firstTodo,
	setAllDone,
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
	vi.useRealTimers();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('feeds', () => {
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

	it('shows a removal together in paused lists even if a prefetch and a refresh fail', async () => {
		const offline = new Error('offline');
		const { store, server } = setup(async () => {
			throw offline;
		});
		const lists = [todos, { ...todos, name: 'todos.open' }];
		const count = read({
			name: 'todos.count',
			output: schema<number>((v) => typeof v === 'number'),
		});
		await store.publish(count, undefined, 1);
		const total = store.read(count);
		expect(total.getSnapshot().value).toBe(1);
		await Promise.all(lists.map((list) => store.publish(list, undefined, server.rows)));
		store.invalidate(['todo']);
		const handles = lists.map((list) => store.read(list));
		const pending = [store.prefetch(todos, undefined), handles[1]!.refresh()];
		receive(store, [{ remove: Todo, id: 'b' }]);
		const notified = new Set<ReadHandle<TodoItem[]>>();
		for (const handle of handles) {
			const check = () => {
				notified.add(handle);
				expect(total.getSnapshot().value).toBe(0);
				expect(handles.map((other) => other.getSnapshot().value)).toEqual([[], []]);
			};
			stops.push(handle.subscribe(check, { fetch: false }));
		}
		receive(store, [
			{ remove: Todo, id: 'a' },
			{ read: count, value: 0 },
			{ invalidates: ['todo'] },
		]);
		expect(notified.size).toBe(2);
		await Promise.all(pending);
		for (const handle of handles)
			expect(handle.getSnapshot()).toMatchObject({ value: [], error: offline });
	});

	it.each(['refresh', 'joined prefetch'])(
		'keeps a feed removal when the replacement fails (%s)',
		async (caller) => {
			const offline = new Error('offline');
			const server = createServer();
			const held = holdOneReply((request, signal) =>
				server.rows.length ? server.transport(request, signal) : Promise.reject(offline),
			);
			const store = createDataStore({ transport: held.transport });
			const handle = store.read(todos);
			await store.publish(todos, undefined, server.rows.slice());
			store.invalidate(['todo']);
			held.hold();
			const refresh = handle.refresh();
			const joined = caller === 'joined prefetch' ? store.prefetch(todos, undefined) : undefined;
			await held.answered;
			server.rows.pop();
			receive(store, [{ remove: Todo, id: 'a' }]);
			expect(handle.getSnapshot()).toMatchObject({ value: [], refreshing: true });
			await Promise.all([refresh, joined]);
			held.release();
			expect(handle.getSnapshot()).toMatchObject({ value: [], error: offline, stale: true });
		},
	);

	it.each([
		['prefetch', 'selector'],
		['refresh', 'selector'],
		['prefetch', 'id'],
		['refresh', 'id'],
	])(
		'reloads a list if selection fails after removing its only row during a %s (%s)',
		async (caller, failure) => {
			const server = createServer();
			const list = {
				...todos,
				fresh: 60_000,
				entities: (rows: TodoItem[]) =>
					failure === 'id'
						? [Todo.from(rows), other.from(rows[0]!)]
						: rows[0]!.done
							? other.from(rows)
							: Todo.from(rows),
			};
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			await store.publish(list, undefined, server.rows.slice());
			store.invalidate([Todo.name]);
			const handle = store.read(list);
			held.hold();
			const pending = caller === 'prefetch' ? store.prefetch(list, undefined) : handle.refresh();
			stops.push(handle.subscribe(() => {}));
			await held.answered;
			server.rows[0] = { ...server.rows[0]!, id: 'b', title: 'Next' };
			receive(store, [{ remove: Todo, id: 'a' }]);
			held.release();
			await pending;
			expect(handle.getSnapshot()).toMatchObject({
				value: server.rows,
				stale: false,
				error: undefined,
			});
		},
	);

	it.each(['first', 'replacement'])(
		'isolates in-place validation of a %s prefetch edit',
		async (phase) => {
			const row = createServer().rows[0]!;
			const list = {
				...todos,
				output: schema<TodoItem[]>((rows) => {
					for (const item of rows) item.title += '!';
					return true;
				}),
			};
			const hold = Promise.withResolvers<never>();
			const store = createDataStore({ transport: () => hold.promise });
			await store.publish(list, undefined, [{ ...row }, { ...row, id: 'b' }]);
			const handle = store.read(list);
			const before = handle.getSnapshot().value!;
			store.invalidate([Todo.name]);
			const pending = store.prefetch(list, undefined);
			if (phase === 'replacement') store.invalidate([Todo.name]);
			receive(store, [{ remove: Todo, id: 'b' }]);
			hold.reject(new Error('offline'));
			await pending;
			expect(before[0]!.title).toBe(row.title + '!');
			expect(handle.getSnapshot().value![0]!.title).toBe(row.title + '!');
		},
	);

	it.each(['async', 'transformed'])(
		'commits removals together while unobserved replacement prefetches run (%s)',
		async (kind) => {
			const row = createServer().rows[0]!;
			const other = { ...row, id: 'b' };
			const slow = {
				...todos,
				name: 'other',
				output: {
					'~standard': {
						...todos.output['~standard'],
						validate(value: unknown) {
							if (kind === 'async')
								return Promise.resolve(todos.output['~standard'].validate(value));
							if (Array.isArray(value) && value.every((item) => typeof item.done === 'string'))
								return { value: value.map((item) => ({ ...item, done: item.done === 'true' })) };
							return { issues: [{ message: 'expected a string' }] };
						},
					},
				},
			};
			const offline = new Error('offline');
			const gate = Promise.withResolvers<never>();
			const store = createDataStore({ transport: () => gate.promise });
			const rows = [row, other];
			await store.publish(todos, undefined, rows);
			await store.publish(
				slow,
				undefined,
				kind === 'async' ? rows : rows.map((item) => ({ ...item, done: String(item.done) })),
			);
			store.invalidate([Todo.name]);
			const lists = [todos, slow];
			const pending = lists.map((list) => store.prefetch(list, undefined));
			store.invalidate([Todo.name]);
			const handles = lists.map((list) => store.read(list));
			const seen: unknown[] = [];
			for (const handle of handles)
				stops.push(
					handle.subscribe(() => seen.push(handles.map((h) => h.getSnapshot().value)), {
						fetch: false,
					}),
				);
			receive(store, [{ remove: Todo, id: 'a' }]);
			gate.reject(offline);
			await Promise.all(pending);
			expect(seen.length).toBeGreaterThan(0);
			for (const snapshot of seen) expect(snapshot).toEqual([[other], [other]]);
			for (const handle of handles)
				expect(handle.getSnapshot()).toMatchObject({ value: [other], error: offline, stale: true });
		},
	);

	it('keeps a valid list when a paused prefetch checks a newly selected type', async () => {
		const row = createServer().rows[0]!;
		const list = read({
			name: 'nonempty',
			output: schema<TodoItem[]>((rows) => Array.isArray(rows) && rows.length > 0),
			entities: (rows) => (rows[0]?.done ? other.from(rows) : Todo.from(rows)),
			tags: ['list'],
		});
		const offline = new Error('offline');
		let calls = 0;
		const store = createDataStore({
			async transport() {
				if (++calls === 1) {
					store.invalidate([other.name]);
					return { ok: true, value: [{ ...row, done: true }] };
				}
				if (calls === 2) receive(store, [{ remove: Todo, id: row.id }]);
				throw offline;
			},
		});
		await store.publish(list, undefined, [row]);
		store.invalidate(['list']);
		const handle = store.read(list);
		const seen: unknown[] = [];
		stops.push(handle.subscribe(() => seen.push(handle.getSnapshot().value), { fetch: false }));
		await store.prefetch(list, undefined);
		expect(handle.getSnapshot()).toMatchObject({ value: [row], error: offline, stale: true });
		expect(seen.length).toBeGreaterThan(0);
		for (const value of seen) expect(value).toEqual([row]);
	});

	it.each(['entity list', 'copied list'])(
		'keeps a feed removal when the replacement fails with a custom selector (%s)',
		async (schema) => {
			const server = createServer();
			const offline = new Error('offline');
			const held = holdOneReply((request, signal) =>
				server.rows.length > 1 ? server.transport(request, signal) : Promise.reject(offline),
			);
			const store = createDataStore({ transport: held.transport });
			const list = {
				...todos,
				output: schema === 'entity list' ? Todo.list : { ...Todo.list },
			};
			server.rows.push({ ...server.rows[0]!, id: 'b' });
			await store.publish(list, undefined, server.rows.slice());
			store.invalidate([Todo.name]);
			held.hold();
			const pending = store.prefetch(list, undefined);
			await held.answered;
			server.rows.shift();
			receive(store, [{ remove: Todo, id: 'a' }]);
			held.release();
			await pending;
			expect(store.read(list).getSnapshot()).toMatchObject({
				value: server.rows,
				error: offline,
				stale: true,
			});
		},
	);

	it.each([
		'prefetch',
		'refresh',
		'subscriber leaves',
		'subscriber joins',
		'prefetch joins',
		'loading joins',
	])('keeps the last valid list if removing a row breaks its schema during %s', async (caller) => {
		const server = createServer();
		const offline = new Error('offline');
		const held = holdOneReply((request, signal) =>
			server.rows.length ? server.transport(request, signal) : Promise.reject(offline),
		);
		const store = createDataStore({ transport: held.transport });
		const list = {
			...todos,
			output: schema<TodoItem[]>((rows) => Array.isArray(rows) && rows.length > 0),
		};
		const original = server.rows.slice();
		await store.publish(list, undefined, original);
		store.invalidate([Todo.name]);
		const handle = store.read(list);
		const seen: unknown[] = [];
		stops.push(handle.subscribe(() => seen.push(handle.getSnapshot().value), { fetch: false }));
		held.hold();
		const pending = caller === 'refresh' ? handle.refresh() : store.prefetch(list, undefined);
		await held.answered;
		if (caller === 'subscriber leaves') {
			const stop = handle.subscribe(() => {});
			store.invalidate([Todo.name]);
			stop();
		}
		if (caller === 'subscriber joins') {
			store.invalidate([Todo.name]);
			stops.push(handle.subscribe(() => {}));
		}
		let joined;
		if (caller === 'prefetch joins' || caller === 'loading joins') {
			store.invalidate([Todo.name]);
			joined =
				caller === 'prefetch joins' ? store.prefetch(list, undefined) : loading(store, handle);
		}
		server.rows.pop();
		receive(store, [{ remove: Todo, id: 'a' }]);
		held.release();
		await Promise.all([pending, joined]);
		expect(handle.getSnapshot()).toMatchObject({ value: original, error: offline, stale: true });
		expect(seen.length).toBeGreaterThan(0);
		for (const value of seen) expect(value).toEqual(original);
	});

	it.each(['first', 'replacement'])(
		'keeps the last nonempty list across successive removals during a %s prefetch',
		async (start) => {
			const gate = Promise.withResolvers<never>();
			const { store, server } = setup(() => gate.promise);
			const list = {
				...todos,
				output: schema<TodoItem[]>((rows) => Array.isArray(rows) && rows.length > 0),
			};
			const a = server.rows[0]!;
			const b = { ...a, id: 'b' };
			await store.publish(list, undefined, [a, b]);
			const handle = store.read(list);
			const seen: unknown[] = [];
			stops.push(handle.subscribe(() => seen.push(handle.getSnapshot().value), { fetch: false }));
			store.invalidate([Todo.name]);
			const pending = store.prefetch(list, undefined);
			if (start === 'replacement') store.invalidate([Todo.name]);
			receive(store, [{ remove: Todo, id: a.id }]);
			expect(handle.getSnapshot().value).toEqual([b]);
			receive(store, [{ remove: Todo, id: b.id }]);
			const offline = new Error('offline');
			gate.reject(offline);
			await pending;
			expect(handle.getSnapshot()).toMatchObject({ value: [b], error: offline, stale: true });
			expect(seen).not.toContainEqual([]);
		},
	);

	it.each(['forget', 'replace', 'forget cached', 'replace cached', 'throw cached'])(
		'keeps a newer decision made while selecting a partial feed edit (%s)',
		async (action) => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			const row = server.rows[0]!;
			const fresh = [{ ...row, id: 'c' }];
			let active = false;
			const list = {
				...todos,
				fresh: 60_000,
				entities(rows: TodoItem[]) {
					if (active && rows[0]?.id === (action.endsWith('cached') ? 'a' : 'b')) {
						active = false;
						if (action === 'throw cached') throw new Error('selection failed');
						if (action.startsWith('forget')) void store.forget(list, undefined);
						else receive(store, [{ read: list, value: fresh }]);
					}
					return Todo.from(rows);
				},
			};
			await store.publish(list, undefined, [row, { ...row, id: 'b' }]);
			store.invalidate([Todo.name]);
			const handle = store.read(list);
			held.hold();
			const pending = store.prefetch(list, undefined);
			stops.push(handle.subscribe(() => {}));
			await held.answered;
			server.rows[0] = fresh[0]!;
			active = true;
			receive(store, [{ remove: Todo, id: 'a' }]);
			held.release();
			await pending;
			expect(handle.getSnapshot()).toMatchObject(
				action.startsWith('forget')
					? { status: 'pending', value: undefined, refreshing: false }
					: { value: fresh, stale: false },
			);
			if (action !== 'throw cached') expect(server.log).toEqual(['list']);
		},
	);

	it.each([
		['prefetch', 'put'],
		['refresh', 'remove'],
		['prefetch', 'write'],
		['refresh', 'write'],
		['prefetch', 'matching write'],
		['refresh', 'bulk write'],
		['prefetch', 'overflow'],
		['prefetch', 'overflow rotating'],
		['refresh', 'overflow deletion'],
		['prefetch', 'matching put'],
		['refresh', 'matching deletion'],
	])('finishes a %s for one todo while other todos change (%s)', async (caller, change) => {
		const row = createServer().rows[0]!;
		const lookup = read({
			name: 'lookup',
			output: schema<TodoItem | null>((value) => value === null || isTodo(value)),
			entities: (value) => (value ? Todo.from(value) : []),
			tags: ['lookup'],
		});
		const changed = { ...row, title: 'Updated' };
		let value: TodoItem | null = row;
		let calls = 0;
		const store = createDataStore({
			async transport(request) {
				if (request.kind === 'write') return { ok: true, value: undefined };
				if (++calls > 4) throw new Error('Too many retries');
				if (change === 'overflow rotating') value = { ...row, id: String(calls) };
				const reply = { ok: true as const, value };
				if (change.endsWith('write')) {
					await store.write(removeTodo, { id: 'b' });
					if (calls === 1 && change === 'matching write') {
						value = null;
						await store.write(removeTodo, { id: row.id });
					}
					if (calls === 1 && change === 'bulk write') {
						value = changed;
						await store.write(setAllDone, { done: true });
					}
					return reply;
				}
				if (change.startsWith('overflow')) {
					const invalidates = Array.from({ length: 513 }, (_, i) => 'other' + i);
					receive(store, [{ invalidates }]);
				}
				if (change === 'put') receive(store, [{ put: Todo, value: { ...row, id: 'b' } }]);
				else if (change !== 'overflow rotating') receive(store, [{ remove: Todo, id: 'b' }]);
				if (calls === 1 && change === 'matching put') {
					value = changed;
					receive(store, [{ put: Todo, value: changed }]);
				}
				if (change.endsWith('deletion') && calls === (change.startsWith('overflow') ? 2 : 1)) {
					value = null;
					receive(store, [{ remove: Todo, id: row.id }]);
				}
				return reply;
			},
		});
		const handle = store.read(lookup);
		await store.publish(lookup, undefined, null);
		store.invalidate(['lookup']);
		if (caller === 'prefetch') await store.prefetch(lookup, undefined);
		else await handle.refresh();
		expect(handle.getSnapshot()).toMatchObject({ status: 'ready', value, error: undefined });
	});

	it.each([
		'one',
		'list',
		'matching',
		'cached one',
		'cached list',
		'cached matching',
		'cached write',
	])('finishes an inferred prefetch while other todos change (%s)', async (kind) => {
		const row = createServer().rows[0]!;
		const other = { ...row, id: 'b' };
		const list = kind.endsWith('list');
		const lookup = read<TodoItem | TodoItem[]>({
			name: 'lookup',
			output: list ? Todo.list : Todo.one,
			tags: ['lookup'],
		});
		let calls = 0;
		let current = row;
		const store = createDataStore({
			async transport(request) {
				if (request.kind === 'write') return { ok: true, value: undefined };
				if (++calls > 5) throw new Error('Too many retries');
				const reply = { ok: true as const, value: list ? [current] : current };
				if (kind === 'cached write') await store.write(setDone, { id: other.id, done: true });
				else receive(store, [{ put: Todo, value: other }]);
				if (kind.endsWith('matching') && calls === 2) {
					current = { ...row, title: 'Updated' };
					receive(store, [{ put: Todo, value: current }]);
				}
				return reply;
			},
		});
		if (kind.startsWith('cached')) {
			const old = { ...row, title: 'Old' };
			await store.publish(lookup, undefined, list ? [old] : old);
			store.invalidate(['lookup']);
		}
		await store.prefetch(lookup, undefined);
		expect(store.read(lookup).getSnapshot()).toMatchObject({
			value: list ? [current] : current,
			error: undefined,
		});
	});

	const nonemptyTodos = read({
		name: todos.name,
		output: todos.output,
		tags: ['list'],
		fresh: 60_000,
		entities: (rows) => (rows.length ? Todo.from(rows) : []),
	});
	const other = entity('other', Todo.one);

	it.each(['direct', 'feed', 'matching', 'matching after overflow'])(
		'checks only relevant tags during a publication replacing a prefetch (%s)',
		async (source) => {
			const held = Promise.withResolvers<{ ok: true; value: TodoItem[] }>();
			let offline = false;
			const { store, server } = setup(async () => {
				if (offline) throw new Error('offline');
				return held.promise;
			});
			await store.publish(nonemptyTodos, undefined, []);
			store.invalidate(['list']);
			const prefetch = store.prefetch(nonemptyTodos, undefined);
			store.invalidate(['list']);
			await settle();
			offline = true;
			const publication = store.publish(nonemptyTodos, undefined, server.rows);
			if (source === 'feed' || source.endsWith('overflow'))
				receive(store, [{ invalidates: Array.from({ length: 513 }, (_, i) => 'other' + i) }]);
			if (source !== 'feed') store.invalidate([source === 'direct' ? 'weather' : Todo.name]);
			await publication;
			held.resolve({ ok: true, value: [] });
			await prefetch;
			expect(store.read(nonemptyTodos).getSnapshot()).toMatchObject({
				value: source.startsWith('matching') ? [] : server.rows,
				stale: source.startsWith('matching'),
				error: source.startsWith('matching') ? new Error('offline') : undefined,
			});
		},
	);

	it('ends recovery when only tags outside the declared entity type change', async () => {
		vi.useFakeTimers();
		const list = read({ name: todos.name, output: Todo.list, fresh: 60_000 });
		const rows = createServer().rows;
		let edits = 3;
		const store = createDataStore({
			async transport() {
				if (edits-- > 0) receive(store, [{ put: Todo, value: { ...rows[0]!, id: 'b' } }]);
				else receive(store, [{ invalidates: ['weather'] }]);
				return { ok: true, value: rows };
			},
		});
		const handle = store.read(list);
		stops.push(handle.subscribe(() => {}));
		await store.prefetch(list, undefined);
		await vi.advanceTimersByTimeAsync(1000);
		expect(handle.getSnapshot()).toMatchObject({ value: rows, stale: false, refreshing: false });
	});

	it('keeps an observed publication across unrelated tags while offline', async () => {
		const transport = vi.fn(async () => {
			throw new Error('offline');
		});
		const { store, server } = setup(transport);
		const handle = store.read(nonemptyTodos);
		await store.publish(nonemptyTodos, undefined, [{ ...server.rows[0]!, id: 'b' }]);
		stops.push(handle.subscribe(() => {}));
		const pending = store.publish(nonemptyTodos, undefined, server.rows);
		store.invalidate(Array.from({ length: 513 }, (_, index) => 'other' + index));
		await pending;
		await settle();
		expect(handle.getSnapshot()).toMatchObject({
			value: server.rows,
			stale: false,
			error: undefined,
		});
		expect(transport).not.toHaveBeenCalled();
	});

	it.each(['direct tags', 'feed tags', 'removals', 'other types', 'matching removal'])(
		'keeps a paused publication across unrelated changes (%s)',
		async (change) => {
			const { store, server } = setup();
			const handle = store.read(nonemptyTodos);
			stops.push(handle.subscribe(() => {}, { fetch: false }));
			if (change !== 'direct tags') await store.publish(nonemptyTodos, undefined, []);
			const pending = store.publish(nonemptyTodos, undefined, server.rows);
			const tags = Array.from({ length: 513 }, (_, index) => 'other' + index);
			if (change === 'direct tags') store.invalidate(tags);
			else if (change === 'feed tags') receive(store, [{ invalidates: tags }]);
			else
				receive(
					store,
					tags.map((id) => ({
						remove: change === 'other types' ? entity(id, Todo.one) : other,
						id,
					})),
				);
			if (change === 'matching removal') receive(store, [{ remove: Todo, id: server.rows[0]!.id }]);
			await pending;
			expect(handle.getSnapshot()).toMatchObject({
				status: 'ready',
				value: change === 'matching removal' ? [] : server.rows,
				stale: change === 'matching removal',
				error: undefined,
			});
			expect(server.log).toEqual([]);
		},
	);

	it.each([
		['prefetch', 'unrelated'],
		['refresh', 'unrelated'],
		['subscriber', 'unrelated'],
		['prefetch', 'matching removal'],
		['prefetch', 'alternating'],
		['prefetch', 'alternating removal'],
		['prefetch', 'large alternating lists'],
		['prefetch', 'saturated'],
		['prefetch', 'saturated matching'],
		['prefetch', 'saturated large list'],
		['prefetch', 'saturated alternating'],
		['prefetch', 'saturated alternating lists'],
		['prefetch', 'saturated rotating lists'],
		['prefetch', 'saturated four lists'],
		['prefetch', 'saturated four lists rotating'],
		['prefetch', 'saturated four lists changing'],
		['prefetch', 'saturated changing id'],
		['refresh', 'new id'],
		['prefetch', 'addition'],
	])(
		'finishes a list %s despite repeated removal history overflow (%s)',
		async (caller, change) => {
			const row = createServer().rows[0]!;
			const another = { ...row, id: 'b' };
			const four = change.startsWith('saturated four lists');
			const removals = Array.from(
				{ length: four ? 20_000 : change.startsWith('saturated') ? 8192 : 513 },
				(_, i) => ({ remove: Todo, id: String(i) }),
			);
			if (change === 'saturated changing id')
				removals.splice(4096, 4096, { remove: Todo, id: 'A' }, { remove: Todo, id: 'Z' });
			let rows = [row];
			if (change === 'saturated large list')
				rows = Array.from({ length: 4097 }, (_, i) => ({ ...row, id: 'a' + i }));
			let calls = 0;
			const store = createDataStore({
				async transport() {
					if (++calls > 8) throw new Error('Too many retries');
					if (change === 'saturated changing id') rows = [{ ...row, id: 'M' + calls }];
					if (change.startsWith('alternating') || change === 'saturated alternating')
						rows = [calls % 2 ? row : another];
					if (change === 'saturated rotating lists' || four)
						rows = Array.from({ length: 2049 }, (_, i) => ({
							...row,
							id: 'abcd'[calls % (four ? 4 : 3)]! + i,
						}));
					if (change.endsWith('alternating lists'))
						rows = Array.from({ length: change.startsWith('saturated') ? 4097 : 513 }, (_, i) => ({
							...row,
							id: (calls % 2 ? 'a' : 'b') + i,
						}));
					const reply = { ok: true as const, value: rows };
					if (four) {
						const batch = change.endsWith('changing')
							? calls
							: change.endsWith('rotating')
								? calls % 4
								: 0;
						for (const [i, removal] of removals.entries())
							removal.id = String(i + batch * removals.length);
					}
					receive(store, removals);
					// The edits on the next request need a real reason to recheck.
					// The first batch of unrelated removals alone can leave this reply valid.
					if (
						calls === 1 &&
						['matching removal', 'saturated matching', 'new id', 'addition'].includes(change)
					)
						receive(store, [{ invalidates: [Todo.name] }]);
					if (calls === 2 && change === 'alternating removal') {
						rows = [row];
						receive(store, [{ remove: Todo, id: another.id }]);
					}
					if (calls === 1 && change === 'new id') rows = [another];
					if (calls === 2 && (change === 'matching removal' || change === 'saturated matching')) {
						rows = [];
						receive(store, [{ remove: Todo, id: row.id }]);
					}
					if (calls === 2 && change === 'new id') {
						rows = [row];
						receive(store, [{ remove: Todo, id: another.id }]);
					}
					if (calls === 2 && change === 'addition') {
						rows = [row, another];
						receive(store, [{ put: Todo, value: another }]);
					}
					return reply;
				},
			});
			await store.publish(nonemptyTodos, undefined, []);
			store.invalidate(['list']);
			const handle = store.read(nonemptyTodos);
			if (caller === 'prefetch') await store.prefetch(nonemptyTodos, undefined);
			else if (caller === 'refresh') await handle.refresh();
			else {
				stops.push(handle.subscribe(() => {}));
				await vi.waitFor(() => expect(handle.getSnapshot().refreshing).toBe(false));
			}
			expect(handle.getSnapshot()).toMatchObject({
				value: rows,
				stale: caller === 'prefetch' && rows.length > 0,
				error: undefined,
			});
		},
	);

	it.each(['retry', 'subscriber', 'known removal'])(
		'keeps the last verified list during sustained removal bursts (%s)',
		async (mode) => {
			vi.useFakeTimers();
			const row = createServer().rows[0]!;
			const known = mode === 'known removal';
			const edits = Array.from({ length: known ? 5000 : 100_000 }, (_, i) => ({
				remove: Todo,
				id: String(i),
			}));
			let changing = true;
			let calls = 0;
			const store = createDataStore({
				async transport() {
					if (!changing) return { ok: true, value: [row] };
					if (++calls > 8) throw new Error('Too many retries');
					receive(store, edits);
					if (known) {
						receive(store, [{ remove: Todo, id: row.id }]);
						if (calls === 7) changing = false;
						return { ok: true, value: [row] };
					}
					return {
						ok: true,
						value: Array.from({ length: 2049 }, (_, i) => ({
							...row,
							id: 'new' + calls + ':' + i,
						})),
					};
				},
			});
			const handle = store.read(nonemptyTodos);
			await store.publish(nonemptyTodos, undefined, []);
			store.invalidate(['list']);
			const pending = store.prefetch(nonemptyTodos, undefined);
			if (mode === 'subscriber') stops.push(handle.subscribe(() => {}));
			await pending;
			if (!known) {
				expect(handle.getSnapshot()).toMatchObject({ value: [], stale: true, refreshing: false });
				expect(handle.getSnapshot().error).toEqual(
					new Error('Could not verify the read during continuous updates'),
				);
				changing = false;
				if (mode === 'subscriber') await vi.advanceTimersByTimeAsync(1000);
				else await store.prefetch(nonemptyTodos, undefined);
			}
			expect(handle.getSnapshot()).toMatchObject({ value: [row], stale: false, error: undefined });
		},
	);

	it.each(['subscriber', 'refresh', 'joined refresh', 'prefetch'])(
		'keeps the %s list if checking another row fails offline',
		async (caller) => {
			const rows = createServer().rows;
			const offline = new Error('offline');
			let answered = false;
			const store = createDataStore({
				async transport() {
					if (answered) throw offline;
					answered = true;
					receive(store, [{ put: Todo, value: { ...rows[0]!, id: 'b', done: true } }]);
					return { ok: true, value: rows };
				},
			});
			await store.publish(nonemptyTodos, undefined, []);
			store.invalidate(['list']);
			const handle = store.read(nonemptyTodos);
			if (caller === 'subscriber') {
				stops.push(handle.subscribe(() => {}));
				await vi.waitFor(() => expect(handle.getSnapshot().refreshing).toBe(false));
			} else {
				const refresh = caller.endsWith('refresh') && handle.refresh();
				if (caller !== 'refresh') await store.prefetch(nonemptyTodos, undefined);
				await refresh;
			}
			expect(handle.getSnapshot()).toMatchObject({ value: rows, stale: true, error: offline });
		},
	);

	it.each(['before', 'after', 'matching'])(
		'checks record IDs when a removal arrives %s tag overflow',
		async (when) => {
			const row = createServer().rows[0]!;
			const lookup = read({
				name: 'lookup',
				output: schema<TodoItem | null>((value) => value === null || isTodo(value)),
				entities: (value) => (value ? Todo.from(value) : []),
			});
			const offline = new Error('offline');
			let answered = false;
			const store = createDataStore({
				async transport() {
					if (answered) throw offline;
					answered = true;
					const tags = { invalidates: Array.from({ length: 513 }, (_, i) => 'weather' + i) };
					const removal = { remove: Todo, id: when === 'matching' ? row.id : 'b' };
					receive(store, when === 'before' ? [removal, tags] : [tags, removal]);
					return { ok: true, value: row };
				},
			});
			await store.publish(lookup, undefined, null);
			const handle = store.read(lookup);
			await handle.refresh();
			expect(handle.getSnapshot()).toMatchObject({
				value: when === 'matching' ? null : row,
				error: when === 'matching' ? offline : undefined,
			});
		},
	);

	it('keeps a first prefetch reply after another type loses a row', async () => {
		const rows = createServer().rows;
		const held = holdOneReply(async () => {
			if (offline) throw new Error('offline');
			return { ok: true, value: rows };
		});
		let offline = false;
		const { store } = setup(held.transport);
		await store.publish(nonemptyTodos, undefined, [{ ...rows[0]!, id: 'b' }]);
		store.invalidate(['list']);
		held.hold();
		const pending = store.prefetch(nonemptyTodos, undefined);
		await held.answered;
		offline = true;
		receive(store, [{ remove: other, id: 'a' }]);
		held.release();
		await pending;
		expect(store.read(nonemptyTodos).getSnapshot()).toMatchObject({
			value: rows,
			stale: false,
			error: undefined,
		});
	});

	it.each([
		'feed',
		'write',
		'rank',
		'untagged',
		'uncached',
		'uncached write',
		'untagged rank',
		'untagged rank write',
		'uncached rank',
		'uncached mixed',
		'uncached mixed write',
		'uncached mixed omitted',
		'uncached mixed omitted write',
	])('rechecks the second row after an earlier row is removed (%s)', async (mode) => {
		const row = createServer().rows[0]!;
		const rows = ['a', 'b', 'c', 'd'].map((id) => ({ ...row, id }));
		const single = mode.includes('rank');
		const page = read<TodoItem | TodoItem[]>({
			name: 'second',
			output: single ? Todo.one : Todo.list,
			...(mode.includes('mixed')
				? {
						entities: (value: TodoItem | TodoItem[]) => {
							const selected = Array.isArray(value) ? value[0]! : value;
							if (mode.includes('omitted') && selected.id === 'b') return [];
							return selected.id === 'b' ? other.from(selected) : Todo.from(selected);
						},
					}
				: {}),
			tags: [mode.includes('untagged') || mode.includes('uncached') ? 'page' : Todo.name],
			fresh: 60_000,
		});
		const second = () => (single ? rows[1]! : rows.slice(1, 2));
		let calls = 0;
		const store = createDataStore({
			async transport(request) {
				if (request.kind === 'write') return { ok: true, value: undefined };
				const value = second();
				const removed = ++calls === 1 ? rows.pop() : calls === 2 ? rows.shift() : undefined;
				if (removed) {
					if (mode.includes('write')) await store.write(removeTodo, { id: removed.id });
					else receive(store, [{ remove: Todo, id: removed.id }]);
				}
				return { ok: true, value };
			},
		});
		if (!mode.includes('uncached')) {
			await store.publish(page, undefined, second());
			store.invalidate(['page', Todo.name]);
		}
		const handle = store.read(page);
		stops.push(handle.subscribe(() => {}));
		await store.prefetch(page, undefined);
		expect(handle.getSnapshot()).toMatchObject({
			value: second(),
			error: undefined,
			stale: false,
		});
	});

	it.each(['remove', 'put', 'patch', 'add'])(
		'finishes a list prefetch while other todos change (%s)',
		async (change) => {
			const row = createServer().rows[0]!;
			const another = { ...row, id: 'b' };
			let calls = 0;
			const store = createDataStore({
				async transport(request) {
					if (request.kind === 'write') return { ok: true, value: undefined };
					if (++calls > 4) throw new Error('Too many retries');
					if (change === 'add' && calls > 1) return { ok: true, value: [row, another] };
					if (change === 'remove') receive(store, [{ remove: Todo, id: String(calls) }]);
					else if (change === 'patch') await store.write(setDone, { id: another.id, done: true });
					else receive(store, [{ put: Todo, value: another }]);
					return { ok: true, value: [row] };
				},
			});
			await store.publish(nonemptyTodos, undefined, []);
			store.invalidate(['list']);
			await store.prefetch(nonemptyTodos, undefined);
			expect(store.read(nonemptyTodos).getSnapshot()).toMatchObject({
				value: change === 'add' ? [row, another] : [row],
				stale: change !== 'add',
				error: undefined,
			});
		},
	);
	// Only later rows select todos, despite the schema's default selector.
	const mixedTodos = {
		...nonemptyTodos,
		output: other.list,
		entities: ([first, ...rest]: TodoItem[]) =>
			rest.length ? [other.from(first!), Todo.from(rest)] : other.from(first!),
	};

	it.each([
		'put',
		'remove',
		'offline put',
		'offline remove',
		'offline write',
		'offline quiet',
		'unchanged',
	])('finishes a failed prefetch before subscribers retry a later edit (%s)', async (change) => {
		vi.useFakeTimers();
		const row = createServer().rows[0]!;
		const updated = { ...row, title: 'New' };
		const update = write({ name: 'update', input: Todo.one, invalidates: [Todo.name] });
		const offline = new Error('offline');
		const failed = new Error('earlier failure');
		let calls = 0;
		const store = createDataStore({
			async transport(request) {
				if (request.kind === 'write') return { ok: true, value: undefined };
				if (++calls === 1) store.invalidate(['list']);
				else if (calls === 2) {
					if (!change.startsWith('offline')) stops.push(handle.subscribe(() => {}));
					if (change === 'remove') receive(store, [{ remove: Todo, id: row.id }]);
					else if (change !== 'unchanged') receive(store, [{ put: Todo, value: updated }]);
				} else if (change.startsWith('offline') && calls === 3) {
					stops.push(handle.subscribe(() => {}));
					if (change === 'offline put') receive(store, [{ put: Todo, value: updated }]);
					if (change === 'offline remove') receive(store, [{ remove: Todo, id: row.id }]);
					if (change === 'offline write') await store.write(update, updated);
					throw offline;
				} else return { ok: true, value: change.endsWith('remove') ? [] : [updated] };
				throw failed;
			},
		});
		const handle = store.read(nonemptyTodos);
		// Subscribe before the edit so it overlaps the request that fails.
		await store.publish(nonemptyTodos, undefined, []);
		store.invalidate(['list']);
		await store.prefetch(nonemptyTodos, undefined);
		if (change.startsWith('offline')) expect(handle.getSnapshot().error).toBe(offline);
		await vi.advanceTimersByTimeAsync(1500);
		if (change === 'offline quiet' || change === 'unchanged') {
			expect(handle.getSnapshot().error).toBe(change === 'unchanged' ? failed : offline);
		} else {
			expect(handle.getSnapshot()).toMatchObject({
				status: 'ready',
				value: change.endsWith('remove') ? [] : [updated],
				error: undefined,
				stale: false,
			});
		}
	});

	it.each(['replacement', 'recheck', 'quiet'])(
		'reports a selector failure and recovers only if an edit overlapped it (%s)',
		async (when) => {
			vi.useFakeTimers();
			const row = createServer().rows[0]!;
			const failure = new Error('Missing todos');
			const list = {
				...nonemptyTodos,
				entities(rows: TodoItem[]) {
					if (!rows.length) throw failure;
					return Todo.from(rows);
				},
			};
			let failed = false;
			let reads = 0;
			const store = createDataStore({
				async transport() {
					if (failed) return { ok: true, value: [row] };
					if (++reads === 1 || (reads === 2 && when === 'recheck')) {
						if (reads === 1) store.invalidate(['list']);
						else receive(store, [{ put: other, value: row }]);
						throw new Error('interrupted');
					}
					stops.push(handle.subscribe(() => {}));
					if (when !== 'quiet') receive(store, [{ put: other, value: row }]);
					failed = true;
					return { ok: true, value: [] };
				},
			});
			const handle = store.read(list);
			await store.publish(list, undefined, [row]);
			store.invalidate(['list']);
			await expect(store.prefetch(list, undefined)).rejects.toBe(failure);
			expect(handle.getSnapshot().error).toBe(failure);
			await vi.advanceTimersByTimeAsync(1500);
			if (when === 'quiet') expect(handle.getSnapshot().error).toBe(failure);
			else expect(handle.getSnapshot()).toMatchObject({ value: [row], error: undefined });
		},
	);

	it.each(['feed', 'write'])(
		'finishes a custom selector’s first prefetch while unrelated %s changes continue',
		async (source) => {
			const weather = entity('weather', Todo.one);
			const update = write({ name: 'update', input: Todo.one, invalidates: [weather.name] });
			const rows = createServer().rows;
			let calls = 0;
			let changing = true;
			const store = createDataStore({
				async transport(request) {
					if (request.kind === 'write') return { ok: true, value: undefined };
					if (++calls > 4) throw new Error('Too many retries');
					if (changing) {
						const value = { ...rows[0]!, title: String(calls) };
						if (source === 'feed') receive(store, [{ put: weather, value }]);
						else await store.write(update, value);
					}
					return { ok: true, value: rows };
				},
			});
			const handle = store.read(nonemptyTodos);
			await store.prefetch(nonemptyTodos, undefined);
			expect(handle.getSnapshot()).toMatchObject({ status: 'ready', value: rows, stale: true });
			expect(calls).toBeLessThanOrEqual(3);
			changing = false;
			await store.prefetch(nonemptyTodos, undefined);
			expect(handle.getSnapshot()).toMatchObject({ status: 'ready', value: rows, stale: false });
		},
	);

	it.each([
		'last check',
		'feed',
		'write',
		'tag',
		'repeat',
		'subscribe',
		'cancel',
		'leave',
		'refresh',
		'expired refresh',
		'failed recovery',
		'failed refresh',
		'expired failed refresh',
		'resubscribe',
		'publish',
	])(
		'keeps checking for additions for active subscribers after prefetch settles (%s)',
		async (change) => {
			vi.useFakeTimers();
			const weather = entity('weather', Todo.one);
			const server = createServer();
			const row = server.rows.pop()!;
			const list = { ...nonemptyTodos, cancel: true, expire: 60_000 };
			const held = holdOneReply(server.transport);
			const replacement = holdOneReply(held.transport);
			let request: AbortSignal | undefined;
			let fail = change.includes('failed');
			const store = createDataStore({
				async transport(payload, signal) {
					if (payload.kind === 'write') return server.transport(payload, signal);
					if (server.log.length >= 8) throw new Error('Too many retries');
					// The replacement can show a stale list while its check is pending.
					if (server.log.length < 3) {
						const reply = await server.transport(payload, signal);
						if (change === 'last check' && server.log.length === 3) {
							server.rows.push(row);
							receive(store, [{ invalidates: [Todo.name] }]);
						} else if (server.log.length === 1) receive(store, [{ put: weather, value: row }]);
						else receive(store, [{ invalidates: [weather.name] }]);
						return reply;
					}
					if (change === 'repeat' && !request) {
						request = signal;
						const reply = await server.transport(payload, signal);
						receive(store, [{ put: weather, value: row }]);
						return reply;
					}
					request = signal;
					const reply = await replacement.transport(payload, signal);
					if (fail && !signal.aborted) {
						fail = false;
						throw new Error('offline');
					}
					return reply;
				},
			});
			const handle = store.read(list);
			let joined = false;
			const stop = handle.subscribe(
				() => {
					if (change === 'leave' && handle.getSnapshot().refreshing) stop();
					if (change === 'subscribe' && !joined && handle.getSnapshot().stale) {
						joined = true;
						stops.push(handle.subscribe(() => {}));
					}
				},
				{ fetch: change !== 'subscribe' },
			);
			stops.push(stop);
			held.hold();
			await store.prefetch(list, undefined);
			if (change === 'leave') {
				expect(handle.getSnapshot()).toMatchObject({ stale: true, refreshing: false });
				return;
			}
			if (change === 'repeat') await vi.advanceTimersByTimeAsync(1000);
			await held.answered;
			expect(handle.getSnapshot()).toMatchObject({ value: [], stale: true, refreshing: true });
			if (change === 'cancel') {
				stop();
				held.release();
				expect(request?.aborted).toBe(true);
				expect(handle.getSnapshot()).toMatchObject({ stale: true, refreshing: false });
				return;
			}
			let replacing: Promise<void> | undefined;
			if (change.startsWith('expired')) await vi.advanceTimersByTimeAsync(59_000);
			if (change.endsWith('refresh') || change === 'resubscribe') {
				replacement.hold();
				if (change.endsWith('refresh')) replacing = handle.refresh();
				else {
					stop();
					stops.push(handle.subscribe(() => {}));
				}
				await replacement.answered;
			} else if (change === 'publish') replacing = store.publish(list, undefined, []);
			if (change === 'write') await store.write(addTodo, { title: 'New' });
			else if (change !== 'last check') {
				server.rows.push(row);
				if (change === 'tag') store.invalidate([Todo.name]);
				else receive(store, [{ put: Todo, value: row }]);
			}
			if (change.startsWith('expired')) {
				await vi.advanceTimersByTimeAsync(1001);
				expect(handle.getSnapshot().value).toBeUndefined();
			}
			held.release();
			replacement.release();
			await replacing;
			if (change.includes('failed')) {
				await vi.advanceTimersByTimeAsync(0);
				expect(handle.getSnapshot().error).toEqual(new Error('offline'));
			}
			await vi.advanceTimersByTimeAsync(1000);
			expect(handle.getSnapshot()).toMatchObject({
				value: server.rows,
				stale: false,
				refreshing: false,
				error: undefined,
			});
		},
	);

	it.each([
		['write', 'accepted'],
		['write', 'selector'],
		['write', 'validation'],
		['publish', 'selector'],
		['publish', 'validation'],
		['publish', 'quiet'],
	])('checks edits during %s replacement validation (%s)', async (source, result) => {
		vi.useFakeTimers();
		const weather = entity('weather', Todo.one);
		const row = createServer().rows[0]!;
		const update = write({ name: 'update', input: Todo.one, invalidates: ['list'] });
		const supplied: TodoItem[] = [];
		const failure = new Error('Invalid replacement');
		let added = false;
		let reads = 0;
		const store = createDataStore({
			async transport(request) {
				if (request.kind === 'write')
					return {
						ok: true,
						value: undefined,
						refreshed: request.refresh!.map((item) => ({ ...item, value: supplied })),
					};
				if (++reads > 8) throw new Error('Too many requests');
				if (added) return { ok: true, value: [row] };
				receive(store, [{ put: weather, value: row }]);
				return { ok: true, value: [] };
			},
		});
		const list = {
			...nonemptyTodos,
			output: {
				'~standard': {
					...nonemptyTodos.output['~standard'],
					async validate(value: unknown) {
						if (value === supplied) {
							added = true;
							if (result !== 'quiet') receive(store, [{ put: Todo, value: row }]);
							if (result === 'validation') throw failure;
						}
						return nonemptyTodos.output['~standard'].validate(value);
					},
				},
			},
			entities(rows: TodoItem[]) {
				if (rows === supplied && result !== 'accepted') throw failure;
				return nonemptyTodos.entities!(rows);
			},
		};
		const handle = store.read(list);
		await store.prefetch(list, undefined);
		stops.push(handle.subscribe(() => {}));
		await vi.advanceTimersByTimeAsync(0);
		if (source === 'write') await store.write(update, row);
		else await expect(store.publish(list, undefined, supplied)).rejects.toBe(failure);
		if (result === 'selector' || result === 'quiet') {
			await vi.advanceTimersByTimeAsync(0);
			expect(handle.getSnapshot()).toMatchObject({ error: failure, stale: true });
		}
		await vi.advanceTimersByTimeAsync(1000);
		if (result === 'quiet') expect(handle.getSnapshot().error).toBe(failure);
		else
			expect(handle.getSnapshot()).toMatchObject({ value: [row], error: undefined, stale: false });
	});

	it.each(['immediate', 'timer', 'joined'])(
		'reports a selector failure during automatic recovery (%s)',
		async (when) => {
			vi.useFakeTimers();
			const row = createServer().rows[0]!;
			const failure = new Error('Invalid list');
			const list = {
				...nonemptyTodos,
				entities(rows: TodoItem[]) {
					if (rows.length) throw failure;
					return [];
				},
			};
			const release = Promise.withResolvers<void>();
			let changes = when === 'timer' ? 4 : 3;
			let first = true;
			const store = createDataStore({
				async transport() {
					if (changes-- > 0) {
						if (first) {
							first = false;
							receive(store, [{ put: other, value: row }]);
						} else receive(store, [{ invalidates: [other.name] }]);
						return { ok: true, value: [] };
					}
					await release.promise;
					return { ok: true, value: [row] };
				},
			});
			const handle = store.read(list);
			stops.push(handle.subscribe(() => {}));
			await store.prefetch(list, undefined);
			await vi.advanceTimersByTimeAsync(1000);
			const joined = when === 'joined' && store.prefetch(list, undefined);
			release.resolve();
			if (joined) await expect(joined).rejects.toBe(failure);
			await vi.advanceTimersByTimeAsync(0);
			expect(handle.getSnapshot()).toMatchObject({
				stale: true,
				error: failure,
				refreshing: false,
			});
		},
	);

	it.each([
		['observed', 100],
		['observed', Infinity],
		['empty list', Infinity],
		['empty list removal', Infinity],
		['empty list write', Infinity],
		['empty list tag', Infinity],
		['late subscriber', 100],
		['late subscriber', undefined],
		['late prefetch', undefined],
		['late suspended reader', undefined],
	] as const)(
		'restarts a stalled prefetch after a list change (%s, expiry %s)',
		async (caller, expire) => {
			vi.useFakeTimers();
			const list = { ...nonemptyTodos, expire: expire ?? Infinity, fresh: 50 };
			const server = createServer();
			const first = holdOneReply(server.transport);
			const second = holdOneReply(first.transport);
			const store = createDataStore({ transport: second.transport });
			const empty = caller.startsWith('empty list');
			if (expire !== undefined)
				await store.publish(list, undefined, empty ? [] : server.rows.slice());
			const handle = store.read(list);
			stops.push(handle.subscribe(() => {}, { fetch: caller === 'observed' }));
			first.hold();
			store.invalidate(['list']);
			const pending = store.prefetch(list, undefined);
			await first.answered;
			const add = (id: string) => {
				const value = { ...server.rows[0]!, id };
				server.rows.push(value);
				receive(store, [{ put: Todo, value }]);
			};
			second.hold();
			if (empty) store.invalidate(['list']);
			else add('b');
			await second.answered;
			await vi.advanceTimersByTimeAsync(90);
			if (caller === 'empty list removal' || caller === 'empty list write') {
				server.rows.push({ ...server.rows[0]!, id: 'b' });
				if (caller === 'empty list write') await store.write(removeTodo, { id: 'a' });
				else {
					server.rows.shift();
					receive(store, [{ remove: Todo, id: 'a' }]);
				}
			} else if (caller === 'empty list tag') store.invalidate([Todo.name]);
			else add('c');
			let joined;
			if (caller === 'late subscriber' || empty) stops.push(handle.subscribe(() => {}));
			if (caller === 'late prefetch') joined = store.prefetch(list, undefined);
			if (caller === 'late suspended reader') joined = loading(store, handle);
			await vi.advanceTimersByTimeAsync(20);
			expect(handle.getSnapshot()).toMatchObject({
				value: server.rows,
				stale: false,
				refreshing: false,
			});
			await Promise.all([pending, joined]);
			first.release();
			second.release();
		},
	);

	it.each([
		['put', 'transport', false],
		['remove', 'transport', false],
		['write', 'transport', false],
		['bulk write', 'transport', false],
		['put', 'validation', false],
		['remove', 'validation', false],
		['put', 'transport', true],
		['remove', 'transport', true],
		['tag', 'transport', true],
		['write', 'transport', true],
		['bulk write', 'transport', true],
		['put', 'validation', true],
		['tag', 'validation', true],
		['quiet', 'transport', true],
		['quiet', 'validation', true],
	] as const)('resubscribes after %s during %s (cancel: %s)', async (edit, phase, cancel) => {
		const rows = createServer().rows;
		const old = [{ ...rows[0]!, id: 'old' }];
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const list = {
			...nonemptyTodos,
			cancel,
			output: {
				'~standard': {
					...nonemptyTodos.output['~standard'],
					async validate(value: unknown) {
						if (phase === 'validation' && value === old) {
							started.resolve();
							await resume.promise;
						}
						return nonemptyTodos.output['~standard'].validate(value);
					},
				},
			},
		};
		let calls = 0;
		const store = createDataStore({
			async transport(request) {
				if (request.kind === 'write') return { ok: true, value: undefined };
				if (++calls === 1) {
					if (cancel) store.invalidate(['list']);
					else receive(store, [{ remove: Todo, id: 'first' }]);
				} else if (calls === 2) {
					if (phase === 'transport') {
						started.resolve();
						await resume.promise;
					}
					return { ok: true, value: old };
				}
				return { ok: true, value: rows };
			},
		});
		const handle = store.read(list);
		if (cancel) {
			await store.publish(list, undefined, []);
			store.invalidate(['list']);
		}
		const stop = handle.subscribe(() => {});
		const waiting = store.prefetch(list, undefined);
		await started.promise;
		stop();
		if (edit === 'tag') store.invalidate([Todo.name]);
		else if (edit === 'bulk write') await store.write(setAllDone, { done: true });
		else if (edit === 'write') await store.write(removeTodo, { id: 'old' });
		else if (edit !== 'quiet')
			receive(store, [
				edit === 'put' ? { put: Todo, value: rows[0]! } : { remove: Todo, id: 'old' },
			]);
		stops.push(handle.subscribe(() => {}));
		if (edit === 'quiet') resume.resolve();
		await settle();
		expect(handle.getSnapshot()).toMatchObject({
			value: edit === 'quiet' ? old : rows,
			stale: false,
			refreshing: false,
		});
		await waiting;
		resume.resolve();
	});

	it('removes a row from the cached list and preview before notifying either reader', async () => {
		vi.useFakeTimers();
		const row = createServer().rows[0]!;
		const list = read({ name: 'list', output: Todo.list, tags: ['list'] });
		const search = read({ name: 'search', output: Todo.list, tags: ['list'] });
		const held = Promise.withResolvers<{ ok: true; value: TodoItem[] }>();
		const store = createDataStore({
			async transport(request, _, preview) {
				if (request.name === search.name) preview?.([row]);
				return held.promise;
			},
		});
		await store.publish(list, undefined, [row]);
		store.invalidate(['list']);
		const cached = store.read(list);
		const partial = store.read(search);
		const waiting = Promise.all([
			store.prefetch(list, undefined),
			store.prefetch(search, undefined),
		]);
		await vi.advanceTimersByTimeAsync(0);
		store.invalidate(['list']);
		await vi.advanceTimersByTimeAsync(0);
		expect(partial.getSnapshot().preview).toBe(true);
		const seen: unknown[] = [];
		const observe = () => seen.push([cached.getSnapshot().value, partial.getSnapshot().preview]);
		stops.push(cached.subscribe(observe, { fetch: false }));
		stops.push(partial.subscribe(observe, { fetch: false }));
		receive(store, [{ remove: Todo, id: row.id }]);
		expect(seen.length).toBeGreaterThan(0);
		for (const snapshot of seen) expect(snapshot).toEqual([[], false]);
		held.resolve({ ok: true, value: [] });
		await waiting;
	});

	it.each(['direct', 'feed'])(
		'restarts a stalled prefetch on subscribe after a %s tag',
		async (source) => {
			const list = read({ name: 'list', output: Todo.list, tags: ['list'] });
			const row = createServer().rows[0]!;
			const held = Promise.withResolvers<{ ok: true; value: TodoItem[] }>();
			const started = Promise.withResolvers<AbortSignal>();
			let latePreview: ((value: unknown) => void) | undefined;
			let online = false;
			const store = createDataStore({
				async transport(_, signal, preview) {
					if (online) return { ok: true, value: [row] };
					if (!latePreview) store.invalidate(['list']);
					else started.resolve(signal);
					latePreview = preview;
					return held.promise;
				},
			});
			const handle = store.read(list);
			const pending = store.prefetch(list, undefined);
			const signal = await started.promise;
			online = true;
			if (source === 'direct') store.invalidate([Todo.name]);
			else receive(store, [{ invalidates: [Todo.name] }]);
			stops.push(handle.subscribe(() => {}));
			expect(signal.aborted).toBe(true);
			latePreview?.([]);
			expect(handle.getSnapshot().preview).toBe(false);
			await pending;
			expect(handle.getSnapshot()).toMatchObject({ value: [row], error: undefined });
			held.resolve({ ok: true, value: [] });
		},
	);

	it.each(['expired', 'failed', 'resubscribe', 'prefetch', 'suspended', 'remove', 'refresh'])(
		'restarts a stalled recovery after a feed edit (%s)',
		async (prior) => {
			vi.useFakeTimers();
			const row = createServer().rows[0]!;
			const list = { ...nonemptyTodos, expire: 100, fresh: 50 };
			const started = Promise.withResolvers<AbortSignal>();
			const hold = Promise.withResolvers<{ ok: true; value: TodoItem[] }>();
			let phase = 'starting';
			let changes = 3;
			const store = createDataStore({
				async transport(_, signal) {
					if (phase === 'starting') {
						if (changes-- > 0) receive(store, [{ put: other, value: row }]);
						if (prior === 'failed') throw new Error('offline');
						return { ok: true, value: [] };
					}
					if (phase === 'stalled') {
						started.resolve(signal);
						return hold.promise;
					}
					return { ok: true, value: [row] };
				},
			});
			const handle = store.read(list);
			await store.prefetch(list, undefined);
			await vi.advanceTimersByTimeAsync(101);
			expect(handle.getSnapshot().value).toBeUndefined();
			phase = 'stalled';
			let joined = prior === 'refresh' ? handle.refresh() : undefined;
			const stop = handle.subscribe(() => {});
			stops.push(stop);
			const signal = await started.promise;
			const left = prior !== 'expired' && prior !== 'failed';
			if (left) stop();
			phase = 'online';
			if (prior === 'remove') receive(store, [{ remove: Todo, id: 'b' }]);
			else receive(store, [{ put: Todo, value: row }]);
			if (prior === 'refresh') expect(signal.aborted).toBe(true);
			if (prior === 'prefetch') joined = store.prefetch(list, undefined);
			else if (prior === 'suspended') joined = loading(store, handle);
			else if (left) stops.push(handle.subscribe(() => {}));
			expect(signal.aborted).toBe(true);
			await vi.advanceTimersByTimeAsync(0);
			await joined;
			expect(handle.getSnapshot()).toMatchObject({ value: [row], stale: false, error: undefined });
			hold.resolve({ ok: true, value: [] });
		},
	);

	it.each(['quiet', 'expiry', 'unsubscribe', 'dispose', 'offline'])(
		'spaces out automatic recovery under continual unrelated updates (%s)',
		async (end) => {
			vi.useFakeTimers();
			const weather = entity('weather', Todo.one);
			const rows = createServer().rows;
			const list = end === 'expiry' ? { ...nonemptyTodos, fresh: 50, expire: 100 } : nonemptyTodos;
			let changing = true;
			let reads = 0;
			const store = createDataStore({
				async transport() {
					if (++reads > 10) throw new Error('Too many requests');
					if (changing) receive(store, [{ put: weather, value: rows[0]! }]);
					else if (end === 'offline') throw new Error('offline');
					return { ok: true, value: changing ? [] : rows };
				},
			});
			await store.publish(list, undefined, []);
			store.invalidate(['list']);
			const pending = store.prefetch(list, undefined);
			const handle = store.read(list);
			const stop = handle.subscribe(() => {});
			stops.push(stop);
			store.invalidate(['list']);
			await pending;
			await vi.advanceTimersByTimeAsync(0);
			expect(handle.getSnapshot()).toMatchObject({
				stale: true,
				refreshing: false,
				error: undefined,
			});
			const before = reads;
			await vi.advanceTimersByTimeAsync(3000);
			expect(reads - before).toBeLessThanOrEqual(3);
			expect(reads).toBeGreaterThan(before);
			changing = false;
			if (end === 'dispose') await store.dispose();
			if (end === 'unsubscribe') stop();
			const after = reads;
			await vi.advanceTimersByTimeAsync(end === 'expiry' ? 1000 : 3000);
			if (end === 'quiet' || end === 'expiry')
				expect(handle.getSnapshot()).toMatchObject({ value: rows, stale: false });
			else if (end === 'offline') {
				expect(handle.getSnapshot()).toMatchObject({ stale: true, error: new Error('offline') });
				expect(reads - after).toBeLessThanOrEqual(1);
			} else expect(reads).toBe(after);
		},
	);

	it.each(['subscriber', 'prefetch', 'refresh'])(
		'keeps the first %s reply after many unrelated tags while offline',
		async (caller) => {
			const rows = createServer().rows;
			let offline = false;
			const store = createDataStore({
				async transport() {
					if (offline) throw new Error('offline');
					offline = true;
					receive(store, [{ invalidates: Array.from({ length: 513 }, (_, i) => 'weather' + i) }]);
					return { ok: true, value: rows };
				},
			});
			const handle = store.read(nonemptyTodos);
			if (caller === 'subscriber') await observed(handle);
			else if (caller === 'refresh') await handle.refresh();
			else await store.prefetch(nonemptyTodos, undefined);
			expect(handle.getSnapshot()).toMatchObject({ value: rows, error: undefined, stale: false });
		},
	);

	it.each(['unrelated', 'before', 'at', 'after'])(
		'checks newly selected types during tag overflow (%s)',
		async (change) => {
			const types = Array.from({ length: 4 }, (_, i) => entity('type' + i, Todo.one));
			const list = {
				...nonemptyTodos,
				entities: (rows: TodoItem[]) => types[Number(rows[0]!.id)]!.from(rows),
			};
			const row = createServer().rows[0]!;
			const tags = Array.from({ length: 514 }, (_, i) => 'noise' + i);
			let calls = 0;
			const store = createDataStore({
				async transport() {
					if (calls >= 6) throw new Error('Too many retries');
					const kind = calls++ % types.length;
					if (calls <= 2 && change !== 'unrelated')
						tags[change === 'before' ? 0 : change === 'at' ? 512 : 513] = types[kind]!.name;
					receive(store, [{ invalidates: tags }]);
					return { ok: true, value: [{ ...row, id: String(kind) }] };
				},
			});
			const handle = store.read(list);
			if (change === 'unrelated') await store.prefetch(list, undefined);
			else await handle.refresh();
			expect(handle.getSnapshot()).toMatchObject({ status: 'ready', error: undefined });
			if (change !== 'unrelated') expect(handle.getSnapshot().value?.[0]?.id).toBe('2');
		},
	);

	it.each([
		['prefetch', 'unrelated'],
		['prefetch', 'before overflow'],
		['prefetch', 'after overflow'],
		['prefetch', 'new type'],
		['prefetch', 'deletion'],
		['prefetch', 'alternating'],
		['prefetch', 'alternating deletion'],
		['prefetch', 'alternating tags'],
		['refresh', 'unrelated'],
		['refresh', 'alternating'],
		['refresh', 'alternating tags'],
		['joined refresh', 'unrelated'],
		['subscriber', 'unrelated'],
		['subscriber', 'alternating'],
		['subscriber', 'alternating tags'],
	])('finishes a custom %s under repeated tag overflow (%s)', async (caller, change) => {
		const server = createServer();
		let changing = true;
		const weather = entity('weather', Todo.one);
		const tags = Array.from({ length: 513 }, (_, i) => 'other' + i);
		const alternating = change.startsWith('alternating');
		const list = {
			...todos,
			fresh: 60_000,
			entities: (rows: TodoItem[]) =>
				rows[0]?.title === 'First' ? weather.from(rows) : Todo.from(rows),
		};
		const store = createDataStore({
			async transport(request, signal) {
				if (!changing) return server.transport(request, signal);
				if (server.log.length >= 4) throw new Error('Too many retries');
				if (alternating && server.rows.length)
					server.rows[0]!.title = server.log.length % 2 ? 'First' : 'Second';
				const reply = await server.transport(request, signal);
				const call = server.log.length;
				// Start the recheck with a real change to the first reply's type.
				if (call === 1)
					receive(store, [
						{ invalidates: [server.rows[0]!.title === 'First' ? weather.name : Todo.name] },
					]);
				if (change === 'alternating tags') tags[512] = call % 2 ? weather.name : Todo.name;
				if (call === 1 && change === 'new type') server.rows[0]!.title = 'Second';
				if (call === 2 && change === 'before overflow') receive(store, [{ invalidates: ['todo'] }]);
				receive(store, [{ invalidates: tags }]);
				if (call === 3 && change === 'alternating deletion') {
					server.rows.pop();
					receive(store, [{ remove: Todo, id: 'a' }]);
				} else if (call === 2 && !alternating && change !== 'unrelated') {
					server.rows.pop();
					if (change === 'after overflow') receive(store, [{ invalidates: ['todo'] }]);
					if (change === 'deletion') receive(store, [{ remove: Todo, id: 'a' }]);
				}
				return reply;
			},
		});
		if (change === 'new type') server.rows[0]!.title = 'First';
		const handle = store.read(list);
		if (caller === 'subscriber') await observed(handle);
		else {
			const refresh = caller.includes('refresh') && handle.refresh();
			if (caller !== 'refresh') await store.prefetch(list, undefined);
			await refresh;
		}
		expect(handle.getSnapshot()).toMatchObject({
			status: 'ready',
			value:
				change === 'unrelated' || change === 'alternating' || change === 'alternating tags'
					? server.rows
					: [],
			refreshing: false,
			stale: caller === 'prefetch',
			error: undefined,
		});
		changing = false;
		await store.prefetch(list, undefined);
		expect(handle.getSnapshot()).toMatchObject({
			value: server.rows,
			stale: false,
			error: undefined,
		});
	});

	it.each([
		'put',
		'remove',
		'write',
		'bulk',
		'other row',
		'other type',
		'no preview',
		'suppressed',
		'bulk after preview',
		'subscriber joins',
		'earlier error',
	])('restarts a stalled observed prefetch after another change (%s)', async (edit) => {
		const row = createServer().rows[0]!;
		const updated = { ...row, done: true };
		const retry = Promise.withResolvers<AbortSignal>();
		const held = Promise.withResolvers<{ ok: true; value: TodoItem[] }>();
		let fail = edit === 'earlier error';
		let calls = 0;
		const store = createDataStore({
			async transport(request, signal, preview) {
				if (request.kind === 'write') return { ok: true, value: undefined };
				if (fail) {
					fail = false;
					throw new Error('offline');
				}
				if (++calls === 1) {
					if (edit === 'bulk after preview') preview?.([row]);
					receive(store, [{ remove: Todo, id: 'b' }]);
				} else if (calls === 2) {
					if (edit === 'suppressed') receive(store, [{ remove: other, id: 'z' }]);
					if (previewed) preview?.([row]);
					retry.resolve(signal);
					return held.promise;
				}
				return { ok: true, value: edit === 'remove' ? [] : [updated] };
			},
		});
		const previewed = ![
			'no preview',
			'bulk after preview',
			'subscriber joins',
			'earlier error',
		].includes(edit);
		const handle = store.read(nonemptyTodos);
		if (fail) {
			await store.prefetch(nonemptyTodos, undefined);
			expect(handle.getSnapshot().error).toEqual(new Error('offline'));
		}
		if (edit !== 'subscriber joins') stops.push(handle.subscribe(() => {}));
		const pending = store.prefetch(nonemptyTodos, undefined);
		const signal = await retry.promise;
		if (edit === 'subscriber joins') stops.push(handle.subscribe(() => {}));
		expect(handle.getSnapshot().preview).toBe(previewed && edit !== 'suppressed');
		if (edit === 'write') await store.write(setDone, { id: row.id, done: true });
		else if (edit.startsWith('bulk')) await store.write(setAllDone, { done: true });
		else if (edit === 'remove') receive(store, [{ remove: Todo, id: row.id }]);
		else if (edit !== 'suppressed')
			receive(store, [
				{
					put: edit === 'other type' ? other : Todo,
					value: edit === 'other row' ? { ...updated, id: 'b' } : updated,
				},
			]);
		expect(signal.aborted).toBe(true);
		await pending;
		expect(handle.getSnapshot()).toMatchObject({
			preview: false,
			error: undefined,
			value: edit === 'remove' ? [] : [updated],
		});
	});

	it('shows the next load’s previews when a feed edit overlapped publish()', async () => {
		vi.useFakeTimers();
		const list = { ...nonemptyTodos, expire: 60_000 };
		const row = createServer().rows[0]!;
		const partial = { ...row, title: 'Preview' };
		const store = createDataStore({
			async transport(_request, _signal, preview) {
				preview?.([partial]);
				return { ok: true, value: [row] };
			},
		});
		const handle = store.read(list);
		await store.publish(list, undefined, []);
		const publication = store.publish(list, undefined, [row]);
		receive(store, [{ remove: other, id: 'z' }]);
		await publication;
		await vi.advanceTimersByTimeAsync(60_001);
		expect(handle.getSnapshot().status).toBe('pending');
		const seen = vi.fn();
		stops.push(handle.subscribe(() => seen(handle.getSnapshot()), { fetch: false }));
		await store.prefetch(list, undefined);
		expect(seen).toHaveBeenCalledWith(expect.objectContaining({ preview: true, value: [partial] }));
		expect(handle.getSnapshot()).toMatchObject({ preview: false, value: [row] });
	});

	it.each([
		['feed', false],
		['feed', true],
		['write', false],
		['write', true],
	] as const)(
		'does not show a removed row from a preview or reply during a %s change (cached: %s)',
		async (source, cached) => {
			vi.useFakeTimers();
			const list = { ...nonemptyTodos, expire: 60_000 };
			const server = createServer();
			const previews: boolean[] = [];
			const store = createDataStore({
				async transport(request, signal, preview) {
					const reply = await server.transport(request, signal);
					if (request.kind !== 'read') return reply;
					if (server.log.length === 1) {
						if (cached) store.invalidate(['list']);
						else receive(store, [{ put: other, value: server.rows[0]! }]);
					} else if (server.log.length === 2 && reply.ok) {
						preview?.(reply.value);
						previews.push(store.read(list).getSnapshot().preview);
						if (source === 'write') await store.write(removeTodo, { id: 'a' });
						else {
							server.rows.pop();
							receive(store, [{ remove: Todo, id: 'a' }]);
						}
						if (cached) await vi.advanceTimersByTimeAsync(60_001);
						previews.push(store.read(list).getSnapshot().preview);
						preview?.(reply.value);
						previews.push(store.read(list).getSnapshot().preview);
					}
					return reply;
				},
			});
			if (cached) {
				await store.publish(list, undefined, []);
				store.invalidate(['list']);
			}
			await store.prefetch(list, undefined);
			expect(previews).toEqual([!cached, false, false]);
			expect(store.read(list).getSnapshot()).toMatchObject({
				status: 'ready',
				value: [],
				stale: false,
			});
		},
	);

	it.each([
		['feed', 'empty', false],
		['write', 'empty', false],
		['feed', 'mixed', false],
		['write', 'mixed', false],
		['feed', 'mixed', true],
		['write', 'mixed', true],
	])(
		'restarts a first read when a %s adds a type omitted by the %s reply (retry: %s)',
		async (source, result, retry) => {
			const server = createServer();
			const list = result === 'empty' ? nonemptyTodos : mixedTodos;
			if (result === 'empty') server.rows.length = 0;
			const held = holdOneReply(server.transport);
			const store = createDataStore({
				async transport(request, signal) {
					if (retry && server.log.length === 0) {
						const reply = await server.transport(request, signal);
						receive(store, [{ put: entity('weather', Todo.one), value: server.rows[0]! }]);
						return reply;
					}
					return held.transport(request, signal);
				},
			});
			held.hold();
			const pending = store.prefetch(list, undefined);
			await held.answered;
			if (source === 'write') await store.write(addTodo, { title: 'New' });
			else {
				const value = { id: 'b', title: 'New', done: false };
				server.rows.push(value);
				receive(store, [{ put: Todo, value }]);
			}
			held.release();
			await pending;
			expect(store.read(list).getSnapshot()).toMatchObject({
				value: server.rows,
				stale: false,
				refreshing: false,
				error: undefined,
			});
		},
	);

	it.each([
		['view', 'feed'],
		['view', 'write'],
		['view', 'tags'],
		['list', 'feed'],
		['list', 'write'],
		['list', 'tags'],
	])('finishes a first %s prefetch despite unrelated changes (%s)', async (type, source) => {
		const list = read({ name: todos.name, output: Todo.list });
		const server = createServer();
		const held = holdOneReply(server.transport);
		const store = createDataStore({
			async transport(request, signal) {
				if (request.kind === 'write') return { ok: true, value: undefined };
				if (server.log.length) throw new Error('offline');
				return held.transport(request, signal);
			},
		});
		const other = entity('other', Todo.one);
		const update = write({ name: 'update', input: Todo.one, invalidates: ['other'] });
		held.hold();
		const waiting =
			type === 'view' ? store.prefetch(todoPages, undefined) : store.prefetch(list, undefined);
		await held.answered;
		if (source === 'tags') {
			const tags = Array.from({ length: 513 }, (_, i) => 'other' + i);
			store.invalidate(tags);
			receive(store, [{ invalidates: tags }]);
		} else {
			for (const title of ['One', 'Two']) {
				const value = { ...server.rows[0]!, title };
				if (source === 'feed') receive(store, [{ put: other, value }]);
				else await store.write(update, value);
			}
		}
		held.release();
		await waiting;
		const handle = type === 'view' ? store.read(todoPages) : store.read(list);
		expect(handle.getSnapshot()).toMatchObject({
			value: server.rows,
			refreshing: false,
			error: undefined,
		});
	});

	it.each([
		['subscriber', 'transport'],
		['subscriber', 'validation'],
		['prefetch', 'transport'],
		['prefetch', 'validation'],
		['resubscribe', 'transport'],
		['resubscribe', 'validation'],
		['during gap', 'transport'],
		['during gap', 'validation'],
		['prefetch after gap', 'transport'],
	])('keeps an observed replacement when a %s joins during %s', async (reader, phase) => {
		const rows = createServer().rows;
		const offline = new Error('offline');
		const started = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const list = {
			...nonemptyTodos,
			output: {
				'~standard': {
					...nonemptyTodos.output['~standard'],
					async validate(value: unknown) {
						if (phase === 'validation') {
							started.resolve();
							await resume.promise;
						}
						return nonemptyTodos.output['~standard'].validate(value);
					},
				},
			},
		};
		let calls = 0;
		const store = createDataStore({
			async transport() {
				if (++calls === 1) store.invalidate(['list']);
				else if (calls === 2) {
					if (phase === 'transport') {
						started.resolve();
						await resume.promise;
					}
					return { ok: true, value: rows };
				}
				throw offline;
			},
		});
		const handle = store.read(list);
		const stop = handle.subscribe(() => {});
		stops.push(stop);
		const waiting = store.prefetch(list, undefined);
		await started.promise;
		if (reader === 'during gap') stop();
		store.invalidate(['weather']);
		if (reader === 'resubscribe' || reader === 'prefetch after gap') stop();
		const prefetch = reader.startsWith('prefetch');
		if (!prefetch) stops.push(handle.subscribe(() => {}));
		const joined = prefetch ? store.prefetch(list, undefined) : undefined;
		resume.resolve();
		await Promise.all([waiting, joined]);
		expect(handle.getSnapshot()).toMatchObject({ value: rows, refreshing: false });
	});

	it.each([
		'direct',
		'feed',
		'matching',
		'removal',
		'cached',
		'cached removal',
		'cached old',
		'cached put',
		'cached remove',
		'cached overflow',
		'empty',
	])('keeps valid rows when an extra membership check fails (%s)', async (source) => {
		const row = createServer().rows[0]!;
		const offline = new Error('offline');
		let calls = 0;
		const store = createDataStore({
			async transport() {
				if (++calls === 1) store.invalidate(['list']);
				else if (calls === 2) {
					if (source === 'cached put') receive(store, [{ put: other, value: row }]);
					else if (source === 'cached remove') receive(store, [{ remove: other, id: row.id }]);
					else if (source === 'cached overflow')
						receive(
							store,
							Array.from({ length: 513 }, (_, i) => ({ remove: other, id: String(i) })),
						);
					else if (source === 'feed') receive(store, [{ invalidates: ['weather'] }]);
					else store.invalidate([source === 'matching' ? Todo.name : 'weather']);
					return { ok: true, value: source === 'empty' ? [] : [row] };
				} else if (calls === 3 && source.endsWith('removal')) {
					receive(store, [{ remove: Todo, id: row.id }]);
				}
				throw offline;
			},
		});
		const handle = store.read(nonemptyTodos);
		if (source.startsWith('cached')) {
			const old =
				source === 'cached' || source === 'cached removal' ? [] : [{ ...row, title: 'Old' }];
			await store.publish(nonemptyTodos, undefined, old);
			store.invalidate(['list']);
		}
		stops.push(handle.subscribe(() => {}));
		await store.prefetch(nonemptyTodos, undefined);
		expect(handle.getSnapshot()).toMatchObject({
			value:
				source === 'matching'
					? undefined
					: source.endsWith('removal') || source === 'empty'
						? []
						: [row],
			error: offline,
			refreshing: false,
			stale: source !== 'matching',
		});
	});

	it.each([
		['feed', 'cached'],
		['write', 'cached'],
		['bulk write', 'cached'],
		['feed tag', 'cached'],
		['direct tag', 'cached'],
		['bulk write', 'mixed'],
		['feed tag', 'mixed'],
		['direct tag', 'mixed'],
		['feed tag', 'uncached mixed'],
		['direct tag', 'uncached mixed'],
		['offline', 'mixed'],
		['unrelated tag', 'static'],
		['feed', 'restored'],
		['write', 'restored'],
	])(
		'checks a replacement for a first row added during the request (%s, %s)',
		async (source, base) => {
			const server = createServer();
			if (base === 'cached' || base === 'restored') server.rows.length = 0;
			const cached = server.rows.slice();
			// The first row selects "other". A Todo tag can affect membership
			// without invalidating the new title of this row.
			if (source === 'offline') server.rows[0] = { ...cached[0]!, title: 'New' };
			const first = holdOneReply(server.transport);
			const retry = holdOneReply(first.transport);
			const list = base.endsWith('mixed')
				? mixedTodos
				: base === 'static'
					? read({ name: todos.name, output: Todo.list, tags: ['list'], fresh: 60_000 })
					: { ...nonemptyTodos, restore: 'concurrent' as const };
			const unlock = Promise.withResolvers<string>();
			const key = 'a session secret of at least sixteen bytes';
			const persist = { storage: memoryStorage(), partition: 'ada', key };
			if (base === 'restored') {
				const saved = createDataStore({ persist, transport: server.transport });
				await saved.prefetch(nonemptyTodos, undefined);
				await saved.dispose();
			}
			let offline = false;
			const store = createDataStore({
				persist: base === 'restored' ? { ...persist, key: () => unlock.promise } : undefined,
				async transport(request, signal) {
					if (offline) throw new Error('offline');
					return retry.transport(request, signal);
				},
			});
			if (base !== 'restored' && base !== 'uncached mixed') {
				await store.publish(list, undefined, cached);
				store.invalidate(['list']);
			}
			first.hold();
			const waiting = store.prefetch(list, undefined);
			await first.answered;
			retry.hold();
			store.invalidate(['list']);
			await retry.answered;
			if (base === 'restored') {
				unlock.resolve(key);
				await vi.waitFor(() => expect(store.read(list).getSnapshot().value).toEqual([]));
			}
			if (source === 'write') await store.write(addTodo, { title: 'New' });
			else if (source === 'bulk write') {
				const add = write({ name: addTodo.name, input: addTodo.input, invalidates: [Todo.name] });
				await store.write(add, { title: 'New' });
			} else if (source !== 'unrelated tag' && source !== 'offline') {
				const value = { id: 'b', title: 'New', done: false };
				server.rows.push(value);
				if (source === 'direct tag') store.invalidate([Todo.name]);
				else if (source === 'feed tag') receive(store, [{ invalidates: [Todo.name] }]);
				else receive(store, [{ put: Todo, value }]);
			} else {
				receive(store, [{ invalidates: [source === 'offline' ? Todo.name : 'weather'] }]);
				offline = true;
			}
			first.release();
			retry.release();
			await waiting;
			expect(store.read(list).getSnapshot()).toMatchObject({
				value: server.rows,
				stale: source === 'offline',
				error: source === 'offline' ? new Error('offline') : undefined,
			});
			await store.dispose();
		},
	);

	it('includes a task reopened during a replacement prefetch of open tasks', async () => {
		const server = createServer();
		const task = server.rows[0]!;
		task.done = true;
		const held = holdOneReply(async (request, signal) => {
			if (request.kind === 'write') return server.transport(request, signal);
			return { ok: true, value: server.rows.filter((row) => !row.done) };
		});
		const store = createDataStore({ transport: held.transport });
		await store.publish(nonemptyTodos, undefined, []);
		store.invalidate(['list']);
		const pending = store.prefetch(nonemptyTodos, undefined);
		held.hold();
		store.invalidate(['list']);
		await held.answered;
		await store.write(setDone, { id: task.id, done: false });
		held.release();
		await pending;
		expect(store.read(nonemptyTodos).getSnapshot()).toMatchObject({
			value: [{ ...task, done: false }],
			stale: false,
		});
	});

	it.each(['starts a read', 'joins a refresh', 'is replaced by a refresh'])(
		'keeps a confirmed deletion out of an empty list when a prefetch %s',
		async (order) => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			const handle = store.read(nonemptyTodos);
			await store.publish(nonemptyTodos, undefined, []);
			store.invalidate(['list']);
			held.hold();
			let refresh = order === 'joins a refresh' ? handle.refresh() : undefined;
			const pending = store.prefetch(nonemptyTodos, undefined).then(() => handle.getSnapshot());
			if (order === 'is replaced by a refresh') refresh = handle.refresh();
			await held.answered;
			await store.write(removeTodo, { id: 'a' });
			held.release();
			expect(await pending).toMatchObject({ value: [], error: undefined, stale: false });
			if (refresh) await refresh;
		},
	);

	it.each([
		['subscriber', 'removal'],
		['refresh', 'write'],
		['subscriber joined by prefetch', 'tag'],
		['subscriber joined by prefetch', 'tag overflow'],
		['refresh joined by prefetch', 'write'],
	])('rechecks an empty list after a %s misses a %s', async (start, change) => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const store = createDataStore({ transport: held.transport });
		const handle = store.read(nonemptyTodos);
		await store.publish(nonemptyTodos, undefined, []);
		store.invalidate(['list']);
		held.hold();
		const refresh = start.startsWith('refresh') ? handle.refresh() : undefined;
		if (!refresh) stops.push(handle.subscribe(() => {}));
		await held.answered;
		if (change === 'write') await store.write(removeTodo, { id: 'a' });
		else {
			server.rows.pop();
			if (change === 'tag overflow')
				receive(store, [
					{ invalidates: [...Array.from({ length: 513 }, (_, i) => String(i)), Todo.name] },
				]);
			else
				receive(store, [change === 'tag' ? { invalidates: ['todo'] } : { remove: Todo, id: 'a' }]);
		}
		const joined = start.includes('prefetch')
			? store.prefetch(nonemptyTodos, undefined)
			: undefined;
		held.release();
		if (joined || refresh) await (joined ?? refresh);
		else await vi.waitFor(() => expect(handle.getSnapshot().refreshing).toBe(false));
		expect(handle.getSnapshot()).toMatchObject({ value: [], stale: false, error: undefined });
	});

	it.each([
		['removal', 'publication'],
		['tag', 'publication'],
		['removal', 'replica publication'],
		['removal', 'replica stale publication'],
		['tag', 'replica publication'],
		['tag', 'replica tied publication'],
		['removal', 'prefetch'],
		['removal', 'refresh'],
		['removal', 'replica prefetch'],
		['tag', 'prefetch'],
		['tag', 'refresh'],
		['tag', 'replica prefetch'],
		['write', 'prefetch'],
		['write', 'refresh'],
		['write', 'replica prefetch'],
	])('ignores an earlier %s that finishes validating during a %s', async (change, request) => {
		const server = createServer();
		const tied = request === 'replica tied publication';
		const stale = request === 'replica stale publication';
		const published = stale
			? [...server.rows, { ...server.rows[0]!, id: 'b' }]
			: tied
				? [{ ...server.rows[0]!, title: 'Old' }]
				: server.rows;
		const held = holdOneReply(async (request, signal) => {
			if (!tied && !stale && server.log.includes('list')) throw new Error('offline');
			return server.transport(request, signal);
		});
		const applied = Promise.withResolvers<void>();
		const publishing = request.endsWith('publication') ? Promise.withResolvers<void>() : undefined;
		const validating = Promise.withResolvers<void>();
		const stream = feed({
			name: 'todos.delayed',
			event: {
				'~standard': {
					version: 1,
					vendor: 'test',
					async validate(value) {
						validating.resolve();
						await (publishing?.promise ?? held.answered);
						return { value: String(value) };
					},
				},
			},
			changes(id) {
				applied.resolve();
				return change === 'removal' ? { remove: Todo, id } : { invalidates: ['todo'] };
			},
			covers: ['todo'],
		});
		const listener: Listener = async function* (_, signal) {
			yield { event: 'b' };
			if (!signal.aborted)
				await new Promise<void>((done) => signal.addEventListener('abort', () => done()));
		};
		const remove = { ...removeTodo, output: stream.event };
		const options = { transport: held.transport, listen: listener };
		let store: DataStore;
		const now =
			publishing && request.startsWith('replica')
				? vi.spyOn(performance, 'now').mockReturnValue(performance.now())
				: undefined;
		if (now) stops.push(() => now.mockRestore());
		if (request.startsWith('replica')) {
			const contracts = [stream, remove, nonemptyTodos];
			const owner = createDataOwner({ ...options, contracts });
			const { port1, port2 } = new MessageChannel();
			owner.connect(port1);
			store = createReplica(port2, { contracts });
			stops.push(() => {
				void store.dispose();
				owner.disconnect(port1);
				port1.close();
				port2.close();
			});
		} else store = createDataStore(options);
		const list = publishing
			? {
					...nonemptyTodos,
					output: {
						'~standard': {
							...nonemptyTodos.output['~standard'],
							async validate(value: unknown) {
								if (value === published) {
									publishing.resolve();
									await applied.promise;
								}
								return nonemptyTodos.output['~standard'].validate(value);
							},
						},
					},
				}
			: nonemptyTodos;
		await store.publish(list, undefined, []);
		store.invalidate(['list']);
		let writing;
		if (change === 'write') {
			server.rows.push({ id: 'b', title: 'Brine', done: false });
			writing = store.write(remove, { id: 'b' });
		} else stops.unshift(listen(store, stream).subscribe(() => {}));
		await validating.promise;
		held.hold();
		const handle = store.read(list);
		const refresh = request === 'refresh' ? handle.refresh() : undefined;
		const pending = store.prefetch(list, undefined);
		if (publishing) {
			await held.answered;
			if (request === 'replica publication' || stale) now!.mockReturnValue(performance.now() + 10);
			await store.publish(list, undefined, published);
		}
		await (writing ?? applied.promise);
		held.release();
		await Promise.all([refresh, pending]);
		expect(handle.getSnapshot()).toMatchObject({
			value: server.rows,
			stale: false,
			refreshing: false,
			error: undefined,
		});
	});

	it.each([
		['none', 'peer'],
		['unrelated tag', 'peer'],
		['unrelated tag', 'failure'],
		['before failure', 'peer'],
		['before failure', 'failure'],
		['on failure', 'peer'],
		['unrelated after', 'failure'],
		['removal after', 'failure'],
		['overflow', 'failure'],
		['two peers', 'failure'],
		['before success', 'peer'],
		['before success', 'success'],
		['after success', 'success'],
		['write after success', 'success'],
		['before peer and success', 'success'],
		['before peer and failure', 'failure'],
		['second invalidation', 'peer'],
		['second refresh', 'peer'],
		['second feed invalidation', 'peer'],
		['second refused publication', 'peer'],
		['second interrupted publication', 'peer'],
	])(
		'checks a peer list for missed removals after a prefetch settles (%s, %s first)',
		async (when, first) => {
			const row = { id: 'a', title: 'Tides', done: false };
			const marker = read({ name: 'marker', output: schema<number>((value) => value === 1) });
			const contracts = [nonemptyTodos, marker, removeTodo];
			const pending = Promise.withResolvers<{ ok: true; value: TodoItem[] }>();
			const replaced = when.startsWith('second');
			const deliver = Promise.withResolvers<void>();
			let offline = false;
			let calls = 0;
			const owner = createDataOwner({
				contracts,
				async transport({ name, kind }) {
					if (kind === 'write') return { ok: true, value: undefined };
					if (name === marker.name) return { ok: true, value: 1 };
					if (offline) throw new Error('offline');
					if (++calls < 3 || (replaced && calls === 4)) return pending.promise;
					// A peer that also saw the write must recheck. Only its old reply can arrive.
					if (when === 'write after success' && calls === 4) throw new Error('offline');
					if (when === 'two peers' && calls === 3) return { ok: true, value: [] };
					await deliver.promise;
					return { ok: true, value: [row] };
				},
			});
			function connect() {
				const { port1, port2 } = new MessageChannel();
				owner.connect(port1);
				const store = createReplica(port2, { contracts });
				stops.push(() => {
					void store.dispose();
					owner.disconnect(port1);
					port1.close();
					port2.close();
				});
				return store;
			}
			const reader = connect();
			const peer = connect();
			const handle = reader.read(nonemptyTodos);
			const start = Date.now();
			const now = vi.spyOn(Date, 'now').mockReturnValue(start);
			stops.push(() => now.mockRestore());
			if (when === 'write after success') await peer.publish(nonemptyTodos, undefined, []);
			await reader.publish(nonemptyTodos, undefined, []);
			reader.invalidate(['list']);
			const waiting = reader.prefetch(nonemptyTodos, undefined);
			const flush = () => reader.read(marker).refresh();
			await flush();
			reader.invalidate(['list']);
			await flush();
			expect(handle.getSnapshot()).toMatchObject({ value: [], refreshing: true });
			const remove = () => receive(reader, [{ remove: Todo, id: 'a' }]);
			const newer = when.startsWith('before peer');
			if (newer) remove();
			now.mockReturnValue(start + 1);
			if (when === 'two peers') {
				await peer.read(nonemptyTodos).refresh();
				await flush();
			}
			const refresh = peer.read(nonemptyTodos).refresh();
			await peer.read(marker).refresh();
			const answer = async () => {
				deliver.resolve();
				await refresh;
				await flush();
			};
			if (first === 'peer') await answer();
			if (replaced) {
				now.mockReturnValue(start + 2);
				if (when === 'second refresh') void handle.refresh();
				else if (when === 'second feed invalidation') receive(reader, [{ invalidates: ['list'] }]);
				else if (when.endsWith('publication')) {
					const invalid = reader.publish(nonemptyTodos, undefined, [{ ...row, title: '' }]);
					if (when === 'second interrupted publication') reader.invalidate(['list']);
					await expect(invalid).rejects.toThrow();
				} else reader.invalidate(['list']);
				await flush();
				expect(handle.getSnapshot()).toMatchObject({ value: [row], refreshing: true, stale: true });
				pending.reject(new Error('offline'));
				await waiting;
				expect(handle.getSnapshot()).toMatchObject({
					value: [row],
					refreshing: false,
					stale: true,
					error: new Error('offline'),
				});
				return;
			}
			if (when === 'unrelated tag') receive(reader, [{ invalidates: ['weather'] }]);
			if (when === 'before failure' || when === 'before success' || when === 'two peers') remove();
			if (when === 'on failure') {
				const stop = handle.subscribe(
					() => {
						if (handle.getSnapshot().error) {
							stop();
							remove();
						}
					},
					{ fetch: false },
				);
				stops.unshift(stop);
			}
			const success = when.includes('success');
			offline = when === 'unrelated tag' && first === 'failure';
			if (success) pending.resolve({ ok: true, value: [] });
			else pending.reject(new Error('offline'));
			await waiting;
			if (offline)
				expect(handle.getSnapshot()).toMatchObject({ stale: true, error: new Error('offline') });
			await flush();
			if (when === 'unrelated after') receive(reader, [{ invalidates: ['weather'] }]);
			if (when === 'write after success') await reader.write(removeTodo, { id: 'a' });
			if (when === 'removal after' || when === 'overflow' || when === 'after success') remove();
			if (when === 'overflow')
				receive(reader, [{ invalidates: Array.from({ length: 515 }, (_, i) => String(i)) }]);
			if (first !== 'peer') await answer();
			// A peer request that predates the tag can also omit the first row of a type.
			const outdated = offline || (!newer && when !== 'none' && !when.startsWith('unrelated'));
			expect(handle.getSnapshot()).toMatchObject({
				value: outdated ? [] : [row],
				error: outdated && when !== 'two peers' && !success ? new Error('offline') : undefined,
			});
			// A new request after the change can show the row again.
			offline = false;
			now.mockReturnValue(start + 2);
			await peer.read(nonemptyTodos).refresh();
			await flush();
			expect(handle.getSnapshot()).toMatchObject({ value: [row], error: undefined });
		},
	);

	it('accepts a prefetch started by the same event that removed a row', async () => {
		let online = true;
		const { store, server } = setup(async () => {
			if (!online) throw new Error('offline');
			online = false;
			return { ok: true, value: server.rows };
		});
		await store.publish(nonemptyTodos, undefined, []);
		store.invalidate(['list']);
		const pending = store.prefetch(nonemptyTodos, undefined);
		receive(store, [{ remove: Todo, id: 'b' }, { invalidates: ['list'] }]);
		await pending;
		expect(store.read(nonemptyTodos).getSnapshot()).toMatchObject({
			value: server.rows,
			error: undefined,
		});
	});

	it.each([
		'published empty',
		'emptied by a feed',
		'refreshed after removal',
		'expired after removal',
		'invalidated by tag',
	])('keeps removals out of a replacement prefetch for a list %s', async (start) => {
		vi.useFakeTimers();
		const list = { ...nonemptyTodos, expire: 10 };
		const empty = start !== 'emptied by a feed' && start !== 'refreshed after removal';
		const hold = Promise.withResolvers<void>();
		const { store, server } = setup(async () => {
			const value = server.rows.slice();
			await hold.promise;
			return { ok: true, value };
		});
		await store.publish(list, undefined, empty ? [] : server.rows.slice());
		const handle = store.read(list);
		if (!empty) stops.push(handle.subscribe(() => {}));
		vi.advanceTimersByTime(1);
		store.invalidate(['list']);
		const pending = store.prefetch(list, undefined);
		server.rows.splice(0, 1, { id: 'b', title: 'Amber', done: false });
		if (empty) store.invalidate(['list']);
		else receive(store, [{ remove: Todo, id: 'a' }]);
		if (start === 'refreshed after removal') void handle.refresh();
		await vi.advanceTimersByTimeAsync(0);
		server.rows.pop();
		if (start === 'invalidated by tag') receive(store, [{ invalidates: ['todo'] }]);
		else receive(store, [{ remove: Todo, id: 'b' }]);
		if (start === 'expired after removal') vi.advanceTimersByTime(9);
		hold.resolve();
		await pending;
		expect(handle.getSnapshot()).toMatchObject({
			value: [],
			refreshing: false,
			stale: false,
			error: undefined,
		});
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
