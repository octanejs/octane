import { describe, it, expect } from 'vitest';
import { mount } from '../../octane/tests/_helpers';
import { flushEffects } from '../../octane/tests/_helpers';
import { flushSync } from '../../octane/src/index.js';
import {
	PopoverContainerSwitch,
	PopoverInteractive,
	PopoverPortalId,
	PopoverViewportTriggers,
} from './_fixtures/base-ui-diff.tsrx';

// Behavior tests for Popover's open/close flow — the anchored positioner mounts the popup, focus
// management + dismiss aren't visible in innerHTML, so they can't be differential-tested. Exercises
// the trigger (useClick) → open → the full Positioner/Popup mount, and both close paths (the Close
// button + Escape via useDismiss), through the exit transition that unmounts the popup.
async function settle(): Promise<void> {
	for (let i = 0; i < 4; i += 1) {
		flushEffects();
		flushSync(() => {});
		await new Promise((res) => setTimeout(res, 0));
	}
}

describe('@octanejs/base-ui — Popover behavior', () => {
	it('trigger opens the popover (Positioner → Popup mounts); the Close button dismisses it', async () => {
		const m = mount(PopoverInteractive);
		await settle();

		// Closed: the popup is unmounted.
		expect(m.container.querySelector('[role="dialog"]')).toBe(null);

		// Open via the trigger (useClick → store.setOpen(true)).
		m.click('.pop-trigger');
		await settle();
		const popup = m.container.querySelector('[role="dialog"]');
		expect(popup).not.toBe(null);
		expect(popup!.classList.contains('pop-popup')).toBe(true);
		// The popup sits inside the anchored positioner.
		expect(popup!.closest('.pop-positioner')).not.toBe(null);

		// Close via the Close button (store.setOpen(false) → exit transition → unmount).
		m.click('.pop-close');
		await settle();
		expect(m.container.querySelector('[role="dialog"]')).toBe(null);

		m.unmount();
	});

	it('Escape dismisses the popover (useDismiss escape path)', async () => {
		const m = mount(PopoverInteractive);
		await settle();

		m.click('.pop-trigger');
		await settle();
		expect(m.container.querySelector('[role="dialog"]')).not.toBe(null);

		flushSync(() => {
			document.dispatchEvent(
				new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
			);
		});
		await settle();
		expect(m.container.querySelector('[role="dialog"]')).toBe(null);

		m.unmount();
	});

	it('moves the open popup when the portal container changes', async () => {
		const m = mount(PopoverContainerSwitch, { second: false });
		await settle();
		expect(m.container.querySelector('.host-first .pop-popup')).not.toBe(null);

		m.root.render(PopoverContainerSwitch, { second: true });
		await settle();
		expect(m.container.querySelector('.host-first .pop-popup')).toBe(null);
		expect(m.container.querySelector('.host-second .pop-popup')).not.toBe(null);

		m.unmount();
	});

	it('points aria-owns at the portal node after its id changes', async () => {
		const m = mount(PopoverPortalId, { portalId: 'portal-a' });
		await settle();
		const owner = () => m.container.querySelector('[aria-owns]');
		expect(owner()?.getAttribute('aria-owns')).toBe('portal-a');

		m.root.render(PopoverPortalId, { portalId: 'portal-b' });
		await settle();
		expect(m.container.querySelector('.pop-host > div')?.id).toBe('portal-b');
		expect(owner()?.getAttribute('aria-owns')).toBe('portal-b');

		m.unmount();
	});

	// @parity-case ordinary:base-ui-strong-popup-viewport
	it('keeps the previous content beside the new content when the trigger changes', async () => {
		const m = mount(PopoverViewportTriggers);
		await settle();

		m.click('.trig-0');
		await settle();
		expect(m.container.querySelector('[data-current]')?.textContent).toBe('Content 0');
		expect(m.container.querySelector('[data-previous]')).toBe(null);

		// Switching triggers copies the outgoing content into an inert previous container
		// while the current container shows the new trigger's content.
		m.click('.trig-1');
		const previous = m.container.querySelector('[data-previous]');
		expect(previous?.textContent).toBe('Content 0');
		expect(previous?.hasAttribute('inert')).toBe(true);
		expect(m.container.querySelector('[data-current]')?.textContent).toBe('Content 1');

		m.unmount();
	});
});
