'use client';
import * as React from 'octane';
import { useControlled } from '@octanejs/base-ui-utils/useControlled';
import { useStableCallback } from '@octanejs/base-ui-utils/useStableCallback';
import type { BaseUIComponentProps, Orientation as BaseOrientation } from '../../internals/types';
import { useRenderElement } from '../../internals/useRenderElement.tsrx';
import { CompositeList } from '../../internals/composite/list/CompositeList.tsrx';
import type { CompositeMetadata } from '../../internals/composite/list/CompositeList.tsrx';
import { TabsRootContext } from './TabsRootContext';
import { tabsStateAttributesMapping } from './stateAttributesMapping';
import type { TabsTab } from '../tab/TabsTab.tsrx';
import type { TabsPanel } from '../panel/TabsPanel.tsrx';
import {
	createChangeEventDetails,
	type BaseUIChangeEventDetails,
} from '../../internals/createBaseUIEventDetails';
import { REASONS } from '../../internals/reasons';

/**
 * Groups the tabs and the corresponding panels.
 * Renders a `<div>` element.
 *
 * Documentation: [Base UI Tabs](https://base-ui.com/react/components/tabs)
 */
export const TabsRoot = function TabsRoot(
	componentPropsWithRef: React.PropsWithoutRef<TabsRoot.Props> & {
		ref?: React.Ref<HTMLDivElement>;
	},
) {
	const { ref: forwardedRef = null, ...componentProps } = componentPropsWithRef;
	const {
		className,
		defaultValue: defaultValueProp = 0,
		onValueChange: onValueChangeProp,
		orientation = 'horizontal',
		render,
		value: valueProp,
		style,
		...elementProps
	} = componentProps;

	// Track whether the user explicitly provided a defined `defaultValue` prop.
	// Used to determine if we should honor a disabled tab selection.
	const hasExplicitDefaultValueProp = componentProps.defaultValue !== undefined;

	const tabPanelRefs = React.useRef<(HTMLElement | null)[]>([]);
	const [mountedTabPanels, setMountedTabPanels] = React.useState(
		() => new Map<TabsTab.Value, string>(),
	);

	const [value, setValue] = useControlled({
		controlled: valueProp,
		default: defaultValueProp,
		name: 'Tabs',
		state: 'value',
	});

	const isControlled = valueProp !== undefined;

	const [tabMap, setTabMap] = React.useState(
		() => new Map<Node, CompositeMetadata<TabsTab.Metadata>>(),
	);
	const lastKnownTabElementRef = React.useRef<Node | undefined>(undefined);

	// Used for activation direction detection via tab element positions.
	const getTabElementBySelectedValue = React.useCallback(
		(selectedValue: TabsTab.Value): HTMLElement | null => findTabElement(tabMap, selectedValue),
		[tabMap],
	);

	// Compute activation direction during render when value changes so children see
	// the correct direction on their very first render after the selection update.
	// https://github.com/mui/base-ui/issues/3873
	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-tabs-scroll-area]: the direction
	// and the value it was measured from are state linked to the selected value and the registered
	// tabs, rather than a snapshot that a layout effect copies after each commit.
	const [{ tabActivationDirection }, setActivationDirectionState] = React.useLinkedState<
		ActivationDirectionSource,
		ActivationDirectionState
	>({ value, tabMap, orientation }, reconcileActivationDirection, activationDirectionOptions);

	const onValueChange = useStableCallback(
		(newValue: TabsTab.Value, eventDetails: TabsRoot.ChangeEventDetails) => {
			const activationDirection = computeActivationDirection(value, newValue, orientation, tabMap);

			eventDetails.activationDirection = activationDirection;

			onValueChangeProp?.(newValue, eventDetails);

			if (eventDetails.isCanceled) {
				return;
			}

			setValue(newValue);
			// Tabs only select while enabled, so selecting the initial default makes it valid.
			if (newValue === initialDefaultValueRef.current) {
				shouldHonorDisabledDefaultValueRef.current = false;
			}
		},
	);

	const notifyAutomaticValueChange = useStableCallback(
		(nextValue: TabsTab.Value, reason: TabsRoot.ChangeEventReason) => {
			onValueChangeProp?.(
				nextValue,
				createChangeEventDetails(reason, undefined, undefined, {
					activationDirection: 'none',
				}),
			);
		},
	);

	const registerMountedTabPanel = useStableCallback(
		(panelValue: TabsTab.Value, panelId: string) => {
			setMountedTabPanels((prev) => {
				const next = new Map(prev);
				next.set(panelValue, panelId);
				return next;
			});

			return () => {
				setMountedTabPanels((prev) => {
					// Another panel with the same value took ownership in the meantime;
					// leave its registration in place.
					if (prev.get(panelValue) !== panelId) {
						return prev;
					}

					const next = new Map(prev);
					next.delete(panelValue);
					return next;
				});
			};
		},
	);

	// get the `id` attribute of <Tabs.Panel> to set as the value of `aria-controls` on <Tabs.Tab>
	const getTabPanelIdByValue = React.useCallback(
		(tabValue: TabsTab.Value) => {
			return mountedTabPanels.get(tabValue);
		},
		[mountedTabPanels],
	);

	// get the `id` attribute of <Tabs.Tab> to set as the value of `aria-labelledby` on <Tabs.Panel>
	const getTabIdByPanelValue = React.useCallback(
		(tabPanelValue: TabsTab.Value) => {
			for (const tabMetadata of tabMap.values()) {
				if (tabPanelValue === tabMetadata.value) {
					return tabMetadata.id;
				}
			}
			return undefined;
		},
		[tabMap],
	);

	// Implicit uncontrolled selections are still automatic changes, so notify
	// once when the tabs first register. Explicit defaults are treated as user-owned.
	const shouldNotifyInitialValueChangeRef = React.useRef(!hasExplicitDefaultValueProp);
	// useControlled warns if defaultValue changes after mount, but the
	// disabled-default honor policy below still needs a stable initial value.
	const initialDefaultValueRef = React.useRef(defaultValueProp);
	// An explicit defaultValue can intentionally point at a disabled tab on mount.
	// Once that selection becomes valid, later disabled states should fall back.
	const shouldHonorDisabledDefaultValueRef = React.useRef(hasExplicitDefaultValueProp);
	const didRegisterTabsRef = React.useRef(false);

	// Uncontrolled roots own automatic fallback. Controlled roots keep the exact
	// value supplied by the parent, even when that tab is disabled or missing.
	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-tabs-scroll-area]: the fallback
	// runs when the list reports new registrations, from the new map, rather than in a layout effect
	// after the root renders that map. Selecting the initial default clears the disabled-default
	// policy where the value is set, since upstream's effect also re-ran for each new value.
	const onTabMapChange = useStableCallback(
		(nextTabMap: Map<Node, CompositeMetadata<TabsTab.Metadata>>) => {
			setTabMap(nextTabMap);

			if (isControlled) {
				return;
			}

			function commitAutomaticValueChange(
				fallbackValue: TabsTab.Value,
				fallbackReason: TabsRoot.ChangeEventReason,
			) {
				setValue(fallbackValue);
				// Automatic fallbacks are not directional transitions; reset the direction
				// alongside the value so the batched commit keeps both in sync.
				setActivationDirectionState({
					previousValue: fallbackValue,
					tabActivationDirection: 'none',
				});
				if (fallbackValue === initialDefaultValueRef.current) {
					shouldHonorDisabledDefaultValueRef.current = false;
				}
				notifyAutomaticValueChange(fallbackValue, fallbackReason);
				// Mark the initial notification as delivered only after the consumer
				// callback returns. The fallback value is queued first so automatic
				// consistency updates are not cancelable through a throwing handler.
				shouldNotifyInitialValueChangeRef.current = false;
			}

			if (nextTabMap.size === 0) {
				// A Suspense boundary outside the root can clean up layout effects while
				// keeping the previous tabs connected. Don't treat that as removal.
				if (
					didRegisterTabsRef.current &&
					value !== null &&
					!lastKnownTabElementRef.current?.isConnected
				) {
					commitAutomaticValueChange(null, REASONS.missing);
				}
				return;
			}

			didRegisterTabsRef.current = true;
			lastKnownTabElementRef.current = nextTabMap.keys().next().value;

			let selectedTabMetadata: TabsTab.Metadata | undefined;
			// The first non-disabled tab value is the fallback when the current selection
			// is disabled or missing.
			let firstEnabledTabValue: TabsTab.Value | undefined;
			for (const tabMetadata of nextTabMap.values()) {
				if (selectedTabMetadata === undefined && tabMetadata.value === value) {
					selectedTabMetadata = tabMetadata;
				}
				if (firstEnabledTabValue === undefined && !tabMetadata.disabled) {
					firstEnabledTabValue = tabMetadata.value;
				}
			}

			const selectionIsDisabled = selectedTabMetadata?.disabled;
			const selectionIsMissing = selectedTabMetadata == null && value !== null;

			if (!selectionIsDisabled && value === initialDefaultValueRef.current) {
				shouldHonorDisabledDefaultValueRef.current = false;
			}

			if (
				shouldHonorDisabledDefaultValueRef.current &&
				selectionIsDisabled &&
				value === initialDefaultValueRef.current
			) {
				return;
			}

			const shouldNotifyInitialValueChange = shouldNotifyInitialValueChangeRef.current;

			if (selectionIsDisabled || selectionIsMissing) {
				const fallbackValue = firstEnabledTabValue ?? null;

				if (value === fallbackValue) {
					// Already at the fallback value; no commit or notification needed,
					// but record that the implicit-initial transition has resolved.
					shouldNotifyInitialValueChangeRef.current = false;
					return;
				}

				let fallbackReason: TabsRoot.ChangeEventReason = REASONS.missing;

				if (shouldNotifyInitialValueChange) {
					fallbackReason = REASONS.initial;
				} else if (selectionIsDisabled) {
					fallbackReason = REASONS.disabled;
				}

				commitAutomaticValueChange(fallbackValue, fallbackReason);
				return;
			}

			if (shouldNotifyInitialValueChange && selectedTabMetadata != null) {
				notifyAutomaticValueChange(value, REASONS.initial);
				shouldNotifyInitialValueChangeRef.current = false;
			}
		},
	);

	const tabsContextValue: TabsRootContext = React.useMemo(
		() => ({
			getTabElementBySelectedValue,
			getTabIdByPanelValue,
			getTabPanelIdByValue,
			onValueChange,
			orientation,
			registerMountedTabPanel,
			setTabMap: onTabMapChange,
			tabActivationDirection,
			value,
		}),
		[
			getTabElementBySelectedValue,
			getTabIdByPanelValue,
			getTabPanelIdByValue,
			onValueChange,
			orientation,
			registerMountedTabPanel,
			onTabMapChange,
			tabActivationDirection,
			value,
		],
	);

	const state: TabsRootState = {
		orientation,
		tabActivationDirection,
	};

	const element = useRenderElement('div', componentProps, {
		state,
		ref: forwardedRef,
		props: elementProps,
		stateAttributesMapping: tabsStateAttributesMapping,
	});

	return (
		<TabsRootContext value={tabsContextValue}>
			<CompositeList<TabsPanel.Metadata> elementsRef={tabPanelRefs}>{element}</CompositeList>
		</TabsRootContext>
	);
};

interface ActivationDirectionSource {
	value: TabsTab.Value;
	tabMap: Map<Node, CompositeMetadata<TabsTab.Metadata>>;
	orientation: TabsRoot.Orientation;
}

interface ActivationDirectionState {
	previousValue: TabsTab.Value;
	tabActivationDirection: TabsTab.ActivationDirection;
}

const activationDirectionOptions = {
	// The orientation at the time of a change measures it; flipping it later doesn't re-measure.
	sourceEqual: (previous: ActivationDirectionSource, next: ActivationDirectionSource) =>
		previous.value === next.value && previous.tabMap === next.tabMap,
};

function reconcileActivationDirection(
	{ value, tabMap, orientation }: ActivationDirectionSource,
	previous: { value: ActivationDirectionState } | undefined,
): ActivationDirectionState {
	const state = previous?.value ?? { previousValue: value, tabActivationDirection: 'none' };
	if (state.previousValue === value) {
		return state;
	}

	// When a new tab is added and selected in the same controlled update, the tab
	// element may not yet be registered in tabMap, so direction is computed from a
	// value-based fallback. Keep the previous value so the direction is computed
	// again from DOM positions once tabMap is up to date.
	const directionComputationIncomplete =
		state.previousValue != null && value != null && findTabElement(tabMap, value) == null;

	return {
		previousValue: directionComputationIncomplete ? state.previousValue : value,
		tabActivationDirection: computeActivationDirection(
			state.previousValue,
			value,
			orientation,
			tabMap,
		),
	};
}

function findTabElement(
	tabMap: Map<Node, CompositeMetadata<TabsTab.Metadata>>,
	value: TabsTab.Value,
): HTMLElement | null {
	for (const [tabElement, tabMetadata] of tabMap.entries()) {
		if (value === tabMetadata.value) {
			return tabElement as HTMLElement;
		}
	}

	return null;
}

function computeActivationDirection(
	oldValue: TabsTab.Value | null,
	newValue: TabsTab.Value | null,
	orientation: 'horizontal' | 'vertical',
	tabMap: Map<Node, CompositeMetadata<TabsTab.Metadata>>,
): TabsTab.ActivationDirection {
	if (oldValue == null || newValue == null) {
		return 'none';
	}

	const [positionProp, backward, forward] =
		orientation === 'horizontal'
			? (['left', 'left', 'right'] as const)
			: (['top', 'up', 'down'] as const);

	const oldTab = findTabElement(tabMap, oldValue);
	const newTab = findTabElement(tabMap, newValue);

	if (oldTab == null || newTab == null) {
		// Fallback for dynamic tabs: when a tab element isn't registered yet
		// (e.g. added and selected in the same update), infer direction from
		// the values themselves. Works for comparable types (numbers, strings).
		if (
			oldTab !== newTab &&
			(typeof oldValue === 'number' || typeof oldValue === 'string') &&
			typeof oldValue === typeof newValue
		) {
			return newValue > oldValue ? forward : backward;
		}
		return 'none';
	}

	const oldPosition = oldTab.getBoundingClientRect()[positionProp];
	const newPosition = newTab.getBoundingClientRect()[positionProp];

	if (newPosition < oldPosition) {
		return backward;
	}
	if (newPosition > oldPosition) {
		return forward;
	}

	return 'none';
}

export type TabsRootOrientation = BaseOrientation;

export interface TabsRootState {
	/**
	 * The component orientation.
	 */
	orientation: TabsRoot.Orientation;
	/**
	 * The direction used for tab activation.
	 */
	tabActivationDirection: TabsTab.ActivationDirection;
}

export interface TabsRootProps extends BaseUIComponentProps<'div', TabsRootState> {
	/**
	 * The value of the currently active `Tab`. Use when the component is controlled.
	 * When the value is `null`, no Tab will be active.
	 */
	value?: TabsTab.Value | undefined;
	/**
	 * The default value. Use when the component is not controlled.
	 * When the value is `null`, no Tab will be active.
	 * @default 0
	 */
	defaultValue?: TabsTab.Value | undefined;
	/**
	 * The component orientation (layout flow direction).
	 * @default 'horizontal'
	 */
	orientation?: TabsRoot.Orientation | undefined;
	/**
	 * Callback invoked when new value is being set.
	 *
	 * The event `reason` is `'none'` for user-initiated changes, such as a click
	 * or keyboard navigation; `'initial'` for the first automatic selection or
	 * fallback in uncontrolled roots when `defaultValue` is omitted or
	 * `undefined`, including when the implicit initial value is disabled or
	 * missing; `'disabled'` for automatic fallback when the selected tab becomes
	 * disabled in uncontrolled roots; or `'missing'` for automatic fallback when
	 * the selected tab is removed, or when an explicit `defaultValue` never
	 * matches a mounted tab in uncontrolled roots.
	 *
	 * For automatic changes, the selected value can be `null` when no enabled Tab
	 * is available as a fallback.
	 *
	 * Automatic changes cannot be canceled; calling `eventDetails.cancel()` for
	 * `'initial'`, `'disabled'`, or `'missing'` has no effect.
	 */
	onValueChange?:
		((value: TabsTab.Value, eventDetails: TabsRoot.ChangeEventDetails) => void) | undefined;
}

export type TabsRootChangeEventReason =
	typeof REASONS.none | typeof REASONS.disabled | typeof REASONS.missing | typeof REASONS.initial;
export type TabsRootChangeEventDetails = BaseUIChangeEventDetails<
	TabsRoot.ChangeEventReason,
	{ activationDirection: TabsTab.ActivationDirection }
>;

export namespace TabsRoot {
	export type State = TabsRootState;
	export type Props = TabsRootProps;
	export type Orientation = TabsRootOrientation;
	export type ChangeEventReason = TabsRootChangeEventReason;
	export type ChangeEventDetails = TabsRootChangeEventDetails;
}
