import { describe, expect, it } from 'vitest';
import {
	DOM_RENDERER_ID,
	DOM_RENDERER_MODULE,
	normalizeRendererConfig,
	resolveRendererForFile,
} from 'octane/compiler/renderers';
import { resolveRendererForFile as resolveRendererFromBundler } from 'octane/compiler/bundler';

describe('renderer configuration', () => {
	it('keeps the existing DOM renderer as the complete default', () => {
		const config = normalizeRendererConfig();

		expect(config).toMatchObject({
			default: DOM_RENDERER_ID,
			registry: {
				dom: {
					module: DOM_RENDERER_MODULE,
					target: 'dom',
					server: 'render',
					text: 'host',
					capabilities: [],
				},
			},
			boundaries: {},
			rules: [],
		});
		expect(config.signature).toMatch(/^octane-renderers-v4:/);
		expect(resolveRendererForFile(config, '/src/App.tsrx')).toEqual({
			id: 'dom',
			module: 'octane',
			target: 'dom',
			server: 'render',
			text: 'host',
			capabilities: [],
		});
	});

	it('normalizes compiler and runtime metadata for a client-only renderer', () => {
		const config = normalizeRendererConfig({
			registry: {
				three: {
					module: '@octanejs/three/renderer',
					server: 'client-only',
					intrinsics: '@octanejs/three/intrinsics',
					text: 'ignore',
					capabilities: ['visibility', 'local-host-callback', 'visibility'],
				},
			},
			boundaries: {
				'@octanejs/three': {
					Canvas: {
						ownerRenderer: 'dom',
						childRenderer: 'three',
						prop: 'children',
						server: 'omit-child',
					},
				},
			},
			rules: [{ include: '**/*.three.tsrx', renderer: 'three' }],
		});

		expect(config.registry.three).toEqual({
			module: '@octanejs/three/renderer',
			target: 'universal',
			server: 'client-only',
			intrinsics: '@octanejs/three/intrinsics',
			text: 'ignore',
			capabilities: ['local-host-callback', 'visibility'],
		});
		expect(config.boundaries['@octanejs/three'].Canvas.server).toBe('omit-child');
		expect(Object.isFrozen(config.registry.three.capabilities)).toBe(true);
		expect(resolveRendererForFile(config, '/src/Scene.three.tsrx')).toEqual({
			id: 'three',
			...config.registry.three,
		});
		expect(normalizeRendererConfig(config).signature).toBe(config.signature);
	});

	it('normalizes renderer validation as frozen, canonical data', () => {
		const config = normalizeRendererConfig({
			registry: {
				native: {
					module: '@octanejs/native/renderer',
					validation: {
						allowedTags: ['text', 'raw-text', 'text', 'label'],
						textHosts: ['raw-text', 'raw-text'],
						textParents: ['text', 'label', 'text'],
						forbiddenGlobals: ['window', 'document', 'window'],
						forbiddenImports: ['react-dom', '@browser/runtime', 'react-dom'],
						forbiddenModuleBlocks: ['worker', 'server', 'worker'],
						hostProps: {
							view: ['bind*', 'className', 'bind*'],
							'*': ['id', 'data-*'],
							text: ['value'],
						},
					},
				},
			},
		});

		expect(config.registry.native.validation).toEqual({
			allowedTags: ['label', 'raw-text', 'text'],
			textHosts: ['raw-text'],
			textParents: ['label', 'text'],
			forbiddenGlobals: ['document', 'window'],
			forbiddenImports: ['@browser/runtime', 'react-dom'],
			forbiddenModuleBlocks: ['server', 'worker'],
			hostProps: {
				'*': ['data-*', 'id'],
				text: ['value'],
				view: ['bind*', 'className'],
			},
		});
		expect(Object.isFrozen(config.registry.native.validation)).toBe(true);
		expect(Object.isFrozen(config.registry.native.validation!.textParents)).toBe(true);
		expect(Object.isFrozen(config.registry.native.validation!.hostProps)).toBe(true);
		expect(Object.isFrozen(config.registry.native.validation!.hostProps!.view)).toBe(true);

		const reordered = normalizeRendererConfig({
			registry: {
				native: {
					module: '@octanejs/native/renderer',
					validation: {
						allowedTags: ['label', 'text', 'raw-text'],
						hostProps: {
							text: ['value'],
							'*': ['data-*', 'id'],
							view: ['className', 'bind*'],
						},
						forbiddenModuleBlocks: ['server', 'worker'],
						forbiddenImports: ['react-dom', '@browser/runtime'],
						forbiddenGlobals: ['window', 'document'],
						textHosts: ['raw-text'],
						textParents: ['text', 'label'],
					},
				},
			},
		});
		expect(reordered.signature).toBe(config.signature);
		expect(normalizeRendererConfig(config).signature).toBe(config.signature);
	});

	it('normalizes first-screen event patterns as frozen renderer metadata', () => {
		const config = normalizeRendererConfig({
			registry: {
				native: {
					module: '@octanejs/native/renderer',
					capabilities: ['main-thread-render-only'],
					firstScreenEvents: ['onUpdate', 'bind*', 'onUpdate', 'catch*'],
				},
			},
		});

		expect(config.registry.native.firstScreenEvents).toEqual(['bind*', 'catch*', 'onUpdate']);
		expect(Object.isFrozen(config.registry.native.firstScreenEvents)).toBe(true);
		const reordered = normalizeRendererConfig({
			registry: {
				native: {
					module: '@octanejs/native/renderer',
					firstScreenEvents: ['catch*', 'onUpdate', 'bind*'],
					capabilities: ['main-thread-render-only'],
				},
			},
		});
		expect(reordered.signature).toBe(config.signature);
		expect(normalizeRendererConfig(config).signature).toBe(config.signature);
		const differentPatterns = normalizeRendererConfig({
			registry: {
				native: {
					module: '@octanejs/native/renderer',
					capabilities: ['main-thread-render-only'],
					firstScreenEvents: ['bind*', 'onUpdate'],
				},
			},
		});
		expect(differentPatterns.signature).not.toBe(config.signature);
	});

	it('keeps an optional thread-function runtime module in renderer identity', () => {
		const config = normalizeRendererConfig({
			registry: {
				native: {
					module: '@octanejs/native/renderer',
					threadFunctionsModule: '@octanejs/native/thread-functions',
				},
			},
		});

		expect(config.registry.native.threadFunctionsModule).toBe('@octanejs/native/thread-functions');
		expect(normalizeRendererConfig(config).signature).toBe(config.signature);
		expect(
			normalizeRendererConfig({
				registry: {
					native: {
						module: '@octanejs/native/renderer',
						threadFunctionsModule: '@octanejs/native/other-thread-functions',
					},
				},
			}).signature,
		).not.toBe(config.signature);
	});

	it('normalizes renderer-owned child regions by stable module and export identity', () => {
		const config = normalizeRendererConfig({
			registry: { three: '@octanejs/three/renderer' },
			boundaries: {
				'@octanejs/three': {
					Html: {
						ownerRenderer: 'three',
						childRenderer: 'dom',
						prop: 'children',
					},
					Canvas: {
						ownerRenderer: 'dom',
						childRenderer: 'three',
						prop: 'children',
					},
				},
			},
		});

		expect(config.boundaries).toEqual({
			'@octanejs/three': {
				Canvas: {
					ownerRenderer: 'dom',
					childRenderer: 'three',
					prop: 'children',
				},
				Html: {
					ownerRenderer: 'three',
					childRenderer: 'dom',
					prop: 'children',
				},
			},
		});
		expect(Object.isFrozen(config.boundaries)).toBe(true);
		expect(Object.isFrozen(config.boundaries['@octanejs/three'])).toBe(true);
		expect(Object.isFrozen(config.boundaries['@octanejs/three'].Canvas)).toBe(true);

		const reordered = normalizeRendererConfig({
			registry: { three: '@octanejs/three/renderer' },
			boundaries: {
				'@octanejs/three': {
					Canvas: config.boundaries['@octanejs/three'].Canvas,
					Html: config.boundaries['@octanejs/three'].Html,
				},
			},
		});
		expect(reordered.signature).toBe(config.signature);
	});

	it('uses ordered first-match rules across portable module IDs', () => {
		const config = {
			registry: {
				object: { module: '@octanejs/object-renderer', target: 'universal' },
				three: '@octanejs/three/renderer',
			},
			rules: [
				{
					include: 'src/scenes/**/*.{tsrx,tsx}',
					exclude: '**/*.object.tsrx',
					renderer: 'three',
				},
				{ include: '**/*.object.tsrx', renderer: 'object' },
			],
		};

		// Both rules match, but the declaration-order winner owns ordinary scenes.
		expect(resolveRendererForFile(config, '/src/scenes/Model.tsrx')).toMatchObject({
			id: 'three',
			module: '@octanejs/three/renderer',
			target: 'universal',
		});
		// An exclusion only skips its rule; later rules still get a chance to match.
		expect(
			resolveRendererForFile(config, String.raw`\src\scenes\Model.object.tsrx?raw`),
		).toMatchObject({
			id: 'object',
			module: '@octanejs/object-renderer',
		});
		expect(resolveRendererFromBundler(config, '/src/App.tsrx').id).toBe('dom');
	});

	it('preserves renderer selection across normalized, cloned, and mutable input', () => {
		const config = {
			registry: {
				object: '@octanejs/object-renderer',
				three: '@octanejs/three/renderer',
			},
			rules: [
				{
					include: 'src/scenes/**/*.{tsrx,tsx}',
					exclude: '**/*.object.tsrx',
					renderer: 'three',
				},
				{ include: '**/*.object.tsrx', renderer: 'object' },
			],
		};
		const normalized = normalizeRendererConfig(config);
		const cloned = JSON.parse(JSON.stringify(normalized));
		const filenames = [
			'/src/scenes/Hero.tsrx',
			String.raw`\src\scenes\Hero.object.tsrx?raw`,
			'/src/App.tsrx#client',
		];

		const expectedIds = ['three', 'object', 'dom'];
		for (const input of [config, normalized, cloned]) {
			expect(filenames.map((filename) => resolveRendererForFile(input, filename).id)).toEqual(
				expectedIds,
			);
		}
		expect(Object.keys(normalized)).toEqual([
			'default',
			'registry',
			'rules',
			'boundaries',
			'signature',
		]);

		config.rules[0].renderer = 'object';
		expect(resolveRendererForFile(config, '/src/scenes/Hero.tsrx').id).toBe('object');
		config.rules[0].include = '**/*.{tsrx}';
		expect(() => resolveRendererForFile(config, '/src/scenes/Hero.tsrx')).toThrow(
			/braces must contain two or more/,
		);
	});

	it('produces a stable cache signature without erasing semantic rule order', () => {
		const first = normalizeRendererConfig({
			registry: { three: '@octanejs/three/renderer', object: '/src/object-renderer.js' },
			rules: [
				{
					include: ['**/*.three.tsrx', '**/*.scene.tsrx'],
					renderer: 'three',
				},
				{ include: '**/*.object.tsrx', renderer: 'object' },
			],
		});
		const equivalent = normalizeRendererConfig({
			registry: {
				object: { module: '/src/object-renderer.js', target: 'universal' },
				three: '@octanejs/three/renderer',
			},
			rules: [
				{
					include: ['**/*.scene.tsrx', '**/*.three.tsrx'],
					renderer: 'three',
				},
				{ include: '**/*.object.tsrx', renderer: 'object' },
			],
		});
		const reordered = normalizeRendererConfig({
			registry: equivalent.registry,
			rules: [...equivalent.rules].reverse(),
		});

		expect(equivalent.signature).toBe(first.signature);
		expect(reordered.signature).not.toBe(first.signature);
	});

	it('rejects ambiguous or non-portable declarations during config loading', () => {
		expect(() =>
			normalizeRendererConfig({
				registry: { three: '@octanejs/three/renderer' },
				default: 'missing',
			}),
		).toThrow(/default references unknown renderer "missing"/);
		expect(() => normalizeRendererConfig({ registry: { three: './renderer.js' } })).toThrow(
			/package or project-root module ID/,
		);
		expect(() => normalizeRendererConfig({ registry: { dom: 'octane' } })).toThrow(
			/registry\.dom is built in/,
		);
		expect(() =>
			normalizeRendererConfig({
				registry: { three: '@octanejs/three/renderer' },
				rules: [{ include: '**/*.{tsrx}', renderer: 'three' }],
			}),
		).toThrow(/braces must contain two or more/);
		expect(() =>
			normalizeRendererConfig({
				registry: { three: '@octanejs/three/renderer' },
				boundaries: {
					'@octanejs/three': {
						Canvas: {
							ownerRenderer: 'dom',
							childRenderer: 'missing',
							prop: 'children',
						},
					},
				},
			}),
		).toThrow(/childRenderer references unknown renderer "missing"/);
		expect(() =>
			normalizeRendererConfig({
				registry: { three: '@octanejs/three/renderer' },
				boundaries: {
					'@octanejs/three': {
						Canvas: {
							ownerRenderer: 'three',
							childRenderer: 'three',
							prop: 'children',
						},
					},
				},
			}),
		).toThrow(/must switch renderers/);
		for (const prop of ['key', '__proto__']) {
			expect(() =>
				normalizeRendererConfig({
					registry: { three: '@octanejs/three/renderer' },
					boundaries: {
						'@octanejs/three': {
							Canvas: {
								ownerRenderer: 'dom',
								childRenderer: 'three',
								prop,
							},
						},
					},
				}),
			).toThrow(new RegExp(`\\.prop cannot be "${prop}".*cannot carry`));
		}
		expect(() =>
			normalizeRendererConfig({
				registry: {
					three: { module: '@octanejs/three/renderer', server: 'render' },
				},
			}),
		).toThrow(/cannot be "render"/);
		expect(() =>
			normalizeRendererConfig({
				registry: {
					three: { module: '@octanejs/three/renderer', text: 'coerce' },
				},
			}),
		).toThrow(/\.text must be "reject", "ignore", or "host"/);
		expect(() =>
			normalizeRendererConfig({
				registry: {
					three: { module: '@octanejs/three/renderer', intrinsics: './intrinsics' },
				},
			}),
		).toThrow(/\.intrinsics must be a package or project-root module ID/);
		expect(() =>
			normalizeRendererConfig({
				registry: {
					three: { module: '@octanejs/three/renderer', capabilities: ['Bad Capability'] },
				},
			}),
		).toThrow(/capabilities\[0\].*lowercase renderer ID/);
		expect(() =>
			normalizeRendererConfig({
				registry: {
					three: {
						module: '@octanejs/three/renderer',
						validation: () => undefined,
					} as any,
				},
			}),
		).toThrow(/validation must be a data-only renderer validation object/);
		expect(() =>
			normalizeRendererConfig({
				registry: {
					three: {
						module: '@octanejs/three/renderer',
						validation: { callback: 'not-data' },
					} as any,
				},
			}),
		).toThrow(/validation\.callback is not a supported option/);
		expect(() =>
			normalizeRendererConfig({
				registry: {
					three: {
						module: '@octanejs/three/renderer',
						validation: { textParents: ['View'] },
					},
				},
			}),
		).toThrow(/textParents\[0\].*host element name beginning with a lowercase letter/);
		expect(() =>
			normalizeRendererConfig({
				registry: {
					three: {
						module: '@octanejs/three/renderer',
						validation: { textHosts: ['RawText'] },
					},
				},
			}),
		).toThrow(/textHosts\[0\].*host element name beginning with a lowercase letter/);
		expect(() =>
			normalizeRendererConfig({
				registry: {
					three: {
						module: '@octanejs/three/renderer',
						validation: { forbiddenGlobals: ['globalThis\.document'] },
					},
				},
			}),
		).toThrow(/forbiddenGlobals\[0\].*JavaScript identifier/);
		expect(() =>
			normalizeRendererConfig({
				registry: {
					three: {
						module: '@octanejs/three/renderer',
						validation: { forbiddenImports: ['./browser-runtime'] },
					},
				},
			}),
		).toThrow(/forbiddenImports\[0\].*package or project-root module ID/);
		expect(() =>
			normalizeRendererConfig({
				registry: {
					three: {
						module: '@octanejs/three/renderer',
						validation: { forbiddenModuleBlocks: ['client'] as never },
					},
				},
			}),
		).toThrow(/forbiddenModuleBlocks\[0\] must be "server", "worker" or "sharedWorker"/);
		expect(() =>
			normalizeRendererConfig({
				registry: {
					three: {
						module: '@octanejs/three/renderer',
						validation: { hostProps: { view: ['data-*suffix'] } },
					},
				},
			}),
		).toThrow(/hostProps\["view"\]\[0\].*prefix ending in "\*"/);
		expect(() =>
			normalizeRendererConfig({
				registry: {
					three: {
						module: '@octanejs/three/renderer',
						firstScreenEvents: ['bind*suffix'],
					},
				},
			}),
		).toThrow(/firstScreenEvents\[0\].*prefix ending in "\*"/);
		expect(() =>
			normalizeRendererConfig({
				registry: { three: '@octanejs/three/renderer' },
				boundaries: {
					'@octanejs/three': {
						Canvas: {
							ownerRenderer: 'dom',
							childRenderer: 'three',
							prop: 'children',
							server: 'omit-child',
						},
					},
				},
			}),
		).toThrow(/childRenderer is explicitly "client-only"/);
	});
});
