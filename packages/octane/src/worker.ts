/**
 * `octane/worker`: the one Octane entry a `module worker` block may import.
 *
 * A worker function's arguments and result are copied with structured clone.
 * `transfer(value, buffers)` marks an argument the page passes, or a result the
 * function returns, so that `buffers` move to the other thread instead: the
 * sender's copies are detached once the call is sent. Mark the argument or the
 * result itself, not a value nested inside it.
 */
export { transfer } from './worker-protocol.js';

/**
 * A worker function's optional final parameter. The page passes
 * `WorkerCallOptions` in its place. Aborting the page's signal rejects the call
 * at once and aborts `signal` in the worker, which a call sees only when it
 * awaits.
 */
export interface WorkerCallContext {
	readonly signal: AbortSignal;
}

/** What the page passes in place of a worker function's `WorkerCallContext`. */
export interface WorkerCallOptions {
	signal?: AbortSignal;
}
