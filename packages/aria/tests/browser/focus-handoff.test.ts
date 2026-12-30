import { fileURLToPath } from 'node:url';
import type { Browser } from 'playwright';
import { build, type Rolldown } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchBrowser } from '../../../../test-utils/playwright-browser.js';
import { octane } from '../../../octane/src/compiler/vite.js';

declare const fixture: typeof import('./focus-handoff.tsrx');

let browser: Browser;
let code: string;

beforeAll(async () => {
	const [{ output }] = (await build({
		configFile: false,
		logLevel: 'silent',
		plugins: [octane({ hmr: false })],
		define: { 'process.env.NODE_ENV': '"production"' },
		build: {
			write: false,
			lib: {
				entry: fileURLToPath(new URL('./focus-handoff.tsrx', import.meta.url)),
				formats: ['iife'],
				name: 'fixture',
			},
		},
	})) as Rolldown.RolldownOutput[];
	code = output[0].code;
	browser = await launchBrowser({ headless: true });
});

afterAll(() => browser?.close());

describe.each(['Radix', 'Aria'])('%s editor', (editor) => {
	it.for(['commit', 'cancel'])(
		'%s a handoff to the review step',
		async (outcome, { onTestFinished }) => {
			const page = await browser.newPage();
			onTestFinished(() => page.close());
			const errors: string[] = [];
			page.on('pageerror', (error) => errors.push(error.message));
			await page.setContent(
				'<!doctype html><button>Open</button><dialog><main></main><aside></aside></dialog>',
			);
			await page.addScriptTag({ content: code });
			const visits = await page.evaluateHandle((radix) => {
				const log: string[] = [];
				document.addEventListener('focusin', ({ target }) => {
					log.push(target instanceof HTMLButtonElement ? target.innerText : 'unexpected target');
				});
				fixture.mount(radix);
				document.querySelector('button')!.focus();
				document.querySelector('dialog')!.showModal();
				return log;
			}, editor === 'Radix');
			const focused = () =>
				page.evaluate(() =>
					document.activeElement instanceof HTMLButtonElement
						? document.activeElement.innerText
						: null,
				);
			const enter = () => page.keyboard.press('Enter');
			const settle = () =>
				page.evaluate(async () => {
					// Both the close timer and a deferred frame restore must have a chance to fire.
					await new Promise((resolve) => setTimeout(resolve, 0));
					await new Promise(requestAnimationFrame);
					await new Promise(requestAnimationFrame);
				});
			expect(await focused()).toBe('Edit');
			await enter();
			await expect.poll(focused).toBe('Save');
			const save = await page.evaluateHandle(() => document.activeElement);
			await enter();
			await expect.poll(focused).toBe('Saving');
			await settle();
			if (outcome === 'cancel') {
				await page.keyboard.press('Escape');
				await expect.poll(focused).toBe('Save');
				expect(await save.evaluate((button) => document.activeElement === button)).toBe(true);
			}
			await page.evaluate(() => fixture.finishLoading());
			const expected = ['Open', 'Edit', 'Save'];
			if (outcome === 'cancel') {
				await settle();
				expect(await focused()).toBe('Save');
				await page.keyboard.press('Tab');
				expect(await focused()).toBe('Dismiss');
				expected.push('Dismiss');
			} else {
				await expect.poll(focused).toBe('Finish');
				await settle();
				expect(await focused()).toBe('Finish');
				expected.push('Finish');
			}
			expect(await visits.jsonValue()).toEqual(expected);
			await enter();
			await expect.poll(focused).toBe('Edit');
			await settle();
			expect(await focused()).toBe('Edit');
			await page.evaluate(() => document.querySelector('dialog')!.close());
			await settle();
			expect(await focused()).toBe('Open');
			expect(await visits.jsonValue()).toEqual([...expected, 'Edit', 'Open']);
			expect(errors).toEqual([]);
		},
	);
});
