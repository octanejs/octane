import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, flushSync, hydrateRoot } from 'octane';
import { renderToString } from 'octane/server';
import { Page, Panel, Search } from './_fixtures/debounced-value.tsrx';
import { mount } from './_helpers';
import { loadCompiledFixtureSource, loadServerFixture } from './_server-fixture.js';

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
	vi.useRealTimers();
});

function advance(ms: number) {
	flushSync(() => vi.advanceTimersByTime(ms));
}

it('rejects an authored third argument instead of letting it replace the call site', () => {
	const source = `import { useDebouncedValue } from 'octane';
		export function Search({ query }) @{
			const result = useDebouncedValue(query, 100, query.length);
			<output>{result as string}</output>
		}`;
	const options = { id: '/src/search.tsrx' };
	const client = loadCompiledFixtureSource(source, { ...options, mode: 'client' });
	const server = loadCompiledFixtureSource(source, { ...options, mode: 'server' });
	expect(() => mount(client.Search, { query: 'a' })).toThrow(TypeError);
	expect(() => renderToString(server.Search, { query: 'a' })).toThrow(TypeError);
});

it('rejects callbacks and coercible delays from JavaScript without executing them', () => {
	const server = loadServerFixture('packages/octane/tests/_fixtures/debounced-value.tsrx');
	const callback = vi.fn(() => 'unsafe');
	for (const props of [{ query: callback }, { query: 'a', delay: { valueOf: callback } }]) {
		expect(() => mount(Search, props as any)).toThrow(TypeError);
		expect(() => renderToString(server.Search, props)).toThrow(TypeError);
	}
	expect(callback).not.toHaveBeenCalled();
});

it('debounces committed changes, not renders, and cancels a return to the published value', () => {
	const view = mount(Search, { query: 'a' });
	try {
		expect(view.find('output').textContent).toBe('a');
		expect(vi.getTimerCount()).toBe(0);
		view.update(Search, { query: 'b' });
		advance(60);
		view.update(Search, { query: 'c' });
		advance(60);
		view.update(Search, { query: 'c' });
		advance(39);
		expect(view.find('output').textContent).toBe('a');
		advance(1);
		expect(view.find('output').textContent).toBe('c');
		view.update(Search, { query: 'd' });
		view.update(Search, { query: 'c' });
		expect(vi.getTimerCount()).toBe(0);
		view.update(Search, { query: 'e' });
	} finally {
		view.unmount();
	}
	// Drain the root's zero-delay event teardown, not the 100 ms debounce.
	advance(0);
	expect(vi.getTimerCount()).toBe(0);
});

it('retains the last result but cancels the timer when a call is skipped or hidden', () => {
	const initial = { query: 'a', mode: 'visible' } as const;
	const next = { ...initial, query: 'b' };
	const view = mount(Panel, initial);
	try {
		view.update(Panel, { ...initial, mode: 'hidden' });
		view.update(Panel, initial);
		expect(vi.getTimerCount()).toBe(0);
		view.update(Panel, next);
		view.update(Panel, { ...next, skip: true });
		expect(view.find('output').textContent).toBe('off');
		expect(vi.getTimerCount()).toBe(0);
		view.update(Panel, next);
		advance(90);
		view.update(Panel, { ...next, mode: 'hidden' });
		advance(100);
		view.update(Panel, next);
		advance(99);
		expect(view.find('output').textContent).toBe('a');
		advance(1);
		expect(view.find('output').textContent).toBe('b');
	} finally {
		view.unmount();
	}
});

it.each([false, true])(
	'ignores suspended input even on first use (initially skipped: %s)',
	(skip) => {
		const initial = { query: 'a', mode: 'visible' } as const;
		const view = mount(Panel, { ...initial, skip });
		try {
			view.update(Panel, { ...initial, query: 'discarded', pending: new Promise<void>(() => {}) });
			expect(view.find('p').textContent).toBe('pending');
			advance(100);
			view.update(Panel, { ...initial, query: 'b' });
			expect(view.find('output').textContent).toBe(skip ? 'b' : 'a');
			advance(100);
			expect(view.find('output').textContent).toBe('b');
		} finally {
			view.unmount();
		}
	},
);

it('debounces the first change after a memoized search is revealed with its sibling', async () => {
	const pending = Promise.resolve();
	const view = mount(Page, { query: 'a', pending });
	try {
		expect(view.find('i').textContent).toBe('loading');
		await act(async () => {});
		advance(1000); // Allow the throttled reveal.
		expect(view.find('p').textContent).toBe('ready');
		expect(view.find('output').textContent).toBe('a');
		view.update(Page, { query: 'b', pending });
		expect(view.find('output').textContent).toBe('a');
		advance(100);
		expect(view.find('output').textContent).toBe('b');
	} finally {
		view.unmount();
	}
});

it('adopts the immediate server result without a timer and debounces subsequent inputs', () => {
	const server = loadServerFixture('packages/octane/tests/_fixtures/debounced-value.tsrx');
	const props = { query: 'start' };
	const container = document.createElement('div');
	container.innerHTML = renderToString(server.Search, props).html;
	const output = container.querySelector('output');
	expect(output?.textContent).toBe('start');
	const root = hydrateRoot(container, Search, props);
	try {
		flushSync(() => {});
		expect(container.querySelector('output')).toBe(output);
		expect(vi.getTimerCount()).toBe(0);
		flushSync(() => root.render(Search, { query: 'end', delay: 0 }));
		expect(output?.textContent).toBe('start');
		advance(0);
		expect(output?.textContent).toBe('end');
	} finally {
		root.unmount();
	}
});
