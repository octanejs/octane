export type Fn = (...args: any[]) => any;
export type Cache = WeakMap<Fn, Node>;
interface Node {
	objects?: WeakMap<object, Node>;
	primitives?: Map<unknown, Node>;
	entry?: Entry;
}
export interface Entry {
	threw: boolean;
	value: unknown;
	expired?: boolean;
}

// Key by the original function and every argument, including arity. Probing
// another render must not populate it with empty paths on a miss.
export function lookup(storage: Cache, fn: Fn, args: unknown[], create = false): Node | undefined {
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

export function find(storage: Cache, fn: Fn, args: unknown[]): Entry | undefined {
	const entry = lookup(storage, fn, args)?.entry;
	return entry?.expired ? undefined : entry;
}

export function compute(
	fn: Fn,
	args: unknown[],
	invoke?: (fn: Fn, args: unknown[]) => unknown,
): Entry {
	try {
		return { threw: false, value: invoke ? invoke(fn, args) : fn.apply(null, args) };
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

// Only this revocable cell, not the renderer or its request, follows async
// work. Undefined is unused; null means the request has already finished.
export interface RequestCache {
	entries: Cache | null | undefined;
}

export interface CacheStorage {
	getStore(): RequestCache | undefined;
	run<T>(request: RequestCache | undefined, fn: () => T): T;
}

// A shared function can be imported from a different bundle than the
// renderer. The innermost pass owns it, even across ESM and CommonJS.
export const CACHE_CONTEXT = /* @__PURE__ */ Symbol.for('octane.cache.context');
export const cacheHost = globalThis as typeof globalThis & {
	[CACHE_CONTEXT]?: {
		// Undefined outside a pass, null when async storage owns this pass.
		current: RequestCache | null | undefined;
		storage: CacheStorage | undefined;
		// Synchronous hook restriction shared by both wrappers and renderer copies.
		inCachedCall: boolean;
	};
};

// Synchronous SSR can be nested in a client render. Conversely a client
// render can run in an async continuation that inherited a server request.
export function requestCache(allowAsync = true): Cache | undefined {
	const context = cacheHost[CACHE_CONTEXT];
	if (!context || (!allowAsync && context.current === undefined)) return;
	// A bound callback can restore another request (or no request at all)
	// while a render is on the stack. Only storage-less passes use current.
	const request = context.storage?.getStore() ?? context.current;
	if (request && request.entries !== null) {
		if (!request.entries) request.entries = new WeakMap();
		return request.entries;
	}
}

function callRequestFunction(fn: Fn, args: unknown[]): unknown {
	const context = cacheHost[CACHE_CONTEXT]!;
	const previous = context.inCachedCall;
	context.inCachedCall = true;
	try {
		return fn.apply(null, args);
	} finally {
		context.inCachedCall = previous;
	}
}

export function readRequest(storage: Cache, fn: Fn, args: unknown[]): unknown {
	const node = lookup(storage, fn, args, true)!;
	let entry = node.entry;
	if (!entry || entry.expired) node.entry = entry = compute(fn, args, callRequestFunction);
	if (entry.threw) throw entry.value;
	return entry.value;
}
