'use client';
import * as React from 'octane';
import * as ReactDOM from 'octane';
import { useStableCallback } from '@octanejs/base-ui-utils/useStableCallback';
import { inertValue } from '@octanejs/base-ui-utils/inertValue';
import { EMPTY_OBJECT } from '@octanejs/base-ui-utils/empty';
import { FloatingNode } from '../../floating-ui-react';
import { contains, getTarget } from '../../floating-ui-react/utils';
import type { BaseUIComponentProps, HTMLProps } from '../../internals/types';
import {
	useNavigationMenuRootContext,
	useNavigationMenuTreeContext,
} from '../root/NavigationMenuRootContext';
import { useNavigationMenuItemContext } from '../item/NavigationMenuItemContext';
import { type TransitionStatus, useTransitionStatus } from '../../internals/useTransitionStatus';
import { useOpenChangeComplete } from '../../internals/useOpenChangeComplete.tsrx';
import { transitionStatusMapping } from '../../internals/stateAttributesMapping';
import type { StateAttributesMapping } from '../../internals/getStateAttributesProps';
import { CompositeRoot } from '../../internals/composite/root/CompositeRoot.tsrx';
import { popupStateMapping } from '../../utils/popupStateMapping';
import * as NavigationMenuContentDataAttributes from './NavigationMenuContentDataAttributes';

const stateAttributesMapping: StateAttributesMapping<NavigationMenuContentState> = {
	...popupStateMapping,
	...transitionStatusMapping,
	activationDirection(value) {
		if (!value) {
			return null;
		}
		return {
			[NavigationMenuContentDataAttributes.activationDirection]: value,
		};
	},
};

/**
 * A container for the content of the navigation menu item that is moved into the popup
 * when the item is active.
 * Renders a `<div>` element.
 *
 * Documentation: [Base UI Navigation Menu](https://base-ui.com/react/components/navigation-menu)
 */
export const NavigationMenuContent = function NavigationMenuContent(
	componentPropsWithRef: React.PropsWithoutRef<NavigationMenuContent.Props> & {
		ref?: React.Ref<HTMLDivElement>;
	},
) {
	const { ref: forwardedRef = null, ...componentProps } = componentPropsWithRef;
	const { render, className, style, keepMounted = false, ...elementProps } = componentProps;

	const {
		mounted: popupMounted,
		viewportElement,
		value,
		activationDirection,
		currentContentRef,
		viewportTargetElement,
	} = useNavigationMenuRootContext();
	const { value: itemValue } = useNavigationMenuItemContext();
	const nodeId = useNavigationMenuTreeContext();

	const open = popupMounted && value === itemValue;

	const ref = React.useRef<HTMLDivElement | null>(null);

	const [focusInside, setFocusInside] = React.useState(false);

	const { mounted, setMounted, transitionStatus } = useTransitionStatus(open);

	// If the popup unmounts before the content's exit animation completes, reset the internal
	// mounted state so the next open can re-enter via `transitionStatus="starting"`.
	if (mounted && !popupMounted) {
		setMounted(false);
	}

	useOpenChangeComplete({
		ref,
		open,
		onComplete() {
			if (!open) {
				setMounted(false);
			}
		},
	});

	// When a content re-enters while still mounted (e.g. switching top-level triggers
	// back before the exit animation completes), the DOM element hasn't changed so the
	// callback ref won't fire again. Ensure the shared ref is updated so the
	// MutationObserver in the trigger watches the correct content element.
	React.useLayoutEffect(() => {
		if (open && ref.current) {
			currentContentRef.current = ref.current;
		}
	});

	const state: NavigationMenuContentState = {
		open,
		transitionStatus,
		activationDirection,
	};

	const handleCurrentContentRef = useStableCallback((node: HTMLDivElement | null) => {
		// Inactive `keepMounted` content also mounts in the viewport; only the
		// active content can own the shared sizing observer target.
		if (node && open) {
			currentContentRef.current = node;
		}
	});

	const commonProps: HTMLProps<HTMLDivElement> = {
		onFocus(event) {
			const target = getTarget(event) as Element | null;
			if (target?.hasAttribute('data-base-ui-focus-guard')) {
				return;
			}
			setFocusInside(true);
		},
		onBlur(event) {
			if (!contains(event.currentTarget, event.relatedTarget)) {
				setFocusInside(false);
			}
		},
	};

	const defaultProps: HTMLProps =
		!open && mounted
			? {
					style: { position: 'absolute', top: 0, left: 0 },
					inert: inertValue(!focusInside),
					...commonProps,
				}
			: commonProps;

	const portalContainer = viewportTargetElement || viewportElement;
	const hidden = keepMounted && !mounted;
	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-navigation-menu]: the latch that
	// keeps `keepMounted` content in the portal once it has a container is linked state, instead of
	// a render-phase setter.
	const [hasMountedInPortal] = React.useLinkedState(
		keepMounted && portalContainer != null,
		(inPortal, previous: { value: boolean } | undefined): boolean =>
			inPortal || (previous?.value ?? false),
	);
	const shouldRenderInline = keepMounted && !portalContainer && !hasMountedInPortal;

	if (shouldRenderInline) {
		return (
			<CompositeRoot
				render={render}
				className={className}
				style={style}
				state={state}
				refs={[forwardedRef]}
				props={[defaultProps, { hidden: true }, elementProps]}
				stateAttributesMapping={stateAttributesMapping}
			/>
		);
	}

	if (!portalContainer || (!mounted && !keepMounted)) {
		return null;
	}

	return ReactDOM.createPortal(
		<FloatingNode id={nodeId}>
			<CompositeRoot
				render={render}
				className={className}
				style={style}
				state={state}
				refs={[forwardedRef, ref, handleCurrentContentRef]}
				props={[defaultProps, hidden ? { hidden: true } : EMPTY_OBJECT, elementProps]}
				stateAttributesMapping={stateAttributesMapping}
			/>
		</FloatingNode>,
		portalContainer,
	);
};

export interface NavigationMenuContentState {
	/**
	 * If `true`, the component is open.
	 */
	open: boolean;
	/**
	 * The transition status of the component.
	 */
	transitionStatus: TransitionStatus;
	/**
	 * The direction of the activation.
	 */
	activationDirection: 'left' | 'right' | 'up' | 'down' | null;
}

export interface NavigationMenuContentProps extends BaseUIComponentProps<
	'div',
	NavigationMenuContentState
> {
	/**
	 * Whether to keep the content mounted in the DOM while the popup is closed.
	 * Ensures the content is present during server-side rendering for web crawlers.
	 * @default false
	 */
	keepMounted?: boolean | undefined;
}

export namespace NavigationMenuContent {
	export type State = NavigationMenuContentState;
	export type Props = NavigationMenuContentProps;
}
