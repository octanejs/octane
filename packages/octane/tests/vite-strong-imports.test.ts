// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';
import { expect, it } from 'vitest';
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
