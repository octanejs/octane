import { describe, it, expect } from 'vitest';
import { mount, flushEffects } from '../../octane/tests/_helpers';
import { flushSync } from '../../octane/src/index.js';
import { DrawerSwipeOpen } from './_fixtures/base-ui-diff.tsrx';

async function settle(): Promise<void> {
	for (let i = 0; i < 4; i += 1) {
		flushEffects();
		flushSync(() => {});
		await new Promise((res) => setTimeout(res, 0));
	}
}

function pointer(target: Element, type: string, init: PointerEventInit): void {
	target.dispatchEvent(
		new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, ...init }),
	);
}

describe('@octanejs/base-ui — Drawer', () => {
	// @parity-case ordinary:base-ui-strong-drawer
	it('lets an outside press dismiss a drawer whose swipe area was disabled mid-gesture', async () => {
		const m = mount(DrawerSwipeOpen, { disabled: false });
		await settle();

		// Start swiping the drawer open from its swipe area.
		const area = m.find('.drawer-swipe-area');
		const move = { buttons: 1, pointerId: 1, clientX: 0, pointerType: 'mouse' };
		pointer(area, 'pointerdown', { ...move, button: 0, clientY: 100 });
		pointer(area, 'pointermove', { ...move, clientY: 99 });
		pointer(area, 'pointermove', { ...move, clientY: 60 });
		await settle();
		pointer(area, 'pointermove', { ...move, clientY: 55 });
		await settle();
		expect(document.querySelector('.drawer-popup')?.hasAttribute('data-swiping')).toBe(true);

		// Disabling the swipe area ends the gesture and restores outside-press dismissal.
		m.root.render(DrawerSwipeOpen, { disabled: true });
		await settle();
		expect(document.querySelector('.drawer-popup')?.hasAttribute('data-swiping')).toBe(false);

		const outside = document.body;
		pointer(outside, 'pointerdown', { button: 0, buttons: 1, pointerType: 'mouse' });
		pointer(outside, 'pointerup', { button: 0, buttons: 0, pointerType: 'mouse' });
		outside.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
		await settle();
		await settle();
		expect(document.querySelector('.drawer-popup')).toBe(null);

		m.unmount();
	});
});
