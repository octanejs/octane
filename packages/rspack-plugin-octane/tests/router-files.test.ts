// @vitest-environment node

/**
 * octane/router file routes in both build plugins: `routes: true` writes
 * `src/routeTree.gen.ts` before a build, every route file becomes its own
 * chunk, and adding or removing a route file regenerates the tree.
 */
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import rspack, { type Stats, type Watching } from '@rspack/core';
import { build, createServer, type Rollup } from 'vite';
import { afterAll, describe, expect, it } from 'vitest';
import { writeRouteTree } from '../../octane/src/compiler/router-files.js';
import { octane } from '../../octane/src/compiler/vite.js';
import { OctaneRspackPlugin } from '../src/index.js';
import { createFixture, write } from './_css-module-build.js';

// The runtime stays external, so only the app's own modules are bundled.
const EXTERNAL = /^octane(?:\/|$)/;
const TREE = 'src/routeTree.gen.ts';

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function fixture() {
	const root = createFixture({
		'src/routes/__root.tsrx': `import { Outlet } from 'octane/router';
export default function Root() @{
	<main><Outlet /></main>
}
`,
		'src/routes/index.tsrx': `export default function Home() @{
	<h1>{'Home'}</h1>
}
`,
		'src/routes/posts.$id.route.ts': `import { route } from 'octane/router';
export const Route = route('/posts/$id', { loader: ({ params }) => ({ title: 'Post ' + params.id }) });
`,
		'src/routes/posts.$id.tsrx': `import { Route } from './posts.$id.route.ts';
export default function Post() @{
	const post = Route.useLoaderData();
	<h1>{post.title}</h1>
}
`,
		'src/routes/-shared.ts': `export const shared = 'not a route';\n`,
		'src/entry.ts': `export { routeTree } from './routeTree.gen.ts';\n`,
	});
	roots.push(root);
	return root;
}

async function viteBuild(root: string) {
	const result = await build({
		root,
		configFile: false,
		logLevel: 'silent',
		plugins: [octane({ hmr: false, routes: true })],
		build: {
			write: false,
			minify: false,
			lib: { entry: 'src/entry.ts', formats: ['es'] },
			rollupOptions: { external: (id) => EXTERNAL.test(id) },
		},
	});
	const output = (Array.isArray(result) ? result[0] : result) as Rollup.RollupOutput;
	return output.output.flatMap((chunk) =>
		chunk.type === 'chunk' && chunk.isDynamicEntry
			? [chunk.facadeModuleId!.slice(root.length)]
			: [],
	);
}

function rspackCompiler(root: string, routes: { dir?: string } | true = true) {
	return rspack({
		context: root,
		mode: 'production',
		target: 'web',
		entry: './src/entry.ts',
		devtool: false,
		externalsType: 'commonjs',
		externals: [EXTERNAL],
		output: { path: join(root, 'dist-rspack'), library: { type: 'commonjs2' } },
		optimization: { minimize: false },
		plugins: [new OctaneRspackPlugin({ hmr: false, parallel: false, routes })],
	});
}

/** The modules of the chunks Rspack loads on demand. */
function routeChunks(stats: Stats) {
	const { chunks } = stats.toJson({ all: false, chunks: true, chunkModules: true });
	return chunks!
		.filter((chunk) => !chunk.initial)
		.flatMap((chunk) => chunk.modules!.map((module) => module.name!.replace(/^\./, '')))
		.sort();
}

describe('octane/router file routes in the build plugins', () => {
	it('writes one route tree in both, and splits every route file into its own chunk', async () => {
		const root = fixture();
		const chunks = await viteBuild(root);
		const tree = readFileSync(join(root, TREE), 'utf8');
		expect(tree).toContain("import { Route as Route0 } from './routes/posts.$id.route';");
		expect(tree).toContain("paths: '/' | '/posts/$id';");
		expect(tree).not.toContain('shared');
		expect(chunks.sort()).toEqual([
			'/src/routes/__root.tsrx',
			'/src/routes/index.tsrx',
			'/src/routes/posts.$id.tsrx',
		]);

		rmSync(join(root, TREE));
		const compiler = rspackCompiler(root);
		const stats = await new Promise<Stats>((resolve, reject) =>
			compiler.run((error, result) => (error ? reject(error) : resolve(result!))),
		);
		await new Promise((resolve) => compiler.close(resolve));
		expect(stats.compilation.errors.map((error) => error.message)).toEqual([]);
		expect(readFileSync(join(root, TREE), 'utf8')).toBe(tree);
		expect(routeChunks(stats)).toEqual([
			'/src/routes/__root.tsrx',
			'/src/routes/index.tsrx',
			'/src/routes/posts.$id.tsrx',
		]);
	}, 60_000);

	it('refuses a routes option that is neither a boolean nor { dir, out }', () => {
		expect(() => octane({ routes: 'src/routes' as never })).toThrow(
			'`routes` must be a boolean or { dir?, out? }',
		);
		expect(() => octane({ routes: [] as never })).toThrow('`routes` must be a boolean');
	});

	it('regenerates the route tree in Vite dev when a route file is added or removed', async () => {
		const root = fixture();
		const server = await createServer({
			root,
			configFile: false,
			logLevel: 'silent',
			plugins: [octane({ routes: true })],
			server: { middlewareMode: true, ws: false },
			optimizeDeps: { noDiscovery: true, include: [] },
		});
		const tree = () => readFileSync(join(root, TREE), 'utf8');
		try {
			await server.environments.client.pluginContainer.buildStart({});
			expect(tree()).not.toContain('about');
			const added = write(
				root,
				'src/routes/about.tsrx',
				`export default function About() @{ <p /> }\n`,
			);
			server.watcher.emit('add', added);
			expect(tree()).toContain("paths: '/' | '/about' | '/posts/$id';");
			// Outside the routes directory, a new file changes nothing.
			server.watcher.emit('add', write(root, 'src/about.tsrx', ''));
			rmSync(added);
			server.watcher.emit('unlink', added);
			expect(tree()).toContain("paths: '/' | '/posts/$id';");
		} finally {
			await server.close();
		}
	}, 60_000);

	it('regenerates the route tree in Rspack watch mode when the first route file is added', async () => {
		// No module imports from the routes directory yet, which sits outside `src`.
		const root = createFixture({
			'app/pages/-notes.md': 'Route files go here.\n',
			'src/entry.ts': `export { routeTree } from './routeTree.gen.ts';\n`,
		});
		roots.push(root);
		// Written ahead, so the first build changes nothing that starts another.
		const routes = { dir: 'app/pages' };
		writeRouteTree(root, routes);
		const compiler = rspackCompiler(root, routes);
		let next!: (stats: Stats) => void;
		const built = () => new Promise<Stats>((resolve) => (next = resolve));
		let build = built();
		const watching: Watching = compiler.watch({ aggregateTimeout: 20 }, (error, stats) => {
			if (error) throw error;
			next(stats!);
		});
		try {
			expect(routeChunks(await build)).toEqual([]);
			build = built();
			write(root, 'app/pages/index.tsrx', `export default function Home() @{ <p /> }\n`);
			const stats = await build;
			expect(stats.compilation.errors.map((error) => error.message)).toEqual([]);
			expect(readFileSync(join(root, TREE), 'utf8')).toContain("paths: '/';");
			expect(routeChunks(stats)).toEqual(['/app/pages/index.tsrx']);
		} finally {
			await new Promise<void>((resolve) => watching.close(() => resolve()));
			await new Promise((resolve) => compiler.close(resolve));
		}
	}, 60_000);
});
