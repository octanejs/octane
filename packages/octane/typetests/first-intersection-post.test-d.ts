import { useFirstIntersectionPost, useIntersectionPostScope } from 'octane/dom';
import type { JSX, OpaqueRef } from 'octane/strong/jsx-runtime';
const scope = useIntersectionPostScope('/output', 0.5);
const token: OpaqueRef = useFirstIntersectionPost(scope, 'a', 'text');
const ref: JSX.IntrinsicElements['div']['ref'] = [token, { current: null }];
// @ts-expect-error Only opaque scopes are accepted.
useFirstIntersectionPost({ ...scope }, 'a', 'text');
// @ts-expect-error No callback or serializer runs on observation.
useFirstIntersectionPost(scope, 'a', () => 'text');
// @ts-expect-error No way to trigger delivery.
scope.send('text');
// @ts-expect-error The ref exposes no element.
token.current;
