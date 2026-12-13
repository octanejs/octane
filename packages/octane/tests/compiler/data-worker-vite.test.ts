// @vitest-environment node

/**
 * The Vite plugin's `dataWorker` option: client builds emit the app's data
 * worker as one file at the stable path every deploy's tabs construct, under
 * `base`, and the dev server serves it there.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { build, createServer } from 'vite';
import { octane } from '../../src/compiler/vite.js';
import { createTempProject, type TempProject } from '../_temp-project.js';

const projects: TempProject[] = [];
afterEach(() => {
	for (const project of projects.splice(0)) project.dispose();
	Reflect.deleteProperty(globalThis, 'self');
});

/**
 * A page and a worker sharing a module, which names an asset by its URL and
 * whose dynamic import depends on another chunk.
 */
function fixture(): string {
	const project = createTempProject('octane-data-worker-vite');
	projects.push(project);
	const files: Record<string, string> = {
		'package.json': JSON.stringify({ type: 'module' }),
		// `prefix.js` is a chunk of its own, so loading `lazy.js` preloads two files.
		'page.js':
			"import { load } from './shared.js';\nimport { prefix } from './prefix.js';\nglobalThis.page = [load, prefix];\n",
		'prefix.js': "export const prefix = 'loaded';\n",
		'shared.js':
			"export const load = () => import('./lazy.js');\nexport const data = () => new URL('./data.txt', import.meta.url).href;\n",
		'lazy.js':
			"import { prefix } from './prefix.js';\nexport const value = `${prefix} in the worker`;\n",
		'data.txt': 'worker data\n',
		'worker.js':
			"import { data, load } from './shared.js';\nself.postMessage(data());\nload().then(({ value }) => self.postMessage(value));\n",
	};
	for (const [file, source] of Object.entries(files))
		writeFileSync(join(project.root, file), source);
	return project.root;
}

describe('the Vite plugin’s data worker', () => {
	it('emits it as one file at its stable path, which loads its dynamic imports without a document', async () => {
		const root = fixture();
		await build({
			root,
			configFile: false,
			logLevel: 'silent',
			// A relative base, so the build writes each asset's URL relative to the chunk that uses it.
			base: './',
			plugins: [octane({ hmr: false, dataWorker: 'worker.js' })],
			build: {
				outDir: 'dist',
				minify: false,
				assetsInlineLimit: 0,
				rolldownOptions: { input: join(root, 'page.js') },
			},
		});
		// The worker runs copied alone, at its path in the build, so any file it
		// would import from beside it is missing.
		const worker = join(root, 'alone/_octane/data-worker.js');
		mkdirSync(dirname(worker), { recursive: true });
		copyFileSync(join(root, 'dist/_octane/data-worker.js'), worker);
		// Node has no document, as a worker has none.
		const messages: string[] = [];
		Object.assign(globalThis, {
			self: { postMessage: (message: string) => messages.push(message) },
		});
		await import(pathToFileURL(worker).href);
		await vi.waitFor(() => expect(messages).toHaveLength(2));
		const [data, value] = messages;
		expect(value).toBe('loaded in the worker');
		// The asset's URL resolves where the build put it, beside the chunk that names it.
		const asset = relative(join(root, 'alone'), fileURLToPath(data!));
		expect(readFileSync(join(root, 'dist', asset), 'utf8')).toBe('worker data\n');
	});

	/**
	 * Build a page and a worker that share a module, with no dynamic import, so
	 * Vite has no preload in the worker's file to fill.
	 */
	async function buildShared(options: {
		sourcemap: boolean | 'hidden';
		output?: { sourcemap: boolean };
	}) {
		const project = createTempProject('octane-data-worker-vite-map');
		projects.push(project);
		const { root } = project;
		const files: Record<string, string> = {
			'package.json': JSON.stringify({ type: 'module' }),
			'page.js': "import { tag } from './shared.js';\nglobalThis.page = tag('page');\n",
			'shared.js': 'export const tag = (value) => `[${value}]`;\n',
			'worker.js': "import { tag } from './shared.js';\nself.postMessage(tag('worker'));\n",
		};
		for (const [file, source] of Object.entries(files)) writeFileSync(join(root, file), source);
		await build({
			root,
			configFile: false,
			logLevel: 'silent',
			plugins: [octane({ hmr: false, dataWorker: 'worker.js' })],
			build: {
				outDir: 'dist',
				minify: false,
				sourcemap: options.sourcemap,
				rolldownOptions: { input: join(root, 'page.js'), output: options.output ?? {} },
			},
		});
		return join(root, 'dist/_octane/data-worker.js');
	}

	it.each([true, 'hidden'] as const)(
		'writes the source map of its one file under `sourcemap: %s`',
		async (sourcemap) => {
			const worker = await buildShared({ sourcemap });
			const map = JSON.parse(readFileSync(`${worker}.map`, 'utf8'));
			// The worker's file holds its own copy of `shared.js`, which the page's chunk also holds.
			expect(map.sources).toEqual(['../../shared.js', '../../worker.js']);
		},
	);

	it('writes no source map when the output turns them off', async () => {
		const worker = await buildShared({ sourcemap: true, output: { sourcemap: false } });
		expect(readFileSync(worker, 'utf8')).not.toContain('sourceMappingURL');
		expect(existsSync(`${worker}.map`)).toBe(false);
	});

	it.each(['/', '/app/'])(
		'serves it at its stable path under `base: %s` from the dev server',
		async (base) => {
			const root = fixture();
			const server = await createServer({
				root,
				base,
				configFile: false,
				logLevel: 'silent',
				plugins: [octane({ dataWorker: 'worker.js' })],
				server: { port: 0, host: '127.0.0.1' },
			});
			try {
				await server.listen();
				const entry = await fetch(new URL('_octane/data-worker.js', server.resolvedUrls!.local[0]));
				expect(entry.headers.get('content-type')).toContain('javascript');
				const imported = (await entry.text()).match(/^import "([^"]+)";/)?.[1];
				expect(imported).toBeDefined();
				const worker = await fetch(new URL(imported!, entry.url));
				expect(worker.status).toBe(200);
				expect(await worker.text()).toContain('postMessage');
			} finally {
				await server.close();
			}
		},
	);
});
