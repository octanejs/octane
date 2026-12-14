import { markStoreHydrationUsed } from './capability-flags.js';
import { STORE_TAG } from './runtime-tags.js';
import { createLocalScope } from './signals/engine.js';
import type { WritableSignal } from './signals/types.js';

/** A shared value read with use(store). Only update is public. */
export interface Store<T, A = T> {
	readonly [STORE_TAG]: { readonly initial: T; readonly value$: WritableSignal<T> };
	readonly update: (action: A) => void;
}

/** Each renderer supplies its own transition entry without pulling DOM code into SSR. */
export function storeFactory(transition: (run: () => void) => void, enable?: () => void) {
	function createStore<T>(initial: T): Store<T>;
	function createStore<T, A>(initial: T, reducer: (value: T, action: A) => T): Store<T, A>;
	function createStore<T, A>(initial: T, reducer?: (value: T, action: A) => T): Store<T, A> {
		markStoreHydrationUsed();
		enable?.();
		// A key enables staging, while a private scope keeps stores out of serialized seeds.
		const value$ = createLocalScope('octane/createStore').signal$('value', initial);
		return {
			[STORE_TAG]: { initial, value$ },
			update(action) {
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
	}
	return createStore;
}
