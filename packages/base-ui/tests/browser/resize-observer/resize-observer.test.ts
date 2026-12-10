import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { octane } from 'octane/compiler/vite';
import { launchBrowser } from '../../../../../test-utils/playwright-browser.js';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {} from './main.js';

const HERE = dirname(fileURLToPath(import.meta.url));

for (const compileMode of ['dev', 'prod'] as const) {
	describe.sequential(`${compileMode}: measured drawer layout`, () => {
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
					`../../../../../node_modules/.vite/base-ui-resize-observer-${compileMode}`,
				),
				plugins: [octane({ hmr: compileMode === 'dev' })],
				resolve: {
					alias: [
						{
							find: /^@octanejs\/base-ui\/drawer$/,
							replacement: resolve(HERE, '../../../src/drawer/index.ts'),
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

		it('reports the new popup height during native resize delivery', async () => {
			const page = await browser.newPage();
			const errors: string[] = [];
			page.on('pageerror', (error) => errors.push(error.message));
			page.on('console', (message) => {
				if (message.type() === 'warning' || message.type() === 'error') errors.push(message.text());
			});
			try {
				await page.goto(baseUrl);
				const popup = page.locator('#popup');
				await expect
					.poll(() => popup.evaluate((element) => (element as HTMLElement).offsetHeight))
					.toBe(100);
				await expect
					.poll(() =>
						popup.evaluate((element) =>
							getComputedStyle(element).getPropertyValue('--drawer-frontmost-height'),
						),
					)
					.toBe('100px');
				// An observer installed after the drawer samples its published height
				// in the same rendering update, before another task can run.
				const reportedHeight = await popup.evaluate(
					(element) =>
						new Promise<string>((resolve) => {
							const observer = new ResizeObserver(() => {
								observer.disconnect();
								resolve(getComputedStyle(element).getPropertyValue('--drawer-frontmost-height'));
							});
							observer.observe(element);
							document.body.dataset.grow = '';
						}),
				);
				expect(reportedHeight).toBe('140px');
				expect(await popup.evaluate((element) => (element as HTMLElement).offsetHeight)).toBe(140);
				expect(await page.evaluate(() => window.drawerLayoutErrors)).toEqual([]);
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});
	});
}
