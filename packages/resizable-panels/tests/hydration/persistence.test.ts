import { flushSync, hydrateRoot } from 'octane';
import { drainPassiveEffects } from 'octane/internal/client';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { flushEffects } from '../../../octane/tests/_helpers';
import { renderHydrationFixture } from '../../../octane/tests/_hydration-ssr';
import type { LayoutStorage } from '@octanejs/resizable-panels';
import { PersistenceHydrationFixture } from '../_fixtures/persistence-hydration.tsrx';

async function settle(): Promise<void> {
	for (let index = 0; index < 4; index++) {
		await new Promise((resolve) => setTimeout(resolve, 0));
		drainPassiveEffects();
		flushEffects();
		flushSync(() => {});
	}
}

describe('react-resizable-panels persistence hydration', () => {
	// The server reads the same storage as the client, as a cookie- or
	// database-backed LayoutStorage does. As in React, hydration never patches
	// an attribute, so a layout the server did not render stays as rendered.
	function serverStorage(values: Map<string, string>): LayoutStorage {
		return { getItem: (key) => values.get(key) ?? null, setItem: () => {} };
	}

	function renderServer(values: Map<string, string>) {
		return renderHydrationFixture(
			'react-resizable-panels',
			'packages/resizable-panels/tests/_fixtures/persistence-hydration.tsrx',
			'PersistenceHydrationFixture',
			{ storage: serverStorage(values) },
		);
	}

	const values = new Map([['react-resizable-panels:hydrated', '{"left":40,"right":60}']]);
	const legacyValues = new Map([
		[
			'react-resizable-panels:hydrated',
			JSON.stringify({ 'left,right': { expandToSizes: {}, layout: [45, 55] } }),
		],
	]);
	let serverHtml: string;
	let legacyServerHtml: string;

	// Each render starts a cold Vite SSR server and compiles the fixture, the
	// binding and the server runtime. The two take about 1.5 s together idle and
	// passed 15 s on a loaded CI shard. That is fixture setup, so it runs here
	// rather than in the test's budget.
	beforeAll(async () => {
		serverHtml = (await renderServer(values)).html;
		legacyServerHtml = (await renderServer(legacyValues)).html;
	}, 60_000);

	it('adopts server markup, restores storage, and saves through live events', async () => {
		const storage = {
			getItem: vi.fn((key: string) => values.get(key) ?? null),
			setItem: vi.fn((key: string, value: string) => values.set(key, value)),
		};
		const container = document.createElement('div');
		container.innerHTML = serverHtml;
		document.body.appendChild(container);
		const serverButton = container.querySelector('button');
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});

		const root = hydrateRoot(container, PersistenceHydrationFixture, { storage });
		await settle();

		expect(error).not.toHaveBeenCalled();
		expect(storage.getItem).toHaveBeenCalledWith('react-resizable-panels:hydrated');
		expect(container.querySelector('button')).toBe(serverButton);
		expect(serverButton?.getAttribute('data-layout')).toBe('{"left":40,"right":60}');
		serverButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
		await settle();
		expect(storage.setItem).toHaveBeenCalledWith(
			'react-resizable-panels:hydrated',
			'{"left":30,"right":70}',
		);

		root.unmount();
		error.mockRestore();
		container.remove();

		const legacyStorage = {
			getItem: vi.fn((key: string) => legacyValues.get(key) ?? null),
			setItem: vi.fn((key: string, value: string) => legacyValues.set(key, value)),
		};
		const legacyContainer = document.createElement('div');
		legacyContainer.innerHTML = legacyServerHtml;
		document.body.appendChild(legacyContainer);
		const legacyServerButton = legacyContainer.querySelector('button');
		const legacyError = vi.spyOn(console, 'error').mockImplementation(() => {});

		const legacyRoot = hydrateRoot(legacyContainer, PersistenceHydrationFixture, {
			storage: legacyStorage,
		});
		await settle();

		expect(legacyError).not.toHaveBeenCalled();
		expect(legacyContainer.querySelector('button')).toBe(legacyServerButton);
		expect(legacyServerButton?.getAttribute('data-layout')).toBe('{"left":45,"right":55}');

		legacyRoot.unmount();
		legacyError.mockRestore();
		legacyContainer.remove();
	});
});
