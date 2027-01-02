import { describe, expect, it, vi } from 'vitest';
import {
	createDataOwner,
	createDataStore,
	createReplica,
	DataError,
	entity,
	feed,
	listen,
	memoryStorage,
	pages,
	pubSubListener,
	read,
	receive,
	view,
	write,
	type PersistentStorage,
	type ReadHandle,
	type Transport,
} from '../src/data/index.js';
import { createDataHandler } from '../src/data/server.js';
import { holdOneReply, schema } from './_data-todos.js';

interface UserRow {
	id: string;
	name: string;
}
interface MessageRow {
	id: string;
	authorId: string | null;
	text: string;
	sent: number;
}

/** Each refuses a key it does not declare, as a strict validator does. */
const exactly = (value: any, keys: string[]) =>
	value !== null && typeof value === 'object' && Object.keys(value).sort().join() === keys.join();
const isUser = (value: any) => exactly(value, ['id', 'name']) && value.name !== '';
const isMessage = (value: any) => exactly(value, ['authorId', 'id', 'sent', 'text']);
const User = entity('user', schema<UserRow>(isUser));
const Message = entity('message', schema<MessageRow>(isMessage));

const inbox = view({
	name: 'messages.inbox',
	tags: ['inbox'],
	of: Message,
	with: { author: [User, 'authorId'] },
	order: [['sent', 'asc']],
	limit: 3,
});
/** The same records with no relation. */
const texts = view({ name: 'messages.texts', of: Message, order: [['sent', 'asc']], limit: 3 });
/** Dropped soon after its last reader leaves. */
const people = view({
	name: 'users.all',
	of: User,
	order: [['name', 'asc']],
	limit: 10,
	keep: 20,
	tags: ['directory'],
});

const renameUser = write({
	name: 'users.rename',
	input: schema<UserRow>(isUser),
	output: schema<UserRow>(isUser),
	patches: User,
	record: (user) => user,
});
const updateDirectory = write({
	name: 'users.update',
	input: schema<UserRow>(isUser),
	output: schema<UserRow>(isUser),
	invalidates: ['directory'],
});
const updateInbox = write({
	name: 'messages.update',
	input: schema<MessageRow>(isMessage),
	invalidates: ['inbox'],
});
const removeUser = write({
	name: 'users.remove',
	input: schema<{ id: string }>((value) => typeof value?.id === 'string'),
	removes: User,
});
const remove = write({ name: 'messages.remove', input: removeUser.input, removes: Message });
const reassign = write({
	name: 'messages.reassign',
	input: schema<{ id: string; authorId: string }>((value) => typeof value?.authorId === 'string'),
	output: schema<MessageRow>(isMessage),
	patches: Message,
	record: (message) => message,
});

/** Five messages by three users; `m3` has no author and `m4`'s author is gone from the server. */
function chatServer() {
	const users = new Map<string, UserRow>(
		['Ada', 'Brook', 'Cy'].map((name, index) => [`u${index}`, { id: `u${index}`, name }]),
	);
	const messages = new Map<string, MessageRow>(
		['u0', 'u1', 'u0', null, 'u9'].map((authorId, index) => [
			`m${index}`,
			{ id: `m${index}`, authorId, text: `Text ${index}`, sent: index },
		]),
	);
	const log: string[] = [];
	const refuse = new Set<string>();
	const window = (input: { offset: number; limit: number }) =>
		[...messages.values()]
			.sort(inbox.view.compare)
			.slice(input.offset, input.offset + input.limit)
			.map((message) => ({ ...message }));
	const handler = createDataHandler({}, (handle) => [
		handle(inbox, (input) => {
			log.push(`messages.inbox ${input.offset}+${input.limit}`);
			return window(input).map((message) => {
				const author = message.authorId === null ? undefined : users.get(message.authorId);
				// A left join's empty side, as a database returns it.
				return { ...message, author: author ? { ...author } : (null as never) };
			});
		}),
		handle(texts, (input) => {
			log.push(`messages.texts ${input.offset}+${input.limit}`);
			return window(input);
		}),
		handle(people, () => {
			log.push('users.all');
			return [...users.values()].sort(people.view.compare).map((user) => ({ ...user }));
		}),
		handle(renameUser, (input) => {
			log.push(`rename ${input.id}`);
			if (refuse.has(input.id)) throw new DataError('refused');
			// The server's record can differ from the edit: it trims names.
			const user = { id: input.id, name: input.name.trim() };
			users.set(user.id, user);
			return { ...user };
		}),
		handle(updateDirectory, (input) => {
			users.set(input.id, input);
			return input;
		}),
		handle(updateInbox, (input) => {
			messages.set(input.id, input);
		}),
		handle(removeUser, (input) => {
			log.push(`remove ${input.id}`);
			users.delete(input.id);
		}),
		handle(remove, () => {
			throw new DataError('refused');
		}),
		handle(reassign, (input) => {
			log.push(`reassign ${input.id}`);
			return { ...reassigned(input.id, input.authorId) };
		}),
	]);
	function reassigned(id: string, authorId: string) {
		const message = messages.get(id)!;
		message.authorId = authorId;
		return message;
	}
	const direct = handler.transport(new Request('https://app.test/data'));
	const held: Array<() => void> = [];
	let holding = false;
	const transport: Transport = async (request, signal) => {
		if (holding && request.kind === 'write') await new Promise<void>((done) => held.push(done));
		return direct(request, signal);
	};
	return {
		users,
		log,
		refuse,
		transport,
		/** A change another client made. */
		reassign: (id: string, authorId: string) => void reassigned(id, authorId),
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

type InboxRow = MessageRow & { readonly author?: UserRow };
const authors = (handle: ReadHandle<InboxRow[]>) =>
	handle.getSnapshot().value?.map((row) => row.author?.name);

function chatReplicas(transport: Transport) {
	const owner = createDataOwner({ transport });
	const channels = [new MessageChannel(), new MessageChannel()];
	const replicas = channels.map(({ port1, port2 }) => {
		owner.connect(port1);
		return createReplica(port2, { contracts: [people, inbox, texts, renameUser, updateInbox] });
	});
	return {
		first: replicas[0]!,
		second: replicas[1]!,
		async dispose() {
			await Promise.all(replicas.map((replica) => replica.dispose()));
			for (const { port1, port2 } of channels) {
				owner.disconnect(port1);
				port1.close();
				port2.close();
			}
		},
	};
}

describe('octane/data views with relations', () => {
	it('shows each row with the record its key points at, from one request', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(inbox, { limit: 5 });
		await ready(list);

		expect(list.getSnapshot().value).toEqual([
			{ id: 'm0', authorId: 'u0', text: 'Text 0', sent: 0, author: { id: 'u0', name: 'Ada' } },
			{ id: 'm1', authorId: 'u1', text: 'Text 1', sent: 1, author: { id: 'u1', name: 'Brook' } },
			{ id: 'm2', authorId: 'u0', text: 'Text 2', sent: 2, author: { id: 'u0', name: 'Ada' } },
			// An empty key, and a key whose record the server does not have.
			{ id: 'm3', authorId: null, text: 'Text 3', sent: 3, author: undefined },
			{ id: 'm4', authorId: 'u9', text: 'Text 4', sent: 4, author: undefined },
		]);
		expect(server.log).toEqual(['messages.inbox 0+26']);
	});

	it('shows an edit to a related record in every row that points at it, in the task that made it', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(inbox, undefined);
		const notify = await ready(list);
		const before = list.getSnapshot().value!;
		notify.mockClear();
		server.log.length = 0;

		server.hold();
		const saved = store.write(renameUser, { id: 'u0', name: ' Ada L ' });
		expect(authors(list)).toEqual([' Ada L ', 'Brook', ' Ada L ']);
		// The row that does not point at the user is the row it was.
		expect(list.getSnapshot().value![1]).toBe(before[1]);
		expect(notify).toHaveBeenCalledTimes(1);

		server.release();
		await saved;
		await quiet();
		// The server's record replaces the edit, and the view does not reload for it.
		expect(authors(list)).toEqual(['Ada L', 'Brook', 'Ada L']);
		expect(list.getSnapshot().value![1]).toBe(before[1]);
		expect(server.log).toEqual(['rename u0']);
	});

	it('keeps a row whose related record has a pending edit through a change to another row', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(inbox, undefined);
		await ready(list);

		server.hold();
		void store.write(renameUser, { id: 'u0', name: 'Adah' });
		const pending = list.getSnapshot().value!;
		receive(store, [{ put: User, value: { id: 'u1', name: 'Bo' } }]);
		expect(authors(list)).toEqual(['Adah', 'Bo', 'Adah']);
		expect(list.getSnapshot().value![0]).toBe(pending[0]);
		expect(list.getSnapshot().value![2]).toBe(pending[2]);
	});

	it('rolls a refused edit to a related record back out of the rows', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(inbox, undefined);
		await ready(list);
		const before = list.getSnapshot().value!;

		server.refuse.add('u1');
		const saved = store.write(renameUser, { id: 'u1', name: 'Brooke' });
		expect(authors(list)).toEqual(['Ada', 'Brooke', 'Ada']);
		await expect(saved).rejects.toMatchObject({ code: 'refused' });
		expect(list.getSnapshot().value).toEqual(before);
		// The rows the edit never touched are the rows they were.
		expect(list.getSnapshot().value![0]).toBe(before[0]);
	});

	it('tells a view of a change to a record its rows point at, and of no other', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(inbox, undefined);
		const notify = await ready(list);
		notify.mockClear();
		const before = list.getSnapshot();

		// Cy wrote none of the rows shown.
		receive(store, [{ put: User, value: { id: 'u2', name: 'Cyrus' } }]);
		expect(notify).not.toHaveBeenCalled();
		expect(list.getSnapshot()).toBe(before);

		receive(store, [{ put: User, value: { id: 'u1', name: 'Brooklyn' } }]);
		expect(notify).toHaveBeenCalledTimes(1);
		expect(authors(list)).toEqual(['Ada', 'Brooklyn', 'Ada']);

		receive(store, [{ remove: User, id: 'u0' }]);
		expect(authors(list)).toEqual([undefined, 'Brooklyn', undefined]);
		expect(server.log).toEqual(['messages.inbox 0+24']);
	});

	it.each([
		{ contract: texts, change: renameUser, requests: 1, why: 'shows no users' },
		{ contract: inbox, change: renameUser, requests: 2, why: 'shows the author' },
		{ contract: texts, change: updateInbox, requests: 1, why: 'has no such tag' },
		{ contract: inbox, change: updateInbox, requests: 2, why: 'has the tag' },
		{ contract: texts, change: reassign, requests: 2, why: 'shows the message' },
	])(
		'sends $requests request(s) for $contract.name when $change.name ends during its first load, as it $why',
		async ({ contract, change, requests }) => {
			const transport = vi.fn(chatServer().transport);
			const held = holdOneReply(transport);
			const store = createDataStore({ transport: held.transport });
			held.hold();
			const view = store.read(contract as typeof texts);
			view.subscribe(() => {});
			await held.answered;
			if (change === renameUser) await store.write(renameUser, { id: 'u0', name: 'Ann' });
			else if (change === reassign) await store.write(reassign, { id: 'm0', authorId: 'u1' });
			else await store.write(updateInbox, { id: 'm0', authorId: 'u1', text: 'Hi', sent: 0 });
			held.release();
			await vi.waitFor(() => expect(view.getSnapshot().status).toBe('ready'));
			await quiet();
			expect(transport.mock.calls.filter(([{ kind }]) => kind === 'read')).toHaveLength(requests);
			if (requests === 2)
				expect(view.getSnapshot().value![0]).toMatchObject(
					change === renameUser ? { author: { name: 'Ann' } } : { authorId: 'u1' },
				);
			await store.dispose();
		},
	);

	it('loads a view that failed again after a write to another type', async () => {
		const server = chatServer();
		let down = true;
		const store = createDataStore({
			transport: async (request, signal) =>
				down ? { ok: false, code: 'down' } : server.transport(request, signal),
		});
		const view = store.read(texts);
		view.subscribe(() => {});
		await vi.waitFor(() => expect(view.getSnapshot().status).toBe('error'));
		down = false;
		await store.write(renameUser, { id: 'u0', name: 'Ann' });
		await vi.waitFor(() => expect(view.getSnapshot().status).toBe('ready'));
		await store.dispose();
	});

	it.each(['prefetch', 'refresh'])('keeps a missing author local on %s', async (load) => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(inbox, undefined);
		const other = store.read(inbox, { limit: 5 });
		try {
			await store.prefetch(inbox, { limit: 5 });
			if (load === 'refresh') await list.refresh();
			server.users.delete('u0');
			if (load === 'refresh') await list.refresh();
			else await store.prefetch(inbox, undefined);
			expect(authors(list)).toEqual([undefined, 'Brook', undefined]);
			expect(authors(other)?.[0]).toBe('Ada');
			receive(store, [{ put: User, value: { id: 'u0', name: 'New' } }]);
			expect(authors(list)).toEqual(['New', 'Brook', 'New']);
		} finally {
			await store.dispose();
		}
	});

	it('keeps a missing author through hydration and a bundled inbox update', async () => {
		const server = chatServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(people, undefined);
		server.users.delete('u0');
		server.users.delete('u1');
		await rendering.prefetch(inbox, undefined);
		const edit = holdOneReply(server.transport);
		const client = createDataStore({ transport: edit.transport, seed: rendering.dehydrate() });
		const directory = client.read(people, undefined);
		const list = client.read(inbox, undefined);
		const stop = list.subscribe(() => {});
		try {
			expect(directory.getSnapshot().value?.[0]?.name).toBe('Ada');
			expect.soft(authors(list)).toEqual([undefined, undefined, undefined]);
			edit.hold();
			const update = client.write(updateInbox, {
				id: 'm0',
				authorId: 'u0',
				sent: 0,
				text: 'Edited',
			});
			await edit.answered;
			await client.write(renameUser, { id: 'u1', name: 'Later' });
			edit.release();
			await update;
			await vi.waitFor(() => expect(list.getSnapshot().value?.[0]?.text).toBe('Edited'));
			expect(authors(list)).toEqual([undefined, 'Later', undefined]);
		} finally {
			edit.release();
			stop();
			await Promise.all([rendering.dispose(), client.dispose()]);
		}
	});

	it.each([renameUser, updateDirectory])('keeps a join empty after older $name', async (update) => {
		const server = chatServer();
		const edit = holdOneReply(server.transport);
		const load = holdOneReply(edit.transport);
		const store = createDataStore({ transport: load.transport });
		const list = store.read(inbox, undefined);
		const directory = store.read(people, undefined);
		const stop = directory.subscribe(() => {});
		try {
			await store.prefetch(people, undefined);
			await list.refresh();
			edit.hold();
			const rename = store.write(update, { id: 'u0', name: 'Earlier' });
			await edit.answered;
			server.users.delete('u0');
			load.hold();
			const refresh = list.refresh();
			await load.answered;
			edit.release();
			await rename;
			await vi.waitFor(() =>
				expect(directory.getSnapshot().value).toContainEqual({ id: 'u0', name: 'Earlier' }),
			);
			load.release();
			await refresh;
			expect(authors(list)).toEqual([undefined, 'Brook', undefined]);
			await store.write(update, { id: 'u0', name: 'Later' });
			await vi.waitFor(() => expect(authors(list)).toEqual(['Later', 'Brook', 'Later']));
		} finally {
			stop();
			edit.release();
			load.release();
			await store.dispose();
		}
	});

	it.each([
		[renameUser, 'New'],
		[renameUser, 'Old'],
		[updateDirectory, 'New'],
		[updateDirectory, 'Old'],
	] as const)('keeps later authors after write %# returns $1', async (update, name) => {
		const server = chatServer();
		const edit = holdOneReply(server.transport);
		const store = createDataStore({ transport: edit.transport });
		const directory = store.read(people, undefined);
		const stop = directory.subscribe(() => {});
		const list = store.read(inbox, undefined);
		try {
			await store.prefetch(people, undefined);
			const user = { id: 'u0', name: 'New' };
			// A second change makes the bundled directory reply observable when it lands.
			server.users.set('u2', { id: 'u2', name: 'Cyrus' });
			edit.hold();
			const rename = store.write(update, { ...user, name });
			await edit.answered;
			server.users.delete('u0');
			await store.prefetch(inbox, undefined);
			server.users.set('u0', user);
			await store.prefetch(inbox, { limit: 5 });
			const pending = update === renameUser ? name : user.name;
			expect(authors(list)).toEqual([pending, 'Brook', pending]);
			if (name === user.name) {
				server.users.delete('u0');
				await store.prefetch(inbox, { limit: 1 });
			}
			edit.release();
			await rename;
			if (update === updateDirectory)
				await vi.waitFor(() =>
					expect(directory.getSnapshot().value).toContainEqual({ id: 'u2', name: 'Cyrus' }),
				);
			expect(authors(list)).toEqual(['New', 'Brook', 'New']);
			expect(authors(store.read(inbox, { limit: 5 }))?.[0]).toBe('New');
			if (name === user.name) expect(authors(store.read(inbox, { limit: 1 }))).toEqual([undefined]);
		} finally {
			stop();
			edit.release();
			await store.dispose();
		}
	});

	it.each([
		[renameUser, 'New'],
		[updateDirectory, 'New'],
		[updateDirectory, 'Old'],
	] as const)(
		'shows the author confirmed by a later read after edit %# returned $1',
		async (update, name) => {
			const server = chatServer();
			const edit = holdOneReply(server.transport);
			const load = holdOneReply(edit.transport);
			const store = createDataStore({ transport: load.transport });
			const directory = store.read(people, undefined);
			const stop = directory.subscribe(() => {});
			const stopOther = store.read(inbox, { limit: 5 }).subscribe(() => {});
			const user = { id: 'u0', name: 'New' };
			try {
				await store.prefetch(people, undefined);
				await store.prefetch(inbox, { limit: 5 });
				edit.hold();
				const edited = { ...user, name };
				const rename = store.write(update, edited);
				await edit.answered;
				server.users.delete('u0');
				await store.prefetch(inbox, undefined);
				server.users.set('u0', user);
				load.hold();
				const fresh =
					update === renameUser ? directory.refresh() : store.prefetch(inbox, { limit: 5 });
				await load.answered;
				edit.release();
				await rename;
				await vi.waitFor(() => expect(directory.getSnapshot().value).toContainEqual(user));
				load.release();
				await fresh;
				expect(authors(store.read(inbox, undefined))).toEqual(['New', 'Brook', 'New']);
				expect(authors(store.read(inbox, { limit: 5 }))?.[0]).toBe('New');
			} finally {
				stopOther();
				stop();
				edit.release();
				load.release();
				await store.dispose();
			}
		},
	);

	it('keeps the newer author when a missing join is still loading', async () => {
		const server = chatServer();
		const edit = holdOneReply(server.transport);
		const load = holdOneReply(edit.transport);
		const store = createDataStore({ transport: load.transport });
		const list = store.read(inbox, undefined);
		try {
			await store.prefetch(inbox, undefined);
			edit.hold();
			const rename = store.write(renameUser, { id: 'u0', name: 'Old' });
			await edit.answered;
			server.users.delete('u0');
			load.hold();
			const fresh = list.refresh();
			await load.answered;
			server.users.set('u0', { id: 'u0', name: 'New' });
			await store.prefetch(people, undefined);
			edit.release();
			await rename;
			load.release();
			await fresh;
			expect(authors(list)).toEqual(['New', 'Brook', 'New']);
		} finally {
			edit.release();
			load.release();
			await store.dispose();
		}
	});

	const queued = ['during', 'after', 'replacement', 'batch put', 'batch remove'];
	it.each(queued)('orders queued authors (%s)', async (when) => {
		const batch = when === 'batch put' || when === 'batch remove';
		const server = chatServer();
		const held = holdOneReply(server.transport);
		const roster = read({ name: 'users.list', output: User.list });
		if (when !== 'during') server.users.set('u9', { id: 'u9', name: 'Initial' });
		let deliver!: (value: UserRow) => void;
		const store = createDataStore({
			transport: (request, signal) =>
				request.kind === 'write'
					? server.transport(request, signal)
					: held.transport(request, signal),
			listen: pubSubListener((_, send) => {
				deliver = send;
				return () => {};
			}),
		});
		const first = Promise.withResolvers<void>();
		const second = Promise.withResolvers<void>();
		const installed = Promise.withResolvers<void>();
		const applied = Promise.withResolvers<void>();
		const updates = feed({
			name: 'users',
			covers: [],
			event: {
				'~standard': {
					...User.one['~standard'],
					async validate(value) {
						await ((value as UserRow).name === 'First' ? first : second).promise;
						return User.one['~standard'].validate(value);
					},
				},
			},
			changes(value) {
				if (value.name === 'First') installed.resolve();
				else applied.resolve();
				if (when === 'replacement') return { read: roster, input: undefined, value: [value] };
				if (batch)
					return [
						{ put: User, value: { ...value, name: 'First' } },
						when === 'batch remove' ? { remove: User, id: value.id } : { put: User, value },
					];
				return { put: User, value };
			},
		});
		const list = store.read(inbox, { limit: 5 });
		const users = store.read({ ...people, keep: Infinity });
		const plain = when === 'replacement' ? store.read(roster, undefined) : undefined;
		if (when === 'during') await users.refresh();
		await list.refresh();
		const stop = listen(store, updates).subscribe(() => {});
		try {
			server.hold();
			const denied = store.write(remove, { id: 'm4' });
			if (!batch) deliver({ id: 'u9', name: 'First' });
			deliver({ id: 'u9', name: 'Second' });
			server.reassign('m4', 'u8');
			held.hold();
			const pending = list.refresh();
			await held.answered;
			const name = () => users.getSnapshot().value?.find((user) => user.id === 'u9')?.name;
			if (when === 'during') {
				first.resolve();
				await installed.promise;
				expect(name()).toBe('First');
			}
			held.release();
			await pending;
			receive(store, [
				{ put: Message, value: { id: 'm4', authorId: 'u9', text: 'Text 4', sent: 4 } },
			]);
			first.resolve();
			second.resolve();
			await applied.promise;
			server.release();
			await expect(denied).rejects.toMatchObject({ code: 'refused' });
			if (when === 'during') expect(name()).toBe('Second');
			if (plain) expect(plain.getSnapshot().value?.[0]?.name).toBe('Second');
			expect(authors(list)?.[4]).toBe(when === 'batch remove' ? undefined : 'Second');
		} finally {
			held.release();
			server.release();
			stop();
			await store.dispose();
		}
	});

	const frames = [
		'put',
		'missing',
		'restored',
		'replacement',
		'reassigned',
		'hidden',
		'cached',
		'removed',
	];
	it.each(frames)('orders %s frames', async (action) => {
		const server = chatServer();
		const reassigned = action === 'reassigned';
		const replacement = action === 'replacement' || reassigned;
		if (reassigned) server.reassign('m4', 'u8');
		const held = holdOneReply(server.transport);
		const validating = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const applied = Promise.withResolvers<void>();
		const roster = read({ name: 'users.list', output: User.list });
		const updates = feed({
			name: 'users',
			covers: [],
			event: {
				'~standard': {
					...User.one['~standard'],
					async validate(raw: unknown) {
						validating.resolve();
						await release.promise;
						return User.one['~standard'].validate(raw);
					},
				},
			},
			changes(value) {
				applied.resolve();
				if (replacement) return { read: roster, input: undefined, value: [value] };
				return { put: User, value };
			},
		});
		const store = createDataStore({
			transport: held.transport,
			async *listen(_, signal) {
				yield { event: { id: action === 'put' ? 'u0' : 'u9', name: 'Old' } };
				if (!signal.aborted) await new Promise((done) => signal.addEventListener('abort', done));
			},
		});
		if (replacement || action === 'restored') store.read(roster, undefined);
		if (action === 'restored')
			receive(store, [{ read: roster, input: undefined, value: [{ id: 'u9', name: 'Initial' }] }]);
		if (action === 'cached') await store.prefetch({ ...people, keep: Infinity }, undefined);
		if (action === 'hidden' || action === 'removed')
			server.users.set('u9', { id: 'u9', name: 'First' });
		const list = store.read(
			reassigned ? { ...inbox, fresh: Infinity } : inbox,
			action === 'put' ? undefined : { limit: 5 },
		);
		await list.refresh();
		if (!reassigned && action !== 'put' && action !== 'removed')
			await store.read(inbox, { limit: 6 }).refresh();
		const unsubscribe = reassigned ? list.subscribe(() => {}) : undefined;
		const stop = listen(store, updates).subscribe(() => {});
		try {
			await validating.promise;
			if (action === 'removed') {
				held.hold();
				const denied = store.write(remove, { id: 'm4' });
				await held.answered;
				await store.write(removeUser, { id: 'u9' });
				release.resolve();
				await applied.promise;
				held.release();
				await expect(denied).rejects.toMatchObject({ code: 'refused' });
				expect(authors(list)?.[4]).toBeUndefined();
				receive(store, [{ put: User, value: { id: 'u9', name: 'Later' } }]);
				expect(authors(list)?.[4]).toBe('Later');
				return;
			}
			if (action !== 'put') {
				const missing = action === 'missing' || action === 'hidden';
				if (action === 'hidden') server.users.delete('u9');
				await list.refresh();
				server.hold();
				const denied = store.write(remove, { id: 'm4' });
				if (reassigned) {
					server.log.length = 0;
					server.reassign('m4', 'u9');
					server.users.set('u9', { id: 'u9', name: 'New' });
					receive(store, [
						{ put: Message, value: { id: 'm4', authorId: 'u9', text: 'Text 4', sent: 4 } },
					]);
				}
				if (!missing) receive(store, [{ put: User, value: { id: 'u9', name: 'New' } }]);
				release.resolve();
				await applied.promise;
				server.release();
				await expect(denied).rejects.toMatchObject({ code: 'refused' });
				expect(authors(list)?.[4]).toBe(missing ? undefined : 'New');
				if (reassigned) await vi.waitFor(() => expect(server.log).toEqual(['messages.inbox 0+26']));
				return;
			}
			server.users.delete('u0');
			held.hold();
			const refresh = list.refresh();
			await held.answered;
			release.resolve();
			await applied.promise;
			held.release();
			await refresh;
			expect(authors(list)).toEqual([undefined, 'Brook', undefined]);
			receive(store, [{ put: User, value: { id: 'u0', name: 'Later' } }]);
			expect(authors(list)).toEqual(['Later', 'Brook', 'Later']);
		} finally {
			release.resolve();
			held.release();
			stop();
			unsubscribe?.();
			await store.dispose();
		}
	});

	it.each([
		['put', 'after'],
		['read', 'after'],
		['put', 'before'],
		['read', 'before'],
		['put', 'in transit'],
		['put', 'undated'],
		['read', 'undated'],
	] as const)('orders %s from an older owner (%s)', async (kind, timing) => {
		const delayed = timing === 'before' || (timing === 'undated' && kind === 'put');
		const server = chatServer();
		const held = holdOneReply(server.transport);
		const roster = read({ name: 'users.list', output: User.list });
		const applied = Promise.withResolvers<void>();
		const updates = feed({
			name: 'authors.changed',
			event: User.one,
			covers: [],
			changes(value) {
				applied.resolve();
				if (kind === 'read') return { read: roster, input: undefined, value: [value] };
				return { put: User, value };
			},
		});
		const contracts = [inbox, people, texts, roster, remove, updates];
		const owner = createDataOwner({
			transport: held.transport,
			contracts,
			async *listen(_, signal) {
				yield { event: { id: 'u1', name: 'Bea' } };
				if (!signal.aborted) await new Promise((done) => signal.addEventListener('abort', done));
			},
		});
		const { port1, port2 } = new MessageChannel();
		const post = port1.postMessage.bind(port1);
		port1.postMessage = (message) => {
			const data = typeof message === 'string' ? JSON.parse(message) : message;
			// A legacy owner can see the frame while its reply is still in transit,
			// then finish validating the frame after the replica adopts the reply.
			if (timing === 'in transit' && data.t === 'reply') data.at = 1;
			if (data.t === 'frame') {
				delete data.through;
				delete data.ordinal;
				delete data.feedAt;
				if (timing === 'before') data.receivedAt = 1;
				if (timing === 'in transit') data.receivedAt = 2;
				if (timing === 'undated') delete data.receivedAt;
			}
			post(data);
		};
		owner.connect(port1);
		const store = createReplica(port2, { contracts });
		const list = store.read({ ...inbox, fresh: Infinity }, undefined);
		const users = store.read({ ...people, keep: Infinity }, undefined);
		if (!delayed) await store.prefetch(people, undefined);
		if (delayed || kind === 'read') server.users.delete('u1');
		await list.refresh();
		if (kind === 'read') store.read(roster, undefined);
		if (timing === 'after' && kind === 'read') {
			receive(store, [{ put: User, value: { id: 'u1', name: 'Restored' } }]);
			// An unrelated request in flight makes the feed retain its arrival order.
			held.hold();
			void store.prefetch(texts, undefined);
			await held.answered;
		}
		const unsubscribe = list.subscribe(() => {});
		server.hold();
		const denied = store.write(remove, { id: 'm1' });
		if (delayed && kind === 'read') {
			receive(store, [{ put: User, value: { id: 'u1', name: 'Restored' } }]);
			await list.refresh();
		}
		if (timing === 'undated') {
			server.log.length = 0;
			if (kind === 'read') server.users.set('u1', { id: 'u1', name: 'Bea' });
		}
		const stop = listen(store, updates).subscribe(() => {});
		try {
			await applied.promise;
			server.release();
			await expect(denied).rejects.toMatchObject({ code: 'refused' });
			const expected = delayed ? undefined : 'Bea';
			expect(users.getSnapshot().value?.find((user) => user.id === 'u1')?.name).toBe(expected);
			if (timing === 'undated') {
				await vi.waitFor(() => {
					expect(server.log).toEqual(['messages.inbox 0+24']);
					expect(authors(list)?.[1]).toBe(expected);
				});
			} else expect(authors(list)?.[1]).toBe(expected);
		} finally {
			held.release();
			server.release();
			stop();
			unsubscribe();
			await store.dispose();
			owner.disconnect(port1);
			port1.close();
			port2.close();
		}
	});

	it.each(['people', 'inbox'])(
		'orders an empty join by the shared request (%s first)',
		async (first) => {
			const server = chatServer();
			const old = holdOneReply(server.transport);
			const fresh = holdOneReply(old.transport);
			const { first: other, second: peer, dispose } = chatReplicas(fresh.transport);
			const list = peer.read(inbox, undefined);
			try {
				old.hold();
				const earlier = other.read(people, undefined).refresh();
				await old.answered;
				server.users.delete('u0');
				fresh.hold();
				const refresh = list.refresh();
				await fresh.answered;
				const joined = peer.prefetch(people, undefined);
				await peer.read(texts, undefined).refresh();
				if (first === 'people') {
					old.release();
					await joined;
				}
				fresh.release();
				await refresh;
				expect(authors(list)).toEqual([undefined, 'Brook', undefined]);
				old.release();
				await Promise.all([earlier, joined]);
				expect(authors(list)).toEqual([undefined, 'Brook', undefined]);
				server.users.set('u0', { id: 'u0', name: 'Later' });
				await peer.read(people, undefined).refresh();
				expect(authors(list)).toEqual(['Later', 'Brook', 'Later']);
			} finally {
				old.release();
				fresh.release();
				await dispose();
			}
		},
	);

	it.each(['Ada', 'New'])('keeps %s after joining an older directory request', async (name) => {
		const server = chatServer();
		const old = holdOneReply(server.transport);
		const load = holdOneReply(old.transport);
		const { first, second, dispose } = chatReplicas(load.transport);
		const list = second.read(inbox, undefined);
		try {
			old.hold();
			const earlier = first.prefetch(people, undefined);
			await old.answered;
			server.users.delete('u0');
			await second.prefetch(inbox, undefined);
			server.users.set('u0', { id: 'u0', name });
			load.hold();
			const fresh = second.prefetch(inbox, { limit: 5 });
			await load.answered;
			if (name === 'Ada') {
				load.release();
				await fresh;
				expect(authors(list)).toEqual([name, 'Brook', name]);
			}
			const joined = second.prefetch(people, undefined);
			await second.prefetch(texts, undefined);
			old.release();
			await Promise.all([earlier, joined]);
			load.release();
			await fresh;
			expect(authors(list)).toEqual([name, 'Brook', name]);
			expect(authors(second.read(inbox, { limit: 5 }))?.[0]).toBe(name);
		} finally {
			load.release();
			old.release();
			await dispose();
		}
	});

	it.each(['Ada', undefined])('keeps a published author over %s in an older inbox', async (was) => {
		const profile = read({
			name: 'users.profile',
			output: schema<UserRow>(isUser),
			entities: (user) => User.from(user),
		});
		const server = chatServer();
		const held = holdOneReply(server.transport);
		const { first, second, dispose } = chatReplicas(held.transport);
		const list = second.read(inbox, undefined);
		const stop = list.subscribe(() => {});
		try {
			await second.prefetch(inbox, undefined);
			await second.prefetch(people, undefined);
			if (!was) server.users.delete('u0');
			held.hold();
			const earlier = first.read(inbox, undefined).refresh();
			await held.answered;
			await quiet();
			server.users.set('u0', { id: 'u0', name: 'New' });
			await second.publish(profile, undefined, { id: 'u0', name: 'New' });
			held.release();
			await earlier;
			await quiet();
			expect(authors(list)).toEqual(['New', 'Brook', 'New']);
			// The reply to a later write carries the inbox, without the author.
			server.users.delete('u0');
			await second.write(updateInbox, { id: 'm1', authorId: 'u1', text: 'Text 1', sent: 1 });
			await quiet();
			expect(authors(list)).toEqual([undefined, 'Brook', undefined]);
		} finally {
			held.release();
			stop();
			await dispose();
		}
	});

	it('shows a later edit even when its writer joins the shared inbox request last', async () => {
		const server = chatServer();
		server.users.delete('u0');
		const load = holdOneReply(server.transport);
		const edit = holdOneReply(load.transport);
		const { first, second, dispose } = chatReplicas(edit.transport);
		try {
			load.hold();
			const earlier = first.prefetch(inbox, undefined);
			await load.answered;
			edit.hold();
			const rename = second.write(renameUser, { id: 'u0', name: 'Later' });
			await edit.answered;
			const joined = second.prefetch(inbox, undefined);
			// Ensure the owner has received the joined request before releasing the inbox.
			await second.prefetch(texts, undefined);
			load.release();
			await Promise.all([earlier, joined]);
			edit.release();
			await rename;
			for (const replica of [second, first])
				await vi.waitFor(() =>
					expect(authors(replica.read(inbox, undefined))).toEqual(['Later', 'Brook', 'Later']),
				);
		} finally {
			load.release();
			edit.release();
			await dispose();
		}
	});

	it('loads the rows again when their author changed while a rename was out', async () => {
		const server = chatServer();
		const reply = Promise.withResolvers<void>();
		const store = createDataStore({
			transport: async (request, signal) => {
				const answer = await server.transport(request, signal);
				if (request.kind === 'write') await reply.promise;
				return answer;
			},
		});
		const handle = store.read(inbox);
		await ready(handle);
		server.log.length = 0;
		const saved = store.write(renameUser, { id: 'u0', name: 'Mine' });
		await vi.waitFor(() => expect(server.log).toEqual(['rename u0']));
		const theirs = { id: 'u0', name: 'Theirs' };
		server.users.set('u0', theirs);
		receive(store, [{ put: User, value: { ...theirs } }]);
		reply.resolve();
		await saved;
		await quiet();
		expect(authors(handle)).toEqual(['Theirs', 'Brook', 'Theirs']);
		expect(server.log).toEqual(['rename u0', 'messages.inbox 0+24']);
	});

	it('loads the rows pointing at a record again after an event from before a write to it', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read({ ...inbox, fresh: Infinity }, undefined);
		await ready(list);
		const before = { ...server.users.get('u0')! };
		await store.write(renameUser, { id: 'u0', name: 'Ada L' });
		receive(store, [{ put: User, value: before }]);
		expect(authors(list)).toEqual(['Ada', 'Brook', 'Ada']);
		await vi.waitFor(() => expect(authors(list)).toEqual(['Ada L', 'Brook', 'Ada L']), {
			timeout: 5000,
		});
	});

	it('shows the author that somebody else put back while the write that changed it was out', async () => {
		const server = chatServer();
		const { transport, hold, answered, release } = holdOneReply(server.transport);
		const store = createDataStore({ transport });
		const list = store.read({ ...inbox, fresh: Infinity }, undefined);
		await ready(list);
		const shown: unknown[] = [];
		list.subscribe(() => shown.push(authors(list)));
		hold();
		const mine = store.write(reassign, { id: 'm0', authorId: 'u1' });
		await answered;
		server.reassign('m0', 'u0');
		const theirs = { id: 'm0', authorId: 'u0', text: 'Text 0', sent: 0 };
		receive(store, [{ put: Message, value: theirs }]);
		release();
		await mine;
		expect(authors(list)).toEqual(['Brook', 'Brook', 'Ada']);
		await vi.waitFor(() => expect(authors(list)).toEqual(['Ada', 'Brook', 'Ada']), {
			timeout: 5000,
		});
		for (const step of shown)
			expect([
				['Brook', 'Brook', 'Ada'],
				['Ada', 'Brook', 'Ada'],
			]).toContainEqual(step);
	});

	it('shows a record that arrives for a key that pointed at none', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(inbox, { offset: 2 });
		await ready(list);
		expect(authors(list)).toEqual(['Ada', undefined, undefined]);

		receive(store, [{ put: User, value: { id: 'u9', name: 'Ines' } }]);
		expect(authors(list)).toEqual(['Ada', undefined, 'Ines']);
	});

	it.each(['original', 'reassigned'])(
		'keeps a feed update for the %s author when a delete is refused',
		async (author) => {
			const server = chatServer();
			const store = createDataStore({ transport: server.transport });
			const list = store.read(inbox, { limit: 5 });
			await list.refresh();
			const id = author === 'original' ? 'm4' : 'm0';
			let changed;
			if (author === 'reassigned') {
				receive(store, [{ remove: Message, id: 'm4' }]);
				changed = store.write(reassign, { id, authorId: 'u9' });
			}
			const denied = store.write(remove, { id });
			expect(list.getSnapshot().value?.some((row) => row.id === id)).toBe(false);
			receive(store, [{ put: User, value: { id: 'u9', name: 'Ines' } }]);
			await changed;
			await expect(denied).rejects.toMatchObject({ code: 'refused' });
			expect(list.getSnapshot().value?.find((row) => row.id === id)?.author?.name).toBe('Ines');
			await store.read(people, undefined).refresh();
			expect(list.getSnapshot().value?.find((row) => row.id === id)?.author).toBeUndefined();
		},
	);

	it.each(['deleted', 'omitted'])(
		'does not restore an author %s while its message was hidden',
		async (state) => {
			const held = holdOneReply(chatServer().transport);
			const store = createDataStore({ transport: held.transport });
			const list = store.read(inbox, { limit: 5 });
			await list.refresh();
			held.hold();
			const denied = store.write(remove, { id: 'm4' });
			await held.answered;
			receive(store, [{ put: User, value: { id: 'u9', name: 'Ines' } }]);
			if (state === 'deleted') await store.write(removeUser, { id: 'u9' });
			else await store.prefetch(people, undefined);
			held.release();
			await expect(denied).rejects.toMatchObject({ code: 'refused' });
			expect(authors(list)?.[4]).toBeUndefined();
		},
	);

	it.each(['present', 'omitted'])(
		'accepts a prefetch with an author %s when a refreshed join was empty',
		async (author) => {
			const server = chatServer();
			const held = holdOneReply(server.transport);
			const store = createDataStore({ transport: held.transport });
			const list = store.read(inbox, undefined);
			await store.prefetch({ ...people, keep: Infinity }, undefined);
			if (author === 'present') server.users.set('u1', { id: 'u1', name: 'Brooklyn' });
			else server.users.delete('u1');
			server.users.set('u2', { id: 'u2', name: 'Cyrus' });
			held.hold();
			const load = store.prefetch(people, { limit: 9 });
			await held.answered;
			server.users.delete('u1');
			await list.refresh();
			server.hold();
			const changed = store.write(reassign, { id: 'm2', authorId: 'u2' });
			const denied = Promise.allSettled([
				store.write(remove, { id: 'm2' }),
				store.write(remove, { id: 'm1' }),
			]);
			held.release();
			await load;
			server.release();
			await changed;
			await denied;
			expect(authors(list)).toEqual(['Ada', undefined, 'Cyrus']);
			const users = store.read(people, { limit: 9 }).getSnapshot().value;
			expect(users?.find((user) => user.id === 'u1')?.name).toBe(
				author === 'present' ? 'Brooklyn' : undefined,
			);
		},
	);

	it('follows a row whose key an edit points at another record', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(inbox, undefined);
		const notify = await ready(list);

		server.hold();
		const saved = store.write(reassign, { id: 'm0', authorId: 'u1' });
		expect(authors(list)).toEqual(['Brook', 'Brook', 'Ada']);
		server.release();
		await saved;
		await quiet();
		expect(authors(list)).toEqual(['Brook', 'Brook', 'Ada']);

		// The row now changes with the record it points at.
		notify.mockClear();
		receive(store, [{ put: User, value: { id: 'u1', name: 'Bo' } }]);
		expect(authors(list)).toEqual(['Bo', 'Bo', 'Ada']);
		expect(notify).toHaveBeenCalledTimes(1);
	});

	it('loads the record an edit points a row at, once the server has the edit', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(inbox, undefined);
		await ready(list);
		server.log.length = 0;

		// No row pointed at Cy, so the store holds no record of him.
		server.hold();
		const saved = store.write(reassign, { id: 'm2', authorId: 'u2' });
		expect(authors(list)).toEqual(['Ada', 'Brook', undefined]);
		await quiet();
		// The server's rows still point at Ada: asking now would bring nothing new.
		expect(server.log).toEqual([]);

		server.release();
		await saved;
		await vi.waitFor(() => expect(authors(list)).toEqual(['Ada', 'Brook', 'Cy']));
		await quiet();
		expect(server.log).toEqual(['reassign m2', 'messages.inbox 0+24']);

		// The record is the store's now: a change to it shows with no request.
		receive(store, [{ put: User, value: { id: 'u2', name: 'Cyrus' } }]);
		expect(authors(list)).toEqual(['Ada', 'Brook', 'Cyrus']);
		expect(server.log).toHaveLength(2);
	});

	it('loads the record an event points a row at, and asks once for one the server lacks', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		// Two windows over the same rows, the last of which points at a user the server lacks.
		const list = store.read(inbox, { limit: 5 });
		const top = store.read(inbox, undefined);
		await ready(list);
		await ready(top);
		await quiet();
		expect(server.log).toEqual(['messages.inbox 0+26', 'messages.inbox 0+24']);

		// A change to that row's own fields is no reason to ask again.
		receive(store, [
			{ put: Message, value: { id: 'm4', authorId: 'u9', text: 'Edited', sent: 4 } },
		]);
		await quiet();
		expect(list.getSnapshot().value![4]).toMatchObject({ text: 'Edited', author: undefined });
		expect(server.log).toHaveLength(2);

		// Another client hands the first message to Cy, whom neither window was given.
		server.log.length = 0;
		server.reassign('m0', 'u2');
		receive(store, [
			{ put: Message, value: { id: 'm0', authorId: 'u2', text: 'Text 0', sent: 0 } },
		]);
		await vi.waitFor(() => expect(authors(top)).toEqual(['Cy', 'Brook', 'Ada']));
		await quiet();
		expect(authors(list)).toEqual(['Cy', 'Brook', 'Ada', undefined, undefined]);
		expect(server.log.sort()).toEqual(['messages.inbox 0+24', 'messages.inbox 0+26']);
	});

	it('keeps the rows a change moves, and reloads for a tag that names a related entity', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(inbox, undefined);
		await ready(list);
		const [, second, third] = list.getSnapshot().value!;

		// The first message is sent again, last: the others move up.
		receive(store, [
			{ put: Message, value: { id: 'm0', authorId: 'u0', text: 'Text 0', sent: 9 } },
		]);
		const moved = list.getSnapshot().value!;
		expect(moved.map((row) => row.id)).toEqual(['m1', 'm2', 'm3']);
		expect(moved[0]).toBe(second);
		expect(moved[1]).toBe(third);

		// A change to a row's own record shows, and leaves its related record the object it was.
		receive(store, [
			{ put: Message, value: { id: 'm1', authorId: 'u1', text: 'Edited', sent: 1 } },
		]);
		const edited = list.getSnapshot().value!;
		expect(edited[0]).toMatchObject({ text: 'Edited', author: { name: 'Brook' } });
		expect(edited[0]!.author).toBe(second!.author);
		expect(edited[1]).toBe(third);

		server.log.length = 0;
		store.invalidate(['user']);
		await vi.waitFor(() => expect(server.log).toEqual(['messages.inbox 0+24']));
	});

	it('shares its records with plain views of both entities', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const plain = store.read(texts, undefined);
		const list = store.read(inbox, undefined);
		const users = store.read(people, undefined);
		// The joined view loads last, so the records the plain view shows are the ones it brought.
		await ready(plain);
		await ready(users);
		await ready(list);

		// A plain view's rows are the records alone.
		expect(plain.getSnapshot().value![0]).toEqual({
			id: 'm0',
			authorId: 'u0',
			text: 'Text 0',
			sent: 0,
		});
		void store.write(renameUser, { id: 'u0', name: 'Zed' });
		expect(authors(list)).toEqual(['Zed', 'Brook', 'Zed']);
		expect(users.getSnapshot().value!.map((user) => user.name)).toEqual(['Brook', 'Cy', 'Zed']);
	});

	it('keeps a removed related record out of rows whose refresh started before the removal', async () => {
		const server = chatServer();
		const older = holdOneReply(server.transport);
		const store = createDataStore({ transport: older.transport });
		const list = store.read(inbox, undefined);
		await ready(list);
		expect(authors(list)).toEqual(['Ada', 'Brook', 'Ada']);
		older.hold();
		const refresh = list.refresh();
		await older.answered;

		await store.write(removeUser, { id: 'u0' });
		older.release();
		await refresh;
		await quiet();
		expect(authors(list)).toEqual([undefined, 'Brook', undefined]);
	});

	it('keeps a related record after the last view of its own entity is dropped', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(inbox, undefined);
		await ready(list);
		const users = store.read(people, undefined);
		const stop = users.subscribe(() => {});
		await vi.waitFor(() => expect(users.getSnapshot().status).toBe('ready'));
		stop();
		// Past the users view's `keep`.
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(users.getSnapshot().status).toBe('pending');

		// A rename still finds the record: the edit shows, which it cannot without one.
		void store.write(renameUser, { id: 'u1', name: 'Bea' });
		expect(authors(list)).toEqual(['Ada', 'Bea', 'Ada']);
	});

	it('keeps the record a pending edit points a row at after the view that loaded it is dropped', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(inbox, undefined);
		await ready(list);
		// Cy is held only because the users view loaded him.
		const users = store.read(people, undefined);
		const stop = users.subscribe(() => {});
		await vi.waitFor(() => expect(users.getSnapshot().status).toBe('ready'));

		server.hold();
		void store.write(reassign, { id: 'm2', authorId: 'u2' });
		expect(authors(list)).toEqual(['Ada', 'Brook', 'Cy']);
		stop();
		// Past the users view's `keep`.
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(users.getSnapshot().status).toBe('pending');

		receive(store, [{ put: User, value: { id: 'u1', name: 'Bo' } }]);
		expect(authors(list)).toEqual(['Ada', 'Bo', 'Cy']);
	});

	it('takes a record that arrives for a row below the window, and shows it when the row moves up', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(inbox, undefined);
		await ready(list);
		server.log.length = 0;

		// The fifth message points at a user the server lacked; it is held, below the three shown.
		receive(store, [{ put: User, value: { id: 'u9', name: 'Ines' } }]);
		receive(store, [
			{ remove: Message, id: 'm0' },
			{ remove: Message, id: 'm1' },
		]);
		expect(list.getSnapshot().value!.map((row) => row.id)).toEqual(['m2', 'm3', 'm4']);
		expect(authors(list)).toEqual(['Ada', undefined, 'Ines']);
		await quiet();
		expect(server.log).toEqual([]);
	});

	it.each(['live', 'startup'])(
		'keeps a missing author and a renamed one when an older users view arrives (%s)',
		async (source) => {
			const server = chatServer();
			const rendering = createDataStore({ transport: server.transport });
			await rendering.prefetch(people, undefined);
			const chunk = rendering.dehydrateReads([rendering.read(people)]);
			await rendering.retire();
			server.users.delete('u0');
			server.users.set('u1', { id: 'u1', name: 'Brooke' });
			const initial = createDataStore({ transport: server.transport });
			await initial.prefetch(inbox, undefined);
			const client =
				source === 'live'
					? initial
					: createDataStore({ transport: server.transport, seed: initial.dehydrate() });
			try {
				const users = client.read(people);
				const list = client.read(inbox);
				// A seed must protect missing joins even before its first snapshot.
				client.seedReceiver([users])(chunk);
				expect(authors(list)).toEqual([undefined, 'Brooke', undefined]);
				expect(users.getSnapshot().value?.map((user) => user.name)).toEqual(['Brooke', 'Cy']);
			} finally {
				await client.retire();
				if (client !== initial) await initial.retire();
			}
		},
	);

	it('accepts a streamed author after the last message pointing to them leaves', async () => {
		vi.useFakeTimers();
		const server = chatServer();
		const rendering = createDataStore({ transport: server.transport });
		const client = createDataStore({ transport: server.transport });
		try {
			await rendering.prefetch(people, undefined);
			const chunk = rendering.dehydrateReads([rendering.read(people)]);
			await client.prefetch(inbox, undefined);
			await client.prefetch(people, undefined);
			receive(client, [{ remove: Message, id: 'm1' }]);
			vi.advanceTimersByTime(20);
			const users = client.read(people);
			client.seedReceiver([users])(chunk);
			expect(users.getSnapshot().value?.map(({ name }) => name)).toEqual(['Ada', 'Brook', 'Cy']);
		} finally {
			await client.retire();
			await rendering.retire();
			vi.useRealTimers();
		}
	});

	it('keeps a missing author when a refused deletion hid the message during seeding', async () => {
		const server = chatServer();
		const rendering = createDataStore({ transport: server.transport });
		const client = createDataStore({
			transport: async (request, signal) =>
				request.kind === 'write'
					? { ok: false, code: 'refused' }
					: server.transport(request, signal),
		});
		const remove = write({ name: 'messages.remove', input: removeUser.input, removes: Message });
		try {
			await rendering.prefetch(people, undefined);
			server.users.delete('u1');
			await client.prefetch(inbox, undefined);
			const list = client.read(inbox);
			const deletion = client.write(remove, { id: 'm1' });
			expect(authors(list)).toEqual(['Ada', 'Ada', undefined]);
			client.seedReceiver([client.read(people)])(
				rendering.dehydrateReads([rendering.read(people)]),
			);
			await expect(deletion).rejects.toMatchObject({ code: 'refused' });
			expect(authors(list)).toEqual(['Ada', undefined, 'Ada']);
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it('keeps the related records of a seeded view nothing has read yet', async () => {
		const server = chatServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(inbox, undefined);
		await rendering.prefetch(people, undefined);
		const client = createDataStore({ transport: server.transport, seed: rendering.dehydrate() });
		// Asked for, and so seeded, but not yet read.
		const list = client.read(inbox, undefined);
		const stop = client.read(people, undefined).subscribe(() => {});
		stop();
		// Past the users view's `keep`: its records go, except those the seeded rows point at.
		await new Promise((resolve) => setTimeout(resolve, 60));

		expect(authors(list)).toEqual(['Ada', 'Brook', 'Ada']);
	});

	it('keeps a missing author out of a live inbox when opening a seeded directory', async () => {
		const server = chatServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(people, undefined);
		const client = createDataStore({ transport: server.transport, seed: rendering.dehydrate() });
		server.users.delete('u0');
		await client.prefetch(inbox, undefined);
		const list = client.read(inbox);
		expect(authors(list)).toEqual([undefined, 'Brook', undefined]);

		await client.prefetch(people, undefined);
		await client.prefetch(texts, undefined);
		expect(authors(list)).toEqual([undefined, 'Brook', undefined]);
		await client.retire();
		await rendering.retire();
	});

	it('hydrates from a server render with its related records and no request', async () => {
		const server = chatServer();
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(inbox, undefined);
		const seed = rendering.dehydrate();
		server.log.length = 0;

		const client = createDataStore({ transport: server.transport, seed });
		const list = client.read(inbox, undefined);
		expect(list.getSnapshot().status).toBe('ready');
		expect(authors(list)).toEqual(['Ada', 'Brook', 'Ada']);
		// The related records are the store's own, so an edit to one shows.
		void client.write(renameUser, { id: 'u0', name: 'Adah' });
		expect(authors(list)).toEqual(['Adah', 'Brook', 'Adah']);
		await quiet();
		expect(server.log).toEqual(['rename u0']);
	});

	it('restores from persistent storage with its related records', async () => {
		const storage = memoryStorage();
		const persist = {
			storage,
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
		};
		const server = chatServer();
		const first = createDataStore({ transport: server.transport, persist });
		await ready(first.read(inbox, undefined));
		// Ending the session saves what is waiting for quiet.
		await first.dispose();

		const offline = createDataStore({ transport: () => new Promise(() => {}), persist });
		const list = offline.read(inbox, undefined);
		await ready(list);
		expect(authors(list)).toEqual(['Ada', 'Brook', 'Ada']);
	});

	it('does not restore an older inbox after a live load still uses a streamed author', async () => {
		const persist = {
			storage: memoryStorage(),
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
		};
		const server = chatServer();
		const list = { ...inbox, fresh: Infinity, keep: 20 };
		const before = createDataStore({ transport: server.transport, persist });
		await before.prefetch(list, undefined);
		await before.dispose();

		const rendering = createDataStore({ transport: server.transport });
		const client = createDataStore({ transport: server.transport, persist });
		try {
			await rendering.prefetch(inbox, undefined);
			rendering.invalidate(['message']);
			const handle = client.read(list);
			client.seedReceiver([handle])(rendering.dehydrateReads([rendering.read(inbox)]));
			expect(handle.getSnapshot().stale).toBe(true);
			server.reassign('m0', 'u1');
			server.users.delete('u0');
			await client.prefetch(list, undefined);
			expect(handle.getSnapshot().value?.[0]?.authorId).toBe('u1');
			await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('pending'));
			await client.prefetch(list, undefined);
			expect(client.read(list).getSnapshot().value?.[0]?.authorId).toBe('u1');
		} finally {
			await client.retire();
			await rendering.retire();
		}
	});

	it.each(['initial', 'edited'])(
		'does not save a streamed author through an empty join (%s)',
		async (state) => {
			const persist = {
				storage: memoryStorage(),
				partition: 'ada',
				key: 'a session secret of at least sixteen bytes',
			};
			const server = chatServer();
			const rendering = createDataStore({ transport: server.transport });
			const transient = { ...people, persist: false, keep: Infinity };
			let client = createDataStore({ transport: server.transport, persist });
			try {
				await rendering.prefetch(transient, undefined);
				client.seedReceiver([client.read(transient)])(
					rendering.dehydrateReads([rendering.read(transient)]),
				);
				if (state === 'edited') {
					const list = read({
						name: 'users.list',
						output: schema<UserRow[]>(Array.isArray),
						entities: (users) => User.from(users),
						persist: false,
					});
					await rendering.publish(list, undefined, [...server.users.values()]);
					client.seedReceiver([client.read(list)])(
						rendering.dehydrateReads([rendering.read(list)]),
					);
					receive(client, [{ put: User, value: { id: 'u1', name: 'Updated' } }]);
					expect(client.read(list).getSnapshot().value?.[1]?.name).toBe('Updated');
				}
				server.users.delete('u0');
				await client.prefetch(inbox, undefined);
				await client.dispose();
				client = createDataStore({ transport: server.transport, persist });
				await client.prefetch({ ...inbox, fresh: Infinity }, undefined);
				expect(authors(client.read(inbox))).toEqual([undefined, 'Brook', undefined]);
			} finally {
				await client.retire();
				await rendering.retire();
			}
		},
	);

	it('saves a change to a related record with the view, for the next session', async () => {
		const storage = memoryStorage();
		const saved = Promise.withResolvers<void>();
		const persist = {
			storage: {
				...storage,
				commit: (...args: Parameters<PersistentStorage['commit']>) =>
					storage.commit(...args).then(saved.resolve),
			},
			partition: 'ada',
			key: 'a session secret of at least sixteen bytes',
		};
		const server = chatServer();
		const first = createDataStore({ transport: server.transport, persist });
		await ready(first.read(inbox, undefined));
		// The view is saved before its related record changes, so the change must save it again.
		await saved.promise;
		receive(first, [{ put: User, value: { id: 'u0', name: 'Adah' } }]);
		await first.dispose();

		const offline = createDataStore({ transport: () => new Promise(() => {}), persist });
		const list = offline.read(inbox, undefined);
		await ready(list);
		expect(authors(list)).toEqual(['Adah', 'Brook', 'Adah']);
	});

	it('reads a growing list a page at a time', async () => {
		const server = chatServer();
		const store = createDataStore({ transport: server.transport });
		const list = pages(store, inbox, undefined, 2);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
		await list.loadMore();
		expect(list.getSnapshot().value!.map((row) => row.author?.name)).toEqual([
			'Ada',
			'Brook',
			'Ada',
			undefined,
		]);
	});
});
