/** @jsxImportSource octane */
'use client';
import * as React from 'octane';
import { AnimationFrame } from '@octanejs/base-ui-utils/useAnimationFrame';

export type TransitionStatus = 'starting' | 'ending' | 'idle' | undefined;

/**
 * Provides a status string for CSS animations.
 * @param open - a boolean that determines if the element is open.
 * @param enableIdleState - a boolean that enables the `'idle'` state between `'starting'` and `'ending'`
 * @param deferEndingState - a boolean that delays the `'ending'` state by a frame
 * @param animateInitialOpen - a boolean that makes an element which mounts already open still go
 *   through `'starting'`. Off by default so content that was open on the first render (a
 *   `defaultOpen` popup on page load, SSR'd markup) doesn't animate in.
 */
export function useTransitionStatus(
	open: boolean,
	enableIdleState: boolean = false,
	deferEndingState: boolean = false,
	animateInitialOpen: boolean = false,
) {
	// OCTANE DIVERGENCE[strong-shared-layers][ordinary:base-ui-strong-transition-status]: upstream advances
	// `mounted` and the status with render-phase setters and a synchronous effect update. Linked
	// state applies the same transitions in the render that sees `open` change. Queued
	// `setMounted` calls fold in first, so a caller that mounts in the same batch skips
	// `'starting'` as upstream does.
	const [state, setState] = React.useLinkedState(
		(open ? 1 : 0) | (deferEndingState ? 2 : 0),
		(_flags, previous: { value: TransitionState } | undefined): TransitionState => {
			let mounted = previous === undefined ? open && !animateInitialOpen : previous.value.mounted;
			let status: TransitionStatus =
				previous === undefined
					? open && enableIdleState
						? 'idle'
						: undefined
					: previous.value.status;
			if (open && !mounted) {
				mounted = true;
				status = 'starting';
			} else if (open && enableIdleState && previous !== undefined && status !== 'idle') {
				status = 'starting';
			}
			if (!open && mounted && status !== 'ending' && !deferEndingState) {
				status = 'ending';
			}
			return previous !== undefined &&
				mounted === previous.value.mounted &&
				status === previous.value.status
				? previous.value
				: { mounted, status };
		},
	);
	const { mounted } = state;
	// Upstream resets an ending status once the closed element unmounts.
	const transitionStatus =
		!open && !mounted && state.status === 'ending' ? undefined : state.status;
	const setTransitionStatus = React.useCallback(
		(status: TransitionStatus) =>
			setState((previous) =>
				previous.status === status ? previous : { mounted: previous.mounted, status },
			),
		[],
	);
	const setMounted = React.useCallback<React.Dispatch<React.SetStateAction<boolean>>>(
		(next) =>
			setState((previous) => {
				const nextMounted = typeof next === 'function' ? next(previous.mounted) : next;
				return nextMounted === previous.mounted
					? previous
					: { mounted: nextMounted, status: previous.status };
			}),
		[],
	);

	React.useLayoutEffect(() => {
		if (!open && mounted && transitionStatus !== 'ending' && deferEndingState) {
			const frame = AnimationFrame.request(() => {
				setTransitionStatus('ending');
			});

			return () => {
				AnimationFrame.cancel(frame);
			};
		}

		return undefined;
	});

	React.useLayoutEffect(() => {
		if (!open || enableIdleState) {
			return undefined;
		}

		const frame = AnimationFrame.request(() => {
			// Avoid `flushSync` here due to Firefox.
			// See https://github.com/mui/base-ui/pull/3424
			setTransitionStatus(undefined);
		});

		return () => {
			AnimationFrame.cancel(frame);
		};
	});

	React.useLayoutEffect(() => {
		if (!open || !enableIdleState) {
			return undefined;
		}

		const frame = AnimationFrame.request(() => {
			setTransitionStatus('idle');
		});

		return () => {
			AnimationFrame.cancel(frame);
		};
	});

	return {
		mounted,
		setMounted,
		transitionStatus,
	};
}

interface TransitionState {
	mounted: boolean;
	status: TransitionStatus;
}
