/**
 * The data store: one owner for confirmed server values and pending writes.
 * It has no renderer and no compiler, so Octane, React and a plain test all
 * drive the same object.
 *
 * Invariants:
 * - A fetching subscriber, prefetch or refresh can start a shared load.
 *   A paused subscriber observes the same entry and can restore it from storage.
 * - A write is sent once. A transport failure after dispatch leaves the write
 *   uncertain, with its edit still shown, until `settle` names the outcome.
 * - Only a reply for the entry's current attempt, in a store that has not been
 *   retired, can change confirmed state.
 * - A preview belongs to the attempt that sent it. It shows only where the read
 *   has no confirmed value to show, the newest emitted replaces the one before,
 *   and the attempt's reply, failure or end removes it. It is never saved,
 *   seeded, or shared with another read.
 * - A cancellable load stops when its last fetching subscriber leaves, unless
 *   a `prefetch` or `refresh` is waiting for it. What it confirmed stays.
 * - Writes to a record its own create has not confirmed wait for that create.
 *   They are refused unsent if it is refused, and they carry the server's ID
 *   if the server assigned one.
 * - Every value one reply or commit carries is adopted before any reader is
 *   notified, so no render sees part of a server transaction.
 * - Every optimistic edit is an absolute patch, an insert by ID or a delete by
 *   ID. Applying one to a value that already includes it changes nothing, so an
 *   edit can be replayed over any newer value without counting twice.
 * - A view's records are shared: one table per entity holds the newest
 *   confirmed copy of each record any view has loaded, and every view of the
 *   entity is evaluated over that table with outstanding edits applied.
 * - A read only the server can order keeps the order and membership it was
 *   sent, but shares records with the views: its load gives them any newer
 *   copy, and it shows any copy newer than its own load.
 * - A change reaches the reads that can show it and no others: the reads whose
 *   confirmed value selects the record, the lists and views of its entity
 *   where it can add or move a row, and the read it replaces. What a change
 *   costs does not grow with the reads the store holds.
 * - A seed from a server render is adopted when its read is first asked for,
 *   so hydration finds the server's value without waiting or loading. It keeps
 *   its age: freshness and expiry count from when the server loaded it.
 */
import * as devalue from 'devalue';
import { closeInspection, inspection, registerInspection } from './inspection.js';
import * as trace from './inspect-store.js';
import { onDataEvent, reportData, reportRead } from './observers.js';
import {
	DataError,
	inferredEntity,
	parse,
	type DataReply,
	type Entity,
	type EntitySelection,
	type DataRequest,
	type Feed,
	type FeedFrame,
	type Listener,
	type Read,
	type Tags,
	type Transport,
	type View,
	type ViewWindow,
	type Write,
	recordOf,
} from './contracts.js';
import {
	createFormHandle,
	IDLE,
	NO_FORM_SEED,
	rejectSubmission,
	type FormHandle,
	type FormSeed,
} from './form.js';
import {
	checkCacheKey,
	createPersistence,
	persistedRead,
	type Persistence,
	type PersistOptions,
	type Saving,
	type Stored,
} from './persist.js';
import { setHostTimeout, clearHostTimeout, hostDateNow, hostNow } from '../host-task.js';

declare const process: { env: { NODE_ENV?: string } };

export interface ReadSnapshot<T> {
	readonly status: 'pending' | 'ready' | 'error';
	/** The newest confirmed value with pending edits applied. */
	readonly value: T | undefined;
	readonly error: unknown;
	readonly refreshing: boolean;
	readonly stale: boolean;
	/**
	 * For a view, whether the list goes on past the rows shown, so a later
	 * window has rows. Always false for any other read.
	 */
	readonly more: boolean;
	/**
	 * Whether `value` is a provisional value its transport sent ahead of the
	 * reply, shown because the read has no confirmed one. The reply replaces it;
	 * a failed load removes it.
	 */
	readonly preview: boolean;
}

export interface ReadHandle<T> {
	/** Stable between changes, so it can back `useSyncExternalStore`. */
	getSnapshot(): ReadSnapshot<T>;
	/**
	 * Observe the read. With `fetch: false`, restore and observe cached data
	 * without requesting a live value. Other subscribers and explicit requests
	 * can still fetch. Resubscribe to change the option.
	 */
	subscribe(notify: () => void, options?: ReadSubscriptionOptions): () => void;
	refresh(): Promise<void>;
}

export interface ReadSubscriptionOptions {
	readonly fetch?: boolean;
}

export const READ_OPTIONS_ERROR =
	'octane/data: useRead no longer accepts options. Call useReadSnapshot and keep any fetch option.';

const pausedSubscriptions = new WeakMap<ReadHandle<unknown>, ReadHandle<unknown>['subscribe']>();

/** Keep useSyncExternalStore subscribed across renders until the handle or fetch option changes. */
export function pausedSubscription(handle: ReadHandle<unknown>) {
	let subscribe = pausedSubscriptions.get(handle);
	if (!subscribe) {
		subscribe = (notify) => handle.subscribe(notify, { fetch: false });
		pausedSubscriptions.set(handle, subscribe);
	}
	return subscribe;
}

/**
 * What a suspending reader of `handle` waits on: the load in flight, one
 * promise for every caller as `use` requires, or the account's confirmation
 * while the store is fenced.
 */
export function loading(store: DataStore, handle: ReadHandle<unknown>): Promise<void> {
	return internals.get(store)!.loading(handle);
}

/** The write may have reached the server. Its edit stays visible until `settle`. */
export class DataUncertainError extends Error {
	readonly operationId: string;
	constructor(operationId: string, cause: unknown) {
		super('octane/data: the outcome of this write is unknown', { cause });
		this.name = 'DataUncertainError';
		this.operationId = operationId;
	}
}

/** @internal A request that never left this tab, so the server has seen nothing of a write. */
export class UnsentError extends DataError {
	constructor(cause?: unknown, code = 'unsent') {
		super(code);
		this.cause = cause;
	}
}

/** The prerequisite create was refused or never sent, so this queued edit never reached the transport. */
class DependencyError extends UnsentError {
	constructor() {
		super(undefined, 'dependency');
	}
}

/** The store or its account grant has ended. */
export class DataRetiredError extends Error {
	/** A lost owner connection, or an owner aborting work for a revoked grant. */
	declare cause?: 'owner-lost' | 'grant-retired';
	/** The write's ID, when the server may have it: look up its receipt before sending it again. */
	readonly operationId: string | undefined;
	constructor(operationId?: string) {
		super('octane/data: this store has been retired');
		this.name = 'DataRetiredError';
		this.operationId = operationId;
	}
}

interface RetirementSignal extends AbortSignal {
	readonly reason: DataRetiredError | undefined;
}

export interface DataStore {
	readonly retired: boolean;
	/** Aborts once on retirement. Only a failed owner heartbeat sets reason.cause to 'owner-lost'. */
	readonly retirementSignal: RetirementSignal;
	/** A read with no input; a view with no parameters shows its default window. */
	read<O>(read: Read<void, O>): ReadHandle<O>;
	read<R>(view: View<void, any, R>): ReadHandle<R[]>;
	read<I, O>(read: Read<I, O>, input: I): ReadHandle<O>;
	prefetch<I, O>(read: Read<I, O>, input: I): Promise<void>;
	write<I, O>(write: Write<I, O>, input: I): Promise<O>;
	/** A form for a write that declares `form` fields; `key` separates instances, such as rows. */
	form<I, O>(write: Write<I, O>, key?: string): FormHandle<I, O>;
	/** Mark reads with one of these tags or entity names stale; observed ones reload. */
	invalidate(tags: readonly string[]): void;
	/**
	 * Name the outcome of an uncertain write, once a receipt lookup has
	 * established it. For a create whose server assigns IDs, pass the created
	 * record as `value`, or writes waiting on it are refused.
	 */
	settle(operationId: string, confirmed: boolean, value?: unknown): void;
	/**
	 * Take a confirmed value for a read from elsewhere, such as the app's own
	 * live subscription, as if a load had returned it: validated, shared with
	 * other reads of its records, saved, with pending edits still on top. It
	 * supersedes any load, restore or publish started before it. A view needs
	 * the window it was fetched for, so it cannot be published.
	 */
	publish<I, O>(read: Read<I, O>, input: I, value: unknown): Promise<void>;
	/**
	 * Erase one read's confirmed value, in memory and in persistent storage,
	 * and supersede any load or restore in flight. Observers see it pending; it
	 * loads again only when asked. Rejects when storage fails.
	 */
	forget<I, O>(read: Read<I, O>, input: I): Promise<void>;
	/**
	 * End this grant: clear every value and ignore late replies. Later writes,
	 * invalidations and settlements throw. Later reads stay pending without
	 * loading, so a render that still holds this store, such as a React island
	 * that has not yet received its replacement, shows nothing instead of failing.
	 * Memory is cleared at once; the returned promise settles once persistent
	 * storage is cleared, and every call returns the same one.
	 */
	retire(): Promise<void>;
	/** End this local store without erasing the account’s durable cache. */
	dispose(): Promise<void>;
	/**
	 * The confirmed values loaded so far, for a client store to start from.
	 * The text is safe inside `<script type="application/json">`. On a server,
	 * call it once the render is complete, then `retire()` the request's store.
	 */
	dehydrate(): string;
}

export interface DataStoreOptions {
	readonly transport: Transport;
	/** A server store's `dehydrate()` output. */
	readonly seed?: string | null | undefined;
	/** Elapsed milliseconds between writing the seed and opening this store, when known. */
	readonly seedAge?: number | undefined;
	/** On a server, the request's `forms(request).form`; `dehydrate()` carries it to the browser. */
	readonly form?: FormSeed | undefined;
	/**
	 * Save confirmed values to persistent storage, and start reads from them
	 * after a restart. Reads with `persist: false` are left out.
	 */
	readonly persist?: PersistOptions | undefined;
	/** Where feeds connect; `listen(store, feed)` needs one. */
	readonly listen?: Listener | undefined;
	/**
	 * Feeds the page listens to. A store with no `listen`, a server render's,
	 * asks each for its position before its first read, and its seed carries
	 * them, so the browser's feed resumes from before the page's values loaded.
	 */
	readonly feeds?: ReadonlyArray<Feed<void, any>> | undefined;
}

type NewerCopy = (entry: Entry, key?: string) => boolean;

interface FeedInvalidation {
	receivedAt: number;
	lastStart: number | undefined;
	through: number;
	deferred: Set<Entry> | undefined;
	predatesLoad(entry: Entry): boolean;
}

/**
 * @internal What `listen` and `receive` in feeds.ts need of a store. Only they
 * read it, so an app that uses no feed ships none of their code.
 */
export interface StoreInternals {
	readonly listen: Listener | undefined;
	/** Aborts when the store retires. */
	readonly retired: AbortSignal;
	dispose(cause?: 'owner-lost'): Promise<void>;
	/** Where feeds save their cursors, when the store persists. */
	readonly persisted: Persistence | null;
	/** Each feed's position when the server render that seeded this store began. */
	readonly seeded: ReadonlyMap<string, string>;
	invalidate(tags: readonly string[], after?: number, frame?: FeedInvalidation): void;
	/** Tags changed before the seeds and saved values that may hold them were adopted. */
	invalidateSeeds(tags: Iterable<string>, lastStart?: number): void;
	discardSeed(key: string): void;
	dateInvalidations(seq: number, at: number | undefined, oldest: number): boolean;
	beforeInvalidation(tag: string, at: number): boolean;
	readonly entries: ReadonlyMap<string, Entry>;
	/** The reads with a load, restore or publish in flight. */
	readonly inflight: ReadonlySet<Entry>;
	/** The reads, other than views, whose confirmed value selects the record `id`. */
	holding(entity: Entity<any>, id: string): Entry[];
	/** Whether this read can check a change to a different record when its reply arrives. */
	deferOtherRow(entry: Entry, entity: Entity<any>, id: string): boolean;
	selectionKeys(selected: EntitySelection[]): string[];
	/** Whether a view holds the record `id`, or would show `value` or move its rows for it. */
	viewed(entity: Entity<any>, id: string, value?: unknown): boolean;
	/** Apply a record or removal to the views. False means a newer copy supersedes the edit. */
	record(
		entity: Entity<any>,
		id: string,
		value: unknown,
		reload: Set<Entry>,
		overtaken: NewerCopy,
		receivedAt: number,
		frame?: (entry: Entry) => boolean,
	): boolean;
	/** Keep a peer value without answering a later refresh or clearing its error. */
	peerFallback(
		entry: Entry,
		value: unknown,
		at: number,
		attempt: number,
		selected: EntitySelection[],
	): boolean;
	/**
	 * Give a read a new confirmed value; `edited` keeps its load's age and sequence, for a value
	 * changed in part, and otherwise it loaded `age` milliseconds ago, by the shared owner's
	 * request that started at `requestedAt` where one read it.
	 */
	rebase(
		entry: Entry,
		value: unknown,
		edited: false | { before: EntitySelection[]; selected: EntitySelection[] | undefined },
		reload: Set<Entry>,
		age?: number,
		requestedAt?: number,
		newer?: NewerCopy,
		frame?: (entry: Entry) => boolean,
		selected?: EntitySelection[],
		receivedAt?: number,
	): boolean;
	/**
	 * A read's confirmed value as its load returned it, and when the request that read it started;
	 * `null` while it has none, is stale or loading, or is a view, whose rows need their window's bounds.
	 */
	held(entry: Entry): { name: string; input: unknown; value: unknown; at: number } | null;
	/** Called after a server render's seed gives a read its value, with the key a load of it is sent under. */
	onSeed(notify: (entry: Entry, wireKey: string) => void): void;
	/** The entry a reply for this wire key belongs to. */
	wireEntry(key: string): Entry | undefined;
	/** Show a write another tab sent, without sending it. */
	follow(operation: Operation): void;
	operation(id: string): Operation | undefined;
	/** Reserve a distinct sequence for each incoming feed frame or peer write before validation. */
	sequence(): number;
	operationFor(
		id: string,
		write: Write<any, any>,
		input: unknown,
		raw: unknown,
		status: Operation['status'],
		madeSeq?: number,
	): Operation;
	/** Confirm a write another tab sent, with its reply and parsed output. */
	confirm(
		operation: Operation,
		reply: (DataReply & { ok: true }) | undefined,
		output: unknown,
	): void;
	/** Roll back a write another tab sent, which the server refused. */
	remove(operation: Operation): void;
	settleOperation(operation: Operation, confirmed: boolean, value: unknown): void;
	/** Settle each uncertain durable write by its receipt, as a restart does. */
	resettle(): void;
	/**
	 * Called as this store learns a write was applied, with the tags and entity names it affects
	 * reads through, and the reply that said so, unless it was settled without one.
	 */
	onConfirm(notify: (tags: readonly string[], reply: DataReply | undefined) => void): void;
	/** Called after `settle` settles a write here, so other tabs can settle it too. */
	onSettle(notify: (id: string, confirmed: boolean, value: unknown) => void): void;
	/** Show every read as pending, or show them again. */
	fence(on: boolean): void;
	/** What a suspending reader of one of this store's handles waits on. */
	loading(handle: ReadHandle<unknown>): Promise<void>;
	/**
	 * Reload `reload`, then notify the readers of `changed` and of every read a changed record
	 * reached. A reply that predates this change to `names` is treated as overtaken.
	 */
	finish(
		reload: Set<Entry>,
		changed: readonly Entry[],
		names: ReadonlySet<string>,
		after?: number,
	): void;
}

/** @internal */
export const internals = new WeakMap<DataStore, StoreInternals>();

interface SeedEntry {
	readonly name: string;
	readonly version?: string;
	readonly input: unknown;
	readonly value: unknown;
	/** Milliseconds since the value loaded, measured when the seed was written. */
	readonly age: number;
	readonly stale?: boolean;
	readonly span?: Pick<Span, 'start' | 'first' | 'last'> | undefined;
}

/**
 * The part of a view's full order an entry holds: every record from `first` to
 * `last` in that order, where `first` sits at position `start`. A null `last`
 * means the window reaches the end of the list. A null `first` means the span
 * starts at the top or, when `start` is positive, holds no records.
 */
interface Span {
	readonly start: number;
	readonly first: unknown;
	readonly last: unknown;
	/**
	 * Whether the span has already been reloaded once for rows or related records it lacks, so
	 * a list that shrank cannot loop.
	 */
	reloaded: boolean;
	/**
	 * Whether the load had records removed since it was read, which the view leaves out, or the
	 * reply of a write that may have changed ones edited since. Only the server knows whether one
	 * was added back, or which change came last, so the view reloads.
	 */
	omitted: boolean;
	/** Whether the view's last evaluation found rows past its window, or the span goes on past its rows. */
	more: boolean;
	/**
	 * The view's index into the shared records: every confirmed record within
	 * the span, by ID. Evaluating the view reads these and the records pending
	 * edits touch, never the whole table.
	 */
	readonly rows: Map<string, unknown>;
	/**
	 * For a view with relations, the related records its load's rows pointed at, by `name\nid`,
	 * with false for a join missing from an explicit refresh. A row pointing elsewhere has changed since.
	 */
	readonly asked: ReadonlyMap<string, boolean>;
}

interface StoredRecord {
	readonly value: unknown;
	/** Owner request start, write dispatch, or feed arrival order. */
	readonly origin: number | Change | ((entry: Entry) => boolean) | undefined;
	/** Store sequence of the load or write that produced the value. */
	readonly seq: number;
	/** Receipt before validation for feed records, otherwise the store sequence. */
	readonly receivedAt: number;
	/** The last change a write or a feed made to the record, kept when a load brings a newer copy. */
	readonly change: Change | undefined;
}

/**
 * When this store confirmed a change to a record, or its removal: its sequence then, and the
 * time, which orders other tabs' values.
 */
interface Change {
	readonly seq: number;
	readonly at: number;
	/** A write dispatched after a refresh may safely supersede the record it read. */
	readonly madeSeq?: number;
	readonly after?: number | undefined;
}

interface Startup {
	readonly promise: Promise<void>;
	readonly wake: () => void;
	pending: boolean;
	live: boolean;
	restored: boolean;
}

interface Recheck {
	collisions: number;
	rows: number;
	types: Map<
		string,
		{
			/** Undefined when an invalidation covers the whole type. */
			ids: Set<string> | undefined;
			unchanged: Set<string>;
			lastStart: number;
			mayAdd: boolean;
		}
	>;
}

/** @internal */
export interface Entry {
	readonly read: Read<any, any>;
	readonly input: unknown;
	readonly key: string;
	readonly subscribers: Set<() => void>;
	/** Subscribers that retain the entry and receive updates without requesting a load. */
	paused: number;
	readonly handle: ReadHandle<any>;
	/** The read's tags for this input. */
	readonly tags: readonly string[];
	base: unknown;
	hasBase: boolean;
	/** Entity names the confirmed value selects. */
	names: Set<string>;
	/** Changes to entity types the current load may select for the first time. */
	missed?:
		| Map<string, { seq: number; lastStart: number; ids: Set<string> | undefined; mayAdd: boolean }>
		| 'all'
		| undefined;
	missedRows?: number;
	/** Whether a new reader can keep a reply that may predate an edit. */
	deferred?: 'keep' | 'unobserved' | 'restart' | undefined;
	/** Excess record IDs on a recheck, or type names after history overflow. */
	overflow?: Uint32Array | undefined;
	/** Bounded edits during an overflow recheck, only for types earlier replies selected. */
	rechecking?: Recheck | undefined;
	/** An uncertain list stays under review across requests until a new value replaces it. */
	recovery?: { changed: boolean; timer: unknown } | undefined;
	/** When `base` loaded, as far as its age goes: never before this tab asked for it. */
	fetchedAt: number;
	/**
	 * When the shared owner started the read or confirmed the write supplying this prefetch.
	 * Values from elsewhere use `fetchedAt` to order them among tabs' copies.
	 */
	requestedAt: number | undefined;
	/**
	 * The millisecond after this store last found the value outdated: a value another tab's request
	 * started before then, even in the same millisecond, may be outdated too. A load sent since then
	 * clears it once it lands. A dated peer value uses its own order but leaves
	 * this limit in place for a later local replacement.
	 */
	invalidatedAt: number;
	/** A peer read after this owner change can satisfy the reload even if it failed or paused. */
	reloadAfter: number | undefined;
	/** Owner confirmation time when a write supplies this prefetch's current attempt. */
	writeAt: number | undefined;
	/** First millisecond a peer request can include this reader's local change. */
	peerSince: number;
	/** Store sequence when the load that produced `base` started. */
	baseSeq: number;
	/** Store sequence of the last explicit forget. Expiry does not count. */
	forgetSeq: number;
	error: unknown;
	stale: boolean;
	/** Whether an observer has seen `base`. A value loaded for a reader that had not mounted yet is not reloaded when it mounts. */
	served: boolean;
	attempt: number;
	/** The latest call sharing a refresh, its reply, and the request the replica sent. */
	refresh: RefreshOrder | null;
	/** A late event may supply a fallback but cannot erase this failure. */
	failedRefresh: RefreshOrder | null;
	inflight: Promise<void> | null;
	abort: AbortController | null;
	keepTimer: unknown | undefined;
	expireTimer: unknown | undefined;
	/** The newest preview, null before one arrives, or undefined after a deferred record edit. */
	preview: { readonly value: unknown } | null | undefined;
	/** The load a `prefetch` waits on, which a read that cancels then leaves running. */
	wanted: Promise<void> | null;
	/** A suspended reader waiting for validation has not mounted or seen the value yet. */
	first?:
		{ work: Promise<void>; promise: Promise<void>; ready: Promise<void>; wake(): void } | undefined;
	/** The oldest outstanding offer from another tab while a prefetch changes hands. */
	pendingOffer?: { at: number; answer(): void } | undefined;
	snapshot: ReadSnapshot<any> | null;
	/** A view entry's span; null for a read and for a view with no value. */
	span: Span | null;
	/** A promise identifies the current restore, including when a live reader joins it. */
	storage: 'unchecked' | 'checked' | Promise<void>;
	/** A concurrent first read can use a restored value. A refresh waits for a live result. */
	startup: Startup | null;
	/** The last projection of a read's value, so an unchanged one keeps its identity. */
	projected: { base: unknown; parts: Map<unknown, unknown>; value: unknown } | null;
	/** Newer copies still projected by this read after their last view left. */
	retained: Map<string, StoredRecord> | null;
	/** For a view with relations, the keys of `joining` it is listed under. */
	related: readonly string[];
}

/** @internal */
export interface Operation {
	readonly id: string;
	readonly write: Write<any, any>;
	/** The validated input the optimistic edit uses. */
	input: unknown;
	/** What the caller passed, which is what the server validates. */
	raw: unknown;
	entityId: string;
	draft: unknown;
	/** A create's hold on later writes to its record; settles when the create does. */
	gate: { promise: Promise<void>; resolve(): void; reject(error: unknown): void } | null;
	status: 'pending' | 'uncertain' | 'confirmed';
	/** Store sequence when the write was made here, then when it was sent, or announced by another tab. */
	madeSeq: number;
	/** The last owner request start before a peer write was sent. Older owners supply no proof. */
	after?: number;
	/** At confirmation a refreshed read already held a newer copy. */
	overtaken?: boolean;
	/** Store sequence when the write was confirmed; values loaded later include it. */
	settledSeq: number;
}

/** @internal A masked read. An ordinary pending read has its own snapshot. */
export const HIDDEN: ReadSnapshot<any> = {
	status: 'pending',
	value: undefined,
	error: undefined,
	refreshing: false,
	stale: false,
	more: false,
	preview: false,
};

/** What a retired store's reads wait on: nothing will arrive. */
const NEVER = new Promise<void>(() => {});
const RETIRED_HANDLE: ReadHandle<any> = {
	getSnapshot: () => HIDDEN,
	subscribe: () => () => {},
	refresh: () => NEVER,
};

const RETIRED_FORM: FormHandle<any, never> = {
	getSnapshot: () => IDLE,
	subscribe: () => () => {},
	hidden: () => [],
	submit: (source) => rejectSubmission(source, new DataRetiredError()),
};

/** How many removals a store remembers, for values read before them that are still to arrive. */
const REMOVALS = 1024;

/** A server-side cap also applies; this bounds what one write asks for. */
const MAX_REFRESH = 8;

/** Rows a view loads either side of what it shows, so small moves need no reload. */
const MARGIN = 20;

const EMPTY: readonly unknown[] = [];
const NO_VIEWS: ReadonlySet<never> = new Set();
const NO_KEYS: ReadonlyMap<string, boolean> = new Map();

const isView = (read: Read<any, any>): read is View<any, any> => 'view' in read;

/** The window a view entry shows, from its input. */
function shown(entry: Entry): { offset: number; limit: number } {
	const window = (entry.input ?? {}) as ViewWindow;
	return {
		offset: window.offset ?? 0,
		limit: window.limit ?? (entry.read as View<any, any>).view.limit,
	};
}

/** A contract's tags for one input. */
function tagsFor(tags: Tags<any>, input: unknown): readonly string[] {
	return typeof tags === 'function' ? tags(input) : tags;
}

/**
 * What a load asks the server for. A view asks for its window plus a margin
 * either side, and one row more, which says whether the list ends inside it.
 */
function wireInput(entry: Entry): unknown {
	if (!isView(entry.read)) return entry.input;
	const { offset, limit } = shown(entry);
	// The margins give way to the view's cap; the window itself never does, so the server refuses it.
	const start = Math.max(0, offset - Math.min(MARGIN, Math.max(0, entry.read.view.max - limit)));
	const asked = offset - start + limit;
	const count = Math.max(asked, Math.min(entry.read.view.max, asked + MARGIN + 1));
	return { ...(entry.input as object), offset: start, limit: count };
}

/** Whether two rows show the same fields, so an unchanged view keeps its array. */
function sameRow(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
	const keys = Object.keys(a);
	if (keys.length !== Object.keys(b).length) return false;
	return keys.every((key) => Object.is((a as any)[key], (b as any)[key]));
}

/** Compare confirmed read outputs only when a bundled refresh and a newer full value raced. */
export function sameWireValue(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	try {
		return devalue.stringify(a) === devalue.stringify(b);
	} catch {
		// A custom transport can return objects the wire codec cannot represent.
		return false;
	}
}

/** Canonicalize object field order while retaining the types and references used on the wire. */
const keyEncoding: NonNullable<Parameters<typeof devalue.stringify>[2]> = {
	operations: {
		shapeOf(value) {
			const shape = devalue.defaultStringifyOperations.shapeOf(value);
			if (shape.kind === 'plain' || shape.kind === 'null-proto') shape.keys.sort();
			return shape;
		},
	},
};

/** `value` with its entity ID changed from `from` to `to`, copied; other values unchanged. */
function renameId(entity: Entity<any>, value: unknown, from: string, to: string): unknown {
	return value !== null && typeof value === 'object' && (value as any)[entity.key] === from
		? { ...value, [entity.key]: to }
		: value;
}

/** @internal Reads and feed cursors use the same key format. A new cursor cannot cover old cached reads. */
export function entryKey(name: string, input: unknown): string {
	const encoded =
		input === undefined ? 'undefined' : devalue.stringify(input, undefined, keyEncoding);
	return `${name}\nwire:${encoded}`;
}

/**
 * A key for `input` that is cheap to make and, like `entryKey`, equal only for
 * equal inputs: for a missing input, a primitive, or a plain object of
 * primitives, with its keys sorted as `entryKey` sorts them. `null` for anything else, which only
 * `entryKey` encodes. -0 and non-finite numbers are left out, since they
 * print as other values.
 */
function lookupKey(input: unknown): string | null {
	if (input === undefined) return '';
	if (input === null || typeof input !== 'object') return lookupValue(input);
	// `entryKey` encodes a null-prototype object apart from a plain one; it alone handles them.
	if (Object.getPrototypeOf(input) !== Object.prototype) return null;
	const keys = Object.keys(input).sort();
	let key = '{';
	for (const name of keys) {
		const value = lookupValue((input as Record<string, unknown>)[name]);
		if (value === null) return null;
		key += `${JSON.stringify(name)}:${value},`;
	}
	return key;
}

function lookupValue(value: unknown): string | null {
	if (typeof value === 'string') return JSON.stringify(value);
	if (typeof value === 'boolean' || value === null) return String(value);
	if (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0))
		return String(value);
	return null;
}

/** @internal Keep the SSR seed format readable across client and server releases. Server feeds take no parameters. */
export function seedCursorKey(feedName: string): string {
	return feedName + '\nundefined';
}

/** @internal Copy-on-write replacement of the arrays and objects named in `replace`. */
export function rewrite(value: unknown, replace: Map<unknown, unknown>): unknown {
	if (replace.has(value)) return replace.get(value);
	if (value === null || typeof value !== 'object') return value;
	const array = Array.isArray(value);
	const prototype = Object.getPrototypeOf(value);
	if (!array && prototype !== Object.prototype && prototype !== null) return value;
	let copy: any;
	for (const key of Object.keys(value)) {
		const item = (value as any)[key];
		const next = rewrite(item, replace);
		if (next !== item) (copy ??= array ? (value as unknown[]).slice() : { ...value })[key] = next;
	}
	return copy ?? value;
}

/**
 * @internal When the shared owner's request behind a read's reply started, or
 * when the owner heard that a write was applied. A feed frame records the
 * last start before it. A reload carries that bound on its own signal, so
 * only the request for that change may join a later read. A first load's
 * promise records the local start until the owner supplies an exact date.
 * A replica publication records its start to compare with the owner's frame receipt.
 */
export const requestTimes = new WeakMap<
	DataReply | FeedFrame | AbortSignal | Promise<void>,
	number
>();

/** A publication can replace an unsent request, leaving no owner ID to order feed frames. */
export function frameTime(): number {
	return typeof performance === 'object' && Number.isFinite(performance.timeOrigin)
		? performance.timeOrigin + hostNow()
		: hostDateNow();
}

interface FeedReceipt {
	receivedAt: number;
	through: number | null;
	ordinal: number | undefined;
	editOrdinal: number;
}

interface RefreshOrder {
	recheck: boolean;
	/** Receipt of the saved feed value, independent of the attempt that adopts it. */
	fallbackFrame?: FeedReceipt | undefined;
	/** Protect this reply from frames pulled during its recheck, even after another failure. */
	failedRecheck?: RefreshOrder;
	finishedAt?: number;
	publishedAt?: number;
	start: number;
	finish: number;
	id: number;
	requestedAt?: number;
}

function predatesRefresh(
	write: Change | Operation | undefined,
	order: RefreshOrder | null,
): boolean {
	return (
		!!order &&
		((write?.madeSeq ?? 0) < order.start ||
			(write?.after !== undefined && write.after < (order.requestedAt ?? 0)))
	);
}

/** @internal */
export function recordKey(entity: Entity<any>, id: string): string {
	return `${entity.name}\n${id}`;
}

/** Prefetch callers can follow a replacement without asking the owner for a fresh request. */
interface Prefetch {
	promise: Promise<void>;
	fallbackSince: number | undefined;
	replace: ((next?: Promise<void>) => void) | undefined;
	/** One immediate retry, then one check for additions a custom selector could miss. */
	discovery: 'replaced' | 'collect' | 'verify' | 'checking' | 'stale' | undefined;
	/** Only this prefetch kept the cached value's replacement running. */
	idle?: boolean | undefined;
}

const prefetches = new WeakMap<Promise<void>, Prefetch>();
const prefetchedRestores = new WeakSet<Promise<void>>();

/** @internal A prefetch waiting for a live request or its replacement. */
export function pendingPrefetch(entry: Entry, work = entry.inflight) {
	return work ? prefetches.get(work) : undefined;
}

/** A view or an inferred selector declares all its entity types before the first reply. */
function excludes(read: Read<any, any>, names: string | readonly string[]): boolean {
	const matches = (name: string) =>
		typeof names === 'string' ? names === name : names.includes(name);
	if (!isView(read)) {
		const entity = inferredEntity(read);
		return !!entity && !matches(entity.name);
	}
	const { of, joins } = read.view;
	return !matches(of.name) && !joins.some(([, entity]) => matches(entity.name));
}

/** @internal Let a custom selector see a reply even if unrelated changes keep arriving. */
export function deferEntityChange(entry: Entry, names: string | readonly string[]): boolean {
	// A refresh owns its request even after the last subscriber leaves.
	if (entry.abort && pendingRefresh(entry)) return false;
	// Don't defer an observed load after the list expires unless a paced
	// retry will already check the edit, even if this load never answers.
	const observed = !entry.hasBase && entry.subscribers.size > entry.paused;
	if (entry.recovery && ((!observed && entry.inflight) || entry.recovery.timer !== undefined))
		return true;
	const waiting = entry.abort && pendingPrefetch(entry);
	if (!waiting) return false;
	if (isView(entry.read)) return excludes(entry.read, names);
	if (excludes(entry.read, names)) return true;
	// A subscriber without a value needs the same immediate restart
	// whether or not a prefetch joined its request. Otherwise, restart
	// once and check for later additions when the replacement replies.
	if (!observed && waiting.discovery && waiting.discovery !== 'replaced') return true;
	waiting.discovery = 'collect';
	return false;
}

/** Even a removal can change which row a server-ordered read returns. */
function rememberMembershipChange(entry: Entry): void {
	if (entry.recovery) entry.recovery.changed = true;
	const waiting = pendingPrefetch(entry);
	if (waiting?.discovery === 'replaced' || waiting?.discovery === 'collect')
		waiting.discovery = 'verify';
	else if (waiting?.discovery === 'checking') waiting.discovery = 'stale';
}

/** @internal Whether a deferred edit hid a preview that callers need to know about. */
export function hidePreview(entry: Entry, reload: Set<Entry>): boolean {
	if (!entry.missed) return false;
	// A preview can omit types and rows. Don't leave a subscriber waiting
	// for a stalled request after a change makes its preview unsafe.
	if (entry.snapshot?.preview && entry.subscribers.size > entry.paused) {
		reload.add(entry);
		return false;
	}
	// A cached value can expire before the reply arrives.
	const hidden = !entry.hasBase && !!entry.preview;
	entry.preview = undefined;
	return hidden;
}

// A supplied value only needs to check the types it selects after validation.
function validatingValue(entry: Entry): boolean {
	return !entry.abort && entry.inflight !== entry.storage;
}

// Share one Bloom filter across this request's types after the exact history
// fills. A missing bit rules out an edit. Widen the filter from 32 to 128 KiB
// on a possible collision. Use four projections of the FNV-1a hash of the key.
function overflowMatch(entry: Entry, key: string, add = false): boolean {
	const bits = (entry.overflow ??= new Uint32Array(entry.rechecking?.collisions ? 32768 : 8192));
	return filterMatch(bits, key, add);
}

function filterMatch(bits: Uint32Array, key: string, add: boolean): boolean {
	let hash = 2166136261;
	for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
	for (let i = 0; i < 4; i++) {
		const bit = hash >>> (bits.length === 8192 ? 14 : 12);
		const word = bit >>> 5;
		const mask = 1 << (bit & 31);
		if (add) bits[word] = bits[word]! | mask;
		else if (!(bits[word]! & mask)) return false;
		hash = Math.imul(hash, 16777619);
	}
	return true;
}

// Keep type invalidations distinct from edits to individual records. An
// unrelated record can affect membership without making a selected row unsafe.
function overflowEdit(entry: Entry, name: string, id: string | undefined, mayAdd: boolean): void {
	if (id === undefined) overflowMatch(entry, 'type:' + name, true);
	else {
		overflowMatch(entry, (mayAdd ? 'put:' : 'remove:') + name, true);
		overflowMatch(entry, 'row:' + name + ':' + id, true);
	}
}

/** @internal Order local writes by receipt here and shared reads by their owner's start time. */
export function rememberMissed(
	entry: Entry,
	name: string,
	seq: number,
	lastStart = Infinity,
	id?: string,
	mayAdd = false,
	rowOnly = false,
): void {
	if (excludes(entry.read, name)) return;
	if (entry.subscribers.size === entry.paused) {
		if (id !== undefined && (!entry.hasBase || entry.names.has(name))) entry.deferred = 'restart';
		else entry.deferred ??= 'unobserved';
	}
	// For a previously unselected type, check removals on a nonempty
	// reply. An empty or failed reply can still take a newer peer.
	if (mayAdd || (id !== undefined && (entry.names.has(name) || entry.recovery)))
		rememberMembershipChange(entry);
	const check = entry.rechecking;
	const lookup = check?.types.get(name);
	if (id === undefined && lookup) {
		// Keep tracking this type on the next check even if this reply omits it.
		lookup.ids = undefined;
		lookup.lastStart = Infinity;
	} else if (id !== undefined && check && lookup?.ids) {
		// Move a known candidate to the exact edits, even after overflow.
		if (lookup.unchanged.delete(id)) lookup.ids.add(id);
		else if (!lookup.ids.has(id)) {
			if (check.rows >= 4096) {
				overflowMatch(entry, 'row:' + name + ':' + id, true);
			} else {
				lookup.ids.add(id);
				check.rows++;
			}
		}
		lookup.lastStart = Math.max(lookup.lastStart, lastStart);
		lookup.mayAdd ||= mayAdd;
	}
	if (!entry.missed) entry.missedRows = 0;
	const missed = (entry.missed ??= new Map());
	if (missed === 'all') {
		if (!lookup) overflowEdit(entry, name, id, mayAdd);
		return;
	}
	const prior = missed.get(name);
	// A tag concerns the entire type. Record edits can leave a lookup
	// for another ID alone. Bound both histories across this request.
	const ids =
		(!entry.abort && !rowOnly) || id === undefined
			? undefined
			: prior
				? prior.ids
				: new Set<string>();
	if (ids && id !== undefined && !ids.has(id)) {
		if (rowOnly && (entry.missedRows ?? 0) >= 512) {
			overflowMatch(entry, 'type:' + name, true);
			return;
		}
		ids.add(id);
		entry.missedRows = (entry.missedRows ?? 0) + 1;
	}
	if ((!prior && missed.size >= 512) || (entry.missedRows ?? 0) > 512) {
		if (validatingValue(entry)) overflowMatch(entry, 'type:' + name, true);
		else {
			// Even the first reply can rule out unrelated edits. Include
			// names seen before, at and after the history filled.
			for (const [type, change] of missed) {
				if (change.ids) for (const row of change.ids) overflowEdit(entry, type, row, change.mayAdd);
				else overflowEdit(entry, type, undefined, false);
			}
			overflowEdit(entry, name, id, mayAdd);
			entry.missed = 'all';
		}
		return;
	}
	missed.set(name, {
		seq: Math.max(prior?.seq ?? 0, seq),
		lastStart: Math.max(prior?.lastStart ?? 0, lastStart),
		ids,
		mayAdd: mayAdd || !!prior?.mayAdd,
	});
}

/** A reply can select an entity the cached value did not. */
function rememberTags(
	entry: Entry,
	tags: readonly string[],
	seq: number,
	lastStart?: number,
): void {
	if (!entry.inflight || !entry.read.entities || !tags.length || excludes(entry.read, tags)) return;
	// A supplied value can select a new type. Check its actual selection
	// after validation instead of discarding it on an unrelated tag.
	if (validatingValue(entry)) {
		if (!pendingPrefetch(entry)) return;
	} else rememberMembershipChange(entry);
	for (const tag of tags) rememberMissed(entry, tag, seq, lastStart);
}

/** @internal Refreshes always ask the owner for a new request. A replacement takes over the wait. */
export const refreshes = new WeakMap<
	AbortSignal | Promise<void>,
	{
		sent: boolean;
		order: RefreshOrder;
		confirmed: RefreshOrder | null;
		fallback?:
			| {
					value: unknown;
					selected: EntitySelection[];
					keys?: Set<string> | undefined;
					edited?: Map<string, number>;
					/** Only a whole replacement supplies an arrival for every row. */
					receivedAt?: number | undefined;
					seq: number;
					newer: (entry: Entry) => boolean;
			  }
			| undefined;
		replace(replacement?: Promise<void>): void;
	}
>();

/** @internal Loads have an abort signal. A publication that takes over a refresh is tracked by its promise. */
export function pendingRefresh(entry: Entry) {
	const key = entry.abort?.signal ?? entry.inflight;
	return key && refreshes.get(key);
}

/** @internal A reply enters the shared table before the load finishes. Until then
 * another pending refresh still protects the last confirmed value. */
export function confirmedRefresh(entry: Entry) {
	const order = entry.refresh;
	if (!order || order.finish || entry.baseSeq === entry.attempt || entry.baseSeq >= order.start)
		return order;
	return pendingRefresh(entry)?.confirmed ?? null;
}

function waitForRefresh(
	entry: Entry,
	work: Promise<void>,
	previous?: ReturnType<typeof pendingRefresh>,
	signal?: AbortSignal,
): Promise<void> {
	let replace!: (next?: Promise<void>) => void;
	const promise = new Promise<void>((resolve, reject) => {
		replace = resolve;
		work.then(resolve, reject);
	});
	// A replacement inherits the last successful boundary and any frame
	// waiting behind it. Only success may discard that frame.
	const confirmed = previous ? previous.confirmed : entry.refresh;
	const saved = previous?.order ?? entry.failedRefresh ?? entry.refresh;
	if (signal)
		entry.refresh = {
			start: entry.attempt,
			finish: 0,
			id: Infinity,
			recheck: !!(previous?.order.finish || previous?.order.recheck),
			fallbackFrame: saved?.fallbackFrame,
		};
	refreshes.set(signal ?? promise, {
		order: entry.refresh!,
		sent: !signal,
		replace,
		confirmed,
		fallback: previous?.fallback,
	});
	return promise;
}

/**
 * @internal Replies, previews and feed frames whose values the shared owner
 * validated with this build's schemas, so the store adopts them as they came.
 */
export const validatedReplies = new WeakSet<object>();
/** Whether the shared owner validated `value`, a reply, preview or feed frame. */
export const ownerValidated = (value: unknown): boolean =>
	typeof value === 'object' && value !== null && validatedReplies.has(value);

/** @internal The start a request must follow, or the start of a joined reply.
 * On a marked request, null means the owner explicitly confirmed it did not join. */
export const invalidatedReads = new WeakMap<AbortSignal | DataReply, number | null>();

/** How a store saves: its own persistence, or one a replica forwards to its owner. */
export type PersistenceFactory = (
	collect: (key: string) => Saving | null | undefined,
	inUse: (key: string) => boolean,
) => Persistence;

/** Whether two values of one read select the same records in the same places. */
function sameRecords(before: EntitySelection[], after: EntitySelection[]): boolean {
	return (
		before.length === after.length &&
		before.every(({ entity, source }, at) => {
			const next = after[at]!.source;
			if (after[at]!.entity !== entity || Array.isArray(source) !== Array.isArray(next))
				return false;
			if (!Array.isArray(source)) return entity.id(source) === entity.id(next);
			return (
				source.length === next.length &&
				source.every(
					(item, index) => item === next[index] || entity.id(item) === entity.id(next[index]),
				)
			);
		})
	);
}

/** @internal */
export function selections(read: Read<any, any>, value: unknown): EntitySelection[] {
	const selected = read.entities ? read.entities(value) : [];
	return Array.isArray(selected) ? selected : [selected];
}

// Keep the constructor hook out of DataStoreOptions. Callers also use that
// shared options type when building replicas, which observe a different event.
type StoreOptions = DataStoreOptions & {
	/** @internal */
	readonly [onDataEvent]?: ((event: 'read_dispatched') => void) | undefined;
};

export function createDataStore(options: StoreOptions): DataStore {
	return createStore(options);
}

/** @internal A replica forwards persistence and handles cancellation through its transport. */
export function createStore(
	options: StoreOptions,
	forwarded?: PersistenceFactory,
	pausedReply?: (entry: Entry, value: unknown, at: number, signal: AbortSignal) => void,
	onInvalidate?: (seq: number) => void,
	contracts?: readonly (Read<any, any> | Write<any, any> | Feed<any, any>)[],
): DataStore {
	if (options.persist) checkCacheKey(options.persist.key);
	const { transport, [onDataEvent]: observe } = options;
	const entries = new Map<string, Entry>();
	const seeds = new Map<string, SeedEntry>();
	let staleSeedTags: Set<string> | undefined;
	let seedsStale = false;
	/** For each saved value being restored, the tags invalidated since it was asked for. */
	const restoring = new Set<Set<string>>();
	/** Created records' operation IDs, by entity, mapped to the IDs their servers assigned. */
	const assigned = new Map<string, string>();
	const parsed = options.seed
		? (devalue.parse(options.seed) as {
				reads: SeedEntry[];
				versioned?: SeedEntry[];
				form: FormSeed;
				cursors?: Array<[string, string]>;
			})
		: null;
	const seedAge = options.seedAge ?? 0;
	if (!Number.isFinite(seedAge) || seedAge < 0) throw new RangeError('Invalid seed age');
	const seedTime = parsed ? hostNow() : 0;
	for (const seed of parsed?.reads ?? []) seeds.set(entryKey(seed.name, seed.input), seed);
	if (Array.isArray(parsed?.versioned)) {
		for (const seed of parsed.versioned) {
			if (seed?.version) seeds.set(entryKey(seed.name, seed.input), seed);
		}
	}
	const formSeed = options.form ?? parsed?.form ?? NO_FORM_SEED;
	/** A refused submission's outcome goes to the first form that matches it, once. */
	let formOutcome = formSeed;
	const forms = new Map<string, FormHandle<any, any>>();
	const queues = new Map<string, Promise<unknown>>();
	/** Confirmed records that views have loaded, by entity name and then ID. */
	const records = new Map<string, Map<string, StoredRecord>>();
	/**
	 * Records removed lately, by `name\nid`. Their shared records are gone, so this is what
	 * keeps a view from showing one again from a value read before its removal.
	 */
	const removed = new Map<string, Change>();
	/** The entries holding a view's span, by entity name. */
	const views = new Map<string, Set<Entry>>();
	/**
	 * The reads, other than views, that show an entity's records: by `name\nid`, those whose
	 * confirmed value selects that record, and by `name`, those that select a list of the entity,
	 * which a created record joins.
	 */
	const selecting = new Map<string, Entry | Set<Entry>>();
	/**
	 * The views that show a record through a relation, by the related record's `name\nid`: those
	 * holding a row that points at it, shown or in the margin, whether or not the store holds
	 * that record.
	 */
	const joining = new Map<string, Entry | Set<Entry>>();
	/** Each joined row's own record, so a row made of the same objects is shown again as it is. */
	const joinedFrom = new WeakMap<object, unknown>();
	const inflight = new Set<Entry>();
	/** Reads a change to a shared record or an edit has reached, until `commitReached` commits them. */
	const reached = new Set<Entry>();
	/** The store sequence of the last change `finish` applied to each entity. */
	const touched = new Map<string, number>();
	let operations: Operation[] = [];
	let sequence = 0;
	let peerChanges:
		Map<string, { seq: number; since: number; confirmedAt: number | undefined }> | undefined;
	type PeerName = { users: number; since: number };
	let retainedNames: Map<string, PeerName> | undefined;
	let recentNames: Set<string> | undefined;
	let droppedNames: Uint32Array | undefined;
	let peerOverflowSince = 0;
	let peerOverflowSeq = 0;
	let latestPeerChange = 0;
	// A read can discover an entity name only after its reply validates.
	type Invalidation = { seq: number; at: number | undefined; local: number; until: number };
	let invalidations: Map<string, Invalidation> | undefined;
	let retired = false;
	/** Reads show nothing until the account is confirmed, as a retired store's do. */
	let fenced: { readonly lifted: Promise<void>; lift(): void } | null = null;
	const retiring = new AbortController();
	/** A replica's way to tell other tabs a write was settled here. */
	let settled: ((id: string, confirmed: boolean, value: unknown) => void) | null = null;
	/** A replica's way to date a write against the requests of other tabs. */
	let applied: ((tags: readonly string[], reply: DataReply | undefined) => void) | null = null;
	/** The feeds' positions a server render took before its first read, for its seed. */
	const cursors: Array<[string, string]> = [];
	const positions =
		options.feeds?.length && !options.listen && !options.seed
			? Promise.all(
					options.feeds.map((feed) =>
						Promise.resolve()
							.then(() => {
								// Position probes bypass request(), which waits on these probes itself.
								assertLive();
								if (process.env.NODE_ENV !== 'production') {
									const s = inspection(store);
									// Position probes share the retirement signal, not an individual request ID.
									s?.link(retiring.signal, {});
									s?.emit({
										type: 'dispatch',
										kind: 'position',
										name: feed.name,
										input: undefined,
										forwarded: !!forwarded,
									});
									assertLive();
								}
								return transport(
									{ kind: 'position', name: feed.name, input: undefined },
									// A retired render, cancelled or failed, stops asking.
									retiring.signal,
								);
							})
							.then(
								(reply) => {
									const { ok } = reply;
									if (process.env.NODE_ENV !== 'production')
										inspection(store)?.emit({
											type: 'outcome',
											kind: 'position',
											name: feed.name,
											status: ok ? 'success' : 'refused',
											reply,
										});
									if (ok && typeof reply.value === 'string') {
										cursors.push([seedCursorKey(feed.name), reply.value]);
									}
								},
								// Without a position the browser's feed starts from its connection.
								(error) => {
									if (process.env.NODE_ENV !== 'production')
										inspection(store)?.emit({
											type: 'outcome',
											kind: 'position',
											name: feed.name,
											status: retired ? 'cancelled' : 'failed',
											error,
										});
								},
							),
					),
				)
			: null;
	let retirement: Promise<void> | null = null;
	let disposal: Promise<void> | null = null;
	const persisted = options.persist
		? (forwarded ?? ((collect, inUse) => createPersistence(options.persist!, collect, inUse)))(
				saving,
				(key) => !!entries.get(key)?.subscribers.size,
			)
		: null;
	const durable = new Set(options.persist?.journal?.writes);
	if (options.persist?.journal) void recover(options.persist.journal);

	/** What persistent storage keeps for an entry: its confirmed value, never a pending edit. */
	function saving(key: string) {
		const entry = entries.get(key);
		// A direct read replacement may have no invalidation tags. After eviction its older
		// copy has to be deleted before a cursor can advance past the missing replacement.
		if (!entry) return null;
		if (!entry.read.persist) return undefined;
		if (!entry.hasBase) return null;
		const { span } = entry;
		const stored: Stored = {
			value: span ? confirmedRows(entry) : entry.base,
			savedAt: entry.fetchedAt,
			stale: entry.stale,
			span: span && { start: span.start, first: span.first, last: span.last },
			tags: [...entry.tags, ...entry.names],
		};
		return { stored, read: persistedRead(entry.read), requestedAt: entry.requestedAt };
	}

	/** Save an entry once its confirmed value changes; a view's change is every view's of its entity. */
	function save(entry: Entry): void {
		if (!persisted) return;
		if (!isView(entry.read)) persisted.mark(entry.key);
		else for (const view of viewEntries(entry.read.view.of.name)) persisted.mark(view.key);
	}

	/** The confirmed records within a view's span, in its order, each with its confirmed related records. */
	function confirmedRows(entry: Entry): unknown[] {
		const { compare, joins } = (entry.read as View<any, any>).view;
		const rows = [...entry.span!.rows.values()].sort(compare);
		if (joins.length === 0) return rows;
		const confirmed = (entity: Entity<any>, id: string) => relatedRecord(entry, entity, id);
		return rows.map((row) => joinRow(joins, row, confirmed));
	}

	/**
	 * A view's row as it is shown: the record with, under each relation's name, the record
	 * `find` gives for its key. A related record that shows what `was` shows is taken from
	 * `was`, so a row whose parts are unchanged has the fields of the row before it.
	 */
	function joinRow(
		joins: View<any, any>['view']['joins'],
		row: any,
		find: (entity: Entity<any>, id: string) => unknown,
		was?: any,
	): unknown {
		const joined = { ...row };
		for (const [name, entity, key] of joins) {
			const related = row[key] == null ? undefined : find(entity, String(row[key]));
			joined[name] = was !== undefined && sameRow(was[name], related) ? was[name] : related;
		}
		return joined;
	}

	/** An empty join hides older copies only in this window. Later edits still reach it. */
	function relatedRecord(entry: Entry, entity: Entity<any>, id: string): unknown {
		const record = records.get(entity.name)?.get(id);
		if (record && entry.span!.asked.get(recordKey(entity, id)) === false) {
			const { origin } = record;
			if (typeof origin === 'object' && predatesRefresh(origin, confirmedRefresh(entry)))
				return undefined;
			if (typeof origin === 'number' && entry.requestedAt !== undefined) {
				if (origin <= entry.requestedAt) return undefined;
			} else if (record.seq <= entry.baseSeq || (typeof origin === 'function' && origin(entry))) {
				return undefined;
			}
		}
		return record?.value;
	}

	/** A record as `entry` shows it: the shared copy with every outstanding edit applied. */
	function latest(entry: Entry, entity: Entity<any>, id: string): unknown {
		let value = relatedRecord(entry, entity, id);
		for (const operation of operations) {
			const { effect } = operation.write;
			if (effect?.entity.name !== entity.name || operation.entityId !== id) continue;
			if (!shows(operation, entry)) continue;
			if (effect.kind === 'remove') value = undefined;
			else if (effect.kind === 'create') value ??= operation.draft;
			else if (value !== undefined) value = { ...value, ...(operation.input as object) };
		}
		return value;
	}

	function assertLive(): void {
		if (retired) throw new DataRetiredError();
	}

	function shows(operation: Operation, entry: Entry): boolean {
		if (operation.status !== 'confirmed') return true;
		if (entry.baseSeq >= operation.settledSeq) return false;
		if (operation.overtaken && predatesRefresh(operation, confirmedRefresh(entry))) return false;
		if (!entry.span) return true;
		// A view reads the shared record, which may postdate the view's own load.
		const record = records.get(operation.write.effect!.entity.name)?.get(operation.entityId);
		if (!record) return operation.write.effect!.kind !== 'remove';
		return record.seq < operation.settledSeq;
	}

	function viewEntries(name: string): ReadonlySet<Entry> {
		return views.get(name) ?? NO_VIEWS;
	}

	// Skip shared-record checks unless a refresh could have overtaken the value.
	// The owner dates joined requests. Local loads use their sequence, restores zero.
	let latestRefresh = 0;
	let latestRefreshSeq = 0;
	function newerRefresh(seq: number, at?: number) {
		if (seq >= latestRefreshSeq && (at === undefined || at >= latestRefresh)) return;
		return (other: Entry) => {
			const order = confirmedRefresh(other);
			if (!order) return false;
			const time = order.requestedAt ?? order.publishedAt;
			return at !== undefined && time !== undefined ? time > at : order.start > seq;
		};
	}

	/** Both a feed's record edit and a whole read can replace the same shared record. */
	function hasNewerCopy(
		entity: Entity<any>,
		id: string,
		value: unknown,
		newer: NewerCopy,
		held = true,
	) {
		// A list can select rows without putting them in the shared table.
		// Only a view covering the row can establish its absence.
		if (held) {
			const key = recordKey(entity, id);
			for (const entry of selectors(key)) if (newer(entry, key)) return true;
			for (const entry of selectors(key, joining)) if (newer(entry)) return true;
		}
		for (const entry of viewEntries(entity.name)) {
			const span = entry.span!;
			// An empty offset page has no lower bound and says nothing about earlier rows.
			if (span.start > 0 && span.first === null) continue;
			if ((span.rows.has(id) || (value !== null && inSpan(entry, value))) && newer(entry))
				return true;
		}
		return false;
	}

	/** Give a view whose span was just set its index of the records the span holds. */
	function index(entry: Entry): void {
		const { name } = (entry.read as View<any, any>).view.of;
		let held = views.get(name);
		if (!held) views.set(name, (held = new Set()));
		held.add(entry);
		const { rows } = entry.span!;
		for (const [id, record] of records.get(name) ?? []) {
			if (inSpan(entry, record.value)) rows.set(id, record.value);
		}
	}

	/** Whether `value` counts toward the rows above a view's span. */
	function above(entry: Entry, value: unknown): boolean {
		const { where, compare } = (entry.read as View<any, any>).view;
		const { first } = entry.span!;
		return first !== null && where(value, entry.input) && compare(value, first) < 0;
	}

	function inSpan(entry: Entry, value: unknown): boolean {
		const { where, compare } = (entry.read as View<any, any>).view;
		const { start, first, last } = entry.span!;
		return (
			where(value, entry.input) &&
			(start === 0 || (first !== null && compare(first, value) <= 0)) &&
			(last === null || compare(value, last) <= 0)
		);
	}

	/**
	 * Store a confirmed record unless a newer copy is held. A view whose span
	 * starts below the top knows its position only by count; a change that moves
	 * a record across that edge shifts every row, so the view reloads, unless its
	 * own load is newer than the change and so already counts it. A record with
	 * no earlier copy is new only when this store's own create made it; one that
	 * another load brought was already where the server put it.
	 */
	function putRecord(
		entity: Entity<any>,
		value: unknown,
		seq: number,
		source: Entry | null,
		reload: Set<Entry>,
		created = false,
		write?: Operation,
		origin?: StoredRecord['origin'],
		receivedAt = seq,
	): void {
		let table = records.get(entity.name);
		if (!table) records.set(entity.name, (table = new Map()));
		const id = entity.id(value);
		const old = table.get(id);
		if (old && old.seq > seq) return;
		const change = source
			? old?.change
			: { seq, at: hostDateNow(), madeSeq: write?.madeSeq ?? 0, after: write?.after };
		table.set(id, {
			value,
			seq,
			receivedAt: Math.min(receivedAt, seq),
			change,
			origin: write ? change : origin,
		});
		reach(entity.name, id);
		saveJoined(entity.name, id);
		const moved = old !== undefined || created;
		for (const entry of viewEntries(entity.name)) {
			const { rows, start } = entry.span!;
			if (inSpan(entry, value)) rows.set(id, value);
			else rows.delete(id);
			if (source === null) persisted?.mark(entry.key);
			if (!moved || entry === source || start === 0 || seq < entry.baseSeq) continue;
			if ((old !== undefined && above(entry, old.value)) !== above(entry, value)) {
				reload.add(entry);
			}
		}
	}

	/** Delete a record from the shared table and from every view's index. */
	function dropRecord(name: string, id: string): void {
		records.get(name)!.delete(id);
		reach(name, id);
		saveJoined(name, id);
		for (const entry of viewEntries(name)) entry.span!.rows.delete(id);
	}

	/**
	 * Have the next commit reach every read that can show a record: its holders, its entity's
	 * views, and the views with a row that points at it.
	 */
	function reach(name: string, id: string): void {
		const key = `${name}\n${id}`;
		for (const entry of selectors(key)) reached.add(entry);
		for (const entry of selectors(key, joining)) reached.add(entry);
		for (const entry of viewEntries(name)) reached.add(entry);
	}

	/** Save again the views holding a row that points at a record whose confirmed copy changed. */
	function saveJoined(name: string, id: string): void {
		if (persisted)
			for (const entry of selectors(`${name}\n${id}`, joining)) persisted.mark(entry.key);
	}

	/** Reach the reads an edit can show in. An edit to a record not yet confirmed shows in its entity's lists. */
	function reachEdit(operation: Operation): void {
		const { effect } = operation.write;
		if (!effect) return;
		const { name } = effect.entity;
		reach(name, operation.entityId);
		const drafted =
			effect.kind === 'create' ||
			operations.some(
				({ write, entityId }) =>
					write.effect?.kind === 'create' &&
					write.effect.entity.name === name &&
					entityId === operation.entityId,
			);
		if (drafted) for (const entry of selectors(name)) reached.add(entry);
	}

	/** The reads listed under `key`. Most records have one, so a set is made only for a second. */
	function selectors(key: string, index = selecting): Iterable<Entry> {
		const held = index.get(key);
		return held === undefined ? NO_VIEWS : held instanceof Set ? held : [held];
	}

	/** The keys of `selecting` a read whose value selects `selected` is listed under. */
	function selectionKeys(selected: EntitySelection[]): string[] {
		const keys: string[] = [];
		for (const { entity, source } of selected) {
			if (Array.isArray(source)) keys.push(entity.name);
			for (const item of Array.isArray(source) ? source : [source])
				keys.push(recordKey(entity, entity.id(item)));
		}
		return keys;
	}

	/** Move `entry` in `index` from the keys it was listed under to those it is now. */
	function relist(
		entry: Entry,
		before: readonly string[],
		after: readonly string[],
		index = selecting,
	): void {
		for (const key of before) {
			const held = index.get(key);
			if (held === entry) index.delete(key);
			else if (held instanceof Set && held.delete(entry) && held.size === 0) index.delete(key);
		}
		for (const key of after) {
			const held = index.get(key);
			if (held === undefined) index.set(key, entry);
			else if (held instanceof Set) held.add(entry);
			else if (held !== entry) index.set(key, new Set([held, entry]));
		}
	}

	/** List a view in `joining` under the related records the rows it holds point at, and no others. */
	function point(entry: Entry, related: readonly string[]): void {
		relist(entry, entry.related, related, joining);
		entry.related = related;
	}

	/** An entry's attempt, where a change `finish` applied to an entity it selects counts as one. */
	function attemptOf(entry: Entry): number {
		let { attempt } = entry;
		if (touched.size > 0)
			for (const name of entry.names) attempt = Math.max(attempt, touched.get(name) ?? 0);
		return attempt;
	}

	function cancelRecoveryTimer(entry: Entry): void {
		if (entry.recovery?.timer === undefined) return;
		clearHostTimeout(entry.recovery.timer);
		entry.recovery.timer = undefined;
	}

	// The caller sees the failure. Subscribers still need the deferred edit.
	function rememberFailedEdit(entry: Entry): void {
		if (!entry.missed) return;
		if (entry.recovery) entry.recovery.changed = true;
		else if (pendingPrefetch(entry)?.discovery)
			entry.recovery = { changed: true, timer: undefined };
	}

	// Only the first check is immediate: unrelated edits can overlap every reply.
	function recoverRead(entry: Entry, firstCheck = false): void {
		const { recovery, attempt } = entry;
		if (!recovery?.changed || !hasDemand(entry)) return;
		// The snapshot reports a failed check. Callers joining it still get the original promise.
		const check = () => {
			void load(entry, false, Infinity).catch(() => {});
			paceRecovery(entry);
		};
		if (firstCheck) check();
		else
			recovery.timer = setHostTimeout(() => {
				recovery.timer = undefined;
				if (!retired && entry.attempt === attempt && hasDemand(entry)) check();
			}, 1000);
	}

	// An edit during an automatic retry must not start a tight loop.
	// After expiry, don't wait indefinitely for this retry to answer either.
	function paceRecovery(entry: Entry): void {
		const { recovery, attempt } = entry;
		if (
			!recovery ||
			entry.hasBase ||
			!entry.abort ||
			!hasDemand(entry) ||
			recovery.timer !== undefined
		)
			return;
		recovery.timer = setHostTimeout(() => {
			recovery.timer = undefined;
			if (!retired && entry.attempt === attempt && recovery.changed && hasDemand(entry))
				invalidateEntry(entry, Infinity);
		}, 1000);
	}

	function fly(entry: Entry, done: Promise<void> | null): void {
		entry.preview = null;
		if (entry.deferred) entry.deferred = undefined;
		if (entry.missed) entry.missed = undefined;
		if (entry.overflow) entry.overflow = undefined;
		if (!done && entry.rechecking) entry.rechecking = undefined;
		entry.inflight = done;
		if (entry.recovery) cancelRecoveryTimer(entry);
		if (done) {
			if (entry.recovery) entry.recovery.changed = false;
			inflight.add(entry);
			// A load, restore or publish in flight is demand: retention restarts when it lands.
			clearHostTimeout(entry.keepTimer);
			entry.keepTimer = undefined;
		} else if (inflight.delete(entry) && invalidations) trimInvalidations();
	}

	function trimInvalidations() {
		const history = invalidations!;
		if (history.values().next().value?.until === Infinity) return;
		// Keep exact names until every local read that could discover them has settled.
		let oldest = Infinity;
		for (const entry of inflight)
			if (entry.abort && entry.read.entities) oldest = Math.min(oldest, entry.attempt);
		for (const [tag, mark] of history) {
			if (mark.until >= oldest) break;
			history.delete(tag);
		}
		if (!history.size) invalidations = undefined;
	}

	/** Delete a record a confirmed write removed; views that counted it above their span reload. */
	function deleteRecord(entity: Entity<any>, id: string, reload: Set<Entry>): void {
		const key = recordKey(entity, id);
		// Set anew, so one removed again is the last to be forgotten.
		removed.delete(key);
		removed.set(key, { seq: sequence, at: hostDateNow() });
		if (removed.size > REMOVALS) removed.delete(removed.keys().next().value!);
		const old = records.get(entity.name)?.get(id);
		if (!old) return;
		dropRecord(entity.name, id);
		for (const entry of viewEntries(entity.name)) {
			persisted?.mark(entry.key);
			if (entry.span!.start > 0 && above(entry, old.value)) reload.add(entry);
		}
	}

	/** Drop records no remaining view's span holds. */
	function collectRecords(name: string): void {
		const table = records.get(name);
		if (!table) return;
		const held = viewEntries(name);
		// A record another entity's view is joined to stays while that view holds the row pointing at it.
		const joined = new Set<string>();
		for (const entries of views.values())
			for (const entry of entries)
				for (const [, entity, key] of (entry.read as View<any, any>).view.joins)
					if (entity.name === name)
						for (const row of entry.span!.rows.values() as Iterable<any>)
							if (row[key] != null) joined.add(String(row[key]));
		for (const [id, record] of table) {
			// And while a row an edit has pointed at it is held, which only `joining` knows.
			const key = `${name}\n${id}`;
			let kept = joined.has(id) || joining.has(key);
			for (const entry of held) if (kept || (kept = entry.span!.rows.has(id))) break;
			if (kept) continue;
			// The record no longer belongs to the shared table. Preserve just the
			// projections that would otherwise fall back to an older list or detail.
			for (const entry of selectors(key)) {
				if (record.seq > (entry.retained?.get(key)?.seq ?? entry.baseSeq))
					(entry.retained ??= new Map()).set(key, record);
			}
			table.delete(id);
		}
	}

	/**
	 * A view's rows: the shared records with every outstanding edit applied,
	 * filtered by its rule, in its order, within its span. When edits leave the
	 * span too few rows to fill the window, the view shows what it has and
	 * reloads once.
	 */
	function evaluate(entry: Entry): unknown[] {
		const span = entry.span!;
		const { of, compare, joins } = (entry.read as View<any, any>).view;
		const { offset, limit } = shown(entry);
		// A window past the end of the list holds no records to bound it.
		if (span.start > 0 && span.first === null) {
			span.more = false;
			point(entry, EMPTY as string[]);
			return EMPTY as unknown[];
		}
		const table = records.get(of.name);
		const merged = new Map(span.rows);
		// An edit can move a record into the span from anywhere in the table.
		for (const { write, entityId } of operations) {
			if (write.effect?.entity.name !== of.name || merged.has(entityId)) continue;
			const record = table?.get(entityId);
			if (record) merged.set(entityId, record.value);
		}
		const edited = new Set<string>();
		let unsettled = false;
		for (const operation of operations) {
			const { effect } = operation.write;
			if (effect?.entity.name !== of.name || !shows(operation, entry)) continue;
			if (operation.status !== 'confirmed') unsettled = true;
			const id = operation.entityId;
			const current = merged.get(id);
			if (effect.kind === 'patch') {
				if (current === undefined) continue;
				merged.set(id, { ...(current as object), ...(operation.input as object) });
			} else if (effect.kind === 'remove') {
				merged.delete(id);
			} else if (current === undefined) {
				merged.set(id, operation.draft);
			}
			edited.add(id);
		}
		// An edit that moves a record across the top of the span moves every row in it.
		let shift = 0;
		if (span.start > 0) {
			for (const id of edited) {
				const confirmed = table?.get(id)?.value;
				const value = merged.get(id);
				if (value !== undefined && above(entry, value)) shift++;
				if (confirmed !== undefined && above(entry, confirmed)) shift--;
			}
		}
		const rows: unknown[] = [];
		for (const value of merged.values()) if (inSpan(entry, value)) rows.push(value);
		rows.sort(compare);
		if (joins.length > 0) {
			// Every row the view holds counts, shown or not: a change to a record one points at
			// reaches the view, and a record that arrives for one is kept for when its row shows.
			const related: string[] = [];
			for (const row of rows as any[])
				for (const [, entity, key] of joins)
					if (row[key] != null) related.push(recordKey(entity, row[key]));
			const listed = entry.related;
			if (related.length !== listed.length || related.some((key, at) => key !== listed[at]))
				point(entry, related);
		}
		const from = offset - span.start - shift;
		const short = from < 0 || (span.last !== null && rows.length < from + limit);
		span.more = rows.length > from + limit || span.last !== null;
		let next = rows.slice(Math.max(0, from), Math.max(0, from + limit));
		const previous = entry.snapshot?.value as unknown[] | undefined;
		let unasked = false;
		if (joins.length > 0) {
			const find = (entity: Entity<any>, id: string) => latest(entry, entity, id);
			/** The rows shown before, by ID, for a row that has moved. */
			let before: Map<string, unknown> | undefined;
			next = next.map((row: any, index) => {
				const id = of.id(row);
				let was = previous?.[index] as any;
				if (was !== undefined && of.id(was) !== id)
					was = (before ??= new Map(previous!.map((shown) => [of.id(shown), shown]))).get(id);
				// The usual case: the record and its related records are the objects they were.
				if (was !== undefined && joinedFrom.get(was) === row) {
					let same = true;
					for (const [name, entity, key] of joins)
						same &&= was[name] === (row[key] == null ? undefined : find(entity, String(row[key])));
					if (same) return was;
				}
				const made = joinRow(joins, row, find, was);
				const joined = sameRow(was, made) ? was : made;
				joinedFrom.set(joined, row);
				return joined;
			});
			// A row an edit or an event pointed at a record the load never brought, or said it lacked.
			for (const row of next as any[])
				for (const [name, entity, key] of joins)
					unasked ||=
						row[name] === undefined &&
						row[key] != null &&
						!span.asked.has(recordKey(entity, row[key]));
		}
		// A reload cannot fill the window, or bring a record an edit points at, until the server
		// has the edits; each one that settles evaluates the view again.
		if ((short || unasked || span.omitted) && !unsettled && !span.reloaded) {
			span.reloaded = true;
			// Not inside the render that asked for the snapshot.
			queueMicrotask(() => {
				if (!retired && entry.span === span && entries.get(entry.key) === entry) {
					invalidateEntry(entry);
				}
			});
		}
		if (
			previous !== undefined &&
			previous.length === next.length &&
			previous.every((row, index) => sameRow(row, next[index]))
		)
			return previous;
		return next;
	}

	/** The confirmed value with every outstanding edit applied, in submission order. */
	function project(entry: Entry, confirmedOnly = false): unknown {
		if (!entry.read.entities || (operations.length === 0 && records.size === 0)) return entry.base;
		const replace = new Map<unknown, unknown>();
		for (const { entity, source } of selections(entry.read, entry.base)) {
			const list = Array.isArray(source);
			let items: unknown[] = list ? source : [source];
			// A copy of a record newer than this read's load, from a view or another read.
			const table = records.get(entity.name);
			if (table) {
				for (let index = 0; index < items.length; index++) {
					const id = entity.id(items[index]);
					let record = table.get(id);
					if (entry.retained) {
						const key = recordKey(entity, id);
						const saved = entry.retained.get(key);
						if (saved && (!record || saved.seq > record.seq)) record = saved;
						else if (saved) entry.retained.delete(key);
					}
					if (record && record.seq > entry.baseSeq && !sameRow(record.value, items[index])) {
						if (items === source) items = items.slice();
						items[index] = record.value;
					}
				}
			}
			for (const operation of operations) {
				if (confirmedOnly && operation.status !== 'confirmed') continue;
				const { effect } = operation.write;
				if (effect?.entity.name !== entity.name || !shows(operation, entry)) continue;
				const index = items.findIndex((item) => entity.id(item) === operation.entityId);
				if (effect.kind === 'patch') {
					if (index < 0) continue;
					items = items.slice();
					items[index] = { ...(items[index] as object), ...(operation.input as object) };
				} else if (effect.kind === 'remove') {
					// A single selected item stays until the reload: the read's output has
					// no shape for "absent", so removing it could not satisfy its schema.
					if (index >= 0 && list) items = items.filter((_, at) => at !== index);
				} else if (index < 0 && list) {
					items = [...items, operation.draft];
				}
			}
			if (list ? items !== source : items[0] !== source)
				replace.set(source, list ? items : items[0]);
		}
		if (replace.size === 0) return entry.base;
		if (confirmedOnly) return rewrite(entry.base, replace);
		// Unchanged parts keep the last value, so a reader is not told of a change that is not one.
		const last = entry.projected;
		if (last !== null && last.base === entry.base && last.parts.size === replace.size) {
			const { parts } = last;
			let same = true;
			for (const [source, part] of replace) {
				const previous = parts.get(source);
				same &&=
					sameRow(previous, part) ||
					(Array.isArray(previous) &&
						Array.isArray(part) &&
						previous.length === part.length &&
						previous.every((item, index) => sameRow(item, part[index])));
			}
			if (same) return last.value;
		}
		const value = rewrite(entry.base, replace);
		entry.projected = { base: entry.base, parts: replace, value };
		return value;
	}

	function isStale(entry: Entry): boolean {
		return entry.stale || hostDateNow() - entry.fetchedAt >= entry.read.fresh;
	}

	function buildSnapshot(entry: Entry): ReadSnapshot<any> {
		const usable = entry.hasBase && hostDateNow() - entry.fetchedAt < entry.read.expire;
		// A confirmed value is never replaced by a provisional one.
		const preview = !usable && entry.preview != null;
		return {
			status:
				usable || preview
					? 'ready'
					: entry.error === undefined || entry.startup?.pending
						? 'pending'
						: 'error',
			value: usable
				? entry.span
					? evaluate(entry)
					: project(entry)
				: preview
					? entry.preview!.value
					: undefined,
			error: entry.error,
			refreshing: usable && entry.inflight !== null,
			stale: usable && isStale(entry),
			// After `value`, whose evaluation sets it.
			more: usable && entry.span !== null && entry.span.more,
			preview,
		};
	}

	/** Recompute an entry's snapshot and notify its observers only when it changed. */
	/**
	 * Recompute snapshots, then notify the readers of those that changed. Every
	 * snapshot is current before any reader runs, so a reader of one view never
	 * sees another mid-change.
	 */
	function commit(changed: Iterable<Entry>, report?: (error: unknown) => void): void {
		const notify: Entry[] = [];
		for (const entry of changed) {
			const previous = entry.snapshot;
			const next = buildSnapshot(entry);
			if (entry.pendingOffer && !entry.inflight) {
				const pending = entry.pendingOffer;
				entry.pendingOffer = undefined;
				if (!entry.stale && entry.error === undefined) pending.answer();
			}
			if (
				previous !== null &&
				previous.status === next.status &&
				previous.value === next.value &&
				previous.error === next.error &&
				previous.refreshing === next.refreshing &&
				previous.stale === next.stale &&
				previous.more === next.more &&
				previous.preview === next.preview
			) {
				continue;
			}
			entry.snapshot = next;
			if (entry.first && next.status === 'ready') entry.first.wake();
			notify.push(entry);
		}
		if (process.env.NODE_ENV !== 'production' && notify.length && !retired && !fenced)
			trace.committed(store, notify);
		for (const entry of notify) {
			for (const reader of [...entry.subscribers]) {
				try {
					reader();
				} catch (error) {
					if (!report) throw error;
					report(error);
				}
			}
		}
	}

	function touch(entry: Entry): void {
		commit([entry]);
	}

	/**
	 * Commit `changed` with every read a changed record or edit has reached. A load that starts
	 * while a component renders commits its own read alone: the reads a seed adopted in that
	 * render reached wait for the next change that settles, as the render's own state does.
	 */
	function commitReached(
		changed: Iterable<Entry> = EMPTY as Entry[],
		report?: (error: unknown) => void,
	): void {
		const all = new Set(changed);
		for (const entry of reached) all.add(entry);
		reached.clear();
		commit(all, report);
	}

	/** Commit the reads `operation`'s edit shows in, after it was added, removed or settled. */
	function touchEdit(operation: Operation): void {
		reachEdit(operation);
		commitReached();
	}

	function reloadAll(reload: Set<Entry>, after?: number): void {
		for (const entry of reload) {
			if (entries.get(entry.key) !== entry) continue;
			invalidateEntry(entry, after, reload);
		}
	}

	/** Drop the confirmed value, so every later reader loads a new one. */
	function forget(entry: Entry): void {
		if (entry.recovery) {
			cancelRecoveryTimer(entry);
			entry.recovery = undefined;
		}
		expire(entry);
	}

	// Expiry hides the value without cancelling an outstanding check for additions.
	function expire(entry: Entry): void {
		clearHostTimeout(entry.expireTimer);
		if (!entry.inflight) entry.writeAt = undefined;
		if (entry.hasBase && !isView(entry.read))
			relist(entry, selectionKeys(selections(entry.read, entry.base)), EMPTY as string[]);
		point(entry, EMPTY as string[]);
		entry.base = undefined;
		entry.retained = null;
		entry.hasBase = false;
		if (forwarded && entry.names.size) trackPeerNames(entry.names, -1);
		entry.names = new Set();
		entry.snapshot = null;
		if (entry.span) views.get((entry.read as View<any, any>).view.of.name)!.delete(entry);
		entry.span = null;
	}

	/** Start the retention clock for an entry nothing observes. */
	function idle(entry: Entry): void {
		// A load in flight is demand: retention starts when it lands.
		if (
			entry.subscribers.size > 0 ||
			entry.inflight ||
			entry.startup?.pending ||
			entry.keepTimer !== undefined
		)
			return;
		// A timer that long would fire at once: a value kept that long is kept for the session.
		if (entry.read.keep >= 2 ** 31) return;
		entry.keepTimer = setHostTimeout(() => {
			entry.keepTimer = undefined;
			// A handle outlives its entry; an evicted one must not show what it once held.
			const view = isView(entry.read) ? entry.read.view : undefined;
			// A busy page can run this before the host task that collects a marked value.
			persisted?.release(entry.key);
			forget(entry);
			if (forwarded && entry.read.entities) trackPeerNames(entry.tags, -1);
			entries.delete(entry.key);
			if (process.env.NODE_ENV !== 'production') trace.activity(store, 'evict', entry);
			const lookup = lookupKey(entry.input);
			if (lookup !== null && lookups.get(entry.read)?.get(lookup) === entry)
				lookups.get(entry.read)!.delete(lookup);
			if (view !== undefined) {
				collectRecords(view.of.name);
				for (const [, entity] of view.joins) collectRecords(entity.name);
			}
			collect();
		}, entry.read.keep);
	}

	/** Drop confirmed edits that every remaining value already includes. */
	function collect(): void {
		operations = operations.filter((operation) => {
			if (operation.status !== 'confirmed') return true;
			const name = operation.write.effect!.entity.name;
			for (const entry of entries.values()) {
				if (entry.hasBase && entry.names.has(name) && shows(operation, entry)) return true;
			}
			return false;
		});
	}

	/**
	 * `reload` collects views that a change to shared records left unable to place their rows.
	 * `predates` says whether `value` was read before a change to the record `key` names, and so
	 * may lack it. Returns whether such a record was kept where `value` has another or none.
	 * A refresh needs a retry only if the record might predate its call.
	 */
	function adopt(
		entry: Entry,
		value: unknown,
		startedSeq: number,
		age = 0,
		reload?: Set<Entry>,
		bounds?: Pick<Span, 'start' | 'first' | 'last'>,
		selected = selections(entry.read, value),
		predates: (change: Change, key: string, name: string) => boolean = ({ seq }) =>
			startedSeq < seq,
		order?: number | NewerCopy,
		frame?: (entry: Entry) => boolean,
		receivedAt?: number,
		before?: EntitySelection[],
	): boolean {
		const newer = typeof order === 'function' ? order : newerRefresh(startedSeq, order);
		const later = reload ?? new Set();
		const refresh = entry.refresh;
		const refreshing = refresh && !refresh.finish && startedSeq === entry.attempt;
		// A peer's announcement can arrive after a refresh even if its write started first.
		const uncertain = ({ change }: StoredRecord) => refreshing && predatesRefresh(change, refresh);
		let retry = false;
		let kept = false;
		let omitted = false;
		/** Share `record` unless a copy changed since is held; returns the copy that stands. */
		const put = (entity: Entity<any>, record: unknown): unknown => {
			const id = entity.id(record);
			const key = recordKey(entity, id);
			const held = records.get(entity.name)?.get(id);
			const change = held?.change ?? removed.get(key);
			const laterCopy =
				(held && refreshing && held.seq > startedSeq) ||
				(newer && hasNewerCopy(entity, id, record, newer, !!held));
			if (!laterCopy && (!change || !predates(change, key, entity.name))) {
				let seq = startedSeq;
				// A joined page can introduce a row after a newer list selected it.
				// Keep the row without projecting it over the list's confirmed copy.
				if (!held && newer) {
					for (const selector of selectors(key))
						if (newer(selector, key)) seq = Math.min(seq, selector.baseSeq);
				}
				putRecord(
					entity,
					record,
					seq,
					entry,
					later,
					false,
					undefined,
					typeof order === 'number' ? order : frame,
					receivedAt,
				);
			} else if (!held) omitted = true;
			else if (!sameWireValue(held.value, record)) {
				kept = true;
				if (uncertain(held)) retry = true;
				return held.value;
			}
			return record;
		};
		if (!isView(entry.read)) {
			// An edit or a reload usually selects the records the last value did.
			before ??= entry.hasBase ? selections(entry.read, entry.base) : [];
			if (!sameRecords(before, selected))
				relist(entry, selectionKeys(before), selectionKeys(selected));
		}
		if (isView(entry.read)) {
			const { of, joins } = entry.read.view;
			let rows = value as any[];
			let asked = NO_KEYS;
			if (joins.length > 0) {
				// Related records join their own entities' shared records; a row keeps its own.
				const keys = new Map<string, boolean>();
				for (const row of rows)
					for (const [name, entity, key] of joins) {
						if (row[key] != null) {
							const related = recordKey(entity, row[key]);
							if (row[name] !== undefined || !keys.has(related))
								keys.set(related, !refreshing || row[name] !== undefined);
						}
						if (row[name] !== undefined) put(entity, row[name]);
					}
				asked = keys;
				rows = rows.map((row) => recordOf(row, joins));
			}
			const { offset, limit } = wireInput(entry) as { offset: number; limit: number };
			entry.span = {
				...(bounds ?? {
					start: offset,
					first: offset > 0 ? (rows[0] ?? null) : null,
					last: rows.length < limit ? null : rows[rows.length - 1],
				}),
				reloaded: false,
				omitted: false,
				more: false,
				rows: new Map(),
				asked,
			};
			const loaded = new Set<string>();
			for (const row of rows) {
				loaded.add(of.id(row));
				put(of, row);
			}
			entry.span.omitted = omitted;
			// An older copy inside this span that the server left out has changed since.
			for (const [id, record] of records.get(of.name) ?? []) {
				if (loaded.has(id) || !inSpan(entry, record.value)) continue;
				if (record.seq >= startedSeq || (newer && hasNewerCopy(of, id, record.value, newer))) {
					if (uncertain(record) && (entry.span.start === 0 || entry.span.first !== null))
						retry = true;
					continue;
				}
				if (record.change && predates(record.change, recordKey(of, id), of.name)) {
					kept = true;
					continue;
				}
				for (const other of viewEntries(of.name)) {
					if (other !== entry && other.span!.rows.has(id)) later.add(other);
				}
				dropRecord(of.name, id);
			}
			index(entry);
			if (!reload) reloadAll(later);
		} else if (entry.read.entities) {
			// Records the server ordered: views get a newer copy of a record they hold, and
			// nothing else moves. A record no view holds stays out: the views' own loads say
			// which records they show, and this one may be older than theirs.
			const standing = new Map<unknown, unknown>();
			const retained = entry.retained;
			entry.retained = null;
			for (const { entity, source } of selected) {
				const table = records.get(entity.name);
				if (table === undefined) continue;
				let shared = false;
				const items = (Array.isArray(source) ? source : [source]).map((item) => {
					const id = entity.id(item);
					// A delayed reply or partial feed may still select an older copy.
					if (retained) {
						const key = recordKey(entity, id);
						const record = retained.get(key);
						// Queued puts and replacements can apply after the next frame
						// arrives. Partial edits keep the underlying read's order.
						if (
							record &&
							(receivedAt === undefined ? record.seq : record.receivedAt) > startedSeq
						) {
							// A feed can finish validation during this refresh, as in put().
							if (uncertain(record) && !sameWireValue(record.value, item)) retry = true;
							(entry.retained ??= new Map()).set(key, record);
						}
					}
					if (!table.has(id)) return item;
					shared = true;
					return put(entity, item);
				});
				standing.set(source, Array.isArray(source) ? items : items[0]);
				if (shared) for (const view of viewEntries(entity.name)) persisted?.mark(view.key);
			}
			if (kept) value = rewrite(value, standing);
			if (!reload) reloadAll(later);
		}
		// Partial edits keep the original list's sequence and cannot settle its membership.
		if (entry.recovery && startedSeq !== entry.baseSeq) {
			cancelRecoveryTimer(entry);
			entry.recovery = undefined;
		}
		const names = new Set(selected.map(({ entity }) => entity.name));
		// Removing the last row does not make later changes irrelevant to the reload.
		if (entry.inflight && entry.hasBase && startedSeq === entry.baseSeq)
			for (const name of entry.names) names.add(name);
		if (forwarded && entry.read.entities) {
			trackPeerNames(names, 1);
			trackPeerNames(entry.names, -1);
		}
		entry.base = value;
		entry.hasBase = true;
		entry.names = names;
		entry.fetchedAt = hostDateNow() - age;
		entry.requestedAt = undefined;
		entry.peerSince = 0;
		entry.baseSeq = startedSeq;
		if (refresh && startedSeq >= entry.attempt) {
			latestRefreshSeq = Math.max(latestRefreshSeq, refresh.start);
			latestRefresh = Math.max(latestRefresh, refresh.requestedAt ?? refresh.publishedAt ?? 0);
		}
		entry.stale = false;
		entry.served = entry.subscribers.size > 0;
		entry.error = undefined;
		// A mounted reader must stop seeing the value at `expire`, not at its next change.
		clearHostTimeout(entry.expireTimer);
		if (entry.read.expire < 2 ** 31) {
			entry.expireTimer = setHostTimeout(() => {
				expire(entry);
				if (process.env.NODE_ENV !== 'production') trace.activity(store, 'expire', entry);
				if (hasDemand(entry) && entry.recovery?.timer === undefined) void load(entry);
				touch(entry);
			}, entry.read.expire - age);
		}
		collect();
		return refreshing ? retry || omitted : kept;
	}

	function declaredPeerNames(): Map<string, PeerName> {
		const names = new Map<string, PeerName>();
		const declared = { users: Infinity, since: 0 };
		for (const contract of contracts ?? []) {
			if (contract.kind !== 'read') continue;
			if (typeof contract.tags !== 'function')
				for (const tag of contract.tags) names.set(tag, declared);
			if (isView(contract)) {
				names.set(contract.view.of.name, declared);
				for (const [, entity] of contract.view.joins) names.set(entity.name, declared);
			} else {
				const entity = inferredEntity(contract);
				if (entity) names.set(entity.name, declared);
			}
		}
		return names;
	}

	// Track dynamic names as reads open and close. A newly selected name
	// might have lost an edit at the previous overflow.
	function trackPeerNames(names: Iterable<string>, delta: 1 | -1): void {
		const held = (retainedNames ??= declaredPeerNames());
		for (const name of names) {
			const prior = held.get(name);
			if (prior?.users === Infinity) continue;
			if (!prior) {
				held.set(name, { users: 1, since: peerOverflowSince });
				recentNames?.delete(name);
				continue;
			}
			prior.users += delta;
			if (!prior.users) {
				held.delete(name);
				if (peerChanges?.has(name)) rememberRecent(name);
			}
		}
	}

	// Overflow visits only the bounded history of names no read holds.
	function rememberRecent(name: string): void {
		const recent = (recentNames ??= new Set());
		recent.add(name);
		if (recent.size <= 512) return;
		// Keep a bounded record of every dropped name. A later overflow
		// must not erase the evidence of an earlier deletion.
		const dropped = (droppedNames ??= new Uint32Array(8192));
		for (const tag of recent) {
			filterMatch(dropped, tag, true);
			peerChanges!.delete(tag);
		}
		recent.clear();
		peerOverflowSince = latestPeerChange;
		peerOverflowSeq = sequence;
	}

	// A peer reply can reveal entity types absent from the cached value, even
	// after a local load settles. Date the change when it happened, not when
	// the load finishes. The owner's clock advances by at least 2 ** -10.
	function rememberPeerChanges(
		tags: Iterable<string>,
		lastStart?: number,
		confirmed = false,
	): void {
		if (!forwarded) return;
		const since = lastStart === undefined ? hostDateNow() + 1 : lastStart + 2 ** -10;
		const changes = (peerChanges ??= new Map());
		latestPeerChange = Math.max(latestPeerChange, since);
		const held = (retainedNames ??= declaredPeerNames());
		for (const tag of tags) {
			const prior = changes.get(tag)?.since ?? 0;
			// A write reply gets its own owner tick. A later write can follow that
			// exact tick, but a feed with the same tick can arrive after dispatch.
			changes.set(tag, {
				seq: sequence,
				since: Math.max(prior, since),
				confirmedAt:
					confirmed && lastStart !== undefined && lastStart >= prior ? lastStart : undefined,
			});
			if (!held.has(tag)) rememberRecent(tag);
		}
	}

	function droppedSince(name: string): number {
		return droppedNames && filterMatch(droppedNames, name, false)
			? Math.min(retainedNames?.get(name)?.since ?? Infinity, peerOverflowSince)
			: 0;
	}

	function peerCutoff(name: string): number {
		return Math.max(droppedSince(name), peerChanges?.get(name)?.since ?? 0);
	}

	// A joined request may predate this load. Keep the cutoff for its declared
	// types before the history can overflow. The load tracks later changes itself.
	function joinCutoff(read: Read<any, any>): number {
		if (!isView(read)) {
			const entity = inferredEntity(read);
			return entity ? peerCutoff(entity.name) : Infinity;
		}
		let cutoff = peerCutoff(read.view.of.name);
		for (const [, entity] of read.view.joins) cutoff = Math.max(cutoff, peerCutoff(entity.name));
		return cutoff;
	}

	function changedSince(name: string, at: number, write = false) {
		const change = peerChanges?.get(name);
		return !!change && at < change.since && (!write || at !== change.confirmedAt);
	}

	// Both full peer replies and fallbacks can reveal entity names missing
	// from this entry. A view can merge edits only for rows it knows.
	function missedPeerChange(
		entry: Entry,
		selected: EntitySelection[],
		at: number,
		fallback?: number,
	) {
		if (!entry.read.entities || (at >= latestPeerChange && fallback === undefined)) return false;
		// Only names whose dates survived the overflow can rule out an earlier edit.
		if (at < peerOverflowSince) {
			if (entry.tags.some((tag) => at < peerCutoff(tag))) return true;
			if (isView(entry.read) || inferredEntity(entry.read)) {
				if (at < joinCutoff(entry.read)) return true;
			} else {
				// A custom selector can omit a type or introduce an unknown one.
				const names = new Set(selected.map(({ entity }) => entity.name));
				if (!names.size || names.size !== entry.names.size) return true;
				for (const name of names) if (!entry.names.has(name) || at < peerCutoff(name)) return true;
			}
		}
		// An older list can omit a type it previously selected. Keep the
		// newer edits even if no rows in the peer reply use that type.
		if (!isView(entry.read))
			for (const name of entry.names) if (changedSince(name, at)) return true;
		for (const { entity, source } of selected) {
			if (changedSince(entity.name, at)) {
				// A fallback predates the interruption. Even an empty page can
				// remove a row added by the edit that interrupted the load.
				if (fallback !== undefined || !isView(entry.read)) return true;
				// A removal outside the window may have left no record of the row.
				for (const row of source) {
					const id = entity.id(row);
					if (records.get(entity.name)?.has(id)) continue;
					if (at > (removed.get(recordKey(entity, id))?.at ?? 0)) return true;
				}
			}
			if (fallback !== undefined) {
				// An edit confirmed after the interrupted load would be applied
				// again on top of the peer's newer row.
				for (const op of operations)
					if (
						op.status === 'confirmed' &&
						op.settledSeq > fallback &&
						op.write.effect?.entity.name === entity.name
					)
						return true;
				// Read tags were checked when the peer reply arrived.
				if (!entry.tags.includes(entity.name) && beforeInvalidation(entity.name, at)) return true;
				// Even an empty view can rule out a row. A stale fallback must
				// not publish it into another view that loaded more recently.
				for (const view of viewEntries(entity.name))
					if (view !== entry && (view.requestedAt ?? view.fetchedAt + 1) >= at) return true;
			}
		}
		return false;
	}

	function beforeInvalidation(tag: string, at: number) {
		const mark = invalidations?.get(tag);
		return !!mark && (mark.at === undefined ? at < mark.local + 1 : at <= mark.at);
	}

	function invalidateSeeds(tags: Iterable<string>): void {
		for (const invalidated of restoring) for (const tag of tags) invalidated.add(tag);
		if (seeds.size === 0) return;
		staleSeedTags ??= new Set();
		for (const tag of tags) staleSeedTags.add(tag);
	}

	function discardSeed(key: string): void {
		if (seeds.delete(key) && seeds.size === 0) staleSeedTags = undefined;
	}

	let seededHere: ((entry: Entry, wireKey: string) => void) | undefined;

	/**
	 * Start an entry from the server's value. Hydration is synchronous, so a
	 * validator that answers asynchronously, or rejects, leaves an ordinary load.
	 */
	function adoptSeed(entry: Entry, seed: SeedEntry): Set<Entry> | undefined {
		const invalidated = staleSeedTags;
		discardSeed(entry.key);
		const { version = '' } = seed;
		if (version !== entry.read.version) return;
		const age = seed.age + seedAge + Math.max(0, hostNow() - seedTime);
		if (!Number.isFinite(age) || age < 0 || age >= entry.read.expire) return;
		let value: unknown;
		let bounds: SeedEntry['span'];
		try {
			value = parse(entry.read.output, seed.value);
			if (value instanceof Promise) {
				void value.catch(() => {});
				return;
			}
			if (seed.span !== undefined && isView(entry.read)) {
				const { start, first, last } = seed.span;
				const { offset } = wireInput(entry) as { offset: number };
				if (start !== offset || (start === 0 && first !== null)) return;
				const { of, compare } = entry.read.view;
				// Seed adoption is synchronous. Async bounds use the ordinary validated load.
				const lower = first === null ? null : parse(of.schema, first);
				if (lower instanceof Promise) {
					void lower.catch(() => {});
					return;
				}
				const upper = last === null ? null : parse(of.schema, last);
				if (upper instanceof Promise) {
					void upper.catch(() => {});
					return;
				}
				if (start > 0 && lower === null && (upper !== null || (value as unknown[]).length > 0))
					return;
				if (lower !== null && upper !== null && compare(lower, upper) > 0) return;
				bounds = { start, first: lower, last: upper };
			}
		} catch {
			return;
		}
		const reload = new Set<Entry>();
		adopt(entry, value, 0, age, reload, bounds);
		entry.stale =
			seed.stale === true ||
			seedsStale ||
			(invalidated !== undefined && affects(entry, invalidated));
		return reload;
	}

	/**
	 * Call the transport after the caller's synchronous work. A component that
	 * reads unloaded data starts its load while rendering; the transport, and any
	 * state it updates, must not run inside that render. A transport that throws
	 * synchronously still reports through the promise.
	 */
	async function request(
		payload: DataRequest,
		signal: AbortSignal,
		preview?: (value: unknown) => void,
	): Promise<DataReply> {
		await undefined;
		// Read after the feeds' positions, so no change falls between them and a value.
		if (positions) await positions;
		if (retired && payload.kind === 'write') throw new UnsentError();
		assertLive();
		// A replica records even a cancelled read so its replacement asks the owner for a fresh value.
		if (!forwarded && payload.kind === 'read' && signal.aborted) throw signal.reason;
		const refresh = refreshes.get(signal);
		if (refresh) refresh.sent = true;
		if (process.env.NODE_ENV !== 'production') {
			trace.dispatch(store, payload, signal, !!forwarded);
			// A synchronous observer can retire the store or cancel the last reader.
			if (retired && payload.kind === 'write') throw new UnsentError();
			assertLive();
			if (!forwarded && payload.kind === 'read' && signal.aborted) throw signal.reason;
		}
		const read = (reportData || observe) && !forwarded && payload.kind === 'read';
		try {
			return transport(payload, signal, preview);
		} finally {
			if (read) reportRead(observe);
		}
	}

	function hasDemand(entry: Entry): boolean {
		return entry.subscribers.size > entry.paused;
	}

	/** Whether a cancellable load has lost its last fetching subscriber and waiter. */
	function unwanted(entry: Entry): boolean {
		const waiting = entry.inflight ?? (entry.startup?.pending ? entry.startup.promise : null);
		// A subscriber can join and replace a load before its caller sets wanted.
		return (
			entry.read.cancel &&
			!hasDemand(entry) &&
			waiting !== null &&
			entry.wanted !== waiting &&
			!pendingPrefetch(entry) &&
			!pendingRefresh(entry)
		);
	}

	/**
	 * Start an entry from persistent storage, as from a seed. A fresh value
	 * needs no load; a stale one shows while its load runs.
	 */
	function restoreValue(entry: Entry): Promise<void> {
		if (typeof entry.storage === 'object') return entry.storage;
		const current = () =>
			!retired && entries.get(entry.key) === entry && entry.storage === disk && !entry.hasBase;
		const invalidated = new Set<string>();
		restoring.add(invalidated);
		const restored = persisted!.restore(entry.key, persistedRead(entry.read));
		const disk = restored.then(async (stored) => {
			if (!stored || !current()) {
				if (reportData) reportData(stored ? 'restore_superseded' : 'restore_unavailable');
				if (process.env.NODE_ENV !== 'production')
					trace.restore(store, entry, stored ? 'superseded' : 'unavailable');
				return;
			}
			const age = Math.max(0, hostDateNow() - stored.savedAt);
			let value: unknown;
			try {
				if (age >= entry.read.expire) throw new Error('expired');
				value = ownerValidated(stored)
					? stored.value
					: await parse(entry.read.output, stored.value);
			} catch {
				if (current()) persisted!.discard(entry.key, stored.revision);
				if (reportData) reportData('restore_unavailable');
				if (process.env.NODE_ENV !== 'production') trace.restore(store, entry, 'unavailable');
				return;
			}
			if (!current()) {
				if (reportData) reportData('restore_superseded');
				if (process.env.NODE_ENV !== 'production') trace.restore(store, entry, 'superseded');
				return;
			}
			const reload = new Set<Entry>();
			const { error, peerSince } = entry;
			let stale = entry.stale;
			// A saved value not marked stale since was saved after any removal, and holds what came back.
			adopt(entry, value, 0, age, reload, undefined, undefined, () => stored.stale);
			entry.error = error;
			// A stored copy cannot satisfy a later local invalidation.
			entry.peerSince = peerSince;
			if (entry.span) {
				entry.span = {
					...(stored.span as Span),
					reloaded: false,
					omitted: false,
					more: false,
					rows: new Map(),
					asked: entry.span.asked,
				};
				index(entry);
			}
			// Only the adopted value names its entities, and storage answered before it validated.
			stale ||= affects(entry, invalidated);
			// A concurrent contract still owes its first live read when fetching resumes.
			entry.stale =
				stale || stored.stale || (entry.read.restore === 'concurrent' && restoringCache(entry));
			// The saved contract may have used different tags, so its durable tag
			// marks need not describe an invalidation of the current contract.
			if (stale && !stored.stale) persisted!.mark(entry.key);
			if (process.env.NODE_ENV !== 'production') {
				trace.apply(store, entry, 'restore', stored);
				trace.restore(store, entry, 'adopted');
			}
			reloadAll(reload);
			if (reportData) reportData('restore_adopted');
		});
		const settled = () => void restoring.delete(invalidated);
		disk.then(settled, (error) => {
			settled();
			if (reportData) reportData('restore_failed');
			if (process.env.NODE_ENV !== 'production') trace.restore(store, entry, 'failed', error);
		});
		entry.storage = disk;
		return disk;
	}

	function needsStorage(entry: Entry): boolean {
		return !!persisted && !entry.hasBase && entry.storage === 'unchecked' && entry.read.persist;
	}

	/** Storage alone is in flight. A live reader can take over and share the same restore. */
	function restoringCache(entry: Entry): boolean {
		return entry.inflight === entry.storage;
	}

	function restoreCached(entry: Entry): void {
		if (entry.paused && !entry.inflight && needsStorage(entry)) void restore(entry, false);
	}

	function subscribePaused(entry: Entry, notify: () => void): () => void {
		// Each registration counts separately, even when a live reader shares its callback.
		const reader = () => notify();
		entry.subscribers.add(reader);
		entry.paused++;
		if (process.env.NODE_ENV !== 'production') trace.activity(store, 'subscribe', entry);
		entry.served = true;
		restoreCached(entry);
		return () => {
			if (!entry.subscribers.delete(reader)) return;
			entry.paused--;
			if (process.env.NODE_ENV !== 'production') trace.activity(store, 'unsubscribe', entry);
			if (!retired) idle(entry);
		};
	}

	// A callback may replace a load or restore with a refresh and then a publication.
	// Follow the refresh through validation and any necessary reload, even for a late join.
	function activeLoad(entry: Entry, waiting: Promise<void>): Promise<void> {
		return entry.inflight ?? waiting;
	}

	// Only announce an initial restore once callers can join its installed flight.
	function restoreStarted(entry: Entry): void {
		if (reportData) reportData('restore_started');
		if (process.env.NODE_ENV !== 'production') trace.restore(store, entry, 'started');
	}

	function restore(entry: Entry, fetch = true): Promise<void> {
		const starting = entry.storage === 'unchecked';
		const attempt = entry.attempt;
		const disk = restoreValue(entry);
		const done: Promise<void> = disk.then(() => {
			if (retired || entry.inflight !== flight) return;
			entry.storage = 'checked';
			const pinned = entry.wanted === done;
			const dropped = unwanted(entry);
			fly(entry, null);
			commitReached([entry]);
			if (retired || entry.attempt !== attempt) return;
			if (fetch && !entry.hasBase && !dropped) {
				const loading = load(entry);
				if (pinned) entry.wanted = loading;
				// Only explicit prefetches follow replacements of this live load.
				return prefetchedRestores.has(done) ? pin(entry, loading) : loading;
			}
			if (hasDemand(entry) && isStale(entry)) void load(entry);
			else idle(entry);
		});
		const flight = fetch ? done : disk;
		fly(entry, flight);
		if (starting) restoreStarted(entry);
		const active = activeLoad(entry, flight);
		touch(entry);
		return active;
	}

	/** Wake first readers as soon as a confirmed value is available, or both startup paths have settled. */
	function finishStartup(entry: Entry, startup: Startup): void {
		if (entry.startup !== startup) return;
		const usable = entry.hasBase && hostDateNow() - entry.fetchedAt < entry.read.expire;
		const wake = startup.pending && (usable || (startup.live && startup.restored));
		if (wake) startup.pending = false;
		if (startup.live && !startup.pending) {
			entry.storage = 'checked';
			entry.startup = null;
		}
		commitReached([entry]);
		if (wake) startup.wake();
	}

	/** Superseding an attempt must release its readers before abort listeners can replace the entry. */
	function stopStartup(entry: Entry): void {
		const startup = entry.startup;
		entry.startup = null;
		if (startup?.pending) {
			startup.pending = false;
			startup.wake();
		}
	}

	function pin(entry: Entry, work: Promise<void>, previous?: Prefetch): Promise<void> {
		entry.wanted = work;
		if (pendingRefresh(entry)) return work;
		// A caller joining during cancellation must get the same restore
		// promise. Start following replacements once the live load begins.
		if (!entry.abort && typeof entry.storage === 'object') {
			prefetchedRestores.add(work);
			return work;
		}
		const waiting = prefetches.get(work);
		if (waiting?.replace) return waiting.promise;
		// A publication can need a recheck too. Leave storage restores alone.
		const publishing =
			entry.read.entities && work === entry.inflight && typeof entry.storage !== 'object';
		const fallbackSince = entry.abort ? undefined : waiting?.fallbackSince;
		return entry.abort || waiting || publishing
			? waitForPrefetch(work, fallbackSince, previous ?? waiting)
			: work;
	}

	function waitForPrefetch(
		work: Promise<void>,
		fallbackSince?: number,
		previous?: Prefetch,
	): Promise<void> {
		let replace!: (next?: Promise<void>) => void;
		const promise = new Promise<void>((resolve, reject) => {
			replace = resolve;
			work.then(resolve, reject);
		});
		prefetches.set(work, {
			promise,
			replace,
			fallbackSince,
			discovery: previous?.discovery,
			idle: previous?.idle,
		});
		return promise;
	}

	function recheckObserved(entry: Entry, rechecking?: Recheck) {
		// A suspended reader has no subscription to start its recheck.
		const pinned = entry.wanted && entry.wanted === entry.inflight;
		const next = invalidateEntry(entry, Infinity, undefined, 0, false, rechecking);
		if (pinned && !retired && entries.get(entry.key) === entry) {
			if (!entry.inflight && rechecking) entry.rechecking = rechecking;
			return (entry.wanted = load(entry, false, Infinity));
		}
		return next;
	}

	// The completed request's promise can follow this recheck, including
	// any error from notifying the replacement's subscribers.
	function recheckPrefetch(entry: Entry, waiting: Prefetch, rechecking?: Entry['rechecking']) {
		if (waiting.discovery) waiting.discovery = 'checking';
		waiting.replace = undefined;
		try {
			const next = invalidateEntry(entry, Infinity, undefined, 0, false, rechecking);
			return entry.inflight ? pin(entry, entry.inflight) : next;
		} catch (error) {
			// A failed notification releases only this caller, not a new one
			// that joined the recheck before the subscriber threw.
			if (entry.inflight && pendingPrefetch(entry) === waiting) {
				prefetches.delete(entry.inflight);
				entry.wanted = null;
				if (unwanted(entry)) supersede(entry, true);
			}
			throw error;
		}
	}

	// A new reader can't rely on the deferred check: this request may never
	// answer. Restart for edits that would have interrupted an observed load.
	function deferredLoad(entry: Entry): boolean {
		if (!entry.abort) return false;
		const waiting = pendingPrefetch(entry);
		// An inferred selector already knows which direct invalidations
		// matter. Other first reads must still check their actual reply.
		const known = waiting && inferredEntity(entry.read);
		if (known && (invalidations?.get(known.name)?.seq ?? 0) > entry.attempt) return true;
		if (!entry.missed) return false;
		if (entry.deferred === 'restart' && waiting) return true;
		// A subscription gap can't turn an unrelated edit into a reason
		// to discard a reply that was observed or is already validating.
		if (
			(!entry.deferred || entry.deferred === 'keep') &&
			!known &&
			(entry.missed === 'all' || !affects(entry, entry.missed.keys()))
		)
			return false;
		// A replacement can select a different type even after a removal.
		// Its cached list may have selected no entities at all.
		if (entry.recovery?.changed && !pendingRefresh(entry)) return true;
		if (!waiting) return false;
		if (waiting.discovery || known) return true;
		return (
			entry.preview === undefined &&
			(!entry.hasBase || entry.missed === 'all' || affects(entry, entry.missed.keys()))
		);
	}

	function load(
		entry: Entry,
		refresh = false,
		after?: number,
		previous?: ReturnType<typeof pendingRefresh>,
		waiting?: Prefetch,
		requestSince?: number,
	): Promise<void> {
		if (entry.inflight && !refresh && !restoringCache(entry)) {
			let joined = entry.inflight;
			if (deferredLoad(entry)) {
				const next = invalidateEntry(entry, Infinity);
				// A new caller can be the only demand for an unpinned recovery.
				if (!next && !retired && entries.get(entry.key) === entry)
					return load(entry, false, Infinity);
				joined = next ?? joined;
			}
			const prefetched = pendingPrefetch(entry);
			if (prefetched) prefetched.idle = false;
			if (process.env.NODE_ENV !== 'production') trace.activity(store, 'join', entry);
			return activeLoad(entry, joined);
		}
		if (entry.startup?.pending) {
			const joined = entry.startup.promise;
			if (process.env.NODE_ENV !== 'production') trace.activity(store, 'join', entry);
			return joined;
		}
		let disk: Promise<void> | undefined;
		const starting = needsStorage(entry);
		if (starting || typeof entry.storage === 'object') {
			// A cached value can expire mid-load. Its replacement still owes a live reply.
			if (!refresh && !waiting && entry.read.restore !== 'concurrent') return restore(entry);
			disk = restoreValue(entry);
			let wake!: () => void;
			const promise = new Promise<void>((resolve) => (wake = resolve));
			entry.startup = { promise, wake, pending: true, live: false, restored: false };
		}
		const startup = entry.startup;
		const startedSeq = ++sequence;
		// A replica's value ages from when its owner sent the request, however long the tab waited
		// for the owner first, but never from before the tab asked, as for a read it joined or a
		// receipt the owner looked up for another tab. Tabs order copies by the request's own start.
		const startedAt = hostDateNow();
		entry.writeAt = undefined;
		const attempt = (entry.attempt = startedSeq);
		const abort = (entry.abort = new AbortController());
		if (forwarded && invalidations && (after === undefined || waiting)) {
			let afterTag: number | undefined;
			for (const tag of entry.tags) {
				const mark = invalidations.get(tag);
				if (mark) afterTag = Math.max(afterTag ?? 0, mark.at ?? Infinity);
			}
			// A shared replacement must also follow this tab's own invalidations.
			if (after !== undefined) after = Math.max(after, afterTag ?? 0);
			else if (afterTag !== undefined || entry.read.entities)
				invalidatedReads.set(abort.signal, afterTag ?? 0);
		} else if (peerChanges && after === undefined && entry.read.entities) {
			// Ask the owner to flag a joined reply. Its request can predate
			// edits this tab saw before it started loading.
			invalidatedReads.set(abort.signal, 0);
		}
		entry.reloadAfter = Number.isFinite(after) ? after : undefined;
		// A later peer reply can still satisfy the change if this replacement fails,
		// even when the owner's shared request could predate a local change.
		if (waiting && after !== undefined && after < (requestSince ?? entry.peerSince))
			after = Infinity;
		if (after !== undefined) requestTimes.set(abort.signal, after);
		const { read } = entry;
		const cutoff = forwarded && read.entities && !refresh ? joinCutoff(read) : Infinity;
		const current = () => !retired && entry.attempt === attempt;
		let requestedAt: number | undefined;
		let joinedAt: number | null | undefined;
		/** How many previews the attempt has sent, and which of them is shown. */
		let sent = 0;
		let shown = 0;
		let settled = false;
		// A view's rows are placed by its window's bounds, which only its reply carries.
		const preview = isView(read)
			? undefined
			: (raw: unknown) => {
					const order = ++sent;
					// The next preview can arrive while validation is pending.
					const cause =
						process.env.NODE_ENV !== 'production' ? trace.preview(store, abort.signal) : undefined;
					// A validator that answers later must not put its value over one sent after it.
					const show = (value: unknown) => {
						if (settled || order < shown || !current()) return;
						if (entry.preview === undefined) {
							// A deferred edit can also arrive before the first preview.
							if (!entry.hasBase && hasDemand(entry) && pendingPrefetch(entry))
								invalidateEntry(entry);
							return;
						}
						shown = order;
						entry.preview = { value };
						if (process.env.NODE_ENV !== 'production') {
							const s = inspection(store);
							if (s) {
								// A new session may have attached during validation. Only
								// the session that received the preview knows its delivery.
								const attemptId = s.readAttempt(abort.signal);
								const links =
									cause?.sourceId === s.sourceId ? { ...cause.links, attemptId } : { attemptId };
								s.link(entry.preview, links);
								s.emit({ ...links, ...trace.target(entry), type: 'preview', value });
							}
						}
						touch(entry);
					};
					try {
						const value = ownerValidated(raw) ? raw : parse(read.output, raw);
						if (value instanceof Promise) void value.then(show, () => {});
						else show(value);
					} catch {
						// An invalid preview shows nothing; the reply still decides the read.
					}
				};
		// The rejection continuation can run under a different inspection session.
		let accepted: boolean | undefined;
		const work = request(
			{ kind: 'read', name: read.name, input: wireInput(entry) },
			abort.signal,
			preview,
		)
			.then((reply) => {
				const { ok } = reply;
				if (process.env.NODE_ENV !== 'production') {
					accepted = ok;
					trace.readOutcome(store, read.name, abort.signal, reply, undefined, ok);
				}
				requestedAt = requestTimes.get(reply);
				if (!ok) throw new DataError(reply.code, reply.data, reply.issues);
				if (read.entities && current() && entry.deferred !== 'restart') entry.deferred = 'keep';
				if (invalidations || (peerChanges && read.entities)) joinedAt = invalidatedReads.get(reply);
				return ownerValidated(reply) ? reply.value : parse(read.output, reply.value);
			})
			.then(
				(value) => {
					settled = true;
					if (!current()) {
						// A pause during validation stops this load, but the shared value
						// can still reach the same read as a peer update.
						if (
							after !== undefined &&
							requestedAt !== undefined &&
							!entry.inflight &&
							entries.get(entry.key) === entry
						)
							pausedReply?.(entry, value, requestedAt, abort.signal);
						return;
					}
					entry.preview = null;
					const age = Math.max(0, hostDateNow() - Math.max(startedAt, requestedAt ?? 0));
					let selected: EntitySelection[];
					let uncertain = false;
					let verify: Prefetch | 'membership' | undefined;
					try {
						selected = selections(read, value);
						if (!current()) return;
						const missed = entry.missed;
						const prefetched = missed && pendingPrefetch(entry);
						let selectedChange = false;
						let possibleCollision = false;
						uncertain = prefetched?.discovery === 'stale' || !!entry.recovery?.changed;
						const joined = joinedAt != null && joinedAt < latestPeerChange ? joinedAt : undefined;
						const outdated =
							(invalidations || missed || joined !== undefined) &&
							selected.some(({ entity, source }) => {
								if (
									joined !== undefined &&
									(joined < Math.min(droppedSince(entity.name), cutoff) ||
										changedSince(entity.name, joined))
								)
									return true;
								const change =
									missed === 'all'
										? entry.rechecking?.types.get(entity.name)
										: missed?.get(entity.name);
								const filtered = missed === 'all' && !change;
								if (filtered && overflowMatch(entry, 'type:' + entity.name))
									possibleCollision = true;
								const mayAdd = change
									? change.mayAdd
									: filtered && overflowMatch(entry, 'put:' + entity.name);
								if (
									change
										? requestedAt === undefined || requestedAt <= change.lastStart
										: filtered && (mayAdd || overflowMatch(entry, 'remove:' + entity.name))
								) {
									if (change && !change.ids) return true;
									selectedChange = true;
									const changed = (row: unknown) => {
										const id = entity.id(row);
										if (change?.ids?.has(id)) return true;
										if (
											!possibleCollision &&
											entry.overflow &&
											(!change || ('unchanged' in change && !change.unchanged.has(id))) &&
											overflowMatch(entry, 'row:' + entity.name + ':' + id)
										)
											possibleCollision = true;
										return false;
									};
									if (Array.isArray(source) ? source.some(changed) : changed(source)) return true;
									if (!prefetched && !uncertain && mayAdd && Array.isArray(source))
										verify = 'membership';
								}
								const mark = invalidations?.get(entity.name);
								return (
									mark &&
									(mark.seq > startedSeq || (joinedAt != null && joinedAt <= (mark.at ?? Infinity)))
								);
							});
						// Removing a book can move a film onto a mixed page, even
						// when the old page selects no books.
						if (
							!outdated &&
							!possibleCollision &&
							prefetched &&
							(prefetched.discovery || selectedChange) &&
							(!Array.isArray(value) || value.length > 0) &&
							!uncertain &&
							(missed === 'all' || (entry.missedRows && missedSince(entry, 0, requestedAt)))
						) {
							if (prefetched.discovery === 'checking') uncertain = true;
							else prefetched.discovery = 'verify';
						}
						// An edit can affect membership without invalidating the rows
						// in this reply. Keep it stale while checking membership unless
						// the cache already has a newer value.
						if (prefetched?.discovery === 'verify') verify = prefetched;
						if (
							outdated ||
							possibleCollision ||
							(verify &&
								(entry.baseSeq >= startedSeq ||
									(requestedAt !== undefined &&
										entry.requestedAt !== undefined &&
										requestedAt < entry.requestedAt)))
						) {
							// Only an inconclusive history or filter match counts toward the limit.
							// A confirmed edit always starts a fresh check.
							const collisions =
								!outdated && possibleCollision ? (entry.rechecking?.collisions ?? 0) + 1 : 0;
							if (collisions >= 4) {
								if (!current()) return;
								entry.stale = true;
								entry.recovery ??= { changed: true, timer: undefined };
								return fail(new Error('Could not verify the read during continuous updates'));
							}
							const rechecking: Recheck | undefined =
								missed === 'all' ? { types: new Map(), rows: 0, collisions } : undefined;
							if (rechecking) {
								const { types } = rechecking;
								// A known row that was not edited can rule out a collision.
								const track = (name: string) => {
									if (!types.has(name))
										types.set(name, {
											ids: new Set(),
											unchanged: new Set(),
											lastStart: 0,
											mayAdd: false,
										});
									return types.get(name)!.unchanged;
								};
								for (const { entity, source } of selected) {
									const known = track(entity.name);
									for (const row of Array.isArray(source) ? source : [source])
										known.add(entity.id(row));
								}
								// A selector can alternate types or rows. Keep bounded
								// prior candidates, never the previous request's edits.
								const limit = types.size + 512;
								let size = 0;
								for (const { unchanged } of types.values()) size += unchanged.size;
								let remaining = Math.max(4096, size);
								// Retain rows that could collide again before other rows.
								const retain = (matches: boolean) => {
									if (!entry.rechecking) return;
									for (const [name, prior] of entry.rechecking.types) {
										if (types.size === limit && !types.has(name)) continue;
										const known = track(name);
										for (const id of prior.unchanged) {
											if (!remaining) break;
											if (known.has(id)) continue;
											if (matches && !overflowMatch(entry, 'row:' + name + ':' + id)) continue;
											known.add(id);
											remaining--;
										}
									}
								};
								if (entry.overflow) retain(true);
								retain(false);
							}
							const waiting = pendingPrefetch(entry);
							if (!waiting) return recheckObserved(entry, rechecking);
							return recheckPrefetch(entry, waiting, rechecking);
						}
					} catch (error) {
						// No records changed. Finish the failed read before rejecting its callers.
						if (process.env.NODE_ENV !== 'production')
							trace.readOutcome(store, read.name, abort.signal, undefined, error, accepted);
						if (current()) fail(error === undefined ? new Error('Entity selection failed') : error);
						throw error;
					}
					if (refresh && requestedAt !== undefined) entry.refresh!.requestedAt = requestedAt;
					const recovery = entry.recovery;
					const kept = adopt(
						entry,
						value,
						startedSeq,
						age,
						undefined,
						undefined,
						selected,
						undefined,
						requestedAt,
					);
					// The check overlapped another possible addition.
					if (uncertain) {
						entry.stale = true;
						entry.recovery = recovery ?? { changed: true, timer: undefined };
					}
					if (process.env.NODE_ENV !== 'production') {
						trace.apply(store, entry, 'load', abort.signal);
						if (!current()) return;
					}
					// A write or a feed may have installed an older record while this request
					// ran. If the shared table disagrees, only a later load can settle the refresh.
					if (refresh && kept) {
						// This also checks any missing rows; the view need not schedule another load.
						if (entry.span) entry.span.reloaded = true;
						if (pendingRefresh(entry)!.fallback?.seq !== attempt)
							return void invalidateEntry(entry);
						// A shared row can make the adopted value match the disputed frame.
						// Keep the conflict for the stream's bounded recheck.
						entry.stale = true;
					}
					// An unshared request dates earlier edits even in the same millisecond.
					// A later edit can still rule out peers for its own entity type.
					if (
						peerChanges &&
						(((refresh || joinedAt === null) && after === undefined) || after === Infinity) &&
						requestedAt !== undefined &&
						requestedAt < latestPeerChange &&
						// A journal receipt can reuse the owner's first lookup even on refresh.
						read.name !== options.persist?.journal?.receipt.name
					) {
						if (startedSeq > peerOverflowSeq)
							peerOverflowSince = Math.min(peerOverflowSince, requestedAt);
						latestPeerChange = peerOverflowSince;
						for (const change of peerChanges.values()) {
							if (startedSeq > change.seq) change.since = Math.min(change.since, requestedAt);
							latestPeerChange = Math.max(latestPeerChange, change.since);
						}
					}
					if (verify && !current()) return;
					entry.requestedAt = requestedAt;
					if (verify === 'membership') {
						entry.recovery ??= { changed: false, timer: undefined };
						return recheckObserved(entry);
					}
					if (verify) return recheckPrefetch(entry, verify);
					entry.invalidatedAt = 0;
					entry.reloadAfter = undefined;
					save(entry);
					finish(uncertain && !recovery);
				},
				(error) => {
					settled = true;
					if (process.env.NODE_ENV !== 'production')
						trace.readOutcome(store, read.name, abort.signal, undefined, error, accepted);
					if (!current()) return;
					// Without a value the selector can't rule out a deferred edit,
					// even a removal. A failed recheck still reports its own error.
					const prefetched = entry.missed && pendingPrefetch(entry);
					if (
						prefetched?.discovery === 'verify' ||
						(prefetched?.discovery === 'collect' && entry.preview === undefined)
					)
						return recheckPrefetch(entry, prefetched);
					// A failed first read can only show a peer requested later. The
					// owner dates error replies; a transport failure has no reply.
					if (forwarded && !entry.hasBase && !waiting && entry.reloadAfter === undefined) {
						const prefetched = pendingPrefetch(entry);
						if (prefetched) prefetched.fallbackSince = requestedAt ?? startedAt + 1;
					}
					// A peer may already have answered while this replacement was pending.
					// Keep the same inclusive cutoff as a peer reply arriving after the failure.
					if (forwarded && waiting && !refresh && entry.reloadAfter === undefined) {
						entry.peerSince = Math.max(entry.peerSince, entry.invalidatedAt);
						entry.reloadAfter = entry.invalidatedAt - 1;
					}
					fail(error);
				},
			);
		const done = refresh ? waitForRefresh(entry, work, previous, abort.signal) : work;
		if (forwarded && !entry.hasBase && !waiting && !refresh && after === undefined)
			requestTimes.set(done, startedAt);
		function fail(error: unknown): void {
			rememberFailedEdit(entry);
			entry.preview = null;
			entry.error = error;
			finish();
		}
		function finish(firstCheck = false): void {
			if (!current()) return;
			const recovery = entry.recovery;
			if (refresh) {
				// Only an adopted reply can supersede a feed that is still validating.
				const pending = pendingRefresh(entry)!;
				const { fallback } = pending;
				const disputed = finishOrder(entry, pending);
				if (entry.baseSeq === attempt) {
					// A replacement of an already finished load is itself the recheck.
					// Another conflict leaves that reply stale without extending the wait.
					if (disputed && !pending.order.recheck) {
						pending.confirmed = pending.order;
						pending.fallback = undefined;
						return void invalidateEntry(entry);
					}
				} else {
					entry.failedRefresh = pending.order;
					entry.refresh = pending.confirmed;
					if (pending.order.recheck) pending.confirmed!.failedRecheck = pending.order;
					// A recheck and its replacements already have a confirmed reply.
					if (!pending.order.recheck && fallback && entry.baseSeq <= fallback.seq) {
						const { error } = entry;
						if (fallback.edited && entry.retained)
							for (const [key, seq] of fallback.edited) {
								const row = entry.retained.get(key);
								if (row && row.seq <= seq) entry.retained.delete(key);
							}
						adopt(
							entry,
							fallback.value,
							fallback.seq,
							0,
							undefined,
							undefined,
							fallback.selected,
							undefined,
							fallback.newer,
							fallback.newer,
							fallback.receivedAt,
						);
						entry.stale = true;
						entry.error = error;
						if (recovery) entry.recovery = recovery;
						if (process.env.NODE_ENV !== 'production') {
							trace.apply(store, entry, 'feed', fallback);
							if (!current()) return;
						}
						save(entry);
					}
				}
			}
			if (startup?.pending && entry.wanted === done) entry.wanted = startup.promise;
			fly(entry, null);
			entry.abort = null;
			if (startup) {
				startup.live = true;
				finishStartup(entry, startup);
			} else commitReached([entry]);
			idle(entry);
			if (recovery && current()) recoverRead(entry, firstCheck);
		}
		fly(entry, done);
		if (waiting && read.entities && hasDemand(entry)) entry.deferred = 'keep';
		if (startup) {
			const restored = () => {
				if (!current() || entries.get(entry.key) !== entry) return;
				startup.restored = true;
				finishStartup(entry, startup);
				idle(entry);
			};
			void disk!.then(restored, restored);
		}
		// Transfer the wait before a subscriber can leave, invalidate again or throw.
		previous?.replace(done);
		if (waiting) {
			// Storage can restore a list that omits an entire type during
			// the replacement. Until then the first edit still restarts it.
			if (!refresh && read.entities && !isView(read) && !inferredEntity(read))
				waiting.discovery ??= 'replaced';
			if (refresh || waiting.replace) {
				const next = pin(entry, done, waiting);
				waiting.replace?.(next);
			} else {
				// Keep the recheck visible if a subscriber invalidates it again.
				entry.wanted = done;
				prefetches.set(done, waiting);
			}
		}
		if (process.env.NODE_ENV !== 'production') trace.activity(store, 'load', entry);
		if (starting) restoreStarted(entry);
		if (reportData) reportData('load_started');
		// A prefetch must pin the replacement a load observer just installed.
		const active = activeLoad(entry, done);
		// Commit the list with the other reads in its feed event or write reply.
		if ((waiting || previous) && reached.has(entry)) return active;
		touch(entry);
		return active;
	}

	/** Record when a request or publication settled, even if an owner is still validating frames. */
	function finishOrder(entry: Entry, { order, fallback } = pendingRefresh(entry)!): boolean {
		order.finish = ++sequence;
		order.finishedAt = frameTime();
		if (entry.baseSeq !== entry.attempt) return false;
		// A matching reply confirms the frame, but an earlier event may
		// still be validating on another stream.
		if (fallback?.seq !== entry.attempt) order.fallbackFrame = undefined;
		entry.failedRefresh = null;
		if (
			fallback?.seq !== entry.attempt ||
			(!entry.stale && sameWireValue(entry.base, fallback.value))
		)
			return false;
		entry.stale = true;
		save(entry);
		return true;
	}

	/** Install a replacement before calling abort: a transport can call refresh() from its listener. */
	function detach(entry: Entry, keepRestore = false, pause = false) {
		if (!keepRestore && typeof entry.storage === 'object') {
			const retry =
				!entry.hasBase &&
				(entry.startup || restoringCache(entry) || (entry.paused && !hasDemand(entry)));
			entry.storage = retry ? 'unchecked' : 'checked';
		}
		stopStartup(entry);
		const abort = entry.abort;
		// A cancelled first load has no owner reply to order an older peer against.
		if (abort && !entry.hasBase && entry.inflight) {
			const waiting = pendingPrefetch(entry);
			const start = waiting && requestTimes.get(entry.inflight);
			if (waiting && start !== undefined) waiting.fallbackSince = start + 1;
		}
		entry.abort = null;
		// A pause still accepts the shared result.
		if (!pause) entry.reloadAfter = undefined;
		fly(entry, null);
		entry.writeAt = undefined;
		entry.attempt = ++sequence;
		return abort;
	}

	function supersede(entry: Entry, pause = false): number {
		const abort = detach(entry, false, pause);
		const { attempt } = entry;
		if (process.env.NODE_ENV !== 'production' && abort) trace.cancel(store, entry, abort.signal);
		abort?.abort();
		return attempt;
	}

	/** Discard a load that may predate the change. Reload for observers and waiting callers. */
	function invalidateEntry(
		entry: Entry,
		after?: number,
		trigger?: object,
		through = 0,
		refresh = false,
		rechecking?: Entry['rechecking'],
	): Promise<void> | undefined {
		if (process.env.NODE_ENV !== 'production') trace.invalidated(store, entry, refresh, trigger);
		const previous = pendingRefresh(entry);
		const waiting = pendingPrefetch(entry);
		// For a dated value, load() checks the owner's exact tag invalidation
		// time. Only unsolicited peer replies need the local clock as well.
		let requestSince = entry.requestedAt === undefined ? undefined : entry.peerSince;
		if (previous) refresh = true;
		if (refresh) {
			// A feed's shared reload is a valid replacement only if the owner already
			// had this refresh when the event arrived.
			if (!previous || !entry.abort || entry.read.entities || previous.order.id > through)
				after = undefined;
		} else if (after !== undefined) {
			const pending = entry.reloadAfter;
			const fetching = hasDemand(entry);
			// Entity edits can leave the original request date intact. A local change
			// has no owner date, so a fetching reader needs its own request.
			const join =
				entry.hasBase &&
				entry.requestedAt !== undefined &&
				(pending !== undefined || (!entry.inflight && !entry.stale));
			const ownRequest = fetching && !join;
			if (entry.read.entities || (ownRequest && !waiting)) {
				after = Infinity;
			} else {
				// A prefetch can still take a newer peer value if its own request fails.
				if (ownRequest) requestSince = Infinity;
				// Keep the local time limit across owner events instead of dating them by delivery.
				if (pending === undefined && (!fetching || waiting)) {
					const published = entry.requestedAt === undefined && entry.baseSeq > 0;
					entry.peerSince = Math.max(
						entry.peerSince,
						entry.stale || entry.requestedAt === undefined ? entry.invalidatedAt : 0,
						published ? entry.fetchedAt + 1 : 0,
					);
				}
				after = Math.max(after, entry.requestedAt ?? 0, pending ?? 0);
			}
		}
		entry.stale = true;
		entry.invalidatedAt = hostDateNow() + 1;
		// A local receive has no owner timestamp to order a later shared replacement.
		if (through === Infinity && after === undefined) entry.peerSince = entry.invalidatedAt;
		if (!refresh && restoringCache(entry)) return;
		// An internal recheck keeps the caller even without subscribers.
		if (waiting && entry.read.entities)
			waiting.idle =
				!!waiting.replace && !!entry.abort && entry.hasBase && !refresh && !hasDemand(entry);
		const abort = detach(entry, refresh);
		// Marking an unread entry would persist a deletion. Tag invalidation
		// independently records staleness while its restore is outstanding.
		if (!needsStorage(entry) && typeof entry.storage !== 'object') persisted?.mark(entry.key);
		let next: Promise<void> | undefined;
		try {
			// A loadMore caller can await an observed page without pinning it.
			if (waiting || refresh || hasDemand(entry)) {
				if (rechecking) entry.rechecking = rechecking;
				// Without an owner timestamp, a replacement could rejoin the invalidated request.
				if (waiting && !refresh) after ??= Infinity;
				next = load(entry, refresh, after, previous, waiting, requestSince);
				if (entry.recovery) paceRecovery(entry);
			} else {
				// A paused reader can take a peer's reload started before this tab heard the change.
				entry.reloadAfter = Number.isFinite(after) ? after : undefined;
				restoreCached(entry);
				touch(entry);
				idle(entry);
			}
		} finally {
			if (process.env.NODE_ENV !== 'production' && abort) {
				// Only follow work replaced by the cancellation callback.
				const joined = entry.inflight;
				trace.cancel(store, entry, abort.signal);
				if (next && entry.inflight !== joined) next = activeLoad(entry, next);
			}
			abort?.abort();
		}
		return next;
	}

	function invalidate(tags: readonly string[], after?: number, frame?: FeedInvalidation): void {
		assertLive();
		if (process.env.NODE_ENV !== 'production') {
			const s = inspection(store);
			s?.emit({ ...s.links(tags), type: 'invalidate', tags });
		}
		persisted?.invalidated(tags, after);
		invalidateSeeds(tags);
		// Direct invalidations already get an exact owner date, including clock ties.
		if (frame) rememberPeerChanges(tags, frame.lastStart);
		for (const entry of entries.values()) {
			if (frame?.deferred?.has(entry)) continue;
			if (affects(entry, tags)) {
				if (frame && entry.snapshot?.preview) reached.add(entry);
				invalidateEntry(entry, after, tags, frame?.through);
			}
			// A replacement can't look up direct invalidations for types it omits.
			else if (
				entry.inflight &&
				entry.read.entities &&
				(frame
					? !frame.predatesLoad?.(entry)
					: !entry.abort || entry.recovery || pendingPrefetch(entry)?.discovery)
			)
				rememberTags(entry, tags, frame?.receivedAt ?? sequence, frame?.lastStart);
		}
	}

	function affects(entry: Entry, tags: Iterable<string>): boolean {
		for (const tag of tags) if (entry.tags.includes(tag) || entry.names.has(tag)) return true;
		return false;
	}

	function deferOtherRow(entry: Entry, entity: Entity<any>, id: string): boolean {
		if (
			!entry.abort ||
			!entry.hasBase ||
			hasDemand(entry) ||
			isView(entry.read) ||
			entry.tags.includes(entity.name) ||
			(!pendingPrefetch(entry) && !entry.recovery)
		)
			return false;
		const held = selecting.get(recordKey(entity, id));
		if (held === entry || (held instanceof Set && held.has(entry))) return false;
		return deferEntityChange(entry, entity.name);
	}

	/** A write's own tags plus its entity's name. */
	function writeTags(write: Write<any, any>, own: readonly string[]): readonly string[] {
		return write.effect ? [...own, write.effect.entity.name] : own;
	}

	/**
	 * The tags a write affects `entry` through. A view settles a removal, or a
	 * write whose reply carries its record, from the shared table, so only the
	 * write's `own` tags reach it.
	 */
	function viewTags(entry: Entry, own: readonly string[], tags: readonly string[], local: boolean) {
		return entry.span && local ? own : tags;
	}

	/** Whether a write's views can settle from the shared table, before its reply is read. */
	function settlesLocally(write: Write<any, any>): boolean {
		return (
			write.effect?.kind === 'remove' || (write.effect !== undefined && write.record !== undefined)
		);
	}

	/**
	 * Each read's entries by `lookupKey` of their input, so a render asking for
	 * a read again finds it without encoding the input. An entry leaves when it
	 * is evicted.
	 */
	const lookups = new Map<Read<any, any>, Map<string, Entry>>();
	function entryFor(read: Read<any, any>, input: unknown): Entry {
		const lookup = lookupKey(input);
		let byInput = lookup === null ? undefined : lookups.get(read);
		const found = byInput?.get(lookup!);
		if (found && entries.get(found.key) === found) return found;
		const key = entryKey(read.name, input);
		const entry = entries.get(key) ?? createEntry(read, input, key);
		if (lookup !== null) {
			if (!byInput) lookups.set(read, (byInput = new Map()));
			byInput.set(lookup, entry);
		}
		return entry;
	}

	function createEntry(read: Read<any, any>, input: unknown, key: string): Entry {
		const created: Entry = {
			read,
			input,
			key,
			subscribers: new Set(),
			paused: 0,
			handle: {
				getSnapshot() {
					if (retired || fenced) return HIDDEN;
					const current = entries.get(key) ?? created;
					return (current.snapshot ??= buildSnapshot(current));
				},
				subscribe(notify, options) {
					if (retired) return () => {};
					// A handle outlives its entry's retention; observing it again restores the entry.
					const current = entries.get(key);
					if (current && current !== created) return current.handle.subscribe(notify, options);
					if (!current) {
						created.storage = 'unchecked';
						if (forwarded && read.entities) trackPeerNames(created.tags, 1);
						entries.set(key, created);
					}
					clearHostTimeout(created.keepTimer);
					created.keepTimer = undefined;
					if (options?.fetch === false) return subscribePaused(created, notify);
					// Age reloads a value only for the first fetching observer of a value already served.
					const aged = !hasDemand(created) && created.served && isStale(created);
					if (created.deferred === 'restart' && !created.missed) created.deferred = 'keep';
					created.subscribers.add(notify);
					if (process.env.NODE_ENV !== 'production') trace.activity(store, 'subscribe', created);
					created.served = true;
					if (!created.hasBase || created.stale || aged) void load(created);
					return () => {
						if (!created.subscribers.delete(notify)) return;
						// Only the prefetch keeps this replacement alive. Reuse it
						// across the gap unless a change needs a new request.
						if (read.cancel && !hasDemand(created) && pendingPrefetch(created)?.discovery)
							created.deferred = 'restart';
						if (process.env.NODE_ENV !== 'production')
							trace.activity(store, 'unsubscribe', created);
						if (retired) return;
						if (created.recovery && !hasDemand(created)) cancelRecoveryTimer(created);
						if ((created.abort || created.startup?.pending) && unwanted(created)) {
							supersede(created, true);
							restoreCached(created);
							touch(created);
						}
						idle(created);
					};
				},
				refresh() {
					if (retired) return NEVER;
					const current = entryFor(read, input);
					if (process.env.NODE_ENV !== 'production') trace.activity(store, 'refresh', current);
					// Two refreshes before dispatch can use the same new request.
					const pending = pendingRefresh(current);
					if (pending && !pending.sent) {
						const joined = current.inflight!;
						// A peer may already have started the reload shared by this feed change.
						requestTimes.delete(current.abort!.signal);
						current.reloadAfter = undefined;
						pending.order.start = ++sequence;
						if (process.env.NODE_ENV !== 'production') trace.activity(store, 'join', current);
						return activeLoad(current, joined);
					}
					return invalidateEntry(current, undefined, undefined, 0, true)!;
				},
			},
			tags: tagsFor(read.tags, input),
			base: undefined,
			hasBase: false,
			names: new Set(),
			fetchedAt: 0,
			requestedAt: undefined,
			invalidatedAt: 0,
			reloadAfter: undefined,
			writeAt: undefined,
			peerSince: 0,
			baseSeq: 0,
			forgetSeq: 0,
			error: undefined,
			stale: false,
			served: false,
			attempt: 0,
			refresh: null,
			failedRefresh: null,
			inflight: null,
			abort: null,
			keepTimer: undefined,
			expireTimer: undefined,
			preview: null,
			wanted: null,
			snapshot: null,
			span: null,
			storage: 'unchecked',
			startup: null,
			projected: null,
			retained: null,
			related: EMPTY as string[],
		};
		if (forwarded && read.entities) trackPeerNames(created.tags, 1);
		entries.set(key, created);
		handles.set(created.handle, created);
		const seed = seeds.get(key);
		if (seed) {
			let reload: Set<Entry> | undefined;
			try {
				reload = adoptSeed(created, seed);
			} finally {
				// Selecting entities can throw. Sharing an accepted seed can synchronously forget it.
				if (reportData) reportData(created.hasBase ? 'seed_accepted' : 'seed_rejected');
			}
			if (reload) {
				if (process.env.NODE_ENV !== 'production') trace.apply(store, created, 'seed');
				save(created);
				seededHere?.(created, entryKey(created.read.name, wireInput(created)));
				// A seed is adopted while a render asks for its read.
				if (reload.size > 0) queueMicrotask(() => !retired && reloadAll(reload));
			}
		} else if (reportData) reportData('seed_absent');
		idle(created);
		return created;
	}

	/** Move every edit to a created record from its operation ID to the server's ID. */
	/**
	 * Move every edit to a created record from its operation ID to the server's
	 * ID. Writes already queued keep their order: the record's queue moves to the
	 * new key, and a later write that still names the operation ID is rewritten.
	 */
	function assignId(operation: Operation, serverId: string): void {
		const { entity } = operation.write.effect!;
		const local = operation.entityId;
		const localKey = recordKey(entity, local);
		const serverKey = recordKey(entity, serverId);
		assigned.set(localKey, serverId);
		for (const item of operations) {
			if (item.write.effect?.entity.name !== entity.name || item.entityId !== local) continue;
			item.entityId = serverId;
			item.input = renameId(entity, item.input, local, serverId);
			item.raw = renameId(entity, item.raw, local, serverId);
			item.draft = renameId(entity, item.draft, local, serverId);
		}
		const tail = queues.get(localKey);
		if (tail && !queues.has(serverKey)) {
			queues.set(serverKey, tail);
			const release = () => {
				if (queues.get(serverKey) === tail) queues.delete(serverKey);
			};
			tail.then(release, release);
		}
	}

	// A supplied list can omit an entire type added since it was requested,
	// so checking just the entities it selects would miss that addition.
	function mayOmitAddition(entry: Entry, waiting?: Prefetch, startedSeq = 0, after = 0) {
		if (
			!entry.recovery?.changed &&
			waiting?.discovery !== 'verify' &&
			waiting?.discovery !== 'stale'
		)
			return false;
		return missedSince(entry, startedSeq, after);
	}

	function missedSince(entry: Entry, startedSeq: number, after = 0) {
		const { missed } = entry;
		if (!missed) return false;
		if (missed === 'all' || entry.overflow) return true;
		for (const change of missed.values())
			if (change.seq > startedSeq && change.lastStart >= after) return true;
		return false;
	}

	// Compare receipt with the start of the publication or the local write.
	// For peer writes compare with the owner's last tick before dispatch.
	// The announcement and reply may both arrive late.
	function replacementSelections(
		entry: Entry,
		value: unknown,
		startedSeq = 0,
		after = 0,
		publishing = false,
	) {
		const { attempt } = entry;
		const selected = selections(entry.read, value);
		if (retired || entry.attempt !== attempt) return null;
		const { missed } = entry;
		if (!missed) return selected;
		// The supplied value can also miss a first row added while it validated.
		const outdated =
			mayOmitAddition(entry, pendingPrefetch(entry), startedSeq, after) ||
			selected.some(({ entity, source }) => {
				if (missed === 'all') return true;
				if (entry.overflow && overflowMatch(entry, 'type:' + entity.name)) return true;
				const change = missed.get(entity.name);
				if (!change || change.seq <= startedSeq || change.lastStart < after) return false;
				const { ids } = change;
				if (!publishing || !ids) return true;
				const removed = (row: unknown) => ids.has(entity.id(row));
				return Array.isArray(source) ? source.some(removed) : removed(source);
			});
		if (retired || entry.attempt !== attempt) return null;
		if (!outdated) return selected;
		invalidateEntry(entry, Infinity);
		return null;
	}

	// The write already returned. A subscriber error must not reject a read's wait.
	function reportWriteError(error: unknown): void {
		if (typeof reportError === 'function') reportError(error);
		else console.error(error);
	}

	// A failed replacement rejects this wait. A later prefetch must be able to retry.
	function failReplacement(entry: Entry, error: unknown) {
		rememberFailedEdit(entry);
		entry.error = error === undefined ? new Error('Entity selection failed') : error;
		entry.stale = true;
		entry.writeAt = undefined;
		fly(entry, null);
		idle(entry);
		recoverRead(entry);
		return entry.error;
	}

	/** A confirmed write refreshes the reads it returned and marks the rest it affects stale. */
	function confirm(
		operation: Operation,
		reply?: DataReply & { ok: true },
		output?: unknown,
		dispatchedAt?: number,
		receivedAt = sequence,
	): void {
		const { write } = operation;
		if (write.effect?.kind === 'create' && write.serverId) {
			if (output === undefined) {
				operation.gate?.reject(new DependencyError());
			} else {
				assignId(operation, write.serverId(output));
			}
		}
		operation.status = 'confirmed';
		operation.settledSeq = ++sequence;
		if (process.env.NODE_ENV !== 'production') trace.settle(store, operation, true, output);
		operation.gate?.resolve();
		// Views take a removal or a returned record into the shared table, so they need no reload.
		// A reply that could not be read carries no record, and its views reload.
		const reload = new Set<Entry>();
		if (process.env.NODE_ENV !== 'production') {
			const s = inspection(store);
			s?.link(reload, { ...s.links(operation), writeId: operation.id });
		}
		const { effect } = write;
		let local = false;
		const record = effect && write.record && output !== undefined ? write.record(output) : null;
		// A refresh may already have committed its rows when an older edit settles.
		// Keep those rows and reload the affected reads to learn which change won.
		const newer = (entry: Entry) => predatesRefresh(operation, confirmedRefresh(entry));
		const conflict = effect && hasNewerCopy(effect.entity, operation.entityId, record, newer);
		if (conflict) {
			operation.overtaken = true;
		} else if (effect?.kind === 'remove') {
			deleteRecord(effect.entity, operation.entityId, reload);
			local = true;
		} else if (effect && record !== null) {
			const created = effect.kind === 'create';
			putRecord(effect.entity, record, operation.settledSeq, null, reload, created, operation);
			local = true;
		}
		const writeAt = reply && requestTimes.get(reply);
		const refreshed = new Set<Entry>();
		const pending: Promise<() => Entry | undefined>[] = [];
		let committed: Promise<void>;
		for (const item of reply?.refreshed ?? []) {
			const entry = wireEntry(entryKey(item.name, item.input));
			if (!entry) continue;
			const waiting = pendingPrefetch(entry);
			// Another request, invalidation or write reply overtook this write. The server
			// gives no ordering between them, so reload rather than publishing an older value.
			// Another tab may have sent its write before this refresh but announced it during the load.
			// An entity prefetch can restart after an edit and no longer track it.
			// A write announced before that restart cannot supply its replacement.
			const selecting = waiting && entry.read.entities;
			const since = dispatchedAt ?? (selecting ? operation.madeSeq : receivedAt);
			// A late announcement can also follow the restart. Only the owner's
			// last start before dispatch can put that write after a local edit.
			const after = selecting && dispatchedAt === undefined ? (operation.after ?? 0) : Infinity;
			const overtaken =
				attemptOf(entry) > since ||
				(entry.refresh && Math.max(entry.refresh.finish, entry.refresh.start) > operation.madeSeq);
			if (
				// A write may have read this value before refresh() was called in another tab.
				// Let the refresh follow a new load instead of aborting it to validate the reply.
				conflict ||
				pendingRefresh(entry) ||
				mayOmitAddition(entry, waiting, dispatchedAt, operation.after) ||
				after < peerOverflowSince ||
				(after < latestPeerChange &&
					[...entry.names].some((name) => changedSince(name, after, true))) ||
				// A later peer read may already be the stale fallback for this prefetch.
				// Recheck it instead of replacing it with the write's older copy.
				(waiting && entry.hasBase && writeAt !== undefined && (entry.requestedAt ?? 0) > writeAt) ||
				(overtaken &&
					(entry.baseSeq <= operation.madeSeq || entry.stale || entry.inflight || entry.span))
			) {
				reload.add(entry);
				continue;
			}
			refreshed.add(entry);
			// The refreshed value supersedes any load that preceded this write.
			// Detaching clears missed changes and can drop direct invalidations.
			// The write's reply can still select those entities for the first time.
			if (peerChanges && after < latestPeerChange) {
				for (const [name, change] of peerChanges) {
					if (after === change.confirmedAt) {
						if (entry.missed !== 'all' && entry.missed?.get(name)?.lastStart === after)
							entry.missed.delete(name);
					} else if (after < change.since) rememberMissed(entry, name, change.seq);
				}
			}
			if (selecting && invalidations) {
				for (const [tag, mark] of invalidations)
					if (mark.seq > (dispatchedAt ?? 0)) rememberMissed(entry, tag, mark.seq, mark.at);
			}
			const { missed, overflow } = entry;
			const abort = overtaken ? null : detach(entry);
			const attempt = overtaken ? attemptOf(entry) : entry.attempt;
			const startedSeq = ++sequence;
			// Reads in one reply commit together, but each can be replaced independently.
			let validating: Promise<void> | undefined;
			let failure: unknown;
			if (waiting || entry.recovery) {
				validating = Promise.resolve().then(async () => {
					await committed;
					if (failure !== undefined && pendingPrefetch(entry, validating)) throw failure;
				});
				fly(entry, validating);
				entry.writeAt = writeAt;
				entry.missed = missed;
				entry.overflow = overflow;
				if (waiting?.replace)
					waiting.replace(waitForPrefetch(validating, waiting.fallbackSince, waiting));
				else if (waiting) prefetches.set(validating, waiting);
			}
			if (process.env.NODE_ENV !== 'production' && abort) trace.cancel(store, entry, abort.signal);
			abort?.abort();
			const current = () => {
				if (retired || entries.get(entry.key) !== entry) return false;
				if (attemptOf(entry) === attempt) return true;
				// A partial feed edit can supersede the refresh while its schema validates.
				// The edit cannot account for the rest of the reply; a later full load can.
				if (
					validating
						? entry.inflight === validating
						: !entry.inflight && !entry.stale && entry.baseSeq < startedSeq
				)
					invalidateEntry(entry, undefined, reload);
				return false;
			};
			// One failed read must not prevent another from finishing its wait.
			const guard = (commit: () => Entry | undefined) => () => {
				try {
					return commit();
				} catch (error) {
					if (!retired && entries.get(entry.key) === entry && entry.attempt === attempt) {
						failure = failReplacement(entry, error);
						return entry;
					}
					// An invalidation already transferred the wait before a subscriber threw.
					reportWriteError(error);
					return undefined;
				}
			};
			pending.push(
				Promise.resolve()
					.then(() => (ownerValidated(reply) ? item.value : parse(entry.read.output, item.value)))
					.then(
						(value) =>
							guard(() => {
								if (!current()) return undefined;
								if (overtaken) {
									// The feed can echo this write before its reply arrives.
									if (!sameWireValue(entry.base, value)) invalidateEntry(entry, undefined, reload);
									return undefined;
								}
								// As old as the write that carried it, whose own edit the server had applied.
								const edited = effect && recordKey(effect.entity, operation.entityId);
								const older = (change: Change, key: string) =>
									operation.madeSeq < change.seq &&
									change.seq !== operation.settledSeq &&
									(key !== edited || change === removed.get(key));
								// If selection starts a recheck, commit its pending state
								// with the other values in this reply.
								if (entry.read.entities) reached.add(entry);
								const selected = replacementSelections(entry, value, dispatchedAt, operation.after);
								if (selected === null) return undefined;
								const kept = adopt(
									entry,
									value,
									startedSeq,
									0,
									undefined,
									undefined,
									selected,
									older,
									newer,
								);
								// Order this copy by confirmation, not the end of validation.
								if (validating) entry.requestedAt = writeAt;
								if (process.env.NODE_ENV !== 'production')
									trace.apply(store, entry, 'write', reload);
								save(entry);
								// A write whose own tags reach the read may have changed those records too.
								if (kept && affects(entry, own)) {
									if (entry.span) entry.span.omitted = true;
									else invalidateEntry(entry, undefined, reload);
								}
								if (validating && entry.inflight === validating) {
									fly(entry, null);
									idle(entry);
								}
								return entry;
							}),
						() =>
							guard(() => {
								if (current()) invalidateEntry(entry, undefined, reload);
								return undefined;
							}),
					),
			);
		}
		// One reply is one server transaction: adopt every value, then notify.
		if (pending.length > 0) {
			committed = Promise.all(pending).then((commits) => {
				const adopted = commits.map((adopt) => adopt());
				commitReached(
					adopted.filter((entry): entry is Entry => entry !== undefined),
					reportWriteError,
				);
			});
		}
		const own = tagsFor(write.invalidates, operation.input);
		const tags = writeTags(write, own);
		// Saved values no entry holds now are marked too, for the session that restores them.
		rememberPeerChanges(tags, writeAt, true);
		persisted?.invalidated(tags, writeAt);
		applied?.(tags, reply);
		const editedId = write.serverId && output === undefined ? undefined : operation.entityId;
		let hidden: Entry[] | undefined;
		for (const entry of entries.values()) {
			// A first load of a read that selects entities has no value yet to say which ones,
			// and may predate the write. Reads that select none are untouched unless a tag names them.
			if (refreshed.has(entry)) continue;
			const relevant = viewTags(entry, own, tags, local);
			const unknown = !entry.hasBase && entry.read.entities && tags.length > 0;
			const deferred =
				effect &&
				editedId !== undefined &&
				relevant === tags &&
				entry.names.has(effect.entity.name) &&
				!affects(entry, own) &&
				deferOtherRow(entry, effect.entity, editedId);
			if ((!deferred && affects(entry, relevant)) || (unknown && !deferEntityChange(entry, tags)))
				reload.add(entry);
			else if (forwarded || entry.attempt <= receivedAt) {
				// A bulk write can change a first list without naming a row.
				if (unknown && !hasDemand(entry) && !excludes(entry.read, tags)) entry.deferred = 'restart';
				rememberTags(entry, own, operation.settledSeq, writeAt);
				if (effect && relevant === tags && entry.inflight && entry.read.entities) {
					// A patch can move a record into a list, but not into another ID's lookup.
					rememberMissed(
						entry,
						effect.entity.name,
						operation.settledSeq,
						writeAt,
						editedId,
						effect.kind !== 'remove',
					);
				}
				if (relevant.length && hidePreview(entry, reload)) (hidden ??= []).push(entry);
			}
		}
		reloadAll(reload, writeAt);
		if (hidden) commit(hidden, reportWriteError);
		if (!operation.write.effect) operations = operations.filter((item) => item !== operation);
		collect();
		if (durable.has(operation.write)) persisted!.unjournal(operation.id);
	}

	/** The entry a reply for `key` belongs to: the read, or a view that asked for that window with its margin. */
	function wireEntry(key: string): Entry | undefined {
		const entry = entries.get(key);
		if (entry) return entry;
		for (const candidate of entries.values()) {
			if (candidate.span && entryKey(candidate.read.name, wireInput(candidate)) === key) {
				return candidate;
			}
		}
		return undefined;
	}

	function remove(operation: Operation): void {
		operations = operations.filter((item) => item !== operation);
		if (process.env.NODE_ENV !== 'production') trace.settle(store, operation, false);
		touchEdit(operation);
		if (durable.has(operation.write)) persisted!.unjournal(operation.id);
	}

	/** Name an uncertain write's outcome once a receipt has established it. */
	function settleOperation(operation: Operation, confirmed: boolean, value: unknown): void {
		if (confirmed) {
			confirm(operation, undefined, value);
			touchEdit(operation);
		} else {
			remove(operation);
			operation.gate?.reject(new DependencyError());
		}
	}

	/** Ask the server whether it applied the journaled write `id`. */
	async function receipt(id: string) {
		const { receipt } = options.persist!.journal!;
		let reply: DataReply;
		const lookup: DataRequest = { kind: 'read', name: receipt.name, input: { operationId: id } };
		try {
			reply = await request(lookup, retiring.signal);
		} catch (error) {
			if (process.env.NODE_ENV !== 'production') {
				const s = inspection(store);
				s?.emit({
					...s.links(lookup),
					type: 'outcome',
					kind: 'read',
					name: receipt.name,
					writeId: id,
					status: retired ? 'cancelled' : 'failed',
					error,
				});
			}
			throw error;
		}
		const { ok } = reply;
		if (process.env.NODE_ENV !== 'production') {
			const s = inspection(store);
			s?.emit({
				...s.links(lookup),
				type: 'outcome',
				kind: 'read',
				name: receipt.name,
				writeId: id,
				status: ok ? 'success' : 'refused',
				reply,
			});
		}
		if (!ok) throw new DataError(reply.code);
		return ownerValidated(reply)
			? (reply.value as { applied: boolean; value?: unknown })
			: parse(receipt.output, reply.value);
	}

	/** Settle an uncertain durable write by its receipt; one whose receipt cannot be read stays uncertain. */
	function settleByReceipt(operation: Operation): void {
		void receipt(operation.id).then(
			({ applied, value }) => {
				if (!retired && operation.status === 'uncertain')
					settleOperation(operation, applied, value);
			},
			() => {},
		);
	}

	/**
	 * Show the durable writes a previous session left unsettled, then settle
	 * each by its receipt. Nothing is sent again; a write whose receipt cannot be
	 * read stays uncertain, and in the journal for the next start.
	 */
	async function recover(journal: NonNullable<PersistOptions['journal']>): Promise<void> {
		const recovered: Operation[] = [];
		const obsolete: string[] = [];
		const journaled = await persisted!.recover();
		for (const item of journaled) {
			const { id, name, raw, order } = item;
			const write = journal.writes.find((each) => each.name === name);
			if (write) {
				try {
					// A shared owner validated the input of each write it gave one.
					const input =
						ownerValidated(journaled) && 'input' in item
							? item.input
							: await parse(write.input, raw);
					recovered.push(operationFor(id, write, input, raw, 'uncertain'));
					continue;
				} catch {
					// A compatible build may still recover this operation during the grace period.
				}
			}
			if (hostDateNow() - order[0] >= 30 * 24 * 60 * 60 * 1000) obsolete.push(id);
		}
		if (retired) return;
		// Recovered writes were submitted before anything this session submitted.
		if (recovered.length) {
			operations = [...recovered, ...operations];
			for (const operation of recovered) reachEdit(operation);
			commitReached();
		}
		for (const operation of recovered) settleByReceipt(operation);
		// Obsolete writes have no usable effect metadata. Check one receipt at a time.
		for (const id of obsolete) {
			if (retired) return;
			const outcome = await receipt(id).catch(() => undefined);
			if (retired || !outcome || typeof outcome.applied !== 'boolean') continue;
			if (outcome.applied) {
				persisted!.invalidated([null]);
				seedsStale = true;
				for (const entry of entries.values()) invalidateEntry(entry);
			}
			persisted!.unjournal(id);
		}
	}

	/**
	 * `input` is the validated value the optimistic edit uses. `raw` is what the caller
	 * passed, and it is what crosses the wire: the server validates again, and a schema
	 * that transforms its input would refuse its own output.
	 */
	function operationFor(
		id: string,
		write: Write<any, any>,
		input: unknown,
		raw: unknown,
		status: Operation['status'],
		madeSeq = sequence,
	): Operation {
		const { effect } = write;
		const creates = effect?.kind === 'create';
		let entityId = effect ? (creates ? id : effect.entity.id(input)) : '';
		const serverId =
			effect && !creates ? assigned.get(recordKey(effect.entity, entityId)) : undefined;
		if (serverId !== undefined) {
			// The caller still holds the operation ID of a record the server has since named.
			input = renameId(effect!.entity, input, entityId, serverId);
			raw = renameId(effect!.entity, raw, entityId, serverId);
			entityId = serverId;
		}
		return {
			id,
			write,
			input,
			raw,
			entityId,
			draft: creates
				? write.draft
					? write.draft(input, id)
					: { ...(input as object), [effect!.entity.key]: id }
				: undefined,
			gate: null,
			status,
			madeSeq,
			settledSeq: 0,
		};
	}

	/** Hold a record's queue behind a write. A create holds it until its outcome is known, even if uncertain. */
	function hold(operation: Operation, queueKey: string, sent: Promise<unknown>): void {
		let held = sent;
		if (operation.write.effect!.kind === 'create') {
			let resolve!: () => void;
			let reject!: (error: unknown) => void;
			const promise = new Promise<void>((done, fail) => {
				resolve = done;
				reject = fail;
			});
			promise.catch(() => {});
			operation.gate = { promise, resolve, reject };
			held = promise;
		}
		queues.set(queueKey, held);
		const release = () => {
			if (queues.get(queueKey) === held) queues.delete(queueKey);
		};
		held.then(release, release);
	}

	function send(write: Write<any, any>, input: unknown, raw: unknown): Promise<any> {
		const id = crypto.randomUUID();
		const operation = operationFor(id, write, input, raw, 'pending');
		if (process.env.NODE_ENV !== 'production')
			inspection(store)?.emit({
				type: 'write',
				name: write.name,
				input: raw,
				writeId: id,
				attemptId: id,
			});
		const { effect } = write;
		operations.push(operation);
		touchEdit(operation);
		// A durable write is in the journal before it can reach the server.
		const journaled = durable.has(write)
			? persisted!.journal({ id, name: write.name, raw: operation.raw })
			: null;

		let dispatchedAt = 0;
		let attempt: AbortSignal | undefined;
		const deliver = () => {
			dispatchedAt = operation.madeSeq = sequence;
			const own = tagsFor(write.invalidates, operation.input);
			const tags = writeTags(write, own);
			const refresh: { name: string; input: unknown }[] = [];
			for (const entry of entries.values()) {
				if (refresh.length === MAX_REFRESH) break;
				const viewed = viewTags(entry, own, tags, settlesLocally(write));
				if (hasDemand(entry) && affects(entry, viewed)) {
					refresh.push({ name: entry.read.name, input: wireInput(entry) });
				}
			}
			// Read at send time: a server-assigned ID may have replaced the operation ID.
			const signal = new AbortController().signal;
			// A tool may attach after dispatch but before the replica receives this delivery.
			if (process.env.NODE_ENV !== 'production') attempt = signal;
			return request(
				{ kind: 'write', name: write.name, input: operation.raw, operationId: id, refresh },
				signal,
			);
		};
		const dispatch = journaled
			? () =>
					journaled.then(deliver, (error) => {
						throw new UnsentError(error);
					})
			: deliver;

		// Writes to one entity are sent in submission order, so the last edit wins on the
		// server too. After a write that failed to arrive, the next is still sent; after a
		// refused create, writes to its record are refused unsent.
		const queueKey = effect ? recordKey(effect.entity, operation.entityId) : undefined;
		const previous = queueKey === undefined ? undefined : queues.get(queueKey);
		const sent = previous
			? previous.then(dispatch, (error) => {
					if (retired || error instanceof DependencyError) throw new DependencyError();
					return dispatch();
				})
			: dispatch();
		if (queueKey !== undefined) hold(operation, queueKey, sent);

		return sent.then(
			async (reply) => {
				const { ok } = reply;
				if (process.env.NODE_ENV !== 'production')
					trace.writeOutcome(
						store,
						operation,
						ok ? 'success' : 'refused',
						reply,
						undefined,
						attempt,
					);
				if (retired) throw new DataRetiredError(ok ? id : undefined);
				if (!ok) {
					remove(operation);
					operation.gate?.reject(new DependencyError());
					throw new DataError(reply.code, reply.data, reply.issues);
				}
				// A local read started during validation already includes this write.
				const receivedAt = sequence;
				let output: unknown;
				try {
					output =
						write.output && !ownerValidated(reply)
							? await parse(write.output, reply.value)
							: reply.value;
				} catch (error) {
					// The server applied the write; only its reply is unreadable.
					if (process.env.NODE_ENV !== 'production') {
						const s = inspection(store);
						s?.emit({
							...s.links(operation),
							type: 'validation',
							kind: 'write',
							name: write.name,
							writeId: id,
							error,
						});
					}
					if (!retired) confirm(operation, reply, undefined, dispatchedAt, receivedAt);
					throw error;
				}
				if (retired) throw new DataRetiredError(id);
				confirm(operation, reply, output, dispatchedAt, receivedAt);
				if (write.serverId || settlesLocally(write)) touchEdit(operation);
				return output;
			},
			(error) => {
				const unsent = error instanceof UnsentError;
				if (process.env.NODE_ENV !== 'production')
					trace.writeOutcome(
						store,
						operation,
						unsent ? 'unsent' : 'uncertain',
						undefined,
						error,
						attempt,
					);
				if (retired) throw new DataRetiredError(unsent ? undefined : id);
				if (unsent) {
					remove(operation);
					operation.gate?.reject(new DependencyError());
					throw error;
				}
				operation.status = 'uncertain';
				throw new DataUncertainError(id, error);
			},
		);
	}

	/** Each handle's entry, so a reader holding only the handle can wait for its load. */
	const handles = new WeakMap<ReadHandle<unknown>, Entry>();
	function prefetch(read: Read<any, any>, input: unknown): Promise<void> {
		if (retired) return NEVER;
		// A suspended reader waits for the account to be confirmed, then shows what is held.
		if (fenced) return fenced.lifted;
		return prefetchLoad(entryFor(read, input));
	}

	function prefetchLoad(entry: Entry, firstValue = false): Promise<void> {
		if (process.env.NODE_ENV !== 'production') trace.activity(store, 'prefetch', entry);
		// Load when a first reader would: a value no one has been shown yet, such
		// as a seed a hydrating route prefetches, is not reloaded for its age.
		const current = entry.hasBase && !entry.stale && !(entry.served && isStale(entry));
		if (current) return Promise.resolve();
		const work = load(entry);
		if (!firstValue) return pin(entry, work);
		entry.wanted = work;
		if (!entry.abort) {
			const prefetched = pendingPrefetch(entry, work);
			// A restore shared with a prefetch follows the confirmed reply.
			// A suspended reader can wake for a replacement preview sooner.
			if (prefetched || refreshes.has(work) || typeof entry.storage === 'object')
				return firstValueOf(entry, prefetched?.promise ?? work);
		}
		// Only a suspended reader can use a preview. Other callers sharing
		// an entity recheck, including loadMore(), need the confirmed reply.
		return entry.read.entities && !entry.startup?.pending ? firstValueOf(entry, work) : work;
	}

	// Suspended readers share the first usable value. Each load still has its
	// own failure: an abandoned request may never answer.
	function firstValueOf(entry: Entry, work: Promise<void>): Promise<void> {
		if (entry.first?.work !== work) {
			let wake = entry.first?.wake;
			const ready = entry.first?.ready ?? new Promise<void>((resolve) => (wake = resolve));
			const promise = Promise.race([work, ready]).finally(() => {
				if (entry.first?.work === work) entry.first = undefined;
			});
			entry.first = { work, promise, ready, wake: wake! };
		}
		return entry.first.promise;
	}

	function dispose(cause?: 'owner-lost'): Promise<void> {
		if (retirement) return retirement;
		if (!disposal) {
			disposal = persisted ? persisted.dispose() : Promise.resolve();
			end(cause);
		}
		return disposal;
	}

	function end(cause?: 'owner-lost'): void {
		if (retired) return;
		retired = true;
		const closing = process.env.NODE_ENV !== 'production' ? closeInspection(store) : undefined;
		const reason = new DataRetiredError();
		if (cause) reason.cause = cause;
		retiring.abort(reason);
		if (process.env.NODE_ENV !== 'production')
			closing?.emit({ type: retirement ? 'retire' : 'dispose', cause });
		// Writes waiting on a create must settle too, or they would never end.
		for (const operation of operations) operation.gate?.reject(new DataRetiredError());
		operations = [];
		queues.clear();
		assigned.clear();
		records.clear();
		removed.clear();
		views.clear();
		selecting.clear();
		joining.clear();
		inflight.clear();
		invalidations = undefined;
		reached.clear();
		seeds.clear();
		staleSeedTags = undefined;
		forms.clear();
		for (const entry of entries.values()) {
			pendingRefresh(entry)?.replace();
			pendingPrefetch(entry)?.replace?.();
			stopStartup(entry);
			if (process.env.NODE_ENV !== 'production' && entry.abort)
				trace.cancel(store, entry, entry.abort.signal);
			entry.abort?.abort();
			entry.pendingOffer = undefined;
			cancelRecoveryTimer(entry);
			clearHostTimeout(entry.keepTimer);
			clearHostTimeout(entry.expireTimer);
			entry.snapshot = null;
			for (const notify of [...entry.subscribers]) notify();
		}
		entries.clear();
		retainedNames = recentNames = peerChanges = undefined;
		droppedNames = undefined;
		lookups.clear();
	}

	const store: DataStore = {
		get retired() {
			return retired;
		},
		get retirementSignal() {
			return retiring.signal;
		},
		read(read: Read<any, any>, input?: unknown) {
			if (retired) return RETIRED_HANDLE;
			const entry = entryFor(read, input);
			if (process.env.NODE_ENV !== 'production') trace.activity(store, 'read', entry);
			return entry.handle;
		},
		prefetch,
		write(write, input) {
			assertLive();
			let parsed: unknown;
			try {
				parsed = parse(write.input, input);
			} catch (error) {
				if (process.env.NODE_ENV !== 'production')
					inspection(store)?.emit({ type: 'validation', kind: 'write', name: write.name, error });
				return Promise.reject(error);
			}
			// A synchronous validator keeps the optimistic edit in the caller's task.
			return parsed instanceof Promise
				? parsed.then(
						(value) => {
							assertLive();
							return send(write, value, input);
						},
						// Tools can attach or detach while validation is pending.
						process.env.NODE_ENV !== 'production'
							? (error) => {
									if (!retired)
										inspection(store)?.emit({
											type: 'validation',
											kind: 'write',
											name: write.name,
											error,
										});
									throw error;
								}
							: undefined,
					)
				: send(write, parsed, input);
		},
		form(write, key = '') {
			if (retired) return RETIRED_FORM;
			const formKey = `${write.name}\n${key}`;
			let handle = forms.get(formKey);
			if (!handle) {
				const run = (input: unknown) => store.write(write, input as any);
				handle = createFormHandle(
					write,
					key,
					formOutcome,
					run,
					() => {
						if (forms.get(formKey) === handle) forms.delete(formKey);
					},
					retiring.signal,
				);
				if (formOutcome.outcome && handle.getSnapshot().error !== null) {
					formOutcome = { ...formSeed, outcome: null };
				}
				forms.set(formKey, handle);
			}
			return handle;
		},
		invalidate(tags) {
			assertLive();
			if (tags.length && (forwarded || inflight.size)) {
				const seq = ++sequence;
				const mark = {
					seq,
					at: undefined,
					local: hostDateNow(),
					until: forwarded ? Infinity : seq,
				};
				invalidations ??= new Map();
				for (const tag of tags) {
					invalidations.delete(tag);
					invalidations.set(tag, mark);
				}
				trimInvalidations();
				onInvalidate?.(mark.seq);
			}
			invalidate(tags);
		},
		settle(operationId, confirmed, value) {
			assertLive();
			const operation = operations.find((item) => item.id === operationId);
			if (operation?.status !== 'uncertain') return;
			settleOperation(operation, confirmed, value);
			// Other tabs showing this write settle it too.
			settled?.(operationId, confirmed, value);
		},
		publish(read, input, value) {
			assertLive();
			if (isView(read)) {
				throw new TypeError(
					'octane/data: a view needs its fetched window, so it cannot be published',
				);
			}
			const entry = entryFor(read, input);
			if (process.env.NODE_ENV !== 'production') trace.activity(store, 'publish', entry);
			const previous = pendingRefresh(entry);
			const waiting = pendingPrefetch(entry);
			const abort = detach(entry);
			const { attempt } = entry;
			// A peer may still supply stale data until the publication commits.
			const fallbackSince = waiting?.fallbackSince ?? entry.peerSince;
			// An invalidation can interrupt validation before the new value gets its date.
			entry.peerSince = hostDateNow() + 1;
			// A replacement takes the same shared-record checks as a refresh reply.
			const startedSeq = previous ? attempt : ++sequence;
			const current = () => !retired && entry.attempt === attempt;
			let refused = false;
			let reason: unknown;
			// Readers that ask while it validates join it rather than superseding it with a load.
			const done = Promise.resolve()
				.then(() => parse(read.output, value))
				.then(
					(parsed) => {
						if (!current()) return;
						let kept: boolean;
						try {
							const selected = replacementSelections(entry, parsed, startedSeq, 0, true);
							if (selected === null) return;
							kept = adopt(entry, parsed, startedSeq, 0, undefined, undefined, selected);
						} catch (error) {
							if (current()) {
								if (previous) finishOrder(entry);
								failReplacement(entry, error);
								commitReached([entry]);
							}
							throw error;
						}
						if (process.env.NODE_ENV !== 'production') trace.apply(store, entry, 'publish');
						if (previous && kept) return void invalidateEntry(entry);
						entry.peerSince = entry.fetchedAt + 1;
						save(entry);
						finish();
					},
					(error) => {
						refused = true;
						if (process.env.NODE_ENV !== 'production')
							inspection(store)?.emit({
								type: 'validation',
								kind: 'publish',
								key: entry.key,
								name: read.name,
								error,
							});
						reason = error;
						// A newer value exists, so what memory holds is stale; storage keeps its copy.
						if (current() && entry.hasBase) entry.stale = true;
						finish();
					},
				);
			function finish(): void {
				if (!current()) return;
				// A refused publication cannot satisfy a waiting caller.
				if (refused && (previous || pendingPrefetch(entry))) return void invalidateEntry(entry);
				if (previous) finishOrder(entry);
				fly(entry, null);
				commitReached([entry]);
				// A refused value leaves an observer the load it superseded.
				if (hasDemand(entry) && (!entry.hasBase || entry.stale)) void load(entry);
				else {
					restoreCached(entry);
					idle(entry);
				}
			}
			// Readers joining validation must follow the same replacements as the refresh.
			let flight: Promise<void> = done;
			if (previous) {
				previous.order.publishedAt = frameTime();
				flight = waitForRefresh(entry, done, previous);
				previous.replace(flight);
			} else if (forwarded && read.entities) requestTimes.set(flight, frameTime());
			fly(entry, flight);
			if (waiting?.replace) waiting.replace(waitForPrefetch(flight, fallbackSince, waiting));
			else if (waiting) {
				waiting.fallbackSince = fallbackSince;
				prefetches.set(flight, waiting);
			}
			if (process.env.NODE_ENV !== 'production' && abort) trace.cancel(store, entry, abort.signal);
			abort?.abort();
			touch(entry);
			return done.then(() => {
				if (refused) throw reason;
			});
		},
		forget(read, input) {
			assertLive();
			const key = entryKey(read.name, input);
			discardSeed(key);
			const entry = entries.get(key);
			if (process.env.NODE_ENV !== 'production')
				inspection(store)?.emit({
					type: 'forget',
					key,
					name: read.name,
					input,
					references: entry?.subscribers.size ?? 0,
				});
			if (entry) {
				pendingRefresh(entry)?.replace();
				pendingPrefetch(entry)?.replace?.();
				entry.forgetSeq = supersede(entry);
				entry.pendingOffer = undefined;
				entry.peerSince = hostDateNow() + 1;
				entry.storage = 'checked';
				forget(entry);
				entry.error = undefined;
				touch(entry);
				idle(entry);
			}
			return persisted ? persisted.forget(key) : Promise.resolve();
		},
		dehydrate() {
			const now = hostDateNow();
			const reads: SeedEntry[] = [];
			// Older clients adopt everything in `reads` without checking its version.
			let versioned: SeedEntry[] | undefined;
			for (const entry of entries.values()) {
				const age = now - entry.fetchedAt;
				if (!entry.hasBase || age >= entry.read.expire) continue;
				const { name, version } = entry.read;
				const { input, span: bounds } = entry;
				const value = bounds ? confirmedRows(entry) : project(entry, true);
				const span = bounds
					? { start: bounds.start, first: bounds.first, last: bounds.last }
					: undefined;
				const { stale } = entry;
				if (version) (versioned ??= []).push({ name, input, age, value, span, stale, version });
				else reads.push({ name, input, age, value, span, stale });
			}
			// devalue escapes `<`, so the text cannot close the script element holding it.
			return devalue.stringify(
				versioned
					? { reads, form: formSeed, cursors, versioned }
					: { reads, form: formSeed, cursors },
			);
		},
		retire() {
			if (retirement) return retirement;
			retirement = persisted ? persisted.clear() : Promise.resolve();
			retirement.catch(() => {});
			end();
			return retirement;
		},
		dispose() {
			return dispose();
		},
	};
	internals.set(store, {
		listen: options.listen,
		retired: retiring.signal,
		dispose,
		persisted,
		seeded: new Map(parsed?.cursors),
		invalidate,
		invalidateSeeds(tags, lastStart) {
			invalidateSeeds(tags);
			rememberPeerChanges(tags, lastStart);
		},
		discardSeed,
		dateInvalidations(seq, at, oldest) {
			if (!invalidations) return false;
			let waiting = false;
			let retain = invalidations.size;
			for (const mark of invalidations.values()) {
				if (mark.seq > seq) return true;
				// An older owner cannot signal completion. Keep its latest batch and recent tags.
				if (at === undefined && (retain-- <= 512 || mark.seq === seq)) continue;
				mark.at ??= at;
				// A joined reply may still be validating even after the owner sent it.
				if ((mark.at ?? 0) < oldest) mark.until = Math.min(mark.until, sequence);
				else waiting = true;
			}
			trimInvalidations();
			return waiting;
		},
		beforeInvalidation,
		entries,
		inflight,
		holding: (entity, id) => [...selectors(recordKey(entity, id))],
		deferOtherRow,
		selectionKeys,
		viewed: (entity, id, value) =>
			!!records.get(entity.name)?.has(id) ||
			joining.has(recordKey(entity, id)) ||
			(value !== undefined &&
				[...viewEntries(entity.name)].some(
					// A record above a lower window moves every row in it.
					(entry) => inSpan(entry, value) || (entry.span!.start > 0 && above(entry, value)),
				)),
		record(entity, id, value, reload, newer, receivedAt, frame) {
			if (hasNewerCopy(entity, id, value, newer)) return false;
			const seq = ++sequence;
			if (value === null) deleteRecord(entity, id, reload);
			else putRecord(entity, value, seq, null, reload, true, undefined, frame, receivedAt);
			return true;
		},
		peerFallback(entry, value, at, attempt, selected) {
			const started = entry.read.entities
				? Math.min(attempt, entry.attempt - 1)
				: entry.attempt - 1;
			if (missedPeerChange(entry, selected, at, started)) return false;
			const { error, peerSince } = entry;
			adopt(
				entry,
				value,
				// Date the fallback by the interrupted load. It already includes
				// earlier writes but cannot supersede records loaded since.
				started,
				Math.max(0, hostDateNow() - at),
				undefined,
				undefined,
				selected,
				(change) => at <= change.at,
				at,
			);
			entry.requestedAt = at;
			entry.peerSince = peerSince;
			entry.stale = true;
			entry.error = error;
			save(entry);
			if (entry.read.entities) commitReached([entry]);
			else touch(entry);
			return true;
		},
		rebase(entry, value, edited, reload, age = 0, requestedAt, newer, frame, selected, receivedAt) {
			if (edited) {
				// The rest of the value is as old, and as stale, as before, and of the same request.
				const { stale, error } = entry;
				({ requestedAt } = entry);
				adopt(
					entry,
					value,
					entry.baseSeq,
					hostDateNow() - entry.fetchedAt,
					reload,
					undefined,
					edited.selected,
					undefined,
					undefined,
					undefined,
					undefined,
					edited.before,
				);
				entry.stale = stale;
				entry.error = error;
				reached.add(entry);
			} else {
				if (
					selected &&
					requestedAt !== undefined &&
					missedPeerChange(entry, selected, requestedAt)
				) {
					// A later peer may know more, but its request can predate an edit.
					// Recheck rather than keeping the old value marked current.
					if (entry.hasBase && !entry.stale && !entry.inflight && entry.error === undefined)
						invalidateEntry(entry, Infinity);
					return false;
				}
				const previous = pendingRefresh(entry);
				const waiting = pendingPrefetch(entry);
				if (receivedAt !== Infinity && mayOmitAddition(entry, waiting, receivedAt, requestedAt)) {
					reload.add(entry);
					return false;
				}
				const abort = detach(entry);
				// A view can merge older rows. The owner's fractional clock cannot
				// order a request against a local edit in the same millisecond.
				const predates = ({ at }: Change, _key: string, name: string) =>
					requestedAt !== undefined &&
					(requestedAt <= at || (requestedAt < at + 1 && changedSince(name, requestedAt)));
				adopt(
					entry,
					value,
					++sequence,
					age,
					reload,
					undefined,
					selected,
					predates,
					newer ?? requestedAt,
					frame,
					receivedAt,
				);
				if (requestedAt === undefined) entry.peerSince = entry.fetchedAt + 1;
				if (previous) finishOrder(entry, previous);
				previous?.replace();
				waiting?.replace?.();
				if (process.env.NODE_ENV !== 'production' && abort)
					trace.cancel(store, entry, abort.signal);
				abort?.abort();
				idle(entry);
			}
			entry.requestedAt = requestedAt;
			if (process.env.NODE_ENV !== 'production')
				trace.apply(store, entry, receivedAt !== undefined || edited ? 'feed' : 'peer', reload);
			save(entry);
			return true;
		},
		held(entry) {
			if (!entry.hasBase || entry.stale || entry.inflight || entry.span) return null;
			return {
				name: entry.read.name,
				input: entry.input,
				value: project(entry, true),
				at: entry.requestedAt ?? entry.fetchedAt,
			};
		},
		onSeed(notify) {
			seededHere = notify;
		},
		wireEntry,
		follow(operation) {
			operations.push(operation);
			const { effect } = operation.write;
			// Edits here to another tab's new record wait for its outcome, as they would there.
			if (effect?.kind === 'create')
				hold(operation, recordKey(effect.entity, operation.entityId), NEVER);
			touchEdit(operation);
		},
		operation: (id) => operations.find((item) => item.id === id),
		sequence: () => ++sequence,
		operationFor,
		confirm(operation, reply, output) {
			confirm(operation, reply, output);
			touchEdit(operation);
		},
		remove(operation) {
			remove(operation);
			operation.gate?.reject(new DependencyError());
		},
		settleOperation,
		resettle() {
			for (const operation of operations)
				if (operation.status === 'uncertain' && durable.has(operation.write))
					settleByReceipt(operation);
		},
		onConfirm(notify) {
			applied = notify;
		},
		onSettle(notify) {
			settled = notify;
		},
		loading(handle) {
			const entry = handles.get(handle);
			if (!entry) return NEVER;
			if (retired || fenced) return prefetch(entry.read, entry.input);
			const current = entries.get(entry.key);
			if (current?.startup?.pending && !deferredLoad(current)) {
				const prefetched = pendingPrefetch(current);
				if (prefetched) prefetched.idle = false;
				const joined = current.startup.promise;
				current.wanted = current.inflight ?? joined;
				if (process.env.NODE_ENV !== 'production') trace.activity(store, 'join', current);
				return joined;
			}
			const live = prefetchLoad(entryFor(entry.read, entry.input), true);
			const startup = entries.get(entry.key)?.startup;
			return startup?.pending ? startup.promise : live;
		},
		fence(on) {
			if (on === !!fenced) return;
			if (on) {
				let lift!: () => void;
				fenced = { lifted: new Promise<void>((resolve) => (lift = resolve)), lift };
			} else {
				fenced!.lift();
				fenced = null;
			}
			if (process.env.NODE_ENV !== 'production')
				inspection(store)?.emit({ type: 'fence', fenced: on });
			for (const entry of entries.values()) for (const notify of [...entry.subscribers]) notify();
		},
		finish(reload, changed, names, after) {
			// A reload hides its preview. Commit that change with the other
			// snapshots edited by the same feed event.
			for (const entry of reload) if (entry.snapshot?.preview) reached.add(entry);
			reloadAll(reload, after);
			// A pending reply can introduce a row this event already removed from the server,
			// even if the current read or view has never held that row, so a reply that
			// predates the change is overtaken. In-flight reads have already restarted.
			for (const name of names) touched.set(name, ++sequence);
			commitReached(changed);
		},
	});
	if (process.env.NODE_ENV !== 'production') {
		registerInspection(store, (s) => ({
			kind: 'store',
			persist: persisted !== null,
			fenced: !!fenced,
			entries:
				retired || fenced
					? []
					: Array.from(entries.values(), (entry) => ({
							...trace.snapshotTarget(s, entry),
							inflight: !!entry.inflight,
							requestedAt: entry.requestedAt,
							revision: entry.hasBase ? (s.revision(entry) ?? s.revise(entry)) : undefined,
							version: entry.read.version,
							// A seed may not have been read yet. Evaluating a view here would mutate
							// its indices and could even schedule a reload. Show its unprojected base.
							projected: !!entry.snapshot || !entry.hasBase,
							snapshotId: entry.snapshot ? s.id(entry.snapshot) : undefined,
							snapshot:
								entry.snapshot ??
								(entry.hasBase
									? {
											...HIDDEN,
											status: 'ready',
											value: entry.base,
											stale: isStale(entry),
										}
									: HIDDEN),
						})),
		}));
	}
	return store;
}
