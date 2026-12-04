// streaming-ssr bench harness — Node-only streaming SSR (NO browser, NO ports,
// NO Playwright). Times the BUILT production SSR bundles of five targets —
// octane renderToPipeableStream ('octane/server'), React 19 Fizz
// (react-dom/server), Preact's renderToPipeableStream
// ('preact-render-to-string/stream-node'), Solid 2.0 renderToStream
// ('@solidjs/web'), and Ripple's stream-mode render ('ripple/server') —
// rendering the SAME product page: a
// synchronous shell (~50 elements) + 10 Suspense-boundary cards (~20 elements
// each) whose data promises resolve on a deterministic setTimeout schedule.
//
// Scenarios (both run for every target):
//   staggered — card i resolves at (i+1)*5ms (5, 10, …, 50): the streaming
//               shape test. shellTTFB shows shell-flush latency; totalTime is
//               floored at ~50ms by the data schedule for every framework, so
//               differences there are pure engine overhead on top of the wait.
//   all-fast  — every card resolves at ~1ms: per-chunk framework overhead
//               dominates; this is the throughput scenario (renders/sec).
//
// Metrics per render (median over the iteration count): shellTTFB (first
// non-empty chunk), totalTime (stream end), chunkCount, bytesTotal; the
// all-fast scenario additionally reports renders/sec (sequential, from mean
// totalTime — includes the ~1ms timer floor).
//
// Every target's entry-server exports the same contract:
//   renderStream(scenario, onChunk) → Promise<void>  (resolves at stream end)
// Chunk collection happens HERE via that callback (mock { write, end } /
// Writable / web-stream reader loop live in each entry), with performance.now()
// timestamps taken as each chunk lands.
//
// Usage:  node run.mjs [iterations] [--no-build] [--octane-revision=SHA]
//   iterations  — timed renders PER TARGET PER SCENARIO (default 30; the
//                 unified runner passes 3 for --quick). Warmup is 5 renders
//                 (news-suite convention), capped at the iteration count.
//   --no-build    reuse existing dist/ bundles (fast re-runs).
//   --no-pin      do not keep a Worker thread busy while timing. By default a
//                 Worker spins for the measurement phase so the OS scheduler
//                 keeps the main thread on a performance core: a Node process
//                 that is idle between awaited chunks (the staggered scenario)
//                 is otherwise parked on an efficiency core on Apple Silicon,
//                 and every framework's shell time there inflates 3–8× against
//                 the same render under load. A fixed-work probe is timed
//                 before and after the pass and reported, so a run can be
//                 checked for the artifact either way.
//   TARGETS=octane,react   env: run only targets whose name contains one of
//                 the comma-separated substrings.
//   BENCH_JSON=/path/out.json  env: also write machine-readable results.

// Set BEFORE importing anything that resolves a framework runtime: externalized
// react-dom / @solidjs/web pick their PRODUCTION build off process.env.NODE_ENV.
process.env.NODE_ENV = 'production';

import { build } from 'vite';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { scoreOf, summarizeSamples, timingStatForJson } from '../lib/stats.mjs';
import { verifyStream } from '../lib/stream-verify.mjs';
import { hashOctaneSources, octanePackageAt, packageVersion } from '../activity/harness.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST = path.join(__dirname, 'dist');

const args = process.argv.slice(2);
const noBuild = args.includes('--no-build');
const pin = !args.includes('--no-pin');
const revisionArguments = args.filter((arg) => arg.startsWith('--octane-revision='));
assert.ok(revisionArguments.length <= 1, 'Select one Octane revision.');
const revision = revisionArguments[0]?.split('=')[1];
assert.ok(!revisionArguments.length || /^[a-f\d]{7,40}$/i.test(revision), 'Select a commit SHA.');
assert.ok(!revision || !noBuild, 'A selected revision requires a fresh build.');
const positional = args.filter((a) => !a.startsWith('--'));
const ITER = Math.max(1, parseInt(positional[0] || '30', 10));
const WARMUP = Math.min(5, ITER);

// Target name (BENCH_JSON / baselines key) → fixture dir under this suite.
const TARGETS = [
	{ name: 'octane-tsrx', dir: 'octane' },
	{ name: 'react', dir: 'react' },
	{ name: 'preact', dir: 'preact' },
	{ name: 'solid', dir: 'solid' },
	{ name: 'ripple', dir: 'ripple' },
	{ name: 'inferno', dir: 'inferno' },
];
const SCENARIOS = ['staggered', 'all-fast'];
const CPU_SCENARIOS = [
	{ name: 'cpu-10', cards: 10, waveSize: 10 },
	{ name: 'cpu-100', cards: 100, waveSize: 100 },
	{ name: 'cpu-800', cards: 800, waveSize: 800 },
	{ name: 'cpu-waves-50', cards: 50, waveSize: 5 },
];
const CARD_COUNT = 10;

const TARGET_FILTER = process.env.TARGETS
	? process.env.TARGETS.split(',')
			.map((s) => s.trim())
			.filter(Boolean)
	: null;
const selected = TARGET_FILTER
	? TARGETS.filter((t) => TARGET_FILTER.some((f) => t.name.includes(f)))
	: TARGETS;
if (selected.length === 0) {
	console.error(`✗ TARGETS="${process.env.TARGETS}" matched nothing`);
	process.exit(1);
}

// Freeze the complete package/compiler together, using the same fixture and
// installed toolchain for both revisions. A reused build has no source claim.
const octaneSource =
	!noBuild && selected.some((target) => target.name === 'octane-tsrx')
		? octanePackageAt(revision)
		: null;
const hash = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const provenance = octaneSource && {
	revision: octaneSource.revision,
	workingTree: !revision,
	sourceSha256: hashOctaneSources(octaneSource.packageRoot),
	node: process.version,
	platform: process.platform,
	arch: process.arch,
	build: { target: 'esnext', minify: 'esbuild', hmr: false },
	lockfileSha256: hash(new URL('../../pnpm-lock.yaml', import.meta.url)),
	inputs: Object.fromEntries(
		[
			'run.mjs',
			'../lib/stats.mjs',
			'../lib/stream-verify.mjs',
			'../activity/harness.mjs',
			'octane/src/App.tsrx',
			'octane/src/data.ts',
			'octane/src/entry-server.ts',
		].map((file) => [file, hash(path.join(__dirname, file))]),
	),
};

// ── build phase (production SSR bundles, one per target) ─────────────────────

async function buildSsr(root, outDir) {
	let selectedConfig = {};
	if (octaneSource && root === path.join(__dirname, 'octane')) {
		const selectedRequire = createRequire(path.join(octaneSource.packageRoot, 'package.json'));
		const { octane: createOctanePlugin } = await import(
			pathToFileURL(selectedRequire.resolve('octane/compiler/vite'))
		);
		const require = createRequire(import.meta.url);
		provenance.toolchain = Object.fromEntries(
			['@tsrx/core', '@tsrx/oxc', 'vite', 'esbuild'].map((name) => [
				name,
				packageVersion(
					name.startsWith('@tsrx/')
						? selectedRequire
						: name === 'esbuild'
							? createRequire(require.resolve('vite'))
							: require,
					name,
				),
			]),
		);
		selectedConfig = {
			configFile: false,
			plugins: [
				{
					name: 'selected-octane-streaming-runtime',
					enforce: 'pre',
					resolveId(id) {
						if (id === 'octane' || id.startsWith('octane/')) return selectedRequire.resolve(id);
					},
				},
				createOctanePlugin(),
			],
			optimizeDeps: { exclude: ['octane', 'octane/compiler'] },
		};
	}
	await build({
		...selectedConfig,
		root,
		logLevel: 'warn',
		// outDir lives under THIS suite's dist/ (outside the app root);
		// emptyOutDir must be explicit for an out-of-root outDir.
		build: {
			ssr: 'src/entry-server.ts',
			outDir,
			emptyOutDir: true,
			...(octaneSource && root === path.join(__dirname, 'octane')
				? { target: 'esnext', minify: 'esbuild' }
				: {}),
		},
		// The React and Solid targets' compiled output imports @tsrx/react and
		// @tsrx/solid runtime helpers (e.g. `@tsrx/react/runtime/iterable`,
		// `@tsrx/solid/iterable`), which are only installed under those fixtures —
		// bundle them IN so the built entry runs from dist/.
		// react / react-dom / solid-js / @solidjs/web stay external (resolvable
		// from this suite package's own deps); octane and ripple are noExternal'd
		// by their fixtures' vite configs. Merges with each fixture's config;
		// harmless where unused.
		ssr: {
			noExternal: ['@tsrx/react', '@tsrx/solid', ...(octaneSource ? [/^octane($|\/)/] : [])],
		},
	});
}

if (!noBuild) {
	console.error('building streaming SSR bundles (production)…');
	for (const t of selected) {
		console.error(`  → ${t.name}`);
		await buildSsr(path.join(__dirname, t.dir), path.join(DIST, t.name));
	}
}

// ── stats helpers ─────────────────────────────────────────────────────────────

function summarize(samples) {
	const stat = summarizeSamples(samples);
	return {
		...stat,
		opsPerSec: 1000 / stat.score,
	};
}

// One measured render: drive renderStream(), timestamping every chunk as it
// lands. Zero-length chunks (e.g. ripple's empty stream-open enqueue) don't
// count as chunks. `collect` concatenates the HTML — verify pass only, so the
// timed loop isn't paying for string growth.
async function renderOnce(mod, scenario, collect = false) {
	const chunks = [];
	let html = '';
	const t0 = performance.now();
	await renderScenario(mod, scenario, (chunk) => {
		if (chunk.length === 0) return;
		chunks.push({ t: performance.now() - t0, bytes: Buffer.byteLength(chunk) });
		if (collect) html += chunk;
	});
	const total = performance.now() - t0;
	return {
		shell: chunks.length > 0 ? chunks[0].t : NaN,
		total,
		chunkCount: chunks.length,
		bytes: chunks.reduce((a, c) => a + c.bytes, 0),
		html,
	};
}

function renderScenario(mod, scenario, onChunk) {
	const controlled = CPU_SCENARIOS.find((candidate) => candidate.name === scenario);
	return controlled
		? mod.renderControlledStream(controlled.cards, controlled.waveSize, onChunk)
		: mod.renderStream(scenario, onChunk);
}

// Correctness gate shared with the ssr-http suite (same fixtures, same
// semantics): ../lib/stream-verify.mjs `verifyStream`.

// ── run ───────────────────────────────────────────────────────────────────────

// Fixed-work probe (~0.2 ms on a busy performance core). Timed around the
// measurement pass; a probe several times slower than that means the main
// thread was running on an efficiency core and the shell numbers with it.
function probeMs() {
	let x = 0;
	const t0 = performance.now();
	for (let i = 0; i < 2e5; i++) x = (x + i * 7) % 1000003;
	const dt = performance.now() - t0;
	return x < 0 ? -dt : dt;
}
const keepBusy = pin ? new Worker('for(;;){}', { eval: true }) : null;
const probe = { before: probeMs(), after: null };

const results = [];
const failures = [];
for (const t of selected) {
	const entry = path.join(DIST, t.name, 'entry-server.js');
	if (!fs.existsSync(entry)) {
		failures.push(`${t.name}: missing build output ${entry} (run without --no-build first)`);
		console.error(`  ✗ ${failures[failures.length - 1]}`);
		continue;
	}
	const mod = await import(pathToFileURL(entry).href);
	if (t.name === 'octane-tsrx' && typeof mod.renderControlledStream !== 'function') {
		failures.push(`${t.name}: CPU entry missing from bundle (rebuild without --no-build)`);
		continue;
	}
	const target = { name: t.name, scenarios: {} };
	if (t.name === 'octane-tsrx' && provenance) provenance.entrySha256 = hash(entry);
	const scenarios = [
		...SCENARIOS,
		...(typeof mod.renderControlledStream === 'function' ? CPU_SCENARIOS.map((s) => s.name) : []),
	];
	for (const scenario of scenarios) {
		console.error(`running ${t.name}/${scenario} (${WARMUP} warmup + ${ITER} timed renders)…`);
		try {
			// Warm up FIRST (template compilation, JIT), then verify against a warm
			// render — cold-run chunk framing differs (e.g. Solid's first flush
			// lands later on a cold module, inlining more boundaries).
			for (let i = 0; i < WARMUP; i++) await renderOnce(mod, scenario);
			// Verify pass (collects HTML + first chunk for the gate).
			let firstChunk = '';
			let html = '';
			const vt0 = performance.now();
			let vChunks = 0;
			await renderScenario(mod, scenario, (chunk) => {
				if (chunk.length === 0) return;
				if (vChunks === 0) firstChunk = chunk;
				vChunks++;
				html += chunk;
			});
			const gate = verifyStream(
				t.name,
				scenario,
				{ html, firstChunk, total: performance.now() - vt0 },
				CPU_SCENARIOS.find((candidate) => candidate.name === scenario)?.cards ?? CARD_COUNT,
			);
			if (scenario.startsWith('cpu-') && firstChunk.includes('<article')) {
				throw new Error(`${t.name}/${scenario}: controlled data appeared before shell acceptance`);
			}
			const shell = [];
			const total = [];
			const chunkCounts = [];
			let bytes = 0;
			for (let i = 0; i < ITER; i++) {
				const r = await renderOnce(mod, scenario);
				shell.push(r.shell);
				total.push(r.total);
				chunkCounts.push(r.chunkCount);
				bytes = r.bytes;
			}
			if (scenario.startsWith('cpu-') && chunkCounts.some((count) => count !== vChunks)) {
				throw new Error(`${t.name}/${scenario}: producer pacing changed across timed samples`);
			}
			target.scenarios[scenario] = {
				shell: summarize(shell),
				total: summarize(total),
				chunkCount: chunkCounts.sort((a, b) => a - b)[chunkCounts.length >> 1],
				bytes,
				skeletonsInStream: gate.skeletonsInStream,
			};
		} catch (err) {
			failures.push(`${t.name}/${scenario}: ${err.message}`);
			console.error(`  ✗ ${err.message}`);
		}
	}
	if (Object.keys(target.scenarios).length > 0) results.push(target);
}
probe.after = probeMs();
if (keepBusy) await keepBusy.terminate();
console.error(
	`\nscheduling: ${pin ? 'pinned (worker busy)' : 'unpinned'}; probe ${probe.before.toFixed(2)} ms before, ${probe.after.toFixed(2)} ms after`,
);

// ── report ────────────────────────────────────────────────────────────────────

const f2 = (n) => n.toFixed(2).padStart(8);
const kb = (n) => (n / 1024).toFixed(1).padStart(7);
console.log(
	`\nstreaming-ssr — shell TTFB + stream-end totals (${ITER} renders/scenario, production builds)`,
);
for (const scenario of [...SCENARIOS, ...CPU_SCENARIOS.map((s) => s.name)]) {
	console.log(`\n[${scenario}]`);
	console.log(
		'target       | shell score |  (min)   | total score |  (min)   | chunks | bytes KB | renders/s',
	);
	console.log(
		'-------------+-------------+----------+-------------+----------+--------+----------+----------',
	);
	for (const r of results) {
		const s = r.scenarios[scenario];
		if (!s) continue;
		console.log(
			`${r.name.padEnd(12)} |${f2(s.shell.score)} |${f2(s.shell.min)} |${f2(s.total.score)} |${f2(s.total.min)} | ${String(s.chunkCount).padStart(6)} | ${kb(s.bytes)} |${f2(s.total.opsPerSec)}`,
		);
	}
}

const byName = new Map(results.map((r) => [r.name, r]));
const octane = byName.get('octane-tsrx');
if (octane) {
	console.log('\nratios vs octane-tsrx (score; >1 means slower than octane):');
	for (const r of results) {
		if (r.name === 'octane-tsrx') continue;
		for (const scenario of SCENARIOS) {
			const a = r.scenarios[scenario];
			const b = octane.scenarios[scenario];
			if (!a || !b) continue;
			console.log(
				`  ${r.name.padEnd(8)} ${scenario.padEnd(10)} shell ${(scoreOf(a.shell) / scoreOf(b.shell)).toFixed(2)}x  total ${(scoreOf(a.total) / scoreOf(b.total)).toFixed(2)}x`,
			);
		}
	}
}

if (failures.length > 0) {
	console.error(`\n✗ correctness gate failures:\n  - ${failures.join('\n  - ')}`);
}

if (provenance) {
	assert.equal(
		hashOctaneSources(octaneSource.packageRoot),
		provenance.sourceSha256,
		'Source changed during measurement',
	);
	assert.equal(
		hash(path.join(DIST, 'octane-tsrx/entry-server.js')),
		provenance.entrySha256,
		'Built entry changed during measurement',
	);
	assert.equal(
		hash(new URL('../../pnpm-lock.yaml', import.meta.url)),
		provenance.lockfileSha256,
		'Lockfile changed during measurement',
	);
	for (const [file, expected] of Object.entries(provenance.inputs))
		assert.equal(hash(path.join(__dirname, file)), expected, `Measurement input changed: ${file}`);
}

// ── BENCH_JSON contract ───────────────────────────────────────────────────────
if (process.env.BENCH_JSON) {
	const out = {
		suite: 'streaming-ssr',
		iterations: ITER,
		scheduling: { pinned: pin, probeMsBefore: probe.before, probeMsAfter: probe.after },
		provenance,
		targets: results.map((r) => {
			const st = r.scenarios['staggered'];
			const af = r.scenarios['all-fast'];
			const ops = {};
			if (st) {
				ops.shell_staggered = timingStatForJson(st.shell);
				ops.total_staggered = timingStatForJson(st.total);
			}
			if (af) {
				ops.shell_allfast = timingStatForJson(af.shell);
				ops.total_allfast = timingStatForJson(af.total);
			}
			const controlledCpu = {};
			for (const scenario of CPU_SCENARIOS) {
				const result = r.scenarios[scenario.name];
				if (!result) continue;
				const name = scenario.name.replaceAll('-', '_');
				ops[`shell_${name}`] = timingStatForJson(result.shell);
				ops[`total_${name}`] = timingStatForJson(result.total);
				controlledCpu[scenario.name] = {
					cards: scenario.cards,
					waveSize: scenario.waveSize,
					chunks: result.chunkCount,
					bytes: result.bytes,
				};
			}
			return {
				name: r.name,
				ops,
				meta: {
					...(Object.keys(controlledCpu).length > 0 ? { controlledCpu } : {}),
					chunksStaggered: st ? st.chunkCount : null,
					bytesStaggered: st ? st.bytes : null,
					skeletonsStaggered: st ? st.skeletonsInStream : null,
					chunksAllFast: af ? af.chunkCount : null,
					bytesAllFast: af ? af.bytes : null,
					skeletonsAllFast: af ? af.skeletonsInStream : null,
					rendersPerSecAllFast: af ? af.total.opsPerSec : null,
				},
			};
		}),
	};
	if (failures.length > 0) out.failed = failures.join('; ');
	fs.writeFileSync(process.env.BENCH_JSON, JSON.stringify(out, null, '\t') + '\n');
	console.error(`\nBENCH_JSON written → ${process.env.BENCH_JSON}`);
}

process.exit(failures.length > 0 ? 1 : 0);
