/**
 * Phase 0 bundling spike for `module worker` (#3422). Builds one page four
 * ways with Vite and checks what the worker ends up loading:
 *
 * - `same-build`: the worker host and each file's worker chunk are chunks the
 *   page's own build emits (as the data worker is today), sharing its chunks;
 *   once as is, and once with the data worker's preload exemption.
 * - `separate-build`: Vite's own worker bundling, with a generated registry of
 *   every file's worker chunk.
 * - `per-file`: one worker per file, through Vite's own worker bundling.
 *
 *   node benchmarks/worker-modules/bundle.mjs [--engines=chromium,webkit]
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, 'bundle');
const SRC = path.join(ROOT, 'src');
const fromNews = createRequire(path.resolve(HERE, '../news/package.json'));
const { build } = await import(pathToFileURL(fromNews.resolve('vite')).href);
const playwright = fromNews('playwright');
const engines = (
	process.argv.find((arg) => arg.startsWith('--engines='))?.slice(10) ?? 'chromium,webkit'
).split(',');

/** Stands in for the Octane plugin's stub: fills main.ts's `__WORKER_HOST__` and `__BLOCK__`. */
const wire = (host, block) => (code, id) =>
	id.endsWith('/main.ts')
		? code
				.replace('new Worker(__WORKER_HOST__', `new Worker(${host}`)
				.replace('url: __BLOCK__', `url: ${block}`)
		: null;

function sameBuild() {
	let host;
	let block;
	return {
		name: 'spike-same-build',
		buildStart() {
			host = this.emitFile({ type: 'chunk', id: path.join(SRC, 'host.ts'), name: 'worker-host' });
			// An app build drops entry exports unless the chunk keeps its signature.
			block = this.emitFile({
				type: 'chunk',
				id: path.join(SRC, 'block.ts'),
				name: 'block-worker',
				preserveSignature: 'strict',
			});
		},
		transform(code, id) {
			return wire(
				`new URL(import.meta.ROLLUP_FILE_URL_${host})`,
				`import.meta.ROLLUP_FILE_URL_${block}`,
			)(code, id);
		},
	};
}

function separateBuild() {
	return {
		name: 'spike-separate-build',
		enforce: 'pre',
		transform: wire("new URL('./host-registry.ts', import.meta.url)", "'block'"),
	};
}

/**
 * One worker per file, through Vite's own `new Worker(new URL(…))` handling:
 * the plugin generates the file's worker entry, so no registry is needed.
 */
function perFile() {
	// Vite strips a worker URL's query before bundling it, so the generated
	// entry gets a path of its own rather than `block.ts?…`.
	const SUFFIX = '.octane-worker.js';
	return {
		name: 'spike-per-file',
		enforce: 'pre',
		transform: wire(`new URL('./block.ts${SUFFIX}', import.meta.url)`, "'block'"),
		resolveId(source, importer) {
			if (!source.split('?')[0].endsWith(SUFFIX)) return null;
			return importer ? path.resolve(path.dirname(importer), source) : source;
		},
		load(id) {
			const file = id.split('?')[0];
			if (!file.endsWith(SUFFIX)) return null;
			return (
				`import { serve } from ${JSON.stringify(path.join(SRC, 'serve.ts'))};\n` +
				`import * as exports from ${JSON.stringify(file.slice(0, -SUFFIX.length))};\n` +
				`serve(async () => exports);\n`
			);
		},
	};
}

const variants = {
	'same-build': sameBuild,
	'same-build, no worker preloads': sameBuild,
	'separate-build': separateBuild,
	'per-file': perFile,
};

/**
 * The data worker's existing fix (`compiler/vite.js`): no preload
 * dependencies for any chunk the worker can load. Vite passes the host chunk's
 * file name, so the set is collected from the bundle before Vite resolves
 * preloads. Unlike the data worker's walk, this one also follows dynamic
 * imports, since the block chunk loads `lazy` that way.
 */
const workerChunks = new Set();
function collectWorkerChunks() {
	return {
		name: 'spike-collect-worker-chunks',
		generateBundle(_options, bundle) {
			workerChunks.clear();
			const add = (fileName) => {
				const chunk = bundle[fileName];
				if (chunk?.type !== 'chunk' || workerChunks.has(fileName)) return;
				workerChunks.add(fileName);
				[...chunk.imports, ...chunk.dynamicImports].forEach(add);
			};
			for (const chunk of Object.values(bundle)) {
				if (chunk.type === 'chunk' && /worker-host|block-worker/.test(chunk.fileName))
					add(chunk.fileName);
			}
		},
	};
}
const noWorkerPreloads = {
	modulePreload: {
		resolveDependencies: (file, deps, context) => (workerChunks.has(context.hostId) ? [] : deps),
	},
};

async function files(dir) {
	const out = [];
	for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
		if (entry.isFile()) out.push(path.join(entry.parentPath ?? entry.path, entry.name));
	}
	return out;
}

/** Every chunk reachable from `entry` through static imports, dynamic imports and Vite's dep maps. */
async function reachable(dist, entry) {
	const seen = new Set();
	const queue = [entry];
	while (queue.length) {
		const file = queue.pop();
		if (seen.has(file)) continue;
		seen.add(file);
		const code = await readFile(file, 'utf8');
		const specifiers = [
			...code.matchAll(/(?:from\s*|import\s*\(?\s*)["'](\.{1,2}\/[^"']+\.js)["']/g),
			...code.matchAll(/["'](assets\/[^"']+\.js)["']/g),
		].map((match) => match[1]);
		for (const specifier of specifiers) {
			queue.push(
				specifier.startsWith('assets/')
					? path.join(dist, specifier)
					: path.resolve(path.dirname(file), specifier),
			);
		}
	}
	return [...seen];
}

const report = {};
for (const [name, plugin] of Object.entries(variants)) {
	const outDir = path.join(HERE, 'dist', name.replace(/\W+/g, '-'));
	await build({
		configFile: false,
		root: ROOT,
		logLevel: 'warn',
		plugins: name.includes('no worker preloads') ? [plugin(), collectWorkerChunks()] : [plugin()],
		// Vite bundles workers with `worker.plugins` only, so a plugin that
		// generates worker entries has to register there too.
		worker: { format: 'es', plugins: () => [plugin()] },
		build: {
			outDir,
			emptyOutDir: true,
			minify: false,
			target: 'esnext',
			...(name.includes('no worker preloads') ? noWorkerPreloads : null),
		},
	});
	const all = (await files(outDir)).filter((file) => file.endsWith('.js'));
	const hostFile = all.find((file) =>
		/worker-host|host-registry|octane-worker-entry|block\.ts/.test(path.basename(file)),
	);
	// The same-build host imports block chunks by URL, which no regex can follow.
	const blockFile = all.find((file) => /block-worker/.test(path.basename(file)));
	const workerChunks = [
		...new Set([
			...(hostFile ? await reachable(outDir, hostFile) : []),
			...(blockFile ? await reachable(outDir, blockFile) : []),
		]),
	];
	const pageEntry = all.find((file) => /\/index-[^/]+\.js$/.test(file));
	const pageChunks = pageEntry ? await reachable(outDir, pageEntry) : [];
	const inWorker = [];
	for (const file of workerChunks) {
		const code = await readFile(file, 'utf8');
		inWorker.push({
			chunk: path.relative(outDir, file),
			bytes: (await stat(file)).size,
			alsoLoadedByPage: pageChunks.includes(file),
			mentionsDocument: /\bdocument\.\w/.test(code),
			hasPageOnlyCode: code.includes('document.title'),
			hasPreloadHelper: /__vitePreload|modulepreload/.test(code),
		});
	}
	let copiesOfShared = 0;
	for (const file of all) {
		copiesOfShared += ((await readFile(file, 'utf8')).match(/function total\(/g) ?? []).length;
	}
	report[name] = {
		chunks: all.map((file) => path.relative(outDir, file)),
		workerChunks: inWorker,
		copiesOfSharedModule: copiesOfShared,
		runs: {},
	};

	// Serve the build and run it.
	const server = createServer(async (request, response) => {
		const pathname = new URL(request.url, 'http://localhost').pathname;
		const file = path.join(outDir, pathname === '/' ? 'index.html' : pathname);
		const body = await readFile(file).catch(() => null);
		if (body === null) return void response.writeHead(404).end();
		response.writeHead(200, {
			'content-type': file.endsWith('.js') ? 'text/javascript' : 'text/html',
		});
		response.end(body);
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	try {
		for (const engine of engines) {
			const browser = await playwright[engine].launch({ headless: true });
			try {
				const page = await browser.newPage();
				const errors = [];
				page.on('pageerror', (error) => errors.push(`page: ${error.message}`));
				page.on('worker', (worker) =>
					worker.on('console', (message) => errors.push(`worker console: ${message.text()}`)),
				);
				await page.goto(`http://127.0.0.1:${server.address().port}/`);
				const result = await page
					.waitForFunction(() => document.body?.dataset.result, null, { timeout: 5_000 })
					.then((handle) => handle.jsonValue())
					.catch(() => 'no result in 5 s');
				report[name].runs[engine] = { result, errors };
			} finally {
				await browser.close();
			}
		}
	} finally {
		server.close();
	}
}
console.log(JSON.stringify(report, null, 2));
