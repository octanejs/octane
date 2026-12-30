import { MessageChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import {
	UNIVERSAL_TRANSPORT_PROTOCOL_VERSION,
	type ObjectHostContainer,
	type ObjectHostInstance,
	type UniversalAsyncCommitTransport,
	type UniversalHostBatch,
	type UniversalHostDriver,
	type UniversalHostPropCodec,
	type UniversalHostPropCodecContext,
	type UniversalResourceHandle,
	type UniversalSerializableValue,
	type UniversalTransportAcknowledgement,
	type UniversalTransportCommitMessage,
	type UniversalTransportEventMessage,
	type UniversalTransportIdentity,
	createContext,
	createObjectContainer,
	createObjectDriver,
	createUniversalRoot,
	defineUniversalComponent,
	flushUniversalSync,
	startTransition,
	type UniversalRoot,
	universalComponent,
	universalContext,
	universalFor,
	universalPlan,
	universalProps,
	universalValue,
	use,
	useContext,
	useEffect,
	useLayoutEffect,
	useState,
} from '../src/universal.js';

const RENDERER = 'transport-proof';

interface PublicSnapshot {
	readonly id: number;
	readonly type: string;
	readonly props: Readonly<Record<string, unknown>>;
	readonly layout: { readonly acceptedVersion: number };
}

interface PublicHandle {
	readonly id: number;
	readonly type: string;
	props: Readonly<Record<string, unknown>>;
	layout: { readonly acceptedVersion: number };
}

interface TransportContainer {
	readonly renderer: string;
	readonly host: ObjectHostContainer;
	readonly publicInstances: Map<number, PublicHandle>;
}

interface PendingBatch {
	readonly identity: UniversalTransportIdentity;
	readonly acknowledge: (message: UniversalTransportAcknowledgement) => void;
	readonly resolve: () => void;
	readonly reject: (error: Error) => void;
}

interface AckWithSnapshots extends UniversalTransportAcknowledgement {
	readonly snapshots: readonly PublicSnapshot[];
}

interface EventOutcome {
	readonly results?: readonly unknown[];
	readonly error?: Error;
}

const openTransports: { close(): void }[] = [];

afterEach(() => {
	for (const transport of openTransports.splice(0)) transport.close();
});

function hostSnapshots(container: ObjectHostContainer, version: number): PublicSnapshot[] {
	const snapshots: PublicSnapshot[] = [];
	const visit = (instance: ObjectHostInstance) => {
		snapshots.push({
			id: instance.id,
			type: instance.type,
			props: structuredClone(instance.props),
			layout: { acceptedVersion: version },
		});
		for (const child of instance.children) visit(child);
	};
	for (const child of container.children) visit(child);
	return snapshots;
}

function publishSnapshots(
	container: TransportContainer,
	snapshots: readonly PublicSnapshot[],
): void {
	const live = new Set<number>();
	for (const snapshot of snapshots) {
		live.add(snapshot.id);
		const previous = container.publicInstances.get(snapshot.id);
		if (previous === undefined) {
			container.publicInstances.set(snapshot.id, {
				id: snapshot.id,
				type: snapshot.type,
				props: snapshot.props,
				layout: snapshot.layout,
			});
		} else {
			previous.props = snapshot.props;
			previous.layout = snapshot.layout;
		}
	}
	for (const id of container.publicInstances.keys()) {
		if (!live.has(id)) container.publicInstances.delete(id);
	}
}

function createTransportDriver(
	withCodec = true,
): UniversalHostDriver<TransportContainer, PublicHandle> {
	const hostDriver = createObjectDriver(RENDERER);
	return {
		...hostDriver,
		capabilities: { ...hostDriver.capabilities, localHostCallbacks: false },
		localCallbacks: undefined,
		props: withCodec
			? {
					encode(context) {
						if (context.name === 'resource') {
							const id = (context.value as { id: string }).id;
							return { kind: 'resource', handle: context.createResourceHandle(id) };
						}
						if (typeof context.value === 'function') {
							return {
								kind: 'unsupported',
								reason: `Transport proof does not support function prop ${context.name}.`,
							};
						}
						return {
							kind: 'value',
							value: context.value as UniversalSerializableValue,
						};
					},
				}
			: undefined,
		prepareBatch() {
			throw new Error('The transport proof client driver cannot mutate the remote host.');
		},
		getPublicInstance(container, id) {
			return container.publicInstances.get(id) ?? null;
		},
	};
}

function sameIdentity(
	left: UniversalTransportIdentity,
	right: UniversalTransportIdentity,
): boolean {
	return (
		left.protocol === right.protocol &&
		left.renderer === right.renderer &&
		left.root === right.root &&
		left.version === right.version
	);
}

function createLoopback(container: TransportContainer) {
	const { port1: clientPort, port2: hostPort } = new MessageChannel();
	// The receiver owns a separate driver. The async transport contract exposes no
	// client-side preparation closure that could introduce a second acceptance point.
	const remoteDriver = createObjectDriver(RENDERER);
	const pending = new Map<number, PendingBatch>();
	const receivedBatches: UniversalHostBatch[] = [];
	const sentBatches: UniversalHostBatch[] = [];
	const staleMessages: unknown[] = [];
	const eventWaiters: ((outcome: EventOutcome) => void)[] = [];
	let root: UniversalRoot | null = null;
	let acceptedIdentity: UniversalTransportIdentity | null = null;
	let acceptedHostVersion = 0;
	let rejectNext: string | null = null;
	let faultNext: string | null = null;
	let completeWithoutAcknowledgementNext = false;
	let captureAcknowledgementNext = false;
	let capturedAcknowledgement: (() => void) | null = null;
	let holdNext = false;
	let heldCommit: (() => void) | null = null;
	let heldResolve: (() => void) | null = null;
	let holdCompletionNext = false;
	let heldCompletion: (() => void) | null = null;
	let heldCompletionVersion: number | null = null;
	let heldAcknowledgedResolve: (() => void) | null = null;
	let nextAfterAccept: ((batch: UniversalHostBatch) => void) | null = null;

	const postError = (
		type: 'reject' | 'fault',
		identity: UniversalTransportIdentity,
		message: string,
	) => {
		hostPort.postMessage({
			...identity,
			type,
			error: { name: 'Error', message },
		});
	};

	const processCommit = (message: UniversalTransportCommitMessage) => {
		const entry = pending.get(message.version);
		if (entry === undefined) {
			staleMessages.push(message);
			return;
		}
		if (
			!sameIdentity(entry.identity, message) ||
			message.batch.renderer !== message.renderer ||
			message.batch.version !== message.version ||
			message.version <= acceptedHostVersion
		) {
			postError('reject', entry.identity, 'Host rejected stale or foreign commit envelope.');
			return;
		}
		receivedBatches.push(message.batch);
		if (rejectNext !== null) {
			const reason = rejectNext;
			rejectNext = null;
			postError('reject', entry.identity, reason);
			return;
		}
		if (completeWithoutAcknowledgementNext) {
			completeWithoutAcknowledgementNext = false;
			hostPort.postMessage({ ...entry.identity, type: 'complete' });
			return;
		}

		let prepared: ReturnType<typeof remoteDriver.prepareBatch>;
		try {
			prepared = remoteDriver.prepareBatch(container.host, message.batch, {
				invokeLocalCallback() {
					throw new Error('Transported local host callbacks are unsupported.');
				},
			});
		} catch (error) {
			postError('reject', entry.identity, (error as Error).message);
			return;
		}
		let applyError: Error | null = null;
		try {
			prepared.apply();
		} catch (error) {
			applyError = error as Error;
		}
		acceptedHostVersion = message.version;
		acceptedIdentity = entry.identity;
		const acknowledgement: AckWithSnapshots = {
			...entry.identity,
			type: 'ack',
			snapshots: hostSnapshots(container.host, message.version),
		};
		hostPort.postMessage(acknowledgement);
		const fault = faultNext;
		faultNext = null;
		const complete = () => {
			if (applyError !== null || fault !== null) {
				postError('fault', entry.identity, applyError?.message ?? fault!);
			} else {
				hostPort.postMessage({ ...entry.identity, type: 'complete' });
			}
		};
		if (holdCompletionNext) {
			holdCompletionNext = false;
			heldCompletion = complete;
			heldCompletionVersion = message.version;
		} else {
			complete();
		}
	};

	hostPort.on('message', (value: unknown) => {
		const message = value as { type?: string };
		if (message.type === 'abort') return;
		if (message.type !== 'commit') {
			staleMessages.push(value);
			return;
		}
		const commit = message as UniversalTransportCommitMessage;
		if (holdNext) {
			holdNext = false;
			heldCommit = () => processCommit(commit);
			heldResolve?.();
			heldResolve = null;
			return;
		}
		processCommit(commit);
	});

	clientPort.on('message', (value: unknown) => {
		const message = value as { type?: string; version?: number };
		if (message.type === 'event') {
			let outcome: EventOutcome;
			try {
				outcome = {
					results: root!.dispatchTransportEvent(value as UniversalTransportEventMessage),
				};
			} catch (error) {
				outcome = { error: error as Error };
			}
			eventWaiters.shift()?.(outcome);
			return;
		}
		const entry = message.version === undefined ? undefined : pending.get(message.version);
		if (entry === undefined || !sameIdentity(entry.identity, value as UniversalTransportIdentity)) {
			staleMessages.push(value);
			return;
		}
		if (message.type === 'ack') {
			const acknowledgement = value as AckWithSnapshots;
			publishSnapshots(container, acknowledgement.snapshots);
			try {
				entry.acknowledge(acknowledgement);
				if (heldCompletionVersion === entry.identity.version) {
					heldAcknowledgedResolve?.();
					heldAcknowledgedResolve = null;
				}
			} catch (error) {
				pending.delete(entry.identity.version);
				entry.reject(error as Error);
			}
			return;
		}
		pending.delete(entry.identity.version);
		if (message.type === 'complete') {
			entry.resolve();
		} else if (message.type === 'reject' || message.type === 'fault') {
			entry.reject(new Error((value as { error: { message: string } }).error.message));
		} else {
			staleMessages.push(value);
			entry.reject(new Error(`Unknown transport response ${String(message.type)}.`));
		}
	});

	const transport: UniversalAsyncCommitTransport<TransportContainer> = {
		mode: 'async',
		prepareBatch(_container, batch, identity) {
			const afterAccept = nextAfterAccept;
			nextAfterAccept = null;
			const captureAcknowledgement = captureAcknowledgementNext;
			captureAcknowledgementNext = false;
			return {
				apply(acknowledge) {
					if (captureAcknowledgement) {
						capturedAcknowledgement = () => acknowledge({ ...identity, type: 'ack' });
					}
					return new Promise<void>((resolve, reject) => {
						pending.set(identity.version, {
							identity,
							acknowledge,
							resolve,
							reject,
						});
						const message: UniversalTransportCommitMessage = {
							...identity,
							type: 'commit',
							batch,
						};
						sentBatches.push(batch);
						clientPort.postMessage(message);
					});
				},
				afterAccept() {
					afterAccept?.(batch);
				},
				abort() {
					const entry = pending.get(identity.version);
					pending.delete(identity.version);
					if (entry !== undefined) {
						clientPort.postMessage({ ...identity, type: 'abort' });
						entry.reject(new Error(`Transport batch ${identity.version} aborted.`));
					}
				},
			};
		},
	};

	const api = {
		transport,
		receivedBatches,
		sentBatches,
		staleMessages,
		bindRoot(value: UniversalRoot) {
			root = value;
		},
		rejectNext(message: string) {
			rejectNext = message;
		},
		faultNext(message: string) {
			faultNext = message;
		},
		completeNextWithoutAcknowledgement() {
			completeWithoutAcknowledgementNext = true;
		},
		captureNextAcknowledgement() {
			captureAcknowledgementNext = true;
		},
		invokeCapturedAcknowledgement() {
			const acknowledge = capturedAcknowledgement;
			capturedAcknowledgement = null;
			if (acknowledge === null) throw new Error('No captured transport acknowledgement.');
			acknowledge();
		},
		holdNext() {
			holdNext = true;
			return new Promise<void>((resolve) => {
				heldResolve = resolve;
			});
		},
		holdCompletion() {
			holdCompletionNext = true;
			return new Promise<void>((resolve) => {
				heldAcknowledgedResolve = resolve;
			});
		},
		release() {
			const commit = heldCommit;
			heldCommit = null;
			commit?.();
		},
		releaseCompletion() {
			const complete = heldCompletion;
			heldCompletion = null;
			heldCompletionVersion = null;
			complete?.();
		},
		afterAcceptNext(callback: (batch: UniversalHostBatch) => void) {
			nextAfterAccept = callback;
		},
		acceptedIdentity() {
			if (acceptedIdentity === null) throw new Error('No transported batch has been accepted.');
			return acceptedIdentity;
		},
		listener(type: string, occurrence = 0): number {
			const listeners = receivedBatches.flatMap((batch) =>
				batch.commands.flatMap((command) =>
					command.op === 'event' && command.type === type && command.listener !== null
						? [command.listener.id]
						: [],
				),
			);
			const listener = listeners[occurrence];
			if (listener === undefined) throw new Error(`Missing transported ${type} listener.`);
			return listener;
		},
		sendEvent(
			deliveries: UniversalTransportEventMessage['deliveries'],
			priority: UniversalTransportEventMessage['priority'] = 'discrete',
			overrides: Partial<UniversalTransportIdentity> = {},
		): Promise<EventOutcome> {
			const identity = { ...this.acceptedIdentity(), ...overrides };
			return new Promise((resolve) => {
				eventWaiters.push(resolve);
				hostPort.postMessage({ ...identity, type: 'event', priority, deliveries });
			});
		},
		injectInbound(message: unknown) {
			hostPort.postMessage(message);
		},
		close() {
			clientPort.close();
			hostPort.close();
		},
	};
	openTransports.push(api);
	return api;
}

function transportRoot(
	withCodec = true,
	driver?: UniversalHostDriver<TransportContainer, PublicHandle>,
) {
	const container: TransportContainer = {
		renderer: RENDERER,
		host: createObjectContainer(RENDERER),
		publicInstances: new Map(),
	};
	const loopback = createLoopback(container);
	const root = createUniversalRoot(container, driver ?? createTransportDriver(withCodec), {
		transport: loopback.transport,
	});
	loopback.bindRoot(root);
	return { container, loopback, root };
}

function containsFunction(value: unknown, seen = new Set<object>()): boolean {
	if (typeof value === 'function') return true;
	if (value === null || typeof value !== 'object' || seen.has(value)) return false;
	seen.add(value);
	for (const child of Object.values(value)) {
		if (containsFunction(child, seen)) return true;
	}
	return false;
}

describe('universal asynchronous transport', () => {
	it('crosses only cloned values, handles, and listener IDs, then exposes refs and layout after ack', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const log: string[] = [];
		let current: PublicHandle | null = null;
		const Scene = defineUniversalComponent(
			RENDERER,
			(props: { config: { nested: { value: number } }; resource: { id: string } }) => {
				useLayoutEffect(
					() => {
						log.push(`layout:${current?.layout.acceptedVersion}`);
					},
					[],
					'layout',
				);
				return universalValue(plan, [
					universalProps([
						['set', 'config', props.config],
						['set', 'resource', props.resource],
						['set', 'onFire', () => log.push('event')],
						[
							'set',
							'onUpdate',
							(value: PublicHandle) => log.push(`lifecycle:${value.layout.acceptedVersion}`),
						],
						[
							'set',
							'ref',
							(value: PublicHandle | null) => {
								current = value;
								log.push(value === null ? 'ref:null' : `ref:${value.layout.acceptedVersion}`);
							},
						],
					]),
				]);
			},
		);
		const config = { nested: { value: 1 } };
		const held = loopback.holdNext();
		const rendered = root.renderAsync(Scene, { config, resource: { id: 'texture-1' } });
		config.nested.value = 99;
		await held;

		expect(container.host.children).toEqual([]);
		expect(current).toBe(null);
		expect(log).toEqual([]);
		loopback.release();
		await rendered;

		const host = container.host.children[0];
		expect(host.props.config).toEqual({ nested: { value: 1 } });
		expect(host.props.config).not.toBe(config);
		expect(host.props.resource).toMatchObject({
			$$kind: 'octane.universal.resource',
			renderer: RENDERER,
			id: 'texture-1',
		});
		expect(log).toEqual(['lifecycle:1', 'ref:1', 'layout:1']);
		expect(current).toBe(container.publicInstances.get(host.id));

		const wireBatch = loopback.receivedBatches[0];
		expect(containsFunction(wireBatch)).toBe(false);
		expect(() => structuredClone(wireBatch)).not.toThrow();
		const create = wireBatch.commands.find((command) => command.op === 'create');
		const event = wireBatch.commands.find((command) => command.op === 'event');
		const lifecycle = wireBatch.commands.find((command) => command.op === 'lifecycle');
		expect(create?.op === 'create' && create.props).not.toHaveProperty('onFire');
		expect(create?.op === 'create' && create.props).not.toHaveProperty('onUpdate');
		expect(event?.op === 'event' && event.listener?.id).toEqual(expect.any(Number));
		expect(lifecycle?.op === 'lifecycle' && lifecycle.listener?.id).toEqual(expect.any(Number));
		await root.unmountAsync();
	});

	it('runs async afterAccept after listener publication and completes accepted callback faults', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const log: string[] = [];
		let current: PublicHandle | null = null;
		const ref = (value: PublicHandle | null) => {
			current = value;
			log.push(value === null ? 'ref:null' : `ref:${value.props.value}`);
		};
		const Scene = defineUniversalComponent(RENDERER, (props: { value: number }) => {
			useLayoutEffect(
				() => {
					log.push(`layout:${props.value}`);
					return () => log.push(`cleanup:${props.value}`);
				},
				[props.value],
				'layout',
			);
			return universalValue(plan, [
				universalProps([
					['set', 'value', props.value],
					['set', 'onFire', () => log.push(`event:${props.value}`)],
					[
						'set',
						'onUpdate',
						() => {
							log.push(`lifecycle:${props.value}`);
						},
					],
					['set', 'ref', ref],
				]),
			]);
		});

		loopback.afterAcceptNext((batch) => {
			log.push(`after:${current === null}`);
			const event = batch.commands.find((command) => command.op === 'event');
			if (event?.op !== 'event' || event.listener === null) {
				throw new Error('Missing accepted event listener.');
			}
			root.dispatchEvent(event.listener.id, undefined);
		});
		await root.renderAsync(Scene, { value: 1 });
		expect(log).toEqual(['after:true', 'event:1', 'lifecycle:1', 'ref:1', 'layout:1']);

		log.length = 0;
		loopback.afterAcceptNext(() => {
			log.push(`after:update:${current?.props.value}`);
			throw new Error('local afterAccept update fault');
		});
		await expect(root.renderAsync(Scene, { value: 2 })).rejects.toThrow(
			'local afterAccept update fault',
		);
		expect(container.host.children[0].props.value).toBe(2);
		expect(log).toEqual(['after:update:2', 'cleanup:1', 'lifecycle:2', 'layout:2']);

		log.length = 0;
		loopback.afterAcceptNext(() => {
			log.push(`after:teardown:${current !== null}`);
			throw new Error('local afterAccept teardown fault');
		});
		await expect(root.unmountAsync()).rejects.toThrow('local afterAccept teardown fault');
		expect(container.host.children).toEqual([]);
		expect(current).toBe(null);
		expect(log).toEqual(['after:teardown:true', 'cleanup:2', 'ref:null']);
	});

	it('retries an accepted event update after a direct render awaiting acknowledgement', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const Scene = defineUniversalComponent(RENDERER, (props: { label: string }) => {
			const [count, setCount] = useState(0, 'count');
			return universalValue(plan, [
				universalProps([
					['set', 'label', props.label],
					['set', 'count', count],
					['set', 'onFire', () => setCount((value) => value + 1)],
				]),
			]);
		});

		await root.renderAsync(Scene, { label: 'initial' });
		const listener = loopback.listener('fire');
		const held = loopback.holdNext();
		const direct = root.renderAsync(Scene, { label: 'direct' });
		await held;
		const event = await loopback.sendEvent([{ listener, payload: undefined }]);
		expect(event.error).toBeUndefined();
		loopback.release();
		await direct;
		await root.flushTransport();

		expect(container.host.children[0].props).toMatchObject({ label: 'direct', count: 1 });
		expect(loopback.receivedBatches).toHaveLength(3);
		await root.unmountAsync();
	});

	it('keeps an already-enqueued event render across a synchronously started teardown', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const Scene = defineUniversalComponent(RENDERER, () => {
			const [count, setCount] = useState(0, 'count');
			return universalValue(plan, [
				universalProps([
					['set', 'count', count],
					['set', 'onFire', () => setCount((value) => value + 1)],
				]),
			]);
		});

		await root.renderAsync(Scene, undefined);
		const identity = loopback.acceptedIdentity();
		const listener = loopback.listener('fire');
		expect(
			root.dispatchTransportEvent({
				...identity,
				type: 'event',
				priority: 'discrete',
				deliveries: [{ listener, payload: undefined }],
			}),
		).toEqual([undefined]);

		const held = loopback.holdNext();
		loopback.rejectNext('remote synchronous teardown rollback');
		const teardown = root.unmountAsync();
		await held;
		loopback.release();
		await expect(teardown).rejects.toThrow('remote synchronous teardown rollback');
		await root.flushTransport();

		expect(container.host.children[0].props.count).toBe(1);
		await root.unmountAsync();
	});

	it('resumes an event update queued during a rejected teardown', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const Scene = defineUniversalComponent(RENDERER, () => {
			const [count, setCount] = useState(0, 'count');
			return universalValue(plan, [
				universalProps([
					['set', 'count', count],
					['set', 'onFire', () => setCount((value) => value + 1)],
				]),
			]);
		});

		await root.renderAsync(Scene, undefined);
		const listener = loopback.listener('fire');
		const held = loopback.holdNext();
		loopback.rejectNext('remote teardown rollback');
		const teardown = root.unmountAsync();
		await held;
		const event = await loopback.sendEvent([{ listener, payload: undefined }]);
		expect(event.error).toBeUndefined();
		let flushSettled = false;
		const flushing = root.flushTransport().then(() => {
			flushSettled = true;
		});
		await Promise.resolve();
		await Promise.resolve();
		expect(flushSettled).toBe(false);
		loopback.release();
		await expect(teardown).rejects.toThrow('remote teardown rollback');
		await flushing;
		expect(flushSettled).toBe(true);

		expect(container.host.children[0].props.count).toBe(1);
		expect(loopback.receivedBatches).toHaveLength(3);
		await root.unmountAsync();
	});

	it('resumes suspended replay state after a rejected teardown', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		let pending: Promise<string> | null = null;
		let resolve!: (value: string) => void;
		const Scene = defineUniversalComponent(RENDERER, () =>
			universalValue(plan, [
				universalProps([['set', 'value', pending === null ? 'ready' : use(pending)]]),
			]),
		);

		await root.renderAsync(Scene, undefined);
		pending = new Promise<string>((done) => {
			resolve = done;
		});
		const suspended = await root.renderAsync(Scene, undefined);
		expect(suspended.status).toBe('suspended');

		const held = loopback.holdNext();
		loopback.rejectNext('remote teardown preserved replay');
		const teardown = root.unmountAsync();
		await held;
		resolve('loaded');
		await Promise.resolve();
		await Promise.resolve();
		loopback.release();
		await expect(teardown).rejects.toThrow('remote teardown preserved replay');
		await root.flushTransport();

		expect(container.host.children[0].props.value).toBe('loaded');
		await root.unmountAsync();
	});

	it('reveals settled suspended content after a same-turn teardown rolls back', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		let pending: Promise<string> | null = null;
		let resolve!: (value: string) => void;
		const Scene = defineUniversalComponent(RENDERER, () =>
			universalValue(plan, [
				universalProps([['set', 'value', pending === null ? 'ready' : use(pending)]]),
			]),
		);

		await root.renderAsync(Scene, undefined);
		const loading = new Promise<string>((done) => {
			resolve = done;
		});
		pending = loading;
		const suspended = await root.renderAsync(Scene, undefined);
		expect(suspended.status).toBe('suspended');

		const held = loopback.holdNext();
		loopback.rejectNext('remote same-turn teardown preserved replay');
		// A downstream continuation may begin navigation teardown in the same turn
		// that Suspense data settles. Rolling that teardown back must retain the data.
		const teardown = loading.then(() => undefined).then(() => root.unmountAsync());
		resolve('loaded');
		await held;
		loopback.release();
		await expect(teardown).rejects.toThrow('remote same-turn teardown preserved replay');
		await root.flushTransport();

		expect(container.host.children[0].props.value).toBe('loaded');
		await root.unmountAsync();
	});

	// One host that shows a prop, a state update, a transition, and data it can suspend on.
	function updatableScene() {
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const actions = {} as { setCount(count: number): void; setTab(tab: string): void };
		const Scene = defineUniversalComponent(
			RENDERER,
			(props: { label: string; data?: Promise<string>; onLayout?: () => void }) => {
				const [count, setCount] = useState(0, 'count');
				const [tab, setTab] = useState('home', 'tab');
				actions.setCount = setCount;
				actions.setTab = (next) => startTransition(() => setTab(next));
				useLayoutEffect(() => props.onLayout?.(), [count], 'layout');
				return universalValue(plan, [
					universalProps([
						['set', 'label', props.label],
						['set', 'count', count],
						['set', 'tab', tab],
						['set', 'data', props.data === undefined ? 'none' : use(props.data)],
					]),
				]);
			},
		);
		return { Scene, actions };
	}

	async function updatableRoot() {
		const { container, loopback, root } = transportRoot();
		const { Scene, actions } = updatableScene();
		await root.renderAsync(Scene, { label: 'initial' });
		return { loopback, root, Scene, actions, shown: () => container.host.children[0].props };
	}

	it('keeps a queued transition when a render is refused during a commit', async () => {
		const { loopback, root, Scene, actions, shown } = await updatableRoot();
		const held = loopback.holdNext();
		actions.setCount(1);
		await held;
		actions.setTab('settings');
		await Promise.resolve();

		await expect(root.renderAsync(Scene, { label: 'refused' })).rejects.toThrow(
			'awaiting transport acknowledgement',
		);
		loopback.release();
		await root.flushTransport();

		expect(shown()).toMatchObject({ label: 'initial', count: 1, tab: 'settings' });
		await root.unmountAsync();
	});

	it('keeps a queued transition when a render is refused in a layout effect', async () => {
		const { root, Scene, actions, shown } = await updatableRoot();
		let refused!: Promise<unknown>;
		const onLayout = () => {
			refused = expect(root.renderAsync(Scene, { label: 'refused' })).rejects.toThrow(
				'cannot be aborted after its host batch committed',
			);
		};
		await root.renderAsync(Scene, { label: 'initial', onLayout });
		actions.setTab('settings');
		root.eventScope('discrete', () => actions.setCount(1));
		await root.flushTransport();
		await refused;
		await root.flushTransport();

		expect(shown()).toMatchObject({ label: 'initial', count: 1, tab: 'settings' });
		await root.unmountAsync();
	});

	it('flushes synchronously during a teardown and keeps the update if it is rejected', async () => {
		const { loopback, root, actions, shown } = await updatableRoot();
		const held = loopback.holdNext();
		loopback.rejectNext('remote teardown rollback');
		const teardown = root.unmountAsync();
		await held;

		flushUniversalSync(() => actions.setCount(1));
		expect(shown()).toMatchObject({ count: 0 });
		loopback.release();
		await expect(teardown).rejects.toThrow('remote teardown rollback');
		await root.flushTransport();

		expect(shown()).toMatchObject({ count: 1 });
		await root.unmountAsync();
	});

	it('keeps a queued transition when a render is refused during a rejected teardown', async () => {
		const { loopback, root, Scene, actions, shown } = await updatableRoot();
		actions.setTab('settings');
		await Promise.resolve();
		loopback.rejectNext('remote teardown rollback');
		const teardown = root.unmountAsync();

		await expect(root.renderAsync(Scene, { label: 'refused' })).rejects.toThrow(
			'Cannot render an unmounted universal root.',
		);
		await expect(teardown).rejects.toThrow('remote teardown rollback');
		await root.flushTransport();

		expect(shown()).toMatchObject({ label: 'initial', tab: 'settings' });
		await root.unmountAsync();
	});

	it('keeps a suspended render when a render is refused during a rejected teardown', async () => {
		const { loopback, root, Scene, shown } = await updatableRoot();
		let resolve!: (value: string) => void;
		const data = new Promise<string>((done) => {
			resolve = done;
		});
		expect((await root.renderAsync(Scene, { label: 'loading', data })).status).toBe('suspended');
		loopback.rejectNext('remote teardown rollback');
		const teardown = root.unmountAsync();

		await expect(root.renderAsync(Scene, { label: 'refused' })).rejects.toThrow(
			'Cannot render an unmounted universal root.',
		);
		await expect(teardown).rejects.toThrow('remote teardown rollback');
		resolve('loaded');
		await data;
		await root.flushTransport();

		expect(shown()).toMatchObject({ label: 'loading', data: 'loaded' });
		await root.unmountAsync();
	});

	it.each(['teardown', 'render'])(
		'renders a waiting update when a %s follows a rejected teardown at once',
		async (next) => {
			const { loopback, root, Scene, actions, shown } = await updatableRoot();
			const unmount = async () => {
				loopback.rejectNext('remote teardown rollback');
				await root.unmountAsync();
			};
			actions.setCount(1);
			await Promise.resolve();
			await unmount().catch(async () => {
				if (next === 'render') await root.renderAsync(Scene, { label: 'next' });
				else await expect(unmount()).rejects.toThrow('remote teardown rollback');
			});
			await root.flushTransport();

			expect(shown()).toMatchObject({ label: next === 'render' ? 'next' : 'initial', count: 1 });
			await root.unmountAsync();
		},
	);

	describe.each(['a state update', 'loaded data'])('when a host rejects %s at once', (work) => {
		// The host answers in the same turn. `next` runs as soon as the root is free again.
		// A teardown waits for `answer` before the host rejects it.
		async function rejectedWork(next: 'render' | 'teardown', answer?: Promise<void>) {
			const container = createObjectContainer(RENDERER);
			const driver = createObjectDriver(RENDERER);
			let rejections = 0;
			let afterRejection: (() => void) | null = null;
			const transport: UniversalAsyncCommitTransport<ObjectHostContainer> = {
				mode: 'async',
				prepareBatch(host, batch, identity) {
					const prepared = driver.prepareBatch(host, batch, { invokeLocalCallback() {} });
					return {
						async apply(acknowledge) {
							if (rejections > 0) {
								if (--rejections === 0) await answer;
								throw new Error('remote rollback');
							}
							prepared.apply();
							acknowledge({ ...identity, type: 'ack' });
						},
						abort() {
							prepared.abort();
							if (afterRejection !== null) queueMicrotask(afterRejection);
							afterRejection = null;
						},
					};
				},
			};
			const root = createUniversalRoot(
				container,
				{ ...driver, capabilities: { ...driver.capabilities, localHostCallbacks: false } },
				{ transport },
			);
			const { Scene, actions } = updatableScene();
			await root.renderAsync(Scene, { label: 'initial' });
			const data = work === 'loaded data' ? Promise.resolve('loaded') : undefined;
			if (data !== undefined) await root.renderAsync(Scene, { label: 'initial', data });

			let following!: Promise<unknown>;
			rejections = next === 'render' ? 1 : 2;
			afterRejection = () => {
				following =
					next === 'render' ? root.renderAsync(Scene, { label: 'newer' }) : root.unmountAsync();
				following.catch(() => {});
			};
			if (data === undefined) actions.setCount(1);
			const flushed = expect(root.flushTransport()).rejects.toThrow('remote rollback');
			await (answer === undefined ? flushed : new Promise((done) => setTimeout(done)));
			return { root, following, shown: () => container.children[0].props };
		}

		it('keeps the props of a newer render', async () => {
			const { root, following, shown } = await rejectedWork('render');
			await following;
			await root.flushTransport();

			expect(shown()).toMatchObject({ label: 'newer' });
			await root.unmountAsync();
		});

		it('lets another root flush while a teardown waits', async () => {
			let reject!: () => void;
			const answer = new Promise<void>((done) => {
				reject = done;
			});
			const { root, following, shown } = await rejectedWork('teardown', answer);
			const container = createObjectContainer(RENDERER);
			const other = createUniversalRoot(container, createObjectDriver(RENDERER));
			const { Scene, actions } = updatableScene();
			other.render(Scene, { label: 'other' });

			flushUniversalSync(() => actions.setCount(1));
			expect(container.children[0].props).toMatchObject({ count: 1 });
			reject();
			await expect(following).rejects.toThrow('remote rollback');
			await root.flushTransport().catch(() => {});

			expect(shown()).toMatchObject(work === 'loaded data' ? { data: 'loaded' } : { count: 1 });
			other.unmount();
			await root.unmountAsync();
		});

		it('renders it after a teardown that is rejected too', async () => {
			const { root, following, shown } = await rejectedWork('teardown');
			await expect(following).rejects.toThrow('remote rollback');
			await root.flushTransport();

			expect(shown()).toMatchObject(work === 'loaded data' ? { data: 'loaded' } : { count: 1 });
			await root.unmountAsync();
		});
	});

	it('returns the in-flight teardown promise after acknowledgement until completion', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node' });
		const Scene = defineUniversalComponent(RENDERER, () => universalValue(plan));
		await root.renderAsync(Scene, undefined);

		loopback.faultNext('late teardown completion fault');
		const acknowledged = loopback.holdCompletion();
		const first = root.unmountAsync();
		await acknowledged;
		expect(container.host.children).toEqual([]);
		const second = root.unmountAsync();
		expect(second).toBe(first);

		loopback.releaseCompletion();
		await expect(first).rejects.toThrow('late teardown completion fault');
		await expect(second).rejects.toThrow('late teardown completion fault');
	});

	it('enforces serializable props even without a renderer codec', async () => {
		const { loopback, root } = transportRoot(false);
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const Scene = defineUniversalComponent(RENDERER, (props: { callback: unknown }) =>
			universalValue(plan, [universalProps([['set', 'callback', props.callback]])]),
		);

		await expect(root.renderAsync(Scene, { callback: () => {} })).rejects.toThrow(
			/Unsupported serializable host value/,
		);
		expect(loopback.sentBatches).toEqual([]);
		await root.unmountAsync();
	});

	it('keeps codec context snapshots and borrowed resource handles scoped to their root', async () => {
		const contexts: UniversalHostPropCodecContext<TransportContainer>[] = [];
		const codec: UniversalHostPropCodec<TransportContainer> = {
			encode(context) {
				contexts.push(context);
				if (context.name === 'resource') {
					const value = context.value as { id: string } | UniversalResourceHandle;
					return {
						kind: 'resource',
						handle: '$$kind' in value ? value : context.createResourceHandle(value.id),
					};
				}
				return { kind: 'value', value: context.value as UniversalSerializableValue };
			},
		};
		const driver = {
			...createTransportDriver(false),
			props: undefined as UniversalHostPropCodec<TransportContainer> | undefined,
		};
		const { container, root } = transportRoot(false, driver);
		// Drivers may make a codec available after constructing their root.
		driver.props = codec;
		const plan = universalPlan(RENDERER, {
			kind: 'host',
			type: 'card',
			propsSlot: 0,
			children: [{ kind: 'host', type: 'badge', propsSlot: 1 }],
		});
		const Scene = defineUniversalComponent(
			RENDERER,
			(props: {
				resource: { id: string } | UniversalResourceHandle;
				badge: { id: string };
				label: string;
			}) =>
				universalValue(plan, [
					universalProps([
						['set', 'resource', props.resource],
						['set', 'label', props.label],
					]),
					universalProps([['set', 'resource', props.badge]]),
				]),
		);
		const firstResource = { id: 'texture-1' };
		await root.renderAsync(Scene, {
			resource: firstResource,
			badge: { id: 'badge-1' },
			label: 'first',
		});
		const initialContexts = contexts.slice();
		expect(new Set(initialContexts.map((context) => context.createResourceHandle)).size).toBe(1);
		const cardResource = initialContexts.find(
			(context) => context.hostType === 'card' && context.name === 'resource',
		)!;
		const cardLabel = initialContexts.find(
			(context) => context.hostType === 'card' && context.name === 'label',
		)!;
		const badgeResource = initialContexts.find(
			(context) => context.hostType === 'badge' && context.name === 'resource',
		)!;
		expect(cardResource.value).toBe(firstResource);
		expect(cardLabel.value).toBe('first');
		expect(badgeResource.value).toEqual({ id: 'badge-1' });

		const createLaterHandle = cardResource.createResourceHandle;
		const laterHandle = createLaterHandle('texture-later');
		await root.renderAsync(Scene, {
			resource: laterHandle,
			badge: { id: 'badge-2' },
			label: 'second',
		});
		const updatedContexts = contexts.slice(initialContexts.length);
		for (const context of updatedContexts) {
			expect(context.createResourceHandle).toBe(createLaterHandle);
		}
		expect(updatedContexts).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ hostType: 'card', name: 'resource', value: laterHandle }),
				expect.objectContaining({ hostType: 'card', name: 'label', value: 'second' }),
				expect.objectContaining({
					hostType: 'badge',
					name: 'resource',
					value: { id: 'badge-2' },
				}),
			]),
		);
		expect(cardResource.value).toBe(firstResource);
		expect(cardLabel.value).toBe('first');
		expect(badgeResource.value).toEqual({ id: 'badge-1' });
		expect(container.host.children[0].props.resource).toMatchObject({
			id: 'texture-later',
		});

		const other = transportRoot(false, driver);
		await expect(
			other.root.renderAsync(Scene, {
				resource: laterHandle,
				badge: { id: 'foreign-badge' },
				label: 'foreign',
			}),
		).rejects.toThrow(/does not belong to renderer .* and this root/);
		expect(other.container.host.children).toEqual([]);
		expect(other.loopback.sentBatches).toEqual([]);
		await other.root.renderAsync(Scene, {
			resource: { id: 'own-texture' },
			badge: { id: 'own-badge' },
			label: 'recovered',
		});
		expect(other.container.host.children[0].props.resource).toMatchObject({
			id: 'own-texture',
		});
		expect(contexts.at(-1)!.createResourceHandle).not.toBe(createLaterHandle);
		await root.unmountAsync();
		await other.root.unmountAsync();
	});

	it.each([false, true])(
		'transports ordinary values with shared nesting and rejects cycles (codec: %s)',
		async (withCodec) => {
			const { container, root } = transportRoot(withCodec);
			const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
			const Scene = defineUniversalComponent(RENDERER, (props: { payload: unknown }) =>
				universalValue(plan, [
					universalProps([
						['set', 'empty', null],
						['set', 'missing', undefined],
						['set', 'label', 'ready'],
						['set', 'count', 42],
						['set', 'large', 17n],
						['set', 'enabled', true],
						['set', 'disabled', false],
						['set', 'payload', props.payload],
					]),
				]),
			);
			const shared = { label: 'shared', values: [1, null] };
			const payload = {
				first: shared,
				repeated: [shared, shared.values],
				nested: { value: shared },
			};
			await root.renderAsync(Scene, { payload });
			shared.label = 'changed';
			shared.values[0] = 99;

			const expectedPayload = {
				first: { label: 'shared', values: [1, null] },
				repeated: [{ label: 'shared', values: [1, null] }, [1, null]],
				nested: { value: { label: 'shared', values: [1, null] } },
			};
			expect(container.host.children[0].props).toEqual({
				empty: null,
				missing: undefined,
				label: 'ready',
				count: 42,
				large: 17n,
				enabled: true,
				disabled: false,
				payload: expectedPayload,
			});
			expect(container.host.children[0].props.payload).not.toBe(payload);

			const cycle: Record<string, unknown> = {};
			cycle.self = cycle;
			await expect(root.renderAsync(Scene, { payload: cycle })).rejects.toThrow(
				'Serializable host values cannot contain cycles.',
			);
			expect(container.host.children[0].props.payload).toEqual(expectedPayload);
			await root.unmountAsync();
		},
	);

	it('clones plain object props built in another realm across the wire', async () => {
		// A transported renderer can be handed values whose Object.prototype
		// belongs to another realm (an engine main thread hosted in an iframe, an
		// Electron process split, node:vm). Wire encoding must classify plain
		// objects structurally, not by this realm's prototype identity, while
		// still rejecting class instances from any realm.
		const vm = await import('node:vm');
		const foreign = vm.runInNewContext(
			`({ style: { color: 'red' }, tags: ['row', 'danger'] })`,
		) as { style: object; tags: readonly string[] };
		expect(Object.getPrototypeOf(foreign)).not.toBe(Object.prototype);

		const { container, loopback, root } = transportRoot(false);
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const Scene = defineUniversalComponent(RENDERER, (props: { payload: unknown }) =>
			universalValue(plan, [universalProps([['set', 'payload', props.payload]])]),
		);

		await root.renderAsync(Scene, { payload: foreign });
		const [node] = container.host.children;
		expect(node?.props.payload).toEqual({ style: { color: 'red' }, tags: ['row', 'danger'] });
		expect(loopback.sentBatches.length).toBeGreaterThan(0);

		const foreignInstance = vm.runInNewContext(
			`(() => { class Payload { constructor() { this.value = 1; } } return new Payload(); })()`,
		);
		await expect(root.renderAsync(Scene, { payload: foreignInstance })).rejects.toThrow(
			/Serializable host values require plain objects/,
		);
		await root.unmountAsync();
	});

	it('emits update and event commands only for hosts whose wire value changed', async () => {
		// Every render rebuilds the class arrays and handler closures from
		// scratch, as compiled output does. The wire cost of a commit must scale
		// with the values that changed, not with the number of hosts rendered:
		// re-encoding a structurally identical prop or re-creating an equivalent
		// closure is not a change a transported host can observe.
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, {
			kind: 'host',
			type: 'scene',
			children: [
				{ kind: 'host', type: 'row', propsSlot: 0 },
				{ kind: 'host', type: 'row', propsSlot: 1 },
				{ kind: 'host', type: 'row', propsSlot: 2 },
			],
		});
		const Scene = defineUniversalComponent(RENDERER, (props: { selected: number }) =>
			universalValue(plan, [
				universalProps([
					['set', 'class', ['row', props.selected === 0 && 'danger']],
					['set', 'onFire', () => props.selected],
				]),
				universalProps([
					['set', 'class', ['row', props.selected === 1 && 'danger']],
					['set', 'onFire', () => props.selected],
				]),
				universalProps([
					['set', 'class', ['row', props.selected === 2 && 'danger']],
					['set', 'onFire', () => props.selected],
				]),
			]),
		);

		await root.renderAsync(Scene, { selected: 0 });
		const mounted = loopback.receivedBatches.length;

		await root.renderAsync(Scene, { selected: 1 });
		const changed = loopback.receivedBatches.slice(mounted).flatMap((batch) => batch.commands);
		// Exactly the two rows whose class value moved; no event re-binds for the
		// three re-created (but equivalent) handler closures.
		expect(changed.filter((command) => command.op === 'update')).toHaveLength(2);
		expect(changed.filter((command) => command.op === 'event')).toHaveLength(0);
		expect(container.host.children[0].children.map((child) => child.props.class)).toEqual([
			['row', false],
			['row', 'danger'],
			['row', false],
		]);

		// A render whose output is value-identical crosses no host mutations.
		const before = loopback.receivedBatches.length;
		await root.renderAsync(Scene, { selected: 1 });
		const unchanged = loopback.receivedBatches.slice(before).flatMap((batch) => batch.commands);
		expect(
			unchanged.filter(
				(command) => command.op === 'update' || command.op === 'event' || command.op === 'recreate',
			),
		).toHaveLength(0);
		await root.unmountAsync();
	});

	it('coalesces renders scheduled while a commit awaits acknowledgement into the latest state', async () => {
		// One commit is in flight at a time; state updates arriving while the
		// host is busy fold into a single follow-up commit that carries only the
		// latest state. Intermediate states are droppable and must never cross
		// the wire. This backpressure coalescing is what keeps a storm of ticks
		// from queueing a commit per tick behind a slow host, and it is
		// load-bearing for storm throughput — pinned here as an explicit
		// contract rather than an accident of acknowledgement timing.
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const Scene = defineUniversalComponent(RENDERER, () => {
			const [count, setCount] = useState(0, 'count');
			return universalValue(plan, [
				universalProps([
					['set', 'count', count],
					['set', 'onFire', (value: number) => setCount(value)],
				]),
			]);
		});

		await root.renderAsync(Scene, undefined);
		const identity = loopback.acceptedIdentity();
		const listener = loopback.listener('fire');
		const tick = (value: number) =>
			root.dispatchTransportEvent({
				...identity,
				type: 'event',
				priority: 'discrete',
				deliveries: [{ listener, payload: value }],
			});

		const held = loopback.holdNext();
		tick(1);
		await held;
		// Two more ticks land while the count:1 commit is unacknowledged.
		tick(2);
		tick(3);
		loopback.release();
		await root.flushTransport();

		expect(container.host.children[0].props.count).toBe(3);
		const counts = loopback.receivedBatches.flatMap((batch) =>
			batch.commands.flatMap((command) =>
				(command.op === 'create' || command.op === 'update') &&
				typeof command.props.count === 'number'
					? [command.props.count]
					: [],
			),
		);
		// Mount, the in-flight commit, and one coalesced commit with the final
		// state. Count 2 is an intermediate: it never crosses.
		expect(counts).toEqual([0, 1, 3]);
		await root.unmountAsync();
	});

	it('rejects the local host callback capability on async transports', () => {
		const container: TransportContainer = {
			renderer: RENDERER,
			host: createObjectContainer(RENDERER),
			publicInstances: new Map(),
		};
		const loopback = createLoopback(container);
		const driver = createTransportDriver();
		expect(() =>
			createUniversalRoot(
				container,
				{
					...driver,
					capabilities: { ...driver.capabilities, localHostCallbacks: true },
				},
				{ transport: loopback.transport },
			),
		).toThrow('Universal async transports do not support the local host callback capability.');
	});

	it('keeps the accepted tree on pre-ack rejection and publishes post-ack faults', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const log: string[] = [];
		let current: PublicHandle | null = null;
		const ref = (value: PublicHandle | null) => {
			current = value;
		};
		const Scene = defineUniversalComponent(RENDERER, (props: { value: number }) => {
			useLayoutEffect(
				() => {
					log.push(`layout:${props.value}`);
				},
				[props.value],
				'layout',
			);
			return universalValue(plan, [
				universalProps([
					['set', 'value', props.value],
					['set', 'onFire', () => log.push(`event:${props.value}`)],
					['set', 'onUpdate', () => log.push(`lifecycle:${props.value}`)],
					['set', 'ref', ref],
				]),
			]);
		});

		await root.renderAsync(Scene, { value: 1 });
		const accepted = current;
		log.length = 0;
		loopback.rejectNext('remote validation rejected value 2');
		await expect(root.renderAsync(Scene, { value: 2 })).rejects.toThrow(
			'remote validation rejected value 2',
		);
		expect(container.host.children[0].props.value).toBe(1);
		expect(current).toBe(accepted);
		expect(log).toEqual([]);
		const oldEvent = await loopback.sendEvent([
			{ listener: loopback.listener('fire'), payload: 'old' },
		]);
		expect(oldEvent.error).toBeUndefined();
		expect(log).toEqual(['event:1']);

		log.length = 0;
		loopback.faultNext('remote fault after acknowledgement');
		await expect(root.renderAsync(Scene, { value: 2 })).rejects.toThrow(
			'remote fault after acknowledgement',
		);
		expect(container.host.children[0].props.value).toBe(2);
		expect(current).toBe(accepted);
		expect((current as PublicHandle | null)?.props.value).toBe(2);
		expect(log).toEqual(['lifecycle:2', 'layout:2']);

		// The listener ID is announced once and stays stable across re-renders;
		// dispatching through it must still reach the newest render's closure.
		const currentEvent = await loopback.sendEvent([
			{ listener: loopback.listener('fire'), payload: 'new' },
		]);
		expect(currentEvent.error).toBeUndefined();
		expect(log.at(-1)).toBe('event:2');
		await root.renderAsync(Scene, { value: 3 });
		expect(container.host.children[0].props.value).toBe(3);
		await root.unmountAsync();
	});

	it('rolls back rejected teardown and keeps listeners and refs live until acknowledgement', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const log: string[] = [];
		let current: PublicHandle | null = null;
		const Scene = defineUniversalComponent(RENDERER, () => {
			useLayoutEffect(() => () => log.push('layout:cleanup'), [], 'layout');
			return universalValue(plan, [
				universalProps([
					['set', 'onFire', () => log.push('event')],
					[
						'set',
						'ref',
						(value: PublicHandle | null) => {
							current = value;
							if (value === null) log.push('ref:null');
						},
					],
				]),
			]);
		});
		await root.renderAsync(Scene, undefined);
		const identity = loopback.acceptedIdentity();
		const listener = loopback.listener('fire');

		loopback.rejectNext('remote teardown rejected before acknowledgement');
		await expect(root.unmountAsync()).rejects.toThrow(
			'remote teardown rejected before acknowledgement',
		);
		expect(container.host.children).toHaveLength(1);
		expect(current).not.toBe(null);
		expect(log).toEqual([]);
		const eventAfterRejection = await loopback.sendEvent([{ listener, payload: undefined }]);
		expect(eventAfterRejection.error).toBeUndefined();
		expect(eventAfterRejection.results).toEqual([1]);
		expect(log).toEqual(['event']);
		log.length = 0;

		const held = loopback.holdNext();
		loopback.faultNext('remote teardown fault after acknowledgement');
		const unmounted = root.unmountAsync();
		await held;
		expect(container.host.children).toHaveLength(1);
		expect(current).not.toBe(null);
		expect(
			root.dispatchTransportEvent({
				...identity,
				type: 'event',
				priority: 'discrete',
				deliveries: [{ listener, payload: undefined }],
			}),
		).toEqual([1]);
		expect(log).toEqual(['event']);

		loopback.release();
		await expect(unmounted).rejects.toThrow('remote teardown fault after acknowledgement');
		expect(container.host.children).toEqual([]);
		expect(current).toBe(null);
		expect(log).toEqual(['event', 'layout:cleanup', 'ref:null']);
		expect(() =>
			root.dispatchTransportEvent({
				...identity,
				type: 'event',
				priority: 'discrete',
				deliveries: [{ listener, payload: undefined }],
			}),
		).toThrow(/unmounted universal root/);
	});

	it('rejects a late teardown acknowledgement after transport rejection', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const Scene = defineUniversalComponent(RENDERER, (props: { value: string }) =>
			universalValue(plan, [universalProps([['set', 'value', props.value]])]),
		);

		await root.renderAsync(Scene, { value: 'accepted' });
		loopback.captureNextAcknowledgement();
		loopback.rejectNext('remote rejected teardown before acknowledgement');
		await expect(root.unmountAsync()).rejects.toThrow(
			'remote rejected teardown before acknowledgement',
		);

		expect(() => loopback.invokeCapturedAcknowledgement()).toThrow(/stale or duplicate/);
		await root.renderAsync(Scene, { value: 'still live' });
		expect(container.host.children[0].props.value).toBe('still live');
		await root.unmountAsync();
	});

	it('rejects a late teardown acknowledgement after completion without acknowledgement', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const Scene = defineUniversalComponent(RENDERER, (props: { value: string }) =>
			universalValue(plan, [universalProps([['set', 'value', props.value]])]),
		);

		await root.renderAsync(Scene, { value: 'accepted' });
		loopback.captureNextAcknowledgement();
		loopback.completeNextWithoutAcknowledgement();
		await expect(root.unmountAsync()).rejects.toThrow(
			/completed teardown batch.*without acknowledgement/,
		);

		expect(() => loopback.invokeCapturedAcknowledgement()).toThrow(/stale or duplicate/);
		await root.renderAsync(Scene, { value: 'still live' });
		expect(container.host.children[0].props.value).toBe('still live');
		await root.unmountAsync();
	});

	it('delivers one native message in one scope and emits one follow-up batch', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, {
			kind: 'host',
			type: 'scene',
			bindings: [['count', 2]],
			children: [
				{ kind: 'host', type: 'target', propsSlot: 0 },
				{ kind: 'host', type: 'ancestor', propsSlot: 1 },
			],
		});
		const log: string[] = [];
		const Scene = defineUniversalComponent(RENDERER, () => {
			const [count, setCount] = useState(0, 'count');
			return universalValue(plan, [
				universalProps([
					[
						'set',
						'onFire',
						() => {
							log.push(`target:${count}`);
							setCount((value) => value + 1);
						},
					],
				]),
				universalProps([['set', 'onFire', () => log.push(`ancestor:${count}`)]]),
				count,
			]);
		});
		await root.renderAsync(Scene, undefined);
		const before = loopback.sentBatches.length;
		const event = await loopback.sendEvent([
			{ listener: loopback.listener('fire', 0), payload: 'target' },
			{ listener: loopback.listener('fire', 1), payload: 'ancestor' },
		]);
		expect(event.error).toBeUndefined();
		expect(log).toEqual(['target:0', 'ancestor:0']);
		await root.flushTransport();
		expect(loopback.sentBatches).toHaveLength(before + 1);
		expect(container.host.children[0].props.count).toBe(1);
		await root.unmountAsync();
	});

	it('validates every transported delivery before invoking the accepted listener table', async () => {
		const { loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const log: string[] = [];
		const Scene = defineUniversalComponent(RENDERER, () =>
			universalValue(plan, [universalProps([['set', 'onFire', () => log.push('event')]])]),
		);
		await root.renderAsync(Scene, undefined);
		const listener = loopback.listener('fire');

		const missing = await loopback.sendEvent([
			{ listener, payload: 'valid' },
			{ listener: Number.MAX_SAFE_INTEGER, payload: 'missing' },
		]);
		expect(missing.error?.message).toMatch(/unknown or inactive universal event listener/i);
		expect(log).toEqual([]);

		const mismatchedPriority = await loopback.sendEvent(
			[{ listener, payload: 'wrong-priority' }],
			'default',
		);
		expect(mismatchedPriority.error?.message).toMatch(/priority/i);
		expect(log).toEqual([]);
		await root.unmountAsync();
	});

	it('continues transported propagation after callback faults and flushes the scope once', async () => {
		const { container, loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, {
			kind: 'host',
			type: 'scene',
			bindings: [['count', 3]],
			children: [
				{ kind: 'host', type: 'first', propsSlot: 0 },
				{ kind: 'host', type: 'second', propsSlot: 1 },
				{ kind: 'host', type: 'third', propsSlot: 2 },
			],
		});
		const firstError = new Error('first propagation callback failed');
		const secondError = new Error('second propagation callback failed');
		const log: string[] = [];
		const Scene = defineUniversalComponent(RENDERER, () => {
			const [count, setCount] = useState(0, 'count');
			const update = (label: string, error?: Error) => {
				log.push(`${label}:${count}`);
				setCount((value) => value + 1);
				if (error !== undefined) throw error;
			};
			return universalValue(plan, [
				universalProps([['set', 'onFire', () => update('first', firstError)]]),
				universalProps([['set', 'onFire', () => update('second', secondError)]]),
				universalProps([['set', 'onFire', () => update('third')]]),
				count,
			]);
		});
		await root.renderAsync(Scene, undefined);
		const before = loopback.sentBatches.length;

		const multiple = await loopback.sendEvent([
			{ listener: loopback.listener('fire', 0), payload: undefined },
			{ listener: loopback.listener('fire', 1), payload: undefined },
			{ listener: loopback.listener('fire', 2), payload: undefined },
		]);
		expect(multiple.error).toBeInstanceOf(AggregateError);
		expect((multiple.error as AggregateError).errors).toEqual([firstError, secondError]);
		expect(log).toEqual(['first:0', 'second:0', 'third:0']);
		await root.flushTransport();
		expect(loopback.sentBatches).toHaveLength(before + 1);
		expect(container.host.children[0].props.count).toBe(3);

		const single = await loopback.sendEvent([
			{ listener: loopback.listener('fire', 0), payload: undefined },
		]);
		expect(single.error).toBe(firstError);
		await root.flushTransport();
		expect(container.host.children[0].props.count).toBe(4);
		await root.unmountAsync();
	});

	it('rejects stale and foreign event messages while allowing batch-version gaps', async () => {
		const { loopback, root } = transportRoot();
		const plan = universalPlan(RENDERER, { kind: 'host', type: 'node', propsSlot: 0 });
		const log: string[] = [];
		const Scene = defineUniversalComponent(RENDERER, (props: { value: number }) =>
			universalValue(plan, [
				universalProps([
					['set', 'value', props.value],
					['set', 'onFire', () => log.push(`event:${props.value}`)],
				]),
			]),
		);
		await root.renderAsync(Scene, { value: 1 });
		const firstIdentity = loopback.acceptedIdentity();
		const firstListener = loopback.listener('fire');

		const abandoned = root.prepare(Scene, { value: 2 });
		expect(abandoned.status).toBe('prepared');
		abandoned.abort();
		await root.renderAsync(Scene, { value: 3 });
		expect(loopback.sentBatches.map((batch) => batch.version)).toEqual([1, 3]);

		const stale = await loopback.sendEvent(
			[{ listener: firstListener, payload: undefined }],
			'discrete',
			{ version: firstIdentity.version },
		);
		expect(stale.error?.message).toMatch(/version 1 does not match batch 3/);
		const foreign = await loopback.sendEvent(
			[{ listener: firstListener, payload: undefined }],
			'discrete',
			{ root: firstIdentity.root + 1 },
		);
		expect(foreign.error?.message).toMatch(/stale or foreign root/);
		const protocol = await loopback.sendEvent(
			[{ listener: firstListener, payload: undefined }],
			'discrete',
			{ protocol: 999 as typeof UNIVERSAL_TRANSPORT_PROTOCOL_VERSION },
		);
		expect(protocol.error?.message).toMatch(/uses protocol 999/);
		expect(log).toEqual([]);
		await root.unmountAsync();
	});
});

describe('transported retained component subtrees', () => {
	interface SceneRow {
		readonly id: number;
		readonly label: string;
	}

	interface SceneCommand {
		readonly select?: number;
		readonly theme?: string;
		readonly rotate?: boolean;
		readonly relabel?: number;
	}

	const itemPlan = universalPlan(RENDERER, { kind: 'host', type: 'item', propsSlot: 0 });
	const Theme = createContext('plain');

	function createScene() {
		const { container, loopback, root } = transportRoot();
		const rendered: number[] = [];
		const effects: string[] = [];
		let command!: (payload: SceneCommand) => void;
		const onCommand = (payload: unknown) => command(payload as SceneCommand);
		const Item = defineUniversalComponent(
			RENDERER,
			(props: { row: SceneRow; selected: boolean; onCommand: (payload: unknown) => void }) => {
				const theme = useContext(Theme);
				rendered.push(props.row.id);
				useEffect(
					() => {
						effects.push(`mount:${props.row.id}`);
						return () => effects.push(`cleanup:${props.row.id}`);
					},
					[],
					'mounted',
				);
				return universalValue(itemPlan, [
					universalProps([
						['set', 'label', props.row.label],
						['set', 'theme', theme],
						['set', 'selected', props.selected],
						['set', 'onPoke', props.onCommand],
					]),
				]);
			},
		);
		const Scene = defineUniversalComponent(RENDERER, () => {
			const [rows, setRows] = useState<readonly SceneRow[]>(
				[
					{ id: 1, label: 'a' },
					{ id: 2, label: 'b' },
					{ id: 3, label: 'c' },
				],
				'rows',
			);
			const [selected, setSelected] = useState(0, 'selected');
			const [theme, setTheme] = useState('plain', 'theme');
			command = (payload) => {
				if (payload.select !== undefined) setSelected(payload.select);
				if (payload.theme !== undefined) setTheme(payload.theme);
				if (payload.rotate === true) {
					setRows((previous) => [previous[2]!, previous[0]!, previous[1]!]);
				}
				if (payload.relabel !== undefined) {
					setRows((previous) =>
						previous.map((row) =>
							row.id === payload.relabel ? { id: row.id, label: `${row.label}!` } : row,
						),
					);
				}
			};
			return universalContext(Theme, theme, () =>
				universalFor(
					rows,
					(row) => row.id,
					(row) =>
						universalComponent(
							RENDERER,
							Item,
							universalProps([
								['set', 'row', row],
								['set', 'selected', selected === row.id],
								['set', 'onCommand', onCommand],
							]),
						),
				),
			);
		});
		const items = () => container.host.children;
		const poke = async (occurrence: number, payload: SceneCommand) => {
			const outcome = await loopback.sendEvent([
				{ listener: loopback.listener('poke', occurrence), payload },
			]);
			expect(outcome.error).toBeUndefined();
			await root.flushTransport();
		};
		return { root, Scene, rendered, effects, items, poke };
	}

	it('retains unchanged keyed children and their listeners across acknowledged updates', async () => {
		const { root, Scene, rendered, effects, items, poke } = createScene();
		await root.renderAsync(Scene, undefined);
		await root.flushTransport();
		const [first, second, third] = [...items()];
		expect(items().map((item) => item.props.label)).toEqual(['a', 'b', 'c']);

		rendered.length = 0;
		await poke(0, { select: 2 });
		expect(rendered).toContain(2);
		expect(rendered).not.toContain(1);
		expect(rendered).not.toContain(3);
		expect(items()).toEqual([first, second, third]);
		expect(items().map((item) => item.props.selected)).toEqual([false, true, false]);

		// A listener announced before a retained commit must still dispatch after
		// that commit advances the acknowledged root version.
		rendered.length = 0;
		await poke(2, { select: 3 });
		expect(rendered).toContain(2);
		expect(rendered).toContain(3);
		expect(rendered).not.toContain(1);
		expect(items().map((item) => item.props.selected)).toEqual([false, false, true]);

		rendered.length = 0;
		await poke(0, { relabel: 1 });
		expect(rendered).toContain(1);
		expect(rendered).not.toContain(2);
		expect(rendered).not.toContain(3);
		expect(items()[0]).toBe(first);
		expect(items().map((item) => item.props.label)).toEqual(['a!', 'b', 'c']);
		expect(effects).toEqual(['mount:1', 'mount:2', 'mount:3']);

		await root.unmountAsync();
		expect(effects.slice(3).toSorted()).toEqual(['cleanup:1', 'cleanup:2', 'cleanup:3']);
	});

	it('invalidates retained children when their consumed context changes', async () => {
		const { root, Scene, rendered, items, poke } = createScene();
		await root.renderAsync(Scene, undefined);
		await root.flushTransport();
		expect(items().map((item) => item.props.theme)).toEqual(['plain', 'plain', 'plain']);

		rendered.length = 0;
		await poke(0, { theme: 'dark' });
		expect(rendered).toEqual(expect.arrayContaining([1, 2, 3]));
		expect(items().map((item) => item.props.theme)).toEqual(['dark', 'dark', 'dark']);

		rendered.length = 0;
		await poke(0, { select: 2 });
		expect(rendered).toContain(2);
		expect(rendered).not.toContain(1);
		expect(rendered).not.toContain(3);
		expect(items().map((item) => item.props.theme)).toEqual(['dark', 'dark', 'dark']);
		await root.unmountAsync();
	});

	it('reorders retained keyed children without changing their hosts, effects, or listeners', async () => {
		const { root, Scene, rendered, effects, items, poke } = createScene();
		await root.renderAsync(Scene, undefined);
		await root.flushTransport();
		const [first, second, third] = [...items()];

		rendered.length = 0;
		await poke(0, { rotate: true });
		expect(rendered).not.toContain(1);
		expect(rendered).not.toContain(2);
		expect(rendered).not.toContain(3);
		expect(items()).toEqual([third, first, second]);
		expect(items().map((item) => item.props.label)).toEqual(['c', 'a', 'b']);
		expect(effects).toEqual(['mount:1', 'mount:2', 'mount:3']);

		rendered.length = 0;
		await poke(1, { select: 2 });
		expect(rendered).toContain(2);
		expect(rendered).not.toContain(1);
		expect(rendered).not.toContain(3);
		expect(items().map((item) => item.props.selected)).toEqual([false, false, true]);
		await root.unmountAsync();
	});
});
