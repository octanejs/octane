import { createServer as createNetServer } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile as compileToReact } from '@tsrx/react';
import { transformSync } from 'esbuild';
import { createServer, type Plugin, type ViteDevServer } from 'vite';
import { expect } from 'vitest';
import { octane } from '../../../octane/src/compiler/vite.js';

type Browser = import('playwright').Browser;
type Page = import('playwright').Page;
export type Framework = 'octane' | 'react';

declare global {
	interface Window {
		__nextFrame: () => Promise<void>;
		__rendered?: string;
		__scrolled?: Promise<void>;
	}
}

const FRAME_MS = 16;

const testRoot = dirname(fileURLToPath(import.meta.url));
const harnessRoot = resolve(testRoot, 'harness');
const bindingSource = resolve(testRoot, '../../src/react.ts');
const octaneSource = resolve(testRoot, '../../../octane/src/index.ts');

function freePort(): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const server = createNetServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address() as import('node:net').AddressInfo;
			server.close(() => resolvePort(port));
		});
	});
}

// The React page runs the same `.tsrx` scenarios through @tsrx/react, so both lists
// render one authored fixture; only the list implementation and renderer differ.
function tsrxReact(): Plugin {
	return {
		name: 'legendapp-list-tsrx-react',
		enforce: 'pre',
		transform(code, id) {
			if (!id.endsWith('.tsrx')) return;
			const compiled = compileToReact(code, id);
			if (compiled.errors?.length) {
				throw new Error(`@tsrx/react failed for ${id}: ${JSON.stringify(compiled.errors)}`);
			}
			const output = transformSync(compiled.code, {
				format: 'esm',
				jsx: 'automatic',
				jsxImportSource: 'react',
				loader: 'tsx',
				sourcefile: id,
				target: 'es2022',
			}).code.replace(/from\s+["']octane["']/g, 'from "react"');
			return { code: output, map: null };
		},
	};
}

async function serve(framework: Framework): Promise<{ origin: string; server: ViteDevServer }> {
	const port = await freePort();
	const mount = resolve(harnessRoot, `mount-${framework}.ts`);
	const server = await createServer({
		root: harnessRoot,
		configFile: false,
		logLevel: 'error',
		cacheDir: resolve(testRoot, `../../node_modules/.vite-browser-${framework}`),
		server: { host: '127.0.0.1', port, strictPort: true },
		plugins: framework === 'octane' ? [octane()] : [tsrxReact()],
		optimizeDeps:
			framework === 'react'
				? {
						entries: [],
						include: [
							'react',
							'react/jsx-runtime',
							'react-dom/client',
							'@legendapp/list/react',
							'@tsrx/react/runtime/iterable',
						],
					}
				: { entries: [] },
		resolve: {
			dedupe: ['react', 'react-dom', 'octane'],
			alias: [
				{ find: /^legend-harness-mount$/, replacement: mount },
				{
					find: /^legend-list-under-test$/,
					replacement: framework === 'octane' ? bindingSource : '@legendapp/list/react',
				},
				...(framework === 'octane' ? [{ find: /^octane$/, replacement: octaneSource }] : []),
			],
		},
	});
	await server.listen();
	return { origin: `http://127.0.0.1:${port}`, server };
}

export interface Lane {
	framework: Framework;
	page: Page;
	errors: string[];
}

export class Differential {
	private browser!: Browser;
	private servers: { origin: string; server: ViteDevServer }[] = [];
	private open: Lane[] = [];

	async start() {
		const { chromium } = await import('playwright');
		this.browser = await chromium.launch({ headless: true });
		this.servers = await Promise.all([serve('octane'), serve('react')]);
	}

	async stop() {
		await this.browser?.close().catch(() => {});
		await Promise.all(this.servers.map(({ server }) => server.close().catch(() => {})));
	}

	/** Opens the scenario on both pages and waits for each list to settle. */
	async mount(scenario: string, query = ''): Promise<Lane[]> {
		const lanes = await Promise.all(
			(['octane', 'react'] as const).map(async (framework, index) => {
				const context = await this.browser.newContext({ viewport: { width: 800, height: 700 } });
				const page = await context.newPage();
				const errors: string[] = [];
				page.on('pageerror', (error) => errors.push(error.message));
				page.on('console', (message) => {
					if (message.type() === 'error') errors.push(message.text());
				});
				await stopClock(page);
				await page.goto(`${this.servers[index].origin}/?scenario=${scenario}${query}`);
				await page.waitForFunction(() => window.__ready && window.__legend.ref.current !== null);
				return { framework, page, errors };
			}),
		);
		this.open = lanes;
		await this.settle();
		return lanes;
	}

	async close() {
		await Promise.all(this.open.map(({ page }) => page.context().close()));
		this.open = [];
	}

	/**
	 * Advances both clocks together, one frame at a time, until 24 frames in a row (about
	 * 400ms, past the 300ms MVCP anchor lock and the 200ms scroll-end fallback) leave both
	 * lists unchanged. `wait` is the least time to advance before counting them.
	 */
	private async settle(wait = 0) {
		const views = async () =>
			(await Promise.all(this.open.map(({ page }) => rendered(page)))).join();
		let previous = await views();
		let stable = 0;
		for (let index = -Math.ceil(wait / FRAME_MS); index < 600 && stable < 24; index++) {
			await Promise.all(this.open.map(({ page }) => page.clock.runFor(FRAME_MS)));
			const next = await views();
			stable = index >= 0 && next === previous ? stable + 1 : 0;
			previous = next;
		}
		// The promise of the scroll method a step called settles on the list's own timers.
		await Promise.all(this.open.map(({ page }) => page.evaluate(() => window.__scrolled)));
	}

	/**
	 * Runs one step on both pages, then requires identical settled observations.
	 * `order` also compares DOM order, which is only defined once the debounced
	 * reorder has run; `unorderedLog` compares the log as a multiset where sibling
	 * row effects run in DOM order on Octane and slot order on React.
	 */
	async step(
		name: string,
		action: (page: Page) => Promise<unknown>,
		{ wait = 0, order = false, unorderedLog = false, expectedErrors = 0 } = {},
	) {
		for (const { page } of this.open) await action(page);
		await this.settle(wait);
		const [octaneLane, reactLane] = this.open;
		const [octaneView, reactView] = (
			await Promise.all(this.open.map(({ page }) => observe(page)))
		).map((view) => normalize(view, { order, unorderedLog }));
		expect(octaneLane.errors, `${name}: Octane page errors`).toHaveLength(expectedErrors);
		expect(reactLane.errors, `${name}: React page errors`).toHaveLength(expectedErrors);
		expect(octaneView, name).toEqual(reactView);
		return octaneView as Observation;
	}
}

export type Observation = Record<string, any>;

function normalize(
	view: Observation,
	{ order, unorderedLog }: { order: boolean; unorderedLog: boolean },
) {
	const { domOrder, log, ...rest } = view;
	return {
		...rest,
		...(order ? { domOrder } : {}),
		log: unorderedLog ? [...log].map((entry) => JSON.stringify(entry)).sort() : log,
	};
}

function observe(page: Page) {
	return page.evaluate(() => window.__snapshot());
}

// The list renders further ahead the faster it scrolls, and only rendered rows are ever
// measured. Speed is distance over elapsed time, so on real clocks a few dropped frames on
// one page leave it with different measured rows for good. Both pages therefore start on a
// stopped clock, which only settle() moves.
async function stopClock(page: Page) {
	const context = page.context();
	await context.addInitScript(() => {
		const requestFrame = window.requestAnimationFrame.bind(window);
		// A frame the browser really rendered, then the effects both renderers post through
		// MessageChannel.
		window.__nextFrame = () =>
			new Promise((done) => {
				const { port1, port2 } = new MessageChannel();
				port1.onmessage = () => done();
				requestFrame(() => port2.postMessage(null));
			});
	});
	// The clock starts at the epoch and cannot be paused in its past, however slow the page.
	await page.clock.pauseAt('2026-01-01');
	// A page applies the pause when it first reads its clock, which runs until then.
	await context.addInitScript(() => void Date.now());
}

// Scroll and resize events still arrive with real frames, so the clock may only move again
// once the page is quiet. After a change that takes two unchanged frames: a layout that
// moves the scroll position sends its scroll event in the next frame.
function rendered(page: Page) {
	return page.evaluate(async () => {
		let next = JSON.stringify(window.__snapshot());
		let quiet = next === window.__rendered ? 1 : 0;
		while (quiet < 2) {
			const previous = next;
			await window.__nextFrame();
			next = JSON.stringify(window.__snapshot());
			quiet = next === previous ? quiet + 1 : 0;
		}
		return (window.__rendered = next);
	});
}

export function scrollTo(offset: number, axis: 'top' | 'left' = 'top') {
	return (page: Page) =>
		page.evaluate(
			([value, side]) => {
				const node = window.__legend.ref.current.getScrollableNode() as HTMLElement;
				if (side === 'top') node.scrollTop = value as number;
				else node.scrollLeft = value as number;
			},
			[offset, axis] as const,
		);
}

export function callRef(method: string, ...args: unknown[]) {
	return (page: Page) =>
		page.evaluate(
			([name, values]) => {
				window.__scrolled = window.__legend.ref.current[name as string](...(values as unknown[]));
			},
			[method, args] as const,
		);
}

export function act(action: string, ...args: unknown[]) {
	return (page: Page) =>
		page.evaluate(
			([name, values]) => window.__legend.actions[name as string](...(values as unknown[])),
			[action, args] as const,
		);
}
