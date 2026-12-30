import type { HTMLProps } from '../../types';
import type { WithBaseUIEvent } from '../../internals/types';
('use client');
import * as React from 'octane';
import * as ReactDOM from 'octane';
import { isNode } from '@floating-ui/utils/dom';
import { addEventListener } from '@octanejs/base-ui-utils/addEventListener';
import { mergeCleanups } from '@octanejs/base-ui-utils/mergeCleanups';
import { useId } from '@octanejs/base-ui-utils/useId';
import { EMPTY_OBJECT } from '@octanejs/base-ui-utils/empty';
import { FocusGuard } from '../../utils/FocusGuard.tsrx';
import {
	enableFocusInside,
	disableFocusInside,
	getPreviousTabbable,
	getNextTabbable,
	isOutsideEvent,
} from '../utils/tabbable';
import { createChangeEventDetails } from '../../internals/createBaseUIEventDetails';
import { REASONS } from '../../internals/reasons';
import { createAttribute } from '../utils/createAttribute';
import {
	useRenderElement,
	type UseRenderElementComponentProps,
} from '../../internals/useRenderElement.tsrx';
import { ownerVisuallyHidden } from '../../internals/constants';
import type { BaseUIComponentProps } from '../../internals/types';

type FocusManagerState = null | {
	modal: boolean;
	open: boolean;
	onOpenChange(
		open: boolean,
		data?: { reason?: string | undefined; event?: Event | undefined },
	): void;
	domReference: Element | null;
	closeOnFocusOut: boolean;
};

const PortalContext = React.createContext<null | {
	portalNode: HTMLElement | null;
	setFocusManagerState: React.Dispatch<React.SetStateAction<FocusManagerState>>;
	beforeInsideRef: React.RefObject<HTMLSpanElement | null>;
	afterInsideRef: React.RefObject<HTMLSpanElement | null>;
	beforeOutsideRef: React.RefObject<HTMLSpanElement | null>;
	afterOutsideRef: React.RefObject<HTMLSpanElement | null>;
}>(null);

export const usePortalContext = () => React.useContext(PortalContext);

const attr = createAttribute('portal');

export interface UseFloatingPortalNodeProps {
	ref?: React.Ref<HTMLDivElement> | undefined;
	container?:
		HTMLElement | ShadowRoot | null | React.RefObject<HTMLElement | ShadowRoot | null> | undefined;
	componentProps?: UseRenderElementComponentProps<any> | undefined;
	elementProps?: WithBaseUIEvent<HTMLProps<HTMLDivElement>> | undefined;
}

export interface UseFloatingPortalNodeResult {
	node: HTMLElement | null;
	/**
	 * The `id` attribute of the portal node, read from the mounted node. `undefined` until the node
	 * mounts, or when the `id` and `render` props remove the id.
	 */
	nodeId: string | undefined;
	subtree: React.ReactPortal | null;
}

function resolveContainer(
	containerProp: UseFloatingPortalNodeProps['container'],
	parentPortalNode: HTMLElement | null | undefined,
): HTMLElement | ShadowRoot | null {
	// Wait for the container to be resolved if explicitly `null`.
	if (containerProp === null) {
		return null;
	}
	return (
		(containerProp && (isNode(containerProp) ? containerProp : containerProp.current)) ??
		parentPortalNode ??
		document.body
	);
}

interface MountedPortalNode {
	node: HTMLElement;
	parent: ParentNode | null;
	id: string;
}

function readMountedPortalNode(node: HTMLElement | null): MountedPortalNode | null {
	return node === null ? null : { node, parent: node.parentNode, id: node.id };
}

function sameMountedPortalNode(
	previous: MountedPortalNode | null | undefined,
	next: MountedPortalNode | null,
) {
	return (
		previous === next ||
		(previous != null &&
			next !== null &&
			previous.node === next.node &&
			previous.parent === next.parent &&
			previous.id === next.id)
	);
}

export function useFloatingPortalNode(
	props: UseFloatingPortalNodeProps = {},
): UseFloatingPortalNodeResult {
	const { ref, container: containerProp, componentProps = EMPTY_OBJECT, elementProps } = props;

	const uniqueId = useId();
	const portalContext = usePortalContext();
	const parentPortalNode = portalContext?.portalNode;

	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-floating-portal-delay]: the
	// container and the portal node are read from the committed tree with `useLayoutSnapshot`.
	// Upstream copies them into state from a layout effect and from the portal node's callback ref,
	// which Strong rejects. The node snapshot also records the node's parent and `id`, so moving the
	// node or changing its `id` renders again. A node left in a previous container counts as no
	// node, as upstream's reset to `null` does, and the `id` comes from the node instead of from the
	// rendered element.
	const containerElement = React.useLayoutSnapshot(
		() => resolveContainer(containerProp, parentPortalNode),
		{ initial: null },
	);
	const portalNodeRef = React.useRef<HTMLElement | null>(null);
	const mountedPortalNode = React.useLayoutSnapshot(
		() => readMountedPortalNode(portalNodeRef.current),
		{ initial: null, equal: sameMountedPortalNode },
	);
	const portalNode =
		mountedPortalNode !== null && mountedPortalNode.parent === containerElement
			? mountedPortalNode
			: null;

	const portalElement = useRenderElement('div', componentProps, {
		ref: [ref, portalNodeRef],
		props: [
			{
				id: uniqueId,
				[attr]: '',
			},
			elementProps,
		],
	});

	// This `createPortal` call injects `portalElement` into the `container`.
	// Another call inside `FloatingPortal`/`FloatingPortalLite` then injects the children into `portalElement`.
	const portalSubtree =
		containerElement && portalElement
			? ReactDOM.createPortal(portalElement, containerElement)
			: null;

	return {
		node: portalNode === null ? null : portalNode.node,
		nodeId: portalNode === null ? undefined : portalNode.id || undefined,
		subtree: portalSubtree,
	};
}

/**
 * Portals the floating element into a given container element — by default,
 * outside of the app root and into the body.
 * This is necessary to ensure the floating element can appear outside any
 * potential parent containers that cause clipping (such as `overflow: hidden`),
 * while retaining its location in the React tree.
 * @see https://floating-ui.com/docs/FloatingPortal
 * @internal
 */
export const FloatingPortal = function FloatingPortal(
	componentPropsWithRef: React.PropsWithoutRef<FloatingPortal.Props<any>> & {
		ref?: React.Ref<HTMLDivElement>;
	},
) {
	const { ref: forwardedRef = null, ...componentProps } = componentPropsWithRef;
	const { render, className, style, children, container, portalOwnerRole, ...elementProps } =
		componentProps;

	const {
		node: portalNode,
		nodeId: portalNodeId,
		subtree: portalSubtree,
	} = useFloatingPortalNode({
		container,
		ref: forwardedRef,
		componentProps,
		elementProps,
	});

	const beforeOutsideRef = React.useRef<HTMLSpanElement | null>(null);
	const afterOutsideRef = React.useRef<HTMLSpanElement | null>(null);
	const beforeInsideRef = React.useRef<HTMLSpanElement | null>(null);
	const afterInsideRef = React.useRef<HTMLSpanElement | null>(null);

	const [focusManagerState, setFocusManagerState] = React.useState<FocusManagerState>(null);
	const focusInsideDisabledRef = React.useRef(false);

	const modal = focusManagerState?.modal;
	const open = focusManagerState?.open;

	const shouldRenderGuards =
		!!focusManagerState && !focusManagerState.modal && focusManagerState.open && !!portalNode;

	// https://codesandbox.io/s/tabbable-portal-f4tng?file=/src/TabbablePortal.tsx
	React.useEffect(() => {
		if (!portalNode || modal) {
			return undefined;
		}

		// Make sure elements inside the portal element are tabbable only when the
		// portal has already been focused, either by tabbing into a focus trap
		// element outside or using the mouse.
		function onFocus(event: FocusEvent) {
			if (portalNode && event.relatedTarget && isOutsideEvent(event)) {
				if (event.type === 'focusin') {
					if (focusInsideDisabledRef.current) {
						enableFocusInside(portalNode);
						focusInsideDisabledRef.current = false;
					}
				} else {
					disableFocusInside(portalNode);
					focusInsideDisabledRef.current = true;
				}
			}
		}

		// Listen to the event on the capture phase so they run before the focus
		// trap elements onFocus prop is called.
		return mergeCleanups(
			addEventListener(portalNode, 'focusin', onFocus, true),
			addEventListener(portalNode, 'focusout', onFocus, true),
		);
	});

	React.useLayoutEffect(() => {
		if (!portalNode || open !== true || !focusInsideDisabledRef.current) {
			return;
		}

		// Restore tabbability before the focus manager's queued focus-on-open step runs.
		enableFocusInside(portalNode);
		focusInsideDisabledRef.current = false;
	});

	const portalContextValue = React.useMemo(
		() => ({
			beforeOutsideRef,
			afterOutsideRef,
			beforeInsideRef,
			afterInsideRef,
			portalNode,
			setFocusManagerState,
		}),
		[portalNode],
	);

	return (
		<React.Fragment>
			{portalSubtree}
			<PortalContext value={portalContextValue}>
				@if (shouldRenderGuards && portalNode) {
					<FocusGuard
						data-type="outside"
						ref={beforeOutsideRef}
						onFocus={(event) => {
							if (isOutsideEvent(event, portalNode)) {
								beforeInsideRef.current?.focus();
							} else {
								const domReference = focusManagerState ? focusManagerState.domReference : null;
								const prevTabbable = getPreviousTabbable(domReference);
								prevTabbable?.focus();
							}
						}}
					/>
				}
				@if (shouldRenderGuards && portalNode) {
					<span role={portalOwnerRole} aria-owns={portalNodeId} style={ownerVisuallyHidden} />
				}
				{portalNode && ReactDOM.createPortal(children, portalNode)}
				@if (shouldRenderGuards && portalNode) {
					<FocusGuard
						data-type="outside"
						ref={afterOutsideRef}
						onFocus={(event) => {
							if (isOutsideEvent(event, portalNode)) {
								afterInsideRef.current?.focus();
							} else {
								const domReference = focusManagerState ? focusManagerState.domReference : null;
								const nextTabbable = getNextTabbable(domReference);
								nextTabbable?.focus();

								if (focusManagerState?.closeOnFocusOut) {
									focusManagerState?.onOpenChange(
										false,
										createChangeEventDetails(REASONS.focusOut, event),
									);
								}
							}
						}}
					/>
				}
			</PortalContext>
		</React.Fragment>
	);
};

export interface FloatingPortalState {}

export namespace FloatingPortal {
	export type State = FloatingPortalState;
	export interface Props<TState> extends BaseUIComponentProps<'div', TState> {
		/**
		 * A parent element to render the portal element into.
		 */
		container?: UseFloatingPortalNodeProps['container'] | undefined;
		/**
		 * @ignore
		 * The role for the hidden `aria-owns` owner element.
		 */
		portalOwnerRole?: React.AriaRole | undefined;
	}
}
