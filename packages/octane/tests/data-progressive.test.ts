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
import { loading } from '../src/data/store.js';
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
const book = entity(
	'book',
	schema<Book>((value) => typeof value?.title === 'string'),
);
const books = {
	...search,
	tags: (input: Query) => (input.after ? [input.after] : []),
	entities: (page: Shelf) => (page.books.length ? book.from(page.books) : []),
};
/** The same search, kept running whoever watches. */
const lookup = read({ name: 'catalog.lookup', input: query, output: search.output });
/** The same search again, whose values are current for a minute. */
const settledSearch = read({
	name: 'catalog.settled',
	input: query,
	output: search.output,
	fresh: 60_000,
});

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
	finish(value: unknown): void;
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
				finish: (value) => resolve({ ok: true, value }),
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

	it('shows a first preview after an unrelated tag changes', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const input = { q: 'fern' };
		const waiting = store.prefetch(books, input);
		const request = await server.call(0);
		receive(store, [{ invalidates: ['weather'] }]);
		const found = store.read(books, input);
		const stop = found.subscribe(() => {});
		request.preview(shelf(['Fern Atlas']));
		expect(titles(found)).toEqual(['Fern Atlas']);
		request.finish(shelf([]));
		await waiting;
		expect(found.getSnapshot()).toMatchObject({
			value: shelf([]),
			preview: false,
			refreshing: false,
		});
		stop();
	});

	it('keeps showing newer previews after an unrelated tag changes during a retry', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const input = { q: 'fern' };
		const found = store.read(books, input);
		const stop = found.subscribe(() => {});
		const waiting = store.prefetch(books, input);
		await server.call(0);
		receive(store, [{ remove: book, id: 'Deleted' }]);
		const retry = await server.call(1);
		retry.preview(shelf(['Old']));
		receive(store, [{ invalidates: ['weather'] }]);
		retry.preview(shelf(['New']));
		expect(found.getSnapshot()).toMatchObject({ preview: true, value: shelf(['New']) });
		retry.finish(shelf(['Unverified']));
		(await server.call(2)).finish(shelf(['Final']));
		await waiting;
		expect(titles(found)).toEqual(['Final']);
		stop();
	});

	it.each(['before', 'after'])('hides a preview sent %s a book is removed', async (order) => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const input = { q: 'fern' };
		const found = store.read(books, input);
		const stop = order === 'before' ? found.subscribe(() => {}, { fetch: false }) : undefined;
		const waiting = store.prefetch(books, input);
		const request = await server.call(0);
		if (order === 'before') {
			request.preview(shelf(['Old']));
			expect(titles(found)).toEqual(['Old']);
		}
		receive(store, [{ remove: book, id: 'Old' }]);
		if (order === 'after') request.preview(shelf(['Old']));
		expect(found.getSnapshot()).toMatchObject({ status: 'pending', preview: false });
		request.finish(shelf(['Old']));
		(await server.call(1)).finish(shelf([]));
		await waiting;
		expect(titles(found)).toEqual([]);
		stop?.();
	});

	it('keeps a suspended reader waiting when the reply first selects an invalidated entity', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const found = store.read(books, { q: 'fern' });
		const awake = vi.fn(() => titles(found));
		const waiting = loading(store, found).then(awake);
		const first = await server.call(0);
		store.invalidate([book.name]);
		first.finish(shelf(['Old']));
		await quiet();
		expect(awake).not.toHaveBeenCalled();
		(await server.call(1)).finish(shelf(['Fern Atlas']));
		expect(await waiting).toEqual(['Fern Atlas']);
	});

	it('reports a failed refresh to a suspended reader even if the old load never answers', async () => {
		const server = catalog(true);
		const store = createDataStore({ transport: server.transport });
		const found = store.read(books, { q: 'fern' });
		const first = loading(store, found);
		const old = await server.call(0);
		const refresh = found.refresh();
		const awake = vi.fn(() => found.getSnapshot().status);
		const second = loading(store, found).then(awake);
		(await server.call(1)).fail();
		await refresh;
		await vi.waitFor(() => expect(awake).toHaveReturnedWith('error'));
		old.finish(shelf(['Old']));
		await Promise.all([first, second]);
	});

	it.each(['before suspension', 'after suspension', 'during a recheck'])(
		'shows the replacement preview after an entity recheck (prefetch %s)',
		async (when) => {
			const server = catalog(when !== 'during a recheck');
			const store = createDataStore({ transport: server.transport });
			const input = { q: 'fern' };
			const found = store.read(books, input);
			const finished = vi.fn();
			const prefetch = () => store.prefetch(books, input).then(finished);
			const earlier = when === 'before suspension' && prefetch();
			const awake = vi.fn(() => titles(found));
			const first = loading(store, found).then(awake);
			let index = 0;
			if (when === 'during a recheck') {
				const initial = await server.call(index++);
				store.invalidate([book.name]);
				initial.finish(shelf(['Old']));
				await server.call(index);
			}
			const fetched = earlier || prefetch();
			const old = await server.call(index++);
			store.invalidate([book.name]);
			old.finish(shelf(['Old']));
			await server.call(index++);
			const refreshed = found.refresh();
			const replacement = await server.call(index);
			expect(awake).not.toHaveBeenCalled();
			replacement.preview(shelf(['Preview']));
			await vi.waitFor(() => expect(awake).toHaveBeenCalled());
			expect(await first).toEqual(['Preview']);
			expect(finished).not.toHaveBeenCalled();
			replacement.finish(shelf(['Confirmed']));
			await Promise.all([refreshed, fetched]);
			expect(titles(found)).toEqual(['Confirmed']);
			await store.dispose();
		},
	);

	it.each([false, true])(
		'wakes a suspended reader for a replacement preview while prefetch waits for the reply (persist: %s)',
		async (persist) => {
			const server = catalog();
			const store = createDataStore({
				transport: server.transport,
				persist: persist
					? {
							partition: 'ada',
							key: 'a session secret of at least sixteen bytes',
							storage: memoryStorage(),
						}
					: undefined,
			});
			const input = { q: 'fern' };
			const found = store.read(search, input);
			const awake = vi.fn();
			void loading(store, found).then(awake);
			const finished = vi.fn();
			const fetched = store.prefetch(search, input).then(finished);
			await server.call(0);

			const refreshed = found.refresh();
			const replacement = await server.call(1);
			replacement.preview(shelf(['Preview']));
			await vi.waitFor(() => expect(awake).toHaveBeenCalledOnce());
			expect(titles(found)).toEqual(['Preview']);
			expect(finished).not.toHaveBeenCalled();

			replacement.finish(shelf(['Confirmed']));
			await Promise.all([refreshed, fetched]);
			expect(titles(found)).toEqual(['Confirmed']);
			await store.dispose();
		},
	);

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

	it.each([true, false])(
		'waits for the latest retry after repeated invalidation (observed: %s)',
		async (observed) => {
			const server = catalog();
			const store = createDataStore({ transport: server.transport });
			const input = { q: 'fern' };
			const found = store.read(search, input);
			let leave = false;
			const stop =
				observed &&
				found.subscribe(() => {
					if (leave && stop) stop();
				});
			const first = store.prefetch(search, input);
			(await server.call(0)).fail();
			await first;
			expect(found.getSnapshot().status).toBe('error');

			store.invalidate(['catalog']);
			const finished = vi.fn(() => found.getSnapshot());
			const retry = store.prefetch(search, input).then(finished);
			const old = await server.call(1);
			store.invalidate(['catalog']);
			const next = await server.call(2);
			next.preview(shelf(['Preview']));
			// The last observer leaves as invalidation removes the preview.
			leave = true;
			store.invalidate(['catalog']);
			const last = await server.call(3);
			expect(finished).not.toHaveBeenCalled();
			expect(old.signal.aborted).toBe(true);
			expect(next.signal.aborted).toBe(true);
			expect(last.signal.aborted).toBe(false);
			last.finish(shelf(['Fern Atlas']));
			expect(await retry).toMatchObject({ value: shelf(['Fern Atlas']), error: undefined });
			expect(server.calls).toHaveLength(4);
		},
	);

	it('keeps a replacement for a prefetch that joined from the first notification', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const input = { q: 'fern' };
		const found = store.read(search, input);
		await store.publish(search, input, shelf(['Old']));
		let joined: Promise<string[] | undefined> | undefined;
		const stop = found.subscribe(() => {
			if (joined || !found.getSnapshot().refreshing) return;
			joined = store.prefetch(search, input).then(() => titles(found));
			store.invalidate(['catalog']);
		});

		const first = store.prefetch(search, input);
		const retry = await server.call(0);
		stop();
		expect(retry.signal.aborted).toBe(false);
		retry.finish(shelf(['Fern Atlas']));
		expect(await joined).toEqual(['Fern Atlas']);
		await first;
	});

	it.each([false, true])(
		'keeps waiting when a subscriber throws during invalidation (refresh: %s)',
		async (refresh) => {
			const server = catalog(true);
			const store = createDataStore({ transport: server.transport });
			const input = { q: 'fern' };
			const found = store.read(search, input);
			const waiting = store.prefetch(search, input).then(() => titles(found));
			let first = await server.call(0);
			const refreshed = refresh && found.refresh();
			if (refresh) first = await server.call(1);
			first.preview(shelf(['Preview']));
			const stop = found.subscribe(() => {
				throw new Error('Preview removed');
			});

			expect(() => store.invalidate(['catalog'])).toThrow('Preview removed');
			stop();
			first.finish(shelf(['Old']));
			const replacement = await server.call(refresh ? 2 : 1);
			expect(first.signal.aborted).toBe(true);
			expect(replacement.signal.aborted).toBe(false);
			replacement.finish(shelf(['Fern Atlas']));
			expect(await waiting).toEqual(['Fern Atlas']);
			if (refreshed) await refreshed;
		},
	);

	it.each(['invalidate', 'refresh', 'publish', 'mount after prefetch', 'mount after refresh'])(
		'wakes suspended readers during a replacement publication (%s)',
		async (next) => {
			const checked = Promise.withResolvers<void>();
			const count = read({
				name: 'count',
				tags: ['catalog'],
				output: {
					'~standard': {
						version: 1,
						vendor: 'test',
						async validate(value: unknown) {
							if (value === 1) await checked.promise;
							return { value: Number(value) };
						},
					},
				},
			});
			const server = catalog();
			const store = createDataStore({ transport: server.transport });
			const handle = store.read(count);
			const finished = vi.fn();
			const first = (
				next === 'mount after prefetch' ? store.prefetch(count, undefined) : handle.refresh()
			).then(finished);
			await server.call(0);
			const publication = store.publish(count, undefined, 1);
			const joined = next !== 'invalidate' && store.prefetch(count, undefined).then(finished);
			const awake = vi.fn();
			void loading(store, handle).then(() => awake(handle.getSnapshot().value));
			try {
				if (next.startsWith('mount')) {
					checked.resolve();
					await vi.waitFor(() => expect(awake).toHaveBeenCalledWith(1));
					const stop = handle.subscribe(() => {});
					expect(handle.getSnapshot()).toMatchObject({ value: 1, refreshing: false });
					stop();
					await Promise.all([first, joined]);
					expect(server.calls).toHaveLength(1);
					return;
				}
				if (next === 'publish') await store.publish(count, undefined, 3);
				else {
					if (next === 'invalidate') store.invalidate(['catalog']);
					else void handle.refresh();
					const replacement = await server.call(1);
					expect(awake).not.toHaveBeenCalled();
					replacement.preview(2);
					checked.resolve();
					await publication;
					await vi.waitFor(() => expect(awake).toHaveBeenCalledWith(2));
					expect(finished).not.toHaveBeenCalled();
					replacement.finish(3);
				}
				await Promise.all([first, joined]);
				expect(handle.getSnapshot().value).toBe(3);
				if (next === 'publish') await vi.waitFor(() => expect(awake).toHaveBeenCalledWith(3));
			} finally {
				checked.resolve();
				await publication;
			}
		},
	);

	it.each(['publish', 'receive', 'invalidate', 'refusal', 'forget', 'dispose'])(
		'follows a publication and its replacement while an old reply validates (%s)',
		async (last) => {
			const checking = Promise.withResolvers<void>();
			const old = Promise.withResolvers<void>();
			const published = Promise.withResolvers<void>();
			const output: StandardSchema<unknown, number> = {
				'~standard': {
					version: 1,
					vendor: 'test',
					async validate(value) {
						if (value === 1) {
							checking.resolve();
							await old.promise;
						}
						if (value === 2) {
							await published.promise;
							if (last === 'refusal') return { issues: [{ message: 'invalid' }] };
						}
						return { value: Number(value) };
					},
				},
			};
			const count = read({ name: 'count', output, tags: ['catalog'] });
			const server = catalog();
			const store = createDataStore({ transport: server.transport });
			const handle = store.read(count);
			const seen: Array<number | undefined> = [];
			const prefetch = () =>
				store.prefetch(count, undefined).then(() => seen.push(handle.getSnapshot().value));
			const first = prefetch();
			(await server.call(0)).finish(1);
			await checking.promise;
			const publication = store.publish(count, undefined, 2);
			const joined = prefetch();
			const expected = last === 'forget' || last === 'dispose' ? undefined : 3;
			try {
				if (last === 'publish') await store.publish(count, undefined, 3);
				else if (last === 'forget') await store.forget(count, undefined);
				else if (last === 'dispose') await store.dispose();
				else if (last === 'receive') receive(store, [{ read: count, value: 3 }]);
				else {
					if (last === 'invalidate') store.invalidate(['catalog']);
					else {
						published.resolve();
						await expect(publication).rejects.toThrow();
					}
					const retry = await server.call(1);
					expect(seen).toEqual([]);
					retry.finish(3);
				}
				await vi.waitFor(() => expect(seen).toEqual([expected, expected]));
			} finally {
				old.resolve();
				published.resolve();
				await Promise.allSettled([first, joined, publication]);
			}
			expect(handle.getSnapshot().value).toBe(expected);
			if (expected === undefined) expect(server.calls).toHaveLength(1);
		},
	);

	it.each(['selector', 'subscriber on reload', 'subscriber on success'])(
		'commits the other reads in a write when a %s throws',
		async (failure) => {
			const error = new Error(failure);
			const supplied = failure === 'subscriber on reload' ? null : shelf(['First']);
			const first =
				failure !== 'selector'
					? search
					: {
							...search,
							entities() {
								throw error;
							},
						};
			const second = { ...settledSearch, tags: ['catalog'] };
			const input = { q: 'fern' };
			const update = write({ name: 'update', input: query, invalidates: ['catalog'] });
			const server = catalog(true);
			const store = createDataStore({
				transport: async (request, signal, preview) =>
					request.kind === 'write'
						? {
								ok: true,
								value: undefined,
								refreshed: [
									{ name: first.name, input, value: supplied },
									{ name: second.name, input, value: shelf(['New']) },
								],
							}
						: server.transport(request, signal, preview),
			});
			const a = store.read(first, input);
			const b = store.read(second, input);
			let armed = false;
			const stop = a.subscribe(() => {
				if (armed && failure !== 'selector') {
					armed = false;
					throw error;
				}
			});
			const notified = vi.fn();
			const leave = b.subscribe(notified);
			const waiting = store.prefetch(second, input).then(() => titles(b));
			(await server.call(0)).preview(shelf(['Preview']));
			await server.call(1);
			armed = true;
			notified.mockClear();
			const firstWait = failure === 'subscriber on success' && store.prefetch(first, input);
			const report = vi.fn();
			vi.stubGlobal('reportError', report);
			try {
				await store.write(update, input);
				const [value] = await Promise.all([waiting, firstWait]);
				expect(value).toEqual(['New']);
				expect(notified).toHaveBeenCalled();
				await store.prefetch(second, input);
				if (failure === 'selector') expect(a.getSnapshot().error).toBe(error);
				else {
					expect(report).toHaveBeenCalledWith(error);
					if (firstWait) expect(titles(a)).toEqual(['First']);
					else {
						(await server.call(2)).finish(shelf(['Reload']));
						await store.prefetch(first, input);
						expect(titles(a)).toEqual(['Reload']);
					}
				}
			} finally {
				vi.unstubAllGlobals();
				stop();
				leave();
			}
		},
	);

	it.each(['accepted', 'invalidated', 'refused', 'refresh', 'receive'])(
		'waits for a read returned by a confirmed write or its replacement (%s)',
		async (outcome) => {
			const checked = Promise.withResolvers<void>();
			const output: StandardSchema<unknown, number> = {
				'~standard': {
					version: 1,
					vendor: 'test',
					async validate(value) {
						if (value === 42) {
							await checked.promise;
							if (outcome === 'refused') return { issues: [{ message: 'invalid' }] };
						}
						return { value: Number(value) };
					},
				},
			};
			const count = read({ name: 'count', output, tags: ['catalog'], cancel: true });
			const update = write({ name: 'update', input: query, invalidates: ['catalog'] });
			const server = catalog(outcome === 'accepted');
			const store = createDataStore({
				transport: async (request, signal, preview) =>
					request.kind === 'write'
						? {
								ok: true,
								value: undefined,
								refreshed: request.refresh!.map((item) => ({ ...item, value: 42 })),
							}
						: server.transport(request, signal, preview),
			});
			const handle = store.read(count);
			const stop = handle.subscribe(() => {});
			const done = vi.fn(() => handle.getSnapshot());
			const waiting = store.prefetch(count, undefined).then(done);
			const old = await server.call(0);
			await store.write(update, { q: 'fern' });
			stop();
			try {
				const awake = vi.fn();
				const first = loading(store, handle);
				expect(loading(store, handle)).toBe(first);
				void first.then(() => awake(handle.getSnapshot().value));
				if (outcome === 'refresh') {
					const refreshed = handle.refresh();
					const replacement = await server.call(1);
					expect(awake).not.toHaveBeenCalled();
					replacement.preview(41);
					await vi.waitFor(() => expect(awake).toHaveBeenCalledWith(41));
					expect(done).not.toHaveBeenCalled();
					replacement.finish(43);
					await refreshed;
				} else if (outcome === 'receive') receive(store, [{ read: count, value: 43 }]);
				else if (outcome === 'invalidated') store.invalidate(['catalog']);
				else checked.resolve();
				if (outcome === 'invalidated' || outcome === 'refused') {
					const retry = await server.call(1);
					expect(done).not.toHaveBeenCalled();
					if (outcome === 'refused') retry.fail();
					else retry.finish(43);
				}
				await vi.waitFor(() => {
					expect(awake).toHaveBeenCalledOnce();
					expect(done).toHaveBeenCalled();
				});
				if (outcome === 'refused') expect(await waiting).toMatchObject({ status: 'error' });
				else expect((await waiting).value).toBe(outcome === 'accepted' ? 42 : 43);
			} finally {
				checked.resolve();
				old.finish(1);
			}
		},
	);

	it.each([
		['forget', false],
		['forget', true],
		['dispose', false],
		['retire', true],
	] as const)(
		'releases a refresh and all waiting prefetches on %s (publishing: %s)',
		async (end, publishing) => {
			const server = catalog(true);
			const store = createDataStore({ transport: server.transport });
			const checked = Promise.withResolvers<void>();
			const count = read({
				name: 'count',
				output: {
					'~standard': {
						version: 1,
						vendor: 'test',
						async validate(value: unknown) {
							await checked.promise;
							return { value: Number(value) };
						},
					},
				},
			});
			const handle = store.read(count);
			const fetched = store.prefetch(count, undefined);
			const first = await server.call(0);
			const refresh = handle.refresh();
			const retry = await server.call(1);
			const publication = publishing && store.publish(count, undefined, 2);
			const joined = store.prefetch(count, undefined);
			const finished = vi.fn();
			const waiting = Promise.all([fetched, refresh, joined]).then(finished);
			if (end === 'forget') await store.forget(count, undefined);
			else await store[end]();
			try {
				await vi.waitFor(() => expect(finished).toHaveBeenCalled());
				expect(retry.signal.aborted).toBe(true);
			} finally {
				first.finish(1);
				retry.finish(3);
				checked.resolve();
				await Promise.all([waiting, publication]);
			}
			await quiet();
			expect(handle.getSnapshot()).toMatchObject({ status: 'pending', value: undefined });
			expect(server.calls).toHaveLength(2);
		},
	);

	it('reports a replacement failure even if the cancelled request never answers', async () => {
		const server = catalog(true);
		const store = createDataStore({ transport: server.transport });
		const input = { q: 'fern' };
		const found = store.read(search, input);
		const waiting = store.prefetch(search, input).then(() => found.getSnapshot());
		await server.call(0);
		const refresh = found.refresh();
		(await server.call(1)).fail();
		await refresh;
		expect(await waiting).toMatchObject({ status: 'error', error: new Error('interrupted') });
		expect(server.calls).toHaveLength(2);
	});

	it.each(['before', 'during', 'during a recheck'])(
		'checks whether a write’s first list predates an addition (%s)',
		async (when) => {
			const input = { q: 'fern', after: 'B' };
			const update = write({ name: 'update', input: query, invalidates: ['B'] });
			const server = catalog(true);
			const latest = shelf(['New']);
			let writing = false;
			const add = () => receive(store, [{ put: book, value: latest.books[0]! }]);
			const unrelated = () =>
				receive(store, [{ put: Todo, value: { id: 'a', title: 'Buy milk', done: false } }]);
			const store = createDataStore({
				async transport(request, signal) {
					if (request.kind === 'write') {
						writing = true;
						if (when !== 'before') add();
						return {
							ok: true,
							value: undefined,
							refreshed: request.refresh!.map((item) => ({
								...item,
								value: when === 'before' ? latest : shelf([]),
							})),
						};
					}
					if (!writing) return server.transport(request, signal);
					if (when === 'before') throw new Error('offline');
					return { ok: true, value: latest };
				},
			});
			const found = store.read(books, input);
			const stop = found.subscribe(() => {});
			const waiting = store.prefetch(books, input).then(() => titles(found));
			await server.call(0);
			unrelated();
			const retry = await server.call(1);
			if (when === 'during a recheck') {
				unrelated();
				retry.finish(shelf([]));
				await server.call(2);
			}
			if (when === 'before') add();
			await store.write(update, input);
			stop();
			expect(await waiting).toEqual(['New']);
		},
	);

	it.each(['removal', 'invalidation'])(
		'accepts a supplied list when the last book change preceded the write (%s)',
		async (change) => {
			const input = { q: 'fern', after: 'B' };
			const update = write({ name: 'update', input: query, invalidates: ['B'] });
			const server = catalog(true);
			const store = createDataStore({
				transport: async (request, signal, preview) => {
					if (request.kind === 'write') {
						return {
							ok: true,
							value: undefined,
							refreshed: request.refresh!.map((item) => ({ ...item, value: shelf(['New']) })),
						};
					}
					if (server.calls.length) throw new Error('offline');
					return server.transport(request, signal, preview);
				},
			});
			await store.publish(books, input, shelf([]));
			store.invalidate(['B']);
			const found = store.read(books, input);
			const stop = found.subscribe(() => {});
			const waiting = store.prefetch(books, input).then(() => titles(found));
			await server.call(0);
			if (change === 'removal') receive(store, [{ remove: book, id: 'Old' }]);
			else receive(store, [{ invalidates: ['book'] }]);
			await store.write(update, input);
			stop();
			expect(await waiting).toEqual(['New']);
		},
	);

	it.each(['reply', 'selector'])('commits the count before a %s recheck', async (when) => {
		const server = catalog();
		const input = { q: 'fern', after: 'B' };
		const count = read({
			name: 'count',
			output: schema<number>((v) => typeof v === 'number'),
			tags: ['B'],
			fresh: 60_000,
		});
		const update = write({ name: 'update', input: query, invalidates: ['B'] });
		const old = shelf(['Old']);
		const list = {
			...books,
			entities(page: Shelf) {
				if (when === 'selector' && page === old) store.invalidate([book.name]);
				return books.entities(page);
			},
		};
		const store = createDataStore({
			transport: async (request, signal, preview) => {
				if (request.kind !== 'write') return server.transport(request, signal, preview);
				if (when === 'reply') store.invalidate([book.name]);
				return {
					ok: true,
					value: undefined,
					refreshed: request.refresh!.map((item) => ({
						...item,
						value: item.name === count.name ? 1 : old,
					})),
				};
			},
		});
		const found = store.read(list, input);
		const total = store.read(count);
		await store.publish(count, undefined, 0);
		const seen: (number | undefined)[] = [];
		const stop = found.subscribe(() => seen.push(total.getSnapshot().value));
		const stopCount = total.subscribe(() => {});
		const waiting = store.prefetch(list, input);
		(await server.call(0)).preview(shelf(['Preview']));
		expect(found.getSnapshot().preview).toBe(true);
		seen.length = 0;
		await store.write(update, input);
		(await server.call(1)).finish(shelf(['New']));
		await waiting;
		stop();
		stopCount();
		expect(seen.length).toBeGreaterThan(0);
		for (const value of seen) expect(value).toBe(1);
		expect(titles(found)).toEqual(['New']);
	});

	it.each([
		'write',
		'delayed write',
		'delayed write with invalidation',
		'publish',
		'publish during refresh',
		'publish with selector invalidation',
	])(
		'rechecks a replacement that first selects a book changed while it was pending (%s)',
		async (source) => {
			const checking = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			const delayed = source.startsWith('delayed');
			const hold = () => {
				checking.resolve();
				return resume.promise;
			};
			const removed = shelf(['Fern Atlas']);
			const list = {
				...books,
				entities(page: Shelf) {
					if (page === removed && source === 'publish with selector invalidation')
						store.invalidate([book.name]);
					return books.entities(page);
				},
				output: {
					'~standard': {
						version: 1 as const,
						vendor: 'test',
						async validate(value: unknown) {
							if (!delayed && value === removed) await hold();
							return { value: value as Shelf };
						},
					},
				},
			};
			const input = { q: 'fern', after: 'B' };
			const update = write({ name: 'update', input: query, invalidates: ['B'] });
			const server = catalog(true);
			const store = createDataStore({
				transport: async (request, signal, preview) => {
					if (request.kind !== 'write') return server.transport(request, signal, preview);
					if (delayed) await hold();
					return {
						ok: true,
						value: undefined,
						refreshed: request.refresh!.map((item) => ({ ...item, value: removed })),
					};
				},
			});
			await store.publish(list, input, shelf([]));
			store.invalidate(['B']);
			const found = store.read(list, input);
			const stop = found.subscribe(() => {});
			const done = vi.fn(() => titles(found));
			const waiting = store.prefetch(list, input).then(done);
			await server.call(0);
			if (delayed) receive(store, [{ remove: book, id: 'Old' }]);
			const refresh = source === 'publish during refresh' && found.refresh();
			if (refresh) await server.call(1);
			const replacement = source.startsWith('publish')
				? store.publish(list, input, removed)
				: store.write(update, input);
			await checking.promise;
			stop();
			if (source === 'delayed write with invalidation') store.invalidate(['book']);
			else if (source !== 'publish with selector invalidation')
				receive(store, [{ remove: book, id: 'Fern Atlas' }]);
			resume.resolve();
			await replacement;
			const retry = await server.call(refresh ? 2 : 1);
			expect(done).not.toHaveBeenCalled();
			expect(titles(found)).toEqual([]);
			retry.finish(shelf(['New']));
			expect(await waiting).toEqual(['New']);
			if (refresh) await refresh;
		},
	);

	it.each([false, true])(
		'rechecks an overtaken publication only for a waiting caller (joined: %s)',
		async (joined) => {
			const server = catalog();
			const store = createDataStore({ transport: server.transport });
			const input = { q: 'fern', after: 'B' };
			const list = { ...books, fresh: 60_000 };
			await store.publish(list, input, shelf([]));
			if (joined) store.invalidate(['B']);
			const found = store.read(list, input);
			const publication = store.publish(list, input, shelf(['Fern Atlas']));
			const waiting = store.prefetch(list, input).then(() => titles(found));
			receive(store, [{ remove: book, id: 'Fern Atlas' }]);
			await publication;
			expect(found.getSnapshot()).toMatchObject({ value: shelf([]), stale: true });
			if (joined) (await server.call(0)).finish(shelf(['New']));
			expect(await waiting).toEqual(joined ? ['New'] : []);
			expect(found.getSnapshot()).toMatchObject({
				stale: !joined,
				refreshing: false,
				error: undefined,
			});
		},
	);

	it.each(['publish', 'write'])(
		'allows another prefetch after a replacement selector throws (%s)',
		async (source) => {
			const error = new Error('Missing books');
			const refused = shelf(['Old']);
			const list = {
				...books,
				entities(page: Shelf) {
					if (page === refused) throw error;
					return books.entities(page);
				},
			};
			const input = { q: 'fern', after: 'B' };
			const update = write({ name: 'update', input: query, invalidates: ['B'] });
			const server = catalog(true);
			const store = createDataStore({
				transport: async (request, signal, preview) =>
					request.kind === 'write'
						? {
								ok: true,
								value: undefined,
								refreshed: request.refresh!.map((item) => ({ ...item, value: refused })),
							}
						: server.transport(request, signal, preview),
			});
			await store.publish(list, input, shelf([]));
			store.invalidate(['B']);
			const found = store.read(list, input);
			const publication = source === 'publish' && store.publish(list, input, refused);
			const stop = found.subscribe(() => {});
			const waiting = store.prefetch(list, input);
			if (publication) {
				await Promise.all([
					expect(publication).rejects.toBe(error),
					expect(waiting).rejects.toBe(error),
				]);
			} else {
				await server.call(0);
				await store.write(update, input);
				await expect(waiting).rejects.toBe(error);
			}
			expect(found.getSnapshot()).toMatchObject({ error, refreshing: false, stale: true });
			const retry = store.prefetch(list, input);
			(await server.call(publication ? 0 : 1)).finish(shelf(['New']));
			await retry;
			stop();
			expect(titles(found)).toEqual(['New']);
		},
	);

	it('keeps waiting when the last reader leaves and invalidates a recheck', async () => {
		const server = catalog(true);
		const store = createDataStore({ transport: server.transport });
		const input = { q: 'fern', after: 'B' };
		const found = store.read(books, input);
		const waiting = store.prefetch(books, input).then(() => titles(found));
		const first = await server.call(0);
		first.preview(shelf(['Preview']));
		const stop = found.subscribe(() => {
			stop();
			store.invalidate(['B']);
		});
		store.invalidate([book.name]);
		first.finish(shelf(['Old']));
		(await server.call(1)).finish(shelf(['Fern Atlas']));
		expect(await waiting).toEqual(['Fern Atlas']);
	});

	it.each([false, true])(
		'releases a rejected prefetch’s replacement unless another caller joins (joined: %s)',
		async (join) => {
			const server = catalog();
			const store = createDataStore({ transport: server.transport });
			const input = { q: 'fern' };
			const found = store.read(books, input);
			const error = new Error('Preview removed');
			let joined: Promise<void> | undefined;
			const waiting = store.prefetch(books, input);
			const first = await server.call(0);
			first.preview(shelf(['Preview']));
			const stop = found.subscribe(() => {
				if (join) joined = store.prefetch(books, input);
				throw error;
			});
			store.invalidate([book.name]);
			first.finish(shelf(['Old']));
			await expect(waiting).rejects.toBe(error);
			const replacement = await server.call(1);
			stop();
			expect(replacement.signal.aborted).toBe(!join);
			if (join) {
				replacement.finish(shelf(['Fern Atlas']));
				await joined;
				expect(titles(found)).toEqual(['Fern Atlas']);
			}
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

	it.each(['success', 'selector failure', 'unsubscribe'])(
		'waits for a page recheck without keeping it subscribed (%s)',
		async (outcome) => {
			const server = catalog();
			const store = createDataStore({ transport: server.transport });
			const error = new Error('Missing books');
			const list = pages(
				store,
				{
					...books,
					entities(page) {
						if (page.books[0]?.title === 'Invalid') throw error;
						return books.entities(page);
					},
				},
				{ q: 'fern' },
				byCursor,
			);
			const stop = list.subscribe(() => {});
			(await server.call(0)).finish(shelf([], 'B'));
			await loaded(list);
			const finished = vi.fn(() => titles(list));
			const more = list.loadMore().then(finished);
			const second = await server.call(1);
			receive(store, [{ invalidates: [book.name] }]);
			second.finish(shelf(['Old']));
			const retry = await server.call(2);
			expect(finished).not.toHaveBeenCalled();
			if (outcome === 'unsubscribe') {
				stop();
				expect(retry.signal.aborted).toBe(true);
				await more;
				return;
			}
			if (outcome === 'selector failure') {
				retry.finish(shelf(['Invalid']));
				await expect(more).rejects.toBe(error);
				expect(list.getSnapshot().error).toBe(error);
			} else {
				retry.finish(shelf(['New']));
				expect(await more).toEqual(['New']);
			}
			expect(list.getSnapshot().loadingMore).toBe(false);
			stop();
		},
	);

	it('waits for a prefetched page to reload when its reply first reveals an invalidated entity', async () => {
		const server = catalog();
		const store = createDataStore({ transport: server.transport });
		const list = pages(store, books, { q: 'fern' }, byCursor);
		const stop = list.subscribe(() => {});
		(await server.call(0)).finish(shelf([], 'B'));
		await loaded(list);

		const finished = vi.fn(() => titles(list));
		const more = list.loadMore().then(finished);
		const second = await server.call(1);
		const page = store.read(books, second.input);
		const prefetched = store.prefetch(books, second.input).then(() => titles(page));
		const first = loading(store, page).then(() => titles(page));
		store.invalidate([book.name]);
		second.finish(shelf(['Old']));
		const retry = await server.call(2);
		retry.preview(shelf(['Preview']));
		expect(await first).toEqual(['Preview']);
		store.invalidate(['B']);
		const replacement = await server.call(3);
		expect(retry.signal.aborted).toBe(true);
		expect(finished).not.toHaveBeenCalled();
		replacement.finish(shelf(['Tree Ferns']));
		expect(await more).toEqual(['Tree Ferns']);
		expect(await prefetched).toEqual(['Tree Ferns']);
		stop();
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
