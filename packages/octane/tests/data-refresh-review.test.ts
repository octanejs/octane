import { afterEach, expect, it, vi } from 'vitest';
import {
	createDataOwner,
	createDataStore,
	createReplica,
	feed,
	listen,
	read,
	write,
	type DataOwner,
	type DataReply,
	type DataRequest,
	type FeedFrame,
	type Listener,
	type Transport,
} from '../src/data/index.js';
import { schema, Todo, todoPages, todos, type TodoItem } from './_data-todos.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});
const row = (title: string) => [{ id: 'a', title, done: false }];
const number = schema<number>((n) => typeof n === 'number');
const total = read({
	name: 'total',
	output: number,
	tags: ['counts'],
	fresh: Infinity,
	markers: 'counts',
});
const ok = (value: unknown) => ({ ok: true as const, value });
const failed = { ok: false as const, code: 'offline' };
type Options = Parameters<typeof createReplica>[1];

function tab(owner: DataOwner, options: Options) {
	const channel = new MessageChannel();
	owner.connect(channel.port1);
	const store = createReplica(channel.port2, options);
	cleanup.push(
		() => {
			channel.port1.close();
			channel.port2.close();
		},
		() => store.dispose(),
	);
	return store;
}

function requests() {
	const calls: Array<{
		request: DataRequest;
		preview: Parameters<Transport>[2];
		answer: (reply: DataReply) => void;
	}> = [];
	const transport: Transport = (request, _signal, preview) => {
		const reply = Promise.withResolvers<DataReply>();
		calls.push({ request, preview, answer: reply.resolve });
		return reply.promise;
	};
	async function call(index: number) {
		await vi.waitFor(() => expect(calls.length).toBeGreaterThan(index), { interval: 2 });
		return calls[index]!;
	}
	return { calls, transport, call };
}

function countsStore(shared = false) {
	const network = requests();
	const frames = new TransformStream<FeedFrame, FeedFrame>();
	const writer = frames.writable.getWriter();
	const listener: Listener = async function* (_, signal) {
		const reader = frames.readable.getReader();
		signal.addEventListener('abort', () => void reader.cancel(), { once: true });
		while (true) {
			const next = await reader.read();
			if (next.done) return;
			yield next.value;
		}
	};
	// A no-op event proves the store consumed every preceding frame, even across a port.
	let consumed = () => {};
	const counts = feed({
		name: 'counts',
		event: number,
		covers: ['counts'],
		changes(value) {
			if (value === -1) {
				consumed();
				return [];
			}
			return { read: total, value };
		},
	});
	const options = { transport: network.transport, listen: listener, contracts: [total, counts] };
	const store = shared
		? tab(createDataOwner({ transport: network.transport, listen: listener }), options)
		: createDataStore(options);
	if (!shared) cleanup.push(() => store.dispose());
	const start = () => cleanup.push(listen(store, counts).subscribe(() => {}));
	async function send(frame: FeedFrame) {
		const done = Promise.withResolvers<void>();
		consumed = done.resolve;
		await writer.write(frame);
		await writer.write({ event: -1 });
		await done.promise;
	}
	return { ...network, store, handle: store.read(total), start, send };
}

it('keeps the newest shared record when an earlier reply waits for validation', async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	cleanup.push(release.resolve);
	const slow: typeof todos = {
		...todos,
		output: {
			'~standard': {
				version: 1,
				vendor: 'test',
				async validate(raw) {
					const value = raw as TodoItem[];
					if (value[0]?.title === 'A') {
						entered.resolve();
						await release.promise;
					}
					return { value };
				},
			},
		},
	};
	const { transport, call } = requests();
	const store = tab(createDataOwner({ transport }), { transport, contracts: [slow, todoPages] });
	const list = store.read(slow);
	const view = store.read(todoPages);
	const a = list.refresh();
	(await call(0)).answer(ok(row('A')));
	await entered.promise;
	const b = list.refresh();
	(await call(1)).answer(ok(row('B')));
	const newer = view.refresh();
	(await call(2)).answer(ok(row('newest')));
	await newer;
	expect(view.getSnapshot().value?.[0]?.title).toBe('newest');
	release.resolve();
	await Promise.all([a, b]);
	expect(view.getSnapshot().value?.[0]?.title).toBe('newest');
});

it('keeps requests serial when a different build forces the tab to run locally', async () => {
	const { calls, transport, call } = requests();
	const owner = createDataOwner({ transport });
	const first = tab(owner, { transport, contracts: [todos] });
	const warm = first.read(todos).refresh();
	(await call(0)).answer(ok(row('warm')));
	await warm;
	const second = tab(owner, { transport, contracts: [total] });
	const handle = second.read(total);
	const a = handle.refresh();
	// Let the tab send A, but stay in this task so its port has yet to receive the refusal.
	await Promise.resolve();
	await Promise.resolve();
	await Promise.resolve();
	const b = handle.refresh();
	const firstLocal = await call(1);
	const concurrent = calls.length - 1;
	// When both requests are outstanding, the server can take B's snapshot first.
	firstLocal.answer(ok(2));
	await a;
	(await call(2)).answer(ok(concurrent === 1 ? 2 : 1));
	await b;
	expect({ concurrent, value: handle.getSnapshot().value }).toEqual({ concurrent: 1, value: 2 });
});

it('recovers on subscribe if an unobserved prefetch crossed the first feed cursor', async () => {
	const { store, handle, start, send, call, calls } = countsStore();
	const prefetch = store.prefetch(total, undefined);
	const first = await call(0);
	expect(first.request.marker).toBeUndefined();
	start();
	await send({ cursor: '0' });
	first.answer(ok(1));
	await prefetch;
	await send({ event: 2, cursor: '1' });
	cleanup.push(handle.subscribe(() => {}));
	await send({ event: 3, cursor: '2' });
	// A store that needs a fresh boundary can now complete its marked read.
	const retry = calls[1];
	if (retry) {
		retry.answer(ok(3));
		if (retry.request.marker) await send({ marker: retry.request.marker, cursor: '3' });
	}
	await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(3));
});

it.each([false, true])(
	'resumes paused feed replacements across gaps (shared=%s)',
	async (shared) => {
		const { handle, start, send, calls } = countsStore(shared);
		cleanup.push(handle.subscribe(() => {}, { fetch: false }));
		start();
		await send({ cursor: '0' });
		await send({ event: 1, cursor: '1' });
		expect(handle.getSnapshot().value).toBe(1);
		await send({ event: 2, cursor: '2' });
		expect(calls).toHaveLength(0);
		expect(handle.getSnapshot().value).toBe(2);
		await send({ gap: true, cursor: '5' });
		await send({ event: 6, cursor: '6' });
		await send({ event: 7, cursor: '7' });
		expect(handle.getSnapshot().value).toBe(7);
		await send({ gap: true });
		await send({ cursor: '10' });
		await send({ event: 11, cursor: '11' });
		expect(handle.getSnapshot().value).toBe(11);
		expect(calls).toHaveLength(0);
	},
);

it.each([false, true])(
	'requires a new marker after a gap loses a paused snapshot boundary (shared=%s)',
	async (shared) => {
		const { handle, start, send, calls, call } = countsStore(shared);
		cleanup.push(handle.subscribe(() => {}, { fetch: false }));
		start();
		await send({ cursor: '0' });
		await send({ event: 1, cursor: '1' });
		const pending = handle.refresh();
		const first = await call(0);
		first.answer(ok(8));
		await pending;
		await send({ gap: true, cursor: '5' });
		await send({ event: 6, cursor: '6' });
		await send({ marker: first.request.marker!, cursor: '7' });
		expect(handle.getSnapshot().value).toBe(8);
		expect(calls).toHaveLength(1);
		const retry = handle.refresh();
		const second = await call(1);
		second.answer(ok(9));
		await retry;
		await send({ marker: second.request.marker!, cursor: '9' });
		await send({ event: 10, cursor: '10' });
		expect(handle.getSnapshot().value).toBe(10);
		expect(calls).toHaveLength(2);
	},
);

it('does not carry feed ordering across a snapshot fetched before the new cursor', async () => {
	const { handle, start, send, call, calls } = countsStore();
	cleanup.push(handle.subscribe(() => {}, { fetch: false }));
	start();
	await send({ cursor: '0' });
	await send({ event: 1, cursor: '1' });
	await send({ gap: true });
	const refresh = handle.refresh();
	const pending = await call(0);
	pending.answer(ok(8));
	await refresh;
	await send({ cursor: '5' });
	await send({ event: 6, cursor: '6' });
	expect(handle.getSnapshot().value).toBe(8);
	expect(calls).toHaveLength(1);
});

it('keeps the last safe feed change if two successive shared reads fail', async () => {
	const { handle, start, send, call } = countsStore(true);
	start();
	await send({ cursor: '0' });
	const initial = handle.refresh();
	const first = await call(0);
	first.answer(ok(1));
	await initial;
	if (first.request.marker) await send({ marker: first.request.marker, cursor: '1' });
	const a = handle.refresh();
	const pending = await call(1);
	await send({ event: 2, cursor: '2' });
	const b = handle.refresh();
	pending.answer(failed);
	await a;
	(await call(2)).answer(failed);
	await b;
	expect(handle.getSnapshot().value).toBe(2);
});

it('publishes a completed refresh to the related view while the next request waits', async () => {
	const { transport, call } = requests();
	const store = createDataStore({ transport });
	cleanup.push(() => store.dispose());
	const list = store.read(todos);
	const view = store.read(todoPages);
	const initial = view.refresh();
	(await call(0)).answer(ok(row('old')));
	await initial;
	expect(view.getSnapshot().value?.[0]?.title).toBe('old');
	const a = list.refresh();
	const pending = await call(1);
	const b = list.refresh();
	pending.answer(ok(row('A')));
	await a;
	const next = await call(2);
	const titles = [list, view].map((h) => h.getSnapshot().value?.[0]?.title);
	next.answer(ok(row('B')));
	await b;
	expect(titles).toEqual(['A', 'A']);
});

it('shows a queued ordinary read’s preview after the first request fails', async () => {
	const { transport, call } = requests();
	const store = tab(createDataOwner({ transport }), { transport, contracts: [todos] });
	const handle = store.read(todos);
	const a = handle.refresh();
	const pending = await call(0);
	const b = handle.refresh();
	pending.answer(failed);
	await a;
	const next = await call(1);
	next.preview!(row('preview'));
	try {
		await vi.waitFor(() =>
			expect(handle.getSnapshot()).toMatchObject({ preview: true, value: row('preview') }),
		);
	} finally {
		next.answer(ok(row('B')));
		await b;
	}
});

it('orders a queued read after a view that actually went out before it', async () => {
	const { transport, call } = requests();
	const store = tab(createDataOwner({ transport }), { transport, contracts: [todos, todoPages] });
	const list = store.read(todos);
	const view = store.read(todoPages);
	// A list updates only records that a view already holds.
	const initial = view.refresh();
	(await call(0)).answer(ok(row('initial')));
	await initial;
	const a = list.refresh();
	const first = await call(1);
	const b = list.refresh();
	const other = view.refresh();
	const earlier = await call(2);
	expect(earlier.request.name).toBe(todoPages.name);
	first.answer(ok(row('A')));
	await a;
	(await call(3)).answer(ok(row('B')));
	await b;
	expect(view.getSnapshot().value?.[0]?.title).toBe('B');
	earlier.answer(ok(row('earlier')));
	await other;
	expect(view.getSnapshot().value?.[0]?.title).toBe('B');
});

it('counts time spent behind a slow validator toward the queued result’s age', async () => {
	const release = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	cleanup.push(release.resolve);
	const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
	cleanup.push(() => clock.mockRestore());
	const slow = read({
		name: 'count',
		fresh: 100,
		output: {
			'~standard': {
				version: 1,
				vendor: 'test',
				async validate(value) {
					if (value === 1) {
						entered.resolve();
						await release.promise;
					}
					return { value: Number(value) };
				},
			},
		},
	});
	const { transport, call } = requests();
	const store = tab(createDataOwner({ transport }), { transport, contracts: [slow] });
	const handle = store.read(slow);
	const a = handle.refresh();
	(await call(0)).answer(ok(1));
	await entered.promise;
	const b = handle.refresh();
	(await call(1)).answer(ok(2));
	clock.mockReturnValue(10_200);
	release.resolve();
	await Promise.all([a, b]);
	expect(handle.getSnapshot()).toMatchObject({ value: 2, stale: true });
});

it('coalesces queued callers on fallback even when the first local read throws', async () => {
	const { calls, transport, call } = requests();
	const owner = createDataOwner({ transport });
	const first = tab(owner, { transport, contracts: [todos] });
	const warm = first.read(todos).refresh();
	(await call(0)).answer(ok(row('warm')));
	await warm;
	let attempts = 0;
	const local: Transport = (...args) => {
		if (++attempts === 1) throw new Error('offline');
		return transport(...args);
	};
	const handle = tab(owner, { transport: local, contracts: [total] }).read(total);
	const a = handle.refresh();
	await Promise.resolve();
	const b = handle.refresh();
	await Promise.resolve();
	const joined = handle.refresh();
	await a;
	expect(handle.getSnapshot().error).toMatchObject({ message: 'offline' });
	(await call(1)).answer(ok(2));
	await Promise.all([b, joined]);
	expect(attempts).toBe(2);
	expect(calls).toHaveLength(2);
	expect(handle.getSnapshot().value).toBe(2);
});

it('gets a marker when a subscriber arrives before the unmarked prefetch completes', async () => {
	const { store, handle, start, send, call } = countsStore();
	const prefetch = store.prefetch(total, undefined);
	const pending = await call(0);
	start();
	await send({ cursor: '0' });
	cleanup.push(handle.subscribe(() => {}));
	pending.answer(ok(1));
	await prefetch;
	const retry = await call(1);
	expect(retry.request.marker).toEqual(expect.any(String));
	await send({ event: 3, cursor: '1' });
	await send({ marker: retry.request.marker!, cursor: '2' });
	retry.answer(ok(2));
	await vi.waitFor(() => expect(handle.getSnapshot()).toMatchObject({ value: 3, stale: false }));
});

it('discards a held replacement on a gap even if both queued reads fail', async () => {
	const { handle, start, send, call } = countsStore(true);
	start();
	await send({ cursor: '0' });
	const initial = handle.refresh();
	const first = await call(0);
	first.answer(ok(1));
	await initial;
	await send({ marker: first.request.marker!, cursor: '1' });
	const a = handle.refresh();
	const pending = await call(1);
	await send({ event: 2, cursor: '2' });
	const b = handle.refresh();
	await send({ gap: true, cursor: '10' });
	pending.answer(failed);
	await Promise.all([a, b]);
	expect(handle.getSnapshot()).toMatchObject({ value: 1, stale: true });
});

it('retains a valid preview that beats the preceding load’s validation', async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const previewed = Promise.withResolvers<void>();
	cleanup.push(release.resolve);
	const slow = read({
		name: 'number',
		output: {
			'~standard': {
				version: 1,
				vendor: 'test',
				async validate(value) {
					if (value === 1) {
						entered.resolve();
						await release.promise;
						throw new Error('invalid first result');
					}
					if (value === 2) previewed.resolve();
					return { value: Number(value) };
				},
			},
		},
	});
	const { transport, call } = requests();
	const store = tab(createDataOwner({ transport }), { transport, contracts: [slow] });
	const handle = store.read(slow);
	const a = handle.refresh();
	(await call(0)).answer(ok(1));
	await entered.promise;
	const b = handle.refresh();
	const next = await call(1);
	next.preview!(2);
	await previewed.promise;
	expect(handle.getSnapshot().preview).toBe(false);
	release.resolve();
	await a;
	expect(handle.getSnapshot()).toMatchObject({ preview: true, value: 2 });
	next.answer(ok(3));
	await b;
	expect(handle.getSnapshot()).toMatchObject({ preview: false, value: 3 });
});

it.each([
	{ shared: false, when: 'before', peer: false },
	{ shared: true, when: 'before', peer: false },
	{ shared: true, when: 'before', peer: true },
	{ shared: false, when: 'after', peer: false },
	{ shared: true, when: 'after', peer: false },
	{ shared: true, when: 'after', peer: true },
])(
	'orders a write confirmed $when the queued view dispatch (shared=$shared, peer=$peer)',
	async ({ shared, when, peer }) => {
		const edit = write({ name: 'update', input: Todo.one, patches: Todo, output: Todo.one });
		const ping = read({ name: 'ping', output: number });
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const sampled = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		cleanup.push(release.resolve, finish.resolve);
		let title = 'initial';
		const snapshots: string[] = [];
		const transport: Transport = async (req) => {
			if (req.name === ping.name) return ok(0);
			if (req.kind === 'write') {
				title = 'saved';
				return ok(row(title)[0]);
			}
			const taken = title;
			snapshots.push(taken);
			if (snapshots.length === 2) {
				started.resolve();
				await release.promise;
			}
			if (snapshots.length === 3) {
				sampled.resolve();
				await finish.promise;
			}
			return ok(row(taken));
		};
		const owner = shared ? createDataOwner({ transport }) : undefined;
		const options = { transport, contracts: [edit, todoPages, ping] };
		const store = owner ? tab(owner, options) : createDataStore({ transport });
		const writer = peer ? tab(owner!, options) : store;
		if (!shared) cleanup.push(() => store.dispose());
		const view = store.read(todoPages);
		await view.refresh();
		const a = view.refresh();
		await started.promise;
		const b = view.refresh();
		await store.read(ping).refresh();
		const save = () => writer.write(edit, row('saved')[0]!);
		if (when === 'before') {
			await save();
			if (!peer) expect(view.getSnapshot().value?.[0]?.title).toBe('saved');
		}
		title = 'next';
		release.resolve();
		await sampled.promise;
		if (when === 'after') await save();
		finish.resolve();
		await Promise.all([a, b]);
		expect(snapshots).toEqual(['initial', 'initial', 'next']);
		expect(view.getSnapshot().value?.[0]?.title).toBe(when === 'before' ? 'next' : 'saved');
	},
);

it.each([false, true])(
	'drops only the disposed tab’s queued refresh (another caller=%s)',
	async (join) => {
		const count = read({ name: 'count', output: number });
		const ping = read({ name: 'ping', output: number });
		const release = Promise.withResolvers<void>();
		cleanup.push(release.resolve);
		let reads = 0;
		const start = Promise.withResolvers<void>();
		const transport: Transport = async (req) => {
			if (req.name === ping.name) return ok(0);
			reads++;
			start.resolve();
			await release.promise;
			return ok(reads);
		};
		const owner = createDataOwner({ transport });
		const options = { transport, contracts: [count, ping] };
		const a = tab(owner, options);
		const b = tab(owner, options);
		const h = a.read(count);
		const first = h.refresh();
		await start.promise;
		const queued = h.refresh();
		await a.read(ping).refresh();
		const live = b.read(count);
		const other = join ? live.refresh() : undefined;
		await b.read(ping).refresh();
		expect(reads).toBe(1);
		await a.dispose();
		await Promise.all([first, queued]);
		release.resolve();
		await b.read(ping).refresh();
		await other;
		expect(reads).toBe(join ? 2 : 1);
		if (join) expect(live.getSnapshot().value).toBe(2);
	},
);
