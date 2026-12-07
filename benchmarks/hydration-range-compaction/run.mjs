process.env.NODE_ENV = 'production';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import { summarizeSamples, timingStatForJson } from '../lib/stats.mjs';
import { octane } from '../../packages/octane/src/compiler/vite.js';
import { isRangeClose, isRangeOpen } from '../../packages/octane/src/hydration-protocol.ts';

if (process.env.OCTANE_HYDRATION_RANGE_STACK !== '1') {
	const { spawnSync } = await import('node:child_process');
	const child = spawnSync(
		process.execPath,
		['--stack-size=16384', import.meta.filename, ...process.argv.slice(2)],
		{
			env: { ...process.env, OCTANE_HYDRATION_RANGE_STACK: '1' },
			stdio: 'inherit',
		},
	);
	process.exit(child.status ?? 1);
}

const HERE = import.meta.dirname;
const REPO = path.resolve(HERE, '../..');
const benchmarkRequire = createRequire(path.join(REPO, 'benchmarks/news/package.json'));
const rawIterations = process.argv[2] ?? '9';
const iterations = Number(rawIterations);
const DEPTHS = [64, 512];

if (!Number.isSafeInteger(iterations) || iterations < 1) {
	throw new TypeError(`iterations must be a positive safe integer, received ${rawIterations}.`);
}

async function buildEntry(entry, output, ssr) {
	const { build } = await import(pathToFileURL(benchmarkRequire.resolve('vite')).href);
	const octaneSource = path.join(REPO, 'packages/octane/src');
	await build({
		root: REPO,
		configFile: false,
		logLevel: 'warn',
		resolve: {
			alias: [
				{ find: /^octane\/server$/, replacement: path.join(octaneSource, 'server/index.ts') },
				{ find: /^octane$/, replacement: path.join(octaneSource, 'index.ts') },
			],
		},
		plugins: [octane({ ssr })],
		define: { 'process.env.NODE_ENV': JSON.stringify('production') },
		build: {
			lib: { entry, formats: ['es'], fileName: () => path.basename(output) },
			outDir: path.dirname(output),
			emptyOutDir: true,
			minify: 'esbuild',
			target: 'node22',
		},
	});
}

async function setupDom() {
	const { JSDOM } = await import('jsdom');
	const dom = new JSDOM('<!doctype html><html><body></body></html>', {
		pretendToBeVisual: true,
		url: 'http://localhost/',
	});
	for (const key of [
		'window',
		'document',
		'navigator',
		'EventTarget',
		'Event',
		'MouseEvent',
		'Node',
		'NodeFilter',
		'Element',
		'HTMLElement',
		'HTMLButtonElement',
		'Text',
		'Comment',
		'DocumentFragment',
		'MutationObserver',
	]) {
		const value = key === 'window' ? dom.window : dom.window[key];
		if (value === undefined) continue;
		Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
	}
	return dom;
}

function comments(container) {
	const iterator = document.createNodeIterator(container, NodeFilter.SHOW_COMMENT);
	const nodes = [];
	for (let node = iterator.nextNode(); node !== null; node = iterator.nextNode()) nodes.push(node);
	return nodes;
}

// Ranges as the runtime reads them, through the protocol's own predicates.
function rangeCount(nodes) {
	let depth = 0;
	let pairs = 0;
	for (const node of nodes) {
		if (isRangeOpen(node.data)) {
			depth++;
			pairs++;
		} else if (isRangeClose(node.data) && depth-- === 0) {
			throw new Error('Unbalanced hydration close marker.');
		}
	}
	if (depth !== 0) throw new Error('Hydration left unclosed marker pairs.');
	return pairs;
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octane-hydration-range-'));
const clientFile = path.join(tempDir, 'client', 'entry.js');
const serverFile = path.join(tempDir, 'server', 'entry.js');
let failure;
const targets = [];

try {
	await buildEntry(path.join(HERE, 'src/client.ts'), clientFile, false);
	await buildEntry(path.join(HERE, 'src/server.ts'), serverFile, true);
	const server = await import(pathToFileURL(serverFile).href);
	const serverHtml = new Map(DEPTHS.map((depth) => [depth, server.renderCase(depth)]));
	const dom = await setupDom();
	const client = await import(pathToFileURL(clientFile).href);
	const samples = new Map(DEPTHS.map((depth) => [depth, []]));
	const controls = new Map();

	const runCase = (depth) => {
		const container = document.createElement('main');
		document.body.appendChild(container);
		container.innerHTML = serverHtml.get(depth);
		const serverComments = comments(container);
		const before = rangeCount(serverComments);
		const result = client.hydrateCase(container, depth);
		const hydratedComments = comments(container);
		const after = rangeCount(hydratedComments);
		// A component's returned value renders inside the caller's range, so the
		// whole wrapper chain shares the one range the root's returned value
		// opens, at any depth. Hydration must adopt the server's comments as they
		// are: the same nodes in the same order, none removed or added.
		const commentsRetained =
			hydratedComments.length === serverComments.length &&
			hydratedComments.every((node, index) => node === serverComments[index]);
		if (before !== 1 || after !== before || !commentsRetained) {
			throw new Error(
				`${depth}-wrapper hydration did not retain its single server range: ` +
					JSON.stringify({
						before,
						after,
						server: serverComments.map((node) => node.data),
						hydrated: hydratedComments.map((node) => node.data),
						commentsRetained,
					}),
			);
		}
		result.root.unmount();
		if (container.childNodes.length !== 0 || result.leaf.isConnected) {
			throw new Error(`${depth}-wrapper unmount left hydrated content connected.`);
		}
		container.remove();
		controls.set(depth, { before, after });
		return result.durationMs;
	};

	for (const depth of DEPTHS) runCase(depth);
	for (let iteration = 0; iteration < iterations; iteration++) {
		const order = iteration % 2 === 0 ? DEPTHS : [...DEPTHS].reverse();
		for (const depth of order) samples.get(depth).push(runCase(depth));
	}

	for (const depth of DEPTHS) {
		const raw = samples.get(depth);
		const control = controls.get(depth);
		targets.push({
			name: `wrappers-${depth}`,
			ops: {
				hydrate: timingStatForJson(summarizeSamples(raw)),
				hydrate_per_100_wrappers: timingStatForJson(
					summarizeSamples(raw.map((elapsed) => (elapsed * 100) / depth)),
				),
			},
			meta: {
				correctness: 'pass',
				serverRanges: control.before,
				rangesAfterHydration: control.after,
				serverLeafAdopted: true,
				interactionHandled: true,
				unmountClean: true,
				wrappers: depth,
			},
		});
	}

	for (const target of targets) {
		console.log(
			`PASS hydration-range-compaction/${target.name}: ` +
				`${target.ops.hydrate.score.toFixed(3)}ms ` +
				`(${target.ops.hydrate_per_100_wrappers.score.toFixed(3)}ms/100 wrappers)`,
		);
	}
	dom.window.close();
} catch (error) {
	failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
	console.error(`FAIL hydration-range-compaction/${failure}`);
} finally {
	fs.rmSync(tempDir, { recursive: true, force: true });
}

const payload = {
	suite: 'hydration-range-compaction',
	iterations,
	targets,
	...(failure ? { failed: failure } : {}),
};

if (process.env.BENCH_JSON) {
	fs.writeFileSync(process.env.BENCH_JSON, `${JSON.stringify(payload, null, '\t')}\n`);
}
if (failure) process.exitCode = 1;
