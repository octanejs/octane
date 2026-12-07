import { afterEach, expect, it, vi } from 'vitest';
import {
	createDataOwner,
	createDataStore,
	createReplica,
	feed,
	listen,
	read,
	receive,
	type FeedFrame,
	type Listener,
	type Transport,
} from '../src/data/index.js';
import { schema, todoPages, todos } from './_data-todos.js';

const cleanup: Array<() => unknown> = [];
afterEach(async () => {
	try {
		for (const close of cleanup.splice(0).reverse()) await close();
	} finally {
		vi.useRealTimers();
	}
});
const number = schema<number>((n) => typeof n === 'number');
const ok = (value: unknown) => ({ ok: true as const, value });

it.each(['local', 'shared'])(
	'keeps an observed refresh when an ordinary replacement arrives before dispatch (%s)',
	async (mode) => {
		const count = read({ name: 'count', output: number, fresh: Infinity });
		const release = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const requests: number[] = [];
		let server = 1;
		const transport: Transport = async () => {
			const value = server;
			requests.push(value);
			if (requests.length === 1) {
				started.resolve();
				await release.promise;
			}
			return ok(value);
		};
		const ping = read({ name: 'ping', output: number });
		const connection: Transport = (request, signal) =>
			request.name === ping.name ? Promise.resolve(ok(0)) : transport(request, signal);
		const store =
			mode === 'local'
				? createDataStore({ transport })
				: replica(createDataOwner({ transport: connection }), connection, [count, ping]);
		const h = store.read(count);
		if (mode === 'local') cleanup.push(() => store.dispose());
		cleanup.push(
			h.subscribe(() => {}),
			release.resolve,
		);
		await started.promise;
		server = 2;
		const refreshed = h.refresh().then(() => h.getSnapshot().value);
		if (mode === 'shared') await store.read(ping).refresh();
		else await new Promise((resolve) => setTimeout(resolve, 0));
		receive(store, [{ read: count, value: 1 }]);
		if (mode === 'shared') await store.read(ping).refresh();
		expect(requests).toEqual([1]);
		release.resolve();
		expect({ valueAtCompletion: await refreshed, requests }).toEqual({
			valueAtCompletion: 2,
			requests: [1, 2],
		});
	},
);

it('keeps a refresh that has not left the tab and sends it only once', async () => {
	const count = read({ name: 'count', output: number });
	const transport = vi.fn<Transport>(async () => ok(2));
	const store = createDataStore({ transport });
	cleanup.push(() => store.dispose());
	const h = store.read(count);
	const pending = h.refresh();
	receive(store, [{ read: count, value: 1 }]);
	expect(h.getSnapshot().value).toBe(1);
	await pending;
	expect(h.getSnapshot().value).toBe(2);
	expect(transport).toHaveBeenCalledTimes(1);
});

it('shares one follow-up across replacements while a refresh is out', async () => {
	const count = read({ name: 'count', output: number });
	const release = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const transport = vi
		.fn<Transport>()
		.mockImplementationOnce(async () => {
			started.resolve();
			await release.promise;
			return ok(0);
		})
		.mockResolvedValue(ok(3));
	const store = createDataStore({ transport });
	cleanup.push(() => store.dispose(), release.resolve);
	const h = store.read(count);
	const first = h.refresh().then(() => h.getSnapshot().value);
	await started.promise;
	receive(store, [{ read: count, value: 1 }]);
	const second = h.refresh().then(() => h.getSnapshot().value);
	receive(store, [{ read: count, value: 2 }]);
	expect(h.getSnapshot().value).toBe(2);
	expect(transport).toHaveBeenCalledTimes(1);
	release.resolve();
	expect(await Promise.all([first, second])).toEqual([3, 3]);
	expect(transport).toHaveBeenCalledTimes(2);
});

function replica(
	owner: ReturnType<typeof createDataOwner>,
	transport: Transport,
	contracts: Parameters<typeof createReplica>[1]['contracts'],
) {
	const channel = new MessageChannel();
	owner.connect(channel.port1);
	const store = createReplica(channel.port2, { transport, contracts });
	cleanup.push(
		() => {
			channel.port1.close();
			channel.port2.close();
		},
		() => store.dispose(),
	);
	return store;
}

function stream(transport: Transport, expire = Infinity) {
	const count = read({
		name: 'count',
		output: number,
		tags: ['counts'],
		markers: 'counts',
		expire,
		fresh: Infinity,
	});
	const connections: Array<{
		cursor: string | null;
		writer: WritableStreamDefaultWriter<FeedFrame>;
	}> = [];
	let consumed = () => {};
	const feedContract = feed({
		name: 'counts',
		event: number,
		covers: ['counts'],
		changes(value) {
			if (value === -1) {
				consumed();
				return [];
			}
			return { read: count, value };
		},
	});
	const listener: Listener = async function* ({ cursor }, signal) {
		const frames = new TransformStream<FeedFrame, FeedFrame>();
		const reader = frames.readable.getReader();
		connections.push({ cursor, writer: frames.writable.getWriter() });
		signal.addEventListener('abort', () => void reader.cancel(), {
			once: true,
		});
		while (true) {
			const next = await reader.read();
			if (next.done) return;
			yield next.value;
		}
	};
	const store = createDataStore({ transport, listen: listener });
	cleanup.push(() => store.dispose());
	const h = store.read(count);
	async function send(frame: FeedFrame) {
		const done = Promise.withResolvers<void>();
		consumed = done.resolve;
		const { writer } = connections.at(-1)!;
		await writer.write(frame);
		// The no-op event confirms that the preceding frame has been applied.
		await writer.write({ event: -1 });
		await done.promise;
	}
	async function start(cursor: string) {
		const stop = listen(store, feedContract).subscribe(() => {});
		cleanup.push(stop);
		expect(connections.at(-1)!.cursor).toBe(connections.length === 1 ? null : cursor);
		await send({ cursor });
		return stop;
	}
	return { h, send, start };
}

it('withholds old events when the last feed listener leaves over expiry and a failed reload', async () => {
	vi.useFakeTimers();
	let calls = 0;
	let marker: string | undefined;
	const { h, send, start } = stream(async (req) => {
		if (++calls > 1) return { ok: false, code: 'offline' };
		marker = req.marker;
		return ok(2);
	}, 100);
	const stop = await start('0');
	const seen: number[] = [];
	cleanup.push(
		h.subscribe(() => {
			const value = h.getSnapshot().value;
			if (value !== undefined) seen.push(value);
		}),
	);
	await vi.advanceTimersByTimeAsync(0);
	expect(h.getSnapshot().value).toBe(2);
	stop();
	await vi.advanceTimersByTimeAsync(101);
	expect(h.getSnapshot().status).toBe('error');
	await start('0');
	await send({ event: 1, cursor: '1' });
	await send({ event: 2, cursor: '2' });
	if (marker) await send({ marker, cursor: '3' });
	expect(seen).not.toContain(1);
	await send({ event: 3, cursor: '4' });
	expect(h.getSnapshot().value).toBe(3);
	expect(calls).toBe(2);
});

it('keeps delivering ordered replacements to a paused reader after resubscription', async () => {
	const transport = vi.fn<Transport>(async () => ok(0));
	const { h, send, start } = stream(transport);
	cleanup.push(h.subscribe(() => {}, { fetch: false }));
	const stop = await start('0');
	await send({ event: 1, cursor: '1' });
	expect(h.getSnapshot().value).toBe(1);
	stop();
	await start('1');
	await send({ event: 2, cursor: '2' });
	await send({ event: 3, cursor: '3' });
	expect(transport).not.toHaveBeenCalled();
	expect(h.getSnapshot().value).toBe(3);
});

it.each(['before', 'after'])(
	'orders a local publish %s a shared dispatch when the other tab joins',
	async (order) => {
		const ping = read({ name: 'ping', output: number });
		const rows = (title: string) => [{ id: 'a', title, done: false }];
		let title = 'initial';
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const samples: string[] = [];
		const sampled = Promise.withResolvers<void>();
		const transport: Transport = async (request) => {
			if (request.name === ping.name) return ok(0);
			const taken = title;
			samples.push(taken);
			if (taken === 'newer on server') sampled.resolve();
			if (taken === 'A') {
				started.resolve();
				await release.promise;
			}
			return ok(rows(taken));
		};
		const owner = createDataOwner({ transport });
		const first = replica(owner, transport, [todos, todoPages, ping]);
		const second = replica(owner, transport, [todos, todoPages, ping]);
		cleanup.push(release.resolve);
		const one = first.read(todoPages),
			two = second.read(todoPages);
		await one.refresh();
		title = 'A';
		const a = one.refresh();
		await started.promise;
		const b = one.refresh();
		// A ping on each port confirms the worker has received earlier requests.
		await first.read(ping).refresh();
		if (order === 'before') {
			title = 'published';
			await first.publish(todos, undefined, rows(title));
			expect(one.getSnapshot().value?.[0]?.title).toBe('published');
		}
		title = 'newer on server';
		const other = two.refresh();
		await second.read(ping).refresh();
		release.resolve();
		if (order === 'after') {
			await sampled.promise;
			await first.publish(todos, undefined, rows('latest local'));
		}
		await Promise.all([a, b, other]);
		expect(samples).toEqual(['initial', 'A', 'newer on server']);
		expect([one, two].map((h) => h.getSnapshot().value?.[0]?.title)).toEqual([
			order === 'after' ? 'latest local' : title,
			title,
		]);
	},
);

it('pauses the missing marker timeout until a listener returns', async () => {
	vi.useFakeTimers();
	const transport = vi.fn<Transport>(async () => ok(2));
	const { h, send, start } = stream(transport);
	const stop = await start('0');
	cleanup.push(h.subscribe(() => {}));
	await vi.advanceTimersByTimeAsync(0);
	const marker = transport.mock.calls[0]![0].marker!;
	await send({ event: 1, cursor: '1' });
	stop();
	await vi.advanceTimersByTimeAsync(60_000);
	expect(transport).toHaveBeenCalledTimes(1);
	await start('1');
	await send({ event: 2, cursor: '2' });
	await send({ marker, cursor: '3' });
	await send({ event: 3, cursor: '4' });
	await vi.advanceTimersByTimeAsync(31_000);
	expect(transport).toHaveBeenCalledTimes(1);
	expect(h.getSnapshot().value).toBe(3);
});

it('orders a successful read made while disconnected against the resumed events', async () => {
	const transport = vi.fn<Transport>(async () => ok(4));
	const { h, send, start } = stream(transport);
	cleanup.push(h.subscribe(() => {}, { fetch: false }));
	const stop = await start('0');
	await send({ event: 1, cursor: '1' });
	stop();
	await h.refresh();
	const marker = transport.mock.calls[0]![0].marker;
	expect(marker).toEqual(expect.any(String));
	await start('1');
	await send({ event: 2, cursor: '2' });
	expect(h.getSnapshot().value).toBe(4);
	await send({ event: 4, cursor: '3' });
	await send({ marker: marker!, cursor: '4' });
	await send({ event: 5, cursor: '5' });
	expect(h.getSnapshot().value).toBe(5);
	expect(transport).toHaveBeenCalledTimes(1);
});
