import type { GraphOwner } from './signals/graph.js';
import type { SignalHandle } from './signals/types.js';
export type { StoreAction } from './signals/store-factory.js';

declare const STORE_VALUE: unique symbol;

interface StoreData<T> {
	readonly initial: T;
	readonly value$: SignalHandle<T>;
	read(): T;
}

export const STORE_SCOPE = 'octane/createStore';
export function isStoreOwner(owner: GraphOwner): boolean {
	return !owner.seedable && owner.scopeKey === STORE_SCOPE;
}

const stores = /* @__PURE__ */ new WeakMap<object, StoreData<unknown>>();

export function getStoreData<T>(value: unknown): StoreData<T> | undefined {
	return stores.get(value as object) as StoreData<T> | undefined;
}

/** A shared value read with use(store). Use Store<T, never> for a read-only consumer. */
export interface Store<T, Write extends T = T> {
	readonly [STORE_VALUE]: T;
	readonly set: (value: Write) => void;
}

export function registerStore<T>(store: object, data: StoreData<T>): Store<T> {
	stores.set(store, data);
	return store as Store<T>;
}

// Open the read scope even for a component that creates its first store in
// an initializer. Hosts without stores don't need the graph or its lifetime helpers.
type StoreActions = typeof import('./signals/store-factory.js').actions;
export let storeActions: StoreActions | null = null;
export function installStoreActions(actions: StoreActions): void {
	storeActions ??= actions;
}
