import { describe, it, expect } from 'vitest';
import { mount, flushEffects } from '../../octane/tests/_helpers';
import { flushSync } from '../../octane/src/index.js';
import { SelectMultipleHidden } from './_fixtures/select-hidden-inputs.tsrx';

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

describe('@octanejs/base-ui — Select', () => {
	// @parity-case ordinary:base-ui-strong-select
	it('submits one hidden input per selected value and follows value changes', async () => {
		const m = mount(SelectMultipleHidden, { value: ['apple', 'banana'] });
		await settle();
		expect(hiddenValues(m.container)).toEqual(['apple', 'banana']);

		m.root.render(SelectMultipleHidden, { value: ['banana', 'cherry', 'date'] });
		await settle();
		expect(hiddenValues(m.container)).toEqual(['banana', 'cherry', 'date']);

		m.root.render(SelectMultipleHidden, { value: [] });
		await settle();
		expect(hiddenValues(m.container)).toEqual([]);

		m.unmount();
	});
});
