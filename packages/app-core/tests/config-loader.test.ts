// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { createTempProject, type TempProject } from '../../octane/tests/_temp-project.js';
import { loadOctaneConfig, loadOctaneConfigWithMetadata } from '../src/config-loader.js';
import { compose, createContext } from '../src/server/middleware.js';

// The loader resolves, caches, and watches real paths, so each case gets its
// own throwaway project rather than a mocked filesystem.
let project: TempProject;
let fixtureRoot: string;

function write(relative: string, source: string) {
	const filename = path.join(fixtureRoot, relative);
	fs.mkdirSync(path.dirname(filename), { recursive: true });
	fs.writeFileSync(filename, source);
}

beforeEach(() => {
	project = createTempProject('octane-app-config');
	fixtureRoot = project.root;
});

afterEach(() => {
	project.dispose();
});

describe('loadOctaneConfig', () => {
	it('evaluates TypeScript and returns cache/watch dependencies', async () => {
		write('settings.ts', `export const output = 'build-output';\n`);
		write(
			'octane.config.ts',
			`import { output } from './settings.ts';\nexport default { build: { outDir: output } };\n`,
		);

		const loaded = await loadOctaneConfigWithMetadata(fixtureRoot, {
			cacheDir: '.cache/config',
		});
		expect(loaded.config.build.outDir).toBe('build-output');
		expect(loaded.dependencies).toContain(path.join(fixtureRoot, 'octane.config.ts'));
		expect(loaded.dependencies).toContain(path.join(fixtureRoot, 'settings.ts'));
		expect(loaded.missingDependencies).toEqual([]);
	});

	it('reevaluates unchanged config source when its environment changes', async () => {
		write(
			'octane.config.ts',
			`export default { build: { outDir: process.env.OCTANE_CONFIG_LOADER_TEST_OUT_DIR } };\n`,
		);
		const previous = process.env.OCTANE_CONFIG_LOADER_TEST_OUT_DIR;
		try {
			process.env.OCTANE_CONFIG_LOADER_TEST_OUT_DIR = 'first-build';
			const first = await loadOctaneConfig(fixtureRoot);
			process.env.OCTANE_CONFIG_LOADER_TEST_OUT_DIR = 'second-build';
			const second = await loadOctaneConfig(fixtureRoot);
			expect(first.build.outDir).toBe('first-build');
			expect(second.build.outDir).toBe('second-build');
		} finally {
			if (previous === undefined) delete process.env.OCTANE_CONFIG_LOADER_TEST_OUT_DIR;
			else process.env.OCTANE_CONFIG_LOADER_TEST_OUT_DIR = previous;
		}
	});

	it('keeps concurrent config evaluations isolated when they share a cache directory', async () => {
		const other = createTempProject('octane-app-config-concurrent');
		try {
			write('octane.config.ts', `export default { build: { outDir: 'first-build' } };\n`);
			fs.writeFileSync(
				path.join(other.root, 'octane.config.ts'),
				`export default { build: { outDir: 'second-build' } };\n`,
			);
			const cacheDir = path.join(fixtureRoot, '.cache', 'shared');
			const [first, second] = await Promise.all([
				loadOctaneConfig(fixtureRoot, { cacheDir }),
				loadOctaneConfig(other.root, { cacheDir }),
			]);
			expect(first.build.outDir).toBe('first-build');
			expect(second.build.outDir).toBe('second-build');
		} finally {
			other.dispose();
		}
	});

	it('accepts an identical config already published when rename cannot replace it', async () => {
		write('octane.config.ts', `export default { build: { outDir: 'shared-build' } };\n`);
		const cacheDir = path.join(fixtureRoot, '.cache', 'shared');
		expect((await loadOctaneConfig(fixtureRoot, { cacheDir })).build.outDir).toBe('shared-build');
		const [filename] = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.mjs'));
		const outputPath = path.join(cacheDir, filename);
		fs.rmSync(outputPath);

		// Emulate a second process completing the same-hash publish just before
		// Windows rejects rename onto its newly-created destination.
		const originalRenameSync = fs.renameSync.bind(fs);
		const rename = vi.spyOn(fs, 'renameSync').mockImplementation((source, destination) => {
			if (destination === outputPath) {
				fs.copyFileSync(source, destination);
				throw Object.assign(new Error('Destination exists'), { code: 'EEXIST' });
			}
			return originalRenameSync(source, destination);
		});
		try {
			expect((await loadOctaneConfig(fixtureRoot, { cacheDir })).build.outDir).toBe('shared-build');
			expect(fs.readFileSync(outputPath, 'utf8')).toContain('shared-build');
		} finally {
			rename.mockRestore();
		}
	});

	it('uses an injected integration module runner without esbuild', async () => {
		write('octane.config.ts', `export default {};\n`);
		const dependency = path.join(fixtureRoot, 'config-helper.ts');
		const loadModule = async (id: string) => ({
			default: { platform: { env: { loadedFrom: id } } },
		});
		const config = await loadOctaneConfig(fixtureRoot, {
			moduleRunner: { loadModule, getDependencies: () => [dependency] },
		});
		expect(config.platform.env.loadedFrom).toBe(path.join(fixtureRoot, 'octane.config.ts'));

		const metadata = await loadOctaneConfigWithMetadata(fixtureRoot, {
			moduleRunner: { loadModule, getDependencies: () => [dependency] },
		});
		expect(metadata.dependencies).toContain(dependency);
	});

	it('server-compiles TSRX imported by the config evaluator', async () => {
		// Config evaluation externalizes packages like a real application's Node
		// process. Give the isolated project the current server runtime: compiled
		// TSRX can import helpers even when its authored source has no imports.
		write(
			'node_modules/octane/package.json',
			JSON.stringify({
				name: 'octane',
				type: 'module',
				exports: {
					'./server': './server.mjs',
					'./internal/server': './internal-server.mjs',
				},
			}),
		);
		// Compiled helpers come from the internal entry; splitting keeps one runtime.
		const octaneSource = path.resolve(import.meta.dirname, '../../octane/src');
		await build({
			entryPoints: {
				server: path.join(octaneSource, 'server/index.ts'),
				'internal-server': path.join(octaneSource, 'internal/server.ts'),
			},
			outdir: path.join(fixtureRoot, 'node_modules/octane'),
			outExtension: { '.js': '.mjs' },
			splitting: true,
			bundle: true,
			format: 'esm',
			platform: 'node',
			target: 'node22',
		});
		write('ConfigMarker.tsrx', `export function ConfigMarker() @{ <span>ready</span> }\n`);
		write(
			'octane.config.ts',
			`import { ConfigMarker } from './ConfigMarker.tsrx';
import { renderToString } from 'octane/server';
export default { platform: { env: { marker: typeof ConfigMarker, html: (await renderToString(ConfigMarker)).html } } };
`,
		);

		const loaded = await loadOctaneConfigWithMetadata(fixtureRoot);
		expect(loaded.config.platform.env.marker).toBe('function');
		expect(loaded.config.platform.env.html).toBe('<!--3--><span>ready</span>');
		expect(loaded.dependencies).toContain(path.join(fixtureRoot, 'ConfigMarker.tsrx'));
		expect(loaded.dependencies).toContain(path.join(fixtureRoot, 'node_modules/octane/server.mjs'));
		expect(loaded.missingDependencies).toEqual([]);
	});

	it('attaches missing dependencies to config evaluation failures', async () => {
		write(
			'octane.config.ts',
			`import { value } from './missing-config-helper.ts';\nexport default { build: { outDir: value } };\n`,
		);

		await expect(loadOctaneConfig(fixtureRoot)).rejects.toMatchObject({
			missingDependencies: [path.join(fixtureRoot, 'missing-config-helper.ts')],
		});
	});

	it.each([
		['settings/index.json', '{"output":"directory-build"}'],
		['settings/index.jsx', "export default { output: 'directory-build' };"],
	])('tracks a static directory import to %s as present', async (filename, source) => {
		write(filename, source);
		write(
			'octane.config.ts',
			`import settings from './settings';\nexport default { build: { outDir: settings.output } };\n`,
		);

		const loaded = await loadOctaneConfigWithMetadata(fixtureRoot);
		expect(loaded.config.build.outDir).toBe('directory-build');
		expect(loaded.dependencies).toContain(path.join(fixtureRoot, filename));
		expect(loaded.missingDependencies).toEqual([]);
	});

	it.each(['middleware.ts', 'middleware/index.ts'])(
		'resolves a lazy middleware import to %s',
		async (filename) => {
			write(filename, `export const message = 'ready';\n`);
			write(
				'octane.config.ts',
				`const middleware = async () => new Response((await import('./middleware')).message);\nexport default { middlewares: [middleware] };\n`,
			);

			const loaded = await loadOctaneConfigWithMetadata(fixtureRoot);
			const handler = compose(loaded.config.middlewares);
			const response = await handler(
				createContext(new Request('https://octane.test/'), {}),
				async () => new Response('fallback'),
			);
			expect(await response.text()).toBe('ready');
			expect(loaded.dependencies).toContain(path.join(fixtureRoot, filename));
			expect(loaded.missingDependencies).toEqual([]);
		},
	);

	it('preserves lazy app imports without traversing renderer-only assets', async () => {
		write('lazy-app.ts', `import './renderer-asset.svg';\nexport const warm = () => {};\n`);
		write('renderer-asset.svg', `<svg></svg>\n`);
		write(
			'octane.config.ts',
			`const middleware = async (_context, next) => { await import('./lazy-app.ts'); return next(); };\nexport default { middlewares: [middleware] };\n`,
		);

		const loaded = await loadOctaneConfigWithMetadata(fixtureRoot);
		expect(loaded.config.middlewares).toHaveLength(1);
		expect(loaded.dependencies).toContain(path.join(fixtureRoot, 'lazy-app.ts'));
	});
});
