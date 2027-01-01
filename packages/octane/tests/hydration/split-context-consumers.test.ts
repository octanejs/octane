import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, createRoot, flushSync, hydrateRoot } from 'octane';
import { condition, load } from 'octane/hydration';
import { renderToString } from 'octane/server';
import { loadServerFixture } from '../_server-fixture.js';
import * as keyed from './_fixtures/keyed-split-context.tsrx';
import * as client from './_fixtures/private-split-context.tsrx';
import * as opaque from './_fixtures/opaque-split-context.tsrx';

const server = loadServerFixture<typeof client>(
	'packages/octane/tests/hydration/_fixtures/private-split-context.tsrx',
);
const keyedServer = loadServerFixture<typeof keyed>(
	'packages/octane/tests/hydration/_fixtures/keyed-split-context.tsrx',
);
// Each Hydrate child is a separate query module that Vite compiles on its first
// request. A loaded run can queue that request behind other files' transforms
// for several seconds, far beyond vi.waitFor's 1s default; the suite timeout
// leaves room for this bound.
const SPLIT_CHILD_LOAD = { timeout: 10_000 };
let host: HTMLElement;
let root: ReturnType<typeof createRoot> | undefined;

function container() {
	host = document.createElement('div');
	document.body.append(host);
	return host;
}

afterEach(() => {
	root?.unmount();
	root = undefined;
	host?.remove();
});

describe('Context providers across split hydration', { timeout: 15_000 }, () => {
	it('keeps nested and sibling capture values isolated across independent query loads', async () => {
		root = createRoot(container());
		await act(() => root!.render(client.Nested, { when: load(), value: 'outer' }));
		await vi.waitFor(
			() =>
				expect(
					[...host.querySelectorAll('.split-context-eager')].map((node) => node.textContent),
				).toEqual(['outer', 'inner', 'outer', 'sibling']),
			SPLIT_CHILD_LOAD,
		);
		await act(() => root!.render(client.Nested, { when: load(), value: 'updated' }));
		await vi.waitFor(() =>
			expect(
				[...host.querySelectorAll('.split-context-eager')].map((node) => node.textContent),
			).toEqual(['updated', 'inner', 'updated', 'sibling']),
		);
		root.unmount();
		expect(host.childNodes.length).toBe(0);
	});
	it('provides through directive arms inside a split boundary', async () => {
		const values = () =>
			[...host.querySelectorAll('.split-context-eager')].map((node) => node.textContent);
		root = createRoot(container());
		await act(() => root!.render(client.Arms, { when: load(), value: 'if' }));
		await vi.waitFor(() => expect(values()).toEqual(['if']), SPLIT_CHILD_LOAD);
		await act(() => root!.render(client.Arms, { when: load(), value: 'updated' }));
		await vi.waitFor(() => expect(values()).toEqual(['updated']));
		await act(() => root!.render(client.Arms, { when: load(), value: 'x', outer: 'else' }));
		await vi.waitFor(() => expect(values()).toEqual(['else']));
		root.unmount();
		expect(host.childNodes.length).toBe(0);
	});
	it('retains one shared Context identity, nearest values and native component state', async () => {
		const onEffect = vi.fn();
		const props = { when: load(), value: 'first', onEffect };
		root = createRoot(container());
		await act(() => root!.render(client.App, props));
		await vi.waitFor(
			() => expect(host.querySelector('#split-context-value')).not.toBeNull(),
			SPLIT_CHILD_LOAD,
		);
		const value = host.querySelector('#split-context-value')!;
		const input = host.querySelector<HTMLInputElement>('#split-context-draft')!;
		const button = host.querySelector<HTMLButtonElement>('#split-context-action')!;
		expect(
			[...host.querySelectorAll('.split-context-eager')].map((node) => node.textContent),
		).toEqual(['default', 'outer']);
		expect(value.textContent).toBe('first');
		input.value = 'typed';
		await act(() => button.click());
		await act(() => root!.render(client.App, { ...props, value: 'second', outer: 'changed' }));
		expect(host.querySelector('#split-context-value')).toBe(value);
		expect(value.textContent).toBe('second');
		expect(value.getAttribute('title')).toBe('second');
		expect(host.querySelector('#split-context-action')).toBe(button);
		expect(button.textContent).toBe('1');
		expect(host.querySelector('#split-context-draft')).toBe(input);
		expect(input.value).toBe('typed');
		expect(
			[...host.querySelectorAll('.split-context-eager')].map((node) => node.textContent),
		).toEqual(['default', 'changed']);
		root.unmount();
		expect(host.childNodes.length).toBe(0);
		expect(onEffect.mock.calls).toEqual([['mount'], ['cleanup']]);
	});

	it('adopts the server UI while dormant and activates using the latest provider value', async () => {
		const onEffect = vi.fn(),
			onHydrated = vi.fn();
		const recoverable: unknown[] = [];
		const props = { when: condition(false), value: 'server', onEffect, onHydrated };
		container().innerHTML = renderToString(server.App, props).html;
		const main = host.querySelector('main')!;
		const readers = [...host.querySelectorAll('.split-context-eager')];
		const editor = host.querySelector('#split-context-editor')!;
		const value = host.querySelector('#split-context-value')!;
		const input = host.querySelector<HTMLInputElement>('#split-context-draft')!;
		input.value = 'draft before activation';
		root = hydrateRoot(host, client.App, props, {
			onRecoverableError: (error) => recoverable.push(error),
		});
		await act(() => {});
		expect(onEffect).not.toHaveBeenCalled();
		expect(host.querySelector('#split-context-value')).toBe(value);
		expect(value.textContent).toBe('server');
		expect(input.value).toBe('draft before activation');
		// The provider value changed before the boundary activated. As React
		// hydrates a dehydrated boundary before the update that reached it, the
		// boundary adopts its server UI with the value the server rendered, then
		// renders the latest one as an update, reporting nothing.
		await act(() => root!.render(client.App, { ...props, when: load(), value: 'latest' }));
		await vi.waitFor(() => expect(onHydrated).toHaveBeenCalledOnce(), SPLIT_CHILD_LOAD);
		expect(host.querySelector('#split-context-editor')).toBe(editor);
		expect(host.querySelector('#split-context-value')).toBe(value);
		expect(host.querySelector('#split-context-draft')).toBe(input);
		expect(input.value).toBe('draft before activation');
		expect(host.querySelector('#split-context-value')!.textContent).toBe('latest');
		expect(host.querySelector('#split-context-value')!.getAttribute('title')).toBe('latest');
		expect(host.querySelector('main')).toBe(main);
		[...host.querySelectorAll('.split-context-eager')].forEach((reader, index) =>
			expect(reader).toBe(readers[index]),
		);
		expect(onEffect.mock.calls).toEqual([['mount']]);
		const button = host.querySelector<HTMLButtonElement>('#split-context-action')!;
		await act(() => button.click());
		expect(button.textContent).toBe('1');
		expect(recoverable).toEqual([]);
		root.unmount();
		expect(onEffect.mock.calls).toEqual([['mount'], ['cleanup']]);
		expect(host.childNodes.length).toBe(0);
	});

	it('retries suspended split content with the current provider and retires obsolete work', async () => {
		let release!: () => void;
		const pending = new Promise<void>((done) => {
			release = done;
		});
		const onEffect = vi.fn(),
			onPending = vi.fn();
		root = createRoot(container());
		await act(() =>
			root!.render(client.Pending, { when: load(), value: 'old', pending, onEffect, onPending }),
		);
		await vi.waitFor(() => expect(onPending).toHaveBeenCalled(), SPLIT_CHILD_LOAD);
		expect(host.querySelector('#split-context-editor')).toBeNull();
		await act(() =>
			root!.render(client.Pending, { when: load(), value: 'latest', pending, onEffect }),
		);
		await act(() => release());
		await vi.waitFor(() => expect(host.querySelector('#split-context-value')).not.toBeNull());
		expect(host.querySelector('#split-context-value')!.textContent).toBe('latest');
		root.unmount();
		expect(onEffect.mock.calls).toEqual([['mount'], ['cleanup']]);
		let retire!: () => void;
		const obsolete = new Promise<void>((done) => {
			retire = done;
		});
		onPending.mockClear();
		root = createRoot(host);
		await act(() =>
			root!.render(client.Pending, {
				when: load(),
				value: 'retired',
				pending: obsolete,
				onEffect,
				onPending,
			}),
		);
		await vi.waitFor(() => expect(onPending).toHaveBeenCalled());
		root.unmount();
		await act(() => retire());
		expect(host.childNodes.length).toBe(0);
		expect(onEffect.mock.calls).toEqual([['mount'], ['cleanup']]);
	});

	it('accepts opaque handles after the model engine loads and stops subscriptions on unmount', async () => {
		root = createRoot(container());
		await act(() => root!.render(client.App, { when: load(), value: 'plain' }));
		await vi.waitFor(
			() => expect(host.querySelector('#split-context-value')).not.toBeNull(),
			SPLIT_CHILD_LOAD,
		);
		expect(host.querySelector('#split-context-value')!.textContent).toBe('plain');
		const { createScope } = await import('octane/signals');
		const scope = createScope({ scopeKey: 'split-context-late-model' });
		const value = scope.signal$('value', 'first');
		try {
			await act(() => root!.render(client.App, { when: load(), value }));
			await vi.waitFor(() =>
				expect(host.querySelector('#split-context-value')?.textContent).toBe('first'),
			);
			const span = host.querySelector('#split-context-value')!;
			const input = host.querySelector<HTMLInputElement>('#split-context-draft')!;
			input.value = 'typed';
			expect(span.textContent).toBe('first');
			flushSync(() => value.set('second'));
			expect(span.textContent).toBe('second');
			expect(span.getAttribute('title')).toBe('second');
			expect(host.querySelector('#split-context-value')).toBe(span);
			expect(host.querySelector('#split-context-draft')).toBe(input);
			expect(input.value).toBe('typed');
			root.unmount();
			flushSync(() => value.set('retired'));
			expect(span.textContent).toBe('second');
			expect(host.childNodes.length).toBe(0);
		} finally {
			root?.unmount();
			scope.dispose();
		}
	});

	// An element with a key is built without a template. The page and its split
	// part have to agree on the provider in it, whichever of them it is in.
	it.each([
		{
			place: 'inside',
			view: 'KeyInside',
			first: ['a outside 0', 'a 0'],
			updated: ['b outside 1', 'b 1'],
			restarted: ['b outside 1', 'b 0'],
		},
		{
			place: 'outside',
			view: 'KeyOutside',
			first: ['a 0', 'a 0', 'none 0'],
			updated: ['b 1', 'b 1', 'none 1'],
			restarted: ['b 0', 'b 0', 'none 1'],
		},
	] as const)(
		'provides in an element with a key $place the split boundary',
		async ({ view, first, updated, restarted }) => {
			for (const hydrate of [false, true]) {
				const buttons = () => [...host.querySelectorAll('button')];
				const values = () => buttons().map((button) => button.textContent);
				const onHydrated = vi.fn();
				const props = { when: load(), id: 'one', value: 'a', onHydrated };
				container();
				if (hydrate) {
					host.innerHTML = renderToString(keyedServer[view], props).html;
					expect(values()).toEqual(first);
				}
				const served = buttons();
				await act(() => {
					if (hydrate) root = hydrateRoot(host, keyed[view], props);
					else (root = createRoot(host)).render(keyed[view], props);
				});
				await vi.waitFor(() => {
					expect(values()).toEqual(first);
					if (hydrate) expect(onHydrated).toHaveBeenCalledOnce();
				}, SPLIT_CHILD_LOAD);
				served.forEach((button, index) => expect(buttons()[index]).toBe(button));
				await act(() => buttons().forEach((button) => button.click()));
				await act(() => root!.render(keyed[view], { ...props, value: 'b' }));
				expect(values()).toEqual(updated);
				await act(() => root!.render(keyed[view], { ...props, id: 'two', value: 'b' }));
				await vi.waitFor(() => expect(values()).toEqual(restarted));
				root!.unmount();
				expect(host.childNodes.length).toBe(0);
				host.remove();
			}
		},
	);

	it('preserves exported provider descriptor children and later ordinary returned output', async () => {
		root = createRoot(container());
		await act(() =>
			root!.render(opaque.App, {
				when: load(),
				value: 'provided',
				children: createElement(opaque.Reader, null),
			}),
		);
		await vi.waitFor(() => expect(host.textContent).toBe('provided'), SPLIT_CHILD_LOAD);
		expect(host.textContent).toBe('provided');
		await act(() =>
			root!.render(opaque.App, { when: load(), value: 'unused', children: ['ordinary', ' text'] }),
		);
		expect(host.textContent).toBe('ordinary text');
		flushSync(() =>
			root!.render(opaque.Theme, { value: 'root', children: createElement(opaque.Reader, null) }),
		);
		expect(host.textContent).toBe('root');
		flushSync(() => root!.render(opaque.Theme, { children: 'returned' }));
		expect(host.textContent).toBe('returned');
		root.unmount();
		expect(host.childNodes.length).toBe(0);
	});
});
