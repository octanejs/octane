import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { launchBrowser } from '../../../../../test-utils/playwright-browser.js';
import { compile } from '../../../src/compiler/index.js';
import type * as Runtime from '../../../src/index.js';
import type { ClientArea } from '../../_fixtures/client-size.tsrx';
import type { Scroller } from '../../_fixtures/horizontal-overflow.tsrx';
import type { Rail } from '../../_fixtures/horizontal-scroll-edges.tsrx';
import type { Sample as FirstPost } from '../../_fixtures/first-intersection-post.tsrx';
import type { ViewportSample } from '../../_fixtures/intersection-ratio.tsrx';
import type { Deferred, EffectResize } from './effect-resize.tsrx';
import type {
	Measured,
	MeasuredSibling,
	Observed,
	Mailbox,
	SnapshotResize,
} from './measurement.tsrx';

declare global {
	interface Window {
		OctaneLayoutSnapshot: Pick<typeof Runtime, 'createRoot' | 'createElement' | 'flushSync'> & {
			Measured: typeof Measured;
			Observed: typeof Observed;
			ClientArea: typeof ClientArea;
			Scroller: typeof Scroller;
			Rail: typeof Rail;
			FirstPost: typeof FirstPost;
			ViewportSample: typeof ViewportSample;
			Deferred: typeof Deferred;
			EffectResize: typeof EffectResize;
			MeasuredSibling: typeof MeasuredSibling;
			Mailbox: typeof Mailbox;
			SnapshotResize: typeof SnapshotResize;
		};
	}
}

type Mode = 'production' | 'development';
const packageRoot = fileURLToPath(new URL('../../..', import.meta.url));
const packageRequire = createRequire(new URL('../../../package.json', import.meta.url));
const fixture = fileURLToPath(new URL('./measurement.tsrx', import.meta.url));
const effectResize = fileURLToPath(new URL('./effect-resize.tsrx', import.meta.url));
const bundles = new Map<Mode, string>();
let browser: Browser;

async function bundle(mode: Mode): Promise<string> {
	const dev = mode === 'development';
	const output = await build({
		stdin: {
			contents: `
				export { createRoot, createElement, flushSync } from 'octane';
				export { Measured, MeasuredSibling, Observed, Mailbox, SnapshotResize } from ${JSON.stringify(fixture)};
				export { ClientArea } from './tests/_fixtures/client-size.tsrx';
				export { Scroller } from './tests/_fixtures/horizontal-overflow.tsrx';
				export { Rail } from './tests/_fixtures/horizontal-scroll-edges.tsrx';
				export { Sample as FirstPost } from './tests/_fixtures/first-intersection-post.tsrx';
				export { ViewportSample } from './tests/_fixtures/intersection-ratio.tsrx';
				export { Deferred, EffectResize } from ${JSON.stringify(effectResize)};
			`,
			resolveDir: packageRoot,
			sourcefile: 'layout-snapshot.js',
		},
		bundle: true,
		write: false,
		format: 'iife',
		platform: 'browser',
		globalName: 'OctaneLayoutSnapshot',
		define: {
			'process.env.NODE_ENV': JSON.stringify(dev ? 'development' : 'production'),
			__OCTANE_PROFILE_ENABLED__: 'false',
		},
		plugins: [
			{
				name: 'octane-source',
				setup(plugin) {
					plugin.onResolve({ filter: /^octane(?:\/|$)/ }, ({ path }) => ({
						path: packageRequire.resolve(path),
					}));
					plugin.onLoad({ filter: /\.tsrx$/ }, async ({ path }) => {
						const compiled = compile(await readFile(path, 'utf8'), path, {
							mode: 'client',
							dev,
							hmr: false,
						});
						if (compiled.diagnostics.length > 0) {
							throw new Error(JSON.stringify(compiled.diagnostics, null, 2));
						}
						return { contents: compiled.code, loader: 'ts' };
					});
				},
			},
		],
	});
	return output.outputFiles[0]!.text;
}

beforeAll(async () => {
	for (const mode of ['production', 'development'] as const) bundles.set(mode, await bundle(mode));
	browser = await launchBrowser({ headless: true });
});

afterAll(async () => {
	await browser?.close();
});

async function openPage(mode: Mode, origin?: string): Promise<{ page: Page; errors: string[] }> {
	const page = await browser.newPage();
	const errors: string[] = [];
	page.on('pageerror', (error) => errors.push(`${error.name}: ${error.message}`));
	page.on('console', (message) => {
		if (message.type() === 'error' || message.type() === 'warning') errors.push(message.text());
	});
	if (origin) {
		await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '' }));
		await page.goto(origin);
	}
	await page.setContent(`<!doctype html><style>
		[data-width="140"] { width: 140px; height: 10px; }
		[data-width="260"] { width: 260px; height: 10px; }
	</style><div id="root"></div>`);
	await page.addScriptTag({ content: bundles.get(mode)! });
	return { page, errors };
}

interface Observation {
	width: number;
	output: string | null;
}

interface Result {
	mount: Observation;
	mountSettled: Observation;
	update: Observation;
	updateSettled: Observation;
	cleaned: boolean;
}

function runScenario(page: Page, component: 'Measured' | 'Deferred'): Promise<Result> {
	return page.evaluate(async (component): Promise<Result> => {
		const { createRoot, createElement } = window.OctaneLayoutSnapshot;
		const root = createRoot(document.getElementById('root')!);
		const observe = (): Observation => ({
			width: document.querySelector('[data-width]')!.getBoundingClientRect().width,
			output: document.querySelector('output')!.textContent,
		});
		const nextFrame = () =>
			new Promise<Observation>((resolve) => requestAnimationFrame(() => resolve(observe())));
		const render = async (width: number): Promise<[Observation, Observation]> => {
			// Register before the render. A publication deferred to an rAF by the
			// commit is then too late for this first rendering opportunity.
			const first = nextFrame();
			root.render(createElement(window.OctaneLayoutSnapshot[component], { width }));
			const firstObservation = await first;
			return [firstObservation, await nextFrame()];
		};
		const [mount, mountSettled] = await render(140);
		const [update, updateSettled] = await render(260);
		root.unmount();
		return {
			mount,
			mountSettled,
			update,
			updateSettled,
			cleaned: document.getElementById('root')!.childElementCount === 0,
		};
	}, component);
}

type LayoutWrite = 'effect' | 'cascade' | 'snapshot';

function runSiblingScenario(page: Page, write: LayoutWrite): Promise<Observation> {
	return page.evaluate((write) => {
		const { createRoot, createElement, flushSync, EffectResize, MeasuredSibling, SnapshotResize } =
			window.OctaneLayoutSnapshot;
		const container = document.getElementById('root')!;
		const root = createRoot(container);
		const target = { current: null };
		const snapshot = createElement(MeasuredSibling, { target });
		const writer =
			write === 'snapshot'
				? createElement(SnapshotResize, { target })
				: createElement(EffectResize, { target, immediate: write === 'effect' });
		const children = write === 'effect' ? [snapshot, writer] : [writer, snapshot];
		flushSync(() => root.render(createElement('section', null, ...children)));
		const result = {
			width: container.querySelector('[data-width]')!.getBoundingClientRect().width,
			output: container.querySelector('output')!.textContent,
		};
		root.unmount();
		return result;
	}, write);
}

describe.sequential('layout snapshots in Chromium at the next rendering opportunity', () => {
	for (const mode of ['production', 'development'] as const) {
		it(`reads physical client dimensions on commits and content-box resizes in Strong ${mode}`, async () => {
			const { page, errors } = await openPage(mode);
			try {
				await page.addStyleTag({
					content: `section > div {
						width: 100.25px; height: 40.75px; border: 4px solid;
						transform: scale(2); writing-mode: vertical-rl;
					}`,
				});
				const commits = await page.evaluate(() => {
					const { createRoot, flushSync, ClientArea } = window.OctaneLayoutSnapshot;
					const app = createRoot(document.getElementById('root')!);
					return [10, 12].map((padding) => {
						flushSync(() => app.render(ClientArea, { padding }));
						return document.querySelector('output')!.textContent;
					});
				});
				expect(commits).toEqual(['120:61', '124:65']);
				const target = page.locator('section > div');
				const reading = () => page.locator('output').textContent();
				await target.evaluate((el: HTMLElement) => {
					el.style.writingMode = 'horizontal-tb';
					el.style.width = '150px';
				});
				await expect.poll(reading).toBe('174:65');
				const withGutter = await target.evaluate((el: HTMLElement) => {
					el.style.overflowY = 'scroll';
					el.style.scrollbarGutter = 'stable';
					return `${el.clientWidth}:${el.clientHeight}`;
				});
				await expect.poll(reading).toBe(withGutter);
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});

		it(`updates edges on commit, scroll and content growth in Strong ${mode}`, async () => {
			const { page, errors } = await openPage(mode);
			try {
				const root = await page.evaluateHandle(() => {
					const { createRoot } = window.OctaneLayoutSnapshot;
					return createRoot(document.getElementById('root')!);
				});
				const render = (width: number, observeContent = false) =>
					root.evaluate(
						(app, props) => {
							const { Rail, flushSync } = window.OctaneLayoutSnapshot;
							flushSync(() => app.render(Rail, props));
							return document.querySelector('output')!.textContent;
						},
						{ width, observeContent },
					);
				expect(await render(120)).toBe('false:true');
				const viewport = page.locator('section > div');
				const edges = () => page.locator('output').textContent();
				await viewport.evaluate((el) => {
					el.scrollLeft = 20;
				});
				await expect.poll(edges).toBe('true:false');
				expect(await render(140)).toBe('true:true');
				await viewport.evaluate((el) => {
					el.scrollLeft = 40;
				});
				await expect.poll(edges).toBe('true:false');

				expect(await render(140, true)).toBe('true:false');
				await viewport.locator('div').evaluate((el: HTMLElement) => {
					el.style.width = '160px';
				});
				await expect.poll(edges).toBe('true:true');
				await viewport.evaluate((el: HTMLElement) => {
					el.style.width = '120px';
				});
				await expect.poll(edges).toBe('true:false');
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});

		it(`measures horizontal overflow at commit and follows either box in Strong ${mode}`, async () => {
			const { page, errors } = await openPage(mode);
			try {
				const initial = await page.evaluate(() => {
					const { createRoot, flushSync, Scroller } = window.OctaneLayoutSnapshot;
					flushSync(() =>
						createRoot(document.getElementById('root')!).render(Scroller, { tolerance: 1 }),
					);
					return document.querySelector('section')!.getAttribute('tabindex');
				});
				expect(initial).toBe('0');
				const viewport = page.locator('section');
				const content = viewport.locator('div');
				await content.evaluate((node: HTMLElement) => {
					node.style.width = '101px';
				});
				await expect.poll(() => viewport.getAttribute('tabindex')).toBeNull();
				await content.evaluate((node: HTMLElement) => {
					node.style.width = '102px';
				});
				await expect.poll(() => viewport.getAttribute('tabindex')).toBe('0');
				await viewport.evaluate((node: HTMLElement) => {
					node.style.width = '102px';
				});
				await expect.poll(() => viewport.getAttribute('tabindex')).toBeNull();
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});

		it(`follows logical box sizes between renders in Strong ${mode}`, async () => {
			const { page, errors } = await openPage(mode);
			try {
				await page.evaluate(() => {
					const { createRoot, Observed } = window.OctaneLayoutSnapshot;
					createRoot(document.getElementById('root')!).render(Observed, {});
					document.querySelector<HTMLElement>('section div')!.style.cssText =
						'writing-mode:vertical-rl;width:90.5px;height:50px;padding:4px;border:1px solid';
				});
				const sizes = () => page.textContent('output');
				await expect.poll(sizes).toBe('60:100.5 / 50:90.5');
				await page.locator('section div').evaluate((el) => {
					el.style.padding = '6px';
				});
				await expect.poll(sizes).toBe('64:104.5 / 50:90.5');
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});

		it(`samples viewport crossings in Strong ${mode}`, async () => {
			const { page, errors } = await openPage(mode);
			try {
				await page.evaluate(() => {
					const { createRoot, ViewportSample } = window.OctaneLayoutSnapshot;
					createRoot(document.getElementById('root')!).render(ViewportSample, {});
					document.querySelector<HTMLElement>('section div')!.style.cssText =
						'position:fixed;top:-110px;left:0;width:100px;height:100px';
				});
				const sample = () => page.textContent('output');
				await expect.poll(sample).toBe('0:false');
				for (const [top, expected] of [
					['-100px', '0:true'],
					['-50px', '0.5:true'],
					['0px', '1:true'],
					['-110px', '0:false'],
				]) {
					await page.locator('section div').evaluate((el, y) => {
						el.style.top = y;
					}, top);
					await expect.poll(sample).toBe(expected);
				}
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});

		it(`starts a POST from one initially visible host in Strong ${mode}`, async () => {
			const origin = 'https://octane.test';
			const { page, errors } = await openPage(mode, origin);
			try {
				const [post] = await Promise.all([
					page.waitForRequest(origin + '/output', { timeout: 5000 }),
					page.evaluate(() => {
						const { createRoot, FirstPost } = window.OctaneLayoutSnapshot;
						createRoot(document.getElementById('root')!).render(FirstPost, {});
						document.querySelector('article')!.style.height = '100px';
					}),
				]);
				expect(post.method()).toBe('POST');
				expect(post.postData()).toBe('text');
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});

		it(`reports alternating layout snapshots inside flushSync in ${mode}`, async () => {
			const { page, errors } = await openPage(mode);
			try {
				const result = await page.evaluate(async () => {
					const { createRoot, flushSync, Mailbox } = window.OctaneLayoutSnapshot;
					const container = document.getElementById('root')!;
					const failures: string[] = [];
					let emptyOnError = false;
					window.addEventListener('error', (event) => {
						failures.push(String(event.error));
						emptyOnError = !container.hasChildNodes();
						event.preventDefault();
					});
					const root = createRoot(container);
					flushSync(() => root.render(Mailbox, { reserve: false }));
					const synchronous = failures.length;
					root.unmount();

					const callbacks: string[] = [];
					const handled = createRoot(container, {
						onUncaughtError: (error) => callbacks.push(String(error)),
					});
					flushSync(() => handled.render(Mailbox, { reserve: false }));
					handled.unmount();

					const stable = createRoot(container);
					flushSync(() => stable.render(Mailbox, { reserve: true }));
					const height = container.firstElementChild?.firstElementChild?.clientHeight;
					stable.unmount();
					await new Promise((resolve) => setTimeout(resolve, 0));
					return { failures, synchronous, emptyOnError, callbacks, height };
				});
				expect(result.synchronous).toBe(1);
				expect(result.failures).toHaveLength(1);
				expect(result.emptyOnError).toBe(true);
				expect(result.callbacks).toEqual(result.failures);
				expect(result.failures[0]).toMatch(
					mode === 'development'
						? /useLayoutSnapshot in ScrollPane.*did not converge/
						: /Minified Octane error #1/,
				);
				expect(result.height).toBe(160);
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});

		for (const write of ['effect', 'cascade', 'snapshot'] as const) {
			it(`publishes settled sibling geometry after ${write} writes in ${mode}`, async () => {
				const { page, errors } = await openPage(mode);
				try {
					expect(await runSiblingScenario(page, write)).toEqual({ width: 260, output: '260' });
					expect(errors).toEqual([]);
				} finally {
					await page.close();
				}
			});
		}

		it(`publishes measured geometry by the first frame in Strong ${mode}`, async () => {
			const { page, errors } = await openPage(mode);
			try {
				const result = await runScenario(page, 'Measured');
				expect(result).toEqual({
					mount: { width: 140, output: '140' },
					mountSettled: { width: 140, output: '140' },
					update: { width: 260, output: '260' },
					updateSettled: { width: 260, output: '260' },
					cleaned: true,
				});
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});

		it(`detects a deliberately deferred snapshot in compatibility ${mode}`, async () => {
			const { page, errors } = await openPage(mode);
			try {
				const result = await runScenario(page, 'Deferred');
				expect(result).toEqual({
					mount: { width: 140, output: '0' },
					mountSettled: { width: 140, output: '140' },
					update: { width: 260, output: '140' },
					updateSettled: { width: 260, output: '260' },
					cleaned: true,
				});
				expect(errors).toEqual([]);
			} finally {
				await page.close();
			}
		});
	}
});
