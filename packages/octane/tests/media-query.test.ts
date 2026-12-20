import { afterEach, expect, it, vi } from 'vitest';
import { flushSync, hydrateRoot } from 'octane';
import { renderToString } from 'octane/server';
import { Query } from './_fixtures/media-query.tsrx';
import { mount, nextPaint } from './_helpers';
import { loadServerFixture } from './_server-fixture.js';

afterEach(() => vi.unstubAllGlobals());

it('switches subscriptions when two queries agree, without replacing the focused button', async () => {
	const first = Object.assign(new EventTarget(), { matches: true });
	const second = Object.assign(new EventTarget(), { matches: true });
	const removeFirst = vi.spyOn(first, 'removeEventListener');
	const removeSecond = vi.spyOn(second, 'removeEventListener');
	const wide = '(min-width: 800px)';
	const wider = '(min-width: 1000px)';
	const match = vi.fn((query: string) => (query === wide ? first : second));
	vi.stubGlobal('matchMedia', match);
	const view = mount(Query, { query: wide });
	try {
		const button = view.find('button') as HTMLButtonElement;
		await nextPaint();
		button.focus();
		expect(button.getAttribute('data-initial')).toBe('true');
		view.update(Query, { query: wider });
		await nextPaint();
		expect(document.activeElement).toBe(button);
		expect(removeFirst).toHaveBeenCalledTimes(1);
		second.matches = false;
		second.dispatchEvent(new Event('change'));
		await nextPaint();
		expect(button.textContent).toBe('false');
		expect(match.mock.calls).toEqual([[wide], [wider]]);

		view.update(Query, { query: null });
		await nextPaint();
		expect(button.textContent).toBe('null');
		expect(removeSecond).toHaveBeenCalledTimes(1);
		expect(match).toHaveBeenCalledTimes(2);
		view.update(Query, { query: wide });
		await nextPaint();
		expect(button.textContent).toBe('true');
	} finally {
		view.unmount();
	}
	expect(removeFirst).toHaveBeenCalledTimes(2);
});

it('keeps the server and first hydration read unknown, then reads the browser', () => {
	const match = vi.fn(() => Object.assign(new EventTarget(), { matches: false }));
	vi.stubGlobal('matchMedia', match);
	const dom = loadServerFixture('packages/octane/src/dom/media-query.tsrx');
	const server = loadServerFixture('packages/octane/tests/_fixtures/media-query.tsrx', {
		runtimeModules: { 'octane/dom': dom },
	});
	const props = { query: '(max-width: 767px)' };
	const container = document.createElement('main');
	container.innerHTML = renderToString(server.Query, props).html;
	const button = container.querySelector('button')!;
	expect(button.textContent).toBe('null');
	expect(match).not.toHaveBeenCalled();
	const root = hydrateRoot(container, Query, props);
	try {
		flushSync(() => {});
		expect(container.querySelector('button')).toBe(button);
		expect(button.dataset.initial).toBe('null');
		expect(button.textContent).toBe('false');
		expect(match).toHaveBeenCalledExactlyOnceWith(props.query);
	} finally {
		root.unmount();
	}
});

it('rejects a non-string query without coercion', () => {
	const toString = vi.fn();
	expect(() => mount(Query, { query: { toString } } as any)).toThrow(TypeError);
	expect(toString).not.toHaveBeenCalled();
});
