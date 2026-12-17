import { resolve } from 'node:path';
import { renderToString } from 'octane/server';
import { describe, it, expect } from 'vitest';
import { flushSync, hydrateRoot, useState } from '../src/index.js';
import { mount } from './_helpers';
import { loadServerFixture } from './_server-fixture';
import {
	Maybe,
	Multi,
	Toggleable,
	NoBraces,
	MutableCapture,
	cell,
	AliasedState,
	ManualStateAlias,
	ShadowedStateAlias,
	NestedAliasedState,
	NestedAliasedExpressions,
	DirectAliasedState,
	ScopedDirectAliasedState,
} from './_fixtures/early-return.tsrx';
import { App as HelperApp } from './_fixtures/return-from-helper.tsrx';
import * as ArmClosures from './_fixtures/arm-closures.tsrx';
import * as StrongArmClosures from './_fixtures/arm-closures-strong.tsrx';

describe('early returns', () => {
	it('renders nothing when the early-return guard is true', () => {
		const r = mount(Maybe, { hide: true });
		expect(r.findAll('.shown')).toHaveLength(0);
		r.update(Maybe, { hide: false });
		expect(r.find('.shown').textContent).toBe('shown');
		r.update(Maybe, { hide: true });
		expect(r.findAll('.shown')).toHaveLength(0);
		r.unmount();
	});

	it('chains multiple early-returns', () => {
		const r = mount(Multi, { stopA: false, stopB: false });
		expect(r.findAll('p').map((p) => p.textContent)).toEqual(['hello', 'world', 'done']);

		r.update(Multi, { stopA: false, stopB: true });
		expect(r.findAll('p').map((p) => p.textContent)).toEqual(['hello', 'world']);

		r.update(Multi, { stopA: true, stopB: false });
		expect(r.findAll('p').map((p) => p.textContent)).toEqual(['hello']);

		r.update(Multi, { stopA: false, stopB: false });
		expect(r.findAll('p').map((p) => p.textContent)).toEqual(['hello', 'world', 'done']);
		r.unmount();
	});

	it('interacts with useState — toggle hides/shows content', () => {
		const r = mount(Toggleable);
		expect(r.find('.content').textContent).toBe('content');
		r.click('button');
		expect(r.findAll('.content')).toHaveLength(0);
		r.click('button');
		expect(r.find('.content').textContent).toBe('content');
		r.unmount();
	});

	it('updates a captured local and its reader after an early return', () => {
		const r = mount(MutableCapture, { off: false });
		expect(r.find('span').childElementCount).toBe(0);
		r.update(MutableCapture, { off: true });
		expect(r.find('em').tagName).toBe('EM');
		r.update(MutableCapture, { off: false });
		expect(r.find('span').childElementCount).toBe(0);
		r.unmount();
	});

	it('adopts the server branch with a reassigned capture during hydration', () => {
		const fixture = resolve(__dirname, '_fixtures/early-return.tsrx');
		const server = loadServerFixture(fixture);
		const props = { off: false };
		const host = document.createElement('div');
		host.innerHTML = renderToString(server['MutableCapture'], props).html;
		document.body.append(host);
		let root: ReturnType<typeof hydrateRoot> | undefined;
		try {
			const span = host.querySelector('span');
			expect(span?.childElementCount).toBe(0);
			root = hydrateRoot(host, MutableCapture, props);
			expect(host.querySelector('span')).toBe(span);
			expect(span?.childElementCount).toBe(0);
		} finally {
			root?.unmount();
			host.remove();
		}
	});

	// Each fixture renders button a, which bumps a local, b, whose handler reports
	// it, and n, which renders again and so starts a new local at 0. As in plain
	// JavaScript, both handlers close over one binding per render.
	type ClosureFixture = typeof ArmClosures.IfArm;
	const closureFixtures = Object.entries({
		'arm-closures.tsrx': ArmClosures,
		'arm-closures-strong.tsrx': StrongArmClosures,
	}).flatMap(([file, fixtures]) =>
		Object.entries(fixtures as Record<string, ClosureFixture>).map(
			([name, Component]): [string, string, ClosureFixture] => [file, name, Component],
		),
	);
	const clicks = ['a', 'b', 'n', 'b', 'a', 'b'];
	const closureProps = (reports: number[]) => ({
		on: true,
		items: [1],
		report: (count: number) => reports.push(count),
	});

	it.each(closureFixtures)(
		'%s %s: a directive arm reads the local another closure writes',
		(_file, _name, Component) => {
			const reports: number[] = [];
			const r = mount(Component, closureProps(reports));
			try {
				for (const id of clicks) r.click(`[name=${id}]`);
				expect(reports).toEqual([1, 0, 1]);
			} finally {
				r.unmount();
			}
		},
	);

	it.each(closureFixtures)(
		'%s %s: the arm adopts the server DOM and keeps that local',
		(file, name, Component) => {
			const server = loadServerFixture(resolve(__dirname, '_fixtures', file));
			const reports: number[] = [];
			const recoverable: unknown[] = [];
			const host = document.createElement('div');
			host.innerHTML = renderToString(server[name], closureProps(reports)).html;
			document.body.append(host);
			let root: ReturnType<typeof hydrateRoot> | undefined;
			try {
				const button = host.querySelector('[name=b]');
				root = hydrateRoot(host, Component, closureProps(reports), {
					onRecoverableError: (error: unknown) => recoverable.push(error),
				});
				expect(host.querySelector('[name=b]')).toBe(button);
				for (const id of clicks)
					flushSync(() => host.querySelector<HTMLElement>(`[name=${id}]`)!.click());
				expect(reports).toEqual([1, 0, 1]);
				expect(recoverable).toEqual([]);
			} finally {
				root?.unmount();
				host.remove();
			}
		},
	);

	it('keeps aliased state independent across hydration and an early return', () => {
		const server = loadServerFixture(resolve(__dirname, '_fixtures/early-return.tsrx'));
		const props = { hide: false };
		const host = document.createElement('div');
		host.innerHTML = renderToString(server['AliasedState'], props).html;
		document.body.append(host);
		let root: ReturnType<typeof hydrateRoot> | undefined;
		try {
			const button = host.querySelector('button')!;
			expect(button.textContent).toBe('1:10');
			const hydrated = hydrateRoot(host, AliasedState, props);
			root = hydrated;
			expect(host.querySelector('button')).toBe(button);
			flushSync(() => button.click());
			expect(button.textContent).toBe('2:10');

			flushSync(() => hydrated.render(AliasedState, { hide: true }));
			expect(host.querySelector('button')).toBeNull();
			flushSync(() => hydrated.render(AliasedState, props));
			expect(host.querySelector('button')?.textContent).toBe('2:10');
		} finally {
			root?.unmount();
			host.remove();
		}
	});

	it.each([
		['NestedAliasedState', NestedAliasedState, true],
		['NestedAliasedExpressions', NestedAliasedExpressions, false],
	] as const)('hydrates and updates the state in %s', (name, App, hasGuard) => {
		const server = loadServerFixture(resolve(__dirname, '_fixtures/early-return.tsrx'));
		const props = { hide: false };
		const host = document.createElement('div');
		host.innerHTML = renderToString(server[name], props).html;
		document.body.append(host);
		let root: ReturnType<typeof hydrateRoot> | undefined;
		try {
			const [first, second] = host.querySelectorAll('button');
			expect([first.textContent, second.textContent]).toEqual(['1', '10']);
			const hydrated = hydrateRoot(host, App, props);
			root = hydrated;
			const buttons = host.querySelectorAll('button');
			expect(buttons[0]).toBe(first);
			expect(buttons[1]).toBe(second);
			flushSync(() => first.click());
			expect([first.textContent, second.textContent]).toEqual(['2', '10']);
			flushSync(() => second.click());
			expect([first.textContent, second.textContent]).toEqual(['2', '11']);
			if (hasGuard) {
				flushSync(() => hydrated.render(App, { hide: true }));
				expect(host.querySelector('button')).toBeNull();
				flushSync(() => hydrated.render(App, props));
				expect(Array.from(host.querySelectorAll('button'), (button) => button.textContent)).toEqual(
					['1', '10'],
				);
			}
		} finally {
			root?.unmount();
			host.remove();
		}
	});

	it('keeps directly called state in its caller through hydration and an early return', () => {
		const server = loadServerFixture(resolve(__dirname, '_fixtures/early-return.tsrx'));
		const props = { hide: false };
		const host = document.createElement('div');
		host.innerHTML = renderToString(server['DirectAliasedState'], props).html;
		document.body.append(host);
		let root: ReturnType<typeof hydrateRoot> | undefined;
		try {
			const [first, repeat, rendered] = host.querySelectorAll('button');
			const hydrated = hydrateRoot(host, DirectAliasedState, props);
			root = hydrated;
			const after = host.querySelectorAll('button');
			expect(after[0]).toBe(first);
			expect(after[1]).toBe(repeat);
			expect(after[2]).toBe(rendered);
			const text = () => [...host.querySelectorAll('button')].map((node) => node.textContent);
			expect(text()).toEqual(['1:10', '1:10', '1:10']);
			flushSync(() => first.click());
			expect(text()).toEqual(['2:10', '2:10', '1:10']);
			flushSync(() => rendered.click());
			expect(text()).toEqual(['2:10', '2:10', '2:10']);
			flushSync(() => hydrated.render(DirectAliasedState, { hide: true }));
			expect(text()).toEqual([]);
			flushSync(() => hydrated.render(DirectAliasedState, props));
			expect(text()).toEqual(['2:10', '2:10', '2:10']);
		} finally {
			root?.unmount();
			host.remove();
		}
	});

	it('keeps state independent for direct nested calls with explicit caller slots', () => {
		const root = mount(ScopedDirectAliasedState);
		try {
			const [first, second] = root.findAll('button');
			expect([first.textContent, second.textContent]).toEqual(['1', '10']);
			flushSync(() => first.click());
			expect([first.textContent, second.textContent]).toEqual(['2', '10']);
			flushSync(() => second.click());
			expect([first.textContent, second.textContent]).toEqual(['2', '11']);
		} finally {
			root.unmount();
		}
	});

	it('preserves the public alias identity and unrelated call sites', () => {
		expect(cell).toBe(useState);
		const manual = mount(ManualStateAlias);
		const shadowed = mount(ShadowedStateAlias);
		try {
			expect(manual.find('output').textContent).toBe('undefined:1:1');
			expect(shadowed.find('output').textContent).toBe('1:1');
		} finally {
			manual.unmount();
			shadowed.unmount();
		}
	});

	it('handles no-braces early-return form', () => {
		const r = mount(NoBraces, { hide: true });
		expect(r.findAll('.visible')).toHaveLength(0);
		r.update(NoBraces, { hide: false });
		expect(r.find('.visible').textContent).toBe('visible');
		r.unmount();
	});
});

// Early return interacting with the return-based body: `App(props)` early-returns a
// BARE STRING (coerced to text by the renderable return path), and its normal path
// returns JSX built by ANOTHER function (`useDiv(text)`) — proving props bind
// correctly through a helper-built JSX return and the two return shapes swap cleanly.
describe('early return of a bare string vs JSX from a helper function', () => {
	it('renders the helper-built JSX when enabled (props bind correctly)', () => {
		const r = mount(HelperApp as any, { disabled: false, text: 'hello' });
		const div = r.container.querySelector('div.made');
		expect(div?.textContent).toBe('hello');
		r.unmount();
	});

	it('renders the bare string on the early return', () => {
		const r = mount(HelperApp as any, { disabled: true, text: 'fallback' });
		expect(r.container.textContent).toContain('fallback');
		expect(r.container.querySelector('div.made')).toBeNull();
		r.unmount();
	});
});
