declare const process: { env: { NODE_ENV?: string } };

import type { DataOwner, OwnerEvent, OwnerPort, ReplicaEvent } from './owner.js';
import type { DataStore, ReadSnapshot } from './store.js';
import type { StoreEvent } from './inspect-store.js';

/** Opaque IDs, except for requestId which is scoped to the admitted client. */
export interface DataLinks {
	readonly correlationId?: string | undefined;
	readonly originClientId?: string | undefined;
	readonly originRequestId?: number | undefined;
	readonly clientId?: string | undefined;
	readonly requestId?: number | undefined;
	readonly operationId?: string | undefined;
	readonly attemptId?: string | undefined;
	readonly deliveryId?: string | undefined;
	readonly writeId?: string | undefined;
	readonly feedId?: string | undefined;
	readonly frameId?: string | undefined;
	readonly key?: string | undefined;
}

interface Stamp {
	readonly sourceId: string;
	readonly sequence: number;
	/** Epoch milliseconds. Sequence, not clock order, orders events within this source. */
	readonly observedAt: number;
}

interface ReplicaState {
	readonly connection: 'pending' | 'remote' | 'local' | 'disconnected' | 'retired';
	readonly clientId?: string | undefined;
}

export interface StoreSnapshot extends Partial<ReplicaState> {
	readonly kind: 'store';
	readonly persist: boolean;
	readonly fenced: boolean;
	readonly entries: readonly {
		readonly key: string;
		readonly name: string;
		readonly input: unknown;
		readonly references: number;
		readonly inflight: boolean;
		readonly requestedAt?: number | undefined;
		readonly snapshot: ReadSnapshot<unknown>;
		readonly projected: boolean;
		readonly snapshotId?: string | undefined;
		readonly revision?: string | undefined;
		readonly version: string;
	}[];
}

type Member = { readonly clientId: string; readonly requestId: number };

export interface OwnerSnapshot {
	readonly kind: 'owner';
	readonly persist: boolean;
	readonly fenced: boolean;
	readonly clients: readonly string[];
	readonly flights: readonly {
		readonly operationId: string;
		readonly name: string;
		readonly input: unknown;
		readonly key: string;
		readonly start: number;
		readonly joinable: boolean;
		readonly preview?: unknown;
		readonly members: readonly Member[];
	}[];
	readonly feeds: readonly {
		readonly feedId: string;
		readonly name: string;
		readonly params: unknown;
		readonly connecting: boolean;
		readonly cursor: string | null;
		readonly members: readonly Member[];
	}[];
	readonly kept: readonly {
		readonly key: string;
		readonly name: string;
		readonly input: unknown;
		readonly values: readonly { readonly at: number; readonly value: unknown }[];
	}[];
}

type Observation =
	| StoreEvent
	| OwnerEvent
	| ReplicaEvent
	| { readonly type: 'gap'; readonly reason: 'unavailable' }
	| (DataLinks & { readonly type: 'host'; readonly name: string; readonly detail?: unknown });

export type DataObservation = Stamp & Readonly<Observation>;
export type DataInspectionSnapshot = Stamp &
	(
		| StoreSnapshot
		| OwnerSnapshot
		| { readonly kind: 'gap'; readonly reason: 'unavailable' | 'detached' }
	);
export interface DataInspection {
	readonly initial: DataInspectionSnapshot;
	snapshot(): DataInspectionSnapshot;
	unsubscribe(): void;
}

type Listener = (event: DataObservation) => void;
interface Source {
	closed?: boolean;
	closing?: WeakRef<InspectionSession>;
	read(session: InspectionSession): StoreSnapshot | OwnerSnapshot;
	replica?: () => ReplicaState;
	admitted: ((port: OwnerPort) => boolean) | undefined;
	session?: InspectionSession | undefined;
}

// Register readers without enumerating or retaining stores. A session owns all
// instrumentation state and exists only while a tool is subscribed.
const sources = /* @__PURE__ */ new WeakMap<object, Source>();
type HostScope = { session: WeakRef<InspectionSession> | undefined };
const contexts = /* @__PURE__ */ new WeakMap<object, HostScope>();

export function registerInspection(
	target: object,
	read: Source['read'],
	admitted?: Source['admitted'],
): void {
	sources.set(target, { read, admitted });
}

export function registerReplica(target: object, read: () => ReplicaState): void {
	const source = sources.get(target);
	if (source) source.replica = read;
}

export function inspection(target: object): InspectionSession | undefined {
	const source = sources.get(target);
	return source?.closed ? undefined : source?.session;
}

// A disposed store can still have pending transports. Keep its final snapshot
// available but never attach new evidence to those operations.
export function closeInspection(store: DataStore): InspectionSession | undefined {
	const source = sources.get(store);
	if (!source) return;
	source.closed = true;
	const session = source.session;
	if (session) {
		session.revokeHostContexts();
		source.closing = new WeakRef(session);
		source.session = undefined;
	}
	return session;
}

// Only the session that witnessed shutdown can see the cancellations it
// triggers. A tool attaching after disposal must never see the old requests.
export function cancellationInspection(store: DataStore): InspectionSession | undefined {
	const source = sources.get(store);
	return source?.closed ? source.closing?.deref() : source?.session;
}

// A host may request context long after connect. A retained signal must
// not keep a store, its observers or an old inspection session alive.
const localFeeds = /* @__PURE__ */ new WeakMap<
	AbortSignal,
	{
		source: WeakRef<Source>;
		feed: WeakRef<object>;
	}
>();

export function registerFeed(store: DataStore, signal: AbortSignal, feed: object): void {
	const source = sources.get(store);
	if (source) localFeeds.set(signal, { source: new WeakRef(source), feed: new WeakRef(feed) });
}

// Resolve a granted signal against the original operation. A later session
// can rediscover a still-active feed without keeping its old session alive.
const grantedSignals = /* @__PURE__ */ new WeakMap<
	AbortSignal,
	{
		original: WeakRef<AbortSignal>;
		lifetime: WeakRef<AbortController>;
	}
>();
export function forwardInspection(
	from: AbortSignal,
	to: AbortSignal,
	lifetime: AbortController,
): void {
	// A later session can rediscover active reads and feeds on the original signal.
	grantedSignals.set(to, { original: new WeakRef(from), lifetime: new WeakRef(lifetime) });
	// An owner write can outlive that signal. Store its IDs on the actual
	// transport signal as well, without keeping the original alive.
	const session = contexts.get(from)?.session?.deref();
	if (session?.listeners.size) {
		const links = session.links(from);
		if (links.writeId) session.link(to, links);
	}
}

// A frame can outlive an inspection session. Only explicit host reports
// create these weak entries. Neither the session nor the frame is retained.
const reportedFrames = /* @__PURE__ */ new WeakMap<
	AbortSignal,
	{
		pending: WeakMap<object, string>;
		queued: WeakMap<object, string>;
	}
>();

// Callback feeds can enqueue the same object again before its first yield.
export function enqueueFrame(signal: AbortSignal, raw: object, frame: object): void {
	const reports = reportedFrames.get(signal);
	const id = reports?.pending.get(raw);
	if (!reports || !id) return;
	reports.pending.delete(raw);
	reports.queued.set(frame, id);
}

export function arrivingFrame(signal: AbortSignal, frame: object): string | undefined {
	const reports = reportedFrames.get(signal);
	if (!reports) return;
	const ids = reports.queued.has(frame) ? reports.queued : reports.pending;
	const id = ids.get(frame);
	ids.delete(frame);
	return id;
}

// A host can supply its own AbortSignal while the DOM comes from another realm.
// Only trust the platform's own exception accessors.
let abortException: object | undefined;

// Clone only plain data and known built-ins. Structured clone alone invokes
// getters (including Error.stack) and preserves writable shared memory.
function copy<T>(value: T): T {
	const seen = new Map<object, unknown>();
	function clone(data: unknown): unknown {
		if (typeof data === 'function' || typeof data === 'symbol') throw new TypeError('Local value');
		if (!data || typeof data !== 'object') return data;
		if (seen.has(data)) return seen.get(data);
		if (
			ArrayBuffer.isView(data) ||
			data instanceof ArrayBuffer ||
			data instanceof Date ||
			data instanceof RegExp
		) {
			// A borrowed prototype does not make an ordinary object safe to
			// structured-clone. Require the corresponding built-in slots.
			if (!ArrayBuffer.isView(data)) {
				if (data instanceof ArrayBuffer) Reflect.get(ArrayBuffer.prototype, 'byteLength', data);
				else if (data instanceof Date) Date.prototype.getTime.call(data);
				else Reflect.get(RegExp.prototype, 'source', data);
			}
			const result = structuredClone(data);
			// The intrinsic accepts ordinary buffers from any realm, but rejects
			// SharedArrayBuffer, including a typed view backed by shared memory.
			if (ArrayBuffer.isView(result))
				Reflect.get(ArrayBuffer.prototype, 'byteLength', result.buffer);
			seen.set(data, result);
			return result;
		}
		const proto = Object.getPrototypeOf(data);
		if (
			typeof DOMException !== 'undefined' &&
			(proto === DOMException.prototype ||
				// Host abort reasons can belong to neither the local Error nor
				// DOMException realm. The native getters below check the receiver.
				(proto !== Object.prototype &&
					proto !== Array.prototype &&
					typeof AbortSignal !== 'undefined' &&
					typeof AbortSignal.abort === 'function' &&
					proto === (abortException ??= Object.getPrototypeOf(AbortSignal.abort().reason))))
		) {
			const result = new DOMException(
				Reflect.get(proto, 'message', data),
				Reflect.get(proto, 'name', data),
			);
			delete result.stack;
			seen.set(data, result);
			return result;
		}
		if (data instanceof Map) {
			const result = new Map();
			seen.set(data, result);
			Map.prototype.forEach.call(data, (item, key) => result.set(clone(key), clone(item)));
			return result;
		}
		if (data instanceof Set) {
			const result = new Set();
			seen.set(data, result);
			Set.prototype.forEach.call(data, (item) => result.add(clone(item)));
			return result;
		}
		const array = Array.isArray(data);
		const localError = data instanceof Error;
		// A host MessagePort may create the error in another realm. Require
		// the built-in brand without consulting a custom @@toStringTag.
		const error = localError || (!array && proto !== null && Object.getPrototypeOf(proto) !== null);
		if (
			error &&
			(Symbol.toStringTag in data || Object.prototype.toString.call(data) !== '[object Error]')
		)
			throw new TypeError('Unsupported data');
		const result = array ? new Array(data.length) : error ? new Error() : {};
		seen.set(data, result);
		if (result instanceof Error) delete result.stack;
		const keys = error
			? ['name', 'message', 'cause', 'stack', ...Object.keys(data)]
			: Object.keys(data);
		for (const key of keys) {
			// Foreign stack accessors cannot be compared with the local intrinsic.
			if (error && !localError && key === 'stack') continue;
			let property = Object.getOwnPropertyDescriptor(data, key);
			if (error && key === 'name') {
				for (let parent = proto; parent && !property; parent = Object.getPrototypeOf(parent))
					property = Object.getOwnPropertyDescriptor(parent, key);
			}
			if (!property) continue;
			if (!('value' in property)) {
				if (
					error &&
					key === 'stack' &&
					property.get === Object.getOwnPropertyDescriptor(new Error(), 'stack')?.get
				)
					continue;
				throw new TypeError('Accessor');
			}
			Object.defineProperty(result, key, {
				...property,
				value: clone(property.value),
				configurable: true,
				writable: true,
			});
		}
		return result;
	}
	return clone(value) as T;
}

function now(): number {
	return typeof performance === 'undefined'
		? Date.now()
		: performance.timeOrigin + performance.now();
}

function uuid(): string {
	if (typeof globalThis.crypto?.randomUUID === 'function') return crypto.randomUUID();
	// randomUUID needs a secure context. In a development page served over HTTP
	// getRandomValues is still available.
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	bytes[6] = (bytes[6]! & 15) | 64;
	bytes[8] = (bytes[8]! & 63) | 128;
	return Array.from(
		bytes,
		(n, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + n.toString(16).padStart(2, '0'),
	).join('');
}

// Bridge an async iterator yield using only the IDs on the queued arrival.
export const frameDeliveries = /* @__PURE__ */ new WeakMap<AbortSignal, DataLinks>();

// A host can reuse an object across feeds or enqueue it again during validation.
// Reserve each host report within its own connection until the frame is consumed.
class FrameLinks {
	readonly subscriptions = new WeakMap<OwnerPort, string | undefined>();
	constructor(
		private readonly session: InspectionSession,
		private readonly signal: AbortSignal,
	) {}
	frame(frame: object): string {
		let reports = reportedFrames.get(this.signal);
		if (!reports)
			reportedFrames.set(
				this.signal,
				(reports = { pending: new WeakMap(), queued: new WeakMap() }),
			);
		const assigned = reports.pending.get(frame) ?? this.session.nextId();
		reports.pending.set(frame, assigned);
		return assigned;
	}
}

export class InspectionSession {
	readonly sourceId = uuid();
	readonly listeners = new Set<Listener>();
	private sequence = 0;
	private serial = 0;
	private readonly ids = new WeakMap<object, string>();
	private readonly revisions = new WeakMap<object, string>();
	private readonly causes = new WeakMap<object, DataLinks>();
	readonly feeds = new WeakMap<AbortSignal, FrameLinks>();
	readonly previews = new WeakMap<AbortSignal, DataLinks>();
	private state: Partial<ReplicaState> | undefined;
	private scope: HostScope = { session: new WeakRef(this) };
	private dispatching = false;
	private pending: DataObservation[] = [];

	nextId(): string {
		return this.sourceId + '/' + ++this.serial;
	}
	feed(signal: AbortSignal): FrameLinks {
		let feed = this.feeds.get(signal);
		if (!feed) this.feeds.set(signal, (feed = new FrameLinks(this, signal)));
		return feed;
	}
	id(key: object): string {
		let id = this.ids.get(key);
		if (!id) this.ids.set(key, (id = this.nextId()));
		return id;
	}
	// A fenced store omits in-flight entries from its snapshot. A later receipt
	// or validation can be the session's first observation of this load.
	readAttempt(signal: AbortSignal): string {
		const attemptId = this.links(signal).attemptId;
		if (attemptId) return attemptId;
		const id = this.id(signal);
		this.link(signal, { attemptId: id });
		return id;
	}
	client(port: OwnerPort): string {
		let id = this.ids.get(port);
		if (!id) this.ids.set(port, (id = uuid()));
		return id;
	}
	replica(state: Partial<ReplicaState>): void {
		this.state = { ...this.state, ...state };
	}
	get clientId(): string | undefined {
		return this.state?.clientId;
	}
	link(key: object, links: DataLinks, replace = false): void {
		this.causes.set(key, replace ? links : { ...this.causes.get(key), ...links });
		contexts.set(key, this.scope);
	}
	// A legacy account switch does not abort the host's write signals.
	// Invalidate every lookup and retained reporter before notifying listeners.
	revokeHostContexts(): void {
		const session = this.scope.session;
		this.scope.session = undefined;
		this.scope = { session };
	}
	links(key?: object | null): DataLinks {
		return (key && this.causes.get(key)) || {};
	}
	revise(entry: object, links?: DataLinks): string {
		const revision = this.nextId();
		this.revisions.set(entry, revision);
		if (links) this.link(entry, links);
		return revision;
	}
	revision(entry: object): string | undefined {
		return this.revisions.get(entry);
	}
	stamp(): Stamp {
		return { sourceId: this.sourceId, sequence: this.sequence, observedAt: now() };
	}
	snapshot(source: Source | undefined): DataInspectionSnapshot {
		const stamp = this.stamp();
		if (!source) return { ...stamp, kind: 'gap', reason: 'detached' };
		try {
			const data = source.read(this);
			return copy({ ...data, ...source.replica?.(), ...this.state, ...stamp });
		} catch {
			return { ...stamp, kind: 'gap', reason: 'unavailable' };
		}
	}
	emit(event: Observation): void {
		if (!this.listeners.size) return;
		this.sequence++;
		const stamp = this.stamp();
		let item: DataObservation;
		try {
			item = copy({ ...event, ...stamp });
		} catch {
			item = { ...stamp, type: 'gap', reason: 'unavailable' };
		}
		// A callback can synchronously cause another event. Every listener must
		// observe the same order, with an independent copy of each payload.
		this.pending.push(item);
		if (this.dispatching) return;
		this.dispatching = true;
		try {
			for (const next of this.pending) {
				for (const listener of [...this.listeners]) {
					if (!this.listeners.has(listener)) continue;
					try {
						listener(this.listeners.size === 1 ? next : copy(next));
					} catch {}
				}
			}
		} finally {
			this.pending.length = 0;
			this.dispatching = false;
		}
	}
}

/** @internal Development-only, local tooling. Subscribe before starting work. */
export function inspectData(
	target: DataStore | DataOwner,
	listener: Listener,
): DataInspection | undefined {
	if (process.env.NODE_ENV !== 'production') {
		let source = sources.get(target);
		if (!source) return;
		const session = (source.session ??= new InspectionSession());
		const start = session.stamp().sequence;
		const receive: Listener = (event) => {
			if (event.sequence > start) listener(event);
		};
		session.listeners.add(receive);
		return {
			initial: session.snapshot(source),
			snapshot: () => session.snapshot(session.listeners.has(receive) ? source : undefined),
			unsubscribe() {
				session.listeners.delete(receive);
				if (source?.session === session && !session.listeners.size) source.session = undefined;
				source = undefined;
			},
		};
	}
}

/** @internal Link a host's diagnostic channel to a currently admitted replica. */
export function dataClientId(owner: DataOwner, port: OwnerPort): string | undefined {
	if (process.env.NODE_ENV !== 'production') {
		const source = sources.get(owner);
		const session = source?.session;
		if (!source || !session) return;
		return source.admitted?.(port) ? session.client(port) : undefined;
	}
}

export interface DataInspectionContext extends DataLinks {
	report(name: string, detail?: unknown, frame?: import('./contracts.js').FeedFrame): void;
}

/** @internal Attach host-specific evidence to the actual transport or feed call. */
export function dataInspectionContext(signal: AbortSignal): DataInspectionContext | undefined {
	if (process.env.NODE_ENV !== 'production') {
		const grant = grantedSignals.get(signal);
		if (grant && grant.lifetime.deref()?.signal.aborted !== false) return;
		signal = grant?.original.deref() ?? signal;
		const local = localFeeds.get(signal);
		if (local) {
			if (signal.aborted) return;
			const source = local.source.deref();
			if (source?.closed) return;
			const current = source?.session;
			const feed = local.feed.deref();
			if (!current || !feed) return;
			if (!current.links(signal).feedId) current.link(signal, { feedId: current.id(feed) });
		}
		const scope = contexts.get(signal);
		const session = scope?.session?.deref();
		if (!scope || !session?.listeners.size) return;
		const links = session.links(signal);
		const connection = links.feedId ? new WeakRef(session.feed(signal)) : undefined;
		return {
			...links,
			report(name, detail, frame) {
				// A retained context must not send evidence across an account switch.
				if (grant && grant.lifetime.deref()?.signal.aborted !== false) return;
				const session = scope.session?.deref();
				if (!session?.listeners.size) return;
				const frameId = frame ? connection?.deref()?.frame(frame) : undefined;
				session.emit({ ...links, frameId, type: 'host', name, detail });
			},
		};
	}
}
