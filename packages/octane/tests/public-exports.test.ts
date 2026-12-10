// @vitest-environment node
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	assertRequiredPublicValueExports,
	missingNodeConditions,
	missingPublishedPublicSubpaths,
	publishedRequireEntries,
	publishedRuntimeEntries,
	REQUIRED_PUBLIC_VALUE_EXPORTS,
	unresolvedDistImports,
} from '../scripts/verify-dist.mjs';
import { createTempProject } from './_temp-project.js';

describe('published package export contract', () => {
	it('requires committed names while permitting additive exports', () => {
		const required = REQUIRED_PUBLIC_VALUE_EXPORTS['./static'];

		expect(() =>
			assertRequiredPublicValueExports('./static', [...required, 'futureExport']),
		).not.toThrow();
		expect(() => assertRequiredPublicValueExports('./static', ['futureExport'])).toThrow(
			'./static omitted required named exports: prerender',
		);
	});

	it('checks every JavaScript branch of conditional exports', () => {
		const entries = publishedRuntimeEntries({
			'./feature': {
				types: './dist/feature.d.ts',
				import: {
					node: './dist/feature-node.mjs',
					default: './dist/feature.js',
				},
				require: ['./dist/feature.cjs', null],
			},
		});

		expect(entries).toHaveLength(3);
		expect(entries).toEqual(
			expect.arrayContaining([
				['./feature', './dist/feature-node.mjs'],
				['./feature', './dist/feature.js'],
				['./feature', './dist/feature.cjs'],
			]),
		);
	});

	it('identifies executable CommonJS condition targets', () => {
		expect(
			publishedRequireEntries({
				'.': {
					types: './dist/index.d.ts',
					import: './dist/index.js',
					require: './dist/cjs/index.cjs',
				},
				'./types-only': { types: './dist/types-only.d.ts' },
			}),
		).toEqual([['.', './dist/cjs/index.cjs']]);
	});

	it('resolves every relative import in the CommonJS tree, dynamic ones included', async () => {
		const project = createTempProject('octane-verify-dist');
		try {
			const dist = join(project.root, 'dist');
			const write = (file: string, code: string) => {
				mkdirSync(dirname(join(dist, file)), { recursive: true });
				writeFileSync(join(dist, file), code);
			};
			write('index.js', "export const load = () => import('./server/stream.js');\n");
			write('server/stream.js', 'export const stream = 1;\n');
			write('cjs/server/stream.cjs', 'exports.stream = 1;\n');
			// The CommonJS tree has only `.cjs` modules, so the source's `.js` specifier is missing.
			write('cjs/index.cjs', 'exports.load = () => import("./server/stream.js");\n');
			write('cjs/gone.cjs', 'module.exports = require("./missing.cjs");\n');
			const failures = await unresolvedDistImports(dist);
			expect(failures).toHaveLength(2);
			expect(failures.join('\n')).toContain('Could not resolve "./server/stream.js"');
			expect(failures.join('\n')).toContain('Could not resolve "./missing.cjs"');

			write('cjs/index.cjs', 'exports.load = () => import("./server/stream.cjs");\n');
			write('cjs/gone.cjs', 'module.exports = require("./server/stream.cjs");\n');
			expect(await unresolvedDistImports(dist)).toEqual([]);
		} finally {
			project.dispose();
		}
	});

	it('resolves Node to the runtime tree that reads NODE_ENV once per module', () => {
		expect(
			missingNodeConditions({
				'./a': {
					types: './dist/a.d.ts',
					node: {
						import: './dist/node/a.js',
						require: './dist/cjs/a.cjs',
						default: './dist/node/a.js',
					},
					import: './dist/a.js',
					require: './dist/cjs/a.cjs',
				},
				'./b': { types: './dist/b.d.ts', node: './dist/node/b.js', default: './dist/b.js' },
				'./compiler': { types: './dist/compiler/index.d.ts', default: './dist/compiler/index.js' },
				'./types-only': { types: './dist/types.d.ts' },
				'./missing': { types: './dist/missing.d.ts', default: './dist/missing.js' },
				'./stale': {
					types: './dist/stale.d.ts',
					node: './dist/stale.js',
					default: './dist/stale.js',
				},
				'./no-require': {
					node: './dist/node/c.js',
					import: './dist/c.js',
					require: './dist/cjs/c.cjs',
				},
			}),
		).toEqual(['./missing', './stale', './no-require']);
	});

	it('publishes every subpath advertised to source consumers', () => {
		expect(
			missingPublishedPublicSubpaths(
				{ '.': './src/index.ts', './helper': './src/helper.ts' },
				{ '.': './dist/index.js' },
			),
		).toEqual(['./helper']);

		const manifest = JSON.parse(
			readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8'),
		) as {
			exports: Record<string, unknown>;
			publishConfig: { exports: Record<string, unknown> };
		};
		expect(publishedRequireEntries(manifest.publishConfig.exports)).toEqual([
			['.', './dist/cjs/index.cjs'],
			['./server', './dist/cjs/server/index.cjs'],
			['./data/octane', './dist/cjs/data/octane.cjs'],
			['./data/octane/server', './dist/cjs/data/octane.server.cjs'],
			['./signals', './dist/cjs/signals/index.cjs'],
			['./signals/core', './dist/cjs/signals/core.cjs'],
			['./signals/renderer', './dist/cjs/signals/renderer.cjs'],
			['./signals/client', './dist/cjs/signals/client.cjs'],
			['./signals/server', './dist/cjs/signals/server.cjs'],
			['./signals/universal', './dist/cjs/signals/universal.cjs'],
			['./internal/client', './dist/cjs/internal/client.cjs'],
			['./internal/server', './dist/cjs/internal/server.cjs'],
			['./internal/universal-children', './dist/cjs/internal/universal-children.cjs'],
			['./internal/context', './dist/cjs/internal/context.cjs'],
		]);

		expect(
			missingPublishedPublicSubpaths(manifest.exports, manifest.publishConfig.exports),
		).toEqual([]);
		expect(missingNodeConditions(manifest.publishConfig.exports)).toEqual([]);
		expect(Object.keys(REQUIRED_PUBLIC_VALUE_EXPORTS).sort()).toEqual(
			[
				...new Set(
					publishedRuntimeEntries(manifest.publishConfig.exports).map(([subpath]) => subpath),
				),
			].sort(),
		);
	});
});
