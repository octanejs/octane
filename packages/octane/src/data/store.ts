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
import { sameWireValue } from './codec.js';
import { onDataEvent, reportData, reportRead } from './observers.js';
import {
	DataError,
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
	readMark,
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

/** @internal Report a callback failure when no caller can catch it. */
export function reportPendingError(error: unknown) {
	if (typeof reportError === 'function') reportError(error);
	else
		queueMicrotask(() => {
			throw error;
		});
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
	/** Encode just these reads and inputs, without form state or feed positions. */
	dehydrateReads(reads: readonly ReadHandle<unknown>[]): string;
	/**
	 * Before requesting a stream, select the empty reads it may seed. Call the
	 * receiver for each chunk, with elapsed transit/cache time in milliseconds
	 * when known. The caller must check session ownership before each delivery.
	 * Chunks stay in memory. A store can protect up to 512 persisted keys
	 * from older cache restores until live values replace them.
	 */
	seedReceiver(reads: readonly ReadHandle<unknown>[]): (chunk: string, seedAge?: number) => void;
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
type FrameOrderCheck = ((entry: Entry, reload?: Set<Entry>) => boolean) & {
	readonly receivedAt?: number;
};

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
	/** Tags changed before the seeds and saved values that may hold them were adopted. */
	invalidateSeeds(tags: Iterable<string>, restores?: boolean): void;
	readonly conflictSeed: ((name?: string) => void) | undefined;
	discardSeed(key: string): void;
	/** The entities a read can show, also while it is empty and its selector returns none. */
	namesOf(entry: Entry): Set<string>;
	/**
	 * Record a feed's changes, so a later load does not join a request another tab started
	 * before them. `after` is the shared owner's date for the frame that carried them.
	 */
	markChanged(
		tags: readonly string[],
		names: Iterable<string>,
		after: number | undefined,
		deferred?: Set<Entry>,
	): void;
	dateInvalidations(seq: number, at: number | undefined, oldest: number): boolean;
	beforeInvalidation(tag: string, at: number): boolean;
	readonly entries: ReadonlyMap<string, Entry>;
	/** The reads with a load, restore or publish in flight. */
	readonly inflight: ReadonlySet<Entry>;
	/** The reads, other than views, whose confirmed value selects the record `id`. */
	holding(entity: Entity<any>, id: string): Entry[];
	selectionKeys(selected: EntitySelection[]): string[];
	/** Whether a view needs this edit. A superseded shared edit must skip plain reads too. */
	viewed(
		entity: Entity<any>,
		id: string,
		value: unknown,
		newer: (entry: Entry) => boolean,
		receivedAt: number,
	): boolean | 'superseded';
	/** Remember a feed removal outside the shared table for later streamed reads only. */
	streamRemoval(entity: Entity<any>, id: string): void;
	/** Load a record again soon if a feed's row for it may be older than the last write to it. */
	checkRow(entity: Entity<any>, id: string, value: unknown): void;
	/** Whether a read holding the record has a newer copy, which supersedes the edit. */
	hasNewerCopy(entity: Entity<any>, id: string, value: unknown, newer: NewerCopy): boolean;
	/** The shared record as a view shows it, or `undefined` where its load found none. */
	relatedRecord(entry: Entry, entity: Entity<any>, id: string): unknown;
	/** Apply a record or removal to the views. */
	record(
		entity: Entity<any>,
		id: string,
		value: unknown,
		reload: Set<Entry>,
		receivedAt: number,
		frame?: FrameOrderCheck,
	): void;
	/**
	 * Give a read a new confirmed value; `edited` keeps its load's age and sequence, for a value
	 * changed in part, and otherwise it loaded `age` milliseconds ago, by the shared owner's
	 * request that started at `requestedAt` where one read it. A feed's `seq` predates
	 * any edits or refresh its selector starts.
	 */
	rebase(
		entry: Entry,
		value: unknown,
		edited: boolean,
		reload: Set<Entry>,
		age?: number,
		requestedAt?: number,
		newer?: NewerCopy,
		frame?: FrameOrderCheck,
		selected?: EntitySelection[],
		before?: EntitySelection[],
		seq?: number,
		receivedAt?: number,
		feedAt?: number,
	): void;
	/**
	 * A read's confirmed value as its load returned it, and when the request that read it started;
	 * `null` while it has none, is stale or loading, or is a view, whose rows need their window's bounds.
	 */
	held(entry: Entry): { name: string; input: unknown; value: unknown; at: number } | null;
	/** Called after considering a server render's seed, with the key a load of it is sent under. */
	onSeed(notify: (entry: Entry, wireKey: string) => void): void;
	/** The entry a reply for this wire key belongs to. */
	wireEntry(key: string): Entry | undefined;
	/** Reserve the next place among the writes for one another tab sent, before its input validates. */
	place(): number;
	/** Show a write another tab sent, without sending it. */
	follow(operation: Operation): void;
	/** Mark a write another tab sent as uncertain. */
	lose(operation: Operation): void;
	operation(id: string): Operation | undefined;
	/** The writes shown here that are not confirmed. */
	outstanding(): Operation[];
	/** Reserve a distinct sequence for each incoming feed frame or peer write before validation. */
	sequence(): number;
	/** Note when a request the owner dated `at` started, by this tab's `frameTime()`. */
	requestStarted(at: number, start: number): void;
	publishedSince(order: Partial<LocalOrder> | undefined, at: number | undefined): number;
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
		tags?: readonly string[],
		through?: number,
		deferred?: Set<Entry>,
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
	/** Whether the entry's sequence dates a read request rather than delivery of a write reply. */
	readonly requested: boolean;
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
	 * with false for a join missing from the reply. A row pointing elsewhere has changed since.
	 */
	readonly asked: ReadonlyMap<string, boolean>;
	/** The write whose reply brought this window, which the server read after the write was sent. */
	readonly write: WriteOrder | undefined;
}

interface LocalOrder {
	readonly seq: number;
	readonly publishedAt: number;
	/** For a request whose start isn't known. A load has none. */
	readonly date?: number;
}

interface StoredRecord {
	/** The list that published this row can leave memory while a view still holds it. */
	readonly localOrder: LocalOrder | undefined;
	readonly value: unknown;
	/** Owner request start, write dispatch, or feed arrival order. */
	origin: number | WriteOrder | FrameOrderCheck | undefined;
	/** Store sequence of the load or write that produced the value. */
	readonly seq: number;
	/** Receipt before validation for feed records, otherwise the store sequence. */
	readonly receivedAt: number;
	/** The last change a write or a feed made to the record, kept when a load brings a newer copy. */
	readonly change: Change | undefined;
	/**
	 * The last copies that are nobody else's news: the row as the first open write went out, and
	 * each reply. A feed or a load can bring one late.
	 */
	copies: readonly unknown[];
	/** Somebody else's copy that a write's reply replaced, though it may be the newer one. */
	replaced?: unknown;
}

/**
 * When this store confirmed a change to a record, or its removal: its sequence then, and the
 * time, which orders other tabs' values.
 */
interface Change extends WriteOrder, LocalOrder {}

interface WriteOrder {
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

interface Busy {
	/** When a change first made a load start over, and how often one did since. */
	readonly since: number;
	restarts: number;
	/** The load in flight may finish, although it lacks a change. */
	late: boolean;
	/** The rows changed since that load started, by `name\nid`. Null for a removed one. */
	missed: Map<string, unknown>;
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
	/** Writes confirmed during a late first load, which its reply can lack. Only this read shows them. */
	lacks: Operation[] | undefined;
	/** Entity names the confirmed value selects. */
	names: Set<string>;
	/** When `base` loaded, as far as its age goes: never before this tab asked for it. */
	fetchedAt: number;
	/**
	 * When the shared owner's request that read `base` started, which orders it among tabs' copies;
	 * undefined for a value from anywhere else, which `fetchedAt` dates.
	 */
	requestedAt: number | undefined;
	/** Local load or publication that supplied this base without an owner request. */
	localOrder: LocalOrder | undefined;
	/**
	 * The millisecond after this store last found the value outdated: a value another tab's request
	 * started before then, even in the same millisecond, may be outdated too. A load sent since then
	 * clears it once it lands. A dated peer value uses its own order but leaves
	 * this limit in place for a later local replacement.
	 */
	invalidatedAt: number;
	/** A peer read after this owner change can satisfy the reload even if it failed or paused. */
	reloadAfter: number | undefined;
	/** First millisecond a peer request can include this reader's local change. */
	peerSince: number;
	/** Owner receipt of the full feed update that supplied this value. */
	feedAt: number | undefined;
	/** When the shared owner was asked for this value from storage, on the clock of `requestedAt`. */
	restoredAt: number | undefined;
	/** Store sequence when the load that produced `base` started. */
	baseSeq: number;
	/** Store sequence of the last explicit forget. Expiry does not count. */
	forgetSeq: number;
	/** Set while a feed keeps changing the read during its loads, or writes do during its first. */
	busy: Busy | undefined;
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
	/** The newest provisional value of the load in flight. */
	preview: { readonly value: unknown } | null;
	/**
	 * The load a `prefetch` waits on, which a read that cancels then leaves running.
	 * `NEVER` stands for a load that is still notifying its subscribers.
	 */
	wanted: Promise<void> | null;
	/** A suspended first reader waits for a usable snapshot, not a particular attempt. */
	reader: { promise: Promise<void>; wake: () => void } | null;
	snapshot: ReadSnapshot<any> | null;
	/** A view entry's span; null for a read and for a view with no value. */
	span: Span | null;
	/**
	 * A promise identifies the current restore, including when a live reader joins it. After an
	 * `interrupted` one, requests don't wait for storage. It is read again only if one fails, or for
	 * a paused reader.
	 */
	storage: 'unchecked' | 'interrupted' | 'checked' | Promise<void>;
	/** A concurrent first read can use a restored value. A refresh waits for a live result. */
	startup: Startup | null;
	/** The last projection of a read's value, so an unchanged one keeps its identity. */
	projected: { base: unknown; parts: Map<unknown, unknown>; value: unknown } | null;
	/** Newer copies still projected by this read after their last view left. */
	retained: Map<string, StoredRecord> | null;
	/** The last feed edit to this value. A whole value received earlier may lack it. */
	lastEdit: FeedEdit | undefined;
	/** For a view with relations, the keys of `joining` it is listed under. */
	related: readonly string[];
	/** Links displaced by pending edits, indexed separately from active joins. */
	rollback: readonly string[];
}

/** What a read shows of a row without edits: `row` over the one `read` selects from `value`. */
interface ConfirmedCopy {
	readonly read?: Read<any, any>;
	readonly value?: unknown;
	readonly row?: unknown;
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
	/** A peer settled this write before its request got an answer. */
	peerReceipt?: { readonly confirmed: boolean; readonly value: unknown };
	/** Store sequence when the write was made here, then when it was sent, or announced by another tab. */
	madeSeq: number;
	/** Its place among the writes, which never changes. Below 0 for one from before a restart. */
	place: number;
	/** Owner order of the write's dispatch, when available. */
	after?: number;
	/** Dispatch time for comparison with local publications, which have no owner request. */
	sentAt: number | undefined;
	/** At confirmation a refreshed read already held a newer copy. */
	overtaken?: boolean;
	/** Whether it has left its tab. */
	out?: boolean;
	/** A later confirmed write to the record. Doesn't count while this one still waits for its answer. */
	passedBy?: Operation | undefined;
	/** Reads that show the edit, with the copy it replaced. Once confirmed, until a load settles them. */
	readonly undecided: Map<Entry, ConfirmedCopy>;
	/** Store sequence when the write was confirmed; values loaded later include it. */
	settledSeq: number;
	/** The record in the reply, if it had one. */
	replied?: any;
}

/** Stands for a confirmed write of an earlier session, which every value held here includes. */
const PASSED = { status: 'confirmed', settledSeq: 0 } as Operation;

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
const MAX_SEED_CONFLICTS = 512;

/** A server-side cap also applies; this bounds what one write asks for. */
const MAX_REFRESH = 8;

/** How many copies a record remembers: a feed can bring the echo of a write this many writes late. */
const COPIES = 8;

/** Rows a view loads either side of what it shows, so small moves need no reload. */
const MARGIN = 20;

const EMPTY: readonly unknown[] = [];
const NO_VIEWS: ReadonlySet<never> = new Set();
const NO_KEYS: ReadonlyMap<string, boolean> = new Map();

const isView = (read: Read<any, any>): read is View<any, any> => 'view' in read;
const hasBase = (entry: Entry) => entry.hasBase;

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

/** Whether `row` says the same as `part` in every field of `part`. */
function hasAll(row: any, part: any): boolean {
	return Object.keys(part).every((key) => sameWireValue(row[key], part[key]));
}

/** With a `reply`, fields that a copy lacks count as known unless the reply says something else. */
function hasCopy(copies: readonly unknown[], value: unknown, reply?: object): boolean {
	return copies.some(
		(copy: any) => sameWireValue(copy, value) || (reply && hasAll(value, { ...reply, ...copy })),
	);
}

function withCopy(copies: readonly unknown[], value: unknown): readonly unknown[] {
	return hasCopy(copies, value) ? copies : [...copies, value].slice(-COPIES);
}

/** Whether two rows show the same fields, so an unchanged view keeps its array. */
function sameRow(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
	const keys = Object.keys(a);
	if (keys.length !== Object.keys(b).length) return false;
	return keys.every((key) => Object.is((a as any)[key], (b as any)[key]));
}

/** Whether a plain value both rows have differs. A feed's rows can have other fields than a list's. */
function differs(a: any, b: any): boolean {
	return Object.keys(a).some(
		(key) =>
			typeof a[key] !== 'object' && typeof a[key] === typeof b[key] && !Object.is(a[key], b[key]),
	);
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
 * only the request for that change may join a later read. A restored value
 * records when the owner was asked for it.
 */
export const requestTimes = new WeakMap<object, number>();

/** A publication can replace an unsent request, leaving no owner ID to order feed frames. */
export function frameTime(): number {
	return typeof performance === 'object' && Number.isFinite(performance.timeOrigin)
		? performance.timeOrigin + hostNow()
		: hostDateNow();
}

/** When this tab published or edited a value. */
export const publicationTime = () => ({ publishedAt: frameTime(), date: hostDateNow() });

interface FeedReceipt {
	receivedAt: number;
	through: number | null;
	ordinal: number | undefined;
	editOrdinal: number;
	/** The read's base sequence once this frame supplies its value. */
	baseSeq: number | undefined;
	/** Receipt of the last edit to that value, which a frame received earlier must not undo. */
	editedAt: number;
}

interface FeedEdit extends FeedReceipt {
	readonly key: string;
	/** The record it put, or null for a removal. */
	readonly value: unknown;
	/** The last edit to another record. */
	previous: FeedEdit | undefined;
}

interface RefreshOrder {
	recheck: boolean;
	/** Receipt of the saved feed value, independent of the attempt that adopts it. */
	fallbackFrame?: FeedReceipt | undefined;
	/** Protect this reply from frames pulled during its recheck, even after another failure. */
	failedRecheck?: RefreshOrder;
	finishedAt?: number;
	publishedAt?: number;
	date?: number;
	start: number;
	finish: number;
	id: number;
	requestedAt?: number;
}

function predatesRefresh(write: WriteOrder | undefined, order: RefreshOrder | null): boolean {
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

/** @internal Refreshes always ask the owner for a new request. A replacement takes over the wait. */
export const refreshes = new WeakMap<
	AbortSignal | Promise<void>,
	{
		sent: boolean;
		order: RefreshOrder;
		confirmed: RefreshOrder | null;
		base: unknown;
		before: EntitySelection[] | undefined;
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
					feedAt: number | undefined;
			  }
			| undefined;
		/** A publication can fail validation and have to wait for a live reload. */
		publicationWait?: Promise<void>;
		replace(replacement?: Promise<void>): void;
	}
>();

/** @internal Entity types changed or invalidated while a first load or publication was discovering its selection. */
export const selectionChanges = new WeakMap<Promise<void>, Set<string>>();

/** @internal Loads have an abort signal. A publication that takes over the refresh has only its validation. */
export function pendingRefresh(entry: Entry) {
	const key = entry.abort?.signal ?? entry.inflight;
	return key && refreshes.get(key);
}

/** @internal Selecting this base may itself have started the refresh. Its
 * selection stays valid even when a newer frame replaces the fallback. */
export function priorSelection(entry: Entry, pending: ReturnType<typeof pendingRefresh>) {
	return pending && entry.hasBase && Object.is(entry.base, pending.base)
		? pending.before
		: undefined;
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
	const waiting = new Promise<void>((resolve, reject) => {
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
		refreshes.set(signal ?? work, {
			order: entry.refresh!,
			sent: !signal,
			replace: resolve,
			confirmed,
			base: previous?.base,
			before: previous?.before,
			fallback: previous?.fallback,
		});
		work.then(resolve, reject);
	});
	if (!signal) refreshes.get(work)!.publicationWait = waiting;
	return waiting;
}

/**
 * @internal Replies, previews and feed frames whose values the shared owner
 * validated with this build's schemas, so the store adopts them as they came.
 */
export const validatedReplies = new WeakSet<object>();
/** Whether the shared owner validated `value`, a reply, preview or feed frame. */
export const ownerValidated = (value: unknown): boolean =>
	typeof value === 'object' && value !== null && validatedReplies.has(value);

/** @internal The owner start a request must follow, or the actual start of a joined reply. */
export const invalidatedReads = new WeakMap<AbortSignal | DataReply, number>();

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
	writeScope?: () => AbortSignal,
): DataStore {
	if (options.persist) checkCacheKey(options.persist.key);
	const { transport, [onDataEvent]: observe } = options;
	const entries = new Map<string, Entry>();
	const seeds = new Map<string, SeedEntry>();
	let staleSeedTags: Set<string> | undefined;
	// Live results can supersede a seed even when no row remains (an empty window or join).
	let seedConflicts: Map<string, 'all' | 'removal'> | true | undefined;
	let rejectedSeeds: Set<string> | undefined;
	let seedsStale = false;
	// A pending read may not discover its entity names until a chunk arrives.
	// On overflow discard outstanding receivers instead of losing an invalidation.
	let streamTags: Map<string, number> | undefined;
	let streamed: WeakMap<Entry, number> | undefined;
	/** Only entries and shared rows supplied by a chunk take priority over startup and disk. */
	let streamedValues: WeakSet<object> | undefined;
	const streamedValue = (value: unknown) => !!streamedValues?.has(value as object);
	const fromChunk = (entry: Entry) => entry.hasBase && streamedValue(entry);
	function rememberStreamed(value: unknown): void {
		if (value && typeof value === 'object') (streamedValues ??= new WeakSet()).add(value);
	}
	/** A replica may share a view request across inputs, even after the seeded entry leaves memory. */
	let streamedRequests: Map<string, number> | undefined;
	let streamedContracts: Set<string> | undefined;
	/** Streamed reads that must not replace or restore an unordered persistent copy. */
	let memoryOnly: Set<string> | undefined;
	/** A restored read can include a streamed record that was never in its saved copy. */
	let mixed: WeakSet<Entry> | undefined;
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
	/** A later chunk may cover records left behind when a view expired or was forgotten. */
	let expiredTables: Set<string> | undefined;
	/**
	 * Records removed lately, by `name\nid`. Their shared records are gone, so this is what
	 * keeps a view from showing one again from a value read before its removal. `mine` if a write
	 * ever removed it: the feed may still report that.
	 */
	const removed = new Map<string, Change & { receivedAt: number; mine: boolean }>();
	/** What a load brought or left out before anybody reported it: the copy held until then, and when. */
	const unreported = new Map<string, { value: unknown; seq: number }>();
	/** Feed removals outside views must not evict removals a live view still needs. */
	let streamRemoved: Map<string, number> | undefined;
	/** The store sequence of a record's last removal, by `name\nid`. */
	const removedAt = (key: string) =>
		Math.max(removed.get(key)?.seq ?? 0, streamRemoved?.get(key) ?? 0);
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
	const recovering = new Map<string, Entry | Set<Entry>>();
	/** Each joined row's own record, so a row made of the same objects is shown again as it is. */
	const joinedFrom = new WeakMap<object, unknown>();
	const inflight = new Set<Entry>();
	/** Reads a change to a shared record or an edit has reached, until `commitReached` commits them. */
	const reached = new Set<Entry>();
	/** The store sequence of the last change `finish` applied to each entity. */
	const touched = new Map<string, number>();
	/** The entities each read last selected, for `namesOf` a list that is empty now. */
	const lastNames = new WeakMap<Read<any, any>, Set<string>>();
	let operations: Operation[] = [];
	let sequence = 0;
	let places = 0;
	// A read can discover an entity name only after its reply validates.
	type Invalidation = {
		seq: number;
		at: number | undefined;
		local: number;
		until: number;
		/** Loads already due to check the frame that carried this change. */
		skip?: Set<number>;
	};
	let invalidations: Map<string, Invalidation> | undefined;
	/** The owner's date for a feed's last change to each tag or entity name, oldest first. */
	const heard = new Map<string, number>();
	/** The date of the last change `heard` dropped, which stands in for every name it lacks. */
	let dropped = 0;
	/** A request the owner started by then may lack a change to `tag`; 0 if none is known. */
	const changedAt = (tag: string) => {
		const mark = invalidations?.get(tag);
		return Math.max(mark ? (mark.at ?? Infinity) : 0, heard.get(tag) ?? dropped);
	};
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
		// Another view or a delayed invalidation may have marked this key too.
		const entry = entries.get(key);
		if (memoryOnly?.has(key) && (!entry?.hasBase || entry.baseSeq === 0)) return undefined;
		// A direct read replacement may have no invalidation tags. After eviction its older
		// copy has to be deleted before a cursor can advance past the missing replacement.
		if (!entry) return null;
		if (!entry.read.persist || mixed?.has(entry)) return undefined;
		if (!entry.hasBase) return null;
		const { span } = entry;
		if (span && streamedValues && containsStreamedRow(entry)) return undefined;
		// Even a live window may still use a streamed join. Only a savable replacement clears the guard.
		memoryOnly?.delete(key);
		const stored: Stored = {
			value: span ? confirmedRows(entry) : entry.base,
			savedAt: entry.fetchedAt,
			// A check that still waits is lost when this copy is read back, so the copy loads on first use.
			stale: entry.stale || !!span?.omitted || awaitsCheck(entry),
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

	/** A live view may still show a row or join from a memory-only chunk. */
	function containsStreamedRow(entry: Entry): boolean {
		const { joins } = (entry.read as View<any, any>).view;
		for (const row of entry.span!.rows.values() as Iterable<any>) {
			if (streamedValue(row)) return true;
			for (const [, entity, key] of joins)
				if (row[key] != null && streamedValue(relatedRecord(entry, entity, String(row[key]))))
					return true;
		}
		return false;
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

	/** A refresh that read another key cannot order queued updates to this record. */
	function precedesFrame(record: StoredRecord, entry: Entry, receivedAt?: number): boolean {
		const prior = typeof record.origin === 'function' ? record.origin.receivedAt : undefined;
		return (
			record.seq <= entry.baseSeq ||
			(prior !== undefined && receivedAt !== undefined && prior <= receivedAt)
		);
	}

	/** An empty join hides older copies only in this window. Later edits still reach it. */
	function relatedRecord(entry: Entry, entity: Entity<any>, id: string): unknown {
		const record = records.get(entity.name)?.get(id);
		if (record && entry.span!.asked.get(recordKey(entity, id)) === false) {
			const { origin } = record;
			const { write } = entry.span!;
			const at = write ? write.after : entry.requestedAt;
			if (typeof origin === 'object' && predatesRefresh(origin, confirmedRefresh(entry)))
				return undefined;
			if (typeof origin === 'number' && at !== undefined) {
				if (origin <= at) return undefined;
			} else if (
				publishedSince(record.localOrder, at) <= 0 &&
				(record.seq <= (write?.madeSeq ?? entry.baseSeq) ||
					(typeof origin === 'function' && origin(entry)))
			) {
				return undefined;
			}
		}
		return record?.value;
	}

	/** A record as `entry` shows it: the shared copy with every outstanding edit applied. */
	function latest(entry: Entry, entity: Entity<any>, id: string): unknown {
		let value = relatedRecord(entry, entity, id);
		for (const operation of editsOf(entry)) {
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

	function predatesValue(
		operation: Operation,
		order: LocalOrder | undefined,
		origin: StoredRecord['origin'],
	): boolean {
		// A joined request can be older than this tab's load.
		if (typeof origin === 'number' && operation.after !== undefined)
			return operation.after < origin;
		// Another write's reply can bring the row too. The one sent last read it last.
		if (typeof origin === 'object')
			return operation.after !== undefined && origin.after !== undefined
				? operation.after < origin.after
				: operation.madeSeq < (origin.madeSeq ?? 0);
		return (
			!!order &&
			(operation.madeSeq < order.seq ||
				(operation.sentAt !== undefined && operation.sentAt <= order.publishedAt))
		);
	}

	function predatesRead(operation: Operation, entry: Entry): boolean {
		return (
			predatesRefresh(operation, confirmedRefresh(entry)) ||
			predatesValue(operation, entry.localOrder, entry.requestedAt)
		);
	}

	/** The edits to apply to a read's value, in submission order. */
	const editsOf = ({ lacks }: Entry) =>
		lacks?.length ? [...lacks, ...operations].sort((a, b) => a.place - b.place) : operations;

	function shows(operation: Operation, entry: Entry): boolean {
		const { passedBy, write, entityId } = operation;
		if (passedBy && operation.status !== 'pending') {
			// At most below the later write, and not over the record in that one's reply.
			if (!shows(passedBy, entry)) return false;
			const { entity, kind } = write.effect!;
			const record = records.get(entity.name)?.get(entityId);
			if (kind !== 'create' && record && record.seq >= passedBy.settledSeq) return false;
		}
		if (operation.status !== 'confirmed') return true;
		if (entry.baseSeq >= operation.settledSeq) return false;
		const decided = !missed(operation, entry);
		// A conflicting row is shared by every view, even one loaded before the edit.
		if (decided && operation.overtaken && entry.span) return false;
		// A list can omit a created row without selecting its ID.
		if (
			decided &&
			(operation.overtaken || operation.write.effect?.kind === 'create') &&
			predatesRead(operation, entry)
		)
			return false;
		if (!entry.span) return true;
		// A view reads the shared record, which may postdate the view's own load.
		const { kind, entity } = operation.write.effect!;
		const record = records.get(entity.name)?.get(operation.entityId);
		if (record) return record.seq < operation.settledSeq;
		// Somebody else may have deleted the record since. A report of my own deletion can also come
		// after the write that undid it.
		const key = recordKey(entity, operation.entityId);
		return (
			kind !== 'remove' && (removedAt(key) <= operation.settledSeq || !!removed.get(key)?.mine)
		);
	}

	/** Validation and joining a request can invert the local order of two owner values. */
	function laterRow(
		seq: number,
		at: StoredRecord['origin'],
		other: number,
		before: StoredRecord['origin'],
	) {
		return typeof at === 'number' && typeof before === 'number' ? at > before : seq > other;
	}

	function viewEntries(name: string): ReadonlySet<Entry> {
		return views.get(name) ?? NO_VIEWS;
	}

	// Skip shared-record checks unless a refresh or a full feed update could have overtaken the value.
	// The owner dates joined requests. Local loads use their sequence, restores zero.
	let latestOrder = 0;
	let latestRefreshSeq = 0;
	const requestStarts = new Map<number, number>();
	let latestPublication: Partial<LocalOrder> = { publishedAt: 0 };
	function recordRefresh(order: RefreshOrder): void {
		latestRefreshSeq = Math.max(latestRefreshSeq, order.start);
		latestOrder = Math.max(latestOrder, order.requestedAt ?? 0);
		if (order.publishedAt! > latestPublication.publishedAt!) latestPublication = order;
	}
	/** The latest date an owner gave a value held here. */
	let latestDate = 0;
	/**
	 * An owner that starts after the computer's date was set back dates its requests before the
	 * values of the last one. Date what this tab held by sequence `seq` before `at` instead.
	 */
	function dateBefore(at: number, seq: number) {
		const before = at - 2 ** -10;
		for (const entry of entries.values()) {
			if (entry.baseSeq > seq) continue;
			const refresh = confirmedRefresh(entry);
			entry.requestedAt &&= Math.min(entry.requestedAt, before);
			entry.feedAt &&= Math.min(entry.feedAt, before);
			if (refresh?.requestedAt) refresh.requestedAt = Math.min(refresh.requestedAt, before);
		}
		for (const table of records.values())
			for (const record of table.values())
				if (record.seq <= seq && (record.origin as number) > before) record.origin = before;
	}
	function dateFeed(entry: Entry, feedAt: number | undefined) {
		entry.feedAt = feedAt;
		if (feedAt !== undefined) latestOrder = Math.max(latestOrder, feedAt);
	}

	/**
	 * How many ms after the start of the request that the owner dated `at` this tab published or edited
	 * a value, or a negative number. The owner's dates never go back, so after the date was set back
	 * they are ahead of it. They decide only if the start isn't known, or was at the same time. If the
	 * date was set back since the publication, counting back from now gives its time by today's date.
	 */
	function publishedSince(order: Partial<LocalOrder> | undefined, at: number | undefined): number {
		if (order?.date === undefined || at === undefined) return -1;
		const sinceStart = order.publishedAt! - requestStarts.get(at)!;
		if (sinceStart) return sinceStart;
		const today = Math.ceil(hostDateNow() - frameTime() + order.publishedAt!);
		return Math.min(order.date, today) - Math.floor(at);
	}

	function newerRead(seq: number, at?: number) {
		if (
			seq >= latestRefreshSeq &&
			(at === undefined || (at >= latestOrder && publishedSince(latestPublication, at) < 0))
		)
			return;
		return newerThan(seq, at);
	}

	function newerThan(seq: number, at?: number) {
		return (other: Entry) => {
			const current = other.requestedAt ?? other.feedAt;
			if (at !== undefined && current !== undefined) return current > at;
			if (publishedSince(other.localOrder, at) > 0) return true;
			const order = confirmedRefresh(other);
			if (!order) return false;
			if (at === undefined) return order.start > seq;
			if (order.requestedAt !== undefined) return order.requestedAt > at;
			return order.date === undefined ? order.start > seq : publishedSince(order, at) >= 0;
		};
	}

	function covers(entry: Entry, id: string, value: unknown): boolean {
		const span = entry.span!;
		// An empty offset page has no lower bound and says nothing about earlier rows.
		if (span.start > 0 && span.first === null) return false;
		return span.rows.has(id) || (value !== null && inSpan(entry, value));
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
			if (covers(entry, id, value) && newer(entry)) return true;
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
	 * another load brought was already where the server put it. A view that loaded
	 * before that load can have missed it, so it moves when the change is reported.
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
		localOrder = source?.localOrder,
	): void {
		let table = records.get(entity.name);
		if (!table) records.set(entity.name, (table = new Map()));
		const id = entity.id(value);
		const old = table.get(id);
		if (old && laterRow(old.seq, old.origin, seq, origin)) return;
		const change = source
			? old?.change
			: { seq, ...publicationTime(), madeSeq: write?.madeSeq ?? 0, after: write?.after };
		const copies = old?.copies ?? [];
		table.set(id, {
			value,
			seq,
			receivedAt: Math.min(receivedAt, seq),
			change,
			origin: write ? change : origin,
			localOrder,
			copies: write ? withCopy(copies, value) : copies,
		});
		reach(entity.name, id);
		saveJoined(entity.name, id);
		const key = recordKey(entity, id);
		let late = source ? undefined : unreported.get(key);
		// A report that changes the record is not the one a load was ahead of.
		if (late && old && differs(old.value, value)) late = undefined;
		const moved = old !== undefined || created || late !== undefined;
		if (!source) unreported.delete(key);
		else if (!old) aheadOfReport(key);
		for (const entry of viewEntries(entity.name)) {
			const { rows, start } = entry.span!;
			if (inSpan(entry, value)) rows.set(id, value);
			else rows.delete(id);
			if (source === null) persisted?.mark(entry.key);
			if (!moved || entry === source || start === 0 || seq < entry.baseSeq) continue;
			const counts = above(entry, value);
			if (
				(old !== undefined && above(entry, old.value)) !== counts ||
				(late && mayLack(entry, late.seq) && (counts || (late.value && above(entry, late.value))))
			) {
				reload.add(entry);
			}
		}
	}

	/** Whether the rows of a view, or those on their way to it, may lack what a load at `seq` had. */
	const mayLack = (entry: Entry, seq: number) =>
		seq >= (entry.abort ? entry.attempt : entry.baseSeq);

	function aheadOfReport(key: string, value?: unknown): void {
		unreported.set(key, { value: value ?? unreported.get(key)?.value, seq: sequence });
		if (unreported.size > REMOVALS) unreported.delete(unreported.keys().next().value!);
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
		if (!persisted) return;
		const key = `${name}\n${id}`;
		for (const entry of selectors(key, joining)) persisted.mark(entry.key);
		for (const entry of selectors(key, recovering)) persisted.mark(entry.key);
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
		if (operation.status === 'confirmed') return;
		for (const entry of reached) operation.undecided.set(entry, confirmedCopy(entry, operation));
		if (effect.kind === 'patch') remember(operation);
	}

	/** The last writes to a record, from any tab on this worker. A feed can bring their rows back late. */
	interface Echoes {
		/** The row from before them. */
		first: any;
		readonly writes: Operation[];
		until: number;
		/** The last row a feed brought. */
		row?: any;
		/** When to load the record again, after a row that may be older than the writes. Else 0. */
		due: number;
	}
	const echoes = new Map<string, Echoes>();
	let checking: ReturnType<typeof setHostTimeout> | undefined;

	/** The remembered writes that were not refused. */
	const sent = ({ writes }: Echoes) =>
		writes.filter((write) => write.status === 'confirmed' || operations.includes(write));

	const isOut = (held: Echoes) => sent(held).some(({ status }) => status === 'pending');

	/** The writes whose echo can still come: while one is out, for 5 seconds after that, and until a check has run. */
	function echoesOf(key: string): Echoes | undefined {
		const held = echoes.get(key);
		if (held && (held.due || held.until >= hostNow() || isOut(held))) return held;
	}

	function remember(operation: Operation): void {
		const key = recordKey(operation.write.effect!.entity, operation.entityId);
		let held = echoesOf(key);
		if (held?.writes.includes(operation)) return;
		if (!held) {
			let first: any;
			for (const copy of operation.undecided.values()) first ??= copiedRow(copy, operation);
			if (!first) return;
			held = { first, writes: [], until: 0, due: 0 };
		}
		held.until = hostNow() + 5000;
		held.writes.push(operation);
		if (held.writes.length > 32) held.first = rowAfter(held.first, [held.writes.shift()!]);
		// The record written last goes last, so the ones to forget come first.
		echoes.delete(key);
		for (const [other, old] of echoes) {
			if (old.due) continue;
			if (old.until >= hostNow()) break;
			echoes.delete(other);
			if (!isOut(old)) continue;
			// It stays, but behind the ones to forget.
			old.until = hostNow() + 5000;
			echoes.set(other, old);
		}
		echoes.set(key, held);
	}

	/** `row` with what `writes` say about its fields. */
	function rowAfter(row: any, writes: Operation[]): any {
		const next = { ...row };
		for (const { input } of writes)
			for (const [field, value] of Object.entries((input ?? {}) as object))
				if (field in row) next[field] = value;
		return next;
	}

	/** Whether the last row of a feed has what was written last, or what the server made of it. */
	function brought(held: Echoes): boolean {
		const { row } = held;
		const writes = sent(held);
		// By field, as the server may have handled the writes in another order.
		const last = new Map<string, any>();
		for (const write of writes) for (const field in write.input as object) last.set(field, write);
		// With a write open, a reply may not be the server's last word.
		const settled = writes.every(({ status }) => status === 'confirmed');
		return [...last].every(
			([field, { input, replied }]) =>
				sameWireValue(row[field], input[field]) ||
				(settled && sameWireValue(row[field], replied?.[field])),
		);
	}

	/** Once a second while any are due, load what shows the records that are and have no write out. */
	function check(): void {
		checking ??= setHostTimeout(() => {
			checking = undefined;
			const reload = new Set<Entry>();
			// The same lists answer for every record that is due.
			for (const [key, held] of echoes) {
				if (!held.due) continue;
				if (held.due > hostNow() || isOut(held)) {
					check();
					continue;
				}
				held.due = 0;
				// The reply may have come since. But the row can also be from before the last write,
				// so older ones may still follow.
				if (isGone(key, held) || brought(held)) continue;
				for (const entry of checked(key, held)) reload.add(entry);
			}
			reloadAll(reload);
		}, 1000);
	}

	/** Whether the record was deleted, and nothing brought it back. */
	function isGone(key: string, { writes }: Echoes): boolean {
		const { write, entityId } = writes[0]!;
		// A restored record can show in a read without being in the shared table.
		const held = selecting.has(key) || records.get(write.effect!.entity.name)?.has(entityId);
		return removed.has(key) && !held;
	}

	/** What a check of the record under `key` loads. One list could only tell that the record left it. */
	function checked(key: string, held: Echoes): Set<Entry> {
		const { name } = held.writes[0]!.write.effect!.entity;
		return new Set([...selectors(key), ...selectors(key, joining), ...viewEntries(name)]);
	}

	function awaitsCheck(entry: Entry): boolean {
		for (const [key, held] of echoes) if (held.due && checked(key, held).has(entry)) return true;
		return false;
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
	function point(
		entry: Entry,
		related: readonly string[],
		rollback: readonly string[] = EMPTY as string[],
	): void {
		const listed = entry.related;
		const changed =
			related.length !== listed.length || related.some((key, at) => key !== listed[at]);
		if (changed) {
			relist(entry, listed, related, joining);
			entry.related = related;
		}
		if (entry.rollback !== rollback) {
			relist(entry, entry.rollback, rollback, recovering);
			entry.rollback = rollback;
		}
	}

	/** The entities a read can show, also for a view before its first reply and for an empty list. */
	function namesOf({ names, read }: Entry): Set<string> {
		if (names.size) return names;
		let known = lastNames.get(read);
		if (!known && isView(read)) {
			const { of, joins } = read.view;
			lastNames.set(read, (known = new Set([of.name, ...joins.map(([, { name }]) => name)])));
		}
		return known ?? names;
	}

	/** An entry's attempt, where a change `finish` applied to an entity it selects counts as one. */
	function attemptOf(entry: Entry): number {
		let { attempt } = entry;
		if (touched.size > 0)
			for (const name of entry.names) attempt = Math.max(attempt, touched.get(name) ?? 0);
		return attempt;
	}

	function fly(entry: Entry, done: Promise<void> | null): void {
		entry.inflight = done;
		if (done) {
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
	function deleteRecord(
		entity: Entity<any>,
		id: string,
		reload: Set<Entry>,
		receivedAt?: number,
	): void {
		const key = recordKey(entity, id);
		const mine = receivedAt === undefined || !!removed.get(key)?.mine;
		// Set anew, so one removed again is the last to be forgotten.
		removed.delete(key);
		removed.set(key, {
			seq: sequence,
			...publicationTime(),
			receivedAt: Math.min(receivedAt ?? sequence, sequence),
			mine,
		});
		if (removed.size > REMOVALS) {
			removed.delete(removed.keys().next().value!);
			streamTags = undefined;
		}
		const old = records.get(entity.name)?.get(id);
		const { value, seq } = old ?? unreported.get(key) ?? {};
		unreported.delete(key);
		if (!value) return;
		if (old) dropRecord(entity.name, id);
		for (const entry of viewEntries(entity.name)) {
			persisted?.mark(entry.key);
			if (entry.span!.start > 0 && above(entry, value) && (old || mayLack(entry, seq!)))
				reload.add(entry);
		}
	}

	// A pending request may still need the record to reject an older reply.
	const protectedRecord = (record: StoredRecord) => !!(inflight.size || record.change);
	const notStreamed = (record: StoredRecord) => !streamedValue(record.value);

	/** Drop records no remaining view holds. Decline a seed if a protected record would reappear. */
	function collectRecords(name: string, protect?: (record: StoredRecord) => boolean): boolean {
		const table = records.get(name);
		if (!table) return true;
		const held = viewEntries(name);
		// A record another entity's view is joined to stays while that view holds the row pointing at it.
		const joined = new Set<string>();
		for (const entries of views.values())
			for (const entry of entries)
				for (const [, entity, key] of (entry.read as View<any, any>).view.joins)
					if (entity.name === name)
						for (const row of entry.span!.rows.values() as Iterable<any>)
							if (row[key] != null) joined.add(String(row[key]));
		let blocked = false;
		for (const [id, record] of table) {
			// An edit can point a row at another record, then hide it before it settles.
			const key = `${name}\n${id}`;
			let kept = joined.has(id) || joining.has(key) || recovering.has(key);
			for (const entry of held) if (kept || (kept = entry.span!.rows.has(id))) break;
			if (kept) continue;
			if (protect?.(record)) {
				blocked = true;
				continue;
			}
			// The record no longer belongs to the shared table. Preserve just the
			// projections that would otherwise fall back to an older list or detail.
			for (const entry of selectors(key)) {
				if (record.seq > (entry.retained?.get(key)?.seq ?? entry.baseSeq))
					(entry.retained ??= new Map()).set(key, record);
			}
			table.delete(id);
		}
		if (blocked) (expiredTables ??= new Set()).add(name);
		else expiredTables?.delete(name);
		return !blocked;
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
		const edits = editsOf(entry);
		for (const { write, entityId } of edits) {
			if (write.effect?.entity.name !== of.name || merged.has(entityId)) continue;
			const record = table?.get(entityId);
			if (record) merged.set(entityId, record.value);
		}
		const edited = new Set<string>();
		let rollback: string[] | undefined;
		let unsettled = false;
		for (const operation of edits) {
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
			// Each outstanding edit can roll back to the join keys of the row it replaced.
			if (
				joins.length > 0 &&
				operation.status !== 'confirmed' &&
				current !== undefined &&
				inSpan(entry, current)
			) {
				const next = merged.get(id) as any;
				const visible = next !== undefined && inSpan(entry, next);
				for (const [, entity, key] of joins) {
					const previous = (current as any)[key];
					if (previous != null && (!visible || previous !== next[key]))
						(rollback ??= []).push(recordKey(entity, previous));
				}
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
			point(entry, related, rollback);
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
			// A load that starts before the reload does fills the window too.
			const { attempt } = entry;
			// Not inside the render that asked for the snapshot.
			queueMicrotask(() => {
				if (
					!retired &&
					entry.attempt === attempt &&
					entry.span === span &&
					entries.get(entry.key) === entry
				) {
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

	/** The copy of a record that a read other than a view shows instead of its own older one. */
	function laterRecord(
		entry: Entry,
		table: ReadonlyMap<string, StoredRecord> | undefined,
		entity: Entity<any>,
		id: string,
	): StoredRecord | undefined {
		let record = table?.get(id);
		if (table && entry.retained) {
			const key = recordKey(entity, id);
			const saved = entry.retained.get(key);
			if (saved && (!record || saved.seq > record.seq)) record = saved;
			else if (saved) entry.retained.delete(key);
		}
		const at = entry.requestedAt ?? entry.feedAt;
		return record && laterRow(record.seq, record.origin, entry.baseSeq, at) ? record : undefined;
	}

	/** The confirmed value with every outstanding edit applied, in submission order. */
	function project(entry: Entry, confirmedOnly = false): unknown {
		const edits = editsOf(entry);
		if (!entry.read.entities || (edits.length === 0 && records.size === 0)) return entry.base;
		let selected: EntitySelection[];
		try {
			selected = selections(entry.read, entry.base);
		} catch (error) {
			// A failed request must still publish its error and clear refreshing.
			if (
				!confirmedOnly &&
				entry.error !== undefined &&
				!entry.inflight &&
				entry.snapshot?.refreshing
			)
				return entry.snapshot.value;
			throw error;
		}
		const replace = new Map<unknown, unknown>();
		for (const { entity, source } of selected) {
			const list = Array.isArray(source);
			let items: unknown[] = list ? source : [source];
			// A copy of a record newer than this read's load, from a view or another read.
			const table = records.get(entity.name);
			if (table) {
				for (let index = 0; index < items.length; index++) {
					const record = laterRecord(entry, table, entity, entity.id(items[index]));
					if (record && !sameRow(record.value, items[index])) {
						if (items === source) items = items.slice();
						items[index] = record.value;
					}
				}
			}
			for (const operation of edits) {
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

	function buildSnapshot(entry: Entry, rejectedBase = false): ReadSnapshot<any> {
		const usable = entry.hasBase && hostDateNow() - entry.fetchedAt < entry.read.expire;
		// A confirmed value is never replaced by a provisional one.
		const preview = !usable && entry.preview !== null;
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
					: rejectedBase && entry.snapshot
						? entry.snapshot.value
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
	function commit(changed: Iterable<Entry>, rejectedBase?: Entry): void {
		const notify: Entry[] = [];
		for (const entry of changed) {
			const previous = entry.snapshot;
			const next = buildSnapshot(entry, entry === rejectedBase);
			if (entry.reader) {
				if (next.status !== 'pending') {
					entry.reader.wake();
					entry.reader = null;
				} else if (!entry.inflight && !entry.startup?.pending)
					queueMicrotask(() => supplyReader(entry));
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
			notify.push(entry);
		}
		if (process.env.NODE_ENV !== 'production' && notify.length && !retired && !fenced)
			trace.committed(store, notify);
		for (const entry of notify) for (const reader of [...entry.subscribers]) reader();
	}

	/**
	 * Load for a suspended first reader whose load ended without a value, such as after its key
	 * was forgotten. Waking it with a pending snapshot would render no value. A cache miss also
	 * commits between flights, but has started its load by the time this runs.
	 */
	function supplyReader(entry: Entry): void {
		if (
			!entry.reader ||
			entry.inflight ||
			entry.startup?.pending ||
			entries.get(entry.key) !== entry ||
			entry.snapshot?.status !== 'pending'
		)
			return;
		if (fenced) void fenced.lifted.then(() => supplyReader(entry));
		else entry.wanted = load(entry);
	}

	// A feed's invalidations can start loads or mark paused reads stale.
	// Include those snapshots in the frame before notifying any subscriber.
	let feedAborts: AbortController[] | undefined;
	function touch(entry: Entry): void {
		if (feedAborts) reached.add(entry);
		else commit([entry]);
	}

	/**
	 * Commit `changed` with every read a changed record or edit has reached. A load that starts
	 * while a component renders commits its own read alone: the reads a seed adopted in that
	 * render reached wait for the next change that settles, as the render's own state does.
	 */
	function commitReached(changed: Iterable<Entry> = EMPTY as Entry[], rejectedBase?: Entry): void {
		const all = new Set(changed);
		for (const entry of reached) all.add(entry);
		reached.clear();
		commit(all, rejectedBase);
	}

	/** What an edit shows on: a view's shared record, or a read's value with any newer record. */
	function confirmedCopy(entry: Entry, { write, entityId }: Operation): ConfirmedCopy {
		const { entity } = write.effect!;
		const table = records.get(entity.name);
		if (entry.span) return { row: table?.get(entityId)?.value };
		const row = laterRecord(entry, table, entity, entityId)?.value;
		return { read: entry.read, value: entry.base, row };
	}

	/** The record in a read's confirmed copy. */
	function copiedRow({ read, value, row }: ConfirmedCopy, { write, entityId }: Operation): any {
		if (!read || !value) return read ? undefined : row;
		const { name, id } = write.effect!.entity;
		for (const { entity, source } of selections(read, value)) {
			const rows = entity.name === name ? (Array.isArray(source) ? source : [source]) : [];
			const found = rows.find((item) => id(item) === entityId);
			if (found) return row ?? found;
		}
	}

	/** Whether a read still has what `operation` replaced, and so most likely missed the write. */
	function missed(operation: Operation, entry: Entry): boolean {
		const { write, entityId, input, undecided } = operation;
		const replaced = undecided.get(entry);
		if (!replaced) return false;
		const current = confirmedCopy(entry, operation);
		if (replaced.value === current.value && replaced.row === current.row) return true;
		const now = copiedRow(current, operation);
		const says = (row: any) =>
			Object.keys((input ?? {}) as object).every((key) => sameWireValue(now?.[key], row?.[key]));
		// A load can bring back the row from before the last writes, or what one of them left. Any
		// other value is a later change, which counts at once.
		const held = echoes.get(recordKey(write.effect!.entity, entityId));
		const writes = held ? sent(held) : [];
		const earlier = says(input) ? [] : writes.slice(0, writes.indexOf(operation) + 1);
		if (
			!says(copiedRow(replaced, operation)) &&
			!earlier.some((_, i) => says(rowAfter(held!.first, writes.slice(0, i))))
		)
			return !undecided.delete(entry);
		undecided.set(entry, current);
		return true;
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
	function forget(entry: Entry, evict = false): void {
		clearHostTimeout(entry.expireTimer);
		if (entry.hasBase && !isView(entry.read))
			relist(entry, selectionKeys(selections(entry.read, entry.base)), EMPTY as string[]);
		point(entry, EMPTY as string[]);
		entry.base = undefined;
		entry.retained = null;
		entry.hasBase = false;
		entry.lacks = undefined;
		entry.feedAt = undefined;
		entry.names = new Set();
		entry.snapshot = null;
		const view = isView(entry.read) ? entry.read.view : undefined;
		if (entry.span && view) {
			views.get(view.of.name)!.delete(entry);
			if (!evict) {
				(expiredTables ??= new Set()).add(view.of.name);
				for (const [, entity] of view.joins) expiredTables.add(entity.name);
			}
		}
		entry.span = null;
		if (view && evict) {
			collectRecords(view.of.name);
			for (const [, entity] of view.joins) collectRecords(entity.name);
		}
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
			// A busy page can run this before the host task that collects a marked value.
			persisted?.release(entry.key);
			// A handle outlives its entry; an evicted one must not show what it once held.
			forget(entry, true);
			entries.delete(entry.key);
			// An old handle can reinsert this same entry when observed again.
			if (streamTags) entry.forgetSeq = ++sequence;
			if (process.env.NODE_ENV !== 'production') trace.activity(store, 'evict', entry);
			const lookup = lookupKey(entry.input);
			if (lookup !== null && lookups.get(entry.read)?.get(lookup) === entry)
				lookups.get(entry.read)!.delete(lookup);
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

	function baseSelection(entry: Entry): EntitySelection[] {
		if (!entry.hasBase) return [];
		const cached = entry.inflight ? priorSelection(entry, pendingRefresh(entry)) : undefined;
		return cached ?? selections(entry.read, entry.base);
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
		start: number | 'edit',
		age = 0,
		reload?: Set<Entry>,
		bounds?: Pick<Span, 'start' | 'first' | 'last'>,
		selected = selections(entry.read, value),
		predates?: (change: Change, key: string) => boolean,
		order?: number | 'load' | NewerCopy,
		frame?: FrameOrderCheck,
		before?: EntitySelection[],
		receivedAt?: number,
		write?: Operation,
		feedAt?: number,
	): boolean {
		const baseSeq = start === 'edit' ? entry.baseSeq : start;
		if (entry.localOrder?.seq !== baseSeq) entry.localOrder = undefined;
		const refresh = entry.refresh;
		const refreshing = refresh && !refresh.finish && baseSeq === entry.attempt;
		// A selector can reuse a queued refresh. Order its reply after the
		// feed's shared rows without changing which attempt the reply settles.
		const startedSeq =
			refreshing && refresh.start > baseSeq && pendingRefresh(entry)?.before
				? refresh.start
				: baseSeq;
		predates ??= ({ seq }) => startedSeq < seq;
		// Sharing rows can notify a reader that opens another seed.
		if (startedSeq > 0 && seeds.size > 0 && entry.read.entities) {
			// The selector can omit an entity after its last row disappears.
			if (!selected.length && !entry.names.size) conflictSeed();
			for (const name of entry.names) conflictSeed(name);
			for (const { entity } of selected) conflictSeed(entity.name);
		}
		const requestedAt = typeof order === 'number' ? order : undefined;
		const writeOrder = write && { madeSeq: write.madeSeq, after: write.after };
		const origin =
			start === 'edit'
				? (entry.requestedAt ?? entry.feedAt ?? frame)
				: (requestedAt ?? feedAt ?? frame ?? writeOrder);
		if (typeof origin === 'number') latestDate = Math.max(latestDate, origin);
		const seed = order === hasBase || order === fromChunk;
		const requested = order === 'load' || requestedAt !== undefined;
		const refreshed = order === fromChunk && newerRead(startedSeq);
		const newer = refreshed
			? (other: Entry) => fromChunk(other) || refreshed(other)
			: typeof order === 'function'
				? order
				: newerRead(startedSeq, requestedAt);
		// Only loads, restores and owner-dated replies have a request order. A bundled
		// write or feed has its own conflict rules and may be dated at delivery.
		const checkWindows =
			requestedAt !== undefined ||
			(startedSeq < sequence && (order === 'load' || startedSeq === 0));
		// A later window can establish a row's absence without leaving a shared record.
		function newerWindow(
			name: string,
			id: string,
			record: unknown,
			seq: number,
			at: StoredRecord['origin'],
		) {
			for (const other of viewEntries(name)) {
				if (other === entry || !other.span!.requested) continue;
				if (laterRow(other.baseSeq, other.requestedAt, seq, at) && covers(other, id, record))
					return true;
			}
			return false;
		}
		const later = reload ?? new Set();
		// A peer's announcement can arrive after a refresh even if its write started first.
		const uncertain = ({ change }: StoredRecord) => refreshing && predatesRefresh(change, refresh);
		let retry = false;
		let kept = false;
		let omitted = false;
		let copies:
			Map<Entry, { rows: Map<string, unknown>; newer: (entry: Entry) => boolean }> | undefined;
		/** Share `record` unless a copy changed since is held; returns the copy that stands. */
		const put = (entity: Entity<any>, record: unknown): unknown => {
			const id = entity.id(record);
			const key = recordKey(entity, id);
			const held = records.get(entity.name)?.get(id);
			const change = held?.change ?? removed.get(key);
			let seq = startedSeq;
			let rowOrigin = origin;
			let laterThanRow = newer;
			let local = entry.localOrder;
			// The first page to share a row must start with the newest confirmed
			// copy. Later pages can then trust the shared table. A seed keeps its own row.
			if (!held && newer && !seed) {
				let latest: Entry | undefined;
				for (const selector of selectors(key)) {
					if (!newer(selector, key)) continue;
					const at = selector.requestedAt ?? selector.feedAt;
					if (latest && !laterRow(selector.baseSeq, at, seq, rowOrigin)) continue;
					latest = selector;
					seq = selector.baseSeq;
					rowOrigin = at;
				}
				if (latest) {
					copies ??= new Map();
					let copy = copies.get(latest);
					if (!copy) {
						const rows = new Map<string, unknown>();
						copy = { rows, newer: newerThan(seq, latest.requestedAt ?? latest.feedAt) };
						copies.set(latest, copy);
						for (const { entity, source } of selections(latest.read, latest.base))
							for (const item of Array.isArray(source) ? source : [source])
								rows.set(recordKey(entity, entity.id(item)), item);
					}
					record = copy.rows.get(key);
					local = latest.localOrder;
					laterThanRow = copy.newer;
				}
			}
			const laterCopy =
				// An older joined load can have borrowed the row from a newer request or publication.
				(start === 'edit' &&
					typeof origin === 'number' &&
					(typeof held?.origin === 'number'
						? held.origin > origin
						: publishedSince(held?.localOrder, origin) > 0)) ||
				(held && refreshing && laterRow(held.seq, held.origin, startedSeq, origin)) ||
				(held && write && predatesValue(write, held.localOrder, held.origin)) ||
				// A late seed cannot replace a known row or fill a join that found it missing.
				(seed &&
					(held ? order === hasBase || streamedValue(held.value) : missingJoin(key, order))) ||
				(requestedAt !== undefined &&
					typeof held?.origin === 'number' &&
					held.seq <= startedSeq &&
					held.origin > requestedAt) ||
				publishedSince(held?.localOrder, requestedAt) > 0 ||
				(laterThanRow && hasNewerCopy(entity, id, record, laterThanRow, !!held));
			// A newer copy wins outright. A newer window alone only rules out sharing this row.
			const covered =
				!laterCopy &&
				checkWindows &&
				(!held || held.seq <= startedSeq) &&
				newerWindow(entity.name, id, record, seq, rowOrigin);
			if (!laterCopy && !covered && (!change || !predates(change, key))) {
				// A joined page can introduce a row after a newer list selected it.
				// Keep the row without projecting it over the list's confirmed copy.
				if (!held && newer && seed) {
					for (const selector of selectors(key))
						if (newer(selector, key)) seq = Math.min(seq, selector.baseSeq);
				}
				// A delayed feed cannot fill a refresh's empty join or overwrite
				// the record that filled it later. Other loads keep their own order.
				if (held && frame)
					for (const hidden of selectors(key, recovering)) {
						const span = hidden.span!;
						const asked = span.asked.get(key);
						if (asked === true || !frame(hidden, later)) continue;
						if (asked === undefined) {
							// The hidden row changed keys. Keep the later edit and recheck
							// that relation once the pending write settles.
							if (precedesFrame(held, hidden, frame.receivedAt)) continue;
							if (!sameWireValue(held.value, record)) span.omitted = true;
						}
						if (relatedRecord(hidden, entity, id) !== undefined) {
							kept = true;
							return held.value;
						}
					}
				if (order === hasBase) rememberStreamed(record);
				putRecord(
					entity,
					record,
					seq,
					entry,
					later,
					false,
					undefined,
					rowOrigin,
					receivedAt,
					local,
				);
			} else if (!held) omitted = true;
			else if (!sameWireValue(held.value, record)) {
				// The older cached copy may not match the newer window's filter. Recheck it.
				// A write that settled during this load may have replaced a change the load has.
				omitted ||= covered || (requested && !!held.change && !hasCopy(held.copies, record));
				kept = true;
				if (uncertain(held)) retry = true;
				// The older cached row need not match the search that returned this record.
				return covered && !entry.span ? record : held.value;
			}
			return record;
		};
		if (!isView(entry.read)) {
			// An edit or a reload usually selects the records the last value did.
			before ??= baseSelection(entry);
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
							if (seed && row[name] === undefined) {
								const held = records.get(entity.name)?.get(String(row[key]));
								if (
									(held && (order === hasBase || streamedValue(held.value))) ||
									[...selectors(related)].some((holder) => order(holder, related))
								)
									kept = true;
							}
							if (row[name] !== undefined || !keys.has(related))
								keys.set(related, row[name] !== undefined);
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
				requested,
				reloaded: false,
				omitted: false,
				more: false,
				rows: new Map(),
				asked,
				write: writeOrder,
			};
			const loaded = new Set<string>();
			for (const row of rows) {
				loaded.add(of.id(row));
				put(of, row);
			}
			entry.span.omitted = omitted;
			if (seed && selecting.size && !kept) kept = missesSelection(entry, of, loaded, order);
			// An older copy inside this span that the server left out has changed since.
			for (const [id, record] of records.get(of.name) ?? []) {
				if (loaded.has(id)) continue;
				const { replaced } = record;
				const shown = inSpan(entry, record.value);
				if (replaced !== undefined && (shown || inSpan(entry, replaced))) {
					// A load from before the reply, or a saved list, leaves its check due. A later load
					// that has neither copy says that the replaced one is gone.
					if (startedSeq < record.change!.seq || predates(record.change!, recordKey(of, id)))
						entry.span.omitted = true;
					else if (!shown) record.replaced = undefined;
				}
				if (!shown) continue;
				if (
					!laterRow(startedSeq, origin, record.seq, record.origin) ||
					publishedSince(record.localOrder, requestedAt) > 0 ||
					(newer && hasNewerCopy(of, id, record.value, newer))
				) {
					if (seed && (order === hasBase || streamedValue(record.value))) kept = true;
					if (uncertain(record) && (entry.span.start === 0 || entry.span.first !== null))
						retry = true;
					continue;
				}
				if (
					(write && predatesValue(write, record.localOrder, record.origin)) ||
					(record.change && predates(record.change, recordKey(of, id)))
				) {
					kept = true;
					continue;
				}
				if (replaced !== undefined && !inSpan(entry, replaced)) {
					// The change that the reply missed is what took the row out of this view.
					putRecord(of, replaced, startedSeq, entry, later, false, undefined, origin);
					continue;
				}
				for (const other of viewEntries(of.name)) {
					if (other !== entry && other.span!.rows.has(id)) later.add(other);
				}
				aheadOfReport(recordKey(of, id), record.value);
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
				// A partial feed edit can later put unchanged list items into the shared table.
				if (order === hasBase) {
					if (Array.isArray(source)) for (const item of source) rememberStreamed(item);
					else rememberStreamed(source);
				}
				const table = records.get(entity.name);
				if (!table && (!checkWindows || !viewEntries(entity.name).size)) continue;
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
					if (!table?.has(id)) {
						// A view can leave while a chunk is in flight. Its newer row now
						// belongs to the remaining readers, not the shared table.
						if (order === hasBase) {
							const key = recordKey(entity, id);
							let latest: StoredRecord | undefined;
							let base = 0;
							for (const holder of selectors(key)) {
								base = Math.max(base, holder.baseSeq);
								const row = holder.retained?.get(key);
								if (row && (!latest || row.seq > latest.seq)) latest = row;
							}
							if (latest && latest.seq > base) {
								(entry.retained ??= new Map()).set(key, latest);
								if (!sameWireValue(item, latest.value)) kept = true;
							}
						}
						// An empty window can contradict even the first search for this row.
						if (
							checkWindows &&
							!omitted &&
							newerWindow(entity.name, id, item, startedSeq, requestedAt)
						)
							omitted = true;
						return item;
					}
					shared = true;
					return put(entity, item);
				});
				standing.set(source, Array.isArray(source) ? items : items[0]);
				if (shared) for (const view of viewEntries(entity.name)) persisted?.mark(view.key);
			}
			if (kept) value = rewrite(value, standing);
			if (!reload) reloadAll(later);
		}
		streamedValues?.delete(entry);
		const late = !entry.hasBase && entry.busy?.late;
		// A list that is still empty keeps its value. A component may write whenever it changes.
		if (
			!entry.hasBase ||
			!entry.read.entities ||
			selected.length + entry.names.size > 0 ||
			!sameWireValue(entry.base, value)
		)
			entry.base = value;
		entry.hasBase = true;
		rejectedSeeds?.delete(entry.key);
		entry.names = new Set(selected.map(({ entity }) => entity.name));
		if (entry.names.size) lastNames.set(entry.read, entry.names);
		else if (entry.read.entities && Array.isArray(value) && !lastNames.has(entry.read)) {
			// No list of this read has held a row yet. Ask its selector, once, what it names for one.
			const names = new Set<string>();
			lastNames.set(entry.read, names);
			try {
				for (const { entity } of selections(entry.read, [{}])) names.add(entity.name);
			} catch {
				// It needs a real row, so they stay unknown until a list holds one.
			}
		}
		// A read opened after an edit can miss it too. It is compared with what the edit replaced elsewhere.
		for (const { status, write, undecided } of operations)
			if (
				status !== 'confirmed' &&
				entry.names.has(write.effect?.entity.name!) &&
				!undecided.has(entry)
			)
				undecided.set(entry, undecided.values().next().value ?? {});
		entry.fetchedAt = hostDateNow() - age;
		if (start !== 'edit') entry.requestedAt = entry.feedAt = entry.restoredAt = undefined;
		entry.peerSince = 0;
		entry.baseSeq = baseSeq;
		if (startedSeq > 0) mixed?.delete(entry);
		else if (order === fromChunk && (kept || omitted) && persisted && entry.read.persist) {
			(mixed ??= new WeakSet()).add(entry);
		}
		if (refresh && startedSeq >= entry.attempt) recordRefresh(refresh);
		entry.stale = checkWindows && omitted;
		entry.served = entry.subscribers.size > 0;
		entry.error = undefined;
		// A mounted reader must stop seeing the value at `expire`, not at its next change.
		clearHostTimeout(entry.expireTimer);
		if (entry.read.expire < 2 ** 31) {
			entry.expireTimer = setHostTimeout(() => {
				forget(entry);
				if (process.env.NODE_ENV !== 'production') trace.activity(store, 'expire', entry);
				if (hasDemand(entry)) void load(entry);
				touch(entry);
			}, entry.read.expire - age);
		}
		entry.lacks = entry.lacks?.filter(
			(operation) => operation.settledSeq > baseSeq && !operations.includes(operation),
		);
		// The writes that overtook this first load can be missing in it until the next one.
		if (late)
			for (const operation of editsOf(entry))
				if (entry.names.has(operation.write.effect?.entity.name!))
					operation.undecided.set(entry, confirmedCopy(entry, operation));
		collect();
		return refreshing ? retry || omitted : kept || (seed && omitted);
	}

	function invalidateSeeds(tags: Iterable<string>, restores = true): void {
		if (restores) for (const invalidated of restoring) for (const tag of tags) invalidated.add(tag);
		if (streamTags) {
			const seq = ++sequence;
			for (const tag of tags) streamTags.set(tag, seq);
			if (streamTags.size > 512) streamTags = undefined;
		}
		if (seeds.size === 0) return;
		staleSeedTags ??= new Set();
		for (const tag of tags) staleSeedTags.add(tag);
	}

	// When the entity is unknown or the history is full, reload any seeded records.
	function conflictSeed(name?: string, removal = false): void {
		if (seedConflicts === true) return;
		if (name === undefined || seedConflicts?.size === MAX_SEED_CONFLICTS) {
			seedConflicts = true;
			return;
		}
		const conflicts = seedConflicts ?? (seedConflicts = new Map());
		if (!removal || !conflicts.has(name)) conflicts.set(name, removal ? 'removal' : 'all');
	}

	function discardSeed(key: string): void {
		if (seeds.delete(key) && seeds.size === 0) {
			staleSeedTags = undefined;
			seedConflicts = undefined;
		}
	}

	let seededHere: ((entry: Entry, wireKey: string) => void) | undefined;

	/**
	 * Start an entry from the server's value. Hydration is synchronous, so a
	 * validator that answers asynchronously, or rejects, leaves an ordinary load.
	 */
	function adoptSeed(entry: Entry, seed: SeedEntry): Set<Entry> | undefined {
		const invalidated = staleSeedTags;
		const conflicts = seedConflicts;
		discardSeed(entry.key);
		const { version = '' } = seed;
		if (version !== entry.read.version) return;
		const age = seed.age + seedAge + Math.max(0, hostNow() - seedTime);
		if (!Number.isFinite(age) || age < 0 || age >= entry.read.expire) return;
		const parsed = parseSeed(entry, seed);
		if (!parsed || (parsed.rows && (retired || entry.hasBase || entry.inflight))) return;
		const { value, bounds, rows } = parsed;
		const selected = rows ?? selections(entry.read, value);
		if (
			entry.read.entities &&
			conflicts &&
			(conflicts === true ||
				entry.tags.some((tag) => conflicts.has(tag)) ||
				selected.some(({ entity: { name } }) => {
					const conflict = conflicts.get(name);
					// Only a window starting at the top can safely replay a complete removal history.
					return (
						conflict === 'all' ||
						(conflict === 'removal' && (bounds?.start !== 0 || removed.size >= REMOVALS))
					);
				}))
		) {
			// A paused entry can be evicted before it loads. Don't restore the old copy on return.
			if (persisted && entry.read.persist) (rejectedSeeds ??= new Set()).add(entry.key);
			// Neither a paused reader nor its next load may take an older peer reply.
			entry.invalidatedAt = hostDateNow() + 1;
			seededHere?.(entry, entryKey(entry.read.name, wireInput(entry)));
			return;
		}
		const reload = new Set<Entry>();
		// A startup seed first opened after a chunk must respect its shared records.
		const kept = adopt(
			entry,
			value,
			0,
			age,
			reload,
			bounds,
			selected,
			undefined,
			rows && fromChunk,
		);
		entry.stale =
			(!!rows && kept) ||
			seed.stale === true ||
			seedsStale ||
			entry.stale ||
			(invalidated !== undefined && affects(entry, invalidated));
		// A stale seed already loads on first use. Don't cancel that load from evaluate().
		if (entry.span?.omitted) entry.span.reloaded = true;
		return reload;
	}

	function parseSeed(entry: Entry, original: SeedEntry, chunk = false) {
		try {
			// An in-place validator must not change the comparison value or another read in the chunk.
			const seed: SeedEntry =
				chunk && typeof original.value === 'object'
					? devalue.parse(devalue.stringify(original))
					: original;
			const value = parse(entry.read.output, seed.value);
			let bounds: SeedEntry['span'];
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
			// The server already validated these values. A second transform needs a live load.
			if (chunk) {
				if (bounds) {
					const rows = original.value as unknown[];
					const checked = value as unknown[];
					if (
						checked.length !== rows.length ||
						!sameWireValue(bounds.first, original.span!.first) ||
						!sameWireValue(bounds.last, original.span!.last) ||
						checked.some((row, i) => !sameWireValue(row, rows[i]))
					)
						return;
				} else if (!sameWireValue(value, original.value)) return;
			}
			// Ordinary startup still selects its records in adopt, outside schema validation.
			if (!chunk && !streamedValues) return { value, bounds, rows: undefined };
			const rows = seedSelections(entry, value, chunk ? hasBase : fromChunk);
			if (rows) return { value, bounds, rows };
		} catch {
			return;
		}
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
		scope?: AbortSignal,
	): Promise<DataReply> {
		await undefined;
		// Read after the feeds' positions, so no change falls between them and a value.
		if (positions) await positions;
		if (payload.kind === 'write' && (retired || scope?.aborted)) throw new UnsentError();
		assertLive();
		// A replica records even a cancelled read so its replacement asks the owner for a fresh value.
		if (!forwarded && payload.kind === 'read' && signal.aborted) throw signal.reason;
		const refresh = refreshes.get(signal);
		if (refresh) refresh.sent = true;
		if (process.env.NODE_ENV !== 'production') {
			trace.dispatch(store, payload, signal, !!forwarded);
			// A synchronous observer can retire the store or cancel the last reader.
			if (payload.kind === 'write' && (retired || scope?.aborted)) throw new UnsentError();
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
		const waiting = waitingOn(entry);
		// A prefetch or restore can set wanted after its load notified a subscriber that called refresh().
		return (
			entry.read.cancel &&
			!hasDemand(entry) &&
			waiting !== null &&
			!pinned(entry) &&
			!pendingRefresh(entry)
		);
	}

	/** Ends a restore that was replaced before storage answered, which it may never do. */
	const stopRestore = new WeakMap<Promise<void>, () => void>();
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
		let stop!: () => void;
		const restored = new Promise<Awaited<ReturnType<Persistence['restore']>>>((resolve, reject) => {
			stop = () => resolve(undefined);
			persisted!.restore(entry.key, persistedRead(entry.read)).then(resolve, reject);
		});
		const disk = restored.then(async (stored) => {
			if (!stored || !current()) {
				const outcome = current() ? 'unavailable' : 'superseded';
				if (reportData) reportData(`restore_${outcome}`);
				if (process.env.NODE_ENV !== 'production') trace.restore(store, entry, outcome);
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
			const rows =
				streamedValues && current() ? seedSelections(entry, value, fromChunk) : undefined;
			if (!current() || (streamedValues && !rows)) {
				if (reportData) reportData('restore_superseded');
				if (process.env.NODE_ENV !== 'production') trace.restore(store, entry, 'superseded');
				return;
			}
			const reload = new Set<Entry>();
			const error = entry.error;
			let stale = entry.stale;
			// A saved value not marked stale since was saved after any removal, and holds what came back.
			const kept = adopt(
				entry,
				value,
				0,
				age,
				reload,
				undefined,
				rows,
				() => stored.stale,
				rows && fromChunk,
			);
			if (rows && kept) stale = true;
			entry.restoredAt = requestTimes.get(stored);
			entry.error = error;
			if (entry.span) {
				entry.span = {
					...(stored.span as Span),
					requested: false,
					reloaded: false,
					omitted: false,
					more: false,
					rows: new Map(),
					asked: entry.span.asked,
					write: entry.span.write,
				};
				index(entry);
			}
			// Only the adopted value names its entities, and storage answered before it validated.
			stale ||= entry.stale || affects(entry, invalidated);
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
		stopRestore.set(disk, stop);
		entry.storage = disk;
		return disk;
	}

	function needsStorage(entry: Entry, state: Entry['storage'] = 'unchecked'): boolean {
		return (
			!!persisted &&
			!entry.hasBase &&
			entry.storage === state &&
			entry.read.persist &&
			!memoryOnly?.has(entry.key) &&
			!rejectedSeeds?.has(entry.key)
		);
	}

	/** Storage alone is in flight. A live reader can take over and share the same restore. */
	function restoringCache(entry: Entry): boolean {
		return entry.inflight === entry.storage;
	}

	function restoreCached(entry: Entry): void {
		if (!entry.paused || entry.inflight) return;
		if (needsStorage(entry) || needsStorage(entry, 'interrupted')) void restore(entry, false);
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
		const active = entry.inflight ?? waiting;
		return entry.abort ? active : (refreshes.get(active)?.publicationWait ?? active);
	}

	/** The load, restore or publication a caller joining `entry` now would wait for. */
	function waitingOn(entry: Entry): Promise<void> | null {
		if (entry.inflight) return activeLoad(entry, entry.inflight);
		return entry.startup?.pending ? entry.startup.promise : null;
	}

	/** Whether a prefetch still waits for what is in flight, and so for what replaces it. */
	function pinned(entry: Entry): boolean {
		const waiting = waitingOn(entry);
		return waiting !== null && (entry.wanted === waiting || entry.wanted === NEVER);
	}

	/** The wait that every prefetch of one load, restore or publication shares, and the next one. */
	const followed = new WeakMap<Promise<void>, { done: Promise<void>; next?: Promise<void> }>();
	/** Wait for the active load, or for each replacement `handOver` names. */
	function follow(entry: Entry, loading: Promise<void>, restoring = false): Promise<void> {
		const work = (entry.wanted = activeLoad(entry, loading));
		// A refresh already hands its wait to its replacement, but not to a restore it doesn't wait for.
		if (pendingRefresh(entry) && !restoring) return work;
		const joined = followed.get(work);
		if (joined) return joined.done;
		// A transport that ignores its signal might never settle a replaced load.
		const done = new Promise<void>((resolve, reject) => {
			entry.abort?.signal.addEventListener('abort', () => resolve(), { once: true });
			work.then(resolve, reject);
		}).then(() => followed.get(work)!.next);
		followed.set(work, { done });
		return done;
	}

	/** Move the wait for `replaced` to what is in flight now, not to a load that starts later. */
	function handOver(entry: Entry, replaced: Promise<void>): void {
		const next = (entry.wanted = waitingOn(entry));
		const wait = followed.get(replaced);
		if (wait && next) wait.next = follow(entry, next, entry.startup?.pending);
	}

	// Only announce an initial restore once callers can join its installed flight.
	function restoreStarted(entry: Entry): void {
		if (reportData) reportData('restore_started');
		if (process.env.NODE_ENV !== 'production') trace.restore(store, entry, 'started');
	}

	function restore(entry: Entry, fetch = true): Promise<void> {
		const starting = typeof entry.storage === 'string';
		const attempt = entry.attempt;
		const disk = restoreValue(entry);
		const done = disk.then(() => {
			if (retired || entry.inflight !== flight) return;
			entry.storage = 'checked';
			const waited = pinned(entry);
			const dropped = unwanted(entry);
			fly(entry, null);
			commitReached([entry]);
			if (retired || entry.attempt !== attempt) return;
			if (fetch && !entry.hasBase && !dropped) {
				const loading = load(entry);
				// A caller that waited on the restore waits on the load it led to.
				return waited ? follow(entry, loading) : loading;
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

	/** Whether the request failed and storage, which the read no longer waits for, is still opening. */
	const fallingBack = ({ read, startup }: Entry) =>
		!!startup?.live && read.restore !== 'concurrent';

	/** Read storage beside a live request, or after one that failed. First readers wait for both. */
	function startStorage(entry: Entry, live: boolean): void {
		const disk = restoreValue(entry);
		let wake!: () => void;
		const promise = new Promise<void>((resolve) => (wake = resolve));
		const startup: Startup = { promise, wake, pending: true, live, restored: false };
		entry.startup = startup;
		const restored = () => {
			if (retired || entries.get(entry.key) !== entry) return;
			startup.restored = true;
			finishStartup(entry, startup);
			idle(entry);
		};
		void disk.then(restored, restored);
	}

	/** Wake first readers as soon as a confirmed value is available, or both startup paths have settled. */
	function finishStartup(entry: Entry, startup: Startup, rejectedBase?: Entry): void {
		if (entry.startup !== startup) return;
		const usable = entry.hasBase && hostDateNow() - entry.fetchedAt < entry.read.expire;
		const wake = startup.pending && (usable || (startup.live && startup.restored));
		if (wake) startup.pending = false;
		if (startup.live && !startup.pending) {
			entry.storage = 'checked';
			entry.startup = null;
		}
		commitReached([entry], rejectedBase);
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

	/** A reply with the changes since its request, or nothing if a record it selects alone is gone. */
	function catchUp(
		entry: Entry,
		value: unknown,
		selected: EntitySelection[],
		startedSeq: number,
	): unknown {
		const replace = new Map<unknown, unknown>();
		for (const { entity, source } of selected) {
			const now = (row: unknown) => {
				const id = entity.id(row);
				const key = recordKey(entity, id);
				const changed = entry.busy!.missed.get(key);
				if (changed !== undefined) return changed;
				const gone = !records.get(entity.name)?.has(id) && removed.get(key);
				return gone && gone.seq > startedSeq ? null : row;
			};
			const next = Array.isArray(source)
				? source.map(now).filter((row) => row !== null)
				: now(source);
			if (next === null) return;
			replace.set(source, next);
		}
		return rewrite(value, replace);
	}

	function load(
		entry: Entry,
		refresh = false,
		after?: number,
		previous?: ReturnType<typeof pendingRefresh>,
		keepAfterFailure = true,
	): Promise<void> {
		if (entry.inflight && !refresh && !restoringCache(entry)) {
			const joined = entry.inflight;
			if (process.env.NODE_ENV !== 'production') trace.activity(store, 'join', entry);
			return activeLoad(entry, joined);
		}
		// A new request need not wait for storage either.
		if (fallingBack(entry)) detach(entry);
		if (entry.startup?.pending) {
			const joined = entry.startup.promise;
			if (process.env.NODE_ENV !== 'production') trace.activity(store, 'join', entry);
			return joined;
		}
		const starting = needsStorage(entry);
		if (starting || typeof entry.storage === 'object') {
			if (!refresh && entry.read.restore !== 'concurrent') return restore(entry);
			startStorage(entry, false);
		}
		const startup = entry.startup;
		const first = !entry.hasBase;
		const startedSeq = ++sequence;
		// A replica's value ages from when its owner sent the request, however long the tab waited
		// for the owner first, but never from before the tab asked, as for a read it joined or a
		// receipt the owner looked up for another tab. Tabs order copies by the request's own start.
		const startedAt = hostDateNow();
		const attempt = (entry.attempt = startedSeq);
		entry.reloadAfter = Number.isFinite(after) ? after : undefined;
		const abort = (entry.abort = new AbortController());
		if (entry.busy) Object.assign(entry.busy, { late: false, missed: new Map() });
		const input = wireInput(entry);
		const key =
			streamedRequests?.size && isView(entry.read) ? entryKey(entry.read.name, input) : entry.key;
		// Do not join another tab's request from before this chunk.
		if (streamedRequests?.has(key) || streamedContracts?.has(entry.read.name))
			requestTimes.set(abort.signal, Infinity);
		else if (after !== undefined) requestTimes.set(abort.signal, after);
		else if (forwarded) {
			// An older reply can be empty, and so not name the entities the held value did.
			const changed = Math.max(0, ...[entry.key, ...entry.tags, ...namesOf(entry)].map(changedAt));
			if (changed || entry.read.entities) invalidatedReads.set(abort.signal, changed);
		}
		const { read } = entry;
		const heldDate = latestDate;
		const current = () => !retired && entry.attempt === attempt;
		let requestedAt: number | undefined;
		let joinedAt: number | undefined;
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
		const work = request({ kind: 'read', name: read.name, input }, abort.signal, preview)
			.then((reply) => {
				const { ok } = reply;
				if (process.env.NODE_ENV !== 'production') {
					accepted = ok;
					trace.readOutcome(store, read.name, abort.signal, reply, undefined, ok);
				}
				if (!ok) throw new DataError(reply.code, reply.data, reply.issues);
				requestedAt = requestTimes.get(reply);
				joinedAt = invalidatedReads.get(reply);
				// Only a request this read joined can be older than what the tab held.
				if (read.entities && requestedAt! < heldDate && !invalidatedReads.has(reply))
					dateBefore(requestedAt!, startedSeq);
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
					let selected: EntitySelection[] | undefined;
					let before: EntitySelection[] | undefined;
					let late = entry.busy?.late;
					try {
						selected = selections(read, value);
						if (!current()) return;
						const changed = read.entities && selectionChanges.get(done);
						if (
							(changed &&
								(!selected.length || selected.some(({ entity }) => changed.has(entity.name)))) ||
							selected.some(({ entity: { name } }) => {
								const mark = invalidations?.get(name);
								return (mark && changedSince(mark, startedSeq)) || joinedAt! <= changedAt(name);
							})
						) {
							// A joined request may lack more than the changes heard since.
							late = joinedAt === undefined && overdue(entry);
							if (!late) return recheckLoad();
						}
						if (!isView(read)) {
							if (late) {
								value = catchUp(entry, value, selected, startedSeq);
								if (value === undefined) return recheckLoad();
								selected = selections(read, value);
							}
							before = selectBase();
							if (!current()) return;
						}
					} catch (error) {
						// No records changed. Finish the failed read before rejecting its callers.
						if (process.env.NODE_ENV !== 'production')
							trace.readOutcome(store, read.name, abort.signal, undefined, error, accepted);
						if (current()) {
							// A failed first selection provides no evidence the edit was unrelated.
							if (!selected && first && selectionChanges.has(done)) return recheckLoad();
							entry.error = error === undefined ? new Error('Entity selection failed') : error;
							// A rejected base cannot be selected again for a fallback or projection.
							finish(selected ? entry : undefined);
						}
						throw error;
					}
					if (refresh && requestedAt !== undefined) entry.refresh!.requestedAt = requestedAt;
					if (requestedAt === undefined) entry.localOrder = { seq: startedSeq, publishedAt: 0 };
					const kept = adopt(
						entry,
						value,
						startedSeq,
						age,
						undefined,
						undefined,
						selected,
						undefined,
						requestedAt ?? 'load',
						undefined,
						before,
					);
					// A reader told of a shared row can bring in a change, replace this load or close the read.
					late ||= entry.busy?.late;
					if (late) entry.stale = true;
					if (process.env.NODE_ENV !== 'production')
						trace.apply(store, entry, 'load', abort.signal);
					if (!current()) return;
					// A write or a feed may have installed an older record while this request
					// ran. If the shared table disagrees, only a later load can settle the refresh.
					if (refresh && kept && !late) {
						// This also checks any missing rows; the view need not schedule another load.
						if (entry.span) entry.span.reloaded = true;
						if (pendingRefresh(entry)!.fallback?.seq !== attempt)
							return void invalidateEntry(entry);
						// A shared row can make the adopted value match the disputed frame.
						// Keep the conflict for the stream's bounded recheck.
						entry.stale = true;
					}
					entry.requestedAt = requestedAt;
					if (streamedRequests && (streamedRequests.get(key) ?? Infinity) < startedSeq)
						streamedRequests.delete(key);
					entry.invalidatedAt = 0;
					entry.reloadAfter = undefined;
					if (late) {
						// The view need not schedule another load for rows it lacks.
						if (entry.span) entry.span.reloaded = true;
						rest(entry);
					} else entry.busy = undefined;
					save(entry);
					finish();
					// Views recheck omitted rows when evaluated. Server-ordered reads do not.
					if (!late && !refresh && !entry.span && entry.stale && current() && hasDemand(entry))
						void load(entry, false, Infinity);
				},
				(error) => {
					settled = true;
					if (process.env.NODE_ENV !== 'production')
						trace.readOutcome(store, read.name, abort.signal, undefined, error, accepted);
					if (!current()) return;
					entry.preview = null;
					// A failed first reply cannot establish that a deferred feed edit is unrelated.
					if (first && selectionChanges.has(done) && !overdue(entry)) return recheckLoad();
					entry.error = error;
					if (entry.busy?.late) rest(entry);
					else entry.busy = undefined;
					// A prefetch ends with its request, as storage may never open. Readers wait for it.
					const fallback = needsStorage(entry, 'interrupted');
					if (fallback) startStorage(entry, true);
					finish();
					if (fallback) restoreStarted(entry);
				},
			);
		const done = refresh ? waitForRefresh(entry, work, previous, abort.signal) : work;
		function recheckLoad(): Promise<void> | undefined {
			const pinned = entry.wanted === done;
			// The live request already passed over storage, so its replacement need not wait for it.
			if (entry.storage === 'unchecked') entry.storage = 'checked';
			invalidateEntry(entry, Infinity);
			if (pinned && !retired && entries.get(entry.key) === entry)
				return (entry.wanted = load(entry, false, Infinity));
		}
		function selectBase(): EntitySelection[] {
			const { base } = entry;
			const before = baseSelection(entry);
			if (!current()) {
				// The selector may have started the replacement itself.
				const replacement = pendingRefresh(entry);
				if (replacement && entry.hasBase && Object.is(base, entry.base)) {
					replacement.base = base;
					replacement.before = before;
				}
			}
			return before;
		}
		function finish(rejectedBase?: Entry): void {
			if (!current()) return;
			if (refresh) {
				const pending = pendingRefresh(entry)!;
				// A recheck already has a confirmed reply. Only select the cached
				// rows for a fallback that can actually replace them.
				let fallback =
					!rejectedBase && entry.baseSeq !== attempt && !pending.order.recheck
						? pending.fallback
						: undefined;
				// A buffered frame uses the attempt as a dispute marker until
				// failure. A reused refresh can start after its adopted base.
				if (pending.before && fallback?.seq === attempt) fallback.seq = pending.order.start;
				if (fallback && entry.baseSeq > fallback.seq) fallback = undefined;
				let before: EntitySelection[] | undefined;
				if (fallback && entry.hasBase) {
					try {
						before = selectBase();
					} catch {
						rejectedBase = entry;
						fallback = undefined;
					}
					if (!current()) return;
				}
				// Only an adopted reply can supersede a feed that is still validating.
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
					// A delayed write can order the replacement request but not a
					// peer value sent before the refresh. Only success dates the result.
					if (!keepAfterFailure) entry.reloadAfter = undefined;
					entry.failedRefresh = pending.order;
					entry.refresh = pending.confirmed;
					if (pending.order.recheck) pending.confirmed!.failedRecheck = pending.order;
					if (fallback) {
						const { error } = entry;
						if (fallback.edited && entry.retained)
							for (const [key, seq] of fallback.edited) {
								const row = entry.retained.get(key);
								if (row && row.seq <= seq) entry.retained.delete(key);
							}
						adopt(
							entry,
							fallback.value,
							// Without a whole replacement, only the edited rows are newer.
							fallback.receivedAt === undefined ? 'edit' : fallback.seq,
							0,
							undefined,
							undefined,
							fallback.selected,
							undefined,
							fallback.newer,
							fallback.newer,
							before,
							fallback.receivedAt,
							undefined,
							fallback.feedAt,
						);
						dateFeed(entry, fallback.feedAt);
						const frame = pending.order.fallbackFrame;
						if (frame) frame.baseSeq = entry.baseSeq;
						entry.stale = true;
						entry.error = error;
						if (process.env.NODE_ENV !== 'production') {
							trace.apply(store, entry, 'feed', fallback);
							if (!current()) return;
						}
						save(entry);
					}
				}
			}
			fly(entry, null);
			if (!first || !entry.busy?.late)
				for (const { status, undecided } of operations)
					if (status === 'confirmed') undecided.delete(entry);
			entry.abort = null;
			if (startup?.pending && entry.wanted === done) handOver(entry, done);
			if (startup) {
				startup.live = true;
				finishStartup(entry, startup, rejectedBase);
			} else commitReached([entry], rejectedBase);
			idle(entry);
		}
		fly(entry, done);
		// A synchronous observer can join or replace the load. Install its
		// promise first so we never overwrite that replacement on return.
		if (process.env.NODE_ENV !== 'production') trace.activity(store, 'load', entry);
		if (starting) restoreStarted(entry);
		if (reportData) reportData('load_started');
		// A prefetch must pin the replacement a load observer just installed.
		const active = activeLoad(entry, done);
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
			stopRestore.get(entry.storage)!();
			const retry =
				!entry.hasBase &&
				((entry.startup && !fallingBack(entry)) ||
					restoringCache(entry) ||
					(entry.paused && !hasDemand(entry) && !pinned(entry)));
			entry.storage = retry ? 'unchecked' : entry.hasBase ? 'checked' : 'interrupted';
		}
		stopStartup(entry);
		const abort = entry.abort;
		entry.abort = null;
		// A pause still accepts the shared result.
		if (!pause) entry.reloadAfter = undefined;
		entry.preview = null;
		fly(entry, null);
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

	/** Whether a load that a change just overtook may finish: after 20 that started over, or 2 seconds. */
	function overdue(entry: Entry): boolean {
		const busy = (entry.busy ??= { since: hostNow(), restarts: 0, late: false, missed: new Map() });
		return (busy.late ||= ++busy.restarts > 20 || hostNow() - busy.since >= 2000);
	}

	/** Reads that lack a feed's changes and load again once it pauses, or at `until`. */
	const resting = new Map<Entry, { until: number; timer: ReturnType<typeof setHostTimeout> }>();

	/** Load again when the feed has been quiet for 250 ms, and after a second at the latest. */
	function rest(entry: Entry, until = hostNow() + 1000): void {
		entry.stale = true;
		entry.invalidatedAt = hostDateNow() + 1;
		clearHostTimeout(resting.get(entry)?.timer);
		const again = () => {
			resting.delete(entry);
			if (entry.stale && entries.get(entry.key) === entry && hasDemand(entry))
				void load(entry, false, Infinity);
			else entry.busy = undefined;
		};
		resting.set(entry, { until, timer: setHostTimeout(again, Math.min(250, until - hostNow())) });
	}

	/** Discard any load in flight, since it may predate the change, and reload if it is wanted. */
	function invalidateEntry(
		entry: Entry,
		after?: number,
		trigger?: object,
		through?: number,
		refresh = false,
	): Promise<void> | undefined {
		if (process.env.NODE_ENV !== 'production') trace.invalidated(store, entry, refresh, trigger);
		const previous = pendingRefresh(entry);
		if (previous) refresh = true;
		if (refresh) {
			// Feeds report which refreshes preceded the event. For a write, port
			// order ensures a dispatched refresh displaces older reads for this key
			// before the replacement reaches the owner. An unsent one cannot.
			if (
				!previous ||
				!entry.abort ||
				entry.read.entities ||
				(through === undefined ? previous.order.id === Infinity : previous.order.id > through)
			)
				after = undefined;
		} else if (after !== undefined) {
			const pending = entry.reloadAfter;
			const fetching = hasDemand(entry);
			// Entity edits can leave the original request date intact. A local change
			// has no owner date, so a fetching reader needs its own request.
			// A first load has no value to date. It can share unless a local
			// change reached the read or its tags before the entry was opened.
			const join = entry.hasBase
				? entry.requestedAt !== undefined &&
					(pending !== undefined || (!entry.inflight && !entry.stale))
				: entry.abort &&
					(pending !== undefined || !entry.stale) &&
					!entry.peerSince &&
					!invalidatedReads.has(entry.abort.signal);
			// A prefetch that waits on a publication has no request of its own yet.
			const publishing = !entry.abort && pinned(entry);
			if (entry.read.entities || (fetching && !join) || publishing) {
				after = Infinity;
			} else {
				// A paused reader can still take a peer value. Keep the local time
				// limit across owner events instead of dating it by their delivery.
				if (pending === undefined && !fetching) {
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
		if (feedAborts && (entry.abort ? overdue(entry) : resting.has(entry))) return;
		if (!refresh && restoringCache(entry)) {
			// A paused lookup can finish, but a receiver opened before this change cannot.
			if (streamTags) (streamed ??= new WeakMap()).set(entry, ++sequence);
			return;
		}
		const waited = pinned(entry) && entry.wanted;
		const abort = detach(entry, refresh);
		// Without a value there is nothing to save again, but a copy whose restore this
		// interrupts is out of date. Only an invalidation records that by the read's tags.
		if (typeof entry.storage !== 'object') {
			if (entry.hasBase) persisted?.mark(entry.key);
			else if (entry.read.persist && !needsStorage(entry))
				persisted?.invalidated([readMark(entry.key)]);
		}
		let next: Promise<void> | undefined;
		// The last subscriber can leave as the replacement notifies it.
		if (waited) entry.wanted = NEVER;
		try {
			if (refresh) {
				next = load(entry, true, after, previous, through !== undefined);
			} else if (waited || hasDemand(entry)) {
				void load(entry, false, after);
			} else {
				entry.busy = undefined;
				// A paused reader can take a peer's reload started before this tab heard the change.
				entry.reloadAfter = Number.isFinite(after) ? after : undefined;
				restoreCached(entry);
				touch(entry);
				idle(entry);
			}
		} finally {
			// A subscriber can throw once the replacement is installed.
			if (process.env.NODE_ENV !== 'production' && abort) {
				// Keep the refresh's wait chain if a subscriber already published
				// during load. Only follow work replaced by the cancellation callback.
				const joined = entry.inflight;
				trace.cancel(store, entry, abort.signal);
				if (next && entry.inflight !== joined) next = follow(entry, next);
			}
			// The prior transport might never acknowledge the abort.
			previous?.replace(next ?? waitingOn(entry) ?? undefined);
			if (waited) handOver(entry, waited);
			if (abort) {
				if (feedAborts) feedAborts.push(abort);
				else abort.abort();
			}
		}
		return next;
	}

	function changedSince(mark: Invalidation, attempt: number): boolean {
		return mark.seq > attempt && !mark.skip?.has(attempt);
	}

	/**
	 * Record a change this store heard about itself, so a load can tell whether a
	 * request another tab started, or an entity its reply names, predates it.
	 * Loads of `deferred` reads already check this change.
	 */
	function markInvalidated(tags: readonly string[], deferred?: Set<Entry>): void {
		if (!tags.length || (!forwarded && !inflight.size)) return;
		const seq = ++sequence;
		const mark: Invalidation = {
			seq,
			at: undefined,
			local: hostDateNow(),
			until: forwarded ? Infinity : seq,
		};
		invalidations ??= new Map();
		for (const tag of tags) {
			let next = mark;
			if (deferred) {
				const earlier = invalidations.get(tag);
				next = { ...mark, skip: new Set() };
				// An earlier change to this tag still needs its own check.
				for (const { attempt } of deferred)
					if (!earlier || !changedSince(earlier, attempt)) next.skip!.add(attempt);
			}
			invalidations.delete(tag);
			invalidations.set(tag, next);
		}
		trimInvalidations();
		onInvalidate?.(seq);
	}

	function invalidate(
		tags: readonly string[],
		after?: number,
		through?: number,
		deferred?: Set<Entry>,
	): void {
		assertLive();
		if (process.env.NODE_ENV !== 'production') {
			const s = inspection(store);
			s?.emit({ ...s.links(tags), type: 'invalidate', tags });
		}
		persisted?.invalidated(tags, after);
		invalidateSeeds(tags);
		// A publication may select a type its cached value did not. A dated change
		// comes from a feed frame, which may predate the publication.
		if (after === undefined) {
			for (const entry of inflight) {
				const work = entry.inflight;
				if (!work || !entry.read.entities || entry.abort || work === entry.storage) continue;
				let missed = selectionChanges.get(work);
				if (!missed) selectionChanges.set(work, (missed = new Set()));
				for (const tag of tags) missed.add(tag);
			}
		}
		for (const entry of entries.values()) {
			if (!deferred?.has(entry) && affects(entry, tags)) {
				invalidateEntry(entry, after, tags, through);
			}
		}
	}

	function affects(entry: Entry, tags: Iterable<string>): boolean {
		for (const tag of tags) if (entry.tags.includes(tag) || entry.names.has(tag)) return true;
		return false;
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
						entries.set(key, created);
					}
					clearHostTimeout(created.keepTimer);
					created.keepTimer = undefined;
					if (options?.fetch === false) return subscribePaused(created, notify);
					// Age reloads a value only for the first fetching observer of a value already served.
					const aged = !hasDemand(created) && created.served && isStale(created);
					created.subscribers.add(notify);
					if (process.env.NODE_ENV !== 'production') trace.activity(store, 'subscribe', created);
					created.served = true;
					if (!created.hasBase || created.stale || aged) void load(created);
					return () => {
						if (!created.subscribers.delete(notify)) return;
						if (process.env.NODE_ENV !== 'production')
							trace.activity(store, 'unsubscribe', created);
						if (retired) return;
						if ((created.abort || created.startup?.pending) && unwanted(created)) {
							// A restored value still owes the live read this cancels.
							if (created.startup && created.hasBase && created.baseSeq === 0) created.stale = true;
							created.busy = undefined;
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
					return invalidateEntry(current, undefined, undefined, undefined, true)!;
				},
			},
			tags: tagsFor(read.tags, input),
			base: undefined,
			hasBase: false,
			lacks: undefined,
			names: new Set(),
			fetchedAt: 0,
			requestedAt: undefined,
			localOrder: undefined,
			invalidatedAt: 0,
			reloadAfter: undefined,
			peerSince: 0,
			feedAt: undefined,
			restoredAt: undefined,
			baseSeq: 0,
			forgetSeq: 0,
			busy: undefined,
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
			reader: null,
			snapshot: null,
			span: null,
			storage: 'unchecked',
			startup: null,
			projected: null,
			retained: null,
			lastEdit: undefined,
			related: EMPTY as string[],
			rollback: EMPTY as string[],
		};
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

	/** Whether `operation` was sent before `later`, a write to the same record. */
	function precedes(operation: Operation, later: Operation): boolean {
		const { effect } = operation.write;
		if (
			operation.entityId !== later.entityId ||
			!effect ||
			effect.entity.name !== later.write.effect?.entity.name
		)
			return false;
		// Only their places order writes from before a restart.
		return operation.place < 0 || later.place < 0
			? operation.place < later.place
			: !!operation.out && operation.madeSeq < later.madeSeq;
	}

	function pass(operation: Operation, later: Operation): void {
		operation.passedBy = later;
		const { id, raw, status, write } = operation;
		// A restart must not bring the edit back. A list saved without a new record needs its draft.
		if (status !== 'confirmed' && durable.has(write) && write.effect!.kind !== 'create')
			void persisted!.journal({ id, name: write.name, raw, passed: true });
	}

	/** The write's answer is lost. */
	function lose(operation: Operation): void {
		operation.status = 'uncertain';
		if (operation.passedBy) touchEdit(operation);
	}

	/** A confirmed write refreshes the reads it returned and marks the rest it affects stale. */
	function confirm(operation: Operation, reply?: DataReply & { ok: true }, output?: unknown): void {
		const { write } = operation;
		if (write.effect?.kind === 'create' && write.serverId) {
			if (output === undefined) {
				operation.gate?.reject(new DependencyError());
			} else {
				assignId(operation, write.serverId(output));
			}
		}
		// It had its answer, so the other write didn't pass it.
		if (operation.status === 'pending') operation.passedBy = undefined;
		operation.status = 'confirmed';
		operation.settledSeq = ++sequence;
		if (process.env.NODE_ENV !== 'production') trace.settle(store, operation, true, output);
		operation.gate?.resolve();
		// A removal also ends what was confirmed before it, such as the record's create.
		const removal = write.effect?.kind === 'remove';
		for (const other of operations)
			if (
				(removal || other.status !== 'confirmed') &&
				!other.passedBy &&
				precedes(other, operation)
			)
				pass(other, operation);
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
		const newer = (entry: Entry) => predatesRead(operation, entry);
		const held = effect && records.get(effect.entity.name)?.get(operation.entityId);
		// A bundled list can replace the row's origin, but retains the last write's dispatch.
		const after = held?.change?.after;
		const conflict =
			effect &&
			(operation.passedBy !== undefined ||
				(after !== undefined && operation.after !== undefined && operation.after < after) ||
				(held && predatesValue(operation, held.localOrder, held.origin)) ||
				hasNewerCopy(effect.entity, operation.entityId, record, newer));
		// Somebody else changed the row while the write was out. Only the server knows which came
		// last, so show the reply, then have every view of the row check once no edit is waiting.
		// A feed's rows can have more fields than the reply, which can lack one that the write cleared.
		const told = { ...(operation.input as object), ...(record as object | null) };
		const changed = !conflict && held && record !== null && held.seq > operation.madeSeq;
		// A row that has all of the reply stays: what it has on top may be the newer change.
		const ahead =
			changed &&
			hasAll(held.value, told) &&
			// The write may have cleared a field that the reply lacks and a known copy has.
			!Object.keys(held.value as object).some(
				(key) => !(key in told) && held.copies.some((copy: any) => copy[key] !== undefined),
			);
		const doubt =
			changed &&
			!ahead &&
			!sameWireValue(held.value, record) &&
			!hasCopy(held.copies, held.value, told);
		const echo = effect && echoes.get(recordKey(effect.entity, operation.entityId));
		if (echo) {
			echo.until = hostNow() + 5000;
			operation.replied = record;
		}
		// The server handled the write before the record was deleted, unless that created it again.
		const gone =
			effect &&
			!held &&
			removedAt(recordKey(effect.entity, operation.entityId)) > operation.madeSeq;
		if (conflict) {
			operation.overtaken = true;
		} else if (effect?.kind === 'remove') {
			deleteRecord(effect.entity, operation.entityId, reload);
			local = true;
		} else if (effect && record !== null && !gone) {
			const created = effect.kind === 'create';
			const row = ahead ? held!.value : record;
			putRecord(effect.entity, row, operation.settledSeq, null, reload, created, operation);
			const stored = records.get(effect.entity.name)!.get(operation.entityId)!;
			if (ahead) stored.copies = withCopy(held!.copies, record);
			local = true;
		}
		// A bundled refresh can abort a read whose listener opens another seed.
		const own = tagsFor(write.invalidates, operation.input);
		if (seeds.size > 0) {
			for (const tag of own) conflictSeed(tag);
			if (effect) conflictSeed(effect.entity.name, local && effect.kind === 'remove');
		}
		// A list in the reply to a write sent before that change arrived can lack it.
		if (doubt) {
			const { name } = effect!.entity;
			touched.set(name, Math.max(touched.get(name) ?? 0, held!.seq));
		}
		const refreshed = new Set<Entry>();
		const pending: Promise<() => Entry | undefined>[] = [];
		const waits = new Map<Entry, { next?: Promise<void> }>();
		const confirmedAt = reply && requestTimes.get(reply);
		for (const item of reply?.refreshed ?? []) {
			const entry = wireEntry(entryKey(item.name, item.input));
			if (!entry) continue;
			// Another request, invalidation or write reply overtook this write. The server
			// gives no ordering between them, so reload rather than publishing an older value.
			// Another tab may have sent its write before this refresh but announced it during the load.
			const overtaken =
				attemptOf(entry) > operation.madeSeq ||
				newer(entry) ||
				(entry.refresh && Math.max(entry.refresh.finish, entry.refresh.start) > operation.madeSeq);
			if (
				// A write may have read this value before refresh() was called in another tab.
				// Let the refresh follow a new load instead of aborting it to validate the reply.
				conflict ||
				pendingRefresh(entry) ||
				(overtaken &&
					(entry.baseSeq <= operation.madeSeq || entry.stale || entry.inflight || entry.span))
			) {
				reload.add(entry);
				continue;
			}
			refreshed.add(entry);
			// The refreshed value supersedes any load that preceded this write.
			const wait = !overtaken && pinned(entry) && followed.get(entry.wanted!);
			if (wait) waits.set(entry, wait);
			const attempt = overtaken ? attemptOf(entry) : supersede(entry);
			// The server read this list later than any change an earlier write left in doubt.
			if (!overtaken && entry.span) entry.span.omitted = false;
			const startedSeq = ++sequence;
			const current = () => {
				if (retired || entries.get(entry.key) !== entry) return false;
				if (attemptOf(entry) === attempt) return true;
				// A partial feed edit can supersede the refresh while its schema validates.
				// The edit cannot account for the rest of the reply; a later full load can.
				// A stale read needs one too, unless a newer attempt replaced the load this reply aborted.
				if (
					!entry.inflight &&
					(!entry.stale || entry.attempt <= attempt) &&
					entry.baseSeq < startedSeq
				)
					invalidateEntry(entry, undefined, reload);
				return false;
			};
			pending.push(
				Promise.resolve()
					.then(() => (ownerValidated(reply) ? item.value : parse(entry.read.output, item.value)))
					.then(
						(value) => () => {
							if (!current()) return undefined;
							let selected: EntitySelection[] | undefined;
							if (!entry.names.size && !isView(entry.read)) {
								// An empty list may name no entity, so `current` misses a feed's removal of a row.
								selected = selections(entry.read, value);
								if (selectionKeys(selected).some((key) => removedAt(key) > operation.madeSeq))
									return void invalidateEntry(entry, undefined, reload);
							}
							if (overtaken) {
								// The feed can echo this write before its reply arrives.
								if (!sameWireValue(entry.base, value)) invalidateEntry(entry, undefined, reload);
								else operation.undecided.delete(entry);
								return entry;
							}
							// As old as the write that carried it, whose own edit the server had applied.
							const edited = effect && recordKey(effect.entity, operation.entityId);
							const older = (change: Change, key: string) =>
								operation.madeSeq < change.seq &&
								change.seq !== operation.settledSeq &&
								(key !== edited || change === removed.get(key));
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
								undefined,
								undefined,
								undefined,
								operation,
							);
							// Order shared copies by confirmation, not the end of local validation.
							entry.requestedAt = confirmedAt;
							if (process.env.NODE_ENV !== 'production') trace.apply(store, entry, 'write', reload);
							save(entry);
							// A write whose own tags reach the read may have changed those records too.
							if (kept && affects(entry, own)) {
								if (entry.span) entry.span.omitted = true;
								else invalidateEntry(entry, undefined, reload);
							}
							return entry;
						},
						() => () => {
							if (current()) invalidateEntry(entry, undefined, reload);
							return undefined;
						},
					),
			);
		}
		if (doubt) {
			const { entity } = effect!;
			const id = operation.entityId;
			records.get(entity.name)!.get(id)!.replaced = held!.value;
			for (const entry of viewEntries(entity.name))
				if (!reload.has(entry) && covers(entry, id, held!.value)) entry.span!.omitted = true;
			for (const entry of selectors(recordKey(entity, id), joining))
				if (!reload.has(entry)) entry.span!.omitted = true;
		}
		// One reply is one server transaction: adopt every value, then notify.
		if (pending.length > 0) {
			const since = sequence;
			const done = Promise.all(pending).then((commits) => {
				const adopted = commits.map((adopt) => adopt());
				commitReached(adopted.filter((entry): entry is Entry => entry !== undefined));
			});
			// A prefetch whose load the reply replaced waits for this value, or loads again without it.
			for (const [entry, wait] of waits) {
				const settle = (): Promise<void> | undefined => {
					if (entries.get(entry.key) !== entry || entry.forgetSeq > since) return;
					if (entry.hasBase && !entry.stale) return;
					// A fenced store loads nothing, so look again once it is lifted.
					return fenced ? fenced.lifted.then(settle) : prefetch(entry.read, entry.input);
				};
				wait.next = done.then(settle);
			}
		}
		const tags = writeTags(write, own);
		// Saved values no entry holds now are marked too, for the session that restores them.
		persisted?.invalidated(tags, confirmedAt);
		applied?.(tags, reply);
		let late = false;
		for (const entry of entries.values()) {
			if (refreshed.has(entry)) continue;
			const names = namesOf(entry);
			// A first load may predate the write. While a view's runs, its definition says which entities
			// it shows. Any other read that selects some has no value yet to say which ones.
			const unknown =
				!entry.hasBase &&
				entry.read.entities &&
				!(entry.abort && isView(entry.read)) &&
				tags.length > 0;
			if (
				unknown ||
				affects(entry, viewTags(entry, own, tags, local)) ||
				(!entry.names.size && tags.some((tag) => names.has(tag)))
			)
				reload.add(entry);
			else if (entry.inflight && entry.read.entities && !names.size) late = true;
		}
		// A load whose read names no entity yet may predate the write. Check it by what its reply names.
		if (late && tags.length > 0) markInvalidated(tags);
		// A read that missed the write keeps showing the edit until its reload lands.
		for (const entry of operation.undecided.keys())
			if (!(reload.has(entry) ? hasDemand(entry) : refreshed.has(entry)))
				operation.undecided.delete(entry);
		// Writes can't hold a first load up for longer than a feed can.
		for (const entry of reload)
			if (!entry.hasBase && entry.abort && overdue(entry)) {
				reload.delete(entry);
				if (operation.write.effect) (entry.lacks ??= []).push(operation);
			}
		reloadAll(reload, confirmedAt);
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
		void receipt(operation.id)
			.then(
				({ applied, value }) => {
					// Peers that stayed connected need the receipt's decision too.
					if (!retired) store.settle(operation.id, applied, value);
				},
				() => {},
			)
			.catch(reportPendingError);
	}

	// A synchronous replacement can finish its receipt scan before an abandoned
	// write's rejection or a peer's input validation reaches this store.
	function missedReceipt(operation: Operation): void {
		if (!writeScope?.().aborted && durable.has(operation.write)) settleByReceipt(operation);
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
			const { id, name, raw, order, passed } = item;
			const write = journal.writes.find((each) => each.name === name);
			if (write) {
				try {
					// A shared owner validated the input of each write it gave one.
					const input =
						ownerValidated(journaled) && 'input' in item
							? item.input
							: await parse(write.input, raw);
					const operation = operationFor(id, write, input, raw, 'uncertain');
					if (passed) operation.passedBy = PASSED;
					recovered.push(operation);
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
			recovered.forEach((operation, i) => (operation.place = i - recovered.length));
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
		const held = effect && records.get(effect.entity.name)?.get(entityId);
		// While another write to the record is open, this can be a change its reply has to check.
		const open = (other: Operation) =>
			other.status !== 'confirmed' &&
			other.entityId === entityId &&
			other.write.effect?.entity.name === effect!.entity.name;
		if (held && !operations.some(open)) held.copies = withCopy(held.copies, held.value);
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
			place: 0,
			sentAt: undefined,
			settledSeq: 0,
			undecided: new Map(),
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

	// Only cancel before dispatch. Once the wait ends, the owner may have seen the write.
	function whileWaiting<T>(
		result: Promise<T>,
		scope: AbortSignal,
		waiting: Promise<unknown> = result,
	): Promise<T> {
		return new Promise((resolve, reject) => {
			const cancel = () => reject(scope.reason);
			const release = () => scope.removeEventListener('abort', cancel);
			if (scope.aborted) cancel();
			else {
				scope.addEventListener('abort', cancel, { once: true });
				waiting.then(release, release);
			}
			result.then(resolve, reject);
		});
	}

	function send(
		write: Write<any, any>,
		input: unknown,
		raw: unknown,
		scope?: AbortSignal,
	): Promise<any> {
		if (scope?.aborted) return Promise.reject(scope.reason);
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
		operation.place = ++places;
		operations.push(operation);
		touchEdit(operation);
		// A durable write is in the journal before it can reach the server.
		const journaled = durable.has(write)
			? persisted!.journal({ id, name: write.name, raw: operation.raw })
			: null;

		let attempt: AbortSignal | undefined;
		const deliver = () => {
			operation.madeSeq = ++sequence;
			operation.out = true;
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
				undefined,
				scope,
			);
		};
		const dispatch = journaled
			? () =>
					(scope ? whileWaiting(journaled, scope) : journaled).then(deliver, (error) => {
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

		// Cancel the waiting edit, not its place in the queue: later edits must
		// still wait for the create's server ID or refusal.
		const result = previous && scope ? whileWaiting(sent, scope, previous) : sent;
		return result.then(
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
					if (!retired) confirm(operation, reply);
					throw error;
				}
				if (retired) throw new DataRetiredError(id);
				confirm(operation, reply, output);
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
				lose(operation);
				const receipt = operation.peerReceipt;
				if (receipt) settleOperation(operation, receipt.confirmed, receipt.value);
				else if (scope?.aborted) missedReceipt(operation);
				throw new DataUncertainError(id, error);
			},
		);
	}

	/** Each handle's entry, so a reader holding only the handle can wait for its load. */
	const handles = new WeakMap<ReadHandle<unknown>, Entry>();

	function selectedEntries(reads: readonly ReadHandle<unknown>[]) {
		const selected = new Map<string, Entry>();
		for (const handle of reads) {
			const held = handles.get(handle);
			if (!held) throw new TypeError('octane/data: expected a read handle from this store');
			const entry = entries.get(held.key);
			if (entry) selected.set(entry.key, entry);
		}
		return selected;
	}

	/** A confirmed join may be hidden by an edit or still waiting for its first snapshot. */
	function missingJoin(key: string, newer: (entry: Entry) => boolean): boolean {
		for (const holder of selectors(key, joining)) if (newer(holder)) return true;
		for (const group of views.values())
			for (const view of group) {
				const span = view.span!;
				if (!span.asked.has(key) || !newer(view)) continue;
				for (const [, entity, field] of (view.read as View<any, any>).view.joins)
					for (const row of span.rows.values() as Iterable<any>)
						if (row[field] != null && recordKey(entity, row[field]) === key) return true;
			}
		return false;
	}

	/** A plain read can hold a row inside a seeded window without putting it in the table. */
	function missesSelection(
		entry: Entry,
		of: Entity<any>,
		loaded: Set<string>,
		newer: (entry: Entry) => boolean,
	): boolean {
		for (const holder of entries.values()) {
			if (holder.span || !holder.names.has(of.name) || !newer(holder)) continue;
			for (const { entity, source } of selections(holder.read, holder.base)) {
				if (entity.name !== of.name) continue;
				for (const row of Array.isArray(source) ? source : [source]) {
					const id = entity.id(row);
					const current = holder.retained?.get(recordKey(entity, id))?.value ?? row;
					if (!loaded.has(id) && inSpan(entry, current)) return true;
				}
			}
		}
		return false;
	}

	/** Reject a seed that conflicts with a confirmed list or fills a known absence. */
	function seedSelections(entry: Entry, value: unknown, newer: (entry: Entry) => boolean) {
		const rows = selections(entry.read, value);
		const view = isView(entry.read) ? entry.read.view : undefined;
		const chunk = newer === hasBase;
		if (expiredTables?.size)
			for (const { entity } of rows) {
				if (!expiredTables.has(entity.name)) continue;
				if (!collectRecords(entity.name, chunk ? protectedRecord : notStreamed) && chunk) return;
			}
		// An edit retained for an older read would replay over this undated value too.
		let edits: Set<string> | undefined;
		for (const { status, write, entityId } of chunk ? editsOf(entry) : []) {
			const { effect } = write;
			if (status !== 'confirmed' || !effect) continue;
			// Creates also append to lists that don't contain the new ID.
			if (
				effect.kind === 'create' &&
				rows.some(
					({ entity, source }) => entity.name === effect.entity.name && Array.isArray(source),
				)
			)
				return;
			(edits ??= new Set()).add(recordKey(effect.entity, entityId));
		}
		if (!edits && !selecting.size && !removed.size && !streamRemoved?.size && !views.size)
			return rows;
		let overlap: Map<string, unknown> | undefined;
		for (const { entity, source } of rows) {
			const table = records.get(entity.name);
			for (const row of Array.isArray(source) ? source : [source]) {
				const id = entity.id(row);
				const key = recordKey(entity, id);
				if (edits?.has(key)) return;
				const shared = table?.get(id);
				if (shared) {
					// A startup seed opened after the removal is not evidence of a return.
					if (chunk && shared.seq === 0 && streamRemoved?.has(key)) return;
					// A chunk would show the shared row, even if a later list still shows its own.
					if (chunk && selecting.has(key)) (overlap ??= new Map()).set(key, shared.value);
					continue;
				}
				// A live list may have seen the row return. Its copy must still agree below.
				if (
					chunk &&
					streamRemoved?.has(key) &&
					![...selectors(key)].some((holder) => holder.baseSeq > 0 && !holder.stale)
				)
					return;
				// Views omit these rows in adopt. A plain read has no such representation.
				if (
					!view &&
					((chunk && removed.has(key)) ||
						missingJoin(key, newer) ||
						hasNewerCopy(entity, id, row, newer, false))
				)
					return;
				if (!selecting.has(key)) continue;
				const own =
					view && view.of === entity && view.joins.length ? recordOf(row, view.joins) : row;
				(overlap ??= new Map()).set(key, own);
			}
		}
		if (!overlap) return rows;
		// Visit each affected list once even if every row overlaps.
		const holders = new Set<Entry>();
		for (const key of overlap.keys())
			for (const holder of selectors(key)) if (newer(holder)) holders.add(holder);
		for (const holder of holders) {
			for (const { entity, source } of selections(holder.read, holder.base)) {
				const table = chunk ? records.get(entity.name) : undefined;
				for (const row of Array.isArray(source) ? source : [source]) {
					const id = entity.id(row);
					const key = recordKey(entity, id);
					const incoming = overlap.get(key);
					if (incoming === undefined) continue;
					const saved = holder.retained?.get(key);
					const shared = table?.get(id);
					if (shared && shared.seq > holder.baseSeq && shared.seq >= (saved?.seq ?? 0)) continue;
					if (!shared && saved && chunk && !view) continue;
					if (!sameWireValue(incoming, saved?.value ?? row)) return;
				}
			}
		}
		return rows;
	}

	function seedReceiver(reads: readonly ReadHandle<unknown>[]) {
		assertLive();
		const selected = selectedEntries(reads);
		const since = sequence;
		const tags = (streamTags ??= new Map());
		const invalidated = (tag: string) => (tags.get(tag) ?? 0) > since;
		const eligible = (entry: Entry) =>
			!retired &&
			streamTags === tags &&
			entries.get(entry.key) === entry &&
			(!memoryOnly || !entry.read.persist || memoryOnly.size < 512 || memoryOnly.has(entry.key)) &&
			!entry.hasBase &&
			(!entry.inflight || restoringCache(entry)) &&
			entry.error === undefined &&
			entry.attempt <= since &&
			entry.forgetSeq <= since &&
			(streamed?.get(entry) ?? 0) <= since;
		for (const entry of selected.values()) if (!eligible(entry)) selected.delete(entry.key);

		return (chunk: string, seedAge = 0) => {
			if (retired || fenced || tags !== streamTags) return;
			if (!Number.isFinite(seedAge) || seedAge < 0) throw new RangeError('Invalid seed age');
			const received = hostNow();
			const seeds: Array<SeedEntry & { version: string }> = devalue.parse(chunk);
			if (!Array.isArray(seeds)) throw new TypeError('octane/data: expected a read chunk');
			const changed: Entry[] = [];
			const reload = new Set<Entry>();
			try {
				for (const seed of seeds) {
					if (typeof seed?.name !== 'string' || !Number.isFinite(seed.age) || seed.age < 0)
						continue;
					const entry = selected.get(entryKey(seed.name, seed.input));
					if (
						!entry ||
						fenced ||
						!eligible(entry) ||
						seed.version !== entry.read.version ||
						isView(entry.read) !== (seed.span !== undefined)
					)
						continue;
					const parsed = parseSeed(entry, seed, true);
					if (!parsed?.rows) continue;
					const { rows } = parsed;
					const age = seed.age + seedAge + Math.max(0, hostNow() - received);
					// Validation can run application code, including retirement or a new load.
					if (
						!Number.isFinite(age) ||
						age >= entry.read.expire ||
						fenced ||
						!eligible(entry) ||
						entry.tags.some(invalidated) ||
						rows.some(({ entity }) => invalidated(entity.name))
					)
						continue;
					selected.delete(entry.key);
					const stale = entry.stale || seed.stale === true || seedsStale;
					const kept = adopt(
						entry,
						parsed.value,
						0,
						age,
						reload,
						parsed.bounds,
						rows,
						undefined,
						hasBase,
					);
					entry.stale = stale || kept;
					// A chunk has no request date to order it against a saved read.
					if (persisted && entry.read.persist) (memoryOnly ??= new Set()).add(entry.key);
					// The chunk supplied the base. A prefetch must no longer wait on disk.
					if (restoringCache(entry)) {
						entry.storage = 'checked';
						fly(entry, null);
						idle(entry);
					}
					changed.push(entry);
					(streamed ??= new WeakMap()).set(entry, ++sequence);
					// A streamed detail can reuse a live row that still needs saving.
					if (rows.length) rememberStreamed(entry);
					if (forwarded) {
						const requests = (streamedRequests ??= new Map());
						const key = isView(entry.read)
							? entryKey(entry.read.name, wireInput(entry))
							: entry.key;
						// Bound input history. On overflow, load this contract independently.
						if (requests.size < 512 || requests.has(key)) requests.set(key, sequence);
						else (streamedContracts ??= new Set()).add(entry.read.name);
					}
					if (process.env.NODE_ENV !== 'production') trace.apply(store, entry, 'seed');
				}
			} finally {
				if (!retired && changed.length) {
					commitReached(changed);
					if (!retired) reloadAll(reload);
				}
			}
		};
	}

	function prefetch(read: Read<any, any>, input: unknown): Promise<void> {
		if (retired) return NEVER;
		// A suspended reader waits for the account to be confirmed, then shows what is held.
		if (fenced) return fenced.lifted;
		const entry = entryFor(read, input);
		if (process.env.NODE_ENV !== 'production') trace.activity(store, 'prefetch', entry);
		// A window's reload for the rows it lacks marks it stale only once its microtask runs.
		if (entry.span?.reloaded) entry.stale = true;
		// Load when a first reader would: a value no one has been shown yet, such
		// as a seed a hydrating route prefetches, is not reloaded for its age.
		const current = entry.hasBase && !entry.stale && !(entry.served && isStale(entry));
		if (current) return Promise.resolve();
		entry.wanted = NEVER;
		try {
			return follow(entry, load(entry));
		} finally {
			// A subscriber can throw before `follow` records the load.
			if (entry.wanted === NEVER) entry.wanted = null;
		}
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
		clearHostTimeout(checking);
		echoes.clear();
		records.clear();
		unreported.clear();
		expiredTables = undefined;
		removed.clear();
		streamRemoved = undefined;
		memoryOnly = undefined;
		streamedRequests = undefined;
		streamedContracts = undefined;
		views.clear();
		selecting.clear();
		joining.clear();
		recovering.clear();
		inflight.clear();
		for (const { timer } of resting.values()) clearHostTimeout(timer);
		invalidations = undefined;
		heard.clear();
		reached.clear();
		seeds.clear();
		streamTags = undefined;
		rejectedSeeds = undefined;
		staleSeedTags = undefined;
		seedConflicts = undefined;
		forms.clear();
		for (const entry of entries.values()) {
			entry.reader = null;
			stopStartup(entry);
			if (process.env.NODE_ENV !== 'production' && entry.abort)
				trace.cancel(store, entry, entry.abort.signal);
			entry.abort?.abort();
			clearHostTimeout(entry.keepTimer);
			clearHostTimeout(entry.expireTimer);
			entry.snapshot = null;
			for (const notify of [...entry.subscribers]) notify();
		}
		entries.clear();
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
			// A replica can change connections while validation or an earlier edit is pending.
			const scope = writeScope?.();
			if (scope?.aborted) return Promise.reject(scope.reason);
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
				? (scope ? whileWaiting(parsed, scope) : parsed).then(
						(value) => {
							assertLive();
							return send(write, value, input, scope);
						},
						// Tools can attach or detach while validation is pending.
						process.env.NODE_ENV !== 'production'
							? (error) => {
									if (!retired && !scope?.aborted)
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
				: send(write, parsed, input, scope);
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
			markInvalidated(tags);
			invalidate(tags);
		},
		settle(operationId, confirmed, value) {
			assertLive();
			const operation = operations.find((item) => item.id === operationId);
			if (operation?.status === 'pending') return;
			if (operation?.status === 'uncertain') settleOperation(operation, confirmed, value);
			// Other tabs showing this write settle it too, even if this one has already
			// heard how it ended: the owner that said so can be gone.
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
			const waited = pinned(entry) && entry.wanted;
			const abort = detach(entry);
			const { attempt } = entry;
			// An invalidation can interrupt validation before the new value gets its date.
			entry.peerSince = hostDateNow() + 1;
			// A replacement takes the same shared-record checks as a refresh reply.
			const startedSeq = previous ? attempt : ++sequence;
			const published = (latestPublication = publicationTime());
			const current = () => !retired && entry.attempt === attempt;
			let refused = false;
			let reason: unknown;
			// Readers that ask while it validates join it rather than superseding it with a load.
			const done = Promise.resolve()
				.then(() => parse(read.output, value))
				.then(
					(parsed) => {
						if (!current()) return;
						const selected = selections(entry.read, parsed);
						if (!current()) return;
						const changed = entry.read.entities && selectionChanges.get(done);
						if (changed && selected.some(({ entity }) => changed.has(entity.name)))
							return void invalidateEntry(entry, Infinity);
						entry.localOrder = { seq: startedSeq, ...published };
						const kept = adopt(entry, parsed, startedSeq, 0, undefined, undefined, selected);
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
				// A refused publication cannot satisfy a refresh or prefetch it replaced.
				if (refused && (previous || pinned(entry))) return void invalidateEntry(entry);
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
			if (previous) {
				Object.assign(previous.order, published);
				previous.replace(waitForRefresh(entry, done, previous));
			}
			fly(entry, done);
			if (waited) handOver(entry, waited);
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
				entry.forgetSeq = supersede(entry);
				entry.peerSince = hostDateNow() + 1;
				entry.storage = 'checked';
				forget(entry);
				entry.error = undefined;
				touch(entry);
				idle(entry);
			}
			return persisted ? persisted.forget(key) : Promise.resolve();
		},
		seedReceiver,
		dehydrateReads(reads) {
			assertLive();
			if (fenced) return devalue.stringify([]);
			const now = hostDateNow();
			const chunk = [];
			for (const entry of selectedEntries(reads).values()) {
				const age = now - entry.fetchedAt;
				if (!entry.hasBase || age >= entry.read.expire) continue;
				const { span } = entry;
				if (span) {
					// An old boundary can still contain a removed or replaced record.
					const { of } = (entry.read as View<any, any>).view;
					const { first, last, rows } = span;
					if (
						(first !== null && !sameWireValue(rows.get(of.id(first)), first)) ||
						(last !== null && !sameWireValue(rows.get(of.id(last)), last))
					)
						continue;
				}
				chunk.push({
					name: entry.read.name,
					version: entry.read.version,
					input: entry.input,
					age,
					value: span ? confirmedRows(entry) : project(entry, true),
					span: span ? { start: span.start, first: span.first, last: span.last } : undefined,
					stale: entry.stale,
				});
			}
			return devalue.stringify(chunk);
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
		invalidateSeeds,
		get conflictSeed() {
			return seeds.size > 0 ? conflictSeed : undefined;
		},
		discardSeed,
		namesOf,
		markChanged(tags, names, after, deferred) {
			if (after === undefined) {
				markInvalidated(tags, deferred);
				// The feed has already checked the loads in flight for these.
				if (forwarded) markInvalidated([...names], inflight);
				return;
			}
			for (const name of [...tags, ...names]) {
				// Another feed's later change may have been applied first.
				const at = Math.max(after, heard.get(name) ?? dropped);
				heard.delete(name);
				heard.set(name, at);
				if (heard.size > 512) {
					const [oldest, date] = heard.entries().next().value!;
					heard.delete(oldest);
					dropped = Math.max(dropped, date);
				}
			}
		},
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
		beforeInvalidation(tag, at) {
			const mark = invalidations?.get(tag);
			return !!mark && (mark.at === undefined ? at < mark.local + 1 : at <= mark.at);
		},
		entries,
		inflight,
		holding: (entity, id) => [...selectors(recordKey(entity, id))],
		selectionKeys,
		viewed(entity, id, value, newer, receivedAt) {
			const key = recordKey(entity, id);
			const held = records.get(entity.name)?.get(id);
			// Even when another view needs the record, a displaced join can
			// reject the frame or need its arrival order to keep an empty join.
			let delayed = false;
			for (const entry of selectors(key, recovering)) {
				if (!newer(entry)) continue;
				if (held && !entry.span!.asked.has(key) && precedesFrame(held, entry, receivedAt)) continue;
				if (relatedRecord(entry, entity, id) !== undefined) return 'superseded';
				delayed = true;
			}
			if (held || joining.has(key)) return true;
			// The load of a view may finish without the change, which then has to be in the table.
			for (const { busy, read } of inflight) {
				if (!busy || !isView(read)) continue;
				const { of, joins } = read.view;
				if ([of, ...joins.map((join) => join[1])].some(({ name }) => name === entity.name))
					return true;
			}
			if (value !== null) {
				// A record above a lower window moves every row in it.
				for (const entry of viewEntries(entity.name))
					if (inSpan(entry, value) || (entry.span!.start > 0 && above(entry, value))) return true;
			}
			// So does one that a load left out before this report.
			const left = unreported.get(key)?.value;
			for (const entry of viewEntries(entity.name))
				if (left && entry.span!.start > 0 && above(entry, left)) return true;
			if (delayed || !recovering.has(key)) return false;
			// A rollback-only join must not revive a later deletion. Compare
			// receipts, not validation order, so queued puts can follow removals.
			return (removed.get(key)?.receivedAt ?? 0) <= receivedAt;
		},
		checkRow(entity, id, value) {
			const key = recordKey(entity, id);
			const held = echoesOf(key);
			if (!held) return;
			held.row = value;
			// Once a feed has what was written last, nothing older follows.
			if (brought(held)) echoes.delete(key);
			else {
				// Later rows don't put it off. 900, as a timer can run a little early.
				held.due ||= hostNow() + 900;
				check();
			}
		},
		streamRemoval(entity, id) {
			const key = recordKey(entity, id);
			streamRemoved ??= new Map();
			streamRemoved.delete(key);
			streamRemoved.set(key, ++sequence);
			if (streamRemoved.size > REMOVALS) {
				streamRemoved.delete(streamRemoved.keys().next().value!);
				streamTags = undefined;
			}
		},
		hasNewerCopy,
		relatedRecord,
		record(entity, id, value, reload, receivedAt, frame) {
			const seq = ++sequence;
			if (value === null) deleteRecord(entity, id, reload, receivedAt);
			else putRecord(entity, value, seq, null, reload, true, undefined, frame, receivedAt);
		},
		rebase(
			entry,
			value,
			edited,
			reload,
			age = 0,
			requestedAt,
			newer,
			frame,
			selected,
			before,
			seq,
			receivedAt,
			feedAt,
		) {
			if (edited) {
				// The rest of the value is as old, and as stale, as before, and of the same request.
				const { stale, error } = entry;
				({ requestedAt, feedAt } = entry);
				adopt(entry, value, 'edit', hostDateNow() - entry.fetchedAt, reload);
				entry.stale = stale;
				entry.error = error;
			} else {
				const previous = pendingRefresh(entry);
				const keep = previous && seq !== undefined && seq < previous.order.start ? previous : null;
				const abort = keep ? null : detach(entry);
				const predates = (change: Change) => publishedSince(change, requestedAt) >= 0;
				adopt(
					entry,
					value,
					seq ?? ++sequence,
					age,
					reload,
					undefined,
					selected,
					seq === undefined ? predates : undefined,
					newer ?? requestedAt,
					frame,
					before,
					receivedAt,
					undefined,
					feedAt,
				);
				if (keep) {
					entry.stale = true;
					keep.base = entry.base;
					keep.before = selected;
					keep.fallback = undefined;
				} else {
					if (!entry.span && entry.stale && hasDemand(entry)) reload.add(entry);
					if (requestedAt === undefined) entry.peerSince = entry.fetchedAt + 1;
					if (previous) {
						// The feed dates its rows before detach(), but still answers the refresh.
						if (seq !== undefined) recordRefresh(previous.order);
						finishOrder(entry, previous);
						previous.replace();
					}
					if (process.env.NODE_ENV !== 'production' && abort)
						trace.cancel(store, entry, abort.signal);
					abort?.abort();
					idle(entry);
				}
			}
			entry.requestedAt = requestedAt;
			dateFeed(entry, feedAt);
			if (process.env.NODE_ENV !== 'production')
				trace.apply(store, entry, receivedAt !== undefined || edited ? 'feed' : 'peer', reload);
			save(entry);
		},
		held(entry) {
			// A late chunk fills a hole here. Offering it could replace live data in a peer.
			if (entry.baseSeq === 0 && streamed?.has(entry)) return null;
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
		place: () => ++places,
		follow(operation) {
			operation.out = true;
			// This tab may have submitted others while the input was validated.
			const next = operations.findIndex(({ place }) => place > operation.place);
			operations.splice(next < 0 ? operations.length : next, 0, operation);
			if (operation.status === 'uncertain') missedReceipt(operation);
			const { effect } = operation.write;
			// Edits here to another tab's new record wait for its outcome, as they would there.
			if (effect?.kind === 'create')
				hold(operation, recordKey(effect.entity, operation.entityId), NEVER);
			touchEdit(operation);
		},
		lose,
		operation: (id) => operations.find((item) => item.id === id),
		outstanding: () => operations.filter(({ status }) => status !== 'confirmed'),
		sequence: () => ++sequence,
		requestStarted(at, start) {
			requestStarts.set(at, start);
			if (requestStarts.size > 512) requestStarts.delete(requestStarts.keys().next().value!);
		},
		publishedSince,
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
			if (current?.startup?.pending) {
				const joined = current.startup.promise;
				current.wanted = current.inflight ?? joined;
				if (process.env.NODE_ENV !== 'production') trace.activity(store, 'join', current);
				return joined;
			}
			const live = prefetch(entry.read, entry.input);
			const active = entries.get(entry.key);
			if (!active) return live;
			if (active.startup?.pending) return active.startup.promise;
			if (!active.inflight || active.snapshot?.status !== 'pending') return live;
			if (!active.reader) {
				let wake!: () => void;
				const promise = new Promise<void>((resolve) => (wake = resolve));
				active.reader = { promise, wake };
			}
			return active.reader.promise;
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
		finish(reload, changed, names, after, tags, through, deferred) {
			let aborts: AbortController[] | undefined;
			try {
				if (tags?.length || reload.size) {
					const previous = feedAborts;
					feedAborts = aborts = [];
					try {
						if (tags?.length) invalidate(tags, after, through, deferred);
						reloadAll(reload, after);
					} finally {
						feedAborts = previous;
					}
				}
				// A pending reply can introduce a row this event already removed from the server,
				// even if the current read or view has never held that row, so a reply that
				// predates the change is overtaken. In-flight reads restart or check the discovered selection.
				for (const name of names) touched.set(name, ++sequence);
				for (const [entry, { until }] of resting)
					if (entry.stale && affects(entry, [...names, ...(tags ?? [])])) rest(entry, until);
				commitReached(changed);
			} finally {
				// Abort listeners can synchronously start a new frame or invalidate another read.
				if (aborts) for (const controller of aborts) controller.abort();
			}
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
