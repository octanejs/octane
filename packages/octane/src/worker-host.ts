import type { WorkerCallContext } from './worker.js';
import {
	PROGRESS,
	RESOLVED,
	THREW,
	THREW_ERROR,
	YIELDED,
	namedCloneError,
	transfersOf,
	type StepMethod,
} from './worker-protocol.js';

type Block = Record<string, (...args: unknown[]) => unknown>;
type Call = [number, string, string, unknown[], number, Int32Array | undefined, boolean, boolean];
type Step = [number, StepMethod, unknown];

/** A generator's call, between the page's steps. Sync generators step the same way. */
interface Stream {
	name: string;
	generator: AsyncGenerator<unknown, unknown, unknown>;
	flush: (() => void) | undefined;
}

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
	const streams = new Map<number, Stream>();
	// A call to a loaded block skips import()'s promise.
	const blocks = new Map<string, Block>();
	// Ends a generator's call that the page stopped, running its `finally` blocks.
	const stop = async (id: number, stream: Stream) => {
		aborts.delete(id);
		streams.delete(id);
		try {
			await stream.generator.return(undefined);
		} catch {}
	};
	scope.addEventListener('message', async (event) => {
		const message = event.data as number | Call | Step;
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
				const [, url, , args, context, flag, reportsProgress, generator] = message as Call;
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
		if (state !== YIELDED) {
			aborts.delete(id);
			streams.delete(id);
		}
		flush?.();
		try {
			scope.postMessage(
				[id, state, value],
				state === RESOLVED || state === YIELDED ? transfersOf([value]) : [],
			);
		} catch (error) {
			scope.postMessage([id, THREW, namedCloneError(error, name)], []);
			// The page's call has failed, so a generator that yielded the value stops.
			if (state === YIELDED) await stop(id, stream!);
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
