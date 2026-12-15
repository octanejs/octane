// Client cache keys and results are shared by DOM and host-neutral renderers.
// Nothing here requires a document, a DOM scheduler or a server request.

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

// Only cache misses run user code. Keep the diagnostic on the cache side
// so an application that uses hooks alone can drop its formatter.
export let rejectCachedHook: (() => never) | undefined;

// Native runtimes do not ship the DOM diagnostic catalog or require process.env.
function invalidNativeHook(): never {
	throw new Error('Hooks cannot run inside cache(). A cache hit skips the function body.');
}

export function compute(fn: Fn, args: unknown[], invalidHook = invalidNativeHook): Entry {
	const previous = rejectCachedHook;
	rejectCachedHook = invalidHook;
	try {
		return { threw: false, value: fn.apply(null, args) };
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
	} finally {
		rejectCachedHook = previous;
	}
}

// A wrapper imported from octane can run under a native renderer too. Read
// its owner lazily, without loading either renderer into the other one.
export let universalCacheScope: (() => object | undefined) | undefined;
export function registerUniversalCacheScope(scope: () => object | undefined): void {
	universalCacheScope = scope;
}

let scopes: WeakMap<object, Cache> | undefined;

export function wrapCache<F extends (...args: never[]) => unknown>(
	fn: F,
	read: (fn: Fn, args: unknown[]) => unknown,
): F {
	scopes ??= new WeakMap();
	return ((...args: never[]) => read(fn, args)) as F;
}

function scopeCache(scope: object): Cache {
	let storage = scopes!.get(scope);
	if (!storage) scopes!.set(scope, (storage = new WeakMap()));
	return storage;
}

export function carryCache(from: object, to: object): void {
	// Another root in the batch can populate the cache after this one suspends.
	if (scopes) scopes.set(to, scopeCache(from));
}

export function readScoped(
	scope: object,
	fn: Fn,
	args: unknown[],
	evaluate: (fn: Fn, args: unknown[]) => Entry = compute,
): unknown {
	const node = lookup(scopeCache(scope), fn, args, true)!;
	let entry = node.entry;
	if (!entry || entry.expired) node.entry = entry = evaluate(fn, args);
	if (entry.threw) throw entry.value;
	return entry.value;
}

/** Client cache entries have no abortable request lifetime. */
export function cacheSignal(): AbortSignal | null {
	return null;
}
