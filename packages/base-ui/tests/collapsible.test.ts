// Collapsible states the differential cases cannot compare at a fixed step: a close completes on
// each renderer's own animation frame, so these wait for the panel to be hidden.
import { describe, expect, it } from 'vitest';
import { flushEffects, mount } from '../../octane/tests/_helpers';
import { flushSync } from '../../octane/src/index.js';
import { CollapsibleHiddenUntilFound } from './_fixtures/base-ui-diff.tsrx';

const KEYFRAMES = { animationName: 'panel-slide', animationDuration: '100ms' };
const TRANSITION = { transitionProperty: 'height', transitionDuration: '100ms' };

async function waitFor(condition: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 30 && !condition(); attempt += 1) {
		flushEffects();
		await new Promise((resolve) => setTimeout(resolve, 16));
	}
	expect(condition()).toBe(true);
}

describe('Collapsible.Panel', () => {
	// Upstream keeps the starting style on a hidden-until-found panel so that a transition runs
	// when find-in-page reveals it. A keyframe panel animates from its keyframes instead.
	it.each([
		['keyframes', KEYFRAMES, false],
		['a transition', TRANSITION, true],
	])(
		'keeps a starting style on a closed hidden-until-found panel only for a transition (%s)',
		async (_label, motion, startingStyle) => {
			const view = mount(CollapsibleHiddenUntilFound, { motion });
			try {
				const panel = view.container.querySelector('.collapsible-panel') as HTMLElement;
				await waitFor(() => panel.hasAttribute('data-open'));
				flushSync(() => {
					(view.container.querySelector('.collapsible-trigger') as HTMLElement).click();
				});
				await waitFor(() => panel.getAttribute('hidden') === 'until-found');
				expect(panel.hasAttribute('data-starting-style')).toBe(startingStyle);
			} finally {
				view.unmount();
			}
		},
	);
});
