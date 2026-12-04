/** @jsxImportSource octane */
'use client';
import * as React from 'octane';

/**
 * A React.useEffect equivalent that runs once, when the component is mounted.
 */
export function useOnMount(fn: React.EffectCallback) {
	// OCTANE DIVERGENCE[strong-mode][ordinary:base-ui-utils-strong-helpers]: the callback is an
	// effect event, so the inferred dependencies are empty instead of an explicit `[]`.
	const onMount = React.useEffectEvent(fn);
	React.useEffect(() => onMount());
}
