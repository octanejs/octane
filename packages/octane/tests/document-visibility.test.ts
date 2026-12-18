import { afterEach, expect, it, vi } from 'vitest';
import { flushSync, hydrateRoot } from 'octane';
import { renderToString } from 'octane/server';
import { Visibility } from './_fixtures/document-visibility.tsrx';
import { mount, nextPaint } from './_helpers';
import { loadServerFixture } from './_server-fixture.js';

afterEach(() => vi.restoreAllMocks());

it('reads a hidden document immediately and releases the listener on unmount', async () => {
	const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
	const add = vi.spyOn(document, 'addEventListener');
	const remove = vi.spyOn(document, 'removeEventListener');
	const view = mount(Visibility);
	try {
		const output = view.find('output');
		expect(output.getAttribute('data-initial')).toBe('hidden');
		expect(output.textContent).toBe('hidden');
		state.mockReturnValue('visible');
		document.dispatchEvent(new Event('visibilitychange'));
		await nextPaint();
		expect(output.textContent).toBe('visible');
	} finally {
		view.unmount();
	}
	const listeners = add.mock.calls.filter(([type]) => type === 'visibilitychange');
	expect(listeners).toHaveLength(1);
	expect(remove).toHaveBeenCalledWith(...listeners[0]);
});

it('adopts the unknown server snapshot and reconciles a hidden tab without an event', () => {
	const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
	const dom = loadServerFixture('packages/octane/src/dom/document-visibility.tsrx');
	const server = loadServerFixture('packages/octane/tests/_fixtures/document-visibility.tsrx', {
		runtimeModules: { 'octane/dom': dom },
	});
	const container = document.createElement('main');
	container.innerHTML = renderToString(server.Visibility, {}).html;
	const output = container.querySelector('output')!;
	expect(output.textContent).toBe('unknown');
	expect(state).not.toHaveBeenCalled();
	const root = hydrateRoot(container, Visibility, {});
	try {
		flushSync(() => {});
		expect(container.querySelector('output')).toBe(output);
		expect(output.getAttribute('data-initial')).toBe('unknown');
		expect(output.textContent).toBe('hidden');
	} finally {
		root.unmount();
	}
});

it('stays unknown when the visibility API is missing', () => {
	vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(undefined as any);
	const view = mount(Visibility);
	expect(view.find('output').textContent).toBe('unknown');
	view.unmount();
});
