/**
 * Listening to a feed: one connection per feed and parameters on a store,
 * open while anything observes it, applying each event to the store.
 *
 * Invariants:
 * - Frames apply in the order the source sends them. Feeds are independent:
 *   nothing orders one feed's events against another's.
 * - An event whose ID the connection has seen recently applies once.
 * - The store resumes from the last cursor a frame carried, which a
 *   persistent store saves for its next session. When it may have missed
 *   events, it marks the feed's `covers` stale: on a gap frame, on an event it
 *   cannot validate or apply, and on a cursorless reconnect, even if the
 *   previous attempt ended before its first frame. With `refreshOnConnect`, a
 *   cursorless first connection counts too.
 * - The connection closes when its last observer leaves, and when the store
 *   retires. A failed connection retries with growing, jittered delays.
 */
import * as devalue from 'devalue';
import { clearHostTimeout, setHostTimeout } from '../host-task.js';
import { sameWireValue } from './codec.js';
import { parse, type Entity, type Feed, type FeedChange, type FeedFrame } from './contracts.js';
import {
	arrivingFrame,
	frameDeliveries,
	inspection,
	registerFeed,
	type DataLinks,
} from './inspection.js';
import type { FeedStatus } from './inspect-store.js';
import {
	confirmedRefresh,
	DataRetiredError,
	entryKey,
	internals,
	ownerValidated,
	pendingRefresh,
	publicationTime,
	priorSelection,
	selectionChanges,
	recordKey,
	requestTimes,
	rewrite,
	seedCursorKey,
	selections,
	type DataStore,
	type Entry,
} from './store.js';
import { frameArrival, pulledFrames } from './transport.js';

declare const process: { env: { NODE_ENV?: string } };

export interface FeedSnapshot {
	/**
	 * `connecting` until the first frame arrives, `live` once one has, and
	 * `offline` after a connection failed, while it waits to try again.
	 */
	readonly status: 'connecting' | 'live' | 'offline';
	/** Why the last connection failed, while offline. */
	readonly error: unknown;
}

export interface FeedHandle {
	/** Stable between changes, so it can back `useSyncExternalStore`. */
	getSnapshot(): FeedSnapshot;
	/** Observe the feed. The first observer connects it; the last one to leave disconnects it. */
	subscribe(notify: () => void): () => void;
}

/** Event IDs remembered per feed, for dropping a duplicate. */
const SEEN = 256;
/** The longest wait between attempts to connect. */
const MAX_DELAY = 30_000;

const CONNECTING: FeedSnapshot = { status: 'connecting', error: undefined };
const LIVE: FeedSnapshot = { status: 'live', error: undefined };

type StoreFeed = FeedHandle & {
	readonly refreshOnReconnect: boolean;
	reconnect(active: boolean): void;
	gap(resumed: boolean, frame?: FeedFrame, links?: DataLinks, before?: number): void;
};
const handles = new WeakMap<DataStore, Map<string, StoreFeed>>();

type FrameOrder = {
	through: number | null;
	at: number | undefined;
	ordinal: number | undefined;
	feedAt: number | undefined;
};

/** @internal When the owner received the frame and the last request it had seen. */
export const frameOrders = new WeakMap<FeedFrame, FrameOrder>();

/** The replica can detect a reconnect and receive gaps before the first frame. */
export function replicaFeed(store: DataStore, key: string): StoreFeed | undefined {
	return handles.get(store)?.get(key);
}

/** @internal Resume every observed feed, including those still waiting for a first frame. */
export function reconnectFeeds(
	store: DataStore,
	active: boolean,
	report: (error: unknown) => void,
): void {
	const feeds = handles.get(store);
	if (!feeds) return;
	for (const feed of feeds.values()) {
		try {
			feed.reconnect(active);
		} catch (error) {
			// One throwing subscriber must not strand other feeds or requests.
			report(error);
		}
	}
}

/**
 * Listen to `feed` with `params` through the store's `listen` option. Equal
 * arguments on one store return one handle, so every observer shares one
 * connection.
 */
export function listen<E>(store: DataStore, feed: Feed<void, E>, params?: void): FeedHandle;
export function listen<P, E>(store: DataStore, feed: Feed<P, E>, params: P): FeedHandle;
export function listen<P, E>(store: DataStore, feed: Feed<P, E>, params: P): FeedHandle {
	let byKey = handles.get(store);
	if (!byKey) handles.set(store, (byKey = new Map()));
	const key = entryKey(feed.name, params);
	let handle = byKey.get(key);
	if (!handle) byKey.set(key, (handle = createFeed(store, feed, params, key)));
	return handle;
}

function observe(
	store: DataStore,
	feed: Feed<any, any>,
	key: string,
	params: unknown,
	observers: Set<() => void>,
	cursor: string | null,
	status: FeedStatus,
	frame?: FeedFrame,
	error?: unknown,
	signal?: AbortSignal,
	gap?: DataLinks,
): DataLinks | undefined {
	let reported: string | undefined;
	let delivery: DataLinks | undefined;
	if (status === 'frame' && signal && frame) {
		reported = arrivingFrame(signal, frame);
		delivery = frameDeliveries.get(signal);
		frameDeliveries.delete(signal);
	}
	const s = inspection(store);
	// Already observed IDs still belong to this arrival if a new listener
	// attaches during validation. Do not create IDs for unobserved work.
	if (!s) return delivery ?? (reported ? { frameId: reported } : undefined);
	const feedId = s.id(observers);
	if ((status === 'connect' || status === 'reconnect') && signal) s.link(signal, { feedId }, true);
	if (status === 'frame' && frame && signal) {
		// Each feed validates one arrival at a time, independently of other feeds.
		s.link(
			observers,
			{
				...delivery,
				feedId: delivery?.feedId ?? feedId,
				frameId: delivery?.frameId ?? reported ?? s.nextId(),
			},
			true,
		);
	}
	const links =
		status === 'gap'
			? { ...gap, feedId: gap?.feedId ?? feedId }
			: frame
				? s.links(observers)
				: undefined;
	s.emit({
		feedId,
		...links,
		type: 'feed',
		key,
		name: feed.name,
		input: params,
		references: observers.size,
		cursor,
		status,
		frame,
		error,
	});
	// A feed ID assigned by this store is local to this session. Only an
	// owner's feed ID travels with the delivery across a restart.
	return links?.feedId === feedId ? { ...links, feedId: undefined } : links;
}

// A tool may restart while an event is being validated. Preserve only the
// IDs of this arrival, never its original session or a prior frame.
function resumeArrival(store: DataStore, observers: object, links: DataLinks | undefined): void {
	const s = inspection(store);
	if (s && !s.links(observers).feedId)
		s.link(observers, { ...links, feedId: links?.feedId ?? s.id(observers) }, true);
}

// Deferred work keeps only the IDs, not the frame or its data.
function link(store: DataStore, target: object, source: object): void {
	const s = inspection(store);
	s?.link(target, s.links(source));
}

function createFeed<P, E>(store: DataStore, feed: Feed<P, E>, params: P, key: string): StoreFeed {
	const source = internals.get(store)!;
	const observers = new Set<() => void>();
	const seen = new Set<string>();
	let snapshot = CONNECTING;
	let cursor = params === undefined ? (source.seeded.get(seedCursorKey(feed.name)) ?? null) : null;
	/** Even an attempt that never opened may have missed changes. */
	let refreshOnReconnect = false;
	let retryGap: 'stale' | 'all' | null = null;
	/** Only a subscribed run reconciles page and disk after storage is ready. */
	let restored = false;
	/** Aborts the current run, when the last observer leaves. */
	let running: AbortController | null = null;

	function set(next: FeedSnapshot): void {
		if (next === snapshot) return;
		snapshot = next;
		if (process.env.NODE_ENV !== 'production' && next.status !== 'connecting')
			observe(store, feed, key, params, observers, cursor, next.status, undefined, next.error);
		for (const notify of [...observers]) notify();
	}

	/**
	 * `before`: only reads with an older value missed something. The tab that received the
	 * events marked the saved copies.
	 */
	function missed(frame?: FeedFrame, links?: DataLinks, before?: number): void {
		if (store.retired) return;
		let tags = feed.covers;
		if (process.env.NODE_ENV !== 'production') {
			// Both callbacks can restart inspection. Carry this arrival's IDs
			// through the gap instead of looking them up in a new session.
			const gap = observe(
				store,
				feed,
				key,
				params,
				observers,
				cursor,
				'gap',
				frame,
				undefined,
				undefined,
				links,
			);
			const s = inspection(store);
			// The feed contract can reuse these tags. Only this call belongs to this gap.
			if (s) {
				tags = [...tags];
				s.link(tags, { ...gap, feedId: gap?.feedId ?? s.id(observers) });
			}
		}
		if (before === undefined) return store.invalidate(tags);
		// A later load must not join a request another tab started before this.
		source.markChanged(tags, [], undefined);
		// A page with this cursor of its own already has what came before it.
		const seeded = cursor !== null;
		if (!seeded) source.invalidateSeeds(tags, false);
		for (const entry of source.entries.values()) {
			const { inflight, attempt } = entry;
			// A load or restore on its way is judged by its own date once it lands.
			const check = () => {
				const { requestedAt, feedAt, restoredAt, fetchedAt } = entry;
				const at = requestedAt ?? feedAt ?? restoredAt ?? (seeded ? Infinity : fetchedAt);
				if (
					!store.retired &&
					entry.attempt === attempt &&
					entry.hasBase &&
					at <= before &&
					tags.some((tag) => entry.tags.includes(tag) || entry.names.has(tag))
				) {
					const reload = new Set([entry]);
					if (process.env.NODE_ENV !== 'production') link(store, reload, tags);
					source.finish(reload, [], new Set());
				}
			};
			if (inflight) void inflight.then(check, check);
			else check();
		}
	}

	async function apply(
		frame: FeedFrame,
		signal: AbortSignal,
		receivedAt: number,
		links?: DataLinks,
	): Promise<void> {
		if (signal.aborted) return;
		if ('event' in frame && !(frame.id !== undefined && seen.has(frame.id))) {
			try {
				const event = ownerValidated(frame)
					? (frame.event as E)
					: await parse(feed.event, frame.event);
				if (signal.aborted) return;
				const changes = feed.changes(event, params);
				// The connection signal also aborts synchronously when the store retires.
				if (signal.aborted) return;
				if (process.env.NODE_ENV !== 'production') resumeArrival(store, observers, links);
				applyChanges(
					store,
					Array.isArray(changes) ? changes : [changes as never],
					receivedAt,
					frame,
					requestTimes.get(frame),
					pulledFrames.has(frame),
					observers,
				);
			} catch (error) {
				if (signal.aborted) return;
				// An event the store cannot read or apply is one it missed.
				if (process.env.NODE_ENV !== 'production') {
					resumeArrival(store, observers, links);
					observe(store, feed, key, params, observers, cursor, 'failed', frame, error);
				}
				missed(frame, links);
			}
			if (signal.aborted) return;
			if (frame.id !== undefined) {
				seen.add(frame.id);
				if (seen.size > SEEN) seen.delete(seen.values().next().value!);
			}
		}
		if (!signal.aborted && frame.cursor !== undefined && frame.cursor !== cursor) {
			cursor = frame.cursor;
			// Saved after the values this frame and the ones before it changed.
			source.persisted?.keepCursor(key, cursor);
		}
	}

	async function run(stop: AbortSignal): Promise<void> {
		const connect = source.listen!;
		const signal = AbortSignal.any([stop, source.retired]);
		if (process.env.NODE_ENV !== 'production') registerFeed(store, signal, observers);
		const arrival = frameArrival(signal, source.sequence);
		if (!restored && source.persisted) {
			const saved = await source.persisted.cursor(key);
			if (signal.aborted) return;
			restored = true;
			// Positions are opaque. Refresh covered values when cache and page disagree.
			if (saved !== null && cursor !== null && saved !== cursor) {
				missed();
				source.persisted.keepCursor(key, cursor);
			}
			cursor ??= saved;
		}
		let failures = 0;
		let reconnecting = false;
		while (!signal.aborted) {
			// Without a cursor, an earlier attempt's refresh cannot cover the time offline.
			if (cursor === null) retryGap = null;
			let live = false;
			let error: unknown;
			try {
				if (process.env.NODE_ENV !== 'production') {
					observe(
						store,
						feed,
						key,
						params,
						observers,
						cursor,
						reconnecting ? 'reconnect' : 'connect',
						undefined,
						undefined,
						signal,
					);
					reconnecting = true;
					if (signal.aborted) return;
				}
				for await (const frame of connect({ name: feed.name, params, cursor }, signal)) {
					if (signal.aborted) break;
					// Becoming live can itself notify an observer that calls refresh().
					const receivedAt = arrival(frame);
					const links =
						process.env.NODE_ENV !== 'production'
							? observe(
									store,
									feed,
									key,
									params,
									observers,
									cursor,
									'frame',
									frame,
									undefined,
									signal,
								)
							: undefined;
					let gap = frame.gap;
					if (!live) {
						live = true;
						failures = 0;
						if (!gap && retryGap) {
							if (retryGap === 'all') {
								// A read refreshed before opening may already have left memory.
								source.persisted?.invalidated(feed.covers);
								source.invalidateSeeds(feed.covers);
							}
							const reload = new Set<Entry>();
							if (process.env.NODE_ENV !== 'production') link(store, reload, observers);
							for (const entry of source.entries.values()) {
								const { inflight, attempt } = entry;
								if (retryGap === 'stale' && (inflight || !entry.stale)) continue;
								if (!feed.covers.some((tag) => entry.tags.includes(tag) || entry.names.has(tag)))
									continue;
								if (!inflight) reload.add(entry);
								else {
									// Without replay, even a pending refresh can predate the opening.
									// The store still needs the reload if the last feed observer leaves.
									const retry = () => {
										if (!store.retired && entry.attempt === attempt) {
											const again = new Set([entry]);
											if (process.env.NODE_ENV !== 'production') link(store, again, retry);
											source.finish(again, [], new Set());
										}
									};
									if (process.env.NODE_ENV !== 'production') link(store, retry, observers);
									void inflight.then(retry, retry);
								}
							}
							if (reload.size) source.finish(reload, [], new Set());
						} else if (
							(cursor === null && (refreshOnReconnect || feed.refreshOnConnect)) ||
							(retryGap && gap)
						) {
							// Catch changes since the early refresh before the last observer can leave on LIVE.
							missed(frame, links);
							gap = false;
						}
						if (signal.aborted) break;
						retryGap = null;
						set(LIVE);
					}
					if (gap && !signal.aborted) missed(frame, links);
					await apply(frame, signal, receivedAt, links);
				}
			} catch (cause) {
				error = cause;
			}
			if (signal.aborted) return;
			refreshOnReconnect = true;
			// A connection that ended after it was live reconnects at once; any other waits.
			if (live && error === undefined) continue;
			failures++;
			set({ status: 'offline', error });
			const delay = Math.min(MAX_DELAY, 1000 * 2 ** (failures - 1)) * (0.5 + Math.random() / 2);
			await new Promise<void>((resolve) => {
				const timer = setHostTimeout(done, delay);
				signal.addEventListener('abort', done, { once: true });
				function done() {
					clearHostTimeout(timer);
					signal.removeEventListener('abort', done);
					resolve();
				}
			});
		}
	}

	function start() {
		running = new AbortController();
		void run(running.signal);
	}

	return {
		reconnect(active) {
			if (!running || store.retired) return;
			// A seed can be visible before the first owner arrives. Preserve
			// the feed's place in the admission queue if it hasn't connected.
			refreshOnReconnect = true;
			if (!active) return;
			running.abort();
			start();
			set(CONNECTING);
		},
		get refreshOnReconnect() {
			return refreshOnReconnect;
		},
		gap(resumed, frame, links, before) {
			refreshOnReconnect = true;
			// A page with another cursor of its own reloads everything once it has the saved one.
			if (before !== undefined && cursor !== null && cursor !== frame?.cursor) return;
			// A cursor on the first frame can be a new position, not a resume.
			retryGap = resumed ? 'stale' : 'all';
			missed(frame, links, before);
		},
		getSnapshot: () => snapshot,
		subscribe(notify) {
			// A server render reads the snapshot and never subscribes, so only a browser needs `listen`.
			if (!source.listen)
				throw new Error('octane/data: listening to a feed needs a store with `listen`');
			const observer = () => notify();
			observers.add(observer);
			if (process.env.NODE_ENV !== 'production')
				observe(store, feed, key, params, observers, cursor, 'subscribe');
			if (!running && !store.retired) start();
			return () => {
				if (!observers.delete(observer)) return;
				if (process.env.NODE_ENV !== 'production')
					observe(store, feed, key, params, observers, cursor, 'unsubscribe');
				if (observers.size > 0) return;
				refreshOnReconnect = true;
				running?.abort();
				running = null;
				snapshot = CONNECTING;
			};
		},
	};
}

/**
 * Apply what the server says changed, as a feed's events do: every read
 * holding a put record shows it, a removed record leaves every list, a read
 * the store holds takes its new value, and reads with an `invalidates` tag
 * reload. The changes apply together, and a read with a load in flight, which
 * may predate them, reloads or checks its first selection. Use it for an app's own subscription. Values are
 * not validated, so pass only what a schema has already checked.
 */
export function receive(store: DataStore, changes: readonly FeedChange[]): void {
	applyChanges(store, changes, Infinity);
}

function predatesRefresh(
	receivedAt: number,
	frame: FrameOrder | undefined,
	entry: Entry,
	order = confirmedRefresh(entry),
	displaced = false,
): boolean | undefined {
	const through = frame ? frame.through : Infinity;
	if (!order) return false;
	if (order.start > receivedAt) return true;
	// With no dispatched request, compare the publication and the owner's
	// receipt of the frame. A clock tie cannot prove the frame is newer.
	if (order.id === Infinity) {
		if (frame?.at !== undefined && order.publishedAt !== undefined)
			return (
				frame.at < order.publishedAt || (frame.at === order.publishedAt && !!pendingRefresh(entry))
			);
		return !!frame && order === entry.refresh && !!pendingRefresh(entry);
	}
	if (through !== null) return through < order.id;
	// The owner may have received the frame while its reply was in transit.
	// Its request start is dated to the millisecond; recheck a tie or missing date.
	if (
		displaced &&
		frame?.at !== undefined &&
		order.finish &&
		receivedAt >= order.finish &&
		!pendingRefresh(entry)
	) {
		if (order.finishedAt !== undefined && frame.at >= order.finishedAt) return false;
		if (order.requestedAt !== undefined && Math.floor(frame.at) !== Math.floor(order.requestedAt))
			return frame.at < order.requestedAt;
	}
}

// A failed load may apply this frame later. Capture only its ordering metadata.
function frameOrder(receivedAt: number, frame?: FrameOrder, displaced = false) {
	const check = (entry: Entry, reload?: Set<Entry>) => {
		const older = predatesRefresh(receivedAt, frame, entry, confirmedRefresh(entry), displaced);
		// An undated replacement needs the same recheck as a single record edit.
		if (displaced && older === undefined) reload?.add(entry);
		return older ?? true;
	};
	check.receivedAt = receivedAt;
	return check;
}

// Preserve feed provenance even without a pending refresh to compare against.
// This shared predicate needs no per-event allocation.
const currentFrame = () => false;

function applyChanges(
	store: DataStore,
	changes: readonly FeedChange[],
	receivedAt: number,
	source?: FeedFrame,
	after?: number,
	pulled = false,
	observers?: object,
): void {
	if (store.retired) throw new DataRetiredError();
	const {
		entries,
		inflight,
		holding,
		selectionKeys,
		namesOf,
		persisted,
		markChanged,
		invalidateSeeds,
		conflictSeed,
		discardSeed,
		sequence,
		viewed,
		streamRemoval,
		holdBack,
		hasNewerCopy,
		relatedRecord,
		record,
		rebase,
		finish,
	} = internals.get(store)!;
	const reload = new Set<Entry>();
	const changed: Entry[] = [];
	let deferred: Set<Entry> | undefined;
	const names = new Set<string>();
	const tags: string[] = [];
	/** The keys of the reads this frame replaces as a whole. */
	const replaced: string[] = [];
	const frame = source && frameOrders.get(source);
	if (process.env.NODE_ENV !== 'production') {
		const s = inspection(store);
		if (s && observers) {
			const links = s.links(observers);
			s.link(tags, links);
			s.link(reload, links);
		}
	}
	const through = frame ? frame.through : Infinity;
	/** Apply a row that was held back at `at`, behind everything that came since. */
	function applyLate(put: Entity<any>, value: unknown, at: number): void {
		applyChanges(store, [{ put, value }], Math.min(receivedAt, at), source, after);
	}

	function fallbackFrame(at = receivedAt, baseSeq?: number) {
		return {
			receivedAt: at,
			through: frame?.through ?? null,
			ordinal: frame?.ordinal,
			editOrdinal: 0,
			baseSeq,
			editedAt: 0,
		};
	}

	function pulledDuring(order: Entry['refresh'] | undefined): boolean {
		// Owner validation can delay delivery. On a clock tie, rely on the
		// owner request ID and the order observed by the replica.
		return (
			pulled &&
			!!order &&
			(receivedAt < order.finish ||
				(through !== null && order.id !== Infinity && through < order.id) ||
				(frame?.at !== undefined && order.finishedAt !== undefined && frame.at < order.finishedAt))
		);
	}

	function earlier(saved: ReturnType<typeof fallbackFrame> | undefined): boolean {
		if (!saved) return false;
		// Keep the replica's boundary for an edited fallback only when
		// the owner also saw the edit after this frame.
		if (
			receivedAt < saved.receivedAt &&
			frame?.ordinal !== undefined &&
			frame.ordinal < saved.editOrdinal
		)
			return true;
		// Owner validation and replica validation can each reorder deliveries.
		// Compare owner request boundaries first, then arrivals within one boundary.
		if (through !== null && saved.through !== null && through !== saved.through)
			return through < saved.through;
		if (frame?.ordinal !== undefined && saved.ordinal !== undefined)
			return frame.ordinal < saved.ordinal;
		return receivedAt < saved.receivedAt;
	}

	/** Whether a whole value received before the last edit already shows it, and no other edit is newer. */
	function includesEdit(entry: Entry, value: unknown): boolean {
		const edit = entry.lastEdit!;
		if (earlier(edit.previous)) return false;
		let found = false;
		for (const { entity, source } of selections(entry.read, value))
			for (const row of Array.isArray(source) ? source : [source]) {
				if (recordKey(entity, entity.id(row)) !== edit.key) continue;
				if (!sameWireValue(row, edit.value)) return false;
				found = true;
			}
		return found || edit.value === null;
	}

	function overtaken(
		entry: Entry,
		order = entry.refresh,
		key?: string,
		displaced = false,
	): boolean {
		const pending = pendingRefresh(entry);
		const saved = pending?.order ?? entry.failedRefresh ?? entry.refresh;
		if (earlier(saved?.fallbackFrame)) {
			if (!key) return true;
			// The shared index still describes the previous value. Only
			// protect rows selected by the replacement if it may be adopted.
			const fallback = pending?.fallback;
			if (fallback) {
				fallback.keys ??= new Set(selectionKeys(fallback.selected));
				if (fallback.keys.has(key)) return true;
			} else if (!entry.stale || entry.failedRefresh || priorSelection(entry, pending)) return true;
		}
		if (!order) return false;
		const older = predatesRefresh(receivedAt, frame, entry, order, displaced);
		if (older !== undefined) return older;
		// An older owner cannot order a frame against a refresh. Recheck only that read.
		if (Math.max(order.start, order.finish) < entry.attempt) return false;
		reload.add(entry);
		// An ambiguous frame cannot restore a hidden link. An unobserved
		// visible read can show the update as stale until the next reader.
		return (
			displaced ||
			entry.subscribers.size > entry.paused ||
			!!pendingRefresh(entry) ||
			receivedAt < order.finish
		);
	}
	/** Check this type when a publication, a first load or the load of an empty list validates. */
	function recheck(entry: Entry, name: string): void {
		const work = entry.inflight;
		if (
			!work ||
			(entry.abort &&
				(entry.hasBase
					? entry.names.size > 0 || !namesOf(entry).has(name)
					: pendingRefresh(entry))) ||
			work === entry.storage ||
			(!entry.abort && receivedAt < entry.attempt)
		)
			return;
		// A clock tie cannot prove that the publication includes the change.
		const order = pendingRefresh(entry)?.order;
		const tied =
			frame?.at !== undefined && order?.id === Infinity && frame.at === order.publishedAt;
		if (!tied && overtaken(entry)) return;
		let missed = selectionChanges.get(work);
		if (!missed) selectionChanges.set(work, (missed = new Set()));
		missed.add(name);
	}
	const newer = (entry: Entry, key?: string) => overtaken(entry, confirmedRefresh(entry), key);
	const newerJoin =
		through === null
			? (entry: Entry) => overtaken(entry, confirmedRefresh(entry), undefined, true)
			: newer;
	let arrival: ReturnType<typeof frameOrder> | undefined;
	// Replacing a read can synchronously abort its transport and open another seed mid-frame.
	if (conflictSeed) {
		for (const change of changes) {
			if ('put' in change) conflictSeed(change.put.name);
			else if ('remove' in change) conflictSeed(change.remove.name);
			else if ('read' in change && change.read.entities) {
				// An unheld replacement never runs its selector. Use known names when available.
				const prior = entries.get(entryKey(change.read.name, change.input))?.names;
				if (prior?.size) {
					for (const name of prior) conflictSeed(name);
				} else conflictSeed();
			}
		}
	}
	for (const change of changes) {
		if ('invalidates' in change) {
			tags.push(...change.invalidates);
			continue;
		}
		if ('read' in change) {
			if ('view' in change.read) {
				throw new TypeError(
					'octane/data: a view needs its fetched window, so an event cannot set it',
				);
			}
			// Only a read the store holds takes it; a saved copy of one it does not is out of date.
			const key = entryKey(change.read.name, change.input);
			replaced.push(key);
			const entry = entries.get(key);
			if (entry) {
				const older = overtaken(entry);
				const pending = pendingRefresh(entry);
				const order = pending?.order ?? entry.failedRefresh ?? entry.refresh;
				// A server stream can queue events outside the listener. Even a
				// frame pulled during the request may have arrived before it.
				const uncertain = pulled && !older && pending;
				if (pulledDuring((pending?.confirmed ?? entry.refresh)?.failedRecheck)) continue;
				if (earlier(entry.lastEdit) && !includesEdit(entry, change.value)) {
					if (!older) reload.add(entry);
					continue;
				}
				if (order && !older && pulledDuring(entry.refresh)) {
					// Even a frame confirmed by the reply can supersede an earlier
					// push that is still validating.
					order.fallbackFrame = fallbackFrame();
					if (!sameWireValue(entry.base, change.value)) reload.add(entry);
					continue;
				}
				if (older || uncertain) {
					// An earlier frame cannot answer a refresh. Keep the last valid
					// value in case the live request fails after the cursor advances.
					if (
						pending &&
						!pulledDuring(pending.confirmed) &&
						(uncertain || (entry.baseSeq !== entry.attempt && !overtaken(entry, pending.confirmed)))
					) {
						const { value } = change;
						const { fallback } = pending;
						const { baseSeq } = entry;
						const selected = selections(entry.read, value);
						// Selecting this frame may deliver a newer one synchronously.
						if (
							store.retired ||
							pendingRefresh(entry) !== pending ||
							pending.fallback !== fallback ||
							entry.baseSeq !== baseSeq
						)
							continue;
						if (uncertain && changes.length > 1) (deferred ??= new Set()).add(entry);
						const start = pending.before ? pending.order.start : entry.attempt;
						// Both frames can arrive before the first one's rows are applied.
						const saved = entry.failedRefresh?.fallbackFrame;
						const follows =
							pending.before || (saved?.baseSeq === baseSeq && saved.editedAt <= receivedAt);
						const at = follows ? Math.max(receivedAt, baseSeq) : receivedAt;
						pending.fallback = {
							value,
							selected,
							receivedAt,
							seq: uncertain ? entry.attempt : Math.min(at, start - 1),
							newer: frameOrder(receivedAt, frame),
							feedAt: frame?.feedAt,
						};
						pending.order.fallbackFrame = fallbackFrame();
						if (process.env.NODE_ENV !== 'production') link(store, pending.fallback, reload);
					}
					continue;
				}
				// Select before taking over the live request. A selector may start
				// a newer refresh or deliver a replacement of its own.
				// Earlier queued edits may have applied since receipt. Date shared
				// rows just before selection, but keep the frame's original order.
				const selectingAt = sequence();
				const at = receivedAt === Infinity ? selectingAt : receivedAt;
				const { attempt, baseSeq } = entry;
				const start = pending?.order.start;
				const { value } = change;
				const selected = selections(entry.read, value);
				if (store.retired || entry.baseSeq !== baseSeq) continue;
				const before = entry.hasBase
					? (priorSelection(entry, pending) ?? selections(entry.read, entry.base))
					: undefined;
				if (store.retired || entry.baseSeq !== baseSeq) continue;
				let replacement;
				if (entry.attempt !== attempt || pending?.order.start !== start) {
					if (!entry.abort) continue;
					replacement = pendingRefresh(entry);
				} else if (receivedAt === Infinity && pending)
					Object.assign(entry.refresh!, publicationTime());
				// A displaced join can become visible after this whole-read replacement.
				if (receivedAt !== Infinity) arrival ??= frameOrder(receivedAt, frame, true);
				const { error, failedRefresh } = entry;
				const fallback =
					error !== undefined &&
					failedRefresh &&
					(pulledDuring(failedRefresh) || predatesRefresh(receivedAt, frame, entry, failedRefresh));
				rebase(
					entry,
					value,
					false,
					reload,
					0,
					undefined,
					newer,
					arrival ?? currentFrame,
					selected,
					before,
					selectingAt,
					receivedAt,
					frame?.feedAt,
				);
				// A pushed frame can replace the request directly or finish
				// validating after it. Keep its receipt in both cases.
				const saved = entry.failedRefresh ?? pending?.order ?? entry.refresh;
				if (replacement) replacement.order.fallbackFrame = fallbackFrame(at);
				else if (saved && receivedAt !== Infinity)
					saved.fallbackFrame = fallbackFrame(receivedAt, entry.baseSeq);
				if (fallback) {
					entry.error = error;
					entry.stale = true;
				}
				changed.push(entry);
			} else {
				discardSeed(key);
				// A tab may be unable to send its owner a value that is never saved.
				persisted?.discard(key, undefined, change.read.persist ? change.value : undefined);
			}
			continue;
		}
		const entity = 'put' in change ? change.put : change.remove;
		const id = 'put' in change ? entity.id(change.value) : change.id;
		const value = 'put' in change ? holdBack(entity, id, change.value, applyLate) : null;
		names.add(entity.name);
		const held = holding(entity, id);
		let disputed = false;
		const shown: Entry[] = [];
		// A pulled frame can finish validating after a refresh that already read a newer
		// row. Their order is unknown, so apply the edit and check the row again.
		const orDisputed = (isNewer: typeof newer) => (entry: Entry, key?: string) => {
			if (isNewer(entry, key)) return true;
			if (entry.span) shown.push(entry);
			disputed ||= pulledDuring(confirmedRefresh(entry));
			return false;
		};
		const needed = viewed(entity, id, value, orDisputed(newerJoin), receivedAt);
		if (needed === 'superseded') continue;
		if (needed) {
			// Queued frames can both finish validation after a refresh.
			if (receivedAt !== Infinity) arrival ??= frameOrder(receivedAt, frame, true);
			// Editing another holder would publish the rejected record back into the table.
			if (hasNewerCopy(entity, id, value, orDisputed(newer))) continue;
		}
		// Views share the record, so each one that shows something else needs the check.
		// A refresh that started since is the check.
		if (disputed)
			for (const entry of shown)
				if (!overtaken(entry) && !sameWireValue(relatedRecord(entry, entity, id) ?? null, value))
					reload.add(entry);
		if (needed) record(entity, id, value, reload, receivedAt, arrival ?? currentFrame);
		else if (value === null) streamRemoval(entity, id);
		// A load in flight may predate the change, whether or not its value will select the record.
		for (const entry of inflight) {
			if (!entry.read.entities) continue;
			if (receivedAt > entry.attempt) entry.busy?.missed.set(recordKey(entity, id), value);
			const pending = pendingRefresh(entry);
			// The first reply has not declared which records it selects. Let it
			// finish and check the changed type before adopting it.
			if (entry.abort && !entry.hasBase && !pending && !entry.tags.includes(entity.name)) {
				recheck(entry, entity.name);
				continue;
			}
			if (
				entry.hasBase &&
				!entry.names.has(entity.name) &&
				!pending?.fallback?.selected.some((item) => item.entity.name === entity.name)
			) {
				// A publication may select a type its cached value did not.
				recheck(entry, entity.name);
				continue;
			}
			const older = overtaken(entry);
			if (!older) reload.add(entry);
			else recheck(entry, entity.name);
			// Later edits belong to the saved value if the refresh fails.
			if (
				pending &&
				(pending.fallback || (older && entry.hasBase)) &&
				entry.baseSeq !== entry.attempt &&
				!overtaken(entry, pending.confirmed)
			)
				edit(entry, entity, id, value, pending);
		}
		for (const entry of held) {
			// A list being reloaded takes the edit too, in case that load fails. A buffered
			// value already has it.
			if (!pendingRefresh(entry)?.fallback && !overtaken(entry)) {
				const late = disputed || pulledDuring(confirmedRefresh(entry));
				const { base } = entry;
				edit(entry, entity, id, value);
				if (late && !sameWireValue(base, entry.base)) reload.add(entry);
			}
			// Validating a removal can retire the store. Nothing after it may apply.
			if (store.retired) return;
		}
	}
	// The live request checks deferred values. Edits and tags from the same
	// frame must not cancel that request or its recheck.
	if (deferred) for (const entry of deferred) reload.delete(entry);
	markChanged(tags, [...names, ...replaced], after, deferred);
	// A saved value of these records that is not in memory, and so not saved again now, is restored stale.
	if (names.size > 0) {
		invalidateSeeds(names);
		persisted?.invalidated([...names], after);
	}
	finish(reload, changed, names, after, tags, through ?? 0, deferred);

	/** Put or remove the record in a read the server ordered, which views do not cover. */
	function edit(
		entry: Entry,
		entity: Entity<any>,
		id: string,
		value: unknown,
		pending?: ReturnType<typeof pendingRefresh>,
	): void {
		// Only a load starts at its sequence. Two queued feed events may both
		// arrive before the first edit gets a sequence, but apply in order.
		const retained = entry.retained?.get(recordKey(entity, id));
		if (
			retained &&
			retained.seq > receivedAt &&
			// A write that confirmed the row is a change. One whose reply brought it is a load.
			(typeof retained.origin === 'object'
				? retained.origin !== retained.change
				: typeof retained.origin !== 'function')
		)
			return;
		const saved = pending?.fallback;
		const base = saved ? saved.value : entry.base;
		const replace = new Map<unknown, unknown>();
		for (const { entity: selected, source } of saved?.selected ?? selections(entry.read, base)) {
			if (selected.name !== entity.name) continue;
			if (!Array.isArray(source)) {
				if (entity.id(source) !== id) continue;
				// A single selected record has no shape for "absent", so the read reloads.
				if (value === null) {
					if (!pending) reload.add(entry);
					return;
				}
				replace.set(source, value);
				continue;
			}
			const at = source.findIndex((item) => entity.id(item) === id);
			if (at < 0) continue;
			const next = source.slice();
			if (value === null) next.splice(at, 1);
			else next[at] = value;
			replace.set(source, next);
		}
		if (replace.size === 0) return;
		const edited = rewrite(base, replace);
		const last = entry.lastEdit;
		const key = recordKey(entity, id);
		const edit = fallbackFrame(receivedAt === Infinity ? sequence() : receivedAt);
		if (!last || !earlier(last))
			entry.lastEdit = {
				...edit,
				key,
				value,
				previous: last?.key === key ? last.previous : last && { ...last, previous: undefined },
			};
		// An edit can finish validating after one received later.
		else if (last.key !== key && !earlier(last.previous))
			last.previous = { ...edit, key, value, previous: undefined };
		const receipt = (pending?.order ?? entry.failedRefresh)?.fallbackFrame;
		if (receipt) {
			receipt.editedAt = Math.max(receipt.editedAt, Math.min(receivedAt, sequence()));
			if (frame?.ordinal !== undefined && receivedAt !== receipt.receivedAt)
				receipt.editOrdinal = Math.max(receipt.editOrdinal, frame.ordinal);
		}
		if (pending) {
			pending.fallback = {
				value: edited,
				selected: selections(entry.read, edited),
				// A removed row was still covered by the original replacement.
				keys:
					saved?.keys ??
					(value === null && saved ? new Set(selectionKeys(saved.selected)) : undefined),
				edited: (saved?.edited ?? new Map<string, number>()).set(recordKey(entity, id), sequence()),
				receivedAt: saved?.receivedAt,
				seq: saved?.seq ?? entry.baseSeq,
				newer: saved?.newer ?? frameOrder(receivedAt, frame),
				feedAt: saved ? saved.feedAt : entry.feedAt,
			};
			if (process.env.NODE_ENV !== 'production') link(store, pending.fallback, reload);
			return;
		}
		// A custom output schema can constrain the whole array (for example its
		// minimum length). A removal from an entity's own list is always valid.
		if (value === null && entry.read.output !== entity.list) {
			const attempt = entry.attempt;
			let valid = false;
			try {
				// An in-place validator must not change rows the held list still shows.
				const checked = parse(entry.read.output, devalue.parse(devalue.stringify(edited)));
				// The cached value was already transformed. As with a seed, do not
				// adopt a second transformation or wait out of order for validation.
				if (checked instanceof Promise) void checked.catch(() => {});
				else valid = sameWireValue(checked, edited);
			} catch {
				// Only a live read can supply another validated value.
			}
			// A user validator can itself start a replacement or retire the store.
			if (store.retired || entry.attempt !== attempt || entry.base !== base) return;
			if (!valid) {
				reload.add(entry);
				return;
			}
		}
		rebase(entry, edited, true, reload);
		// A partial edit replaces only this projection, even if it reuses the original object.
		entry.retained?.delete(key);
		changed.push(entry);
	}
}
