/** A todo feature's contracts and an in-memory server for them, shared by the data suites. */
import {
	DataError,
	entity,
	feed,
	httpTransport,
	read,
	view,
	write,
	type StandardSchema,
	type Transport,
} from '../src/data/index.js';
import { createDataHandler } from '../src/data/server.js';

export interface TodoItem {
	id: string;
	title: string;
	done: boolean;
}

/** A hand-written Standard Schema validator, so the tests need no validator library. */
export function schema<T>(check: (value: any) => boolean): StandardSchema<unknown, T> {
	return {
		'~standard': {
			version: 1,
			vendor: 'test',
			validate: (value) =>
				check(value) ? { value: value as T } : { issues: [{ message: 'does not match' }] },
		},
	};
}

export const isTodo = (value: any) =>
	typeof value?.id === 'string' && typeof value.title === 'string' && value.title.length > 0;
export const Todo = entity('todo', schema<TodoItem>(isTodo));

export const todos = read({
	name: 'todos.list',
	output: schema<TodoItem[]>((value) => Array.isArray(value) && value.every(isTodo)),
	entities: (list) => Todo.from(list),
});
export const firstTodo = read({
	name: 'todos.first',
	output: schema<{ todo: TodoItem }>((value) => isTodo(value?.todo)),
	entities: (page) => Todo.from(page.todo),
});
export const addTodo = write({
	name: 'todos.add',
	input: schema<{ title: string }>(
		(value) => typeof value?.title === 'string' && value.title !== '',
	),
	creates: Todo,
	draft: (input, id) => ({ id, title: input.title, done: false }),
});
export const setDone = write({
	name: 'todos.setDone',
	input: schema<{ id: string; done: boolean }>((value) => typeof value?.done === 'boolean'),
	patches: Todo,
});
/** A patch whose reply is the saved record, so views settle from it without a reload. */
export const renameTodo = write({
	name: 'todos.rename',
	input: schema<{ id: string; title: string }>(isTodo),
	output: Todo.one,
	patches: Todo,
});
/** A write that names no record: it changes every todo, and says which reads that reaches. */
export const setAllDone = write({
	name: 'todos.setAllDone',
	input: schema<{ done: boolean }>((value) => typeof value?.done === 'boolean'),
	invalidates: ['todo'],
});
export const removeTodo = write({
	name: 'todos.remove',
	input: schema<{ id: string }>((value) => typeof value?.id === 'string'),
	removes: Todo,
});

/** Todos as the server changes them. */
export const todoChanges = feed({
	name: 'todos.changes',
	event: schema<TodoItem>(isTodo),
	changes: (todo) => ({ put: Todo, value: todo }),
	covers: ['todo'],
});

/** The todos by title, two at a time. */
export const todoPages = view({
	name: 'todos.byTitle',
	of: Todo,
	order: [['title', 'asc']],
	limit: 2,
});

export function createServer() {
	const rows: TodoItem[] = [{ id: 'a', title: 'Tides', done: false }];
	const log: string[] = [];
	const handler = createDataHandler({}, (handle) => [
		handle(todoPages, (input) => {
			log.push(`page ${input.offset}`);
			return [...rows]
				.sort(todoPages.view.compare)
				.slice(input.offset, input.offset + input.limit)
				.map((row) => ({ ...row }));
		}),
		handle(todos, () => {
			log.push('list');
			return rows.map((row) => ({ ...row }));
		}),
		handle(firstTodo, () => {
			log.push('first');
			return { todo: { ...rows[0] } };
		}),
		handle(addTodo, (input, call) => {
			log.push(`add ${input.title}`);
			rows.push({ id: call.operationId, title: input.title, done: false });
		}),
		handle(setDone, (input) => {
			log.push(`setDone ${input.done}`);
			const row = rows.find((item) => item.id === input.id);
			if (!row) throw new DataError('missing');
			row.done = input.done;
		}),
		handle(setAllDone, ({ done }) => {
			log.push('setAllDone');
			for (const row of rows) row.done = done;
		}),
		handle(renameTodo, (input) => {
			log.push('rename');
			const row = rows.find((item) => item.id === input.id);
			if (!row) throw new DataError('missing');
			row.title = input.title;
			return { ...row };
		}),
		handle(removeTodo, (input) => {
			log.push('remove');
			rows.splice(
				rows.findIndex((item) => item.id === input.id),
				1,
			);
		}),
	]);
	const transport = httpTransport('https://app.test/data', {
		fetch: (url, init) => handler(new Request(url as string, init)),
	});
	return { rows, log, handler, transport };
}

/** `inner`, with one reply that arrives only once released, though the server answered it at once. */
export function holdOneReply(inner: Transport) {
	const answered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	let holding = false;
	const transport: Transport = async (request, signal) => {
		const held = holding;
		holding = false;
		const reply = await inner(request, signal);
		if (held) {
			answered.resolve();
			await released.promise;
		}
		return reply;
	};
	return {
		transport,
		/** Hold the reply to the next request. */
		hold: () => void (holding = true),
		answered: answered.promise,
		release: released.resolve,
	};
}
