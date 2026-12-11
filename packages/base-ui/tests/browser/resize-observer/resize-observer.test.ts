import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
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

		async function openNestedDrawer(page: Page) {
			await page.goto(`${baseUrl}/?nested`);
			const parent = page.locator('#parent-popup');
			// The parent measures and publishes its own height before the nested drawer opens.
			await expect
				.poll(() =>
					parent.evaluate(
						(element) =>
							(element as HTMLElement).style.getPropertyValue('--drawer-frontmost-height') ===
							`${(element as HTMLElement).offsetHeight}px`,
					),
				)
				.toBe(true);
			await page.getByRole('button', { name: 'Open nested drawer' }).click();
			await expect
				.poll(() =>
					page.evaluate(() => {
						const parentPopup = document.getElementById('parent-popup')!;
						const childPopup = document.getElementById('child-popup');
						return (
							childPopup !== null &&
							parentPopup.hasAttribute('data-nested-drawer-open') &&
							parentPopup.offsetHeight === childPopup.offsetHeight
						);
					}),
				)
				.toBe(true);
		}

		// @parity-case ordinary:base-ui-nested-drawer-resize
		it('resizes a parent drawer with its nested drawer without undelivered notifications', async () => {
			const page = await browser.newPage();
			const errors: string[] = [];
			page.on('pageerror', (error) => errors.push(error.message));
			try {
				await openNestedDrawer(page);
				// The nested drawer's height reaches the parent through the parent's
				// frontmost-height rule. An observer installed after both drawers samples
				// the parent in the delivery that reports the nested drawer's new size.
				const sample = await page.evaluate(
					() =>
						new Promise<{ child: number; parent: number; published: string }>((resolve) => {
							const parentPopup = document.getElementById('parent-popup')!;
							const childPopup = document.getElementById('child-popup')!;
							const observer = new ResizeObserver(() => {
								observer.disconnect();
								resolve({
									child: childPopup.offsetHeight,
									parent: parentPopup.offsetHeight,
									published: parentPopup.style.getPropertyValue('--drawer-frontmost-height'),
								});
							});
							observer.observe(childPopup);
							document.body.dataset.growChild = '';
						}),
				);
				expect(sample.parent).toBe(sample.child);
				expect(sample.published).toBe(`${sample.child}px`);
				// The browser reports undelivered notifications once the delivery loop ends.
				await page.evaluate(
					() =>
						new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
				);
				expect(await page.evaluate(() => window.drawerLayoutErrors)).toEqual([]);
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});

		it('resizes a parent drawer with no measured height with its nested drawer without undelivered notifications', async () => {
			const page = await browser.newPage();
			const errors: string[] = [];
			page.on('pageerror', (error) => errors.push(error.message));
			try {
				// Both drawers open together and have no height yet, so the parent has
				// stored none when its nested drawer first grows. The parent has snap
				// points, which resolve once it stores a height, and a full-screen viewport.
				await page.goto(`${baseUrl}/?empty-parent`);
				await expect
					.poll(() =>
						page.evaluate(
							() =>
								document.getElementById('child-popup') !== null &&
								document.getElementById('parent-popup')!.hasAttribute('data-nested-drawer-open'),
						),
					)
					.toBe(true);
				const initial = await page.evaluate(async () => {
					await new Promise((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(resolve)),
					);
					return {
						child: document.getElementById('child-popup')!.offsetHeight,
						parent: document.getElementById('parent-popup')!.offsetHeight,
					};
				});
				expect(initial).toEqual({ child: 0, parent: 0 });

				const sample = await page.evaluate(
					() =>
						new Promise<{ child: number; parent: number; published: string }>((resolve) => {
							const parentPopup = document.getElementById('parent-popup')!;
							const childPopup = document.getElementById('child-popup')!;
							const observer = new ResizeObserver(() => {
								observer.disconnect();
								resolve({
									child: childPopup.offsetHeight,
									parent: parentPopup.offsetHeight,
									published: parentPopup.style.getPropertyValue('--drawer-frontmost-height'),
								});
							});
							observer.observe(childPopup);
							document.body.dataset.growChild = '';
						}),
				);
				expect(sample).toEqual({ child: 120, parent: 120, published: '120px' });
				await page.evaluate(
					() =>
						new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
				);
				// The '60px' snap point leaves 60px of the 120px parent below the fold.
				expect(
					await page.evaluate(() =>
						document
							.getElementById('parent-popup')!
							.style.getPropertyValue('--drawer-snap-point-offset'),
					),
				).toBe('60px');
				expect(await page.evaluate(() => window.drawerLayoutErrors)).toEqual([]);
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});

		it('publishes the parent drawer height in the delivery after a nested drawer unmounts', async () => {
			const page = await browser.newPage();
			const errors: string[] = [];
			page.on('pageerror', (error) => errors.push(error.message));
			try {
				await openNestedDrawer(page);
				// The parent's content grows while the nested drawer covers it, then the
				// nested drawer closes. Its exit animation keeps it mounted for 500ms.
				const sample = await page.evaluate(async () => {
					const parentPopup = document.getElementById('parent-popup')!;
					document.body.dataset.growParent = '';
					[...document.querySelectorAll('button')]
						.find((button) => button.textContent === 'Close nested drawer')!
						.click();
					await new Promise((resolve) =>
						requestAnimationFrame(() => requestAnimationFrame(resolve)),
					);
					if (!document.getElementById('child-popup')?.hasAttribute('data-ending-style')) {
						throw new Error('The nested drawer finished closing before the observer was installed');
					}
					// Sample the parent in the delivery that reports its new size once the
					// nested drawer has unmounted, before the browser paints that frame.
					return new Promise<{ content: number; parent: number; published: string }>((resolve) => {
						const observer = new ResizeObserver(() => {
							if (document.getElementById('child-popup')) return;
							observer.disconnect();
							resolve({
								content: parentPopup.scrollHeight,
								parent: parentPopup.offsetHeight,
								published: parentPopup.style.getPropertyValue('--drawer-frontmost-height'),
							});
						});
						observer.observe(parentPopup);
					});
				});
				expect(sample.parent).toBe(sample.content);
				expect(sample.published).toBe(`${sample.parent}px`);

				// The parent observes its own size again.
				const grown = await page.evaluate(
					() =>
						new Promise<{ parent: number; published: string }>((resolve) => {
							const parentPopup = document.getElementById('parent-popup')!;
							const observer = new ResizeObserver(() => {
								observer.disconnect();
								resolve({
									parent: parentPopup.offsetHeight,
									published: parentPopup.style.getPropertyValue('--drawer-frontmost-height'),
								});
							});
							observer.observe(parentPopup);
							document.body.dataset.growParent = 'more';
						}),
				);
				expect(grown.parent).toBe(sample.parent + 40);
				expect(grown.published).toBe(`${grown.parent}px`);
				expect(await page.evaluate(() => window.drawerLayoutErrors)).toEqual([]);
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});
	});
}
