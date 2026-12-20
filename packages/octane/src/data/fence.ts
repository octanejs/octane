import { done, request } from './persist.js';

/** A pending grant admits no replica while the previous generation's cache is cleared. */
export interface FenceRecord {
	readonly account: string | null;
	readonly generation: number;
	readonly pending?: boolean;
}

/** Trusted storage for the owner's account records. */
export interface FenceStorage {
	/** Cache namespace shared by these owners. Change it if generations start over. */
	readonly namespace: string;
	/**
	 * Keep the modes separate. After a generation changes, notify every other
	 * connection to that record, including when the new grant is still pending.
	 */
	connect(
		mode: 'explicit' | 'legacy',
		notify: (generation: number) => void,
	): {
		/**
		 * Read the record. If supplied, run update synchronously against it in
		 * the same transaction. Undefined leaves it unchanged. Return the
		 * committed record, or reject without writing if the update fails.
		 */
		transact(
			update?: (record: FenceRecord | undefined) => FenceRecord | undefined,
		): Promise<FenceRecord | undefined>;
	};
}

/** Share this instance between owners in one host. Replacing it forgets all grants. */
export function createMemoryFenceStorage(): FenceStorage {
	const records = new Map<string, FenceRecord>();
	const listeners = new Map<WeakRef<(generation: number) => void>, string>();
	let namespace: string | undefined;
	return {
		get namespace() {
			return (namespace ??= crypto.randomUUID());
		},
		connect(mode, notify) {
			// A host can outlive many owners. Only the connection keeps its listener alive.
			for (const ref of listeners.keys()) if (!ref.deref()) listeners.delete(ref);
			listeners.set(new WeakRef(notify), mode);
			return {
				async transact(update) {
					const current = records.get(mode);
					const next = update?.(current);
					if (!next) return current;
					records.set(mode, next);
					if (next.generation !== current?.generation) {
						for (const [ref, otherMode] of listeners) {
							const peer = ref.deref();
							if (!peer) listeners.delete(ref);
							else if (otherMode === mode && peer !== notify)
								queueMicrotask(() => peer(next.generation));
						}
					}
					return next;
				},
			};
		},
	};
}

let discardedChannels: FinalizationRegistry<BroadcastChannel> | undefined;

function closeDiscardedChannel(channel: BroadcastChannel) {
	channel.close();
}

/**
 * The browser keeps a listening channel alive, so its handler must not hold the
 * owner. Bind this instead of returning a closure: minifiers inline a closure's
 * factory into `browserFence`, where the handler would share a scope with `peer`.
 */
function notifyPeer(
	ref: WeakRef<{ notify: (generation: number) => void }>,
	{ data }: MessageEvent<number>,
) {
	ref.deref()?.notify(data);
}

/** Keep the existing database and channel names so older workers see the same grants. */
export const browserFence: FenceStorage['connect'] = (mode, notify) => {
	const suffix = mode === 'explicit' ? '-explicit' : '';
	const channel = new BroadcastChannel(`octane-data:account${suffix}`);
	const peer = { channel, notify };
	channel.onmessage = notifyPeer.bind(null, new WeakRef(peer));
	(discardedChannels ??= new FinalizationRegistry(closeDiscardedChannel)).register(peer, channel);
	return {
		async transact(update) {
			const opening = indexedDB.open(`octane-data-account${suffix}`, 1);
			opening.onupgradeneeded = () => opening.result.createObjectStore('account');
			const database = await request(opening);
			try {
				const transaction = database.transaction('account', update ? 'readwrite' : 'readonly');
				const store = transaction.objectStore('account');
				const current: FenceRecord | undefined = await request(store.get(0));
				if (!update) return current;
				const next = update(current);
				if (next) store.put(next, 0);
				await done(transaction);
				// An in-flight write keeps its peer alive through the broadcast.
				if (next && next.generation !== current?.generation)
					peer.channel.postMessage(next.generation);
				return next ?? current;
			} finally {
				database.close();
			}
		},
	};
};
