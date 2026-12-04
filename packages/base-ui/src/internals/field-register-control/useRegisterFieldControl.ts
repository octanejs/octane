/** @jsxImportSource octane */
'use client';
import { useInitialValue, useLayoutEffect } from 'octane';
import { useFieldRootContext } from '../field-root-context/FieldRootContext';
import type { FieldControlRegistration } from './useFieldControlRegistration';

export function useRegisterFieldControl(
	controlRef: FieldControlRegistration['controlRef'],
	id: FieldControlRegistration['id'],
	value: FieldControlRegistration['value'],
	getFormValueOverride?: FieldControlRegistration['getValue'],
	enabled = true,
	name?: FieldControlRegistration['name'],
) {
	const { registerFieldControl } = useFieldRootContext();
	const source = useInitialValue(() => Symbol());

	// Re-register without unregistering first: re-registration with the same id updates the
	// form's fields Map entry in place, while a delete + re-add would move the field to the
	// end of the Map every time its value changes.
	useLayoutEffect(() => {
		if (!enabled) {
			registerFieldControl(source, undefined);
			return;
		}

		const registration: FieldControlRegistration = {
			controlRef,
			getValue: getFormValueOverride,
			id,
			name,
			value,
		};

		registerFieldControl(source, registration);
	});

	useLayoutEffect(() => {
		return () => {
			registerFieldControl(source, undefined);
		};
	});
}
