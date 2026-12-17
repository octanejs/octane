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

/** A shared value read with use(store). Use Store<T, never> for a read-only consumer. */
export interface Store<T, Write extends T = T> {
	readonly [STORE_VALUE]: T;
	readonly set: (value: Write) => void;
}

/** Each renderer supplies its own transition entry without pulling DOM code into SSR. */
export function storeFactory(
	scope: typeof createLocalScope,
	transition: (run: () => void) => void,
	enable?: () => void,
) {
	return function createStore<T>(initial: T): Store<T> {
		markStoreHydrationUsed();
		enable?.();
		// A key enables staging, while a private scope keeps stores out of serialized seeds.
		const value$ = scope(STORE_SCOPE).signal$('value', initial);
		const store = {
			set(next: T) {
				// Even flushSync writes must replace the pending value in the same slot.
				let failure: { cause: unknown } | undefined;
				transition(() => {
					try {
						// Signals treat functions as updaters; stores keep them as values.
						value$.set(typeof next === 'function' ? () => next : next);
					} catch (cause) {
						// Transitions report errors to the host. Write errors belong to the caller.
						failure = { cause };
					}
				});
				if (failure) throw failure.cause;
			},
		};
		stores.set(store, { initial, value$, read: () => value$.get() });
		return store as Store<T>;
	};
}
