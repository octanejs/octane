/** Optional component hooks for the native-read DOM compiler mode. */
export * from './index.js';
import type { Store } from '../store.js';
import { storeFactory } from './store-factory.js';
import { nativeLocalHook, startStoreTransition, enableNativeReadCollection } from '../runtime.js';
import { createLocalScope } from './engine.js';
import type { OwnerScope, WritableSignal } from './types.js';

export type { Store };
export const createStore = /* @__PURE__ */ storeFactory(
	startStoreTransition,
	enableNativeReadCollection,
);

interface LocalSignalCell<T> {
	scope: OwnerScope;
	signal$: WritableSignal<T>;
}

function disposeLocalSignal(cell: { scope: OwnerScope }): void {
	cell.scope.dispose();
}

/** A writable signal owned by this compiler-assigned component hook slot. */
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
