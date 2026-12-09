import type { WorkerCallContext } from './worker.js';
import {
	PROGRESS,
	RESOLVED,
	THREW,
	THREW_ERROR,
	namedCloneError,
	transfersOf,
} from './worker-protocol.js';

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
		const message = event.data as
			number | [number, string, string, unknown[], number, Int32Array | undefined, boolean];
		if (typeof message === 'number') {
			aborts.get(message)?.abort();
			return;
		}
		const [id, url, name, args, context, flag, reportsProgress] = message;
		let state = RESOLVED;
		let value: unknown;
		let flush: (() => void) | undefined;
		try {
			if (context !== -1) {
				const controller = new AbortController();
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
		flush?.();
		try {
			scope.postMessage([id, state, value], state === RESOLVED ? transfersOf([value]) : []);
		} catch (error) {
			scope.postMessage([id, THREW, namedCloneError(error, name)], []);
		}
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
