/** @jsxImportSource octane */
'use client';
import * as React from 'octane';
import { addEventListener } from '@octanejs/base-ui-utils/addEventListener';
import { useMergedRefs } from '@octanejs/base-ui-utils/useMergedRefs';
import { AnimationFrame } from '@octanejs/base-ui-utils/useAnimationFrame';
import { useStableCallback } from '@octanejs/base-ui-utils/useStableCallback';
import { warn } from '@octanejs/base-ui-utils/warn';
import { ownerWindow } from '@octanejs/base-ui-utils/owner';
import type { HTMLProps } from '../../internals/types';
import { createChangeEventDetails } from '../../internals/createBaseUIEventDetails';
import { REASONS } from '../../internals/reasons';
import { useOpenChangeComplete } from '../../internals/useOpenChangeComplete.tsrx';
import { useAnimationsFinished } from '../../internals/useAnimationsFinished';
import * as CollapsiblePanelDataAttributes from './CollapsiblePanelDataAttributes';
import type { CollapsibleRoot } from '../root/CollapsibleRoot.tsrx';
import type { TransitionStatus } from '../../internals/useTransitionStatus';

type AnimationType = 'css-transition' | 'css-animation' | 'none';

interface Dimensions {
	height: number | undefined;
	width: number | undefined;
}

const EMPTY_DIMENSIONS: Dimensions = {
	height: undefined,
	width: undefined,
};

interface PanelMotion {
	/** The panel opens without motion, so it reports `idle` while the root is `starting`. */
	forceIdle: boolean;
	/** The panel animates with CSS keyframes. */
	keyframes: boolean;
	lastMeasured: Dimensions;
}

const INITIAL_MOTION: PanelMotion = {
	forceIdle: false,
	keyframes: false,
	lastMeasured: EMPTY_DIMENSIONS,
};

function samePanelMotion(previous: PanelMotion, next: PanelMotion) {
	return (
		previous.forceIdle === next.forceIdle &&
		previous.keyframes === next.keyframes &&
		previous.lastMeasured === next.lastMeasured
	);
}

export function useCollapsiblePanel(
	parameters: UseCollapsiblePanelParameters,
): UseCollapsiblePanelReturnValue {
	const {
		externalRef,
		hiddenUntilFound,
		id: idParam,
		keepMounted,
		mounted,
		onOpenChange,
		open,
		setMounted,
		setOpen,
		transitionStatus,
	} = parameters;

	const panelRef = React.useRef<HTMLDivElement | null>(null);
	const animationTypeRef = React.useRef<AnimationType | null>(null);
	const [dimensions, setDimensionsUnwrapped] = React.useState<Dimensions>(EMPTY_DIMENSIONS);
	const lastMeasuredDimensionsRef = React.useRef<Dimensions>(EMPTY_DIMENSIONS);
	// `beforematch` should reveal the matched content immediately, so the next
	// open cycle skips author-defined motion once and then returns to normal.
	const shouldSkipNextOpenRef = React.useRef(false);
	// Keyframe mount animations on initially open panels cause a visible layout
	// shift during the server-rendered first paint, so suppress that first open
	// lifecycle until the panel has been closed once.
	const [preventMountAnimation] = React.useLinkedState<boolean, boolean>(
		open,
		(isOpen, previous) => (previous === undefined ? isOpen : isOpen && previous.value),
	);
	// React.Activity tears down Effects while preserving state, so revealing an
	// already-open panel would otherwise replay its CSS keyframe open animation.
	// Closing ends the suppressed lifecycle.
	const [preventActivityResumeAnimation, setPreventActivityResumeAnimation] = React.useLinkedState<
		boolean,
		boolean
	>(open, (isOpen, previous) => isOpen && (previous?.value ?? false));
	// Some open paths intentionally bypass motion, but the shared root transition
	// status still advances asynchronously. Override the panel to idle so its data
	// attributes and dimension cleanup reflect the immediate open state.
	const forcePanelIdleRef = React.useRef(false);
	const pendingTemporaryStyleRestoreRef = React.useRef<(() => void) | null>(null);

	const mergedPanelRef = useMergedRefs(externalRef, panelRef);
	// The latest committed `open`, for callbacks that settle after a later render.
	const isOpen = React.useEffectEvent(() => open);
	// Only used to handle panel close
	const runOnceCloseAnimationsFinish = useAnimationsFinished(panelRef);

	const hidden = !open && !mounted;
	const shouldPreventOpenAnimation =
		open && (preventMountAnimation || preventActivityResumeAnimation);
	// The layout effect below measures the panel between temporary style writes, so it
	// keeps its results in refs. This snapshot publishes what render needs from them
	// after every commit that can run that effect.
	const motion = React.useTrackedLayoutSnapshot(
		() => {
			void [mounted, open, shouldPreventOpenAnimation, transitionStatus];
			const keyframes = animationTypeRef.current === 'css-animation';
			return {
				forceIdle: forcePanelIdleRef.current,
				keyframes,
				// The last measured size only matters to keyframe closes.
				lastMeasured: keyframes ? lastMeasuredDimensionsRef.current : EMPTY_DIMENSIONS,
			};
		},
		{ initial: INITIAL_MOTION, equal: samePanelMotion },
	);
	const panelTransitionStatus = motion.forceIdle ? 'idle' : transitionStatus;
	const renderedDimensions =
		!open &&
		mounted &&
		// This fallback only restores a previously measured pixel size after the live
		// dimensions state has been reset back to `auto`.
		motion.keyframes &&
		dimensions.height === undefined &&
		dimensions.width === undefined
			? motion.lastMeasured
			: dimensions;
	const shouldPersistHiddenTransitionStyles = hiddenUntilFound && hidden && !motion.keyframes;

	// Most measured dimensions are reused later when CSS keyframe closes need a
	// pixel size after the rendered dimensions have been reset back to `auto`.
	// Passing `false` is only for clearing the current dimensions state.
	const setDimensions = useStableCallback(
		(nextDimensions: Dimensions, shouldCacheMeasurement: boolean = true) => {
			if (shouldCacheMeasurement) {
				lastMeasuredDimensionsRef.current = nextDimensions;
			}

			setDimensionsUnwrapped(nextDimensions);
		},
	);

	const restorePendingTemporaryStyle = useStableCallback(() => {
		pendingTemporaryStyleRestoreRef.current?.();
		pendingTemporaryStyleRestoreRef.current = null;
	});

	const setPendingTemporaryStyleRestore = useStableCallback((restore: () => void) => {
		restorePendingTemporaryStyle();
		pendingTemporaryStyleRestoreRef.current = () => {
			pendingTemporaryStyleRestoreRef.current = null;
			restore();
		};
	});

	// React.Activity unmounts Effects while preserving component state. If that
	// teardown happens while an already-open keyframe panel is visible, remember
	// to suppress the replayed open animation on the next committed reveal.
	const markActivityResumeAnimationSuppressed = useStableCallback(() => {
		if (open && mounted && animationTypeRef.current === 'css-animation') {
			setPreventActivityResumeAnimation(true);
		}
	});

	React.useEffect(() => {
		return () => {
			markActivityResumeAnimationSuppressed();
			restorePendingTemporaryStyle();
		};
	});

	React.useLayoutEffect(() => {
		// The idle override is temporary for open paths that skip motion. Keep it
		// while the shared root still reports `starting`, then drop it once the root
		// transition state catches up.
		if (transitionStatus !== 'starting') {
			forcePanelIdleRef.current = false;
		}

		const panel = panelRef.current;
		if (!panel) {
			return undefined;
		}

		// `beforematch` can temporarily force a `0s` motion duration so the matched
		// content reveals immediately. Restore the authored duration before detecting
		// the next close animation type, otherwise that first close is misread as
		// "no motion" and the close transition or keyframe gets skipped.
		if (!open && pendingTemporaryStyleRestoreRef.current) {
			restorePendingTemporaryStyle();
		}

		const animationType = getAnimationType(panel, shouldPreventOpenAnimation);
		animationTypeRef.current = animationType;

		// Initially open keyframe panels skip their first paint animation to avoid
		// layout shift, but we still need to cache the expanded size so the first
		// close animation can start from pixels instead of `auto`.
		if (
			open &&
			transitionStatus === 'idle' &&
			preventMountAnimation &&
			animationType === 'css-animation'
		) {
			lastMeasuredDimensionsRef.current = getDimensions(panel);
			return undefined;
		}

		// Handle the opening pass: measure the expanded size and, when necessary,
		// neutralize author-defined motion so the panel can open immediately.
		if (open && transitionStatus === 'starting') {
			// `beforematch` opens should reveal the panel immediately so find-in-page
			// does not wait for the author-defined transition or animation to finish.
			const skipNextOpen = shouldSkipNextOpenRef.current;
			shouldSkipNextOpenRef.current = false;

			if (animationType === 'none') {
				setDimensions(getDimensions(panel));
				forcePanelIdleRef.current = true;
				return undefined;
			}

			if (animationType === 'css-transition') {
				const restoreLayoutStyles = resetLayoutStyles(panel);
				setDimensions(getDimensions(panel));

				if (!skipNextOpen) {
					return restoreLayoutStyles;
				}

				const restoreTransitionDuration = setTemporaryStyle(panel, 'transition-duration', '0s');
				setPendingTemporaryStyleRestore(restoreTransitionDuration);
				forcePanelIdleRef.current = true;
				return restoreLayoutStyles;
			}

			setDimensions(getDimensions(panel));

			const restoreAnimationName = setTemporaryStyle(panel, 'animation-name', 'none');
			if (!skipNextOpen) {
				restoreAnimationName();
				return undefined;
			}

			const restoreAnimationDuration = setTemporaryStyle(panel, 'animation-duration', '0s');

			restoreAnimationName();
			setPendingTemporaryStyleRestore(restoreAnimationDuration);
			forcePanelIdleRef.current = true;

			return undefined;
		}

		// Capture the current size as soon as close is requested, before the
		// deferred ending phase applies closed styles. This keeps close transitions
		// starting from a measured pixel value, including interrupted opens.
		if (!open && mounted && (transitionStatus === 'idle' || transitionStatus === 'starting')) {
			if (animationType === 'none') {
				setDimensions(EMPTY_DIMENSIONS, false);
				setMounted(false);
				return undefined;
			}

			setDimensions(getDimensions(panel));
			return undefined;
		}

		if (transitionStatus !== 'ending') {
			return undefined;
		}

		// Reachable when `transitionStatus` already flipped to `ending` before this effect ran, so
		// the close branch above was skipped. Without motion there is nothing to wait for, so unmount
		// here instead of deferring to the animation-finished path below.
		if (animationType === 'none') {
			setMounted(false);
			return undefined;
		}

		const nextDimensions = getDimensions(panel);
		const hasMeasuredSize = nextDimensions.height > 0 || nextDimensions.width > 0;

		if (!hasMeasuredSize) {
			setMounted(false);
			return undefined;
		}

		setDimensions(nextDimensions);

		if (animationType === 'css-animation') {
			const restoreAnimationName = setTemporaryStyle(panel, 'animation-name', 'none');
			restoreAnimationName();
		}

		return undefined;
	});

	React.useLayoutEffect(() => {
		if (
			!open &&
			mounted &&
			transitionStatus !== 'ending' &&
			animationTypeRef.current === 'css-transition' &&
			dimensions.height !== undefined
		) {
			// The measured pixel size has committed. Flush that starting layout
			// before the next animation-frame update applies the ending style;
			// Octane can commit that update before the browser's next style flush.
			panelRef.current?.getBoundingClientRect();
		}
	});

	useOpenChangeComplete({
		enabled: open && mounted && panelTransitionStatus === 'idle',
		open: true,
		ref: panelRef,
		onComplete() {
			// `useOpenChangeComplete` only aborts from its effect cleanup, which React runs in the
			// post-paint passive flush. An animation's `finished` microtask can resolve after the render
			// that set `open` to `false` but before that cleanup, so re-check the latest value here.
			// Clearing the measured size in that window would make the close transition start from
			// `height: 0` instead of the expanded pixel height.
			if (!open) {
				return;
			}

			setDimensions(EMPTY_DIMENSIONS, false);
		},
	});

	// Closing panels need extra sequencing beyond `useOpenChangeComplete`.
	// This passive effect runs after the `ending` render has committed, so
	// `[data-ending-style]` is already present. Chrome can still register the
	// exit transition one frame later when an Accordion closes one item while
	// opening another, so wait one frame before watching animations.
	// See https://github.com/mui/base-ui/issues/3099
	React.useEffect(() => {
		if (open || !mounted || panelTransitionStatus !== 'ending') {
			return undefined;
		}

		const panel = panelRef.current;
		if (!panel) {
			return undefined;
		}

		const abortController = new AbortController();
		let endingStyleFrame = -1;

		function handleComplete() {
			// Same post-paint race as the `useOpenChangeComplete` callback above, except `open` is
			// captured by this effect's closure and always `false` here, so read the latest value from
			// a ref. Unmounting a panel that has already reopened would drop it from the DOM.
			if (isOpen()) {
				return;
			}

			setMounted(false);
			setDimensions(EMPTY_DIMENSIONS, false);
		}

		endingStyleFrame = AnimationFrame.request(() => {
			runOnceCloseAnimationsFinish(handleComplete, abortController.signal);
		});

		return () => {
			AnimationFrame.cancel(endingStyleFrame);
			abortController.abort();
		};
	});

	React.useLayoutEffect(() => {
		const panel = panelRef.current;

		if (!panel || !hiddenUntilFound || !hidden) {
			return;
		}

		// React only supports a boolean for the `hidden` attribute and forces
		// legit string values to booleans so we have to force it back in the DOM
		// when necessary: https://github.com/react/react/issues/24740
		panel.setAttribute('hidden', 'until-found');
	});

	React.useEffect(function registerBeforeMatchListener() {
		const panel = panelRef.current;
		if (!panel) {
			return undefined;
		}

		function handleBeforeMatch(event: Event) {
			const eventDetails = createChangeEventDetails(REASONS.none, event);

			onOpenChange(true, eventDetails);

			if (eventDetails.isCanceled) {
				return;
			}

			shouldSkipNextOpenRef.current = true;
			setOpen(true);
		}

		return addEventListener(panel, 'beforematch', handleBeforeMatch);
	});

	const shouldRender = keepMounted || hiddenUntilFound || mounted || open;

	return {
		height: renderedDimensions.height,
		props: {
			...(shouldPersistHiddenTransitionStyles
				? { [CollapsiblePanelDataAttributes.startingStyle]: '' }
				: undefined),
			hidden,
			id: idParam,
		},
		ref: mergedPanelRef,
		shouldPreventOpenAnimation,
		shouldRender,
		transitionStatus: panelTransitionStatus,
		width: renderedDimensions.width,
	};
}

function getDimensions(element: HTMLElement) {
	return {
		height: element.scrollHeight,
		width: element.scrollWidth,
	};
}

function getAnimationType(
	element: HTMLElement,
	hasSuppressedMountAnimation: boolean,
): AnimationType {
	const panelStyles = ownerWindow(element).getComputedStyle(element);
	const hasAnimation =
		(panelStyles.animationName
			.split(',')
			.map((name) => name.trim())
			.some((name) => name !== '' && name !== 'none') ||
			hasSuppressedMountAnimation) &&
		hasNonZeroDuration(panelStyles.animationDuration);
	const hasTransition = hasNonZeroDuration(panelStyles.transitionDuration);

	if (hasAnimation && hasTransition) {
		/* istanbul ignore else -- `process.env.NODE_ENV` is a build-time constant under test */
		if (process.env.NODE_ENV !== 'production') {
			warn(
				'CSS transitions and CSS animations both detected on Collapsible or Accordion panel.',
				'Only one of either animation type should be used.',
			);
		}

		return 'css-transition';
	}

	if (hasTransition) {
		return 'css-transition';
	}

	if (hasAnimation) {
		return 'css-animation';
	}

	return 'none';
}

function hasNonZeroDuration(value: string) {
	return value
		.split(',')
		.map((part) => part.trim())
		.some((part) => part !== '' && Number.parseFloat(part) > 0);
}

/**
 * Temporarily overrides an inline style property and returns a cleanup that
 * restores the previous inline value and priority.
 * @param element - The element whose inline style should be updated.
 * @param property - The CSS property name to override.
 * @param value - The temporary value to assign.
 * @returns A cleanup function that restores the original inline style state.
 */
function setTemporaryStyle(element: HTMLElement, property: string, value: string): () => void {
	const previousValue = element.style.getPropertyValue(property);
	const previousPriority = element.style.getPropertyPriority(property);

	element.style.setProperty(property, value);

	return () => {
		if (previousValue === '') {
			element.style.removeProperty(property);
			return;
		}

		element.style.setProperty(property, previousValue, previousPriority);
	};
}

/**
 * Temporarily resets inline alignment styles that can distort scroll-based
 * size measurements, then restores them on the next animation frame.
 * @param element - The panel element being measured.
 * @returns A cleanup function that cancels the scheduled restore and reapplies
 * the original inline layout styles immediately.
 */
function resetLayoutStyles(element: HTMLElement): () => void {
	const originalLayoutStyles = {
		'justify-content': element.style.justifyContent,
		'align-items': element.style.alignItems,
		'align-content': element.style.alignContent,
		'justify-items': element.style.justifyItems,
	};

	Object.keys(originalLayoutStyles).forEach((key) => {
		element.style.setProperty(key, 'initial', 'important');
	});

	function restoreLayoutStyles() {
		Object.entries(originalLayoutStyles).forEach(([key, value]) => {
			if (value === '') {
				element.style.removeProperty(key);
				return;
			}

			element.style.setProperty(key, value);
		});
	}

	const frame = AnimationFrame.request(restoreLayoutStyles);

	return () => {
		AnimationFrame.cancel(frame);
		restoreLayoutStyles();
	};
}

export interface UseCollapsiblePanelParameters {
	externalRef: React.Ref<HTMLDivElement>;
	/**
	 * Allows the browser's built-in page search to find and expand the panel contents.
	 *
	 * Overrides the `keepMounted` prop and uses `hidden="until-found"`
	 * to hide the element without removing it from the DOM.
	 */
	hiddenUntilFound: boolean;
	/**
	 * The `id` attribute of the panel.
	 */
	id: React.HTMLAttributes<Element>['id'];
	/**
	 * Whether to keep the element in the DOM while the panel is closed.
	 * This prop is ignored when `hiddenUntilFound` is used.
	 */
	keepMounted: boolean;
	/**
	 * Whether the collapsible panel is mounted for transition and hidden-state
	 * purposes. This can be `false` while the element remains in the DOM when
	 * `keepMounted` or `hiddenUntilFound` is enabled.
	 */
	mounted: boolean;
	onOpenChange: (open: boolean, eventDetails: CollapsibleRoot.ChangeEventDetails) => void;
	/**
	 * Whether the collapsible panel is currently open.
	 */
	open: boolean;
	setMounted: (nextMounted: boolean) => void;
	setOpen: (nextOpen: boolean) => void;
	transitionStatus: TransitionStatus;
}

export interface UseCollapsiblePanelReturnValue {
	height: number | undefined;
	props: HTMLProps;
	ref: React.Ref<HTMLDivElement>;
	shouldPreventOpenAnimation: boolean;
	shouldRender: boolean;
	transitionStatus: TransitionStatus;
	width: number | undefined;
}

// Bundlers replace this expression; keep the build constant local to this module.
declare const process: { env: { NODE_ENV?: string } };
