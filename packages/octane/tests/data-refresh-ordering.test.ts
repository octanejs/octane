import { afterEach, expect, it, vi } from 'vitest';
import {
	createDataOwner,
	createDataStore,
	createReplica,
	feed,
	listen,
	read,
	type DataReply,
	type FeedFrame,
	type Listener,
	type Transport,
} from '../src/data/index.js';
import { schema, todoPages, todos } from './_data-todos.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const number = schema<number>((value) => typeof value === 'number');
const ok = (value: unknown) => ({ ok: true as const, value });
const rows = (title: string) => [{ id: 'a', title, done: false }];

it.each(['same window', 'overlapping window', 'later publish'])(
	'orders a queued refresh after an intervening publish (%s)',
	async (order) => {
		const ping = read({ name: 'ping', output: number });
		const started = Promise.withResolvers<void>();
		const sampled = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let title = 'initial';
		const snapshots: string[] = [];
		const transport: Transport = async (request) => {
			if (request.name === ping.name) return ok(0);
			const taken = title;
			snapshots.push(taken);
			if (taken === 'newer on server') sampled.resolve();
			if (taken === 'A') {
				started.resolve();
				await release.promise;
			}
			return ok(rows(taken));
		};
		const owner = createDataOwner({ transport });
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		const store = createReplica(channel.port2, { transport, contracts: [todos, todoPages, ping] });
		cleanup.push(
			() => {
				channel.port1.close();
				channel.port2.close();
			},
			() => store.dispose(),
			release.resolve,
		);
		const view = store.read(todoPages, { offset: 0, limit: 2 });
		const later =
			order === 'overlapping window' ? store.read(todoPages, { offset: 1, limit: 1 }) : view;
		await view.refresh();
		title = 'A';
		const a = view.refresh();
		await started.promise;
		const b = view.refresh().then(() => view.getSnapshot().value?.[0]?.title);
		// A different key on the same port confirms the worker has heard the request for B.
		await store.read(ping).refresh();
		title = 'published';
		await store.publish(todos, undefined, rows(title));
		expect(view.getSnapshot().value?.[0]?.title).toBe('published');
		title = 'newer on server';
		// This caller knows about the newer edit. It can share B if B has yet to go out.
		const afterEdit = later.refresh().then(() => view.getSnapshot().value?.[0]?.title);
		await store.read(ping).refresh();
		release.resolve();
		if (order === 'later publish') {
			await sampled.promise;
			await store.publish(todos, undefined, rows('last'));
		}
		await a;
		const expected = order === 'later publish' ? 'last' : 'newer on server';
		expect(await b).toBe(expected);
		expect(await afterEdit).toBe(expected);
		expect(snapshots).toEqual(['initial', 'A', 'newer on server']);
	},
);

async function counts(expire = Infinity) {
	const total = read({
		name: 'total',
		output: number,
		tags: ['count'],
		fresh: Infinity,
		expire,
		markers: 'changes',
	});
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
	let consumed = () => {};
	const changes = feed({
		name: 'changes',
		event: number,
		covers: ['count'],
		changes(value) {
			// A no-op event confirms delivery of the preceding frame.
			if (value === -1) {
				consumed();
				return [];
			}
			return { read: total, value };
		},
	});
	async function send(frame: FeedFrame) {
		const done = Promise.withResolvers<void>();
		consumed = done.resolve;
		await writer.write(frame);
		await writer.write({ event: -1 });
		await done.promise;
	}
	const calls: Array<{ marker: string | undefined; reply: PromiseWithResolvers<DataReply> }> = [];
	const store = createDataStore({
		listen: listener,
		transport(request) {
			const reply = Promise.withResolvers<DataReply>();
			calls.push({ marker: request.marker, reply });
			return reply.promise;
		},
	});
	cleanup.push(
		() => store.dispose(),
		listen(store, changes).subscribe(() => {}),
	);
	await send({ cursor: '0' });
	const handle = store.read(total);
	const seen: Array<number | undefined> = [];
	const leave = handle.subscribe(() => seen.push(handle.getSnapshot().value));
	cleanup.push(leave);
	return { handle, calls, send, seen, store, leave, total };
}

it.each(['before', 'after'])(
	'keeps an older event hidden when an expired read fails %s its previous marker',
	async (order) => {
		vi.useFakeTimers();
		cleanup.push(() => vi.useRealTimers());
		const { handle, calls, send, seen } = await counts(100);
		await vi.advanceTimersByTimeAsync(0);
		const first = calls[0]!;
		first.reply.resolve(ok(2));
		await vi.advanceTimersByTimeAsync(0);
		expect(handle.getSnapshot().value).toBe(2);
		await vi.advanceTimersByTimeAsync(101);
		expect(handle.getSnapshot().value).toBeUndefined();
		// The server committed 1, committed 2, then took the first snapshot.
		// Both events and its end marker are still in transit when the value expires.
		await send({ event: 1, cursor: '1' });
		async function fail() {
			calls[1]!.reply.resolve({ ok: false, code: 'offline' });
			await vi.advanceTimersByTimeAsync(0);
		}
		if (order === 'before') await fail();
		await send({ event: 2, cursor: '2' });
		await send({ marker: first.marker!, cursor: '3' });
		if (order === 'after') await fail();
		expect(seen).not.toContain(1);
		await send({ event: 3, cursor: '4' });
		expect(handle.getSnapshot().value).toBe(3);
	},
);

it('keeps an expired snapshot ordered across a delayed gap and failed reloads', async () => {
	vi.useFakeTimers();
	cleanup.push(() => vi.useRealTimers());
	const { handle, calls, send, seen } = await counts(100);
	await vi.advanceTimersByTimeAsync(0);
	const first = calls[0]!;
	first.reply.resolve(ok(2));
	await vi.advanceTimersByTimeAsync(0);
	expect(handle.getSnapshot().value).toBe(2);
	await vi.advanceTimersByTimeAsync(101);
	const offline = { ok: false as const, code: 'offline' };
	calls[1]!.reply.resolve(offline);
	await vi.advanceTimersByTimeAsync(0);
	expect(handle.getSnapshot().status).toBe('error');

	// The gap and both events predate the snapshot. All three arrived late.
	await send({ gap: true, cursor: '10' });
	await vi.advanceTimersByTimeAsync(0);
	calls[2]!.reply.resolve(offline);
	await vi.advanceTimersByTimeAsync(0);
	await send({ event: 1, cursor: '11' });
	await send({ event: 2, cursor: '12' });
	await send({ marker: first.marker!, cursor: '13' });
	expect(seen).not.toContain(1);
	expect(handle.getSnapshot().value).toBeUndefined();

	const retry = handle.refresh();
	await vi.advanceTimersByTimeAsync(0);
	const current = calls[3]!;
	current.reply.resolve(ok(3));
	await retry;
	await send({ event: 4, cursor: '14' });
	expect(handle.getSnapshot().value).toBe(3);
	await send({ marker: current.marker!, cursor: '15' });
	expect(handle.getSnapshot().value).toBe(4);
});

it.each(['expired', 'forgotten'])('resumes paused feed values across gaps (%s)', async (state) => {
	vi.useFakeTimers();
	cleanup.push(() => vi.useRealTimers());
	const { handle, calls, send, store, leave, total } = await counts(100);
	await vi.advanceTimersByTimeAsync(0);
	const first = calls[0]!;
	first.reply.resolve(ok(2));
	await vi.advanceTimersByTimeAsync(0);
	leave();
	cleanup.push(handle.subscribe(() => {}, { fetch: false }));
	if (state === 'forgotten') await store.forget(total, undefined);
	else {
		await send({ marker: first.marker!, cursor: '1' });
		await send({ event: 3, cursor: '2' });
		await vi.advanceTimersByTimeAsync(101);
	}
	expect(handle.getSnapshot().value).toBeUndefined();
	await send({ gap: true, cursor: '5' });
	await send({ gap: true, cursor: '8' });
	await send({ event: 9, cursor: '9' });
	expect(handle.getSnapshot().value).toBe(9);
	expect(calls).toHaveLength(1);
});

it('keeps a refresh caller waiting when a feed gap replaces the pending requests', async () => {
	const { handle, calls, send } = await counts();
	await vi.waitFor(() => expect(calls).toHaveLength(1), { interval: 2 });
	const refreshed = handle.refresh().then(() => handle.getSnapshot().value);
	// The gap forces an observed read to get a new snapshot. Hold all replies.
	await send({ gap: true, cursor: '9' });
	await vi.waitFor(() => expect(calls.length).toBeGreaterThan(1), { interval: 2 });
	const replacement = calls.at(-1)!;
	replacement.reply.resolve(ok(2));
	await send({ marker: replacement.marker!, cursor: '10' });
	await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(2), { interval: 2 });
	for (const old of calls.slice(0, -1)) old.reply.resolve(ok(0));
	expect(await refreshed).toBe(2);
});

it('carries active and queued callers through two tag invalidations', async () => {
	const { handle, calls, store } = await counts();
	const current = () => handle.getSnapshot().value;
	const a = handle.refresh().then(current);
	await vi.waitFor(() => expect(calls).toHaveLength(1), { interval: 2 });
	const b = handle.refresh().then(current);
	store.invalidate(['count']);
	await vi.waitFor(() => expect(calls).toHaveLength(2), { interval: 2 });
	store.invalidate(['count']);
	await vi.waitFor(() => expect(calls).toHaveLength(3), { interval: 2 });
	calls[2]!.reply.resolve(ok(3));
	expect(await Promise.all([a, b])).toEqual([3, 3]);
});

it('releases a cancelled refresh when the last subscriber leaves before the gap', async () => {
	const { handle, calls, send, leave } = await counts();
	await vi.waitFor(() => expect(calls).toHaveLength(1), { interval: 2 });
	const pending = handle.refresh();
	leave();
	await send({ gap: true, cursor: '9' });
	await pending;
	expect(calls).toHaveLength(1);
});

it('releases a redirected refresh on explicit forget and ignores the abandoned reply', async () => {
	const { handle, store, total, calls, send } = await counts();
	await vi.waitFor(() => expect(calls).toHaveLength(1), { interval: 2 });
	const pending = handle.refresh();
	store.invalidate(['count']);
	await vi.waitFor(() => expect(calls).toHaveLength(2), { interval: 2 });
	await store.forget(total, undefined);
	await pending;
	calls[1]!.reply.resolve(ok(1));
	await send({ marker: calls[1]!.marker!, cursor: '1' });
	expect(handle.getSnapshot().value).toBeUndefined();
});

it('reports the failure of the replacement to the original caller', async () => {
	const { handle, store, calls } = await counts();
	await vi.waitFor(() => expect(calls).toHaveLength(1), { interval: 2 });
	const finished = handle.refresh().then(() => handle.getSnapshot().error);
	store.invalidate(['count']);
	await vi.waitFor(() => expect(calls).toHaveLength(2), { interval: 2 });
	calls[1]!.reply.resolve({ ok: false, code: 'offline' });
	expect(await finished).toMatchObject({ code: 'offline' });
});
