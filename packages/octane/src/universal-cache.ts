import { type Cache, type Entry, type Fn, compute, find, lookup } from './function-cache.js';

// A render's replay entries travel with it across slices and retries. Only
// cache consumers need storage; nothing is added to component owners.
let caches: WeakMap<object, Cache> | undefined;
export let universalCacheScope: object | null = null;
export let universalCacheBatch: object | null = null;
export let cachedCallScope: object | undefined;

export function enableUniversalCache(): void {
	if (!caches) caches = new WeakMap();
}

export function setUniversalCacheScope(
	scope: object | null,
	batch: object | null = null,
): object | null {
	const previous = universalCacheScope;
	universalCacheScope = scope;
	universalCacheBatch = batch;
	return previous;
}

// The browser renderer can share preloads and pending work without importing
// its scheduler (or assuming a DOM environment) in a native application.
interface BrowserCaches {
	transition(): Cache | undefined;
	preload(): Cache | undefined;
}
let browser: BrowserCaches | undefined;

export function installBrowserCaches(driver: BrowserCaches): void {
	browser = driver;
}

// Only a pending root is public. Once a fallback commits, its replay key
// keeps the result private. Native renders without a transition stay local.
export const pending = /* @__PURE__ */ new Map<object, Cache>();

export function findPending(fn: Fn, args: unknown[]): Entry | undefined {
	for (const storage of pending.values()) {
		const entry = find(storage, fn, args);
		if (entry) return entry;
	}
}

// A root can suspend before it reads anything. Claim its transition storage
// while the action is still current, even if a peer will compute the first
// entry later or the host accepts a fallback after the action returns.
export function captureUniversalCache(scope: object): Cache | undefined {
	if (!caches) return;
	const existing = caches.get(scope);
	if (existing) return existing;
	const batch = universalCacheBatch;
	let storage = batch ? caches.get(batch) : browser?.transition();
	if (!storage && batch) caches.set(batch, (storage = new WeakMap()));
	if (storage) caches.set(scope, storage);
	return storage;
}

export function holdUniversalCache(scope: object, replay: object, suspendedRoot: boolean): void {
	if (!caches) return;
	const storage = suspendedRoot ? captureUniversalCache(scope) : caches.get(scope);
	if (!storage) return;
	// A replay that joins two renders also reads what the first one held.
	const held = caches.get(replay);
	if (held && held !== storage) caches.set(storage, held);
	caches.set(replay, storage);
	// A retry that suspends again hands its publication to the next replay.
	if (suspendedRoot) {
		const wasPending = pending.delete(scope);
		if (wasPending || browser || universalCacheBatch) pending.set(replay, storage);
	}
}

export function releaseUniversalCache(scope: object): void {
	pending.delete(scope);
	caches?.delete(scope);
}

// The wake-up only schedules work. Keep a root's result public through
// preparation and host acceptance, without retaining a transaction or root.
let committing: WeakMap<object, object> | undefined;

export function trackUniversalCacheCommit(scope: object, transaction: object): void {
	if (!caches || !pending.has(scope)) return;
	if (!committing) committing = new WeakMap();
	committing.set(transaction, scope);
}

export function finishUniversalCacheCommit(transaction: object): void {
	if (!committing) return;
	const scope = committing.get(transaction);
	if (!scope) return;
	committing.delete(transaction);
	pending.delete(scope);
}

function callCachedFunction(fn: Fn, args: unknown[]): unknown {
	const previous = cachedCallScope;
	cachedCallScope = universalCacheScope!;
	try {
		return fn.apply(null, args);
	} finally {
		cachedCallScope = previous;
	}
}

export function readUniversalCache(fn: Fn, args: unknown[]): unknown {
	const scope = universalCacheScope!;
	const batch = universalCacheBatch;
	let storage = captureUniversalCache(scope);
	if (!storage) caches!.set(scope, (storage = new WeakMap()));
	const node = lookup(storage, fn, args, true)!;
	let entry = node.entry;
	if (!entry || entry.expired) {
		const preload = batch ? undefined : browser?.preload();
		entry = preload && find(preload, fn, args);
		const held = caches!.get(storage);
		if (!entry && held) entry = find(held, fn, args);
		if (!entry && (batch || browser)) entry = findPending(fn, args);
		if (!entry) entry = compute(fn, args, callCachedFunction);
		node.entry = entry;
	}
	if (entry.threw) throw entry.value;
	return entry.value;
}

export function cache<F extends (...args: never[]) => unknown>(fn: F): F {
	enableUniversalCache();
	return ((...args: never[]) =>
		universalCacheScope ? readUniversalCache(fn, args) : fn.apply(null, args)) as F;
}

export function cacheSignal(): null {
	return null;
}
