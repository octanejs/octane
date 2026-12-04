'use client';
import * as React from 'octane';
import { useTimeout } from '@octanejs/base-ui-utils/useTimeout';
import { ownerDocument } from '@octanejs/base-ui-utils/owner';
import { useStableCallback } from '@octanejs/base-ui-utils/useStableCallback';
import { EMPTY_OBJECT } from '@octanejs/base-ui-utils/empty';
import {
	safePolygon,
	useClick,
	useFloatingTree,
	useFocus,
	useHoverReferenceInteraction,
	useFloatingNodeId,
	useFloatingParentNodeId,
} from '../../floating-ui-react';
import { FloatingTreeStore } from '../../floating-ui-react/components/FloatingTreeStore';
import { contains } from '../../floating-ui-react/utils';
import { useMenuRootContext } from '../root/MenuRootContext';
import { pressableTriggerOpenStateMapping } from '../../utils/popupStateMapping';
import { useRenderElement } from '../../internals/useRenderElement.tsrx';
import type { BaseUIComponentProps, NativeButtonProps } from '../../internals/types';
import { useButton } from '../../internals/use-button/useButton';
import { isMouseWithinBounds } from '../../utils/getPseudoElementBounds';
import { CompositeItem } from '../../internals/composite/item/CompositeItem.tsrx';
import { useCompositeRootContext } from '../../internals/composite/root/CompositeRootContext';
import { findRootOwnerId } from '../utils/findRootOwnerId';
import { usePopupHandleStore, useTriggerDataForwarding } from '../../utils/popups';
import { useTriggerFocusGuards } from '../../utils/popups/useTriggerFocusGuards';
import { useBaseUiId } from '../../internals/useBaseUiId';
import { REASONS } from '../../internals/reasons';
import type { MenuStore } from '../store/MenuStore';
import { useMixedToggleClickHandler } from '../../utils/useMixedToggleClickHandler';
import type { MenuHandle } from '../store/MenuHandle';
import { useMenubarContext } from '../../menubar/MenubarContext';
import type { MenuParent } from '../root/MenuRoot.tsrx';
import { PATIENT_CLICK_THRESHOLD } from '../../internals/constants';
import { FocusGuard } from '../../utils/FocusGuard.tsrx';
import { mergeProps } from '../../merge-props';

/**
 * A button that opens the menu.
 * Renders a `<button>` element.
 *
 * Documentation: [Base UI Menu](https://base-ui.com/react/components/menu)
 */
// OCTANE DIVERGENCE[strong-mode][ordinary:base-ui-strong-popup-roots]: rendered directly. Upstream's
// fastComponent wrapper sets a module-level instance during render to batch store subscriptions.
export const MenuTrigger = function MenuTrigger(
	componentPropsWithRef: MenuTrigger.Props & { ref?: React.Ref<HTMLElement> },
) {
	const { ref: forwardedRef = null, ...componentProps } = componentPropsWithRef;
	const {
		render,
		className,
		style,
		disabled: disabledProp = false,
		nativeButton = true,
		id: idProp,
		openOnHover: openOnHoverProp,
		delay = 100,
		closeDelay = 0,
		handle,
		payload,
		...elementProps
	} = componentProps;

	const rootContext = useMenuRootContext(true);
	const handleStore = usePopupHandleStore(handle);
	const store = handleStore ?? rootContext?.store;
	if (!store) {
		throw new Error(
			'Base UI: <Menu.Trigger> must be either used within a <Menu.Root> component or provided with a handle.',
		);
	}

	const thisTriggerId = useBaseUiId(idProp);
	const isTriggerActive = store.useState('isTriggerActive', thisTriggerId);
	const floatingRootContext = store.useState('floatingRootContext');
	const isOpenedByThisTrigger = store.useState('isOpenedByTrigger', thisTriggerId);
	const popupId = store.useState('triggerPopupId', thisTriggerId);

	const triggerElementRef = React.useRef<HTMLElement | null>(null);

	const parent = useMenuParent();
	const compositeRootContext = useCompositeRootContext(true);
	const floatingTreeRootFromContext = useFloatingTree();
	const floatingTreeRoot: FloatingTreeStore = React.useMemo(() => {
		return floatingTreeRootFromContext ?? new FloatingTreeStore();
	}, [floatingTreeRootFromContext]);

	const floatingNodeId = useFloatingNodeId(floatingTreeRoot);
	const floatingParentNodeId = useFloatingParentNodeId();

	const { registerTrigger, isMountedByThisTrigger } = useTriggerDataForwarding(
		thisTriggerId,
		triggerElementRef,
		store,
		{
			payload,
			closeDelay,
			parent,
			floatingTreeRoot,
			floatingNodeId,
			floatingParentNodeId,
			keyboardEventRelay: compositeRootContext?.relayKeyboardEvent,
		},
	);

	const isInMenubar = parent.type === 'menubar';

	const rootDisabled = store.useState('disabled');
	const disabled = disabledProp || rootDisabled || (isInMenubar && parent.context.disabled);

	const { getButtonProps, buttonRef } = useButton({
		disabled,
		native: nativeButton,
	});

	React.useEffect(() => {
		if (!isOpenedByThisTrigger && parent.type === undefined) {
			store.context.allowMouseUpTriggerRef.current = false;
		}
	});

	const triggerRef = React.useRef<HTMLElement | null>(null);
	const allowMouseUpTriggerTimeout = useTimeout();

	const handleDocumentMouseUp = useStableCallback((mouseEvent: MouseEvent) => {
		if (!triggerRef.current) {
			return;
		}

		allowMouseUpTriggerTimeout.clear();
		store.context.allowMouseUpTriggerRef.current = false;

		const mouseUpTarget = mouseEvent.target as Element | null;

		if (
			contains(triggerRef.current, mouseUpTarget) ||
			contains(store.select('positionerElement'), mouseUpTarget) ||
			mouseUpTarget === triggerRef.current
		) {
			return;
		}

		if (mouseUpTarget != null && findRootOwnerId(mouseUpTarget) === store.select('rootId')) {
			return;
		}

		if (isMouseWithinBounds(mouseEvent, triggerRef.current)) {
			return;
		}

		floatingTreeRoot.events.emit('close', { domEvent: mouseEvent, reason: REASONS.cancelOpen });
	});

	React.useEffect(() => {
		if (isOpenedByThisTrigger && store.select('lastOpenChangeReason') === REASONS.triggerHover) {
			const doc = ownerDocument(triggerRef.current);
			doc.addEventListener('mouseup', handleDocumentMouseUp, { once: true });
		}
	});

	const parentMenubarHasSubmenuOpen = isInMenubar && parent.context.hasSubmenuOpen;
	const openOnHover = openOnHoverProp ?? parentMenubarHasSubmenuOpen;

	const hoverProps = useHoverReferenceInteraction(floatingRootContext, {
		enabled:
			openOnHover &&
			!disabled &&
			(!isInMenubar || (parentMenubarHasSubmenuOpen && !isMountedByThisTrigger)),
		handleClose: safePolygon({ blockPointerEvents: !isInMenubar }),
		mouseOnly: true,
		move: false,
		restMs: parent.type === undefined ? delay : undefined,
		delay: { close: closeDelay },
		triggerElementRef,
		externalTree: floatingTreeRoot,
		isActiveTrigger: isTriggerActive,
		isClosing: () => store.select('transitionStatus') === 'ending',
	});

	// Whether to ignore clicks to open the menu.
	const stickIfOpen = useStickIfOpen(store, thisTriggerId);

	const click = useClick(floatingRootContext, {
		enabled: !disabled,
		event: isOpenedByThisTrigger && isInMenubar ? 'click' : 'mousedown',
		toggle: true,
		ignoreMouse: false,
		stickIfOpen: parent.type === undefined ? stickIfOpen : false,
	});

	const focus = useFocus(floatingRootContext, {
		enabled: !disabled && parentMenubarHasSubmenuOpen,
	});

	const mixedToggleHandlers = useMixedToggleClickHandler({
		open: isOpenedByThisTrigger,
		enabled: isInMenubar,
		mouseDownAction: 'open',
	});

	const localInteractionProps = React.useMemo(
		() => mergeProps(focus.reference, click.reference),
		[focus.reference, click.reference],
	);

	const rootTriggerProps = store.useState('triggerProps', isMountedByThisTrigger);

	const { preFocusGuardRef, handlePreFocusGuardFocus, handleFocusTargetFocus } =
		useTriggerFocusGuards(store, triggerElementRef);

	const state: MenuTriggerState = {
		disabled,
		open: isOpenedByThisTrigger,
	};

	const ref = [triggerRef, forwardedRef, buttonRef, registerTrigger, triggerElementRef];
	const props = [
		localInteractionProps,
		hoverProps ?? EMPTY_OBJECT,
		rootTriggerProps,
		{
			'aria-haspopup': 'menu' as const,
			'aria-controls': popupId,
			id: thisTriggerId,
			onMouseDown: (event: React.MouseEvent) => {
				if (store.select('open')) {
					return;
				}

				// mousedown -> mouseup on menu item should not trigger it within 200ms.
				allowMouseUpTriggerTimeout.start(200, () => {
					store.context.allowMouseUpTriggerRef.current = true;
				});

				const doc = ownerDocument(event.currentTarget);
				doc.addEventListener('mouseup', handleDocumentMouseUp, { once: true });
			},
		},
		isInMenubar ? { role: 'menuitem' } : {},
		mixedToggleHandlers,
		elementProps,
		getButtonProps,
	];

	const element = useRenderElement('button', componentProps, {
		enabled: !isInMenubar,
		stateAttributesMapping: pressableTriggerOpenStateMapping,
		state,
		ref,
		props,
	});

	if (isInMenubar) {
		return (
			<CompositeItem
				tag="button"
				render={render}
				className={className}
				style={style}
				state={state}
				refs={ref}
				props={props}
				stateAttributesMapping={pressableTriggerOpenStateMapping}
			/>
		);
	}

	// A fragment with key is required to ensure that the `element` is mounted to the same DOM node
	// regardless of whether the focus guards are rendered or not.

	if (isOpenedByThisTrigger) {
		return (
			<React.Fragment>
				<FocusGuard
					ref={preFocusGuardRef}
					onFocus={handlePreFocusGuardFocus}
					key={`${thisTriggerId}-pre-focus-guard`}
				/>
				<React.Fragment key={thisTriggerId}>{element}</React.Fragment>
				<FocusGuard
					ref={store.context.triggerFocusTargetRef}
					onFocus={handleFocusTargetFocus}
					key={`${thisTriggerId}-post-focus-guard`}
				/>
			</React.Fragment>
		);
	}

	return <React.Fragment key={thisTriggerId}>{element}</React.Fragment>;
} as MenuTrigger;

export interface MenuTrigger {
	<Payload>(
		componentProps: MenuTriggerProps<Payload> & React.RefAttributes<HTMLElement>,
	): React.ReactElement;
}

export interface MenuTriggerProps<Payload = unknown>
	extends NativeButtonProps, BaseUIComponentProps<'button', MenuTriggerState> {
	children?: React.OctaneNode;
	/**
	 * Whether the component should ignore user interaction.
	 * @default false
	 */
	disabled?: boolean | undefined;
	/**
	 * A handle to associate the trigger with a menu.
	 */
	handle?: MenuHandle<Payload> | undefined;
	/**
	 * A payload to pass to the menu when it is opened.
	 */
	payload?: Payload | undefined;
	/**
	 * How long to wait before the menu may be opened on hover. Specified in milliseconds.
	 *
	 * Requires the `openOnHover` prop.
	 * @default 100
	 */
	delay?: number | undefined;
	/**
	 * How long to wait before closing the menu that was opened on hover.
	 * Specified in milliseconds.
	 *
	 * Requires the `openOnHover` prop.
	 * @default 0
	 */
	closeDelay?: number | undefined;
	/**
	 * Whether the menu should also open when the trigger is hovered.
	 */
	openOnHover?: boolean | undefined;
}

export interface MenuTriggerState {
	/**
	 * Whether the menu is currently open and was opened by this trigger.
	 */
	open: boolean;
	/**
	 * Whether the trigger is disabled.
	 */
	disabled: boolean;
}

export namespace MenuTrigger {
	export type Props<Payload = unknown> = MenuTriggerProps<Payload>;
	export type State = MenuTriggerState;
}

/**
 * Determines whether to ignore clicks after a hover-open.
 */
function useStickIfOpen(
	store: Pick<MenuStore<any>, 'select' | 'subscribe'>,
	triggerId: string | undefined,
) {
	const stickIfOpenTimeout = useTimeout();
	const [stickIfOpen, setStickIfOpen] = React.useState(false);
	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-menu]: the flag follows the
	// store from a subscription, so it is set, and its timer started, when this trigger's open state
	// changes. Upstream sets it from a layout effect, which Strong rejects. The open reason is read
	// when the open state changes, as upstream's non-reactive read did.
	React.useLayoutEffect(() => {
		let wasOpen = store.select('isOpenedByTrigger', triggerId);
		return store.subscribe(() => {
			const open = store.select('isOpenedByTrigger', triggerId);
			if (open === wasOpen) {
				return;
			}
			wasOpen = open;
			if (open && store.select('lastOpenChangeReason') === REASONS.triggerHover) {
				// Only allow "patient" clicks to close the menu if it's open.
				// If they clicked within 500ms of the menu opening, keep it open.
				setStickIfOpen(true);
				stickIfOpenTimeout.start(PATIENT_CLICK_THRESHOLD, () => {
					setStickIfOpen(false);
				});
			} else if (!open) {
				stickIfOpenTimeout.clear();
				setStickIfOpen(false);
			}
		});
	});

	return stickIfOpen;
}

function useMenuParent() {
	const menubarContext = useMenubarContext(true);

	const parent: MenuParent = React.useMemo(() => {
		if (menubarContext) {
			return {
				type: 'menubar',
				context: menubarContext,
			};
		}

		return {
			type: undefined,
		};
	}, [menubarContext]);

	return parent;
}
