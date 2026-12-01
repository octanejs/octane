import { defineResource } from '../../_shared/scoped-effects/index.tsrx';

type UncontrolledValueProps = {
	input: { readonly current: HTMLInputElement | null };
	value: string;
};

/**
 * Shows `value` in an uncontrolled input when it changes from outside the input,
 * such as Back or Clear search. The input keeps its own edits, including ones
 * typed before hydration; typing that produced `value` already shows it, so the
 * repeated write leaves the caret alone.
 */
export const uncontrolledValue = defineResource<UncontrolledValueProps, null>({
	create: () => null,
	update(_instance, props, previous) {
		if (props.value !== previous.value && props.input.current !== null) {
			props.input.current.value = props.value;
		}
	},
});
