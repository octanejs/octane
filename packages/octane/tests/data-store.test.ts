import { describe, expect, it, vi } from 'vitest';
import {
	createDataStore,
	DataError,
	DataRetiredError,
	DataUncertainError,
	httpTransport,
	pages,
	receive,
	read,
	view,
	write,
	type DataReply,
	type Transport,
} from '../src/data/index.js';
import { createDataHandler } from '../src/data/server.js';
import { installTestClock } from 'octane/testing';
import {
	addTodo,
	createServer,
	firstTodo,
	isTodo,
	removeTodo,
	schema,
	setDone,
	Todo,
	todos,
	type TodoItem,
} from './_data-todos.js';

/** Observe a read and wait for its first value. */
async function observe<T>(handle: { getSnapshot(): { value: T | undefined }; subscribe: any }) {
	const notify = vi.fn();
	const stop = handle.subscribe(notify);
	await vi.waitFor(() => expect(handle.getSnapshot().value).toBeDefined());
	return { notify, stop };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('shared reads', () => {
	const count = read({
		name: 'count',
		output: schema<number>((value) => typeof value === 'number'),
		tags: ['todo'],
		fresh: Infinity,
		cancel: true,
	});

	/** Keep each request open until the test answers it, even after cancellation. */
	function pendingReads(onAbort?: () => void, contract = count) {
		const calls: PromiseWithResolvers<DataReply>[] = [];
		const store = createDataStore({
			transport(_request, signal) {
				if (!calls.length && onAbort) signal.addEventListener('abort', onAbort);
				const call = Promise.withResolvers<DataReply>();
				calls.push(call);
				return call.promise;
			},
		});
		return { store, calls, handle: store.read(contract) };
	}

	it('keeps the requested load when an abort listener subscribes before it starts', async () => {
		let leave!: () => void;
		const { store, calls, handle } = pendingReads(() => {
			leave = handle.subscribe(() => {});
		});
		const stop = handle.subscribe(() => {});
		await settled();
		const refresh = handle.refresh();
		await settled();
		stop();
		leave();
		calls[1]!.resolve({ ok: true, value: 2 });
		await refresh;
		expect(handle.getSnapshot()).toMatchObject({ status: 'ready', value: 2 });
		await store.dispose();
	});

	it.each(['subscriber', 'feed'])(
		'finishes a refresh when cancelling another read starts a new one (%s)',
		async (source) => {
			const other = { ...count, name: 'other' };
			const first = vi.fn();
			const second = vi.fn();
			const { store, calls, handle } = pendingReads(() => {
				void handle.refresh().then(second);
			});
			try {
				const stop = store.read(other).subscribe(() => {});
				if (source === 'subscriber')
					handle.subscribe(
						() => {
							if (handle.getSnapshot().value === 1) stop();
						},
						{ fetch: false },
					);
				void handle.refresh().then(first);
				await settled();
				if (source === 'subscriber') calls[1]!.resolve({ ok: true, value: 1 });
				else
					receive(store, [
						{ read: other, value: 1 },
						{ read: count, value: 1 },
					]);
				await settled();
				expect(handle.getSnapshot()).toMatchObject({ value: 1, refreshing: true });
				expect(first).toHaveBeenCalled();
				expect(second).not.toHaveBeenCalled();
				calls[2]!.resolve({ ok: true, value: 2 });
				await settled();
				expect(second).toHaveBeenCalled();
				expect(handle.getSnapshot().value).toBe(2);
			} finally {
				await store.dispose();
			}
		},
	);

	it('shows the whole feed update when an abort listener refreshes again', async () => {
		const other = read({ name: 'other', output: count.output, fresh: Infinity });
		const { store, calls, handle } = pendingReads(() => {
			void handle.refresh();
		});
		const second = store.read(other);
		await store.publish(count, undefined, 1);
		await store.publish(other, undefined, 1);
		const seen: unknown[] = [];
		const observe = () => seen.push([handle.getSnapshot().value, second.getSnapshot().value]);
		handle.subscribe(observe);
		second.subscribe(observe);
		const refresh = handle.refresh();
		await settled();
		receive(store, [
			{ read: count, value: 2 },
			{ read: other, value: 2 },
		]);
		expect(seen).toContainEqual([2, 2]);
		expect(seen).not.toContainEqual([2, 1]);
		await settled();
		calls[1]!.resolve({ ok: true, value: 3 });
		await refresh;
		expect(handle.getSnapshot().value).toBe(3);
		await store.dispose();
	});

	it.each(['invalidated read', 'replaced read', 'invalidated read, then a newer refresh'])(
		'finishes a displaced refresh when a feed subscriber throws (%s)',
		async (when) => {
			const error = new Error('notification failed');
			const other = read({ name: 'other', output: count.output, tags: ['other'], fresh: Infinity });
			const aborted = vi.fn(() => {
				if (when === 'invalidated read, then a newer refresh') void handle.refresh();
			});
			const { store, calls, handle } = pendingReads(aborted);
			await store.publish(other, undefined, 1);
			const second = store.read(other);
			const refresh = handle.refresh().then(() => handle.getSnapshot());
			const stop =
				when === 'replaced read'
					? handle.subscribe(
							() => {
								throw error;
							},
							{ fetch: false },
						)
					: second.subscribe(() => {
							if (second.getSnapshot().refreshing) throw error;
						});
			await settled();
			expect(() => receive(store, [{ read: count, value: 2 }, { invalidates: ['other'] }])).toThrow(
				error,
			);
			expect(aborted).toHaveBeenCalled();
			stop();
			if (when === 'invalidated read, then a newer refresh') {
				await settled();
				for (const call of calls.slice(1)) call.resolve({ ok: true, value: 3 });
				expect((await refresh).value).toBe(3);
			} else await expect(refresh).rejects.toBe(error);
			await store.dispose();
		},
	);

	it('leaves an unchanged reader undisturbed while a write supplies both answers', async () => {
		const other = { ...count, name: 'other' };
		const change = write({ name: 'change', input: count.output, invalidates: ['todo'] });
		const store = createDataStore({
			async transport(request) {
				if (request.kind !== 'write') throw new Error('unexpected read');
				return {
					ok: true,
					value: null,
					refreshed: request.refresh!.map((item) => ({
						...item,
						value: item.name === count.name ? 2 : 1,
					})),
				};
			},
		});
		try {
			await store.publish(count, undefined, 1);
			await store.publish(other, undefined, 1);
			const handle = store.read(count);
			const unchanged = vi.fn();
			handle.subscribe(() => {});
			store.read(other).subscribe(unchanged);
			await store.write(change, 2);
			await vi.waitFor(() => expect(handle.getSnapshot().value).toBe(2));
			expect(unchanged).not.toHaveBeenCalled();
		} finally {
			await store.dispose();
		}
	});

	it('counts time spent validating the write output toward the age of a bundled read', async () => {
		const clock = installTestClock();
		const brief = { ...count, fresh: 60 };
		const change = write({
			name: 'change',
			input: count.output,
			invalidates: ['todo'],
			output: {
				'~standard': {
					...count.output['~standard'],
					async validate(value: unknown) {
						await clock.advance(90);
						return count.output['~standard'].validate(value);
					},
				},
			},
		});
		const store = createDataStore({
			async transport(request) {
				if (request.kind !== 'write') throw new Error('unexpected read');
				return {
					ok: true,
					value: 2,
					refreshed: request.refresh!.map((item) => ({ ...item, value: 2 })),
				};
			},
		});
		try {
			await store.publish(brief, undefined, 1);
			const handle = store.read(brief);
			handle.subscribe(() => {});
			await store.write(change, 2);
			await clock.advance(0);
			expect(handle.getSnapshot()).toMatchObject({ value: 2, stale: true });
		} finally {
			await store.dispose();
			clock.uninstall();
		}
	});

	it('lets a prefetch join a sibling write result while the first read is cancelled', async () => {
		const change = write({ name: 'change', input: count.output, invalidates: ['todo'] });
		const validating = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const other = read({
			name: 'other',
			tags: ['todo'],
			output: {
				'~standard': {
					version: 1,
					vendor: 'test',
					async validate(value: unknown) {
						if (value === 0) {
							validating.resolve();
							await release.promise;
						}
						return { value: Number(value) };
					},
				},
			},
		});
		let joined: Promise<void> | undefined;
		const store = createDataStore({
			async transport(request, signal) {
				if (request.kind === 'write')
					return {
						ok: true,
						value: null,
						refreshed: request.refresh!.map((item) => ({ ...item, value: 2 })),
					};
				if (request.name === other.name) throw new Error('offline');
				signal.addEventListener('abort', () => {
					joined = store.prefetch(other, undefined);
				});
				return new Promise<never>(() => {});
			},
		});
		try {
			store.read(count).subscribe(() => {});
			const old = store.publish(other, undefined, 0);
			const handle = store.read(other);
			handle.subscribe(() => {});
			await validating.promise;
			await store.write(change, 1);
			release.resolve();
			await old;
			await joined;
			expect(handle.getSnapshot()).toMatchObject({ value: 2, error: undefined, refreshing: false });
		} finally {
			release.resolve();
			await store.dispose();
		}
	});

	it.each(['subscribe', 'prefetch', 'refresh'])(
		'handles %s from a read cancelled by a write reply',
		async (action) => {
			const change = write({ name: 'change', input: count.output, invalidates: ['todo'] });
			let joined: Promise<number | undefined> | undefined;
			let first = true;
			const store = createDataStore({
				async transport(request, signal) {
					if (request.kind === 'write')
						return {
							ok: true,
							value: null,
							refreshed: [{ name: count.name, input: undefined, value: 2 }],
						};
					if (!first) {
						if (action === 'refresh') return { ok: true, value: 3 };
						throw new Error('offline');
					}
					first = false;
					signal.addEventListener('abort', () => {
						if (action === 'subscribe') handle.subscribe(() => {});
						if (action === 'prefetch')
							joined = store.prefetch(count, undefined).then(() => handle.getSnapshot().value);
						if (action === 'refresh')
							joined = handle.refresh().then(() => handle.getSnapshot().value);
					});
					return new Promise<never>(() => {});
				},
			});
			const handle = store.read(count);
			handle.subscribe(() => {});
			await settled();
			await store.write(change, 1);
			if (action === 'subscribe') await settled();
			else expect(await joined).toBe(action === 'refresh' ? 3 : 2);
			expect(handle.getSnapshot()).toMatchObject({
				status: 'ready',
				value: action === 'refresh' ? 3 : 2,
				error: undefined,
				refreshing: false,
			});
			await store.dispose();
		},
	);

	it.each(['put', 'remove'])(
		'keeps a feed %s during cancellation of a related read',
		async (edit) => {
			const list = read({
				name: 'list',
				output: Todo.list,
				tags: ['todo'],
				fresh: Infinity,
			});
			const item = { id: 'a', title: 'old', done: false };
			const updated = { ...item, title: 'from feed' };
			const change = write({ name: 'change', input: count.output, invalidates: ['todo'] });
			let offline = false;
			const store = createDataStore({
				async transport(request, signal) {
					if (request.kind === 'write') {
						offline = true;
						return {
							ok: true,
							value: null,
							refreshed: [
								{ name: list.name, input: undefined, value: [{ ...item, title: 'from write' }] },
								{ name: count.name, input: undefined, value: 1 },
							],
						};
					}
					if (offline) throw new Error('offline');
					if (request.name === count.name)
						signal.addEventListener('abort', () => {
							receive(store, [
								edit === 'put' ? { put: Todo, value: updated } : { remove: Todo, id: item.id },
							]);
						});
					return new Promise<never>(() => {});
				},
			});
			try {
				await store.publish(list, undefined, [item]);
				await store.publish(count, undefined, 0);
				const rows = store.read(list);
				const total = store.read(count);
				rows.subscribe(() => {});
				total.subscribe(() => {});
				const seen = rows.refresh().then(() => rows.getSnapshot());
				const other = total.refresh();
				await settled();
				await store.write(change, 1);
				await other;
				const expected = {
					value: edit === 'put' ? [updated] : [],
					refreshing: false,
					stale: true,
					error: new Error('offline'),
				};
				expect(await seen).toMatchObject(expected);
				expect(rows.getSnapshot()).toMatchObject(expected);
				expect(total.getSnapshot().value).toBe(1);
			} finally {
				await store.dispose();
			}
		},
	);

	function delayedCount(until: Promise<void>): typeof count.output {
		return {
			'~standard': {
				...count.output['~standard'],
				async validate(value: unknown) {
					if (value === 2) await until;
					return count.output['~standard'].validate(value);
				},
			},
		};
	}

	it.each([
		['invalid', 'before'],
		['invalid', 'after'],
		['expired', 'before'],
		['expired', 'after'],
		['invalid', 'with a prefetch'],
		['expired', 'with a prefetch'],
	])('retries an %s bundled page only while requested (leave %s)', async (reason, leave) => {
		const clock = installTestClock();
		const release = Promise.withResolvers<void>();
		const page = read({
			name: 'page',
			input: count.output,
			output: delayedCount(release.promise),
			tags: ['todo'],
			cancel: true,
			fresh: Infinity,
			expire: 10,
		});
		const change = write({ name: 'change', input: count.output, invalidates: ['todo'] });
		const second: AbortSignal[] = [];
		const reply = Promise.withResolvers<DataReply>();
		const store = createDataStore({
			async transport(request, signal) {
				if (request.kind === 'write')
					return {
						ok: true,
						value: null,
						refreshed: request.refresh!.map((item) => ({ ...item, value: item.input })),
					};
				if (request.input === 2) second.push(signal);
				return reply.promise;
			},
		});
		try {
			await store.publish(page, 1, 1);
			const list = pages(store, page, 1, { rows: (n) => [n], next: (n) => (n === 1 ? 2 : null) });
			const stop = list.subscribe(() => {});
			const more = list.loadMore();
			const joined = leave === 'with a prefetch' ? store.prefetch(page, 2) : undefined;
			await clock.advance(0);
			await store.write(change, 1);
			await clock.advance(0);
			expect(second[0]!.aborted).toBe(true);
			if (leave === 'before') stop();
			if (reason === 'invalid') release.reject(new Error('invalid page'));
			await clock.advance(reason === 'expired' ? 10 : 0);
			if (leave !== 'before') stop();
			release.resolve();
			await clock.advance(0);
			if (leave === 'before') expect(second).toHaveLength(1);
			else expect(second[1]!.aborted).toBe(!joined);
			if (joined) reply.resolve({ ok: true, value: 3 });
			await more;
			await joined;
			expect(store.read(page, 2).getSnapshot().value).toBe(joined ? 3 : undefined);
		} finally {
			release.resolve();
			await store.dispose();
			clock.uninstall();
		}
	});

	it.each([
		'unsubscribe',
		'prefetch',
		'prefetch then unsubscribe later',
		'invalidate after prefetch',
	])(
		'starts retention after the last caller leaves during write cancellation (%s)',
		async (action) => {
			const clock = installTestClock();
			const release = Promise.withResolvers<void>();
			const contract = {
				...count,
				keep: action === 'unsubscribe' ? 15 : 0,
				output: delayedCount(release.promise),
			};
			const change = write({ name: 'change', input: count.output, invalidates: ['todo'] });
			let first = true;
			let seen: number | undefined | null = null;
			const store = createDataStore({
				async transport(request, signal) {
					if (request.kind === 'write')
						return {
							ok: true,
							value: null,
							refreshed: [{ name: contract.name, input: undefined, value: 2 }],
						};
					if (!first) return { ok: true, value: 3 };
					first = false;
					signal.addEventListener('abort', () => {
						if (action !== 'unsubscribe')
							void store.prefetch(contract, undefined).then(() => {
								seen = handle.getSnapshot().value;
							});
						if (action !== 'prefetch then unsubscribe later') stop();
					});
					return new Promise<never>(() => {});
				},
			});
			const handle = store.read(contract);
			const stop = handle.subscribe(() => {});
			try {
				await clock.advance(0);
				await store.write(change, 1);
				stop();
				if (action === 'invalidate after prefetch') store.invalidate(['todo']);
				if (action !== 'unsubscribe') await clock.advance(20);
				release.resolve();
				await clock.advance(20);
				if (action !== 'unsubscribe')
					expect(seen).toBe(action === 'invalidate after prefetch' ? undefined : 2);
				handle.subscribe(() => {});
				await clock.advance(0);
				expect(handle.getSnapshot().value).toBe(3);
			} finally {
				release.resolve();
				await store.dispose();
				clock.uninstall();
			}
		},
	);

	it.each(['before', 'during'])(
		'expires an unused read when its subscriber leaves %s validation of a write reply',
		async (when) => {
			const clock = installTestClock();
			const release = Promise.withResolvers<void>();
			const brief = { ...count, keep: 10 };
			const slow = { ...brief, name: 'slow', output: delayedCount(release.promise) };
			const change = write({ name: 'change', input: count.output, invalidates: ['todo'] });
			let stop!: () => void;
			const store = createDataStore({
				async transport(request) {
					if (request.kind !== 'write') throw new Error('unexpected read');
					if (when === 'before') {
						stop();
						await clock.advance(5);
					}
					return {
						ok: true,
						value: null,
						refreshed: request.refresh!.map((item) => ({ ...item, value: 2 })),
					};
				},
			});
			try {
				await store.publish(brief, undefined, 1);
				await store.publish(slow, undefined, 1);
				const handle = store.read(brief);
				stop = handle.subscribe(() => {});
				const leave = store.read(slow).subscribe(() => {});
				await store.write(change, 2);
				if (when === 'during') {
					stop();
					await clock.advance(5);
				}
				leave();
				const joined = store.prefetch(slow, undefined);
				expect(handle.getSnapshot().value).toBe(1);
				await clock.advance(5);
				// Reuse the evicted handle without starting a load that could hide a late reply.
				handle.subscribe(() => {}, { fetch: false });
				expect(handle.getSnapshot().value).toBeUndefined();
				await clock.advance(5);
				release.resolve();
				await joined;
				expect(store.read(slow).getSnapshot().value).toBe(2);
				expect(handle.getSnapshot().value).toBeUndefined();
			} finally {
				release.resolve();
				await store.dispose();
				clock.uninstall();
			}
		},
	);

	it.each([
		{ at: 9, finish: 10, expected: 2 },
		{ at: 9, finish: 16, expected: 3 },
		{ at: 10, finish: 16, expected: 3 },
		{ at: 15, finish: 16, expected: 3 },
	])(
		'prefetches at $at ms while a bundled answer expiring at 11 ms validates until $finish ms',
		async ({ at, finish, expected }) => {
			const clock = installTestClock();
			const release = Promise.withResolvers<void>();
			const brief = { ...count, expire: 10, output: delayedCount(release.promise) };
			const change = write({ name: 'change', input: count.output, invalidates: ['todo'] });
			const store = createDataStore({
				async transport(request) {
					if (request.kind !== 'write') return { ok: true, value: 3 };
					return {
						ok: true,
						value: null,
						refreshed: request.refresh!.map((item) => ({ ...item, value: 2 })),
					};
				},
			});
			try {
				await store.publish(brief, undefined, 1);
				const handle = store.read(brief);
				const stop = handle.subscribe(() => {});
				await clock.advance(1);
				await store.write(change, 1);
				await clock.advance(1);
				stop();
				await clock.advance(at - 2);
				let seen: number | undefined;
				void store.prefetch(brief, undefined).then(() => {
					seen = handle.getSnapshot().value;
				});
				await clock.advance(finish - at);
				if (expected === 3) expect(seen).toBe(3);
				release.resolve();
				await clock.advance(0);
				expect(seen).toBe(expected);
				expect(handle.getSnapshot().value).toBe(expected);
			} finally {
				release.resolve();
				await store.dispose();
				clock.uninstall();
			}
		},
	);

	it('lets a prefetch from an abort listener join the pending publication', async () => {
		let joined: Promise<number | undefined> | undefined;
		const { store, calls, handle } = pendingReads(() => {
			joined = store.prefetch(count, undefined).then(() => handle.getSnapshot().value);
		});
		const refresh = handle.refresh();
		await settled();
		await store.publish(count, undefined, 3);
		// If a second read escaped, its older value must not replace the publication.
		calls[1]?.resolve({ ok: true, value: 1 });
		expect(await joined).toBe(3);
		await refresh;
		expect(handle.getSnapshot().value).toBe(3);
		await store.dispose();
	});

	it('rejects a refresh when its entity selector throws and lets the caller retry', async () => {
		const error = new Error('cannot select rows');
		const list = read({
			name: 'list',
			output: todos.output,
			entities(rows) {
				if (rows.length === 0) throw error;
				return Todo.from(rows);
			},
		});
		const rows = createServer().rows;
		const store = createDataStore({
			transport: vi
				.fn<Transport>(async () => ({ ok: true, value: rows }))
				.mockResolvedValueOnce({ ok: true, value: [] }),
		});
		try {
			const handle = store.read(list);
			await expect(handle.refresh()).rejects.toBe(error);
			await handle.refresh();
			expect(handle.getSnapshot()).toMatchObject({ value: rows, refreshing: false });
		} finally {
			await store.dispose();
		}
	});

	it('releases a refresh when a view cannot show an optimistic edit', async () => {
		const error = new Error('cannot filter completed rows');
		const open = view({
			name: 'open',
			of: Todo,
			where(row) {
				if (row.done) throw error;
				return true;
			},
			order: [['title', 'asc']],
		});
		const rows = createServer().rows;
		const reply = Promise.withResolvers<DataReply>();
		const store = createDataStore({
			transport: async (request) =>
				request.kind === 'write' ? reply.promise : { ok: true, value: rows },
		});
		try {
			const editing = store.write(setDone, { id: 'a', done: true });
			const handle = store.read(open);
			await expect(handle.refresh()).rejects.toBe(error);
			reply.resolve({ ok: false, code: 'refused' });
			await expect(editing).rejects.toBeInstanceOf(DataError);
			await handle.refresh();
			expect(handle.getSnapshot()).toMatchObject({ value: rows, refreshing: false });
		} finally {
			await store.dispose();
		}
	});

	it.each(['failed load', 'publication'])(
		'finishes a prefetch after a %s while a subscriber starts another refresh',
		async (source) => {
			const { store, calls, handle } = pendingReads();
			const finished = vi.fn();
			const refreshed = vi.fn();
			const stop = handle.subscribe(
				() => {
					if (handle.getSnapshot().status === 'pending') return;
					stop();
					void handle.refresh().then(refreshed);
				},
				{ fetch: false },
			);
			try {
				const publication =
					source === 'publication' ? store.publish(count, undefined, 1) : undefined;
				void store.prefetch(count, undefined).then(finished);
				if (publication) await publication;
				else {
					await settled();
					calls[0]!.reject(new Error('offline'));
				}
				await settled();
				expect(finished).toHaveBeenCalled();
				expect(refreshed).not.toHaveBeenCalled();
				calls.at(-1)!.resolve({ ok: true, value: 2 });
				await settled();
				expect(refreshed).toHaveBeenCalled();
				expect(handle.getSnapshot().value).toBe(2);
			} finally {
				await store.dispose();
			}
		},
	);

	describe.each(['prefetch', 'refresh'])(
		'when notification prevents %s from returning',
		(start) => {
			it.each(['none', 'prefetch', 'refresh', 'invalidate'])(
				'cancels when the last reader leaves unless another caller joined (%s)',
				async (action) => {
					const { store, calls, handle } = pendingReads();
					const error = new Error('start');
					let leave!: () => void;
					let joined: Promise<void> | undefined;
					await store.publish(count, undefined, 1);
					store.invalidate(['todo']);
					const stop = handle.subscribe(
						() => {
							stop();
							leave = handle.subscribe(() => {});
							if (action === 'prefetch') joined = store.prefetch(count, undefined);
							if (action === 'refresh') joined = handle.refresh();
							if (action === 'invalidate') store.invalidate(['todo']);
							throw error;
						},
						{ fetch: false },
					);
					try {
						const begin = () =>
							start === 'refresh' ? handle.refresh() : store.prefetch(count, undefined);
						expect(begin).toThrow(error);
						if (action === 'invalidate') {
							// A retry must not inherit the failed caller through the invalidation.
							const change = write({ name: 'change', input: count.output, invalidates: ['todo'] });
							const saved = store.write(change, 1);
							await settled();
							calls.at(-1)!.resolve({
								ok: true,
								value: null,
								refreshed: [{ name: count.name, input: undefined, value: 'invalid' }],
							});
							await saved;
							await settled();
						}
						expect(handle.getSnapshot().refreshing).toBe(true);
						leave();
						expect(handle.getSnapshot().refreshing).toBe(!!joined);
						await settled();
						for (const call of calls) call.resolve({ ok: true, value: 2 });
						await joined;
						await settled();
						expect(handle.getSnapshot().value).toBe(joined ? 2 : 1);
					} finally {
						await store.dispose();
					}
				},
			);

			it.each([false, true])(
				'reports a later error only to a caller that joined (%s)',
				async (join) => {
					const { store, calls, handle } = pendingReads();
					const starting = new Error('start');
					const finished = new Error('finish');
					let joined: Promise<void> | undefined;
					await store.publish(count, undefined, 1);
					store.invalidate(['todo']);
					const stop = handle.subscribe(
						() => {
							if (!handle.getSnapshot().refreshing) throw finished;
							if (join) joined = store.prefetch(count, undefined);
							throw starting;
						},
						{ fetch: false },
					);
					try {
						const begin = () =>
							start === 'refresh' ? handle.refresh() : store.prefetch(count, undefined);
						expect(begin).toThrow(starting);
						expect(handle.getSnapshot().refreshing).toBe(join);
						await settled();
						if (join) {
							const leave = handle.subscribe(() => {});
							leave();
							calls[0]!.resolve({ ok: true, value: 2 });
							await expect(joined).rejects.toBe(finished);
							expect(handle.getSnapshot().value).toBe(2);
						}
					} finally {
						stop();
						await store.dispose();
					}
				},
			);
		},
	);

	it('reports a throwing subscriber to the caller awaiting the refresh', async () => {
		const { store, calls, handle } = pendingReads();
		const error = new Error('notification failed');
		const stop = handle.subscribe(
			() => {
				if (handle.getSnapshot().value === 3) throw error;
			},
			{ fetch: false },
		);
		const refresh = handle.refresh();
		await settled();
		calls[0]!.resolve({ ok: true, value: 3 });
		await expect(refresh).rejects.toBe(error);
		stop();
		await store.dispose();
	});

	it.each(['refresh', 'prefetch', 'subscribe'])(
		'reports a subscriber error to the original refresh while %s loads the next value',
		async (start) => {
			const query = { ...count, fresh: 0 };
			const { store, calls, handle } = pendingReads(undefined, query);
			const error = new Error('notification failed');
			let replacement: Promise<void> | undefined;
			let unsubscribe: (() => void) | undefined;
			const stop = handle.subscribe(
				() => {
					const snapshot = handle.getSnapshot();
					if (snapshot.value !== 1 || snapshot.refreshing) return;
					if (start === 'subscribe') unsubscribe = handle.subscribe(() => {});
					replacement = start === 'refresh' ? handle.refresh() : store.prefetch(query, undefined);
					throw error;
				},
				{ fetch: false },
			);
			try {
				const rejected = vi.fn();
				void handle.refresh().catch(rejected);
				await settled();
				calls[0]!.resolve({ ok: true, value: 1 });
				await settled();
				expect(rejected).toHaveBeenCalledWith(error);
				calls[1]!.resolve({ ok: true, value: 2 });
				await expect(replacement).resolves.toBeUndefined();
				expect(handle.getSnapshot().value).toBe(2);
			} finally {
				stop();
				unsubscribe?.();
				await store.dispose();
			}
		},
	);

	it.each(['unsubscribe', 'invalidate', 'forget', 'publish', 'feed'])(
		'lets an abort listener refresh the read during %s',
		async (action) => {
			let result: number | undefined;
			const { store, calls, handle } = pendingReads(() => {
				void handle.refresh().then(() => {
					result = handle.getSnapshot().value;
				});
			});
			const stop = handle.subscribe(() => {});
			await settled();
			if (action === 'unsubscribe') stop();
			if (action === 'invalidate') store.invalidate(['todo']);
			if (action === 'forget') await store.forget(count, undefined);
			if (action === 'publish') await store.publish(count, undefined, 3);
			if (action === 'feed') receive(store, [{ read: count, value: 3 }]);
			await settled();
			calls.at(-1)!.resolve({ ok: true, value: 5 });
			await settled();
			expect(result).toBe(5);
			await store.dispose();
		},
	);

	it('waits for an observed page to replace a reply that expired in transit', async () => {
		const clock = installTestClock();
		const brief = { ...count, expire: 60 };
		const { store, calls } = pendingReads(undefined, brief);
		try {
			await store.publish(brief, undefined, 1);
			const list = pages(store, brief, undefined, { rows: (n) => [n], next: () => null });
			const seen: unknown[] = [];
			list.subscribe(() => seen.push(list.getSnapshot().value));
			const refresh = list.refresh().then(() => list.getSnapshot());
			await clock.advance(0);
			store.invalidate(['todo']);
			await clock.advance(90);
			calls[1]!.resolve({ ok: true, value: 2 });
			await clock.advance(0);
			calls[2]!.resolve({ ok: true, value: 3 });
			await clock.advance(0);
			calls[0]!.resolve({ ok: true, value: 0 });
			expect(await refresh).toMatchObject({
				value: [3],
				refreshing: false,
				more: false,
				error: undefined,
			});
			expect(seen).not.toContainEqual([2]);
		} finally {
			await store.dispose();
			clock.uninstall();
		}
	});

	it('clears an earlier failure when an unobserved retry succeeds after expiry', async () => {
		const clock = installTestClock();
		const { store, calls, handle } = pendingReads(undefined, { ...count, expire: 60 });
		try {
			const first = handle.refresh();
			await clock.advance(0);
			calls[0]!.reject(new Error('offline'));
			await first;
			expect(handle.getSnapshot().status).toBe('error');
			const refresh = handle.refresh();
			await clock.advance(90);
			calls[1]!.resolve({ ok: true, value: 2 });
			await clock.advance(0);
			await refresh;
			expect(handle.getSnapshot()).toMatchObject({
				status: 'pending',
				value: undefined,
				error: undefined,
			});
			handle.subscribe(() => {});
			await clock.advance(0);
			calls[2]!.resolve({ ok: true, value: 3 });
			await clock.advance(0);
			expect(handle.getSnapshot()).toMatchObject({ status: 'ready', value: 3 });
		} finally {
			await store.dispose();
			clock.uninstall();
		}
	});

	it('follows a new read even when cancellation delivers a value and rejects the old read', async () => {
		const { store, calls, handle } = pendingReads(() => {
			calls[0]!.reject(new Error('cancelled'));
			receive(store, [{ read: count, value: 2 }]);
			void handle.refresh();
		});
		const inspect = vi.fn(() => handle.getSnapshot());
		const refresh = handle.refresh().then(inspect);
		await settled();
		store.invalidate(['todo']);
		await settled();
		expect(inspect).not.toHaveBeenCalled();
		calls[1]!.resolve({ ok: true, value: 3 });
		expect(await refresh).toMatchObject({ value: 3, error: undefined, refreshing: false });
		await store.dispose();
	});

	it.each([false, true])(
		'keeps a cancellable replacement only when another prefetch joins it (%s)',
		async (join) => {
			const signals: AbortSignal[] = [];
			const reply = Promise.withResolvers<DataReply>();
			const store = createDataStore({
				transport(_, signal) {
					signals.push(signal);
					if (signals.length === 1 && join)
						signal.addEventListener('abort', () => {
							void store.prefetch(count, undefined);
						});
					return reply.promise;
				},
			});
			try {
				const first = store.prefetch(count, undefined);
				const handle = store.read(count);
				const stop = handle.subscribe(() => {});
				await settled();
				store.invalidate(['todo']);
				await settled();
				stop();
				expect(signals.map((signal) => signal.aborted)).toEqual([true, !join]);
				if (join) reply.resolve({ ok: true, value: 3 });
				await first;
				expect(handle.getSnapshot().value).toBe(join ? 3 : undefined);
			} finally {
				await store.dispose();
			}
		},
	);

	it.each([
		{ source: 'invalidate', cancel: false },
		{ source: 'feed', cancel: true },
		{ source: 'write', cancel: false },
	])(
		'only reloads reads still needed when $source notifies subscribers',
		async ({ source, cancel }) => {
			const firstRead = { ...count, cancel: false };
			const other = { ...count, name: 'other', cancel };
			const requested: string[] = [];
			const store = createDataStore({
				transport: async ({ kind, name }) => {
					if (kind === 'read') requested.push(name);
					return { ok: true, value: 2 };
				},
			});
			try {
				await store.publish(firstRead, undefined, 1);
				await store.publish(other, undefined, 1);
				const first = store.read(firstRead);
				const second = store.read(other);
				const stop = second.subscribe(() => {});
				const leave = first.subscribe(() => {
					if (!first.getSnapshot().refreshing) return;
					expect(second.getSnapshot()).toMatchObject({ stale: true, refreshing: true });
					leave();
					stop();
					// A short-lived replacement subscription also leaves before this read's turn.
					second.subscribe(() => {})();
				});
				if (source === 'invalidate') store.invalidate(['todo']);
				if (source === 'feed') receive(store, [{ invalidates: ['todo'] }]);
				if (source === 'write') {
					const change = write({ name: 'change', input: count.output, invalidates: ['todo'] });
					await store.write(change, 1);
				}
				await settled();
				expect(requested).not.toContain('other');
				expect(first.getSnapshot().value).toBe(2);
				expect(second.getSnapshot()).toMatchObject({ value: 1, stale: true, refreshing: false });
				await store.prefetch(other, undefined);
				expect(second.getSnapshot()).toMatchObject({ value: 2, stale: false });
			} finally {
				await store.dispose();
			}
		},
	);

	it('ends notification when a reader disposes the store and clears the other reads', async () => {
		const other = { ...count, name: 'other' };
		const { store, handle } = pendingReads();
		try {
			await store.publish(count, undefined, 1);
			await store.publish(other, undefined, 2);
			const second = store.read(other);
			const seen: unknown[] = [];
			handle.subscribe(() => {
				if (handle.getSnapshot().refreshing) void store.dispose();
			});
			second.subscribe(() => seen.push(second.getSnapshot().status));
			store.invalidate(['todo']);
			expect(seen).toEqual(['pending']);
		} finally {
			await store.dispose();
		}
	});

	it('lets the first notified reader prefetch idle and queued invalidated reads', async () => {
		const item = read({
			name: 'item',
			input: count.output,
			output: count.output,
			tags: ['todo'],
			fresh: Infinity,
		});
		const store = createDataStore({
			transport: async ({ input }) => ({ ok: true, value: Number(input) + 10 }),
		});
		try {
			await store.publish(item, 1, 1);
			await store.publish(item, 2, 2);
			await store.publish(item, 3, 3);
			const first = store.read(item, 1);
			const third = store.read(item, 3);
			const stop = third.subscribe(() => {});
			const next: Promise<void>[] = [];
			first.subscribe(() => {
				if (!first.getSnapshot().refreshing) return;
				next.push(store.prefetch(item, 2), store.prefetch(item, 3));
				stop();
			});
			store.invalidate(['todo']);
			await Promise.all(next);
			expect(store.read(item, 2).getSnapshot()).toMatchObject({ value: 12, stale: false });
			expect(third.getSnapshot()).toMatchObject({ value: 13, stale: false });
		} finally {
			await store.dispose();
		}
	});

	it('leaves an invalidated prefetch idle without a reader', async () => {
		const { store, calls, handle } = pendingReads();
		const prefetch = store.prefetch(count, undefined);
		await settled();
		store.invalidate(['todo']);
		await settled();
		for (const call of calls) call.resolve({ ok: true, value: 2 });
		await prefetch;
		await settled();
		expect(handle.getSnapshot().status).toBe('pending');
		await store.dispose();
	});

	it.each(['invalidate', 'invalidate on abort', 'refresh on abort'])(
		'ends the old refresh when a read is forgotten (%s)',
		async (action) => {
			let next: Promise<void> | undefined;
			const { store, calls, handle } = pendingReads(() => {
				if (action === 'invalidate on abort') store.invalidate(['todo']);
				if (action === 'refresh on abort') next = handle.refresh();
			});
			const inspect = vi.fn(() => handle.getSnapshot());
			const refresh = handle.refresh().then(inspect);
			await settled();
			const forgotten = store.forget(count, undefined);
			if (action === 'invalidate') store.invalidate(['todo']);
			await forgotten;
			await settled();
			expect(inspect).toHaveBeenCalled();
			expect((await refresh).status).toBe('pending');
			if (action === 'refresh on abort') {
				calls[1]!.resolve({ ok: true, value: 3 });
				await next;
				expect(handle.getSnapshot().value).toBe(3);
			} else {
				for (const call of calls) call.resolve({ ok: true, value: 3 });
				await settled();
				expect(handle.getSnapshot().status).toBe('pending');
			}
			await store.dispose();
		},
	);

	it('waits for the whole feed change when it both replaces and invalidates a read', async () => {
		const { store, calls, handle } = pendingReads();
		const refresh = handle.refresh();
		handle.subscribe(() => {});
		await settled();
		receive(store, [{ read: count, value: 2 }, { invalidates: ['todo'] }]);
		await settled();
		calls[1]!.resolve({ ok: true, value: 3 });
		await refresh;
		expect(handle.getSnapshot()).toMatchObject({ value: 3, refreshing: false });
		await store.dispose();
	});

	it.each(['dispose', 'retire'] as const)('releases a pending refresh on %s', async (close) => {
		const { store, handle } = pendingReads();
		const refresh = handle.refresh();
		await settled();
		await store[close]();
		await refresh;
		expect(handle.getSnapshot().status).toBe('pending');
	});

	it('releases other pending refreshes even if a subscriber throws during disposal', async () => {
		const { store, handle } = pendingReads();
		const error = new Error('notification failed');
		handle.subscribe(
			() => {
				throw error;
			},
			{ fetch: false },
		);
		const released = vi.fn();
		void store.read(todos).refresh().then(released);
		await settled();
		expect(() => store.dispose()).toThrow(error);
		await settled();
		expect(released).toHaveBeenCalled();
	});

	it('takes the replacement from a write reply without waiting for the old transport', async () => {
		const server = createServer();
		const store = createDataStore({
			transport: (request, signal) =>
				request.kind === 'read' ? new Promise(() => {}) : server.transport(request, signal),
		});
		const list = store.read(todos);
		await store.publish(
			todos,
			undefined,
			server.rows.map((row) => ({ ...row })),
		);
		list.subscribe(() => {});
		const refresh = list.refresh();
		server.rows[0]!.title = 'Night tides';
		await store.write(setDone, { id: 'a', done: true });
		await refresh;
		expect(list.getSnapshot()).toMatchObject({ value: server.rows, refreshing: false });
		await store.dispose();
	});
});

describe('octane/data store', () => {
	it('lets a paused reader follow a live reader without keeping its fetches active', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const handle = store.read(todos);
		const titles: Array<string | undefined> = [];
		const stop = handle.subscribe(() => titles.push(handle.getSnapshot().value?.[0]?.title), {
			fetch: false,
		});
		await settled();
		expect(server.log).toEqual([]);
		expect(handle.getSnapshot().status).toBe('pending');

		const live = await observe(handle);
		expect(titles.at(-1)).toBe('Tides');
		live.stop();
		server.rows[0]!.title = 'Atoll';
		await store.write(setDone, { id: 'a', done: true });
		store.invalidate(['todo']);
		await settled();
		expect(handle.getSnapshot().value?.[0]?.done).toBe(true);
		expect(titles.at(-1)).toBe('Tides');
		expect(server.log).toEqual(['list', 'setDone true']);

		await handle.refresh();
		expect(titles.at(-1)).toBe('Atoll');
		const forgotten = store.forget(todos, undefined);
		expect(titles.at(-1)).toBeUndefined();
		await forgotten;
		await store.publish(todos, undefined, server.rows);
		expect(titles.at(-1)).toBe('Atoll');
		await store.retire();
		expect(titles.at(-1)).toBeUndefined();
		stop();
	});

	it('does no network work until a read is observed, and shares one load', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);

		expect(list.getSnapshot().status).toBe('pending');
		expect(list.getSnapshot()).toBe(list.getSnapshot());
		expect(server.log).toEqual([]);

		list.subscribe(() => {});
		store.read(todos, undefined).subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		expect(server.log).toEqual(['list']);
		expect(list.getSnapshot().value).toEqual([{ id: 'a', title: 'Tides', done: false }]);
	});

	it('keeps distinct wire inputs separate while sharing equivalent plain objects', async () => {
		const query = read({
			name: 'lookup',
			input: schema<unknown>(() => true),
			output: schema<number>(() => true),
		});
		let calls = 0;
		const store = createDataStore({ transport: async () => ({ ok: true, value: ++calls }) });
		const cyclic: unknown[] = [];
		cyclic.push(cyclic);
		const inputs = [
			cyclic,
			new Map([['q', 1]]),
			new Map([['q', 2]]),
			{},
			new Set([1]),
			null,
			NaN,
			{ x: undefined },
			'2020-01-01T00:00:00.000Z',
			new Date('2020-01-01'),
			1n,
			{ a: 1, b: 2 },
			// Primitives and flat objects that print alike but are different inputs.
			1,
			'1',
			0,
			-0,
			true,
			'true',
			'null',
			Object.assign(Object.create(null), { a: 1, b: 2 }),
			{ a: 'b","c":1' },
			{ a: 'b', c: 1 },
			{ 'a,b': 1 },
			{ a: { b: 1 } },
		];
		for (const input of inputs) await store.prefetch(query, input);
		expect(inputs.map((input) => store.read(query, input).getSnapshot().value)).toEqual(
			inputs.map((_, i) => i + 1),
		);
		expect(store.read(query, { b: 2, a: 1 })).toBe(store.read(query, { a: 1, b: 2 }));
		expect(store.read(query, { a: 'b', c: 1 })).toBe(store.read(query, { c: 1, a: 'b' }));
		await store.retire();
	});

	it('keeps a value whose retention is longer than a timer can wait', async () => {
		const server = createServer();
		const kept = read({ ...todos, keep: Infinity, fresh: Infinity } as any) as typeof todos;
		const store = createDataStore({ transport: server.transport });
		await store.prefetch(kept, undefined);
		await new Promise((resolve) => setTimeout(resolve, 20));
		await store.prefetch(kept, undefined);
		expect(store.read(kept).getSnapshot().status).toBe('ready');
		expect(server.log).toEqual(['list']);
		await store.retire();
	});

	it('prefetches once until a reader shows the value, then reloads by age', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		// Hovering a link, then the route it opens: its reader shows the first load.
		await store.prefetch(todos, undefined);
		await store.prefetch(todos, undefined);
		const list = store.read(todos, undefined);
		const stop = list.subscribe(() => {});
		await settled();
		expect(server.log).toEqual(['list']);
		stop();
		await store.prefetch(todos, undefined);
		expect(server.log).toEqual(['list', 'list']);
		await store.retire();
	});

	it('rejoins the current read when an evicted handle is observed or refreshed', async () => {
		const clock = installTestClock();
		try {
			const server = createServer();
			const contract = { ...todos, keep: 5, fresh: 60_000 };
			const store = createDataStore({ transport: server.transport });
			const old = store.read(contract, undefined);
			await store.prefetch(contract, undefined);
			await clock.advance(6);
			const current = store.read(contract, undefined);
			const stop = current.subscribe(() => {});
			const stopOld = old.subscribe(() => {});
			await store.prefetch(contract, undefined);
			expect(server.log).toEqual(['list', 'list']);
			server.rows[0]!.title = 'Atoll';
			await old.refresh();
			expect(current.getSnapshot().value?.[0]?.title).toBe('Atoll');
			expect(old.getSnapshot()).toBe(current.getSnapshot());
			stopOld();
			stop();
			await store.retire();
		} finally {
			clock.uninstall();
		}
	});

	it('calls the transport after the synchronous work that started a load', async () => {
		const server = createServer();
		const calls: string[] = [];
		const store = createDataStore({
			transport: (request, signal) => {
				calls.push(request.name);
				return server.transport(request, signal);
			},
		});

		// A component that reads unloaded data starts the load while it renders.
		const load = store.prefetch(todos, undefined);
		expect(calls).toEqual([]);
		await load;
		expect(calls).toEqual(['todos.list']);
	});

	it('shows a patch in every view at once and settles it in one round trip', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		const first = store.read(firstTodo, undefined);
		await observe(list);
		await observe(first);
		server.log.length = 0;

		const saved = store.write(setDone, { id: 'a', done: true });
		// Same task as the call: no reply has arrived yet.
		expect(list.getSnapshot().value![0].done).toBe(true);
		expect(first.getSnapshot().value!.todo.done).toBe(true);

		await saved;
		await settled();
		// The write's response carried both reads, so neither reloaded.
		expect(server.log).toEqual(['setDone true', 'list', 'first']);
		expect(list.getSnapshot().value![0].done).toBe(true);
		expect(list.getSnapshot().stale).toBe(true);
		expect(list.getSnapshot().refreshing).toBe(false);
	});

	it('uses the operation ID as the new row ID, and removes a row by ID', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		await observe(list);

		const added = store.write(addTodo, { title: 'Night tides' });
		const optimistic = list.getSnapshot().value![1];
		expect(optimistic).toMatchObject({ title: 'Night tides', done: false });
		await added;
		await settled();
		expect(list.getSnapshot().value).toHaveLength(2);
		expect(list.getSnapshot().value![1].id).toBe(optimistic.id);
		expect(server.rows[1].id).toBe(optimistic.id);

		const removed = store.write(removeTodo, { id: 'a' });
		expect(list.getSnapshot().value!.map((todo) => todo.id)).toEqual([optimistic.id]);
		await removed;
		await settled();
		expect(list.getSnapshot().value!.map((todo) => todo.id)).toEqual([optimistic.id]);
	});

	it('removes only the rejected edit and keeps newer server data', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		await observe(list);

		// The row is renamed and then deleted remotely, so the write is refused.
		server.rows[0].title = 'Night tides';
		await list.refresh();
		server.rows.length = 0;
		const saved = store.write(setDone, { id: 'a', done: true });
		expect(list.getSnapshot().value![0]).toMatchObject({ title: 'Night tides', done: true });

		await expect(saved).rejects.toMatchObject({ name: 'DataError', code: 'missing' });
		expect(list.getSnapshot().value![0]).toMatchObject({ title: 'Night tides', done: false });
	});

	it('never validates on the client alone: the server refuses forged input', async () => {
		const server = createServer();
		const reply = await server.transport(
			{ kind: 'write', name: 'todos.setDone', input: { id: 'a', done: 'yes' }, operationId: 'x' },
			new AbortController().signal,
		);
		expect(reply).toMatchObject({ ok: false, code: 'invalid' });
		expect(server.log).toEqual([]);

		const store = createDataStore({ transport: server.transport });
		await expect(store.write(setDone, { id: 'a', done: 'yes' as any })).rejects.toBeInstanceOf(
			DataError,
		);
		expect(server.log).toEqual([]);
	});

	it('keeps a committed write with an invalid server output uncertain until its receipt is known', async () => {
		const positive = schema<number>((value) => typeof value === 'number' && value > 0);
		const mark = write({
			name: setDone.name,
			input: setDone.input,
			patches: Todo,
			output: positive,
		});
		const applied: string[] = [];
		const handler = createDataHandler({}, (handle) => [
			handle(todos, () => [{ id: 'a', title: 'Tides', done: applied.length > 0 }]),
			handle(mark, (_input, call) => {
				applied.push(call.operationId);
				return 0;
			}),
		]);
		const store = createDataStore({
			transport: handler.transport(new Request('https://app.test/')),
		});
		const list = store.read(todos, undefined);
		await observe(list);

		const result = await store.write(mark, { id: 'a', done: true }).catch((error) => error);
		expect(result).toBeInstanceOf(DataUncertainError);
		expect(applied).toEqual([result.operationId]);
		expect(list.getSnapshot().value![0].done).toBe(true);
		store.settle(result.operationId, true);
		await vi.waitFor(() => expect(list.getSnapshot().refreshing).toBe(false));
		expect(list.getSnapshot().value![0].done).toBe(true);
		expect(applied).toHaveLength(1);
	});

	it('keeps an uncertain edit without counting it twice, until its outcome is named', async () => {
		const server = createServer();
		let dropReply = true;
		const transport: Transport = async (request, signal) => {
			const reply = await server.transport(request, signal);
			if (request.kind === 'write' && dropReply) throw new Error('connection reset');
			return reply;
		};
		const store = createDataStore({ transport });
		const list = store.read(todos, undefined);
		await observe(list);

		// The server commits the write; only the reply is lost.
		const error = (await store
			.write(addTodo, { title: 'Night tides' })
			.catch((thrown) => thrown)) as DataUncertainError;
		expect(error).toBeInstanceOf(DataUncertainError);
		expect(server.rows).toHaveLength(2);
		expect(list.getSnapshot().value).toHaveLength(2);

		// A reload that already includes the write shows it once, not twice.
		await list.refresh();
		expect(list.getSnapshot().value).toHaveLength(2);

		store.settle(error.operationId, true);
		await vi.waitFor(() => expect(list.getSnapshot().refreshing).toBe(false));
		expect(list.getSnapshot().value).toHaveLength(2);

		// A write that did not land is removed when a lookup says so.
		dropReply = false;
		const lost: Transport = () => Promise.reject(new Error('offline'));
		const offline = createDataStore({
			transport: (request, signal) =>
				request.kind === 'write' ? lost(request, signal) : server.transport(request, signal),
		});
		const offlineList = offline.read(todos, undefined);
		await observe(offlineList);
		const failed = (await offline
			.write(removeTodo, { id: 'a' })
			.catch((thrown) => thrown)) as DataUncertainError;
		expect(offlineList.getSnapshot().value).toHaveLength(1);
		offline.settle(failed.operationId, false);
		expect(offlineList.getSnapshot().value).toHaveLength(2);
	});

	it('can settle a write when its transport rejected with a DataError after committing', async () => {
		const server = createServer();
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.kind === 'write') throw new DataError('unreadable');
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		await observe(list);
		const error = await store.write(setDone, { id: 'a', done: true }).catch((reason) => reason);
		if (!(error instanceof DataUncertainError)) throw new Error('expected an uncertain write');
		expect(list.getSnapshot().value![0].done).toBe(true);
		store.settle(error.operationId, true);
		await vi.waitFor(() => expect(list.getSnapshot().refreshing).toBe(false));
		expect(server.log.filter((line) => line.startsWith('setDone'))).toEqual(['setDone true']);
	});

	it('sends writes to one entity in the order they were submitted', async () => {
		const server = createServer();
		let writes = 0;
		const store = createDataStore({
			// The first write is the slowest to reach the server.
			transport: async (request, signal) => {
				if (request.kind === 'write' && writes++ === 0) await new Promise((r) => setTimeout(r, 20));
				return server.transport(request, signal);
			},
		});
		const list = store.read(todos, undefined);
		await observe(list);

		const sent = [true, false].map((done) => store.write(setDone, { id: 'a', done }));
		expect(list.getSnapshot().value![0].done).toBe(false);
		await Promise.all(sent);
		await settled();

		expect(server.log.filter((line) => line.startsWith('setDone'))).toEqual([
			'setDone true',
			'setDone false',
		]);
		expect(server.rows[0].done).toBe(false);
		expect(list.getSnapshot().value![0].done).toBe(false);
	});

	it('still sends a later edit to a record after an earlier edit to it is refused', async () => {
		const server = createServer();
		let writes = 0;
		const store = createDataStore({
			transport: async (request, signal) => {
				if (request.kind === 'write' && writes++ === 0) {
					await new Promise((resolve) => setTimeout(resolve, 20));
					return { ok: false, code: 'conflict' };
				}
				return server.transport(request, signal);
			},
		});
		const list = store.read(todos, undefined);
		await observe(list);

		const first = store.write(setDone, { id: 'a', done: true }).catch((error) => error);
		const second = store.write(setDone, { id: 'a', done: false });
		expect(await first).toMatchObject({ name: 'DataError', code: 'conflict' });
		await second;
		await settled();

		// Order is kept, but the second edit does not depend on the first succeeding.
		expect(server.log.filter((line) => line.startsWith('setDone'))).toEqual(['setDone false']);
		expect(list.getSnapshot().value![0].done).toBe(false);
	});

	it('keeps a confirmed edit visible until a value that includes it arrives', async () => {
		const server = createServer();
		let release!: () => void;
		let held = false;
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				// This service returns no refreshed reads, and its reload is slow.
				if (request.kind === 'write') return { ok: true, value: undefined };
				if (held) await new Promise<void>((resolve) => (release = resolve));
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		await observe(list);
		held = true;

		await store.write(setDone, { id: 'a', done: true });
		expect(list.getSnapshot()).toMatchObject({ refreshing: true });
		expect(list.getSnapshot().value![0].done).toBe(true);

		await vi.waitFor(() => expect(release).toBeDefined());
		release();
		await vi.waitFor(() => expect(list.getSnapshot().refreshing).toBe(false));
		expect(list.getSnapshot().value![0].done).toBe(true);
	});

	it('does not let a superseded reply overwrite a newer value', async () => {
		const server = createServer();
		let releaseFirst!: () => void;
		let reads = 0;
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (reads++ === 0) await new Promise<void>((resolve) => (releaseFirst = resolve));
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(releaseFirst).toBeDefined());

		server.rows[0].title = 'Night tides';
		await list.refresh();
		expect(list.getSnapshot().value![0].title).toBe('Night tides');

		releaseFirst();
		await settled();
		expect(list.getSnapshot().value![0].title).toBe('Night tides');
	});

	it('serves a fresh value without reloading and keeps a stale one visible while it reloads', async () => {
		const clock = installTestClock();
		try {
			const server = createServer();
			const fresh = read({ ...todos, name: 'todos.list', fresh: 1_000 } as any) as typeof todos;
			const store = createDataStore({ transport: server.transport });
			const list = store.read(fresh, undefined);
			const stop = list.subscribe(() => {});
			await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
			stop();

			list.subscribe(() => {})();
			expect(server.log).toEqual(['list']);

			await clock.advance(999);
			list.subscribe(() => {})();
			expect(server.log).toEqual(['list']);

			await clock.advance(1);
			list.subscribe(() => {});
			expect(list.getSnapshot()).toMatchObject({ status: 'ready', refreshing: true });
			expect(list.getSnapshot().value).toHaveLength(1);
			await vi.waitFor(() => expect(list.getSnapshot().refreshing).toBe(false));
			expect(server.log).toEqual(['list', 'list']);
		} finally {
			clock.uninstall();
		}
	});

	it('lands an unobserved load even when retention is short, and reloads cleanly after eviction', async () => {
		const server = createServer();
		const brief = read({ ...todos, keep: 5 } as any) as typeof todos;
		const store = createDataStore({
			transport: async (request, signal) => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				// Like fetch, this transport fails a request whose signal was aborted.
				signal.throwIfAborted();
				return server.transport(request, signal);
			},
		});
		const list = store.read(brief, undefined);

		await store.prefetch(brief, undefined);
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', error: undefined });

		// Retention ends, the entry is dropped, and observing it again starts a clean load.
		await new Promise((resolve) => setTimeout(resolve, 20));
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
		expect(list.getSnapshot().error).toBeUndefined();
	});

	it('stops showing a value to a mounted reader once it expires', async () => {
		vi.useFakeTimers();
		try {
			const server = createServer();
			const shortLived = read({ ...todos, fresh: 10_000, expire: 1_000 } as any) as typeof todos;
			const store = createDataStore({ transport: server.transport });
			const list = store.read(shortLived, undefined);
			const notify = vi.fn();
			list.subscribe(notify);
			await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
			notify.mockClear();

			vi.advanceTimersByTime(1_000);
			expect(list.getSnapshot()).toMatchObject({ status: 'pending', value: undefined });
			expect(notify).toHaveBeenCalled();
			await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
			expect(server.log).toEqual(['list', 'list']);
		} finally {
			vi.useRealTimers();
		}
	});

	it('reloads for the next reader after a value expired or was evicted unobserved', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const options = { ...todos, fresh: 10_000 };
		const cases = [
			read({ ...options, name: 'todos.list', expire: 10 } as any) as typeof todos,
			read({ ...options, name: 'todos.list', keep: 5, expire: 30 } as any) as typeof todos,
		];
		for (const [index, contract] of cases.entries()) {
			const list = store.read(contract, { case: index } as any);
			await store.prefetch(contract, { case: index } as any);
			expect(list.getSnapshot().status).toBe('ready');
			server.log.length = 0;

			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(list.getSnapshot().value).toBeUndefined();
			list.subscribe(() => {});
			await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
			expect(server.log).toContain('list');
		}
	});

	it('restarts a first load that may predate a write which only names tags', async () => {
		const server = createServer();
		const reindex = write({
			name: 'todos.setDone',
			input: { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } },
			invalidates: ['todo'],
		});
		const releases: Array<() => void> = [];
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.kind === 'read') await new Promise<void>((resolve) => releases.push(resolve));
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(releases).toHaveLength(1));

		// The first load read `done: false`; the write lands before that reply is delivered.
		await store.write(reindex, { id: 'a', done: true });
		await vi.waitFor(() => expect(releases).toHaveLength(2));
		for (const release of releases) release();
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
		expect(list.getSnapshot().value![0].done).toBe(true);
	});

	it('does not restart an unrelated first load when a write confirms', async () => {
		const server = createServer();
		const settings = read({
			name: 'settings',
			output: { '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) } },
		});
		let settingsLoads = 0;
		let release!: () => void;
		const store = createDataStore({
			transport: async (request, signal) => {
				if (request.name !== 'settings') return server.transport(request, signal);
				settingsLoads++;
				await new Promise<void>((resolve) => (release = resolve));
				return { ok: true, value: { theme: 'dark' } };
			},
		});
		const list = store.read(todos, undefined);
		await observe(list);
		const page = store.read(settings, undefined);
		page.subscribe(() => {});

		await store.write(setDone, { id: 'a', done: true });
		await settled();
		release();
		await vi.waitFor(() => expect(page.getSnapshot().status).toBe('ready'));
		expect(settingsLoads).toBe(1);
	});

	it("sends the caller's input, so a schema that transforms it validates on the server too", async () => {
		const received: unknown[] = [];
		const rename = write({
			name: 'rename',
			// Accepts a string and produces a number; its own output would be refused.
			input: {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate: (value) =>
						typeof value === 'string'
							? { value: Number(value) }
							: { issues: [{ message: 'expected a string' }] },
				},
			},
		});
		const handler = createDataHandler({}, (handle) => [
			handle(rename, (input) => void received.push(input)),
		]);
		const store = createDataStore({
			transport: httpTransport('https://app.test/data', {
				fetch: (url, init) => handler(new Request(url as string, init)),
			}),
		});

		await store.write(rename, '42' as any);
		expect(received).toEqual([42]);
	});

	it('retires queued writes before invoking their transport', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const first = store.write(setDone, { id: 'a', done: true });
		const second = store.write(setDone, { id: 'a', done: false });
		store.retire();

		await Promise.all(
			[first, second].map((result) => expect(result).rejects.toBeInstanceOf(DataRetiredError)),
		);
		expect(server.log).toEqual([]);
	});

	it('refuses work for a retired account and ignores its late replies', async () => {
		const server = createServer();
		let release!: () => void;
		const store = createDataStore({
			transport: async (request, signal) => {
				await new Promise<void>((resolve) => (release = resolve));
				return server.transport(request, signal);
			},
		});
		const list = store.read(todos, undefined);
		const notify = vi.fn();
		list.subscribe(notify);

		// A callback that began under this account still holds this store.
		const lateInvalidate = () => store.invalidate(['todo']);
		// Let the read reach the transport before retiring its account.
		await vi.waitFor(() => expect(release).toBeDefined());
		store.retire();
		release();
		await settled();

		expect(list.getSnapshot().status).toBe('pending');
		expect(lateInvalidate).toThrow(DataRetiredError);
		// A render still holding the retired store sees nothing and starts nothing.
		const stale = store.read(todos, undefined);
		stale.subscribe(() => {});
		expect(stale.getSnapshot().status).toBe('pending');
		await settled();
		// Only the load that started before retirement reached the server.
		expect(server.log).toEqual(['list']);
		expect(() => store.write(setDone, { id: 'a', done: true })).toThrow(DataRetiredError);
	});

	it('rejects a request from another origin', async () => {
		const server = createServer();
		const response = await server.handler(
			new Request('https://app.test/data', {
				method: 'POST',
				headers: { origin: 'https://evil.test' },
				body: '[]',
			}),
		);
		expect(response.status).toBe(403);
		expect(server.log).toEqual([]);
	});
});

describe('octane/data server render and hydration', () => {
	const page = new Request('https://app.test/');

	/** Render on the server: load in process, render for `elapsed` ms, then hand the client its seed. */
	async function serverRender(
		server: ReturnType<typeof createServer>,
		contract = todos,
		elapsed = 0,
	) {
		const store = createDataStore({ transport: server.handler.transport(page) });
		await store.prefetch(contract, undefined);
		if (elapsed) vi.advanceTimersByTime(elapsed);
		const seed = store.dehydrate();
		store.retire();
		return seed;
	}

	it('loads in process on the server, and hydrates without waiting or loading again', async () => {
		const server = createServer();
		const seed = await serverRender(server);
		expect(server.log).toEqual(['list']);

		const client = createDataStore({ transport: server.transport, seed });
		const list = client.read(todos, undefined);
		// The first render reads the server's value synchronously.
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', value: [{ title: 'Tides' }] });
		list.subscribe(() => {});
		await settled();
		expect(server.log).toEqual(['list']);

		// The adopted value is ordinary state: edits apply over it.
		const saved = client.write(setDone, { id: 'a', done: true });
		expect(list.getSnapshot().value![0].done).toBe(true);
		await saved;
	});

	it('hydrates a route that prefetches its reads without loading them again', async () => {
		const server = createServer();
		const seed = await serverRender(server);
		const client = createDataStore({ transport: server.transport, seed });
		// The route's own prefetch runs on the hydrating page too, before any component reads.
		await client.prefetch(todos, undefined);
		const list = client.read(todos, undefined);
		expect(list.getSnapshot()).toMatchObject({ status: 'ready', value: [{ title: 'Tides' }] });
		list.subscribe(() => {});
		await settled();
		expect(server.log).toEqual(['list']);

		// Once the value has been shown, a prefetch reloads it by age, as a new reader does.
		await client.prefetch(todos, undefined);
		expect(server.log).toEqual(['list', 'list']);
		await client.retire();
	});

	it('refreshes a read invalidated before the server sent its seed', async () => {
		const server = createServer();
		const contract = { ...todos, tags: ['shelf'], fresh: 60_000 };
		const rendering = createDataStore({ transport: server.transport });
		await rendering.prefetch(contract, undefined);
		rendering.invalidate(['shelf']);
		const client = createDataStore({ transport: server.transport, seed: rendering.dehydrate() });
		const list = client.read(contract, undefined);
		expect(list.getSnapshot().stale).toBe(true);
		const stop = list.subscribe(() => {});
		await vi.waitFor(() => expect(server.log).toEqual(['list', 'list']));
		stop();
		await rendering.retire();
		await client.retire();
	});

	it.each([-86_400_000, 86_400_000])(
		'counts elapsed client time and supplied seed age with a client clock skew of %i ms',
		async (skew) => {
			vi.useFakeTimers();
			try {
				const server = createServer();
				const contract = { ...todos, expire: 100, fresh: 100 };
				const seed = await serverRender(server, contract);
				vi.setSystemTime(Date.now() + skew);
				const open = (seedAge?: number) =>
					createDataStore({ transport: server.transport, seed, seedAge });
				const immediately = open();
				expect(immediately.read(contract, undefined).getSnapshot().status).toBe('ready');
				const late = open();
				const inTransit = open(75);
				vi.advanceTimersByTime(30);
				expect(inTransit.read(contract, undefined).getSnapshot().status).toBe('pending');
				vi.advanceTimersByTime(70);
				expect(late.read(contract, undefined).getSnapshot().status).toBe('pending');
				await Promise.all([immediately.retire(), late.retire(), inTransit.retire()]);
			} finally {
				vi.useRealTimers();
			}
		},
	);

	it('falls back to a load when asynchronous seed validation rejects', async () => {
		const server = createServer();
		const seed = await serverRender(server);
		const output = {
			'~standard': {
				...todos.output['~standard'],
				async validate(value: unknown) {
					if ((value as TodoItem[])[0]?.title === 'Tides') throw new Error('old value');
					return { value: value as TodoItem[] };
				},
			},
		};
		server.rows[0]!.title = 'Atoll';
		const contract = { ...todos, output };
		const client = createDataStore({ transport: server.transport, seed });
		await client.prefetch(contract, undefined);
		expect(client.read(contract, undefined).getSnapshot().value?.[0]?.title).toBe('Atoll');
		await settled();
		await client.retire();
	});

	it('runs the same validation in process as over HTTP', async () => {
		const server = createServer();
		const transport = server.handler.transport(page);
		const reply = await transport(
			{ kind: 'write', name: 'todos.setDone', input: { id: 'a', done: 'yes' }, operationId: 'x' },
			new AbortController().signal,
		);
		expect(reply).toMatchObject({ ok: false, code: 'invalid' });
		expect(server.log).toEqual([]);
	});

	it("keeps the server value's age, so freshness and expiry count from the server load", async () => {
		vi.useFakeTimers();
		try {
			const server = createServer();
			const timed = read({ ...todos, fresh: 1_000, expire: 3_000 } as any) as typeof todos;
			// The rest of the page took 600 ms to render after the value loaded.
			const seed = await serverRender(server, timed, 600);
			const client = createDataStore({ transport: server.transport, seed });
			const list = client.read(timed, undefined);
			list.subscribe(() => {})();
			expect(list.getSnapshot()).toMatchObject({ status: 'ready', stale: false });

			vi.advanceTimersByTime(400);
			expect(list.getSnapshot().stale).toBe(false);
			// Snapshots are cached between changes; the next observer sees its age.
			const stop = list.subscribe(() => {});
			expect(list.getSnapshot()).toMatchObject({ status: 'ready', refreshing: true });
			stop();

			// Expiry fires 3 s after the server load, not 3 s after hydration.
			vi.advanceTimersByTime(2_000);
			expect(list.getSnapshot().status).toBe('pending');
		} finally {
			vi.useRealTimers();
		}
	});

	it('loads normally when a value expired during the render or no longer matches the schema', async () => {
		vi.useFakeTimers();
		try {
			const server = createServer();
			const timed = read({ ...todos, expire: 500 } as any) as typeof todos;
			const seed = await serverRender(server, timed, 500);
			const expired = createDataStore({ transport: server.transport, seed });
			expect(expired.read(timed, undefined).getSnapshot().status).toBe('pending');
		} finally {
			vi.useRealTimers();
		}

		// The client is a newer build whose schema refuses the value the server sent.
		const server = createServer();
		const seed = await serverRender(server);
		const stricter = read({
			...todos,
			output: {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate: () => ({ issues: [{ message: 'needs a revision' }] }),
				},
			},
		} as any) as typeof todos;
		const client = createDataStore({ transport: server.transport, seed });
		const list = client.read(stricter, undefined);
		expect(list.getSnapshot().status).toBe('pending');
	});

	it('writes a seed that cannot close the script element it is embedded in', async () => {
		const server = createServer();
		server.rows[0].title = '</script><script>alert(1)</script>';
		const seed = await serverRender(server);
		expect(seed).not.toContain('<');

		const client = createDataStore({ transport: server.transport, seed });
		expect(client.read(todos, undefined).getSnapshot().value![0].title).toBe(
			'</script><script>alert(1)</script>',
		);
	});
});

describe('octane/data server-assigned IDs and server transactions', () => {
	/** A server that assigns its own IDs and can refuse a title, holding create replies until released. */
	function assigningServer(refuse = '') {
		const rows: TodoItem[] = [];
		const log: string[] = [];
		const held: Array<() => void> = [];
		let next = 0;
		const handler = createDataHandler({}, (handle) => [
			handle(todos, () => rows.map((row) => ({ ...row }))),
			handle(addAssigned, (input) => {
				log.push(`add ${input.title}`);
				if (input.title === refuse) throw new DataError('duplicate');
				const row = { id: `srv-${++next}`, title: input.title, done: false };
				rows.push(row);
				return { ...row };
			}),
			handle(setDone, (input) => {
				log.push(`setDone ${input.id} ${input.done}`);
				const row = rows.find((item) => item.id === input.id);
				if (!row) throw new DataError('missing');
				row.done = input.done;
			}),
		]);
		const http = httpTransport('https://app.test/data', {
			fetch: (url, init) => handler(new Request(url as string, init)),
		});
		// Creates wait until released; the store calls its transport asynchronously,
		// so a release may come before the create has reached the transport.
		let released = false;
		const transport: Transport = async (request, signal) => {
			if (request.name === 'todos.addAssigned' && !released)
				await new Promise<void>((resolve) => held.push(resolve));
			return http(request, signal);
		};
		const release = () => {
			released = true;
			held.splice(0).forEach((resolve) => resolve());
		};
		return { rows, log, transport, release };
	}

	const addAssigned = write({
		name: 'todos.addAssigned',
		input: schema<{ title: string }>((value) => typeof value?.title === 'string'),
		output: schema<TodoItem>(isTodo),
		creates: Todo,
		draft: (input, id) => ({ id, title: input.title, done: false }),
		serverId: (row) => row.id,
	});

	it('holds an edit to a new record until the server names it, then sends it with that ID', async () => {
		const server = assigningServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		const added = store.write(addAssigned, { title: 'Tides' });
		const local = list.getSnapshot().value![0].id;
		const starred = store.write(setDone, { id: local, done: true });
		expect(list.getSnapshot().value).toEqual([{ id: local, title: 'Tides', done: true }]);
		await settled();
		// The create is still on its way, and the edit waits for it.
		expect(server.log).toEqual([]);

		server.release();
		await Promise.all([added, starred]);
		await vi.waitFor(() => expect(list.getSnapshot().refreshing).toBe(false));
		expect(server.log).toEqual(['add Tides', 'setDone srv-1 true']);
		expect(server.rows).toEqual([{ id: 'srv-1', title: 'Tides', done: true }]);
		expect(list.getSnapshot().value).toEqual([{ id: 'srv-1', title: 'Tides', done: true }]);
	});

	it('refuses edits to a record whose create was refused, without sending them', async () => {
		const server = assigningServer('Tides');
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		const added = store.write(addAssigned, { title: 'Tides' }).catch((error) => error);
		const local = list.getSnapshot().value![0].id;
		const starred = store.write(setDone, { id: local, done: true }).catch((error) => error);
		server.release();

		expect(await added).toMatchObject({ code: 'duplicate' });
		expect(await starred).toMatchObject({ name: 'DataError', code: 'dependency' });
		expect(server.log).toEqual(['add Tides']);
		expect(list.getSnapshot().value).toEqual([]);
	});

	it('keeps edits waiting while a create is uncertain, and sends them once a lookup settles it', async () => {
		const server = assigningServer();
		let dropCreate = true;
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.name === 'todos.addAssigned' && dropCreate) throw new Error('connection reset');
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		const added = store.write(addAssigned, { title: 'Tides' }).catch((error) => error);
		const local = list.getSnapshot().value![0].id;
		const starred = store.write(setDone, { id: local, done: true });
		server.release();
		const error = (await added) as DataUncertainError;
		expect(error).toBeInstanceOf(DataUncertainError);
		await settled();
		expect(server.log).toEqual(['add Tides']);

		// A receipt lookup found the created record.
		dropCreate = false;
		store.settle(error.operationId, true, { ...server.rows[0] });
		await starred;
		expect(server.log).toEqual(['add Tides', 'setDone srv-1 true']);
		expect(server.rows[0]).toMatchObject({ id: 'srv-1', done: true });
	});

	it('keeps writes to a created record in order across the server naming it', async () => {
		const server = assigningServer();
		let setDones = 0;
		const store = createDataStore({
			transport: async (request, signal) => {
				// The first edit is the slowest to arrive.
				if (request.name === 'todos.setDone' && setDones++ === 0) {
					await new Promise((resolve) => setTimeout(resolve, 30));
				}
				return server.transport(request, signal);
			},
		});
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		const added = store.write(addAssigned, { title: 'Tides' });
		const local = list.getSnapshot().value![0].id;
		const starred = store.write(setDone, { id: local, done: true });
		server.release();
		await added;
		// The view now shows the server's ID; an edit through it queues behind the first.
		const unstarred = store.write(setDone, { id: 'srv-1', done: false });
		// A stale handler still holding the operation ID is rewritten and queued too.
		const stale = store.write(setDone, { id: local, done: false });
		await Promise.all([starred, unstarred, stale]);
		expect(server.log).toEqual([
			'add Tides',
			'setDone srv-1 true',
			'setDone srv-1 false',
			'setDone srv-1 false',
		]);
		expect(server.rows[0].done).toBe(false);
	});

	it('ends writes waiting on a create when the store is retired', async () => {
		const server = assigningServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		void store.write(addAssigned, { title: 'Tides' }).catch(() => {});
		const local = list.getSnapshot().value![0].id;
		const starred = store.write(setDone, { id: local, done: true });
		store.retire();
		await expect(starred).rejects.toBeInstanceOf(DataRetiredError);
		server.release();
		await settled();
		expect(server.log).not.toContainEqual(expect.stringMatching(/^setDone/));
	});

	it('marks stale only the inputs whose computed tags an invalidation names', async () => {
		const project = read({
			name: 'project',
			input: schema<string>((v) => typeof v === 'string'),
			output: schema<string>((v) => typeof v === 'string'),
			tags: (id) => [`project:${id}`],
		});
		const loads: string[] = [];
		const store = createDataStore({
			transport: async (request) => {
				loads.push(request.input as string);
				return { ok: true, value: `${request.input} v${loads.length}` };
			},
		});
		const a = store.read(project, 'a');
		const b = store.read(project, 'b');
		await observe(a);
		await observe(b);

		store.invalidate(['project:a']);
		await vi.waitFor(() => expect(a.getSnapshot().value).toBe('a v3'));
		await settled();
		expect(loads).toEqual(['a', 'b', 'a']);
		expect(b.getSnapshot().value).toBe('b v2');

		// A static tag still names every input.
		const all = read({
			name: 'projects',
			input: schema<string>((v) => typeof v === 'string'),
			output: schema<string>((v) => typeof v === 'string'),
			tags: ['project'],
		});
		store.read(all, 'a').subscribe(() => {});
		store.read(all, 'b').subscribe(() => {});
		await vi.waitFor(() => expect(loads).toHaveLength(5));
		store.invalidate(['project']);
		await vi.waitFor(() => expect(loads).toHaveLength(7));
	});

	it('invalidates and refreshes only the reads a write computes tags for from its input', async () => {
		const project = read({
			name: 'project',
			input: schema<string>((v) => typeof v === 'string'),
			output: schema<string>((v) => typeof v === 'string'),
			tags: (id) => [`project:${id}`],
		});
		const rename = write({
			name: 'rename',
			input: schema<{ id: string; title: string }>((v) => typeof v?.id === 'string'),
			invalidates: (input) => [`project:${input.id}`],
		});
		const titles: Record<string, string> = { a: 'Atlas', b: 'Bramble' };
		const requests: unknown[] = [];
		const store = createDataStore({
			transport: async (request) => {
				if (request.kind === 'read') {
					requests.push(['read', request.input]);
					return { ok: true, value: titles[request.input as string]! };
				}
				const { id, title } = request.input as { id: string; title: string };
				titles[id] = title;
				requests.push(['write', request.refresh]);
				return { ok: true, value: null };
			},
		});
		const a = store.read(project, 'a');
		const b = store.read(project, 'b');
		await observe(a);
		await observe(b);

		await store.write(rename, { id: 'b', title: 'Briar' });
		await vi.waitFor(() => expect(b.getSnapshot().value).toBe('Briar'));
		await settled();
		expect(requests).toEqual([
			['read', 'a'],
			['read', 'b'],
			['write', [{ name: 'project', input: 'b' }]],
			['read', 'b'],
		]);
		expect(a.getSnapshot().value).toBe('Atlas');
	});

	it('keeps a write to one round trip when its feed already supplied the same read', async () => {
		const counts = read({
			name: 'counts',
			tags: ['todo'],
			output: schema<{ done: number }>((v) => typeof v?.done === 'number'),
		});
		const requests: string[] = [];
		const store = createDataStore({
			transport: async (request) => {
				requests.push(request.kind);
				if (request.kind === 'read') return { ok: true, value: { done: 0 } };
				receive(store, [{ read: counts, value: { done: 1 } }]);
				return {
					ok: true,
					value: { id: 'a', title: 'Tides', done: true },
					refreshed: [{ name: counts.name, input: undefined, value: { done: 1 } }],
				};
			},
		});
		const count = store.read(counts, undefined);
		await observe(count);
		await store.write(setDone, { id: 'a', done: true });
		await settled();
		expect(requests).toEqual(['read', 'write']);
		expect(count.getSnapshot().value).toEqual({ done: 1 });
	});

	it('rechecks the whole read if a partial feed edit overtakes a validating write refresh', async () => {
		let resume!: () => void;
		let hold = false;
		const listRead = read({
			name: todos.name,
			entities: (list: TodoItem[]) => Todo.from(list),
			output: {
				'~standard': {
					version: 1,
					vendor: 'test',
					validate: async (value: unknown) => {
						if (hold) {
							hold = false;
							await new Promise<void>((resolve) => (resume = resolve));
						}
						return { value: value as TodoItem[] };
					},
				},
			},
		});
		const add = write({ name: addTodo.name, input: addTodo.input, invalidates: ['todo'] });
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(listRead, undefined);
		await observe(list);
		hold = true;
		await store.write(add, { title: 'New book' });
		await vi.waitFor(() => expect(resume).toBeDefined());
		// The feed only updates the first row. A full read must recover the other edit too.
		server.rows[1]!.title = 'Revised book';
		for (const title of ['First', 'Second', 'Third']) {
			server.rows[0]!.title = title;
			receive(store, [{ put: Todo, value: { ...server.rows[0]! } }]);
			await settled();
			expect(list.getSnapshot().value?.[0]?.title).toBe(title);
		}
		resume();
		await vi.waitFor(() => expect(list.getSnapshot().value).toEqual(server.rows));
		await store.dispose();
	});

	it.each(['prefetch', 'subscribe', 'expiry'])(
		'rechecks a bundled answer overtaken by a feed removal on %s',
		async (reason) => {
			const clock = installTestClock();
			const release = Promise.withResolvers<void>();
			const old = { id: 'a', title: 'Deleted', done: false };
			const next = { id: 'b', title: 'New', done: false };
			const list = {
				...todos,
				fresh: Infinity,
				expire: reason === 'expiry' ? 100 : Infinity,
				output: {
					'~standard': {
						...todos.output['~standard'],
						async validate(value: unknown) {
							const rows = value as TodoItem[];
							if (reason === 'expiry' || rows[0]?.id === old.id) await release.promise;
							return { value: rows };
						},
					},
				},
			};
			const transport: Transport = async (request) =>
				request.kind === 'write'
					? {
							ok: true,
							value: null,
							refreshed: request.refresh!.map((item) => ({ ...item, value: [old] })),
						}
					: { ok: true, value: [next] };
			const store = createDataStore({ transport });
			try {
				const handle = store.read(list);
				receive(store, [{ read: list, value: [old] }]);
				const stop = handle.subscribe(() => {});
				// Let the held list expire before the bundled reply itself expires.
				await clock.advance(50);
				await store.write(setDone, { id: old.id, done: true });
				receive(store, [{ remove: Todo, id: old.id }]);
				expect(handle.getSnapshot().value).toEqual([]);
				if (reason === 'expiry') {
					await clock.advance(50);
					expect(handle.getSnapshot().status).toBe('pending');
				} else {
					if (reason === 'prefetch') {
						stop();
						await store.prefetch(list, undefined);
					} else handle.subscribe(() => {});
					await clock.advance(0);
					expect(handle.getSnapshot().value).toEqual([next]);
				}
				release.resolve();
				await clock.advance(0);
				expect(handle.getSnapshot()).toMatchObject({ value: [next], stale: false });
				expect(store.dehydrate()).not.toContain(old.title);
			} finally {
				release.resolve();
				await store.dispose();
				clock.uninstall();
			}
		},
	);

	it('rechecks a shared read when concurrent writes deliver their refreshed values out of order', async () => {
		const server = createServer();
		const releases: Array<() => void> = [];
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (request.kind === 'write') await new Promise<void>((resolve) => releases.push(resolve));
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		await observe(list);

		const first = store.write(addTodo, { title: 'First' });
		await vi.waitFor(() => expect(releases).toHaveLength(1));
		const second = store.write(addTodo, { title: 'Second' });
		await vi.waitFor(() => expect(releases).toHaveLength(2));
		releases[1]!();
		await second;
		const seen: string[][] = [];
		const stop = list.subscribe(() => seen.push(list.getSnapshot().value!.map((row) => row.title)));
		releases[0]!();
		await first;
		await settled();

		expect(list.getSnapshot().value).toEqual(server.rows);
		expect(seen.every((titles) => titles.includes('Second'))).toBe(true);
		stop();
	});

	it('adopts every read a reply carries before notifying any reader', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		const first = store.read(firstTodo, undefined);
		const seen: boolean[] = [];
		list.subscribe(() => {
			// A reader of one view must never see the other mid-transaction.
			const listTitle = list.getSnapshot().value?.[0]?.title;
			const firstTitle = first.getSnapshot().value?.todo.title;
			if (listTitle !== undefined && firstTitle !== undefined) seen.push(listTitle === firstTitle);
		});
		first.subscribe(() => {});
		await vi.waitFor(() => expect(first.getSnapshot().status).toBe('ready'));
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));

		// The row changes on the server outside the store, then a write returns both reads.
		server.rows[0].title = 'Night tides';
		seen.length = 0;
		await store.write(setDone, { id: 'a', done: true });
		await vi.waitFor(() => expect(list.getSnapshot().value![0].title).toBe('Night tides'));
		await vi.waitFor(() => expect(first.getSnapshot().value!.todo.title).toBe('Night tides'));
		expect(seen.length).toBeGreaterThan(0);
		expect(seen.every(Boolean)).toBe(true);
	});
});

describe('octane/data publish and forget', () => {
	/** Validates asynchronously: a list whose first title is 'Older' takes longest. */
	const slow = read({
		name: 'todos.list',
		output: {
			'~standard': {
				version: 1,
				vendor: 'test',
				validate: (value: any) =>
					new Promise<{ value: TodoItem[] }>((resolve) =>
						setTimeout(() => resolve({ value }), value[0].title === 'Older' ? 20 : 0),
					),
			},
		},
		entities: (list: TodoItem[]) => Todo.from(list),
	});

	/** A server whose writes wait until the returned function is called. */
	function holdingWrites(server: ReturnType<typeof createServer>) {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const transport: Transport = async (request, signal) => {
			if (request.kind === 'write') await gate;
			return server.transport(request, signal);
		};
		return { transport, release };
	}

	it('shows a published value to readers, and a delayed older reply does not replace it', async () => {
		const server = createServer();
		let releaseRead!: () => void;
		let held = false;
		const store = createDataStore({
			transport: async (request, signal) => {
				const reply = await server.transport(request, signal);
				if (held) await new Promise<void>((resolve) => (releaseRead = resolve));
				return reply;
			},
		});
		const list = store.read(todos, undefined);
		const { notify } = await observe(list);
		held = true;
		void list.refresh();
		await vi.waitFor(() => expect(releaseRead).toBeDefined());

		notify.mockClear();
		await store.publish(todos, undefined, [{ id: 'a', title: 'Night tides', done: true }]);
		expect(notify).toHaveBeenCalled();
		expect(list.getSnapshot()).toMatchObject({
			status: 'ready',
			refreshing: false,
			value: [{ id: 'a', title: 'Night tides', done: true }],
		});

		releaseRead();
		await settled();
		expect(list.getSnapshot().value![0].title).toBe('Night tides');
	});

	it('keeps the later publish when an earlier one finishes validating last', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(slow, undefined);
		await observe(list);

		const older = store.publish(slow, undefined, [{ id: 'a', title: 'Older', done: false }]);
		const newer = store.publish(slow, undefined, [{ id: 'a', title: 'Newer', done: false }]);
		await Promise.all([older, newer]);
		expect(list.getSnapshot().value![0].title).toBe('Newer');
		// The confirmed value too, which the next change to any reader would show.
		expect(store.dehydrate()).toContain('Newer');
		expect(store.dehydrate()).not.toContain('Older');
	});

	it('lets a read asked for while a publish validates wait for it, not load over it', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(slow, undefined);
		const published = store.publish(slow, undefined, [{ id: 'a', title: 'Live', done: false }]);
		await Promise.all([published, store.prefetch(slow, undefined)]);
		await observe(list);
		expect(list.getSnapshot().value![0].title).toBe('Live');
		expect(server.log).toEqual([]);
	});

	it.each([
		['settles', true],
		['rolls back', false],
	])('%s a pending edit over a published value', async (_, applied) => {
		const server = createServer();
		const { transport, release } = holdingWrites(server);
		const store = createDataStore({ transport });
		const list = store.read(todos, undefined);
		await observe(list);

		server.rows[0].title = 'Night tides';
		// A refused write: the record was deleted on the server.
		if (!applied) server.rows.length = 0;
		const saved = store.write(setDone, { id: 'a', done: true });
		await store.publish(todos, undefined, [{ id: 'a', title: 'Night tides', done: false }]);
		expect(list.getSnapshot().value![0]).toMatchObject({ title: 'Night tides', done: true });

		release();
		await saved.catch(() => {});
		await settled();
		expect(list.getSnapshot().value![0]).toMatchObject({ title: 'Night tides', done: applied });
	});

	it('refuses a value its schema refuses, a view, and a retired store', async () => {
		const store = createDataStore({ transport: createServer().transport });
		await expect(store.publish(todos, undefined, [{ id: 'a' }])).rejects.toBeDefined();
		const open = view({
			name: 'todos.open',
			of: Todo,
			where: (todo) => !todo.done,
			order: [['title', 'asc']],
		});
		expect(() => store.publish(open, {}, [])).toThrow(TypeError);
		void store.retire();
		expect(() => store.publish(todos, undefined, [])).toThrow(DataRetiredError);
		expect(() => store.forget(todos, undefined)).toThrow(DataRetiredError);
	});

	it('shows a forgotten read pending without reloading it, until it is asked for again', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		const list = store.read(todos, undefined);
		const first = store.read(firstTodo, undefined);
		const { notify } = await observe(list);
		await observe(first);
		server.log.length = 0;

		notify.mockClear();
		await store.forget(todos, undefined);
		expect(notify).toHaveBeenCalled();
		expect(list.getSnapshot().status).toBe('pending');
		expect(first.getSnapshot().value!.todo.title).toBe('Tides');
		await settled();
		expect(server.log).toEqual([]);

		await store.prefetch(todos, undefined);
		expect(list.getSnapshot().value).toEqual([{ id: 'a', title: 'Tides', done: false }]);
		expect(server.log).toEqual(['list']);
	});
});
