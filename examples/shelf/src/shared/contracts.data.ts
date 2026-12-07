/**
 * The shelf's data contracts. Both front ends and the server import this one
 * module: declaring a contract does no I/O, so it is safe on either side.
 */
import { z } from 'zod';
import { entity, feed, read, view, write } from 'octane/data';

const bookShape = z.object({
	id: z.string(),
	title: z.string().trim().min(1, 'Enter a title').max(80, 'Keep titles under 80 characters'),
	read: z.boolean(),
});
export type Book = z.infer<typeof bookShape>;

/** Every read that selects a book shares its fields: one edit updates each copy. */
export const Book = entity('book', bookShape);

/**
 * Lists declared by a rule. The store keeps each one sorted and complete under
 * any edit, so marking a book read moves it between them before the reply.
 */
export const books = view({
	name: 'books.list',
	of: Book,
	order: [['title', 'asc']],
	limit: 50,
	fresh: 30_000,
});

export const finished = view({
	name: 'books.finished',
	of: Book,
	where: (book) => book.read,
	order: [['title', 'asc']],
	limit: 50,
	fresh: 30_000,
});

export const unread = view({
	name: 'books.unread',
	of: Book,
	where: (book) => !book.read,
	order: [['title', 'asc']],
	limit: 50,
	fresh: 30_000,
});

/** The feed sends the full counts for each edit. A gap invalidates the shelf tag. */
export const stats = read({
	name: 'books.stats',
	markers: 'books.changes',
	output: z.object({ total: z.number().int(), read: z.number().int() }),
	tags: ['shelf'],
});

export const addBook = write({
	name: 'books.add',
	input: bookShape.pick({ title: true }),
	/** The reply is the saved book, so the lists take it without reloading. */
	output: Book.one,
	creates: Book,
	draft: (input, id) => ({ id, title: input.title, read: false }),
	/** A native form can submit it, so adding works before hydration and without JavaScript. */
	form: { title: 'text' },
	invalidates: ['shelf'],
});

export const setRead = write({
	name: 'books.setRead',
	input: bookShape.pick({ id: true, read: true }),
	output: Book.one,
	patches: Book,
	invalidates: ['shelf'],
});

export const removeBook = write({
	name: 'books.remove',
	input: bookShape.pick({ id: true }),
	removes: Book,
	form: { id: 'text' },
	invalidates: ['shelf'],
});

/** Whether the server applied a write, by the ID the client sent with it. */
export const receipt = read({
	name: 'books.receipt',
	input: z.object({ operationId: z.string() }),
	output: z.object({ applied: z.boolean() }),
});

const counts = z.object({ total: z.number().int(), read: z.number().int() });

/**
 * Every change to the account's shelf, from any tab or device, with the
 * counts after it. A page listening to it shows another tab's edit at once,
 * without loading anything.
 */
export const shelfChanges = feed({
	name: 'books.changes',
	event: z.discriminatedUnion('kind', [
		z.object({ kind: z.literal('put'), book: bookShape, counts }),
		z.object({ kind: z.literal('removed'), id: z.string(), counts }),
	]),
	changes: (event) => [
		event.kind === 'put' ? { put: Book, value: event.book } : { remove: Book, id: event.id },
		{ read: stats, value: event.counts },
	],
	covers: ['book', 'shelf'],
});
