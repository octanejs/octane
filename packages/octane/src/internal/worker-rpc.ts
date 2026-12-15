import { parse } from 'devalue';
import { installSeedDecoder } from '../hydration/use-seeds.js';
import type { WorkerCallOptions } from '../worker.js';
import { SHARED_WORKER_HOST_PATH, WORKER_HOST_PATH } from '../worker-path.js';
import {
	CALLED,
	PROGRESS,
	RESOLVED,
	YIELDED,
	callbackAnswer,
	checkCallbackAnswer,
	namedCloneError,
	reply,
	rethrown,
	sharedScope,
	streamSteps,
	thrown,
	transfersOf,
	type Steps,
} from '../worker-protocol.js';

export { serveSharedWorkerCalls, serveWorkerCalls } from '../worker-host.js';

// Server rendering seeds a worker function's result as devalue text
// (internal/server.ts), which hydration hands back instead of calling it.
installSeedDecoder(parse);

// A host worker serves every `module worker` block on the page. The first starts
// on the page's first call, and a host imports a block's code on that block's
// first call there. One shared host serves every `module sharedWorker` block,
// and every tab of the build in the same scope. Only modules with worker stubs
// import this entry, so other apps never load it.

/** What the page talks to a host through: its dedicated worker, or a shared one's port. */
interface HostPort {
	postMessage(message: unknown, transfer?: Transferable[]): void;
	addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

interface Host {
	port: HostPort;
	/** Calls the worker is running, aborted ones included. */
	busy: number;
	/** Whether the page still uses the host: a stopped host's calls have settled. */
	live: boolean;
	/** Stops using the host, and fails its calls with `reason`. */
	stop: (reason: string) => void;
}

type Callback = (...values: unknown[]) => unknown;

interface Call {
	name: string;
	host: Host;
	resolve: (value: unknown) => void;
	reject: (reason: unknown) => void;
	signal: AbortSignal | undefined;
	onAbort: (() => void) | undefined;
	onProgress: ((value: number) => void) | undefined;
	/** The call's function arguments, which the worker calls back by index. */
	callbacks: Callback[] | undefined;
}

// hosts[0] runs every call that is not pooled, so module state in a block
// exists once per page. A pooled call runs on the least busy host, and starts
// another while every host is busy, up to one per spare core and at most four.
const hosts: Host[] = [];
let hostUrl: string = WORKER_HOST_PATH;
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
	const worker = new Worker(hostUrl, { type: 'module', name: 'octane-worker' });
	const host = connect(worker, worker, () => {
		hosts.splice(hosts.indexOf(host), 1);
		worker.terminate();
	});
	hosts.push(host);
	return host;
}

/**
 * Hears the calls a host answers on `port`. `end` lets the host's `worker` go
 * once the page stops using it.
 */
function connect(port: HostPort, worker: Worker | SharedWorker | undefined, end: () => void): Host {
	const host: Host = {
		port,
		busy: 0,
		live: true,
		stop(reason) {
			if (!host.live) return;
			host.live = false;
			end();
			for (const [id, call] of calls) {
				if (call.host !== host) continue;
				finish(id, call);
				call.reject(new Error(`Worker function \`${call.name}\` did not return: ${reason}.`));
			}
		},
	};
	port.addEventListener('message', (event) => {
		const [id, state, value] = event.data as [number, number, unknown];
		const call = calls.get(id);
		// A stopped host's calls have settled.
		if (call === undefined) return;
		if (state === PROGRESS) {
			call.onProgress?.(value as number);
			return;
		}
		if (state === CALLED) {
			const [request, index, values] = value as [number, number, unknown[]];
			void callBack(host, id, call, request, index, values);
			return;
		}
		// A generator's call stays in flight between the values it yields.
		if (state !== YIELDED) finish(id, call);
		if (state === RESOLVED || state === YIELDED) call.resolve(value);
		else call.reject(rethrown(state, value));
	});
	// An error a block throws outside a call reaches the page as an ErrorEvent,
	// and the worker carries on. Any other error means the worker stopped or
	// never loaded: its calls fail, and the next call starts another.
	worker?.addEventListener('error', (event) => {
		if (typeof ErrorEvent === 'function' && event instanceof ErrorEvent) return;
		host.stop('the worker stopped');
	});
	return host;
}

// The page's `module sharedWorker` host, until it stops or the scope changes,
// and the port the shared worker connected it on.
let shared: Host | undefined;
let sharedPort: MessagePort | undefined;
let sharedUrl: string = SHARED_WORKER_HOST_PATH;

/**
 * How long a tab waits for the shared worker it connects to to take its calls
 * and name its lock. A worker that stops before then leaves the tab nothing to
 * watch, so the tab takes it for stopped. Starting one fetches a host file of a
 * few kilobytes, which loads its blocks only on their first calls, but a dev
 * server can hold that fetch while it optimizes dependencies, and a worker can
 * be busy.
 */
const SHARED_WORKER_STARTUP_MS = 30_000;

/**
 * The shared host: a SharedWorker that every tab of the build joins, named for
 * the scope `sharedWorkerScope` set. Each side holds a lock while it runs and
 * requests the other's, which the browser grants once that side has gone: a
 * tab's calls on a host that was lost fail then, never sent again, and the host
 * ends the calls of a tab that closed. Until the host names its lock, a timer
 * stands in for it. Where the page can't share a worker or hold a lock, it runs
 * the host as a dedicated worker of its own, as for `module worker`, so its
 * blocks' module state is the page's alone.
 */
function sharedHost(): Host {
	if (shared) return shared;
	if (sharedScope.serve) {
		// The shared host itself, where a block calls another's export.
		const { port1, port2 } = new MessageChannel();
		sharedScope.serve(port2);
		port1.start();
		return (shared = connect(port1, undefined, () => (shared = undefined)));
	}
	// A new scope gets another host, and what the old one sends goes unheard.
	sharedScope.changed = () => shared?.stop('the shared worker scope changed');
	const { key } = sharedScope;
	const options = { type: 'module', name: `octane-shared-worker${key && ':'}${key}` } as const;
	const { locks } = globalThis.navigator;
	let worker: SharedWorker | undefined;
	try {
		if (typeof SharedWorker === 'function' && locks) worker = new SharedWorker(sharedUrl, options);
	} catch {}
	if (worker === undefined) {
		const dedicated = new Worker(sharedUrl, options);
		return (shared = connect(dedicated, dedicated, () => {
			shared = undefined;
			dedicated.terminate();
		}));
	}
	const port = (sharedPort = worker.port);
	// The page's calls go on a channel of their own, whose far end reaches the
	// host only with the lock the page holds until it leaves: the host runs no
	// call from a tab it can't tell has gone.
	const { port1, port2 } = new MessageChannel();
	const leaving = new AbortController();
	const { signal } = leaving;
	const host = (shared = connect(port1, worker, () => {
		shared = sharedPort = undefined;
		clearTimeout(startup);
		leaving.abort();
		port1.close();
		port.close();
	}));
	const startup = setTimeout(
		() => host.stop('the shared worker stopped'),
		SHARED_WORKER_STARTUP_MS,
	);
	const mine = `octane-shared-worker-page:${crypto.randomUUID()}`;
	locks!
		.request(mine, { signal }, () => {
			// A grant can still run once the page has left.
			if (signal.aborted) return;
			port.postMessage([mine, port2], [port2]);
			return new Promise((resolve) => signal.addEventListener('abort', resolve));
		})
		.catch(() => {});
	// The host names the lock it holds while it runs once it has the page's
	// channel, so the lock is that of the copy that runs the page's calls.
	port.addEventListener('message', (event) => {
		clearTimeout(startup);
		locks!
			.request(event.data as string, { signal }, () => host.stop('the shared worker stopped'))
			.catch(() => {});
	});
	port.start();
	port1.start();
	return host;
}

/**
 * Bundler plugins' `?octane-worker-url` modules call this with the URL they
 * serve the host from, which an app under a base path or public path moves
 * away from `WORKER_HOST_PATH`, or `__setCrossOriginWorkerHost` when that URL
 * may be on another origin.
 * @internal
 */
export function __setWorkerHost(url: string): void {
	hostUrl = url;
}

let bootstrap: [url: string, blob: string] | undefined;

/**
 * `__setWorkerHost` for a build that may serve the host from another origin,
 * such as a CDN's. A page can't start a worker from another origin's script,
 * so for such a host it starts one from a `blob:` URL, which is the page's
 * own, holding a module that imports the host. The host's origin must allow
 * that import with CORS. Plugins call this only when the build's base can't
 * show the host is on the page's origin, so other pages leave it out.
 * @internal
 */
export function __setCrossOriginWorkerHost(url: string): void {
	hostUrl = url;
	let host: URL;
	try {
		// A block may import another file's calls, so this also runs in a worker,
		// which has no document. Only the URL's origin matters there, and a worker
		// a bootstrap started has a `blob:` location, which no relative URL
		// resolves against, so resolve against its origin.
		host = new URL(url, globalThis.document?.baseURI ?? location.origin);
	} catch {
		// A worker with an opaque origin, such as a sandboxed page's, has the
		// origin `"null"`, which resolves nothing: start the host from `url`, as
		// `__setWorkerHost` does.
		return;
	}
	if (host.origin === location.origin) return;
	// Every file that calls a worker sets the build's one host: bootstrap it once.
	if (bootstrap?.[0] !== url) {
		const code = `import ${JSON.stringify(host.href)};`;
		bootstrap = [url, URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))];
	}
	hostUrl = bootstrap[1];
}

/**
 * `__setWorkerHost` for the `module sharedWorker` host. A page can't share a
 * worker it starts from another origin's script, so there is no cross-origin
 * form: such a host fails to start, and its calls reject.
 * @internal
 */
export function __setSharedWorkerHost(url: string): void {
	sharedUrl = url;
}

/**
 * Dev servers call this when a block's code changes: the next call starts a
 * new worker, which loads the new code, and calls in flight reject.
 * @internal
 */
export function __restartWorker(): void {
	while (hosts.length > 0) hosts[0]!.stop('the worker restarted');
}

/**
 * `__restartWorker` for a `module sharedWorker` block. Other tabs share the
 * host, so the page also asks it to close: their calls in flight reject too,
 * and every tab's next call starts a host with the new code.
 * @internal
 */
export function __restartSharedWorker(): void {
	sharedPort?.postMessage(null);
	shared?.stop('the worker restarted');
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
	return call(url, name, args, context, () => pickHost(pooled));
}

/**
 * Compiler target for page calls to a `module sharedWorker` export, as for
 * `__workerCall`, on the shared host.
 * @internal
 */
export function __sharedWorkerCall(
	url: string,
	name: string,
	args: unknown[],
	context = -1,
): Promise<unknown> {
	return call(url, name, args, context, sharedHost);
}

function call(
	url: string,
	name: string,
	args: unknown[],
	context: number,
	pick: () => Host,
): Promise<unknown> {
	return new Promise((resolve, reject) => {
		start(url, name, args, context, pick, false, resolve, reject);
	});
}

/**
 * Compiler target for page calls to a `module worker` generator, as for
 * `__workerCall`. The call returns an async iterator over the values the
 * generator yields. As with a generator, nothing runs until the first `next()`,
 * which sends the call, and each `next()` runs the worker's generator to its
 * next `yield`. `return()` and `throw()` reach it too, so a `for await` loop
 * that breaks runs the generator's `finally` blocks.
 * @internal
 */
export function __workerStream(
	url: string,
	name: string,
	args: unknown[],
	context = -1,
	pooled = false,
): Steps {
	return stream(url, name, args, context, () => pickHost(pooled));
}

/**
 * Compiler target for page calls to a `module sharedWorker` generator, as for
 * `__workerStream`, on the shared host.
 * @internal
 */
export function __sharedWorkerStream(
	url: string,
	name: string,
	args: unknown[],
	context = -1,
): Steps {
	return stream(url, name, args, context, sharedHost);
}

function stream(
	url: string,
	name: string,
	args: unknown[],
	context: number,
	pick: () => Host,
): Steps {
	return streamSteps((settle, fail) => {
		// The call has ended once the generator returns.
		const id = start(
			url,
			name,
			args,
			context,
			pick,
			true,
			(value) => settle(value, !calls.has(id)),
			fail,
		);
		return (method, value) => {
			try {
				calls.get(id)!.host.port.postMessage([id, method, value], transfersOf([value]));
			} catch (error) {
				throw namedCloneError(error, name);
			}
		};
	});
}

/**
 * Runs the function argument a worker call called back, and replies to the
 * worker with its result. Once the page aborts the call, it rejects with the
 * abort reason instead, since the page has stopped listening.
 */
async function callBack(
	host: Host,
	id: number,
	call: Call,
	request: number,
	index: number,
	values: unknown[],
): Promise<void> {
	// An abort cancels only while the call runs; a returned call keeps its answers.
	const open = () => calls.get(id) === call;
	let state = RESOLVED;
	let value: unknown;
	try {
		call.signal?.throwIfAborted();
		value = await callbackAnswer(call.signal, call.callbacks![index]!(...values), open);
		checkCallbackAnswer(call.signal, value, open);
	} catch (error) {
		[state, value] = thrown(error);
	}
	// A stopped worker takes no answer, so the page keeps the buffers it marked.
	if (!host.live) {
		if (state === RESOLVED) transfersOf([value]);
		return;
	}
	reply(host.port, request, state, value, call.name);
}

/** Sends a call and tracks it until it settles through `resolve` or `reject`. */
function start(
	url: string,
	name: string,
	args: unknown[],
	context: number,
	pick: () => Host,
	generator: boolean,
	resolve: (value: unknown) => void,
	reject: (reason: unknown) => void,
): number {
	let options: WorkerCallOptions | undefined;
	if (context !== -1) {
		options = args[context] as WorkerCallOptions | undefined;
		args = args.slice(0, context);
		options?.signal?.throwIfAborted();
	}
	// A function argument stays on the page, and the worker gets one that calls
	// it back.
	let callbacks: Callback[] | undefined;
	let positions: number[] | undefined;
	for (let i = 0; i < args.length; i++) {
		if (typeof args[i] !== 'function') continue;
		(callbacks ??= []).push(args[i] as Callback);
		(positions ??= []).push(i);
		args[i] = undefined;
	}
	const signal = options?.signal;
	const onProgress = options?.onProgress;
	const host = pick();
	// A cross-origin isolated page also sets a flag it shares with the call,
	// which a loop in the worker that never awaits can poll. Only a dedicated
	// worker shares the page's memory: a port reaches a shared worker, which runs
	// outside the page's agent cluster, or this worker's own blocks.
	const flag =
		signal && globalThis.crossOriginIsolated && !(host.port instanceof MessagePort)
			? new Int32Array(new SharedArrayBuffer(4))
			: undefined;
	const id = nextId++;
	try {
		host.port.postMessage(
			[id, url, name, args, context, flag, onProgress !== undefined, generator, positions],
			transfersOf(args),
		);
	} catch (error) {
		throw namedCloneError(error, name);
	}
	host.busy++;
	const call: Call = {
		name,
		host,
		resolve,
		reject,
		signal,
		onAbort: undefined,
		onProgress,
		callbacks,
	};
	if (signal) {
		// The call stays listed until the worker replies, since the worker runs
		// it until it next awaits or polls `aborted`, but the page hears no more.
		call.onAbort = () => {
			if (flag) Atomics.store(flag, 0, 1);
			host.port.postMessage(id);
			call.onProgress = undefined;
			reject(signal.reason);
		};
		signal.addEventListener('abort', call.onAbort);
	}
	calls.set(id, call);
	return id;
}
