import { afterEach, expect, it, vi } from 'vitest';
import { flushSync, hydrateRoot } from 'octane';
import { renderToString } from 'octane/server';
import { Motion } from './_fixtures/reduced-motion.tsrx';
import { mount, nextPaint } from './_helpers';
import { loadServerFixture } from './_server-fixture.js';

afterEach(() => vi.unstubAllGlobals());

it.each(['modern', 'legacy'])('reads and subscribes to one %s media query list', async (api) => {
	const events = new EventTarget();
	const add = vi.spyOn(events, 'addEventListener');
	const remove = vi.spyOn(events, 'removeEventListener');
	const media = Object.assign(
		api === 'modern'
			? events
			: {
					addListener: (fn: EventListener) => events.addEventListener('change', fn),
					removeListener: (fn: EventListener) => events.removeEventListener('change', fn),
				},
		{ matches: true },
	);
	const match = vi.fn(() => media);
	vi.stubGlobal('matchMedia', match);
	const view = mount(Motion);
	try {
		const output = view.find('output');
		expect(output.getAttribute('data-initial')).toBe('true');
		await nextPaint();
		media.matches = false;
		events.dispatchEvent(new Event('change'));
		await nextPaint();
		expect(output.textContent).toBe('false');
		expect(match).toHaveBeenCalledExactlyOnceWith('(prefers-reduced-motion: reduce)');
	} finally {
		view.unmount();
	}
	expect(add).toHaveBeenCalledTimes(1);
	expect(remove).toHaveBeenCalledWith(...add.mock.calls[0]);
});

it('hydrates from null and reads the preference without waiting for a change', () => {
	const match = vi.fn(() => Object.assign(new EventTarget(), { matches: true }));
	vi.stubGlobal('matchMedia', match);
	const dom = loadServerFixture('packages/octane/src/dom/reduced-motion.tsrx');
	const server = loadServerFixture('packages/octane/tests/_fixtures/reduced-motion.tsrx', {
		runtimeModules: { 'octane/dom': dom },
	});
	const container = document.createElement('main');
	container.innerHTML = renderToString(server.Motion, {}).html;
	const output = container.querySelector('output')!;
	expect(output.textContent).toBe('null');
	expect(match).not.toHaveBeenCalled();
	const root = hydrateRoot(container, Motion, {});
	try {
		flushSync(() => {});
		expect(container.querySelector('output')).toBe(output);
		expect(output.getAttribute('data-initial')).toBe('null');
		expect(output.textContent).toBe('true');
	} finally {
		root.unmount();
	}
});

it.each([
	{ matchMedia: undefined, expected: 'null' },
	{ matchMedia: () => ({ matches: true }), expected: 'true' },
])('reads $expected without a subscription API', async ({ matchMedia, expected }) => {
	vi.stubGlobal('matchMedia', matchMedia);
	const view = mount(Motion);
	await nextPaint();
	expect(view.find('output').textContent).toBe(expected);
	view.unmount();
});
