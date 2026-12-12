import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from 'vite';
import { octane } from 'octane/compiler/vite';
import { chromium } from 'playwright';
import { injectAgent, openApp } from '../../src/agent.js';

const root = fileURLToPath(new URL('./fixture/', import.meta.url));
let server;
let url;
let chromiumMissing = null;

beforeAll(async () => {
	try {
		await (await chromium.launch()).close();
	} catch (error) {
		chromiumMissing = String(error.message).split('\n')[0];
		console.warn(`agent driver e2e skipped: ${chromiumMissing}`);
		return;
	}
	server = await createServer({
		root,
		configFile: false,
		logLevel: 'silent',
		plugins: [octane({ profile: true })],
		server: { port: 0, strictPort: false },
	});
	await server.listen();
	url = server.resolvedUrls.local[0];
}, 60_000);

afterAll(async () => {
	await server?.close();
});

describe('injectAgent', () => {
	it('puts the agent module first in the head, ahead of the app', () => {
		const html = injectAgent(
			'<html><head><title>x</title><script type="module" src="/main.js"></script></head></html>',
		);
		expect(html.indexOf('/@id/octane/agent')).toBeLessThan(html.indexOf('/main.js'));
		expect(html.indexOf('/@id/octane/agent')).toBeGreaterThan(html.indexOf('<head>'));
	});

	it('serves the agent module under the base Vite gave its own client', () => {
		const html = injectAgent(
			'<html><head><script type="module" src="/app/@vite/client"></script></head></html>',
		);
		expect(html).toContain('src="/app/@id/octane/agent"');
	});
});

describe('the agent driver', () => {
	it('drives an app whose time moves only when the agent says so', async (context) => {
		if (chromiumMissing) context.skip();
		const app = await openApp({ url });
		try {
			const initialTree = await app.tree();
			expect(initialTree).toContain('button "Add one"');
			expect(initialTree).toContain('count 0');
			expect(initialTree).toContain('sources:');
			expect(initialTree).toContain('main.tsrx:');
			// The sources follow the ARIA tree as a YAML document of their own, one
			// quoted entry per element, so a name like "Note: #1" stays one string.
			const [aria, sourcesDocument] = initialTree.split('\n---\n');
			expect(aria).toBe(await app.tree({ sources: false }));
			const [heading, ...sourceLines] = sourcesDocument.split('\n');
			expect(heading).toBe('sources:');
			const sourceEntries = sourceLines.map((line) => JSON.parse(line.replace(/^ {2}- /, '')));
			expect(sourceEntries).toContainEqual(
				expect.stringMatching(/^<p> \[data-testid="note"\] "Note: #1" -> .*main\.tsrx:\d+ in App /),
			);

			const sources = await app.sources();
			expect(
				sources.some((entry) => entry.testId === 'add' && entry.file.endsWith('main.tsrx')),
			).toBe(true);

			// Baseline perf after initial mount.
			const initialPerf = await app.perf();
			expect(initialPerf.totalRenders).toBeGreaterThan(0);
			expect(initialPerf.renders.some((entry) => entry.component === 'App')).toBe(true);

			// The click commits, but its effect waits for a frame the clock holds,
			// however much real time passes.
			await app.tap({ testId: 'add' });
			await app.page.waitForTimeout(100);
			let tree = await app.tree();
			expect(tree).toContain('count 1');
			expect(tree).toContain('seen 0');
			expect(tree).toContain('score 6');

			const afterTapPerf = await app.perf();
			expect(afterTapPerf.totalRenders).toBeGreaterThan(0);
			expect(afterTapPerf.domMutations.total).toBeGreaterThan(0);
			// The tap's handler, located at its <button>, timed in real time.
			expect(afterTapPerf.timings).toContainEqual(
				expect.objectContaining({
					kind: 'handler',
					name: 'click',
					component: 'App',
					source: expect.stringMatching(/main\.tsrx:\d+:\d+$/),
					calls: 1,
					longTasks: 0,
				}),
			);

			// No work between calls means zero deltas.
			const idlePerf = await app.perf();
			expect(idlePerf.totalRenders).toBe(0);
			expect(idlePerf.timings).toEqual([]);
			expect(idlePerf.domMutations.total).toBe(0);

			await app.clock({ frame: true });
			expect(await app.tree()).toContain('seen 1');

			await app.type({ role: 'textbox', name: 'Name' }, 'Ada');
			tree = await app.tree();
			expect(tree).toContain('hello Ada');

			const state = await app.state();
			expect(state.components).toEqual([
				{
					name: 'App',
					state: [1, 1, 'Ada'],
					children: [{ name: 'Greeting', state: ['hello'], children: [] }],
				},
			]);
			expect(state.signals).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						key: 'fixture:score',
						kind: 'signal$',
						status: 'ready',
						value: 3,
					}),
					expect.objectContaining({
						key: 'fixture:doubled',
						kind: 'derived$',
						status: 'ready',
						value: 6,
					}),
					// Nothing has read it since the tap changed the score: the value
					// from before the change, marked stale.
					expect.objectContaining({
						key: 'fixture:tripled',
						kind: 'derived$',
						status: 'stale',
						value: 6,
					}),
				]),
			);

			expect(await app.hydration()).toEqual([]);

			expect(app.logs()).toContain('info: fixture booted');
			expect(app.logs()).toEqual([]);

			// A clear() restarts each call site's deltas, however few calls follow it.
			await app.perf();
			await app.page.evaluate(() => globalThis.__OCTANE_PROFILER__.clear());
			await app.tap({ testId: 'add' });
			expect((await app.perf()).timings).toContainEqual(
				expect.objectContaining({ kind: 'handler', name: 'click', component: 'App', calls: 1 }),
			);

			const png = Buffer.from(await app.screenshot());
			expect(png.subarray(1, 4).toString()).toBe('PNG');
		} finally {
			await app.close();
		}
	}, 60_000);

	it('reports structured hydration mismatches via app.hydration()', async (context) => {
		if (chromiumMissing) context.skip();
		const app = await openApp({ url: `${url}?mismatch=1` });
		try {
			const mismatches = await app.hydration();
			// Each root's mismatch names the authored component that rendered it.
			const structural = mismatches.filter((entry) => entry.kind === 'structural');
			expect(structural.map((entry) => entry.component).sort()).toEqual([
				'HydratedArm',
				'HydratedExported',
				'HydratedLabel',
				'HydratedLabel',
				'HydratedMismatch',
			]);
			for (const entry of structural) {
				expect(entry).toEqual(expect.objectContaining({ expected: '<p>', actual: '<span>' }));
				expect(entry.source).toContain('main.tsrx');
			}
			// A difference hydration keeps is reported once per pass, located by its first line.
			expect(mismatches.filter((entry) => entry.kind === 'unpatched')).toEqual([
				expect.objectContaining({
					component: null,
					expected: null,
					actual: expect.stringContaining("static attributes or markup of the server's <p>"),
					source: expect.stringMatching(/main\.tsrx:\d+:\d+$/),
				}),
			]);
			// Subsequent call without `all` returns only new mismatches.
			expect(await app.hydration()).toEqual([]);
			expect((await app.hydration({ all: true })).length).toBe(mismatches.length);
		} finally {
			await app.close();
		}
	}, 60_000);

	it('leaves a page the driver did not open on real time', async (context) => {
		if (chromiumMissing) context.skip();
		const browser = await chromium.launch();
		try {
			const page = await browser.newPage();
			await page.goto(url);
			await page.getByTestId('add').click();
			await page.getByText('seen 1', { exact: true }).waitFor({ timeout: 10_000 });
			expect(await page.evaluate(() => globalThis.__OCTANE_AGENT__)).toBeUndefined();
		} finally {
			await browser.close();
		}
	}, 60_000);
});
