/**
 * Feeds: server events that keep a store's loaded values current. The store
 * listens while anything observes a feed, shares one connection, applies each
 * event to every read that holds its records, and reloads what it may have
 * missed.
 */
import * as devalue from 'devalue';
import { inspectData } from 'octane/internal/data-observe';
import { installTestClock } from 'octane/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createDataStore,
	entity,
	feed,
	listen,
	pages,
	pubSubListener,
	read,
	receive,
	serverListener,
	webSocketListener,
	write,
	view,
	type DataReply,
	type DataStore,
	type FeedFrame,
	type FeedRequest,
	type Listener,
	type Read,
	type ReadHandle,
	type Transport,
} from '../src/data/index.js';
import {
	addTodo,
	createServer,
	firstTodo,
	holdOneReply,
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

const Note = entity(
	'note',
	schema<{ id: string; todoId: string }>(() => true),
);
const notes = view({
	name: 'notes.all',
	of: Note,
	with: { todo: [Todo, 'todoId'] },
	order: [['id', 'asc']],
	limit: 10,
});

const moveNote = write({
	name: 'notes.move',
	input: schema<{ id: string; todoId: string }>(() => true),
	patches: Note,
});

describe('feeds', () => {
	it.each([
		['put', 'list'],
		['remove', 'list'],
		['matching put', 'list'],
		['put', 'view'],
		['remove', 'view'],
		['matching put', 'view'],
		['put', 'view beside a list'],
		['remove', 'view beside a list'],
		['put', 'view beside another view'],
		['remove', 'view beside another view'],
		['put', 'list and view'],
		['remove', 'list and view'],
		['matching put', 'list and view'],
		['put', 'joined view'],
		['remove', 'joined view'],
		['matching put', 'joined view'],
		['put', 'moved joined view'],
		['remove', 'moved joined view'],
		['matching put', 'moved joined view'],
		['put', 'moved joined view beside a list'],
		['remove', 'moved joined view beside a list'],
	])(
		'checks a refreshed row again when a %s queued before the reply finishes validating after it (%s)',
		async (kind, shape) => {
			const row = { id: 'a', title: 'New', done: false };
			const joined = shape.includes('joined view');
			const moved = shape.startsWith('moved');
			// The note shares its todo's ID, so a check by ID alone finds the wrong row.
			const rows = joined ? [{ id: 'a', todoId: 'a', todo: row }] : [row];
			const contract = {
				...(joined ? notes : shape.startsWith('list') ? todos : todoPages),
				fresh: Infinity,
			} as typeof todos;
			const validating = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const pulled = Promise.withResolvers<void>();
			const applied = Promise.withResolvers<void>();
			const refused = Promise.withResolvers<void>();
			let refreshed: Promise<unknown>;
			let calls = 0;
			const queued = feed({
				name: 'queued',
				covers: [],
				event: {
					'~standard': {
						version: 1 as const,
						vendor: 'test',
						async validate(value: unknown) {
							if (value === 0) {
								validating.resolve();
								await release.promise;
							} else {
								pulled.resolve();
								await refreshed;
							}
							return { value: value as number };
						},
					},
				},
				changes(value) {
					if (value === 0) return [];
					applied.resolve();
					return kind === 'remove'
						? { remove: Todo, id: 'a' }
						: { put: Todo, value: kind === 'put' ? { ...row, title: 'Old' } : row };
				},
			});
			const store = createDataStore({
				listen: serverListener(async function* () {
					yield devalue.stringify({ event: 0 });
					yield devalue.stringify({ event: 1 });
					await new Promise(() => {});
				}),
				transport: async (request) => {
					if (request.kind === 'write') {
						await refused.promise;
						return { ok: false, code: 'refused' };
					}
					if (request.name === 'todos.other') return { ok: true, value: rows };
					calls++;
					await pulled.promise;
					return { ok: true, value: rows };
				},
			});
			const handle = store.read(contract);
			const handles = [handle];
			if (shape === 'list and view')
				handles.push(store.read({ ...todoPages, fresh: Infinity } as typeof todos));
			const list = store.read({ ...todos, fresh: Infinity });
			const beside = shape.endsWith('beside a list');
			if (beside) await store.publish(todos, undefined, [row]);
			const other = store.read({ ...todoPages, name: 'todos.other', fresh: Infinity });
			const besideView = shape.endsWith('another view');
			if (besideView) await other.refresh();
			stops.push(listen(store, queued).subscribe(() => {}));
			await validating.promise;
			refreshed = Promise.all(handles.map((h) => h.refresh()));
			release.resolve();
			await refreshed;
			// The edit arrives while a write points the note at another todo. The server refuses it.
			const move = moved && store.write(moveNote, { id: 'a', todoId: 'b' });
			if (move) expect(handle.getSnapshot().value).toEqual([{ id: 'a', todoId: 'b' }]);
			await applied.promise;
			await settle();
			refused.resolve();
			if (move) await expect(move).rejects.toMatchObject({ code: 'refused' });
			const same = kind === 'matching put';
			// The edit may be the newer one, so it shows until the check.
			const edited = same ? [row] : kind === 'put' ? [{ ...row, title: 'Old' }] : [];
			const value = joined
				? [edited.length ? { id: 'a', todoId: 'a', todo: edited[0] } : { id: 'a', todoId: 'a' }]
				: edited;
			for (const h of handles) expect(h.getSnapshot()).toMatchObject({ value, stale: !same });
			// It shows the same shared row, so it needs the check even if nothing else is read.
			if (besideView) expect(other.getSnapshot()).toMatchObject({ value, stale: true });
			if (beside) expect(list.getSnapshot()).toMatchObject({ value: edited, stale: true });
			for (const h of handles) stops.push(h.subscribe(() => {}));
			for (const h of handles) {
				await vi.waitFor(() => expect(h.getSnapshot().stale).toBe(false));
				expect(h.getSnapshot().value).toEqual(rows);
			}
			expect(calls).toBe(handles.length * (same ? 1 : 2));
			receive(store, [{ remove: Todo, id: 'a' }]);
			for (const h of handles)
				await vi.waitFor(() =>
					expect(h.getSnapshot().value).toEqual(joined ? [{ id: 'a', todoId: 'a' }] : []),
				);
			await store.dispose();
		},
	);

	describe('an edit received during a refresh that finishes validating after it', () => {
		const titles = (value: TodoItem[] | undefined) => value?.map((row) => row.title).join(' ');

		/** The server has rows a to h. A view shows them in pages, and a list shows them all. */
		function late(
			edit: { put: typeof Todo; value: TodoItem } | { remove: typeof Todo; id: string },
		) {
			const server = {
				rows: [...'abcdefgh'].map((id): TodoItem => ({ id, title: id, done: false })),
				loads: 0,
				offline: false,
				reply: Promise.resolve(),
			};
			const received = Promise.withResolvers<void>();
			const validated = Promise.withResolvers<void>();
			const sent = Promise.withResolvers<void>();
			const queued = feed({
				name: 'queued',
				covers: [],
				event: {
					'~standard': {
						version: 1 as const,
						vendor: 'test',
						async validate() {
							received.resolve();
							await validated.promise;
							return { value: 1 };
						},
					},
				},
				changes: () => edit,
			});
			const store = createDataStore({
				listen: serverListener(async function* () {
					yield devalue.stringify({});
					await sent.promise;
					yield devalue.stringify({ event: 1 });
					await new Promise(() => {});
				}),
				transport: async ({ input }) => {
					server.loads++;
					const { offset = 0, limit = 8 } = (input ?? {}) as { offset?: number; limit?: number };
					const value = structuredClone(server.rows.slice(offset, offset + limit));
					await server.reply;
					return server.offline ? { ok: false, code: 'offline' } : { ok: true, value };
				},
			});
			stops.push(
				listen(store, queued).subscribe(() => {}),
				() => void store.dispose(),
			);
			/** Hold the replies to requests sent from now on. */
			const hold = () => {
				const reply = Promise.withResolvers<void>();
				server.reply = reply.promise;
				return reply.resolve;
			};
			return {
				server,
				store,
				hold,
				/** The server answers the refresh, then someone makes the edit. */
				async refresh(handle: { refresh(): Promise<unknown> }) {
					const answer = hold();
					const refreshed = handle.refresh();
					await settle();
					server.rows =
						'put' in edit
							? server.rows.map((row) => (row.id === edit.value.id ? edit.value : row))
							: server.rows.filter((row) => row.id !== edit.id);
					sent.resolve();
					await received.promise;
					answer();
					await refreshed;
				},
				async apply() {
					validated.resolve();
					for (let i = 0; i < 5; i++) await settle();
				},
			};
		}

		it('moves up the pages below a removed row', async () => {
			const { store, refresh, apply } = late({ remove: Todo, id: 'b' });
			// With this `max` the third page's window starts below the removed row.
			const short = view({
				name: 'todos.short',
				of: Todo,
				order: [['title', 'asc']],
				limit: 2,
				max: 3,
				fresh: Infinity,
			});
			const list = pages(store, short, undefined, 2);
			stops.push(list.subscribe(() => {}));
			await settle();
			await list.loadMore();
			await list.loadMore();
			await settle();
			await refresh(list);
			expect(titles(list.getSnapshot().value)).toBe('a b c d e f');
			await apply();
			expect(titles(list.getSnapshot().value)).toBe('a c d e f g');
			expect(list.getSnapshot()).toMatchObject({ stale: false, refreshing: false });
		});

		const edited = { id: 'a', title: 'a2', done: false };

		it.each([
			['list', 'fails'],
			['view', 'fails'],
			['list', 'waits for a fetching reader'],
			['view', 'waits for a fetching reader'],
		])('shows the edit in a %s when the check %s', async (kind, check) => {
			const { server, store, refresh, apply } = late({ put: Todo, value: edited });
			const contract = kind === 'list' ? todos : todoPages;
			const handle = store.read({ ...contract, fresh: Infinity } as typeof todos);
			await handle.refresh();
			stops.push(handle.subscribe(() => {}, { fetch: check === 'fails' }));
			await refresh(handle);
			server.offline = check === 'fails';
			await apply();
			expect(handle.getSnapshot().value![0]).toEqual(edited);
			expect(handle.getSnapshot()).toMatchObject({ stale: true, refreshing: false });
			expect(server.loads).toBe(check === 'fails' ? 3 : 2);
		});

		it.each(['list', 'view'])('lets a newer refresh of a %s check the edit', async (kind) => {
			const { server, store, hold, refresh, apply } = late({ put: Todo, value: edited });
			const contract = kind === 'list' ? todos : todoPages;
			const handle = store.read({ ...contract, fresh: Infinity } as typeof todos);
			stops.push(handle.subscribe(() => {}));
			await settle();
			await refresh(handle);
			const answer = hold();
			const refreshed = handle.refresh();
			await settle();
			await apply();
			answer();
			await refreshed;
			await settle();
			expect(handle.getSnapshot().value![0]).toEqual(edited);
			expect(handle.getSnapshot().stale).toBe(false);
			expect(server.loads).toBe(3);
		});
	});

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

	it.each(['before the refresh fails', 'after the refresh fails', 'after a rejected removal'])(
		'keeps a removal a list lacks when that list finishes validating %s',
		async (when) => {
			const row = { id: 'a', title: 'Old', done: false };
			const other = { ...row, id: 'b' };
			const rejected = when === 'after a rejected removal';
			const list = read({
				name: 'todos.late',
				output: schema<TodoItem[]>((value) => value.length >= (rejected ? 2 : 1)),
				entities: (rows) => Todo.from(rows),
				fresh: Infinity,
			});
			const gates = new Map<string, PromiseWithResolvers<void>>();
			const pushes = new Map<string, (value: unknown) => void>();
			const replies: PromiseWithResolvers<DataReply>[] = [];
			const slow = (name: string) => {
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
								return { value: value as TodoItem[] };
							},
						},
					},
					changes: (value) => ({ read: list, value }),
				});
			};
			const store = createDataStore({
				transport: () => {
					const reply = Promise.withResolvers<DataReply>();
					replies.push(reply);
					return reply.promise;
				},
				listen: pubSubListener((name, push) => {
					pushes.set(name, push);
					return () => {};
				}),
			});
			const release = async (name: string) => {
				gates.get(name)!.resolve();
				await settle();
			};
			const fail = async () => {
				// The removal replaced the first request.
				while (replies.length > 0) {
					replies.pop()!.reject(new Error('offline'));
					await settle();
				}
			};
			await store.publish(list, undefined, [row, other]);
			const handle = store.read(list);
			for (const name of ['saved', 'late'])
				stops.push(listen(store, slow(name)).subscribe(() => {}));
			if (!rejected) {
				// A list received before the refresh is saved in case the refresh fails.
				pushes.get('saved')!([row, other]);
				void handle.refresh().catch(() => {});
				await release('saved');
			}
			pushes.get('late')!([row, other]);
			await settle();
			receive(store, [{ remove: Todo, id: 'a' }]);
			if (when === 'after the refresh fails') await fail();
			await release('late');
			if (when === 'before the refresh fails') await fail();
			expect(handle.getSnapshot()).toMatchObject({
				value: rejected ? [row, other] : [other],
				stale: true,
			});
			await store.dispose();
		},
	);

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

	it.each(['unrelated', 'matching', 'failed reply'] as const)(
		'lets a first subscribed read finish before checking whether a feed edit reaches its entities (%s)',
		async (scenario) => {
			const matching = scenario !== 'unrelated';
			const Weather = entity(
				'weather',
				schema<{ id: string; degrees: number }>(() => true),
			);
			const row = { id: 'a', title: 'Before', done: false };
			const updated = { ...row, title: 'After' };
			const list = read({
				name: 'first-list',
				fresh: Infinity,
				output: schema<TodoItem[]>(Array.isArray),
				entities: (rows) => Todo.from(rows),
			});
			const calls: { signal: AbortSignal; reply: (value: DataReply) => void }[] = [];
			const store = createDataStore({
				transport: (_, signal) => {
					const gate = Promise.withResolvers<DataReply>();
					calls.push({ signal, reply: gate.resolve });
					return gate.promise;
				},
			});
			const handle = store.read(list);
			const stop = handle.subscribe(() => {});
			try {
				await vi.waitFor(() => expect(calls).toHaveLength(1));
				receive(store, [
					matching
						? { put: Todo, value: updated }
						: { put: Weather, value: { id: 'x', degrees: 24 } },
				]);
				if (!matching) {
					for (let i = 25; i < 29; i++) {
						receive(store, [{ put: Weather, value: { id: 'x', degrees: i } }]);
						await settle();
					}
					expect(calls[0]!.signal.aborted).toBe(false);
				}
				calls[0]!.reply(
					scenario === 'failed reply' ? { ok: false, code: 'offline' } : { ok: true, value: [row] },
				);
				if (matching) {
					await vi.waitFor(() => expect(calls).toHaveLength(2));
					expect(handle.getSnapshot().status).toBe('pending');
					calls[1]!.reply({ ok: true, value: [updated] });
				}
				await vi.waitFor(() =>
					expect(handle.getSnapshot().value).toEqual([matching ? updated : row]),
				);
				expect(calls).toHaveLength(matching ? 2 : 1);
				expect(handle.getSnapshot().stale).toBe(false);
			} finally {
				stop();
				await store.dispose();
			}
		},
	);

	describe('a cached empty list whose selector names no entity', () => {
		const row = { id: 'a', title: 'Tides', done: false };
		const list = read({
			name: 'maybe-empty',
			tags: ['list'],
			fresh: Infinity,
			output: schema<TodoItem[]>(Array.isArray),
			entities: (rows) => (rows.length ? Todo.from(rows) : []),
		});

		/** A store that holds the list as empty and stale. Its first load waits for `older`. */
		async function reloading(after: TodoItem[] = [], read = list) {
			const older = Promise.withResolvers<DataReply>();
			const transport = vi.fn(async (): Promise<DataReply> => ({
				ok: true,
				value: structuredClone(after),
			}));
			transport.mockReturnValueOnce(older.promise);
			const store = createDataStore({ transport });
			stops.push(() => void store.dispose());
			await store.publish(read, undefined, []);
			store.invalidate(['list']);
			return { store, handle: store.read(read), transport, older };
		}

		it.each(
			(['adds', 'removes'] as const).flatMap((change) =>
				(['prefetch', 'subscriber', 'refresh'] as const).map((reader) => [change, reader] as const),
			),
		)(
			'loads again when a feed %s a row of its entity during a load (%s)',
			async (change, reader) => {
				const [before, after] = change === 'adds' ? [[], [row]] : [[row], []];
				const { store, handle, transport, older } = await reloading(after);
				if (reader === 'subscriber') stops.push(handle.subscribe(() => {}));
				const loaded = reader === 'refresh' ? handle.refresh() : store.prefetch(list, undefined);
				await vi.waitFor(() => expect(transport).toHaveBeenCalled());
				receive(store, [
					change === 'adds' ? { put: Todo, value: row } : { remove: Todo, id: row.id },
				]);
				older.resolve({ ok: true, value: before });
				await loaded;
				await vi.waitFor(() =>
					expect(handle.getSnapshot()).toMatchObject({ value: after, stale: false }),
				);
				expect(transport).toHaveBeenCalledTimes(2);
			},
		);

		it('sends one request while a feed keeps changing another entity', async () => {
			const Weather = entity(
				'weather',
				schema<{ id: string; degrees: number }>(() => true),
			);
			const { store, handle, transport, older } = await reloading();
			stops.push(handle.subscribe(() => {}));
			await vi.waitFor(() => expect(transport).toHaveBeenCalled());
			for (let degrees = 20; degrees < 25; degrees++) {
				receive(store, [{ put: Weather, value: { id: 'x', degrees } }]);
				await settle();
			}
			older.resolve({ ok: true, value: [] });
			await vi.waitFor(() =>
				expect(handle.getSnapshot()).toMatchObject({ value: [], stale: false }),
			);
			expect(transport).toHaveBeenCalledOnce();
		});

		it.each(['reply', 'selector'])(
			'reports a failed %s when a feed adds a row during its refresh',
			async (failed) => {
				const { store, handle, transport, older } = await reloading([], {
					...list,
					entities: (rows) => {
						if (rows[0]?.title === 'unreadable') throw new Error('unreadable');
						return rows.length ? Todo.from(rows) : [];
					},
				});
				const refresh = handle.refresh();
				await vi.waitFor(() => expect(transport).toHaveBeenCalled());
				receive(store, [{ put: Todo, value: row }]);
				older.resolve(
					failed === 'reply'
						? { ok: false, code: 'offline' }
						: { ok: true, value: [{ ...row, title: 'unreadable' }] },
				);
				await refresh.catch(() => {});
				expect(handle.getSnapshot()).toMatchObject({
					value: [],
					error: failed === 'reply' ? { code: 'offline' } : new Error('unreadable'),
				});
				expect(transport).toHaveBeenCalledOnce();
			},
		);
	});

	describe('while a feed changes a read faster than it loads', () => {
		/** Three rows on a server that answers each request with what it held then, when told to. */
		function busy() {
			const clock = installTestClock();
			const rows = (...titles: string[]) =>
				titles.map((title) => ({ id: title[0]!, title, done: false }));
			const server = { rows: rows('a', 'b', 'c') };
			const requests: { name: string; signal: AbortSignal; reply(ok?: boolean): Promise<void> }[] =
				[];
			const store = createDataStore({
				transport: ({ kind, name, input }, signal) => {
					if (kind === 'write') return Promise.resolve({ ok: true, value: input });
					const rows = server.rows.slice((input as { offset?: number } | undefined)?.offset);
					const value = name === firstTodo.name ? { todo: rows[0] } : rows;
					const { promise, resolve } = Promise.withResolvers<DataReply>();
					const reply = (ok = true) => {
						resolve(ok ? { ok, value } : { ok, code: 'offline' });
						return clock.advance(0);
					};
					requests.push({ name, signal, reply });
					return promise;
				},
			});
			stops.push(() => {
				void store.dispose();
				clock.uninstall();
			});
			let edits = 0;
			const edit = () => {
				const row = { ...server.rows[0]!, title: `a${++edits}` };
				server.rows = [row, ...server.rows.slice(1)];
				receive(store, [{ put: Todo, value: row }]);
				return clock.advance(0);
			};
			const remove = (id: string) => {
				server.rows = server.rows.filter((row) => row.id !== id);
				receive(store, [{ remove: Todo, id }]);
				return clock.advance(0);
			};
			/** Observe `read` until the feed has kept it loading for two seconds. */
			const overdue = async <T>(read: Read<void, T>, first = false) => {
				const handle = store.read({ ...read, fresh: Infinity });
				stops.push(handle.subscribe(() => {}));
				await clock.advance(0);
				if (!first) {
					await requests.at(-1)!.reply();
					store.invalidate(['todo']);
				}
				await edit();
				if (first) await requests.at(-1)!.reply();
				await clock.advance(2000);
				return handle;
			};
			return { clock, server, requests, store, edit, remove, overdue };
		}

		it.each([
			{ kind: 'list', first: false },
			{ kind: 'list', first: true },
			{ kind: 'view', first: false },
			{ kind: 'view', first: true },
		])('shows a $kind with the changes since its request (first load: $first)', async (scene) => {
			const { clock, server, requests, edit, remove, overdue } = busy();
			const read = (scene.kind === 'list' ? todos : { ...todoPages, limit: 10 }) as typeof todos;
			const handle = await overdue(read, scene.first);
			const { length } = requests;
			await edit();
			await remove('b');
			expect(requests).toHaveLength(length);
			await requests.at(-1)!.reply();
			expect(handle.getSnapshot()).toMatchObject({ value: server.rows, stale: true });
			await clock.advance(249);
			expect(requests).toHaveLength(length);
			await clock.advance(1);
			expect(requests).toHaveLength(length + 1);
			await requests.at(-1)!.reply();
			expect(handle.getSnapshot()).toMatchObject({ value: server.rows, stale: false });
			await clock.advance(5000);
			expect(requests).toHaveLength(length + 1);
		});

		it('starts a load over 20 times at most, and counts again after one that no change reached', async () => {
			const { clock, requests, store, edit } = busy();
			stops.push(store.read({ ...todos, fresh: Infinity }).subscribe(() => {}));
			await clock.advance(0);
			await requests.at(-1)!.reply();
			for (let round = 0; round < 2; round++) {
				store.invalidate(['todo']);
				await clock.advance(0);
				const { length } = requests;
				for (let i = 0; i < 30; i++) await edit();
				expect(requests).toHaveLength(length + 20);
				await requests.at(-1)!.reply();
				await clock.advance(250);
				await requests.at(-1)!.reply();
			}
		});

		it('loads again after a second even if the feed never pauses', async () => {
			const { clock, requests, store, edit, overdue } = busy();
			await overdue(todos);
			await edit();
			const { length } = requests;
			await requests.at(-1)!.reply();
			for (let i = 0; i < 4; i++) {
				await clock.advance(200);
				if (i % 2) await edit();
				else receive(store, [{ invalidates: ['todo'] }]);
			}
			expect(requests).toHaveLength(length);
			await clock.advance(200);
			expect(requests).toHaveLength(length + 1);
		});

		it.each(['invalidate()', 'refresh()', 'a write'])('does not hold back %s', async (own) => {
			const { requests, clock, store, edit, overdue } = busy();
			const handle = await overdue(todos);
			await edit();
			await requests.at(-1)!.reply();
			const { length } = requests;
			if (own === 'invalidate()') store.invalidate(['todo']);
			else if (own === 'refresh()') void handle.refresh();
			else void store.write(setDone, { id: 'c', done: true });
			await clock.advance(0);
			expect(requests).toHaveLength(length + 1);
		});

		it('resolves refresh() with the changes since, marked stale', async () => {
			const { server, requests, edit, overdue } = busy();
			const handle = await overdue(todos);
			const refreshed = vi.fn();
			void handle.refresh().then(refreshed);
			await edit();
			await requests.at(-1)!.reply();
			expect(refreshed).toHaveBeenCalled();
			expect(handle.getSnapshot()).toMatchObject({ value: server.rows, stale: true });
		});

		it('loads once more instead of showing a removed record that a read selects alone', async () => {
			const { server, requests, remove, overdue } = busy();
			const handle = await overdue(firstTodo);
			const { length } = requests;
			const shown: unknown[] = [];
			stops.push(handle.subscribe(() => shown.push(handle.getSnapshot().value?.todo.id)));
			await remove('a');
			await requests.at(-1)!.reply();
			expect(requests).toHaveLength(length + 1);
			await requests.at(-1)!.reply();
			expect(handle.getSnapshot()).toMatchObject({ value: { todo: server.rows[0] }, stale: false });
			expect(shown.at(-1)).toBe('b');
		});

		it('shows the error of a first load that fails while the feed keeps changing the read', async () => {
			const { clock, requests, store, edit } = busy();
			const handle = store.read({ ...todos, fresh: Infinity });
			stops.push(handle.subscribe(() => {}));
			await clock.advance(0);
			for (let i = 0; i <= 20; i++) {
				expect(handle.getSnapshot().error).toBeUndefined();
				await edit();
				await requests.at(-1)!.reply(false);
			}
			expect(requests).toHaveLength(21);
			expect(handle.getSnapshot()).toMatchObject({ error: { code: 'offline' } });
		});

		it.each(['its first load', 'the pause after it'])(
			'counts again for a read that was closed during %s and opened again later',
			async (when) => {
				const { clock, server, requests, store, edit } = busy();
				const handle = store.read({ ...todos, fresh: Infinity });
				const close = handle.subscribe(() => {});
				await clock.advance(0);
				const change = async () => {
					await edit();
					if (when === 'its first load') close();
					await requests.at(-1)!.reply();
				};
				for (let i = when === 'its first load' ? 20 : 0; i <= 20; i++) await change();
				close();
				await clock.advance(5000);
				stops.push(handle.subscribe(() => {}));
				await clock.advance(0);
				await edit();
				await requests.at(-1)!.reply();
				await requests.at(-1)!.reply();
				expect(handle.getSnapshot()).toMatchObject({ value: server.rows, stale: false });
			},
		);

		it('counts again for a read that was closed during a load that it cancels', async () => {
			const { clock, requests, store, edit } = busy();
			const handle = store.read({ ...todos, fresh: Infinity, cancel: true });
			const close = handle.subscribe(() => {});
			await clock.advance(0);
			await requests.at(-1)!.reply();
			store.invalidate(['todo']);
			for (let i = 0; i < 20; i++) await edit();
			close();
			await clock.advance(5000);
			stops.push(handle.subscribe(() => {}));
			await clock.advance(0);
			const { length } = requests;
			for (let i = 0; i < 3; i++) await edit();
			expect(requests).toHaveLength(length + 3);
		});

		it.each([
			{ act: 'closes the list', build: 'development' },
			{ act: 'closes the list', build: 'production' },
			{ act: 'refreshes the list', build: 'development' },
			{ act: 'refreshes the list', build: 'production' },
		])("a reader told of a late reply's row $act ($build)", async ({ act, build }) => {
			vi.stubEnv('NODE_ENV', build);
			stops.push(() => vi.unstubAllEnvs());
			const { clock, server, requests, store, edit } = busy();
			const sent = (name: string) => requests.filter((request) => request.name === name);
			const list = { ...todoPages, fresh: Infinity, cancel: true };
			const handle = store.read(list);
			const close = handle.subscribe(() => {});
			let told: (() => void) | undefined;
			const lower = store.read({ ...list, name: 'todos.lower' }, { offset: 21 });
			stops.push(lower.subscribe(() => told?.()));
			await clock.advance(0);
			for (const { reply } of requests) await reply();
			store.invalidate(['todo']);
			await clock.advance(0);
			await sent('todos.lower').at(-1)!.reply();
			// No event says that a row of the lower page moved above it.
			const [a, b, c] = server.rows;
			server.rows = [a!, { ...c!, title: 'aa' }, b!];
			await edit();
			await clock.advance(2000);
			await edit();
			told = () => {
				told = undefined;
				if (act === 'closes the list') close();
				else void handle.refresh();
			};
			await sent(list.name).at(-1)!.reply();
			expect(told).toBeUndefined();
			if (act === 'closes the list') {
				// The late reply can lack a change, so the list loads when it is opened again.
				const { length } = sent(list.name);
				await clock.advance(5000);
				stops.push(handle.subscribe(() => {}));
				await clock.advance(0);
				expect(sent(list.name)).toHaveLength(length + 1);
			} else {
				stops.push(close);
				await sent(list.name).at(-1)!.reply();
				expect(handle.getSnapshot()).toMatchObject({ stale: false, refreshing: false });
				// The refresh replaced the late load, so nothing waits for the feed to pause.
				const { length } = sent(list.name);
				receive(store, [{ invalidates: ['todo'] }]);
				await clock.advance(0);
				expect(sent(list.name)).toHaveLength(length + 1);
			}
		});

		it.each(['development', 'production'])(
			"keeps a change that a reader told of the reply's row brings in (%s)",
			async (build) => {
				vi.stubEnv('NODE_ENV', build);
				stops.push(() => vi.unstubAllEnvs());
				const { clock, server, requests, store, edit } = busy();
				const sent = (name: string) => requests.filter((request) => request.name === name);
				const list = { ...todoPages, fresh: Infinity };
				const handle = store.read(list);
				stops.push(handle.subscribe(() => {}));
				let told: (() => void) | undefined;
				const lower = store.read({ ...list, name: 'todos.lower' }, { offset: 21 });
				stops.push(lower.subscribe(() => told?.()));
				await clock.advance(0);
				for (const { reply } of requests) await reply();
				store.invalidate(['todo']);
				await clock.advance(0);
				await sent('todos.lower').at(-1)!.reply();
				// No event says that a row of the lower page moved above it.
				const [a, b, c] = server.rows;
				server.rows = [a!, { ...c!, title: 'aa' }, b!];
				await edit();
				await clock.advance(2000);
				told = () => {
					told = undefined;
					server.rows = [{ ...server.rows[0]!, title: 'a2' }, ...server.rows.slice(1)];
					receive(store, [{ invalidates: ['todo'] }]);
				};
				await sent(list.name).at(-1)!.reply();
				expect(told).toBeUndefined();
				expect(handle.getSnapshot().stale).toBe(true);
				await clock.advance(250);
				await sent(list.name).at(-1)!.reply();
				expect(handle.getSnapshot()).toMatchObject({ stale: false, value: [{ title: 'a2' }, {}] });
			},
		);

		it.each(['development', 'production'])(
			'counts a change that arrives as a closed load is cancelled for the next one (%s)',
			async (build) => {
				vi.stubEnv('NODE_ENV', build);
				stops.push(() => vi.unstubAllEnvs());
				const { clock, requests, store, edit } = busy();
				const handle = store.read({ ...todoPages, fresh: Infinity, cancel: true });
				const close = handle.subscribe(() => {});
				await clock.advance(0);
				await requests.at(-1)!.reply();
				store.invalidate(['todo']);
				await edit();
				await clock.advance(2000);
				requests.at(-1)!.signal.addEventListener('abort', () => {
					stops.push(handle.subscribe(() => {}));
					receive(store, [{ invalidates: ['todo'] }]);
				});
				const { length } = requests;
				close();
				await clock.advance(0);
				await requests.at(-1)!.reply();
				// The request left after the change, so its reply has it.
				expect(handle.getSnapshot()).toMatchObject({ stale: false, refreshing: false });
				expect(requests).toHaveLength(length + 1);
			},
		);

		it('shows a paused reader the mark of a late reply that an inspector sees applied', async () => {
			const { clock, requests, store, edit } = busy();
			const handle = store.read({ ...todos, fresh: Infinity, cancel: true });
			const close = handle.subscribe(() => {});
			stops.push(handle.subscribe(() => {}, { fetch: false }));
			await clock.advance(0);
			await requests.at(-1)!.reply();
			store.invalidate(['todo']);
			await edit();
			await clock.advance(2000);
			receive(store, [{ invalidates: ['todo'] }]);
			const applied = vi.fn(close);
			stops.push(
				inspectData(store, (event) => {
					if (event.type === 'apply') applied();
				})!.unsubscribe,
			);
			await requests.at(-1)!.reply();
			expect(applied).toHaveBeenCalledOnce();
			expect(handle.getSnapshot().stale).toBe(true);
		});

		it('finishes a prefetch() that nobody else reads', async () => {
			const { requests, server, store, edit } = busy();
			const done = vi.fn();
			void store.prefetch(todos, undefined).then(done);
			for (let i = 0; i <= 20; i++) {
				await edit();
				await requests.at(-1)!.reply();
			}
			expect(done).toHaveBeenCalled();
			expect(requests).toHaveLength(21);
			expect(store.read(todos).getSnapshot()).toMatchObject({ value: server.rows, stale: true });
		});

		it('shows the error of a failed load until the next one, which the change had already asked for', async () => {
			const { clock, server, requests, edit, overdue } = busy();
			const handle = await overdue(todos);
			await edit();
			const { length } = requests;
			await requests.at(-1)!.reply(false);
			expect(handle.getSnapshot()).toMatchObject({ error: { code: 'offline' }, stale: true });
			await clock.advance(250);
			expect(requests).toHaveLength(length + 1);
			await requests.at(-1)!.reply(false);
			await clock.advance(5000);
			expect(requests).toHaveLength(length + 1);
			expect(handle.getSnapshot().value).toEqual(server.rows);
		});
	});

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

	it('updates and removes every occurrence of a record in a selected list', async () => {
		const { server, store } = setup();
		const a = server.rows[0]!;
		const b = { ...a, id: 'b' };
		const c = { ...a, id: 'c' };
		server.rows.push(b, a, c);
		const list = await observed(store.read(todos, undefined));
		const renamed = { ...a, title: 'Atoll' };

		receive(store, [{ put: Todo, value: renamed }]);
		const updated = list();
		receive(store, [{ remove: Todo, id: a.id }]);

		expect(updated).toEqual([renamed, b, renamed, c]);
		expect(list()).toEqual([b, c]);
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

	it.each([
		['remove', 'refresh'],
		['remove', 'prefetch joining a refresh'],
		['remove', 'subscriber reload'],
		['put', 'refresh'],
		['put', 'subscriber reload'],
	])('keeps a feed %s when the load that replaces a %s fails', async (kind, load) => {
		const rows = [
			{ id: 'a', title: 'one', done: false },
			{ id: 'b', title: 'two', done: false },
		];
		const edited = kind === 'remove' ? [rows[1]] : [{ ...rows[0], title: 'new' }, rows[1]];
		const calls: Array<PromiseWithResolvers<DataReply>> = [];
		const store = createDataStore({
			transport: () => {
				const call = Promise.withResolvers<DataReply>();
				calls.push(call);
				return call.promise;
			},
		});
		const list = { ...todos, fresh: Infinity };
		const handle = store.read(list);
		await store.publish(list, undefined, rows);
		if (load === 'subscriber reload') {
			stops.push(handle.subscribe(() => {}));
			store.invalidate(['todo']);
		} else {
			void handle.refresh();
			if (load !== 'refresh') void store.prefetch(list, undefined);
		}
		await settle();
		receive(store, [
			kind === 'remove' ? { remove: Todo, id: 'a' } : { put: Todo, value: edited[0]! },
		]);
		await settle();
		expect(calls).toHaveLength(2);
		calls[1]!.resolve({ ok: false, code: 'offline' });
		await vi.waitFor(() => expect(handle.getSnapshot().refreshing).toBe(false));
		expect(handle.getSnapshot()).toMatchObject({
			value: edited,
			error: { code: 'offline' },
			stale: true,
		});
		// A later reply still decides the list.
		const retry = handle.refresh();
		await settle();
		calls[2]!.resolve({ ok: true, value: rows });
		await retry;
		expect(handle.getSnapshot()).toMatchObject({ value: rows, stale: false });
		await store.dispose();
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

	it('reuses the selection of a feed value that kept a newer shared row', async () => {
		const rows = (title: string) => [{ id: 'a', title, done: false }];
		let pending: Promise<void> | undefined;
		let replied = false;
		const list = read({
			name: 'todos.list',
			output: todos.output,
			entities(items) {
				if (replied && items[0]?.title === 'inner') throw new Error('selected twice');
				if (!pending && items[0]?.title === 'outer') {
					receive(store, [{ put: Todo, value: rows('inner')[0]! }]);
					pending = handle.refresh();
				}
				return Todo.from(items);
			},
			fresh: Infinity,
		});
		const reply = Promise.withResolvers<DataReply>();
		const { store } = setup(async (request) =>
			request.name === todoPages.name ? { ok: true, value: rows('initial') } : reply.promise,
		);
		await store.prefetch(todoPages, undefined);
		await store.publish(list, undefined, rows('initial'));
		const handle = store.read(list);
		receive(store, [{ read: list, value: rows('outer') }]);
		expect(handle.getSnapshot().value).toEqual(rows('inner'));
		replied = true;
		reply.resolve({ ok: true, value: rows('reply') });
		await pending;
		expect(handle.getSnapshot()).toMatchObject({ value: rows('reply'), stale: false });
		await store.dispose();
	});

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

	it('loads again for a prefetch no one observes when a gap interrupts it', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const { store, connections } = setup(held.transport);
		stops.push(listen(store, changes).subscribe(() => {}));
		connections[0]!.send({ cursor: 'c1' });
		held.hold();
		const list = { ...todos, tags: ['todo'] };
		const waiting = store.prefetch(list, undefined);
		await held.answered;
		server.rows[0]!.title = 'Atoll';
		connections[0]!.send({ gap: true });
		await waiting;
		expect(store.read(list).getSnapshot().value?.[0]?.title).toBe('Atoll');
		expect(server.log).toEqual(['list', 'list']);
		held.release();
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

	it.each([
		['nothing by default', {}, {}, 1],
		['once with refreshOnConnect', { refreshOnConnect: true }, {}, 2],
		['once if the source names its position', { refreshOnConnect: true }, { cursor: 'c1' }, 2],
		['once if the source also reports a gap', { refreshOnConnect: true }, { gap: true }, 2],
	] as const)(
		'reloads %s when a first connection opens without a cursor',
		async (_, option, opening, loads) => {
			const server = createServer();
			const transport = vi.fn(server.transport);
			const { store, connections } = setup(transport);
			const refreshed = vi.fn();
			const inspected = inspectData(store, (event) => {
				if (event.type === 'feed' && event.status === 'gap') refreshed();
			});
			stops.push(() => inspected?.unsubscribe());
			const list = await observed(store.read(todos, undefined));
			const handle = listen(store, { ...todoChanges, ...option });
			stops.push(handle.subscribe(() => {}));
			server.rows[0]!.title = 'Atoll';
			connections[0]!.send(opening);
			await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('live'));
			await vi.waitFor(() => expect(list()[0]!.title).toBe(loads === 1 ? 'Tides' : 'Atoll'));
			await settle();
			expect(refreshed).toHaveBeenCalledTimes(loads - 1);
			expect(transport).toHaveBeenCalledTimes(loads);
		},
	);

	it('does not reload when a first connection resumes from a cursor, even with refreshOnConnect', async () => {
		const server = createServer();
		const transport = vi.fn(server.transport);
		const { listener, connections } = scripted();
		const store = createDataStore({
			listen: listener,
			transport,
			seed: devalue.stringify({
				reads: [],
				cursors: [[todoChanges.name + '\nundefined', 'before-render']],
			}),
		});
		const list = await observed(store.read(todos, undefined));
		const handle = listen(store, { ...todoChanges, refreshOnConnect: true });
		stops.push(handle.subscribe(() => {}));
		expect(connections[0]!.request.cursor).toBe('before-render');
		connections[0]!.send({});
		connections[0]!.send({ event: { id: 'a', title: 'Atoll', done: false } });
		await vi.waitFor(() => expect(list()[0]!.title).toBe('Atoll'));
		await settle();
		expect(transport).toHaveBeenCalledTimes(1);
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

	it('keeps the feed connected when subscribers share a callback and one leaves', async () => {
		const { store, connections } = setup();
		const handle = listen(store, changes);
		const notify = vi.fn();
		const stopFirst = handle.subscribe(notify);
		const stopSecond = handle.subscribe(notify);

		stopFirst();
		stopFirst();
		expect(connections[0]!.signal.aborted).toBe(false);
		connections[0]!.send({});
		await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
		expect(handle.getSnapshot().status).toBe('live');

		stopSecond();
		expect(connections[0]!.signal.aborted).toBe(true);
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
