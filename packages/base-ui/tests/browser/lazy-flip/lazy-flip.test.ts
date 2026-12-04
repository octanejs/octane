import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { octane } from 'octane/compiler/vite';
import { launchBrowser } from '../../../../../test-utils/playwright-browser.js';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

for (const compileMode of ['dev', 'prod'] as const) {
	describe.sequential(`${compileMode}: combobox lazy flip`, () => {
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
					`../../../../../node_modules/.vite/base-ui-lazy-flip-${compileMode}`,
				),
				plugins: [octane({ hmr: compileMode === 'dev' })],
				resolve: {
					alias: [
						{
							find: /^@octanejs\/base-ui\/combobox$/,
							replacement: resolve(HERE, '../../../src/combobox/index.ts'),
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

		// @parity-case ordinary:base-ui-strong-anchor-positioning
		it('keeps the flipped side when the filtered list would fit on the preferred side', async () => {
			const page = await browser.newPage();
			const errors: string[] = [];
			page.on('pageerror', (error) => errors.push(error.message));
			try {
				await page.goto(baseUrl);
				const positioner = page.locator('#positioner');
				// The 12-item list is 360px tall and only fits above the input.
				await expect.poll(() => positioner.getAttribute('data-side')).toBe('top');

				// One item fits below, but a locked flip only flips back when it has to.
				await page.locator('#input').fill('item-11');
				await expect
					.poll(() => positioner.evaluate((element) => (element as HTMLElement).offsetHeight))
					.toBeLessThan(100);
				await page.evaluate(
					() =>
						new Promise<void>((resolve) => {
							requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
						}),
				);
				expect(await positioner.getAttribute('data-side')).toBe('top');
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});
	});
}
