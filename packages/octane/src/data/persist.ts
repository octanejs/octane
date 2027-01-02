/**
 * A persistent cache for a data store. The store saves each read's confirmed
 * value, and a view's confirmed rows, through a storage adapter, and on its
 * next start shows them with their age, like a server render's seed: a fresh
 * value needs no request and a stale one shows while it reloads. Nothing
 * pending is saved, so a restart never replays an edit the server refused.
 *
 * Invariants:
 * - Every value is encrypted with a key from the session, and every name the
 *   storage sees is a keyed hash (partition, key, version) or random (marks).
 *   People who share a browser can neither read nor list each other's values,
 *   and `retire()` clears the account's own.
 * - A value saved under another shape of its read's output schema, where the
 *   validator describes one, or another `version`, is discarded unread. One
 *   that fails validation when restored is discarded too.
 * - A saved value that a later write or `invalidate()` marked stale, in this
 *   session or another, is restored stale, though it was never loaded then:
 *   each tag and entity name keeps the time it was last marked, and each
 *   value the time it was saved and the names it holds.
 * - Saves are coalesced into one storage transaction per host task.
 * - A value waiting to be saved is restored from memory: storage holds an older one.
 * - A feed's cursor is saved with the stale marks, in one transaction, after
 *   the values the events before it changed. A restart resumes the feed from
 *   it, so a value saved after an event is never shown with that event lost.
 * - Each store saves the marks it knows as a record of its own, under a new name each
 *   time, and deletes the records they came from. So no tab erases what another one
 *   marked, and a restart reads them all.
 * - A durable write is in the journal before it is sent, and leaves it only
 *   once its outcome is known. A restart finds it there, shows its edit again
 *   and settles it by its receipt; it is never sent twice.
 * - The partition stays within its budget: after each save, expired values go
 *   first, then the least recently used, down to 90% of the budget. Values a
 *   mounted component is showing are never purged.
 */
import * as devalue from 'devalue';
import { onDataEvent, notify, type DataStorageEvent } from './observers.js';
import { clearHostTimeout, hostDateNow, postHostTask, setHostTimeout } from '../host-task.js';
import { decode, jsonExact, sameWireValue } from './codec.js';
import type { Read, StandardSchema, Write } from './contracts.js';

/** What the store keeps in memory about each saved value. */
export interface StoredMeta {
	readonly key: string;
	/** The length of the saved text, which stands in for its size. */
	readonly size: number;
	/** Wall-clock time the server's value was loaded, so its age survives a restart. */
	readonly savedAt: number;
	/** Wall-clock time after which the value is never shown; null when it never expires. */
	readonly expiresAt: number | null;
	readonly lastUsed: number;
	/** A hash of the read's `version` and output schema shape when it was saved. */
	readonly version: string;
}

/**
 * Where saved values live. Implement it to persist anywhere: IndexedDB, OPFS
 * or native storage. It only ever receives hashed names and encrypted values.
 */
export interface PersistentStorage {
	/** Every saved value's metadata in the partition. */
	index(partition: string): Promise<StoredMeta[]>;
	get(partition: string, key: string): Promise<string | undefined>;
	/**
	 * In one transaction, save each item's metadata, and its value when given,
	 * then delete `remove`.
	 */
	commit(
		partition: string,
		put: ReadonlyArray<{ readonly meta: StoredMeta; readonly value?: string }>,
		remove: readonly string[],
	): Promise<void>;
	clear(partition: string): Promise<void>;
}

/** What `budget` may base a size on. Browsers that hide a signal leave it undefined. */
export interface DeviceHints {
	/** Approximate device memory in gigabytes (`navigator.deviceMemory`). */
	readonly memory: number | undefined;
	/** Whether the user asked to reduce data use (`navigator.connection.saveData`). */
	readonly saveData: boolean;
	/** The origin's storage quota in bytes (`navigator.storage.estimate()`). */
	readonly quota: number | undefined;
}

/**
 * Key material: a random secret of at least 128 bits, never a password, or an
 * HKDF `CryptoKey` with `deriveKey` usage, which may be non-exportable, such
 * as a handle a worker keeps in IndexedDB.
 */
export type CacheKey = string | BufferSource | CryptoKey;

export interface PersistOptions {
	readonly storage: PersistentStorage;
	/** The account the store acts for; each account's values are kept apart. */
	readonly partition: string;
	/**
	 * Encrypts every saved value. Take it from the signed-in session, such as a
	 * per-user secret the server issues with it, so that only that user's
	 * session can read what it saved.
	 */
	readonly key: CacheKey | (() => CacheKey | Promise<CacheKey>);
	/** The most the partition may hold, in characters of saved text; `'auto'` sizes it by device. */
	readonly budget?: number | 'auto' | ((device: DeviceHints) => number);
	/**
	 * Milliseconds without a new value before the cache saves the values that
	 * changed, so a burst of replies or feed events is written once; never more
	 * than ten times this after the first. Default 50. With 0, values save on the
	 * next host task, as other changes do. `dispose()` saves what is waiting.
	 */
	readonly delay?: number;
	/**
	 * Keep these writes until their outcome is known, even across a restart.
	 * Each is saved before it is sent. After a restart its edit shows again
	 * while `receipt`, read with its operation ID, says whether the server
	 * applied it; the store then keeps or rolls back the edit, and never
	 * sends the write again. A create whose server assigns IDs needs `value`,
	 * the created record, in an applied receipt.
	 * Undeclared or incompatible writes get 30 days for a compatible build
	 * to recover them. After that, a restart checks their receipts before
	 * removing them. An applied write with unknown effects makes cached reads
	 * stale. An unavailable receipt keeps the entry for a later restart.
	 */
	readonly journal?: {
		readonly writes: ReadonlyArray<Write<any, any>>;
		readonly receipt: Read<{ operationId: string }, { applied: boolean; value?: unknown }>;
	};
}

/** A durable write as the journal keeps it: enough to show its edit again and look up its receipt. */
export interface Journaled {
	readonly id: string;
	readonly name: string;
	/** What the caller passed, which the write's schema validates again on recovery. */
	readonly raw: unknown;
	/** A later write to the record was confirmed, so the edit no longer shows. */
	readonly passed?: true;
}

/** What is stored. The journal is listed by hashed name, so an entry carries its submission order. */
type JournalEntry = Journaled & { order: [number, number] };

const MB = 1024 * 1024;

/**
 * 1 MB on devices with 2 GB of memory or less, 2 MB up to 4 GB, 5 MB above,
 * 2 MB where memory is hidden. Halved when the user saves data, and never more
 * than 1% of the quota.
 */
export function autoBudget(device: DeviceHints): number {
	const { memory, saveData, quota } = device;
	let budget = memory === undefined ? 2 * MB : memory <= 2 ? MB : memory <= 4 ? 2 * MB : 5 * MB;
	if (saveData) budget /= 2;
	return quota === undefined ? budget : Math.min(budget, quota / 100);
}

async function deviceHints(): Promise<DeviceHints> {
	const navigator = (globalThis as { navigator?: any }).navigator;
	let quota: number | undefined;
	try {
		quota = (await navigator?.storage?.estimate?.())?.quota;
	} catch {}
	return {
		memory: navigator?.deviceMemory,
		saveData: navigator?.connection?.saveData === true,
		quota,
	};
}

/** A saved value: the read's confirmed value and, for a view, the part of its order it held. */
export interface Stored {
	readonly value: unknown;
	readonly savedAt: number;
	readonly stale: boolean;
	readonly span: unknown;
	/** The read's tags and the entity names its value holds, which writes mark stale. */
	readonly tags: readonly string[];
}

/**
 * What persistence needs of a read: its `version` with its output schema's
 * shape, which a saved value must match, and how long a value lives. A tab
 * sharing an owner sends it in place of the read.
 */
export interface PersistedRead {
	readonly version: string;
	readonly expire: number;
}
const persistedReads = new WeakMap<Read<any, any>, PersistedRead>();
export function persistedRead(read: Read<any, any>): PersistedRead {
	let persisted = persistedReads.get(read);
	if (!persisted) {
		persisted = { version: `${read.version}\n${shape(read)}`, expire: read.expire };
		persistedReads.set(read, persisted);
	}
	return persisted;
}

/** A value to save, and the read it belongs to. */
export type Saving = {
	readonly stored: Stored;
	readonly read: PersistedRead;
	/**
	 * When the shared owner's request that read the value started, in a tab
	 * that shares one. The owner keeps the value of the newest, and none older
	 * than an erase, against which it dates a value no request read by
	 * `stored.savedAt`.
	 */
	readonly requestedAt?: number | undefined;
};

export interface Persistence {
	/** The saved value for `key`, unless it was saved for another shape of `read`. */
	restore(key: string, read: PersistedRead): Promise<(Stored & { revision: string }) | undefined>;
	/** Save a collected value, or collect it in the next host task. Null deletes it. */
	mark(key: string, saving?: Saving | null): void;
	/** Collect `key`'s marked value now, before its read is evicted, so it is saved, not deleted. */
	release(key: string): void;
	/**
	 * Drop a saved value that failed validation or expired, or, without a `revision`, one a feed
	 * replaced with `value`. That one is kept if it waits to be saved, as another tab may hold it.
	 */
	discard(key: string, revision?: string, value?: unknown): void;
	/**
	 * Save a durable write; resolves once it is stored, or once storage has failed.
	 * One that `passed` only marks its entry, with the next save, if that is still there.
	 */
	journal(write: Journaled): Promise<void>;
	/** Remove a write from the journal once its outcome is known. */
	unjournal(id: string): void;
	/**
	 * The writes a previous session left in the journal. A shared owner gives
	 * each write whose input it validated that `input`.
	 */
	recover(): Promise<Array<Journaled & { order: [number, number]; input?: unknown }>>;
	/** Values saved before now that hold one of these tags are restored stale. */
	invalidated(tags: readonly (string | null)[], at?: number): void;
	/** The cursor a feed last saved, by its key; null when there is none. */
	cursor(key: string): Promise<string | null>;
	/** Save a feed's cursor, after every value already marked to save. */
	keepCursor(key: string, cursor: string): void;
	/** Delete the saved value for `key`; rejects when storage fails. */
	forget(key: string): Promise<void>;
	/** Stop this instance without changing the durable partition. */
	dispose(): Promise<void>;
	/** Stop saving and clear the partition; rejects when storage fails. */
	clear(): Promise<void>;
}

const encoder = new TextEncoder();

/**
 * A cached value's text, as `encode` writes it (see codec.ts), with a view's span
 * bounds checked apart from its rows.
 */
function encodeStored(record: Stored & { at: number }): string {
	const bounds = record.span as { start: unknown; first: unknown; last: unknown } | null;
	// A view's span bounds are rows of its value, which the store compares by order, never by
	// identity, so JSON may repeat them: each is checked apart from the value.
	const exact =
		bounds !== null && typeof bounds === 'object'
			? jsonExact({ ...record, span: null }, new Set()) &&
				jsonExact(bounds.start, new Set()) &&
				jsonExact(bounds.first, new Set()) &&
				jsonExact(bounds.last, new Set())
			: jsonExact(record, new Set());
	return exact ? JSON.stringify(record) : devalue.stringify(record);
}

function decodeStored(text: string): Stored & { at: number } {
	return decode(text) as Stored & { at: number };
}

/** The engine's own codecs, where it has them (Node 24 does not): far faster on a large value. */
type NativeBase64 = {
	toBase64?(): string;
	constructor: { fromBase64?(text: string): Uint8Array<ArrayBuffer> };
};

function toBase64(bytes: Uint8Array): string {
	const native = bytes as unknown as NativeBase64;
	if (native.toBase64) return native.toBase64();
	let binary = '';
	// `apply` reads the chunk as an array; a spread walks its iterator, several times slower.
	for (let i = 0; i < bytes.length; i += 0x2000) {
		binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x2000) as unknown as number[]);
	}
	return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
	const { fromBase64 } = Uint8Array as NativeBase64['constructor'];
	if (fromBase64) return fromBase64(text);
	const binary = atob(text);
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

/**
 * Refuse key material shorter than 16 bytes (128 bits), which an attacker who
 * reads the cache could guess. A `CryptoKey` is taken as it is, and a key from
 * a function is checked once it resolves.
 */
export function checkCacheKey(key: PersistOptions['key']): void {
	if (typeof key === 'function' || (typeof CryptoKey === 'function' && key instanceof CryptoKey))
		return;
	const bytes =
		typeof key === 'string' ? encoder.encode(key).length : (key as BufferSource).byteLength;
	if (!(bytes >= 16))
		throw new Error(
			'octane/data: persist.key needs at least 16 bytes (128 bits) of random key material',
		);
}

/** AES-GCM for values and HMAC for names, both derived from the session's key with HKDF. */
async function createCipher(source: PersistOptions['key']) {
	// Name the getter's type: under bun-types, `CryptoKey` survives a `typeof` function check.
	const secret =
		typeof source === 'function' ? await (source as () => CacheKey | Promise<CacheKey>)() : source;
	// A short key leaves the cache in memory only, as an unreadable one does: nothing is sealed with it.
	checkCacheKey(secret);
	const base =
		secret instanceof CryptoKey
			? secret
			: await crypto.subtle.importKey(
					'raw',
					typeof secret === 'string' ? encoder.encode(secret) : secret,
					'HKDF',
					false,
					['deriveKey'],
				);
	const derive = (
		info: string,
		algorithm: AesKeyGenParams | HmacKeyGenParams,
		usages: KeyUsage[],
	) =>
		crypto.subtle.deriveKey(
			{ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info: encoder.encode(info) },
			base,
			algorithm,
			false,
			usages,
		);
	const [sealing, naming] = await Promise.all([
		derive('octane/data values', { name: 'AES-GCM', length: 256 }, ['encrypt', 'decrypt']),
		derive('octane/data names', { name: 'HMAC', hash: 'SHA-256' }, ['sign']),
	]);
	return {
		async name(text: string): Promise<string> {
			return toBase64(
				new Uint8Array(await crypto.subtle.sign('HMAC', naming, encoder.encode(text))),
			);
		},
		/** Encrypt `text`, bound to `name`, so a value moved to another key fails to open. */
		async seal(text: string, name: string): Promise<string> {
			const iv = crypto.getRandomValues(new Uint8Array(12));
			const sealed = await crypto.subtle.encrypt(
				{ name: 'AES-GCM', iv, additionalData: encoder.encode(name) },
				sealing,
				encoder.encode(text),
			);
			const bytes = new Uint8Array(12 + sealed.byteLength);
			bytes.set(iv);
			bytes.set(new Uint8Array(sealed), 12);
			return toBase64(bytes);
		},
		async open(text: string, name: string): Promise<string> {
			const bytes = fromBase64(text);
			const plain = await crypto.subtle.decrypt(
				{ name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: encoder.encode(name) },
				sealing,
				bytes.subarray(12),
			);
			return new TextDecoder().decode(plain);
		},
	};
}

/** The output schema's shape, where its validator describes one. */
export function shape(read: Read<any, any>): string {
	return schemaShape(read.output);
}

/** A schema's output shape, where its validator describes one. */
export function schemaShape(schema: StandardSchema<unknown, unknown> | undefined): string {
	try {
		return (
			JSON.stringify(schema?.['~standard'].jsonSchema?.output({ target: 'draft-2020-12' })) ?? ''
		);
	} catch {
		return '';
	}
}

export function createPersistence(
	options: PersistOptions,
	/** The value to save for `key`: null deletes it, undefined leaves the saved one. */
	collect: (key: string) => Saving | null | undefined,
	inUse: (key: string) => boolean,
): Persistence {
	const { storage } = options;
	let cipher!: Awaited<ReturnType<typeof createCipher>>;
	let partition = '';
	/** The journal is its own partition, which purging never touches. */
	let journalPartition = '';
	/** The journal's entries and their hashed names, by operation ID. */
	const journaled = new Map<string, { name: string; entry: JournalEntry }>();
	/** Breaks ties between writes journaled in the same millisecond. */
	let submitted = 0;
	const ended = new Set<string>();
	/** Journaled writes that a later one has passed, until their entries say so too. */
	const passed = new Set<string>();
	/** When each tag, or a read without a value, was last marked stale, kept in its own partition. */
	let marksPartition = '';
	const marks = new Map<string | null, number>();
	/** A logical timestamp keeps later invalidations distinct within one clock tick. */
	let markTime = 0;
	/** Each feed's last cursor, kept with the marks so both commit together. */
	const cursors = new Map<string, string>();
	let marksChanged = false;
	/** The records of marks that this store has read or written. Its next one replaces them. */
	let merged = new Set<string>();
	/** Saved values' metadata, by hashed name. */
	let metas = new Map<string, StoredMeta>();
	/** Recency changes keep content identity; a save creates a new identity. */
	const revisions = new WeakMap<StoredMeta, string>();
	function revisionOf(meta: StoredMeta): string {
		let revision = revisions.get(meta);
		if (revision === undefined) revisions.set(meta, (revision = crypto.randomUUID()));
		return revision;
	}
	function currentRevision(name: string, revision: string): StoredMeta | undefined {
		const meta = metas.get(name);
		return meta && revisions.get(meta) === revision ? meta : undefined;
	}
	/** Prepared cache writes survive a failed commit even if the source read is later evicted. */
	const prepared = new Map<string, { meta: StoredMeta; value?: string }>();
	/** Hashed names of keys seen this session, and the reverse. */
	const names = new Map<string, Promise<string>>();
	const owners = new Map<string, string>();
	const versions = new Map<string, Promise<string>>();
	let budget = Infinity;
	let cleared = false;
	let initialized = false;
	let closing: Map<string, Saving | null | undefined> | null = null;
	const dirty = new Set<string>();
	const touched = new Set<string>();
	const removed = new Set<string>();
	let scheduled = false;
	let retryTimer: unknown;
	/** The pending save of changed values, and when the first of them changed. */
	let quietTimer: unknown;
	let firstChange = 0;
	/**
	 * Changed values collected on the host task after they changed, as they were before the
	 * quiet window, while they wait for it: a read evicted in the meantime is saved, not removed.
	 */
	const collected = new SaveQueue();
	/** The values a flush is encrypting, which `restore` finds here until each is prepared. */
	const sealing = new SaveQueue();
	let collecting = false;
	const delay = Math.max(0, options.delay ?? 50);
	let writing: Promise<void> = Promise.resolve();

	const ready = (async () => {
		cipher = await createCipher(options.key);
		partition = await cipher.name(`partition\n${options.partition}`);
		journalPartition = await cipher.name(`journal\n${options.partition}`);
		marksPartition = await cipher.name(`marks\n${options.partition}`);
		const { budget: setting = 'auto' } = options;
		const [hints] = await Promise.all([
			typeof setting === 'number' ? undefined : deviceHints(),
			readMarks(),
		]);
		// After the marks: one for a single read is dropped if its value isn't listed.
		const index = await storage.index(partition);
		// After the list: a tab that is behind can save an older value, and then its cursor.
		const last = await storage.get(marksPartition, marksPartition);
		if (last !== undefined) await mergeMarks(marksPartition, last);
		budget =
			typeof setting === 'number' ? setting : (setting === 'auto' ? autoBudget : setting)(hints!);
		// Keys saved while the index loaded are newer than what it lists.
		for (const meta of index) if (!metas.has(meta.key)) metas.set(meta.key, meta);
		// Only what has expired: which values are in use is known once components ask for them.
		purge(hostDateNow(), Infinity);
		if (removed.size > 0 || marksChanged) schedule();
		initialized = true;
	})().catch(() => {
		// Storage that cannot be read, such as a private window's, or no key leaves the store in memory only.
		cleared = true;
	});

	/** Merge the marks that each store of this partition has saved. */
	async function readMarks(tries = 3): Promise<void> {
		const unread = (await storage.index(marksPartition)).filter(
			({ key }) => key !== marksPartition && !merged.has(key),
		);
		let replaced = false;
		await Promise.all(
			unread.map(async ({ key: name, savedAt }) => {
				merged.add(name);
				const saved = await storage.get(marksPartition, name);
				// A store saved again since the list was made. Its new record is not on it. One that
				// never stops saving must not keep this one from starting.
				if (saved === undefined && tries > 1) replaced = true;
				else await mergeMarks(name, saved, savedAt);
			}),
		);
		if (replaced) await readMarks(tries - 1);
	}

	/** Merge one record of marks, and the last save's cursors from the record that every save replaces. */
	async function mergeMarks(name: string, saved = '', savedAt = 0): Promise<void> {
		try {
			const record = devalue.parse(await cipher.open(saved, name));
			// Saved before cursors were, the record is the marks alone.
			const [savedMarks, savedCursors] = Array.isArray(record)
				? [record, []]
				: [record.marks, record.cursors];
			// Seed the logical clock before applying invalidations queued during startup.
			for (const [tag, at] of savedMarks) {
				marks.set(tag, Math.max(marks.get(tag) ?? 0, at));
				markTime = Math.max(markTime, at);
			}
			// Not the furthest cursor: a tab behind it can have saved a value without the events between.
			if (name === marksPartition)
				for (const [key, cursor] of savedCursors) if (!cursors.has(key)) cursors.set(key, cursor);
		} catch {
			// What it marked is unknown, so every value counts as marked. The next save deletes it.
			markTime = Math.max(markTime, savedAt, hostDateNow()) + 1;
			marks.set(null, markTime);
			marksChanged = true;
		}
	}

	function nameOf(key: string): Promise<string> {
		let name = names.get(key);
		if (!name) {
			name = cipher.name(`key\n${key}`).then((hashed) => {
				owners.set(hashed, key);
				return hashed;
			});
			names.set(key, name);
		}
		return name;
	}

	function versionOf(read: PersistedRead): Promise<string> {
		let version = versions.get(read.version);
		if (!version) versions.set(read.version, (version = cipher.name(`version\n${read.version}`)));
		return version;
	}

	function schedule(retry = false): void {
		if (!retry && retryTimer !== undefined) {
			clearHostTimeout(retryTimer);
			retryTimer = undefined;
		}
		if (scheduled || cleared || closing) return;
		scheduled = true;
		// The flush saves every changed value, including those waiting for quiet.
		if (quietTimer !== undefined) {
			clearHostTimeout(quietTimer);
			quietTimer = undefined;
		}
		postHostTask(() => {
			scheduled = false;
			const save = () => flush(!retry);
			writing = writing.then(save, save);
		});
	}

	/** Save changed values once `delay` passes without another, or ten of it after the first. */
	function scheduleValues(): void {
		// A hidden page's timers are clamped or frozen, and it may be discarded: save now.
		if (delay === 0 || document?.visibilityState === 'hidden') return schedule();
		if (scheduled || cleared || closing) return;
		if (!collecting) {
			collecting = true;
			postHostTask(() => {
				collecting = false;
				if (cleared || closing) return;
				for (const key of dirty) collected.collect(key, collect(key));
				dirty.clear();
			});
		}
		const now = hostDateNow();
		if (quietTimer === undefined) firstChange = now;
		else clearHostTimeout(quietTimer);
		quietTimer = setHostTimeout(
			() => {
				quietTimer = undefined;
				schedule();
			},
			Math.max(0, Math.min(delay, firstChange + delay * 10 - now)),
		);
	}

	/** Delete expired values, then the least recently used, until the partition fits. */
	function purge(now: number, limit = budget): void {
		let total = 0;
		for (const meta of metas.values()) total += meta.size;
		if (total <= limit && ![...metas.values()].some((meta) => expired(meta, now))) return;
		const order = [...metas.values()]
			.filter((meta) => !inUse(owners.get(meta.key) ?? ''))
			.sort((a, b) => Number(expired(b, now)) - Number(expired(a, now)) || a.lastUsed - b.lastUsed);
		for (const meta of order) {
			if (!expired(meta, now) && total <= limit * 0.9) break;
			total -= meta.size;
			metas.delete(meta.key);
			prepared.delete(meta.key);
			removed.add(meta.key);
		}
	}

	// Each externally scheduled save gets one delayed retry, including on an otherwise idle page.
	function retryOnce(mayRetry: boolean): void {
		if (!cleared && mayRetry) {
			if (retryTimer !== undefined) clearHostTimeout(retryTimer);
			retryTimer = setHostTimeout(() => {
				retryTimer = undefined;
				schedule(true);
			}, 100);
		}
	}

	async function sealed(key: string, text: string, now: number) {
		const value = await cipher.seal(text, key);
		const size = value.length;
		const meta = { key, size, savedAt: now, expiresAt: null, lastUsed: now, version: '' };
		return { meta, value };
	}

	/** A journal entry. An unreadable one has no trustworthy operation ID or receipt. */
	async function entryOf(name: string): Promise<JournalEntry | undefined> {
		try {
			const text = await storage.get(journalPartition, name);
			return text === undefined ? undefined : devalue.parse(await cipher.open(text, name));
		} catch {
			return undefined;
		}
	}

	async function flush(mayRetry: boolean): Promise<void> {
		await ready;
		// Marks for one read concern its saved copy, and go with it.
		if (marksChanged)
			for (const tag of [...marks.keys()])
				if (tag?.startsWith('\0') && !metas.has(await nameOf(tag.slice(1)))) marks.delete(tag);
		if (cleared) return;
		const now = hostDateNow();
		const at = Math.max(now, markTime);
		const keys = [...new Set([...collected.keys(), ...dirty])];
		// A key marked again since it was collected is collected afresh: its value is newer.
		// Disposal can end the source store while a prior key is encrypting.
		const saves = keys.map((key) =>
			closing?.has(key) ? closing.get(key) : dirty.has(key) ? collect(key) : collected.value(key),
		);
		keys.forEach((key, i) => {
			sealing.collect(key, saves[i]);
			if (saves[i] !== undefined && marks.delete(readMark(key))) marksChanged = true;
		});
		collected.clear();
		dirty.clear();
		// Later frames can arrive while encryption or storage is pending. Their
		// checkpoints belong to the next batch, with the values they changed.
		const checkpoint = marksChanged ? { marks: [...marks], cursors: [...cursors] } : null;
		marksChanged = false;
		const settled = [...ended];
		const marked = [...passed];
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i]!;
			const saving = saves[i];
			if (saving === undefined) continue;
			const name = await nameOf(key);
			if (saving === null) {
				prepared.delete(name);
				if (metas.delete(name)) removed.add(name);
				continue;
			}
			const { stored, read } = saving;
			// `at` is when the value was last known current, which marks are compared with.
			const value = await cipher.seal(encodeStored({ ...stored, at }), name);
			const meta: StoredMeta = {
				key: name,
				size: value.length,
				savedAt: stored.savedAt,
				expiresAt: read.expire === Infinity ? null : stored.savedAt + read.expire,
				lastUsed: now,
				version: await versionOf(read),
			};
			// Erased or replaced by a feed meanwhile.
			if (!sealing.has(key)) continue;
			metas.set(name, meta);
			removed.delete(name);
			prepared.set(name, { meta, value });
		}
		sealing.clear();
		for (const name of touched) {
			const meta = metas.get(name);
			if (meta && !prepared.has(name)) prepared.set(name, { meta });
		}
		touched.clear();
		purge(now);
		const remove = [...removed];
		removed.clear();
		const kept = [...prepared.values()];
		if (!cleared && (kept.length > 0 || remove.length > 0)) {
			try {
				await storage.commit(partition, kept, remove);
				prepared.clear();
			} catch {
				// Retry the encrypted values this checkpoint covers, without re-reading evicted entries.
				for (const name of remove) removed.add(name);
				if (checkpoint) marksChanged = true;
				retryOnce(mayRetry);
				return;
			}
		}
		if (!cleared && checkpoint) {
			const text = devalue.stringify(checkpoint);
			const own = crypto.randomUUID();
			// Every save replaces the first copy, so it has the last save's cursors. Older builds read only it.
			const put = await Promise.all([marksPartition, own].map((key) => sealed(key, text, now)));
			try {
				await storage.commit(marksPartition, put, [...merged]);
				merged = new Set([own]);
			} catch {
				marksChanged = true;
				retryOnce(mayRetry);
				return;
			}
		}
		if (!cleared && (settled.length > 0 || marked.length > 0)) {
			// A crash before the values and invalidations commit must still find the receipt.
			try {
				const put = [];
				for (const id of marked) {
					// Unknown here if an earlier owner journaled it. Settled meanwhile, it is gone.
					const name = await cipher.name(`write\n${id}`);
					const entry = journaled.get(id)?.entry ?? (await entryOf(name));
					if (entry)
						put.push(await sealed(name, devalue.stringify({ ...entry, passed: true }), now));
				}
				await storage.commit(journalPartition, put, settled);
				for (const name of settled) ended.delete(name);
				for (const id of marked) passed.delete(id);
			} catch {
				retryOnce(mayRetry);
			}
		}
	}

	function forget(name: string): void {
		prepared.delete(name);
		if (metas.delete(name)) removed.add(name);
		schedule();
	}

	// A hidden page may never run another task: save what is waiting now.
	const document = (globalThis as { document?: Document }).document;
	const hidden = () => {
		if (document!.visibilityState === 'hidden' && !cleared) {
			const save = () => flush(true);
			writing = writing.then(save, save);
		}
	};
	document?.addEventListener('visibilitychange', hidden);

	function stop(): void {
		cleared = true;
		clearHostTimeout(retryTimer);
		clearHostTimeout(quietTimer);
		quietTimer = undefined;
		collected.clear();
		sealing.clear();
		document?.removeEventListener('visibilitychange', hidden);
		metas = new Map();
		prepared.clear();
		marks.clear();
		cursors.clear();
		dirty.clear();
		touched.clear();
		removed.clear();
		closing?.clear();
	}

	/** Leave out a value not yet stored, so neither a restore nor the next save finds it. */
	function drop(key: string): void {
		dirty.delete(key);
		collected.delete(key);
		sealing.delete(key);
	}

	return {
		async restore(key, read) {
			await ready;
			if (cleared) return undefined;
			let pending = collected.pending(key, read);
			if (pending === undefined) pending = sealing.pending(key, read);
			if (pending !== undefined) return pending ?? undefined;
			const name = await nameOf(key);
			const meta = metas.get(name);
			if (!meta) return undefined;
			const revision = revisionOf(meta);
			if (meta.version !== (await versionOf(read)) || expired(meta, hostDateNow())) {
				if (currentRevision(name, revision)) forget(name);
				return undefined;
			}
			const text =
				prepared.get(name)?.value ?? (await storage.get(partition, name).catch(() => undefined));
			if (cleared || text === undefined) return undefined;
			try {
				const stored = decodeStored(await cipher.open(text, name));
				// Purging reads this order, so it must see the use now, not after the next save.
				const current = currentRevision(name, revision);
				if (!current) return undefined;
				const seen = { ...current, lastUsed: hostDateNow() };
				metas.set(name, seen);
				revisions.set(seen, revision);
				touched.add(name);
				schedule();
				const marked =
					(marks.get(null) ?? 0) > stored.at ||
					[readMark(key), ...stored.tags].some((tag) => (marks.get(tag) ?? 0) > stored.at);
				return { ...stored, stale: marked || stored.stale, revision };
			} catch {
				if (currentRevision(name, revision)) forget(name);
				return undefined;
			}
		},
		mark(key, saving) {
			if (saving === undefined) dirty.add(key);
			else collected.collect(key, saving);
			scheduleValues();
		},
		release(key) {
			if (dirty.delete(key)) collected.collect(key, collect(key));
		},
		discard(key, revision, value) {
			// The stored copy goes either way: another version of the read may own it.
			if (revision === undefined && !collected.holds(key, value) && !sealing.holds(key, value))
				drop(key);
			void ready.then(async () => {
				const name = await nameOf(key);
				if (!cleared && (revision === undefined || currentRevision(name, revision))) forget(name);
			});
		},
		journal(write) {
			if (write.passed) {
				passed.add(write.id);
				schedule();
				return writing;
			}
			const saving = writing.then(async () => {
				await ready;
				if (cleared) return;
				const name = await cipher.name(`write\n${write.id}`);
				const entry: JournalEntry = { ...write, order: [hostDateNow(), ++submitted] };
				const put = [await sealed(name, devalue.stringify(entry), hostDateNow())];
				await storage.commit(journalPartition, put, []);
				journaled.set(write.id, { name, entry });
			});
			// A write is still sent when storage fails; it is only not durable.
			writing = saving.catch(() => {});
			return writing;
		},
		unjournal(id) {
			const name = journaled.get(id)?.name;
			journaled.delete(id);
			passed.delete(id);
			const end = (name: string) => (ended.add(name), schedule());
			if (name !== undefined) end(name);
			// Journaled by an earlier owner of the partition, such as a data worker that crashed.
			else void ready.then(async () => cleared || end(await cipher.name(`write\n${id}`)));
		},
		async recover() {
			await ready;
			if (cleared) return [];
			const writes: JournalEntry[] = [];
			const metas = await storage.index(journalPartition).catch(() => []);
			for (const { key: name } of metas) {
				const entry = await entryOf(name);
				if (!entry) continue;
				journaled.set(entry.id, { name, entry });
				writes.push(entry);
			}
			return writes.sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1]);
		},
		forget(key) {
			drop(key);
			// After any save already under way, which may hold the value.
			const forgetting = writing.then(async () => {
				await ready;
				if (cleared) return;
				const name = await nameOf(key);
				metas.delete(name);
				prepared.delete(name);
				touched.delete(name);
				// If this fails, the next save deletes the value, and only then its mark.
				removed.add(name);
				await storage.commit(partition, [], [name]);
				removed.delete(name);
				if (marks.delete(readMark(key))) {
					marksChanged = true;
					schedule();
				}
			});
			writing = forgetting.catch(() => {});
			return forgetting;
		},
		invalidated(tags, at) {
			collected.invalidate(tags, at);
			sealing.invalidate(tags, at);
			void ready.then(() => {
				if (cleared) return;
				// A later invalidation must outrank earlier saves, even in the same millisecond.
				markTime = Math.max(markTime + 1, hostDateNow() + 1);
				for (const tag of tags) marks.set(tag, markTime);
				marksChanged = true;
				schedule();
			});
		},
		async cursor(key) {
			await ready;
			return cleared ? null : (cursors.get(key) ?? null);
		},
		keepCursor(key, cursor) {
			cursors.set(key, cursor);
			marksChanged = true;
			schedule();
		},
		dispose() {
			if (!initialized) {
				stop();
				return writing;
			}
			closing ??= new Map([...dirty].map((key) => [key, collect(key)] as const));
			const finishing = writing.then(() => flush(false)).finally(stop);
			writing = finishing.catch(() => {});
			return finishing;
		},
		clear() {
			stop();
			// After any save already under way, so the clear is the last write.
			const clearing = writing
				.then(() => ready)
				.then(async () => {
					if (partition) {
						await Promise.all(
							[partition, journalPartition, marksPartition].map((name) => storage.clear(name)),
						);
					}
				});
			writing = clearing.catch(() => {});
			return clearing;
		},
	};
}

/** The name one read is marked stale under, apart from the app's tags. */
export const readMark = (key: string) => `\0${key}`;

/** Without a request date, a wall-clock tie is ambiguous, as it is for an erase. */
export function saveTime(saving: Saving): number {
	return saving.requestedAt ?? saving.stored.savedAt;
}

type SaveMark = { order: number; at: number; earlier: SaveMark | undefined };

/** Check a snapshot against changes since collection without visiting other queued reads. */
export class SaveQueue extends Map<string, { saving: Saving | null | undefined; order: number }> {
	private order = 0;
	private readonly marks = new Map<string | null, SaveMark>();

	collect(key: string, saving: Saving | null | undefined): void {
		this.set(key, { saving, order: this.order });
	}

	invalidate(tags: readonly (string | null)[], at = Infinity): void {
		if (!this.size) return;
		const order = ++this.order;
		for (const tag of tags) {
			// A delayed event can have an earlier cutoff than a mark already in this batch.
			let earlier = this.marks.get(tag);
			while (earlier && earlier.at <= at) earlier = earlier.earlier;
			this.marks.set(tag, { order, at, earlier });
		}
	}

	value(key: string): Saving | null | undefined {
		const { saving, order } = this.get(key)!;
		if (!saving || saving.stored.stale || order === this.order) return saving;
		const at = saveTime(saving);
		const marked = (tag: string | null) => {
			for (let mark = this.marks.get(tag); mark && mark.order > order; mark = mark.earlier) {
				if (mark.at >= at) return true;
			}
			return false;
		};
		return marked(null) || [readMark(key), ...saving.stored.tags].some(marked)
			? { ...saving, stored: { ...saving.stored, stale: true } }
			: saving;
	}

	/**
	 * What a restore shows of a value not yet stored: null when it must show nothing, undefined
	 * when storage decides, as for another version. It has no stored copy to discard, so its
	 * revision matches none.
	 */
	pending(key: string, read: PersistedRead): (Stored & { revision: string }) | null | undefined {
		const saving = this.has(key) ? this.value(key) : undefined;
		if (!saving) return saving;
		return saving.read.version === read.version ? { ...saving.stored, revision: '' } : undefined;
	}

	/** Whether `value` is what waits to be saved for `key`. */
	holds(key: string, value: unknown): boolean {
		const saving = this.get(key)?.saving;
		return !!saving && sameWireValue(saving.stored.value, value);
	}

	override delete(key: string): boolean {
		const deleted = super.delete(key);
		if (deleted && !this.size) this.marks.clear();
		return deleted;
	}

	override clear(): void {
		super.clear();
		this.marks.clear();
	}
}

const expired = (meta: StoredMeta, now: number) => meta.expiresAt !== null && meta.expiresAt <= now;

/** A storage adapter in memory, for tests and for hosts without persistent storage. */
export function memoryStorage(): PersistentStorage {
	const partitions = new Map<string, Map<string, { meta: StoredMeta; value: string }>>();
	const of = (partition: string) => {
		let items = partitions.get(partition);
		if (!items) partitions.set(partition, (items = new Map()));
		return items;
	};
	return {
		index: async (partition) => [...of(partition).values()].map(({ meta }) => meta),
		get: async (partition, key) => of(partition).get(key)?.value,
		async commit(partition, put, remove) {
			const items = of(partition);
			for (const { meta, value } of put) {
				const previous = items.get(meta.key);
				if (value !== undefined) items.set(meta.key, { meta, value });
				else if (previous) items.set(meta.key, { meta, value: previous.value });
			}
			for (const key of remove) items.delete(key);
		},
		async clear(partition) {
			partitions.delete(partition);
		},
	};
}

export const request = <T>(target: IDBRequest<T>) =>
	new Promise<T>((resolve, reject) => {
		target.onsuccess = () => resolve(target.result);
		target.onerror = () => reject(target.error);
	});

export const done = (transaction: IDBTransaction) =>
	new Promise<void>((resolve, reject) => {
		transaction.oncomplete = () => resolve();
		transaction.onerror = transaction.onabort = () => reject(transaction.error);
	});

/**
 * A storage adapter over IndexedDB: one database, with metadata and values in
 * separate stores so the index loads without reading any value.
 */
export function indexedDBStorage(
	options: {
		name?: string;
		/** @internal */
		readonly [onDataEvent]?: ((event: DataStorageEvent) => void) | undefined;
	} = {},
): PersistentStorage {
	const observe = options[onDataEvent];
	let database: Promise<IDBDatabase> | undefined;
	const open = () =>
		(database ??= (() => {
			const opening = indexedDB.open(options.name ?? 'octane-data', 1);
			opening.onupgradeneeded = () => {
				opening.result.createObjectStore('meta');
				opening.result.createObjectStore('value');
			};
			return request(opening);
		})());
	// Array keys sort after strings, so `[partition, []]` bounds every `[partition, key]`.
	const range = (partition: string) => IDBKeyRange.bound([partition], [partition, []]);
	return {
		async index(partition) {
			try {
				const db = await open();
				const result = request(db.transaction('meta').objectStore('meta').getAll(range(partition)));
				if (!observe) return result;
				return await result;
			} catch (error) {
				if (observe) notify(observe, 'storage_index_failed');
				throw error;
			}
		},
		async get(partition, key) {
			try {
				const db = await open();
				const result = request(db.transaction('value').objectStore('value').get([partition, key]));
				if (!observe) return result;
				const value = await result;
				notify(observe, value === undefined ? 'storage_get_empty' : 'storage_get_found');
				return value;
			} catch (error) {
				if (observe) notify(observe, 'storage_get_failed');
				throw error;
			}
		},
		async commit(partition, put, remove) {
			try {
				const db = await open();
				const transaction = db.transaction(['meta', 'value'], 'readwrite');
				const meta = transaction.objectStore('meta');
				const value = transaction.objectStore('value');
				for (const item of put) {
					meta.put(item.meta, [partition, item.meta.key]);
					if (item.value !== undefined) value.put(item.value, [partition, item.meta.key]);
				}
				for (const key of remove) {
					meta.delete([partition, key]);
					value.delete([partition, key]);
				}
				const result = done(transaction);
				if (!observe) return result;
				await result;
				notify(observe, 'storage_commit_succeeded');
			} catch (error) {
				if (observe) notify(observe, 'storage_commit_failed');
				throw error;
			}
		},
		async clear(partition) {
			const db = await open();
			const transaction = db.transaction(['meta', 'value'], 'readwrite');
			transaction.objectStore('meta').delete(range(partition));
			transaction.objectStore('value').delete(range(partition));
			return done(transaction);
		},
	};
}
