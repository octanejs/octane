import { NodeMap } from '#octane/signals/node-storage';
import type { NativeReadSubscription } from './read-protocol.js';
import { formatClientError } from '../error-codes.client.generated.js';
import {
	adoptResourceValue,
	createDeclaredSignalCell,
	getResourceSelectionAuthority,
	getSignalScope,
} from './engine.js';
import { createDeclaredDerivedCell } from './computations.js';
import {
	resolveCurrentSignalHandle,
	resolveSignalHandleForOwner,
	resolveUnlessRetired,
} from './facade.js';
import { ScopedNode, assertWritable, pure, signalBatch, subscribeNode, untrack } from './graph.js';
import { isThenable } from './handle-protocol.js';
import { captureSignalOwner, currentSignalOwner, runWithSignalOwner } from './owner-context.js';
import { forwardNativeTransitionConsumer } from './read-protocol.js';
import {
	SIGNAL_HANDLE,
	SIGNAL_BINDING_READ,
	SIGNAL_BINDING_SUBSCRIBE,
	SIGNAL_BINDING_RETIRED,
	SIGNAL_BINDING_IDENTITY,
	SIGNAL_OWNER_RESOLVE,
	type ActionOperation,
	type ActionUncertain,
	type OptimisticOptions,
	type OptimisticSignal,
	type OwnerBoundSignal,
	type OwnerScope,
	type SignalAction,
	type SignalHandle,
	type SignalOwner,
	type SignalSnapshot,
} from './types.js';
import { setHostTimeout, clearHostTimeout } from '../host-task.js';

const uncertainReceipts = new WeakSet<object>();
const noAuthority = Symbol();
let activeOperation: Operation | undefined;
let excludedOperation: Operation | undefined;

interface Overlay<T> {
	readonly operation: Operation;
	readonly requestKey: string | undefined;
	readonly selectionAuthority: object | undefined;
	/** The operation's writes, replayed in order over each newer source value. */
	readonly updates: (T | ((previous: T) => T))[];
	/** The view through this overlay when last computed; shown while the source has no value. */
	value: T;
}

function step<T>(update: T | ((previous: T) => T), previous: T): T {
	return typeof update === 'function'
		? untrack(() => pure(() => (update as (previous: T) => T)(previous)))
		: update;
}

const managers = /* @__PURE__ */ new NodeMap<ScopedNode, OptimisticManager<unknown>>();

class OptimisticManager<T> {
	compareAuthority: OptimisticOptions<T>['compareAuthority'];
	readonly owner: OwnerScope;
	readonly version$: OptimisticSignal<number>;
	readonly view$: SignalHandle<T>;
	readonly overlays: Overlay<T>[] = [];

	constructor(readonly source: ScopedNode<T>) {
		const owner = getSignalScope(source);
		if (!owner) throw new TypeError(formatClientError(81));
		this.owner = owner;
		this.version$ = createDeclaredSignalCell(
			this.owner,
			`@octane/optimistic-version/${source.key}`,
			0,
		);
		this.view$ = createDeclaredDerivedCell(this.owner, `@octane/optimistic/${source.key}`, () => {
			this.version$.get();
			return this.read();
		});
	}

	/**
	 * The source value with every matching overlay's writes replayed in order, as
	 * `useOptimistic` rebases its updates: a newer source value keeps each
	 * pending edit and shows the source's own changes too. An updater sees the
	 * value below it; a plain value replaces it. While the source has no ready
	 * value, the newest overlay's last view stands in for it. `exclude` reads
	 * past one operation's writes without recording views.
	 */
	private overlay(
		snapshot: SignalSnapshot<T>,
		exclude: Operation | undefined,
	): { readonly value: T } | undefined {
		const selectionAuthority = getResourceSelectionAuthority(this.source);
		let found: Overlay<T> | undefined;
		let value = snapshot.status === 'ready' ? snapshot.value : (undefined as T);
		for (const overlay of this.overlays) {
			if (
				overlay.operation === exclude ||
				overlay.requestKey !== snapshot.requestKey ||
				overlay.selectionAuthority !== selectionAuthority
			) {
				continue;
			}
			found = overlay;
			if (snapshot.status !== 'ready') continue;
			for (const update of overlay.updates) value = step(update, value);
			if (!exclude) overlay.value = value;
		}
		if (!found) return undefined;
		return { value: snapshot.status === 'ready' ? value : found.value };
	}

	read(exclude?: Operation): T {
		const snapshot = this.source.snapshot();
		const overlaid = this.overlay(snapshot, exclude);
		// An overlay may produce undefined, such as an optimistic clear.
		return overlaid ? overlaid.value : this.source.get();
	}

	latest<F>(fallback?: F, exclude?: Operation): T | F | undefined {
		const snapshot = this.source.snapshot();
		const overlaid = this.overlay(snapshot, exclude);
		return overlaid ? overlaid.value : this.source.latest(fallback);
	}

	snapshot(exclude?: Operation): SignalSnapshot<T> {
		const snapshot = this.source.snapshot();
		const overlaid = this.overlay(snapshot, exclude);
		if (!overlaid) return snapshot;
		return Object.freeze({
			status: 'ready',
			value: overlaid.value,
			refreshing: snapshot.refreshing,
			connection: snapshot.connection,
			complete: snapshot.complete,
			...(snapshot.requestKey === undefined ? {} : { requestKey: snapshot.requestKey }),
		});
	}

	apply(operation: Operation, value: T | ((previous: T) => T)): Overlay<T> {
		assertWritable();
		if (operation.status !== 'pending') {
			throw new Error(formatClientError(82, operation.id));
		}
		let overlay = operation.targets.get(this) as Overlay<T> | undefined;
		const snapshot = this.source.snapshot();
		if (!overlay && snapshot.status !== 'ready') {
			throw new Error(formatClientError(83));
		}
		const next = step(value, this.read());
		if (!overlay) {
			overlay = {
				operation,
				requestKey: snapshot.requestKey,
				selectionAuthority: getResourceSelectionAuthority(this.source),
				updates: [value],
				value: next,
			};
			this.overlays.push(overlay);
			operation.targets.set(this, overlay);
		} else {
			overlay.updates.push(value);
			overlay.value = next;
		}
		this.publish();
		return overlay;
	}

	remove(operation: Operation): void {
		const index = this.overlays.findIndex((overlay) => overlay.operation === operation);
		if (index < 0) return;
		this.overlays.splice(index, 1);
		if (!this.owner.retired) this.publish();
	}

	adopt(overlay: Overlay<T>, value: T): void {
		assertWritable();
		const snapshot = this.source.snapshot();
		if (
			snapshot.requestKey !== overlay.requestKey ||
			getResourceSelectionAuthority(this.source) !== overlay.selectionAuthority
		) {
			throw new Error(formatClientError(84));
		}
		if (this.source.kind !== 'async' && this.source.kind !== 'signal') {
			throw new TypeError(formatClientError(85));
		}
		if (this.compareAuthority) {
			// Read accepted authority, including an initial seed or a newer watch value.
			// Tentative overlays and client dispatch order cannot establish server freshness.
			const current = this.source.latest(noAuthority);
			if (current === noAuthority) {
				throw new Error(formatClientError(86));
			}
			const order = untrack(() => pure(() => this.compareAuthority!(value, current)));
			if (!Number.isFinite(order)) {
				throw new TypeError(formatClientError(87));
			}
			if (order <= 0) {
				this.remove(overlay.operation);
				return;
			}
		}
		if (this.source.kind === 'async') {
			if (!adoptResourceValue(this.source, overlay.requestKey, value)) {
				throw new Error(formatClientError(88));
			}
		} else {
			this.source.set(value);
		}
		this.remove(overlay.operation);
	}

	private publish(): void {
		this.version$.set((version) => version + 1);
	}
}

function managerFor<T>(
	source$: SignalHandle<T>,
	owner?: SignalOwner,
	compareAuthority?: OptimisticOptions<T>['compareAuthority'],
): OptimisticManager<T> {
	const resolved = owner
		? resolveSignalHandleForOwner(source$, owner)
		: resolveCurrentSignalHandle(source$);
	if (!(resolved instanceof ScopedNode)) {
		throw new TypeError(formatClientError(89));
	}
	let manager = managers.get(resolved) as OptimisticManager<T> | undefined;
	if (!manager) {
		manager = new OptimisticManager(resolved);
		managers.set(resolved, manager as OptimisticManager<unknown>);
	}
	if (compareAuthority && manager.compareAuthority !== compareAuthority) {
		if (manager.compareAuthority) {
			throw new Error(formatClientError(90));
		}
		manager.compareAuthority = compareAuthority;
	}
	return manager;
}

class OptimisticDescriptor<T> implements OptimisticSignal<T>, OwnerBoundSignal<T> {
	readonly [SIGNAL_HANDLE] = true as const;
	readonly kind = 'signal' as const;
	readonly key: string;

	constructor(
		private readonly source$: SignalHandle<T>,
		private readonly compareAuthority?: OptimisticOptions<T>['compareAuthority'],
	) {
		this.key = `optimistic:${source$.key}`;
	}

	[SIGNAL_OWNER_RESOLVE](owner: OwnerScope): SignalHandle<T> {
		return this.manager(owner).view$;
	}

	private manager(owner?: SignalOwner): OptimisticManager<T> {
		return managerFor(this.source$, owner, this.compareAuthority);
	}

	get(): T {
		const manager = this.manager(activeOperation?.owner ?? undefined);
		return excludedOperation ? manager.read(excludedOperation) : manager.view$.get();
	}

	[SIGNAL_BINDING_READ](): T {
		return this.manager().view$[SIGNAL_BINDING_READ]();
	}

	[SIGNAL_BINDING_SUBSCRIBE](
		notify: () => void,
		onRetire?: () => void,
		speculative?: boolean,
	): NativeReadSubscription {
		const owner = currentSignalOwner();
		if (!owner) throw new Error(formatClientError(91));
		const run = captureSignalOwner(owner);
		return this.manager().view$[SIGNAL_BINDING_SUBSCRIBE](
			forwardNativeTransitionConsumer(notify, () => run(notify)),
			onRetire === undefined ? undefined : () => run(onRetire),
			speculative,
		);
	}

	[SIGNAL_BINDING_RETIRED](): boolean {
		// The view lives in its source's scope; resolve that source, never a manager.
		const source = resolveUnlessRetired(() => resolveCurrentSignalHandle(this.source$));
		return source === undefined || source[SIGNAL_BINDING_RETIRED]?.() === true;
	}

	[SIGNAL_BINDING_IDENTITY]() {
		return this.source$[SIGNAL_BINDING_IDENTITY]();
	}

	latest(): T | undefined;
	latest<F>(fallback: F): T | F;
	latest<F>(fallback?: F): T | F | undefined {
		return this.manager().latest(fallback, excludedOperation);
	}

	snapshot(): SignalSnapshot<T> {
		const manager = this.manager();
		return excludedOperation ? manager.snapshot(excludedOperation) : manager.view$.snapshot();
	}

	subscribe(notify: () => void): () => void {
		const owner = currentSignalOwner();
		if (!owner) throw new Error(formatClientError(91));
		const run = captureSignalOwner(owner);
		return this.manager().view$.subscribe(
			forwardNativeTransitionConsumer(notify, () => run(notify)),
		);
	}

	set(value: T | ((previous: T) => T)): void {
		if (!activeOperation) {
			throw new Error(formatClientError(92));
		}
		this.apply(activeOperation, value);
	}

	apply(operation: Operation, value: T | ((previous: T) => T)): void {
		const manager = this.manager(operation.owner ?? undefined);
		operation.bind(this, manager);
		manager.apply(operation, value);
	}
}

export class ActionUncertainError extends Error {
	readonly code = 'OCTANE_ACTION_UNCERTAIN';

	constructor(
		readonly operationId: string,
		options: { cause: unknown },
	) {
		super(formatClientError(93, operationId), options);
		this.name = 'ActionUncertainError';
	}
}

function operationId(key: string): string {
	const randomUUID = globalThis.crypto?.randomUUID;
	if (typeof randomUUID !== 'function') {
		throw new Error(formatClientError(94));
	}
	return `${key}:${randomUUID.call(globalThis.crypto)}`;
}

function transportIsUncertain(error: unknown): boolean {
	return (
		(typeof error === 'object' || typeof error === 'function') &&
		error !== null &&
		(error as { code?: unknown }).code === 'OCTANE_RPC_UNCERTAIN'
	);
}

class Operation implements ActionOperation {
	readonly id: string;
	readonly owner = currentSignalOwner();
	status: ActionOperation['status'] = 'pending';
	readonly targets = new Map<OptimisticManager<any>, Overlay<any>>();
	private waits?: Set<() => void>;
	private readonly descriptors = new Map<
		OptimisticDescriptor<unknown>,
		OptimisticManager<unknown>
	>();

	constructor(readonly key: string) {
		this.id = operationId(key);
	}

	set<T>(signal$: OptimisticSignal<T>, value: T | ((previous: T) => T)): void {
		if (!(signal$ instanceof OptimisticDescriptor)) {
			throw new TypeError(formatClientError(95));
		}
		const manager = this.descriptors.get(signal$ as OptimisticDescriptor<unknown>);
		if (manager) {
			(manager as OptimisticManager<T>).apply(this, value);
			return;
		}
		signal$.apply(this, value);
	}

	bind<T>(descriptor: OptimisticDescriptor<T>, manager: OptimisticManager<T>): void {
		this.descriptors.set(
			descriptor as OptimisticDescriptor<unknown>,
			manager as OptimisticManager<unknown>,
		);
	}

	adopt<T>(value: T): void {
		if (this.status !== 'pending' && this.status !== 'uncertain')
			throw new Error(formatClientError(96, this.id));
		if (this.targets.size !== 1) {
			throw new Error(formatClientError(97));
		}
		const [manager, overlay] = this.targets.entries().next().value!;
		(manager as OptimisticManager<T>).adopt(overlay as Overlay<T>, value);
		this.targets.delete(manager);
		this.descriptors.clear();
		this.status = 'confirmed';
		this.notifyWaits();
	}

	uncertain(): ActionUncertain {
		if (this.status !== 'pending') throw new Error(formatClientError(96, this.id));
		this.status = 'uncertain';
		this.notifyWaits();
		const receipt = Object.freeze({ status: 'uncertain' as const, operationId: this.id });
		uncertainReceipts.add(receipt);
		return receipt;
	}

	until(read: () => unknown, options?: { timeout?: number }): Promise<void> {
		if (this.status !== 'pending') return Promise.reject(new Error(formatClientError(98)));
		if (typeof read !== 'function') return Promise.reject(new TypeError(formatClientError(99)));
		const timeout = options?.timeout;
		if (timeout !== undefined && (!Number.isFinite(timeout) || timeout < 0)) {
			return Promise.reject(new RangeError(formatClientError(100)));
		}
		const managers = [...this.targets.keys()];
		if (!managers.length) {
			return Promise.reject(new Error(formatClientError(101)));
		}
		return new Promise<void>((resolve, reject) => {
			let ended = false;
			let timer: unknown | undefined;
			const stops: (() => void)[] = [];
			const finish = (error?: unknown) => {
				if (ended) return;
				ended = true;
				if (timer !== undefined) clearHostTimeout(timer);
				for (const stop of stops) stop();
				this.waits?.delete(check);
				if (error === undefined) resolve();
				else reject(error);
			};
			const check = () => {
				if (ended) return;
				if (this.status !== 'pending') {
					finish(
						this.status === 'confirmed'
							? undefined
							: new Error(formatClientError(102, this.status)),
					);
					return;
				}
				if (managers.some((manager) => manager.owner.retired)) {
					finish(new Error(formatClientError(103)));
					return;
				}
				const previous = excludedOperation;
				excludedOperation = this;
				try {
					for (const [manager, overlay] of this.targets) {
						if (
							manager.source.snapshot().requestKey !== overlay.requestKey ||
							getResourceSelectionAuthority(manager.source) !== overlay.selectionAuthority
						) {
							finish(new Error(formatClientError(104)));
							return;
						}
					}
					if (runWithSignalOwner(managers[0]!.owner, read)) finish();
				} catch (error) {
					if (!isThenable(error)) finish(error);
				} finally {
					excludedOperation = previous;
				}
			};
			(this.waits ??= new Set()).add(check);
			for (const manager of managers) stops.push(subscribeNode(manager.source, check));
			if (timeout !== undefined) {
				timer = setHostTimeout(() => finish(new Error(formatClientError(105))), timeout);
			}
			check();
		});
	}

	confirm(): void {
		if (this.status !== 'pending') return;
		this.status = 'confirmed';
		this.clear();
		this.notifyWaits();
	}

	reject(): void {
		if (this.status !== 'pending' && this.status !== 'uncertain') return;
		assertWritable();
		this.status = 'rejected';
		this.clear();
		this.notifyWaits();
	}

	private notifyWaits(): void {
		if (this.waits) for (const check of this.waits) check();
	}

	private clear(): void {
		for (const manager of this.targets.keys()) manager.remove(this);
		this.targets.clear();
		this.descriptors.clear();
	}
}

export function optimistic$<T>(
	source$: SignalHandle<T>,
	options?: OptimisticOptions<T>,
): OptimisticSignal<T> {
	if (!source$ || typeof source$.get !== 'function') {
		throw new TypeError(formatClientError(106));
	}
	if (options?.compareAuthority !== undefined && typeof options.compareAuthority !== 'function') {
		throw new TypeError(formatClientError(107));
	}
	return new OptimisticDescriptor(source$, options?.compareAuthority);
}

export function action$<F extends (operation: ActionOperation, ...args: any[]) => any>(
	handler: F,
): SignalAction<F>;
export function action$<F extends (operation: ActionOperation, ...args: any[]) => any>(
	key: string,
	handler: F,
): SignalAction<F>;
export function action$<F extends (operation: ActionOperation, ...args: any[]) => any>(
	keyOrHandler: string | F,
	handler?: F,
): SignalAction<F> {
	const key = typeof keyOrHandler === 'string' ? keyOrHandler : 'action';
	const execute = (typeof keyOrHandler === 'function' ? keyOrHandler : handler) as F;
	if (!key.trim() || typeof execute !== 'function') {
		throw new TypeError(formatClientError(108));
	}
	return function (this: unknown, ...args: unknown[]) {
		const operation = new Operation(key);
		const previous = activeOperation;
		activeOperation = operation;
		let result: unknown;
		try {
			result = signalBatch(() => execute.call(this, operation, ...args));
		} catch (error) {
			activeOperation = previous;
			if (transportIsUncertain(error)) {
				operation.uncertain();
				throw new ActionUncertainError(operation.id, { cause: error });
			}
			operation.reject();
			throw error;
		}
		activeOperation = previous;
		let asyncResult: boolean;
		try {
			asyncResult = isThenable(result);
		} catch (error) {
			operation.reject();
			throw error;
		}
		if (!asyncResult) {
			if (!isActionUncertain(result)) operation.confirm();
			return result;
		}
		return Promise.resolve(result).then(
			(value) => {
				if (!isActionUncertain(value)) operation.confirm();
				return value;
			},
			(error) => {
				if (transportIsUncertain(error)) {
					operation.uncertain();
					throw new ActionUncertainError(operation.id, { cause: error });
				}
				operation.reject();
				throw error;
			},
		);
	} as SignalAction<F>;
}

export function isActionUncertain(value: unknown): value is ActionUncertain | ActionUncertainError {
	return (
		value instanceof ActionUncertainError ||
		((typeof value === 'object' || typeof value === 'function') &&
			value !== null &&
			uncertainReceipts.has(value as object))
	);
}
