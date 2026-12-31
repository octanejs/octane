import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { renderToString } from 'octane/server';
import { act, createRoot, hydrateRoot } from '../src/index.js';
import { loadServerFixture } from './_server-fixture.js';
import * as Fixtures from './_fixtures/inline-row-names.tsrx';

const FIXTURE = resolve(__dirname, '_fixtures/inline-row-names.tsrx');
const items = (...titles: string[]) =>
	titles.map((title, index) => ({ id: String(index), title, tags: ['tag'] }));
const cases = Object.entries(Fixtures as Record<string, typeof Fixtures.IfInRow>);

describe('names of a row that stays inside its component', () => {
	it.each(['render', 'hydrate'].flatMap((mode) => cases.map(([name]) => [mode, name] as const)))(
		'%s %s',
		async (mode, name) => {
			const Component = (Fixtures as Record<string, typeof Fixtures.IfInRow>)[name];
			const saved: string[] = [];
			const errors: unknown[] = [];
			const props = (...titles: string[]) => ({
				items: items(...titles),
				save: (title: string) => void saved.push(title),
			});
			const options = {
				onUncaughtError: (error: unknown) => void errors.push(error),
				onRecoverableError: (error: unknown) => void errors.push(error),
			};
			const host = document.createElement('div');
			document.body.append(host);
			const buttons = () => [...host.querySelectorAll('button')];
			const check = async (...titles: string[]) => {
				// A split child loads first. The server's buttons are there before that,
				// but clicks do nothing yet.
				await vi.waitFor(
					async () => {
						expect(buttons().map((button) => button.textContent!.trim())).toEqual(titles);
						saved.length = 0;
						await act(async () => buttons().forEach((button) => button.click()));
						expect(saved).toEqual(titles);
					},
					{ timeout: 15_000 },
				);
				expect(errors).toEqual([]);
			};

			let root: ReturnType<typeof createRoot>;
			let before: HTMLButtonElement[] | undefined;
			if (mode === 'hydrate') {
				const server = loadServerFixture(FIXTURE);
				host.innerHTML = renderToString(server[name], props('A', 'B')).html;
				before = buttons();
				await act(async () => {
					root = hydrateRoot(host, Component, props('A', 'B'), options);
				});
			} else {
				root = createRoot(host, options);
				await act(async () => root.render(Component, props('A', 'B')));
			}
			try {
				await check('A', 'B');
				// Hydration always renders the block of a caught error again.
				if (before && name !== 'TryInRow')
					buttons().forEach((button, index) => expect(button).toBe(before[index]));
				await act(async () => root.render(Component, props('C', 'B', 'D')));
				await check('C', 'B', 'D');
				if (name === 'AfterTheRow') expect(host.querySelector('em')!.textContent).toBe('module');
			} finally {
				await act(async () => root.unmount());
				host.remove();
			}
		},
		30_000,
	);
});
