import { afterEach, expect, it, vi } from 'vitest';
import {
	createDataOwner,
	createDataStore,
	createReplica,
	feed,
	listen,
	read,
	write,
	type DataReply,
	type FeedFrame,
	type Transport,
} from '../src/data/index.js';
import { schema, todoPages, todos } from './_data-todos.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const number = schema<number>((value) => typeof value === 'number');
const ok = (value: unknown) => ({ ok: true as const, value });
const rows = (title: string) => [{ id: 'a', done: false, title }];
const turn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function tab(options: Parameters<typeof createReplica>[1]) {
	const owner = createDataOwner({ transport: options.transport });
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

it('keeps a refresh requested after a write took its snapshot', async () => {
	const total = read({ name: 'total', output: number, tags: ['count'], fresh: Infinity });
	const edit = write({ name: 'edit', input: number, invalidates: ['count'] });
	const releaseFirst = Promise.withResolvers<void>();
	const releaseWrite = Promise.withResolvers<void>();
	const firstStarted = Promise.withResolvers<void>();
	const sampledWrite = Promise.withResolvers<void>();
	let server = 0;
	let reads = 0;
	const store = createDataStore({
		transport: async (request) => {
			if (request.kind === 'write') {
				expect(request.refresh?.[0]?.name).toBe(total.name);
				const value = ++server;
				sampledWrite.resolve();
				await releaseWrite.promise;
				return {
					ok: true,
					value: undefined,
					refreshed: [{ name: total.name, input: undefined, value }],
				};
			}
			const sampled = server;
			if (++reads === 1) {
				firstStarted.resolve();
				await releaseFirst.promise;
			}
			return ok(sampled);
		},
	});
	const handle = store.read(total);
	cleanup.push(
		() => store.dispose(),
		handle.subscribe(() => {}),
		releaseFirst.resolve,
		releaseWrite.resolve,
	);
	await firstStarted.promise;
	const writing = store.write(edit, 1);
	await sampledWrite.promise;
	// Another client changes the count after the write read back 1.
	server = 2;
	const refreshing = handle.refresh().then(() => handle.getSnapshot().value);
	await turn();
	releaseWrite.resolve();
	await writing;
	await turn();
	releaseFirst.resolve();
	const onReturn = await refreshing;
	await turn();
	expect({ onReturn, final: handle.getSnapshot().value }).toEqual({ onReturn: 2, final: 2 });
});

// A separate request on the same port lets the test wait until the owner has
// received all earlier requests, even if one of their replies is still pending.
const ping = read({ name: 'ping', output: number });

it('waits for the next request when two view windows ask for the same rows', async () => {
	const releaseFirst = Promise.withResolvers<void>();
	const releaseLater = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	let reads = 0;
	const transport: Transport = async (request) => {
		if (request.name === ping.name) return ok(0);
		if (++reads === 1) {
			started.resolve();
			await releaseFirst.promise;
			return ok(rows('old'));
		}
		await releaseLater.promise;
		return ok(rows('new'));
	};
	const store = tab({ transport, contracts: [todoPages, ping] });
	cleanup.push(releaseFirst.resolve, releaseLater.resolve);
	// The view includes a margin. Both windows ask the server for rows 0 through 22.
	const firstTwo = store.read(todoPages, { offset: 0, limit: 2 });
	const second = store.read(todoPages, { offset: 1, limit: 1 });
	const a = firstTwo.refresh();
	await started.promise;
	const b = second.refresh();
	const again = firstTwo.refresh().then(() => firstTwo.getSnapshot().value?.[0]?.title);
	await store.read(ping).refresh();
	releaseFirst.resolve();
	await a;
	await store.read(ping).refresh();
	releaseLater.resolve();
	await b;
	expect(await again).toBe('new');
});

it('keeps a newer published record when the worker start notice reaches the tab late', async () => {
	const sampled = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let reads = 0;
	const transport: Transport = async () => {
		if (++reads === 1) return ok(rows('initial'));
		const snapshot = rows('old');
		sampled.resolve();
		await release.promise;
		return ok(snapshot);
	};
	const store = tab({ transport, contracts: [todos, todoPages] });
	cleanup.push(release.resolve);
	const view = store.read(todoPages);
	await view.refresh();
	const pending = view.refresh();
	// The owner took the snapshot. Its message to the tab is still queued.
	await sampled.promise;
	await store.publish(todos, undefined, rows('new'));
	expect(view.getSnapshot().value?.[0]?.title).toBe('new');
	release.resolve();
	await pending;
	expect(view.getSnapshot().value?.[0]?.title).toBe('new');
});

it('starts the expiry clock when the worker sends the queued read', async () => {
	const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
	cleanup.push(() => clock.mockRestore());
	const total = read({ name: 'total', output: number, expire: 100, fresh: 100 });
	const release = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	let reads = 0;
	const transport: Transport = async (request) => {
		if (request.name === ping.name) return ok(0);
		if (++reads === 1) {
			started.resolve();
			await release.promise;
			return ok(1);
		}
		return ok(2);
	};
	const store = tab({ transport, contracts: [total, ping] });
	cleanup.push(release.resolve);
	const handle = store.read(total);
	const a = handle.refresh();
	await started.promise;
	const b = handle.refresh().then(() => handle.getSnapshot());
	await store.read(ping).refresh();
	// The first read took 200 ms. The second returns as soon as it goes out.
	clock.mockReturnValue(10_200);
	release.resolve();
	await a;
	expect(await b).toMatchObject({ status: 'ready', value: 2, stale: false });
});

async function delayedMarker() {
	const total = read({
		name: 'total',
		output: number,
		tags: ['count'],
		fresh: Infinity,
		markers: 'counts',
	});
	const frames = new TransformStream<FeedFrame, FeedFrame>();
	const writer = frames.writable.getWriter();
	let consumed = () => {};
	const counts = feed({
		name: 'counts',
		event: number,
		covers: ['count'],
		changes(value) {
			// A no-op event confirms that the store consumed the preceding frame.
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
	const later = Promise.withResolvers<DataReply>();
	const started = Promise.withResolvers<void>();
	let reads = 0;
	let marker: string | undefined;
	const store = createDataStore({
		transport: async (request) => {
			if (++reads === 1) {
				marker = request.marker;
				return ok(1);
			}
			started.resolve();
			return later.promise;
		},
		listen: async function* (_, signal) {
			const reader = frames.readable.getReader();
			signal.addEventListener('abort', () => void reader.cancel(), { once: true });
			while (true) {
				const frame = await reader.read();
				if (frame.done) return;
				yield frame.value;
			}
		},
	});
	cleanup.push(
		() => store.dispose(),
		listen(store, counts).subscribe(() => {}),
	);
	const handle = store.read(total);
	await send({ cursor: '0' });
	await handle.refresh();
	// The server recorded the edit to 1, then took the snapshot. The feed lags.
	await send({ event: 1, cursor: '1' });
	const closeMarker = () => send({ marker: marker!, cursor: '2' });
	return { store, total, handle, send, closeMarker, later, started, reads: () => reads };
}

it('does not restore a forgotten value when the next read fails', async () => {
	const { store, total, handle, closeMarker, later, started } = await delayedMarker();
	await store.forget(total, undefined);
	expect(handle.getSnapshot().value).toBeUndefined();
	const retry = handle.refresh();
	await started.promise;
	await closeMarker();
	later.reject(new Error('offline'));
	await retry;
	expect(handle.getSnapshot().error).toMatchObject({ message: 'offline' });
	expect(handle.getSnapshot().value).toBeUndefined();
});

it('preserves a later invalidation when an old marker arrives', async () => {
	const { store, handle, closeMarker, reads, later } = await delayedMarker();
	store.invalidate(['count']);
	expect(handle.getSnapshot().stale).toBe(true);
	await closeMarker();
	const stale = handle.getSnapshot().stale;
	cleanup.push(handle.subscribe(() => {}));
	await turn();
	later.resolve(ok(2));
	await turn();
	expect({ stale, reads: reads(), value: handle.getSnapshot().value }).toEqual({
		stale: true,
		reads: 2,
		value: 2,
	});
});

it('does not refetch a forgotten value when its old marker times out', async () => {
	vi.useFakeTimers();
	cleanup.push(() => vi.useRealTimers());
	const { store, total, handle, reads, later } = await delayedMarker();
	cleanup.push(handle.subscribe(() => {}));
	await store.forget(total, undefined);
	expect(handle.getSnapshot().status).toBe('pending');
	later.resolve(ok(2));
	await vi.advanceTimersByTimeAsync(30_001);
	expect({ reads: reads(), value: handle.getSnapshot().value }).toEqual({
		reads: 1,
		value: undefined,
	});
});

it('shares the replacement after an unbundled write even when the last observer leaves', async () => {
	const total = read({ name: 'total', output: number, tags: ['count'], cancel: true });
	const edit = write({ name: 'edit', input: number, invalidates: ['count'] });
	const started = Promise.withResolvers<void>();
	const old = Promise.withResolvers<DataReply>();
	const next = Promise.withResolvers<DataReply>();
	let reads = 0;
	const store = createDataStore({
		transport: async (request) => {
			if (request.kind === 'write') return ok(undefined);
			if (++reads !== 1) return next.promise;
			started.resolve();
			return old.promise;
		},
	});
	const handle = store.read(total);
	const stop = handle.subscribe(() => {});
	cleanup.push(
		() => store.dispose(),
		stop,
		() => old.resolve(ok(0)),
		() => next.resolve(ok(2)),
	);
	await started.promise;
	const a = handle.refresh().then(() => handle.getSnapshot().value);
	const b = handle.refresh().then(() => handle.getSnapshot().value);
	stop();
	await store.write(edit, 1);
	old.resolve(ok(0));
	await turn();
	next.resolve(ok(2));
	expect(await Promise.all([a, b])).toEqual([2, 2]);
	expect(reads).toBe(2);
});

it('takes new events after forgetting a read even if the old marker arrives later', async () => {
	const { store, total, handle, send, closeMarker, reads } = await delayedMarker();
	await store.forget(total, undefined);
	await send({ event: 3, cursor: '1a' });
	await closeMarker();
	expect(handle.getSnapshot().value).toBe(3);
	expect(reads()).toBe(1);
});

it('lets a change received after invalidation satisfy the read when the marker arrives', async () => {
	const { store, handle, send, closeMarker, reads } = await delayedMarker();
	store.invalidate(['count']);
	await send({ event: 3, cursor: '1a' });
	await closeMarker();
	expect(handle.getSnapshot()).toMatchObject({ value: 3, stale: false });
	expect(reads()).toBe(1);
});
