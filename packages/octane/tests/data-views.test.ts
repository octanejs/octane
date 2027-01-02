import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as devalue from 'devalue';
import {
	createDataOwner,
	createDataStore,
	createReplica,
	DataError,
	DataUncertainError,
	entity,
	memoryStorage,
	pages,
	read,
	receive,
	view,
	write,
	type DataStore,
	type ReadHandle,
	type Transport,
} from '../src/data/index.js';
import { createDataHandler } from '../src/data/server.js';
import { holdOneReply, schema } from './_data-todos.js';
import { collectGarbage } from './_helpers.js';

interface BookRow {
	id: string;
	title: string;
	starred: boolean;
	shelf: 'A' | 'B';
	/** Left out while a book has none. */
	note?: string | undefined;
}

const isBook = (value: any) =>
	typeof value?.id === 'string' && typeof value.title === 'string' && value.title !== '';
const Book = entity('book', schema<BookRow>(isBook));

const library = view({ name: 'books.library', of: Book, order: [['title', 'asc']], limit: 3 });
const bookmarks = view({
	name: 'books.bookmarks',
	of: Book,
	where: (book) => book.starred,
	order: [['title', 'asc']],
	limit: 3,
});
const shelf = view({
	name: 'books.shelf',
	of: Book,
	input: schema<{ shelf: 'A' | 'B' }>((value) => value?.shelf === 'A' || value?.shelf === 'B'),
	where: (book, input) => book.shelf === input.shelf,
	order: [['title', 'desc']],
	limit: 3,
});

const patchInput = schema<Partial<BookRow> & { id: string }>(
	(value) => typeof value?.id === 'string',
);
// `Book.one` as the output: the reply is the saved record, with no `record` to write.
const star = write({ name: 'books.star', input: patchInput, output: Book.one, patches: Book });
const rename = write({ name: 'books.rename', input: patchInput, output: Book.one, patches: Book });
/** The same patch without `record`: views learn the result only by reloading. */
const renameBlind = write({ name: 'books.renameBlind', input: patchInput, patches: Book });
/** A write that names no record: it stars every book, and says which reads that changes. */
const starAll = write({
	name: 'books.starAll',
	input: schema<{ starred: boolean }>((value) => typeof value?.starred === 'boolean'),
	invalidates: ['book'],
});
const add = write({
	name: 'books.add',
	input: schema<{ title: string }>((value) => typeof value?.title === 'string'),
	output: schema<BookRow>(isBook),
	creates: Book,
	draft: (input, id) => ({ id, title: input.title, starred: false, shelf: 'A' }),
	serverId: (book) => book.id,
	record: (book) => book,
});
const remove = write({
	name: 'books.remove',
	input: schema<{ id: string }>((value) => typeof value?.id === 'string'),
	removes: Book,
});

/** Results only the server can order: here, most recently added first. */
const search = read({
	name: 'books.search',
	input: schema<{ q: string }>((value) => typeof value?.q === 'string'),
	// `Book.list` as the output selects every book, with no `entities` to write.
	output: Book.list,
});

/** One book, as a detail page reads it. */
const bookById = read({
	name: 'books.byId',
	input: schema<{ id: string }>((value) => typeof value?.id === 'string'),
	output: Book.one,
});

const titles = (handle: ReadHandle<BookRow[]>) =>
	handle.getSnapshot().value?.map((book) => book.title);

/** A library server that serves each view from its own rule, logs every request, and can hold writes. */
function libraryServer(count = 10) {
	const books = new Map<string, BookRow>();
	for (let index = 0; index < count; index++) {
		const id = `b${index}`;
		books.set(id, {
			id,
			title: `Book ${String(index).padStart(2, '0')}`,
			starred: index % 2 === 0,
			shelf: index % 3 === 0 ? 'B' : 'A',
		});
	}
	const log: string[] = [];
	const refuse = new Set<string>();
	let next = 0;
	const serve =
		(contract: typeof library | typeof shelf) =>
		(input: { offset: number; limit: number; shelf?: 'A' | 'B' }) => {
			log.push(`${contract.name} ${input.offset}+${input.limit}`);
			return [...books.values()]
				.filter((book) => contract.view.where(book, input))
				.sort(contract.view.compare)
				.slice(input.offset, input.offset + input.limit)
				.map((book) => ({ ...book }));
		};
	const patch = (input: Partial<BookRow> & { id: string }) => {
		log.push(`patch ${input.id}`);
		if (refuse.has(input.id)) throw new DataError('refused');
		const book = books.get(input.id);
		if (!book) throw new DataError('missing');
		Object.assign(book, input);
		// The server's record can differ from the edit: it keeps titles trimmed.
		book.title = book.title.trim();
		return { ...book };
	};
	const handler = createDataHandler({}, (handle) => [
		handle(library, serve(library)),
		handle(bookmarks, serve(bookmarks)),
		handle(shelf, serve(shelf)),
		handle(search, (input) => {
			log.push(`books.search ${input.q}`);
			return [...books.values()]
				.filter((book) => book.title.includes(input.q))
				.reverse()
				.map((book) => ({ ...book }));
		}),
		handle(bookById, (input) => {
			log.push(`books.byId ${input.id}`);
			const book = books.get(input.id);
			if (!book) throw new DataError('missing');
			return { ...book };
		}),
		handle(star, patch),
		handle(rename, patch),
		handle(renameBlind, (input) => void patch(input)),
		handle(starAll, ({ starred }) => {
			log.push('starAll');
			for (const book of books.values()) book.starred = starred;
		}),
		handle(add, (input) => {
			log.push(`add ${input.title}`);
			const book: BookRow = { id: `srv-${++next}`, title: input.title, starred: false, shelf: 'A' };
			books.set(book.id, book);
			return { ...book };
		}),
		handle(remove, (input) => {
			log.push(`remove ${input.id}`);
			books.delete(input.id);
		}),
	]);
	const direct = handler.transport(new Request('https://app.test/data'));
	const held: Array<() => void> = [];
	let holding = false;
	const transport: Transport = async (request, signal) => {
		if (holding && request.kind === 'write') await new Promise<void>((done) => held.push(done));
		return direct(request, signal);
	};
	return {
		books,
		log,
		refuse,
		transport,
		/** The titles a view's first window should show. */
		titles: (contract: typeof library) =>
			[...books.values()]
				.filter((book) => contract.view.where(book, undefined))
				.sort(contract.view.compare)
				.slice(0, 3)
				.map((book) => book.title),
		hold: () => void (holding = true),
		release: () => {
			holding = false;
			held.splice(0).forEach((done) => done());
		},
	};
}

async function ready<T>(handle: ReadHandle<T>) {
	const notify = vi.fn();
	handle.subscribe(notify);
	await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('ready'));
	return notify;
}

const quiet = () => new Promise((resolve) => setTimeout(resolve, 10));

describe('octane/data views', () => {
	it('loads the window it shows plus a margin, and shows only the window', async () => {
		const server = libraryServer(40);
		const store = createDataStore({ transport: server.transport });
		const page = store.read(library, { offset: 25 });
		await ready(page);

		expect(titles(page)).toEqual(['Book 25', 'Book 26', 'Book 27']);
		expect(server.log).toEqual(['books.library 5+44']);
	});

	it('moves a starred record into a sorted view in the task that starred it, and keeps it on confirm', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const marks = store.read(bookmarks, undefined);
		const all = store.read(library, { limit: 10 });
		await ready(marks);
		await ready(all);
		expect(titles(marks)).toEqual(['Book 00', 'Book 02', 'Book 04']);
		server.log.length = 0;

		const saved = store.write(star, { id: 'b1', starred: true });
		expect(titles(marks)).toEqual(['Book 00', 'Book 01', 'Book 02']);

		await saved;
		await quiet();
		expect(titles(marks)).toEqual(['Book 00', 'Book 01', 'Book 02']);
		// The reply carried the record, so no view reloaded.
		expect(server.log).toEqual(['patch b1']);
	});

	it('takes a refused edit back out of every view', async () => {
		const server = libraryServer();
		server.refuse.add('b1');
		const store = createDataStore({ transport: server.transport });
		const marks = store.read(bookmarks, undefined);
		// A view places an edited record only once some view has loaded it.
		await ready(store.read(library, undefined));
		await ready(marks);

		const saved = store.write(star, { id: 'b1', starred: true });
		expect(titles(marks)).toEqual(['Book 00', 'Book 01', 'Book 02']);
		await expect(saved).rejects.toMatchObject({ code: 'refused' });
		expect(titles(marks)).toEqual(['Book 00', 'Book 02', 'Book 04']);
	});

	it('reorders a renamed record in every view that shares it, including a later page', async () => {
		const server = libraryServer(50);
		const store = createDataStore({ transport: server.transport });
		const first = store.read(library, undefined);
		const later = store.read(library, { offset: 25 });
		const shelfA = store.read(shelf, { shelf: 'A' });
		await ready(first);
		await ready(later);
		await ready(shelfA);
		expect(titles(later)).toEqual(['Book 25', 'Book 26', 'Book 27']);
		expect(titles(shelfA)).toEqual(['Book 49', 'Book 47', 'Book 46']);
		server.log.length = 0;

		server.hold();
		const saved = store.write(rename, { id: 'b1', title: 'Book 99' });
		// b1 moved from above the later page to the end, so every row there moved up one place.
		expect(titles(first)).toEqual(['Book 00', 'Book 02', 'Book 03']);
		expect(titles(later)).toEqual(['Book 26', 'Book 27', 'Book 28']);
		expect(titles(shelfA)).toEqual(['Book 99', 'Book 49', 'Book 47']);

		server.release();
		await saved;
		await quiet();
		expect(titles(first)).toEqual(['Book 00', 'Book 02', 'Book 03']);
		expect(titles(later)).toEqual(['Book 26', 'Book 27', 'Book 28']);
		expect(titles(shelfA)).toEqual(['Book 99', 'Book 49', 'Book 47']);
	});

	it("shows the server's record once a write returns it", async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const all = store.read(library, undefined);
		await ready(all);
		server.log.length = 0;

		const saved = store.write(rename, { id: 'b0', title: '  Book 00 (2nd)' });
		expect(titles(all)).toEqual(['  Book 00 (2nd)', 'Book 01', 'Book 02']);
		await saved;
		expect(titles(all)).toEqual(['Book 00 (2nd)', 'Book 01', 'Book 02']);
		await quiet();
		expect(server.log).toEqual(['patch b0']);
	});

	it('keeps a later page in place once a removal above it is confirmed', async () => {
		const server = libraryServer(50);
		const store = createDataStore({ transport: server.transport });
		const later = store.read(library, { offset: 25 });
		await ready(store.read(library, undefined));
		await ready(later);

		const removed = store.write(remove, { id: 'b1' });
		expect(titles(later)).toEqual(['Book 26', 'Book 27', 'Book 28']);
		await removed;
		await vi.waitFor(() => expect(later.getSnapshot().refreshing).toBe(false));
		expect(titles(later)).toEqual(['Book 26', 'Book 27', 'Book 28']);
	});

	/** The first page, and a later one that knows the rows before 'Book 20' only by count. */
	async function twoPages(transport?: (server: ReturnType<typeof libraryServer>) => Transport) {
		const server = libraryServer(90);
		const store = createDataStore({ transport: transport?.(server) ?? server.transport });
		const first = store.read(library, undefined);
		const later = store.read(library, { offset: 40 });
		await ready(first);
		await ready(later);
		server.log.length = 0;
		const shown = [titles(later)![0]];
		later.subscribe(() => {
			const title = titles(later)![0];
			if (shown.at(-1) !== title) shown.push(title);
		});
		return { server, store, first, later, shown };
	}
	const book = (id: string, title: string): BookRow => ({ id, title, starred: false, shelf: 'A' });

	it.each([
		['added', 'Book 39', (books) => void books.set('new', book('new', 'Book 05a'))],
		[
			'added with NaN',
			'Book 39',
			(books) => void books.set('new', { ...book('new', 'Book 05a'), pages: NaN } as BookRow),
		],
		['removed', 'Book 41', (books) => void books.delete('b5')],
		['moved below the page', 'Book 41', (books) => void books.set('b5', book('b5', 'Zebra'))],
		[
			'moved there from below the page',
			'Book 39',
			(books) => void books.set('b80', book('b80', 'A')),
		],
	] satisfies [string, string, (books: Map<string, BookRow>) => void][])(
		'moves a later page once when a row above it was %s and the first page loaded that before the feed reported it',
		async (_, title, change) => {
			const { server, store, first, later, shown } = await twoPages();
			const before = new Map([...server.books].map(([id, row]) => [id, { ...row }]));
			change(server.books);
			await first.refresh();
			expect(shown).toEqual(['Book 40']);
			const report = () => {
				for (const id of new Set([...before.keys(), ...server.books.keys()])) {
					const value = server.books.get(id);
					if (!value) receive(store, [{ remove: Book, id }]);
					else if (value.title !== before.get(id)?.title)
						// A feed's rows can have other fields than a list's, in another order.
						receive(store, [{ put: Book, value: { pages: 90, ...value } as BookRow }]);
				}
			};
			report();
			await vi.waitFor(() => expect(titles(later)![0]).toBe(title));
			// The page has the change now, however often it is reported.
			report();
			await quiet();
			expect(shown).toEqual(['Book 40', title]);
			expect(server.log).toEqual(['books.library 0+24', 'books.library 20+44']);
		},
	);

	it.each([
		['remove', (store) => store.write(remove, { id: 'b5' })],
		['move', (store) => store.write(rename, { id: 'b5', title: 'Zebra' })],
	] satisfies [string, (store: DataStore) => Promise<unknown>][])(
		'keeps a later page in place after a write to %s a row above it that the first page loaded before the reply',
		async (_, change) => {
			const reply = Promise.withResolvers<void>();
			const { server, store, first, later, shown } = await twoPages(
				({ transport }) =>
					async (request, signal) => {
						const answer = await transport(request, signal);
						if (request.kind === 'write') await reply.promise;
						return answer;
					},
			);
			const saved = change(store);
			expect(shown).toEqual(['Book 40', 'Book 41']);
			await vi.waitFor(() => expect(server.log).toHaveLength(1));
			await first.refresh();
			reply.resolve();
			await saved;
			await vi.waitFor(() => expect(later.getSnapshot().refreshing).toBe(false));
			expect(titles(later)![0]).toBe('Book 41');
		},
	);

	it('leaves a later page’s load alone when it started after the one that was ahead of the reply', async () => {
		const reply = Promise.withResolvers<void>();
		const loaded = Promise.withResolvers<void>();
		const { server, store, first, later } = await twoPages(
			({ transport, log }) =>
				async (request, signal) => {
					const answer = await transport(request, signal);
					if (request.kind === 'write') await reply.promise;
					else if (log.length === 3) await loaded.promise;
					return answer;
				},
		);
		const saved = store.write(remove, { id: 'b5' });
		await vi.waitFor(() => expect(server.log).toHaveLength(1));
		await first.refresh();
		const refreshed = later.refresh();
		await vi.waitFor(() => expect(server.log).toHaveLength(3));
		reply.resolve();
		await saved;
		loaded.resolve();
		await refreshed;
		await quiet();
		expect(titles(later)![0]).toBe('Book 41');
		expect(server.log).toEqual(['remove b5', 'books.library 0+24', 'books.library 20+44']);
	});

	it('loads a later page no more for a change its own load already had', async () => {
		const { server, store, first, later, shown } = await twoPages();
		server.books.delete('b5');
		server.books.set('new', book('new', 'Book 06a'));
		server.books.delete('b7');
		await first.refresh();
		await later.refresh();
		expect(shown).toEqual(['Book 40', 'Book 41']);
		server.log.length = 0;
		receive(store, [{ remove: Book, id: 'b5' }]);
		receive(store, [{ put: Book, value: { ...server.books.get('new')! } }]);
		receive(store, [{ remove: Book, id: 'b7' }]);
		await quiet();
		expect(shown).toEqual(['Book 40', 'Book 41']);
		expect(server.log).toEqual([]);
	});

	it('does not load a later page when a record above it changes in place', async () => {
		const server = libraryServer(90);
		const store = createDataStore({ transport: server.transport });
		const later = store.read(library, { offset: 40 });
		await ready(later);
		// The first page is opened last, so the later one may have missed any of its records.
		await ready(store.read(library, undefined));
		server.log.length = 0;
		for (const id of ['b1', 'b2', 'b3']) {
			const value = server.books.get(id)!;
			value.starred = !value.starred;
			receive(store, [{ put: Book, value: { ...value } }]);
		}
		await quiet();
		expect(titles(later)![0]).toBe('Book 40');
		expect(server.log).toEqual([]);
	});

	it('moves a later page down when a new record lands above it', async () => {
		const server = libraryServer(50);
		const store = createDataStore({ transport: server.transport });
		const later = store.read(library, { offset: 25 });
		await ready(later);

		server.hold();
		const added = store.write(add, { title: 'Book 00a' });
		expect(titles(later)).toEqual(['Book 24', 'Book 25', 'Book 26']);
		server.release();
		await added;
		await vi.waitFor(() => expect(later.getSnapshot().refreshing).toBe(false));
		expect(titles(later)).toEqual(['Book 24', 'Book 25', 'Book 26']);
	});

	it('keeps the same snapshot when an edit leaves the window unchanged', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const marks = store.read(bookmarks, undefined);
		await ready(store.read(library, { limit: 10 }));
		await ready(marks);
		const before = marks.getSnapshot();

		// b9 is unstarred, so it is in no bookmark window before or after.
		const saved = store.write(rename, { id: 'b9', title: 'Book 09b' });
		expect(marks.getSnapshot()).toBe(before);
		await saved;
		expect(marks.getSnapshot()).toBe(before);
	});

	it('reloads the views a write reaches when its reply carries no record', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const all = store.read(library, undefined);
		await ready(all);
		server.log.length = 0;

		await store.write(renameBlind, { id: 'b0', title: 'Book 99' });
		await vi.waitFor(() => expect(all.getSnapshot().refreshing).toBe(false));
		expect(titles(all)).toEqual(['Book 01', 'Book 02', 'Book 03']);
		expect(server.log).toEqual(['patch b0', 'books.library 0+24']);
	});

	it('places a new record by its rule and replaces it with the server record on confirm', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const shelfA = store.read(shelf, { shelf: 'A', limit: 10 });
		await ready(shelfA);
		server.log.length = 0;

		server.hold();
		const added = store.write(add, { title: 'Book 05a' });
		const local = shelfA.getSnapshot().value!.find((book) => book.title === 'Book 05a')!;
		expect(titles(shelfA)).toEqual([
			'Book 08',
			'Book 07',
			'Book 05a',
			'Book 05',
			'Book 04',
			'Book 02',
			'Book 01',
		]);

		server.release();
		await added;
		await quiet();
		const rows = shelfA.getSnapshot().value!;
		expect(rows.map((book) => book.title)).toEqual(titles(shelfA));
		expect(rows.filter((book) => book.title === 'Book 05a')).toEqual([
			{ id: 'srv-1', title: 'Book 05a', starred: false, shelf: 'A' },
		]);
		expect(local.id).not.toBe('srv-1');
		expect(server.log).toEqual(['add Book 05a']);
	});

	it('drops a removed record from every view without reloading them', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const all = store.read(library, undefined);
		const marks = store.read(bookmarks, undefined);
		await ready(all);
		await ready(marks);
		server.log.length = 0;

		const removed = store.write(remove, { id: 'b0' });
		expect(titles(all)).toEqual(['Book 01', 'Book 02', 'Book 03']);
		expect(titles(marks)).toEqual(['Book 02', 'Book 04', 'Book 06']);
		await removed;
		await quiet();
		expect(titles(all)).toEqual(['Book 01', 'Book 02', 'Book 03']);
		expect(server.log).toEqual(['remove b0']);
	});

	it.each(['confirmed by their replies', 'settled after their replies are lost'])(
		'keeps removed records out of a refresh that started before their removals were %s, and takes the rest of it',
		async (how) => {
			const server = libraryServer();
			const older = holdOneReply(server.transport);
			const lost = how !== 'confirmed by their replies';
			const store = createDataStore({
				transport: async (request, signal) => {
					const reply = await older.transport(request, signal);
					if (lost && request.kind === 'write') throw new Error('lost');
					return reply;
				},
			});
			const all = store.read(library, undefined);
			const notify = await ready(all);
			server.books.get('b4')!.title = 'Book 02b';
			older.hold();
			const refresh = all.refresh();
			await older.answered;
			const shown: (string[] | undefined)[] = [];
			notify.mockImplementation(() => shown.push(titles(all)));
			server.log.length = 0;

			for (const id of ['b0', 'b1']) {
				const removal = store.write(remove, { id });
				if (!lost) await removal;
				else {
					const error = await removal.catch((reason: DataUncertainError) => reason);
					expect(error).toBeInstanceOf(DataUncertainError);
					store.settle((error as DataUncertainError).operationId, true);
				}
			}
			older.release();
			await refresh;
			expect(titles(all)).toEqual(['Book 02', 'Book 02b', 'Book 03']);
			expect(shown.flat()).not.toContain('Book 00');
			await quiet();
			// The list is checked once, however many records go while one refresh runs.
			expect(server.log).toEqual(['remove b0', 'remove b1', 'books.library 0+24']);
		},
	);

	it('shows a record added back before its removal was confirmed here', async () => {
		const server = libraryServer();
		const removing = holdOneReply(server.transport);
		const refreshing = holdOneReply(removing.transport);
		const store = createDataStore({ transport: refreshing.transport });
		const all = store.read(library, undefined);
		await ready(all);
		const book = server.books.get('b0')!;
		removing.hold();
		const removal = store.write(remove, { id: 'b0' });
		await removing.answered;
		// Another user adds it back, and a refresh reads it, before the removal's reply arrives.
		server.books.set('b0', book);
		refreshing.hold();
		const refresh = all.refresh();
		await refreshing.answered;
		removing.release();
		await removal;
		expect(titles(all)).toEqual(['Book 01', 'Book 02', 'Book 03']);

		refreshing.release();
		await refresh;
		await vi.waitFor(() => expect(titles(all)).toEqual(['Book 00', 'Book 01', 'Book 02']));
	});

	it.each([false, true])(
		'restores a saved view with a record that was removed and then added back (streamed: %s)',
		async (streamed) => {
			const server = libraryServer();
			let offline = false;
			const store = createDataStore({
				transport: (request, signal) =>
					offline ? new Promise(() => {}) : server.transport(request, signal),
				persist: {
					storage: memoryStorage(),
					partition: 'ada',
					key: 'a session secret of at least sixteen bytes',
					delay: 0,
				},
			});
			const brief = view({
				name: library.name,
				of: Book,
				order: [['title', 'asc']],
				limit: 3,
				keep: 1,
				persist: true,
			});
			const all = store.read(brief, undefined);
			const stop = all.subscribe(() => {});
			await vi.waitFor(() => expect(all.getSnapshot().status).toBe('ready'));
			const book = server.books.get('b0')!;
			await store.write(remove, { id: 'b0' });
			server.books.set('b0', book);
			await all.refresh();
			expect(titles(all)).toEqual(['Book 00', 'Book 01', 'Book 02']);
			await quiet();
			stop();
			// Past `keep`, only the saved copy is left.
			await quiet();
			if (streamed) {
				const rendering = createDataStore({ transport: server.transport });
				const input = { q: '' };
				await rendering.publish(search, input, []);
				store.seedReceiver([store.read(search, input)])(
					rendering.dehydrateReads([rendering.read(search, input)]),
				);
				await rendering.retire();
			}
			offline = true;
			const again = store.read(brief, undefined);
			again.subscribe(() => {});
			await vi.waitFor(() => expect(titles(again)).toEqual(['Book 00', 'Book 01', 'Book 02']));
		},
	);

	it('rechecks a saved library row missing from a newer empty bookmarks window', async () => {
		const server = libraryServer(1);
		const persist = {
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
		};
		const all = { ...library, persist: true, fresh: Infinity };
		const first = createDataStore({ transport: server.transport, persist });
		await first.prefetch(all, undefined);
		await first.dispose();

		server.books.get('b0')!.starred = false;
		const store = createDataStore({ transport: server.transport, persist });
		await store.prefetch(bookmarks, undefined);
		const rows = store.read(all);
		const stop = rows.subscribe(() => {});
		await vi.waitFor(() =>
			expect(rows.getSnapshot().value).toMatchObject([{ id: 'b0', starred: false }]),
		);
		expect(titles(store.read(bookmarks))).toEqual([]);
		stop();
		await store.retire();
	});

	it('remembers the last removal of a record removed twice', async () => {
		const server = libraryServer(1100);
		const older = holdOneReply(server.transport);
		const store = createDataStore({ transport: older.transport });
		const all = store.read(library, undefined);
		await ready(all);
		const book = server.books.get('b0')!;
		await store.write(remove, { id: 'b0' });
		server.books.set('b0', book);
		// As many as the store remembers, the first removal included.
		const others = Array.from({ length: 1023 }, (_, at) => `b${at + 50}`);
		await Promise.all(others.map((id) => store.write(remove, { id })));
		older.hold();
		const refresh = all.refresh();
		await older.answered;
		await store.write(remove, { id: 'b0' });
		// One more, outside what the refresh loaded, so the store forgets its oldest.
		await store.write(remove, { id: 'b49' });
		older.release();
		await refresh;
		await quiet();
		expect(titles(all)).not.toContain('Book 00');
	});

	it("keeps a removed record out of a view that another write's earlier reply refreshes", async () => {
		const server = libraryServer();
		const older = holdOneReply(server.transport);
		const store = createDataStore({ transport: older.transport });
		const all = store.read(library, undefined);
		const notify = await ready(all);
		// Its reply brings the views it affects, read before the removal.
		older.hold();
		const renamed = store.write(renameBlind, { id: 'b1', title: 'Book 01b' });
		await older.answered;
		await store.write(remove, { id: 'b0' });
		const shown: (string[] | undefined)[] = [];
		notify.mockImplementation(() => shown.push(titles(all)));

		older.release();
		await renamed;
		await quiet();
		expect(titles(all)).toEqual(['Book 01b', 'Book 02', 'Book 03']);
		expect(shown.flat()).not.toContain('Book 00');
	});

	it.each<[string, (store: DataStore) => Promise<unknown>]>([
		['renames a record', (store) => store.write(rename, { id: 'b0', title: 'Book 00b' })],
		['moves one past the window', (store) => store.write(rename, { id: 'b0', title: 'Book 99' })],
		['moves one into a view', (store) => store.write(star, { id: 'b1', starred: true })],
		['moves one out of a view', (store) => store.write(star, { id: 'b0', starred: false })],
		['adds one', (store) => store.write(add, { title: 'Book 00a' })],
		[
			'another view has loaded since',
			async (store) => {
				await store.write(rename, { id: 'b0', title: 'Book 00b' });
				await store.prefetch(shelf, { shelf: 'B' });
			},
		],
	])("keeps a confirmed edit that %s when another write's earlier reply lands", async (_, edit) => {
		const server = libraryServer(40);
		const older = holdOneReply(server.transport);
		const store = createDataStore({ transport: older.transport });
		const views = [library, bookmarks].map((contract) => ({
			contract,
			handle: store.read(contract, undefined),
		}));
		for (const { handle } of views) await ready(handle);
		// Its reply brings both views, read before the edit.
		older.hold();
		const renamed = store.write(renameBlind, { id: 'b2', title: 'Book 02b' });
		await older.answered;
		await edit(store);
		server.log.length = 0;
		const shown = views.map(({ contract, handle }) => {
			const seen = [titles(handle)];
			handle.subscribe(() => seen.push(titles(handle)));
			return { seen, expected: server.titles(contract) };
		});

		older.release();
		await renamed;
		await quiet();
		for (const { seen, expected } of shown) expect(seen).toEqual(seen.map(() => expected));
		expect(server.log).toEqual([]);
	});

	it("shows a write's own result over an edit to the same record it waited for", async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const all = store.read(library, undefined);
		await ready(all);
		const first = store.write(rename, { id: 'b0', title: 'Book 00 (2nd)' });
		const second = store.write(renameBlind, { id: 'b0', title: 'Book 00 (3rd)' });
		await Promise.all([first, second]);
		await quiet();
		expect(titles(all)).toEqual(['Book 00 (3rd)', 'Book 01', 'Book 02']);
	});

	it('shows a removed record again once a write sent after the removal restores it', async () => {
		const server = libraryServer();
		const book = server.books.get('b0')!;
		const store = createDataStore({
			transport: (request, signal) => {
				if (request.kind === 'write' && request.name === renameBlind.name)
					server.books.set('b0', book);
				return server.transport(request, signal);
			},
		});
		const all = store.read(library, undefined);
		await ready(all);
		server.log.length = 0;
		const removed = store.write(remove, { id: 'b0' });
		const restored = store.write(renameBlind, { id: 'b0', title: 'Book 00 (restored)' });
		await Promise.all([removed, restored]);
		await quiet();
		expect(titles(all)).toEqual(['Book 00 (restored)', 'Book 01', 'Book 02']);
		// Its reply was read after the removal, so nothing is asked for again.
		expect(server.log).toEqual(['remove b0', 'patch b0', 'books.library 0+24']);
	});

	it.each([
		['before', 'b1', 'so each view asks once', ['books.library 0+24', 'books.bookmarks 0+24']],
		['after', 'b1', 'so each view asks once', ['books.library 0+24', 'books.bookmarks 0+24']],
		// Already starred, so both replies have the same record.
		['before', 'b0', 'and asks nothing where the replies agree', []],
	])(
		'shows what the server has after an edit made just %s a write to every record (%s), %s',
		async (when, id, _, asked) => {
			const server = libraryServer();
			const edit = holdOneReply(server.transport);
			const bulk = holdOneReply(edit.transport);
			const store = createDataStore({ transport: bulk.transport });
			const all = store.read(library, undefined);
			const marks = store.read(bookmarks, undefined);
			await ready(all);
			await ready(marks);
			const title = `${server.books.get(id)!.title}b`;
			const writes: Promise<unknown>[] = [];
			const sendEdit = async () => {
				edit.hold();
				writes.push(store.write(rename, { id, title }));
				await edit.answered;
			};
			const sendBulk = async () => {
				bulk.hold();
				writes.push(store.write(starAll, { starred: true }));
				await bulk.answered;
			};
			for (const send of when === 'before' ? [sendEdit, sendBulk] : [sendBulk, sendEdit])
				await send();
			server.log.length = 0;

			// Whichever the server applied last, the edit's reply arrives first.
			edit.release();
			await quiet();
			bulk.release();
			await Promise.all(writes);
			await quiet();
			expect(titles(all)).toEqual(server.titles(library));
			expect(titles(marks)).toEqual(server.titles(bookmarks));
			expect(server.log).toEqual(asked);
		},
	);

	it('keeps a removed record out of a view first read from its server render after the removal', async () => {
		const server = libraryServer();
		const rendered = createDataStore({ transport: server.transport });
		await rendered.prefetch(library, undefined);
		await rendered.prefetch(bookmarks, undefined);
		const store = createDataStore({ transport: server.transport, seed: rendered.dehydrate() });
		expect(titles(store.read(library, undefined))).toEqual(['Book 00', 'Book 01', 'Book 02']);
		await store.write(remove, { id: 'b0' });
		expect(titles(store.read(bookmarks, undefined))).toEqual(['Book 02', 'Book 04', 'Book 06']);
	});

	it('reloads a seeded window opened by an abort listener as a removal shifts it', async () => {
		const server = libraryServer(30);
		const rendered = createDataStore({ transport: server.transport });
		const input = { offset: 21 };
		const page = { ...library, fresh: Infinity };
		await rendered.prefetch(page, input);
		const held = holdOneReply(server.transport);
		let opened = false;
		const store: DataStore = createDataStore({
			seed: rendered.dehydrate(),
			transport(request, signal) {
				if (request.name === search.name)
					signal.addEventListener('abort', () => {
						opened = true;
						store.read(page, input);
					});
				return held.transport(request, signal);
			},
		});
		held.hold();
		const stop = store.read({ ...search, tags: ['book'] }, { q: 'Book' }).subscribe(() => {});
		await held.answered;
		await store.write(remove, { id: 'b0' });
		held.release();
		await store.prefetch(page, input);
		expect(opened).toBe(true);
		expect(titles(store.read(page, input))).toEqual(['Book 22', 'Book 23', 'Book 24']);
		stop();
		await store.retire();
		await rendered.retire();
	});

	it("shows a record its own removal's reply still lists, and one added back later", async () => {
		const server = libraryServer(2);
		const archive = { ...remove, invalidates: ['archive'] };
		const list = { ...library, tags: ['archive'] };
		const store = createDataStore({
			transport: async (request, signal) => {
				const book = server.books.get('b0')!;
				const reply = await server.transport(request, signal);
				// This server keeps what it archives in the list.
				if (request.kind !== 'write' || request.name !== archive.name) return reply;
				const kept = { ...book, title: 'Archived' };
				server.books.set('b0', kept);
				return {
					...reply,
					refreshed: request.refresh!.map((item) => ({ ...item, value: [kept] })),
				} as typeof reply;
			},
		});
		const all = store.read(list, undefined);
		await ready(all);
		await store.write(archive, { id: 'b0' });
		await vi.waitFor(() => expect(titles(all)).toEqual(['Archived']));

		store.invalidate(['archive']);
		await vi.waitFor(() => expect(titles(all)).toEqual(['Archived', 'Book 01']));
	});

	it('reloads a window once when edits leave it too few rows, then fills it', async () => {
		const server = libraryServer(40);
		const store = createDataStore({ transport: server.transport });
		const all = store.read(library, undefined);
		await ready(all);
		server.log.length = 0;

		server.hold();
		const removals = [];
		// The window holds 24 rows; removing 22 leaves too few to show 3.
		for (let index = 0; index < 22; index++) {
			removals.push(store.write(remove, { id: `b${index}` }));
		}
		server.release();
		await Promise.all(removals);
		await vi.waitFor(() => expect(titles(all)).toEqual(['Book 22', 'Book 23', 'Book 24']));
		expect(server.log.filter((line) => line.startsWith('books.'))).toEqual(['books.library 0+24']);
	});

	it.each(['nothing', 'a refresh', 'an invalidation', 'a cancelled load'])(
		'asks once for the rows a window lacks when %s comes first, and again for a later reader',
		async (first) => {
			const server = libraryServer(40);
			let offline = false;
			const transport = vi.fn<Transport>((request, signal) =>
				offline ? Promise.reject(new Error('offline')) : server.transport(request, signal),
			);
			const store = createDataStore({ transport });
			const all = store.read({ ...library, cancel: true } as typeof library, undefined);
			const stop = all.subscribe(() => {});
			all.subscribe(() => {}, { fetch: false });
			await vi.waitFor(() => expect(all.getSnapshot().status).toBe('ready'));
			transport.mockClear();

			offline = true;
			const gone = Array.from({ length: 22 }, (_, index) => `b${index}`);
			for (const id of gone) server.books.delete(id);
			receive(
				store,
				gone.map((id) => ({ remove: Book, id })),
			);
			expect(titles(all)).toEqual(['Book 22', 'Book 23']);
			if (first === 'a refresh') all.refresh().catch(() => {});
			else if (first !== 'nothing') store.invalidate(['book']);
			if (first === 'a cancelled load') stop();
			await quiet();
			expect(transport).toHaveBeenCalledTimes(first === 'a cancelled load' ? 0 : 1);

			offline = false;
			stop();
			await ready(all);
			await vi.waitFor(() => expect(titles(all)).toEqual(['Book 22', 'Book 23', 'Book 24']));
			expect(all.getSnapshot().error).toBeUndefined();
		},
	);

	it.each(
		(['alone', 'with a shared worker'] as const).flatMap((where) =>
			(['reply', 'settle()'] as const).flatMap((how) =>
				(['an event', 'a running load'] as const).flatMap((source) =>
					[1, 2].map((count) => [where, source, how, count] as const),
				),
			),
		),
	)(
		'%s, takes a change from %s over the older row of a late %s, in %i view(s)',
		async (where, source, how, count) => {
			const server = libraryServer(2);
			const writeReply = Promise.withResolvers<void>();
			const readReplies = Promise.withResolvers<void>();
			let holding = false;
			const transport: Transport = async (request, signal) => {
				const held = request.kind === 'write' ? writeReply : readReplies;
				const reply = await server.transport(request, signal);
				if (holding) await held.promise;
				if (how === 'settle()' && request.kind === 'write') throw new Error('lost');
				return reply;
			};
			const { port1, port2 } = new MessageChannel();
			if (where !== 'alone') {
				const owner = createDataOwner({ transport });
				owner.connect(port1);
				// Else its timer runs on, and can fire in a later test that counts timers.
				onTestFinished(() => owner.disconnect(port1));
			}
			const store =
				where === 'alone'
					? createDataStore({ transport })
					: createReplica(port2, { contracts: [library, shelf, rename] });
			const views = [store.read(library), store.read(shelf, { shelf: 'A' })].slice(0, count);
			for (const handle of views) await ready(handle);
			const shown = () =>
				views.map(({ getSnapshot }) => getSnapshot().value!.find(({ id }) => id === 'b1')!.title);
			const all = (title: string) => Array(count).fill(title);

			holding = true;
			server.log.length = 0;
			const saved = store.write(rename, { id: 'b1', title: 'Mine' }).catch((error) => error);
			await vi.waitFor(() => expect(server.log).toEqual(['patch b1']));
			const row = { ...server.books.get('b1')! };
			// Another user's change, which the reply cannot know.
			server.books.get('b1')!.title = 'Theirs';
			if (source === 'an event')
				receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
			else store.invalidate(['book']);
			await vi.waitFor(() =>
				expect(server.log).toHaveLength(source === 'an event' ? 1 : 1 + count),
			);
			expect(shown()).toEqual(all('Mine'));

			writeReply.resolve();
			const result = await saved;
			if (how === 'settle()') store.settle((result as DataUncertainError).operationId, true, row);
			await quiet();
			expect(shown()).toEqual(all('Mine'));
			readReplies.resolve();
			await vi.waitFor(() => expect(shown()).toEqual(all('Theirs')));
			await quiet();
			expect(shown()).toEqual(all('Theirs'));
			// One load of each view, and one more where the change came from a load.
			expect(server.log).toHaveLength(1 + count * (source === 'an event' ? 1 : 2));
			await store.dispose();
			port1.close();
			port2.close();
		},
	);

	it.each(['lands', 'fails'])(
		'keeps an edit on screen when its reply holds another change too and the reload %s',
		async (reload) => {
			const server = libraryServer(2);
			let offline = false;
			const store = createDataStore({
				transport: (request, signal) =>
					offline && request.kind === 'read'
						? Promise.reject(new Error('offline'))
						: server.transport(request, signal),
			});
			const all = store.read(library);
			const found = store.read(search, { q: '' });
			await Promise.all([ready(all), ready(found)]);
			const row = (handle: typeof all | typeof found) => {
				const { title, starred } = handle.getSnapshot().value!.find(({ id }) => id === 'b1')!;
				return title + (starred ? '*' : '');
			};
			const seen = [all, found].map((handle) => {
				const rows = [row(handle)];
				const stop = handle.subscribe(() => {
					if (rows.at(-1) !== row(handle)) rows.push(row(handle));
				});
				return { rows, stop };
			});
			server.hold();
			const saved = store.write(rename, { id: 'b1', title: 'Mine' });
			// The server gets the other user's star first. The feed brings it before the reply.
			server.books.get('b1')!.starred = true;
			receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
			offline = reload === 'fails';
			server.release();
			await saved;
			await quiet();
			for (const { rows, stop } of seen) {
				expect(rows).toEqual(['Book 01', 'Mine', 'Mine*']);
				stop();
			}
			expect(!!all.getSnapshot().error).toBe(offline);

			offline = false;
			server.books.get('b1')!.title = 'Theirs';
			await all.refresh();
			expect(row(all)).toBe('Theirs*');
			await store.dispose();
		},
	);

	it('checks a changed row once, after the last of several quick writes', async () => {
		const server = libraryServer(2);
		const store = createDataStore({ transport: server.transport });
		const all = store.read(library);
		await ready(all);
		server.log.length = 0;
		server.hold();
		const writes = ['M', 'Mi', 'Min', 'Mine'].map((title) =>
			store.write(rename, { id: 'b1', title }),
		);
		server.books.get('b1')!.title = 'Theirs';
		receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
		server.release();
		await Promise.all(writes);
		await quiet();
		expect(server.log).toEqual([...Array(4).fill('patch b1'), 'books.library 0+24']);
		expect(titles(all)).toEqual(['Book 00', 'Mine']);
	});

	const wider = (book: BookRow) =>
		Object.fromEntries(Object.entries({ ...book, note: 'Long' }).reverse()) as unknown as BookRow;
	it.each([
		[1, '', (book: BookRow) => ({ ...book })],
		[3, '', (book: BookRow) => ({ ...book })],
		[7, '', (book: BookRow) => ({ ...book })],
		[3, ', with another field and in another order', wider],
	])(
		'loads nothing when the feed echoes its writes %i late%s while typing goes on',
		async (behind, _, sent) => {
			const server = libraryServer(2);
			const store = createDataStore({ transport: server.transport });
			const all = store.read(library);
			await ready(all);
			const echoes: BookRow[] = [];
			const shown = new Set<string>();
			server.log.length = 0;
			const typed = Array.from('Handwritten', (_, index) => 'Handwritten'.slice(0, index + 1));
			for (const title of typed) {
				const saved = store.write(rename, { id: 'b1', title });
				const echo = echoes.at(-behind);
				if (echo) receive(store, [{ put: Book, value: echo }]);
				await saved;
				shown.add(titles(all)![1]!);
				echoes.push(sent(server.books.get('b1')!));
			}
			await quiet();
			expect(server.log).toEqual(Array(typed.length).fill('patch b1'));
			expect([...shown]).toEqual(typed);
		},
	);

	/**
	 * A store whose replies wait for `answer`. A write goes by the ID it patches or else its name, a
	 * load by its read and offset. `shown` holds each title 'b1' had in the library, or in what `open` reads.
	 */
	async function answering({
		before,
		count = 2,
		open = (store) => store.read({ ...library, tags: ['library'], fresh: Infinity }),
		persist,
	}: {
		before?: (key: string) => Promise<void> | undefined;
		count?: number;
		open?: (store: DataStore) => ReadHandle<BookRow[]>;
		persist?: Parameters<typeof createDataStore>[0]['persist'];
	} = {}) {
		const server = libraryServer(count);
		const waiting = new Map<string, (lost: boolean) => void>();
		let holding = false;
		const store = createDataStore({
			persist,
			transport: async (request, signal) => {
				const input = request.input as BookRow & { offset: number };
				const key =
					request.kind === 'write' ? (input.id ?? request.name) : `${request.name} ${input.offset}`;
				await before?.(key);
				// As over HTTP: a field that a write cleared is missing in the reply.
				const reply = JSON.parse(JSON.stringify(await server.transport(request, signal)));
				if (holding && (await new Promise<boolean>((done) => waiting.set(key, done))))
					throw new Error('lost');
				return reply;
			},
		});
		const all = open(store);
		await ready(all);
		holding = true;
		const shown: string[] = [];
		const look = () => {
			const book = all.getSnapshot().value?.find(({ id }) => id === 'b1');
			const row = book ? book.title + (book.starred ? '*' : '') : 'gone';
			if (shown.at(-1) !== row) shown.push(row);
		};
		look();
		all.subscribe(look);
		const handled = (key: string) => vi.waitFor(() => expect(waiting.has(key)).toBe(true));
		const answer = async (key: string, lost = false) => {
			await handled(key);
			waiting.get(key)!(lost);
			waiting.delete(key);
			await quiet();
		};
		return { server, store, all, shown, handled, answer };
	}

	it('keeps an edit on screen when a load that missed it lands before another write settles', async () => {
		const { server, store, shown, answer, handled } = await answering();
		server.hold();
		const writes = [
			store.write(rename, { id: 'b1', title: 'Mine' }),
			store.write(rename, { id: 'b0', title: 'Another' }),
		];
		server.books.get('b1')!.title = 'Theirs';
		receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
		store.invalidate(['library']);
		await handled('books.library 0');
		server.release();
		await answer('b1');
		await answer('books.library 0');
		await answer('b0');
		await Promise.all(writes);
		await answer('books.library 0');
		expect(shown).toEqual(['Book 01', 'Mine']);
	});

	it.each(['before', 'after'])(
		'shows a record that I removed and added again, although the removal loses its answer %s that is saved',
		async (when) => {
			const restore = write({
				name: 'books.restore',
				input: schema<BookRow>(isBook),
				output: schema<BookRow>(isBook),
				creates: Book,
				draft: (input) => input,
				serverId: (book) => book.id,
				record: (book) => book,
			});
			const server = libraryServer(2);
			const answer = Promise.withResolvers<never>();
			const store = createDataStore({
				transport: async (request, signal) => {
					if (request.kind === 'read') return server.transport(request, signal);
					if (request.name === remove.name) return answer.promise;
					return { ok: true, value: request.input };
				},
			});
			const list = store.read({ ...library, fresh: Infinity });
			await ready(list);
			const removal = store.write(remove, { id: 'b0' }).catch((error) => error);
			expect(titles(list)).toEqual(['Book 01']);
			const lose = () => {
				answer.reject(new TypeError('Failed to fetch'));
				return removal;
			};
			if (when === 'before') await lose();
			await store.write(restore, { ...server.books.get('b0')! });
			const { operationId } = await lose();
			expect(titles(list)).toEqual(['Book 00', 'Book 01']);
			store.settle(operationId, true);
			expect(titles(list)).toEqual(['Book 00', 'Book 01']);
		},
	);

	it.each(['before', 'after'])(
		'keeps a record removed that I added just before, while another list loads that is served %s the removal',
		async (when) => {
			const server = libraryServer(2);
			let held: Promise<void> | undefined;
			const store = createDataStore({
				transport: async (request, signal) => {
					const wait = request.name === search.name ? held : undefined;
					if (when === 'after') await wait;
					// This server answers a write without the lists it changed.
					const reply = await server.transport({ ...request, refresh: [] }, signal);
					await wait;
					return reply;
				},
			});
			const list = store.read({ ...library, fresh: Infinity });
			const found = store.read({ ...search, fresh: Infinity }, { q: 'Book' });
			await Promise.all([ready(list), ready(found)]);
			const answer = Promise.withResolvers<void>();
			held = answer.promise;
			const { id } = await store.write(add, { title: 'Book 02' });
			held = undefined;
			expect(titles(list)).toEqual(['Book 00', 'Book 01', 'Book 02']);
			await store.write(remove, { id });
			expect(titles(list)).toEqual(['Book 00', 'Book 01']);
			answer.resolve();
			// The removal makes the other list load once more.
			const loads = () => server.log.filter((entry) => entry.startsWith(search.name));
			await vi.waitFor(() => expect(loads()).toHaveLength(3));
			await quiet();
			expect(titles(found)).toEqual(['Book 01', 'Book 00']);
			expect(titles(list)).toEqual(['Book 00', 'Book 01']);
		},
	);

	it('keeps an edit on screen when an earlier write is settled with the row from before it', async () => {
		const { server, store, shown, answer, handled } = await answering();
		const lost = store.write(rename, { id: 'b1', title: 'Mine' }).catch((error) => error);
		await answer('b1', true);
		const { operationId } = (await lost) as DataUncertainError;
		const first = { ...server.books.get('b1')! };
		const starred = store.write(star, { id: 'b1', starred: true });
		await handled('b1');
		receive(store, [{ put: Book, value: first }]);
		await answer('b1');
		await starred;
		store.settle(operationId, true, first);
		await answer('books.library 0');
		expect(shown).toEqual(['Book 01', 'Mine', 'Mine*']);
	});

	describe('a record that somebody deletes while the reply of a write to it is out', () => {
		const deletes = (server: ReturnType<typeof libraryServer>, store: DataStore, id: string) => {
			const book = server.books.get(id)!;
			server.books.delete(id);
			receive(store, [{ remove: Book, id }]);
			return book;
		};

		it('does not come back with the reply', async () => {
			const { server, store, shown, answer, handled } = await answering();
			const write = store.write(rename, { id: 'b1', title: 'Mine' });
			await handled('b1');
			deletes(server, store, 'b1');
			await answer('b1');
			await write;
			expect(shown).toEqual(['Book 01', 'Mine', 'gone']);
			await answer('books.library 0');
			expect(shown).toEqual(['Book 01', 'Mine', 'gone']);
		});

		it('leaves the list with its next load when the write created it', async () => {
			const { server, store, all, answer, handled } = await answering();
			const write = store.write(add, { title: 'Book 02' });
			await handled('books.add');
			deletes(server, store, 'srv-1');
			await answer('books.add');
			await write;
			await answer('books.library 0');
			expect(titles(all)).toEqual(['Book 00', 'Book 01']);
		});

		it.each([
			['before the reply', 0],
			['before the reply, without an event', 1],
			['after the reply', 1],
		])('shows with the write when somebody restores it %s', async (when, loads) => {
			const { server, store, shown, answer, handled } = await answering();
			const write = store.write(rename, { id: 'b1', title: 'Mine' });
			await handled('b1');
			const book = deletes(server, store, 'b1');
			const restore = () => {
				server.books.set('b1', book);
				if (!when.endsWith('event')) receive(store, [{ put: Book, value: { ...book } }]);
			};
			if (when !== 'after the reply') restore();
			await answer('b1');
			await write;
			if (loads) await answer('books.library 0');
			if (when === 'after the reply') restore();
			expect(shown).toEqual(['Book 01', 'Mine', 'gone', 'Mine']);
			expect(server.log.slice(1)).toEqual(['patch b1', ...Array(loads).fill('books.library 0+24')]);
		});

		it('shows with a write made after the deletion, without another load', async () => {
			const { server, store, shown, answer } = await answering();
			server.books.set('b1', deletes(server, store, 'b1'));
			const write = store.write(rename, { id: 'b1', title: 'Mine' });
			await answer('b1');
			await write;
			expect(shown).toEqual(['Book 01', 'gone', 'Mine']);
			expect(server.log.slice(1)).toEqual(['patch b1']);
		});
	});

	it("takes a change from the list in another write's reply over the older row of a late reply", async () => {
		const arrived = Promise.withResolvers<void>();
		const { server, store, shown, answer, handled } = await answering({
			before: (key) => (key === 'b0' ? arrived.promise : undefined),
		});
		const writes = [
			store.write({ ...rename, invalidates: ['library'] }, { id: 'b0', title: 'Another' }),
			store.write(rename, { id: 'b1', title: 'Mine' }),
		];
		await handled('b1');
		server.books.get('b1')!.title = 'Theirs';
		arrived.resolve();
		await answer('b0');
		await answer('b1');
		await Promise.all(writes);
		await answer('books.library 0');
		expect(shown).toEqual(['Book 01', 'Mine', 'Theirs']);
	});

	it.each([
		['renamed it before', 'Theirs', ['patch b1', 'books.library 0+24']],
		['saved it unchanged before', 'Book 01', ['patch b1']],
	])(
		'drops a field that a write cleared without naming it when somebody else %s',
		async (_, title, log) => {
			const { server, store, all, answer } = await answering({
				before: async (key) => {
					if (key !== 'b1') return;
					const book = server.books.get('b1')!;
					book.title = title;
					receive(store, [{ put: Book, value: { ...book } }]);
					delete book.note;
				},
			});
			server.books.get('b1')!.note = 'Old';
			receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
			await quiet();
			server.log.length = 0;
			const saved = store.write(rename, { id: 'b1' });
			await answer('b1');
			await saved;
			expect(all.getSnapshot().value![1]!.note).toBeUndefined();
			if (log.length > 1) await answer('books.library 0');
			expect(all.getSnapshot().value![1]).toMatchObject({ title });
			expect(all.getSnapshot().value![1]!.note).toBeUndefined();
			expect(server.log).toEqual(log);
		},
	);

	it('keeps a field that somebody else filled, without a load, when a reply lacks it', async () => {
		const { server, store, all, answer, handled } = await answering();
		server.log.length = 0;
		const saved = store.write(rename, { id: 'b1', title: 'Mine' });
		await handled('b1');
		receive(store, [{ put: Book, value: { ...server.books.get('b1')!, note: 'Theirs' } }]);
		await answer('b1');
		await saved;
		expect(all.getSnapshot().value![1]).toMatchObject({ title: 'Mine', note: 'Theirs' });
		expect(all.getSnapshot().stale).toBe(false);
		expect(server.log).toEqual(['patch b1']);
	});

	it.each([
		['filled the same empty field later', 'Mine', 'Theirs'],
		['had filled a field that the write clears', undefined, undefined],
	])('checks the record when somebody else %s', async (_, note, last) => {
		const { server, store, all, answer, handled } = await answering();
		const saved = store.write(rename, { id: 'b1', note });
		await handled('b1');
		const book = server.books.get('b1')!;
		receive(store, [{ put: Book, value: { ...book, note: 'Theirs' } }]);
		if (last) book.note = last;
		await answer('b1');
		await saved;
		expect(all.getSnapshot().value![1]!.note).toBe(note);
		await answer('books.library 0');
		expect(all.getSnapshot().value![1]!.note).toBe(last);
	});

	it.each(['lands', 'fails'])(
		"shows a reply without somebody else's change until the reload %s",
		async (reload) => {
			const { server, store, all, shown, answer, handled } = await answering();
			const saved = store.write(rename, { id: 'b1', title: 'Mine' });
			await handled('b1');
			server.books.get('b1')!.starred = true;
			receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
			await answer('b1');
			await saved;
			expect(shown).toEqual(['Book 01', 'Mine', 'Mine*', 'Mine']);
			await answer('books.library 0', reload === 'fails');
			expect(all.getSnapshot().stale).toBe(reload === 'fails');
			if (reload === 'fails') {
				expect(shown.at(-1)).toBe('Mine');
				void all.refresh();
				await answer('books.library 0');
			}
			expect(shown).toEqual(['Book 01', 'Mine', 'Mine*', 'Mine', 'Mine*']);
			expect(all.getSnapshot().stale).toBe(false);
		},
	);

	it.each(
		(['the edit', "somebody else's change"] as const).flatMap((cause) =>
			(['before the full list', 'after it', 'and the full list fails'] as const).map(
				(order) => [cause, order] as const,
			),
		),
	)(
		'keeps a row in the full list when %s takes it out of a filtered one, which loads %s',
		async (cause, order) => {
			const { server, store, all, answer, handled } = await answering();
			const book = server.books.get('b1')!;
			book.starred = true;
			const starred = store.read(bookmarks);
			starred.subscribe(() => {});
			await answer('books.bookmarks 0');
			expect(titles(starred)).toEqual(['Book 00', 'Book 01']);
			const lists: string[] = [];
			const look = () => {
				const list = titles(all)!.join();
				if (lists.at(-1) !== list) lists.push(list);
			};
			look();
			all.subscribe(look);

			const mine = cause === 'the edit';
			// The server gets their change before an edit that takes the star off, or after a new title.
			if (mine) book.title = 'New';
			const early = mine && { ...book };
			const saved = mine
				? store.write(star, { id: 'b1', starred: false })
				: store.write(rename, { id: 'b1', title: 'New' });
			await handled('b1');
			if (!mine) book.starred = false;
			receive(store, [{ put: Book, value: early || { ...book } }]);
			await answer('b1');
			await saved;
			const loads = ['books.bookmarks 0', 'books.library 0'];
			if (order === 'after it') loads.reverse();
			await answer(loads[0]!);
			await answer(loads[1]!, order === 'and the full list fails');
			expect(lists).toEqual(['Book 00,Book 01', 'Book 00,New']);
			expect(titles(starred)).toEqual(['Book 00']);
			expect(all.getSnapshot().value![1]!.starred).toBe(false);
		},
	);

	it.each(
		(['down', 'up'] as const).flatMap((way) =>
			(['before', 'after'] as const).map((theirs) => [way, theirs] as const),
		),
	)(
		"moves a page far down when an edit took a row %s past it and somebody else's change came %s the edit",
		async (way, theirs) => {
			const server = libraryServer(90);
			const reply = Promise.withResolvers<void>();
			const store = createDataStore({
				transport: async (request, signal) => {
					const answer = await server.transport(request, signal);
					if (request.kind === 'write') await reply.promise;
					return answer;
				},
			});
			// This page and its margin are rows 20 to 63. It knows the moved row only by count.
			const page = store.read(library, { offset: 40 });
			const [id, title, offset, first] =
				way === 'down' ? ['b0', 'Zz', 0, 41] : ['b89', 'Aa', 87, 39];
			await Promise.all([ready(page), ready(store.read(library, { offset }))]);

			const book = server.books.get(id)!;
			const change = () => ({ ...Object.assign(book, { starred: !book.starred }) });
			const early = theirs === 'before' && change();
			server.log.length = 0;
			const saved = store.write(rename, { id, title });
			await vi.waitFor(() => expect(server.log).toEqual([`patch ${id}`]));
			receive(store, [{ put: Book, value: early || change() }]);
			await quiet();
			const rows = [0, 1, 2].map((index) => `Book ${first + index}`);
			expect(titles(page)).toEqual(rows);
			reply.resolve();
			await saved;
			await quiet();
			expect(titles(page)).toEqual(rows);
			await store.dispose();
		},
	);

	it("does not bring back somebody else's copy of a record the server no longer has", async () => {
		const { server, store, shown, answer, handled } = await answering();
		const saved = store.write(rename, { id: 'b1', title: 'Mine' });
		await handled('b1');
		server.books.get('b1')!.title = 'Theirs';
		receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
		// No event tells the store that the record was removed after that.
		server.books.delete('b1');
		await answer('b1');
		await saved;
		await answer('books.library 0');
		expect(shown).toEqual(['Book 01', 'Mine', 'gone']);
	});

	const onShelf = (name: 'A' | 'B') => (store: DataStore) =>
		store.read({ ...shelf, tags: ['shelf'], fresh: Infinity }, { shelf: name });

	it("does not bring back somebody else's copy that a load after the reply no longer had", async () => {
		const { server, store, all: from, answer, handled } = await answering({ open: onShelf('B') });
		const book = server.books.get('b0')!;
		// Somebody else's change is the older one, and the feed doesn't repeat this tab's write.
		book.starred = false;
		const theirs = { ...book };
		const saved = store.write(rename, { id: 'b0', title: 'Mine', shelf: 'A' });
		await handled('b0');
		receive(store, [{ put: Book, value: theirs }]);
		await answer('b0');
		await saved;
		await answer('books.shelf 0');
		expect(titles(from)).toEqual([]);

		// No event tells the store that the record was removed after that.
		server.books.delete('b0');
		const to = onShelf('A')(store);
		to.subscribe(() => {});
		await answer('books.shelf 0');
		expect(titles(to)).toEqual(['Book 01']);
		expect(titles(from)).toEqual([]);
	});

	it('still checks a filtered view when a load from before the reply lands during another write', async () => {
		const { server, store, all, shown, answer, handled } = await answering({
			count: 3,
			open: onShelf('A'),
		});
		const saved = store.write(rename, { id: 'b1', title: 'Mine' });
		await handled('b1');
		server.books.get('b1')!.shelf = 'B';
		receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
		store.invalidate(['shelf']);
		await handled('books.shelf 0');
		// The check waits for this edit of another book.
		const other = store.write(rename, { id: 'b2', title: 'Other' });
		await answer('b1');
		await saved;
		await answer('books.shelf 0');
		await answer('b2');
		await other;
		await answer('books.shelf 0');
		expect(shown).toEqual(['Book 01', 'Mine', 'gone', 'Mine', 'gone']);
		expect(titles(all)).toEqual(['Other']);
	});

	it("keeps somebody else's copy when a load from before the reply lacks it", async () => {
		const { server, store, answer, handled } = await answering({ open: onShelf('A') });
		const starred = store.read(bookmarks);
		starred.subscribe(() => {});
		await answer('books.bookmarks 0');
		const saved = store.write(rename, { id: 'b1', title: 'Mine' });
		await handled('b1');
		// The feed is ahead of the database copy that answers the next load.
		const theirs = { ...server.books.get('b1')!, starred: true, shelf: 'B' as const };
		receive(store, [{ put: Book, value: theirs }]);
		store.invalidate(['book']);
		await handled('books.bookmarks 0');
		await handled('books.shelf 0');
		server.books.set('b1', theirs);
		const other = store.write(rename, { id: 'b0', title: 'Other' });
		await answer('b1');
		await saved;
		await answer('books.bookmarks 0');
		await answer('books.shelf 0');
		expect(titles(starred)).toEqual(['Other']);

		// The shelf's next load no longer has the book, and the one that would show it fails.
		store.invalidate(['book']);
		await answer('b0');
		await other;
		await answer('books.shelf 0');
		await answer('books.bookmarks 0', true);
		expect(titles(starred)).toEqual(['Mine', 'Other']);
	});

	it("keeps somebody else's change that a list in the same reply lacks", async () => {
		const late = Promise.withResolvers<void>();
		const { server, store, all, answer, handled } = await answering({
			count: 3,
			open: onShelf('B'),
			before: (key) => (key === 'b2' ? late.promise : undefined),
		});
		const starred = store.read({ ...bookmarks, tags: ['starred'] });
		const stop = starred.subscribe(() => {});
		await answer('books.bookmarks 0');

		const first = store.write({ ...star, invalidates: ['starred'] }, { id: 'b2', starred: true });
		const saved = store.write({ ...rename, invalidates: ['shelf'] }, { id: 'b1', title: 'Mine' });
		await handled('b1');
		server.log.length = 0;
		// The reply to an earlier write brings the change: the server handled that write last.
		Object.assign(server.books.get('b1')!, { title: 'Theirs', shelf: 'B', starred: true });
		late.resolve();
		await answer('b2');
		await first;
		expect(titles(all)).toEqual(['Mine', 'Book 00']);
		stop();

		// Checks wait for this edit of another book.
		const other = store.write(rename, { id: 'b2', title: 'Other' });
		await answer('b1');
		await saved;
		await answer('b2');
		await other;
		await answer('books.shelf 0');
		expect(titles(all)).toEqual(['Theirs', 'Book 00']);
		expect(server.log.filter((line) => line.startsWith('books.shelf'))).toHaveLength(1);
	});

	it("keeps somebody else's change that a saved list lacks", async () => {
		const { server, store, all, answer, handled } = await answering({
			count: 3,
			open: onShelf('A'),
			persist: {
				storage: memoryStorage(),
				partition: 'ada',
				key: 'a session secret of at least sixteen bytes',
				delay: 0,
			},
		});
		const saved = { ...shelf, tags: ['shelf'], fresh: Infinity, keep: 1, persist: true };
		const before = store.read(saved, { shelf: 'B' });
		const stop = before.subscribe(() => {});
		await answer('books.shelf 0');

		// Checks wait for this edit of another book.
		const other = store.write(rename, { id: 'b2', title: 'Other' });
		const mine = store.write(rename, { id: 'b1', title: 'Mine' });
		await handled('b1');
		Object.assign(server.books.get('b1')!, { title: 'Theirs', shelf: 'B' });
		receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
		await answer('b1');
		await mine;
		expect(titles(before)).toEqual(['Book 00']);
		stop();
		// Past `keep`, only the saved copy is left.
		await quiet();
		await quiet();
		const again = store.read(saved, { shelf: 'B' });
		again.subscribe(() => {});
		await vi.waitFor(() => expect(titles(again)).toEqual(['Book 00']));

		await answer('b2');
		await other;
		await answer('books.shelf 0');
		expect(titles(all)).toEqual(['Other']);
		expect(titles(again)).toEqual(['Theirs', 'Book 00']);
	});

	it.each(['closed and opened again', 'read after a restart'])(
		"keeps somebody else's change that a list saved while its check waits lacks, %s",
		async (how) => {
			const persist = {
				storage: memoryStorage(),
				partition: 'ada',
				key: 'a session secret of at least sixteen bytes',
				delay: 0,
			};
			const { server, store, answer, handled } = await answering({
				count: 3,
				open: (store) => store.read(bookmarks),
				persist,
			});
			const saved = { ...shelf, tags: ['shelf'], fresh: Infinity, keep: 1, persist: true };
			const before = store.read(saved, { shelf: 'B' });
			const stop = before.subscribe(() => {});
			await answer('books.shelf 0');

			// Checks wait for this edit of another book.
			void store.write(rename, { id: 'b2', title: 'Other' }).catch(() => {});
			const mine = store.write(rename, { id: 'b1', title: 'Mine' });
			await handled('b1');
			Object.assign(server.books.get('b1')!, { title: 'Theirs', shelf: 'B' });
			receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
			await answer('b1');
			await mine;
			expect(titles(before)).toEqual(['Book 00']);
			stop();
			// Past `keep`, only the saved copy is left.
			await quiet();
			await quiet();

			const restart = how === 'read after a restart';
			if (restart) await store.dispose();
			const reader = restart ? createDataStore({ persist, transport: server.transport }) : store;
			const again = reader.read(saved, { shelf: 'B' });
			again.subscribe(() => {});
			if (!restart) await answer('books.shelf 0');
			await vi.waitFor(() => expect(titles(again)).toEqual(['Theirs', 'Book 00']));
			expect(again.getSnapshot().stale).toBe(false);
		},
	);

	it('keeps the newest text when a load sent after a write reaches the server before it', async () => {
		const arrives = Promise.withResolvers<void>();
		let sent = 0;
		const { store, shown, answer, handled } = await answering({
			before: (key) => (key === 'b1' && ++sent === 2 ? arrives.promise : undefined),
		});
		const first = store.write(rename, { id: 'b1', title: 'M' });
		await handled('b1');
		const second = store.write(rename, { id: 'b1', title: 'Mi' });
		await answer('b1');
		await first;
		store.invalidate(['library']);
		await answer('books.library 0');
		arrives.resolve();
		await answer('b1');
		await second;
		expect(shown).toEqual(['Book 01', 'M', 'Mi']);
	});

	it('keeps the newest text when a load reads from a database copy that lags two writes behind', async () => {
		const { server, store, shown, answer, handled } = await answering();
		const first = store.write(rename, { id: 'b1', title: 'M' });
		await answer('b1');
		await first;
		const second = store.write(rename, { id: 'b1', title: 'Mi' });
		await handled('b1');
		server.books.get('b1')!.title = 'Book 01';
		store.invalidate(['library']);
		await answer('books.library 0');
		await answer('b1');
		await second;
		expect(shown).toEqual(['Book 01', 'M', 'Mi']);
	});

	/** Someone types into the title of 'b1'. */
	async function typing() {
		const scene = await answering();
		const { server, store, shown, answer } = scene;
		const type = async (...typed: string[]) => {
			for (const title of typed) {
				const saved = store.write(rename, { id: 'b1', title });
				await answer('b1');
				await saved;
			}
		};
		/** The server's row, or as it was with `row`, arrives through the feed. */
		const feed = async (row: Partial<BookRow> = {}) => {
			receive(store, [{ put: Book, value: { ...server.books.get('b1')!, ...row } }]);
			await quiet();
		};
		await type('M', 'Mi');
		shown.length = 0;
		return { ...scene, type, feed };
	}

	it("loads the newest text again after somebody else's change brought earlier text back", async () => {
		const { server, shown, answer, handled, type, feed } = await typing();
		await type('Min');
		server.books.get('b1')!.starred = true;
		await feed({ title: 'M' });
		expect(shown).toEqual(['Min', 'M*']);
		await vi.waitFor(() => handled('books.library 0'), { timeout: 5000 });
		await answer('books.library 0');
		expect(shown).toEqual(['Min', 'M*', 'Min*']);
	});

	it('loads a field again that a write added and a late event lacks', async () => {
		const { server, store, all, answer, handled } = await answering();
		const before = { ...server.books.get('b1')!, title: 'Theirs' };
		server.books.set('b1', { ...before });
		const noted = store.write(rename, { id: 'b1', note: 'Mine' });
		await answer('b1');
		await noted;
		receive(store, [{ put: Book, value: before }]);
		const note = () => all.getSnapshot().value!.find(({ id }) => id === 'b1')!.note;
		expect(note()).toBeUndefined();
		await vi.waitFor(() => handled('books.library 0'), { timeout: 5000 });
		await answer('books.library 0');
		expect(note()).toBe('Mine');
	});

	it('loads a list on first use that was saved before a late event was checked', async () => {
		const persist = {
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
			delay: 0,
		};
		const server = libraryServer(2);
		const open = async () => {
			const store = createDataStore({ persist, transport: server.transport });
			const books = store.read({ ...library, fresh: Infinity, persist: true });
			await ready(books);
			return { store, books };
		};
		const { store, books } = await open();
		const before = { ...server.books.get('b1')! };
		await store.write(rename, { id: 'b1', title: 'Mine' });
		receive(store, [{ put: Book, value: before }]);
		expect(titles(books)).toEqual(['Book 00', 'Book 01']);
		await store.dispose();
		const next = await open();
		await vi.waitFor(() => expect(titles(next.books)).toEqual(['Book 00', 'Mine']));
	});

	it('moves a record back to the list it was written to after an event from before the write', async () => {
		const server = libraryServer(3);
		const store = createDataStore({ transport: server.transport });
		const [shelfA, shelfB] = (['A', 'B'] as const).map((name) => onShelf(name)(store));
		await Promise.all([ready(shelfA!), ready(shelfB!)]);
		const before = { ...server.books.get('b1')! };
		await store.write(rename, { id: 'b1', shelf: 'B' });
		receive(store, [{ put: Book, value: before }]);
		expect(titles(shelfB!)).toEqual(['Book 00']);
		await vi.waitFor(() => expect(titles(shelfB!)).toEqual(['Book 01', 'Book 00']), {
			timeout: 5000,
		});
		expect(titles(shelfA!)).toEqual(['Book 02']);
	});

	it('finds a record that somebody else moved back while the write that moved it was out', async () => {
		const server = libraryServer(3);
		const { transport, hold, answered, release } = holdOneReply(server.transport);
		const store = createDataStore({ transport });
		const [shelfA, shelfB] = (['A', 'B'] as const).map((name) => onShelf(name)(store));
		await Promise.all([ready(shelfA!), ready(shelfB!)]);
		/** How many shelves had the book at each step. */
		const on: number[] = [];
		for (const handle of [shelfA!, shelfB!])
			handle.subscribe(() =>
				on.push([shelfA!, shelfB!].filter((each) => titles(each)!.includes('Book 01')).length),
			);
		hold();
		const mine = store.write(rename, { id: 'b1', shelf: 'B' });
		await answered;
		const theirs = { ...server.books.get('b1')!, shelf: 'A' as const };
		server.books.set('b1', theirs);
		receive(store, [{ put: Book, value: theirs }]);
		release();
		await mine;
		expect(titles(shelfB!)).toEqual(['Book 01', 'Book 00']);
		await vi.waitFor(() => expect(titles(shelfA!)).toEqual(['Book 02', 'Book 01']), {
			timeout: 5000,
		});
		expect(titles(shelfB!)).toEqual(['Book 00']);
		expect(new Set(on)).toEqual(new Set([1]));
	});

	it('finds a record that left its list on the server before its event came', async () => {
		const server = libraryServer(3);
		const store = createDataStore({ transport: server.transport });
		const [shelfA, shelfB] = (['A', 'B'] as const).map((name) => onShelf(name)(store));
		await Promise.all([ready(shelfA!), ready(shelfB!)]);
		const before = { ...server.books.get('b1')! };
		await store.write(rename, { id: 'b1', title: 'Mine' });
		receive(store, [{ put: Book, value: before }]);
		server.books.get('b1')!.shelf = 'B';
		await vi.waitFor(() => expect(titles(shelfB!)).toEqual(['Mine', 'Book 00']), {
			timeout: 5000,
		});
		expect(titles(shelfA!)).toEqual(['Book 02']);
	});

	it('shows at once that somebody else took a star back', async () => {
		const { server, store, shown, answer, feed } = await typing();
		const starred = store.write(star, { id: 'b1', starred: true });
		await answer('b1');
		await starred;
		server.books.get('b1')!.starred = false;
		await feed();
		expect(shown).toEqual(['Mi*', 'Mi']);
	});

	it('loads a list once after late events for two records', async () => {
		const server = libraryServer(2);
		const store = createDataStore({ transport: server.transport });
		const books = store.read({ ...library, fresh: Infinity });
		await ready(books);
		const before = [...server.books.values()].map((book) => ({ ...book }));
		await Promise.all(
			before.map(({ id }, index) => store.write(rename, { id, title: `Mine ${index}` })),
		);
		server.log.length = 0;
		for (const value of before) {
			receive(store, [{ put: Book, value }]);
			await quiet();
		}
		expect(titles(books)).toEqual(['Book 00', 'Book 01']);
		await vi.waitFor(() => expect(titles(books)).toEqual(['Mine 0', 'Mine 1']), { timeout: 5000 });
		// The second check would come a little later.
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(server.log).toHaveLength(1);
	});

	/** Some books, and a write to the first. Timers and the store's clock are the test's. */
	async function written(count = 2) {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
		onTestFinished(() => void vi.useRealTimers());
		const server = libraryServer(count);
		const store = createDataStore({
			transport: async (request, signal) => {
				// A field that the server doesn't keep.
				const { from, ...input } = request.input as { from?: string };
				if (from === 'offline') throw new Error('offline');
				if (from === 'nobody') return new Promise(() => {});
				return server.transport({ ...request, input }, signal);
			},
		});
		const books = store.read({ ...library, fresh: Infinity });
		const close = books.subscribe(() => {});
		// The list is sorted by title, so its order changes with them.
		const book = (id: string) => books.getSnapshot().value!.find((row) => row.id === id)!;
		const shown = () => [book('b0').title, book('b1').title];
		const later = (ms: number) => vi.advanceTimersByTimeAsync(ms);
		await later(0);
		const rows = () => [...server.books.values()].map((book) => ({ ...book }));
		const before = rows();
		const write = store.write(rename, { id: 'b0', title: 'Mine' });
		const feed = (value: BookRow) => receive(store, [{ put: Book, value }]);
		return { server, store, close, book, shown, later, rows, before, write, feed };
	}

	it.each([
		['another record is written', { id: 'b1', starred: true }],
		['a write to the same record is refused', { id: 'b0', starred: true }],
		['a write to the same record gets no answer', { id: 'b0', starred: true, from: 'offline' }],
	])('loads a list after a late event when %s before the check', async (_, input) => {
		const { server, store, shown, later, before, write, feed } = await written();
		await write;
		// The write is remembered for 5 seconds, and the check comes a second after the event.
		await later(4900);
		feed(before[0]!);
		await later(200);
		server.refuse.add('b0');
		await store.write(rename, input).catch(() => {});
		expect(shown()).toEqual(['Book 00', 'Book 01']);
		await later(1000);
		expect(shown()).toEqual(['Mine', 'Book 01']);
	});

	it('loads a list a second after a late event, also when another record is due earlier', async () => {
		const { store, shown, later, rows, before, write, feed } = await written();
		await write;
		await store.write(rename, { id: 'b1', title: 'First' });
		const between = rows();
		await store.write(rename, { id: 'b1', title: 'Last' });
		await later(4000);
		feed(before[0]!);
		await later(800);
		feed(before[1]!);
		await later(400);
		// The writes are forgotten by now, and the second record's check is still to come.
		feed(between[1]!);
		expect(shown()).toEqual(['Mine', 'First']);
		await later(1000);
		expect(shown()).toEqual(['Mine', 'Last']);
	});

	it('loads a list a second after the first late event while more of them follow', async () => {
		const { server, shown, later, before, write, feed } = await written();
		await write;
		server.log.length = 0;
		for (let event = 0; event < 3; event++) {
			feed({ ...before[0]!, note: `event ${event}` });
			await later(300);
		}
		expect(shown()).toEqual(['Book 00', 'Book 01']);
		await later(100);
		expect(shown()).toEqual(['Mine', 'Book 01']);
		expect(server.log).toHaveLength(1);
	});

	it('loads a list after two late events that lack a new field, the first before the reply', async () => {
		const { server, store, book, later, before, write, feed } = await written();
		await write;
		server.hold();
		const noted = store.write(rename, { id: 'b0', note: 'Mine' });
		await later(0);
		feed({ ...before[0]!, title: 'Mine' });
		server.release();
		await noted;
		feed({ ...before[0]!, title: 'Mine' });
		expect(book('b0').note).toBeUndefined();
		await later(2000);
		expect(book('b0').note).toBe('Mine');
	});

	it('loads a list after a late event when the reply to the last write was empty', async () => {
		const { store, shown, later, rows, write, feed } = await written();
		await write;
		const between = rows();
		await store.write(renameBlind, { id: 'b0', title: 'Last' });
		await later(100);
		feed(between[0]!);
		expect(shown()).toEqual(['Mine', 'Book 01']);
		await later(1000);
		expect(shown()).toEqual(['Last', 'Book 01']);
	});

	it('loads a list after a late event when an earlier write is settled after the last one', async () => {
		const { server, store, shown, later, rows, write, feed } = await written();
		await write;
		const lost = { id: 'b0', title: 'First', from: 'offline' };
		const error = await store.write(rename, lost).catch((reason) => reason);
		server.books.get('b0')!.title = 'First';
		const between = rows();
		await store.write(rename, { id: 'b0', title: 'Last' });
		store.settle(error.operationId, true, between[0]!);
		await later(100);
		feed(between[0]!);
		expect(shown()).toEqual(['First', 'Book 01']);
		await later(1000);
		expect(shown()).toEqual(['Last', 'Book 01']);
	});

	it('loads a list after a late event when the server handled the last write first', async () => {
		const { server, store, shown, later, rows, write, feed } = await written();
		await write;
		const slow = { id: 'b0', title: 'Last', from: 'offline' };
		const error = await store.write(rename, slow).catch((reason) => reason);
		await store.write(rename, { id: 'b0', starred: false });
		const between = rows();
		server.books.get('b0')!.title = 'Last';
		store.settle(error.operationId, true, rows()[0]!);
		await later(100);
		feed(between[0]!);
		expect(shown()).toEqual(['Mine', 'Book 01']);
		await later(1000);
		expect(shown()).toEqual(['Last', 'Book 01']);
	});

	it('loads a list after a late event when an earlier one had what is written last', async () => {
		const { server, store, shown, later, before, write, feed } = await written();
		await write;
		server.books.get('b0')!.title = 'Last';
		feed({ ...before[0]!, title: 'Last' });
		await store.write(rename, { id: 'b0', title: 'Between' });
		await store.write(rename, { id: 'b0', title: 'Last' });
		await later(1500);
		feed({ ...before[0]!, title: 'Between' });
		expect(shown()).toEqual(['Between', 'Book 01']);
		await later(1000);
		expect(shown()).toEqual(['Last', 'Book 01']);
	});

	it('drops a record that I added and somebody deleted, beside a detail page that failed to load', async () => {
		const server = libraryServer(2);
		const store = createDataStore({ transport: server.transport });
		const list = store.read({ ...library, fresh: Infinity });
		const detail = store.read(bookById, { id: 'b1' });
		await Promise.all([ready(list), ready(detail)]);
		const deletes = (id: string) => {
			server.books.delete(id);
			receive(store, [{ remove: Book, id }]);
		};
		deletes('b1');
		await vi.waitFor(() => expect(detail.getSnapshot().error).toBeDefined());
		await store.write(add, { title: 'New' });
		expect(titles(list)).toEqual(['Book 00', 'New']);
		deletes('srv-1');
		expect(titles(list)).toEqual(['Book 00']);
	});

	it('keeps a record whose deletion I undid when the event for the deletion arrives late', async () => {
		const restore = write({
			name: 'books.restore',
			input: schema<BookRow>(isBook),
			output: schema<string>((value) => typeof value === 'string'),
			creates: Book,
			draft: (input) => input,
			serverId: (id) => id,
		});
		const server = libraryServer(2);
		const book = { ...server.books.get('b0')! };
		const held: Array<() => void> = [];
		let holding = false;
		const store = createDataStore({
			transport: async (request, signal) => {
				if (request.kind === 'write' && request.name === restore.name) {
					server.books.set(book.id, book);
					return { ok: true, value: book.id };
				}
				const reply = await server.transport(request, signal);
				if (holding && request.kind === 'read') await new Promise<void>((done) => held.push(done));
				return reply;
			},
		});
		const list = store.read({ ...library, fresh: Infinity });
		await ready(list);
		await store.write(remove, { id: 'b0' });
		expect(titles(list)).toEqual(['Book 01']);
		holding = true;
		await store.write(restore, book);
		await vi.waitFor(() => expect(held).toHaveLength(1));
		receive(store, [{ remove: Book, id: 'b0' }]);
		await quiet();
		expect(titles(list)).toEqual(['Book 00', 'Book 01']);
		holding = false;
		held.splice(0).forEach((done) => done());
		await quiet();
		expect(titles(list)).toEqual(['Book 00', 'Book 01']);
	});

	it('keeps a deleted record out when a write to it is settled late', async () => {
		const { server, store, book, later, before, write, feed } = await written();
		await write;
		const slow = { id: 'b0', starred: false, from: 'offline' };
		const error = await store.write(rename, slow).catch((reason) => reason);
		feed(before[0]!);
		server.books.delete('b0');
		receive(store, [{ remove: Book, id: 'b0' }]);
		expect(book('b0')).toBeUndefined();
		store.settle(error.operationId, true, { ...before[0]!, title: 'Mine', starred: false });
		expect(book('b0')).toBeUndefined();
		await later(1000);
		expect(book('b0')).toBeUndefined();
	});

	it('loads a list after late events that delete and restore a record', async () => {
		const { store, shown, later, before, write, feed } = await written();
		await write;
		receive(store, [{ remove: Book, id: 'b0' }]);
		feed(before[0]!);
		expect(shown()).toEqual(['Book 00', 'Book 01']);
		await later(1000);
		expect(shown()).toEqual(['Mine', 'Book 01']);
	});

	it('loads a list after a late event for a record that was deleted and restored', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
		onTestFinished(() => void vi.useRealTimers());
		const server = libraryServer(1);
		const store = createDataStore({ transport: server.transport });
		// Not a view, so a restored record is only in the list's own value.
		const found = store.read(search, { q: '' });
		found.subscribe(() => {});
		await vi.advanceTimersByTimeAsync(0);
		const before = { ...server.books.get('b0')! };
		await store.write(remove, { id: 'b0' });
		server.books.set('b0', { ...before });
		await found.refresh();
		await store.write(renameBlind, { id: 'b0', title: 'Mine' });
		await vi.advanceTimersByTimeAsync(100);
		expect(titles(found)).toEqual(['Mine']);
		receive(store, [{ put: Book, value: before }]);
		expect(titles(found)).toEqual(['Book 00']);
		await vi.advanceTimersByTimeAsync(1000);
		expect(titles(found)).toEqual(['Mine']);
	});

	it('loads a list after a late event when the write was out for long', async () => {
		const { server, store, shown, later, before, write, feed } = await written();
		await write;
		server.hold();
		const last = store.write(rename, { id: 'b0', title: 'Last' });
		await later(6000);
		const other = store.write(rename, { id: 'b1', starred: true });
		await later(0);
		server.release();
		await Promise.all([last, other]);
		feed(before[0]!);
		expect(shown()).toEqual(['Book 00', 'Book 01']);
		await later(1000);
		expect(shown()).toEqual(['Last', 'Book 01']);
	});

	it.each(['offline', 'nobody'])(
		'forgets a write after 5 seconds while an earlier one has no answer, from %s',
		async (from) => {
			const { store, later, write } = await written(3);
			await write;
			const open = { id: 'b0', title: 'Open', from };
			void store.write(rename, open).catch(() => {});
			const forgotten = await (async () => {
				const input = { id: 'b1', title: 'Mine' };
				await store.write(rename, input);
				return new WeakRef(input);
			})();
			await later(6000);
			// The next write forgets the ones before it.
			await store.write(rename, { id: 'b2', title: 'Mine' });
			vi.useRealTimers();
			await collectGarbage();
			expect(forgotten.deref()).toBeUndefined();
		},
	);

	it.each(['before', 'after'])(
		'loads nothing when the server changed or dropped what was written, with its event %s the reply',
		async (when) => {
			const { server, store, shown, later, before, write, feed } = await written();
			await write;
			server.log.length = 0;
			server.hold();
			const input = { id: 'b0', title: 'Last ', from: 'a list' };
			const last = store.write(rename, input);
			await later(0);
			if (when === 'before') feed({ ...before[0]!, title: 'Last' });
			server.release();
			await last;
			if (when === 'after') feed({ ...before[0]!, title: 'Last' });
			await later(3000);
			expect(shown()).toEqual(['Last', 'Book 01']);
			expect(server.log).toEqual(['patch b0']);
		},
	);

	it.each(['deleted here', 'deleted elsewhere', 'closed', 'disposed'])(
		'loads nothing for a late event when the record or its list is %s before the check',
		async (how) => {
			const { server, store, close, later, before, write, feed } = await written();
			await write;
			feed(before[0]!);
			await later(200);
			if (how === 'deleted here') await store.write(remove, { id: 'b0' });
			else if (how === 'deleted elsewhere') receive(store, [{ remove: Book, id: 'b0' }]);
			else if (how === 'closed') close();
			else {
				await store.dispose();
				expect(vi.getTimerCount()).toBe(0);
			}
			server.log.length = 0;
			await later(3000);
			expect(server.log).toEqual([]);
			// A closed list has a timer of its own, which drops it later.
			expect(vi.getTimerCount()).toBe(how === 'closed' ? 1 : 0);
		},
	);

	it('loads nothing once the feed has brought what was written last', async () => {
		const { server, shown, type, feed } = await typing();
		await type('Min', 'Min');
		server.log.length = 0;
		await feed({ title: 'Mi' });
		await feed();
		expect(shown).toEqual(['Min', 'Mi', 'Min']);
		// The store loads a second after an event that may be older than a write.
		await new Promise((resolve) => setTimeout(resolve, 1100));
		expect(server.log).toEqual([]);
	});

	it("checks somebody else's change that came between two writes, the second refused", async () => {
		const { server, store, shown, answer, handled } = await answering();
		const first = store.write(rename, { id: 'b1', title: 'Mine' });
		await handled('b1');
		server.books.get('b1')!.title = 'Theirs';
		receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
		server.refuse.add('b1');
		const second = store.write(rename, { id: 'b1', title: 'Refused' });
		void second.catch(() => {});
		await answer('b1');
		await first;
		await answer('b1');
		await expect(second).rejects.toMatchObject({ code: 'refused' });
		await answer('books.library 0');
		expect(shown).toEqual(['Book 01', 'Mine', 'Refused', 'Mine', 'Theirs']);
	});

	it("loads nothing for somebody else's change that came before an accepted write was made", async () => {
		const { server, store, all, shown, answer, handled } = await answering();
		server.log.length = 0;
		server.refuse.add('b1');
		const refused = store.write(rename, { id: 'b1', title: 'Refused' }).catch(() => {});
		await handled('b1');
		server.refuse.delete('b1');
		server.books.get('b1')!.starred = true;
		receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
		const saved = store.write(rename, { id: 'b1', title: 'Mine' });
		await answer('b1');
		await refused;
		await answer('b1');
		await saved;
		expect(shown).toEqual(['Book 01', 'Refused', 'Refused*', 'Mine*']);
		expect(server.log).toEqual(['patch b1', 'patch b1']);
		expect(all.getSnapshot().stale).toBe(false);
	});

	it("checks somebody else's change after a load that missed it lands during another write", async () => {
		const { server, store, shown, answer, handled } = await answering();
		store.invalidate(['library']);
		await handled('books.library 0');
		const first = store.write(rename, { id: 'b1', title: 'Mine' });
		await handled('b1');
		const second = store.write(rename, { id: 'b0', title: 'Another' });
		await handled('b0');
		server.books.get('b1')!.title = 'Theirs';
		receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
		await answer('b1');
		await first;
		await answer('books.library 0');
		await answer('b0');
		await second;
		await answer('books.library 0');
		expect(shown).toEqual(['Book 01', 'Mine', 'Theirs']);
	});

	it('loads nothing for the record from before a write that a running load brings after its reply', async () => {
		const { server, store, all, shown, answer, handled } = await answering();
		store.invalidate(['library']);
		await handled('books.library 0');
		const saved = store.write(rename, { id: 'b1', title: 'Mine' });
		await answer('b1');
		await saved;
		server.log.length = 0;
		await answer('books.library 0');
		await quiet();
		expect(shown).toEqual(['Book 01', 'Mine']);
		expect(server.log).toEqual([]);
		expect(all.getSnapshot().stale).toBe(false);
	});

	/** Two tabs on one owner. A write's reply waits in `replies`. */
	function twoTabs() {
		const server = libraryServer(2);
		const replies: Array<() => void> = [];
		const owner = createDataOwner({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.kind === 'write') await new Promise<void>((done) => replies.push(done));
				return reply;
			},
		});
		const channels = [new MessageChannel(), new MessageChannel()];
		const tabs = channels.map(({ port1, port2 }) => {
			owner.connect(port1);
			return createReplica(port2, { contracts: [library, rename] });
		});
		const close = async () => {
			await Promise.all(tabs.map((tab) => tab.dispose()));
			for (const { port1, port2 } of channels) {
				owner.disconnect(port1);
				port1.close();
				port2.close();
			}
		};
		return { server, replies, tabs, close };
	}

	it('does not go back to the first of two edits of one field from two tabs', async () => {
		const { server, replies, tabs, close } = twoTabs();
		const seen = await Promise.all(
			tabs.map(async (tab) => {
				const all = tab.read(library);
				await ready(all);
				const rows = [titles(all)![1]];
				all.subscribe(() => {
					const title = titles(all)?.[1];
					if (title && rows.at(-1) !== title) rows.push(title);
				});
				return rows;
			}),
		);
		const writes: Promise<unknown>[] = [];
		const events: BookRow[] = [];
		for (const [index, title] of ['First', 'Second'].entries()) {
			writes.push(tabs[index]!.write(rename, { id: 'b1', title }));
			await vi.waitFor(() => expect(replies).toHaveLength(index + 1));
			events.push({ ...server.books.get('b1')! });
		}
		for (const value of events) for (const tab of tabs) receive(tab, [{ put: Book, value }]);
		for (const reply of replies) {
			reply();
			await quiet();
		}
		await Promise.all(writes);
		await quiet();
		expect(seen).toEqual(tabs.map(() => ['Book 01', 'First', 'Second']));
		await close();
	});

	it("checks somebody else's change that the replies to two tabs lack", async () => {
		const { server, replies, tabs, close } = twoTabs();
		const lists = tabs.map((tab) => tab.read(library));
		await Promise.all(lists.map(ready));
		const book = server.books.get('b1')!;
		const saved = [
			tabs[0]!.write(rename, { id: 'b1', title: 'Mine' }),
			tabs[1]!.write(rename, { id: 'b1', note: 'Mine' }),
		];
		await vi.waitFor(() => expect(replies).toHaveLength(2));
		book.note = 'Theirs';
		for (const tab of tabs) receive(tab, [{ put: Book, value: { ...book } }]);
		for (const reply of replies) {
			reply();
			await quiet();
		}
		await Promise.all(saved);
		for (const list of lists)
			await vi.waitFor(() => expect(list.getSnapshot().value![1]!.note).toBe('Theirs'));
		await close();
	});

	it("checks the list in a reply that misses somebody else's change", async () => {
		const { server, store, shown, answer, handled } = await answering();
		const saved = store.write({ ...rename, invalidates: ['library'] }, { id: 'b1', title: 'Mine' });
		await handled('b1');
		server.books.get('b1')!.title = 'Theirs';
		receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
		await answer('b1');
		await saved;
		expect(shown).toEqual(['Book 01', 'Mine']);
		await answer('books.library 0');
		expect(shown).toEqual(['Book 01', 'Mine', 'Theirs']);
	});

	it("lets the list in a later write's reply settle which change came last", async () => {
		const { server, store, all, shown, answer, handled } = await answering();
		const first = store.write(rename, { id: 'b1', title: 'Mine' });
		await handled('b1');
		const second = store.write({ ...star, invalidates: ['library'] }, { id: 'b1', starred: true });
		server.books.get('b1')!.title = 'Theirs';
		receive(store, [{ put: Book, value: { ...server.books.get('b1')! } }]);
		await answer('b1');
		await first;
		server.log.length = 0;
		await answer('b1');
		await second;
		await quiet();
		expect(shown).toEqual(['Book 01', 'Mine', 'Mine*', 'Theirs*']);
		expect(server.log).toEqual([]);
		expect(all.getSnapshot().stale).toBe(false);
	});

	it('leaves a record out of a view whose newer load no longer includes it', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const all = store.read(library, undefined);
		await ready(all);
		// Another user unstars b0 after the library loaded it.
		server.books.get('b0')!.starred = false;

		const marks = store.read(bookmarks, undefined);
		const shown: string[][] = [];
		marks.subscribe(() => {
			if (marks.getSnapshot().status === 'ready') shown.push(titles(marks)!);
		});
		await vi.waitFor(() => expect(shown.length).toBeGreaterThan(0));
		// The first value shown already leaves the stale copy out.
		expect(shown[0]).toEqual(['Book 02', 'Book 04', 'Book 06']);
		// The library held that copy too, so it reloads and drops b0 from the stars.
		await vi.waitFor(() => expect(all.getSnapshot().value![0]).toMatchObject({ starred: false }));
	});

	it('forgets the records of a view nothing observes, without disturbing the views that remain', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		// The library, served by the same handler, kept only briefly once unobserved.
		const brief = view({ name: library.name, of: Book, order: [['title', 'asc']], keep: 1 });
		const passing = store.read(brief, undefined);
		const stop = passing.subscribe(() => {});
		await vi.waitFor(() => expect(passing.getSnapshot().status).toBe('ready'));
		stop();
		// Past `keep`, the view and the records only it held are gone.
		await quiet();

		const marks = store.read(bookmarks, undefined);
		await ready(marks);
		expect(titles(marks)).toEqual(['Book 00', 'Book 02', 'Book 04']);
		server.hold();
		const starring = store.write(star, { id: 'b1', starred: true });
		// Only the evicted view held b1, so no old copy of it shows before the server's record.
		await quiet();
		expect(titles(marks)).toEqual(['Book 00', 'Book 02', 'Book 04']);
		server.release();
		await starring;
		expect(titles(marks)).toEqual(['Book 00', 'Book 01', 'Book 02']);
	});

	it('keeps earlier rows when a later page is empty, and clears them when the first page is empty', async () => {
		const server = libraryServer(1);
		const store = createDataStore({ transport: server.transport });
		const first = store.read(library, undefined);
		await store.prefetch(library, undefined);
		await store.prefetch(library, { offset: 40 });
		expect(titles(first)).toEqual(['Book 00']);

		server.books.clear();
		await first.refresh();
		expect(titles(first)).toEqual([]);
	});

	it('shows an empty window past the end of the list, through edits', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const past = store.read(library, { offset: 40 });
		await ready(store.read(library, undefined));
		await ready(past);
		expect(titles(past)).toEqual([]);

		await store.write(rename, { id: 'b0', title: 'Book 99' });
		await store.write(remove, { id: 'b1' });
		expect(titles(past)).toEqual([]);
	});

	it('reloads its views when a write lands but its reply cannot be read', async () => {
		const server = libraryServer();
		// The server applies the edit, but its reply is damaged on the way back.
		const transport: Transport = async (request, signal) => {
			const reply = await server.transport(request, signal);
			return request.kind === 'write' && reply.ok ? { ...reply, value: { damaged: true } } : reply;
		};
		const store = createDataStore({ transport });
		const all = store.read(library, undefined);
		await ready(all);
		server.log.length = 0;

		await expect(store.write(rename, { id: 'b0', title: 'Book 99' })).rejects.toMatchObject({
			code: 'invalid',
		});
		await vi.waitFor(() => expect(server.log).toEqual(['patch b0', 'books.library 0+24']));
		await vi.waitFor(() => expect(titles(all)).toEqual(['Book 01', 'Book 02', 'Book 03']));
	});

	it('waits for edits that leave a window short to settle before reloading it', async () => {
		const server = libraryServer(40);
		const store = createDataStore({ transport: server.transport });
		const all = store.read(library, undefined);
		await ready(all);
		server.log.length = 0;

		server.hold();
		const removals = [];
		for (let index = 0; index < 22; index++) {
			removals.push(store.write(remove, { id: `b${index}` }));
		}
		await quiet();
		// The server has not applied the removals yet, so a reload could not fill the window.
		expect(server.log).toEqual([]);
		expect(titles(all)).toEqual(['Book 22', 'Book 23']);
		server.release();
		await Promise.all(removals);
		await vi.waitFor(() => expect(titles(all)).toEqual(['Book 22', 'Book 23', 'Book 24']));
		expect(server.log.filter((line) => line.startsWith('books.'))).toEqual(['books.library 0+24']);
	});

	it('serves a later page of a view whose window is its maximum', async () => {
		const server = libraryServer(40);
		const store = createDataStore({ transport: server.transport });
		const tight = view({ name: 'books.tight', of: Book, order: [['title', 'asc']], max: 10 });
		const handler = createDataHandler({}, (handle) => [
			handle(tight, (input) => {
				server.log.push(`books.tight ${input.offset}+${input.limit}`);
				return [...server.books.values()]
					.sort(tight.view.compare)
					.slice(input.offset, input.offset + input.limit);
			}),
		]);
		const local = createDataStore({
			transport: handler.transport(new Request('https://app.test/data')),
		});
		const page = local.read(tight, { offset: 10 });
		await ready(page);
		expect(titles(page)).toHaveLength(10);
		expect(titles(page)![0]).toBe('Book 10');
		// The window was its maximum, so no rows past it loaded; a full window says the list goes on.
		expect(page.getSnapshot().more).toBe(true);
	});

	it('refuses a window larger than the view allows', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const huge = store.read(library, { limit: 501 });
		huge.subscribe(() => {});
		await vi.waitFor(() => expect(huge.getSnapshot().status).toBe('error'));
		expect(huge.getSnapshot().error).toMatchObject({ code: 'invalid' });
	});

	it.each([
		['synchronously', Book],
		[
			'asynchronously',
			entity('book', {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate: async (value: unknown) => ({ value: value as BookRow }),
				},
			}),
		],
	] as const)("refuses rows out of the view's order, validated %s", async (_, of) => {
		const sorted = view({ name: 'books.sorted', of, order: [['title', 'asc']] });
		const reply = (rows: BookRow[]) => async () => ({ ok: true as const, value: rows });
		const [a, b] = [...libraryServer(2).books.values()];
		for (const [rows, status] of [
			[[a!, b!], 'ready'],
			[[b!, a!], 'error'],
		] as const) {
			const window = createDataStore({ transport: reply([...rows]) }).read(sorted, undefined);
			window.subscribe(() => {});
			await vi.waitFor(() => expect(window.getSnapshot().status).toBe(status));
		}
	});

	it.each(['asc', 'desc'] as const)(
		'orders null and undefined by the entity key with %s sorting',
		async (direction) => {
			const of = entity(
				'item',
				schema<{ id: number; score: number | null | undefined }>(
					(value) => typeof value?.id === 'number',
				),
			);
			const sorted = view({ name: 'items.sorted', of, order: [['score', direction]] });
			const a = { id: 1, score: null };
			const b = { id: 2, score: undefined };
			expect([sorted.view.compare(a, b), sorted.view.compare(b, a)]).toEqual([-1, 1]);
			expect(await sorted.output['~standard'].validate([a, b])).toEqual({ value: [a, b] });
			expect(await sorted.output['~standard'].validate([b, a])).toHaveProperty('issues');
		},
	);

	it('hydrates the confirmed window after a record changes on the server render', async () => {
		const server = libraryServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(library, undefined);
		await rendering.write(rename, { id: 'b0', title: 'Atlas' });
		const expected = titles(rendering.read(library, undefined));
		expect(expected?.[0]).toBe('Atlas');
		const client = createDataStore({ transport: server.transport, seed: rendering.dehydrate() });
		expect(titles(client.read(library, undefined))).toEqual(expected);
		await rendering.retire();
		await client.retire();
	});

	it("shows a published value's newer copy of a record in a view that holds it", async () => {
		const server = libraryServer(3);
		const store = createDataStore({ transport: server.transport });
		const list = store.read(library, undefined);
		await ready(list);
		const requests = server.log.length;

		await store.publish(search, { q: 'Book' }, [{ ...server.books.get('b0')!, title: 'Atlas' }]);

		expect(titles(list)).toEqual(['Atlas', 'Book 01', 'Book 02']);
		expect(server.log.length).toBe(requests);
		await store.retire();
	});

	it('tells no reader of another view while a render adopts a seed and starts a load', async () => {
		const server = libraryServer(3);
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(shelf, { shelf: 'A' });
		await rendering.prefetch(library, undefined);
		// The shelf's seed predates a book the library's seed carries.
		const saved = devalue.parse(rendering.dehydrate());
		const seeded = saved.reads.find((item: { name: string }) => item.name === shelf.name);
		seeded.value = seeded.value.filter((book: BookRow) => book.id !== 'b2');
		const client = createDataStore({ transport: server.transport, seed: devalue.stringify(saved) });

		const onShelf = client.read(shelf, { shelf: 'A' });
		let told = 0;
		onShelf.subscribe(() => told++);
		expect(titles(onShelf)).toEqual(['Book 01']);

		// What a render does: ask for a seeded read, then for one that has to load.
		client.read(library, undefined);
		const loaded = client.prefetch(search, { q: 'Book' });
		expect(told).toBe(0);

		await loaded;
		expect(titles(onShelf)).toEqual(['Book 02', 'Book 01']);
		expect(told).toBeGreaterThan(0);
		await rendering.retire();
		await client.retire();
	});

	it('hydrates server-ordered results from confirmed shared records without a pending edit', async () => {
		const server = libraryServer(4);
		const rendering = createDataStore({ transport: server.transport });
		const input = { q: 'Book' };
		await rendering.prefetch(search, input);
		server.books.get('b0')!.title = 'Confirmed';
		await rendering.prefetch(library, undefined);
		expect(titles(rendering.read(search, input))).toEqual([
			'Book 03',
			'Book 02',
			'Book 01',
			'Confirmed',
		]);
		server.hold();
		const pending = rendering.write(rename, { id: 'b0', title: 'Pending' });
		expect(titles(rendering.read(search, input))!.at(-1)).toBe('Pending');
		await quiet();
		try {
			const client = createDataStore({ transport: server.transport, seed: rendering.dehydrate() });
			expect(titles(client.read(search, input))).toEqual([
				'Book 03',
				'Book 02',
				'Book 01',
				'Confirmed',
			]);
			expect(titles(client.read(library, undefined))).toEqual(['Book 01', 'Book 02', 'Book 03']);
			await client.retire();
		} finally {
			server.release();
			await pending;
			await rendering.retire();
		}
	});

	it.each([
		{ start: -1, first: null, last: null },
		{ start: 0, first: null, last: { title: 'invalid' } },
	])('loads a view when its saved bounds no longer match the window or entity', async (bounds) => {
		const server = libraryServer(4);
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(library, undefined);
		const saved = devalue.parse(rendering.dehydrate());
		saved.reads[0].span = bounds;
		const client = createDataStore({ transport: server.transport, seed: devalue.stringify(saved) });
		const list = client.read(library, undefined);
		expect(list.getSnapshot().status).toBe('pending');
		await ready(list);
		expect(titles(list)).toEqual(['Book 00', 'Book 01', 'Book 02']);
		await client.retire();
		await rendering.retire();
	});

	it('hydrates a view from a server render without loading it', async () => {
		const server = libraryServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(bookmarks, undefined);
		await rendering.prefetch(library, undefined);
		const seed = rendering.dehydrate();
		rendering.retire();
		server.log.length = 0;

		const client = createDataStore({ transport: server.transport, seed });
		const marks = client.read(bookmarks, undefined);
		const all = client.read(library, undefined);
		expect(titles(marks)).toEqual(['Book 00', 'Book 02', 'Book 04']);
		expect(titles(all)).toEqual(['Book 00', 'Book 01', 'Book 02']);
		marks.subscribe(() => {});
		all.subscribe(() => {});
		client.write(star, { id: 'b1', starred: true });
		expect(titles(marks)).toEqual(['Book 00', 'Book 01', 'Book 02']);
		await quiet();
		expect(server.log).toEqual(['patch b1']);
	});
});

describe('octane/data server-ordered reads', () => {
	it("shows a newer copy of a record that a view loaded, in the server's order, without reloading", async () => {
		const server = libraryServer(4);
		const store = createDataStore({ transport: server.transport });
		const results = store.read(search, { q: 'Book' });
		await ready(results);
		const page = store.read(library, undefined);
		await ready(page);
		expect(titles(results)).toEqual(['Book 03', 'Book 02', 'Book 01', 'Book 00']);

		// Another user renames a book; the library reloads and brings the new title.
		server.books.get('b1')!.title = 'Book 01 (revised)';
		server.log.length = 0;
		await page.refresh();
		expect(titles(results)).toEqual(['Book 03', 'Book 02', 'Book 01 (revised)', 'Book 00']);
		expect(server.log).toEqual(['books.library 0+24']);
	});

	it('gives views the newer copy of a record that a server-ordered read loaded', async () => {
		const server = libraryServer(4);
		const store = createDataStore({ transport: server.transport });
		const page = store.read(library, undefined);
		await ready(page);

		server.books.get('b1')!.title = 'Book 01 (revised)';
		await ready(store.read(search, { q: 'Book' }));
		expect(titles(page)).toEqual(['Book 00', 'Book 01 (revised)', 'Book 02']);
		expect(server.log).toEqual(['books.library 0+24', 'books.search Book']);
	});

	it.each([library, bookmarks])(
		'keeps a newer empty $name window empty when an older page arrives',
		async (view) => {
			const server = libraryServer(2);
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			const page = { ...view, fresh: Infinity };
			const removed = server.books.get('b0')!;

			held.hold();
			const older = store.prefetch(library, undefined);
			await held.answered;
			server.books.delete('b0');
			if (view === library) server.books.delete('b1');
			await store.prefetch(page, { limit: 1 });
			const newer = store.read(page, { limit: 1 });
			expect(titles(newer)).toEqual([]);

			held.release();
			await older;
			expect(titles(newer)).toEqual([]);
			expect(titles(store.read(library))).toEqual(view === library ? [] : ['Book 01']);

			server.books.set('b0', removed);
			await newer.refresh();
			expect(titles(newer)).toEqual(['Book 00']);
			await store.retire();
		},
	);

	it.each(['deleted', 'unstarred', 'unstarred during a search'])(
		'keeps a newer empty window and rechecks a cached row that was %s',
		async (change) => {
			const server = libraryServer(1);
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			const all = { ...library, fresh: Infinity };
			const book = server.books.get('b0')!;
			book.starred = false;
			await store.prefetch(all, { limit: 1 });

			book.starred = true;
			book.title = 'Revised';
			held.hold();
			const results = { ...search, fresh: Infinity };
			const list =
				change === 'unstarred during a search'
					? store.read(results, { q: 'Revised' })
					: store.read(all);
			const seen: string[] = [];
			const stop = list.subscribe(() => seen.push(...(titles(list) ?? [])));
			await held.answered;
			if (change === 'deleted') server.books.delete(book.id);
			else book.starred = false;
			await store.prefetch(bookmarks, undefined);
			const newer = store.read(bookmarks);
			expect(titles(newer)).toEqual([]);

			held.release();
			await vi.waitFor(() =>
				expect(list.getSnapshot().value).toMatchObject(
					change === 'deleted' ? [] : [{ title: 'Revised', starred: false }],
				),
			);
			if (change === 'unstarred during a search') expect(seen[0]).toBe('Revised');
			expect(titles(newer)).toEqual([]);
			stop();
			await store.retire();
		},
	);

	it('waits for a seeded library to reload rows omitted by a newer empty window', async () => {
		const server = libraryServer(1);
		const all = { ...library, fresh: Infinity };
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(all, undefined);
		const store = createDataStore({ transport: server.transport, seed: rendering.dehydrate() });
		await rendering.retire();

		const book = server.books.get('b0')!;
		book.starred = false;
		book.title = 'Revised';
		await store.prefetch(bookmarks, undefined);
		await store.prefetch(all, undefined);
		expect(titles(store.read(all))).toEqual(['Revised']);
		expect(titles(store.read(bookmarks))).toEqual([]);
		await store.retire();
	});

	it('rechecks a search seed that conflicts with a newer empty window and a saved book', async () => {
		const server = libraryServer(1);
		const persist = {
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
		};
		const all = { ...library, persist: true, fresh: Infinity };
		const book = server.books.get('b0')!;
		book.starred = false;
		const first = createDataStore({ transport: server.transport, persist });
		await first.prefetch(all, undefined);
		await first.dispose();

		book.title = 'Revised';
		book.starred = true;
		const results = { ...search, fresh: Infinity };
		const query = { q: 'Revised' };
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(results, query);
		const seed = rendering.dehydrate();
		await rendering.retire();

		book.starred = false;
		const store = createDataStore({ transport: server.transport, persist, seed });
		await store.prefetch(all, undefined);
		await store.prefetch(bookmarks, undefined);
		await store.prefetch(results, query);
		expect(store.read(results, query).getSnapshot().value).toMatchObject([
			{ title: 'Revised', starred: false },
		]);
		expect(titles(store.read(bookmarks))).toEqual([]);
		await store.retire();
	});

	it('rechecks an uncached search result missing from a newer empty window', async () => {
		const server = libraryServer(1);
		const held = holdOneReply(server.transport);
		const store = createDataStore({ transport: held.transport });
		const results = store.read({ ...search, fresh: Infinity }, { q: 'Book' });
		held.hold();
		const stop = results.subscribe(() => {});
		await held.answered;
		server.books.clear();
		await store.prefetch(library, undefined);
		held.release();

		await vi.waitFor(() => expect(titles(results)).toEqual([]));
		expect(titles(store.read(library))).toEqual([]);
		stop();
		await store.retire();
	});

	it('keeps a newer copy when an older load lands after it', async () => {
		const server = libraryServer(4);
		let release: (() => void) | null = null;
		const store = createDataStore({
			transport: async (request, signal) => {
				// The search reads the server now, but its reply arrives later.
				const reply = server.transport(request, signal);
				if (request.name === 'books.search') await new Promise<void>((done) => (release = done));
				return reply;
			},
		});
		const page = store.read(library, undefined);
		await ready(page);
		const results = store.read(search, { q: 'Book' });
		results.subscribe(() => {});
		await vi.waitFor(() => expect(release).not.toBeNull());

		// The library loads after the rename and lands first; the search, read before it, lands last.
		server.books.get('b1')!.title = 'Book 01 (revised)';
		await page.refresh();
		release!();
		await vi.waitFor(() => expect(results.getSnapshot().status).toBe('ready'));
		expect(titles(page)).toEqual(['Book 00', 'Book 01 (revised)', 'Book 02']);
		expect(titles(results)).toContain('Book 01 (revised)');
	});

	it('never adds a record a view does not hold, even from a search that lands late', async () => {
		const server = libraryServer(4);
		let release: (() => void) | null = null;
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = server.transport(request, signal);
				if (request.name === 'books.search') await new Promise<void>((done) => (release = done));
				return reply;
			},
		});
		const page = store.read(library, undefined);
		await ready(page);
		const results = store.read(search, { q: 'Book' });
		results.subscribe(() => {});
		await vi.waitFor(() => expect(release).not.toBeNull());

		// The search read b1 before another user removed it; the library reloads without it.
		server.books.delete('b1');
		await page.refresh();
		expect(titles(page)).toEqual(['Book 00', 'Book 02', 'Book 03']);
		release!();
		await vi.waitFor(() => expect(results.getSnapshot().status).toBe('ready'));
		expect(titles(page)).toEqual(['Book 00', 'Book 02', 'Book 03']);
	});

	it("tells views of a newer copy that a write's reply carried back in a search", async () => {
		const server = libraryServer(4);
		const store = createDataStore({ transport: server.transport });
		const page = store.read(library, undefined);
		await ready(page);
		await ready(store.read(search, { q: 'Book' }));

		// The rename settles the library from its record; the search comes back in the reply.
		server.books.get('b2')!.title = 'Book 02 (revised)';
		await store.write(rename, { id: 'b0', title: 'Book 00 (renamed)' });
		await vi.waitFor(() =>
			expect(titles(page)).toEqual(['Book 00 (renamed)', 'Book 01', 'Book 02 (revised)']),
		);
	});

	it('keeps the same snapshot when nothing it shows changed', async () => {
		const server = libraryServer(4);
		const store = createDataStore({ transport: server.transport });
		const results = store.read(search, { q: 'Book' });
		const notify = await ready(results);
		const page = store.read(library, undefined);
		await ready(page);
		const before = results.getSnapshot();
		notify.mockClear();

		await page.refresh();
		expect(results.getSnapshot()).toBe(before);
		expect(notify).not.toHaveBeenCalled();
	});

	it('keeps the same snapshot while an edit it shows is pending', async () => {
		const server = libraryServer(4);
		const store = createDataStore({ transport: server.transport });
		const results = store.read(search, { q: 'Book' });
		const notify = await ready(results);
		const page = store.read(library, undefined);
		await ready(page);
		server.hold();
		void store.write(star, { id: 'b1', starred: true }).catch(() => {});
		const before = results.getSnapshot();
		expect(before.value!.find((book) => book.id === 'b1')!.starred).toBe(true);
		notify.mockClear();

		await page.refresh();
		expect(results.getSnapshot()).toBe(before);
		expect(notify).not.toHaveBeenCalled();
		server.release();
	});
});

describe('octane/data pages', () => {
	const allTitles = (count: number) =>
		Array.from({ length: count }, (_, index) => `Book ${String(index).padStart(2, '0')}`);

	it('says whether a view goes on past the rows it shows', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const top = store.read(library, undefined);
		const end = store.read(library, { offset: 9 });
		const found = store.read(search, { q: 'Book' });
		await Promise.all([ready(top), ready(end), ready(found)]);
		expect(top.getSnapshot().more).toBe(true);
		expect(end.getSnapshot().more).toBe(false);
		// Only a view has a next window.
		expect(found.getSnapshot().more).toBe(false);
	});

	it("tells a view's readers when an edit past its window ends the list", async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const last = store.read(library, { offset: 6 });
		const notify = await ready(last);
		expect(last.getSnapshot()).toMatchObject({ more: true });
		const before = last.getSnapshot().value;

		notify.mockClear();
		await store.write(remove, { id: 'b9' });
		// The rows shown are the same; only the end of the list moved.
		expect(last.getSnapshot().value).toBe(before);
		expect(last.getSnapshot().more).toBe(false);
		expect(notify).toHaveBeenCalled();
	});

	it('grows one list a page at a time until the view ends', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const list = pages(store, library);
		expect(pages(store, library, undefined, 3)).toBe(list);
		const notify = vi.fn();
		list.subscribe(notify);
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
		expect(list.getSnapshot()).toMatchObject({ more: true, loadingMore: false });
		expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(allTitles(3));

		const loading = list.getSnapshot().loadMore();
		// The rows shown stay put while the next page loads.
		expect(list.getSnapshot()).toMatchObject({ more: false, loadingMore: true });
		expect(list.getSnapshot().value).toHaveLength(3);
		await loading;
		expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(allTitles(6));
		await list.loadMore();
		await list.loadMore();
		expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(allTitles(10));
		expect(list.getSnapshot().more).toBe(false);

		// Past the end, asking for more loads nothing.
		const requests = server.log.length;
		await list.loadMore();
		expect(server.log).toHaveLength(requests);
		expect(list.getSnapshot().value).toHaveLength(10);
	});

	it('shows a page that another reader already loaded as soon as it is added', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		// The library, fresh for a minute, so observing a loaded page does not reload it.
		const lasting = view({
			name: library.name,
			of: Book,
			order: [['title', 'asc']],
			limit: 3,
			fresh: 60_000,
		});
		await ready(store.read(lasting, { offset: 3, limit: 3 }));
		const list = pages(store, lasting);
		const notify = vi.fn();
		list.subscribe(notify);
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		notify.mockClear();
		void list.loadMore();
		expect(notify).toHaveBeenCalled();
		expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(allTitles(6));
	});

	it('loads a page again as it is added, when what the store holds of it is stale', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		// Loaded ahead of any reader, and stale at once: the view is fresh for no time.
		await store.prefetch(library, { offset: 3, limit: 3 });
		const list = pages(store, library);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		const requests = server.log.length;
		await list.loadMore();
		expect(server.log).toHaveLength(requests + 1);
		expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(allTitles(6));
	});

	it('keeps the later pages shown while an expired earlier page reloads', async () => {
		const server = libraryServer();
		let holding = false;
		const held: Array<() => void> = [];
		const store = createDataStore({
			transport: async (request, signal) => {
				if (holding && request.kind === 'read') await new Promise<void>((go) => held.push(go));
				return server.transport(request, signal);
			},
		});
		// The library, whose values are never shown past 400 ms.
		const brief = view({
			name: library.name,
			of: Book,
			order: [['title', 'asc']],
			limit: 3,
			expire: 400,
		});
		const list = pages(store, brief);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
		await new Promise((resolve) => setTimeout(resolve, 250));
		await list.loadMore();
		expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(allTitles(6));

		// The first page expires and reloads while the second is still current.
		holding = true;
		await vi.waitFor(
			() =>
				expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(allTitles(6).slice(3)),
			{ timeout: 300 },
		);
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', refreshing: true, more: true });
		holding = false;
		held.splice(0).forEach((go) => go());
		await vi.waitFor(() =>
			expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(allTitles(6)),
		);
	});

	it('retries an earlier page whose reload failed, keeping the later pages shown', async () => {
		const server = libraryServer();
		let failing = false;
		const store = createDataStore({
			transport: (request, signal) =>
				failing && request.kind === 'read'
					? Promise.reject(new Error('offline'))
					: server.transport(request, signal),
		});
		const brief = view({
			name: library.name,
			of: Book,
			order: [['title', 'asc']],
			limit: 3,
			expire: 400,
		});
		const list = pages(store, brief);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
		await new Promise((resolve) => setTimeout(resolve, 250));
		await list.loadMore();

		// The first page expires and its reload fails while the second is still current.
		failing = true;
		await vi.waitFor(() => expect(list.getSnapshot().error).toBeInstanceOf(Error), {
			timeout: 300,
		});
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', refreshing: false, more: true });
		expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(allTitles(6).slice(3));

		// Loading more retries that page before adding another.
		failing = false;
		await list.loadMore();
		await vi.waitFor(() =>
			expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(allTitles(6)),
		);
		expect(list.getSnapshot().error).toBeUndefined();
	});

	it('keeps the joined list in order through an edit that moves a row to a later page', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const list = pages(store, library);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
		await list.loadMore();
		await list.loadMore();
		expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(allTitles(9));

		server.hold();
		const renaming = store.write(rename, { id: 'b0', title: 'Book 99' });
		// Every page has moved up by one row, before the reply.
		const moved = [...allTitles(10).slice(1)];
		expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(moved);
		server.release();
		await renaming;
		await quiet();
		expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(moved);
	});

	it('shows the pages before one that failed, and loads that page again', async () => {
		const server = libraryServer();
		let fail = false;
		const store = createDataStore({
			transport: (request, signal) =>
				fail && request.kind === 'read'
					? Promise.reject(new Error('offline'))
					: server.transport(request, signal),
		});
		const list = pages(store, library);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		fail = true;
		await list.loadMore();
		await vi.waitFor(() => expect(list.getSnapshot().error).toBeInstanceOf(Error));
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', more: true, loadingMore: false });
		expect(list.getSnapshot().value!.map((book) => book.title)).toEqual(allTitles(3));

		fail = false;
		await list.loadMore();
		await vi.waitFor(() => expect(list.getSnapshot().value).toHaveLength(6));
		expect(list.getSnapshot().error).toBeUndefined();
	});
});

describe('octane/data entity output schemas', () => {
	it('keeps a list, its detail and an edit consistent with no entities or record written', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(search, { q: '' });
		const detail = store.read(bookById, { id: 'b3' });
		await ready(list);
		await ready(detail);
		const titleIn = () => list.getSnapshot().value!.find((book) => book.id === 'b3')?.title;

		// An edit shows in the list and the detail in the task that made it.
		const saved = store.write(rename, { id: 'b3', title: '  Atlas ' });
		expect(titleIn()).toBe('  Atlas ');
		expect(detail.getSnapshot().value!.title).toBe('  Atlas ');
		server.log.length = 0;
		await saved;
		await quiet();
		// The reads that show the record take the server's copy by loading it again.
		expect(server.log).toEqual(['patch b3', 'books.search ', 'books.byId b3']);
		expect(titleIn()).toBe('Atlas');
		expect(detail.getSnapshot().value!.title).toBe('Atlas');

		// A refused edit leaves both at once.
		server.refuse.add('b3');
		await expect(store.write(rename, { id: 'b3', title: 'Bold' })).rejects.toThrow();
		expect(titleIn()).toBe('Atlas');
		expect(detail.getSnapshot().value!.title).toBe('Atlas');

		// A removal leaves the list; the detail keeps its record until it reloads.
		await store.write(remove, { id: 'b3' });
		expect(titleIn()).toBeUndefined();
		expect(detail.getSnapshot().value!.id).toBe('b3');
	});

	it('takes a reply typed by `one` as the saved record, so views need no reload', async () => {
		const server = libraryServer();
		const store = createDataStore({ transport: server.transport });
		const all = store.read(library, { limit: 10 });
		await ready(all);
		server.log.length = 0;
		await store.write(rename, { id: 'b0', title: ' Zebra ' });
		await quiet();
		expect(titles(all)).toContain('Zebra');
		expect(server.log).toEqual(['patch b0']);
	});

	it("validates `list` and `one` with the entity's schema", async () => {
		const server = libraryServer();
		server.books.set('bad', { id: 'bad', title: '', starred: false, shelf: 'A' });
		const store = createDataStore({ transport: server.transport });
		const list = store.read(search, { q: '' });
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('error'));
		const detail = store.read(bookById, { id: 'bad' });
		detail.subscribe(() => {});
		await vi.waitFor(() => expect(detail.getSnapshot().status).toBe('error'));
	});

	it('selects nothing through the plain schema, and an explicit option still wins', async () => {
		const server = libraryServer();
		const { input } = bookById;
		const plain = read({ name: 'books.plain', input: input!, output: Book.schema });
		const nothing = read({
			name: 'books.nothing',
			input: input!,
			output: Book.one,
			entities: () => [],
		});
		// The server serves both as the detail read.
		const aliases = new Set([plain.name, nothing.name]);
		const store = createDataStore({
			transport: (request, signal) =>
				server.transport(
					aliases.has(request.name) ? { ...request, name: bookById.name } : request,
					signal,
				),
		});
		const reads = [plain, nothing].map((contract) => store.read(contract, { id: 'b1' }));
		for (const handle of reads) await ready(handle);
		server.hold();
		const saved = store.write(rename, { id: 'b1', title: 'Unseen' });
		for (const handle of reads) expect(handle.getSnapshot().value!.title).toBe('Book 01');
		server.release();
		await saved;

		// Another entity's `one` is not this write's saved record.
		const other = entity('author', Book.schema);
		const writesAuthor = write({ name: 'x', input: patchInput, output: other.one, patches: Book });
		expect(writesAuthor.record).toBeUndefined();
	});
});
