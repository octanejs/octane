import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const HERE = fileURLToPath(new URL('.', import.meta.url));
// `BASE_UI_BENCH_ROOT` points at another installed checkout, so one fixture can
// build that tree's Octane and Base UI for a paired base/head comparison.
const SOURCE_ROOT = path.resolve(process.env.BASE_UI_BENCH_ROOT || path.join(HERE, '../..'));
const hash = (value) => createHash('sha256').update(value).digest('hex');
const requireFromNews = createRequire(new URL('../news/package.json', import.meta.url));
const packageResolvers = ['octane', '@octanejs/base-ui'].map((name) => [
	name,
	createRequire(
		path.join(SOURCE_ROOT, 'packages', name === 'octane' ? 'octane' : 'base-ui', 'package.json'),
	),
]);

function workspacePublicImports() {
	return {
		name: 'base-ui-bench-workspace-imports',
		enforce: 'pre',
		resolveId(source) {
			for (const [name, resolver] of packageResolvers) {
				if (source === name || source.startsWith(`${name}/`)) return resolver.resolve(source);
			}
			return null;
		},
	};
}

export function chromium() {
	return requireFromNews('playwright').chromium;
}

export async function startFixture({ noBuild = false } = {}) {
	process.env.NODE_ENV = 'production';
	const { build, preview } = await import(pathToFileURL(requireFromNews.resolve('vite')).href);
	const { octane } = await import(
		pathToFileURL(packageResolvers[0][1].resolve('octane/compiler/vite')).href
	);
	const outDir = path.join(
		HERE,
		'dist',
		process.env.BASE_UI_BENCH_ROOT ? hash(SOURCE_ROOT).slice(0, 12) : 'head',
	);
	if (!noBuild) {
		await build({
			configFile: false,
			root: HERE,
			logLevel: 'warn',
			plugins: [workspacePublicImports(), octane({ hmr: false, profile: false })],
			define: {
				'process.env.NODE_ENV': JSON.stringify('production'),
				__OCTANE_PROFILE_ENABLED__: 'false',
			},
			build: {
				outDir,
				emptyOutDir: true,
				target: 'esnext',
				minify: 'esbuild',
				rollupOptions: { input: path.join(HERE, 'index.html') },
			},
		});
		const assets = fs
			.readdirSync(path.join(outDir, 'assets'))
			.filter((name) => name.endsWith('.js'))
			.sort()
			.map((name) => {
				const content = fs.readFileSync(path.join(outDir, 'assets', name));
				return { name, bytes: content.length, gzip: gzipSync(content, { level: 9 }).length };
			});
		fs.writeFileSync(
			path.join(outDir, 'artifact.json'),
			JSON.stringify({ sourceRoot: SOURCE_ROOT, assets }),
		);
	}
	if (!fs.existsSync(path.join(outDir, 'index.html'))) {
		throw new Error(`Missing production Base UI fixture: ${outDir}`);
	}
	const server = await preview({
		configFile: false,
		root: HERE,
		logLevel: 'error',
		build: { outDir },
		preview: { host: '127.0.0.1', port: 0, strictPort: true },
	});
	const address = server.httpServer.address();
	if (address === null || typeof address === 'string') {
		await server.close();
		throw new Error('The Base UI preview did not expose a TCP port');
	}
	return {
		url: `http://127.0.0.1:${address.port}/`,
		artifact: JSON.parse(fs.readFileSync(path.join(outDir, 'artifact.json'), 'utf8')),
		close: () => server.close(),
	};
}

export async function openLane(browser, origin, lane) {
	const context = await browser.newContext();
	const page = await context.newPage();
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	page.on('console', (message) => {
		if (message.type() === 'error') errors.push(message.text());
	});
	try {
		const url = new URL(origin);
		url.searchParams.set('lane', lane);
		await page.goto(url.href, { waitUntil: 'load' });
		await page.waitForFunction(() => window.__ready === true, null, { timeout: 10_000 });
		return { context, page, errors };
	} catch (error) {
		await context.close();
		throw new Error(`${lane}: production fixture failed to start: ${errors.join('; ')}`, {
			cause: error,
		});
	}
}
