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
