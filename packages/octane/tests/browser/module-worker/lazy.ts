// `label.ts` is a chunk of its own, shared with the page, so loading this file
// would preload it through `document`. A hot update to it reaches both sides.
import { label } from './label.ts';

export const where = async () =>
	label(`${typeof document} ${(await import('./deeper.ts')).deeper}`);
