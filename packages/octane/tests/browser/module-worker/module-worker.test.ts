import { cpSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import {
	createServer as createHttpServer,
	type IncomingMessage,
	type ServerResponse,
} from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { Browser, BrowserContext, Page } from 'playwright';
import { build, createBuilder, createServer, preview, type Plugin } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { browserName, launchBrowser } from '../../../../../test-utils/playwright-browser.js';
import {
	nodeRequestToWebRequest,
	sendWebResponse,
} from '../../../../app-core/src/server/node-http.js';
import { createServerFunctions } from '../../../../app-core/src/server/server-functions.js';
import { octane } from '../../../src/compiler/vite.js';
import { DATA_WORKER_PATH } from '../../../src/data/worker-path.js';
import { SHARED_WORKER_HOST_PATH, WORKER_HOST_PATH } from '../../../src/worker-path.js';
import { createTempProject, type TempProject } from '../../_temp-project.js';

// `module worker` blocks through each bundler plugin, in a production build and
// on the dev server: one host worker serves a file's block whether the page
// calls it from the same file or through `?octane-worker`, the block's own
// imports, static and dynamic, load in the worker, which has no document, its
// `?server` import calls the app's server, and a hot update restarts the worker
// with the new code without reloading the page. `module sharedWorker` blocks run
// in one worker every tab of the app shares, which keeps each tab's calls its own.

const FIXTURE = fileURLToPath(new URL('.', import.meta.url));

interface App {
	url: string;
	close(): Promise<unknown>;
}

/** `base` is the path the app is served under, `/` unless given. */
interface Bundler {
	build(root: string, outDir: string, base?: string): Promise<App>;
	dev(root: string, base?: string): Promise<App>;
	/** A production build whose page loads its assets from `assets`, a URL or a path. */
	buildFor(root: string, outDir: string, assets: string): Promise<void>;
}

async function previewVite(root: string, outDir: string, base?: string): Promise<App> {
	const server = await preview({
		root,
		base,
		configFile: false,
		logLevel: 'silent',
		plugins: [serverCalls],
		build: { outDir },
		preview: { host: '127.0.0.1', port: 0 },
	});
	return { url: server.resolvedUrls!.local[0]!, close: () => server.close() };
}

const vite: Bundler = {
	async build(root, outDir, base) {
		await vite.buildFor(root, outDir, base ?? '/');
		return previewVite(root, outDir, base);
	},
	async buildFor(root, outDir, base) {
		await build({
			root,
			base,
			configFile: false,
			logLevel: 'silent',
			plugins: [octane({ hmr: false })],
			build: { outDir, minify: false },
		});
	},
	async dev(root, base) {
		const server = await createServer({
			root,
			base,
			configFile: false,
			logLevel: 'silent',
			plugins: [octane(), serverCalls],
			server: { host: '127.0.0.1', port: 0 },
		});
		await server.listen();
		return { url: server.resolvedUrls!.local[0]!, close: () => server.close() };
	},
};

/**
 * A Vite build whose one plugin instance (`builder.sharedPlugins`) builds
 * another environment, with no blocks, start to finish while the served
 * environment waits `before` or `after` that plugin writes its bundle.
 */
async function buildSharingPlugin(root: string, outDir: string, wait: 'before' | 'after') {
	let paused!: () => void;
	let resume!: () => void;
	const waiting = new Promise<void>((resolve) => (paused = resolve));
	const resumed = new Promise<void>((resolve) => (resume = resolve));
	async function handler(this: { environment: { name: string } }) {
		if (this.environment.name !== 'client') return;
		paused();
		await resumed;
	}
	const builder = await createBuilder({
		root,
		configFile: false,
		logLevel: 'silent',
		plugins: [
			octane({ hmr: false }),
			wait === 'before'
				? { name: 'wait', generateBundle: { order: 'pre', handler } }
				: // Before only Vite's own hook, which resolves the bundle's preloads.
					{ name: 'wait', enforce: 'post', generateBundle: handler },
		],
		environments: {
			client: { build: { outDir, minify: false } },
			other: {
				consumer: 'client',
				build: {
					outDir: `${outDir}-other`,
					minify: false,
					rollupOptions: { input: join(root, 'label.ts') },
				},
			},
		},
		builder: {
			sharedPlugins: true,
			async buildApp(builder) {
				const served = builder.build(builder.environments.client!);
				await waiting;
				await builder.build(builder.environments.other!);
				resume();
				await served;
			},
		},
	});
	await builder.buildApp();
	return previewVite(root, outDir);
}

// Rsbuild drives the Rspack plugin, and is a dependency of its own plugin's package.
const RSBUILD_PLUGIN = '../../../../rsbuild-plugin-octane';
const rsbuildPackage = createRequire(new URL(`${RSBUILD_PLUGIN}/package.json`, import.meta.url));
async function createRsbuild(
	root: string,
	hmr: boolean,
	outDir = 'dist',
	headers = {},
	base = '/',
	assetPrefix?: string,
) {
	const { createRsbuild } = (await import(
		pathToFileURL(rsbuildPackage.resolve('@rsbuild/core')).href
	)) as typeof import('../../../../rsbuild-plugin-octane/node_modules/@rsbuild/core');
	const { pluginOctane } = (await import(
		`${RSBUILD_PLUGIN}/src/index.js`
	)) as typeof import('../../../../rsbuild-plugin-octane/types/index.js');
	return createRsbuild({
		cwd: root,
		rsbuildConfig: {
			// Vitest's NODE_ENV would otherwise turn hot updates into reloads.
			mode: hmr ? 'development' : 'production',
			logLevel: 'silent',
			plugins: [pluginOctane(hmr ? {} : { hmr: false })],
			source: { entry: { index: './main.ts' } },
			output: { distPath: { root: outDir }, minify: false, assetPrefix },
			dev: { lazyCompilation: false },
			server: {
				host: '127.0.0.1',
				headers,
				base,
				setup: ({ server }) => void server.middlewares.use(answerServerCalls),
			},
		},
	});
}
const rsbuild: Bundler = {
	async build(root, outDir, base = '/') {
		const instance = await createRsbuild(root, false, outDir, {}, base);
		await instance.build();
		const { port, server } = await instance.preview({ getPortSilently: true });
		return { url: `http://127.0.0.1:${port}${base}`, close: () => server.close() };
	},
	async dev(root, base = '/') {
		const instance = await createRsbuild(root, true, 'dist', {}, base);
		const { port, server } = await instance.startDevServer({ getPortSilently: true });
		return { url: `http://127.0.0.1:${port}${base}`, close: () => server.close() };
	},
	async buildFor(root, outDir, assets) {
		await (await createRsbuild(root, false, outDir, {}, '/', assets)).build();
	},
};

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript' };

/**
 * Serves an app on an origin of its own: it answers the app's server calls, and
 * each other request with the file `file(path)` names, listing the paths asked
 * for.
 */
async function serveFiles(file: (path: string) => string, headers = {}) {
	const requests: string[] = [];
	const server = createHttpServer(
		(request, response) =>
			void answerServerCalls(request, response, () => {
				const path = new URL(request.url!, 'http://localhost').pathname;
				requests.push(path);
				const name = file(path);
				if (!existsSync(name) || !statSync(name).isFile())
					return void response.writeHead(404).end();
				const type = TYPES[extname(name)] ?? 'application/octet-stream';
				response.writeHead(200, { ...headers, 'Content-Type': type }).end(readFileSync(name));
			}),
	);
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return {
		origin: `http://127.0.0.1:${port}`,
		requests,
		close: () =>
			new Promise((resolve) => {
				server.close(resolve);
				// Browsers also open connections they never use. close() would wait for those.
				server.closeAllConnections();
			}),
	};
}

const BUNDLERS: Array<[string, Bundler]> = [
	['vite', vite],
	['rsbuild', rsbuild],
];

let project: TempProject;
/** The app's server: it answers the calls the worker's `?server` import makes. */
let answerServerCalls: (
	req: IncomingMessage,
	res: ServerResponse,
	next: () => void,
) => Promise<void>;
const serverCalls: Plugin = {
	name: 'server-calls',
	configureServer: (server) => void server.middlewares.use(answerServerCalls),
	configurePreviewServer: (server) => void server.middlewares.use(answerServerCalls),
};

beforeAll(async () => {
	// The project sits in the workspace so `octane` resolves, and in a copy so
	// the hot-reload edits never touch the fixture.
	project = createTempProject('octane-module-worker', { insideWorkspace: true });
	cpSync(FIXTURE, project.root, {
		recursive: true,
		filter: (source) => !source.endsWith('.test.ts'),
	});
	// Every app's server answers from one server build of `greeting.tsrx`, as a
	// custom server does: a call names its function by the file's path.
	const outDir = join(project.root, 'dist-server');
	await build({
		root: project.root,
		configFile: false,
		logLevel: 'silent',
		plugins: [octane({ hmr: false })],
		build: { ssr: 'greeting.tsrx', outDir },
	});
	const functions = createServerFunctions({
		modules: { '/greeting.tsrx': await import(pathToFileURL(join(outDir, 'greeting.js')).href) },
	});
	answerServerCalls = async (req, res, next) => {
		const response = functions.handle(nodeRequestToWebRequest(req, res));
		if (response === null) return next();
		await sendWebResponse(res, await response);
	};
});

afterAll(() => project?.dispose());

const pages: Page[] = [];
const contexts: BrowserContext[] = [];

/** Open the app, recording the workers it starts and any error. */
async function open(browser: Browser, url: string) {
	const page = await browser.newPage();
	pages.push(page);
	const workers: string[] = [];
	const errors: string[] = [];
	// Firefox gives the worker's URL as the page passed it.
	page.on('worker', (worker) => workers.push(new URL(worker.url(), url).pathname));
	page.on('pageerror', (error) => errors.push(error.message));
	await page.goto(url);
	await page.waitForFunction(() => window.__moduleWorker?.version !== undefined);
	return { page, workers, errors };
}

/**
 * Close the app's pages before its server: a dev page left open keeps
 * reconnecting, and a later test's server can take the same port.
 */
async function close(app: App) {
	try {
		await Promise.all(pages.splice(0).map((page) => page.close()));
		await Promise.all(contexts.splice(0).map((context) => context.close()));
	} finally {
		await app.close();
	}
}

/** Where a build serves the worker under `base`: by a name its content hashes. */
const builtHost = (base = '/') =>
	expect.stringMatching(new RegExp(`^${base}_octane/worker-[\\w-]{8}\\.js$`));

/** Run an app's blocks, which one worker, at `host`, serves. */
async function expectBlocks(browser: Browser, app: App, host: unknown) {
	try {
		const { page, workers, errors } = await open(browser, app.url);
		expect(await callAll(page)).toEqual(FIRST_CALLS);
		expect(workers).toEqual([host]);
		expect(errors).toEqual([]);
	} finally {
		await close(app);
	}
}

/** Call every export once, in order, so the block's call count is known. */
function callAll(page: Page) {
	return page.evaluate(async () => {
		const api = window.__moduleWorker;
		const buffer = new Uint8Array([1, 2]).buffer;
		const filled = await api.fill(buffer);
		return {
			remote: await api.total([1, 2, 3]),
			local: await api.localTotal([4]),
			lazy: await api.lazy(),
			filled: [...new Uint8Array(filled)],
			// Unmarked, the argument was copied rather than moved.
			kept: buffer.byteLength,
			// The worker's first server calls load the response reader themselves.
			greeting: await api.greeting('worker'),
			version: await api.version(),
		};
	});
}

const FIRST_CALLS = {
	remote: 'sum 6 after 1',
	// One block instance answers both import paths, so its state is shared.
	local: 'sum 4 after 2',
	lazy: '[undefined [deeper]]',
	filled: [7, 7],
	kept: 2,
	greeting: 'hello worker over POST from undefined',
	version: 'first',
};

/** Where a build serves the shared worker under `base`: by a name its content hashes. */
const builtSharedHost = (base = '/') =>
	expect.stringMatching(new RegExp(`^${base}_octane/shared-worker-[\\w-]{8}\\.js$`));

declare global {
	interface Window {
		held?: Promise<string>;
		abortHeld?: () => void;
	}
}

/** Opens tabs of the app at `url` in one browser profile, whose tabs share workers. */
async function openTabs(url: string) {
	const context = await browser.newContext();
	contexts.push(context);
	return async () => {
		const page = await context.newPage();
		await page.goto(url);
		await page.waitForFunction(() => window.__moduleWorker?.next !== undefined);
		return page;
	};
}

const next = (page: Page) => page.evaluate(() => window.__moduleWorker.next());
/** `next`, or the message it rejects with. */
const settle = (page: Page) =>
	page.evaluate(() => window.__moduleWorker.next().catch((error: Error) => error.message));
const STOPPED = 'Worker function `next` did not return: the shared worker stopped.';
const seen = (page: Page) => page.evaluate(() => window.__moduleWorker.seen());
/** Starts a call the worker holds in `page`'s tab, which `abortHeld` there aborts. */
const hold = (page: Page, key: string) =>
	page.evaluate((key) => {
		const controller = new AbortController();
		window.abortHeld = () => controller.abort();
		window.held = window.__moduleWorker
			.hold(key, { signal: controller.signal })
			.catch((error: Error) => `${error.name}: ${error.message}`);
	}, key);
const held = (page: Page) => page.evaluate(() => window.held);

let browser: Browser;
beforeAll(async () => {
	browser = await launchBrowser({ headless: true });
});
afterAll(() => browser?.close());

describe.each(BUNDLERS)('%s', (bundlerName, bundler) => {
	it('runs a production build’s blocks in one worker', async () => {
		const outDir = join(project.root, `dist-${bundlerName}`);
		await expectBlocks(browser, await bundler.build(project.root, outDir), builtHost());
	});

	it('starts the worker under the path the app is served from', async () => {
		const base = '/app/';
		const outDir = join(project.root, `dist-${bundlerName}-base`);
		await expectBlocks(browser, await bundler.build(project.root, outDir, base), builtHost(base));
		// The dev server keeps one path.
		await expectBlocks(
			browser,
			await bundler.dev(project.root, base),
			base + WORKER_HOST_PATH.slice(1),
		);
	});

	it('shares one worker between the app’s tabs, which keep their calls their own', async () => {
		const base = '/app/';
		const outDir = join(project.root, `dist-${bundlerName}-shared`);
		const app = await bundler.build(project.root, outDir, base);
		try {
			const tab = await openTabs(app.url);
			const [a, b] = [await tab(), await tab()];
			expect(await a.evaluate(() => window.__moduleWorker.where())).toEqual({
				path: builtSharedHost(base),
				shared: true,
			});
			const counts = [];
			for (const page of [a, b, a, b, a]) counts.push(await next(page));
			expect(counts).toEqual([1, 2, 3, 4, 5]);

			// Two new tabs' first calls have one id, and each tab's abort and reply
			// reach only its own call.
			const [c, d] = [await tab(), await tab()];
			await hold(c, 'c');
			await hold(d, 'd');
			await expect.poll(() => seen(a)).toEqual({ held: ['c', 'd'], aborted: [] });
			await c.evaluate(() => window.abortHeld!());
			await expect.poll(() => seen(a)).toEqual({ held: ['c', 'd'], aborted: ['c'] });
			await a.evaluate(() => window.__moduleWorker.release('d', 'kept'));
			expect(await held(d)).toBe('kept');
			expect(await held(c)).toMatch(/^AbortError: /);

			// The newest tab closes, and the others keep the worker.
			await d.close();
			expect(await next(b)).toBe(6);
			// A reopened tab joins it.
			const e = await tab();
			expect(await next(e)).toBe(7);

			// A new scope moves the tab to another worker, and a reply from the old
			// one to a call it started there never reaches it.
			await hold(b, 'b');
			await expect.poll(async () => (await seen(c)).held).toContain('b');
			await b.evaluate(() => window.__moduleWorker.scope('alice'));
			expect(await held(b)).toBe(
				'Error: Worker function `hold` did not return: the shared worker scope changed.',
			);
			expect(await next(b)).toBe(1);
			await c.evaluate(() => window.__moduleWorker.release('b', 'late'));
			expect(await next(b)).toBe(2);
			expect(await next(c)).toBe(8);

			// The tab that started the worker closes, then another.
			await a.close();
			await e.close();
			if (browserName === 'webkit') {
				// WebKit stops the worker once the tab that runs it has gone: at once
				// on macOS, and on Linux at times when another tab leaves after it
				// (#3599), so calls go on for a second. It may start the worker again
				// in the other closing tab, so each of the two can stop it once. Each
				// call reaches the worker, or rejects as one the stopped worker never
				// answered, and is never sent again. A later call starts afresh.
				const until = Date.now() + 1000;
				let count = 8;
				let stops = 0;
				while (count === 0 || Date.now() < until) {
					const result = await settle(c);
					if (result === STOPPED) {
						expect(++stops).toBeLessThanOrEqual(2);
						count = 0;
					} else {
						expect([count + 1, 1]).toContain(result);
						count = result as number;
					}
					await c.waitForTimeout(50);
				}
				return;
			}
			// The others keep it, and a reopened tab joins it.
			const f = await tab();
			expect([await next(c), await next(f)]).toEqual([9, 10]);
		} finally {
			await close(app);
		}
	});

	it('shares the dev server’s worker between tabs, under the path the app is served from', async () => {
		const base = '/app/';
		const app = await bundler.dev(project.root, base);
		try {
			const tab = await openTabs(app.url);
			const [a, b] = [await tab(), await tab()];
			expect(await a.evaluate(() => window.__moduleWorker.where())).toEqual({
				path: base + SHARED_WORKER_HOST_PATH.slice(1),
				shared: true,
			});
			expect([await next(a), await next(b), await next(a)]).toEqual([1, 2, 3]);
		} finally {
			await close(app);
		}
	});

	it('starts the worker when the app’s assets are served from another origin', async () => {
		const outDir = join(project.root, `dist-${bundlerName}-cdn`);
		// A CDN, which sends the CORS header a module from another origin needs.
		const assets = await serveFiles((path) => join(outDir, path), {
			'Access-Control-Allow-Origin': '*',
		});
		const site = await serveFiles(() => join(outDir, 'index.html'));
		try {
			await bundler.buildFor(project.root, outDir, `${assets.origin}/`);
			const { page, workers, errors } = await open(browser, `${site.origin}/`);
			expect(await callAll(page)).toEqual(FIRST_CALLS);
			expect(workers).toHaveLength(1);
			expect(assets.requests).toContainEqual(builtHost());
			// Firefox also asks the page's origin for its icon.
			expect(site.requests.filter((path) => path !== '/favicon.ico')).toEqual(['/']);
			expect(errors).toEqual([]);

			// A page on the assets' own origin starts the host from its own URL.
			const local = await open(browser, `${assets.origin}/index.html`);
			expect(await callAll(local.page)).toEqual(FIRST_CALLS);
			expect(local.workers).toEqual([builtHost()]);
			expect(local.errors).toEqual([]);
		} finally {
			await Promise.all([assets.close(), site.close()]);
		}
	});

	it('restarts the worker with new code on a hot update, keeping the page', async () => {
		const edit = (file: string, from: string, to: string) => {
			const path = join(project.root, file);
			writeFileSync(path, readFileSync(path, 'utf8').replace(from, to));
		};
		const app = await bundler.dev(project.root);
		try {
			const { page, workers, errors } = await open(browser, app.url);
			expect(await callAll(page)).toEqual(FIRST_CALLS);
			await page.evaluate(() => Object.assign(window, { kept: true }));

			// A call in flight when the worker restarts rejects, and the poll calls
			// again. The page handles it, since Firefox reports a rejection that
			// `evaluate` returns as a page error.
			// The block's own file.
			edit('stats.tsrx', "return 'first'", "return 'second'");
			await expect
				.poll(() => page.evaluate(() => window.__moduleWorker.version().catch(String)))
				.toBe('second');
			// A new worker, so the block's state starts again.
			expect(await page.evaluate(() => window.__moduleWorker.total([1]))).toBe('sum 1 after 1');

			// A module only the worker imports.
			edit('shared.ts', '`sum ', '`total ');
			await expect
				.poll(() => page.evaluate(() => window.__moduleWorker.total([2]).catch(String)))
				.toMatch(/^total 2 after /);

			// A module the page imports too: both sides take the new code.
			edit('label.ts', '`[${text}]`', '`<${text}>`');
			await expect
				.poll(() => page.evaluate(() => window.__moduleWorker.lazy().catch(String)))
				.toBe('<undefined <deeper>>');
			await expect.poll(() => page.locator('p').first().textContent()).toBe('<stats>');

			// A shared block's file: its worker restarts with the new code too.
			expect(await next(page)).toBe(1);
			edit('tally.tsrx', 'return ++count;', 'return 100 + ++count;');
			await expect
				.poll(() => page.evaluate(() => window.__moduleWorker.next().catch(String)))
				.toBe(101);

			expect(await page.evaluate(() => 'kept' in window)).toBe(true);
			expect(workers.length).toBeGreaterThanOrEqual(4);
			expect(new Set(workers)).toEqual(new Set([WORKER_HOST_PATH]));
			expect(errors).toEqual([]);
		} finally {
			edit('stats.tsrx', "return 'second'", "return 'first'");
			edit('shared.ts', '`total ', '`sum ');
			edit('label.ts', '`<${text}>`', '`[${text}]`');
			edit('tally.tsrx', 'return 100 + ++count;', 'return ++count;');
			await close(app);
		}
	});
});

it.each(['Vite dev', 'Vite preview', 'Rsbuild dev'] as const)(
	'serves a cross-origin isolated page’s worker on the %s server',
	async (server) => {
		const root = project.root;
		const plugins = [octane({ hmr: false, crossOriginIsolation: true }), serverCalls];
		let app: App;
		if (server === 'Rsbuild dev') {
			// Rsbuild apps set the headers themselves.
			const instance = await createRsbuild(root, true, 'dist', {
				'Cross-Origin-Opener-Policy': 'same-origin',
				'Cross-Origin-Embedder-Policy': 'require-corp',
			});
			const started = await instance.startDevServer({ getPortSilently: true });
			app = { url: `http://127.0.0.1:${started.port}/`, close: () => started.server.close() };
		} else if (server === 'Vite dev') {
			const dev = await createServer({
				root,
				configFile: false,
				logLevel: 'silent',
				plugins,
				server: { host: '127.0.0.1', port: 0 },
			});
			await dev.listen();
			app = { url: dev.resolvedUrls!.local[0]!, close: () => dev.close() };
		} else {
			const outDir = join(root, 'dist-isolated');
			await build({ root, configFile: false, logLevel: 'silent', plugins, build: { outDir } });
			const served = await preview({
				root,
				configFile: false,
				logLevel: 'silent',
				plugins,
				build: { outDir },
				preview: { host: '127.0.0.1', port: 0 },
			});
			app = { url: served.resolvedUrls!.local[0]!, close: () => served.close() };
		}
		try {
			const { page, workers, errors } = await open(browser, app.url);
			expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
			// The worker loads under the page's embedder policy.
			expect(await callAll(page)).toEqual(FIRST_CALLS);
			expect(workers).toEqual([server === 'Vite preview' ? builtHost() : WORKER_HOST_PATH]);
			expect(errors).toEqual([]);
		} finally {
			await close(app);
		}
	},
);

it.each(['before', 'after'] as const)(
	'runs the blocks of a Vite build whose plugin builds another environment %s it writes the bundle',
	async (wait) => {
		const outDir = join(project.root, `dist-vite-shared-${wait}`);
		await expectBlocks(browser, await buildSharingPlugin(project.root, outDir, wait), builtHost());
	},
);

/** The app's `module sharedWorker` blocks, which the data worker serves too. */
const servedFromDataWorker = {
	dataWorker: 'data-worker.ts',
	sharedWorkerHost: 'dataWorker',
} as const;
const where = (page: Page) => page.evaluate(() => window.__moduleWorker.where());
/** `tally.tsrx` with its count from 100, as a later deploy, or an edit, has it. */
function editTally(edited: boolean) {
	const path = join(project.root, 'tally.tsrx');
	const [count, from100] = ['return ++count;', 'return 100 + ++count;'] as const;
	const source = readFileSync(path, 'utf8');
	writeFileSync(path, edited ? source.replace(count, from100) : source.replace(from100, count));
}

it('serves a Vite build’s shared calls from its data worker, and a later deploy’s from their own', async () => {
	const outDir = join(project.root, 'dist-vite-data-worker');
	const deploy = () =>
		build({
			root: project.root,
			configFile: false,
			logLevel: 'silent',
			plugins: [octane({ hmr: false, ...servedFromDataWorker })],
			build: { outDir, minify: false },
		});
	await deploy();
	// Each request reads the file the latest deploy wrote.
	const app = await serveFiles((path) => join(outDir, path === '/' ? 'index.html' : path));
	try {
		const tab = await openTabs(`${app.origin}/`);
		const [a, b] = [await tab(), await tab()];
		expect(await where(a)).toEqual({ path: DATA_WORKER_PATH, shared: true });
		const counts = [];
		for (const page of [a, b, a, b, a]) counts.push(await next(page));
		expect(counts).toEqual([1, 2, 3, 4, 5]);

		// A new deploy's tab finds the data worker the old one's tabs started,
		// which runs the old blocks, so the new build's own host runs its calls.
		editTally(true);
		await deploy();
		const c = await tab();
		expect(await where(c)).toEqual({ path: builtSharedHost(), shared: true });
		expect(await next(c)).toBe(101);
		expect(await next(a)).toBe(6);
	} finally {
		editTally(false);
		await Promise.all(contexts.splice(0).map((context) => context.close()));
		await app.close();
	}
});

it('serves the Vite dev server’s shared calls from its data worker until a block’s code changes', async () => {
	const server = await createServer({
		root: project.root,
		configFile: false,
		logLevel: 'silent',
		plugins: [octane(servedFromDataWorker), serverCalls],
		server: { host: '127.0.0.1', port: 0 },
	});
	await server.listen();
	const app = { url: server.resolvedUrls!.local[0]!, close: () => server.close() };
	try {
		const tab = await openTabs(app.url);
		const [a, b] = [await tab(), await tab()];
		expect(await where(a)).toEqual({ path: DATA_WORKER_PATH, shared: true });
		expect([await next(a), await next(b)]).toEqual([1, 2]);

		// The data worker keeps the code it loaded, so the tabs take their calls
		// to the shared host, which runs the new code.
		editTally(true);
		await expect.poll(() => a.evaluate(() => window.__moduleWorker.next().catch(String))).toBe(101);
		expect(await where(a)).toEqual({ path: SHARED_WORKER_HOST_PATH, shared: true });
		await expect.poll(() => b.evaluate(() => window.__moduleWorker.next().catch(String))).toBe(102);
	} finally {
		editTally(false);
		await close(app);
	}
});
