import { useMemo, useRef } from 'octane';

import { subSlot } from './internal';

/** Create a value once for the component lifetime. */
export function useConst<T>(factory: () => T, slot?: symbol): T {
	const ref = useRef<T | undefined>(undefined, subSlot(slot, 'const'));
	if (ref.current === undefined) ref.current = factory();
	return ref.current;
}

/** Stable function identity that always calls the latest implementation. */
export function useStableFn<T extends (...args: any[]) => any>(fn: T, slot?: symbol): T {
	const ref = useRef(fn, subSlot(slot, 'stable-fn'));
	ref.current = fn;
	return useMemo(
		() => ((...args: any[]) => ref.current(...args)) as T,
		[],
		subSlot(slot, 'stable-identity'),
	);
}
