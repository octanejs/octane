import * as devalue from 'devalue';
import { internals } from '../src/data/store.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createDataOwner,
	createMemoryFenceStorage,
	read,
	write,
	createReplica,
	createDataStore,
	feed,
	listen,
	memoryStorage,
	pubSubListener,
	type PersistOptions,
	type DataOwner,
	type DataReply,
	type OwnerPort,
	type DataStore,
	type FeedFrame,
} from '../src/data/index.js';
import {
	inspectData,
	dataClientId,
	dataInspectionContext,
	observeData,
	onDataEvent,
	type DataEvent,
	type DataObservation,
} from 'octane/internal/data-observe';
import { createServer, holdOneReply, todos, setDone, renameTodo, schema } from './_data-todos.js';

const close: Array<() => unknown> = [];
afterEach(async () => {
	for (const stop of close.splice(0).reverse()) await stop();
});

function record(target: DataOwner | DataStore) {
	const events: DataObservation[] = [];
	const view = inspectData(target, (e) => events.push(e))!;
	close.push(view.unsubscribe);
	return { view, events };
}

const changes = feed({
	name: 'updates',
	event: schema<string>((value) => typeof value === 'string'),
	changes: (tag) => ({ invalidates: [tag] }),
	covers: ['todo'],
});

function connect(owner: DataOwner, persist?: PersistOptions, seed?: string) {
	const channel = new MessageChannel();
	owner.connect(channel.port1);
	const store = createReplica(channel.port2, {
		seed,
		persist,
		contracts: [todos, setDone, renameTodo, changes],
	});
	close.push(
		() => {
			owner.disconnect(channel.port1);
			channel.port1.close();
			channel.port2.close();
		},
		() => store.dispose(),
	);
	return { ...record(store), store, port: channel.port1 };
}

function synchronousReplica(
	owner: DataOwner,
	contracts: Parameters<typeof createReplica>[1]['contracts'],
	account?: string,
) {
	let send!: (event: { data: unknown }) => void;
	let receive!: (event: { data: unknown }) => void;
	const port: OwnerPort = {
		postMessage: (data) => receive({ data }),
		addEventListener: (_, fn) => {
			send = fn;
		},
	};
	owner.connect(port);
	const store = createReplica(
		{
			postMessage: (data) => send({ data }),
			addEventListener: (_, fn) => {
				receive = fn;
			},
		},
		{ contracts, account },
	);
	close.push(
		() => owner.disconnect(port),
		() => store.dispose(),
	);
	return store;
}

describe('development data inspection', () => {
	it('observes each applied chunk once without counting another startup seed', async () => {
		const server = createServer();
		const rendering = createDataStore({ transport: server.transport });
		const store = createDataStore({ transport: server.transport });
		close.push(
			() => rendering.dispose(),
			() => store.dispose(),
		);
		await rendering.prefetch(todos, undefined);
		const chunk = rendering.dehydrateReads([rendering.read(todos)]);
		const { view, events } = record(store);
		const counts: DataEvent[] = [];
		close.push(observeData((event) => counts.push(event)));
		const handle = store.read(todos);
		const receive = store.seedReceiver([handle]);
		receive(chunk);
		receive(chunk);
		expect(handle.getSnapshot().value).toEqual(server.rows);
		const applications = events.filter((e) => e.type === 'apply');
		expect(applications).toMatchObject([{ source: 'seed', revision: expect.any(String) }]);
		expect(view.snapshot()).toMatchObject({ entries: [{ revision: applications[0]!.revision }] });
		expect(counts).toEqual(['seed_absent']);
	});

	it('takes a passive snapshot, isolates consumers and stops collecting on unsubscribe', async () => {
		const server = createServer();
		const store = createDataStore({ transport: server.transport });
		close.push(() => store.dispose());
		const first = inspectData(store, (event) => {
			if (event.type === 'apply') (event.value as unknown[]).length = 0;
			throw new Error('observer');
		})!;
		const { view, events } = record(store);
		expect(view.initial).toMatchObject({ kind: 'store', entries: [], sequence: 0 });
		expect(first.initial.sourceId).toBe(view.initial.sourceId);
		await store.prefetch(todos, undefined);
		expect(events.find((e) => e.type === 'apply')).toMatchObject({
			source: 'load',
			value: server.rows,
		});
		const snapshot = view.snapshot();
		if (snapshot.kind !== 'store') throw new Error('missing cache');
		expect(snapshot.entries).toMatchObject([
			{ references: 0, inflight: false, snapshot: { value: server.rows } },
		]);
		const { snapshotId, revision, version } = snapshot.entries[0]!;
		expect(snapshotId).toBeTruthy();
		expect(revision).toBeTruthy();
		expect(version).toBe(todos.version);
		expect(events.findLast((e) => e.type === 'commit')).toMatchObject({
			entries: [{ snapshotId, revision }],
		});
		(snapshot.entries[0]!.snapshot.value as unknown[]).length = 0;
		expect(store.read(todos).getSnapshot().value).toEqual(server.rows);
		expect(server.log).toEqual(['list']);
		expect(events.map((e) => e.sequence)).toEqual(events.map((_, i) => i + 1));
		expect(events.every((e) => e.observedAt > 1e12)).toBe(true);
		const count = events.length;
		first.unsubscribe();
		view.unsubscribe();
		view.unsubscribe();
		await store.read(todos).refresh();
		expect(view.snapshot()).toMatchObject({ kind: 'gap', reason: 'detached' });
		expect(events).toHaveLength(count);
		expect(record(store).view.initial.sourceId).not.toBe(snapshot.sourceId);
	});

	it('exposes retained replies only while waiting for a save', async () => {
		const server = createServer();
		const persist: PersistOptions = {
			storage: memoryStorage(),
			partition: 'test',
			key: 'a session secret of at least sixteen bytes',
			delay: 0,
		};
		const owner = createDataOwner({ transport: server.transport, persist: () => persist });
		const retained: unknown[] = [];
		const view = inspectData(owner, (e) => {
			if (e.type === 'owner.kept') retained.push({ ...view.snapshot(), event: e });
		})!;
		close.push(view.unsubscribe);
		const tab = connect(owner, persist);
		await tab.store.prefetch(todos, undefined);
		await vi.waitFor(() =>
			expect(retained).toMatchObject([
				{
					kind: 'owner',
					event: { action: 'retained', name: todos.name, input: undefined },
					persist: true,
					kept: [{ name: todos.name, input: undefined, values: [{ value: server.rows }] }],
				},
				{
					kind: 'owner',
					event: { action: 'released', name: todos.name, input: undefined },
					kept: [],
				},
			]),
		);
	});

	it('links an owner restore and failed write validation to their respective deliveries', async () => {
		const persist: PersistOptions = {
			storage: memoryStorage(),
			partition: 'test',
			key: 'a session secret of at least sixteen bytes',
			delay: 0,
		};
		const server = createServer();
		const owner = createDataOwner({
			transport: (request, signal) =>
				request.kind === 'write'
					? Promise.resolve({ ok: true, value: 'invalid' })
					: server.transport(request, signal),
			persist: () => persist,
		});
		const worker = record(owner);
		const saved = vi.spyOn(persist.storage, 'commit');
		const first = connect(owner, persist);
		await first.store.prefetch(todos, undefined);
		await vi.waitFor(() => expect(saved).toHaveBeenCalled());
		await first.store.dispose();
		const tab = connect(owner, persist);
		await tab.store.prefetch(todos, undefined);
		await expect(tab.store.write(renameTodo, { id: 'a', title: 'new' })).rejects.toBeDefined();
		const restored = tab.events.find(
			(e) => e.type === 'replica.receive' && e.kind === 'persisted' && e.value,
		);
		const received = tab.events.find(
			(e) =>
				e.type === 'replica.receive' &&
				e.kind === 'reply' &&
				e.reply?.ok &&
				e.reply.value === 'invalid',
		);
		if (restored?.type !== 'replica.receive' || received?.type !== 'replica.receive')
			throw new Error('missing receipts');
		expect(worker.events).toContainEqual(
			expect.objectContaining({
				type: 'owner.receive',
				kind: 'persist',
				op: 'restore',
				clientId: dataClientId(owner, tab.port),
				requestId: restored.requestId,
			}),
		);
		expect(restored.deliveryId).toBeTruthy();
		expect(received.deliveryId).toBeTruthy();
		expect(tab.events.find((e) => e.type === 'apply' && e.source === 'restore')).toMatchObject({
			deliveryId: restored.deliveryId,
		});
		expect(tab.events.find((e) => e.type === 'validation' && e.kind === 'write')).toMatchObject({
			deliveryId: received.deliveryId,
		});
	});

	it.each([
		Object.prototype,
		Date.prototype,
		RegExp.prototype,
		ArrayBuffer.prototype,
		Object.getPrototypeOf(AbortSignal.abort().reason),
	])('does not invoke getters with a borrowed prototype (case %#)', async (prototype) => {
		let calls = 0;
		const value = {
			get n() {
				return ++calls;
			},
		};
		Object.setPrototypeOf(value, prototype);
		const query = read({ name: 'counter', output: schema<typeof value>((v) => v.n === 1) });
		const store = createDataStore({ transport: async () => ({ ok: true, value }) });
		close.push(() => store.dispose());
		const { events, view } = record(store);
		await store.prefetch(query, undefined);
		expect(store.read(query).getSnapshot().status).toBe('ready');
		expect(view.snapshot().kind).toBe('gap');
		expect(events.some((e) => e.type === 'gap')).toBe(true);
		expect(calls).toBe(1);
	});

	it('observes invalidation and settlement at the owner without another replica', async () => {
		const owner = createDataOwner({
			transport: async () => {
				throw new Error('offline');
			},
		});
		const worker = record(owner);
		const tab = connect(owner);
		await expect(tab.store.write(setDone, { id: 'a', done: true })).rejects.toBeDefined();
		const failed = tab.events.find((e) => e.type === 'replica.receive' && e.kind === 'failed');
		if (failed?.type !== 'replica.receive' || !failed.writeId) throw new Error('missing write ID');
		const { writeId } = failed;
		const clientId = dataClientId(owner, tab.port);
		tab.store.invalidate(['todo']);
		tab.store.settle(writeId, false);
		await vi.waitFor(() =>
			expect(
				worker.events.filter(
					(e) => e.type === 'owner.receive' && (e.kind === 'invalidate' || e.kind === 'settle'),
				),
			).toMatchObject([
				{ kind: 'invalidate', clientId, requestId: expect.any(Number) },
				{ kind: 'settle', clientId, writeId, confirmed: false },
			]),
		);
		expect(worker.events.some((e) => e.type === 'owner.delivery' && e.kind === 'settle')).toBe(
			false,
		);
	});

	it('follows an offered seed to its destination and a failed write to uncertainty', async () => {
		const server = createServer();
		const owner = createDataOwner({
			transport: async () => {
				throw new Error('offline');
			},
		});
		const worker = record(owner);
		const peer = connect(owner);
		await vi.waitFor(() => expect(dataClientId(owner, peer.port)).toBeTruthy());
		const seed = devalue.stringify({ reads: [{ name: todos.name, age: 0, value: server.rows }] });
		const a = connect(owner, undefined, seed);
		expect(a.store.read(todos).getSnapshot().value).toEqual(server.rows);
		await vi.waitFor(() =>
			expect(peer.events.some((e) => e.type === 'replica.receive' && e.kind === 'offer')).toBe(
				true,
			),
		);
		const offer = a.events.find((e) => e.type === 'replica.offer');
		if (offer?.type !== 'replica.offer') throw new Error('missing offer');
		expect(offer.correlationId).toBeTruthy();
		expect(worker.events).toContainEqual(
			expect.objectContaining({
				type: 'owner.receive',
				kind: 'offer',
				correlationId: offer.correlationId,
				clientId: dataClientId(owner, a.port),
			}),
		);
		expect(
			worker.events.find((e) => e.type === 'owner.delivery' && e.kind === 'offer'),
		).toMatchObject({
			correlationId: offer.correlationId,
			originClientId: dataClientId(owner, a.port),
		});
		await expect(a.store.write(setDone, { id: 'a', done: true })).rejects.toBeDefined();
		const failed = a.events.find((e) => e.type === 'replica.receive' && e.kind === 'failed');
		if (failed?.type !== 'replica.receive') throw new Error('missing failure');
		expect(failed.deliveryId).toBeTruthy();
		expect(a.events.find((e) => e.type === 'outcome' && e.kind === 'write')).toMatchObject({
			status: 'uncertain',
			deliveryId: failed.deliveryId,
		});
		const late = connect(owner);
		await vi.waitFor(() => expect(dataClientId(owner, late.port)).toBeTruthy());
		if (!failed.writeId) throw new Error('missing write ID');
		a.store.settle(failed.writeId, false);
		const decision = { confirmed: false, writeId: failed.writeId };
		await vi.waitFor(() =>
			expect(
				late.events.find((e) => e.type === 'replica.receive' && e.kind === 'settle'),
			).toMatchObject(decision),
		);
		expect(
			worker.events.find((e) => e.type === 'owner.delivery' && e.kind === 'settle'),
		).toMatchObject(decision);
	});

	it.each([false, true])(
		'reads transport results once with inspection enabled = %s',
		async (enabled) => {
			const server = createServer();
			const store = createDataStore({
				transport: async (request, signal) => {
					const reply = await server.transport(request, signal);
					let accessed = false;
					if (!reply.ok) return reply;
					return {
						get ok(): true {
							if (accessed) throw new Error('reply read twice');
							accessed = true;
							return true;
						},
						value: reply.value,
					};
				},
			});
			close.push(() => store.dispose());
			if (enabled) record(store);
			await store.prefetch(todos, undefined);
			expect(store.read(todos).getSnapshot().status).toBe('ready');
			await store.write(setDone, { id: 'a', done: true });
			expect(server.rows[0]!.done).toBe(true);
		},
	);

	it('preserves an error from another realm without evaluating its stack', async () => {
		const frame = document.createElement('iframe');
		document.body.append(frame);
		close.push(() => frame.remove());
		const foreign = frame.contentWindow as Window & typeof globalThis;
		const failure = new foreign.TypeError('offline');
		const readStack = vi.fn(() => 'private');
		Object.defineProperty(failure, 'stack', { get: readStack });
		const store = createDataStore({
			transport: async () => {
				throw failure;
			},
		});
		close.push(() => store.dispose());
		const { events } = record(store);
		await store.prefetch(todos, undefined).catch(() => undefined);
		expect(events.find((e) => e.type === 'outcome')).toMatchObject({
			status: 'failed',
			error: { name: 'TypeError', message: 'offline' },
		});
		expect(readStack).not.toHaveBeenCalled();
	});

	it('does not access stack getters or expose shared bytes from a different realm', async () => {
		const frame = document.createElement('iframe');
		document.body.append(frame);
		close.push(() => frame.remove());
		const foreign = frame.contentWindow as Window & typeof globalThis;
		const bytes = new foreign.Uint8Array(new foreign.SharedArrayBuffer(1));
		const error = new Error('read');
		let calls = 0;
		Object.defineProperty(error, 'stack', {
			get() {
				return String(++calls);
			},
		});
		const server = createServer();
		const store = createDataStore({
			transport: (request, signal) => {
				const context = dataInspectionContext(signal);
				context?.report('bytes', bytes);
				context?.report('stack', error);
				for (const prototype of [Map.prototype, Set.prototype, Error.prototype])
					context?.report('borrowed', Object.create(prototype));
				return server.transport(request, signal);
			},
		});
		close.push(() => store.dispose());
		const { events } = record(store);
		await store.prefetch(todos, undefined);
		expect(calls).toBe(0);
		expect(events.filter((e) => e.type === 'host')).toEqual([]);
		expect(events.filter((e) => e.type === 'gap')).toHaveLength(5);
	});

	it.each(['queued', 'yielded'])(
		'identifies successive %s arrivals of the same frame independently',
		async (mode) => {
			const server = createServer();
			const stop = Promise.withResolvers<void>();
			const frame: FeedFrame = { event: 'todo' };
			const store = createDataStore({
				transport: server.transport,
				listen:
					mode === 'queued'
						? (request, signal) =>
								pubSubListener(
									(_, deliver) => {
										for (let i = 0; i < 2; i++) {
											dataInspectionContext(signal)?.report('frame', i, frame);
											deliver(frame);
										}
										return () => {};
									},
									{ decode: () => frame },
								)(request, signal)
						: async function* (_, signal) {
								for (let i = 0; i < 2; i++) {
									dataInspectionContext(signal)?.report('frame', i, frame);
									yield frame;
								}
								await stop.promise;
							},
			});
			close.push(() => store.dispose(), stop.resolve);
			const { events } = record(store);
			await store.prefetch(todos, undefined);
			close.push(listen(store, changes).subscribe(() => {}));
			await vi.waitFor(() =>
				expect(events.filter((e) => e.type === 'invalidated')).toHaveLength(2),
			);
			const frames = events.filter((e) => e.type === 'host').map((e) => e.frameId);
			expect(new Set(frames).size).toBe(2);
			expect(events.filter((e) => e.type === 'invalidated').map((e) => e.frameId)).toEqual(frames);
		},
	);

	it('keeps delivery IDs separate when a local port returns a reused reply', async () => {
		const query = read({
			name: 'same',
			input: schema<number>(Number.isInteger),
			output: schema<number>(Number.isNaN),
		});
		// A non-JSON value takes the object path even when the port supports text.
		const reply = { ok: true, value: NaN } as const;
		const owner = createDataOwner({ transport: async () => reply });
		record(owner);
		const store = synchronousReplica(owner, [query]);
		const { events } = record(store);
		await Promise.all([store.prefetch(query, 1), store.prefetch(query, 2)]);
		const deliveries = events.flatMap((e) =>
			e.type === 'replica.receive' && e.kind === 'reply' ? [e.deliveryId] : [],
		);
		expect(new Set(deliveries).size).toBe(2);
		const applied = events.filter((e) => e.type === 'apply');
		expect(applied.map((e) => e.deliveryId)).toEqual(deliveries);
	});

	it('preserves the first frame while a second arrival waits for validation', async () => {
		const server = createServer();
		const frame: FeedFrame = { event: 'todo' };
		let send!: () => void;
		const store = createDataStore({
			transport: server.transport,
			listen: (request, signal) =>
				pubSubListener(
					(_, deliver) => {
						send = () => {
							dataInspectionContext(signal)?.report('frame', undefined, frame);
							deliver(frame);
						};
						send();
						return () => {};
					},
					{ decode: () => frame },
				)(request, signal),
		});
		close.push(() => store.dispose());
		const { events } = record(store);
		let first = true;
		const slow = feed({
			name: 'slow',
			event: schema<string>(() => {
				if (first) {
					first = false;
					send();
				}
				return true;
			}),
			changes: (tag) => ({ invalidates: [tag] }),
			covers: ['todo'],
		});
		await store.prefetch(todos, undefined);
		close.push(listen(store, slow).subscribe(() => {}));
		await vi.waitFor(() => expect(events.filter((e) => e.type === 'invalidated')).toHaveLength(2));
		const frames = events.filter((e) => e.type === 'host').map((e) => e.frameId);
		expect(new Set(frames).size).toBe(2);
		expect(events.filter((e) => e.type === 'invalidated').map((e) => e.frameId)).toEqual(frames);
	});

	it('reports a gap instead of sharing writable memory with a tool', async () => {
		const memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
		const bytes = new Uint8Array(memory.buffer);
		const bytesRead = read({ name: 'bytes', output: schema<Uint8Array>(ArrayBuffer.isView) });
		const store = createDataStore({
			transport: async (_, signal) => {
				dataInspectionContext(signal)?.report('memory', memory);
				return { ok: true, value: bytes };
			},
		});
		close.push(() => store.dispose());
		const seen: string[] = [];
		const session = inspectData(store, (e) => {
			seen.push(e.type);
			if (e.type === 'apply') (e.value as Uint8Array)[0] = 42;
		})!;
		close.push(session.unsubscribe);
		await store.prefetch(bytesRead, undefined);
		expect(store.read(bytesRead).getSnapshot().value?.[0]).toBe(0);
		expect(seen).toContain('gap');
		expect(seen).not.toContain('host');
		expect(session.snapshot()).toMatchObject({ kind: 'gap', reason: 'unavailable' });
	});

	it('distinguishes local fallback and a new application of the same value', async () => {
		const server = createServer();
		const owner = createDataOwner({
			transport: (request, signal) => {
				dataInspectionContext(signal)?.report('request');
				return server.transport(request, signal);
			},
			fence: 'explicit',
			fenceStorage: createMemoryFenceStorage(),
		});
		await owner.activate('test');
		const store = createReplica(Promise.resolve(null), {
			contracts: [todos],
			account: 'test',
			fallbackOwner: () => owner,
		});
		close.push(() => store.dispose());
		const { events, view } = record(store);
		await store.prefetch(todos, undefined);
		await store.read(todos).refresh();
		expect(view.snapshot()).toMatchObject({ connection: 'local' });
		const load = events.find((e) => e.type === 'load');
		if (load?.type !== 'load') throw new Error('missing load');
		expect(events.find((e) => e.type === 'host')).toMatchObject({ attemptId: load.attemptId });
		expect(events.some((e) => e.type === 'replica.local')).toBe(true);
		expect(events.some((e) => e.type === 'replica.request')).toBe(false);
		const applications = events.filter((e) => e.type === 'apply');
		expect(new Set(applications.map((e) => e.revision)).size).toBe(2);
		expect(server.log).toEqual(['list', 'list']);
	});

	it.each([
		['reply', 'explicit'],
		['failure', 'explicit'],
		['reply', true],
		['failure', true],
	] as const)(
		'does not expose a retired write %s to a new grant (fence: %s)',
		async (mode, fence) => {
			const started = Promise.withResolvers<AbortSignal>();
			const done = Promise.withResolvers<DataReply>();
			const owner = createDataOwner({
				transport: (_, signal) => {
					started.resolve(signal);
					return done.promise;
				},
				fence,
				fenceStorage: createMemoryFenceStorage(),
			});
			if (fence === 'explicit') await owner.activate('first');
			const channel = new MessageChannel();
			owner.connect(channel.port1);
			const store = createReplica(channel.port2, { contracts: [setDone], account: 'first' });
			close.push(
				() => {
					owner.disconnect(channel.port1);
					channel.port1.close();
					channel.port2.close();
				},
				() => store.dispose(),
			);
			record(owner);
			const pending = store.write(setDone, { id: 'a', done: true }).catch(() => undefined);
			const signal = await started.promise;
			const original = dataInspectionContext(signal);
			expect(original?.writeId).toBeTruthy();
			if (fence === 'explicit') await owner.activate('second');
			else {
				const next = new MessageChannel();
				owner.connect(next.port1);
				const second = createReplica(next.port2, { contracts: [setDone], account: 'second' });
				close.push(
					() => {
						owner.disconnect(next.port1);
						next.port1.close();
						next.port2.close();
					},
					() => second.dispose(),
				);
				await vi.waitFor(() => expect(dataClientId(owner, next.port1)).toBeTruthy());
			}
			const { events } = record(owner);
			original?.report('delayed', 'private');
			dataInspectionContext(signal)?.report('renewed', 'private');
			if (mode === 'reply') done.resolve({ ok: true, value: 'private' });
			else done.reject(new Error('private'));
			await pending;
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(events.filter((e) => e.type === 'owner.settled' || e.type === 'host')).toEqual([]);
			expect(dataInspectionContext(signal)).toBeUndefined();
		},
	);

	it('keeps a granted write’s context if the original signal has been collected', async () => {
		const ready = Promise.withResolvers<AbortSignal>();
		const done = Promise.withResolvers<DataReply>();
		const owner = createDataOwner({
			fence: 'explicit',
			fenceStorage: createMemoryFenceStorage(),
			transport: (_, signal) => {
				ready.resolve(signal);
				return done.promise;
			},
		});
		await owner.activate('test');
		const { events } = record(owner);
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		const store = createReplica(channel.port2, { account: 'test', contracts: [setDone] });
		close.push(
			() => {
				owner.disconnect(channel.port1);
				channel.port1.close();
				channel.port2.close();
			},
			() => store.dispose(),
		);
		const pending = store.write(setDone, { id: 'a', done: true });
		const signal = await ready.promise;
		const writeId = dataInspectionContext(signal)?.writeId;
		expect(writeId).toBeTruthy();
		// Simulate collection only during this synchronous lookup.
		const deref = WeakRef.prototype.deref;
		const weak = vi.spyOn(WeakRef.prototype, 'deref').mockImplementation(function (
			this: WeakRef<object>,
		) {
			const value = deref.call(this);
			return value instanceof AbortSignal ? undefined : value;
		});
		try {
			dataInspectionContext(signal)?.report('delayed');
		} finally {
			weak.mockRestore();
			done.resolve({ ok: true, value: undefined });
		}
		await pending;
		expect(events.find((e) => e.type === 'host')).toMatchObject({ name: 'delayed', writeId });
	});

	it('recovers active feed and read contexts when attaching to an explicit owner', async () => {
		const reading = Promise.withResolvers<AbortSignal>();
		const listening = Promise.withResolvers<AbortSignal>();
		const stop = Promise.withResolvers<void>();
		const owner = createDataOwner({
			fence: 'explicit',
			fenceStorage: createMemoryFenceStorage(),
			transport: async (_, signal) => {
				reading.resolve(signal);
				await stop.promise;
				return { ok: true, value: [] };
			},
			listen: async function* (_, signal) {
				listening.resolve(signal);
				yield {};
				await stop.promise;
			},
		});
		await owner.activate('test');
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		const store = createReplica(channel.port2, { account: 'test', contracts: [changes, todos] });
		close.push(
			() => {
				owner.disconnect(channel.port1);
				channel.port1.close();
				channel.port2.close();
			},
			() => store.dispose(),
			stop.resolve,
			listen(store, changes).subscribe(() => {}),
		);
		const pending = store.prefetch(todos, undefined);
		const [readSignal, feedSignal] = await Promise.all([reading.promise, listening.promise]);
		for (let i = 0; i < 2; i++) {
			expect(dataInspectionContext(readSignal)).toBeUndefined();
			expect(dataInspectionContext(feedSignal)).toBeUndefined();
			const { events, view } = record(owner);
			const snapshot = view.initial;
			if (snapshot.kind !== 'owner') throw new Error('missing owner');
			dataInspectionContext(readSignal)?.report('read');
			dataInspectionContext(feedSignal)?.report('feed');
			expect(events).toMatchObject([
				{ type: 'host', name: 'read', operationId: snapshot.flights[0]!.operationId },
				{ type: 'host', name: 'feed', feedId: snapshot.feeds[0]!.feedId },
			]);
			view.unsubscribe();
		}
		stop.resolve();
		await pending;
	});

	it('does not count a read rejected by the grant before transport entry', async () => {
		const transport = vi.fn(createServer().transport);
		const dispatches = vi.fn();
		const owner = createDataOwner({
			transport,
			fence: 'explicit',
			fenceStorage: createMemoryFenceStorage(),
			[onDataEvent]: dispatches,
		});
		await owner.activate('test');
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		const store = createReplica(channel.port2, { contracts: [todos], account: 'test' });
		const events: DataEvent[] = [];
		let revoked: Promise<void> | undefined;
		close.push(
			() => {
				owner.disconnect(channel.port1);
				channel.port1.close();
				channel.port2.close();
			},
			() => store.dispose(),
			observeData((event) => events.push(event)),
			inspectData(owner, (event) => {
				if (event.type === 'owner.dispatch') revoked = owner.activate(null);
			})!.unsubscribe,
		);
		await store.prefetch(todos, undefined).catch(() => undefined);
		expect(revoked).toBeDefined();
		await revoked;
		expect(transport).not.toHaveBeenCalled();
		expect(dispatches).not.toHaveBeenCalled();
		expect(events).not.toContain('read_dispatched');
	});

	it('can attach to a running store feed without reconnecting it', async () => {
		const start = Promise.withResolvers<AbortSignal>();
		const send = Promise.withResolvers<void>();
		const end = Promise.withResolvers<void>();
		const frame: FeedFrame = { event: 'todo' };
		let connections = 0;
		const store = createDataStore({
			transport: createServer().transport,
			listen: async function* (_, signal) {
				connections++;
				start.resolve(signal);
				await send.promise;
				yield frame;
				await end.promise;
			},
		});
		close.push(() => store.dispose(), end.resolve);
		await store.prefetch(todos, undefined);
		const stop = listen(store, changes).subscribe(() => {});
		close.push(stop);
		const signal = await start.promise;
		expect(dataInspectionContext(signal)).toBeUndefined();
		const first = record(store);
		const initial = dataInspectionContext(signal);
		expect(initial?.feedId).toBeTruthy();
		first.view.unsubscribe();
		expect(dataInspectionContext(signal)).toBeUndefined();
		const { events } = record(store);
		initial?.report('old');
		dataInspectionContext(signal)?.report('arrival', undefined, frame);
		send.resolve();
		await vi.waitFor(() => expect(events.some((e) => e.type === 'invalidated')).toBe(true));
		const event = events.find((e) => e.type === 'host');
		if (event?.type !== 'host') throw new Error('missing host report');
		expect(event.name).toBe('arrival');
		expect(event.feedId).not.toBe(initial!.feedId);
		expect(event.frameId).toBeTruthy();
		expect(events.find((e) => e.type === 'invalidated')).toMatchObject({
			feedId: event.feedId,
			frameId: event.frameId,
		});
		expect(connections).toBe(1);
		stop();
		expect(dataInspectionContext(signal)).toBeUndefined();
	});

	it('restores host context on an inspected feed when a tool reattaches to an explicit owner', async () => {
		const server = createServer();
		const connected = Promise.withResolvers<AbortSignal>();
		const stop = Promise.withResolvers<void>();
		const owner = createDataOwner({
			transport: server.transport,
			listen: async function* (_, signal) {
				connected.resolve(signal);
				yield {};
				await stop.promise;
			},
			fence: 'explicit',
			fenceStorage: createMemoryFenceStorage(),
		});
		await owner.activate('test');
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		const store = createReplica(channel.port2, { contracts: [changes], account: 'test' });
		close.push(
			() => {
				owner.disconnect(channel.port1);
				channel.port1.close();
				channel.port2.close();
			},
			() => store.dispose(),
			stop.resolve,
		);
		const before = record(owner);
		close.push(listen(store, changes).subscribe(() => {}));
		const signal = await connected.promise;
		expect(dataInspectionContext(signal)?.feedId).toBeTruthy();
		before.view.unsubscribe();
		expect(dataInspectionContext(signal)).toBeUndefined();
		const { view, events } = record(owner);
		const initial = view.initial;
		if (initial.kind !== 'owner') throw new Error('missing owner');
		dataInspectionContext(signal)?.report('online');
		expect(events.find((e) => e.type === 'host')).toMatchObject({
			feedId: initial.feeds[0]!.feedId,
		});
	});

	it('does not revive host context when a disposed store receives a late result', async () => {
		const done = Promise.withResolvers<DataReply>();
		const started = Promise.withResolvers<AbortSignal>();
		const store = createDataStore({
			transport: (_, signal) => {
				started.resolve(signal);
				return done.promise;
			},
		});
		const first = record(store);
		const pending = store.prefetch(todos, undefined);
		const signal = await started.promise;
		const previous = dataInspectionContext(signal);
		expect(previous).toBeDefined();
		await store.dispose();
		first.view.unsubscribe();
		const { events } = record(store);
		done.resolve({ ok: true, value: [] });
		await pending;
		await new Promise((resolve) => setTimeout(resolve, 0));
		previous?.report('old');
		dataInspectionContext(signal)?.report('renewed');
		expect(dataInspectionContext(signal)).toBeUndefined();
		expect(events).toEqual([]);
	});

	it.each([false, true])(
		'does not send a write retired at transport entry (local fallback: %s)',
		async (local) => {
			const transport = vi.fn(createServer().transport);
			const owner = createDataOwner({
				transport,
				fence: true,
				fenceStorage: createMemoryFenceStorage(),
			});
			const store = local
				? createReplica(null, {
						contracts: [setDone],
						fallbackOwner: () => owner,
						account: 'first',
					})
				: createDataStore({ transport });
			close.push(() => store.dispose());
			let switched = false;
			close.push(
				inspectData(store, (e) => {
					if (e.type === (local ? 'replica.local' : 'dispatch') && !switched) {
						switched = true;
						if (local) synchronousReplica(owner, [setDone], 'second');
						else void store.retire();
					}
				})!.unsubscribe,
			);
			await store.write(setDone, { id: 'a', done: true }).catch(() => undefined);
			expect(switched).toBe(true);
			expect(transport).not.toHaveBeenCalled();
		},
	);

	it('does not call a cancelled read or feed from a dispatch callback', async () => {
		const transport = vi.fn(createServer().transport);
		const connect = vi.fn(async function* () {
			yield {};
		});
		const store = createDataStore({ transport, listen: connect });
		close.push(() => store.dispose());
		let stop!: () => void;
		let cancelled = false;
		close.push(
			inspectData(store, (e) => {
				if (e.type === 'dispatch') {
					cancelled = true;
					stop();
				}
				if (e.type === 'feed' && e.status === 'connect') void store.dispose();
			})!.unsubscribe,
		);
		stop = store.read({ ...todos, cancel: true }).subscribe(() => {});
		await vi.waitFor(() => expect(cancelled).toBe(true));
		close.push(listen(store, changes).subscribe(() => {}));
		expect(store.retired).toBe(true);
		expect(transport).not.toHaveBeenCalled();
		expect(connect).not.toHaveBeenCalled();
	});

	it('keeps the host frame ID and uses the current feed when inspection restarts after enqueue', async () => {
		const frame: FeedFrame = { event: 'todo' };
		let next: ReturnType<typeof record> | undefined;
		const store = createDataStore({
			transport: createServer().transport,
			listen: (request, signal) =>
				pubSubListener(
					(_, deliver) => {
						dataInspectionContext(signal)?.report('frame', undefined, frame);
						deliver(frame);
						first.view.unsubscribe();
						next = record(store);
						dataInspectionContext(signal)?.report('resumed');
						return () => {};
					},
					{ decode: () => frame },
				)(request, signal),
		});
		close.push(() => store.dispose());
		const first = record(store);
		await store.prefetch(todos, undefined);
		close.push(listen(store, changes).subscribe(() => {}));
		await vi.waitFor(() => expect(next?.events.some((e) => e.type === 'invalidated')).toBe(true));
		const report = first.events.find((e) => e.type === 'host');
		const current = next?.events.find((e) => e.type === 'host');
		if (report?.type !== 'host' || current?.type !== 'host') throw new Error('missing host report');
		expect(report.frameId).toBeTruthy();
		expect(current.feedId).not.toBe(report.feedId);
		expect(next?.events.find((e) => e.type === 'invalidated')).toMatchObject({
			feedId: current.feedId,
			frameId: report.frameId,
		});
	});

	it('does not dispatch an old write after a tool switches a legacy account', async () => {
		const transport = vi.fn(createServer().transport);
		const owner = createDataOwner({
			transport,
			fence: true,
			fenceStorage: createMemoryFenceStorage(),
		});
		const current = synchronousReplica(owner, [setDone], 'first');
		let switched = false;
		close.push(
			inspectData(owner, (e) => {
				if (e.type === 'owner.dispatch' && e.request.kind === 'write') {
					switched = true;
					synchronousReplica(owner, [setDone], 'second');
				}
			})!.unsubscribe,
		);
		await current.write(setDone, { id: 'a', done: true }).catch(() => undefined);
		expect(switched).toBe(true);
		expect(transport).not.toHaveBeenCalled();
	});

	it('denies admission when a recorded grant is revoked during inspection', async () => {
		const fenceStorage = createMemoryFenceStorage();
		const options = {
			transport: createServer().transport,
			fence: 'explicit' as const,
			fenceStorage,
		};
		await createDataOwner(options).activate('first');
		const owner = createDataOwner(options);
		const revoked = Promise.withResolvers<void>();
		let admitted = false;
		close.push(
			inspectData(owner, (e) => {
				if (e.type === 'owner.client' && e.action === 'admitted') admitted = true;
				if (e.type === 'owner.fence' && e.action === 'recorded')
					revoked.resolve(owner.activate(null));
			})!.unsubscribe,
		);
		const store = synchronousReplica(owner, [todos], 'first');
		await revoked.promise;
		expect(admitted).toBe(false);
		expect(store.retired).toBe(true);
	});

	it('does not send a request cancelled synchronously by a tool', async () => {
		const transport = vi.fn(createServer().transport);
		const owner = createDataOwner({ transport });
		const store = synchronousReplica(owner, [todos]);
		let cancelled = false;
		let stop!: () => void;
		close.push(
			inspectData(store, (e) => {
				if (e.type === 'replica.request') {
					cancelled = true;
					stop();
				}
			})!.unsubscribe,
		);
		stop = store.read({ ...todos, cancel: true }).subscribe(() => {});
		await vi.waitFor(() => expect(cancelled).toBe(true));
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(transport).not.toHaveBeenCalled();
	});

	it('retires a local replica before announcing revocation', async () => {
		const open = vi.fn(async function* () {
			yield {};
		});
		const owner = createDataOwner({
			transport: createServer().transport,
			listen: open,
			fence: true,
			fenceStorage: createMemoryFenceStorage(),
		});
		const first = createReplica(null, {
			contracts: [todos, changes],
			account: 'first',
			fallbackOwner: () => owner,
		});
		close.push(() => first.dispose());
		await first.prefetch(todos, undefined);
		let retired: boolean | undefined;
		close.push(
			inspectData(first, (e) => {
				if (e.type === 'replica.connection' && e.reason === 'revoked') {
					retired = first.retired;
					close.push(listen(first, changes).subscribe(() => {}));
				}
			})!.unsubscribe,
		);
		const second = synchronousReplica(owner, [todos, changes], 'second');
		await second.prefetch(todos, undefined);
		expect(open).not.toHaveBeenCalled();
		expect(retired).toBe(true);
	});

	it('does not send a position probe when observation retires its store', async () => {
		const transport = vi.fn(createServer().transport);
		const store = createDataStore({ transport, feeds: [changes] });
		close.push(
			inspectData(store, (e) => {
				if (e.type === 'dispatch' && e.kind === 'position') void store.dispose();
			})!.unsubscribe,
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(store.retired).toBe(true);
		expect(transport).not.toHaveBeenCalled();
	});

	it('classifies a write stopped by disposal before posting as unsent', async () => {
		const transport = vi.fn(createServer().transport);
		const owner = createDataOwner({ transport });
		const store = synchronousReplica(owner, [setDone]);
		close.push(
			inspectData(store, (e) => {
				if (e.type === 'replica.request') void store.dispose();
			})!.unsubscribe,
		);
		await expect(store.write(setDone, { id: 'a', done: true })).rejects.toMatchObject({
			operationId: undefined,
		});
		expect(transport).not.toHaveBeenCalled();
	});

	it.each(['local', 'remote', 'direct'] as const)(
		'the %s counter runs after entering the original transport',
		async (mode) => {
			const server = createServer();
			const calls: string[] = [];
			let account = 'first';
			const options = {
				fence: true,
				fenceStorage: createMemoryFenceStorage(),
				transport: ((request, signal) => {
					calls.push(account);
					return server.transport(request, signal);
				}) satisfies Parameters<typeof createDataOwner>[0]['transport'],
				[onDataEvent]: () => {
					account = 'second';
					if (mode === 'direct') void store.dispose();
					else synchronousReplica(owner, [todos], account);
				},
			};
			const owner = createDataOwner(options);
			const store =
				mode === 'direct'
					? createDataStore(options)
					: mode === 'local'
						? createReplica(null, { contracts: [todos], account, fallbackOwner: () => owner })
						: synchronousReplica(owner, [todos], account);
			close.push(() => store.dispose());
			void store.prefetch(todos, undefined);
			await vi.waitFor(() => expect(account).toBe('second'));
			expect(calls).toEqual(['first']);
		},
	);

	it.each(['prefetch', 'refresh'] as const)(
		'preserves the %s promise if a join observer forgets the read',
		async (operation) => {
			const store = createDataStore({ transport: createServer().transport });
			close.push(() => store.dispose());
			const handle = store.read(todos);
			let forgot = false;
			close.push(
				inspectData(store, (event) => {
					if (event.type === 'join' && !forgot) {
						forgot = true;
						void store.forget(todos, undefined);
					}
				})!.unsubscribe,
			);
			const run = () =>
				operation === 'prefetch' ? store.prefetch(todos, undefined) : handle.refresh();
			const first = run();
			expect(run()).toBe(first);
			expect(forgot).toBe(true);
			await first;
		},
	);

	it('installs a concurrent restore before a tool can join it', async () => {
		const contract = { ...todos, restore: 'concurrent' as const, persist: true };
		const signals: AbortSignal[] = [];
		const store = createDataStore({
			transport: (_, signal) =>
				new Promise((_, reject) => {
					signals.push(signal);
					signal.addEventListener('abort', () => reject(signal.reason));
				}),
			persist: {
				storage: memoryStorage(),
				partition: 'test',
				key: 'a session secret of at least sixteen bytes',
			},
		});
		close.push(() => store.dispose());
		let starts = 0;
		close.push(
			inspectData(store, (event) => {
				if (event.type === 'restore' && event.status === 'started' && ++starts === 1)
					void store.prefetch(contract, undefined);
			})!.unsubscribe,
		);
		void store.prefetch(contract, undefined);
		await vi.waitFor(() => expect(signals.length).toBeGreaterThan(0));
		await store.dispose();
		expect(starts).toBe(1);
		expect(signals.map((signal) => signal.aborted)).toEqual([true]);
	});

	it('retains a refresh started while observing the fallback to a feed value', async () => {
		const validating = Promise.withResolvers<void>();
		const validated = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const stop = Promise.withResolvers<void>();
		const slow = feed({
			name: 'fallback',
			event: {
				'~standard': {
					version: 1,
					vendor: 'test',
					async validate() {
						validating.resolve();
						await validated.promise;
						return { value: 'todo' };
					},
				},
			},
			changes: () => ({ read: todos, input: undefined, value: [] }),
			covers: ['todo'],
		});
		const failed = Promise.withResolvers<DataReply>();
		const calls: AbortSignal[] = [];
		const store = createDataStore({
			transport: (_, signal) => {
				calls.push(signal);
				return calls.length === 1
					? failed.promise
					: new Promise((_, reject) =>
							signal.addEventListener('abort', () => reject(signal.reason)),
						);
			},
			listen: async function* () {
				yield { event: 'todo' };
				finish.resolve();
				await stop.promise;
			},
		});
		close.push(() => store.dispose(), stop.resolve, validated.resolve);
		const handle = store.read(todos);
		close.push(
			inspectData(store, (e) => {
				if (e.type === 'apply' && e.source === 'feed') void handle.refresh();
			})!.unsubscribe,
		);
		close.push(listen(store, slow).subscribe(() => {}));
		await validating.promise;
		const first = handle.refresh();
		validated.resolve();
		await finish.promise;
		failed.reject(new Error('offline'));
		await vi.waitFor(() => expect(calls).toHaveLength(2));
		await store.dispose();
		expect(calls[1]!.aborted).toBe(true);
		await first;
	});

	it('identifies the original concurrent load before a restore observer replaces it', async () => {
		const contract = { ...todos, restore: 'concurrent' as const, persist: true };
		const store = createDataStore({
			transport: createServer().transport,
			persist: {
				storage: memoryStorage(),
				partition: 'test',
				key: 'a session secret of at least sixteen bytes',
			},
		});
		close.push(() => store.dispose());
		const { events } = record(store);
		close.push(
			inspectData(store, (e) => {
				if (e.type === 'restore' && e.status === 'started') void store.read(contract).refresh();
			})!.unsubscribe,
		);
		await store.prefetch(contract, undefined);
		const loads = events.flatMap((e) => (e.type === 'load' ? [e.attemptId] : []));
		expect(loads).toHaveLength(2);
		expect(loads[0]).toBeTruthy();
		expect(loads[1]).not.toBe(loads[0]);
		expect(events.find((e) => e.type === 'cancel')).toMatchObject({ attemptId: loads[0] });
	});

	it('preserves the owner frame ID when inspection starts between delivery and consumption', async () => {
		const stop = Promise.withResolvers<void>();
		const owner = createDataOwner({
			transport: createServer().transport,
			listen: async function* () {
				yield { event: 'todo' };
				await stop.promise;
			},
		});
		close.push(stop.resolve);
		const store = synchronousReplica(owner, [todos, changes]);
		await store.prefetch(todos, undefined);
		let next: ReturnType<typeof record> | undefined;
		let deliveryId: string | undefined;
		let frameId: string | undefined;
		close.push(
			inspectData(owner, (event) => {
				if (event.type !== 'owner.delivery' || event.kind !== 'frame') return;
				({ deliveryId, frameId } = event);
				next = record(store);
			})!.unsubscribe,
		);
		close.push(listen(store, changes).subscribe(() => {}));
		await vi.waitFor(() => expect(next?.events.some((e) => e.type === 'invalidated')).toBe(true));
		expect(deliveryId).toBeTruthy();
		expect(frameId).toBeTruthy();
		expect(next?.events.find((e) => e.type === 'invalidated')).toMatchObject({
			deliveryId,
			frameId,
		});
	});

	it('waits for a restore without a transport controller installed during cancellation', async () => {
		const key = Promise.withResolvers<void>();
		const storage = memoryStorage();
		let calls = 0;
		const started = Promise.withResolvers<void>();
		const store = createDataStore({
			transport: (_, signal) =>
				++calls > 1
					? Promise.resolve({ ok: true, value: [] })
					: new Promise((_, reject) => {
							started.resolve();
							signal.addEventListener('abort', () => reject(signal.reason));
						}),
			persist: {
				storage: {
					...storage,
					index: async (partition) => {
						await key.promise;
						return storage.index(partition);
					},
				},
				partition: 'test',
				key: 'a session secret of at least sixteen bytes',
			},
		});
		close.push(
			() => store.dispose(),
			() => key.resolve(),
		);
		const handle = store.read(todos);
		let restore: Promise<void> | undefined;
		let restoring = false;
		const original = inspectData(store, (e) => {
			if (e.type !== 'cancel') return;
			original.unsubscribe();
			close.push(
				inspectData(store, (event) => {
					if (event.type === 'cancel') restore = store.prefetch(todos, undefined);
					if (event.type === 'restore' && event.status === 'started') restoring = true;
				})!.unsubscribe,
			);
			void store.forget(todos, undefined);
		})!;
		close.push(original.unsubscribe);
		const first = handle.refresh();
		await started.promise;
		const second = handle.refresh();
		expect(restore).toBeDefined();
		expect(restoring).toBe(true);
		expect(second).toBe(restore);
		key.resolve();
		await Promise.all([first, second]);
	});

	it.each(['refresh', 'prefetch', 'join', 'restore'] as const)(
		'keeps the %s wait chain through a rejected observer publication',
		async (mode) => {
			const held = holdOneReply(createServer().transport);
			const store = createDataStore({
				transport: held.transport,
				persist:
					mode === 'restore'
						? {
								storage: memoryStorage(),
								partition: 'test',
								key: 'a session secret of at least sixteen bytes',
							}
						: undefined,
			});
			const handle = store.read(todos);
			close.push(() => store.dispose(), held.release);
			let published = false;
			close.push(
				inspectData(store, (e) => {
					if (
						(mode === 'restore'
							? e.type === 'restore' && e.status === 'started'
							: mode === 'join'
								? e.type === 'join'
								: e.type === 'load') &&
						!published
					) {
						published = true;
						if (mode !== 'refresh') void handle.refresh();
						void store.publish(todos, undefined, [{}]).catch(() => {});
					}
				})!.unsubscribe,
			);
			held.hold();
			let settled = false;
			if (mode === 'join') void store.prefetch(todos, undefined);
			const waiting = (
				mode === 'refresh' ? handle.refresh() : store.prefetch(todos, undefined)
			).then(() => {
				settled = true;
			});
			await held.answered;
			await new Promise((resolve) => setImmediate(resolve));
			expect(settled).toBe(false);
			held.release();
			await waiting;
			expect(settled).toBe(true);
		},
	);

	it('keeps a fenced replica pending when a delayed reply supplies the client ID', async () => {
		const held = holdOneReply(createServer().transport);
		const owner = createDataOwner({ transport: held.transport });
		record(owner);
		const store = synchronousReplica(owner, [todos]);
		held.hold();
		const pending = store.prefetch(todos, undefined);
		await held.answered;
		const { events, view } = record(store);
		document.dispatchEvent(new Event('freeze'));
		try {
			held.release();
			await vi.waitFor(() =>
				expect(events.some((e) => e.type === 'replica.receive' && e.kind === 'reply')).toBe(true),
			);
			expect(view.snapshot()).toMatchObject({
				connection: 'pending',
				fenced: true,
				clientId: expect.any(String),
			});
		} finally {
			document.dispatchEvent(new Event('resume'));
			await pending;
		}
		expect(view.snapshot()).toMatchObject({ connection: 'remote', fenced: false });
	});

	it.each([false, true])(
		'identifies a retry after late attachment with host context %s',
		async (host) => {
			const stop = Promise.withResolvers<void>();
			let tab: ReturnType<typeof record> | undefined;
			const store = createDataStore({
				transport: createServer().transport,
				listen: async function* (_, signal) {
					if (tab) {
						await stop.promise;
						return;
					}
					tab = record(store);
					if (host) dataInspectionContext(signal);
					yield { event: 'todo' };
				},
			});
			close.push(
				() => store.dispose(),
				stop.resolve,
				listen(store, changes).subscribe(() => {}),
			);
			await vi.waitFor(() =>
				expect(
					tab?.events.some(
						(e) => e.type === 'feed' && (e.status === 'connect' || e.status === 'reconnect'),
					),
				).toBe(true),
			);
			expect(tab?.events).toContainEqual(
				expect.objectContaining({ type: 'feed', status: 'reconnect' }),
			);
		},
	);

	it('revokes the legacy grant before an inspector reconnects on sign-out', async () => {
		const owner = createDataOwner({
			transport: createServer().transport,
			fence: true,
			fenceStorage: createMemoryFenceStorage(),
		});
		const first = synchronousReplica(owner, [todos], 'first');
		await first.prefetch(todos, undefined);
		let second: DataStore | undefined;
		close.push(
			inspectData(owner, (e) => {
				if (e.type === 'owner.client' && e.action === 'disconnected' && !second)
					second = synchronousReplica(owner, [todos], 'second');
			})!.unsubscribe,
		);
		await first.retire();
		await new Promise((resolve) => setImmediate(resolve));
		expect(second?.retired).toBe(false);
		await second!.prefetch(todos, undefined);
		expect(second!.read(todos).getSnapshot().status).toBe('ready');
	});

	it('follows a refresh replaced during cancellation', async () => {
		const store = createDataStore({ transport: createServer().transport });
		close.push(() => store.dispose());
		const handle = store.read(todos);
		let switched = false;
		let replacement: Promise<void> | undefined;
		close.push(
			inspectData(store, (event) => {
				if (event.type === 'cancel' && !switched) {
					switched = true;
					void store.forget(todos, undefined);
					replacement = handle.refresh();
				}
			})!.unsubscribe,
		);
		const first = store.prefetch(todos, undefined);
		const refreshed = handle.refresh();
		expect(replacement).toBeDefined();
		expect(refreshed).toBe(replacement);
		await Promise.all([first, refreshed]);
	});

	it('aborts the refresh started from cancellation on disposal', async () => {
		const signals: AbortSignal[] = [];
		const store = createDataStore({
			transport: (_, signal) =>
				new Promise((_, reject) => {
					signals.push(signal);
					signal.addEventListener('abort', () => reject(signal.reason));
				}),
		});
		const handle = store.read({ ...todos, cancel: true });
		let replaced = false;
		close.push(
			inspectData(store, (event) => {
				if (event.type === 'cancel' && !replaced) {
					replaced = true;
					void handle.refresh();
				}
			})!.unsubscribe,
		);
		const stop = handle.subscribe(() => {});
		await vi.waitFor(() => expect(signals).toHaveLength(1));
		stop();
		await vi.waitFor(() => expect(signals).toHaveLength(2));
		await store.dispose();
		expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
	});

	it('keeps the observed frame if a tool restarts synchronously on receipt', async () => {
		const stop = Promise.withResolvers<void>();
		const owner = createDataOwner({
			transport: createServer().transport,
			listen: async function* () {
				yield { event: 'todo' };
				await stop.promise;
			},
		});
		record(owner);
		close.push(stop.resolve);
		const store = synchronousReplica(owner, [todos, changes]);
		await store.prefetch(todos, undefined);
		let next: ReturnType<typeof record> | undefined;
		let deliveryId: string | undefined;
		let frameId: string | undefined;
		const first = inspectData(store, (event) => {
			if (event.type !== 'replica.receive' || event.kind !== 'frame') return;
			({ deliveryId, frameId } = event);
			first.unsubscribe();
			next = record(store);
		})!;
		close.push(first.unsubscribe);
		close.push(listen(store, changes).subscribe(() => {}));
		await vi.waitFor(() => expect(next?.events.some((e) => e.type === 'invalidated')).toBe(true));
		expect(deliveryId).toBeTruthy();
		expect(frameId).toBeTruthy();
		for (const type of ['feed', 'invalidated'])
			expect(next?.events).toContainEqual(expect.objectContaining({ type, deliveryId, frameId }));
	});

	it.each([false, true])(
		'keeps a gap linked across frame and gap callbacks (replica: %s)',
		async (replica) => {
			const stop = Promise.withResolvers<void>();
			const options = {
				transport: createServer().transport,
				listen: async function* () {
					yield { gap: true };
					await stop.promise;
				},
			};
			const owner = createDataOwner(options);
			record(owner);
			close.push(stop.resolve);
			const store = replica
				? synchronousReplica(owner, [todos, changes])
				: createDataStore(options);
			if (!replica) close.push(() => store.dispose());
			await store.prefetch(todos, undefined);
			const events: DataObservation[] = [];
			function attach() {
				const session = inspectData(store, (event) => {
					events.push(event);
					if (event.type === 'feed' && (event.status === 'frame' || event.status === 'gap')) {
						session.unsubscribe();
						attach();
					}
				})!;
				close.push(session.unsubscribe);
			}
			attach();
			close.push(listen(store, changes).subscribe(() => {}));
			await vi.waitFor(() => expect(events.some((e) => e.type === 'invalidated')).toBe(true));
			const frame = events.find((e) => e.type === 'feed' && e.status === 'frame');
			if (frame?.type !== 'feed') throw new Error('missing frame');
			expect(frame.frameId).toBeTruthy();
			if (replica) expect(frame.deliveryId).toBeTruthy();
			const links = replica
				? { frameId: frame.frameId, deliveryId: frame.deliveryId }
				: { frameId: frame.frameId };
			expect(events.find((e) => e.type === 'feed' && e.status === 'gap')).toMatchObject(links);
			expect(events.find((e) => e.type === 'invalidated')).toMatchObject(links);
		},
	);

	it.each(['load', 'restore'] as const)(
		'joins a replacement started synchronously by a %s observer',
		async (during) => {
			const ready = Promise.withResolvers<void>();
			const done = Promise.withResolvers<DataReply>();
			const store = createDataStore({
				persist:
					during === 'restore'
						? {
								storage: memoryStorage(),
								partition: 'test',
								key: 'a session secret of at least sixteen bytes',
							}
						: undefined,
				transport: () => {
					ready.resolve();
					return done.promise;
				},
			});
			close.push(() => store.dispose());
			const handle = store.read(todos);
			let replacement: Promise<void> | undefined;
			let refreshed = false;
			close.push(
				inspectData(store, (e) => {
					if (e.type === during && (e.type !== 'restore' || e.status === 'started') && !refreshed) {
						refreshed = true;
						replacement = handle.refresh();
					}
				})!.unsubscribe,
			);
			const first = store.prefetch(todos, undefined);
			await ready.promise;
			const joined = store.prefetch(todos, undefined);
			expect(first).toBe(replacement);
			expect(joined).toBe(replacement);
			done.resolve({ ok: true, value: [] });
			await Promise.all([first, replacement, joined]);
		},
	);

	it.each([false, true])(
		'retains a host frame when inspection resumes only after arrival (replica: %s)',
		async (replica) => {
			const start = Promise.withResolvers<void>();
			const validate = Promise.withResolvers<void>();
			const end = Promise.withResolvers<void>();
			const delayed = feed({
				name: 'delayed',
				event: {
					'~standard': {
						version: 1,
						vendor: 'test',
						async validate(value: unknown) {
							start.resolve();
							await validate.promise;
							return { value: String(value) };
						},
					},
				},
				changes: (tag) => ({ invalidates: [tag] }),
				covers: ['todo'],
			});
			const frame: FeedFrame = { event: 'todo' };
			let first!: ReturnType<typeof record>;
			const options = {
				transport: createServer().transport,
				listen: async function* (_: unknown, signal: AbortSignal) {
					dataInspectionContext(signal)?.report('reported', undefined, frame);
					first.view.unsubscribe();
					yield frame;
					await end.promise;
				},
			};
			const owner = replica
				? createDataOwner({ ...options, contracts: [todos, delayed] })
				: undefined;
			const store = owner ? synchronousReplica(owner, [todos, delayed]) : createDataStore(options);
			if (!owner) close.push(() => store.dispose());
			close.push(end.resolve, validate.resolve);
			first = record(owner ?? store);
			await store.prefetch(todos, undefined);
			close.push(listen(store, delayed).subscribe(() => {}));
			await start.promise;
			const arrival = first.events.find((e) => e.type === 'host');
			if (arrival?.type !== 'host' || !arrival.frameId) throw new Error('missing arrival');
			const next = record(owner ?? store);
			validate.resolve();
			await vi.waitFor(() =>
				expect(next.events).toContainEqual(
					expect.objectContaining({
						type: owner ? 'owner.delivery' : 'invalidated',
						frameId: arrival.frameId,
					}),
				),
			);
		},
	);

	it('revokes the local grant before reporting retirement to a tool', async () => {
		const server = createServer();
		const open = vi.fn(async function* () {
			yield {};
		});
		const owner = createDataOwner({
			transport: server.transport,
			listen: open,
			fence: 'explicit',
			fenceStorage: createMemoryFenceStorage(),
		});
		await owner.activate('first');
		const store = createReplica(null, {
			contracts: [todos, changes],
			account: 'first',
			fallbackOwner: () => owner,
		});
		close.push(() => store.dispose());
		await store.prefetch(todos, undefined);
		let retired: boolean | undefined;
		const view = inspectData(owner, (event) => {
			if (event.type !== 'owner.fence' || event.action !== 'retired') return;
			retired = store.retired;
			close.push(listen(store, changes).subscribe(() => {}));
		})!;
		close.push(view.unsubscribe);
		await owner.activate('second');
		expect(open).not.toHaveBeenCalled();
		expect(retired).toBe(true);
	});

	it('keeps the same arrival ID across an inspection restart during fanout', async () => {
		const ended = Promise.withResolvers<void>();
		close.push(ended.resolve);
		const owner = createDataOwner({
			transport: createServer().transport,
			listen: async function* () {
				yield { event: 'todo' };
				await ended.promise;
			},
		});
		let next: ReturnType<typeof record> | undefined;
		let previous: string | undefined;
		const first = inspectData(owner, (event) => {
			if (event.type !== 'owner.frame') return;
			previous = event.frameId;
			first.unsubscribe();
			next = record(owner);
		})!;
		close.push(first.unsubscribe);
		const tab = connect(owner);
		close.push(listen(tab.store, changes).subscribe(() => {}));
		await vi.waitFor(() =>
			expect(next?.events.some((e) => e.type === 'owner.delivery' && e.kind === 'frame')).toBe(
				true,
			),
		);
		expect(previous).toBeTruthy();
		const delivery = next?.events.find((e) => e.type === 'owner.delivery' && e.kind === 'frame');
		if (delivery?.type !== 'owner.delivery') throw new Error('missing delivery');
		expect(delivery.frameId).toBe(previous);
	});

	it('allows the render transport to report position evidence', async () => {
		const server = createServer();
		const store = createDataStore({
			feeds: [changes],
			transport: (request, signal) => {
				if (request.kind !== 'position') return server.transport(request, signal);
				dataInspectionContext(signal)?.report('position');
				return Promise.resolve({ ok: true, value: 'cursor' });
			},
		});
		close.push(() => store.dispose());
		const { events } = record(store);
		await store.prefetch(todos, undefined);
		expect(events.find((e) => e.type === 'host')).toMatchObject({ name: 'position' });
	});

	it('marks a shared join as late when observation missed dispatch', async () => {
		const held = holdOneReply(createServer().transport);
		held.hold();
		const owner = createDataOwner({ transport: held.transport });
		const a = connect(owner),
			b = connect(owner);
		const first = a.store.prefetch(todos, undefined);
		await held.answered;
		const { events, view } = record(owner);
		const initial = view.initial;
		if (initial.kind !== 'owner') throw new Error('missing owner');
		const second = b.store.prefetch(todos, undefined);
		try {
			await vi.waitFor(() =>
				expect(events.some((e) => e.type === 'owner.flight' && e.action === 'joined')).toBe(true),
			);
		} finally {
			held.release();
		}
		await Promise.all([first, second]);
		expect(events.find((e) => e.type === 'owner.flight' && e.action === 'joined')).toMatchObject({
			late: true,
			replay: false,
			operationId: initial.flights[0]!.operationId,
		});
	});

	it('links late join, one dispatch and distinct deliveries with actual application in three replicas', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		held.hold();
		const owner = createDataOwner({
			transport: (request, signal, preview) => {
				preview?.([]);
				dataInspectionContext(signal)?.report('started');
				return held.transport(request, signal);
			},
		});
		const worker = record(owner);
		const memberships: unknown[] = [];
		close.push(
			inspectData(owner, (event) => {
				if (
					event.type === 'owner.flight' &&
					(event.action === 'joined' || event.action === 'created')
				) {
					const snapshot = worker.view.snapshot();
					if (snapshot.kind === 'owner') memberships.push(snapshot.flights[0]?.members.length);
				}
			})!.unsubscribe,
		);
		const a = connect(owner),
			b = connect(owner),
			peer = connect(owner);
		const passive = peer.store.read(todos);
		const load = a.store.prefetch(todos, undefined);
		await held.answered;
		const joined = b.store.prefetch(todos, undefined);
		try {
			await vi.waitFor(() =>
				expect(
					worker.events.some((e) => e.type === 'owner.flight' && e.action === 'joined' && e.late),
				).toBe(true),
			);
			const snapshot = worker.view.snapshot();
			if (snapshot.kind !== 'owner') throw new Error('missing owner');
			expect(snapshot.clients).toHaveLength(3);
			expect(snapshot.flights).toHaveLength(1);
			const flight = snapshot.flights[0]!;
			expect(flight).toMatchObject({ name: todos.name, joinable: true });
			expect(flight.members).toHaveLength(2);
			expect(memberships).toEqual([1, 2]);
			expect(worker.events.filter((e) => e.type === 'owner.dispatch')).toHaveLength(1);
			expect(worker.events.find((e) => e.type === 'host')).toMatchObject({
				operationId: flight.operationId,
				name: 'started',
			});
			for (const tab of [a, b]) {
				const request = tab.events.find((e) => e.type === 'replica.request');
				if (request?.type !== 'replica.request') throw new Error('missing request');
				expect(request.correlationId).toBeTruthy();
				expect(worker.events).toContainEqual(
					expect.objectContaining({
						type: 'owner.request',
						clientId: dataClientId(owner, tab.port),
						correlationId: request.correlationId,
						operationId: flight.operationId,
					}),
				);
			}
		} finally {
			held.release();
		}
		await Promise.all([load, joined]);
		await vi.waitFor(() => expect(passive.getSnapshot().value).toEqual(server.rows));
		expect(server.log).toEqual(['list']);
		const deliveries = worker.events.filter(
			(e) => e.type === 'owner.delivery' && (e.kind === 'reply' || e.kind === 'value'),
		);
		expect(deliveries).toHaveLength(3);
		const ids = new Set<string>();
		for (const tab of [a, b, peer]) {
			const delivery = deliveries.find(
				(e) => e.type === 'owner.delivery' && e.clientId === dataClientId(owner, tab.port),
			);
			if (delivery?.type !== 'owner.delivery') throw new Error('missing delivery');
			const { deliveryId, operationId } = delivery;
			expect(deliveryId).toBeTruthy();
			const request = (tab === peer ? a : tab).events.find((e) => e.type === 'replica.request');
			if (request?.type !== 'replica.request') throw new Error('missing request');
			expect(delivery.correlationId).toBe(request.correlationId);
			if (tab === a)
				expect(worker.events.find((e) => e.type === 'owner.dispatch')).toMatchObject({
					correlationId: request.correlationId,
				});
			if (tab !== peer)
				expect(
					tab.events.find((e) => e.type === 'replica.receive' && e.kind === 'preview'),
				).toMatchObject({ correlationId: request.correlationId });
			if (tab !== peer) {
				const preview = tab.events.find(
					(e) => e.type === 'replica.receive' && e.kind === 'preview',
				);
				if (preview?.type !== 'replica.receive') throw new Error('missing preview');
				expect(tab.events.find((e) => e.type === 'preview')).toMatchObject({
					deliveryId: preview.deliveryId,
					value: [],
				});
			}
			expect(delivery.at).toBeGreaterThan(0);
			expect(tab.events).toContainEqual(
				expect.objectContaining({
					type: 'replica.receive',
					deliveryId,
					at: delivery.at,
				}),
			);
			ids.add(deliveryId!);
			expect(delivery.originClientId).toBe(dataClientId(owner, a.port));
			expect(tab.events).toContainEqual(
				expect.objectContaining({ type: 'replica.receive', deliveryId, operationId }),
			);
			const applied = tab.events.find((e) => e.type === 'apply');
			if (applied?.type !== 'apply') throw new Error('missing application');
			expect(applied).toMatchObject({
				deliveryId,
				operationId,
				value: server.rows,
				source: tab === peer ? 'peer' : 'load',
			});
			expect(tab.view.snapshot()).toMatchObject({ entries: [{ revision: applied.revision }] });
		}
		expect(ids.size).toBe(3);
	});

	it('associates a host frame with owner arrival, replica receipt and the invalidated read', async () => {
		const server = createServer();
		const ended = Promise.withResolvers<void>();
		close.push(ended.resolve);
		const frame: FeedFrame = { event: 'todo', cursor: 'c' };
		const owner = createDataOwner({
			transport: server.transport,
			listen: async function* (_, signal) {
				dataInspectionContext(signal)?.report('received', undefined, frame);
				yield frame;
				await ended.promise;
			},
		});
		const worker = record(owner),
			tab = connect(owner);
		await tab.store.prefetch(todos, undefined);
		close.push(listen(tab.store, changes).subscribe(() => {}));
		await vi.waitFor(() => expect(tab.events.some((e) => e.type === 'invalidated')).toBe(true));
		const arrival = worker.events.find((e) => e.type === 'owner.frame');
		if (arrival?.type !== 'owner.frame') throw new Error('missing frame');
		const { frameId, feedId } = arrival;
		expect(frameId).toBeTruthy();
		expect(feedId).toBeTruthy();
		expect(worker.events).toContainEqual(
			expect.objectContaining({ type: 'host', feedId, frameId }),
		);
		expect(worker.view.snapshot()).toMatchObject({
			feeds: [
				{
					feedId,
					name: 'updates',
					cursor: 'c',
					members: [{ clientId: dataClientId(owner, tab.port) }],
				},
			],
		});
		for (const type of ['replica.receive', 'feed', 'invalidated'])
			expect(tab.events).toContainEqual(expect.objectContaining({ type, feedId, frameId }));
		expect(tab.events.find((e) => e.type === 'invalidated')).toMatchObject({
			cause: 'feed',
			name: todos.name,
		});
		expect(tab.store.read(todos).getSnapshot().stale).toBe(true);
	});

	it('links shared frames and ends to each member’s own listen request', async () => {
		const start = Promise.withResolvers<void>();
		const stop = Promise.withResolvers<void>();
		close.push(stop.resolve);
		let opened = false;
		const owner = createDataOwner({
			transport: createServer().transport,
			listen: async function* () {
				if (opened) return await stop.promise;
				opened = true;
				await start.promise;
				yield { event: 'todo' };
			},
		});
		const { events } = record(owner);
		const tabs = [connect(owner), connect(owner)];
		for (const tab of tabs) close.push(listen(tab.store, changes).subscribe(() => {}));
		await vi.waitFor(() =>
			expect(events.some((e) => e.type === 'owner.feed' && e.action === 'joined')).toBe(true),
		);
		start.resolve();
		for (const tab of tabs) {
			const request = tab.events.find((e) => e.type === 'replica.listen');
			if (request?.type !== 'replica.listen') throw new Error('missing request');
			const { correlationId, requestId } = request;
			expect(correlationId).toBeTruthy();
			const clientId = dataClientId(owner, tab.port);
			await vi.waitFor(() =>
				expect(tab.events.some((e) => e.type === 'replica.receive' && e.kind === 'end')).toBe(true),
			);
			for (const kind of ['frame', 'end']) {
				const links = { kind, requestId, correlationId, clientId };
				expect(events).toContainEqual(
					expect.objectContaining({ type: 'owner.delivery', ...links }),
				);
				expect(tab.events).toContainEqual(
					expect.objectContaining({ type: 'replica.receive', ...links }),
				);
			}
		}
	});

	it.each(['absent', 'late'])(
		'keeps a replica listen ID with %s owner inspection',
		async (mode) => {
			const ready = Promise.withResolvers<void>();
			const send = Promise.withResolvers<void>();
			const stop = Promise.withResolvers<void>();
			close.push(stop.resolve);
			let opened = false;
			const owner = createDataOwner({
				transport: createServer().transport,
				listen: async function* () {
					if (opened) return await stop.promise;
					opened = true;
					ready.resolve();
					await send.promise;
					yield { event: 'todo' };
				},
			});
			const { store, events } = connect(owner);
			await store.prefetch(todos, undefined);
			close.push(listen(store, changes).subscribe(() => {}));
			await ready.promise;
			if (mode === 'late') record(owner);
			send.resolve();
			await vi.waitFor(() =>
				expect(events.some((e) => e.type === 'replica.receive' && e.kind === 'end')).toBe(true),
			);
			const request = events.find((e) => e.type === 'replica.listen');
			if (request?.type !== 'replica.listen') throw new Error('missing request');
			const { correlationId, requestId } = request;
			expect(correlationId).toBeTruthy();
			for (const kind of ['frame', 'end']) {
				expect(events.find((e) => e.type === 'replica.receive' && e.kind === kind)).toMatchObject({
					correlationId,
					requestId,
				});
			}
			for (const type of ['feed', 'invalidated']) {
				expect(events).toContainEqual(expect.objectContaining({ type, correlationId, requestId }));
			}
		},
	);

	it('retains delivery identity while reused replica frames wait in a queue', async () => {
		const server = createServer();
		const frame: FeedFrame = { event: 'todo' };
		const stop = Promise.withResolvers<void>();
		const validate = Promise.withResolvers<void>();
		const slow = feed({
			name: 'slow',
			event: {
				'~standard': {
					version: 1,
					vendor: 'test',
					async validate(value: unknown) {
						await validate.promise;
						return { value: String(value) };
					},
				},
			},
			changes: (tag) => ({ invalidates: [tag] }),
			covers: ['todo'],
		});
		const owner = createDataOwner({
			transport: server.transport,
			listen: async function* () {
				yield frame;
				yield frame;
				await stop.promise;
			},
		});
		record(owner);
		const store = synchronousReplica(owner, [todos, slow]);
		close.push(stop.resolve, validate.resolve);
		const { events, view } = record(store);
		await store.prefetch(todos, undefined);
		close.push(listen(store, slow).subscribe(() => {}));
		const ids = () =>
			events.flatMap((e) =>
				e.type === 'replica.receive' && e.kind === 'frame' ? [[e.frameId, e.deliveryId]] : [],
			);
		await vi.waitFor(() => expect(ids()).toHaveLength(2));
		view.unsubscribe();
		const next = record(store);
		validate.resolve();
		await vi.waitFor(() =>
			expect(
				next.events.flatMap((e) => (e.type === 'invalidated' ? [[e.frameId, e.deliveryId]] : [])),
			).toEqual(ids()),
		);
	});

	it('keeps one frame and feed identity per concurrent source using the same object', async () => {
		const server = createServer();
		const stop = Promise.withResolvers<void>();
		const frame: FeedFrame = { event: 'todo' };
		const store = createDataStore({
			transport: server.transport,
			listen: async function* (_, signal) {
				dataInspectionContext(signal)?.report('frame', undefined, frame);
				yield frame;
				await stop.promise;
			},
		});
		close.push(() => store.dispose(), stop.resolve);
		const { events } = record(store);
		await store.prefetch(todos, undefined);
		for (const name of ['left', 'right'])
			close.push(listen(store, { ...changes, name }).subscribe(() => {}));
		await vi.waitFor(() => expect(events.filter((e) => e.type === 'invalidated')).toHaveLength(2));
		const ids = events.flatMap((e) => (e.type === 'host' ? [[e.feedId, e.frameId]] : []));
		expect(new Set(ids.map((pair) => pair[1])).size).toBe(2);
		expect(
			events.flatMap((e) => (e.type === 'invalidated' ? [[e.feedId, e.frameId]] : [])),
		).toEqual(expect.arrayContaining(ids));
	});

	it('does not reuse the remote preview when a load falls back to a local owner', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
		close.push(() => vi.useRealTimers());
		const server = createServer();
		const stop = Promise.withResolvers<void>();
		close.push(stop.resolve);
		const owner = createDataOwner({
			listen: async function* () {
				yield {};
				await stop.promise;
			},
			transport: (_, signal, preview) =>
				new Promise((_, reject) => {
					signal.addEventListener('abort', () => reject(signal.reason));
					preview?.([]);
				}),
		});
		record(owner);
		const channel = new MessageChannel();
		owner.connect(channel.port1);
		const store = createReplica(channel.port2, {
			contracts: [todos, changes],
			fallbackOwner: () =>
				createDataOwner({
					transport: server.transport,
					listen: async function* (_, signal) {
						dataInspectionContext(signal)?.report('resumed');
						yield {};
						await stop.promise;
					},
				}),
		});
		close.push(
			() => {
				owner.disconnect(channel.port1);
				channel.port1.close();
				channel.port2.close();
			},
			() => store.dispose(),
		);
		const { events } = record(store);
		const handle = listen(store, changes);
		close.push(handle.subscribe(() => {}));
		const pending = store.prefetch(todos, undefined);
		await vi.waitFor(() => expect(handle.getSnapshot().status).toBe('live'));
		await vi.waitFor(() => expect(events.find((e) => e.type === 'preview')).toBeTruthy());
		channel.port1.close();
		await vi.advanceTimersByTimeAsync(20_000);
		await pending;
		await vi.waitFor(() => expect(events.find((e) => e.type === 'host')).toBeTruthy());
		const resumed = events.find((e) => e.type === 'host');
		if (resumed?.type !== 'host') throw new Error('missing local listener');
		expect(resumed.feedId).toBeTruthy();
		expect(resumed.clientId).toBeUndefined();
		expect(resumed.requestId).toBeUndefined();
		expect(resumed.correlationId).toBeUndefined();
		const local = events.find((e) => e.type === 'replica.local');
		if (local?.type !== 'replica.local') throw new Error('missing fallback');
		expect(local.attemptId).toBeTruthy();
		for (const event of [
			local,
			...events.filter((e) => e.type === 'apply' || e.type === 'outcome'),
		]) {
			expect(event.correlationId).toBeUndefined();
			expect(event.originClientId).toBeUndefined();
			expect(event.originRequestId).toBeUndefined();
			expect(event.deliveryId).toBeUndefined();
		}
	});

	it('records a replacement load after a rejected publication supersedes a refresh', async () => {
		const server = createServer();
		const held = holdOneReply(server.transport);
		const store = createDataStore({ transport: held.transport });
		close.push(() => store.dispose(), held.release);
		const { events } = record(store);
		held.hold();
		const pending = store.read(todos).refresh();
		await held.answered;
		await expect(store.publish(todos, undefined, [{}])).rejects.toBeDefined();
		held.release();
		await pending;
		expect(events.flatMap((e) => (e.type === 'invalidated' ? [e.cause] : []))).toEqual([
			'refresh',
			'reload',
		]);
	});

	it.each(['dispose', 'retire'] as const)(
		'reports the pending read cancelled by %s',
		async (action) => {
			const active = Promise.withResolvers<AbortSignal>();
			const store = createDataStore({
				transport: (_, signal) =>
					new Promise((_, reject) => {
						active.resolve(signal);
						signal.addEventListener('abort', () => reject(signal.reason));
					}),
			});
			const { events } = record(store);
			let atShutdown: boolean | undefined;
			close.push(
				inspectData(store, (event) => {
					if (event.type === action) atShutdown = store.retirementSignal.aborted;
				})!.unsubscribe,
			);
			const pending = store.prefetch(todos, undefined);
			const signal = await active.promise;
			const attemptId = dataInspectionContext(signal)?.attemptId;
			expect(attemptId).toBeTruthy();
			await store[action]();
			await pending;
			expect(atShutdown).toBe(true);
			expect(signal.aborted).toBe(true);
			expect(events.filter((e) => e.type === 'cancel')).toMatchObject([
				{ attemptId, name: todos.name },
			]);
			expect(events.some((e) => e.type === 'outcome')).toBe(false);
			expect(dataInspectionContext(signal)).toBeUndefined();
		},
	);

	it.each([false, true])(
		'retains the feed arrival when inspection restarts during validation (replica: %s)',
		async (replica) => {
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const stop = Promise.withResolvers<void>();
			const slow = feed({
				name: 'slow',
				event: {
					'~standard': {
						version: 1,
						vendor: 'test',
						async validate(value: unknown) {
							started.resolve();
							await release.promise;
							return { value: String(value) };
						},
					},
				},
				changes: (tag) => ({ invalidates: [tag] }),
				covers: ['todo'],
			});
			const options = {
				transport: createServer().transport,
				listen: async function* () {
					yield { event: 'todo' };
					await stop.promise;
				},
			};
			const owner = replica ? createDataOwner(options) : undefined;
			if (owner) record(owner);
			const store = owner ? synchronousReplica(owner, [todos, slow]) : createDataStore(options);
			if (!owner) close.push(() => store.dispose());
			close.push(stop.resolve, release.resolve);
			const first = record(store);
			await store.prefetch(todos, undefined);
			close.push(listen(store, slow).subscribe(() => {}));
			await started.promise;
			const arrival = first.events.find((e) => e.type === 'feed' && e.status === 'frame');
			if (arrival?.type !== 'feed') throw new Error('missing frame');
			expect(arrival.frameId).toBeTruthy();
			if (replica) expect(arrival.deliveryId).toBeTruthy();
			first.view.unsubscribe();
			const { events } = record(store);
			release.resolve();
			await vi.waitFor(() => expect(events.some((e) => e.type === 'invalidated')).toBe(true));
			const invalidation = events.find((e) => e.type === 'invalidated');
			if (invalidation?.type !== 'invalidated') throw new Error('missing invalidation');
			expect(invalidation.cause).toBe('feed');
			expect(invalidation.frameId).toBe(arrival.frameId);
			expect(invalidation.deliveryId).toBe(arrival.deliveryId);
			if (replica) expect(invalidation.feedId).toBe(arrival.feedId);
			else {
				const stop = listen(store, slow).subscribe(() => {});
				const subscription = events.find((e) => e.type === 'feed' && e.status === 'subscribe');
				if (subscription?.type !== 'feed') throw new Error('missing subscription');
				expect(invalidation.feedId).toBe(subscription.feedId);
				expect(invalidation.feedId).not.toBe(arrival.feedId);
				stop();
			}
		},
	);

	it.each(['unsubscribe', 'dispose'])(
		'records cancellation on %s without claiming a delivery or application',
		async (action) => {
			const ready = Promise.withResolvers<void>();
			const owner = createDataOwner({
				transport: (_, signal, preview) =>
					new Promise((_, reject) => {
						preview?.([]);
						signal.addEventListener('abort', () => reject(signal.reason));
						ready.resolve();
					}),
			});
			const worker = record(owner),
				tab = connect(owner);
			const stop = tab.store.read({ ...todos, cancel: true }).subscribe(() => {});
			await ready.promise;
			await vi.waitFor(() => expect(tab.events.find((e) => e.type === 'preview')).toBeTruthy());
			if (action === 'dispose') await tab.store.dispose();
			else stop();
			await vi.waitFor(() =>
				expect(worker.events.some((e) => e.type === 'owner.flight' && e.action === 'aborted')).toBe(
					true,
				),
			);
			const request = tab.events.find((e) => e.type === 'replica.request');
			if (request?.type !== 'replica.request') throw new Error('missing request');
			expect(request.correlationId).toBeTruthy();
			expect(tab.events.filter((e) => e.type === 'cancel')).toMatchObject([
				{ correlationId: request.correlationId },
			]);
			expect(tab.events.find((e) => e.type === 'replica.cancel')).toMatchObject({
				reason: { name: 'AbortError' },
				correlationId: request.correlationId,
			});
			expect(tab.events.some((e) => e.type === 'gap')).toBe(false);
			for (const event of tab.events)
				if (event.type === 'cancel' || event.type === 'replica.cancel' || event.type === 'outcome')
					expect(event.deliveryId).toBeUndefined();
			expect(tab.events.some((e) => e.type === 'apply')).toBe(false);
			expect(worker.view.snapshot()).toMatchObject({ flights: [] });
			expect(worker.events.some((e) => e.type === 'owner.delivery' && e.kind === 'reply')).toBe(
				false,
			);
		},
	);

	it('keeps host evidence out of name-only telemetry and reports uncopyable events as gaps', async () => {
		const server = createServer();
		const names: unknown[] = [];
		close.push(observeData((e) => names.push(e)));
		const store = createDataStore({
			transport: (request, signal) => {
				const context = dataInspectionContext(signal);
				context?.report('custom', () => {});
				return server.transport(request, signal);
			},
		});
		close.push(() => store.dispose());
		const { events } = record(store);
		await store.prefetch(todos, undefined);
		expect(events.map((e) => e.type)).toContain('gap');
		expect(names).toEqual(['seed_absent', 'load_started', 'read_dispatched']);
		expect(store.read(todos).getSnapshot().value).toEqual(server.rows);
	});

	it('reports failed reads when inspection starts after dispatch', async () => {
		const ready = Promise.withResolvers<AbortSignal>();
		const reply = Promise.withResolvers<DataReply>();
		const store = createDataStore({
			transport: (_, signal) => {
				ready.resolve(signal);
				return reply.promise;
			},
		});
		close.push(() => store.dispose());
		const pending = store.prefetch(todos, undefined);
		const signal = await ready.promise;
		const { events } = record(store);
		const attemptId = dataInspectionContext(signal)?.attemptId;
		expect(attemptId).toBeTruthy();
		reply.reject(new Error('offline'));
		await pending.catch(() => undefined);
		expect(store.read(todos).getSnapshot().status).toBe('error');
		expect(events.filter((e) => e.type === 'outcome')).toMatchObject([
			{ kind: 'read', status: 'failed', name: todos.name, attemptId },
		]);
	});

	it.each([true, false])(
		'publishes a delayed preview under the current session’s attempt ID (fenced: %s)',
		async (fenced) => {
			const preview = Promise.withResolvers<{ value: string }>();
			const ready = Promise.withResolvers<AbortSignal>();
			const response = Promise.withResolvers<DataReply>();
			const query = read({
				name: 'delayed',
				output: {
					'~standard': {
						vendor: 'test',
						version: 1,
						validate: (value) => (value === 'early' ? preview.promise : { value: 'final' }),
					},
				},
			});
			const store = createDataStore({
				transport: (_, signal, show) => {
					show?.('early');
					ready.resolve(signal);
					return response.promise;
				},
			});
			close.push(() => store.dispose());
			const first = record(store);
			const handle = store.read(query);
			close.push(handle.subscribe(() => {}));
			const signal = await ready.promise;
			const old = dataInspectionContext(signal)?.attemptId;
			first.view.unsubscribe();
			const inner = internals.get(store)!;
			if (fenced) inner.fence(true);
			const { events } = record(store);
			if (fenced) inner.fence(false);
			preview.resolve({ value: 'early' });
			await vi.waitFor(() => expect(handle.getSnapshot().preview).toBe(true));
			const current = dataInspectionContext(signal)?.attemptId;
			expect(current).toBeTruthy();
			expect(current).not.toBe(old);
			response.resolve({ ok: true, value: 'final' });
			await vi.waitFor(() => expect(handle.getSnapshot().value).toBe('final'));
			for (const type of ['preview', 'outcome', 'apply'])
				expect(events.find((event) => event.type === type)).toMatchObject({ attemptId: current });
			expect(events.find((event) => event.type === 'commit')).toMatchObject({
				entries: [{ attemptId: current }],
			});
		},
	);

	it('reports a rejected write input when inspection starts during validation', async () => {
		const result = Promise.withResolvers<never>();
		const change = write({
			name: 'delayed',
			input: {
				'~standard': { version: 1, vendor: 'test', validate: () => result.promise },
			},
		});
		const store = createDataStore({ transport: createServer().transport });
		close.push(() => store.dispose());
		const pending = store.write(change, 'invalid');
		const { events } = record(store);
		const failure = new Error('invalid');
		result.reject(failure);
		await expect(pending).rejects.toBe(failure);
		expect(events).toMatchObject([{ type: 'validation', kind: 'write', name: change.name }]);
	});

	it('distinguishes a late validation failure from a failed transport', async () => {
		const validating = Promise.withResolvers<void>();
		const validated = Promise.withResolvers<never>();
		const query = read({
			name: 'delayed',
			output: {
				'~standard': {
					vendor: 'test',
					version: 1,
					validate() {
						validating.resolve();
						return validated.promise;
					},
				},
			},
		});
		const store = createDataStore({ transport: async () => ({ ok: true, value: 'invalid' }) });
		close.push(() => store.dispose());
		const pending = store.prefetch(query, undefined);
		await validating.promise;
		const { events } = record(store);
		validated.reject(new Error('invalid'));
		await pending.catch(() => undefined);
		expect(events.filter((e) => e.type === 'validation')).toMatchObject([
			{ kind: 'read', name: query.name },
		]);
		expect(events.some((e) => e.type === 'outcome')).toBe(false);
	});

	it('joins a delivery to its write outcome when inspection starts during the write', async () => {
		const held = holdOneReply(createServer().transport);
		const owner = createDataOwner({ transport: held.transport });
		record(owner);
		const store = synchronousReplica(owner, [setDone]);
		held.hold();
		const pending = store.write(setDone, { id: 'a', done: true });
		await held.answered;
		const { events } = record(store);
		held.release();
		await pending;
		const receipt = events.find((e) => e.type === 'replica.receive' && e.kind === 'reply');
		if (receipt?.type !== 'replica.receive') throw new Error('missing receipt');
		expect(receipt.deliveryId).toBeTruthy();
		expect(events.find((e) => e.type === 'outcome' && e.kind === 'write')).toMatchObject({
			deliveryId: receipt.deliveryId,
			operationId: receipt.operationId,
		});
	});

	it('links write settlement to peer confirmation and stops on disposal', async () => {
		const server = createServer();
		const owner = createDataOwner({ transport: server.transport });
		const worker = record(owner),
			a = connect(owner),
			b = connect(owner);
		await b.store.prefetch(todos, undefined);
		await a.store.write(setDone, { id: 'a', done: true });
		await vi.waitFor(() =>
			expect(b.events.some((e) => e.type === 'replica.write' && e.status === 'confirmed')).toBe(
				true,
			),
		);
		const write = a.events.find((e) => e.type === 'write');
		if (write?.type !== 'write') throw new Error('missing write');
		expect(write.writeId).toBeTruthy();
		expect(worker.events).toContainEqual(
			expect.objectContaining({ type: 'owner.dispatch', writeId: write.writeId }),
		);
		expect(a.events).toContainEqual(
			expect.objectContaining({ type: 'settle', writeId: write.writeId, confirmed: true }),
		);
		expect(b.events).toContainEqual(
			expect.objectContaining({
				type: 'replica.write',
				writeId: write.writeId,
				status: 'confirmed',
			}),
		);
		await b.store.dispose();
		await vi.waitFor(() => expect(dataClientId(owner, b.port)).toBeUndefined());
		expect(b.events.some((e) => e.type === 'dispose')).toBe(true);
	});
});
