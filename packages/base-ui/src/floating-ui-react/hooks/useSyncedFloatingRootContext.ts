/** @jsxImportSource octane */
'use client';
import * as React from 'octane';
import type { ReactStore } from '@octanejs/base-ui-utils/store';
import { isElement } from '@floating-ui/utils/dom';
import type { BaseUIChangeEventDetails } from '../../types';
import type { PopupStoreContext, PopupStoreSelectors, PopupStoreState } from '../../utils/popups';
import { type FloatingRootState, FloatingRootStore } from '../components/FloatingRootStore';

/**
 * Narrowed to the store members this hook uses so consumers do not need to provide
 * unrelated store capabilities.
 */
export type SyncedFloatingRootContextStore<State extends PopupStoreState<unknown>> = Pick<
	ReactStore<Readonly<State>, PopupStoreContext<never>, PopupStoreSelectors>,
	'context' | 'state' | 'useState' | 'useSyncedValue'
>;

export interface UseSyncedFloatingRootContextOptions<
	State extends PopupStoreState<unknown>,
	OpenChangeEventDetails extends BaseUIChangeEventDetails<string>,
> {
	popupStore: SyncedFloatingRootContextStore<State>;
	/**
	 * Whether the Popup element is passed to Floating UI as the floating element instead of the default Positioner.
	 */
	treatPopupAsFloatingElement?: boolean | undefined;
	floatingRootContext?: FloatingRootStore | undefined;
	floatingId: string | undefined;
	nested: boolean;
	onOpenChange(open: boolean, eventDetails: OpenChangeEventDetails): void;
}

/**
 * Keeps a FloatingRootStore in sync with the provided PopupStore.
 * Uses the provided FloatingRootStore when one exists, otherwise creates one once and updates it on every render.
 */
export function useSyncedFloatingRootContext<
	State extends PopupStoreState<unknown>,
	OpenChangeEventDetails extends BaseUIChangeEventDetails<string>,
>(options: UseSyncedFloatingRootContextOptions<State, OpenChangeEventDetails>): FloatingRootStore {
	const {
		popupStore,
		treatPopupAsFloatingElement = false,
		floatingRootContext: floatingRootContextProp,
		floatingId,
		nested,
		onOpenChange,
	} = options;

	const open = popupStore.useState('open');
	const referenceElement = popupStore.useState('activeTriggerElement');
	const floatingElement = popupStore.useState(
		treatPopupAsFloatingElement ? 'popupElement' : 'positionerElement',
	);
	const triggerElements = popupStore.context.triggerElements;

	const handleOpenChange = onOpenChange as (
		open: boolean,
		eventDetails: BaseUIChangeEventDetails<string>,
	) => void;

	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-popup-hooks]: the fallback store is created once with
	// `useInitialValue` instead of a lazily written ref. Popup stores always provide their own
	// `floatingRootContext`, so the fallback is only created for a caller that never passes one.
	const internalStore = React.useInitialValue(() =>
		floatingRootContextProp === undefined
			? new FloatingRootStore({
					open,
					transitionStatus: undefined,
					referenceElement,
					floatingElement,
					triggerElements,
					onOpenChange: handleOpenChange,
					floatingId,
					syncOnly: true,
					nested,
				})
			: null,
	);

	const store = floatingRootContextProp ?? internalStore!;

	popupStore.useSyncedValue('floatingId', floatingId as State['floatingId']);

	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-popup-hooks]: the sync reads the floating store's
	// current state through an Effect Event, so the effect re-runs on the values upstream listed.
	const syncFloatingRootState = React.useEffectEvent(() => {
		const valuesToSync = {
			open,
			floatingId,
			referenceElement,
			floatingElement,
		} as Pick<
			FloatingRootState,
			| 'open'
			| 'floatingId'
			| 'referenceElement'
			| 'floatingElement'
			| 'domReferenceElement'
			| 'positionReference'
		>;

		if (isElement(referenceElement)) {
			valuesToSync.domReferenceElement = referenceElement;
		}

		if (store.state.positionReference === store.state.referenceElement) {
			valuesToSync.positionReference = referenceElement;
		}

		store.update(valuesToSync);
	});

	React.useLayoutEffect(() => {
		void open;
		void floatingId;
		void referenceElement;
		void floatingElement;
		void store;
		syncFloatingRootState();
	});

	// Keep non-reactive context values fresh for interactions that call `store.setOpen`.
	store.context.onOpenChange = handleOpenChange;
	store.context.nested = nested;

	return store;
}
