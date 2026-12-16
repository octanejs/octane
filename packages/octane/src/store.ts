import { markStoreHydrationUsed } from './capability-flags.js';
import type { createLocalScope } from './signals/engine.js';
import type { SignalHandle } from './signals/types.js';

declare const STORE_VALUE: unique symbol;

interface StoreData<T> {
	readonly initial: T;
	readonly value$: SignalHandle<T>;
	read(): T;
}

export const STORE_SCOPE = 'octane/createStore';
const stores = /* @__PURE__ */ new WeakMap<object, StoreData<unknown>>();

export function getStoreData<T>(value: unknown): StoreData<T> | undefined {
	return stores.get(value as object) as StoreData<T> | undefined;
}

/** A shared value read with use(store). Only update is public. */
export interface Store<T, A = T> {
	readonly [STORE_VALUE]: T;
	readonly update: (action: A) => void;
}

/** Each renderer supplies its own transition entry without pulling DOM code into SSR. */
export function storeFactory(
	scope: typeof createLocalScope,
	transition: (run: () => void) => void,
	enable?: () => void,
) {
	function createStore<T>(initial: T): Store<T>;
	function createStore<T, A>(initial: T, reducer: (value: T, action: A) => T): Store<T, A>;
	function createStore<T, A>(initial: T, reducer?: (value: T, action: A) => T): Store<T, A> {
		markStoreHydrationUsed();
		enable?.();
		// A key enables staging, while a private scope keeps stores out of serialized seeds.
		const value$ = scope(STORE_SCOPE).signal$('value', initial);
		const store = {
			update(action: A) {
				// Keep writes in the same pending slot even inside flushSync. An urgent
				// signal write would run the reducer against both versions.
				let failure: { cause: unknown } | undefined;
				transition(() => {
					try {
						// Functions are replacement values too.
						value$.set((previous) =>
							reducer ? reducer(previous, action) : (action as unknown as T),
						);
					} catch (cause) {
						// Transitions report errors to the host. Dispatch errors belong to the caller.
						failure = { cause };
					}
				});
				if (failure) throw failure.cause;
			},
		};
		stores.set(store, { initial, value$, read: () => value$.get() });
		return store as Store<T, A>;
	}
	return createStore;
}
