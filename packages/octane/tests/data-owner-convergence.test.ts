import { expect, it, vi } from 'vitest';
import {
	createDataOwner,
	createDataStore,
	createReplica,
	feed,
	listen,
	read,
	receive,
	write,
	type DataReply,
	type StandardSchema,
} from '../src/data/index.js';
import { Todo } from './_data-todos.js';

const output: StandardSchema<unknown, number> = {
	'~standard': {
		version: 1,
		vendor: 'test',
		validate: (value) =>
			typeof value === 'number' ? { value } : { issues: [{ message: 'number expected' }] },
	},
};

const update = write({ name: 'update', input: output, invalidates: ['item'] });
const marker = read({ name: 'marker', output, persist: false });
const list = read({ name: 'list', output: Todo.list, tags: ['item'], fresh: 60_000 });

/** `count` replicas of one owner, all live on a feed that invalidates `item`, all showing `0`. */
async function setup(
	count = 2,
	fresh = 60_000,
	itemOutput = output,
	expire = Infinity,
	lastEvent = output,
	followedWrite = update,
) {
	const item = read({
		name: 'item',
		output: itemOutput,
		tags: ['item'],
		fresh,
		expire,
		persist: false,
		cancel: true,
	});
	const changes = feed({
		name: 'changes',
		event: output,
		covers: ['item'],
		changes: () => ({ invalidates: ['item'] }),
	});
	const contracts = [item, changes, followedWrite, marker, list];
	const change = Promise.withResolvers<number | void>();
	const received = Array.from({ length: count }, () => [] as unknown[]);
	const requests: Array<ReturnType<typeof Promise.withResolvers<DataReply>>> = [];
	const lists: typeof requests = [];
	const refreshed: { name: string; input: unknown; value: number }[] = [];
	const owner = createDataOwner({
		contracts: itemOutput === output ? contracts : undefined,
		async transport({ name }) {
			if (name === update.name && refreshed.length) return { ok: true, value: 1, refreshed };
			if (name !== item.name && name !== list.name) return { ok: true, value: 1 };
			const reply = Promise.withResolvers<DataReply>();
			(name === list.name ? lists : requests).push(reply);
			return reply.promise;
		},
		async *listen(_, signal) {
			yield {};
			const events = (await change.promise) ?? 1;
			for (let event = 1; event <= events; event++) yield { event };
			if (!signal.aborted)
				await new Promise<void>((done) =>
					signal.addEventListener('abort', () => done(), { once: true }),
				);
		},
	});
	const channels = Array.from({ length: count }, () => new MessageChannel());
	const fail = () => {
		throw Error('Unexpected fallback');
	};
	const delayed = new Map<number, Promise<void>>();
	let delayedValues: Promise<void> | undefined;
	const connect = ({ port1, port2 }: MessageChannel, i: number, seed?: string) => {
		owner.connect(port1);
		return createReplica(
			{
				postMessage: (message) => port2.postMessage(message),
				addEventListener: (type, listener) =>
					port2.addEventListener(type, async (event) => {
						const waiting = delayed.get(i);
						if (waiting) await waiting;
						const message = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
						if (message.t === 'value' && delayedValues) await delayedValues;
						if (message.t === 'reply') received[i]!.push(message.reply.value);
						listener(event);
					}),
				start: () => port2.start(),
			},
			{ contracts, fallbackOwner: fail, seed },
		);
	};
	const stores = channels.map((channel, i) => connect(channel, i));
	const stops: Array<() => void> = [];
	const reads = stores.map((s) => s.read(item));
	const snapshots = () => reads.map((r) => r.getSnapshot());
	const dispose = async () => {
		for (const stop of stops) stop();
		await Promise.all(stores.map((s) => s.dispose()));
		for (const { port1, port2 } of channels) {
			owner.disconnect(port1);
			port1.close();
			port2.close();
		}
	};
	try {
		const feeds = stores.map((s, i) =>
			listen(s, i === count - 1 ? { ...changes, event: lastEvent } : changes),
		);
		for (const f of feeds) stops.push(f.subscribe(() => {}));
		await vi.waitFor(() =>
			expect(feeds.map((f) => f.getSnapshot().status)).toEqual(stores.map(() => 'live')),
		);
		for (const r of reads) stops.push(r.subscribe(() => {}));
		await vi.waitFor(() => expect(requests).toHaveLength(1));
		requests[0]!.resolve({ ok: true, value: 0 });
		await vi.waitFor(() =>
			expect(snapshots().map((s) => [s.value, s.refreshing])).toEqual(stores.map(() => [0, false])),
		);
	} catch (error) {
		await dispose();
		throw error;
	}
	/** Answers request `i` with `i`, and returns the replica that shows it. */
	const answer = async (i: number) => {
		requests[i]!.resolve({ ok: true, value: i });
		let shown = -1;
		await vi.waitFor(() => {
			shown = snapshots().findIndex((s) => s.value === i && !s.refreshing);
			expect(shown).not.toBe(-1);
		});
		return shown;
	};
	/** Every replica settles on `value`, fresh, and none asks again. */
	const converged = async (value: number) => {
		await vi.waitFor(() =>
			expect(snapshots().map((s) => [s.value, s.stale, s.refreshing])).toEqual(
				stores.map(() => [value, false, false]),
			),
		);
		const sent = requests.length;
		await Promise.all(stores.map((s) => s.prefetch(item, undefined)));
		expect(requests).toHaveLength(sent);
	};
	/** Each port delivers in order. The owner has both reloads when both markers return. */
	const reloading = async () => {
		await vi.waitFor(() => expect(snapshots().every((s) => s.refreshing)).toBe(true));
		await Promise.all(stores.map((s) => s.prefetch(marker, undefined)));
	};
	const holdDelivery = (index = 1) => {
		const resume = Promise.withResolvers<void>();
		delayed.set(index, resume.promise);
		return resume.resolve;
	};
	/** Let the first tab start reloading before the second hears of the change. */
	const delaySecond = async (cause: string) => {
		const resume = holdDelivery();
		if (cause === 'feed event') change.resolve();
		else await stores[0]!.write(update, 1);
		await vi.waitFor(() => expect(requests).toHaveLength(2));
		return resume;
	};
	return {
		stores,
		addReplica(seed?: string) {
			const channel = new MessageChannel();
			channels.push(channel);
			received.push([]);
			const store = connect(channel, stores.length, seed);
			stores.push(store);
			reads.push(store.read(item));
		},
		reads,
		requests,
		received,
		lists,
		refreshed,
		stops,
		change,
		item,
		snapshots,
		answer,
		converged,
		dispose,
		reloading,
		delaySecond,
		holdDelivery,
		holdPeerValues() {
			const resume = Promise.withResolvers<void>();
			delayedValues = resume.promise;
			return resume.resolve;
		},
		stopFirstFeed: stops[0]!,
		stopFirstRead: stops[count]!,
		stopLastRead: stops.at(-1)!,
	};
}

it.each(['feed event', 'confirmed write'])('shares one reload after the same %s', async (cause) => {
	const env = await setup();
	try {
		if (cause === 'feed event') env.change.resolve();
		else await env.stores[0]!.write(update, 1);
		await env.reloading();
		expect(env.requests).toHaveLength(2);
		await env.answer(1);
		await env.converged(1);
	} finally {
		await env.dispose();
	}
});

it('takes a newer refresh after a paused reader accepts a seed rendered after a write', async () => {
	const env = await setup();
	const server = createDataStore({ transport: async () => ({ ok: true, value: 1 }) });
	const start = Date.now();
	const now = vi.spyOn(Date, 'now').mockReturnValue(start);
	try {
		for (const r of env.reads) env.stops.push(r.subscribe(() => {}, { fetch: false }));
		env.stopFirstRead();
		env.stopLastRead();
		await env.stores[0]!.write(update, 1);
		await vi.waitFor(() => expect(env.snapshots()[1]!.stale).toBe(true));
		now.mockReturnValue(start + 1_000);
		await server.prefetch(env.item, undefined);
		now.mockReturnValue(start + 2_000);
		const fresh = env.reads[0]!.refresh();
		await vi.waitFor(() => expect(env.requests).toHaveLength(2));
		now.mockReturnValue(start + 3_000);
		env.addReplica(server.dehydrate());
		await vi.waitFor(() => expect(env.snapshots().map((s) => s.value)).toEqual([0, 1, 1]));
		env.requests[1]!.resolve({ ok: true, value: 2 });
		await fresh;
		await env.converged(2);
	} finally {
		now.mockRestore();
		await server.dispose();
		await env.dispose();
	}
});

it('sends each tab one reply when a burst of feed events rejoins the same reload', async () => {
	const env = await setup();
	try {
		env.change.resolve(3);
		await env.reloading();
		env.requests.at(-1)!.resolve({ ok: true, value: 42 });
		await env.converged(42);
		expect(env.received.map((values) => values.filter((v) => v === 42))).toEqual([[42], [42]]);
	} finally {
		await env.dispose();
	}
});

function holdValidation(target: number) {
	const release = Promise.withResolvers<void>();
	const validating = vi.fn(() => release.promise);
	const itemOutput: typeof output = {
		'~standard': {
			...output['~standard'],
			validate: async (value) => {
				if (value === target) await validating();
				return output['~standard'].validate(value);
			},
		},
	};
	return { itemOutput, release, validating };
}

it.for(['paused', 'failed', 'cancelled'])(
	'takes a peer value when the previous value expires during validation (reload: %s)',
	async (reload, { onTestFinished }) => {
		vi.useFakeTimers();
		onTestFinished(() => {
			vi.useRealTimers();
		});
		const { itemOutput, release, validating } = holdValidation(1);
		const env = await setup(2, 10_000, itemOutput, 10_000);
		try {
			env.stops.push(env.reads[1]!.subscribe(() => {}, { fetch: false }));
			env.stopFirstRead();
			if (reload === 'paused') env.stopLastRead();
			vi.advanceTimersByTime(5_000);
			const fresh = env.reads[0]!.refresh();
			await vi.waitFor(() => expect(env.requests).toHaveLength(2));
			env.requests[1]!.resolve({ ok: true, value: 1 });
			await vi.waitFor(() => expect(validating).toHaveBeenCalledTimes(2));
			vi.advanceTimersByTime(5_000);
			expect(env.snapshots()[1]!.value).toBeUndefined();
			if (reload !== 'paused') {
				await vi.waitFor(() => expect(env.requests).toHaveLength(3));
				if (reload === 'cancelled') env.stopLastRead();
				else {
					env.requests[2]!.reject(new Error('offline'));
					await vi.waitFor(() => expect(env.snapshots()[1]!.error).toBeTruthy());
				}
			}
			release.resolve();
			await fresh;
			await env.stores[1]!.read(marker).refresh();
			expect(env.snapshots()[1]!.value).toBe(1);
		} finally {
			release.resolve();
			await env.dispose();
		}
	},
);

it('keeps the last good list in an idle tab when a peer reply fails its entity selector', async () => {
	const first = { id: 'first', title: 'First', done: false };
	const last = { ...first, id: 'last' };
	const bad = { ...first, id: 'bad' };
	const item = read({
		name: 'selected-list',
		output: Todo.list,
		entities(rows) {
			if (rows.some((row) => row.id === bad.id)) throw Error('bad row');
			return Todo.from(rows);
		},
	});
	let next = bad;
	const owner = createDataOwner({
		transport: async ({ name }) => ({ ok: true, value: name === item.name ? [next] : 1 }),
	});
	const channels = [new MessageChannel(), new MessageChannel()];
	const stores = channels.map(({ port1, port2 }) => {
		owner.connect(port1);
		return createReplica(port2, { contracts: [item, marker] });
	});
	const receiver = stores[0]!;
	const caller = stores[1]!.read(item);
	const start = Date.now();
	const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
	try {
		await receiver.publish(item, undefined, [first]);
		await receiver.read(marker).refresh();
		clock.mockReturnValue(start + 1_000);
		await expect(caller.refresh()).rejects.toThrow('bad row');
		// A marker exchange drains the owner's earlier replies on the receiving port.
		await receiver.read(marker).refresh();
		expect(receiver.read(item).getSnapshot().value).toEqual([first]);

		next = last;
		clock.mockReturnValue(start + 2_000);
		await caller.refresh();
		await vi.waitFor(() => expect(receiver.read(item).getSnapshot().value).toEqual([last]));
	} finally {
		clock.mockRestore();
		await Promise.all(stores.map((store) => store.dispose()));
		for (const { port1, port2 } of channels) {
			owner.disconnect(port1);
			port1.close();
			port2.close();
		}
	}
});

it.each(['peer', 'failure', 'refresh', 'invalidate', 'receive', 'publish', 'publish first'])(
	'keeps a peer value across a failed prefetch or refresh (%s)',
	async (first) => {
		const publication = holdValidation(42);
		const env = await setup(
			2,
			60_000,
			first.startsWith('publish') ? publication.itemOutput : output,
		);
		const start = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			env.addReplica();
			const reader = env.stores[2]!;
			const waiting = reader.prefetch(env.item, undefined);
			await reader.read(marker).refresh();
			reader.invalidate(['item']);
			await reader.read(marker).refresh();
			const fail = async () => {
				env.requests[2]!.reject(new Error('offline'));
				await waiting;
			};
			if (first === 'failure') {
				await fail();
				expect(env.snapshots()[2]).toMatchObject({ status: 'error', error: new Error('offline') });
			}
			now.mockReturnValue(start + 1);
			const publishing =
				first === 'publish first' ? reader.publish(env.item, undefined, 42) : undefined;
			const fresh = env.reads[0]!.refresh();
			await vi.waitFor(() => expect(env.requests).toHaveLength(4));
			await env.answer(3);
			await fresh;
			await reader.read(marker).refresh();
			if (first !== 'peer' && first !== 'failure') {
				let settled = false;
				if (first === 'invalidate') reader.invalidate(['item']);
				if (first === 'receive') receive(reader, [{ invalidates: ['item'] }]);
				if (first === 'publish' || publishing) {
					const pending = publishing ?? reader.publish(env.item, undefined, 42);
					await reader.read(marker).refresh();
					publication.release.reject(new Error('invalid'));
					await expect(pending).rejects.toThrow();
				}
				const next =
					first === 'refresh' ? env.reads[2]!.refresh() : reader.prefetch(env.item, undefined);
				const refresh = next.then(() => (settled = true));
				await reader.read(marker).refresh();
				expect(settled).toBe(false);
				env.requests[4]!.reject(new Error('offline'));
				await Promise.all([waiting, refresh]);
				expect(env.snapshots()[2]).toMatchObject({
					value: 3,
					stale: true,
					error: new Error('offline'),
				});
				return;
			}
			if (first === 'peer') await fail();
			await env.converged(3);
			expect(env.snapshots()[2]!.error).toBeUndefined();
		} finally {
			now.mockRestore();
			await env.dispose();
		}
	},
);

it.each(['prefetch', 'refresh', 'subscribe', 'invalidate'])(
	'keeps a peer value when a caller retries with %s before validation finishes',
	async (method) => {
		const env = await setup(2, 60_000, { ...output });
		const start = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			env.addReplica();
			const reader = env.stores[2]!;
			const waiting = reader.prefetch(env.item, undefined);
			await reader.read(marker).refresh();
			reader.invalidate(['item']);
			await reader.read(marker).refresh();
			now.mockReturnValue(start + 1);
			const peer = env.reads[0]!.refresh();
			await vi.waitFor(() => expect(env.requests).toHaveLength(4));
			await env.answer(3);
			await peer;
			await reader.read(marker).refresh();
			const settled = vi.fn();
			const retry = reader.prefetch(env.item, undefined).then(() => {
				if (method === 'subscribe') {
					env.stops.push(env.reads[2]!.subscribe(() => {}));
					return;
				}
				if (method === 'invalidate') reader.invalidate(['item']);
				const next =
					method === 'refresh' ? env.reads[2]!.refresh() : reader.prefetch(env.item, undefined);
				return next.then(settled);
			});
			env.requests[2]!.reject(new Error('offline'));
			await vi.waitFor(() => expect(env.requests).toHaveLength(5));
			expect(settled).not.toHaveBeenCalled();
			env.requests[4]!.reject(new Error('retry failed'));
			await Promise.all([waiting, retry]);
			await reader.read(marker).refresh();
			expect(env.snapshots()[2]).toMatchObject({
				value: 3,
				stale: true,
				error: new Error('retry failed'),
			});
		} finally {
			now.mockRestore();
			await env.dispose();
		}
	},
);

it.each([
	['prefetch', 'failure'],
	['refresh', 'failure'],
	['prefetch', 'success'],
	['refresh', 'success'],
] as const)(
	'keeps the newest peer value when a subscriber calls %s after %s',
	async (method, outcome) => {
		const env = await setup(2, 0);
		const start = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			env.stopLastRead();
			const reader = env.stores[1]!;
			const handle = env.reads[1]!;
			let retry: Promise<void> | undefined;
			env.stops.push(
				handle.subscribe(
					() => {
						const { error, value, refreshing } = handle.getSnapshot();
						if (!retry && (error || value === 2) && !refreshing)
							retry =
								method === 'refresh' ? handle.refresh() : reader.prefetch(env.item, undefined);
					},
					{ fetch: false },
				),
			);
			const waiting = reader.prefetch(env.item, undefined);
			await reader.read(marker).refresh();
			reader.invalidate(['item']);
			await reader.read(marker).refresh();
			const latest = outcome === 'success' ? 4 : 3;
			for (let i = 3; i <= latest; i++) {
				now.mockReturnValue(start + i);
				const peer = env.reads[0]!.refresh();
				await vi.waitFor(() => expect(env.requests).toHaveLength(i + 1));
				await env.answer(i);
				await peer;
				await reader.read(marker).refresh();
			}
			if (outcome === 'success') env.requests[2]!.resolve({ ok: true, value: 2 });
			else env.requests[2]!.reject(new Error('offline'));
			await vi.waitFor(() => expect(env.requests).toHaveLength(latest + 2));
			expect(handle.getSnapshot()).toMatchObject({ value: latest, stale: true, refreshing: true });
			env.requests[latest + 1]!.reject(new Error('retry failed'));
			await Promise.all([waiting, retry]);
			expect(handle.getSnapshot()).toMatchObject({
				value: latest,
				stale: true,
				error: new Error('retry failed'),
			});
		} finally {
			now.mockRestore();
			await env.dispose();
		}
	},
);

it.each(['local', 'remote'])(
	'keeps a peer read ordered after a %s write in the same millisecond',
	async (origin) => {
		const result = holdValidation(1);
		const slow = { ...update, output: result.itemOutput };
		const env = await setup(1, 60_000, { ...output }, Infinity, output, slow);
		const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		try {
			env.stopFirstRead();
			env.addReplica();
			const reader = env.stores[1]!;
			const waiting = reader.prefetch(env.item, undefined);
			await reader.read(marker).refresh();
			const writing = origin === 'local' ? reader.write(slow, 1) : env.stores[0]!.write(update, 1);
			await vi.waitFor(() => expect(result.validating).toHaveBeenCalled());
			const peer = env.reads[0]!.refresh();
			await env.stores[0]!.read(marker).refresh();
			env.requests.at(-1)!.resolve({ ok: true, value: 43 });
			await peer;
			await reader.read(marker).refresh();

			result.release.resolve();
			await writing;
			await reader.read(marker).refresh();
			env.requests.at(-1)!.reject(new Error('offline'));
			await waiting;
			expect(env.snapshots()[1]).toMatchObject({ status: 'ready', value: 43 });
		} finally {
			result.release.resolve();
			now.mockRestore();
			await env.dispose();
		}
	},
);

it.each(['before', 'during', 'before with a pending publication'])(
	'keeps a newer peer read across validation of a confirmed write (%s)',
	async (phase) => {
		const result = holdValidation(1);
		const { itemOutput, release, validating } = holdValidation(42);
		const env = await setup(2, 60_000, itemOutput);
		const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		try {
			env.stopLastRead();
			const reader = env.stores[0]!;
			reader.invalidate(['item']);
			const waiting = reader.prefetch(env.item, undefined);
			await reader.read(marker).refresh();
			const publishing =
				phase === 'before with a pending publication'
					? reader.publish(env.item, undefined, 42)
					: undefined;
			if (publishing) now.mockReturnValue(Date.now() + 5);
			env.refreshed.push({ name: 'item', input: undefined, value: 42 });
			const writing = reader.write({ ...update, output: result.itemOutput }, 1);
			await vi.waitFor(() => expect(result.validating).toHaveBeenCalled());
			if (phase === 'during') result.release.resolve();
			await env.stores[1]!.read(marker).refresh();
			const index = env.requests.length;
			const peer = env.reads[1]!.refresh();
			await vi.waitFor(() => expect(env.requests).toHaveLength(index + 1));
			await env.answer(index);
			await peer;
			await reader.read(marker).refresh();
			result.release.resolve();
			await writing;
			await vi.waitFor(() => expect(validating).toHaveBeenCalled());
			await reader.read(marker).refresh();
			if (publishing) {
				expect(env.snapshots()[0]).toMatchObject({ value: index, stale: true });
				expect(env.requests).toHaveLength(index + 2);
				env.requests[index + 1]!.resolve({ ok: true, value: index });
			}
			await waiting;
			expect(env.snapshots()[0]).toMatchObject({ value: index, stale: false });
			release.resolve();
			await publishing;
			await reader.read(marker).refresh();
			await env.converged(index);
		} finally {
			now.mockRestore();
			result.release.resolve();
			release.resolve();
			await env.dispose();
		}
	},
);

it.each([
	['older', 'missing', 'none'],
	['older', 'offline', 'none'],
	['newer', 'missing', 'none'],
	['newer', 'offline', 'none'],
	['older', 'missing', 'invalidate'],
	['older', 'missing', 'refresh'],
	['newer', 'missing', 'invalidate'],
	['newer', 'missing', 'refresh'],
] as const)(
	'orders %s peer data against a failed first prefetch (%s, replacement: %s)',
	async (order, failure, replacement) => {
		const env = await setup(1);
		const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		const deliver = env.holdPeerValues();
		try {
			env.addReplica();
			const reader = env.stores[1]!;
			await reader.read(marker).refresh();
			const send = async () => {
				const peer = env.reads[0]!.refresh();
				await env.stores[0]!.read(marker).refresh();
				env.requests.at(-1)!.resolve({ ok: true, value: 10 });
				await peer;
			};
			if (order === 'older') await send();
			// On cancellation or transport failure there is no dated owner reply.
			const dated = failure === 'missing' && replacement === 'none';
			if (!dated) now.mockReturnValue(Date.now() + 10);
			const waiting = reader.prefetch(env.item, undefined);
			await reader.read(marker).refresh();
			const first = env.requests.at(-1)!;
			if (!dated) now.mockReturnValue(Date.now() + 10);
			if (order === 'newer') await send();
			deliver();
			await reader.read(marker).refresh();
			if (replacement === 'invalidate') {
				reader.invalidate(['item']);
				await reader.read(marker).refresh();
				reader.invalidate(['item']);
			} else if (replacement === 'refresh') void env.reads[1]!.refresh();
			await reader.read(marker).refresh();
			const local = replacement === 'none' ? first : env.requests.at(-1)!;
			if (failure === 'missing') local.resolve({ ok: false, code: 'missing' });
			else local.reject(new Error('offline'));
			await waiting;
			expect(env.snapshots()[1]).toMatchObject({
				status: order === 'older' ? 'error' : 'ready',
				value: order === 'older' ? undefined : 10,
				error: failure === 'missing' ? { code: 'missing' } : new Error('offline'),
			});
		} finally {
			deliver();
			now.mockRestore();
			await env.dispose();
		}
	},
);

it('keeps an older peer list out of a failed refresh replacing the first prefetch', async () => {
	const env = await setup(1);
	const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
	const deliver = env.holdPeerValues();
	try {
		env.addReplica();
		const [peer, reader] = env.stores;
		await reader!.read(marker).refresh();
		const older = peer!.read(list).refresh();
		await peer!.read(marker).refresh();
		env.lists[0]!.resolve({ ok: true, value: [{ id: 'a', title: 'Old', done: false }] });
		await older;
		now.mockReturnValue(Date.now() + 10);
		const waiting = reader!.prefetch(list, undefined);
		await reader!.read(marker).refresh();
		deliver();
		await reader!.read(marker).refresh();
		const refresh = reader!.read(list).refresh();
		await reader!.read(marker).refresh();
		env.lists[2]!.resolve({ ok: false, code: 'missing' });
		await Promise.all([waiting, refresh]);
		expect(reader!.read(list).getSnapshot()).toMatchObject({
			status: 'error',
			value: undefined,
			error: { code: 'missing' },
		});
	} finally {
		deliver();
		now.mockRestore();
		await env.dispose();
	}
});

it.each(['first read', 'after forget', 'interrupted first read', 'late write', 'feed', 'publish'])(
	'keeps an earlier seed out of a prefetch and offers a newer result back (%s)',
	async (when) => {
		const env = await setup(1);
		const page = createDataStore({ transport: async () => ({ ok: true, value: 43 }) });
		const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		try {
			env.addReplica();
			const reader = env.stores[1]!;
			let deliver;
			if (when === 'late write') {
				env.stopFirstRead();
				await reader.read(marker).refresh();
				deliver = env.holdDelivery();
				await env.stores[0]!.write(update, 1);
				now.mockReturnValue(Date.now() + 1_000);
			}
			await page.prefetch(env.item, undefined);
			now.mockReturnValue(Date.now() + 1_000);
			if (when === 'after forget') {
				await reader.publish(env.item, undefined, 99);
				await reader.forget(env.item, undefined);
			}
			const waiting = reader.prefetch(env.item, undefined);
			deliver?.();
			await reader.read(marker).refresh();
			env.addReplica(page.dehydrate());
			await env.stores[2]!.read(marker).refresh();
			await reader.read(marker).refresh();
			if (when === 'feed' || when === 'publish') {
				now.mockReturnValue(Date.now() + 1_000);
				if (when === 'feed') receive(reader, [{ read: env.item, value: 44 }]);
				else await reader.publish(env.item, undefined, 44);
				await waiting;
				await reader.read(marker).refresh();
				await env.stores[2]!.read(marker).refresh();
				expect(
					env
						.snapshots()
						.slice(1)
						.map((s) => s.value),
				).toEqual([44, 44]);
				return;
			}
			if (when === 'interrupted first read') {
				reader.invalidate(['item']);
				await reader.read(marker).refresh();
			}
			env.requests.at(-1)!.reject(new Error('offline'));
			await waiting;
			expect(env.snapshots()[1]).toMatchObject({ value: undefined, error: new Error('offline') });
		} finally {
			now.mockRestore();
			await page.dispose();
			await env.dispose();
		}
	},
);

it.each(['feed then refresh', 'feed then prefetch', 'publish then refresh'])(
	'offers the replacement to an older tab before a prefetch caller retries (%s)',
	async (when) => {
		const env = await setup(1, 0);
		const page = createDataStore({ transport: async () => ({ ok: true, value: 43 }) });
		const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		try {
			await page.prefetch(env.item, undefined);
			now.mockReturnValue(Date.now() + 1_000);
			env.addReplica();
			const reader = env.stores[1]!;
			const handle = env.reads[1]!;
			env.stops.push(handle.subscribe(() => {}));
			await reader.read(marker).refresh();
			env.addReplica(page.dehydrate());
			await env.stores[2]!.read(marker).refresh();
			await reader.read(marker).refresh();

			const waiting = reader.prefetch(env.item, undefined);
			const published = when === 'publish then refresh' && reader.publish(env.item, undefined, 44);
			const joined = published ? reader.prefetch(env.item, undefined) : waiting;
			const retry = joined.then(() =>
				when === 'feed then prefetch' ? reader.prefetch(env.item, undefined) : handle.refresh(),
			);
			if (!published) receive(reader, [{ read: env.item, value: 44 }]);
			await published;
			await waiting;
			await reader.read(marker).refresh();
			await env.stores[2]!.read(marker).refresh();
			expect(handle.getSnapshot()).toMatchObject({ value: 44, refreshing: true });
			expect(env.snapshots()[2]!.value).toBe(44);
			env.requests.at(-1)!.reject(new Error('offline'));
			await retry;
			expect(handle.getSnapshot()).toMatchObject({ value: 44, error: new Error('offline') });
			expect(env.snapshots()[2]!.value).toBe(44);
		} finally {
			now.mockRestore();
			await page.dispose();
			await env.dispose();
		}
	},
);

it.each(['prefetch', 'refresh'])('shows a newer seed as soon as %s returns', async (method) => {
	const env = await setup(1);
	const server = createDataStore({ transport: async () => ({ ok: true, value: 43 }) });
	const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
	try {
		const reader = env.stores[0]!;
		const handle = env.reads[0]!;
		if (method === 'prefetch') reader.invalidate(['item']);
		const waiting = method === 'prefetch' ? reader.prefetch(env.item, undefined) : handle.refresh();
		await reader.read(marker).refresh();
		now.mockReturnValue(Date.now() + 1_000);
		await server.prefetch(env.item, undefined);
		env.addReplica(server.dehydrate());
		await env.stores[1]!.read(marker).refresh();
		await reader.read(marker).refresh();
		env.requests[1]!.reject(new Error('offline'));
		await waiting;
		expect(handle.getSnapshot()).toMatchObject({ value: 43, stale: false, error: undefined });
	} finally {
		now.mockRestore();
		await server.dispose();
		await env.dispose();
	}
});

it('offers a newer local value before the prefetch caller can retry', async () => {
	const env = await setup(1);
	const page = createDataStore({ transport: async () => ({ ok: true, value: 10 }) });
	const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
	try {
		const reader = env.stores[0]!;
		await page.prefetch(env.item, undefined);
		now.mockReturnValue(Date.now() + 1_000);
		await reader.publish(env.item, undefined, 20);
		env.stopFirstRead();
		now.mockReturnValue(Date.now() + 65_000);
		env.stops.push(env.reads[0]!.subscribe(() => {}));
		await reader.read(marker).refresh();
		env.addReplica(page.dehydrate());
		await env.stores[1]!.read(marker).refresh();
		await reader.read(marker).refresh();
		const waiting = reader.prefetch(env.item, undefined);
		env.requests[1]!.reject(new Error('offline'));
		await waiting;
		const retry = reader.prefetch(env.item, undefined);
		await reader.read(marker).refresh();
		await env.stores[1]!.read(marker).refresh();
		expect(env.snapshots().map((s) => s.value)).toEqual([20, 20]);
		env.requests[2]!.reject(new Error('offline'));
		await retry;
	} finally {
		now.mockRestore();
		await page.dispose();
		await env.dispose();
	}
});

it.each(['write', 'late prefetch', 'invalidation', 'failure'])(
	'keeps a newer seed across prefetch replacement or failure (%s)',
	async (replacement) => {
		const result = holdValidation(1);
		const { itemOutput, release, validating } = holdValidation(42);
		const env = await setup(1, 60_000, {
			'~standard': {
				...output['~standard'],
				validate: (value) => (value === 42 ? itemOutput : output)['~standard'].validate(value),
			},
		});
		const server = createDataStore({ transport: async () => ({ ok: true, value: 43 }) });
		const start = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			const reader = env.stores[0]!;
			reader.invalidate(['item']);
			let waiting =
				replacement === 'late prefetch' ? undefined : reader.prefetch(env.item, undefined);
			await reader.read(marker).refresh();
			let writing;
			if (replacement === 'late prefetch') {
				env.refreshed.push({ name: 'item', input: undefined, value: 42 });
				writing = reader.write({ ...update, output: result.itemOutput }, 1);
				await vi.waitFor(() => expect(result.validating).toHaveBeenCalled());
			} else if (replacement === 'write') {
				env.refreshed.push({ name: 'item', input: undefined, value: 42 });
				await reader.write(update, 1);
				await vi.waitFor(() => expect(validating).toHaveBeenCalled());
			} else if (replacement === 'invalidation') {
				reader.invalidate(['item']);
				await reader.read(marker).refresh();
			}
			now.mockReturnValue(start + 1_000);
			await server.prefetch(env.item, undefined);
			env.addReplica(server.dehydrate());
			await env.stores[1]!.read(marker).refresh();
			await reader.read(marker).refresh();
			if (writing) {
				waiting = reader.prefetch(env.item, undefined);
				result.release.resolve();
				await writing;
				await vi.waitFor(() => expect(validating).toHaveBeenCalled());
				await reader.read(marker).refresh();
			}
			if (replacement === 'failure') {
				env.requests.at(-1)!.reject(new Error('offline'));
				await waiting;
				await reader.read(marker).refresh();
				expect(env.snapshots()[0]).toMatchObject({ value: 43, stale: false, error: undefined });
				return;
			}
			if (replacement === 'invalidation') {
				now.mockReturnValue(start + 2_000);
				reader.invalidate(['item']);
				await reader.read(marker).refresh();
				env.requests.at(-1)!.reject(new Error('offline'));
				await waiting;
				expect(env.snapshots()[0]).toMatchObject({
					value: 43,
					stale: true,
					error: new Error('offline'),
				});
				return;
			}
			expect(env.snapshots()[0]).toMatchObject({ value: 43, stale: false });
			await waiting;
			now.mockReturnValue(start + 2_000);
			release.resolve();
			await reader.read(marker).refresh();
			await env.converged(43);
		} finally {
			result.release.resolve();
			release.resolve();
			now.mockRestore();
			await server.dispose();
			await env.dispose();
		}
	},
);

it.each(['before', 'after'])(
	'keeps a peer value across a late feed when prefetch joins %s the reply',
	async (join) => {
		const event = holdValidation(1);
		const env = await setup(2, 60_000, { ...output }, Infinity, event.itemOutput);
		try {
			env.stopFirstRead();
			if (join === 'before') env.stopLastRead();
			const reader = env.stores[1]!;
			reader.invalidate(['item']);
			let waiting = join === 'before' ? reader.prefetch(env.item, undefined) : undefined;
			await reader.read(marker).refresh();
			await reader.write(update, 1);
			await reader.read(marker).refresh();
			env.change.resolve();
			await vi.waitFor(() => expect(event.validating).toHaveBeenCalledOnce());
			const peer = env.reads[0]!.refresh();
			await vi.waitFor(() => expect(env.requests).toHaveLength(4));
			await env.answer(3);
			await peer;
			await reader.read(marker).refresh();
			if (!waiting) {
				waiting = reader.prefetch(env.item, undefined);
				env.stopLastRead();
			}
			event.release.resolve();
			await vi.waitFor(() => expect(env.requests).toHaveLength(5));
			env.requests[4]!.reject(new Error('offline'));
			await waiting;
			await env.converged(3);
		} finally {
			event.release.resolve();
			await env.dispose();
		}
	},
);

it('keeps a read forgotten while validating a peer value after a failed reload', async () => {
	const { itemOutput, release, validating } = holdValidation(2);
	const env = await setup(2, 60_000, itemOutput);
	try {
		env.change.resolve();
		await env.reloading();
		const fresh = env.reads[0]!.refresh();
		await vi.waitFor(() => expect(env.requests).toHaveLength(3));
		env.requests[1]!.reject(new Error('offline'));
		await vi.waitFor(() => expect(env.snapshots()[1]!.error).toBeTruthy());
		env.requests[2]!.resolve({ ok: true, value: 2 });
		await vi.waitFor(() => expect(validating).toHaveBeenCalledTimes(2));
		await env.stores[1]!.forget(env.item, undefined);
		release.resolve();
		await fresh;
		await env.stores[1]!.read(marker).refresh();
		expect(env.snapshots().map((s) => s.value)).toEqual([2, undefined]);
	} finally {
		release.resolve();
		await env.dispose();
	}
});

it.each([
	{ cause: 'feed event', publish: false },
	{ cause: 'confirmed write', publish: false },
	{ cause: 'feed event', publish: true },
	{ cause: 'confirmed write', publish: true },
])(
	'takes a newer refresh during a late $cause reload (same-tick local publish: $publish)',
	async ({ cause, publish }) => {
		const env = await setup();
		const start = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			const resume = await env.delaySecond(cause);
			// The late tab can join the first request unless it has published a newer value.
			if (publish) await env.stores[1]!.publish(env.item, undefined, 2);
			else now.mockReturnValue(start + 15);
			resume();
			await env.reloading();
			const pending = publish ? 2 : 1;
			expect(env.requests).toHaveLength(pending + 1);

			// The first tab refreshes again. Its value reaches the second before the pending reply.
			const fresh = env.reads[0]!.refresh();
			await vi.waitFor(() => expect(env.requests).toHaveLength(pending + 2));
			await env.answer(pending + 1);
			await fresh;
			await env.stores[1]!.read(marker).refresh();
			env.requests[pending]!.resolve({ ok: true, value: pending });
			await env.converged(pending + 1);
		} finally {
			now.mockRestore();
			await env.dispose();
		}
	},
);

it.each(['feed event', 'confirmed write'])(
	'does not keep an independent refresh alive for a late %s',
	async (cause) => {
		const env = await setup();
		const start = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			const resume = await env.delaySecond(cause);
			const first = env.stores[0]!;
			const fresh = env.reads[0]!.refresh();
			now.mockReturnValue(start + 1);
			await vi.waitFor(() => expect(env.requests).toHaveLength(3));
			resume();
			await env.reloading();
			await first.publish(env.item, undefined, 99);
			await fresh;
			await first.read(marker).refresh();
			// The discarded refresh responds anyway. Its old value must not come back via the peer.
			env.requests[2]!.resolve({ ok: true, value: 2 });
			await first.read(marker).refresh();
			expect(env.snapshots()[0]!.value).toBe(99);
			expect(env.requests).toHaveLength(4);
			env.requests[3]!.resolve({ ok: true, value: 99 });
			await env.converged(99);
		} finally {
			now.mockRestore();
			await env.dispose();
		}
	},
);

it.each([
	{ cause: 'feed event', pause: 'in transit' },
	{ cause: 'confirmed write', pause: 'in transit' },
	{ cause: 'feed event', pause: 'last waiter' },
	{ cause: 'feed event', pause: 'validating' },
	{ cause: 'confirmed write', pause: 'validating' },
])('keeps a shared $cause reply when a reader pauses while $pause', async ({ cause, pause }) => {
	const { itemOutput, release, validating } = holdValidation(42);
	const env = await setup(2, 60_000, pause === 'validating' ? itemOutput : output);
	try {
		if (cause === 'feed event') env.change.resolve();
		else await env.stores[0]!.write(update, 1);
		await env.reloading();
		expect(env.requests).toHaveLength(2);
		env.stops.push(env.reads[1]!.subscribe(() => {}, { fetch: false }));
		if (pause === 'last waiter') {
			env.stops.push(env.reads[0]!.subscribe(() => {}, { fetch: false }));
			env.stopFirstRead();
			await env.stores[0]!.read(marker).refresh();
		}
		const resume = pause === 'validating' ? release.resolve : env.holdDelivery();
		env.requests[1]!.resolve({ ok: true, value: 42 });
		if (pause === 'validating') await vi.waitFor(() => expect(validating).toHaveBeenCalledTimes(2));
		else await vi.waitFor(() => expect(env.snapshots()[0]!.value).toBe(42));
		env.stopLastRead();
		resume();
		await env.converged(42);
	} finally {
		release.resolve();
		await env.dispose();
	}
});

it.each(['forget before delivery', 'forget during validation', 'publish', 'receive'])(
	'keeps a newer local change after a late feed and an independent peer refresh (%s)',
	async (edit) => {
		const { itemOutput, release, validating } = holdValidation(2);
		const env = await setup(2, 60_000, itemOutput);
		const start = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			const reader = env.stores[1]!;
			env.stops.push(env.reads[1]!.subscribe(() => {}, { fetch: false }));
			env.stopLastRead();
			const peers = env.holdPeerValues();
			const resume = await env.delaySecond('feed event');
			await env.answer(1);
			const fresh = env.reads[0]!.refresh();
			await vi.waitFor(() => expect(env.requests).toHaveLength(3));
			if (edit.startsWith('forget')) now.mockReturnValue(start + 15);
			resume();
			await vi.waitFor(() => expect(env.snapshots()[1]!.stale).toBe(true));
			peers();
			await vi.waitFor(() => expect(env.snapshots()[1]!.value).toBe(1));
			if (edit === 'forget before delivery') await reader.forget(env.item, undefined);
			if (edit === 'publish') await reader.publish(env.item, undefined, 99);
			if (edit === 'receive') receive(reader, [{ read: env.item, value: 99 }]);
			env.requests[2]!.resolve({ ok: true, value: 2 });
			if (edit === 'forget during validation') {
				await vi.waitFor(() => expect(validating).toHaveBeenCalledTimes(2));
				await reader.forget(env.item, undefined);
			}
			release.resolve();
			await fresh;
			await reader.read(marker).refresh();
			expect(env.snapshots()[1]!.value).toBe(edit.startsWith('forget') ? undefined : 99);
		} finally {
			now.mockRestore();
			release.resolve();
			await env.dispose();
		}
	},
);

it.each([
	['publish', 'none'],
	['forget', 'none'],
	['publish', 'feed'],
	['forget', 'feed'],
	['receive', 'feed'],
	['publish', 'write'],
	['forget', 'write'],
	['receive', 'write'],
])(
	'takes an independent peer refresh started in the same millisecond as a %s (pending change: %s)',
	async (edit, pending) => {
		const env = await setup();
		const start = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			if (pending !== 'none') {
				env.stops.push(env.reads[1]!.subscribe(() => {}, { fetch: false }));
				env.stopLastRead();
				if (pending === 'feed') env.change.resolve();
				else await env.stores[0]!.write(update, 1);
				await vi.waitFor(() => expect(env.snapshots()[1]!.stale).toBe(true));
				await vi.waitFor(() => expect(env.requests).toHaveLength(2));
				now.mockReturnValue(start + 15);
			}
			if (edit === 'forget') await env.stores[1]!.forget(env.item, undefined);
			else if (edit === 'receive') receive(env.stores[1]!, [{ read: env.item, value: 1 }]);
			else await env.stores[1]!.publish(env.item, undefined, 1);
			const before = env.requests.length;
			const fresh = env.reads[0]!.refresh();
			await vi.waitFor(() => expect(env.requests).toHaveLength(before + 1));
			env.requests[before]!.resolve({ ok: true, value: 2 });
			await fresh;
			await env.stores[1]!.read(marker).refresh();
			expect(env.snapshots()[1]!.value).toBe(2);
			await env.converged(2);
		} finally {
			now.mockRestore();
			await env.dispose();
		}
	},
);

it('takes a same-tick refresh shared by other readers when this reader has no feed', async () => {
	const env = await setup(3);
	const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
	try {
		env.stopFirstFeed();
		await env.stores[0]!.publish(env.item, undefined, 1);
		env.change.resolve();
		await vi.waitFor(() =>
			expect(env.snapshots().map((s) => s.refreshing)).toEqual([false, true, true]),
		);
		await Promise.all(env.stores.slice(1).map((s) => s.read(marker).refresh()));
		expect(env.requests).toHaveLength(2);
		env.requests[1]!.resolve({ ok: true, value: 2 });
		await env.converged(2);
	} finally {
		now.mockRestore();
		await env.dispose();
	}
});

it.each(['forget', 'invalidate'])(
	'keeps a local %s when feed validation finishes during peer validation',
	async (edit) => {
		const event = holdValidation(1);
		const peer = holdValidation(1);
		const env = await setup(2, 60_000, peer.itemOutput, Infinity, event.itemOutput);
		try {
			const reader = env.stores[1]!;
			env.stops.push(env.reads[1]!.subscribe(() => {}, { fetch: false }));
			env.stopLastRead();
			env.change.resolve();
			await vi.waitFor(() => expect(event.validating).toHaveBeenCalledOnce());
			await vi.waitFor(() => expect(env.requests).toHaveLength(2));
			env.requests[1]!.resolve({ ok: true, value: 1 });
			await vi.waitFor(() => expect(peer.validating).toHaveBeenCalledTimes(2));
			if (edit === 'forget') await reader.forget(env.item, undefined);
			else reader.invalidate(['item']);
			event.release.resolve();
			await reader.read(marker).refresh();
			peer.release.resolve();
			await reader.read(marker).refresh();
			expect(env.snapshots()[1]!.value).toBe(edit === 'forget' ? undefined : 0);
		} finally {
			event.release.resolve();
			peer.release.resolve();
			await env.dispose();
		}
	},
);

it.for(['in transit', 'validating', 'forget', 'publish', 'receive', 'expiry'])(
	'orders a shared reply after a paused reader takes an earlier peer value (%s)',
	async (pause, { onTestFinished }) => {
		const { itemOutput, release, validating } = holdValidation(2);
		if (pause === 'expiry') {
			vi.useFakeTimers();
			onTestFinished(() => {
				vi.useRealTimers();
			});
		}
		const env = await setup(3, 10_000, pause === 'validating' ? itemOutput : output, 10_000);
		const now = pause === 'expiry' ? undefined : vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		try {
			const second = env.holdDelivery(1);
			const third = env.holdDelivery(2);
			const peers = env.holdPeerValues();
			env.change.resolve();
			await vi.waitFor(() => expect(env.requests).toHaveLength(2));
			await env.answer(1);
			if (pause === 'expiry') vi.advanceTimersByTime(5_000);
			second();
			third();
			await vi.waitFor(() =>
				expect(env.snapshots().map((s) => s.refreshing)).toEqual([false, true, true]),
			);
			peers();
			await Promise.all(env.stores.slice(1).map((s) => s.read(marker).refresh()));
			expect(env.requests).toHaveLength(3);
			env.stops.push(env.reads[2]!.subscribe(() => {}, { fetch: false }));
			if (pause === 'forget' || pause === 'publish' || pause === 'receive') {
				// Once the owner hears the cancellation, it sends the result as a peer value.
				const reader = env.stores[2]!;
				env.stopLastRead();
				await vi.waitFor(() => expect(env.snapshots()[2]!.value).toBe(1));
				if (pause === 'forget') await reader.forget(env.item, undefined);
				else if (pause === 'receive') receive(reader, [{ read: env.item, value: 99 }]);
				else await reader.publish(env.item, undefined, 99);
				await reader.read(marker).refresh();
				await env.answer(2);
				await reader.read(marker).refresh();
				expect(env.snapshots()[2]!.value).toBe(pause === 'forget' ? undefined : 99);
				return;
			}
			const resume = pause === 'validating' ? release.resolve : env.holdDelivery(2);
			env.requests[2]!.resolve({ ok: true, value: 2 });
			if (pause === 'validating')
				await vi.waitFor(() => expect(validating).toHaveBeenCalledTimes(3));
			else await vi.waitFor(() => expect(env.snapshots()[1]!.value).toBe(2));
			env.stopLastRead();
			await vi.waitFor(() => expect(env.snapshots()[2]!.value).toBe(1));
			if (pause === 'expiry') {
				vi.advanceTimersByTime(5_000);
				expect(env.snapshots()[2]!.value).toBeUndefined();
			}
			resume();
			await env.converged(2);
		} finally {
			now?.mockRestore();
			release.resolve();
			await env.dispose();
		}
	},
);

it.each(['in transit', 'validating'])(
	'does not revive an unshared reload cancelled while %s',
	async (pause) => {
		const { itemOutput, release, validating } = holdValidation(42);
		const env = await setup(2, 60_000, pause === 'validating' ? itemOutput : output);
		try {
			env.stopFirstFeed();
			env.change.resolve();
			await vi.waitFor(() => expect(env.requests).toHaveLength(2));
			env.stops.push(env.reads[1]!.subscribe(() => {}, { fetch: false }));
			const resume = pause === 'validating' ? release.resolve : env.holdDelivery();
			env.requests[1]!.resolve({ ok: true, value: 42 });
			if (pause === 'validating')
				await vi.waitFor(() => expect(validating).toHaveBeenCalledTimes(2));
			else await vi.waitFor(() => expect(env.snapshots()[0]!.value).toBe(42));
			env.stopLastRead();
			resume();
			await env.stores[1]!.read(marker).refresh();
			expect(env.snapshots()[1]).toMatchObject({ value: 0, stale: true, refreshing: false });
		} finally {
			release.resolve();
			await env.dispose();
		}
	},
);

it.each(['newer value before pause', 'newer value after pause', 'validation failure'])(
	'lets a paused reader stop waiting for validation: %s',
	async (outcome) => {
		const { itemOutput, release, validating } = holdValidation(42);
		const env = await setup(2, 60_000, itemOutput);
		try {
			env.change.resolve();
			await env.reloading();
			const shown: unknown[] = [];
			env.stops.push(
				env.reads[1]!.subscribe(() => shown.push(env.snapshots()[1]!.value), { fetch: false }),
			);
			env.requests[1]!.resolve({ ok: true, value: 42 });
			await vi.waitFor(() => expect(validating).toHaveBeenCalledTimes(2));
			if (outcome !== 'newer value before pause') env.stopLastRead();
			if (outcome !== 'validation failure') {
				const fresh = env.reads[0]!.refresh();
				await vi.waitFor(() => expect(env.requests).toHaveLength(3));
				await env.answer(2);
				await fresh;
				if (outcome === 'newer value before pause') {
					await env.stores[1]!.read(marker).refresh();
					env.stopLastRead();
				}
				await env.converged(2);
				release.resolve();
			} else release.reject(new Error('invalid'));
			await env.stores[1]!.read(marker).refresh();
			expect(env.snapshots()[1]).toMatchObject({
				value: outcome === 'validation failure' ? 0 : 2,
				refreshing: false,
				error: undefined,
			});
			expect(shown).not.toContain(42);
		} finally {
			release.resolve();
			await env.dispose();
		}
	},
);

it('takes a shared reload when a paused value expires before the change arrives', async ({
	onTestFinished,
}) => {
	vi.useFakeTimers();
	onTestFinished(() => {
		vi.useRealTimers();
	});
	const env = await setup(3, 10_000, output, 10_000);
	try {
		env.stops.push(env.reads[2]!.subscribe(() => {}, { fetch: false }));
		env.stopLastRead();
		vi.advanceTimersByTime(5_000);
		const paused = env.holdDelivery(2);
		env.change.resolve();
		await vi.waitFor(() =>
			expect(env.snapshots().map((s) => s.refreshing)).toEqual([true, true, false]),
		);
		await env.stores[1]!.read(marker).refresh();
		vi.advanceTimersByTime(5_000);
		expect(env.snapshots()[2]!.value).toBeUndefined();
		paused();
		await env.stores[2]!.read(marker).refresh();
		expect(env.requests).toHaveLength(2);
		await env.answer(1);
		await env.converged(1);
	} finally {
		await env.dispose();
	}
});

it.each(['empty', 'seeded'])(
	'shows a shared reload to a paused %s reader without a previous owner request',
	async (initial) => {
		const env = await setup();
		const server = createDataStore({ transport: async () => ({ ok: true, value: 0 }) });
		const start = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			await server.prefetch(env.item, undefined);
			env.addReplica(initial === 'seeded' ? server.dehydrate() : undefined);
			env.stops.push(env.reads[2]!.subscribe(() => {}, { fetch: false }));
			await env.stores[2]!.read(marker).refresh();
			expect(env.snapshots()[2]!.value).toBe(initial === 'seeded' ? 0 : undefined);
			const paused = env.holdDelivery(2);
			const second = await env.delaySecond('confirmed write');
			now.mockReturnValue(start + 15);
			paused();
			await env.stores[2]!.read(marker).refresh();
			second();
			await vi.waitFor(() => expect(env.snapshots()[1]!.refreshing).toBe(true));
			await env.stores[1]!.read(marker).refresh();
			expect(env.requests).toHaveLength(2);
			env.requests[1]!.resolve({ ok: true, value: 42 });
			await env.converged(42);
		} finally {
			now.mockRestore();
			await server.dispose();
			await env.dispose();
		}
	},
);

it.each(['publish', 'invalidation'])(
	'does not replace a paused prefetch with a reload from before a local %s',
	async (change) => {
		const env = await setup(2, 0);
		try {
			env.addReplica();
			const reader = env.stores[2]!;
			env.stops.push(env.reads[2]!.subscribe(() => {}, { fetch: false }));
			await reader.read(marker).refresh();
			const resume = env.holdDelivery(2);
			await env.stores[0]!.write(update, 1);
			await vi.waitFor(() => expect(env.requests).toHaveLength(2));
			if (change === 'publish') await reader.publish(env.item, undefined, 99);
			else receive(reader, [{ invalidates: ['item'] }]);
			const loading = reader.prefetch(env.item, undefined).then(() => env.snapshots()[2]!.value);
			resume();
			await reader.read(marker).refresh();
			env.requests[1]!.resolve({ ok: true, value: 1 });
			await reader.read(marker).refresh();
			expect(env.snapshots()[2]).toMatchObject(
				change === 'publish' ? { value: 99, refreshing: true } : { status: 'pending' },
			);
			env.requests[2]!.resolve({ ok: true, value: 100 });
			expect(await loading).toBe(100);
		} finally {
			await env.dispose();
		}
	},
);

it('keeps a paused read stale when a late change interrupts a newer publish', async () => {
	const { itemOutput, release, validating } = holdValidation(99);
	const env = await setup(3, 60_000, itemOutput);
	const start = Date.now();
	const now = vi.spyOn(Date, 'now').mockReturnValue(start);
	try {
		const reader = env.stores[2]!;
		env.stops.push(env.reads[2]!.subscribe(() => {}, { fetch: false }));
		env.stopLastRead();
		const paused = env.holdDelivery(2);
		env.change.resolve();
		await vi.waitFor(() => expect(env.requests).toHaveLength(2));
		now.mockReturnValue(start + 5);
		const published = reader.publish(env.item, undefined, 99);
		await vi.waitFor(() => expect(validating).toHaveBeenCalledOnce());
		paused();
		await reader.read(marker).refresh();
		release.resolve();
		await published;
		await env.answer(1);
		await reader.read(marker).refresh();
		expect(env.snapshots()[2]).toMatchObject({ value: 0, stale: true });
		env.stops.push(env.reads[2]!.subscribe(() => {}));
		await vi.waitFor(() => expect(env.requests).toHaveLength(3));
		env.requests[2]!.resolve({ ok: true, value: 99 });
		await env.converged(99);
	} finally {
		release.resolve();
		now.mockRestore();
		await env.dispose();
	}
});

it.each([
	['invalidate', 'before'],
	['publish', 'before'],
	['forget', 'before'],
	['invalidate', 'same tick'],
	['publish', 'same tick'],
	['forget', 'same tick'],
	['invalidate', 'after'],
	['publish', 'after'],
	['forget', 'after'],
])('orders a paused reader’s local %s (%s) against a shared reload', async (edit, when) => {
	const env = await setup(3);
	const start = Date.now();
	const now = vi.spyOn(Date, 'now').mockReturnValue(start);
	try {
		const reader = env.stores[2]!;
		env.stops.push(env.reads[2]!.subscribe(() => {}, { fetch: false }));
		env.stopLastRead();
		const change = async () => {
			if (edit === 'publish') await reader.publish(env.item, undefined, 99);
			else if (edit === 'forget') await reader.forget(env.item, undefined);
			else reader.invalidate(['item']);
		};
		if (when === 'before') await change();
		now.mockReturnValue(start + 1);
		const paused = env.holdDelivery(2);
		const second = await env.delaySecond('confirmed write');
		if (when === 'after') now.mockReturnValue(start + 2);
		if (when !== 'before') await change();
		now.mockReturnValue(start + 15);
		paused();
		await reader.read(marker).refresh();
		second();
		await vi.waitFor(() => expect(env.snapshots()[1]!.refreshing).toBe(true));
		await env.stores[1]!.read(marker).refresh();
		expect(env.requests).toHaveLength(2);
		await env.answer(1);
		await reader.read(marker).refresh();
		if (when === 'before') await env.converged(1);
		else
			expect(env.snapshots()[2]!.value).toBe(
				edit === 'publish' ? 99 : edit === 'forget' ? undefined : 0,
			);
	} finally {
		now.mockRestore();
		await env.dispose();
	}
});

it.each([
	'feed event',
	'confirmed write',
	'feed burst',
	'feed event after a peer refresh',
	'feed event during refresh',
	'feed event during prefetch',
])('shows the shared result to a reader already paused before a late %s', async (cause) => {
	const env = await setup(3);
	const start = Date.now();
	const now = vi.spyOn(Date, 'now').mockReturnValue(start);
	try {
		env.stops.push(env.reads[2]!.subscribe(() => {}, { fetch: false }));
		env.stopLastRead();
		let previous: Promise<void> | undefined;
		if (cause === 'feed event during refresh') previous = env.reads[2]!.refresh();
		if (cause === 'feed event during prefetch') {
			env.stores[2]!.invalidate(['item']);
			previous = env.stores[2]!.prefetch(env.item, undefined);
		}
		if (previous) {
			await vi.waitFor(() => expect(env.requests).toHaveLength(2));
			now.mockReturnValue(start + 5);
		}
		if (cause === 'feed event after a peer refresh') {
			env.stores[2]!.invalidate(['item']);
			now.mockReturnValue(start + 5);
			const refresh = env.reads[0]!.refresh();
			await vi.waitFor(() => expect(env.requests).toHaveLength(2));
			await env.answer(1);
			await refresh;
			await env.converged(1);
		}
		const before = env.requests.length;
		const second = env.holdDelivery(1);
		const paused = env.holdDelivery(2);
		if (cause === 'confirmed write') await env.stores[0]!.write(update, 1);
		else env.change.resolve(cause === 'feed burst' ? 3 : 1);
		await vi.waitFor(() => expect(env.requests.length).toBeGreaterThan(before));
		now.mockReturnValue(start + 15);
		paused();
		await vi.waitFor(() => expect(env.snapshots()[2]!.stale).toBe(true));
		await env.stores[2]!.prefetch(marker, undefined);
		const sent = env.requests.length;
		second();
		await vi.waitFor(() => expect(env.snapshots()[1]!.refreshing).toBe(true));
		await env.stores[1]!.read(marker).refresh();
		expect(env.requests).toHaveLength(sent);
		await env.answer(sent - 1);
		if (previous) {
			env.requests[1]!.resolve({ ok: true, value: 1 });
			await previous;
		}
		await env.converged(sent - 1);
	} finally {
		now.mockRestore();
		await env.dispose();
	}
});

it.each(['feed event', 'confirmed write'])(
	'shows a paused reader the shared result after a late %s',
	async (cause) => {
		const env = await setup();
		const start = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			const resume = await env.delaySecond(cause);
			now.mockReturnValue(start + 15);
			resume();
			await env.reloading();
			expect(env.requests).toHaveLength(2);
			env.stops.push(env.reads[1]!.subscribe(() => {}, { fetch: false }));
			env.stopLastRead();
			await env.stores[1]!.read(marker).refresh();
			expect(env.snapshots()[1]!.refreshing).toBe(false);
			await env.answer(1);
			await env.converged(1);
		} finally {
			now.mockRestore();
			await env.dispose();
		}
	},
);

it.each([
	{ cause: 'feed event', cancel: 'forget' },
	{ cause: 'feed event', cancel: 'publish' },
	{ cause: 'confirmed write', cancel: 'forget' },
	{ cause: 'confirmed write', cancel: 'publish' },
])('does not undo $cancel when a shared $cause reload lands', async ({ cause, cancel }) => {
	const env = await setup();
	const start = Date.now();
	const now = vi.spyOn(Date, 'now').mockReturnValue(start);
	try {
		// The request reaches the owner a millisecond later. The first tab cancels in that tick.
		env.stops.push(env.reads[0]!.subscribe(() => now.mockReturnValue(start + 1)));
		const resume = await env.delaySecond(cause);
		resume();
		await env.reloading();
		expect(env.requests).toHaveLength(2);
		const first = env.stores[0]!;
		if (cancel === 'forget') await first.forget(env.item, undefined);
		else await first.publish(env.item, undefined, 99);
		await first.read(marker).refresh();
		await env.answer(1);
		await first.read(marker).refresh();
		expect(env.snapshots().map((s) => s.value)).toEqual([cancel === 'forget' ? undefined : 99, 1]);
	} finally {
		now.mockRestore();
		await env.dispose();
	}
});

it.each([
	{ cause: 'feed event', first: 'refresh' },
	{ cause: 'feed event', first: 'failure' },
	{ cause: 'confirmed write', first: 'refresh' },
	{ cause: 'confirmed write', first: 'failure' },
])(
	'takes a newer refresh when a shared $cause reload fails ($first first)',
	async ({ cause, first }) => {
		const env = await setup();
		const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
		try {
			if (cause === 'feed event') env.change.resolve();
			else await env.stores[0]!.write(update, 1);
			await env.reloading();
			expect(env.requests).toHaveLength(2);
			const fresh = env.reads[0]!.refresh();
			await vi.waitFor(() => expect(env.requests).toHaveLength(3));
			const fail = () => env.requests[1]!.reject(new Error('offline'));
			if (first === 'failure') {
				fail();
				await vi.waitFor(() => expect(env.snapshots()[1]!.error).toBeTruthy());
			}
			await env.answer(2);
			await fresh;
			if (first === 'refresh') {
				await env.stores[1]!.read(marker).refresh();
				fail();
			}
			await env.converged(2);
			expect(env.snapshots()[1]!.error).toBeUndefined();
		} finally {
			now.mockRestore();
			await env.dispose();
		}
	},
);

it.each(['feed event', 'confirmed write'])(
	'does not undo a removal when a %s arrives late',
	async (cause) => {
		const env = await setup();
		try {
			const rows = [{ id: 'a', title: 'Beach', done: false }];
			const reads = env.stores.map((s) => s.read(list));
			for (const r of reads) env.stops.push(r.subscribe(() => {}));
			await vi.waitFor(() => expect(env.lists).toHaveLength(1));
			env.lists[0]!.resolve({ ok: true, value: rows });
			await vi.waitFor(() => expect(reads.map((r) => r.getSnapshot().value)).toEqual([rows, rows]));

			const resume = await env.delaySecond(cause);
			await vi.waitFor(() => expect(env.lists).toHaveLength(2));
			receive(env.stores[1]!, [{ remove: Todo, id: 'a' }]);
			expect(reads[1]!.getSnapshot().value).toEqual([]);
			resume();
			await env.reloading();
			expect(env.lists).toHaveLength(3);
			env.lists[1]!.resolve({ ok: true, value: rows });
			env.lists[2]!.resolve({ ok: true, value: [] });
			await vi.waitFor(() => expect(reads.map((r) => r.getSnapshot().value)).toEqual([[], []]));
		} finally {
			await env.dispose();
		}
	},
);

it('does not replace a refresh with a peer reload started before the call', async () => {
	const env = await setup();
	try {
		const deliver = await env.delaySecond('feed event');
		// Deliver the earlier event as the second replica starts its refresh.
		deliver();
		const fresh = env.reads[1]!.refresh();
		await env.reloading();
		const latest = env.requests.length - 1;
		expect(latest).toBeGreaterThan(1);
		await env.answer(1);
		expect(env.snapshots()[1]!.refreshing).toBe(true);
		await env.answer(latest);
		await fresh;
		await env.converged(latest);
	} finally {
		await env.dispose();
	}
});

it('starts a new request when a subscriber refreshes during a shared reload', async () => {
	const env = await setup();
	try {
		const reader = env.stores[1]!;
		const item = env.reads[1]!;
		const other = reader.read({ ...marker, tags: ['item'], fresh: 60_000 });
		await other.refresh();
		let second: Promise<void> | undefined;
		env.stops.push(
			other.subscribe(() => {
				if (other.getSnapshot().refreshing) second ??= item.refresh();
			}),
		);
		const first = item.refresh();
		await vi.waitFor(() => expect(env.requests).toHaveLength(2));
		const deliver = env.holdDelivery();
		env.change.resolve();
		await vi.waitFor(() => expect(env.requests).toHaveLength(3));
		deliver();
		await vi.waitFor(() => expect(second).toBeDefined());
		await vi.waitFor(() => expect(env.requests).toHaveLength(4));
		await env.answer(3);
		await Promise.all([first, second]);
		expect(item.getSnapshot().value).toBe(3);
	} finally {
		await env.dispose();
	}
});

it('does not join a request from before the feed event, even if another replica still needs it', async () => {
	const env = await setup();
	try {
		env.stopFirstFeed();
		const old = env.reads[0]!.refresh();
		await vi.waitFor(() => expect(env.requests).toHaveLength(2));
		env.change.resolve();
		await env.reloading();
		expect(env.requests).toHaveLength(3);
		await env.answer(2);
		env.requests[1]!.resolve({ ok: true, value: 1 });
		await old;
		await env.converged(2);
	} finally {
		await env.dispose();
	}
});

it.each([
	{ order: [1, 2], join: false },
	{ order: [2, 1], join: false },
	{ order: [1, 2], join: true },
	{ order: [2, 1], join: true },
	// The first reply is not the newest request, so the owner shares none until the newest lands.
	{ order: [2, 3, 1], join: false },
])(
	'converges after invalidation regardless of reply order $order (prefetch joined: $join)',
	async ({ order, join }) => {
		const env = await setup(order.length);
		try {
			for (const store of env.stores) store.invalidate(['item']);
			await vi.waitFor(() => expect(env.requests).toHaveLength(order.length + 1));
			// A prefetch that joins a background reload still takes a newer shared value once it lands.
			const joined = join ? env.stores.map((s) => s.prefetch(env.item, undefined)) : [];
			for (const i of order.slice(0, -1)) await env.answer(i);
			const last = order.at(-1)!;
			env.requests[last]!.resolve({ ok: true, value: last });
			await Promise.all(joined);
			await env.converged(order.length);
		} finally {
			await env.dispose();
		}
	},
);

it.each([false, true])(
	'takes the newest of several values shared during one background reload (prefetch joined: %s)',
	async (join) => {
		const env = await setup();
		try {
			for (const store of env.stores) store.invalidate(['item']);
			await vi.waitFor(() => expect(env.requests).toHaveLength(3));
			const joined = join ? env.stores.map((s) => s.prefetch(env.item, undefined)) : [];
			// The other replica's reload lands first, then it refreshes again and that lands too,
			// while this one's reload, the oldest request, is still out.
			const other = await env.answer(2);
			void env.reads[other]!.refresh();
			await vi.waitFor(() => expect(env.requests).toHaveLength(4));
			expect(await env.answer(3)).toBe(other);
			env.requests[1]!.resolve({ ok: true, value: 1 });
			await Promise.all(joined);
			await env.converged(3);
		} finally {
			await env.dispose();
		}
	},
);

it('converges when two replicas reload an aged read and the replies land in reverse order', async () => {
	// Nothing is fresh, so each prefetch reloads for age alone, with no invalidation.
	const env = await setup(2, 0);
	try {
		const reloading = env.stores.map((s) => s.prefetch(env.item, undefined));
		await vi.waitFor(() => expect(env.requests).toHaveLength(3));
		await env.answer(2);
		env.requests[1]!.resolve({ ok: true, value: 1 });
		await Promise.all(reloading);
		await vi.waitFor(() =>
			expect(env.snapshots().map((s) => [s.value, s.refreshing])).toEqual([
				[2, false],
				[2, false],
			]),
		);
	} finally {
		await env.dispose();
	}
});
