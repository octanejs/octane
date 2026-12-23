import { describe, expect, it } from 'vitest';
import { getOctaneRspackBuildInfo, inferRspackEnvironment } from '../src/index.js';
import { normalizeLoaderOptions, normalizePluginOptions } from '../src/shared.js';

describe('inferRspackEnvironment', () => {
	it.each([
		['web', 'client'],
		['webworker', 'client'],
		['electron-renderer', 'client'],
		['node', 'server'],
		['node22', 'server'],
		['async-node', 'server'],
		['electron-main', 'server'],
		[['es2022', 'node'], 'server'],
		[undefined, 'client'],
	] as const)('maps %j to %s', (target, expected) => {
		expect(inferRspackEnvironment(target)).toBe(expected);
	});
});

describe('declarative options', () => {
	it('copies and freezes loader option arrays', () => {
		const exclude = ['generated'];
		const options = normalizeLoaderOptions({ environment: 'client', exclude });
		exclude.push('later');
		expect(options).toEqual({ environment: 'client', exclude: ['generated'] });
		expect(Object.isFrozen(options)).toBe(true);
		expect(Object.isFrozen(options.exclude)).toBe(true);
	});

	it('normalizes and deeply freezes declarative renderer options', () => {
		const renderers = {
			registry: { object: '/src/object-renderer.js' },
			boundaries: {
				'/src/object-boundaries.js': {
					Canvas: {
						ownerRenderer: 'dom',
						childRenderer: 'object',
						prop: 'children',
					},
				},
			},
			rules: [{ include: ['src/**/*.object.tsrx'], renderer: 'object' }],
		};
		const options = normalizePluginOptions({ renderers });
		renderers.registry.object = '/src/later.js';
		renderers.boundaries['/src/object-boundaries.js'].Canvas.prop = 'content';
		renderers.rules[0].include.push('src/**/*.later.tsrx');
		const normalized = options.renderers!;

		expect(normalized).toMatchObject({
			registry: { object: { module: '/src/object-renderer.js', target: 'universal' } },
			boundaries: {
				'/src/object-boundaries.js': {
					Canvas: {
						ownerRenderer: 'dom',
						childRenderer: 'object',
						prop: 'children',
					},
				},
			},
			rules: [{ include: ['src/**/*.object.tsrx'], renderer: 'object' }],
		});
		expect(Object.isFrozen(normalized)).toBe(true);
		expect(Object.isFrozen(normalized.registry)).toBe(true);
		expect(Object.isFrozen(normalized.registry.object)).toBe(true);
		expect(Object.isFrozen(normalized.boundaries)).toBe(true);
		expect(Object.isFrozen(normalized.boundaries['/src/object-boundaries.js'])).toBe(true);
		expect(Object.isFrozen(normalized.boundaries['/src/object-boundaries.js'].Canvas)).toBe(true);
		expect(Object.isFrozen(normalized.rules)).toBe(true);
		expect(Object.isFrozen(normalized.rules[0].include)).toBe(true);
	});

	it('accepts the plugin-only transpile switch', () => {
		expect(normalizePluginOptions({ transpile: false })).toEqual({ transpile: false });
		expect(() => normalizeLoaderOptions({ transpile: false })).toThrow(
			/unknown option `transpile`/,
		);
	});

	it('keeps CSS-module proof providers on the class-plugin API', () => {
		const provider = () => ({ named: { root: 'mapped_root' } });
		expect(normalizePluginOptions({ cssModuleConstants: true })).toEqual({
			cssModuleConstants: true,
		});
		expect(normalizePluginOptions({ cssModuleConstants: false })).toEqual({
			cssModuleConstants: false,
		});
		expect(normalizePluginOptions({ cssModuleConstants: provider }).cssModuleConstants).toBe(
			provider,
		);
		expect(() => normalizeLoaderOptions({ cssModuleConstants: provider })).toThrow(
			/unknown option `cssModuleConstants`/,
		);
		for (const value of [null, 'yes', {}, []]) {
			expect(() => normalizePluginOptions({ cssModuleConstants: value })).toThrow(
				/cssModuleConstants.*boolean or a provider function/,
			);
		}
	});

	it('copies and freezes plugin-only parallel compilation settings', () => {
		const parallel = { maxWorkers: 2 };
		const options = normalizePluginOptions({ parallel });
		parallel.maxWorkers = 8;

		expect(options.parallel).toEqual({ maxWorkers: 2 });
		expect(Object.isFrozen(options.parallel)).toBe(true);
		expect(normalizePluginOptions({ parallel: false })).toEqual({ parallel: false });
		expect(() => normalizeLoaderOptions({ parallel: true })).toThrow(/unknown option `parallel`/);
	});

	it('accepts plugin-only file routes as a boolean or { dir, out }', () => {
		expect(normalizePluginOptions({ routes: true })).toEqual({ routes: true });
		expect(normalizePluginOptions({ routes: { dir: 'app/routes' } })).toEqual({
			routes: { dir: 'app/routes' },
		});
		expect(() => normalizePluginOptions({ routes: 'src/routes' })).toThrow(
			'`routes` must be a boolean or { dir?, out? }',
		);
		expect(() => normalizeLoaderOptions({ routes: true })).toThrow(/unknown option `routes`/);
	});

	it('preserves explicit Strong-mode choices for the plugin and standalone loader', () => {
		expect(normalizePluginOptions({ strong: true })).toEqual({ strong: true });
		expect(normalizeLoaderOptions({ strong: false })).toEqual({ strong: false });
		expect(normalizePluginOptions({ strongImports: true })).toEqual({ strongImports: true });
	});

	it('normalizes compile-runtime metadata and a plugin-only runtime request', () => {
		const universalRuntime = { runtime: 'lynx', thread: 'background' as const };
		const options = normalizePluginOptions({
			runtime: '@octanejs/lynx/renderer',
			universalRuntime,
		});
		universalRuntime.runtime = 'later';

		expect(options).toEqual({
			runtime: '@octanejs/lynx/renderer',
			universalRuntime: { runtime: 'lynx', thread: 'background' },
		});
		expect(Object.isFrozen(options.universalRuntime)).toBe(true);
		expect(() => normalizeLoaderOptions({ runtime: 'other' })).toThrow(/unknown option `runtime`/);
	});

	it('copies, orders, and deeply freezes layer compiler specializations', () => {
		const layerSpecializations = {
			'worker:main': {
				runtime: '@fixture/main-runtime',
				renderers: {
					registry: { native: '/src/main-renderer.js' },
					default: 'native',
				},
				universalRuntime: { runtime: 'native', thread: 'main-thread' as const },
			},
			'worker:background': {
				universalRuntime: { runtime: 'native', thread: 'background' as const },
			},
		};
		const options = normalizePluginOptions({ layerSpecializations });

		layerSpecializations['worker:main'].runtime = '@fixture/later-runtime';
		layerSpecializations['worker:main'].renderers.registry.native = '/src/later-renderer.js';
		(layerSpecializations['worker:main'].universalRuntime as { thread: string }).thread =
			'background';

		expect(Object.keys(options.layerSpecializations!)).toEqual([
			'worker:background',
			'worker:main',
		]);
		expect(options.layerSpecializations!['worker:main']).toMatchObject({
			runtime: '@fixture/main-runtime',
			renderers: {
				registry: {
					native: { module: '/src/main-renderer.js', target: 'universal' },
				},
				default: 'native',
			},
			universalRuntime: { runtime: 'native', thread: 'main-thread' },
		});
		expect(Object.isFrozen(options.layerSpecializations)).toBe(true);
		expect(Object.isFrozen(options.layerSpecializations!['worker:main'])).toBe(true);
		expect(Object.isFrozen(options.layerSpecializations!['worker:main'].renderers)).toBe(true);
		expect(Object.isFrozen(options.layerSpecializations!['worker:main'].universalRuntime)).toBe(
			true,
		);
		expect(normalizeLoaderOptions({ layerSpecializations })).toHaveProperty(
			'layerSpecializations.worker:main',
		);
	});

	it.each([
		[{ environment: 'worker' }, /environment/],
		[{ hmr: 'webpack' }, /hmr/],
		[{ strong: 'yes' }, /`strong` must be a boolean/],
		[{ strongImports: 'yes' }, /`strongImports` must be a boolean/],
		[{ exclude: 'vendor' }, /exclude/],
		[{ renderers: { default: 'missing' } }, /default references unknown renderer/],
		[{ universalRuntime: { runtime: 'lynx', thread: 'worker' } }, /thread/],
		[{ universalRuntime: { runtime: 'Lynx', thread: 'background' } }, /runtime/],
		[{ layerSpecializations: [] }, /layerSpecializations/],
		[{ layerSpecializations: { '': {} } }, /layer names/],
		[{ layerSpecializations: { main: null } }, /layerSpecializations\.main/],
		[{ layerSpecializations: { main: { environment: 'client' } } }, /unknown/],
		[{ layerSpecializations: { main: { runtime: ' later ' } } }, /runtime/],
		[
			{ layerSpecializations: { main: { universalRuntime: { runtime: 'native', thread: 'ui' } } } },
			/thread/,
		],
		[{ runtime: '' }, /runtime/],
		[{ textTypes: true }, /textTypes/],
		[{ textTypes: { tsconfig: '' } }, /textTypes/],
		[{ textTypes: { tsconfig: 'tsconfig.json', unknown: true } }, /textTypes/],
		[{ transform: () => {} }, /unknown option/],
	] as const)('rejects invalid options %#', (value, message) => {
		expect(() => normalizePluginOptions(value)).toThrow(message);
	});
});

describe('getOctaneRspackBuildInfo', () => {
	it('returns only a complete serializable record', () => {
		const value = {
			canonicalId: '/src/App.tsrx',
			transformKind: 'compile' as const,
			serverRpc: true,
		};
		expect(getOctaneRspackBuildInfo({ buildInfo: { octane: value } })).toBe(value);
		expect(
			getOctaneRspackBuildInfo({
				buildInfo: {
					octane: {
						...value,
						universalRuntime: { runtime: 'lynx', thread: 'background' },
					},
				},
			}),
		).toEqual({
			...value,
			universalRuntime: { runtime: 'lynx', thread: 'background' },
		});
		expect(
			getOctaneRspackBuildInfo({
				buildInfo: {
					octane: {
						...value,
						clientReference: {
							id: 'octane-client-reference-v1:object:/src/App.tsrx',
							moduleId: '/src/App.tsrx',
							renderer: 'object',
						},
					},
				},
			}),
		).toEqual({
			...value,
			clientReference: {
				id: 'octane-client-reference-v1:object:/src/App.tsrx',
				moduleId: '/src/App.tsrx',
				renderer: 'object',
			},
		});
		expect(
			getOctaneRspackBuildInfo({
				buildInfo: {
					octane: {
						...value,
						clientReference: { id: 'partial' },
					},
				},
			}),
		).toBeNull();
		expect(
			getOctaneRspackBuildInfo({ buildInfo: { octane: { ...value, serverRpc: 'yes' } } }),
		).toBeNull();
		expect(
			getOctaneRspackBuildInfo({
				buildInfo: {
					octane: {
						...value,
						universalRuntime: { runtime: 'lynx', thread: 'worker' },
					},
				},
			}),
		).toBeNull();
		expect(getOctaneRspackBuildInfo(null)).toBeNull();
	});
});
