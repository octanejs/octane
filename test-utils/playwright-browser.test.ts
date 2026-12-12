import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const playwright = vi.hoisted(() => ({
	chromium: { launch: vi.fn() },
	firefox: { launch: vi.fn() },
	webkit: { launch: vi.fn() },
	devices: {},
}));

vi.mock('playwright', () => playwright);

async function loadBrowserLauncher() {
	vi.resetModules();
	return import('./playwright-browser.js');
}

afterEach(() => {
	vi.clearAllMocks();
	vi.unstubAllEnvs();
});

function containsDirectPlaywrightBrowserAccess(source: string): boolean {
	return [
		/(?:^|\n)\s*import\s+(?!type\b)[^;]*\bfrom\s*['"]playwright['"]/,
		/\bimport\s*\(\s*['"]playwright['"]\s*\)/,
		/\brequire\s*\(\s*['"]playwright['"]\s*\)/,
		/\.\s*chromium\b/,
		/\[\s*['"]chromium['"]\s*\]/,
		/\blaunchPersistentContext\s*\(/,
	].some((pattern) => pattern.test(source));
}

describe('repository browser launcher', () => {
	it('launches Chromium unless PLAYWRIGHT_BROWSER names another engine', async () => {
		vi.stubEnv('PLAYWRIGHT_BROWSER', undefined);
		const chromium = await loadBrowserLauncher();
		await chromium.launchBrowser({ headless: true });

		vi.stubEnv('PLAYWRIGHT_BROWSER', 'webkit');
		const webkit = await loadBrowserLauncher();
		await webkit.launchBrowser({ headless: true });

		expect(chromium.browserName).toBe('chromium');
		expect(webkit.browserName).toBe('webkit');
		expect(playwright.chromium.launch).toHaveBeenCalledTimes(1);
		expect(playwright.webkit.launch).toHaveBeenCalledTimes(1);
		expect(playwright.firefox.launch).not.toHaveBeenCalled();
	});

	it('rejects an engine Playwright does not have', async () => {
		vi.stubEnv('PLAYWRIGHT_BROWSER', 'safari');

		await expect(loadBrowserLauncher()).rejects.toThrow(
			'PLAYWRIGHT_BROWSER must be chromium, firefox or webkit, not "safari".',
		);
	});

	it('reports how to install the missing engine and preserves the cause', async () => {
		vi.stubEnv('PLAYWRIGHT_BROWSER', 'firefox');
		const cause = new Error('Executable does not exist');
		playwright.firefox.launch.mockRejectedValueOnce(cause);
		const { launchBrowser } = await loadBrowserLauncher();

		const error = await launchBrowser({ headless: true }).catch((failure: unknown) => failure);

		expect(error).toBeInstanceOf(Error);
		expect(error.message).toContain("Playwright's firefox could not be launched");
		expect(error.message).toContain('pnpm exec playwright install firefox');
		expect(error.cause).toBe(cause);
	});

	it('preserves launch failures that are unrelated to browser provisioning', async () => {
		const cause = new Error('Target page, context or browser has been closed');
		playwright.chromium.launch.mockRejectedValueOnce(cause);
		const { launchBrowser } = await loadBrowserLauncher();

		await expect(launchBrowser({ headless: true })).rejects.toBe(cause);
	});
});

describe('heavy-integration browser ownership', () => {
	it.each([
		["import { chromium } from 'playwright';", true],
		["const { chromium } = await import('playwright');", true],
		["const engine = playwright['chromium'];", true],
		['await browserType.launchPersistentContext(profile);', true],
		["import type { Browser } from 'playwright';", false],
		["import { launchBrowser } from '../../../../test-utils/playwright-browser.js';", false],
	] as const)('classifies scoped Playwright access in %j', (source, forbidden) => {
		expect(containsDirectPlaywrightBrowserAccess(source)).toBe(forbidden);
	});

	it('contains no direct Playwright browser access in the selected browser directories', () => {
		const roots = [
			...[
				'octane',
				'dexie',
				'draggable',
				'syntax-highlighter',
				'textarea-autosize',
				'tiptap',
				'three',
			].map(function (packageName) {
				return resolve(import.meta.dirname, `../packages/${packageName}/tests/browser`);
			}),
			resolve(import.meta.dirname, '../playground/octane/tests/doom'),
			resolve(import.meta.dirname, '../packages/colorful/tests/browser'),
			resolve(import.meta.dirname, '../packages/popper/tests/browser'),
			resolve(import.meta.dirname, '../packages/pdf/tests/browser'),
			resolve(import.meta.dirname, '../packages/pdf/tests/feasibility'),
		];
		const browserFiles = roots.flatMap(function (root) {
			return readdirSync(root, { recursive: true, withFileTypes: true })
				.filter(function (entry) {
					return entry.isFile() && /\.(?:[cm]?js|tsx?)$/.test(entry.name);
				})
				.map(function (entry) {
					return resolve(entry.parentPath, entry.name);
				});
		});

		const offenders = browserFiles.filter(function (filePath) {
			const source = readFileSync(filePath, 'utf8');
			return containsDirectPlaywrightBrowserAccess(source);
		});

		expect(offenders).toEqual([]);
	});
});
