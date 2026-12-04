'use client';
import * as React from 'octane';
import { EMPTY_OBJECT } from '@octanejs/base-ui-utils/empty';
import { useRenderElement } from '../../internals/useRenderElement.tsrx';
import type { BaseUIComponentProps } from '../../internals/types';
import { ComboboxChipsContext } from './ComboboxChipsContext';
import { CompositeList } from '../../internals/composite/list/CompositeList.tsrx';
import { useComboboxRootContext } from '../root/ComboboxRootContext.tsrx';
import { handleInputPress } from '../utils/handleInputPress';

/**
 * A container for the chips in a multiselectable input.
 * Renders a `<div>` element.
 *
 * Documentation: [Base UI Combobox](https://base-ui.com/react/components/combobox)
 */
export const ComboboxChips = function ComboboxChips(
	componentPropsWithRef: React.PropsWithoutRef<ComboboxChips.Props> & {
		ref?: React.Ref<HTMLDivElement>;
	},
) {
	const { ref: forwardedRef = null, ...componentProps } = componentPropsWithRef;
	const { render, className, style, ...elementProps } = componentProps;

	const store = useComboboxRootContext();

	const open = store.useState('open');
	const hasSelectionChips = store.useState('hasSelectionChips');

	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-combobox]: the highlighted chip
	// clears while the popup is open, through linked state that resets whenever `open` changes,
	// instead of a render-phase setter.
	const [chipIndex, setHighlightedChipIndex] = React.useLinkedState(
		open,
		(isOpen: boolean, previous: { source: boolean; value: number | undefined } | undefined) =>
			isOpen || previous === undefined || previous.source ? undefined : previous.value,
	);
	const highlightedChipIndex = open ? undefined : chipIndex;

	const chipsRef = React.useRef<Array<HTMLButtonElement | null>>([]);

	const element = useRenderElement('div', componentProps, {
		ref: [forwardedRef, store.context.chipsContainerRef],
		// NVDA enters browse mode instead of staying in focus mode when navigating with
		// arrow keys inside a container unless it has a toolbar role.
		props: [
			hasSelectionChips ? { role: 'toolbar' } : EMPTY_OBJECT,
			{
				onMouseDown(event) {
					handleInputPress(event, store, store.state.disabled);
				},
			},
			elementProps,
		],
	});

	const contextValue: ComboboxChipsContext = React.useMemo(
		() => ({
			highlightedChipIndex,
			setHighlightedChipIndex,
			chipsRef,
		}),
		[highlightedChipIndex, setHighlightedChipIndex, chipsRef],
	);

	return (
		<ComboboxChipsContext value={contextValue}>
			<CompositeList elementsRef={chipsRef}>{element}</CompositeList>
		</ComboboxChipsContext>
	);
};

export interface ComboboxChipsState {}

export interface ComboboxChipsProps extends BaseUIComponentProps<'div', ComboboxChipsState> {}

export namespace ComboboxChips {
	export type State = ComboboxChipsState;
	export type Props = ComboboxChipsProps;
}
