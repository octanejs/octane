/**
 * One owner for several replicas, as one SharedWorker serves several tabs.
 * Every tab sees the same values, the same pending edits and the same
 * rollbacks, and the owner makes each request and holds each feed once.
 */
import * as devalue from 'devalue';
import { IDBFactory } from 'fake-indexeddb';
import { observeData, onDataEvent, type DataEvent } from 'octane/internal/data-observe';
import { installTestClock } from 'octane/testing';
import { postHostTask } from '../src/host-task.js';
import { entryKey } from '../src/data/store.js';
import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	contractIdentity,
	createDataOwner,
	createDataStore,
	createMemoryFenceStorage,
	createOwnerPort,
	createReplica,
	DataError,
	DataRetiredError,
	DataUncertainError,
	entity,
	listen,
	memoryStorage,
	pubSubListener,
	read,
	receive,
	serveDataOwner,
	serverListener,
	sharedOwner,
	feed,
	write,
	type DataOwner,
	type DataReply,
	type DataRequest,
	type DataStore,
	type FeedChange,
	type FeedFrame,
	type Listener,
	type OwnerPort,
	type PersistentStorage,
	type PersistOptions,
	type Read,
	type ReadHandle,
	type StandardSchema,
	type Transport,
} from '../src/data/index.js';
import { accountGrant, createDataHandler, type DataCall } from '../src/data/server.js';
import {
	addTodo,
	createServer,
	firstTodo,
	holdOneReply,
	removeTodo,
	renameTodo,
	schema,
	setAllDone,
	setDone,
	todoChanges,
	Todo,
	todoPages,
	todos,
	type TodoItem,
} from './_data-todos.js';
import { collectGarbage } from './_helpers.js';

const closers: Array<() => void> = [];
afterEach(() => {
	for (const close of closers.splice(0)) close();
});

/**
 * Both clocks stop, because a tab compares them: if only one of them runs on
 * while a message is delivered, that looks like a changed date.
 */
function freezeClocks(): void {
	const now = vi.spyOn(performance, 'now').mockReturnValue(performance.now());
	const date = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
	closers.push(
		() => now.mockRestore(),
		() => date.mockRestore(),
	);
}

/** Every contract the tabs use: a tab of a build with other contracts is refused. */
const contracts = [
	todos,
	todoPages,
	addTodo,
	setDone,
	setAllDone,
	renameTodo,
	removeTodo,
	todoChanges,
];
/** A tab falls back to its own transport only when it cannot share: here, that would be a bug. */
const unshared: Transport = () => Promise.reject(new Error('this tab did not share its owner'));
const unsharedListener: Listener = () => {
	throw new Error('this tab did not share its owner');
};
const replicaOptions = { contracts };
/** It also carries the owner's clock. */
const LIVE = expect.objectContaining({ t: 'live' });

/**
 * An owner over `transport`, and `count` replicas connected to it by message
 * channels. With `persist`, the owner keeps the account's cache there.
 */
function tabs(
	transport: Transport,
	count: number,
	feedListener?: Listener,
	persist?: PersistOptions,
	observe?: (event: 'read_dispatched') => void,
	validated?: Parameters<typeof createDataOwner>[0]['contracts'],
): DataStore[] {
	const owner = createDataOwner({
		[onDataEvent]: observe,
		transport,
		listen: feedListener,
		contracts: validated,
		persist: persist && (() => persist),
	});
	return Array.from({ length: count }, () => {
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		const store = createReplica(channel.port2, { contracts: validated ?? contracts, persist });
		closers.push(() => {
			void store.dispose();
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

/**
 * Make owners like those of 0.42.0. They don't say which requests joined another, or when they
 * heard of an invalidation.
 */
function olderOwners() {
	const { postMessage } = MessagePort.prototype;
	const spy = vi.spyOn(MessagePort.prototype, 'postMessage').mockImplementation(function (
		this: MessagePort,
		data,
	) {
		const { joined, ...message } = typeof data === 'string' ? JSON.parse(data) : data;
		if (message.t === 'invalidated') return;
		if (message.t === 'live') delete message.at;
		postMessage.call(this, message);
	});
	closers.push(() => spy.mockRestore());
}

/** Time for messages and saves under way to land, on real timers. */
const landed = () => new Promise((resolve) => setTimeout(resolve, 20));

const done = (list: () => TodoItem[]) => list()[0]!.done;
const writeCount = (log: string[]) => log.filter((entry) => entry.startsWith('setDone')).length;

describe('octane/data owner and replicas', () => {
	// First, because it counts every timer: tabs that later tests leave without an owner keep
	// asking to sign out.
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

	it.each(['frozen', 'resuming', 'frozen with a throwing subscriber'])(
		'signs out an admitted local account while %s',
		async (phase) => {
			const storage = createMemoryFenceStorage();
			const connection = storage.connect('legacy', () => {});
			const server = createServer();
			const owner = createDataOwner({
				transport: server.transport,
				fence: true,
				fenceStorage: { ...storage, connect: () => connection },
			});
			const options = { contracts, account: 'alice', fallbackOwner: () => owner };
			const { persist } = signOutCache();
			const saved = vi.spyOn(persist.storage, 'commit');
			const store = createReplica(null, { ...options, persist });
			const peer = createReplica(null, options);
			closers.push(
				() => void store.dispose(),
				() => void peer.dispose(),
			);
			await Promise.all([store.prefetch(todos, undefined), peer.prefetch(todos, undefined)]);
			await vi.waitFor(() => expect(saved).toHaveBeenCalled());
			const partition = saved.mock.calls[0]![0];
			expect(await persist.storage.index(partition)).toHaveLength(1);
			const record = await connection.transact();
			const confirmation = Promise.withResolvers<typeof record>();
			document.dispatchEvent(new Event('freeze'));
			if (phase === 'resuming') {
				vi.spyOn(connection, 'transact').mockReturnValueOnce(confirmation.promise);
				document.dispatchEvent(new Event('resume'));
			}
			const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
			await landed();
			if (phase === 'frozen with a throwing subscriber') {
				const failure = new Error('subscriber failed');
				closers.push(
					store.read(todos).subscribe(
						() => {
							if (store.retired) throw failure;
						},
						{ fetch: false },
					),
				);
				expect(() => store.retire()).toThrow(failure);
				await vi.waitFor(async () =>
					expect(await persist.storage.index(partition)).toHaveLength(0),
				);
			}
			await store.retire();
			expect(await persist.storage.index(partition)).toHaveLength(0);
			expect(peer.retired).toBe(true);
			expect((await connection.transact())?.account).toBeNull();
			confirmation.resolve(record);
			expect(await edit).toBeInstanceOf(DataRetiredError);
			expect(writeCount(server.log)).toBe(0);
		},
	);

	it.each(['retry', 'new sign-in'])('confirms a failed local sign-out after %s', async (mode) => {
		const storage = createMemoryFenceStorage();
		const connection = storage.connect('legacy', () => {});
		const transact = vi.spyOn(connection, 'transact');
		const owner = createDataOwner({
			transport: createServer().transport,
			fence: true,
			fenceStorage: { ...storage, connect: () => connection },
		});
		const open = async (account: string) => {
			const store = createReplica(null, { contracts, account, fallbackOwner: () => owner });
			closers.push(() => void store.dispose());
			await store.write(setDone, { id: 'a', done: true });
			return store;
		};
		const alice = await open('alice');
		const peer = await open('alice');
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			transact.mockRejectedValueOnce(new Error('storage unavailable'));
			const retiring = alice.retire().catch((error) => error);
			expect(alice.retired).toBe(true);
			await vi.advanceTimersByTimeAsync(4_999);
			expect(peer.retired).toBe(false);
			const bob = mode === 'new sign-in' ? await open('bob') : undefined;
			if (!bob) await vi.advanceTimersByTimeAsync(1);
			expect(await retiring).toBeUndefined();
			expect(peer.retired).toBe(true);
			expect(vi.getTimerCount()).toBe(0);
			await vi.advanceTimersByTimeAsync(10_000);
			expect((await connection.transact())?.account).toBe(bob ? 'bob' : null);
			if (bob) expect(bob.retired).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	function signOutCache() {
		const storage = memoryStorage();
		return {
			persist: { storage, partition: 'ada', key: 'a session secret of at least sixteen bytes' },
			clear: vi.spyOn(storage, 'clear'),
		};
	}

	describe('a replica waiting for its owner', () => {
		it.each(['worker', 'local'])(
			'checks the account that queued the write on %s admission',
			async (mode) => {
				const server = createServer();
				const owner = createDataOwner({
					transport: server.transport,
					fence: 'explicit',
					fenceStorage: createMemoryFenceStorage(),
				});
				const connection = () => {
					if (mode === 'local') return null;
					const channel = new MessageChannel();
					owner.connect(channel.port1);
					closers.push(() => {
						channel.port1.close();
						channel.port2.close();
					});
					return channel.port2;
				};
				const verification = Promise.withResolvers<OwnerPort | null>();
				const options = { account: 'alice', contracts, fallbackOwner: vi.fn(() => owner) };
				await owner.activate('alice');
				const alice = createReplica(verification.promise, options);
				closers.push(() => void alice.dispose());
				const rejected = expect(
					alice.write(setDone, { id: 'a', done: true }),
				).rejects.toBeInstanceOf(DataRetiredError);
				await owner.activate('bob');
				options.account = 'bob';
				verification.resolve(connection());
				await rejected;
				expect(alice.retired).toBe(true);
				expect(server.log).toEqual([]);

				const bob = createReplica(Promise.resolve(connection()), options);
				closers.push(() => void bob.dispose());
				await bob.write(setDone, { id: 'a', done: true });
				expect(writeCount(server.log)).toBe(1);
				expect(options.fallbackOwner).toHaveBeenCalledTimes(mode === 'local' ? 2 : 0);
				await owner.activate(null);
				await vi.waitFor(() => expect(bob.retired).toBe(true));
			},
		);

		it('holds reads, writes and feeds through local setup and activation', async () => {
			const server = createServer();
			const opened = Promise.withResolvers<DataOwner>();
			const stopWatching = vi.fn();
			const fallbackOwner = vi.fn((signal: AbortSignal) => {
				signal.addEventListener('abort', stopWatching, { once: true });
				return opened.promise;
			});
			const verification = Promise.withResolvers<null>();
			const store = createReplica(verification.promise, {
				contracts,
				account: 'alice',
				fallbackOwner,
			});
			closers.push(() => void store.dispose());
			const read = store.prefetch(todos, undefined);
			const edit = store.write(setDone, { id: 'a', done: true });
			closers.push(listen(store, todoChanges).subscribe(() => {}));
			await landed();
			expect(fallbackOwner).not.toHaveBeenCalled();
			verification.resolve(null);
			await verification.promise;
			expect(fallbackOwner).toHaveBeenCalledOnce();
			const connected = Promise.withResolvers<AbortSignal>();
			const owner = createDataOwner({
				transport: server.transport,
				async *listen(_, signal) {
					connected.resolve(signal);
					yield {};
					await new Promise((resolve) => signal.addEventListener('abort', resolve));
				},
				fence: 'explicit',
				fenceStorage: createMemoryFenceStorage(),
			});
			opened.resolve(owner);
			const activation = owner.activate('alice');
			expect(server.log).toEqual([]);
			await Promise.all([activation, read, edit]);
			expect(store.read(todos).getSnapshot().status).toBe('ready');
			expect(writeCount(server.log)).toBe(1);
			const signal = await connected.promise;
			await owner.activate('bob');
			expect(signal.aborted).toBe(true);
			expect(stopWatching).toHaveBeenCalledOnce();
			expect(store.read(todos).getSnapshot().value).toBeUndefined();
		});

		it.each(['missing factory', 'throw', 'rejection', 'missing account', 'disposed'])(
			'discards queued local work on %s',
			async (failure) => {
				const server = createServer();
				const owner = createDataOwner({
					transport: server.transport,
					fence: 'explicit',
					fenceStorage: createMemoryFenceStorage(),
				});
				await owner.activate('alice');
				const opened = Promise.withResolvers<DataOwner>();
				const stopWatching = vi.fn();
				const fallbackOwner = (signal: AbortSignal) => {
					signal.addEventListener('abort', stopWatching, { once: true });
					if (failure === 'throw') throw new Error('no backend');
					return opened.promise;
				};
				const store = createReplica(Promise.resolve(null), {
					contracts,
					account: failure === 'missing account' ? undefined : 'alice',
					fallbackOwner: failure === 'missing factory' ? undefined : fallbackOwner,
				});
				const rejected = expect(
					store.write(setDone, { id: 'a', done: true }),
				).rejects.toBeInstanceOf(DataRetiredError);
				await Promise.resolve();
				if (failure === 'disposed') await store.dispose();
				if (failure === 'rejection') opened.reject(new Error('no backend'));
				else opened.resolve(owner);
				await rejected;
				expect(stopWatching).toHaveBeenCalledTimes(failure === 'missing factory' ? 0 : 1);
				expect(store.retired).toBe(true);
				expect(server.log).toEqual([]);
			},
		);

		it('discards writes if disposed before a direct port accepts the account', async () => {
			const server = createServer();
			const owner = createDataOwner({
				transport: server.transport,
				fence: 'explicit',
				fenceStorage: createMemoryFenceStorage(),
			});
			const channel = new MessageChannel();
			closers.push(() => (channel.port1.close(), channel.port2.close()));
			const store = createReplica(channel.port2, { contracts, account: 'alice' });
			const rejected = expect(store.write(setDone, { id: 'a', done: true })).rejects.toBeInstanceOf(
				DataRetiredError,
			);
			await landed();
			await store.dispose();
			await owner.activate('alice');
			owner.connect(channel.port1);
			await rejected;
			await landed();
			expect(server.log).toEqual([]);
		});

		it('keeps a disposed local cache within its explicit grant', async () => {
			const server = createServer();
			const { persist } = signOutCache();
			const owner = createDataOwner({
				transport: server.transport,
				fence: 'explicit',
				fenceStorage: createMemoryFenceStorage(),
			});
			const list = { ...todos, fresh: 60_000 };
			const open = (account: string) =>
				createReplica(null, {
					account,
					persist,
					contracts: [list],
					fallbackOwner: () => owner,
				});
			await owner.activate('alice');
			const first = open('alice');
			await first.prefetch(list, undefined);
			await first.dispose();
			server.rows[0]!.title = 'Bob';
			const second = open('alice');
			await second.prefetch(list, undefined);
			expect(second.read(list).getSnapshot().value?.[0]?.title).toBe('Tides');
			await second.retire();
			await owner.activate('bob');
			const bob = open('bob');
			await bob.prefetch(list, undefined);
			expect(bob.read(list).getSnapshot().value?.[0]?.title).toBe('Bob');
			await bob.dispose();
		});

		it('clears the local cache when an abort listener disposes its replica during sign-out', async () => {
			const transport = vi.fn(createServer().transport);
			const owner = createDataOwner({
				transport,
				fence: 'explicit',
				fenceStorage: createMemoryFenceStorage(),
			});
			const { persist } = signOutCache();
			const saved = vi.spyOn(persist.storage, 'commit');
			await owner.activate('alice');
			const store = createReplica(null, {
				contracts,
				account: 'alice',
				persist,
				fallbackOwner: () => owner,
			});
			closers.push(() => void store.dispose());
			await store.prefetch(todos, undefined);
			await vi.waitFor(() => expect(saved).toHaveBeenCalled());
			const partition = saved.mock.calls[0]![0];
			expect(await persist.storage.index(partition)).toHaveLength(1);

			const reply = Promise.withResolvers<DataReply>();
			transport.mockReturnValueOnce(reply.promise);
			const loading = store.prefetch(firstTodo, undefined);
			await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
			transport.mock.calls[1]![1].onabort = () => void store.dispose();
			await owner.activate(null);
			reply.resolve({ ok: true, value: { todo: { id: 'a', title: 'Late', done: false } } });
			await loading;
			expect(await persist.storage.index(partition)).toHaveLength(0);
		});

		it('clears the revoked local cache even if a subscriber throws during retirement', async () => {
			const owner = createDataOwner({
				transport: createServer().transport,
				fence: 'explicit',
				fenceStorage: createMemoryFenceStorage(),
			});
			const { persist } = signOutCache();
			const saved = vi.spyOn(persist.storage, 'commit');
			await owner.activate('alice');
			const store = createReplica(null, {
				contracts,
				account: 'alice',
				persist,
				fallbackOwner: () => owner,
			});
			const list = store.read(todos);
			await observed(list);
			await vi.waitFor(() => expect(saved).toHaveBeenCalled());
			const partition = saved.mock.calls[0]![0];
			expect(await persist.storage.index(partition)).toHaveLength(1);
			const error = new Error('subscriber failed');
			closers.push(
				list.subscribe(
					() => {
						if (store.retired) throw error;
					},
					{ fetch: false },
				),
			);
			await expect(owner.activate('bob')).rejects.toBe(error);
			expect(store.retired).toBe(true);
			expect(await persist.storage.index(partition)).toHaveLength(0);
		});

		it.each(['notice before resume', 'notice after resume', 'opening'])(
			'retires a frozen local replica and clears the revoked grant (%s)',
			async (phase) => {
				const server = createServer();
				const storage = createMemoryFenceStorage();
				const options = {
					transport: server.transport,
					fence: 'explicit' as const,
					fenceStorage: storage,
				};
				const { persist } = signOutCache();
				const saved = vi.spyOn(persist.storage, 'commit');
				let deliver!: () => void;
				const owner = createDataOwner({
					...options,
					fenceStorage: {
						...storage,
						connect: (mode, notify) =>
							storage.connect(mode, (generation) => {
								deliver = () => notify(generation);
							}),
					},
				});
				await owner.activate('alice');
				const store = createReplica(null, {
					contracts,
					persist,
					account: 'alice',
					fallbackOwner: () => owner,
				});
				closers.push(() => void store.dispose());
				const list = store.read(todos);
				if (phase !== 'opening') {
					await observed(list);
					await vi.waitFor(() => expect(saved).toHaveBeenCalled());
					expect(await persist.storage.index(saved.mock.calls[0]![0])).toHaveLength(1);
				}
				const partition = saved.mock.calls[0]?.[0];
				document.dispatchEvent(new Event('freeze'));
				expect(list.getSnapshot().value).toBeUndefined();
				const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
				await landed();
				const peer = createDataOwner(options);
				// A new grant for the same account must also invalidate the queue.
				await peer.activate(phase === 'opening' ? 'alice' : 'bob');
				if (phase === 'notice before resume') deliver();
				document.dispatchEvent(new Event('resume'));
				expect(await edit).toBeInstanceOf(DataRetiredError);
				expect(store.retired).toBe(true);
				expect(writeCount(server.log)).toBe(0);
				if (phase !== 'notice before resume') deliver();
				if (partition !== undefined) {
					await vi.waitFor(async () =>
						expect(await persist.storage.index(partition)).toHaveLength(0),
					);
				}
			},
		);

		it('releases local work only after the latest resume verifies the grant', async () => {
			const server = createServer();
			const storage = createMemoryFenceStorage();
			let delay: Promise<void> | undefined;
			const owner = createDataOwner({
				transport: server.transport,
				fence: true,
				fenceStorage: {
					...storage,
					connect(mode, notify) {
						const connection = storage.connect(mode, notify);
						return {
							async transact(update) {
								if (!update) await delay;
								return connection.transact(update);
							},
						};
					},
				},
			});
			const { persist, clear } = signOutCache();
			const store = createReplica(null, {
				contracts,
				persist,
				account: 'alice',
				fallbackOwner: () => owner,
			});
			closers.push(() => void store.dispose());
			const list = store.read(todos);
			await observed(list);
			function resume() {
				const reply = Promise.withResolvers<void>();
				delay = reply.promise;
				document.dispatchEvent(new Event('freeze'));
				document.dispatchEvent(new Event('resume'));
				return reply;
			}
			const first = resume();
			const edit = store.write(setDone, { id: 'a', done: true });
			const second = resume();
			first.resolve();
			await landed();
			expect(list.getSnapshot().value).toBeUndefined();
			expect(writeCount(server.log)).toBe(0);
			second.resolve();
			await edit;
			expect(list.getSnapshot().value?.[0]?.done).toBe(true);
			expect(writeCount(server.log)).toBe(1);

			const failed = resume();
			const rejected = store.write(setDone, { id: 'a', done: false }).catch((error) => error);
			failed.reject(new Error('storage unavailable'));
			expect(await rejected).toBeInstanceOf(DataRetiredError);
			expect(store.retired).toBe(true);
			await store.dispose();
			expect(clear).not.toHaveBeenCalled();
			expect(writeCount(server.log)).toBe(1);
		});

		it('stops the local queue when a transport starts another activation', async () => {
			let switching: Promise<void> | undefined;
			const server = createServer();
			const owner = createDataOwner({
				fence: 'explicit',
				fenceStorage: createMemoryFenceStorage(),
				transport(request, signal) {
					switching = owner.activate('bob');
					return server.transport(request, signal);
				},
			});
			await owner.activate('alice');
			const store = createReplica(Promise.resolve(null), {
				contracts,
				account: 'alice',
				fallbackOwner: () => owner,
			});
			const edits = ['a', 'b'].map((id) =>
				store.write(setDone, { id, done: true }).catch((error) => error),
			);
			for (const error of await Promise.all(edits)) expect(error).toBeInstanceOf(DataRetiredError);
			await switching;
			expect(writeCount(server.log)).toBe(1);
		});

		function pending(
			declared: Parameters<typeof createReplica>[1]['contracts'] = contracts,
			persist?: PersistOptions,
			account?: string,
		) {
			const verification = Promise.withResolvers<OwnerPort | null>();
			const messages: { t: string; id: number; request: DataRequest; fresh: boolean }[] = [];
			let receive!: (event: { data: unknown }) => void;
			const port: OwnerPort = {
				addEventListener: (_, listener) => (receive = listener),
				postMessage: (message) =>
					messages.push(structuredClone(message) as (typeof messages)[number]),
				close: vi.fn(),
			};
			const rows = [
				{ id: 'a', title: 'Tides', done: false },
				{ id: 'b', title: 'Atoll', done: false },
			];
			const local = vi.fn(createServer().transport);
			const store = createReplica(verification.promise, {
				...replicaOptions,
				contracts: declared,
				account,
				fallbackOwner: () => createDataOwner({ transport: local }),
				persist,
				seed: devalue.stringify({ reads: [{ name: todos.name, age: 0, value: rows }] }),
			});
			closers.push(() => void store.dispose());
			return {
				verification,
				port,
				messages,
				store,
				local,
				rows,
				send: (data: unknown) => receive({ data }),
				async resume(handle: ReadHandle<unknown>, ready: () => void, fallback = false) {
					document.dispatchEvent(new Event('freeze'));
					verification.resolve(fallback ? null : port);
					await verification.promise;
					const stop = handle.subscribe(
						() => {
							if (handle.getSnapshot().status === 'ready') ready();
						},
						{ fetch: false },
					);
					closers.push(stop);
					document.dispatchEvent(new Event('resume'));
					// The owner's answer to the hello sent while frozen confirms nothing: it may predate a
					// sign-out the tab missed. The caller's next answer is to the resume ping.
					if (!fallback) receive({ data: { t: 'live' } });
					return stop;
				},
			};
		}

		it('shows edits immediately and sends them once, with the refresh between them, after acceptance', async () => {
			const { verification, port, messages, store, local, rows, send } = pending();
			const list = store.read(todos);
			const first = store.write(setDone, { id: 'a', done: true });
			expect(list.getSnapshot().value?.[0]?.done).toBe(true);
			const refresh = list.refresh();
			await new Promise<void>((resolve) => postHostTask(resolve));
			expect(local).not.toHaveBeenCalled();
			verification.resolve(port);
			await verification.promise;
			const second = store.write(setDone, { id: 'b', done: true });
			await new Promise<void>((resolve) => postHostTask(resolve));
			expect(messages.map((m) => m.t)).toEqual(['hello']);
			expect(list.getSnapshot().value?.map((row) => row.done)).toEqual([true, true]);
			send({ t: 'live' });
			send({ t: 'live' });
			const requests = messages.filter((m) => m.t === 'request');
			expect(requests.map((m) => m.request.input)).toEqual([
				{ id: 'a', done: true },
				undefined,
				{ id: 'b', done: true },
			]);
			expect(requests[1]!.fresh).toBe(true);
			for (const { id, request } of requests)
				send({
					t: 'reply',
					id,
					reply: { ok: true, value: request.kind === 'read' ? rows : undefined },
				});
			await Promise.all([first, second]);
			// The confirmed writes invalidated the refresh before it could settle.
			const replacement = messages.at(-1)!;
			expect(replacement).toMatchObject({ t: 'request', request: { kind: 'read' }, fresh: true });
			expect(replacement.id).not.toBe(requests[1]!.id);
			send({ t: 'reply', id: replacement.id, reply: { ok: true, value: rows } });
			await refresh;
			expect(store.read(todos)).toBe(list);
			expect(local).not.toHaveBeenCalled();
		});

		it('starts work once on verified local fallback', async () => {
			const { verification, store, local, messages } = pending();
			const list = store.read(todos);
			closers.push(list.subscribe(() => {}));
			const edit = store.write(setDone, { id: 'a', done: true });
			await new Promise<void>((resolve) => postHostTask(resolve));
			expect(local).not.toHaveBeenCalled();
			verification.resolve(null);
			await edit;
			expect(local).toHaveBeenCalledTimes(1);
			expect(messages.some((m) => m.t === 'offer')).toBe(false);
			await vi.waitFor(() => expect(list.getSnapshot().value?.[0]?.done).toBe(true));
		});

		it.each(['rejected', 'disposed', 'disconnected', 'retired', 'refused'])(
			'discards unsent work when %s',
			async (mode) => {
				const { verification, port, messages, store, local, send } = pending();
				store.read(todos);
				const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
				await new Promise<void>((resolve) => postHostTask(resolve));
				if (mode === 'rejected') verification.reject('owner-lost');
				else {
					if (mode === 'disposed') await store.dispose();
					verification.resolve(port);
					await verification.promise;
					if (mode === 'disposed') expect(port.close).toHaveBeenCalled();
					if (mode === 'disconnected') await store.dispose();
					if (mode === 'retired' || mode === 'refused') send({ t: mode });
				}
				const error = await edit;
				expect(error).toBeInstanceOf(DataRetiredError);
				expect((error as DataRetiredError).operationId).toBeUndefined();
				expect(store.retired).toBe(true);
				expect(store.retirementSignal.reason?.cause).not.toBe('owner-lost');
				await store.retire();
				expect(local).not.toHaveBeenCalled();
				expect(messages.map((m) => m.t)).not.toContain('request');
				expect(messages.map((m) => m.t)).not.toContain('offer');
			},
		);

		it('reports the same unconfirmed sign-out to every caller, even during cleanup', async () => {
			const { verification, port, store, messages } = pending();
			verification.resolve(port);
			await verification.promise;
			const report = vi.fn();
			vi.stubGlobal('reportError', report);
			closers.push(() => vi.unstubAllGlobals());
			const failure = new Error('cleanup failed');
			let duringCleanup: Promise<void> | undefined;
			closers.push(
				store.read(todos).subscribe(() => {
					if (!store.retired) return;
					duringCleanup = store.retire();
					throw failure;
				}),
			);
			const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
			await new Promise<void>((resolve) => postHostTask(resolve));
			const first = store.retire();
			const second = store.retire();
			await expect(first).rejects.toThrow(/sign.out/);
			expect(second).toBe(first);
			expect(duringCleanup).toBe(first);
			expect(store.retire()).toBe(first);
			expect(report).toHaveBeenCalledWith(failure);
			expect(port.close).toHaveBeenCalled();
			expect(messages.at(-1)?.t).toBe('disconnect');
			expect(await edit).toBeInstanceOf(DataRetiredError);
			expect(messages.map((m) => m.t)).not.toContain('request');
		});

		it.each(['dispose', 'owner'])(
			'closes a waiting port when a cleanup subscriber throws (%s)',
			async (mode) => {
				const { verification, port, store, messages, send } = pending();
				verification.resolve(port);
				await verification.promise;
				const failure = new Error('cleanup failed');
				let retiredAtClose;
				vi.mocked(port.close!).mockImplementation(() => {
					retiredAtClose = store.retired;
				});
				closers.push(
					store.read(todos).subscribe(() => {
						if (store.retired) throw failure;
					}),
				);
				const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
				await new Promise<void>((resolve) => postHostTask(resolve));
				if (mode === 'dispose') {
					expect(() => store.dispose()).toThrow(failure);
					expect(messages.at(-1)?.t).toBe('disconnect');
				} else expect(() => send({ t: 'retired' })).toThrow(failure);
				expect(retiredAtClose).toBe(true);
				expect(await edit).toBeInstanceOf(DataRetiredError);
			},
		);

		it.each(['dispose', 'retire', 'owner', 'late'])(
			'ends a waiting replica even if port cleanup fails (%s)',
			async (mode) => {
				const { verification, port, store, local, send } = pending();
				const fail = () => {
					throw new Error('broken port');
				};
				vi.mocked(port.close!).mockImplementation(fail);
				const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
				await new Promise<void>((resolve) => postHostTask(resolve));
				if (mode === 'late') await store.dispose();
				verification.resolve(port);
				await verification.promise;
				vi.spyOn(port, 'postMessage').mockImplementation(fail);
				if (mode === 'dispose') await store.dispose();
				if (mode === 'retire') await expect(store.retire()).rejects.toThrow(/sign.out/);
				if (mode === 'owner') send({ t: 'retired' });
				expect(port.close).toHaveBeenCalled();
				expect(store.retired).toBe(true);
				expect(await edit).toBeInstanceOf(DataRetiredError);
				expect(() => store.write(setDone, { id: 'a', done: false })).toThrow(DataRetiredError);
				expect(local).not.toHaveBeenCalled();
			},
		);

		it('keeps live subscriptions in order and skips canceled reads and feeds', async () => {
			const { verification, port, messages, store, send } = pending();
			const list = store.read(todos);
			const old = list.refresh();
			const feed = listen(store, todoChanges);
			const stop = feed.subscribe(() => {});
			await new Promise<void>((resolve) => postHostTask(resolve));
			stop();
			const current = list.refresh();
			await new Promise<void>((resolve) => postHostTask(resolve));
			closers.push(feed.subscribe(() => {}));
			const edit = store.write(setDone, { id: 'a', done: true });
			verification.resolve(port);
			await verification.promise;
			// A synchronous reply must not let the rest of the queue overtake this message.
			const post = port.postMessage.bind(port);
			vi.spyOn(port, 'postMessage').mockImplementationOnce((message) => {
				send({ t: 'live' });
				post(message);
			});
			send({ t: 'live' });
			expect(messages.map((m) => m.t)).toEqual(['hello', 'offer', 'request', 'listen', 'request']);
			send({ t: 'reply', id: messages[2]!.id, reply: { ok: true, value: [] } });
			await Promise.all([old, current]);
			send({ t: 'reply', id: messages[4]!.id, reply: { ok: true, value: undefined } });
			await edit;
		});

		it('validates the original input and queues a structured clone for the transport', async () => {
			const { verification, store, local } = pending();
			class Edit {
				id = 'a';
				done = true;
				when = new Date();
			}
			const input = new Edit();
			const change = write({
				name: setDone.name,
				input: schema<Edit>((value) => value === input),
				patches: Todo,
			});
			const edit = store.write(change, input);
			await new Promise<void>((resolve) => postHostTask(resolve));
			verification.resolve(null);
			await edit;
			const copy = local.mock.calls[0]![0].input as typeof input;
			expect(copy).toEqual(input);
			expect(copy).not.toBeInstanceOf(Edit);
			expect(copy.when).not.toBe(input.when);
		});

		it.each(['owner', 'local'])(
			'waits for resume if the %s becomes available during a freeze',
			async (mode) => {
				const { verification, store, port, local, send, messages } = pending();
				const list = store.read(todos);
				const edit = store.write(setDone, { id: 'a', done: true });
				document.dispatchEvent(new Event('freeze'));
				verification.resolve(mode === 'owner' ? port : null);
				await verification.promise;
				if (mode === 'owner') send({ t: 'live' });
				expect(list.getSnapshot().status).toBe('pending');
				expect(local).not.toHaveBeenCalled();
				expect(messages.some((m) => m.t === 'request')).toBe(false);
				document.dispatchEvent(new Event('resume'));
				if (mode === 'owner') {
					expect(messages.some((m) => m.t === 'request')).toBe(false);
					send({ t: 'live' });
					const request = messages.find((m) => m.t === 'request')!;
					send({ t: 'reply', id: request.id, reply: { ok: true, value: undefined } });
				}
				await edit;
				expect(list.getSnapshot().value?.[0]?.done).toBe(true);
			},
		);

		it('waits for its resume ping, not a hello it sent during a freeze, to admit the owner', async () => {
			const { verification, store, port, send, messages } = pending();
			const list = store.read(todos);
			const edit = store.write(setDone, { id: 'a', done: true });
			document.dispatchEvent(new Event('freeze'));
			verification.resolve(port);
			await verification.promise;
			document.dispatchEvent(new Event('resume'));
			expect(messages.at(-1)?.t).toBe('ping');
			// The answer to hello may have been sent before a sign-out the frozen tab missed.
			send({ t: 'live' });
			expect(messages.some((m) => m.t === 'request')).toBe(false);
			expect(list.getSnapshot().status).toBe('pending');
			send({ t: 'live' });
			const request = messages.find((m) => m.t === 'request')!;
			send({ t: 'reply', id: request.id, reply: { ok: true, value: undefined } });
			await edit;
			expect(list.getSnapshot().value?.[0]?.done).toBe(true);
		});

		it('settles a sent write even when a retried read throws after an app-supplied port fails', async () => {
			const clock = installTestClock();
			closers.push(() => clock.uninstall());
			const { verification, port, store, send, local } = pending();
			verification.resolve(createOwnerPort('ada', port));
			await verification.promise;
			send({ t: 'live' });
			const list = store.read(todos);
			const loading = list.refresh();
			const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
			await clock.advance(1);
			const failure = new Error('offline');
			local.mockImplementation(() => {
				throw failure;
			});
			port.postMessage = () => {
				throw new Error('closed');
			};
			await clock.advance(5_000);
			await loading;
			expect(list.getSnapshot().error).toBe(failure);
			expect(await edit).toBeInstanceOf(DataUncertainError);
			expect(local.mock.calls.map(([request]) => request.kind)).toEqual(['read']);
		});

		it.each(['retired', 'dispose', 'refused'])(
			'closes a discarded app-supplied port once (%s)',
			async (reason) => {
				const { verification, port, store, send } = pending();
				verification.resolve(createOwnerPort('ada', port));
				await verification.promise;
				if (reason === 'refused') send({ t: 'refused' });
				else {
					send({ t: 'live' });
					if (reason === 'retired') send({ t: 'retired' });
					else {
						vi.mocked(port.close!).mockImplementation(() => {
							send({ t: 'retired' });
							throw new Error('close failed');
						});
						expect(() => store.dispose()).toThrow('close failed');
						expect(store.retired).toBe(true);
					}
				}
				expect(port.close).toHaveBeenCalledOnce();
				await store.dispose();
				expect(port.close).toHaveBeenCalledOnce();
			},
		);

		it('ignores a delayed app-supplied port reply even if a freeze subscriber throws', async () => {
			const clock = installTestClock();
			closers.push(() => clock.uninstall());
			const { verification, store, port, send, rows } = pending();
			const list = store.read(todos);
			verification.resolve(createOwnerPort('ada', port));
			await verification.promise;
			send({ t: 'live' });
			await clock.advance(5_000);
			const failure = new Error('freeze subscriber');
			const stop = list.subscribe(
				() => {
					throw failure;
				},
				{ fetch: false },
			);
			const report = (event: ErrorEvent) => {
				if (event.error === failure) event.preventDefault();
			};
			window.addEventListener('error', report);
			try {
				document.dispatchEvent(new Event('freeze'));
			} finally {
				stop();
				window.removeEventListener('error', report);
			}
			document.dispatchEvent(new Event('resume'));
			send({ t: 'live' });
			expect(list.getSnapshot().status).toBe('pending');
			send({ t: 'live' });
			expect(list.getSnapshot().value).toEqual(rows);
		});

		it.each([
			['bound', 'silent'],
			['bound', 'failed ping'],
			['raw', 'failed ping'],
			['raw', 'confirmed'],
			['bound', 'refused'],
			['bound', 'retired'],
			['bound', 'confirmed'],
		])(
			'requires fresh confirmation after resume before app-supplied port fallback (%s, %s)',
			async (mode, response) => {
				const clock = installTestClock();
				closers.push(() => clock.uninstall());
				const { verification, store, port, send, rows } =
					mode === 'raw' ? pending(contracts, undefined, 'ada') : pending();
				const list = store.read(todos);
				verification.resolve(mode === 'raw' ? port : createOwnerPort('ada', port));
				await verification.promise;
				send({ t: 'live' });
				document.dispatchEvent(new Event('freeze'));
				if (response === 'failed ping')
					port.postMessage = () => {
						throw new Error('closed');
					};
				document.dispatchEvent(new Event('resume'));
				if (response === 'confirmed') send({ t: 'live' });
				if (response === 'refused' || response === 'retired') send({ t: response });
				await clock.advance(20_000);
				expect(store.retired).toBe(response !== 'confirmed');
				expect(port.close).toHaveBeenCalledOnce();
				const { reason } = store.retirementSignal;
				if (response !== 'confirmed') expect(reason).toBeInstanceOf(DataRetiredError);
				if (response === 'silent' || response === 'failed ping')
					expect(reason?.cause).toBe('owner-lost');
				else expect(reason?.cause).not.toBe('owner-lost');
				expect(list.getSnapshot().value).toEqual(response === 'confirmed' ? rows : undefined);
			},
		);

		it.each(['publish', 'seed', 'failed save'])(
			'saves confirmed values when a resume subscriber disposes the replica (%s)',
			async (source) => {
				const marker = read({
					name: 'marker',
					output: schema<number>(Number.isInteger),
					persist: false,
				});
				const { resume, store, port, messages, rows, send } = pending(
					[...contracts, marker],
					signOutCache().persist,
				);
				await store.publish(marker, undefined, 1);
				const watched = store.read(marker);
				if (source === 'publish') {
					rows[0]!.title = 'Latest';
					await store.publish(todos, undefined, rows);
				}
				const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
				await new Promise<void>((resolve) => postHostTask(resolve));
				await resume(watched, () => {
					store.read(todos);
					void store.dispose();
				});
				if (source === 'failed save') {
					const failure = new Error('save failed');
					vi.spyOn(port, 'postMessage').mockImplementationOnce(() => {
						throw failure;
					});
					expect(() => send({ t: 'live' })).toThrow(failure);
				} else {
					const post = port.postMessage.bind(port);
					vi.spyOn(port, 'postMessage').mockImplementationOnce((message) => {
						post(message);
						send({ t: 'live' });
					});
					send({ t: 'live' });
					expect(messages.filter((m) => m.t === 'persist')).toMatchObject([
						{ op: 'save', args: [expect.any(String), { stored: { value: rows } }] },
					]);
				}
				expect(store.retired).toBe(true);
				expect(await edit).toBeInstanceOf(DataRetiredError);
				expect(messages.at(-1)?.t).toBe('disconnect');
				expect(messages.map((m) => m.t)).not.toContain('request');
				expect(messages.map((m) => m.t)).not.toContain('offer');
			},
		);

		it('keeps checking the owner after a synchronous ping reply surfaces a subscriber error', async () => {
			const clock = installTestClock();
			closers.push(() => clock.uninstall());
			const { resume, store, port, send, messages } = pending();
			const failure = new Error('subscriber failed');
			const stop = await resume(store.read(todos), () => {
				throw failure;
			});
			vi.spyOn(port, 'postMessage').mockImplementationOnce(() => send({ t: 'live' }));
			await expect(clock.advance(5_000)).rejects.toBe(failure);
			stop();
			expect(store.retired).toBe(false);
			messages.length = 0;
			await clock.advance(5_000);
			expect(messages).toContainEqual({ t: 'ping' });
		});

		it('starts queued and later work when a resume subscriber throws', async () => {
			const { resume, store, port, messages, send } = pending();
			const list = store.read(todos);
			const first = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
			await new Promise<void>((resolve) => postHostTask(resolve));
			const failure = new Error('subscriber failed');
			const stop = await resume(list, () => {
				throw failure;
			});
			vi.spyOn(port, 'postMessage').mockImplementationOnce(() => {
				throw new Error('offer failed');
			});
			expect(() => send({ t: 'live' })).toThrow(failure);
			stop();
			const second = list.refresh().catch((error) => error);
			await new Promise<void>((resolve) => postHostTask(resolve));
			const requests = messages.filter((m) => m.t === 'request');
			expect(requests).toHaveLength(2);
			for (const { id, request } of requests)
				send({
					t: 'reply',
					id,
					reply: { ok: true, value: request.kind === 'read' ? [] : undefined },
				});
			expect(await first).toBeUndefined();
			const replacement = messages.at(-1)!;
			expect(replacement).toMatchObject({ t: 'request', request: { kind: 'read' }, fresh: true });
			expect(replacement.id).not.toBe(requests[1]!.id);
			send({ t: 'reply', id: replacement.id, reply: { ok: true, value: [] } });
			expect(await second).toBeUndefined();
		});

		it.each(['owner', 'local', 'subscriber error', 'save error'])(
			'discards unsent work on sign-out from a resume notification (%s)',
			async (mode) => {
				const { persist, clear } = signOutCache();
				const { resume, store, port, local, send, messages } = pending(contracts, persist);
				const list = store.read(todos);
				const erase = store.forget({ ...todos, name: 'other' }, undefined).catch((error) => error);
				const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
				await new Promise<void>((resolve) => postHostTask(resolve));
				const failure = new Error(mode);
				let signedOut: Promise<void> | undefined;
				await resume(
					list,
					() => {
						signedOut = store.retire();
						if (mode === 'subscriber error') throw failure;
					},
					mode === 'local',
				);
				if (mode !== 'local') {
					if (mode === 'save error')
						vi.spyOn(port, 'postMessage').mockImplementationOnce(() => {
							throw failure;
						});
					if (mode === 'owner') send({ t: 'live' });
					else expect(() => send({ t: 'live' })).toThrow(failure);
					expect(messages.map((m) => m.t)).toContain('retire');
					await new Promise<void>((resolve) => postHostTask(resolve));
					send({ t: 'retired' });
				}
				expect(store.retired).toBe(true);
				await expect(signedOut ?? store.retire()).resolves.toBeUndefined();
				expect(await edit).toBeInstanceOf(DataRetiredError);
				expect(await erase).toBeInstanceOf(DataRetiredError);
				if (mode === 'local') expect(clear).toHaveBeenCalled();
				else expect(messages).not.toContainEqual(expect.objectContaining({ op: 'forget' }));
				expect(local).not.toHaveBeenCalled();
				expect(messages.map((m) => m.t)).not.toContain('request');
				expect(messages.map((m) => m.t)).not.toContain('offer');
			},
		);

		it.each(['retry', 'lost owner'])(
			'keeps a failed sign-out visible after local shutdown (%s)',
			async (mode) => {
				const { resume, store, port, send, messages } = pending();
				const list = store.read(todos);
				const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
				await new Promise<void>((resolve) => postHostTask(resolve));
				await resume(list, () => void store.retire());
				const failure = new Error('sign-out failed');
				const fail = () => {
					throw failure;
				};
				vi.spyOn(port, 'postMessage').mockImplementationOnce(fail).mockImplementationOnce(fail);
				expect(() => send({ t: 'live' })).toThrow(failure);
				expect(store.retired).toBe(true);
				expect(await edit).toBeInstanceOf(DataRetiredError);
				expect(() => store.retire()).toThrow(failure);
				if (mode === 'lost owner') {
					send({ t: 'refused' });
					await expect(store.retire()).rejects.toThrow(/sign.out/);
				} else {
					const signedOut = store.retire();
					expect(store.retire()).toBe(signedOut);
					expect(messages.filter((m) => m.t === 'retire')).toHaveLength(1);
					send({ t: 'retired' });
					await signedOut;
				}
			},
		);

		it('discards a queued write on sign-out after local resume pauses again', async () => {
			const { resume, store, local } = pending();
			const list = store.read(todos);
			const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
			await new Promise<void>((resolve) => postHostTask(resolve));
			await resume(list, () => document.dispatchEvent(new Event('freeze')), true);
			await store.retire();
			expect(await edit).toBeInstanceOf(DataRetiredError);
			expect(local).not.toHaveBeenCalled();
		});

		it('shares the original seed without a later publish or optimistic edit', async () => {
			const { verification, store, port, send, messages, rows } = pending();
			const edit = store.write(setDone, { id: 'a', done: true });
			expect(store.read(todos).getSnapshot().value?.[0]?.done).toBe(true);
			const updated = [{ ...rows[0]!, title: 'Updated' }];
			await store.publish(todos, undefined, updated);
			verification.resolve(port);
			await verification.promise;
			expect(messages.map((m) => m.t)).toEqual(['hello']);
			send({ t: 'live' });
			expect(messages.filter((m) => m.t === 'offer')).toMatchObject([{ value: rows }]);
			send({
				t: 'reply',
				id: messages.find((m) => m.t === 'request')!.id,
				reply: { ok: true, value: undefined },
			});
			await edit;
		});

		it('does not share a local publish in place of an invalidated seed', async () => {
			const { verification, store, port, send, messages, rows } = pending();
			store.invalidate(['todo']);
			store.read(todos);
			await store.publish(todos, undefined, rows);
			verification.resolve(port);
			await verification.promise;
			send({ t: 'live' });
			expect(messages.some((m) => m.t === 'offer')).toBe(false);
		});

		it('still sends a queued write when the port fails to share the seed', async () => {
			const { verification, store, port, send, messages } = pending();
			store.read(todos);
			const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
			verification.resolve(port);
			await verification.promise;
			const failure = new Error('offer failed');
			vi.spyOn(port, 'postMessage').mockImplementationOnce(() => {
				throw failure;
			});
			expect(() => send({ t: 'live' })).toThrow(failure);
			const request = messages.find((message) => message.t === 'request');
			expect(request).toBeDefined();
			send({ t: 'reply', id: request!.id, reply: { ok: true, value: undefined } });
			expect(await edit).toBeUndefined();
		});

		it.each(['subscriber', 'offer'])(
			'keeps the write live when the owner accepts synchronously and the %s throws',
			async (source) => {
				const { verification, store, port, send, messages } = pending();
				const list = store.read(todos);
				const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
				await new Promise<void>((resolve) => postHostTask(resolve));
				const report = vi.fn();
				vi.stubGlobal('reportError', report);
				closers.push(() => vi.unstubAllGlobals());
				const failure = new Error(source);
				const post = vi
					.spyOn(port, 'postMessage')
					.mockImplementationOnce(() => send({ t: 'live' }));
				if (source === 'offer')
					post.mockImplementationOnce(() => {
						throw failure;
					});
				else {
					document.dispatchEvent(new Event('freeze'));
					closers.push(
						list.subscribe(
							() => {
								if (list.getSnapshot().status === 'ready') throw failure;
							},
							{ fetch: false },
						),
					);
					document.dispatchEvent(new Event('resume'));
				}
				verification.resolve(port);
				await new Promise<void>((resolve) => postHostTask(resolve));
				expect(report).toHaveBeenCalledWith(failure);
				expect(store.retired).toBe(false);
				const requests = messages.filter((m) => m.t === 'request');
				expect(requests).toHaveLength(1);
				send({ t: 'reply', id: requests[0]!.id, reply: { ok: true, value: undefined } });
				expect(await edit).toBeUndefined();
			},
		);

		it('keeps a function local and still answers other older offers on admission', async () => {
			class Label {
				title = 'Atoll';
			}
			const label = read({
				name: 'label',
				input: schema<string>(() => true),
				output: {
					'~standard': {
						version: 1,
						vendor: 'test',
						validate: (value) => ({ value: value ? new Label() : { text: () => 'Tides' } }),
					},
				},
			});
			const { verification, store, port, send, messages, rows } = pending([...contracts, label]);
			await store.publish(label, 'local', false);
			await store.publish(label, 'shared', true);
			verification.resolve(port);
			await verification.promise;
			for (const input of ['local', 'shared'])
				send({ t: 'offer', name: label.name, input, value: false, at: 0 });
			store.read(todos);
			expect(messages.map((m) => m.t)).toEqual(['hello']);
			send({ t: 'live' });
			expect(messages.filter((m) => m.t === 'offer')).toMatchObject([
				{ input: 'shared', value: { title: 'Atoll' }, validated: false },
				{ name: todos.name, value: rows },
			]);
		});
	});

	describe.each(['direct', 'promised'])('a late connection with a %s port', (mode) => {
		const list = { ...todos, fresh: 60_000 };
		function pair(seeded = false, persist?: PersistOptions) {
			const clock = installTestClock();
			const server = createServer();
			const marker = read({ name: 'marker', output: schema<number>(Number.isInteger) });
			let revision = 0;
			const owner = createDataOwner({
				persist: persist && (() => persist),
				transport: (request, signal) =>
					request.name === marker.name
						? Promise.resolve({ ok: true, value: ++revision })
						: server.transport(request, signal),
			});
			const options = { ...replicaOptions, contracts: [list, setDone, marker] };
			const verified = Promise.withResolvers<OwnerPort>();
			const a = new MessageChannel();
			const b = new MessageChannel();
			const store = createReplica(mode === 'direct' ? a.port2 : verified.promise, {
				...options,
				persist,
				seed: seeded
					? devalue.stringify({ reads: [{ name: list.name, age: 0, value: server.rows }] })
					: undefined,
			});
			owner.connect(b.port1);
			const peer = createReplica(b.port2, options);
			closers.push(() => {
				void store.dispose();
				void peer.dispose();
				for (const channel of [a, b]) {
					channel.port1.close();
					channel.port2.close();
				}
				clock.uninstall();
			});
			const there = peer.read(list);
			const seen = peer.read(marker);
			async function loadPeer() {
				await clock.advance(10);
				await there.refresh();
				expect(there.getSnapshot().value?.[0]?.done).toBe(false);
				await seen.refresh();
			}
			function connect() {
				owner.connect(a.port1);
				verified.resolve(a.port2);
			}
			async function checkEdit() {
				// Wait for each tab to receive all messages before the other tab's marker.
				const sent = store.read(marker);
				await sent.refresh();
				await vi.waitFor(() => expect(seen.getSnapshot().value).toBe(2));
				await seen.refresh();
				await vi.waitFor(() => expect(sent.getSnapshot().value).toBe(3));
				expect(server.log).toEqual(['list', 'setDone true']);
				expect(server.rows[0]!.done).toBe(true);
				expect(there.getSnapshot().value?.[0]?.done).toBe(true);
			}
			return { store, peer, server, clock, loadPeer, connect, checkEdit };
		}

		it('signs out both tabs and clears the cache from a resume notification', async () => {
			const { persist, clear } = signOutCache();
			const { store, peer, loadPeer, connect } = pair(true, persist);
			await loadPeer();
			const here = store.read(list);
			const signedOut = Promise.withResolvers<void>();
			document.dispatchEvent(new Event('freeze'));
			expect(here.getSnapshot().status).toBe('pending');
			closers.push(
				here.subscribe(
					() => {
						if (here.getSnapshot().status === 'ready') signedOut.resolve(store.retire());
					},
					{ fetch: false },
				),
			);
			document.dispatchEvent(new Event('resume'));
			connect();
			await signedOut.promise;
			expect(store.retired).toBe(true);
			await vi.waitFor(() => expect(peer.retired).toBe(true));
			expect(() => peer.write(setDone, { id: 'a', done: true })).toThrow(DataRetiredError);
			await vi.waitFor(() => expect(clear).toHaveBeenCalled());
		});

		it('keeps a confirmed edit when a peer loaded after a local publish', async () => {
			const { store, server, loadPeer, connect, checkEdit } = pair();
			const here = store.read(list);
			closers.push(here.subscribe(() => {}, { fetch: false }));
			await store.publish(list, undefined, structuredClone(server.rows));
			await loadPeer();
			const edit = store.write(setDone, { id: 'a', done: true });
			await new Promise((resolve) => setImmediate(resolve));
			connect();
			await edit;
			await checkEdit();
			expect(here.getSnapshot().value?.[0]?.done).toBe(true);
		});

		it('keeps a peer’s confirmed edit after a seeded tab publishes locally', async () => {
			const { store, peer, server, clock, loadPeer, connect, checkEdit } = pair(true);
			store.read(list);
			await loadPeer();
			await clock.advance(10);
			await store.publish(list, undefined, structuredClone(server.rows));
			await peer.write(setDone, { id: 'a', done: true });
			expect(peer.read(list).getSnapshot().value?.[0]?.done).toBe(true);
			connect();
			await checkEdit();
		});

		it('keeps an edit sent before the writer first reads its older seed', async () => {
			const { store, loadPeer, connect, checkEdit } = pair(true);
			await loadPeer();
			const edit = store.write(setDone, { id: 'a', done: true });
			await new Promise((resolve) => setImmediate(resolve));
			const here = store.read(list);
			expect(here.getSnapshot().value?.[0]?.done).toBe(true);
			connect();
			await edit;
			await checkEdit();
			expect(here.getSnapshot().value?.[0]?.done).toBe(true);
		});
	});

	it('does not count or send a cancelled read waiting for a local owner', async () => {
		const ready = Promise.withResolvers<DataOwner>();
		const transport = vi.fn(createServer().transport);
		const owner = createDataOwner({ transport });
		const events: DataEvent[] = [];
		closers.push(observeData((e) => events.push(e)));
		const store = createReplica(null, { fallbackOwner: () => ready.promise, contracts });
		closers.push(() => void store.dispose());
		const stop = store.read({ ...todos, cancel: true }).subscribe(() => {});
		await new Promise((resolve) => setImmediate(resolve));
		stop();
		ready.resolve(owner);
		await new Promise((resolve) => setImmediate(resolve));
		expect(transport).not.toHaveBeenCalled();
		expect(events).not.toContain('read_dispatched');
	});

	it.each(['store', 'replica without an owner'])(
		'skips a local read replaced before dispatch in a %s',
		async (mode) => {
			const server = createServer();
			const store =
				mode === 'store'
					? createDataStore({ transport: server.transport })
					: createReplica(null, {
							fallbackOwner: () => createDataOwner({ transport: server.transport }),
							contracts,
						});
			const handle = store.read(todos);
			await Promise.all([handle.refresh(), handle.refresh()]);
			expect(server.log).toEqual(['list']);
			expect(handle.getSnapshot().value).toEqual(server.rows);
			await store.dispose();
		},
	);

	it.each(['cold', 'subscribing'])(
		'starts a new request when a %s tab asks for a refresh',
		async (mode) => {
			const server = createServer();
			const release = Promise.withResolvers<void>();
			const transport = vi.fn(server.transport).mockImplementationOnce(async (request, signal) => {
				const reply = await server.transport(request, signal);
				await release.promise;
				return reply;
			});
			const [first, second] = tabs(transport, 2);
			try {
				closers.push(first!.read(todos).subscribe(() => {}));
				await vi.waitFor(() => expect(server.log).toEqual(['list']));
				server.rows[0]!.title = 'Atoll';
				const handle = second!.read(todos);
				if (mode === 'subscribing') closers.push(handle.subscribe(() => {}));
				const refresh = handle.refresh();
				await vi.waitFor(() => expect(handle.getSnapshot().value?.[0]?.title).toBe('Atoll'));
				await refresh;
				expect(server.log).toEqual(['list', 'list']);
			} finally {
				release.resolve();
			}
		},
	);

	it('rechecks a first read joined during validation of an earlier feed edit', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const validating = Promise.withResolvers<void>();
		const validated = Promise.withResolvers<void>();
		const applied = Promise.withResolvers<void>();
		const changes = {
			...todoChanges,
			event: {
				'~standard': {
					...todoChanges.event['~standard'],
					async validate(raw: unknown) {
						validating.resolve();
						await validated.promise;
						return todoChanges.event['~standard'].validate(raw);
					},
				},
			},
			changes(todo: TodoItem) {
				applied.resolve();
				return { put: Todo, value: todo };
			},
		};
		const ready = Promise.withResolvers<(todo: TodoItem) => void>();
		const listener = pubSubListener((_, push) => {
			ready.resolve(push);
			return () => {};
		});
		const [other, peer] = tabs(held.transport, 2, listener);
		closers.push(
			listen(peer!, changes).subscribe(() => {}),
			held.release,
			validated.resolve,
		);
		const push = await ready.promise;
		held.hold();
		const earlier = other!.prefetch(todos, undefined);
		await held.answered;
		const updated = { ...server.rows[0]!, title: 'Later' };
		server.rows[0] = updated;
		push(updated);
		await validating.promise;

		const current = peer!.read({ ...todos, fresh: Infinity });
		const seen: string[] = [];
		closers.push(
			current.subscribe(() => {
				const snapshot = current.getSnapshot();
				if (snapshot.status === 'ready' && !snapshot.stale) seen.push(snapshot.value![0]!.title);
			}),
		);
		// The marker reply confirms that the owner received this subscription.
		await peer!.prefetch(todoPages, { offset: 40 });
		expect(server.log.filter((entry) => entry === 'list')).toHaveLength(1);
		validated.resolve();
		await applied.promise;
		held.release();
		await earlier;
		await vi.waitFor(() =>
			expect(current.getSnapshot()).toMatchObject({
				value: [updated],
				stale: false,
			}),
		);
		expect(seen).not.toContain('Tides');
		expect(server.log.filter((entry) => entry === 'list')).toHaveLength(2);
	});

	it.each(['refresh', 'invalidate'])(
		'keeps a refresh waiting across a later %s',
		async (change) => {
			const server = createServer();
			const first = holdOneReply(server.transport);
			const second = holdOneReply(first.transport);
			const [store] = tabs(second.transport, 1);
			const handle = store!.read({ ...todos, tags: ['list'] });
			await handle.refresh();
			const seen: string[] = [];
			const finished = () => seen.push(handle.getSnapshot().value?.[0]?.title ?? 'pending');
			first.hold();
			const older = handle.refresh().then(finished);
			await first.answered;
			server.rows[0]!.title = 'Atoll';
			second.hold();
			const newer =
				change === 'refresh' ? handle.refresh().then(finished) : store!.invalidate(['list']);
			try {
				await vi.waitFor(() => expect(server.log).toEqual(['list', 'list', 'list']));
				first.release();
				await store!.read(firstTodo).refresh();
				expect(seen).toEqual([]);
			} finally {
				first.release();
				second.release();
			}
			await Promise.all([older, newer]);
			expect(seen).toEqual(change === 'refresh' ? ['Atoll', 'Atoll'] : ['Atoll']);
		},
	);

	it.each(['refresh', 'prefetch'])(
		'pins a refresh requested from a %s notification after its subscriber leaves',
		async (from) => {
			const server = createServer();
			const store = createDataStore({ transport: server.transport });
			closers.push(() => void store.dispose());
			const list = { ...todos, cancel: true, fresh: from === 'refresh' ? Infinity : 0 };
			const handle = store.read(list);
			await handle.refresh();
			server.rows[0]!.done = true;
			let repeated: Promise<void> | undefined;
			const stop = handle.subscribe(() => {
				if (!handle.getSnapshot().refreshing) return;
				repeated = handle.refresh();
				if (from === 'refresh') stop();
			});
			const outer = from === 'refresh' ? handle.refresh() : store.prefetch(list, undefined);
			if (from === 'refresh') expect(repeated).toBe(outer);
			else stop();
			expect(repeated).toBeDefined();
			await Promise.all([outer, repeated]);
			expect(handle.getSnapshot()).toMatchObject({
				value: [{ done: true }],
				refreshing: false,
				stale: from === 'prefetch',
			});
			expect(server.log).toEqual(['list', 'list']);
		},
	);

	it('keeps waiting when a subscriber publishes and prefetches during refresh', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const store = createDataStore({ transport: held.transport });
		const handle = store.read(todos);
		await handle.refresh();
		const stop = handle.subscribe(() => {
			if (!handle.getSnapshot().refreshing) return;
			stop();
			void store.publish(todos, undefined, server.rows);
			void store.prefetch(todos, undefined);
		});
		let first: string | undefined;
		const earlier = handle.refresh().then(() => (first = handle.getSnapshot().value?.[0]?.title));
		held.hold();
		server.rows[0]!.title = 'Newer';
		const later = handle.refresh();
		try {
			await held.answered;
			await landed();
			expect(first).toBeUndefined();
		} finally {
			held.release();
			await Promise.all([earlier, later]);
			await store.dispose();
		}
		expect(first).toBe('Newer');
	});

	it('rechecks a publication invalidated by a feed without joining an older tab’s read', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const [peer, store] = tabs(held.transport, 2);
		const list = read({
			name: todos.name,
			output: todos.output,
			fresh: 60_000,
			entities: (rows) => (rows.length ? Todo.from(rows) : []),
		});
		held.hold();
		const older = peer!.prefetch(list, undefined);
		try {
			await held.answered;
			await store!.publish(list, undefined, []);
			const handle = store!.read(list);
			closers.push(handle.subscribe(() => {}));
			const publishing = store!.publish(list, undefined, server.rows.slice());
			server.rows[0] = { id: 'b', title: 'Waves', done: false };
			receive(store!, [{ remove: Todo, id: 'a' }]);
			await publishing;
			await vi.waitFor(() => expect(handle.getSnapshot().value).toEqual(server.rows));
		} finally {
			held.release();
			await older;
		}
	});

	it('takes later feed events after publishing before refresh dispatch', async () => {
		const server = createServer();
		const [store] = tabs(server.transport, 1, async function* (_, signal) {
			yield { event: { id: 'a', title: 'Later', done: false } };
			if (!signal.aborted) await new Promise((done) => signal.addEventListener('abort', done));
		});
		const list = store!.read(todos);
		await list.refresh();
		const pending = list.refresh();
		await store!.publish(todos, undefined, [{ ...server.rows[0]!, title: 'Published' }]);
		await pending;
		expect(list.getSnapshot().value?.[0]?.title).toBe('Published');
		closers.push(listen(store!, todoChanges).subscribe(() => {}));
		await vi.waitFor(() => expect(list.getSnapshot().value?.[0]?.title).toBe('Later'));
	});

	it.each(['removed', 'renamed', 'first selected'] as const)(
		'rechecks a publication when a feed changes its row in the same clock tick (%s)',
		async (change) => {
			const row = { id: 'a', title: 'Tides', done: false };
			const old = { ...row, title: 'Old' };
			const latest = change === 'renamed' ? [{ ...row, title: 'Renamed' }] : [];
			const validating = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const send = Promise.withResolvers<void>();
			const applied = Promise.withResolvers<void>();
			const list = read({
				name: 'todos.tied',
				fresh: 60_000,
				output: {
					'~standard': {
						version: 1,
						vendor: 'test',
						async validate(value: unknown) {
							const rows = value as TodoItem[];
							if (rows[0]?.title === 'Old') {
								validating.resolve();
								await release.promise;
							}
							return { value: rows };
						},
					},
				},
				entities: (rows) => (rows.length ? Todo.from(rows) : []),
			});
			const changes = feed({
				name: 'todos.tiedChanges',
				event: schema<string>((value) => typeof value === 'string'),
				covers: ['todo'],
				changes(id) {
					applied.resolve();
					return latest.length ? { put: Todo, value: latest[0]! } : { remove: Todo, id };
				},
			});
			const [store] = tabs(
				async () => ({ ok: true, value: latest }),
				1,
				async function* (_, signal) {
					yield {};
					await send.promise;
					yield { event: 'a' };
					if (!signal.aborted) await new Promise((done) => signal.addEventListener('abort', done));
				},
			);
			closers.push(listen(store!, changes).subscribe(() => {}));
			await store!.publish(list, undefined, change === 'first selected' ? [] : [row]);
			const handle = store!.read(list);
			freezeClocks();
			const refresh = handle.refresh();
			const publication = store!.publish(list, undefined, [old]);
			await validating.promise;
			send.resolve();
			await applied.promise;
			release.resolve();
			await Promise.all([refresh, publication]);
			expect(handle.getSnapshot()).toMatchObject({ value: latest, stale: false });
		},
	);

	it('takes a newer frame while a publication replacing a refresh validates', async () => {
		const publishing = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const count = read({
			name: 'count',
			output: {
				'~standard': {
					version: 1,
					vendor: 'test',
					async validate(raw: unknown) {
						if (raw === 2) {
							publishing.resolve();
							await release.promise;
						}
						return { value: Number(raw) };
					},
				},
			},
		});
		const changes = feed({
			name: 'counts',
			event: count.output,
			changes: (value) => ({ read: count, value }),
			covers: [],
		});
		const [store] = tabs(
			async () => ({ ok: true, value: 1 }),
			1,
			async function* (_, signal) {
				yield {};
				await publishing.promise;
				yield { event: 3 };
				if (!signal.aborted) await new Promise((done) => signal.addEventListener('abort', done));
			},
		);
		const handle = store!.read(count);
		closers.push(listen(store!, changes).subscribe(() => {}));
		await handle.refresh();
		const refresh = handle.refresh();
		const publication = store!.publish(count, undefined, 2);
		try {
			await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(3));
		} finally {
			release.resolve();
			await Promise.all([refresh, publication]);
		}
		expect(handle.getSnapshot().value).toBe(3);
	});

	it.each(['publish', 'refresh', 'refusal', 'write'])(
		'keeps a refresh pending until its replacement validates (%s)',
		async (last) => {
			const checked = Promise.withResolvers<void>();
			const output: StandardSchema<unknown, number> = {
				'~standard': {
					vendor: 'test',
					version: 1,
					async validate(raw) {
						if (raw === 3) await checked.promise;
						if (raw === 3 && last === 'refusal') return { issues: [{ message: 'invalid' }] };
						return { value: Number(raw) };
					},
				},
			};
			const count = read({ name: 'count', output });
			let n = 0;
			const held = holdOneReply(async (request) => {
				if (request.kind === 'write') {
					const refreshed = [{ name: count.name, input: undefined, value: 3 }];
					return { ok: true, value: undefined, refreshed };
				}
				return { ok: true, value: ++n };
			});
			const store = createDataStore({ transport: held.transport });
			const handle = store.read(count);
			await handle.refresh();
			held.hold();
			let seen: number | undefined;
			const refresh = handle.refresh().then(() => (seen = handle.getSnapshot().value));
			await held.answered;
			const publication =
				last === 'write'
					? store.write(setAllDone, { done: true })
					: store.publish(count, undefined, ++n);
			const published = last === 'refusal' ? expect(publication).rejects.toThrow() : publication;
			const accepts = last === 'publish' || last === 'write';
			try {
				if (last === 'write') await published;
				if (accepts) held.release();
				await landed();
				expect(seen).toBeUndefined();
				if (last === 'refresh') await handle.refresh();
				else checked.resolve();
				await vi.waitFor(() => expect(seen).toBe(accepts ? 3 : 4));
			} finally {
				checked.resolve();
				held.release();
				await Promise.all([published, refresh]);
				await store.dispose();
			}
		},
	);

	it('does not let an earlier peer write answer a refresh with its old value', async () => {
		const server = createServer();
		const pending = holdOneReply(server.transport);
		const held = holdOneReply(pending.transport);
		const [writer, peer] = tabs(held.transport, 2);
		const handle = peer!.read(todos);
		await observed(writer!.read(todos));
		await peer!.prefetch(todos, undefined);
		pending.hold();
		const edit = writer!.write(setAllDone, { done: true });
		await pending.answered;
		// A round trip ensures the peer has seen the write before it refreshes.
		await peer!.read(firstTodo).refresh();
		server.rows[0]!.title = 'Newer';
		held.hold();
		const refresh = handle.refresh();
		await held.answered;
		pending.release();
		await edit;
		await peer!.read(firstTodo).refresh();
		held.release();
		await refresh;
		expect(handle.getSnapshot().value?.[0]?.title).toBe('Newer');
	});

	it('keeps a later confirmed edit from an owner that does not date its writes', async () => {
		const owner = createDataOwner({ transport: createServer().transport });
		const { port1, port2 } = new MessageChannel();
		owner.connect(port1);
		const store = createReplica(port2, replicaOptions);
		const page = store.read({ ...todoPages, fresh: 60_000 }, undefined);
		const stop = page.subscribe(() => {}, { fetch: false });
		try {
			await page.refresh();
			const raw = { id: 'a', title: 'New' };
			const value = { ...raw, title: 'Confirmed', done: false };
			port1.postMessage({ t: 'write', op: 'edit', name: renameTodo.name, raw });
			port1.postMessage({ t: 'outcome', op: 'edit', reply: { ok: true, value } });
			await vi.waitFor(() =>
				expect(page.getSnapshot()).toMatchObject({ value: [value], stale: false }),
			);
		} finally {
			stop();
			await store.dispose();
			owner.disconnect(port1);
			port1.close();
			port2.close();
		}
	});

	it.each(['announced', 'late', 'without refresh', 'partial edit', 'forgotten list'])(
		'keeps a published row after an earlier peer edit (%s)',
		async (order) => {
			const announced = order === 'announced';
			const server = createServer();
			if (order === 'partial edit') server.rows.push({ id: 'b', title: 'Waves', done: false });
			const held = holdOneReply(server.transport);
			const [writer, peer] = tabs(held.transport, 2);
			const page = peer!.read({ ...todoPages, fresh: Infinity }, undefined);
			const list = peer!.read({ ...todos, fresh: Infinity });
			closers.push(page.subscribe(() => {}, { fetch: false }));
			await page.refresh();
			held.hold();
			const edit = writer!.write(renameTodo, { id: 'a', title: 'Earlier' });
			await held.answered;
			if (announced)
				await vi.waitFor(() => expect(page.getSnapshot().value?.[0]?.title).toBe('Earlier'));
			server.rows[0]!.title = 'Newer';
			const refresh = order === 'without refresh' ? undefined : list.refresh();
			await peer!.publish(todos, undefined, structuredClone(server.rows));
			await refresh;
			if (order === 'partial edit') {
				server.rows[1]!.done = true;
				receive(peer!, [{ put: Todo, value: { ...server.rows[1]! } }]);
			}
			if (order === 'forgotten list') await peer!.forget(todos, undefined);
			if (announced) expect(list.getSnapshot().value?.[0]?.title).toBe('Earlier');
			held.release();
			await edit;
			// A round trip delivers the outcome without selecting the shared row again.
			await peer!.read({ ...firstTodo, entities: undefined }).refresh();
			if (order !== 'forgotten list') expect(list.getSnapshot().value).toEqual(server.rows);
			expect(page.getSnapshot().value).toEqual(server.rows);
		},
	);

	it('keeps a peer edit on screen that reaches the server after a refresh read the list', async () => {
		const server = createServer();
		const sent = Promise.withResolvers<void>();
		const [writer, peer] = tabs(async (request, signal) => {
			if (request.kind === 'write') await sent.promise;
			return server.transport(request, signal);
		}, 2);
		const handle = peer!.read({ ...todos, fresh: Infinity });
		const list = await observed(handle);
		const edit = writer!.write(setDone, { id: 'a', done: true });
		await vi.waitFor(() => expect(done(list)).toBe(true));
		const shown: unknown[] = [];
		closers.push(handle.subscribe(() => shown.push(handle.getSnapshot().value?.[0]?.done)));
		await handle.refresh();
		sent.resolve();
		await edit;
		await landed();
		expect(handle.getSnapshot()).toMatchObject({ refreshing: false, stale: false });
		expect(shown).not.toContain(false);
		expect(server.log).toEqual(['list', 'list', 'setDone true', 'list']);
	});

	it('keeps a peer’s new row in a paused list whose refresh did not have it', async () => {
		const server = createServer();
		const sent = Promise.withResolvers<void>();
		const [writer, peer] = tabs(async (request, signal) => {
			if (request.kind === 'write') await sent.promise;
			return server.transport(request, signal);
		}, 2);
		await observed(writer!.read(todos));
		const list = peer!.read({ ...todos, fresh: Infinity });
		await list.refresh();
		const rows = () => list.getSnapshot().value?.length;
		const shown: unknown[] = [];
		closers.push(list.subscribe(() => shown.push(rows()), { fetch: false }));
		const edit = writer!.write(addTodo, { title: 'Waves' });
		await vi.waitFor(() => expect(rows()).toBe(2));
		await list.refresh();
		shown.length = 0;
		sent.resolve();
		await edit;
		await landed();
		// The reply to the write shows that the refresh missed the row.
		expect(shown).not.toContain(1);
		expect(rows()).toBe(2);
	});

	it.each(['list', 'list and record', 'list edited by a feed', 'list edited after overlap'])(
		'keeps a newer prefetch when a peer write returns an earlier %s',
		async (result) => {
			const server = createServer();
			const overlap = result === 'list edited after overlap';
			const partial = overlap || result === 'list edited by a feed';
			if (partial) server.rows.push({ id: 'b', title: 'Zebra', done: false });
			const held = holdOneReply(async (request, signal) => {
				const reply = await server.transport(request, signal);
				// The same row can be selected more than once, as distinct objects.
				if (partial && request.name === todos.name && reply.ok && Array.isArray(reply.value))
					return { ...reply, value: [...reply.value, { ...reply.value[0] }] };
				return reply;
			});
			const initial = holdOneReply(held.transport);
			const [writer, peer] = tabs(initial.transport, 2);
			const list = { ...todos, tags: ['list'], fresh: Infinity };
			await Promise.all([writer!.prefetch(list, undefined), peer!.prefetch(list, undefined)]);
			const page =
				result !== 'list' ? peer!.read({ ...todoPages, fresh: Infinity }, undefined) : undefined;
			const writerPage = page && writer!.read({ ...todoPages, fresh: Infinity }, undefined);
			if (overlap) initial.hold();
			const loaded = page && Promise.all([page.refresh(), writerPage!.refresh()]);
			if (overlap) await initial.answered;
			else await loaded;
			const stop = writer!.read(list).subscribe(() => {});
			held.hold();
			const edit = page
				? writer!.write(renameTodo, { id: 'a', title: 'Earlier' })
				: writer!.write(setAllDone, { done: false });
			await held.answered;
			stop();
			if (page) server.rows[0]!.title = 'Newer';
			else server.rows[0]!.done = true;
			peer!.invalidate(['list']);
			await peer!.prefetch(list, undefined);
			if (page) {
				await vi.waitFor(() => expect(writer!.dehydrate()).toContain('Newer'));
				if (overlap) {
					initial.release();
					await loaded;
				}
				if (partial) {
					server.rows[1]!.done = true;
					for (const tab of [writer!, peer!])
						receive(tab, [{ put: Todo, value: { ...server.rows[1]! } }]);
				}
				// Only the writer's page still holds the newer row at confirmation.
				await writer!.forget(list, undefined);
			} else expect(peer!.read(list).getSnapshot().value).toEqual(server.rows);
			held.release();
			await edit;
			await peer!.read({ ...firstTodo, entities: undefined }).refresh();
			if (page) {
				expect(page.getSnapshot().value).toEqual(server.rows);
				expect(writerPage!.getSnapshot().value).toEqual(server.rows);
			}
			await peer!.prefetch(list, undefined);
			expect(peer!.read(list).getSnapshot()).toMatchObject({
				value: partial ? [...server.rows, server.rows[0]] : server.rows,
				stale: false,
			});
			if (page) {
				await writer!.write(renameTodo, { id: 'a', title: 'Later' });
				await peer!.read({ ...firstTodo, entities: undefined }).refresh();
				expect(page.getSnapshot().value).toEqual(server.rows);
			}
		},
	);

	it.each(['page', 'list', 'list after publication'])(
		'keeps a newer row after a partial edit reconciles an older joined %s',
		async (older) => {
			const server = createServer();
			server.rows.push({ id: 'b', title: 'Zebra', done: false });
			const read = holdOneReply(server.transport);
			const write = holdOneReply(read.transport);
			const [writer, peer] = tabs(write.transport, 2);
			const page = writer!.read(todoPages, { limit: 2 });
			if (older !== 'page') await page.refresh();
			read.hold();
			const earlier =
				older === 'page'
					? peer!.read(todoPages, { limit: 2 }).refresh()
					: peer!.prefetch(todos, undefined);
			await read.answered;
			write.hold();
			const rename = writer!.write(renameTodo, { id: 'a', title: 'Earlier' });
			await write.answered;
			server.rows[0]!.title = 'Newer';
			let joined;
			if (older === 'page') {
				const refresh = writer!.read(todos).refresh();
				await writer!.publish(todos, undefined, structuredClone(server.rows));
				await refresh;
				joined = writer!.prefetch(todoPages, { limit: 2 });
				await writer!.read({ ...firstTodo, entities: undefined }).refresh();
			} else {
				const refresh = writer!.read(firstTodo).refresh();
				if (older === 'list after publication')
					await writer!.publish(firstTodo, undefined, { todo: { ...server.rows[0]! } });
				await refresh;
				joined = writer!.prefetch(todos, undefined);
				await writer!.read(todoPages, { offset: 40 }).refresh();
			}
			read.release();
			await Promise.all([earlier, joined]);
			if (older !== 'page') await writer!.forget(firstTodo, undefined);
			receive(writer!, [{ put: Todo, value: { ...server.rows[1]!, done: true } }]);
			await writer!.forget(todos, undefined);
			write.release();
			await rename;
			expect(page.getSnapshot().value?.[0]?.title).toBe('Newer');
		},
	);

	it('keeps a rename when its tab joins a peer request that started before the write', async () => {
		const server = createServer();
		const read = holdOneReply(server.transport);
		const write = holdOneReply(read.transport);
		const [writer, peer] = tabs(write.transport, 2);
		const page = writer!.read({ ...todoPages, fresh: Infinity }, undefined);
		await page.refresh();
		read.hold();
		const earlier = peer!.prefetch(todos, undefined);
		await read.answered;
		write.hold();
		const rename = writer!.write(renameTodo, { id: 'a', title: 'Later' });
		await write.answered;
		const joined = writer!.prefetch(todos, undefined);
		await writer!.read({ ...firstTodo, entities: undefined }).refresh();
		read.release();
		await Promise.all([earlier, joined]);
		expect(writer!.dehydrate()).toContain('Tides');
		write.release();
		await rename;
		expect(page.getSnapshot()).toMatchObject({ value: server.rows, stale: false });
		expect(writer!.read(todos).getSnapshot().value).toEqual(server.rows);
	});

	it('takes a later peer edit after a publication replaces a refresh', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const [writer, peer] = tabs(held.transport, 2);
		const page = peer!.read(todoPages, undefined);
		closers.push(page.subscribe(() => {}, { fetch: false }));
		await page.refresh();
		held.hold();
		const pending = peer!.read(todos).refresh();
		try {
			await held.answered;
			await peer!.publish(todos, undefined, [{ ...server.rows[0]! }]);
			await pending;
		} finally {
			held.release();
		}
		await writer!.write(renameTodo, { id: 'a', title: 'Later' });
		await landed();
		expect(page.getSnapshot().value).toEqual(server.rows);
	});

	it('keeps an earlier page populated when a refreshed list selects its rows', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const store = createDataStore({ transport: held.transport });
		try {
			held.hold();
			const prefetch = store.prefetch(todoPages, undefined);
			await held.answered;
			server.rows[0]!.title = 'Fresh';
			await store.read(todos).refresh();
			held.release();
			await prefetch;
			expect(store.read(todoPages, undefined).getSnapshot().value).toMatchObject([{ id: 'a' }]);
			expect(store.read(todos).getSnapshot().value).toEqual(server.rows);
		} finally {
			held.release();
			await store.dispose();
		}
	});

	it.each(['first', 'offset'])(
		'keeps earlier rows when a refreshed offset page is empty (%s held)',
		async (page) => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			const first = store.read(todoPages, undefined);
			const tail = store.read(todoPages, { offset: 40 });
			try {
				held.hold();
				const earlier = page === 'first' ? store.prefetch(todoPages, undefined) : tail.refresh();
				await held.answered;
				await (page === 'first' ? tail : first).refresh();
				held.release();
				await earlier;
				expect(first.getSnapshot().value).toEqual(server.rows);
				expect(tail.getSnapshot().value).toEqual([]);
				expect(server.log).toHaveLength(2);
			} finally {
				held.release();
				await store.dispose();
			}
		},
	);

	it('keeps a row removed by refresh out of an earlier local page', async () => {
		const server = createServer();
		const old = holdOneReply(server.transport);
		const fresh = holdOneReply(old.transport);
		const store = createDataStore({ transport: fresh.transport });
		const page = store.read(todoPages, undefined);
		try {
			old.hold();
			const prefetch = store.prefetch(todoPages, { limit: 1 });
			await old.answered;
			server.rows.length = 0;
			fresh.hold();
			const refresh = page.refresh();
			await fresh.answered;
			fresh.release();
			old.release();
			await refresh;
			expect(page.getSnapshot().value).toEqual([]);
			await prefetch;
			expect(page.getSnapshot().value).toEqual([]);
		} finally {
			old.release();
			fresh.release();
			await store.dispose();
		}
	});

	it.each(['peer list', 'joined list', 'joined page', 'empty page'])(
		'keeps refreshed records when an older %s arrives',
		async (source) => {
			const server = createServer();
			const row = server.rows[0]!;
			const empty = source === 'empty page';
			const joinedPage = source === 'joined page';
			const joins = joinedPage || source === 'joined list';
			if (empty) server.rows.length = 0;
			const held = holdOneReply(server.transport);
			const [other, peer] = tabs(held.transport, 2);
			const older = (store: DataStore) =>
				empty || joinedPage ? store.read(todoPages, { limit: 1 }) : store.read(todos);
			const current = joinedPage ? peer!.read(todos) : peer!.read(todoPages, undefined);
			if (!joins) await older(peer!).refresh();
			await current.refresh();
			held.hold();
			const earlier = older(other!).refresh();
			let joined;
			try {
				await held.answered;
				row.title = 'Later';
				if (empty) server.rows.push(row);
				await current.refresh();
				if (joins) {
					joined = joinedPage
						? peer!.prefetch(todoPages, { limit: 1 })
						: peer!.prefetch(todos, undefined);
					// The owner has received the prefetch when this port's next read answers.
					await peer!.read(read({ name: firstTodo.name, output: firstTodo.output })).refresh();
				}
			} finally {
				held.release();
			}
			await Promise.all([earlier, joined]);
			await landed();
			expect(current.getSnapshot().value).toEqual(server.rows);
			if (joinedPage) expect(older(peer!).getSnapshot().value).toMatchObject([{ id: row.id }]);
			else expect(older(peer!).getSnapshot().value).toEqual(server.rows);
		},
	);

	it('keeps a feed replacement when a replica joins an older read of the same row', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const [other, peer] = tabs(held.transport, 2);
		await peer!.prefetch(todoPages, undefined);
		held.hold();
		const earlier = other!.prefetch(todos, undefined);
		const detail = peer!.read(firstTodo);
		const todo = { ...server.rows[0]!, title: 'Later' };
		let joined;
		try {
			await held.answered;
			const refresh = detail.refresh();
			receive(peer!, [{ read: firstTodo, value: { todo } }]);
			await refresh;
			joined = peer!.prefetch(todos, undefined);
			await landed();
		} finally {
			held.release();
		}
		await Promise.all([earlier, joined]);
		expect(server.log.filter((entry) => entry === 'list')).toHaveLength(1);
		expect(detail.getSnapshot().value).toEqual({ todo });
		expect(peer!.read(todoPages, undefined).getSnapshot().value).toEqual([todo]);
	});

	it.each([
		['before', 'older'],
		['before', 'newer'],
		['during', 'older'],
		['during', 'newer'],
		['early join', 'older'],
		['early join', 'newer'],
		['detail', 'older'],
		['offline', 'older'],
		['deletion', 'older'],
		['deletion', 'newer'],
		['restored', 'older'],
		['restored', 'newer'],
	])('orders shared pages across feed validation (%s, %s reply first)', async (when, first) => {
		const server = createServer();
		const page = holdOneReply(server.transport);
		const second = holdOneReply(page.transport);
		const offline = when === 'offline';
		const list = holdOneReply((request, signal) =>
			offline && request.name === todos.name
				? Promise.resolve<DataReply>({ ok: false, code: 'offline' })
				: second.transport(request, signal),
		);
		const validating = Promise.withResolvers<void>();
		const validated = Promise.withResolvers<void>();
		const changes = feed({
			name: 'lists',
			event: {
				'~standard': {
					...todos.output['~standard'],
					async validate(raw: unknown) {
						validating.resolve();
						await validated.promise;
						return todos.output['~standard'].validate(raw);
					},
				},
			},
			covers: [],
			changes: (value) => ({ read: todos, value }),
		});
		const ready = Promise.withResolvers<(rows: TodoItem[]) => void>();
		const listener = pubSubListener((_, push) => {
			ready.resolve(push);
			return () => {};
		});
		const [other, peer] = tabs(list.transport, 2, listener, undefined, undefined, [
			todos,
			todoPages,
			changes,
		]);
		const current = peer!.read({ ...todos, fresh: Infinity });
		closers.push(
			listen(peer!, changes).subscribe(() => {}),
			page.release,
			second.release,
			list.release,
			validated.resolve,
		);
		const push = await ready.promise;
		const restored = when === 'restored';
		const during = when !== 'before' && !restored;
		page.hold();
		const earlier = other!.prefetch(todoPages, undefined);
		await page.answered;
		const update = [{ ...server.rows[0]!, title: 'Feed' }];
		if (offline) {
			push(update);
			await validating.promise;
		}
		list.hold();
		const refresh = current.refresh();
		await list.answered;
		if (during && !offline) {
			push(update);
			await validating.promise;
		}
		server.rows[0]!.title = during ? 'Newest' : 'Feed';
		if (offline || when === 'detail') {
			const detail = offline ? null : peer!.read({ ...firstTodo, fresh: Infinity });
			if (detail) await detail.refresh();
			validated.resolve();
			if (offline) {
				// Let the frame reach the replica before the refresh fails.
				await peer!.prefetch(todoPages, { offset: 60 });
				list.release();
			}
			await refresh;
			const joined = peer!.prefetch(todoPages, undefined);
			await peer!.prefetch(todoPages, { offset: 40 });
			page.release();
			await Promise.all([earlier, joined]);
			if (detail) {
				expect(detail.getSnapshot()).toMatchObject({
					value: { todo: server.rows[0] },
					stale: false,
				});
			} else {
				expect(current.getSnapshot()).toMatchObject({
					value: update,
					stale: true,
					error: { code: 'offline' },
				});
			}
			const rows = peer!.read(todoPages, undefined).getSnapshot().value;
			expect(rows).toEqual(offline ? update : server.rows);
			return;
		}
		const deleted = when === 'deletion';
		if (deleted || restored) server.rows.length = 0;
		second.hold();
		const later = other!.prefetch(todoPages, { limit: 1 });
		await second.answered;
		if (restored) server.rows.push(...update);
		if (!during) push(update);
		if (when !== 'early join' && !deleted) {
			validated.resolve();
			await refresh;
		}
		const joined = peer!.prefetch(todoPages, undefined);
		const joinedSecond = peer!.prefetch(todoPages, { limit: 1 });
		// This port's next reply confirms the owner received both prefetches.
		await peer!.prefetch(todoPages, { offset: 40 });
		validated.resolve();
		await refresh;
		expect(current.getSnapshot().value).toEqual(update);
		if (first === 'older') {
			page.release();
			await joined;
			expect(current.getSnapshot().value).toEqual(update);
			expect(peer!.read(todoPages, undefined).getSnapshot().value).toEqual(update);
			second.release();
		} else {
			second.release();
			await joinedSecond;
			page.release();
		}
		await Promise.all([earlier, later, joined, joinedSecond]);
		if (!deleted) expect(current.getSnapshot()).toMatchObject({ value: server.rows, stale: false });
		expect(peer!.read(todoPages, undefined).getSnapshot().value).toEqual(server.rows);
		expect(peer!.read(todoPages, { limit: 1 }).getSnapshot().value).toEqual(server.rows);
		expect(server.log.filter((item) => item === 'page 0')).toHaveLength(2);
	});

	it('keeps a refresh current when its publication validates across an older joined page', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const [other, peer] = tabs(held.transport, 2);
		const release = Promise.withResolvers<void>();
		const list = {
			...todos,
			output: {
				'~standard': {
					...todos.output['~standard'],
					async validate(value: unknown) {
						await release.promise;
						return todos.output['~standard'].validate(value);
					},
				},
			},
		};
		const current = peer!.read(list);
		held.hold();
		const earlier = other!.read(todoPages, undefined).refresh();
		try {
			await held.answered;
			server.rows[0]!.title = 'New';
			const refresh = current.refresh();
			const publication = peer!.publish(list, undefined, [{ ...server.rows[0]! }]);
			const joined = peer!.prefetch(todoPages, undefined);
			await peer!.read(read({ name: firstTodo.name, output: firstTodo.output })).refresh();
			held.release();
			await Promise.all([earlier, joined]);
			release.resolve();
			await refresh;
			expect(current.getSnapshot().value).toEqual(server.rows);
			await publication;
		} finally {
			held.release();
			release.resolve();
		}
	});

	it.each([false, true])(
		'keeps the latest title when two tabs rename a row in reverse reply order (bundled list: %s)',
		async (bundled) => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const [first, second] = tabs(held.transport, 2);
			const page = second!.read({ ...todoPages, fresh: Infinity }, undefined);
			closers.push(
				page.subscribe(() => {}, { fetch: false }),
				held.release,
			);
			await page.refresh();
			const stop = bundled ? second!.read(todos).subscribe(() => {}) : undefined;
			if (bundled) await second!.prefetch(todos, undefined);
			held.hold();
			const earlier = first!.write(renameTodo, { id: 'a', title: 'Older' });
			await held.answered;
			await second!.write(renameTodo, { id: 'a', title: 'New' });
			stop?.();
			held.release();
			await earlier;
			// Wait for the second tab to hear the outcome.
			await second!.prefetch(todoPages, { offset: 40 });
			expect(page.getSnapshot().value).toEqual(server.rows);
		},
	);

	it('keeps a view refreshed after a write the peer announced late', async () => {
		const server = createServer();
		const write = holdOneReply(server.transport);
		const read = holdOneReply(write.transport);
		const [writer, peer] = tabs(read.transport, 2);
		const page = peer!.read(todoPages, undefined);
		await page.refresh();
		write.hold();
		const edit = writer!.write(renameTodo, { id: 'a', title: 'Earlier' });
		await write.answered;
		// Start the refresh before the peer's next turn delivers the write.
		server.rows[0]!.title = 'Newer';
		read.hold();
		const refresh = page.refresh();
		await read.answered;
		write.release();
		await edit;
		await landed();
		read.release();
		await refresh;
		expect(page.getSnapshot().value).toEqual(server.rows);
	});

	it('joins a replacement when an abort listener refreshes synchronously', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		let nested: Promise<void> | undefined;
		const store = createDataStore({
			transport(request, signal) {
				signal.addEventListener('abort', () => (nested = handle.refresh()));
				return held.transport(request, signal);
			},
		});
		const handle = store.read(todos);
		held.hold();
		const first = handle.refresh();
		try {
			await held.answered;
			server.rows[0]!.title = 'Atoll';
			const next = handle.refresh();
			expect(nested).toBe(next);
			await Promise.all([first, next, nested]);
			expect(handle.getSnapshot().value?.[0]?.title).toBe('Atoll');
			expect(server.log).toEqual(['list', 'list']);
		} finally {
			held.release();
			await store.dispose();
		}
	});

	it.each(['write', 'simultaneous write', 'write to row b', 'full value', 'concurrent refresh'])(
		'keeps a view and list current when a %s overlaps a refresh',
		async (change) => {
			const server = createServer();
			const other = change === 'write to row b';
			if (other) server.rows.push({ id: 'b', title: 'X', done: false });
			const write = holdOneReply(server.transport);
			const read = holdOneReply(write.transport);
			const store = createDataStore({ transport: read.transport });
			const list = store.read(todos);
			const page = store.read(todoPages, undefined);
			const stop = list.subscribe(() => {});
			const leave = page.subscribe(() => {});
			try {
				await Promise.all([store.prefetch(todos, undefined), store.prefetch(todoPages, undefined)]);
				let edit;
				if (change === 'write' || change === 'simultaneous write' || other) {
					write.hold();
					edit = store.write(
						renameTodo,
						other ? { id: 'b', title: 'Y' } : { id: 'a', title: 'Earlier' },
					);
					await write.answered;
				}
				server.rows[0]!.title = 'Newer';
				read.hold();
				const refresh = page.refresh();
				await read.answered;
				if (change === 'write') {
					write.release();
					await edit;
				} else if (other) {
					// The write returned an older list. Let its validation overlap the page reply.
					write.release();
					for (let i = 0; i < 3; i++) await Promise.resolve();
				} else if (change === 'simultaneous write') {
					read.release();
					write.release();
				} else if (change === 'concurrent refresh') await list.refresh();
				else receive(store, [{ read: todos, value: [{ ...server.rows[0]!, title: 'Earlier' }] }]);
				read.release();
				await refresh;
				expect(page.getSnapshot().value).toEqual(server.rows);
				if (change === 'concurrent refresh') expect(server.log).toHaveLength(4);
			} finally {
				write.release();
				read.release();
				stop();
				leave();
				await store.dispose();
			}
		},
	);

	it.each([false, true])('scopes an earlier patch to unrefreshed reads (done %s)', async (done) => {
		const server = createServer();
		const edit = holdOneReply(server.transport);
		const fresh = holdOneReply(edit.transport);
		const store = createDataStore({ transport: fresh.transport });
		const list = store.read(todos);
		const detail = store.read(firstTodo);
		const stop = detail.subscribe(() => {}, { fetch: false });
		try {
			await list.refresh();
			await store.prefetch(firstTodo, undefined);
			edit.hold();
			const pending = store.write(setDone, { id: 'a', done: true });
			await edit.answered;
			server.rows[0]!.done = done;
			fresh.hold();
			const refresh = list.refresh();
			await fresh.answered;
			fresh.release();
			await Promise.resolve();
			edit.release();
			await refresh;
			expect(list.getSnapshot().value).toEqual(server.rows);
			await pending;
			if (done) expect(detail.getSnapshot().value?.todo.done).toBe(true);
		} finally {
			stop();
			fresh.release();
			edit.release();
			await store.dispose();
		}
	});

	it('waits for a live reply when the server listener already read an earlier frame', async () => {
		const count = read({ name: 'count', output: schema<number>(Number.isInteger) });
		const events = feed({
			name: 'counts',
			event: count.output,
			covers: [],
			changes: (value) => ({ read: count, value }),
		});
		const delivered = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<IteratorResult<string>>();
		const store = createDataStore({
			transport: async () => ({ ok: true, value: 2 }),
			listen: serverListener(() => ({
				[Symbol.asyncIterator]() {
					let sent = false;
					return {
						async next(): Promise<IteratorResult<string>> {
							if (sent) return closed.promise;
							sent = true;
							return {
								done: false,
								get value() {
									delivered.resolve();
									return devalue.stringify({ event: 1 });
								},
							};
						},
					};
				},
			})),
		});
		const handle = store.read(count);
		const stop = listen(store, events).subscribe(() => {});
		try {
			await delivered.promise;
			await handle.refresh();
			expect(handle.getSnapshot().value).toBe(2);
		} finally {
			stop();
			closed.resolve({ done: true, value: undefined });
			await store.dispose();
		}
	});

	it.each(
		['list', 'put', 'remove', 'list during refresh']
			.flatMap((change) =>
				['success', 'failure', 'late failure', 'replacement', 'retry', 'after receive'].map(
					(reply) => [change, reply],
				),
			)
			.concat([
				['owner', 'success'],
				['pushed', 'success'],
				['pushed', 'after success'],
				['mixed', 'matching success'],
				['mixed', 'after success'],
				['put', 'omitted success'],
				['put', 'removed success'],
				['remove', 'omitted success'],
				['remove', 'omitted after success'],
				['put', 'shared failure'],
				['edited put', 'updates after failure'],
				['edited put', 'saved two rows'],
				['replica', 'failure'],
				['replica batch', 'success'],
				['edited rows', 'failure'],
				['edited rows', 'failed before edit'],
				['edited put', 'failure'],
				['edited remove', 'failure'],
				['edited put', 'failed before edit'],
				['edited remove', 'failed before edit'],
			]),
	)(
		'keeps a stream update received during refresh when an earlier feed validates last (%s, %s)',
		async (change, reply) => {
			const edited = change.startsWith('edited');
			const replica = change.startsWith('replica');
			const omitted = reply.startsWith('omitted');
			const removed = reply === 'removed success';
			const disputed = reply === 'omitted after success';
			const list = { ...todos, fresh: Infinity };
			const afterFailure = reply === 'updates after failure';
			const compatible = afterFailure || reply === 'saved two rows';
			const separate = change === 'edited rows' || compatible;
			const crossed = edited && !separate ? Promise.withResolvers<void>() : null;
			const before = { id: separate ? 'b' : 'a', title: 'Before', done: false };
			const after = { ...before, id: 'a', title: 'After' };
			const validating = Promise.withResolvers<void>();
			const settled = Promise.withResolvers<void>();
			let updated = Promise.withResolvers<void>();
			const seeded = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const applied = Promise.withResolvers<void>();
			const closed = Promise.withResolvers<void>();
			const offline = !reply.endsWith('success');
			let live = disputed
				? [{ ...before, title: 'Initial' }]
				: omitted || removed || change === 'remove'
					? []
					: [change === 'mixed' ? after : before];
			const held = holdOneReply(async ({ name }) =>
				name === todoPages.name
					? { ok: true, value: [{ ...before, title: 'Initial' }] }
					: offline
						? { ok: false, code: 'offline' }
						: { ok: true, value: live },
			);
			let revalidate = false;
			const events = feed({
				name: 'rows',
				params: schema<string>((value) => typeof value === 'string'),
				covers: [],
				event: {
					'~standard': {
						...Todo.one['~standard'],
						async validate(value: unknown) {
							const result = await Todo.one['~standard'].validate(value);
							if (result.issues) return result;
							const first = result.value.title === before.title;
							// A class instance forces replica validation. Cross the
							// delivery order of two streams on opposite sides of the port.
							if (!revalidate && (first ? crossed : replica)) {
								revalidate = true;
								class Row {}
								return { value: Object.assign(new Row(), result.value) };
							}
							if (crossed && result.value.title === 'Initial') {
								crossed.resolve();
								await validating.promise;
							} else if (first) {
								validating.resolve();
								await release.promise;
							} else if (reply.endsWith('after success')) {
								seeded.resolve();
								await settled.promise;
							} else if (replica) {
								release.resolve();
								await applied.promise;
							}
							return result;
						},
					},
				},
				changes(value) {
					if (value.title === after.title) {
						updated.resolve();
						if (removed)
							return [
								{ read: list, value: [value] },
								{ remove: Todo, id: value.id },
							];
						if (omitted) return { read: list, value: [] };
						if (separate || change === 'edited put') return { put: Todo, value };
						if (change === 'edited remove') return { remove: Todo, id: value.id };
					} else if (value.title === before.title) {
						applied.resolve();
						if (change === 'replica batch')
							return [
								{ read: list, value: [value, { ...value, id: 'x' }] },
								{ remove: Todo, id: 'x' },
							];
						if (compatible) return { read: list, value: [after, before] };
						if (separate || change === 'put') return { put: Todo, value };
						if (change === 'remove') return { remove: Todo, id: value.id };
					}
					if (value.title === 'Initial') {
						seeded.resolve();
						if (compatible) return { read: list, value: [{ ...value, id: 'a' }] };
					}
					return { read: list, value: separate ? [{ ...value, id: 'a' }, value] : [value] };
				},
			});
			const initial = holdOneReply(held.transport);
			const shared = edited || change === 'owner' || replica;
			const both = change === 'owner' ? Promise.withResolvers<void>() : null;
			const pushed = pubSubListener(
				(topic, deliver) => {
					deliver(topic === 'first' ? before : after);
					return () => {};
				},
				{ topic: (request) => String(request.params) },
			);
			const pulled = serverListener(async function* (request) {
				const params = devalue.parse(request).params;
				if (edited && params === 'initial') {
					yield devalue.stringify({ event: { ...before, title: 'Initial' } });
					await closed.promise;
					return;
				}
				const first = params === 'first';
				if (both) {
					if (first) await both.promise;
					else {
						both.resolve();
						await validating.promise;
					}
				}
				yield devalue.stringify({ event: first ? before : after });
				await closed.promise;
			});
			const listener: Listener = (request, signal) => {
				const push =
					change === 'pushed' || ((change === 'mixed' || omitted) && request.params === 'first');
				return (push ? pushed : pulled)(request, signal);
			};
			const options = { transport: initial.transport, listen: listener };
			let store: DataStore;
			if (shared) {
				const contracts = [list, events];
				const owner = createDataOwner({ ...options, contracts });
				const { port1, port2 } = new MessageChannel();
				owner.connect(port1);
				closers.push(() => (owner.disconnect(port1), port1.close(), port2.close()));
				store = createReplica(port2, { contracts });
			} else store = createDataStore(options);
			const handle = store.read(list);
			const page =
				omitted || removed || reply === 'shared failure'
					? store.read({ ...todoPages, fresh: Infinity })
					: undefined;
			try {
				if (page) {
					await page.refresh();
					await store.publish(list, undefined, page.getSnapshot().value!);
				}
				if (reply === 'after receive') {
					initial.hold();
					const refresh = handle.refresh();
					await initial.answered;
					closers.push(listen(store, events, 'initial').subscribe(() => {}));
					await updated.promise;
					receive(store, [{ read: list, value: [before] }]);
					await refresh;
					updated = Promise.withResolvers<void>();
				}
				held.hold();
				let pending =
					shared ||
					omitted ||
					change === 'mixed' ||
					change === 'pushed' ||
					change === 'list during refresh'
						? handle.refresh()
						: undefined;
				if (pending) await held.answered;
				if (afterFailure) {
					held.release();
					await pending;
				}
				if (edited) {
					closers.push(listen(store, events, 'initial').subscribe(() => {}));
					await (crossed ?? seeded).promise;
				}
				closers.push(listen(store, events, 'first').subscribe(() => {}));
				if (both) closers.push(listen(store, events, 'second').subscribe(() => {}));
				await validating.promise;
				if (crossed) await seeded.promise;
				pending ??= handle.refresh();
				if (reply === 'late failure') void handle.refresh();
				await held.answered;
				live = omitted || removed ? [] : [after];
				if (reply === 'failed before edit') {
					held.release();
					await pending;
				}
				if (!both) closers.push(listen(store, events, 'second').subscribe(() => {}));
				if (reply.endsWith('after success')) {
					await seeded.promise;
					held.release();
					await pending;
					settled.resolve();
				}
				await updated.promise;
				if (reply === 'replacement') void handle.refresh();
				if (
					reply === 'late failure' ||
					reply === 'retry' ||
					reply === 'after receive' ||
					reply === 'matching success'
				) {
					held.release();
					await pending;
					if (reply === 'retry') await handle.refresh();
				}
				release.resolve();
				await applied.promise;
				held.release();
				await pending;
				if (page)
					expect(page.getSnapshot()).toMatchObject({
						value: removed || change === 'remove' ? [] : [omitted ? before : after],
						stale: false,
					});
				if (disputed) {
					expect(handle.getSnapshot()).toMatchObject({ stale: true });
					return;
				}
				expect(handle.getSnapshot()).toMatchObject({
					value: separate
						? [after, before]
						: omitted || removed || change === 'edited remove'
							? []
							: [after],
					stale: offline && !afterFailure,
					error: offline && !afterFailure ? { code: 'offline' } : undefined,
				});
			} finally {
				settled.resolve();
				release.resolve();
				initial.release();
				held.release();
				closed.resolve();
				await store.dispose();
			}
		},
	);

	const queuedEvents = [
		'stream',
		'live stream',
		'busy stream',
		'adopted stream',
		'adopted publish stream',
		'recheck stream',
		'late recheck stream',
		'buffered recheck stream',
		'late buffered recheck stream',
		'replaced buffered recheck stream',
		'late replaced buffered recheck stream',
		'late before retry buffered recheck stream',
		'late during retry buffered recheck stream',
		'late after retry buffered recheck stream',
		'owner stream',
		'owner tied recheck stream',
		'owner delayed stream',
		'owner delayed receive stream',
		'owner delayed failure stream',
		'publish stream',
		'local',
		'owner',
		'fenced owner',
		'fenced local',
		'receive',
		'failure',
		'retry failure',
		'publish failure',
		'late failure',
		'queued failure',
	];
	it.each(queuedEvents)(
		'keeps queued feed events from answering a refresh or replacing newer values (%s)',
		async (mode) => {
			const recheck = mode.endsWith('recheck stream');
			if (mode === 'owner tied recheck stream') {
				freezeClocks();
			}
			const rechecking = Promise.withResolvers<void>();
			const second = Promise.withResolvers<void>();
			const pulled = Promise.withResolvers<void>();
			let pending: Promise<void>;
			let retry: Promise<void> | undefined;
			const validating = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let applied = Promise.withResolvers<void>();
			const subscribed = Promise.withResolvers<(event: unknown) => void>();
			const output = schema<number>(Number.isInteger);
			const count = read({
				name: 'count',
				fresh: Infinity,
				...(mode.startsWith('adopted') && {
					entities(value: number) {
						// Replace the request as soon as its reply enters the store.
						if (value === 3)
							queueMicrotask(() => {
								retry = handle.refresh();
							});
						return [];
					},
				}),
				output: {
					'~standard': {
						...output['~standard'],
						async validate(value: unknown) {
							if (Number.isNaN(value) || value === 3) await applied.promise;
							return output['~standard'].validate(value);
						},
					},
				},
			});
			const counts = feed({
				name: 'counts',
				event: {
					'~standard': {
						version: 1,
						vendor: 'test',
						async validate(value: unknown) {
							if (value === 0) {
								validating.resolve();
								await release.promise;
							} else if (value === -1) {
								// Keep the second update buffered until the recheck starts.
								held.release();
								await rechecking.promise;
							} else if (recheck && value === 2) {
								pulled.resolve();
								held.release();
								await (mode.startsWith('late') ? pending : rechecking.promise);
								if (mode.includes('during retry')) retry = handle.refresh();
								if (mode.includes('after retry')) await handle.refresh();
							} else if (mode.startsWith('owner delayed')) {
								if (mode === 'owner delayed receive stream')
									receive(store, [{ read: count, value: 3 }]);
								held.release();
								await pending;
							}
							return { value: Number(value) };
						},
					},
				},
				covers: [],
				changes(value) {
					if (value <= 0) return [];
					if (value === 2) second.resolve();
					applied.resolve();
					return { read: count, value };
				},
			});
			const confirmed = recheck || mode.startsWith('adopted');
			let live = confirmed ? 3 : 2;
			let offline = false;
			const held = holdOneReply(async () => {
				const value = live;
				if (recheck && offline) {
					rechecking.resolve();
					await (mode.startsWith('late') && !retry ? pulled.promise : second.promise);
				}
				if (mode === 'busy stream' && value === 3) {
					// Another event disagrees with the recheck before it can finish.
					const deliver = await subscribed.promise;
					applied = Promise.withResolvers<void>();
					deliver(++live);
					await applied.promise;
				}
				return offline ? { ok: false, code: 'offline' } : { ok: true, value };
			});
			const options = {
				contracts: [count, counts],
				transport: held.transport,
				listen: mode.endsWith('stream')
					? serverListener(
							(_, options) =>
								new ReadableStream<string>({
									start(controller) {
										subscribed.resolve((event) => controller.enqueue(devalue.stringify({ event })));
										options!.signal!.addEventListener('abort', () => controller.close());
									},
								}),
						)
					: pubSubListener((_, deliver) => {
							subscribed.resolve(deliver);
							return () => {};
						}),
			};
			let store: DataStore;
			const fenced = mode.startsWith('fenced');
			if (mode.startsWith('owner') || mode === 'receive' || fenced) {
				const owner = createDataOwner(
					fenced
						? { ...options, fence: 'explicit', fenceStorage: createMemoryFenceStorage() }
						: options,
				);
				if (fenced) await owner.activate('alice');
				const { port1, port2 } = new MessageChannel();
				if (mode !== 'fenced local') owner.connect(port1);
				closers.push(() => (owner.disconnect(port1), port1.close(), port2.close()));
				store = createReplica(mode === 'fenced local' ? null : port2, {
					contracts: options.contracts,
					account: fenced ? 'alice' : undefined,
					fallbackOwner: () => owner,
				});
			} else store = createDataStore(options);
			const handle = store.read(count);
			const stop = listen(store, counts).subscribe(() => {});
			try {
				const deliver = await subscribed.promise;
				deliver(0);
				await validating.promise;
				if (mode !== 'live stream') deliver(1);
				if (mode.includes('buffered')) deliver(-1);
				if (recheck || mode === 'queued failure') deliver(2);
				if (mode === 'late failure') await handle.refresh();
				offline = mode.includes('failure');
				held.hold();
				pending = handle.refresh();
				if (mode === 'receive') {
					receive(store, [{ read: count, value: 3 }]);
					await pending;
				} else await held.answered;
				if (confirmed) offline = true;
				if (mode === 'live stream' || mode === 'busy stream') live = 3;
				if (mode === 'live stream') deliver(live);
				const publication =
					mode === 'publish failure'
						? expect(store.publish(count, undefined, NaN)).rejects.toThrow()
						: mode.endsWith('publish stream')
							? store.publish(count, undefined, 3)
							: undefined;
				if (mode === 'queued failure') {
					held.release();
					await pending;
				}
				release.resolve();
				await applied.promise;
				if (mode === 'retry failure') await handle.refresh();
				if (mode.includes('replaced')) {
					await (mode.startsWith('late') ? pulled.promise : second.promise);
					await handle.refresh();
				}
				if (recheck || mode === 'queued failure') await second.promise;
				held.release();
				if (mode.includes('before retry')) retry = handle.refresh();
				await Promise.all([pending, publication]);
				await retry;
				if (offline) {
					expect(handle.getSnapshot()).toMatchObject({
						value: confirmed ? 3 : mode === 'late failure' || mode === 'queued failure' ? 2 : 1,
						stale: true,
						error: { code: 'offline' },
					});
				} else if (mode === 'busy stream' || mode === 'publish stream') {
					expect(handle.getSnapshot()).toMatchObject({ value: 3, stale: true });
				} else expect(handle.getSnapshot().value).toBe(mode.includes('receive') ? 3 : live);
				if (mode === 'busy stream' || mode === 'publish stream' || recheck) {
					deliver(5);
					await vi.waitFor(() =>
						expect(handle.getSnapshot()).toMatchObject({
							value: 5,
							stale: false,
							error: undefined,
						}),
					);
				}
			} finally {
				release.resolve();
				held.release();
				stop();
				await store.dispose();
			}
		},
	);

	it.each([
		[true, 'record'],
		[false, 'record'],
		[true, 'shared record'],
		[false, 'shared record'],
		[true, 'tag'],
		[false, 'tag'],
	] as const)(
		'bounds a recheck for a stream update with another change (list first %s, %s)',
		async (first, change) => {
			const shared = change === 'shared record';
			const list = read({ name: 'list', output: Todo.list, tags: ['items'], fresh: Infinity });
			const other = { ...list, name: 'other' };
			const row = (title: string) => ({ id: 'a', title, done: false });
			let applied = Promise.withResolvers<void>();
			const events = feed({
				name: 'rows',
				covers: [],
				event: Todo.one,
				changes(value) {
					const changes = [
						{ read: list, value: [value] },
						change === 'tag' ? { invalidates: ['items'] } : { put: Todo, value },
					];
					applied.resolve();
					return first ? changes : changes.reverse();
				},
			});
			let updates!: ReadableStreamDefaultController<string>;
			const stream = new ReadableStream<string>({
				start(controller) {
					updates = controller;
				},
			});
			let current = 1;
			const store = createDataStore({
				listen: serverListener(() => stream),
				async transport(request) {
					if (request.name !== list.name) return { ok: true, value: [row('0')] };
					const value = [row(String(current++))];
					if (current <= 4) {
						applied = Promise.withResolvers<void>();
						updates.enqueue(devalue.stringify({ event: row(String(current)) }));
						await applied.promise;
					}
					return { ok: true, value };
				},
			});
			const handle = store.read(list);
			const stop = listen(store, events).subscribe(() => {});
			try {
				if (shared) await store.prefetch(todoPages, undefined);
				if (change === 'tag') await store.prefetch(other, undefined);
				await handle.refresh();
				if (change === 'tag') expect(store.read(other).getSnapshot().stale).toBe(true);
				expect(current - 1).toBe(2);
				expect(handle.getSnapshot()).toMatchObject({
					value: [row(shared ? '3' : '2')],
					stale: true,
				});
			} finally {
				stop();
				updates.close();
				await store.dispose();
			}
		},
	);

	it.each([
		{ held: 'another read', deferred: true, before: false },
		{ held: 'another read', deferred: false, before: false },
		{ held: 'the updated list', deferred: true, before: false },
		{ held: 'the updated list', deferred: true, before: true },
	])(
		'checks a type first named by $held after a stream update (deferred: $deferred, invalidated before: $before)',
		async ({ held, deferred, before }) => {
			const own = held === 'the updated list';
			const row = (title: string) => ({ id: 'a', title, done: false });
			const updated = read({
				name: 'updated',
				output: Todo.list,
				// The value shown before the refresh names no type.
				entities: (rows) => (own && rows.length ? Todo.from(rows) : []),
				fresh: Infinity,
			});
			const other = { ...updated, name: 'other', entities: (rows: TodoItem[]) => Todo.from(rows) };
			const applied = Promise.withResolvers<void>();
			const events = feed({
				name: 'rows',
				covers: [],
				event: Todo.one,
				changes(value) {
					applied.resolve();
					return [{ read: updated, value: [value] }, { invalidates: [Todo.name] }];
				},
			});
			let updates!: ReadableStreamDefaultController<string>;
			const stream = new ReadableStream<string>({
				start(controller) {
					updates = controller;
				},
			});
			const replies = new Map<string, PromiseWithResolvers<DataReply>>();
			const transport = vi.fn<Transport>(({ name }) => {
				const reply = Promise.withResolvers<DataReply>();
				replies.set(name, reply);
				return reply.promise;
			});
			const store = createDataStore({ listen: serverListener(() => stream), transport });
			const loads = (name: string) =>
				transport.mock.calls.filter(([request]) => request.name === name).length;
			await store.publish(updated, undefined, []);
			const handle = store.read(updated);
			const stop = listen(store, events).subscribe(() => {});
			try {
				const refreshing = deferred ? handle.refresh() : undefined;
				const loading = own ? undefined : store.prefetch(other, undefined);
				await vi.waitFor(() =>
					expect(transport).toHaveBeenCalledTimes(Number(deferred) + Number(!own)),
				);
				if (before) store.invalidate([Todo.name]);
				updates.enqueue(devalue.stringify({ event: row('Waves') }));
				await applied.promise;
				await landed();
				// A refresh holds the update back until its own reply can check it.
				expect(handle.getSnapshot().value).toEqual(deferred ? [] : [row('Waves')]);

				if (loading) {
					replies.get('other')!.resolve({ ok: true, value: [row('Tides')] });
					await vi.waitFor(() => expect(loads('other')).toBe(2));
					replies.get('other')!.resolve({ ok: true, value: [row('Waves')] });
					await loading;
					expect(store.read(other).getSnapshot()).toMatchObject({
						value: [row('Waves')],
						stale: false,
					});
				}
				if (refreshing) {
					replies.get('updated')!.resolve({ ok: true, value: [row('Waves')] });
					if (before) {
						await vi.waitFor(() => expect(loads('updated')).toBe(2));
						replies.get('updated')!.resolve({ ok: true, value: [row('Waves')] });
					}
					await landed();
					// A reply that confirms the update needs no second check.
					expect(loads('updated')).toBe(before ? 2 : 1);
					await refreshing;
					expect(handle.getSnapshot()).toMatchObject({ value: [row('Waves')], stale: false });
				}
			} finally {
				stop();
				updates.close();
				await store.dispose();
			}
		},
	);

	const feedOrders = [
		'local',
		'error',
		'wait',
		'done',
		'join',
		'old',
		'put',
		'shared put',
		'shared removal',
		'remove',
		'delete',
		'view',
		'fallback',
		'fallback edit',
		'fallback removal',
		'fallback list',
		'paused',
		'unobserved',
	];
	it.each(feedOrders)(
		'keeps the latest successful value when a feed and refresh overlap (%s)',
		async (order) => {
			const validating = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const changes = feed({
				name: 'lists',
				event: {
					'~standard': {
						version: 1,
						vendor: 'test',
						async validate() {
							validating.resolve();
							await release.promise;
							return { value: [{ id: 'a', title: 'Earlier', done: false }] };
						},
					},
				},
				changes: (value) => {
					if (order === 'fallback edit' || order === 'fallback removal')
						return [
							{ read: todos, value },
							order === 'fallback edit'
								? { put: Todo, value: { ...value[0]!, title: 'Updated' } }
								: { remove: Todo, id: 'a' },
						];
					if (order === 'put' || order === 'shared put') return { put: Todo, value: value[0]! };
					if (order === 'remove' || order === 'delete' || order === 'shared removal')
						return { remove: Todo, id: 'a' };
					return { read: todos, value };
				},
				covers: [],
			});
			const server = createServer();
			let offline = false;
			const held = holdOneReply((request, signal) =>
				offline
					? Promise.resolve({ ok: false, code: 'offline' })
					: server.transport(request, signal),
			);
			const options = {
				transport: order === 'error' ? () => Promise.reject(Error('offline')) : held.transport,
				listen: async function* (_: unknown, signal: AbortSignal) {
					yield { event: {} };
					if (!signal.aborted) await new Promise((done) => signal.addEventListener('abort', done));
				},
			};
			const contracts = [todos, changes];
			const owner = createDataOwner({ ...options, contracts });
			const connect = () => {
				const { port1, port2 } = new MessageChannel();
				if (order === 'old' || passive) {
					const post = port1.postMessage.bind(port1);
					port1.postMessage = (message) => {
						const data = typeof message === 'string' ? JSON.parse(message) : message;
						if (data.t === 'frame') delete data.through;
						post(data);
					};
				}
				owner.connect(port1);
				closers.push(() => (owner.disconnect(port1), port1.close(), port2.close()));
				return createReplica(port2, { contracts });
			};
			const passive = order === 'paused' || order === 'unobserved';
			const shared = order === 'shared put' || order === 'shared removal';
			const edited = order === 'fallback edit' || order === 'fallback removal';
			const fallbackList = order === 'fallback list';
			const local =
				edited ||
				shared ||
				fallbackList ||
				['local', 'error', 'put', 'remove', 'delete', 'view'].includes(order);
			const store = local ? createDataStore(options) : connect();
			const handle =
				shared || order === 'view' || order === 'put'
					? store.read(todoPages, undefined)
					: store.read(todos);
			if (order === 'paused') closers.push(handle.subscribe(() => {}, { fetch: false }));
			if (passive) await handle.refresh();
			if (fallbackList) {
				await store.prefetch(todoPages, undefined);
				await store.prefetch(todos, undefined);
				offline = true;
			}
			const listener = order === 'join' ? connect() : store;
			const stop = listen(listener, changes).subscribe(() => {});
			try {
				await validating.promise;
				if (passive) {
					release.resolve();
					await vi.waitFor(() =>
						expect(handle.getSnapshot()).toMatchObject({
							value: [{ title: 'Earlier' }],
							stale: true,
						}),
					);
					expect(server.log).toEqual(['list']);
					return;
				}
				if (edited) offline = true;
				if (order === 'fallback') {
					await store.read(todoPages, undefined).refresh();
					offline = true;
				}
				if (order === 'error') {
					await handle.refresh();
					expect(handle.getSnapshot().error).toBeDefined();
					release.resolve();
					await vi.waitFor(() =>
						expect(handle.getSnapshot()).toMatchObject({
							value: [{ title: 'Earlier' }],
							stale: true,
							error: { message: 'offline' },
						}),
					);
					return;
				}
				if (order === 'delete' || order === 'view') {
					await Promise.all([
						store.prefetch(todos, undefined),
						store.prefetch(todoPages, undefined),
					]);
					if (order === 'delete') server.rows.length = 0;
					else server.rows[0]!.title = 'Newer';
				}
				if (order === 'put') {
					await handle.refresh();
					offline = true;
				}
				held.hold();
				const refresh = handle.refresh();
				await held.answered;
				if (listener !== store) {
					closers.push(listen(store, changes).subscribe(() => {}));
					await landed();
				}
				if (shared) {
					await store.prefetch(todos, undefined);
					held.release();
					await Promise.resolve();
					release.resolve();
					await refresh;
					expect(handle.getSnapshot().value).toEqual(server.rows);
					expect(store.read(todos).getSnapshot().value).toEqual(server.rows);
					return;
				}
				const finished = ['done', 'remove', 'view'].includes(order);
				if (finished) {
					held.release();
					await refresh;
				}
				release.resolve();
				await landed();
				if (order === 'delete')
					expect(store.read(todoPages, undefined).getSnapshot().value).toEqual([]);
				else if (order === 'put') expect(handle.getSnapshot().value).toEqual(server.rows);
				else if (!finished && !fallbackList && order !== 'old')
					expect(handle.getSnapshot().status).toBe('pending');
				held.release();
				await refresh;
				if (fallbackList) {
					expect(handle.getSnapshot()).toMatchObject({
						value: [{ title: 'Earlier' }],
						error: { code: 'offline' },
					});
					expect(store.read(todoPages, undefined).getSnapshot().value).toMatchObject([
						{ title: 'Earlier' },
					]);
					return;
				}
				if (edited) {
					expect(handle.getSnapshot()).toMatchObject({
						value: order === 'fallback edit' ? [{ title: 'Updated' }] : [],
						error: { code: 'offline' },
					});
					return;
				}
				expect(handle.getSnapshot().value).toEqual(server.rows);
				if (order === 'fallback') {
					expect(handle.getSnapshot().error).toBeDefined();
					expect(store.read(todoPages, undefined).getSnapshot().value).toEqual(server.rows);
				}
				if (order === 'view') expect(store.read(todos).getSnapshot().value).toEqual(server.rows);
			} finally {
				held.release();
				stop();
				if (listener !== store) await listener.dispose();
				await store.dispose();
			}
		},
	);

	it.each(['refresh', 'feed'])(
		'finishes a refresh replaced by another %s even if the transport ignores abort',
		async (replacement) => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			const handle = store.read(todos);
			held.hold();
			let first: string | undefined;
			const earlier = handle.refresh().then(() => (first = handle.getSnapshot().value?.[0]?.title));
			try {
				await held.answered;
				server.rows[0]!.title = 'Atoll';
				if (replacement === 'feed') receive(store, [{ read: todos, value: server.rows }]);
				else await handle.refresh();
				await vi.waitFor(() => expect(first).toBe('Atoll'));
			} finally {
				held.release();
				await earlier;
				await store.dispose();
			}
		},
	);

	it('does not count the wait for its owner to connect against a read’s expiry', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const server = createServer();
			const brief = read({ name: todos.name, output: todos.output, expire: 100 });
			const owner = createDataOwner({ transport: server.transport });
			const { port1, port2 } = new MessageChannel();
			const store = createReplica(port2, { ...replicaOptions, contracts: [...contracts, brief] });
			closers.push(() => {
				void store.dispose();
				port1.close();
				port2.close();
			});
			const loaded = store.prefetch(brief, undefined);
			vi.setSystemTime(Date.now() + 125);
			// The owner sends the request now, and the server answers at once.
			owner.connect(port1);
			await loaded;
			expect(store.read(brief).getSnapshot()).toMatchObject({
				status: 'ready',
				value: server.rows,
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it('shows a receipt the owner looked up for another tab long ago as of when this tab asked', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const receipt = read({
				name: 'receipt',
				input: schema<{ operationId: string }>(() => true),
				output: schema<{ applied: boolean }>((value) => typeof value?.applied === 'boolean'),
				expire: 1_000,
			});
			const persist: PersistOptions = {
				partition: 'ada',
				key: 'a session secret of at least sixteen bytes',
				storage: memoryStorage(),
				delay: 0,
				journal: { writes: [setDone], receipt },
			};
			let lookups = 0;
			const lookup: Transport = async () => (lookups++, { ok: true, value: { applied: true } });
			const [first, second] = tabs(lookup, 2, undefined, persist);
			const edit = { operationId: 'edit' };
			await first!.prefetch(receipt, edit);
			vi.setSystemTime(Date.now() + 5_000);
			// The owner answers every tab that asks for a receipt with its first lookup.
			const shown = await observed(second!.read(receipt, edit));
			expect(shown()).toEqual({ applied: true });
			expect(lookups).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it('counts only the selected store’s direct read calls, even when its callback throws', async () => {
		const server = createServer();
		const observe = vi.fn(() => {
			throw new Error('observer');
		});
		const store = createDataStore({ transport: server.transport, [onDataEvent]: observe });
		const other = createDataStore({ transport: server.transport });
		closers.push(
			() => void store.dispose(),
			() => void other.dispose(),
		);
		await Promise.all([
			store.prefetch(todos, undefined),
			store.prefetch(todos, undefined),
			other.prefetch(todos, undefined),
		]);
		await store.write(setDone, { id: 'a', done: true });
		expect(observe.mock.calls).toEqual([['read_dispatched']]);
	});

	it.each([false, 'explicit'] as const)(
		'counts the local factory separately from owner reads with fence %s',
		async (fence) => {
			const server = createServer();
			const requests = vi.fn(() => {
				throw new Error('observer');
			});
			const dispatches = vi.fn(() => {
				throw new Error('observer');
			});
			const owner = createDataOwner({
				transport: server.transport,
				fence,
				fenceStorage: createMemoryFenceStorage(),
				[onDataEvent]: dispatches,
			});
			if (fence) await owner.activate('active');
			const store = createReplica(null, {
				...replicaOptions,
				account: 'active',
				fallbackOwner: () => owner,
				[onDataEvent]: requests,
			});
			closers.push(() => void store.dispose());
			await store.prefetch(todos, undefined);
			await store.read(todos).refresh();
			expect(server.log).toEqual(['list', 'list']);
			expect(requests.mock.calls).toEqual([['owner_local_requested']]);
			expect(dispatches.mock.calls).toEqual([['read_dispatched'], ['read_dispatched']]);
		},
	);

	it('makes one request for a read two tabs load at once, and shows one tab’s reload in the other', async () => {
		const server = createServer();
		const events: DataEvent[] = [];
		closers.push(observeData((event) => events.push(event)));
		const dispatches = vi.fn();
		// A little latency, so the second tab asks while the first tab's read is in flight.
		const [first, second] = tabs(
			async (request, signal) => {
				await new Promise((resolve) => setTimeout(resolve, 30));
				return server.transport(request, signal);
			},
			2,
			undefined,
			undefined,
			dispatches,
		);
		const [one, two] = await Promise.all([
			observed(first!.read(todos, undefined)),
			observed(second!.read(todos, undefined)),
		]);
		expect(server.log).toEqual(['list']);
		expect(events).toEqual([
			'seed_absent',
			'load_started',
			'seed_absent',
			'load_started',
			'read_dispatched',
		]);

		server.rows[0]!.title = 'Atoll';
		await first!.read(todos, undefined).refresh();
		expect(one()[0]!.title).toBe('Atoll');
		await vi.waitFor(() => expect(two()[0]!.title).toBe('Atoll'));
		expect(dispatches.mock.calls).toEqual([['read_dispatched'], ['read_dispatched']]);
		expect(server.log).toEqual(['list', 'list']);
	});

	it.each(['confirmed', 'settled as applied'])(
		'shows a write that was %s in its tab’s first read, though another tab’s older read is in flight',
		async (outcome) => {
			const server = createServer();
			const release = Promise.withResolvers<void>();
			const transport = vi.fn<Transport>(async (request, signal) => {
				if (request.kind === 'write' && outcome !== 'confirmed')
					throw new Error('connection reset');
				return server.transport(request, signal);
			});
			// The first list is read before the write, and answers after the writer has asked for it too.
			transport.mockImplementationOnce(async (request, signal) => {
				const reply = await server.transport(request, signal);
				await release.promise;
				return reply;
			});
			const [first, second] = tabs(transport, 2);
			const older = first!.prefetch(todos, undefined);
			await vi.waitFor(() => expect(server.log).toEqual(['list']));

			const edit = second!.write(setDone, { id: 'a', done: true });
			if (outcome === 'confirmed') await edit;
			else {
				const { operationId } = (await edit.catch((error) => error)) as DataUncertainError;
				// It arrived after all, and the app learned so.
				server.rows[0]!.done = true;
				second!.settle(operationId, true);
			}
			const loaded = second!.prefetch(todos, undefined);
			// The owner takes a tab's messages in order: once this is answered, it has that request.
			await second!.prefetch(firstTodo, undefined);
			release.resolve();
			await Promise.all([older, loaded]);
			expect(second!.read(todos).getSnapshot().value).toEqual(server.rows);
			// The tab still waiting on the older read does not show it either.
			await landed();
			expect(first!.read(todos).getSnapshot().value?.[0]?.done).not.toBe(false);
		},
	);

	it('shows a recovered write in a tab’s first read once its receipt says it was applied, though another tab’s older read is in flight', async () => {
		const receipt = read({
			name: 'receipt',
			input: schema<{ operationId: string }>(() => true),
			output: schema<{ applied: boolean }>((value) => typeof value?.applied === 'boolean'),
		});
		const persist: PersistOptions = {
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			storage: memoryStorage(),
			journal: { writes: [setDone], receipt },
		};
		const server = createServer();
		const applied = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let lookups = 0;
		const transport: Transport = async (request, signal) => {
			if (request.kind === 'write') throw new Error('connection reset');
			if (request.name === receipt.name) {
				lookups++;
				await applied.promise;
				return { ok: true, value: { applied: true } };
			}
			const reply = await server.transport(request, signal);
			if (server.log.length === 1) await release.promise;
			return reply;
		};
		const [closed] = tabs(transport, 1, undefined, persist);
		await expect(closed!.write(setDone, { id: 'a', done: true })).rejects.toBeInstanceOf(
			DataUncertainError,
		);
		await closed!.dispose();

		// The next session's first tab recovers the write and asks for its receipt.
		const [first, second] = tabs(transport, 2, undefined, persist);
		await vi.waitFor(() => expect(lookups).toBe(1));
		const older = second!.prefetch(todos, undefined);
		await vi.waitFor(() => expect(server.log).toEqual(['list']));
		server.rows[0]!.done = true;
		applied.resolve();
		await landed();
		const loaded = first!.prefetch(todos, undefined);
		await first!.prefetch(firstTodo, undefined);
		release.resolve();
		await Promise.all([older, loaded]);
		expect(first!.read(todos).getSnapshot().value).toEqual(server.rows);
	});

	it('makes one request for a read two tabs load after a write, though another write is refused meanwhile', async () => {
		const server = createServer();
		const release = Promise.withResolvers<void>();
		const [first, second] = tabs(async (request, signal) => {
			const reply = await server.transport(request, signal);
			if (request.name === todos.name) await release.promise;
			return reply;
		}, 2);
		await second!.write(setDone, { id: 'a', done: true });
		// Answered after the write's outcome, which the first tab then knows.
		await first!.prefetch(firstTodo, undefined);
		const one = first!.prefetch(todos, undefined);
		await vi.waitFor(() => expect(server.log).toContain('list'));
		await expect(second!.write(setDone, { id: 'b', done: true })).rejects.toThrow('missing');
		const two = second!.prefetch(todos, undefined);
		await second!.prefetch(firstTodo, undefined);
		release.resolve();
		await Promise.all([one, two]);
		for (const store of [first!, second!])
			expect(store.read(todos).getSnapshot().value).toEqual(server.rows);
		expect(server.log.filter((entry) => entry === 'list')).toHaveLength(1);
	});

	it('takes a peer value when its own first load fails during validation', async () => {
		const release = Promise.withResolvers<void>();
		const validate = vi.fn(async (value: unknown) => {
			await release.promise;
			return { value: value as number };
		});
		const slow = read({
			name: 'slow',
			output: { '~standard': { version: 1, vendor: 'test', validate } },
		});
		const server = createServer();
		let sent = false;
		const [first, second] = tabs(async (request, signal) => {
			if (request.name !== slow.name) return server.transport(request, signal);
			if (sent) throw new Error('offline');
			sent = true;
			return { ok: true, value: 1 };
		}, 2);
		await second!.prefetch(firstTodo, undefined);
		const shown = second!.read(slow);
		closers.push(shown.subscribe(() => {}, { fetch: false }));
		const loaded = first!.prefetch(slow, undefined);
		await vi.waitFor(() => expect(validate).toHaveBeenCalledTimes(2));
		await second!.prefetch(slow, undefined);
		expect(shown.getSnapshot().status).toBe('error');
		release.resolve();
		await loaded;
		await vi.waitFor(() => expect(shown.getSnapshot().value).toBe(1));
	});

	it('answers two tabs’ lookups of a receipt with one request, though a write is applied between them', async () => {
		const receipt = read({
			name: 'receipt',
			input: schema<{ operationId: string }>(() => true),
			output: schema<{ applied: boolean }>((value) => typeof value?.applied === 'boolean'),
		});
		const persist: PersistOptions = {
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			storage: memoryStorage(),
			journal: { writes: [], receipt },
		};
		const server = createServer();
		const release = Promise.withResolvers<void>();
		let lookups = 0;
		const [first, second] = tabs(
			async (request, signal) => {
				if (request.name !== receipt.name) return server.transport(request, signal);
				lookups++;
				await release.promise;
				return { ok: true, value: { applied: true } };
			},
			2,
			undefined,
			persist,
		);
		const edit = { operationId: 'edit' };
		const one = first!.prefetch(receipt, edit);
		await vi.waitFor(() => expect(lookups).toBe(1));
		await second!.write(setDone, { id: 'a', done: true });
		const two = second!.prefetch(receipt, edit);
		await second!.prefetch(firstTodo, undefined);
		release.resolve();
		await Promise.all([one, two]);
		expect(second!.read(receipt, edit).getSnapshot().value).toEqual({ applied: true });
		expect(lookups).toBe(1);
	});

	describe('a reader that does not fetch, opened after a write', () => {
		const Note = entity(
			'note',
			schema<{ id: string }>((value) => typeof value?.id === 'string'),
		);
		const notes = read({
			name: 'notes',
			output: schema<{ id: string }[]>(Array.isArray),
			entities: (list) => Note.from(list),
			tags: ['notes'],
			fresh: Infinity,
		});
		const count = read({
			name: 'count',
			output: schema<number>(Number.isInteger),
			tags: ['count'],
			fresh: Infinity,
		});
		const finish = write({
			name: 'finish',
			input: schema<{ id: string; done: boolean }>((value) => typeof value?.id === 'string'),
			patches: Todo,
			invalidates: ['count'],
		});

		/** A write whose reply, where it is 1, validates once `checked` resolves. */
		const adding = (checked: Promise<void>) =>
			write({
				name: 'add',
				input: schema<number>(Number.isInteger),
				output: {
					'~standard': {
						version: 1,
						vendor: 'test',
						validate: (value) =>
							value === 1 ? checked.then(() => ({ value })) : { value: value as number },
					},
				},
				invalidates: ['count'],
			});

		/** A server whose reads answer, with what they found, only once released by name. */
		function heldServer(lost = false) {
			let writes = 0;
			const held: Array<readonly [name: string, answer: () => void]> = [];
			const transport: Transport = async ({ kind, name, input }) => {
				if (kind === 'write') {
					writes++;
					if (lost) throw new Error('connection reset');
					return { ok: true, value: input };
				}
				const value =
					name === count.name
						? writes
						: name === notes.name
							? [{ id: 'n' }]
							: [{ id: 'a', title: 'Tides', done: writes > 0 }];
				await new Promise<void>((answer) => held.push([name, answer]));
				return { ok: true, value };
			};
			/** Answer the oldest request waiting for `name`, once it is made. */
			const answer = async ({ name }: Read<any, any>) => {
				await vi.waitFor(() => expect(held.map(([waiting]) => waiting)).toContain(name));
				const index = held.findIndex(([waiting]) => waiting === name);
				held.splice(index, 1)[0]![1]();
			};
			return { transport, held, answer };
		}

		/** A tab that can stop hearing its owner, as a page in a long task does. */
		function busyTab(owner: DataOwner, options: Partial<Parameters<typeof createReplica>[1]> = {}) {
			const { port1, port2 } = new MessageChannel();
			const unheard: Array<() => void> = [];
			let busy = false;
			owner.connect(port1);
			const store = createReplica(
				{
					postMessage: (message) => port2.postMessage(message),
					addEventListener: (type, listener) =>
						port2.addEventListener(type, (event) =>
							busy ? void unheard.push(() => listener(event)) : listener(event),
						),
					start: () => port2.start(),
				},
				{ ...replicaOptions, contracts: [todos, notes, count, finish], ...options },
			);
			closers.push(() => (void store.dispose(), port1.close(), port2.close()));
			return {
				store,
				unheard,
				stopListening: () => void (busy = true),
				/** Hear the next message, once it has come. */
				async hearNext() {
					await vi.waitFor(() => expect(unheard.length).toBeGreaterThan(0));
					unheard.shift()!();
				},
			};
		}

		const open = (store: DataStore, opened: Read<any, any>) => {
			const handle = store.read(opened, undefined);
			closers.push(handle.subscribe(() => {}, { fetch: false }));
			return handle;
		};

		it.each([1, 2])(
			'shares one replacement per write during the first load in two tabs (%i writes)',
			async (writes) => {
				const server = heldServer();
				const owner = createDataOwner({ transport: server.transport });
				const writer = busyTab(owner).store;
				const peer = busyTab(owner).store;
				const handles = [writer.read(count), peer.read(count)];
				for (const handle of handles) closers.push(handle.subscribe(() => {}));
				// The peer's first load reaches the owner before this request on the same port.
				const barrier = peer.prefetch(notes, undefined);
				await server.answer(notes);
				await barrier;
				for (let i = 1; i <= writes; i++) {
					await writer.write(finish, { id: 'a', done: true });
					await vi.waitFor(() => expect(server.held).toHaveLength(i + 1));
				}
				for (let i = 0; i <= writes; i++) await server.answer(count);
				await vi.waitFor(() =>
					expect(handles.map((h) => h.getSnapshot().value)).toEqual([writes, writes]),
				);
				expect(server.held).toHaveLength(0);
			},
		);

		it('keeps a completed refresh when a peer write was announced mid-request', async () => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const owner = createDataOwner({ transport: held.transport });
			const writer = busyTab(owner, { contracts }).store;
			const peer = busyTab(owner, { contracts });
			await observed(writer.read(todos));
			await peer.store.prefetch(todos, undefined);
			const handle = peer.store.read(todos);
			peer.stopListening();
			held.hold();
			const edit = writer.write(setAllDone, { done: true });
			await held.answered;
			server.rows[0]!.title = 'Newer';
			const refresh = handle.refresh();
			await peer.hearNext(); // Write announcement.
			await peer.hearNext(); // Refresh reply.
			await refresh;
			expect(handle.getSnapshot().value?.[0]?.title).toBe('Newer');
			held.release();
			await edit;
			await peer.hearNext(); // Earlier write's reply.
			await landed();
			expect(handle.getSnapshot().value?.[0]?.title).toBe('Newer');
		});

		it.each([
			['its own confirmed write', 'writer', false],
			['its own write, settled as applied', 'writer', true],
			['another tab’s write', 'watcher', false],
		] as const)(
			'is not shown what an older request read before %s, and is shown a read the write left alone',
			async (_, reader, lost) => {
				const server = heldServer(lost);
				const owner = createDataOwner({ transport: server.transport });
				const other = busyTab(owner);
				const tab = { writer: busyTab(owner).store, watcher: busyTab(owner).store };
				const asked: Read<any, any>[] = [todos, count, notes];
				for (const each of asked) void other.store.prefetch(each, undefined);
				await vi.waitFor(() => expect(server.held).toHaveLength(3));
				// It does not hear of the write in time to let go of its requests.
				other.stopListening();

				const edit = tab.writer.write(finish, { id: 'a', done: true });
				if (lost) {
					const { operationId } = (await edit.catch((error) => error)) as DataUncertainError;
					tab.writer.settle(operationId, true);
				} else await edit;
				await landed();

				const [byType, byTag, untouched] = asked.map((each) => open(tab[reader], each));
				for (const each of asked) await server.answer(each);
				// Answered last, so the other two have come by the time it shows.
				await vi.waitFor(() =>
					expect(untouched!.getSnapshot()).toMatchObject({ value: [{ id: 'n' }], stale: false }),
				);
				expect(byType!.getSnapshot().status).toBe('pending');
				expect(byTag!.getSnapshot().status).toBe('pending');
			},
		);

		it.each(['its own write', 'the other tab’s write'])(
			'is shown another tab’s reload after %s, though this tab heard of the write only once that had started',
			async (source) => {
				const server = heldServer();
				const owner = createDataOwner({ transport: server.transport });
				const [other, tab] = [busyTab(owner), busyTab(owner)];
				const there = other.store.read(count, undefined);
				closers.push(there.subscribe(() => {}));
				await server.answer(count);
				await vi.waitFor(() => expect(there.getSnapshot().value).toBe(0));

				tab.stopListening();
				const own = source === 'its own write';
				const edit = (own ? tab : other).store.write(finish, { id: 'a', done: true });
				await server.answer(count);
				await vi.waitFor(() => expect(there.getSnapshot().value).toBe(1));
				// Another tab's write is announced before its outcome.
				if (!own) await tab.hearNext();
				await tab.hearNext();
				await edit;
				await landed();
				const shown = open(tab.store, count);
				await tab.hearNext();
				await vi.waitFor(() =>
					expect(shown.getSnapshot()).toMatchObject({ value: 1, stale: false }),
				);
			},
		);

		it('is shown another tab’s read that started while the owner validated the write’s reply', async () => {
			const slow = Promise.withResolvers<void>();
			const add = adding(slow.promise);
			const shared = { contracts: [count, add] };
			const server = heldServer();
			const owner = createDataOwner({ transport: server.transport, ...shared });
			const [other, tab] = [busyTab(owner, shared), busyTab(owner, shared)];
			const edit = tab.store.write(add, 1);
			await landed();
			void other.store.prefetch(count, undefined);
			await vi.waitFor(() => expect(server.held).toHaveLength(1));
			other.stopListening();
			slow.resolve();
			await edit;

			const shown = open(tab.store, count);
			await server.answer(count);
			await vi.waitFor(() => expect(shown.getSnapshot()).toMatchObject({ value: 1, stale: false }));
		});

		it('is not shown what an older request read before its newest write, when an earlier one is confirmed last', async () => {
			const slow = Promise.withResolvers<void>();
			const add = adding(slow.promise);
			const server = heldServer();
			const owner = createDataOwner({ transport: server.transport });
			const [other, tab] = [busyTab(owner), busyTab(owner)];
			// Its reply is still being validated when the second's comes.
			const first = tab.store.write(add, 1);
			await landed();
			const asked: Read<any, any>[] = [count, notes];
			for (const each of asked) void other.store.prefetch(each, undefined);
			await vi.waitFor(() => expect(server.held).toHaveLength(2));
			other.stopListening();
			await tab.store.write(add, 2);
			slow.resolve();
			await first;

			const [older, untouched] = asked.map((each) => open(tab.store, each));
			for (const each of asked) await server.answer(each);
			await vi.waitFor(() => expect(untouched!.getSnapshot().status).toBe('ready'));
			expect(older!.getSnapshot().status).toBe('pending');
		});

		it.each(['an older request', 'a server render from before the write'])(
			'keeps a saved copy it restores marked stale when %s gives the same',
			async (source) => {
				const persist: PersistOptions = {
					partition: 'ada',
					key: 'a session secret of at least sixteen bytes',
					storage: memoryStorage(),
					delay: 0,
				};
				const server = heldServer();
				const owner = createDataOwner({ transport: server.transport, persist: () => persist });
				const [other, tab] = [busyTab(owner, { persist }), busyTab(owner, { persist }).store];
				void other.store.prefetch(count, undefined);
				await server.answer(count);
				await vi.waitFor(() => expect(other.store.read(count).getSnapshot().value).toBe(0));
				await landed();
				const seed = devalue.stringify({ reads: [{ name: count.name, age: 0, value: 0 }] });
				const rendered = busyTab(owner, { persist, seed }).store;
				void other.store.read(count).refresh();
				await vi.waitFor(() => expect(server.held).toHaveLength(1));
				other.stopListening();

				await tab.write(finish, { id: 'a', done: true });
				const shown = open(tab, count);
				await vi.waitFor(() =>
					expect(shown.getSnapshot()).toMatchObject({ value: 0, stale: true }),
				);
				if (source === 'an older request') await server.answer(count);
				// It offers the others what it was rendered with.
				else expect(rendered.read(count).getSnapshot().value).toBe(0);
				await landed();
				expect(shown.getSnapshot()).toMatchObject({ value: 0, stale: true });
			},
		);
	});

	it('shows another tab’s older refresh in a view that took a removal without reloading', async () => {
		const server = createServer();
		server.rows.push({ id: 'b', title: 'Waves', done: false });
		const replies = { read: Promise.withResolvers<void>(), write: Promise.withResolvers<void>() };
		let holding = false;
		const [first, second] = tabs(async (request, signal) => {
			const reply = await server.transport(request, signal);
			if (holding) await (request.kind === 'write' ? replies.write : replies.read).promise;
			return reply;
		}, 2);
		const lists = [first!, second!].map((store) => store.read(todoPages, undefined));
		const [, shown] = await Promise.all(lists.map((list) => observed(list)));
		holding = true;
		server.log.length = 0;
		const removal = second!.write(removeTodo, { id: 'a' });
		await vi.waitFor(() => expect(server.log).toEqual(['remove']));
		// Read after the server removed the record, and before the owner heard that it had.
		server.rows[0]!.title = 'Wake';
		const refresh = lists[0]!.refresh();
		await vi.waitFor(() => expect(server.log).toEqual(['remove', 'page 0']));
		replies.write.resolve();
		await removal;
		replies.read.resolve();
		await refresh;
		await vi.waitFor(() => expect(shown!().map((row) => row.title)).toEqual(['Wake']));
	});

	it('releases a departed tab’s copy of the input while a shared read is pending', async () => {
		const answer = Promise.withResolvers<DataReply>();
		const transport = vi.fn<Transport>(() => answer.promise);
		const owner = createDataOwner({ transport });
		const search = read({
			name: 'search',
			input: schema<{ query: string }>(() => true),
			output: schema<number>(() => true),
		});
		function tab() {
			const { port1, port2 } = new MessageChannel();
			owner.connect(port1);
			const store = createReplica(port2, { contracts: [search] });
			closers.push(() => {
				void store.dispose();
				port1.close();
				port2.close();
			});
			return { store, port1 };
		}

		const first = tab();
		const input = { query: 'reef' };
		const loaded = first.store.prefetch(search, input);
		await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));

		// Watch the copy received by the owner, not the input still held by the tab.
		const peer = tab();
		const copy = Promise.withResolvers<WeakRef<object>>();
		peer.port1.addEventListener('message', ({ data }) => {
			if (data.t === 'request') copy.resolve(new WeakRef(data.request.input));
		});
		void peer.store.prefetch(search, input).catch(() => {});
		const ref = await copy.promise;
		await peer.store.dispose();
		await collectGarbage();
		expect(ref.deref()).toBeUndefined();
		expect(transport).toHaveBeenCalledTimes(1);
		// The first tab still waits on the read.
		expect(transport.mock.calls[0]![1].aborted).toBe(false);

		answer.resolve({ ok: true, value: 3 });
		await loaded;
		expect(first.store.read(search, input).getSnapshot().value).toBe(3);
	});

	it.each([
		['removal', 'refresh'],
		['removal', "write's reply"],
		['rename', 'refresh'],
		['rename', "write's reply"],
	])(
		'keeps a %s in every tab when a %s that read the view before it lands',
		async (change, source) => {
			const server = createServer();
			server.rows.push(
				{ id: 'b', title: 'Waves', done: false },
				{ id: 'c', title: 'Yawl', done: false },
			);
			const older = holdOneReply(server.transport);
			const [first, second] = tabs(older.transport, 2);
			const lists = [first!, second!].map((store) => store.read(todoPages, undefined));
			const views = await Promise.all(lists.map((list) => observed(list)));
			server.rows[1]!.title = 'Wake';
			older.hold();
			const landing =
				source === 'refresh' ? lists[0]!.refresh() : first!.write(setDone, { id: 'b', done: true });
			await older.answered;

			server.log.length = 0;
			if (change === 'removal') await second!.write(removeTodo, { id: 'a' });
			else await second!.write(renameTodo, { id: 'a', title: 'Eddies' });
			const expected = (b: string) => (change === 'removal' ? [b, 'Yawl'] : ['Eddies', b]);
			const titles = () => views.map((view) => view().map((row) => row.title));
			await vi.waitFor(() => expect(titles()).toEqual([expected('Waves'), expected('Waves')]));
			const shown: string[] = [];
			for (const [index, list] of lists.entries()) {
				const stop = list.subscribe(() => shown.push(...titles()[index]!));
				closers.unshift(stop);
			}
			older.release();
			await landing;
			// Both tabs take the rest of the older list.
			await vi.waitFor(() => expect(titles()).toEqual([expected('Wake'), expected('Wake')]));
			expect(shown).not.toContain('Tides');
			await landed();
			// Each tab checks the list once for a removed record that was added back.
			expect(server.log).toEqual(
				change === 'removal' ? ['remove', 'page 0', 'page 0'] : ['rename'],
			);
		},
	);

	it("keeps a record a tab removed while it was still validating another tab's earlier write", async () => {
		const server = createServer();
		server.rows.push(
			{ id: 'b', title: 'Waves', done: false },
			{ id: 'c', title: 'Yawl', done: false },
		);
		const older = holdOneReply(server.transport);
		const owner = createDataOwner({ transport: older.transport });
		const validating = Promise.withResolvers<void>();
		const validated = Promise.withResolvers<void>();
		const slow: typeof setDone = {
			...setDone,
			input: {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate: async (value) => {
						validating.resolve();
						await validated.promise;
						return { value: value as { id: string; done: boolean } };
					},
				},
			},
		};
		const [first, second] = [setDone, slow].map((edit) => {
			const { port1, port2 } = new MessageChannel();
			owner.connect(port1);
			const store = createReplica(port2, {
				...replicaOptions,
				contracts: contracts.map((contract) => (contract === setDone ? edit : contract)),
			});
			closers.push(() => (void store.dispose(), port1.close(), port2.close()));
			return store;
		});
		await observed(first!.read(todoPages, undefined));
		const list = second!.read(todoPages, undefined);
		const rows = await observed(list);
		older.hold();
		const edited = first!.write(setDone, { id: 'b', done: true });
		await older.answered;
		await validating.promise;
		await second!.write(removeTodo, { id: 'a' });

		const shown: string[] = [];
		closers.unshift(list.subscribe(() => shown.push(...rows().map((row) => row.title))));
		validated.resolve();
		older.release();
		await edited;
		await vi.waitFor(() => expect(rows().map((row) => row.done)).toEqual([true, false]));
		await landed();
		expect(rows().map((row) => row.title)).toEqual(['Waves', 'Yawl']);
		expect(shown).not.toContain('Tides');
	});

	it.each(['rename', 'feed update'])(
		"keeps a %s in a view, a list and a detail when another tab's older reply brings the last two",
		async (change) => {
			const server = createServer();
			server.rows.push({ id: 'b', title: 'Waves', done: false });
			const older = holdOneReply(server.transport);
			const update = Promise.withResolvers<FeedFrame>();
			const [first, second] = tabs(older.transport, 2, () => ({
				async *[Symbol.asyncIterator]() {
					yield {};
					yield await update.promise;
					await new Promise(() => {});
				},
			}));
			closers.push(listen(first!, todoChanges).subscribe(() => {}));
			const handles = [first!.read(todoPages, undefined), first!.read(todos, undefined)];
			const lists = await Promise.all(handles.map((handle) => observed(handle)));
			const page = first!.read(firstTodo, undefined);
			const detail = await observed(page);
			await observed(second!.read(todos, undefined));
			await observed(second!.read(firstTodo, undefined));
			older.hold();
			const landing = second!.write(setDone, { id: 'b', done: true });
			await older.answered;
			if (change === 'rename') await first!.write(renameTodo, { id: 'a', title: 'Eddies' });
			else {
				server.rows[0]!.title = 'Eddies';
				update.resolve({ event: { ...server.rows[0]! } });
			}
			const titles = () => [
				...lists.map((list) => list().map((row) => row.title)),
				detail().todo.title,
			];
			const expected = [['Eddies', 'Waves'], ['Eddies', 'Waves'], 'Eddies'];
			await vi.waitFor(() => expect(titles()).toEqual(expected));
			const shown: unknown[] = [];
			for (const handle of [...handles, page]) {
				closers.unshift(handle.subscribe(() => shown.push(titles())));
			}
			older.release();
			await landing;
			await vi.waitFor(() => expect(lists.map((list) => list()[1]!.done)).toEqual([true, true]));
			await landed();
			expect(shown).toEqual(shown.map(() => expected));
		},
	);

	it('shows what a read sent after a rename brings, though an older list landed while it loaded', async () => {
		const server = createServer();
		const refreshing = holdOneReply(server.transport);
		const loading = holdOneReply(refreshing.transport);
		const [first, second] = tabs(loading.transport, 2);
		const page = await observed(first!.read(todoPages, undefined));
		const other = second!.read(todoPages, undefined);
		await observed(other);
		refreshing.hold();
		const refresh = other.refresh();
		await refreshing.answered;
		await first!.write(renameTodo, { id: 'a', title: 'Eddies' });
		// Another user renames it again, and only the load sent now can tell.
		server.rows[0]!.title = 'Estuary';
		loading.hold();
		const wider = first!.read(todoPages, { limit: 3 });
		const loaded = observed(wider);
		await loading.answered;
		refreshing.release();
		await refresh;
		await landed();
		expect(page()[0]!.title).toBe('Eddies');

		loading.release();
		expect((await loaded)()[0]!.title).toBe('Estuary');
		expect(page()[0]!.title).toBe('Estuary');
	});

	it.each([
		{ before: 'list', after: 'other', expected: 'Tides' },
		{ before: 'todo', after: 'other', expected: 'Tides' },
		{ before: '', after: 'list', expected: 'Waves' },
		{ before: '', after: 'todo', expected: 'Waves' },
		{ before: 'list', after: 'list', expected: 'Waves', fail: true },
		{ before: 'list', after: 'other', expected: 'Tides', viaFeed: true },
		{ before: 'todo', after: 'other', expected: 'Tides', viaFeed: true },
		{ before: '', after: 'list', expected: 'Waves', viaFeed: true },
		{ before: '', after: 'todo', expected: 'Waves', viaFeed: true },
	])(
		'shares only eligible requests when a cold tab invalidates $before before and $after after a read (feed: $viaFeed)',
		async ({ before, after, expected, fail, viaFeed }) => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const [a, b] = tabs(held.transport, 2);
			const list = { ...todos, tags: ['list'], fresh: Infinity };
			const invalidate = (invalidates: string[]) =>
				viaFeed ? receive(b!, [{ invalidates }]) : b!.invalidate(invalidates);
			// A reply on this port confirms the owner saw the preceding messages.
			const barrier = () => b!.read({ ...firstTodo, entities: undefined }).refresh();
			if (before) {
				invalidate([before]);
				await barrier();
			}
			held.hold();
			const first = a!.prefetch(list, undefined);
			await held.answered;
			server.rows[0]!.title = 'Waves';
			if (fail) {
				const post = vi.spyOn(MessagePort.prototype, 'postMessage').mockImplementationOnce(() => {
					throw new Error('port failed');
				});
				try {
					b!.invalidate(['list']);
				} finally {
					post.mockRestore();
				}
			} else invalidate([after, ...Array.from({ length: 512 }, (_, i) => `project:${i}`)]);
			const next = b!.prefetch(list, undefined);
			await barrier();
			held.release();
			await next;
			const result = b!.read(list).getSnapshot();
			expect(result.stale).toBe(false);
			expect(result.value![0]!.title).toBe(expected);
			await first;
		},
	);

	it.each(['list', 'todo'])(
		'does not join an older tab’s request for a held read after a feed invalidates %s',
		async (tag) => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const [a, b] = tabs(held.transport, 2);
			const list = { ...todos, tags: ['list'], fresh: Infinity };
			held.hold();
			const first = a!.prefetch(list, undefined);
			await held.answered;
			await b!.publish(list, undefined, server.rows.slice());
			server.rows[0] = { ...server.rows[0]!, title: 'Waves' };
			receive(b!, [{ invalidates: [tag] }]);
			const next = b!.prefetch(list, undefined);
			// A reply on this port confirms the owner saw the preceding messages.
			await b!.read({ ...firstTodo, entities: undefined }).refresh();
			held.release();
			await Promise.all([first, next]);
			const result = b!.read(list).getSnapshot();
			expect(result.stale).toBe(false);
			expect(result.value![0]!.title).toBe('Waves');
		},
	);

	it.each(
		['feed', 'receive()'].flatMap((via) =>
			['list', 'view'].flatMap((kind) =>
				['remove', 'put', 'invalidate', 'other', ...(kind === 'list' ? ['replace'] : [])].map(
					(change) => ({ via, kind, change }),
				),
			),
		),
	)(
		'opens a $kind with a request of its own only after a change to it ($via: $change)',
		async ({ via, kind, change }) => {
			const server = createServer();
			const held = holdOneReply(server.transport);
			const heard = Promise.withResolvers<void>();
			const Other = entity(
				'other',
				schema<{ id: string }>(() => true),
			);
			const report = (): FeedChange => {
				heard.resolve();
				if (change === 'remove') return { remove: Todo, id: 'a' };
				if (change === 'put') return { put: Todo, value: { ...server.rows[0]! } };
				if (change === 'replace')
					return { read: read as typeof todos, value: structuredClone(server.rows) };
				if (change === 'other') return { put: Other, value: { id: 'a' } };
				// More names than a tab remembers.
				const others = Array.from({ length: 512 }, (_, i) => `project:${i}`);
				return { invalidates: ['list', ...others] };
			};
			const ready = Promise.withResolvers<(event: TodoItem) => void>();
			const [older, tab] = tabs(
				held.transport,
				2,
				pubSubListener((_, push) => {
					ready.resolve(push);
					return () => {};
				}),
			);
			const options = { tags: ['list'], fresh: Infinity };
			const read = kind === 'view' ? { ...todoPages, ...options } : { ...todos, ...options };
			if (via === 'feed') {
				closers.push(listen(tab!, { ...todoChanges, changes: report }).subscribe(() => {}));
				await ready.promise;
			}
			held.hold();
			const first = older!.prefetch(read as typeof todos, undefined);
			await held.answered;
			const event = { ...server.rows[0]! };
			if (change === 'remove') server.rows.length = 0;
			else if (change !== 'other') server.rows[0]!.title = 'Waves';
			if (via === 'feed') (await ready.promise)(event);
			else receive(tab!, [report()]);
			await heard.promise;
			const next = tab!.prefetch(read as typeof todos, undefined);
			// A reply on this port confirms the owner saw the preceding messages.
			await tab!.read({ ...firstTodo, entities: undefined, output: schema(() => true) }).refresh();
			held.release();
			await Promise.all([first, next]);
			const { stale, value } = tab!.read(read as typeof todos).getSnapshot();
			expect(stale).toBe(false);
			expect(value).toEqual(server.rows);
			const requests = server.log.filter((entry) => entry !== 'first');
			expect(requests).toHaveLength(change === 'other' ? 1 : 2);
		},
	);

	/** More names than a tab remembers next to the todos. */
	const others = (count: number) => ({
		invalidates: Array.from({ length: count }, (_, i) => `project:${i}`),
	});
	it.each<[string, ((todo: TodoItem) => FeedChange[])?]>([
		['a second change'],
		['a change that is checked before an earlier one', (todo) => [{ put: Todo, value: todo }]],
		[
			'a change that is checked before an earlier one to it and many others',
			(todo) => [{ put: Todo, value: todo }, { read: todos, value: [todo] }, others(512)],
		],
		['a change that is checked before an earlier one to many others', () => [others(513)]],
	])(
		'opens a list with a request of its own when the last one started before %s',
		async (_, earlier) => {
			const server = createServer();
			server.rows.push({ id: 'b', title: 'Waves', done: false });
			const held = holdOneReply(server.transport);
			const checked = Promise.withResolvers<void>();
			const pushes: ((event: TodoItem) => void)[] = [];
			const [older, tab] = tabs(
				held.transport,
				2,
				pubSubListener((_, push) => {
					pushes.push(push);
					return () => {};
				}),
			);
			const applied: string[] = [];
			const put = (todo: TodoItem): FeedChange[] => [{ put: Todo, value: todo }];
			const changes = (name: string, event = todoChanges.event, report = put) =>
				listen(tab!, {
					...todoChanges,
					name,
					event,
					changes(todo) {
						applied.push(todo.id);
						return report(todo);
					},
				});
			closers.push(changes('all').subscribe(() => {}));
			if (earlier) {
				// The other feed's event reaches the tab first, but its check takes longer.
				const { '~standard': standard } = todoChanges.event;
				const validate = async (value: unknown) => {
					await checked.promise;
					return standard.validate(value);
				};
				closers.push(
					changes('slow', { '~standard': { ...standard, validate } }, earlier).subscribe(() => {}),
				);
			}
			await vi.waitFor(() => expect(pushes).toHaveLength(earlier ? 2 : 1));
			pushes.at(-1)!({ ...server.rows[1]! });
			if (!earlier) await vi.waitFor(() => expect(applied).toEqual(['b']));

			const list = { ...todos, fresh: Infinity };
			held.hold();
			const first = older!.prefetch(list, undefined);
			await held.answered;
			server.rows[0]!.title = 'Storms';
			pushes[0]!({ ...server.rows[0]! });
			await vi.waitFor(() => expect(applied.at(-1)).toBe('a'));
			checked.resolve();
			await vi.waitFor(() => expect(applied).toHaveLength(2));
			const next = tab!.prefetch(list, undefined);
			// A reply on this port confirms the owner saw the preceding messages.
			await tab!.read({ ...firstTodo, entities: undefined, output: schema(() => true) }).refresh();
			held.release();
			await Promise.all([first, next]);
			expect(tab!.read(list).getSnapshot()).toMatchObject({ stale: false, value: server.rows });
		},
	);

	it.each(['tag', 'new entity', 'unrelated'])(
		'orders a paused tab’s peer reads around an invalidation in the same millisecond (%s)',
		async (change) => {
			const clock = installTestClock();
			closers.push(() => clock.uninstall());
			const server = createServer();
			const held = holdOneReply(server.transport);
			const [a, b] = tabs(held.transport, 2);
			const list = {
				...todos,
				tags: ['list'],
				fresh: Infinity,
				entities: (rows: TodoItem[]) => (rows.length ? Todo.from(rows) : []),
			};
			if (change === 'new entity') await b!.publish(list, undefined, []);
			held.hold();
			const first = a!.prefetch(list, undefined);
			await held.answered;
			b!.invalidate([
				change === 'tag' ? 'list' : change === 'new entity' ? 'todo' : 'other',
				...Array.from({ length: 512 }, (_, i) => `project:${i}`),
			]);
			const handle = b!.read(list);
			closers.push(handle.subscribe(() => {}, { fetch: false }));
			const barrier = b!.read({ ...firstTodo, entities: undefined });
			await barrier.refresh();
			held.release();
			await first;
			await barrier.refresh();
			expect(handle.getSnapshot().value?.[0]?.title).toBe(
				change === 'unrelated' ? 'Tides' : undefined,
			);
			server.rows[0]!.title = 'Waves';
			await a!.read(list).refresh();
			await barrier.refresh();
			expect(handle.getSnapshot().value?.[0]?.title).toBe('Waves');
		},
	);

	it('keeps an edit that waits for its reload when an older list lands in another read', async () => {
		const server = createServer();
		server.rows.push({ id: 'b', title: 'Waves', done: false });
		const older = holdOneReply(server.transport);
		let reading = true;
		const [first, second] = tabs(async (request, signal) => {
			// The server stops answering reads, so only the edit itself can show.
			if (request.kind === 'read' && !reading) return new Promise(() => {});
			const reply = await older.transport(request, signal);
			const edit = request.kind === 'write' && (request.input as TodoItem).id === 'a';
			return edit && reply.ok ? { ok: true, value: reply.value } : reply;
		}, 2);
		const wider = await observed(first!.read(todoPages, { limit: 3 }));
		await observed(first!.read(todoPages, undefined));
		await observed(second!.read(todoPages, undefined));
		older.hold();
		const landing = second!.write(setDone, { id: 'b', done: true });
		await older.answered;
		reading = false;
		await first!.write(renameTodo, { id: 'a', title: 'Eddies' });
		await first!.write(setDone, { id: 'a', done: true });
		expect(wider()[0]).toEqual({ id: 'a', title: 'Eddies', done: true });

		older.release();
		await landing;
		await landed();
		expect(wider()[0]).toEqual({ id: 'a', title: 'Eddies', done: true });
	});

	it('shows in a list what a later write to every record did to one just renamed in another tab', async () => {
		const server = createServer();
		const renaming = holdOneReply(server.transport);
		const all = holdOneReply(renaming.transport);
		const [first, second] = tabs(all.transport, 2);
		const list = await observed(first!.read(todos, undefined));
		const stop = second!.read(todos, undefined).subscribe(() => {});
		closers.unshift(stop);
		await landed();
		renaming.hold();
		const renamed = first!.write(renameTodo, { id: 'a', title: 'Eddies' });
		await renaming.answered;
		all.hold();
		const finished = second!.write(setAllDone, { done: true });
		await all.answered;
		renaming.release();
		await renamed;
		// The tab that sent the write stops reading the list, so it cannot bring this one up to date.
		stop();
		all.release();
		await finished;
		await vi.waitFor(() => expect(list()).toEqual([{ id: 'a', title: 'Eddies', done: true }]));
		await landed();
		expect(list()).toEqual([{ id: 'a', title: 'Eddies', done: true }]);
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
			// The older reply, finishing last, does not take the second tab back, and the first
			// tab takes the newer value once its own older reply lands.
			expect(two()[0]!.title).toBe('Atoll');
			expect(one()[0]!.title).toBe('Atoll');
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

	it.each(['before', 'after'])(
		'shows what the server has in both tabs, although an earlier edit loses its answer %s a later one in the other tab is saved',
		async (when) => {
			const server = createServer();
			const answer = Promise.withResolvers<never>();
			const [first, second] = tabs(
				(request, signal) =>
					request.name === setDone.name ? answer.promise : server.transport(request, signal),
				2,
			);
			const one = await observed(first!.read(todos, undefined));
			const two = await observed(second!.read(todos, undefined));
			const edit = first!.write(setDone, { id: 'a', done: true });
			const lose = () => {
				answer.reject(new TypeError('Failed to fetch'));
				return expect(edit).rejects.toThrow();
			};
			await vi.waitFor(() => expect(done(two)).toBe(true));
			if (when === 'before') await lose();
			await second!.write(renameTodo, { id: 'a', title: 'Later' });
			await vi.waitFor(() => expect(one()[0]!.title).toBe('Later'));
			if (when === 'after') await lose();
			for (const shown of [one, two])
				await vi.waitFor(() => expect(shown()[0]).toMatchObject({ title: 'Later', done: false }));
		},
	);

	it('keeps an edit that loses its answer if it was sent after one in another tab was saved', async () => {
		const server = createServer();
		const sent = Promise.withResolvers<void>();
		const [first, second] = tabs(async (request, signal) => {
			if (request.name === setDone.name) throw new TypeError('Failed to fetch');
			if ((request.input as TodoItem)?.title === 'Mine') await sent.promise;
			return server.transport(request, signal);
		}, 2);
		const one = await observed(first!.read(todos, undefined));
		const two = await observed(second!.read(todos, undefined));
		const renamed = first!.write(renameTodo, { id: 'a', title: 'Mine' });
		// Waits for the first one, and so reaches the server after the other tab's.
		const edit = first!.write(setDone, { id: 'a', done: true });
		await vi.waitFor(() => expect(two()[0]!.title).toBe('Mine'));
		await second!.write(renameTodo, { id: 'a', title: 'Theirs' });
		sent.resolve();
		await renamed;
		await expect(edit).rejects.toThrow();
		await vi.waitFor(() => expect(two()[0]).toMatchObject({ title: 'Mine', done: true }));
		expect(one()[0]).toMatchObject({ title: 'Mine', done: true });
	});

	it("keeps my edit over another tab's earlier one that validates slowly here", async () => {
		const server = createServer();
		const answer = Promise.withResolvers<never>();
		const mine = Promise.withResolvers<void>();
		const owner = createDataOwner({
			async transport(request, signal) {
				if ((request.input as TodoItem)?.done) return answer.promise;
				if (request.kind === 'write') await mine.promise;
				return server.transport(request, signal);
			},
		});
		const validating = Promise.withResolvers<void>();
		const valid = Promise.withResolvers<void>();
		const slowDone = {
			...setDone,
			input: {
				'~standard': {
					version: 1 as const,
					vendor: 'test',
					validate(value: unknown) {
						if (!(value as TodoItem).done) return { value: value as TodoItem };
						validating.resolve();
						return valid.promise.then(() => ({ value: value as TodoItem }));
					},
				},
			},
		};
		const slow = contracts.map((contract) => (contract === setDone ? slowDone : contract));
		const [first, second] = [contracts, slow].map((contracts) => {
			const { port1, port2 } = new MessageChannel();
			owner.connect(port1);
			const store = createReplica(port2, { contracts });
			closers.push(() => {
				void store.dispose();
				port1.close();
			});
			return store;
		});
		const two = await observed(second!.read(todos, undefined));
		const edit = first!.write(setDone, { id: 'a', done: true });
		await validating.promise;
		const saved = second!.write(slowDone, { id: 'a', done: false });
		valid.resolve();
		await landed();
		expect(done(two)).toBe(false);
		mine.resolve();
		await saved;
		answer.reject(new TypeError('Failed to fetch'));
		await expect(edit).rejects.toThrow();
		await landed();
		expect(done(two)).toBe(false);
	});

	it('keeps an edit that is on its way when a later one in another tab is saved first', async () => {
		const server = createServer();
		const sent = Promise.withResolvers<void>();
		const [first, second] = tabs(async (request, signal) => {
			if (request.name === renameTodo.name) await sent.promise;
			return server.transport(request, signal);
		}, 2);
		const handle = first!.read(todos, undefined);
		const one = await observed(handle);
		const two = await observed(second!.read(todos, undefined));
		const renamed = first!.write(renameTodo, { id: 'a', title: 'Mine' });
		await vi.waitFor(() => expect(two()[0]!.title).toBe('Mine'));
		const shown = new Set<string | undefined>();
		const stop = handle.subscribe(() => shown.add(handle.getSnapshot().value?.[0]!.title));
		await second!.write(setDone, { id: 'a', done: true });
		await vi.waitFor(() => expect(one()[0]).toMatchObject({ title: 'Mine', done: true }));
		sent.resolve();
		await renamed;
		await vi.waitFor(() => expect(two()[0]).toMatchObject({ title: 'Mine', done: true }));
		stop();
		expect([...shown]).toEqual(['Mine']);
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
				void store.dispose();
				channel.port1.close();
				channel.port2.close();
			});
			return store;
		}

		it('reports seed rejection when selecting its entities throws', () => {
			const failure = new Error('selection failed');
			const events: DataEvent[] = [];
			closers.push(observeData((event) => events.push(event)));
			const store = createDataStore({ transport: unshared, seed: seedOf('Tides', 0) });
			closers.push(() => void store.dispose());
			const broken = {
				...list,
				entities() {
					throw failure;
				},
			};
			expect(() => store.read(broken)).toThrow(failure);
			expect(store.read(broken).getSnapshot().value).toBeUndefined();
			expect(events).toEqual(['seed_rejected']);
		});

		it('reports seed adoption even when the owner port forgets the value and throws', () => {
			const failure = new Error('offer failed');
			const events: DataEvent[] = [];
			closers.push(observeData((event) => events.push(event)));
			let receive!: (event: { data: unknown }) => void;
			const store = createReplica(
				{
					addEventListener: (_, listener) => (receive = listener),
					postMessage(message) {
						if ((message as { t: string }).t !== 'offer') return;
						expect(store.read(list).getSnapshot().value?.[0]?.title).toBe('Tides');
						void store.forget(list, undefined);
						throw failure;
					},
				},
				{ ...options, seed: seedOf('Tides', 0) },
			);
			closers.push(() => void store.dispose());
			receive({ data: { t: 'live' } });
			expect(() => store.read(list)).toThrow(failure);
			expect(store.read(list).getSnapshot().value).toBeUndefined();
			expect(events).toEqual(['seed_accepted']);
		});

		it('does not show or share a seed from a different list version', async () => {
			const server = createServer();
			const owner = createDataOwner({ transport: server.transport });
			const peer = await observed(connect(owner).read(list));
			const rendering = createDataStore({ transport: server.transport });
			await rendering.publish({ ...list, version: 'archived' }, undefined, [
				{ id: 'a', title: 'Archived', done: true },
			]);
			const events: DataEvent[] = [];
			closers.push(observeData((event) => events.push(event)));
			const tab = connect(owner, rendering.dehydrate());
			await rendering.retire();
			await tab.prefetch(list, undefined);
			expect(tab.read(list).getSnapshot().value).toEqual(server.rows);
			expect(events).toContain('seed_rejected');
			expect(peer()).toEqual(server.rows);
		});

		it('keeps a queued edit over the newer seed the writer shares on admission', async () => {
			const marker = read({ name: 'marker', output: schema<number>(Number.isInteger) });
			let revision = 0;
			const owner = createDataOwner({
				transport: async (request) => ({
					ok: true,
					value: request.kind === 'write' ? undefined : ++revision,
				}),
			});
			const verified = Promise.withResolvers<OwnerPort>();
			function tab(seed: string, pending: boolean) {
				const { port1, port2 } = new MessageChannel();
				owner.connect(port1);
				const store = createReplica(pending ? verified.promise : port2, {
					...options,
					contracts: [...options.contracts, marker],
					seed,
				});
				closers.push(() => (void store.dispose(), port1.close(), port2.close()));
				return { store, port2 };
			}
			const peer = tab(seedOf('Older', 10_000), false).store;
			const shown = peer.read(list);
			const seen = peer.read(marker);
			await seen.refresh();
			const { store, port2 } = tab(seedOf('Newer', 100), true);
			const here = store.read(list);
			const edit = store.write(setDone, { id: 'a', done: true });
			expect(here.getSnapshot().value?.[0]?.done).toBe(true);
			verified.resolve(port2);
			await edit;
			// The peer must have processed both the offer and the outcome before this later read.
			await store.read(marker).refresh();
			await vi.waitFor(() => expect(seen.getSnapshot().value).toBe(2));
			expect(shown.getSnapshot().value).toEqual([{ id: 'a', title: 'Newer', done: true }]);
		});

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

		/** A tab whose worker connection the owner takes only once `join` is called. */
		function late(owner: DataOwner, seed?: string) {
			const channel = new MessageChannel();
			const store = createReplica(channel.port2, { ...options, seed });
			closers.push(() => {
				void store.dispose();
				channel.port1.close();
				channel.port2.close();
			});
			return { store, join: () => owner.connect(channel.port1) };
		}

		it('accepts a chunk selected while frozen only after the owner confirms the account', async () => {
			const server = createServer();
			const replica = connect(createDataOwner({ transport: server.transport }));
			await replica.prefetch(firstTodo, undefined);
			const rendering = createDataStore({ transport: server.transport });
			await rendering.prefetch(list, undefined);
			const chunk = rendering.dehydrateReads([rendering.read(list)]);
			await rendering.retire();

			const held = replica.read(firstTodo);
			const empty = replica.dehydrateReads([]);
			expect(replica.dehydrateReads([held])).not.toBe(empty);
			document.dispatchEvent(new Event('freeze'));
			expect(replica.dehydrateReads([held])).toBe(empty);
			const handle = replica.read(list);
			const accept = replica.seedReceiver([handle]);
			accept(chunk);
			document.dispatchEvent(new Event('resume'));
			await vi.waitFor(() => expect(replica.read(firstTodo).getSnapshot().status).toBe('ready'));
			expect(handle.getSnapshot().status).toBe('pending');
			accept(chunk);
			expect(handle.getSnapshot().value?.[0]?.title).toBe('Tides');
		});

		it('reloads the first streamed read after 512 more without joining an older request', async () => {
			const server = createServer();
			const { transport, release } = held(server);
			const owner = createDataOwner({ transport });
			const peer = connect(owner);
			const replica = connect(owner);
			const rendering = createDataStore({ transport: server.transport });
			const page = read({
				name: 'page',
				input: schema<number>(Number.isInteger),
				output: list.output,
			});
			const ids = Array.from({ length: 512 }, (_, i) => i);
			try {
				const pending = peer.prefetch(list, undefined);
				await vi.waitFor(() => expect(server.log).toEqual(['list']));
				server.rows[0]!.title = 'Rendered';
				await rendering.publish(list, undefined, server.rows);
				await Promise.all(ids.map((i) => rendering.publish(page, i, [])));
				const handle = replica.read(list);
				replica.seedReceiver([handle, ...ids.map((i) => replica.read(page, i))])(
					rendering.dehydrateReads([
						rendering.read(list),
						...ids.map((i) => rendering.read(page, i)),
					]),
				);
				expect(handle.getSnapshot().value?.[0]?.title).toBe('Rendered');
				server.rows[0]!.title = 'Live';
				replica.invalidate(['todo']);
				const latest = replica.prefetch(list, undefined);
				await vi.waitFor(() => expect(server.log).toEqual(['list', 'list']));
				release();
				await Promise.all([pending, latest]);
				expect(handle.getSnapshot().value?.[0]?.title).toBe('Live');
			} finally {
				release();
				await rendering.retire();
			}
		});

		it.each(['another input', 'eviction'])(
			'avoids an older shared load after streaming a view through %s',
			async (route) => {
				const server = createServer();
				const held = holdOneReply(server.transport);
				const owner = createDataOwner({ transport: held.transport });
				const peer = connect(owner);
				const replica = connect(owner);
				const rendering = createDataStore({ transport: server.transport });
				const page = { ...todoPages, keep: route === 'eviction' ? 10 : Infinity, fresh: Infinity };
				try {
					held.hold();
					const pending = peer.prefetch(page, undefined);
					await held.answered;
					server.rows[0]!.title = 'Rendered';
					await rendering.prefetch(page, undefined);
					const handle = replica.read(page);
					replica.seedReceiver([handle])(rendering.dehydrateReads([rendering.read(page)]));
					expect(handle.getSnapshot().value?.[0]?.title).toBe('Rendered');
					if (route === 'eviction')
						await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('pending'));
					server.rows[0]!.title = 'Live';
					const input = route === 'eviction' ? undefined : { offset: 0, limit: 2 };
					closers.push(replica.read(page, input).subscribe(() => {}, { fetch: false }));
					const latest = replica.prefetch(page, input);
					await vi.waitFor(() => expect(server.log).toHaveLength(3));
					held.release();
					await Promise.all([pending, latest]);
					expect(replica.read(page, input).getSnapshot().value?.[0]?.title).toBe('Live');
				} finally {
					held.release();
					await rendering.retire();
				}
			},
		);

		it('seeds an open replica without replacing a live peer value', async () => {
			const server = createServer();
			const owner = createDataOwner({ transport: server.transport });
			const peer = await observed(connect(owner).read(list));
			const replica = connect(owner);
			const handle = replica.read(list);
			const accept = replica.seedReceiver([handle]);
			const rendering = createDataStore({ transport: server.transport });
			await rendering.publish(list, undefined, [{ ...server.rows[0], title: 'Rendered' }]);
			const chunk = rendering.dehydrateReads([rendering.read(list)]);
			accept(chunk);
			expect(handle.getSnapshot().value?.[0]?.title).toBe('Rendered');
			await replica.prefetch(list, undefined);
			await replica.prefetch(firstTodo, undefined);
			expect(server.log).toEqual(['list', 'first']);
			expect(peer()[0]?.title).toBe('Tides');
			await replica.dispose();
			accept(chunk);
			expect(handle.getSnapshot().value).toBeUndefined();
			await rendering.retire();
		});

		it('dates a load from when its owner sent it, so a seed rendered while it waited is older', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			try {
				const server = createServer();
				const owner = createDataOwner({ transport: server.transport });
				const waiting = late(owner);
				const loaded = waiting.store.prefetch(list, undefined);
				// A page renders 1.5 s in, the title changes, and the load is sent at 3 s.
				vi.setSystemTime(Date.now() + 3_000);
				server.rows[0]!.title = 'Atoll';
				waiting.join();
				await loaded;
				const seeded = await observed(connect(owner, seedOf('Tides', 1_500)).read(list));
				await vi.waitFor(() => expect(seeded()[0]!.title).toBe('Atoll'));
				expect(waiting.store.read(list).getSnapshot().value?.[0]?.title).toBe('Atoll');
				expect(server.log).toEqual(['list']);
			} finally {
				vi.useRealTimers();
			}
		});

		it.each([
			['once the load lands', false],
			['before the tab asked, then a page rendered earlier', true],
		])(
			'orders a load that joined a read in flight by when that read started, so a page rendered since wins in every tab: it connects %s',
			async (_, early) => {
				vi.useFakeTimers({ toFake: ['Date'] });
				try {
					const server = createServer();
					const { transport, release } = held(server);
					const owner = createDataOwner({ transport });
					const first = connect(owner);
					const started = first.prefetch(list, undefined);
					// Polled on real timers: `vi.waitFor` would move the faked clock.
					while (server.log.length === 0) await new Promise((resolve) => setTimeout(resolve, 1));
					const readAt = Date.now();
					server.rows[0]!.title = 'Atoll';
					const page = (title: string, renderedAt: number) =>
						observed(connect(owner, seedOf(title, Date.now() - renderedAt)).read(list));
					const pages: (() => TodoItem[])[] = [];
					// A page renders a second after the read started.
					vi.setSystemTime(readAt + 1_500);
					if (early) pages.push(await page('Atoll', readAt + 1_000));
					// Two seconds in, another tab asks for the list and shares the read in flight.
					vi.setSystemTime(readAt + 2_000);
					const { port1, port2 } = new MessageChannel();
					owner.connect(port1);
					const asked = new Promise<void>((resolve) =>
						port1.addEventListener('message', ({ data }) => data.t === 'request' && resolve()),
					);
					const second = createReplica(port2, options);
					closers.push(() => {
						void second.retire();
						port1.close();
						port2.close();
					});
					const joined = second.prefetch(list, undefined);
					await asked;
					release();
					await Promise.all([started, joined]);
					// The page connects now, or one older than every copy has each tab offer its own.
					vi.setSystemTime(readAt + 3_000);
					pages.push(await (early ? page('Shoal', readAt - 2_000) : page('Atoll', readAt + 1_000)));
					const titles = () => [
						...[first, second].map((tab) => tab.read(list).getSnapshot().value?.[0]?.title),
						...pages.map((value) => value()[0]!.title),
					];
					await vi.waitFor(() => expect(titles()).toEqual(titles().map(() => 'Atoll')));
					expect(server.log).toEqual(['list']);
				} finally {
					vi.useRealTimers();
				}
			},
		);

		it.each([
			['before', [{ id: 'a', title: 'Tides', done: true }], true],
			['after', [{ id: 'a', title: 'Atoll', done: true }], false],
		] as const)(
			'shows the newer of an edit it confirmed and a seed a tab offers once it connects: a page rendered %s the edit',
			async (when, shown, stale) => {
				vi.useFakeTimers({ toFake: ['Date'] });
				try {
					const server = createServer();
					const owner = createDataOwner({ transport: server.transport });
					const editor = connect(owner);
					await editor.prefetch(list, undefined);
					/** A page the server renders a second later, which hydrates before its worker connects. */
					const page = async () => {
						vi.setSystemTime(Date.now() + 1_000);
						const rendered = createDataStore({ transport: server.transport });
						await rendered.prefetch(list, undefined);
						const tab = late(owner, rendered.dehydrate());
						await rendered.dispose();
						expect(tab.store.read(list).getSnapshot().status).toBe('ready');
						return tab;
					};
					const early = when === 'before' ? await page() : null;
					vi.setSystemTime(Date.now() + 1_000);
					await editor.write(setDone, { id: 'a', done: true });
					server.rows[0]!.title = 'Atoll';
					const tab = early ?? (await page());
					tab.join();
					await new Promise((resolve) => setTimeout(resolve, 50));
					await vi.waitFor(() =>
						expect(editor.read(list).getSnapshot()).toMatchObject({ value: shown, stale }),
					);
					expect(server.rows[0]!.done).toBe(true);
					expect(writeCount(server.log)).toBe(1);
				} finally {
					vi.useRealTimers();
				}
			},
		);

		it.each([
			['before', 41, 42],
			['after', 43, 43],
		] as const)(
			'keeps the newer of a bundled write reply and a seed rendered %s confirmation, even if validation finishes later',
			async (when, renderedValue, expected) => {
				const validating = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const output: StandardSchema<unknown, number> = {
					'~standard': {
						version: 1,
						vendor: 'test',
						validate(value) {
							if (typeof value !== 'number') return { issues: [{ message: 'Expected a number' }] };
							if (value !== 42) return { value };
							validating.resolve();
							return release.promise.then(() => ({ value }));
						},
					},
				};
				const item = read({ name: 'item', tags: ['item'], output, fresh: 60_000 });
				const marker = read({ name: 'marker', output });
				const update = write({ name: 'update', input: output, output, invalidates: ['item'] });
				let loads = 0;
				const owner = createDataOwner({
					transport: async (request) => {
						if (request.kind === 'write')
							return {
								ok: true,
								value: 1,
								refreshed: request.refresh?.map((r) => ({ ...r, value: 42 })) ?? [],
							};
						if (request.name === item.name) loads++;
						return { ok: true, value: 0 };
					},
				});
				function tab(seed?: string) {
					const { port1, port2 } = new MessageChannel();
					owner.connect(port1);
					const store = createReplica(port2, { contracts: [item, marker, update], seed });
					closers.push(() => (void store.dispose(), port1.close(), port2.close()));
					return store;
				}
				const rendered = createDataStore({
					transport: async () => ({ ok: true, value: renderedValue }),
				});
				vi.useFakeTimers({ toFake: ['Date'] });
				try {
					const editor = tab();
					const shown = editor.read(item);
					closers.push(shown.subscribe(() => {}));
					await editor.prefetch(item, undefined);
					expect(shown.getSnapshot().value).toBe(0);
					if (when === 'before') await rendered.prefetch(item, undefined);
					vi.setSystemTime(Date.now() + 10);
					await editor.write(update, 1);
					await validating.promise;
					vi.setSystemTime(Date.now() + 10);
					if (when === 'after') await rendered.prefetch(item, undefined);
					vi.setSystemTime(Date.now() + 10);
					release.resolve();
					await editor.read(marker).refresh();
					expect(shown.getSnapshot().value).toBe(42);
					vi.setSystemTime(Date.now() + 10);
					const seeded = tab(rendered.dehydrate());
					expect(seeded.read(item).getSnapshot().value).toBe(renderedValue);
					for (const store of [seeded, editor, seeded, editor, seeded])
						await store.read(marker).refresh();
					for (const store of [editor, seeded])
						expect(store.read(item).getSnapshot()).toMatchObject({ value: expected, stale: false });
					expect(loads).toBe(1);
				} finally {
					release.resolve();
					vi.useRealTimers();
					await rendered.dispose();
				}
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
				void store.dispose();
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

		it('keeps an edit it confirmed over another tab’s value read before it, and takes one read after it', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			try {
				const { store, post } = playedOwner(() => titled('Tides'), [...contracts, list]);
				await store.prefetch(list, undefined);
				const before = Date.now() + 1_000;
				vi.setSystemTime(Date.now() + 2_000);
				await store.write(setDone, { id: 'a', done: true });
				const value = { t: 'value', name: list.name, input: undefined };
				post({ ...value, value: titled('Atoll'), at: before });
				await new Promise((resolve) => setTimeout(resolve, 20));
				expect(store.read(list).getSnapshot()).toMatchObject({
					value: [{ title: 'Tides', done: true }],
					stale: true,
				});
				post({ ...value, value: [{ id: 'a', title: 'Atoll', done: true }], at: Date.now() + 1 });
				await vi.waitFor(() =>
					expect(store.read(list).getSnapshot()).toMatchObject({
						value: [{ title: 'Atoll', done: true }],
						stale: false,
					}),
				);
			} finally {
				vi.useRealTimers();
			}
		});

		it.each([
			['put', 0],
			['put', 1],
			['remove', 0],
			['remove', 1],
		] as const)(
			'keeps a local feed %s when the peer request began %i ms earlier',
			async (change, gap) => {
				vi.useFakeTimers({ toFake: ['Date', 'performance'] });
				const barrier = read({ name: 'barrier', output: schema<number>((value) => value === 0) });
				const declared = [todoPages, barrier];
				const old = { id: 'a', title: 'Tides', done: false };
				const edited = { ...old, title: 'Reef' };
				const fresh = { ...old, title: 'Atoll' };
				const started = Promise.withResolvers<void>();
				const reply = Promise.withResolvers<DataReply>();
				let calls = 0;
				const owner = createDataOwner({
					contracts: declared,
					async transport({ name }) {
						if (name === barrier.name) return { ok: true, value: 0 };
						if (++calls === 1) return { ok: true, value: [old] };
						if (calls === 2) {
							started.resolve();
							return reply.promise;
						}
						return { ok: true, value: [fresh] };
					},
				});
				const peers = Array.from({ length: 2 }, () => {
					const { port1, port2 } = new MessageChannel();
					owner.connect(port1);
					const store = createReplica(port2, { contracts: declared });
					closers.push(() => {
						void store.dispose();
						port1.close();
						port2.close();
					});
					return store;
				});
				const [editor, reader] = peers;
				try {
					await editor!.prefetch(todoPages, { offset: 0 });
					const shown = editor!.read(todoPages, { offset: 0 });
					const reading = reader!.read(todoPages, { offset: 0 }).refresh();
					await started.promise;
					vi.setSystemTime(Date.now() + gap);
					if (change === 'put') receive(editor!, [{ put: Todo, value: edited }]);
					else receive(editor!, [{ remove: Todo, id: old.id }]);
					const expected = change === 'put' ? [edited] : [];
					expect(shown.getSnapshot().value).toEqual(expected);
					reply.resolve({ ok: true, value: [old] });
					await reading;
					// The barrier arrives after the peer value on the same message port.
					await editor!.read(barrier).refresh();
					expect(shown.getSnapshot().value).toEqual(expected);
					// A read in a later millisecond still replaces the locally edited copy.
					vi.setSystemTime(Date.now() + 1);
					await reader!.read(todoPages, { offset: 0 }).refresh();
					await editor!.read(barrier).refresh();
					expect(shown.getSnapshot().value).toEqual([fresh]);
				} finally {
					reply.resolve({ ok: true, value: [old] });
					vi.useRealTimers();
				}
			},
		);

		it('takes a value another tab reads after its own refresh lands, in the same millisecond', async () => {
			vi.useFakeTimers({ toFake: ['Date'] });
			try {
				const server = createServer();
				const owner = createDataOwner({ transport: server.transport });
				const [first, second] = [connect(owner), connect(owner)];
				const shown = await observed(first.read(list));
				await observed(second.read(list));
				await first.read(list).refresh();
				server.rows[0]!.title = 'Atoll';
				await second.read(list).refresh();
				await vi.waitFor(() => expect(shown()[0]!.title).toBe('Atoll'));
			} finally {
				vi.useRealTimers();
			}
		});

		const cache = () => ({
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			delay: 0,
		});
		/** A tab sharing the account's cache, on a port `owner` serves, if given. */
		function cachedTab(owner: DataOwner | null, persist: PersistOptions, seed?: string) {
			const channel = new MessageChannel();
			owner?.connect(channel.port1);
			const store = createReplica(channel.port2, { ...options, seed, persist });
			closers.push(() => {
				void store.dispose();
				channel.port1.close();
				channel.port2.close();
			});
			return { store, port: channel.port1 };
		}
		/** What an offline store finds of `contract` in the cache. */
		async function cached<T>(persist: PersistOptions, contract: Read<void, T>) {
			const offline = createDataStore({ transport: unshared, persist });
			try {
				await offline.prefetch(contract, undefined);
				return offline.read(contract).getSnapshot().value;
			} finally {
				await offline.dispose();
			}
		}
		const marker = read({
			name: 'marker',
			output: schema<string>((value) => typeof value === 'string'),
			fresh: 60_000,
		});

		it('saves a seed another tab offers in the tab that takes it', async () => {
			const server = createServer();
			server.rows[0]!.title = 'Atoll';
			const persist = cache();
			const owner = createDataOwner({ transport: server.transport, persist: () => persist });
			const older = await observed(cachedTab(owner, persist).store.read(list));
			await new Promise((resolve) => setTimeout(resolve, 5));
			// The seeded tab keeps no cache, so only the tab that takes its seed can save it.
			await observed(connect(owner, seedOf('Lagoon', 0)).read(list));
			await vi.waitFor(() => expect(older()[0]!.title).toBe('Lagoon'));
			await vi.waitFor(async () =>
				expect((await cached(persist, list))?.[0]!.title).toBe('Lagoon'),
			);
		});

		it.each([
			['takes its offer', false],
			['has left', true],
		] as const)(
			'keeps a seed forgotten before its tab connected out of the cache while another tab %s',
			async (_, left) => {
				const server = createServer();
				server.rows[0]!.title = 'Atoll';
				const persist = cache();
				const owner = createDataOwner({ transport: server.transport, persist: () => persist });
				const other = cachedTab(owner, persist).store;
				const older = await observed(other.read(list));
				if (left) await other.dispose();
				await new Promise((resolve) => setTimeout(resolve, 5));
				server.rows[0]!.title = 'Reef';
				// The owner serves this tab's port late: the offer of its seed waits there, ahead of the erase.
				const { store, port } = cachedTab(null, persist, seedOf('Lagoon', 0));
				expect(store.read(list).getSnapshot().value?.[0]!.title).toBe('Lagoon');
				const erased = store.forget(list, undefined);
				owner.connect(port);
				await erased;
				if (!left) {
					await vi.waitFor(() => expect(older()[0]!.title).toBe('Lagoon'));
					// The other tab's saves land in order: once this one is in the cache, any before it are.
					await other.publish(marker, undefined, 'Marker');
					await vi.waitFor(async () => expect(await cached(persist, marker)).toBe('Marker'));
				}
				expect(await cached(persist, list)).toBeUndefined();
				// A new tab restores nothing, so it loads the read.
				const fresh = await observed(cachedTab(owner, persist).store.read(list));
				expect(fresh()[0]!.title).toBe('Reef');
				expect(server.log).toEqual(['list', 'list']);
			},
		);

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

		it.each([
			['10 ms before', 10],
			['in the same millisecond as', 0],
		] as const)(
			'keeps an edit it confirmed over a read another tab started %s it, after a burst of reads',
			async (_, gap) => {
				vi.useFakeTimers({ toFake: ['Date'] });
				try {
					const server = createServer();
					const { transport, release } = held(server);
					const owner = createDataOwner({ transport });
					const editor = connect(owner);
					const loading = editor.prefetch(list, undefined);
					await vi.waitFor(() => expect(server.log).toEqual(['list']));
					release();
					await loading;
					vi.setSystemTime(Date.now() + 1_000);
					const reader = connect(owner);
					await Promise.all(
						Array.from({ length: 20 }, (_, offset) => reader.prefetch(todoPages, { offset })),
					);
					// The same list under a contract that selects no records, which the edit leaves loading.
					const plain = read({ name: list.name, output: list.output });
					const lists = () => server.log.filter((entry) => entry === 'list').length;
					const older = reader.prefetch(plain, undefined);
					// Polled on real timers: `vi.waitFor` would move the faked clock past the burst.
					while (lists() < 2) await new Promise((resolve) => setTimeout(resolve, 1));
					vi.setSystemTime(Date.now() + gap);
					await editor.write(setDone, { id: 'a', done: true });
					release();
					await older;
					await new Promise((resolve) => setTimeout(resolve, 20));
					expect(editor.read(list).getSnapshot()).toMatchObject({
						value: [{ done: true }],
						stale: true,
					});
					// A read started in the next millisecond replaces the value.
					vi.setSystemTime(Date.now() + 1);
					const newer = reader.read(plain).refresh();
					await vi.waitFor(() => expect(lists()).toBe(3));
					release();
					await newer;
					await vi.waitFor(() =>
						expect(editor.read(list).getSnapshot()).toMatchObject({
							value: [{ done: true }],
							stale: false,
						}),
					);
				} finally {
					vi.useRealTimers();
				}
			},
		);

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

		it('reloads a rejected seed without joining a request from before a removal', async () => {
			const server = createServer();
			const pending = holdOneReply(server.transport);
			const owner = createDataOwner({ transport: pending.transport });
			const first = connect(owner);
			const second = connect(owner, seedOf('Tides', 0));
			pending.hold();
			const older = first.prefetch(list, undefined);
			await pending.answered;

			server.rows.length = 0;
			receive(second, [{ remove: Todo, id: 'a' }]);
			const newer = second.prefetch(list, undefined);
			await vi.waitFor(() => expect(server.log).toEqual(['list', 'list']));
			pending.release();
			await Promise.all([older, newer]);
			expect(second.read(list).getSnapshot().value).toEqual([]);
		});

		it('keeps an older peer reply out of a paused list after rejecting its empty seed', async () => {
			const server = createServer();
			const pending = holdOneReply(server.transport);
			const owner = createDataOwner({ transport: pending.transport });
			const first = connect(owner);
			pending.hold();
			const older = first.prefetch(list, undefined);
			await pending.answered;

			server.rows.length = 0;
			const rendering = createDataStore({ transport: server.transport });
			await rendering.prefetch(list, undefined);
			const second = connect(owner, rendering.dehydrate());
			await rendering.retire();
			receive(second, [{ remove: Todo, id: 'a' }]);
			const paused = second.read(list);
			closers.push(paused.subscribe(() => {}, { fetch: false }));

			// Round trips on the same port bracket delivery of the older list.
			await second.prefetch(todoPages, undefined);
			pending.release();
			await older;
			await second.read(todoPages).refresh();
			await second.prefetch(list, undefined);
			expect(paused.getSnapshot().value).toEqual([]);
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

	describe('a feed position another tab saved', () => {
		/** Names no records, so only its tag ties it to the feed. */
		const titles = read({
			name: 'todos.titles',
			output: schema<string[]>(Array.isArray),
			tags: ['todo'],
		});

		/** Two todos behind a source that replays what followed a cursor, and tabs that share a cache. */
		function setup(storage: PersistentStorage = memoryStorage()) {
			const server = createServer();
			server.rows.push({ id: 'b', title: 'Reeds', done: false });
			const events: TodoItem[] = [];
			const asked: Array<string | null> = [];
			let wake = Promise.withResolvers<void>();
			const source: Listener = async function* ({ cursor }, signal) {
				asked.push(cursor);
				const ended = new Promise((resolve) => signal.addEventListener('abort', resolve));
				let sent = cursor === null ? events.length : Number(cursor);
				yield { cursor: String(sent) };
				while (!signal.aborted) {
					while (sent < events.length) {
						const event = events[sent++]!;
						yield { event, id: String(sent), cursor: String(sent) };
					}
					await Promise.race([wake.promise, ended]);
				}
			};
			const persist: PersistOptions = {
				storage,
				partition: 'ada',
				key: 'a session secret of at least sixteen bytes',
				delay: 0,
			};
			const held = holdOneReply(async (request, signal) => {
				if (request.kind !== 'read' || request.name !== titles.name)
					return server.transport(request, signal);
				server.log.push('titles');
				return { ok: true, value: server.rows.map((row) => row.title) };
			});
			const serve = () =>
				createDataOwner({ transport: held.transport, listen: source, persist: () => persist });
			const portOf = (owner: DataOwner) => {
				const { port1, port2 } = new MessageChannel();
				owner.connect(port1);
				closers.push(() => (port1.close(), port2.close()));
				return Promise.resolve(createOwnerPort('ada', port2));
			};
			const owner = serve();
			return {
				server,
				held,
				asked,
				serve,
				portOf,
				open(seed?: string, port = portOf(owner)) {
					const store = createReplica(port, {
						contracts: [...contracts, titles],
						persist,
						seed,
					});
					closers.push(() => void store.dispose());
					return store;
				},
				async hear(store: DataStore) {
					const changes = listen(store, todoChanges);
					const leave = changes.subscribe(() => {});
					closers.push(leave);
					await vi.waitFor(() => expect(changes.getSnapshot().status).toBe('live'));
					await landed();
					return leave;
				},
				/** Change a title, tell the feed, and leave a listening tab time to save the position. */
				async rename(index: number, title: string) {
					server.rows[index]!.title = title;
					events.push({ ...server.rows[index]! });
					wake.resolve();
					wake = Promise.withResolvers();
					await landed();
				},
				loads: () => server.log.filter((entry) => entry === 'list').length,
			};
		}
		const kept = { ...todos, fresh: 60_000 };

		it.each([
			['the other tab still listens', 'loaded', [null]],
			['the other tab has left', 'loaded', [null, '1']],
			['the other tab still listens', 'restored', [null]],
			['a new owner serves both tabs', 'loaded', [null, '1']],
		] as const)(
			'reloads a list from before that position and misses nothing after it when %s (list %s)',
			async (when, origin, asked) => {
				const { server, open, serve, portOf, hear, rename, loads, ...source } = setup();
				const first = open();
				await observed(first.read(todos));
				const leave = await hear(first);
				const second = open();
				const before = loads();
				const list = await observed(second.read(origin === 'restored' ? kept : todos));
				// A saved copy can show before the load it leads to is sent.
				await vi.waitFor(() => expect(loads() - before).toBe(origin === 'restored' ? 0 : 1));
				await rename(0, 'Atoll');
				if (when === 'the other tab has left') {
					leave();
					await landed();
					await rename(1, 'Reef');
				} else if (when === 'a new owner serves both tabs') {
					const next = serve();
					for (const store of [second, first]) store.reconnect(portOf(next));
					await landed();
				}
				expect(list()[0]!.title).toBe('Tides');
				const earlier = loads();
				await hear(second);
				await vi.waitFor(() => expect(list()).toEqual(server.rows));
				await landed();
				expect(loads() - earlier).toBe(1);
				expect(source.asked).toEqual(asked);
			},
		);

		it('loads nothing again in a tab opened after it was saved', async () => {
			const { open, hear, rename, loads } = setup();
			const first = open();
			await observed(first.read(todos));
			await hear(first);
			await rename(0, 'Atoll');
			const second = open();
			const list = await observed(second.read(kept));
			const before = loads();
			await hear(second);
			expect(list()[0]!.title).toBe('Atoll');
			expect(loads()).toBe(before);
		});

		it('loads each saved read once when the feed connects half a second after them', async () => {
			const { server, open, hear, rename } = setup();
			const page = { ...todoPages, fresh: 60_000 };
			const show = (store: DataStore) =>
				Promise.all([observed(store.read(kept)), observed(store.read(page))]);
			const first = open();
			await show(first);
			await hear(first);
			const second = open();
			const before = server.log.length;
			const shown = await show(second);
			await rename(0, 'Atoll');
			await new Promise((resolve) => setTimeout(resolve, 480));
			await hear(second);
			await rename(1, 'Reef');
			await vi.waitFor(() => {
				for (const value of shown) expect(value()).toEqual(server.rows);
			});
			await landed();
			expect(server.log).toHaveLength(before + 2);
		});

		it.each(['one tab', 'a tab next to another', 'a tab whose owner was replaced'])(
			'loads nothing when a page opened later in %s shows a saved list and listens',
			async (where) => {
				const { server, open, serve, portOf, hear, rename } = setup();
				const first = open();
				await observed(first.read(kept));
				await hear(first);
				await rename(0, 'Atoll');
				const alone = where !== 'a tab next to another';
				if (alone) await first.dispose();
				const second = open();
				await landed();
				if (!alone) await rename(1, 'Reef');
				if (where === 'a tab whose owner was replaced') {
					second.reconnect(portOf(serve()));
					await landed();
				}
				const before = server.log.length;
				const list = observed(second.read(kept));
				await hear(second);
				expect((await list)()).toEqual(server.rows);
				expect(server.log).toHaveLength(before);
			},
		);

		it('leaves the saved copy of a page it never opened alone', async () => {
			const { server, open, serve, portOf, hear, rename } = setup();
			const page = { ...todoPages, fresh: 60_000 };
			const first = open();
			await Promise.all([observed(first.read(kept)), observed(first.read(page))]);
			await hear(first);
			const second = open();
			const list = await observed(second.read(kept));
			await rename(0, 'Atoll');
			await hear(second);
			await vi.waitFor(() => expect(list()).toEqual(server.rows));
			await landed();
			await Promise.all([first.dispose(), second.dispose()]);

			const next = open(undefined, portOf(serve()));
			const before = server.log.length;
			await observed(next.read(page));
			await landed();
			expect(next.read(page).getSnapshot()).toMatchObject({ value: server.rows, stale: false });
			expect(server.log).toHaveLength(before);
		});

		it.each([
			['list', todos],
			['titles', titles],
		])('checks a load of the %s that was still on its way', async (_, contract) => {
			const { server, held, open, hear, rename } = setup();
			const shown = contract as Read<void, unknown>;
			const first = open();
			await observed(first.read(shown));
			await hear(first);
			const second = open();
			await landed();
			held.hold();
			const value = await observed(second.read(shown));
			await held.answered;
			await rename(0, 'Atoll');
			const before = server.log.length;
			await hear(second);
			held.release();
			await vi.waitFor(() => expect(JSON.stringify(value())).toContain('Atoll'));
			await landed();
			expect(server.log).toHaveLength(before + 1);
		});

		it('does not join a request another tab started before that position', async () => {
			const { server, held, open, hear, rename, loads } = setup();
			const [first, second, third] = [open(), open(), open()];
			await observed(first.read(firstTodo));
			await hear(first);
			held.hold();
			// This tab does not listen, so its request goes on when the change arrives.
			closers.push(third.read(todos).subscribe(() => {}));
			await held.answered;
			await rename(0, 'Atoll');
			await hear(second);
			const loading = observed(second.read(todos));
			await landed();
			held.release();
			expect((await loading)()).toEqual(server.rows);
			expect(loads()).toBe(2);
		});

		it.each(['before', 'after'])(
			'reloads only what a server-rendered page at that position restored, its own read shown %s',
			async (when) => {
				const { server, open, hear, rename } = setup();
				const saved = { ...firstTodo, fresh: 60_000 };
				const rendered = { ...titles, fresh: 60_000 };
				const first = open();
				await observed(first.read(saved));
				await hear(first);
				// The server rendered the page after the change, which the first tab still waits for.
				const second = open(
					devalue.stringify({
						reads: [{ name: titles.name, value: ['Atoll', 'Reeds'], age: 0 }],
						cursors: [[todoChanges.name + '\nundefined', '1']],
					}),
				);
				if (when === 'before') await observed(second.read(rendered));
				const one = await observed(second.read(saved));
				expect(one().todo.title).toBe('Tides');
				await rename(0, 'Atoll');
				const before = server.log.length;
				await hear(second);
				await vi.waitFor(() => expect(one().todo.title).toBe('Atoll'));
				const shown = await observed(second.read(rendered));
				await landed();
				expect(shown()).toEqual(['Atoll', 'Reeds']);
				expect(server.log.slice(before)).toEqual(['first']);
			},
		);

		it('loads nothing again where the storage keeps no position', async () => {
			const broken = { ...memoryStorage(), index: () => Promise.reject(new Error('blocked')) };
			const { open, hear, rename, loads } = setup(broken);
			const [first, second] = [open(), open()];
			await observed(first.read(todos));
			await hear(first);
			await observed(second.read(todos));
			await rename(0, 'Atoll');
			const before = loads();
			await hear(second);
			expect(loads()).toBe(before);
		});

		it('reloads a server-rendered page at another position once before it connects', async () => {
			const { server, open, hear, rename, loads } = setup();
			const first = open();
			await observed(first.read(todos));
			const leave = await hear(first);
			const second = open(
				devalue.stringify({ reads: [], cursors: [[todoChanges.name + '\nundefined', '0']] }),
			);
			const list = await observed(second.read(todos));
			await rename(0, 'Atoll');
			leave();
			await landed();
			const invalidated = vi.spyOn(second, 'invalidate');
			const before = loads();
			await hear(second);
			expect(list()).toEqual(server.rows);
			expect(invalidated).toHaveBeenCalledTimes(1);
			await landed();
			// Once for the position, and once for the change the source sends again after the page's.
			expect(loads() - before).toBe(2);
		});
	});

	it.each([
		['retire', 'save'],
		['retire', 'retire'],
		['dispose', 'save'],
		['dispose', 'disconnect'],
		['dispose', 'close'],
	] as const)(
		'ends a connected tab on %s when its port throws at the %s, and sends no queued edit',
		async (end, step) => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			const server = createServer();
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let inFlight: string | undefined;
			const persist = {
				storage: memoryStorage(),
				partition: 'ada',
				key: 'a session secret of at least sixteen bytes',
			};
			const owner = createDataOwner({
				transport: async (request, signal) => {
					if (request.kind === 'write') {
						inFlight = request.operationId;
						started.resolve();
						await release.promise;
					}
					return server.transport(request, signal);
				},
				persist: () => persist,
			});
			const { port1, port2 } = new MessageChannel();
			owner.connect(port1);
			const failure = new Error('port unavailable');
			let failing: string | undefined;
			let closed = false;
			const fail = (at: string) => {
				if (at !== failing) return;
				failing = undefined;
				throw failure;
			};
			const store = createReplica(
				{
					postMessage(message) {
						const { t, op } = message as { t: string; op?: string };
						fail(t === 'persist' ? op! : t);
						port2.postMessage(message);
					},
					addEventListener: (type, listener) => port2.addEventListener(type, listener),
					start: () => port2.start(),
					close: () => ((closed = true), fail('close'), port2.close()),
				},
				{ ...replicaOptions, persist },
			);
			closers.push(() => (void store.dispose(), port1.close(), port2.close()));
			const other = new MessageChannel();
			owner.connect(other.port1);
			const peer = createReplica(other.port2, { ...replicaOptions, persist });
			closers.push(() => (void peer.dispose(), other.port1.close(), other.port2.close()));
			try {
				await observed(store.read(todos));
				await observed(peer.read(todos));
				const first = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
				const second = store.write(setDone, { id: 'a', done: false }).catch((error) => error);
				await started.promise;
				// The save waits for the next task, so shutting down sends it.
				await store.publish(todos, undefined, [{ id: 'a', title: 'Latest', done: false }]);
				failing = step;
				expect(() => store[end]()).toThrow(failure);
				expect(store.retired).toBe(true);
				// A disposed tab closes its port whatever threw; a signing-out one keeps asking on it.
				expect(closed).toBe(end === 'dispose');
				release.resolve();
				const errors = (await Promise.all([first, second])) as DataRetiredError[];
				for (const error of errors) expect(error).toBeInstanceOf(DataRetiredError);
				expect(inFlight).toBeDefined();
				expect(errors.map((error) => error.operationId)).toEqual([inFlight, undefined]);
				expect(server.log).not.toContain('setDone false');
				if (end === 'retire') {
					// The sign-out reaches the owner all the same, if need be when it is asked again.
					await vi.advanceTimersByTimeAsync(5_000);
					await vi.waitFor(() => expect(peer.retired).toBe(true));
				}
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it('disposes a replica whose disconnect fails instead of falling back to a local store', async () => {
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
		const store = createReplica(port2, {
			contracts: [todos],
			fallbackOwner: () => createDataOwner({ transport }),
			persist,
		});
		closers.push(() => (void store.dispose(), port1.close(), port2.close()));
		const failure = new Error('port unavailable');
		vi.spyOn(port2, 'postMessage').mockImplementationOnce(() => {
			throw failure;
		});
		expect(() => store.dispose()).toThrow(failure);
		expect(store.retired).toBe(true);
		expect(() => store.forget(todos, undefined)).toThrow(DataRetiredError);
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

	it('reports a failed cache erase through the owner and lets the caller retry', async () => {
		const storage = memoryStorage();
		const persist = {
			storage,
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			delay: 0,
		};
		const [store] = tabs(createServer().transport, 1, undefined, persist);
		async function saved() {
			const offline = createDataStore({ transport: unshared, persist });
			try {
				await offline.prefetch(todos, undefined);
				return offline.read(todos).getSnapshot().value;
			} finally {
				await offline.dispose();
			}
		}
		await store!.prefetch(todos, undefined);
		await vi.waitFor(async () => expect((await saved())?.[0]?.title).toBe('Tides'));
		// The failure itself cannot cross a message port.
		const commit = storage.commit.bind(storage);
		const fail = vi.spyOn(storage, 'commit').mockImplementation((partition, put, remove) => {
			if (remove.length) return Promise.reject(Symbol());
			return commit(partition, put, remove);
		});
		try {
			await expect(store!.forget(todos, undefined)).rejects.toThrow(/erase/);
		} finally {
			fail.mockRestore();
		}
		expect((await saved())?.[0]?.title).toBe('Tides');
		await store!.forget(todos, undefined);
		expect(await saved()).toBeUndefined();
	});

	it.each([
		['saves a newer value that lands while every cache erase fails', false, undefined, 'Reef'],
		[
			'erases a newer value that lands before a later cache erase succeeds',
			true,
			undefined,
			undefined,
		],
		[
			'keeps a value published while every cache erase fails over one loaded before it',
			false,
			'Harbor',
			'Harbor',
		],
	])('%s', async (_, secondErases, published, title) => {
		const storage = memoryStorage();
		const persist = {
			storage,
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			delay: 0,
		};
		const server = createServer();
		let held: Promise<void> | undefined;
		const transport: Transport = async (request, signal) => {
			const reply = server.transport(request, signal);
			await held;
			return reply;
		};
		const [store, peer] = tabs(transport, 2, undefined, persist);
		async function saved() {
			const offline = createDataStore({ transport: unshared, persist });
			try {
				await offline.prefetch(todos, undefined);
				return offline.read(todos).getSnapshot().value?.[0]?.title;
			} finally {
				await offline.dispose();
			}
		}
		await observed(peer!.read(todos));
		await vi.waitFor(async () => expect(await saved()).toBe('Tides'));
		server.rows[0]!.title = 'Reef';
		const release = Promise.withResolvers<void>();
		held = release.promise;
		const refreshed = peer!.read(todos).refresh();
		await vi.waitFor(() => expect(server.log.filter((line) => line === 'list')).toHaveLength(2));
		held = undefined;
		const erase = Promise.withResolvers<void>();
		const commit = storage.commit.bind(storage);
		let erases = 0;
		const fail = vi.spyOn(storage, 'commit').mockImplementation((partition, put, remove) => {
			if (remove.length && (erases++ === 0 || !secondErases)) return erase.promise;
			return commit(partition, put, remove);
		});
		try {
			// Two erases are under way when the refresh, started before both, lands.
			const first = store!.forget(todos, undefined);
			const second = store!.forget(todos, undefined);
			release.resolve();
			await refreshed;
			await new Promise((resolve) => setTimeout(resolve, 20));
			if (published) {
				// A value no request read, newer than any loaded before the erases.
				await peer!.publish(todos, undefined, [
					{ ...server.rows[0]!, title: published },
					...server.rows.slice(1),
				]);
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			erase.reject(Symbol());
			await expect(first).rejects.toThrow(/erase/);
			if (secondErases) await second;
			else await expect(second).rejects.toThrow(/erase/);
		} finally {
			fail.mockRestore();
		}
		// The refresh's value is saved unless an erase after it succeeded.
		await vi.waitFor(async () => expect(await saved()).toBe(title));
	});

	it.each([
		[
			'saves a value loaded between two cache erases when only the later one fails',
			undefined,
			'Reef',
		],
		[
			'keeps a value published after the later of two cache erases over one loaded before it, when only the later fails',
			'Harbor',
			'Harbor',
		],
		[
			'keeps a value published after the later of two cache erases over one loaded before it that lands once both settle',
			'Harbor',
			'Harbor',
			true,
		],
	])('%s', async (_, published, title, landsAfter = false) => {
		const storage = memoryStorage();
		const persist = {
			storage,
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			delay: 0,
		};
		const server = createServer();
		let held: Promise<void> | undefined;
		const transport: Transport = async (request, signal) => {
			const reply = server.transport(request, signal);
			await held;
			return reply;
		};
		const [store, peer] = tabs(transport, 2, undefined, persist);
		async function saved() {
			const offline = createDataStore({ transport: unshared, persist });
			try {
				await offline.prefetch(todos, undefined);
				return offline.read(todos).getSnapshot().value?.[0]?.title;
			} finally {
				await offline.dispose();
			}
		}
		await observed(peer!.read(todos));
		await vi.waitFor(async () => expect(await saved()).toBe('Tides'));
		server.rows[0]!.title = 'Reef';
		const [earlier, later] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const commit = storage.commit.bind(storage);
		let erases = 0;
		const gate = vi.spyOn(storage, 'commit').mockImplementation((partition, put, remove) => {
			if (!remove.length) return commit(partition, put, remove);
			if (erases++) return later.promise;
			return earlier.promise.then(() => commit(partition, put, remove));
		});
		try {
			const first = store!.forget(todos, undefined);
			await landed();
			// A refresh starts between the two erases and lands while both are under way.
			const release = Promise.withResolvers<void>();
			held = release.promise;
			const refreshed = peer!.read(todos).refresh();
			await vi.waitFor(() => expect(server.log.filter((line) => line === 'list')).toHaveLength(2));
			held = undefined;
			const second = store!.forget(todos, undefined);
			await landed();
			// A value published once both erases are under way is newer than the refresh.
			if (published) {
				await store!.publish(todos, undefined, [{ ...server.rows[0]!, title: published }]);
				await landed();
			}
			if (!landsAfter) {
				release.resolve();
				await refreshed;
				await landed();
			}
			earlier.resolve();
			await first;
			later.reject(Symbol());
			await expect(second).rejects.toThrow(/erase/);
			if (landsAfter) {
				release.resolve();
				await refreshed;
				await landed();
			}
		} finally {
			gate.mockRestore();
		}
		// Only the erase that failed began after the refresh, and only a publish began after that.
		await vi.waitFor(async () => expect(await saved()).toBe(title));
	});

	it('restores a value loaded before a cache erase that fails, though a tab saves nothing for it meanwhile', async () => {
		const storage = memoryStorage();
		const persist = {
			storage,
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			delay: 0,
		};
		const server = createServer();
		let held: Promise<void> | undefined;
		const transport: Transport = async (request, signal) => {
			const reply = server.transport(request, signal);
			await held;
			return reply;
		};
		const owner = createDataOwner({ transport, persist: () => persist });
		const connect = () => {
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			closers.push(() => (channel.port1.close(), channel.port2.close()));
			return channel.port2;
		};
		const [store, peer] = [0, 1].map(() => {
			const tab = createReplica(connect(), { ...replicaOptions, persist });
			closers.push(() => void tab.dispose());
			return tab;
		});
		// A tab with no value for the entry, as once it lets the entry go, saves nothing for it.
		const empty = connect();
		const live = Promise.withResolvers<void>();
		empty.onmessage = ({ data }) => data.t === 'live' && live.resolve();
		empty.postMessage({ t: 'hello', account: undefined, identity: contractIdentity(contracts) });
		await live.promise;
		async function saved() {
			const offline = createDataStore({ transport: unshared, persist });
			try {
				await offline.prefetch(todos, undefined);
				return offline.read(todos).getSnapshot().value?.[0]?.title;
			} finally {
				await offline.dispose();
			}
		}
		await observed(peer!.read(todos));
		await vi.waitFor(async () => expect(await saved()).toBe('Tides'));
		server.rows[0]!.title = 'Reef';
		const commit = storage.commit.bind(storage);
		const failing = Promise.withResolvers<void>();
		const gate = vi
			.spyOn(storage, 'commit')
			.mockImplementation((partition, put, remove) =>
				remove.length ? failing.promise : commit(partition, put, remove),
			);
		try {
			// A refresh starts before the erase and lands while it is under way.
			const release = Promise.withResolvers<void>();
			held = release.promise;
			const refreshed = peer!.read(todos).refresh();
			await vi.waitFor(() => expect(server.log.filter((line) => line === 'list')).toHaveLength(2));
			held = undefined;
			const erase = store!.forget(todos, undefined);
			await landed();
			empty.postMessage({
				t: 'persist',
				id: 0,
				op: 'save',
				args: [entryKey(todos.name, undefined), null],
			});
			await landed();
			release.resolve();
			await refreshed;
			await landed();
			failing.reject(Symbol());
			await expect(erase).rejects.toThrow(/erase/);
		} finally {
			gate.mockRestore();
		}
		await vi.waitFor(async () => expect(await saved()).toBe('Reef'));
	});

	it.each([
		['while both are under way', false],
		['once both settle', true],
	])(
		'keeps a value published after the later of two cache erases over a server render loaded before it and adopted %s',
		async (_, adoptAfter) => {
			const storage = memoryStorage();
			const persist = {
				storage,
				partition: 'ada',
				key: 'a session secret of at least sixteen bytes',
				delay: 0,
			};
			const owner = createDataOwner({
				transport: createServer().transport,
				persist: () => persist,
			});
			function connect(seed?: string) {
				const channel = new MessageChannel();
				owner.connect(channel.port1);
				const store = createReplica(channel.port2, { ...replicaOptions, persist, seed });
				closers.push(() => (void store.dispose(), channel.port1.close(), channel.port2.close()));
				return store;
			}
			async function saved() {
				const offline = createDataStore({ transport: unshared, persist });
				try {
					await offline.prefetch(todos, undefined);
					return offline.read(todos).getSnapshot().value?.[0]?.title;
				} finally {
					await offline.dispose();
				}
			}
			const [erasing, publishing] = [connect(), connect()];
			await observed(publishing.read(todos));
			await vi.waitFor(async () => expect(await saved()).toBe('Tides'));
			const [earlier, later] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			const commit = storage.commit.bind(storage);
			let erases = 0;
			const gate = vi.spyOn(storage, 'commit').mockImplementation((partition, put, remove) => {
				if (!remove.length) return commit(partition, put, remove);
				if (erases++) return later.promise;
				return earlier.promise.then(() => commit(partition, put, remove));
			});
			try {
				void erasing.forget(todos, undefined).catch(() => {});
				await landed();
				// The server render loads between the two erases.
				const between = Date.now();
				await landed();
				void erasing.forget(todos, undefined).catch(() => {});
				await landed();
				await publishing.publish(todos, undefined, [{ id: 'a', title: 'Harbor', done: false }]);
				await landed();
				// The publishing tab leaves, so it offers the seeded tab nothing newer to save instead.
				await publishing.dispose();
				const adopt = async () => {
					const seeded = connect(
						devalue.stringify({
							reads: [
								{
									name: todos.name,
									age: Date.now() - between,
									value: [{ id: 'a', title: 'Rendered', done: false }],
								},
							],
						}),
					);
					expect(seeded.read(todos).getSnapshot().value?.[0]?.title).toBe('Rendered');
					await landed();
				};
				if (!adoptAfter) await adopt();
				earlier.resolve();
				await landed();
				later.reject(Symbol());
				await landed();
				if (adoptAfter) await adopt();
			} finally {
				gate.mockRestore();
			}
			expect(await saved()).toBe('Harbor');
		},
	);

	it.each([
		['before the tab first saves it', false, 1_000],
		['when the tab saves it again', true, 1_000],
		['in the same millisecond, before the tab first saves it', false, 0],
	])('erases a server render another tab adopted before the erase, %s', async (_, again, age) => {
		const storage = memoryStorage();
		const persist = {
			storage,
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			delay: 0,
		};
		const owner = createDataOwner({ transport: createServer().transport, persist: () => persist });
		function connect(seed?: string) {
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			const store = createReplica(channel.port2, { ...replicaOptions, persist, seed });
			closers.push(() => (void store.dispose(), channel.port1.close(), channel.port2.close()));
			return store;
		}
		async function saved() {
			const offline = createDataStore({ transport: unshared, persist });
			try {
				await offline.prefetch(todos, undefined);
				return offline.read(todos).getSnapshot().value?.[0]?.title;
			} finally {
				await offline.dispose();
			}
		}
		const other = connect();
		// A render loaded just now is adopted in the same millisecond as the erase.
		if (age === 0) vi.useFakeTimers({ toFake: ['Date', 'performance'] });
		try {
			const seeded = connect(
				devalue.stringify({
					reads: [{ name: todos.name, age, value: [{ id: 'a', title: 'Rendered', done: false }] }],
				}),
			);
			// Reading the server render adopts it, which saves it.
			const rendered = seeded.read(todos);
			if (again) {
				await vi.waitFor(async () => expect(await saved()).toBe('Rendered'));
				await other.forget(todos, undefined);
				expect(await saved()).toBeUndefined();
				// A change elsewhere marks the value it still holds stale, so the tab saves it again.
				seeded.invalidate(['todo']);
			} else {
				// The erase reaches the owner before the seeded tab's first save of the render.
				await other.forget(todos, undefined);
			}
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(rendered.getSnapshot().value?.[0]?.title).toBe('Rendered');
		} finally {
			vi.useRealTimers();
		}
		expect(await saved()).toBeUndefined();
	});

	it.each([
		[
			'saves a publish made after requests stamped ahead of the clock',
			async (tab: DataStore, requests: DataStore) => {
				// Each request starts a step after the last, so ahead of the clock.
				await requests.prefetch(todos, undefined);
				await requests.read(todos).refresh();
				await landed();
				await tab.publish(todos, undefined, [{ id: 'a', title: 'Published', done: false }]);
				return 'Published';
			},
		],
		[
			'saves a read that started after a publish in the same millisecond',
			async (tab: DataStore, requests: DataStore) => {
				await tab.publish(todos, undefined, [{ id: 'a', title: 'Published', done: false }]);
				await landed();
				const read = requests.read(todos);
				// The first refresh finds the published value in the cache; the second asks the server.
				await read.refresh();
				await read.refresh();
				expect(read.getSnapshot().value?.[0]?.title).toBe('Tides');
				return 'Tides';
			},
		],
	])('%s', async (_, scenario) => {
		const persist = {
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			delay: 0,
		};
		const [tab, requests] = tabs(createServer().transport, 2, undefined, persist);
		async function saved() {
			const offline = createDataStore({ transport: unshared, persist });
			try {
				await offline.prefetch(todos, undefined);
				return offline.read(todos).getSnapshot().value?.[0]?.title;
			} finally {
				await offline.dispose();
			}
		}
		// The publishing tab shows the read, so it keeps what it publishes, once it has looked in
		// the empty cache.
		closers.push(tab!.read(todos).subscribe(() => {}, { fetch: false }));
		await landed();
		// The clock stands still, so all of this happens in one millisecond. Nothing polls with
		// vi.waitFor before the last check, which would move it on.
		vi.useFakeTimers({ toFake: ['Date'] });
		try {
			const title = await scenario(tab!, requests!);
			await landed();
			await vi.waitFor(async () => expect(await saved()).toBe(title));
		} finally {
			vi.useRealTimers();
		}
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

	it('does not erase a newer saved value when an owner is lost after an erase rejected', async () => {
		const persist = {
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			delay: 0,
		};
		const owner = createDataOwner({ transport: createServer().transport, persist: () => persist });
		const { port1, port2 } = new MessageChannel();
		owner.connect(port1);
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const store = createReplica(port2, {
			...replicaOptions,
			persist,
			fallbackOwner: () => createDataOwner({ transport: unshared }),
		});
		async function savedTitle() {
			const offline = createDataStore({ transport: unshared, persist });
			try {
				await offline.prefetch(todos, undefined);
				return offline.read(todos).getSnapshot().value?.[0]?.title;
			} finally {
				await offline.dispose();
			}
		}
		try {
			await store.prefetch(todos, undefined);
			await vi.waitFor(async () => expect(await savedTitle()).toBe('Tides'));
			const failure = new Error('send failed');
			vi.spyOn(port2, 'postMessage').mockImplementationOnce(() => {
				throw failure;
			});
			await expect(store.forget(todos, undefined)).rejects.toBe(failure);
			await store.forget(todos, undefined);
			expect(await savedTitle()).toBeUndefined();
			// A publish after the erase, in a later millisecond: a tab's clock cannot order the two
			// within one, and an erase outranks what it cannot order.
			vi.advanceTimersByTime(1);
			await store.publish(todos, undefined, [{ id: 'a', title: 'Newer', done: false }]);
			await vi.waitFor(async () => expect(await savedTitle()).toBe('Newer'));
			port1.close();
			await vi.advanceTimersByTimeAsync(21_000);
			// Wait for the fallback store to finish its earlier persistence calls.
			await store.forget({ ...todos, name: 'unrelated' }, undefined);
			expect(await savedTitle()).toBe('Newer');
		} finally {
			vi.useRealTimers();
			await store.dispose();
			port1.close();
			port2.close();
		}
	});

	it('does not replay an erase if the port refuses the replica during a failed send', async () => {
		const persist = {
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
		};
		const seed = createDataStore({ transport: createServer().transport, persist });
		await seed.prefetch(todos, undefined);
		await seed.dispose();
		let reply!: Parameters<OwnerPort['addEventListener']>[1];
		const failure = new Error('port unavailable');
		const port: OwnerPort = {
			addEventListener(_, listener) {
				reply = listener;
			},
			postMessage(message) {
				if ((message as { op?: string }).op === 'forget') {
					reply({ data: { t: 'refused' } });
					throw failure;
				}
			},
		};
		const store = createReplica(port, { ...replicaOptions, persist });
		reply({ data: { t: 'live' } });
		await expect(store.forget(todos, undefined)).rejects.toBeInstanceOf(DataRetiredError);
		expect(store.retired).toBe(true);
		await store.dispose();
		const offline = createDataStore({ transport: unshared, persist });
		await offline.prefetch(todos, undefined);
		expect(offline.read(todos).getSnapshot().value?.[0]?.title).toBe('Tides');
		await offline.dispose();
	});

	it.each([false, true])(
		'sends a write whose send to the owner failed at most once (refused during the send: %s)',
		async (refusedDuringSend) => {
			const server = createServer();
			let reply!: Parameters<OwnerPort['addEventListener']>[1];
			const failure = new Error('port unavailable');
			const port: OwnerPort = {
				addEventListener: (_, listener) => (reply = listener),
				postMessage(message) {
					if ((message as { t: string }).t !== 'request') return;
					if (refusedDuringSend) reply({ data: { t: 'refused' } });
					throw failure;
				},
			};
			const store = createReplica(port, {
				...replicaOptions,
				fallbackOwner: () => createDataOwner({ transport: server.transport }),
			});
			const write = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
			if (refusedDuringSend) {
				expect(await write).toBeInstanceOf(DataRetiredError);
			} else {
				// The owner never had it, and it is not sent again.
				expect(await write).toMatchObject({ name: 'DataError', code: 'unsent', cause: failure });
				reply({ data: { t: 'refused' } });
				expect(store.retired).toBe(true);
			}
			expect(writeCount(server.log)).toBe(0);
			await store.dispose();
		},
	);

	it.each(['connected', 'waiting for its owner'])(
		"keeps the port's own error on a read that a tab %s could not send",
		async (mode) => {
			const { port1, port2 } = new MessageChannel();
			createDataOwner({ transport: createServer().transport }).connect(port1);
			const verification = Promise.withResolvers<OwnerPort>();
			const search = read({
				name: 'search',
				input: schema<{ text: string }>(() => true),
				output: schema<number>(() => true),
			});
			const store = createReplica(mode === 'connected' ? port2 : verification.promise, {
				...replicaOptions,
				contracts: [...contracts, search],
			});
			closers.push(() => (void store.dispose(), port1.close(), port2.close()));
			// A proxy has a cache key like any object, but cannot be cloned.
			const handle = store.read(search, new Proxy({ text: 'reef' }, {}));
			closers.push(handle.subscribe(() => {}));
			await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('error'));
			const { error } = handle.getSnapshot();
			expect(error).toMatchObject({ name: 'DataCloneError' });
			expect(error).not.toBeInstanceOf(DataError);
		},
	);

	describe('a write its port cannot clone', () => {
		const onSaved = () => {};
		const unsent = { name: 'DataError', code: 'unsent', cause: { name: 'DataCloneError' } };
		const receipt = read({
			name: 'receipt',
			input: schema<{ operationId: string }>(() => true),
			output: schema<{ applied: boolean }>(() => true),
		});
		const durable = () => ({
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			journal: { writes: [setDone], receipt },
		});

		it.each(['connected', 'waiting for its owner', 'saving it in the journal'])(
			'is rolled back as never sent by a tab %s, and the next write is sent',
			async (mode) => {
				const server = createServer();
				const persist = mode === 'saving it in the journal' ? durable() : undefined;
				const owner = createDataOwner({
					transport: server.transport,
					persist: persist && (() => persist),
				});
				const { port1, port2 } = new MessageChannel();
				owner.connect(port1);
				const verification = Promise.withResolvers<OwnerPort>();
				const waits = mode === 'waiting for its owner';
				const store = createReplica(waits ? verification.promise : port2, {
					...replicaOptions,
					persist,
					seed: devalue.stringify({ reads: [{ name: todos.name, age: 0, value: server.rows }] }),
				});
				closers.push(() => (void store.dispose(), port1.close(), port2.close()));
				const list = await observed(store.read(todos));
				const write = () =>
					store.write(setDone, { id: 'a', done: true, onSaved } as { id: string; done: boolean });

				const first = write().catch((error) => error);
				expect(done(list)).toBe(true);
				expect(await first).toMatchObject(unsent);
				expect(done(list)).toBe(false);

				const again = write().catch((error) => error);
				const next = store.write(setDone, { id: 'a', done: true });
				verification.resolve(port2);
				expect(await again).toMatchObject(unsent);
				await next;
				expect(done(list)).toBe(true);
				expect(writeCount(server.log)).toBe(1);
			},
		);

		it('refuses the writes that waited for it to create their record', async () => {
			const server = createServer();
			const [store] = tabs(server.transport, 1);
			const list = await observed(store!.read(todos));
			const added = store!
				.write(addTodo, { title: 'Atoll', onSaved } as { title: string })
				.catch((error) => error);
			const { id } = list()[1]!;
			const outcome = vi.fn();
			store!.write(setDone, { id, done: true }).catch(outcome);
			expect(await added).toMatchObject(unsent);
			await vi.waitFor(() => expect(outcome).toHaveBeenCalled());
			expect(outcome.mock.calls[0]![0]).toMatchObject({ name: 'DataError', code: 'dependency' });
			expect(list().map(({ title }) => title)).toEqual(['Tides']);
			expect(server.log).toEqual(['list']);
		});

		it('leaves the journal when only its request could not be sent', async () => {
			const server = createServer();
			const persist = { ...durable(), delay: 0 };
			const owner = createDataOwner({ transport: server.transport, persist: () => persist });
			const { port1, port2 } = new MessageChannel();
			owner.connect(port1);
			const failure = new Error('port unavailable');
			const store = createReplica(
				{
					postMessage(message) {
						if ((message as { request?: DataRequest }).request?.kind === 'write') throw failure;
						port2.postMessage(message);
					},
					addEventListener: (type, listener) => port2.addEventListener(type, listener),
					start: () => port2.start(),
				},
				{ ...replicaOptions, persist },
			);
			closers.push(() => (void store.dispose(), port1.close(), port2.close()));
			await expect(store.write(setDone, { id: 'a', done: true })).rejects.toMatchObject({
				code: 'unsent',
				cause: failure,
			});
			// A restart finds no write to look up.
			await vi.waitFor(async () => {
				const restarted = vi.fn<Transport>(() => new Promise(() => {}));
				const next = createDataStore({ transport: restarted, persist });
				await landed();
				await next.dispose();
				expect(restarted).not.toHaveBeenCalled();
			});
		});
	});

	it('reloads a feed gap before the first frame when the port clones null-prototype parameters', async () => {
		const server = createServer();
		const byId = feed({
			...todoChanges,
			params: removeTodo.input,
			changes: (todo) => ({ put: Todo, value: todo }),
		});
		const connections: AbortSignal[] = [];
		const [first, second] = tabs(server.transport, 2, async function* (_, signal) {
			connections.push(signal);
			if (connections.length === 1) yield { cursor: 'old' };
			await new Promise((resolve) => signal.addEventListener('abort', resolve));
		});
		const list = await observed(first!.read(todos));
		const changes = listen(first!, byId, Object.assign(Object.create(null), { id: 'a' }));
		const stop = changes.subscribe(() => {});
		await vi.waitFor(() => expect(changes.getSnapshot().status).toBe('live'));
		stop();
		await vi.waitFor(() => expect(connections[0]!.aborted).toBe(true));

		// The first tab resumes at its old cursor while the second tab's connection is silent.
		server.rows[0]!.title = 'Atoll';
		closers.push(listen(second!, byId, { id: 'a' }).subscribe(() => {}));
		await vi.waitFor(() => expect(connections).toHaveLength(2));
		closers.push(changes.subscribe(() => {}));
		await vi.waitFor(() => expect(list()[0]!.title).toBe('Atoll'));
		expect(changes.getSnapshot().status).toBe('connecting');
	});

	it('refreshes a snapshot after a new subscription becomes active at the source', async () => {
		const events = feed({
			name: todoChanges.name,
			event: todoChanges.event,
			changes: todoChanges.changes,
			covers: todoChanges.covers,
			refreshOnConnect: true,
		});
		const opening = Promise.withResolvers<void>();
		const activate = Promise.withResolvers<void>();
		const handler = createDataHandler({}, (handle) => [
			handle(events, async function* (_, { signal }) {
				opening.resolve();
				await activate.promise;
				yield {};
				if (!signal.aborted) await new Promise((done) => signal.addEventListener('abort', done));
			}),
		]);
		const server = createServer();
		const request = new Request('https://app.test/');
		let opened = false;
		const [tab] = tabs(
			server.transport,
			1,
			serverListener(async function* (payload, options) {
				const call = { request, signal: options!.signal!, viewer: undefined };
				for await (const frame of handler.listen(payload, call)) {
					opened = true;
					yield frame;
				}
			}),
		);
		const list = await observed(tab!.read(todos));
		const updates = listen(tab!, events);
		closers.push(updates.subscribe(() => {}));
		await opening.promise;
		expect(opened).toBe(false);
		server.rows[0]!.title = 'Atoll';
		activate.resolve();
		await vi.waitFor(() => expect(list()[0]!.title).toBe('Atoll'));
		expect(updates.getSnapshot().status).toBe('live');
	});

	it('refreshes a second tab when it joins a feed that another tab already has open', async () => {
		const events = { ...todoChanges, refreshOnConnect: true };
		const server = createServer();
		const changed = Promise.withResolvers<void>();
		let connections = 0;
		const [first, second] = tabs(server.transport, 2, async function* (_, signal) {
			connections++;
			// Only the tab that opens the connection hears this gap.
			yield { gap: true };
			await changed.promise;
			yield { event: { ...server.rows[0]! } };
			await new Promise((resolve) => signal.addEventListener('abort', resolve));
		});
		closers.push(listen(first!, events).subscribe(() => {}));
		await vi.waitFor(() => expect(listen(first!, events).getSnapshot().status).toBe('live'));
		const one = await observed(first!.read(todos));
		const two = await observed(second!.read(todos));
		const loads = server.log.length;

		server.rows[0]!.title = 'Atoll';
		changed.resolve();
		await vi.waitFor(() => expect(one()[0]!.title).toBe('Atoll'));
		expect(two()[0]!.title).toBe('Tides');

		closers.push(listen(second!, events).subscribe(() => {}));
		await vi.waitFor(() => expect(two()[0]!.title).toBe('Atoll'));
		expect(connections).toBe(1);
		// The first tab has the change already, so only the second one loads.
		expect(server.log).toHaveLength(loads + 1);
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
function sharedWorkers(
	transport: Transport,
	local: Transport = unshared,
	persist?: (account: string) => PersistOptions,
) {
	const owners = new Map<string, DataOwner>();
	vi.stubGlobal(
		'SharedWorker',
		class extends EventTarget {
			port: MessagePort;
			constructor(_url: string, { name }: { name: string }) {
				super();
				let owner = owners.get(name);
				if (!owner)
					owners.set(name, (owner = createDataOwner({ transport, fence: true, persist })));
				const channel = new MessageChannel();
				owner.connect(channel.port1);
				this.port = channel.port2;
				closers.push(() => (channel.port1.close(), channel.port2.close()));
			}
		},
	);
	return (account: string) =>
		createReplica(sharedOwner(account)!, {
			...replicaOptions,
			fallbackOwner: () => createDataOwner({ transport: local }),
			persist: persist?.(account),
		});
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
	function startSchema<Input = void>(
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
		return read<{ start: unknown }, Input>({ name: 'meeting', output, version: '1', persist });
	}

	/**
	 * An owner serving `count` tabs of one build. The owner and the tabs each
	 * hold their own copy of the build's contracts, as a worker and its pages do.
	 */
	function served<Input = void>(
		reply: unknown,
		into: (at: string) => unknown,
		options: { count?: number; ownerVersion?: string } = {},
	) {
		const calls: string[] = [];
		const onPage = startSchema<Input>(into, calls, 'page');
		const inWorker = startSchema<Input>(into, calls, 'worker');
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
		const [first, second] = stores;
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
		const { stores, read: meeting } = served<{ on: Date }>(
			() => ({ start: `2026-11-24T${hour++}:00:00Z` }),
			(at) => at,
			{ count: 2 },
		);
		const [first, second] = stores;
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
		const server = createDataStore({ transport: unshared });
		const meeting = startSchema((at) => at, calls, 'server');
		await server.publish(meeting, undefined, { start: '2026-11-24T11:00:00Z' });
		const seeded = tab(server.dehydrate());
		await server.retire();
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
		const [mine, theirs] = stores;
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

	it('retires a tab whose build declares another version of a write', async () => {
		const server = createServer();
		const owner = createDataOwner({ transport: server.transport });
		const fallbackOwner = vi.fn(() => createDataOwner({ transport: server.transport }));
		const tab = (list: typeof contracts) => {
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			closers.push(() => (channel.port1.close(), channel.port2.close()));
			const store = createReplica(channel.port2, {
				fallbackOwner,
				contracts: list,
			});
			closers.push(() => void store.dispose());
			return store;
		};
		const nextDeploy = contracts.map((contract) =>
			contract === setDone ? { ...setDone, version: '2' } : contract,
		);
		await observed(tab(contracts).read(todos));
		const refused = tab(nextDeploy);
		await vi.waitFor(() => expect(refused.retired).toBe(true));
		expect(fallbackOwner).not.toHaveBeenCalled();
		expect(server.log).toEqual(['list']);
	});
});

describe('octane/data owners across builds and crashes', () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it('shares the owner only between builds with the same contracts', async () => {
		const server = createServer();
		const owner = createDataOwner({
			transport: async (request, signal) => {
				await new Promise((resolve) => setTimeout(resolve, 30));
				return server.transport(request, signal);
			},
		});
		const fallbackOwner = vi.fn(() => createDataOwner({ transport: server.transport }));
		const tab = (port: MessagePort | null, list: typeof contracts) =>
			createReplica(port, {
				fallbackOwner,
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
		for (const store of stores) closers.push(() => void store.dispose());
		await Promise.all(
			[stores[0]!, stores[1]!, stores[3]!].map((store) => observed(store.read(todos))),
		);
		expect(stores[2]!.retired).toBe(true);
		expect(fallbackOwner).toHaveBeenCalledOnce();
		expect(server.log).toEqual(['list', 'list']);
	});

	function sharedWorkers(current: () => DataOwner) {
		const ports: MessagePort[] = [];
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port: MessagePort;
				constructor() {
					super();
					const { port1, port2 } = new MessageChannel();
					ports.push(port1);
					current().connect(port1);
					this.port = port2;
					closers.push(() => (port1.close(), port2.close()));
				}
			},
		);
		return ports;
	}

	it('accepts the first update from a replacement worker after a failed refresh', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const number = schema<number>(Number.isInteger);
		const count = read({ name: 'count', output: number, fresh: Infinity });
		const validating = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const updated = Promise.withResolvers<void>();
		const events = feed({
			name: 'updates',
			covers: [],
			event: {
				'~standard': {
					...number['~standard'],
					async validate(value: unknown) {
						if (value === 3) {
							validating.resolve();
							await release.promise;
						}
						return number['~standard'].validate(value);
					},
				},
			},
			changes(value) {
				if (value === 2) updated.resolve();
				return { read: count, value };
			},
		});
		const contracts = [count, events, todos];
		const held = holdOneReply(async () => ({ ok: false, code: 'offline' }));
		const worker = (values: number[]) =>
			createDataOwner({
				contracts,
				transport: held.transport,
				listen: serverListener(async function* (_, options) {
					for (const event of values) yield devalue.stringify({ event });
					await new Promise((done) => options!.signal!.addEventListener('abort', done));
				}),
			});
		let owner = worker([1, 2]);
		const ports = sharedWorkers(() => owner);
		const reader = createReplica(sharedOwner('ada'), { contracts });
		closers.push(() => void reader.dispose());
		const handle = reader.read(count);
		held.hold();
		const pending = handle.refresh();
		await held.answered;
		const stop = listen(reader, events).subscribe(() => {});
		await updated.promise;
		held.release();
		await pending;
		expect(handle.getSnapshot()).toMatchObject({ value: 2, stale: true });
		stop();
		ports[0]!.close();
		owner = worker([3]);
		await vi.advanceTimersByTimeAsync(20_000);
		await vi.waitFor(() => expect(ports).toHaveLength(2));
		// The new owner is already validating the frame when the reader joins.
		const peer = createReplica(sharedOwner('ada'), { contracts });
		closers.push(
			() => void peer.dispose(),
			listen(peer, events).subscribe(() => {}),
		);
		await validating.promise;
		closers.push(listen(reader, events).subscribe(() => {}));
		// A reply on the same port confirms that the worker has processed the subscription.
		await reader.read(todos).refresh();
		release.resolve();
		await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(3));
	});

	it('shows a reloaded page when a replacement worker starts with an earlier clock', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const server = createServer();
		const todo = server.rows.pop()!;
		let owner = createDataOwner({ transport: server.transport });
		const ports = sharedWorkers(() => owner);
		const reader = createReplica(sharedOwner('ada'), replicaOptions);
		const contract = { ...todoPages, fresh: Infinity };
		const page = reader.read(contract);
		closers.push(
			() => void reader.dispose(),
			page.subscribe(() => {}, { fetch: false }),
		);
		await reader.prefetch(contract, undefined);
		ports[0]!.close();
		vi.setSystemTime(Date.now() - 60_000);
		owner = createDataOwner({ transport: server.transport });
		await vi.advanceTimersByTimeAsync(20_000);
		await vi.waitFor(() => expect(page.getSnapshot().value).toEqual([]));

		server.rows.push(todo);
		reader.invalidate(['todo']);
		await reader.prefetch(contract, undefined);
		expect(page.getSnapshot()).toMatchObject({ value: [todo], stale: false });
	});

	it('takes the first peer write after a worker restart in a paused view', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const server = createServer();
		let owner = createDataOwner({ transport: server.transport });
		const ports = sharedWorkers(() => owner);
		const reader = createReplica(sharedOwner('ada'), replicaOptions);
		const page = reader.read({ ...todoPages, fresh: 60_000 }, undefined);
		closers.push(
			() => void reader.dispose(),
			page.subscribe(() => {}, { fetch: false }),
		);
		await page.refresh();
		ports[0]!.close();
		owner = createDataOwner({ transport: server.transport });
		await vi.advanceTimersByTimeAsync(20_000);
		await vi.waitFor(() => expect(ports).toHaveLength(2));

		const writer = createReplica(sharedOwner('ada'), replicaOptions);
		closers.push(() => void writer.dispose());
		// Only the confirmed record includes this change.
		server.rows[0]!.done = true;
		await writer.write(renameTodo, { id: 'a', title: 'New' });
		await vi.waitFor(() => expect(page.getSnapshot().value).toEqual(server.rows));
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
		closers.push(() => void store.dispose());
		const list = store.read(todos, undefined);
		await observed(list);

		const signal = store.retirementSignal;
		// The worker stops answering, with a reload and a write in flight.
		workers[0]!.hang = true;
		const reload = list.refresh();
		const write = store.write(setDone, { id: 'a', done: true }).catch((error: unknown) => error);
		await vi.waitFor(() => expect(done(() => list.getSnapshot().value!)).toBe(true));
		workers[0]!.channel.port1.close();
		await vi.advanceTimersByTimeAsync(20_000);

		await vi.waitFor(() => expect(workers).toHaveLength(2));
		await reload;
		expect(signal.aborted).toBe(false);
		expect(list.getSnapshot().status).toBe('ready');
		// The write may have reached the server before the crash, so it is uncertain, never resent.
		expect(await write).toBeInstanceOf(DataUncertainError);
		expect(writeCount(server.log)).toBe(0);
	});

	/** A tab whose worker answers nothing but `live()`, sent by the test, and whose port throws at `failing`. */
	function quietTab(journaled: boolean, failing?: string) {
		const receipt = read({
			name: 'receipt',
			input: schema<{ operationId: string }>(() => true),
			output: schema<{ applied: boolean }>(() => true),
		});
		let reply!: Parameters<OwnerPort['addEventListener']>[1];
		const sent: Array<{ t: string; op?: string; request?: DataRequest }> = [];
		const store = createReplica(
			{
				addEventListener: (_, listener) => (reply = listener),
				postMessage(message) {
					if ((message as { t: string }).t === failing) throw new Error('port unavailable');
					sent.push(message as (typeof sent)[number]);
				},
			},
			{
				...replicaOptions,
				persist: journaled
					? {
							storage: memoryStorage(),
							partition: 'ada',
							key: 'a session secret of at least sixteen bytes',
							journal: { writes: [setDone], receipt },
						}
					: undefined,
			},
		);
		return { store, sent, live: () => reply({ data: { t: 'live' } }) };
	}

	it.each(['silence', 'failed ping'])('reports admitted owner loss (%s)', async (loss) => {
		const clock = installTestClock();
		closers.push(() => clock.uninstall());
		const { store, live } = quietTab(false, loss === 'failed ping' ? 'ping' : undefined);
		closers.push(() => void store.dispose());
		live();
		const signal = store.retirementSignal;
		const observed = vi.fn(() => signal.reason?.cause);
		signal.addEventListener('abort', observed);
		await clock.advance(loss === 'failed ping' ? 5_000 : 20_000);
		expect(observed).toHaveReturnedWith('owner-lost');
	});

	it.each([false, true])(
		'settles every write of a tab that signs out, though its worker stops answering first (journaled: %s)',
		async (journaled) => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
			// The worker accepts the tab and takes the first write or its journal entry, then answers nothing more.
			const { store, sent, live } = quietTab(journaled);
			live();
			const outcomes: unknown[] = [];
			for (const done of [true, false])
				store.write(setDone, { id: 'a', done }).catch((error) => outcomes.push(error));
			const requests = () => sent.filter(({ t }) => t === 'request');
			// The first write is in flight, or both wait for their journal entries.
			await vi.waitFor(() =>
				expect(journaled ? sent.filter(({ op }) => op === 'journal') : requests()).toHaveLength(
					journaled ? 2 : 1,
				),
			);
			void store.retire();
			await vi.advanceTimersByTimeAsync(60_000);
			expect(outcomes).toEqual([expect.any(DataRetiredError), expect.any(DataRetiredError)]);
			expect(requests()).toHaveLength(journaled ? 0 : 1);
			// The app can look up the one the worker was sent, and knows the rest never left the tab.
			const [inFlight] = requests();
			expect((outcomes as DataRetiredError[]).map((error) => error.operationId)).toEqual(
				journaled
					? [undefined, undefined]
					: expect.arrayContaining([inFlight!.request!.operationId, undefined]),
			);
		},
	);

	it('settles a read in flight when its tab signs out, though the port cannot send its cancel', async () => {
		const { store, sent, live } = quietTab(false, 'cancel');
		live();
		let settled = false;
		void store.prefetch(todos, undefined).finally(() => (settled = true));
		await vi.waitFor(() => expect(sent.some(({ t }) => t === 'request')).toBe(true));
		void store.retire();
		await vi.waitFor(() => expect(settled).toBe(true));
	});

	it.each([
		['in the turn it signs out', true],
		['before its worker accepts it', false],
	])('settles a journaled write a tab starts %s, and sends it nowhere', async (_, accepted) => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const { store, sent, live } = quietTab(true);
		if (accepted) live();
		// A write and a stale mark, each still to reach the worker when the tab signs out.
		const outcomes: unknown[] = [];
		store.write(setDone, { id: 'a', done: true }).catch((error) => outcomes.push(error));
		store.invalidate(['todos']);
		if (!accepted) await vi.advanceTimersByTimeAsync(1_000);
		const signedOut = sent.length;
		void store.retire();
		await vi.advanceTimersByTimeAsync(60_000);
		expect(outcomes).toEqual([expect.any(DataRetiredError)]);
		expect((outcomes[0] as DataRetiredError).operationId).toBeUndefined();
		// A late answer sends neither: after the sign-out, the tab asks only to clear its cache.
		live();
		await vi.advanceTimersByTimeAsync(0);
		const after = sent.slice(signedOut).map(({ t, op }) => op ?? t);
		expect(new Set(after)).toEqual(new Set(['retire', 'clear']));
		expect(sent.filter(({ t, op }) => t === 'request' || op === 'journal')).toEqual([]);
	});

	it('finishes the same pending read when a suspended tab resumes before the reply', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const server = createServer();
		let hold = false;
		const started = Promise.withResolvers<AbortSignal>();
		const reply = Promise.withResolvers<DataReply>();
		const [store] = tabs((request, signal) => {
			if (!hold) return server.transport(request, signal);
			hold = false;
			started.resolve(signal);
			return reply.promise;
		}, 1);
		const list = store!.read(todos);
		await observed(list);
		hold = true;
		const loading = list.refresh();
		const signal = await started.promise;
		document.dispatchEvent(new Event('freeze'));
		await vi.advanceTimersByTimeAsync(60_000);
		expect(signal.aborted).toBe(false);
		document.dispatchEvent(new Event('resume'));
		await vi.waitFor(() => expect(list.getSnapshot().refreshing).toBe(true));
		reply.resolve({ ok: true, value: [{ id: 'a', title: 'Atoll', done: false }] });
		await loading;
		await vi.waitFor(() => expect(list.getSnapshot().value?.[0]?.title).toBe('Atoll'));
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

	function appPort(owner: DataOwner) {
		const { port1, port2 } = new MessageChannel();
		owner.connect(port1);
		closers.push(() => {
			owner.disconnect(port1);
			port1.close();
			port2.close();
		});
		return port2;
	}

	function replica(owner: DataOwner, mode: string) {
		const store = createReplica(mode === 'port' ? appPort(owner) : null, {
			contracts,
			account: 'ada',
			fallbackOwner: () => owner,
		});
		closers.push(() => void store.dispose());
		return store;
	}

	it.each(['bare', 'explicit'])(
		'preserves the app’s accountGrant on a %s handler call',
		async (mode) => {
			const grant = mode === 'explicit' ? { account: 'ada', generation: 1 } : undefined;
			const context = () => ({ accountGrant: null, title: 'from the app' });
			const handler = createDataHandler({ context }, (handle) => [
				handle(todos, (_, call) => {
					expect(call.accountGrant).toBeNull();
					expect(call[accountGrant]).toBe(grant);
					return [{ id: 'a', title: call.title, done: false }];
				}),
			]);
			const transport = handler.transport(new Request('https://app.test/data'));
			const reply = await transport(
				{ kind: 'read', name: todos.name, input: undefined },
				new AbortController().signal,
				undefined,
				grant,
			);
			expect(reply).toEqual({ ok: true, value: [{ id: 'a', title: 'from the app', done: false }] });
		},
	);

	it('blocks new local work started by an abort listener during sign-out', async () => {
		const reply = Promise.withResolvers<DataReply>();
		const transport = vi.fn<Transport>(() => reply.promise);
		const source = vi.fn<Listener>(async function* () {
			yield {};
		});
		const owner = createDataOwner({
			transport,
			listen: source,
			fence: 'explicit',
			fenceStorage: createMemoryFenceStorage(),
		});
		await owner.activate('ada');
		const store = replica(owner, 'local');
		const loading = store.prefetch(todos, undefined);
		await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
		let edit: Promise<unknown> | undefined;
		transport.mock.calls[0]![1].onabort = () => {
			closers.push(listen(store, todoChanges).subscribe(() => {}));
			edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
		};
		await owner.activate(null);
		reply.resolve({ ok: true, value: [] });
		await loading;
		expect(await edit).toBeInstanceOf(DataRetiredError);
		expect(transport).toHaveBeenCalledOnce();
		expect(source).not.toHaveBeenCalled();
	});

	it.each(['port', 'local'])(
		'stops a %s write waiting in a handler before dispatch, even on a new sign-in to the same account',
		async (mode) => {
			const waiting = Promise.withResolvers<DataCall>();
			const connected = Promise.withResolvers<void>();
			const dispatched: string[] = [];
			const handler = createDataHandler({}, (handle) => [
				handle(setDone, async ({ id }, call) => {
					waiting.resolve(call);
					await connected.promise;
					call.signal.throwIfAborted();
					dispatched.push(id);
				}),
			]);
			const transport = vi.fn(handler.transport(new Request('https://app.test/data')));
			const fenceStorage = createMemoryFenceStorage();
			const make = () => createDataOwner({ transport, fence: 'explicit', fenceStorage });
			const host = make();
			await host.activate('ada');
			const owner = make();
			const edit = replica(owner, mode)
				.write(setDone, { id: 'old', done: true })
				.catch((error) => error);
			const call = await waiting.promise;
			expect(call.signal.aborted).toBe(false);
			expect(transport.mock.calls[0]![1].aborted).toBe(false);
			const next = owner.activate('ada');
			expect(call.signal.reason).toBeInstanceOf(DataRetiredError);
			expect(call.signal.reason.cause).toBe('grant-retired');
			expect(transport.mock.calls[0]![1].reason).toBeInstanceOf(DataRetiredError);
			await next;
			connected.resolve();
			await expect(transport.mock.results[0]!.value).rejects.toBeInstanceOf(DataRetiredError);
			expect(dispatched).toEqual([]);
			expect(await edit).toMatchObject({ name: 'DataRetiredError', operationId: call.operationId });
			await replica(owner, mode).write(setDone, { id: 'new', done: true });
			expect(dispatched).toEqual(['new']);
			expect(call[accountGrant]).toEqual({ account: 'ada', generation: 1 });
			expect(Object.isFrozen(call[accountGrant])).toBe(true);
			expect(transport.mock.calls[1]![3]).toEqual({ account: 'ada', generation: 2 });
		},
	);

	it.each(['resume', 'admission'])(
		'stops a pending write when %s sees a newer grant before its broadcast',
		async (check) => {
			const fenceStorage = createMemoryFenceStorage();
			const connected = Promise.withResolvers<void>();
			const dispatch = vi.fn();
			const transport = vi.fn<Transport>(async (_, signal) => {
				await connected.promise;
				signal.throwIfAborted();
				dispatch();
				return { ok: true, value: undefined };
			});
			const owner = createDataOwner({
				transport,
				fence: 'explicit',
				fenceStorage: { ...fenceStorage, connect: (mode) => fenceStorage.connect(mode, () => {}) },
			});
			await owner.activate('ada');
			const store = replica(owner, 'local');
			const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
			await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
			if (check === 'resume') document.dispatchEvent(new Event('freeze'));
			const peer = createDataOwner({ transport: unshared, fence: 'explicit', fenceStorage });
			await peer.activate('ada');
			expect(store.retired).toBe(false);
			if (check === 'resume') document.dispatchEvent(new Event('resume'));
			const checking = check === 'resume' ? store : replica(owner, 'local');
			await vi.waitFor(() => expect(checking.retired).toBe(true));
			connected.resolve();
			await Promise.allSettled([transport.mock.results[0]!.value]);
			expect(dispatch).not.toHaveBeenCalled();
			expect(await edit).toBeInstanceOf(DataRetiredError);
			expect(transport.mock.calls[0]![1].reason.cause).toBe('grant-retired');
		},
	);

	it.each(['port', 'local'])(
		'stops every pending %s write before the first abort callback can dispatch another',
		async (mode) => {
			const stopped = vi.fn();
			const dispatch = vi.fn();
			const waiting: AbortSignal[] = [];
			function wait(signal: AbortSignal) {
				waiting.push(signal);
				signal.onabort = () => {
					stopped();
					// Closing one call can synchronously release a connection to the next.
					for (const other of waiting) if (!other.aborted) dispatch();
				};
			}
			const reply = Promise.withResolvers<void>();
			const handler = createDataHandler({}, (handle) => [
				handle(setDone, (_, call) => {
					wait(call.signal);
					return reply.promise;
				}),
			]);
			const serve = handler.transport(new Request('https://app.test/data'));
			const owner = createDataOwner({
				transport(request, signal, preview, grant) {
					wait(signal);
					return serve(request, signal, preview, grant);
				},
				fence: 'explicit',
				fenceStorage: createMemoryFenceStorage(),
			});
			await owner.activate('ada');
			const store = replica(owner, mode);
			const edits = Promise.allSettled(
				['a', 'b'].map((id) => store.write(setDone, { id, done: true })),
			);
			await vi.waitFor(() => expect(waiting).toHaveLength(4));
			await store.dispose();
			expect(stopped).not.toHaveBeenCalled();
			await owner.activate(null);
			expect(stopped).toHaveBeenCalledTimes(4);
			reply.resolve();
			await edits;
			expect(dispatch).not.toHaveBeenCalled();
		},
	);

	it.each(['port', 'local'])(
		'keeps the %s peer’s read and feed live until the explicit grant ends',
		async (mode) => {
			const fenceStorage = createMemoryFenceStorage();
			const reply = Promise.withResolvers<DataReply>();
			const transport = vi.fn<Transport>(() => reply.promise);
			const source = vi.fn<Listener>(async function* (_, signal) {
				yield {};
				await new Promise((resolve) => signal.addEventListener('abort', resolve));
			});
			const owner = createDataOwner({ transport, listen: source, fence: 'explicit', fenceStorage });
			await owner.activate('ada');
			const peer = replica(owner, mode);
			const loading = peer.prefetch(todos, undefined);
			closers.push(listen(peer, todoChanges).subscribe(() => {}));
			await vi.waitFor(() => {
				expect(transport).toHaveBeenCalled();
				expect(source).toHaveBeenCalled();
			});
			const [, readSignal, , grant] = transport.mock.calls[0]!;
			const [, feedSignal, feedGrant] = source.mock.calls[0]!;
			const other = replica(owner, mode);
			const otherRead = other.prefetch(todos, undefined);
			const feed = listen(other, todoChanges);
			closers.push(feed.subscribe(() => {}));
			await vi.waitFor(() => expect(feed.getSnapshot().status).toBe('live'));
			await other.dispose();
			if (mode === 'local') {
				for (const [, signal] of [transport.mock.calls[1]!, source.mock.calls[1]!]) {
					expect(signal.aborted).toBe(true);
					expect(signal.reason.cause).not.toBe('grant-retired');
				}
			}
			expect(readSignal.aborted).toBe(false);
			expect(feedSignal.aborted).toBe(false);
			await createDataOwner({ transport, fence: 'explicit', fenceStorage }).activate(null);
			for (const signal of [readSignal, feedSignal]) {
				expect(signal.reason).toBeInstanceOf(DataRetiredError);
				expect(signal.reason.cause).toBe('grant-retired');
			}
			expect(grant).toEqual({ account: 'ada', generation: 1 });
			expect(feedGrant).toEqual(grant);
			reply.resolve({ ok: true, value: [] });
			await Promise.all([loading, otherRead]);
		},
	);

	it.each(['direct', 'promised'])(
		'accepts a %s app-supplied port only for the active account',
		async (mode) => {
			const server = createServer();
			const owner = createDataOwner({ transport: server.transport, fence: 'explicit' });
			await owner.activate('ada');
			function open(account: string, build = contracts) {
				const port = createOwnerPort(account, appPort(owner));
				const store = createReplica(mode === 'direct' ? port : Promise.resolve(port), {
					contracts: build,
				});
				closers.push(() => void store.dispose());
				return store;
			}

			const stale = open('grace', [setDone]);
			await expect(stale.write(setDone, { id: 'a', done: true })).rejects.toBeInstanceOf(
				DataRetiredError,
			);
			expect(stale.retired).toBe(true);
			expect(server.log).toEqual([]);

			const active = open('ada');
			await active.write(setDone, { id: 'a', done: true });
			expect(server.log).toEqual(['setDone true']);
		},
	);

	it.each(['host', 'heartbeat'])(
		'keeps a subscribed value through %s loss and resumes the feed and refresh',
		async (loss) => {
			const clock = installTestClock();
			closers.push(() => clock.uninstall());
			const server = createServer();
			const held = holdOneReply(server.transport);
			const first = createOwnerPort(
				'ada',
				appPort(
					createDataOwner({
						transport: held.transport,
						listen: async function* (_, signal) {
							yield { cursor: '1' };
							await new Promise((resolve) => signal.addEventListener('abort', resolve));
						},
					}),
				),
			);
			const replacement = Promise.withResolvers<OwnerPort>();
			const onOwnerLost = vi.fn(() => store.reconnect(replacement.promise));
			const store = createReplica(Promise.resolve(first), { contracts, onOwnerLost });
			closers.push(() => void store.dispose());
			const list = store.read(todos);
			const changes = listen(store, todoChanges);
			closers.push(changes.subscribe(() => {}));
			const rows = await observed(list);
			await vi.waitFor(() => expect(changes.getSnapshot().status).toBe('live'));
			const shown: (string | undefined)[] = [];
			closers.push(list.subscribe(() => shown.push(list.getSnapshot().value?.[0]?.title)));
			held.hold();
			const refresh = list.refresh();
			await held.answered;
			first.close();
			if (loss === 'host') store.reconnect(replacement.promise);
			else await clock.advance(20_000);
			expect(onOwnerLost).toHaveBeenCalledTimes(loss === 'host' ? 0 : 1);
			expect(changes.getSnapshot().status).toBe('connecting');
			held.release();
			expect(rows()[0]!.title).toBe('Tides');
			expect(store.retirementSignal.aborted).toBe(false);

			server.rows[0]!.title = 'New';
			const change = Promise.withResolvers<void>();
			const source = vi.fn<Listener>(async function* (_, signal) {
				await change.promise;
				yield { cursor: '2', event: { ...server.rows[0], title: 'Later' } };
				await new Promise((resolve) => signal.addEventListener('abort', resolve));
			});
			const owner = createDataOwner({ transport: server.transport, listen: source });
			replacement.resolve(createOwnerPort('ada', appPort(owner)));
			await refresh;
			expect(store.read(todos)).toBe(list);
			expect(rows()[0]!.title).toBe('New');
			expect(source.mock.calls[0]![0].cursor).toBe('1');
			change.resolve();
			await vi.waitFor(() => expect(rows()[0]!.title).toBe('Later'));
			expect(changes.getSnapshot().status).toBe('live');
			expect(shown).not.toContain(undefined);
		},
	);

	it.each(['loaded', 'seeded'])(
		'refreshes a %s value if the lost feed never sent its first frame',
		async (phase) => {
			const server = createServer();
			const first = createDataOwner({
				transport: server.transport,
				listen: async function* (_, signal) {
					await new Promise((resolve) => signal.addEventListener('abort', resolve));
				},
			});
			const seeded = phase === 'seeded';
			const store = createReplica(
				seeded ? new Promise<OwnerPort>(() => {}) : createOwnerPort('ada', appPort(first)),
				{
					contracts,
					account: 'ada',
					seed: seeded
						? devalue.stringify({ reads: [{ name: todos.name, age: 0, value: server.rows }] })
						: undefined,
				},
			);
			const changes = listen(store, todoChanges);
			closers.push(
				() => void store.dispose(),
				changes.subscribe(() => {}),
			);
			const rows = await observed(store.read(todos));
			expect(rows()[0]!.title).toBe('Tides');
			expect(changes.getSnapshot().status).toBe('connecting');
			server.rows[0]!.title = 'New';
			const next = createDataOwner({
				transport: server.transport,
				listen: async function* (_, signal) {
					yield {};
					await new Promise((resolve) => signal.addEventListener('abort', resolve));
				},
			});
			store.reconnect(Promise.resolve(createOwnerPort('ada', appPort(next))));
			await vi.waitFor(() => expect(changes.getSnapshot().status).toBe('live'));
			await vi.waitFor(() => expect(rows()[0]!.title).toBe('New'));
		},
	);

	it.each(['opening', 'live'])(
		'restores the %s feed before retrying its first read',
		async (phase) => {
			const first = holdOneReply(createServer().transport);
			first.hold();
			const owner = createDataOwner({
				transport: first.transport,
				listen: async function* (_, signal) {
					if (phase === 'live') yield {};
					await new Promise((resolve) => signal.addEventListener('abort', resolve));
				},
			});
			const list = { ...todos, tags: ['todo'] };
			const store = createReplica(createOwnerPort('ada', appPort(owner)), {
				contracts: [list, todoChanges],
			});
			const changes = listen(store, todoChanges);
			closers.push(
				() => void store.dispose(),
				changes.subscribe(() => {}),
			);
			const handle = store.read(list);
			const loading = phase === 'live' ? handle.refresh() : observed(handle);
			await first.answered;
			if (phase === 'live')
				await vi.waitFor(() => expect(changes.getSnapshot().status).toBe('live'));
			const server = createServer();
			const next = createDataOwner({
				listen: async function* (_, signal) {
					server.rows[0]!.title = 'After subscription';
					yield {};
					await new Promise((resolve) => signal.addEventListener('abort', resolve));
				},
				transport: server.transport,
			});
			store.reconnect(Promise.resolve(createOwnerPort('ada', appPort(next))));
			first.release();
			await loading;
			expect(handle.getSnapshot().value?.[0]?.title).toBe('After subscription');
		},
	);

	it('does not send writes that were validating or queued when a connection failed', async () => {
		const validation = Promise.withResolvers<{ value: string }>();
		const slow = write({
			name: 'slow',
			input: { '~standard': { version: 1, vendor: 'test', validate: () => validation.promise } },
		});
		const initial = Promise.withResolvers<OwnerPort>();
		const store = createReplica(initial.promise, {
			account: 'ada',
			contracts: [...contracts, slow],
		});
		closers.push(() => void store.dispose());
		const validating = store.write(slow, 'before').catch((error) => error);
		const queued = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
		await Promise.resolve();
		const next = Promise.withResolvers<OwnerPort>();
		store.reconnect(next.promise);
		const during = store.write(slow, 'during').catch((error) => error);
		const server = createServer();
		const transport = vi.fn(server.transport);
		next.resolve(createOwnerPort('ada', appPort(createDataOwner({ transport }))));
		await store.prefetch(todos, undefined);
		for (const error of await Promise.all([validating, queued, during]))
			expect(error).toMatchObject({ code: 'unsent' });
		validation.resolve({ value: 'late' });
		expect(transport.mock.calls.map(([request]) => request.kind)).toEqual(['read']);
		await store.write(setDone, { id: 'a', done: true });
		expect(writeCount(server.log)).toBe(1);
		initial.reject(new Error('late failure'));
		await Promise.resolve();
		expect(store.retired).toBe(false);
	});

	it('never repeats an unanswered write on a replacement or uses a superseded port', async () => {
		const server = createServer();
		const first = holdOneReply(server.transport);
		first.hold();
		const owner = createDataOwner({ transport: first.transport });
		const store = createReplica(createOwnerPort('ada', appPort(owner)), { contracts });
		closers.push(() => void store.dispose());
		const sent = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
		await first.answered;
		const stale = Promise.withResolvers<OwnerPort>();
		store.reconnect(stale.promise);
		const next = createDataOwner({ transport: server.transport });
		store.reconnect(Promise.resolve(createOwnerPort('ada', appPort(next))));
		expect(await sent).toBeInstanceOf(DataUncertainError);
		const port = { close: vi.fn(), postMessage: vi.fn(), addEventListener() {} };
		stale.resolve(createOwnerPort('ada', port));
		first.release();
		await store.prefetch(todos, undefined);
		expect(port.close).toHaveBeenCalled();
		expect(port.postMessage).not.toHaveBeenCalled();
		expect(writeCount(server.log)).toBe(1);
	});

	it('rejects a queued edit without releasing the uncertain create that it follows', async () => {
		const server = createServer();
		const first = holdOneReply(server.transport);
		const owner = createDataOwner({ transport: first.transport });
		const store = createReplica(createOwnerPort('ada', appPort(owner)), {
			contracts: [...contracts, firstTodo],
		});
		closers.push(() => void store.dispose());
		const rows = await observed(store.read(todos));
		first.hold();
		const added = store.write(addTodo, { title: 'Reef' }).catch((error) => error);
		await first.answered;
		const id = rows()[1]!.id;
		const edit = () => store.write(setDone, { id, done: true }).catch((error) => error);
		const queued = vi.fn();
		void edit().then(queued);
		const next = createDataOwner({ transport: server.transport });
		store.reconnect(Promise.resolve(createOwnerPort('ada', appPort(next))));
		first.release();
		expect(await added).toBeInstanceOf(DataUncertainError);
		await vi.waitFor(() =>
			expect(queued).toHaveBeenCalledWith(expect.objectContaining({ code: 'unsent' })),
		);
		expect(rows()[1]!.done).toBe(false);
		await store.prefetch(firstTodo, undefined);
		const later = edit();
		store.settle(id, false);
		expect(await later).toMatchObject({ code: 'dependency' });
		expect(writeCount(server.log)).toBe(0);
		expect(rows()).toHaveLength(1);
	});

	// Control exactly when the owner answers, including inside postMessage.
	function replacementPort() {
		let receive!: Parameters<OwnerPort['addEventListener']>[1];
		const postMessage = vi.fn<OwnerPort['postMessage']>();
		const port = createOwnerPort('ada', {
			postMessage,
			addEventListener: (_, listener) => (receive = listener),
		});
		return { port, postMessage, send: (data: unknown) => receive({ data }) };
	}

	function cacheOptions() {
		return {
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
		};
	}

	function journalOptions() {
		const receipt = read({
			name: 'receipt',
			input: schema<{ operationId: string }>(() => true),
			output: schema<{ applied: boolean }>(() => true),
		});
		const persist = {
			...cacheOptions(),
			journal: { writes: [setDone], receipt },
		};
		return { contracts: [...contracts, receipt], persist };
	}

	it.each(['before', 'during'])(
		'waits for admission when the owner changes %s a batch of saves',
		async (when) => {
			const first = replacementPort();
			const next = replacementPort();
			const store = createReplica(first.port, {
				contracts: [...contracts, firstTodo],
				persist: cacheOptions(),
			});
			closers.push(() => void store.dispose());
			first.send({ t: 'live' });
			const replace = () => store.reconnect(Promise.resolve(next.port));
			if (when === 'during')
				first.postMessage.mockImplementation((message) => {
					if ((message as { op?: string }).op === 'save') replace();
				});
			const { rows } = createServer();
			await Promise.all([
				store.publish(todos, undefined, rows),
				store.publish(firstTodo, undefined, { todo: rows[0]! }),
			]);
			if (when === 'before') replace();
			await new Promise<void>((resolve) => postHostTask(resolve));
			expect(next.postMessage).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ t: 'hello' }),
			);
			next.send({ t: 'live' });
			await vi.waitFor(() =>
				expect(next.postMessage).toHaveBeenCalledTimes(when === 'before' ? 3 : 2),
			);
			expect(next.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'save' }));
		},
	);

	it('reports a failed erase send on the replacement port to the original caller', async () => {
		const first = replacementPort();
		const next = replacementPort();
		const store = createReplica(first.port, { contracts, persist: cacheOptions() });
		closers.push(() => void store.dispose());
		first.send({ t: 'live' });
		const erase = store.forget(todos, undefined);
		await Promise.resolve();
		expect(first.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'forget' }));
		store.reconnect(Promise.resolve(next.port));
		await Promise.resolve();
		const failure = new Error('send failed');
		next.postMessage.mockImplementationOnce(() => {
			throw failure;
		});
		next.send({ t: 'live' });
		await expect(erase).rejects.toBe(failure);
	});

	it.each(['hello', 'ping'])(
		'ignores a %s failure after the host replaces that port',
		async (step) => {
			const clock = installTestClock();
			closers.push(() => clock.uninstall());
			const first = replacementPort();
			const store = createReplica(Promise.resolve(first.port), { contracts });
			closers.push(() => void store.dispose());
			const owner = createDataOwner({ transport: createServer().transport });
			first.postMessage.mockImplementation((message) => {
				const { t } = message as { t: string };
				if (t === step) {
					store.reconnect(Promise.resolve(createOwnerPort('ada', appPort(owner))));
					throw new Error('old port failed');
				}
				if (t === 'hello') first.send({ t: 'live' });
			});
			await Promise.resolve();
			if (step === 'ping') await clock.advance(5_000);
			expect(store.retired).toBe(false);
			const rows = await observed(store.read(todos));
			expect(rows()[0]!.title).toBe('Tides');
		},
	);

	it('checks a durable write receipt even if its replacement accepts synchronously', async () => {
		const report = vi.fn();
		vi.stubGlobal('reportError', report);
		const failure = new Error('failed to share the receipt');
		const options = journalOptions();
		const first = holdOneReply(createServer().transport);
		const owner = createDataOwner({ transport: first.transport, persist: () => options.persist });
		const store = createReplica(createOwnerPort('ada', appPort(owner)), options);
		closers.push(() => void store.dispose());
		const rows = await observed(store.read(todos));
		first.hold();
		const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
		await first.answered;
		const { port, postMessage, send } = replacementPort();
		postMessage.mockImplementation((message) => {
			const { t, id, request } = message as { t: string; id: number; request?: DataRequest };
			if (t === 'hello') send({ t: 'live' });
			if (t === 'settle') throw failure;
			if (request?.name === options.persist.journal.receipt.name)
				send({ t: 'reply', id, reply: { ok: true, value: { applied: false } } });
		});
		store.reconnect(Promise.resolve(port));
		first.release();
		expect(await edit).toBeInstanceOf(DataUncertainError);
		await vi.waitFor(() => expect(done(rows)).toBe(false));
		expect(report).toHaveBeenCalledWith(failure);
	});

	it.each(['returns', 'throws'])(
		'uses the send result when a write replaces its port and then %s',
		async (result) => {
			const first = replacementPort();
			const store = createReplica(first.port, { contracts });
			closers.push(() => void store.dispose());
			first.send({ t: 'live' });
			const server = createServer();
			await store.publish(todos, undefined, server.rows);
			const list = store.read(todos);
			const owner = createDataOwner({ transport: server.transport });
			const failure = new Error('not sent');
			first.postMessage.mockImplementation((message) => {
				if ((message as { t: string }).t !== 'request') return;
				store.reconnect(Promise.resolve(createOwnerPort('ada', appPort(owner))));
				if (result === 'throws') throw failure;
			});
			const edit = store.write(setDone, { id: 'a', done: true });
			if (result === 'throws')
				await expect(edit).rejects.toMatchObject({ code: 'unsent', cause: failure });
			else await expect(edit).rejects.toBeInstanceOf(DataUncertainError);
			expect(list.getSnapshot().value?.[0]!.done).toBe(result === 'returns');
			await list.refresh();
			expect(writeCount(server.log)).toBe(0);
		},
	);

	it('sends a settlement made during replacement only once and only after admission', async () => {
		const first = holdOneReply(createServer().transport);
		const owner = createDataOwner({ transport: first.transport });
		const store = createReplica(createOwnerPort('ada', appPort(owner)), { contracts });
		closers.push(() => void store.dispose());
		const rows = await observed(store.read(todos));
		first.hold();
		const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
		await first.answered;
		const next = Promise.withResolvers<OwnerPort>();
		store.reconnect(next.promise);
		first.release();
		const error = await edit;
		assert.instanceOf(error, DataUncertainError);
		const { operationId } = error;
		store.settle(operationId, false);
		expect(done(rows)).toBe(false);
		const { port, postMessage, send } = replacementPort();
		next.resolve(port);
		await next.promise;
		expect(postMessage).toHaveBeenCalledTimes(1);
		send({ t: 'live' });
		send({ t: 'live' });
		expect(postMessage).toHaveBeenCalledTimes(2);
		expect(postMessage).toHaveBeenLastCalledWith({
			t: 'settle',
			op: operationId,
			confirmed: false,
			value: undefined,
		});
	});

	it.each(['refusal', 'early settlement', 'pending receipt'])(
		'does not apply a delayed write again through the replacement port (%s)',
		async (mode) => {
			const server = createServer();
			const dispatch = vi.fn();
			const options = journalOptions();
			const lookup = Promise.withResolvers<void>();
			const receipt = Promise.withResolvers<DataReply>();
			closers.push(() => receipt.resolve({ ok: true, value: { applied: false } }));
			const owner = createDataOwner({
				persist: () => options.persist,
				transport: async (request, signal) => {
					if (request.name === options.persist.journal.receipt.name) {
						lookup.resolve();
						return receipt.promise;
					}
					if (request.kind !== 'write') return server.transport(request, signal);
					dispatch();
					if (mode !== 'refusal') throw new Error('late failure');
					return { ok: false, code: 'refused' };
				},
			});
			const old = appPort(owner);
			const sent = Promise.withResolvers<() => void>();
			const first = createOwnerPort('ada', {
				addEventListener: (_, listener) => old.addEventListener('message', listener),
				start: () => old.start(),
				postMessage(message) {
					if ((message as { request?: { kind: string } }).request?.kind === 'write')
						sent.resolve(() => old.postMessage(message));
					else old.postMessage(message);
				},
			});
			const plain = { contracts: options.contracts };
			const store = createReplica(first, mode === 'pending receipt' ? options : plain);
			const peer = createReplica(createOwnerPort('ada', appPort(owner)), plain);
			closers.push(
				() => void store.dispose(),
				() => void peer.dispose(),
			);
			const list = store.read(todos);
			const rows = await observed(list);
			const other = await observed(peer.read(todos));
			const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
			const deliver = await sent.promise;
			const next = createOwnerPort('ada', appPort(owner));
			const outcome = Promise.withResolvers<void>();
			const late = mode !== 'refusal';
			(late ? old : next).addEventListener('message', ({ data }) => {
				const { t } = typeof data === 'string' ? JSON.parse(data) : data;
				if (t === (late ? 'failed' : 'outcome')) outcome.resolve();
			});
			store.reconnect(Promise.resolve(next));
			const error = await edit;
			assert.instanceOf(error, DataUncertainError);
			await list.refresh();
			expect(done(rows)).toBe(true);
			if (mode === 'pending receipt') await lookup.promise;
			if (mode === 'early settlement') {
				store.settle(error.operationId, false);
				await list.refresh();
			}
			deliver();
			await outcome.promise;
			expect(dispatch).toHaveBeenCalledTimes(late ? 0 : 1);
			receipt.resolve({ ok: true, value: { applied: false } });
			await list.refresh();
			await vi.waitFor(() => expect(done(rows)).toBe(false));
			store.settle(error.operationId, false);
			expect(done(rows)).toBe(false);
			await peer.read(todos).refresh();
			expect(done(other)).toBe(false);
		},
	);

	it('applies a settlement even when a peer edit is still validating at owner loss', async () => {
		const pending = Promise.withResolvers<{ value: { id: string; done: boolean } }>();
		const slow = write({
			name: setDone.name,
			input: { '~standard': { version: 1, vendor: 'test', validate: () => pending.promise } },
			patches: Todo,
		});
		const first = replacementPort();
		const store = createReplica(first.port, { contracts: [todos, slow] });
		closers.push(() => void store.dispose());
		first.send({ t: 'live' });
		await store.publish(todos, undefined, createServer().rows);
		const list = store.read(todos);
		const raw = { id: 'a', done: true };
		first.send({ t: 'write', op: 'one', name: slow.name, raw });
		await Promise.resolve();
		const next = replacementPort();
		store.reconnect(Promise.resolve(next.port));
		await Promise.resolve();
		next.send({ t: 'live' });
		pending.resolve({ value: raw });
		await vi.waitFor(() => expect(list.getSnapshot().value?.[0]!.done).toBe(true));
		next.send({ t: 'settle', op: 'one', confirmed: false });
		await vi.waitFor(() => expect(list.getSnapshot().value?.[0]!.done).toBe(false));
	});

	it.each(['manual', 'receipt', 'peer manual', 'peer receipt', 'peer success'])(
		'settles the same edit in both replicas when only one tab changes ports (%s)',
		async (mode) => {
			const server = createServer();
			const held = Promise.withResolvers<DataReply>();
			const options = journalOptions();
			let operationId!: string;
			const receipt = vi.fn(async () => ({
				ok: true as const,
				value: { applied: server.rows[0]!.done },
			}));
			const owner = createDataOwner({
				persist: () => options.persist,
				transport: (request, signal) => {
					if (request.kind === 'write') {
						operationId = request.operationId!;
						return held.promise;
					}
					if (request.name === options.persist.journal.receipt.name) return receipt();
					return server.transport(request, signal);
				},
			});
			const open = () => createOwnerPort('ada', appPort(owner));
			const first = open();
			const writer = createReplica(
				first,
				mode === 'receipt' ? options : { contracts: options.contracts },
			);
			const peer = createReplica(
				open(),
				mode === 'peer receipt' || mode === 'peer success'
					? options
					: { contracts: options.contracts },
			);
			closers.push(
				() => void writer.dispose(),
				() => void peer.dispose(),
				() => held.resolve({ ok: false, code: 'refused' }),
			);
			const rows = await observed(peer.read(todos));
			const original = await observed(writer.read(todos));
			const edit = writer.write(setDone, { id: 'a', done: true }).catch((error) => error);
			await vi.waitFor(() => expect(done(rows)).toBe(true));
			const replacing = mode.startsWith('peer') ? peer : writer;
			replacing.reconnect(Promise.resolve(open()));
			if (mode === 'peer manual') {
				const settled = Promise.withResolvers<void>();
				first.addEventListener('message', ({ data }) => {
					if ((typeof data === 'string' ? JSON.parse(data) : data).t === 'settle')
						settled.resolve();
				});
				peer.settle(operationId, false);
				await settled.promise;
			} else if (mode === 'manual') {
				const error = await edit;
				assert.instanceOf(error, DataUncertainError);
				writer.settle(error.operationId, false);
			} else {
				// The server applies the edit only when the request finishes.
				// An unrelated read can finish now, but a receipt would say false.
				await replacing.read(todos).refresh();
				expect(receipt).not.toHaveBeenCalled();
				expect(done(rows)).toBe(true);
				expect(done(original)).toBe(true);
			}
			const applied = mode === 'peer success';
			if (applied) {
				server.rows[0]!.done = true;
				held.resolve({ ok: true, value: undefined });
				await edit;
			} else {
				held.reject(new Error('late failure'));
				expect(await edit).toBeInstanceOf(DataUncertainError);
			}
			if (!mode.includes('manual')) await vi.waitFor(() => expect(receipt).toHaveBeenCalledOnce());
			await vi.waitFor(() => {
				expect(done(rows)).toBe(applied);
				expect(done(original)).toBe(applied);
			});
		},
	);

	const assignedTodo = write({
		name: 'todos.assigned',
		input: addTodo.input,
		output: Todo.one,
		creates: Todo,
		draft: addTodo.draft!,
		serverId: (todo) => todo.id,
	});

	/** Two tabs that show one edit, whose reply the test gives. */
	async function sharedEdit(wrap = (port: OwnerPort) => port) {
		const server = createServer();
		const end = Promise.withResolvers<DataReply>();
		const owner = createDataOwner({
			transport: (request, signal) =>
				request.kind === 'write' ? end.promise : server.transport(request, signal),
		});
		const open = () => createOwnerPort('ada', appPort(owner));
		const writer = createReplica(open(), { contracts });
		const peer = createReplica(createOwnerPort('ada', wrap(appPort(owner))), { contracts });
		closers.push(
			() => void writer.dispose(),
			() => void peer.dispose(),
			() => end.resolve({ ok: false, code: 'refused' }),
		);
		await observed(writer.read(todos));
		const rows = await observed(peer.read(todos));
		const edit = writer.write(setDone, { id: 'a', done: true }).catch((error) => error);
		await vi.waitFor(() => expect(done(rows)).toBe(true));
		return { server, end, open, writer, peer, rows, edit };
	}

	/** Called with each message of kind `t` the owner sends to `port`. */
	function heard(port: OwnerPort, t: string) {
		const receive = vi.fn();
		port.addEventListener('message', ({ data }) => {
			const message = typeof data === 'string' ? JSON.parse(data) : data;
			if (message.t === t) receive(message);
		});
		return receive;
	}

	it.each([
		['peer', 'refused'],
		['peer', 'applied'],
		['peer', 'settled as refused'],
		['peer', 'settled as applied'],
		['writer', 'refused'],
		['writer', 'applied'],
	])('tells a returning %s that the write was %s while it was away', async (who, how) => {
		const { server, end, open, writer, peer, edit } = await sharedEdit();
		const [away, other] = who === 'peer' ? [peer, writer] : [writer, peer];
		const next = Promise.withResolvers<OwnerPort>();
		away.reconnect(next.promise);
		if (how === 'refused') end.resolve({ ok: false, code: 'refused' });
		else if (how === 'applied') end.resolve({ ok: true, value: undefined });
		else {
			end.reject(new Error('no reply'));
			const error = await edit;
			assert.instanceOf(error, DataUncertainError);
			other.settle(error.operationId, how === 'settled as applied');
		}
		await other.read(todos).refresh();
		next.resolve(open());
		const list = away.read(todos);
		await list.refresh();
		// The server refused the edit, or someone has undone it since.
		await vi.waitFor(() => expect(list.getSnapshot().value).toEqual(server.rows));
	});

	it.each([
		['refused', 'back'],
		['refused', 'still away'],
		['applied', 'back'],
		['applied', 'still away'],
	])(
		'settles a write as %s in a peer that is %s, after the owner that told the writer was replaced',
		async (how, where) => {
			const { server, end, open, writer, peer, edit } = await sharedEdit();
			const [back, peerBack] = [writer, peer].map((store) => {
				const next = Promise.withResolvers<OwnerPort>();
				store.reconnect(next.promise);
				return next.resolve;
			});
			const error = await edit;
			assert.instanceOf(error, DataUncertainError);
			end.resolve(how === 'refused' ? { ok: false, code: how } : { ok: true, value: undefined });
			back!(open());
			await vi.waitFor(() => expect(writer.read(todos).getSnapshot().value).toEqual(server.rows));

			const replacement = createDataOwner({ transport: server.transport });
			const reopen = () => createOwnerPort('ada', appPort(replacement));
			writer.reconnect(Promise.resolve(reopen()));
			await writer.read(todos).refresh();
			const list = peer.read(todos);
			if (where === 'back') {
				peerBack!(reopen());
				await list.refresh();
				// Nobody told the peer: the new owner doesn't know the write.
				expect(list.getSnapshot().value![0]!.done).toBe(true);
			}
			writer.settle(error.operationId, how === 'applied');
			if (where === 'still away') peerBack!(reopen());
			await vi.waitFor(() => expect(list.getSnapshot().value).toEqual(server.rows));
			// A reader that mounts later shows the same.
			const later = await observed(peer.read(todoPages));
			expect(later()).toEqual(server.rows);
		},
	);

	it('ignores a settlement in every tab while the write still waits for its reply', async () => {
		let announced!: ReturnType<typeof heard>;
		const { end, writer, rows, edit } = await sharedEdit((port) => {
			announced = heard(port, 'write');
			return port;
		});
		writer.settle(announced.mock.lastCall![0].op, false);
		await landed();
		expect(done(rows)).toBe(true);
		end.resolve({ ok: true, value: undefined });
		expect(await edit).toBeUndefined();
	});

	it('tells a tab once how a write still running on its return ended, and a new tab nothing', async () => {
		const { end, open, peer, rows } = await sharedEdit();
		const back = open();
		const returning = heard(back, 'outcome');
		peer.reconnect(Promise.resolve(back));
		await peer.read(todos).refresh();
		expect(done(rows)).toBe(true);
		expect(returning).not.toHaveBeenCalled();
		end.resolve({ ok: false, code: 'refused' });
		await vi.waitFor(() => expect(done(rows)).toBe(false));
		await peer.read(todos).refresh();
		expect(returning).toHaveBeenCalledOnce();

		const port = open();
		const first = heard(port, 'outcome');
		const newcomer = createReplica(port, { contracts });
		closers.push(() => void newcomer.dispose());
		await newcomer.prefetch(todos, undefined);
		expect(first).not.toHaveBeenCalled();
	});

	/** The port of a tab that sends too few pings for the owner while `silent`, but never loses it. */
	function throttledPort() {
		const throttled = {
			silent: false,
			wrap(port: OwnerPort): OwnerPort {
				let receive!: Parameters<OwnerPort['addEventListener']>[1];
				return {
					addEventListener(type, listener) {
						receive = listener;
						port.addEventListener(type, listener);
					},
					start: () => port.start?.(),
					postMessage: (message) =>
						throttled.silent ? receive({ data: { t: 'live' } }) : port.postMessage(message),
				};
			},
		};
		return throttled;
	}

	/** Two tabs, one of which can fall silent, and a write whose reply the test gives. */
	async function silentTab() {
		const clock = installTestClock();
		closers.push(() => clock.uninstall());
		const server = createServer();
		const end = Promise.withResolvers<DataReply>();
		const owner = createDataOwner({
			transport: (request, signal) =>
				request.kind === 'write' ? end.promise : server.transport(request, signal),
		});
		const throttled = throttledPort();
		const options = { contracts: [...contracts, assignedTodo] };
		const writer = createReplica(createOwnerPort('ada', appPort(owner)), options);
		const port = throttled.wrap(createOwnerPort('ada', appPort(owner)));
		const peer = createReplica(port, options);
		closers.push(
			() => void writer.dispose(),
			() => void peer.dispose(),
		);
		/** Until the owner drops the tab. */
		const sleep = async () => {
			throttled.silent = true;
			for (let beat = 0; beat < 4; beat++) {
				await clock.advance(5_000);
				await landed();
			}
		};
		return { clock, server, end, writer, peer, throttled, sleep };
	}

	it.each(['refused', 'applied'])(
		'tells a tab dropped as silent that a write was %s once it is heard from again',
		async (how) => {
			const clock = installTestClock();
			closers.push(() => clock.uninstall());
			const throttled = throttledPort();
			const { end, writer, peer, rows } = await sharedEdit(throttled.wrap);
			throttled.silent = true;
			for (let beat = 0; beat < 4; beat++) {
				await clock.advance(5_000);
				await landed();
			}
			end.resolve(how === 'refused' ? { ok: false, code: how } : { ok: true, value: undefined });
			await writer.read(todos).refresh();
			throttled.silent = false;
			await peer.read(todos).refresh();
			expect(done(rows)).toBe(true);
			await clock.advance(5_000);
			await vi.waitFor(() => expect(done(rows)).toBe(false));
		},
	);

	it('shows a record restored after a removal that a tab dropped as silent missed', async () => {
		const { clock, server, end, writer, peer, throttled, sleep } = await silentTab();
		const rows = await observed(peer.read(todoPages));
		const removal = writer.write(removeTodo, { id: 'a' });
		await vi.waitFor(() => expect(rows()).toEqual([]));
		await sleep();
		// The server removes the record, then someone adds it again.
		end.resolve({ ok: true, value: undefined });
		await removal;
		throttled.silent = false;
		await clock.advance(5_000);
		await vi.waitFor(() => expect(rows()).toEqual(server.rows));
	});

	it.each([
		['rename', renameTodo, { id: 'a', title: 'Old' }],
		['create', assignedTodo, { title: 'Old' }],
		['removal', removeTodo, { id: 'a' }],
	] as const)(
		'keeps a row that changed after a %s it hears of only on its return',
		async (_, edited, input) => {
			const server = createServer();
			const page = { ...todoPages, fresh: Infinity };
			const end = Promise.withResolvers<DataReply>();
			const owner = createDataOwner({
				transport: (request, signal) =>
					request.kind === 'write' ? end.promise : server.transport(request, signal),
			});
			const open = () => createOwnerPort('ada', appPort(owner));
			const options = { contracts: [page, edited] };
			const writer = createReplica(open(), options);
			const port = open();
			const peer = createReplica(port, options);
			const rendering = createDataStore({ transport: server.transport });
			closers.push(
				() => void writer.dispose(),
				() => void peer.dispose(),
				() => void rendering.retire(),
			);
			const announced = heard(port, 'write');
			const write = writer.write(edited as typeof removeTodo, input as { id: string });
			await vi.waitFor(() => expect(announced).toHaveBeenCalled());
			const next = Promise.withResolvers<OwnerPort>();
			peer.reconnect(next.promise);
			const value = { id: 'a', title: 'Old', done: false };
			end.resolve({ ok: true, value: edited === (removeTodo as unknown) ? undefined : value });
			await write;

			server.rows[0]!.title = 'New';
			await rendering.prefetch(page, undefined);
			const rows = peer.read(page);
			peer.seedReceiver([rows])(rendering.dehydrateReads([rendering.read(page)]));
			closers.push(rows.subscribe(() => {}));
			const back = open();
			const outcome = heard(back, 'outcome');
			next.resolve(back);
			await vi.waitFor(() => expect(outcome).toHaveBeenCalled());
			await vi.waitFor(() => expect(rows.getSnapshot().value).toEqual(server.rows));
		},
	);

	it('refuses an edit to a peer’s draft once it hears of the create without the server’s ID', async () => {
		const { clock, server, end, writer, peer, throttled, sleep } = await silentTab();
		const rows = await observed(peer.read(todos));
		const value = { id: 'server-1', title: 'Reef', done: false };
		const added = writer.write(assignedTodo, { title: 'Reef' });
		await vi.waitFor(() => expect(rows()).toHaveLength(2));
		const edit = peer.write(setDone, { id: rows()[1]!.id, done: true }).catch((error) => error);
		await sleep();
		server.rows.push(value);
		end.resolve({ ok: true, value });
		await added;
		throttled.silent = false;
		await clock.advance(5_000);
		expect(await edit).toMatchObject({ code: 'dependency' });
		await vi.waitFor(() => expect(rows()).toEqual(server.rows));
	});

	it('leaves a create the server names for the app to settle with its reply', async () => {
		const end = Promise.withResolvers<DataReply>();
		const transport = vi.fn<Transport>(async () => ({ ok: true, value: undefined }));
		transport.mockReturnValueOnce(end.promise);
		const owner = createDataOwner({ transport });
		const options = { contracts: [assignedTodo, setDone] };
		const store = createReplica(createOwnerPort('ada', appPort(owner)), options);
		closers.push(() => void store.dispose());
		const added = store.write(assignedTodo, { title: 'Reef' }).catch((error) => error);
		await vi.waitFor(() => expect(transport).toHaveBeenCalled());
		const next = Promise.withResolvers<OwnerPort>();
		store.reconnect(next.promise);
		const { operationId } = await added;
		const value = { id: 'server-1', title: 'Reef', done: false };
		end.resolve({ ok: true, value });
		await end.promise;
		const back = createOwnerPort('ada', appPort(owner));
		const outcome = heard(back, 'outcome');
		next.resolve(back);
		await vi.waitFor(() => expect(outcome).toHaveBeenCalled());
		const edit = store.write(setDone, { id: operationId, done: true });
		store.settle(operationId, true, value);
		await edit;
		expect(transport.mock.lastCall![0].input).toEqual({ id: 'server-1', done: true });
	});

	it('drops a peer’s draft on its return once the replica that sent the create settled it', async () => {
		const server = createServer();
		const owner = createDataOwner({
			transport: async (request, signal) => {
				if (request.kind === 'write') throw new Error('no reply');
				return server.transport(request, signal);
			},
		});
		const open = () => createOwnerPort('ada', appPort(owner));
		const options = { contracts: [todos, assignedTodo] };
		const writer = createReplica(open(), options);
		const port = open();
		const failed = heard(port, 'outcome');
		const peer = createReplica(port, options);
		closers.push(
			() => void writer.dispose(),
			() => void peer.dispose(),
		);
		const rows = await observed(peer.read(todos));
		const error = await writer.write(assignedTodo, { title: 'Reef' }).catch((error) => error);
		assert.instanceOf(error, DataUncertainError);
		await vi.waitFor(() => expect(failed).toHaveBeenCalled());
		const next = Promise.withResolvers<OwnerPort>();
		peer.reconnect(next.promise);
		const value = { id: 'server-1', title: 'Reef', done: false };
		server.rows.push(value);
		writer.settle(error.operationId, true, value);
		await writer.read(todos).refresh();
		expect(rows()).toHaveLength(2);
		next.resolve(open());
		await vi.waitFor(() => expect(rows()).toEqual(server.rows));
	});

	it('recalls the last 256 writes, and none once the account has signed out', async () => {
		const owner = createDataOwner({
			transport: async () => ({ ok: false, code: 'refused' }),
			fence: 'explicit',
			fenceStorage: createMemoryFenceStorage(),
		});
		await owner.activate('ada');
		const connect = (account: string, unsettled?: string[]) => {
			const port = appPort(owner);
			const [live, reply, outcome] = ['live', 'reply', 'outcome'].map((t) => heard(port, t));
			port.start();
			port.postMessage({ t: 'hello', account, identity: contractIdentity(contracts) });
			port.postMessage({ t: 'ping', unsettled });
			return { port, live: live!, reply: reply!, outcome: outcome! };
		};
		const writer = connect('ada');
		for (let id = 0; id <= 256; id++)
			writer.port.postMessage({
				t: 'request',
				id,
				request: { kind: 'write', name: setDone.name, operationId: `op ${id}` },
				fresh: false,
				receipt: false,
			});
		await vi.waitFor(() => expect(writer.reply).toHaveBeenCalledTimes(257));
		const missed = ['op 0', 'op 1', 'op 256'];
		const back = connect('ada', missed);
		await vi.waitFor(() => expect(back.outcome).toHaveBeenCalledTimes(2));
		expect(back.outcome.mock.calls.map(([{ op }]) => op)).toEqual(['op 1', 'op 256']);

		await owner.activate('grace');
		const next = connect('grace', missed);
		// An outcome would arrive before the answer to a later ping.
		next.port.postMessage({ t: 'ping' });
		await vi.waitFor(() => expect(next.live).toHaveBeenCalledTimes(3));
		expect(next.outcome).not.toHaveBeenCalled();
	});

	it.each(['admission', 'save'])(
		'rolls back a write waiting on its journal before the new owner answers (%s)',
		async (phase) => {
			const first = replacementPort();
			const store = createReplica(first.port, journalOptions());
			closers.push(() => void store.dispose());
			if (phase === 'save') first.send({ t: 'live' });
			await store.publish(todos, undefined, createServer().rows);
			const list = store.read(todos);
			const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
			if (phase === 'save')
				await vi.waitFor(() =>
					expect(first.postMessage).toHaveBeenCalledWith(
						expect.objectContaining({ op: 'journal' }),
					),
				);
			expect(list.getSnapshot().value?.[0]!.done).toBe(true);
			const next = replacementPort();
			store.reconnect(Promise.resolve(next.port));
			await vi.waitFor(() => expect(list.getSnapshot().value?.[0]!.done).toBe(false));
			expect(await edit).toMatchObject({ code: 'unsent' });
			next.send({ t: 'live' });
			await new Promise<void>((resolve) => postHostTask(resolve));
			expect(next.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'journal' }));
			expect(next.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ t: 'request' }));
		},
	);

	it('reports admission and idle heartbeats only to the accepting replica', async () => {
		const clock = installTestClock();
		closers.push(() => clock.uninstall());
		const report = vi.fn(() => {
			throw new Error('observer');
		});
		const global = vi.fn();
		closers.push(observeData(global));
		const first = replacementPort();
		const peer = replacementPort();
		const store = createReplica(first.port, { contracts, [onDataEvent]: report });
		const other = createReplica(peer.port, { contracts });
		closers.push(
			() => void store.dispose(),
			() => void other.dispose(),
		);
		peer.send({ t: 'live' });
		await clock.advance(5_000);
		expect(report).not.toHaveBeenCalled();
		first.send({ t: 'live' });
		first.send({ t: 'live' });
		await clock.advance(5_000);
		first.send({ t: 'live' });
		expect(report.mock.calls).toEqual([['replica_live'], ['replica_live'], ['replica_live']]);
		expect(global).not.toHaveBeenCalledWith('replica_live');
		await store.dispose();
		first.send({ t: 'live' });
		expect(report).toHaveBeenCalledTimes(3);
	});

	it.each(['throws', 'replaces the port'])(
		'reports only a still-current reply when a subscriber %s on resume',
		async (action) => {
			const first = replacementPort();
			const next = replacementPort();
			const report = vi.fn();
			const store = createReplica(first.port, { contracts, [onDataEvent]: report });
			closers.push(() => void store.dispose());
			await store.publish(todos, undefined, createServer().rows);
			const list = store.read(todos);
			document.dispatchEvent(new Event('freeze'));
			document.dispatchEvent(new Event('resume'));
			const stop = list.subscribe(() => {
				if (!list.getSnapshot().value) return;
				if (action === 'throws') throw new Error('subscriber');
				store.reconnect(Promise.resolve(next.port));
			});
			first.send({ t: 'live' });
			if (action === 'throws') {
				expect(() => first.send({ t: 'live' })).toThrow('subscriber');
				expect(list.getSnapshot().value?.[0]?.title).toBe('Tides');
			} else {
				first.send({ t: 'live' });
				await Promise.resolve();
				expect(report).not.toHaveBeenCalled();
				next.send({ t: 'live' });
			}
			stop();
			expect(report.mock.calls).toEqual([['replica_live']]);
		},
	);

	it('counts only the new confirmation if an app port resumes synchronously during admission', async () => {
		const first = replacementPort();
		const report = vi.fn();
		const store = createReplica(first.port, { contracts, [onDataEvent]: report });
		closers.push(() => void store.dispose());
		await store.publish(todos, undefined, createServer().rows);
		const list = store.read(todos);
		document.dispatchEvent(new Event('freeze'));
		document.dispatchEvent(new Event('resume'));
		first.send({ t: 'live' });
		const stop = list.subscribe(() => {
			if (!list.getSnapshot().value) return;
			stop();
			document.dispatchEvent(new Event('freeze'));
			first.postMessage.mockImplementationOnce(() => first.send({ t: 'live' }));
			document.dispatchEvent(new Event('resume'));
		});
		first.send({ t: 'live' });
		expect(list.getSnapshot().value?.[0]?.title).toBe('Tides');
		expect(report.mock.calls).toEqual([['replica_live']]);
	});

	it.each(['shared', 'dedicated', 'app'])(
		'reports a %s reply only if it stays accepted when a subscriber freezes the page',
		async (kind) => {
			const { transport } = createServer();
			if (kind === 'shared') sharedWorkers(transport);
			if (kind === 'dedicated') dedicatedWorkers(transport);
			const port =
				kind === 'app'
					? createOwnerPort('ada', appPort(createDataOwner({ transport })))
					: sharedOwner('refreeze');
			const report = vi.fn();
			const store = createReplica(port, { contracts, [onDataEvent]: report });
			closers.push(() => void store.dispose());
			const list = store.read(todos);
			await observed(list);
			report.mockClear();
			document.dispatchEvent(new Event('freeze'));
			let refrozen = false;
			const stop = list.subscribe(() => {
				if (!list.getSnapshot().value || refrozen) return;
				refrozen = true;
				document.dispatchEvent(new Event('freeze'));
			});
			document.dispatchEvent(new Event('resume'));
			await vi.waitFor(() => expect(refrozen).toBe(true));
			stop();
			expect(list.getSnapshot().value).toBeUndefined();
			// Only an app-supplied port loses its admission on freeze.
			expect(report.mock.calls).toEqual(kind === 'app' ? [] : [['replica_live']]);
			report.mockClear();
			document.dispatchEvent(new Event('resume'));
			await vi.waitFor(() => expect(list.getSnapshot().value).toBeDefined());
			expect(report.mock.calls).toEqual([['replica_live']]);
		},
	);

	it('keeps the account hidden across replacement while frozen until the new owner confirms resume', async () => {
		const first = replacementPort();
		const report = vi.fn();
		const store = createReplica(first.port, { contracts, [onDataEvent]: report });
		closers.push(() => void store.dispose());
		const list = store.read(todos);
		await store.publish(todos, undefined, createServer().rows);
		document.dispatchEvent(new Event('freeze'));
		first.send({ t: 'live' });
		const next = replacementPort();
		store.reconnect(Promise.resolve(next.port));
		await Promise.resolve();
		document.dispatchEvent(new Event('resume'));
		first.send({ t: 'live' });
		next.send({ t: 'live' });
		expect(list.getSnapshot().value).toBeUndefined();
		expect(report).not.toHaveBeenCalled();
		next.send({ t: 'live' });
		expect(list.getSnapshot().value?.[0]?.title).toBe('Tides');
		expect(report.mock.calls).toEqual([['replica_live']]);
	});

	it('cannot confirm sign-out through a replacement that has not admitted the account', async () => {
		const first = createOwnerPort(
			'ada',
			appPort(createDataOwner({ transport: createServer().transport })),
		);
		const store = createReplica(first, { contracts });
		closers.push(() => void store.dispose());
		await store.prefetch(todos, undefined);
		const next = createOwnerPort('ada', { postMessage: vi.fn(), addEventListener() {} });
		store.reconnect(Promise.resolve(next));
		await Promise.resolve();
		await expect(store.retire()).rejects.toThrow(/sign.out/);
		expect(next.postMessage).not.toHaveBeenCalledWith({ t: 'retire' });
	});

	it.each(['another account', 'unbound', 'rejected', 'refused'])(
		'retires when a replacement connection is %s',
		async (failure) => {
			const server = createServer();
			const first = createOwnerPort(
				'ada',
				appPort(createDataOwner({ transport: server.transport })),
			);
			const store = createReplica(first, { contracts });
			closers.push(() => void store.dispose());
			const list = store.read(todos);
			await observed(list);
			const supplied = { close: vi.fn(), postMessage: vi.fn(), addEventListener() {} };
			const denied = createDataOwner({ transport: server.transport, fence: 'explicit' });
			const next =
				failure === 'refused'
					? createOwnerPort('ada', appPort(denied))
					: failure === 'another account'
						? createOwnerPort('grace', supplied)
						: supplied;
			store.reconnect(
				failure === 'rejected' ? Promise.reject(new Error('gone')) : Promise.resolve(next),
			);
			await vi.waitFor(() => expect(store.retired).toBe(true));
			expect(list.getSnapshot().value).toBeUndefined();
			expect(supplied.postMessage).not.toHaveBeenCalled();
			if (next === supplied && failure !== 'rejected') expect(supplied.close).toHaveBeenCalled();
		},
	);

	it.each([
		['direct', 'timeout', 'unconfirmed'],
		['promised', 'timeout', 'unconfirmed'],
		['direct', 'failed ping', 'unconfirmed'],
		['direct', 'timeout', 'ada'],
		['promised', 'failed ping', 'ada'],
		['promised', 'failed ping', 'grace'],
	])(
		'requires both owners to admit the app-supplied port for fallback (%s, %s, %s)',
		async (mode, failure, account) => {
			const clock = installTestClock();
			closers.push(() => clock.uninstall());
			const local = createServer();
			const fallback = createDataOwner({
				transport: local.transport,
				fence: 'explicit',
				fenceStorage: createMemoryFenceStorage(),
			});
			const confirmed = account !== 'unconfirmed';
			await fallback.activate(confirmed ? account : 'ada');
			const fallbackOwner = vi.fn(() => fallback);
			let reply!: (event: { data: unknown }) => void;
			const port = createOwnerPort('ada', {
				addEventListener: (_, listener) => (reply = listener),
				postMessage: vi.fn((message: unknown) => {
					const { t } = message as { t: string };
					if (failure === 'failed ping' && t === 'ping') throw new Error('closed');
					if (confirmed && t === 'hello') reply({ data: { t: 'live' } });
				}),
				close: vi.fn(() => {
					reply({ data: { t: 'retired' } });
					throw new Error('closed');
				}),
			});
			const store = createReplica(mode === 'promised' ? Promise.resolve(port) : port, {
				contracts,
				fallbackOwner,
			});
			closers.push(() => void store.dispose());
			const signal = store.retirementSignal;
			const onRetire = vi.fn();
			signal.addEventListener('abort', onRetire);
			const loading = store.read(todos).refresh();
			const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
			await Promise.resolve();
			await clock.advance(20_000);
			expect(signal.aborted).toBe(account !== 'ada');
			expect(signal.reason?.cause === 'owner-lost').toBe(!confirmed);
			expect(onRetire).toHaveBeenCalledTimes(account === 'ada' ? 0 : 1);
			await loading;
			expect(store.retired).toBe(account !== 'ada');
			expect(fallbackOwner).toHaveBeenCalledTimes(confirmed ? 1 : 0);
			expect(port.close).toHaveBeenCalledOnce();
			if (account === 'ada') {
				expect(await edit).toBeInstanceOf(DataUncertainError);
				expect(local.log).toEqual(['list']);
			} else {
				expect(await edit).toBeInstanceOf(DataRetiredError);
				if (!confirmed)
					expect(port.postMessage).not.toHaveBeenCalledWith(
						expect.objectContaining({ t: 'request' }),
					);
				expect(local.log).toEqual([]);
			}
		},
	);

	it.each(['direct', 'promised'])(
		'rejects a conflicting %s app-supplied port before hello',
		async (mode) => {
			const port = createOwnerPort('ada', { postMessage: vi.fn(), addEventListener() {} });
			const store = createReplica(mode === 'direct' ? port : Promise.resolve(port), {
				contracts,
				account: 'grace',
			});
			await Promise.resolve();
			expect(store.retired).toBe(true);
			expect(port.postMessage).not.toHaveBeenCalled();
		},
	);

	it('keeps a promised port bound to its original account before the handshake', async () => {
		const server = createServer();
		const owner = createDataOwner({ transport: server.transport, fence: 'explicit' });
		await owner.activate('ada');
		const supplied = appPort(owner);
		const port = createOwnerPort('grace', supplied);
		const store = createReplica(Promise.resolve(port), replicaOptions);
		closers.push(() => void store.dispose());
		expect(() => createOwnerPort('ada', supplied)).toThrow(/new port/);
		await expect(store.write(setDone, { id: 'a', done: true })).rejects.toBeInstanceOf(
			DataRetiredError,
		);
		expect(server.log).toEqual([]);
	});

	it.each(['same', 'replacement'])(
		'retires both replicas and ignores late replies when the %s owner switches accounts in memory',
		async (host) => {
			vi.stubGlobal('indexedDB', undefined);
			vi.stubGlobal('BroadcastChannel', undefined);
			const late = Promise.withResolvers<DataReply>();
			const transport = vi.fn<Transport>((_, _signal, show) => {
				show!([{ id: 'a', title: 'Alice', done: false }]);
				return late.promise;
			});
			const fenceStorage = createMemoryFenceStorage();
			const make = () => createDataOwner({ transport, fence: 'explicit', fenceStorage });
			const owner = make();
			serveTabs(owner);
			const open = (account: string) => {
				const store = createReplica(sharedOwner(account), replicaOptions);
				closers.push(() => void store.dispose());
				return { store, handle: store.read(todos) };
			};
			await owner.activate('alice');
			const alice = open('alice');
			const peer = open('alice');
			for (const tab of [alice, peer])
				expect((await observed(tab.handle))()[0]!.title).toBe('Alice');

			const next = host === 'same' ? owner : make();
			await next.activate('bob');
			await vi.waitFor(() => expect(alice.store.retired && peer.store.retired).toBe(true));
			serveTabs(next);
			const value = [{ id: 'a', title: 'Bob', done: false }];
			transport.mockResolvedValue({ ok: true, value });
			const bob = open('bob');
			const list = await observed(bob.handle);
			expect(list()).toEqual(value);
			late.resolve({ ok: true, value: [{ id: 'a', title: 'Late Alice', done: false }] });
			await landed();
			expect(alice.handle.getSnapshot().value).toBeUndefined();
			expect(peer.handle.getSnapshot().value).toBeUndefined();
			expect(list()).toEqual(value);
		},
	);

	it('admits only the winning owner when memory grants for the same account overlap', async () => {
		const fenceStorage = createMemoryFenceStorage();
		const make = () =>
			createDataOwner({ transport: createServer().transport, fence: 'explicit', fenceStorage });
		const owners = [make(), make()];
		const results = await Promise.allSettled(owners.map((owner) => owner.activate('alice')));
		const tabs = owners.map((owner) => {
			serveTabs(owner);
			const store = createReplica(sharedOwner('alice'), replicaOptions);
			closers.push(() => void store.dispose());
			return store;
		});
		await vi.waitFor(() => expect(tabs.filter((tab) => tab.retired)).toHaveLength(1));
		const live = tabs.find((tab) => !tab.retired)!;
		expect(results[tabs.indexOf(live)]!.status).toBe('fulfilled');
		expect((await observed(live.read(todos)))()[0]!.title).toBe('Tides');
	});

	it('restores a grant only from the same memory fence, even when caches and account names match', async () => {
		const storage = memoryStorage();
		const commit = vi.spyOn(storage, 'commit');
		const persist = () => ({
			storage,
			partition: 'alice',
			key: 'a session secret of at least sixteen bytes',
			budget: 4096,
			delay: 0,
		});
		const fenceStorage = createMemoryFenceStorage();
		const options = { fence: 'explicit', fenceStorage, persist, transport: unshared } as const;
		const open = (owner: DataOwner) => {
			serveTabs(owner);
			const store = createReplica(sharedOwner('alice'), { ...replicaOptions, persist: persist() });
			closers.push(() => void store.dispose());
			return store;
		};
		const first = createDataOwner({ ...options, transport: createServer().transport });
		await first.activate('alice');
		const tab = open(first);
		await observed(tab.read(todos));
		await vi.waitFor(() => expect(commit).toHaveBeenCalled());
		await tab.dispose();

		const legacy = open(
			createDataOwner({ ...options, fence: true, transport: createServer().transport }),
		);
		await observed(legacy.read(todos));
		await legacy.retire();
		const restored = open(createDataOwner(options));
		expect((await observed(restored.read(todos)))()[0]!.title).toBe('Tides');
		const separate = createDataOwner({ ...options, fenceStorage: createMemoryFenceStorage() });
		await separate.activate('alice');
		const cold = open(separate).read(todos);
		closers.push(cold.subscribe(() => {}));
		await vi.waitFor(() => expect(cold.getSnapshot().status).toBe('error'));
		expect(cold.getSnapshot().value).toBeUndefined();
		await separate.activate(null);
		expect(restored.retired).toBe(false);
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
					close() {
						this.onmessage = null;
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
		await vi.waitFor(() => expect(messages).toContainEqual(LIVE));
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

	it.each(['reply', 'rejection'])('keeps a delayed write %s within its grant', async (end) => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const owner = createDataOwner({
			fence: 'explicit',
			transport: async (request) => {
				if (request.operationId === 'first') {
					await gate;
					if (end === 'rejection') throw new Error('offline');
				}
				return { ok: true, value: true };
			},
		});
		const tab = () => {
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			closers.push(() => (channel.port1.close(), channel.port2.close()));
			const messages: { t: string; id?: number; op?: string }[] = [];
			channel.port2.onmessage = ({ data }) => messages.push(data);
			return { port: channel.port2, messages };
		};
		const writer = tab();
		const peer = tab();
		const activate = async () => {
			await owner.activate('ada');
			for (const { port, messages } of [writer, peer]) {
				messages.length = 0;
				port.postMessage({ t: 'hello', account: 'ada', identity: contractIdentity(contracts) });
			}
			await vi.waitFor(() => {
				for (const { messages } of [writer, peer]) expect(messages).toContainEqual(LIVE);
			});
		};
		const send = (id: number, operationId: string) =>
			writer.port.postMessage({
				t: 'request',
				id,
				request: { kind: 'write', name: setDone.name, input: { id: 'a', done: true }, operationId },
			});
		await activate();
		send(1, 'first');
		await vi.waitFor(() =>
			expect(peer.messages).toContainEqual(expect.objectContaining({ t: 'write', op: 'first' })),
		);
		await activate();
		release();
		send(2, 'second');
		await vi.waitFor(() => {
			expect(writer.messages).toContainEqual(expect.objectContaining({ t: 'reply', id: 2 }));
			expect(peer.messages).toContainEqual(expect.objectContaining({ t: 'outcome', op: 'second' }));
		});
		expect(writer.messages.some((message) => message.id === 1)).toBe(false);
		expect(peer.messages.some((message) => message.op === 'first')).toBe(false);
	});

	it.each(['write', 'read'] as const)(
		'sends no %s a port delivered under the old grant once the host activates another account',
		async (kind) => {
			// The host gives its transport the new account's credentials as it calls activate.
			let account = 'alice';
			const sent: string[] = [];
			const owner = createDataOwner({
				fence: 'explicit',
				fenceStorage: createMemoryFenceStorage(),
				transport: async (request) => {
					sent.push(`${request.kind} as ${account}`);
					return { ok: true, value: kind === 'read' ? [] : true };
				},
			});
			await owner.activate('alice');
			let receive!: Parameters<OwnerPort['addEventListener']>[1];
			const heard: { t: string; id?: number }[] = [];
			owner.connect({
				postMessage: (message) => heard.push(message as (typeof heard)[number]),
				addEventListener: (_, listener) => (receive = listener),
			});
			receive({ data: { t: 'hello', account: 'alice', identity: contractIdentity(contracts) } });
			await vi.waitFor(() => expect(heard).toContainEqual(LIVE));
			const send = (id: number) =>
				receive({
					data: {
						t: 'request',
						id,
						request:
							kind === 'write'
								? { kind, name: setDone.name, input: { id: 'a', done: true }, operationId: `${id}` }
								: { kind, name: todos.name },
						fresh: true,
					},
				});
			send(1);
			await vi.waitFor(() =>
				expect(heard).toContainEqual(expect.objectContaining({ t: 'reply', id: 1 })),
			);
			send(2);
			account = 'bob';
			await owner.activate('bob');
			await landed();
			expect(sent).toEqual([`${kind} as alice`]);
			expect(heard).toContainEqual({ t: 'retired' });
			expect(heard.some((message) => message.id === 2)).toBe(false);
		},
	);

	it.each(['persist', 'key'] as const)(
		'saves to the next account’s cache when the host activates it from the %s callback',
		async (hook) => {
			const storages = { alice: memoryStorage(), bob: memoryStorage() };
			const commits = {
				alice: vi.spyOn(storages.alice, 'commit'),
				bob: vi.spyOn(storages.bob, 'commit'),
			};
			let switching: Promise<void> | undefined;
			const activateBob = (account: string) => {
				if (account === 'alice') switching ??= owner.activate('bob');
			};
			const persist = (account: string): PersistOptions => ({
				storage: storages[account as keyof typeof storages],
				partition: account,
				key: 'a session secret of at least sixteen bytes',
			});
			const owner = createDataOwner({
				transport: createServer().transport,
				fence: 'explicit',
				fenceStorage: createMemoryFenceStorage(),
				persist(account) {
					if (hook === 'persist') activateBob(account);
					const options = persist(account);
					return hook === 'key'
						? { ...options, key: () => (activateBob(account), options.key as string) }
						: options;
				},
			});
			const open = (account: string) => {
				const store = createReplica(createOwnerPort(account, appPort(owner)), {
					contracts,
					persist: persist(account),
				});
				closers.push(() => void store.dispose());
				return store;
			};
			await owner.activate('alice');
			const alice = open('alice');
			closers.push(alice.read(todos).subscribe(() => {}));
			await vi.waitFor(() => expect(switching).toBeDefined());
			await switching;
			await vi.waitFor(() => expect(alice.retired).toBe(true));

			await observed(open('bob').read(todos));
			await vi.waitFor(() => expect(commits.bob).toHaveBeenCalled());
			expect(commits.alice).not.toHaveBeenCalled();
		},
	);

	/** Alice's owner with her cache saved, whose next fence record can fail or wait. */
	async function aliceCached(saving?: Promise<void>, local = false) {
		const backing = memoryStorage();
		const commit = vi.fn(async (...args: Parameters<typeof backing.commit>) => {
			await saving;
			return backing.commit(...args);
		});
		const persist = (account: string) => ({
			storage: { ...backing, commit },
			partition: account,
			key: 'a session secret of at least sixteen bytes',
		});
		const fence = createMemoryFenceStorage();
		const failure = new Error('fence unavailable');
		let beforeRecord: (() => Promise<void>) | undefined;
		const owner = createDataOwner({
			transport: createServer().transport,
			fence: 'explicit',
			fenceStorage: {
				...fence,
				connect(mode, notify) {
					const connection = fence.connect(mode, notify);
					return {
						transact(update) {
							const before = update && beforeRecord;
							if (!before) return connection.transact(update);
							beforeRecord = undefined;
							return before().then(() => connection.transact(update));
						},
					};
				},
			},
			persist,
		});
		await owner.activate('alice');
		const alice = local
			? createReplica(null, {
					contracts,
					account: 'alice',
					persist: persist('alice'),
					fallbackOwner: () => owner,
				})
			: createReplica(createOwnerPort('alice', appPort(owner)), {
					contracts,
					persist: persist('alice'),
				});
		closers.push(() => void alice.dispose());
		await observed(alice.read(todos));
		await vi.waitFor(() => expect(commit).toHaveBeenCalled());
		const partition = commit.mock.calls[0]![0];
		const saved = () => backing.index(partition).then((index) => index.length);
		return {
			owner,
			saved,
			failure,
			failNextRecord: () => (beforeRecord = () => Promise.reject(failure)),
			holdNextRecord: (until: Promise<void>) => (beforeRecord = () => until),
		};
	}

	it('answers a retired port’s sign-out only once activation has erased the cache', async () => {
		const { owner, saved, holdNextRecord } = await aliceCached();
		await vi.waitFor(async () => expect(await saved()).toBe(1));
		let receive!: Parameters<OwnerPort['addEventListener']>[1];
		const heard: unknown[] = [];
		owner.connect({
			postMessage: (message) => heard.push(message),
			addEventListener: (_, listener) => (receive = listener),
		});
		receive({ data: { t: 'hello', account: 'alice', identity: contractIdentity(contracts) } });
		await vi.waitFor(() => expect(heard).toContainEqual(LIVE));
		const recording = Promise.withResolvers<void>();
		holdNextRecord(recording.promise);
		const activation = owner.activate('bob');
		expect(heard).toContainEqual({ t: 'retired' });
		heard.length = 0;
		receive({ data: { t: 'retire' } });
		await landed();
		// Bob is not yet recorded as pending, so Alice's cache is still there.
		expect(heard).toEqual([]);
		expect(await saved()).toBe(1);
		recording.resolve();
		await vi.waitFor(() => expect(heard).toEqual([{ t: 'retired' }]));
		expect(await saved()).toBe(0);
		await activation;
	});

	it('keeps the recorded account’s cache when activation cannot record the next one', async () => {
		const { owner, saved, failure, failNextRecord } = await aliceCached();
		await vi.waitFor(async () => expect(await saved()).toBe(1));
		failNextRecord();
		await expect(owner.activate('bob')).rejects.toBe(failure);
		expect(await saved()).toBe(1);
		await owner.activate('bob');
		expect(await saved()).toBe(0);
	});

	it.each(['port', 'local'])(
		'signs in after a failed activation only once a %s replica’s revoked cache is erased',
		async (mode) => {
			const saving = Promise.withResolvers<void>();
			const { owner, saved, failure, failNextRecord } = await aliceCached(
				saving.promise,
				mode === 'local',
			);
			failNextRecord();
			const failed = expect(owner.activate('bob')).rejects.toBe(failure);
			let signedIn = false;
			const retry = owner.activate('bob').then(() => (signedIn = true));
			await landed();
			// Alice's save is still being written: Bob must not be signed in before it is erased.
			expect(signedIn).toBe(false);
			saving.resolve();
			await failed;
			await retry;
			expect(await saved()).toBe(0);
		},
	);

	it.each([
		['eviction', 'rejection'],
		['eviction', 'error reply'],
		['reactivation', 'rejection'],
		['reactivation', 'error reply'],
	])('shares a newer receipt after %s and a late %s', async (replacement, failure) => {
		const receipt = read({
			name: 'receipt',
			input: schema<{ operationId: string }>(() => true),
			output: schema<{ applied: boolean }>((value) => typeof value?.applied === 'boolean'),
		});
		const persist = {
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			storage: memoryStorage(),
			journal: { writes: [setDone], receipt },
		};
		const old = Promise.withResolvers<DataReply>();
		let lookups = 0;
		const owner = createDataOwner({
			fence: 'explicit',
			persist: () => persist,
			transport: async ({ input }) => {
				if ((input as { operationId: string }).operationId === 'edit') {
					if (++lookups === 1) return old.promise;
					if (lookups > 2) throw new Error('offline');
				}
				return { ok: true, value: { applied: true } };
			},
		});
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
		const open = () => {
			const tab = createReplica(sharedOwner('ada'), {
				contracts: [setDone, receipt],
				persist,
			});
			closers.push(() => void tab.dispose());
			return tab;
		};
		await owner.activate('ada');
		const first = open();
		const edit = { operationId: 'edit' };
		void first.read(receipt, edit).refresh();
		await vi.waitFor(() => expect(lookups).toBe(1));
		if (replacement === 'eviction') {
			// Fill the owner's recent receipt history while the oldest lookup is still pending.
			await Promise.all(
				Array.from({ length: 256 }, (_, i) =>
					first.read(receipt, { operationId: String(i) }).refresh(),
				),
			);
		} else {
			await owner.activate('ada');
		}
		const newer = open().read(receipt, edit);
		await newer.refresh();
		expect(newer.getSnapshot().value).toEqual({ applied: true });

		if (failure === 'rejection') old.reject(new Error('offline'));
		else old.resolve({ ok: false, code: 'unavailable' });
		const later = open().read(receipt, edit);
		await later.refresh();
		expect(later.getSnapshot().value).toEqual({ applied: true });
		expect(lookups).toBe(2);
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
				close() {
					this.onmessage = null;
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
				close() {
					this.onmessage = null;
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

	describe('when the host disconnects a port', () => {
		// A synchronous adapter lets the host report a loss between any two messages.
		function connectedTab(owner: DataOwner, account = 'ada') {
			let receive!: Parameters<OwnerPort['addEventListener']>[1];
			const postMessage = vi.fn<OwnerPort['postMessage']>();
			const port: OwnerPort = {
				postMessage,
				addEventListener: (_, listener) => (receive = listener),
			};
			owner.connect(port);
			const disconnect = () => owner.disconnect(port);
			closers.push(disconnect);
			const send = (data: unknown) => receive({ data });
			const hello = () => send({ t: 'hello', account, identity: contractIdentity(contracts) });
			return { send, hello, postMessage, disconnect };
		}
		function tab(owner: DataOwner, account = 'ada') {
			const peer = connectedTab(owner, account);
			peer.hello();
			return peer;
		}
		const read = { t: 'request', id: 1, request: { kind: 'read', name: todos.name } };
		const feed = { t: 'listen', id: 2, request: { name: todoChanges.name, cursor: null } };
		const edit = (operationId: string) => ({
			t: 'request',
			id: 3,
			request: { kind: 'write', name: addTodo.name, input: { title: operationId }, operationId },
		});

		it('aborts a read for grant retirement before notifying a port that disconnects', async () => {
			const reply = Promise.withResolvers<DataReply>();
			const transport = vi.fn<Transport>(() => reply.promise);
			const owner = createDataOwner({ fence: 'explicit', transport });
			await owner.activate('ada');
			const peer = tab(owner);
			peer.send(read);
			await vi.waitFor(() => expect(transport).toHaveBeenCalled());
			peer.postMessage.mockImplementationOnce(peer.disconnect);
			await owner.activate(null);
			expect(transport.mock.calls[0]![1].reason.cause).toBe('grant-retired');
			reply.resolve({ ok: true, value: [] });
		});

		it('keeps a shared read and feed until the last tab leaves, even if delivery closes a port', async () => {
			let preview!: (value: unknown) => void;
			const reply = Promise.withResolvers<DataReply>();
			const transport = vi.fn<Transport>((_, __, show) => {
				preview = show!;
				return reply.promise;
			});
			const listen = vi.fn<Listener>(async function* (_, signal) {
				yield {};
				await new Promise((resolve) => signal.addEventListener('abort', resolve));
			});
			const owner = createDataOwner({ transport, listen });
			const first = tab(owner);
			const peer = tab(owner);
			for (const replica of [first, peer]) {
				replica.send(read);
				replica.send(feed);
			}
			await vi.waitFor(() =>
				expect(first.postMessage).toHaveBeenCalledWith(expect.objectContaining({ t: 'frame' })),
			);
			first.postMessage.mockImplementationOnce(() => {
				first.disconnect();
				throw new Error('port closed');
			});
			preview([]);
			expect(peer.postMessage).toHaveBeenCalledWith(
				expect.objectContaining({ t: 'preview', value: [] }),
			);
			expect(transport).toHaveBeenCalledOnce();
			expect(listen).toHaveBeenCalledOnce();
			const signals = [transport.mock.calls[0]![1], listen.mock.calls[0]![1]];
			expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
			const next = tab(owner);
			for (const signal of signals)
				signal.addEventListener('abort', () => {
					next.send(read);
					next.send(feed);
				});
			peer.disconnect();
			expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
			await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
			expect(listen).toHaveBeenCalledTimes(2);
			reply.resolve({ ok: true, value: [] });
		});

		it('marks a shared reload handed from a departing tab to a queued peer', async () => {
			const reply = Promise.withResolvers<DataReply>();
			const transport = vi.fn<Transport>((_, __, preview) => {
				preview!([]);
				return reply.promise;
			});
			const owner = createDataOwner({ fence: 'explicit', transport });
			await owner.activate('ada');
			const first = tab(owner);
			const peer = tab(owner);
			const reload = { ...read, fresh: true, after: 1 };
			first.send(reload);
			await vi.waitFor(() => {
				expect(transport).toHaveBeenCalledOnce();
				expect(peer.postMessage).toHaveBeenCalledWith(LIVE);
			});
			peer.send(reload);
			first.disconnect();
			await vi.waitFor(() =>
				expect(peer.postMessage).toHaveBeenCalledWith(expect.objectContaining({ t: 'preview' })),
			);
			expect(transport).toHaveBeenCalledOnce();
			reply.resolve({ ok: true, value: [] });
			await vi.waitFor(() =>
				expect(peer.postMessage).toHaveBeenCalledWith(
					expect.objectContaining({ t: 'reply', reload: expect.any(String) }),
				),
			);
		});

		it.each([true, 'explicit'] as const)(
			'drops an unanswered receipt when its last queued reader leaves with fence %s',
			async (fence) => {
				const lookup = Promise.withResolvers<DataReply>();
				const other = Promise.withResolvers<DataReply>();
				const receipt = {
					t: 'request',
					id: 4,
					receipt: true,
					request: { kind: 'read', name: 'receipt', input: { operationId: 'one' } },
				};
				const applied = { ok: true, value: { applied: true } } as const;
				const transport = vi
					.fn<Transport>()
					.mockReturnValueOnce(other.promise)
					.mockReturnValueOnce(lookup.promise)
					.mockResolvedValue(applied);
				const owner = createDataOwner({ fence, transport });
				if (fence === 'explicit') await owner.activate('ada');
				const first = tab(owner);
				const peer = tab(owner);
				const leaving = tab(owner);
				first.send(read);
				first.send(receipt);
				await vi.waitFor(() => {
					expect(transport).toHaveBeenCalledTimes(2);
					expect(peer.postMessage).toHaveBeenCalledWith(LIVE);
				});
				await vi.waitFor(() => expect(leaving.postMessage).toHaveBeenCalledWith(LIVE));
				leaving.send(receipt);
				peer.send(read);
				first.disconnect();
				leaving.disconnect();
				lookup.resolve({ ok: true, value: { applied: false } });
				other.resolve({ ok: true, value: [] });
				await vi.waitFor(() =>
					expect(peer.postMessage).toHaveBeenCalledWith(
						expect.objectContaining({ t: 'reply', id: 1 }),
					),
				);
				peer.send(receipt);
				await vi.waitFor(() =>
					expect(peer.postMessage).toHaveBeenCalledWith(
						expect.objectContaining({ t: 'reply', id: 4 }),
					),
				);
				expect(peer.postMessage).toHaveBeenCalledWith(
					expect.objectContaining({ t: 'reply', id: 4, reply: applied }),
				);
			},
		);

		function replicaFor(peer: ReturnType<typeof tab>, seed?: string, persist?: PersistOptions) {
			const store = createReplica(
				{
					postMessage: peer.send,
					addEventListener: (_, receive) =>
						peer.postMessage.mockImplementation((data) => receive({ data })),
				},
				{ ...replicaOptions, seed, persist },
			);
			closers.push(() => void store.dispose());
			return store;
		}

		it.each([true, 'explicit'] as const)(
			'refreshes a returning cursorless tab before a shared feed opens with fence %s',
			async (fence) => {
				const server = createServer();
				const connections: AbortSignal[] = [];
				const owner = createDataOwner({
					fence,
					transport: server.transport,
					async *listen(_, signal) {
						connections.push(signal);
						if (connections.length === 1) yield {};
						await new Promise((resolve) => signal.addEventListener('abort', resolve));
					},
				});
				if (fence === 'explicit') await owner.activate('ada');
				const store = replicaFor(tab(owner));
				const list = await observed(store.read(todos));
				const changes = listen(store, todoChanges);
				const stop = changes.subscribe(() => {});
				await vi.waitFor(() => expect(changes.getSnapshot().status).toBe('live'));
				stop();
				await vi.waitFor(() => expect(connections[0]!.aborted).toBe(true));

				server.rows[0]!.title = 'Atoll';
				const other = replicaFor(tab(owner));
				closers.push(listen(other, todoChanges).subscribe(() => {}));
				await vi.waitFor(() => expect(connections).toHaveLength(2));
				closers.push(changes.subscribe(() => {}));
				await vi.waitFor(() => expect(list()[0]!.title).toBe('Atoll'));
				expect(changes.getSnapshot().status).toBe('connecting');
			},
		);

		it.each([
			[true, 'complete', 'next'],
			[true, 'pending', 'next'],
			[true, 'gap', 'next'],
			['explicit', 'complete', 'next'],
			['explicit', 'pending', 'next'],
			['explicit', 'gap', 'next'],
			[true, 'complete', null],
			[true, 'pending', null],
			[true, 'evicted', null],
			['explicit', 'complete', null],
			['explicit', 'pending', null],
			['explicit', 'evicted', null],
		] as const)(
			'reloads a joining peer at a different cursor before the first frame with fence %s (refresh %s, upstream %s)',
			async (fence, refresh, upstream) => {
				const gap = refresh === 'gap';
				const replay = upstream !== null && !gap;
				const server = createServer();
				const transport = vi.fn(server.transport);
				const reply = Promise.withResolvers<DataReply>();
				const open = Promise.withResolvers<void>();
				const cursors: Array<string | null> = [];
				const persist =
					refresh === 'evicted'
						? {
								storage: memoryStorage(),
								partition: 'ada',
								key: 'a session secret of at least sixteen bytes',
								delay: 0,
							}
						: undefined;
				const owner = createDataOwner({
					fence,
					transport,
					persist: persist && (() => persist),
					async *listen(request, signal) {
						cursors.push(request.cursor);
						await open.promise;
						// A new position does not replay changes before the connection opened.
						yield upstream === null ? { cursor: 'new' } : { gap };
						if (!replay || cursors.length > 1)
							await new Promise((resolve) => signal.addEventListener('abort', resolve));
					},
				});
				if (fence === 'explicit') await owner.activate('ada');
				const first = tab(owner);
				first.send({ ...feed, request: { ...feed.request, cursor: upstream } });
				const store = replicaFor(
					tab(owner),
					devalue.stringify({ reads: [], cursors: [[todoChanges.name + '\nundefined', 'old']] }),
					persist,
				);
				const list = store.read(persist ? { ...todos, keep: 0, fresh: 60_000 } : todos);
				const title = () => list.getSnapshot().value?.[0]?.title;
				const leave = list.subscribe(() => {});
				closers.push(leave);
				await vi.waitFor(() => expect(title()).toBe('Tides'));
				server.rows[0]!.title = 'Atoll';
				if (refresh === 'pending') {
					transport.mockReturnValueOnce(reply.promise);
					if (upstream !== null) transport.mockRejectedValue(new Error('offline'));
				}
				const changes = listen(store, todoChanges);
				let stop = changes.subscribe(() => {
					if (gap && changes.getSnapshot().status === 'live') stop();
				});
				closers.push(() => stop());
				// A persistent replica must restore its cursor before it joins the first tab.
				if (!persist) first.disconnect();
				if (refresh === 'pending')
					await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
				else await vi.waitFor(() => expect(title()).toBe('Atoll'));
				if (persist) {
					first.disconnect();
					leave();
					await vi.waitFor(() => expect(title()).toBeUndefined());
				}
				expect(changes.getSnapshot().status).toBe('connecting');
				const earlier = structuredClone(server.rows);
				if (!replay) server.rows[0]!.title = 'Lagoon';
				open.resolve();
				if (!gap) await vi.waitFor(() => expect(changes.getSnapshot().status).toBe('live'));
				if (refresh === 'pending') {
					if (upstream === null) {
						stop();
						stop = changes.subscribe(() => {});
						await vi.waitFor(() => expect(changes.getSnapshot().status).toBe('live'));
					}
					expect(transport.mock.calls[1]![1].aborted).toBe(false);
					reply.resolve({ ok: true, value: earlier });
				}
				if (!replay) {
					if (persist) closers.push(list.subscribe(() => {}));
					await vi.waitFor(() => expect(title()).toBe('Lagoon'));
					if (gap) expect(changes.getSnapshot().status).toBe('connecting');
					return;
				}
				expect(cursors).toEqual(['next', 'next']);
				if (refresh === 'pending') await vi.waitFor(() => expect(title()).toBe('Atoll'));
				expect(transport).toHaveBeenCalledTimes(2);
			},
		);

		it.each([true, 'explicit'] as const)(
			'reports frames missed by an admitted peer with fence %s',
			async (fence) => {
				let opened = false;
				const advance = Promise.withResolvers<void>();
				const owner = createDataOwner({
					fence,
					transport: async () => ({ ok: true, value: [] }),
					async *listen(_, signal) {
						const stop = new Promise((resolve) => signal.addEventListener('abort', resolve));
						const reconnect = opened;
						opened = true;
						yield {};
						if (reconnect) return void (await stop);
						await advance.promise;
						if (fence === true) {
							yield { gap: true };
							return;
						}
						yield { event: { id: 'next' } };
						await stop;
					},
				});
				if (fence === 'explicit') await owner.activate('ada');
				const first = tab(owner);
				const peer = tab(owner);
				first.send(feed);
				await vi.waitFor(() => {
					expect(first.postMessage).toHaveBeenCalledWith(expect.objectContaining({ t: 'frame' }));
					expect(peer.postMessage).toHaveBeenCalledWith(LIVE);
				});
				for (let i = 0; i < 12; i++) peer.send({ t: 'ping' });
				peer.send(feed);
				if (fence === 'explicit')
					first.postMessage.mockImplementationOnce(() => queueMicrotask(first.disconnect));
				else first.disconnect();
				advance.resolve();
				await vi.waitFor(() =>
					expect(peer.postMessage).toHaveBeenCalledWith(
						expect.objectContaining({ t: 'frame', frame: { gap: true } }),
					),
				);
			},
		);

		it.each([
			['retry', true, 'failed'],
			['retry', 'explicit', 'failed'],
			['resume', true, 'failed'],
			['resume', 'explicit', 'failed'],
			['resubscribe', true, 'failed'],
			['resubscribe', 'explicit', 'failed'],
			['retry', true, 'complete'],
			['retry', 'explicit', 'complete'],
			['resubscribe', true, 'complete'],
			['resubscribe', 'explicit', 'complete'],
			['open', true, 'complete'],
			['open', 'explicit', 'complete'],
			['open', true, 'pending'],
			['open', 'explicit', 'pending'],
		] as const)(
			'reloads a change missed while a subscription waits: %s with fence %s (refresh %s)',
			async (recovery, fence, refresh) => {
				const server = createServer();
				const reply = Promise.withResolvers<DataReply>();
				const advance = Promise.withResolvers<void>();
				const open = Promise.withResolvers<void>();
				let attempt = 0;
				const transport = vi.fn<Transport>((...args) => {
					if (attempt === 2 && refresh === 'failed') throw new Error('offline');
					return server.transport(...args);
				});
				const owner = createDataOwner({
					fence,
					transport,
					async *listen(_, signal) {
						if (++attempt === 1) {
							yield recovery === 'resume' ? { cursor: 'start' } : {};
							await advance.promise;
							server.rows[0]!.title = 'Atoll';
							yield { event: server.rows[0] };
							return;
						}
						if (attempt === 2) {
							await open.promise;
							if (recovery !== 'open') throw new Error('offline');
						}
						yield {};
						await new Promise((resolve) => signal.addEventListener('abort', resolve));
					},
				});
				if (fence === 'explicit') await owner.activate('ada');
				const first = tab(owner);
				first.send(feed);
				const peer = tab(owner);
				const store = replicaFor(peer);
				const list = await observed(store.read(todos));
				expect(list()[0]!.title).toBe('Tides');
				const changes = listen(store, todoChanges);
				if (refresh !== 'failed' || recovery === 'resume') {
					// This tab has already been live. Only a resume has a cursor.
					const leave = changes.subscribe(() => {});
					await vi.waitFor(() => expect(changes.getSnapshot().status).toBe('live'));
					leave();
					if (refresh === 'pending') transport.mockReturnValueOnce(reply.promise);
				}
				// The first tab reconnects before the peer's queued subscription can run.
				first.postMessage.mockImplementation((message) => {
					if ((message as { t: string }).t === 'end') first.send(feed);
				});
				for (let i = 0; i < 12; i++) peer.send({ t: 'ping' });
				const statuses: string[] = [];
				const notify = () => statuses.push(changes.getSnapshot().status);
				let stop = changes.subscribe(notify);
				closers.push(() => stop());
				advance.resolve();
				if (refresh === 'pending')
					await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
				else if (refresh === 'complete')
					await vi.waitFor(() => expect(list()[0]!.title).toBe('Atoll'));
				else await vi.waitFor(() => expect(store.read(todos).getSnapshot().error).toBeDefined());
				expect(changes.getSnapshot().status).toBe('connecting');
				first.disconnect();
				if (recovery === 'open') {
					const earlier = structuredClone(server.rows);
					server.rows[0]!.title = 'Lagoon';
					open.resolve();
					await vi.waitFor(() => expect(changes.getSnapshot().status).toBe('live'));
					if (refresh === 'pending') {
						expect(transport.mock.calls[1]![1].aborted).toBe(false);
						reply.resolve({ ok: true, value: earlier });
					}
					await vi.waitFor(() => expect(list()[0]!.title).toBe('Lagoon'));
					return;
				}
				vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
				try {
					open.resolve();
					await vi.advanceTimersByTimeAsync(0);
					expect(statuses).toEqual(['offline']);
					// The early refresh cannot cover a second edit while the feed is offline.
					if (refresh === 'complete') server.rows[0]!.title = 'Lagoon';
					if (recovery === 'resubscribe') {
						stop();
						stop = changes.subscribe(notify);
					}
					await vi.advanceTimersByTimeAsync(1_000);
					expect(changes.getSnapshot().status).toBe('live');
					expect(list()[0]!.title).toBe(server.rows[0]!.title);
				} finally {
					vi.useRealTimers();
				}
			},
		);

		it.each([true, 'explicit'] as const)(
			'lets an admitted peer join a read and feed after missing heartbeats with fence %s',
			async (fence) => {
				const reply = Promise.withResolvers<DataReply>();
				const transport = vi.fn<Transport>((_, __, preview) => {
					preview!([]);
					return reply.promise;
				});
				const listen = vi.fn<Listener>(async function* (_, signal) {
					yield {};
					await new Promise((resolve) => signal.addEventListener('abort', resolve));
				});
				const owner = createDataOwner({ fence, transport, listen });
				if (fence === 'explicit') await owner.activate('ada');
				vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
				closers.push(() => vi.useRealTimers());
				const peer = tab(owner);
				await vi.waitFor(() => expect(peer.postMessage).toHaveBeenCalledWith(LIVE));
				await vi.advanceTimersByTimeAsync(20_000);
				const first = tab(owner);
				const other = tab(owner);
				other.send(read);
				other.send(feed);
				const leaving = tab(owner);
				first.send(read);
				first.send(feed);
				const frame = expect.objectContaining({ t: 'frame' });
				await vi.waitFor(() => {
					expect(other.postMessage).toHaveBeenCalledWith(frame);
					expect(first.postMessage).toHaveBeenCalledWith(frame);
					expect(leaving.postMessage).toHaveBeenCalledWith(LIVE);
				});

				for (let i = 0; i < 5; i++) peer.send({ t: 'ping' });
				leaving.send(read);
				leaving.send(feed);
				first.disconnect();
				peer.send(read);
				peer.send(feed);
				leaving.disconnect();
				other.send({ t: 'cancel', id: 1 });
				other.send({ t: 'unlisten', id: 2 });

				await vi.waitFor(() => expect(peer.postMessage).toHaveBeenCalledWith(frame));
				expect(peer.postMessage).toHaveBeenCalledWith(
					expect.objectContaining({ t: 'preview', value: [] }),
				);
				expect(transport).toHaveBeenCalledOnce();
				expect(listen).toHaveBeenCalledOnce();
				const signals = [transport.mock.calls[0]![1], listen.mock.calls[0]![1]];
				expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
				peer.disconnect();
				expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
				reply.resolve({ ok: true, value: [] });
			},
		);

		it('drops unsent reads and ignores late messages until a fresh port connects', async () => {
			const transport = vi.fn(createServer().transport);
			const owner = createDataOwner({ transport });
			const first = tab(owner);
			first.postMessage.mockClear();
			first.send(read);
			first.disconnect();
			first.disconnect();
			first.hello();
			first.send(edit('late'));
			const next = tab(owner);
			next.send(edit('fresh'));
			await vi.waitFor(() =>
				expect(next.postMessage).toHaveBeenCalledWith(expect.objectContaining({ t: 'reply' })),
			);
			expect(transport.mock.calls.map(([request]) => request.operationId)).toEqual(['fresh']);
			expect(first.postMessage).not.toHaveBeenCalled();
			next.disconnect();
		});

		it('releases a silent tab’s pending read after its heartbeat stopped', async () => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
			try {
				const reply = Promise.withResolvers<DataReply>();
				const transport = vi.fn<Transport>(() => reply.promise);
				const silent = tab(createDataOwner({ transport }));
				silent.send(read);
				await vi.advanceTimersByTimeAsync(20_000);
				const signal = transport.mock.calls[0]![1];
				expect(signal.aborted).toBe(false);
				silent.disconnect();
				expect(signal.aborted).toBe(true);
				reply.resolve({ ok: true, value: [] });
			} finally {
				vi.useRealTimers();
			}
		});

		it.each([true, 'explicit'] as const)(
			'keeps only authorized edits in order during admission with fence %s',
			async (fence) => {
				const server = createServer();
				const listen = vi.fn(unsharedListener);
				const owner = createDataOwner({ fence, transport: server.transport, listen });
				if (fence === 'explicit') await owner.activate('ada');
				const wrong = tab(owner, 'grace');
				wrong.send(edit('wrong'));
				wrong.disconnect();
				const writer = tab(owner);
				writer.send(edit('one'));
				writer.send(read);
				writer.send(feed);
				writer.send(edit('two'));
				// A second hello cannot change the sign-in for this port's edits.
				writer.send({ t: 'hello', account: 'grace', identity: contractIdentity(contracts) });
				writer.disconnect();
				await vi.waitFor(() => expect(server.log).toEqual(['add one', 'add two']));
				expect(listen).not.toHaveBeenCalled();
				expect(wrong.postMessage).not.toHaveBeenCalled();
				expect(writer.postMessage).not.toHaveBeenCalled();
			},
		);

		it('renews a port registration during activation', async () => {
			const owner = createDataOwner({ fence: 'explicit', transport: unshared });
			await owner.activate('ada');
			const peer = tab(owner);
			await vi.waitFor(() => expect(peer.postMessage).toHaveBeenCalledWith(LIVE));

			const renewal = owner.activate('ada');
			peer.hello();
			await renewal;
			await vi.waitFor(() =>
				expect(peer.postMessage.mock.calls.flat()).toEqual([LIVE, { t: 'retired' }, LIVE]),
			);
		});

		it('lets a rejected port retry admission after activation without replaying its edit', async () => {
			const server = createServer();
			const owner = createDataOwner({ fence: 'explicit', transport: server.transport });
			await owner.activate('grace');
			const writer = tab(owner);
			writer.send(edit('rejected'));
			await vi.waitFor(() => expect(writer.postMessage).toHaveBeenCalledWith({ t: 'retired' }));

			await owner.activate('ada');
			writer.hello();
			writer.send(edit('valid'));
			await vi.waitFor(() => expect(server.log).toEqual(['add valid']));
			expect(writer.postMessage).toHaveBeenCalledWith(LIVE);
		});

		it.each([
			['rejected hello', 'explicit'],
			['rejected edit', 'explicit'],
			['accepted hello', 'explicit'],
			['accepted hello', true],
			['accepted hello', false],
			['ping', 'explicit'],
			['ping', true],
		] as const)(
			'lets a port retry when the reply throws: %s with fence %s',
			async (message, fence) => {
				const server = createServer();
				const owner = createDataOwner({ fence, transport: server.transport });
				const accepted = message === 'accepted hello' || message === 'ping';
				if (fence === 'explicit') await owner.activate(accepted ? 'ada' : 'grace');
				const writer = connectedTab(owner);
				const failed = Promise.withResolvers<unknown>();
				if (message === 'rejected edit' || message === 'ping')
					writer.postMessage.mockImplementationOnce(() => {});
				writer.postMessage.mockImplementationOnce((reply) => {
					failed.resolve(reply);
					throw new Error('could not deliver reply');
				});
				if (fence) writer.hello();
				else expect(writer.hello).toThrow('could not deliver reply');
				if (message === 'ping') writer.send({ t: 'ping' });
				writer.send(edit('rejected'));
				expect(await failed.promise).toMatchObject({ t: accepted ? 'live' : 'retired' });
				writer.postMessage.mockClear();

				const activation = accepted ? undefined : owner.activate('ada');
				writer.hello();
				writer.send(edit('valid'));
				await activation;
				await vi.waitFor(() => expect(server.log).toEqual(['add valid']));
				expect(writer.postMessage).toHaveBeenCalledWith(LIVE);
			},
		);

		it('lets a new account retry when the previous tab throws during retirement', async () => {
			const server = createServer();
			const owner = createDataOwner({ fence: true, transport: server.transport });
			const ada = tab(owner);
			await vi.waitFor(() => expect(ada.postMessage).toHaveBeenCalledWith(LIVE));
			const grace = connectedTab(owner, 'grace');
			ada.postMessage.mockImplementationOnce(() => {
				grace.hello();
				grace.send(edit('stale'));
				throw new Error('retirement failed');
			});
			expect(grace.hello).toThrow('retirement failed');

			grace.hello();
			grace.send(edit('current'));
			await vi.waitFor(() => expect(server.log).toEqual(['add current']));
		});

		it('does not authorize edits sent while signed out with a later sign-in', async () => {
			const server = createServer();
			const owner = createDataOwner({ fence: 'explicit', transport: server.transport });
			await owner.activate('ada');
			const old = tab(owner);
			await vi.waitFor(() => expect(old.postMessage).toHaveBeenCalledWith(LIVE));
			await owner.activate(null);
			old.hello();
			old.send(edit('stale'));
			old.disconnect();

			await owner.activate('ada');
			tab(owner).send(edit('current'));
			await vi.waitFor(() => expect(server.log).toEqual(['add current']));
		});

		it('never sends a retired tab’s edit under the account that replaces it', async () => {
			const server = createServer();
			const owner = createDataOwner({ fence: true, transport: server.transport });
			const ada = tab(owner);
			await vi.waitFor(() => expect(ada.postMessage).toHaveBeenCalledWith(LIVE));
			ada.postMessage.mockImplementationOnce(() => {
				// Another window joins the new account before the host reports Ada's loss.
				tab(owner, 'grace');
				ada.disconnect();
			});
			ada.send(edit('Ada'));
			const grace = tab(owner, 'grace');
			grace.send(edit('Grace'));
			await vi.waitFor(() =>
				expect(grace.postMessage).toHaveBeenCalledWith(expect.objectContaining({ t: 'reply' })),
			);
			expect(server.log).toEqual(['add Grace']);
		});

		it('keeps a save received before the port closed during admission', async () => {
			const storage = memoryStorage();
			const saved = vi.spyOn(storage, 'commit');
			const persist = {
				storage,
				partition: 'ada',
				key: 'a session secret of at least sixteen bytes',
				budget: 4096,
			};
			const owner = createDataOwner({ fence: true, transport: unshared, persist: () => persist });
			const writer = tab(owner);
			writer.send({
				t: 'persist',
				id: 0,
				op: 'save',
				args: [
					entryKey(todos.name, undefined),
					{
						read: { version: '1', expire: Infinity },
						stored: { value: [], savedAt: Date.now(), stale: false, tags: [] },
					},
				],
			});
			writer.disconnect();
			await vi.waitFor(() =>
				expect(saved).toHaveBeenCalledWith(
					expect.any(String),
					[expect.objectContaining({ value: expect.any(String) })],
					[],
				),
			);
			expect(writer.postMessage).not.toHaveBeenCalled();
		});

		it('records a sign-out received before the port closed during admission', async () => {
			const owner = createDataOwner({ fence: true, transport: unshared });
			const leaving = tab(owner);
			leaving.send({ t: 'retire' });
			leaving.disconnect();
			await vi.waitFor(async () =>
				expect(await recordedAccount()).toEqual({ account: null, generation: 2 }),
			);
			expect(leaving.postMessage).not.toHaveBeenCalled();
		});
	});

	function serveTabs(owner: DataOwner) {
		const ports: MessagePort[] = [];
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port: MessagePort;
				constructor() {
					super();
					const { port1, port2 } = new MessageChannel();
					owner.connect(port1);
					ports.push(port1);
					this.port = port2;
					closers.push(() => (port1.close(), port2.close()));
				}
			},
		);
		return ports;
	}
	// The owner handles a message before a listener added after its own hears it.
	const received = (port: MessagePort, type: string) =>
		new Promise<void>((resolve) =>
			port.addEventListener('message', ({ data }) => data.t === type && resolve()),
		);

	it('admits a peer joining the new account when an old read is aborted', async () => {
		const old = Promise.withResolvers<DataReply>();
		const transport = vi.fn<Transport>().mockReturnValueOnce(old.promise).mockResolvedValue({
			ok: true,
			value: [],
		});
		const owner = createDataOwner({ fence: true, transport });
		serveTabs(owner);
		const tab = (account: string) => {
			const store = createReplica(sharedOwner(account), replicaOptions);
			closers.push(() => void store.dispose());
			return store;
		};
		const first = tab('ada');
		closers.push(first.read(todos).subscribe(() => {}));
		await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());

		const joined = Promise.withResolvers<unknown>();
		const peer: OwnerPort = {
			postMessage: joined.resolve,
			addEventListener(_, receive) {
				closers.push(() => receive({ data: { t: 'disconnect' } }));
				receive({ data: { t: 'hello', account: 'grace', identity: contractIdentity(contracts) } });
			},
		};
		const signal = transport.mock.calls[0]![1];
		signal.addEventListener('abort', () => owner.connect(peer));
		expect((await observed(tab('grace').read(todos)))()).toEqual([]);
		old.resolve({ ok: true, value: [] });
		expect(signal.aborted).toBe(true);
		expect(await joined.promise).toMatchObject({ t: 'live' });
	});

	it('gives tabs signing back in to the same account their own read, not one a disposed tab left pending', async () => {
		const server = createServer();
		const previous = Promise.withResolvers<DataReply>();
		const transport = vi
			.fn<Transport>(async (request, signal) => {
				// Long enough for both new tabs to ask while one request is in flight.
				await new Promise((resolve) => setTimeout(resolve, 30));
				return server.transport(request, signal);
			})
			// The previous session's request ignores its signal and answers late.
			.mockReturnValueOnce(previous.promise);
		const owner = createDataOwner({ fence: true, transport });
		const ports = serveTabs(owner);
		const tab = () => {
			const store = createReplica(sharedOwner('ada'), replicaOptions);
			closers.push(() => void store.dispose());
			return store;
		};
		const old = tab();
		closers.push(old.read(todos).subscribe(() => {}));
		await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
		const left = received(ports[0]!, 'disconnect');
		await old.dispose();
		await left;

		// The same account signs back in, served by the same worker.
		const [first, second] = [tab(), tab()];
		const asked = Promise.all(ports.slice(1).map((port) => received(port, 'request')));
		const loaded = Promise.all([observed(first.read(todos)), observed(second.read(todos))]);
		await asked;
		previous.resolve({ ok: true, value: [{ id: 'a', title: 'Previous session', done: false }] });
		const [one, two] = await loaded;
		expect(one()[0]!.title).toBe('Tides');
		expect(two()[0]!.title).toBe('Tides');
		expect(transport.mock.calls[0]![1].aborted).toBe(true);
		// The new session's tabs share one request.
		expect(server.log).toEqual(['list']);
	});

	it('starts its own receipt lookup in a tab asking after the only tab waiting on one was disposed', async () => {
		const receipt = read({
			name: 'receipt',
			input: schema<{ operationId: string }>(() => true),
			output: schema<{ applied: boolean }>(() => true),
			persist: false,
		});
		const abandoned = Promise.withResolvers<DataReply>();
		const value = { applied: true };
		const transport = vi
			.fn<Transport>()
			.mockReturnValueOnce(abandoned.promise)
			.mockResolvedValue({ ok: true, value });
		const ports = serveTabs(createDataOwner({ fence: true, transport }));
		const tab = () => {
			const store = createReplica(sharedOwner('ada'), {
				contracts: [receipt],
				persist: {
					partition: 'ada',
					key: 'a session secret of at least sixteen bytes',
					storage: memoryStorage(),
					journal: { writes: [], receipt },
				},
			});
			closers.push(() => void store.dispose());
			return { store, lookup: store.read(receipt, { operationId: 'edit' }) };
		};
		const old = tab();
		closers.push(old.lookup.subscribe(() => {}));
		await vi.waitFor(() => expect(transport).toHaveBeenCalledOnce());
		const left = received(ports[0]!, 'disconnect');
		await old.store.dispose();
		await left;

		const next = tab();
		const asked = received(ports[1]!, 'request');
		const loaded = observed(next.lookup);
		await asked;
		// The abandoned lookup fails only after the next tab asked.
		abandoned.reject(new Error('offline'));
		expect((await loaded)()).toEqual(value);
		expect(transport).toHaveBeenCalledTimes(2);
	});

	it.each([
		['shares it with the next tab once its only tab was disposed', 'disposed'],
		['never gives it to a tab of the next sign-in', 'signed out'],
	] as const)(
		'keeps a receipt the server returned while the owner validated it: %s',
		async (_, end) => {
			const validating = Promise.withResolvers<void>();
			const validated = Promise.withResolvers<void>();
			let held = false;
			const output: StandardSchema<unknown, { applied: boolean }> = {
				'~standard': {
					version: 1,
					vendor: 'test',
					// The owner's first validation waits until the tab that asked is gone.
					validate: async (value) => {
						if (!held) {
							held = true;
							validating.resolve();
							await validated.promise;
						}
						return { value: value as { applied: boolean } };
					},
				},
			};
			const receipt = read({
				name: 'receipt',
				input: schema<{ operationId: string }>(() => true),
				output,
				persist: false,
			});
			// A second lookup answers differently, so the test can tell which one a tab shows.
			const transport = vi
				.fn<Transport>()
				.mockResolvedValueOnce({ ok: true, value: { applied: true } })
				.mockResolvedValue({ ok: true, value: { applied: false } });
			const ports = serveTabs(createDataOwner({ fence: true, transport, contracts: [receipt] }));
			const tab = () => {
				const store = createReplica(sharedOwner('ada'), {
					contracts: [receipt],
					persist: {
						partition: 'ada',
						key: 'a session secret of at least sixteen bytes',
						storage: memoryStorage(),
						journal: { writes: [], receipt },
					},
				});
				closers.push(() => void store.dispose());
				return { store, lookup: store.read(receipt, { operationId: 'edit' }) };
			};
			const old = tab();
			closers.push(old.lookup.subscribe(() => {}));
			await validating.promise;
			if (end === 'disposed') {
				const left = received(ports[0]!, 'disconnect');
				await old.store.dispose();
				await left;
			} else {
				await old.store.retire();
				await vi.waitFor(async () =>
					expect(await recordedAccount()).toEqual({ account: null, generation: 2 }),
				);
			}
			validated.resolve();
			// The owner finishes validating before the next tab asks.
			await new Promise((resolve) => setTimeout(resolve, 0));

			const next = tab();
			const same = end === 'disposed';
			expect((await observed(next.lookup))()).toEqual({ applied: same });
			expect(transport).toHaveBeenCalledTimes(same ? 1 : 2);
		},
	);

	it('never shares an abandoned receipt lookup’s late answer once a newer lookup started', async () => {
		const receipt = read({
			name: 'receipt',
			input: schema<{ operationId: string }>(() => true),
			output: schema<{ applied: boolean }>(() => true),
			persist: false,
		});
		// The first two lookups of the edit answer when released; every other lookup at once.
		const held: Array<PromiseWithResolvers<DataReply>> = [];
		const transport = vi.fn<Transport>(({ input }) => {
			if ((input as { operationId: string }).operationId !== 'edit' || held.length === 2)
				return Promise.resolve({ ok: true, value: { applied: true } });
			held.push(Promise.withResolvers<DataReply>());
			return held.at(-1)!.promise;
		});
		const ports = serveTabs(createDataOwner({ fence: true, transport }));
		const tab = () => {
			const store = createReplica(sharedOwner('ada'), {
				contracts: [receipt],
				persist: {
					partition: 'ada',
					key: 'a session secret of at least sixteen bytes',
					storage: memoryStorage(),
					journal: { writes: [], receipt },
				},
			});
			closers.push(() => void store.dispose());
			return { store, lookup: store.read(receipt, { operationId: 'edit' }) };
		};
		const old = tab();
		closers.push(old.lookup.subscribe(() => {}));
		await vi.waitFor(() => expect(held).toHaveLength(1));
		const left = received(ports[0]!, 'disconnect');
		await old.store.dispose();
		await left;

		const newer = tab();
		closers.push(newer.lookup.subscribe(() => {}));
		await vi.waitFor(() => expect(held).toHaveLength(2));
		// The owner's recent receipts move on past the newer lookup, which is still in flight.
		await Promise.all(
			Array.from({ length: 256 }, (_, i) =>
				newer.store.read(receipt, { operationId: String(i) }).refresh(),
			),
		);
		// The abandoned lookup's answer comes last, and differs.
		held[0]!.resolve({ ok: true, value: { applied: false } });
		await new Promise((resolve) => setTimeout(resolve, 0));

		const later = tab();
		expect((await observed(later.lookup))()).toEqual({ applied: true });
		held[1]!.resolve({ ok: true, value: { applied: true } });
		expect((await observed(newer.lookup))()).toEqual({ applied: true });
	});

	it.each(['local', 'peer'])(
		'retires other waiters and stops their read if a %s retirement notification throws',
		async (source) => {
			const reply = Promise.withResolvers<DataReply>();
			const transport = vi.fn<Transport>((_, _signal, show) => {
				show!([]);
				return reply.promise;
			});
			const fenceStorage = source === 'peer' ? createMemoryFenceStorage() : undefined;
			const make = () => createDataOwner({ fence: 'explicit', transport, fenceStorage });
			const owner = make();
			const ports = serveTabs(owner);
			await owner.activate('ada');
			const tab = () => {
				const store = createReplica(sharedOwner('ada'), replicaOptions);
				closers.push(() => void store.dispose());
				return store;
			};
			await observed(tab().read(todos));
			const peer = tab();
			const handle = peer.read(todos);
			await observed(handle);
			const error = new Error('port failed');
			vi.spyOn(ports[0]!, 'postMessage').mockImplementationOnce(() => {
				throw error;
			});
			if (source === 'local') await expect(owner.activate(null)).rejects.toBe(error);
			else await make().activate(null);
			expect(transport.mock.calls[0]![1].aborted).toBe(true);
			reply.resolve({ ok: true, value: [] });
			await vi.waitFor(() => expect(peer.retired).toBe(true));
			expect(handle.getSnapshot().value).toBeUndefined();
		},
	);

	it('keeps the new account’s reply for saving even when retired reads finish late', async () => {
		const storage = memoryStorage();
		const persist = (account: string) => ({
			storage,
			partition: account,
			key: 'a session secret of at least sixteen bytes',
		});
		const items = { ...todos, tags: ['items'], fresh: Infinity };
		const old = Promise.withResolvers<DataReply>();
		const value = [{ id: 'a', title: 'Current', done: false }];
		const transport = vi
			.fn<Transport>()
			.mockReturnValueOnce(old.promise)
			.mockReturnValueOnce(old.promise)
			.mockResolvedValueOnce({ ok: true, value })
			.mockRejectedValue(new Error('offline'));
		const owner = createDataOwner({ fence: 'explicit', transport, persist });
		serveTabs(owner);
		const tab = (account: string) => {
			const port = sharedOwner(account)!;
			const sent = vi.spyOn(port, 'postMessage');
			const store = createReplica(port, { ...replicaOptions, persist: persist(account) });
			closers.push(() => void store.dispose());
			return { store, sent, handle: store.read(items) };
		};
		await owner.activate('ada');
		const first = tab('ada');
		closers.push(first.handle.subscribe(() => {}));
		await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
		first.store.invalidate(['items']);
		await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));

		await owner.activate('grace');
		// Ada’s invalidation can also commit a value. Wait only for Grace’s save.
		const saved = Promise.withResolvers<void>();
		const commit = storage.commit.bind(storage);
		vi.spyOn(storage, 'commit').mockImplementation(async (...args) => {
			await commit(...args);
			if (args[1].some((row) => row.value !== undefined)) saved.resolve();
		});

		// Two late replies would fill the slots for values awaiting a save.
		old.resolve({ ok: true, value: [] });
		const next = tab('grace');
		expect((await observed(next.handle))()).toEqual(value);
		await saved.promise;
		// The owner saved its own copy. The tab did not send the value back.
		expect(JSON.stringify(next.sent.mock.calls)).not.toContain('Current');
		expect((await observed(tab('grace').handle))()).toEqual(value);
	});

	it.each(['active', 'silent'])(
		'aborts the retired grant’s shared receipt when its last waiter is %s',
		async (state) => {
			const receipt = read({
				name: 'receipt',
				input: schema<{ operationId: string }>(() => true),
				output: schema<{ applied: boolean }>(() => true),
				persist: false,
			});
			const old = Promise.withResolvers<DataReply>();
			const value = { applied: true };
			const transport = vi
				.fn<Transport>()
				.mockImplementationOnce((_, _signal, show) => {
					show!({ applied: false });
					return old.promise;
				})
				.mockResolvedValueOnce({ ok: true, value })
				.mockRejectedValue(new Error('offline'));
			const owner = createDataOwner({ fence: 'explicit', transport });
			serveTabs(owner);
			const tab = (account: string) => {
				const store = createReplica(sharedOwner(account), {
					contracts: [receipt],
					persist: {
						partition: account,
						key: 'a session secret of at least sixteen bytes',
						storage: memoryStorage(),
						journal: { writes: [], receipt },
					},
				});
				closers.push(() => void store.dispose());
				return { store, lookup: store.read(receipt, { operationId: 'edit' }) };
			};

			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
			try {
				await owner.activate('ada');
				const first = tab('ada');
				const peer = tab('ada');
				await Promise.all([observed(first.lookup), observed(peer.lookup)]);
				await first.store.dispose();
				if (state === 'silent') {
					document.dispatchEvent(new Event('freeze'));
					await vi.advanceTimersByTimeAsync(25_000);
				}
				expect(transport).toHaveBeenCalledTimes(1);
				const signal = transport.mock.calls[0]![1];
				expect(signal.aborted).toBe(false);
				await owner.activate('grace');
				expect(signal.aborted).toBe(true);
				if (state === 'silent') document.dispatchEvent(new Event('resume'));
				await vi.waitFor(() => expect(peer.store.retired).toBe(true));

				// The old transport may reject only after the new account has its answer.
				expect((await observed(tab('grace').lookup))()).toEqual(value);
				old.reject(signal.reason);
				expect((await observed(tab('grace').lookup))()).toEqual(value);
				expect(transport).toHaveBeenCalledTimes(2);
			} finally {
				vi.useRealTimers();
			}
		},
	);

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

	/**
	 * Workers that keep each account's cache in `storage`, holding the todo list
	 * an earlier session of `ada` saved, which none of them has opened yet.
	 */
	async function savedEarlier(storage: PersistentStorage = memoryStorage()) {
		const server = createServer();
		const persist = (account: string): PersistOptions => ({
			storage,
			partition: account,
			key: 'a session secret of at least sixteen bytes',
		});
		const earlier = createDataStore({ transport: server.transport, persist: persist('ada') });
		await earlier.prefetch(todos, undefined);
		await earlier.dispose();
		/** The todo list a later session of `ada` restores. */
		async function saved() {
			const later = createDataStore({ transport: unshared, persist: persist('ada') });
			try {
				await later.prefetch(todos, undefined);
				return later.read(todos).getSnapshot().value;
			} finally {
				await later.dispose();
			}
		}
		expect((await saved())?.[0]?.title).toBe('Tides');
		return { server, saved, open: sharedWorkers(server.transport, unshared, persist) };
	}
	/** One worker serving every account, as when an app opens it under one name. */
	function oneWorker(storage: PersistentStorage, transport: Transport) {
		const persist = (account: string): PersistOptions => ({
			storage,
			partition: account,
			key: 'a session secret of at least sixteen bytes',
		});
		const owner = createDataOwner({ transport, fence: true, persist });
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
		return {
			open: (account: string) =>
				createReplica(sharedOwner(account)!, { ...replicaOptions, persist: persist(account) }),
			/** The first todo's title an offline store of `account` restores. */
			async cached(account: string) {
				const offline = createDataStore({ transport: unshared, persist: persist(account) });
				try {
					await offline.prefetch(todos, undefined);
					return offline.read(todos).getSnapshot().value?.[0]?.title;
				} finally {
					await offline.dispose();
				}
			},
		};
	}
	/** A read the cache never keeps, which a tab loads without its worker opening the cache. */
	const unsaved = { ...todos, persist: false };

	it('resolves a tab’s sign-out only once what the account saved is erased, though its worker never opened the cache', async () => {
		const backing = memoryStorage();
		// A fresh worker's first look at the cache, such as opening IndexedDB, can outlast
		// recording the sign-out.
		let opening: Promise<void> | undefined;
		const { open, saved } = await savedEarlier({
			...backing,
			index: async (partition) => (await opening, backing.index(partition)),
		});
		const slow = Promise.withResolvers<void>();
		opening = slow.promise;
		const [tab, peer] = [open('ada'), open('ada')];
		await observed(tab.read(unsaved));
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			let signedOut = false;
			const retiring = tab.retire().then(() => (signedOut = true));
			await vi.waitFor(() => expect(peer.retired).toBe(true));
			// The tab asks again while the erase is under way.
			await vi.advanceTimersByTimeAsync(5_000);
			// MessageChannel delivery is independent of the fake host timers.
			for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
			expect(signedOut).toBe(false);
			slow.resolve();
			await retiring;
		} finally {
			vi.useRealTimers();
		}
		expect(await saved()).toBeUndefined();
	});

	it('resolves a tab’s sign-out only once its cache is erased, though another account’s erase on its worker settles first', async () => {
		const backing = memoryStorage();
		let opening: Promise<void> | undefined;
		const storage = {
			...backing,
			index: async (partition: string) => (await opening, backing.index(partition)),
		};
		const { server, saved } = await savedEarlier(storage);
		const { open } = oneWorker(storage, server.transport);
		const slow = Promise.withResolvers<void>();
		opening = slow.promise;
		const [tab, peer] = [open('ada'), open('ada')];
		await observed(tab.read(unsaved));
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			let signedOut = false;
			const retiring = tab.retire().then(() => (signedOut = true));
			await vi.waitFor(() => expect(peer.retired).toBe(true));
			opening = undefined;
			// The account signs in again, and another account signs in after it, erasing the second
			// sign-in's cache at once.
			open('ada');
			open('grace');
			for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
			await vi.advanceTimersByTimeAsync(5_000);
			for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
			expect(signedOut).toBe(false);
			slow.resolve();
			await retiring;
		} finally {
			vi.useRealTimers();
		}
		expect(await saved()).toBeUndefined();
	});

	it('serves an account signing in again while its last sign-out is still erasing, and keeps what it saves', async () => {
		const backing = memoryStorage();
		let opening: Promise<void> | undefined;
		const { open, saved } = await savedEarlier({
			...backing,
			index: async (partition) => (await opening, backing.index(partition)),
		});
		const slow = Promise.withResolvers<void>();
		opening = slow.promise;
		const [tab, peer] = [open('ada'), open('ada')];
		await observed(tab.read(unsaved));
		const retiring = tab.retire();
		await vi.waitFor(() => expect(peer.retired).toBe(true));
		opening = undefined;
		const { generation } = await recordedAccount();
		// The account signs in again through the same worker, and is recorded and served at once:
		// a read the cache keeps no copy of loads while the erase runs.
		const again = open('ada');
		expect((await observed(again.read({ ...firstTodo, persist: false })))().todo.title).toBe(
			'Tides',
		);
		expect(await recordedAccount()).toMatchObject({ account: 'ada', generation: generation + 1 });
		const list = again.read(todos);
		closers.push(list.subscribe(() => {}));
		// Long enough for a save to land, were one made before the erase.
		await new Promise((resolve) => setTimeout(resolve, 200));
		slow.resolve();
		await retiring;
		await vi.waitFor(() => expect(list.getSnapshot().value?.[0]?.title).toBe('Tides'));
		await vi.waitFor(async () => expect((await saved())?.[0]?.title).toBe('Tides'));
	});

	it('keeps what an account saves during its last erase out of the cache of the account after it', async () => {
		const backing = memoryStorage();
		let opening: Promise<void> | undefined;
		const storage = {
			...backing,
			index: async (partition: string) => (await opening, backing.index(partition)),
		};
		const { server } = await savedEarlier(storage);
		const { open, cached } = oneWorker(storage, server.transport);
		const slow = Promise.withResolvers<void>();
		opening = slow.promise;
		const [tab, peer] = [open('ada'), open('ada')];
		await observed(tab.read(unsaved));
		const retiring = tab.retire();
		await vi.waitFor(() => expect(peer.retired).toBe(true));
		opening = undefined;
		// The account signs in again while its erase runs and publishes what it shows. Its save waits.
		const again = open('ada');
		await observed(again.read({ ...firstTodo, persist: false }));
		closers.push(again.read(todos).subscribe(() => {}, { fetch: false }));
		await again.publish(todos, undefined, [{ id: 'a', title: 'Published', done: false }]);
		await new Promise((resolve) => setTimeout(resolve, 20));
		// Another account signs in before the erase ends, retiring the account again.
		open('grace');
		await vi.waitFor(() => expect(again.retired).toBe(true));
		slow.resolve();
		await retiring;
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(await cached('grace')).toBeUndefined();
		expect(await cached('ada')).toBeUndefined();
	});

	it('answers another account’s cache calls on its worker while an earlier account’s erase is stuck', async () => {
		const backing = memoryStorage();
		let opening: Promise<void> | undefined;
		const storage = {
			...backing,
			index: async (partition: string) => (await opening, backing.index(partition)),
		};
		const { server } = await savedEarlier(storage);
		const { open, cached } = oneWorker(storage, server.transport);
		const stuck = Promise.withResolvers<void>();
		opening = stuck.promise;
		const [tab, peer] = [open('ada'), open('ada')];
		await observed(tab.read(unsaved));
		void tab.retire();
		await vi.waitFor(() => expect(peer.retired).toBe(true));
		opening = undefined;
		try {
			// Its own erase is not under way, so its cache is read and written as usual.
			const list = await observed(open('grace').read(todos));
			expect(list()[0]!.title).toBe('Tides');
			await vi.waitFor(async () => expect(await cached('grace')).toBe('Tides'));
		} finally {
			stuck.resolve();
		}
	});

	it('resolves a tab’s sign-out only once its cache is erased, though another account signs in while the sign-out is recorded', async () => {
		const backing = memoryStorage();
		let opening: Promise<void> | undefined;
		const storage = {
			...backing,
			index: async (partition: string) => (await opening, backing.index(partition)),
		};
		const { server, saved } = await savedEarlier(storage);
		const { open } = oneWorker(storage, server.transport);
		const tab = open('ada');
		await observed(tab.read(unsaved));
		const slow = Promise.withResolvers<void>();
		opening = slow.promise;
		let signedOut = false;
		const retiring = tab.retire().then(() => (signedOut = true));
		// Another account signs in at once, before the worker has recorded the sign-out.
		open('grace');
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(signedOut).toBe(false);
		slow.resolve();
		await retiring;
		expect(await saved()).toBeUndefined();
	});

	it.each([
		['the first', true],
		['the second', false],
	])(
		'keeps what the account saves once every earlier sign-out’s erase ends, though %s ends first',
		async (_, firstEndsFirst) => {
			const backing = memoryStorage();
			let opening: Promise<void> | undefined;
			const { open, saved } = await savedEarlier({
				...backing,
				index: async (partition) => (await opening, backing.index(partition)),
			});
			const [first, second] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
			opening = first.promise;
			const [tab, peer] = [open('ada'), open('ada')];
			await observed(tab.read(unsaved));
			const firstOut = tab.retire();
			await vi.waitFor(() => expect(peer.retired).toBe(true));
			// The account signs in and out again while the first erase runs, so a second one starts.
			opening = second.promise;
			const [again, other] = [open('ada'), open('ada')];
			await observed(again.read({ ...firstTodo, persist: false }));
			const secondOut = again.retire();
			await vi.waitFor(() => expect(other.retired).toBe(true));
			opening = undefined;
			const list = open('ada').read(todos);
			closers.push(list.subscribe(() => {}));
			const [sooner, later] = firstEndsFirst ? [first, second] : [second, first];
			sooner.resolve();
			await (firstEndsFirst ? firstOut : secondOut);
			// Long enough for a save to land, were one made before the other erase ends.
			await new Promise((resolve) => setTimeout(resolve, 200));
			later.resolve();
			await Promise.all([firstOut, secondOut]);
			await vi.waitFor(() => expect(list.getSnapshot().value?.[0]?.title).toBe('Tides'));
			await vi.waitFor(async () => expect((await saved())?.[0]?.title).toBe('Tides'));
		},
	);

	it.each([
		['another account signs in', (open: (account: string) => DataStore) => open('grace')],
		[
			'a tab that keeps no cache signs it out',
			() => void createReplica(sharedOwner('ada')!, replicaOptions).retire(),
		],
	])(
		'erases what an account saved when %s, though its worker never opened the cache',
		async (_, end) => {
			const { open, saved } = await savedEarlier();
			const tab = open('ada');
			await observed(tab.read(unsaved));
			end(open);
			await vi.waitFor(() => expect(tab.retired).toBe(true));
			await vi.waitFor(async () => expect(await saved()).toBeUndefined());
		},
	);

	it('retires every tab on sign-out even where the app cannot give the account’s cache', async () => {
		sharedWorkers(createServer().transport, unshared, () => {
			throw new Error('no session key');
		});
		const [tab, peer] = [0, 0].map(() => createReplica(sharedOwner('ada')!, replicaOptions));
		await observed(peer!.read(unsaved));
		await tab!.retire();
		await vi.waitFor(() => expect(peer!.retired).toBe(true));
	});

	it('keeps what an account saved for its other tabs when one tab is disposed', async () => {
		const { server, open } = await savedEarlier();
		const [tab, peer] = [open('ada'), open('ada')];
		await observed(tab.read(unsaved));
		await tab.dispose();
		server.rows[0]!.title = 'Atoll';
		// Fresh for a minute, so the saved value shows without loading.
		const list = await observed(peer.read({ ...todos, fresh: 60_000 }));
		expect(list()[0]!.title).toBe('Tides');
		expect(peer.retired).toBe(false);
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

	it('retires a tab when the account cannot be recorded, and tries again for the next', async () => {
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
		await vi.waitFor(() => expect(alone.retired).toBe(true));
		expect(own).toEqual([]);
		vi.stubGlobal('indexedDB', working);
		const tab = open('ada');
		await observed(tab.read(todos, undefined));
		expect(own).toEqual([]);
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

	it('takes no answer to a ping sent before a tab froze as confirming its account', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const server = createServer();
		const owner = createDataOwner({ transport: server.transport, fence: true });
		// A frozen tab runs no tasks: what the owner sends the first tab waits until it resumes.
		let frozen = false;
		const held: Array<{ data: unknown }> = [];
		let deliver!: (event: { data: unknown }) => void;
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port: OwnerPort;
				constructor() {
					super();
					const { port1, port2 } = new MessageChannel();
					owner.connect(port1);
					closers.push(() => (port1.close(), port2.close()));
					const first = !deliver;
					this.port = {
						postMessage: (message) => port2.postMessage(message),
						addEventListener(_, listener) {
							if (first) deliver = listener;
							port2.addEventListener('message', (event) =>
								first && frozen ? held.push(event) : listener(event),
							);
						},
						start: () => port2.start(),
						close: () => port2.close(),
					};
				}
			},
		);
		const open = (account: string) => {
			const store = createReplica(sharedOwner(account), replicaOptions);
			closers.push(() => void store.dispose());
			return store;
		};
		const heldKinds = () => held.map(({ data }) => (data as { t: string }).t);
		/** The tab's heartbeat pings the owner, and the tab freezes before the answer arrives. */
		const freezeAfterPing = async () => {
			vi.advanceTimersByTime(5_000);
			frozen = true;
			document.dispatchEvent(new Event('freeze'));
			await vi.waitFor(() => expect(heldKinds()).toContain('live'));
		};
		const resume = () => {
			document.dispatchEvent(new Event('resume'));
			frozen = false;
			for (const event of held.splice(0)) deliver(event);
		};
		try {
			const tab = open('ada');
			const list = tab.read(todos, undefined);
			await observed(list);

			// The account is unchanged: the tab shows what it holds once the owner answers the ping
			// it sent on resuming, not the one it sent before it froze.
			await freezeAfterPing();
			resume();
			expect(list.getSnapshot().status).toBe('pending');
			await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
			expect(server.log).toEqual(['list']);

			// Signed out while the tab is frozen, it never shows the account's data again.
			const seen: string[] = [];
			closers.push(list.subscribe(() => seen.push(list.getSnapshot().status)));
			await freezeAfterPing();
			await open('ada').retire();
			await vi.waitFor(() => expect(heldKinds()).toContain('retired'));
			resume();
			await vi.waitFor(() => expect(tab.retired).toBe(true));
			expect(seen).not.toContain('ready');
			expect(list.getSnapshot().status).toBe('pending');
		} finally {
			vi.useRealTimers();
		}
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
	 * A replica on a port that hands each sign-out request to `retire`. Its tests count every
	 * timer, so they advance time synchronously: during an await, a tab an earlier test left
	 * running can add its next heartbeat to their fake timers.
	 */
	function signingOut(retire: (answer: (message: unknown) => void) => void) {
		let receive!: (event: { data: unknown }) => void;
		const answer = (data: unknown) => receive({ data });
		const store = createReplica(
			{
				addEventListener: (_, listener) => (receive = listener),
				postMessage: (message) =>
					void ((message as { t: string }).t === 'retire' && retire(answer)),
			},
			replicaOptions,
		);
		return { store, answer };
	}

	it.each([
		['confirms it', 'retired'],
		['turns the tab away', 'refused'],
	])(
		'stops asking for a sign-out once the owner %s before the request returns',
		async (_, reply) => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			try {
				let retires = 0;
				const { store } = signingOut((answer) => (retires++, answer({ t: reply })));
				await store.retire();
				for (let step = 0; step < 3; step++) {
					vi.advanceTimersByTime(5_000);
					expect(vi.getTimerCount()).toBe(0);
				}
				expect(retires).toBe(1);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it('keeps asking the owner to confirm a sign-out after a request fails', () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const failure = new Error('port unavailable');
			let retires = 0;
			const { store, answer } = signingOut(() => {
				if (++retires === 2) throw failure;
			});
			void store.retire();
			expect(() => vi.advanceTimersByTime(5_000)).toThrow(failure);
			vi.advanceTimersByTime(5_000);
			expect(retires).toBe(3);
			answer({ t: 'retired' });
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('asks again when retire() follows a failed sign-out request, without doubling the retries', () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			const failure = new Error('port unavailable');
			let retires = 0;
			const { store, answer } = signingOut(() => {
				if (++retires === 1) throw failure;
			});
			expect(() => store.retire()).toThrow(failure);
			void store.retire();
			expect(retires).toBe(2);
			vi.advanceTimersByTime(5_000);
			expect(retires).toBe(3);
			answer({ t: 'retired' });
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it('still waits for the owner to clear the cache when retire() follows a failed sign-out', async () => {
		const failure = new Error('port unavailable');
		const clears: number[] = [];
		let receive!: (event: { data: unknown }) => void;
		const store = createReplica(
			{
				addEventListener: (_, listener) => (receive = listener),
				postMessage(message) {
					const { t, id, op } = message as { t: string; id: number; op?: string };
					if (t === 'retire' && clears.length === 0) throw failure;
					if (op === 'clear') clears.push(id);
				},
			},
			{
				...replicaOptions,
				persist: {
					storage: memoryStorage(),
					partition: 'ada',
					key: 'a session secret of at least sixteen bytes',
				},
			},
		);
		receive({ data: { t: 'live' } });
		expect(() => store.retire()).toThrow(failure);
		await vi.waitFor(() => expect(clears).toHaveLength(1));
		let cleared = false;
		void store.retire().then(() => (cleared = true));
		await new Promise<void>((resolve) => postHostTask(resolve));
		expect(cleared).toBe(false);
		receive({ data: { t: 'persisted', id: clears[0], value: undefined } });
		await vi.waitFor(() => expect(cleared).toBe(true));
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

	it.each(['direct', 'promised'])(
		'rejects a conflicting %s account-bound port without introducing the replica',
		async (mode) => {
			dedicatedWorkers(unshared);
			const port = sharedOwner('bob')!;
			const send = vi.spyOn(port, 'postMessage');
			const fallbackOwner = vi.fn(() => createDataOwner({ transport: unshared }));
			const store = createReplica(mode === 'direct' ? port : Promise.resolve(port), {
				account: 'alice',
				contracts,
				fallbackOwner,
			});
			await vi.waitFor(() => expect(store.retired).toBe(true));
			expect(send).not.toHaveBeenCalled();
			expect(fallbackOwner).not.toHaveBeenCalled();
		},
	);

	it('runs the data worker as the page’s own dedicated Worker where SharedWorker is missing, one per partition', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		held.hold();
		const workers = dedicatedWorkers(held.transport);
		const open = (account: string) => {
			const store = createReplica(sharedOwner(account), replicaOptions);
			closers.push(() => void store.dispose());
			return store;
		};
		const [first, second] = [open('ada'), open('ada')];
		const loading = Promise.all([first, second].map((store) => observed(store.read(todos))));
		await held.answered;
		await landed();
		held.release();
		const lists = await loading;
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
		const events: DataEvent[] = [];
		closers.push(observeData((event) => events.push(event)));
		const store = createReplica(sharedOwner('bea'), {
			...replicaOptions,
			fallbackOwner: () => createDataOwner({ transport: server.transport }),
		});
		closers.push(() => void store.dispose());
		workers[0]!.fail();
		expect((await observed(store.read(todos)))()[0]!.title).toBe('Tides');
		expect(events).toEqual([
			'worker_dedicated',
			'owner_local_requested',
			'seed_absent',
			'load_started',
			'read_dispatched',
		]);
		// The next replica starts a new worker rather than the one that failed.
		const next = createReplica(sharedOwner('bea'), replicaOptions);
		closers.push(() => void next.dispose());
		expect(workers).toHaveLength(2);
	});

	it('retries an in-flight read on the verified local owner after a freeze and worker load failure', async () => {
		const server = createServer();
		const workers = dedicatedWorkers(unshared);
		const local = createDataOwner({
			transport: server.transport,
			fence: 'explicit',
			fenceStorage: createMemoryFenceStorage(),
		});
		await local.activate('ada');
		const first = replacementPort();
		const store = createReplica(first.port, { contracts, fallbackOwner: () => local });
		closers.push(() => void store.dispose());
		first.send({ t: 'live' });
		document.dispatchEvent(new Event('freeze'));
		document.dispatchEvent(new Event('resume'));
		first.send({ t: 'live' });
		const list = store.read(todos);
		const loading = list.refresh();
		await vi.waitFor(() =>
			expect(first.postMessage).toHaveBeenCalledWith(expect.objectContaining({ t: 'request' })),
		);
		store.reconnect(Promise.resolve(sharedOwner('ada', '/replacement.js')!));
		workers[0]!.fail();
		await vi.waitFor(() => expect(list.getSnapshot().value?.[0]?.title).toBe('Tides'));
		await loading;
		expect(server.log).toEqual(['list']);
	});

	it('allows new writes after a replacement worker fails to load and a local grant is verified', async () => {
		const server = createServer();
		const workers = dedicatedWorkers(unshared);
		const options = journalOptions();
		const receipt = vi.fn(async () => ({ ok: true as const, value: { applied: false } }));
		const local = createDataOwner({
			transport: (request, signal) =>
				request.name === options.persist.journal.receipt.name
					? receipt()
					: server.transport(request, signal),
			fence: 'explicit',
			fenceStorage: createMemoryFenceStorage(),
		});
		await local.activate('ada');
		const first = holdOneReply((request, signal) =>
			request.kind === 'write'
				? Promise.resolve({ ok: false, code: 'refused' })
				: server.transport(request, signal),
		);
		const owner = createDataOwner({ transport: first.transport, persist: () => options.persist });
		const store = createReplica(createOwnerPort('ada', appPort(owner)), {
			...options,
			fallbackOwner: () => local,
		});
		closers.push(
			() => void store.dispose(),
			() => first.release(),
		);
		const rows = await observed(store.read(todos));
		first.hold();
		const edit = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
		await first.answered;
		const replacement = Promise.withResolvers<OwnerPort>();
		store.reconnect(replacement.promise);
		expect(await edit).toBeInstanceOf(DataUncertainError);
		expect(done(rows)).toBe(true);
		replacement.resolve(sharedOwner('ada', '/replacement.js')!);
		workers[0]!.fail();
		await store.read(todos).refresh();
		await vi.waitFor(() => expect(done(rows)).toBe(false));
		expect(receipt).toHaveBeenCalledOnce();
		await store.write(setDone, { id: 'a', done: true });
		expect(writeCount(server.log)).toBe(1);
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

describe('octane/data after the computer sleeps', () => {
	it.each([
		['publish', 'a sleep', 3_600_000, 3_600_000],
		['receive', 'a sleep', 3_600_000, 3_600_000],
		['publish', 'the date was set back', 0, -3000],
		['receive', 'the date was set back', 0, -3000],
	])(
		'keeps a value from %s when a replica joins a request sent before it, after %s',
		async (from, _, before, after) => {
			// Sleep can pause `performance.now()`, but not the date.
			const { now } = Date;
			let ahead = before;
			const date = vi.spyOn(Date, 'now').mockImplementation(() => now() + ahead);
			closers.push(() => date.mockRestore());
			const server = createServer();
			const held = holdOneReply(server.transport);
			const [other, peer] = tabs(held.transport, 2);
			const page = peer!.read(todoPages, undefined);
			await page.refresh();
			ahead = after;
			held.hold();
			const earlier = other!.prefetch(todos, undefined);
			await held.answered;
			await landed();
			const todo = { ...server.rows[0]!, title: 'Later' };
			const refresh = peer!.read(firstTodo).refresh();
			if (from === 'publish') await peer!.publish(firstTodo, undefined, { todo });
			else receive(peer!, [{ read: firstTodo, value: { todo } }]);
			await refresh;
			const joined = peer!.prefetch(todos, undefined);
			await landed();
			held.release();
			await Promise.all([earlier, joined]);
			expect(server.log.filter((entry) => entry === 'list')).toHaveLength(1);
			expect(page.getSnapshot().value).toEqual([todo]);
		},
	);

	/** How far the date is ahead. Every tab and the worker read the same one. */
	let ahead = 0;
	beforeEach(() => void (ahead = 0));

	/** The package as a tab or a worker loads it, with `performance.now()` this far behind the date. */
	async function opened(behind = 0) {
		vi.resetModules();
		vi.doMock('../src/host-task.js', async (original) => {
			const host = await original<typeof import('../src/host-task.js')>();
			return {
				...host,
				hostNow: () => host.hostNow() - behind,
				hostDateNow: () => host.hostDateNow() + ahead,
			};
		});
		closers.push(() => vi.doUnmock('../src/host-task.js'));
		return import('../src/data/index.js');
	}

	/** Messages to a busy tab wait until it is free. */
	function busy(port: MessagePort) {
		const waiting: unknown[] = [];
		const post = vi.spyOn(port, 'postMessage').mockImplementation((message) => {
			waiting.push(message);
		});
		return () => {
			post.mockRestore();
			for (const message of waiting) port.postMessage(message);
		};
	}
	const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

	/** Connects tabs to one owner. */
	async function shareOwner(transport: Transport, ownerBehind: number, tabBehind: number) {
		const owner = (await opened(ownerBehind)).createDataOwner({ transport });
		const { createReplica } = await opened(tabBehind);
		return (waiting?: 'owner' | 'tab') => {
			const { port1, port2 } = new MessageChannel();
			const free = waiting && busy(waiting === 'tab' ? port1 : port2);
			owner.connect(port1);
			const store = createReplica(port2, replicaOptions);
			closers.push(() => (void store.dispose(), port1.close(), port2.close()));
			return { port: port1, store, free };
		};
	}

	it.each([
		['only the owner was open during a sleep', 3_600_000, 0, 0, 0],
		['only the tab was open during a sleep', 0, 3_600_000, 0, 0],
		['the date moved back after the tab opened', 0, -3_600_000, 0, 0],
		['the date was ahead during an edit before them', 0, 0, 3_600_000, 0],
		['the date is set back after the first', 0, 0, 0, 200],
	])(
		'orders a publication between two peer edits when %s',
		async (_, ownerBehind, tabBehind, by, back) => {
			const held = holdOneReply(createServer().transport);
			const connect = await shareOwner(held.transport, ownerBehind, tabBehind);
			const { store: writer } = connect();
			const { port, store: peer } = connect();
			const page = peer.read(todoPages, undefined);
			closers.push(page.subscribe(() => {}, { fetch: false }));
			await page.refresh();
			ahead = by;
			await writer.write(renameTodo, { id: 'a', title: 'Before' });
			ahead = 0;
			await landed();
			// The peer hears of the first edit only after it publishes.
			const free = busy(port);
			await writer.write(renameTodo, { id: 'a', title: 'Earlier' });
			ahead -= back;
			await landed();
			const refresh = peer.read(todos).refresh();
			await peer.publish(todos, undefined, [{ id: 'a', title: 'Published', done: false }]);
			await refresh;
			free();
			await landed();
			expect(page.getSnapshot().value?.[0]?.title).toBe('Published');
			ahead -= back;
			held.hold();
			const later = writer.write(renameTodo, { id: 'a', title: 'Later' });
			await held.answered;
			// By then the date has passed the publication again.
			await wait(back * 2);
			held.release();
			await later;
			await landed();
			expect(page.getSnapshot().value?.[0]?.title).toBe('Later');
		},
	);

	it.each([
		['the tab was busy as it connected', 'tab', 3_600_000, 0],
		['the owner was busy as the tab connected', 'owner', -3_600_000, 0],
		['the date moved by 300 ms before the busy tab opened', 'tab', 300, 0],
		['the date moved back by 300 ms before the tab opened', 'owner', -300, 0],
		['the date was set back while the tab was busy', 'tab', 3_600_000, 3000],
		['the date was set back while the owner was busy', 'owner', -3_600_000, 3000],
		['the owner is from an older build', undefined, 0, 0],
		['the owner is from the build before this one', undefined, -3_600_000, 0],
	] as const)(
		'orders a publication between two peer edits when %s',
		async (_, waiting, tabBehind, back) => {
			vi.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true });
			closers.push(() => vi.useRealTimers());
			const connect = await shareOwner(createServer().transport, 0, tabBehind);
			const { store: writer } = connect();
			const { port, store: peer, free: connected } = connect(waiting);
			if (!waiting)
				vi.spyOn(port, 'postMessage').mockImplementationOnce(({ date, clock, ...message }) =>
					port.postMessage(tabBehind ? { ...message, clock } : message),
				);
			ahead = -back;
			await wait(500);
			connected?.();
			// The tab asks the owner again.
			if (back) await vi.advanceTimersByTimeAsync(5_000);
			const list = peer.read(todos);
			closers.push(list.subscribe(() => {}, { fetch: false }));
			await list.refresh();
			const free = busy(port);
			await writer.write(renameTodo, { id: 'a', title: 'Earlier' });
			await landed();
			await publish(peer, 'Published');
			free();
			await landed();
			expect(list.getSnapshot().value?.[0]?.title).toBe('Published');
			await writer.write(renameTodo, { id: 'a', title: 'Later' });
			await landed();
			expect(list.getSnapshot().value?.[0]?.title).toBe('Later');
		},
	);

	it.each(['answers a busy tab', 'is from an older build'])(
		'keeps a publication over an earlier peer edit when a new owner %s',
		async (how) => {
			const { transport } = createServer();
			// Only the first owner was open during a sleep.
			const first = (await opened(3_600_000)).createDataOwner({ transport });
			const next = (await opened()).createDataOwner({ transport });
			const { createReplica, createOwnerPort } = await opened();
			function connect(owner: typeof first) {
				const { port1, port2 } = new MessageChannel();
				owner.connect(port1);
				closers.push(() => (port1.close(), port2.close()));
				return { port: port1, active: createOwnerPort('ada', port2) };
			}
			const [writer, peer] = [connect(first), connect(first)].map(({ active }) => {
				const store = createReplica(active, replicaOptions);
				closers.push(() => void store.dispose());
				return store;
			});
			const list = peer!.read(todos);
			closers.push(list.subscribe(() => {}, { fetch: false }));
			await list.refresh();
			const { port, active } = connect(next);
			const connected = how === 'answers a busy tab' && busy(port);
			if (!connected)
				vi.spyOn(port, 'postMessage').mockImplementationOnce(({ clock, ...message }) =>
					port.postMessage(message),
				);
			peer!.reconnect(Promise.resolve(active));
			writer!.reconnect(Promise.resolve(connect(next).active));
			await wait(300);
			if (connected) connected();
			await landed();
			await list.refresh();
			const free = busy(port);
			await writer!.write(renameTodo, { id: 'a', title: 'Earlier' });
			await landed();
			await publish(peer!, 'Published');
			free();
			await landed();
			expect(list.getSnapshot().value?.[0]?.title).toBe('Published');
		},
	);

	const unrelated = read({ name: 'unrelated', output: schema<number>(Number.isInteger) });

	/** An owner with a feed the server sends to, and tabs that listen to it. */
	async function shared(ownerBehind = 0) {
		const server = createServer();
		const { transport, ...held } = holdOneReply(server.transport);
		const { createDataOwner, serverListener } = await opened(ownerBehind);
		const validated = Promise.withResolvers<void>();
		const edits = feed({
			name: 'edits',
			covers: [],
			event: {
				'~standard': {
					version: 1 as const,
					vendor: 'test',
					async validate(value: any) {
						if (value.late) await validated.promise;
						return { value };
					},
				},
			},
			changes: ({ list, todo }: any) =>
				list ? { read: todos, value: list } : { put: Todo, value: todo },
		});
		const events: unknown[] = [];
		let wake = () => {};
		const start = (create: typeof createDataOwner) =>
			create({
				transport,
				listen: serverListener(async function* () {
					yield devalue.stringify({});
					while (true) {
						while (events.length) yield devalue.stringify({ event: events.shift() });
						await new Promise<void>((resolve) => (wake = resolve));
					}
				}),
			});
		let owner = start(createDataOwner);
		const moves: (() => void)[] = [];
		const ports: MessagePort[] = [];
		return {
			server,
			held,
			ports,
			validate: validated.resolve,
			/** Start a new owner, as after the browser stopped the worker, and move every tab to it. */
			async replaceOwner() {
				owner = start((await opened()).createDataOwner);
				for (const move of moves) move();
				await landed();
			},
			async send(event: { list?: TodoItem[]; todo?: TodoItem; late?: boolean }) {
				events.push(event);
				wake();
				await landed();
			},
			async tab(listens = true) {
				const { createOwnerPort, createReplica, listen } = await opened();
				function connect() {
					const { port1, port2 } = new MessageChannel();
					ports.push(port1);
					owner.connect(port1);
					closers.push(() => (port1.close(), port2.close()));
					return createOwnerPort('ada', port2);
				}
				const store = createReplica(connect(), {
					contracts: [...contracts, firstTodo, edits, unrelated],
				});
				moves.push(() => store.reconnect(Promise.resolve(connect())));
				const stop = listens ? listen(store, edits).subscribe(() => {}) : () => {};
				closers.push(() => (stop(), void store.dispose()));
				return store;
			},
		};
	}
	const titled = (title: string): TodoItem => ({ id: 'a', title, done: false });
	/** Publish a list over a refresh of it. */
	async function publish(store: DataStore, title: string) {
		const refresh = store.read(todos).refresh();
		await store.publish(todos, undefined, [titled(title)]);
		await refresh;
		await landed();
	}

	/** A tab that shows a list and a page, and published a row while the date was this far ahead. */
	async function publishedAhead(
		{ tab, server }: Awaited<ReturnType<typeof shared>>,
		by = 3_600_000,
	) {
		const store = await tab();
		const handles = [store.read(todos), store.read(todoPages)];
		for (const handle of handles) {
			closers.push(handle.subscribe(() => {}, { fetch: false }));
			await handle.refresh();
		}
		ahead = by;
		const refresh = store.read(firstTodo).refresh();
		server.rows[0] = titled('Published');
		await store.publish(firstTodo, undefined, { todo: titled('Published') });
		await refresh;
		ahead = 0;
		await landed();
		return { store, titles: () => handles.map((h) => h.getSnapshot().value![0]!.title) };
	}

	it.each(['another tab edits', 'another tab loads', 'the feed sends'])(
		'shows what %s after a date that was ahead is corrected',
		async (change) => {
			const world = await shared();
			const { titles } = await publishedAhead(world);
			const other = await world.tab();
			if (change === 'another tab edits')
				await other.write(renameTodo, { id: 'a', title: 'Later' });
			else {
				world.server.rows[0] = titled('Later');
				if (change === 'the feed sends') await world.send({ todo: titled('Later') });
				else await other.read(todos).refresh();
			}
			await landed();
			expect(titles()).toEqual(['Later', 'Later']);
		},
	);

	it('shows what another tab loaded before a sleep', async () => {
		const world = await shared();
		const { store, titles } = await publishedAhead(world, 0);
		const other = await world.tab();
		const free = busy(world.ports[0]!);
		world.server.rows[0] = titled('Later');
		await other.read(todos).refresh();
		ahead = 3_600_000;
		// Any newer refresh makes the tab compare the dates of all of them.
		const refresh = store.read(unrelated).refresh();
		await store.publish(unrelated, undefined, 1);
		await refresh;
		free();
		await landed();
		expect(titles()).toEqual(['Later', 'Later']);
	});

	it('shows later changes after the date was wrong twice', async () => {
		const world = await shared();
		const { titles } = await publishedAhead(world);
		ahead = 3000;
		await world.send({ todo: { id: 'b', title: 'Zebras', done: false } });
		ahead = 0;
		await landed();
		for (const title of ['One', 'Two']) await world.send({ todo: titled(title) });
		expect(titles()).toEqual(['Two', 'Two']);
	});

	it('keeps a row another tab added when the date later reaches the wrong time', async () => {
		const { tab } = await shared();
		const store = await tab();
		const list = store.read(todos);
		closers.push(list.subscribe(() => {}, { fetch: false }));
		await list.refresh();
		ahead = 3000;
		const refresh = list.refresh();
		await store.publish(todos, undefined, [titled('Published')]);
		await refresh;
		ahead = 0;
		await landed();
		const other = await tab();
		await other.write(addTodo, { title: 'Added' });
		await landed();
		const rows = () => list.getSnapshot().value!.map((row) => row.title);
		expect(rows()).toEqual(['Published', 'Added']);
		ahead = 4000;
		await other.write(setDone, { id: 'a', done: true });
		await landed();
		expect(rows()).toEqual(['Published', 'Added']);
	});

	it.each([
		['the computer slept while only the worker was open', 3_600_000, 0],
		['a refresh ran while the date was ahead', 0, 3_600_000],
	])(
		'takes lists and rows from the feed without a request after %s',
		async (_, ownerBehind, wrong) => {
			const { server, send, tab } = await shared(ownerBehind);
			const store = await tab();
			const list = store.read(todos);
			closers.push(list.subscribe(() => {}));
			await landed();
			ahead = wrong;
			await list.refresh();
			ahead = 0;
			await landed();
			const requests = server.log.length;
			for (const title of ['One', 'Two', 'Three']) {
				server.rows[0] = titled(title);
				await send(title === 'Two' ? { todo: titled(title) } : { list: [titled(title)] });
				expect(list.getSnapshot().value).toEqual([titled(title)]);
			}
			expect(server.log).toHaveLength(requests);
		},
	);

	const changes = ['publishes a row', 'publishes the list', 'takes a feed edit'] as const;
	/** A tab that shows a list and a page, a change it makes or hears of, and another tab. */
	async function twoTabs(change: (typeof changes)[number], olderWorker = false) {
		// Only the worker was open during an earlier sleep.
		const { server, held, ports, send, tab } = await shared(3_600_000);
		const store = await tab();
		const other = await tab(false);
		for (const port of olderWorker ? ports : []) {
			const post = port.postMessage.bind(port);
			vi.spyOn(port, 'postMessage').mockImplementation((data) => {
				const { clock, ...message } = typeof data === 'string' ? JSON.parse(data) : data;
				post(message);
			});
		}
		const handles = [store.read(todos), store.read(todoPages, undefined)];
		for (const handle of handles) {
			closers.push(handle.subscribe(() => {}, { fetch: false }));
			await handle.refresh();
		}
		await landed();
		return {
			server,
			held,
			load: () => other.read(todos).refresh(),
			titles: () => handles.map((handle) => handle.getSnapshot().value![0]!.title),
			async change() {
				server.rows[0] = titled('Changed');
				if (change === 'takes a feed edit') await send({ todo: titled('Changed') });
				else if (change === 'publishes the list') await publish(store, 'Changed');
				else await store.publish(firstTodo, undefined, { todo: titled('Changed') });
				await landed();
			},
		};
	}

	const moments = [
		'with the date set back before both',
		'with the date set back between them',
		'with the date set back after both',
		'with a worker from an older build',
		'with a worker from an older build and the date set back later',
	] as const;
	it.each(changes.flatMap((change) => moments.map((moment) => [change, moment] as const)))(
		'orders loads of another tab when a tab %s after the first, %s',
		async (how, moment) => {
			const { server, held, load, titles, change } = await twoTabs(
				how,
				moment === moments[3] || moment === moments[4],
			);
			if (moment === moments[0]) ahead = -3000;
			held.hold();
			const first = load();
			await held.answered;
			await landed();
			if (moment === moments[1]) ahead = -3000;
			await change();
			if (moment === moments[2]) ahead = -3000;
			held.release();
			await first;
			await landed();
			expect(titles()).toEqual(['Changed', 'Changed']);
			if (moment === moments[4]) ahead = -3000;
			server.rows[0] = titled('Later');
			await load();
			await landed();
			expect(titles()).toEqual(['Later', 'Later']);
		},
	);

	it.each(changes)(
		'shows what another tab loads while the date is briefly set back, after a tab %s',
		async (how) => {
			const { server, held, load, titles, change } = await twoTabs(how);
			await change();
			server.rows[0] = titled('Later');
			ahead = -3000;
			held.hold();
			const later = load();
			await held.answered;
			ahead = 0;
			held.release();
			await later;
			await landed();
			expect(titles()).toEqual(['Later', 'Later']);
		},
	);

	it('still sends the date of a request, for tabs from an older build', async () => {
		// Only the worker was open during a sleep.
		const owner = (await opened(3_600_000)).createDataOwner({
			transport: createServer().transport,
		});
		const heard: { t: string; at?: number }[][] = [];
		const [asks] = [0, 1].map((tab) => {
			const { port1, port2 } = new MessageChannel();
			owner.connect(port1);
			closers.push(() => (port1.close(), port2.close()));
			heard[tab] = [];
			port2.onmessage = ({ data }) => heard[tab]!.push(data);
			port2.postMessage({ t: 'hello', account: undefined, identity: contractIdentity(contracts) });
			return port2;
		});
		await landed();
		const before = Date.now();
		const request = { kind: 'read', name: todos.name, input: undefined };
		asks!.postMessage({ t: 'request', id: 1, request });
		await landed();
		const dates = [heard[0]!, heard[1]!].map(
			(messages, tab) => messages.find(({ t }) => t === ['reply', 'value'][tab])?.at,
		);
		for (const at of dates) {
			expect(at).toBeGreaterThanOrEqual(before);
			expect(at).toBeLessThanOrEqual(Date.now() + 1);
		}
	});

	it('keeps a published row in a page that opens after an earlier publication validates', async () => {
		const { server, held, tab } = await shared();
		const store = await tab();
		const first = store.read(firstTodo);
		closers.push(first.subscribe(() => {}, { fetch: false }));
		await first.refresh();
		const validated = Promise.withResolvers<{ value: number }>();
		const slow = read({
			name: 'unrelated',
			output: { '~standard': { version: 1, vendor: 'test', validate: () => validated.promise } },
		});
		const refresh = store.read(slow).refresh();
		const earlier = store.publish(slow, undefined, 1);
		await landed();
		held.hold();
		const older = (await tab(false)).prefetch(todoPages, undefined);
		await held.answered;
		await landed();
		server.rows[0] = titled('Published');
		await store.publish(firstTodo, undefined, { todo: titled('Published') });
		validated.resolve({ value: 1 });
		await Promise.all([refresh, earlier]);
		const page = store.read(todoPages, undefined);
		closers.push(page.subscribe(() => {}));
		await landed();
		held.release();
		await older;
		await landed();
		expect(page.getSnapshot().value).toEqual([titled('Published')]);
	});

	it.each([[[3_600_000]], [[3_600_000, 3000]]])(
		'keeps a publication over an event sent earlier, while the date was ahead by %j',
		async (jumps) => {
			const { send, tab, validate } = await shared();
			const store = await tab();
			const list = store.read(todos);
			closers.push(list.subscribe(() => {}));
			await landed();
			for (const [n, jump] of jumps.entries()) {
				await publish(store, `Before ${n}`);
				ahead = jump;
				// The owner dates the second event now, but the tab takes it only after the first.
				const late = n === jumps.length - 1;
				await Promise.all([
					send({ todo: titled('First'), late }),
					send({ todo: titled('Earlier') }),
				]);
				ahead = 0;
			}
			await publish(store, 'Published');
			validate();
			await landed();
			expect(list.getSnapshot().value).toEqual([titled('Published')]);
		},
	);

	it.each([
		['set back by 200 ms', 0, [-200]],
		['wrong twice', 3_600_000, [0, 3000, 0]],
	])(
		'shows a feed edit that a busy tab takes late after the date was %s',
		async (_, before, changes) => {
			const { ports, send, tab } = await shared();
			const store = await tab();
			const list = store.read(todos);
			closers.push(list.subscribe(() => {}));
			await landed();
			ahead = before;
			await publish(store, 'Published');
			for (ahead of changes) await send({ todo: { ...titled('Other'), id: 'b' } });
			const free = busy(ports[0]!);
			await send({ todo: titled('Later') });
			await wait(300);
			free();
			await landed();
			expect(list.getSnapshot().value).toEqual([titled('Later')]);
		},
	);

	it('shows every feed edit in a test that fakes only the date', async () => {
		vi.useFakeTimers({ toFake: ['Date'] });
		closers.push(() => vi.useRealTimers());
		const { send, tab } = await shared();
		const store = await tab();
		const list = store.read(todos);
		closers.push(list.subscribe(() => {}));
		await landed();
		const shown: string[] = [];
		for (let n = 0; n < 10; n++) {
			await publish(store, 'Published');
			await send({ todo: titled(`Later ${n}`) });
			shown.push(list.getSnapshot().value![0]!.title);
		}
		expect(shown).toEqual(Array.from(shown, (_, n) => `Later ${n}`));
	});

	describe('and the date is set back before a new owner starts', () => {
		/** Show reads in a tab. Returns a function that says what they show. */
		const show = (store: DataStore, ...reads: ('page' | 'list')[]) => {
			const handles = reads.map((name) =>
				name === 'page' ? store.read(todoPages, undefined) : store.read(todos),
			);
			for (const handle of handles) closers.push(handle.subscribe(() => {}));
			return () =>
				handles.map((handle) => {
					const { status, value } = handle.getSnapshot();
					return [status, ...(value ?? []).map(({ title }) => title)].join(' ');
				});
		};
		const later = { id: 'b', title: 'Later', done: false };

		/** Set the date back, start a new owner and run `act`. Returns what the server was asked. */
		async function setBack(
			world: Awaited<ReturnType<typeof shared>>,
			rows: TodoItem[],
			act: () => unknown,
		) {
			await landed();
			ahead = -3_600_000;
			await world.replaceOwner();
			world.server.rows.splice(0, Infinity, ...rows);
			world.server.log.length = 0;
			void act();
			await landed();
			return world.server.log;
		}

		it.each([
			['a changed row', [titled('Changed')], 'ready Changed'],
			['no rows', [], 'ready'],
		])('refreshes a page once when it has %s', async (_, rows, shown) => {
			const world = await shared();
			const store = await world.tab();
			const showing = show(store, 'page', 'list');
			const log = await setBack(world, rows, () => store.read(todoPages, undefined).refresh());
			expect(log).toEqual(['page 0']);
			expect(showing()[0]).toBe(shown);
		});

		it('shows what a tab reloads after invalidate()', async () => {
			const world = await shared();
			const store = await world.tab();
			const showing = show(store, 'page', 'list');
			const log = await setBack(world, [titled('Changed')], () => store.invalidate(['todo']));
			expect(log.sort()).toEqual(['list', 'page 0']);
			expect(showing()).toEqual(['ready Changed', 'ready Changed']);
		});

		it('asks once for a list first opened then, with a row an older page lacks', async () => {
			const world = await shared();
			const store = await world.tab();
			show(store, 'page');
			let showing!: () => string[];
			const log = await setBack(world, [titled('Tides'), later], () => {
				showing = show(store, 'list');
			});
			expect(log).toEqual(['list']);
			expect(showing()).toEqual(['ready Tides Later']);
		});

		it('refreshes a page once after a feed sent a list with its row', async () => {
			const world = await shared();
			const store = await world.tab();
			const showing = show(store, 'page', 'list');
			// No request is as new as this value.
			await landed();
			await world.send({ list: [titled('Sent')] });
			const log = await setBack(world, [titled('Changed')], () =>
				store.read(todoPages, undefined).refresh(),
			);
			expect(log).toEqual(['page 0']);
			expect(showing()[0]).toBe('ready Changed');
		});

		it('refreshes a page once after a list was refreshed and then published', async () => {
			const world = await shared();
			const store = await world.tab();
			const showing = show(store, 'page', 'list');
			await landed();
			await store.read(todos).refresh();
			await store.publish(todos, undefined, [titled('Published')]);
			const log = await setBack(world, [titled('Changed')], () =>
				store.read(todoPages, undefined).refresh(),
			);
			expect(log).toEqual(['page 0']);
			expect(showing()[0]).toBe('ready Changed');
		});

		it.each([
			['a page without a row', 'page', titled('Tides')],
			['a row whose read left memory', 'row', titled('Changed')],
		])('keeps %s over a refresh that began before it', async (_, newer, row) => {
			const world = await shared();
			const store = await world.tab();
			const showing = show(store, 'page', 'list');
			await setBack(world, [titled('Tides'), later], () => {
				world.held.hold();
				void store.read(todos).refresh();
			});
			await world.held.answered;
			world.server.rows.splice(0, 2, row);
			if (newer === 'page') await store.read(todoPages, undefined).refresh();
			else await store.read({ ...firstTodo, keep: 0 }).refresh();
			await landed();
			world.held.release();
			// The older reply disagrees with it, so the list asks again.
			await vi.waitFor(() => expect(world.server.log).toHaveLength(3));
			await landed();
			expect(showing()).toEqual([`ready ${row.title}`, `ready ${row.title}`]);
		});

		it('asks once more for a page whose row is published while it refreshes again', async () => {
			const world = await shared();
			const store = await world.tab();
			const showing = show(store, 'page', 'list');
			await landed();
			await store.read(todoPages, undefined).refresh();
			const log = await setBack(world, [titled('Changed')], () => {
				world.held.hold();
				void store.read(todoPages, undefined).refresh();
			});
			await world.held.answered;
			world.server.rows[0] = titled('Published');
			await store.publish(firstTodo, undefined, { todo: titled('Published') });
			world.server.rows[0] = titled('Latest');
			world.held.release();
			await vi.waitFor(() => expect(showing()[0]).toBe('ready Latest'));
			await landed();
			expect(log).toEqual(['page 0', 'page 0']);
		});

		it('refreshes two tabs once each', async () => {
			const world = await shared();
			const stores = [await world.tab(), await world.tab()];
			const showing = stores.map((store) => show(store, 'page', 'list'));
			const log = await setBack(world, [titled('Changed')], () => {
				for (const store of stores) void store.read(todoPages, undefined).refresh();
			});
			expect(log).toEqual(['page 0', 'page 0']);
			expect(showing.map((titles) => titles()[0])).toEqual(['ready Changed', 'ready Changed']);
		});
	});
});

describe('octane/data publications beside another tab', () => {
	const titled = (title: string): TodoItem => ({ id: 'a', title, done: false });
	/** Leaves memory once a publication lands, as no reader shows it. */
	const brief = { ...firstTodo, keep: 0 };

	/** A tab shows a list and a page. It publishes a row after another tab asked for `older`. */
	async function publishedAfter(
		older: typeof todos | typeof todoPages,
		published: typeof firstTodo,
		served: TodoItem[],
		persist?: PersistOptions,
	) {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const [other, peer] = tabs(held.transport, 2, undefined, persist);
		const list = await observed(peer!.read(todos));
		const page = await observed(peer!.read(todoPages, undefined));
		server.rows.splice(0, 1, ...served);
		held.hold();
		const earlier = other!.read(older as typeof todos).refresh();
		await held.answered;
		await landed();
		server.rows[0] = titled('Published');
		const publish = (title: string) => peer!.publish(published, undefined, { todo: titled(title) });
		await publish('Published');
		await landed();
		const requests = server.log.length;
		held.release();
		await earlier;
		await landed();
		expect(server.log).toHaveLength(requests);
		return { server, other: other!, list, page, publish };
	}

	it.each([
		['list', 'stays in memory', todos, firstTodo],
		['page', 'stays in memory', todoPages, firstTodo],
		['list', 'leaves memory', todos, brief],
		['page', 'leaves memory', todoPages, brief],
	])(
		'keeps a published row over an older %s when the published read %s',
		async (_, __, older, published) => {
			const world = await publishedAfter(older, published, [titled('Older')]);
			const { server, other, list, page } = world;
			expect([list(), page()]).toEqual([[titled('Published')], [titled('Published')]]);
			// A list asked for in the same millisecond can be the newer one.
			const date = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
			closers.push(() => date.mockRestore());
			await world.publish('Same millisecond');
			server.rows[0] = titled('Newer');
			await other.read(todos).refresh();
			await landed();
			expect([list(), page()]).toEqual([[titled('Newer')], [titled('Newer')]]);
		},
	);

	it.each([
		['stays in memory', firstTodo],
		['leaves memory', brief],
	])(
		'keeps a published row that an older page does not have when the published read %s',
		async (_, published) => {
			const { page } = await publishedAfter(todoPages, published, []);
			expect(page()).toEqual([titled('Published')]);
		},
	);

	it('keeps a published row in a page that opens later and joins an older request', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const [other, peer] = tabs(held.transport, 2);
		const first = await observed(peer!.read(firstTodo));
		held.hold();
		const earlier = other!.prefetch(todoPages, undefined);
		await held.answered;
		await landed();
		server.rows[0] = titled('Published');
		await peer!.publish(firstTodo, undefined, { todo: titled('Published') });
		const page = peer!.read(todoPages, undefined);
		closers.push(page.subscribe(() => {}));
		await landed();
		held.release();
		await earlier;
		await landed();
		expect(page.getSnapshot().value).toEqual([titled('Published')]);
		expect(first()).toEqual({ todo: titled('Published') });
		expect(server.log).toEqual(['first', 'page 0']);
	});

	it.each(['this', 'an older'])(
		'keeps a newer row in a page when other reads join requests from before it, with a worker from %s build',
		async (build) => {
			if (build === 'an older') olderOwners();
			const server = createServer();
			const plain = read({ name: 'plain', output: schema<number>(Number.isInteger) });
			const first = holdOneReply(async (request, signal) =>
				request.name === plain.name
					? { ok: true, value: 1 }
					: (await server.transport(request, signal))!,
			);
			const second = holdOneReply(first.transport);
			const [other, peer] = tabs(second.transport, 2, undefined, undefined, undefined, [
				...contracts,
				plain,
			]);
			first.hold();
			const earlier = [other!.prefetch(plain, undefined)];
			await first.answered;
			second.hold();
			earlier.push(other!.prefetch(todos, undefined));
			await second.answered;
			server.rows[0] = titled('Later');
			const page = await observed(peer!.read(todoPages, undefined));
			const joined = [peer!.prefetch(plain, undefined), peer!.prefetch(todos, undefined)];
			await landed();
			// Neither reply may date the page before itself.
			first.release();
			await landed();
			second.release();
			await Promise.all([...earlier, ...joined]);
			await landed();
			expect(server.log).toEqual(['list', 'page 0']);
			expect(page()).toEqual([titled('Later')]);
		},
	);

	it('asks once for a list opened after invalidate(), with a worker from an older build', async () => {
		olderOwners();
		const server = createServer();
		const [store] = tabs(server.transport, 1);
		void store!.invalidate(['todo']);
		await landed();
		const list = await observed(store!.read(todos));
		await landed();
		expect(server.log).toEqual(['list']);
		expect(list()).toEqual([titled('Tides')]);
	});

	it('keeps a row from receive() over a list asked for in the same millisecond', async () => {
		const clock = installTestClock();
		closers.push(() => clock.uninstall());
		const held = holdOneReply(createServer().transport);
		const [other, peer] = tabs(held.transport, 2);
		const page = await observed(peer!.read(todoPages, undefined));
		held.hold();
		const earlier = other!.prefetch(todos, undefined);
		await held.answered;
		await landed();
		const refresh = peer!.read(firstTodo).refresh();
		receive(peer!, [{ read: firstTodo, value: { todo: titled('Received') } }]);
		await refresh;
		const joined = peer!.prefetch(todos, undefined);
		await landed();
		held.release();
		await Promise.all([earlier, joined]);
		expect(page()).toEqual([titled('Received')]);
	});

	it('saves a list with the row published after another tab asked for it', async () => {
		const persist: PersistOptions = {
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			delay: 0,
		};
		await publishedAfter(todos, firstTodo, [titled('Older')], persist);
		for (const close of closers.splice(0)) close();
		const [next] = tabs(() => new Promise(() => {}), 1, undefined, persist);
		const saved = await observed(next!.read(todos));
		expect(saved()).toEqual([titled('Published')]);
	});
});
