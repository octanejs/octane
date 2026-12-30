/** Read a media query in the current window. A null query disables observation. */
export declare function useMediaQuery(query: string | null): boolean | null;

/** Read the reduced-motion preference. Returns null until a browser reading is available. */
export declare function useReducedMotion(): boolean | null;
