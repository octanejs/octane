// What both ends of a `module worker` call share. A call is
// `[id, url, export, args, contextIndex, abortFlag, reportsProgress, generator]`,
// a later step of a generator's call is `[id, method, value]` for the page's
// `next`, `return` or `throw`, an abort is the call's id alone, and a reply is
// `[id, state, value]`. The abort
// flag is an `Int32Array` over shared memory that the page sets when it aborts,
// sent only from a cross-origin isolated page. A bundle must load one copy of
// this module on each thread, so the buffers `transfer` marks in a block's
// code are the ones the host sends.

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

/**
 * A value that could not be copied to the other thread names the export it was
 * for. By name, since the error may come from another realm's `DOMException`.
 */
export function namedCloneError(error: unknown, name: string): unknown {
	return (error as Error | null)?.name === 'DataCloneError'
		? new DOMException(`Worker function \`${name}\`: ${(error as Error).message}`, 'DataCloneError')
		: error;
}
