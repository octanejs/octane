import { expect, it, vi } from 'vitest';
import {
	createDataOwner,
	createReplica,
	feed,
	listen,
	read,
	type DataReply,
	type StandardSchema,
} from '../src/data/index.js';

const output: StandardSchema<unknown, number> = {
	'~standard': {
		version: 1,
		vendor: 'test',
		validate: (value) =>
			typeof value === 'number' ? { value } : { issues: [{ message: 'number expected' }] },
	},
};

/** Two replicas of one owner, both live on a feed that invalidates `item`, both showing `0`. */
async function setup() {
	const item = read({ name: 'item', output, tags: ['item'], fresh: 60_000, persist: false });
	const changes = feed({
		name: 'changes',
		event: output,
		covers: ['item'],
		changes: () => ({ invalidates: ['item'] }),
	});
	const contracts = [item, changes];
	const change = Promise.withResolvers<void>();
	const requests: Array<ReturnType<typeof Promise.withResolvers<DataReply>>> = [];
	const owner = createDataOwner({
		contracts,
		transport() {
			const reply = Promise.withResolvers<DataReply>();
			requests.push(reply);
			return reply.promise;
		},
		async *listen(_, signal) {
			yield {};
			await change.promise;
			yield { event: 1 };
			if (!signal.aborted)
				await new Promise<void>((done) =>
					signal.addEventListener('abort', () => done(), { once: true }),
				);
		},
	});
	const channels = [new MessageChannel(), new MessageChannel()];
	const fail = () => {
		throw Error('Unexpected fallback');
	};
	const stores = channels.map(({ port1, port2 }) => {
		owner.connect(port1);
		return createReplica(port2, { contracts, fallbackOwner: fail });
	});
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
		const feeds = stores.map((s) => listen(s, changes));
		for (const f of feeds) stops.push(f.subscribe(() => {}));
		await vi.waitFor(() =>
			expect(feeds.map((f) => f.getSnapshot().status)).toEqual(['live', 'live']),
		);
		for (const r of reads) stops.push(r.subscribe(() => {}));
		await vi.waitFor(() => expect(requests).toHaveLength(1));
		requests[0]!.resolve({ ok: true, value: 0 });
		await vi.waitFor(() =>
			expect(snapshots().map((s) => [s.value, s.refreshing])).toEqual([
				[0, false],
				[0, false],
			]),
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
	/** Both replicas settle on `value`, fresh, and neither asks again. */
	const converged = async (value: number) => {
		await vi.waitFor(() =>
			expect(snapshots().map((s) => [s.value, s.stale, s.refreshing])).toEqual([
				[value, false, false],
				[value, false, false],
			]),
		);
		const sent = requests.length;
		await Promise.all(stores.map((s) => s.prefetch(item, undefined)));
		expect(requests).toHaveLength(sent);
	};
	return { stores, reads, requests, change, item, answer, converged, dispose };
}

it.each([
	{ order: [1, 2], join: false },
	{ order: [2, 1], join: false },
	{ order: [1, 2], join: true },
	{ order: [2, 1], join: true },
])(
	'converges after invalidation regardless of reply order $order (prefetch joined: $join)',
	async ({ order, join }) => {
		const env = await setup();
		try {
			env.change.resolve();
			await vi.waitFor(() => expect(env.requests).toHaveLength(3));
			// A prefetch that joins a background reload still takes a newer shared value once it lands.
			const joined = join ? env.stores.map((s) => s.prefetch(env.item, undefined)) : [];
			await env.answer(order[0]!);
			env.requests[order[1]!]!.resolve({ ok: true, value: order[1]! });
			await Promise.all(joined);
			await env.converged(2);
		} finally {
			await env.dispose();
		}
	},
);

it('takes the newest of several values shared during one background reload', async () => {
	const env = await setup();
	try {
		env.change.resolve();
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
