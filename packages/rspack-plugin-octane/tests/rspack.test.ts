import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import rspack from '@rspack/core';
import { JSDOM } from 'jsdom';
import { compile as compileOctane } from 'octane/compiler';
import { renderToString } from 'octane/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateCompiledFixtureCode } from '../../octane/tests/_server-fixture.js';
import { getOctaneRspackBuildInfo, OctaneRspackPlugin } from '../src/index.js';

const repositoryRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const profilerGlobal = '__OCTANE_PROFILER__';
const runGlobal = '__octane_rspack_profile_bundle_runs__';
const productionErrorGlobal = '__octane_rspack_production_error__';
const transpileGlobal = '__octane_rspack_transpiled_value__';
const slotArgumentCountGlobal = '__octane_rspack_slot_argument_count__';
const lynxWorkletFeatureGlobal = '__octane_rspack_lynx_worklet_feature__';
const lynxWorkletHelperGlobal = '__octane_rspack_lynx_worklet_helper__';

function write(root: string, relativePath: string, content: string) {
	const file = join(root, relativePath);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content);
	return file;
}

function runtimeSource(marker: string) {
	return `
globalThis.${marker} = true;
module.exports = new Proxy({}, {
	get(_target, name) {
		if (name === 'template') return (html) => html;
		return (...args) => args[0];
	},
});
`;
}

async function compile(config: Record<string, unknown>, capture?: (stats: any) => unknown) {
	const compiler = rspack(config as any) as any;
	return new Promise<any>((resolve, reject) => {
		compiler.run((error: Error | null, stats: any) => {
			let captured: unknown;
			try {
				if (!error && stats && !stats.hasErrors()) captured = capture?.(stats);
			} catch (captureError) {
				error = captureError instanceof Error ? captureError : new Error(String(captureError));
			}
			compiler.close((closeError: Error | null) => {
				if (error || closeError) {
					reject(error ?? closeError);
					return;
				}
				if (!stats) {
					reject(new Error('Rspack completed without stats.'));
					return;
				}
				if (stats.hasErrors()) {
					const errors = stats.toJson({ all: false, errors: true }).errors ?? [];
					reject(new Error(errors.map((entry: any) => entry.message ?? String(entry)).join('\n')));
					return;
				}
				resolve(capture ? captured : stats);
			});
		});
	});
}

describe('programmatic Rspack integration', () => {
	let root: string;

	it.each([true, false])(
		'follows aliased imports into application source with strongImports (parallel: %s)',
		async (parallel) => {
			write(
				root,
				'src/App.tsrx',
				"import { ago } from '@/format';\nexport function App() @{ <p>{String(ago()) as string}</p> }\n",
			);
			write(
				root,
				'src/format.ts',
				"import { now } from '@/clock';\nexport const ago = () => now();\n",
			);
			write(root, 'src/entry.js', "export { App } from './App.tsrx';\n");
			const build = (clock: string) => {
				write(root, 'src/clock.ts', clock);
				return compile({
					context: root,
					mode: 'production',
					target: 'web',
					entry: './src/entry.js',
					output: { path: join(root, 'dist-aliases') },
					resolve: { alias: { '@': join(root, 'src') } },
					plugins: [new OctaneRspackPlugin({ parallel, strong: true, strongImports: true })],
				});
			};
			await build('export const now = () => 1;\n');
			await expect(build('export const now = () => Date.now();\n')).rejects.toThrow(
				/`ago\(\)` from "@\/format" reaches `Date\.now` at src\/clock\.ts:1/,
			);
		},
	);

	it('publishes the executing client compilation identity even without widgets', async () => {
		write(
			root,
			'src/build-entry.cjs',
			'globalThis.clientBuild = { id: __webpack_hash__, value: "first" };',
		);
		const outputPath = join(root, 'dist-build-identity');
		const build = async () => {
			const stats = await compile({
				context: root,
				mode: 'production',
				target: 'web',
				entry: './src/build-entry.cjs',
				output: { path: outputPath, filename: 'entry.js' },
				plugins: [new OctaneRspackPlugin({ parallel: false })],
			});
			const dom = new JSDOM('', { runScripts: 'outside-only' });
			try {
				dom.window.eval(readFileSync(join(outputPath, 'entry.js'), 'utf8'));
				const metadata = JSON.parse(
					readFileSync(join(outputPath, 'octane-client-build.json'), 'utf8'),
				);
				expect(metadata).toEqual({
					version: 1,
					buildId: stats.hash,
					mode: 'production',
					capabilities: { independentHydration: false },
				});
				expect(metadata.buildId).toBe((dom.window as any).clientBuild.id);
				return { metadata, value: (dom.window as any).clientBuild.value };
			} finally {
				dom.window.close();
			}
		};
		const first = await build();
		write(
			root,
			'src/build-entry.cjs',
			'globalThis.clientBuild = { id: __webpack_hash__, value: "second" };',
		);
		const second = await build();
		expect(first.value).toBe('first');
		expect(second.value).toBe('second');
		expect(second.metadata.buildId).not.toBe(first.metadata.buildId);
	});

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'octane-rspack-build-'));
		write(
			root,
			'package.json',
			JSON.stringify({
				name: 'rspack-fixture',
				private: true,
				dependencies: { octane: '*', '@fixture/raw': '*' },
			}) + '\n',
		);
		write(
			root,
			'node_modules/octane/package.json',
			JSON.stringify({
				name: 'octane',
				exports: {
					'.': './client.cjs',
					'./server': './server.cjs',
					'./internal/client': './client.cjs',
					'./internal/server': './server.cjs',
					'./profiling': './profiling.cjs',
				},
			}) + '\n',
		);
		write(root, 'node_modules/octane/client.cjs', runtimeSource('__octane_client_runtime__'));
		write(root, 'node_modules/octane/server.cjs', runtimeSource('__octane_server_runtime__'));
		write(root, 'node_modules/octane/profiling.cjs', runtimeSource('__octane_profiling_runtime__'));
		write(
			root,
			'node_modules/@fixture/raw/package.json',
			JSON.stringify({
				name: '@fixture/raw',
				exports: './index.tsx',
				dependencies: { octane: '*' },
			}) + '\n',
		);
		write(
			root,
			'node_modules/@fixture/raw/node_modules/octane/package.json',
			JSON.stringify({
				name: 'octane',
				exports: { './profiling': './profiling.cjs' },
			}) + '\n',
		);
		write(
			root,
			'node_modules/@fixture/raw/node_modules/octane/profiling.cjs',
			runtimeSource('__octane_nested_profiling_runtime__'),
		);
		write(
			root,
			'node_modules/@fixture/raw/index.tsx',
			`export function Raw() { return <span data-probe="raw-binding-output">raw</span>; }\n`,
		);
		write(
			root,
			'node_modules/@fixture/object-renderer/package.json',
			JSON.stringify({
				name: '@fixture/object-renderer',
				type: 'module',
				exports: './index.js',
			}) + '\n',
		);
		write(
			root,
			'node_modules/@fixture/object-renderer/index.js',
			`export const rendererGraphMarker = 'client-object-renderer';
export const defineUniversalComponent = (_renderer, component) => component;
export const universalPlan = (_renderer, plan) => plan;
export const universalValue = (plan) => plan;
export const universalComponent = () => null;
export const universalProps = (value) => value;
export const universalIf = () => null;
export const universalSwitch = () => null;
export const universalFor = () => null;
export const universalTry = () => null;
export const universalChildren = (value) => value;
export const universalContext = () => null;
export const universalActivity = () => null;
export const rendererRegion = (_owner, _child, body) => body;
export const useBatch = () => undefined;
export const warmChild = () => undefined;
export const markWarm = (component) => component;
`,
		);
		write(
			root,
			'node_modules/@fixture/object-boundaries/package.json',
			JSON.stringify({
				name: '@fixture/object-boundaries',
				type: 'module',
				exports: './index.js',
			}) + '\n',
		);
		write(
			root,
			'node_modules/@fixture/object-boundaries/index.js',
			'export function Canvas(props) { return props.children; }\n',
		);
		write(
			root,
			'src/App.tsrx',
			`import { useState } from 'octane';

export function App() @{
	const [value] = useState('app');
	<main data-probe="local-tsrx">{value as string}</main>
}
`,
		);
		write(
			root,
			'src/index.js',
			`export { App } from './App.tsrx';\nexport { Raw } from '@fixture/raw';\n`,
		);
	});

	afterEach(async () => {
		Reflect.deleteProperty(globalThis, profilerGlobal);
		Reflect.deleteProperty(globalThis, runGlobal);
		Reflect.deleteProperty(globalThis, productionErrorGlobal);
		Reflect.deleteProperty(globalThis, transpileGlobal);
		Reflect.deleteProperty(globalThis, slotArgumentCountGlobal);
		Reflect.deleteProperty(globalThis, lynxWorkletFeatureGlobal);
		Reflect.deleteProperty(globalThis, lynxWorkletHelperGlobal);
		Reflect.deleteProperty(globalThis, '__octane_descriptor_result__');
		await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	});

	it('emits URL assets while transpiling Worker entries', async () => {
		write(root, 'src/asset.js', 'globalThis.assetExecuted = true;\n');
		write(root, 'src/asset.ts', 'globalThis.assetExecuted = true;\n');
		write(root, 'src/source.ts', 'export const value: number = 42;\n');
		write(
			root,
			'src/worker.ts',
			'const message: string = "worker ready"; self.postMessage(message);\n',
		);
		write(
			root,
			'src/url-entry.js',
			`import { value } from './source.ts';
globalThis.urlAssetResult = {
	value,
	js: new URL('./asset.js', import.meta.url).href,
	ts: new URL('./asset.ts', import.meta.url).href,
};
new Worker(new URL('./worker.ts', import.meta.url));`,
		);
		const outputPath = join(root, 'dist-url-assets');
		await compile({
			context: root,
			mode: 'development',
			target: 'web',
			entry: './src/url-entry.js',
			output: {
				path: outputPath,
				filename: 'entry.js',
				assetModuleFilename: 'assets/[name][ext]',
				publicPath: 'https://example.test/',
			},
			plugins: [new OctaneRspackPlugin({ parallel: false })],
		});
		const dom = new JSDOM('', { url: 'https://example.test/', runScripts: 'outside-only' });
		const workerMessages: unknown[] = [];
		Object.assign(dom.window, {
			Worker: class {
				constructor(url: URL) {
					runInNewContext(readFileSync(join(outputPath, url.pathname), 'utf8'), {
						self: { postMessage: (message: unknown) => workerMessages.push(message) },
					});
				}
			},
		});
		try {
			dom.window.eval(readFileSync(join(outputPath, 'entry.js'), 'utf8'));
			expect(workerMessages).toEqual(['worker ready']);
			expect((dom.window as any).urlAssetResult).toEqual({
				value: 42,
				js: 'https://example.test/assets/asset.js',
				ts: 'https://example.test/assets/asset.ts',
			});
			expect((dom.window as any).assetExecuted).toBeUndefined();
			for (const asset of ['asset.js', 'asset.ts']) {
				expect(readFileSync(join(outputPath, 'assets', asset), 'utf8')).toBe(
					'globalThis.assetExecuted = true;\n',
				);
			}
		} finally {
			dom.window.close();
		}
	});

	it('emits the data worker at its stable path as one file, for client builds only', async () => {
		write(root, 'src/shared.js', 'export const prefix = "loaded";\n');
		write(
			root,
			'src/page.js',
			"import { prefix } from './shared.js';\nglobalThis.pageRan = prefix;\n",
		);
		write(
			root,
			'src/lazy/value.js',
			"import { prefix } from '../shared.js';\nexport const value = `${prefix} in the worker`;\n",
		);
		// A dynamic import of a computed path makes the worker depend on the directory.
		// Eager, because a lazy one panics Rspack in this worker build.
		write(
			root,
			'src/worker.js',
			"import { prefix } from './shared.js';\n" +
				'const load = (name) => import(/* webpackMode: "eager" */ `./lazy/${name}.js`);\n' +
				"load('value').then(({ value }) => self.postMessage([prefix, value]));\n",
		);
		const build = (target: string, path: string, capture?: (stats: any) => unknown) =>
			compile(
				{
					context: root,
					mode: 'production',
					target,
					entry: { page: './src/page.js' },
					output: { path: join(root, path), filename: '[name].[contenthash:8].js' },
					// The page's chunks split out what it shares, and its runtime, which a worker could not load.
					optimization: {
						minimize: false,
						splitChunks: { chunks: 'all', minSize: 0 },
						runtimeChunk: 'single',
					},
					plugins: [new OctaneRspackPlugin({ parallel: false, dataWorker: './src/worker.js' })],
				},
				capture,
			);
		// A watch rebuild sees a file added to the directory the worker imports from.
		const watched = await build('web', 'dist-client', (stats) => [
			...stats.compilation.contextDependencies,
		]);
		expect(watched).toContain(realpathSync(join(root, 'src/lazy')));
		await build('node', 'dist-server');

		// A worker has no document to load a chunk into, so its imports, static
		// and dynamic, are in the file.
		const messages: unknown[] = [];
		runInNewContext(readFileSync(join(root, 'dist-client/_octane/data-worker.js'), 'utf8'), {
			self: { postMessage: (message: unknown) => messages.push(message) },
		});
		await vi.waitFor(() => expect(messages).toEqual([['loaded', 'loaded in the worker']]));
		expect(existsSync(join(root, 'dist-server/_octane'))).toBe(false);
	});

	it('types the data worker’s modules with the page compiler’s `textTypes` project', async () => {
		write(
			root,
			'src/label.tsrx',
			'export function label(value: string): string {\n\treturn `[${value}]`;\n}\n',
		);
		write(
			root,
			'src/worker.js',
			"import { label } from './label.tsrx';\nself.postMessage(label('typed'));\n",
		);
		write(root, 'src/page.js', 'globalThis.pageRan = true;\n');
		const tsconfig = write(
			root,
			'tsconfig.json',
			JSON.stringify({
				compilerOptions: { strict: true, module: 'ESNext', moduleResolution: 'Bundler', types: [] },
				include: ['src/**/*'],
			}),
		);
		await compile({
			context: root,
			mode: 'production',
			target: 'web',
			entry: { page: './src/page.js' },
			output: { path: join(root, 'dist-typed-worker'), filename: '[name].js' },
			optimization: { minimize: false },
			plugins: [
				new OctaneRspackPlugin({
					parallel: false,
					dataWorker: './src/worker.js',
					textTypes: { tsconfig },
				}),
			],
		});
		const messages: unknown[] = [];
		runInNewContext(readFileSync(join(root, 'dist-typed-worker/_octane/data-worker.js'), 'utf8'), {
			self: { postMessage: (message: unknown) => messages.push(message) },
		});
		expect(messages).toEqual(['[typed]']);
	});

	/**
	 * Build `src/page.js`, whose `module worker` and `module sharedWorker` calls
	 * return the message they would post instead of posting it, and which
	 * records where it starts each host. Returns the page as it ran and the
	 * call it makes on each built host: `call`, or `tally` on the shared one.
	 */
	async function buildWorkerPage(
		outputPath: string,
		config: Record<string, unknown> = {},
		build: (config: Record<string, unknown>) => Promise<any> = compile,
	) {
		write(
			root,
			'node_modules/octane/worker-rpc.cjs',
			'exports.__setWorkerHost = (url) => (globalThis.host = url);\n' +
				'exports.__setSharedWorkerHost = (url, ...dataHost) => Object.assign(globalThis, { sharedHost: url, dataHost });\n' +
				'exports.__workerCall = exports.__sharedWorkerCall = (url, name, args) => [1, url, name, args, -1];\n' +
				'exports.__restartWorker = exports.__restartSharedWorker = () => {};\n',
		);
		const manifest = join(root, 'node_modules/octane/package.json');
		const octanePackage = JSON.parse(readFileSync(manifest, 'utf8'));
		octanePackage.exports['./internal/worker-rpc'] = './worker-rpc.cjs';
		writeFileSync(manifest, JSON.stringify(octanePackage));
		const stats = await build({
			context: root,
			mode: 'production',
			target: 'web',
			entry: './src/page.js',
			// The worker host imports Octane's own TypeScript source.
			resolve: { extensionAlias: { '.js': ['.ts', '.js'] } },
			// The host is served from the public path, as the page's chunks are.
			output: { path: outputPath, filename: 'page.[contenthash:8].js', publicPath: '/app/' },
			optimization: { minimize: false },
			plugins: [new OctaneRspackPlugin({ parallel: false, hmr: false })],
			...config,
		});
		const [file] = stats.toJson({ all: false, entrypoints: true }).entrypoints.main.assets;
		const page: {
			call?: (value: number) => unknown;
			tally?: (value: number) => unknown;
			host?: string;
			sharedHost?: string;
			dataHost?: string[];
			self?: unknown;
		} = {};
		// A hot page's runtime names its global `self`, as a browser's does.
		page.self = page;
		runInNewContext(readFileSync(join(outputPath, file.name), 'utf8'), page);
		/** The host as it runs, which records where a call from its blocks starts a worker. */
		const worker: { self?: unknown; host?: string } = {};
		/** Run the host the page starts, under the public path, and make the page's call on it. */
		const call = async (value: number, shared = false) => {
			let deliver!: (event: { data: unknown }) => void;
			const replies: unknown[] = [];
			worker.self = {
				addEventListener: (_type: string, listener: typeof deliver) => (deliver = listener),
				postMessage: (message: unknown) => replies.push(message),
				location: { href: `https://app.test${page.host}` },
			};
			const path = shared ? page.sharedHost! : page.host!;
			runInNewContext(readFileSync(join(outputPath, path.slice('/app/'.length)), 'utf8'), worker);
			deliver({ data: (shared ? page.tally : page.call)!(value) });
			// [call id, RESOLVED, value]
			await vi.waitFor(() => expect(replies).toHaveLength(1));
			return replies[0];
		};
		return {
			page: file.name as string,
			host: page.host!,
			sharedHost: page.sharedHost,
			dataHost: page.dataHost,
			call,
			worker,
		};
	}

	const callingPage = (block: string) =>
		`import { call } from '${block}?octane-worker';\nglobalThis.call = call;\n`;
	const tallyBlock = (label: string) =>
		`module sharedWorker {\n\texport function tally(value: number) {\n\t\treturn '${label} ' + value;\n\t}\n}\n`;
	const callingBoth = (block: string) =>
		`${callingPage(block)}import { tally } from './tally.tsrx?octane-shared-worker';\nglobalThis.tally = tally;\n`;

	it('builds `module sharedWorker` blocks into a host of their own, named by its content', async () => {
		write(
			root,
			'src/block.tsrx',
			'module worker {\n\texport function call(value: number) {\n\t\treturn value * 2;\n\t}\n}\n',
		);
		write(root, 'src/tally.tsrx', tallyBlock('shared'));
		write(root, 'src/page.js', callingBoth('./block.tsrx'));
		const built = await buildWorkerPage(join(root, 'dist-shared'));
		expect(built.host).toMatch(/^\/app\/_octane\/worker-[0-9a-f]{8}\.js$/);
		expect(built.sharedHost).toMatch(/^\/app\/_octane\/shared-worker-[0-9a-f]{8}\.js$/);
		expect(await built.call(21)).toEqual([1, 0, 42]);
		expect(await built.call(1, true)).toEqual([1, 0, 'shared 1']);

		// Only a change to a shared block's code renames the shared host.
		write(root, 'src/tally.tsrx', tallyBlock('changed'));
		const changed = await buildWorkerPage(join(root, 'dist-shared-changed'));
		expect(changed.host).toBe(built.host);
		expect(changed.sharedHost).not.toBe(built.sharedHost);
		expect(await changed.call(1, true)).toEqual([1, 0, 'changed 1']);
	});

	it('serves `module sharedWorker` calls from the data worker, ahead of it, for its own build alone', async () => {
		write(
			root,
			'src/tally.tsrx',
			"module sharedWorker {\n\tself.ran?.push('tally');\n\texport function tally(value: number) {\n\t\treturn 'shared ' + value;\n\t}\n}\n",
		);
		write(
			root,
			'src/page.js',
			"import { tally } from './tally.tsrx?octane-shared-worker';\nglobalThis.tally = tally;\n",
		);
		// As a data owner does, it answers every message on each port it hears.
		write(
			root,
			'src/worker.js',
			"self.ran.push('data worker');\n" +
				"self.addEventListener('connect', ({ ports: [port] }) => {\n" +
				"\tport.addEventListener('message', () => port.postMessage({ t: 'retired' }));\n" +
				'\tport.start();\n' +
				'});\n',
		);
		const outputPath = join(root, 'dist-shared-data');
		const built = await buildWorkerPage(outputPath, {
			plugins: [
				new OctaneRspackPlugin({
					parallel: false,
					hmr: false,
					dataWorker: './src/worker.js',
					sharedWorkerHost: 'dataWorker',
				}),
			],
		});
		const [dataWorker, build] = built.dataHost!;
		expect(dataWorker).toBe('/app/_octane/data-worker.js');
		// The build's own host, for tabs the data worker refuses.
		expect(built.sharedHost).toMatch(/^\/app\/_octane\/shared-worker-[0-9a-f]{8}\.js$/);
		expect(await built.call(1, true)).toEqual([1, 0, 'shared 1']);

		const ran: string[] = [];
		const connect: Array<(event: { ports: MessagePort[] }) => void> = [];
		const self = {
			onconnect: null,
			ran,
			addEventListener: (type: string, listener: (typeof connect)[number]) =>
				type === 'connect' && connect.push(listener),
		};
		runInNewContext(readFileSync(join(outputPath, dataWorker!.slice('/app/'.length)), 'utf8'), {
			self,
			crypto,
			navigator,
			DOMException,
		});
		const joinWorker = (build: string) => {
			const { port1, port2 } = new MessageChannel();
			for (const listener of connect) listener({ ports: [port2] });
			const reply = new Promise((resolve) => (port1.onmessage = ({ data }) => resolve(data)));
			port1.postMessage(['octane-shared-worker', build]);
			return { port: port1, reply };
		};
		expect(await joinWorker('another build').reply).toBe(false);
		const tab = joinWorker(build!);
		expect(await tab.reply).toMatch(/^octane-shared-worker:/);
		expect(ran).toEqual(['data worker']);

		// The tab's calls, which the worker serves while the tab holds its lock.
		const page = `octane-shared-worker-page:${crypto.randomUUID()}`;
		let leave!: () => void;
		await new Promise<void>((held) =>
			navigator.locks.request(page, () => {
				held();
				return new Promise<void>((resolve) => (leave = resolve));
			}),
		);
		const calls = new MessageChannel();
		const reply = new Promise((resolve) => (calls.port1.onmessage = ({ data }) => resolve(data)));
		tab.port.postMessage([page, calls.port2], [calls.port2]);
		// [call id, block, export, arguments, context]
		calls.port1.postMessage([1, 'src/tally.tsrx', 'tally', [2], -1]);
		expect(await reply).toEqual([1, 0, 'shared 2']);
		expect(ran).toEqual(['data worker', 'tally']);
		leave();
		for (const port of [tab.port, calls.port1]) port.close();
	});

	it('needs a data worker to serve `module sharedWorker` calls from', () => {
		expect(() => new OctaneRspackPlugin({ sharedWorkerHost: 'dataWorker' })).toThrow(
			"`sharedWorkerHost: 'dataWorker'` needs `dataWorker` or `dataClient`",
		);
		expect(
			() =>
				new OctaneRspackPlugin({ dataWorker: './w.js', sharedWorkerHost: 'page' as 'dataWorker' }),
		).toThrow(TypeError);
	});

	it('serves a page call to a `module worker` block whose path goes through a symlink', async () => {
		// The page's call and the worker host each name the block; Rspack keeps the
		// symlinked path when `resolve.symlinks` is off, and the names must agree.
		write(
			root,
			'shared/block.tsrx',
			'module worker {\n\texport function call(value: number) {\n\t\treturn value * 2;\n\t}\n}\n',
		);
		symlinkSync(join(root, 'shared'), join(root, 'src/linked'), 'dir');
		write(root, 'src/page.js', callingPage('./linked/block.tsrx'));
		const built = await buildWorkerPage(join(root, 'dist-symlinked-block'), {
			resolve: { symlinks: false, extensionAlias: { '.js': ['.ts', '.js'] } },
		});
		expect(await built.call(21)).toEqual([1, 0, 42]);
	});

	it('starts a `module worker` block’s call to another file’s block from the worker it runs in', async () => {
		write(
			root,
			'src/inner.tsrx',
			'module worker {\n\texport function inner(value: number) {\n\t\treturn value + 1;\n\t}\n}\n',
		);
		write(
			root,
			'src/outer.tsrx',
			"module worker {\n\timport { inner } from './inner.tsrx?octane-worker';\n\texport function call(value: number) {\n\t\treturn inner(value);\n\t}\n}\n",
		);
		write(root, 'src/page.js', callingPage('./outer.tsrx'));
		const built = await buildWorkerPage(join(root, 'dist-nested'));
		expect(await built.call(1)).toEqual([1, 0, [1, 'src/inner.tsrx', 'inner', [1], -1]]);
		expect(built.worker.host).toBe(`https://app.test${built.host}`);
	});

	it('names the `module worker` host by its content, so it can be cached as immutable', async () => {
		const build = async (label: string, outputPath: string) => {
			write(
				root,
				'src/block.tsrx',
				`module worker {\n\texport function call(value: number) {\n\t\treturn '${label} ' + value;\n\t}\n}\n`,
			);
			write(root, 'src/page.js', callingPage('./block.tsrx'));
			return buildWorkerPage(join(root, outputPath), { optimization: { minimize: true } });
		};
		const first = await build('first', 'dist-first');
		expect(first.host).toMatch(/^\/app\/_octane\/worker-[0-9a-f]{8}\.js$/);
		expect(await first.call(1)).toEqual([1, 0, 'first 1']);

		// A change to the block's code renames the host, and the page, which
		// names the host, so a cached page never starts a host a deploy removed.
		const second = await build('second', 'dist-second');
		expect(second.host).not.toBe(first.host);
		expect(second.page).not.toBe(first.page);
		expect(await second.call(2)).toEqual([1, 0, 'second 2']);

		// The same code keeps the names, so a deploy keeps what browsers cached.
		const again = await build('first', 'dist-again');
		expect([again.page, again.host]).toEqual([first.page, first.host]);
	});

	it('keeps the `module worker` host’s path in a hot build, which hot updates restart it from', async () => {
		write(
			root,
			'src/block.tsrx',
			'module worker {\n\texport function call(value: number) {\n\t\treturn value + 1;\n\t}\n}\n',
		);
		write(root, 'src/tally.tsrx', tallyBlock('shared'));
		write(root, 'src/page.js', callingBoth('./block.tsrx'));
		// As `rspack serve` builds: watching, with hot updates applied to the
		// compiler, not listed in its plugins.
		const serve = (config: Record<string, unknown>) => {
			const compiler = rspack(config as any) as any;
			new rspack.HotModuleReplacementPlugin().apply(compiler);
			return new Promise<any>((resolve, reject) => {
				const watching = compiler.watch({}, (error: Error | null, stats: any) =>
					watching.close(() =>
						error || stats.hasErrors()
							? reject(error ?? new Error(stats.toString({ all: false, errors: true })))
							: resolve(stats),
					),
				);
			});
		};
		const outputPath = join(root, 'dist-watch');
		const built = await buildWorkerPage(
			outputPath,
			{
				output: { path: outputPath, filename: 'page.js', publicPath: '/app/' },
				plugins: [new OctaneRspackPlugin({ parallel: false })],
			},
			serve,
		);
		expect(built.host).toBe('/app/_octane/worker.js');
		expect(built.sharedHost).toBe('/app/_octane/shared-worker.js');
		expect(await built.call(1)).toEqual([1, 0, 2]);
		expect(await built.call(1, true)).toEqual([1, 0, 'shared 1']);
	});

	it('preserves the worker across a page rebuild and restarts once for a worker-only edit', async () => {
		const manifest = join(root, 'node_modules/octane/package.json');
		const octanePackage = JSON.parse(readFileSync(manifest, 'utf8'));
		octanePackage.exports['./internal/worker-rpc'] = './worker-rpc.cjs';
		writeFileSync(manifest, JSON.stringify(octanePackage));
		write(
			root,
			'node_modules/octane/worker-rpc.cjs',
			'let restarts = 0;\n' +
				'exports.__setWorkerHost = exports.__setCrossOriginWorkerHost = () => {};\n' +
				'exports.__restartWorker = () => restarts++; exports.restarts = () => restarts;\n',
		);
		write(root, 'src/a.tsrx', 'module worker { export function counter() { return 1; } }');
		write(root, 'src/b.tsrx', 'module worker { export function second() { return 2; } }');
		const workerDependency = write(root, 'src/value.js', 'export const value = 3;');
		write(
			root,
			'src/c.tsrx',
			"module worker { import { value } from './value.js'; export function third() { return value; } }",
		);
		const pageOnly = write(root, 'src/page-only.cjs', 'module.exports = 1;');
		write(
			root,
			'src/entry.cjs',
			`require('./a.tsrx?octane-worker-url');
require('./b.tsrx?octane-worker-url');
require('./c.tsrx?octane-worker-url');
exports.restarts = require('octane/internal/worker-rpc').restarts;
exports.page = () => require('./page-only.cjs');
module.hot.accept('./page-only.cjs', () => require('./page-only.cjs'));
exports.update = () => module.hot.check(true);
`,
		);
		const outputPath = join(root, 'dist-worker-hmr');
		const compiler = rspack({
			context: root,
			mode: 'development',
			target: 'node',
			devtool: false,
			entry: './src/entry.cjs',
			resolve: { extensionAlias: { '.js': ['.ts', '.js'] } },
			output: { path: outputPath, filename: 'entry.cjs', library: { type: 'commonjs2' } },
			plugins: [
				new rspack.HotModuleReplacementPlugin(),
				new OctaneRspackPlugin({ environment: 'client', parallel: false }),
			],
		})!;
		const build = (file?: string) =>
			new Promise<void>((resolve, reject) => {
				compiler.run(
					(error, stats) => {
						if (error) reject(error);
						else if (stats?.hasErrors())
							reject(new Error(stats.toString({ all: false, errors: true })));
						else resolve();
					},
					{ modifiedFiles: file ? new Set([realpathSync(file)]) : undefined },
				);
			});
		try {
			await build();
			const entry = createRequire(import.meta.url)(join(outputPath, 'entry.cjs'));
			expect(entry.page()).toBe(1);
			expect(entry.restarts()).toBe(0);
			const host = join(outputPath, '_octane/worker.js');
			const initialHost = readFileSync(host, 'utf8');

			writeFileSync(pageOnly, 'module.exports = 2;');
			await build(pageOnly);
			await entry.update();
			expect(entry.page()).toBe(2);
			expect(readFileSync(host, 'utf8')).toBe(initialHost);
			expect(entry.restarts()).toBe(0);

			writeFileSync(workerDependency, 'export const value = 4;');
			await build(workerDependency);
			await entry.update();
			expect(readFileSync(host, 'utf8')).not.toBe(initialHost);
			expect(entry.restarts()).toBe(1);

			writeFileSync(pageOnly, 'module.exports = 3;');
			await build(pageOnly);
			await entry.update();
			expect(entry.page()).toBe(3);
			expect(entry.restarts()).toBe(1);
		} finally {
			await new Promise<void>((resolve, reject) =>
				compiler.close((error) => (error ? reject(error) : resolve())),
			);
		}
	}, 30_000);

	it('restarts a worker host on a hot update only when it reaches that host’s code', async () => {
		// The page's runtime counts the restarts its `?octane-worker-url` and
		// `?octane-shared-worker-url` modules ask for, and a call answers with the
		// count when it was made: the worker it reached. It also records each
		// build of the shared blocks it names to the data worker.
		write(
			root,
			'node_modules/octane/worker-rpc.cjs',
			'exports.__setWorkerHost = () => {};\n' +
				'exports.__setSharedWorkerHost = (url, dataWorker, build) => (globalThis.builds = [build]);\n' +
				'exports.__workerCall = () => globalThis.workerRestarts;\n' +
				'exports.__sharedWorkerCall = () => globalThis.sharedRestarts;\n' +
				'exports.__restartWorker = () => globalThis.workerRestarts++;\n' +
				'exports.__restartSharedWorker = (build) => (globalThis.sharedRestarts++, globalThis.builds.push(build));\n',
		);
		const manifest = join(root, 'node_modules/octane/package.json');
		const octanePackage = JSON.parse(readFileSync(manifest, 'utf8'));
		octanePackage.exports['./internal/worker-rpc'] = './worker-rpc.cjs';
		writeFileSync(manifest, JSON.stringify(octanePackage));
		const block = (result: string) =>
			"module worker {\n\timport { label } from './shared.js';\n\n" +
			`\texport function describe() {\n\t\treturn ${result};\n\t}\n}\n`;
		write(root, 'src/block.tsrx', block('label'));
		write(root, 'src/shared.js', "export const label = 'one';\n");
		write(root, 'src/page-only.js', "export const title = 'one';\n");
		write(root, 'src/tally.tsrx', tallyBlock('one'));
		write(root, 'src/worker.js', 'self.ran = true;\n');
		write(
			root,
			'src/page.js',
			"import { describe } from './block.tsrx?octane-worker';\n" +
				"import { tally } from './tally.tsrx?octane-shared-worker';\n" +
				"import { label } from './shared.js';\n" +
				"import { title } from './page-only.js';\n" +
				'globalThis.page = { label, title, worker: describe(), shared: tally(1) };\n',
		);
		write(
			root,
			'src/entry.cjs',
			"require('./page.js');\n" +
				"module.hot.accept('./page.js', () => require('./page.js'));\n" +
				'exports.update = () => module.hot.check(true);\n',
		);
		const compiler = rspack({
			context: root,
			mode: 'development',
			// Node loads hot updates from disk; the plugin builds for the page as on `web`.
			target: 'node',
			entry: './src/entry.cjs',
			devtool: false,
			// The worker host imports Octane's own TypeScript source.
			resolve: { extensionAlias: { '.js': ['.ts', '.js'] } },
			output: {
				path: join(root, 'dist-worker-hmr'),
				filename: 'entry.cjs',
				publicPath: '/',
				library: { type: 'commonjs2' },
			},
			plugins: [
				new OctaneRspackPlugin({
					parallel: false,
					environment: 'client',
					dataWorker: './src/worker.js',
					sharedWorkerHost: 'dataWorker',
				}),
			],
		})!;
		// As `rspack serve` applies it, outside the configured plugins.
		new rspack.HotModuleReplacementPlugin().apply(compiler);
		const build = (file?: string) =>
			new Promise<void>((resolve, reject) =>
				compiler.run(
					(error, stats) => {
						if (error) reject(error);
						else if (stats?.hasErrors())
							reject(new Error(stats.toString({ all: false, errors: true })));
						else resolve();
					},
					{ modifiedFiles: file ? new Set([realpathSync(file)]) : undefined },
				),
			);
		const page = () => (globalThis as any).page;
		let entry: { update: () => Promise<unknown> };
		/** The restarts of the dedicated and the shared host once `file` holds `content`. */
		const edit = async (file: string, content: string) => {
			await build(write(root, file, content));
			await entry.update();
			return [(globalThis as any).workerRestarts, (globalThis as any).sharedRestarts];
		};
		try {
			await build();
			Object.assign(globalThis, { workerRestarts: 0, sharedRestarts: 0 });
			entry = createRequire(import.meta.url)(join(root, 'dist-worker-hmr/entry.cjs'));
			expect(page().title).toBe('one');

			// A page-only edit leaves the workers, and their module state, running.
			expect(await edit('src/page-only.js', "export const title = 'two';\n")).toEqual([0, 0]);
			expect(page().title).toBe('two');
			// A module the page and the block share updates both, and the page's call
			// as the update re-runs it reaches the new worker.
			expect(await edit('src/shared.js', "export const label = 'two';\n")).toEqual([1, 0]);
			expect(page()).toMatchObject({ label: 'two', worker: 1, shared: 0 });
			// An edit only the worker's code sees.
			expect(await edit('src/block.tsrx', block('label.toUpperCase()'))).toEqual([2, 0]);
			// An edit to a shared block restarts only the shared worker.
			expect((globalThis as any).builds).toEqual([expect.any(String)]);
			const [first] = (globalThis as any).builds;
			const dataWorker = () =>
				readFileSync(join(root, 'dist-worker-hmr/_octane/data-worker.js'), 'utf8');
			expect(dataWorker()).toContain(JSON.stringify(first));
			expect(await edit('src/tally.tsrx', tallyBlock('two'))).toEqual([2, 1]);
			// The new code has a new name, which the data worker built with it
			// serves, and which the page names from now on.
			expect((globalThis as any).builds).toEqual([first, expect.any(String)]);
			const [, next] = (globalThis as any).builds;
			expect(next).not.toBe(first);
			expect(dataWorker()).toContain(JSON.stringify(next));
			expect(await edit('src/page-only.js', "export const title = 'three';\n")).toEqual([2, 1]);
			expect((globalThis as any).builds).toEqual([first, next]);
		} finally {
			Reflect.deleteProperty(globalThis, 'page');
			Reflect.deleteProperty(globalThis, 'builds');
			Reflect.deleteProperty(globalThis, 'workerRestarts');
			Reflect.deleteProperty(globalThis, 'sharedRestarts');
			await new Promise<void>((resolve, reject) =>
				compiler.close((error) => (error ? reject(error) : resolve())),
			);
		}
	});

	it('types `?server` imports through a generated declaration, warning when two share a file name', async () => {
		const owner = (name: string) =>
			`module server {\n\texport async function ${name}(id: string) {\n\t\treturn id;\n\t}\n}\n`;
		write(root, 'src/routes/thread.tsrx', owner('loadThread'));
		write(
			root,
			'src/routes/thread.route.ts',
			"export { loadThread } from './thread.tsrx?server';\n",
		);
		const build = (name: string) =>
			compile({
				context: root,
				mode: 'development',
				target: 'web',
				entry: './src/index.js',
				output: { path: join(root, `dist-${name}`), filename: 'bundle.js' },
				plugins: [new OctaneRspackPlugin({ parallel: false })],
			});
		const declaration = join(root, 'src/serverImports.gen.d.ts');

		// TypeScript reads the declaration whether or not the build reaches the import.
		await build('typed');
		expect(readFileSync(declaration, 'utf8')).toContain(
			"declare module '*/thread.tsrx?server' {\n\tconst server: import('./routes/thread.tsrx')._$_server_$_;",
		);

		write(root, 'src/archive/thread.tsrx', owner('loadArchived'));
		write(
			root,
			'src/archive/thread.route.ts',
			"export { loadArchived } from './thread.tsrx?server';\n",
		);
		const warnings = (await build('collision')).toJson({ all: false, warnings: true }).warnings;
		expect(warnings.map((warning: { message: string }) => warning.message)).toEqual([
			expect.stringContaining('src/archive/thread.tsrx and src/routes/thread.tsrx'),
		]);
		expect(readFileSync(declaration, 'utf8')).not.toContain('*/thread.tsrx?server');
	});

	it('retains Lynx worklet feature installation through a production re-export', async () => {
		const lynxPackage = join(repositoryRoot, 'packages/lynx');
		const featureEntry = join(lynxPackage, 'src/core/main-thread-worklet-feature.ts');
		mkdirSync(join(root, 'node_modules/@octanejs'), { recursive: true });
		symlinkSync(lynxPackage, join(root, 'node_modules/@octanejs/lynx'), 'dir');
		write(
			root,
			'src/lynx-worklet-re-export.js',
			`import { runOnMainThread } from '@octanejs/lynx/main-worklets';
import { subscribeLynxMainThreadWorkletFeature } from ${JSON.stringify(featureEntry)};
globalThis.${lynxWorkletHelperGlobal} = runOnMainThread;
subscribeLynxMainThreadWorkletFeature(() => { globalThis.${lynxWorkletFeatureGlobal} = true; });
`,
		);
		const outputPath = join(root, 'dist-lynx-worklet-re-export');
		await compile({
			context: root,
			mode: 'production',
			target: 'node',
			entry: './src/lynx-worklet-re-export.js',
			resolve: { extensionAlias: { '.js': ['.ts', '.js'] } },
			module: {
				rules: [
					{
						test: /\.ts$/,
						use: [
							{
								loader: 'builtin:swc-loader',
								options: { jsc: { parser: { syntax: 'typescript' } } },
							},
						],
					},
				],
			},
			optimization: { minimize: true },
			output: { path: outputPath, filename: 'bundle.cjs' },
		});

		await import(`${pathToFileURL(join(outputPath, 'bundle.cjs')).href}?worklet-feature`);

		expect(globalThis[lynxWorkletHelperGlobal as keyof typeof globalThis]).toBeTypeOf('function');
		expect(globalThis[lynxWorkletFeatureGlobal as keyof typeof globalThis]).toBe(true);
	});

	function installRealProfileFixture(includeRawBinding: boolean) {
		rmSync(join(root, 'node_modules/octane'), { recursive: true, force: true });
		symlinkSync(join(repositoryRoot, 'packages/octane'), join(root, 'node_modules/octane'), 'dir');
		write(
			root,
			'src/ProfileBundleProbe.tsrx',
			`import { memo, useState } from 'octane';

const MemoLeaf = memo(function MemoLeaf(props: { value: number }) {
	return <span>{props.value as string}</span>;
});

export function ProfileBundleProbe() @{
	const [count] = useState(0);
	<MemoLeaf value={count} />
}
`,
		);
		write(
			root,
			'src/index.js',
			`import { Children } from 'octane';
import { ProfileBundleProbe } from './ProfileBundleProbe.tsrx';

globalThis.${runGlobal} = (globalThis.${runGlobal} || 0) + 1;
export { ProfileBundleProbe };
try {
	Children.only(null);
} catch (error) {
	globalThis.${productionErrorGlobal} = error instanceof Error ? error.message : String(error);
}
${includeRawBinding ? "export { Raw } from '@fixture/raw';" : ''}
`,
		);
	}

	async function buildRealRuntime(
		profile: boolean,
		target: 'web' | 'node' = 'web',
		includeRawBinding = false,
	) {
		installRealProfileFixture(includeRawBinding);
		const mode = `${target}-${profile ? 'profile' : 'normal'}`;
		const outputPath = join(root, `dist-real-${mode}`);
		await compile({
			context: root,
			mode: 'production',
			target,
			entry: './src/index.js',
			resolve: { extensionAlias: { '.js': ['.ts', '.js'] } },
			optimization: { minimize: true },
			output: { path: outputPath, filename: 'bundle.cjs' },
			plugins: [new OctaneRspackPlugin({ profile })],
		});
		const file = join(outputPath, 'bundle.cjs');
		return { code: readFileSync(file, 'utf8'), file };
	}

	it('renders and navigates public router links in a browser bundle', async () => {
		installRealProfileFixture(false);
		mkdirSync(join(root, 'node_modules/@octanejs'), { recursive: true });
		symlinkSync(
			join(repositoryRoot, 'packages/tanstack-router'),
			join(root, 'node_modules/@octanejs/tanstack-router'),
			'dir',
		);
		write(
			root,
			'src/index.js',
			`
import { createElement, createRoot, flushSync } from 'octane';
import { Link, createLink, createRootRoute, createRoute, createRouter, createMemoryHistory, RouterProvider } from '@octanejs/tanstack-router';
const CustomLink = createLink((props) => createElement('a', props, props.children));
const routeTree = createRootRoute({component: () => createElement('nav', null,
  createElement(Link, {to:'/about'}, 'About'),
  createElement(CustomLink, {to:'/'}, 'Home'))});
routeTree.addChildren([createRoute({getParentRoute:()=>routeTree,path:'/about'})]);
const router = createRouter({routeTree,history:createMemoryHistory({initialEntries:['/']}),isServer:false});
globalThis.bundledLink = (async () => {
  await router.load();
  const root = createRoot(document.getElementById('root'));
  flushSync(() => root.render(createElement(RouterProvider, {router})));
  return {router,root};
})();`,
		);
		const output = join(root, 'dist-router-link');
		await compile({
			context: root,
			mode: 'development',
			target: 'web',
			entry: './src/index.js',
			resolve: { extensionAlias: { '.js': ['.ts', '.js'] } },
			optimization: { minimize: false },
			output: { path: output, filename: 'bundle.js' },
			plugins: [new OctaneRspackPlugin({ parallel: false })],
		});
		const browser = new JSDOM('<div id="root"></div>', {
			url: 'https://router.test/',
			runScripts: 'outside-only',
		});
		try {
			browser.window.eval(readFileSync(join(output, 'bundle.js'), 'utf8'));
			const mounted = await (browser.window as any).bundledLink;
			try {
				const links = browser.window.document.querySelectorAll('a');
				expect([...links].map((link) => [link.getAttribute('href'), link.textContent])).toEqual([
					['/about', 'About'],
					['/', 'Home'],
				]);
				links[0]!.dispatchEvent(
					new browser.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }),
				);
				await vi.waitFor(() => expect(mounted.router.state.location.pathname).toBe('/about'));
			} finally {
				mounted.root.unmount();
			}
		} finally {
			browser.window.close();
		}
	});

	it('builds client and server graphs with maps, raw dependencies, and one target runtime', async () => {
		for (const [environment, target, runtimeMarker, absentMarker] of [
			['client', 'web', '__octane_client_runtime__', '__octane_server_runtime__'],
			['server', 'node', '__octane_server_runtime__', '__octane_client_runtime__'],
		] as const) {
			const outputPath = join(root, `dist-${environment}`);
			await compile({
				context: root,
				mode: 'development',
				target,
				entry: './src/index.js',
				devtool: 'source-map',
				optimization: { minimize: false },
				output: { path: outputPath, filename: 'bundle.js' },
				plugins: [new OctaneRspackPlugin()],
			});

			const bundle = readFileSync(join(outputPath, 'bundle.js'), 'utf8');
			expect(bundle).toContain(runtimeMarker);
			expect(bundle).not.toContain(absentMarker);
			expect(bundle).toContain('local-tsrx');
			expect(bundle).toContain('raw-binding-output');
			const map = JSON.parse(readFileSync(join(outputPath, 'bundle.js.map'), 'utf8'));
			expect(map.sources.some((source: string) => source.includes('src/App.tsrx'))).toBe(true);
			expect(map.sources.some((source: string) => source.includes('@fixture/raw/index.tsx'))).toBe(
				true,
			);
		}
	}, 30_000);

	it('rebuilds hook ownership when a watched missing package manifest is created', async () => {
		write(
			root,
			'node_modules/octane/server.cjs',
			`exports.useState = function (...args) {
	globalThis.${slotArgumentCountGlobal} = args.length;
	return [args[0]];
};
exports.hookSlots = () => 0;
// Direct invocation has no ambient call-site slot to append.
exports.manualHook = (hook) => hook;
exports.invokeManualHook = (hook, receiver, args) => Reflect.apply(hook, receiver, args);\n`,
		);
		write(
			root,
			'src/pkg/hooks/useValue.ts',
			`import { useState } from 'octane';
export function useValue(): number { return useState(1)[0]; }\n`,
		);
		write(
			root,
			'src/index.js',
			`import { useValue } from './pkg/hooks/useValue.ts';\nuseValue();\n`,
		);

		const outputPath = join(root, 'dist-manifest-watch');
		const compiler = rspack({
			context: root,
			mode: 'development',
			target: 'node',
			entry: './src/index.js',
			optimization: { minimize: false },
			output: { path: outputPath, filename: '[fullhash].cjs' },
			plugins: [new OctaneRspackPlugin()],
		} as any) as any;
		type WatchBuild = { error: Error | null; stats?: any; modifiedFiles: Set<string> };
		const completed: WatchBuild[] = [];
		const waiting: Array<(build: WatchBuild) => void> = [];
		const watching = compiler.watch(
			{ aggregateTimeout: 20, poll: 50 },
			(error: Error, stats: any) => {
				const buildError =
					error ??
					(stats?.hasErrors()
						? new Error(
								(stats.toJson({ all: false, errors: true }).errors ?? [])
									.map((entry: any) => entry.message ?? String(entry))
									.join('\n'),
							)
						: null);
				const build = {
					error: buildError,
					stats,
					modifiedFiles: new Set<string>(compiler.modifiedFiles ?? []),
				};
				const next = waiting.shift();
				if (next) next(build);
				else completed.push(build);
			},
		);
		const nextBuild = async (modifiedFile?: string) => {
			const deadline = Date.now() + 10_000;
			for (;;) {
				const build =
					completed.shift() ??
					(await new Promise<WatchBuild>((resolve, reject) => {
						const deliver = (result: WatchBuild) => {
							clearTimeout(timeout);
							resolve(result);
						};
						const timeout = setTimeout(
							() => {
								const index = waiting.indexOf(deliver);
								if (index !== -1) waiting.splice(index, 1);
								reject(
									new Error(
										`Timed out waiting for a Rspack build${modifiedFile ? ` for ${modifiedFile}` : ''}.`,
									),
								);
							},
							Math.max(0, deadline - Date.now()),
						);
						waiting.push(deliver);
					}));
				if (build.error) throw build.error;
				if (modifiedFile === undefined || build.modifiedFiles.has(modifiedFile)) return build.stats;
			}
		};
		const loadBundle = async (stats: any) => {
			const filename = (stats.toJson({ all: false, assets: true }).assets ?? []).find(
				(asset: { name: string }) => asset.name.endsWith('.cjs'),
			)?.name;
			expect(filename).toBeTypeOf('string');
			await import(pathToFileURL(join(outputPath, filename)).href);
		};
		const hookInfo = (stats: any) =>
			getOctaneRspackBuildInfo(
				[...stats.compilation.modules].find((module: any) =>
					module.resource?.endsWith('/src/pkg/hooks/useValue.ts'),
				),
			);

		try {
			const initial = await nextBuild();
			const manifest = join(realpathSync(root), 'src/pkg/package.json');
			expect([...initial.compilation.missingDependencies]).toContain(manifest);
			expect(hookInfo(initial)).toMatchObject({ transformKind: 'slots' });
			await loadBundle(initial);
			expect(globalThis[slotArgumentCountGlobal as keyof typeof globalThis]).toBe(2);

			// Watchers may queue an unrelated rebuild before the manifest changes.
			// Keep one queued so this test cannot accidentally consume stale stats.
			await new Promise<void>((resolve, reject) =>
				watching.invalidate((error: Error | null) => (error ? reject(error) : resolve())),
			);
			const rebuild = nextBuild(manifest);
			write(
				root,
				'src/pkg/package.json',
				'{"name":"nested","octane":{"hookSlots":{"manual":["hooks"]}}}\n',
			);
			const updated = await rebuild;
			expect([...updated.compilation.fileDependencies]).toContain(manifest);
			expect(hookInfo(updated)).toMatchObject({ transformKind: 'slots' });
			await loadBundle(updated);
			expect(globalThis[slotArgumentCountGlobal as keyof typeof globalThis]).toBe(1);
		} finally {
			await new Promise<void>((resolve, reject) =>
				watching.close((error: Error | null) => (error ? reject(error) : resolve())),
			);
			await new Promise<void>((resolve, reject) =>
				compiler.close((error: Error | null) => (error ? reject(error) : resolve())),
			);
		}
	}, 30_000);

	it('transpiles TypeScript only when plugin transpilation is enabled', async () => {
		write(
			root,
			'src/typed-entry.ts',
			`const value: number = 42;\nglobalThis.${transpileGlobal} = value;\n`,
		);
		const build = async (transpile: boolean) => {
			const outputPath = join(root, `dist-transpile-${transpile}`);
			await compile({
				context: root,
				mode: 'development',
				target: 'node',
				entry: './src/typed-entry.ts',
				optimization: { minimize: false },
				output: { path: outputPath, filename: 'bundle.cjs' },
				plugins: [new OctaneRspackPlugin({ transpile })],
			});
			return join(outputPath, 'bundle.cjs');
		};

		const enabled = await build(true);
		await import(`${pathToFileURL(enabled).href}?enabled`);
		expect((globalThis as any)[transpileGlobal]).toBe(42);

		await expect(build(false)).rejects.toThrow();
	}, 30_000);

	it('runs standard class and field decorators in a `.tsrx` module', async () => {
		write(
			root,
			'src/decorated.tsrx',
			`function label(_: unknown, context: ClassDecoratorContext) {
	context.addInitializer(function (this: any) { this.label = context.kind; });
}
function double(_: undefined, context: ClassFieldDecoratorContext) {
	return (value: number) => (context.kind === 'field' ? value * 2 : value);
}
@label
class Model { static label = 'pending'; @double count = 21; }
globalThis.${transpileGlobal} = [Model.label, new Model().count];
`,
		);
		const outputPath = join(root, 'dist-decorators');
		await compile({
			context: root,
			mode: 'development',
			target: 'node',
			entry: './src/decorated.tsrx',
			output: { path: outputPath, filename: 'bundle.cjs' },
			plugins: [new OctaneRspackPlugin()],
		});
		await import(pathToFileURL(join(outputPath, 'bundle.cjs')).href);
		expect((globalThis as any)[transpileGlobal]).toEqual(['class', 42]);
	}, 30_000);

	it('builds one source with layer-specific compiler and runtime identities', async () => {
		for (const [name, marker] of [
			['background', 'background-runtime-marker'],
			['main', 'main-runtime-marker'],
		] as const) {
			write(
				root,
				`node_modules/@fixture/${name}-runtime/package.json`,
				JSON.stringify({
					name: `@fixture/${name}-runtime`,
					type: 'module',
					exports: './index.js',
				}) + '\n',
			);
			write(
				root,
				`node_modules/@fixture/${name}-runtime/index.js`,
				`export const runtimeMarker = '${marker}';\n`,
			);
			write(
				root,
				`src/${name}-renderer.js`,
				readFileSync(join(root, 'node_modules/@fixture/object-renderer/index.js'), 'utf8').replace(
					'client-object-renderer',
					`${name}-renderer-marker`,
				),
			);
		}
		write(root, 'src/Layered.tsrx', `export function Layered() @{ <item /> }\n`);
		write(root, 'src/runtime-marker.js', `export { runtimeMarker } from 'octane';\n`);
		for (const name of ['background', 'main']) {
			write(
				root,
				`src/${name}.js`,
				`export { Layered } from './Layered.tsrx';\nexport { runtimeMarker } from './runtime-marker.js';\n`,
			);
		}

		const outputPath = join(root, 'dist-layers');
		const stats = await compile({
			context: root,
			mode: 'development',
			target: 'web',
			experiments: { layers: true },
			entry: {
				background: { import: './src/background.js', layer: 'octane:background' },
				main: { import: './src/main.js', layer: 'octane:main-thread' },
			},
			optimization: { minimize: false },
			output: { path: outputPath, filename: '[name].js' },
			plugins: [
				new OctaneRspackPlugin({
					runtime: '@fixture/background-runtime',
					renderers: {
						registry: { object: '/src/background-renderer.js' },
						default: 'object',
					},
					universalRuntime: { runtime: 'object', thread: 'background' },
					layerSpecializations: {
						'octane:main-thread': {
							runtime: '@fixture/main-runtime',
							renderers: {
								registry: { object: '/src/main-renderer.js' },
								default: 'object',
							},
							universalRuntime: { runtime: 'object', thread: 'main-thread' },
						},
					},
				}),
			],
		});

		const background = readFileSync(join(outputPath, 'background.js'), 'utf8');
		const main = readFileSync(join(outputPath, 'main.js'), 'utf8');
		expect(background).toContain('background-runtime-marker');
		expect(background).toContain('background-renderer-marker');
		expect(background).not.toContain('main-runtime-marker');
		expect(background).not.toContain('main-renderer-marker');
		expect(main).toContain('main-runtime-marker');
		expect(main).toContain('main-renderer-marker');
		expect(main).not.toContain('background-runtime-marker');
		expect(main).not.toContain('background-renderer-marker');

		const layeredModules = [...stats.compilation.modules]
			.map((module: any) => ({
				identifier: module.identifier?.(),
				info: getOctaneRspackBuildInfo(module),
			}))
			.filter((module) => module.identifier?.includes('src/Layered.tsrx'));
		expect(layeredModules.map((module) => module.info?.universalRuntime)).toEqual(
			expect.arrayContaining([
				{ runtime: 'object', thread: 'background' },
				{ runtime: 'object', thread: 'main-thread' },
			]),
		);
	}, 30_000);

	it('splits client-only renderer dependencies from the raw server graph with stable module identity', async () => {
		write(
			root,
			'src/object-renderer.js',
			readFileSync(join(root, 'node_modules/@fixture/object-renderer/index.js'), 'utf8'),
		);
		const scene = write(
			root,
			'src/Scene.object.tsrx',
			`import './scene-setup.js';
export const metadata = 'authored-client-metadata';
export default function Scene() @{ <group><mesh /></group> }
`,
		);
		const sceneSetup = write(
			root,
			'src/scene-setup.js',
			`globalThis.__octane_client_only_setup__ = 'authored-scene-setup';\n`,
		);
		write(
			root,
			'src/App.tsrx',
			`import { Canvas } from '@fixture/object-boundaries';
import './Scene.object.tsrx';
import Scene from './Scene.object.tsrx';
export function App() @{ <main><Canvas><Scene /></Canvas><p>after</p></main> }
`,
		);
		write(root, 'src/index.js', `export { App } from './App.tsrx';\n`);

		const renderers = {
			registry: {
				object: {
					module: '/src/object-renderer.js',
					server: 'client-only' as const,
				},
			},
			boundaries: {
				'@fixture/object-boundaries': {
					Canvas: {
						ownerRenderer: 'dom',
						childRenderer: 'object',
						prop: 'children',
						server: 'omit-child' as const,
					},
				},
			},
			rules: [{ include: 'src/**/*.object.tsrx', renderer: 'object' }],
		};
		const build = async (environment: 'client' | 'server') => {
			const outputPath = join(root, `dist-client-only-${environment}`);
			const stats = await compile({
				context: root,
				mode: 'development',
				target: environment === 'client' ? 'web' : 'node',
				entry: './src/index.js',
				optimization: { minimize: false },
				output: { path: outputPath, filename: 'bundle.js' },
				plugins: [new OctaneRspackPlugin({ renderers })],
			});
			return {
				bundle: readFileSync(join(outputPath, 'bundle.js'), 'utf8'),
				manifest: existsSync(join(outputPath, 'octane-client-references.json'))
					? JSON.parse(readFileSync(join(outputPath, 'octane-client-references.json'), 'utf8'))
					: null,
				// Snapshot native module wrappers before the compiler is collected.
				modules: [...stats.compilation.modules].map((item: any) => ({
					buildInfo: JSON.parse(JSON.stringify(item.buildInfo ?? {})),
					identifier: item.identifier?.(),
					resource: item.resource ?? item.nameForCondition?.(),
				})),
			};
		};

		const client = await build('client');
		const server = await build('server');
		const moduleFor = (modules: any[], resource: string) =>
			modules.find((item) => item.resource === resource || item.identifier?.includes(resource));
		const clientScene = moduleFor(client.modules, scene);
		const serverScene = moduleFor(server.modules, scene);
		const clientInfo = getOctaneRspackBuildInfo(clientScene)!;
		const serverInfo = getOctaneRspackBuildInfo(serverScene)!;
		const clientReference = clientInfo?.clientReference;

		expect(clientInfo).toMatchObject({
			transformKind: 'compile',
			clientReference: {
				moduleId: '/src/Scene.object.tsrx',
				renderer: 'object',
			},
		});
		expect(serverInfo).toMatchObject({
			transformKind: 'client-only-stub',
			clientReference,
		});
		expect(client.manifest).toEqual({
			version: 1,
			references: {
				[clientReference.id]: {
					moduleId: clientReference.moduleId,
					renderer: clientReference.renderer,
					chunks: ['bundle.js'],
				},
			},
		});
		expect(server.manifest).toBeNull();
		expect(moduleFor(client.modules, sceneSetup)).toBeDefined();
		expect(moduleFor(server.modules, sceneSetup)).toBeUndefined();
		expect(client.bundle).toContain('client-object-renderer');
		expect(client.bundle).toContain('authored-scene-setup');
		expect(server.bundle).not.toContain('client-object-renderer');
		expect(server.bundle).not.toContain('authored-scene-setup');
		expect(server.bundle).not.toContain('authored-client-metadata');
		expect(server.bundle).toContain('after');

		write(
			root,
			'src/App.tsrx',
			`import { Canvas } from '@fixture/object-boundaries';
import Scene from './Scene.object.tsrx';
export function App() @{ const live = Scene as unknown; <Canvas><Scene /></Canvas> }
`,
		);
		await expect(build('server')).rejects.toThrow(
			/Client-only export "default".*server: "omit-child"/s,
		);
	}, 30_000);

	it('emits parseable webpack HMR wiring when Rspack marks the loader context hot', async () => {
		const outputPath = join(root, 'dist-hmr');
		await compile({
			context: root,
			mode: 'development',
			target: 'web',
			entry: './src/index.js',
			optimization: { minimize: false },
			output: { path: outputPath, filename: 'bundle.js' },
			plugins: [new rspack.HotModuleReplacementPlugin(), new OctaneRspackPlugin()],
		});

		const bundle = readFileSync(join(outputPath, 'bundle.js'), 'utf8');
		expect(bundle).toContain('__octaneComponents');
		expect(bundle).toContain('__webpack_require__.hmrD');
	}, 30_000);

	it('reports worker compiler warnings and syntax errors through Rspack diagnostics', async () => {
		write(root, 'src/App.tsrx', `export function App() @{ <input onChange={() => {}} /> }\n`);
		const build = (name: string) =>
			compile({
				context: root,
				mode: 'development',
				target: 'web',
				entry: './src/index.js',
				optimization: { minimize: false },
				output: { path: join(root, `dist-${name}`), filename: 'bundle.js' },
				plugins: [new OctaneRspackPlugin()],
			});

		const warnings = (await build('worker-warning')).toJson({
			all: false,
			warnings: true,
		}).warnings;
		expect(warnings).toHaveLength(1);
		expect(warnings[0].message).toContain('OCTANE_NATIVE_TEXT_ONCHANGE');
		expect(warnings[0].message).toContain('/src/App.tsrx:1:');

		const invalidSource = `export function App() @{ <main>unterminated }\n`;
		const filename = write(root, 'src/App.tsrx', invalidSource);
		const compilerError = (() => {
			try {
				compileOctane(invalidSource, filename);
			} catch (error) {
				return error;
			}
			throw new Error('Expected malformed TSRX to fail compilation.');
		})();
		expect(compilerError).toBeInstanceOf(SyntaxError);
		// The loader must preserve the compiler diagnostic, regardless of which
		// supported parser produced its wording.
		await expect(build('worker-error')).rejects.toThrow((compilerError as SyntaxError).message);
	}, 30_000);

	it('erases profiling and full diagnostics from a real production bundle', async () => {
		const normal = await buildRealRuntime(false);
		for (const marker of [
			'__OCTANE_PROFILER__',
			'octane.component',
			'/src/ProfileBundleProbe.tsrx#ProfileBundleProbe',
			'Children.only expected to receive a single element child.',
			'Unknown Octane error code',
			'process.env.NODE_ENV',
		]) {
			expect(normal.code).not.toContain(marker);
		}
		expect(normal.code).toContain('https://octanejs.dev/errors/');
		await import(`${pathToFileURL(normal.file).href}?normal`);
		expect((globalThis as any)[runGlobal]).toBe(1);
		expect((globalThis as any)[profilerGlobal]).toBeUndefined();
		expect((globalThis as any)[productionErrorGlobal]).toMatch(
			/^Minified Octane error #2; visit https:\/\/octanejs\.dev\/errors\/2 /,
		);
	}, 30_000);

	it('executes one profiled runtime and deduplicates profiling imports from raw dependencies', async () => {
		const profiled = await buildRealRuntime(true, 'web', true);
		expect(profiled.code).toContain('raw-binding-output');
		expect(profiled.code).toContain('__OCTANE_PROFILER__');
		expect(profiled.code).toContain('octane.component');
		expect(profiled.code).toContain('/src/ProfileBundleProbe.tsrx#ProfileBundleProbe');
		expect(profiled.code).not.toContain('__octane_nested_profiling_runtime__');

		await import(`${pathToFileURL(profiled.file).href}?profile`);
		expect((globalThis as any)[runGlobal]).toBe(1);
		const profiler = (globalThis as any)[profilerGlobal];
		expect(profiler.getEvents()).toEqual([]);
		expect(profiler.exportTrace()).toMatchObject({ displayTimeUnit: 'ms', traceEvents: [] });
	}, 30_000);

	it('ignores profile mode in server bundles', async () => {
		const server = await buildRealRuntime(true, 'node');
		for (const marker of [
			'__OCTANE_PROFILER__',
			'octane.component',
			'/src/ProfileBundleProbe.tsrx#ProfileBundleProbe',
		]) {
			expect(server.code).not.toContain(marker);
		}
	}, 30_000);

	it.each(['client', 'server'] as const)(
		'renders imported marked children and prop slots through re-exports in %s bundles',
		async (environment) => {
			rmSync(join(root, 'node_modules/octane'), { recursive: true, force: true });
			symlinkSync(
				join(repositoryRoot, 'packages/octane'),
				join(root, 'node_modules/octane'),
				'dir',
			);
			write(
				root,
				'src/Slot.tsrx',
				`import { Children, cloneElement, descriptorChildren, propSlot } from 'octane';

function Slot(props: { children?: unknown }) {
	return cloneElement(Children.only(props.children), { class: 'cloned' });
}

export const Marked = descriptorChildren(Slot);
export default descriptorChildren(Slot);
export function Ordinary(props: { children?: unknown }) { return props.children; }

function Item(props: { input: { message: string } }) @{ <i>{props.input.message as string}</i> }
export const SlottedItem = Object.assign(Item, { Input: propSlot(Item, 'input') });
`,
			);
			write(
				root,
				'src/chain.ts',
				`import { Marked } from './Slot.tsrx'; export { Marked as ChainedSlot };\n`,
			);
			write(root, 'src/barrel.ts', `export { ChainedSlot as BarrelSlot } from './chain.ts';\n`);
			write(
				root,
				'src/default-barrel.ts',
				`import { Marked } from './Slot.tsrx'; export default Marked;
export { SlottedItem as BarrelItem } from './Slot.tsrx';
`,
			);
			write(
				root,
				'src/App.tsrx',
				`import DefaultSlot, { Marked as DirectSlot } from './Slot.tsrx';
import { BarrelSlot } from './barrel.ts';
import BarrelDefault, { BarrelItem } from './default-barrel.ts';

export function App() @{
	<main>
		<DirectSlot><button>direct</button></DirectSlot>
		<DefaultSlot><button>default</button></DefaultSlot>
		<BarrelSlot><button>barrel</button></BarrelSlot>
		<BarrelDefault><button>default barrel</button></BarrelDefault>
		<BarrelItem><BarrelItem.Input message="slot" /></BarrelItem>
	</main>
}
`,
			);
			const expected =
				'<main><button class="cloned">direct</button><button class="cloned">default</button><button class="cloned">barrel</button><button class="cloned">default barrel</button><i>slot</i></main>';
			const markedBarrel = `export { ChainedSlot as BarrelSlot } from './chain.ts';\n`;
			const ordinaryBarrel = `export { Ordinary as BarrelSlot } from './Slot.tsrx';\n`;
			write(
				root,
				'src/descriptor-entry.js',
				environment === 'client'
					? `import { createRoot } from 'octane';
import { App } from './App.tsrx';
createRoot(document.getElementById('root')).render(App, {});
globalThis.__octane_descriptor_result__ = document.getElementById('root').innerHTML;
`
					: `import { renderToString } from 'octane/server';
import { App } from './App.tsrx';
globalThis.__octane_descriptor_result__ = renderToString(App, {}).html;
`,
			);
			const outputPath = join(root, `dist-descriptor-${environment}`);
			const buildDescriptor = async (output: string) =>
				compile({
					context: root,
					mode: 'production',
					target: environment === 'client' ? 'web' : 'node',
					entry: './src/descriptor-entry.js',
					cache: {
						type: 'persistent',
						version: 'descriptor-source-v1',
						storage: {
							type: 'filesystem',
							directory: join(root, `.rspack-descriptor-cache-${environment}`),
						},
					},
					resolve: { extensionAlias: { '.js': ['.ts', '.js'] } },
					optimization: { minimize: false },
					output: { path: output, filename: 'bundle.cjs' },
					plugins: [new OctaneRspackPlugin()],
				});
			await buildDescriptor(outputPath);
			const bundlePath = join(outputPath, 'bundle.cjs');
			if (environment === 'client') {
				const renderClient = (file: string) => {
					const browser = new JSDOM('<!doctype html><div id="root"></div>', {
						runScripts: 'outside-only',
					});
					try {
						browser.window.eval(readFileSync(file, 'utf8'));
						return (browser.window as any).__octane_descriptor_result__.replace(/<!--.*?-->/g, '');
					} finally {
						browser.window.close();
					}
				};
				expect(renderClient(bundlePath)).toBe(expected);
				// A persistent build must recompile the importer when its barrel
				// retargets the name to an ordinary component, and restore it later.
				write(root, 'src/barrel.ts', ordinaryBarrel);
				const changedOutput = join(root, 'dist-descriptor-changed');
				await buildDescriptor(changedOutput);
				expect(renderClient(join(changedOutput, 'bundle.cjs'))).toBe(
					expected.replace('<button class="cloned">barrel</button>', '<button>barrel</button>'),
				);
				write(root, 'src/barrel.ts', markedBarrel);
				const restoredOutput = join(root, 'dist-descriptor-restored');
				await buildDescriptor(restoredOutput);
				expect(renderClient(join(restoredOutput, 'bundle.cjs'))).toBe(expected);
			} else {
				await import(`${pathToFileURL(bundlePath).href}?descriptor`);
				expect((globalThis as any).__octane_descriptor_result__.replace(/<!--.*?-->/g, '')).toBe(
					expected,
				);
				Reflect.deleteProperty(globalThis, '__octane_descriptor_result__');
			}
		},
		60_000,
	);

	it('invalidates persistent module caches when profiling toggles', async () => {
		const cacheDirectory = join(root, '.rspack-profile-cache');
		const build = async (profile: boolean, index: number) => {
			const outputPath = join(root, `dist-profile-cache-${index}`);
			await compile({
				name: 'profile-cache-fixture',
				context: root,
				mode: 'production',
				target: 'web',
				entry: './src/index.js',
				cache: {
					type: 'persistent',
					version: 'user-cache-v1',
					storage: { type: 'filesystem', directory: cacheDirectory },
				},
				optimization: { minimize: false },
				output: { path: outputPath, filename: 'bundle.js' },
				plugins: [new OctaneRspackPlugin({ profile })],
			});
			return readFileSync(join(outputPath, 'bundle.js'), 'utf8');
		};

		const normal = await build(false, 1);
		const profiled = await build(true, 2);
		const normalAgain = await build(false, 3);
		expect(normal).not.toContain('/src/App.tsrx#App');
		expect(profiled).toContain('/src/App.tsrx#App');
		expect(normalAgain).not.toContain('/src/App.tsrx#App');
	}, 30_000);

	it('recompiles an unchanged component after an imported text type changes', async () => {
		const component = write(
			root,
			'src/Typed.tsx',
			`/** @jsxImportSource octane */
import type { Label } from './model';
export function Typed(props: { label: Label }) { return <p>before{props.label}after</p>; }
`,
		);
		write(root, 'src/model.ts', 'export type Label = string;\n');
		write(root, 'src/text-entry.js', `export { Typed } from './Typed.tsx';\n`);
		write(root, 'src/stable-entry.js', `export const stable = 'unchanged';\n`);
		const tsconfig = write(
			root,
			'tsconfig.json',
			JSON.stringify({
				compilerOptions: {
					strict: true,
					target: 'ESNext',
					module: 'ESNext',
					moduleResolution: 'Bundler',
					jsx: 'react-jsx',
					jsxImportSource: 'octane',
					skipLibCheck: true,
					types: [],
				},
				include: ['src/**/*'],
			}),
		);
		const packageFile = join(root, 'node_modules/octane/package.json');
		const packageManifest = JSON.parse(readFileSync(packageFile, 'utf8'));
		packageManifest.exports['./jsx-runtime'] = './jsx-runtime.d.ts';
		writeFileSync(packageFile, JSON.stringify(packageManifest));
		write(
			root,
			'node_modules/octane/jsx-runtime.d.ts',
			`export namespace JSX {
	interface Element { readonly __element: unique symbol }
	interface IntrinsicElements { [name: string]: any }
}
`,
		);
		const cacheDirectory = join(root, '.rspack-text-types-cache');
		const build = async () => {
			const { code, transformKind, builtTyped, builtStable } = await compile(
				{
					name: 'text-type-import-cache',
					context: root,
					mode: 'production',
					target: 'node',
					entry: { typed: './src/text-entry.js', stable: './src/stable-entry.js' },
					optimization: { minimize: false },
					output: { path: join(root, 'dist-text-types'), filename: '[name].js' },
					cache: {
						type: 'persistent',
						version: 'user-cache-v1',
						storage: { type: 'filesystem', directory: cacheDirectory },
					},
					plugins: [new OctaneRspackPlugin({ textTypes: { tsconfig } })],
				},
				(stats) => {
					const module = [...stats.compilation.modules].find(
						(item: any) =>
							item.resource === component ||
							item.nameForCondition?.() === component ||
							item.identifier?.().includes(component),
					) as any;
					const stableModules = [...stats.compilation.modules].filter(
						(item: any) =>
							item.nameForCondition?.() === realpathSync(join(root, 'src/stable-entry.js')),
					) as any[];
					const built = new Set(
						[...stats.compilation.builtModules].map((item: any) => item.identifier()),
					);
					return {
						transformKind: getOctaneRspackBuildInfo(module)?.transformKind,
						code: module.originalSource()?.source(),
						builtTyped: built.has(module.identifier()),
						builtStable: stableModules.some((item) => built.has(item.identifier())),
					};
				},
			);
			expect(transformKind).toBe('compile');
			expect(code).toBeTypeOf('string');
			return {
				Typed: evaluateCompiledFixtureCode(String(code), component, 'server', undefined).Typed,
				builtTyped,
				builtStable,
			};
		};

		const first = await build();
		expect(first.builtTyped).toBe(true);
		expect(first.builtStable).toBe(true);
		const initialHtml = (await renderToString(first.Typed, { label: 'first' })).html.replace(
			/<!--.*?-->/g,
			'',
		);
		expect(initialHtml).toContain('beforefirstafter');
		// Exercise the boundary of the first build's static string proof to
		// distinguish it from a syntax-only build before checking invalidation.
		const { html: oldTypedHtml } = await renderToString(first.Typed, { label: true });
		expect(oldTypedHtml.replace(/<!--.*?-->/g, '')).toContain('beforetrueafter');
		// The component source is unchanged and its type-only import is absent
		// from the emitted module graph. A persistent cached text binding would
		// incorrectly stringify the newly valid boolean child.
		write(root, 'src/model.ts', 'export type Label = boolean;\n');
		const second = await build();
		expect(second.builtTyped).toBe(true);
		expect(second.builtStable).toBe(false);
		const { html: rendered } = await renderToString(second.Typed, { label: true });
		const html = rendered.replace(/<!--.*?-->/g, '');
		expect(html).toContain('beforeafter');
		expect(html).not.toContain('true');
	}, 60_000);

	it.each(['before', 'after'] as const)(
		'rejects a conflicting reserved define applied %s the Octane plugin',
		async (order) => {
			const outputPath = join(root, `dist-profile-define-${order}`);
			const octane = new OctaneRspackPlugin({ profile: true });
			const conflicting = new rspack.DefinePlugin({
				__OCTANE_PROFILE_ENABLED__: JSON.stringify(false),
			});
			await expect(
				compile({
					context: root,
					mode: 'production',
					target: 'web',
					entry: './src/index.js',
					output: { path: outputPath, filename: 'bundle.js' },
					plugins: order === 'before' ? [conflicting, octane] : [octane, conflicting],
				}),
			).rejects.toThrow(/__OCTANE_PROFILE_ENABLED__.*reserved/);
		},
	);
});
