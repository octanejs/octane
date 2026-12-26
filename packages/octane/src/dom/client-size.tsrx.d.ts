import type { RefCallback } from 'octane';

/** Sample clientWidth and clientHeight on layout commits and content-box resizes. */
export declare function useClientSize(): readonly [
	ref: RefCallback<Element>,
	size: { readonly width: number; readonly height: number } | null,
];
