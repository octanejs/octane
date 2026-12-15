import { formatClientError } from '../error-codes.client.generated.js';
import { getStoreData, type Store } from '../store.js';
import { resolveCurrentSignalHandle as resolveDescriptor } from './facade.js';
import { untrackCommitted } from './graph.js';
import {
	SIGNAL_BINDING_READ,
	SIGNAL_BINDING_SUBSCRIBE,
	SIGNAL_OWNER_RESOLVE,
	type SignalHandle,
} from './types.js';

/** Signal integration for custom renderers sharing the application's graph. */
export {
	attachNativeReadWitnesses,
	createNativeReadCollector,
	validateNativeReadWitness,
	type NativeReadWitness,
} from './native-read-collector.js';
export {
	enterSynchronousSignalOwner,
	installDefaultSignalOwner,
	restoreSynchronousSignalOwner,
} from './owner-context.js';
export { createSignalHookSites } from './declaration-path.js';
export { installUniversalLocalHook } from './local-hook.js';
export { getCanonicalBindingHandle, signalBatch } from './graph.js';
export {
	registerSignalDeclarationStage,
	setSignalDeclarationInvocation,
	type NativeReadSource,
	type SignalDeclarationStage,
} from './read-protocol.js';
export { isThenable } from './handle-protocol.js';
export type { SignalOwner, SignalRendererOwnerIdentity } from './types.js';

/** A store's committed value for a host that renders outside Octane. */
export interface StoreBinding<T> {
	/** Notifies after the store's value may have changed. The returned function stops it. */
	readonly subscribe: (notify: () => void) => () => void;
	/** The committed value. A pending transition's update shows once it commits. */
	readonly getSnapshot: () => T;
}

const bindings = /* @__PURE__ */ new WeakMap<object, StoreBinding<unknown>>();

/**
 * Read-only access to `store`, such as for React's `useSyncExternalStore`.
 * Writes still go through `store.update`. Every call for one store returns the
 * same binding, so its subscribe function stays stable across host renders.
 */
export function storeBinding<T>(store: Store<T, never>): StoreBinding<T> {
	let binding = bindings.get(store) as StoreBinding<T> | undefined;
	if (binding === undefined) {
		const value$ = getStoreData<T>(store)?.value$;
		if (value$ === undefined) throw new TypeError(formatClientError(379));
		const read = () => value$[SIGNAL_BINDING_READ]();
		binding = {
			subscribe: (notify: () => void) => value$[SIGNAL_BINDING_SUBSCRIBE](notify),
			// A host can read inside a transition's callback, where reads see its pending value.
			getSnapshot: () => untrackCommitted(read),
		};
		bindings.set(store, binding);
	}
	return binding;
}

/** Cells already carry an owner. Only descriptors need the current render owner. */
export function resolveCurrentSignalHandle<T>(handle: SignalHandle<T>): SignalHandle<T> {
	return SIGNAL_OWNER_RESOLVE in handle ? resolveDescriptor(handle) : handle;
}
