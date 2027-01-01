import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { build, preview, type InlineConfig } from 'vite';
import { octane } from 'octane/compiler/vite';
import { launchBrowser } from '../../../../../test-utils/playwright-browser.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {} from './main.js';

const HERE = dirname(fileURLToPath(import.meta.url));
let browser: Browser;

beforeAll(async () => {
	browser = await launchBrowser({ headless: true });
});
afterAll(async () => {
	await browser?.close();
});

describe.sequential('a field that shows a record while it is typed into', () => {
	for (const dev of [false, true]) {
		describe(`dev=${dev}`, () => {
			let close: () => Promise<void>;
			let scratch: string;
			let origin: string;

			beforeAll(async () => {
				scratch = await mkdtemp(join(tmpdir(), 'octane-typed-text-'));
				const config: InlineConfig = {
					root: HERE,
					configFile: false,
					logLevel: 'error',
					plugins: [octane({ hmr: dev })],
					define: { 'process.env.NODE_ENV': JSON.stringify(dev ? 'development' : 'production') },
					build: { outDir: join(scratch, 'dist'), emptyOutDir: false },
					preview: { host: '127.0.0.1', port: 0 },
				};
				await build(config);
				const server = await preview(config);
				close = () =>
					new Promise((resolve, reject) =>
						server.httpServer.close((error) => (error ? reject(error) : resolve())),
					);
				const address = server.httpServer.address();
				if (!address || typeof address === 'string') throw new Error('Missing preview port');
				origin = `http://127.0.0.1:${address.port}`;
			});
			afterAll(async () => {
				await close?.();
				if (scratch) await rm(scratch, { recursive: true, force: true });
			});

			/** Every write, reply and load waits until the test lets it go. */
			async function typing(
				play: (scene: {
					page: Page;
					arrive(): Promise<void>;
					reply(): Promise<void>;
					shown(): Promise<string>;
				}) => Promise<void>,
			) {
				const page = await browser.newPage();
				const failures: string[] = [];
				page.on('pageerror', (error) => failures.push(error.message));
				try {
					await page.goto(origin);
					const field = page.getByRole('textbox', { name: 'Title' });
					await field.focus();
					await page.evaluate(() => window.__typedText.hold());
					await play({
						page,
						arrive: () => page.evaluate(() => window.__typedText.let('arrive')),
						reply: () => page.evaluate(() => window.__typedText.let('reply')),
						shown: () => field.inputValue(),
					});
					expect(failures).toEqual([]);
				} finally {
					await page.close();
				}
			}

			it('keeps a letter whose write a later load overtakes', () =>
				typing(async ({ page, arrive, reply, shown }) => {
					await page.keyboard.press('M');
					await arrive();
					await page.keyboard.press('i');
					await reply();
					// The load was sent after the second write, and the server answers it first.
					await page.evaluate(() => window.__typedText.load());
					await page.evaluate(() => window.__typedText.let('load'));
					await arrive();
					await reply();
					expect(await shown()).toBe('Mi');
					for (const letter of 'ne') {
						await page.keyboard.press(letter);
						await arrive();
						await reply();
					}
					expect(await shown()).toBe('Mine');
					expect(await page.evaluate(() => window.__typedText.saved())).toBe('Mine');
				}));

			it('keeps letters when the feed brings earlier text back late', () =>
				typing(async ({ page, arrive, reply, shown }) => {
					const feed = (title: string) =>
						page.evaluate((title) => window.__typedText.feed(title), title);
					const type = async (letter: string) => {
						await page.keyboard.press(letter);
						await arrive();
						await reply();
					};
					// The feed repeats the first two at once, so the store knows that it does.
					await type('M');
					await feed('M');
					await type('y');
					await feed('My');
					for (const letter of ' bo') await type(letter);
					await feed('My ');
					await feed('My b');
					expect(await shown()).toBe('My bo');
					await type('o');
					await type('k');
					expect(await shown()).toBe('My book');
					for (const title of ['My bo', 'My boo', 'My book']) await feed(title);
					expect(await shown()).toBe('My book');
					expect(await page.evaluate(() => window.__typedText.saved())).toBe('My book');
				}));
		});
	}
});
