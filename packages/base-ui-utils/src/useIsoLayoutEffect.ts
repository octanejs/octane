'use client';
// OCTANE DIVERGENCE[strong-mode][ordinary:base-ui-utils-strong-helpers]: Octane's server
// `useLayoutEffect` is already a no-op, so the isomorphic alias is the hook itself.
// Strong modules import `useLayoutEffect` from octane directly, where the compiler checks it.
export { useLayoutEffect as useIsoLayoutEffect } from 'octane';
