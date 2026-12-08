/**
 * Phase 0 measurements for `module worker` (#3422): what a worker call costs
 * against running the same code inline, what starting a worker costs against
 * importing one more module into a running one, and how a call that never
 * yields can be aborted. Plain ES modules, no build. See README.md.
 *
 *   node benchmarks/worker-modules/run.mjs [--engines=chromium,firefox,webkit] [--quick] [--json=<file>]
 */
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PAGE = path.join(HERE, 'page');
const args = process.argv.slice(2);
const option = (name) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const quick = args.includes('--quick');
const engines = (option('engines') ?? 'chromium,firefox,webkit').split(',');

// `/iso/…` is served cross-origin isolated (COOP + COEP), `/plain/…` is not.
const server = createServer(async (request, response) => {
	const { pathname } = new URL(request.url, 'http://localhost');
	const [, mode, ...rest] = pathname.split('/');
	const name = rest.join('/') || 'index.html';
	const body =
		name === 'index.html'
			? '<!doctype html><meta charset="utf-8"><script type="module" src="./bench.js"></script>'
			: await readFile(path.join(PAGE, path.basename(name))).catch(() => null);
	if (body === null || (mode !== 'iso' && mode !== 'plain'))
		return void response.writeHead(404).end();
	const headers = {
		'content-type': name.endsWith('.js') ? 'text/javascript' : 'text/html',
		'cache-control': 'no-store',
	};
	if (mode === 'iso') {
		headers['cross-origin-opener-policy'] = 'same-origin';
		headers['cross-origin-embedder-policy'] = 'require-corp';
	}
	response.writeHead(200, headers);
	response.end(body);
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

const fromNews = createRequire(path.resolve(HERE, '../news/package.json'));
const playwright = fromNews('playwright');
const rounds = quick ? 3 : 7;
const results = {};

try {
	for (const engine of engines) {
		const browser = await playwright[engine].launch({
			headless: true,
			// Full Chromium in new headless mode: the headless shell has no memory measurement.
			...(engine === 'chromium' ? { channel: 'chromium' } : {}),
			args: engine === 'chromium' ? ['--enable-blink-features=ForceEagerMeasureMemory'] : [],
		});
		const open = async (mode) => {
			const page = await browser.newPage();
			page.on('pageerror', (error) => console.error(`[${engine}] ${error.message}`));
			await page.goto(`${origin}/${mode}/`);
			await page.waitForFunction(() => 'bench' in globalThis);
			return page;
		};
		const run = (page, suite, options = {}) =>
			page.evaluate(([suite, options]) => globalThis.bench[suite](options), [suite, options]);
		try {
			const plain = await open('plain');
			const iso = await open('iso');
			results[engine] = {
				plain: await run(plain, 'availability'),
				isolated: await run(iso, 'availability'),
				calls: await run(iso, 'calls', { rounds }),
				cpu: await run(iso, 'cpu', { rounds: quick ? 3 : 5 }),
				startup: await run(iso, 'startup', { samples: quick ? 5 : 12 }),
				memory: await run(iso, 'memory'),
				abort: await run(iso, 'abort'),
			};
		} finally {
			await browser.close();
		}
		report(engine, results[engine]);
	}
} finally {
	server.close();
}
const out = option('json');
if (out) await writeFile(out, JSON.stringify(results, null, '\t') + '\n');

function report(engine, result) {
	const { plain, isolated } = result;
	console.log(`\n## ${engine}: ${isolated.userAgent}`);
	console.log(
		`SharedArrayBuffer: ${plain.sharedArrayBuffer ? 'yes' : 'no'} without isolation, ` +
			`${isolated.sharedArrayBuffer ? 'yes' : 'no'} isolated; Atomics.waitAsync: ${isolated.atomicsWaitAsync ? 'yes' : 'no'}; ` +
			`timer resolution ${plain.timerResolutionMs} ms plain, ${isolated.timerResolutionMs} ms isolated`,
	);
	console.log(
		'\nPer call (ms): round trip; page time in postMessage + reading event.data; longest page task during the calls; one structuredClone of the same data on the page',
	);
	console.table(result.calls);
	console.log(
		'CPU-bound work (ms): inline blocks the page for all of it; the worker call blocks it for its longest page task',
	);
	console.table(result.cpu);
	console.log('Startup (ms)');
	console.table(result.startup);
	if (result.memory) {
		console.log('Memory per idle worker');
		console.table(result.memory);
	}
	console.log('Abort a 1 s call that never yields, 50 ms in');
	console.log(JSON.stringify(result.abort, null, 2));
}
