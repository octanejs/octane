import { next, ticks, wait } from './routes/counter.tsrx?octane-shared-worker';

// A shared worker function is async on the page, as a dedicated one's is.
const count: Promise<number> = next();
// The page passes call options in place of the worker's context.
const waited: Promise<number> = wait(1, { signal: new AbortController().signal });
// A generator returns its values as a stream.
const tick: Promise<IteratorResult<number>> = ticks(2).next();
export { count, tick, waited };

// @ts-expect-error a shared worker result arrives only as a promise
export const now: number = next();

// @ts-expect-error the import holds only the block's exports, not the component
export { Counter } from './routes/counter.tsrx?octane-shared-worker';
