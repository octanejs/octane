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
	read(session: InspectionSession): StoreSnapshot | OwnerSnapshot;
	replica?: () => ReplicaState;
	admitted: ((port: OwnerPort) => boolean) | undefined;
	session?: InspectionSession | undefined;
}

// Register readers without enumerating or retaining stores. A session owns all
// instrumentation state and exists only while a tool is subscribed.
const sources = /* @__PURE__ */ new WeakMap<object, Source>();
const contexts = /* @__PURE__ */ new WeakMap<object, WeakRef<InspectionSession>>();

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
	return sources.get(target)?.session;
}

// An explicit account grant replaces either an owner signal or a local
// replica's signal. Only its original inspection session knows its cause.
export function forwardInspection(from: AbortSignal, to: AbortSignal): void {
	const session = contexts.get(from)?.deref();
	if (session?.listeners.size) session.link(to, session.links(from));
}

// Structured clone would invoke enumerable getters and preserve writable
// shared memory. Check property descriptors before reading any payload.
function copy<T>(value: T): T {
	const seen = new Set<object>();
	function checkProperty(data: object, key: string): void {
		const prop = Object.getOwnPropertyDescriptor(data, key);
		if (!prop) return;
		if (!('value' in prop)) throw new TypeError('Accessor');
		check(prop.value);
	}
	function check(data: unknown): void {
		if (!data || typeof data !== 'object' || seen.has(data)) return;
		seen.add(data);
		if (
			(typeof SharedArrayBuffer !== 'undefined' && data instanceof SharedArrayBuffer) ||
			(typeof WebAssembly !== 'undefined' && data instanceof WebAssembly.Memory)
		)
			throw new TypeError('Shared data');
		if (ArrayBuffer.isView(data)) {
			const prototype =
				data instanceof DataView ? DataView.prototype : Object.getPrototypeOf(Uint8Array.prototype);
			check(Reflect.get(prototype, 'buffer', data));
		} else if (data instanceof Map) {
			Map.prototype.forEach.call(data, (item, key) => {
				check(key);
				check(item);
			});
		} else if (data instanceof Set) {
			Set.prototype.forEach.call(data, check);
		} else {
			if (data instanceof Error) {
				checkProperty(data, 'cause');
				checkProperty(data, 'message');
				checkProperty(data, 'name');
			}
			for (const key of Object.keys(data)) checkProperty(data, key);
		}
	}
	check(value);
	return structuredClone(value);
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

export class InspectionSession {
	readonly sourceId = uuid();
	readonly listeners = new Set<Listener>();
	private sequence = 0;
	private serial = 0;
	private readonly ids = new WeakMap<object, string>();
	private readonly revisions = new WeakMap<object, string>();
	private readonly causes = new WeakMap<object, DataLinks>();
	// A listener may reuse one object across yields. Only the next arrival
	// consumes the ID reserved for a host report or a replica delivery.
	private readonly frames = new WeakMap<object, string>();
	private state: ReplicaState | undefined;
	private readonly self = new WeakRef(this);
	private dispatching = false;
	private pending: DataObservation[] = [];

	nextId(): string {
		return this.sourceId + '/' + ++this.serial;
	}
	frame(frame: object, id?: string): string {
		const assigned = id ?? this.frames.get(frame) ?? this.nextId();
		this.frames.set(frame, assigned);
		return assigned;
	}
	arrival(frame: object): string {
		const id = this.frames.get(frame) ?? this.nextId();
		this.frames.delete(frame);
		return id;
	}
	id(key: object): string {
		let id = this.ids.get(key);
		if (!id) this.ids.set(key, (id = this.nextId()));
		return id;
	}
	client(port: OwnerPort): string {
		let id = this.ids.get(port);
		if (!id) this.ids.set(port, (id = uuid()));
		return id;
	}
	replica(state: ReplicaState): void {
		this.state = state;
	}
	get clientId(): string | undefined {
		return this.state?.clientId;
	}
	link(key: object, links: DataLinks): void {
		this.causes.set(key, { ...this.causes.get(key), ...links });
		contexts.set(key, this.self);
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
						listener(this.listeners.size === 1 ? next : structuredClone(next));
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
		const ref = contexts.get(signal);
		const session = ref?.deref();
		if (!ref || !session?.listeners.size) return;
		const links = session.links(signal);
		return {
			...links,
			report(name, detail, frame) {
				const session = ref.deref();
				if (!session?.listeners.size) return;
				const frameId = frame ? session.frame(frame) : undefined;
				if (frame) session.link(frame, { ...links, frameId });
				session.emit({ ...links, frameId, type: 'host', name, detail });
			},
		};
	}
}
