// What both ends of a `module worker` call share. A call is
// `[id, url, export, args, contextIndex, abortFlag, reportsProgress, generator,
// callbacks]`, a later step of a generator's call is `[id, method, value]` for
// the page's `next`, `return` or `throw`, an abort is the call's id alone, and a
// reply is `[id, state, value]`. `callbacks` lists the positions of the
// function arguments, which stay on the page: the worker calls one back with a
// CALLED reply, and the page answers with a reply of its own,
// `[request, state, value]`. The abort flag is an `Int32Array` over shared
// memory that the page sets when it aborts, sent only from a cross-origin
// isolated page. A bundle must load one copy of this module on each thread, so
// the buffers `transfer` marks in a block's code are the ones the host sends.

/** The call returned `value`. */
export const RESOLVED = 0;
/** The call threw `value`, which was not an `Error`. */
export const THREW = 1;
/** The call threw an `Error`, sent as its name, message and stack. */
export const THREW_ERROR = 2;
/** The call reported progress `value`, and is still running. */
export const PROGRESS = 3;
/** The generator's call yielded `value`, and waits for the page's next step. */
export const YIELDED = 4;
/**
 * The call called back its function argument at `value[1]` in `callbacks`
 * with the arguments `value[2]`, and waits for the page's reply `value[0]`.
 */
export const CALLED = 5;

/**
 * A tab's first message to a `module sharedWorker` host, `[SHARED_JOIN, build]`,
 * where `build` names the blocks the tab's build bundled into the data worker,
 * when it joins that worker. A data replica's first message is a `hello`
 * object, so the data worker tells the two apart.
 */
export const SHARED_JOIN = 'octane-shared-worker';

/**
 * The key `sharedWorkerScope` last set, which names the `module sharedWorker`
 * host a page joins, and what the page's calls do when it changes. Here, so
 * the page's entry and `octane/worker` share it without either loading the
 * other. In the shared host, `serve` answers the calls its own blocks make.
 */
export const sharedScope = {
	key: '',
	changed: () => {},
	serve: undefined as ((port: MessagePort) => void) | undefined,
};

/** A step the page takes through a generator's call. */
export type StepMethod = 'next' | 'return' | 'throw';

/** What a call to a generator returns: an async iterator with all three methods. */
export type Steps = Required<AsyncIterator<unknown, unknown, unknown>> &
	AsyncIterable<unknown, unknown, unknown>;

/**
 * A generator's call as its caller sees it, which behaves as a generator does:
 * nothing runs until the first `next()` calls `begin`, which starts the call
 * and returns how to send each later step, and a step waits for the one before
 * it. The call answers each step through `settle` or `fail`. A failure that
 * comes while no step waits, such as an abort, reaches the next step instead.
 * Once the call has ended, a late answer changes nothing and every later step
 * settles here.
 */
export function streamSteps(
	begin: (
		settle: (value: unknown, done: boolean) => void,
		fail: (reason: unknown) => void,
	) => (method: StepMethod, value: unknown) => void,
): Steps {
	let send: ((method: StepMethod, value: unknown) => void) | undefined;
	let started = false;
	let running = false;
	let waiting: [(result: IteratorResult<unknown>) => void, (reason: unknown) => void] | undefined;
	let failure: { reason: unknown } | undefined;
	let last: Promise<unknown> = Promise.resolve();
	const settle = (value: unknown, done: boolean) => {
		if (waiting === undefined) return;
		const [resolve] = waiting;
		waiting = undefined;
		running = !done;
		resolve({ value, done });
	};
	const fail = (reason: unknown) => {
		if (waiting !== undefined) {
			const [, reject] = waiting;
			waiting = undefined;
			reject(reason);
		} else if (running) failure = { reason };
		running = false;
	};
	const step = (method: StepMethod, value: unknown) => {
		const result = last.then(
			() =>
				new Promise<IteratorResult<unknown>>((resolve, reject) => {
					if (running) send!(method, value);
					else if (!started && method === 'next') {
						started = true;
						send = begin(settle, fail);
						running = true;
					} else {
						// The call has ended, or was stopped before it started.
						started = true;
						if (failure !== undefined && method !== 'return') reject(failure.reason);
						else if (method === 'throw') reject(value);
						else resolve({ value: method === 'return' ? value : undefined, done: true });
						failure = undefined;
						return;
					}
					waiting = [resolve, reject];
				}),
		);
		last = result.catch(() => {});
		return result;
	};
	return {
		next: (value?: unknown) => step('next', value),
		return: (value?: unknown) => step('return', value),
		throw: (error?: unknown) => step('throw', error),
		[Symbol.asyncIterator]() {
			return this;
		},
	};
}

/**
 * `answer`, or the abort reason as soon as `signal` aborts while `open()`: a
 * worker waiting on a page callback, or a server call on its export, need not
 * wait for an answer the page no longer wants. Once the call has returned,
 * aborting its signal no longer reaches the callbacks still answering.
 */
export function callbackAnswer(
	signal: AbortSignal | undefined,
	answer: unknown,
	open: () => boolean = () => true,
): unknown {
	if (!signal) return answer;
	return new Promise((resolve, reject) => {
		let cancelled = false;
		const cancel = () => {
			if (!open()) return;
			cancelled = true;
			reject(signal.reason);
		};
		// The callback can abort synchronously. Still handle a late rejection.
		if (signal.aborted) cancel();
		else signal.addEventListener('abort', cancel, { once: true });
		Promise.resolve(answer).then(
			(value) => {
				signal.removeEventListener('abort', cancel);
				// The waiter may already have rejected without seeing this value.
				if (cancelled) marked.delete(value as object);
				resolve(value);
			},
			(error) => {
				signal.removeEventListener('abort', cancel);
				reject(error);
			},
		);
	});
}

/** Cancellation can also arrive between settling the waiter and sending its answer. */
export function checkCallbackAnswer(
	signal: AbortSignal | undefined,
	value: unknown,
	open: () => boolean = () => true,
): void {
	if (signal?.aborted && open()) {
		marked.delete(value as object);
		throw signal.reason;
	}
}

const marked = new WeakMap<object, Transferable[]>();

export function transfer<T extends object>(value: T, list: Transferable[]): T {
	marked.set(value, list);
	return value;
}

/** The buffers `transfer` marked on each value, unmarked so a later send copies. */
export function transfersOf(values: readonly unknown[]): Transferable[] {
	const list: Transferable[] = [];
	for (const value of values) {
		const marks = marked.get(value as object);
		if (marks === undefined) continue;
		marked.delete(value as object);
		list.push(...marks);
	}
	return list;
}

/** What can send a reply: the page's `Worker`, or the worker's global scope. */
export interface Port {
	postMessage(message: unknown, transfer: Transferable[]): void;
}

/**
 * Sends `[id, state, value]` through `port`, moving the buffers `transfer`
 * marked on a value. A value that cannot be copied fails the reply instead,
 * naming the export. Returns whether the value went.
 */
export function reply(
	port: Port,
	id: number,
	state: number,
	value: unknown,
	name: string,
): boolean {
	try {
		port.postMessage(
			[id, state, value],
			state === RESOLVED || state === YIELDED ? transfersOf([value]) : [],
		);
		return true;
	} catch (error) {
		port.postMessage([id, THREW, namedCloneError(error, name)], []);
		return false;
	}
}

/**
 * `error` as a reply's state and value. Structured clone keeps only a standard
 * error's name, so an `Error` goes as its fields, and `rethrown` rebuilds it.
 */
export function thrown(error: unknown): [number, unknown] {
	return error instanceof Error
		? [THREW_ERROR, { name: error.name, message: error.message, stack: error.stack }]
		: [THREW, error];
}

/** What a reply in state THREW or THREW_ERROR rejects with. */
export function rethrown(state: number, value: unknown): unknown {
	return state === THREW ? value : Object.assign(new Error(), value);
}

/**
 * A value that could not be copied to the other thread names the export it was
 * for. By name, since the error may come from another realm's `DOMException`.
 */
export function namedCloneError(error: unknown, name: string): unknown {
	return (error as Error | null)?.name === 'DataCloneError'
		? new DOMException(`Worker function \`${name}\`: ${(error as Error).message}`, 'DataCloneError')
		: error;
}
