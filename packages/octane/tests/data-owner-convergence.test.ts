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
	replacement?: number,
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
		changes: () =>
			replacement === undefined ? { invalidates: ['item'] } : { read: item, value: replacement },
	});
	const contracts = [item, changes, update, marker, list];
	const change = Promise.withResolvers<number | void>();
	const received = Array.from({ length: count }, () => [] as unknown[]);
	const requests: Array<ReturnType<typeof Promise.withResolvers<DataReply>>> = [];
	const lists: typeof requests = [];
	const owner = createDataOwner({
		contracts: itemOutput === output ? contracts : undefined,
		async transport({ name }) {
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

it('loads again for a prefetch no one observes, and never takes a reply older than the feed event', async () => {
	const env = await setup(2);
	const start = Date.now();
	const now = vi.spyOn(Date, 'now').mockReturnValue(start);
	try {
		env.stopLastRead();
		const store = env.stores[1]!;
		store.invalidate(['item']);
		// Both tabs wait on requests sent before the event.
		const older = env.reads[0]!.refresh();
		await vi.waitFor(() => expect(env.requests).toHaveLength(2));
		const settled = vi.fn();
		const waiting = store.prefetch(env.item, undefined).then(settled);
		await vi.waitFor(() => expect(env.requests).toHaveLength(3));

		now.mockReturnValue(start + 5);
		env.change.resolve();
		await vi.waitFor(() => expect(env.requests.length).toBeGreaterThan(3));
		await Promise.all(env.stores.map((s) => s.prefetch(marker, undefined)));
		for (const i of [1, 2]) env.requests[i]!.resolve({ ok: true, value: i });
		await env.stores[1]!.read(marker).refresh();
		expect(settled).not.toHaveBeenCalled();
		expect(env.reads[1]!.getSnapshot().value).toBe(0);

		for (const i of env.requests.keys()) env.requests[i]!.resolve({ ok: true, value: 5 });
		await Promise.all([older, waiting]);
		expect(env.reads[1]!.getSnapshot()).toMatchObject({ value: 5, stale: false });
	} finally {
		now.mockRestore();
		await env.dispose();
	}
});

it('loads for a prefetch no one observes without joining a reload older than a local value', async () => {
	const checking = Promise.withResolvers<void>();
	const slow: typeof output = {
		'~standard': {
			...output['~standard'],
			async validate(value) {
				if (value === 9) await checking.promise;
				return output['~standard'].validate(value);
			},
		},
	};
	const env = await setup(2, 60_000, slow);
	const start = Date.now();
	const now = vi.spyOn(Date, 'now').mockReturnValue(start);
	try {
		env.stopLastRead();
		const store = env.stores[1]!;
		store.invalidate(['item']);
		const waiting = store.prefetch(env.item, undefined);
		await vi.waitFor(() => expect(env.requests).toHaveLength(2));

		// The first tab reloads for the event before the second hears of it.
		now.mockReturnValue(start + 5);
		const resume = env.holdDelivery();
		env.change.resolve();
		await vi.waitFor(() => expect(env.requests).toHaveLength(3));
		now.mockReturnValue(start + 10);
		void store.publish(env.item, undefined, 9);
		now.mockReturnValue(start + 15);
		resume();
		await vi.waitFor(() => expect(env.requests).toHaveLength(4));
		env.requests[2]!.resolve({ ok: true, value: 2 });
		await env.stores[0]!.read(marker).refresh();
		expect(env.reads[1]!.getSnapshot().value).not.toBe(2);
		env.requests[3]!.resolve({ ok: true, value: 3 });
		checking.resolve();
		await waiting;
		expect(env.reads[1]!.getSnapshot()).toMatchObject({ value: 3, stale: false });
	} finally {
		checking.resolve();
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

it('shares the replacement for a refresh already running when a write commits', async () => {
	const env = await setup();
	const start = Date.now();
	const now = vi.spyOn(Date, 'now').mockReturnValue(start);
	try {
		const fresh = env.reads[1]!.refresh();
		await vi.waitFor(() => expect(env.requests).toHaveLength(2));
		const resume = env.holdDelivery();
		await env.stores[0]!.write(update, 1);
		await vi.waitFor(() => expect(env.requests).toHaveLength(3));
		now.mockReturnValue(start + 15);
		resume();
		await env.reloading();
		// The second tab was already refreshing. Wait for its request after the outcome.
		await env.stores[1]!.read(marker).refresh();
		expect(env.requests).toHaveLength(3);

		// A later refresh can finish before the shared request it supersedes.
		const later = env.reads[0]!.refresh();
		await vi.waitFor(() => expect(env.requests).toHaveLength(4));
		await env.answer(3);
		await later;
		await env.stores[1]!.read(marker).refresh();
		env.requests[2]!.resolve({ ok: true, value: 2 });
		await fresh;
		await env.converged(3);
	} finally {
		now.mockRestore();
		await env.dispose();
	}
});

it('does not replace a refresh with a shared request from before a feed update', async () => {
	const event = holdValidation(1);
	const env = await setup(2, 60_000, { ...output }, Infinity, event.itemOutput, 2);
	try {
		env.stopFirstFeed();
		const fresh = env.reads[1]!.refresh();
		await vi.waitFor(() => expect(env.requests).toHaveLength(2));
		const resume = env.holdDelivery();
		await env.stores[0]!.write(update, 1);
		await vi.waitFor(() => expect(env.requests).toHaveLength(3));
		env.change.resolve();
		await env.stores[0]!.read(marker).refresh();
		resume();
		await vi.waitFor(() => expect(event.validating).toHaveBeenCalledOnce());
		await vi.waitFor(() => expect(env.requests).toHaveLength(4));
		event.release.resolve();
		env.requests[2]!.resolve({ ok: true, value: 1 });
		env.requests[3]!.resolve({ ok: true, value: 2 });
		await fresh;
		await env.converged(2);
	} finally {
		event.release.resolve();
		await env.dispose();
	}
});

it.each(['peer value', 'failure'])(
	'takes a newer peer value when its own reload fails (%s first)',
	async (first) => {
		const env = await setup();
		const start = Date.now();
		const now = vi.spyOn(Date, 'now').mockReturnValue(start);
		try {
			const own = env.stores[1]!;
			own.invalidate(['item']);
			await vi.waitFor(() => expect(env.requests).toHaveLength(2));
			now.mockReturnValue(start + 1_000);
			const fail = async () => {
				env.requests[1]!.reject(new Error('offline'));
				await vi.waitFor(() => expect(env.snapshots()[1]!.refreshing).toBe(false));
			};
			if (first === 'failure') await fail();
			const later = env.reads[0]!.refresh();
			await vi.waitFor(() => expect(env.requests).toHaveLength(3));
			await env.answer(2);
			await later;
			// The marker's reply follows the peer value on the same port.
			await own.read(marker).refresh();
			if (first === 'peer value') await fail();
			await env.converged(2);
			expect(env.snapshots()[1]!.error).toBeUndefined();
		} finally {
			now.mockRestore();
			await env.dispose();
		}
	},
);

it('keeps a waiting peer value when a late event replaces the reload and that fails too', async () => {
	const validating = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const lastEvent: StandardSchema<unknown, number> = {
		'~standard': {
			version: 1,
			vendor: 'test',
			async validate(value) {
				if (value === 2) {
					validating.resolve();
					await release.promise;
				}
				return { value: value as number };
			},
		},
	};
	// Its own schema keeps the owner from validating events for the replicas.
	const env = await setup(2, 60_000, { ...output }, Infinity, lastEvent);
	const start = Date.now();
	const now = vi.spyOn(Date, 'now').mockReturnValue(start);
	try {
		const own = env.stores[1]!;
		env.change.resolve(2);
		await validating.promise;
		await env.reloading();
		now.mockReturnValue(start + 1_000);
		const later = env.reads[0]!.refresh();
		await own.read(marker).refresh();
		const peer = env.requests.length - 1;
		await env.answer(peer);
		await later;
		await own.read(marker).refresh();
		release.resolve();
		await own.read(marker).refresh();
		await own.read(marker).refresh();
		for (const [i, request] of env.requests.entries())
			if (i !== peer) request.reject(new Error('offline'));
		await env.converged(peer);
	} finally {
		release.resolve();
		now.mockRestore();
		await env.dispose();
	}
});

it('does not take a peer list from before a removal when its reload fails', async () => {
	const env = await setup();
	const start = Date.now();
	const now = vi.spyOn(Date, 'now').mockReturnValue(start);
	try {
		const other = env.stores[0]!;
		const own = env.stores[1]!;
		const row = { id: 'a', title: 'Old', done: false };
		const kept = { ...row, id: 'b' };
		const shown = own.read(list);
		env.stops.push(shown.subscribe(() => {}));
		await vi.waitFor(() => expect(env.lists).toHaveLength(1));
		env.lists[0]!.resolve({ ok: true, value: [row, kept] });
		await vi.waitFor(() => expect(shown.getSnapshot().value).toHaveLength(2));
		own.invalidate(['item']);
		await vi.waitFor(() => expect(env.lists).toHaveLength(2));
		now.mockReturnValue(start + 1_000);
		const later = other.read(list).refresh();
		await vi.waitFor(() => expect(env.lists).toHaveLength(3));
		env.lists[2]!.resolve({ ok: true, value: [row, { ...kept, title: 'Peer' }] });
		await later;
		await own.read(marker).refresh();
		now.mockReturnValue(start + 2_000);
		receive(own, [{ remove: Todo, id: 'a' }]);
		await own.read(marker).refresh();
		for (const reply of env.lists) reply.reject(new Error('offline'));
		await vi.waitFor(() => expect(shown.getSnapshot().refreshing).toBe(false));
		await own.read(marker).refresh();
		expect(shown.getSnapshot().value).not.toContainEqual({ ...kept, title: 'Peer' });
		expect(shown.getSnapshot().stale).toBe(true);
	} finally {
		now.mockRestore();
		await env.dispose();
	}
});

it('does not hide a failed refresh with a peer value from before the call', async () => {
	const env = await setup();
	try {
		const values = env.holdPeerValues();
		const deliver = await env.delaySecond('confirmed write');
		await env.answer(1);
		const fresh = env.reads[1]!.refresh();
		await vi.waitFor(() => expect(env.requests).toHaveLength(3));
		deliver();
		await vi.waitFor(() => expect(env.requests).toHaveLength(4));
		values();
		env.requests[3]!.reject(new Error('offline'));
		await fresh;
		await env.stores[1]!.read(marker).refresh();
		expect(env.snapshots()[1]).toMatchObject({ value: 0, stale: true });
		expect(env.snapshots()[1]!.error).toBeTruthy();
	} finally {
		await env.dispose();
	}
});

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

it('takes the newest of several values shared during one background reload', async () => {
	const env = await setup();
	try {
		for (const store of env.stores) store.invalidate(['item']);
		await vi.waitFor(() => expect(env.requests).toHaveLength(3));
		// The other replica's reload lands first, then it refreshes again and that lands too,
		// while this one's reload, the oldest request, is still out.
		const other = await env.answer(2);
		void env.reads[other]!.refresh();
		await vi.waitFor(() => expect(env.requests).toHaveLength(4));
		expect(await env.answer(3)).toBe(other);
		env.requests[1]!.resolve({ ok: true, value: 1 });
		await env.converged(3);
	} finally {
		await env.dispose();
	}
});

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

it('does not empty a list with an older shared reply after its entity is invalidated', async () => {
	const rows = [{ id: 'a', title: 'Tides', done: false }];
	const list = read({
		name: 'optional',
		output: Todo.list,
		fresh: Infinity,
		persist: false,
		entities: (rows) => (rows.length ? Todo.from(rows) : []),
	});
	const older = Promise.withResolvers<DataReply>();
	let lists = 0;
	const owner = createDataOwner({
		contracts: [list, marker],
		transport: async ({ name }) => {
			if (name === marker.name) return { ok: true, value: 0 };
			return ++lists === 1 ? older.promise : { ok: true, value: rows };
		},
	});
	const channels = [new MessageChannel(), new MessageChannel()];
	const [peer, store] = channels.map(({ port1, port2 }) => {
		owner.connect(port1);
		return createReplica(port2, { contracts: [list, marker] });
	});
	try {
		const first = peer!.prefetch(list, undefined);
		await vi.waitFor(() => expect(lists).toBe(1));
		await store!.publish(list, undefined, rows);
		store!.invalidate(['todo']);
		const second = store!.prefetch(list, undefined);
		// The owner has seen the prefetch once it answers a later request from the same tab.
		await store!.read(marker).refresh();
		older.resolve({ ok: true, value: [] });
		await Promise.all([first, second]);
		expect(store!.read(list).getSnapshot()).toMatchObject({ value: rows, stale: false });
	} finally {
		older.resolve({ ok: true, value: [] });
		await Promise.all([peer!.dispose(), store!.dispose()]);
		for (const { port1, port2 } of channels) {
			owner.disconnect(port1);
			port1.close();
			port2.close();
		}
	}
});
