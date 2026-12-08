import { RESOLVED, THREW, THREW_ERROR, namedCloneError, transfersOf } from './worker-protocol.js';

type Block = Record<string, (...args: unknown[]) => unknown>;

/** The worker's global scope, as `serveWorkerCalls` uses it. */
export interface WorkerScope {
	addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
	postMessage(message: unknown, transfer: Transferable[]): void;
}

/**
 * Answer the page's `__workerCall`s: what the worker the build plugins emit at
 * WORKER_HOST_PATH calls with `self`. Each call loads the block named by the
 * call's URL, once, and calls the named export. A bundle that can't import its
 * chunks by URL passes `load` to look the block up instead.
 * @internal
 */
export function serveWorkerCalls(
	scope: WorkerScope,
	load: (url: string) => Promise<Block> = (url) =>
		import(/* @vite-ignore */ /* webpackIgnore: true */ url),
): void {
	const aborts = new Map<number, AbortController>();
	// A call to a loaded block skips import()'s promise.
	const blocks = new Map<string, Block>();
	scope.addEventListener('message', async (event) => {
		const message = event.data as number | [number, string, string, unknown[], number];
		if (typeof message === 'number') {
			aborts.get(message)?.abort();
			return;
		}
		const [id, url, name, args, context] = message;
		let state = RESOLVED;
		let value: unknown;
		try {
			if (context !== -1) {
				const controller = new AbortController();
				aborts.set(id, controller);
				args[context] = { signal: controller.signal };
			}
			let block = blocks.get(url);
			if (block === undefined) {
				block = await load(url);
				blocks.set(url, block);
			}
			value = await block[name]!(...args);
		} catch (error) {
			// Structured clone keeps only a standard error's name, so the page
			// rebuilds a thrown error from these fields.
			if (error instanceof Error) {
				state = THREW_ERROR;
				value = { name: error.name, message: error.message, stack: error.stack };
			} else {
				state = THREW;
				value = error;
			}
		}
		aborts.delete(id);
		try {
			scope.postMessage([id, state, value], state === RESOLVED ? transfersOf([value]) : []);
		} catch (error) {
			scope.postMessage([id, THREW, namedCloneError(error, name)], []);
		}
	});
}
