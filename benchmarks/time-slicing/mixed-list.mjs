// Mixed-list scaling benchmark for cooperative time-slicing in headless Chromium:
// mounts N unchanged memoized siblings before N updating rows under one parent
// (default: 400, 800, 1600 per group), queues an urgent edit to the first memoized
// sibling via MessageChannel from the first updating row while burning ~5 ms to
// force a yield, measures transition-start -> urgent text in the DOM, and checks
// that the urgent edit survives the final commit.
//
//   node benchmarks/time-slicing/mixed-list.mjs [samples]
//   node benchmarks/time-slicing/mixed-list.mjs --quick
//   node benchmarks/time-slicing/mixed-list.mjs 16 --cpu=1,6 --groups=400,800,1600
//   node benchmarks/time-slicing/mixed-list.mjs 8 /path/to/other/checkout
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchBrowser } from '../../test-utils/playwright-browser.ts';
import { summarizeSamples } from '../lib/stats.mjs';

const ROOT = import.meta.dirname;
const REPO = path.resolve(ROOT, '../..');
const FIXTURE = path.join(ROOT, 'cases.tsrx');
const ENTRY = path.join(ROOT, 'entry.mjs');

const args = process.argv.slice(2);
const positionalSamples = args.find((arg) => /^\d+$/.test(arg));
const samples =
	positionalSamples !== undefined ? Number(positionalSamples) : args.includes('--quick') ? 3 : 8;
const cpuRates = (args.find((arg) => arg.startsWith('--cpu='))?.slice(6) ?? '1,6')
	.split(',')
	.map((v) => Number(v))
	.filter((v) => Number.isFinite(v) && v >= 1);
const groups = (args.find((arg) => arg.startsWith('--groups='))?.slice(9) ?? '400,800,1600')
	.split(',')
	.map((v) => Number(v))
	.filter((v) => Number.isFinite(v) && v > 0);
const yieldBurnMs = Number(args.find((arg) => arg.startsWith('--burn-ms='))?.slice(10) ?? 5.2);
const source = path.resolve(
	args.find((arg) => !arg.startsWith('--') && !/^\d+$/.test(arg)) ?? REPO,
);

const octaneRoot = path.join(source, 'packages/octane');
const requireDeps = createRequire(path.join(REPO, 'packages/octane/package.json'));
const { build } = requireDeps('esbuild');
const { compile } = await import(
	pathToFileURL(path.join(REPO, 'packages/octane/src/compiler/index.js')).href
);
const exportsMap = JSON.parse(
	fs.readFileSync(path.join(octaneRoot, 'package.json'), 'utf8'),
).exports;

function octaneRequest(request) {
	const key = request === 'octane' ? '.' : './' + request.slice('octane/'.length);
	const entry = exportsMap[key];
	const target = typeof entry === 'string' ? entry : entry?.import || entry?.default;
	if (typeof target !== 'string') throw new Error(`Unmapped benchmark runtime import ${request}`);
	return path.resolve(octaneRoot, target);
}

const sourceText = fs.readFileSync(FIXTURE, 'utf8');
const compiled = compile(sourceText, FIXTURE, { mode: 'client', hmr: false, dev: false });
assert.deepEqual(
	compiled.diagnostics,
	[],
	'mixed-list benchmark fixture emitted compiler diagnostics',
);

const harnessCode = `
import { createRoot, MixedListBench } from ${JSON.stringify(ENTRY)};

function burn(ms) {
	const end = performance.now() + ms;
	while (performance.now() < end) {}
}

window.__runMixedListBench = async function ({ count, samples, burnMs }) {
	const container = document.getElementById('root');
	container.innerHTML = '';
	let controls = null;
	let activeLabel = '';
	let activeUrgent = '';
	let armed = false;
	let rowRenders = 0;
	let urgentVisibleAt = 0;
	let urgentBeforeCommit = false;
	let startedAt = 0;

	const root = createRoot(container);
	root.render(MixedListBench, {
		count,
		bind: (c) => { controls = c; },
		onRow: (id, label) => {
			if (label !== activeLabel) return;
			rowRenders++;
			if (id === 0 && !armed) {
				armed = true;
				const targetUrgent = activeUrgent;
				const ch = new MessageChannel();
				ch.port1.onmessage = () => {
					ch.port1.close();
					ch.port2.close();
					controls.setUrgent(targetUrgent);
					queueMicrotask(() => {
						const urgentEl = document.getElementById('mixed-urgent');
						const labelEl = document.getElementById('label');
						if (urgentEl && urgentEl.textContent === targetUrgent && urgentVisibleAt === 0) {
							urgentVisibleAt = performance.now();
							urgentBeforeCommit = labelEl?.textContent !== label;
						}
					});
				};
				ch.port2.postMessage(null);
				burn(burnMs);
			}
		},
	});

	const waitTask = () => new Promise((resolve) => {
		const ch = new MessageChannel();
		ch.port1.onmessage = () => { ch.port1.close(); ch.port2.close(); resolve(); };
		ch.port2.postMessage(null);
	});

	const waitUntil = async (pred, maxTasks = 2000) => {
		for (let i = 0; i < maxTasks; i++) {
			if (pred()) return;
			await waitTask();
		}
		throw new Error('MixedListBench timed out waiting for convergence');
	};

	await waitTask();
	const urgentLatencies = [];
	const completions = [];
	const repeatedRows = [];

	// 1 warmup cycle (excluded) + measured samples.
	for (let run = 0; run <= samples; run++) {
		const nextLabel = run === 0 ? 'warmup' : 'r' + run;
		const nextUrgent = run === 0 ? 'wu' : 'u' + run;
		activeLabel = nextLabel;
		activeUrgent = nextUrgent;
		armed = false;
		rowRenders = 0;
		urgentVisibleAt = 0;
		urgentBeforeCommit = false;

		const urgentEl = document.getElementById('mixed-urgent');
		const observer = new MutationObserver(() => {
			if (urgentVisibleAt === 0 && urgentEl && urgentEl.textContent === nextUrgent) {
				urgentVisibleAt = performance.now();
				urgentBeforeCommit = document.getElementById('label')?.textContent !== nextLabel;
			}
		});
		observer.observe(urgentEl, { childList: true, characterData: true, subtree: true });

		startedAt = performance.now();
		controls.startLabel(nextLabel);

		await waitUntil(() => {
			const status = document.getElementById('status')?.textContent;
			const labelText = document.getElementById('label')?.textContent;
			return status === 'idle' && labelText === nextLabel;
		});
		const completedAt = performance.now();
		observer.disconnect();

		const finalUrgent = document.getElementById('mixed-urgent')?.textContent;
		const updateNodes = document.querySelectorAll('#mixed-rows li[data-update-id]');
		const lastRowText = updateNodes[updateNodes.length - 1]?.textContent;
		if (finalUrgent !== nextUrgent) {
			throw new Error('Urgent edit did not survive final commit: got ' + finalUrgent + ', expected ' + nextUrgent);
		}
		if (updateNodes.length !== count || lastRowText !== nextLabel + ':' + (count - 1)) {
			throw new Error('Updating rows did not commit cleanly: len=' + updateNodes.length + ', last=' + lastRowText);
		}
		if (urgentVisibleAt === 0 || !urgentBeforeCommit) {
			throw new Error('Urgent edit did not land in DOM before transition commit (visibleAt=' + urgentVisibleAt + ', before=' + urgentBeforeCommit + ')');
		}
		if (run > 0) {
			urgentLatencies.push(urgentVisibleAt - startedAt);
			completions.push(completedAt - startedAt);
			repeatedRows.push(rowRenders - count);
		}
		await waitTask();
	}

	root.unmount();
	return { urgentLatencies, completions, repeatedRows };
};
`;

const bundle = await build({
	stdin: { contents: harnessCode, loader: 'js', resolveDir: ROOT },
	absWorkingDir: REPO,
	bundle: true,
	write: false,
	minify: true,
	format: 'esm',
	platform: 'browser',
	target: 'es2022',
	logLevel: 'silent',
	define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
	alias: { devalue: requireDeps.resolve('devalue') },
	nodePaths: [path.join(REPO, 'packages/octane/node_modules'), path.join(REPO, 'node_modules')],
	plugins: [
		{
			name: 'mixed-list-benchmark',
			setup(plugin) {
				plugin.onResolve({ filter: /^octane(?:\/|$)/ }, ({ path: request }) => ({
					path: octaneRequest(request),
				}));
				plugin.onLoad({ filter: /\.tsrx$/ }, ({ path: filename }) => {
					assert.equal(filename, FIXTURE, 'unexpected fixture module');
					return { contents: compiled.code, loader: 'js', resolveDir: ROOT };
				});
			},
		},
	],
});

const appJs = bundle.outputFiles[0].text;
const server = createServer((req, res) => {
	const url = new URL(req.url, 'http://127.0.0.1');
	if (url.pathname === '/app.js') {
		res.setHeader('content-type', 'text/javascript');
		res.end(appJs);
	} else {
		res.setHeader('content-type', 'text/html');
		res.end(
			'<!doctype html><meta charset="utf-8"><title>Mixed-list time-slicing benchmark</title><div id="root"></div><script type="module" src="/app.js"></script>',
		);
	}
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const serverUrl = `http://127.0.0.1:${server.address().port}`;

let browser;
try {
	browser = await launchBrowser({ headless: true });
	const ops = {};
	const rows = [];

	for (const cpuRate of cpuRates) {
		for (const groupSize of groups) {
			const context = await browser.newContext();
			try {
				const page = await context.newPage();
				const cdp = await context.newCDPSession(page);
				await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpuRate });
				await page.goto(serverUrl);
				await page.waitForFunction(() => typeof window.__runMixedListBench === 'function');
				const res = await page.evaluate((opts) => window.__runMixedListBench(opts), {
					count: groupSize,
					samples,
					burnMs: yieldBurnMs,
				});
				const urgent = summarizeSamples(res.urgentLatencies);
				const completion = summarizeSamples(res.completions);
				const repeated = summarizeSamples(res.repeatedRows);
				const key = `mixed_list_${groupSize}_cpu${cpuRate}x`;
				ops[`${key}_urgent_dom_ms`] = urgent;
				ops[`${key}_completion_ms`] = completion;
				ops[`${key}_repeated_rows`] = repeated;
				rows.push({
					cpuRate,
					groupSize,
					urgentMedian: urgent.median,
					urgentMin: urgent.min,
					completionMedian: completion.median,
					repeatedMedian: repeated.median,
				});
			} finally {
				await context.close();
			}
		}
	}

	console.log(
		`\nMixed-list scaling (${samples} sample${samples === 1 ? '' : 's'}/cell, ${yieldBurnMs} ms yield burn, source=${path.basename(source)}):`,
	);
	console.log(
		'| CPU | Rows / Group | Transition -> Urgent DOM median (ms) | min (ms) | Completion median (ms) | Repeated Rows |',
	);
	console.log('| --- | ---: | ---: | ---: | ---: | ---: |');
	for (const r of rows) {
		console.log(
			`| ${r.cpuRate}x | ${r.groupSize} | ${r.urgentMedian.toFixed(1)} | ${r.urgentMin.toFixed(1)} | ${r.completionMedian.toFixed(1)} | ${r.repeatedMedian} |`,
		);
	}

	const payload = {
		suite: 'time-slicing-mixed-list',
		iterations: samples,
		targets: [{ name: 'octane-mixed-list', ops }],
		meta: {
			environment: {
				node: process.version,
				chromium: browser.version(),
				platform: process.platform,
				arch: process.arch,
			},
			options: { samples, cpuRates, groups, yieldBurnMs },
		},
	};
	if (process.env.BENCH_JSON) {
		fs.mkdirSync(path.dirname(process.env.BENCH_JSON), { recursive: true });
		fs.writeFileSync(process.env.BENCH_JSON, JSON.stringify(payload, null, '\t') + '\n');
	}
} finally {
	await browser?.close();
	await new Promise((resolve) => server.close(resolve));
}
