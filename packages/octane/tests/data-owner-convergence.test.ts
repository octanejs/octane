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

it.each([{ order: [1, 2] }, { order: [2, 1] }])(
	'converges after invalidation regardless of reply order $order',
	async ({ order }) => {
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
		try {
			const feeds = stores.map((s) => listen(s, changes));
			for (const f of feeds) stops.push(f.subscribe(() => {}));
			await vi.waitFor(() =>
				expect(feeds.map((f) => f.getSnapshot().status)).toEqual(['live', 'live']),
			);
			const reads = stores.map((s) => s.read(item));
			for (const r of reads) stops.push(r.subscribe(() => {}));
			const snapshots = () => reads.map((r) => r.getSnapshot());
			await vi.waitFor(() => expect(requests).toHaveLength(1));
			requests[0]!.resolve({ ok: true, value: 0 });
			await vi.waitFor(() =>
				expect(snapshots().map((s) => [s.value, s.refreshing])).toEqual([
					[0, false],
					[0, false],
				]),
			);
			change.resolve();
			await vi.waitFor(() => expect(requests).toHaveLength(3));
			for (const i of order) {
				requests[i]!.resolve({ ok: true, value: i });
				if (i === order[0])
					await vi.waitFor(() =>
						expect(snapshots().some((s) => s.value === i && !s.refreshing)).toBe(true),
					);
			}
			await vi.waitFor(() =>
				expect(snapshots().map((s) => [s.value, s.stale, s.refreshing])).toEqual([
					[2, false, false],
					[2, false, false],
				]),
			);
			await Promise.all(stores.map((s) => s.prefetch(item, undefined)));
			expect(requests).toHaveLength(3);
		} finally {
			for (const stop of stops) stop();
			await Promise.all(stores.map((s) => s.dispose()));
			for (const { port1, port2 } of channels) {
				owner.disconnect(port1);
				port1.close();
				port2.close();
			}
		}
	},
);
