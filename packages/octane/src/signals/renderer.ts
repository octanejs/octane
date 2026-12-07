import { resolveCurrentSignalHandle as resolveDescriptor } from './facade.js';
import { SIGNAL_OWNER_RESOLVE, type SignalHandle } from './types.js';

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

/** Cells already carry an owner. Only descriptors need the current render owner. */
export function resolveCurrentSignalHandle<T>(handle: SignalHandle<T>): SignalHandle<T> {
	return SIGNAL_OWNER_RESOLVE in handle ? resolveDescriptor(handle) : handle;
}
