/** @jsxImportSource octane */
'use client';
import { useLayoutEffect, useRef } from 'octane';

/**
 * Untracks the provided value by turning it into a ref to remove its reactivity.
 *
 * Used to access the passed value inside `React.useEffect` without causing the effect to re-run when the value changes.
 */
export function useValueAsRef<T>(value: T) {
	// OCTANE DIVERGENCE[strong-mode][ordinary:base-ui-utils-strong-helpers]: a plain ref that a
	// layout effect updates, instead of a lazily created holder mutated during render.
	const latest = useRef(value);
	useLayoutEffect(() => {
		latest.current = value;
	});
	return latest;
}
