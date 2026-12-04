/** @jsxImportSource octane */
'use client';
import { useLinkedState } from 'octane';

/**
 * Returns a previous value of its argument.
 * @param value Current value.
 * @returns Previous value, or null if there is no previous value.
 */
export function usePreviousValue<T>(value: T): T | null {
	// OCTANE DIVERGENCE[strong-mode][ordinary:base-ui-utils-strong-helpers]: linked state
	// reconciles a changed value in the same render instead of a render-phase setter.
	const [previous] = useLinkedState(value, (_value, linked): T | null =>
		linked === undefined ? null : linked.source,
	);
	return previous;
}
