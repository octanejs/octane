import { describe, it, expect } from 'vitest';
import { mount, flushEffects } from '../../octane/tests/_helpers';
import { flushSync } from '../../octane/src/index.js';
import { NavigationMenuInlineViewport } from './_fixtures/base-ui-diff.tsrx';

async function settle(): Promise<void> {
	for (let i = 0; i < 4; i += 1) {
		flushEffects();
		flushSync(() => {});
		await new Promise((res) => setTimeout(res, 0));
	}
}

describe('@octanejs/base-ui — Navigation Menu', () => {
	// @parity-case ordinary:base-ui-strong-navigation-menu
	it('makes an inline viewport inert when focus tabs out of it, until another item opens', async () => {
		const m = mount(NavigationMenuInlineViewport);
		await settle();

		(m.find('.nav-one') as HTMLElement).click();
		await settle();
		(m.find('.nav-one-link') as HTMLAnchorElement).focus();
		await settle();

		// Tabbing forward from the last link reaches the viewport's trailing focus guard, which
		// moves focus back beside the trigger.
		const viewport = m.find('.nav-viewport');
		const guards = viewport.querySelectorAll<HTMLElement>(':scope > [data-base-ui-focus-guard]');
		guards[guards.length - 1].focus();
		await settle();
		expect(viewport.contains(document.activeElement)).toBe(false);
		expect(viewport.hasAttribute('inert')).toBe(true);

		(m.find('.nav-two') as HTMLElement).click();
		await settle();
		expect(m.container.querySelector('.nav-two-link')).not.toBe(null);
		expect(m.find('.nav-viewport').hasAttribute('inert')).toBe(false);

		m.unmount();
	});
});
