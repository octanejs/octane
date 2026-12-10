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
const suites = option('suites')?.split(',') ?? null;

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
			const result = (results[engine] = {
				plain: await run(plain, 'availability'),
				isolated: await run(iso, 'availability'),
			});
			for (const [suite, options] of Object.entries({
				calls: { rounds },
				startup: { samples: quick ? 5 : 12 },
				memory: {},
				abort: {},
				breakEven: { rounds: quick ? 3 : 5 },
			})) {
				if (suites === null || suites.includes(suite))
					result[suite] = await run(iso, suite, options);
			}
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
	if (result.calls) {
		console.log(
			'\nPer call (ms): round trip; page time in postMessage + reading event.data; longest page task during the calls; one structuredClone of the same data on the page',
		);
		console.table(result.calls);
	}
	if (result.startup) {
		console.log('Startup (ms)');
		console.table(result.startup);
	}
	if (result.memory) {
		console.log('Memory per idle worker');
		console.table(result.memory);
	}
	if (result.abort) {
		console.log('Abort a 1 s call that never yields, 50 ms in');
		console.log(JSON.stringify(result.abort, null, 2));
	}
	if (result.breakEven) {
		console.log(
			'Break-even (ms): inline blocks the page for all of inlineMs; a worker call blocks it for blockedMs, its longest page task',
		);
		console.table(result.breakEven);
	}
}
