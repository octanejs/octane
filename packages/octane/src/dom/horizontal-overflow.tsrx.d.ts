import type { RefCallback } from 'octane';

/** Measure horizontal scroll extent beyond the mount-time tolerance in CSS pixels. */
export declare function useHorizontalOverflow(
	initialTolerancePx?: number,
): readonly [
	scrollerRef: RefCallback<Element>,
	contentRef: RefCallback<Element>,
	overflowing: boolean | null,
];
