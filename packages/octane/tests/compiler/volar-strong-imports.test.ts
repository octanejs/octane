// @vitest-environment node
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as volar from 'octane/compiler/volar';
import * as stylex from '../../../stylex/src/compiler.js';

const IMPURE = 'OCTANE_STRONG_RENDER_IMPURE_CALL';
const APP =
	"import { ago } from './format';\nexport function App() @{ <p>{String(ago()) as string}</p> }\n";
const LOCAL = 'export function App() @{ <p>{String(Date.now()) as string}</p> }\n';
const CONFIG = 'export default { compiler: { strong: true, strongImports: true } };\n';

function project(files: Record<string, string>) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'octane-editor-strong-')));
	onTestFinished(() => rmSync(root, { recursive: true, force: true }));
	const write = (file: string, text: string) => {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), text);
	};
	write('package.json', JSON.stringify({ name: 'app', dependencies: { octane: '*' } }));
	write('src/format.ts', 'export const ago = () => Date.now();\n');
	for (const [file, text] of Object.entries(files)) write(file, text);
	// What the TSRX editor plugin and `tsrx-tsc` run for each file.
	const compile = (source: string, file = 'src/App.tsrx') =>
		volar.compile_to_volar_mappings(source, join(root, file), { loose: true });
	return {
		root,
		write,
		compile,
		codes: (source: string, file?: string) => compile(source, file).errors.map(({ code }) => code),
	};
}

describe('Strong imports in an editor', () => {
	it('reports an imported call at the call, as a build does', () => {
		const { compile } = project({ 'octane.config.ts': CONFIG });
		const [error, ...rest] = compile(APP).errors;
		expect(rest).toEqual([]);
		expect(error.code).toBe(IMPURE);
		expect(error.message).toContain(
			'`ago()` from "./format" reaches `Date.now` at src/format.ts:1',
		);
		expect(APP.slice(error.pos, error.end)).toMatch(/^ago/);
	});

	it.each([
		[
			'defineConfig',
			"import { defineConfig } from '@octanejs/app-core/config';\nimport { threeRenderers } from '@octanejs/three/config';\nexport default defineConfig({ compiler: { strong: true, strongImports: true, renderers: threeRenderers } });\n",
			[IMPURE],
		],
		[
			'constants',
			'const compiler = { strong: true, strongImports: true } as const;\nconst config = { compiler };\nexport default config satisfies object;\n',
			[IMPURE],
		],
		[
			'a spread before the settings',
			'const base = {};\nexport default { ...base, compiler: { ...base, strong: true, strongImports: true } };\n',
			[IMPURE],
		],
		[
			'a spread that may replace the settings',
			"import { base } from './base';\nexport default { compiler: { strong: true, strongImports: true, ...base } };\n",
			[],
		],
		[
			'a computed setting',
			'export default { compiler: { strong: true, strongImports: !process.env.CI } };\n',
			[],
		],
		['no strongImports', 'export default { compiler: { strong: true } };\n', []],
		[
			'a constant that names itself',
			'const compiler = { strong: true, strongImports: compiler };\nexport default { compiler };\n',
			[],
		],
		['a syntax error', 'export default { compiler: {\n', []],
	])('reads %s from octane.config.ts without running it', (_label, config, expected) => {
		expect(project({ 'octane.config.ts': config }).codes(APP)).toEqual(expected);
	});

	it('applies compiler.strong to the application, not to packages or other projects', () => {
		const { codes } = project({
			'octane.config.ts': CONFIG,
			'node_modules/kit/package.json': JSON.stringify({
				name: 'kit',
				peerDependencies: { octane: '*' },
			}),
			'other/octane.config.ts': 'export default {};\n',
		});
		expect(codes(LOCAL)).toEqual([IMPURE]);
		expect(codes(LOCAL, 'node_modules/kit/App.tsrx')).toEqual([]);
		expect(codes(LOCAL, 'other/App.tsrx')).toEqual([]);
		expect(project({}).codes(LOCAL)).toEqual([]);
	});

	it('follows imports from a "use strong" module without compiler.strong', () => {
		const { codes } = project({
			'octane.config.ts': 'export default { compiler: { strongImports: true } };\n',
		});
		expect(codes(`"use strong";\n${APP}`)).toEqual([IMPURE]);
		expect(codes(APP)).toEqual([]);
	});

	it('sees each saved edit to the helper, its aliases, and the config', () => {
		const { write, codes } = project({ 'octane.config.ts': CONFIG });
		const aliased = APP.replace('./format', '@/format');
		expect(codes(APP)).toEqual([IMPURE]);
		write('src/format.ts', 'export const ago = () => 1;\n');
		expect(codes(APP)).toEqual([]);
		write('src/format.ts', "import { now } from './clock';\nexport const ago = () => now();\n");
		write('src/clock.ts', 'export const now = () => Math.random();\n');
		expect(codes(APP)).toEqual([IMPURE]);
		expect(codes(aliased)).toEqual([]);
		write(
			'tsconfig.json',
			'\uFEFF{\n\t// Aliases.\n\t"compilerOptions": { "paths": { "@/*": ["./src/*"], }, },\n}\n',
		);
		expect(codes(aliased)).toEqual([IMPURE]);
		write('octane.config.ts', 'export default { compiler: { strongImports: true } };\n');
		expect(codes(APP)).toEqual([]);
		expect(codes(`"use strong";\n${APP}`)).toEqual([IMPURE]);
		write('octane.config.ts', 'export default { compiler: { strong: true } };\n');
		expect(codes(APP)).toEqual([]);
	});

	it.each([
		['paths next to baseUrl', { compilerOptions: { baseUrl: './src', paths: { '@/*': ['*'] } } }],
		['the last config it extends', { extends: ['./config/other.json', './config/base'] }],
		[
			'an extended config before one without paths',
			{ extends: ['./config/base', './config/strict'] },
		],
		['a config beside a module of the same name', { extends: './config/base' }],
		['a package that also has an entry module', { extends: 'shared-config' }],
		["the config a package's tsconfig field names", { extends: 'field-config' }],
		['a package whose main is another JSON file', { extends: 'main-config' }],
		['a tsconfig field beside a module of the same name', { extends: 'bare-field-config' }],
		['the config a package exports', { extends: '@org/exported-config' }],
		[
			'a base two extended configs share',
			{ extends: ['./config/app.json', './config/other.json', './config/lib.json'] },
		],
	])('resolves an alias from %s', (_label, tsconfig) => {
		const { codes } = project({
			'octane.config.ts': CONFIG,
			'tsconfig.json': JSON.stringify(tsconfig),
			'config/strict.json': JSON.stringify({ compilerOptions: { strict: true } }),
			'config/other.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['../no/*'] } } }),
			'config/base.js': 'module.exports = {};\n',
			'config/app.json': JSON.stringify({ extends: './base' }),
			'config/lib.json': JSON.stringify({ extends: './base' }),
			'node_modules/shared-config/index.js': 'module.exports = {};\n',
			'node_modules/shared-config/tsconfig.json': JSON.stringify({
				compilerOptions: { paths: { '@/*': ['../../src/*'] } },
			}),
			'node_modules/field-config/package.json': JSON.stringify({ tsconfig: './configs/app.json' }),
			'node_modules/field-config/configs/app.json': JSON.stringify({
				compilerOptions: { paths: { '@/*': ['../../../src/*'] } },
			}),
			'node_modules/field-config/tsconfig.json': JSON.stringify({
				compilerOptions: { paths: { '@/*': ['../../no/*'] } },
			}),
			'node_modules/main-config/package.json': JSON.stringify({ main: './schema.json' }),
			'node_modules/main-config/schema.json': '{}',
			'node_modules/main-config/tsconfig.json': JSON.stringify({
				compilerOptions: { paths: { '@/*': ['../../src/*'] } },
			}),
			'node_modules/bare-field-config/package.json': JSON.stringify({ tsconfig: './app' }),
			'node_modules/bare-field-config/app.js': 'module.exports = {};\n',
			'node_modules/bare-field-config/app.json': JSON.stringify({
				compilerOptions: { paths: { '@/*': ['../../src/*'] } },
			}),
			'node_modules/@org/exported-config/package.json': JSON.stringify({
				exports: { '.': './app.json', './tsconfig.json': './tsconfig.json' },
			}),
			'node_modules/@org/exported-config/app.json': JSON.stringify({
				compilerOptions: { paths: { '@/*': ['../../../src/*'] } },
			}),
			'node_modules/@org/exported-config/tsconfig.json': JSON.stringify({
				compilerOptions: { paths: { '@/*': ['../../../no/*'] } },
			}),
			'config/base.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['../src/*'] } } }),
		});
		expect(codes(APP.replace('./format', '@/format'))).toEqual([IMPURE]);
	});

	it('works through the StyleX compiler', () => {
		const { root } = project({ 'octane.config.ts': CONFIG });
		const { errors } = stylex.compile_to_volar_mappings(APP, join(root, 'src/App.tsrx'));
		expect(errors.map(({ code }) => code)).toEqual([IMPURE]);
	});

	it('checks an octane hook that another module exports under a new name', () => {
		const { codes } = project({
			'octane.config.ts': CONFIG,
			'src/hooks.ts': "export { useEffect as useRun } from 'octane';\n",
		});
		expect(
			codes(
				"import { useState } from 'octane';\nimport { useRun } from './hooks';\nexport function App() @{\n\tconst [n, set] = useState(0);\n\tuseRun(() => set(1));\n\t<p>{String(n)}</p>\n}\n",
			),
		).toEqual(['OCTANE_STRONG_EFFECT_STATE_UPDATE']);
	});

	it('keeps a file that is still being typed working', () => {
		const { compile } = project({ 'octane.config.ts': CONFIG });
		for (let end = 0; end <= APP.length; end++) {
			const source = APP.slice(0, end);
			const attempt = (run: () => unknown) => {
				try {
					run();
					return 'compiled';
				} catch {
					return 'threw';
				}
			};
			expect([source, attempt(() => compile(source))]).toEqual([
				source,
				attempt(() => volar.compileToVolarMappings(source, 'src/App.tsrx', { loose: true })),
			]);
		}
	});

	it('keeps a module its own checks while package.json is being edited', () => {
		const { write, codes } = project({ 'octane.config.ts': CONFIG });
		write('package.json', '{ "name": ');
		expect(codes(`"use strong";\n${LOCAL}`)).toEqual([IMPURE]);
	});

	it('compiles without the project where there is no Node, as in a browser', async () => {
		const { root } = project({ 'octane.config.ts': CONFIG });
		const file = join(root, 'src/App.tsrx');
		vi.resetModules();
		const fresh = await import('octane/compiler/volar');
		onTestFinished(() => void vi.unstubAllGlobals());
		vi.stubGlobal('process', { env: {} });
		expect(fresh.compile_to_volar_mappings(APP, file).errors).toEqual([]);
		vi.stubGlobal('process', undefined);
		expect(fresh.compile_to_volar_mappings(APP, file).errors).toEqual([]);
	});

	it('leaves compileToVolarMappings, which build tools call, to its options', () => {
		const { compile } = project({ 'octane.config.ts': CONFIG });
		expect(compile(APP).errors).toHaveLength(1);
		expect(
			volar.compileToVolarMappings(LOCAL, '/app/src/App.tsrx', { loose: true }).errors,
		).toEqual([]);
	});
});
