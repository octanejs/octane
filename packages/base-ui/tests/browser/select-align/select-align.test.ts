import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { octane } from 'octane/compiler/vite';
import { launchBrowser } from '../../../../../test-utils/playwright-browser.js';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

for (const compileMode of ['dev', 'prod'] as const) {
	describe.sequential(`${compileMode}: aligned select`, () => {
		let server: ViteDevServer;
		let browser: Browser;
		let baseUrl: string;

		beforeAll(async () => {
			server = await createServer({
				configFile: false,
				root: HERE,
				logLevel: 'error',
				cacheDir: resolve(
					HERE,
					`../../../../../node_modules/.vite/base-ui-select-align-${compileMode}`,
				),
				plugins: [octane({ hmr: compileMode === 'dev' })],
				resolve: {
					alias: [
						{
							find: /^@octanejs\/base-ui\/select$/,
							replacement: resolve(HERE, '../../../src/select/index.ts'),
						},
						{
							find: /^octane$/,
							replacement: resolve(HERE, '../../../../octane/src/index.ts'),
						},
					],
				},
				server: { host: '127.0.0.1', port: 0 },
			});
			await server.listen();
			const address = server.httpServer!.address();
			if (!address || typeof address === 'string') throw new Error('No Vite TCP port');
			baseUrl = `http://127.0.0.1:${address.port}`;
			browser = await launchBrowser({ headless: true });
		});

		afterAll(async () => {
			await browser?.close();
			await server?.close();
		});

		it('keeps the scroll position when the highlight moves inside an aligned list', async () => {
			const page = await browser.newPage();
			const errors: string[] = [];
			page.on('pageerror', (error) => errors.push(error.message));
			const frames = () =>
				page.evaluate(
					() =>
						new Promise<void>((resolve) => {
							requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
						}),
				);
			try {
				await page.goto(baseUrl);
				await page.click('#trigger');
				const positioner = page.locator('#positioner');
				const list = page.locator('#list');
				await expect.poll(() => positioner.getAttribute('data-side')).toBe('none');
				await frames();
				const aligned = await list.evaluate((element) => element.scrollTop);

				// Scroll the list away from the aligned position, then move the highlight. The aligned
				// positioning runs when the popup opens, not when the highlighted item changes, so it
				// must not snap the list back.
				await list.evaluate((element) => {
					element.scrollTop += 96;
				});
				await frames();
				const scrolled = await list.evaluate((element) => element.scrollTop);
				expect(scrolled - aligned).toBeGreaterThan(64);
				await page.keyboard.press('ArrowDown');
				await frames();
				await frames();
				expect(
					Math.abs((await list.evaluate((element) => element.scrollTop)) - scrolled),
				).toBeLessThan(1);
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});
	});
}
