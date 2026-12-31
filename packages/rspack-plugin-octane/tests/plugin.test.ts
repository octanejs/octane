import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { util } from '@rspack/core';

const mocks = vi.hoisted(() => ({
	createOctaneCompiler: vi.fn(),
	discoverSourceDependencies: vi.fn(),
	invalidate: vi.fn(),
	resolveRuntimeRequest: vi.fn(),
}));

vi.mock('octane/compiler/bundler', () => ({
	createOctaneCompiler: mocks.createOctaneCompiler,
	// No data program, as with `data: false`; tests/data-contracts.test.ts builds it for real.
	createDataProgram: () => null,
	DATA_MANIFEST_MODULE: 'octane/data/manifest',
	formatDataDiagnostic: () => '',
	// No `?server` imports; tests/rspack.test.ts writes their declaration for real.
	createServerImportTypes: () => ({ invalidate: () => false, write: () => [] }),
	// The worker hosts' paths, which src/worker-host.js reads as it loads.
	SHARED_WORKER_HOST_PATH: '/_octane/shared-worker.js',
	WORKER_HOST_PATH: '/_octane/worker.js',
}));

import { OctaneRspackPlugin, octaneRspack } from '../src/index.js';

function hook() {
	let callback: ((...args: any[]) => void) | undefined;
	return {
		tap: vi.fn((_name: string, value: (...args: any[]) => void) => {
			callback = value;
		}),
		call: (...args: any[]) => callback?.(...args),
	};
}

function createCompiler(target: unknown = 'node') {
	class DefinePlugin {
		constructor(_definitions: Record<string, string>) {}
		apply() {}
	}
	return {
		options: {
			context: '/project',
			target,
			resolve: { extensions: ['.js'], alias: { '@': '/project/src' } },
			module: { rules: [] as any[] },
		},
		hooks: {
			afterResolvers: hook(),
			finishMake: { tapPromise: vi.fn() },
			invalid: hook(),
			watchRun: hook(),
			thisCompilation: hook(),
		},
		resolverFactory: {
			get: vi.fn(() => ({
				resolveSync: (_context: object, _root: string, request: string) => request,
			})),
		},
		webpack: {
			DefinePlugin,
			optimize: {
				SplitChunksPlugin: class {
					apply() {}
				},
			},
			util,
		},
	};
}

function applyPlugin(plugin: OctaneRspackPlugin, compiler: ReturnType<typeof createCompiler>) {
	plugin.apply(compiler as any);
	compiler.hooks.afterResolvers.call(compiler);
}

describe('OctaneRspackPlugin', () => {
	beforeEach(() => {
		mocks.discoverSourceDependencies.mockReset().mockReturnValue({
			packages: ['@octanejs/raw-binding'],
			dependencies: ['/project/package.json', '/project/node_modules/raw/package.json'],
			missingDependencies: ['/project/node_modules/optional/package.json'],
		});
		mocks.invalidate.mockReset();
		mocks.resolveRuntimeRequest
			.mockReset()
			.mockImplementation((_request, environment) =>
				environment === 'server' ? 'octane/server' : 'octane',
			);
		mocks.createOctaneCompiler.mockReset().mockReturnValue({
			discoverSourceDependencies: mocks.discoverSourceDependencies,
			invalidate: mocks.invalidate,
			resolveRuntimeRequest: mocks.resolveRuntimeRequest,
		});
	});

	it('configures server compilation, runtime resolution, rules, and discovery watching', () => {
		const compiler = createCompiler();
		const plugin = new OctaneRspackPlugin();
		applyPlugin(plugin, compiler);

		expect(mocks.createOctaneCompiler).toHaveBeenCalledWith(
			expect.objectContaining({ root: '/project' }),
		);
		expect(mocks.resolveRuntimeRequest).toHaveBeenCalledWith('octane', 'server');
		expect(compiler.options.resolve.extensions).toEqual(['.tsrx', '.tsx', '.ts', '.js']);
		const aliases = compiler.options.resolve.alias as Record<string, string>;
		expect(aliases['@']).toBe('/project/src');
		expect(aliases['octane$']).toMatch(
			/(?:octane\/server|packages\/octane\/src\/server\/index\.ts)$/,
		);
		expect(compiler.options.module.rules).toHaveLength(2);
		expect(compiler.options.module.rules[0]).toMatchObject({
			type: 'javascript/auto',
			enforce: 'pre',
			use: [
				{ options: expect.objectContaining({ root: '/project', environment: 'server' }) },
				{
					options: expect.objectContaining({ root: '/project', environment: 'server' }),
					parallel: { maxWorkers: 4 },
				},
			],
		});
		expect(compiler.options.module.rules[1]).toEqual({
			test: expect.any(RegExp),
			dependency: { not: 'url' },
			type: 'javascript/auto',
			use: [
				{
					loader: 'builtin:swc-loader',
					options: {
						detectSyntax: 'auto',
						jsc: {
							parser: { decorators: true },
							transform: { decoratorVersion: '2023-11' },
						},
					},
				},
			],
		});

		const compilation = { fileDependencies: new Set(), missingDependencies: new Set() };
		compiler.hooks.thisCompilation.call(compilation);
		expect(compilation.fileDependencies).toEqual(
			new Set(['/project/package.json', '/project/node_modules/raw/package.json']),
		);
		expect(compilation.missingDependencies).toEqual(
			new Set(['/project/node_modules/optional/package.json']),
		);
		expect(plugin.sourceDependencies).toEqual(['@octanejs/raw-binding']);

		compiler.hooks.invalid.call('/project/package.json');
		expect(mocks.invalidate).toHaveBeenCalledWith('/project/package.json');
		compiler.hooks.thisCompilation.call({
			fileDependencies: new Set(),
			missingDependencies: new Set(),
		});
		expect(mocks.discoverSourceDependencies).toHaveBeenCalledTimes(2);
	});

	it.each([
		['default settings', undefined, 4],
		['explicit enablement', true, 4],
		['empty worker settings', {}, 4],
		['a custom worker limit', { maxWorkers: 2 }, 2],
	] as const)('compiles modules in parallel with %s', (_label, parallel, maxWorkers) => {
		const compiler = createCompiler('web');
		applyPlugin(new OctaneRspackPlugin(parallel === undefined ? {} : { parallel }), compiler);

		const use = compiler.options.module.rules[0].use;
		expect(use).toHaveLength(2);
		expect(use[0]).toMatchObject({
			options: expect.objectContaining({ root: '/project', environment: 'client' }),
		});
		expect(use[0]).not.toHaveProperty('parallel');
		expect(use[1]).toMatchObject({
			options: expect.objectContaining({ root: '/project', environment: 'client' }),
			parallel: { maxWorkers },
		});
	});

	it('retains the standalone loader pipeline when parallel compilation is disabled', () => {
		const compiler = createCompiler('web');
		applyPlugin(new OctaneRspackPlugin({ parallel: false }), compiler);

		expect(compiler.options.module.rules[0].use).toEqual([
			{
				loader: expect.any(String),
				options: expect.objectContaining({ root: '/project', environment: 'client' }),
			},
		]);
	});

	it('uses a main-thread, non-worker loader only for opted-in production text analysis', () => {
		const production = createCompiler('web');
		(production.options as any).mode = 'production';
		(production.options as any).cache = { type: 'persistent', version: 'user-cache' };
		applyPlugin(new OctaneRspackPlugin({ textTypes: { tsconfig: 'tsconfig.json' } }), production);
		expect(production.options.module.rules[0].use).toEqual([
			{
				loader: expect.any(String),
				options: expect.objectContaining({
					textTypes: { tsconfig: '/project/tsconfig.json' },
				}),
			},
		]);
		const ordinary = createCompiler('web');
		(ordinary.options as any).mode = 'production';
		(ordinary.options as any).cache = { type: 'persistent', version: 'user-cache' };
		applyPlugin(new OctaneRspackPlugin(), ordinary);
		expect((ordinary.options as any).cache.version).not.toBe(
			(production.options as any).cache.version,
		);
		const development = createCompiler('web');
		(development.options as any).mode = 'development';
		applyPlugin(new OctaneRspackPlugin({ textTypes: { tsconfig: 'tsconfig.json' } }), development);
		expect(development.options.module.rules[0].use).toHaveLength(2);
		expect(development.options.module.rules[0].use[1].parallel).toEqual({ maxWorkers: 4 });
		expect(development.options.module.rules[0].use[1].options).not.toHaveProperty('textTypes');
	});

	it('honors explicit client mode and serializable loader options', () => {
		const existingHostPath = process.execPath;
		const compiler = createCompiler('node');
		const plugin = octaneRspack({
			environment: 'client',
			runtime: '@octanejs/lynx/renderer',
			universalRuntime: { runtime: 'lynx', thread: 'background' },
			hmr: false,
			dev: true,
			exclude: ['generated'],
			renderers: {
				registry: {
					object: '/src/object-renderer.js',
					'host-path-lookalike': existingHostPath,
				},
				boundaries: {
					'/src/object-boundaries.js': {
						Canvas: {
							ownerRenderer: 'dom',
							childRenderer: 'object',
							prop: 'children',
						},
					},
				},
				rules: [{ include: '**/*.object.tsrx', renderer: 'object' }],
			},
			transpile: false,
		});
		applyPlugin(plugin, compiler);

		expect(mocks.resolveRuntimeRequest).not.toHaveBeenCalled();
		const aliases = compiler.options.resolve.alias as Record<string, string>;
		expect(aliases['octane$']).toMatch(
			/(?:@octanejs\/lynx\/renderer|packages\/lynx\/src\/renderer\.ts)$/,
		);
		expect(aliases['/src/object-renderer.js$']).toBe('/project/src/object-renderer.js');
		expect(aliases[`${existingHostPath}$`]).toBe(
			resolve('/project', existingHostPath.replace(/^[/\\]+/, '')),
		);
		expect(compiler.options.module.rules).toHaveLength(1);
		const loaderOptions = compiler.options.module.rules[0].use[0].options;
		expect(loaderOptions).toMatchObject({
			root: '/project',
			environment: 'client',
			hmr: false,
			dev: true,
			exclude: ['generated'],
			universalRuntime: { runtime: 'lynx', thread: 'background' },
			renderers: expect.objectContaining({
				default: 'dom',
				signature: expect.stringMatching(/^octane-renderers-v4:/),
				boundaries: {
					'/src/object-boundaries.js': {
						Canvas: {
							ownerRenderer: 'dom',
							childRenderer: 'object',
							prop: 'children',
						},
					},
				},
			}),
		});
		expect(mocks.createOctaneCompiler).toHaveBeenCalledWith(
			expect.objectContaining({
				renderers: expect.objectContaining({
					registry: expect.objectContaining({
						object: expect.objectContaining({
							module: '/src/object-renderer.js',
							target: 'universal',
						}),
					}),
				}),
				universalRuntime: { runtime: 'lynx', thread: 'background' },
			}),
		);
	});

	it.each([true, false])('forwards strong: %s to discovery and module compilation', (strong) => {
		const compiler = createCompiler('web');
		const knownAttributeSpreads = [
			{ source: '@stylexjs/stylex', imported: 'attrs', fields: ['class', 'style'] },
			{
				source: '@stylexjs/stylex',
				imported: 'props',
				fields: ['className', 'style'],
				style: 'object' as const,
			},
		];
		applyPlugin(
			new OctaneRspackPlugin({ strong, strongImports: strong, knownAttributeSpreads }),
			compiler,
		);

		expect(mocks.createOctaneCompiler).toHaveBeenCalledWith(
			expect.objectContaining({
				root: '/project',
				strong,
				strongImports: strong,
				knownAttributeSpreads,
			}),
		);
		expect(compiler.options.module.rules[0].use[0].options).toMatchObject({
			strong,
			strongImports: strong,
			knownAttributeSpreads,
		});
	});

	it('specializes compiler and runtime resolution by Rspack layer', () => {
		const compiler = createCompiler('web');
		const plugin = new OctaneRspackPlugin({
			runtime: '@fixture/background-runtime',
			renderers: {
				registry: { native: '/src/background-renderer.js' },
				default: 'native',
			},
			universalRuntime: { runtime: 'native', thread: 'background' },
			layerSpecializations: {
				'octane:main-thread': {
					runtime: '@fixture/main-runtime',
					renderers: {
						registry: { native: '/src/main-renderer.js' },
						default: 'native',
					},
					universalRuntime: { runtime: 'native', thread: 'main-thread' },
				},
			},
			transpile: false,
		});
		applyPlugin(plugin, compiler);

		expect(mocks.createOctaneCompiler).toHaveBeenCalledTimes(2);
		expect(mocks.createOctaneCompiler).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				renderers: expect.objectContaining({
					default: 'native',
					registry: expect.objectContaining({
						native: expect.objectContaining({ module: '/src/background-renderer.js' }),
					}),
				}),
				universalRuntime: { runtime: 'native', thread: 'background' },
			}),
		);
		expect(mocks.createOctaneCompiler).toHaveBeenNthCalledWith(
			2,
			expect.objectContaining({
				renderers: expect.objectContaining({
					default: 'native',
					registry: expect.objectContaining({
						native: expect.objectContaining({ module: '/src/main-renderer.js' }),
					}),
				}),
				universalRuntime: { runtime: 'native', thread: 'main-thread' },
			}),
		);

		const aliases = compiler.options.resolve.alias as Record<string, string>;
		expect(aliases['octane$']).toBe('@fixture/background-runtime');
		expect(aliases['/src/background-renderer.js$']).toBe('/project/src/background-renderer.js');
		expect(aliases['/src/main-renderer.js$']).toBe('/project/src/main-renderer.js');
		expect(compiler.options.module.rules).toHaveLength(2);
		expect(compiler.options.module.rules[0].use[0].options).toMatchObject({
			universalRuntime: { runtime: 'native', thread: 'background' },
			layerSpecializations: {
				'octane:main-thread': expect.objectContaining({
					runtime: '@fixture/main-runtime',
					universalRuntime: { runtime: 'native', thread: 'main-thread' },
				}),
			},
		});
		expect(compiler.options.module.rules[1]).toEqual({
			issuerLayer: 'octane:main-thread',
			resolve: { alias: { octane$: '@fixture/main-runtime' } },
		});
	});

	it('watches the union of base and layer-specialized source dependencies', () => {
		const invalidations = new Map<string, ReturnType<typeof vi.fn>>();
		mocks.createOctaneCompiler.mockImplementation((options) => {
			const thread = options.universalRuntime?.thread ?? 'base';
			const invalidate = vi.fn();
			invalidations.set(thread, invalidate);
			return {
				discoverSourceDependencies: () => ({
					packages: [`@fixture/${thread}`, '@fixture/shared'],
					dependencies: [`/project/${thread}.json`, '/project/shared.json'],
					missingDependencies: [`/project/${thread}.missing`],
				}),
				invalidate,
				resolveRuntimeRequest: mocks.resolveRuntimeRequest,
			};
		});
		const compiler = createCompiler('node');
		const plugin = new OctaneRspackPlugin({
			universalRuntime: { runtime: 'native', thread: 'background' },
			layerSpecializations: {
				'octane:main-thread': {
					universalRuntime: { runtime: 'native', thread: 'main-thread' },
				},
			},
		});
		applyPlugin(plugin, compiler);

		const compilation = { fileDependencies: new Set(), missingDependencies: new Set() };
		compiler.hooks.thisCompilation.call(compilation);
		expect(compilation.fileDependencies).toEqual(
			new Set(['/project/background.json', '/project/main-thread.json', '/project/shared.json']),
		);
		expect(compilation.missingDependencies).toEqual(
			new Set(['/project/background.missing', '/project/main-thread.missing']),
		);
		expect(plugin.sourceDependencies).toEqual([
			'@fixture/background',
			'@fixture/main-thread',
			'@fixture/shared',
		]);

		compiler.hooks.invalid.call('/project/package.json');
		expect(invalidations.get('background')).toHaveBeenCalledWith('/project/package.json');
		expect(invalidations.get('main-thread')).toHaveBeenCalledWith('/project/package.json');
	});

	it('salts persistent caches with the normalized renderer configuration', () => {
		const createCachedCompiler = () => {
			const compiler = createCompiler('web');
			(compiler.options as any).cache = { type: 'persistent', version: 'user-cache' };
			return compiler;
		};
		const dom = createCachedCompiler();
		const object = createCachedCompiler();
		const boundedObject = createCachedCompiler();
		const nativeBackground = createCachedCompiler();
		const nativeMain = createCachedCompiler();
		const layeredBackground = createCachedCompiler();
		const layeredMain = createCachedCompiler();

		applyPlugin(new OctaneRspackPlugin(), dom);
		applyPlugin(
			new OctaneRspackPlugin({
				renderers: {
					registry: { object: '/src/object-renderer.js' },
					default: 'object',
				},
			}),
			object,
		);
		applyPlugin(
			new OctaneRspackPlugin({
				renderers: {
					registry: { object: '/src/object-renderer.js' },
					default: 'object',
					boundaries: {
						'/src/object-boundaries.js': {
							Canvas: {
								ownerRenderer: 'dom',
								childRenderer: 'object',
								prop: 'children',
							},
						},
					},
				},
			}),
			boundedObject,
		);
		applyPlugin(
			new OctaneRspackPlugin({
				runtime: '@octanejs/lynx/renderer',
				universalRuntime: { runtime: 'lynx', thread: 'background' },
			}),
			nativeBackground,
		);
		applyPlugin(
			new OctaneRspackPlugin({
				runtime: '@octanejs/lynx/renderer',
				universalRuntime: { runtime: 'lynx', thread: 'main-thread' },
			}),
			nativeMain,
		);
		applyPlugin(
			new OctaneRspackPlugin({
				layerSpecializations: {
					main: { universalRuntime: { runtime: 'lynx', thread: 'background' } },
				},
			}),
			layeredBackground,
		);
		applyPlugin(
			new OctaneRspackPlugin({
				layerSpecializations: {
					main: { universalRuntime: { runtime: 'lynx', thread: 'main-thread' } },
				},
			}),
			layeredMain,
		);

		expect((dom.options as any).cache.version).toMatch(/^user-cache\|octane-rspack@/);
		expect((object.options as any).cache.version).toMatch(/^user-cache\|octane-rspack@/);
		expect((boundedObject.options as any).cache.version).toMatch(/^user-cache\|octane-rspack@/);
		expect((object.options as any).cache.version).not.toBe((dom.options as any).cache.version);
		expect((boundedObject.options as any).cache.version).not.toBe(
			(object.options as any).cache.version,
		);
		expect((nativeBackground.options as any).cache.version).not.toBe(
			(nativeMain.options as any).cache.version,
		);
		expect((layeredBackground.options as any).cache.version).not.toBe(
			(layeredMain.options as any).cache.version,
		);

		// requireDirective flips which modules compile vs pass through, so a
		// toggle must never reuse cached transform results.
		const directive = createCachedCompiler();
		applyPlugin(new OctaneRspackPlugin({ requireDirective: true }), directive);
		expect((directive.options as any).cache.version).toMatch(/^user-cache\|octane-rspack@/);
		expect((directive.options as any).cache.version).not.toBe((dom.options as any).cache.version);

		const strong = createCachedCompiler();
		const explicitCompatibility = createCachedCompiler();
		applyPlugin(new OctaneRspackPlugin({ strong: true }), strong);
		applyPlugin(new OctaneRspackPlugin({ strong: false }), explicitCompatibility);
		expect((strong.options as any).cache.version).not.toBe((dom.options as any).cache.version);
		const strongImports = createCachedCompiler();
		applyPlugin(new OctaneRspackPlugin({ strong: true, strongImports: true }), strongImports);
		expect((strongImports.options as any).cache.version).not.toBe(
			(strong.options as any).cache.version,
		);
		expect((explicitCompatibility.options as any).cache.version).toBe(
			(dom.options as any).cache.version,
		);
		const knownShape = createCachedCompiler();
		const changedShape = createCachedCompiler();
		const sameShape = createCachedCompiler();
		const objectStyle = createCachedCompiler();
		for (const [compiler, fields, style] of [
			[knownShape, ['class', 'style']],
			[sameShape, ['class', 'style']],
			[changedShape, ['class']],
			[objectStyle, ['class', 'style'], 'object'],
		] as const) {
			applyPlugin(
				new OctaneRspackPlugin({
					knownAttributeSpreads: [{ source: '@stylexjs/stylex', imported: 'attrs', fields, style }],
				}),
				compiler,
			);
		}
		expect((knownShape.options as any).cache.version).not.toBe((dom.options as any).cache.version);
		expect((knownShape.options as any).cache.version).not.toBe(
			(changedShape.options as any).cache.version,
		);
		expect((knownShape.options as any).cache.version).not.toBe(
			(objectStyle.options as any).cache.version,
		);
		expect((knownShape.options as any).cache.version).toBe(
			(sameShape.options as any).cache.version,
		);
	});

	it('resolves a relative root from the Rspack context', () => {
		const compiler = createCompiler('web');
		applyPlugin(new OctaneRspackPlugin({ root: 'apps/site' }), compiler);
		expect(mocks.createOctaneCompiler).toHaveBeenCalledWith(
			expect.objectContaining({ root: '/project/apps/site' }),
		);
	});

	it('rejects invalid options at the public constructor', () => {
		expect(() => new OctaneRspackPlugin({ profile: 'yes' } as any)).toThrow(/profile/);
		expect(() => new OctaneRspackPlugin({ strong: 'yes' } as any)).toThrow(
			/`strong` must be a boolean/,
		);
		expect(() => new OctaneRspackPlugin({ parallel: 'yes' } as any)).toThrow(/parallel/);
		for (const maxWorkers of [0, -1, 1.5, '2']) {
			expect(() => new OctaneRspackPlugin({ parallel: { maxWorkers } } as any)).toThrow(
				/maxWorkers/,
			);
		}
		expect(() => new OctaneRspackPlugin({ parallel: { workers: 2 } } as any)).toThrow(
			/parallel\.workers/,
		);
		expect(() => new OctaneRspackPlugin({ parallelUse: false } as any)).toThrow(
			/unknown option `parallelUse`/,
		);
	});
});
