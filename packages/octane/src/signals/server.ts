/** Server twin selected by the native-read compiler for octane/signals/client. */
export * from './index.js';
import type { Store } from '../store.js';
import { storeFactory } from './store-factory.js';
import { nativeLocalHook, startTransition } from '../runtime.server.js';
import { createLocalScope } from './engine.js';
import type { OwnerScope, WritableSignal } from './types.js';

export type { Store };
export const createStore = /* @__PURE__ */ storeFactory(startTransition);

interface LocalSignalCell<T> {
	scope: OwnerScope;
	signal$: WritableSignal<T>;
}

function disposeLocalSignal(cell: { scope: OwnerScope }): void {
	cell.scope.dispose();
}

/** Local server state is recreated on a new pass and never enters shared seeds. */
export function useSignal$<T>(initial: T | (() => T), slot?: symbol): WritableSignal<T>;
export function useSignal$<T>(initial: T | (() => T), slot?: symbol | number): WritableSignal<T> {
	const cell = nativeLocalHook<LocalSignalCell<T>>(
		'useSignal$',
		() => {
			const value = typeof initial === 'function' ? (initial as () => T)() : initial;
			const scope = createLocalScope('octane/useSignal$');
			return { scope, signal$: scope.signal$('value', value) };
		},
		disposeLocalSignal,
		slot,
	);
	return cell.signal$;
}
