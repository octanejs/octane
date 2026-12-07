// Deterministic Node slice-allocation & work-count probe for cooperative time-slicing.
//
//   node benchmarks/time-slicing/work.mjs
//   BENCH_JSON=/tmp/time-slicing-work.json node benchmarks/time-slicing/work.mjs
//
// Uses a deterministic virtual step clock on performance.now() so slice boundaries
// and runtime creation counts (functions, arrays, objects, constructors) are
// reproducible across machines without wall-clock jitter.
process.env.NODE_ENV = 'production';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { constants as zlibConstants, gzipSync } from 'node:zlib';

import { COUNTER_GLOBAL, emptyCounters, instrumentJavaScript } from '../hook-memo/instrument.mjs';

const ROOT = import.meta.dirname;
const REPO = path.resolve(process.env.OCTANE_TRANSITION_ROOT || path.join(ROOT, '../..'));
const OCTANE_ROOT = path.join(REPO, 'packages/octane');
const SOURCE_ROOT = path.join(OCTANE_ROOT, 'src');
const requireDependencies = createRequire(path.join(OCTANE_ROOT, 'package.json'));
const { build } = requireDependencies('esbuild');
const { parseModule, builders } = requireDependencies('@tsrx/core');
const { print: esrapPrint } = requireDependencies('esrap');
const esrapTsx = requireDependencies('esrap/languages/tsx').default;
const { Window } = await import(pathToFileURL(requireDependencies.resolve('happy-dom')).href);
const { compile } = await import(pathToFileURL(path.join(SOURCE_ROOT, 'compiler/index.js')).href);
const { decodeSourceMappings } = await import(
	pathToFileURL(path.join(SOURCE_ROOT, 'compiler/fat-segments.js')).href
);
const exportsMap = JSON.parse(
	fs.readFileSync(path.join(OCTANE_ROOT, 'package.json'), 'utf8'),
).exports;

const FIXTURE = path.join(ROOT, 'cases.tsrx');
const ENTRY = path.join(ROOT, 'entry.mjs');
const CYCLES = 8;
const ROWS = 40;
const SLICE_STEP_MS = 1.5; // 4 rows * 1.5 ms = 6.0 ms >= 5 ms slice budget => deterministic yield every 4 rows.

const val = (score) => ({ score, median: score, min: score, samples: 1 });
const bytes = (source) => Buffer.byteLength(source);
const gzipBytes = (source) => gzipSync(source, { level: zlibConstants.Z_BEST_COMPRESSION }).length;
const print = (ast) => esrapPrint(ast, esrapTsx()).code;

function octaneRequest(request) {
	const key = request === 'octane' ? '.' : './' + request.slice('octane/'.length);
	const entry = exportsMap[key];
	const target = typeof entry === 'string' ? entry : entry?.import || entry?.default;
	if (typeof target !== 'string') throw new Error(`Unmapped benchmark runtime import ${request}`);
	return path.resolve(OCTANE_ROOT, target);
}

async function bundleApplication(compiledFixture, outfile) {
	const result = await build({
		entryPoints: [ENTRY],
		absWorkingDir: REPO,
		outfile,
		bundle: true,
		write: false,
		sourcemap: 'external',
		format: 'esm',
		platform: 'browser',
		target: 'es2022',
		logLevel: 'silent',
		define: { 'process.env.NODE_ENV': '"production"', __OCTANE_PROFILE_ENABLED__: 'false' },
		nodePaths: [path.join(OCTANE_ROOT, 'node_modules'), path.join(REPO, 'node_modules')],
		plugins: [
			{
				name: 'time-slicing-work-benchmark',
				setup(plugin) {
					plugin.onResolve({ filter: /^octane(?:\/|$)/ }, ({ path: request }) => ({
						path: octaneRequest(request),
					}));
					plugin.onLoad({ filter: /\.tsrx$/ }, ({ path: filename }) => {
						assert.equal(filename, FIXTURE, 'unexpected fixture module');
						return { contents: compiledFixture, loader: 'js', resolveDir: ROOT };
					});
				},
			},
		],
	});
	assert.equal(result.outputFiles.length, 2, 'expected one bundle and source map');
	return {
		code: result.outputFiles.find((file) => file.path === outfile).text,
		map: JSON.parse(result.outputFiles.find((file) => file.path === outfile + '.map').text),
	};
}

function sourceOwner(map, generatedFile) {
	const owners = map.sources.map((source) => {
		const filename = path.resolve(path.dirname(generatedFile), map.sourceRoot || '', source);
		if (filename === FIXTURE || filename === ENTRY) return 'application';
		if (filename.startsWith(SOURCE_ROOT + path.sep)) return 'runtime';
		return null;
	});
	const lines = decodeSourceMappings(map.mappings);
	return (node) => {
		const position = node.loc?.start;
		if (!position) return null;
		const segments = lines[position.line - 1] || [];
		let lower = 0;
		let upper = segments.length;
		while (lower < upper) {
			const middle = (lower + upper) >>> 1;
			if (segments[middle][0] <= position.column) lower = middle + 1;
			else upper = middle;
		}
		const segment = segments[lower - 1];
		return segment?.length >= 4 ? owners[segment[1]] : null;
	};
}

function setupDom() {
	const window = new Window({ url: 'http://localhost/' });
	for (const key of [
		'window',
		'document',
		'navigator',
		'Node',
		'Element',
		'HTMLElement',
		'SVGElement',
		'Text',
		'Comment',
		'DocumentFragment',
		'Event',
		'EventTarget',
		'MutationObserver',
		'HTMLInputElement',
		'getComputedStyle',
		'requestAnimationFrame',
		'cancelAnimationFrame',
	]) {
		const value = key === 'window' ? window : window[key];
		if (value !== undefined)
			Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
	}
	return window;
}

function hostTask() {
	return new Promise((resolve) => {
		const channel = new MessageChannel();
		channel.port1.onmessage = () => {
			channel.port1.close();
			channel.port2.close();
			resolve();
		};
		channel.port2.postMessage(null);
	});
}

async function waitForCondition(predicate, maxTasks = 64) {
	for (let i = 0; i < maxTasks; i++) {
		if (predicate()) return;
		await hostTask();
	}
	throw new Error(`Condition did not converge within ${maxTasks} host tasks`);
}

let virtualClock = 100;
const realNow = performance.now.bind(performance);
function installVirtualClock() {
	Object.defineProperty(performance, 'now', {
		value: () => virtualClock,
		writable: true,
		configurable: true,
	});
}
function restoreRealClock() {
	Object.defineProperty(performance, 'now', {
		value: realNow,
		writable: true,
		configurable: true,
	});
}

async function runSuite(mod, countAllocations) {
	const metrics = {};
	const scenarios = [
		{
			id: 'no_yield_list',
			component: mod.ListTransitionBench,
			stepMs: 0,
			preempt: false,
			hidden: false,
		},
		{
			id: 'sliced_list',
			component: mod.ListTransitionBench,
			stepMs: SLICE_STEP_MS,
			preempt: false,
			hidden: false,
		},
		{
			id: 'preempted_list',
			component: mod.ListTransitionBench,
			stepMs: SLICE_STEP_MS,
			preempt: true,
			hidden: false,
		},
		{
			id: 'sliced_suspense',
			component: mod.SuspenseTransitionBench,
			stepMs: SLICE_STEP_MS,
			preempt: false,
			hidden: false,
			reveal: false,
		},
		{
			id: 'sliced_suspense_reveal',
			component: mod.SuspenseRevealBench,
			stepMs: SLICE_STEP_MS,
			preempt: false,
			hidden: false,
			reveal: true,
		},
		{
			id: 'sliced_activity',
			component: mod.ActivityPrerenderBench,
			stepMs: SLICE_STEP_MS,
			preempt: false,
			hidden: true,
			reveal: false,
		},
		{
			id: 'mixed_list',
			component: mod.MixedListBench,
			stepMs: SLICE_STEP_MS,
			preempt: true,
			hidden: false,
			reveal: false,
			mixed: true,
		},
	];

	for (const spec of scenarios) {
		const container = document.createElement('div');
		document.body.appendChild(container);
		let controls = null;
		let rowRenders = 0;
		let sliceTasks = 0;
		let preemptedMidSlice = false;
		let activeCycleLabel = '';
		let armedPreempt = false;
		let currentUrgent = 'u0';

		const root = mod.createRoot(container);
		root.render(spec.component, {
			count: ROWS,
			bind: (c) => {
				controls = c;
			},
			onRow: (_id, label) => {
				rowRenders++;
				if (spec.stepMs > 0) virtualClock += spec.stepMs;
				if (spec.preempt && !armedPreempt && label === activeCycleLabel) {
					armedPreempt = true;
					const targetUrgent = currentUrgent;
					const ch = new MessageChannel();
					ch.port1.onmessage = () => {
						ch.port1.close();
						ch.port2.close();
						if (container.querySelector('#label')?.textContent !== label) {
							preemptedMidSlice = true;
						}
						controls.setUrgent(targetUrgent);
					};
					ch.port2.postMessage(null);
				}
			},
		});
		await hostTask();

		// Prime first-time lazy drivers with 1 warmup cycle before measuring CYCLES steady-state cycles.
		virtualClock += 150;
		activeCycleLabel = 'warmup';
		armedPreempt = true;
		controls.startLabel('warmup');
		await waitForCondition(
			() =>
				container.querySelector('#fallback') === null &&
				container.querySelector('#label')?.textContent === 'warmup' &&
				container.querySelector('#status')?.textContent === 'idle',
		);
		await hostTask();

		rowRenders = 0;
		sliceTasks = 0;
		const snapshotRuntime = () => {
			const c = globalThis[COUNTER_GLOBAL];
			return {
				functions: c.runtime_functions,
				arrays: c.runtime_arrayLiterals + c.runtime_arrayConstructors + c.runtime_restArrays,
				objects: c.runtime_objectLiterals,
				constructors: c.runtime_constructors,
			};
		};
		const beforeCounters = countAllocations ? snapshotRuntime() : null;

		for (let cycle = 1; cycle <= CYCLES; cycle++) {
			const nextLabel = `c${cycle}`;
			activeCycleLabel = nextLabel;
			currentUrgent = `u${cycle}`;
			armedPreempt = false;
			preemptedMidSlice = false;
			let tasks = 0;
			if (spec.reveal) {
				let resolveReveal;
				const pending = new Promise((r) => {
					resolveReveal = r;
				});
				controls.openPending(pending);
				await waitForCondition(() => container.querySelector('#fallback') !== null);
				virtualClock += 150;
				resolveReveal(nextLabel);
				await waitForCondition(() => {
					tasks++;
					return (
						container.querySelector('#fallback') === null &&
						container.querySelector('#label')?.textContent === nextLabel &&
						container.querySelector('#status')?.textContent === 'idle'
					);
				});
			} else {
				virtualClock += 10;
				controls.startLabel(nextLabel);
				await waitForCondition(() => {
					tasks++;
					const urgentEl = spec.mixed
						? container.querySelector('#mixed-urgent')
						: container.querySelector('#urgent');
					return (
						container.querySelector('#label')?.textContent === nextLabel &&
						container.querySelector('#status')?.textContent === 'idle' &&
						(!spec.preempt || urgentEl?.textContent === currentUrgent)
					);
				});
			}
			sliceTasks += tasks;

			// Semantic controls on every cycle.
			const rows = Array.from(
				container.querySelectorAll(spec.mixed ? '#mixed-rows li[data-update-id]' : '#rows li'),
			);
			assert.equal(rows.length, ROWS, `${spec.id}: expected ${ROWS} rows`);
			assert.equal(rows[0].textContent, `${nextLabel}:0`);
			assert.equal(rows[ROWS - 1].textContent, `${nextLabel}:${ROWS - 1}`);
			if (spec.mixed) {
				assert.equal(
					container.querySelector('#mixed-urgent')?.textContent,
					currentUrgent,
					`${spec.id}: urgent edit on first memoized sibling must survive final commit`,
				);
			}
			if (spec.hidden) {
				for (const row of rows) {
					assert.equal(
						row.style.display,
						'none',
						`${spec.id}: hidden <Activity> row must stay display:none`,
					);
				}
			}
			if (spec.preempt) {
				assert.equal(
					preemptedMidSlice,
					true,
					`${spec.id}: urgent input must preempt paused transition before commit`,
				);
			}
			if (spec.stepMs > 0) {
				assert.ok(tasks > 2, `${spec.id}: expected multi-slice task count > 2, got ${tasks}`);
			} else {
				assert.ok(tasks <= 2, `${spec.id}: expected no-yield task count <= 2, got ${tasks}`);
			}
		}

		const afterCounters = countAllocations ? snapshotRuntime() : null;
		if (spec.preempt) {
			assert.ok(
				rowRenders < CYCLES * ROWS * 1.5,
				`${spec.id}: urgent preemption triggered redundant full-list re-renders (${rowRenders} rows across ${CYCLES} x ${ROWS})`,
			);
		}
		metrics[spec.id] = {
			rowRenders,
			sliceTasks,
			...(countAllocations
				? {
						runtime_functions: afterCounters.functions - beforeCounters.functions,
						runtime_arrays: afterCounters.arrays - beforeCounters.arrays,
						runtime_objects: afterCounters.objects - beforeCounters.objects,
						runtime_constructors: afterCounters.constructors - beforeCounters.constructors,
					}
				: {}),
		};

		root.unmount();
		container.remove();
	}
	return metrics;
}

const sourceText = fs.readFileSync(FIXTURE, 'utf8');
const compiled = compile(sourceText, FIXTURE, { mode: 'client', hmr: false, dev: false });
assert.deepEqual(compiled.diagnostics, [], 'benchmark fixture emitted compiler diagnostics');
const compiledCode = compiled.code;

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octane-time-slicing-work-'));
const cleanPath = path.join(tmpDir, 'clean.mjs');
const instPath = path.join(tmpDir, 'instrumented.mjs');
let win;
try {
	const bundled = await bundleApplication(compiledCode, cleanPath);
	fs.writeFileSync(cleanPath, bundled.code);

	const owner = sourceOwner(bundled.map, cleanPath);
	const observedCode = instrumentJavaScript(
		bundled.code,
		cleanPath,
		owner,
		{ parseModule, builders, print },
		{ objects: true },
	);
	fs.writeFileSync(instPath, observedCode);

	win = setupDom();
	installVirtualClock();

	const cleanMod = await import(pathToFileURL(cleanPath).href);
	const cleanMetrics = await runSuite(cleanMod, false);

	globalThis[COUNTER_GLOBAL] = emptyCounters();
	const instMod = await import(pathToFileURL(instPath).href);
	const instMetrics = await runSuite(instMod, true);

	for (const id of Object.keys(cleanMetrics)) {
		assert.equal(
			instMetrics[id].rowRenders,
			cleanMetrics[id].rowRenders,
			`${id}: instrumented row render count diverged from clean bundle`,
		);
	}

	const ops = {
		bundle_raw_bytes: val(bytes(bundled.code)),
		bundle_gzip_bytes: val(gzipBytes(bundled.code)),
	};
	console.log(
		`\nTime-slicing deterministic work & runtime allocations (${CYCLES} cycles x ${ROWS} rows):`,
	);
	console.log(
		'| Scenario | Row Renders | Host Tasks | Runtime Functions | Runtime Arrays | Runtime Objects | Runtime Constructors |',
	);
	console.log('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
	for (const [id, m] of Object.entries(instMetrics)) {
		ops[`${id}_row_renders`] = val(m.rowRenders);
		ops[`${id}_slice_tasks`] = val(m.sliceTasks);
		ops[`${id}_runtime_functions`] = val(m.runtime_functions);
		ops[`${id}_runtime_arrays`] = val(m.runtime_arrays);
		ops[`${id}_runtime_objects`] = val(m.runtime_objects);
		ops[`${id}_runtime_constructors`] = val(m.runtime_constructors);
		console.log(
			`| ${id} | ${m.rowRenders} | ${m.sliceTasks} | ${m.runtime_functions} | ${m.runtime_arrays} | ${m.runtime_objects} | ${m.runtime_constructors} |`,
		);
	}

	const payload = {
		suite: 'time-slicing-work',
		iterations: CYCLES,
		targets: [{ name: 'octane-tsrx', ops }],
		meta: {
			cycles: CYCLES,
			rows: ROWS,
			sliceStepMs: SLICE_STEP_MS,
			bundleBytes: { raw: bytes(bundled.code), gzip: gzipBytes(bundled.code) },
		},
	};
	if (process.env.BENCH_JSON) {
		fs.mkdirSync(path.dirname(process.env.BENCH_JSON), { recursive: true });
		fs.writeFileSync(process.env.BENCH_JSON, JSON.stringify(payload, null, '\t') + '\n');
	}
} finally {
	restoreRealClock();
	win?.happyDOM?.close?.();
	fs.rmSync(tmpDir, { recursive: true, force: true });
}
