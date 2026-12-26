// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build, createServer, mergeConfig, type InlineConfig, type UserConfig } from 'vite';
import { expect, it, onTestFinished } from 'vitest';
import { octane } from 'octane/compiler/vite';

// Editing only the helper has to re-check the component that calls it.
it('re-checks a Strong component when a helper it calls changes', async () => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'octane-vite-strong-imports-')));
	const app = join(root, 'src/App.tsrx');
	const clock = join(root, 'src/clock.ts');
	mkdirSync(join(root, 'src'));
	writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module' }));
	writeFileSync(
		app,
		"import { now } from './clock';\nexport function App() @{ <p>{String(now()) as string}</p> }\n",
	);
	writeFileSync(clock, 'export const now = () => 1;\n');
	const server = await createServer({
		configFile: false,
		root,
		logLevel: 'silent',
		appType: 'custom',
		plugins: [octane({ strong: true, strongImports: true })],
		optimizeDeps: { noDiscovery: true, include: [] },
		resolve: { alias: { octane: realpathSync(join(import.meta.dirname, '../src')) } },
		server: { middlewareMode: true, ws: false, watch: null },
	});
	try {
		const { client } = server.environments;
		const load = () =>
			client.transformRequest('/src/App.tsrx').then(
				() => null,
				(error: Error) => error.message,
			);
		const edit = async (text: string) => {
			writeFileSync(clock, text);
			server.watcher.emit('change', clock);
			const [module] = client.moduleGraph.getModulesByFile(app)!;
			await expect.poll(() => module.transformResult).toBe(null);
		};
		expect(await load()).toBe(null);
		await edit('export const now = () => Date.now();\n');
		expect(await load()).toContain('OCTANE_STRONG_RENDER_IMPURE_CALL');
		await edit('export const now = () => 2;\n');
		expect(await load()).toBe(null);
	} finally {
		await server.close();
		rmSync(root, { recursive: true, force: true });
	}
});

// Vite's own resolver answers for aliases: `resolve.alias`, tsconfig `paths`
// read for a `.tsrx` importer, and another plugin's `resolveId`.
it.each<[string, UserConfig]>([
	['resolve.alias', { resolve: { alias: { '@': '/src' } } }],
	['resolve.tsconfigPaths', { resolve: { tsconfigPaths: true } }],
	[
		'a resolver plugin',
		{
			plugins: [
				{
					name: 'alias',
					resolveId(source, importer) {
						return source.startsWith('@/')
							? this.resolve(`/src/${source.slice(2)}`, importer, { skipSelf: true })
							: null;
					},
				},
			],
		},
	],
])('follows an import resolved by %s in dev and in a build', async (_name, config) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'octane-vite-strong-aliases-')));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	mkdirSync(join(root, 'src'));
	const write = (file: string, text: string) => writeFileSync(join(root, file), text);
	write('package.json', JSON.stringify({ type: 'module' }));
	write(
		'tsconfig.json',
		JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } }, include: ['src'] }),
	);
	write(
		'src/App.tsrx',
		"import { ago } from '@/format';\nexport function App() @{ <p>{String(ago()) as string}</p> }\n",
	);
	write('src/format.ts', "import { now } from '@/clock';\nexport const ago = () => now();\n");
	write('src/clock.ts', 'export const now = () => 1;\n');
	const shared: InlineConfig = mergeConfig(config, {
		configFile: false,
		root,
		logLevel: 'silent',
		plugins: [octane({ strong: true, strongImports: true })],
	});
	const server = await createServer({
		...shared,
		appType: 'custom',
		optimizeDeps: { noDiscovery: true, include: [] },
		resolve: mergeConfig(shared.resolve ?? {}, {
			alias: { octane: realpathSync(join(import.meta.dirname, '../src')) },
		}),
		server: { middlewareMode: true, ws: false, watch: null },
	});
	onTestFinished(() => server.close());
	const run = () =>
		build({
			...shared,
			build: {
				write: false,
				lib: { entry: 'src/App.tsrx', formats: ['es'] },
				rolldownOptions: { external: [/^octane/] },
			},
		});
	const { client } = server.environments;
	const serve = () =>
		client.pluginContainer
			.resolveId('/src/App.tsrx')
			.then((resolved) => client.transformRequest(resolved!.id));
	const failure = /`ago\(\)` from "@\/format" reaches `Date\.now` at src\/clock\.ts:1/;

	await expect(serve()).resolves.toBeTruthy();
	await expect(run()).resolves.toBeDefined();
	write('src/clock.ts', 'export const now = () => Date.now();\n');
	server.watcher.emit('change', join(root, 'src/clock.ts'));
	// Vite drops the old result only once its change hooks have run.
	const [module] = client.moduleGraph.getModulesByFile(join(root, 'src/App.tsrx'))!;
	await expect.poll(() => module.transformResult).toBe(null);
	await expect(serve()).rejects.toThrow(failure);
	await expect(run()).rejects.toThrow(failure);
});
