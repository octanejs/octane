import type { RefCallback } from 'octane';

/** Observe one element's logical size. The size is null until the first measurement. */
export declare function useElementSize(
	box: 'border-box' | 'content-box',
): readonly [ref: RefCallback<Element>, size: ResizeObserverSize | null];
