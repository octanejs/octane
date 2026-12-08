/** Loaded on demand by the worker block, and by the page. */
import { total } from './shared.ts';
export function weigh(values: number[]): number {
	return total(values) / values.length;
}
