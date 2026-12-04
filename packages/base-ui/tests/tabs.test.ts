import { describe, expect, it, vi } from 'vitest';
import { flushSync } from '../../octane/src/index.js';
import { mount } from '../../octane/tests/_helpers';
import { TabsDisabledDefault } from './_fixtures/base-ui-diff.tsrx';

describe('@octanejs/base-ui — Tabs', () => {
	// @parity-case ordinary:base-ui-strong-tabs-scroll-area
	it('falls back when a reselected explicit default becomes disabled again', () => {
		const onValueChange = vi.fn();
		const m = mount(TabsDisabledDefault, { disableFirst: true, onValueChange });
		const selected = (index: number) =>
			m.find(`.tab-${index}`).getAttribute('aria-selected') === 'true';
		const rerender = (disableFirst: boolean) => {
			m.root.render(TabsDisabledDefault, { disableFirst, onValueChange });
			flushSync(() => {});
		};
		try {
			// An explicit default that starts disabled stays selected.
			expect(selected(0)).toBe(true);

			flushSync(() => (m.find('.tab-1') as HTMLElement).click());
			expect(selected(1)).toBe(true);

			rerender(false);
			flushSync(() => (m.find('.tab-0') as HTMLElement).click());
			expect(selected(0)).toBe(true);

			// Selecting the default while it was enabled ends that exception.
			onValueChange.mockClear();
			rerender(true);
			expect(onValueChange).toHaveBeenCalledTimes(1);
			expect(onValueChange.mock.calls[0][0]).toBe(1);
			expect(onValueChange.mock.calls[0][1].reason).toBe('disabled');
			expect(selected(1)).toBe(true);
		} finally {
			m.unmount();
		}
	});
});
