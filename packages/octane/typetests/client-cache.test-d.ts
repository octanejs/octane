import { cache, cacheSignal, use } from 'octane';
import { cache as serverCache, cacheSignal as serverSignal } from 'octane/server';

const read = cache(async (id: string, count = 1) => ({ id, count }));
const result: { id: string; count: number } = use(read('x'));
const promise: Promise<typeof result> = read('x', 2);
// @ts-expect-error Default parameter types are inferred.
read('x', 'two');
// @ts-expect-error The argument tuple of the cached function is preserved.
read(42);
// @ts-expect-error A required argument is still required.
read();
const identity = cache(<T>(value: T) => value);
const literal: 42 = identity(42 as const);
const same: typeof read = serverCache(read);
const signal: AbortSignal | null = cacheSignal();
const server: typeof signal = serverSignal();
