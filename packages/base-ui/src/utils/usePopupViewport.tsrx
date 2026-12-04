'use client';
import * as React from 'octane';
import * as ReactDOM from 'octane';
import { inertValue } from '@octanejs/base-ui-utils/inertValue';
import { useAnimationFrame } from '@octanejs/base-ui-utils/useAnimationFrame';
import { useStableCallback } from '@octanejs/base-ui-utils/useStableCallback';
import { ownerDocument } from '@octanejs/base-ui-utils/owner';
import type { ReactStore } from '@octanejs/base-ui-utils/store';
import { useAnimationsFinished } from '../internals/useAnimationsFinished';
import type { StateAttributesMapping } from '../internals/getStateAttributesProps';
import { usePopupAutoResize } from './usePopupAutoResize';
import type { Dimensions } from '../floating-ui-react/types';
import type { Side } from '../internals/useAnchorPositioning';
import { useDirection } from '../direction-provider';
import { adaptiveOrigin } from './adaptiveOriginMiddleware';
import * as CommonPopupCssVars from './CommonPopupCssVars';
import * as CommonViewportDataAttributes from './CommonViewportDataAttributes';

export const popupViewportStateMapping: StateAttributesMapping<{
	activationDirection: string | undefined;
}> = {
	activationDirection: (value) =>
		value
			? {
					[CommonViewportDataAttributes.activationDirection]: value,
				}
			: null,
};

export interface PopupViewportState {
	/**
	 * Direction from which the popup was activated, used for directional animations.
	 */
	activationDirection: string | undefined;
	/**
	 * Whether the viewport is currently transitioning between contents.
	 */
	transitioning: boolean;
}

type PopupViewportStore = Pick<
	ReactStore<any, any, any>,
	'useState' | 'set' | 'select' | 'subscribe'
>;

export interface UsePopupViewportParameters {
	/**
	 * Popup store instance for accessing shared popup state.
	 */
	store: PopupViewportStore;
	/**
	 * Side of the positioner relative to the trigger.
	 */
	side: Side;
	/**
	 * Viewport children to render in the current container.
	 */
	children?: React.OctaneNode;
}

export interface UsePopupViewportResult {
	/**
	 * The viewport children wrapped in current/previous containers as needed.
	 */
	children: React.OctaneNode;
	/**
	 * Viewport state used for data attributes and render prop styling.
	 */
	state: PopupViewportState;
}

/**
 * Builds morphing viewport containers for popups that animate between trigger-based content.
 * Handles previous-content snapshots, auto-resize, and state attributes for transitions.
 */
export function usePopupViewport(parameters: UsePopupViewportParameters): UsePopupViewportResult {
	const { store, side, children } = parameters;

	const direction = useDirection();

	const activeTriggerId = store.useState('activeTriggerId');
	const payload = store.useState('payload');
	const mounted = store.useState('mounted');
	const popupElement = store.useState('popupElement');
	const positionerElement = store.useState('positionerElement');

	const [previousContentNode, setPreviousContentNode] = React.useState<HTMLElement | null>(null);

	const [newTriggerOffset, setNewTriggerOffset] = React.useState<Offset | null>(null);

	// Remount current content on trigger changes (and once more when payload lags) to avoid DOM reuse flashes.
	// The key bumps immediately on trigger switches, then again if the payload arrives later.
	const [contentKey, setContentKey] = React.useState(0);
	const currentContentKey = `${activeTriggerId ?? 'current'}-${contentKey}`;

	const currentContainerRef = React.useRef<HTMLDivElement | null>(null);
	const previousContainerRef = React.useRef<HTMLDivElement | null>(null);
	const transitioningRef = React.useRef(false);

	const onAnimationsFinished = useAnimationsFinished(currentContainerRef, true);
	const cleanupFrame = useAnimationFrame();
	const cleanupControllerRef = React.useRef<AbortController | null>(null);

	const [previousContentDimensions, setPreviousContentDimensions] = React.useState<{
		width: number;
		height: number;
	} | null>(null);

	const [showStartingStyleAttribute, setShowStartingStyleAttribute] = React.useState(false);

	React.useLayoutEffect(() => {
		store.set('adaptiveOrigin', adaptiveOrigin);
		return () => {
			store.set('adaptiveOrigin', undefined);
		};
	});

	const handleMeasureLayout = useStableCallback(() => {
		currentContainerRef.current?.style.setProperty('animation', 'none');
		currentContainerRef.current?.style.setProperty('transition', 'none');

		previousContainerRef.current?.style.setProperty('display', 'none');
	});

	const handleMeasureLayoutComplete = useStableCallback((previousDimensions: Dimensions | null) => {
		currentContainerRef.current?.style.removeProperty('animation');
		currentContainerRef.current?.style.removeProperty('transition');

		previousContainerRef.current?.style.removeProperty('display');

		if (previousDimensions) {
			setPreviousContentDimensions(previousDimensions);
		}
	});

	const armViewportCleanup = useStableCallback(() => {
		cleanupControllerRef.current?.abort();
		const controller = new AbortController();
		cleanupControllerRef.current = controller;
		onAnimationsFinished(() => {
			transitioningRef.current = false;
			setPreviousContentNode(null);
			setPreviousContentDimensions(null);
		}, controller.signal);
	});

	// Arm cleanup after a trigger change, and re-arm it if the current container remounts
	// mid-transition when a lagging payload bumps the content key. The remount discards
	// the running entry animation (and with transition-style CSS the replacement mounts at
	// final styles with no animation at all), so re-run the starting-style choreography —
	// otherwise the watcher either strands or fires before the previous container's exit
	// animation finishes.
	const startTransitionFrame = useStableCallback(() => {
		// Abort the stale watcher synchronously. The remount cancels the old container's
		// animations, and the resulting promise rejection would otherwise run the cleanup
		// in a microtask before the re-armed watcher below is in place.
		cleanupControllerRef.current?.abort();

		setShowStartingStyleAttribute(true);

		cleanupFrame.request(() => {
			ReactDOM.flushSync(() => {
				setShowStartingStyleAttribute(false);
			});
			armViewportCleanup();
		});
	});

	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-popup-viewport]: the viewport
	// follows the store's trigger and payload changes from a store subscription. Upstream copies the
	// current content DOM after every commit and starts the transition from layout effects that set
	// state, which Strong rejects. The subscription clones the outgoing content when the trigger
	// changes, before the new content commits, measures the trigger offset, bumps the content key,
	// and starts the starting-style frame from that callback.
	React.useLayoutEffect(() => {
		let previousTrigger = store.select('open') ? store.select('activeTriggerElement') : null;
		let previousTriggerId = store.select('activeTriggerId');
		let previousPayload = store.select('payload');
		let lastHandledTrigger: Element | null = null;
		let pendingPayloadUpdate = false;

		return store.subscribe(() => {
			const open = store.select('open');
			const trigger = open ? store.select('activeTriggerElement') : null;
			const triggerId = store.select('activeTriggerId');
			const nextPayload = store.select('payload');

			if (!open || !store.select('mounted')) {
				lastHandledTrigger = null;
			}

			let startTransition = false;
			// When a trigger changes, keep a copy of the current content DOM, so we can render
			// both the new and the old content. We can't keep previous React nodes as they may
			// be stateful; a DOM copy is enough for visual continuity.
			const source = currentContainerRef.current;
			if (
				trigger &&
				previousTrigger &&
				trigger !== previousTrigger &&
				lastHandledTrigger !== trigger &&
				source
			) {
				const wrapper = ownerDocument(source).createElement('div');
				for (const child of Array.from(source.childNodes)) {
					wrapper.appendChild(child.cloneNode(true));
				}
				transitioningRef.current = true;
				setPreviousContentNode(wrapper);
				// Calculate the relative position between the previous and new trigger,
				// so we can pass it to the style hook for animation purposes.
				setNewTriggerOffset(calculateRelativePosition(previousTrigger, trigger));
				lastHandledTrigger = trigger;
				startTransition = true;
			}

			const triggerIdChanged = triggerId !== previousTriggerId;
			const payloadChanged = nextPayload !== previousPayload;
			let keyChanged = false;
			if (triggerIdChanged) {
				// Remount immediately on trigger change; remember if payload hasn't caught up yet.
				setContentKey((value) => value + 1);
				pendingPayloadUpdate = !payloadChanged;
				keyChanged = true;
			} else if (pendingPayloadUpdate && payloadChanged) {
				// Payload arrived later, so remount once more to avoid reusing the old <img>.
				setContentKey((value) => value + 1);
				pendingPayloadUpdate = false;
				keyChanged = true;
			}

			previousTrigger = trigger;
			previousTriggerId = triggerId;
			previousPayload = nextPayload;

			if (startTransition || (keyChanged && transitioningRef.current)) {
				startTransitionFrame();
			}
		});
	});

	const isTransitioning = previousContentNode != null;
	let childrenToRender: React.OctaneNode;
	if (!isTransitioning) {
		childrenToRender = (
			<div data-current ref={currentContainerRef} key={currentContentKey}>
				{children}
			</div>
		);
	} else {
		childrenToRender = (
			<React.Fragment>
				<div
					data-previous
					inert={inertValue(true)}
					ref={previousContainerRef}
					style={
						{
							...(previousContentDimensions
								? {
										[CommonPopupCssVars.popupWidth]: `${previousContentDimensions.width}px`,
										[CommonPopupCssVars.popupHeight]: `${previousContentDimensions.height}px`,
									}
								: null),
							position: 'absolute',
						} as React.CSSProperties
					}
					key="previous"
					data-ending-style={showStartingStyleAttribute ? undefined : ''}
				/>
				<div
					data-current
					ref={currentContainerRef}
					key={currentContentKey}
					data-starting-style={showStartingStyleAttribute ? '' : undefined}
				>
					{children}
				</div>
			</React.Fragment>
		);
	}

	// When previousContentNode is present, imperatively populate the previous container with the cloned children.
	React.useLayoutEffect(() => {
		const container = previousContainerRef.current;
		if (!container || !previousContentNode) {
			return;
		}

		container.replaceChildren(...Array.from(previousContentNode.childNodes));
	});

	usePopupAutoResize({
		popupElement,
		positionerElement,
		mounted,
		content: payload,
		onMeasureLayout: handleMeasureLayout,
		onMeasureLayoutComplete: handleMeasureLayoutComplete,
		side,
		direction,
	});

	const state: PopupViewportState = {
		activationDirection: getActivationDirection(newTriggerOffset),
		transitioning: isTransitioning,
	};

	return { children: childrenToRender, state };
}

type Offset = {
	horizontal: number;
	vertical: number;
};

/**
 * Returns a string describing the provided offset.
 * It describes both the horizontal and vertical offset, separated by a space.
 *
 * @param offset
 */
function getActivationDirection(offset: Offset | null): string | undefined {
	if (!offset) {
		return undefined;
	}

	return `${getValueWithTolerance(offset.horizontal, 5, 'right', 'left')} ${getValueWithTolerance(offset.vertical, 5, 'down', 'up')}`;
}

/**
 * Returns a label describing the value (positive/negative) treating values
 * within tolerance as zero.
 *
 * @param value Value to check
 * @param tolerance Tolerance to treat the value as zero.
 * @param positiveLabel
 * @param negativeLabel
 * @returns If 0 < abs(value) < tolerance, returns an empty string. Otherwise returns positiveLabel or negativeLabel.
 */
function getValueWithTolerance(
	value: number,
	tolerance: number,
	positiveLabel: string,
	negativeLabel: string,
) {
	if (value > tolerance) {
		return positiveLabel;
	}

	if (value < -tolerance) {
		return negativeLabel;
	}

	return '';
}

/**
 * Calculates the relative position between centers of two elements.
 */
function calculateRelativePosition(from: Element, to: Element): Offset {
	const fromRect = from.getBoundingClientRect();
	const toRect = to.getBoundingClientRect();

	const fromCenter = {
		x: fromRect.left + fromRect.width / 2,
		y: fromRect.top + fromRect.height / 2,
	};
	const toCenter = {
		x: toRect.left + toRect.width / 2,
		y: toRect.top + toRect.height / 2,
	};

	return {
		horizontal: toCenter.x - fromCenter.x,
		vertical: toCenter.y - fromCenter.y,
	};
}
