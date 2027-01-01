// @octanejs/vite-plugin unit tests — the pure decision logic the website
// surfaced gaps in: the dev-middleware's Vite-owned URL filter, `octane()`
// option forwarding to the bundled compiler, the appType default, and the
// config resolution of `router.preHydrate` / RenderRoute `status`.
import { fileURLToPath } from 'node:url';
import { statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { createServer, resolveConfig } from 'vite';
import type { InlineConfig, RenderBuiltAssetUrl, UserConfig } from 'vite';
import { octane, isViteOwnedUrl, resolveOctaneConfig, RenderRoute } from '../src/index.js';
import { RESOLVED_ADAPTER_BROWSER_STUB_ID } from '../src/project-codegen.js';
import { createClientAssetMap, findCssPlaces } from '../src/client-assets.js';
import type { Component, OctanePluginOptions } from '@octanejs/vite-plugin';

function url(u: string): URL {
	return new URL(u, 'http://localhost');
}

// Use this package as the fake Vite root: '/src/index.js' and '/types/index.d.ts'
// are real files under it, '/docs/v2.0' etc. are not.
const PKG_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const REPO_ROOT = dirname(dirname(PKG_ROOT));
const APP_FIXTURE_ROOT = fileURLToPath(new URL('./_fixtures/app', import.meta.url));

async function configuredOctane(
	options: Parameters<typeof octane>[0],
	root = '/repo',
	command: 'serve' | 'build' = 'serve',
) {
	const plugins = octane(options);
	// Vite resolves the compiler and metaframework hooks together before any
	// transform, including their shared project and client-build metadata.
	await resolveConfig({ root, configFile: false, plugins, logLevel: 'silent' }, command);
	return plugins;
}

describe('production client assets', () => {
	it('links CSS from deferred hydration branches without promoting their JavaScript', () => {
		const assets = createClientAssetMap(
			{
				'src/Page.tsrx': {
					file: 'assets/Page.js',
					css: ['assets/page.css'],
					imports: ['_shared.js'],
					dynamicImports: ['src/Page.tsrx?octane-hydrate=0', 'src/Unrelated.tsrx'],
				},
				'_shared.js': { file: 'assets/shared.js', css: ['assets/shared.css'] },
				'src/Page.tsrx?octane-hydrate=0': {
					file: 'assets/Page-hydrate.js',
					src: 'src/Page.tsrx?octane-hydrate=0',
					css: ['assets/reviews.css'],
					imports: ['_hydrate-shared.js'],
					dynamicImports: ['src/Nested.tsrx'],
				},
				'_hydrate-shared.js': {
					file: 'assets/hydrate-shared.js',
					css: ['assets/hydrate-shared.css'],
				},
				'src/Nested.tsrx': {
					file: 'assets/Nested.js',
					css: ['assets/nested.css'],
				},
				'src/Unrelated.tsrx': {
					file: 'assets/Unrelated.js',
					css: ['assets/unrelated.css'],
				},
			},
			['/src/Page.tsrx'],
		);

		expect(assets).toEqual({
			'/src/Page.tsrx': {
				js: 'assets/Page.js',
				css: [
					'assets/page.css',
					'assets/shared.css',
					'assets/reviews.css',
					'assets/hydrate-shared.css',
					'assets/nested.css',
				],
			},
		});
	});

	it('recovers a route entry that Vite promotes into a shared chunk', () => {
		const assets = createClientAssetMap(
			{
				'_Page-hash.js': {
					file: 'assets/Page-hash.js',
					dynamicImports: ['src/Page.tsrx?octane-hydrate=0'],
				},
				'src/Page.tsrx?octane-hydrate=0': {
					file: 'assets/Page-deferred.js',
					src: 'src/Page.tsrx?octane-hydrate=0',
					css: ['assets/Page-deferred.css'],
				},
			},
			['/src/Page.tsrx'],
			{ '/src/Page.tsrx': 'assets/Page-hash.js' },
		);

		expect(assets).toEqual({
			'/src/Page.tsrx': {
				js: 'assets/Page-hash.js',
				css: ['assets/Page-deferred.css'],
			},
		});
	});

	it('preserves route-local CSS order when manifest imports form a cycle', () => {
		const assets = createClientAssetMap(
			{
				'src/Alpha.tsrx': {
					file: 'assets/Alpha.js',
					imports: ['_cycle-a.js'],
				},
				'src/Beta.tsrx': {
					file: 'assets/Beta.js',
					imports: ['_cycle-b.js'],
				},
				'_cycle-a.js': {
					file: 'assets/cycle-a.js',
					css: ['assets/a.css'],
					imports: ['_cycle-b.js'],
				},
				'_cycle-b.js': {
					file: 'assets/cycle-b.js',
					css: ['assets/b.css'],
					imports: ['_cycle-a.js'],
				},
			},
			['/src/Alpha.tsrx', '/src/Beta.tsrx'],
		);

		expect(assets).toEqual({
			'/src/Alpha.tsrx': {
				js: 'assets/Alpha.js',
				css: ['assets/a.css', 'assets/b.css'],
			},
			'/src/Beta.tsrx': {
				js: 'assets/Beta.js',
				css: ['assets/b.css', 'assets/a.css'],
			},
		});
	});
});

describe('stylesheet order', () => {
	/** The page's list, from today's order and the graph of its imports. */
	const order = (
		today: string[],
		modules: Record<string, string[] | { static?: string[]; dynamic?: string[] }>,
		files: Record<string, string[]>,
	) => {
		const places = findCssPlaces(
			'page',
			new Map(
				Object.entries(modules).map(([id, module]) => [
					id,
					Array.isArray(module) ? { static: module } : module,
				]),
			),
			new Map(Object.entries(files).flatMap(([file, ids]) => ids.map((id) => [id, [file]]))),
		);
		const manifest = { page: { file: 'page.js', css: today } };
		return createClientAssetMap(manifest, ['/page'], {}, { '/page': places })['/page'].css;
	};

	it.each([
		['before a component', ['page.css', 'card'], ['page', 'shared']],
		['after a component', ['card', 'page.css'], ['shared', 'page']],
		// No order is right for all rules here, so the page's file stays first.
		['on both sides', ['page.css', 'card', 'page-late.css'], ['page', 'shared']],
		['between two components', ['card', 'page.css', 'menu'], ['page', 'shared']],
		['after a component of its own', ['note', 'card', 'page.css'], ['page', 'shared']],
	])('follows a page that imports its CSS %s', (_, imports, expected) => {
		const modules = { page: imports, card: ['card.css'], menu: ['menu.css'], note: ['note.css'] };
		const files = {
			page: ['page.css', 'page-late.css', 'note.css'],
			shared: ['card.css', 'menu.css'],
		};
		expect(order(['page', 'shared'], modules, files)).toEqual(expected);
	});

	it('keeps base styles and shared parts before a component that uses them', () => {
		const modules = {
			page: ['shell', 'hero', 'footer', 'page.css'],
			shell: ['base.css'],
			hero: ['button', 'hero.css'],
			footer: ['button', 'footer.css'],
			button: ['button.css'],
		};
		const files = {
			page: ['page.css'],
			frame: ['base.css', 'button.css', 'footer.css'],
			hero: ['hero.css'],
		};
		expect(order(['page', 'frame', 'hero'], modules, files)).toEqual(['frame', 'hero', 'page']);
	});

	it('follows an index file and puts Hydrate blocks last', () => {
		const modules = {
			page: { static: ['index', 'page.css'], dynamic: ['page?octane-hydrate=0', 'route'] },
			index: ['card'],
			card: { static: ['card.css'], dynamic: ['card?octane-hydrate=0'] },
			'card?octane-hydrate=0': { static: ['outer.css'], dynamic: ['outer?octane-hydrate=0'] },
			'outer?octane-hydrate=0': ['inner.css'],
			'page?octane-hydrate=0': ['menu', 'late.css'],
			menu: ['menu.css'],
			route: ['route.css'],
		};
		const expected = ['card', 'page', 'outer', 'inner', 'menu', 'late'];
		const files = {
			...Object.fromEntries(expected.map((id) => [id, [`${id}.css`]])),
			// An ordinary `import()` doesn't count, even if its rules are in one of these files.
			card: ['card.css', 'route.css'],
		};
		expect(order(expected.toReversed(), modules, files)).toEqual(expected);
	});

	it('leaves the CSS of lazy content in a Hydrate block behind the files it follows', () => {
		const modules = {
			page: ['card', 'menu', 'page.css'],
			card: { static: ['card.css'], dynamic: ['card?octane-hydrate=0'] },
			'card?octane-hydrate=0': { static: ['block.css'], dynamic: ['panel'] },
			panel: ['panel.css'],
			menu: ['menu.css'],
		};
		const today = ['page', 'card', 'block', 'panel', 'menu'];
		const files = Object.fromEntries(today.map((id) => [id, [`${id}.css`]]));
		const expected = ['card', 'menu', 'page', 'block', 'panel'];
		expect(order(today, modules, files)).toEqual(expected);
	});
});

describe('isViteOwnedUrl', () => {
	it('skips Vite-internal namespaces and module/asset requests', () => {
		expect(isViteOwnedUrl(url('/@vite/client'))).toBe(true);
		expect(isViteOwnedUrl(url('/@id/virtual:octane-hydrate'))).toBe(true);
		expect(isViteOwnedUrl(url('/@fs/Users/x/repo/src/main.ts'))).toBe(true);
		expect(isViteOwnedUrl(url('/__open-in-editor?file=x'))).toBe(true);
		expect(isViteOwnedUrl(url('/node_modules/.vite/deps/chunk.js'))).toBe(true);
		expect(isViteOwnedUrl(url('/src/main.ts'))).toBe(true);
		expect(isViteOwnedUrl(url('/src/app/App.tsrx?v=abc123'))).toBe(true);
		expect(isViteOwnedUrl(url('/favicon.svg'))).toBe(true);
		expect(isViteOwnedUrl(url('/src/worker?worker'))).toBe(true);
		expect(isViteOwnedUrl(url('/src/logo?url'))).toBe(true);
	});

	it('keeps page navigations', () => {
		expect(isViteOwnedUrl(url('/'))).toBe(false);
		expect(isViteOwnedUrl(url('/docs'))).toBe(false);
		expect(isViteOwnedUrl(url('/docs/quick-start'))).toBe(false);
		expect(isViteOwnedUrl(url('/definitely/not/a/page'))).toBe(false);
		expect(isViteOwnedUrl(url('/search?q=octane'))).toBe(false);
		// A bare dotfile segment is not an extension.
		expect(isViteOwnedUrl(url('/.well-known'))).toBe(false);
		// VALUED params matching a marker name are app query strings — Vite's
		// transform markers are always bare (`?url`, `?raw`, `&import`).
		expect(isViteOwnedUrl(url('/docs?url=https://example.com'))).toBe(false);
		expect(isViteOwnedUrl(url('/page?raw=1'))).toBe(false);
		expect(isViteOwnedUrl(url('/jobs?worker=nurse'))).toBe(false);
	});

	it('with fileRoots, an extension only counts when a real file backs it', () => {
		// Real files under the root → Vite's.
		expect(isViteOwnedUrl(url('/src/index.js'), [PKG_ROOT])).toBe(true);
		expect(isViteOwnedUrl(url('/types/index.d.ts?v=abc'), [PKG_ROOT])).toBe(true);
		// Dotted PAGE urls → SSR them.
		expect(isViteOwnedUrl(url('/docs/v2.0'), [PKG_ROOT])).toBe(false);
		expect(isViteOwnedUrl(url('/users/jane.doe'), [PKG_ROOT])).toBe(false);
		// A missing asset also SSRs (the app's 404 page beats a bare dev 404).
		expect(isViteOwnedUrl(url('/missing.png'), [PKG_ROOT])).toBe(false);
		// Multiple roots (root + publicDir).
		expect(isViteOwnedUrl(url('/src/index.js'), ['/nowhere', PKG_ROOT])).toBe(true);
		// Non-file checks are unaffected by fileRoots.
		expect(isViteOwnedUrl(url('/@vite/client'), [PKG_ROOT])).toBe(true);
		expect(isViteOwnedUrl(url('/src/worker?worker'), [PKG_ROOT])).toBe(true);
	});
});

describe('octane() plugin factory', () => {
	it('forwards bounded fixed child props without specializing distinct labels', async () => {
		const source = `import { FixedChild } from './FixedChild.tsrx';
export function Pair(props) @{ 'use dom bindings'; <section>
 <FixedChild variant="ghost" radius="full" label="First" title={props.title} />
 <FixedChild variant="ghost" radius="full" label="Second" title={props.title} />
</section> }`;
		for (const domBindingFixedProps of [undefined, ['variant', 'radius']]) {
			const [compiler] = await configuredOctane({ hmr: false, domBindingFixedProps });
			const output = await (compiler.transform as any).call(
				{},
				source,
				'/repo/src/Pair.tsrx?octane-bindings=Pair',
			);
			const requests = [...output.code.matchAll(/from\s+["'](\.\/FixedChild\.tsrx\?[^"']+)["']/g)];
			expect(requests).toHaveLength(1);
			const shape = JSON.parse(
				new URL(requests[0][1], 'https://fixture.test/').searchParams.get('octane-props')!,
			);
			const keys = ['variant', 'radius', 'label', 'title'];
			expect(shape).toEqual(
				domBindingFixedProps === undefined
					? [1, keys]
					: [
							2,
							keys,
							[
								['variant', 'ghost'],
								['radius', 'full'],
							],
						],
			);
		}
	});

	it('forwards TypeScript output and its native-transform requirement to the compiler', async () => {
		await expect(
			resolveConfig(
				{
					root: '/repo',
					configFile: false,
					logLevel: 'silent',
					plugins: octane({ output: 'ts', hmr: false }),
					oxc: false,
				},
				'build',
			),
		).rejects.toThrow("output: 'ts' requires Vite's OXC transform to be enabled");
	});

	it('forwards typed-text and native attribute provider options to the compiler', async () => {
		expect(() => octane({ textTypes: { tsconfig: ' tsconfig.json ' } })).toThrow(
			'`textTypes` requires { tsconfig: string }.',
		);
		const [compiler] = await configuredOctane({
			hmr: false,
			knownAttributeSpreads: [
				{
					source: 'presentation',
					imported: 'props',
					fields: ['className', 'style'],
					style: 'object',
					jsxAttribute: 'sx',
				},
			],
		});
		const output = await (compiler.transform as any).call(
			{},
			'import {props} from "presentation"; export function App() @{ <main sx={{}} /> }',
			'/repo/src/App.tsrx',
		);
		expect(output.code).toContain('props({})');
		expect(output.code).not.toContain('"sx"');
	});

	it('types components with the live props-first ABI', () => {
		const Component: Component<{ value: string }> = (props) => props.value;
		expect(Component({ value: 'props-first' }, undefined)).toBe('props-first');
	});

	it('forwards `exclude` to the bundled compiler (hook-slotting skip)', async () => {
		const [compiler] = await configuredOctane({ exclude: ['/packages/tanstack-router/src/'] });
		const code =
			"import { useState } from 'octane';\nexport function useThing() { return useState(0); }\n";
		const transform = compiler.transform as (code: string, id: string) => unknown;

		// A pnpm-symlinked binding source resolves to /packages/*/src — excluded,
		// so the hand-slot-forwarding file passes through untouched.
		expect(transform.call({}, code, '/repo/packages/tanstack-router/src/useRouter.ts')).toBeNull();
		// App code is still slotted.
		expect(transform.call({}, code, '/repo/src/useThing.ts')).not.toBeNull();
	});

	it('preserves both hmr values at the compiler output boundary', async () => {
		const source = "export function App() @{ <main>{'configured'}</main> }\n";
		for (const [hmr, expectsHotOutput] of [
			[true, true],
			[false, false],
		] as const) {
			const [compiler] = await configuredOctane({ hmr });
			const output = await (
				compiler.transform as (source: string, id: string) => Promise<{ code: string }>
			).call({}, source, '/repo/src/App.tsrx');

			expect(output.code.includes('import.meta.hot')).toBe(expectsHotOutput);
		}
	});

	it('preserves both requireDirective values at the compiler ownership boundary', async () => {
		const source = "export function App() @{ <main>{'configured'}</main> }\n";
		for (const [requireDirective, expectsCompilation] of [
			[false, true],
			[true, false],
		] as const) {
			const [compiler] = await configuredOctane({ hmr: false, requireDirective });
			const output = await (
				compiler.transform as (
					source: string,
					id: string,
				) => Promise<{ code: string } | null> | { code: string } | null
			).call({}, source, '/repo/src/App.tsx');

			expect(output !== null).toBe(expectsCompilation);
		}
	});

	it('forwards immutable CSS-provider facts to the bundled compiler', async () => {
		const cssId = '/repo/src/panel.module.css';
		const cssCode = 'export default Object.freeze({root:"_panel_root",label:"_panel_label"});';
		const cssModule = { id: cssId, code: cssCode, meta: {}, moduleSideEffects: false };
		const provider = vi.fn(() => ({
			default: { root: '_panel_root', label: '_panel_label' },
		}));
		const [compiler] = await configuredOctane(
			{ hmr: false, cssModuleConstants: provider },
			'/repo',
			'build',
		);
		const source =
			'import styles from "./panel.module.css"; ' +
			'export function Panel() @{ <section class={styles.root}><span class={styles.label}>Ready</span></section> }';
		const output = await (compiler.transform as any).call(
			{
				resolve: async (request: string) =>
					request === './panel.module.css' ? { id: cssId } : null,
				load: async () => cssModule,
				getModuleInfo: (id: string) => (id === cssId ? cssModule : null),
			},
			source,
			'/repo/src/Panel.tsrx',
		);
		expect(provider).toHaveBeenCalledWith({
			id: cssId,
			code: cssCode,
			meta: {},
			environment: 'client',
		});
		expect(output.code).toContain('_panel_label');
		expect(cssModule.moduleSideEffects).toBe(false);
	});

	it.each([true, false])('forwards strong=%s to the bundled compiler', async (strong) => {
		const [compiler] = await configuredOctane({ hmr: false, strong });
		const transform = compiler.transform as (source: string, id: string) => { code: string };
		const source =
			"import { useState } from 'octane';\n" +
			'export function App() @{\n' +
			'  const [count, setCount] = useState(0);\n' +
			'  setCount(count + 1);\n' +
			'  <main />\n' +
			'}\n';

		if (strong) {
			expect(() => transform.call({}, source, '/repo/src/App.tsrx')).toThrow(/useLinkedState/);
		} else {
			expect(transform.call({}, source, '/repo/src/App.tsrx').code).toContain('count');
		}
	});

	it('rejects a non-boolean inline Strong-mode setting', () => {
		expect(() =>
			octane({
				// @ts-expect-error JavaScript configuration still receives runtime validation.
				strong: 'true',
			}),
		).toThrow('`strong` must be a boolean when provided.');
	});

	it.each([true, false])(
		'forwards crossOriginIsolation=%s to the dev and preview servers',
		async (crossOriginIsolation) => {
			// Typed by the published declaration, which app config files see.
			const options: OctanePluginOptions = { hmr: false, crossOriginIsolation };
			const config = await resolveConfig(
				{ root: '/repo', configFile: false, logLevel: 'silent', plugins: octane(options) },
				'serve',
			);
			const headers = crossOriginIsolation
				? {
						'Cross-Origin-Opener-Policy': 'same-origin',
						'Cross-Origin-Embedder-Policy': 'require-corp',
					}
				: {};
			expect(config.server.headers ?? {}).toEqual(headers);
			expect(config.preview.headers ?? {}).toEqual(headers);
		},
	);

	it('rejects a non-boolean inline crossOriginIsolation setting', () => {
		expect(() =>
			octane({
				// @ts-expect-error JavaScript configuration still receives runtime validation.
				crossOriginIsolation: 'true',
			}),
		).toThrow('`crossOriginIsolation` must be a boolean when provided.');
	});

	it('sends server.headers and the isolation headers with route responses in dev', async () => {
		const root = await mkdtemp(join(tmpdir(), 'octane-vite-route-headers-'));
		await mkdir(join(root, 'node_modules'));
		await symlink(join(REPO_ROOT, 'packages/octane'), join(root, 'node_modules/octane'), 'dir');
		await writeFile(
			join(root, 'octane.config.ts'),
			`export default {
	router: {
		routes: [
			{
				type: 'server',
				path: '/hello',
				methods: ['GET'],
				before: [],
				after: [],
				handler: () => new Response('hello', { headers: { 'X-Custom': 'from-route' } }),
			},
			{
				type: 'render',
				path: '/boom',
				entry: '/src/Unreachable.tsrx',
				hydrate: 'full',
				before: [
					() => {
						throw new Error('boom');
					},
				],
			},
		],
	},
};
`,
		);
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const server = await createServer({
			root,
			configFile: false,
			logLevel: 'silent',
			plugins: [octane({ hmr: false, crossOriginIsolation: true })],
			server: {
				host: '127.0.0.1',
				port: 0,
				hmr: false,
				ws: false,
				// A configured Content-Length describes no body written here, so it stays off.
				headers: { 'X-Custom': 'from-config', 'X-Config': 'yes', 'Content-Length': '2' },
			},
		});

		try {
			await server.listen();
			const address = server.httpServer?.address();
			if (!address || typeof address !== 'object') throw new Error('dev server has no address');
			const response = await fetch(`http://127.0.0.1:${address.port}/hello`);
			expect(await response.text()).toBe('hello');
			expect(response.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
			expect(response.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
			expect(response.headers.get('X-Config')).toBe('yes');
			// The route's own header replaces the configured one.
			expect(response.headers.get('X-Custom')).toBe('from-route');

			// A route that throws gets the dev error page, with the same headers.
			const failed = await fetch(`http://127.0.0.1:${address.port}/boom`);
			expect(failed.status).toBe(500);
			expect(await failed.text()).toContain('boom');
			expect(failed.headers.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
			expect(failed.headers.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
			expect(failed.headers.get('X-Config')).toBe('yes');
		} finally {
			logged.mockRestore();
			await server.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it('reads Strong mode from app config, honors inline overrides, and restarts for changes', async () => {
		const root = await mkdtemp(join(tmpdir(), 'octane-vite-strong-mode-'));
		const configPath = join(root, 'octane.config.ts');
		const policyPath = join(root, 'strong.config.ts');
		const source =
			"import { useState } from 'octane';\n" +
			'export function App() @{\n' +
			'  const [count, setCount] = useState(0);\n' +
			'  setCount(count + 1);\n' +
			'  <main />\n' +
			'}\n';
		try {
			await writeFile(policyPath, 'export const strong = true;\n');
			await writeFile(
				configPath,
				"import { strong } from './strong.config.ts';\nexport default { compiler: { strong } };\n",
			);

			const [compiler, meta] = await configuredOctane({ hmr: false }, root);
			const transform = compiler.transform as (source: string, id: string) => { code: string };
			expect(() => transform.call({}, source, join(root, 'src/App.tsrx'))).toThrow(
				/useLinkedState/,
			);

			const [override] = await configuredOctane({ hmr: false, strong: false }, root);
			expect(
				(override.transform as (source: string, id: string) => { code: string }).call(
					{},
					source,
					join(root, 'src/App.tsrx'),
				).code,
			).toContain('count');
			expect(() =>
				(override.transform as (source: string, id: string) => { code: string }).call(
					{},
					'"use strong";\n' + source,
					join(root, 'src/OptedIn.tsrx'),
				),
			).toThrow(/useLinkedState/);

			const [inlineRenderers] = await configuredOctane(
				{ hmr: false, renderers: { registry: { alternate: 'octane/universal' } } },
				root,
			);
			expect(() =>
				(inlineRenderers.transform as (source: string, id: string) => { code: string }).call(
					{},
					source,
					join(root, 'src/InlineRenderer.tsrx'),
				),
			).toThrow(/useLinkedState/);

			const add = vi.fn();
			(meta.configureServer as (server: unknown) => void)({
				ws: { on: vi.fn(), send: vi.fn() },
				watcher: { add },
				middlewares: { use: vi.fn() },
			});
			const watchedPolicyPath = await realpath(policyPath);
			expect(add).toHaveBeenCalledWith(expect.arrayContaining([configPath, watchedPolicyPath]));

			const restart = vi.fn(async () => undefined);
			const hotUpdate = meta.hotUpdate as {
				handler(context: unknown): Promise<unknown>;
			};
			await hotUpdate.handler.call(
				{ environment: { name: 'client' } },
				{ file: watchedPolicyPath, modules: [], server: { restart } },
			);
			expect(restart).toHaveBeenCalledOnce();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it('watches real config imports when an imported module uses decorators', async () => {
		const root = await mkdtemp(join(tmpdir(), 'octane-vite-decorated-config-'));
		const configPath = join(root, 'octane.config.ts');
		const entityPath = join(root, 'entity.ts');
		try {
			await writeFile(
				join(root, 'tsconfig.json'),
				JSON.stringify({ compilerOptions: { experimentalDecorators: true } }),
			);
			await writeFile(
				entityPath,
				'function entity(value) { return value; }\n@entity class Entity {}\nexport const strong = Entity.name === "Entity";\n',
			);
			await writeFile(
				configPath,
				"import { strong } from './entity.ts';\nexport default { compiler: { strong } };\n",
			);

			const [, meta] = await configuredOctane({ hmr: false }, root);

			const add = vi.fn((files: string[]) => {
				for (const file of files) statSync(file);
			});
			(meta.configureServer as (server: unknown) => void)({
				ws: { on: vi.fn(), send: vi.fn() },
				watcher: { add },
				middlewares: { use: vi.fn() },
			});
			const watchedEntityPath = await realpath(entityPath);
			expect(add).toHaveBeenCalledWith(expect.arrayContaining([configPath, watchedEntityPath]));

			const restart = vi.fn(async () => undefined);
			const hotUpdate = meta.hotUpdate as { handler(context: unknown): Promise<unknown> };
			await hotUpdate.handler.call(
				{ environment: { name: 'client' } },
				{ file: watchedEntityPath, modules: [], server: { restart } },
			);
			expect(restart).toHaveBeenCalledOnce();
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it.each([true, false])(
		'preserves build.minify=%s and build.target=false in resolved Vite config',
		async (minify) => {
			const root = await mkdtemp(join(tmpdir(), 'octane-vite-build-booleans-'));
			try {
				await writeFile(
					join(root, 'package.json'),
					JSON.stringify({ private: true, type: 'module' }) + '\n',
				);
				await mkdir(join(root, 'src'), { recursive: true });
				await writeFile(
					join(root, 'index.html'),
					'<head><!--ssr-head--></head><body><div id="root"><!--ssr-body--></div></body>\n',
				);
				await writeFile(
					join(root, 'src/Page.tsrx'),
					"export function Page() @{ <main>{'ready'}</main> }\n",
				);
				await mkdir(join(root, 'node_modules/@octanejs'), { recursive: true });
				await symlink(PKG_ROOT, join(root, 'node_modules/@octanejs/vite-plugin'), 'dir');
				await writeFile(
					join(root, 'octane.config.ts'),
					`import { RenderRoute } from '@octanejs/vite-plugin';
export default {
	build: { minify: ${minify}, target: false },
	router: { routes: [new RenderRoute({ path: '/', entry: '/src/Page.tsrx' })] },
};
`,
				);

				const [, meta] = octane();
				const resolved = await (
					meta.config as (
						config: UserConfig,
						env: { command: 'build'; mode: string },
					) => Promise<UserConfig>
				)({ root }, { command: 'build', mode: 'production' });

				expect(resolved.build).toMatchObject({ minify, target: false });
			} finally {
				await rm(root, { recursive: true, force: true });
			}
		},
	);

	it('forwards inline renderer rules to the bundled compiler', async () => {
		const [compiler] = await configuredOctane({
			hmr: false,
			renderers: {
				registry: { object: 'octane/universal' },
				boundaries: {
					'@octanejs/object-renderer': {
						Canvas: {
							ownerRenderer: 'dom',
							childRenderer: 'object',
							prop: 'children',
						},
					},
				},
				rules: [{ include: 'src/**/*.object.tsrx', renderer: 'object' }],
			},
		});
		const transform = compiler.transform as (code: string, id: string) => { code: string };
		const result = transform.call(
			{},
			'export function Scene() @{ <node /> }',
			'/repo/src/scenes/Scene.object.tsrx',
		);

		expect(result.code).toMatch(/from ["']octane\/universal["']/);
		expect(() =>
			octane({
				renderers: {
					boundaries: {
						'@octanejs/object-renderer': {
							Canvas: {
								ownerRenderer: 'dom',
								childRenderer: 'missing',
								prop: 'children',
							},
						},
					},
				},
			}),
		).toThrow(/childRenderer references unknown renderer "missing"/);
	});

	it('loads app renderer metadata before transforms and restarts for imported config changes', async () => {
		const root = await mkdtemp(join(tmpdir(), 'octane-vite-renderers-'));
		const configPath = join(root, 'octane.config.ts');
		const rendererConfigPath = join(root, 'renderer.config.ts');
		try {
			await writeFile(
				rendererConfigPath,
				`export const renderers = {
	registry: { object: 'octane/universal' },
	boundaries: {
		'@octanejs/object-renderer': {
			Canvas: { ownerRenderer: 'dom', childRenderer: 'object', prop: 'children' },
		},
	},
	rules: [{ include: 'src/**/*.object.tsrx', renderer: 'object' }],
};
`,
			);
			await writeFile(
				configPath,
				`import { renderers } from './renderer.config.ts';
export default { compiler: { renderers } };
`,
			);
			const watchedRendererConfigPath = await realpath(rendererConfigPath);

			const [compiler, meta] = await configuredOctane({ hmr: false }, root);
			const transform = compiler.transform as (code: string, id: string) => { code: string };
			const appConfigured = transform.call(
				{},
				'export function Scene() @{ <node /> }',
				join(root, 'src/scenes/Scene.object.tsrx'),
			);
			expect(appConfigured.code).toMatch(/from ["']octane\/universal["']/);
			expect(appConfigured.code).toMatch(/['"]object['"]/);

			const add = vi.fn();
			(meta.configureServer as (server: unknown) => void)({
				ws: { on: vi.fn(), send: vi.fn() },
				watcher: { add },
				middlewares: { use: vi.fn() },
			});
			expect(add).toHaveBeenCalledWith(
				expect.arrayContaining([configPath, watchedRendererConfigPath]),
			);

			const restart = vi.fn(async () => undefined);
			const hotUpdate = meta.hotUpdate as {
				handler(context: unknown): Promise<unknown>;
			};
			await hotUpdate.handler.call(
				{ environment: { name: 'client' } },
				{ file: watchedRendererConfigPath, modules: [], server: { restart } },
			);
			expect(restart).toHaveBeenCalledOnce();

			const [inlineCompiler] = await configuredOctane(
				{
					hmr: false,
					renderers: {
						registry: { inline: 'octane/universal' },
						rules: [{ include: 'src/**/*.object.tsrx', renderer: 'inline' }],
					},
				},
				root,
			);
			const inlineConfigured = (
				inlineCompiler.transform as (code: string, id: string) => { code: string }
			).call(
				{},
				'export function Scene() @{ <node /> }',
				join(root, 'src/scenes/Scene.object.tsrx'),
			);
			expect(inlineConfigured.code).toMatch(/['"]inline['"]/);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it("keeps Vite's SPA default without app config and uses 'custom' for routed apps", async () => {
		const [, meta] = octane();
		const config = meta.config as (
			userConfig: object,
			env: object,
		) => Promise<{ appType?: string }>;

		// With no octane.config.ts, Vite keeps its normal SPA HTML handling.
		expect(
			(await config({ root: PKG_ROOT }, { command: 'serve', mode: 'development' })).appType,
		).toBe(undefined);
		// A configured app opts into Octane's SSR router.
		expect(
			(await config({ root: APP_FIXTURE_ROOT }, { command: 'serve', mode: 'development' })).appType,
		).toBe('custom');
		// An explicit user appType wins.
		expect(
			(
				await config(
					{ root: APP_FIXTURE_ROOT, appType: 'spa' },
					{ command: 'serve', mode: 'development' },
				)
			).appType,
		).toBe(undefined);
		// `vite preview` serves static files with Vite's own fallback; the
		// production SSR build is previewed with `octane-preview` instead.
		expect(
			(await config({}, { command: 'serve', mode: 'production', isPreview: true })).appType,
		).toBe(undefined);
	});

	it('configures SSR dependencies only when the Vite build has an SSR environment', async () => {
		const config: InlineConfig = {
			root: PKG_ROOT,
			configFile: false,
			logLevel: 'silent',
			plugins: octane(),
		};
		const workerBuild = await resolveConfig(
			{ ...config, environments: { worker: { consumer: 'server' } }, builder: {} },
			'build',
		);
		expect(Object.keys(workerBuild.environments).sort()).toEqual(['client', 'worker']);

		const ssrBuild = await resolveConfig({ ...config, build: { ssr: 'entry.ts' } }, 'build');
		expect(ssrBuild.environments.ssr.resolve.noExternal).toEqual(
			expect.arrayContaining(['octane', 'octane/compiler']),
		);
	});

	it('keeps routed production chunk URLs independent of the document base', async () => {
		const root = await mkdtemp(join(tmpdir(), 'octane-vite-built-urls-'));
		const userRenderBuiltUrl = vi.fn<RenderBuiltAssetUrl>((filename) =>
			filename === 'assets/custom.js' ? 'https://cdn.example/custom.js' : undefined,
		);
		const userResolveDependencies = vi.fn((_filename: string, dependencies: string[]) => [
			...dependencies,
			'assets/custom-dependency.js',
		]);
		try {
			await writeFile(join(root, 'index.html'), '<main id="root"></main>');
			await writeFile(
				join(root, 'octane.config.ts'),
				`export default {
	router: {
		routes: [{ type: 'render', path: '/', entry: '/src/Page.tsrx', before: [] }],
	},
};
`,
			);
			const [, meta] = octane();
			const config = meta.config as (
				userConfig: UserConfig,
				env: { command: 'build'; mode: string },
			) => Promise<UserConfig>;
			const result = await config(
				{
					root,
					build: {
						modulePreload: {
							polyfill: false,
							resolveDependencies: userResolveDependencies,
						},
					},
					experimental: {
						importGlobRestoreExtension: true,
						renderBuiltUrl: userRenderBuiltUrl,
					},
				},
				{ command: 'build', mode: 'production' },
			);

			expect(result.experimental?.importGlobRestoreExtension).toBe(true);
			const modulePreload = result.build?.modulePreload;
			expect(modulePreload).toMatchObject({ polyfill: false });
			if (!modulePreload || typeof modulePreload !== 'object') {
				throw new Error('expected modulePreload options');
			}
			expect(
				modulePreload.resolveDependencies?.('assets/index.js', ['assets/runtime.js'], {
					hostId: 'index.html',
					hostType: 'html',
				}),
			).toEqual([]);
			expect(
				modulePreload.resolveDependencies?.('assets/Page.js', ['assets/runtime.js'], {
					hostId: 'assets/index.js',
					hostType: 'js',
				}),
			).toEqual(['assets/runtime.js', 'assets/custom-dependency.js']);
			const renderBuiltUrl = result.experimental?.renderBuiltUrl;
			expect(renderBuiltUrl).toBeTypeOf('function');
			const clientJsAsset = {
				type: 'asset',
				hostId: 'assets/hydrate.js',
				hostType: 'js',
				ssr: false,
			} as const;
			expect(renderBuiltUrl?.('assets/custom.js', clientJsAsset)).toBe(
				'https://cdn.example/custom.js',
			);
			expect(renderBuiltUrl?.('assets/Page.js', clientJsAsset)).toEqual({ relative: true });
			expect(renderBuiltUrl?.('assets/Page.css', { ...clientJsAsset, hostType: 'css' })).toBe(
				undefined,
			);
			expect(renderBuiltUrl?.('assets/server.js', { ...clientJsAsset, ssr: true })).toBe(undefined);
			expect(renderBuiltUrl?.('favicon.svg', { ...clientJsAsset, type: 'public' })).toBe(undefined);
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	});

	it('serves the Vite SPA fallback when no octane.config.ts exists', async () => {
		const root = await mkdtemp(join(tmpdir(), 'octane-vite-spa-'));
		await writeFile(join(root, 'index.html'), '<main>Octane SPA shell</main>');
		const server = await createServer({
			root,
			configFile: false,
			logLevel: 'silent',
			plugins: [octane()],
			server: { host: '127.0.0.1', port: 0 },
		});

		try {
			await server.listen();
			const address = server.httpServer?.address();
			if (!address || typeof address !== 'object') throw new Error('dev server has no address');
			const response = await fetch(`http://127.0.0.1:${address.port}/nested/spa-route`);
			expect(response.status).toBe(200);
			expect(await response.text()).toContain('Octane SPA shell');
		} finally {
			await server.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	it('aborts a failed streamed route and ends HEAD without its body in dev', async () => {
		const root = await mkdtemp(join(tmpdir(), 'octane-vite-stream-completion-'));
		const control = Promise.withResolvers<{
			fail: () => void;
			cancelled: Promise<unknown>;
		}>();
		(globalThis as any).__octaneStreamCompletion = control;
		await mkdir(join(root, 'node_modules'));
		await symlink(join(REPO_ROOT, 'packages/octane'), join(root, 'node_modules/octane'), 'dir');
		await writeFile(join(root, 'index.html'), '<main>shell</main>');
		await writeFile(
			join(root, 'octane.config.ts'),
			`function openStream() {
	const cancelled = Promise.withResolvers();
	let producer;
	const body = new ReadableStream({
		start(controller) {
			producer = controller;
			controller.enqueue(new TextEncoder().encode('first-line\\n'));
		},
		cancel: (reason) => cancelled.resolve(reason),
	});
	globalThis.__octaneStreamCompletion.resolve({
		fail: () => producer.error(new Error('producer failed')),
		cancelled: cancelled.promise,
	});
	return body;
}
export default {
	router: {
		routes: [
			{
				type: 'server',
				path: '/warm',
				methods: ['GET'],
				before: [],
				after: [],
				handler: () => new Response('warm'),
			},
			{
				type: 'server',
				path: '/stream',
				methods: ['GET', 'HEAD'],
				before: [],
				after: [],
				handler: () =>
					new Response(openStream(), {
						headers: { 'Content-Type': 'text/plain', 'X-Ready': 'yes' },
					}),
			},
		],
	},
};
`,
		);
		const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
		const server = await createServer({
			root,
			configFile: false,
			logLevel: 'silent',
			plugins: [octane({ hmr: false })],
			server: { host: '127.0.0.1', port: 0, hmr: false, ws: false },
		});
		const exchange = (method: string, onFirstChunk?: () => void) =>
			new Promise<{ status: number; ready: unknown; body: string; aborted: boolean }>(
				(resolve, reject) => {
					const address = server.httpServer?.address();
					if (!address || typeof address !== 'object') throw new Error('no dev server address');
					const client = httpRequest(
						`http://127.0.0.1:${address.port}/stream`,
						{ method, agent: false, headers: { Connection: 'close' } },
						(response) => {
							let body = '';
							let aborted = false;
							response.setEncoding('utf8');
							response.on('data', (chunk: string) => {
								const first = body === '';
								body += chunk;
								if (first) onFirstChunk?.();
							});
							response.on('aborted', () => (aborted = true));
							response.on('error', () => {});
							response.on('close', () =>
								resolve({
									status: response.statusCode ?? 0,
									ready: response.headers['x-ready'],
									body,
									aborted,
								}),
							);
						},
					);
					// Armed with the request, not the response: Node holds a HEAD
					// response's headers until it ends, so a HEAD that waits on its
					// producer never reaches the response callback. The route is warm
					// by now, so the bound covers dispatch and settling, not startup.
					const bound = setTimeout(
						() => client.destroy(new Error(`${method} did not settle without its producer`)),
						2000,
					);
					client.on('close', () => clearTimeout(bound));
					client.on('error', reject);
					client.end();
				},
			);

		try {
			await server.listen();
			// The first routed request pays for the cold SSR loads of
			// octane.config.ts and octane/server, which a loaded runner can stretch
			// past the exchange bound. Pay it on a sibling route, outside any bound.
			const address = server.httpServer?.address();
			if (!address || typeof address !== 'object') throw new Error('no dev server address');
			const warm = await fetch(`http://127.0.0.1:${address.port}/warm`);
			expect(await warm.text()).toBe('warm');

			const failed = await exchange('GET', () => {
				void control.promise.then(({ fail }) => fail());
			});
			expect(failed).toMatchObject({ status: 200, body: 'first-line\n', aborted: true });
			// The failure is reported once; the error page must not be written into
			// a response whose headers were already sent.
			expect(
				logged.mock.calls
					.map(([message]) => message)
					.filter((message) => String(message).startsWith('[@octanejs/vite-plugin]')),
			).toEqual(['[@octanejs/vite-plugin] Request error:']);

			const head = Promise.withResolvers<{
				fail: () => void;
				cancelled: Promise<unknown>;
			}>();
			(globalThis as any).__octaneStreamCompletion = head;
			expect(await exchange('HEAD')).toEqual({
				status: 200,
				ready: 'yes',
				body: '',
				aborted: false,
			});
			await (
				await head.promise
			).cancelled;
		} finally {
			logged.mockRestore();
			delete (globalThis as any).__octaneStreamCompletion;
			await server.close();
			await rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	it('takes the dev request origin from a trusted proxy when server.trustProxy is enabled', async () => {
		const root = await mkdtemp(join(tmpdir(), 'octane-vite-trust-proxy-'));
		await mkdir(join(root, 'node_modules'));
		await symlink(join(REPO_ROOT, 'packages/octane'), join(root, 'node_modules/octane'), 'dir');
		await writeFile(join(root, 'index.html'), '<main>shell</main>');
		await writeFile(
			join(root, 'octane.config.ts'),
			`export default {
	server: { trustProxy: true },
	router: {
		routes: [
			{
				type: 'server',
				path: '/origin',
				methods: ['GET'],
				before: [],
				after: [],
				handler: (context) => new Response(context.url.href),
			},
		],
	},
};
`,
		);
		const server = await createServer({
			root,
			configFile: false,
			logLevel: 'silent',
			plugins: [octane({ hmr: false })],
			server: { host: '127.0.0.1', port: 0, hmr: false, ws: false },
		});
		try {
			await server.listen();
			const address = server.httpServer?.address();
			if (!address || typeof address !== 'object') throw new Error('no dev server address');
			const response = await fetch(`http://127.0.0.1:${address.port}/origin?next=%2F`, {
				headers: { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'app.example.com' },
			});
			expect(response.status).toBe(200);
			expect(await response.text()).toBe('https://app.example.com/origin?next=%2F');
		} finally {
			await server.close();
			await rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	it('routes a dev request by its whole path when it starts with //', async () => {
		const root = await mkdtemp(join(tmpdir(), 'octane-vite-request-target-'));
		await mkdir(join(root, 'node_modules'));
		await symlink(join(REPO_ROOT, 'packages/octane'), join(root, 'node_modules/octane'), 'dir');
		await writeFile(join(root, 'index.html'), '<main>shell</main>');
		await writeFile(
			join(root, 'octane.config.ts'),
			`export default {
	router: {
		routes: [
			{
				type: 'server',
				path: '/*rest',
				methods: ['GET'],
				before: [],
				after: [],
				handler: (context) =>
					Response.json({ url: context.url.href, rest: context.params.rest }),
			},
		],
	},
};
`,
		);
		const server = await createServer({
			root,
			configFile: false,
			logLevel: 'silent',
			plugins: [octane({ hmr: false })],
			server: { host: '127.0.0.1', port: 0, hmr: false, ws: false },
		});
		try {
			await server.listen();
			const address = server.httpServer?.address();
			if (!address || typeof address !== 'object') throw new Error('no dev server address');
			const origin = `http://127.0.0.1:${address.port}`;
			const response = await fetch(`${origin}//evil.example/x?next=%2F`);
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				url: `${origin}//evil.example/x?next=%2F`,
				rest: '/evil.example/x',
			});
		} finally {
			await server.close();
			await rm(root, { recursive: true, force: true });
		}
	}, 30_000);

	it('SSR-loads a manifest-discovered raw binding without app build shims', async () => {
		const root = await mkdtemp(join(tmpdir(), 'octane-vite-raw-binding-'));
		let server: Awaited<ReturnType<typeof createServer>> | null = null;
		const dependencyRoot = join(root, 'node_modules/raw-octane-source');
		try {
			await mkdir(join(dependencyRoot, 'src'), { recursive: true });
			await writeFile(
				join(root, 'package.json'),
				JSON.stringify({
					name: 'zero-shim-metaframework-consumer',
					private: true,
					type: 'module',
					dependencies: { octane: '0.0.0', 'raw-octane-source': '0.0.0' },
				}),
			);
			await writeFile(
				join(dependencyRoot, 'package.json'),
				JSON.stringify({
					name: 'raw-octane-source',
					version: '0.0.0',
					type: 'module',
					exports: './src/index.ts',
					peerDependencies: { octane: '*' },
					octane: { hookSlots: { manual: ['src'] } },
				}),
			);
			await writeFile(
				join(dependencyRoot, 'src/index.ts'),
				"import { renderToStaticMarkup } from 'octane';\n" +
					"import View from './View.tsrx';\n" +
					'export function render() { return renderToStaticMarkup(View).html; }\n',
			);
			await writeFile(
				join(dependencyRoot, 'src/View.tsrx'),
				"export default function View() @{ <p>{'metaframework zero shim'}</p> }\n",
			);
			await writeFile(join(root, 'entry.ts'), "export { render } from 'raw-octane-source';\n");
			await symlink(join(REPO_ROOT, 'packages/octane'), join(root, 'node_modules/octane'), 'dir');

			server = await createServer({
				root,
				configFile: false,
				logLevel: 'silent',
				appType: 'custom',
				plugins: [octane({ hmr: false })],
				server: { middlewareMode: true },
			});

			expect(server.config.optimizeDeps.exclude).toContain('raw-octane-source');
			expect(server.config.ssr.noExternal).toContain('raw-octane-source');
			const loaded = await server.ssrLoadModule('/entry.ts');
			expect(loaded.render()).toBe('<p>metaframework zero shim</p>');
		} finally {
			await server?.close();
			await rm(root, { recursive: true, force: true });
		}
	});
});

describe('resolveOctaneConfig', () => {
	const entry = ['App', '/src/App.tsrx'] as const;

	it('passes router.preHydrate through and validates its shape', () => {
		const resolved = resolveOctaneConfig({
			router: {
				routes: [new RenderRoute({ path: '/', entry })],
				preHydrate: '/src/pre-hydrate.ts',
			},
		});
		expect(resolved.router.preHydrate).toBe('/src/pre-hydrate.ts');
		// Absent stays absent.
		expect(resolveOctaneConfig({}).router.preHydrate).toBe(undefined);
		// Must be a Vite-root path the browser can dynamic-import.
		expect(() =>
			resolveOctaneConfig({ router: { routes: [], preHydrate: 'src/pre-hydrate.ts' } }),
		).toThrow(/preHydrate/);
	});

	it('accepts an integer RenderRoute status and rejects anything else', () => {
		const route = new RenderRoute({ path: '/*splat', entry, status: 404 });
		expect(route.status).toBe(404);
		expect(resolveOctaneConfig({ router: { routes: [route] } }).router.routes[0]).toBe(route);
		expect(() =>
			resolveOctaneConfig({
				router: { routes: [new RenderRoute({ path: '/', entry, status: 4.04 })] },
			}),
		).toThrow(/status/);
	});

	it('accepts importable root boundary entries and rejects runtime functions', () => {
		const resolved = resolveOctaneConfig({
			rootBoundary: {
				pending: '/src/Pending.tsrx',
				catch: ['RootCatch', '/src/Catch.tsrx'],
			},
		});
		expect(resolved.rootBoundary).toEqual({
			pending: '/src/Pending.tsrx',
			catch: ['RootCatch', '/src/Catch.tsrx'],
		});
		expect(() =>
			resolveOctaneConfig({
				// @ts-expect-error Config must be serializable across client/server builds.
				rootBoundary: { pending: () => undefined },
			}),
		).toThrow(/rootBoundary\.pending/);
	});
});

describe('server-only adapter browser stub', () => {
	const [, meta] = octane();
	const resolveId = meta.resolveId as (
		id: string,
		importer?: string,
		options?: { ssr?: boolean },
	) => Promise<string | null>;
	const load = meta.load as (id: string) => Promise<string | undefined>;

	it('client-side imports of adapter packages resolve to the stub, server gets the real one', async () => {
		for (const id of [
			'@octanejs/adapter-cloudflare',
			'@octanejs/adapter-vercel',
			'@ripple-ts/adapter-node',
		]) {
			expect(await resolveId(id, undefined, { ssr: false })).toBe(RESOLVED_ADAPTER_BROWSER_STUB_ID);
		}
		expect(await resolveId('@octanejs/adapter-cloudflare', undefined, { ssr: true })).toBe(null);
		expect(await resolveId('@octanejs/adapter-vercel', undefined, { ssr: true })).toBe(null);
	});

	it('the stub covers the octane adapter surface with no node builtins', async () => {
		const source = (await load(RESOLVED_ADAPTER_BROWSER_STUB_ID)) as string;
		// The union of the listed adapters' public names — a client import of any
		// of them must resolve (and only throw on USE).
		for (const name of ['cloudflare', 'vercel', 'adapt', 'serve']) {
			expect(source).toContain(`export function ${name}`);
		}
		expect(source).not.toContain('node:');
	});
});
