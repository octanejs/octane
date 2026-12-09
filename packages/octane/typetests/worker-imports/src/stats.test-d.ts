import { measure, total } from './routes/stats.tsrx?octane-worker';
import * as stats from './routes/stats.tsrx?octane-worker';

// A worker function is async on the page, even when it is synchronous.
const sum: Promise<number> = total([1, 2]);
const viaNamespace: Promise<number> = stats.total([3]);
// The page passes call options in place of the worker's context.
const size: Promise<number> = measure(new ArrayBuffer(8), {
	signal: new AbortController().signal,
	onProgress: (value: number) => value,
});
export { size, sum, viaNamespace };

// @ts-expect-error a worker result arrives only as a promise
export const now: number = total([1]);

measure(new ArrayBuffer(8), {
	// @ts-expect-error the page cannot supply the worker's context
	aborted: true,
});

// @ts-expect-error the import holds only the block's exports, not the component
export { Stats } from './routes/stats.tsrx?octane-worker';
