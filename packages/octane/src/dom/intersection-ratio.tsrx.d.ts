import type { RefCallback } from 'octane';

/** Observe one element against the viewport at thresholds copied once per mount. */
export declare function useIntersectionRatio(
	initialThresholds: readonly number[],
): readonly [ref: RefCallback<Element>, ratio: number | null];
