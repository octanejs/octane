import { describe, it, expect } from 'vitest';
import { mount, flushEffects } from '../../octane/tests/_helpers';
import { flushSync } from '../../octane/src/index.js';
import {
	AutocompleteControlledInline,
	ComboboxMultipleHidden,
} from './_fixtures/combobox-hidden-inputs.tsrx';

async function settle(): Promise<void> {
	for (let i = 0; i < 4; i += 1) {
		flushEffects();
		flushSync(() => {});
		await new Promise((res) => setTimeout(res, 0));
	}
}

function hiddenValues(container: Element): string[] {
	return Array.from(
		container.querySelectorAll<HTMLInputElement>('input[type="hidden"][name="fruits"]'),
		(input) => input.value,
	);
}

describe('@octanejs/base-ui — Combobox', () => {
	// @parity-case ordinary:base-ui-strong-combobox
	it('submits one hidden input per selected value and follows value changes', async () => {
		const m = mount(ComboboxMultipleHidden, { value: ['apple', 'banana'] });
		await settle();
		expect(hiddenValues(m.container)).toEqual(['apple', 'banana']);

		m.root.render(ComboboxMultipleHidden, { value: ['banana', 'cherry', 'date'] });
		await settle();
		expect(hiddenValues(m.container)).toEqual(['banana', 'cherry', 'date']);

		m.root.render(ComboboxMultipleHidden, { value: [] });
		await settle();
		expect(hiddenValues(m.container)).toEqual([]);

		m.unmount();
	});

	it('completes inline from the automatic highlight of a controlled Autocomplete', async () => {
		const m = mount(AutocompleteControlledInline, { value: 'b', open: false });
		await settle();
		const input = () => m.find('.ac-input') as HTMLInputElement;
		expect(input().value).toBe('b');

		m.root.render(AutocompleteControlledInline, { value: 'b', open: true });
		await settle();
		expect(input().value).toBe('banana');

		// A controlled change while closed: the next open still completes inline.
		m.root.render(AutocompleteControlledInline, { value: 'c', open: false });
		await settle();
		expect(input().value).toBe('c');
		m.root.render(AutocompleteControlledInline, { value: 'c', open: true });
		await settle();
		expect(input().value).toBe('cherry');

		m.unmount();
	});
});
