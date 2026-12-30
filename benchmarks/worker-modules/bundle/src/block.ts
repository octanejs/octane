/** Stands in for `x.tsrx?octane-worker`: the exports of one file's worker block. */
import { total } from './shared.ts';

export async function summarize(values: number[]) {
	// A dynamic import inside worker code, as a library might do.
	const { weigh } = await import('./lazy.ts');
	return { total: total(values), mean: weigh(values), inWorker: typeof document === 'undefined' };
}
