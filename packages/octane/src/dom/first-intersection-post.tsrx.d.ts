import type { OpaqueRef } from 'octane/jsx-runtime';

declare class IntersectionPostScope {
	private readonly scope: never;
}
export type { IntersectionPostScope };

/** Fix a same-origin destination and viewport threshold for this mount. */
export declare function useIntersectionPostScope(
	initialPath: string,
	initialRatio: number,
): IntersectionPostScope;

/** Attempt one credential-free text POST per scope and key at the first qualifying sample. */
export declare function useFirstIntersectionPost(
	scope: IntersectionPostScope,
	key: string,
	body: string,
): OpaqueRef;
