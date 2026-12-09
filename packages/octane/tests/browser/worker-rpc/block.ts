// What a compiled `module worker` block exports, as the host imports it.
import { transfer, type WorkerCallContext } from 'octane/worker';

let calls = 0;

export function count() {
	return ++calls;
}

export function sortInPlace(values: number[]) {
	return values.sort((a, b) => a - b);
}

export async function fail() {
	class QuotaError extends Error {
		override name = 'QuotaError';
	}
	throw new QuotaError('over quota');
}

export function throwValue() {
	throw { code: 42 };
}

export function returnFunction() {
	return () => {};
}

export function byteLength(buffer: ArrayBuffer) {
	return buffer.byteLength;
}

let made = new ArrayBuffer(0);

export function makeBuffer(size: number) {
	made = new ArrayBuffer(size);
	return transfer(made, [made]);
}

export function madeLength() {
	return made.byteLength;
}

export function withDefault(a: number, b = 2, context?: WorkerCallContext) {
	return `${a + b} ${context!.signal.aborted}`;
}

let sawAbort = false;

export async function waitForAbort(context: WorkerCallContext) {
	if (!context.signal.aborted) {
		await new Promise((resolve) => context.signal.addEventListener('abort', resolve));
	}
	sawAbort = true;
}

export function abortSeen() {
	return sawAbort;
}

let spun = { sawAbort: false, ms: 0 };

/** Reports once, then loops without awaiting until the page aborts or `limit` ms pass. */
export function spin(limit: number, context: WorkerCallContext) {
	const start = performance.now();
	context.progress(1);
	while (!context.aborted && performance.now() - start < limit);
	spun = { sawAbort: context.aborted, ms: performance.now() - start };
}

export function lastSpin() {
	return spun;
}

export function countTo(total: number, context: WorkerCallContext) {
	for (let i = 1; i <= total; i++) context.progress(i);
	return total;
}

// Each worker has its own copy of the block.
const copy = Math.random();

export async function copyAfter(ms: number) {
	await new Promise((resolve) => setTimeout(resolve, ms));
	return copy;
}
