/**
 * Feeds: server events that keep a store's loaded values current. The store
 * listens while anything observes a feed, shares one connection, applies each
 * event to every read that holds its records, and reloads what it may have
 * missed.
 */
import * as devalue from 'devalue';
import { installTestClock } from 'octane/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createDataOwner,
	createDataStore,
	createReplica,
	entity,
	feed,
	listen,
	pubSubListener,
	read,
	receive,
	serverListener,
	view,
	webSocketListener,
	write,
	type FeedChange,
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

	const current = { id: 'a', title: 'Current', done: false };
	const other = { ...todos, name: 'other', fresh: Infinity };

	/** Hold validation until the test has let the overlapping requests finish. */
	function buffered(
		change: (value: TodoItem) => FeedChange | FeedChange[],
		transport: Transport,
		shared = false,
		additional?: Listener,
	) {
		const sent = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const validating = Promise.withResolvers<void>();
		const applied = Promise.withResolvers<void>();
		const events = feed({
			name: todoChanges.name,
			covers: [],
			event: {
				'~standard': {
					...Todo.one['~standard'],
					async validate(value: unknown) {
						validating.resolve();
						await release.promise;
						return Todo.one['~standard'].validate(value);
					},
				},
			},
			changes(value) {
				applied.resolve();
				return change(value);
			},
		});
		const stream = serverListener(async function* () {
			yield devalue.stringify({ event: { ...current, title: 'Earlier' } });
			await closed.promise;
		});
		const listenTo: Listener = (request, signal) =>
			(additional && request.name !== events.name ? additional : stream)(request, signal);
		const options = {
			async transport(...args: Parameters<Transport>) {
				sent.resolve();
				await validating.promise;
				return transport(...args);
			},
			listen: listenTo,
		};
		function replica() {
			const contracts = [events, todoPages];
			const owner = createDataOwner({ ...options, contracts });
			const { port1, port2 } = new MessageChannel();
			owner.connect(port1);
			stops.push(() => (owner.disconnect(port1), port1.close(), port2.close()));
			return createReplica(port2, { contracts });
		}
		const store = shared ? replica() : createDataStore(options);
		return {
			store,
			sent: sent.promise,
			start() {
				stops.push(listen(store, events).subscribe(() => {}));
			},
			apply() {
				release.resolve();
				return applied.promise;
			},
			dispose() {
				release.resolve();
				closed.resolve();
				return store.dispose();
			},
		};
	}

	it.each([
		'put',
		'matching put',
		'remove',
		'shared put',
		'shared matching put',
		'shared remove',
		'shared list',
		'failed refresh',
	])('checks a buffered %s that finishes validation after a list refresh', async (change) => {
		const matches = change.endsWith('matching put');
		let offline = false;
		const pending = Promise.withResolvers<void>();
		const { store, start, apply, dispose } = buffered(
			(value) => {
				if (matches) return { put: Todo, value: { ...current } };
				if (change === 'shared list') return { read: other, value: [value] };
				return change.endsWith('remove') ? { remove: Todo, id: value.id } : { put: Todo, value };
			},
			async () => {
				if (!offline) return { ok: true, value: [current] };
				await pending.promise;
				return { ok: false, code: 'offline' };
			},
		);
		const list = store.read({ ...todos, fresh: Infinity });
		try {
			if (change === 'shared remove') await store.publish(todos, undefined, [current]);
			if (change === 'shared list') await store.publish(other, undefined, [current]);
			const refreshing = change === 'shared remove' ? undefined : list.refresh();
			const page = store.read({ ...todoPages, fresh: Infinity }, undefined);
			const shared = change.startsWith('shared') ? page.refresh() : undefined;
			start();
			await Promise.all([refreshing, shared]);
			offline = change === 'failed refresh';
			const retry = offline ? list.refresh() : undefined;
			await apply();
			pending.resolve();
			await retry;
			if (shared) expect(page.getSnapshot()).toMatchObject({ value: [current], stale: !matches });
			if (change === 'shared list')
				expect(store.read(other).getSnapshot()).toMatchObject({ value: [current], stale: true });
			if (offline) expect(list.getSnapshot().error).toMatchObject({ code: 'offline' });
			expect(list.getSnapshot()).toMatchObject({ value: [current], stale: !matches });
		} finally {
			await dispose();
		}
	});

	it.each(['1', 1])(
		'keeps an empty join confirmed by a buffered removal recheck (key %j)',
		async (parentId) => {
			const tasks = view({
				name: 'tasks',
				of: entity('task', schema<TodoItem & { parentId: string | number }>(isTodo)),
				order: [['title', 'asc']],
				with: { parent: [Todo, 'parentId'] },
				tags: ['tasks'],
				fresh: Infinity,
			});
			const task = { ...current, id: 'b', parentId };
			let parent: TodoItem | null = { ...current, id: String(parentId) };
			const { store, start, apply, dispose } = buffered(
				() => ({ remove: Todo, id: String(parentId) }),
				async () => ({ ok: true, value: [{ ...task, parent }] }),
			);
			try {
				const page = store.read(tasks);
				const refreshed = page.refresh();
				start();
				await refreshed;
				expect(page.getSnapshot().value?.[0]?.parent).toEqual(parent);
				stops.push(page.subscribe(() => {}));
				parent = null;
				await apply();
				await settle();
				expect(page.getSnapshot()).toMatchObject({ stale: false, refreshing: false });
				expect(page.getSnapshot().value).toEqual([task]);
				store.invalidate(['tasks']);
				await settle();
				expect(page.getSnapshot()).toMatchObject({ stale: false, refreshing: false });
				expect(page.getSnapshot().value).toEqual([task]);
			} finally {
				await dispose();
			}
		},
	);

	it.each(['neither', 'first', 'second'])(
		'rechecks a buffered insert when %s view refreshed later',
		async (later) => {
			const { store, start, apply, dispose } = buffered(
				(value) => ({ put: Todo, value }),
				async () => ({ ok: true, value: [] }),
			);
			try {
				const first = store.read({ ...todoPages, fresh: Infinity });
				const second = store.read({ ...todoPages, name: 'second', fresh: Infinity });
				const refreshing = Promise.all([first.refresh(), second.refresh()]);
				start();
				await refreshing;
				for (const page of [first, second])
					expect(page.getSnapshot()).toMatchObject({ stale: false });
				if (later === 'first') await first.refresh();
				if (later === 'second') await second.refresh();
				await apply();
				expect(first.getSnapshot()).toMatchObject({ value: [], stale: later !== 'first' });
				expect(second.getSnapshot()).toMatchObject({ value: [], stale: later !== 'second' });
			} finally {
				await dispose();
			}
		},
	);

	it.each([
		'remove',
		'list then remove',
		'failed list then remove',
		'fallback',
		'retry',
		'newer refresh',
	])('rechecks a buffered %s with a concurrent request', async (change) => {
		const pending = Promise.withResolvers<void>();
		let requests = 0;
		const removal = change.endsWith('remove');
		const late = change === 'failed list then remove';
		const { store, start, apply, dispose } = buffered(
			(value) => {
				if (!removal) return { read: other, value: [value] };
				const remove = { remove: Todo, id: value.id };
				return change === 'remove' ? remove : [{ read: other, value: [current] }, remove];
			},
			async ({ name }) => {
				if (name === other.name) {
					if (++requests > 1) return { ok: true, value: [] };
					await pending.promise;
					if (!removal || late) return { ok: false, code: 'offline' };
				}
				return { ok: true, value: [current] };
			},
		);
		try {
			const page = store.read({ ...todoPages, fresh: Infinity });
			const list = store.read(other);
			const refreshed = page.refresh();
			let slow = late ? undefined : list.refresh();
			start();
			await refreshed;
			slow ??= list.refresh();
			await apply();
			let retry: Promise<void> | undefined;
			if (change === 'retry') {
				const stop = page.subscribe(() => {
					if (!page.getSnapshot().stale) return;
					stop();
					retry = list.refresh();
				});
				stops.push(stop);
			}
			if (change === 'newer refresh') await page.refresh();
			pending.resolve();
			await slow;
			await retry;
			if (change !== 'retry')
				expect(page.getSnapshot()).toMatchObject({
					value: [current],
					stale: change !== 'newer refresh',
				});
			if (removal || change === 'retry')
				expect(list.getSnapshot()).toMatchObject({ value: [], stale: late });
			else {
				expect(list.getSnapshot()).toMatchObject({ value: [current], stale: true });
				expect(list.getSnapshot().error).toMatchObject({ code: 'offline' });
			}
		} finally {
			pending.resolve();
			await dispose();
		}
	});

	it.each(['remove', 'put'])(
		'rechecks a buffered %s only when a lower page shifts',
		async (change) => {
			const server = createServer();
			server.rows.splice(
				0,
				1,
				current,
				...Array.from({ length: 30 }, (_, i) => ({
					...current,
					id: String(i),
					title: 'Todo ' + i,
				})),
			);
			const { store, start, apply, dispose } = buffered(
				(value) => (change === 'remove' ? { remove: Todo, id: value.id } : { put: Todo, value }),
				server.transport,
			);
			try {
				const pages = { ...todoPages, fresh: Infinity };
				const first = store.read(pages, { offset: 0, limit: 1 });
				const next = store.read(pages, { offset: 25, limit: 1 });
				const loaded = Promise.all([first.refresh(), next.refresh()]);
				start();
				await loaded;
				expect(next.getSnapshot()).toMatchObject({ stale: false });
				await apply();
				expect(next.getSnapshot()).toMatchObject({ stale: change === 'remove' });
			} finally {
				await dispose();
			}
		},
	);

	const items = read({
		name: todos.name,
		output: todos.output,
		entities: (rows) => (rows.length ? Todo.from(rows) : []),
		tags: ['filter'],
		fresh: Infinity,
	});

	it.each(['first selection', 'view eviction', 'offline after eviction'])(
		'keeps a matching shared row against an older list reply (%s)',
		async (mode) => {
			const evicted = mode !== 'first selection';
			const offline = mode === 'offline after eviction';
			const clock = installTestClock();
			const pending = Promise.withResolvers<void>();
			let requests = 0;
			const { store, start, apply, dispose } = buffered(
				() => ({ read: other, value: [current] }),
				async ({ name }) => {
					if (name === todos.name && ++requests === 1) {
						await pending.promise;
						return { ok: true, value: [{ ...current, title: 'Earlier' }] };
					}
					if (name === todos.name && offline) return { ok: false, code: 'offline' };
					return { ok: true, value: [current] };
				},
			);
			try {
				store.read(other);
				const page = store.read({ ...todoPages, fresh: Infinity, keep: 10 });
				await store.publish(items, undefined, evicted ? [current] : []);
				const list = store.read(items);
				const refreshed = page.refresh();
				const slow = list.refresh();
				start();
				await refreshed;
				await apply();
				if (evicted) {
					await clock.advance(10);
					expect(page.getSnapshot().value).toBeUndefined();
				}
				pending.resolve();
				await slow;
				if (!evicted) expect(page.getSnapshot()).toMatchObject({ value: [current], stale: false });
				expect(list.getSnapshot()).toMatchObject({ value: [current], stale: offline });
				if (offline) expect(list.getSnapshot().error).toMatchObject({ code: 'offline' });
			} finally {
				pending.resolve();
				await dispose();
				clock.uninstall();
			}
		},
	);

	it.each([
		'write reply',
		'write reply after put recheck',
		'write reply after insert recheck',
		'write reply after removal recheck',
		'write reply after list recheck',
		'validating write reply after list',
		'failed refresh fallback',
		'failed refresh fallback after list',
	])('keeps the confirmed row when a buffered change precedes an older %s', async (mode) => {
		const earlier = { ...current, title: 'Old list' };
		const conflict = mode.endsWith('recheck');
		let confirmed = current;
		const pending = Promise.withResolvers<void>();
		const validating = mode.startsWith('validating') ? Promise.withResolvers<void>() : undefined;
		const replied = Promise.withResolvers<void>();
		const { listener, connections } = scripted();
		const { store, start, apply, dispose, sent } = buffered(
			(value) => {
				if (mode.endsWith('after list')) return { read: other, value: [current] };
				if (mode === 'write reply after removal recheck') return { remove: Todo, id: value.id };
				if (mode === 'write reply after list recheck') return { read: other, value: [value] };
				return { put: Todo, value: conflict ? value : current };
			},
			async ({ kind, name }) => {
				if (name === todoPages.name) {
					const absent = mode === 'write reply after insert recheck' && confirmed === current;
					return { ok: true, value: absent ? [] : [confirmed] };
				}
				await (validating ? replied : pending).promise;
				if (kind !== 'write') return { ok: false, code: 'offline' };
				return {
					ok: true,
					value: undefined,
					refreshed: [{ name: items.name, input: undefined, value: [earlier] }],
				};
			},
			false,
			listener,
		);
		const page = store.read({ ...todoPages, fresh: Infinity });
		const list = store.read(
			validating
				? {
						...items,
						output: {
							'~standard': {
								...items.output['~standard'],
								async validate(value: unknown) {
									if (Array.isArray(value) && value.length) {
										validating.resolve();
										await pending.promise;
									}
									return items.output['~standard'].validate(value);
								},
							},
						},
					}
				: items,
		);
		try {
			if (mode.includes('after list')) store.read(other);
			const first = page.refresh();
			await sent;
			let slow: Promise<unknown> | undefined;
			if (!mode.startsWith('failed')) {
				await store.publish(items, undefined, []);
				stops.push(list.subscribe(() => {}));
				const update = write({ name: 'update', input: addTodo.input, invalidates: ['filter'] });
				slow = store.write(update, { title: 'New' });
			} else {
				const saved = feed({
					name: 'saved',
					covers: [],
					event: Todo.one,
					changes: (value) => ({ read: items, value: [value] }),
				});
				const feedHandle = listen(store, saved);
				stops.push(
					feedHandle.subscribe(() => {
						if (feedHandle.getSnapshot().status === 'live') slow = list.refresh();
					}),
				);
				connections[0]!.send({ event: earlier });
				await settle();
			}
			start();
			await first;
			if (validating) {
				replied.resolve();
				await validating.promise;
				await slow;
			}
			if (conflict) {
				confirmed = { ...current, title: 'Rechecked' };
				stops.push(page.subscribe(() => {}));
			}
			await apply();
			if (conflict)
				await vi.waitFor(() =>
					expect(page.getSnapshot()).toMatchObject({ value: [confirmed], stale: false }),
				);
			pending.resolve();
			await slow;
			await settle();
			expect(page.getSnapshot()).toMatchObject({ value: [confirmed], stale: false });
			expect(list.getSnapshot().value).toEqual([confirmed]);
		} finally {
			pending.resolve();
			await dispose();
		}
	});

	it('keeps a rechecked insert when a removal arrived during delayed validation', async () => {
		const earlier = { ...current, title: 'Old list' };
		const rechecked = { ...current, title: 'Rechecked' };
		let confirmed = current;
		const pending = Promise.withResolvers<void>();
		const validating = Promise.withResolvers<void>();
		const replied = Promise.withResolvers<void>();
		const { store, sent, start, apply, dispose } = buffered(
			(value) => ({ put: Todo, value }),
			async ({ kind, name }) => {
				if (name === todoPages.name) return { ok: true, value: [confirmed] };
				await replied.promise;
				if (kind !== 'write') return { ok: false, code: 'offline' };
				return {
					ok: true,
					value: undefined,
					refreshed: [{ name: items.name, input: undefined, value: [earlier] }],
				};
			},
		);
		const list = store.read({
			...items,
			output: {
				'~standard': {
					...items.output['~standard'],
					async validate(value: unknown) {
						if (Array.isArray(value) && value.length) {
							validating.resolve();
							await pending.promise;
						}
						return items.output['~standard'].validate(value);
					},
				},
			},
		});
		try {
			const page = store.read({ ...todoPages, fresh: Infinity });
			const first = page.refresh();
			await sent;
			await store.publish(items, undefined, []);
			stops.push(list.subscribe(() => {}));
			const remove = write({
				name: 'remove',
				input: setDone.input,
				removes: Todo,
				invalidates: ['filter'],
			});
			const slow = store.write(remove, { id: current.id, done: false });
			start();
			await first;
			replied.resolve();
			await validating.promise;
			await slow;
			expect(page.getSnapshot().value).toEqual([]);
			confirmed = rechecked;
			stops.push(page.subscribe(() => {}));
			await apply();
			await vi.waitFor(() =>
				expect(page.getSnapshot()).toMatchObject({ value: [rechecked], stale: false }),
			);
			pending.resolve();
			await settle();
			expect(page.getSnapshot()).toMatchObject({ value: [rechecked], stale: false });
			expect(list.getSnapshot()).toMatchObject({ value: [rechecked], stale: true });
		} finally {
			replied.resolve();
			pending.resolve();
			await dispose();
		}
	});

	it('keeps a rechecked insert when an older write reply edits the same record', async () => {
		const earlier = { ...current, title: 'Old list' };
		const rechecked = { ...current, title: 'Rechecked' };
		let confirmed: TodoItem | undefined;
		let pageLoads = 0;
		const pending = Promise.withResolvers<void>();
		const { store, sent, start, apply, dispose } = buffered(
			(value) => ({ put: Todo, value }),
			async ({ kind, name }) => {
				if (name === todoPages.name) {
					if (++pageLoads > 2) return { ok: false, code: 'offline' };
					return { ok: true, value: confirmed ? [confirmed] : [] };
				}
				await pending.promise;
				if (kind !== 'write') return { ok: false, code: 'offline' };
				return {
					ok: true,
					value: undefined,
					refreshed: [{ name: items.name, input: undefined, value: [earlier] }],
				};
			},
		);
		try {
			const page = store.read({ ...todoPages, fresh: Infinity });
			const list = store.read(items);
			const first = page.refresh();
			await sent;
			await store.publish(items, undefined, []);
			stops.push(list.subscribe(() => {}));
			const patch = write({
				name: 'patch',
				input: setDone.input,
				patches: Todo,
				invalidates: ['filter'],
			});
			const writing = store.write(patch, { id: current.id, done: false });
			start();
			await first;
			confirmed = rechecked;
			stops.push(page.subscribe(() => {}));
			await apply();
			await vi.waitFor(() =>
				expect(page.getSnapshot()).toMatchObject({ value: [rechecked], stale: false }),
			);
			pending.resolve();
			await writing;
			await settle();
			expect(page.getSnapshot().value).toEqual([rechecked]);
			expect(list.getSnapshot().value).toEqual([rechecked]);
		} finally {
			pending.resolve();
			await dispose();
		}
	});

	it('keeps a rechecked row omitted by an older filtered write reply', async () => {
		const filtered = view({
			name: 'done',
			of: Todo,
			order: [['title', 'asc']],
			where: (row) => row.done,
			tags: ['filter'],
			fresh: Infinity,
		});
		const pending = Promise.withResolvers<void>();
		const rechecked = { ...current, done: true };
		let confirmed = current;
		const { store, sent, start, apply, dispose } = buffered(
			(value) => ({ read: other, value: [value] }),
			async (request) => {
				if (request.kind === 'write') {
					await pending.promise;
					return {
						ok: true,
						value: undefined,
						refreshed: [{ ...request.refresh![0]!, value: [] }],
					};
				}
				if (request.name === filtered.name)
					return { ok: true, value: confirmed.done ? [confirmed] : [] };
				return { ok: true, value: [confirmed] };
			},
		);
		try {
			store.read(other);
			const page = store.read({ ...todoPages, fresh: Infinity });
			const done = store.read(filtered);
			const first = page.refresh();
			await sent;
			const loaded = observed(done);
			const update = write({ name: 'update', input: addTodo.input, invalidates: ['filter'] });
			const writing = store.write(update, { title: 'New' });
			start();
			await first;
			await loaded;
			confirmed = rechecked;
			const stop = page.subscribe(() => {});
			stops.push(stop);
			await apply();
			await vi.waitFor(() => expect(done.getSnapshot().value).toEqual([rechecked]));
			stop();
			pending.resolve();
			await writing;
			await settle();
			for (const handle of [page, done]) expect(handle.getSnapshot().value).toEqual([rechecked]);
		} finally {
			pending.resolve();
			await dispose();
		}
	});

	it.each(['local put', 'owner put', 'owner remove', 'owner matching put'])(
		'rechecks a buffered %s without cancelling a later refresh',
		async (mode) => {
			const pending = Promise.withResolvers<void>();
			const requested = Promise.withResolvers<void>();
			const newer = { ...current, title: 'Newer' };
			const expected = mode === 'owner remove' ? [] : [newer];
			let requests = 0;
			const { store, sent, start, apply, dispose } = buffered(
				(value) =>
					mode === 'owner remove'
						? { remove: Todo, id: value.id }
						: { put: Todo, value: mode === 'owner matching put' ? current : value },
				async () => {
					if (++requests === 1) return { ok: true, value: [current] };
					if (requests > 2) return { ok: false, code: 'offline' };
					requested.resolve();
					await pending.promise;
					return { ok: true, value: expected };
				},
				mode !== 'local put',
			);
			try {
				const page = store.read({ ...todoPages, fresh: Infinity });
				const first = page.refresh();
				await sent;
				start();
				await first;
				const second = page.refresh();
				await requested.promise;
				await apply();
				pending.resolve();
				await second;
				expect(page.getSnapshot()).toMatchObject({ value: expected, stale: false });
				expect(requests).toBe(2);
			} finally {
				pending.resolve();
				await dispose();
			}
		},
	);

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
