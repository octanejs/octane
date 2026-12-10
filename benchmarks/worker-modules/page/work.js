/** The functions a `module worker` block would export. */
import { rows, sortRows, summarize } from './data.js';

export function noop() {}
export function echo(value) {
	return value;
}
export function count(value) {
	return value.length;
}
export function makeRows(n) {
	return rows(n);
}
export function byteLength(buffer) {
	return buffer.byteLength;
}
export { sortRows, summarize };
export * from './shapes.js';

/**
 * Spin for `ms` without yielding, as CPU-bound worker code does. With a shared
 * `flag`, poll it every `every` iterations and stop once it is set.
 */
export function busy(ms, flag, every = 10_000) {
	const end = performance.now() + ms;
	let iterations = 0;
	let x = 0;
	while (performance.now() < end) {
		for (let index = 0; index < every; index++) x = (x * 31 + index) | 0;
		iterations += every;
		if (flag !== null && Atomics.load(flag, 0) !== 0) return { aborted: true, iterations, x };
	}
	return { aborted: false, iterations, x };
}
