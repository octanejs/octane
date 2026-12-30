/**
 * Private server-side compiler/runtime ABI. Its import graph must remain
 * independent of the browser renderer and its DOM-specific feature tables.
 */
import { stringify } from 'devalue';
import { HYDRATION_SEED_ENCODER } from '../hydration-seed-encoder.js';
import { unseedable } from '../server-call.js';
import type { WorkerCallContext, WorkerCallOptions } from '../worker.js';
import {
	callbackAnswer,
	checkCallbackAnswer,
	namedCloneError,
	rethrown,
	streamSteps,
	thrown,
	transfersOf,
	type StepMethod,
} from '../worker-protocol.js';

export * from '../runtime.server.js';
export { checkDynamicTag } from '../dynamic-tags.js';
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
 * export is synchronous. `use()` seeds the result as devalue text, so hydration
 * gets the same Map, Date or BigInt back without calling the worker. `name` is
 * the export's, and `context` the position of its `WorkerCallContext`, as in
 * `__workerCall`. A `generator` export instead returns an async iterator, as
 * `__workerStream` does, whose values are copied both ways and never seeded.
 * As in the browser, a function argument is called back with copies while the
 * call runs, and its result comes back as a promise of a copy.
 */
export function __workerFunction(
	fn: (...args: unknown[]) => unknown,
	name: string,
	context = -1,
	generator = false,
) {
	const copy = <T>(value: T, transfer: Transferable[]): T => {
		try {
			return structuredClone(value, { transfer });
		} catch (error) {
			throw namedCloneError(error, name);
		}
	};
	// `open` says whether the call still runs, and `waited` whether its caller
	// still waits on it: until then, an abort cancels its callbacks' answers.
	const prepare = (args: unknown[], open: () => boolean, waited = open): unknown[] => {
		let options: WorkerCallOptions | undefined;
		if (context !== -1) {
			options = args[context] as WorkerCallOptions | undefined;
			args = args.slice(0, context);
			options?.signal?.throwIfAborted();
		}
		const callbacks: [number, (...values: unknown[]) => unknown][] = [];
		args = args.map((value, index) => {
			if (typeof value !== 'function') return value;
			callbacks.push([index, value as (...values: unknown[]) => unknown]);
			return undefined;
		});
		args = copy(args, transfersOf(args));
		for (const [index, callback] of callbacks) {
			args[index] = async (...values: unknown[]) => {
				if (!open())
					throw new Error(`Worker function \`${name}\` called back the page after it returned.`);
				const signal = options?.signal;
				const input = copy(values, transfersOf(values));
				let value: unknown;
				try {
					signal?.throwIfAborted();
					value = await callbackAnswer(signal, callback(...input), waited);
					checkCallbackAnswer(signal, value, waited);
				} catch (error) {
					// As in the browser, the export gets a copy of what the page threw.
					const [state, reason] = thrown(error);
					throw rethrown(state, copy(reason, []));
				}
				return copy(value, transfersOf([value]));
			};
		}
		if (context !== -1) {
			const signal = options?.signal ?? new AbortController().signal;
			args[context] = {
				signal,
				get aborted() {
					return signal.aborted;
				},
				// Reports would reach the caller during render, and hydration takes the
				// result without calling the worker, so the page never hears them.
				progress: () => {},
			} satisfies WorkerCallContext;
		}
		return args;
	};
	if (generator) {
		return (...args: unknown[]) =>
			streamSteps((settle, fail) => {
				const signal =
					context === -1 ? undefined : (args[context] as WorkerCallOptions | undefined)?.signal;
				let open = true;
				const steps = fn(...prepare(args, () => open)) as AsyncGenerator<unknown, unknown, unknown>;
				// As in the browser, an abort, or a value that cannot be copied,
				// fails the step and stops the generator, running its `finally` blocks.
				// A generator that threw has already stopped. An aborted one's callbacks
				// work until it has stopped, and reject with the abort reason; after a
				// failure, they end first.
				const stop = (reason: unknown) => {
					signal?.removeEventListener('abort', onAbort);
					fail(reason);
					(async () => steps.return(undefined))()
						.catch(() => {})
						.then(() => (open = false));
				};
				const onAbort = () => stop(signal!.reason);
				signal?.addEventListener('abort', onAbort);
				const send = (method: StepMethod, value: unknown) => {
					const input = copy(value, transfersOf([value]));
					(async () => {
						const result = await steps[method](input);
						const output = result.value;
						return { value: copy(output, transfersOf([output])), done: result.done === true };
					})().then(
						(result) => {
							if (result.done) {
								open = false;
								signal?.removeEventListener('abort', onAbort);
							}
							settle(result.value, result.done);
						},
						(error) => {
							open = false;
							stop(error);
						},
					);
				};
				send('next', undefined);
				return send;
			});
	}
	const encode = seedEncoder('Worker', name);
	const call = async (args: unknown[]): Promise<unknown> => {
		let open = true;
		let settled = false;
		// The caller waits a few microtasks longer than the export runs.
		const waited = () => !settled;
		const signal =
			context === -1 ? undefined : (args[context] as WorkerCallOptions | undefined)?.signal;
		// Arguments that cannot be copied fail the call before an abort can.
		const prepared = prepare(args, () => open, waited);
		// As in the browser, an abort rejects the call at once. The export runs on
		// until it returns, its callbacks reject with the abort reason, and its
		// result still moves the buffers it marks.
		const running = (async () => {
			try {
				const value = await fn(...prepared);
				return copy(value, transfersOf([value]));
			} finally {
				open = false;
			}
		})();
		try {
			const value = await callbackAnswer(signal, running);
			checkCallbackAnswer(signal, value);
			return value;
		} finally {
			settled = true;
		}
	};
	return (...args: unknown[]) => seededCall(call(args), encode);
}

/**
 * A `module sharedWorker` export as server rendering calls it. The block never
 * loads on the server, where its module state would be shared by every
 * request, so the call rejects, and a `generator` export's stream fails its
 * first step.
 */
export function __sharedWorkerFunction(name: string, generator = false) {
	const fail = () => new Error(`Shared worker function \`${name}\` runs only in the browser.`);
	return generator
		? async function* () {
				throw fail();
			}
		: async () => {
				throw fail();
			};
}

/**
 * A `module server` export without a `ServerCallContext`, as server rendering
 * calls it: directly, as before. A browser call reads its result as devalue
 * text, so `use()` seeds a returned promise's value as the same text, and
 * hydration gets the same Map, Date or BigInt back without calling the server.
 */
export function __serverFunction(fn: (...args: unknown[]) => unknown, name: string) {
	const encode = seedEncoder('Server', name);
	return (...args: unknown[]) => {
		const result = fn(...args);
		return result instanceof Promise ? serverCall(result, encode) : result;
	};
}

/** How a promise settled, in the fields React-style instrumentation uses. */
type Settlement = { status: 'fulfilled'; value: unknown } | { status: 'rejected'; reason: unknown };

/**
 * How each promise that server functions returned has settled. An export may
 * return the same promise again, such as one it memoizes. Before results were
 * wrapped, `use()` recorded the settlement on that promise, so a later render
 * read it at once. Each call's new seeded promise starts out settled the
 * same way. Keeping the settlement, not a seeded promise, keeps no caller's
 * async context alive.
 */
const settlements = new WeakMap<Promise<unknown>, Settlement>();

function serverCall(result: Promise<unknown>, encode: (value: unknown) => string) {
	const call = seed(
		new Promise<unknown>((resolve, reject) =>
			result.then(
				(value) => {
					settlements.set(result, { status: 'fulfilled', value });
					resolve(value);
				},
				(reason) => {
					settlements.set(result, { status: 'rejected', reason });
					reject(reason);
				},
			),
		),
		encode,
	);
	const settled = settlements.get(result) ?? reactFulfillment(result);
	if (settled !== undefined) {
		Object.assign(call, settled);
		// `use()` throws a recorded rejection without observing this promise. The
		// wrapper that saw the promise reject observed it, and reports it if nothing
		// handles that wrapper, so this copy is not reported again.
		if (settled.status === 'rejected') call.catch(() => {});
	}
	return call;
}

/**
 * A promise's fulfillment, when React-style instrumentation already marks it.
 * One marked rejected is left to settle its wrapper as usual: nothing shows
 * that its rejection was observed, so the wrapper must still report it.
 */
function reactFulfillment(promise: Promise<unknown>): Settlement | undefined {
	const { status, value } = promise as { status?: unknown; value?: unknown };
	return status === 'fulfilled' ? { status, value } : undefined;
}

/**
 * Inherit the native constructor so Promise.resolve(call) keeps the promise
 * and its encoder. Share a non-enumerable then instead of installing one on
 * each promise, which would invalidate V8's PromiseThenLookupChain protector.
 * catch and finally delegate to then as well.
 */
const seededPrototype = Object.create(Promise.prototype, {
	then: {
		configurable: true,
		writable: true,
		value(this: Promise<unknown>, ...handlers: Parameters<Promise<unknown>['then']>) {
			const next = Promise.prototype.then.apply(this, handlers);
			Object.setPrototypeOf(next, seededPrototype);
			return next;
		},
	},
	[HYDRATION_SEED_ENCODER]: {
		writable: true,
		// A value derived on the page can be a class instance. Unlike the
		// original result it need not cross the wire, so allow a JSON seed.
		value(value: unknown): string | undefined {
			try {
				return stringify(value);
			} catch {
				return undefined;
			}
		},
	},
});

function seededCall(call: Promise<unknown>, encode: (value: unknown) => string) {
	return seed(new Promise<unknown>((resolve, reject) => call.then(resolve, reject)), encode);
}

function seed(promise: Promise<unknown>, encode: (value: unknown) => string) {
	Object.setPrototypeOf(promise, seededPrototype);
	return Object.assign(promise, { [HYDRATION_SEED_ENCODER]: encode });
}

function seedEncoder(kind: string, name: string) {
	return (value: unknown): string => {
		try {
			return stringify(value);
		} catch (error) {
			throw unseedable(kind, name, error);
		}
	};
}
