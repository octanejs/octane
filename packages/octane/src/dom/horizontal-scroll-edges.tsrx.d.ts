import type { RefCallback } from 'octane';

/** Directions with more than one CSS pixel of horizontal scroll remaining. */
export declare function useHorizontalScrollEdges(): readonly [
	scrollerRef: RefCallback<Element>,
	contentRef: RefCallback<Element>,
	edges: { readonly canScrollStart: boolean; readonly canScrollEnd: boolean } | null,
];
