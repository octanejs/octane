/**
 * One owner for several replicas, as one SharedWorker serves several tabs.
 * Every tab sees the same values, the same pending edits and the same
 * rollbacks, and the owner makes each request and holds each feed once.
 */
import * as devalue from 'devalue';
import { IDBFactory } from 'fake-indexeddb';
import { postHostTask } from '../src/host-task.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	contractIdentity,
	createDataOwner,
	createDataStore,
	createReplica,
	DataRetiredError,
	DataUncertainError,
	listen,
	memoryStorage,
	read,
	serveDataOwner,
	sharedOwner,
	feed,
	write,
	type DataOwner,
	type DataReply,
	type DataStore,
	type FeedFrame,
	type Listener,
	type OwnerPort,
	type PersistOptions,
	type ReadHandle,
	type StandardSchema,
	type Transport,
} from '../src/data/index.js';
import {
	addTodo,
	createServer,
	removeTodo,
	schema,
	setDone,
	todoChanges,
	Todo,
	todoPages,
	todos,
	type TodoItem,
} from './_data-todos.js';

const closers: Array<() => void> = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

/** Every contract the tabs use: a tab of a build with other contracts is refused. */
const contracts = [todos, todoPages, addTodo, setDone, removeTodo, todoChanges];
/** A tab falls back to its own transport only when it cannot share: here, that would be a bug. */
const unshared: Transport = () => Promise.reject(new Error('this tab did not share its owner'));
const unsharedListener: Listener = () => {
	throw new Error('this tab did not share its owner');
};
const replicaOptions = { transport: unshared, listen: unsharedListener, contracts };

/**
 * An owner over `transport`, and `count` replicas connected to it by message
 * channels. With `persist`, the owner keeps the account's cache there.
 */
function tabs(
	transport: Transport,
	count: number,
	feedListener?: Listener,
	persist?: PersistOptions,
): DataStore[] {
	const owner = createDataOwner({
		transport,
		listen: feedListener,
		persist: persist && (() => persist),
	});
	return Array.from({ length: count }, () => {
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		const store = createReplica(channel.port2, { ...replicaOptions, persist });
		closers.push(() => {
			void store.retire();
			channel.port1.close();
			channel.port2.close();
		});
		return store;
	});
}

async function observed<T>(handle: ReadHandle<T>): Promise<() => T> {
	closers.push(handle.subscribe(() => {}));
	await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('ready'));
	return () => handle.getSnapshot().value!;
}

function heldFeed() {
	let first!: AbortSignal;
	const listen: Listener = async function* (_, signal) {
		first ??= signal;
		yield {};
		await new Promise((resolve) => signal.addEventListener('abort', resolve));
	};
	return {
		listen,
		get signal() {
			return first;
		},
	};
}

async function observeFeed(store: DataStore) {
	const feed = listen(store, todoChanges);
	const stop = feed.subscribe(() => {});
	closers.push(stop);
	await vi.waitFor(() => expect(feed.getSnapshot().status).toBe('live'));
	return stop;
}

function received(port: MessagePort, kind: string): Promise<void> {
	return new Promise((resolve) => {
		const receive = ({ data }: MessageEvent) => {
			if ((data.t === 'request' ? data.request.kind : data.t) !== kind) return;
			port.removeEventListener('message', receive);
			resolve();
		};
		port.addEventListener('message', receive);
	});
}

const done = (list: () => TodoItem[]) => list()[0]!.done;
const writeCount = (log: string[]) => log.filter((entry) => entry.startsWith('setDone')).length;

describe('octane/data owner and replicas', () => {
	it.each(['addEventListener', 'start'] as const)(
		'can retry a port after %s fails during setup',
		async (step) => {
			const server = createServer();
			const owner = createDataOwner({ transport: server.transport });
			const { port1, port2 } = new MessageChannel();
			closers.push(() => (owner.disconnect(port1), port1.close(), port2.close()));
			vi.spyOn(port1, step).mockImplementationOnce(() => {
				throw new Error('port not ready');
			});
			expect(() => owner.connect(port1)).toThrow('port not ready');
			owner.connect(port1);
			const store = createReplica(port2, replicaOptions);
			closers.push(() => void store.dispose());
			await store.write(addTodo, { title: 'Lagoon' });
			expect(server.rows.map((row) => row.title)).toEqual(['Tides', 'Lagoon']);
		},
	);

	it.each(['addEventListener', 'start'] as const)(
		'keeps a greeting delivered between connection attempts after %s throws',
		async (step) => {
			const server = createServer();
			const owner = createDataOwner({ transport: server.transport });
			const { port1, port2 } = new MessageChannel();
			const store = createReplica(port2, replicaOptions);
			closers.push(() => {
				void store.dispose();
				owner.disconnect(port1);
				port1.close();
				port2.close();
			});
			const greeted = received(port1, 'hello');
			if (step === 'addEventListener') {
				port1.start();
				const add = port1.addEventListener.bind(port1);
				vi.spyOn(port1, 'addEventListener')
					.mockImplementationOnce((...args) => {
						add(...args);
						throw new Error('setup interrupted');
					})
					.mockImplementationOnce(() => {
						throw new Error('retry interrupted');
					});
			} else {
				const start = port1.start.bind(port1);
				vi.spyOn(port1, 'start').mockImplementationOnce(() => {
					start();
					throw new Error('setup interrupted');
				});
			}
			expect(() => owner.connect(port1)).toThrow('setup interrupted');
			if (step === 'addEventListener') {
				// Only the first listener is attached when the greeting arrives.
				expect(() => owner.connect(port1)).toThrow('retry interrupted');
			}
			await greeted;
			owner.connect(port1);
			expect((await observed(store.read(todos)))()).toEqual(server.rows);
			await store.write(addTodo, { title: 'Lagoon' });
			expect(server.rows.map((row) => row.title)).toEqual(['Tides', 'Lagoon']);
		},
	);

	it('makes one request for a read two tabs load at once, and shows one tab’s reload in the other', async () => {
		const server = createServer();
		// A little latency, so the second tab asks while the first tab's read is in flight.
		const [first, second] = tabs(async (request, signal) => {
			await new Promise((resolve) => setTimeout(resolve, 30));
			return server.transport(request, signal);
		}, 2);
		const [one, two] = await Promise.all([
			observed(first!.read(todos, undefined)),
			observed(second!.read(todos, undefined)),
		]);
		expect(server.log).toEqual(['list']);

		server.rows[0]!.title = 'Atoll';
		await first!.read(todos, undefined).refresh();
		expect(one()[0]!.title).toBe('Atoll');
		await vi.waitFor(() => expect(two()[0]!.title).toBe('Atoll'));
		expect(server.log).toEqual(['list', 'list']);
	});

	it.each([
		['read', todos, 0],
		['view', todoPages, 0],
		['read after many writes', todos, 600],
	] as const)(
		'reloads a %s with a new request even while an older one is in flight, and keeps the newer value',
		async (_, read, writes) => {
			const server = createServer();
			const held: Array<() => void> = [];
			let hold = false;
			const cache: PersistOptions = {
				partition: 'ada',
				key: 'a session secret of at least sixteen bytes',
				storage: memoryStorage(),
				delay: 0,
			};
			const [first, second] = tabs(
				async (request, signal) => {
					// The server answers now, as of now; the reply reaches the tab when released.
					const reply = await server.transport(request, signal);
					if (hold) await new Promise<void>((resolve) => held.push(resolve));
					return reply;
				},
				2,
				undefined,
				cache,
			);
			const restoredTitle = async () => {
				const offline = createDataStore({ transport: unshared, persist: cache });
				try {
					await offline.prefetch(read as typeof todos, undefined);
					return offline.read(read as typeof todos).getSnapshot().value?.[0]?.title;
				} finally {
					await offline.dispose();
				}
			};
			const one = await observed(first!.read(read as typeof todos, undefined));
			const two = await observed(second!.read(read as typeof todos, undefined));
			// Writes do not push the read out of what the tab remembers asking for.
			for (let index = 0; index < writes; index++) {
				await second!.write(setDone, { id: `x${index}`, done: true }).catch(() => {});
			}

			hold = true;
			const older = first!.read(read as typeof todos, undefined).refresh();
			await vi.waitFor(() => expect(held).toHaveLength(1));
			server.rows[0]!.title = 'Atoll';
			// The second tab reloads after the change, so the first tab's request cannot answer it.
			const newer = second!.read(read as typeof todos, undefined).refresh();
			await vi.waitFor(() => expect(held).toHaveLength(2));
			held[1]!();
			await newer;
			expect(two()[0]!.title).toBe('Atoll');
			await vi.waitFor(async () => expect(await restoredTitle()).toBe('Atoll'));
			held[0]!();
			await older;
			await new Promise((resolve) => setTimeout(resolve, 50));
			// The older reply, finishing last, does not take the second tab back.
			expect(two()[0]!.title).toBe('Atoll');
			expect(one()[0]!.title).toBe('Tides');
			// Nor does it take the cache back: the next session starts from the newer value.
			expect(await restoredTitle()).toBe('Atoll');

			// The first tab is not left behind: what it reloads next is the newest, and is saved.
			hold = false;
			server.rows[0]!.title = 'Reef';
			await first!.read(read as typeof todos, undefined).refresh();
			await vi.waitFor(async () => expect(await restoredTitle()).toBe('Reef'));
		},
	);

	it('holds an edit to a record another tab is creating until the create is settled', async () => {
		const server = createServer();
		let release!: () => void;
		const [first, second] = tabs(async (request, signal) => {
			if (request.name === addTodo.name) {
				await new Promise<void>((resolve) => (release = resolve));
				return { ok: false, code: 'full' };
			}
			return server.transport(request, signal);
		}, 2);
		await observed(first!.read(todos, undefined));
		const two = await observed(second!.read(todos, undefined));

		const added = first!.write(addTodo, { title: 'Reef' }).catch((error) => error);
		await vi.waitFor(() => expect(two()).toHaveLength(2));
		const edited = second!.write(setDone, { id: two()[1]!.id, done: true }).catch((error) => error);
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(writeCount(server.log)).toBe(0);
		release();
		expect(((await added) as { code: string }).code).toBe('full');
		await edited;
		// The create was refused, so the edit to its record is never sent.
		expect(writeCount(server.log)).toBe(0);
		await vi.waitFor(() => expect(two()).toHaveLength(1));
	});

	it('shows a write from one tab in the other before its reply, and the same rollback when it is refused', async () => {
		const server = createServer();
		let release!: () => void;
		let refuse = true;
		const [first, second] = tabs(async (request, signal) => {
			if (request.kind === 'write') {
				await new Promise<void>((resolve) => (release = resolve));
				if (refuse) return { ok: false, code: 'missing' };
			}
			return server.transport(request, signal);
		}, 2);
		const one = await observed(first!.read(todos, undefined));
		const two = await observed(second!.read(todos, undefined));

		const refused = first!.write(setDone, { id: 'a', done: true }).catch((error) => error);
		expect(done(one)).toBe(true);
		await vi.waitFor(() => expect(done(two)).toBe(true));
		release();
		expect(((await refused) as { code: string }).code).toBe('missing');
		expect(done(one)).toBe(false);
		await vi.waitFor(() => expect(done(two)).toBe(false));

		refuse = false;
		const saved = first!.write(setDone, { id: 'a', done: true });
		await vi.waitFor(() => expect(done(two)).toBe(true));
		release();
		await saved;
		await vi.waitFor(() => expect(server.rows[0]!.done).toBe(true));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(done(two)).toBe(true);
		// The tab that showed it never sent it.
		expect(writeCount(server.log)).toBe(1);
	});

	it('settles an uncertain write in every tab once one tab learns its outcome', async () => {
		const server = createServer();
		const [first, second] = tabs(async (request, signal) => {
			if (request.kind === 'write') throw new Error('connection reset');
			return server.transport(request, signal);
		}, 2);
		const one = await observed(first!.read(todos, undefined));
		const two = await observed(second!.read(todos, undefined));

		const error = (await first!
			.write(setDone, { id: 'a', done: true })
			.catch((reason: unknown) => reason)) as DataUncertainError;
		expect(error).toBeInstanceOf(DataUncertainError);
		await vi.waitFor(() => expect(done(two)).toBe(true));

		// A receipt says it never arrived.
		first!.settle(error.operationId, false);
		expect(done(one)).toBe(false);
		await vi.waitFor(() => expect(done(two)).toBe(false));
	});

	describe('a tab opened from a server render', () => {
		/** The todo list, fresh for a minute, so a seeded or loaded value is shown without loading. */
		const list = read({
			name: todos.name,
			output: todos.output,
			entities: (todos) => Todo.from(todos),
			fresh: 60_000,
		});
		const options = { ...replicaOptions, contracts: [...contracts, list] };
		/** A page's seed: the server render's todo list, loaded `age` milliseconds before it. */
		const seedOf = (title: string, age: number, cursor?: string) =>
			devalue.stringify({
				reads: [
					{ name: list.name, input: undefined, age, value: [{ id: 'a', title, done: false }] },
				],
				cursors: cursor === undefined ? [] : [[todoChanges.name + '\nundefined', cursor]],
			});
		function connect(owner: DataOwner, seed?: string) {
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			const store = createReplica(channel.port2, { ...options, seed });
			closers.push(() => {
				void store.retire();
				channel.port1.close();
				channel.port2.close();
			});
			return store;
		}

		it.each([
			['newer than', 'Lagoon', 0, ['Lagoon', 'Lagoon']],
			['older than', 'Tides', 30_000, ['Atoll', 'Atoll']],
		] as const)(
			'shows in every tab the newer of its seed and what another tab loaded, without loading: a seed %s the load',
			async (_, title, age, shown) => {
				const server = createServer();
				server.rows[0]!.title = 'Atoll';
				const owner = createDataOwner({ transport: server.transport });
				const one = await observed(connect(owner).read(list));
				await new Promise((resolve) => setTimeout(resolve, 5));
				const two = await observed(connect(owner, seedOf(title, age)).read(list));
				await vi.waitFor(() => expect([one()[0]!.title, two()[0]!.title]).toEqual(shown));
				expect(server.log).toEqual(['list']);
			},
		);

		it.each([
			['stands at another position', { cursor: 'after-render' }],
			['has no position yet', {}],
		] as const)(
			'reloads what a feed covers when its seed stood elsewhere than the connection it joins, which %s',
			async (_, frame) => {
				const server = createServer();
				const feedListener: Listener = () => ({
					async *[Symbol.asyncIterator]() {
						yield frame;
						await new Promise(() => {});
					},
				});
				const owner = createDataOwner({ transport: server.transport, listen: feedListener });
				const first = connect(owner);
				await observed(first.read(list));
				closers.push(listen(first, todoChanges).subscribe(() => {}));
				await vi.waitFor(() =>
					expect(listen(first, todoChanges).getSnapshot().status).toBe('live'),
				);

				// The server render read its position before the connection's latest event.
				server.rows[0]!.title = 'Atoll';
				const second = connect(owner, seedOf('Tides', 0, 'before-render'));
				const two = await observed(second.read(list));
				closers.push(listen(second, todoChanges).subscribe(() => {}));
				await vi.waitFor(() => expect(two()[0]!.title).toBe('Atoll'));
			},
		);

		/** A tab whose owner the test plays: it serves the tab, and answers each read with `answer()`. */
		function playedOwner(
			answer: () => unknown,
			list2: Parameters<typeof createReplica>[1]['contracts'],
			seed?: string,
		) {
			const channel = new MessageChannel();
			channel.port1.onmessage = ({ data }) => {
				if (data.t === 'hello') channel.port1.postMessage({ t: 'live' });
				if (data.t === 'request')
					channel.port1.postMessage({
						t: 'reply',
						id: data.id,
						reply: { ok: true, value: answer() },
					});
			};
			const store = createReplica(channel.port2, { ...options, contracts: list2, seed });
			closers.push(() => {
				void store.retire();
				channel.port1.close();
				channel.port2.close();
			});
			return { store, post: (message: object) => channel.port1.postMessage(message) };
		}
		const titled = (title: string) => [{ id: 'a', title, done: false }];

		it("takes a value from an owner of an older build, which doesn't say when it was read", async () => {
			const { store, post } = playedOwner(() => [], [...contracts, list], seedOf('Tides', 0));
			const shown = await observed(store.read(list));
			post({ t: 'value', name: list.name, input: undefined, value: titled('Atoll') });
			await vi.waitFor(() => expect(shown()[0]!.title).toBe('Atoll'));
			expect(store.read(list).getSnapshot().status).toBe('ready');
		});

		it('keeps the newer of two values whose validation overlaps', async () => {
			// An output schema that answers a moment later, as an async validator does.
			const output: StandardSchema<unknown, TodoItem[]> = {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate: (value) =>
						new Promise((resolve) => setTimeout(() => resolve({ value: value as TodoItem[] }), 10)),
				},
			};
			const slow = read({ name: 'todos.slow', output });
			const { store, post } = playedOwner(() => titled('Tides'), [...contracts, slow]);
			const shown = await observed(store.read(slow));
			const loaded = Date.now();
			await new Promise((resolve) => setTimeout(resolve, 30));
			// The newer offer is validated first; the older value lands after it.
			post({
				t: 'offer',
				name: slow.name,
				input: undefined,
				value: titled('Lagoon'),
				at: loaded + 15,
			});
			post({
				t: 'value',
				name: slow.name,
				input: undefined,
				value: titled('Atoll'),
				at: loaded + 5,
			});
			await new Promise((resolve) => setTimeout(resolve, 50));
			expect(shown()[0]!.title).toBe('Lagoon');
		});

		/** The server's transport, holding each list reply, read when it was asked, until released. */
		function held(server: ReturnType<typeof createServer>) {
			const waiting: Array<() => void> = [];
			const transport: Transport = async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.name === list.name) await new Promise<void>((go) => waiting.push(go));
				return reply;
			};
			return { transport, release: () => waiting.splice(0).forEach((go) => go()) };
		}

		it('shows a newer seed in a tab that was loading, once its older load lands', async () => {
			const server = createServer();
			server.rows[0]!.title = 'Atoll';
			const { transport, release } = held(server);
			const owner = createDataOwner({ transport });
			const first = connect(owner);
			const reading = first.read(list);
			closers.push(reading.subscribe(() => {}));
			await vi.waitFor(() => expect(server.log).toEqual(['list']));
			// The page was rendered after that load started, with a newer title.
			await new Promise((resolve) => setTimeout(resolve, 5));
			const two = await observed(connect(owner, seedOf('Lagoon', 0)).read(list));
			// The offer reaches the first tab while its load is still held.
			await new Promise((resolve) => setTimeout(resolve, 20));
			release();
			await vi.waitFor(() => expect(reading.getSnapshot().value?.[0]!.title).toBe('Lagoon'));
			expect(two()[0]!.title).toBe('Lagoon');
		});

		it('reloads a seeded read after a feed gap without joining an older request in flight', async () => {
			const server = createServer();
			const feedListener: Listener = () => ({
				async *[Symbol.asyncIterator]() {
					yield { cursor: 'after-render' };
					await new Promise(() => {});
				},
			});
			const { transport, release } = held(server);
			const owner = createDataOwner({ transport, listen: feedListener });
			const first = connect(owner);
			const reading = first.read(list);
			closers.push(reading.subscribe(() => {}));
			await vi.waitFor(() => expect(server.log).toEqual(['list']));
			closers.push(listen(first, todoChanges).subscribe(() => {}));
			await vi.waitFor(() => expect(listen(first, todoChanges).getSnapshot().status).toBe('live'));

			// The first tab's load is still held when the title changes and a page renders.
			server.rows[0]!.title = 'Atoll';
			const second = connect(owner, seedOf('Tides', 0, 'before-render'));
			const handle = second.read(list);
			closers.push(handle.subscribe(() => {}));
			closers.push(listen(second, todoChanges).subscribe(() => {}));
			await vi.waitFor(() => expect(server.log).toEqual(['list', 'list']));
			release();
			await vi.waitFor(() => expect(handle.getSnapshot().value?.[0]!.title).toBe('Atoll'));
		});
	});

	it.each(['port loss', 'disposal'])(
		'releases each tab’s share of a read and feed on %s',
		async (reason) => {
			let readSignal!: AbortSignal;
			const feed = heldFeed();
			let preview!: (value: unknown) => void;
			const owner = createDataOwner({
				listen: feed.listen,
				transport: (_request, signal, show) => {
					readSignal ??= signal;
					preview ??= show!;
					show!([]);
					return new Promise(() => {});
				},
			});
			const open = async () => {
				const { port1, port2 } = new MessageChannel();
				owner.connect(port1);
				const store = createReplica(port2, replicaOptions);
				closers.push(() => (void store.dispose(), port1.close(), port2.close()));
				const list = store.read(todos);
				await observed(list);
				await observeFeed(store);
				return {
					list,
					async close() {
						if (reason === 'disposal') return store.dispose();
						const closed = new Promise<void>((resolve) =>
							port1.addEventListener('close', () => resolve()),
						);
						port2.close();
						await closed;
						owner.disconnect(port1);
					},
				};
			};
			const first = await open();
			const second = await open();

			await first.close();
			preview([{ id: 'a', title: 'Reef', done: false }]);
			await vi.waitFor(() => expect(second.list.getSnapshot().value?.[0]?.title).toBe('Reef'));
			expect(readSignal.aborted).toBe(false);
			expect(feed.signal.aborted).toBe(false);
			await second.close();
			await vi.waitFor(() => {
				expect(readSignal.aborted).toBe(true);
				expect(feed.signal.aborted).toBe(true);
			});
		},
	);

	it('disposes replicas locally and releases the owner’s last heartbeat without signing out peers', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const server = createServer();
			const [first, second] = tabs(server.transport, 2);
			// MessageChannel delivery is independent of the fake host timers.
			await new Promise((resolve) => setImmediate(resolve));
			await new Promise((resolve) => setImmediate(resolve));
			await first!.dispose();
			expect(second!.retired).toBe(false);
			await second!.dispose();
			await new Promise((resolve) => setImmediate(resolve));
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('reports a skipped erase without retiring a replica that falls back after a failed disconnect', async () => {
		const persist = {
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
		};
		const { transport } = createServer();
		const owner = createDataOwner({ transport, persist: () => persist });
		const peer = new MessageChannel();
		owner.connect(peer.port1);
		const first = createReplica(peer.port2, { ...replicaOptions, persist });
		closers.push(() => (void first.dispose(), peer.port1.close(), peer.port2.close()));
		await first.forget(todos, undefined);
		const { port1, port2 } = new MessageChannel();
		owner.connect(port1);
		// This build has different contracts, so the owner refuses it.
		const store = createReplica(port2, { contracts: [todos], transport, persist });
		closers.push(() => (void store.dispose(), port1.close(), port2.close()));
		const failure = new Error('port unavailable');
		vi.spyOn(port2, 'postMessage').mockImplementationOnce(() => {
			throw failure;
		});
		expect(() => store.dispose()).toThrow(failure);
		const erase = store.forget(todos, undefined);
		await expect(erase).rejects.toThrow(/erase/);
		await expect(erase).rejects.not.toBeInstanceOf(DataRetiredError);
		await store.prefetch(todos, undefined);
		expect(store.read(todos).getSnapshot().value?.[0]?.title).toBe('Tides');
		await store.dispose();
		expect(store.retired).toBe(true);
	});

	it('rejects an unconfirmed erase when the replica leaves', async () => {
		const persist = {
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
		};
		const [store] = tabs(createServer().transport, 1, undefined, persist);
		await store!.prefetch(todos, undefined);
		const sent = store!.forget(todos, undefined);
		await Promise.resolve();
		const queued = store!.forget({ ...todos, name: 'other' }, undefined);
		await store!.dispose();
		await expect(sent).rejects.toBeInstanceOf(DataRetiredError);
		await expect(queued).rejects.toBeInstanceOf(DataRetiredError);
	});

	it('rejects an unconfirmed erase when another tab signs out', async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const storage = memoryStorage();
		vi.spyOn(storage, 'commit').mockImplementationOnce(() => {
			started.resolve();
			return release.promise;
		});
		const [store, peer] = tabs(createServer().transport, 2, undefined, {
			storage,
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
		});
		const erase = store!.forget(todos, undefined);
		await started.promise;
		const signedOut = peer!.retire();
		try {
			await expect(erase).rejects.toBeInstanceOf(DataRetiredError);
			expect(store!.retired).toBe(true);
		} finally {
			release.resolve();
			await signedOut;
		}
	});

	it('flushes a replica’s queued save before local disposal without opening a local cache writer', async () => {
		const server = createServer();
		const backing = memoryStorage();
		let commits = 0;
		let keys = 0;
		const storage = {
			...backing,
			async commit(...args: Parameters<typeof backing.commit>) {
				commits++;
				await backing.commit(...args);
			},
		};
		const persist = {
			storage,
			partition: 'ada',
			key: () => (keys++, 'a session secret of at least sixteen bytes'),
			budget: 4096,
		};
		const [first, peer] = tabs(server.transport, 2, undefined, persist);
		await observed(first!.read(todos));
		await vi.waitFor(() => expect(commits).toBeGreaterThan(0));
		const before = commits;
		const beforeKeys = keys;
		await peer!.publish(todos, undefined, [{ id: 'a', title: 'Latest', done: false }]);
		await peer!.dispose();
		await vi.waitFor(() => expect(commits).toBeGreaterThan(before));
		await new Promise<void>((resolve) => postHostTask(resolve));
		expect(keys).toBe(beforeKeys);
		const offline = createDataStore({ transport: unshared, persist });
		expect((await observed(offline.read(todos)))()[0]!.title).toBe('Latest');
	});

	it('forwards a replica’s save whose read is let go before the host task that sends it', async () => {
		const server = createServer();
		const backing = memoryStorage();
		let saved = 0;
		const storage = {
			...backing,
			async commit(...args: Parameters<typeof backing.commit>) {
				saved += args[1].length;
				await backing.commit(...args);
			},
		};
		const persist = {
			storage,
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			budget: 4096,
		};
		const [first] = tabs(server.transport, 2, undefined, persist);
		await first!.prefetch({ ...todos, keep: 10 }, undefined);
		// A busy page runs the expired keep timer before the task that sends the change.
		const busy = performance.now();
		while (performance.now() - busy < 30);
		await vi.waitFor(() => expect(saved).toBe(1), { timeout: 1_000 });
	});

	it('holds one feed connection for every tab, and closes it when the last tab stops listening', async () => {
		const server = createServer();
		const connections: Array<{ signal: AbortSignal; send(frame: FeedFrame): void }> = [];
		const feedListener: Listener = (_request, signal) => ({
			async *[Symbol.asyncIterator]() {
				const queue: FeedFrame[] = [{}];
				let wake = () => {};
				connections.push({ signal, send: (frame) => (queue.push(frame), wake()) });
				signal.addEventListener('abort', () => wake(), { once: true });
				while (!signal.aborted) {
					if (queue.length > 0) yield queue.shift()!;
					else await new Promise<void>((resolve) => (wake = resolve));
				}
			},
		});
		const [first, second] = tabs(server.transport, 2, feedListener);
		const one = await observed(first!.read(todos, undefined));
		const two = await observed(second!.read(todos, undefined));
		const stopFirst = listen(first!, todoChanges).subscribe(() => {});
		const stopSecond = listen(second!, todoChanges).subscribe(() => {});
		await vi.waitFor(() => expect(listen(second!, todoChanges).getSnapshot().status).toBe('live'));
		expect(connections).toHaveLength(1);

		connections[0]!.send({ event: { id: 'a', title: 'Atoll', done: false } });
		await vi.waitFor(() => expect(one()[0]!.title).toBe('Atoll'));
		await vi.waitFor(() => expect(two()[0]!.title).toBe('Atoll'));

		stopFirst();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(connections[0]!.signal.aborted).toBe(false);
		stopSecond();
		await vi.waitFor(() => expect(connections[0]!.signal.aborted).toBe(true));
	});
});

/**
 * Fencing owners behind a stand-in SharedWorker: one owner per worker name, as
 * the browser keeps one worker per name, each recording the origin's account in
 * IndexedDB. Returns a function that opens a tab's replica for an account.
 */
function sharedWorkers(transport: Transport, local: Transport = unshared) {
	const owners = new Map<string, DataOwner>();
	vi.stubGlobal(
		'SharedWorker',
		class extends EventTarget {
			port: MessagePort;
			constructor(_url: string, { name }: { name: string }) {
				super();
				let owner = owners.get(name);
				if (!owner) owners.set(name, (owner = createDataOwner({ transport, fence: true })));
				const channel = new MessageChannel();
				owner.connect(channel.port1);
				this.port = channel.port2;
				closers.push(() => (channel.port1.close(), channel.port2.close()));
			}
		},
	);
	return (account: string) =>
		createReplica(sharedOwner(account)!, { ...replicaOptions, transport: local });
}

async function accountStore<T>(
	mode: IDBTransactionMode,
	use: (store: IDBObjectStore) => IDBRequest<T>,
	name = 'octane-data-account',
) {
	const opening = indexedDB.open(name, 1);
	opening.onupgradeneeded = () => opening.result.createObjectStore('account');
	const database = await new Promise<IDBDatabase>(
		(resolve) => (opening.onsuccess = () => resolve(opening.result)),
	);
	const request = use(database.transaction('account', mode).objectStore('account'));
	const value = await new Promise<T>(
		(resolve) => (request.onsuccess = () => resolve(request.result)),
	);
	database.close();
	return value;
}
const recordedAccount = () => accountStore('readonly', (store) => store.get(0));
const recordedExplicitAccount = () =>
	accountStore('readonly', (store) => store.get(0), 'octane-data-account-explicit');
const recordAccount = (value: object) => accountStore('readwrite', (store) => store.put(value, 0));

describe('octane/data replies validated by the owner', () => {
	/** A meeting's start, sent as text and validated into whatever `into` makes of it. */
	class Start {
		constructor(readonly at: string) {}
	}
	function startSchema(
		into: (at: string) => unknown,
		calls: string[],
		label: string,
		persist = false,
	) {
		const output: StandardSchema<unknown, { start: unknown }> = {
			'~standard': {
				version: 1,
				vendor: 'test',
				validate(value) {
					calls.push(label);
					const at = (value as { start?: unknown }).start;
					return typeof at === 'string'
						? { value: { start: into(at) } }
						: { issues: [{ message: 'Expected a start', path: ['start'] }] };
				},
			},
		};
		return read({ name: 'meeting', output, version: '1', persist });
	}

	/**
	 * An owner serving `count` tabs of one build. The owner and the tabs each
	 * hold their own copy of the build's contracts, as a worker and its pages do.
	 */
	function served(
		reply: unknown,
		into: (at: string) => unknown,
		options: { count?: number; ownerVersion?: string } = {},
	) {
		const calls: string[] = [];
		const onPage = startSchema(into, calls, 'page');
		const inWorker = startSchema(into, calls, 'worker');
		const ownerRead =
			options.ownerVersion === undefined
				? inWorker
				: { ...inWorker, version: options.ownerVersion };
		const owner = createDataOwner({
			transport: async () => ({
				ok: true,
				value: typeof reply === 'function' ? reply() : reply,
			}),
			contracts: [...contracts, ownerRead],
		});
		const stores = Array.from({ length: options.count ?? 1 }, () => {
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			const store = createReplica(channel.port2, {
				...replicaOptions,
				contracts: [...contracts, onPage],
			});
			closers.push(() => (void store.dispose(), channel.port1.close(), channel.port2.close()));
			return store;
		});
		return { stores, read: onPage, calls };
	}

	it('adopts a reply the owner validated with the same build’s schema, without validating it on the page', async () => {
		const {
			stores,
			read: meeting,
			calls,
		} = served({ start: '2026-11-24T10:00:00Z' }, (at) => new Date(at));
		const shown = await observed(stores[0]!.read(meeting));
		// The schema's output, a Date, crosses to the page intact.
		expect(shown().start).toEqual(new Date('2026-11-24T10:00:00Z'));
		expect(calls).toEqual(['worker']);
	});

	it('gives the value it validated to every other tab holding the read, which adopts it as it came', async () => {
		let hour = 10;
		const {
			stores,
			read: meeting,
			calls,
		} = served(
			() => ({ start: `2026-11-24T${hour++}:00:00Z` }),
			(at) => new Date(at),
			{ count: 2 },
		);
		const [first, second] = stores as [DataStore, DataStore];
		const there = await observed(second.read(meeting));
		const here = first.read(meeting);
		await observed(here);
		// A reload in one tab reaches the other, validated once, in the worker.
		await here.refresh();
		await vi.waitFor(() => expect(there().start).toEqual(new Date('2026-11-24T12:00:00Z')));
		expect(calls).toEqual(['worker', 'worker', 'worker']);
	});

	it('gives the value to another tab holding a read whose input JSON would change, such as a Date', async () => {
		let hour = 10;
		const { stores, read: meeting } = served(
			() => ({ start: `2026-11-24T${hour++}:00:00Z` }),
			(at) => at,
			{ count: 2 },
		);
		const [first, second] = stores as [DataStore, DataStore];
		const day = { on: new Date('2026-11-24T00:00:00Z') };
		const there = await observed(second.read(meeting, day));
		const here = first.read(meeting, day);
		await observed(here);
		await here.refresh();
		// The other tab finds the read by its input, so the message carries the Date as it came.
		await vi.waitFor(() => expect(there().start).toBe('2026-11-24T12:00:00Z'));
	});

	it('leaves a value the trip would change to the page’s own validator, such as a class instance', async () => {
		const {
			stores,
			read: meeting,
			calls,
		} = served({ start: '2026-11-24T10:00:00Z' }, (at) => new Start(at));
		const shown = await observed(stores[0]!.read(meeting));
		expect(shown().start).toBeInstanceOf(Start);
		expect(calls).toEqual(['worker', 'page']);
	});

	/** A list the schema makes with `extra` set as a property beside its items, as a clone would copy it. */
	const listWith = (items: unknown[], extra: unknown) => Object.assign(items, { extra });
	it.each([
		['a class instance among its items', (at: string) => [at, new Start(at)]],
		[
			'a class instance as a property beside its items',
			(at: string) => listWith([at], new Start(at)),
		],
		[
			'a function beside the items of a list with a hole',
			(at: string) => listWith([at, , at], () => at),
		],
		['a class instance 1,000 lists deep', (at: string) => nested(1000, new Start(at))],
	])('leaves a list holding %s to the page’s own validator', async (_, into) => {
		const { stores, read: meeting, calls } = served({ start: '2026-11-24T10:00:00Z' }, into);
		await observed(stores[0]!.read(meeting));
		expect(calls).toEqual(['worker', 'page']);
	});

	it('adopts a list of plain data the owner validated, holes and other properties included', async () => {
		const {
			stores,
			read: meeting,
			calls,
		} = served({ start: '2026-11-24T10:00:00Z' }, (at) => listWith([at, , { at }], [at]));
		const shown = await observed(stores[0]!.read(meeting));
		const list = shown().start as unknown as unknown[] & { extra: unknown };
		expect(list).toHaveLength(3);
		expect(1 in list).toBe(false);
		expect(list[2]).toEqual({ at: '2026-11-24T10:00:00Z' });
		expect(list.extra).toEqual(['2026-11-24T10:00:00Z']);
		expect(calls).toEqual(['worker']);
	});

	/** `inner`, in `depth` lists, each inside the next. */
	const nested = (depth: number, inner: unknown) => {
		let value = inner;
		for (let level = 0; level < depth; level++) value = [value];
		return value;
	};
	it.each([
		[
			'a list that holds itself',
			(at: string) => {
				const list: unknown[] = [at];
				list.push(list);
				return list;
			},
		],
		[
			// 2^40 paths to one object: a walk that followed each would never end.
			'one object reached by many paths',
			(at: string) => {
				let value: unknown = { at };
				for (let level = 0; level < 40; level++) value = [value, value];
				return value;
			},
		],
		['plain data 1,000 lists deep', (at: string) => nested(1000, { at })],
	])('adopts %s, which the owner validated', async (_, into) => {
		const { stores, read: meeting, calls } = served({ start: '2026-11-24T10:00:00Z' }, into);
		const shown = await observed(stores[0]!.read(meeting));
		expect(shown().start).toBeInstanceOf(Array);
		expect(calls).toEqual(['worker']);
	});

	it('keeps a property beside the items of a list with no hole', async () => {
		const {
			stores,
			calls,
			read: meeting,
		} = served({ start: '2026-11-24T10:00:00Z' }, (at) => listWith([at], [at]));
		const shown = await observed(stores[0]!.read(meeting));
		const list = shown().start as unknown as unknown[] & { extra: unknown };
		expect([...list]).toEqual(['2026-11-24T10:00:00Z']);
		expect(list.extra).toEqual(['2026-11-24T10:00:00Z']);
		expect(calls).toEqual(['worker']);
	});

	it('keeps an object the value reaches twice as one object in the tab', async () => {
		const {
			stores,
			calls,
			read: meeting,
		} = served({ start: '2026-11-24T10:00:00Z' }, (at) => {
			const shared = { at };
			return [shared, shared];
		});
		const shown = await observed(stores[0]!.read(meeting));
		const [first, second] = shown().start as unknown as [object, object];
		expect(first).toEqual({ at: '2026-11-24T10:00:00Z' });
		expect(first).toBe(second);
		expect(calls).toEqual(['worker']);
	});

	it('leaves an invalid reply to the page, which reports what was wrong', async () => {
		const { stores, read: meeting } = served({ begins: 'soon' }, (at) => at);
		const handle = stores[0]!.read(meeting);
		closers.push(handle.subscribe(() => {}));
		await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('error'));
		expect(handle.getSnapshot().error).toMatchObject({
			code: 'invalid',
			issues: [{ message: 'Expected a start' }],
		});
	});

	it('restores a cached value the worker validated, without validating it on the page', async () => {
		const storage = memoryStorage();
		let saved = 0;
		const cache: PersistOptions = {
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			storage: {
				...storage,
				async commit(partition, put, remove) {
					await storage.commit(partition, put, remove);
					if (put.some((item) => item.value !== undefined)) saved++;
				},
			},
		};
		const calls: string[] = [];
		// The cache keeps what the schema made of a value and validates that on restore, so the
		// schema must accept its own output.
		const asText = (at: string) => at;
		/** A worker over the account's cache, and one tab whose requests go through `transport`. */
		const session = (transport: Transport) => {
			const owner = createDataOwner({
				transport,
				persist: () => cache,
				contracts: [...contracts, startSchema(asText, calls, 'worker', true)],
			});
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			const meeting = startSchema(asText, calls, 'page', true);
			const store = createReplica(channel.port2, {
				...replicaOptions,
				persist: cache,
				contracts: [...contracts, meeting],
			});
			closers.push(() => (void store.dispose(), channel.port1.close(), channel.port2.close()));
			return { store, meeting };
		};
		const first = session(async () => ({ ok: true, value: { start: '2026-11-24T10:00:00Z' } }));
		await observed(first.store.read(first.meeting));
		await vi.waitFor(() => expect(saved).toBe(1));
		await first.store.dispose();

		// The next session starts offline, so what it shows comes from the cache.
		calls.length = 0;
		const next = session(() => new Promise(() => {}));
		const handle = next.store.read(next.meeting);
		closers.push(handle.subscribe(() => {}));
		await vi.waitFor(() =>
			expect(handle.getSnapshot().value).toEqual({ start: '2026-11-24T10:00:00Z' }),
		);
		expect(calls).toEqual(['worker']);
	});

	it('takes the value a seeded tab offers, as that tab’s schema made it, without validating it again', async () => {
		const owner = createDataOwner({
			transport: async () => ({ ok: true, value: { start: '2026-11-24T10:00:00Z' } }),
		});
		const calls: string[] = [];
		const tab = (seed?: string) => {
			const meeting = startSchema((at) => new Date(at), calls, 'page');
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			const store = createReplica(channel.port2, {
				...replicaOptions,
				contracts: [...contracts, meeting],
				seed,
			});
			closers.push(() => (void store.dispose(), channel.port1.close(), channel.port2.close()));
			return { store, meeting };
		};
		const loaded = tab();
		const shown = await observed(loaded.store.read(loaded.meeting));
		await new Promise((resolve) => setTimeout(resolve, 5));
		// A tab the server rendered later, with a newer start, offers its value to the others.
		const seed = devalue.stringify({
			reads: [
				{ name: 'meeting', input: undefined, age: 0, value: { start: '2026-11-24T11:00:00Z' } },
			],
		});
		const seeded = tab(seed);
		calls.length = 0;
		expect((await observed(seeded.store.read(seeded.meeting)))().start).toEqual(
			new Date('2026-11-24T11:00:00Z'),
		);
		// Its value, a Date, is what its schema made of the text: validating it again would refuse it.
		await vi.waitFor(() => expect(shown().start).toEqual(new Date('2026-11-24T11:00:00Z')));
		expect(calls).toEqual(['page']);
	});

	it('validates nothing for tabs whose build has other contracts than its own', async () => {
		const {
			stores,
			read: meeting,
			calls,
		} = served({ start: '2026-11-24T10:00:00Z' }, (at) => new Date(at), {
			ownerVersion: '2',
		});
		const shown = await observed(stores[0]!.read(meeting));
		expect(shown().start).toEqual(new Date('2026-11-24T10:00:00Z'));
		expect(calls).toEqual(['page']);
	});
});

describe('octane/data previews, writes and feed events validated by the owner', () => {
	/**
	 * One build's contracts, each schema logging `side` when it runs: a meeting
	 * read whose start becomes a Date, a write that moves it and returns it, and
	 * a feed announcing moves. The owner and the tabs each build their own copy,
	 * as a worker and its pages do.
	 */
	function build(side: string, calls: string[], delays: number[] = []) {
		const schema = (what: string) => {
			const output: StandardSchema<unknown, { start: Date }> = {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate(value) {
						calls.push(`${side} ${what}`);
						const at = (value as { start?: unknown }).start;
						const result =
							typeof at === 'string' || at instanceof Date
								? { value: { start: new Date(at) } }
								: { issues: [{ message: 'Expected a start' }] };
						const delay = side === 'worker' ? delays.shift() : undefined;
						return delay === undefined
							? result
							: new Promise((resolve) => setTimeout(() => resolve(result), delay));
					},
				},
			};
			return output;
		};
		const meeting = read({ name: 'meeting', output: schema('read') });
		const move = write({
			name: 'meeting.move',
			input: schema('input'),
			output: schema('write'),
		});
		const moved = feed({
			name: 'meeting.moved',
			event: schema('event'),
			changes: (event) => ({ read: meeting, value: event }),
			covers: ['meeting'],
		});
		return { meeting, move, moved, contracts: [...contracts, meeting, move, moved] };
	}

	function served(options: {
		transport: Transport;
		listen?: Listener;
		count?: number;
		delays?: number[];
	}) {
		const calls: string[] = [];
		const owner = createDataOwner({
			transport: options.transport,
			listen: options.listen,
			contracts: build('worker', calls, options.delays).contracts,
		});
		const page = build('page', calls);
		const stores = Array.from({ length: options.count ?? 1 }, () => {
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			const store = createReplica(channel.port2, { ...replicaOptions, contracts: page.contracts });
			closers.push(() => (void store.dispose(), channel.port1.close(), channel.port2.close()));
			return store;
		});
		return { stores, page, calls };
	}
	const at = (hour: number) => ({ start: `2026-11-24T${hour}:00:00Z` });
	const date = (hour: number) => new Date(`2026-11-24T${hour}:00:00Z`);
	const onPage = (calls: string[], what: string) => calls.filter((call) => call === `page ${what}`);

	it('shows the previews the worker validated, in the order they came, without validating them on the page', async () => {
		let reply!: () => void;
		const { stores, page, calls } = served({
			// The first preview validates more slowly than the second.
			delays: [30, 0],
			transport: (_request, _signal, preview) => {
				preview?.(at(9));
				preview?.(at(10));
				return new Promise((resolve) => (reply = () => resolve({ ok: true, value: at(11) })));
			},
		});
		const handle = stores[0]!.read(page.meeting);
		closers.push(handle.subscribe(() => {}));
		await vi.waitFor(() => expect(handle.getSnapshot().value?.start).toEqual(date(10)));
		await new Promise((resolve) => setTimeout(resolve, 50));
		// The slower first preview did not come after the second.
		expect(handle.getSnapshot()).toMatchObject({ preview: true, value: { start: date(10) } });
		reply();
		await vi.waitFor(() => expect(handle.getSnapshot().value?.start).toEqual(date(11)));
		expect(onPage(calls, 'read')).toEqual([]);
	});

	it('confirms a write with the output and the reads it returns as the worker validated them, in every tab', async () => {
		const { stores, page, calls } = served({
			count: 2,
			transport: async (request) =>
				request.kind === 'write'
					? {
							ok: true,
							value: at(14),
							refreshed: [{ name: 'meeting', input: undefined, value: at(14) }],
						}
					: { ok: true, value: at(9) },
		});
		const [mine, theirs] = stores as [DataStore, DataStore];
		const here = await observed(mine.read(page.meeting));
		const there = await observed(theirs.read(page.meeting));
		const output = await mine.write(page.move, { start: date(14) });
		expect(output).toEqual({ start: date(14) });
		await vi.waitFor(() => expect(there().start).toEqual(date(14)));
		expect(here().start).toEqual(date(14));
		// Each tab validated the write's input for its own edit, and nothing the server sent.
		expect(onPage(calls, 'write')).toEqual([]);
		expect(onPage(calls, 'read')).toEqual([]);
	});

	it('applies feed events the worker validated, without validating them on the page', async () => {
		const { stores, page, calls } = served({
			transport: async () => ({ ok: true, value: at(9) }),
			listen: async function* () {
				yield { cursor: '1', event: at(15) } as FeedFrame;
				await new Promise(() => {});
			},
		});
		const shown = await observed(stores[0]!.read(page.meeting));
		closers.push(listen(stores[0]!, page.moved).subscribe(() => {}));
		await vi.waitFor(() => expect(shown().start).toEqual(date(15)));
		expect(onPage(calls, 'event')).toEqual([]);
	});

	it('shows a preview whose validated value is not an object, validated again on the page from what the server sent', async () => {
		const calls: string[] = [];
		// Text in, a number out: validating the number again fails.
		const count = (side: string) =>
			read({
				name: 'count',
				output: {
					'~standard': {
						version: 1,
						vendor: 'test',
						validate(value) {
							calls.push(side);
							return typeof value === 'string'
								? { value: Number(value) }
								: { issues: [{ message: 'Expected text' }] };
						},
					},
				} as StandardSchema<unknown, number>,
			});
		const owner = createDataOwner({
			transport: (_request, _signal, preview) => {
				preview?.('41');
				return new Promise(() => {});
			},
			contracts: [...contracts, count('worker')],
		});
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		const page = count('page');
		const store = createReplica(channel.port2, {
			...replicaOptions,
			contracts: [...contracts, page],
		});
		closers.push(() => (void store.dispose(), channel.port1.close(), channel.port2.close()));
		const handle = store.read(page);
		closers.push(handle.subscribe(() => {}));
		await vi.waitFor(() =>
			expect(handle.getSnapshot()).toMatchObject({ preview: true, value: 41 }),
		);
		expect(calls).toEqual(['worker', 'page']);
	});

	it('leaves a write reply to the page when a read it returns does not validate in the worker', async () => {
		const { stores, page, calls } = served({
			transport: async (request) =>
				request.kind === 'write'
					? {
							ok: true,
							value: at(14),
							refreshed: [{ name: 'meeting', input: undefined, value: { begins: 'soon' } }],
						}
					: { ok: true, value: at(9) },
		});
		await observed(stores[0]!.read(page.meeting));
		await stores[0]!.write(page.move, { start: date(14) });
		// The page validates the whole reply itself, output included.
		expect(onPage(calls, 'write')).toEqual(['page write']);
	});
});

describe('octane/data contract identity', () => {
	const shaped = (shape: object): StandardSchema<unknown, { start: string }> => ({
		'~standard': {
			version: 1,
			vendor: 'test',
			validate: (value: unknown) => ({ value: value as { start: string } }),
			jsonSchema: { input: () => shape, output: () => shape },
		} as never,
	});
	const build = (writeShape: object, eventShape: object) => [
		write({ name: 'meeting.move', input: shaped({}), output: shaped(writeShape) }),
		feed({ name: 'meeting.moved', event: shaped(eventShape), changes: () => [], covers: [] }),
	];
	const text = { type: 'object', properties: { start: { type: 'string' } } };
	const number = { type: 'object', properties: { start: { type: 'number' } } };

	it('tells builds apart by the shape of each write’s output and each feed’s event', () => {
		expect(contractIdentity(build(text, text))).toBe(contractIdentity(build(text, text)));
		expect(contractIdentity(build(number, text))).not.toBe(contractIdentity(build(text, text)));
		expect(contractIdentity(build(text, number))).not.toBe(contractIdentity(build(text, text)));
	});

	it('tells a write with an output schema from one without, whatever the schema describes', () => {
		// A schema that describes no shape, as many with transforms do.
		const opaque: StandardSchema<unknown, unknown> = {
			'~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) },
		};
		const move = (output?: StandardSchema<unknown, unknown>) => [
			write({ name: 'meeting.move', input: opaque, ...(output && { output }) }),
		];
		expect(contractIdentity(move(opaque))).not.toBe(contractIdentity(move()));
		expect(contractIdentity(move(opaque))).toBe(contractIdentity(move(opaque)));
	});

	it('tells builds apart by each write’s and each feed’s version, where their schemas describe nothing', () => {
		const opaque: StandardSchema<unknown, unknown> = {
			'~standard': { version: 1, vendor: 'test', validate: (value: unknown) => ({ value }) },
		};
		const versioned = (writeVersion: string, feedVersion: string) => [
			write({ name: 'meeting.move', input: opaque, output: opaque, version: writeVersion }),
			feed({
				name: 'meeting.moved',
				event: opaque,
				changes: () => [],
				covers: [],
				version: feedVersion,
			}),
		];
		expect(contractIdentity(versioned('', ''))).toBe(contractIdentity(versioned('', '')));
		expect(contractIdentity(versioned('2', ''))).not.toBe(contractIdentity(versioned('', '')));
		expect(contractIdentity(versioned('', '2'))).not.toBe(contractIdentity(versioned('', '')));
	});

	it('keeps a tab whose build declares another version of a write on its own store', async () => {
		const server = createServer();
		const owner = createDataOwner({ transport: server.transport });
		const own: string[] = [];
		const tab = (list: typeof contracts) => {
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			closers.push(() => (channel.port1.close(), channel.port2.close()));
			const store = createReplica(channel.port2, {
				transport: (request, signal) => (own.push(request.name), server.transport(request, signal)),
				contracts: list,
			});
			closers.push(() => void store.dispose());
			return store;
		};
		const nextDeploy = contracts.map((contract) =>
			contract === setDone ? { ...setDone, version: '2' } : contract,
		);
		await observed(tab(contracts).read(todos));
		await observed(tab(nextDeploy).read(todos));
		// The first build set the owner's contracts; the other deploy loaded on its own.
		expect(own).toEqual(['todos.list']);
		expect(server.log).toEqual(['list', 'list']);
	});
});

describe('octane/data owners across builds and crashes', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('shares the owner only between builds with the same contracts; any other tab keeps its own store', async () => {
		const server = createServer();
		const owner = createDataOwner({
			transport: async (request, signal) => {
				await new Promise((resolve) => setTimeout(resolve, 30));
				return server.transport(request, signal);
			},
		});
		const own: string[] = [];
		const tab = (port: MessagePort | null, list: typeof contracts) =>
			createReplica(port, {
				transport: (request, signal) => (own.push(request.name), server.transport(request, signal)),
				contracts: list,
			});
		const connected = () => {
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			closers.push(() => (channel.port1.close(), channel.port2.close()));
			return channel.port2;
		};
		// Another deploy, which no longer has `removeTodo`, and a browser without SharedWorker.
		const stores = [
			tab(connected(), contracts),
			tab(connected(), contracts),
			tab(
				connected(),
				contracts.filter((contract) => contract !== removeTodo),
			),
			tab(null, contracts),
		];
		for (const store of stores) closers.push(() => void store.retire());
		await Promise.all(stores.map((store) => observed(store.read(todos, undefined))));
		// The compatible pair shared one request; the others each loaded on their own.
		expect(own).toEqual(['todos.list', 'todos.list']);
		expect(server.log).toEqual(['list', 'list', 'list']);
	});

	it('reconnects to a new owner when the worker stops answering, without sending a write twice', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const server = createServer();
		const workers: Array<{ channel: MessageChannel; hang: boolean }> = [];
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port: MessagePort;
				constructor() {
					super();
					// Each construction after a crash starts a new worker, with a new owner.
					const worker = { channel: new MessageChannel(), hang: false };
					workers.push(worker);
					createDataOwner({
						transport: async (request, signal) => {
							if (worker.hang) return new Promise<DataReply>(() => {});
							return server.transport(request, signal);
						},
					}).connect(worker.channel.port1);
					this.port = worker.channel.port2;
					closers.push(() => (worker.channel.port1.close(), worker.channel.port2.close()));
				}
			},
		);
		const store = createReplica(sharedOwner('ada'), replicaOptions);
		closers.push(() => void store.retire());
		const list = store.read(todos, undefined);
		await observed(list);

		// The worker stops answering, with a reload and a write in flight.
		workers[0]!.hang = true;
		const reload = list.refresh();
		const write = store.write(setDone, { id: 'a', done: true }).catch((error: unknown) => error);
		await vi.waitFor(() => expect(done(() => list.getSnapshot().value!)).toBe(true));
		workers[0]!.channel.port1.close();
		await vi.advanceTimersByTimeAsync(20_000);

		await vi.waitFor(() => expect(workers).toHaveLength(2));
		await reload;
		expect(list.getSnapshot().status).toBe('ready');
		// The write may have reached the server before the crash, so it is uncertain, never resent.
		expect(await write).toBeInstanceOf(DataUncertainError);
		expect(writeCount(server.log)).toBe(0);
	});

	it('serves a tab again when it wakes after being dropped as silent, while its account is unchanged', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const server = createServer();
		const signals: AbortSignal[] = [];
		const feedListener: Listener = (_request, signal) => ({
			async *[Symbol.asyncIterator]() {
				signals.push(signal);
				yield {};
				await new Promise((resolve) => signal.addEventListener('abort', resolve));
			},
		});
		const owner = createDataOwner({ transport: server.transport, listen: feedListener });
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		closers.push(() => (channel.port1.close(), channel.port2.close()));
		// A frozen tab runs nothing, its heartbeat included, until it resumes.
		const store = createReplica(channel.port2, replicaOptions);
		const list = store.read(todos, undefined);
		await observed(list);
		closers.push(listen(store, todoChanges).subscribe(() => {}));
		await vi.waitFor(() => expect(signals).toHaveLength(1));

		document.dispatchEvent(new Event('freeze'));
		await vi.advanceTimersByTimeAsync(20_000);
		await vi.waitFor(() => expect(signals[0]!.aborted).toBe(true));
		document.dispatchEvent(new Event('resume'));
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
		expect(store.retired).toBe(false);
		// Its feed connects again through the owner.
		await vi.advanceTimersByTimeAsync(5_000);
		await vi.waitFor(() => expect(signals).toHaveLength(2));

		// Silent again, it is dropped again.
		document.dispatchEvent(new Event('freeze'));
		await vi.advanceTimersByTimeAsync(20_000);
		await vi.waitFor(() => expect(signals[1]!.aborted).toBe(true));
		document.dispatchEvent(new Event('resume'));
	});

	it('keeps its owner while the browser throttles its timers, as long as each ping is answered', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const server = createServer();
		const owner = createDataOwner({ transport: server.transport });
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		closers.push(() => (channel.port1.close(), channel.port2.close()));
		const store = createReplica(channel.port2, replicaOptions);
		const list = store.read(todos, undefined);
		await observed(list);
		// A background tab's timers fire a minute apart; each ping is still answered.
		for (let tick = 0; tick < 4; tick++) {
			vi.setSystemTime(Date.now() + 60_000);
			await vi.advanceTimersByTimeAsync(5_000);
			await new Promise((resolve) => setImmediate(resolve));
		}
		// Still served by the owner: this tab's own transport would refuse.
		await list.refresh();
		expect(list.getSnapshot().status).toBe('ready');
		expect(server.log).toEqual(['list', 'list']);
	});

	it('drops a tab that stops answering from the feeds it listened to', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const server = createServer();
		const signals: AbortSignal[] = [];
		const feedListener: Listener = (_request, signal) => ({
			async *[Symbol.asyncIterator]() {
				signals.push(signal);
				yield {};
				await new Promise((resolve) => signal.addEventListener('abort', resolve));
			},
		});
		const owner = createDataOwner({ transport: server.transport, listen: feedListener });
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		const store = createReplica(channel.port2, replicaOptions);
		closers.push(() => (channel.port1.close(), channel.port2.close()));
		const stop = listen(store, todoChanges).subscribe(() => {});
		closers.push(stop);
		await vi.waitFor(() => expect(listen(store, todoChanges).getSnapshot().status).toBe('live'));

		// The tab's process ends without a word: its port goes quiet.
		channel.port2.close();
		await vi.advanceTimersByTimeAsync(20_000);
		await vi.waitFor(() => expect(signals[0]!.aborted).toBe(true));
	});
});

describe('octane/data in a SharedWorker', () => {
	beforeEach(() => {
		globalThis.indexedDB = new IDBFactory();
	});
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	/** Buffer tab messages so a test can close a port during admission or delivery. */
	function bufferedTab(owner: DataOwner, account = 'ada', persist?: PersistOptions) {
		let receive!: (event: { data: unknown }) => void;
		let deliver!: typeof receive;
		let held: { t: string }[] | undefined = [];
		const send = vi.fn((data: unknown) => deliver({ data }));
		const host: OwnerPort = {
			addEventListener: (_, listener) => (receive = listener),
			postMessage: send,
		};
		owner.connect(host);
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port: OwnerPort = {
					addEventListener: (_, listener) => (deliver = listener),
					postMessage(data: { t: string }) {
						if (held) held.push(data);
						else receive({ data });
					},
				};
			},
		);
		const store = createReplica(sharedOwner(account), { ...replicaOptions, persist });
		const disconnect = vi.fn(() => owner.disconnect(host));
		closers.push(disconnect, () => void store.dispose());
		return {
			store,
			host,
			send,
			disconnect,
			hold() {
				held = [];
			},
			release(until?: 'disconnect') {
				const messages = held!;
				held = undefined;
				for (const data of messages) {
					if (data.t === until) break;
					receive({ data });
				}
			},
			afterNextDelivery(callback: () => void) {
				send.mockImplementationOnce((data) => {
					deliver({ data });
					callback();
				});
			},
			lose() {
				send.mockImplementation(() => {
					disconnect();
					throw new Error('port closed');
				});
			},
		};
	}

	/** An open port's delivery error still surfaces outside the owner. */
	async function failedDelivery(
		tab: ReturnType<typeof bufferedTab>,
		deliver: () => void,
		during?: () => void,
	) {
		const broken = new Error('port failed');
		tab.send.mockImplementationOnce(() => {
			during?.();
			throw broken;
		});
		const errors: unknown[] = [];
		const report = (error: unknown) => errors.push(error);
		process.on('unhandledRejection', report);
		try {
			deliver();
			await vi.waitFor(() => expect(errors).toEqual([broken]));
		} finally {
			process.off('unhandledRejection', report);
		}
	}

	function liveTab(owner: DataOwner) {
		const tab = bufferedTab(owner);
		tab.release();
		return tab;
	}

	/** A pending write transaction keeps the owner from checking the account until release. */
	async function holdAccount(name = 'octane-data-account') {
		let held = true;
		const release = () => {
			held = false;
		};
		closers.push(release);
		await accountStore(
			'readwrite',
			(store) => {
				const hold = () => {
					if (held) store.get(0).onsuccess = hold;
				};
				hold();
				return store.get(0);
			},
			name,
		);
		return release;
	}

	function portTab(
		owner: DataOwner,
		persist?: PersistOptions,
		receipt = persist?.journal?.receipt,
	) {
		const { port1, port2 } = new MessageChannel();
		owner.connect(port1);
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port = port2;
			},
		);
		const store = createReplica(sharedOwner('ada'), {
			...replicaOptions,
			persist,
			contracts: receipt ? [...contracts, receipt] : contracts,
		});
		closers.push(() => {
			void store.dispose();
			owner.disconnect(port1);
			port1.close();
			port2.close();
		});
		return { store, port: port1, replica: port2 };
	}

	it.each(['same', 'other'])(
		'waits for a real frame after the last listener leaves and the %s tab subscribes',
		async (which) => {
			const admit = await holdAccount();
			const frame = Promise.withResolvers<void>();
			closers.push(frame.resolve);
			const owner = createDataOwner({
				fence: true,
				transport: createServer().transport,
				async *listen(_, signal) {
					const closed = new Promise((resolve) => signal.addEventListener('abort', resolve));
					if (which === 'other') owner.disconnect(first.port);
					await frame.promise;
					yield { event: { id: 'a', title: 'Reef', done: true } };
					await closed;
				},
			});
			const first = portTab(owner);
			const stopped = received(first.port, 'unlisten');
			const stop = listen(first.store, todoChanges).subscribe(() => {});
			stop();
			await stopped;
			const next = which === 'same' ? first : portTab(owner);
			const reading = received(next.port, 'read');
			const list = next.store.read(todos);
			closers.push(list.subscribe(() => {}));
			await reading;
			const feed = listen(next.store, todoChanges);
			closers.push(feed.subscribe(() => {}));
			const queued = received(next.port, 'write');
			const write = next.store.write(setDone, { id: 'a', done: true });
			await queued;
			admit();
			await write;
			await vi.waitFor(() =>
				expect(list.getSnapshot()).toMatchObject({ status: 'ready', refreshing: false }),
			);
			expect(feed.getSnapshot().status).toBe('connecting');
			frame.resolve();
			await vi.waitFor(() => {
				expect(feed.getSnapshot().status).toBe('live');
				expect(list.getSnapshot().value?.[0]?.title).toBe('Reef');
			});
		},
	);

	async function pausedFeed(
		fence: true | 'explicit',
		cursor?: string,
		transport: Transport = createServer().transport,
	) {
		const frame = Promise.withResolvers<void>();
		closers.push(frame.resolve);
		const signals: AbortSignal[] = [];
		const listen: Listener = async function* (_, signal) {
			const first = signals.length === 0;
			signals.push(signal);
			const closed = new Promise((resolve) => signal.addEventListener('abort', resolve));
			if (first && cursor) yield { cursor };
			await frame.promise;
			yield { cursor: '2', event: { id: 'a', title: first ? 'Reef' : 'Lagoon', done: true } };
			await closed;
		};
		const owner = createDataOwner({ fence, transport, listen });
		if (fence === 'explicit') await owner.activate('ada');
		return { owner, signals, release: frame.resolve };
	}

	it.each([
		[true, 'before disposal'],
		[true, 'after disposal'],
		[true, 'queued join'],
		['explicit', 'before disposal'],
		['explicit', 'after disposal'],
		['explicit', 'queued join'],
	] as const)(
		'shares a feed only while subscriptions overlap with fence %s (%s)',
		async (fence, order) => {
			const { owner, release } = await pausedFeed(fence, '1');
			const first = liveTab(owner);
			const stop = await observeFeed(first.store);
			const last = liveTab(owner);
			if (order === 'queued join') await observed(last.store.read(todoPages));
			else await observeFeed(last.store);
			const next = liveTab(owner);
			const list = await observed(next.store.read(todos));
			first.hold();
			last.hold();
			next.hold();
			if (order === 'queued join') {
				closers.push(listen(last.store, todoChanges).subscribe(() => {}));
			}
			stop();
			const updates = listen(next.store, todoChanges);
			closers.push(updates.subscribe(() => {}));
			await new Promise((resolve) => setImmediate(resolve));
			await last.store.dispose();
			const delivery = {
				'before disposal': [first, next, last],
				'after disposal': [first, last, next],
				// The last tab listens first. Its disconnect runs after both peers' messages.
				'queued join': [last, first, next],
			};
			for (const tab of delivery[order]) tab.release();
			await observed(next.store.read(todoPages));
			const gap = order === 'after disposal';
			expect(updates.getSnapshot().status).toBe(gap ? 'connecting' : 'live');
			release();
			await vi.waitFor(() => expect(list()[0]!.title).toBe(gap ? 'Lagoon' : 'Reef'));
		},
	);

	it.each([
		[true, 'dispose'],
		['explicit', 'dispose'],
		['explicit', 'retire'],
	] as const)(
		'waits for the first frame with fence %s if %s precedes a queued listen',
		async (fence, leave) => {
			const { owner, signals, release } = await pausedFeed(fence);
			const first = liveTab(owner);
			closers.push(listen(first.store, todoChanges).subscribe(() => {}));
			await vi.waitFor(() => expect(signals).toHaveLength(1));
			const next = liveTab(owner);
			await observed(next.store.read(todoPages));
			next.hold();
			const list = next.store.read(todos);
			closers.push(list.subscribe(() => {}));
			await new Promise((resolve) => setImmediate(resolve));
			const updates = listen(next.store, todoChanges);
			closers.push(updates.subscribe(() => {}));
			await new Promise((resolve) => setImmediate(resolve));
			// The read lets the old tab leave before the new listen.
			next.release();
			await first.store[leave]();
			await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
			expect(updates.getSnapshot().status).toBe('connecting');
			expect(signals[0]!.aborted).toBe(true);
			release();
			await vi.waitFor(() => expect(list.getSnapshot().value?.[0]?.title).toBe('Lagoon'));
		},
	);

	it.each([true, 'explicit'] as const)(
		'keeps an overlapping feed when a peer takes over a separate read with fence %s',
		async (fence) => {
			const shared = pendingRead('Tides', 'Atoll');
			const { owner, release } = await pausedFeed(fence, '1', shared.transport);
			const reader = liveTab(owner);
			await observed(reader.store.read(todos));
			const listener = liveTab(owner);
			await observeFeed(listener.store);
			const next = liveTab(owner);
			await vi.waitFor(() => expect(next.send).toHaveBeenCalledWith({ t: 'live' }));
			reader.hold();
			listener.hold();
			next.hold();
			// Two reads keep the listener's disconnect behind the new tab's subscription.
			for (const name of ['one', 'two']) {
				closers.push(listener.store.read({ ...todos, name }).subscribe(() => {}));
			}
			const list = next.store.read(todos);
			closers.push(list.subscribe(() => {}));
			await new Promise((resolve) => setImmediate(resolve));
			await reader.store.dispose();
			await listener.store.dispose();
			reader.release();
			listener.release();
			next.release();
			// Subscribe after taking over the read and before the old listener disconnects.
			await Promise.resolve();
			await observeFeed(next.store);
			await shared.finish(list);
			release();
			await vi.waitFor(() => expect(list.getSnapshot().value?.[0]?.title).toBe('Reef'));
		},
	);

	function pendingRead(preview = 'Tides', result = 'Reef') {
		const answer = Promise.withResolvers<DataReply>();
		const transport = vi
			.fn<Transport>()
			.mockRejectedValue(new Error('offline'))
			.mockImplementationOnce((_, signal, show) => {
				signal.addEventListener('abort', () => answer.reject(signal.reason));
				show!([{ id: 'a', title: preview, done: false }]);
				return answer.promise;
			});
		async function finish(list: ReadHandle<TodoItem[]>) {
			await vi.waitFor(() =>
				expect(list.getSnapshot()).toMatchObject({ preview: true, value: [{ title: preview }] }),
			);
			const value = [{ id: 'a', title: result, done: true }];
			answer.resolve({ ok: true, value });
			await vi.waitFor(() => expect(list.getSnapshot()).toMatchObject({ value, preview: false }));
		}
		return { transport, finish };
	}

	it.each(['disposal', 'disposal followed by cancellation', 'retirement followed by cancellation'])(
		'keeps a shared read while checking another tab for the same explicit account after %s',
		async (departure) => {
			const tagged = { ...todos, tags: ['items'] };
			const { transport, finish } = pendingRead();
			const owner = createDataOwner({ fence: 'explicit', transport });
			await owner.activate('ada');
			const first = portTab(owner);
			await observed(first.store.read(tagged));
			let cancel: (() => Promise<void>) | undefined;
			if (departure !== 'disposal') {
				const other = portTab(owner);
				const shared = other.store.read(tagged);
				const stop = shared.subscribe(() => {});
				await vi.waitFor(() => expect(shared.getSnapshot().preview).toBe(true));
				cancel = () => {
					const cancelled = received(other.port, 'cancel');
					stop();
					other.store.invalidate(['items']);
					return cancelled;
				};
			}
			const admit = await holdAccount('octane-data-account-explicit');
			const peer = portTab(owner);
			const sent = vi.spyOn(peer.port, 'postMessage');
			const queued = received(peer.port, 'read');
			const list = peer.store.read(tagged);
			closers.push(list.subscribe(() => {}));
			await queued;
			if (departure === 'retirement followed by cancellation') {
				const confirmed = received(first.replica, 'retired');
				await first.store.retire();
				await confirmed;
			} else {
				const closed = received(first.port, 'disconnect');
				await first.store.dispose();
				await closed;
			}
			if (cancel) await cancel();
			expect(sent).not.toHaveBeenCalled();
			admit();
			await finish(list);
		},
	);

	it.each([
		[true, 'cancel', 'overlap'],
		[true, 'cancel', 'gap'],
		[true, 'dispose', 'overlap'],
		[true, 'dispose', 'gap'],
		['explicit', 'cancel', 'overlap'],
		['explicit', 'cancel', 'gap'],
		['explicit', 'dispose', 'overlap'],
		['explicit', 'dispose', 'gap'],
	] as const)(
		'handles a disposed tab’s queued read with fence %s (%s with a subscription %s)',
		async (fence, action, timing) => {
			const tagged = { ...todos, tags: ['items'] };
			const { transport, finish } = pendingRead();
			const owner = createDataOwner({ fence, transport });
			if (fence === 'explicit') await owner.activate('ada');
			const first = liveTab(owner);
			const shared = first.store.read(tagged);
			const stop = shared.subscribe(() => {});
			await vi.waitFor(() => expect(shared.getSnapshot().preview).toBe(true));
			const leaving = liveTab(owner);
			const next = liveTab(owner);
			await vi.waitFor(() => {
				expect(leaving.send).toHaveBeenCalledWith({ t: 'live' });
				expect(next.send).toHaveBeenCalledWith({ t: 'live' });
			});
			leaving.send.mockClear();
			first.hold();
			leaving.hold();
			next.hold();

			if (action === 'cancel') {
				stop();
				first.store.invalidate(['items']);
			} else await first.store.dispose();
			const list = next.store.read(tagged);
			closers.push(
				leaving.store.read(tagged).subscribe(() => {}),
				list.subscribe(() => {}),
			);
			await new Promise((resolve) => setImmediate(resolve));
			if (action === 'cancel') {
				await leaving.store.dispose();
				for (const tab of timing === 'overlap' ? [leaving, first] : [first, leaving]) tab.release();
				next.release();
			} else {
				first.release();
				// Close the middle tab after the first disconnect, before its queued read runs.
				queueMicrotask(() => {
					void leaving.store.dispose();
					if (timing === 'overlap') next.release();
				});
				leaving.release();
				if (timing === 'gap') {
					await new Promise((resolve) => setImmediate(resolve));
					next.release();
				}
			}

			if (timing === 'overlap') {
				await finish(list);
			} else {
				await vi.waitFor(() =>
					expect(list.getSnapshot().error).toMatchObject({ message: 'offline' }),
				);
			}
			expect(transport).toHaveBeenCalledTimes(timing === 'overlap' ? 1 : 2);
			expect(leaving.send).not.toHaveBeenCalled();
		},
	);

	it.each(['before', 'after'])(
		'handles a cancellation sent %s a peer requests the same read, even if the sender leaves',
		async (order) => {
			const tagged = { ...todos, tags: ['items'] };
			const original = Promise.withResolvers<DataReply>();
			let initial: AbortSignal | undefined;
			const owner = createDataOwner({
				fence: true,
				transport(_, signal, show) {
					if (initial) return Promise.resolve({ ok: true, value: [] });
					initial = signal;
					signal.addEventListener('abort', () => original.reject(signal.reason));
					show!([]);
					return original.promise;
				},
			});
			const first = liveTab(owner);
			await observed(first.store.read(tagged));
			const peer = liveTab(owner);
			await observed(peer.store.read(todoPages));
			first.hold();
			peer.hold();
			first.store.invalidate(['items']);
			const list = peer.store.read(tagged);
			closers.push(list.subscribe(() => {}));
			await new Promise((resolve) => setImmediate(resolve));
			for (const tab of order === 'before' ? [first, peer] : [peer, first]) tab.release();
			await first.store.dispose();

			if (order === 'after') {
				await vi.waitFor(() => expect(list.getSnapshot().preview).toBe(true));
				original.resolve({ ok: true, value: [] });
			}
			await vi.waitFor(() =>
				expect(list.getSnapshot()).toMatchObject({ status: 'ready', value: [], preview: false }),
			);
			expect(initial?.aborted).toBe(order === 'before');
		},
	);

	it.each([
		[true, 'before'],
		[true, 'after'],
		['explicit', 'before'],
		['explicit', 'after'],
	] as const)(
		'keeps read order with fence %s when a peer asks %s a disposed tab’s reload',
		async (fence, order) => {
			const tagged = { ...todos, tags: ['items'] };
			const original = pendingRead('Atoll', 'Lagoon');
			const fresh = pendingRead();
			original.transport.mockImplementationOnce(fresh.transport);
			const owner = createDataOwner({
				fence,
				transport(request, signal, show) {
					if (request.name === todoPages.name) return Promise.resolve({ ok: true, value: [] });
					return original.transport(request, signal, show);
				},
			});
			if (fence === 'explicit') await owner.activate('ada');
			const leaving = liveTab(owner);
			await observed(leaving.store.read(tagged));
			const other = liveTab(owner).store.read(tagged);
			await observed(other);
			const next = liveTab(owner);
			await vi.waitFor(() => expect(next.send).toHaveBeenCalledWith({ t: 'live' }));
			leaving.hold();
			next.hold();
			leaving.store.invalidate(['items']);
			// An unrelated read puts this tab's request after the reload.
			if (order === 'after') closers.push(next.store.read(todoPages).subscribe(() => {}));
			const list = next.store.read(tagged);
			closers.push(list.subscribe(() => {}));
			await new Promise((resolve) => setImmediate(resolve));
			await leaving.store.dispose();
			leaving.release();
			next.release();
			await vi.waitFor(() => expect(list.getSnapshot().preview).toBe(true));
			if (order === 'after') await fresh.finish(list);
			await original.finish(other);
			expect(original.transport).toHaveBeenCalledTimes(order === 'after' ? 2 : 1);
			await vi.waitFor(() =>
				expect(list.getSnapshot().value?.[0]?.title).toBe(order === 'after' ? 'Reef' : 'Lagoon'),
			);
		},
	);

	it('skips a read that loses its last tab before transport starts', async () => {
		const server = createServer();
		const owner = createDataOwner({ transport: server.transport });
		const tab = bufferedTab(owner);
		closers.push(tab.store.read(todos).subscribe(() => {}));
		await new Promise((resolve) => setImmediate(resolve));
		tab.release();
		tab.disconnect();
		await new Promise((resolve) => setImmediate(resolve));
		expect(server.log).toEqual([]);
	});

	function receiptPersistence(persist = true, output = schema<{ applied: boolean }>(() => true)) {
		const receipt = read({
			name: 'receipt',
			input: schema<{ operationId: string }>(() => true),
			output,
			tags: ['receipts'],
			persist,
		});
		return {
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			storage: memoryStorage(),
			journal: { writes: [], receipt },
		};
	}

	it.each(['before its queue turn', 'before dispatch'])(
		'shares an ordinary read if a receipt lookup for the same key loses its tab %s',
		async (when) => {
			const persist = receiptPersistence(false);
			const { receipt } = persist.journal;
			const input = { operationId: 'x' };
			const reply = Promise.withResolvers<DataReply>();
			const transport = vi
				.fn<Transport>()
				.mockResolvedValueOnce({ ok: true, value: { applied: false } })
				.mockReturnValue(reply.promise);
			const owner = createDataOwner({ fence: when === 'before its queue turn', transport });
			const observer = liveTab(owner).store.read(receipt, input);
			await observed(observer);
			const reader = liveTab(owner);
			const loaded = reader.store.prefetch(receipt, input);
			await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));

			// Only this replica has a journal. Its first receipt lookup is still
			// queued when it disconnects and cannot replace the ordinary read.
			const leaving = bufferedTab(owner, 'ada', persist);
			leaving.release();
			await vi.waitFor(() => expect(leaving.send).toHaveBeenCalledWith({ t: 'live' }));
			leaving.hold();
			closers.push(leaving.store.read(receipt, input).subscribe(() => {}));
			await new Promise((resolve) => setImmediate(resolve));
			leaving.release();
			await leaving.store.dispose();
			await new Promise((resolve) => setImmediate(resolve));

			transport.mockRejectedValue(new Error('offline'));
			const late = liveTab(owner);
			const joined = late.store.prefetch(receipt, input);
			await vi.waitFor(() => expect(late.send).toHaveBeenCalledWith({ t: 'live' }));
			await new Promise((resolve) => setImmediate(resolve));
			const value = { applied: true };
			reply.resolve({ ok: true, value });
			await Promise.all([loaded, joined]);
			expect(late.store.read(receipt, input).getSnapshot().value).toEqual(value);
			expect(reader.store.read(receipt, input).getSnapshot().value).toEqual(value);
			await vi.waitFor(() => expect(observer.getSnapshot().value).toEqual(value));
			expect(transport).toHaveBeenCalledTimes(2);
		},
	);

	it.each(['success', 'failure'])(
		'delivers a receipt %s before a newer reload answered in the same turn',
		async (result) => {
			const persist = receiptPersistence(false);
			const { receipt } = persist.journal;
			const input = { operationId: 'x' };
			const earlier = Promise.withResolvers<DataReply>();
			const later = Promise.withResolvers<DataReply>();
			const offline = { ok: false, code: 'offline' } as const;
			const transport = vi
				.fn<Transport>()
				.mockResolvedValueOnce(offline)
				.mockReturnValueOnce(earlier.promise)
				.mockReturnValueOnce(later.promise);
			const owner = createDataOwner({ transport });
			const ordinary = portTab(owner, undefined, receipt).store.read(receipt, input);
			const journal = portTab(owner, persist);
			const handle = journal.store.read(receipt, input);

			// The ordinary tab has asked before, so its reload starts a newer request.
			await ordinary.refresh();
			const lookup = handle.refresh();
			await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
			const reload = ordinary.refresh();
			await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(3));
			const value = { applied: true };
			earlier.resolve(result === 'success' ? { ok: true, value: { applied: false } } : offline);
			later.resolve({ ok: true, value });
			await Promise.all([lookup, reload]);

			// While its own read is pending the journal tab ignores shared values.
			await vi.waitFor(() =>
				expect(handle.getSnapshot()).toMatchObject({ status: 'ready', value }),
			);
			expect(ordinary.getSnapshot()).toMatchObject({ status: 'ready', value });
		},
	);

	it('keeps a newer reload when a previously queued receipt dispatches', async () => {
		const persist = receiptPersistence(false);
		const { receipt } = persist.journal;
		const input = { operationId: 'x' };
		const old = Promise.withResolvers<DataReply>();
		const value = { applied: true };
		const transport = vi
			.fn<Transport>()
			.mockResolvedValueOnce({ ok: true, value: { applied: false } })
			.mockReturnValueOnce(old.promise)
			.mockResolvedValueOnce({ ok: true, value });
		const owner = createDataOwner({ transport });
		const observer = liveTab(owner).store.read(receipt, input);
		const peer = liveTab(owner);
		const handle = peer.store.read(receipt, input);
		await Promise.all([observed(observer), observed(handle)]);

		const journal = bufferedTab(owner, 'ada', persist);
		const lookup = journal.store.prefetch(receipt, input);
		peer.hold();
		const reload = handle.refresh();
		await new Promise((resolve) => setImmediate(resolve));
		journal.release();
		peer.release();
		await reload;
		old.resolve({ ok: true, value: { applied: false } });
		await lookup;
		expect(transport).toHaveBeenCalledTimes(3);
		expect(observer.getSnapshot().value).toEqual(value);
		expect(handle.getSnapshot().value).toEqual(value);
	});

	it('loads a receipt invalidated before the owner sends its first lookup', async () => {
		const value = { applied: true };
		const transport = vi.fn<Transport>().mockResolvedValue({ ok: true, value });
		const owner = createDataOwner({ transport });
		const persist = receiptPersistence(false);
		const tab = bufferedTab(owner, 'ada', persist);
		const lookup = tab.store.read(persist.journal.receipt, { operationId: 'x' });
		closers.push(lookup.subscribe(() => {}));
		await new Promise((resolve) => setImmediate(resolve));
		tab.store.invalidate(['receipts']);
		await new Promise((resolve) => setImmediate(resolve));
		tab.release();

		await vi.waitFor(() => expect(lookup.getSnapshot()).toMatchObject({ status: 'ready', value }));
		expect(transport).toHaveBeenCalledTimes(1);
	});

	it.each([
		[true, 'alone'],
		['explicit', 'alone'],
		[true, 'after a peer leaves'],
	] as const)(
		'uses a receipt that succeeds after the tab invalidates it with fence %s, %s',
		async (fence, when) => {
			const answer = Promise.withResolvers<DataReply>();
			const aborted = Promise.withResolvers<void>();
			const transport = vi
				.fn<Transport>()
				.mockRejectedValue(new Error('offline'))
				.mockImplementationOnce((_, signal, show) => {
					signal.addEventListener('abort', () => aborted.resolve());
					show!({ applied: false });
					return answer.promise;
				});
			const owner = createDataOwner({ fence, transport });
			if (fence === 'explicit') await owner.activate('ada');
			const persist = receiptPersistence(false);
			const input = { operationId: 'x' };
			const peer = when === 'alone' ? undefined : portTab(owner, persist);
			if (peer) await observed(peer.store.read(persist.journal.receipt, input));
			const tab = portTab(owner, persist);
			const lookup = tab.store.read(persist.journal.receipt, input);
			await observed(lookup);
			if (peer) {
				const closed = received(peer.port, 'disconnect');
				await peer.store.dispose();
				await closed;
			}
			const retry = received(tab.port, 'read');
			tab.store.invalidate(['receipts']);
			await retry;
			if (!peer) await aborted.promise;
			answer.resolve({ ok: true, value: { applied: true } });
			await vi.waitFor(() =>
				expect(lookup.getSnapshot()).toMatchObject({
					status: 'ready',
					preview: false,
					value: { applied: true },
				}),
			);
			expect(transport).toHaveBeenCalledTimes(1);
		},
	);

	function pendingReceipt(honorAbort = true) {
		const persist = receiptPersistence(false);
		const reply = Promise.withResolvers<DataReply>();
		const transport = vi
			.fn<Transport>()
			.mockRejectedValue(new Error('offline'))
			.mockImplementationOnce((_, signal, show) => {
				if (honorAbort) signal.addEventListener('abort', () => reply.reject(signal.reason));
				show!({ applied: false });
				return reply.promise;
			});
		return {
			persist,
			receipt: persist.journal.receipt,
			reply,
			transport,
			input: { operationId: 'x' },
		};
	}

	it.each(['disposal', 'port loss'])('keeps a receipt answered just before %s', async (reason) => {
		const { persist, receipt, reply, transport, input } = pendingReceipt();
		const owner = createDataOwner({ transport });
		const first = bufferedTab(owner, 'ada', persist);
		first.release();
		await observed(first.store.read(receipt, input));

		const peer = bufferedTab(owner, 'ada', persist);
		const loaded = peer.store.prefetch(receipt, input);
		await new Promise((resolve) => setImmediate(resolve));
		// The owner gets the next request before the resolved transport's callback runs.
		const value = { applied: true };
		reply.resolve({ ok: true, value });
		if (reason === 'disposal') void first.store.dispose();
		else first.disconnect();
		peer.release();

		await loaded;
		expect(peer.store.read(receipt, input).getSnapshot()).toMatchObject({ status: 'ready', value });
		expect(transport).toHaveBeenCalledTimes(1);
	});

	it.each(['oldest', 'newest'])(
		'keeps receipt order when the %s lookup finishes as its tab closes',
		async (position) => {
			const { persist, receipt, reply, transport, input } = pendingReceipt();
			const value = { applied: true };
			let offline = false;
			const owner = createDataOwner({
				transport(request, signal, show) {
					if (offline) return Promise.reject(new Error('offline'));
					if ((request.input as typeof input).operationId === input.operationId)
						return transport(request, signal, show);
					return Promise.resolve({ ok: true, value });
				},
			});
			const first = bufferedTab(owner, 'ada', persist);
			const peer = bufferedTab(owner, 'ada', persist);
			first.release();
			peer.release();
			const fill = () =>
				Promise.all(
					Array.from({ length: 255 }, (_, i) =>
						peer.store.prefetch(receipt, { operationId: String(i) }),
					),
				);
			if (position === 'newest') await fill();
			await observed(first.store.read(receipt, input));
			if (position === 'oldest') await fill();

			// One more lookup displaces the oldest of the 256 outcomes.
			peer.hold();
			const next = peer.store.prefetch(receipt, { operationId: 'next' });
			await new Promise((resolve) => setImmediate(resolve));
			reply.resolve({ ok: true, value });
			first.disconnect();
			if (position === 'oldest') await new Promise((resolve) => setImmediate(resolve));
			peer.release();
			await next;

			offline = true;
			const last = bufferedTab(owner, 'ada', persist);
			last.release();
			const kept = position === 'oldest' ? { operationId: '0' } : input;
			await last.store.prefetch(receipt, kept);
			expect(last.store.read(receipt, kept).getSnapshot()).toMatchObject({
				status: 'ready',
				value,
			});
		},
	);

	it('keeps a queued receipt when the first tab cancels before disconnecting', async () => {
		const { persist, receipt, reply, transport, input } = pendingReceipt();
		const owner = createDataOwner({ fence: 'explicit', transport });
		await owner.activate('ada');
		const first = bufferedTab(owner, 'ada', persist);
		first.release();
		const lookup = first.store.read(receipt, input);
		const stop = lookup.subscribe(() => {});
		await vi.waitFor(() => expect(lookup.getSnapshot().preview).toBe(true));

		const admit = await holdAccount('octane-data-account-explicit');
		const peer = bufferedTab(owner, 'ada', persist);
		const loaded = peer.store.prefetch(receipt, input);
		await new Promise((resolve) => setImmediate(resolve));
		peer.release();
		first.hold();
		stop();
		first.store.invalidate(['receipts']);
		await first.store.dispose();
		first.release();
		await new Promise((resolve) => setImmediate(resolve));
		const value = { applied: true };
		reply.resolve({ ok: true, value });
		admit();
		await loaded;
		expect(peer.store.read(receipt, input).getSnapshot()).toMatchObject({ status: 'ready', value });
		expect(transport).toHaveBeenCalledTimes(1);
	});

	it.each(['before', 'after'])(
		'keeps a receipt when its first tab leaves %s dispatch and its peer closes during admission',
		async (timing) => {
			const { persist, receipt, reply, transport, input } = pendingReceipt();
			const owner = createDataOwner({ fence: 'explicit', transport });
			await owner.activate('ada');
			const first = bufferedTab(owner, 'ada', persist);
			first.release();
			await vi.waitFor(() => expect(first.send).toHaveBeenCalledWith({ t: 'live' }));
			first.hold();
			const peer = bufferedTab(owner, 'ada', persist);
			for (const tab of [first, peer])
				closers.push(tab.store.read(receipt, input).subscribe(() => {}));
			await new Promise((resolve) => setImmediate(resolve));

			const admit = await holdAccount('octane-data-account-explicit');
			peer.release();
			first.release();
			// The first request has a turn to register before it calls the transport.
			await Promise.resolve();
			if (timing === 'before') first.disconnect();
			await Promise.resolve();
			expect(transport).toHaveBeenCalledTimes(1);
			if (timing === 'after') first.disconnect();
			await peer.store.dispose();
			admit();

			const value = { applied: true };
			reply.resolve({ ok: true, value });
			const next = bufferedTab(owner, 'ada', persist);
			next.release();
			await next.store.prefetch(receipt, input);
			expect(next.store.read(receipt, input).getSnapshot()).toMatchObject({
				status: 'ready',
				value,
			});
			expect(transport).toHaveBeenCalledTimes(1);
		},
	);

	it('keeps a successful receipt while the owner validates it after the last tab leaves', async () => {
		const value = { applied: true };
		const checked = Promise.withResolvers<{ value: typeof value }>();
		const validate = vi.fn(() => checked.promise);
		const persist = receiptPersistence(false, {
			'~standard': {
				version: 1,
				vendor: 'test',
				validate,
			},
		});
		const { receipt } = persist.journal;
		const transport = vi
			.fn<Transport>()
			.mockResolvedValueOnce({ ok: true, value })
			.mockRejectedValue(new Error('offline'));
		const owner = createDataOwner({ transport, contracts: [...contracts, receipt] });
		const input = { operationId: 'x' };
		const first = portTab(owner, persist);
		closers.push(first.store.read(receipt, input).subscribe(() => {}));
		await vi.waitFor(() => expect(validate).toHaveBeenCalled());
		const closed = received(first.port, 'disconnect');
		await first.store.dispose();
		await closed;
		const next = portTab(owner, persist);
		const lookup = next.store.read(receipt, input);
		const queued = received(next.port, 'read');
		closers.push(lookup.subscribe(() => {}));
		await queued;
		checked.resolve({ value });
		await vi.waitFor(() => expect(lookup.getSnapshot()).toMatchObject({ status: 'ready', value }));
		expect(transport).toHaveBeenCalledTimes(1);
	});

	it('retries receipt lookups invalidated while the tab waits for admission', async () => {
		const initial: AbortSignal[] = [];
		const owner = createDataOwner({
			fence: true,
			transport(_, signal) {
				if (initial.length === 3) return Promise.resolve({ ok: true, value: { applied: true } });
				initial.push(signal);
				return new Promise((_, reject) =>
					signal.addEventListener('abort', () => reject(signal.reason)),
				);
			},
		});
		const persist = receiptPersistence(false);
		const tab = bufferedTab(owner, 'ada', persist);
		const lookups = ['a', 'b', 'c'].map((operationId) =>
			tab.store.read(persist.journal.receipt, { operationId }),
		);
		for (const lookup of lookups) closers.push(lookup.subscribe(() => {}));
		await new Promise((resolve) => setImmediate(resolve));
		tab.store.invalidate(['receipts']);
		await new Promise((resolve) => setImmediate(resolve));
		tab.release();
		await vi.waitFor(() => {
			for (const lookup of lookups) {
				expect(lookup.getSnapshot()).toMatchObject({ status: 'ready', value: { applied: true } });
			}
		});
		expect(initial.map((signal) => signal.aborted)).toEqual([true, true, true]);
	});

	it.each(['alone', 'before a peer cancels', 'after a peer cancels'])(
		'keeps a sent receipt when a tab disconnects %s',
		async (order) => {
			const { persist, receipt, reply, transport, input } = pendingReceipt();
			const owner = createDataOwner({ transport });
			function tab() {
				const tab = bufferedTab(owner, 'ada', persist);
				tab.release();
				return tab.store;
			}
			const first = tab();
			await observed(first.read(receipt, input));
			if (order === 'alone') await first.dispose();
			else {
				const peer = tab();
				const handle = peer.read(receipt, input);
				const stop = handle.subscribe(() => {});
				await vi.waitFor(() => expect(handle.getSnapshot().preview).toBe(true));
				if (order === 'before a peer cancels') await first.dispose();
				stop();
				peer.invalidate(['receipts']);
				if (order === 'after a peer cancels') await first.dispose();
			}

			// Only the original request can answer. The next tab joins it,
			// and a later tab gets the same outcome even while offline.
			const next = tab();
			const loaded = next.prefetch(receipt, input);
			await new Promise((resolve) => setImmediate(resolve));
			const value = { applied: true };
			reply.resolve({ ok: true, value });
			await loaded;
			const last = tab();
			await last.prefetch(receipt, input);
			for (const store of [next, last])
				expect(store.read(receipt, input).getSnapshot()).toMatchObject({ status: 'ready', value });
			expect(transport).toHaveBeenCalledTimes(1);
		},
	);

	it.each(['success', 'failure'])(
		'delivers a receipt %s even if another port throws',
		async (result) => {
			const { persist, receipt, reply, transport, input } = pendingReceipt();
			const owner = createDataOwner({ transport });
			const first = bufferedTab(owner, 'ada', persist);
			const next = bufferedTab(owner, 'ada', persist);
			first.release();
			next.release();
			await observed(first.store.read(receipt, input));
			const handle = next.store.read(receipt, input);
			await observed(handle);

			const value = { applied: true };
			await failedDelivery(first, () => {
				if (result === 'success') reply.resolve({ ok: true, value });
				else reply.reject(new Error('offline'));
			});
			expect(handle.getSnapshot()).toMatchObject(
				result === 'success' ? { status: 'ready', value, preview: false } : { status: 'error' },
			);
		},
	);

	it.each(['eviction', 'retirement'])(
		'releases an unfinished receipt with no tabs on %s',
		async (reason) => {
			const { persist, receipt, reply, transport, input } = pendingReceipt(false);
			transport.mockResolvedValue({ ok: true, value: { applied: false } });
			const owner = createDataOwner({ fence: 'explicit', transport });
			await owner.activate('ada');
			const first = bufferedTab(owner, 'ada', persist);
			first.release();
			await observed(first.store.read(receipt, input));
			first.disconnect();
			const signal = transport.mock.calls[0]![1];
			expect(signal.aborted).toBe(false);
			if (reason === 'retirement') await owner.activate('ada');
			const peer = bufferedTab(owner, 'ada', persist);
			peer.release();
			if (reason === 'eviction')
				await Promise.all(
					Array.from({ length: 256 }, (_, i) =>
						peer.store.prefetch(receipt, { operationId: String(i) }),
					),
				);
			expect(signal.aborted).toBe(true);
			await peer.store.prefetch(receipt, input);

			// The old transport can fail late. It must not erase the new answer.
			reply.reject(new Error('cancelled'));
			await new Promise((resolve) => setImmediate(resolve));
			transport.mockRejectedValue(new Error('offline'));
			const last = bufferedTab(owner, 'ada', persist);
			last.release();
			await last.store.prefetch(receipt, input);
			expect(last.store.read(receipt, input).getSnapshot()).toMatchObject({
				status: 'ready',
				value: { applied: false },
			});
		},
	);

	it('ignores late messages after the host disconnects the port', async () => {
		const server = createServer();
		const owner = createDataOwner({ transport: server.transport });
		const tab = bufferedTab(owner);
		void tab.store.write(addTodo, { title: 'Late' }).catch(() => {});
		await new Promise((resolve) => setImmediate(resolve));
		tab.disconnect();
		tab.disconnect();
		owner.connect(tab.host);
		tab.release();
		await liveTab(owner).store.write(addTodo, { title: 'Current' });
		expect(server.rows.map((row) => row.title)).toEqual(['Tides', 'Current']);
		expect(tab.send).not.toHaveBeenCalled();
	});

	it.each(['preview', 'reply', 'failure'])(
		'keeps delivering a shared read when a port closes during its %s',
		async (lostDuring) => {
			const reply = Promise.withResolvers<DataReply>();
			let preview!: (value: unknown) => void;
			const owner = createDataOwner({
				transport(_request, _signal, show) {
					preview = show!;
					preview([]);
					return reply.promise;
				},
			});
			const first = liveTab(owner);
			await observed(first.store.read(todos));
			const peer = liveTab(owner).store.read(todos);
			await observed(peer);
			first.lose();
			if (lostDuring === 'failure') {
				reply.reject(new Error('offline'));
				await vi.waitFor(() =>
					expect(peer.getSnapshot()).toMatchObject({ status: 'error', preview: false }),
				);
				return;
			}
			if (lostDuring === 'preview') {
				preview([{ id: 'a', title: 'Reef', done: false }]);
				await vi.waitFor(() => expect(peer.getSnapshot().value?.[0]?.title).toBe('Reef'));
			}
			const value = [{ id: 'a', title: 'Atoll', done: false }];
			reply.resolve({ ok: true, value });
			await vi.waitFor(() => expect(peer.getSnapshot()).toMatchObject({ value, preview: false }));
		},
	);

	it('settles a write in the other tab after its sender leaves', async () => {
		const server = createServer();
		const reply = Promise.withResolvers<DataReply>();
		const owner = createDataOwner({
			transport(request, signal) {
				if (request.kind !== 'write') return server.transport(request, signal);
				signal.addEventListener('abort', () => reply.reject(signal.reason));
				return reply.promise;
			},
		});
		const sender = liveTab(owner);
		const peer = liveTab(owner);
		const list = await observed(peer.store.read(todos));
		void sender.store.write(setDone, { id: 'a', done: true }).catch(() => {});
		await vi.waitFor(() => expect(done(list)).toBe(true));
		sender.disconnect();
		reply.resolve({ ok: false, code: 'missing' });
		await vi.waitFor(() => expect(done(list)).toBe(false));
	});

	it.each([true, 'explicit'] as const)(
		'keeps competing writes in order when dropping a disposed tab’s read with fence %s',
		async (fence) => {
			const server = createServer();
			const owner = createDataOwner({ fence, transport: server.transport });
			if (fence === 'explicit') await owner.activate('ada');
			const leaving = liveTab(owner);
			const peer = liveTab(owner);
			await observed(leaving.store.read(todos));
			await observed(peer.store.read(todos));
			leaving.hold();
			peer.hold();
			// The page load puts this tab’s edit behind its peer’s. Closing the tab must keep that order.
			closers.push(leaving.store.read(todoPages).subscribe(() => {}));
			await new Promise((resolve) => setImmediate(resolve));
			void leaving.store.write(setDone, { id: 'a', done: true }).catch(() => {});
			const edit = peer.store.write(setDone, { id: 'a', done: false });
			await new Promise((resolve) => setImmediate(resolve));
			await leaving.store.dispose();
			leaving.release();
			peer.release();
			await edit;
			await vi.waitFor(() => expect(writeCount(server.log)).toBe(2));
			expect(server.rows[0]!.done).toBe(true);
		},
	);

	it.each([true, 'explicit'] as const)(
		'keeps competing writes in order when a tab joins with fence %s',
		async (fence) => {
			const server = createServer();
			const owner = createDataOwner({ fence, transport: server.transport });
			if (fence === 'explicit') await owner.activate('ada');
			const peer = liveTab(owner);
			await observed(peer.store.read(todos));
			const joining = bufferedTab(owner);
			peer.hold();
			const first = peer.store.write(setDone, { id: 'a', done: true });
			const second = joining.store.write(setDone, { id: 'a', done: false });
			await new Promise((resolve) => setImmediate(resolve));
			joining.afterNextDelivery(peer.release);
			joining.release();
			await Promise.all([first, second]);
			expect(server.rows[0]!.done).toBe(false);
		},
	);

	it('applies a disposed tab’s queued write before a later edit from a signed-in peer', async () => {
		const server = createServer();
		const owner = createDataOwner({ fence: true, transport: server.transport });
		const peer = liveTab(owner);
		await observed(peer.store.read(todos));
		const joining = bufferedTab(owner);
		void joining.store.write(setDone, { id: 'a', done: true }).catch(() => {});
		await new Promise((resolve) => setImmediate(resolve));
		await joining.store.dispose();
		joining.release();
		await peer.store.write(setDone, { id: 'a', done: false });
		await vi.waitFor(() => expect(writeCount(server.log)).toBe(2));
		expect(server.rows[0]!.done).toBe(false);
	});

	it.each([true, 'explicit'] as const)(
		'shows nested writes in server order in both tabs with fence %s',
		async (fence) => {
			const server = createServer();
			const owner = createDataOwner({
				fence,
				async transport(request, signal) {
					const reply = await server.transport(request, signal);
					// A lost reply leaves each observer showing the edits in the order it heard them.
					if (request.kind === 'write') throw new Error('reply lost');
					return reply;
				},
			});
			if (fence === 'explicit') await owner.activate('ada');
			const first = liveTab(owner);
			const one = await observed(first.store.read(todos));
			const two = await observed(liveTab(owner).store.read(todos));
			const other = liveTab(owner);
			await observed(other.store.read(todos));
			other.hold();
			const later = other.store.write(setDone, { id: 'a', done: true });
			await new Promise((resolve) => setImmediate(resolve));
			first.afterNextDelivery(other.release);
			const earlier = liveTab(owner).store.write(setDone, { id: 'a', done: false });
			await Promise.all([
				expect(earlier).rejects.toBeInstanceOf(DataUncertainError),
				expect(later).rejects.toBeInstanceOf(DataUncertainError),
			]);
			await vi.waitFor(() =>
				expect([done(one), done(two), server.rows[0]!.done]).toEqual([true, true, true]),
			);
		},
	);

	it('stops the heartbeat when a tab freezes during a reply', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		try {
			const feed = heldFeed();
			const owner = createDataOwner({
				fence: true,
				transport: unshared,
				listen: feed.listen,
			});
			const tab = liveTab(owner);
			await observeFeed(tab.store);
			tab.afterNextDelivery(() => document.dispatchEvent(new Event('freeze')));
			// A silent tab loses its feed when the owner checks for missing heartbeats.
			await vi.advanceTimersByTimeAsync(25_000);
			expect(feed.signal.aborted).toBe(true);
		} finally {
			document.dispatchEvent(new Event('resume'));
			vi.useRealTimers();
		}
	});

	it('stops retrying sign-out after the explicit owner confirms it', async () => {
		const owner = createDataOwner({ fence: 'explicit', transport: createServer().transport });
		await owner.activate('ada');
		const tab = liveTab(owner);
		await observed(tab.store.read(todos));
		const confirmed = Promise.withResolvers<void>();
		tab.afterNextDelivery(confirmed.resolve);

		// Only this sign-out runs on the clock. Its reply arrives before the next host task.
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldClearNativeTimers: true });
		try {
			await tab.store.retire();
			await confirmed.promise;
			expect(tab.send).toHaveBeenCalledWith({ t: 'retired' });
			vi.advanceTimersByTime(15_000);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		[true, 'after admission'],
		['explicit', 'after admission'],
		['explicit', 'during admission'],
		[true, 'during another admission'],
	] as const)(
		'keeps a read and feed requested before the first tab leaves with fence %s %s',
		async (fence, timing) => {
			const answer = Promise.withResolvers<DataReply>();
			let readSignal!: AbortSignal;
			const feed = heldFeed();
			const owner = createDataOwner({
				fence,
				transport: ({ name }, signal, show) => {
					if (name !== todos.name) return Promise.resolve({ ok: true, value: [] });
					readSignal ??= signal;
					show!([]);
					return answer.promise;
				},
				listen: feed.listen,
			});
			if (fence === 'explicit') await owner.activate('ada');
			const first = liveTab(owner);
			await observed(first.store.read(todos));
			await observeFeed(first.store);
			const other = timing === 'during another admission' ? bufferedTab(owner) : undefined;
			const peer = bufferedTab(owner);
			other?.afterNextDelivery(first.disconnect);
			if (timing === 'during admission') peer.afterNextDelivery(first.disconnect);
			if (timing === 'after admission') {
				peer.release();
				await observed(peer.store.read({ ...todos, name: 'other' }));
				peer.hold();
			}
			const list = peer.store.read(todos);
			const updates = listen(peer.store, todoChanges);
			closers.push(
				list.subscribe(() => {}),
				updates.subscribe(() => {}),
			);
			await new Promise((resolve) => setImmediate(resolve));
			// The host can report closure from inside the owner's first reply,
			// after the peer was admitted but before its requests have run.
			other?.release();
			peer.release();
			if (timing === 'after admission') {
				if (fence === 'explicit') first.disconnect();
				else await first.store.dispose();
			}
			await vi.waitFor(() => expect(updates.getSnapshot().status).toBe('live'));
			expect(readSignal.aborted).toBe(false);
			expect(feed.signal.aborted).toBe(false);
			answer.resolve({ ok: true, value: [{ id: 'a', title: 'Reef', done: false }] });
			await vi.waitFor(() => expect(list.getSnapshot().value?.[0]?.title).toBe('Reef'));
			peer.disconnect();
			await vi.waitFor(() => expect(feed.signal.aborted).toBe(true));
		},
	);

	it.each([true, 'explicit'] as const)(
		'drains an admitted tab’s queue if its first reply throws with fence %s',
		async (fence) => {
			const weather = read({
				name: 'weather',
				output: schema<string>((v) => typeof v === 'string'),
			});
			const server = createServer();
			const transport = vi
				.fn<Transport>(server.transport)
				.mockImplementationOnce((_, signal, show) => {
					show!('sunny');
					return new Promise((_, reject) =>
						signal.addEventListener('abort', () => reject(signal.reason)),
					);
				});
			const owner = createDataOwner({ fence, transport });
			if (fence === 'explicit') await owner.activate('ada');
			const first = liveTab(owner);
			await observed(first.store.read(weather));
			const peer = bufferedTab(owner);
			closers.push(peer.store.read(weather).subscribe(() => {}));
			void peer.store.write(setDone, { id: 'a', done: true }).catch(() => {});
			await new Promise((resolve) => setImmediate(resolve));
			await failedDelivery(peer, peer.release, first.disconnect);
			expect(server.rows[0]!.done).toBe(true);
			expect(transport).toHaveBeenCalledTimes(2);
			const signal = transport.mock.calls[0]![1];
			expect(signal.aborted).toBe(false);
			await peer.store.dispose();
			await vi.waitFor(() => expect(signal.aborted).toBe(true));
		},
	);

	it.each([true, 'explicit'] as const)(
		'releases a denied queue if the first refusal throws with fence %s',
		async (fence) => {
			const transport = vi.fn(createServer().transport);
			const owner = createDataOwner({ fence, transport });
			if (fence === 'explicit') await owner.activate('ada');
			else
				vi.spyOn(indexedDB, 'open').mockImplementationOnce(() => {
					throw new Error('unavailable');
				});
			const tab = bufferedTab(owner, 'lin');
			void tab.store.write(setDone, { id: 'a', done: true }).catch(() => {});
			await new Promise((resolve) => setImmediate(resolve));
			await failedDelivery(tab, tab.release);
			// The next message can receive the refusal, but must never run the queued edit.
			closers.push(tab.store.read(todos).subscribe(() => {}));
			await vi.waitFor(() => expect(tab.send).toHaveBeenCalledTimes(2));
			expect(tab.send).toHaveBeenLastCalledWith({ t: fence === true ? 'refused' : 'retired' });
			expect(transport).not.toHaveBeenCalled();
		},
	);

	it('finishes a queued write when the preceding heartbeat discovers a closed port', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const server = createServer();
			const transport = vi.fn(server.transport);
			const owner = createDataOwner({ transport, fence: 'explicit' });
			await owner.activate('ada');
			const tab = bufferedTab(owner);
			await vi.advanceTimersByTimeAsync(5_000);
			void tab.store.write(setDone, { id: 'a', done: true }).catch(() => {});
			await new Promise((resolve) => setImmediate(resolve));
			// Close the port after admission, while the heartbeat and write are still queued.
			tab.afterNextDelivery(tab.lose);
			tab.release();
			await vi.waitFor(() => expect(server.rows[0]!.done).toBe(true));
			expect(tab.disconnect).toHaveBeenCalledBefore(transport);
		} finally {
			vi.useRealTimers();
		}
	});

	it('retires the remaining peer and stops its shared read when retirement discovers a closed port', async () => {
		let signal!: AbortSignal;
		const owner = createDataOwner({
			fence: 'explicit',
			transport: (_, abort, show) => {
				signal ??= abort;
				show!([]);
				return new Promise(() => {});
			},
		});
		await owner.activate('ada');
		const first = liveTab(owner);
		await observed(first.store.read(todos));
		const peer = liveTab(owner);
		await observed(peer.store.read(todos));
		first.lose();
		await owner.activate(null);
		expect(peer.store.retired).toBe(true);
		expect(signal.aborted).toBe(true);
	});

	it('stops a shared feed when checking silent tabs discovers a closed port', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		try {
			const feed = heldFeed();
			const owner = createDataOwner({
				transport: unshared,
				listen: feed.listen,
			});
			const first = liveTab(owner);
			const peer = liveTab(owner);
			await observeFeed(first.store);
			await observeFeed(peer.store);
			peer.hold();
			document.dispatchEvent(new Event('freeze'));
			first.lose();
			await vi.advanceTimersByTimeAsync(25_000);
			expect(feed.signal.aborted).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([true, 'explicit'] as const)(
		'checks the account before applying a departed tab’s write and drops its queued read with fence %s',
		async (fence) => {
			const server = createServer();
			const owner = createDataOwner({ transport: server.transport, fence });
			if (fence === 'explicit') await owner.activate('ada');
			const wrong = bufferedTab(owner, 'grace');
			void wrong.store.write(addTodo, { title: 'Wrong account' }).catch(() => {});
			const tab = bufferedTab(owner);
			closers.push(tab.store.read(todoPages).subscribe(() => {}));
			void tab.store.write(setDone, { id: 'a', done: true }).catch(() => {});
			await new Promise((resolve) => setImmediate(resolve));
			wrong.release();
			wrong.disconnect();
			tab.release();
			tab.disconnect();
			await vi.waitFor(() => expect(server.rows[0]!.done).toBe(true));
			expect(server.rows).toEqual([{ id: 'a', title: 'Tides', done: true }]);
			expect(server.log.some((entry) => entry.startsWith('page '))).toBe(false);
			expect(wrong.send).not.toHaveBeenCalled();
			expect(tab.send).not.toHaveBeenCalled();
		},
	);

	it.each(['port loss', 'disposal'] as const)(
		'keeps a queued save on %s during admission',
		async (reason) => {
			const storage = memoryStorage();
			const saved = vi.spyOn(storage, 'commit');
			const persist = {
				storage,
				partition: 'ada',
				key: 'a session secret of at least sixteen bytes',
				budget: 4096,
			};
			const owner = createDataOwner({ transport: unshared, fence: true, persist: () => persist });
			const tab = bufferedTab(owner, 'ada', persist);
			await tab.store.publish(todos, undefined, [{ id: 'a', title: 'Latest', done: false }]);
			// Disposal sends the save first. A lost port drops the disconnect that follows it.
			await tab.store.dispose();
			if (reason === 'port loss') {
				tab.release('disconnect');
				tab.disconnect();
			} else tab.release();
			await vi.waitFor(() => expect(saved).toHaveBeenCalled());
			expect(tab.send).not.toHaveBeenCalled();
			const offline = createDataStore({ transport: unshared, persist });
			closers.push(() => void offline.dispose());
			expect((await observed(offline.read(todos)))()[0]!.title).toBe('Latest');
		},
	);

	it('records sign-out received before the port closes during admission', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const peer = sharedWorkers(createServer().transport)('ada');
			closers.push(() => void peer.dispose());
			await observed(peer.read(todos));
			const owner = createDataOwner({ transport: unshared, fence: true });
			const tab = bufferedTab(owner);
			await tab.store.retire();
			tab.release();
			tab.disconnect();
			await vi.waitFor(() => expect(peer.retired).toBe(true));
		} finally {
			vi.useRealTimers();
		}
	});

	it('serves each tab that connects to the worker', async () => {
		const server = createServer();
		serveDataOwner({ transport: server.transport });
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port: MessagePort;
				constructor() {
					super();
					const channel = new MessageChannel();
					globalThis.dispatchEvent(new MessageEvent('connect', { ports: [channel.port1] }));
					this.port = channel.port2;
					closers.push(() => (channel.port1.close(), channel.port2.close()));
				}
			},
		);
		const store = createReplica(sharedOwner('ada')!, replicaOptions);
		const list = await observed(store.read(todos, undefined));
		expect(list()[0]!.title).toBe('Tides');
		expect(server.log).toEqual(['list']);
	});

	it('preserves an explicit peer’s cache when a replica retires with a queued save', async () => {
		const server = createServer();
		const backing = memoryStorage();
		let commits = 0;
		const storage = {
			...backing,
			async commit(...args: Parameters<typeof backing.commit>) {
				commits++;
				await backing.commit(...args);
			},
		};
		const persist = (account: string) => ({
			storage,
			partition: account,
			key: 'a session secret of at least sixteen bytes',
			budget: 4096,
		});
		let owner = createDataOwner({ transport: server.transport, fence: 'explicit', persist });
		const held: Array<() => void> = [];
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port: OwnerPort;
				constructor() {
					super();
					const channel = new MessageChannel();
					owner.connect(channel.port1);
					this.port = {
						postMessage(message) {
							if ((message as { t?: string }).t === 'retire')
								held.push(() => channel.port2.postMessage(message));
							else channel.port2.postMessage(message);
						},
						addEventListener: (type, listener) => channel.port2.addEventListener(type, listener),
						start: () => channel.port2.start(),
						close: () => channel.port2.close(),
					};
					closers.push(() => (channel.port1.close(), channel.port2.close()));
				}
			},
		);
		await owner.activate('ada');
		const open = () =>
			createReplica(sharedOwner('ada'), { ...replicaOptions, persist: persist('ada') });
		const first = open();
		const retiring = open();
		await observed(first.read(todos));
		await vi.waitFor(() => expect(commits).toBeGreaterThan(0));
		const before = commits;
		try {
			await retiring.publish(todos, undefined, [{ id: 'a', title: 'Latest', done: false }]);
			await retiring.retire();
			await vi.waitFor(() => expect(commits).toBeGreaterThan(before));
			expect(first.retired).toBe(false);
			owner = createDataOwner({ transport: unshared, fence: 'explicit', persist });
			expect((await observed(open().read(todos)))()[0]!.title).toBe('Latest');
		} finally {
			for (const deliver of held.splice(0)) deliver();
			await new Promise((resolve) => setImmediate(resolve));
		}
	});

	it('admits only the account explicitly activated by trusted owner code, including after logout', async () => {
		const server = createServer();
		const owner = createDataOwner({ transport: server.transport, fence: 'explicit' });
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port: MessagePort;
				constructor() {
					super();
					const channel = new MessageChannel();
					owner.connect(channel.port1);
					this.port = channel.port2;
					closers.push(() => (channel.port1.close(), channel.port2.close()));
				}
			},
		);
		const open = (account: string) => createReplica(sharedOwner(account), replicaOptions);
		await owner.activate('ada');
		const ada = open('ada');
		const peer = open('ada');
		await observed(ada.read(todos));
		await observed(peer.read(todos));
		await ada.retire();
		expect(peer.retired).toBe(false);
		expect(await recordedExplicitAccount()).toEqual({ account: 'ada', generation: 1 });
		await owner.activate('grace');
		const grace = open('grace');
		await observed(grace.read(todos));
		const stale = open('ada');
		await vi.waitFor(() => expect(stale.retired).toBe(true));
		expect(grace.retired).toBe(false);
		expect(await recordedExplicitAccount()).toEqual({ account: 'grace', generation: 2 });
		await owner.activate(null);
		const late = open('grace');
		await vi.waitFor(() => expect(late.retired).toBe(true));
		expect(await recordedExplicitAccount()).toEqual({ account: null, generation: 3 });
	});

	for (const delivered of [true, false])
		it(`does not admit a newer owner’s grant after activation is revoked (${delivered ? 'delivered' : 'withheld'} broadcast)`, async () => {
			const channels: Array<{ onmessage: ((event: { data: number }) => void) | null }> = [];
			vi.stubGlobal(
				'BroadcastChannel',
				class {
					onmessage: ((event: { data: number }) => void) | null = null;
					constructor() {
						channels.push(this);
					}
					postMessage(data: number) {
						if (delivered)
							for (const channel of channels) if (channel !== this) channel.onmessage?.({ data });
					}
				},
			);
			const server = createServer();
			const first = createDataOwner({ transport: server.transport, fence: 'explicit' });
			const second = createDataOwner({ transport: server.transport, fence: 'explicit' });
			let current = first;
			vi.stubGlobal(
				'SharedWorker',
				class extends EventTarget {
					port: MessagePort;
					constructor() {
						super();
						const channel = new MessageChannel();
						current.connect(channel.port1);
						this.port = channel.port2;
						closers.push(() => (channel.port1.close(), channel.port2.close()));
					}
				},
			);
			const open = (owner: DataOwner, account: string) => (
				(current = owner),
				createReplica(sharedOwner(account), replicaOptions)
			);
			await first.activate('ada');
			await second.activate('grace');
			const late = open(first, 'grace');
			await vi.waitFor(() => expect(late.retired).toBe(true));
			const live = open(second, 'grace');
			expect((await observed(live.read(todos)))()[0]!.title).toBe('Tides');
		});

	it('keeps explicit activation pending until prior persistence clears, and fails closed on cleanup errors', async () => {
		const server = createServer();
		const backing = memoryStorage();
		let release!: () => void;
		let started!: () => void;
		let fail = false;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const clearing = new Promise<void>((resolve) => (started = resolve));
		const storage = {
			...backing,
			async clear(partition: string) {
				started();
				await gate;
				if (fail) throw new Error('clear failed');
				await backing.clear(partition);
			},
		};
		const make = () =>
			createDataOwner({
				transport: server.transport,
				fence: 'explicit',
				persist: (account) => ({
					storage,
					partition: account,
					key: 'a session secret of at least sixteen bytes',
					budget: 4096,
				}),
			});
		let owner = make();
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port: MessagePort;
				constructor() {
					super();
					const channel = new MessageChannel();
					owner.connect(channel.port1);
					this.port = channel.port2;
					closers.push(() => (channel.port1.close(), channel.port2.close()));
				}
			},
		);
		const open = (account: string) => createReplica(sharedOwner(account), replicaOptions);
		await owner.activate('ada');
		await observed(open('ada').read(todos));
		const activating = owner.activate('grace');
		await clearing;
		const grace = open('grace');
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(grace.retired).toBe(false);
		expect((await recordedExplicitAccount()).pending).toBe(true);
		fail = true;
		release();
		await expect(activating).rejects.toThrow('clear failed');
		await vi.waitFor(() => expect(grace.retired).toBe(true));
		owner = make();
		const afterCrash = open('grace');
		await vi.waitFor(() => expect(afterCrash.retired).toBe(true));
		expect((await recordedExplicitAccount()).account).toBe(null);
	});

	it('does not accept a global cache clear from an explicit replica port', async () => {
		const backing = memoryStorage();
		let clears = 0;
		const storage = {
			...backing,
			async clear(partition: string) {
				clears++;
				await backing.clear(partition);
			},
		};
		const owner = createDataOwner({
			transport: createServer().transport,
			fence: 'explicit',
			persist: (account) => ({
				storage,
				partition: account,
				key: 'a session secret of at least sixteen bytes',
			}),
		});
		await owner.activate('ada');
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		closers.push(() => (channel.port1.close(), channel.port2.close()));
		const messages: any[] = [];
		channel.port2.addEventListener('message', ({ data }) => messages.push(data));
		channel.port2.start();
		channel.port2.postMessage({
			t: 'hello',
			account: 'ada',
			identity: contractIdentity(contracts),
		});
		await vi.waitFor(() => expect(messages).toContainEqual({ t: 'live' }));
		channel.port2.postMessage({ t: 'persist', id: 1, op: 'clear', args: [] });
		await vi.waitFor(() =>
			expect(messages).toContainEqual({ t: 'persisted', id: 1, value: undefined }),
		);
		expect(clears).toBe(0);
		expect((await recordedExplicitAccount()).account).toBe('ada');
	});

	it('keeps a write’s output and the read it returns as one object in the tab, when the owner validated both', async () => {
		// Schemas that return what they are given, as one that only checks does.
		const rename = write({
			name: 'todos.rename',
			input: schema<{ title: string }>(() => true),
			output: schema<TodoItem[]>(() => true),
		});
		const shared = [{ id: 'a', title: 'Renamed', done: false }];
		const owner = createDataOwner({
			transport: async (request) =>
				request.kind === 'write'
					? {
							ok: true,
							value: shared,
							refreshed: [{ name: 'todos.list', input: undefined, value: shared }],
						}
					: { ok: true, value: [{ id: 'a', title: 'Write', done: false }] },
			contracts: [...contracts, rename],
		});
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		const store = createReplica(channel.port2, {
			...replicaOptions,
			contracts: [...contracts, rename],
		});
		closers.push(() => (void store.dispose(), channel.port1.close(), channel.port2.close()));
		const list = await observed(store.read(todos));
		const output = await store.write(rename, { title: 'Renamed' });
		await vi.waitFor(() => expect(list()[0]!.title).toBe('Renamed'));
		expect(output).toBe(list());
	});

	it('sends a reply as JSON text to a tab that reads it, and as objects to an earlier tab', async () => {
		const owner = createDataOwner({
			transport: async () => ({ ok: true, value: [{ id: 'a', title: 'Write' }] }),
		});
		/** A tab's port, saying in its hello whether it reads text, and what it hears. */
		const tab = (text: boolean) => {
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			closers.push(() => (channel.port1.close(), channel.port2.close()));
			const heard: unknown[] = [];
			channel.port2.addEventListener('message', ({ data }) => heard.push(data));
			channel.port2.start();
			const identity = contractIdentity(contracts);
			channel.port2.postMessage(
				text
					? { t: 'hello', account: undefined, identity, text }
					: { t: 'hello', account: undefined, identity },
			);
			return { port: channel.port2, heard };
		};
		const earlier = tab(false);
		const current = tab(true);
		const request = { kind: 'read', name: 'todos.list', input: {} };
		earlier.port.postMessage({ t: 'request', id: 1, request, fresh: false, receipt: false });
		current.port.postMessage({ t: 'request', id: 1, request, fresh: false, receipt: false });
		const reply = { t: 'reply', id: 1, reply: { ok: true, value: [{ id: 'a', title: 'Write' }] } };
		await vi.waitFor(() => expect(earlier.heard).toContainEqual(expect.objectContaining(reply)));
		await vi.waitFor(() =>
			expect(
				current.heard.map((data) => (typeof data === 'string' ? JSON.parse(data) : data)),
			).toContainEqual(expect.objectContaining(reply)),
		);
		expect(current.heard.some((data) => typeof data === 'string')).toBe(true);
		expect(earlier.heard.some((data) => typeof data === 'string')).toBe(false);
	});

	it('does not restore a delayed prior-grant commit into a new same-account grant', async () => {
		const oldServer = createServer();
		oldServer.rows[0]!.title = 'old grant';
		const backing = memoryStorage();
		let release!: () => void;
		let started!: () => void;
		let finished!: () => void;
		const committed = new Promise<void>((resolve) => (finished = resolve));
		const held = new Promise<void>((resolve) => (started = resolve));
		const gate = new Promise<void>((resolve) => (release = resolve));
		let hold = true;
		let oldPartition = '';
		const channels: Array<{ onmessage: ((event: { data: number }) => void) | null }> = [];
		const notifications: Array<() => void> = [];
		const storage = {
			...backing,
			async commit(...args: Parameters<typeof backing.commit>) {
				const heldCommit = hold && args[1].some((item) => item.value !== undefined);
				if (heldCommit) {
					hold = false;
					oldPartition = args[0];
					started();
					await gate;
				}
				await backing.commit(...args);
				if (heldCommit) finished();
			},
		};
		const persist = (account: string) => ({
			storage,
			partition: account,
			key: 'a session secret of at least sixteen bytes',
			budget: 4096,
		});
		vi.stubGlobal(
			'BroadcastChannel',
			class {
				onmessage: ((event: { data: number }) => void) | null = null;
				constructor() {
					channels.push(this);
				}
				postMessage(data: number) {
					for (const channel of channels)
						if (channel !== this) notifications.push(() => channel.onmessage?.({ data }));
				}
			},
		);
		let owner = createDataOwner({ transport: oldServer.transport, fence: 'explicit', persist });
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port: MessagePort;
				constructor() {
					super();
					const channel = new MessageChannel();
					owner.connect(channel.port1);
					this.port = channel.port2;
					closers.push(() => (channel.port1.close(), channel.port2.close()));
				}
			},
		);
		await owner.activate('ada');
		const old = createReplica(sharedOwner('ada'), { ...replicaOptions, persist: persist('ada') });
		await observed(old.read(todos));
		await held;
		owner = createDataOwner({ transport: unshared, fence: 'explicit', persist });
		await owner.activate('ada');
		release();
		await committed;
		const current = createReplica(sharedOwner('ada'), {
			...replicaOptions,
			persist: persist('ada'),
		});
		const handle = current.read(todos);
		closers.push(handle.subscribe(() => {}));
		await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('error'));
		expect(handle.getSnapshot().value).toBeUndefined();
		expect(await backing.index(oldPartition)).toHaveLength(1);
		for (const notify of notifications.splice(0)) notify();
		await vi.waitFor(async () => expect(await backing.index(oldPartition)).toHaveLength(0));
	});

	it('does not let a delayed old-owner notification erase a reactivated account cache', async () => {
		const pending: Array<() => void> = [];
		const channels: any[] = [];
		vi.stubGlobal(
			'BroadcastChannel',
			class {
				onmessage: ((event: { data: number }) => void) | null = null;
				constructor() {
					channels.push(this);
				}
				postMessage(data: number) {
					for (const channel of channels)
						if (channel !== this) pending.push(() => channel.onmessage?.({ data }));
				}
			},
		);
		const server = createServer();
		const backing = memoryStorage();
		let clears = 0;
		let commits = 0;
		const storage = {
			...backing,
			async clear(partition: string) {
				clears++;
				await backing.clear(partition);
			},
			async commit(...args: Parameters<typeof backing.commit>) {
				commits++;
				await backing.commit(...args);
			},
		};
		const persist = (account: string) => ({
			storage,
			partition: account,
			key: 'a session secret of at least sixteen bytes',
			budget: 4096,
		});
		const make = () => createDataOwner({ transport: server.transport, fence: 'explicit', persist });
		let owner = make();
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port: MessagePort;
				constructor() {
					super();
					const channel = new MessageChannel();
					owner.connect(channel.port1);
					this.port = channel.port2;
					closers.push(() => (channel.port1.close(), channel.port2.close()));
				}
			},
		);
		await owner.activate('ada');
		await observed(createReplica(sharedOwner('ada'), replicaOptions).read(todos));
		owner = make();
		await owner.activate('ada');
		const fresh = createReplica(sharedOwner('ada'), { ...replicaOptions, persist: persist('ada') });
		await observed(fresh.read(todos));
		await vi.waitFor(() => expect(commits).toBeGreaterThan(0));
		const before = clears;
		for (const deliver of pending.splice(0)) deliver();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(clears).toBe(before);
		owner = createDataOwner({ transport: unshared, fence: 'explicit', persist });
		const offline = createReplica(sharedOwner('ada'), {
			...replicaOptions,
			persist: persist('ada'),
		});
		expect((await observed(offline.read(todos)))()[0]!.title).toBe('Tides');
	});

	it('isolates explicit grants and cache partitions from a still-open legacy owner', async () => {
		const server = createServer();
		const backing = memoryStorage();
		let commits = 0;
		const storage = {
			...backing,
			async commit(...args: Parameters<typeof backing.commit>) {
				commits++;
				await backing.commit(...args);
			},
		};
		// Values save on the next host task: the owner below is replaced without being disposed.
		const persist = (account: string) => ({
			storage,
			partition: account,
			key: 'a session secret of at least sixteen bytes',
			budget: 4096,
			delay: 0,
		});
		let explicit = createDataOwner({ transport: server.transport, fence: 'explicit', persist });
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port: MessagePort;
				constructor() {
					super();
					const channel = new MessageChannel();
					explicit.connect(channel.port1);
					this.port = channel.port2;
					closers.push(() => (channel.port1.close(), channel.port2.close()));
				}
			},
		);
		await explicit.activate('ada');
		const first = createReplica(sharedOwner('ada'), { ...replicaOptions, persist: persist('ada') });
		const peer = createReplica(sharedOwner('ada'), { ...replicaOptions, persist: persist('ada') });
		await observed(first.read(todos));
		const peerValue = await observed(peer.read(todos));
		await vi.waitFor(() => expect(commits).toBeGreaterThan(0));
		await first.dispose();
		expect(peer.retired).toBe(false);
		expect(peerValue()[0]!.title).toBe('Tides');
		const savedBeforeUpdate = commits;
		await peer.publish(todos, undefined, [{ ...peerValue()[0]!, title: 'Peer latest' }]);
		await vi.waitFor(() => expect(commits).toBeGreaterThan(savedBeforeUpdate));
		const legacy = createDataOwner({ transport: server.transport, fence: true, persist });
		const channel = new MessageChannel();
		legacy.connect(channel.port1);
		closers.push(() => (channel.port1.close(), channel.port2.close()));
		channel.port2.start();
		channel.port2.postMessage({
			t: 'hello',
			account: 'grace',
			identity: contractIdentity(contracts),
		});
		await vi.waitFor(async () => expect((await recordedAccount()).account).toBe('grace'));
		await createDataStore({ transport: unshared, persist: persist('ada') }).retire();
		expect((await recordedExplicitAccount()).account).toBe('ada');
		explicit = createDataOwner({ transport: unshared, fence: 'explicit', persist });
		const restarted = createReplica(sharedOwner('ada'), {
			...replicaOptions,
			persist: persist('ada'),
		});
		expect((await observed(restarted.read(todos)))()[0]!.title).toBe('Peer latest');
	});

	it('publishes at most one grant when trusted owners activate concurrently', async () => {
		const first = createDataOwner({ transport: createServer().transport, fence: 'explicit' });
		const second = createDataOwner({ transport: createServer().transport, fence: 'explicit' });
		const results = await Promise.allSettled([first.activate('ada'), second.activate('grace')]);
		const record = await recordedExplicitAccount();
		expect(['ada', 'grace']).toContain(record.account);
		expect(record.pending).toBeUndefined();
		expect(results.filter((result) => result.status === 'fulfilled').length).toBeGreaterThanOrEqual(
			1,
		);
		const port = new MessageChannel();
		first.connect(port.port1);
		closers.push(() => (port.port1.close(), port.port2.close()));
		const messages: any[] = [];
		port.port2.addEventListener('message', ({ data }) => messages.push(data));
		port.port2.start();
		port.port2.postMessage({
			t: 'hello',
			account: record.account === 'ada' ? 'grace' : 'ada',
			identity: contractIdentity(contracts),
		});
		await vi.waitFor(() => expect(messages).toContainEqual({ t: 'retired' }));
	});

	it('retires every tab of an account once another account signs in', async () => {
		const server = createServer();
		let release!: () => void;
		const open = sharedWorkers(async (request, signal) => {
			if (request.kind === 'write') await new Promise<void>((resolve) => (release = resolve));
			return server.transport(request, signal);
		});
		const [first, second] = [open('ada'), open('ada')];
		const one = first.read(todos, undefined);
		await observed(one);
		await observed(second.read(todos, undefined));
		const pending = first.write(setDone, { id: 'a', done: true }).catch((error: unknown) => error);
		await vi.waitFor(() => expect(release).toBeTypeOf('function'));

		const other = open('grace');
		await observed(other.read(todos, undefined));
		await vi.waitFor(() => expect([first.retired, second.retired]).toEqual([true, true]));
		expect(one.getSnapshot().status).toBe('pending');
		// The write's reply, arriving after the sign-in, reaches no tab of the old account.
		release();
		expect(await pending).toBeInstanceOf(DataRetiredError);
		expect(other.retired).toBe(false);
		expect(await recordedAccount()).toEqual({ account: 'grace', generation: 2 });
	});

	it('signs the account out in every tab, and records it', async () => {
		const server = createServer();
		const open = sharedWorkers(server.transport);
		const [first, second] = [open('ada'), open('ada')];
		await observed(second.read(todos, undefined));
		await first.retire();
		await vi.waitFor(() => expect(second.retired).toBe(true));
		expect(await recordedAccount()).toEqual({ account: null, generation: 2 });

		// Signing in again starts a new generation, served by the same worker.
		const again = open('ada');
		await observed(again.read(todos, undefined));
		expect(await recordedAccount()).toEqual({ account: 'ada', generation: 3 });
	});

	it('never lets a late sign-out undo a newer sign-in', async () => {
		const server = createServer();
		const open = sharedWorkers(server.transport);
		const old = open('ada');
		await observed(old.read(todos, undefined));
		// Another account signed in, and its announcement has not reached this owner yet.
		await recordAccount({ account: 'grace', generation: 2 });
		await old.retire();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(await recordedAccount()).toEqual({ account: 'grace', generation: 2 });
	});

	it('keeps a tab working on its own store when the account cannot be recorded, and tries again for the next', async () => {
		const server = createServer();
		const own: string[] = [];
		const open = sharedWorkers(server.transport, (request, signal) => {
			own.push(request.name);
			return server.transport(request, signal);
		});
		const working = indexedDB;
		vi.stubGlobal('indexedDB', {
			open() {
				throw new DOMException('storage is unavailable', 'UnknownError');
			},
		});
		const alone = open('ada');
		await observed(alone.read(todos, undefined));
		expect(own).toEqual(['todos.list']);
		vi.stubGlobal('indexedDB', working);
		const tab = open('ada');
		await observed(tab.read(todos, undefined));
		expect(own).toEqual(['todos.list']);
		expect(await recordedAccount()).toEqual({ account: 'ada', generation: 1 });
	});

	it('shows nothing in a tab resuming from being frozen until its account is confirmed', async () => {
		const server = createServer();
		const open = sharedWorkers(server.transport);
		const tab = open('ada');
		const list = tab.read(todos, undefined);
		await observed(list);

		document.dispatchEvent(new Event('freeze'));
		expect(list.getSnapshot().status).toBe('pending');
		document.dispatchEvent(new Event('resume'));
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
		// Confirmed, not reloaded.
		expect(server.log).toEqual(['list']);

		document.dispatchEvent(new Event('freeze'));
		await observed(open('grace').read(todos, undefined));
		document.dispatchEvent(new Event('resume'));
		await vi.waitFor(() => expect(tab.retired).toBe(true));
		expect(list.getSnapshot().status).toBe('pending');
	});

	it('asks the owner again until it confirms a sign-out', async () => {
		vi.useFakeTimers();
		try {
			const channel = new MessageChannel();
			const received: string[] = [];
			channel.port1.onmessage = ({ data }) => received.push(data.t);
			closers.push(() => (channel.port1.close(), channel.port2.close()));
			const store = createReplica(channel.port2, replicaOptions);
			void store.retire();
			await vi.advanceTimersByTimeAsync(0);
			const retires = () => received.filter((type) => type === 'retire');
			expect(retires()).toEqual(['retire']);
			await vi.advanceTimersByTimeAsync(5_000);
			expect(retires()).toEqual(['retire', 'retire']);
			channel.port1.postMessage({ t: 'retired' });
			await vi.advanceTimersByTimeAsync(20_000);
			expect(retires()).toEqual(['retire', 'retire']);
		} finally {
			vi.useRealTimers();
		}
	});

	/**
	 * A stand-in dedicated Worker: each page message carrying a port connects
	 * it to this worker's own owner, as `serveDataOwner` does in a real one.
	 */
	function dedicatedWorkers(transport: Transport) {
		const workers: Array<{
			name: string;
			terminated: boolean;
			ports: MessagePort[];
			fail(): void;
		}> = [];
		vi.stubGlobal(
			'Worker',
			class extends EventTarget {
				readonly owner = createDataOwner({ transport, fence: true });
				readonly record;
				constructor(_url: string, { name }: { name: string }) {
					super();
					this.record = {
						name,
						terminated: false,
						ports: [] as MessagePort[],
						fail: () => this.dispatchEvent(new Event('error')),
					};
					workers.push(this.record);
				}
				postMessage(_message: unknown, [port]: [MessagePort]) {
					this.owner.connect(port);
					this.record.ports.push(port);
					closers.push(() => port.close());
				}
				terminate() {
					this.record.terminated = true;
				}
			},
		);
		return workers;
	}

	it('runs the data worker as the page’s own dedicated Worker where SharedWorker is missing, one per partition', async () => {
		const server = createServer();
		const workers = dedicatedWorkers(server.transport);
		const open = (account: string) => {
			const store = createReplica(sharedOwner(account), replicaOptions);
			closers.push(() => void store.dispose());
			return store;
		};
		const [first, second] = [open('ada'), open('ada')];
		const lists = await Promise.all([first, second].map((store) => observed(store.read(todos))));
		// Both replicas of the partition share one worker, so its owner loads the list once.
		expect(lists.map((list) => list()[0]!.title)).toEqual(['Tides', 'Tides']);
		expect(server.log).toEqual(['list']);
		await observed(open('grace').read(todos));
		expect(workers.map((worker) => worker.name)).toEqual([
			'octane-data:5:ada',
			'octane-data:5:grace',
		]);
	});

	it('carries on as a local store when the dedicated data worker cannot load', async () => {
		const server = createServer();
		const workers = dedicatedWorkers(() => new Promise<DataReply>(() => {}));
		const store = createReplica(sharedOwner('bea'), {
			...replicaOptions,
			transport: server.transport,
		});
		closers.push(() => void store.dispose());
		workers[0]!.fail();
		expect((await observed(store.read(todos)))()[0]!.title).toBe('Tides');
		// The next replica starts a new worker rather than the one that failed.
		const next = createReplica(sharedOwner('bea'), replicaOptions);
		closers.push(() => void next.dispose());
		expect(workers).toHaveLength(2);
	});

	it('replaces a dedicated data worker that stops answering, without sending a write twice', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		try {
			const server = createServer();
			let hang = false;
			const workers = dedicatedWorkers((request, signal) =>
				hang ? new Promise<DataReply>(() => {}) : server.transport(request, signal),
			);
			const store = createReplica(sharedOwner('cy'), replicaOptions);
			closers.push(() => void store.dispose());
			const list = store.read(todos);
			await observed(list);
			// The worker stops answering with a write in flight.
			hang = true;
			const write = store.write(setDone, { id: 'a', done: true }).catch((error: unknown) => error);
			for (const port of workers[0]!.ports) port.close();
			await vi.advanceTimersByTimeAsync(20_000);
			hang = false;
			await vi.waitFor(() => expect(workers).toHaveLength(2));
			expect(workers[0]!.terminated).toBe(true);
			expect(await write).toBeInstanceOf(DataUncertainError);
			await list.refresh();
			expect(list.getSnapshot().status).toBe('ready');
			expect(writeCount(server.log)).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('serves a page that connects to the worker as a dedicated Worker', async () => {
		const server = createServer();
		// This worker's global alone, so owners other tests served do not hear the page.
		const listeners = new Map<string, (event: { ports: MessagePort[] }) => void>();
		vi.spyOn(globalThis, 'addEventListener').mockImplementation((type, listener) => {
			listeners.set(type, listener as never);
		});
		serveDataOwner({ transport: server.transport });
		vi.restoreAllMocks();
		vi.stubGlobal(
			'Worker',
			class extends EventTarget {
				postMessage(_message: unknown, ports: MessagePort[]) {
					listeners.get('message')!({ ports });
					closers.push(() => ports[0]!.close());
				}
			},
		);
		const store = createReplica(sharedOwner('dee'), replicaOptions);
		closers.push(() => void store.dispose());
		expect((await observed(store.read(todos)))()[0]!.title).toBe('Tides');
		expect(server.log).toEqual(['list']);
	});

	it('connects a tab to the worker named for its protocol and partition, or reports that it cannot', () => {
		vi.stubGlobal('Worker', undefined);
		expect(sharedOwner('ada')).toBeNull();
		const constructed: unknown[] = [];
		const port = new MessageChannel().port1;
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port = port;
				constructor(...args: unknown[]) {
					super();
					constructed.push(args);
				}
			},
		);
		try {
			expect(sharedOwner('ada')).toBe(port);
			expect(constructed).toEqual([
				['/_octane/data-worker.js', { type: 'module', name: 'octane-data:5:ada' }],
			]);
			vi.stubGlobal(
				'SharedWorker',
				class extends EventTarget {
					constructor() {
						super();
						throw new DOMException('blocked', 'SecurityError');
					}
				},
			);
			expect(sharedOwner('ada')).toBeNull();
		} finally {
			vi.unstubAllGlobals();
			port.close();
		}
	});
});

describe('octane/data journal recovered through the owner', () => {
	/** A schema that accepts what `ok` accepts, recording `label` each time it runs. */
	const counted = <T>(calls: string[], label: string, ok: (value: any) => boolean) =>
		({
			'~standard': {
				version: 1,
				vendor: 'test',
				validate(value: unknown) {
					calls.push(label);
					return ok(value)
						? { value: value as T }
						: { issues: [{ message: `Expected ${label}`, path: [] }] };
				},
			},
		}) satisfies StandardSchema<unknown, T>;

	it('recovers a journaled write and reads its receipt as the worker validated them, without validating either on the page', async () => {
		const calls: string[] = [];
		/** One build's journal contracts, as the worker or a tab holds its own copy of them. */
		const build = (label: string) => {
			const note = write({
				name: 'note',
				input: counted<{ text: string }>(
					calls,
					`${label} input`,
					(v) => typeof v?.text === 'string',
				),
			});
			const receipt = read({
				name: 'receipt',
				input: counted<{ operationId: string }>(calls, `${label} receipt input`, () => true),
				output: counted<{ applied: boolean }>(
					calls,
					`${label} receipt`,
					(v) => typeof v?.applied === 'boolean',
				),
			});
			return { note, receipt, list: [...contracts, note, receipt] };
		};
		const storage = memoryStorage();
		const cache = (journal: ReturnType<typeof build>): PersistOptions => ({
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			storage,
			journal: { writes: [journal.note], receipt: journal.receipt },
		});
		const applied = new Set<string>();
		const log: string[] = [];
		const transport: Transport = async (request) => {
			log.push(request.name);
			if (request.kind === 'write') {
				applied.add(request.operationId!);
				throw new Error('connection reset after the server applied the write');
			}
			const { operationId } = request.input as { operationId: string };
			return { ok: true, value: { applied: applied.has(operationId) } };
		};
		/** A worker over the account's journal, and one tab. */
		const session = () => {
			const inWorker = build('worker');
			const owner = createDataOwner({
				transport,
				persist: () => cache(inWorker),
				contracts: inWorker.list,
			});
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			const onPage = build('page');
			const store = createReplica(channel.port2, {
				...replicaOptions,
				persist: cache(onPage),
				contracts: onPage.list,
			});
			closers.push(() => (void store.dispose(), channel.port1.close(), channel.port2.close()));
			return { store, note: onPage.note };
		};

		const first = session();
		await expect(first.store.write(first.note, { text: 'Bring the maps' })).rejects.toBeInstanceOf(
			DataUncertainError,
		);
		await first.store.dispose();

		// The next session finds the write in the journal and settles it by its receipt.
		calls.length = 0;
		log.length = 0;
		session();
		await vi.waitFor(() => expect(log).toEqual(['receipt']));
		await vi.waitFor(() => expect(calls).toContain('worker receipt'));
		await new Promise((resolve) => setTimeout(resolve, 20));
		// The worker validated the write's input and the receipt; the page validated neither.
		expect(calls.filter((call) => call.startsWith('page'))).toEqual([]);

		// Settled, it left the journal: the session after asks for nothing.
		log.length = 0;
		session();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(log).toEqual([]);
	});
});
