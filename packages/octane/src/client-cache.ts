import { atCommit } from './runtime/commit.js';
import {
	callCachedFunction,
	installClientCache,
	SCHEDULED_VISIBILITY_DRIVER,
} from './runtime/drivers.js';
import { ACTIVE_TRANSITION_ACTION_BATCH } from './runtime/engine.js';
import { CURRENT_BLOCK, ROOT_RENDER_TRANSACTION } from './runtime/render.js';
import {
	onTransitionBatchFinished,
	rootTransitionBatch,
	transitionActionBatchForUpdate,
} from './runtime/transitions.js';
import type {
	Block,
	RootRenderOwner,
	RootRenderTransaction,
	TransitionActionBatch,
} from './runtime/types.js';

type Fn = (...args: any[]) => any;
type Cache = WeakMap<Fn, Node>;
interface Node {
	objects?: WeakMap<object, Node>;
	primitives?: Map<unknown, Node>;
	entry?: Entry;
}
interface Entry {
	threw: boolean;
	value: unknown;
	expired?: boolean;
}

// Key by the original function and every argument, including arity. Probing
// another render must not populate it with empty paths on a miss.
function lookup(storage: Cache, fn: Fn, args: unknown[], create = false): Node | undefined {
	let node = storage.get(fn);
	if (!node && create) storage.set(fn, (node = {}));
	for (const arg of args) {
		if (!node) break;
		const weak = typeof arg === 'function' || (typeof arg === 'object' && arg !== null);
		let children = weak ? node.objects : node.primitives;
		if (!children && create) {
			children = weak ? (node.objects = new WeakMap()) : (node.primitives = new Map());
		}
		node = children?.get(arg as object);
		if (!node && create) children!.set(arg as object, (node = {}));
	}
	return node;
}

function find(storage: Cache, fn: Fn, args: unknown[]): Entry | undefined {
	const entry = lookup(storage, fn, args)?.entry;
	return entry?.expired ? undefined : entry;
}

// Only a pending root or transition is visible to other renders. A committed
// fallback and a hidden Activity keep their storage privately until reveal.
const pending = new Map<object, Cache>();
const scheduled = new WeakMap<RootRenderOwner, Cache>();
const renders = new WeakMap<RootRenderTransaction, Cache>();
const held = new WeakMap<object, Cache>();
let preload: Cache | undefined;

function transitionCache(batch: TransitionActionBatch): Cache {
	const root = rootTransitionBatch(batch);
	let storage = pending.get(root);
	if (!storage) {
		pending.set(root, (storage = new WeakMap()));
		onTransitionBatchFinished(root, () => pending.delete(root));
	}
	return storage;
}

function renderBatch(transaction: RootRenderTransaction) {
	return ACTIVE_TRANSITION_ACTION_BATCH ?? transaction.batches?.[0];
}

function renderCache(transaction: RootRenderTransaction): Cache {
	let storage = renders.get(transaction);
	if (!storage) {
		const batch = renderBatch(transaction);
		storage = batch ? transitionCache(batch) : (pending.get(transaction.owner) ?? new WeakMap());
		renders.set(transaction, storage);
	}
	return storage;
}

function outsideCache(): Cache {
	const batch = transitionActionBatchForUpdate();
	if (batch) return transitionCache(batch);
	if (preload) return preload;
	const storage: Cache = (preload = new WeakMap());
	queueMicrotask(() => {
		if (preload === storage) preload = undefined;
	});
	return storage;
}

function releaseBoundary(boundary: object): void {
	held.delete(boundary);
}

const driver = {
	schedule(owner: RootRenderOwner) {
		const batch = transitionActionBatchForUpdate();
		const storage = batch ? transitionCache(batch) : preload;
		if (storage) scheduled.set(owner, storage);
	},
	// Only the scheduled render can claim a preload. A detached Suspense
	// retry on the same root may open and close its own transaction first.
	claim(transaction: RootRenderTransaction) {
		// A resumed adoption already owns the suspended root's cache.
		if (transaction.hydrating && pending.has(transaction.owner)) return;
		const storage =
			scheduled.get(transaction.owner) ?? (renderBatch(transaction) ? undefined : preload);
		if (!storage) return;
		scheduled.delete(transaction.owner);
		if (!renders.has(transaction)) renders.set(transaction, storage);
	},
	suspend(transaction: RootRenderTransaction) {
		pending.set(transaction.owner, renderCache(transaction));
	},
	layout(transactions: RootRenderTransaction[], active: boolean) {
		for (const transaction of transactions) {
			const storage = renders.get(transaction);
			if (storage && active) pending.set(transaction, storage);
			else pending.delete(transaction);
		}
	},
	release(owner: RootRenderOwner, commit?: RootRenderTransaction) {
		// The empty commit of a queued first mount precedes the actual render.
		if (commit && owner.current?.pending && !owner.current.mounted) return;
		pending.delete(owner);
		// Urgent readers can share the preload through the whole flush. A
		// follow-up scheduled from another root's cleanup owns a separate entry.
		const transaction = commit ?? owner.transaction;
		if (preload && transaction && renders.get(transaction) === preload) preload = undefined;
		if (!commit) scheduled.delete(owner);
	},
	hold(boundary: object) {
		if (ROOT_RENDER_TRANSACTION && !held.has(boundary))
			held.set(boundary, renderCache(ROOT_RENDER_TRANSACTION));
	},
	reveal(boundary: object) {
		if (held.has(boundary)) atCommit(releaseBoundary, boundary);
	},
};

function compute(fn: Fn, args: unknown[]): Entry {
	try {
		return { threw: false, value: callCachedFunction(fn, args) };
	} catch (value) {
		const entry: Entry = { threw: true, value };
		// A thrown wakeable asks the renderer to retry the function. A returned
		// promise is the result itself and must remain stable through settlement.
		if (value != null && typeof (value as PromiseLike<unknown>).then === 'function') {
			const expire = () => {
				entry.expired = true;
			};
			(value as PromiseLike<unknown>).then(expire, expire);
		}
		return entry;
	}
}

function read(fn: Fn, args: unknown[]): unknown {
	const transaction = ROOT_RENDER_TRANSACTION;
	let own = transaction ? renderCache(transaction) : CURRENT_BLOCK ? undefined : outsideCache();
	let holders: Cache[] | undefined;
	for (
		let block: Block | null = SCHEDULED_VISIBILITY_DRIVER ? CURRENT_BLOCK : null;
		block;
		block = block.parentBlock
	) {
		const activity = block.rare?.activitySlot;
		const slot = block.rare?.trySlot;
		const boundary = activity ?? (slot?.tryBlock === block ? slot : null);
		if (!boundary) continue;
		let storage = held.get(boundary);
		if (activity?.hidden) {
			if (!storage) held.set(boundary, (storage = new WeakMap()));
			own = undefined;
		}
		if (storage) (holders ??= []).push(storage);
	}

	let entry = own && find(own, fn, args);
	let fromHolder: Entry | undefined;
	if (holders) {
		for (const storage of holders) {
			fromHolder = find(storage, fn, args);
			if (fromHolder) break;
		}
	}
	if (!entry) {
		entry = fromHolder;
		// A detached retry can borrow a queued entry without consuming the update.
		if (!entry && transaction) {
			const queued = scheduled.get(transaction.owner);
			if (queued) entry = find(queued, fn, args);
			// A root can be rendering a transition before it records its first batch.
			if (
				!entry &&
				preload &&
				own &&
				own !== preload &&
				CURRENT_BLOCK?.currentRenderMode !== 'transition' &&
				!renderBatch(transaction)
			)
				entry = find(preload, fn, args);
		}
		if (!entry) {
			for (const storage of pending.values()) {
				entry = find(storage, fn, args);
				if (entry) break;
			}
		}
		if (!entry) entry = compute(fn, args);
		if (own) lookup(own, fn, args, true)!.entry = entry;
	}
	// A miss seeds all enclosing holders. Never promote an inner hit into
	// another boundary that happened to suspend in the same commit.
	if (holders && !fromHolder) {
		for (const storage of holders) lookup(storage, fn, args, true)!.entry = entry;
	}
	if (entry.threw) throw entry.value;
	return entry.value;
}

/** Share a result across pending client work and its Suspense retries. */
export function cache<F extends (...args: never[]) => unknown>(fn: F): F {
	installClientCache(driver);
	return ((...args: never[]) =>
		typeof window === 'undefined' ? fn.apply(null, args) : read(fn, args)) as F;
}

/** Client cache entries have no abortable request lifetime. */
export function cacheSignal(): AbortSignal | null {
	return null;
}
