/**
 * A catalog search whose server answers in parts: provisional results while a
 * request runs, a confirmed page with a cursor for the next, and requests that
 * stop once nothing shows them.
 */
import * as devalue from 'devalue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createDataOwner,
	createDataStore,
	createReplica,
	entity,
	memoryStorage,
	pages,
	read,
	receive,
	view,
	write,
	type DataReply,
	type DataStore,
	type PageCursor,
	type PersistOptions,
	type ReadSnapshot,
	type StandardSchema,
	type Transport,
} from '../src/data/index.js';
import { internals } from '../src/data/store.js';
import { schema, Todo } from './_data-todos.js';

interface Book {
	id: string;
	title: string;
}
/** One page of results, and the cursor of the page after it. */
interface Shelf {
	books: Book[];
	next: string | null;
}
interface Query {
	q: string;
	after?: string;
}

const Book = entity(
	'book',
	schema<Book>((value) => typeof value?.id === 'string'),
);
const isShelf = (value: any) =>
	Array.isArray(value?.books) && value.books.every((book: any) => typeof book?.title === 'string');
const query = schema<Query>((value) => typeof value?.q === 'string');
const search = read({
	name: 'catalog.search',
	input: query,
	output: schema<Shelf>(isShelf),
	tags: ['catalog'],
	cancel: true,
});
/** The same search, kept running whoever watches. */
const lookup = read({ name: 'catalog.lookup', input: query, output: search.output });
/** The same search again, whose values are current for a minute. */
const settledSearch = read({
	name: 'catalog.settled',
	input: query,
	output: search.output,
	fresh: 60_000,
});

const restock = write({ name: 'catalog.restock', input: query, invalidates: ['catalog'] });

const byCursor: PageCursor<Query, Shelf, Book> = {
	rows: (shelf) => shelf.books,
	next: (shelf, input) => (shelf.next ? { ...input, after: shelf.next } : null),
};

const shelf = (titles: string[], next: string | null = null): Shelf => ({
	books: titles.map((title) => ({ id: title, title })),
	next,
});
const titles = (handle: { getSnapshot(): { value: unknown } }) => {
	const value = handle.getSnapshot().value as Shelf | Book[] | undefined;
	return (Array.isArray(value) ? value : value?.books)?.map((book) => book.title);
};

/** A request the test answers by hand. */
interface Call {
	readonly input: Query;
	readonly signal: AbortSignal;
	/** Whether the store gave the transport a way to send previews. */
	readonly previews: boolean;
	preview(value: unknown): void;
	finish(value: unknown, refreshed?: (DataReply & { ok: true })['refreshed']): void;
	fail(): void;
}

/**
 * A catalog server: every request waits for the test to preview, finish or
 * fail it. A `deaf` one carries on with a request it was told to stop.
 */
function catalog(deaf = false) {
	const calls: Call[] = [];
	const transport: Transport = (request, signal, preview) =>
		new Promise<DataReply>((resolve, reject) => {
			if (!deaf) signal.addEventListener('abort', () => reject(signal.reason), { once: true });
			calls.push({
				input: request.input as Query,
				signal,
				previews: preview !== undefined,
				preview: (value) => preview?.(value),
				finish: (value, refreshed = []) => resolve({ ok: true, value, refreshed }),
				fail: () => reject(new Error('interrupted')),
			});
		});
	const call = async (index: number) => {
		await vi.waitFor(() => expect(calls.length).toBeGreaterThan(index));
		return calls[index]!;
	};
	return { calls, call, transport };
}

const quiet = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const loaded = (handle: { getSnapshot(): { status: string; preview: boolean } }) =>
	vi.waitFor(() => expect(handle.getSnapshot()).toMatchObject({ status: 'ready', preview: false }));

describe('octane/data previews', () => {
	it('shows each preview, then the reply, to one subscriber with no empty snapshot between', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const found = store.read(search, { q: 'fern' });
		const seen: ReadSnapshot<Shelf>[] = [];
		found.subscribe(() => seen.push(found.getSnapshot()));

		const request = await server.call(0);
		request.preview(shelf(['Fern Atlas', 'Ferns of the Nroth']));
		// A provisional value is a value to show, and is not a reload of one.
		expect(found.getSnapshot()).toMatchObject({
			status: 'ready',
			preview: true,
			refreshing: false,
		});
		request.preview(shelf(['Fern Atlas', 'Ferns of the Nroth', 'Fern Gardens']));

		// The reply corrects a title the previews carried.
		request.finish(shelf(['Fern Atlas', 'Ferns of the North', 'Fern Gardens', 'Tree Ferns']));
		await loaded(found);
		expect(seen.map((snapshot) => snapshot.value?.books.map((book) => book.title))).toEqual([
			undefined,
			['Fern Atlas', 'Ferns of the Nroth'],
			['Fern Atlas', 'Ferns of the Nroth', 'Fern Gardens'],
			['Fern Atlas', 'Ferns of the North', 'Fern Gardens', 'Tree Ferns'],
		]);
		expect(seen.map((snapshot) => snapshot.preview)).toEqual([false, true, true, false]);
	});

	it('keeps a preview out of the seed and out of storage', async () => {
		const server = catalog();
		const storage = memoryStorage();
		let saved = 0;
		const persist: PersistOptions = {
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
		const store = createDataStore({ transport: server.transport, persist });
		const found = store.read(search, { q: 'fern' });
		found.subscribe(() => {});

		const request = await server.call(0);
		request.preview(shelf(['Fern Atlas']));
		expect(titles(found)).toEqual(['Fern Atlas']);
		await quiet(30);
		expect(saved).toBe(0);
		expect((devalue.parse(store.dehydrate()) as { reads: unknown[] }).reads).toEqual([]);

		request.finish(shelf(['Fern Atlas', 'Tree Ferns']));
		await vi.waitFor(() => expect(saved).toBe(1));
		expect((devalue.parse(store.dehydrate()) as { reads: unknown[] }).reads).toHaveLength(1);
	});

	it('removes the preview when the load fails, and loads again when asked to', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const found = store.read(search, { q: 'fern' });
		found.subscribe(() => {});

		(await server.call(0)).preview(shelf(['Fern Atlas']));
		server.calls[0]!.fail();
		await vi.waitFor(() => expect(found.getSnapshot().status).toBe('error'));
		expect(found.getSnapshot()).toMatchObject({ value: undefined, preview: false });
		// A failed read waits to be asked again.
		await quiet();
		expect(server.calls).toHaveLength(1);

		const retried = found.refresh();
		(await server.call(1)).finish(shelf(['Fern Atlas', 'Tree Ferns']));
		await retried;
		expect(titles(found)).toEqual(['Fern Atlas', 'Tree Ferns']);
		expect(found.getSnapshot().error).toBeUndefined();
	});

	it('keeps a confirmed value on screen through a reload’s previews and its failure', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const found = store.read(search, { q: 'fern' });
		found.subscribe(() => {});
		(await server.call(0)).finish(shelf(['Fern Atlas', 'Tree Ferns']));
		await loaded(found);

		const reloading = found.refresh();
		(await server.call(1)).preview(shelf(['Fern Atlas']));
		expect(found.getSnapshot()).toMatchObject({ preview: false, refreshing: true });
		expect(titles(found)).toEqual(['Fern Atlas', 'Tree Ferns']);

		server.calls[1]!.fail();
		await reloading;
		expect(found.getSnapshot()).toMatchObject({ status: 'ready', preview: false });
		expect(found.getSnapshot().error).toBeInstanceOf(Error);
		expect(titles(found)).toEqual(['Fern Atlas', 'Tree Ferns']);
	});

	it('shows previews in the order they were sent, and the reply over one still validating', async () => {
		// A validator that answers after as long as the value asks.
		const slow: StandardSchema<unknown, Shelf & { wait: number }> = {
			'~standard': {
				version: 1,
				vendor: 'test',
				validate: (value) =>
					new Promise((resolve) =>
						setTimeout(
							() => resolve({ value: value as Shelf & { wait: number } }),
							(value as { wait: number }).wait,
						),
					),
			},
		};
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		// Its value is shown for 600 ms from its request, after which only what the next load sends is.
		const found = store.read(read({ name: 'catalog.slow', output: slow, expire: 600 }));
		const seen: unknown[] = [];
		found.subscribe(() => seen.push(titles(found)));

		const request = await server.call(0);
		request.preview({ ...shelf(['First']), wait: 30 });
		request.preview({ ...shelf(['Second']), wait: 0 });
		await vi.waitFor(() => expect(titles(found)).toEqual(['Second']));
		// The first preview validates last, and is older than the one shown.
		await quiet(50);
		expect(titles(found)).toEqual(['Second']);

		request.preview({ ...shelf(['Third']), wait: 40 });
		request.finish({ ...shelf(['Final']), wait: 0 });
		await loaded(found);
		// Once the value expires, no preview of the load that confirmed it is left to show.
		await server.call(1);
		expect(found.getSnapshot()).toMatchObject({ status: 'pending', preview: false });
		expect(seen).toEqual([undefined, ['Second'], ['Final'], undefined]);
	});

	it('tells a reader when the reply confirms the very value it previewed', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		// A read whose value is current once confirmed, so nothing else about it changes.
		const found = store.read(settledSearch, { q: 'fern' });
		const seen: boolean[] = [];
		found.subscribe(() => seen.push(found.getSnapshot().preview));

		const whole = shelf(['Fern Atlas']);
		const request = await server.call(0);
		request.preview(whole);
		request.finish(whole);
		await loaded(found);
		expect(seen).toEqual([false, true, false]);
	});

	it('shows nothing for a preview its schema refuses', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const found = store.read(search, { q: 'fern' });
		found.subscribe(() => {});

		const request = await server.call(0);
		request.preview({ books: 'none' });
		expect(found.getSnapshot()).toMatchObject({ status: 'pending', preview: false });
		request.finish(shelf(['Fern Atlas']));
		await loaded(found);
		expect(titles(found)).toEqual(['Fern Atlas']);
	});

	it('ignores the previews and the reply of a load another has replaced', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const found = store.read(lookup, { q: 'fern' });
		found.subscribe(() => {});

		const first = await server.call(0);
		first.preview(shelf(['Fern Atlas']));
		store.invalidate([lookup.name]);
		void found.refresh();
		// The load that replaced it starts with no preview of its own.
		expect(found.getSnapshot()).toMatchObject({ status: 'pending', preview: false });
		const second = await server.call(1);
		first.preview(shelf(['Late']));
		first.finish(shelf(['Late']));
		await quiet();
		expect(found.getSnapshot().status).toBe('pending');

		second.finish(shelf(['Fern Atlas', 'Tree Ferns']));
		await loaded(found);
		expect(titles(found)).toEqual(['Fern Atlas', 'Tree Ferns']);
	});

	it.each(['prefetch', 'refresh'])(
		'stops the replaced load and settles a %s when a subscriber throws as the preview clears',
		async (method) => {
			const server = catalog(true);
			const store = createDataStore({ transport: server.transport });
			const input = { q: 'fern' };
			const found = store.read(search, input);
			const notify = vi.fn();
			const stop = found.subscribe(notify);
			const waiting = method === 'prefetch' ? store.prefetch(search, input) : found.refresh();
			const seen = waiting.then(() => titles(found));
			const replaced = await server.call(0);
			replaced.preview(shelf(['Preview']));
			notify.mockImplementationOnce(() => {
				throw new Error('subscriber');
			});

			expect(() => store.invalidate(['catalog'])).toThrow('subscriber');
			expect(replaced.signal.aborted).toBe(true);
			(await server.call(1)).finish(shelf(['Fern Atlas']));
			expect(await seen).toEqual(['Fern Atlas']);
			stop();
			await store.dispose();
		},
	);

	it('gives a view no way to preview, since its rows need the bounds of its reply', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		store
			.read(view({ name: 'todos.all', of: Todo, order: [['title', 'asc']] }))
			.subscribe(() => {});
		store.read(search, { q: 'fern' }).subscribe(() => {});
		await server.call(1);
		expect(server.calls.map((call) => call.previews)).toEqual([false, true]);
	});
});

describe('octane/data reads that cancel', () => {
	it('stops a load when its last fetching observer leaves, and not before', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const fern = store.read(search, { q: 'fern' });
		const stopFirst = fern.subscribe(() => {});
		const stopSecond = fern.subscribe(() => {});
		const stopPaused = fern.subscribe(() => {}, { fetch: false });
		const request = await server.call(0);
		request.preview(shelf(['Fern Atlas']));

		stopFirst();
		expect(request.signal.aborted).toBe(false);
		stopSecond();
		expect(request.signal.aborted).toBe(true);
		expect(fern.getSnapshot()).toMatchObject({ status: 'pending', preview: false });
		stopPaused();

		// What arrives late changes nothing, here or for a later reader.
		request.preview(shelf(['Late']));
		request.finish(shelf(['Late']));
		await quiet();
		expect(fern.getSnapshot().status).toBe('pending');

		fern.subscribe(() => {});
		(await server.call(1)).finish(shelf(['Fern Atlas', 'Tree Ferns']));
		await loaded(fern);
		expect(titles(fern)).toEqual(['Fern Atlas', 'Tree Ferns']);
	});

	it('leaves a load running while a prefetch or a refresh waits on it', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const fern = store.read(search, { q: 'fern' });
		const stop = fern.subscribe(() => {});
		const fetched = store.prefetch(search, { q: 'fern' });
		stop();
		const request = await server.call(0);
		expect(request.signal.aborted).toBe(false);
		request.finish(shelf(['Fern Atlas']));
		await fetched;
		expect(titles(fern)).toEqual(['Fern Atlas']);

		const stopAgain = fern.subscribe(() => {});
		const refreshed = fern.refresh();
		stopAgain();
		const again = await server.call(1);
		expect(again.signal.aborted).toBe(false);
		again.finish(shelf(['Fern Atlas', 'Tree Ferns']));
		await refreshed;
		expect(titles(fern)).toEqual(['Fern Atlas', 'Tree Ferns']);

		// The load after one that was waited on stops as any other does.
		store.invalidate(['catalog']);
		const stopLast = fern.subscribe(() => {});
		const last = await server.call(2);
		stopLast();
		expect(last.signal.aborted).toBe(true);
	});

	it.each([
		['one its transport stops', false],
		['one that never answers', true],
	])('keeps a prefetch waiting for the load that replaces %s', async (_, deaf) => {
		const server = catalog(deaf);
		const store = createDataStore({ transport: server.transport });
		const input = { q: 'fern' };
		const books = { ...search, entities: (found: Shelf) => Book.from(found.books) };
		const found = store.read(books, input);
		const stop = found.subscribe(() => {});
		const settled = vi.fn();
		const waiting = store.prefetch(books, input).then(settled);
		await server.call(0);

		// The prefetch wants each replacement too, so it outlives the last subscriber.
		store.invalidate(['catalog']);
		await server.call(1);
		await quiet();
		expect(settled).not.toHaveBeenCalled();
		store.invalidate(['catalog']);
		stop();
		const last = await server.call(2);
		await quiet();
		expect(settled).not.toHaveBeenCalled();
		expect(last.signal.aborted).toBe(false);
		last.finish(shelf(['Fern Atlas']));
		await waiting;
		expect(titles(found)).toEqual(['Fern Atlas']);
		await store.dispose();
	});

	it.each(['publish', 'receive'])(
		'finishes a prefetch once %s supplies the value its load was for',
		async (source) => {
			const server = catalog(true);
			const store = createDataStore({ transport: server.transport });
			const input = { q: 'fern' };
			const found = store.read(search, input);
			const waiting = store.prefetch(search, input).then(() => titles(found));
			const replaced = await server.call(0);
			const value = shelf(['Published']);
			if (source === 'publish') await store.publish(search, input, value);
			else receive(store, [{ read: search, input, value }]);

			expect(await waiting).toEqual(['Published']);
			replaced.finish(shelf(['Fern Atlas']));
			await quiet();
			expect(titles(found)).toEqual(['Published']);
			expect(server.calls).toHaveLength(1);
			await store.dispose();
		},
	);

	it.each([
		['valid', 'nothing', shelf(['Restocked']), ['Restocked'], 2],
		['invalid', 'nothing', { books: null }, ['Fern Atlas'], 3],
		['valid', 'an invalidation', shelf(['Restocked']), ['Fern Atlas'], 3],
		['valid', 'forget()', shelf(['Restocked']), undefined, 2],
		['invalid', 'a fence', { books: null }, ['Fern Atlas'], 3],
	] as const)(
		"keeps a prefetch waiting for a read in a write's reply: %s value, interrupted by %s",
		async (_, interruption, value, expected, requests) => {
			const server = catalog();
			const store = createDataStore({ transport: server.transport });
			const input = { q: 'fern' };
			const checking = Promise.withResolvers<void>();
			const slow: typeof search = {
				...search,
				output: {
					'~standard': {
						...search.output['~standard'],
						validate: (value) =>
							checking.promise.then(() => search.output['~standard'].validate(value)),
					},
				},
			};
			const found = store.read(slow, input);
			const stop = found.subscribe(() => {});
			const settled = vi.fn();
			const waiting = store.prefetch(slow, input).then(() => settled(titles(found)));
			await server.call(0);
			const restocked = store.write(restock, input);
			const reply = await server.call(1);
			// The page that showed it is gone before the reply arrives.
			stop();
			reply.finish(undefined, [{ name: search.name, input, value }]);
			await restocked;
			await quiet();
			expect(settled).not.toHaveBeenCalled();

			if (interruption === 'an invalidation') store.invalidate(['catalog']);
			if (interruption === 'forget()') void store.forget(slow, input);
			if (interruption === 'a fence') internals.get(store)!.fence(true);
			checking.resolve();
			if (interruption === 'a fence') {
				await quiet();
				expect(settled).not.toHaveBeenCalled();
				expect(server.calls).toHaveLength(2);
				internals.get(store)!.fence(false);
			}
			if (requests === 3) (await server.call(2)).finish(shelf(['Fern Atlas']));
			await waiting;
			expect(settled).toHaveBeenCalledWith(expected);
			await quiet();
			expect(server.calls).toHaveLength(requests);
			await store.dispose();
		},
	);

	it.each([true, false])(
		'loads again for a prefetch when the publication that replaced its load is refused (observed: %s)',
		async (observed) => {
			const server = catalog(true);
			const store = createDataStore({ transport: server.transport });
			const input = { q: 'fern' };
			const found = store.read(search, input);
			const stop = found.subscribe(() => {}, { fetch: observed });
			const waiting = store.prefetch(search, input).then(() => titles(found));
			await server.call(0);
			await expect(store.publish(search, input, null as never)).rejects.toThrow();
			(await server.call(1)).finish(shelf(['Fern Atlas']));
			expect(await waiting).toEqual(['Fern Atlas']);
			stop();
			await store.dispose();
		},
	);

	it.each([
		['read that cancels', search, false],
		['read that cancels, with a paused reader', search, true],
		['read that does not cancel', { ...search, cancel: false }, false],
	])(
		'loads again for a prefetch no one observes when a %s is invalidated',
		async (_, contract, paused) => {
			const server = catalog(true);
			const store = createDataStore({ transport: server.transport });
			const input = { q: 'fern' };
			const found = store.read(contract, input);
			if (paused) found.subscribe(() => {}, { fetch: false });
			const waiting = store.prefetch(contract, input);
			expect(store.prefetch(contract, input)).toBe(waiting);
			const settled = vi.fn();
			void waiting.then(settled);
			const replaced = await server.call(0);
			store.invalidate(['catalog']);
			const reload = await server.call(1);
			const later = store.prefetch(contract, input);
			expect(store.prefetch(contract, input)).toBe(later);
			replaced.finish(shelf(['Old']));
			await quiet();
			expect(settled).not.toHaveBeenCalled();
			reload.finish(shelf(['Fern Atlas']));
			await Promise.all([waiting, later]);
			expect(titles(found)).toEqual(['Fern Atlas']);

			// Nothing waits on it now.
			store.invalidate(['catalog']);
			await quiet();
			expect(server.calls).toHaveLength(2);
			await store.dispose();
		},
	);

	it.each([
		['once', true],
		['once', false],
		['every time', true],
		['every time', false],
	])(
		'loads for a prefetch whose own notification invalidates the read %s (cancel: %s)',
		async (times, cancel) => {
			const server = catalog(true);
			const store = createDataStore({ transport: server.transport });
			const input = { q: 'fern' };
			const contract = { ...search, cancel };
			await store.publish(contract, input, shelf(['Old']));
			const found = store.read(contract, input);
			const notified = vi.fn(() => {
				if (times === 'every time' || notified.mock.calls.length === 1)
					store.invalidate(['catalog']);
			});
			const stop = found.subscribe(notified, { fetch: false });
			const waiting = store.prefetch(contract, input);
			expect(notified).toHaveBeenCalled();
			(await server.call(0)).finish(shelf(['Fern Atlas']));
			await waiting;
			expect(titles(found)).toEqual(['Fern Atlas']);
			await quiet();
			expect(server.calls).toHaveLength(1);
			stop();
			await store.dispose();
		},
	);

	it.each(['forget', 'dispose', 'retire', 'refuse'] as const)(
		'ends a prefetch without another load when its read is stopped by %s',
		async (how) => {
			const input = { q: 'fern' };
			for (const during of ['notification', 'request']) {
				const server = catalog(true);
				const store = createDataStore({ transport: server.transport });
				await store.publish(search, input, shelf(['Old']));
				const found = store.read(search, input);
				const end = async () => {
					if (how === 'dispose' || how === 'retire') return void store[how]();
					if (how === 'refuse') return (await server.call(0)).fail();
					void store.forget(search, input);
					store.invalidate(['catalog']);
				};
				const stop = found.subscribe(
					() => {
						stop();
						if (during === 'notification') void end();
					},
					{ fetch: false },
				);
				const waiting = store.prefetch(search, input);
				if (during === 'request') {
					await server.call(0);
					await end();
				}
				await waiting;
				await quiet();
				expect(server.calls).toHaveLength(during === 'request' || how === 'refuse' ? 1 : 0);
				await store.dispose();
			}
		},
	);

	it('keeps the replacement a prefetch waits for when its first notification removes the last subscriber', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const input = { q: 'fern' };
		const found = store.read(search, input);
		const notify = vi.fn();
		const stop = found.subscribe(notify);
		const waiting = store.prefetch(search, input).then(() => titles(found));
		(await server.call(0)).preview(shelf(['Preview']));
		notify.mockClear();
		notify.mockImplementationOnce(stop);
		store.invalidate(['catalog']);
		expect(notify).toHaveBeenCalledTimes(1);
		(await server.call(1)).finish(shelf(['Fern Atlas']));
		expect(await waiting).toEqual(['Fern Atlas']);
		await store.dispose();
	});

	it.each(['leaves', 'throws'])(
		'keeps the load a prefetch starts only while it waits when the last subscriber %s',
		async (action) => {
			const server = catalog();
			const store = createDataStore({ transport: server.transport });
			const input = { q: 'fern' };
			await store.publish(search, input, shelf(['Old']));
			store.invalidate(['catalog']);
			const found = store.read(search, input);
			const notify = vi.fn();
			const stop = found.subscribe(notify);
			(await server.call(0)).fail();
			await vi.waitFor(() => expect(found.getSnapshot().refreshing).toBe(false));
			notify.mockClear();
			if (action === 'leaves') {
				notify.mockImplementationOnce(stop);
				const waiting = store.prefetch(search, input);
				expect(notify).toHaveBeenCalledTimes(1);
				(await server.call(1)).finish(shelf(['Fern Atlas']));
				await waiting;
				expect(titles(found)).toEqual(['Fern Atlas']);
			} else {
				notify.mockImplementationOnce(() => {
					throw new Error('subscriber');
				});
				expect(() => store.prefetch(search, input)).toThrow('subscriber');
				const { signal } = await server.call(1);
				stop();
				expect(signal.aborted).toBe(true);
			}
			await store.dispose();
		},
	);

	it('keeps the confirmed value when its reload is stopped', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const fern = store.read(search, { q: 'fern' });
		const stop = fern.subscribe(() => {});
		(await server.call(0)).finish(shelf(['Fern Atlas']));
		await loaded(fern);

		store.invalidate(['catalog']);
		const reload = await server.call(1);
		stop();
		expect(reload.signal.aborted).toBe(true);
		expect(fern.getSnapshot()).toMatchObject({ status: 'ready', refreshing: false, stale: true });
		expect(titles(fern)).toEqual(['Fern Atlas']);
	});

	it('leaves the load of a read that does not cancel running with no observer', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const fern = store.read(lookup, { q: 'fern' });
		const stop = fern.subscribe(() => {});
		const request = await server.call(0);
		stop();
		expect(request.signal.aborted).toBe(false);
		request.finish(shelf(['Fern Atlas']));
		await loaded(fern);
	});

	it('starts no load for a read let go while its saved value was looked up, unless one is waited on', async () => {
		const server = catalog();
		const store = createDataStore({
			transport: server.transport,
			persist: {
				partition: 'ada',
				key: 'a session secret of at least sixteen bytes',
				storage: memoryStorage(),
			},
		});
		store.read(search, { q: 'fern' }).subscribe(() => {})();
		await quiet(30);
		expect(server.calls).toHaveLength(0);

		// A prefetch that began with the lookup holds the load the lookup leads to.
		const fetched = store.prefetch(search, { q: 'moss' });
		const stop = store.read(search, { q: 'moss' }).subscribe(() => {});
		const request = await server.call(0);
		expect(request.input).toEqual({ q: 'moss' });
		stop();
		expect(request.signal.aborted).toBe(false);
		request.finish(shelf(['Moss Field Guide']));
		await fetched;
		expect(titles(store.read(search, { q: 'moss' }))).toEqual(['Moss Field Guide']);
	});
});

describe('octane/data progressive reads through a shared owner', () => {
	const closers: Array<() => void> = [];
	afterEach(() => {
		for (const close of closers.splice(0)) close();
	});

	/** An owner over `transport`, and `count` tabs sharing it. */
	function tabs(transport: Transport, count: number): DataStore[] {
		const owner = createDataOwner({ transport });
		return Array.from({ length: count }, () => {
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			const store = createReplica(channel.port2, { contracts: [search, lookup] });
			closers.push(() => {
				void store.retire();
				channel.port1.close();
				channel.port2.close();
			});
			return store;
		});
	}

	it('hides a wrapped replica’s failed cursor refresh until the owner confirms', async () => {
		const server = catalog();
		const store = new Proxy(tabs(server.transport, 1)[0]!, {});
		const list = pages(store, search, { q: 'fern' }, byCursor);
		let shown = list.getSnapshot();
		list.subscribe(() => (shown = list.getSnapshot()));
		(await server.call(0)).finish(shelf(['Fern Atlas']));
		await loaded(list);

		const refresh = list.refresh();
		(await server.call(1)).fail();
		await refresh;
		const held = shown;
		expect(held.error).toBeDefined();
		expect(titles(list)).toEqual(['Fern Atlas']);

		document.dispatchEvent(new Event('freeze'));
		expect(shown).toMatchObject({ status: 'pending', value: undefined, error: undefined });
		expect(list.getSnapshot()).toBe(shown);
		document.dispatchEvent(new Event('resume'));
		await vi.waitFor(() => expect(shown).toEqual(held));
	});

	it('shows a preview in each tab waiting on the read, and in one that joins after it', async () => {
		const server = catalog();
		const [first, second] = tabs(server.transport, 2);
		const one = first!.read(search, { q: 'fern' });
		one.subscribe(() => {});
		const request = await server.call(0);
		request.preview(shelf(['Fern Atlas']));
		await vi.waitFor(() => expect(titles(one)).toEqual(['Fern Atlas']));

		// The second tab joins the request in flight, and starts from its newest preview.
		const two = second!.read(search, { q: 'fern' });
		two.subscribe(() => {});
		await vi.waitFor(() => expect(titles(two)).toEqual(['Fern Atlas']));
		expect(two.getSnapshot().preview).toBe(true);

		request.preview(shelf(['Fern Atlas', 'Fern Gardens']));
		await vi.waitFor(() => {
			expect(titles(one)).toEqual(['Fern Atlas', 'Fern Gardens']);
			expect(titles(two)).toEqual(['Fern Atlas', 'Fern Gardens']);
		});

		request.finish(shelf(['Fern Atlas', 'Fern Gardens', 'Tree Ferns']));
		await Promise.all([loaded(one), loaded(two)]);
		expect(titles(two)).toEqual(['Fern Atlas', 'Fern Gardens', 'Tree Ferns']);
		expect(server.calls).toHaveLength(1);
	});

	it('shows a paused reader the initial value another tab finished loading', async () => {
		const server = catalog();
		const [first, second] = tabs(server.transport, 2);
		const one = first!.read(search, { q: 'fern' });
		const two = second!.read(search, { q: 'fern' });
		one.subscribe(() => {}, { fetch: false });
		const stop = one.subscribe(() => {});
		two.subscribe(() => {});
		const request = await server.call(0);
		request.preview(shelf(['Fern Atlas']));
		await vi.waitFor(() => expect(titles(two)).toEqual(['Fern Atlas']));
		stop();
		const marker = first!.prefetch(lookup, { q: 'marker' });
		(await server.call(1)).finish(shelf([]));
		await marker;
		request.finish(shelf(['Tree Ferns']));
		await Promise.all([loaded(one), loaded(two)]);
		expect(titles(one)).toEqual(['Tree Ferns']);
	});

	it('keeps the owner’s request while one tab waits on it, and stops it when the last lets go', async () => {
		const server = catalog();
		const [first, second] = tabs(server.transport, 2);
		const one = first!.read(search, { q: 'fern' });
		const two = second!.read(search, { q: 'fern' });
		const stopOne = one.subscribe(() => {});
		const request = await server.call(0);
		const stopTwo = two.subscribe(() => {});
		request.preview(shelf(['Fern Atlas']));
		await vi.waitFor(() => expect(titles(two)).toEqual(['Fern Atlas']));

		stopOne();
		request.preview(shelf(['Fern Atlas', 'Fern Gardens']));
		await vi.waitFor(() => expect(titles(two)).toEqual(['Fern Atlas', 'Fern Gardens']));
		expect(request.signal.aborted).toBe(false);
		// The tab that let go shows nothing of the request it left.
		expect(one.getSnapshot()).toMatchObject({ status: 'pending', preview: false });

		stopTwo();
		await vi.waitFor(() => expect(request.signal.aborted).toBe(true));
		expect(server.calls).toHaveLength(1);

		one.subscribe(() => {});
		(await server.call(1)).finish(shelf(['Fern Atlas', 'Tree Ferns']));
		await loaded(one);
		expect(titles(one)).toEqual(['Fern Atlas', 'Tree Ferns']);
	});

	it('gives a tab that asks next a request of its own, not one that was stopped', async () => {
		// This server carries on with a request it was told to stop.
		const server = catalog(true);
		const [first, second] = tabs(server.transport, 2);
		const stop = first!.read(search, { q: 'fern' }).subscribe(() => {});
		const request = await server.call(0);
		stop();
		await vi.waitFor(() => expect(request.signal.aborted).toBe(true));

		const two = second!.read(search, { q: 'fern' });
		two.subscribe(() => {});
		(await server.call(1)).finish(shelf(['Fern Atlas']));
		await loaded(two);
		expect(titles(two)).toEqual(['Fern Atlas']);
	});

	it('asks the owner for nothing when a read is let go before its request is sent', async () => {
		const server = catalog();
		const [only] = tabs(server.transport, 1);
		only!.read(search, { q: 'fern' }).subscribe(() => {})();
		await quiet(30);
		expect(server.calls).toHaveLength(0);
	});

	it('shows previews and stops loads through a fallback owner', async () => {
		const local = catalog();
		const store = createReplica(Promise.resolve(null), {
			contracts: [search],
			fallbackOwner: () => createDataOwner({ transport: local.transport }),
		});
		closers.push(() => void store.dispose());
		const found = store.read(search, { q: 'fern' });
		const stop = found.subscribe(() => {});
		const request = await local.call(0);
		request.preview(shelf(['Fern Atlas']));
		expect(titles(found)).toEqual(['Fern Atlas']);
		stop();
		expect(request.signal.aborted).toBe(true);
	});

	it('stops the owner’s request for any read once the tab that asked replaces its load', async () => {
		const server = catalog();
		const [only] = tabs(server.transport, 1);
		const found = only!.read(lookup, { q: 'fern' });
		found.subscribe(() => {});
		const request = await server.call(0);

		const reloading = found.refresh();
		await vi.waitFor(() => expect(request.signal.aborted).toBe(true));
		(await server.call(1)).finish(shelf(['Fern Atlas']));
		await reloading;
		expect(titles(found)).toEqual(['Fern Atlas']);
	});
});

describe('octane/data cursor pages', () => {
	/** A store whose list of `fern` has its first page, `Fern Atlas` and `Fern Gardens`, then cursor `B`. */
	async function firstPage(contract = search, server = catalog()) {
		const store = createDataStore({ transport: server.transport });
		const list = pages(store, contract, { q: 'fern' }, byCursor);
		const seen: Array<string[] | undefined> = [];
		const stop = list.subscribe(() => seen.push(titles(list)));
		(await server.call(0)).finish(shelf(['Fern Atlas', 'Fern Gardens'], 'B'));
		await loaded(list);
		return { server, store, list, seen, stop };
	}

	it('loads nothing for a snapshot, and keeps the same rows while only loading status changes', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const list = pages(store, search, { q: 'fern' }, byCursor);
		expect(pages(store, search, { q: 'fern' }, byCursor)).toBe(list);
		expect(list.getSnapshot()).toMatchObject({ status: 'pending', more: false });
		await quiet();
		expect(server.calls).toHaveLength(0);

		list.subscribe(() => {});
		(await server.call(0)).finish(shelf(['Fern Atlas', 'Fern Gardens'], 'B'));
		await loaded(list);
		const before = list.getSnapshot();
		expect(before).toMatchObject({ more: true, loadingMore: false });

		void list.loadMore();
		const loading = list.getSnapshot();
		expect(loading).not.toBe(before);
		expect(loading.loadingMore).toBe(true);
		expect(loading.value).toBe(before.value);

		(await server.call(1)).finish(shelf(['Tree Ferns']));
		await vi.waitFor(() => expect(list.getSnapshot().loadingMore).toBe(false));
		expect(list.getSnapshot().value).not.toBe(before.value);
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens', 'Tree Ferns']);
		expect(list.getSnapshot().more).toBe(false);
	});

	it('joins repeated loads of the next page, shows its preview, and retries it at the same cursor', async () => {
		const { server, list } = await firstPage();
		void list.loadMore();
		let joined = false;
		void list
			.getSnapshot()
			.loadMore()
			.then(() => (joined = true));
		const second = await server.call(1);
		expect(second.input).toEqual({ q: 'fern', after: 'B' });
		await quiet();
		expect(joined).toBe(false);

		second.preview(shelf(['Tree Ferns']));
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens', 'Tree Ferns']);
		expect(list.getSnapshot()).toMatchObject({ preview: true, loadingMore: true, more: false });

		second.fail();
		await vi.waitFor(() => expect(joined).toBe(true));
		expect(list.getSnapshot().error).toBeInstanceOf(Error);
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens']);
		expect(list.getSnapshot()).toMatchObject({
			status: 'ready',
			preview: false,
			loadingMore: false,
			more: true,
		});
		// Only one request was made for the two calls.
		await quiet();
		expect(server.calls).toHaveLength(2);

		const retried = list.loadMore();
		const again = await server.call(2);
		expect(again.input).toEqual({ q: 'fern', after: 'B' });
		again.finish(shelf(['Tree Ferns', 'Water Ferns']));
		await retried;
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens', 'Tree Ferns', 'Water Ferns']);
		expect(list.getSnapshot().error).toBeUndefined();
	});

	it('removes the preview and lets the list retry when a page’s entity selector throws', async () => {
		const error = new Error('Missing books');
		const { server, list, seen, stop } = await firstPage({
			...search,
			entities(page) {
				if (page.books.length === 0) throw error;
				return [];
			},
		});
		const more = list.loadMore();
		const request = await server.call(1);
		request.preview(shelf(['Tree Ferns']));
		expect(list.getSnapshot().preview).toBe(true);
		request.finish(shelf([]));
		await expect(more).rejects.toBe(error);
		expect(list.getSnapshot()).toMatchObject({
			error,
			preview: false,
			loadingMore: false,
			more: true,
		});
		expect(seen.at(-1)).toEqual(['Fern Atlas', 'Fern Gardens']);

		const retry = list.loadMore();
		const again = await server.call(2);
		expect(again.input).toEqual(request.input);
		again.finish(shelf(['Water Ferns']));
		await retry;
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens', 'Water Ferns']);
		expect(list.getSnapshot().error).toBeUndefined();
		stop();
	});

	it('goes on past an empty page with a new cursor, and stops at one it has followed', async () => {
		const { server, list } = await firstPage();
		const empty = list.loadMore();
		(await server.call(1)).finish(shelf([], 'C'));
		await empty;
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens']);
		expect(list.getSnapshot().more).toBe(true);

		const third = list.loadMore();
		const request = await server.call(2);
		expect(request.input).toEqual({ q: 'fern', after: 'C' });
		request.finish(shelf(['Tree Ferns'], 'B'));
		await third;
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens', 'Tree Ferns']);
		expect(list.getSnapshot().more).toBe(false);
		await list.loadMore();
		expect(server.calls).toHaveLength(3);
	});

	it('follows the cursors a refresh returns, and replaces the list once every page is confirmed', async () => {
		const { server, store, list, seen } = await firstPage();
		const more = list.loadMore();
		(await server.call(1)).finish(shelf(['Tree Ferns']));
		await more;
		const old = ['Fern Atlas', 'Fern Gardens', 'Tree Ferns'];
		expect(titles(list)).toEqual(old);

		seen.length = 0;
		const refreshed = list.refresh();
		expect(list.getSnapshot()).toMatchObject({ refreshing: true });
		// The first page now ends at another cursor.
		(await server.call(2)).finish(shelf(['Bracken', 'Fern Atlas'], 'C'));
		const replacement = await server.call(3);
		expect(replacement.input).toEqual({ q: 'fern', after: 'C' });
		expect(titles(list)).toEqual(old);
		expect(list.getSnapshot().refreshing).toBe(true);

		// The page that replaces the second fails: the list stays, and can be asked again.
		replacement.fail();
		await refreshed;
		expect(titles(list)).toEqual(old);
		expect(list.getSnapshot()).toMatchObject({ refreshing: false, more: true });
		expect(list.getSnapshot().error).toBeInstanceOf(Error);

		const retried = list.loadMore();
		const again = await server.call(4);
		expect(again.input).toEqual({ q: 'fern', after: 'C' });
		expect(titles(list)).toEqual(old);
		// It reads as many pages as the list showed, though another follows them.
		again.finish(shelf(['Fern Gardens', 'Water Ferns'], 'D'));
		await retried;
		const replaced = ['Bracken', 'Fern Atlas', 'Fern Gardens', 'Water Ferns'];
		expect(titles(list)).toEqual(replaced);
		expect(list.getSnapshot()).toMatchObject({ refreshing: false, error: undefined, more: true });
		// No reader saw a list that mixed the old pages with the new.
		expect(new Set(seen.map((rows) => rows!.join()))).toEqual(
			new Set([old.join(), replaced.join()]),
		);
		await quiet();
		expect(server.calls).toHaveLength(5);

		// The list still observes the page it kept, which reloads with the page after it.
		store.invalidate(['catalog']);
		const kept = await server.call(5);
		expect(kept.input).toEqual({ q: 'fern' });
		kept.finish(shelf(['Bracken', 'Fern Almanac'], 'C'));
		(await server.call(6)).finish(shelf(['Fern Gardens', 'Water Ferns'], 'D'));
		await vi.waitFor(() => expect(titles(list)).toContain('Fern Almanac'));
	});

	it('hides a failed cursor refresh even when the list is unobserved at retirement', async () => {
		const { server, store, list, stop } = await firstPage(settledSearch);
		stop();
		const refresh = list.refresh();
		(await server.call(1)).fail();
		await refresh;
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens']);
		expect(list.getSnapshot().error).toBeInstanceOf(Error);

		const retired = store.retire();
		const hidden = list.getSnapshot();
		expect(hidden).toMatchObject({ status: 'pending', value: undefined, error: undefined });
		await retired;
		expect(list.getSnapshot()).toBe(hidden);
	});

	it('hides a cursor refresh from observers on disposal and ignores its late reply', async () => {
		const { server, store, list, seen } = await firstPage(settledSearch, catalog(true));
		const refresh = list.refresh();
		const request = await server.call(1);
		const disposed = store.dispose();
		expect(seen.at(-1)).toBeUndefined();
		const hidden = list.getSnapshot();
		expect(hidden).toMatchObject({ status: 'pending', value: undefined, refreshing: false });
		request.finish(shelf(['Bracken']));
		await Promise.all([disposed, refresh]);
		expect(list.getSnapshot()).toBe(hidden);
	});

	it('keeps the same pending snapshot throughout retirement notifications', async () => {
		const store = createDataStore({ transport: catalog().transport });
		const form = store.form(write({ name: 'find', input: query, form: { q: 'text' } }));
		let during: ReadSnapshot<Book[]> | undefined;
		form.subscribe(() => (during = list.getSnapshot()));
		const list = pages(store, lookup, { q: 'fern' }, byCursor);
		await store.publish(lookup, { q: 'fern' }, shelf(['Fern Atlas']));
		expect(titles(list)).toEqual(['Fern Atlas']);

		await store.retire();
		expect(during).toMatchObject({ status: 'pending', value: undefined });
		expect(list.getSnapshot()).toBe(during);
	});

	it('hides the result when reading page rows disposes the store', async () => {
		const store = createDataStore({ transport: catalog().transport });
		const input = { q: 'fern' };
		const list = pages(store, lookup, input, {
			...byCursor,
			rows(page) {
				void store.dispose();
				return page.books;
			},
		});
		await store.publish(lookup, input, shelf(['Fern Atlas']));
		const hidden = list.getSnapshot();
		expect(hidden).toMatchObject({ status: 'pending', value: undefined });
		expect(list.getSnapshot()).toBe(hidden);
	});

	it('can retire the store while checking which page follows a changed cursor', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const input = { q: 'fern' };
		const list = pages(store, settledSearch, input, {
			...byCursor,
			next(page, from) {
				if (page.next === 'C') void store.retire();
				return byCursor.next(page, from);
			},
		});
		list.subscribe(() => list.getSnapshot());
		(await server.call(0)).finish(shelf(['Fern Atlas'], 'B'));
		await loaded(list);
		const more = list.loadMore();
		(await server.call(1)).finish(shelf(['Tree Ferns']));
		await more;

		await store.publish(settledSearch, input, shelf(['Bracken'], 'C'));
		expect(list.getSnapshot()).toMatchObject({ status: 'pending', value: undefined });
		expect(server.calls).toHaveLength(2);
	});

	it('releases page subscriptions on retirement even while the list is observed', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const input = { q: 'fern' };
		const page = store.read(search, input);
		const subscribe = page.subscribe;
		const active = new Set<() => void>();
		page.subscribe = (notify, options) => {
			const stop = subscribe(notify, options);
			active.add(stop);
			return () => {
				stop();
				active.delete(stop);
			};
		};
		const list = pages(store, search, input, byCursor);
		const stop = list.subscribe(() => {});
		(await server.call(0)).finish(shelf(['Fern Atlas']));
		await loaded(list);
		expect(active.size).toBeGreaterThan(0);
		await store.retire();
		expect(active.size).toBe(0);
		stop();
		expect(active.size).toBe(0);
	});

	it('retries a failed refresh of a confirmed page before growing the list', async () => {
		const { server, store, list } = await firstPage();
		const more = list.loadMore();
		(await server.call(1)).finish(shelf(['Tree Ferns'], 'C'));
		await more;

		const refreshed = store.read(search, { q: 'fern' }).refresh();
		(await server.call(2)).fail();
		await refreshed;
		expect(list.getSnapshot().status).toBe('ready');
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens', 'Tree Ferns']);
		expect(list.getSnapshot().error).toBeInstanceOf(Error);

		const retried = list.loadMore();
		const again = await server.call(3);
		expect(again.input).toEqual({ q: 'fern' });
		const joined = list.loadMore();
		await quiet();
		expect(server.calls).toHaveLength(4);
		again.finish(shelf(['Bracken'], 'B'));
		await Promise.all([retried, joined]);
		expect(titles(list)).toEqual(['Bracken', 'Tree Ferns']);
		expect(list.getSnapshot().error).toBeUndefined();

		const next = list.loadMore();
		const third = await server.call(4);
		expect(third.input).toEqual({ q: 'fern', after: 'C' });
		third.finish(shelf(['Water Ferns']));
		await next;
		expect(titles(list)).toEqual(['Bracken', 'Tree Ferns', 'Water Ferns']);
	});

	it('keeps a failed refresh retry available at the end of a confirmed list', async () => {
		const { server, store, list } = await firstPage();
		const more = list.loadMore();
		(await server.call(1)).finish(shelf(['Tree Ferns']));
		await more;

		const refreshed = store.read(search, { q: 'fern', after: 'B' }).refresh();
		(await server.call(2)).fail();
		await refreshed;
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens', 'Tree Ferns']);
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', more: true });
		expect(list.getSnapshot().error).toBeInstanceOf(Error);

		const retried = list.loadMore();
		const again = await server.call(3);
		expect(again.input).toEqual({ q: 'fern', after: 'B' });
		again.finish(shelf(['Water Ferns']));
		await retried;
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens', 'Water Ferns']);
		expect(list.getSnapshot()).toMatchObject({ error: undefined, more: false });
	});

	it('keeps the list when its first page fails to refresh, and reads that page again', async () => {
		const { server, list } = await firstPage();
		const more = list.loadMore();
		(await server.call(1)).finish(shelf(['Tree Ferns']));
		await more;
		const old = ['Fern Atlas', 'Fern Gardens', 'Tree Ferns'];

		const refreshed = list.refresh();
		(await server.call(2)).fail();
		await refreshed;
		expect(titles(list)).toEqual(old);
		expect(list.getSnapshot()).toMatchObject({ refreshing: false, more: true });
		expect(list.getSnapshot().error).toBeInstanceOf(Error);
		// The pages after it wait for the page that names them.
		await quiet();
		expect(server.calls).toHaveLength(3);

		const retried = list.loadMore();
		const again = await server.call(3);
		expect(again.input).toEqual({ q: 'fern' });
		again.finish(shelf(['Bracken'], 'B'));
		(await server.call(4)).finish(shelf(['Tree Ferns']));
		await retried;
		expect(titles(list)).toEqual(['Bracken', 'Tree Ferns']);
		expect(list.getSnapshot().error).toBeUndefined();
	});

	it('shows a preview of the page being added only, not of an earlier page that loads again', async () => {
		const { server, store, list } = await firstPage();
		const more = list.loadMore();
		(await server.call(1)).finish(shelf(['Tree Ferns']));
		await more;

		// The first page loses its value and loads again; the page after it is still current.
		await store.forget(search, { q: 'fern' });
		expect(titles(list)).toEqual(['Tree Ferns']);
		const reloading = store.read(search, { q: 'fern' }).refresh();
		(await server.call(2)).preview(shelf(['Bracken']));
		expect(titles(list)).toEqual(['Tree Ferns']);
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', preview: false, refreshing: true });

		server.calls[2]!.finish(shelf(['Fern Atlas', 'Fern Gardens'], 'B'));
		await reloading;
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens', 'Tree Ferns']);

		// With no page left to show, an earlier page's preview does not make the list ready.
		await store.forget(search, { q: 'fern' });
		await store.forget(search, { q: 'fern', after: 'B' });
		void store.read(search, { q: 'fern' }).refresh();
		(await server.call(3)).preview(shelf(['Bracken']));
		expect(list.getSnapshot()).toMatchObject({ status: 'pending', value: undefined });
	});

	it('follows again when a page names another next page while its replacement loads', async () => {
		const { server, store, list, seen } = await firstPage();
		const more = list.loadMore();
		(await server.call(1)).finish(shelf(['Tree Ferns']));
		await more;
		seen.length = 0;

		const refreshed = list.refresh();
		(await server.call(2)).finish(shelf(['Bracken'], 'C'));
		const replacement = await server.call(3);
		expect(replacement.input).toEqual({ q: 'fern', after: 'C' });
		// The first page changes again before the page it named arrives.
		const again = store.read(search, { q: 'fern' }).refresh();
		(await server.call(4)).finish(shelf(['Bracken', 'Club Moss'], 'D'));
		await again;
		replacement.finish(shelf(['Overtaken']));
		await refreshed;

		const last = await server.call(5);
		expect(last.input).toEqual({ q: 'fern', after: 'D' });
		last.finish(shelf(['Deer Fern']));
		await vi.waitFor(() => expect(titles(list)).toEqual(['Bracken', 'Club Moss', 'Deer Fern']));
		// The page the first page no longer names was never shown.
		expect(seen.some((rows) => rows?.includes('Overtaken'))).toBe(false);
	});

	it('follows a cursor that changed while nothing observed the list', async () => {
		const { server, store, list, stop } = await firstPage(settledSearch);
		const more = list.loadMore();
		(await server.call(1)).finish(shelf(['Tree Ferns']));
		await more;
		stop();

		const reloaded = store.read(settledSearch, { q: 'fern' }).refresh();
		(await server.call(2)).finish(shelf(['Bracken', 'Fern Atlas'], 'C'));
		await reloaded;

		list.subscribe(() => {});
		const replacement = await server.call(3);
		expect(replacement.input).toEqual({ q: 'fern', after: 'C' });
		replacement.finish(shelf(['Fern Gardens']));
		await vi.waitFor(() => expect(titles(list)).toEqual(['Bracken', 'Fern Atlas', 'Fern Gardens']));
	});

	it('follows a new cursor when a page reloads on its own, and lets go of the page it replaces', async () => {
		const { server, store, list } = await firstPage();
		const more = list.loadMore();
		(await server.call(1)).finish(shelf(['Tree Ferns']));
		await more;
		const old = ['Fern Atlas', 'Fern Gardens', 'Tree Ferns'];

		// Both pages reload where they are; the first comes back naming another next page.
		store.invalidate(['catalog']);
		const first = await server.call(2);
		const second = await server.call(3);
		expect(second.input).toEqual({ q: 'fern', after: 'B' });
		expect(titles(list)).toEqual(old);
		first.finish(shelf(['Bracken', 'Fern Atlas'], 'C'));
		const replacement = await server.call(4);
		expect(replacement.input).toEqual({ q: 'fern', after: 'C' });
		expect(titles(list)).toEqual(old);

		replacement.finish(shelf(['Fern Gardens']));
		await vi.waitFor(() => expect(titles(list)).toEqual(['Bracken', 'Fern Atlas', 'Fern Gardens']));
		// The page the list no longer shows has no one to load for.
		expect(second.signal.aborted).toBe(true);
	});

	it('lets go of the next page’s load when nothing observes the list', async () => {
		const { server, list, stop } = await firstPage();
		const more = list.loadMore();
		const second = await server.call(1);
		stop();
		expect(second.signal.aborted).toBe(true);
		await more;
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens']);
	});

	it('keeps the next page loading for a caller that waits on it, where the read does not cancel', async () => {
		const { server, list, stop } = await firstPage(lookup);
		const more = list.loadMore();
		const second = await server.call(1);
		stop();
		expect(second.signal.aborted).toBe(false);
		second.finish(shelf(['Tree Ferns']));
		await more;
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens', 'Tree Ferns']);
	});

	it('joins the retry of a failed page, whichever call or reload started it', async () => {
		const { server, store, list } = await firstPage();
		const more = list.loadMore();
		(await server.call(1)).fail();
		await more;
		expect(list.getSnapshot().error).toBeInstanceOf(Error);

		const settled: string[] = [];
		const first = list.loadMore().then(() => settled.push('first'));
		const retry = await server.call(2);
		expect(retry.input).toEqual({ q: 'fern', after: 'B' });
		const second = list.loadMore().then(() => settled.push('second'));
		await quiet();
		expect(retry.signal.aborted).toBe(false);
		expect(server.calls).toHaveLength(3);
		expect(settled).toEqual([]);

		retry.fail();
		await Promise.all([first, second]);
		// A failed page that reloads for another reason is retried already.
		store.invalidate(['catalog']);
		const reload = await server.call(4);
		expect(reload.input).toEqual({ q: 'fern', after: 'B' });
		const third = list.loadMore();
		await quiet();
		expect(reload.signal.aborted).toBe(false);
		expect(server.calls).toHaveLength(5);
		server.calls[3]!.finish(shelf(['Fern Atlas', 'Fern Gardens'], 'B'));
		reload.finish(shelf(['Tree Ferns']));
		await third;
		expect(titles(list)).toEqual(['Fern Atlas', 'Fern Gardens', 'Tree Ferns']);
	});

	it('joins a refresh, and the retry of one that failed, from the notification that starts it', async () => {
		const { server, list } = await firstPage();
		const more = list.loadMore();
		(await server.call(1)).finish(shelf(['Tree Ferns']));
		await more;
		const old = ['Fern Atlas', 'Fern Gardens', 'Tree Ferns'];

		const settled: string[] = [];
		const joined: Array<Promise<unknown>> = [];
		list.subscribe(() => {
			if (list.getSnapshot().refreshing)
				joined.push(list.loadMore().then(() => settled.push('joined')));
		});
		const refreshed = list.refresh().then(() => settled.push('refreshed'));
		expect(joined.length).toBeGreaterThan(0);
		(await server.call(2)).finish(shelf(['Bracken'], 'B'));
		const second = await server.call(3);
		await quiet();
		expect(settled).toEqual([]);
		expect(titles(list)).toEqual(old);

		second.fail();
		await Promise.all([refreshed, ...joined]);
		expect(titles(list)).toEqual(old);
		expect(list.getSnapshot()).toMatchObject({ refreshing: false, more: true });
		expect(list.getSnapshot().error).toBeInstanceOf(Error);
		expect(server.calls).toHaveLength(4);

		const before = joined.length;
		const retried = list.loadMore();
		expect(joined.length).toBeGreaterThan(before);
		(await server.call(4)).finish(shelf(['Water Ferns']));
		await Promise.all([retried, ...joined]);
		expect(titles(list)).toEqual(['Bracken', 'Water Ferns']);
		expect(server.calls).toHaveLength(5);
	});

	/** An observed list of two pages, each published, whose server fails every request. */
	async function publishedPages() {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const publish = (after: string | undefined, title: string, next: string | null = null) =>
			store.publish(
				settledSearch,
				after ? { q: 'fern', after } : { q: 'fern' },
				shelf([title], next),
			);
		await publish(undefined, 'Atlas to B', 'B');
		await publish('B', 'Bracken');
		const list = pages(store, settledSearch, { q: 'fern' }, byCursor);
		const seen: Array<string[] | undefined> = [];
		const stop = list.subscribe(() => seen.push(titles(list)));
		await list.loadMore();
		expect(titles(list)).toEqual(['Atlas to B', 'Bracken']);
		expect(server.calls).toHaveLength(0);
		return { server, store, publish, list, seen, stop };
	}

	it('follows the cursor a page names now, not one whose page failed', async () => {
		const { server, publish, list, seen } = await publishedPages();
		const old = ['Atlas to B', 'Bracken'];
		await publish(undefined, 'Atlas to C', 'C');
		(await server.call(0)).fail();
		await vi.waitFor(() => expect(list.getSnapshot().error).toBeInstanceOf(Error));
		expect(titles(list)).toEqual(old);

		await publish('D', 'Deer Fern');
		await publish(undefined, 'Atlas to D', 'D');
		await vi.waitFor(() => expect(titles(list)).toEqual(['Atlas to D', 'Deer Fern']));
		expect(list.getSnapshot()).toMatchObject({ error: undefined, refreshing: false, more: false });
		await list.loadMore();
		expect(server.calls).toHaveLength(1);

		// The cursor can change while the page it named is still loading, too.
		seen.length = 0;
		const errors: unknown[] = [];
		list.subscribe(() => errors.push(list.getSnapshot().error));
		await publish(undefined, 'Atlas to E', 'E');
		const obsolete = await server.call(1);
		await publish(undefined, 'Atlas to B', 'B');
		obsolete.fail();
		await vi.waitFor(() => expect(titles(list)).toEqual(old));
		expect(new Set(errors)).toEqual(new Set([undefined]));
		expect(new Set(seen.map((rows) => rows!.join()))).toEqual(
			new Set(['Atlas to D,Deer Fern', old.join()]),
		);
		expect(server.calls).toHaveLength(2);
	});

	it('retries from a page out of sight that has named another next page since', async () => {
		const { server, publish, list } = await publishedPages();
		await publish('B', 'Bracken', 'X');
		await publish('X', 'Xerophyte');
		await list.loadMore();
		const old = ['Atlas to B', 'Bracken', 'Xerophyte'];
		expect(titles(list)).toEqual(old);

		await publish('C', 'Club Moss', 'E');
		await publish(undefined, 'Atlas to C', 'C');
		const failing = await server.call(0);
		expect(failing.input).toEqual({ q: 'fern', after: 'E' });
		failing.fail();
		await vi.waitFor(() => expect(list.getSnapshot().error).toBeInstanceOf(Error));
		expect(titles(list)).toEqual(old);

		await publish('D', 'Deer Fern');
		await publish('C', 'Club Moss', 'D');
		const refreshing: boolean[] = [];
		list.subscribe(() => refreshing.push(list.getSnapshot().refreshing));
		const retried = list.loadMore();
		expect(refreshing).toEqual([true]);
		await retried;
		expect(refreshing.at(-1)).toBe(false);
		expect(titles(list)).toEqual(['Atlas to C', 'Club Moss', 'Deer Fern']);
		expect(server.calls).toHaveLength(1);
	});

	it.each(['shown', 'failed to load'])(
		'tells its first reader of later changes when the chain ended before a page that was %s',
		async (which) => {
			const { server, publish, list, stop } = await publishedPages();
			if (which !== 'shown') {
				await publish(undefined, 'Atlas to C', 'C');
				(await server.call(0)).fail();
				await vi.waitFor(() => expect(list.getSnapshot().error).toBeInstanceOf(Error));
			}
			stop();
			await publish(undefined, 'Atlas alone');
			const seen: Array<string[] | undefined> = [];
			list.subscribe(() => seen.push(titles(list)));
			await vi.waitFor(() => expect(titles(list)).toEqual(['Atlas alone']));
			await publish(undefined, 'Atlas again');
			expect(seen.at(-1)).toEqual(['Atlas again']);
		},
	);

	it('goes on refreshing every page when a failed refresh follows another cursor', async () => {
		const { server, publish, list } = await publishedPages();
		const refreshed = list.refresh();
		(await server.call(0)).finish(shelf(['Atlas to C'], 'C'));
		(await server.call(1)).fail();
		await refreshed;
		expect(titles(list)).toEqual(['Atlas to B', 'Bracken']);

		// The store holds the page it now names, but the list was asked to read every page again.
		await publish('D', 'Deer Fern');
		await publish(undefined, 'Atlas to D', 'D');
		expect(list.getSnapshot()).toMatchObject({ refreshing: true, error: undefined });
		const last = await server.call(2);
		expect(last.input).toEqual({ q: 'fern', after: 'D' });
		last.finish(shelf(['Dicksonia']));
		await vi.waitFor(() => expect(titles(list)).toEqual(['Atlas to D', 'Dicksonia']));
		expect(server.calls).toHaveLength(3);
	});

	it('never joins pages of two chains, whoever reads the list first', async () => {
		const { server, store, publish, list, stop } = await publishedPages();
		const old = ['Atlas to B', 'Bracken'];
		stop();
		await publish('C', 'Club Moss');
		await publish(undefined, 'Atlas to C', 'C');
		const held = list.getSnapshot();
		expect(titles(list)).toEqual(old);
		expect(list.getSnapshot()).toBe(held);
		const observe = list.subscribe(() => {});
		expect(titles(list)).toEqual(old);
		await vi.waitFor(() => expect(titles(list)).toEqual(['Atlas to C', 'Club Moss']));
		observe();

		// A reader of the page alone hears of its new cursor before the list does.
		const during: Array<string[] | undefined> = [];
		const alone = store
			.read(settledSearch, { q: 'fern' })
			.subscribe(() => during.push(titles(list)));
		const again = list.subscribe(() => {});
		await publish(undefined, 'Atlas to B', 'B');
		await vi.waitFor(() => expect(titles(list)).toEqual(old));
		expect(during.length).toBeGreaterThan(0);
		expect(new Set(during.map((rows) => rows!.join()))).toEqual(new Set(['Atlas to C,Club Moss']));
		alone();
		again();

		// The page added to a list nothing observes follows the chain it now has.
		await publish('C', 'Club Moss', 'D');
		await publish(undefined, 'Atlas to C', 'C');
		await list.loadMore();
		expect(titles(list)).toEqual(['Atlas to C', 'Club Moss']);
		expect(server.calls).toHaveLength(0);
	});

	it('hides the list when checking a changed cursor retires the store', async () => {
		const store = createDataStore({ transport: catalog().transport });
		const list = pages(
			store,
			settledSearch,
			{ q: 'fern' },
			{
				...byCursor,
				next(page, from) {
					if (page.next === 'C') void store.retire();
					return byCursor.next(page, from);
				},
			},
		);
		await store.publish(settledSearch, { q: 'fern' }, shelf(['Fern Atlas'], 'B'));
		await store.publish(settledSearch, { q: 'fern', after: 'B' }, shelf(['Tree Ferns']));
		await list.loadMore();
		expect(titles(list)).toEqual(['Fern Atlas', 'Tree Ferns']);
		await store.publish(settledSearch, { q: 'fern' }, shelf(['Bracken'], 'C'));
		expect(list.getSnapshot()).toMatchObject({ status: 'pending', value: undefined });
	});

	it('can be refreshed and grown after a page’s entity selector throws in a refresh', async () => {
		const error = new Error('Missing books');
		const { server, list } = await firstPage({
			...search,
			entities(page) {
				if (page.books.length === 0) throw error;
				return [];
			},
		});
		const more = list.loadMore();
		(await server.call(1)).finish(shelf(['Tree Ferns']));
		await more;
		const old = ['Fern Atlas', 'Fern Gardens', 'Tree Ferns'];

		const refreshed = list.refresh();
		(await server.call(2)).finish(shelf([]));
		await expect(refreshed).rejects.toBe(error);
		expect(titles(list)).toEqual(old);
		expect(list.getSnapshot()).toMatchObject({ error, refreshing: false, more: true });

		const retried = list.loadMore();
		(await server.call(3)).finish(shelf(['Bracken'], 'B'));
		(await server.call(4)).finish(shelf(['Water Ferns']));
		await retried;
		expect(titles(list)).toEqual(['Bracken', 'Water Ferns']);
		expect(list.getSnapshot()).toMatchObject({ error: undefined, refreshing: false });
	});

	it('shows the pages up to a changed cursor when it has no whole list to keep', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const publish = (after: string | undefined, title: string, next: string | null = null) =>
			store.publish(
				settledSearch,
				after ? { q: 'fern', after } : { q: 'fern' },
				shelf([title], next),
			);
		await publish(undefined, 'Atlas to B', 'B');
		await publish('B', 'Bracken');
		const list = pages(store, settledSearch, { q: 'fern' }, byCursor);
		// Grown before anything read it.
		await list.loadMore();
		await publish(undefined, 'Atlas to C', 'C');
		const shown = list.getSnapshot();
		expect(titles(list)).toEqual(['Atlas to C']);
		expect(shown).toMatchObject({ status: 'ready', more: true, loadingMore: false });
		expect(list.getSnapshot()).toBe(shown);

		// What it showed is gone with a page the store let go of.
		await publish(undefined, 'Atlas to B', 'B');
		expect(titles(list)).toEqual(['Atlas to B', 'Bracken']);
		await store.forget(settledSearch, { q: 'fern', after: 'B' });
		await publish(undefined, 'Atlas to C', 'C');
		expect(titles(list)).toEqual(['Atlas to C']);
	});
});
