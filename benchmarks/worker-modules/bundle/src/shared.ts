/** Imported by the page and by the worker block. */
export function total(values: number[]): number {
	let sum = 0;
	for (const value of values) sum += value;
	return sum;
}
