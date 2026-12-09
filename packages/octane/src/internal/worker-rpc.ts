import { parse } from 'devalue';
import { installSeedDecoder } from '../hydration/use-seeds.js';
import type { WorkerCallOptions } from '../worker.js';
import { WORKER_HOST_PATH } from '../worker-path.js';
import { PROGRESS, RESOLVED, THREW, namedCloneError, transfersOf } from '../worker-protocol.js';

export { serveWorkerCalls } from '../worker-host.js';

// Server rendering seeds a worker function's result as devalue text
// (internal/server.ts), which hydration hands back instead of calling it.
installSeedDecoder(parse);

// A host worker serves every `module worker` block on the page. The first starts
// on the page's first call, and a host imports a block's code on that block's
// first call there. Only modules with worker stubs import this entry, so other
// apps never load it.

interface Host {
	worker: Worker;
	/** Calls the worker is running, aborted ones included. */
	busy: number;
}

interface Call {
	name: string;
	host: Host;
	resolve: (value: unknown) => void;
	reject: (reason: unknown) => void;
	signal: AbortSignal | undefined;
	onAbort: (() => void) | undefined;
	onProgress: ((value: number) => void) | undefined;
}

// hosts[0] runs every call that is not pooled, so module state in a block
// exists once per page. A pooled call runs on the least busy host, and starts
// another while every host is busy, up to one per spare core and at most four.
const hosts: Host[] = [];
let nextId = 0;
const calls = new Map<number, Call>();

function finish(id: number, call: Call): void {
	calls.delete(id);
	call.host.busy--;
	if (call.onAbort) call.signal!.removeEventListener('abort', call.onAbort);
}

function pickHost(pooled: boolean): Host {
	let host = hosts[0] ?? startHost();
	if (!pooled) return host;
	for (const other of hosts) if (other.busy < host.busy) host = other;
	const size = Math.min(Math.max((navigator.hardwareConcurrency || 2) - 1, 1), 4);
	return host.busy > 0 && hosts.length < size ? startHost() : host;
}

function startHost(): Host {
	const worker = new Worker(WORKER_HOST_PATH, { type: 'module', name: 'octane-worker' });
	const host: Host = { worker, busy: 0 };
	hosts.push(host);
	worker.addEventListener('message', (event) => {
		const [id, state, value] = event.data as [number, number, unknown];
		const call = calls.get(id);
		// A stopped host's calls have settled.
		if (call === undefined) return;
		if (state === PROGRESS) {
			call.onProgress?.(value as number);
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
		// A stopped host's calls have settled.
		if (hosts.includes(host)) stopHost(host, 'the worker stopped');
	});
	return host;
}

function stopHost(host: Host, reason: string): void {
	hosts.splice(hosts.indexOf(host), 1);
	host.worker.terminate();
	for (const [id, call] of calls) {
		if (call.host !== host) continue;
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
	while (hosts.length > 0) stopHost(hosts[0]!, 'the worker restarted');
}

/**
 * Compiler target for page calls to a `module worker` export. `url` is the
 * block's code; `context` is the position of the export's `WorkerCallContext`,
 * where the caller passes `WorkerCallOptions`, or -1; `pooled` is whether the
 * export is wrapped in `pooled`.
 * @internal
 */
export function __workerCall(
	url: string,
	name: string,
	args: unknown[],
	context = -1,
	pooled = false,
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
		const host = pickHost(pooled);
		const id = nextId++;
		try {
			host.worker.postMessage(
				[id, url, name, args, context, flag, onProgress !== undefined],
				transfersOf(args),
			);
		} catch (error) {
			throw namedCloneError(error, name);
		}
		host.busy++;
		const call: Call = { name, host, resolve, reject, signal, onAbort: undefined, onProgress };
		if (signal) {
			// The call stays listed until the worker replies, since the worker runs
			// it until it next awaits or polls `aborted`, but the page hears no more.
			call.onAbort = () => {
				if (flag) Atomics.store(flag, 0, 1);
				host.worker.postMessage(id);
				call.onProgress = undefined;
				reject(signal.reason);
			};
			signal.addEventListener('abort', call.onAbort);
		}
		calls.set(id, call);
	});
}
