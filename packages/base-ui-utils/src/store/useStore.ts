/** @jsxImportSource octane */
import * as React from 'octane';
import type { ReadonlyStore } from './Store';

export function useStore<State, Value>(
	store: ReadonlyStore<State>,
	selector: (state: State) => Value,
): Value;
export function useStore<State, Value, A1>(
	store: ReadonlyStore<State>,
	selector: (state: State, a1: A1) => Value,
	a1: A1,
): Value;
export function useStore<State, Value, A1, A2>(
	store: ReadonlyStore<State>,
	selector: (state: State, a1: A1, a2: A2) => Value,
	a1: A1,
	a2: A2,
): Value;
export function useStore<State, Value, A1, A2, A3>(
	store: ReadonlyStore<State>,
	selector: (state: State, a1: A1, a2: A2, a3: A3) => Value,
	a1: A1,
	a2: A2,
	a3: A3,
): Value;
export function useStore(
	store: ReadonlyStore<unknown>,
	selector: Function,
	a1?: unknown,
	a2?: unknown,
	a3?: unknown,
): unknown {
	// OCTANE DIVERGENCE[native-external-store][ordinary:base-ui-utils-native-store]: every call
	// subscribes through Octane's native `useSyncExternalStore`, including server snapshots.
	// Upstream batches the calls of a `fastComponent` into one subscription matched by call index,
	// which reads and writes a module-level instance during render.
	// Octane reads the snapshot on every render and accepts a new getter each time, so the
	// getter is not memoized.
	const getSelection = () => selector(store.getSnapshot(), a1, a2, a3);
	return React.useSyncExternalStore(store.subscribe, getSelection, getSelection);
}
