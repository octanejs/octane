/**
 * Private server-side compiler/runtime ABI. Its import graph must remain
 * independent of the browser renderer and its DOM-specific feature tables.
 */
import type { WorkerCallOptions } from '../worker.js';
import { namedCloneError, transfersOf } from '../worker-protocol.js';

export * from '../runtime.server.js';
export { isContext } from '../context-identity.js';
export { __methodDep } from '../method-dep.js';
export {
	__registerServerFunction,
	__serverCall,
	__setServerCallContextSource,
} from '../server-call.js';

// Server startTransition calls through synchronously and propagates exceptions.
export function __reportListenerError(error: unknown): never {
	throw error;
}

/**
 * A `module worker` export as server rendering calls it: in this process, with
 * the contract of a call from the browser, so the HTML shows what the browser
 * would compute. The arguments and the result are structured clones that move
 * the buffers `transfer` marks, and the result is a promise even when the
 * export is synchronous. `name` is the export's, and `context` the position of
 * its `WorkerCallContext`, as in `__workerCall`.
 */
export function __workerFunction(fn: (...args: unknown[]) => unknown, name: string, context = -1) {
	const copy = <T>(value: T, transfer: Transferable[]): T => {
		try {
			return structuredClone(value, { transfer });
		} catch (error) {
			throw namedCloneError(error, name);
		}
	};
	return async (...args: unknown[]): Promise<unknown> => {
		let signal: AbortSignal | undefined;
		if (context !== -1) {
			signal = (args[context] as WorkerCallOptions | undefined)?.signal;
			args = args.slice(0, context);
			signal?.throwIfAborted();
		}
		args = copy(args, transfersOf(args));
		if (context !== -1) args[context] = { signal: signal ?? new AbortController().signal };
		const value = await fn(...args);
		return copy(value, transfersOf([value]));
	};
}
