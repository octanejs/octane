/**
 * A store with `persist` saves confirmed values and starts from them after a
 * restart. Each test restarts by creating a second store over the same storage.
 */
import {
	dataInspectionContext,
	inspectData,
	observeData,
	onDataEvent,
	type DataEvent,
	type DataObservation,
} from 'octane/internal/data-observe';
import { installTestClock } from 'octane/testing';
import * as devalue from 'devalue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPersistence, readMark } from '../src/data/persist.js';
import { loading } from '../src/data/store.js';
import { IDBFactory } from 'fake-indexeddb';
import 'fake-indexeddb/auto';
import {
	autoBudget,
	createDataOwner,
	createDataStore,
	createReplica,
	DataUncertainError,
	entity,
	feed,
	indexedDBStorage,
	listen,
	memoryStorage as createMemoryStorage,
	read,
	receive,
	sharedOwner,
	view,
	write,
	type DataOwner,
	type DataReply,
	type DataRequest,
	type FeedFrame,
	type Listener,
	type OwnerPort,
	type PersistentStorage,
	type PersistOptions,
	type ReadHandle,
	type StandardSchema,
	type Transport,
} from '../src/data/index.js';

interface Book {
	id: string;
	title: string;
	read: boolean;
}

const schema = <T>(check: (value: any) => boolean): StandardSchema<unknown, T> => ({
	'~standard': {
		version: 1,
		vendor: 'test',
		validate: (value) =>
			check(value) ? { value: value as T } : { issues: [{ message: 'does not match' }] },
	},
});
const isBook = (value: any) => typeof value?.id === 'string' && typeof value.title === 'string';
const Book = entity('book', schema<Book>(isBook));
const bookList = schema<Book[]>((value) => Array.isArray(value) && value.every(isBook));

const shelf = read({
	name: 'shelf',
	output: bookList,
	entities: (books) => Book.from(books),
	fresh: 60_000,
});
const count = read({ name: 'count', output: schema<number>((v) => typeof v === 'number') });
const secret = read({
	name: 'secret',
	output: schema<string>((v) => typeof v === 'string'),
	persist: false,
});
const unread = view({
	name: 'unread',
	of: Book,
	where: (book) => !book.read,
	order: [['title', 'asc']],
	limit: 2,
	fresh: 60_000,
});
/** A read whose validator returns another representation than the one the server sent. */
const tally = read({
	name: 'tally',
	output: {
		'~standard': {
			version: 1,
			vendor: 'test',
			validate: (value: any) => ({ value: { checked: value.checked + 1 } }),
		},
	} as StandardSchema<unknown, { checked: number }>,
	fresh: 60_000,
});
const setRead = write({
	name: 'setRead',
	input: schema<{ id: string; read: boolean }>((v) => typeof v?.read === 'boolean'),
	patches: Book,
	invalidates: ['count'],
});

/** Whether the server applied a write, by the operation ID it was sent with. */
const receipt = read({
	name: 'receipt',
	input: schema<{ operationId: string }>((v) => typeof v?.operationId === 'string'),
	output: schema<{ applied: boolean }>((v) => typeof v?.applied === 'boolean'),
});

/** A server over `books`, logging each request it answers. */
function server(books: Book[], applied = new Set<string>()) {
	const log: string[] = [];
	/** Make the next request fail before the server sees it, or after it applied a write. */
	const faults = { lose: null as 'request' | 'reply' | null };
	let hold: Promise<void> | null = null;
	let holding: DataRequest['kind'] | 'all' = 'all';
	const answer = (name: string, input: unknown): unknown => {
		if (name === 'count') return books.length;
		if (name === 'secret') return 'hunter2';
		if (name === 'serial') return 7;
		if (name === 'tally') return { checked: 0 };
		const sorted = books.map((book) => ({ ...book })).sort((a, b) => (a.title < b.title ? -1 : 1));
		if (name === 'shelf') return sorted;
		const { offset, limit } = input as { offset: number; limit: number };
		return sorted.filter((book) => !book.read).slice(offset, offset + limit);
	};
	const transport = async (request: DataRequest): Promise<DataReply> => {
		if (holding === 'all' || holding === request.kind) await hold;
		const lose = faults.lose;
		faults.lose = null;
		if (lose === 'request') throw new Error('offline');
		log.push(`${request.kind} ${request.name}`);
		if (request.name === 'receipt') {
			const { operationId } = request.input as { operationId: string };
			return { ok: true, value: { applied: applied.has(operationId) } };
		}
		if (request.kind === 'read') return { ok: true, value: answer(request.name, request.input) };
		const { id, read } = request.input as { id: string; read: boolean };
		books.find((book) => book.id === id)!.read = read;
		applied.add(request.operationId!);
		if (lose === 'reply') throw new Error('connection reset after the server applied the write');
		// Like the data handler, the reply carries back the reads on screen that the write affects.
		const refreshed = (request.refresh ?? []).map((item) => ({
			...item,
			value: answer(item.name, item.input),
		}));
		return { ok: true, value: null, refreshed };
	};
	return {
		log,
		transport,
		faults,
		books,
		applied,
		/** Hold requests, or one kind of them, until the returned function is called. */
		hold(kind: DataRequest['kind'] | 'all' = 'all') {
			holding = kind;
			let release!: () => void;
			hold = new Promise((resolve) => (release = resolve));
			return () => {
				hold = null;
				release();
			};
		},
	};
}

function delayedChange(tag: string) {
	const arrived = Promise.withResolvers<void>();
	const validate = Promise.withResolvers<{ value: number }>();
	const event = schema<number>(() => true);
	vi.spyOn(event['~standard'], 'validate').mockImplementation(() => {
		arrived.resolve();
		return validate.promise;
	});
	const changes = feed({
		name: tag,
		covers: [tag],
		event,
		changes: () => ({ invalidates: [tag] }),
	});
	const listener: Listener = async function* () {
		yield { event: 3 };
	};
	return { arrived, validate, changes, listener };
}

const books = (): Book[] => [
	{ id: 'a', title: 'Kindred', read: false },
	{ id: 'b', title: 'Piranesi', read: false },
	{ id: 'c', title: 'The Dispossessed', read: false },
];

/** A session's cache key: random, and different for each user. */
const KEY = 'a session secret of at least sixteen bytes';

/** Saves on the next host task, as `saved()` waits for; the tests of `delay` pass their own. */
const cache = (storage: PersistentStorage, partition: string, options: object = {}) => ({
	storage,
	partition,
	key: KEY,
	delay: 0,
	...options,
});

const written = new WeakMap<PersistentStorage, Set<string>>();

/** A memory adapter that remembers the partitions written to it, which are hashed names. */
function memoryStorage(): PersistentStorage {
	const inner = createMemoryStorage();
	const partitions = new Set<string>();
	const storage: PersistentStorage = {
		...inner,
		commit(partition, put, remove) {
			partitions.add(partition);
			return inner.commit(partition, put, remove);
		},
	};
	written.set(storage, partitions);
	return storage;
}

const listPartitions = (storage: PersistentStorage) => [...written.get(storage)!];

/** Every name and value the storage holds, as one text. */
async function everything(storage: PersistentStorage, partition: string) {
	const metas = await storage.index(partition);
	const values = await Promise.all(metas.map((meta) => storage.get(partition, meta.key)));
	return JSON.stringify([partition, metas, values]);
}

/** Hashes and encryptions under way. A save starts the next as soon as one ends. */
let encrypting = 0;
for (const name of ['importKey', 'deriveKey', 'sign', 'encrypt', 'decrypt'] as const) {
	const run = crypto.subtle[name].bind(crypto.subtle) as (...args: unknown[]) => Promise<any>;
	crypto.subtle[name] = (...args: unknown[]) => {
		encrypting++;
		return run(...args).finally(() => encrypting--);
	};
}

/** Wait until the store has written what it queued, however slow the machine is. */
const saved = async () => {
	for (let quiet = 0; quiet < 4; quiet = encrypting ? 0 : quiet + 1)
		await new Promise((resolve) => setTimeout(resolve, 5));
};

/** `contract` with an output validator that waits for `release`, once it has `entered`. */
function heldValidation<C extends { output: StandardSchema<unknown, any> }>(contract: C) {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const standard = contract.output['~standard'];
	const validate = async (value: unknown) => {
		entered.resolve();
		await released.promise;
		return standard.validate(value);
	};
	return {
		contract: { ...contract, output: { '~standard': { ...standard, validate } } } as C,
		entered: entered.promise,
		release: () => released.resolve(),
	};
}

async function value<T>(store: ReturnType<typeof createDataStore>, contract: any, input?: any) {
	const handle = store.read(contract, input) as ReadHandle<T>;
	const stop = handle.subscribe(() => {});
	await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('ready'));
	return { handle, stop, value: handle.getSnapshot().value as T };
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

describe('octane/data observations', () => {
	it('reports seed decisions and joined loads even if another observer throws', async ({
		onTestFinished,
	}) => {
		const { transport } = server(books());
		const events: DataEvent[] = [];
		onTestFinished(
			observeData(() => {
				throw new Error('listener failed');
			}),
		);
		const stop = observeData((event) => events.push(event));
		onTestFinished(stop);

		const source = createDataStore({ transport });
		const cancel = source.read({ ...count, cancel: true }).subscribe(() => {});
		cancel();
		await Promise.all([source.prefetch(shelf, undefined), source.prefetch(shelf, undefined)]);
		const seed = source.dehydrate();
		await source.dispose();
		const client = createDataStore({ transport, seed });
		expect(client.read(shelf).getSnapshot().value).toEqual(books());
		const expired = createDataStore({ transport, seed, seedAge: 10_000 });
		await expired.prefetch({ ...shelf, expire: 1 }, undefined);
		stop();
		await client.read(shelf).refresh();
		expect(events).toEqual([
			'seed_absent',
			'load_started',
			'seed_absent',
			'load_started',
			'read_dispatched',
			'seed_accepted',
			'seed_rejected',
			'load_started',
			'read_dispatched',
		]);
		await client.dispose();
		await expired.dispose();
	});

	it('reports a failed restore without swallowing the port error', async ({ onTestFinished }) => {
		const failure = new Error('port unavailable');
		const events: DataEvent[] = [];
		onTestFinished(observeData((event) => events.push(event)));
		let receive!: (event: { data: unknown }) => void;
		const store = createReplica(
			{
				addEventListener: (_, listener) => (receive = listener),
				postMessage(message) {
					if ((message as { op?: string }).op === 'restore') throw failure;
				},
			},
			{ contracts: [shelf], persist: cache(memoryStorage(), 'ada') },
		);
		onTestFinished(() => store.dispose());
		receive({ data: { t: 'live' } });
		await expect(store.prefetch(shelf, undefined)).rejects.toBe(failure);
		expect(events).toEqual(['seed_absent', 'restore_started', 'restore_failed']);
	});

	it('distinguishes missing, adopted and superseded restores', async ({ onTestFinished }) => {
		const options = {
			transport: server(books()).transport,
			persist: cache(memoryStorage(), 'ada'),
		};
		const events: DataEvent[] = [];
		onTestFinished(observeData((event) => events.push(event)));
		const first = createDataStore(options);
		await first.prefetch(shelf, undefined);
		await first.dispose();
		const second = createDataStore(options);
		await second.prefetch(shelf, undefined);
		expect(second.read(shelf).getSnapshot().value).toEqual(books());
		await second.dispose();

		const last = createDataStore(options);
		const held = heldValidation(shelf);
		const pending = last.prefetch(held.contract, undefined);
		await held.entered;
		await last.publish(shelf, undefined, []);
		held.release();
		await pending;
		expect(last.read(shelf).getSnapshot().value).toEqual([]);
		expect(events).toEqual([
			'seed_absent',
			'restore_started',
			'restore_unavailable',
			'load_started',
			'read_dispatched',
			'seed_absent',
			'restore_started',
			'restore_adopted',
			'seed_absent',
			'restore_started',
			'restore_superseded',
		]);
		await last.dispose();
	});
});

describe('octane/data persistent cache', () => {
	it('keeps a first reader suspended from a cache miss until the load supplies a value', async () => {
		const live = Promise.withResolvers<DataReply>();
		const transport = vi.fn(() => live.promise);
		const store = createDataStore({ transport, persist: cache(memoryStorage(), 'ada') });
		const handle = store.read(count);
		let shown: unknown = 'suspended';
		const suspended = loading(store, handle).then(() => (shown = handle.getSnapshot().value));
		await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
		await saved();
		expect(shown).toBe('suspended');

		live.resolve({ ok: true, value: 3 });
		await suspended;
		expect(shown).toBe(3);
		await store.dispose();
	});

	it.each([
		{ name: 'stale', contract: count },
		{ name: 'concurrent', contract: { ...count, restore: 'concurrent' as const, fresh: Infinity } },
	])('shows a saved $name read while paused and fetches on resume', async ({ contract }) => {
		const persist = cache(memoryStorage(), 'ada');
		const before = createDataStore({ transport: server(books()).transport, persist });
		await before.prefetch(count, undefined);
		await before.dispose();

		const live = Promise.withResolvers<DataReply>();
		const transport = vi.fn(() => live.promise);
		const after = createDataStore({ transport, persist });
		const handle = after.read(contract);
		const stopPaused = handle.subscribe(() => {}, { fetch: false });
		await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(3));
		expect(handle.getSnapshot().refreshing).toBe(false);
		expect(transport).not.toHaveBeenCalled();

		stopPaused();
		const stop = handle.subscribe(() => {});
		await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
		expect(handle.getSnapshot()).toMatchObject({ value: 3, refreshing: true });
		live.resolve({ ok: true, value: 4 });
		await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(4));
		stop();
		await after.dispose();
	});

	it.each([undefined, 'concurrent'] as const)(
		'keeps a prefetch waiting when an invalidation interrupts its restore (restore: %s)',
		async (restore) => {
			const key = Promise.withResolvers<string>();
			const live = Promise.withResolvers<DataReply>();
			const transport = vi.fn<Transport>(() => live.promise);
			const offline = new Error('offline');
			// The prefetch then waits on storage alone.
			if (restore) transport.mockRejectedValueOnce(offline);
			const store = createDataStore({
				transport,
				persist: cache(memoryStorage(), 'ada', { key: () => key.promise }),
			});
			const contract = { ...count, tags: ['books'], restore };
			const handle = store.read(contract);
			const stop = handle.subscribe(() => {});
			if (restore) await vi.waitFor(() => expect(handle.getSnapshot().error).toBe(offline));

			const waiting = store.prefetch(contract, undefined).then(() => handle.getSnapshot());
			const settled = vi.fn();
			void waiting.then(settled);
			store.invalidate(['books']);
			await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(restore ? 2 : 1));
			key.resolve(KEY);
			await saved();
			expect(settled).not.toHaveBeenCalled();
			live.resolve({ ok: true, value: 4 });
			expect(await waiting).toMatchObject({ status: 'ready', value: 4 });
			stop();
			await store.dispose();
		},
	);

	it.each(['publish', 'receive', 'invalidate'] as const)(
		'finishes a prefetch when %s replaces its restore while storage is still opening',
		async (source) => {
			const events: DataEvent[] = [];
			const stopObserving = observeData((event) => events.push(event));
			const key = Promise.withResolvers<string>();
			const transport = vi.fn<Transport>(async () => ({ ok: true, value: 4 }));
			const store = createDataStore({
				transport,
				persist: cache(memoryStorage(), 'ada', { key: () => key.promise }),
			});
			const contract = { ...count, tags: ['books'] };
			const handle = store.read(contract);
			const settled = vi.fn();
			void store.prefetch(contract, undefined).then(() => settled(handle.getSnapshot().value));
			if (source === 'publish') await store.publish(contract, undefined, 4);
			else if (source === 'receive') receive(store, [{ read: contract, value: 4 }]);
			else store.invalidate(['books']);
			await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(4));
			expect(transport).toHaveBeenCalledTimes(source === 'invalidate' ? 1 : 0);
			expect(events).toContain('restore_superseded');
			stopObserving();
			key.resolve(KEY);
			await store.dispose();
		},
	);

	it('finishes a prefetch whose restore a publication replaced, not with a load started after that', async () => {
		const key = Promise.withResolvers<string>();
		const store = createDataStore({
			transport: () => new Promise(() => {}),
			persist: cache(memoryStorage(), 'ada', { key: () => key.promise }),
		});
		const contract = { ...count, tags: ['books'] };
		const settled = vi.fn();
		const later = vi.fn();
		void store.prefetch(contract, undefined).then(settled);
		await store.publish(contract, undefined, 4);
		store.invalidate(['books']);
		void store.prefetch(contract, undefined).then(later);
		key.resolve(KEY);
		await saved();
		expect(settled).toHaveBeenCalled();
		expect(later).not.toHaveBeenCalled();
		await store.dispose();
	});

	it('keeps a prefetch waiting when an invalidation replaces the load its restore led to', async () => {
		const live = Promise.withResolvers<DataReply>();
		// The replaced request never answers.
		const transport = vi
			.fn<Transport>(() => live.promise)
			.mockReturnValueOnce(new Promise(() => {}));
		const store = createDataStore({ transport, persist: cache(memoryStorage(), 'ada') });
		const contract = { ...count, tags: ['books'] };
		const handle = store.read(contract);
		const stop = handle.subscribe(() => {});
		const waiting = store.prefetch(contract, undefined).then(() => handle.getSnapshot());
		await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
		store.invalidate(['books']);
		live.resolve({ ok: true, value: 4 });
		expect(await waiting).toMatchObject({ status: 'ready', value: 4 });
		stop();
		await store.dispose();
	});

	it.each([false, true])(
		'loads live for a prefetch no one observes when an invalidation interrupts its restore (paused reader: %s)',
		async (paused) => {
			const persist = cache(memoryStorage(), 'ada');
			const before = createDataStore({ transport: server(books()).transport, persist });
			await before.prefetch(count, undefined);
			await before.dispose();

			const key = Promise.withResolvers<string>();
			const transport = vi.fn<Transport>(async () => ({ ok: true, value: 4 }));
			const store = createDataStore({ transport, persist: { ...persist, key: () => key.promise } });
			const contract = { ...count, tags: ['books'] };
			const handle = store.read(contract);
			if (paused) handle.subscribe(() => {}, { fetch: false });
			const waiting = store.prefetch(contract, undefined);
			store.invalidate(['books']);
			await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
			key.resolve(KEY);
			await waiting;
			expect(handle.getSnapshot().value).toBe(4);
			await store.dispose();
		},
	);

	it.each([
		['a reader', 'storage', 'an invalidation'],
		['a reader', 'the request', 'an invalidation'],
		['a reader', 'the request', 'an event for one of its rows'],
		['a paused reader beside a prefetch', 'storage', 'an invalidation'],
		['a paused reader beside a prefetch', 'the request', 'an invalidation'],
	] as const)(
		'shows %s the saved value, as stale, when the request fails (%s answers first, after %s)',
		async (reader, first, change) => {
			const events: DataEvent[] = [];
			const persist = cache(memoryStorage(), 'ada');
			const contract = { ...shelf, tags: ['shelf'] };
			const before = createDataStore({ transport: server(books()).transport, persist });
			await before.prefetch(contract, undefined);
			await before.dispose();

			const key = Promise.withResolvers<string>();
			const live = Promise.withResolvers<DataReply>();
			const error = new Error('offline');
			const transport = vi.fn<Transport>(() => live.promise);
			const store = createDataStore({ transport, persist: { ...persist, key: () => key.promise } });
			const stopObserving = observeData((event) => events.push(event));
			const handle = store.read(contract);
			const paused = reader !== 'a reader';
			handle.subscribe(() => {}, paused ? { fetch: false } : undefined);
			const waiting = paused ? store.prefetch(contract, undefined) : undefined;
			if (change === 'an invalidation') store.invalidate(['shelf']);
			else receive(store, [{ put: Book, value: { id: 'a', title: 'Wild Seed', read: false } }]);
			await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
			if (first === 'storage') {
				key.resolve(KEY);
				await saved();
				live.reject(error);
			} else {
				live.reject(error);
				// The prefetch ends with its request, as storage may never open.
				await waiting;
				await saved();
				expect(handle.getSnapshot()).toMatchObject({ status: 'pending', error });
				key.resolve(KEY);
			}
			await waiting;
			await vi.waitFor(() =>
				expect(handle.getSnapshot()).toMatchObject({
					status: 'ready',
					value: books(),
					stale: true,
					error,
				}),
			);
			expect(transport).toHaveBeenCalledTimes(1);
			stopObserving();
			expect(events.filter((event) => event === 'restore_started')).toHaveLength(2);
			await store.dispose();
		},
	);

	it('shows a paused reader the saved value after an invalidation interrupted it twice', async () => {
		const persist = cache(memoryStorage(), 'ada');
		const contract = { ...shelf, tags: ['shelf'] };
		const before = createDataStore({ transport: server(books()).transport, persist });
		await before.prefetch(contract, undefined);
		await before.dispose();

		const key = Promise.withResolvers<string>();
		const transport = vi.fn<Transport>(() => Promise.reject(new Error('offline')));
		const store = createDataStore({ transport, persist: { ...persist, key: () => key.promise } });
		const waiting = store.prefetch(contract, undefined);
		// The first interrupts the restore, the second the one that the failed request started.
		store.invalidate(['shelf']);
		await waiting;
		store.invalidate(['shelf']);
		const handle = store.read(contract);
		handle.subscribe(() => {}, { fetch: false });
		key.resolve(KEY);
		await vi.waitFor(() =>
			expect(handle.getSnapshot()).toMatchObject({ value: books(), stale: true }),
		);
		expect(transport).toHaveBeenCalledTimes(1);
		await store.dispose();
	});

	it.each(['a prefetch', 'an invalidation'] as const)(
		'loads again for %s while the saved value for a failed request is still opening',
		async (source) => {
			const key = Promise.withResolvers<string>();
			const transport = vi
				.fn<Transport>(async () => ({ ok: true, value: 4 }))
				.mockRejectedValueOnce(new Error('offline'));
			const store = createDataStore({
				transport,
				persist: cache(memoryStorage(), 'ada', { key: () => key.promise }),
			});
			const contract = { ...count, tags: ['books'] };
			const handle = store.read(contract);
			handle.subscribe(() => {});
			store.invalidate(['books']);
			await vi.waitFor(() => expect(handle.getSnapshot().error).toBeDefined());
			if (source === 'a prefetch') await store.prefetch(contract, undefined);
			else store.invalidate(['books']);
			await vi.waitFor(() =>
				expect(handle.getSnapshot()).toMatchObject({ status: 'ready', value: 4 }),
			);
			expect(transport).toHaveBeenCalledTimes(2);
			key.resolve(KEY);
			await store.dispose();
		},
	);

	it.each(['prefetch', 'subscriber'] as const)(
		'does not wait for storage to replace a reply that arrives out of date after the value expired (%s)',
		async (reader) => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
			try {
				const key = Promise.withResolvers<string>();
				const older = Promise.withResolvers<DataReply>();
				const transport = vi
					.fn<Transport>(async () => ({ ok: true, value: books() }))
					.mockReturnValueOnce(older.promise);
				const store = createDataStore({
					transport,
					persist: cache(memoryStorage(), 'ada', { key: () => key.promise }),
				});
				const contract = {
					...shelf,
					tags: ['shelf'],
					expire: 50,
					fresh: 10,
					entities: (rows: Book[]) => (rows.length ? Book.from(rows) : []),
				};
				await store.publish(contract, undefined, []);
				store.invalidate(['shelf']);
				const handle = store.read(contract);
				const stop = reader === 'subscriber' ? handle.subscribe(() => {}) : () => {};
				const waiting = store.prefetch(contract, undefined);
				await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
				store.invalidate(['book']);
				vi.advanceTimersByTime(60);
				vi.useRealTimers();
				expect(handle.getSnapshot().value).toBe(undefined);
				older.resolve({ ok: true, value: books().slice(0, 1) });
				// Storage still waits for its key.
				await Promise.race([waiting, saved()]);
				expect(transport).toHaveBeenCalledTimes(2);
				expect(handle.getSnapshot()).toMatchObject({ value: books(), stale: false });
				key.resolve(KEY);
				stop();
				await store.dispose();
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it.each(['restore', 'publication'] as const)(
		'finishes a prefetch with its own %s when a subscriber then starts another',
		async (via) => {
			const persist = cache(memoryStorage(), 'ada');
			const contract = { ...count, tags: ['count'] };
			if (via === 'restore') {
				const before = createDataStore({ transport: server(books()).transport, persist });
				await before.publish(contract, undefined, 3);
				await saved();
				await before.dispose();
			}
			const transport = vi.fn<Transport>(() => new Promise(() => {}));
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const store = createDataStore({ transport, persist });
			const read =
				via === 'restore'
					? contract
					: {
							...contract,
							output: {
								'~standard': {
									...count.output['~standard'],
									async validate(value: unknown) {
										entered.resolve();
										await release.promise;
										return { value: value as number };
									},
								},
							},
						};
			const handle = store.read(read);
			let started = false;
			handle.subscribe(
				() => {
					if (started || handle.getSnapshot().value === undefined) return;
					started = true;
					store.invalidate(['count']);
					void store.prefetch(read, undefined);
				},
				{ fetch: false },
			);
			if (via === 'publication') {
				void store.publish(read, undefined, 3);
				await entered.promise;
			}
			const settled = vi.fn();
			void store.prefetch(read, undefined).then(settled, settled);
			release.resolve();
			await vi.waitFor(() => expect(started).toBe(true));
			await saved();
			expect(transport).toHaveBeenCalledTimes(1);
			expect(settled).toHaveBeenCalledTimes(1);
			await store.dispose();
		},
	);

	it('keeps a prefetch waiting for a saved value when its live load fails first', async () => {
		const persist = cache(memoryStorage(), 'ada');
		const before = createDataStore({ transport: server(books()).transport, persist });
		await before.prefetch(count, undefined);
		await before.dispose();

		const key = Promise.withResolvers<string>();
		const offline = new Error('offline');
		const store = createDataStore({
			transport: () => Promise.reject(offline),
			persist: { ...persist, key: () => key.promise },
		});
		const contract = { ...count, restore: 'concurrent' as const };
		const handle = store.read(contract);
		const waiting = store.prefetch(contract, undefined).then(() => handle.getSnapshot());
		await vi.waitFor(() => expect(handle.getSnapshot().error).toBe(offline));
		key.resolve(KEY);
		expect(await waiting).toMatchObject({ status: 'ready', value: 3 });
		await store.dispose();
	});

	it.each([
		['concurrent', 1],
		['concurrent', 2],
		[undefined, 1],
	] as const)(
		'keeps a prefetch waiting for a saved value when a later refresh fails first (restore: %s, refreshes: %i)',
		async (restore, refreshes) => {
			const persist = cache(memoryStorage(), 'ada');
			const before = createDataStore({ transport: server(books()).transport, persist });
			await before.prefetch(count, undefined);
			await before.dispose();

			const key = Promise.withResolvers<string>();
			const offline = new Error('offline');
			const store = createDataStore({
				transport: () => Promise.reject(offline),
				persist: { ...persist, key: () => key.promise },
			});
			const contract = { ...count, restore };
			const handle = store.read(contract);
			const settled = vi.fn();
			const waiting = store
				.prefetch(contract, undefined)
				.then(() => settled(handle.getSnapshot().value));
			// A refresh doesn't wait for storage.
			for (let i = 0; i < refreshes; i++) await handle.refresh();
			await saved();
			expect(handle.getSnapshot()).toMatchObject({ status: 'pending', error: offline });
			expect(settled).not.toHaveBeenCalled();
			key.resolve(KEY);
			await waiting;
			expect(settled).toHaveBeenCalledWith(3);
			expect(handle.getSnapshot()).toMatchObject({ status: 'ready', error: offline });
			await store.dispose();
		},
	);

	it.each(['resume', 'refresh'])(
		'starts a required live read on %s before storage unlocks',
		async (action) => {
			const key = Promise.withResolvers<string>();
			const remote = server(books());
			const store = createDataStore({
				transport: remote.transport,
				persist: cache(memoryStorage(), 'ada', { key: () => key.promise }),
			});
			const handle = store.read({
				...count,
				cancel: true,
				restore: action === 'resume' ? 'concurrent' : undefined,
			});
			const stopPaused = handle.subscribe(() => {}, { fetch: false });
			await saved();
			expect(remote.log).toEqual([]);
			const stop = action === 'resume' ? handle.subscribe(() => {}) : undefined;
			const refreshing = action === 'refresh' ? handle.refresh() : undefined;
			stopPaused();
			await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(3));
			await refreshing;
			key.resolve(KEY);
			stop?.();
			await store.dispose();
		},
	);

	it.each([false, true])(
		'invalidation fetches an active read before storage unlocks (paused reader: %s)',
		async (paused) => {
			const key = Promise.withResolvers<string>();
			const remote = server(books());
			const store = createDataStore({
				transport: remote.transport,
				persist: cache(memoryStorage(), 'ada', { key: () => key.promise }),
			});
			const handle = store.read({ ...count, tags: ['books'] });
			handle.subscribe(() => {});
			if (paused) handle.subscribe(() => {}, { fetch: false });
			await saved();
			expect(remote.log).toEqual([]);
			store.invalidate(['books']);
			await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(3));
			key.resolve(KEY);
			await store.dispose();
		},
	);

	it('can restore a cached value while a refresh replaces a running live read', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await before.prefetch(shelf, undefined);
		await before.publish(shelf, undefined, books());
		await before.dispose();
		const disk = Promise.withResolvers<void>();
		const live = Promise.withResolvers<DataReply>();
		const older = Promise.withResolvers<DataReply>();
		const transport = vi.fn(() => live.promise).mockImplementationOnce(() => older.promise);
		const delayed = {
			...storage,
			index: async (partition: string) => {
				await disk.promise;
				return storage.index(partition);
			},
		};
		const contract = read({
			name: shelf.name,
			output: shelf.output,
			fresh: shelf.fresh,
			restore: 'concurrent',
		});
		const store = createDataStore({ transport, persist: cache(delayed, 'ada') });
		const handle = store.read(contract);
		const stop = handle.subscribe(() => {});
		await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
		const refresh = handle.refresh();
		const waiting = loading(store, handle);
		older.resolve({ ok: true, value: books().slice(0, 1) });
		disk.resolve();
		await waiting;
		await vi.waitFor(() => expect(handle.getSnapshot().value).toEqual(books()));
		expect(handle.getSnapshot().refreshing).toBe(true);
		live.resolve({ ok: true, value: [] });
		await refresh;
		await vi.waitFor(() => expect(handle.getSnapshot().value).toEqual([]));
		expect(transport).toHaveBeenCalledTimes(2);
		stop();
		await store.dispose();
	});

	it('finishes a live refresh without waiting for storage and never restores over it', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await before.prefetch(shelf, undefined);
		await before.dispose();
		const disk = Promise.withResolvers<void>();
		const live = Promise.withResolvers<DataReply>();
		const transport = vi.fn(() => live.promise);
		const delayed = {
			...storage,
			index: async (partition: string) => {
				await disk.promise;
				return storage.index(partition);
			},
		};
		const contract = read({ name: shelf.name, output: shelf.output, restore: 'concurrent' });
		const store = createDataStore({ transport, persist: cache(delayed, 'ada') });
		const handle = store.read(contract);
		const stop = handle.subscribe(() => {});
		const refresh = handle.refresh();
		live.resolve({ ok: true, value: [] });
		await refresh;
		expect(handle.getSnapshot().value).toEqual([]);
		expect(transport).toHaveBeenCalledTimes(1);
		disk.resolve();
		await saved();
		expect(handle.getSnapshot().value).toEqual([]);
		await store.dispose();
		const reopened = createDataStore({
			transport: () => Promise.reject(new Error('offline')),
			persist: cache(storage, 'ada'),
		});
		expect((await value<Book[]>(reopened, shelf)).value).toEqual([]);
		stop();
		await reopened.dispose();
	});

	it('starts a concurrent view live read before its storage key resolves', async () => {
		const key = Promise.withResolvers<string>();
		const api = server(books());
		const contract = view({
			name: 'unread',
			of: Book,
			order: [['title', 'asc']],
			limit: 2,
			restore: 'concurrent',
		});
		const store = createDataStore({
			transport: api.transport,
			persist: cache(memoryStorage(), 'ada', { key: () => key.promise }),
		});
		const handle = store.read(contract);
		const stop = handle.subscribe(() => {});
		await vi.waitFor(() => expect(handle.getSnapshot().value).toEqual(books().slice(0, 2)));
		expect(api.log).toEqual(['read unread']);
		key.resolve(KEY);
		await saved();
		stop();
		await store.dispose();
	});

	it('can show a late cache value alongside an earlier live failure', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await before.prefetch(shelf, undefined);
		await before.dispose();
		const key = Promise.withResolvers<string>();
		const offline = new Error('offline');
		const contract = read({
			name: shelf.name,
			output: shelf.output,
			cancel: true,
			restore: 'concurrent',
		});
		const transport = vi.fn(() => Promise.reject(offline));
		const store = createDataStore({
			transport,
			persist: cache(storage, 'ada', { key: () => key.promise }),
		});
		const handle = store.read(contract);
		const stop = handle.subscribe(() => {});
		const waiting = loading(store, handle);
		let settled = false;
		void waiting.then(() => (settled = true));
		await vi.waitFor(() => expect(handle.getSnapshot().error).toBe(offline));
		expect(handle.getSnapshot().status).toBe('pending');
		expect(loading(store, handle)).toBe(waiting);
		expect(settled).toBe(false);
		stop();
		key.resolve(KEY);
		await waiting;
		await vi.waitFor(() => expect(handle.getSnapshot().value).toEqual(books()));
		expect(handle.getSnapshot()).toMatchObject({
			status: 'ready',
			error: offline,
			refreshing: false,
		});
		expect(transport).toHaveBeenCalledTimes(1);
		await store.dispose();
	});

	it('retries a failed first load that missed a feed change before a concurrent restore', async () => {
		const storage = memoryStorage();
		const contract = read({
			name: shelf.name,
			output: shelf.output,
			fresh: shelf.fresh,
			restore: 'concurrent',
			entities: (rows) => (rows.length ? Book.from(rows) : []),
		});
		const before = createDataStore({
			transport: server([]).transport,
			persist: cache(storage, 'ada'),
		});
		await before.prefetch(contract, undefined);
		await saved();
		await before.dispose();
		const disk = Promise.withResolvers<void>();
		const get = vi.fn<PersistentStorage['get']>(async (...args) => {
			await disk.promise;
			return storage.get(...args);
		});
		const live = Promise.withResolvers<DataReply>();
		const transport = vi.fn(async (): Promise<DataReply> => ({ ok: true, value: books() }));
		transport.mockReturnValueOnce(live.promise);
		const store = createDataStore({ transport, persist: cache({ ...storage, get }, 'ada') });
		const handle = store.read(contract);
		const stop = handle.subscribe(() => {});
		await vi.waitFor(() => expect(get).toHaveBeenCalled());
		expect(transport).toHaveBeenCalledOnce();
		receive(store, [{ put: Book, value: books()[0]! }]);
		disk.resolve();
		await vi.waitFor(() => expect(handle.getSnapshot().value).toEqual([]));
		live.resolve({ ok: false, code: 'offline' });
		await vi.waitFor(() =>
			expect(handle.getSnapshot()).toMatchObject({ value: books(), stale: false }),
		);
		expect(transport).toHaveBeenCalledTimes(2);
		stop();
		await store.dispose();
	});

	it('exposes the live error only after a concurrent restore misses', async () => {
		const key = Promise.withResolvers<string>();
		const offline = new Error('offline');
		const transport = vi.fn(() => Promise.reject(offline));
		const contract = read({ name: shelf.name, output: shelf.output, restore: 'concurrent' });
		const store = createDataStore({
			transport,
			persist: cache(memoryStorage(), 'ada', { key: () => key.promise }),
		});
		const handle = store.read(contract);
		const waiting = loading(store, handle);
		await vi.waitFor(() => expect(handle.getSnapshot().error).toBe(offline));
		expect(handle.getSnapshot().status).toBe('pending');
		key.resolve(KEY);
		await waiting;
		expect(handle.getSnapshot()).toMatchObject({
			status: 'error',
			error: offline,
			value: undefined,
		});
		expect(transport).toHaveBeenCalledTimes(1);
		await store.dispose();
	});

	it('retries live refresh without dropping a concurrent restore after failure', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await before.prefetch(shelf, undefined);
		await before.dispose();
		const key = Promise.withResolvers<string>();
		const offline = new Error('offline');
		const transport = vi.fn<Transport>(() => Promise.reject(offline));
		const contract = read({ name: shelf.name, output: shelf.output, restore: 'concurrent' });
		const store = createDataStore({
			transport,
			persist: cache(storage, 'ada', { key: () => key.promise }),
		});
		const handle = store.read(contract);
		const stop = handle.subscribe(() => {});
		await vi.waitFor(() => expect(handle.getSnapshot().error).toBe(offline));
		const retry = handle.refresh();
		await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
		key.resolve(KEY);
		await retry;
		await vi.waitFor(() => expect(handle.getSnapshot().value).toEqual(books()));
		expect(handle.getSnapshot().error).toBe(offline);
		expect(handle.getSnapshot().stale).toBe(true);
		stop();
		await store.dispose();
		const reopened = createDataStore({ transport, persist: cache(storage, 'ada') });
		const restored = await value<Book[]>(reopened, shelf);
		expect(restored.value).toEqual(books());
		expect(restored.handle.getSnapshot().stale).toBe(true);
		restored.stop();
		await reopened.dispose();
	});

	it('pins and joins a retried live refresh without waiting for storage', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await before.prefetch(shelf, undefined);
		await before.dispose();
		const key = Promise.withResolvers<string>();
		const live = Promise.withResolvers<DataReply>();
		const offline = new Error('offline');
		const transport = vi
			.fn<Transport>()
			.mockRejectedValueOnce(offline)
			.mockImplementation(() => live.promise);
		const contract = read({
			name: shelf.name,
			output: shelf.output,
			cancel: true,
			restore: 'concurrent',
		});
		const committed = Promise.withResolvers<void>();
		const saving: PersistentStorage = {
			...storage,
			async commit(partition, put, remove) {
				await storage.commit(partition, put, remove);
				if (put.some((item) => item.value !== undefined)) committed.resolve();
			},
		};
		const store = createDataStore({
			transport,
			persist: cache(saving, 'ada', { key: () => key.promise }),
		});
		const handle = store.read(contract);
		const stop = handle.subscribe(() => {});
		const old = loading(store, handle);
		await vi.waitFor(() => expect(handle.getSnapshot().error).toBe(offline));
		const retry = handle.refresh();
		expect(handle.refresh()).toBe(retry);
		const next = loading(store, handle);
		expect(next).not.toBe(old);
		await old;
		stop();
		live.resolve({ ok: true, value: [] });
		await retry;
		await next;
		expect(handle.getSnapshot().value).toEqual([]);
		expect(transport).toHaveBeenCalledTimes(2);
		key.resolve(KEY);
		await committed.promise;
		await store.dispose();
		const reopened = createDataStore({ transport, persist: cache(storage, 'ada') });
		expect((await value<Book[]>(reopened, shelf)).value).toEqual([]);
		expect(transport).toHaveBeenCalledTimes(2);
		await reopened.dispose();
	});

	it.each([
		['book', 'book'],
		['old', 'new'],
	])(
		'invalidates an unread concurrent restore with tags %s to %s without deleting its cached value',
		async (seedTag, currentTag) => {
			const storage = memoryStorage();
			const tagged = read({
				name: shelf.name,
				output: shelf.output,
				tags: [currentTag],
				fresh: 60_000,
				restore: 'concurrent',
			});
			const seed = read({ name: shelf.name, output: shelf.output, tags: [seedTag], fresh: 60_000 });
			const before = createDataStore({
				transport: server(books()).transport,
				persist: cache(storage, 'ada'),
			});
			await before.prefetch(seed, undefined);
			await before.dispose();
			const key = Promise.withResolvers<string>();
			const offline = new Error('offline');
			const transport = vi.fn<Transport>(() => Promise.reject(offline));
			const store = createDataStore({
				transport,
				persist: cache(storage, 'ada', { key: () => key.promise }),
			});
			const handle = store.read(tagged);
			const stop = handle.subscribe(() => {});
			await vi.waitFor(() => expect(handle.getSnapshot().error).toBe(offline));
			store.invalidate([currentTag]);
			await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
			key.resolve(KEY);
			await vi.waitFor(() =>
				expect(handle.getSnapshot()).toMatchObject({ value: books(), stale: true, error: offline }),
			);
			stop();
			await store.dispose();
			const reopened = createDataStore({ transport, persist: cache(storage, 'ada') });
			const restored = await value<Book[]>(reopened, tagged);
			expect(restored.value).toEqual(books());
			expect(restored.handle.getSnapshot().stale).toBe(true);
			restored.stop();
			await reopened.dispose();
		},
	);

	it('abandons an unobserved restore after live failure and retries on resubscribe', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await before.prefetch(shelf, undefined);
		await before.dispose();
		const key = Promise.withResolvers<string>();
		const offline = new Error('offline');
		const transport = vi.fn<Transport>(() => Promise.reject(offline));
		const contract = read({
			name: shelf.name,
			output: shelf.output,
			cancel: true,
			restore: 'concurrent',
		});
		const store = createDataStore({
			transport,
			persist: cache(storage, 'ada', { key: () => key.promise }),
		});
		const handle = store.read(contract);
		const stop = handle.subscribe(() => {});
		await vi.waitFor(() => expect(handle.getSnapshot().error).toBe(offline));
		stop();
		const stopAgain = handle.subscribe(() => {});
		await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
		key.resolve(KEY);
		await vi.waitFor(() => expect(handle.getSnapshot().value).toEqual(books()));
		expect(handle.getSnapshot().error).toBe(offline);
		stopAgain();
		await store.dispose();
	});

	it('retries a cancelled live read after a fresh concurrent restore', async () => {
		const persist = cache(memoryStorage(), 'ada');
		const before = createDataStore({ transport: server(books()).transport, persist });
		await before.prefetch(count, undefined);
		await before.dispose();

		const live = Promise.withResolvers<DataReply>();
		const transport = vi.fn<Transport>(() => live.promise);
		const store = createDataStore({ transport, persist });
		const handle = store.read({ ...count, restore: 'concurrent', fresh: Infinity, cancel: true });
		const stop = handle.subscribe(() => {});
		await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(3));
		stop();
		expect(transport.mock.calls[0]![1].aborted).toBe(true);

		const resume = handle.subscribe(() => {});
		expect(handle.getSnapshot()).toMatchObject({ value: 3, refreshing: true });
		await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(2));
		live.resolve({ ok: true, value: 4 });
		await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(4));
		resume();
		const again = handle.subscribe(() => {});
		expect(handle.getSnapshot()).toMatchObject({ value: 4, refreshing: false, stale: false });
		again();
		await store.dispose();
	});

	it('retries a cancelled concurrent restore when a later observer subscribes', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await before.prefetch(shelf, undefined);
		await before.dispose();
		const key = Promise.withResolvers<string>();
		const offline = new Error('offline');
		let calls = 0;
		const transport = vi.fn<Transport>((_request, signal) =>
			++calls === 1
				? new Promise((_resolve, reject) =>
						signal.addEventListener('abort', () => reject(signal.reason)),
					)
				: Promise.reject(offline),
		);
		const contract = read({
			name: shelf.name,
			output: shelf.output,
			cancel: true,
			restore: 'concurrent',
		});
		const store = createDataStore({
			transport,
			persist: cache(storage, 'ada', { key: () => key.promise }),
		});
		const handle = store.read(contract);
		const stop = handle.subscribe(() => {});
		await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
		stop();
		expect(transport.mock.calls[0]![1].aborted).toBe(true);
		const stopAgain = handle.subscribe(() => {});
		await vi.waitFor(() => expect(handle.getSnapshot().error).toBe(offline));
		key.resolve(KEY);
		await vi.waitFor(() => expect(handle.getSnapshot().value).toEqual(books()));
		expect(handle.getSnapshot()).toMatchObject({ status: 'ready', error: offline });
		expect(transport).toHaveBeenCalledTimes(2);
		stopAgain();
		await store.dispose();
	});

	it('honors a forget requested synchronously by the cancelled transport', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await before.prefetch(shelf, undefined);
		await before.dispose();
		const reading = Promise.withResolvers<void>();
		const releaseRead = Promise.withResolvers<void>();
		const writing = Promise.withResolvers<void>();
		const releaseWrite = Promise.withResolvers<void>();
		const delayed: PersistentStorage = {
			...storage,
			async get(partition, key) {
				if (partition !== key) {
					reading.resolve();
					await releaseRead.promise;
				}
				return storage.get(partition, key);
			},
			async commit(partition, puts, removals) {
				if (puts.length > 0) {
					writing.resolve();
					await releaseWrite.promise;
				}
				return storage.commit(partition, puts, removals);
			},
		};
		const offline = new Error('offline');
		const contract = read({
			name: shelf.name,
			output: shelf.output,
			cancel: true,
			restore: 'concurrent',
		});
		let store!: ReturnType<typeof createDataStore>;
		let forgotten: Promise<void> | undefined;
		let calls = 0;
		const transport = vi.fn<Transport>((_request, signal) =>
			++calls === 1
				? new Promise((_resolve, reject) =>
						signal.addEventListener('abort', () => {
							forgotten = store.forget(contract, undefined);
							reject(signal.reason);
						}),
					)
				: Promise.reject(offline),
		);
		store = createDataStore({ transport, persist: cache(delayed, 'ada') });
		await store.publish(count, undefined, 42);
		await writing.promise;
		const handle = store.read(contract);
		const stop = handle.subscribe(() => {});
		await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
		await reading.promise;
		stop();
		expect(forgotten).toBeDefined();
		const stopAgain = handle.subscribe(() => {});
		await vi.waitFor(() => expect(handle.getSnapshot().error).toBe(offline));
		releaseRead.resolve();
		await saved();
		expect(handle.getSnapshot().value).toBeUndefined();
		releaseWrite.resolve();
		await forgotten;
		stopAgain();
		await store.dispose();
	});

	it('does not let a corrupt restore delete a newer persisted live value', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await before.prefetch(shelf, undefined);
		await before.dispose();
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const live = Promise.withResolvers<DataReply>();
		const delayed = {
			...storage,
			async get(partition: string, key: string) {
				if (partition !== key) {
					reading.resolve();
					await release.promise;
					return 'corrupt';
				}
				return storage.get(partition, key);
			},
		};
		const contract = read({ name: shelf.name, output: shelf.output, restore: 'concurrent' });
		const store = createDataStore({
			transport: () => live.promise,
			persist: cache(delayed, 'ada'),
		});
		const handle = store.read(contract);
		const stop = handle.subscribe(() => {});
		await reading.promise;
		live.resolve({ ok: true, value: [] });
		await vi.waitFor(() => expect(handle.getSnapshot().value).toEqual([]));
		await saved();
		release.resolve();
		await saved();
		stop();
		await store.dispose();
		const reopened = createDataStore({
			transport: () => Promise.reject(new Error('offline')),
			persist: cache(storage, 'ada'),
		});
		expect((await value<Book[]>(reopened, shelf)).value).toEqual([]);
		await reopened.dispose();
	});

	it('keeps a confirmed read on an immediate dispose and reopen', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await before.prefetch(shelf, undefined);
		await before.publish(shelf, undefined, books());
		await before.dispose();
		const offline: Transport = () => Promise.reject(new Error('unsaved value'));
		const after = createDataStore({ transport: offline, persist: cache(storage, 'ada') });
		expect((await value<Book[]>(after, shelf)).value).toHaveLength(3);
	});

	it('keeps every confirmed read when disposal interrupts an encrypted save', async () => {
		const storage = memoryStorage();
		const second = read({
			name: 'second',
			output: schema<number>((v) => typeof v === 'number'),
			fresh: 60_000,
		});
		const later = read({ name: 'later', output: second.output, fresh: 60_000 });
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada', { budget: 4096 }),
		});
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
		vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(async (...args) => {
			entered.resolve();
			await release.promise;
			return encrypt(...args);
		});
		await Promise.all([
			before.publish(shelf, undefined, books()),
			before.publish(second, undefined, 7),
		]);
		await entered.promise;
		await before.publish(later, undefined, 11);
		const disposed = before.dispose();
		release.resolve();
		await disposed;
		const offline: Transport = () => Promise.reject(new Error('confirmed read was not saved'));
		const after = createDataStore({ transport: offline, persist: cache(storage, 'ada') });
		expect((await value<Book[]>(after, shelf)).value).toHaveLength(3);
		expect((await value<number>(after, second)).value).toBe(7);
		expect((await value<number>(after, later)).value).toBe(11);
	});

	it('leaves an older cache entry alone when a disposed read does not persist', async () => {
		const storage = memoryStorage();
		const first = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await value<Book[]>(first, shelf);
		await first.dispose();
		const privateShelf = read({ name: 'shelf', output: bookList, persist: false, fresh: 60_000 });
		const second = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await saved();
		await second.publish(privateShelf, undefined, []);
		await second.dispose();
		const offline: Transport = () => Promise.reject(new Error('cache entry was deleted'));
		const after = createDataStore({ transport: offline, persist: cache(storage, 'ada') });
		expect((await value<Book[]>(after, shelf)).value).toHaveLength(3);
	});

	it('disposes one store without erasing another window’s saved account cache', async () => {
		const storage = memoryStorage();
		const first = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		const second = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		const shown = await value<Book[]>(second, shelf);
		await saved();
		await first.dispose();
		expect(first.retired).toBe(true);
		const offline: Transport = () => Promise.reject(new Error('cache was erased'));
		const restarted = createDataStore({ transport: offline, persist: cache(storage, 'ada') });
		expect((await value<Book[]>(restarted, shelf)).value).toEqual(shown.value);

		// An actual account retirement still erases the partition.
		await second.retire();
		const next = server(books());
		await value<Book[]>(
			createDataStore({ transport: next.transport, persist: cache(storage, 'ada') }),
			shelf,
		);
		expect(next.log).toEqual(['read shelf']);
	});

	it('does not wait for device quota hints when the persistence budget is fixed', async () => {
		const estimate = vi.fn(() => new Promise(() => {}));
		vi.stubGlobal('navigator', { storage: { estimate } });
		const remote = server(books());
		const store = createDataStore({
			transport: remote.transport,
			persist: cache(memoryStorage(), 'ada', { budget: 4096 }),
		});
		const handle = store.read(shelf);
		const stop = handle.subscribe(() => {});
		await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('ready'), { timeout: 250 });
		expect(estimate).not.toHaveBeenCalled();
		stop();
		vi.unstubAllGlobals();
	});

	it('starts a fresh value from storage without loading it again', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const before = createDataStore({
			transport: first.transport,
			persist: cache(storage, 'ada'),
		});
		const loaded = await value<Book[]>(before, shelf);
		await saved();

		const second = server(books());
		const after = createDataStore({
			transport: second.transport,
			persist: cache(storage, 'ada'),
		});
		const restored = await value<Book[]>(after, shelf);
		expect(restored.value).toEqual(loaded.value);
		await saved();
		expect(second.log).toEqual([]);
	});

	it.each([
		[
			'plain data',
			() => ({ list: [{ id: 'a', n: 1.5, ok: true, none: null }], text: 'Ćwiczenia ✓' }),
		],
		['a Date', () => ({ at: new Date('2026-11-26T10:00:00Z') })],
		['an undefined property', () => ({ id: 'a', note: undefined })],
		['-0', () => ({ zero: -0 })],
		['NaN', () => ({ nan: NaN })],
		[
			'one object reached twice',
			() => {
				const shared = { id: 'a' };
				return { first: shared, second: shared };
			},
		],
		['a Map', () => ({ map: new Map([['a', 1]]) })],
		['a list with a hole', () => ({ list: [1, , 3] })],
	])('restores a saved value holding %s exactly as it was', async (_, make) => {
		const anything = read({ name: 'anything', output: schema<any>(() => true) });
		const storage = memoryStorage();
		const before = createDataStore({
			transport: async () => ({ ok: true, value: make() }),
			persist: cache(storage, 'ada'),
		});
		const loaded = await value<any>(before, anything);
		await saved();
		loaded.stop();
		await before.dispose();

		const offline = createDataStore({
			transport: () => new Promise(() => {}),
			persist: cache(storage, 'ada'),
		});
		const restored = await value<any>(offline, anything);
		const expected = make();
		expect(restored.value).toStrictEqual(expected);
		if ('second' in expected) expect(restored.value.second).toBe(restored.value.first);
		if ('zero' in expected) expect(Object.is(restored.value.zero, -0)).toBe(true);
		if ('note' in expected) expect('note' in restored.value).toBe(true);
		restored.stop();
		await offline.dispose();
	});

	it.each([
		[false, false],
		[false, true],
		[true, false],
		[true, true],
	])(
		'restores a large value exactly, saved with native base64 %s and restored with it %s',
		async (savedNative, restoredNative) => {
			// Uint8Array.prototype.toBase64 and Uint8Array.fromBase64, which Node 24 lacks.
			const codecs = (on: boolean) => {
				if (on) {
					Object.assign(Uint8Array, {
						fromBase64: (text: string) => new Uint8Array(Buffer.from(text, 'base64')),
					});
					Object.assign(Uint8Array.prototype, {
						toBase64(this: Uint8Array) {
							return Buffer.from(this.buffer, this.byteOffset, this.byteLength).toString('base64');
						},
					});
				} else {
					delete (Uint8Array as any).fromBase64;
					delete (Uint8Array.prototype as any).toBase64;
				}
			};
			// Enough books that the saved text spans many encoding chunks, in titles beyond Latin-1.
			const many = Array.from({ length: 2_000 }, (_, i) => ({
				id: `b${i}`,
				title: `Ćwiczenia ${i} — 読書 ✓`,
				read: false,
			}));
			const storage = memoryStorage();
			try {
				codecs(savedNative);
				const before = createDataStore({
					transport: server(many).transport,
					persist: cache(storage, 'ada'),
				});
				const loaded = await value<Book[]>(before, shelf);
				expect(loaded.value).toHaveLength(many.length);
				await saved();
				await before.dispose();

				codecs(restoredNative);
				const offline = createDataStore({
					transport: () => new Promise(() => {}),
					persist: cache(storage, 'ada'),
				});
				const restored = await value<Book[]>(offline, shelf);
				expect(restored.value).toEqual(loaded.value);
				restored.stop();
				await offline.dispose();
			} finally {
				codecs(false);
			}
		},
	);

	describe('waiting for quiet before saving', () => {
		/** Storage that counts the values it was given to keep. */
		function counted() {
			const storage = memoryStorage();
			let values = 0;
			let wake = () => {};
			return {
				values: () => values,
				/** Resolves once storage has kept the next value, however long encrypting it takes. */
				kept: () => new Promise<void>((resolve) => (wake = resolve)),
				storage: {
					...storage,
					async commit(partition, put, remove) {
						const given = put.filter((item) => item.value !== undefined).length;
						values += given;
						await storage.commit(partition, put, remove);
						if (given > 0) wake();
					},
				} satisfies PersistentStorage,
			};
		}
		/**
		 * Holds the store's host tasks and fakes its timers, so a test runs them in
		 * the order a page might. The test clock always runs a task posted before a
		 * timer falls due first, which a busy page does not.
		 */
		function hold() {
			const tasks: Array<() => void> = [];
			vi.stubGlobal('scheduler', { postTask: (task: () => void) => void tasks.push(task) });
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			return {
				timers: (ms: number) => void vi.advanceTimersByTime(ms),
				tasks() {
					for (const task of tasks.splice(0)) task();
				},
				/** Back to the host's own timers and tasks. */
				end() {
					vi.useRealTimers();
					vi.unstubAllGlobals();
				},
			};
		}
		/** A store over `storage` whose `count` read answers 1, 2, 3… */
		function counting(storage: PersistentStorage, options: object) {
			let next = 0;
			return createDataStore({
				transport: async () => ({ ok: true, value: ++next }),
				persist: cache(storage, 'ada', options),
			});
		}
		const restored = async (storage: PersistentStorage) => {
			const offline = createDataStore({
				transport: () => new Promise(() => {}),
				persist: cache(storage, 'ada'),
			});
			const shown = await value<number>(offline, count);
			shown.stop();
			await offline.dispose();
			return shown.value;
		};

		it('saves a burst of values once, after they stop changing', async () => {
			const { storage, values } = counted();
			const store = counting(storage, { delay: 50 });
			const shown = await value<number>(store, count);
			await vi.waitFor(() => expect(values()).toBe(1), { timeout: 1_000 });
			// Four new values, each well within 50 ms of the last.
			for (let i = 0; i < 4; i++) await shown.handle.refresh();
			expect(shown.handle.getSnapshot().value).toBe(5);
			await vi.waitFor(() => expect(values()).toBe(2), { timeout: 1_000 });
			await new Promise((resolve) => setTimeout(resolve, 100));
			expect(values()).toBe(2);
			expect(await restored(storage)).toBe(5);
			shown.stop();
			await store.dispose();
		});

		it('saves values that keep changing within ten quiet windows of the first', async () => {
			const clock = installTestClock();
			try {
				const { storage, values, kept } = counted();
				const store = counting(storage, { delay: 30 });
				const first = kept();
				const shown = await value<number>(store, count);
				await clock.advance(30);
				await first;
				const capped = kept();
				// A new value every 20 ms never leaves 30 ms of quiet.
				for (let next = 0; next < 15; next++) {
					await shown.handle.refresh();
					await clock.advance(20);
				}
				// Saved by the cap, 300 ms after the first change, with the value shown then.
				await capped;
				expect(values()).toBe(2);
				expect(await restored(storage)).toBe(16);
				shown.stop();
				await store.dispose();
			} finally {
				clock.uninstall();
			}
		});

		it.each([
			{ before: 'the quiet ends, instead of removing it', busy: false },
			// A busy page runs the expired keep timer before the task that collects the change.
			{ before: 'the host task that collects it', busy: true },
		])('saves a value whose read is let go before $before', async ({ busy }) => {
			const page = hold();
			const { storage, values, kept } = counted();
			const store = counting(storage, { delay: 100 });
			// Prefetched and unobserved, the read is kept for 10 ms, well inside the wait.
			await store.prefetch({ ...count, keep: 10 }, undefined);
			const saving = kept();
			if (busy) page.timers(10);
			page.tasks();
			page.timers(busy ? 90 : 100);
			page.tasks();
			await saving;
			expect(values()).toBe(1);
			page.end();
			expect(await restored(storage)).toBe(1);
			await store.dispose();
		});

		const tagged = { ...count, keep: 10, fresh: 60_000, tags: ['books'] };
		async function expectSaved(storage: PersistentStorage, value: number, stale = true) {
			const next = counting(storage, {});
			const handle = next.read(tagged, undefined);
			const stop = handle.subscribe(() => {}, { fetch: false });
			await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(value));
			expect(handle.getSnapshot().stale).toBe(stale);
			stop();
			await next.dispose();
		}

		it.each(['flush', 'dispose'])('keeps an evicted value stale across %s', async (finish) => {
			const page = hold();
			const { storage, kept } = counted();
			const store = counting(storage, { delay: 100 });

			await store.prefetch(tagged, undefined);
			page.timers(10);
			store.invalidate(['books']);
			if (finish === 'flush') {
				const saving = kept();
				page.timers(90);
				page.tasks();
				await saving;
			}
			await store.dispose();
			page.end();

			await expectSaved(storage, 1);
		});

		/** Holds the next value a store encrypts to save, once it has `started`, until `finish`. */
		function holdEncryption() {
			const started = Promise.withResolvers<void>();
			const finished = Promise.withResolvers<void>();
			const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
			vi.spyOn(crypto.subtle, 'encrypt').mockImplementationOnce(async (...args) => {
				started.resolve();
				await finished.promise;
				return encrypt(...args);
			});
			return { started: started.promise, finish: () => finished.resolve() };
		}

		it.each([
			{ save: 'waits for quiet', stale: false },
			{ save: 'waits for quiet', stale: true },
			{ save: 'is being encrypted', stale: false },
			{ save: 'is being encrypted', stale: true },
		])(
			'restores an evicted value, not the older saved one, while its save $save (stale: $stale)',
			async ({ save, stale }) => {
				const page = hold();
				const storage = memoryStorage();
				const before = counting(storage, {});
				await before.prefetch(tagged, undefined);
				await before.dispose();
				const store = counting(storage, { delay: 100 });
				await store.publish(tagged, undefined, 2);
				page.tasks();
				page.timers(10);
				const encryption = holdEncryption();
				if (save === 'is being encrypted') {
					page.timers(90);
					page.tasks();
					await encryption.started;
				}
				if (stale) store.invalidate(['books']);
				page.end();
				const handle = store.read(tagged, undefined);
				const stop = handle.subscribe(() => {}, { fetch: false });
				await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('ready'));
				expect(handle.getSnapshot()).toMatchObject({ value: 2, stale });
				stop();
				encryption.finish();
				await store.dispose();
				await expectSaved(storage, 2, stale);
			},
		);

		it('does not read back a value erased while its save is being encrypted', async () => {
			const page = hold();
			const store = counting(memoryStorage(), { delay: 0 });
			await store.publish(tagged, undefined, 7);
			const encryption = holdEncryption();
			page.tasks();
			await encryption.started;
			const erased = store.forget(tagged, undefined);
			page.timers(10);
			await store.prefetch(tagged, undefined);
			expect(store.read(tagged, undefined).getSnapshot().value).toBe(1);
			encryption.finish();
			await erased;
			page.end();
			await store.dispose();
		});

		it.each(['waits for quiet', 'is being encrypted'])(
			'does not restore a value a feed replaced while its save %s',
			async (save) => {
				const page = hold();
				const store = counting(memoryStorage(), { delay: 100 });
				await store.publish(tagged, undefined, 7);
				page.tasks();
				page.timers(10);
				const encryption = holdEncryption();
				if (save === 'is being encrypted') {
					page.timers(90);
					page.tasks();
					await encryption.started;
				}
				receive(store, [{ read: tagged, value: 8 }]);
				await store.prefetch(tagged, undefined);
				expect(store.read(tagged, undefined).getSnapshot().value).toBe(1);
				encryption.finish();
				page.end();
				await store.dispose();
			},
		);

		it('does not save a value a feed replaced while it was being encrypted', async () => {
			const page = hold();
			const storage = memoryStorage();
			const store = counting(storage, { delay: 0 });
			await store.publish(tagged, undefined, 7);
			const encryption = holdEncryption();
			page.tasks();
			await encryption.started;
			page.timers(10);
			receive(store, [{ read: tagged, value: 8 }]);
			await new Promise((done) => setImmediate(done));
			encryption.finish();
			page.end();
			await store.dispose();
			const next = counting(storage, {});
			const handle = next.read(tagged, undefined);
			const shown: unknown[] = [];
			const stop = handle.subscribe(() => shown.push(handle.getSnapshot().value));
			await vi.waitFor(() => expect(shown).toContain(1));
			expect(shown).not.toContain(7);
			stop();
			await next.dispose();
		});

		it('does not restore an evicted value waiting to be saved into another version of its read', async () => {
			const page = hold();
			const store = counting(memoryStorage(), { delay: 100 });
			await store.publish(tagged, undefined, 7);
			page.tasks();
			page.timers(10);
			const next = { ...tagged, version: '2' };
			await store.prefetch(next, undefined);
			expect(store.read(next, undefined).getSnapshot().value).toBe(1);
			page.end();
			await store.dispose();
		});

		it('restores a saved value while another version of its read waits to be saved', async () => {
			const page = hold();
			const storage = memoryStorage();
			const next = { ...tagged, version: '2' };
			const before = counting(storage, {});
			await before.prefetch(next, undefined);
			await before.read(next, undefined).refresh();
			await before.dispose();
			const store = counting(storage, { delay: 100 });
			await store.publish(tagged, undefined, 7);
			page.tasks();
			page.timers(10);
			await store.prefetch(next, undefined);
			// A new request would answer 1.
			expect(store.read(next, undefined).getSnapshot().value).toBe(2);
			page.end();
			await store.dispose();
		});

		it.each(['erased', 'replaced by a feed'])(
			'keeps a value another tab saves after this one was %s',
			async (change) => {
				const page = hold();
				const tasks: Array<() => void> = [];
				vi.stubGlobal('scheduler', { postTask: (task: () => void) => void tasks.push(task) });
				const persist = cache(memoryStorage(), 'ada', { delay: 100 });
				let loads = 0;
				const owner = createDataOwner({
					transport: async () => ({ ok: true, value: ++loads }),
					persist: () => persist,
				});
				const other = { ...count, name: 'other' };
				const ports: MessagePort[] = [];
				const [store, second, third] = [0, 1, 2].map(() => {
					const channel = new MessageChannel();
					ports.push(channel.port1);
					owner.connect(channel.port1);
					return createReplica(channel.port2, { persist, contracts: [tagged, other] });
				});
				await store!.publish(tagged, undefined, 7);
				await store!.prefetch(other, undefined);
				page.timers(10);
				if (change === 'erased') await store!.forget(tagged, undefined);
				else receive(store!, [{ read: tagged, value: 8 }]);
				// This tab's save task is still waiting when the other tab's runs.
				const waiting = tasks.splice(0);
				await second!.prefetch(tagged, undefined);
				const saved = second!.read(tagged, undefined).getSnapshot().value;
				await second!.prefetch(other, undefined);
				// Each erase is a round trip, so the owner has that tab's save.
				for (const task of tasks.splice(0)) task();
				await second!.forget(other, undefined);
				for (const task of waiting) task();
				await store!.forget(other, undefined);
				page.timers(10);
				await third!.prefetch(tagged, undefined);
				expect(third!.read(tagged, undefined).getSnapshot().value).toBe(saved);
				page.end();
				await Promise.all([store, second, third].map((tab) => tab!.dispose()));
				for (const port of ports) port.close();
			},
		);

		it.each(['saved a newer value', 'erased the read'])(
			'does not restore a value its replica has yet to save once another tab %s',
			async (change) => {
				const page = hold();
				const tasks: Array<() => void> = [];
				vi.stubGlobal('scheduler', { postTask: (task: () => void) => void tasks.push(task) });
				const persist = cache(memoryStorage(), 'ada');
				let loads = 0;
				const owner = createDataOwner({
					transport: async () => ({ ok: true, value: ++loads }),
					persist: () => persist,
				});
				const other = { ...count, name: 'other' };
				const ports: MessagePort[] = [];
				const [store, second] = [0, 1].map(() => {
					const channel = new MessageChannel();
					ports.push(channel.port1);
					owner.connect(channel.port1);
					return createReplica(channel.port2, { persist, contracts: [tagged, other] });
				});
				await store!.prefetch(tagged, undefined);
				page.timers(10);
				// This tab's save task is still waiting when the other tab changes the read.
				const waiting = tasks.splice(0);
				if (change === 'erased the read') await second!.forget(tagged, undefined);
				else {
					await second!.prefetch(tagged, undefined);
					expect(second!.read(tagged, undefined).getSnapshot().value).toBe(2);
					// Each erase is a round trip: the owner has the save, then it is stored.
					for (const task of tasks.splice(0)) task();
					await second!.forget(other, undefined);
					for (const task of tasks.splice(0)) task();
					await second!.forget(other, undefined);
				}
				await store!.prefetch(tagged, undefined);
				expect(store!.read(tagged, undefined).getSnapshot().value).toBe(2);
				expect(loads).toBe(2);
				for (const task of waiting) task();
				page.end();
				await Promise.all([store, second].map((tab) => tab!.dispose()));
				for (const port of ports) port.close();
			},
		);

		it.each(['store', 'replica'])(
			'does not restore a saved value a feed replaced while a %s waits to save the new one for another version',
			async (holder) => {
				const page = hold();
				const storage = memoryStorage();
				const persist = cache(storage, 'ada', { delay: 100 });
				const next = { ...tagged, version: '2' };
				const before = counting(storage, {});
				await before.prefetch(next, undefined);
				await before.publish(next, undefined, 7);
				await before.dispose();
				const channel = new MessageChannel();
				const owner = createDataOwner({
					transport: server(books()).transport,
					persist: () => persist,
				});
				owner.connect(channel.port1);
				const store =
					holder === 'replica'
						? createReplica(channel.port2, { persist, contracts: [tagged, secret] })
						: createDataStore({ transport: server(books()).transport, persist });
				await store.publish(tagged, undefined, 8);
				await store.prefetch(secret, undefined);
				if (holder === 'store') page.tasks();
				page.timers(10);
				receive(store, [{ read: next, value: 8 }]);
				await store.prefetch(next, undefined);
				expect(store.read(next, undefined).getSnapshot().value).toBe(3);
				page.end();
				await store.dispose();
				channel.port1.close();
			},
		);

		it.each(['waits for quiet', 'is being encrypted', 'waits in its replica'])(
			'saves an evicted value a feed sends again while its save %s',
			async (save) => {
				const page = hold();
				const storage = memoryStorage();
				const persist = cache(storage, 'ada', { delay: 100 });
				const channel = new MessageChannel();
				const owner = createDataOwner({
					transport: server(books()).transport,
					persist: () => persist,
				});
				owner.connect(channel.port1);
				const store =
					save === 'waits in its replica'
						? createReplica(channel.port2, { persist, contracts: [tagged, secret] })
						: counting(storage, { delay: 100 });
				await store.publish(tagged, undefined, 8);
				if (save === 'waits in its replica') await store.prefetch(secret, undefined);
				else page.tasks();
				page.timers(10);
				const encryption = holdEncryption();
				if (save === 'is being encrypted') {
					page.timers(90);
					page.tasks();
					await encryption.started;
				}
				receive(store, [{ read: tagged, value: 8 }]);
				encryption.finish();
				page.tasks();
				// Each erase waits until a shared owner has the save, then until it is stored.
				await store.forget(secret, undefined);
				page.timers(100);
				page.tasks();
				await store.forget(secret, undefined);
				page.end();
				await store.dispose();
				channel.port1.close();
				await expectSaved(storage, 8, false);
			},
		);

		it('takes a feed value its owner cannot be sent, for a read that is never saved', async () => {
			const unhandled = vi.fn();
			process.on('unhandledRejection', unhandled);
			const persist = cache(memoryStorage(), 'ada');
			const channel = new MessageChannel();
			const owner = createDataOwner({
				transport: server(books()).transport,
				persist: () => persist,
			});
			owner.connect(channel.port1);
			const store = createReplica(channel.port2, { persist, contracts: [tagged, secret] });
			await store.prefetch(tagged, undefined);
			receive(store, [{ read: secret, value: (() => {}) as never }]);
			await store.forget(tagged, undefined);
			await new Promise((done) => setImmediate(done));
			process.off('unhandledRejection', unhandled);
			expect(unhandled).not.toHaveBeenCalled();
			await store.dispose();
			channel.port1.close();
		});

		it.each([
			{ tabs: 'both tabs heard', value: 8, requests: 1 },
			{ tabs: 'only the tab without the read heard', value: 7, requests: 2 },
		])(
			'saves a value waiting in a shared owner only if it is the one a feed sent ($tabs)',
			async ({ value, requests }) => {
				const page = hold();
				const persist = cache(memoryStorage(), 'ada', { delay: 100 });
				let loads = 0;
				const owner = createDataOwner({
					transport: async ({ name }) => ({ ok: true, value: name === 'count' ? ++loads : 0 }),
					persist: () => persist,
				});
				const other = { ...count, name: 'other' };
				const ports: MessagePort[] = [];
				const [store, second, third] = [0, 1, 2].map(() => {
					const channel = new MessageChannel();
					ports.push(channel.port1);
					owner.connect(channel.port1);
					return createReplica(channel.port2, { persist, contracts: [tagged, other] });
				});
				await second!.prefetch(tagged, undefined);
				await store!.prefetch(other, undefined);
				receive(second!, [{ read: tagged, value }]);
				page.tasks();
				// Each erase is a round trip, so the owner has that tab's save, then the other's discard.
				await second!.forget(other, undefined);
				receive(store!, [{ read: tagged, value: 8 }]);
				await store!.forget(other, undefined);
				page.timers(100);
				page.tasks();
				// An erase also waits for the owner's save.
				await third!.forget(other, undefined);
				await third!.prefetch(tagged, undefined);
				expect(third!.read(tagged, undefined).getSnapshot().value).toBe(value === 8 ? 8 : 2);
				expect(loads).toBe(requests);
				page.end();
				await Promise.all([store, second, third].map((tab) => tab!.dispose()));
				for (const port of ports) port.close();
			},
		);

		it.each([
			['storage had none', false],
			['it looked in storage', false],
			['it looked in storage', true],
			['storage answered', true],
		] as const)(
			'saves an earlier reply as stale after another tab refreshed the read once %s (saved copy: %s)',
			async (when, copy) => {
				const storage = memoryStorage();
				const persist = cache(storage, 'ada');
				if (copy) {
					const before = createDataStore({
						transport: async () => ({ ok: true, value: 6 }),
						persist,
					});
					await before.prefetch(tagged, undefined);
					await before.dispose();
				}
				const replies: ReturnType<typeof Promise.withResolvers<DataReply>>[] = [];
				const owner = createDataOwner({
					transport: () => {
						const reply = Promise.withResolvers<DataReply>();
						replies.push(reply);
						return reply.promise;
					},
					persist: () => persist,
				});
				const ports: MessagePort[] = [];
				const [first, second] = [0, 1].map(() => {
					const channel = new MessageChannel();
					ports.push(channel.port1);
					owner.connect(channel.port1);
					return createReplica(channel.port2, { persist, contracts: [tagged] });
				});
				const reload = { ...tagged, fresh: 0 };
				const stops = [first!.read(reload).subscribe(() => {})];
				await vi.waitFor(() => expect(replies).toHaveLength(1));
				await saved();
				const answered = Promise.withResolvers<void>();
				if (when === 'storage answered') {
					const { get } = storage;
					vi.spyOn(storage, 'get').mockImplementation(async (...args) => {
						await answered.promise;
						return get.apply(storage, args);
					});
				}
				if (when !== 'it looked in storage') stops.push(second!.read(reload).subscribe(() => {}));
				if (when === 'storage had none') await saved();
				const refreshed = second!.read(reload).refresh();
				await vi.waitFor(() => expect(replies).toHaveLength(2));
				answered.resolve();
				await saved();
				replies[1]!.reject(new Error('offline'));
				await refreshed;
				await saved();
				replies[0]!.resolve({ ok: true, value: 7 });
				await vi.waitFor(() => expect(first!.read(reload).getSnapshot().value).toBe(7));
				await saved();
				for (const stop of stops) stop();
				await Promise.all([first!.dispose(), second!.dispose()]);
				await saved();
				for (const port of ports) port.close();

				const after = createDataStore({ transport: () => new Promise(() => {}), persist });
				after.read(tagged).subscribe(() => {});
				await vi.waitFor(() =>
					expect(after.read(tagged).getSnapshot()).toMatchObject({ value: 7, stale: true }),
				);
				await after.dispose();
			},
		);

		it.each(['erased', 'replaced by a feed'])(
			'does not restore a value %s before its replica sends the save',
			async (change) => {
				const page = hold();
				const persist = cache(memoryStorage(), 'ada', { delay: 100 });
				const channel = new MessageChannel();
				const owner = createDataOwner({
					transport: server(books()).transport,
					persist: () => persist,
				});
				owner.connect(channel.port1);
				const store = createReplica(channel.port2, { persist, contracts: [tagged, secret] });
				await store.publish(tagged, undefined, 7);
				await store.prefetch(secret, undefined);
				page.timers(10);
				if (change === 'erased') await store.forget(tagged, undefined);
				else receive(store, [{ read: tagged, value: 8 }]);
				await store.prefetch(tagged, undefined).catch(() => {});
				expect(store.read(tagged, undefined).getSnapshot().value).not.toBe(7);
				page.end();
				await store.dispose();
				channel.port1.close();
			},
		);

		it.each(['replica', 'local replica', 'owner'])(
			'restores an evicted replica value, not the older saved one, while the %s holds its save',
			async (queue) => {
				const page = hold();
				const storage = memoryStorage();
				const persist = cache(storage, 'ada', { delay: 100 });
				const before = counting(storage, {});
				await before.prefetch(tagged, undefined);
				await before.dispose();
				const channel = queue === 'local replica' ? null : new MessageChannel();
				const owner = createDataOwner({
					transport: server(books()).transport,
					persist: () => persist,
				});
				if (channel) owner.connect(channel.port1);
				const store = createReplica(channel?.port2 ?? null, {
					fallbackOwner: () => owner,
					persist,
					contracts: [tagged, secret],
				});
				await store.publish(tagged, undefined, 2);
				// A round trip: the replica posts its save task only once the owner has admitted it.
				await store.prefetch(secret, undefined);
				if (queue === 'owner') page.tasks();
				page.timers(10);
				await store.prefetch(tagged, undefined);
				expect(store.read(tagged, undefined).getSnapshot().value).toBe(2);
				page.end();
				await store.dispose();
				channel?.port1.close();
			},
		);

		it.each(['local', 'replica', 'owner'])(
			'keeps an evicted replica read stale when the %s save is delayed',
			async (queue) => {
				const page = hold();
				const { storage, kept } = counted();
				const persist = cache(storage, 'ada', { delay: 100 });
				const remote = server(books());
				const channel = queue === 'local' ? null : new MessageChannel();
				const owner = createDataOwner({ transport: remote.transport, persist: () => persist });
				if (channel) owner.connect(channel.port1);
				const store = createReplica(channel?.port2 ?? null, {
					fallbackOwner: () => owner,
					persist,
					contracts: [tagged, secret],
				});
				await store.prefetch(tagged, undefined);
				const saving = kept();
				if (queue !== 'replica') page.tasks();
				if (queue === 'local') page.tasks();
				page.timers(10);
				store.invalidate(['books']);
				if (queue === 'replica') {
					await Promise.resolve();
					page.tasks();
				}
				if (channel) {
					// A round trip lets the owner receive the mark while its save task waits.
					await store.prefetch(secret, undefined);
					page.tasks();
				}
				await store.dispose();
				page.end();
				await saving;
				channel?.port1.close();

				await expectSaved(storage, 3);
			},
		);

		it.each([
			{ read: 'before', save: 'after' },
			{ read: 'after', save: 'after' },
			{ read: 'after', save: 'before' },
		])(
			'orders a read started $read a peer change and saved $save its notice',
			async ({ read, save }) => {
				const page = hold();
				vi.spyOn(Date, 'now').mockReturnValue(Date.now());
				const storage = memoryStorage();
				const persist = cache(storage, 'ada');
				const { arrived, validate, changes, listener } = delayedChange('books');
				const owner = createDataOwner({
					transport: server(books()).transport,
					listen: listener,
					persist: () => persist,
				});
				const connect = ({ port1, port2 }: MessageChannel) => {
					owner.connect(port1);
					return createReplica(port2, { persist, contracts: [tagged, secret, changes] });
				};
				const a = new MessageChannel();
				const b = new MessageChannel();
				const reader = connect(a);
				const peer = connect(b);
				if (read === 'after') {
					stops.push(listen(peer, changes).subscribe(() => {}));
					await arrived.promise;
				}
				await reader.prefetch(tagged, undefined);
				page.timers(10);
				if (save === 'before') {
					page.tasks();
					await reader.prefetch(secret, undefined);
				}
				if (read === 'before') peer.invalidate(['books']);
				else validate.resolve({ value: 3 });
				// Round trips let the owner receive each message while save tasks are held.
				await peer.prefetch(secret, undefined);
				await reader.dispose();
				await peer.dispose();
				page.end();
				page.tasks();
				await vi.waitFor(() => expect(listPartitions(storage)).toHaveLength(2));
				a.port1.close();
				b.port1.close();
				await expectSaved(storage, 3, read === 'before');
			},
		);

		it('keeps and saves a prefetched value whose storage answers after its keep time', async () => {
			const page = hold();
			const { storage, values, kept } = counted();
			let open!: () => void;
			const opened = new Promise<void>((resolve) => (open = resolve));
			// Storage still opening when the keep time passes, as IndexedDB can be on a cold start.
			const slow = { ...storage, index: (name: string) => opened.then(() => storage.index(name)) };
			const store = counting(slow, { delay: 100 });
			const contract = { ...count, keep: 10 };
			const loading = store.prefetch(contract, undefined);
			page.timers(10);
			open();
			await loading;
			// Retention starts once the value lands, so the store still holds it…
			expect(store.read(contract, undefined).getSnapshot()).toMatchObject({
				status: 'ready',
				value: 1,
			});
			// …and saves it, rather than a deletion, once the quiet ends.
			const saving = kept();
			page.tasks();
			page.timers(100);
			page.tasks();
			await saving;
			expect(values()).toBe(1);
			page.end();
			expect(await restored(storage)).toBe(1);
			await store.dispose();
		});

		it('keeps and saves a published value whose validation ends after its keep time', async () => {
			const page = hold();
			const { storage, kept } = counted();
			const store = counting(storage, { delay: 100 });
			const contract = { ...count, keep: 10 };
			await store.prefetch(contract, undefined);
			let validated!: () => void;
			const validating = new Promise<void>((resolve) => (validated = resolve));
			const slow = read({
				name: 'count',
				output: {
					'~standard': {
						version: 1,
						vendor: 'test',
						validate: async (value: unknown) => (await validating, { value: value as number }),
					},
				},
			});
			const published = store.publish(slow, undefined, 7);
			page.timers(10);
			validated();
			await published;
			expect(store.read(contract, undefined).getSnapshot()).toMatchObject({
				status: 'ready',
				value: 7,
			});
			const saving = kept();
			page.tasks();
			page.timers(100);
			page.tasks();
			await saving;
			page.end();
			expect(await restored(storage)).toBe(7);
			await store.dispose();
		});

		it('saves a value at once while the page is hidden, where timers are held back', async () => {
			vi.stubGlobal('document', {
				visibilityState: 'hidden',
				addEventListener() {},
				removeEventListener() {},
			});
			const { storage, values } = counted();
			const store = counting(storage, { delay: 60_000 });
			const shown = await value<number>(store, count);
			await saved();
			expect(values()).toBe(1);
			shown.stop();
			await store.dispose();
		});

		it('saves the newer value when it changes again in the turn an immediate save is posted', async () => {
			const { storage, values } = counted();
			const store = counting(storage, { delay: 60_000 });
			const shown = await value<number>(store, count);
			// The first value is collected on the next host task and waits for quiet.
			await new Promise((resolve) => setTimeout(resolve, 5));
			// A stale mark posts a save at once; the value then changes before that save runs.
			store.invalidate(['unrelated']);
			await Promise.resolve();
			await Promise.resolve();
			store.publish(count, undefined, 7);
			await vi.waitFor(() => expect(values()).toBeGreaterThan(0), { timeout: 1_000 });
			await saved();
			expect(await restored(storage)).toBe(7);
			shown.stop();
			await store.dispose();
		});

		it('saves a value still waiting for quiet when the store is disposed', async () => {
			const { storage } = counted();
			const store = counting(storage, { delay: 60_000 });
			const shown = await value<number>(store, count);
			await shown.handle.refresh();
			shown.stop();
			await store.dispose();
			expect(await restored(storage)).toBe(2);
		});
	});

	it('shows a stale value from storage while it reloads', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		expect((await value<number>(before, count)).value).toBe(3);
		await saved();

		const changed = server([...books(), { id: 'd', title: 'Kelp', read: false }]);
		const release = changed.hold();
		const after = createDataStore({
			transport: changed.transport,
			persist: cache(storage, 'ada'),
		});
		const restored = await value<number>(after, count);
		// `count` is never fresh, so its saved value shows while it reloads.
		expect(restored.value).toBe(3);
		expect(restored.handle.getSnapshot()).toMatchObject({ stale: true, refreshing: true });
		release();
		await vi.waitFor(() => expect(restored.handle.getSnapshot().value).toBe(4));
		expect(changed.log).toEqual(['read count']);
	});

	it('saves confirmed values only, never a pending edit', async () => {
		const storage = memoryStorage();
		const remote = server(books());
		const before = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		const shown = await value<Book[]>(before, shelf);

		// The edit is still pending when the shelf reloads and is saved again, and when the page goes away.
		remote.hold('write');
		void before.write(setRead, { id: 'a', read: true }).catch(() => {});
		await shown.handle.refresh();
		expect(shown.handle.getSnapshot().value![0]!.read).toBe(true);
		await saved();

		const after = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		expect((await value<Book[]>(after, shelf)).value[0]!.read).toBe(false);
	});

	it('saves the reads a write reply carries back', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await value(before, shelf);
		await before.write(setRead, { id: 'a', read: true });
		await saved();

		const remote = server(books());
		const after = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		// The shelf is fresh, so the saved copy is all that shows: it must include the write.
		expect((await value<Book[]>(after, shelf)).value[0]!.read).toBe(true);
		expect(remote.log).toEqual([]);
	});

	it('keeps a stale mark across a restart, so the value reloads although it is fresh', async () => {
		const storage = memoryStorage();
		const tally = read({ name: 'count', output: count.output, tags: ['count'], fresh: 60_000 });
		const remote = server(books());
		const before = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		(await value(before, tally)).stop();
		await before.write(setRead, { id: 'a', read: true });
		await saved();

		const next = server(books());
		const after = createDataStore({ transport: next.transport, persist: cache(storage, 'ada') });
		await value(after, tally);
		await vi.waitFor(() => expect(next.log).toEqual(['read count']));
	});

	it('keeps accounts apart and forgets an account when its store is retired', async () => {
		const storage = memoryStorage();
		const ada = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await value(ada, shelf);
		await saved();

		const graceServer = server([{ id: 'z', title: 'Dune', read: false }]);
		const grace = createDataStore({
			transport: graceServer.transport,
			persist: cache(storage, 'grace'),
		});
		expect((await value<Book[]>(grace, shelf)).value.map((book) => book.title)).toEqual(['Dune']);
		expect(graceServer.log).toEqual(['read shelf']);

		ada.retire();
		await saved();
		const adaAgain = server(books());
		await value(
			createDataStore({ transport: adaAgain.transport, persist: cache(storage, 'ada') }),
			shelf,
		);
		expect(adaAgain.log).toEqual(['read shelf']);
		const graceAgain = server([]);
		await value(
			createDataStore({ transport: graceAgain.transport, persist: cache(storage, 'grace') }),
			shelf,
		);
		expect(graceAgain.log).toEqual([]);
	});

	it('leaves out reads marked persist: false, and discards values from another version', async () => {
		const storage = memoryStorage();
		const store = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await value(store, secret);
		await value(store, shelf);
		await saved();
		const remoteSecret = server(books());
		const restarted = createDataStore({
			transport: remoteSecret.transport,
			persist: cache(storage, 'ada'),
		});
		await value(restarted, secret);
		expect(remoteSecret.log).toEqual(['read secret']);

		const renamed = read({ name: 'shelf', output: bookList, version: '2' });
		const remote = server(books());
		const after = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		await value(after, renamed);
		expect(remote.log).toEqual(['read shelf']);
	});

	it('discards a saved value that no longer matches its schema', async () => {
		const storage = memoryStorage();
		const loose = read({ name: 'count', output: schema<unknown>(() => true) });
		const before = createDataStore({
			transport: async () => ({ ok: true, value: 'three' }),
			persist: cache(storage, 'ada'),
		});
		await value(before, loose);
		await saved();

		const remote = server(books());
		const release = remote.hold();
		const store = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		const handle = store.read(count, undefined);
		handle.subscribe(() => {});
		await saved();
		// Only the network can supply a value now.
		expect(handle.getSnapshot().status).toBe('pending');
		release();
		await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(3));
	});

	it("discards values saved under another shape of the read's output", async () => {
		const storage = memoryStorage();
		const described = (properties: object) =>
			read({
				name: 'shelf',
				fresh: 60_000,
				output: {
					'~standard': {
						...bookList['~standard'],
						jsonSchema: { output: () => ({ type: 'array', items: { properties } }) },
					},
				},
			});
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await value(before, described({ id: {}, title: {} }));
		await saved();

		const same = server(books());
		const unchanged = createDataStore({
			transport: same.transport,
			persist: cache(storage, 'ada'),
		});
		await value(unchanged, described({ id: {}, title: {} }));
		expect(same.log).toEqual([]);

		// A new field: the old values still validate, but were saved for another shape.
		const remote = server(books());
		const after = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		await value(after, described({ id: {}, title: {}, read: {} }));
		expect(remote.log).toEqual(['read shelf']);
	});

	it("encrypts what it saves, so another user's session can neither read nor list it", async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await value(before, shelf);
		await vi.waitFor(() => expect(listPartitions(storage)).toHaveLength(1));
		// Nothing the storage holds names the account, the read or a title.
		const index = await Promise.all(
			listPartitions(storage).map((name) => everything(storage, name)),
		);
		// These words can occur inside a random Base64 value.
		expect(index.join('')).not.toMatch(
			/(?<![A-Za-z0-9+/=])(?:ada|shelf|Kindred)(?![A-Za-z0-9+/=])/,
		);

		// Another user on the same browser, under the same account name, starts empty.
		const remote = server(books());
		const intruder = createDataStore({
			transport: remote.transport,
			persist: cache(storage, 'ada', { key: 'another session secret, also sixteen+' }),
		});
		await value(intruder, shelf);
		expect(remote.log).toEqual(['read shelf']);
	});

	it.each(['fresh', 'stale', 'overtaken'])(
		'seeds a paused read without waiting for its cache lookup (%s)',
		async (state) => {
			const total = read({ name: 'count', output: count.output, tags: ['count'], fresh: Infinity });
			const key = Promise.withResolvers<string>();
			const api = server(books());
			const rendering = createDataStore({ transport: api.transport });
			const client = createDataStore({
				transport: api.transport,
				persist: cache(memoryStorage(), 'ada', { key: () => key.promise }),
			});
			try {
				await rendering.prefetch(total, undefined);
				if (state === 'stale') rendering.invalidate(['count']);
				const handle = client.read(total);
				handle.subscribe(() => {}, { fetch: false });
				const accept = client.seedReceiver([handle]);
				api.books.pop();
				if (state === 'overtaken') await client.write(setRead, { id: 'a', read: true });
				accept(rendering.dehydrateReads([rendering.read(total)]));
				if (state === 'overtaken') {
					expect(handle.getSnapshot().status).toBe('pending');
					return;
				}
				expect(handle.getSnapshot().value).toBe(3);
				const reload = state === 'stale' && client.prefetch(total, undefined);
				key.resolve(KEY);
				if (reload) await reload;
				await vi.waitFor(() => expect(handle.getSnapshot().refreshing).toBe(false));
				expect(handle.getSnapshot().value).toBe(state === 'stale' ? 2 : 3);
				expect(api.log).toEqual(state === 'stale' ? ['read count', 'read count'] : ['read count']);
			} finally {
				key.resolve(KEY);
				await client.retire();
				await rendering.retire();
			}
		},
	);

	it.each(['eviction', 'restart'])(
		'keeps a chunk in memory without replacing a saved read across %s',
		async (event) => {
			const api = server(books());
			const persist = cache(memoryStorage(), 'ada');
			const total = { ...count, fresh: Infinity, keep: 10 };
			const before = createDataStore({ transport: server(books().slice(0, 1)).transport, persist });
			await before.prefetch(total, undefined);
			await before.dispose();
			const rendering = createDataStore({ transport: api.transport });
			const client = createDataStore({ transport: api.transport, persist });
			try {
				await rendering.prefetch(total, undefined);
				const handle = client.read(total);
				client.seedReceiver([handle])(rendering.dehydrateReads([rendering.read(total)]), 60_000);
				expect(handle.getSnapshot().value).toBe(3);
				await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('pending'));
				api.books.pop();
				if (event === 'restart') await client.dispose();
				const current =
					event === 'restart' ? createDataStore({ transport: api.transport, persist }) : client;
				await current.prefetch(total, undefined);
				expect(current.read(total).getSnapshot().value).toBe(event === 'restart' ? 1 : 2);
				expect(api.log).toHaveLength(event === 'restart' ? 1 : 2);
				await current.dispose();
			} finally {
				await client.retire();
				await rendering.retire();
			}
		},
	);

	it.each(['unrelated', 'expired'])(
		'still restores a saved list after an %s chunk',
		async (route) => {
			const persist = cache(memoryStorage(), 'ada');
			const api = server(books());
			const before = createDataStore({ transport: api.transport, persist });
			const detail = read({ name: 'detail', output: Book.one });
			await before.publish(detail, undefined, { ...books()[0]!, title: 'Different' });
			await before.prefetch(shelf, undefined);
			await before.dispose();
			const rendering = createDataStore({ transport: api.transport });
			const client = createDataStore({ transport: api.transport, persist });
			try {
				if (route === 'unrelated') {
					await client.prefetch(detail, undefined);
					await rendering.prefetch(count, undefined);
					client.seedReceiver([client.read(count)])(
						rendering.dehydrateReads([rendering.read(count)]),
					);
				} else {
					api.books[0]!.title = 'Changed';
					const transient = { ...unread, persist: false, expire: 100 };
					await rendering.prefetch(transient, undefined);
					const page = client.read(transient);
					client.seedReceiver([page])(rendering.dehydrateReads([rendering.read(transient)]));
					expect(page.getSnapshot().value?.[0]?.title).toBe('Changed');
					await vi.waitFor(() => expect(page.getSnapshot().status).toBe('pending'));
				}
				const list = client.read(shelf);
				list.subscribe(() => {}, { fetch: false });
				await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
				expect(list.getSnapshot()).toMatchObject({ value: books(), stale: false });
			} finally {
				await client.retire();
				await rendering.retire();
			}
		},
	);

	it('keeps a live row eligible for saving when a streamed detail uses it', async () => {
		const persist = cache(memoryStorage(), 'ada');
		const api = server(books());
		const detail = read({ name: 'detail', output: Book.one });
		const rendering = createDataStore({ transport: api.transport });
		let client = createDataStore({ transport: api.transport, persist });
		try {
			await rendering.publish(detail, undefined, { ...api.books[0]! });
			const chunk = rendering.dehydrateReads([rendering.read(detail)]);
			await client.prefetch(unread, undefined);
			await client.dispose();
			client = createDataStore({ transport: api.transport, persist });
			await client.prefetch(unread, undefined);
			const handle = client.read(detail);
			const receive = client.seedReceiver([handle]);
			api.books[0]!.title = 'Changed';
			await client.read(unread).refresh();
			receive(chunk);
			expect(handle.getSnapshot().value?.title).toBe('Changed');
			await client.dispose();

			client = createDataStore({ transport: api.transport, persist });
			await client.prefetch(unread, undefined);
			expect(client.read(unread).getSnapshot().value?.[0]?.title).toBe('Changed');
			expect(api.log).toEqual(['read unread', 'read unread']);
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it('loads a window whose saved records disagree with a streamed list', async ({
		onTestFinished,
	}) => {
		const persist = cache(memoryStorage(), 'ada');
		const api = server(books());
		const before = createDataStore({ transport: api.transport, persist });
		await before.prefetch(unread, undefined);
		await before.dispose();
		api.books[0]!.title = 'Changed';
		const rendering = createDataStore({ transport: api.transport });
		const client = createDataStore({ transport: api.transport, persist });
		try {
			await rendering.prefetch(shelf, undefined);
			client.seedReceiver([client.read(shelf)])(rendering.dehydrateReads([rendering.read(shelf)]));
			const events: DataEvent[] = [];
			onTestFinished(observeData((event) => events.push(event)));
			await client.prefetch(unread, undefined);
			expect(events.filter((event) => event.startsWith('restore_'))).toEqual([
				'restore_started',
				'restore_superseded',
			]);
			expect(client.read(unread).getSnapshot().value?.[0]?.title).toBe('Changed');
			expect(api.log).toEqual(['read unread', 'read shelf', 'read unread']);
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it('keeps conflicting streamed records in memory without saving them through another window', async () => {
		const persist = cache(memoryStorage(), 'ada');
		const api = server(books());
		const before = createDataStore({ transport: api.transport, persist });
		await before.prefetch(unread, undefined);
		await before.dispose();

		api.books[0]!.title = 'Changed';
		const rendering = createDataStore({ transport: api.transport });
		let client = createDataStore({ transport: api.transport, persist });
		try {
			const input = { limit: 1 };
			const transient = { ...unread, persist: false };
			await rendering.prefetch(transient, input);
			const streamed = client.read(transient, input);
			client.seedReceiver([streamed])(
				rendering.dehydrateReads([rendering.read(transient, input)]),
				60_000,
			);
			expect(streamed.getSnapshot().value?.[0]?.title).toBe('Changed');

			const restored = client.read(unread);
			restored.subscribe(() => {}, { fetch: false });
			await vi.waitFor(() => expect(restored.getSnapshot().status).toBe('ready'));
			expect(restored.getSnapshot().value?.[0]?.title).toBe('Changed');
			expect(streamed.getSnapshot().value?.[0]?.title).toBe('Changed');
			await client.dispose();
			client = createDataStore({ transport: api.transport, persist });
			const saved = client.read(unread);
			saved.subscribe(() => {}, { fetch: false });
			await vi.waitFor(() => expect(saved.getSnapshot().status).toBe('ready'));
			expect(saved.getSnapshot().value?.[0]?.title).toBe('Kindred');
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it('restores a view with the part of its order it held', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		const page = await value<Book[]>(before, unread, { offset: 1, limit: 1 });
		expect(page.value.map((book) => book.title)).toEqual(['Piranesi']);
		await saved();

		const remote = server(books());
		const release = remote.hold();
		const after = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		const restored = await value<Book[]>(after, unread, { offset: 1, limit: 1 });
		expect(restored.value.map((book) => book.title)).toEqual(['Piranesi']);
		// An edit above the window moves it, as it would in the store that loaded it.
		void after.write(setRead, { id: 'a', read: true }).catch(() => {});
		expect(restored.handle.getSnapshot().value!.map((book) => book.title)).toEqual([
			'The Dispossessed',
		]);
		release();
		expect(remote.log).toEqual([]);
	});

	it('stays within its budget, purging the least recently used values first', async () => {
		/** Keep the shelf mounted and compare two unobserved values on the final write. */
		async function fill(budget: number) {
			const storage = memoryStorage();
			const store = createDataStore({
				transport: server(books()).transport,
				persist: cache(storage, 'ada', { budget }),
			});
			const keys = new Set<string>();
			// Wait for each new saved key before loading the next value. The budgeted
			// fill can replace an entry without increasing the index size.
			async function nextSaved() {
				const entry = await vi.waitFor(async () => {
					const [partition] = listPartitions(storage);
					const entries = partition ? await storage.index(partition) : [];
					const saved = entries.find(({ key }) => !keys.has(key));
					expect(saved).toBeDefined();
					return saved!;
				});
				keys.add(entry.key);
				return entry.lastUsed;
			}
			const mounted = await value(store, shelf);
			const shelfLastUsed = await nextSaved();
			await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(shelfLastUsed));
			// The shelf and view can already exceed the budget while saving the view.
			const view = await value(store, unread);
			const viewLastUsed = await nextSaved();
			view.stop();
			await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(viewLastUsed));
			// Load count without a subscriber so both it and the view can be evicted.
			await store.prefetch(count, undefined);
			await nextSaved();
			mounted.stop();
			return storage;
		}
		const measured = await fill(Infinity);
		const [shelfSize, unreadSize, countSize] = (
			await measured.index(listPartitions(measured)[0]!)
		).map((meta) => meta.size);

		// Room for the shelf and the count, with slack for sizes that vary by a few characters,
		// but not for the view as well.
		const budget = Math.ceil((shelfSize! + countSize! + 40) / 0.9);
		expect(shelfSize! + unreadSize! + countSize!).toBeGreaterThan(budget);
		const storage = await fill(budget);

		// The mounted shelf is the oldest, but only `unread`, the least recently used of the rest, went.
		const remote = server(books());
		remote.hold();
		const transport = vi.fn(remote.transport);
		const after = createDataStore({ transport, persist: cache(storage, 'ada') });
		const handles = [shelf, count, unread].map((contract) => {
			const handle = after.read(contract as any, undefined);
			handle.subscribe(() => {});
			return handle;
		});
		await vi.waitFor(() => {
			expect(handles.map((handle) => handle.getSnapshot().status)).toEqual([
				'ready',
				'ready',
				'pending',
			]);
			expect(transport.mock.calls.some(([request]) => request.name === 'unread')).toBe(true);
		});
	});

	it('counts a value restored this session as recently used', async () => {
		const storage = memoryStorage();
		const serial = read({ name: 'serial', output: count.output });
		const seed = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada', { budget: Infinity }),
		});
		// The shelf is saved first, so before this session it is the least recently used.
		(await value(seed, shelf)).stop();
		const savedValues = () => {
			const [partition] = listPartitions(storage);
			return partition ? storage.index(partition) : Promise.resolve([]);
		};
		const savedShelf = await vi.waitFor(async () => {
			const entries = await savedValues();
			expect(entries).toHaveLength(1);
			return entries[0]!;
		});
		// LRU uses millisecond timestamps. Give the count a strictly later timestamp.
		await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(savedShelf.lastUsed));
		(await value(seed, count)).stop();
		const savedCount = await vi.waitFor(async () => {
			const entries = await savedValues();
			expect(entries).toHaveLength(2);
			return entries.find((meta) => meta.key !== savedShelf.key)!;
		});

		// Room for the two saved values, with slack for sizes that vary by a few characters,
		// and not for one more of the count's size.
		const budget = Math.ceil((savedShelf.size + savedCount.size + 40) / 0.9);
		expect(savedShelf.size + 2 * savedCount.size).toBeGreaterThan(budget);
		const before = server(books());
		const allowSerial = before.hold();
		const store = createDataStore({
			transport: before.transport,
			persist: cache(storage, 'ada', { budget }),
		});
		try {
			// The restored shelf must now be newer than the count.
			await vi.waitFor(() => expect(Date.now()).toBeGreaterThan(savedCount.lastUsed));
			(await value(store, shelf)).stop();
		} finally {
			allowSerial();
		}
		(await value(store, serial)).stop();
		await vi.waitFor(async () => {
			const keys = (await savedValues()).map((meta) => meta.key);
			expect(keys).toHaveLength(2);
			expect(keys).toContain(savedShelf.key);
			expect(keys).not.toContain(savedCount.key);
		});

		// The count, unused this session, goes; the shelf, restored and shown, stays.
		const remote = server(books());
		remote.hold();
		const transport = vi.fn(remote.transport);
		const after = createDataStore({ transport, persist: cache(storage, 'ada') });
		const kept = after.read(shelf, undefined);
		kept.subscribe(() => {});
		const gone = after.read(count, undefined);
		gone.subscribe(() => {});
		await vi.waitFor(() => {
			expect(kept.getSnapshot().status).toBe('ready');
			expect(transport.mock.calls.map(([request]) => request.name)).toEqual(['count']);
		});
		expect(gone.getSnapshot().status).toBe('pending');
	});

	it('never purges at startup what a component is waiting to restore', async () => {
		const storage = memoryStorage();
		const seed = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada', { budget: Infinity }),
		});
		for (const contract of [shelf, unread]) {
			(await value(seed, contract)).stop();
			await saved();
		}
		const [shelfSize] = (await storage.index(listPartitions(storage)[0]!)).map((meta) => meta.size);

		// A budget that holds less than the shelf: over budget from the moment it starts.
		const remote = server(books());
		const store = createDataStore({
			transport: remote.transport,
			persist: cache(storage, 'ada', { budget: shelfSize! - 1 }),
		});
		await value(store, shelf);
		expect(remote.log).toEqual([]);
	});

	it('marks saved values stale when a write changes what they hold, though nothing loaded them', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: cache(storage, 'ada') });
		(await value(before, shelf)).stop();
		await saved();

		// The next session writes to a book without loading the shelf.
		const second = server(first.books);
		const writer = createDataStore({ transport: second.transport, persist: cache(storage, 'ada') });
		await writer.write(setRead, { id: 'a', read: true });
		await saved();

		// The shelf saved before the write is still fresh, yet it no longer matches the server.
		const third = server(first.books);
		const after = createDataStore({ transport: third.transport, persist: cache(storage, 'ada') });
		const shown = await value<Book[]>(after, shelf);
		await vi.waitFor(() => expect(shown.handle.getSnapshot().value![0]!.read).toBe(true));
		expect(third.log).toEqual(['read shelf']);
	});

	it.each([true, false])(
		'retries an idle cache save once after a storage failure (recovers: %s)',
		async (recover) => {
			const inner = memoryStorage();
			let attempts = 0;
			const storage: PersistentStorage = {
				...inner,
				commit(partition, put, remove) {
					if (put.some(({ meta, value }) => value !== undefined && meta.key !== partition)) {
						attempts++;
						if (!recover || attempts === 1) return Promise.reject(new Error('unavailable'));
					}
					return inner.commit(partition, put, remove);
				},
			};
			const first = server(books());
			const before = createDataStore({
				transport: first.transport,
				persist: cache(storage, 'ada'),
			});
			await before.prefetch(shelf, undefined);
			await vi.waitFor(() => expect(attempts).toBe(2));
			// Give a mistakenly self-rearming retry time to run again.
			await new Promise((resolve) => setTimeout(resolve, 250));
			expect(attempts).toBe(2);
			const remote = server(books());
			const next = createDataStore({ transport: remote.transport, persist: cache(inner, 'ada') });
			await next.prefetch(shelf, undefined);
			expect(remote.log).toEqual(recover ? [] : ['read shelf']);
		},
	);

	it('saves marks again after storage fails to save them', async () => {
		const inner = memoryStorage();
		const savedValues = new Set<string>();
		let failMarks = false;
		let rejectedMarks = false;
		let savedMarks = false;
		const storage: PersistentStorage = {
			...inner,
			async commit(partition, put, remove) {
				// The marks are the only value saved under their partition's own name.
				const marks = put[0]?.meta.key === partition;
				// Even an idle retry fails until the later read is saved.
				if (failMarks && marks && savedValues.size < 2) {
					rejectedMarks = true;
					throw new Error('quota exceeded');
				}
				await inner.commit(partition, put, remove);
				if (marks) {
					if (failMarks) savedMarks = true;
				} else {
					for (const { meta, value } of put) {
						if (value !== undefined) savedValues.add(meta.key);
					}
				}
			},
		};
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: cache(storage, 'ada') });
		(await value(before, shelf)).stop();
		await vi.waitFor(() => expect(savedValues.size).toBe(1));

		failMarks = true;
		const writer = createDataStore({ transport: first.transport, persist: cache(storage, 'ada') });
		await writer.write(setRead, { id: 'a', read: true });
		await vi.waitFor(() => expect(rejectedMarks).toBe(true));
		// Storage can save the marks once the later read is durable.
		(await value(writer, count)).stop();
		await vi.waitFor(() => expect(savedMarks).toBe(true));

		const remote = server(first.books);
		const after = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		await value(after, shelf);
		await vi.waitFor(() => expect(remote.log).toContain('read shelf'));
	});

	describe('marks of several stores on one storage', () => {
		const tags = ['a', 'b', 'c', 'd'];
		const kind = { version: '1', expire: Infinity };
		const open = (storage: PersistentStorage) =>
			createPersistence(
				cache(storage, 'ada'),
				() => undefined,
				() => true,
			);
		const tagged = (tag: string) => ({
			read: kind,
			stored: { value: tag, savedAt: Date.now(), stale: false, span: null, tags: [tag] },
		});
		/** A storage with a value for each tag, and the partition its marks go to. */
		async function filled() {
			const storage = memoryStorage();
			const store = open(storage);
			for (const tag of tags) store.mark(tag, tagged(tag));
			await saved();
			store.invalidated(['none']);
			await saved();
			await store.dispose();
			return { storage, marks: listPartitions(storage)[1]! };
		}
		/** Which values the next store restores stale. */
		async function stale(storage: PersistentStorage, keys = tags) {
			const store = open(storage);
			const values = await Promise.all(keys.map((key) => store.restore(key, kind)));
			await store.dispose();
			return keys.filter((_, index) => values[index]!.stale);
		}

		/** The format that every build shares: AES-GCM, bound to the record's name. */
		async function sealing(name: string, iv: BufferSource) {
			const bytes = (text: string) => new TextEncoder().encode(text);
			const info = bytes('octane/data values');
			const key = await crypto.subtle.deriveKey(
				{ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info },
				await crypto.subtle.importKey('raw', bytes(KEY), 'HKDF', false, ['deriveKey']),
				{ name: 'AES-GCM', length: 256 },
				false,
				['encrypt', 'decrypt'],
			);
			return [{ name: 'AES-GCM', iv, additionalData: bytes(name) }, key] as const;
		}
		async function opened(storage: PersistentStorage, partition: string, name: string) {
			const bytes = Buffer.from((await storage.get(partition, name))!, 'base64');
			const text = await crypto.subtle.decrypt(
				...(await sealing(name, bytes.subarray(0, 12))),
				bytes.subarray(12),
			);
			return devalue.parse(new TextDecoder().decode(text));
		}
		/** Save `record` as an older build does, under the partition's own name. */
		async function saveOld(storage: PersistentStorage, partition: string, record: unknown) {
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const text = new TextEncoder().encode(devalue.stringify(record));
			const sealed = await crypto.subtle.encrypt(...(await sealing(partition, iv)), text);
			const value = Buffer.concat([iv, new Uint8Array(sealed)]).toString('base64');
			const now = Date.now();
			const meta = { key: partition, size: value.length, version: '', expiresAt: null };
			await storage.commit(
				partition,
				[{ meta: { ...meta, savedAt: now, lastUsed: now }, value }],
				[],
			);
		}

		it('restores what each of them marked, whichever saved last', async () => {
			const { storage, marks } = await filled();
			const [first, second] = [open(storage), open(storage)];
			await saved();
			first.invalidated(['a']);
			await saved();
			second.invalidated(['b']);
			await saved();
			const third = open(storage);
			await saved();
			first.invalidated(['c']);
			await saved();
			third.invalidated(['d']);
			await saved();
			for (const store of [first, second, third]) await store.dispose();
			expect(await stale(storage)).toEqual(tags);

			// A save merges what its store has read into one record, next to the one for older builds.
			const last = open(storage);
			last.invalidated(['none']);
			await saved();
			expect(await storage.index(marks)).toHaveLength(2);
			expect(await stale(storage)).toEqual(tags);
			await last.clear();
			expect(await storage.index(marks)).toEqual([]);
		});

		it('keeps the marks a store has read when its own save fails', async () => {
			const { storage } = await filled();
			const [first, last] = [open(storage), open(storage)];
			first.invalidated(['a']);
			await saved();
			// It doesn't know the first one's mark, and neither does the record for older builds now.
			last.invalidated(['c']);
			await saved();
			await first.dispose();
			await last.dispose();
			// Full storage still deletes.
			const second = open({
				...storage,
				commit: (partition, put, remove) =>
					put.length > 0
						? Promise.reject(new Error('quota exceeded'))
						: storage.commit(partition, put, remove),
			});
			second.invalidated(['b']);
			await saved();
			await second.dispose();
			expect(await stale(storage)).toEqual(['a', 'c']);
		});

		it('reads the marks again when other stores replace them meanwhile', async () => {
			const { storage, marks } = await filled();
			const [first, second] = [open(storage), open(storage)];
			first.invalidated(['a']);
			await saved();
			second.invalidated(['b']);
			await saved();
			const replace = async () => {
				first.invalidated(['c']);
				await saved();
				second.invalidated(['d']);
				await saved();
			};
			let replacing: Promise<void> | undefined;
			const slow: PersistentStorage = {
				...storage,
				async get(partition, key) {
					if (partition === marks) await (replacing ??= replace());
					return storage.get(partition, key);
				},
			};
			expect(await stale(slow)).toEqual(tags);
			await first.dispose();
			await second.dispose();
		});

		it('starts with every value stale while another store saves without a pause', async () => {
			const { storage, marks } = await filled();
			const other = open(storage);
			const save = async () => {
				other.invalidated(['a']);
				await saved();
			};
			await save();
			let lists = 0;
			const busy: PersistentStorage = {
				...storage,
				async index(partition) {
					const listed = await storage.index(partition);
					// This replaces a record that was just listed.
					if (partition === marks && lists++ < 10) await save();
					return listed;
				},
			};
			expect(await stale(busy)).toEqual(tags);
			expect(lists).toBe(3);
			await other.dispose();
		});

		it('keeps the mark of a value that another store saves while this one starts', async () => {
			const { storage, marks } = await filled();
			const other = open(storage);
			const listed = Promise.withResolvers<void>();
			const save = async () => {
				other.mark('e', tagged('e'));
				await saved();
				other.invalidated([readMark('e')]);
				await saved();
				listed.resolve();
			};
			const slow: PersistentStorage = {
				...storage,
				async index(partition) {
					const metas = await storage.index(partition);
					if (partition !== marks) await save();
					return metas;
				},
			};
			const next = open(slow);
			next.invalidated(['a']);
			await listed.promise;
			await saved();
			await next.dispose();
			await other.dispose();
			expect(await stale(storage, ['a', 'e'])).toEqual(['a', 'e']);
		});

		it("resumes a feed after the last save's cursor, though another tab was further", async () => {
			const { storage } = await filled();
			const [ahead, behind] = [open(storage), open(storage)];
			behind.keepCursor('changes', '7');
			ahead.keepCursor('changes', '10');
			await saved();
			// Saved by a tab that has not heard of the events after '7'.
			behind.mark('a', tagged('a'));
			behind.invalidated(['none']);
			await saved();
			await behind.dispose();
			await ahead.dispose();
			const next = open(storage);
			expect(await next.cursor('changes')).toBe('7');
			await next.dispose();
		});

		it('resumes a feed after the cursor of a tab that saves while this one starts', async () => {
			const { storage, marks } = await filled();
			const [ahead, behind] = [open(storage), open(storage)];
			ahead.keepCursor('changes', '10');
			await saved();
			const slow: PersistentStorage = {
				...storage,
				async index(partition) {
					if (partition !== marks) {
						// The events after '7' can have changed this value.
						behind.mark('a', tagged('a'));
						behind.keepCursor('changes', '7');
						await saved();
					}
					return storage.index(partition);
				},
			};
			const next = open(slow);
			expect(await next.cursor('changes')).toBe('7');
			for (const store of [ahead, behind, next]) await store.dispose();
		});

		it.each([
			['marks alone', (marks: unknown): unknown => marks, null],
			['marks and cursors', (marks: unknown) => ({ marks, cursors: [['changes', '5']] }), '5'],
		] as const)('reads what an older build saved, %s', async (_, record, cursor) => {
			const { storage, marks } = await filled();
			await saveOld(storage, marks, record([['a', Date.now() + 1]]));
			expect(await stale(storage)).toEqual(['a']);
			const next = open(storage);
			expect(await next.cursor('changes')).toBe(cursor);
			await next.dispose();
		});

		it('leaves all it knows where an older build looks', async () => {
			const { storage, marks } = await filled();
			const first = open(storage);
			first.invalidated(['a']);
			await saved();
			const second = open(storage);
			second.keepCursor('changes', '7');
			second.invalidated(['b']);
			await saved();
			await first.dispose();
			await second.dispose();
			const old = await opened(storage, marks, marks);
			expect(old.marks.map(([tag]: [string]) => tag).sort()).toEqual(['a', 'b', 'none']);
			expect(old.cursors).toEqual([['changes', '7']]);
		});

		it('deletes the mark of a read it forgets, which has its name and input', async () => {
			const { storage, marks } = await filled();
			const store = open(storage);
			const marked = async () => {
				const names = (await storage.index(marks)).map(({ key }) => key);
				const records = await Promise.all(names.map((name) => opened(storage, marks, name)));
				return records.some((record) => new Map(record.marks).has(readMark('a')));
			};
			store.invalidated([readMark('a')]);
			await saved();
			expect(await marked()).toBe(true);
			await store.forget('a');
			await saved();
			expect(await marked()).toBe(false);
			await store.dispose();
		});

		it('keeps the mark of a read it forgets until the value is deleted', async () => {
			const { storage, marks } = await filled();
			const values = listPartitions(storage)[0]!;
			let failing = true;
			const store = open({
				...storage,
				commit: (partition, put, remove) =>
					failing && partition === values
						? Promise.reject(new Error('unavailable'))
						: storage.commit(partition, put, remove),
			});
			store.invalidated([readMark('a')]);
			await saved();
			await expect(store.forget('a')).rejects.toThrow('unavailable');
			await saved();
			expect(await stale(storage)).toEqual(['a']);

			failing = false;
			store.invalidated(['none']);
			await saved();
			expect(await storage.index(values)).toHaveLength(tags.length - 1);
			const kept = await opened(storage, marks, marks);
			expect(kept.marks.map(([tag]: [string]) => tag)).toEqual(['none']);
			await store.dispose();
		});

		it.each(['its own', 'the one for older builds'])(
			'restores every value stale once when a record cannot be read, %s',
			async (which) => {
				const { storage, marks } = await filled();
				const records = await storage.index(marks);
				const damaged = records.find(({ key }) => (key === marks) === (which !== 'its own'))!;
				await storage.commit(marks, [{ meta: damaged, value: 'damaged' }], []);
				expect(await stale(storage)).toEqual(tags);

				const store = open(storage);
				store.mark('a', tagged('a'));
				await saved();
				await store.dispose();
				expect(await stale(storage)).toEqual(['b', 'c', 'd']);
				const names = (await storage.index(marks)).map(({ key }) => key);
				await Promise.all(names.map((name) => opened(storage, marks, name)));
			},
		);
	});

	it('marks a saved value stale when its tag is invalidated later in the same millisecond', async () => {
		vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		const storage = memoryStorage();
		const tally = read({ name: 'count', output: count.output, tags: ['count'], fresh: 60_000 });
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: cache(storage, 'ada') });
		(await value(before, tally)).stop();
		await vi.waitFor(() => expect(listPartitions(storage)).toHaveLength(1));

		createDataStore({ transport: first.transport, persist: cache(storage, 'ada') }).invalidate([
			'count',
		]);
		await vi.waitFor(() => expect(listPartitions(storage)).toHaveLength(2));

		const remote = server(books());
		const after = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		await value(after, tally);
		await vi.waitFor(() => expect(remote.log).toEqual(['read count']));
	});

	it('restores stale only the saved inputs whose computed tag was invalidated', async () => {
		const storage = memoryStorage();
		const tally = read({
			name: 'count',
			input: schema<string>((v) => typeof v === 'string'),
			output: count.output,
			tags: (shelf) => [`count:${shelf}`],
			fresh: 60_000,
		});
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: cache(storage, 'ada') });
		(await value(before, tally, 'a')).stop();
		(await value(before, tally, 'b')).stop();
		await saved();

		createDataStore({ transport: first.transport, persist: cache(storage, 'ada') }).invalidate([
			'count:a',
		]);
		await vi.waitFor(() => expect(listPartitions(storage)).toHaveLength(2));

		const remote = server(books());
		const after = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		await value(after, tally, 'b');
		await value(after, tally, 'a');
		await vi.waitFor(() => expect(remote.log).toEqual(['read count']));
		await saved();
		expect(remote.log).toEqual(['read count']);
	});

	it('keeps fresh a value saved in the same millisecond with the write already in it', async () => {
		vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		const storage = memoryStorage();
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: cache(storage, 'ada') });
		// Mounted, the shelf comes back in the write's reply and is saved with the write.
		await value(before, shelf);
		await before.write(setRead, { id: 'a', read: true });
		await saved();

		const remote = server(first.books);
		const after = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		expect((await value<Book[]>(after, shelf)).value[0]!.read).toBe(true);
		expect(remote.log).toEqual([]);
	});

	it('saves the views a server-ordered read gave a newer copy of a record', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: cache(storage, 'ada') });
		await value(before, unread);
		await saved();
		// Another user renames a book; the shelf, ordered by the server, brings the new title.
		first.books[1]!.title = 'Piranesi (revised)';
		await value(before, shelf);
		await saved();

		const remote = server(first.books);
		const after = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		const restored = await value<Book[]>(after, unread);
		expect(restored.value.map((book) => book.title)).toContain('Piranesi (revised)');
		expect(remote.log).toEqual([]);
	});

	it('sizes the automatic budget by device', () => {
		const MB = 1024 * 1024;
		const device = { memory: undefined, saveData: false, quota: undefined };
		expect(autoBudget(device)).toBe(2 * MB);
		expect(autoBudget({ ...device, memory: 1 })).toBe(MB);
		expect(autoBudget({ ...device, memory: 4 })).toBe(2 * MB);
		expect(autoBudget({ ...device, memory: 8 })).toBe(5 * MB);
		expect(autoBudget({ ...device, memory: 8, saveData: true })).toBe(2.5 * MB);
		expect(autoBudget({ ...device, memory: 8, quota: 100 * MB })).toBe(MB);
	});
});

describe('indexedDBStorage', () => {
	it('keeps partitions apart, and loads metadata without values', async () => {
		globalThis.indexedDB = new IDBFactory();
		const observe = vi.fn(() => {
			throw new Error('observer');
		});
		const storage: PersistentStorage = indexedDBStorage({ name: 'test', [onDataEvent]: observe });
		const meta = (key: string) => ({
			key,
			size: 1,
			savedAt: 1,
			expiresAt: null,
			lastUsed: 1,
			version: '',
		});
		await storage.commit(
			'ada',
			[
				{ meta: meta('a'), value: 'A' },
				{ meta: meta('b'), value: 'B' },
			],
			[],
		);
		await storage.commit('grace', [{ meta: meta('a'), value: 'G' }], []);
		await storage.commit('ada', [{ meta: { ...meta('a'), lastUsed: 2 } }], ['b']);

		expect(await storage.index('ada')).toEqual([{ ...meta('a'), lastUsed: 2 }]);
		expect(await storage.get('ada', 'a')).toBe('A');
		expect(await storage.get('ada', 'b')).toBeUndefined();
		expect(await storage.get('grace', 'a')).toBe('G');

		await storage.clear('ada');
		expect(await storage.index('ada')).toEqual([]);
		expect(await storage.get('grace', 'a')).toBe('G');
		await indexedDBStorage({ name: 'test' }).get('ada', 'a');
		expect(observe.mock.calls).toEqual([
			['storage_commit_succeeded'],
			['storage_commit_succeeded'],
			['storage_commit_succeeded'],
			['storage_get_found'],
			['storage_get_empty'],
			['storage_get_found'],
			['storage_get_found'],
		]);
	});

	it('reports each failed adapter call and rethrows the original error', async () => {
		globalThis.indexedDB = new IDBFactory();
		const error = new Error('denied');
		const open = vi.spyOn(indexedDB, 'open').mockImplementation(() => {
			throw error;
		});
		try {
			const observe = vi.fn(() => {
				throw new Error('observer');
			});
			const storage = indexedDBStorage({ [onDataEvent]: observe });
			await expect(storage.index('private')).rejects.toBe(error);
			await expect(storage.get('private', 'key')).rejects.toBe(error);
			await expect(storage.commit('private', [], ['key'])).rejects.toBe(error);
			await expect(storage.clear('private')).rejects.toBe(error);
			expect(observe.mock.calls).toEqual([
				['storage_index_failed'],
				['storage_get_failed'],
				['storage_commit_failed'],
			]);
		} finally {
			open.mockRestore();
		}
	});

	it('backs a store across a restart', async () => {
		globalThis.indexedDB = new IDBFactory();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(indexedDBStorage(), 'ada'),
		});
		await value(before, shelf);
		await saved();
		const remote = server(books());
		const after = createDataStore({
			transport: remote.transport,
			persist: cache(indexedDBStorage(), 'ada'),
		});
		expect((await value<Book[]>(after, shelf)).value).toHaveLength(3);
		expect(remote.log).toEqual([]);
	});
});

describe('octane/data durable writes', () => {
	const durable = (storage: PersistentStorage) =>
		cache(storage, 'ada', { journal: { writes: [setRead], receipt } });

	/** A restart: a new store over the same storage and server data. */
	function restart(storage: PersistentStorage, previous: ReturnType<typeof server>) {
		const remote = server(previous.books, previous.applied);
		return {
			remote,
			store: createDataStore({ transport: remote.transport, persist: durable(storage) }),
		};
	}

	it('saves a durable write before sending it', async () => {
		const events: string[] = [];
		const inner = memoryStorage();
		const storage: PersistentStorage = {
			...inner,
			async commit(partition, put, remove) {
				await inner.commit(partition, put, remove);
				if (put.length > 0) events.push('saved');
			},
		};
		const remote = server(books());
		const store = createDataStore({
			transport: (request) => {
				events.push(`sent ${request.name}`);
				return remote.transport(request);
			},
			persist: durable(storage),
		});
		await store.write(setRead, { id: 'a', read: true });
		expect(events).toEqual(['saved', 'sent setRead']);
	});

	it('accepts host evidence for a receipt without binding the shared signal to one write', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: durable(storage) });
		await value(before, shelf);
		first.faults.lose = 'reply';
		await expect(before.write(setRead, { id: 'a', read: true })).rejects.toThrow(/unknown/);
		await saved();

		const remote = server(first.books, first.applied);
		const store = createDataStore({
			transport: (request, signal) => {
				if (request.name === receipt.name) dataInspectionContext(signal)?.report('receipt');
				return remote.transport(request);
			},
			persist: durable(storage),
		});
		const events: DataObservation[] = [];
		const view = inspectData(store, (e) => events.push(e))!;
		try {
			await value(store, shelf);
			await vi.waitFor(() => expect(remote.log).toContain('read receipt'));
			const host = events.find((e) => e.type === 'host');
			if (host?.type !== 'host') throw new Error('missing receipt report');
			expect(host.name).toBe('receipt');
			expect(host.writeId).toBeUndefined();
		} finally {
			view.unsubscribe();
		}
	});

	it('shows a write left uncertain before a restart, and keeps it once its receipt says it landed', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: durable(storage) });
		await value(before, shelf);
		first.faults.lose = 'reply';
		await expect(before.write(setRead, { id: 'a', read: true })).rejects.toThrow(/unknown/);
		await saved();

		const { remote, store } = restart(storage, first);
		const shown = await value<Book[]>(store, shelf);
		// Confirmed by its receipt, the write reloads the reads it affects; it is not sent again.
		await vi.waitFor(() => expect(remote.log).toEqual(['read receipt', 'read shelf']));
		expect(shown.handle.getSnapshot().value![0]!.read).toBe(true);

		// Settled, it leaves the journal: the next start looks nothing up.
		await saved();
		const again = restart(storage, remote);
		await value(again.store, shelf);
		await saved();
		expect(again.remote.log).toEqual([]);
	});

	it('rolls back a write left uncertain before a restart once its receipt says it never arrived', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: durable(storage) });
		await value(before, shelf);
		await saved();
		first.faults.lose = 'request';
		await expect(before.write(setRead, { id: 'a', read: true })).rejects.toThrow(/unknown/);
		await saved();

		const { remote, store } = restart(storage, first);
		const release = remote.hold('read');
		const shown = await value<Book[]>(store, shelf);
		// The saved shelf predates the write; the journal puts the edit back over it.
		await vi.waitFor(() => expect(shown.handle.getSnapshot().value![0]!.read).toBe(true));
		release();
		await vi.waitFor(() => expect(shown.handle.getSnapshot().value![0]!.read).toBe(false));
		expect(remote.log).toEqual(['read receipt']);

		// Rolled back, it leaves the journal too.
		await saved();
		const again = restart(storage, remote);
		await value(again.store, shelf);
		await saved();
		expect(again.remote.log).toEqual([]);
	});

	it.each([
		'storage read fails',
		'storage returns unreadable data',
		'write no longer declared',
		'input schema changed',
	] as const)('preserves a journaled write for a later restart when %s', async (reason) => {
		const inner = memoryStorage();
		let failRead = false;
		let journalPartition: string | undefined;
		const storage: PersistentStorage = {
			...inner,
			get(partition, key) {
				if (failRead && partition === journalPartition) {
					failRead = false;
					return reason === 'storage returns unreadable data'
						? Promise.resolve('incomplete journal value')
						: Promise.reject(new Error('storage temporarily unavailable'));
				}
				return inner.get(partition, key);
			},
		};
		const first = server(books());
		first.faults.lose = 'reply';
		const before = createDataStore({ transport: first.transport, persist: durable(storage) });
		await expect(before.write(setRead, { id: 'a', read: true })).rejects.toThrow(/unknown/);

		const incompatible = write({ name: setRead.name, input: schema(() => false) });
		const writes = {
			'storage read fails': [setRead],
			'storage returns unreadable data': [setRead],
			'write no longer declared': [],
			'input schema changed': [incompatible],
		}[reason];
		[journalPartition] = listPartitions(inner);
		failRead = reason === 'storage read fails' || reason === 'storage returns unreadable data';
		const intermediate = server(first.books, first.applied);
		createDataStore({
			transport: intermediate.transport,
			persist: cache(storage, 'ada', { journal: { writes, receipt } }),
		});
		if (failRead) await vi.waitFor(() => expect(failRead).toBe(false));
		await saved();
		expect(intermediate.log).toEqual([]);

		const { remote } = restart(storage, first);
		await vi.waitFor(() => expect(remote.log).toEqual(['read receipt']));
		expect(first.applied.size).toBe(1);
	});

	it.each(['applied', 'refused', 'offline'] as const)(
		'settles an obsolete journal entry by its original receipt (%s)',
		async (outcome) => {
			const storage = memoryStorage();
			const first = server(books());
			const cachedShelf = read({
				name: shelf.name,
				output: shelf.output,
				fresh: Infinity,
				expire: Infinity,
			});
			const now = Date.now();
			vi.spyOn(Date, 'now').mockReturnValue(now);
			const before = createDataStore({ transport: first.transport, persist: durable(storage) });
			await before.prefetch(cachedShelf, undefined);
			const seed = before.dehydrate();
			await saved();
			first.faults.lose = outcome === 'refused' ? 'request' : 'reply';
			await expect(before.write(setRead, { id: 'a', read: true })).rejects.toThrow(/unknown/);
			await saved();

			vi.mocked(Date.now).mockReturnValue(now + 31 * 24 * 60 * 60 * 1000);
			const intermediate = server(first.books, first.applied);
			if (outcome === 'offline') intermediate.faults.lose = 'request';
			let receipts = 0;
			const hydrating = createDataStore({
				seed,
				transport(request) {
					if (request.name === 'receipt') receipts++;
					return intermediate.transport(request);
				},
				persist: cache(storage, 'ada', { journal: { writes: [], receipt } }),
			});
			await vi.waitFor(() => expect(receipts).toBe(1));
			await saved();
			const { store, remote } = restart(storage, first);
			await saved();
			if (outcome === 'offline') {
				await vi.waitFor(() => expect(remote.log).toContain('read receipt'));
			} else {
				expect(remote.log).toEqual([]);
				await value(store, cachedShelf);
				await saved();
				expect(remote.log).toEqual(outcome === 'applied' ? ['read shelf'] : []);
			}
			// This read was still buffered in the SSR seed when the journal checked the receipt.
			expect(hydrating.read(cachedShelf, undefined).getSnapshot()).toMatchObject({
				status: 'ready',
				stale: outcome === 'applied',
			});
		},
	);

	it('keeps a write whose receipt cannot be read for the next start', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: durable(storage) });
		first.faults.lose = 'reply';
		await before.write(setRead, { id: 'a', read: true }).catch(() => {});
		await saved();

		const offline = server(first.books, first.applied);
		offline.faults.lose = 'request';
		createDataStore({ transport: offline.transport, persist: durable(storage) });
		await saved();

		const { remote } = restart(storage, offline);
		await vi.waitFor(() => expect(remote.log).toEqual(['read receipt']));
	});

	it('recovers writes in the order they were submitted, whatever order storage lists them in', async () => {
		const inner = memoryStorage();
		const storage: PersistentStorage = {
			...inner,
			index: async (partition) => (await inner.index(partition)).reverse(),
		};
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: durable(storage) });
		await value(before, shelf);
		await saved();
		for (const read of [true, false]) {
			first.faults.lose = 'request';
			await before.write(setRead, { id: 'a', read }).catch(() => {});
		}
		await saved();

		const { remote, store } = restart(storage, first);
		remote.hold('read');
		const shown = await value<Book[]>(store, shelf);
		await saved();
		// The later edit wins, as it did before the restart.
		expect(shown.handle.getSnapshot().value![0]!.read).toBe(false);
	});

	it('keeps a settled write recoverable until its invalidations are durable', async () => {
		const inner = memoryStorage();
		let rejectMarks = true;
		let failed = false;
		const storage: PersistentStorage = {
			...inner,
			commit(partition, put, remove) {
				if (rejectMarks && put.some(({ meta }) => meta.key === partition)) {
					failed = true;
					return Promise.reject(new Error('could not save invalidations'));
				}
				return inner.commit(partition, put, remove);
			},
		};
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: durable(storage) });
		await before.write(setRead, { id: 'a', read: true });
		await vi.waitFor(() => expect(failed).toBe(true));

		rejectMarks = false;
		const { remote } = restart(storage, first);
		await vi.waitFor(() => expect(remote.log).toEqual(['read receipt']));
		await saved();
		const again = restart(storage, remote);
		await saved();
		expect(again.remote.log).toEqual([]);
	});

	it('removes a settled write from the journal after a failed removal', async () => {
		const inner = memoryStorage();
		let failRemoval = true;
		const storage: PersistentStorage = {
			...inner,
			commit(partition, put, remove) {
				if (failRemoval && put.length === 0 && remove.length > 0) {
					failRemoval = false;
					return Promise.reject(new Error('quota exceeded'));
				}
				return inner.commit(partition, put, remove);
			},
		};
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: durable(storage) });
		await before.write(setRead, { id: 'a', read: true });
		await saved();
		expect(failRemoval).toBe(false);
		// Any later save retries the removal.
		await before.write(setRead, { id: 'b', read: true });
		await saved();

		const { remote } = restart(storage, first);
		await saved();
		expect(remote.log).toEqual([]);
	});

	it('marks a journaled write as passed where it is, once the lists are saved', async () => {
		const inner = memoryStorage();
		const commits: string[] = [];
		const storage: PersistentStorage = {
			...inner,
			commit(partition, put, remove) {
				const [journal] = listPartitions(inner);
				const name = [undefined, partition].includes(journal) ? 'journal' : 'lists';
				commits.push(`${name} +${put.length} -${remove.length}`);
				return inner.commit(partition, put, remove);
			},
		};
		const persisted = createPersistence(
			cache(storage, 'ada'),
			() => undefined,
			() => true,
		);
		const entry = (id: string) => ({ id, name: setRead.name, raw: { id, read: true } });
		for (const id of ['first', 'second', 'third']) await persisted.journal(entry(id));
		const [first, , third] = await persisted.recover();
		commits.length = 0;
		// The second write is confirmed, and passes the first.
		persisted.mark('list', {
			read: { version: '1', expire: Infinity },
			stored: { value: 1, savedAt: Date.now(), stale: false, span: null, tags: [] },
		});
		void persisted.journal({ ...entry('first'), passed: true });
		persisted.unjournal('second');
		await saved();
		expect(commits).toEqual(['lists +1 -0', 'journal +1 -1']);
		expect(await persisted.recover()).toEqual([{ ...first, passed: true }, third]);

		persisted.unjournal('first');
		void persisted.journal({ ...entry('first'), passed: true });
		await saved();
		expect(await persisted.recover()).toEqual([third]);
		await persisted.dispose();
	});

	it('journals only the writes it lists', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const before = createDataStore({
			transport: first.transport,
			persist: cache(storage, 'ada', { journal: { writes: [], receipt } }),
		});
		first.faults.lose = 'reply';
		await before.write(setRead, { id: 'a', read: true }).catch(() => {});
		await saved();

		const { remote } = restart(storage, first);
		await saved();
		expect(remote.log).toEqual([]);
	});

	it('forgets settled writes, and every write when the store is retired', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const before = createDataStore({ transport: first.transport, persist: durable(storage) });
		await before.write(setRead, { id: 'b', read: true });
		first.faults.lose = 'reply';
		await before.write(setRead, { id: 'c', read: true }).catch(() => {});
		before.retire();
		await saved();

		const { remote } = restart(storage, first);
		await saved();
		expect(remote.log).toEqual([]);
	});
});

describe('octane/data live updates and cache lifecycle', () => {
	/** The shelf's count, fresh for a minute, so a restored copy needs no request. */
	const tally = read({ name: 'count', output: count.output, fresh: 60_000 });

	/** A memory adapter whose commits wait while `held` and fail while `failing`. */
	function faultyStorage() {
		const inner = memoryStorage();
		const state = { held: null as Promise<void> | null, failing: false, commits: 0, clears: 0 };
		const storage: PersistentStorage = {
			...inner,
			async commit(partition, put, remove) {
				state.commits++;
				await state.held;
				if (state.failing) throw new Error('disk failed');
				return inner.commit(partition, put, remove);
			},
			async clear(partition) {
				state.clears++;
				if (state.failing) throw new Error('disk failed');
				return inner.clear(partition);
			},
		};
		return { inner, storage, state };
	}

	it('saves a published value, which a reopened store restores without loading', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		const shown = await value<Book[]>(before, shelf);
		const kelp = [{ id: 'd', title: 'Kelp', read: false }];
		await before.publish(shelf, undefined, kelp);
		expect(shown.handle.getSnapshot().value).toEqual(kelp);
		await saved();

		const remote = server(books());
		const after = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		expect((await value<Book[]>(after, shelf)).value).toEqual(kelp);
		expect(remote.log).toEqual([]);
	});

	it('keeps the saved value of a read whose published value is refused', async () => {
		const storage = memoryStorage();
		const first = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await value(first, shelf);
		await saved();

		// Nothing loaded the shelf in this session.
		const second = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await expect(second.publish(shelf, undefined, [{ id: 'd' }])).rejects.toBeDefined();
		await saved();

		const remote = server(books());
		const third = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		await value(third, shelf);
		expect(remote.log).toEqual([]);
	});

	it.each([
		['prefetch', 'a refused publication'],
		['prefetch', 'an invalidation'],
		['subscriber', 'an invalidation'],
		['subscriber', 'an invalidation by a tag the copy lacks'],
		['subscriber', 'an event for one of its rows'],
		['subscriber', 'an invalidated publication'],
		['subscriber', 'a refreshed publication'],
	] as const)(
		'keeps the saved value for a %s, as stale, when %s interrupts its restore and the reload fails',
		async (reader, change) => {
			const persist = cache(memoryStorage(), 'ada');
			const tagged = { ...shelf, tags: ['shelf'] };
			const before = createDataStore({ transport: server(books()).transport, persist });
			await before.prefetch(change.endsWith('lacks') ? shelf : tagged, undefined);
			await before.dispose();

			const key = Promise.withResolvers<string>();
			const offline = vi.fn<Transport>(() => Promise.reject(new Error('offline')));
			const store = createDataStore({
				transport: offline,
				persist: { ...persist, key: () => key.promise },
			});
			const stop = reader === 'subscriber' ? store.read(tagged).subscribe(() => {}) : () => {};
			const waiting = reader === 'prefetch' ? store.prefetch(tagged, undefined) : undefined;
			if (change === 'an event for one of its rows')
				receive(store, [{ put: Book, value: { id: 'a', title: 'Wild Seed', read: false } }]);
			else {
				const published = change.endsWith('publication')
					? store.publish(tagged, undefined, change.startsWith('an ') ? books() : [{ id: 'd' }])
					: undefined;
				published?.catch(() => {});
				if (change === 'a refreshed publication') void store.read(tagged).refresh();
				else if (change !== 'a refused publication') store.invalidate(['shelf']);
			}
			await vi.waitFor(() => expect(offline).toHaveBeenCalled());
			await waiting;
			key.resolve(KEY);
			await saved();
			stop();
			await store.dispose();

			const after = createDataStore({ transport: offline, persist });
			await after.prefetch(tagged, undefined);
			expect(after.read(tagged).getSnapshot()).toMatchObject({ value: books(), stale: true });
			await after.dispose();
		},
	);

	it('restores a value as stale after a tag that looks like a read was invalidated', async () => {
		const persist = cache(memoryStorage(), 'ada');
		const tagged = { ...shelf, tags: ['project\nwire:7'] };
		const before = createDataStore({ transport: server(books()).transport, persist });
		await before.prefetch(tagged, undefined);
		await before.dispose();

		const other = createDataStore({ transport: () => new Promise(() => {}), persist });
		other.invalidate(tagged.tags);
		await saved();
		await other.dispose();

		const after = createDataStore({ transport: () => new Promise(() => {}), persist });
		after.read({ ...tagged, fresh: Infinity }).subscribe(() => {});
		await vi.waitFor(() =>
			expect(after.read(tagged).getSnapshot()).toMatchObject({ value: books(), stale: true }),
		);
		await after.dispose();
	});

	it('remembers that a read without a value was refreshed only while it has an older copy', async () => {
		const storage = memoryStorage();
		const commits = vi.spyOn(storage, 'commit');
		const online = server(books()).transport;
		const offline: Transport = () => Promise.reject(new Error('offline'));
		const session = async (
			transport: Transport,
			step: (store: ReturnType<typeof createDataStore>) => unknown,
			key: PersistOptions['key'] = KEY,
		) => {
			commits.mockClear();
			const store = createDataStore({ transport, persist: cache(storage, 'ada', { key }) });
			await step(store);
			await vi.waitFor(() => expect(commits).toHaveBeenCalled());
			await store.dispose();
		};
		/** The size of the saved marks, which are kept under their partition's own name. */
		const marks = async () => {
			await session(online, (store) => store.invalidate(['count']));
			const [partition, [item]] = commits.mock.lastCall!;
			expect(item!.meta.key).toBe(partition);
			return item!.meta.size;
		};
		const load = () => session(online, (store) => store.read(shelf).refresh());
		const size = await marks();

		// Inputs that never load, such as words typed over in a search, leave nothing behind.
		const found = read({
			name: 'found',
			input: schema<string>((v) => typeof v === 'string'),
			output: bookList,
		});
		await session(offline, async (store) => {
			for (const word of ['s', 'se', 'sea']) {
				await store.prefetch(found, word);
				await store.read(found, word).refresh();
			}
		});
		expect(await marks()).toBe(size);

		await load();
		const key = Promise.withResolvers<string>();
		await session(
			offline,
			async (store) => {
				const waiting = store.prefetch(shelf, undefined);
				store.publish(shelf, undefined, [{ id: 'd' }] as Book[]).catch(() => {});
				await waiting;
				key.resolve(KEY);
			},
			() => key.promise,
		);
		expect(await marks()).toBeGreaterThan(size);

		await load();
		expect(await marks()).toBe(size);
	});

	it.each(['restore', 'paused restore', 'fetch'])(
		'erases a read while its %s is in flight, and keeps the others',
		async (pending) => {
			const storage = memoryStorage();
			const first = createDataStore({
				transport: server(books()).transport,
				persist: cache(storage, 'ada'),
			});
			await value(first, shelf);
			await value(first, tally);
			await saved();

			const remote = server(books());
			const store = createDataStore({
				transport: remote.transport,
				persist: cache(storage, 'ada'),
			});
			const handle = store.read(shelf, undefined);
			const restored = Promise.withResolvers<{ value: Book[] }>();
			if (pending === 'fetch') await value(store, shelf);
			else {
				const validate = vi
					.spyOn(shelf.output['~standard'], 'validate')
					.mockReturnValueOnce(restored.promise);
				handle.subscribe(() => {}, { fetch: pending === 'restore' });
				await vi.waitFor(() => expect(validate).toHaveBeenCalledWith(books()));
			}
			const release = remote.hold();
			if (pending === 'fetch') void handle.refresh();
			await store.forget(shelf, undefined);
			restored.resolve({ value: books() });
			release();
			await saved();
			expect(handle.getSnapshot().status).toBe('pending');

			const next = server(books());
			const after = createDataStore({ transport: next.transport, persist: cache(storage, 'ada') });
			expect((await value<number>(after, tally)).value).toBe(3);
			await value(after, shelf);
			expect(next.log).toEqual(['read shelf']);
		},
	);

	it('reports a storage failure to the caller that erases a read', async () => {
		const { storage, state } = faultyStorage();
		const store = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await value(store, shelf);
		await saved();
		state.failing = true;
		await expect(store.forget(shelf, undefined)).rejects.toThrow('disk failed');
	});

	it('empties the partition before awaited retirement settles, after a save in flight', async () => {
		const { inner, storage, state } = faultyStorage();
		const remote = server(books());
		const store = createDataStore({
			transport: remote.transport,
			persist: cache(storage, 'ada', { journal: { writes: [setRead], receipt } }),
		});
		// A value, an uncertain journaled write, and a stale mark: one in each partition.
		const shown = await value(store, shelf);
		remote.faults.lose = 'reply';
		await store.write(setRead, { id: 'a', read: true }).catch(() => {});
		store.invalidate(['count']);
		const partitions = await vi.waitFor(() => {
			const ready = listPartitions(inner);
			expect(ready).toHaveLength(3);
			return ready;
		});

		let release!: () => void;
		state.held = new Promise((resolve) => (release = resolve));
		const commits = state.commits;
		await shown.handle.refresh();
		await vi.waitFor(() => expect(state.commits).toBe(commits + 1));
		const retiring = store.retire();
		expect(store.retire()).toBe(retiring);
		release();
		await retiring;
		for (const partition of partitions) expect(await storage.index(partition)).toEqual([]);
		expect(state.clears).toBe(3);
	});

	it('reports a failed retirement cleanup to every caller that awaits it', async () => {
		const { storage, state } = faultyStorage();
		const store = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await value(store, shelf);
		await saved();
		state.failing = true;
		const retiring = store.retire();
		await expect(retiring).rejects.toThrow('disk failed');
		await expect(store.retire()).rejects.toThrow('disk failed');
		expect(state.clears).toBe(3);

		// One that does not wait is not told.
		const other = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'grace'),
		});
		void other.retire();
		await saved();
	});

	it.each([
		['an empty key', ''],
		['a key shorter than 16 bytes', 'fifteen bytes!!'],
		['8 random bytes', crypto.getRandomValues(new Uint8Array(8))],
	])('refuses %s when the store is made', (_, key) => {
		const persist = { ...cache(memoryStorage(), 'ada'), key };
		const transport = server(books()).transport;
		expect(() => createDataStore({ transport, persist })).toThrow(/at least 16 bytes/);
		// A tab with an owner, which keeps no cache of its own until it has to.
		const { port1, port2 } = new MessageChannel();
		expect(() => createReplica(port2, { persist, contracts: [shelf] })).toThrow(
			/at least 16 bytes/,
		);
		port1.close();
		port2.close();
	});

	it('saves with a key of 16 random bytes', async () => {
		const storage = memoryStorage();
		const persist = { ...cache(storage, 'ada'), key: crypto.getRandomValues(new Uint8Array(16)) };
		const before = createDataStore({ transport: server(books()).transport, persist });
		await before.prefetch(shelf, undefined);
		await before.dispose();
		const remote = server(books());
		const after = createDataStore({ transport: remote.transport, persist });
		expect((await value<Book[]>(after, shelf)).value).toEqual(books());
		expect(remote.log).toEqual([]);
	});

	it('keeps values in memory only when a key from a function is too short', async () => {
		const storage = memoryStorage();
		const persist = { ...cache(storage, 'ada'), key: async () => 'short' };
		const before = createDataStore({ transport: server(books()).transport, persist });
		await value(before, shelf);
		await saved();
		await before.dispose();
		expect(listPartitions(storage)).toEqual([]);
	});

	it('derives its keys from a non-exportable CryptoKey, which only the same key opens', async () => {
		const opaque = () =>
			crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), 'HKDF', false, [
				'deriveKey',
			]);
		const key = await opaque();
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada', { key }),
		});
		await value(before, shelf);
		await saved();

		// A worker reopening the same handle, through a provider.
		const same = server(books());
		const after = createDataStore({
			transport: same.transport,
			persist: cache(storage, 'ada', { key: async () => key }),
		});
		await value(after, shelf);
		expect(same.log).toEqual([]);

		const other = server(books());
		const stranger = createDataStore({
			transport: other.transport,
			persist: cache(storage, 'ada', { key: await opaque() }),
		});
		await value(stranger, shelf);
		expect(other.log).toEqual(['read shelf']);
	});
});

describe('octane/data feeds across restarts', () => {
	const bookChanges = feed({
		name: 'books.changes',
		event: schema<Book>(isBook),
		changes: (book) => ({ put: Book, value: book }),
		covers: ['book'],
	});

	/** A feed source with retained history: a connection resumes after its cursor. */
	function history() {
		const events: Book[] = [];
		const cursors: Array<string | null> = [];
		let wake = () => {};
		const listener: Listener = (request, signal) => ({
			async *[Symbol.asyncIterator](): AsyncGenerator<FeedFrame> {
				cursors.push(request.cursor);
				let seen = request.cursor === null ? events.length : Number(request.cursor);
				yield { cursor: String(seen) };
				while (!signal.aborted) {
					while (seen < events.length) {
						const event = events[seen++];
						yield { event, id: String(seen), cursor: String(seen) };
					}
					await new Promise<void>((resolve) => {
						wake = resolve;
						signal.addEventListener('abort', () => resolve(), { once: true });
					});
				}
			},
		});
		return { listener, cursors, publish: (book: Book) => (events.push(book), wake()) };
	}

	const durable = (storage: PersistentStorage) =>
		cache(storage, 'ada', { journal: { writes: [setRead], receipt } });

	it('reloads a covered legacy read first observed after its feed connects with new input keys', async () => {
		const storage = memoryStorage();
		const legacy = createPersistence(
			cache(storage, 'ada'),
			() => ({
				read: shelf,
				stored: { value: books(), savedAt: Date.now(), stale: false, span: null, tags: ['book'] },
			}),
			() => false,
		);
		// The previous format gave Map and {} the same key, even though their feeds can differ.
		legacy.mark('shelf\nundefined');
		legacy.keepCursor('books.changes\n{}', '0');
		await vi.waitFor(() => expect(listPartitions(storage)).toHaveLength(2));

		const feedLog = history();
		const remote = server(books());
		remote.books[0].title = 'New edition';
		feedLog.publish(remote.books[0]);
		const store = createDataStore({
			transport: remote.transport,
			persist: cache(storage, 'ada'),
			listen: feedLog.listener,
		});
		const byFilter = feed({
			name: bookChanges.name,
			event: bookChanges.event,
			covers: bookChanges.covers,
			changes: (book) => ({ put: Book, value: book }),
			params: schema<Map<string, string>>((value) => value instanceof Map),
		});
		const stop = listen(store, byFilter, new Map([['section', 'fiction']])).subscribe(() => {});
		await vi.waitFor(() => expect(feedLog.cursors).toEqual([null]));
		const shown = await value<Book[]>(store, shelf);
		expect(shown.value.map((book) => book.title)).toContain('New edition');
		expect(remote.log).toEqual(['read shelf']);
		stop();
		shown.stop();
		await store.retire();
	});

	it('waits for the durable cursor when a new observer replaces one during restoration', async () => {
		const storage = memoryStorage();
		const feedLog = history();
		const remote = server(books());
		const first = createDataStore({
			transport: remote.transport,
			persist: cache(storage, 'ada'),
			listen: feedLog.listener,
		});
		const stop = listen(first, bookChanges).subscribe(() => {});
		await vi.waitFor(() => expect(feedLog.cursors).toEqual([null]));
		await saved();
		stop();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const waiting = vi.fn(async (partition: string) => {
			await gate;
			return storage.index(partition);
		});
		const after = createDataStore({
			transport: remote.transport,
			persist: cache({ ...storage, index: waiting }, 'ada'),
			listen: feedLog.listener,
		});
		const handle = listen(after, bookChanges);
		const leave = handle.subscribe(() => {});
		await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
		leave();
		const finish = handle.subscribe(() => {});
		release();
		await vi.waitFor(() => expect(feedLog.cursors).toEqual([null, '0']));
		finish();
		await after.retire();
	});

	it.each([
		{ page: 'first', savedCursor: 'second', observedEarly: false, mismatch: true },
		{ page: 'second', savedCursor: 'first', observedEarly: true, mismatch: true },
		{ page: 'equal', savedCursor: 'equal', observedEarly: false, mismatch: false },
		{ page: 'page', savedCursor: 'saved', observedEarly: true, mismatch: true, cancel: true },
	])(
		'reconciles page cursor $page with saved cursor $savedCursor',
		async ({ page, savedCursor, observedEarly, mismatch, cancel = false }) => {
			const persist = cache(memoryStorage(), 'ada');
			const rendering = createDataStore({
				feeds: [bookChanges],
				transport: async (request) => ({
					ok: true,
					value: request.kind === 'position' ? page : request.name === 'shelf' ? books() : 42,
				}),
			});
			await Promise.all([
				rendering.prefetch(shelf, undefined),
				rendering.prefetch(count, undefined),
			]);
			const positions: Array<string | null> = [];
			const source = (position: string | null): Listener =>
				async function* (request, signal) {
					positions.push(request.cursor);
					if (position !== null) yield { cursor: position };
					if (!signal.aborted)
						await new Promise<void>((resolve) =>
							signal.addEventListener('abort', () => resolve(), { once: true }),
						);
				};
			const previous = createDataStore({
				transport: server(books()).transport,
				persist,
				listen: source(savedCursor),
			});
			const previousFeed = listen(previous, bookChanges);
			const stop = previousFeed.subscribe(() => {});
			await vi.waitFor(() => expect(previousFeed.getSnapshot().status).toBe('live'));
			await saved();
			stop();
			const remote = server(books());
			remote.books[0]!.title = 'Current';
			let release!: () => void;
			const gate = new Promise<void>((resolve) => (release = resolve));
			const storage = {
				...persist.storage,
				async index(partition: string) {
					await gate;
					return persist.storage.index(partition);
				},
			};
			const client = createDataStore({
				transport: remote.transport,
				persist: { ...persist, storage },
				seed: rendering.dehydrate(),
				listen: source(observedEarly ? null : page),
			});
			if (observedEarly) stops.push(client.read(shelf, undefined).subscribe(() => {}));
			const connected = listen(client, bookChanges);
			// A fresh subscriber joins while the first subscriber's cursor lookup is pending.
			connected.subscribe(() => {})();
			if (cancel) {
				release();
				// This unseeded read waits on the same pending index before reaching the server.
				await client.prefetch(read({ name: 'serial', output: count.output }), undefined);
				expect(remote.log).toEqual(['read serial']);
				expect(positions).toEqual([null]);
				remote.log.length = 0;
			}
			stops.push(connected.subscribe(() => {}));
			release();
			await vi.waitFor(() => expect(positions).toEqual([null, page]));

			const list = client.read(shelf, undefined);
			if (!observedEarly) stops.push(list.subscribe(() => {}));
			await vi.waitFor(() =>
				expect(list.getSnapshot().value?.[0]?.title).toBe(mismatch ? 'Current' : 'Kindred'),
			);
			const other = client.read(count, undefined);
			stops.push(other.subscribe(() => {}));
			expect(other.getSnapshot().value).toBe(42);
			await saved();
			expect(remote.log).toEqual(mismatch ? ['read shelf'] : []);

			// A session without another server seed resumes even if the source was idle or only echoed.
			const restarted = createDataStore({
				transport: remote.transport,
				persist,
				listen: source(null),
			});
			stops.push(listen(restarted, bookChanges).subscribe(() => {}));
			await vi.waitFor(() => expect(positions).toEqual([null, page, page]));
		},
	);

	it('keeps a server-invalidated seed stale when an unrelated feed also invalidates lazy reads', async () => {
		const tally = read({ name: 'count', output: count.output, tags: ['total'], fresh: Infinity });
		const rendering = createDataStore({ transport: server(books()).transport });
		await rendering.prefetch(tally, undefined);
		rendering.invalidate(['total']);

		const remote = server([]);
		const client = createDataStore({ transport: remote.transport, seed: rendering.dehydrate() });
		client.invalidate(['book']);
		const handle = client.read(tally, undefined);
		expect(handle.getSnapshot()).toMatchObject({ value: 3, stale: true });
		stops.push(handle.subscribe(() => {}));
		await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(0));
		expect(remote.log).toEqual(['read count']);
	});

	it.each(['entity update', 'read replacement'])(
		'keeps a late server-seeded read current after a replayed %s',
		async (change) => {
			const remote = server(books());
			const rendering = createDataStore({ transport: remote.transport });
			await rendering.prefetch(shelf, undefined);
			await rendering.prefetch(count, undefined);
			const seed = rendering.dehydrate();
			const renamed = { ...remote.books[0]!, title: 'Current' };
			remote.books[0] = renamed;
			remote.log.length = 0;
			const stream = feed({
				name: 'changes',
				event: schema<Book>(isBook),
				covers: ['book'],
				changes: (book) =>
					change === 'entity update'
						? { put: Book, value: book }
						: { read: shelf, input: undefined, value: [book] },
			});
			let applied = false;
			const client = createDataStore({
				transport: remote.transport,
				seed,
				listen: async function* (_, signal) {
					yield { event: renamed, cursor: 'next' };
					applied = true;
					await new Promise<void>((resolve) =>
						signal.addEventListener('abort', () => resolve(), { once: true }),
					);
				},
			});
			stops.push(listen(client, stream).subscribe(() => {}));
			await vi.waitFor(() => expect(applied).toBe(true));

			const shown = client.read(shelf, undefined);
			stops.push(shown.subscribe(() => {}));
			await vi.waitFor(() => expect(shown.getSnapshot().value?.[0]?.title).toBe('Current'));
			const other = client.read(count, undefined);
			stops.push(other.subscribe(() => {}));
			expect(other.getSnapshot().value).toBe(3);
			await saved();
			expect(remote.log).toEqual(['read shelf']);
		},
	);

	it('catches up after a restart on what it missed: a rename shows and a refused write rolls back, with nothing reloaded', async () => {
		const storage = memoryStorage();
		const feedLog = history();
		const first = server(books());
		const before = createDataStore({
			transport: first.transport,
			persist: durable(storage),
			listen: feedLog.listener,
		});
		await value(before, shelf);
		const stop = listen(before, bookChanges).subscribe(() => {});
		await vi.waitFor(() => expect(feedLog.cursors).toEqual([null]));
		// A bookmark that never reached the server, so its outcome is unknown.
		first.faults.lose = 'request';
		await expect(before.write(setRead, { id: 'a', read: true })).rejects.toThrow(/unknown/);
		await saved();
		stop();

		// While the page is closed, the book is renamed; the bookmark never arrived.
		const renamed = { id: 'b', title: 'Piranesi, revised', read: false };
		first.books[1] = renamed;
		feedLog.publish(renamed);

		const remote = server(first.books, first.applied);
		const store = createDataStore({
			transport: remote.transport,
			persist: durable(storage),
			listen: feedLog.listener,
		});
		const shown = await value<Book[]>(store, shelf);
		stops.push(listen(store, bookChanges).subscribe(() => {}));
		await vi.waitFor(() =>
			expect(shown.handle.getSnapshot().value!.map((book) => book.title)).toContain(
				'Piranesi, revised',
			),
		);
		await vi.waitFor(() => expect(shown.handle.getSnapshot().value![0]!.read).toBe(false));
		// It resumed after the cursor the first session saved, and loaded only the receipt.
		expect(feedLog.cursors).toEqual([null, '0']);
		expect(remote.log).toEqual(['read receipt']);
		shown.stop();
	});

	it.each(['offline', 'evicted', 'reopened', 'superseded', 'forgotten'] as const)(
		'recovers a failed feed value commit after the read is %s',
		async (caseName) => {
			const inner = memoryStorage();
			let failValues = false;
			let failed = false;
			let resolveCommit!: () => void;
			const release = new Promise<void>((resolve) => (resolveCommit = resolve));
			let retried!: () => void;
			const nextCheckpoint = new Promise<void>((resolve) => (retried = resolve));
			const storage: PersistentStorage = {
				...inner,
				commit(partition, put, remove) {
					if (
						failValues &&
						put.some(({ meta, value }) => value !== undefined && meta.key !== partition)
					) {
						failed = true;
						return release.then(() => {
							throw new Error('value store unavailable');
						});
					}
					const committed = inner.commit(partition, put, remove);
					if (failed && put.some(({ meta }) => meta.key === partition))
						void committed.then(retried);
					return committed;
				},
			};
			const collection = read({
				name: shelf.name,
				output: shelf.output,
				fresh: 60_000,
				keep: 0,
			});
			const replacements = feed({
				name: 'first-book',
				event: schema<Book>(isBook),
				changes: (book) => ({ read: collection, input: undefined, value: [book] }),
				covers: [],
			});
			const feedLog = history();
			const remote = server(books());
			const open = () =>
				createDataStore({
					transport: remote.transport,
					persist: cache(storage, 'ada'),
					listen: feedLog.listener,
				});
			const before = open();
			const original = await value<Book[]>(before, collection);
			const stop = listen(before, replacements).subscribe(() => {});
			await vi.waitFor(() => expect(feedLog.cursors).toEqual([null]));
			await saved();

			failValues = true;
			const renamed = { ...books()[0]!, title: 'New title' };
			feedLog.publish(renamed);
			await vi.waitFor(() => expect(original.handle.getSnapshot().value![0]).toEqual(renamed));
			await vi.waitFor(() => expect(failed).toBe(true));
			let expected = renamed;
			let cursor = '1';
			if (caseName === 'superseded') {
				expected = { ...renamed, title: 'Later title' };
				feedLog.publish(expected);
				await vi.waitFor(() => expect(original.handle.getSnapshot().value![0]).toEqual(expected));
				cursor = '2';
			}
			stop();
			if (caseName === 'offline') {
				resolveCommit();
				await saved();
				const after = open();
				const shown = await value<Book[]>(after, collection);
				stops.push(listen(after, replacements).subscribe(() => {}));
				await vi.waitFor(() => expect(feedLog.cursors).toEqual([null, '0']));
				await vi.waitFor(() => expect(shown.handle.getSnapshot().value![0]).toEqual(renamed));
				return;
			}

			if (caseName !== 'superseded') {
				original.stop();
				await vi.waitFor(() => expect(original.handle.getSnapshot().status).toBe('pending'));
			}
			if (caseName === 'reopened') {
				const shown = await value<Book[]>(before, collection);
				expect(shown.value[0]).toEqual(renamed);
			}
			const forgotten = caseName === 'forgotten' ? before.forget(collection, undefined) : undefined;
			failValues = false;
			resolveCommit();
			await forgotten;
			await nextCheckpoint;
			const after = open();
			stops.push(listen(after, replacements).subscribe(() => {}));
			await vi.waitFor(() => expect(feedLog.cursors).toEqual([null, cursor]));
			remote.log.length = 0;
			const restored = await value<Book[]>(after, collection);
			expect(restored.value[0]).toEqual(caseName === 'forgotten' ? books()[0] : expected);
			expect(remote.log).toEqual(caseName === 'forgotten' ? ['read shelf'] : []);
		},
	);

	it('restores both reads as fresh when one replica applies shared events later', async () => {
		const storage = memoryStorage();
		const persist = cache(storage, 'ada');
		const remote = server(books());
		const log = history();
		const owner = createDataOwner({
			transport: remote.transport,
			listen: log.listener,
			persist: () => persist,
		});
		const reads = [shelf, unread];
		const replicas = await Promise.all(
			reads.map(async (contract) => {
				const { port1, port2 } = new MessageChannel();
				owner.connect(port1);
				const store = createReplica(port2, { persist, contracts: [...reads, bookChanges] });
				const shown = await value<Book[]>(store, contract);
				const events = listen(store, bookChanges);
				stops.push(
					events.subscribe(() => {}),
					shown.stop,
					() => port1.close(),
				);
				await vi.waitFor(() => expect(events.getSnapshot().status).toBe('live'));
				return { store, shown };
			}),
		);
		const validate = Promise.withResolvers<{ value: Book }>();
		vi.spyOn(bookChanges.event['~standard'], 'validate').mockReturnValueOnce(validate.promise);
		const first = { ...books()[0]!, title: 'First' };
		log.publish(first);
		log.publish({ ...first, title: 'New' });
		await vi.waitFor(() =>
			expect(
				replicas.some(({ shown }) => shown.handle.getSnapshot().value?.[0]?.title === 'New'),
			).toBe(true),
		);
		validate.resolve({ value: first });
		for (const { shown } of replicas)
			await vi.waitFor(() => expect(shown.handle.getSnapshot().value?.[0]?.title).toBe('New'));
		await Promise.all(replicas.map(({ store }) => store.dispose()));
		await saved();

		const next = createDataStore({ transport: remote.transport, persist });
		for (const handle of [next.read(shelf), next.read(unread, undefined)]) {
			stops.push(handle.subscribe(() => {}, { fetch: false }));
			await vi.waitFor(() => expect(handle.getSnapshot().value?.[0]?.title).toBe('New'));
			expect(handle.getSnapshot().stale).toBe(false);
		}
		await next.dispose();
	});

	it('restores stale a saved value that missed an event because it was not in memory', async () => {
		const storage = memoryStorage();
		const feedLog = history();
		const first = server(books());
		// An earlier session saved the shelf.
		const earlier = createDataStore({ transport: first.transport, persist: cache(storage, 'ada') });
		(await value(earlier, shelf)).stop();
		await saved();

		const before = createDataStore({
			transport: first.transport,
			persist: cache(storage, 'ada'),
			listen: feedLog.listener,
		});
		const shownBefore = await value<Book[]>(before, unread, undefined);
		stops.push(listen(before, bookChanges).subscribe(() => {}));
		await vi.waitFor(() => expect(feedLog.cursors).toEqual([null]));
		await saved();

		// This session never loaded the shelf, so only the unread list takes the rename.
		const renamed = { id: 'b', title: 'Piranesi, revised', read: false };
		first.books[1] = renamed;
		feedLog.publish(renamed);
		await vi.waitFor(() =>
			expect(shownBefore.handle.getSnapshot().value!.map((book) => book.title)).toContain(
				'Piranesi, revised',
			),
		);
		await saved();

		const remote = server(first.books);
		const store = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
		const unreadAfter = await value<Book[]>(store, unread, undefined);
		const shelfAfter = await value<Book[]>(store, shelf);
		await vi.waitFor(() =>
			expect(shelfAfter.handle.getSnapshot().value!.map((book) => book.title)).toContain(
				'Piranesi, revised',
			),
		);
		// The unread list was saved with the rename; the shelf, saved before it, reloaded.
		expect(unreadAfter.value.map((book) => book.title)).toContain('Piranesi, revised');
		expect(remote.log).toEqual(['read shelf']);
		unreadAfter.stop();
		shelfAfter.stop();
	});
});

const stops: Array<() => void> = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

describe('octane/data persistence through a shared owner', () => {
	const contracts = [shelf, count, tally, unread, setRead, receipt];
	const journal = { writes: [setRead], receipt };
	const closing: Array<() => void> = [];
	afterEach(() => {
		for (const close of closing.splice(0)) close();
	});

	/** An owner that keeps the account's cache in `storage`. */
	const ownerOver = (storage: PersistentStorage, remote: ReturnType<typeof server>) =>
		createDataOwner({ transport: remote.transport, persist: () => cache(storage, 'ada') });

	/** A tab of `owner`, whose own cache, used only on its own, is `tabStorage`. */
	function tab(
		owner: DataOwner,
		tabStorage: PersistentStorage,
		list = contracts,
		transport?: (request: DataRequest) => Promise<DataReply>,
	) {
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		const store = createReplica(channel.port2, {
			fallbackOwner: transport && (() => createDataOwner({ transport })),
			persist: cache(tabStorage, 'ada', { journal }),
			contracts: list,
		});
		closing.push(() => (channel.port1.close(), channel.port2.close()));
		return store;
	}

	describe.each([
		['a store', false],
		['a tab of a shared owner', true],
	] as const)('while %s validates a saved value', (_, shared) => {
		/** A new session over what an earlier one saved of `contract`, held as it validates it. */
		async function restoring<C extends typeof shelf | typeof unread>(contract: C) {
			const storage = memoryStorage();
			const remote = server(books());
			const { transport } = remote;
			const before = createDataStore({ transport, persist: cache(storage, 'ada') });
			await before.prefetch(contract as typeof shelf, undefined);
			await before.dispose();
			remote.log.length = 0;

			const held = heldValidation(contract);
			const store = shared
				? tab(ownerOver(storage, remote), storage, [held.contract] as any)
				: createDataStore({ transport, persist: cache(storage, 'ada') });
			stops.push(held.release, () => void store.dispose());
			const restored = store.prefetch(held.contract as typeof shelf, undefined);
			await held.entered;
			const snapshot = () => store.read(held.contract as typeof shelf).getSnapshot();
			return { store, remote, held, restored, snapshot };
		}

		it.each([
			{ name: 'shelf', contract: shelf },
			{ name: 'unread', contract: unread },
		])('reloads $name after an invalidation of its entity', async ({ contract }) => {
			const { store, remote, held, restored, snapshot } = await restoring(contract);
			remote.books[0]!.title = 'New';
			store.invalidate(['book']);
			held.release();
			await restored;
			expect(snapshot()).toMatchObject({ stale: true });
			await store.prefetch(held.contract as typeof shelf, undefined);
			expect(snapshot()).toMatchObject({ stale: false });
			expect(snapshot().value![0]).toMatchObject({ id: 'a', title: 'New' });
			expect(remote.log).toEqual([`read ${contract.name}`]);
		});

		it('keeps the value after an invalidation of another tag', async () => {
			const { store, remote, held, restored, snapshot } = await restoring(shelf);
			store.invalidate(['other']);
			held.release();
			await restored;
			await store.prefetch(held.contract, undefined);
			expect(snapshot()).toMatchObject({ stale: false });
			expect(remote.log).toEqual([]);
		});
	});

	it.each(['before edit', 'queued', 'committed'])(
		'does not let a partial edit hide a peer change missed by an evicted read (%s)',
		async (when) => {
			const storage = memoryStorage();
			const remote = server(books());
			const { arrived, validate, changes, listener } = delayedChange('book');
			const owner = createDataOwner({
				transport: remote.transport,
				persist: () => cache(storage, 'ada'),
				listen: listener,
			});
			const editor = tab(owner, memoryStorage());
			const peer = tab(owner, memoryStorage());
			const list = { ...shelf, keep: 0 };
			const shown = await value<Book[]>(editor, list);
			remote.books[0]!.read = true;
			if (when === 'before edit') {
				peer.invalidate(['book']);
				await peer.prefetch(count, undefined);
			} else {
				stops.push(listen(peer, changes).subscribe(() => {}));
				await arrived.promise;
			}
			const tasks: Array<() => void> = [];
			if (when === 'queued')
				vi.stubGlobal('scheduler', { postTask: (task: () => void) => tasks.push(task) });
			remote.books[1]!.read = true;
			receive(editor, [{ put: Book, value: remote.books[1]! }]);
			shown.stop();
			await vi.waitFor(() => expect(shown.handle.getSnapshot().status).toBe('pending'));
			if (when === 'committed') {
				await saved();
				const probe = createDataStore({
					transport: remote.transport,
					persist: cache(storage, 'ada'),
				});
				const handle = probe.read(shelf);
				stops.push(handle.subscribe(() => {}, { fetch: false }));
				await vi.waitFor(() => expect(handle.getSnapshot().value?.[1]?.read).toBe(true));
				await probe.dispose();
			}
			if (when !== 'before edit') {
				validate.resolve({ value: 3 });
				await peer.prefetch(secret, undefined);
			}
			await Promise.all([editor.dispose(), peer.dispose()]);
			vi.unstubAllGlobals();
			for (const task of tasks) task();
			await saved();

			const next = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
			await next.prefetch(shelf, undefined);
			await next.prefetch(shelf, undefined);
			expect(next.read(shelf).getSnapshot().value).toEqual(remote.books);
			await next.dispose();
		},
	);

	it.each(['feed edit', 'write reply'])(
		'restores a replica’s %s without reloading',
		async (change) => {
			vi.spyOn(Date, 'now').mockReturnValue(Date.now());
			const storage = memoryStorage();
			const remote = server(books());
			const store = tab(ownerOver(storage, remote), memoryStorage());
			const shown = await value<Book[]>(store, shelf);
			if (change === 'feed edit') {
				receive(store, [{ put: Book, value: { ...books()[0]!, read: true } }]);
			} else {
				await store.write(setRead, { id: 'a', read: true });
			}
			await saved();
			expect(shown.handle.getSnapshot().value?.[0]?.read).toBe(true);
			shown.stop();
			await store.dispose();

			const next = createDataStore({ transport: remote.transport, persist: cache(storage, 'ada') });
			const handle = next.read(shelf);
			const stop = handle.subscribe(() => {}, { fetch: false });
			await vi.waitFor(() => expect(handle.getSnapshot().value?.[0]?.read).toBe(true));
			expect(handle.getSnapshot().stale).toBe(false);
			stop();
			await next.dispose();
		},
	);

	it('bypasses a replica’s older saved read until the owner saves a live replacement', async () => {
		const storage = memoryStorage();
		const total = { ...count, fresh: Infinity, keep: 10 };
		const before = createDataStore({
			transport: server(books().slice(0, 1)).transport,
			persist: cache(storage, 'ada'),
		});
		await before.prefetch(total, undefined);
		await before.dispose();
		const remote = server(books());
		const client = tab(ownerOver(storage, remote), memoryStorage());
		const rendering = createDataStore({ transport: remote.transport });
		try {
			await rendering.prefetch(total, undefined);
			const page = read({
				name: 'page',
				input: schema<number>(Number.isInteger),
				output: count.output,
			});
			const ids = Array.from({ length: 512 }, (_, i) => i);
			await Promise.all(ids.map((id) => rendering.publish(page, id, id)));
			const handle = client.read(total);
			const pages = ids.map((id) => client.read(page, id));
			client.seedReceiver([handle, ...pages])(
				rendering.dehydrateReads([
					rendering.read(total),
					...ids.map((id) => rendering.read(page, id)),
				]),
			);
			expect(handle.getSnapshot().value).toBe(3);
			expect(pages[510]!.getSnapshot().value).toBe(510);
			expect(pages[511]!.getSnapshot().status).toBe('pending');
			await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('pending'));
			remote.books.pop();
			await client.prefetch(total, undefined);
			expect(client.read(total).getSnapshot().value).toBe(2);
			await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('pending'));
			await client.prefetch(total, undefined);
			expect(client.read(total).getSnapshot().value).toBe(2);
			expect(remote.log).toEqual(['read count', 'read count']);
		} finally {
			await client.dispose();
			await rendering.retire();
		}
	});

	it('restores the same cached read for concurrent offline replicas without fetching', async () => {
		const storage = memoryStorage();
		const before = createDataStore({
			transport: server(books()).transport,
			persist: cache(storage, 'ada'),
		});
		await before.prefetch(shelf, undefined);
		await before.dispose();
		const release = Promise.withResolvers<void>();
		let readers = 0;
		const delayed = {
			...storage,
			async get(partition: string, key: string) {
				if (partition !== key) {
					readers++;
					await release.promise;
				}
				return storage.get(partition, key);
			},
		};
		const remote = server(books());
		remote.faults.lose = 'request';
		const owner = ownerOver(delayed, remote);
		const one = tab(owner, memoryStorage());
		const two = tab(owner, memoryStorage());
		const handles = [one.read(shelf), two.read(shelf)];
		const unsubscribes = handles.map((handle) => handle.subscribe(() => {}));
		await vi.waitFor(() => expect(readers).toBe(2));
		release.resolve();
		await vi.waitFor(() =>
			expect(handles.map((handle) => handle.getSnapshot().value)).toEqual([books(), books()]),
		);
		expect(remote.log).toEqual([]);
		for (const unsubscribe of unsubscribes) unsubscribe();
		await Promise.all([one.dispose(), two.dispose()]);
	});

	it('saves one cache for every tab through the owner, which a tab after a restart starts from', async () => {
		const storage = memoryStorage();
		const tabStorage = memoryStorage();
		const first = server(books());
		const owner = ownerOver(storage, first);
		const [one, two] = [tab(owner, tabStorage), tab(owner, tabStorage)];
		await value(one, shelf);
		await value(two, count);
		await saved();
		// Only the owner writes; neither tab keeps a cache of its own.
		expect(listPartitions(storage).length).toBeGreaterThan(0);
		expect(listPartitions(tabStorage)).toEqual([]);

		const remote = server(first.books);
		const restarted = tab(ownerOver(storage, remote), tabStorage);
		expect((await value<Book[]>(restarted, shelf)).value).toHaveLength(3);
		expect(remote.log).toEqual([]);
	});

	/** A tab of `owner`, and everything it posts to it, as the text a structured clone carries. */
	function watchedTab(owner: DataOwner) {
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		closing.push(() => (channel.port1.close(), channel.port2.close()));
		const posted: string[] = [];
		const port: OwnerPort = {
			postMessage(message) {
				posted.push(JSON.stringify(message));
				channel.port2.postMessage(message);
			},
			addEventListener: (type, listener) => channel.port2.addEventListener(type, listener),
			start: () => channel.port2.start(),
		};
		const store = createReplica(port, {
			persist: cache(memoryStorage(), 'ada', { journal }),
			contracts,
		});
		return { store, posted };
	}

	it('saves a value a tab validated unchanged from the owner’s copy, so no tab sends it back', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const owner = ownerOver(storage, first);
		const [one, two] = [watchedTab(owner), watchedTab(owner)];
		await value(one.store, shelf);
		const other = await value<Book[]>(two.store, shelf);
		// The first tab asks for the newer value; the second is told it.
		first.books[0]!.title = 'Beloved';
		await one.store.read(shelf).refresh();
		await vi.waitFor(() => expect(other.handle.getSnapshot().value![0]!.title).toBe('Beloved'));
		await saved();
		for (const message of [...one.posted, ...two.posted])
			expect(message).not.toMatch(/Kindred|Beloved/);

		const remote = server(first.books);
		const restarted = tab(ownerOver(storage, remote), memoryStorage());
		expect((await value<Book[]>(restarted, shelf)).value[0]!.title).toBe('Beloved');
		expect(remote.log).toEqual([]);
	});

	it('saves a value a tab validated when a newer reply that no tab can save lands before it does', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const held: Array<(reply: DataReply) => void> = [];
		let holding = false;
		const owner = createDataOwner({
			transport: (request) =>
				holding ? new Promise((resolve) => held.push(resolve)) : first.transport(request),
			persist: () => cache(storage, 'ada'),
		});
		const [one, two] = [tab(owner, memoryStorage()), tab(owner, memoryStorage())];
		const shown = await value<Book[]>(one, shelf);
		await value(two, shelf);
		// The second tab has asked for the read before, so its reload below is a request of its own.
		await two.read(shelf).refresh();
		await saved();

		holding = true;
		const older = one.read(shelf).refresh();
		await vi.waitFor(() => expect(held).toHaveLength(1));
		const newer = two.read(shelf).refresh();
		await vi.waitFor(() => expect(held).toHaveLength(2));
		// Both replies land before either tab has saved; the newer one fails every tab's validation.
		held[0]!({ ok: true, value: [{ id: 'a', title: 'Beloved', read: false }] });
		held[1]!({ ok: true, value: [{ id: 'a' }] });
		await Promise.allSettled([older, newer]);
		await saved();
		expect(shown.handle.getSnapshot().value![0]!.title).toBe('Beloved');

		const remote = server(first.books);
		const restarted = tab(ownerOver(storage, remote), memoryStorage());
		// The value the first tab still shows is the one the next session starts from.
		expect((await value<Book[]>(restarted, shelf)).value[0]!.title).toBe('Beloved');
		expect(remote.log).toEqual([]);
	});

	it('saves the newer of two replies that land before either is saved, and no tab sends it back', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const held: Array<(reply: DataReply) => void> = [];
		let holding = false;
		const owner = createDataOwner({
			transport: (request) =>
				holding ? new Promise((resolve) => held.push(resolve)) : first.transport(request),
			persist: () => cache(storage, 'ada'),
		});
		const [one, two] = [watchedTab(owner), watchedTab(owner)];
		const shown = await value<Book[]>(one.store, shelf);
		await value(two.store, shelf);
		// The second tab has asked for the read before, so its reload below is a request of its own.
		await two.store.read(shelf).refresh();
		await saved();

		holding = true;
		const older = one.store.read(shelf).refresh();
		await vi.waitFor(() => expect(held).toHaveLength(1));
		const newer = two.store.read(shelf).refresh();
		await vi.waitFor(() => expect(held).toHaveLength(2));
		// Both replies land before either tab has saved; each tab validates them unchanged.
		held[0]!({ ok: true, value: [{ id: 'a', title: 'Beloved', read: false }] });
		held[1]!({ ok: true, value: [{ id: 'a', title: 'Jazz', read: false }] });
		await Promise.all([older, newer]);
		await vi.waitFor(() => expect(shown.handle.getSnapshot().value![0]!.title).toBe('Jazz'));
		await saved();
		for (const message of [...one.posted, ...two.posted])
			expect(message).not.toMatch(/Beloved|Jazz/);

		const remote = server(first.books);
		const restarted = tab(ownerOver(storage, remote), memoryStorage());
		expect((await value<Book[]>(restarted, shelf)).value[0]!.title).toBe('Jazz');
		expect(remote.log).toEqual([]);
	});

	it('saves the representation a tab’s validator returned, where it is not the owner’s', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const store = tab(ownerOver(storage, first), memoryStorage());
		expect((await value(store, tally)).value).toEqual({ checked: 1 });
		await saved();

		const remote = server(first.books);
		const restarted = tab(ownerOver(storage, remote), memoryStorage());
		// A restored value is validated again: it was saved as the tab validated it.
		expect((await value(restarted, tally)).value).toEqual({ checked: 2 });
		expect(remote.log).toEqual([]);
	});

	it('recovers the journal in one tab after a restart, looking each write up once', async () => {
		const storage = memoryStorage();
		const tabStorage = memoryStorage();
		const first = server(books());
		const before = tab(ownerOver(storage, first), tabStorage);
		await value(before, shelf);
		first.faults.lose = 'reply';
		await expect(before.write(setRead, { id: 'a', read: true })).rejects.toThrow(/unknown/);
		await saved();

		const remote = server(first.books, first.applied);
		const owner = ownerOver(storage, remote);
		const [one, two] = [tab(owner, tabStorage), tab(owner, tabStorage)];
		await value(one, shelf);
		await value(two, shelf);
		await vi.waitFor(() => expect(remote.log).toContain('read receipt'));
		await saved();
		expect(remote.log.filter((entry) => entry === 'read receipt')).toEqual(['read receipt']);
		expect(listPartitions(tabStorage)).toEqual([]);
	});

	it('clears the account’s cache when a tab signs it out', async () => {
		const storage = memoryStorage();
		const first = server(books());
		const store = tab(ownerOver(storage, first), memoryStorage());
		await value(store, shelf);
		await saved();
		await store.retire();
		await saved();
		const left = await Promise.all(
			listPartitions(storage).map((partition) => storage.index(partition)),
		);
		expect(left.flat()).toEqual([]);
	});

	it('keeps a cache of its own in a tab with no owner', async () => {
		const tabStorage = memoryStorage();
		const first = server(books());
		const store = createReplica(null, {
			fallbackOwner: () => createDataOwner({ transport: first.transport }),
			persist: cache(tabStorage, 'ada', { journal }),
			contracts,
		});
		closing.push(() => void store.retire());
		await value(store, shelf);
		await store.write(setRead, { id: 'a', read: true });
		await saved();
		expect(listPartitions(tabStorage).length).toBeGreaterThan(0);
		expect(first.log).toContain('write setRead');
	});

	it('ends a journal recovery cleanly when the account signs out before the owner answers', async () => {
		const channel = new MessageChannel();
		closing.push(() => (channel.port1.close(), channel.port2.close()));
		// An owner that accepts the tab, then never answers its persistence calls.
		channel.port1.onmessage = ({ data }) => {
			if (data.t === 'hello') channel.port1.postMessage({ t: 'live' });
		};
		const unhandled = vi.fn();
		process.on('unhandledRejection', unhandled);
		closing.push(() => process.off('unhandledRejection', unhandled));
		const store = createReplica(channel.port2, {
			persist: cache(memoryStorage(), 'ada', { journal }),
			contracts,
		});
		await saved();
		channel.port1.postMessage({ t: 'retired' });
		await vi.waitFor(() => expect(store.retired).toBe(true));
		await saved();
		expect(unhandled).not.toHaveBeenCalled();
	});

	/**
	 * The account's data worker, over `storage`: the first tab to connect starts it, and
	 * after `crash` the next tab to connect starts another, as the browser does.
	 */
	function crashingWorker(
		storage: PersistentStorage,
		transport: (request: DataRequest) => Promise<DataReply>,
	) {
		let worker: { owner: DataOwner; ports: MessagePort[] } | null = null;
		vi.stubGlobal(
			'SharedWorker',
			class extends EventTarget {
				port: MessagePort;
				constructor() {
					super();
					worker ??= {
						owner: createDataOwner({ transport, persist: () => cache(storage, 'ada') }),
						ports: [],
					};
					const channel = new MessageChannel();
					worker.owner.connect(channel.port1);
					worker.ports.push(channel.port1);
					this.port = channel.port2;
					closing.push(() => (channel.port1.close(), channel.port2.close()));
				}
			},
		);
		return {
			open() {
				const store = createReplica(sharedOwner('ada')!, {
					persist: cache(memoryStorage(), 'ada', { journal }),
					contracts,
				});
				closing.push(() => void store.retire());
				return store;
			},
			/** End the worker; each tab notices within three heartbeats, and starts another. */
			async crash() {
				for (const port of worker!.ports) port.close();
				worker = null;
				await vi.advanceTimersByTimeAsync(20_000);
			},
		};
	}

	it.each([
		['never reached the server rolls back', 'request', false],
		['the server applied is confirmed', 'reply', true],
	] as const)(
		'settles a write in flight when the worker crashed by its receipt, in every tab: one that %s',
		async (_, lost, applied) => {
			vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
			const storage = memoryStorage();
			const remote = server(books());
			let hung = false;
			const worker = crashingWorker(storage, async (request) => {
				if (request.kind !== 'write' || hung) return remote.transport(request);
				// The worker crashes with the write in flight, before or after the server applies it.
				if (lost === 'reply') await remote.transport(request);
				hung = true;
				return new Promise<DataReply>(() => {});
			});
			const [one, two] = [worker.open(), worker.open()];
			const shown = [await value<Book[]>(one, shelf), await value<Book[]>(two, shelf)];
			const readA = () => shown.map(({ handle }) => handle.getSnapshot().value![0]!.read);

			const write = one.write(setRead, { id: 'a', read: true }).catch((error: unknown) => error);
			await vi.waitFor(() => expect(hung).toBe(true));
			expect(readA()).toEqual([true, true]);
			const persisted = createPersistence(
				cache(storage, 'ada'),
				() => undefined,
				() => false,
			);
			expect(await persisted.recover()).toHaveLength(1);
			await worker.crash();

			expect(await write).toBeInstanceOf(DataUncertainError);
			await vi.waitFor(() => expect(remote.log).toContain('read receipt'));
			await vi.waitFor(() => expect(readA()).toEqual([applied, applied]));
			// Both tabs settled by one lookup, and nothing was sent again.
			expect(remote.log.filter((entry) => entry === 'read receipt')).toHaveLength(1);
			expect(remote.log.filter((entry) => entry === 'write setRead')).toHaveLength(applied ? 1 : 0);

			// Wait for the journal removal to reach durable storage before restarting again.
			vi.useRealTimers();
			await vi.waitFor(async () => expect(await persisted.recover()).toEqual([]));
			const after = server(remote.books, remote.applied);
			const restarted = tab(ownerOver(storage, after), memoryStorage());
			expect((await value<Book[]>(restarted, shelf)).value[0]!.read).toBe(applied);
			await saved();
			expect(after.log).not.toContain('read receipt');
		},
	);

	it('leaves a write in flight to its tab when a tab opened after a crash recovers the journal', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		const remote = server(books());
		let sent = false;
		const worker = crashingWorker(memoryStorage(), (request) => {
			sent ||= request.kind === 'write';
			return remote.transport(request);
		});
		const one = worker.open();
		const { handle } = await value<Book[]>(one, shelf);
		await worker.crash();

		// The new worker has not recovered the journal: the next tab to open does.
		const release = remote.hold('write');
		const write = one.write(setRead, { id: 'a', read: true });
		// Journaled before it is sent.
		await vi.waitFor(() => expect(sent).toBe(true));
		const two = worker.open();
		await value(two, shelf);
		release();
		await write;
		expect(handle.getSnapshot().value![0]!.read).toBe(true);
		expect(remote.log).not.toContain('read receipt');
	});

	it('never opens the local cache in a tab the owner refuses', async () => {
		const storage = memoryStorage();
		const tabStorage = memoryStorage();
		const first = server(books());
		const owner = ownerOver(storage, first);
		await value(tab(owner, tabStorage), count);
		const other = tab(owner, tabStorage, [shelf, count], first.transport);
		await vi.waitFor(() => expect(other.retired).toBe(true));
		expect(listPartitions(tabStorage)).toHaveLength(0);
	});
});
