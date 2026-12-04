'use client';
import * as React from 'octane';
import { useStableCallback } from '@octanejs/base-ui-utils/useStableCallback';
import { useAnimationsFinished } from './useAnimationsFinished';

/**
 * Calls the provided function when the CSS open/close animation or transition completes.
 */
export function useOpenChangeComplete(parameters: UseOpenChangeCompleteParameters) {
	const { enabled = true, open, ref, batch = false, onComplete: onCompleteParam } = parameters;

	const onComplete = useStableCallback(onCompleteParam);
	const runOnceAnimationsFinish = useAnimationsFinished(ref, false, batch);

	React.useEffect(() => {
		if (!enabled) {
			return undefined;
		}

		const abortController = new AbortController();

		// Opening waits for `[data-starting-style]` to be removed; each open change watches anew.
		runOnceAnimationsFinish(onComplete, abortController.signal, open);

		return () => {
			abortController.abort();
		};
	});
}

export interface UseOpenChangeCompleteParameters {
	/**
	 * Whether the hook is enabled.
	 * @default true
	 */
	enabled?: boolean | undefined;
	/**
	 * Whether the element is open.
	 */
	open?: boolean | undefined;
	/**
	 * Ref to the element being closed.
	 */
	ref: React.RefObject<HTMLElement | null>;
	/**
	 * Whether completions ready in the same microtask may be coalesced into a single commit.
	 * Only safe when `onComplete` doesn't read state that another completion can change.
	 * @default false
	 */
	batch?: boolean | undefined;
	/**
	 * Function to call when the animation completes (or there is no animation).
	 */
	onComplete: () => void;
}

export interface UseOpenChangeCompleteState {}
