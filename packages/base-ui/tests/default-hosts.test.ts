import { describe, expect, it } from 'vitest';
import { useRender } from '@octanejs/base-ui/use-render';
import { mount } from '../../octane/tests/_helpers';
import { UseRenderFn } from './_fixtures/base-ui-diff.tsrx';

describe('@octanejs/base-ui — default hosts', () => {
	it('keeps the default host ref and honors key changes', () => {
		const ref = { current: null };
		function View({ id }: { id: string }) {
			return useRender({ defaultTagName: 'span', ref, props: { key: id } });
		}
		const view = mount(View, { id: 'one' });
		try {
			const first = view.find('span');
			expect(ref.current).toBe(first);
			view.update(View, { id: 'two' });
			expect(view.find('span')).not.toBe(first);
			expect(ref.current).toBe(view.find('span'));
		} finally {
			view.unmount();
		}
	});

	it.each(['section', 'constructor'])('rejects unsupported default host %s', (defaultTagName) => {
		// @ts-expect-error A runtime string is not a declared default.
		expect(() => mount(() => useRender({ defaultTagName }))).toThrow(/render.*function/);
	});

	it('accepts a different host through the render function', () => {
		const view = mount(UseRenderFn);
		try {
			expect(view.find('b').className).toBe('urf');
		} finally {
			view.unmount();
		}
	});
});
