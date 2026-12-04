import { describe, expect, it, vi } from 'vitest';
import { mount } from '../../octane/tests/_helpers';
import { SeparatorElementRender } from './_fixtures/base-ui-diff.tsrx';

describe('@octanejs/base-ui — render prop', () => {
	// @parity-case ordinary:base-ui-render-function-only
	it('throws for an element and names the function form', () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			expect(() => mount(SeparatorElementRender)).toThrow(
				'Base UI: The `render` prop takes a function. Pass `render={(props) => <a {...props} />}` instead of `render={<a />}`.',
			);
		} finally {
			error.mockRestore();
		}
	});
});
