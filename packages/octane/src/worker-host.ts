import type { WorkerCallContext } from './worker.js';
import {
	CALLED,
	PROGRESS,
	RESOLVED,
	SHARED_JOIN,
	YIELDED,
	namedCloneError,
	reply,
	rethrown,
	sharedScope,
	thrown,
	transfersOf,
	type StepMethod,
} from './worker-protocol.js';

type Block = Record<string, (...args: unknown[]) => unknown>;
type Call = [
	number,
	string,
	string,
	unknown[],
	number,
	Int32Array | undefined,
	boolean,
	boolean,
	number[] | undefined,
];
type Step = [number, StepMethod, unknown];
type Reply = [number, number, unknown];

/** A generator's call, between the page's steps. Sync generators step the same way. */
interface Stream {
	name: string;
	generator: AsyncGenerator<unknown, unknown, unknown>;
	flush: (() => void) | undefined;
}

/** The worker's global scope, or a shared worker's port, as `serveWorkerCalls` uses it. */
export interface WorkerScope {
	addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
	postMessage(message: unknown, transfer: Transferable[]): void;
}

/** A shared worker's global scope, or a dedicated one's where the page can't share it. */
interface SharedScope extends WorkerScope {
	addEventListener(type: 'connect', listener: (event: MessageEvent) => void): void;
	addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
	close(): void;
}

type Load = (url: string) => Promise<Block>;

/**
 * Answer the page's `__workerCall`s: what the worker the build plugins emit at
 * WORKER_HOST_PATH calls with `self`. Each call loads the block named by the
 * call's URL, once, and calls the named export. A bundle that can't import its
 * chunks by URL passes `load` to look the block up instead. Returns what ends
 * the page's calls once it has gone, as a shared worker's tab may.
 * @internal
 */
export function serveWorkerCalls(
	scope: WorkerScope,
	load: Load = (url) => import(/* @vite-ignore */ /* webpackIgnore: true */ url),
): () => void {
	const aborts = new Map<number, AbortController>();
	const streams = new Map<number, Stream>();
	// Calls whose function arguments still call back the page, and the callbacks
	// waiting for the page's reply.
	const open = new Set<number>();
	const waiting = new Map<number, [(value: unknown) => void, (reason: unknown) => void]>();
	// Why the page will answer no more callbacks, once it has gone.
	let gone: DOMException | undefined;
	let nextRequest = 0;
	const callBack = (id: number, name: string, index: number, values: unknown[]) =>
		new Promise((resolve, reject) => {
			if (gone) throw gone;
			if (!open.has(id)) {
				throw new Error(`Worker function \`${name}\` called back the page after it returned.`);
			}
			const request = nextRequest++;
			try {
				scope.postMessage([id, CALLED, [request, index, values]], transfersOf(values));
			} catch (error) {
				throw namedCloneError(error, name);
			}
			waiting.set(request, [resolve, reject]);
		});
	// A call to a loaded block skips import()'s promise.
	const blocks = new Map<string, Block>();
	// Ends a generator's call that the page stopped, running its `finally` blocks.
	const stop = async (id: number, stream: Stream) => {
		aborts.delete(id);
		streams.delete(id);
		try {
			await stream.generator.return(undefined);
		} catch {}
		open.delete(id);
	};
	scope.addEventListener('message', async (event) => {
		// What a page sent before it went has no one to answer.
		if (gone) return;
		const message = event.data as number | Call | Step | Reply;
		if (typeof message === 'number') {
			aborts.get(message)?.abort();
			// A call replies when it returns. A generator's call between steps
			// would not, so it stops now and then replies, to tell the page its
			// worker is free.
			const stream = streams.get(message);
			if (stream === undefined) return;
			await stop(message, stream);
			scope.postMessage([message, RESOLVED, undefined], []);
			return;
		}
		if (typeof message[1] === 'number') {
			// The page's reply to a function argument the worker called back.
			const [request, state, value] = message as Reply;
			const [resolve, reject] = waiting.get(request)!;
			waiting.delete(request);
			if (state === RESOLVED) resolve(value);
			else reject(rethrown(state, value));
			return;
		}
		const id = message[0];
		// A message for a generator's call in flight is the page's next step.
		let stream = streams.get(id);
		const name = stream?.name ?? (message as Call)[2];
		let state = RESOLVED;
		let value: unknown;
		let flush = stream?.flush;
		try {
			if (stream !== undefined) {
				const [, method, input] = message as Step;
				value = await stream.generator[method](input);
			} else {
				const [, url, , args, context, flag, reportsProgress, generator, callbacks] =
					message as Call;
				if (callbacks !== undefined) {
					open.add(id);
					callbacks.forEach((position, index) => {
						args[position] = (...values: unknown[]) => callBack(id, name, index, values);
					});
				}
				const controller = context === -1 ? undefined : new AbortController();
				if (controller) {
					aborts.set(id, controller);
					let progress = (_value: number) => {};
					if (reportsProgress) {
						[progress, flush] = throttle((value) => scope.postMessage([id, PROGRESS, value], []));
					}
					args[context] = {
						signal: controller.signal,
						get aborted() {
							// The page's abort message waits for the call to await; its flag does not.
							if (flag && Atomics.load(flag, 0) && !controller.signal.aborted) controller.abort();
							return controller.signal.aborted;
						},
						progress,
					} satisfies WorkerCallContext;
				}
				let block = blocks.get(url);
				if (block === undefined) {
					block = await load(url);
					blocks.set(url, block);
				}
				value = block[name]!(...args);
				if (generator) {
					stream = { name, generator: value as Stream['generator'], flush };
					streams.set(id, stream);
					// A call the page stopped while its block loaded never starts.
					value = controller?.signal.aborted
						? { value: undefined, done: true }
						: await stream.generator.next();
				} else {
					value = await value;
				}
			}
			if (stream !== undefined) {
				const result = value as IteratorResult<unknown>;
				if (!result.done) state = YIELDED;
				value = result.value;
			}
		} catch (error) {
			[state, value] = thrown(error);
		}
		if (state !== YIELDED) {
			aborts.delete(id);
			streams.delete(id);
			open.delete(id);
		}
		flush?.();
		// The page's call has failed if the value could not go, so a generator
		// that yielded it stops, and its callbacks end first. An aborted one's
		// work until it has stopped, since the page still lists the call.
		if (!reply(scope, id, state, value, name) && state === YIELDED) {
			open.delete(id);
			await stop(id, stream!);
		}
	});
	// The page has gone, so nothing it started still needs to run: its calls'
	// signals abort, its streams stop, and the callbacks waiting on it reject.
	return () => {
		gone = new DOMException('The page that made this call has gone.', 'AbortError');
		for (const controller of aborts.values()) controller.abort(gone);
		for (const [id, stream] of streams) void stop(id, stream);
		for (const [, reject] of waiting.values()) reject(gone);
		waiting.clear();
	};
}

/**
 * Answer the page's `__sharedWorkerCall`s: what the shared worker the build
 * plugins emit at SHARED_WORKER_HOST_PATH calls with `self`. It serves each tab
 * that connects on that tab's port as `serveWorkerCalls` serves a page, so a
 * tab's call ids, aborts and callbacks are its own, while every tab shares the
 * blocks' module state. A tab joins with `[SHARED_JOIN, build]`, and the host
 * answers with the name of a lock it holds while it runs. The tab then sends
 * the port for its calls with the name of its own, and each requests the
 * other's, which the browser grants once that side has gone: the tab fails the
 * calls a lost host never answers, and the host ends the calls of a tab that
 * closed. A tab whose code changed asks the host to close, with `null`. A page
 * that can't share a worker starts this as its own dedicated one, which serves
 * only that page.
 *
 * With `build`, the app's data worker calls this before it serves its owner,
 * so it also runs the blocks its build bundled, for the tabs of that build.
 * Its name and path stay the same across deploys, so a tab of another build
 * can join it: the host answers that tab `false` instead of its lock, and the
 * tab takes its calls, which it has not sent yet, to its own build's host. A
 * port whose first message is not a join is a data replica's, left to the
 * owner. A tab's messages never reach the owner, and `null` never closes the
 * worker the owner runs in. WebKit can start a stopped worker's code again on
 * its tabs' old ports, which never join again, so the new copy names its lock
 * to none of the tabs whose calls the stopped one had (#3599).
 * @internal
 */
export function serveSharedWorkerCalls(scope: SharedScope, load?: Load, build?: string): void {
	// A block's call to another block's export runs here too, on the one copy of
	// the blocks that the tabs share.
	sharedScope.serve = (port) => {
		serveWorkerCalls(port, load);
		port.start();
	};
	if (!('onconnect' in scope)) {
		// A data worker that can't be shared serves its owner on `self`, and the
		// page then runs its blocks in a dedicated worker of their own.
		if (build === undefined) serveWorkerCalls(scope, load);
		return;
	}
	const lock = `octane-shared-worker:${crypto.randomUUID()}`;
	const held = new Promise<void>((resolve) => {
		void navigator.locks.request(lock, () => {
			resolve();
			return new Promise(() => {});
		});
	});
	scope.addEventListener('connect', (event) => {
		const port = event.ports[0]!;
		// Whether the tab joined for this host's blocks, once it has asked.
		let joined: boolean | undefined;
		const hear = (event: MessageEvent) => {
			const message = event.data as
				[typeof SHARED_JOIN, string | undefined] | [page: string, calls: MessagePort] | null;
			if (joined === undefined) {
				if (!Array.isArray(message) || message[0] !== SHARED_JOIN) {
					port.removeEventListener('message', hear);
					return;
				}
				joined = build === undefined || message[1] === build;
				if (joined) void held.then(() => port.postMessage(lock));
				else port.postMessage(false);
			} else if (message === null) {
				if (build === undefined) scope.close();
			} else if (joined) {
				const [page, calls] = message as [string, MessagePort];
				const leave = serveWorkerCalls(calls, load);
				calls.start();
				void navigator.locks.request(page, leave);
			}
			// The data owner hears each port after this host.
			event.stopImmediatePropagation();
		};
		port.addEventListener('message', hear);
		port.start();
	});
}

/** The page hears at most one progress report from a call in this many milliseconds. */
const PROGRESS_INTERVAL = 16;

/**
 * `post` at most once every PROGRESS_INTERVAL, holding the latest value in
 * between, and `flush` to post a held value now, before the call's reply.
 */
function throttle(post: (value: number) => void): [(value: number) => void, () => void] {
	let last = -Infinity;
	let held = 0;
	let pending = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const flush = () => {
		clearTimeout(timer);
		timer = undefined;
		if (!pending) return;
		pending = false;
		last = performance.now();
		post(held);
	};
	const report = (value: number) => {
		held = value;
		pending = true;
		const wait = last + PROGRESS_INTERVAL - performance.now();
		if (wait <= 0) flush();
		else timer ??= setTimeout(flush, wait);
	};
	return [report, flush];
}
