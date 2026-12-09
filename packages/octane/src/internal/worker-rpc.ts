import { parse } from 'devalue';
import { installSeedDecoder } from '../hydration/use-seeds.js';
import type { WorkerCallOptions } from '../worker.js';
import { WORKER_HOST_PATH } from '../worker-path.js';
import { PROGRESS, RESOLVED, THREW, namedCloneError, transfersOf } from '../worker-protocol.js';

export { serveWorkerCalls } from '../worker-host.js';

// Server rendering seeds a worker function's result as devalue text
// (internal/server.ts), which hydration hands back instead of calling it.
installSeedDecoder(parse);

// One host worker serves every `module worker` block on the page. It starts on
// the page's first call, and imports a block's code on that block's first call.
// Only modules with worker stubs import this entry, so other apps never load it.

interface Call {
	name: string;
	resolve: (value: unknown) => void;
	reject: (reason: unknown) => void;
	signal: AbortSignal | undefined;
	onAbort: (() => void) | undefined;
	onProgress: ((value: number) => void) | undefined;
}

let host: Worker | null = null;
let nextId = 0;
const calls = new Map<number, Call>();

function finish(id: number, call: Call): void {
	calls.delete(id);
	if (call.onAbort) call.signal!.removeEventListener('abort', call.onAbort);
}

function startHost(): Worker {
	const worker = new Worker(WORKER_HOST_PATH, { type: 'module', name: 'octane-worker' });
	worker.addEventListener('message', (event) => {
		const [id, state, value] = event.data as [number, number, unknown];
		const call = calls.get(id);
		// An aborted call has already settled.
		if (call === undefined) return;
		if (state === PROGRESS) {
			call.onProgress!(value as number);
			return;
		}
		finish(id, call);
		if (state === RESOLVED) call.resolve(value);
		else call.reject(state === THREW ? value : Object.assign(new Error(), value));
	});
	// An error a block throws outside a call reaches the page as an ErrorEvent,
	// and the worker carries on. Any other error means the worker stopped or
	// never loaded: its calls fail, and the next call starts another.
	worker.addEventListener('error', (event) => {
		if (typeof ErrorEvent === 'function' && event instanceof ErrorEvent) return;
		// A replaced worker's calls have settled; the rest belong to its successor.
		if (host === worker) stopHost(worker, 'the worker stopped');
	});
	return worker;
}

function stopHost(worker: Worker, reason: string): void {
	host = null;
	worker.terminate();
	for (const [id, call] of calls) {
		finish(id, call);
		call.reject(new Error(`Worker function \`${call.name}\` did not return: ${reason}.`));
	}
}

/**
 * Dev servers call this when a block's code changes: the next call starts a
 * new worker, which loads the new code, and calls in flight reject.
 * @internal
 */
export function __restartWorker(): void {
	if (host) stopHost(host, 'the worker restarted');
}

/**
 * Compiler target for page calls to a `module worker` export. `url` is the
 * block's code; `context` is the position of the export's `WorkerCallContext`,
 * where the caller passes `WorkerCallOptions`, or -1.
 * @internal
 */
export function __workerCall(
	url: string,
	name: string,
	args: unknown[],
	context = -1,
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		let options: WorkerCallOptions | undefined;
		if (context !== -1) {
			options = args[context] as WorkerCallOptions | undefined;
			args = args.slice(0, context);
			options?.signal?.throwIfAborted();
		}
		const signal = options?.signal;
		const onProgress = options?.onProgress;
		// A cross-origin isolated page also sets a flag it shares with the call,
		// which a loop in the worker that never awaits can poll.
		const flag =
			signal && globalThis.crossOriginIsolated
				? new Int32Array(new SharedArrayBuffer(4))
				: undefined;
		const worker = (host ??= startHost());
		const id = nextId++;
		try {
			worker.postMessage(
				[id, url, name, args, context, flag, onProgress !== undefined],
				transfersOf(args),
			);
		} catch (error) {
			throw namedCloneError(error, name);
		}
		const call: Call = { name, resolve, reject, signal, onAbort: undefined, onProgress };
		if (signal) {
			call.onAbort = () => {
				if (flag) Atomics.store(flag, 0, 1);
				finish(id, call);
				worker.postMessage(id);
				reject(signal.reason);
			};
			signal.addEventListener('abort', call.onAbort);
		}
		calls.set(id, call);
	});
}
