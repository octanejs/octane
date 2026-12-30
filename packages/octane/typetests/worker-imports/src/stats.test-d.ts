import {
	batches,
	digits,
	fails,
	label,
	loose,
	measure,
	opaque,
	total,
} from './routes/stats.tsrx?octane-worker';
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

// A generator returns its values as a stream, which the page can also stop.
const batch: Promise<IteratorResult<number[], number>> = batches([1, 2]).next();
const stopped: Promise<IteratorResult<number[], number>> = batches([1]).return(1);
// So does a generator whose return type is wider than a generator's.
const digit: Promise<IteratorResult<number>> = digits(2).next();
// One whose return type names no values streams unknown ones.
const value: Promise<IteratorResult<unknown, unknown>> = opaque().next();
export { batch, digit, stopped, value };

// A function argument stays on the page, which may answer at once or later.
const named: Promise<string> = label(1, (value) => `#${value}`);
const namedLater: Promise<string> = label(1, async (value) => `#${value}`);
export { named, namedLater };

// @ts-expect-error the page's answer has the type the worker awaits
label(1, (value) => value);

// Only a generator streams, so `any` and `never` results stay promises.
const anything: Promise<number> = loose();
const failed: Promise<void> = fails().catch(() => {});
export { anything, failed };

// @ts-expect-error a generator's call is a stream, not a promise
export const all: Promise<number[]> = batches([1]);

measure(new ArrayBuffer(8), {
	// @ts-expect-error the page cannot supply the worker's context
	aborted: true,
});

// @ts-expect-error the import holds only the block's exports, not the component
export { Stats } from './routes/stats.tsrx?octane-worker';
