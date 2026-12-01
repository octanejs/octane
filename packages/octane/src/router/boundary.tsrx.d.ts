// Declarations for boundary.tsrx; see components.tsrx.d.ts.
import type { OctaneNode } from 'octane';
import type { Match } from './index.ts';

/** Wraps one match in the `@try` its route's `pending`, `catch` and `notFound` describe. */
export declare function RouteBoundary(props: { match: Match }): OctaneNode;
