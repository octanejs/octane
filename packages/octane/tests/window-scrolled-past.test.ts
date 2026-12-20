import { afterEach, expect, it, vi } from 'vitest';
import { flushSync, hydrateRoot } from 'octane';
import { renderToString } from 'octane/server';
import { Past } from './_fixtures/window-scrolled-past.tsrx';
import { mount, nextPaint } from './_helpers';
import { loadServerFixture } from './_server-fixture.js';

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it('reads the latest threshold without replacing the passive subscription', async () => {
	vi.stubGlobal('scrollY', 10);
	const add = vi.spyOn(window, 'addEventListener');
	const remove = vi.spyOn(window, 'removeEventListener');
	const view = mount(Past, { threshold: 0 });
	const output = view.find('output')!;
	try {
		expect(output.getAttribute('data-initial')).toBe('true');
		view.update(Past, { threshold: 0.5 });
		await nextPaint();
		for (const [y, expected] of [
			[0.5, 'false'],
			[0.75, 'true'],
			[-1, 'false'],
		] as const) {
			vi.stubGlobal('scrollY', y);
			window.dispatchEvent(new Event('scroll'));
			await nextPaint();
			expect(output.textContent).toBe(expected);
		}
		const listeners = add.mock.calls.filter(([event]) => event === 'scroll');
		expect(listeners).toEqual([['scroll', expect.any(Function), { passive: true }]]);
		view.update(Past, { threshold: null });
		await nextPaint();
		expect(output.textContent).toBe('null');
		expect(remove).toHaveBeenCalledWith('scroll', listeners[0][1]);
		vi.stubGlobal('scrollY', 301);
		view.update(Past, { threshold: 300 });
		await nextPaint();
		expect(output.textContent).toBe('true');
		view.update(Past, { threshold: 301 });
		await nextPaint();
		expect(output.textContent).toBe('false');
	} finally {
		view.unmount();
	}
	expect(remove.mock.calls.filter(([event]) => event === 'scroll')).toHaveLength(2);
});

it('adopts the unknown server snapshot before reading a restored position without an event', () => {
	vi.stubGlobal('scrollY', 450);
	const dom = loadServerFixture('packages/octane/src/dom/window-scrolled-past.tsrx');
	const server = loadServerFixture('packages/octane/tests/_fixtures/window-scrolled-past.tsrx', {
		runtimeModules: { 'octane/dom': dom },
	});
	const props = { threshold: 300 };
	const container = document.createElement('main');
	container.innerHTML = renderToString(server.Past, props).html;
	const output = container.querySelector('output')!;
	expect(output.textContent).toBe('null');
	const root = hydrateRoot(container, Past, props);
	try {
		flushSync(() => {});
		expect(container.querySelector('output')).toBe(output);
		expect(output.dataset.initial).toBe('null');
		expect(output.textContent).toBe('true');
	} finally {
		root.unmount();
	}
});

it('rejects invalid thresholds without coercion', () => {
	const valueOf = vi.fn();
	for (const threshold of [-1, NaN, Infinity, '0', { valueOf }]) {
		expect(() => mount(Past, { threshold } as any)).toThrow(RangeError);
	}
	expect(valueOf).not.toHaveBeenCalled();
});
