'use client';
import * as React from 'octane';
import { type FieldRootState } from '../root/FieldRoot.tsrx';
import { useFieldRootContext } from '../../internals/field-root-context/FieldRootContext';
import { useLabelableContext } from '../../internals/labelable-provider/LabelableContext';
import { fieldValidityMapping } from '../../internals/field-constants/constants';
import { useFormContext } from '../../internals/form-context/FormContext';
import type { BaseUIComponentProps } from '../../internals/types';
import type { StateAttributesMapping } from '../../internals/getStateAttributesProps';
import { useRenderElement } from '../../internals/useRenderElement.tsrx';
import { useBaseUiId } from '../../internals/useBaseUiId';
import { useOpenChangeComplete } from '../../internals/useOpenChangeComplete.tsrx';
import { transitionStatusMapping } from '../../internals/stateAttributesMapping';
import { type TransitionStatus, useTransitionStatus } from '../../internals/useTransitionStatus';

const stateAttributesMapping: StateAttributesMapping<FieldErrorState> = {
	...fieldValidityMapping,
	...transitionStatusMapping,
};

/**
 * An error message displayed if the field control fails validation.
 * Renders a `<div>` element.
 *
 * Documentation: [Base UI Field](https://base-ui.com/react/components/field)
 */
const NOT_RENDERED = {};

export const FieldError = function FieldError(
	componentPropsWithRef: React.PropsWithoutRef<FieldError.Props> & {
		ref?: React.Ref<HTMLDivElement>;
	},
) {
	const { ref: forwardedRef = null, ...componentProps } = componentPropsWithRef;
	const { render, id: idProp, className, match, style, ...elementProps } = componentProps;

	const id = useBaseUiId(idProp);

	const { validityData, state: fieldState, name } = useFieldRootContext(false);
	const { setMessageIds } = useLabelableContext();

	const { errors } = useFormContext();

	const formError = name && Object.hasOwn(errors, name) ? errors[name] : null;
	const hasFormError = !!(Array.isArray(formError) ? formError.length : formError);
	const hasSpecificMatch = typeof match === 'string';

	let rendered = false;
	if (match === true) {
		rendered = true;
	} else if (fieldState.disabled) {
		rendered = false;
	} else if (hasSpecificMatch) {
		rendered = Boolean(validityData.state[match]);
	} else {
		rendered = hasFormError || validityData.state.valid === false;
	}

	const { mounted, transitionStatus, setMounted } = useTransitionStatus(rendered);

	React.useLayoutEffect(() => {
		if (!rendered || !id) {
			return undefined;
		}

		setMessageIds((v) => v.concat(id));

		return () => {
			setMessageIds((v) => v.filter((item) => item !== id));
		};
	});

	const errorRef = React.useRef<HTMLDivElement | null>(null);

	let error: string | string[] | null | undefined = validityData.error;
	if (!hasSpecificMatch && hasFormError) {
		error = formError;
	} else if (validityData.errors.length > 1) {
		error = validityData.errors;
	}

	let errorMessage: React.OctaneNode = error;
	if (Array.isArray(error)) {
		errorMessage =
			error.length > 1 ? (
				<ul>
					@for (const message of error; key message) {
						<li>{message as string}</li>
					}
				</ul>
			) : (
				error[0]
			);
	}

	const errorKey = Array.isArray(error) ? JSON.stringify(error) : error;

	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-form-controls]: the last rendered
	// message, kept while the error animates out, follows the rendered error through linked state
	// instead of render-phase setters.
	const [lastRendered] = React.useLinkedState(
		rendered ? errorKey : NOT_RENDERED,
		(
			key,
			previous: { value: { key: unknown; message: React.OctaneNode } } | undefined,
		): { key: unknown; message: React.OctaneNode } =>
			previous !== undefined && (key === NOT_RENDERED || previous.value.key === key)
				? previous.value
				: { key, message: key === NOT_RENDERED ? null : errorMessage },
	);
	const lastRenderedMessage = lastRendered.message;

	useOpenChangeComplete({
		open: rendered,
		ref: errorRef,
		onComplete() {
			if (!rendered) {
				setMounted(false);
			}
		},
	});

	const state: FieldErrorState = {
		...fieldState,
		transitionStatus,
	};

	const element = useRenderElement('div', componentProps, {
		ref: [forwardedRef, errorRef],
		state,
		props: [
			{
				id,
				children: rendered ? errorMessage : lastRenderedMessage,
			},
			elementProps,
		],
		stateAttributesMapping,
		enabled: mounted,
	});

	if (!mounted) {
		return null;
	}

	return element;
};

export interface FieldErrorState extends FieldRootState {
	/**
	 * The transition status of the component.
	 */
	transitionStatus: TransitionStatus;
}

export interface FieldErrorProps extends BaseUIComponentProps<'div', FieldErrorState> {
	/**
	 * Determines whether to show the error message according to the field's
	 * [ValidityState](https://developer.mozilla.org/en-US/docs/Web/API/ValidityState).
	 * Specifying `true` will always show the error message, and lets external libraries
	 * control the visibility.
	 */
	match?: boolean | keyof ValidityState | undefined;
}

export namespace FieldError {
	export type State = FieldErrorState;
	export type Props = FieldErrorProps;
}
