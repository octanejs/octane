import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATA } from '@octanejs/cli/data';
import { JSDOM } from 'jsdom';
import * as ReactServerBridge from 'octane/react/server';
import { prerender } from 'octane/static';
import { createElement as reactElement, isValidElement } from 'react';
import { renderToStaticMarkup as renderReact } from 'react-dom/server';
import { compileTypesInspection } from 'octane/compiler/volar';
import { renderToStaticMarkup } from 'octane/server';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadCompiledFixtureSource } from '../../octane/tests/_server-fixture.js';
import { createScopedSignalRecipe, runCodemod } from '../dist/index.js';
import { bundleRuntime, installDOM } from './bundle-runtime.js';

const REPO = path.resolve(import.meta.dirname, '../../..');
/** @type {string[]} */
const temporary = [];

afterEach(() => {
	for (const dir of temporary.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** @param {Record<string, string>} files */
function project(files) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'octane-codemod-'));
	temporary.push(root);
	for (const [name, text] of Object.entries(files)) {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), text);
	}
	return root;
}

/** @param {string} name */
function catalogVersion(name) {
	return DATA.bindings.find((binding) => binding.name === name)?.version;
}

/** @param {string} root */
function typecheckProject(root) {
	const cli = path.join(REPO, 'scripts/octane-tsc/bin.mjs');
	execFileSync(process.execPath, [cli, '-p', 'tsconfig.json'], { cwd: root });
}

describe('runCodemod', () => {
	it.each([
		['routes', '"site"', false],
		['root', '"site"', false],
		['root through a symlinked directory', '"site"', true],
		['routes', '"site" as const', false],
		['root', '("site" satisfies string)', false],
	])(
		'keeps the implicit React Router %s entry discoverable with appDirectory %s',
		async (name, directory, symlink) => {
			const basename = symlink ? 'root' : name;
			const entry = `${symlink ? 'alias' : 'site'}/${basename}.tsx`;
			const other = `unrelated/${basename}.tsx`;
			const root = project({
				'node_modules/@react-router/dev/package.json': JSON.stringify({
					name: '@react-router/dev',
					version: '7.18.1',
					exports: { './routes': './dist/routes.js' },
				}),
				'react-router.config.ts': `import type { Config } from "@react-router/dev/config";\nexport default { appDirectory: ${directory}, ssr: true } satisfies Config;`,
				'site/root.tsx': 'export default function Root() { return <main />; }',
				'site/routes.tsx': 'export default [{ path: "", file: "page.tsrx" }];',
				'site/page.tsrx': 'export function loader() { return new Response("ok"); }',
				[other]: 'export default function Other() { return <aside />; }',
			});
			if (symlink) fs.symlinkSync(path.join(root, 'site'), path.join(root, 'alias'), 'junction');
			const files = [path.join(root, other), path.join(root, entry)];
			const source = fs.readFileSync(files[1], 'utf8');
			const preview = await runCodemod(files, { root, write: false });
			expect(preview.files).toContainEqual(
				expect.objectContaining({
					file: entry,
					output: entry,
					notes: [expect.objectContaining({ rule: 'rename-conflict', severity: 'error' })],
					code: source,
				}),
			);
			expect(preview.files).toContainEqual(
				expect.objectContaining({ file: other, output: other.replace('.tsx', '.tsrx') }),
			);
			const write = await runCodemod(files, { root });
			expect(write.files).toEqual([
				expect.objectContaining({ file: entry, output: entry, changed: false }),
			]);
			for (const file of files) {
				expect(fs.existsSync(file)).toBe(true);
				expect(fs.existsSync(file.replace('.tsx', '.tsrx'))).toBe(false);
			}
		},
	);

	it('blocks writing migrations with options passed to a React buffered server renderer', async () => {
		const source = `import { renderToString as render } from 'react-dom/server';
import * as server from 'react-dom/server.browser';
const view = <main>body</main>;
export const single = render(view);
export const withOptions = render(view, { identifierPrefix: 'test-' });
export const optional = server.renderToStaticMarkup?.(view, { identifierPrefix: 'test-' });
export function shadow(render: (view: unknown, options: {}) => string) {
	return render(view, {});
}`;
		const other = 'export function Other() { return <aside />; }';
		const root = project({ 'entry.tsx': source, 'Other.tsx': other });
		const files = ['Other.tsx', 'entry.tsx'].map((name) => path.join(root, name));
		const preview = await runCodemod(files, { root, write: false });
		const entry = preview.files.find((file) => file.file === 'entry.tsx');
		expect(entry.code).toContain('render(view).html');
		expect(entry.notes).toEqual(
			[5, 6].map((line) =>
				expect.objectContaining({ rule: 'buffered-ssr-options', severity: 'error', line }),
			),
		);
		const write = await runCodemod(files, { root });
		expect(write.files).toEqual([
			expect.objectContaining({
				file: 'entry.tsx',
				output: 'entry.tsx',
				changed: false,
				notes: [
					expect.objectContaining({ rule: 'buffered-ssr-options', severity: 'error', line: 5 }),
				],
			}),
		]);
		expect(fs.readFileSync(files[0], 'utf8')).toBe(other);
		expect(fs.readFileSync(files[1], 'utf8')).toBe(source);
		expect(files.some((file) => fs.existsSync(file.replace('.tsx', '.tsrx')))).toBe(false);
	});

	it.each([true, false])(
		'blocks a migrated buffered server renderer from handing a retained React component to Octane (project types: %s)',
		async (projectTypes) => {
			const source = `import { renderToStaticMarkup as render } from 'react-dom/server.browser';
import * as server from 'react-dom/server';
import { Glyph } from './glyph';
export function direct() { return render(<Glyph prefix="first" />); }
export function local() { const view = <Glyph prefix="second" />; return server.renderToString(view); }
export function assigned(alternate: boolean) {
	let view = <Glyph prefix="first" />;
	if (alternate) view = <Glyph prefix="second" />;
	return render(view);
}
export function native() { const view = <svg />; return render(view); }
export function shadow(render: (view: unknown) => string) { return render(<Glyph prefix="first" />); }
export function optional() { return server.renderToString?.(<Glyph prefix="first" />); }
export function late() {
	let view = <svg />;
	const html = render(view);
	view = <Glyph prefix="late" />;
	return html;
}`;
			const other = 'export function Other() { return <aside />; }';
			const root = project({
				'package.json': '{"type":"module"}',
				'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler"}}',
				'entry.tsx': source,
				'Other.tsx': other,
				'glyph.ts': `import { createElement, useState } from 'react';
export function Glyph(props: { prefix: string }) {
	const [suffix] = useState('suffix');
	return createElement('svg', { 'aria-label': props.prefix + '-' + suffix });
}`,
			});
			const require = createRequire(import.meta.url);
			for (const name of ['react-dom', 'react', '@types/react-dom']) {
				const target = path.join(root, 'node_modules', name);
				fs.mkdirSync(path.dirname(target), { recursive: true });
				fs.symlinkSync(path.dirname(require.resolve(name + '/package.json')), target, 'dir');
			}
			fs.symlinkSync(
				path.join(REPO, 'packages/octane'),
				path.join(root, 'node_modules/octane'),
				'dir',
			);
			const files = ['Other.tsx', 'entry.tsx'].map((name) => path.join(root, name));
			const options = { root, strong: true, projectTypes, verify: false };
			const preview = await runCodemod(files, { ...options, write: false });
			const notes = (file) =>
				file.notes.filter(({ rule }) => rule === 'buffered-ssr-react-component');
			const entry = preview.files.find((file) => file.file === 'entry.tsx');
			expect(notes(entry)).toEqual(
				[4, 5, 9].map((line) =>
					expect.objectContaining({
						line,
						severity: 'error',
						message: expect.stringMatching(/Glyph.*useState/),
					}),
				),
			);
			const write = await runCodemod(files, { ...options, write: true });
			expect(write.files).toEqual([
				expect.objectContaining({ file: 'entry.tsx', output: 'entry.tsx', changed: false }),
			]);
			expect(notes(write.files[0])).toHaveLength(1);
			expect(fs.readFileSync(files[0], 'utf8')).toBe(other);
			expect(fs.readFileSync(files[1], 'utf8')).toBe(source);
			expect(files.some((file) => fs.existsSync(file.replace('.tsx', '.tsrx')))).toBe(false);
			for (const importServer of ['* as server', 'server']) {
				fs.writeFileSync(
					files[1],
					`import ${importServer} from 'react-dom/server';
import { Glyph } from './glyph';
(server as { renderToString: () => string }).renderToString = () => 'custom';
export function markup() { return server.renderToString(<Glyph prefix="first" />); }`,
				);
				const reassigned = await runCodemod(files, { ...options, write: false });
				expect(notes(reassigned.files.find((file) => file.file === 'entry.tsx'))).toEqual([]);
			}
			fs.writeFileSync(
				files[1],
				`import { renderToStaticMarkup as render } from 'react-dom/server';
import server from 'react-dom/server.node';
import { Glyph } from './glyph';
server.renderToStaticMarkup = () => 'custom';
export function markup() { return render(<Glyph prefix="first" />); }`,
			);
			const sibling = await runCodemod(files, { ...options, write: false });
			expect(notes(sibling.files.find((file) => file.file === 'entry.tsx'))).toEqual([]);
		},
	);

	it('warns when React Router would render a migrated default route export', async () => {
		const root = project({
			'package.json': '{"type":"module"}',
			'tsconfig.json':
				'{"compilerOptions":{"module":"ESNext","moduleResolution":"bundler","jsx":"react-jsx"}}',
			'react-router.config.ts': 'export default { appDirectory: "web", ssr: true };',
			'web/root.tsx': 'export default function Root() { return <main />; }',
			'web/routes.ts': `import { route as add, index, layout, prefix as group } from '@react-router/dev/routes';
const prefix = (_path: string, _routes: unknown[]) => [];
const indirect = [index('indirect.tsx')];
const layoutFile = 'bound-layout.tsx';
const routeFile = 'bound-route.tsx';
const prefixPath = 'bound-prefix';
export default [
	add('page', 'page.tsx'),
	layout('frame.tsx', [
		index('index.tsx'),
		...group('docs', [...group('api', [add('reference', 'reference.tsx')])]),
	]),
	layout(layoutFile, { id: 'bound' }, [index('layout-child.tsx')]),
	add('parent', routeFile, [index('route-child.tsx')]),
	...group(prefixPath, [index('prefix-child.tsx')]),
	...prefix('unused', [index('unused.tsx')]),
	...group('indirect', indirect),
	...group(...['spread'], [index('unused.tsx')]),
	add('data', 'data.tsx'),
	add('nil', 'nil.tsx'),
];
function unused(add: (pattern: string, file: string) => unknown) { return add('fake', 'unused.tsx'); }`,
			'web/page.tsx': 'export default function Page() { return <main>page</main>; }',
			'web/frame.tsx': 'export default function Frame() { return <main>frame</main>; }',
			'web/index.tsx': 'export default function Index() { return <main>index</main>; }',
			'web/reference.tsx': 'export default function Reference() { return <main>API</main>; }',
			'web/bound-layout.tsx': 'export default function BoundLayout() { return <main />; }',
			'web/bound-route.tsx': 'export default function BoundRoute() { return <main />; }',
			'web/layout-child.tsx': 'export default function LayoutChild() { return <main />; }',
			'web/route-child.tsx': 'export default function RouteChild() { return <main />; }',
			'web/prefix-child.tsx': 'export default function PrefixChild() { return <main />; }',
			'web/indirect.tsx': 'export default function Indirect() { return <main>indirect</main>; }',
			'web/data.tsx':
				'export function loader() { return new Response("data"); } export function Local() { return <main />; }',
			'web/nil.tsx':
				'export default function Nil() { return null; } export function Local() { return <main />; }',
			'web/unused.tsx': 'export default function Unused() { return <main />; }',
		});
		fs.mkdirSync(path.join(root, 'node_modules/@react-router'), { recursive: true });
		const router = path.join(root, 'node_modules/@react-router/dev');
		fs.mkdirSync(router);
		fs.writeFileSync(
			path.join(router, 'package.json'),
			JSON.stringify({
				name: '@react-router/dev',
				version: '7.18.1',
				exports: { './routes': './routes.js' },
			}),
		);
		fs.writeFileSync(
			path.join(router, 'routes.js'),
			'exports.route = exports.index = exports.layout = exports.prefix = () => ({});',
		);
		const inputs = [
			'page',
			'frame',
			'index',
			'reference',
			'bound-layout',
			'bound-route',
			'layout-child',
			'route-child',
			'prefix-child',
			'indirect',
			'data',
			'nil',
			'unused',
		].map((name) => path.join(root, `web/${name}.tsx`));
		const result = await runCodemod(inputs, { root, write: false });
		const warned = result.files
			.filter((file) =>
				file.notes.some(
					(note) => note.rule === 'react-compat' && /React Router/.test(note.message),
				),
			)
			.map((file) => file.file)
			.sort();
		expect(warned).toEqual([
			'web/frame.tsx',
			'web/index.tsx',
			'web/layout-child.tsx',
			'web/page.tsx',
			'web/prefix-child.tsx',
			'web/reference.tsx',
			'web/route-child.tsx',
			'web/routes.ts',
		]);
		const registry = result.files.find((file) => file.file === 'web/routes.ts');
		expect(registry.code).toContain("add('page', 'page.tsrx')");
		expect(registry.code).toContain("add('reference', 'reference.tsrx')");
	});

	it.each([
		['inline default arrow', 'export default () => <main />;', true],
		['local const default assignment', 'const Page = () => <main />; export default Page;', true],
		['local const export alias', 'const Page = () => <main />; export { Page as default };', true],
		['null arrow default', 'export default () => null;', false],
		[
			'mutable default binding',
			'let Page = () => <main />; Page = () => null; export default Page;',
			false,
		],
		[
			'type-only default export',
			'const Page = () => <main />; export type { Page as default };',
			false,
		],
		[
			'type-only default specifier',
			'const Page = () => <main />; export { type Page as default };',
			false,
		],
		[
			're-export from another file',
			'const Page = () => <main />; export { Page as default } from "./other";',
			false,
		],
	])('checks a registered route with a %s', async (_, route, warns) => {
		const root = project({
			'package.json': '{"type":"module"}',
			'react-router.config.ts': 'export default { ssr: true };',
			'app/root.tsx': 'export default function Root() { return <main />; }',
			'app/routes.ts':
				"import { index } from '@react-router/dev/routes'; export default [index('page.tsx')];",
			'app/page.tsx': route,
			'app/other.ts': 'export const Page = () => null;',
			'node_modules/@react-router/dev/package.json': JSON.stringify({
				name: '@react-router/dev',
				version: '7.18.1',
				exports: { './routes': './routes.js' },
			}),
			'node_modules/@react-router/dev/routes.js': 'exports.index = () => ({});',
		});
		const result = await runCodemod([path.join(root, 'app/page.tsx')], { root, write: false });
		const warned = result.files
			.filter((file) =>
				file.notes.some(
					(note) => note.rule === 'react-compat' && /React Router/.test(note.message),
				),
			)
			.map((file) => file.file)
			.sort();
		expect(warned).toEqual(warns ? ['app/page.tsx', 'app/routes.ts'] : []);
	});

	it('uses the default React Router directory when config omits it', async () => {
		const root = project({
			'node_modules/@react-router/dev/package.json': JSON.stringify({
				name: '@react-router/dev',
				version: '7.18.1',
				exports: { './routes': './dist/routes.js' },
			}),
			'react-router.config.ts': 'export default { ssr: true };',
			'app/root.tsx': 'export default function Root() { return <main />; }',
			'app/routes.tsx':
				'import { index } from "@react-router/dev/routes"; export default [index("page.tsrx")];',
		});
		const entry = 'app/routes.tsx';
		const result = await runCodemod([path.join(root, entry)], { root, write: false });
		expect(result.files[0]).toMatchObject({ file: entry, output: entry, changed: false });
	});

	it.each([
		[
			'nonstatic config',
			{
				'react-router.config.ts': 'export default { appDirectory: process.env.ROUTES as string };',
			},
		],
		['higher-priority routes sibling', { 'app/routes.ts': 'export default [];' }],
		[
			'only a transitive React Router package',
			{
				'react-router.config.ts': undefined,
				'app/routes.tsx':
					'import { index } from "@react-router/dev/routes"; export default [index("page.tsrx")];',
			},
		],
		['missing framework root', { 'app/root.tsx': undefined }],
	])('preserves ordinary renames with %s', async (_name, extras) => {
		const sources = {
			'node_modules/@react-router/dev/package.json': JSON.stringify({
				name: '@react-router/dev',
				version: '7.18.1',
				exports: { './routes': './dist/routes.js' },
			}),
			'react-router.config.ts': 'export default {};',
			'app/root.tsx': 'export default function Root() { return <main />; }',
			'app/routes.tsx': 'export default function Routes() { return <main />; }',
			...extras,
		};
		const root = project(
			Object.fromEntries(Object.entries(sources).filter(([, value]) => value !== undefined)),
		);
		const entry = path.join(root, 'app/routes.tsx');
		const result = await runCodemod([entry], { root });
		expect(result.files[0]).toMatchObject({ output: 'app/routes.tsrx', changed: true });
		expect(fs.existsSync(entry)).toBe(false);
	});

	it.each([
		['Leaf.js', 'Leaf.tsx', "const { Leaf } = require('./Leaf.js');"],
		['Leaf.tsx', 'Leaf.tsx', 'const { Leaf } = require(`./Leaf.js`);'],
		[
			'Leaf.js',
			'Leaf.d.ts',
			"const { Leaf } = require('./Leaf.js');\n/** @type {'declaration'} */\nconst value = Leaf();\nexports.typed = value;",
		],
		[
			'Leaf.js',
			'Leaf.d.ts',
			"function load(require) { return require('./Leaf.js'); }\nexports.local = load;\nconst { Leaf } = require('./Leaf.js');",
		],
		[
			'Leaf.js',
			'Leaf.d.ts',
			"exports.cached = !!require.cache[require.resolve('./Entry.js')];\nif (require.main === module) exports.main = true;\nconst { Leaf } = require('./Leaf.js');",
		],
		[
			'Leaf.js',
			'Leaf.d.ts',
			"delete require.cache[require.resolve('./Entry.js')];\nif (module !== require.main) exports.main = false;\nconst { Leaf } = require('./Leaf.js');",
		],
	])(
		'retains the separate runtime and types of a CommonJS import when migrating %s beside %s (%#)',
		async (selected, types, importer) => {
			const files = {
				'package.json': '{"type":"commonjs"}',
				'tsconfig.json':
					'{"compilerOptions":{"allowJs":true,"checkJs":true,"jsx":"react-jsx","module":"NodeNext","moduleResolution":"NodeNext"}}',
				'Leaf.js': 'export function Leaf() { return <b>runtime</b>; }',
				[types]: types.endsWith('.d.ts')
					? "export declare function Leaf(): 'declaration';"
					: 'export function Leaf() { return <b>types</b>; }',
				'Entry.js': `${importer}\nmodule.exports.value = Leaf();`,
				'Other.tsx': 'export function Other() { return <i />; }',
				'index.html': '<script type="module" src="./Other.tsx"></script>',
			};
			const root = project(files);
			const paths = [selected, 'Other.tsx'].map((file) => path.join(root, file));
			const conflict = expect.objectContaining({
				rule: 'rename-conflict',
				severity: 'error',
				message: expect.stringContaining('./Leaf.js'),
			});
			const preview = await runCodemod(paths, { root, write: false });
			expect(preview.files.find((row) => row.file === selected)?.notes).toContainEqual(conflict);
			const entry = preview.files.find((row) => row.file === 'Entry.js')?.code ?? files['Entry.js'];
			const nativeCall = importer.split('\n').find((line) => line.startsWith('const { Leaf }'));
			expect(entry.split('\n')).toContain(nativeCall);
			const result = await runCodemod(paths, { root, write: true });
			expect(result.files.find((row) => row.file === selected)?.notes).toContainEqual(conflict);
			for (const [file, contents] of Object.entries(files)) {
				expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(contents);
			}
			expect(fs.existsSync(path.join(root, 'Leaf.tsrx'))).toBe(false);
			expect(fs.existsSync(path.join(root, 'Other.tsrx'))).toBe(false);
		},
	);

	it.each([
		[
			'a shadowed require',
			'commonjs',
			"function load(require) { return require('./Leaf.js'); }\nexports.load = load;",
			true,
		],
		[
			'a replaced require',
			'commonjs',
			"require = globalThis.load;\nexports.value = require('./Leaf.js');",
			true,
		],
		[
			'a replaced module loader',
			'commonjs',
			"Object.defineProperty(module, 'require', { value: () => 1 });\nmodule.exports = require('./Leaf.js');",
			true,
		],
		[
			'a module loader replaced through the cache',
			'commonjs',
			"require.cache[__filename].require = () => 1;\nmodule.exports = require('./Leaf.js');",
			true,
		],
		[
			'a module loader replaced through the main module',
			'commonjs',
			"require.main.require = () => 1;\nmodule.exports = require('./Leaf.js');",
			true,
		],
		['an ES module loader', 'module', "export const value = require('./Leaf.js');", true],
		['an ordinary path string', 'commonjs', "exports.config = './Leaf.js';", true],
		[
			'a CommonJS path without separate types',
			'commonjs',
			"exports.value = require('./Leaf.js');",
			false,
		],
	])('retains the existing exact-path rewrite for %s', async (_label, type, source, split) => {
		const root = project({
			'package.json': JSON.stringify({ type }),
			'tsconfig.json': '{"compilerOptions":{"allowJs":true,"jsx":"react-jsx","module":"NodeNext"}}',
			'Leaf.js': 'export function Leaf() { return <b>runtime</b>; }',
			...(split ? { 'Leaf.d.ts': "export function Leaf(): 'declaration';" } : {}),
			'Entry.js': source,
		});
		const result = await runCodemod([path.join(root, 'Leaf.js')], { root, write: true });
		expect(result.files.flatMap((row) => row.notes)).not.toContainEqual(
			expect.objectContaining({ rule: 'rename-conflict' }),
		);
		expect(fs.readFileSync(path.join(root, 'Entry.js'), 'utf8')).toBe(
			source.replace('./Leaf.js', './Leaf.tsrx'),
		);
	});

	it.each([
		['Widget.js', './Widget.js', 'Widget.tsx'],
		['Widget.jsx', './Widget.jsx', 'Widget.tsx'],
		['Widget.js', './Widget.js', 'Widget.d.ts'],
		['real/Widget.js', './linked/Widget.js', 'real/Widget.tsx'],
	])(
		'preserves selected %s when %s has separate types',
		async (runtimeFile, specifier, typesFile) => {
			const runtime = 'export function Widget() { return <b>runtime</b>; }';
			const typed = typesFile.endsWith('.d.ts')
				? "export declare function Widget(): 'types';"
				: 'export function Widget() { return <b>types</b>; }';
			const consumer = `export { Widget } from '${specifier}';`;
			const root = project({
				'package.json': '{"type":"module"}',
				'tsconfig.json': JSON.stringify({
					compilerOptions: { jsx: 'react-jsx', moduleResolution: 'bundler', module: 'ESNext' },
				}),
				[typesFile]: typed,
				[runtimeFile]: runtime,
				'Consumer.ts': consumer,
				'Other.tsx': 'export function Other() { return <i />; }',
				'index.html': '<script type="module" src="./Other.tsx"></script>',
			});
			if (runtimeFile.startsWith('real/')) fs.symlinkSync('real', path.join(root, 'linked'), 'dir');
			const inputs = [runtimeFile, 'Other.tsx'].map((file) => path.join(root, file));
			const note = expect.objectContaining({
				rule: 'rename-conflict',
				severity: 'error',
				message: expect.stringContaining(specifier),
			});
			const options = { root, strong: true, verify: false };
			const preview = await runCodemod(inputs, { ...options, write: false });
			expect(preview.files.find((row) => row.file === runtimeFile)?.notes).toContainEqual(note);
			const written = await runCodemod(inputs, { ...options, write: true });
			expect(written.files.find((row) => row.file === runtimeFile)?.notes).toContainEqual(note);
			expect(fs.readFileSync(path.join(root, runtimeFile), 'utf8')).toBe(runtime);
			expect(fs.readFileSync(path.join(root, typesFile), 'utf8')).toBe(typed);
			expect(fs.readFileSync(path.join(root, 'Consumer.ts'), 'utf8')).toBe(consumer);
			expect(fs.readFileSync(path.join(root, 'index.html'), 'utf8')).toContain('./Other.tsx');
			expect(fs.existsSync(path.join(root, runtimeFile.replace(/\.jsx?$/, '.tsrx')))).toBe(false);
			expect(fs.existsSync(path.join(root, 'Other.tsrx'))).toBe(false);
		},
	);

	it('still migrates a runtime sibling reached only by an erased type import', async () => {
		const consumer = "import type { Settings } from './Widget.js'; export type Local = Settings;";
		const root = project({
			'package.json': '{"type":"module"}',
			'tsconfig.json': JSON.stringify({
				compilerOptions: { jsx: 'react-jsx', moduleResolution: 'bundler', module: 'ESNext' },
			}),
			'Widget.tsx': 'export type Settings = { label: string };',
			'Widget.js': 'export function Widget() { return <b>runtime</b>; }',
			'Consumer.ts': consumer,
		});
		const result = await runCodemod([path.join(root, 'Widget.js')], {
			root,
			write: true,
			strong: true,
			verify: false,
		});
		expect(
			result.files.flatMap((row) => row.notes).some((note) => note.rule === 'rename-conflict'),
		).toBe(false);
		expect(fs.readFileSync(path.join(root, 'Consumer.ts'), 'utf8')).toBe(consumer);
		expect(fs.existsSync(path.join(root, 'Widget.tsrx'))).toBe(true);
	});

	it.each([
		[
			'retained value import',
			'Consumer.ts',
			"import { Widget } from './Widget.js'; export const value = Widget;",
			['Widget.tsx'],
		],
		[
			'retained value re-export',
			'Consumer.ts',
			"export { Widget } from './Widget.js';",
			['Widget.tsx'],
		],
		[
			'retained dynamic import',
			'Consumer.ts',
			"export const load = () => import('./Widget.js');",
			['Widget.tsx'],
		],
		[
			'selected value import',
			'Consumer.tsx',
			"import { Widget } from './Widget.js'; export function Consumer() { return <Widget />; }",
			['Widget.tsx', 'Consumer.tsx'],
		],
		[
			'import equals',
			'Consumer.ts',
			"import Widget = require('./Widget.js'); export { Widget };",
			['Widget.tsx'],
		],
		[
			'inline type re-export under the nested verbatim configuration',
			'nested/Consumer.ts',
			"export { type Settings } from '../Widget.js';",
			['Widget.tsx'],
		],
	])('keeps an explicit JavaScript sibling in %s', async (_label, consumer, source, selected) => {
		const widget =
			'export type Settings = { title: string }; export function Widget() { return <b>TSX</b>; }';
		const runtime = "export function Widget() { return 'JavaScript'; }";
		const root = project({
			'package.json': '{"type":"module"}',
			'tsconfig.json':
				'{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler","module":"ESNext","strict":true}}',
			'Widget.tsx': widget,
			'Widget.js': runtime,
			'Other.tsx': 'export function Other() { return <i />; }',
			'nested/tsconfig.json':
				'{"extends":"../tsconfig.json","compilerOptions":{"verbatimModuleSyntax":true}}',
			[consumer]: source,
		});
		const inputs = [...selected, 'Other.tsx'].map((name) => path.join(root, name));
		const options = { root, strong: true, verify: false };
		const note = expect.objectContaining({
			rule: 'rename-conflict',
			severity: 'error',
			message: expect.stringContaining('Widget.js'),
		});
		const preview = await runCodemod(inputs, { ...options, write: false });
		expect(preview.files.find((row) => row.file === 'Widget.tsx')?.notes).toContainEqual(note);
		const consumerResult = preview.files.find((row) => row.file === consumer);
		if (selected.includes(consumer)) expect(consumerResult?.code).toContain('./Widget.js');
		else expect(consumerResult).toBeUndefined();
		const written = await runCodemod(inputs, { ...options, write: true });
		expect(written.files.find((row) => row.file === 'Widget.tsx')?.notes).toContainEqual(note);
		expect(fs.readFileSync(path.join(root, 'Widget.tsx'), 'utf8')).toBe(widget);
		expect(fs.readFileSync(path.join(root, 'Widget.js'), 'utf8')).toBe(runtime);
		expect(fs.readFileSync(path.join(root, consumer), 'utf8')).toBe(source);
		expect(fs.existsSync(path.join(root, 'Widget.tsrx'))).toBe(false);
		expect(fs.existsSync(path.join(root, 'Other.tsrx'))).toBe(false);
	});

	it.each([
		['an implicit TS runtime target', "export { Widget } from './Widget.js';", {}],
		[
			'a type-only reference',
			"import type { Settings } from './Widget.js'; export type LocalSettings = Settings;",
			{
				'Widget.js': "export function Widget() { return 'JavaScript'; }",
				'index.html': '<script type="module" src="./Widget.js"></script>',
			},
		],
	])('can rename a selected TSX source reached through %s', async (_label, source, siblings) => {
		const root = project({
			'package.json': '{"type":"module"}',
			'tsconfig.json':
				'{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler","module":"ESNext"}}',
			'Widget.tsx':
				'export type Settings = { title: string }; export function Widget() { return <b>ready</b>; }',
			'Consumer.ts': source,
			...siblings,
		});
		const result = await runCodemod([path.join(root, 'Widget.tsx')], {
			root,
			strong: true,
			verify: false,
			write: true,
		});
		expect(
			result.files.flatMap((row) => row.notes).some((note) => note.rule === 'rename-conflict'),
		).toBe(false);
		expect(fs.readFileSync(path.join(root, 'Consumer.ts'), 'utf8')).toContain('./Widget.tsrx');
		if (siblings['index.html'])
			expect(fs.readFileSync(path.join(root, 'index.html'), 'utf8')).toBe(siblings['index.html']);
	});

	it.each(['./context.ts', '@/context'])(
		'reports a native root that would render a retained React context from %s',
		async (specifier) => {
			const context =
				"import { createContext as factory } from 'react'; export const State = factory<string | null>(null);";
			const root = fs.realpathSync(
				project({
					'tsconfig.json': JSON.stringify({
						compilerOptions: {
							strict: true,
							jsx: 'react-jsx',
							moduleResolution: 'bundler',
							paths: { '@/*': ['./*'] },
						},
					}),
					'context.ts': context,
					'native.ts': context.replace("from 'react'", "from 'octane'"),
					'View.tsx': `import { State as Provider } from '${specifier}';
					export function View() { return <Provider value="ready"><b>hello</b></Provider>; }`,
					'Native.tsx':
						"import { State as Provider } from './native.ts'; export function Native() { return <Provider value='ready'><b>hello</b></Provider>; }",
					'Shadow.tsx': `import { State as Provider } from '${specifier}';
					export function Shadow(Provider: typeof import('react').Fragment) { return <Provider><b>hello</b></Provider>; }`,
				}),
			);
			fs.symlinkSync(
				path.resolve(import.meta.dirname, '../node_modules'),
				path.join(root, 'node_modules'),
				'dir',
			);
			const run = (/** @type {string[]} */ files) =>
				runCodemod(
					files.map((file) => path.join(root, file)),
					{
						root,
						strong: true,
						verify: true,
						write: false,
					},
				);
			const includesAdvisory = (/** @type {import('../dist/types.js').FileResult} */ file) =>
				file.notes.find((note) => note.rule === 'retained-react-context');
			const report = await run(['View.tsx', 'Native.tsx', 'Shadow.tsx']);
			const consumer = report.files.find((file) => file.file === 'View.tsx');
			expect(consumer?.strong).toBe(true);
			expect(consumer?.code).toContain('<Provider');
			expect(consumer && includesAdvisory(consumer)).toMatchObject({ severity: 'warning' });
			for (const file of report.files.filter((file) => file !== consumer))
				expect(includesAdvisory(file)).toBeUndefined();
			const together = await run(['View.tsx', 'context.ts']);
			expect(together.files.every((file) => includesAdvisory(file) === undefined)).toBe(true);
		},
	);

	it.each([
		['Context.tsx', 'StateContext'],
		['Context.ts', 'StateContext.Provider'],
		['Context.tsx', 'StateContext.Provider'],
		['Context.tsx', 'stateContext.Provider'],
	])('reports a retained React provider from %s rendered as %s', async (producer, tag) => {
		const local = tag.split('.')[0];
		const binding = local === 'StateContext' ? local : `StateContext as ${local}`;
		const root = fs.realpathSync(
			project({
				'tsconfig.json': JSON.stringify({
					compilerOptions: { jsx: 'react-jsx', moduleResolution: 'bundler' },
				}),
				[producer]: `import { createContext } from 'react'; export const StateContext = createContext('initial');`,
				'View.tsx': `import { ${binding} } from './${producer}'; export function View() { return <${tag} value="next"><b>ready</b></${tag}>; }`,
				'Shadow.tsx': `import { ${binding} } from './${producer}'; export function Shadow(${local}) { return <${local}.Provider value="next"><b>ready</b></${local}.Provider>; }`,
				'Intrinsic.tsx': `import { StateContext as stateContext } from './${producer}'; export function View() { return <stateContext data-ready="yes" />; }`,
			}),
		);
		fs.symlinkSync(
			path.resolve(import.meta.dirname, '../node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const report = await runCodemod(
			['View.tsx', 'Shadow.tsx', 'Intrinsic.tsx'].map((file) => path.join(root, file)),
			{
				root,
				strong: true,
				verify: true,
				projectTypes: false,
				write: false,
			},
		);
		const view = report.files.find((file) => file.file === 'View.tsx');
		const shadow = report.files.find((file) => file.file === 'Shadow.tsx');
		expect(view?.strong).toBe(true);
		expect(view?.notes).toContainEqual(
			expect.objectContaining({ rule: 'retained-react-context', severity: 'warning' }),
		);
		expect(shadow?.notes.some((note) => note.rule === 'retained-react-context')).toBe(false);
		const intrinsic = report.files.find((file) => file.file === 'Intrinsic.tsx');
		expect(intrinsic?.notes.some((note) => note.rule === 'retained-react-context')).toBe(false);
	});

	it('reports retained React factories read from closed namespace and default imports', async () => {
		const owners = {
			Default: "import React from 'react'; export const State = React.createContext(null);",
			Namespace: "import * as R from 'react'; export const State = R.createContext(null);",
			LocalAlias:
				"import { createContext } from 'react'; const Local = createContext(null); export { Local as State };",
			ExportTypeOnly:
				"import { createContext } from 'react'; const Local = createContext(null); export type { Local as State };",
			NamespaceTypeImport:
				"import * as R from 'react'; import type { ReactNode } from 'react'; export const State = R.createContext<ReactNode>(null);",
			DefaultTypeExport:
				"import R from 'react'; export type { ReactNode } from 'react'; export const State = R.createContext(null);",
			SeparateInlineType:
				"import R from 'react'; import { type ReactNode } from 'react'; export const State = R.createContext<ReactNode>(null);",
			DynamicImport:
				"import R from 'react'; const other = import('react'); export const State = R.createContext(null);",
			RequireImport:
				"import R from 'react'; const other = require('react'); export const State = R.createContext(null);",
			Patched:
				"import React from 'react'; React.createContext = () => function Replacement() { return null; }; export const State = React.createContext(null);",
			Alternate:
				"import * as R from 'react'; import { default as Other } from 'react'; Other.createContext = () => function Replacement() { return null; }; export const State = R.createContext(null);",
			Combined:
				"import Other, * as R from 'react'; Other.createContext = () => function Replacement() { return null; }; export const State = R.createContext(null);",
			Escaped:
				"import * as R from 'react'; Object.assign(R.default, { createContext: () => null }); export const State = R.createContext(null);",
		};
		const files = Object.entries(owners).flatMap(([name, source]) => [
			[`owner${name}.ts`, source],
			[
				`${name}.tsx`,
				`import { State } from './owner${name}.ts'; export function View() { return <State value={null}><b>ready</b></State>; }`,
			],
		]);
		const root = fs.realpathSync(
			project({
				'tsconfig.json': JSON.stringify({
					compilerOptions: { jsx: 'react-jsx', moduleResolution: 'bundler' },
				}),
				...Object.fromEntries(files),
			}),
		);
		fs.symlinkSync(
			path.resolve(import.meta.dirname, '../node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const report = await runCodemod(
			Object.keys(owners).map((name) => path.join(root, `${name}.tsx`)),
			{
				root,
				strong: true,
				verify: true,
				projectTypes: false,
				write: false,
			},
		);
		expect(
			report.files
				.filter((file) => file.notes.some((note) => note.rule === 'retained-react-context'))
				.map((file) => file.file),
		).toEqual([
			'Default.tsx',
			'Namespace.tsx',
			'LocalAlias.tsx',
			'NamespaceTypeImport.tsx',
			'DefaultTypeExport.tsx',
		]);
	});

	it('reports retained React providers in reachable native template arms and rows', async () => {
		const provider = '<State value={null}><b>ready</b></State>';
		const cases = {
			Ternary: [`return shown ? ${provider} : <i />;`, 1],
			AndArm: [`return shown ? (Boolean(shown) && ${provider}) : <i />;`, 1],
			Guard: [`if (shown) return ${provider}; return <i />;`, 1],
			BothArms: [`if (shown) return ${provider}; return ${provider};`, 2],
			Map: ['return [1, 2].map(n => <State key={n} value={null} />);', 1],
			MapConditional: [`return [1, 2].map(n => shown ? ${provider} : null);`, 1],
			Fragment: [`return <>${provider}</>;`, 1],
			Host: [`return <main>${provider}</main>;`, 1],
			HostAnd: [`return <main>{Boolean(shown) && ${provider}}</main>;`, 1],
			HostMap: [
				`return <main>{[1, 2].map(n => <section key={n}>{Boolean(shown) && ${provider}}</section>)}</main>;`,
				1,
			],
			RowAnd: [
				`return [1, 2].map(n => <section key={n}>{Boolean(shown) && ${provider}}</section>);`,
				1,
			],
			FragmentDead: [`return <>{false && ${provider}}</>;`, 0],
			PlainMember: ['return <State.Provider value={null}><b>ready</b></State.Provider>;', 1],
			ReplacedHere: ['State.Provider = () => null; return <State.Provider value={null}/>;', 0],
			ReplacedOwner: ['return <State.Provider value={null}/>;', 0],
			ReplacedGetter: ['return <State.Provider value={null}/>;', 0],
			ChildOverride: [
				`return <main dangerouslySetInnerHTML={{__html: 'raw'}}>${provider}</main>;`,
				0,
			],
			Dead: [`return false ? ${provider} : <i />;`, 0],
			DeadAnd: [`return shown ? (false && ${provider}) : <i />;`, 0],
			TerminalGuard: [`if (true) return <i />; return ${provider};`, 0],
			EmptyMap: ['return ([] as number[]).map(n => <State key={n} value={null} />);', 0],
			DeadMapConditional: [`return [1, 2].map(n => false ? ${provider} : <i />);`, 0],
			OutsideTemplate: [`return shown && ${provider};`, 0],
			ForeignChildren: [
				`function Discard() { return null; } return <Discard>{${provider}}</Discard>;`,
				0,
			],
			ReactBoundary: [`return <ReactCompat component={() => ${provider}} />;`, 0],
		};
		const root = fs.realpathSync(
			project({
				'tsconfig.json': JSON.stringify({
					compilerOptions: { jsx: 'react-jsx', moduleResolution: 'bundler' },
				}),
				'owner.ts':
					"import { createContext } from 'react'; export const State = createContext(null);",
				'replaced.ts':
					"import { createContext } from 'react'; const Local = createContext(null); Local.Provider = () => null; export {Local as State};",
				'getter.ts':
					"import { createContext } from 'react'; export const State = createContext(null); Object.defineProperty(State, 'Provider', { get() { return () => null; } });",
				...Object.fromEntries(
					Object.entries(cases).map(([name, [body]]) => [
						`${name}.tsx`,
						`import { State } from './${name === 'ReplacedOwner' ? 'replaced' : name === 'ReplacedGetter' ? 'getter' : 'owner'}.ts';
						${name === 'ReactBoundary' ? "import { ReactCompat } from 'octane/react';" : ''}
						export function View({ shown }: { shown: boolean }) { ${body} }`,
					]),
				),
			}),
		);
		fs.symlinkSync(
			path.resolve(import.meta.dirname, '../node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const report = await runCodemod(
			Object.keys(cases).map((name) => path.join(root, `${name}.tsx`)),
			{ root, strong: true, verify: true, projectTypes: false, write: false },
		);
		for (const file of report.files) {
			const name = file.file.slice(0, -4);
			const notes = file.notes.filter((note) => note.rule === 'retained-react-context');
			expect(notes, file.file).toHaveLength(cases[name][1]);
			if (notes.length) {
				expect(file.strong, file.file).toBe(true);
				expect(
					notes.every(({ severity }) => severity === 'warning'),
					file.file,
				).toBe(true);
			}
		}
	});

	it('recognizes unchanged React provider members alongside ordinary context reads', async () => {
		const react = "import { createContext, useContext as read } from 'react';";
		const provider = 'return <State.Provider value={null}><b>ready</b></State.Provider>;';
		const use = "import { useContext as read } from 'react';";
		const root = project({
			'owner.tsx': `${react}
				export const State = createContext(null);
				export function readState() { return read(State); }
				export function Shell() { return <State.Provider value={null}><i /></State.Provider>; }
				export const name = State.displayName;`,
			'Consumer.tsx': `import { State } from './owner.tsx';
				${use}
				export function View() { const state = read(State); const label = State.displayName; ${provider} }`,
			'ConsumerMember.tsx': `import { State } from './owner.tsx';
				export function Read() { return <State.Consumer>{() => null}</State.Consumer>; }
				export function View() { ${provider} }`,
			'Unknown.tsx': `import { State } from './owner.tsx';
				declare function read(value: unknown): unknown;
				export function View() { const state = read(State); ${provider} }`,
			'Assignment.tsx': `import { State } from './owner.tsx';
				export function View() { State.Provider = () => null; ${provider} }`,
			'Shadowed.tsx': `import { State } from './owner.tsx';
				${use}
				export function View(read: (value: typeof State) => unknown) { const state = read(State); ${provider} }`,
		});
		fs.symlinkSync(
			path.resolve(import.meta.dirname, '../node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const names = [
			'Consumer.tsx',
			'ConsumerMember.tsx',
			'Unknown.tsx',
			'Assignment.tsx',
			'Shadowed.tsx',
		];
		const report = await runCodemod(
			names.map((file) => path.join(root, file)),
			{
				root,
				strong: true,
				verify: true,
				projectTypes: false,
				write: false,
			},
		);
		expect(
			report.files
				.filter((row) => row.notes.some((note) => note.rule === 'retained-react-context'))
				.map((row) => row.file),
		).toEqual(['Consumer.tsx', 'ConsumerMember.tsx']);
	});

	it('reports a direct native template root that imports a React class', async () => {
		const boundary = `import { Component as Base, type ReactNode } from 'react';
class Frame extends Base<{ children: ReactNode }> {
	render() { return this.props.children; }
}
export { Frame as Boundary };`;
		const entry = (module) => `import { Boundary as Frame } from '${module}';
export function App() { return <Frame><b>ready</b></Frame>; }`;
		const sources = {
			'tsconfig.json': JSON.stringify({
				compilerOptions: {
					jsx: 'react-jsx',
					moduleResolution: 'bundler',
					paths: { '@/*': ['./*'] },
				},
			}),
			'Boundary.tsx': boundary,
			'DefaultBase.tsx': boundary
				.replace(
					"import { Component as Base, type ReactNode } from 'react';",
					"import React, { type ReactNode } from 'react';",
				)
				.replace('extends Base', 'extends React.PureComponent'),
			'DefaultBaseTags.tsx': boundary
				.replace(
					"import { Component as Base, type ReactNode } from 'react';",
					"import React, { type ReactNode } from 'react';",
				)
				.replace('extends Base', 'extends React.Component')
				.replace(
					'return this.props.children;',
					'return <React.Fragment><React.StrictMode><React.Suspense fallback={<i />}><React.Fragment />{this.props.children}</React.Suspense></React.StrictMode></React.Fragment>;',
				),
			'DefaultBaseNamespaceEscape.tsx': boundary
				.replace(
					"import { Component as Base, type ReactNode } from 'react';",
					"import React, { type ReactNode } from 'react';",
				)
				.replace('extends Base', 'extends React.Component')
				.replace('class Frame', 'replaceReact(React);\nclass Frame'),
			'DefaultExport.tsx': boundary.replace(
				'export { Frame as Boundary };',
				'export default Frame;',
			),
			'Metadata.tsx':
				boundary +
				'\nFrame.displayName = "Boundary"; Frame.defaultProps = { fallback: "error", attempts: 1, retry: true };',
			'MetadataSetter.tsx': boundary
				.replace('render() {', 'static set displayName(value: string) {}\n\trender() {')
				.concat('\nFrame.displayName = "Boundary";'),
			'MetadataEffect.tsx': boundary + '\nFrame.displayName = register();',
			'MetadataGetter.tsx':
				boundary + '\nFrame.defaultProps = { get fallback() { return "error"; } };',
			'TypeUses.tsx':
				boundary + '\nexport type Instance = Frame;\nexport type Factory = typeof Frame;',
			'RuntimeBase.tsx': boundary + '\nexport class Other extends Frame {}',
			'DecoratorMetadata.tsx': boundary + '\nclass Other { @capture field!: Frame; }',
			'MutatedBase.tsx': boundary
				.replace(
					"import { Component as Base, type ReactNode } from 'react';",
					"import React, { type ReactNode } from 'react';\nReact.PureComponent = class Fake {};",
				)
				.replace('extends Base', 'extends React.PureComponent'),
			'DefaultEarly.tsx': boundary
				.replace('class Frame', 'export default Frame;\nclass Frame')
				.replace('export { Frame as Boundary };', ''),
			'Ambiguous.tsx': boundary,
			'Ambiguous.js': 'export function Boundary() { return null; }',
			'Pure.tsx': 'export function Boundary() { return <b>ready</b>; }',
			'Decorated.tsx': boundary.replace(
				'class Frame',
				'function replace() { return function Native() { return null; }; }\n@replace\nclass Frame',
			),
			'Relative.tsx': entry('./Boundary'),
			'Alias.tsx': entry('@/Boundary'),
			'Ternary.tsx': entry('./Boundary')
				.replace('App()', 'App(show: boolean)')
				.replace('return <Frame><b>ready</b></Frame>;', 'return show ? <Frame /> : <b />;'),
			'Guard.tsx': entry('./Boundary')
				.replace('App()', 'App(show: boolean)')
				.replace(
					'return <Frame><b>ready</b></Frame>;',
					'if (show) return <Frame />; return <b />;',
				),
			'Retained.tsx': entry('./Boundary')
				.replace('App()', 'App(show: boolean)')
				.replace(
					'return <Frame><b>ready</b></Frame>;',
					'if (!show) { const text = "off"; return <i>{text}</i>; } return <Frame />;',
				),
			'RetainedCompound.tsx': entry('./Boundary')
				.replace('App()', 'App(show: boolean, enabled: boolean)')
				.replace(
					'return <Frame><b>ready</b></Frame>;',
					'if (!show) { const text = "off"; return <i>{text}</i>; } if (!enabled) return <b />; return <Frame />;',
				),
			'RetainedArrow.tsx': entry('./Boundary')
				.replace('export function App()', 'export const App = (show: boolean) =>')
				.replace(
					'return <Frame><b>ready</b></Frame>;',
					'if (!show) { const text = "off"; return <i>{text}</i>; } return <Frame />;',
				),
			'RetainedArrowMetadata.tsx':
				entry('./Boundary')
					.replace('export function App()', 'export const App = (show: boolean) =>')
					.replace(
						'return <Frame><b>ready</b></Frame>;',
						'if (!show) { const text = "off"; return <i>{text}</i>; } return <Frame />;',
					) + '; export type View = typeof App; App.displayName = "App";',
			'RetainedDefaultArrow.tsx': entry('./Boundary')
				.replace('export function App()', 'export default (show: boolean) =>')
				.replace(
					'return <Frame><b>ready</b></Frame>;',
					'if (!show) { const text = "off"; return <i>{text}</i>; } return <Frame />;',
				),
			'RetainedStrict.tsx':
				"import { StrictMode } from 'react';\n" +
				entry('./Boundary')
					.replace('App()', 'App(show: boolean)')
					.replace(
						'return <Frame><b>ready</b></Frame>;',
						'if (!show) { const text = "off"; return <i>{text}</i>; } return <StrictMode><Frame /></StrictMode>;',
					),
			'RetainedCallback.tsx': entry('./Boundary').replace(
				'return <Frame><b>ready</b></Frame>;',
				'const Build = (show: boolean) => { if (!show) { const text = "off"; return <i>{text}</i>; } return <Frame />; }; return <Other render={Build} />;',
			),
			'RetainedNamedFactory.tsx': entry('./Boundary').replace(
				'export function App() { return <Frame><b>ready</b></Frame>; }',
				'const build = function Build(show: boolean) { if (!show) { const text = "off"; return <i>{text}</i>; } return <Frame />; }; export function App() { build(true); return <b />; }',
			),
			'RetainedImperative.tsx': entry('./Boundary').replace(
				'export function App() { return <Frame><b>ready</b></Frame>; }',
				'const Build = (show: boolean) => { if (!show) { const text = "off"; return <i>{text}</i>; } return <Frame />; }; export function App() { Build(true); return <b />; }',
			),
			'RetainedImperativeDeclaration.tsx': entry('./Boundary').replace(
				'export function App() { return <Frame><b>ready</b></Frame>; }',
				'function Build(show: boolean) { if (!show) { const text = "off"; return <i>{text}</i>; } return <Frame />; } export function App() { Build(true); return <b />; }',
			),
			'RetainedLocalComponent.tsx': entry('./Boundary').replace(
				'export function App() { return <Frame><b>ready</b></Frame>; }',
				'function Build({ show }: { show: boolean }) { if (!show) { const text = "off"; return <i>{text}</i>; } return <Frame />; } export function App() { return <Build show={true} />; }',
			),
			'RetainedSplitExport.tsx': entry('./Boundary').replace(
				'export function App() { return <Frame><b>ready</b></Frame>; }',
				'function Build(show: boolean) { if (!show) { const text = "off"; return <i>{text}</i>; } return <Frame />; } export { Build as App }; Build(true);',
			),
			'RetainedDead.tsx': entry('./Boundary').replace(
				'return <Frame><b>ready</b></Frame>;',
				'if (true) { const text = "off"; return <i>{text}</i>; } return <Frame />;',
			),
			'RetainedUnconditional.tsx': entry('./Boundary').replace(
				'return <Frame><b>ready</b></Frame>;',
				'return <i>off</i>; return <Frame />;',
			),
			'RetainedFactory.tsx': entry('./Boundary')
				.replace(
					'export function App()',
					'declare function makeView(frame: typeof Frame): unknown;\nexport function App(show: boolean)',
				)
				.replace(
					'return <Frame><b>ready</b></Frame>;',
					'if (!show) { const text = "off"; return <i>{text}</i>; } return makeView(Frame);',
				),
			'RetainedCustom.tsx':
				'/** @jsx custom */\ndeclare function custom(type: unknown, props: unknown): unknown;\n' +
				entry('./Boundary')
					.replace('App()', 'App(show: boolean)')
					.replace(
						'return <Frame><b>ready</b></Frame>;',
						'if (!show) { const text = "off"; return <i>{text}</i>; } return <Frame />;',
					),
			'RetainedFragment.tsx': entry('./Boundary')
				.replace('App()', 'App(show: boolean)')
				.replace(
					'return <Frame><b>ready</b></Frame>;',
					'if (!show) { const text = "off"; return <i>{text}</i>; } return <><b /><Frame /></>;',
				),
			'RetainedNamedFragment.tsx':
				"import { Fragment as Group } from 'react';\n" +
				entry('./Boundary')
					.replace('App()', 'App(show: boolean)')
					.replace(
						'return <Frame><b>ready</b></Frame>;',
						'if (!show) { const text = "off"; return <i>{text}</i>; } return <Group key="stable"><Frame /></Group>;',
					),
			'RetainedSuspense.tsx':
				"import { Suspense } from 'react';\n" +
				entry('./Boundary')
					.replace('App()', 'App(show: boolean)')
					.replace(
						'return <Frame><b>ready</b></Frame>;',
						'if (!show) { const text = "off"; return <i>{text}</i>; } return <Suspense fallback={<Frame />}><b /></Suspense>;',
					),
			'LogicalArm.tsx': entry('./Boundary')
				.replace('App()', 'App(show: boolean, enabled: boolean)')
				.replace(
					'return <Frame><b>ready</b></Frame>;',
					'return show ? <b /> : (enabled === true && <Frame />);',
				),
			'NestedHole.tsx': entry('./Boundary').replace(
				'return <Frame><b>ready</b></Frame>;',
				'return <Other>{true ? <Frame /> : null}</Other>;',
			),
			'MapArm.tsx': entry('./Boundary').replace(
				'return <Frame><b>ready</b></Frame>;',
				'return [true].map((show) => show ? <Frame /> : <b />);',
			),
			'DeadTernary.tsx': entry('./Boundary').replace(
				'return <Frame><b>ready</b></Frame>;',
				'return false ? <Frame /> : <b />;',
			),
			'DeadLogicalArm.tsx': entry('./Boundary')
				.replace('App()', 'App(show: boolean)')
				.replace(
					'return <Frame><b>ready</b></Frame>;',
					'return show ? <b /> : (false && <Frame />);',
				),
			'DeadGuards.tsx': entry('./Boundary').replace(
				'return <Frame><b>ready</b></Frame>;',
				'if (false) return <Frame />; if (true) return <b />; if (true) return <Frame />; return <Frame />;',
			),
			'Strict.tsx':
				"import { StrictMode as Strict } from 'react';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<Strict><span /><Frame><b>ready</b></Frame></Strict>',
				),
			'KeyedStrict.tsx':
				"import { StrictMode as Strict } from 'react';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<Strict key="first"><Frame><b>ready</b></Frame></Strict>',
				),
			'NativeStrict.tsx':
				"import { StrictMode as Strict } from 'octane';\n" +
				entry('./Boundary').replace('<Frame><b>ready</b></Frame>', '<Strict><Frame /></Strict>'),
			'NamedFragment.tsx':
				"import { Fragment as Group } from 'react';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<Group key="stable"><Frame /></Group>',
				),
			'QualifiedFragment.tsx':
				"import React from 'react';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<React.Fragment><Frame /></React.Fragment>',
				),
			'NativeFragment.tsx':
				"import * as Native from 'octane';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<Native.Fragment ref={null}><Frame /></Native.Fragment>',
				),
			'ShadowedNamedFragment.tsx':
				"import { Fragment as Group } from 'react';\n" +
				entry('./Boundary')
					.replace('App()', 'App(Group: typeof Other)')
					.replace('<Frame><b>ready</b></Frame>', '<Group><Frame /></Group>'),
			'HostedNamedFragment.tsx':
				"import { Fragment as Group } from 'react';\nimport { ReactCompat } from 'octane/react';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<ReactCompat><Group><Frame /></Group></ReactCompat>',
				),
			'TypeOnlyFragmentNamespace.tsx':
				"import type * as Native from 'octane';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<Native.Fragment><Frame /></Native.Fragment>',
				),
			'DefaultOctaneFragmentNamespace.tsx':
				"import Native from 'octane';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<Native.Fragment><Frame /></Native.Fragment>',
				),
			'SuspenseChild.tsx':
				"import { Suspense } from 'react';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<Suspense fallback={<i />}><Frame /></Suspense>',
				),
			'NativeSuspenseFallback.tsx':
				"import * as Native from 'octane';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<Native.Suspense fallback={(<><Frame /></>)}><Other /></Native.Suspense>',
				),
			'UnevaluatedSuspenseFallback.tsx':
				"import { Suspense } from 'react';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<Suspense fallback={Boolean(<Frame />)}><Other /></Suspense>',
				),
			'HostedSuspense.tsx':
				"import { Suspense } from 'react';\nimport { ReactCompat } from 'octane/react';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<ReactCompat><Suspense fallback={<Frame />}><Frame /></Suspense></ReactCompat>',
				),
			'FragmentRoot.tsx': entry('./Boundary').replace(
				'<Frame><b>ready</b></Frame>',
				'<><b>before</b><Frame /></>',
			),
			'FragmentStrict.tsx':
				"import { StrictMode as Strict } from 'react';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<><Strict key="stable"><><Frame /></></Strict></>',
				),
			'NestedRootStrict.tsx':
				"import React, { StrictMode as Strict } from 'react';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<Strict><React.StrictMode key="inner"><Frame /></React.StrictMode></Strict>',
				),
			'NestedHostedStrict.tsx':
				"import { StrictMode as Strict } from 'react';\nimport { ReactCompat } from 'octane/react';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<Strict><ReactCompat><Strict><Frame /></Strict></ReactCompat></Strict>',
				),
			'NestedStrict.tsx':
				"import { StrictMode as Strict } from 'react';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<Other><Strict><Frame /></Strict></Other>',
				),
			'AmbiguousView.tsx': entry('./Ambiguous'),
			'PureView.tsx': entry('./Pure'),
			'DecoratedView.tsx': entry('./Decorated'),
			'DefaultBaseView.tsx': entry('./DefaultBase'),
			'DefaultBaseTagsView.tsx': entry('./DefaultBaseTags'),
			'DefaultBaseNamespaceEscapeView.tsx': entry('./DefaultBaseNamespaceEscape'),
			'DefaultExportView.tsx': entry('./DefaultExport').replace('{ Boundary as Frame }', 'Frame'),
			'MetadataView.tsx': entry('./Metadata'),
			'MetadataSetterView.tsx': entry('./MetadataSetter'),
			'MetadataEffectView.tsx': entry('./MetadataEffect'),
			'MetadataGetterView.tsx': entry('./MetadataGetter'),
			'TypeUsesView.tsx': entry('./TypeUses'),
			'RuntimeBaseView.tsx': entry('./RuntimeBase'),
			'DecoratorMetadataView.tsx': entry('./DecoratorMetadata'),
			'DefaultEarlyView.tsx': entry('./DefaultEarly').replace('{ Boundary as Frame }', 'Frame'),
			'MutatedBaseView.tsx': entry('./MutatedBase'),
			'Shadow.tsx': entry('./Boundary').replace('App()', 'App(Frame: () => unknown)'),
			'Hosted.tsx':
				"import { ReactCompat } from 'octane/react';\n" +
				entry('./Boundary').replace(
					'<Frame><b>ready</b></Frame>',
					'<ReactCompat><Frame /></ReactCompat>',
				),
			'Passed.tsx': entry('./Boundary').replace(
				'return <Frame><b>ready</b></Frame>;',
				'return <Other render={() => <Frame><b>ready</b></Frame>} />;',
			),
		};
		const root = project(sources);
		fs.symlinkSync(
			path.join(REPO, 'packages/codemod/node_modules'),
			path.join(root, 'node_modules'),
		);
		for (const includeClass of [true, false]) {
			const inputs = Object.keys(sources).filter(
				(file) =>
					file.endsWith('.tsx') &&
					(includeClass ||
						![
							'Boundary.tsx',
							'DefaultBase.tsx',
							'DefaultBaseTags.tsx',
							'DefaultExport.tsx',
							'Hosted.tsx',
							'Metadata.tsx',
							'TypeUses.tsx',
						].includes(file)),
			);
			const { files } = await runCodemod(
				inputs.map((file) => path.join(root, file)),
				{
					root,
					strong: true,
					verify: true,
					projectTypes: false,
					write: false,
				},
			);
			const callers = files.filter((file) =>
				file.notes.some(
					(note) =>
						note.rule === 'class-component' && note.message.includes('imported React class'),
				),
			);
			expect(
				callers
					.map(({ file, notes }) => [
						file,
						notes.find((note) => note.rule === 'class-component').severity,
					])
					.sort(),
			).toEqual([
				['Alias.tsx', includeClass ? 'error' : 'warning'],
				['DefaultBaseTagsView.tsx', includeClass ? 'error' : 'warning'],
				['DefaultBaseView.tsx', includeClass ? 'error' : 'warning'],
				['DefaultExportView.tsx', includeClass ? 'error' : 'warning'],
				['FragmentRoot.tsx', includeClass ? 'error' : 'warning'],
				['FragmentStrict.tsx', includeClass ? 'error' : 'warning'],
				['Guard.tsx', includeClass ? 'error' : 'warning'],
				['KeyedStrict.tsx', includeClass ? 'error' : 'warning'],
				['LogicalArm.tsx', includeClass ? 'error' : 'warning'],
				['MapArm.tsx', includeClass ? 'error' : 'warning'],
				['MetadataView.tsx', includeClass ? 'error' : 'warning'],
				['NamedFragment.tsx', includeClass ? 'error' : 'warning'],
				['NativeFragment.tsx', includeClass ? 'error' : 'warning'],
				['NativeStrict.tsx', includeClass ? 'error' : 'warning'],
				['NativeSuspenseFallback.tsx', includeClass ? 'error' : 'warning'],
				['NestedRootStrict.tsx', includeClass ? 'error' : 'warning'],
				['QualifiedFragment.tsx', includeClass ? 'error' : 'warning'],
				['Relative.tsx', includeClass ? 'error' : 'warning'],
				['Retained.tsx', includeClass ? 'error' : 'warning'],
				['RetainedArrow.tsx', includeClass ? 'error' : 'warning'],
				['RetainedArrowMetadata.tsx', includeClass ? 'error' : 'warning'],
				['RetainedCompound.tsx', includeClass ? 'error' : 'warning'],
				['RetainedDefaultArrow.tsx', includeClass ? 'error' : 'warning'],
				['RetainedFragment.tsx', includeClass ? 'error' : 'warning'],
				['RetainedLocalComponent.tsx', includeClass ? 'error' : 'warning'],
				['RetainedNamedFragment.tsx', includeClass ? 'error' : 'warning'],
				['RetainedSplitExport.tsx', includeClass ? 'error' : 'warning'],
				['RetainedStrict.tsx', includeClass ? 'error' : 'warning'],
				['Strict.tsx', includeClass ? 'error' : 'warning'],
				['SuspenseChild.tsx', includeClass ? 'error' : 'warning'],
				['Ternary.tsx', includeClass ? 'error' : 'warning'],
				['TypeUsesView.tsx', includeClass ? 'error' : 'warning'],
			]);
			for (const { file, notes, code } of callers) {
				if (!file.startsWith('Retained')) continue;
				expect(notes.find((note) => note.rule === 'class-component').message).toMatch(
					/if octane renders/i,
				);
				expect(code).toContain('return <i>');
			}
		}
	});

	it('reports React classes passed through selected components that render their children', async () => {
		const root = project({
			'tsconfig.json': JSON.stringify({
				compilerOptions: {
					jsx: 'react-jsx',
					moduleResolution: 'bundler',
					allowImportingTsExtensions: true,
				},
			}),
			'Frame.tsx': `import { Component } from 'react';
export class Frame extends Component { render() { return <b>class</b>; } }`,
			'Gate.tsx': `import type { ReactNode } from 'react';
export function Gate({ open, children }: { open: boolean; children: ReactNode }) {
	return open ? <>{children}</> : null;
}`,
			'Discard.tsx': `import type { ReactNode } from 'react';
export function Discard({ children }: { children: ReactNode }) { return <i>discarded</i>; }`,
			'App.tsx': `import { Frame } from './Frame.tsx';
import { Gate } from './Gate.tsx';
import { Discard } from './Discard.tsx';
import { ReactCompat } from 'octane/react';
export function App({ open }: { open: boolean }) { return <Gate open={open}><Frame /></Gate>; }
export function Ignored() { return <Discard><Frame /></Discard>; }
export function Hosted() { return <ReactCompat><Frame /></ReactCompat>; }`,
		});
		fs.symlinkSync(
			path.join(REPO, 'packages/codemod/node_modules'),
			path.join(root, 'node_modules'),
		);
		for (const includeClass of [false, true]) {
			const inputs = ['App.tsx', 'Gate.tsx', 'Discard.tsx'];
			if (includeClass) inputs.push('Frame.tsx');
			const preview = await runCodemod(
				inputs.map((file) => path.join(root, file)),
				{
					root,
					strong: true,
					verify: true,
					projectTypes: false,
					write: false,
				},
			);
			const app = preview.files.find(({ file }) => file === 'App.tsx');
			expect(app.code).toContain('<Gate open={open}><Frame /></Gate>');
			expect(app.notes.filter(({ rule }) => rule === 'class-component')).toEqual([
				expect.objectContaining({
					severity: includeClass ? 'error' : 'warning',
					line: 5,
					message: expect.stringContaining(includeClass ? 'can render' : 'renders'),
				}),
			]);
		}
	});

	it('reports imported React classes in ordinary native HTML children', async () => {
		const view = (
			jsx,
			retained = false,
		) => `import React, { Fragment as Group, StrictMode, Suspense, use } from 'react';
import { Frame } from './Frame';
import { ReactCompat } from 'octane/react';
import * as Native from 'octane';
function Holder() { return <b>ignored</b>; }
const never = new Promise<string>(() => {});
function Pending() { return <i>{use(never)}</i>; }
export function App({ enabled }: { enabled: boolean }) {
${retained ? 'if (!enabled) { const text = "off"; return <i>{text}</i>; }' : ''}
return ${jsx};
}`;
		const cases = {
			'ClassName.tsx': '<article className={enabled ? "on" : "off"}><Frame /></article>',
			'Composed.tsx':
				'<main data-page="app"><><StrictMode><section><Frame /></section></StrictMode></></main>',
			'DirectHole.tsx': '<div>{(<Frame />)}</div>',
			'ArrayHole.tsx': '<main>{[[<Frame key="frame" />]]}</main>',
			'ArrayLogicalLeft.tsx': '<main>{[<Frame key="frame" />] || [<b key="b" />]}</main>',
			'ArrayMapHole.tsx': '<main>{[[1].map(n => <Frame key={n} />)]}</main>',
			'ArrayMapBlock.tsx': '<main>{[[1].map(function (n) { return <Frame key={n} />; })]}</main>',
			'ArrayMapCast.tsx': '<main>{[[1].map(n => <Frame key={n} /> as unknown as string)]}</main>',
			'ArrayMapHost.tsx':
				'<main>{[[1].map(n => <aside key={n}>{<Frame /> as unknown as string}</aside>)]}</main>',
			'ArrayMapStringHole.tsx':
				'<main>{[[1].map(n => <Frame key={n} />)] as unknown as string}</main>',
			'ArrayMapEmpty.tsx': '<main>{[[].map(n => <Frame key={n} />)]}</main>',
			'ArrayMapSparse.tsx': '<main>{[[,].map(n => <Frame key={n} />)]}</main>',
			'ArrayMapDead.tsx': '<main>{[false && [1].map(n => <Frame key={n} />)]}</main>',
			'ArrayMapEarlyExit.tsx':
				'<main>{[[1].map(n => { if (n) return null; return <Frame key={n} />; })]}</main>',
			'ArrayMapOpaque.tsx': '<main><Holder>{[[1].map(n => <Frame key={n} />)]}</Holder></main>',
			'ArrayItemStringAssertion.tsx': '<main>{[<Frame key="frame" /> as unknown as string]}</main>',
			'ArrayNestedStringAssertion.tsx': `<main>{[
				enabled ? (<Frame key="frame" /> as unknown as string) : null,
				enabled && (<Frame key="f" /> as unknown as string),
				true || (<Frame key="dead" /> as unknown as string),
				<aside key="host">{<Frame /> as unknown as string}</aside>,
			]}</main>`,
			'ArrayStringAssertion.tsx': '<main>{[<Frame key="frame" />] as unknown as string}</main>',
			'ArrayLogicalRight.tsx': '<main>{[<b key="b" />] || [<Frame key="frame" />]}</main>',
			'ArrayOpaque.tsx': '<main><Holder>{[<Frame key="frame" />]}</Holder></main>',
			'ArrayHosted.tsx':
				'<main><ReactCompat><Frame>{[<Frame key="frame" />]}</Frame></ReactCompat></main>',
			'ConditionalHole.tsx': '<main>{enabled ? <Frame /> : null}</main>',
			'LogicalHole.tsx': '<section>{enabled && <Frame />}</section>',
			'NamedFragment.tsx': '<Group key="group"><Frame /></Group>',
			'MemberFragment.tsx': '<main><React.Fragment>{enabled && <Frame />}</React.Fragment></main>',
			'MapChild.tsx': '<main>{[1].map((row) => <Frame key={row} />)}</main>',
			'MapRoot.tsx': '[1].map((row) => <Frame key={row} />)',
			'MapContinues.tsx':
				'<main>{[1, 2].map((row) => { if (row === 1) return null; return <Frame />; })}</main>',
			'MapSkipsAll.tsx':
				'<main>{[1].map((row) => { if (row === 1) return null; return <Frame />; })}</main>',
			'MapSignedCompare.tsx':
				'<main>{[-1, 0].map((row) => { if (row === -1) return null; return <Frame />; })}</main>',
			'MapSignedValue.tsx':
				'<main>{[0, -1].map((row) => { if (+0 === row) return null; return <Frame />; })}</main>',
			'MapSignedZeroSkipsAll.tsx':
				'<main>{[-0, +0].map((row) => { if (row === -0) return null; return <Frame />; })}</main>',
			'MapUnknownNumber.tsx':
				'<main>{[0, NaN].map((row) => { if (row === +0) return null; return <Frame />; })}</main>',
			'MapUnconditionalExit.tsx':
				'<main>{[1].map((_row) => { return null; return <Frame />; })}</main>',
			'AssertedHole.tsx': '<main>{((<Frame /> as unknown) satisfies unknown)!}</main>',
			'StringAssertion.tsx': '<main>{((<Frame /> as unknown as string) satisfies unknown)!}</main>',
			'StringSatisfies.tsx': '<main>{((<Frame /> as unknown) satisfies string)!}</main>',
			'FallbackOr.tsx': '<main>{enabled || <Frame />}</main>',
			'FallbackOrChain.tsx': '<main>{enabled || <Frame /> || "last"}</main>',
			'FallbackNullish.tsx': '<main>{(enabled ? null : 0) ?? <Frame />}</main>',
			'FallbackLeft.tsx': '<main>{(<Frame /> as unknown) ?? <i />}</main>',
			'DeadFallback.tsx': '<main>{true || <Frame />}{false ?? <Frame />}</main>',
			'DeadFallbackAfterJsx.tsx': '<main>{<i /> || <Frame />}{<i /> ?? <Frame />}</main>',
			'DeadLogicalChains.tsx':
				'<main>{enabled || <i /> || <Frame />}{(enabled ?? <i />) ?? <Frame />}{(enabled && false) && <Frame />}</main>',
			'DeadMixedLogicalChains.tsx':
				'<main>{(enabled || false) ?? <Frame />}{((enabled ?? <i />) as unknown) ?? <Frame />}</main>',
			'LiveLogicalChainOutputs.tsx':
				'<main>{(enabled && <Frame />) || <i />}{(enabled ?? null) ?? <Frame />}{(enabled && true) && <Frame />}</main>',
			'DeadHole.tsx': '<div>{false && <Frame />}{true ? null : <Frame />}</div>',
			'UnusedMap.tsx': '<main>{[].map((row) => <Frame key={row} />)}</main>',
			'SpreadMap.tsx': '<main>{[...[]].map((row) => <Frame key={row} />)}</main>',
			'OpaqueMap.tsx': '<main>{Array.from({ length: 1 }).map((row) => <Frame key={row} />)}</main>',
			'OpaqueCall.tsx': '<div>{Boolean(<Frame />)}</div>',
			'FragmentProps.tsx': '<main><Group {...{ children: null }}><Frame /></Group></main>',
			'ConditionalFragmentProps.tsx':
				'<main>{enabled && <Group {...{ ref: () => {} }}><Frame /></Group>}</main>',
			'NativeFragment.tsx': '<main><Native.Fragment><Frame /></Native.Fragment></main>',
			'DeadFragment.tsx': '<main>{false && <Group {...{}}><Frame /></Group>}</main>',
			'HostedFragment.tsx':
				'<main><Group {...{}}><ReactCompat><Frame /></ReactCompat></Group></main>',
			'Attribute.tsx': '<article title={String(<Frame />)}>text</article>',
			'Custom.tsx': '<main><Holder><Frame /></Holder></main>',
			'Foreign.tsx': '<main><svg><g><Frame /></g></svg></main>',
			'Template.tsx': '<main><template><Frame /></template></main>',
			'Spread.tsx': '<main {...{ className: "app" }}><Frame /></main>',
			'Children.tsx': '<main children={null}><Frame /></main>',
			'RawHtml.tsx': '<main dangerouslySetInnerHTML={{ __html: "html" }}><Frame /></main>',
			'Hosted.tsx': '<main><ReactCompat><Frame /></ReactCompat></main>',
			'Customized.tsx': '<main IS="x-main"><Frame /></main>',
		};
		const root = project({
			'tsconfig.json': '{ "compilerOptions": { "jsx": "react-jsx" } }',
			'Frame.tsx': `import { Component } from 'react';
export class Frame extends Component { render() { return <b>ready</b>; } }`,
			'RetainedHtmlChild.tsx': view('<main><Frame /></main>', true),
			'RootFragmentProps.tsx': view('<Group {...{}}><Frame /></Group>'),
			'RetainedFragmentProps.tsx': view('<Group {...{}}><Frame /></Group>', true),
			'NativeFallbackHtml.tsx': view(
				'<Suspense fallback={<main><Frame /></main>}><b /></Suspense>',
			),
			'NativeFallbackHoles.tsx': view(
				`<Suspense fallback={<aside>
					{(<Frame />)}
					<>{enabled && <Frame />}{<Frame /> as unknown as string}</>
				</aside>}><Pending /></Suspense>`,
			),
			'NativeFallbackMap.tsx': view(
				'<Suspense fallback={<>{[1].map(n => <Frame key={n} />)}</>}><b /></Suspense>',
			),
			'NativeFallbackArrayMap.tsx': view(
				'<Suspense fallback={<aside>{[[1].map(n => <Frame key={n} />)]}</aside>}><Pending /></Suspense>',
			),
			'NativeFallbackClass.tsx': view('<Suspense fallback={<Frame />}><b /></Suspense>'),
			'NestedSuspense.tsx': view(
				'<main><Suspense fallback={<Frame />}><Pending /></Suspense></main>',
			),
			'SuspenseKey.tsx': view(
				'<main>{<Native.Suspense key={enabled ? "on" : "off"} fallback={<Frame />}><Pending /></Native.Suspense>}</main>',
			),
			'SuspenseDuplicateFallback.tsx': view(
				'<main><Suspense fallback={<Frame />} fallback={<b />}><b /></Suspense></main>',
			),
			'SuspenseOverriddenFallback.tsx': view(
				'<main><Suspense fallback={<Frame />} {...{ fallback: <b /> }}><b /></Suspense></main>',
			),
			'SuspenseDeadFallback.tsx': view(
				'<main><Suspense fallback={<aside>{false && <Frame />}</aside>}><b /></Suspense></main>',
			),
			'SuspenseCustomFallback.tsx': view(
				'<main><Suspense fallback={<Holder><Frame /></Holder>}><b /></Suspense></main>',
			),
			'ShadowedFragment.tsx': `import { Fragment as Group } from 'react';
import { Frame } from './Frame';
function Holder() { return <b>ignored</b>; }
export function App() { const Group = Holder; return <div><Group><Frame /></Group></div>; }`,
			...Object.fromEntries(Object.entries(cases).map(([name, jsx]) => [name, view(jsx)])),
		});
		fs.symlinkSync(
			path.join(REPO, 'packages/codemod/node_modules'),
			path.join(root, 'node_modules'),
		);

		for (const includeClass of [true, false]) {
			const inputs = [
				...Object.keys(cases),
				'ShadowedFragment.tsx',
				'RetainedHtmlChild.tsx',
				'RootFragmentProps.tsx',
				'RetainedFragmentProps.tsx',
				'NativeFallbackHtml.tsx',
				'NativeFallbackHoles.tsx',
				'NativeFallbackMap.tsx',
				'NativeFallbackArrayMap.tsx',
				'NativeFallbackClass.tsx',
				'NestedSuspense.tsx',
				'SuspenseKey.tsx',
				'SuspenseDuplicateFallback.tsx',
				'SuspenseOverriddenFallback.tsx',
				'SuspenseDeadFallback.tsx',
				'SuspenseCustomFallback.tsx',
			];
			if (includeClass) inputs.push('Frame.tsx');
			const { files } = await runCodemod(
				inputs.map((file) => path.join(root, file)),
				{ root, strong: true, verify: true, projectTypes: false, write: false },
			);
			expect(
				files
					.flatMap(({ file, notes }) =>
						notes
							.filter(
								(note) =>
									note.rule === 'class-component' && note.message.includes('imported React class'),
							)
							.map((note) => [file, note.severity]),
					)
					.sort(),
			).toEqual([
				['ArrayHole.tsx', includeClass ? 'error' : 'warning'],
				['ArrayItemStringAssertion.tsx', includeClass ? 'error' : 'warning'],
				['ArrayLogicalLeft.tsx', includeClass ? 'error' : 'warning'],
				['ArrayMapBlock.tsx', 'warning'],
				['ArrayMapCast.tsx', 'warning'],
				['ArrayMapHole.tsx', 'warning'],
				['ArrayMapHost.tsx', 'warning'],
				['ArrayNestedStringAssertion.tsx', includeClass ? 'error' : 'warning'],
				['ArrayNestedStringAssertion.tsx', includeClass ? 'error' : 'warning'],
				['ArrayNestedStringAssertion.tsx', includeClass ? 'error' : 'warning'],
				['AssertedHole.tsx', includeClass ? 'error' : 'warning'],
				['ClassName.tsx', includeClass ? 'error' : 'warning'],
				['Composed.tsx', includeClass ? 'error' : 'warning'],
				['ConditionalFragmentProps.tsx', includeClass ? 'error' : 'warning'],
				['ConditionalHole.tsx', includeClass ? 'error' : 'warning'],
				['DirectHole.tsx', includeClass ? 'error' : 'warning'],
				['FallbackLeft.tsx', includeClass ? 'error' : 'warning'],
				['FallbackNullish.tsx', includeClass ? 'error' : 'warning'],
				['FallbackOr.tsx', includeClass ? 'error' : 'warning'],
				['FallbackOrChain.tsx', includeClass ? 'error' : 'warning'],
				['FragmentProps.tsx', includeClass ? 'error' : 'warning'],
				...Array.from({ length: 3 }, () => [
					'LiveLogicalChainOutputs.tsx',
					includeClass ? 'error' : 'warning',
				]),
				['LogicalHole.tsx', includeClass ? 'error' : 'warning'],
				['MapChild.tsx', includeClass ? 'error' : 'warning'],
				['MapContinues.tsx', includeClass ? 'error' : 'warning'],
				['MapRoot.tsx', includeClass ? 'error' : 'warning'],
				['MapSignedCompare.tsx', includeClass ? 'error' : 'warning'],
				['MapSignedValue.tsx', includeClass ? 'error' : 'warning'],
				['MemberFragment.tsx', includeClass ? 'error' : 'warning'],
				['NamedFragment.tsx', includeClass ? 'error' : 'warning'],
				['NativeFallbackArrayMap.tsx', 'warning'],
				['NativeFallbackClass.tsx', includeClass ? 'error' : 'warning'],
				['NativeFallbackHoles.tsx', includeClass ? 'error' : 'warning'],
				['NativeFallbackHoles.tsx', includeClass ? 'error' : 'warning'],
				['NativeFallbackHtml.tsx', includeClass ? 'error' : 'warning'],
				['NativeFragment.tsx', includeClass ? 'error' : 'warning'],
				['NestedSuspense.tsx', includeClass ? 'error' : 'warning'],
				['RetainedFragmentProps.tsx', includeClass ? 'error' : 'warning'],
				['RootFragmentProps.tsx', includeClass ? 'error' : 'warning'],
				['SuspenseKey.tsx', includeClass ? 'error' : 'warning'],
			]);
			if (includeClass)
				expect(
					files
						.find((file) => file.file === 'NativeFallbackHoles.tsx')
						.notes.find((note) => note.rule === 'class-component').message,
				).toContain('this native template can render');
		}
	});

	it('reports opaque map methods that receive JSX from a callback switch', async () => {
		const setup = `function makeRows() {
	const rows = ['a', 'b'];
	return Object.assign(rows, {
		map(render: (value: string) => unknown) {
			const first = render(rows[0]) as { $$typeof?: symbol };
			return first.$$typeof === Symbol.for('react.transitional.element')
				? [first]
				: [render(rows[1]), first];
		},
	});
}`;
		const map = `makeRows().map(row => {
		const label = row.toUpperCase();
		switch (row) {
			case 'a': return <b key={row}>{label}</b>;
			default: return (<i key={row}>{label}</i>);
		}
	})`;
		const root = project({
			'package.json': '{"type":"module"}',
			'Native.tsx': `${setup}
export function List() { return <main>{${map}}</main>; }`,
			'Braced.tsx': `${setup}
export function List() { return <main>{${map.replace("case 'a': return <b key={row}>{label}</b>;", "case 'a': { const bold = label; return <b key={row}>{bold}</b>; }").replace('default: return (<i key={row}>{label}</i>);', 'default: { return (<i key={row}>{label}</i>); }')}}</main>; }`,
			'Unreachable.tsx': `${setup}
export function List() { return <main>{makeRows().map(row => {
	switch (row) {
		case 'a': { return row; return <b>{row}</b>; }
		default: { break; return <i>{row}</i>; }
	}
})}</main>; }`,
			'Island.tsx': `import { ReactCompat } from 'octane/react';
${setup}
export function List() { return <ReactCompat><main>{${map}}</main></ReactCompat>; }`,
			'Literal.tsx': `export function List() { return <main>{${map.replace('makeRows()', "['a', 'b']")}}</main>; }`,
			'ConstantSwitch.tsx': `${setup}
export function List() { return <main>{${map.replace('switch (row)', "switch ('text')").replace('default: return (<i key={row}>{label}</i>);', "default: return 'text';")}}</main>; }`,
			'Callbacks.tsx': `${setup}
export function List() { return <main>{makeRows().map(row => {
	switch (row) {
		case 'a': { return () => <b>{row}</b>; }
		default: return undefined;
	}
})}</main>; }`,
			'Values.tsx': `${setup}
export function List() { return <main>{makeRows().map(row => {
	switch (row) {
		case 'a': return row;
		default: return '';
	}
})}</main>; }`,
		});
		const { files } = await runCodemod([root], { root, write: false, verify: false });
		expect(files.map((file) => file.file).sort()).toEqual([
			'Braced.tsx',
			'Callbacks.tsx',
			'ConstantSwitch.tsx',
			'Island.tsx',
			'Literal.tsx',
			'Native.tsx',
			'Unreachable.tsx',
			'Values.tsx',
		]);
		for (const file of files) {
			const notes = file.notes.filter((note) => note.rule === 'template-for');
			if (file.file === 'Native.tsx' || file.file === 'Braced.tsx') {
				expect(notes).toEqual([
					expect.objectContaining({
						severity: 'error',
						message: expect.stringContaining('inspect the React elements'),
					}),
				]);
				expect(file.code).toContain('makeRows().map(');
			} else {
				expect(notes).toEqual([]);
			}
		}
	});

	it.each([
		{ name: 'without a target' },
		{ name: 'without a target in a mixed module', mixed: true },
		{ name: 'with ES2022 in a mixed module', target: 'es2022', mixed: true },
		{ name: 'through a parent symlink', target: 'es2022', linked: true },
		{ name: 'with unresolved React types', mixed: true, lib: ['es5'], block: true },
		{
			name: 'with missing React declarations',
			target: 'es2022',
			mixed: true,
			missing: true,
			block: true,
		},
		{ name: 'with an unrelated relative call', target: 'es2022', extra: 'unrelated', block: true },
		{ name: 'with a second registration', target: 'es2022', extra: 'second', block: true },
	])(
		'keeps a retained React registry boundary explicit $name',
		async ({ target, mixed, lib, missing, extra, block, linked }) => {
			const registration = `import { createElement } from 'react';
import { register } from './legacy';
${extra === 'unrelated' ? "import { helper } from './helper';" : ''}
export const tab = register('notes', { getIcon: () => createElement('b', { className: 'icon' }, 'notes') });
${mixed ? 'export function NativeCandidate() { return <strong>Native slot</strong>; }' : ''}
${extra === 'unrelated' ? 'export const other = helper();' : extra === 'second' ? "export const other = register('other', { getIcon: () => createElement('i', null) });" : ''}`;
			const physicalRoot = project({
				'package.json': '{"type":"module"}',
				'tsconfig.json': JSON.stringify({
					compilerOptions: {
						strict: true,
						jsx: 'react-jsx',
						module: 'esnext',
						moduleResolution: 'bundler',
						...(target ? { target } : {}),
						...(lib ? { lib, types: [] } : {}),
					},
				}),
				'legacy.tsx': `/** @jsxImportSource react */
import type { ReactNode } from 'react';
const registrations = new Map<string, { getIcon(): ReactNode }>();
export function register(name: string, entry: { getIcon(): ReactNode }) { registrations.set(name, entry); return entry; }
export function View() { return <nav>{registrations.get('notes')!.getIcon()}</nav>; }`,
				'register.tsx': registration,
				'helper.ts': 'export function helper() { return 1; }',
			});
			let root = physicalRoot;
			if (linked) {
				root = path.join(project({}), 'app');
				fs.symlinkSync(physicalRoot, root, 'dir');
			}
			const modules = path.join(root, 'node_modules');
			fs.mkdirSync(path.join(modules, '@types'), { recursive: true });
			for (const name of ['react', 'react-dom']) {
				fs.symlinkSync(
					fs.realpathSync(path.join(import.meta.dirname, '../node_modules', name)),
					path.join(modules, name),
					'dir',
				);
				if (!missing)
					fs.symlinkSync(
						path.join(REPO, 'packages/octane/node_modules/@types', name),
						path.join(modules, '@types', name),
						'dir',
					);
			}
			const input = path.join(root, 'register.tsx');
			const options = { root, strong: true, verify: true };
			const preview = await runCodemod([input], { ...options, write: false });
			const converted = preview.files.find(({ file }) => file === 'register.tsx');
			if (!block) {
				expect(converted.code).toContain("from 'react'");
				if (mixed) expect(converted.code).toContain('NativeCandidate() @{');
				expect(converted.notes).toEqual([]);
			} else {
				expect(converted.notes).toContainEqual(
					expect.objectContaining({ rule: 'retained-registry-boundary', severity: 'error' }),
				);
				const result = await runCodemod([input], options);
				expect(result.files).toEqual([
					expect.objectContaining({
						file: 'register.tsx',
						changed: false,
						notes: [expect.objectContaining({ rule: 'retained-registry-boundary' })],
					}),
				]);
				expect(fs.readFileSync(input, 'utf8')).toBe(registration);
			}
		},
	);

	it.each([
		['a single TS registration', 'ts', '', ''],
		['a single TSX registration', 'tsx', '', ''],
		['a TS registration with a block return', 'ts', '', '', true],
		['a TSX registration with a block return', 'tsx', '', '', true],
		[
			'unrelated primitive exports',
			'ts',
			"export const label = 'Registry';\n",
			'\nexport const version = 1;',
		],
		[
			'wrapped and signed primitive exports',
			'ts',
			"export const label = ('Registry' as const);\nexport const status = ('ready' satisfies string);\n",
			'\nexport const version = -(1 as const);\nexport const revision = -2n;\nexport const empty = null!;',
		],
	])(
		'keeps a typed callback factory for a retained React registry with %s',
		async (_case, extension, before, after, block = false) => {
			const name = `register.${extension}`;
			const output = extension === 'tsx' ? 'register.tsrx' : name;
			const icon = "createIcon('b', { className: 'icon' }, 'Notes')";
			const factory = block ? `{ return (${icon}); }` : icon;
			const registration = `import { createElement as createIcon } from 'react';
import { register } from './registry';
${before}export const tab = register('notes', { getIcon: () => ${factory} });${after}`;
			const registry = `/** @jsxImportSource react */
import React, { type ReactNode } from 'react';
type Entry = { getIcon(): ReactNode };
const registrations = new Map<string, Entry>();
export function register(name: string, entry: Entry) {
	registrations.set(name, entry);
	return entry;
}
export function Registry() {
	return <nav>{registrations.get('notes')!.getIcon()}</nav>;
}
export const getIcon = () => registrations.get('notes')!.getIcon();`;
			const root = project({
				'package.json': '{"type":"module"}',
				'tsconfig.json':
					'{"compilerOptions":{"target":"es2022","module":"esnext","moduleResolution":"bundler","jsx":"react-jsx","strict":true}}',
				[name]: registration,
				'registry.tsx': registry,
				'entry.tsx': `import './${name}';
export { Registry, getIcon } from './registry';`,
				'Reader.tsx':
					"import { tab } from './register'; export function Reader() { return <aside>{tab.getIcon()}</aside>; }",
			});
			const modules = path.join(root, 'node_modules');
			fs.mkdirSync(path.join(modules, '@types'), { recursive: true });
			for (const name of ['react', 'react-dom']) {
				fs.symlinkSync(
					fs.realpathSync(path.join(import.meta.dirname, '../node_modules', name)),
					path.join(modules, name),
					'dir',
				);
				fs.symlinkSync(
					path.join(REPO, 'packages/octane/node_modules/@types', name),
					path.join(modules, '@types', name),
					'dir',
				);
			}
			const input = path.join(root, name);
			const options = { root, strong: true, verify: true };
			const preview = await runCodemod([input], { ...options, write: false });
			const converted = preview.files.find(({ file }) => file === name);
			expect(converted).toMatchObject({
				output,
				changed: extension === 'tsx',
				code: extension === 'tsx' ? expect.stringContaining(registration) : registration,
				notes: [],
				diagnostics: [],
			});

			const batch = await runCodemod([input, path.join(root, 'Reader.tsx')], {
				...options,
				write: false,
			});
			expect(batch.files.find(({ file }) => file === name).code).toContain("from 'octane'");
			const unchecked = await runCodemod([input], {
				...options,
				write: false,
				projectTypes: false,
			});
			expect(unchecked.files[0].code).toContain("from 'octane'");

			fs.writeFileSync(input, registration + "\nexport const other = createIcon('i', null);");
			const extraFactory = await runCodemod([input], { ...options, write: false });
			expect(extraFactory.files[0].notes).toContainEqual(
				expect.objectContaining({ rule: 'retained-registry-boundary', severity: 'error' }),
			);

			const mixed =
				registration.replaceAll('createIcon', 'createElement') +
				`
import * as React from 'react';
export const other = React.createElement('i', null);`;
			fs.writeFileSync(input, mixed);
			const mixedPreview = await runCodemod([input], { ...options, write: false });
			expect(mixedPreview.files[0].notes).toContainEqual(
				expect.objectContaining({ rule: 'retained-registry-boundary', severity: 'error' }),
			);
			fs.writeFileSync(input, registration);

			fs.writeFileSync(
				path.join(root, 'registry.tsx'),
				registry.replace(
					'export function register(name: string, entry: Entry) {',
					`export function register(name: string, entry: Entry): Entry;
export function register(name: string, entry: unknown): unknown;
export function register(name: string, entry: any) {`,
				),
			);
			const overloaded = await runCodemod([input], { ...options, write: false });
			expect(overloaded.files[0].code).toContain("from 'octane'");

			fs.writeFileSync(path.join(root, 'registry.tsx'), registry);
			await runCodemod([input], { ...options, write: true });
			expect(fs.readFileSync(path.join(root, output), 'utf8')).toBe(converted.code);
			expect(fs.existsSync(input)).toBe(input.endsWith('.ts'));
			expect(fs.readFileSync(path.join(root, 'entry.tsx'), 'utf8')).toContain(
				`import './${output}';`,
			);
			const { Registry, getIcon } = await bundleRuntime(root, 'server', "export * from './entry';");
			expect(isValidElement(getIcon())).toBe(true);
			expect(renderReact(reactElement(Registry))).toBe('<nav><b class="icon">Notes</b></nav>');
		},
	);

	it('warns on waiting for a migrated render stream before reading the body', async () => {
		const imports = [
			"import { renderToReadableStream as render } from 'react-dom/server';",
			"const { renderToReadableStream: render } = await import('react-dom/server.browser');",
		];
		const sources = Object.fromEntries(
			imports.map((entry, index) => [
				`Stream${index}.tsx`,
				`${index === 0 ? entry : ''}
export async function clipboard() {
	${index === 1 ? entry : ''}
	const stream = await render(<main />);
	await stream.allReady;
	const sink = { html: '' };
	sink.html = await new Response(stream).text();
	return sink.html;
}`,
			]),
		);
		const source = sources['Stream0.tsx'];
		const config = { jsx: 'react-jsx', moduleResolution: 'bundler' };
		const root = project({
			'package.json': '{"type":"module"}',
			'tsconfig.json': JSON.stringify({ compilerOptions: config }),
			...sources,
			'Concurrent.tsx': source
				.replace('await stream.allReady;', '')
				.replace(
					'await new Response(stream).text()',
					'(await Promise.all([new Response(stream).text(), stream.allReady]))[0]',
				),
			'Early.tsx': source.replace(
				'await stream.allReady;',
				'start(); await stream.allReady; function start() { void stream.getReader(); }',
			),
			'ShadowedRenderer.tsx': source.replace('clipboard()', 'clipboard(render)'),
			'ShadowedResponse.tsx': source.replace('clipboard()', 'clipboard(Response)'),
		});
		fs.mkdirSync(path.join(root, 'node_modules'));
		const require = createRequire(import.meta.url);
		for (const name of ['react-dom', 'react', '@types/react-dom']) {
			const target = path.join(root, 'node_modules', name);
			fs.mkdirSync(path.dirname(target), { recursive: true });
			fs.symlinkSync(path.dirname(require.resolve(name + '/package.json')), target, 'dir');
		}
		fs.symlinkSync(
			path.join(REPO, 'packages/octane'),
			path.join(root, 'node_modules/octane'),
			'dir',
		);
		const { files } = await runCodemod(
			['Stream0', 'Stream1', 'Concurrent', 'Early', 'ShadowedRenderer', 'ShadowedResponse'].map(
				(name) => path.join(root, name + '.tsx'),
			),
			{ root, write: false, strong: true, verify: false },
		);
		for (const file of files) {
			const notes = file.notes.filter((finding) => finding.rule === 'server-render');
			if (!file.file.startsWith('Stream')) {
				expect(notes).toEqual([]);
				continue;
			}
			expect(notes).toEqual([
				expect.objectContaining({
					severity: 'warning',
					line: 5,
					message: expect.stringMatching(/before awaiting allReady/),
				}),
			]);
			expect(file.code).toContain('octane/server');
			expect(file.code).toContain('await stream.allReady');
		}

		fs.writeFileSync(path.join(root, 'custom.ts'), 'export const renderToReadableStream = null;');
		for (const entry of ['react-dom/server', 'octane/server']) {
			fs.writeFileSync(
				path.join(root, 'tsconfig.json'),
				JSON.stringify({ compilerOptions: { ...config, paths: { [entry]: ['./custom.ts'] } } }),
			);
			const redirected = await runCodemod([path.join(root, 'Stream0.tsx')], {
				root,
				write: false,
				strong: true,
				verify: false,
			});
			expect(redirected.files[0].notes).toEqual([]);
		}
	});

	const reactLeaf =
		"import {useState} from 'react'; export default function Leaf(){const [n]=useState(1);return <button>{n}</button>}";
	const boundaryImports =
		"import {ReactCompat as Island} from 'octane/react'; import Leaf from './Leaf';";
	const islandOwner =
		boundaryImports + 'export function Owner(){return <Island component={Leaf}/>}';

	it.each([
		[
			'selected island and mixed caller',
			'Owner.tsx',
			islandOwner,
			['Owner.tsx', 'Native.tsx', 'Leaf.tsx'],
		],
		['unselected issuer', 'Owner.tsx', islandOwner, ['Leaf.tsx']],
		[
			'module component alias',
			'Owner.tsx',
			boundaryImports +
				'const Selected = Leaf; export function Owner(){return <Island component={Selected}/>}',
			['Leaf.tsx'],
		],
		[
			'later component alias chain',
			'Owner.tsx',
			boundaryImports +
				'export function Owner(){return <Island component={Selected}/>} const View = Leaf; const Selected = View;',
			['Leaf.tsx'],
		],
		[
			'local component alias',
			'Owner.tsx',
			boundaryImports +
				'export function Owner(){const Selected = Leaf; return <Island><Selected/></Island>}',
			['Leaf.tsx'],
		],
		[
			'component alias in a native issuer',
			'Owner.tsrx',
			boundaryImports +
				'const Selected = Leaf; export function Owner()@{<Island component={Selected}/>}',
			['Leaf.tsx'],
		],
		...[
			['short-circuit child', '<Island>{shown && <Leaf/>}</Island>'],
			['short-circuit component', '<Island component={shown && Leaf}/>'],
			['first OR component', '<Island component={Leaf || other}/>'],
			['fallback OR component', '<Island component={other || Leaf}/>'],
			['first nullish component', '<Island component={Leaf ?? other}/>'],
			['fallback nullish component', '<Island component={other ?? Leaf}/>'],
		].map(([name, jsx]) => [
			name,
			'Owner.tsx',
			boundaryImports + `export function Owner({shown,other}){return ${jsx}}`,
			['Leaf.tsx'],
		]),
		[
			'explicit undefined component',
			'Owner.tsx',
			boundaryImports + 'export const Owner=()=> <Island component={undefined}><Leaf/></Island>',
			['Leaf.tsx'],
		],
		[
			'escaped module',
			'Owner.tsx',
			islandOwner.replace('octane/react', String.raw`octane/react`),
			['Leaf.tsx'],
		],
		[
			'native issuer and conditional children',
			'Owner.tsrx',
			boundaryImports +
				'export function Owner({shown})@{<Island>{shown ? <Leaf/> : <Leaf/>}</Island>}',
			['Leaf.tsx'],
		],
		[
			'namespace and conditional component prop',
			'Owner.tsx',
			"import * as Bridge from 'octane/react/server'; import * as Views from './Leaf'; export function Owner({shown}){return <Bridge.ReactCompatInline component={shown ? Views.default : Views.default}/>}",
			['Leaf.tsx'],
		],
	])('keeps React island sources on disk for a %s', async (_, issuer, source, selected) => {
		const sources = {
			[issuer]: source,
			'Leaf.tsx': reactLeaf,
			'Native.tsx': "import Leaf from './Leaf'; export function Native(){return <Leaf/>}",
			'index.html': '<script type="module" src="./Leaf.tsx"></script>',
		};
		const root = project(sources);
		for (const write of [false, true]) {
			const result = await runCodemod(
				selected.map((f) => path.join(root, f)),
				{ root, write },
			);
			if (!write) expect(result.files.map((f) => f.file)).toEqual(expect.arrayContaining(selected));
			expect(result.files.flatMap((f) => f.notes)).toContainEqual(
				expect.objectContaining({
					rule: 'react-compat',
					severity: 'error',
					message: expect.stringContaining('Leaf.tsx'),
				}),
			);
			for (const [f, original] of Object.entries(sources))
				expect(fs.readFileSync(path.join(root, f), 'utf8')).toBe(original);
			expect(fs.existsSync(path.join(root, 'Leaf.tsrx'))).toBe(false);
		}
	});

	it('migrates an import shadowed by the component passed to a React island', async () => {
		const root = project({
			'Owner.tsx':
				boundaryImports +
				'const Selected = Leaf; export function Owner(){const Selected = () => null; return <Island component={Selected}/>}',
			'Leaf.tsx': reactLeaf,
		});
		const leaf = path.join(root, 'Leaf.tsx');
		const result = await runCodemod([leaf], { root, write: true });
		expect(result.files.flatMap((file) => file.notes)).not.toContainEqual(
			expect.objectContaining({ rule: 'react-compat', severity: 'error' }),
		);
		expect(fs.existsSync(path.join(root, 'Leaf.tsrx'))).toBe(true);
	});

	describe('React-hosted Octane SSR', () => {
		const leaf = `/** @jsxImportSource octane */
			import { ReactCompat as Reverse } from 'octane/react';
			import { Child } from './Child.js';
			export function Leaf() { return <Reverse component={Child} />; }
			export const Native = () => <b>native</b>;`;
		const server = "import { OctaneCompat as Host } from 'octane/react/server';";
		const child = "import { Leaf } from './Leaf.tsx';";
		const owner = 'export function App() { return <Host component={Leaf} />; }';
		const app = (/** @type {string} */ host, source = leaf, paths = {}) => {
			const files = {
				'package.json': '{"name":"app","type":"module"}',
				'tsconfig.json': JSON.stringify({
					compilerOptions: {
						jsx: 'react-jsx',
						module: 'ESNext',
						moduleResolution: 'Bundler',
						paths,
					},
				}),
				'App.server.tsx': host,
				'Leaf.tsx': source,
				'Child.js':
					"import {createElement} from 'react'; export const Child = () => createElement('b', null, 'React child');",
				'Other.ts': 'export function OctaneCompat() { return null; }',
				'index.html': '<script type="module" src="./Leaf.tsx"></script>',
			};
			const root = project(files);
			const modules = path.join(root, 'node_modules');
			fs.mkdirSync(modules);
			for (const name of ['octane', 'react', 'react-dom'])
				fs.symlinkSync(
					fs.realpathSync(path.join(import.meta.dirname, '../node_modules', name)),
					path.join(modules, name),
					'dir',
				);
			return { root, files, selected: [path.join(root, 'Leaf.tsx')] };
		};
		const error = expect.objectContaining({
			rule: 'react-compat',
			severity: 'error',
			message: expect.stringContaining('React SSR cannot render Leaf.tsrx inside OctaneCompat'),
		});

		const native =
			'/** @jsxImportSource octane */\nexport function Leaf() { return <b>native</b>; }';
		it.each([
			['named', server, owner],
			['inline', server.replace('OctaneCompat', 'OctaneCompatInline'), owner],
			['client', server.replace('/server', ''), owner],
			[
				'client inline',
				server.replace('/server', '').replace('OctaneCompat', 'OctaneCompatInline'),
				owner,
			],
			[
				'client namespace',
				"import * as Bridge from 'octane/react';",
				owner.replace('<Host', '<Bridge.OctaneCompat'),
			],
			[
				'styled inline',
				server.replace('OctaneCompat', 'OctaneCompatInline'),
				owner.replace(
					' />',
					' hostClassName="status" hostStyle={{ display: \'inline\' }} hostRole="img" hostAriaLabel="Status" />',
				),
			],
			[
				'namespace',
				"import * as Bridge from 'octane/react/server';",
				owner.replace('<Host', '<Bridge.OctaneCompat'),
			],
			['explicit React JSX', '/** @jsxImportSource react */ ' + server, owner],
			['escaped import', server.replace('/server', '/\\u0073erver'), owner],
			['underscore alias', server.replace('as Host', 'as _Host'), owner.replace('<Host', '<_Host')],
			['asserted direct', server, owner.replace(' />;', ' /> as any;')],
			['satisfies direct', server, owner.replace(' />;', ' /> satisfies any;')],
			[
				'setup before a direct host',
				server,
				'export function App() { const props = {}; return <Host component={Leaf} props={props} />; }',
			],
			[
				'fallback before a host in an intrinsic',
				server,
				'export function App({ show }: { show: boolean }) { if (!show) return <i />; return <div><Host component={Leaf} /></div>; }',
			],
			[
				'a host in an intrinsic fragment',
				server,
				'export const App = () => <div><><i /><Host component={Leaf} /></></div>;',
			],
			[
				'a host in a root fragment',
				server,
				'export const App = () => <><i /><Host component={Leaf} /></>;',
			],
			[
				'an asserted host after setup',
				server,
				'export function App() { const props = {}; return <Host component={Leaf} props={props} /> as any; }',
			],
			[
				'a root fragment with a satisfies assertion after setup',
				server,
				'export function App() { const props = {}; return <><i /><Host component={Leaf} props={props} /></> satisfies any; }',
			],
			[
				'a host returned by a default export',
				server,
				'const App = () => <div><Host component={Leaf} /></div>; export default App;',
			],
			[
				'a host returned by a named JSX factory',
				server,
				'export function factory() { return <div><Host component={Leaf} /></div>; }',
			],
		])('keeps a selected authored %s host in React', async (_, hostImport, component) => {
			const { root, files, selected } = app(`${hostImport}\n${child}\n${component}`, native);
			selected.push(path.join(root, 'App.server.tsx'));
			const ownership = expect.objectContaining({
				rule: 'react-compat',
				severity: 'error',
				line: 3,
				message: expect.stringContaining('Keep the authored OctaneCompat host in React'),
			});
			for (const write of [false, true]) {
				const result = await runCodemod(selected, { root, strong: true, write });
				expect(result.files.find((f) => f.file === 'App.server.tsx')?.notes).toContainEqual(
					ownership,
				);
				for (const [file, text] of Object.entries(files))
					expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(text);
				for (const file of ['Leaf.tsrx', 'App.server.tsrx'])
					expect(fs.existsSync(path.join(root, file))).toBe(false);
			}
		});

		it.each([
			['retained authored host', `${server}\n${child}\n${owner}`, {}, false],
			[
				'retained authored client host',
				`${server.replace('/server', '')}\n${child}\n${owner}`,
				{},
				false,
			],
			[
				'local alias using the client specifier',
				`${server.replace('/server', '')}\n${child}\n${owner}`,
				{ 'octane/react': ['./Other.ts'] },
				true,
			],
			[
				'intrinsic with a lowercase import alias',
				`${server.replace('as Host', 'as host')}\n${child}\n${owner.replace('<Host', '<host')}`,
				{},
				true,
			],
			[
				'local alias using the server specifier',
				`${server}\n${child}\n${owner}`,
				{ 'octane/react/server': ['./Other.ts'] },
				true,
			],
			[
				'shadowed host inside returned JSX',
				`${server}
${child}
export function App() { const Host = () => <i />; return <div><Host /></div>; }`,
				{},
				true,
			],
			[
				'host captured by a callback',
				`${server}
${child}
declare function register(render: () => unknown): void; export function App() { register(() => <Host component={Leaf} />); return <i />; }`,
				{},
				true,
			],
			[
				'host in a dead leading branch',
				`${server}
${child}
export function App() { if (false) { return <div><Host component={Leaf} /></div>; } return <i />; }`,
				{},
				true,
			],
			[
				'host after an unconditional fallback',
				`${server}
${child}
export function App() { if (true) return <i />; return <div><Host component={Leaf} /></div>; }`,
				{},
				true,
			],
			[
				'host after a constant named fallback',
				`${server}
${child}
export function App() { const loaded = false; if (!loaded) return <i />; return <div><Host component={Leaf} /></div>; }`,
				{},
				true,
			],
			[
				'host in a dead ternary branch',
				`${server}
${child}
export function App() { return <div>{false ? <Host component={Leaf} /> : <i />}</div>; }`,
				{},
				true,
			],
			[
				'host handed to an unknown React slot',
				`${server}
${child}
declare function Owner(props: { render: unknown }): any; export function App() { return <Owner render={<Host component={Leaf} />} />; }`,
				{},
				true,
			],
			[
				'native ReactCompat',
				`/** @jsxImportSource octane */
				import { ReactCompat } from 'octane/react/server';
				import { Child } from './Child.js';
				export function App() { return <ReactCompat component={Child} />; }`,
				{},
				true,
			],
		])('preserves existing migration behavior for a %s', async (_, source, paths, selectHost) => {
			const { root, selected } = app(source, native, paths);
			if (selectHost) selected.push(path.join(root, 'App.server.tsx'));
			const result = await runCodemod(selected, { root, strong: true, write: true });
			expect(result.files.flatMap((f) => f.notes)).not.toContainEqual(
				expect.objectContaining({
					rule: 'react-compat',
					message: expect.stringContaining('Keep the authored OctaneCompat host in React'),
				}),
			);
			expect(fs.existsSync(path.join(root, 'Leaf.tsrx'))).toBe(true);
			expect(fs.existsSync(path.join(root, 'App.server.tsrx'))).toBe(selectHost);
			if (!selectHost)
				expect(fs.readFileSync(path.join(root, 'App.server.tsx'), 'utf8')).toBe(
					source.replace('./Leaf.tsx', './Leaf.tsrx'),
				);
		});

		it.each([
			['component', `${server}\n${child}\n${owner}`, leaf],
			[
				'inline element child',
				`${server.replace('OctaneCompat', 'OctaneCompatInline')}\n${child}\nexport function App() { return <Host><Leaf /></Host>; }`,
				leaf,
			],
			[
				'explicit automatic JSX',
				`/** @jsxRuntime automatic */\n${server}\n${child}\n${owner}`,
				leaf,
			],
			[
				'default arrow host',
				`${server}\n${child}\nexport default () => <Host component={Leaf} />;`,
				leaf,
			],
			[
				'default local leaf',
				`${server}\nimport Leaf from './Leaf.tsx';\n${owner}`,
				leaf.replace('export function Leaf', 'function Leaf') + '\nexport default (Leaf);',
			],
			[
				'default arrow leaf',
				`${server}\nimport Leaf from './Leaf.tsx';\n${owner}`,
				leaf.replace(
					'export function Leaf() { return <Reverse component={Child} />; }',
					'export default () => <Reverse component={Child} />;',
				),
			],
			[
				'paired component',
				`${server}\n${child}\n${owner.replace(' />', '>\n{/* comment */}\n</Host>')}`,
				leaf,
			],
			[
				'paired element child',
				`${server}\n${child}\nexport function App() { return <Host>\n{/* comment */}\n<Leaf></Leaf>\n</Host>; }`,
				leaf,
			],
			[
				'component with props',
				`${server}\n${child}\nexport const App = () => <Host component={Leaf} props={{ label: 'name' }} />;`,
				leaf,
			],
			[
				'styled inline element child',
				`${server.replace('OctaneCompat', 'OctaneCompatInline')}\n${child}\nexport const App = () => <Host hostClassName="status" hostStyle={{ display: 'inline' }} hostRole="img" hostAriaLabel="Status"><Leaf /></Host>;`,
				leaf,
			],
			[
				'child with default leaf',
				`/** @jsxImportSource react */\n${server}\nimport Leaf from './Leaf.tsx';\nexport default function App() { return <Host>\n<Leaf label="name" />\n</Host>; }`,
				leaf
					.replace('export function Leaf', 'export default function Leaf')
					.replace('ReactCompat as Reverse', 'ReactCompatInline as Reverse'),
			],
			[
				'const leaf',
				`${server}\n${child}\n${owner}`,
				leaf.replace(
					'export function Leaf() { return <Reverse component={Child} />; }',
					'export const Leaf = () => <Reverse><Child /></Reverse>;',
				),
			],
		])('reports a direct %s edge before writing', async (_, issuer, source) => {
			const { root, files, selected } = app(issuer, source);
			const preview = await runCodemod(selected, { root, strong: true, write: false });
			const migrated = preview.files.find((f) => f.file === 'Leaf.tsx');
			const host = preview.files.find((f) => f.file === 'App.server.tsx');
			expect(migrated?.strong).toBe(true);
			expect(migrated?.notes).toContainEqual(error);
			expect(host?.notes).toContainEqual(error);
			expect(host?.code).toContain("'./Leaf.tsrx'");
			const refused = await runCodemod(selected, { root, strong: true });
			expect(refused.files).toEqual([
				expect.objectContaining({ file: 'App.server.tsx', changed: false, notes: [error] }),
			]);
			for (const [file, text] of Object.entries(files))
				expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(text);
			expect(fs.existsSync(path.join(root, 'Leaf.tsrx'))).toBe(false);
		});

		it.each([
			['explicit classic JSX', `/** @jsxRuntime classic */\n${server}`, child, owner],
			[
				'mutable host export',
				server,
				child,
				'export let App = () => <Host component={Leaf} />; App = () => <b>standalone</b>;',
			],
			['reassigned host function', server, child, owner + ' App = () => <b>standalone</b>;'],
			['direct eval rewriting the host', server, child, owner + ' eval("App = () => null");'],
			['client host', server.replace('/server', ''), child, owner],
			['standalone native consumer', '', child, 'export function App() { return <Leaf />; }'],
			['shadowed server host', server, child, owner.replace('App()', 'App({ Host })')],
			[
				'overridden host prop',
				server,
				child,
				owner.replace('component={Leaf}', 'component={Leaf} {...{ component: null }}'),
			],
			[
				'duplicate component prop',
				server,
				child,
				owner.replace('component={Leaf}', 'component={Leaf} component={null}'),
			],
			[
				'duplicate host style prop',
				server,
				child,
				owner.replace(' />', " hostStyle={{}} hostStyle={{ display: 'inline' }} />"),
			],
			[
				'dynamic native selection',
				server,
				child,
				owner.replace('component={Leaf}', 'component={flag ? Leaf : null}'),
			],
			[
				'visible child whitespace',
				server,
				child,
				owner.replace('<Host component={Leaf} />', '<Host> <Leaf /> </Host>'),
			],
			['native JSX pragma', '/** @jsxImportSource octane */\n' + server, child, owner],
			['different local export', server, child.replace('{ Leaf }', '{ Native as Leaf }'), owner],
			['mapped JSX runtime', server, child, owner, { 'react/jsx-runtime': ['./Other.ts'] }],
			['mapped server import', server, child, owner, { 'octane/react/server': ['./Other.ts'] }],
		])(
			'leaves a %s outside the direct SSR diagnostic',
			async (_, hostImport, leafImport, component, paths) => {
				const { root, selected } = app(`${hostImport}\n${leafImport}\n${component}`, leaf, paths);
				const result = await runCodemod(selected, { root, strong: true, write: false });
				for (const file of result.files) expect(file.notes).not.toContainEqual(error);
			},
		);
	});

	it.each([
		['plain return', 'Leaf', '<Leaf />', '', true],
		['named and default export', 'Leaf', '<Leaf />', '', true],
		['named import', '{ Leaf }', '<Leaf />', '', true],
		['extensionless return', '{ Leaf as Child }', '<Child />', '', true, './Leaf'],
		['dotted stem', '{ Leaf }', '<Leaf />', '', true, './Leaf.light', {}, 'Leaf.light.tsx'],
		['directory index', '{ Leaf }', '<Leaf />', '', true, './Leaf', {}, 'Leaf/index.tsx'],
		[
			'directory index with a package entry',
			'{ Leaf }',
			'<Leaf />',
			'',
			false,
			'./Leaf',
			{ 'Leaf/package.json': '{"browser":"./Other.js"}' },
			'Leaf/index.tsx',
		],
		[
			'directory index with a JSON sibling',
			'{ Leaf }',
			'<Leaf />',
			'',
			false,
			'./Leaf',
			{ 'Leaf.json': '{}' },
			'Leaf/index.tsx',
		],
		[
			'directory index with an extensionless file',
			'{ Leaf }',
			'<Leaf />',
			'',
			false,
			'./Leaf',
			{ 'Leaf/index': 'export function Leaf() { return null; }' },
			'Leaf/index.tsx',
		],
		['extensionless shadowed binding', '{ Leaf }', '<Leaf />', '', false, './Leaf'],
		['extensionless path alias', '{ Leaf }', '<Leaf />', '', false, '@/Leaf'],
		['extensionless module suffixes', '{ Leaf }', '<Leaf />', '', false, './Leaf'],
		[
			'extensionless JavaScript sibling',
			'{ Leaf }',
			'<Leaf />',
			'',
			false,
			'./Leaf',
			{ 'Leaf.js': 'export function Leaf() { return null; }' },
		],
		[
			'extensionless directory fallback',
			'{ Leaf }',
			'<Leaf />',
			'',
			false,
			'./Leaf',
			{ 'Leaf/index.tsx': 'export function Leaf() { return null; }' },
		],
		['React JSX pragma', 'Leaf', '<Leaf />', '/** @jsxImportSource react */', true],
		['native JSX', 'Leaf', '<Leaf />', '/** @jsxImportSource octane */', false],
		['mapped JSX runtime', 'Leaf', '<Leaf />', '', false],
		['lowercase tag', 'leaf', '<leaf />', '', false],
		['type-only import', 'type Leaf', '<Leaf />', '', false],
		['shadowed binding', 'Leaf', '<Leaf />', '', false],
		['explicit bridge', 'Leaf', '<OctaneCompat component={Leaf} />', '', false],
	])(
		'advises on a retained JSX issuer (%s)',
		async (
			shape,
			binding,
			output,
			pragma,
			warns,
			specifier = './Leaf.tsx',
			siblings = {},
			leaf = 'Leaf.tsx',
		) => {
			const root = project({
				'tsconfig.json': JSON.stringify({
					compilerOptions: {
						jsx: 'react-jsx',
						moduleResolution: 'Bundler',
						...(shape === 'mapped JSX runtime'
							? { paths: { 'react/jsx-runtime': ['./other.ts'] } }
							: {}),
						...(shape === 'extensionless path alias' ? { paths: { '@/*': ['./*'] } } : {}),
						...(shape === 'extensionless module suffixes'
							? { moduleSuffixes: ['.native', ''] }
							: {}),
					},
				}),
				'other.ts': 'export const jsx = () => null;',
				[leaf]:
					'export function Leaf() { return <button>Original</button>; }\nexport default Leaf;',
				'Owner.tsx': `${pragma}
import { OctaneCompat } from 'octane/react';
import ${binding} from '${specifier}';
export function Owner(${shape.endsWith('shadowed binding') ? '{ Leaf }' : ''}) { return ${output}; }
${shape === 'named and default export' ? 'export default Owner;' : ''}`,
				...siblings,
			});
			fs.symlinkSync(
				path.join(REPO, 'packages/codemod/node_modules'),
				path.join(root, 'node_modules'),
				'dir',
			);
			const selected = [path.join(root, leaf)];
			const preview = await runCodemod(selected, {
				root,
				strong: true,
				verify: true,
				write: false,
			});
			const affected = preview.files.flatMap((file) =>
				file.notes
					.filter(
						(note) => note.severity === 'warning' && note.message.includes('retained React JSX'),
					)
					.map(() => file.file),
			);
			expect(affected).toEqual(warns ? [leaf, 'Owner.tsx'] : []);
			if (shape.startsWith('extensionless') || leaf !== 'Leaf.tsx')
				expect(preview.files.find((file) => file.file === 'Owner.tsx')?.code).toContain(
					shape === 'extensionless path alias'
						? "'@/Leaf.tsrx'"
						: `'./${leaf.replace(/\.tsx$/, '.tsrx')}'`,
				);
			if (shape === 'plain return' || shape === 'extensionless return') {
				const result = await runCodemod(selected, { root, strong: true, verify: true });
				expect(result.files.find((file) => file.file === 'Owner.tsx')?.notes).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							severity: 'warning',
							message: expect.stringContaining('retained React JSX'),
						}),
					]),
				);
				expect(fs.readFileSync(path.join(root, 'Owner.tsx'), 'utf8')).toContain('./Leaf.tsrx');
				expect(fs.existsSync(path.join(root, 'Leaf.tsrx'))).toBe(true);
			}
		},
	);

	it.each([
		['direct JavaScript spelling', './Leaf.js', {}, true],
		[
			'named re-export',
			'./Route.ts',
			{ 'Route.ts': "export { Leaf as Widget } from './Leaf';" },
			true,
		],
		[
			're-export through JavaScript spelling',
			'./Route',
			{ 'Route.ts': "export { Leaf as Widget } from './Leaf.js';" },
			true,
		],
		[
			'JavaScript spelling of a named re-export',
			'./Route.js',
			{ 'Route.ts': "export { Leaf as Widget } from './Leaf';" },
			true,
		],
		[
			'a selected named re-export',
			'./Route',
			{ 'Route.ts': "export { Leaf as Widget } from './Leaf';" },
			true,
			true,
		],
		[
			'a physical JavaScript barrel',
			'./Route.js',
			{
				'Route.ts': "export { Leaf as Widget } from './Leaf';",
				'Route.js': 'export const Widget = () => null;',
			},
			false,
		],
		[
			'a selected type-only barrel',
			'./Route',
			{ 'Route.ts': "export type { Leaf as Widget } from './Leaf';" },
			false,
			true,
		],
		[
			'type-only re-export',
			'./Route',
			{ 'Route.ts': "export type { Leaf as Widget } from './Leaf';" },
			false,
		],
		[
			'a real JavaScript sibling',
			'./Leaf.js',
			{ 'Leaf.js': 'export const Leaf = () => null;' },
			false,
		],
		[
			'an unrelated export',
			'./Route',
			{
				'Route.ts': "export { Leaf as Other } from './Leaf'; export { Widget } from './Other';",
				'Other.tsx': 'export function Widget() { return <i />; }',
			},
			false,
		],
	])('reports retained JSX through %s', async (_shape, specifier, extra, warns, selectedBarrel) => {
		const name = specifier === './Leaf.js' ? 'Leaf as Widget' : 'Widget';
		const owner = `import { ${name} } from '${specifier}';\nexport function View() { return <Widget />; }`;
		const root = fs.realpathSync(
			project({
				'tsconfig.json': JSON.stringify({
					compilerOptions: { jsx: 'react-jsx', moduleResolution: 'bundler', module: 'ESNext' },
				}),
				'Leaf.tsx': 'export function Leaf() { return <b>ready</b>; }',
				'View.tsx': owner,
				'Native.tsx': '/** @jsxImportSource octane */\n' + owner,
				...extra,
			}),
		);
		fs.symlinkSync(
			path.join(REPO, 'packages/codemod/node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const selected = (selectedBarrel ? ['Leaf.tsx', 'Route.ts'] : ['Leaf.tsx']).map((file) =>
			path.join(root, file),
		);
		const options = { root, write: false, strong: true, verify: true };
		const preview = await runCodemod(selected, options);
		const affected = (report) =>
			report.files
				.filter((file) =>
					file.notes.some(
						(note) =>
							note.rule === 'react-compat' &&
							note.severity === 'warning' &&
							note.message.includes('retained React JSX'),
					),
				)
				.map((file) => file.file)
				.sort();
		expect(affected(preview)).toEqual(warns ? ['Leaf.tsx', 'View.tsx'] : []);
		if (warns && specifier !== './Leaf.js') {
			const view = preview.files.find((row) => row.file === 'View.tsx');
			expect(view).toMatchObject({ changed: false, code: owner });
			const written = await runCodemod(selected, { ...options, write: true });
			expect(affected(written)).toEqual(affected(preview));
			expect(fs.readFileSync(path.join(root, 'View.tsx'), 'utf8')).toBe(owner);
			expect(fs.readFileSync(path.join(root, 'Route.ts'), 'utf8')).toContain('./Leaf.tsrx');
		}
	});

	it.each([
		[
			'a state tuple and direct React JSX',
			'export function Leaf() { const [label] = useState("ready"); return <b>{label}</b>; }',
			false,
			true,
		],
		[
			'a literal and lazy React JSX',
			'export const Leaf = () => { const label = "ready"; return (<b>{label}</b>); };',
			true,
			true,
		],
		[
			'an early return',
			'export function Leaf({ skip }) { if (skip) return null; const label = "ready"; return <b>{label}</b>; }',
			false,
			false,
		],
		[
			'a type wrapper',
			'export function Leaf() { const label = "ready"; return <b>{label}</b> as React.ReactElement; }',
			false,
			false,
		],
		[
			'an ambient export',
			'export declare function Leaf() { const label = "ready"; return <b>{label}</b>; }',
			false,
			false,
		],
		[
			'an ambient setup declaration',
			'export function Leaf() { declare const label = "ready"; return <b>{label}</b>; }',
			false,
			false,
		],
		[
			'an explicit disposal declaration',
			'export function Leaf() { using value = resource(); return <b />; }',
			false,
			false,
		],
	])(
		'reports retained React JSX for a migrated leaf with %s',
		async (_shape, leaf, lazy, warns) => {
			const ingress = lazy
				? "import { lazy } from 'react'; const Leaf = lazy(() => import('./Leaf').then(m => ({ default: m.Leaf })));"
				: "import { Leaf } from './Leaf';";
			const root = project({
				'tsconfig.json': JSON.stringify({
					compilerOptions: { jsx: 'react-jsx', moduleResolution: 'Bundler' },
				}),
				'Leaf.tsx': "import { useState } from 'react';\n" + leaf,
				'Owner.tsx': ingress + '\nexport function Owner() { return <Leaf />; }',
			});
			fs.symlinkSync(
				path.join(REPO, 'packages/codemod/node_modules'),
				path.join(root, 'node_modules'),
				'dir',
			);
			const selected = [path.join(root, 'Leaf.tsx')];
			const options = { root, strong: true, write: false };
			const preview = await runCodemod(selected, options);
			const migrated = preview.files.find((file) => file.file === 'Leaf.tsx');
			const retained = preview.files.find((file) => file.file === 'Owner.tsx');
			const affected = preview.files.filter((file) =>
				file.notes.some(
					(note) =>
						note.rule === 'react-compat' &&
						note.severity === 'warning' &&
						note.message.includes('retained React JSX') &&
						note.message.includes(lazy ? 'through React.lazy' : 'directly'),
				),
			);
			expect(affected.map((file) => file.file)).toEqual(warns ? ['Leaf.tsx', 'Owner.tsx'] : []);
			expect(migrated?.output).toBe('Leaf.tsrx');
			expect(retained?.code).toContain("'./Leaf.tsrx'");
			if (warns) {
				const written = await runCodemod(selected, { ...options, write: true });
				expect(written.files.map(({ file, notes }) => ({ file, notes }))).toEqual(
					preview.files.map(({ file, notes }) => ({ file, notes })),
				);
				expect(fs.readFileSync(path.join(root, 'Leaf.tsrx'), 'utf8')).toBe(migrated?.code);
				expect(fs.readFileSync(path.join(root, 'Owner.tsx'), 'utf8')).toBe(retained?.code);
			}
		},
	);

	it.each([
		['explicit', './View.tsx', {}, {}, true],
		['extensionless', './View', {}, {}, true],
		['aliased', '@/View', { paths: { '@/*': ['./*'] } }, {}, false],
		[
			'module suffixes',
			'./View',
			{ moduleSuffixes: ['.native', ''] },
			{ 'View.native.tsx': 'export function View() { return <i>Native</i>; }' },
			false,
		],
		['JavaScript sibling', './View', {}, { 'View.js': 'export const View = () => null;' }, false],
	])(
		'checks a retained component wrapper imported through %s',
		async (_, specifier, config, siblings, warns) => {
			const root = project({
				'tsconfig.json': JSON.stringify({
					compilerOptions: { jsx: 'react-jsx', moduleResolution: 'bundler', ...config },
				}),
				'Badge.tsx': 'export function Badge() { return <b>Ready</b>; }',
				'View.tsx': `import { Badge } from './Badge.tsx';
export function View() { return <Badge />; }
function Split() { return <Badge />; }
export { Split };
function TypeOnly() { return <Badge />; }
export type { TypeOnly };
export function Label() { return 'ready'; }
export function Replaced() { return <Badge />; }
Replaced = function () { return 'ready'; };`,
				'Owner.tsx': `import { View } from '${specifier}';
export function Owner() { return <View />; }`,
				'LazyOwner.tsx': `import { lazy } from 'react';
const LazyView = lazy(() => import('./View').then((module) => ({ default: module.View })));
export function LazyOwner() { return <LazyView />; }`,
				'SplitOwner.tsx': `import { Split } from '${specifier}';
export function SplitOwner() { return <Split />; }`,
				'TypeOnlyOwner.tsx': `import { TypeOnly } from '${specifier}';
export function TypeOnlyOwner() { return <TypeOnly />; }`,
				'ScalarOwner.tsx': `import { Label } from '${specifier}';
export function ScalarOwner() { return <Label />; }`,
				'ReplacedOwner.tsx': `import { Replaced } from '${specifier}';
export function ReplacedOwner() { return <Replaced />; }`,
				...siblings,
			});
			fs.symlinkSync(
				path.join(REPO, 'packages/codemod/node_modules'),
				path.join(root, 'node_modules'),
				'dir',
			);
			const selected = ['View.tsx', 'Badge.tsx'].map((file) => path.join(root, file));
			const options = { root, strong: true, verify: true, write: false };
			const preview = await runCodemod(selected, options);
			const affected = preview.files.flatMap((file) =>
				file.notes
					.filter(
						(note) => note.rule === 'react-compat' && note.message.includes('retained React JSX'),
					)
					.map((note) => [file.file, note.severity, note.line]),
			);
			expect(affected).toEqual(
				warns
					? [
							['View.tsx', 'warning', 1],
							['View.tsx', 'warning', 1],
							['Owner.tsx', 'warning', 2],
							['SplitOwner.tsx', 'warning', 2],
						]
					: [],
			);
			if (warns)
				expect(preview.files.find((file) => file.file === 'ScalarOwner.tsx')?.code).toContain(
					"from './View.tsrx'",
				);
		},
	);

	it.each([
		['direct named import', 'icon()', true],
		['shadowed import', 'icon()', false],
		['call with an argument', 'icon(1)', false],
		['optional call', 'icon?.()', false],
		['attribute value', '', false],
		['raw-text host', 'icon()', false],
		['spread props', 'icon()', false],
		['ambient caller', 'icon()', false],
		['Octane JSX issuer', 'icon()', false],
		['explicit React factory', 'icon()', false],
		['mutable export', 'icon()', false],
		['mixed dialect module', 'icon()', false],
		['loader fragment', 'icon()', false],
	])('advises on a retained React factory child (%s)', async (shape, call, warns) => {
		const leaf =
			shape === 'explicit React factory'
				? `import { createRequire } from 'node:module';
const { jsx } = createRequire(import.meta.url)('react/jsx-runtime');
export function getIcon() { return jsx('b', { children: 'ready' }); }`
				: 'export function getIcon() { return <b>ready</b>; }' +
					(shape === 'mutable export' ? ' getIcon = () => null;' : '') +
					(shape === 'mixed dialect module' ? ' export function View() { return <i />; }' : '');
		const file = shape === 'loader fragment' ? 'Leaf#raw.tsx' : 'Leaf.tsx';
		const pragma = shape === 'Octane JSX issuer' ? '/** @jsxImportSource octane */\n' : '';
		const params = shape === 'shadowed import' ? '{ icon }' : '';
		const view = call
			? shape === 'raw-text host'
				? `<script>{${call}}</script>`
				: `<main${shape === 'spread props' ? ' {...props}' : ''}>{${call}}</main>`
			: '<main title={icon()} />';
		const root = project({
			'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"Bundler"}}',
			[file]: leaf,
			'Owner.tsx': `${pragma}import { getIcon as icon } from './${file}';
export ${shape === 'ambient caller' ? 'declare ' : ''}function Owner(${params}) { return ${view}; }`,
		});
		fs.symlinkSync(
			path.join(REPO, 'packages/codemod/node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const selected = [path.join(root, file)];
		const options = { root, strong: true, verify: true };
		const check = ({ files }) => {
			const affected = files.filter((entry) =>
				entry.notes.some(
					(note) =>
						note.rule === 'react-compat' &&
						note.severity === 'warning' &&
						note.message.includes('getIcon as a JSX child'),
				),
			);
			expect(affected.map((entry) => entry.file)).toEqual(warns ? [file, 'Owner.tsx'] : []);
			expect(files.find((entry) => entry.file === file)).toMatchObject({
				strong: true,
				output: file.replace(/\.tsx$/, '.tsrx'),
			});
		};
		check(await runCodemod(selected, { ...options, write: false }));
		if (warns) {
			check(await runCodemod(selected, options));
			expect(fs.readFileSync(path.join(root, 'Owner.tsx'), 'utf8')).toContain('./Leaf.tsrx');
		}
	});

	it.each([
		['default export', "import { lazy } from 'react';", "() => import('./Leaf')", true],
		[
			'named export',
			"import { lazy as load } from 'react';",
			"() => import('./Leaf').then((mod) => ({ default: mod.Leaf }))",
			true,
		],
		[
			'namespace and wrapped loader',
			"import * as React from 'react';",
			"(() => (import('./Leaf.tsx')))",
			true,
		],
		['different factory', "import { lazy } from './other';", "() => import('./Leaf')", false],
		['shadowed React', 'const React = { lazy };', "() => import('./Leaf')", false],
		['mapped React', "import { lazy } from 'react';", "() => import('./Leaf')", false],
		[
			'conditional loader',
			"import { lazy } from 'react';",
			"() => flag ? import('./Leaf') : import('./OtherLeaf')",
			false,
		],
		['dynamic loader', "import { lazy } from 'react';", '() => import(specifier)', false],
		['query loader', "import { lazy } from 'react';", "() => import('./Leaf.tsx?raw')", false],
		[
			'arbitrary export mapping',
			"import { lazy } from 'react';",
			"() => import('./Leaf').then((mod) => ({ default: select(mod.Leaf) }))",
			false,
		],
		[
			'bare named export',
			"import { lazy } from 'react';",
			"() => import('./Leaf').then((mod) => mod.Leaf)",
			false,
		],
		['mutable lazy tag', "import { lazy } from 'react';", "() => import('./Leaf')", false],
		['ambient lazy tag', "import { lazy } from 'react';", "() => import('./Leaf')", false],
		['shadowed lazy tag', "import { lazy } from 'react';", "() => import('./Leaf')", false],
		['thenable module', "import { lazy } from 'react';", "() => import('./Leaf')", false],
		['type-only then export', "import { lazy } from 'react';", "() => import('./Leaf')", true],
		['wildcard export', "import { lazy } from 'react';", "() => import('./Leaf')", false],
	])('advises on a retained React lazy issuer (%s)', async (shape, react, loader, warns) => {
		const factory = react.includes('React')
			? 'React.lazy'
			: react.includes('as load')
				? 'load'
				: 'lazy';
		const declaration =
			shape === 'mutable lazy tag'
				? 'let'
				: shape === 'ambient lazy tag'
					? 'declare const'
					: 'const';
		const ownerParams = shape === 'shadowed lazy tag' ? '{ LazyLeaf }' : '';
		const leaf = shape === 'query loader' ? 'Leaf?raw.tsx' : 'Leaf.tsx';
		if (shape === 'query loader' && process.platform === 'win32') return;
		const root = project({
			'tsconfig.json': JSON.stringify({
				compilerOptions: {
					jsx: 'react-jsx',
					moduleResolution: 'Bundler',
					...(shape === 'mapped React' ? { paths: { react: ['./other.ts'] } } : {}),
				},
			}),
			'other.ts': 'export const lazy = (load) => load;',
			'OtherLeaf.tsx': 'export default function OtherLeaf() { return <i>Other</i>; }',
			[leaf]: `export function Leaf() { return <b>Original</b>; }
export default Leaf;
${shape === 'thenable module' ? 'export function then(resolve) { resolve({ default: () => null }); }' : ''}
${shape === 'type-only then export' ? 'export type then = string;' : ''}
${shape === 'wildcard export' ? "export * from './other';" : ''}`,
			'Owner.tsx': `${react}
import './${leaf}';
${declaration} LazyLeaf = ${factory}(${loader});
export function Owner(${ownerParams}) { return <LazyLeaf />; }`,
		});
		fs.symlinkSync(
			path.join(REPO, 'packages/codemod/node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const preview = await runCodemod([path.join(root, leaf)], {
			root,
			strong: true,
			verify: true,
			write: false,
		});
		const owner = preview.files.find((file) => file.file === 'Owner.tsx');
		expect(owner?.code).toContain(`import './${leaf.replace('.tsx', '.tsrx')}';`);
		const affected = preview.files.filter((file) =>
			file.notes.some(
				(note) => note.severity === 'warning' && note.message.includes('retained React JSX'),
			),
		);
		expect(affected.map((file) => file.file)).toEqual(warns ? [leaf, 'Owner.tsx'] : []);
		if (warns) expect(owner.code).toContain("import('./Leaf.tsrx')");
	});

	it.each([
		['direct return', 'return element(Leaf, { label: "Ready" });', './Leaf.tsx', false, true],
		['shadowed factory', 'return ((element) => element(Leaf))(other);', './Leaf.tsx', false, false],
		['local React alias', 'return element(Leaf);', './Leaf.tsx', true, false],
		['extensionless component import', 'return element(Leaf);', './Leaf', false, true],
		['re-exported component', 'return element(Leaf);', './barrel', false, false],
		['spread component position', 'return element(...[Leaf]);', './Leaf.tsx', false, false],
		['dual exports', 'return element(Leaf);', './Leaf.tsx', false, true],
		[
			'a named default wrapper',
			'return element(Leaf);',
			'./Leaf.tsx',
			false,
			true,
			'function Child() { return <strong>Ready</strong>; } export default function Leaf() { return <Child />; }',
		],
		[
			'default assignment to a wrapper',
			'return element(Leaf);',
			'./Leaf.tsx',
			false,
			true,
			'function Child() { return <strong>Ready</strong>; } function View() { return <Child />; } export default View;',
		],
		[
			'local default export specifier',
			'return element(Leaf);',
			'./Leaf.tsx',
			false,
			true,
			'function Child() { return <strong>Ready</strong>; } function View() { return <Child />; } export { View as default };',
		],
		[
			'local default export specifier of an intrinsic',
			'return element(Leaf);',
			'./Leaf.tsx',
			false,
			true,
			'function View() { return <strong>Ready</strong>; } export { View as default };',
		],
		[
			'local default export specifier of an intrinsic without an emitted template',
			'return element(Leaf);',
			'./Leaf.tsx',
			false,
			false,
			'function View() { return <strong>Ready</strong> as React.ReactElement; } export { View as default };',
		],
		[
			'parenthesized default assignment',
			'return element(Leaf);',
			'./Leaf.tsx',
			false,
			true,
			'function Child() { return <strong>Ready</strong>; } function View() { return <Child />; } export default (View);',
		],
		[
			'quoted local default export',
			'return element(Leaf);',
			'./Leaf.tsx',
			false,
			true,
			'function Child() { return <strong>Ready</strong>; } function View() { return <Child />; } export { View as "default" };',
		],
		[
			'split wrapper with no emitted template',
			'return element(Leaf);',
			'./Leaf.tsx',
			false,
			false,
			'function Child() { return <strong>Ready</strong>; } function View() { return <Child /> as React.ReactElement; } export default View;',
		],
		[
			'a wrapper without a template export',
			'return element(Leaf);',
			'./Leaf.tsx',
			false,
			false,
			'function Child() { return <strong>Ready</strong>; } export default function Leaf() { return <Child /> as React.ReactElement; }',
		],
	])(
		'reports a retained React element factory for a %s',
		async (kind, body, specifier, alias, warns, leaf) => {
			const root = project({
				'package.json': '{"type":"module"}',
				'tsconfig.json': JSON.stringify({
					compilerOptions: {
						jsx: 'react-jsx',
						moduleResolution: 'Bundler',
						...(alias ? { paths: { react: ['./other.ts'] } } : {}),
					},
				}),
				'other.ts': 'export function createElement() { return null; }',
				'barrel.ts': "export { default } from './Leaf.tsx';",
				'Owner.ts': [
					"import { createElement as element } from 'react';",
					`import Leaf from '${specifier}';`,
					`export function Owner() { ${body} }`,
					...(kind === 'dual exports' ? ['export default Owner;'] : []),
				].join('\n'),
				'Leaf.tsx': leaf ?? 'export default function Leaf() { return <strong>Ready</strong>; }',
			});
			fs.mkdirSync(path.join(root, 'node_modules/@types'), { recursive: true });
			for (const name of ['octane', 'react'])
				fs.symlinkSync(
					fs.realpathSync(path.join(import.meta.dirname, '../node_modules', name)),
					path.join(root, 'node_modules', name),
					'dir',
				);
			const reactTypes = createRequire(path.join(REPO, 'packages/octane/package.json')).resolve(
				'@types/react/package.json',
			);
			fs.symlinkSync(path.dirname(reactTypes), path.join(root, 'node_modules/@types/react'), 'dir');
			const result = await runCodemod([path.join(root, 'Leaf.tsx')], {
				root,
				strong: true,
				verify: true,
				write: false,
			});
			for (const [file, line] of [
				['Owner.ts', 3],
				['Leaf.tsx', 1],
			]) {
				const notes = result.files.find((entry) => entry.file === file)?.notes ?? [];
				const warnings = notes.filter(
					(note) =>
						note.rule === 'react-compat' && note.message.includes('retained React createElement'),
				);
				expect(warnings).toEqual(
					warns ? [expect.objectContaining({ severity: 'warning', line })] : [],
				);
			}
			if (kind === 'direct return') {
				const selected = await runCodemod([root], {
					root,
					strong: true,
					verify: true,
					write: false,
				});
				const owner = selected.files.find((entry) => entry.file === 'Owner.ts');
				expect(owner?.code).toContain("import { createElement as element } from 'octane';");
				expect(owner?.code).toContain("import Leaf from './Leaf.tsrx';");
				for (const file of ['Owner.ts', 'Leaf.tsx']) {
					const notes = selected.files.find((entry) => entry.file === file)?.notes;
					expect(notes).not.toContainEqual(
						expect.objectContaining({
							rule: 'react-compat',
							message: expect.stringContaining('retained React createElement'),
						}),
					);
				}
			}
		},
	);

	describe('retained React client roots', () => {
		const cachedRoot = `const roots = new WeakMap<Element, Root>();
		function rootFor(node: Element) {
			const existing = roots.get(node);
			if (existing) return existing;
			const root = make(node);
			roots.set(node, root);
			return root;
		}
		export function show(node: Element) { rootFor(node).render(h(Leaf)); }
		export function close(node: Element) { roots.get(node)?.unmount(); roots.delete(node); }`;
		const privateRoot = `class Panel {
			#root;
			constructor(node) { this.#root = make(node); }
			show() { this.#root.render(h(Leaf)); }
			close() { this.#root.unmount(); }
		}
		new Panel(container).show();`;
		it.each([
			['a direct root', 'DOM.createRoot(container).render(<Leaf />)', true],
			['a local root', 'const root = make(container); root.render(<Leaf />);', true],
			['a cached React root', cachedRoot, true],
			[
				'a cached React root beside an unrelated cache and label',
				cachedRoot + "\nconst otherCache = new WeakMap(); const label = 'WeakMap';",
				true,
			],
			['a fake cached root', cachedRoot.replace('make(node)', 'other(node)'), false],
			['a mixed cached return', cachedRoot.replace('return root;', 'return other;'), false],
			[
				'an async cache helper',
				cachedRoot.replace('function rootFor(', 'async function rootFor('),
				false,
			],
			[
				'a mixed cache write',
				cachedRoot.replace(
					'roots.set(node, root);',
					'roots.set(node, root); roots.set(node, other);',
				),
				false,
			],
			['an escaping cache', cachedRoot + '\nobserve(roots);', false],
			['an escaping helper', cachedRoot + '\nobserve(rootFor);', false],
			['a shadowed WeakMap', 'const WeakMap = other;\n' + cachedRoot, false],
			['a replaced global WeakMap', 'globalThis.WeakMap = other;\n' + cachedRoot, false],
			[
				'a computed global WeakMap replacement',
				"Reflect.set(globalThis, 'WeakMap', other);\n" + cachedRoot,
				false,
			],
			[
				'a shadowed root factory',
				cachedRoot.replace(
					'function rootFor(node: Element)',
					'function rootFor(node: Element, make = other)',
				),
				false,
			],
			['a dynamic cached root scope', cachedRoot + '\neval(code);', false],
			['a class private root', privateRoot, true],
			['an extensionless class private root', privateRoot, true, { specifier: './Leaf' }],
			[
				'a private root with a substituted JSX runtime factory',
				`import ClientRuntime from 'react/jsx-runtime'; ClientRuntime.jsx = other; ${privateRoot.replace('h(Leaf)', '<Leaf />')}`,
				false,
			],
			[
				'a private root replaced after construction',
				privateRoot.replace('show()', 'replace(root) { this.#root = root; } show()'),
				false,
			],
			[
				'a private root replaced on an untyped peer',
				privateRoot.replace('show()', 'replace(peer: any, root) { peer.#root = root; } show()'),
				false,
			],
			[
				'an exposed private root',
				privateRoot.replace('show()', 'get root() { return this.#root; } show()'),
				false,
			],
			[
				'a private root with a conditional initializer',
				privateRoot.replace('this.#root = make(node);', 'if (enabled) this.#root = make(node);'),
				false,
			],
			[
				'a private root mentioned only in an inactive computed method name',
				privateRoot.replace(
					'show() { this.#root.render(h(Leaf)); }',
					'[false && this.#root.render(h(Leaf))]() {} show() {}',
				),
				false,
			],
			[
				'a private root with a substituted React DOM factory',
				`import Client from 'react-dom/client'; Client.createRoot = other; ${privateRoot}`,
				false,
			],
			[
				'a private root with a substituted element factory',
				`React.createElement = other; ${privateRoot}`,
				false,
				{ reactImport: 'React, { createElement as h }' },
			],
			[
				'a private root with a substituted prototype method',
				`const example = make(container); Object.getPrototypeOf(example).render = other; ${privateRoot}`,
				false,
			],
			[
				'a TypeScript private property',
				privateRoot.replace('#root;', 'private root;').replaceAll('.#root', '.root'),
				false,
			],
			[
				'an extensionless direct root',
				'make(container).render(<Leaf />)',
				true,
				{ specifier: './Leaf' },
			],
			[
				'an extensionless element factory',
				'make(container).render(h(Leaf))',
				true,
				{ specifier: './Leaf' },
			],
			[
				'an extensionless JSX index',
				'hydrate(container, <Leaf />)',
				true,
				{ specifier: './leaf', leaf: 'leaf/index.tsx' },
			],
			[
				'an extensionless root with a dotted file stem',
				'make(container).render(<Leaf />)',
				true,
				{ specifier: './Leaf.browser', leaf: 'Leaf.browser.tsx' },
			],
			[
				'an extensionless path with a separate JS sibling',
				'make(container).render(<Leaf />)',
				false,
				{ specifier: './Leaf', sibling: 'Leaf.js' },
			],
			[
				'an explicit JavaScript substitution',
				'make(container).render(<Leaf />)',
				false,
				{ specifier: './Leaf.js' },
			],
			['hydration', 'hydrate(container, <Leaf />, options)', true],
			['a JSX fragment', 'make(container).render(<><Leaf /></>)', true],
			['a React wrapper', 'hydrate(container, <Strict><Leaf /></Strict>)', true],
			[
				'a genuine React wrapper on a closed default import',
				'const ref = React.createRef(); const label = React.createElement("small", null, "fallback"); hydrate(container, <React.Suspense fallback={label}><Leaf /></React.Suspense>)',
				true,
				{ reactImport: 'React' },
			],
			[
				'a wrapper replaced by the React receiver itself',
				"React.__defineGetter__('StrictMode', () => () => <em>ignored</em>); hydrate(container, <React.StrictMode><Leaf /></React.StrictMode>)",
				false,
				{ reactImport: 'React' },
			],
			[
				'a wrapper replaced through a TypeScript instantiation expression',
				"(React.__defineGetter__<any>)('StrictMode', () => () => <em>ignored</em>); hydrate(container, <React.StrictMode><Leaf /></React.StrictMode>)",
				false,
				{ reactImport: 'React' },
			],
			[
				'a wrapper writable through the default import',
				'Reflect.set(React, "StrictMode", other); make(container).render(<Strict><Leaf /></Strict>)',
				false,
				{ reactImport: 'React, { StrictMode as Strict }' },
			],
			['an element factory wrapper', 'make(container).render(h(Fragment, null, h(Leaf)))', true],
			['a wrapper prop', 'make(container).render(h(Strict, { data: h(Leaf) }, "ignored"))', false],
			[
				'the Octane bridge under a React wrapper',
				'make(container).render(<Strict><OctaneCompatInline component={Leaf} /></Strict>)',
				false,
			],
			[
				'a shadowed wrapper',
				'((Strict) => make(container).render(<Strict><Leaf /></Strict>))(other)',
				false,
			],
			['a template wrapper', 'make(container).render(<Leaf />)', true],
			['a scalar export beside a template', 'make(container).render(<Leaf />)', false],
			['a React element factory', 'make(container).render(h(Leaf, { label: "ready" }))', true],
			['a shadowed root', '((make) => make(container).render(<Leaf />))(other)', false],
			[
				'an escaping handle',
				'const root = make(container); observe(root); root.render(<Leaf />)',
				false,
			],
			['a different JSX runtime', 'make(container).render(<Leaf />)', false],
			['a React bridge', 'make(container).render(<OctaneCompatInline component={Leaf} />)', false],
		])('protects a migrated leaf rendered by %s', async (name, body, blocked, files) => {
			const {
				specifier = './Leaf.tsx',
				leaf = 'Leaf.tsx',
				sibling,
				reactImport = '{ createElement as h, StrictMode as Strict, Fragment }',
			} = files ?? {};
			const root = project({
				'package.json': '{"name":"app","type":"module"}',
				'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"Bundler"}}',
				'Entry.tsx': `${name === 'a different JSX runtime' ? '/** @jsxImportSource octane */' : ''}
					${body.includes('DOM.') ? "import * as DOM from 'react-dom/client';" : ''}
					import { createRoot as make, hydrateRoot as hydrate, type Root } from 'react-dom/client';
					import ${reactImport} from 'react';
					import { OctaneCompatInline } from 'octane/react';
					import { Leaf } from '${specifier}';
					${body};`,
				...(sibling ? { [sibling]: 'export function Leaf() { return null; }' } : {}),
				[leaf]:
					name === 'a template wrapper'
						? 'function Panel() { return <small>ready</small>; } export function Leaf() { return <Panel />; }'
						: name === 'a scalar export beside a template'
							? 'export function Panel() { return <small>ready</small>; } export function Leaf() { return "ready"; }'
							: 'export function Leaf({ label = "ready" }) { return <small>{label}</small>; }',
			});
			fs.mkdirSync(path.join(root, 'node_modules/@types'), { recursive: true });
			for (const name of ['octane', 'react', 'react-dom'])
				fs.symlinkSync(
					fs.realpathSync(path.join(import.meta.dirname, '../node_modules', name)),
					path.join(root, 'node_modules', name),
					'dir',
				);
			for (const name of ['react', 'react-dom']) {
				const source = createRequire(path.join(REPO, 'packages/octane/package.json')).resolve(
					`@types/${name}/package.json`,
				);
				fs.symlinkSync(path.dirname(source), path.join(root, 'node_modules/@types', name), 'dir');
			}
			const selected = [path.join(root, leaf)];
			const options = { root, strong: true, verify: true };
			const preview = await runCodemod(selected, { ...options, write: false });
			const note = expect.objectContaining({
				rule: 'react-compat',
				severity: 'error',
				message: expect.stringContaining('retained React DOM client root'),
			});
			for (const file of [leaf, 'Entry.tsx']) {
				const findings = preview.files.find((result) => result.file === file)?.notes ?? [];
				if (blocked) expect(findings).toContainEqual(note);
				else expect(findings).not.toContainEqual(note);
			}
			if (!blocked) return;
			const source = fs.readFileSync(path.join(root, 'Entry.tsx'), 'utf8');
			const result = await runCodemod(selected, { ...options, write: true });
			expect(result.files[0].notes).toContainEqual(note);
			expect(fs.readFileSync(path.join(root, 'Entry.tsx'), 'utf8')).toBe(source);
			expect(fs.existsSync(path.join(root, leaf))).toBe(true);
			expect(fs.existsSync(path.join(root, leaf.replace(/\.tsx$/, '.tsrx')))).toBe(false);
		});
	});

	describe('retained React server rendering', () => {
		const wrapper =
			'function Child() { return <button>Original</button>; } export default function Leaf() { return <Child />; }';
		it.each([
			['extensionless JSX', 'render(<Leaf />)', 'extensionless', true],
			['extensionless element', 'render(h(Leaf))', 'extensionless', true],
			['extensionless wrapper', 'render(<Leaf />)', 'extensionless', true, wrapper],
			['extensionless dotted stem', 'render(<Leaf />)', 'dotted stem', true],
			['explicit JavaScript substitution', 'render(<Leaf />)', 'js substitution', false],
			[
				'extensionless named alias',
				'render(<Leaf />)',
				'named',
				true,
				'export function View() { return <button>Original</button>; }',
			],
			['extensionless JSX with a physical JS sibling', 'render(<Leaf />)', 'js shadow', false],
			['direct JSX', 'render(<Leaf />)', '', true],
			['empty JSX pair', 'render(<Leaf></Leaf>)', '', true],
			['comment-only JSX pair', 'render(<Leaf>{/* comment */}</Leaf>)', '', true],
			['JSX pair with a child', 'render(<Leaf>child</Leaf>)', '', false],
			['direct element', 'render(h(Leaf))', '', true],
			['direct element with null props', 'render(h(Leaf, null))', '', true],
			['shadowed renderer', '((render) => render(h(Leaf)))(other)', '', false],
			['shadowed factory', '((h) => render(h(Leaf)))(other)', '', false],
			['local server alias', 'render(<Leaf />)', 'react-dom/server', false],
			['local JSX alias', 'render(<Leaf />)', 'react/jsx-runtime', false],
			['Octane JSX pragma', 'render(<Leaf />)', 'pragma', false],
			['intrinsic tag with a lowercase import', 'render(<leaf />)', '', false],
			['separate physical JSX issuer', 'render(<Leaf />)', 'jsx sibling', false],
			['unsupported element children', 'render(h(Leaf, null, load()))', '', false],
			['JSX rendering a migrated wrapper', 'render(<Leaf />)', '', true, wrapper],
			['createElement rendering a migrated wrapper', 'render(h(Leaf, null))', '', true, wrapper],
			[
				'a wrapper rendered by a local serializer',
				'render(<Leaf />)',
				'react-dom/server',
				false,
				wrapper,
			],
			[
				'a wrapper without an emitted template',
				'render(<Leaf />)',
				'',
				false,
				wrapper.replace('<Child />', '<Child /> as React.ReactElement'),
			],
		])('reports the %s in a retained issuer', async (_, call, alias, warns, leaf) => {
			const stem = alias === 'dotted stem' ? 'Leaf.light' : 'Leaf';
			const leafFile = `${stem}.tsx`;
			const ext = ['extensionless', 'named', 'js shadow', 'dotted stem'].includes(alias)
				? ''
				: alias === 'jsx sibling'
					? '.jsx'
					: alias === 'js substitution'
						? '.js'
						: '.tsx';
			const importName =
				alias === 'named' ? '{ View as Leaf }' : call.includes('<leaf') ? 'leaf' : 'Leaf';
			const files = {
				'package.json': '{"name":"app","type":"module"}',
				'tsconfig.json': JSON.stringify({
					compilerOptions: {
						jsx: 'react-jsx',
						moduleResolution: 'Bundler',
						...(alias.startsWith('react') ? { paths: { [alias]: ['./other.ts'] } } : {}),
					},
				}),
				'other.ts': 'export function renderToStaticMarkup() { return null; }',
				'Owner.tsx': `${alias === 'pragma' ? '/** @jsxImportSource octane */\n' : ''}
					import { renderToStaticMarkup as render } from 'react-dom/server';
					import { createElement as h } from 'react';
					import ${importName} from './${stem}${ext}';
					export function page() { return ${call}; }`,
				[leafFile]: leaf ?? 'export default function Leaf() { return <button>Original</button>; }',
				'index.html': `<script type="module" src="./${leafFile}"></script>`,
			};
			if (alias === 'jsx sibling') files['Leaf.jsx'] = "export default () => 'retained';";
			if (alias === 'js shadow') files['Leaf.js'] = "export default () => 'retained';";
			const root = project(files);
			fs.mkdirSync(path.join(root, 'node_modules'));
			for (const name of ['octane', 'react', 'react-dom'])
				fs.symlinkSync(
					fs.realpathSync(path.join(import.meta.dirname, '../node_modules', name)),
					path.join(root, 'node_modules', name),
					'dir',
				);
			fs.mkdirSync(path.join(root, 'node_modules/@types'));
			for (const name of ['react', 'react-dom']) {
				const source = createRequire(path.join(REPO, 'packages/octane/package.json')).resolve(
					`@types/${name}/package.json`,
				);
				fs.symlinkSync(path.dirname(source), path.join(root, 'node_modules/@types', name), 'dir');
			}
			const selected = [path.join(root, leafFile)];
			const options = { root, strong: true, verify: true };
			const warning = expect.objectContaining({
				rule: 'react-compat',
				severity: 'warning',
				message: expect.stringContaining('retained React server render'),
			});
			const preview = await runCodemod(selected, { ...options, write: false });
			for (const name of [leafFile, 'Owner.tsx']) {
				const notes = preview.files.find((file) => file.file === name)?.notes ?? [];
				if (warns) expect(notes).toContainEqual(warning);
				else expect(notes).not.toContainEqual(warning);
			}
			if (alias === 'jsx sibling') {
				expect(preview.files.find((file) => file.file === 'Leaf.tsx')?.notes).toContainEqual(
					expect.objectContaining({ rule: 'rename-conflict', severity: 'error' }),
				);
				expect(preview.files.find((file) => file.file === 'Owner.tsx')).toBeUndefined();
			}
			for (const [name, source] of Object.entries(files))
				expect(fs.readFileSync(path.join(root, name), 'utf8')).toBe(source);
			expect(fs.existsSync(path.join(root, `${stem}.tsrx`))).toBe(false);
		});
	});

	it.each([
		[
			'statically re-exported hook',
			"import {useLabel} from './public'; export default function Leaf(){return <b>{useLabel()}</b>}",
			false,
			true,
		],
		[
			'side-effect import',
			"import './public'; export default function Leaf(){return <b/>}",
			false,
			true,
		],
		[
			'literal dynamic import',
			"export default async function Leaf(){ const {useLabel}=await import('./public');return <b>{useLabel()}</b> }",
			false,
			true,
		],
		[
			'possibly executable unused import',
			"import {useLabel} from './public'; export default function Leaf(){return <b/>}",
			false,
			true,
		],
		[
			'declaration type import',
			"import type {Label} from './state'; export default function Leaf(){return <b/>}",
			true,
			false,
		],
		[
			'elided named type',
			"import {type Label} from './state'; export default function Leaf(){return <b/>}",
			false,
			false,
		],
		[
			'retained empty import',
			"import {type Label} from './state'; export default function Leaf(){return <b/>}",
			true,
			true,
		],
	])(
		'protects the original React execution graph for a %s',
		async (_, source, verbatimModuleSyntax, rejected) => {
			const hook =
				"import {useState} from 'react'; export type Label=string; export function useLabel(){const [v]=useState('ok');return v}";
			const root = project({
				'Owner.tsx': islandOwner,
				'Leaf.tsx': source,
				'public.ts': "export {useLabel} from './state';",
				'state.ts': hook,
				'tsconfig.json': JSON.stringify({ compilerOptions: { verbatimModuleSyntax } }),
			});
			const r = await runCodemod([path.join(root, 'state.ts')], { root, write: true });
			expect(
				r.files.some((f) =>
					f.notes.some((n) => n.rule === 'react-compat' && n.severity === 'error'),
				),
			).toBe(rejected);
			expect(fs.readFileSync(path.join(root, 'state.ts'), 'utf8') === hook).toBe(rejected);
		},
	);

	it('reports each changed React dependency in preview and blocks the whole write', async () => {
		const root = project({
			'Owner.tsx': islandOwner,
			'Leaf.tsx': "import Child from './Child'; export default function Leaf(){return <Child/>}",
			'Child.tsx': reactLeaf,
			'Other.tsx': 'export function Other(){return <aside/>}',
		});
		const selected = ['Leaf', 'Child', 'Other'].map((name) => path.join(root, name + '.tsx'));
		const preview = await runCodemod(selected, { root, write: false });
		expect(
			preview.files
				.filter((f) => f.notes.some((n) => n.rule === 'react-compat'))
				.map((f) => f.file)
				.sort(),
		).toEqual(['Child.tsx', 'Leaf.tsx']);
		expect(preview.files.find((f) => f.file === 'Other.tsx')?.changed).toBe(true);
		const result = await runCodemod(selected, { root, write: true });
		expect(result.files.some((f) => f.notes.some((n) => n.rule === 'react-compat'))).toBe(true);
		expect(
			selected.every((f) => fs.existsSync(f) && !fs.existsSync(f.replace('.tsx', '.tsrx'))),
		).toBe(true);
	});

	it('keeps an explicitly selected workspace React source reached through another path', async () => {
		const workspace = project({
			'app/Owner.tsx': islandOwner.replace('./Leaf', 'leaf'),
			'app/node_modules/.keep': '',
			'lib/package.json': '{"name":"leaf","main":"Leaf.tsx"}',
			'lib/Leaf.tsx': reactLeaf,
		});
		const root = path.join(workspace, 'app');
		const linked = path.join(root, 'node_modules/leaf');
		fs.symlinkSync(path.join(workspace, 'lib'), linked, 'dir');
		const result = await runCodemod([path.join(linked, 'Leaf.tsx')], { root, write: true });
		expect(result.files.flatMap((f) => f.notes)).toContainEqual(
			expect.objectContaining({ rule: 'react-compat', severity: 'error' }),
		);
		expect(fs.readFileSync(path.join(linked, 'Leaf.tsx'), 'utf8')).toBe(reactLeaf);
	});

	it.each([
		['unchanged React leaf', islandOwner, 'Owner.tsx', {}],
		[
			'truthiness-only import',
			boundaryImports +
				'export function Owner({other}){return <Island component={Leaf && other}/>}',
			'Leaf.tsx',
			{},
		],
		[
			'separate unfinished native module',
			'export const untouched=true;',
			'Leaf.tsx',
			{ 'Unfinished.tsrx': boundaryImports + 'export function Draft()@{<' },
		],
		[
			'shadowed boundary',
			islandOwner.replace('function Owner()', 'function Owner(Island)'),
			'Leaf.tsx',
			{},
		],
		[
			'shadowed component',
			islandOwner.replace('function Owner()', 'function Owner(Leaf)'),
			'Leaf.tsx',
			{},
		],
		['different package', islandOwner.replace('octane/react', 'other'), 'Leaf.tsx', {}],
		[
			'redirected boundary',
			islandOwner,
			'Leaf.tsx',
			{
				'tsconfig.json': JSON.stringify({
					compilerOptions: { paths: { 'octane/react': ['./other.ts'] } },
				}),
				'other.ts': 'export function ReactCompat(){return null}',
			},
		],
	])('allows migration with a %s', async (_, source, selected, extra) => {
		const root = project({ 'Owner.tsx': source, 'Leaf.tsx': reactLeaf, ...extra });
		const r = await runCodemod([path.join(root, selected)], { root, write: true });
		expect(
			r.files
				.flatMap((f) => f.notes)
				.filter((n) => n.rule === 'react-compat' && n.severity === 'error'),
		).toEqual([]);
		expect(fs.existsSync(path.join(root, selected.replace('.tsx', '.tsrx')))).toBe(true);
	});
	it.each(['', ', undefined'])(
		'keeps fresh imperative handles in Strong mode with deps %j',
		async (deps) => {
			const root = project({
				'Fresh.tsx': `import { useImperativeHandle } from 'react';
export function Fresh({ ref, label }) {
	function read() { return label; }
	useImperativeHandle(ref, () => ({ read })${deps});
	return <p onClick={() => read()}>{String(label)}</p>;
}`,
				'Stable.tsx': `import { useImperativeHandle } from 'react';
function stable() { return 'shared'; }
export function Stable({ ref }) {
	function read() { return 'initial'; }
	read = stable;
	useImperativeHandle(ref, () => ({ read })${deps});
	return <p>shared</p>;
}`,
				'Redeclared.jsx': `import { useImperativeHandle } from 'react';
const shared = () => 'shared';
function useHandle(ref, label) {
	function read() { return label; }
	var read = shared;
	useImperativeHandle(ref, () => ({ read })${deps});
}
export function Redeclared({ ref, label }) {
	useHandle(ref, label);
	return <p>shared</p>;
}`,
			});
			const { files } = await runCodemod([root], { write: false, strong: true });
			const fresh = files.find((file) => file.file === 'Fresh.tsx');
			const stable = files.find((file) => file.file === 'Stable.tsx');
			expect(fresh).toMatchObject({ strong: true, diagnostics: [] });
			const redeclared = files.find((file) => file.file === 'Redeclared.jsx');
			for (const file of [stable, redeclared]) {
				expect(file).toMatchObject({ strong: false });
				expect(file.diagnostics).toContainEqual(
					expect.objectContaining({ code: 'OCTANE_STRONG_UNTRACKED_EFFECT' }),
				);
			}
		},
	);

	it.each([true, false])(
		'reports React DOM hints in a plain TypeScript state initializer with strong %s',
		async (strong) => {
			const view = (name) => `import { useState } from 'react';
import { ${name} as initialize } from './factory';
export function View() { const [value] = useState(initialize); return <p>{value}</p>; }`;
			const inline = (initializer) => `import { useState } from 'react';
import { withHint as initialize } from './factory';
export function View() {
	const [state] = useState(${initializer});
	return <p>{state.value}</p>;
}`;

			const root = project({
				'View.tsx': view('withHint'),
				'Inline.tsx': inline('() => ({ value: initialize() })'),
				'Block.tsx': inline('function () { const value = initialize(); return { value }; }'),
				'Ordinary.tsx': view('ordinary'),
				'Deferred.tsx': view('deferred'),
				'DeferredInline.tsx': inline("() => ({ value: 'ready', run: () => initialize() })"),
				'Unreachable.tsx': inline("() => { return { value: 'ready' }; initialize(); }"),
				'Shadowed.tsx': inline(
					"() => { const initialize = () => 'ready'; return { value: initialize() }; }",
				),
				'Skipped.tsx': inline('() => ({ value: false && initialize() })'),
				'CompiledHint.tsx': `import { preload as hint } from 'react-dom';
import { useState } from 'react';
import { ordinary } from './factory';
export function View() {
	const [value] = useState(() => { hint('/sample.png', { as: 'image' }); return ordinary(); });
	return <p>{value}</p>;
}`,
				'factory.ts': String.raw`import { preload as hint } from 'react\x2ddom';
export function withHint() { hint('/sample.png', { as: 'image' }); return 'ready'; }
export function ordinary() { return 'ready'; }
export function deferred() { return () => hint('/later.png', { as: 'image' }); }`,
			});
			fs.symlinkSync(
				path.join(REPO, 'packages/codemod/node_modules'),
				path.join(root, 'node_modules'),
			);
			const options = { root, strong, write: false };
			const run = (...files) =>
				runCodemod(
					files.map((file) => path.join(root, file)),
					options,
				);
			const affected = ['View.tsx', 'Inline.tsx', 'Block.tsx'];
			const controls = [
				'Ordinary.tsx',
				'Deferred.tsx',
				'DeferredInline.tsx',
				'Unreachable.tsx',
				'Shadowed.tsx',
				'Skipped.tsx',
			];
			const unselected = await run(...affected, ...controls);
			const selected = await run(...affected, 'factory.ts', 'CompiledHint.tsx');
			for (const report of [unselected, selected]) {
				for (const name of affected)
					expect(report.files.find((file) => file.file === name).notes).toContainEqual(
						expect.objectContaining({
							severity: 'error',
							message: expect.stringContaining('React DOM preload'),
						}),
					);
			}
			for (const name of controls)
				expect(unselected.files.find((file) => file.file === name).notes).toEqual([]);

			const compiled = selected.files.find((file) => file.file === 'CompiledHint.tsx');
			expect(compiled.notes).toEqual([]);
			for (const file of selected.files) fs.writeFileSync(path.join(root, file.output), file.code);
			const { render } = await bundleRuntime(
				root,
				'server',
				`
				import { View } from './CompiledHint.tsrx';
				import { createElement, renderToStaticMarkup } from 'octane/server';
				export const render = () => renderToStaticMarkup(createElement(View)).html;
			`,
			);
			const { document } = new JSDOM(render()).window;
			expect(
				document.querySelectorAll('link[rel="preload"][href="/sample.png"][as="image"]'),
			).toHaveLength(1);
			expect(document.querySelector('p')?.textContent).toBe('ready');
		},
	);

	it('preserves a React factory returned directly by callbacks for an authored island', async () => {
		const config = {
			compilerOptions: {
				strict: true,
				jsx: 'react-jsx',
				moduleResolution: 'bundler',
				noEmit: true,
				allowImportingTsExtensions: true,
			},
			files: ['View.tsrx'],
		};
		const source = `import { createElement } from 'react';
import { ReactCompat as Island } from 'octane/react';
import { Legacy } from './Legacy.tsx';
export function View() {
	return <main><Island component={Legacy} props={{
		getIcon: () => { return (createElement('b', null, 'ready')); },
	}} /></main>;
}`;
		const legacy = `/** @jsxImportSource react */
import type { ReactNode } from 'react';
export function Legacy({ getIcon }: { getIcon(): ReactNode }) { return <nav>{getIcon()}</nav>; }`;
		const directory = 'Caf\u00e9';
		const alternate = directory.normalize('NFD');
		const root = project({
			'tsconfig.json': JSON.stringify(config),
			'View.tsx': source,
			'Alias.tsx': source
				.replaceAll('createElement', 'make')
				.replace('{ make }', '{ createElement as make }'),
			'Mixed.tsx': source + "\nexport const native = () => createElement('i', null, 'elsewhere');",
			'RuntimeFactory.tsx': source.replace(
				'export function View()',
				"import { jsx } from 'react/jsx-runtime';\n" +
					"import * as React from 'react';\n" +
					"const OctaneCreateElement = 'ready';\n" +
					"export const native = () => jsx('i', { children: OctaneCreateElement });\n" +
					"export const nativeNamespace = () => React.createElement('em', null, OctaneCreateElement);\n" +
					'export function View()',
			),
			'Spread.tsx': source.replace('props={{', 'props={{ ...extra,'),
			'Typed.tsx': source
				.replace('{ createElement }', '{ createElement, type ReactNode }')
				.replace('getIcon: () =>', 'getIcon: (): ReactNode =>'),
			'Legacy.tsx': legacy,
			[`${directory}/Legacy.tsx`]: legacy,
			'LinkedLeaf.tsx': source.replace('./Legacy.tsx', './LegacyLink.tsx'),
			'LinkedParent.tsx': source.replace('./Legacy.tsx', './owner-link/Legacy.tsx'),
		});
		fs.symlinkSync('Legacy.tsx', path.join(root, 'LegacyLink.tsx'));
		fs.symlinkSync(directory, path.join(root, 'owner-link'), 'dir');
		const spelling = fs.existsSync(path.join(root, alternate)) ? alternate : directory;
		fs.writeFileSync(
			path.join(root, 'UnicodeOwner.tsx'),
			source.replace('./Legacy.tsx', `./${spelling}/Legacy.tsx`),
		);
		const modules = path.join(root, 'node_modules');
		fs.mkdirSync(path.join(modules, '@types'), { recursive: true });
		for (const name of ['octane', 'react', 'react-dom'])
			fs.symlinkSync(
				path.join(REPO, 'packages/codemod/node_modules', name),
				path.join(modules, name),
				'dir',
			);
		fs.symlinkSync(
			path.join(REPO, 'packages/octane/node_modules/@types/react'),
			path.join(modules, '@types/react'),
			'dir',
		);
		fs.symlinkSync(path.join(REPO, 'node_modules/@tsrx'), path.join(modules, '@tsrx'), 'dir');
		const kept = ['View', 'Alias', 'UnicodeOwner', 'LinkedParent'];
		const rewritten = ['Mixed', 'Spread', 'Typed', 'LinkedLeaf'];
		const options = { root, write: false, strong: true, verify: true };
		const result = await runCodemod(
			[...kept, ...rewritten, 'RuntimeFactory'].map((name) => path.join(root, name + '.tsx')),
			options,
		);
		for (const name of kept) {
			const file = result.files.find((item) => item.file === name + '.tsx');
			expect(file.strong).toBe(true);
			expect(file.code).toMatch(/import \{ createElement(?: as make)? \} from 'react'/);
		}
		for (const name of rewritten) {
			const file = result.files.find((item) => item.file === name + '.tsx');
			expect(file.code).toMatch(/import \{ createElement(?:, type ReactNode)? \} from 'octane'/);
		}
		const runtimeFactory = result.files.find((item) => item.file === 'RuntimeFactory.tsx');
		expect(runtimeFactory.code).toContain("import { createElement } from 'react'");
		expect(runtimeFactory.code).toContain(
			"import { createElement as OctaneCreateElement_ } from 'octane'",
		);
		expect(runtimeFactory.code).toContain('return OctaneCreateElement_(');
		const view = result.files.find((item) => item.file === 'View.tsx');
		const unicode = result.files.find((item) => item.file === 'UnicodeOwner.tsx');
		fs.writeFileSync(path.join(root, view.output), view.code);
		fs.writeFileSync(path.join(root, unicode.output), unicode.code);
		fs.writeFileSync(path.join(root, 'RuntimeFactory.tsrx'), runtimeFactory.code);
		const checked = spawnSync(
			process.execPath,
			[path.join(REPO, 'scripts/octane-tsc/bin.mjs'), '-p', 'tsconfig.json'],
			{ cwd: root, encoding: 'utf8' },
		);
		expect(checked.status, checked.stdout + checked.stderr).toBe(0);
		const { render, renderNative, renderUnicode } = await bundleRuntime(
			root,
			'server',
			`
import { View } from './View.tsrx';
import { View as UnicodeView } from './UnicodeOwner.tsrx';
import { View as RuntimeView, native, nativeNamespace } from './RuntimeFactory.tsrx';
import { renderToReadableStream, renderToStaticMarkup } from 'octane/server';
export const render = async (runtime = false) =>
	new Response(await renderToReadableStream(runtime ? RuntimeView : View)).text();
export const renderUnicode = async () => new Response(await renderToReadableStream(UnicodeView)).text();
export const renderNative = () => [native(), nativeNamespace()].map((node) => renderToStaticMarkup(node).html);
`,
		);
		expect(await render()).toContain('<nav><b>ready</b></nav>');
		expect(await render(true)).toContain('<nav><b>ready</b></nav>');
		expect(await renderUnicode()).toContain('<nav><b>ready</b></nav>');
		expect(renderNative()).toEqual(['<i>ready</i>', '<em>ready</em>']);
		const selected = await runCodemod(
			[path.join(root, 'LinkedParent.tsx'), path.join(root, directory, 'Legacy.tsx')],
			options,
		);
		expect(selected.files.find((item) => item.file === 'LinkedParent.tsx')?.code).toContain(
			"import { createElement } from 'octane'",
		);
	});

	it('reports a retained IntlProvider onError that registers a React DOM resource', async () => {
		const view = (attributes, setup = '') => `import { IntlProvider as Provider } from 'react-intl';
import { report as onError, inert } from './handler';
export function View() { ${setup} return <Provider ${attributes}><p>Ready</p></Provider>; }`;
		const root = project({
			'tsconfig.json': JSON.stringify({
				compilerOptions: { strict: true, jsx: 'react-jsx', moduleResolution: 'bundler' },
			}),
			'View.tsx': view('locale="" onError={onError}'),
			'SelfClosing.tsx': view('locale="" onError={onError}').replace(
				'><p>Ready</p></Provider>',
				' />',
			),
			'Expression.tsx': view("locale={('')} onError={onError}"),
			'Supported.tsx': view('locale="en" onError={onError}'),
			'Inert.tsx': view('locale="" onError={inert}'),
			'Shadowed.tsx': view('locale="" onError={onError}', 'const onError = () => {};'),
			'Override.tsx': view('locale="" onError={onError} onError={inert}'),
			'handler.ts': `import { preload } from 'react-dom';
export function report() { preload('/locale.woff2', { as: 'font', crossOrigin: 'anonymous' }); }
export function inert() {}`,
		});
		fs.symlinkSync(
			path.join(REPO, 'packages/codemod/node_modules'),
			path.join(root, 'node_modules'),
		);
		fs.symlinkSync('handler.ts', path.join(root, 'alias.ts'));
		const run = (...files) =>
			runCodemod(
				files.map((file) => path.join(root, file)),
				{ root, strong: true, write: false },
			);
		const findings = ({ files }) =>
			files.flatMap((file) =>
				file.notes
					.filter((note) => note.message.includes('retained callback uses React DOM'))
					.map((note) => [file.file, note.severity]),
			);
		const retained = await run(
			'View.tsx',
			'SelfClosing.tsx',
			'Expression.tsx',
			'Supported.tsx',
			'Inert.tsx',
			'Shadowed.tsx',
			'Override.tsx',
		);
		expect(findings(retained).sort()).toEqual([
			['Expression.tsx', 'error'],
			['SelfClosing.tsx', 'error'],
			['View.tsx', 'error'],
		]);
		expect(retained.files.find((file) => file.file === 'View.tsx').code).toContain(
			'octane-react-intl.tsrx',
		);
		expect(findings(await run('View.tsx', 'handler.ts'))).toEqual([]);
		expect(findings(await run('View.tsx', 'alias.ts'))).toEqual([]);
	});

	it('reports React DOM resources in retained callbacks on local React Intl formatters', async () => {
		const imports = `import { createIntl as makeIntl } from 'react-intl';
import { report, inert } from './handler';`;
		const view = (setup, output = 'intl.locale') =>
			`${imports}
export function View() { ${setup} return <p>{${output}}</p>; }`;
		const empty = "const intl = makeIntl({ locale: 'fr', messages: {}, onError: report });";
		const missing = "intl.formatMessage({ id: 'ready' })";
		const format = (setup, read = missing) => view(`${setup} const title = ${read};`, 'title');
		const guarded = (source) =>
			source.replace('function View()', 'function View({ closed }: { closed: boolean })');
		const root = project({
			'tsconfig.json': JSON.stringify({
				compilerOptions: { strict: true, jsx: 'react-jsx', moduleResolution: 'bundler' },
			}),
			'Construct.tsx': view("const intl = makeIntl({ locale: '', onError: report });"),
			'Format.tsx': format(empty),
			'GuardedConstruct.tsx': guarded(
				view("const intl = makeIntl({ locale: '', onError: report }); if (closed) return <i />;"),
			),
			'GuardedFormat.tsx': guarded(
				format(empty).replace('return <p>', 'if (closed) return <i />; return <p>'),
			),
			'GuardBeforeConstruct.tsx': guarded(
				view("if (closed) return <i />; const intl = makeIntl({ locale: '', onError: report });"),
			),
			'Shorthand.tsx': format(empty.replace('onError: report', 'onError')).replace(
				'{ report, inert }',
				'{ report as onError }',
			),
			'Translated.tsx': format(empty.replace('messages: {}', "messages: { ready: 'Prêt' }")),
			'DefaultCatalog.tsx': format(empty.replace('messages: {}, ', '')),
			'DefaultLocale.tsx': format(
				empty.replace("'fr'", "'en'"),
				"intl.formatMessage({ id: 'ready', defaultMessage: 'Ready' })",
			),
			'Inert.tsx': format(empty.replace('onError: report', 'onError: inert')),
			'Override.tsx': format(empty.replace('onError: report', 'onError: report, onError: inert')),
			'Shadowed.tsx': view('const makeIntl = () => ({ locale: "fr" }); ' + empty),
			'ShadowedCallback.tsx': format('const report = () => {}; ' + empty),
			'Deferred.tsx': format(empty, '() => ' + missing),
			'LaterArgument.tsx': view("const intl = makeIntl({ locale: '', onError: report }, fail());"),
			'CatalogGetter.tsx': view(
				"const intl = makeIntl({ locale: '', get messages() { return fail(); }, onError: report });",
			),
			'ComputedOption.tsx': format(
				empty.replace('onError: report', "onError: report, ['onError']: inert"),
			),
			'Destructured.tsx': view(empty.replace('const intl', 'const { ignored = fail() }'), missing),
			'NativeRival.tsx': format(empty).replace('./handler', './rival'),
			'ExplicitSource.tsx': format(empty).replace('./handler', './rival.ts'),
			'rival.ts': `import { preload } from 'react-dom';
export function report() { preload('/rival.png', { as: 'image' }); }`,
			'rival.tsrx': 'export function report() {}',
			'SetupOutsideRender.tsx': `${imports}
${empty}
export function View() { return <p>Ready</p>; }`,
			'handler.ts': `import { preload } from 'react-dom';
export function report() { preload('/ready.png', { as: 'image' }); }
export function inert() {}`,
		});
		fs.symlinkSync(
			path.join(REPO, 'packages/codemod/node_modules'),
			path.join(root, 'node_modules'),
		);
		const names = fs.readdirSync(root).filter((name) => name.endsWith('.tsx'));
		const run = (files, projectTypes) =>
			runCodemod(
				files.map((file) => path.join(root, file)),
				{
					root,
					strong: true,
					write: false,
					verify: true,
					projectTypes,
				},
			);
		const findings = ({ files }) =>
			files
				.flatMap((file) =>
					file.notes
						.filter((note) => note.message.includes('retained callback uses React DOM'))
						.map((note) => [file.file, note.severity]),
				)
				.sort();
		for (const projectTypes of [false, true]) {
			const result = await run(names, projectTypes);
			expect(findings(result)).toEqual([
				['Construct.tsx', 'error'],
				['ExplicitSource.tsx', 'error'],
				['Format.tsx', 'error'],
				['GuardedConstruct.tsx', 'error'],
				['GuardedFormat.tsx', 'error'],
				['Shorthand.tsx', 'error'],
			]);
			for (const name of [
				'Format.tsx',
				'GuardedConstruct.tsx',
				'GuardedFormat.tsx',
				'GuardBeforeConstruct.tsx',
			])
				expect(result.files.find((file) => file.file === name).strong).toBe(true);
			expect(findings(await run(['Format.tsx', 'handler.ts'], projectTypes))).toEqual([]);
		}

		const conditional = project({
			'tsconfig.json': fs.readFileSync(path.join(root, 'tsconfig.json'), 'utf8'),
			'Construct.tsx': fs.readFileSync(path.join(root, 'Construct.tsx'), 'utf8'),
			'handler.ts': fs.readFileSync(path.join(root, 'handler.ts'), 'utf8'),
			'node_modules/react-intl/package.json': JSON.stringify({
				name: 'react-intl',
				version: '7.1.14',
				peerDependencies: { react: '^19.0.0' },
				exports: { types: './index.d.ts', import: './other.mjs', require: './index.cjs' },
			}),
			'node_modules/react-intl/index.d.ts':
				'export function createIntl(options: unknown): { locale: string };',
			'node_modules/react-intl/index.cjs': 'exports.createIntl = () => ({ locale: "fr" });',
			'node_modules/react-intl/other.mjs': 'export const createIntl = () => ({ locale: "fr" });',
		});
		for (const name of ['octane', 'react', 'react-dom', '@tsrx'])
			fs.symlinkSync(
				path.join(REPO, 'packages/codemod/node_modules', name),
				path.join(conditional, 'node_modules', name),
				'dir',
			);
		const differentFactory = await runCodemod([path.join(conditional, 'Construct.tsx')], {
			root: conditional,
			strong: true,
			write: false,
			verify: true,
		});
		expect(differentFactory.files[0].strong).toBe(true);
		expect(findings(differentFactory)).toEqual([]);

		const require = createRequire(import.meta.url);
		const stockIntl = path.dirname(require.resolve('react-intl/package.json'));
		const stockCore = path.dirname(
			createRequire(path.join(stockIntl, 'index.js')).resolve('@formatjs/intl'),
		);
		const packages = path.join(conditional, 'node_modules');
		const installedIntl = path.join(packages, 'react-intl');
		const installedCore = path.join(packages, '@formatjs/intl');
		fs.cpSync(stockIntl, installedIntl, { recursive: true });
		fs.cpSync(stockCore, installedCore, { recursive: true });
		for (const [file, replacement] of [
			[
				path.join(installedIntl, 'lib/src/components/createIntl.js'),
				'export const createIntl = () => ({ locale: "fr" });',
			],
			[
				path.join(installedCore, 'lib/src/create-intl.js'),
				'export const createIntl = () => ({ locale: "fr" });',
			],
		]) {
			const original = fs.readFileSync(file);
			fs.writeFileSync(file, replacement);
			const result = await runCodemod([path.join(conditional, 'Construct.tsx')], {
				root: conditional,
				strong: true,
				write: false,
				verify: true,
			});
			expect(result.files[0].strong).toBe(true);
			expect(findings(result)).toEqual([]);
			fs.writeFileSync(file, original);
		}
	});

	it('reports a native setup call into a React hook left in an unselected local module', () => {
		const helper = `import { useState as state } from 'react';
export function useLabel() { const [label] = state('ready'); return label; }`;
		const callback = `import { useCallback as retain } from 'react';
export function useLabel(value: string) { const read = retain(() => value, [value]); return read(); }`;
		const context = `import { createContext, useContext } from 'react';
const Label = createContext('ready');
export function useLabel(enabled = true) { const label = useContext(Label); return enabled ? label : ''; }`;
		const panel = `import { useLabel as read } from './use-label';
export function Panel() { const label = read(); return <b>{label}</b>; }`;
		const callbackPanel = panel
			.replace('./use-label', './use-callback')
			.replace('read()', "read('ready')");
		const root = project({
			'tsconfig.json': JSON.stringify({
				compilerOptions: {
					strict: true,
					jsx: 'react-jsx',
					moduleResolution: 'bundler',
					paths: { '@tanstack/react-query': ['./query-hook.ts'] },
				},
			}),
			'use-label.ts': helper,
			'LiteralDefault.tsx': panel.replace('./use-label', './literal-default'),
			'literal-default.ts': context,
			'ThrowingDefault.tsx': panel.replace('./use-label', './throwing-default'),
			'throwing-default.ts': context.replace('= true', "= (() => { throw Error('default'); })()"),
			'Destructured.tsx': panel.replace('./use-label', './destructured'),
			'destructured.ts': context.replace('enabled = true', '{ enabled }: { enabled: boolean }'),
			'PureDefault.tsx': panel.replace('./use-label', './pure-default'),
			'pure-default.ts':
				context.replace(', useContext', '') +
				"\nfunction useContext(_label: unknown) { return 'ready'; }",
			'use-callback.ts': callback,
			'Callback.tsx': callbackPanel,
			'CallbackShadowed.tsx': callbackPanel.replace('./use-callback', './shadowed-callback'),
			'shadowed-callback.ts': callback.replace(
				'const read = retain',
				'const retain = (fn) => fn; const read = retain',
			),
			'CallbackSkipped.tsx': callbackPanel.replace(
				"const label = read('ready');",
				"const before = (() => { throw new Error('setup failed'); })(); const label = read('ready');",
			),
			'Late.tsx': panel.replace('./use-label', './rewritten-at-runtime'),
			'rewritten-at-runtime.ts': helper + String.raw`;ev\u0061l("useLabel=()=> 'ready'");`,
			'query-hook.ts': helper.replace('useLabel', 'useQuery'),
			'Catalog.tsx': panel
				.replace('useLabel', 'useQuery')
				.replace('./use-label', '@tanstack/react-query'),
			'Arrow.tsx': panel.replace('function Panel()', 'const Panel = () =>'),
			'Function.tsx': panel.replace('function Panel()', 'const Panel = function()'),
			'Memo.tsx': `import { memo as wrap } from 'react';
${panel.replace('function Panel()', 'const Panel = wrap(() =>')})`,
			'Forward.tsx': `import * as React from 'react';
${panel.replace('function Panel()', 'const Panel = React.forwardRef(function Inner(props, ref)')})`,
			'Sibling.tsx': panel + '\nexport function App() { return <Panel/>; }',
			'ReactOwned.tsx':
				"import {ReactCompat} from 'octane/react';\n" +
				panel +
				'\nexport function App() { return <ReactCompat><Panel/></ReactCompat>; }',
			'EscapedInner.tsx': panel
				.replace('function Panel()', 'const Panel = function Inner()')
				.replace('return <b>', 'publish(Inner); return <b>'),
			'UnknownWrapper.tsx':
				'const wrap = callback => callback;\n' +
				panel.replace('function Panel()', 'const Panel = wrap(() =>') +
				')',
			'Panel.tsx': panel + '\nexport type View = typeof Panel;',
			'AfterSetup.tsx': `import { useLabel as read } from './use-label';
export function AfterSetup() {
	const title = 'Label';
	const label = read();
	return <b title={title}>{label}</b>;
}`,
			'Skipped.tsx': panel.replace(
				'const label = read();',
				"const before = (() => { throw new Error('setup failed'); })(), label = read();",
			),
			'Disposal.tsx': panel.replace(
				'const label = read();',
				"using before = 'text' as unknown as Disposable; const label = read();",
			),
			'WithParam.tsx': panel
				.replace('./use-label', './with-param')
				.replace('read()', "read('ready')"),
			'with-param.ts':
				helper
					.replace('useLabel()', 'useLabel(initial: string)')
					.replace("state('ready')", 'state(initial)') + '\nexport type Reader = typeof useLabel;',
			'Rebound.tsx': panel.replace('./use-label', './rebound-hook'),
			'rebound-hook.ts': helper + "\nuseLabel = () => 'ready';",

			'Pure.tsx': panel.replace('./use-label', './pure-hook'),
			'pure-hook.ts': `import { useState as state } from 'react';
export function useLabel(state = () => ['ready']) { const [label] = state(); return label; }`,
			'Unused.tsx': `import { useLabel } from './use-label';
export function Unused() { const later = () => useLabel(); return <b>ready</b>; }`,
			'Deferred.tsx': panel.replace('./use-label', './defer'),
			'defer.ts': `import { useState } from 'react';
export function useLabel() { const later = () => useState('ready'); return 'ready'; }`,
			'Changed.tsx': panel.replace('./use-label', './selected'),
			'selected.ts': helper,
			'External.tsx': panel.replace('./use-label', './use-external-store'),
			'use-external-store.ts': `import {useSyncExternalStore} from 'react'; export function useLabel() {return useSyncExternalStore(() => () => {}, () => 'ready', () => 'ready');}`,
			'Escape.tsx': panel + '\nexport const callback = Panel;',
			'Shadowed.tsx': panel.replace('./use-label', './js-sibling'),
			'js-sibling.ts': helper,
			'AlreadyNative.tsx': panel.replace('./use-label', './native-sibling'),
			'native-sibling.ts': helper,
			'native-sibling.tsrx': "export function useLabel(){return 'ready'}",
			'js-sibling.js': "export function useLabel() { return 'ready'; }",
		});
		fs.symlinkSync(
			path.join(REPO, 'packages/codemod/node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const selected = fs
			.readdirSync(root)
			.filter((name) => name.endsWith('.tsx') || name === 'selected.ts');
		for (const projectTypes of [false, true]) {
			const run = spawnSync(
				process.execPath,
				[
					path.join(import.meta.dirname, '../dist/bin.js'),
					'--strong',
					'--print',
					'--json',
					...(projectTypes ? [] : ['--no-project-types']),
					...selected,
				],
				{ cwd: root, encoding: 'utf8' },
			);
			expect(run.status).toBe(1);
			const { files } = JSON.parse(run.stdout);
			const errors = files.flatMap((f) =>
				f.notes
					.filter((n) => n.severity === 'error')
					.map((n) => [f.file, n.rule, n.line, n.message]),
			);
			expect(errors).toEqual([
				['AfterSetup.tsx', 'bindings', 4, expect.stringMatching(/useLabel.*React.*useState/)],
				['Arrow.tsx', 'bindings', 2, expect.stringMatching(/useLabel.*React.*useState/)],
				['Callback.tsx', 'bindings', 2, expect.stringMatching(/useLabel.*React.*useCallback/)],
				[
					'External.tsx',
					'bindings',
					2,
					expect.stringMatching(/useLabel.*React.*useSyncExternalStore/),
				],
				['Forward.tsx', 'bindings', 3, expect.stringMatching(/useLabel.*React.*useState/)],
				['Function.tsx', 'bindings', 2, expect.stringMatching(/useLabel.*React.*useState/)],
				['LiteralDefault.tsx', 'bindings', 2, expect.stringMatching(/useLabel.*React.*useContext/)],
				['Memo.tsx', 'bindings', 3, expect.stringMatching(/useLabel.*React.*useState/)],
				['Panel.tsx', 'bindings', 2, expect.stringMatching(/useLabel.*React.*useState/)],
				['Sibling.tsx', 'bindings', 2, expect.stringMatching(/useLabel.*React.*useState/)],
				['WithParam.tsx', 'bindings', 2, expect.stringMatching(/useLabel.*React.*useState/)],
			]);
			expect(files.find((f) => f.file === 'Catalog.tsx').code).toContain(
				'@octanejs/tanstack-query',
			);
			expect(fs.readFileSync(path.join(root, 'use-label.ts'), 'utf8')).toBe(helper);
		}
		// Each pass spawns a cold CLI process that analyzes the project.
	}, 30_000);

	it.each([false, true])(
		'reports direct retained React arrow hooks (projectTypes=%s)',
		async (projectTypes) => {
			const context =
				"import {createContext, useContext} from 'react'; const Context = createContext('value'); ";
			const samples = {
				Block:
					context +
					'export const useLabel = (): string => { const label = useContext(Context); return label; };',
				Concise: context + 'export const useLabel = () => useContext(Context);',
				Declared: context + 'export function useLabel() { return useContext(Context); }',
				Deferred: context + 'export const useLabel = () => () => useContext(Context);',
				Mutable: context + 'export let useLabel = () => useContext(Context);',
				Async: context + 'export const useLabel = async () => useContext(Context);',
				Optional: context + 'export const useLabel = () => useContext?.(Context);',
				Shadowed: context + 'export const useLabel = (useContext = 0) => useContext(Context);',
			};
			const files = {
				'tsconfig.json': JSON.stringify({
					compilerOptions: { strict: true, jsx: 'react-jsx', moduleResolution: 'bundler' },
				}),
			};
			for (const [name, helper] of Object.entries(samples)) {
				files['reader-' + name + '.ts'] = helper;
				files[name + '.tsx'] =
					`import {useLabel} from './reader-${name}'; export function Panel() { const label = useLabel(); return <output>{label}</output>; }`;
			}
			const root = project(files);
			fs.symlinkSync(
				path.join(REPO, 'packages/codemod/node_modules'),
				path.join(root, 'node_modules'),
				'dir',
			);
			const inputs = Object.keys(samples).map((name) => path.join(root, name + '.tsx'));
			const result = await runCodemod(inputs, {
				root,
				projectTypes,
				strong: true,
				verify: true,
				write: false,
			});
			const diagnosed = result.files.filter((item) =>
				item.notes.some(
					(note) =>
						note.rule === 'bindings' &&
						note.severity === 'error' &&
						note.message.includes("calls React's useContext"),
				),
			);
			expect(diagnosed.map((item) => item.file)).toEqual([
				'Block.tsx',
				'Concise.tsx',
				'Declared.tsx',
			]);
			for (const item of diagnosed) {
				expect(item.strong).toBe(true);
				expect(item.code).toContain("from './reader-");
			}
		},
	);

	it.each([false, true])(
		'reports retained local hooks before native component output (projectTypes=%s)',
		async (projectTypes) => {
			const helper = `import { useState } from 'react';
export function useLabel() { const [label] = useState('ready'); return label; }`;
			const imports = `import { useState as state } from 'react';
import { useLabel } from './use-label';
import { Label as ImportedLabel } from './Label';`;
			const panel = (prefix, output) => `${imports}
function Label({ label }: { label: string }) { return <b>{label}</b>; }
export function Panel({ initial = false }: { initial?: boolean }) {
	${prefix}
	const label = useLabel();
	return ${output};
}`;
			const root = project({
				'tsconfig.json': JSON.stringify({
					compilerOptions: { strict: true, jsx: 'react-jsx', moduleResolution: 'bundler' },
				}),
				'use-label.ts': helper,
				'throwing-value.ts': 'export const undefined = () => { throw new Error("unsafe"); };',
				'Label.tsx':
					'export function Label(props: { label: string }) { return <b>{props.label}</b>; }',
				'Local.tsx': panel('', '<Label label={label} />'),
				'Imported.tsx': panel('', '<ImportedLabel label={label} />'),
				'Fragment.tsx': panel('', '<><b>{label}</b></>'),
				'Conditional.tsx': panel('', '(initial ? (<Label label={label} />) : <b>{label}</b>)'),
				'ConditionalEmpty.tsx': panel('', 'initial ? null : <>{label}</>'),
				'ConditionalFalse.tsx': panel('', 'initial ? <b>{label}</b> : false'),
				'ConditionalAsserted.tsx': panel('', '(initial ? <b>{label}</b> : null) as any'),
				'ConditionalNonNull.tsx': panel('', '(initial ? <b>{label}</b> : null)!'),
				'ConditionalSatisfies.tsx': panel('', '(initial ? <b>{label}</b> : null) satisfies any'),
				'ConditionalWrappedArm.tsx': panel(
					'',
					'initial ? (<b>{label}</b> as any) : (null as null)',
				),
				'ConditionalDeferred.tsx': panel('', 'initial ? () => <b>{label}</b> : null'),
				'ConditionalTest.tsx': panel('', '(<b>{label}</b>) ? null : false'),
				'ConditionalValue.tsx': panel('', 'initial ? <b>{label}</b> : label'),
				'ConditionalReactOwned.tsx':
					"import { ReactCompat } from 'octane/react';\n" +
					panel('', 'initial ? <b>{label}</b> : null') +
					'\nexport function App() { return <ReactCompat><Panel/></ReactCompat>; }',
				'ConditionalEscape.tsx':
					panel('', 'initial ? <b>{label}</b> : null') + '\nexport const panels = [Panel];',
				'Memo.tsx':
					"import { memo } from 'react';\n" +
					panel('', '<Label label={label} />').replace(
						'function Panel(',
						'const Panel = memo(function Inner(',
					) +
					');',
				'Forward.tsx':
					"import { forwardRef } from 'react';\n" +
					panel('const [open] = state(false);', '<b aria-expanded={open}>{label}</b>').replace(
						'function Panel(',
						'const Panel = forwardRef(function Inner(',
					) +
					');',
				'State.tsx': panel('const [open] = state(false);', '<b aria-expanded={open}>{label}</b>'),
				'StateUndefined.tsx': panel('const [open] = state(undefined);', '<Label label={label} />'),
				'StateSigned.tsx': panel('const [open] = state(-1);', '<Label label={label} />'),
				'StateUnaryCall.tsx': panel('const [open] = state(-fail());', '<Label label={label} />'),
				'UndefinedArgument.tsx': panel('', '<Label label={label} />').replace(
					'useLabel()',
					'useLabel(undefined)',
				),
				'SignedArgument.tsx': panel('', '<Label label={label} />').replace(
					'useLabel()',
					'useLabel(+1)',
				),
				'ShadowedUndefined.tsx':
					'import { undefined } from "./throwing-value";\n' +
					panel('', '<Label label={label} />').replace('useLabel()', 'useLabel(undefined)'),
				'StateAndChild.tsx': panel(
					'const [open] = state(initial);',
					'<Label label={open ? "open" : label} />',
				),
				'SameDeclaration.tsx': panel('', '<Label label={open ? "open" : label} />').replace(
					'const label = useLabel();',
					'const [open] = state(false), label = useLabel();',
				),
				'StateBindingDefault.tsx': panel(
					'const [open = fail()] = state();',
					'<Label label={label} />',
				),
				'ThrowingInitializer.tsx': panel(
					"const [open] = state(() => { throw new Error('setup failed'); });",
					'<Label label={label} />',
				),
				'ThrowingArgument.tsx': panel('', '<Label label={label} />').replace(
					'useLabel()',
					"useLabel((() => { throw new Error('argument failed'); })())",
				),
				'Declared.tsx': panel('', '<Label label={label} />').replace(
					'const label = useLabel();',
					'declare const label = useLabel();',
				),
				'ReactOwned.tsx':
					"import { ReactCompat } from 'octane/react';\n" +
					panel('', '<Label label={label} />') +
					'\nexport function App() { return <ReactCompat><Panel/></ReactCompat>; }',
			});
			fs.symlinkSync(
				path.join(REPO, 'packages/codemod/node_modules'),
				path.join(root, 'node_modules'),
				'dir',
			);
			const paths = fs.readdirSync(root).filter((name) => name.endsWith('.tsx'));
			const options = { root, projectTypes, strong: true, verify: true };
			const input = paths.map((name) => path.join(root, name));
			const { files } = await runCodemod(input, { ...options, write: false });
			expect(
				files
					.filter((file) =>
						file.notes.some(
							(note) =>
								note.severity === 'error' &&
								note.message.includes(
									"The unchanged ./use-label export useLabel calls React's useState.",
								),
						),
					)
					.map((file) => file.file),
			).toEqual([
				'Conditional.tsx',
				'ConditionalAsserted.tsx',
				'ConditionalEmpty.tsx',
				'ConditionalFalse.tsx',
				'ConditionalNonNull.tsx',
				'ConditionalSatisfies.tsx',
				'ConditionalWrappedArm.tsx',
				'Forward.tsx',
				'Fragment.tsx',
				'Imported.tsx',
				'Local.tsx',
				'Memo.tsx',
				'SameDeclaration.tsx',
				'SignedArgument.tsx',
				'State.tsx',
				'StateAndChild.tsx',
				'StateSigned.tsx',
				'StateUndefined.tsx',
				'UndefinedArgument.tsx',
			]);
			expect(fs.existsSync(path.join(root, 'Local.tsx'))).toBe(true);
			expect(fs.existsSync(path.join(root, 'Local.tsrx'))).toBe(false);
		},
	);

	it.each([true, false])(
		'reports direct retained React effect hooks in native setup (projectTypes=%s)',
		async (projectTypes) => {
			const view = (name) => `import { ${name} } from './use-connection';
export function View({ onReady }: { onReady: () => void }) {
	const label = ${name}(onReady);
	return <p>{label}</p>;
}`;
			const owner = `import { useEffect as effect, useEffectEvent, useState } from 'react';
const connections = { getCurrent() { return { connect(callback) { callback(); } }; } };
function fail(): never { throw new Error('setup aborted'); }

export function useConnection(onReady: () => void) {
	const connection = connections.getCurrent();
	const onConnected = useEffectEvent(onReady);
	effect(() => connection.connect(onConnected), [connection]);
	return 'connected';
}
export function useFirst() {
	effect(() => {}, []);
	return 'first';
}
export function useReturnedEffect(onReady: () => void) {
	return effect(onReady, []);
}
export function useReturnedEvent(onReady: () => void) {
	const connection = connections.getCurrent();
	return (useEffectEvent(() => connection.connect(onReady)));
}
export function useReturnedValue(onReady: () => void) {
	const connection = connections.getCurrent();
	return connection;
	effect(onReady, []);
}
export function useBareReturn(onReady: () => void) {
	return;
	effect(onReady, []);
}
export function useThrowing() {
	const unused = fail();
	effect(() => {}, []);
	return 'throwing';
}
export function useStateFirst() {
	const [label] = useState('state');
	effect(() => {}, []);
	return label;
}
export function useDeferred(onReady: () => void) {
	const unused = () => useEffectEvent(onReady);
	return 'deferred';
}
export function useShadowed() {
	const effect = () => 'shadowed';
	const label = effect();
	return label;
}
export function useBranch(onReady: () => void) {
	if (!onReady) return 'skipped';
	effect(onReady, []);
	return 'branch';
}
export function useErased(onReady: () => void) {
	declare const onConnected = useEffectEvent(onReady);
	return 'erased';
}
export function useDefaultTDZ(onReady = next, next = false) {
	effect(() => {}, []);
	return 'default';
}
export function useReassigned(onReady: () => void) {
	let callback = useEffectEvent;
	callback = () => onReady;
	const next = callback(onReady);
	return 'reassigned';
}
export function useLaterInitializer(onReady: () => void) {
	const next = useEffectEvent(callback);
	const callback = onReady;
	return 'later initializer';
}`;
			const root = project({
				'tsconfig.json': JSON.stringify({
					compilerOptions: { strict: true, jsx: 'react-jsx', moduleResolution: 'bundler' },
				}),
				'use-connection.ts': owner,
				'Connection.tsx': view('useConnection'),
				'First.tsx': view('useFirst'),
				'ReturnedEffect.tsx': view('useReturnedEffect'),
				'ReturnedEvent.tsx': view('useReturnedEvent'),
				'ReturnedValue.tsx': view('useReturnedValue'),
				'BareReturn.tsx': view('useBareReturn'),
				'Throwing.tsx': view('useThrowing'),
				'StateFirst.tsx': view('useStateFirst'),
				'Deferred.tsx': view('useDeferred'),
				'Shadowed.tsx': view('useShadowed'),
				'Branch.tsx': view('useBranch'),
				'Erased.tsx': view('useErased'),
				'DefaultTDZ.tsx': view('useDefaultTDZ'),
				'Reassigned.tsx': view('useReassigned'),
				'LaterInitializer.tsx': view('useLaterInitializer'),
				'ReactOwned.tsx':
					"import { ReactCompat } from 'octane/react';\n" +
					view('useConnection') +
					'\nexport function App() { return <ReactCompat><View onReady={() => {}} /></ReactCompat>; }',
			});
			fs.symlinkSync(
				path.join(REPO, 'packages/codemod/node_modules'),
				path.join(root, 'node_modules'),
			);
			const { files } = await runCodemod(
				fs
					.readdirSync(root)
					.filter((file) => file.endsWith('.tsx'))
					.map((file) => path.join(root, file)),
				{ root, strong: true, projectTypes, verify: true, write: false },
			);
			const findings = files.flatMap((file) =>
				file.notes
					.filter(
						(note) =>
							note.rule === 'bindings' &&
							note.severity === 'error' &&
							note.message.includes("React's use"),
					)
					.map((note) => [file.file, /React's (use\w+)/.exec(note.message)?.[1]]),
			);
			expect(findings).toEqual([
				['Connection.tsx', 'useEffectEvent'],
				['First.tsx', 'useEffect'],
				['LaterInitializer.tsx', 'useEffectEvent'],
				['ReturnedEffect.tsx', 'useEffect'],
				['ReturnedEvent.tsx', 'useEffectEvent'],
				['StateFirst.tsx', 'useState'],
				['Throwing.tsx', 'useEffect'],
			]);
			expect(files.find((file) => file.file === 'Throwing.tsx').notes[0].message).toContain(
				"If setup reaches React's useEffect",
			);
			expect(files.find((file) => file.file === 'Connection.tsx').code).toContain(
				'./use-connection',
			);
			expect(fs.readFileSync(path.join(root, 'use-connection.ts'), 'utf8')).toBe(owner);
		},
	);

	it('reports an unchanged React context hook after ordinary component setup', async () => {
		const view = (setup, read = 'useObserver(fit)') => `import { useRef } from 'react';
import { useObserver } from './use-observer';
export function View({ hidden = false }: { hidden?: boolean }) {
	const node = useRef<HTMLElement | null>(null);
	const fit = () => { if (node.current) node.current.dataset.fit = 'yes'; };
	${setup}
	const observe = ${read};
	return <p ref={observe}>ready</p>;
}`;
		const hook = `import { createContext, useContext as readContext } from 'react';
const Observer = createContext(false);
export function useObserver(fit: () => void) {
	const enabled = readContext(Observer);
	return enabled ? fit : undefined;
}`;
		const root = project({
			'tsconfig.json': JSON.stringify({
				compilerOptions: { strict: true, jsx: 'react-jsx', moduleResolution: 'bundler' },
			}),
			'use-observer.ts': hook,
			'View.tsx': view('const width = 20;'),
			'Early.tsx': view('if (hidden) return null;'),
			'Disposal.tsx': view('using disposable = makeDisposable();'),
			'Deferred.tsx': view('', '() => useObserver(fit)'),
			'Getter.tsx': view(
				'const reader = { get fit() { return fit; } };',
				'useObserver(reader.fit)',
			),
			'Escaped.tsx': view('') + '\nexport const escaped = View;',
			'Unknown.tsx':
				view('') + '\nexport function Parent() { return <Unknown><View /></Unknown>; }',
			'Selected.tsx': view('').replace('./use-observer', './selected'),
			'selected.ts': hook,
		});
		fs.symlinkSync(
			path.join(REPO, 'packages/codemod/node_modules'),
			path.join(root, 'node_modules'),
		);
		const paths = fs
			.readdirSync(root)
			.filter((name) => name.endsWith('.tsx') || name === 'selected.ts');
		const { files } = await runCodemod(
			paths.map((file) => path.join(root, file)),
			{
				root,
				strong: true,
				projectTypes: true,
				verify: true,
				write: false,
			},
		);
		const blocked = files.flatMap((file) =>
			file.notes
				.filter(
					(note) =>
						note.rule === 'bindings' &&
						note.severity === 'error' &&
						note.message.includes("React's useContext"),
				)
				.map((note) => [file.file, note.line]),
		);
		expect(blocked).toEqual([['View.tsx', 7]]);
		expect(files.find((file) => file.file === 'View.tsx').code).toContain('./use-observer');
		expect(fs.readFileSync(path.join(root, 'use-observer.ts'), 'utf8')).toBe(hook);
	});

	it.each([true, false])(
		'reports a retained React Intl hook before native output (projectTypes=%s)',
		async (projectTypes) => {
			const owner = `import { useIntl as readIntl } from 'react-intl';
export function useLocale(enabled = true) {
	const intl = readIntl();
	return enabled ? intl.locale : 'en';
}`;
			const view = (file) => `import { useLocale } from './${file}';
export function View() {
	const locale = useLocale();
	return <b>{locale}</b>;
}`;
			const root = project({
				'tsconfig.json': JSON.stringify({
					compilerOptions: { strict: true, jsx: 'react-jsx', moduleResolution: 'bundler' },
				}),
				'owner.ts': owner,
				'pure.ts': "export function useLocale() { return 'en'; }",
				'selected.ts': owner,
				'erased.ts': owner.replace('const intl =', 'declare const intl ='),
				'shadowed.ts': owner.replace(
					'export function useLocale(enabled = true)',
					'export function useLocale(enabled = true, readIntl)',
				),
				'View.tsx': view('owner'),
				'Pure.tsx': view('pure'),
				'Selected.tsx': view('selected'),
				'Erased.tsx': view('erased'),
				'Shadowed.tsx': view('shadowed'),
			});
			fs.symlinkSync(
				path.join(REPO, 'packages/codemod/node_modules'),
				path.join(root, 'node_modules'),
			);
			const paths = [
				'View.tsx',
				'Pure.tsx',
				'Selected.tsx',
				'Erased.tsx',
				'Shadowed.tsx',
				'selected.ts',
			];
			const run = () =>
				runCodemod(
					paths.map((file) => path.join(root, file)),
					{
						root,
						strong: true,
						projectTypes,
						verify: true,
						write: false,
					},
				);
			const findings = (files) =>
				files.flatMap((file) =>
					file.notes
						.filter((note) => note.message.includes("calls React Intl's useIntl"))
						.map((note) => [file.file, note.line, note.severity]),
				);
			const { files } = await run();
			expect(findings(files)).toEqual([['View.tsx', 3, 'error']]);
			expect(files.find((file) => file.file === 'View.tsx')?.code).toContain('./owner');

			fs.writeFileSync(
				path.join(root, 'replacement.ts'),
				"export const useIntl = () => ({ locale: 'en' });",
			);
			fs.writeFileSync(
				path.join(root, 'tsconfig.json'),
				JSON.stringify({
					compilerOptions: {
						strict: true,
						jsx: 'react-jsx',
						moduleResolution: 'bundler',
						paths: { 'react-intl': ['./replacement.ts'] },
					},
				}),
			);
			expect(findings((await run()).files)).toEqual([]);
		},
	);

	it.each([
		['src/components/useIntl', 'module.exports = () => ({ locale: "en" });'],
		['lib/src/components/useIntl.mjs', 'export default () => ({ locale: "en" });'],
		['src/components/useIntl.js', 'module.exports.default = () => ({ locale: "en" });'],
		['node_modules/react/index.js', 'exports.useContext = () => ({ locale: "en" });'],
	])(
		'keeps the retained hook unclassified when %s changes the installed hook',
		async (shadow, code) => {
			const root = project({
				'tsconfig.json': JSON.stringify({
					compilerOptions: { strict: true, jsx: 'react-jsx', moduleResolution: 'bundler' },
				}),
				'owner.ts':
					"import { useIntl } from 'react-intl'; export function useLocale() { const intl = useIntl(); return intl.locale; }",
				'View.tsx':
					"import { useLocale } from './owner'; export function View() { const locale = useLocale(); return <b>{locale}</b>; }",
			});
			const installed = path.join(root, 'node_modules/react-intl');
			fs.cpSync(
				fs.realpathSync(path.join(REPO, 'packages/codemod/node_modules/react-intl')),
				installed,
				{
					recursive: true,
				},
			);
			for (const name of ['octane', 'react'])
				fs.symlinkSync(
					path.join(REPO, 'packages/codemod/node_modules', name),
					path.join(root, 'node_modules', name),
				);
			const reportsRetainedHook = async () => {
				const { files } = await runCodemod([path.join(root, 'View.tsx')], {
					root,
					strong: true,
					projectTypes: true,
					verify: true,
					write: false,
				});
				return files[0]?.notes.some((note) => note.message.includes("calls React Intl's useIntl"));
			};
			expect(await reportsRetainedHook()).toBe(true);
			const replacement = path.join(installed, shadow);
			fs.mkdirSync(path.dirname(replacement), { recursive: true });
			fs.writeFileSync(replacement, code);
			expect(await reportsRetainedHook()).toBe(false);
		},
	);

	it.each([true, false])(
		'advises on a retained private context helper (projectTypes=%s)',
		async (projectTypes) => {
			const imports = "import { createContext, useContext as readContext } from 'react';";
			const context = "const Theme = createContext('unset');";
			const helper = 'function readTheme() { const label = readContext(Theme); return label; }';
			const hook = 'export function useLabel() { return readTheme(); }';
			const owner = [
				imports,
				context,
				helper,
				hook,
				'export function useOtherLabel() { return readTheme(); }',
			].join('\n');
			const namespaceOwner = [
				"import * as React from 'react';",
				"import { createContext } from 'react';",
				context,
				helper.replace('readContext', 'React.useContext'),
				hook,
			].join('\n');
			const view = (file, call = 'useLabel()') => `import { useLabel } from './${file}';
export function View() { const label = ${call}; return <b>{label}</b>; }`;
			const consumer = (call, file = 'owner') => `import * as producer from './${file}';
export function View() { const label = ${call}; return <b>{label}</b>; }`;
			const localNamespace = namespaceOwner.replace(
				"import * as React from 'react';",
				"const React = { useContext() { return 'local'; } };",
			);
			const namespaceMembers = {
				NamespaceBracket: "React['useContext'](Theme)",
				NamespaceTemplate: 'React[`useContext`](Theme)',
				NamespaceUnicode: "React['use\\u0043ontext'](Theme)",
				NamespaceHex: "React['use\\x43ontext'](Theme)",
				NamespaceIdentityEscape: "React['use\\Context'](Theme)",
				NamespaceLineContinuation: "React['use\\\nContext'](Theme)",
				NamespaceBracketOptional: "React?.['useContext'](Theme)",
				NamespaceBracketOptionalCall: "React['useContext']?.(Theme)",
				NamespaceBracketDynamic: "React['use' + 'Context'](Theme)",
			};
			const files = {
				'tsconfig.json': JSON.stringify({
					compilerOptions: { strict: true, jsx: 'react-jsx', moduleResolution: 'bundler' },
				}),
				'owner.ts': owner,
				'View.tsx': view('owner'),
				'ConsumerBracket.tsx': consumer("producer['useLabel']()", 'owner.js'),
				'ConsumerDot.tsx': consumer('producer.useLabel()'),
				'ConsumerRepeated.tsx': consumer('producer.useLabel()') + '\nexport { producer };',
				'ConsumerMultiple.tsx': `import * as producer from './owner';
export function View() {
	const label = producer.useLabel();
	const other = producer['useOtherLabel']();
	const again = producer['useLabel']();
	return <b>{label}{other}{again}</b>;
}`,
				'ConsumerDynamic.tsx': consumer("producer['use' + 'Label']()"),
				'ConsumerOptionalMember.tsx': consumer('producer?.useLabel()'),
				'ConsumerOptionalCall.tsx': consumer('producer.useLabel?.()'),
				'ConsumerShadow.tsx': consumer('producer.useLabel()').replace(
					'function View()',
					'function View(producer: { useLabel(): string })',
				),
				'ConsumerPure.tsx': consumer('producer.useLabel()', 'pure'),
				'pure.ts': "export function useLabel() { return 'local'; }",
				'JsSpecifier.tsx': view('owner.js'),
				'CompetingJsSpecifier.tsx': view('competing.js'),
				'competing.ts': owner,
				'competing.js': "export function useLabel() { return 'other'; }",
				'hook-namespace.ts': namespaceOwner,
				'Namespace.tsx': view('hook-namespace'),
				...Object.fromEntries(
					Object.entries(namespaceMembers).flatMap(([name, member]) => {
						const file = `hook-${name}`;
						return [
							[`${file}.ts`, namespaceOwner.replace('React.useContext(Theme)', member)],
							[`${name}.tsx`, view(file)],
						];
					}),
				),
				'hook-namespace-type.ts': namespaceOwner.replace(
					'import * as React',
					'import type * as React',
				),
				'NamespaceType.tsx': view('hook-namespace-type'),
				'hook-namespace-optional.ts': namespaceOwner.replace(
					'React.useContext(',
					'React?.useContext(',
				),
				'NamespaceOptional.tsx': view('hook-namespace-optional'),
				'hook-namespace-fake.ts': localNamespace,
				'NamespaceFake.tsx': view('hook-namespace-fake'),
				'hook-namespace-bracket-shadow.ts': localNamespace.replace(
					'React.useContext(Theme)',
					"React['useContext'](Theme)",
				),
				'NamespaceBracketShadow.tsx': view('hook-namespace-bracket-shadow'),
				'Cycle.tsx': "import './early';\n" + view('owner'),
				'early.ts': "import { View } from './Cycle'; View();",
				'Optional.tsx': view('owner', 'useLabel?.()'),
				'Argument.tsx': view('owner', 'useLabel(fail())'),
				'Deferred.tsx': view('owner', '() => useLabel()'),
				'ErasedCaller.tsx': view('owner').replace('const label', 'declare const label'),
				'ReactOwned.tsx':
					"import { ReactCompat } from 'octane/react';\n" +
					view('owner') +
					'\nexport function Parent() { return <ReactCompat><View /></ReactCompat>; }',
				'hook-arrow.ts': owner.replace(helper, 'const readTheme = () => readContext(Theme);'),
				'Arrow.tsx': view('hook-arrow'),
				'hook-arrow-block.ts': owner.replace(
					helper,
					'const readTheme = () => { return readContext(Theme); };',
				),
				'ArrowBlock.tsx': view('hook-arrow-block'),
				'hook-arrow-block-optional.ts': owner.replace(
					helper,
					'const readTheme = () => { return readContext?.(Theme); };',
				),
				'ArrowBlockOptional.tsx': view('hook-arrow-block-optional'),
				'hook-arrow-block-early-exit.ts': owner.replace(
					helper,
					"const readTheme = () => { if (maySkip()) return 'local'; return readContext(Theme); };",
				),
				'ArrowBlockEarlyExit.tsx': view('hook-arrow-block-early-exit'),
				'hook-arrow-async.ts': owner.replace(
					helper,
					'const readTheme = async () => readContext(Theme);',
				),
				'ArrowAsync.tsx': view('hook-arrow-async'),
				'hook-arrow-conditional.ts': owner.replace(
					helper,
					'const readTheme = () => false ? readContext(Theme) : "local";',
				),
				'ArrowConditional.tsx': view('hook-arrow-conditional'),
				'hook-arrow-exported.ts':
					owner.replace(helper, 'const readTheme = () => readContext(Theme);') +
					'\nexport { readTheme };',
				'ArrowExported.tsx': view('hook-arrow-exported'),
				'hook-arrow-mutable.ts': owner.replace(
					helper,
					'let readTheme = () => readContext(Theme); readTheme = () => "local";',
				),
				'ArrowMutable.tsx': view('hook-arrow-mutable'),
				'hook-arrow-default.ts': owner.replace(
					helper,
					'const readTheme = (value = fail()) => readContext(Theme);',
				),
				'ArrowDefault.tsx': view('hook-arrow-default'),
				'hook-arrow-deferred.ts': owner.replace(
					helper,
					'const readTheme = () => () => readContext(Theme);',
				),
				'ArrowDeferred.tsx': view('hook-arrow-deferred'),
				'hook-arrow-shadowed.ts': owner
					.replace(helper, 'const readTheme = () => readContext(Theme);')
					.replace(
						hook,
						'export function useLabel() { return readTheme(); function readTheme() { return "local"; } }',
					),
				'ArrowShadowed.tsx': view('hook-arrow-shadowed'),
				'hook-default.ts': owner.replace('readTheme()', 'readTheme(value = fail())'),
				'Default.tsx': view('hook-default'),
				'hook-changed.ts': owner + '\nreadTheme = () => "different";',
				'Changed.tsx': view('hook-changed'),
				'hook-ambient.ts': owner.replace(context, 'declare const Theme: any;'),
				'Ambient.tsx': view('hook-ambient'),
				'hook-erased-read.ts': owner.replace(
					'const label = readContext',
					'declare const label = readContext',
				),
				'ErasedRead.tsx': view('hook-erased-read'),
				'hook-erased-helper.ts': owner.replace(
					'return readTheme();',
					"declare const label = readTheme(); return 'ok';",
				),
				'ErasedHelper.tsx': view('hook-erased-helper'),
				'hook-exported.ts': owner + '\nexport { readTheme };',
				'Exported.tsx': view('hook-exported'),
				'hook-direct.ts': owner.replace(
					hook,
					'export function useLabel() { return readContext(Theme); }',
				),
				'Direct.tsx': view('hook-direct'),
				'hook-selected.ts': owner,
				'Selected.tsx': view('hook-selected'),
			};
			const root = project(files);
			fs.symlinkSync(
				path.join(REPO, 'packages/codemod/node_modules'),
				path.join(root, 'node_modules'),
			);
			const inputs = Object.keys(files)
				.filter((file) => file.endsWith('.tsx') || file === 'hook-selected.ts')
				.sort();
			const result = await runCodemod(
				inputs.map((file) => path.join(root, file)),
				{
					root,
					strong: true,
					projectTypes,
					verify: true,
					write: false,
				},
			);
			const findings = result.files.flatMap((file) =>
				file.notes
					.filter((note) => note.rule === 'bindings' && note.message.includes("React's useContext"))
					.map((note) => [file.file, note.line, note.severity, note.message]),
			);
			expect(findings).toEqual([
				['Arrow.tsx', 2, 'warning', expect.stringContaining('after its module initializes')],
				['ArrowBlock.tsx', 2, 'warning', expect.stringContaining('after its module initializes')],
				[
					'ConsumerBracket.tsx',
					2,
					'warning',
					expect.stringContaining('the import resolves to its TypeScript source'),
				],
				['ConsumerDot.tsx', 2, 'warning', expect.stringContaining('after its module initializes')],
				['ConsumerMultiple.tsx', 3, 'warning', expect.stringContaining('export useLabel')],
				['ConsumerMultiple.tsx', 4, 'warning', expect.stringContaining('export useOtherLabel')],
				[
					'ConsumerRepeated.tsx',
					2,
					'warning',
					expect.stringContaining('after its module initializes'),
				],
				['Cycle.tsx', 3, 'warning', expect.stringContaining('after its module initializes')],
				[
					'Direct.tsx',
					2,
					'error',
					expect.stringContaining("export useLabel calls React's useContext"),
				],
				[
					'JsSpecifier.tsx',
					2,
					'warning',
					expect.stringContaining('the import resolves to its TypeScript source'),
				],
				['Namespace.tsx', 2, 'warning', expect.stringContaining('after its module initializes')],
				[
					'NamespaceBracket.tsx',
					2,
					'warning',
					expect.stringContaining('after its module initializes'),
				],
				['NamespaceHex.tsx', 2, 'warning', expect.stringContaining('after its module initializes')],
				[
					'NamespaceIdentityEscape.tsx',
					2,
					'warning',
					expect.stringContaining('after its module initializes'),
				],
				[
					'NamespaceLineContinuation.tsx',
					2,
					'warning',
					expect.stringContaining('after its module initializes'),
				],
				[
					'NamespaceTemplate.tsx',
					2,
					'warning',
					expect.stringContaining('after its module initializes'),
				],
				[
					'NamespaceUnicode.tsx',
					2,
					'warning',
					expect.stringContaining('after its module initializes'),
				],
				['View.tsx', 2, 'warning', expect.stringContaining('after its module initializes')],
			]);
			for (const name of ['Cycle.tsx', 'JsSpecifier.tsx', 'View.tsx']) {
				const resultFile = result.files.find((file) => file.file === name);
				expect(resultFile.strong).toBe(true);
				expect(resultFile.code).toContain(
					name === 'JsSpecifier.tsx' ? "from './owner.js'" : "from './owner'",
				);
			}
			expect(fs.readFileSync(path.join(root, 'owner.ts'), 'utf8')).toBe(owner);
		},
	);

	it('reports an unchanged JSX component directly rendered by a native template', async () => {
		const leaf = `import { useId } from 'react';
export function Leaf(props: { label: string }) { return <Surface {...props} />; }
function Surface({ label }: { label: string }) {
	const id = useId();
	return <button id={id}>{label}</button>;
}`;
		const app = (module = './leaf') => `import { Leaf } from '${module}';
export function App() { return <main><Leaf label="Ready" /></main>; }`;
		const root = project({
			'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler"}}',
			'leaf.tsx': leaf,
			'default-leaf.tsx': `export default function Leaf({ label }: { label: string }) { return <button>{label}</button>; }`,
			'default-wrapper.tsx': leaf.replace('export function Leaf', 'export default function Leaf'),
			'anonymous-wrapper.tsx': leaf.replace('export function Leaf', 'export default function'),
			'ambiguous.tsx': leaf,
			'ambiguous.tsrx': 'export function Leaf() @{ <button>Native</button> }',
			'native.tsx': '/** @jsxImportSource octane */\n' + leaf.replace("'react'", "'octane'"),
			'App.tsx': app(),
			'Explicit.tsx': app('./leaf.tsx'),
			'Default.tsx': app('./default-leaf').replace('import { Leaf }', 'import Leaf'),
			'DefaultWrapper.tsx': app('./default-wrapper').replace('import { Leaf }', 'import Leaf'),
			'AnonymousWrapper.tsx': app('./anonymous-wrapper').replace('import { Leaf }', 'import Leaf'),
			'Native.tsx': app('./native'),
			'Ambiguous.tsx': app('./ambiguous'),
			'Host.tsx': `import { ReactCompat } from 'octane/react';
import { Leaf } from './leaf';
export function App() { return <ReactCompat component={Leaf} props={{label: 'Ready'}} />; }`,
		});
		fs.symlinkSync(
			path.join(import.meta.dirname, '../node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const inputs = [
			'AnonymousWrapper.tsx',
			'App.tsx',
			'Default.tsx',
			'DefaultWrapper.tsx',
			'Explicit.tsx',
			'Native.tsx',
			'Host.tsx',
			'Ambiguous.tsx',
		].map((file) => path.join(root, file));
		for (const projectTypes of [true, false]) {
			const options = { root, strong: true, write: false, projectTypes };
			const result = await runCodemod(inputs, options);
			const matches = result.files.flatMap((file) =>
				file.notes
					.filter((note) => note.rule === 'retained-react-component')
					.map((note) => [file.file, note.severity, note.line]),
			);
			expect(matches.sort()).toEqual([
				['AnonymousWrapper.tsx', 'warning', 2],
				['App.tsx', 'warning', 2],
				['Default.tsx', 'warning', 2],
				['DefaultWrapper.tsx', 'warning', 2],
				['Explicit.tsx', 'warning', 2],
			]);
			const selected = await runCodemod(
				[
					...inputs,
					...['leaf.tsx', 'default-leaf.tsx', 'default-wrapper.tsx', 'anonymous-wrapper.tsx'].map(
						(file) => path.join(root, file),
					),
				],
				options,
			);
			expect(selected.files.flatMap((file) => file.notes)).not.toContainEqual(
				expect.objectContaining({ rule: 'retained-react-component' }),
			);
		}
	});

	it('reports an unchanged React hook component passed to a migrated React DOM root', async () => {
		const app = (module = './leaf') => `import * as ReactDOM from 'react-dom/client';
import { Leaf } from '${module}';
export function mount(container: HTMLElement, label: string) {
	const root = ReactDOM.createRoot(container);
	root.render(<Leaf label={label} />);
	return () => root.unmount();
}
export function Native() { return <b>native</b>; }`;
		const leaf = `import { createElement, useState } from 'react';
export function Leaf(props: { label: string }) {
	const [label] = useState(props.label);
	return createElement('i', null, label);
}`;
		const root = project({
			'tsconfig.json':
				'{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler","strict":true,"paths":{"@example/package/react":["./leaf.ts"]}}}',
			'leaf.ts': leaf,
			'Namespace.tsx': app(),
			'Quoted.tsx': app().replace('<Leaf label={label} />', '<Leaf label="A &amp; B" />'),
			'Spread.tsx': app().replace('<Leaf label={label} />', '<Leaf {...{ label }} />'),
			'SpreadIsland.tsx': app('@example/package/react').replace(
				'<Leaf label={label} />',
				'<Leaf {...{ label }} />',
			),
			'Named.tsx': app()
				.replace('* as ReactDOM', '{ createRoot as createReactRoot }')
				.replace('ReactDOM.createRoot', 'createReactRoot'),
			'Inline.tsx': app().replace(
				'const root = ReactDOM.createRoot(container);\n\troot.render(<Leaf label={label} />);\n\treturn () => root.unmount();',
				'ReactDOM.createRoot(container).render(<Leaf label={label} />);',
			),
			'TopLevel.tsx': `import * as ReactDOM from 'react-dom/client';
import { Leaf } from './leaf';
const root = ReactDOM.createRoot(document.body);
root.render(<Leaf label="label" />);`,
			'ExportedRoot.tsx': `import * as ReactDOM from 'react-dom/client';
import { Leaf } from './leaf';
export const root = ReactDOM.createRoot(document.body);
root.render(<Leaf label="label" />);`,
			'DefaultObject.tsx': app()
				.replace('* as ReactDOM', 'ReactDOM')
				.replace(
					'\nexport function mount',
					'\nReactDOM.createRoot = () => ({ render() {}, unmount() {} });\nexport function mount',
				),
			'Assigned.tsx': app().replace(
				'\n\troot.render(',
				'\n\troot.render = () => {};\n\troot.render(',
			),
			'Escaped.tsx': app()
				.replace('label: string) {', 'label: string, observe: (root: ReactDOM.Root) => void) {')
				.replace('\n\troot.render(', '\n\tobserve(root);\n\troot.render('),
			'Shadow.tsx': app().replace(
				'label: string) {',
				"label: string, ReactDOM: typeof import('react-dom/client')) {",
			),
			'Arrow.tsx': app('./arrow-leaf'),
			'arrow-leaf.ts': leaf
				.replace('export function Leaf(', 'export const Leaf = (')
				.replace(') {', ') => {'),
			'UnselectedNative.tsx': app('./native.tsrx'),
			'native.tsrx': 'export function Leaf({label}: { label: string }) @{ <i>{label}</i> }',
			'Selected.tsx': app('./selected-leaf'),
			'selected-leaf.ts': leaf,
			'Renamed.tsx': app('./renamed-leaf'),
			'renamed-leaf.tsx': leaf.replace("createElement('i', null, label)", '<i>{label}</i>'),
		});
		fs.symlinkSync(
			path.join(import.meta.dirname, '../node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const selected = fs
			.readdirSync(root)
			.filter((f) => f.endsWith('.tsx') || f === 'selected-leaf.ts');
		const { files } = await runCodemod(
			selected.map((file) => path.join(root, file)),
			{ root, strong: true, verify: true, projectTypes: true, write: false },
		);
		const blocked = files.flatMap((file) =>
			file.notes
				.filter((note) => note.rule === 'root-render' && note.severity === 'error')
				.map((note) => [file.file, note.line, note.message]),
		);
		const message = expect.stringMatching(/Leaf.*React.*useState/);
		expect(blocked).toEqual([
			['Arrow.tsx', 5, message],
			['Inline.tsx', 4, message],
			['Named.tsx', 5, message],
			['Namespace.tsx', 5, message],
			['Quoted.tsx', 5, message],
			['Spread.tsx', 5, message],
			['TopLevel.tsx', 4, message],
		]);
		const namespace = files.find((f) => f.file === 'Namespace.tsx');
		expect(namespace.strong).toBe(true);
		expect(namespace.diagnostics).toEqual([]);
		expect(namespace.code).toContain('root.render(Leaf, { label: label })');
		expect(files.find((f) => f.file === 'SpreadIsland.tsx').rules['react-compat']).toBe(1);
		expect(files.find((f) => f.file === 'Renamed.tsx').code).toContain('./renamed-leaf.tsrx');
	});

	it('shares a stateless external store with unchanged React callers', async () => {
		const wrapper = `import { useSyncExternalStore as useStore } from 'react';
import { subscribe, read } from './attribute-store';
export function useValue() { return useStore(subscribe, read, server); }
function server() { return null; }`;
		const consumer = `import { useValue as useAttribute } from './.store/use-value';
type Snapshot = ReturnType<typeof useAttribute>;
export function Pane() { const value: Snapshot = useAttribute(); return <p>{value === null ? 'server' : value ? 'on' : 'off'}</p>; }`;
		const withRefs = `import { useRef as emptyRef } from 'react';\n${consumer.replace(
			'const value:',
			'const first=emptyRef(null); const second=emptyRef(null); const value:',
		)}`;
		const root = project({
			'package.json': '{"type":"module"}',
			'tsconfig.json':
				'{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler","strict":true}}',
			'.store/attribute-store.ts': `export function read() { return document.documentElement.dataset.label === 'on'; }
export function subscribe(listener: () => void) {
	const observer = new MutationObserver(listener);
	observer.observe(document.documentElement, {attributes:true, attributeFilter:['data-label']});
	return () => observer.disconnect();
}`,
			'other-ref.ts': "export { useRef } from 'react';",
			'.store/use-value.ts': wrapper,
			'Pane.tsx': consumer,
			'Other.tsx': withRefs.replace('function Pane', 'function Other'),
			'Unchanged.tsx': consumer.replace('function Pane', 'function Unchanged'),
			'Mixed.tsx': consumer + '\nexport function ReactValue() { return useAttribute(); }',
		});
		fs.symlinkSync(
			path.join(REPO, 'packages/codemod/node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const inputs = ['Pane.tsx', 'Other.tsx'].map((name) => path.join(root, name));
		const expectBlocked = async (files, hook = 'useSyncExternalStore') => {
			const preview = await runCodemod(files, { root, strong: true, write: false });
			expect(preview.files.some((file) => file.file.endsWith('.octane.tsrx'))).toBe(false);
			expect(preview.files[0].notes).toContainEqual(
				expect.objectContaining({
					severity: 'error',
					message: expect.stringContaining(`calls React's ${hook}`),
				}),
			);
		};
		await expectBlocked([path.join(root, 'Mixed.tsx')]);
		for (const source of [
			withRefs.replace('emptyRef(null)', 'emptyRef(Math.random())'),
			withRefs.replace('const first', 'let first'),
			withRefs.replace('const first', 'await using first'),
			withRefs.replace('const value:', 'using value:'),
			withRefs.replace('const value:', 'const earlier = Math.random(), value:'),
			withRefs.replace("from 'react'", "from './other-ref'"),
		]) {
			const file = path.join(root, 'Unproved.tsx');
			fs.writeFileSync(file, source);
			const preview = await runCodemod([file], { root, strong: true, write: false });
			expect(preview.files[0].code).toContain("from './.store/use-value'");
			expect(preview.files[0].notes.filter((note) => note.rule === 'bindings')).toEqual([]);
		}

		// These hosts expose an unchanged React hook, but do not prove every call can share a native sidecar.
		const diagnosticOnly = path.join(root, 'DiagnosticOnly.tsx');
		for (const source of [
			consumer.replace('function Pane()', 'const Pane = () =>'),
			consumer + '\nexport function Sibling() { return <Pane/>; }',
			consumer.replace('const value:', 'const before = 1; const value:'),
		]) {
			fs.writeFileSync(diagnosticOnly, source);
			await expectBlocked([diagnosticOnly]);
		}

		const shadow = path.join(root, 'shadow');
		const localReact = path.join(root, 'local-react');
		fs.mkdirSync(path.join(shadow, 'node_modules'), { recursive: true });
		fs.mkdirSync(localReact);
		fs.writeFileSync(
			path.join(localReact, 'package.json'),
			'{"name":"react","version":"19.2.0","types":"./index.d.ts"}',
		);
		fs.writeFileSync(
			path.join(localReact, 'index.d.ts'),
			'export declare function useRef(value: null): { current: null };',
		);
		fs.symlinkSync(localReact, path.join(shadow, 'node_modules/react'), 'dir');
		const shadowed = path.join(shadow, 'View.tsx');
		fs.writeFileSync(shadowed, withRefs.replace('./.store/use-value', '../.store/use-value'));
		const preview = await runCodemod([shadowed], { root, strong: true, write: false });
		expect(preview.files[0].code).toContain("from '../.store/use-value'");
		expect(preview.files.some((file) => file.file.endsWith('.octane.tsrx'))).toBe(false);
		for (const alias of ['readAttribute', 'use3Value', 'useContext', 'use']) {
			const input = path.join(root, 'Alias.tsx');
			fs.writeFileSync(input, consumer.replaceAll('useAttribute', alias));
			await expectBlocked([input]);
			fs.writeFileSync(input, withRefs.replaceAll('useAttribute', alias));
			await expectBlocked([input]);
		}
		const leaf = path.join(root, '.store/attribute-store.ts');
		const source = fs.readFileSync(leaf, 'utf8');
		fs.writeFileSync(
			leaf,
			source.replace("document.documentElement.dataset.label === 'on'", 'document.documentElement'),
		);
		await expectBlocked([inputs[0]]);
		await expectBlocked([inputs[1]]);
		fs.writeFileSync(leaf, "import { Fragment } from 'react';\n" + source);
		await expectBlocked([inputs[0]]);
		fs.writeFileSync(leaf, source);
		const occupied = path.join(root, '.store/use-value.octane.tsrx');
		fs.writeFileSync(occupied, 'export const custom = true;');
		await expectBlocked([inputs[0]]);
		await expectBlocked([inputs[1]]);
		expect(fs.readFileSync(occupied, 'utf8')).toBe('export const custom = true;');
		fs.rmSync(occupied);
		const hookFile = path.join(root, '.store/use-value.ts');
		fs.writeFileSync(
			hookFile,
			"import { useState } from 'react'; export function useValue() { const [value] = useState(false); return value; }",
		);
		await expectBlocked([inputs[1]], 'useState');
		fs.writeFileSync(hookFile, wrapper);

		const legacyPath = path.join(root, '.store/use-value.octane.ts');
		const legacy = wrapper.replace("from 'react'", "from 'octane'");
		fs.writeFileSync(legacyPath, legacy);
		const migrated = await runCodemod(inputs, { root, strong: true });
		for (const input of ['Pane.tsx', 'Other.tsx']) {
			const file = migrated.files.find((result) => result.file === input);
			expect(file?.strong).toBe(true);
			expect(file.code).toContain("from './.store/use-value.octane.tsrx'");
			expect([...file.notes, ...file.diagnostics].filter((n) => n.severity === 'error')).toEqual(
				[],
			);
		}
		expect(fs.readFileSync(hookFile, 'utf8')).toBe(wrapper);
		expect(fs.readFileSync(path.join(root, 'Unchanged.tsx'), 'utf8')).toBe(
			consumer.replace('function Pane', 'function Unchanged'),
		);
		expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacy);
		expect(migrated.files.filter((file) => file.file.endsWith('.octane.tsrx'))).toHaveLength(1);
		const reused = await runCodemod([path.join(root, 'Unchanged.tsx')], {
			root,
			strong: true,
			write: false,
		});
		expect(reused.files[0].code).toContain("from './.store/use-value.octane.tsrx'");
		expect(reused.files.some((file) => file.file.endsWith('.octane.tsrx'))).toBe(false);

		const entry = `import { Pane } from './Pane.tsrx';
import { renderToStaticMarkup } from 'octane/server';
export const render = () => renderToStaticMarkup(Pane, {}).html;`;
		const bundled = await bundleRuntime(root, 'server', entry);
		expect(bundled.render()).toBe('<p>server</p>');

		fs.writeFileSync(path.join(root, 'entry.ts'), entry);
		const { createServer } = await import('vite');
		const { octane } = await import('octane/compiler/vite');
		const server = await createServer({
			root,
			configFile: false,
			logLevel: 'silent',
			server: { middlewareMode: true, hmr: false },
			plugins: [octane({ hmr: false, requireDirective: true })],
		});
		try {
			const { render } = await server.ssrLoadModule('/entry.ts');
			expect(render()).toBe('<p>server</p>');
		} finally {
			await server.close();
		}
	}, 30_000);

	it('recognizes a local hook selected for an in-place rewrite through a symlink', async () => {
		const root = project({
			'Panel.tsx':
				"import {useLabel} from './use-label'; export function Panel(){const label=useLabel(); return <b>{label}</b>}",
			'use-label.ts':
				"import {useState} from 'react'; export function useLabel(){const [label]=useState('ready'); return label}",
		});
		fs.symlinkSync(
			path.join(REPO, 'packages/codemod/node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const selected = path.join(root, 'alias.ts');
		fs.symlinkSync('use-label.ts', selected);
		const { files } = await runCodemod([path.join(root, 'Panel.tsx'), selected], {
			root,
			strong: true,
			write: true,
		});
		expect(
			files.find((f) => f.file === 'Panel.tsx').notes.filter((n) => n.severity === 'error'),
		).toEqual([]);
		expect(fs.readFileSync(path.join(root, 'use-label.ts'), 'utf8')).toMatch(/from ['"]octane['"]/);
	});

	it('preserves mapped children passed to an imported inspection component under Vite', async () => {
		const root = project({
			'package.json': '{"type":"module"}',
			'Group.tsx': `import { Children, isValidElement, type ReactNode } from 'react';
function hasBadges(nodes: ReactNode) {
	const badges = Children.toArray(nodes).filter(isValidElement<{className?: string}>);
	return badges.length > 0 && badges.every(b => b.props.className === 'badge');
}
function Group({ children }: {children: ReactNode}) {
	return <section data-matches={String(hasBadges(children))}>{children}</section>;
}
export { Group as BadgeGroup };`,
			'App.tsx': `import { BadgeGroup as Panel } from './Group';
export function App({ rows }: { rows: string[] }) {
	return <Panel>{rows.map((label, i) => <b key={i} className={label}>{label}</b>)}</Panel>;
}
export function Other({ Panel, rows }) {
	return <Panel>{[...rows].map(label => <b key={label}>{label}</b>)}</Panel>;
}`,
		});
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		const { files } = await runCodemod([root], { write: false, strong: true });
		for (const file of files) fs.writeFileSync(path.join(root, file.output), file.code);
		const caller = files.find((file) => file.output === 'App.tsrx').code;
		expect(caller.split('export function Other')[1]).toContain('@for');
		fs.writeFileSync(
			path.join(root, 'entry.ts'),
			`import { App } from './App.tsrx';
import { renderToStaticMarkup } from 'octane/server';
export const render = (rows: string[]) => renderToStaticMarkup(App, {rows}).html;`,
		);
		const { createServer } = await import('vite');
		const { octane } = await import('octane/compiler/vite');
		const server = await createServer({
			root,
			cacheDir: path.join(root, '.vite'),
			configFile: false,
			logLevel: 'silent',
			server: { middlewareMode: true, hmr: false },
			plugins: [octane({ hmr: false })],
		});
		try {
			const { render } = await server.ssrLoadModule('/entry.ts');
			expect(render(['badge', 'badge'])).toContain('data-matches="true"');
			expect(render(['badge', 'plain'])).toContain('data-matches="false"');
			expect(render([])).toContain('data-matches="false"');
		} finally {
			await server.close();
		}
	}, 30_000);

	it('evaluates mapped React JSX props and children before the key', async () => {
		const root = project({
			'package.json': '{"type":"module"}',
			'tsconfig.json':
				'{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler","strict":true}}',
			'List.tsx': `import { useId } from 'react';
type Row = { readonly id: string; attr(): string; child(): string };
function Cell({before, after, children}: { before: string; after: string; children: string }) {
	return <span id={useId()} data-before={before} data-after={after}>{children}</span>;
}
export function List({rows}: { rows: Row[] }) {
	return <main>{[...rows].map(row => <Cell before={row.attr()} key={row.id} after={row.attr()}>
		{row.child()}
	</Cell>)}</main>;
}
export function Host({rows}: { rows: Row[] }) {
	return <main>{rows.map(row => <span data-before={row.attr()} key={row.id} data-after={row.attr()}>{row.child()}</span>)}</main>;
}`,
		});
		fs.symlinkSync(
			path.join(import.meta.dirname, '../node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const source = path.join(root, 'List.tsx');
		const [file] = (
			await runCodemod([source], {
				root,
				strong: true,
				verify: true,
				projectTypes: true,
				write: false,
			})
		).files;
		const original = await bundleRuntime(root, 'server', "export { List, Host } from './List.tsx'");
		const migrated = loadCompiledFixtureSource(file.code, { id: file.output, mode: 'server' });
		const observe = (render) => {
			const trace = [];
			let last = '-';
			const rows = ['a', 'b'].map((id) => ({
				get id() {
					trace.push('key ' + id);
					return (last = id);
				},
				attr() {
					trace.push('prop ' + last);
					return last;
				},
				child() {
					trace.push('child ' + last);
					return last;
				},
			}));
			const dom = new JSDOM(render(rows));
			return {
				trace,
				spans: [...dom.window.document.querySelectorAll('span')].map((span) => [
					span.dataset.before,
					span.dataset.after,
					span.textContent,
				]),
			};
		};
		for (const name of ['List', 'Host']) {
			const react = observe((rows) => renderReact(reactElement(original[name], { rows })));
			expect(react.spans).toEqual([
				['-', '-', '-'],
				['a', 'a', 'a'],
			]);
			expect(observe((rows) => renderToStaticMarkup(migrated[name], { rows }).html)).toEqual(react);
		}
		expect(file.strong).toBe(false);
		expect(
			file.notes.filter(
				({ rule, message }) => rule === 'template-for' && message.includes('override .map()'),
			),
		).toEqual([expect.objectContaining({ severity: 'error' })]);

		for (const config of ['"jsx":"react"', '"jsx":"react-jsx","jsxImportSource":"other"']) {
			fs.writeFileSync(path.join(root, 'tsconfig.json'), '{"compilerOptions":{' + config + '}}');
			const [unknown] = (
				await runCodemod([source], { root, strong: true, verify: true, write: false })
			).files;
			expect(unknown.strong).toBe(false);
			expect(unknown.notes).toContainEqual(
				expect.objectContaining({ rule: 'template-for', severity: 'error' }),
			);
		}
	});

	it('renders retained ordered JSX maps in conditional directive arms', async () => {
		const rows = "['a', 'b'].map(label => <li key={key(label)}>{read(label)}</li>)";
		const branches = {
			And: `show && ${rows}`,
			Then: `show ? ${rows} : <li>empty</li>`,
			Else: `show ? <li>empty</li> : ${rows}`,
		};
		const root = project({
			'package.json': '{"type":"module"}',
			'tsconfig.json':
				'{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler","strict":true}}',
			'List.tsx': Object.entries(branches)
				.map(([name, branch]) => {
					return `export function ${name}({show, trace}: {show: boolean; trace: string[]}) {
	function key(label: string) { trace.push('key:' + label); return label; }
	function read(label: string) { trace.push('prop:' + label); return label + '!'; }
	return <ul>{${branch}}</ul>;
}`;
				})
				.join('\n'),
		});
		fs.symlinkSync(
			path.join(import.meta.dirname, '../node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const [file] = (
			await runCodemod([root], { write: false, strong: true, verify: true, projectTypes: true })
		).files;
		expect(file.diagnostics.filter(({ severity }) => severity === 'error')).toEqual([]);
		const original = await bundleRuntime(root, 'server', "export * from './List.tsx'");
		const migrated = loadCompiledFixtureSource(file.code, { id: file.output, mode: 'server' });

		for (const name of Object.keys(branches)) {
			for (const show of [true, false]) {
				const trace = [];
				const react = renderReact(reactElement(original[name], { show, trace }));
				const nativeTrace = [];
				const native = renderToStaticMarkup(migrated[name], { show, trace: nativeTrace }).html;
				expect(new JSDOM(native).window.document.body.textContent).toBe(
					new JSDOM(react).window.document.body.textContent,
				);
				expect(nativeTrace).toEqual(trace);
				if (show === (name !== 'Else')) {
					expect(trace).toEqual(['prop:a', 'key:a', 'prop:b', 'key:b']);
				}
			}
		}
	});

	it.each([false, true])(
		'blocks writable map rows before writing (project types %s)',
		async (projectTypes) => {
			const writable = '[1,2].map((item, i) => <li key={item}>{i++}</li>)';
			const sources = {
				'package.json': '{"name":"app","type":"module"}',
				'tsconfig.json':
					'{"compilerOptions":{"strict":true,"jsx":"react-jsx","moduleResolution":"bundler"}}',
				'index.html': '<script type="module" src="./First.tsx"></script>',
				'First.tsx':
					"import { FormattedMessage } from 'react-intl'; export const First = () => <p><FormattedMessage id='x' defaultMessage='x' /></p>;",
				'Caller.tsx': "import { List } from './List.tsx'; export const Caller = () => <List />;",
				'List.tsx': `export const List = () => <ul>{${writable}}</ul>;`,
				'Binding.tsx':
					'export const Binding = () => <ul>{[{id:1},{id:2}].map(({id}) => <li key={0}>{id++}</li>)}</ul>;',
				'Typed.tsx': `import type { Visible } from './type'; export const Typed = ({show}: {show: Visible}) => <ul>{show && (show && ${writable})}</ul>;`,
				'Control.tsx':
					'export const Control = () => <ul>{[1,2].map(item => <li key={0}>{item++}</li>)}</ul>;',
				'Member.tsx':
					'export const Member = () => <ul>{[{eval:1},{eval:2}].map((item,i) => <li key={0}>{item.eval}{i}</li>)}</ul>;',
				'Eval.tsx':
					"export const Eval = () => <ul>{[1,2].map((item,i) => <li key={0}>{eval('i++')}</li>)}</ul>;",
				'type.ts': 'export type Visible = boolean;',
			};
			const root = project(sources);
			fs.symlinkSync(
				path.join(import.meta.dirname, '../node_modules'),
				path.join(root, 'node_modules'),
				'dir',
			);
			const selected = Object.keys(sources)
				.filter((file) => file.endsWith('.tsx'))
				.map((file) => path.join(root, file));
			const opts = { root, projectTypes, verify: false };
			const blocked = expect.objectContaining({ rule: 'map-parameter-write', severity: 'error' });
			const preview = await runCodemod(selected, { ...opts, write: false });
			const byFile = new Map(preview.files.map((file) => [file.file, file]));
			for (const file of [
				'List.tsx',
				'Binding.tsx',
				'Eval.tsx',
				...(projectTypes ? ['Typed.tsx'] : []),
			]) {
				expect(byFile.get(file)).toMatchObject({
					output: file.replace('.tsx', '.tsrx'),
					code: expect.stringContaining('@for'),
					notes: [blocked],
				});
			}
			for (const file of ['Control.tsx', 'Member.tsx']) {
				expect(byFile.get(file).notes).toEqual([]);
				expect(byFile.get(file).code).toContain('@for');
			}
			if (!projectTypes) {
				expect(byFile.get('Typed.tsx').notes).toEqual([]);
				expect(byFile.get('Typed.tsx').code).toContain('.map(');
			}
			expect(byFile.get('Caller.tsx').code).toContain('./List.tsrx');
			expect(preview.files.filter((file) => file.rules['react-intl-adapter'])).toHaveLength(1);
			const result = await runCodemod(selected, opts);
			expect(result.files).toEqual([
				expect.objectContaining({
					file: 'List.tsx',
					output: 'List.tsx',
					code: sources['List.tsx'],
					changed: false,
					notes: [blocked],
				}),
			]);
			expect(fs.readdirSync(root).sort()).toEqual([...Object.keys(sources), 'node_modules'].sort());
			for (const [file, code] of Object.entries(sources))
				expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(code);
		},
	);

	it.each([false, true])(
		'blocks earlier map bindings that read the later index (project types %s)',
		async (projectTypes) => {
			const direct =
				'[{id:1},{id:2}].map(({id,label=(index as number)},index) => <li key={id}>{label}</li>)';
			/** @param {string} list */
			const source = (list) => `export const View = () => <ul>{${list}}</ul>;`;
			const originals = {
				'package.json': '{"name":"app","type":"module"}',
				'tsconfig.json':
					'{"compilerOptions":{"strict":true,"jsx":"react-jsx","moduleResolution":"bundler"}}',
				'index.html': '<script type="module" src="./First.tsx"></script>',
				'First.tsx': 'export const First = () => <p/>;',
				'Caller.tsx': "import { View } from './List.tsx'; export const Caller = () => <View/>;",
				'List.tsx': source(direct),
				'Plus.tsx': source(direct.replace('(index as number)', '(index as number) + 1')),
				'Typeof.tsx': source(direct.replace('(index as number)', 'typeof index')),
				'Call.tsx': source(direct.replace('(index as number)', 'String(index)')),
				'LaterArg.tsx': source(direct.replace('(index as number)', 'String(0, index)')),
				'Callee.tsx': source(direct.replace('(index as number)', '(index as any)?.()')),
				'ImmediateArrow.tsx': source(direct.replace('(index as number)', '(() => index)()')),
				'ImmediateArrowShadow.tsx': source(
					direct.replace('(index as number)', '((index = 7) => index)()'),
				),
				'ImmediateArrowThrowingArg.tsx': source(
					direct.replace('(index as number)', '(() => index)(fail())'),
				),
				'Product.tsx': source(direct.replace('(index as number)', '2 * (index as number)')),
				'Unary.tsx': source(direct.replace('(index as number)', '-index')),
				'Bitwise.tsx': source(direct.replace('(index as number)', '0 | index')),
				'Template.tsx': source(direct.replace('(index as number)', '`row ${index}`')),
				'TemplateLiteralPrefix.tsx': source(
					direct.replace('(index as number)', '`row ${"prefix"} ${null} ${7n} ${index}`'),
				),
				'TemplateCoercionPrefix.tsx': source(
					direct.replace('(index as number)', '`row ${{ __proto__: null }} ${index}`'),
				),
				'TemplateThrowingPrefix.tsx': source(
					direct.replace('(index as number)', '`row ${fail()} ${index}`'),
				),
				'TemplateDeferred.tsx': source(direct.replace('(index as number)', '`row ${() => index}`')),
				'Optional.tsx': source(direct.replace('(index as number)', 'maybe?.(index)')),
				'OptionalArrow.tsx': source(direct.replace('(index as number)', '(() => 1)?.(index)')),
				'Nullish.tsx': source(direct.replace('(index as number)', '(null as any)?.[index]')),
				'Getter.tsx': source(direct.replace('(index as number)', 'owner.values[index]')),
				'Earlier.tsx': source(direct.replace('(index as number)', 'fail() * index')),
				'EarlierArg.tsx': source(direct.replace('(index as number)', 'String(fail(), index)')),
				'LaterCallee.tsx': source(
					direct.replace('label=(index as number)', 'label=convert(0, index),convert'),
				),
				'EarlierCallee.tsx': source(
					direct.replace('label=(index as number)', 'convert=()=>1,label=convert(index)'),
				),
				'EarlierCalleeLaterArg.tsx': source(
					direct.replace('label=(index as number)', 'convert=()=>1,label=convert(0,index)'),
				),
				'EarlierNestedCallee.tsx': source(
					direct.replace(
						'label=(index as number)',
						'nested:{convert=()=>1}={},label=convert(index)',
					),
				),
				'NestedCallee.tsx': source(
					direct.replace('label=(index as number)', 'label=7,nested:{convert}=convert(0,index)'),
				),
				'LiteralIndex.tsx': source(direct.replace('(index as number)', '[0][index]')),
				'ArrayValue.tsx': source(direct.replace('(index as number)', '[0, , index][2]')),
				'ObjectValue.tsx': source(direct.replace('(index as number)', '({["label"]:index}).label')),
				'ObjectShorthand.tsx': source(direct.replace('(index as number)', '({index}).index')),
				'ObjectKey.tsx': source(direct.replace('(index as number)', '({[index]:0})[0]')),
				'NestedLiteral.tsx': source(
					direct.replace('(index as number)', '[{ ["label"]: [1, , {}] }, index][1]'),
				),
				'NestedReceiver.tsx': source(
					direct.replace('(index as number)', '[{ label: [1] }][index]'),
				),
				'ArraySpreadRead.tsx': source(
					direct.replace('(index as number)', '[...(index as any)].length'),
				),
				'ObjectSpreadRead.tsx': source(direct.replace('(index as number)', '({...[index]}).label')),
				'CallSpreadRead.tsx': source(direct.replace('(index as number)', 'String(...[index])')),
				'DeferredLiteral.tsx': source(
					direct.replace(
						'(index as number)',
						'({ get hidden() { return index; }, label: 7 }).label',
					),
				),
				'ThrowingLiteral.tsx': source(direct.replace('(index as number)', '[fail(),index][1]')),
				'ThrowingKey.tsx': source(direct.replace('(index as number)', '({[key()]:index}).label')),
				'CoercionPrefix.tsx': source(
					direct.replace('(index as number)', '[{[{} as any]:1},index][1]'),
				),
				'ComputedKeyCoercion.tsx': source(
					direct.replace('(index as number)', '({[{} as any]:index}).label'),
				),
				'SpreadPrefix.tsx': source(direct.replace('(index as number)', '[...values,index][1]')),
				'LiteralSpreadPrefix.tsx': source(
					direct.replace('(index as number)', '[...[0], index][1]'),
				),
				'ObjectSpreadPrefix.tsx': source(
					direct.replace('(index as number)', '({...values, label: index}).label'),
				),
				'ThrowingCallee.tsx': source(
					direct.replace('label=(index as number)', 'label=convert([index]),convert'),
				),
				'OptionalIndex.tsx': source(direct.replace('(index as number)', '[0]?.[index]')),
				'OptionalNullComma.tsx': source(direct.replace('(index as number)', '(0, null)?.[index]')),
				'OptionalVoidIndex.tsx': source(direct.replace('(index as number)', '(void 0)?.[index]')),
				'Receiver.tsx': source(direct.replace('(index as number)', '(index as any)?.label')),
				'CommaLeft.tsx': source(direct.replace('(index as number)', '(index, 7)')),
				'CommaRight.tsx': source(direct.replace('(index as number)', '(0, index)')),
				'CommaThrowing.tsx': source(direct.replace('(index as number)', '(fail(), index)')),
				'VoidPrefix.tsx': source(direct.replace('(index as number)', '(void 0, index)')),
				'ThrowingVoidPrefix.tsx': source(
					direct.replace('(index as number)', '(void fail(), index)'),
				),
				'ChainedComma.tsx': source(direct.replace('(index as number)', '(0, 1, index)')),
				'StrictPrefix.tsx': source(direct.replace('(index as number)', '(0 === 1, index)')),
				'NestedStrictPrefix.tsx': source(
					direct.replace('(index as number)', '((0 === 1) !== false) === index'),
				),
				'ThrowingStrictPrefix.tsx': source(
					direct.replace('(index as number)', '(0 === fail(), index)'),
				),
				'CoercingBinaryPrefix.tsx': source(direct.replace('(index as number)', '(1n + 1, index)')),
				'StrictEqual.tsx': source(direct.replace('(index as number)', '(index === 0 ? 7 : 8)')),
				'StrictUnequal.tsx': source(direct.replace('(index as number)', '(0 !== index ? 7 : 8)')),
				'StrictThrowing.tsx': source(direct.replace('(index as number)', 'fail() === index')),
				'Computed.tsx': source(
					'[{0:4},{1:5}].map(({[index]:label},index) => <li key={0}>{label}</li>)',
				),
				'Literal.tsx': source(direct.replace('(index as number)', '7')),
				'Deferred.tsx': source(
					direct.replace('(index as number)', '() => index').replace('{label}', '{id}'),
				),
				'TestReadsIndex.tsx': source(direct.replace('(index as number)', 'index ? 7 : 8')),
				'TrueArm.tsx': source(direct.replace('(index as number)', '(true as boolean) ? index : 7')),
				'FalseArm.tsx': source(direct.replace('(index as number)', 'false ? 7 : index')),
				'LogicalLeft.tsx': source(direct.replace('(index as number)', 'index && 7')),
				'AndRight.tsx': source(direct.replace('(index as number)', 'true && index')),
				'OrRight.tsx': source(direct.replace('(index as number)', 'false || index')),
				'NullishRight.tsx': source(direct.replace('(index as number)', 'null ?? index')),
				'Dead.tsx': source(direct.replace('(index as number)', 'false ? index : 7')),
				'DeadTrueArm.tsx': source(direct.replace('(index as number)', 'true ? 7 : index')),
				'DeadAnd.tsx': source(direct.replace('(index as number)', 'false && index')),
				'DeadOr.tsx': source(direct.replace('(index as number)', 'true || index')),
				'DeadNullish.tsx': source(direct.replace('(index as number)', 'false ?? index')),
				'UnknownBranch.tsx': source(direct.replace('(index as number)', 'choose ? index : 7')),
				'ThrowingBranch.tsx': source(direct.replace('(index as number)', 'fail() && index')),
				'RetainedBranch.tsx': source(
					direct
						.replace('(index as number)', 'true ? index : 7')
						.replace('key={id}>{label}', 'key={keyOf(id)}>{String(label)}'),
				),
			};
			const root = project(originals);
			fs.symlinkSync(
				path.join(import.meta.dirname, '../node_modules'),
				path.join(root, 'node_modules'),
				'dir',
			);
			const options = { root, verify: false, projectTypes };
			const note = expect.objectContaining({ rule: 'map-parameter-tdz', severity: 'error' });
			const inputs = Object.keys(originals)
				.filter((file) => file.endsWith('.tsx'))
				.map((file) => path.join(root, file));
			const preview = await runCodemod(inputs, { ...options, write: false });
			expect(preview.files.map(({ file }) => file)).toEqual(
				inputs.map((file) => path.basename(file)),
			);
			for (const file of preview.files) {
				if (
					[
						'List.tsx',
						'Plus.tsx',
						'Typeof.tsx',
						'Call.tsx',
						'LaterArg.tsx',
						'Callee.tsx',
						'ImmediateArrow.tsx',
						'OptionalArrow.tsx',
						'EarlierCallee.tsx',
						'EarlierCalleeLaterArg.tsx',
						'EarlierNestedCallee.tsx',
						'Product.tsx',
						'Unary.tsx',
						'Bitwise.tsx',
						'Template.tsx',
						'TemplateLiteralPrefix.tsx',
						'LiteralIndex.tsx',
						'ArrayValue.tsx',
						'ObjectValue.tsx',
						'ObjectShorthand.tsx',
						'ObjectKey.tsx',
						'NestedLiteral.tsx',
						'NestedReceiver.tsx',
						'ArraySpreadRead.tsx',
						'ObjectSpreadRead.tsx',
						'CallSpreadRead.tsx',
						'OptionalIndex.tsx',
						'Receiver.tsx',
						'Computed.tsx',
						'CommaLeft.tsx',
						'CommaRight.tsx',
						'VoidPrefix.tsx',
						'ChainedComma.tsx',
						'StrictPrefix.tsx',
						'NestedStrictPrefix.tsx',
						'StrictEqual.tsx',
						'StrictUnequal.tsx',
						'TestReadsIndex.tsx',
						'TrueArm.tsx',
						'FalseArm.tsx',
						'LogicalLeft.tsx',
						'AndRight.tsx',
						'OrRight.tsx',
						'NullishRight.tsx',
					].includes(file.file)
				) {
					expect(file.notes, file.file).toEqual([note]);
					expect(file.code).toContain('@for');
				} else expect(file.notes, file.file).toEqual([]);
			}
			expect(preview.files.find(({ file }) => file === 'RetainedBranch.tsx')?.code).toContain(
				'.map(({id,label=true ? index : 7},index)',
			);
			// The typed preview checks every operand. One representative write checks
			// the shared rollback with project types, without rebuilding its graph
			// for every form that emits the same blocking diagnostic.
			const blockedWrites = [
				'ArrayValue.tsx',
				'Template.tsx',
				'ImmediateArrow.tsx',
				'TrueArm.tsx',
				'NullishRight.tsx',
				'CommaRight.tsx',
				'VoidPrefix.tsx',
				'ChainedComma.tsx',
				'StrictPrefix.tsx',
				'NestedStrictPrefix.tsx',
			];
			for (const first of projectTypes ? blockedWrites.slice(0, 1) : blockedWrites) {
				const result = await runCodemod(
					[path.join(root, first), ...inputs.filter((file) => path.basename(file) !== first)],
					options,
				);
				expect(result.files).toEqual([
					expect.objectContaining({
						file: first,
						output: first,
						changed: false,
						code: originals[first],
						notes: [note],
					}),
				]);
				expect(fs.readdirSync(root).sort()).toEqual(
					[...Object.keys(originals), 'node_modules'].sort(),
				);
				for (const [file, code] of Object.entries(originals))
					expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(code);
			}
		},
	);

	it.each([false, true])(
		'blocks map defaults with an eager operand that reads the uninitialized index (project types %s)',
		async (projectTypes) => {
			const cases = [
				['(() => { return (index as number); })()', true],
				['(() => { return () => index; })()', false],
				['((index = 7) => { return index; })()', false],
				['(async () => { return index; })()', false],
				['(() => { try { return index; } catch { return 7; } })()', false],
				['(() => { return index; })(fail())', false],
				['index < 1', true],
				['0 <= index', true],
				['index > fail()', true],
				['0 >= index', true],
				['index == 0', true],
				['0 != index', true],
				['index in {0: true}', true],
				['0 in (index as unknown as object)', true],
				['(index as unknown as object) instanceof Number', true],
				['index + fail()', true],
				['([] as unknown as number) * index', true],
				['(delete ({} as Record<number, unknown>)[index], index)', true],
				['(delete ({} as Record<number, unknown>)?.[index], index)', true],
				['(delete (null as unknown as Record<number, unknown>)?.[index], 3)', false],
				['(delete fail()[index], 3)', false],
				['fail() < index', false],
				['fail() != index', false],
				['fail() in {value: index}', false],
				['fail() instanceof (index as unknown as typeof Number)', false],
				['(holder = index)', false],
				['(holder &&= index)', false],
				['({ valueOf() { return fail(); } } < 0, index)', false],
				['0 < 1', false],
			];
			const source = (expression) => `let holder = 0; function fail() { throw Error('step'); }
				export const List = () =>
					<ul>{[{id:1},{id:2}].map(({id,label=${expression}},index) => <li key={id}>{label}</li>)}</ul>;`;
			const originals = Object.fromEntries(
				cases.map(([expression], i) => [`List${i}.tsx`, source(expression)]),
			);
			const root = project(originals);
			const inputs = Object.keys(originals).map((file) => path.join(root, file));
			const options = { root, verify: false, projectTypes };
			const note = expect.objectContaining({ rule: 'map-parameter-tdz', severity: 'error' });
			const preview = await runCodemod(inputs, { ...options, write: false });
			for (const [i, [, blocked]] of cases.entries()) {
				const file = preview.files.find(({ file }) => file === `List${i}.tsx`);
				expect(file.code).toContain('@for');
				expect(file.notes).toEqual(blocked ? [note] : []);
			}
			const written = await runCodemod(inputs, options);
			expect(written.files).toEqual([
				expect.objectContaining({ file: 'List0.tsx', changed: false, notes: [note] }),
			]);
			for (const [file, code] of Object.entries(originals))
				expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(code);
		},
	);

	it.each([false, true])(
		'blocks map index reads reached through a literal branch condition (project types %s)',
		async (projectTypes) => {
			const sources = {
				'package.json': '{"type":"module"}',
				'tsconfig.json':
					'{"compilerOptions":{"strict":true,"jsx":"react-jsx","moduleResolution":"bundler"}}',
			};
			const cases = [
				['({...{}}, index)', true],
				['{ ...({ ...{ value: 1 } } as object) } ? index : 7', true],
				['void {...{ value: 1 }} ?? index', true],
				['({ ...{}, value: index }).value', true],
				['{...{}} || index', false],
				['({...{ get value() { return fail(); } }}, index)', false],
				['({...{ [fail()]: 0 }}, index)', false],
				['({ ...fail(), value: index }).value', false],
				['[...[]] && index', true],
				['[0, ...([1] as number[])] ? index : 7', true],
				['[...[]] || index', false],
				['[...[]] ?? index', false],
				['[...[]] ? 7 : index', false],
				['[...[]] && (() => index)', false],
				['[fail(), ...[]] && index', false],
				['1 && index', true],
				['0 || index', true],
				['"row" && index', true],
				['null || index', true],
				['void 0 ?? index', true],
				['void [0] ?? index', true],
				['void 0 && index', false],
				['void fail() || index', false],
				['0 && index', false],
				['"row" || index', false],
				['0 ?? index', false],
				['void fail() ?? index', false],
				['[fail()] && index', false],
				['-1 && index', true],
				['+0 || index', true],
				['1n && index', true],
				['-0x000n || index', true],
				['null ? 7 : index', true],
				['1 ? index : 7', true],
				['+0n || index', false],
				['-0n && index', false],
				['0n ?? index', false],
				['"" ? index : 7', false],
				['void fail() ? 7 : index', false],
				['[0] && index', true],
				['{a: 1} ? index : 7', true],
				['{["a"]: [0, , {}]} && index', true],
				['{a: 1} || index', false],
				['[0] ?? index', false],
				['{[fail()]: 0} && index', false],
				['({ get a() { return fail() } }).a && index', false],
				['[...fail()] && index', false],
				['{...fail()} && index', false],
			];
			const files = cases.map(([operand], i) => {
				const file = `View${i}.tsx`;
				sources[file] = `function fail(): never { throw Error('left operand') }
export function View() {
	return <ul>{[{id:1},{id:2}].map(({id,label=${operand}},index) => <li key={id}>{label}</li>)}</ul>;
}`;
				return file;
			});
			const root = project(sources);
			const paths = files.map((file) => path.join(root, file));
			const options = { root, verify: false, projectTypes };
			const note = expect.objectContaining({ rule: 'map-parameter-tdz', severity: 'error' });
			const preview = await runCodemod(paths, { ...options, write: false });
			expect(preview.files.map(({ notes }) => notes)).toEqual(
				cases.map(([, blocks]) => (blocks ? [note] : [])),
			);
			const result = await runCodemod(paths, options);
			expect(result.files).toEqual([
				expect.objectContaining({
					file: files[0],
					output: files[0],
					changed: false,
					notes: [note],
				}),
			]);
			expect(fs.readdirSync(root).sort()).toEqual(Object.keys(sources).sort());
			for (const [file, code] of Object.entries(sources))
				expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(code);
		},
	);

	it.each([false, true])(
		'blocks a map index read in an eager constructor argument before writing (project types %s)',
		async (projectTypes) => {
			const cases = [
				['new (class { constructor(index: number) {} })(index)', true],
				['new (class {})(index)', true],
				['new (class { constructor(...args: number[]) {} })(0, ...[index])', true],
				['new (class { constructor(getIndex: () => number) {} })(() => index)', false],
				['new (class { constructor(...args: number[]) {} })(fail(), index)', false],
				['new (class { constructor(...args: number[]) {} })(...[0], index)', false],
				['new (class extends fail() {})(index)', false],
				['new (class { [fail()]() {} })(index)', false],
				['new (class { static value = fail() })(index)', false],
				['new (class { static { fail() } })(index)', false],
			];
			const originals = {
				'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler"}}',
				'Caller.ts': "export { List } from './List0.tsx';",
				...Object.fromEntries(
					cases.map(([expression], i) => [
						`List${i}.tsx`,
						`function fail(): never { throw Error('earlier'); }
export function List() {
	return <ul>{[{ id: 1 }, { id: 2 }].map(({ id, value = ${expression} }, index) =>
		<li key={id}>row</li>)}</ul>;
}`,
					]),
				),
			};
			const root = project(originals);
			const inputs = cases.map((_, i) => path.join(root, `List${i}.tsx`));
			const options = { root, verify: false, strong: true, projectTypes };
			const note = expect.objectContaining({ rule: 'map-parameter-tdz', severity: 'error' });
			const preview = await runCodemod(inputs, { ...options, write: false });
			for (const [i, [, blocked]] of cases.entries()) {
				const file = preview.files[i];
				if (blocked) expect(file.code, file.file).toContain('@for');
				expect(file.notes, file.file).toEqual(blocked ? [note] : []);
			}
			const result = await runCodemod(inputs, options);
			expect(result.files).toEqual([
				expect.objectContaining({ file: 'List0.tsx', changed: false, notes: [note] }),
			]);
			expect(fs.readdirSync(root).sort()).toEqual(Object.keys(originals).sort());
			for (const [file, source] of Object.entries(originals))
				expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(source);
		},
	);

	it.each([
		['write', '[1,2].map((item, index) => show ? <li>{index++}</li> : null)'],
		['tdz', '[{id:1},{id:2}].map(({id,label=index}, index) => show ? <li>{label}</li> : null)'],
	])('blocks conditional map rows with a parameter %s before writing', async (kind, list) => {
		const view = (/** @type {string} */ rows) =>
			`export const View = ({show}: {show: boolean}) => <ul>{${rows}}</ul>;`;
		const sources = {
			'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler"}}',
			'Caller.tsx': "import { View } from './View.tsx'; export const Caller = () => <View show />;",
			'View.tsx': view(list),
			'Control.tsx': view('[1,2].map((item, index) => show ? <li>{index}</li> : null)'),
		};
		const root = project(sources);
		const inputs = ['Caller.tsx', 'View.tsx', 'Control.tsx'].map((file) => path.join(root, file));
		const blocked = expect.objectContaining({
			rule: `map-parameter-${kind}`,
			severity: 'error',
		});
		const preview = await runCodemod(inputs, { root, verify: false, write: false });
		expect(preview.files.find((file) => file.file === 'View.tsx')).toMatchObject({
			code: expect.stringContaining('@for'),
			notes: [blocked],
		});
		expect(preview.files.find((file) => file.file === 'Control.tsx')).toMatchObject({
			code: expect.stringContaining('@for'),
			notes: [],
		});
		const result = await runCodemod(inputs, { root, verify: false });
		expect(result.files).toEqual([
			expect.objectContaining({
				file: 'View.tsx',
				output: 'View.tsx',
				code: sources['View.tsx'],
				changed: false,
				notes: [blocked],
			}),
		]);
		expect(fs.readdirSync(root).sort()).toEqual(Object.keys(sources).sort());
		for (const [file, code] of Object.entries(sources))
			expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(code);
	});

	it.each([
		['arguments[1]', 'function'],
		['({ arguments }).arguments[1]', 'function'],
		['Object.keys({ [arguments[1]]() {} })[0]', 'function'],
		['this', 'function'],
		['new.target === undefined', 'function'],
		['(() => new.target)()', 'function'],
		['arguments[0].label', 'arrow'],
		['this?.label', 'arrow'],
		['new.target === undefined', 'arrow'],
		['arguments[0].label', 'arrow', 'body'],
	])('blocks the map callback scope read %s (%s) before writing', async (value, kind, location) => {
		const callback = kind === 'function' ? 'function ' : '';
		const arrow = kind === 'arrow' ? ' => ' : ' ';
		const parameter = location === 'body' ? 'label' : `label = ${value}`;
		const rendered = location === 'body' ? value : 'label';
		const originals = {
			'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler"}}',
			'Caller.tsx': "import { List } from './List.tsx'; export const Caller = () => <List />;",
			'List.tsx': `export function List(props) {
	return <ul>{[{}, {}].map(${callback}({ ${parameter} }, index)${arrow}{
		return <li key="row">{String(${rendered})}</li>;
	})}</ul>;
}`,
			'Control.tsx': `export function Control() {
	return <ul>{[{ arguments: 'row' }].map(function ({
		arguments: label = (function () { return new.target; })(),
	}, index) {
		return <li key={index}>{label}</li>;
	})}</ul>;
}`,
		};
		const root = project(originals);
		const inputs = ['Caller.tsx', 'List.tsx', 'Control.tsx'].map((file) => path.join(root, file));
		const options = { root, verify: false };
		const note = expect.objectContaining({
			rule: 'map-callback-scope',
			severity: 'error',
			message: expect.stringContaining(value.includes('new.target') ? 'new.target' : 'arguments'),
		});
		const preview = await runCodemod(inputs, { ...options, write: false });
		const retained = preview.files.find(({ file }) => file === 'List.tsx');
		expect(retained).toMatchObject({
			code: expect.stringContaining(`.map(${callback}`),
			notes: [note],
		});
		expect(retained?.code).toContain('key="row"');
		expect(preview.files.find(({ file }) => file === 'Control.tsx')).toMatchObject({
			code: expect.stringContaining('@for'),
			notes: [],
		});
		const result = await runCodemod(inputs, options);
		expect(result.files).toEqual([
			expect.objectContaining({ file: 'List.tsx', changed: false, notes: [note] }),
		]);
		expect(fs.readdirSync(root).sort()).toEqual(Object.keys(originals).sort());
		for (const [file, source] of Object.entries(originals))
			expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(source);
	});

	it.each([false, true])(
		'preserves a named map callback binding before writing (project types %s)',
		async (projectTypes) => {
			const map = (callback) =>
				`export function List() { return <ul>{[{ id: 1 }].map(${callback})}</ul>; }`;
			const originals = {
				'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler"}}',
				'Caller.tsx': "import { List } from './Body.tsx'; export const Caller = () => <List />;",
				'index.html': '<script type="module" src="./Body.tsx"></script>',
				'Body.tsx': map('function row(item) { return <li key={0}>{row.name}</li>; }'),
				'Default.tsx': map(
					'function row({ label = row.name }) { return <li key={0}>{label}</li>; }',
				),
				'Type.tsx': map(
					'function row(item) { type Callback = typeof row; return <li key={0}>row</li>; }',
				),
				'Eval.tsx': map('function row(item) { return <li key={0}>{eval("row.name")}</li>; }'),
				'Control.tsx': map(
					'function row(item) { const row = "shadowed"; return <li key={0}>{row}</li>; }',
				),
				'TypeEval.tsx': map(
					'function row(item) { type eval = number; const n: eval = 1; return <li key={0}>{n}</li>; }',
				),
			};
			const root = project(originals);
			const note = expect.objectContaining({ rule: 'map-callback-scope', severity: 'error' });
			const options = { root, verify: false, strong: true, projectTypes };
			const inputs = Object.keys(originals)
				.filter((file) => file.endsWith('.tsx'))
				.map((file) => path.join(root, file));
			const preview = await runCodemod(inputs, { ...options, write: false });
			for (const file of ['Body.tsx', 'Default.tsx', 'Type.tsx', 'Eval.tsx']) {
				expect(preview.files.find((row) => row.file === file)).toMatchObject({
					code: expect.stringContaining('.map(function row'),
					notes: [note],
				});
			}
			for (const file of ['Control.tsx', 'TypeEval.tsx']) {
				expect(preview.files.find((row) => row.file === file)).toMatchObject({
					code: expect.stringContaining('@for'),
					notes: [],
				});
			}
			const write = await runCodemod(inputs, options);
			expect(write.files).toEqual([
				expect.objectContaining({ file: 'Body.tsx', changed: false, notes: [note] }),
			]);
			expect(fs.readdirSync(root).sort()).toEqual(Object.keys(originals).sort());
			for (const [file, source] of Object.entries(originals))
				expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(source);
		},
	);

	it.each([
		'[{}, {}].map((_, index) => <li key={String(index)}>{String(arguments.length)}</li>)',
		'[{}, , {}].map((_) => <li key={0}>{String(arguments.length)}</li>)',
		'[{}, {}].map((_, index, rows) => <li key={index}>{String(arguments.length)}</li>)',
		'[{}].map((() => <li key={0}>{String(arguments.length)}</li>), undefined)',
	])('blocks a retained JSX map from reading renderer arguments before writing', async (rows) => {
		const original = `export function List() { return <ul>{${rows}}</ul>; }`;
		const root = project({
			'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler"}}',
			'List.tsx': original,
			'Control.tsx': `export function List() {
	return <ul>{[{}, {}].map(function (_) {
		return <li key={0}>{String(arguments.length)}</li>;
	})}</ul>;
}`,
		});
		fs.symlinkSync(
			path.join(import.meta.dirname, '../node_modules'),
			path.join(root, 'node_modules'),
		);
		const inputs = ['List.tsx', 'Control.tsx'].map((file) => path.join(root, file));
		const note = expect.objectContaining({ rule: 'map-callback-scope', severity: 'error' });
		const preview = await runCodemod(inputs, { root, write: false, verify: false });
		expect(preview.files.find(({ file }) => file === 'List.tsx')).toMatchObject({
			code: expect.stringContaining(rows),
			notes: [note],
		});
		expect(preview.files.find(({ file }) => file === 'Control.tsx')).toMatchObject({
			code: expect.stringContaining('.map(function'),
			notes: [],
		});
		const result = await runCodemod(inputs, { root, verify: false });
		expect(result.files).toEqual([
			expect.objectContaining({ file: 'List.tsx', changed: false, notes: [note] }),
		]);
		expect(fs.readFileSync(inputs[0], 'utf8')).toBe(original);
		expect(fs.existsSync(path.join(root, 'List.tsrx'))).toBe(false);
	});

	it.each([
		['write', '[...[1]].map((item, index) => <li key={0}>{index++}</li>)'],
		['tdz', '[...[{}]].map(({label=index}, index) => <li key={0}>{label}</li>)'],
	])('blocks spread-array map rows with a parameter %s before writing', async (kind, rows) => {
		const sources = {
			'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler"}}',
			'Caller.tsx': "import { View } from './View.tsx'; export const Caller = () => <View />;",
			'View.tsx': `export const View = () => <ul>{${rows}}</ul>;`,
			'Controls.tsx': `export const Dense = () => <ul>{[1].map((item, index) => <li key={0}>{index}</li>)}</ul>;
export const Spread = () => <ul>{[...[1]].map((item, index) => <li key={0}>{index}</li>)}</ul>;`,
		};
		const root = project(sources);
		const inputs = ['Caller.tsx', 'View.tsx', 'Controls.tsx'].map((file) => path.join(root, file));
		const options = { root, verify: false, strong: true };
		const blocked = expect.objectContaining({ rule: `map-parameter-${kind}`, severity: 'error' });
		const preview = await runCodemod(inputs, { ...options, write: false });
		expect(preview.files.find((file) => file.file === 'View.tsx')).toMatchObject({
			code: expect.stringContaining('@for'),
			notes: [blocked],
		});
		const controls = preview.files.find((file) => file.file === 'Controls.tsx');
		expect(controls.notes).toEqual([]);
		expect(controls.rules['template-for']).toBe(2);

		const result = await runCodemod(inputs, options);
		expect(result.files).toEqual([
			expect.objectContaining({
				file: 'View.tsx',
				output: 'View.tsx',
				code: sources['View.tsx'],
				changed: false,
				notes: [blocked],
			}),
		]);
		expect(fs.readdirSync(root).sort()).toEqual(Object.keys(sources).sort());
		for (const [file, code] of Object.entries(sources))
			expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(code);
	});

	it('keeps visible or ambiguous JSX text and authored comments in keyed map rows', async () => {
		const children = [
			' {row.child()}',
			'\n&nbsp;{row.child()}',
			'\n\u00a0{row.child()}',
			'{/* keep */}{row.child()}',
		];
		const root = project({
			'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler"}}',
			...Object.fromEntries(
				children.map((child, i) => [
					`Row${i}.tsx`,
					`export function List({rows}) { return <ul>{[...rows].map(row => <li key={row.id}>${child}</li>)}</ul>; }`,
				]),
			),
		});
		fs.symlinkSync(
			path.join(import.meta.dirname, '../node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const { files } = await runCodemod([root], { root, write: false, strong: true, verify: true });
		expect(files).toHaveLength(children.length);
		for (const file of files)
			expect(file.notes).toContainEqual(
				expect.objectContaining({ rule: 'template-for', severity: 'error' }),
			);
		expect(files.find((file) => file.file === 'Row3.tsx').code).toContain('/* keep */');
	});

	it('preserves promise and iterator results from JSX map callbacks', async () => {
		const root = project({
			'tsconfig.json': '{"compilerOptions":{"jsx":"react-jsx","moduleResolution":"bundler"}}',
			'AsyncRows.tsx': `import { Suspense } from 'react';
export function App() {
	return <main><Suspense fallback={<b>waiting</b>}>
		<ul>{['a', 'b'].map(async label => <li key={label}>{label}</li>)}</ul>
	</Suspense></main>;
}`,
			'GeneratorRows.tsx': `export function App() {
	return <main><ul>{['a', 'b'].map(function* (label) {
		return <li key={label}>{label}</li>;
	})}</ul></main>;
}`,
		});
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		const { files } = await runCodemod([root], { root, strong: true, verify: true, write: false });
		for (const [name, expected] of [
			['AsyncRows', 'waiting'],
			['GeneratorRows', ''],
		]) {
			const file = files.find((entry) => entry.file === name + '.tsx');
			const { App } = loadCompiledFixtureSource(file.code, { id: file.output, mode: 'server' });
			const { html } = renderToStaticMarkup(App);
			const document = new JSDOM(html).window.document;
			expect(document.querySelector('main').textContent).toBe(expected);
			expect(document.querySelector('li')).toBeNull();
			expect(file.notes).toContainEqual(
				expect.objectContaining({
					rule: 'template-for',
					severity: 'error',
					message: expect.stringContaining('promise or iterator'),
				}),
			);
		}
	});

	it.each([
		[6, true, []],
		[7, false, ['OCTANE_STRONG_READ_ONLY_STATE']],
	])(
		'reports the final Strong result after repairing six of %i aliased hooks',
		async (count, strong, codes) => {
			const indexes = Array.from({ length: count }, (_, index) => index);
			const imports = indexes.map((index) => `useState as useValue${index}`).join(', ');
			const states = indexes.map((index) => `const [value${index}] = useValue${index}(${index});`);
			const values = indexes.map((index) => `<span>{value${index}}</span>`).join('');
			const root = project({
				'Panel.tsx': `import { ${imports} } from 'react';
export function Panel() {
	${states.join('\n\t')}
	return <div>${values}</div>;
}`,
			});
			fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
			const {
				files: [file],
			} = await runCodemod([root], { root, strong: true, verify: true });
			expect(file.strong).toBe(strong);
			expect(file.diagnostics.map(({ code }) => code)).toEqual(codes);
			expect(file.code.includes('"use strong";')).toBe(strong);
		},
	);

	it('keeps custom and sparse map calls in compatibility mode', async () => {
		const root = project({
			'package.json': '{"type":"module"}',
			'tsconfig.json':
				'{"compilerOptions":{"strict":true,"jsx":"react-jsx","module":"esnext","moduleResolution":"bundler"}}',
			'Rows.ts': 'export interface Rows { map<T>(render: (value: string) => T): T[] }',
			'Custom.tsx': `import type { Rows } from './Rows';
export function Custom({ rows }: { rows: Rows }) {
	return <ul>{rows.map(label => <li key={label}>{label}</li>)}</ul>;
}
export function Cast({ rows }: { rows: unknown }) {
	return <ul>{(rows as Rows).map(label => <li key={label}>{label}</li>)}</ul>;
}
export function Optional({ rows }: { rows: Rows | null }) {
	return <ul>{rows?.map(label => <li key={label}>{label}</li>)}</ul>;
}`,
			'Sparse.tsx': `export function Sparse() {
	const rows = ['first', , 'last'];
	return <ul>{rows.map(label => <li key={label ?? 'hole'}>{label ?? 'hole'}</li>)}</ul>;
}`,
			'Native.tsx': `export function Native() {
	return <ul>{['first', 'last'].map(label => <li key={label}>{label}</li>)}</ul>;
}`,
		});
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		const { files } = await runCodemod([root], {
			write: false,
			strong: true,
			projectTypes: true,
			verify: true,
		});
		const custom = files.find((entry) => entry.output === 'Custom.tsrx');
		const sparse = files.find((entry) => entry.output === 'Sparse.tsrx');
		for (const file of [custom, sparse]) {
			expect(file.strong).toBe(false);
			expect(file.code).toContain('rows.map(');
			expect(file.code).not.toContain('@for');
			expect(file.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
		}
		const native = files.find((entry) => entry.output === 'Native.tsrx');
		expect(native.strong).toBe(true);
		expect(native.code).toContain('@for');

		const { Custom, Cast, Optional } = loadCompiledFixtureSource(custom.code, {
			id: custom.output,
			mode: 'server',
		});
		const rows = { map: (render) => [render('custom')] };
		for (const render of [Custom, Cast, Optional])
			expect(renderToStaticMarkup(render, { rows }).html).toContain('>custom</li>');
		const { Sparse } = loadCompiledFixtureSource(sparse.code, {
			id: sparse.output,
			mode: 'server',
		});
		const html = renderToStaticMarkup(Sparse).html;
		expect(html).toContain('>first</li>');
		expect(html).toContain('>last</li>');
		expect(html).not.toContain('hole');
	});

	it.each([false, true])(
		'reports a runtime map override for typed array props (project types: %s)',
		async (projectTypes) => {
			const root = project({
				'tsconfig.json': '{"compilerOptions":{"strict":true,"jsx":"react-jsx"}}',
				'View.tsx': `export function View({rows}: {rows: Array<{id: string}>}) {
				return <main>{rows.map(row => <b key={row.id}>row</b>)}</main>;
			}`,
			});
			fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
			const [file] = (await runCodemod([root], { strong: true, verify: true, projectTypes })).files;
			expect(file.strong).toBe(false);
			expect(file.notes).toContainEqual(
				expect.objectContaining({
					rule: 'template-for',
					severity: 'error',
					message: expect.stringContaining('inspect the React elements'),
				}),
			);
			expect(file.code).toContain('rows.map(');
			expect(file.code).not.toContain('@for');
			const { View } = loadCompiledFixtureSource(file.code, { id: file.output, mode: 'server' });
			const calls = [];
			const rows = [{ id: 'first' }];
			Object.defineProperty(rows, 'map', {
				value(callback) {
					const valid = isValidElement(callback(this[0], 0, this));
					calls.push(valid);
					return [valid ? 'react-row' : 'foreign-row'];
				},
			});
			const original = renderReact(
				reactElement(
					'main',
					null,
					rows.map((row) => reactElement('b', { key: row.id }, 'row')),
				),
			);
			expect(original).toBe('<main>react-row</main>');
			expect(calls).toEqual([true]);
			calls.length = 0;
			const html = renderToStaticMarkup(View, { rows }).html;
			expect(calls).toHaveLength(1);
			expect(html).toBe(calls[0] ? original : '<main>foreign-row</main>');
		},
	);

	it('warns for element-valued template children and preserves the caller contract', async () => {
		const root = project({
			'Frame.tsx': `import type { ReactElement as Child } from "react";
interface Props { children?: Child; icon?: Child }
export function Frame({ children, icon }: Props) { return <section>{icon}{children}</section>; }
`,
		});
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		const [file] = (await runCodemod([root], { write: false, strong: true })).files;
		expect(file.notes).toEqual([
			expect.objectContaining({
				rule: 'element-children',
				severity: 'warning',
				line: 3,
				message: expect.stringContaining('ChildrenBlock'),
			}),
		]);
		expect(file.code).toContain('children?: Child; icon?: Child');

		// Exercise both choices in the warning with the virtual TSX the editor checks.
		const declarations = [
			file.code,
			file.code.replace(
				'children?: Child;',
				'children?: Child | import("octane/tsrx-boundary").ChildrenBlock;',
			),
		];
		const calls = `
export function Explicit() @{ <Frame children={<i />} icon={<b />} /> }
export function NestedElement() @{ <Frame><i /></Frame> }
export function NestedText() @{ <Frame>text</Frame> }
export function NestedElements() @{ <Frame><b /><i /></Frame> }
export function WrongChild() @{ <Frame children="text" /> }
export function WrongIcon() @{ <Frame icon="text" /> }
export function Callback() @{ <Frame>{() => <b />}</Frame> }
`;
		const views = declarations.map((declaration, index) => {
			const name = path.join(root, `case${index}.tsx`);
			fs.writeFileSync(
				name,
				compileTypesInspection(declaration + calls, name.replace(/\.tsx$/, '.tsrx')).code,
			);
			return name;
		});
		const program = ts.createProgram(views, {
			jsx: ts.JsxEmit.ReactJSX,
			jsxImportSource: 'octane/strong',
			module: ts.ModuleKind.ESNext,
			moduleResolution: ts.ModuleResolutionKind.Bundler,
			target: ts.ScriptTarget.ESNext,
			strict: true,
			skipLibCheck: true,
			types: [],
		});
		const errors = views.map((fileName) => {
			const source = /** @type {ts.SourceFile} */ (program.getSourceFile(fileName));
			return program.getSemanticDiagnostics(source).map(({ code, start }) => {
				const fn = source.statements.find(
					(s) => start !== undefined && s.pos <= start && start < s.end,
				);
				return [code, fn && ts.isFunctionDeclaration(fn) ? fn.name?.text : undefined];
			});
		});
		const explicitErrors = [
			[2322, 'WrongChild'],
			[2322, 'WrongIcon'],
			[2322, 'Callback'],
		];
		expect(errors).toEqual([
			[[2322, 'NestedElement'], [2322, 'NestedText'], [2322, 'NestedElements'], ...explicitErrors],
			explicitErrors,
		]);
	});

	it('preserves a single element child at selected local and imported template calls', async () => {
		const root = project({
			'Frame.tsx': `import type { ReactElement as E } from 'react';
export function Frame(p: { children?: E | (E | null)[] | null; icon?: E }) { return <section>{p.icon}{p.children}</section> }
export function Leaf() { return <i /> }
export function Local() { return <Frame icon={<b />}><Leaf /></Frame> }`,
			'Caller.tsx': `import { Frame as Box } from './Frame';
export function Cross() { return <Box>
	<i />
</Box> }`,
			'Unknown.tsx': `import { Frame as Box } from './Frame';
import type { ReactElement as E } from 'react';
export function ArraySlot(p: {children: E[]}) {return <aside>{p.children}</aside>}
export function Controls(p: { Box: typeof Box }) { const { Box } = p; return <Box><b /></Box> }
export function Cases(p: {}) {return <main><Box {...p}><i /></Box><Box> <b /> </Box><Box>\u00a0<b />\u00a0</Box><Box>{/* keep */}<b /></Box><Box><b /><i /></Box><ArraySlot><i /></ArraySlot></main>}`,
			'tsconfig.json': JSON.stringify({
				extends: path.join(REPO, 'packages/octane/typetests/tsconfig.json'),
				compilerOptions: { allowImportingTsExtensions: true },
				include: ['Frame.tsrx', 'Caller.tsrx'],
			}),
		});
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		const { files } = await runCodemod([root], { root, write: false, strong: true });
		const output = Object.fromEntries(files.map((f) => [f.output, f]));
		expect(output['Frame.tsrx'].rules['element-child-prop']).toBe(1);
		expect(output['Frame.tsrx'].code).toContain('<Frame icon={<b />} children={<Leaf />} />');
		expect(output['Caller.tsrx'].code).toContain('<Box children={<i />} />');
		expect(output['Unknown.tsrx'].rules['element-child-prop']).toBeUndefined();
		expect(output['Unknown.tsrx'].code).toContain('<Box> <b /> </Box>');
		expect(output['Unknown.tsrx'].code).toContain('<Box>\u00a0<b />\u00a0</Box>');
		expect(output['Unknown.tsrx'].code).toContain('{/* keep */}');
		for (const file of files) fs.writeFileSync(path.join(root, file.output), file.code);
		execFileSync(
			process.execPath,
			[path.join(REPO, 'scripts/octane-tsc/bin.mjs'), '-p', 'tsconfig.json'],
			{ cwd: root },
		);
	});

	it('preserves element-only children through lexical named and default exports with displayName', async () => {
		const caller = `import Main, { Box as Named, Broad } from './Frame.tsx';
export function App() { return <main><Main><i /></Main><Named><strong /></Named><Broad><b /></Broad></main> }`;
		const root = project({
			'Frame.tsx': `import type { ReactElement, ReactNode } from 'react';
function Frame({ children }: { children: ReactElement }) { return <section>{children}</section> }
Frame.displayName = 'Frame';
function Broad({ children }: { children: ReactNode }) { return <article>{children}</article> }
export { Frame as Box, Frame as default, Broad };`,
			'Caller.tsx': caller,
			'tsconfig.json': JSON.stringify({
				extends: path.join(REPO, 'packages/octane/typetests/tsconfig.json'),
				compilerOptions: { allowImportingTsExtensions: true },
				include: ['Frame.tsrx', 'Caller.tsrx'],
			}),
		});
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		const { files } = await runCodemod([root], { root, write: false, strong: true });
		const output = files.find((file) => file.output === 'Caller.tsrx');
		expect(output.rules['element-child-prop']).toBe(2);
		expect(output.code).toContain('<Main children={<i />} />');
		expect(output.code).toContain('<Named children={<strong />} />');
		expect(output.code).toContain('<Broad><b /></Broad>');
		for (const file of files) fs.writeFileSync(path.join(root, file.output), file.code);
		execFileSync(
			process.execPath,
			[path.join(REPO, 'scripts/octane-tsc/bin.mjs'), '-p', 'tsconfig.json'],
			{ cwd: root },
		);
	});

	it('keeps nested children for a locally reassigned export', async () => {
		const root = project({
			'Frame.tsx': `import type { ReactElement, ReactNode } from 'react';
function Frame({ children }: { children: ReactElement }) { return <section>{children}</section> }
function Broad({ children }: { children: ReactNode }) { return <article>{children}</article> }
[Frame] = [Broad];
export { Frame as Box };`,
			'Caller.tsx': `import { Box } from './Frame.tsx';
export function App() { return <Box><i /></Box> }`,
		});
		const { files } = await runCodemod([root], { root, write: false, strong: true });
		const output = files.find((file) => file.output === 'Caller.tsrx');
		expect(output.rules['element-child-prop']).toBeUndefined();
		expect(output.code).toContain('<Box><i /></Box>');
	});

	it.each([
		'Frame.displayName = getDisplayName();',
		'Frame.defaultProps = { label: "configured" };',
		'Object.defineProperty(Function.prototype, "displayName", { set: () => {} }); Frame.displayName = "Frame";',
	])('keeps nested children when component metadata is observable: %s', async (metadata) => {
		const root = project({
			'Frame.tsx': `import type { ReactElement } from 'react';
function Frame({ children }: { children: ReactElement }) { return <section>{children}</section> }
${metadata}
export { Frame as Box };`,
			'Caller.tsx': `import { Box } from './Frame.tsx';
export function App() { return <Box><i /></Box> }`,
		});
		const { files } = await runCodemod([root], { root, write: false, strong: true });
		const output = files.find((file) => file.output === 'Caller.tsrx');
		expect(output.rules['element-child-prop']).toBeUndefined();
		expect(output.code).toContain('<Box><i /></Box>');
	});

	it.each(['commonjs', 'nodenext', 'umd', undefined])(
		'keeps nested children when %s can expose mutable exports',
		async (module) => {
			const root = project({
				'package.json': '{"type":"commonjs"}',
				'tsconfig.json': JSON.stringify({ compilerOptions: { module } }),
				'Frame.tsx': `import type { ReactElement } from 'react';
function Frame({ children }: { children: ReactElement }) { return <section>{children}</section> }
export { Frame as Box };`,
				'Caller.tsx': `import { Box } from './Frame.tsx';
export function App() { return <Box><i /></Box> }`,
			});
			const { files } = await runCodemod([root], { root, write: false, strong: true });
			const output = files.find((file) => file.output === 'Caller.tsrx');
			expect(output.rules['element-child-prop']).toBeUndefined();
			expect(output.code).toContain('<Box><i /></Box>');
		},
	);

	it.each([false, true])(
		'reports a nested element-only child through a selected path alias (Strong: %s)',
		async (strong) => {
			const caller = `import { Frame as Box } from '@/Frame';
export function View() { return <Box><i /></Box> }`;
			const originals = {
				'package.json': '{"type":"module"}',
				'tsconfig.json': JSON.stringify({
					compilerOptions: {
						strict: true,
						jsx: 'react-jsx',
						moduleResolution: 'bundler',
						paths: { '@/*': ['./src/*'], '@frame': ['./src/Frame.tsx'] },
					},
				}),
				'src/Frame.tsx': `import type { ReactElement, ReactNode } from 'react';
export function Frame({ children }: { children: ReactElement }) { return <section>{children}</section> }
export function Broad({ children }: { children: ReactNode }) { return <section>{children}</section> }`,
				'Alias.tsx': caller,
				'FixedAlias.tsx': caller.replace('@/Frame', '@frame'),
				'nested/Separate.tsx': caller,
				'nested/tsconfig.json':
					'{"extends":"../tsconfig.json","compilerOptions":{"paths":{"@/*":["./*"]}}}',
				'nested/Frame.tsx': `import type { ReactNode } from 'react';
export function Frame({ children }: { children: ReactNode }) { return <section>{children}</section> }`,
				'Explicit.tsx': caller.replace('<Box><i /></Box>', '<Box children={<i />} />'),
				'Broad.tsx': caller.replace('Frame as', 'Broad as'),
				'Unsupported.tsx': `import { Frame as Box } from '@/Frame';
export function View(props: {}) { return <main><Box {...props}><i /></Box><Box>{/* keep */}<i /></Box></main> }`,
				'Relative.tsx': caller.replace('@/Frame', './src/Frame'),
			};
			const root = project(originals);
			const cli = path.join(import.meta.dirname, '../dist/bin.js');
			const files = [
				'Relative.tsx',
				...Object.keys(originals).filter(
					(file) => file.endsWith('.tsx') && file !== 'Relative.tsx',
				),
			];
			const mode = strong ? ['--strong'] : [];
			const run = (selected, ...flags) =>
				spawnSync(process.execPath, [cli, ...selected, ...mode, '--json', ...flags], {
					cwd: root,
					encoding: 'utf8',
				});
			const report = run(files, '--print');
			expect(report.status).toBe(1);
			const preview = new Map(JSON.parse(report.stdout).files.map((file) => [file.file, file]));
			const note = expect.objectContaining({
				rule: 'element-child-path-alias',
				line: 2,
				severity: 'error',
				message: expect.stringMatching(/@\/Frame.*runtime.*children/),
			});
			expect(preview.get('Alias.tsx').notes).toEqual([note]);
			expect(preview.get('FixedAlias.tsx').notes).toEqual([
				expect.objectContaining({
					rule: 'element-child-path-alias',
					severity: 'error',
					message: expect.stringContaining('@frame'),
				}),
			]);
			for (const name of ['Alias.tsx', 'FixedAlias.tsx']) {
				expect(preview.get(name).rules['element-child-prop']).toBeUndefined();
				expect(preview.get(name).code).toContain('<Box><i /></Box>');
			}
			expect(preview.get('Alias.tsx').code).toContain('@/Frame.tsrx');
			expect(preview.get('Relative.tsx').rules['element-child-prop']).toBe(1);
			expect(preview.get('Explicit.tsx').notes).toEqual([]);
			expect(preview.get('Broad.tsx').notes).toEqual([]);
			expect(preview.get('nested/Separate.tsx').notes).toEqual([]);
			expect(preview.get('Unsupported.tsx').notes).toEqual([]);
			expect(run(['Alias.tsx'], '--print').status).toBe(0);

			const write = run(files);
			expect(write.status).toBe(1);
			expect(JSON.parse(write.stdout).files).toEqual([
				expect.objectContaining({ file: 'Alias.tsx', changed: false, notes: [note] }),
			]);
			expect(fs.readdirSync(root).sort()).toEqual(
				[
					...files.filter((file) => !file.includes('/')),
					'nested',
					'package.json',
					'src',
					'tsconfig.json',
				].sort(),
			);
			expect(fs.readdirSync(path.join(root, 'src'))).toEqual(['Frame.tsx']);
			expect(fs.readdirSync(path.join(root, 'nested')).sort()).toEqual([
				'Frame.tsx',
				'Separate.tsx',
				'tsconfig.json',
			]);
			for (const [file, code] of Object.entries(originals))
				expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(code);
		},
	);

	it('warns only for narrow, unmarked children on a TSRX component', async () => {
		const root = project({
			'foreign.ts': 'export interface ReactElement { label: string }',
			'Controls.tsx': `import { isValidElement, type ReactElement as Child, type ReactNode } from "react";
import type { ReactElement } from "./foreign";
export function List(p: { children?: (Child | null)[] | null }) { return <div>{p.children}</div>; }
export function Broad(p: { children: ReactNode }) { return <div>{p.children}</div>; }
export function Mixed(p: { children: Child | string }) { return <div>{p.children}</div>; }
export function Unrelated(p: { children: ReactElement }) { return <b>{p.children.label}</b>; }
export function Named(p: { icon: Child }) { return <div>{p.icon}</div>; }
export function Inspector({ children }: { children: Child }) { return isValidElement(children) ? <b /> : null; }
`,
		});
		const [tsrx] = (await runCodemod([path.join(root, 'Controls.tsx')], { root, write: false }))
			.files;
		expect(tsrx.code).toContain('descriptorChildren(');
		expect(tsrx.notes.filter((note) => note.rule === 'element-children')).toEqual([
			expect.objectContaining({ severity: 'warning', line: 3 }),
		]);
		const [tsx] = (await runCodemod([root], { write: false, target: 'tsx' })).files;
		expect(tsx.notes.some((note) => note.rule === 'element-children')).toBe(false);
	});

	it.each(['Item.tsrx', 'Item.jsx', ...(ts.sys.useCaseSensitiveFileNames ? [] : ['item.jsx'])])(
		'reports a rename collision (%s) before writing',
		async (other) => {
			const original = {
				'package.json': '{ "name": "app" }',
				'index.html': '<script type="module" src="./First.tsx"></script>',
				'First.tsx': 'export const First = () => <div />;',
				'Item.tsx': 'import { First } from "./First.tsx"; export const Item = () => <First />;',
				[other]: other.endsWith('.tsrx')
					? 'export function Item() @{ <p /> }'
					: 'export const Item = () => <i />;',
			};
			const root = project(original);
			for (const write of [false, true]) {
				const result = await runCodemod([root], { write });
				expect(result.files.flatMap((file) => file.notes)).toContainEqual(
					expect.objectContaining({
						severity: 'error',
						message: expect.stringMatching(/item\.tsrx/i),
					}),
				);
				expect(result.files.filter((file) => file.changed).map((file) => file.output)).toEqual(
					write ? [] : ['First.tsrx'],
				);
				if (!write) {
					const conflicts = result.files.filter((file) =>
						file.notes.some((note) => note.rule === 'rename-conflict'),
					);
					const blocked = other.endsWith('.tsrx') ? ['Item.tsx'] : ['Item.tsx', other];
					expect(conflicts.map((file) => file.file).sort()).toEqual(blocked.sort());
					for (const file of conflicts) {
						expect(file.output).toBe(file.file);
						expect(file.code).toBe(original[file.file]);
					}
				}
				expect(fs.readdirSync(root).sort()).toEqual(Object.keys(original).sort());
				for (const [name, source] of Object.entries(original))
					expect(fs.readFileSync(path.join(root, name), 'utf8')).toBe(source);
			}
		},
	);

	it('reports a rename collision through a symlinked directory before writing', async () => {
		const original = {
			'package.json': '{ "name": "app" }',
			'index.html': '<script type="module" src="./First.tsx"></script>',
			'First.tsx': 'export const First = () => <div />;',
			'Item.tsx': 'export const Item = () => <i />;',
		};
		const root = project(original);
		fs.symlinkSync('.', path.join(root, 'linked'), 'dir');
		const paths = [root, path.join(root, 'linked/Item.tsx')];
		for (const write of [false, true]) {
			const { files } = await runCodemod(paths, { write });
			expect(files.find(({ file }) => file === 'linked/Item.tsx')).toMatchObject({
				output: 'linked/Item.tsx',
				changed: false,
				notes: [
					expect.objectContaining({
						rule: 'rename-conflict',
						severity: 'error',
						message: expect.stringMatching(/linked\/Item\.tsrx.*Item\.tsx/),
					}),
				],
			});
			expect(files.filter(({ changed }) => changed).map(({ output }) => output)).toEqual(
				write ? [] : ['First.tsrx'],
			);
			if (!write) expect(files.find(({ file }) => file === 'Item.tsx').output).toBe('Item.tsx');
			expect(fs.readdirSync(root).sort()).toEqual([...Object.keys(original), 'linked'].sort());
			for (const [file, source] of Object.entries(original))
				expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(source);
		}
	});

	it.each([
		['linked', 'src', 'Caller.ts', false],
		['src', 'linked', 'Caller.ts', false],
		['linked', 'src', 'index.html', false],
		['src', 'linked', 'index.html', false],
		['linked', 'src', 'Caller.ts', true],
		['src', 'linked', 'Caller.ts', true],
		['linked', 'src', 'index.html', true],
		['src', 'linked', 'index.html', true],
	])(
		'checks a linked rename from %s to a caller in %s through %s (case variant %s)',
		async (selected, used, issuer, caseVariant) => {
			const script = (file) => `<script type="module" src="./${file}"></script>`;
			/** @type {Record<string, string>} */
			const original = {
				'package.json': '{"name":"app","type":"module"}',
				'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
				'index.html': script('First.tsx'),
				'First.tsx':
					"import { useState } from 'react'; export function First(){const [n]=useState(1); return <b>{n}</b>}",
				'src/Part.tsx': 'export function Part(){return <i/>}',
			};
			const root = project(original);
			fs.symlinkSync('src', path.join(root, 'linked'), 'dir');
			const insensitive = fs.existsSync(path.join(root, 'src/part.tsx'));
			const variant = caseVariant && (!insensitive || process.platform === 'darwin');
			const distinct = variant && !insensitive;
			const name = variant ? 'part' : 'Part';
			// Select an authored case variant too, to exercise lookup of the stored leaf.
			const selectedName = variant && insensitive && selected === 'linked' ? 'pArT' : 'Part';
			/** @param {string} file @param {string} code */
			const save = (file, code) => {
				original[file] = code;
				fs.writeFileSync(path.join(root, file), code);
			};
			if (distinct) save('src/part.tsx', 'export function Part(){return <aside/>}');
			if (issuer === 'index.html')
				save(issuer, original[issuer] + script(used + '/' + name + '.tsx'));
			else save(issuer, `export { Part } from './${used}/${name}';`);
			const source = selected + '/' + selectedName + '.tsx';
			const output = source.replace(/\.tsx$/, '.tsrx');
			const inputs = ['First.tsx', source].map((file) => path.join(root, file));
			const options = { root, verify: false };
			const note = expect.objectContaining({
				rule: 'rename-conflict',
				severity: 'error',
				message: expect.stringContaining(issuer),
			});
			const preview = await runCodemod(inputs, { ...options, write: false });
			if (distinct) {
				const result = await runCodemod(inputs, options);
				for (const report of [preview, result]) {
					expect(report.files.map((file) => file.output)).toEqual(['First.tsrx', output]);
					expect(report.files.flatMap((file) => file.notes)).toEqual([]);
				}
				expect(fs.existsSync(path.join(root, output))).toBe(true);
				expect(fs.readFileSync(path.join(root, 'src/part.tsx'), 'utf8')).toBe(
					original['src/part.tsx'],
				);
				const caller = fs.readFileSync(path.join(root, issuer), 'utf8');
				expect(caller).toBe(original[issuer].replace('First.tsx', 'First.tsrx'));
				return;
			}
			expect(preview.files).toEqual([
				expect.objectContaining({ file: 'First.tsx', output: 'First.tsrx' }),
				expect.objectContaining({ file: source, output, notes: [note] }),
			]);
			const result = await runCodemod(inputs, options);
			expect(result.files).toEqual([
				expect.objectContaining({
					file: source,
					output: source,
					changed: false,
					code: original['src/Part.tsx'],
					notes: [note],
				}),
			]);
			expect(fs.existsSync(path.join(root, 'First.tsrx'))).toBe(false);
			expect(fs.existsSync(path.join(root, output))).toBe(false);
			for (const [file, code] of Object.entries(original))
				expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(code);
		},
	);

	it.each(['Caller.ts', 'index.html'])(
		'reports a Unicode-alternate module spelling in %s before writing',
		async (issuer) => {
			const file = 'Caf\u00e9.tsx';
			const alternate = file.normalize('NFD');
			const source = 'export function Cafe(){return <b />;}';
			const root = project({
				[file]: source,
				'First.tsx': 'export function First(){return <i />;}',
			});
			const alternatePath = path.join(root, alternate);
			const sameFile = fs.existsSync(alternatePath);
			const unrelated = 'export function Cafe(){return <aside />;}';
			if (!sameFile) fs.writeFileSync(alternatePath, unrelated);
			const caller =
				issuer === 'index.html'
					? `<script type="module" src="./${alternate}"></script>`
					: `export { Cafe } from './${alternate}';`;
			fs.writeFileSync(path.join(root, issuer), caller);
			const inputs = ['First.tsx', file].map((name) => path.join(root, name));
			const options = { root, verify: false };
			const preview = await runCodemod(inputs, { ...options, write: false });
			const written = await runCodemod(inputs, { ...options, write: true });
			const output = file.replace(/\.tsx$/, '.tsrx');
			if (!sameFile) {
				expect(written.files.map(({ output }) => output)).toEqual(['First.tsrx', output]);
				expect(fs.readFileSync(alternatePath, 'utf8')).toBe(unrelated);
			} else {
				const conflict = expect.objectContaining({
					rule: 'rename-conflict',
					severity: 'error',
					message: expect.stringContaining(issuer),
				});
				expect(preview.files.find((row) => row.file === file)?.notes).toEqual([conflict]);
				expect(written.files).toEqual([
					expect.objectContaining({ file, output: file, changed: false, notes: [conflict] }),
				]);
				expect(fs.readFileSync(inputs[1], 'utf8')).toBe(source);
				expect(fs.existsSync(path.join(root, 'First.tsrx'))).toBe(false);
				expect(fs.existsSync(path.join(root, output))).toBe(false);
			}
			expect(fs.readFileSync(path.join(root, issuer), 'utf8')).toBe(caller);
		},
	);

	it('preserves path-like display text in a selected module', async () => {
		const text = './linked/Part.tsx';
		const root = project({
			'Label.tsx': `export function Label(){return <b>{'${text}'}</b>}`,
			'src/Part.tsx': 'export function Part(){return <i/>}',
		});
		fs.symlinkSync('src', path.join(root, 'linked'), 'dir');
		const { files } = await runCodemod([root], { verify: false });
		expect(files.map(({ output }) => output)).toEqual(['Label.tsrx', 'src/Part.tsrx']);
		expect(files.flatMap(({ notes }) => notes)).toEqual([]);
		expect(fs.readFileSync(path.join(root, 'Label.tsrx'), 'utf8')).toContain(text);
	});

	it('uses filesystem directory identity for differently normalized symlink targets', async () => {
		const parent = 'Cafe\u0301';
		const source = 'export const Item = () => <i />;';
		const root = project({ [parent + '/Item.tsx']: source });
		const alternate = parent.normalize('NFC');
		const alternatePath = path.join(root, alternate);
		const sameDirectory = fs.existsSync(alternatePath);
		if (!sameDirectory) {
			fs.mkdirSync(alternatePath);
			fs.writeFileSync(path.join(alternatePath, 'Item.tsx'), source.replace('<i />', '<b />'));
		}
		fs.symlinkSync(alternate, path.join(root, 'linked'), 'dir');
		const paths = [parent + '/Item.tsx', 'linked/Item.tsx'];
		const inputs = paths.map((file) => path.join(root, file));
		const preview = await runCodemod(inputs, { root, write: false, verify: false });
		const result = await runCodemod(inputs, { root, write: true, verify: false });
		if (sameDirectory) {
			expect(preview.files.map(({ file }) => file)).toEqual(paths);
			expect(result.files.map(({ file }) => file)).toEqual(paths.slice(1));
			for (const file of [...preview.files, ...result.files]) {
				expect(file).toMatchObject({
					output: file.file,
					changed: false,
					notes: [expect.objectContaining({ rule: 'rename-conflict', severity: 'error' })],
				});
			}
			expect(fs.readdirSync(path.join(root, parent))).toEqual(['Item.tsx']);
			expect(fs.readFileSync(inputs[0], 'utf8')).toBe(source);
		} else {
			const outputs = paths.map((file) => file.replace(/\.tsx$/, '.tsrx'));
			for (const { files } of [preview, result]) {
				expect(files.map(({ output }) => output)).toEqual(outputs);
				expect(files.flatMap(({ notes }) => notes)).toEqual([]);
			}
			expect(fs.readFileSync(path.join(root, outputs[0]), 'utf8')).toContain('<i />');
			expect(fs.readFileSync(path.join(root, outputs[1]), 'utf8')).toContain('<b />');
			expect(inputs.some((file) => fs.existsSync(file))).toBe(false);
		}
	});

	it('checks normalization-equivalent destination names using filesystem lookup', async () => {
		const decomposed = 'Ite\u0301m';
		const composed = decomposed.normalize('NFC');
		const first = decomposed + '.tsx';
		const source = 'export const A = () => <b />;';
		const root = project({ [first]: source });
		const existing = path.join(root, first);
		const aliases = fs.existsSync(path.join(root, composed + '.tsx'));
		const normalizationInsensitive = process.platform === 'darwin' && aliases;
		// The native lookup rule is scoped to macOS. Use a separate name on other
		// normalizing mounts so the ordinary successful-migration control still runs.
		const other = aliases && !normalizationInsensitive ? 'Other' : composed;
		const second = other + '.jsx';
		const original = {
			'package.json': '{ "name": "app" }',
			'index.html': '<script type="module" src="./First.tsx"></script>',
			'First.tsx': 'export const First = () => <div />;',
			[first]: source,
			[second]: 'export const B = () => <i />;',
		};
		for (const [name, content] of Object.entries(original))
			fs.writeFileSync(path.join(root, name), content);
		// A different directory entry can still have the same inode.
		fs.linkSync(existing, path.join(root, 'Alias.tsx'));
		const paths = ['First.tsx', first, second, 'Alias.tsx'].map((name) => path.join(root, name));
		const options = { root, verify: false };
		const preview = await runCodemod(paths, { ...options, write: false });
		if (normalizationInsensitive) {
			const conflicted = preview.files.filter(({ notes }) =>
				notes.some(({ rule }) => rule === 'rename-conflict'),
			);
			expect(conflicted.map(({ file, output, changed }) => [file, output, changed])).toEqual([
				[first, first, false],
				[second, second, false],
			]);
			expect(preview.files.filter(({ changed }) => changed).map(({ output }) => output)).toEqual([
				'First.tsrx',
				'Alias.tsrx',
			]);
			const result = await runCodemod(paths, { ...options, write: true });
			expect(result.files).toEqual([
				expect.objectContaining({
					file: second,
					output: second,
					changed: false,
					notes: [expect.objectContaining({ rule: 'rename-conflict', severity: 'error' })],
				}),
			]);
			for (const [file, source] of Object.entries(original))
				expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(source);
			expect(fs.readFileSync(path.join(root, 'Alias.tsx'), 'utf8')).toBe(original[first]);
			expect(fs.readdirSync(root).sort()).toEqual([...Object.keys(original), 'Alias.tsx'].sort());
		} else {
			const outputs = ['First.tsrx', decomposed + '.tsrx', other + '.tsrx', 'Alias.tsrx'];
			const result = await runCodemod(paths, { ...options, write: true });
			for (const { files } of [preview, result]) {
				expect(files.map(({ output }) => output)).toEqual(outputs);
				expect(files.flatMap(({ notes }) => notes)).toEqual([]);
			}
			expect(fs.readFileSync(path.join(root, outputs[1]), 'utf8')).toContain('<b />');
			expect(fs.readFileSync(path.join(root, outputs[2]), 'utf8')).toContain('<i />');
			expect(fs.readFileSync(path.join(root, outputs[3]), 'utf8')).toContain('<b />');
			expect(paths.some((file) => fs.existsSync(file))).toBe(false);
			expect(fs.readFileSync(path.join(root, 'index.html'), 'utf8')).toBe(
				original['index.html'].replace('./First.tsx', './First.tsrx'),
			);
			expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toBe(
				original['package.json'],
			);
		}
	});

	it('renames separate file symlinks without removing their shared target', async () => {
		const source = 'export const Item = () => <i />;';
		const root = project({ 'Item.tsx': source });
		const files = ['One.tsx', 'Two.tsx'].map((name) => path.join(root, name));
		for (const file of files) fs.symlinkSync('Item.tsx', file);
		const { files: results } = await runCodemod(files, { root });
		expect(results.map(({ output }) => output)).toEqual(['One.tsrx', 'Two.tsrx']);
		expect(results.flatMap(({ notes }) => notes)).toEqual([]);
		expect(fs.readdirSync(root).sort()).toEqual(['Item.tsx', 'One.tsrx', 'Two.tsrx']);
		expect(fs.readFileSync(path.join(root, 'Item.tsx'), 'utf8')).toBe(source);
	});

	it('reports mixed-project collisions alongside other Strong candidates in the CLI', () => {
		const root = project({
			'package.json': '{"name":"app"}',
			'Legacy.tsx': 'export const Legacy = () => <i />;',
			'Legacy.tsrx': 'export function Legacy() @{ <b /> }',
			'View.tsx': 'import { Legacy } from "./Legacy.tsx"; export const View = () => <Legacy />;',
		});
		const result = spawnSync(
			process.execPath,
			[path.join(REPO, 'packages/codemod/dist/bin.js'), root, '--strong', '--print', '--json'],
			{ encoding: 'utf8' },
		);
		expect(result.status).toBe(1);
		const { files } = JSON.parse(result.stdout);
		expect(files).toEqual([
			expect.objectContaining({ file: 'Legacy.tsx', changed: false }),
			expect.objectContaining({
				file: 'View.tsx',
				output: 'View.tsrx',
				strong: true,
				code: expect.stringContaining('"./Legacy.tsx"'),
			}),
		]);
		expect(fs.readdirSync(root).sort()).toEqual([
			'Legacy.tsrx',
			'Legacy.tsx',
			'View.tsx',
			'package.json',
		]);
	});

	it('renames relative HTML module paths without rewriting their URL suffix or other text', async () => {
		const src = "./Page.tsx?mode=warm&amp;label=it's#section";
		const script = `<script data-src="${src}" TYPE="module" SRC = "${src}"></script>`;
		const html = [
			`<!-- ${script} -->`,
			`<script>const example = ${JSON.stringify(script.replace('</script>', ''))};</script>`,
			`<script type="module" vite-ignore src="${src}"></script>`,
			`<svg><script xlink:type="module" src="${src}"></script></svg>`,
			`<script type="module" src="//cdn.example/Page.tsx?mode=warm"></script>`,
			script,
		].join('\n');
		const root = project({
			'package.json': '{"type":"module"}',
			'index.html': html,
			'src/nested.html': '<script type="module" src=\'../Page.tsx#section\'></script>',
			'public/redirect.html':
				'<base href="./elsewhere/"><script type="module" src="../Page.tsx?mode=warm"></script>',
			'Page.tsx': 'export const Page = () => <h1 />;',
		});

		const result = await runCodemod([path.join(root, 'Page.tsx')], { verify: false });

		const read = (/** @type {string} */ name) => fs.readFileSync(path.join(root, name), 'utf8');
		expect(result.html.sort()).toEqual(['index.html', 'src/nested.html']);
		expect(read('index.html')).toBe(
			html.slice(0, -script.length) +
				script.replace(`SRC = "${src}`, 'SRC = "' + src.replace('.tsx', '.tsrx')),
		);
		expect(read('src/nested.html')).toBe(
			'<script type="module" src=\'../Page.tsrx#section\'></script>',
		);
		expect(read('public/redirect.html')).toBe(
			'<base href="./elsewhere/"><script type="module" src="../Page.tsx?mode=warm"></script>',
		);
		expect(fs.existsSync(path.join(root, 'Page.tsrx'))).toBe(true);
		expect(fs.existsSync(path.join(root, 'Page.tsx'))).toBe(false);
	});

	it('follows nested Vite entry scripts without treating inactive bases as document bases', async () => {
		const html = [
			'<html><head><noscript><base href="/elsewhere/"></noscript></head><body>',
			'<template><template><base href="/elsewhere/"><script type="module" src="./Page.tsx"></script></template></template>',
			'<noscript><base href="/elsewhere/"><script type="module" src="./Page.tsx#other"></script></noscript>',
			'<svg><script type="module" src="./Page.tsx"></script></svg>',
			'<script type="module" src="./Page.tsx?mode=warm"></script>',
			'</body></html>',
		].join('\n');
		const root = project({
			'package.json': '{"type":"module"}',
			'index.html': html,
			'public/redirect.html':
				'<base href="/elsewhere/"><script type="module" src="../Page.tsx"></script>',
			'Page.tsx': 'export const Page = () => <h1 />;',
		});

		const result = await runCodemod([path.join(root, 'Page.tsx')], { verify: false });

		expect(result.html.sort()).toEqual(['index.html', 'public/redirect.html']);
		expect(fs.readFileSync(path.join(root, 'index.html'), 'utf8')).toBe(
			html.replaceAll('./Page.tsx', './Page.tsrx'),
		);
		expect(fs.readFileSync(path.join(root, 'public/redirect.html'), 'utf8')).toContain(
			'src="../Page.tsrx"',
		);
	});

	it('renames template modules and rewrites every import of them', async () => {
		const root = project({
			'package.json':
				'{\n  "name": "app",\n  "devDependencies": { "@radix-ui/react-slot": "^1.2.0" }\n}\n',
			'index.html': '<script type="module" src="/src/main.tsx"></script>',
			'vite.config.ts':
				"import react from '@vitejs/plugin-react';\nexport default { plugins: [react()] };\n",
			'src/main.tsx':
				"import { createRoot } from 'react-dom/client';\nimport { App } from './App';\n\nfunction Root() {\n\treturn <App />;\n}\n\ncreateRoot(document.getElementById('root')!).render(<Root />);\n",
			'src/App.tsx':
				"import { useQuery } from '@tanstack/react-query';\nimport { Button } from './components';\n\nexport function App() {\n\tconst { data } = useQuery({ queryKey: ['x'], queryFn: () => 1 });\n\treturn <Button>{data}</Button>;\n}\n",
			'src/components/index.tsx':
				"import { Slot } from '@radix-ui/react-slot';\nexport function Button(props: { children: unknown }) {\n\treturn <Slot>{props.children as any}</Slot>;\n}\n",
			'src/routes.ts': "export const routes = [() => import('./App.tsx')];\n",
			// Build output is not source.
			'out/App.js':
				"import { jsx } from 'react/jsx-runtime';\nexport const App = () => jsx('p', {});\n",
		});
		const result = await runCodemod([root]);

		expect(result.files.map((file) => [file.file, file.output])).toEqual([
			['src/App.tsx', 'src/App.tsrx'],
			['src/components/index.tsx', 'src/components/index.tsrx'],
			['src/main.tsx', 'src/main.tsrx'],
			['src/routes.ts', 'src/routes.ts'],
		]);
		const read = (/** @type {string} */ name) => fs.readFileSync(path.join(root, name), 'utf8');
		expect(read('src/main.tsrx')).toContain("import { App } from './App.tsrx';");
		expect(read('src/App.tsrx')).toContain("import { Button } from './components/index.tsrx';");
		expect(read('src/App.tsrx')).toContain("import { useQuery } from '@octanejs/tanstack-query';");
		expect(read('src/routes.ts')).toContain("import('./App.tsrx')");
		expect(read('index.html')).toContain('src="/src/main.tsrx"');
		expect(fs.existsSync(path.join(root, 'src/App.tsx'))).toBe(false);
		// Configs belong to `octane init`.
		expect(read('vite.config.ts')).toContain('@vitejs/plugin-react');
		expect(read('out/App.js')).toContain("from 'react/jsx-runtime'");

		expect(result.packages).toEqual([
			{ from: '@tanstack/react-query', to: '@octanejs/tanstack-query' },
			{ from: '@radix-ui/react-slot', to: '@octanejs/radix' },
		]);
		// The bindings join package.json at their catalog versions, beside the
		// React package each replaces.
		const query = `^${catalogVersion('@octanejs/tanstack-query')}`;
		const radix = `^${catalogVersion('@octanejs/radix')}`;
		expect(result.dependencies).toEqual([
			{ name: '@octanejs/tanstack-query', range: query },
			{ name: '@octanejs/radix', range: radix },
		]);
		expect(read('package.json')).toBe(
			`{\n  "name": "app",\n  "devDependencies": {\n    "@octanejs/radix": "${radix}",\n    "@radix-ui/react-slot": "^1.2.0"\n  },\n  "dependencies": {\n    "@octanejs/tanstack-query": "${query}"\n  }\n}\n`,
		);
		expect(result.missing).toEqual([]);
		expect(result.files.flatMap((file) => file.diagnostics)).toEqual([]);
	});

	it.each(['null', '[]', '{"dependencies":"invalid"}'])(
		'preserves an invalid package manifest when adding bindings: %s',
		async (manifest) => {
			const root = project({
				'package.json': manifest,
				'App.tsx':
					'import * as Dialog from "@radix-ui/react-dialog"; export function App() { return <Dialog.Root />; }',
			});
			await expect(
				runCodemod([path.join(root, 'App.tsx')], { root, verify: false }),
			).rejects.toThrow();
			expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toBe(manifest);
		},
	);

	it('adds only bindings the project lacks, and names patches the bindings drop', async () => {
		const root = project({
			'package.json': '{ "name": "mono", "private": true }',
			'pnpm-lock.yaml': '',
			'pnpm-workspace.yaml':
				'packages:\n  - apps/*\npatchedDependencies:\n  "@legendapp/list@3.3.5": patches/@legendapp__list@3.3.5.patch\n  micromark@4.0.2: patches/micromark@4.0.2.patch\n',
			'patches/@tanstack+react-pacer+0.19.4.patch': '',
			'apps/web/package.json':
				'{ "name": "web", "dependencies": { "@octanejs/zustand": "^0.1.0", "@legendapp/list": "3.3.5" } }',
			'apps/web/src/App.tsx': [
				"import { LegendList } from '@legendapp/list/react';",
				"import { useDebouncer } from '@tanstack/react-pacer';",
				"import { create } from 'zustand';",
				'export const useStore = create(() => ({ n: 0 }));',
				'export function App({ items }: { items: string[] }) {',
				'\tuseDebouncer(() => {}, { wait: 10 });',
				'\treturn <LegendList data={items} renderItem={({ item }) => <p>{item}</p>} />;',
				'}',
				'',
			].join('\n'),
		});
		const web = path.join(root, 'apps/web');
		const manifest = fs.readFileSync(path.join(web, 'package.json'), 'utf8');
		const result = await runCodemod([web], { write: false, verify: false });
		expect(result.dependencies).toEqual([
			{
				name: '@octanejs/legendapp-list',
				range: `^${catalogVersion('@octanejs/legendapp-list')}`,
			},
			// TanStack publishes its adapters, so the catalog has no version for them.
			{ name: '@tanstack/octane-pacer', range: 'latest' },
		]);
		expect(result.patched).toEqual([
			{ name: '@legendapp/list', patch: '../../patches/@legendapp__list@3.3.5.patch' },
			{ name: '@tanstack/react-pacer', patch: '../../patches/@tanstack+react-pacer+0.19.4.patch' },
		]);
		// A dry run reports what it would add without adding it.
		expect(fs.readFileSync(path.join(web, 'package.json'), 'utf8')).toBe(manifest);
	});

	it('names the project to run `octane init` in by a path that resolves from here', () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/A.tsx': 'export function A() {\n\treturn <p />;\n}\n',
		});
		const cwd = project({});
		const output = execFileSync(
			process.execPath,
			[path.join(import.meta.dirname, '../dist/bin.js'), root, '--no-verify'],
			{ cwd, encoding: 'utf8' },
		);
		expect(output).toContain(`init\` in ${root} to wire`);
	});

	it('previews and writes through an explicitly selected local recipe', () => {
		const api = new URL('../dist/index.js', import.meta.url).href;
		const root = project({
			'package.json': '{}',
			'Card.tsx': 'export const Card = () => <p />;',
			'recipes/card #1.mjs': `
				import { runCodemod as migrate } from ${JSON.stringify(api)};
				export async function runCodemod(paths, options) {
					const result = await migrate(paths, options);
					result.files[0].notes.push({rule: 'card', severity: 'error', line: 1, message: 'Review the card.'});
					return result;
				}`,
		});
		const args = [
			path.join(import.meta.dirname, '../dist/bin.js'),
			'Card.tsx',
			'--recipe',
			'recipes/card #1.mjs',
			'--no-verify',
		];
		const options = { cwd: root, encoding: /** @type {const} */ ('utf8') };
		const preview = spawnSync(process.execPath, [...args, '--json', '--print'], options);
		expect(preview.status).toBe(1);
		const [file] = JSON.parse(preview.stdout).files;
		expect(file).toMatchObject({
			file: 'Card.tsx',
			output: 'Card.tsrx',
			notes: [{ rule: 'card' }],
		});
		expect(fs.existsSync(path.join(root, 'Card.tsrx'))).toBe(false);

		const applied = spawnSync(process.execPath, args, options);
		expect(applied.status).toBe(1);
		expect(applied.stdout).toContain('Review the card.');
		expect(fs.readFileSync(path.join(root, 'Card.tsrx'), 'utf8')).toBe(file.code);
		expect(fs.existsSync(path.join(root, 'Card.tsx'))).toBe(false);
	});

	it.each([
		['missing.mjs', 'missing.mjs'],
		['invalid.mjs', 'named runCodemod function export'],
	])('reports an unusable recipe (%s)', (recipe, message) => {
		const root = project({ 'invalid.mjs': 'export default () => {};' });
		const result = spawnSync(
			process.execPath,
			[path.join(import.meta.dirname, '../dist/bin.js'), '--recipe', recipe, '--json'],
			{ cwd: root, encoding: 'utf8' },
		);
		expect(result.status).toBe(2);
		expect(result.stderr).toContain(`Cannot load --recipe ${recipe}`);
		expect(result.stderr).toContain(message);
		expect(result.stdout).toBe('');
	});

	it.each(['json', 'text'])('writes the complete %s report to a pipe', (format) => {
		const json = format === 'json';
		const root = project({
			'package.json': '{}',
			'Card.tsx': [
				json ? '' : "import { findDOMNode } from 'react-dom'; export const find = findDOMNode;",
				'export const Card = () => <p />;',
				'// ' + 'x'.repeat(1024 * 1024) + ' end of input',
			].join('\n'),
		});
		const cli = path.join(import.meta.dirname, '../dist/bin.js');
		const { status, stdout } = spawnSync(
			process.execPath,
			[cli, root, '--print', '--no-verify', ...(json ? ['--json'] : [])],
			{
				encoding: 'utf8',
				maxBuffer: 2 * 1024 * 1024,
				env: { ...process.env, NO_COLOR: '1' },
			},
		);
		expect(status).toBe(json ? 0 : 1);
		if (json) {
			expect(JSON.parse(stdout).files[0].code.trimEnd().endsWith('end of input')).toBe(true);
		} else {
			expect(stdout).toMatch(/^✗ Card\.tsx → Card\.tsrx/);
			expect(stdout.trimEnd().endsWith('1 error(s) (dry run)')).toBe(true);
		}
	});

	it('reports unsupported computed React namespace members through the CLI', () => {
		const root = project({
			'package.json': '{}',
			'Profiler.tsx': `import * as React from 'react';
export const Profile = React['Profiler'];
export function View() { return <Profile id="test" onRender={() => {}}><b>Ready</b></Profile>; }`,
			'Default.tsx': `import R from 'react';
const Boundary = R[\`Profiler\`];
export { Boundary as Profile };
export function View() { return <Boundary id="test" onRender={() => {}}><b>Ready</b></Boundary>; }`,
			'Controls.tsx': `import * as React from 'react';
export const valid = React['isValidElement'];
export const read = (key: keyof typeof React) => React[key];
export function View(React: { Profiler: string }) {
	return <b>{React['Profiler']}</b>;
}`,
		});
		const { status, stdout } = spawnSync(
			process.execPath,
			[path.join(import.meta.dirname, '../dist/bin.js'), root, '--strong', '--print', '--json'],
			{ encoding: 'utf8' },
		);
		expect(status).toBe(1);
		const { files } = JSON.parse(stdout);
		for (const name of ['Profiler.tsx', 'Default.tsx']) {
			const file = files.find((item) => item.file === name);
			expect(file?.notes).toContainEqual({
				rule: 'unsupported-api',
				severity: 'error',
				line: 2,
				message: 'Octane has no \`Profiler\`; use the Octane devtools profiler.',
			});
		}
		const control = files.find((item) => item.file === 'Controls.tsx');
		expect(control?.notes.filter((note) => note.rule === 'unsupported-api')).toEqual([]);
		expect(control?.code).toContain("React['isValidElement']");
		expect(control?.code).toContain('React[key]');
		for (const name of ['Profiler', 'Default', 'Controls'])
			expect(fs.existsSync(path.join(root, name + '.tsrx'))).toBe(false);
	});

	it('mounts and updates a Strong component using literal bracket calls on a React namespace', async () => {
		const root = project({
			'label.ts': `let label = 'before';
export const readLabel = () => label;
export const updateLabel = () => { label = 'after'; };`,
			'Counter.tsx': `import * as React from 'react';
import { readLabel, updateLabel } from './label';
export const target = React['createRef']<HTMLButtonElement>();
export function Counter() {
	const [count, setCount] = React[\`useState\`](0);
	const text = React['useMemo'](() => readLabel());
	return <button ref={target} onClick={() => { updateLabel(); setCount(count + 1); }}>{String(count) + ':' + text}</button>;
}`,
		});
		fs.symlinkSync(
			path.join(REPO, 'packages/codemod/node_modules'),
			path.join(root, 'node_modules'),
		);
		const [file] = (
			await runCodemod([path.join(root, 'Counter.tsx')], { root, write: false, strong: true })
		).files;
		expect(file).toMatchObject({ strong: true, notes: [], diagnostics: [] });
		fs.writeFileSync(path.join(root, file.output), file.code);
		const dom = installDOM();
		try {
			const { act, createRoot, Counter, target, reactRef } = await bundleRuntime(
				root,
				'client',
				`export { act, createRoot } from 'octane';
export { createRef as reactRef } from 'react';
export * from './Counter.tsrx';`,
			);
			expect(Object.isSealed(target)).toBe(Object.isSealed(reactRef()));
			const container = dom.window.document.body;
			const app = createRoot(container);
			try {
				await act(async () => app.render(Counter));
				const button = container.querySelector('button');
				expect(button?.textContent).toBe('0:before');
				expect(target.current).toBe(button);
				await act(async () => button.click());
				expect(button.textContent).toBe('1:after');
			} finally {
				await act(async () => app.unmount());
			}
			expect(target.current).toBeNull();
		} finally {
			vi.unstubAllGlobals();
			dom.window.close();
		}
	});

	it.each([
		['optional call', "import * as R from 'react';", "R['useState']?.(0)"],
		['hook alias', "import * as R from 'react';", "R['useState']"],
		['member write', "import * as R from 'react';", "R['useState'] = () => [3]"],
		['namespace escape', "import * as R from 'react'; mutate(R);", "R['useState'](0)"],
		['default member', "import * as R from 'react'; mutate(R.default);", "R['useState'](0)"],
		['default import', "import R from 'react';", "R['useState'](0)"],
		[
			'combined namespace and default import',
			"import React, * as R from 'react'; mutate(React);",
			"R['useState'](0)",
		],
		['commented access', "import * as R from 'react';", "R[/* why */ 'useState'](0)"],
	])(
		'reports a computed React %s that requires manual migration',
		async (_, prefix, expression) => {
			const root = project({
				'View.tsx': `${prefix}\nexport const value = ${expression};\nexport function View() { return <b />; }`,
			});
			const [file] = (await runCodemod([root], { root, write: false, strong: true })).files;
			expect(file.notes).toContainEqual({
				rule: 'unsupported-api',
				severity: 'error',
				line: 2,
				message:
					'Computed React `useState` migration requires a direct call on a local React namespace import. Review the receiver and the call before migrating it.',
			});
			expect(file.code).toContain(expression);
		},
	);

	it.each(['useFormState', 'useFormStatus'])(
		'reports computed %s from both React packages',
		async (hook) => {
			const view = (module) =>
				`import * as R from '${module}';\nexport function View() { const value = R['${hook}'](); return <b>{String(value)}</b>; }`;
			const root = project({ 'React.tsx': view('react'), 'Dom.tsx': view('react-dom') });
			const { files } = await runCodemod([root], { root, write: false, strong: true });
			for (const file of files) {
				expect(file.notes).toContainEqual({
					rule: 'unsupported-api',
					severity: 'error',
					line: 2,
					message:
						file.file === 'React.tsx'
							? `React DOM exports \`${hook}\`. Check this computed React namespace access before migrating it.`
							: `Import React DOM's \`${hook}\` by name before migrating this computed access.`,
				});
				expect(file.code).toContain(`R['${hook}']()`);
			}
		},
	);

	it('uses the original ref allocator for refs mounted by a Strong component', async () => {
		const root = project({
			'View.tsx': `import * as React from 'react';
import { createRef as allocate, type RefObject } from 'react';
export const named = allocate<HTMLButtonElement>();
export const qualified = React.createRef<HTMLButtonElement>();
export function View(props: { target: RefObject<HTMLButtonElement | null> }) {
	return <button ref={props.target}>Ready</button>;
}`,
		});
		fs.symlinkSync(
			path.resolve(import.meta.dirname, '../node_modules'),
			path.join(root, 'node_modules'),
			'dir',
		);
		const [file] = (await runCodemod([root], { root, write: false, strong: true })).files;
		expect(file).toMatchObject({ strong: true, notes: [], diagnostics: [] });
		fs.writeFileSync(path.join(root, file.output), file.code);
		const dom = installDOM();
		try {
			const { act, createRoot, reactRef, View, named, qualified } = await bundleRuntime(
				root,
				'client',
				`export { act, createRoot } from 'octane';
export { createRef as reactRef } from 'react';
export * from './View.tsrx';`,
			);
			expect(named).not.toBe(qualified);
			const original = reactRef();
			for (const ref of [named, qualified]) {
				expect(Object.getOwnPropertyDescriptor(ref, 'current')).toEqual(
					Object.getOwnPropertyDescriptor(original, 'current'),
				);
				expect(Object.isSealed(ref)).toBe(Object.isSealed(original));
			}
			const container = dom.window.document.body;
			const app = createRoot(container);
			try {
				await act(async () => app.render(View, { target: named }));
				const button = container.querySelector('button');
				expect(button?.textContent).toBe('Ready');
				expect(named.current).toBe(button);
				await act(async () => app.render(View, { target: qualified }));
				expect(named.current).toBeNull();
				expect(qualified.current).toBe(button);
			} finally {
				await act(async () => app.unmount());
			}
			expect(qualified.current).toBeNull();
		} finally {
			vi.unstubAllGlobals();
			dom.window.close();
		}
	});

	it('is idempotent: a second run changes nothing', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/main.tsx':
				"import { createRoot } from 'react-dom/client';\nimport { App } from './App';\n\ncreateRoot(document.body).render(<App />);\n",
			'src/App.tsx':
				"import { useEffect, useState } from 'react';\nexport function App() {\n\tconst [n, setN] = useState(0);\n\tuseEffect(() => { document.title = String(n); });\n\treturn <button onClick={() => setN(n + 1)}>{n}</button>;\n}\n",
			'src/use-title.ts':
				"import { useEffect } from 'react';\nexport function useTitle(title: string) {\n\tuseEffect(() => { document.title = title; });\n}\n",
		});
		const first = await runCodemod([root]);
		expect(first.files.filter((file) => file.changed).map((file) => file.output)).toEqual([
			'src/App.tsrx',
			'src/main.tsrx',
			'src/use-title.ts',
		]);
		const second = await runCodemod([root]);
		expect(second.files.filter((file) => file.changed)).toEqual([]);
	});

	it.each([
		[
			'namespace',
			"import type * as React from 'react'; export type Props = React.ConsumerProps<React.ReactNode>;",
		],
		['inline', "export type Props = import('react').ConsumerProps<string>;"],
		['re-export', "export type { ReactNode, ConsumerProps } from 'react';"],
		[
			'value query on a namespace',
			"import type * as React from 'react'; export type Props = React.ComponentProps<typeof React.Profiler>;",
		],
		['inline value query', "export type Factory = typeof import('react').Profiler;"],
		[
			'qualified value query on a namespace',
			"import * as React from 'react'; export type Length = typeof React.Profiler.length; export const value = React.memo;",
		],
		[
			'inline qualified value query',
			"export type Length = typeof import('react').Profiler.length;",
		],
	])(
		'previews and blocks an unresolved React type projection before writing (%s)',
		(_kind, projection) => {
			const sources = {
				'package.json': '{"name":"app","type":"module"}',
				'App.tsx': projection + '\nexport function App() { return <div />; }',
				'Entry.ts': "export { App } from './App.tsx';",
				'First.tsx': 'export const First = () => <b />;',
			};
			const root = project(sources);
			const binary = path.join(import.meta.dirname, '../dist/bin.js');
			const run = (/** @type {string[]} */ options) =>
				spawnSync(
					process.execPath,
					[binary, 'First.tsx', 'App.tsx', '--no-project-types', '--json', ...options],
					{ cwd: root, encoding: 'utf8' },
				);
			const preview = run(['--print']);
			expect(preview.status).toBe(1);
			const candidate = JSON.parse(preview.stdout).files.find(
				(/** @type {import('../dist/types.js').FileResult} */ file) => file.file === 'App.tsx',
			);
			expect(candidate.output).toBe('App.tsrx');
			expect(candidate.code).toMatch(/(?:from |import\()['"]octane['"]/);
			expect(candidate.notes).toEqual([
				expect.objectContaining({ rule: 'react-type-projection', severity: 'error' }),
			]);
			for (const target of [[], ['--target', 'tsx']]) {
				const stopped = run(target);
				expect(stopped.status).toBe(1);
				expect(JSON.parse(stopped.stdout).files).toEqual([
					expect.objectContaining({
						file: 'App.tsx',
						output: 'App.tsx',
						changed: false,
						notes: [expect.objectContaining({ rule: 'react-type-projection', severity: 'error' })],
					}),
				]);
				expect(fs.readdirSync(root).sort()).toEqual(Object.keys(sources).sort());
				for (const [file, text] of Object.entries(sources))
					expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(text);
			}
		},
	);

	it('still writes an ordinary partial migration with an unsupported API', async () => {
		const source =
			"import { Profiler } from 'react'; export const App = () => <Profiler id='a' onRender={() => {}}><div /></Profiler>;";
		const root = project({ 'App.tsx': source });
		const result = await runCodemod([path.join(root, 'App.tsx')], { root, verify: false });
		expect(result.files[0].notes).toContainEqual(
			expect.objectContaining({ rule: 'unsupported-api', severity: 'error' }),
		);
		expect(fs.readFileSync(path.join(root, 'App.tsrx'), 'utf8')).toContain('<Profiler');
	});

	it('blocks a local React context Provider getter before writing', async () => {
		const context =
			"import { createContext as makeContext } from 'react'; const Theme = makeContext('default');";
		const get = 'get() { return Replacement; }';
		const descriptor = (/** @type {string} */ members) =>
			`Object.defineProperty(Theme, 'Provider', { configurable: true, ${members} });`;
		const getter = descriptor(get);
		const wrapped = `((Object as ObjectConstructor).defineProperty!)((Theme!), ('Provider' as const), ({ ${get} } satisfies PropertyDescriptor));`;
		const component = 'function Replacement({children}) { return <b>{children}</b>; }';
		const tag =
			'export const View = () => <Theme.Provider value="given"><span>child</span></Theme.Provider>;';
		const setters = {
			'GetSet.tsx': get + ', set(value) {}',
			'SetGet.tsx': "'set'(value) {}, " + get,
			'SetterFunction.tsx': 'set: function (value) {}, ' + get,
			'SetterArrow.tsx': get + ', set: (value) => {}',
		};
		const getters = {
			'GetterArrow.tsx': 'get: () => Replacement',
			'GetterFunction.tsx': 'get: function () { return Replacement; }',
			'GetterWrapped.tsx': 'get: (() => Replacement) satisfies () => typeof Replacement',
		};
		const sources = {
			'Caller.tsx': "import { View } from './View.tsx'; export const Caller = () => <View />;",
			'View.tsx': [context, component, getter, tag].join('\n'),
			'Wrapped.tsx': [context, component, wrapped, tag].join('\n'),
			'Optional.tsx': [
				context,
				component,
				wrapped.replace('defineProperty!)(', 'defineProperty!)?.('),
				tag,
			].join('\n'),
			...Object.fromEntries(
				Object.entries({ ...setters, ...getters }).map(([file, members]) => [
					file,
					[context, component, descriptor(members), tag].join('\n'),
				]),
			),
			'SetterOnly.tsx': [context, descriptor('set(value) {}'), tag].join('\n'),
			'GetterFactory.tsx': [
				context,
				'const getterFactory = () => () => Theme;',
				descriptor('get: getterFactory()'),
				tag,
			].join('\n'),
			'ForeignGetter.tsx': [
				context,
				'const Foreign = makeContext("foreign");',
				component,
				descriptor(getters['GetterArrow.tsx']).replace('Theme', 'Foreign'),
				tag,
			].join('\n'),
			'Control.tsx': [context, tag].join('\n'),
			'Shadowed.tsx': [
				context,
				component,
				'const Object = { defineProperty() {} };',
				wrapped,
				tag,
			].join('\n'),
			'Sibling.tsx': [context, component, getter.replace("'Provider'", "'other'"), tag].join('\n'),
			'Deferred.tsx': [context, component, `function install() { ${getter} }`, tag].join('\n'),
			'Dead.tsx': [context, component, `if (false) ${getter}`, tag].join('\n'),
			'EarlierTag.tsx': [
				context,
				component,
				'export const view = <Theme.Provider value="given"><span>child</span></Theme.Provider>;',
				getter,
			].join('\n'),
			'Ordinary.tsx': [component, 'const Theme = { Provider: Replacement };', getter, tag].join(
				'\n',
			),
		};
		const root = project(sources);
		const inputs = Object.keys(sources).map((file) => path.join(root, file));
		const note = expect.objectContaining({ rule: 'context-provider-getter', severity: 'error' });
		const options = { root, verify: false };
		const preview = await runCodemod(inputs, { ...options, write: false });
		const byFile = new Map(preview.files.map((file) => [file.file, file]));
		for (const file of [
			'View.tsx',
			'Wrapped.tsx',
			...Object.keys(setters),
			...Object.keys(getters),
		])
			expect(byFile.get(file).notes).toEqual([note]);
		for (const file of [
			'Control.tsx',
			'Optional.tsx',
			'SetterOnly.tsx',
			'GetterFactory.tsx',
			'ForeignGetter.tsx',
			'Shadowed.tsx',
			'Sibling.tsx',
			'Deferred.tsx',
			'Dead.tsx',
			'EarlierTag.tsx',
		]) {
			expect(byFile.get(file).notes).toEqual([]);
			expect(byFile.get(file).code).toContain('<Theme value="given">');
		}
		expect(byFile.get('Ordinary.tsx').notes).toEqual([]);
		expect(byFile.get('Ordinary.tsx').code).toContain('<Theme.Provider value="given">');

		const result = await runCodemod(inputs, options);
		expect(result.files).toEqual([
			expect.objectContaining({
				file: 'View.tsx',
				output: 'View.tsx',
				changed: false,
				code: sources['View.tsx'],
				notes: [note],
			}),
		]);
		expect(fs.readdirSync(root).sort()).toEqual(Object.keys(sources).sort());
		for (const [file, source] of Object.entries(sources))
			expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(source);
	});

	it('blocks a top-level alias read of a React context Provider getter before writing', async () => {
		const context =
			"import { createContext } from 'react'; const Theme = createContext('default');";
		const getter = "Object.defineProperty(Theme, 'Provider', { get() { return Replacement; } });";
		const replacement = 'function Replacement() { return "custom"; }';
		const alias = 'const Provide = Theme.Provider;';
		const render = 'export function View() { return <Provide value="given" />; }';
		const source = [context, replacement, getter, 'export ' + alias].join('\n');
		const caller = "import { Provide } from './provider.ts'; " + render;
		const sources = {
			'provider.ts': source,
			'View.tsx': caller,
			'Wrapped.tsx': [
				context,
				replacement,
				getter,
				'const Provide = ((Theme.Provider as typeof Theme.Provider)! satisfies typeof Theme.Provider);',
				render,
			].join('\n'),
			'Asserted.ts': [context, replacement, getter, 'const Provide = <any>Theme.Provider;'].join(
				'\n',
			),
			'Late.tsx': [context, replacement, alias, getter, render].join('\n'),
			'WrappedLate.tsx': [
				context,
				replacement,
				'const Provide = (Theme.Provider!);',
				getter,
				render,
			].join('\n'),
			'Hoisted.tsx': [
				context,
				replacement,
				'const Provide = read();',
				getter,
				'function read() { return Theme.Provider; }',
				render,
			].join('\n'),
		};
		const root = project(sources);
		const note = expect.objectContaining({ rule: 'context-provider-getter', severity: 'error' });
		const inputs = Object.keys(sources).map((file) => path.join(root, file));
		const options = { root, verify: false };
		const preview = await runCodemod(inputs, { ...options, write: false });
		expect(preview.files.map(({ file, notes }) => [file, notes])).toEqual([
			['provider.ts', [note]],
			['View.tsx', []],
			['Wrapped.tsx', [note]],
			['Asserted.ts', [note]],
			['Late.tsx', []],
			['WrappedLate.tsx', []],
			['Hoisted.tsx', []],
		]);
		expect((await runCodemod(inputs, options)).files).toEqual([
			expect.objectContaining({ file: 'provider.ts', changed: false, code: source, notes: [note] }),
		]);
		expect(fs.readdirSync(root).sort()).toEqual(Object.keys(sources).sort());
		expect(fs.readFileSync(inputs[0], 'utf8')).toBe(source);
		expect(fs.readFileSync(inputs[1], 'utf8')).toBe(caller);
	});

	it.each([
		['es2015', 'data.ts', './data', "Provider() { return 'original'; }"],
		['es2020', 'data.ts', './data', 'get Provider() { return Provider; }'],
		['es2022', 'data.tsx', './data', 'Provider: () => "original"'],
		['esnext', 'data.tsx', './data.tsx', 'Provider'],
		['esnext', 'dir/index.tsx', './dir/index', 'Provider'],
	])(
		'preserves a direct object member in %s from %s imported as %s (%s)',
		async (module, file, specifier, field) => {
			const root = project({
				'package.json': '{"name":"app","type":"module"}',
				'tsconfig.json': JSON.stringify({
					compilerOptions: { module, moduleResolution: 'bundler' },
				}),
				[file]: `const Provider = () => 'original';
			export const BadgeContext = {
				${field},
				Consumer() { return 'content'; },
			};`,
				'View.tsx': `import { BadgeContext as Badge } from '${specifier}';
const provide = Badge.Provider;
export function View() { return <b title={provide()}><Badge.Consumer>{(value) => value}</Badge.Consumer></b>; }`,
			});
			const result = await runCodemod([path.join(root, 'View.tsx')], { root, write: false });
			const view = result.files.find((file) => file.file === 'View.tsx').code;
			expect(view).toContain('const provide = Badge.Provider');
			expect(view).toContain('<Badge.Consumer>');
		},
	);

	it('blocks an eager capture of a locally replaced React context provider before writing', async () => {
		const context =
			"import { createContext } from 'react'; const Theme = createContext('default');";
		const replacement =
			'function Replacement({ value }: { value: string }) { return "replacement:" + value; }';
		const assignment = 'Object.assign(Theme, { Provider: Replacement });';
		const capture = 'export const Provider = Theme.Provider;';
		const source = [context, replacement, assignment, capture].join('\n');
		const view = `import { Provider } from './provider';
export function View() { return <b><Provider value="supplied"><i>supplied</i></Provider></b>; }`;
		const sources = {
			'provider.ts': source,
			'View.tsx': view,
			'Inline.ts': source.replace('Provider: Replacement', 'Provider: () => "inline"'),
			'Late.ts': [context, replacement, capture, assignment].join('\n'),
			'Shadowed.ts': source.replace(assignment, 'const Object = { assign() {} }; ' + assignment),
			'Self.ts': source.replace('Provider: Replacement', 'Provider: Theme'),
			'Sibling.ts': source.replace('Provider: Replacement', 'Other: Replacement'),
			'Optional.ts': source.replace('Object.assign(', 'Object.assign?.('),
			'Patched.ts': source.replace(assignment, 'Object.assign = () => Theme; ' + assignment),
			'Eval.ts': source.replace(assignment, "eval('Object.assign = () => Theme'); " + assignment),
			'PatchedInFunction.ts':
				source.replace(assignment, 'patch(); ' + assignment) +
				'\nfunction patch() { Object.assign = () => Theme; }',
			'ContextPatchedInFunction.ts':
				source.replace(assignment, 'patch(); ' + assignment) +
				"\nfunction patch() { Reflect.defineProperty(Theme, 'Provider', { get: () => Theme, set() {} }); }",
			'Restored.ts': source.replace(
				capture,
				'Object.assign(Theme, { Provider: Theme }); ' + capture,
			),
			'RestoredInDeclaration.ts': source.replace(
				capture,
				'export const reset = (Theme.Provider = Theme), Provider = Theme.Provider;',
			),
			'Reassigned.ts': source.replace(assignment, 'Replacement = Theme as never; ' + assignment),
		};
		const root = project({ 'package.json': '{"type":"module"}', ...sources });
		const options = { root, strong: true, verify: true };
		const note = expect.objectContaining({
			rule: 'context-provider-getter',
			severity: 'error',
			line: 4,
			message: expect.stringContaining('authored Provider replacement'),
		});
		const preview = await runCodemod(
			Object.keys(sources).map((file) => path.join(root, file)),
			{ ...options, write: false },
		);
		const diagnosed = preview.files.filter((row) =>
			row.notes.some(
				(note) =>
					note.rule === 'context-provider-getter' &&
					note.message.includes('authored Provider replacement'),
			),
		);
		expect(diagnosed.map((row) => row.file).sort()).toEqual(['Inline.ts', 'provider.ts']);
		for (const row of diagnosed) expect(row.notes).toContainEqual(note);
		const write = await runCodemod([path.join(root, 'provider.ts'), path.join(root, 'View.tsx')], {
			...options,
			write: true,
		});
		expect(write.files).toEqual([
			expect.objectContaining({ file: 'provider.ts', changed: false, notes: [note] }),
		]);
		expect(fs.readFileSync(path.join(root, 'provider.ts'), 'utf8')).toBe(source);
		expect(fs.readFileSync(path.join(root, 'View.tsx'), 'utf8')).toBe(view);
		expect(fs.existsSync(path.join(root, 'View.tsrx'))).toBe(false);
	});

	it('uses an unselected TSX object only when the relative import identifies that source', async () => {
		const root = project({
			'package.json': '{"name":"app","type":"module"}',
			'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
			'data.tsx': "export const BadgeContext = { Provider: () => 'original' };",
			'data.jsx':
				"import { createContext } from 'octane'; export const BadgeContext = createContext('fallback');",
			'View.tsx': `import { BadgeContext as Explicit } from './data.tsx';
import { BadgeContext as Ambiguous } from './data';
export function View() {
	return <><Explicit.Provider /><Ambiguous.Provider value="supplied" /></>;
}`,
		});
		const result = await runCodemod([path.join(root, 'View.tsx')], { root, write: false });
		const view = result.files.find((file) => file.file === 'View.tsx').code;
		expect(view).toContain('<Explicit.Provider />');
		expect(view).toContain('<Ambiguous value="supplied" />');
	});

	it('preserves the provider rewrite when a bundler can load a file ahead of a directory index', async () => {
		const root = project({
			'package.json': '{"name":"app","type":"module"}',
			'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
			'data/index.tsx': "export const BadgeContext = { Provider: () => 'object' };",
			'data.mjs': "export { BadgeContext } from './owner.ts';",
			'owner.ts':
				"import { createContext } from 'react'; export const BadgeContext = createContext('default');",
			'View.tsx': `import { BadgeContext } from './data';
export function View() { return <BadgeContext.Provider value="supplied"><b /></BadgeContext.Provider>; }`,
		});
		const result = await runCodemod([path.join(root, 'View.tsx'), path.join(root, 'owner.ts')], {
			root,
			write: false,
		});
		expect(result.files.find((file) => file.file === 'owner.ts').code).toContain("from 'octane'");
		expect(result.files.find((file) => file.file === 'View.tsx').code).toContain(
			'<BadgeContext value="supplied"><b /></BadgeContext>',
		);
	});

	it('preserves the context naming fallback across a CommonJS producer boundary', async () => {
		const root = project({
			'package.json': '{"name":"app"}',
			'tsconfig.json': '{"compilerOptions":{"module":"esnext","moduleResolution":"bundler"}}',
			'source/tsconfig.json': '{"compilerOptions":{"module":"commonjs"}}',
			'source/data.ts': `import { createContext } from 'octane';
export const ThemeContext = { Provider() { return 'original'; } };
exports.ThemeContext = createContext('default');`,
			'View.tsx': `import { ThemeContext } from './source/data';
export function View() { return <ThemeContext.Provider value="supplied"><b /></ThemeContext.Provider>; }`,
		});
		const result = await runCodemod([path.join(root, 'View.tsx')], { root, write: false });
		expect(result.files.find((file) => file.file === 'View.tsx').code).toContain(
			'<ThemeContext value="supplied"><b /></ThemeContext>',
		);
	});

	it('keeps migrated providers reachable through unselected re-exports and directory links', async () => {
		const root = project({
			'package.json': '{"name":"app","type":"module"}',
			'tsconfig.json': '{"compilerOptions":{"paths":{"@theme":["./link/theme.ts"]}}}',
			'owner/theme.ts':
				"import { createContext } from 'react'; export const ThemeContext = createContext('light');",
			'selected.ts': "export { ThemeContext } from './owner/theme';",
			'retained.ts': "export { ThemeContext } from './owner/theme';",
			'View.tsx': `import { ThemeContext as Selected } from './selected';
import { ThemeContext as Retained } from './retained';
import { ThemeContext as Linked } from './link/theme';
import { ThemeContext as Alias } from '@theme';
export function View() { return <Selected.Provider value="a"><Retained.Provider value="b"><Linked.Provider value="c"><Alias.Provider value="d" /></Linked.Provider></Retained.Provider></Selected.Provider>; }`,
		});
		fs.symlinkSync(path.join(root, 'owner'), path.join(root, 'link'), 'dir');
		const result = await runCodemod(
			['owner/theme.ts', 'selected.ts', 'View.tsx'].map((file) => path.join(root, file)),
			{ root, write: false },
		);
		expect(result.files.find((file) => file.file === 'View.tsx').code).toContain(
			'<Selected value="a"><Retained value="b"><Linked value="c"><Alias value="d" /></Linked></Retained></Selected>',
		);
	});

	it('migrates a selected direct context through one verified TypeScript path alias', async () => {
		const root = project({
			'package.json': '{"name":"app","type":"module"}',
			'tsconfig.json':
				'{"compilerOptions":{"strict":true,"target":"es2022","module":"esnext","moduleResolution":"bundler","jsx":"react-jsx","paths":{"@shade":["./shade.ts"],"@ordinary":["./ordinary.ts"]}}}',
			'shade.ts':
				"import { createContext } from 'react'; export const Shade = createContext('default');",
			'ordinary.ts': "export const BadgeContext = { Provider() { return 'original'; } };",
			'View.tsx': `import { Shade } from '@shade';
import { BadgeContext as Badge } from '@ordinary';
const provide = Badge.Provider;
export function View() { return <Shade.Provider value="night"><Shade.Consumer>{(value) => <b title={provide()}>{value}</b>}</Shade.Consumer></Shade.Provider>; }`,
		});
		fs.mkdirSync(path.join(root, 'node_modules/@types'), { recursive: true });
		for (const name of ['octane', 'react', 'react-dom'])
			fs.symlinkSync(
				fs.realpathSync(path.join(import.meta.dirname, '../node_modules', name)),
				path.join(root, 'node_modules', name),
				'dir',
			);
		for (const name of ['react', 'react-dom'])
			fs.symlinkSync(
				path.join(REPO, 'packages/octane/node_modules/@types', name),
				path.join(root, 'node_modules/@types', name),
				'dir',
			);
		const selected = ['shade.ts', 'ordinary.ts', 'View.tsx'].map((name) => path.join(root, name));
		const preview = await runCodemod(selected, { root, strong: true, verify: true, write: false });
		const view = preview.files.find(({ file }) => file === 'View.tsx');
		expect(view.notes.filter(({ rule }) => rule === 'context-path-alias')).toEqual([]);
		expect(view.code).toContain('<Shade value="night">');
		expect(view.code).not.toContain('Shade.Consumer');
		expect(view.code).toContain('const provide = Badge.Provider;');
		const written = await runCodemod(selected, { root, strong: true, verify: true });
		expect(written.files.find(({ file }) => file === 'View.tsx').changed).toBe(true);
		const dom = installDOM();
		try {
			const { createRoot, View } = await bundleRuntime(
				root,
				'client',
				"export { createRoot } from 'octane'; export { View } from './View.tsrx';",
			);
			const host = dom.window.document.createElement('div');
			const mounted = createRoot(host);
			mounted.render(View, {});
			expect(host.querySelector('b')?.outerHTML).toBe('<b title="original">night</b>');
			mounted.unmount();
		} finally {
			vi.unstubAllGlobals();
			dom.window.close();
		}
	});

	it.each([
		['an unresolved module', '@missing/ui', {}],
		[
			'an installed third-party package',
			'@vendor/ui',
			{
				'node_modules/@vendor/ui/package.json':
					'{"name":"@vendor/ui","type":"module","types":"./index.d.ts","exports":"./index.js"}',
				'node_modules/@vendor/ui/index.d.ts':
					'export declare const PackageContext: { Provider: (props: unknown) => unknown };',
				'node_modules/@vendor/ui/index.js':
					'export const PackageContext = { Provider: () => null };',
			},
		],
	])(
		'keeps a Context-named import from %s unchanged under a wildcard path pattern',
		async (_, module, extra) => {
			const root = project({
				...extra,
				'package.json': '{"name":"app","type":"module"}',
				'tsconfig.json':
					'{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","jsx":"react-jsx","paths":{"@*":["./local/*"]}}}',
				'View.tsx': `import { PackageContext } from '${module}'; export function View() { return <PackageContext.Provider value="night"><b /></PackageContext.Provider>; }`,
			});
			const result = await runCodemod([path.join(root, 'View.tsx')], {
				root,
				strong: true,
				verify: false,
			});
			expect(result.files.find(({ file }) => file === 'View.tsx').notes).not.toContainEqual(
				expect.objectContaining({ rule: 'context-path-alias' }),
			);
			expect(fs.readFileSync(path.join(root, 'View.tsrx'), 'utf8')).toContain(
				'<PackageContext.Provider value="night">',
			);
		},
	);

	it.each([
		['fallback alias targets', { '@shade': ['./missing.ts', './shade.ts'] }, true, {}],
		['overlapping alias patterns', { '@shade': ['./shade.ts'], '@*': ['./*.ts'] }, true, {}],
		[
			'a competing runtime sibling',
			{ '@shade': ['./shade.ts'] },
			true,
			{ 'shade.js': 'export const Shade = { Provider: () => null };' },
		],
		['an unselected React context', { '@shade': ['./shade.ts'] }, false, {}],
	])('blocks context alias migration with %s', async (_case, paths, selectContext, extra) => {
		const root = project({
			...extra,
			'package.json': '{"name":"app","type":"module"}',
			'tsconfig.json': JSON.stringify({
				compilerOptions: {
					strict: true,
					target: 'es2022',
					module: 'esnext',
					moduleResolution: 'bundler',
					jsx: 'react-jsx',
					paths,
				},
			}),
			'shade.ts':
				"import { createContext } from 'react'; export const Shade = createContext('default');",
			'View.tsx':
				'import { Shade } from \'@shade\'; export function View() { return <Shade.Provider value="night"><b /></Shade.Provider>; }',
		});
		fs.mkdirSync(path.join(root, 'node_modules/@types'), { recursive: true });
		for (const name of ['octane', 'react'])
			fs.symlinkSync(
				fs.realpathSync(path.join(import.meta.dirname, '../node_modules', name)),
				path.join(root, 'node_modules', name),
				'dir',
			);
		fs.symlinkSync(
			path.join(REPO, 'packages/octane/node_modules/@types/react'),
			path.join(root, 'node_modules/@types/react'),
			'dir',
		);
		const selected = [...(selectContext ? ['shade.ts'] : []), 'View.tsx'].map((name) =>
			path.join(root, name),
		);
		const before = selected.map((file) => fs.readFileSync(file, 'utf8'));
		const preview = await runCodemod(selected, { root, strong: true, verify: true, write: false });
		expect(preview.files.find(({ file }) => file === 'View.tsx').notes).toContainEqual(
			expect.objectContaining({ rule: 'context-path-alias', severity: 'error' }),
		);
		const written = await runCodemod(selected, { root, strong: true, verify: true });
		expect(written.files).toEqual([expect.objectContaining({ file: 'View.tsx', changed: false })]);
		expect(selected.map((file) => fs.readFileSync(file, 'utf8'))).toEqual(before);
		expect(fs.existsSync(path.join(root, 'View.tsrx'))).toBe(false);
	});

	it.each(['esnext', 'es2022'])(
		'reports selected context member reads through TypeScript path aliases before writing (%s)',
		async (module) => {
			const root = project({
				'package.json': '{"name":"app","type":"module"}',
				'tsconfig.json': JSON.stringify({
					compilerOptions: {
						module,
						moduleResolution: 'bundler',
						paths: {
							'@shade': ['./shade.ts'],
							'@ordinary': ['./ordinary.ts'],
							'@factory': ['./factory.ts'],
							'@default': ['./default.ts'],
							'@unselected': ['./unselected.ts'],
							'@shadowed': ['./shadowed'],
						},
					},
				}),
				'shade.ts':
					"import { createContext } from 'react'; export const Shade = createContext('default');",
				'ordinary.ts': "export const BadgeContext = { Provider: () => 'plain' };",
				'factory.ts': `function make() { return { Provider: () => 'plain' }; }
export const MadeContext = make();
export const Plain = make();`,
				'default.ts': "export default { Provider: () => 'plain' };",
				'unselected.ts':
					"import { createContext } from 'react'; export const Outside = createContext('default');",
				'shadowed.ts':
					"import { createContext } from 'react'; export const Shadowed = createContext('default');",
				'shadowed.js': "export const Shadowed = { Provider: () => 'plain' };",
				'View.tsx': `import { Shade } from '@shade';
import { BadgeContext } from '@ordinary';
import { MadeContext, Plain } from '@factory';
import DefaultContext from '@default';
import { Outside } from '@unselected';
import { Shadowed } from '@shadowed';
export function View() {
	return <Shade.Provider value="night">
		<Shade.Consumer>{(value) => <b>{value}</b>}</Shade.Consumer>
		<BadgeContext.Provider /><MadeContext.Provider /><DefaultContext.Provider />
		<Plain.Provider /><Outside.Provider /><Shadowed.Provider />
	</Shade.Provider>;
}`,
			});
			const selection = [
				'shade.ts',
				'ordinary.ts',
				'factory.ts',
				'default.ts',
				'shadowed.ts',
				'View.tsx',
			].map((file) => path.join(root, file));
			const before = selection.map((file) => fs.readFileSync(file, 'utf8'));
			const options = { root, projectTypes: false, verify: false };
			const { files } = await runCodemod(selection, { ...options, write: false });
			const view = files.find(({ file }) => file === 'View.tsx');
			const notes = view?.notes.filter(({ rule }) => rule === 'context-path-alias');
			expect(notes).toEqual(
				['Provider', 'Consumer', 'Provider', 'Provider', 'Provider'].map((member) =>
					expect.objectContaining({
						severity: 'error',
						message: expect.stringContaining(`${member} member`),
					}),
				),
			);
			expect(view?.code).toContain('<Shade.Consumer>');
			for (const name of [
				'Shade',
				'BadgeContext',
				'MadeContext',
				'DefaultContext',
				'Plain',
				'Outside',
				'Shadowed',
			])
				expect(view?.code).toContain(`<${name}.Provider`);
			expect(files.find(({ file }) => file === 'shade.ts')?.code).toContain("from 'octane'");
			const result = await runCodemod(selection, options);
			expect(result.files).toEqual([
				expect.objectContaining({ file: 'View.tsx', changed: false, notes: [notes[0]] }),
			]);
			expect(selection.map((file) => fs.readFileSync(file, 'utf8'))).toEqual(before);
			expect(fs.existsSync(path.join(root, 'View.tsrx'))).toBe(false);
		},
	);

	it.each([
		['a named context re-export', "export { Base as Shade } from './shade';", true],
		['a renamed context re-export chain', "export { Middle as Shade } from './inner';", true],
		[
			'a type-only context and a separate value export',
			"export type * from './shade';\nexport { Shade } from './ordinary';",
			false,
		],
		[
			'a competing TSRX module',
			"export { Base as Shade } from './shade';",
			false,
			{ 'shade.tsrx': 'export const Base = { Provider: () => null };' },
		],
		[
			'an attributed consumer import',
			"export { Base as Shade } from './shade';",
			true,
			{},
			" with { mode: 'runtime' }",
		],
	])(
		'keeps runtime context member ownership explicit through a TypeScript path alias with %s',
		async (_, barrel, blocked, rival, attribute = '') => {
			const root = project({
				...rival,
				'package.json': '{"name":"app","type":"module"}',
				'tsconfig.json':
					'{"compilerOptions":{"module":"esnext","moduleResolution":"bundler","jsx":"react-jsx","paths":{"@shade":["./barrel.ts"]}}}',
				'shade.ts':
					"import { createContext } from 'react'; export const Base = createContext('light'); export { Base as Shade };",
				'inner.ts': "export { Base as Middle } from './shade';",
				'ordinary.ts': 'export const Shade = { Provider: () => null };',
				'barrel.ts': barrel,
				'View.tsx': `import { Shade } from '@shade'${attribute};
export function View() { return <Shade.Provider value="night"><b /></Shade.Provider>; }`,
			});
			fs.mkdirSync(path.join(root, 'node_modules/@types'), { recursive: true });
			fs.symlinkSync(
				fs.realpathSync(path.join(import.meta.dirname, '../node_modules/react')),
				path.join(root, 'node_modules/react'),
				'dir',
			);
			const reactTypes = createRequire(path.join(REPO, 'packages/octane/package.json')).resolve(
				'@types/react/package.json',
			);
			fs.symlinkSync(path.dirname(reactTypes), path.join(root, 'node_modules/@types/react'), 'dir');
			const selection = ['shade.ts', 'inner.ts', 'ordinary.ts', 'barrel.ts', 'View.tsx'].map(
				(file) => path.join(root, file),
			);
			const before = selection.map((file) => fs.readFileSync(file, 'utf8'));
			const options = { root, strong: true, verify: false };
			const preview = await runCodemod(selection, { ...options, write: false });
			const notes = preview.files
				.find(({ file }) => file === 'View.tsx')
				?.notes.filter(({ rule }) => rule === 'context-path-alias');
			expect(notes).toEqual(
				blocked
					? [
							expect.objectContaining({
								severity: 'error',
								line: 2,
								message: expect.stringContaining('Provider member'),
							}),
						]
					: [],
			);
			const result = await runCodemod(selection, options);
			const output = path.join(root, 'View.tsrx');
			if (blocked) {
				expect(result.files).toEqual([
					expect.objectContaining({ file: 'View.tsx', changed: false, notes }),
				]);
				expect(selection.map((file) => fs.readFileSync(file, 'utf8'))).toEqual(before);
				expect(fs.existsSync(output)).toBe(false);
			} else {
				expect(fs.readFileSync(output, 'utf8')).toContain('<Shade.Provider value="night">');
			}
		},
	);

	it('rewrites `.Provider` only on values that are contexts', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/theme.ts':
				"import { createContext } from 'react';\nexport const Theme = createContext('light');\n",
			'src/index.ts': "export { Theme as AppTheme } from './theme';\n",
			'src/mode.ts':
				"import { createContext } from 'react';\nconst Mode = createContext('auto');\nexport default Mode;\n",
			'src/App.tsx':
				"import * as Tooltip from '@radix-ui/react-tooltip';\nimport { AppTheme } from './index';\nimport Mode from './mode';\nimport { Store } from './store';\n\nexport function App() {\n\treturn (\n\t\t<AppTheme.Provider value=\"dark\">\n\t\t\t<Mode.Provider value=\"light\" />\n\t\t\t<Store.Provider>\n\t\t\t\t<Tooltip.Provider />\n\t\t\t</Store.Provider>\n\t\t</AppTheme.Provider>\n\t);\n}\n",
			'src/store.tsx':
				'export const Store = { Provider: (props: { children?: unknown }) => props.children };\n',
		});
		await runCodemod([root], { verify: false });
		const app = fs.readFileSync(path.join(root, 'src/App.tsrx'), 'utf8');
		// A context re-exported under another name is still one.
		expect(app).toContain('<AppTheme value="dark">');
		expect(app).toContain('</AppTheme>');
		// So is a default-exported one.
		expect(app).toContain('<Mode value="light" />');
		// A project export that is not a context, and a package namespace, keep
		// their `.Provider`.
		expect(app).toContain('<Store.Provider>');
		expect(app).toContain('<Tooltip.Provider />');
	});

	it('migrates an SVG through a receiver and owner with public type queries', async () => {
		const root = project({
			'mark.svg': '<svg viewBox="0 0 10 10"><path d="M0 0L5 5Z"/></svg>',
			'Pane.tsx': `import type { ComponentProps, ReactNode } from 'react';
import Mark from './mark.svg';
function Button({ children }: { children: ReactNode }) {
	type Child = typeof children;
	return <button>{children}</button>;
}
export function Pane({ label }: { label: string }) {
	return <Button><Mark className={label} /></Button>;
}
export type Props = ComponentProps<typeof Pane>;
export type ButtonProps = ComponentProps<typeof Button>;`,
			'consumer.ts': `import type { Props } from './Pane.tsrx';
const valid: Props = { label: 'ok' };
// @ts-expect-error The migrated component still requires a string label.
const invalid: Props = { label: 42 };`,
			'raw.d.ts': "declare module '*?raw' { const xml: string; export default xml; }",
			'tsconfig.json': JSON.stringify({
				extends: path.join(REPO, 'packages/octane/typetests/tsconfig.json'),
				include: ['Pane.tsrx', '*.ts'],
			}),
		});
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		const { files } = await runCodemod([path.join(root, 'Pane.tsx')], { root, svgPaths: true });
		expect(files.find((file) => file.file === 'Pane.tsx').rules['svg-paths']).toBe(1);
		typecheckProject(root);
	});

	it('typechecks the generated Strong span wrapper and its callers', async () => {
		const root = project({
			'Inline.tsx': `import type { ComponentProps as Props, ReactElement } from 'react';
export function Inline({ className, ...rest }: Props<'span'>): ReactElement {
	return <span className={className} {...rest} />;
}`,
			'consumer.ts': `import { Inline } from './Inline.tsrx';
Inline({ title: 'Hint' });
// @ts-expect-error Strong host props require trusted HTML.
Inline({ dangerouslySetInnerHTML: { __html: 'untrusted' } });`,
			'tsconfig.json': JSON.stringify({
				extends: path.join(REPO, 'packages/octane/typetests/tsconfig.json'),
				compilerOptions: { allowImportingTsExtensions: true },
				include: ['Inline.tsrx', 'consumer.ts'],
			}),
		});
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		const { files } = await runCodemod([path.join(root, 'Inline.tsx')], { root, strong: true });
		expect(files).toMatchObject([{ strong: true, diagnostics: [] }]);
		typecheckProject(root);
	});

	it('migrates generic React event handlers with a native currentTarget type', async () => {
		const root = project({
			'Frame.tsx': `import type { ReactEventHandler as LoadHandler } from 'react';
export function Frame(props: { onLoad: LoadHandler<HTMLIFrameElement> }) {
	return <iframe onLoad={props.onLoad} />;
}`,
			'consumer.ts': `import { Frame } from './Frame.tsrx';
Frame({ onLoad(event) {
	const src: string = event.currentTarget.src;
	// @ts-expect-error Read native event properties directly.
	event.nativeEvent;
	// @ts-expect-error currentTarget exposes iframe members.
	event.currentTarget.reset();
} });`,
			'tsconfig.json': JSON.stringify({
				extends: path.join(REPO, 'packages/octane/typetests/tsconfig.json'),
				include: ['Frame.tsrx', 'consumer.ts'],
			}),
		});
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		const { files } = await runCodemod([path.join(root, 'Frame.tsx')], { root, strong: true });
		expect(files).toMatchObject([{ strong: true, notes: [], diagnostics: [] }]);
		typecheckProject(root);
	});

	it('reports synthetic methods on event types imported through a migrated module', async () => {
		const root = project({
			'Frame.tsx': `import type { ReactEventHandler } from 'react';
export type Load = ReactEventHandler<HTMLIFrameElement>;
export function Frame(props: { onLoad: Load }) {
	return <iframe onLoad={props.onLoad} />;
}`,
			'ReactFrame.ts': `import type { ReactEventHandler } from 'react';
export function ReactFrame(props: { onLoad: ReactEventHandler<HTMLIFrameElement> }) { return null; }`,
			'App.tsx': `import { ReactCompat } from 'octane/react';
import { Frame, type Load } from './Frame';
import { ReactFrame } from './ReactFrame';
const listener: Load = (event) => event['isDefaultPrevented']();
export function App() {
	return <>
		<Frame onLoad={listener} />
		<Frame onLoad={(event) => event.isPropagationStopped()} />
		<ReactCompat><ReactFrame onLoad={(event) => event.isDefaultPrevented()} /></ReactCompat>
	</>;
}
export function inspect(value: { isDefaultPrevented(): boolean }) {
	return value.isDefaultPrevented();
}`,
			'tsconfig.json': JSON.stringify({
				extends: path.join(REPO, 'packages/octane/typetests/tsconfig.json'),
				compilerOptions: {
					paths: {
						react: [path.join(REPO, 'packages/octane/node_modules/@types/react/index.d.ts')],
						'react/jsx-runtime': [
							path.join(REPO, 'packages/octane/node_modules/@types/react/jsx-runtime.d.ts'),
						],
					},
				},
				include: ['*.tsx'],
			}),
		});
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		const inputs = ['App.tsx', 'Frame.tsx'].map((file) => path.join(root, file));
		const { files } = await runCodemod(inputs, {
			root,
			write: false,
			strong: true,
			projectTypes: true,
		});
		const app = files.find((file) => file.file === 'App.tsx');
		expect(
			app.notes.filter((note) => note.rule === 'event-object' && note.severity === 'error'),
		).toHaveLength(2);
	});

	it('preserves React class and style types on migrated intrinsic prop consumers', async () => {
		const root = project({
			'Primitives.tsx': `import type * as React from 'react';
import type { ComponentPropsWithoutRef as Props } from 'react';
const classText = (name?: string) => name?.trim() ?? '';
export function Button({ className, ...rest }: Props<'button'>) {
	return <button {...rest} className={classText(className)} />;
}
export interface PanelProps extends React.ComponentPropsWithRef<'section'> {}
export function Panel({ style, ...rest }: PanelProps) {
	return <section {...rest} style={{ ...style, color: 'red' }} />;
}
type FieldTag = 'input';
export type FieldProps = import('react').ComponentProps<FieldTag>;
export type DialProps = React.ComponentProps<'x-dial'>;
declare function Badge(props: { className: string[]; style: string }): React.ReactElement;
export type BadgeProps = React.ComponentProps<typeof Badge>;
`,
			'dial.d.ts': `import 'octane/jsx-runtime';
type Dial = { className: 'dial'; style: number };
declare module 'react' {
	namespace JSX { interface IntrinsicElements { 'x-dial': Dial } }
}
declare module 'octane/jsx-runtime' {
	namespace Octane.JSX { interface IntrinsicElements { 'x-dial': Dial } }
}`,
			'consumer.ts': `import { Button, Panel, type FieldProps, type BadgeProps, type DialProps } from './Primitives.tsrx';
Button({ type: 'submit', className: undefined, style: undefined });
Panel({ className: 'wrapper', style: { display: 'grid' }, ref: node => { node?.focus(); } });
const field: FieldProps = { type: 'number', style: undefined, className: 'numeric' };
const badge: BadgeProps = { className: ['accent'], style: 'color:red' };
const native: import('octane/strong').ComponentProps<'button'> = { className: ['wide'], style: 'display:grid' };
const dial: DialProps = { className: 'dial', style: 2 };
// @ts-expect-error A custom element keeps its declared class names.
const invalidDial: DialProps = { className: 'other', style: 2 };
// @ts-expect-error React class names are strings.
Button({ className: ['wide'] });
// @ts-expect-error React styles are objects.
Panel({ style: 'display:grid' });
// @ts-expect-error A button has no href.
Button({ href: '/next' });
// @ts-expect-error ComponentPropsWithoutRef omits the ref.
Button({ ref: () => {} });
// @ts-expect-error An SVG ref cannot be attached to a section.
Panel({ ref: (node: SVGSVGElement | null) => { node?.pauseAnimations(); } });
// @ts-expect-error Inline imports preserve the original class name type too.
const invalidField: FieldProps = { className: ['numeric'] };`,
			'tsconfig.json': JSON.stringify({
				extends: path.join(REPO, 'packages/octane/typetests/tsconfig.json'),
				compilerOptions: {
					allowImportingTsExtensions: true,
					exactOptionalPropertyTypes: true,
					verbatimModuleSyntax: true,
				},
				include: ['Primitives.tsrx', 'consumer.ts', 'dial.d.ts'],
			}),
		});
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		const { files } = await runCodemod([root], { strong: true });
		const wrapper = files.find((file) => file.output === 'Primitives.tsrx');
		expect(wrapper).toMatchObject({ strong: true, diagnostics: [] });
		typecheckProject(root);
		expect(wrapper.code).not.toMatch(/(?:from\s+|import\(\s*)['"]react['"]/);
		const second = await runCodemod([root], { strong: true });
		expect(second.files.filter((file) => file.changed)).toEqual([]);
		expect(fs.readFileSync(path.join(root, 'Primitives.tsrx'), 'utf8')).toBe(wrapper.code);
	});

	it('keeps migrated type declarations visible across global scripts', async () => {
		const root = project({
			'button.ts': "type Action = import('react').ComponentProps<'button'>;",
			'panel.ts': "type Panel = import('react').ComponentPropsWithoutRef<'section'>;",
			'use.ts': `const action: Action = { type: 'reset' };
const panel: Panel = { style: { color: 'red' } };
// @ts-expect-error Migrated React styles are objects.
const invalid: Panel = { style: 'color:red' };`,
			'tsconfig.json': JSON.stringify({
				extends: path.join(REPO, 'packages/octane/typetests/tsconfig.json'),
				compilerOptions: { moduleDetection: 'legacy' },
				include: ['*.ts'],
			}),
		});
		fs.symlinkSync(path.join(REPO, 'node_modules'), path.join(root, 'node_modules'), 'dir');
		const { files } = await runCodemod([root], { strong: true });
		expect(
			files
				.filter((file) => file.changed)
				.map((file) => file.output)
				.sort(),
		).toEqual(['button.ts', 'panel.ts']);
		typecheckProject(root);
	});

	it('reports a module the compiler rejects as an error, not a Strong blocker', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			// React warns about a textarea with both `value` and children; Octane
			// rejects it in every mode.
			'src/Note.tsx':
				'export function Note({ v }: { v: string }) {\n\treturn <textarea value={v}>text</textarea>;\n}\n',
		});
		const [file] = (await runCodemod([root], { write: false, strong: true })).files;
		expect(file.strong).toBe(false);
		expect(file.diagnostics.map((d) => `${d.severity} ${d.code}`)).toEqual(['error COMPILE_ERROR']);
	});

	it('makes a module that keeps JSX TSRX, unchecked when it was JavaScript', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'index.html': '<script type="module" src="/src/main.jsx"></script>',
			'stress.html': '<script type="module" src="./src/main.jsx"></script>',
			'src/main.jsx':
				"import { createRoot } from 'react-dom/client';\nimport { App } from './App';\ncreateRoot(document.body).render(<App />);\n",
			'src/App.jsx': 'export function App() {\n\treturn <p />;\n}\n',
		});
		const result = await runCodemod([root]);
		expect(result.files.map((file) => [file.file, file.output])).toEqual([
			['src/App.jsx', 'src/App.tsrx'],
			['src/main.jsx', 'src/main.tsrx'],
		]);
		const read = (/** @type {string} */ name) => fs.readFileSync(path.join(root, name), 'utf8');
		expect(read('index.html')).toContain('src="/src/main.tsrx"');
		// Every page of a multi-page app, not only `index.html`.
		expect(read('stress.html')).toContain('src="./src/main.tsrx"');
		expect(read('src/main.tsrx')).toMatch(/^\/\/ @ts-nocheck\n/);
		expect(read('src/main.tsrx')).toContain("import { App } from './App.tsrx';");
	});

	it('resolves tsconfig path aliases to renamed modules', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'tsconfig.json': '{ "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }',
			'src/components/Card.tsx': 'export function Card() {\n\treturn <p />;\n}\n',
			'src/components/index.tsx': "export { Card } from './Card';\n",
			'src/App.tsx':
				"import { Card } from '~/components/Card';\nimport * as all from '~/components';\nexport function App() {\n\treturn <Card />;\n}\n",
		});
		const result = await runCodemod([root], { write: false });
		const app = result.files.find((file) => file.file === 'src/App.tsx')?.code;
		expect(app).toContain("from '~/components/Card.tsrx'");
		expect(app).toContain("from '~/components/index.tsrx'");
	});

	it('maps `use-sync-external-store/with-selector` to its binding', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/useSettings.ts':
				"import { useSyncExternalStoreWithSelector } from 'use-sync-external-store/with-selector';\nexport const useSettings = (store: { subscribe(l: () => void): () => void; get(): { theme: string } }) =>\n\tuseSyncExternalStoreWithSelector(store.subscribe, store.get, store.get, (settings) => settings.theme);\n",
		});
		const result = await runCodemod([root], { write: false });
		const settings = result.files.find((file) => file.file === 'src/useSettings.ts');
		expect(settings?.code).toContain(
			"import { useSyncExternalStoreWithSelector } from '@octanejs/use-sync-external-store/with-selector';",
		);
		expect(result.packages).toContainEqual({
			from: 'use-sync-external-store',
			to: '@octanejs/use-sync-external-store',
		});
		expect(settings?.diagnostics).toEqual([]);
	});

	it('maps module augmentation, aggregate subpaths, and reports `/react` entries', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/router.d.ts':
				"declare module '@tanstack/react-router' {\n\tinterface Register { router: unknown }\n}\nexport {};\n",
			// Custom elements: Octane's JSX namespace is `octane/jsx-runtime`'s.
			'src/elements.d.ts':
				"import type { HTMLAttributes } from 'react';\ndeclare module 'react' {\n\tnamespace JSX {\n\t\tinterface IntrinsicElements { 'x-clock': HTMLAttributes<HTMLElement> }\n\t}\n}\n",
			'src/css.d.ts':
				"import 'react';\ndeclare module 'react' {\n\tinterface CSSProperties { [name: `--${string}`]: string }\n}\n",
			'src/clock.d.ts':
				"import 'react';\ndeclare module 'react' {\n\tnamespace JSX {\n\t\tinterface IntrinsicElements { 'x-clock': { time?: string } }\n\t}\n}\n",
			// A script: no import or export at all.
			'src/meter.d.ts':
				"declare module 'react' {\n\tnamespace JSX {\n\t\tinterface IntrinsicElements { 'x-meter': { value?: number } }\n\t}\n}\n",
			'src/Chart.tsx':
				"import { Pack } from '@visx/hierarchy';\nimport { Markdown } from '@tanstack/markdown/react';\nimport { createServerFn } from '@tanstack/react-start';\nexport function Chart() {\n\treturn <Pack><Markdown /></Pack>;\n}\n",
		});
		const result = await runCodemod([root], { write: false });
		const code = (/** @type {string} */ name) => result.files.find((f) => f.file === name)?.code;
		expect(code('src/router.d.ts')).toContain("declare module '@octanejs/tanstack-router' {");
		expect(code('src/elements.d.ts')).toBe(
			"import type { HTMLAttributes } from 'octane';\ndeclare module 'octane/jsx-runtime' {\n\tnamespace JSX {\n\t\tinterface IntrinsicElements { 'x-clock': HTMLAttributes<HTMLElement> }\n\t}\n}\n",
		);
		const css = result.files.find((f) => f.file === 'src/css.d.ts');
		expect(css?.notes.map((note) => note.rule)).toEqual(['unsupported-api']);
		expect(css?.diagnostics).toEqual([]);
		// Without its `import 'react'` the file would be a script, whose `declare
		// module` replaces the module's types instead of adding to them.
		expect(css?.code.startsWith("export {};\ndeclare module 'react' {")).toBe(true);
		expect(
			code('src/clock.d.ts')?.startsWith("export {};\ndeclare module 'octane/jsx-runtime' {"),
		).toBe(true);
		expect(
			code('src/meter.d.ts')?.startsWith("export {};\ndeclare module 'octane/jsx-runtime' {"),
		).toBe(true);
		expect(code('src/Chart.tsx')).toContain("from '@octanejs/visx/hierarchy'");
		expect(code('src/Chart.tsx')).toContain("from '@octanejs/tanstack-start'");
		expect(result.missing.map((port) => port.name)).toEqual(['@tanstack/markdown/react']);
	});

	it('maps React Aria packages to the entries that serve them', async () => {
		const root = project({
			'package.json': JSON.stringify({
				name: 'app',
				dependencies: {
					'react-aria': '^3.52.0',
					'react-aria-components': '^1.20.0',
					'react-stately': '^3.50.0',
				},
			}),
			'src/Save.tsx': `
import { useFocusRing } from 'react-aria';
import { Button } from 'react-aria-components';
import { useToggleState } from 'react-stately';
export function Save() {
	const { focusProps } = useFocusRing();
	const state = useToggleState({});
	return <Button {...focusProps} onPress={state.toggle}>Save</Button>;
}
`,
		});
		const { files, packages, missing } = await runCodemod([root], { write: false });
		const { code } = files.find((file) => file.output === 'src/Save.tsrx') ?? {};
		expect(code).toContain("import { useFocusRing } from '@octanejs/aria';");
		expect(code).toContain("import { Button } from '@octanejs/aria/components';");
		expect(code).toContain("import { useToggleState } from '@octanejs/aria/stately';");
		expect(missing).toEqual([]);
		expect(new Set(packages.map(({ to }) => to))).toEqual(new Set(['@octanejs/aria']));
	});

	it('keeps a React Aria module import and says to import from the package', async () => {
		const root = project({
			'package.json': JSON.stringify({
				name: 'app',
				dependencies: { 'react-aria-components': '^1.20.0' },
			}),
			'src/Save.tsx': `
import { Button } from 'react-aria-components/Button';
export function Save() {
	return <Button>Save</Button>;
}
`,
		});
		const { files } = await runCodemod([root], { write: false });
		const file = files.find((entry) => entry.file === 'src/Save.tsx');
		expect(file?.code).toContain("import { Button } from 'react-aria-components/Button';");
		expect(file?.notes).toContainEqual(
			expect.objectContaining({
				rule: 'bindings',
				severity: 'error',
				message:
					'`@octanejs/aria/components` has no `/Button` module. Import these names from `react-aria-components` if it exports them there.',
			}),
		);
	});

	it.each(['new', 'declared'])(
		'maps standalone Floating UI positioning for a %s binding',
		async (state) => {
			const range = `^${catalogVersion('@octanejs/floating-ui')}`;
			const before = {
				'@floating-ui/react-dom': '^2.1.8',
				...(state === 'declared' ? { '@octanejs/floating-ui': range } : {}),
			};
			const root = project({
				'package.json': JSON.stringify({ name: 'app', dependencies: before }),
				'src/Position.tsx': `
import { autoUpdate, offset, useFloating } from '@floating-ui/react-dom';
import type { Placement } from '@floating-ui/react-dom';
export function Position({ placement }: { placement: Placement }) {
	const { floatingStyles, refs } = useFloating({
		placement,
		middleware: [offset(8)],
		whileElementsMounted: autoUpdate,
	});
	return <div ref={refs.setFloating} style={floatingStyles} />;
}
`,
			});
			const { files, dependencies, packages, missing } = await runCodemod([root], {
				write: true,
				strong: true,
			});
			const position = files.find((file) => file.output === 'src/Position.tsrx');
			expect(position?.code).toContain(
				"import { autoUpdate, offset, useFloating } from '@octanejs/floating-ui/react-dom';",
			);
			expect(position?.code).toContain(
				"import type { Placement } from '@octanejs/floating-ui/react-dom';",
			);
			expect(position?.strong).toBe(true);
			expect(position?.notes.filter((note) => note.severity === 'error')).toEqual([]);
			expect(missing).toEqual([]);
			expect(packages).toEqual([{ from: '@floating-ui/react-dom', to: '@octanejs/floating-ui' }]);
			expect(dependencies).toEqual(
				state === 'new' ? [{ name: '@octanejs/floating-ui', range }] : [],
			);
			expect(
				JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).dependencies,
			).toEqual({ '@floating-ui/react-dom': '^2.1.8', '@octanejs/floating-ui': range });
		},
	);

	it.each([
		['uninstalled', undefined],
		['older', { '.': './index.js' }],
		['type-only', { './react-dom': { types: './index.d.ts', import: null } }],
		['blocked', { './*': './*', './react-dom': null }],
		['conditional', { './react-dom': { node: null, default: './index.js' } }],
	])(
		'keeps the positioning import when the %s binding cannot serve its subpath',
		async (_state, exports) => {
			const root = project({
				'package.json': '{"name":"app","dependencies":{"@octanejs/floating-ui":"0.1.68"}}',
				'Position.tsx': `import { useFloating } from '@floating-ui/react-dom';
export function Position() {
	const { refs } = useFloating();
	return <div ref={refs.setFloating} />;
}`,
				...(exports
					? {
							'node_modules/@octanejs/floating-ui/package.json': JSON.stringify({
								name: '@octanejs/floating-ui',
								version: '0.1.68',
								exports,
							}),
							'node_modules/@octanejs/floating-ui/index.js': 'export const useFloating = () => {};',
						}
					: {}),
			});
			const { files, dependencies, packages } = await runCodemod([root], { write: false });
			const position = files.find((file) => file.file === 'Position.tsx');
			expect(position?.code).toContain("from '@floating-ui/react-dom'");
			expect(position?.notes).toContainEqual(
				expect.objectContaining({
					rule: 'bindings',
					severity: 'error',
					message: expect.stringContaining('exports `./react-dom`'),
				}),
			);
			expect(dependencies).toEqual([]);
			expect(packages).toEqual([]);
		},
	);

	it.each(['@floating-ui/react-dom', '@octanejs/floating-ui/react-dom'])(
		'keeps the positioning import when project resolution shadows %s',
		async (specifier) => {
			const root = project({
				'package.json': '{"name":"app"}',
				'nested/tsconfig.json': JSON.stringify({
					compilerOptions: {
						moduleResolution: 'bundler',
						paths: { [specifier]: ['./local.ts'] },
					},
				}),
				'nested/local.ts': 'export const useFloating = () => ({ label: "local" });',
				'nested/Position.tsx': `import { useFloating } from '@floating-ui/react-dom';
export function Position() {
	const { label } = useFloating();
	return <div title={label} />;
}`,
			});
			const { files, dependencies } = await runCodemod([root], {
				write: false,
				projectTypes: false,
			});
			const position = files.find((file) => file.file === 'nested/Position.tsx');
			expect(position?.code).toContain("from '@floating-ui/react-dom'");
			expect(position?.notes).toContainEqual(
				expect.objectContaining({
					rule: 'bindings',
					severity: 'error',
					message: expect.stringContaining(specifier),
				}),
			);
			expect(dependencies).toEqual([]);
		},
	);

	it('maps next-themes, which has no React-shaped name, to its binding', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/Theme.tsx':
				"import { ThemeProvider, useTheme } from 'next-themes';\nimport type { ThemeProviderProps } from 'next-themes';\nfunction Toggle() {\n\tconst { resolvedTheme, setTheme } = useTheme();\n\treturn <button onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}>Toggle</button>;\n}\nexport function Providers(props: ThemeProviderProps) {\n\treturn <ThemeProvider attribute=\"class\" {...props}><Toggle /></ThemeProvider>;\n}\n",
		});
		const result = await runCodemod([root], { write: false });
		const theme = result.files.find((file) => file.file === 'src/Theme.tsx');
		expect(theme?.output).toBe('src/Theme.tsrx');
		expect(theme?.code).toContain(
			"import { ThemeProvider, useTheme } from '@octanejs/next-themes';",
		);
		expect(theme?.code).toContain(
			"import type { ThemeProviderProps } from '@octanejs/next-themes';",
		);
		expect(theme?.code).not.toContain("'next-themes'");
		expect(result.packages).toEqual([{ from: 'next-themes', to: '@octanejs/next-themes' }]);
		expect(result.missing).toEqual([]);
		expect(theme?.diagnostics).toEqual([]);
	});

	it('keeps the React Lottie hook despite its binding catalog entry', async () => {
		const name = 'lottie-react';
		const root = project({
			'package.json': '{"name":"app","dependencies":{"lottie-react":"2.4.1"}}',
			'node_modules/lottie-react/package.json':
				'{"name":"lottie-react","version":"2.4.1","peerDependencies":{"react":"*"}}',
			'Animation.tsx': `import { useLottie } from '${name}';
export function Animation() { return useLottie({ animationData: {}, autoplay: false }).View; }`,
		});
		expect(DATA.reactPackages[name]).toBe('@octanejs/lottie-react');
		const result = await runCodemod([path.join(root, 'Animation.tsx')], {
			root,
			write: false,
			strong: true,
			verify: true,
		});
		expect(result.files[0]?.code).toContain("from 'lottie-react'");
		expect(result.files[0]?.notes).toContainEqual(
			expect.objectContaining({
				rule: 'bindings',
				severity: 'error',
				message: expect.stringContaining('Keep this hook call under a React renderer'),
			}),
		);
		expect(result.files[0]?.code).toContain('Retained React import of `lottie-react`');
		expect(result.dependencies).toEqual([]);
		expect(result.missing).toEqual([{ name, modules: 1, islands: 0, blocked: 1 }]);

		const preview = spawnSync(
			process.execPath,
			[path.join(REPO, 'packages/codemod/dist/bin.js'), 'Animation.tsx', '--strong', '--print'],
			{ cwd: root, encoding: 'utf8' },
		);
		expect(preview.status).toBe(1);
		expect(preview.stdout).toContain('Retained React imports');
		expect(preview.stdout).toContain('1 use(s) need review');
		expect(preview.stdout).not.toContain('no Octane port');
	});

	it('maps @effect/atom-react to its binding', async () => {
		// T3 Code's shapes: a registry provider built with createElement, and a
		// query hook that reads the registry and refreshes atoms.
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/atomRegistry.ts':
				"import { RegistryContext } from '@effect/atom-react';\nimport { AtomRegistry } from 'effect/reactivity';\nimport { createElement } from 'react';\n\nexport const appAtomRegistry = AtomRegistry.make();\n\nexport function AppAtomRegistryProvider({ children }: React.PropsWithChildren) {\n\treturn createElement(RegistryContext.Provider, { value: appAtomRegistry }, children);\n}\n",
			'src/query.ts':
				"import { RegistryContext, useAtomRefresh, useAtomValue } from '@effect/atom-react';\nimport { Atom } from 'effect/reactivity';\nimport { useContext } from 'react';\n\nexport function useQuery<A>(atom: Atom.Atom<A>) {\n\tconst registry = useContext(RegistryContext);\n\tconst value = useAtomValue(atom);\n\tconst refresh = useAtomRefresh(atom);\n\treturn { registry, value, refresh };\n}\n",
		});
		const result = await runCodemod([root], { write: false });
		const provider = result.files.find((file) => file.file === 'src/atomRegistry.ts');
		const query = result.files.find((file) => file.file === 'src/query.ts');
		expect(provider?.code).toContain("import { RegistryContext } from '@octanejs/effect-atom';");
		expect(provider?.code).toContain(
			'return createElement(RegistryContext, { value: appAtomRegistry }, children);',
		);
		expect(query?.code).toContain(
			"import { RegistryContext, useAtomRefresh, useAtomValue } from '@octanejs/effect-atom';",
		);
		for (const file of [provider, query]) {
			expect(file?.code).not.toContain("'@effect/atom-react'");
			expect(file?.code).not.toContain('Retained React import');
			expect(file?.diagnostics).toEqual([]);
		}
		expect(result.packages).toEqual([{ from: '@effect/atom-react', to: '@octanejs/effect-atom' }]);
		expect(result.missing).toEqual([]);
	});

	it('maps @pierre/trees/react to its binding and keeps the @pierre/trees core', async () => {
		// T3 Code's shapes: the diff file tree reads a derived value through
		// useFileTreeSelector; the file browser adds useFileTreeSearch. Both take
		// types from the framework-neutral core.
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/DiffFileTree.tsx':
				"import type { GitStatusEntry } from '@pierre/trees';\nimport { FileTree, useFileTree, useFileTreeSelector } from '@pierre/trees/react';\n\nexport function DiffFileTree({ paths, gitStatus }: { paths: string[]; gitStatus: GitStatusEntry[] }) {\n\tconst { model } = useFileTree({ paths, gitStatus, initialExpansion: 'open' });\n\tconst selected = useFileTreeSelector(model, (current) => current.getSelectedPaths().length);\n\treturn <FileTree model={model} aria-label={`${selected} selected`} />;\n}\n",
			'src/FileBrowserPanel.tsx':
				"import type { ContextMenuItem } from '@pierre/trees';\nimport { FileTree, useFileTree, useFileTreeSearch, useFileTreeSelector } from '@pierre/trees/react';\n\nexport function FileBrowserPanel({ paths }: { paths: string[]; onOpen?: (item: ContextMenuItem) => void }) {\n\tconst { model } = useFileTree({ paths, search: true });\n\tconst search = useFileTreeSearch(model);\n\tconst focused = useFileTreeSelector(model, (current) => current.getFocusedPath());\n\treturn (\n\t\t<div>\n\t\t\t<input value={search.value} onInput={(event) => search.setValue(event.currentTarget.value)} />\n\t\t\t<FileTree model={model} aria-label={focused ?? 'files'} className=\"min-h-0 flex-1\" />\n\t\t</div>\n\t);\n}\n",
		});
		const result = await runCodemod([root], { write: false });
		const diffTree = result.files.find((file) => file.file === 'src/DiffFileTree.tsx');
		const browser = result.files.find((file) => file.file === 'src/FileBrowserPanel.tsx');
		expect(diffTree?.code).toContain(
			"import { FileTree, useFileTree, useFileTreeSelector } from '@octanejs/pierre-trees';",
		);
		expect(browser?.code).toContain(
			"import { FileTree, useFileTree, useFileTreeSearch, useFileTreeSelector } from '@octanejs/pierre-trees';",
		);
		for (const file of [diffTree, browser]) {
			expect(file?.code).toContain("from '@pierre/trees';");
			expect(file?.code).not.toContain("'@pierre/trees/react'");
			expect(file?.code).not.toContain('Retained React import');
			expect(file?.notes.filter((note) => note.rule === 'bindings')).toEqual([]);
		}
		expect(result.packages).toEqual([
			{ from: '@pierre/trees/react', to: '@octanejs/pierre-trees' },
		]);
		expect(result.missing).toEqual([]);
	});

	it('maps @legendapp/list/react to its binding instead of reporting it unported', async () => {
		// T3 Code's timeline shape: a typed LegendList with renderItem, scroll anchoring
		// options and an imperative ref.
		const root = project({
			'package.json': '{ "name": "app" }',
			'node_modules/@legendapp/list/package.json': JSON.stringify({
				version: '3.3.5',
				exports: { './react': './react.mjs' },
				peerDependencies: { react: '*' },
			}),
			'src/Timeline.tsx': [
				"import { LegendList, type LegendListRef } from '@legendapp/list/react';",
				"import { useRef } from 'react';",
				'',
				'export function Timeline({ rows }: { rows: { id: string; text: string }[] }) {',
				'\tconst listRef = useRef<LegendListRef | null>(null);',
				'\treturn (',
				'\t\t<LegendList',
				'\t\t\tref={listRef}',
				'\t\t\tdata={rows}',
				'\t\t\tkeyExtractor={(row) => row.id}',
				'\t\t\trenderItem={({ item }) => <p>{item.text}</p>}',
				'\t\t\tinitialScrollAtEnd',
				'\t\t\tmaintainScrollAtEnd={{ animated: false, on: { dataChange: true } }}',
				'\t\t\tmaintainVisibleContentPosition',
				'\t\t\tonScroll={() => listRef.current?.scrollToEnd({ animated: false })}',
				'\t\t/>',
				'\t);',
				'}',
				'',
			].join('\n'),
		});
		const result = await runCodemod([root], { write: false });
		const timeline = result.files.find((file) => file.file === 'src/Timeline.tsx');
		expect(timeline?.code).toContain(
			"import { LegendList, type LegendListRef } from '@octanejs/legendapp-list';",
		);
		expect(timeline?.code).not.toContain('@legendapp/list');
		expect(timeline?.notes.filter((note) => note.rule === 'bindings')).toEqual([]);
		expect(result.packages).toEqual([
			{ from: '@legendapp/list/react', to: '@octanejs/legendapp-list' },
		]);
		expect(result.missing).toEqual([]);
	});

	it('checks binding subpaths against what the binding exports', async () => {
		// T3 Code's shapes. `@daypicker/react` re-exports `react-day-picker`.
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/store.ts':
				"import { persist } from 'zustand/middleware';\nimport { immer } from 'zustand/middleware/immer';\nimport { useShallow } from 'zustand/react/shallow';\nimport { shallow } from 'zustand/vanilla/shallow';\nexport { persist, immer, useShallow, shallow };\n",
			'src/Calendar.tsx':
				"import { DayPicker } from '@daypicker/react';\nimport { fr } from '@daypicker/react/locale/fr';\nimport { Dialog } from '@base-ui/react/dialog';\nexport function Calendar() {\n\treturn <Dialog.Root><DayPicker locale={fr} /></Dialog.Root>;\n}\n",
		});
		const result = await runCodemod([root], { write: false });
		const store = result.files.find((file) => file.file === 'src/store.ts');
		const calendar = result.files.find((file) => file.file === 'src/Calendar.tsx');
		for (const subpath of ['middleware', 'middleware/immer', 'react/shallow', 'vanilla/shallow']) {
			expect(store?.code).toContain(`from '@octanejs/zustand/${subpath}'`);
		}
		expect(store?.notes).toEqual([
			{
				rule: 'bindings',
				severity: 'error',
				line: 1,
				message:
					'`@octanejs/zustand` has no `./middleware/immer` export. Import these names from its root if it exports them there.',
			},
		]);
		expect(calendar?.code).toContain("import { DayPicker } from '@octanejs/day-picker';");
		expect(calendar?.code).toContain("import { fr } from '@octanejs/day-picker/locale/fr';");
		expect(calendar?.code).toContain("import { Dialog } from '@octanejs/base-ui/dialog';");
		expect(calendar?.notes.filter((note) => note.rule === 'bindings')).toEqual([]);
		expect(result.missing).toEqual([]);
	});

	it('imports each Radix primitive package as its namespace of `@octanejs/radix`', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/ui.tsx': [
				"import * as DialogPrimitive from '@radix-ui/react-dialog';",
				"import { Root as PopoverRoot, PopoverTrigger, PopoverContent, type PopoverProps } from '@radix-ui/react-popover';",
				"import type { CheckedState } from '@radix-ui/react-checkbox';",
				"import { Slot } from '@radix-ui/react-slot';",
				"import { CheckIcon } from '@radix-ui/react-icons';",
				'',
				'export const DialogTitle = DialogPrimitive.DialogTitle;',
				'export function Menu(props: PopoverProps & { checked: CheckedState }) {',
				'\treturn (',
				'\t\t<PopoverRoot {...props}>',
				'\t\t\t<PopoverTrigger><Slot><CheckIcon /></Slot></PopoverTrigger>',
				'\t\t\t<PopoverContent><DialogPrimitive.Content /></PopoverContent>',
				'\t\t</PopoverRoot>',
				'\t);',
				'}',
				'',
			].join('\n'),
		});
		const result = await runCodemod([root], { write: false });
		const [file] = result.files;
		expect(file.diagnostics).toEqual([]);
		expect(file.code).toContain("import { Popover, type Checkbox } from '@octanejs/radix';");
		// shadcn's spelling: the package's namespace import is the binding's namespace.
		expect(file.code).toContain("import { Dialog as DialogPrimitive } from '@octanejs/radix';");
		// Radix exports each part twice, as `Title` and `DialogTitle`.
		expect(file.code).toContain('export const DialogTitle = DialogPrimitive.Title;');
		expect(file.code).toContain('<DialogPrimitive.Content />');
		expect(file.code).toContain(
			'const { Root: PopoverRoot, PopoverTrigger, Content: PopoverContent } = Popover;',
		);
		expect(file.code).toContain('type CheckedState = Checkbox.CheckedState;');
		expect(file.code).toContain("import { Slot } from '@octanejs/radix';");
		// The binding has no props types, so that import stays for a person.
		expect(file.code).toContain("import { type PopoverProps } from '@radix-ui/react-popover';");
		expect(file.notes.filter((note) => note.rule === 'bindings')).toEqual([
			expect.objectContaining({
				line: 2,
				message: expect.stringContaining('`Popover.PopoverProps`'),
			}),
			// No primitive of the binding serves icons.
			expect.objectContaining({ message: expect.stringContaining('`@radix-ui/react-icons`') }),
		]);
		expect(result.packages.map((entry) => entry.from)).toEqual([
			'@radix-ui/react-dialog',
			'@radix-ui/react-popover',
			'@radix-ui/react-checkbox',
			'@radix-ui/react-slot',
		]);
		expect(new Set(result.packages.map((entry) => entry.to))).toEqual(new Set(['@octanejs/radix']));
		expect(result.missing.map((entry) => entry.name)).toEqual(['@radix-ui/react-icons']);
	});

	it('maps direct consolidated Radix Slot members to flat binding exports', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/named.tsx': `import { Slot as Projection } from 'radix-ui';
export function App() { return <Projection.Root><button>Press</button></Projection.Root>; }`,
			'src/plain.tsx': `import { Slot } from 'radix-ui';
export function App() { return <Slot.Root><button>Press</button></Slot.Root>; }`,
			'src/slottable.tsx': `import { Slot } from 'radix-ui';
export function App() { return <Slot.Slottable children={<button>Press</button>} />; }`,
			'src/namespace.tsx': `import * as Radix from 'radix-ui';
export type Projection = typeof Radix.Slot.Slot;
export function App() { return <Radix.Slot.Slottable children={<button>Press</button>} />; }`,
			'src/factory.tsx': `import { Slot } from 'radix-ui';
export const Wrapped = Slot.createSlot('Wrapped');`,
			'src/alias.tsx': `import { Slot } from 'radix-ui';
const Wrapper = Slot.Root;
export function App() { return <Wrapper><button>Press</button></Wrapper>; }`,
			'src/children.tsx': `import { Slot } from 'radix-ui';
export function App({ child }) { return <Slot.Root>{child}</Slot.Root>; }`,
			'src/array.tsx': `import { Slot } from 'radix-ui';
export function App() { return <Slot.Root children={[<button>Press</button>]} />; }`,
			'src/spread.tsx': `import { Slot } from 'radix-ui';
export function App(props) { return <Slot.Root {...props} />; }`,
			'src/marker.tsx': `import { Slot } from 'radix-ui';
export function App() {
	return <Slot.Root data-mark="merged"><Slot.Slottable><button>Press</button></Slot.Slottable></Slot.Root>;
}`,
			'src/whole.tsx': `export * from 'radix-ui';
export * as Radix from 'radix-ui';
export type Projection = typeof import('radix-ui').Slot.Root;
export const load = () => import('radix-ui');`,
		});
		const { files } = await runCodemod([root], { write: false });
		const named = files.find(({ file }) => file === 'src/named.tsx');
		const plain = files.find(({ file }) => file === 'src/plain.tsx');
		const slottable = files.find(({ file }) => file === 'src/slottable.tsx');
		const namespace = files.find(({ file }) => file === 'src/namespace.tsx');
		expect(named?.code).toContain("import { Slot as Projection } from '@octanejs/radix';");
		expect(named?.code).toContain('<Projection children={<button>Press</button>}');
		expect(named?.notes.filter(({ severity }) => severity === 'error')).toEqual([]);
		expect(plain?.code).toContain("import { Slot } from '@octanejs/radix';");
		expect(plain?.code).toContain('<Slot children={<button>Press</button>}');
		expect(slottable?.code).toContain("import { Slottable } from '@octanejs/radix';");
		expect(slottable?.code).toContain('<Slottable children={<button>Press</button>}');
		expect(namespace?.code).toContain('export type Projection = typeof Radix.Slot;');
		expect(namespace?.code).toContain('<Radix.Slottable');
		expect(namespace?.notes.filter(({ severity }) => severity === 'error')).toEqual([]);
		for (const source of ['factory', 'alias', 'children', 'array', 'spread', 'marker']) {
			const retained = files.find(({ file }) => file === `src/${source}.tsx`);
			expect(retained?.code).toContain("from 'radix-ui'");
			expect(retained?.notes).toEqual(
				expect.arrayContaining([expect.objectContaining({ rule: 'bindings', severity: 'error' })]),
			);
		}
		const whole = files.find(({ file }) => file === 'src/whole.tsx');
		expect(whole?.code).not.toContain('@octanejs/radix');
		expect(
			whole?.notes.filter(({ rule, severity }) => rule === 'bindings' && severity === 'error'),
		).toHaveLength(4);
	});

	it('keeps a local module that shadows the consolidated Radix package', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'tsconfig.json': '{ "compilerOptions": { "strict": true, "moduleResolution": "bundler" } }',
			'src/tsconfig.json':
				'{ "extends": "../tsconfig.json", "compilerOptions": { "paths": { "radix-ui": ["./other.ts"] } } }',
			'src/other.ts': 'export const Slot = { Root: () => "local" };',
			'src/view.tsx': `import { Slot } from 'radix-ui';
export function App() { return <Slot.Root><button>Press</button></Slot.Root>; }`,
		});
		for (const projectTypes of [false, true]) {
			const { files } = await runCodemod([path.join(root, 'src/view.tsx')], {
				root,
				write: false,
				projectTypes,
			});
			expect(files[0].code).toContain("from 'radix-ui'");
			expect(files[0].code).toContain('<Slot.Root>');
			expect(files[0].notes).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						rule: 'bindings',
						severity: 'error',
						message: expect.stringContaining('TypeScript alias'),
					}),
				]),
			);
		}
	});

	it('migrates only proven export references from the React Motion entry points', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'supported.ts': `import { motion, inView, useInView, type UseInViewOptions } from 'framer-motion';
import * as Motion from 'motion/react';
export const supported = [motion.div, inView, useInView, Motion['motion'].span];
export type ViewOptions = UseInViewOptions;
export type Transition = import('motion/react').Transition;`,
			'unsupported.tsx': `import { AnimatePresence, useIsPresent as usePresent } from 'framer-motion';
import * as Motion from 'motion/react';
export { type HTMLMotionProps as Props } from 'framer-motion';
export function App() { return <AnimatePresence><Motion.Reorder.Group>{usePresent()}</Motion.Reorder.Group></AnimatePresence>; }`,
			'whole.ts': `export * from 'framer-motion';
import * as Motion from 'framer-motion';
export const lookup = (name: string) => Motion[name];
export const load = () => import('motion/react');`,
			'default.ts': `import Motion, { motion } from 'framer-motion';
export const views = [Motion, motion.div];`,
		});
		const { files } = await runCodemod([root], { verify: false, write: false });
		const supported = files.find(({ file }) => file === 'supported.ts');
		expect(supported?.notes).toEqual([]);
		expect(supported?.code).not.toMatch(/['"](?:framer-motion|motion\/react)['"]/);
		expect(supported?.code.match(/@octanejs\/motion/g)).toHaveLength(3);
		const unsupported = files.find(({ file }) => file === 'unsupported.tsx');
		expect(unsupported?.code).not.toContain('@octanejs/motion');
		for (const name of ['useIsPresent', 'Reorder', 'HTMLMotionProps']) {
			expect(unsupported?.notes).toContainEqual(
				expect.objectContaining({
					rule: name === 'useIsPresent' ? 'motion-presence-owner' : 'bindings',
					severity: 'error',
					message: expect.stringContaining(name),
				}),
			);
		}
		const whole = files.find(({ file }) => file === 'whole.ts');
		expect(whole?.code).not.toContain('@octanejs/motion');
		expect(whole?.notes.filter(({ severity }) => severity === 'error')).toHaveLength(3);
		const withDefault = files.find(({ file }) => file === 'default.ts');
		expect(withDefault?.code).not.toContain('@octanejs/motion');
		expect(withDefault?.notes).toContainEqual(
			expect.objectContaining({ severity: 'error', message: expect.stringContaining('default') }),
		);
		const manifest = path.join(root, 'package.json');
		const before = fs.readFileSync(manifest, 'utf8');
		const retained = await runCodemod([path.join(root, 'unsupported.tsx')], { verify: false });
		expect(retained.packages).toEqual([]);
		expect(retained.dependencies).toEqual([]);
		expect(fs.readFileSync(manifest, 'utf8')).toBe(before);
		const migrated = await runCodemod([path.join(root, 'supported.ts')], { verify: false });
		expect(migrated.packages.map(({ from }) => from)).toEqual(['framer-motion', 'motion/react']);
		expect(migrated.dependencies.map(({ name }) => name)).toEqual(['@octanejs/motion']);
		expect(JSON.parse(fs.readFileSync(manifest, 'utf8')).dependencies['@octanejs/motion']).toBe(
			`^${catalogVersion('@octanejs/motion')}`,
		);
	});

	it('refuses to write a React component using useIsPresent until its owner is migrated', async () => {
		const source = `import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
function Row() { const present = useIsPresent(); return <motion.button inert={!present} exit={{ opacity: 0 }}>Row</motion.button>; }
export function App({ show }: { show: boolean }) { return <AnimatePresence>{show && <Row key="row" />}</AnimatePresence>; }`;
		const root = project({ 'package.json': '{ "name": "app" }', 'view.tsx': source });
		const result = await runCodemod([path.join(root, 'view.tsx')], {
			root,
			verify: false,
			write: true,
		});
		expect(fs.readFileSync(path.join(root, 'view.tsx'), 'utf8')).toBe(source);
		expect(fs.existsSync(path.join(root, 'view.tsrx'))).toBe(false);
		expect(result.files[0].changed).toBe(false);
		expect(result.files[0].notes).toContainEqual(
			expect.objectContaining({ rule: 'motion-presence-owner', severity: 'error' }),
		);
	});

	it('retains React useIsPresent even when the installed binding exports it', async () => {
		const binding = '@octanejs/motion';
		const root = project({
			'package.json': JSON.stringify({ dependencies: { [binding]: catalogVersion(binding) } }),
			'view.ts': "export { useIsPresent } from 'framer-motion';",
			[`node_modules/${binding}/package.json`]: JSON.stringify({
				name: binding,
				type: 'module',
				version: catalogVersion(binding),
				exports: { '.': './index.ts' },
			}),
			[`node_modules/${binding}/index.ts`]: 'export const useIsPresent = () => true;',
		});
		const result = await runCodemod([path.join(root, 'view.ts')], {
			root,
			verify: false,
			write: false,
		});
		expect(result.files[0].code).toContain('framer-motion');
		expect(result.files[0].notes).toContainEqual(
			expect.objectContaining({
				rule: 'motion-presence-owner',
				severity: 'error',
				message: expect.stringContaining('RetainedPresence'),
			}),
		);
	});

	it('migrates animation controls only from a released catalog or a proven installed export', async () => {
		const binding = '@octanejs/motion';
		for (const installed of [false, true]) {
			const root = project({
				'package.json': JSON.stringify(
					installed ? { dependencies: { [binding]: catalogVersion(binding) } } : { name: 'app' },
				),
				'view.ts': "export { useAnimationControls } from 'framer-motion';",
				...(installed && {
					[`node_modules/${binding}/package.json`]: JSON.stringify({
						name: binding,
						type: 'module',
						version: catalogVersion(binding),
						exports: { '.': './index.ts' },
					}),
					[`node_modules/${binding}/index.ts`]: 'export const useAnimationControls = () => {};',
				}),
			});
			const result = await runCodemod([path.join(root, 'view.ts')], {
				root,
				verify: false,
				write: false,
			});
			const supported = installed || catalogVersion(binding) !== '0.1.71';
			expect(result.files[0].code).toContain(supported ? binding : 'framer-motion');
			expect(result.files[0].notes).toHaveLength(supported ? 0 : 1);
		}
	});

	it.each([
		['matching installed release', '0.1.15', './index.ts'],
		['missing install', undefined, undefined],
		['stale install', '0.1.67', './index.ts'],
		['conditional root', '0.1.15', { types: './index.ts', default: './index.js' }],
	])(
		'checks Motion exports before rewriting imports with a %s',
		async (scenario, installed, exportsRoot) => {
			const binding = '@octanejs/motion';
			const manifest = JSON.stringify({ dependencies: { [binding]: '0.1.15' } });
			const root = project({
				'package.json': manifest,
				'available.ts': "export { inView } from 'framer-motion';",
				'unavailable.ts': "export { useInView } from 'motion/react';",
				...(installed && {
					[`node_modules/${binding}/package.json`]: JSON.stringify({
						name: binding,
						type: 'module',
						version: installed,
						exports: { '.': exportsRoot },
					}),
					[`node_modules/${binding}/index.ts`]: "export * from './engine.js';",
					[`node_modules/${binding}/engine.ts`]: 'export const inView = () => {};',
				}),
			});
			const inputs = ['available.ts', 'unavailable.ts'].map((file) => path.join(root, file));
			const result = await runCodemod(inputs, { root, verify: false });
			const available = result.files.find(({ file }) => file === 'available.ts');
			const unavailable = result.files.find(({ file }) => file === 'unavailable.ts');
			const canCheck = scenario === 'matching installed release';
			expect(available?.code).toContain(canCheck ? binding : 'framer-motion');
			expect(available?.notes).toHaveLength(canCheck ? 0 : 1);
			expect(unavailable?.code).toContain('motion/react');
			expect(unavailable?.notes).toEqual([
				expect.objectContaining({
					rule: 'bindings',
					severity: 'error',
					message: expect.stringContaining(canCheck ? 'useInView' : binding),
				}),
			]);
			expect(result.dependencies).toEqual([]);
			expect(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).toBe(manifest);
		},
	);

	it('retains Motion context type references while migrating the corresponding value', async () => {
		const blocked = [
			"import type { MotionConfigContext as C } from 'motion/react'; export type T = C;",
			"import { MotionConfigContext as C } from 'framer-motion'; export interface T extends C {}",
			"import * as Motion from 'motion/react'; export type T = Motion.MotionConfigContext;",
			"import * as Motion from 'motion/react'; export interface T extends Motion.MotionConfigContext {}",
			"import * as Motion from 'motion/react'; import C = Motion.MotionConfigContext; export type T = C;",
			"export type T = import('motion/react').MotionConfigContext;",
			"export { MotionConfigContext as Context } from 'motion/react';",
			"import { MotionConfigContext as C } from 'motion/react'; export { C };",
			"import { MotionConfigContext as C } from 'motion/react'; export default C;",
			"import * as Motion from 'motion/react'; export default Motion.MotionConfigContext;",
		];
		const allowed = [
			"import type { MotionConfigContext as C } from 'motion/react'; export type T = typeof C;",
			"import * as Motion from 'motion/react'; export type T = typeof Motion.MotionConfigContext;",
			"export type T = typeof import('motion/react').MotionConfigContext;",
			"import { MotionConfigContext as C } from 'motion/react'; export const Context = C;",
		];
		const root = project(
			Object.fromEntries([...blocked, ...allowed].map((source, i) => [`context${i}.ts`, source])),
		);
		const result = await runCodemod([root], { write: false, verify: false });
		for (const [i, source] of [...blocked, ...allowed].entries()) {
			const file = result.files.find(({ file }) => file === `context${i}.ts`);
			if (i < blocked.length) {
				expect(file?.code).toBe(source);
				expect(file?.notes).toEqual([
					expect.objectContaining({
						rule: 'bindings',
						severity: 'error',
						message: expect.stringContaining('MotionConfigContext'),
					}),
				]);
			} else {
				expect(file?.code).toContain('@octanejs/motion');
				expect(file?.notes).toEqual([]);
			}
		}
	});

	it('reports exactly the Radix exports `@octanejs/radix` lacks', async () => {
		const radix = path.join(REPO, 'packages/radix');
		// The binding's own dev dependency on `radix-ui` installs every primitive package.
		const upstream = createRequire(
			createRequire(path.join(radix, 'package.json')).resolve('radix-ui'),
		);
		const options = {
			noEmit: true,
			skipLibCheck: true,
			strict: true,
			module: ts.ModuleKind.ESNext,
			moduleResolution: ts.ModuleResolutionKind.Bundler,
			target: ts.ScriptTarget.ESNext,
			allowImportingTsExtensions: true,
		};
		const exportsOf = (/** @type {ts.Program} */ program, /** @type {string} */ file) => {
			const checker = program.getTypeChecker();
			const module = checker.getSymbolAtLocation(
				/** @type {ts.SourceFile} */ (program.getSourceFile(file)),
			);
			return checker.getExportsOfModule(/** @type {ts.Symbol} */ (module)).map((symbol) => ({
				symbol,
				target: symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol,
			}));
		};
		const index = path.join(radix, 'src/index.ts');
		const binding = ts.createProgram([index], options);
		const ported = new Map(
			exportsOf(binding, index)
				.filter(({ target }) => target.flags & ts.SymbolFlags.ValueModule)
				.map(({ symbol, target }) => [
					symbol.name,
					binding
						.getTypeChecker()
						.getExportsOfModule(target)
						.map((member) => member.name),
				]),
		);
		// `@radix-ui/react-slot`'s exports are the binding's own.
		ported.set('Slot', ['Slot', 'Slottable']);
		const packages = [...ported].map(([name, names]) => {
			const kebab = name.replace(/[A-Z]/g, (c, i) => (i ? '-' : '') + c.toLowerCase());
			const types = path.join(
				path.dirname(upstream.resolve(`@radix-ui/react-${kebab}`)),
				'index.d.ts',
			);
			return { name, names, module: `@radix-ui/react-${kebab}`, types };
		});
		const declarations = ts.createProgram(
			packages.map((entry) => entry.types),
			options,
		);
		const read = (
			/** @type {{ symbol: ts.Symbol, target: ts.Symbol }} */ { target },
			/** @type {string} */ name,
			/** @type {number} */ i,
		) =>
			target.flags & ts.SymbolFlags.Value
				? `export const v${i} = ${name};`
				: `export type T${i} = ${name};`;
		// Per package, a module that reads every export through a namespace import,
		// and one that imports by name every export the binding shares with it.
		const root = project({
			'package.json': '{ "name": "app" }',
			...Object.fromEntries(
				packages.flatMap(({ name, names, module, types }) => {
					const upstream = exportsOf(declarations, types);
					const shared = upstream.filter(({ symbol }) => names.includes(symbol.name));
					return [
						[
							`src/${name}.ts`,
							[
								`import * as N from '${module}';`,
								...upstream.map((e, i) => read(e, `N.${e.symbol.name}`, i)),
							].join('\n'),
						],
						[
							`src/${name}.named.ts`,
							[
								`import { ${shared.map((e) => e.symbol.name).join(', ')} } from '${module}';`,
								...shared.map((e, i) => read(e, e.symbol.name, i)),
							].join('\n'),
						],
					];
				}),
			),
		});
		fs.mkdirSync(path.join(root, 'node_modules/@octanejs'), { recursive: true });
		fs.symlinkSync(radix, path.join(root, 'node_modules/@octanejs/radix'), 'dir');
		const result = await runCodemod([root], { verify: false });
		expect(result.missing).toEqual([]);

		const migrated = ts.createProgram(
			result.files.map((file) => path.join(root, file.output)),
			options,
		);
		const at = (
			/** @type {import('../dist/index.js').FileResult} */ file,
			/** @type {number} */ line,
		) => `${file.file}: ${file.code.split('\n')[line - 1]}`;
		const reported = result.files.flatMap((file) => file.notes.map((note) => at(file, note.line)));
		const failing = result.files.flatMap((file) => {
			const source = /** @type {ts.SourceFile} */ (
				migrated.getSourceFile(path.join(root, file.output))
			);
			return migrated
				.getSemanticDiagnostics(source)
				.map((d) =>
					at(file, source.getLineAndCharacterOfPosition(/** @type {number} */ (d.start)).line + 1),
				);
		});
		// Every name the migrated code reads exists in the binding, except the ones
		// the codemod reported, and it reported nothing that exists.
		expect(reported.sort()).toEqual(failing.sort());
		expect(reported.length).toBeGreaterThan(0);
	}, 60_000);

	it("imports TanStack's Octane adapters, with their names for React-named types", async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/kit.ts': [
				"import { flexRender, useReactTable, useTable, type ReactTable } from '@tanstack/react-table';",
				"import { useHotkey, type ReactHotkeyRecorder } from '@tanstack/react-hotkeys';",
				"import { useDebouncer, type ReactDebouncer } from '@tanstack/react-pacer/debouncer';",
				"import { PacerProvider, usePacerContext } from '@tanstack/react-pacer';",
				"export { createColumnHelper, getCoreRowModel, type ReactTable as Table } from '@tanstack/react-table';",
				'',
				'export type Kit = [ReactTable<any, any>, ReactHotkeyRecorder, ReactDebouncer<() => void, any>];',
				'export const kit = [flexRender, useReactTable, useTable, useHotkey, useDebouncer, PacerProvider, usePacerContext];',
				'',
			].join('\n'),
		});
		const result = await runCodemod([root], { write: false, verify: false });
		const [file] = result.files;
		expect(file.code).toContain(
			"import { flexRender, useTable, type OctaneTable as ReactTable } from '@tanstack/octane-table';",
		);
		expect(file.code).toContain(
			"import { useHotkey, type OctaneHotkeyRecorder as ReactHotkeyRecorder } from '@tanstack/octane-hotkeys';",
		);
		expect(file.code).toContain(
			"import { useDebouncer, type OctaneDebouncer as ReactDebouncer } from '@tanstack/octane-pacer/debouncer';",
		);
		expect(file.code).toContain("import { PacerProvider } from '@tanstack/octane-pacer';");
		// What the adapters lack stays on React's, with what to do instead.
		expect(file.code).toContain("import { useReactTable } from '@tanstack/react-table';");
		expect(file.code).toContain("import { usePacerContext } from '@tanstack/react-pacer';");
		// So does a re-export.
		expect(file.code).toContain("export { getCoreRowModel } from '@tanstack/react-table';");
		expect(file.code).toContain(
			"export { createColumnHelper, type OctaneTable as Table } from '@tanstack/octane-table';",
		);
		expect(file.notes.filter((note) => note.severity === 'error')).toEqual([
			expect.objectContaining({ line: 1, message: expect.stringContaining('`useTable`') }),
			expect.objectContaining({
				line: 4,
				message: expect.stringContaining('useDefaultPacerOptions'),
			}),
			expect.objectContaining({ line: 5, message: expect.stringContaining('`getCoreRowModel`') }),
		]);
		expect(result.packages).toEqual([
			{ from: '@tanstack/react-table', to: '@tanstack/octane-table' },
			{ from: '@tanstack/react-hotkeys', to: '@tanstack/octane-hotkeys' },
			{ from: '@tanstack/react-pacer', to: '@tanstack/octane-pacer' },
		]);
		expect(result.missing).toEqual([]);
	});

	it('maps the legacy dnd kit packages to their Octane ports', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/Tabs.tsx': [
				"import { DndContext, PointerSensor, closestCenter, useSensor, useSensors } from '@dnd-kit/core';",
				"import { restrictToFirstScrollableAncestor, restrictToHorizontalAxis } from '@dnd-kit/modifiers';",
				"import { SortableContext, horizontalListSortingStrategy, useSortable } from '@dnd-kit/sortable';",
				"import { CSS } from '@dnd-kit/utilities';",
				"import { LiveRegion } from '@dnd-kit/accessibility';",
				'const modifiers = [restrictToHorizontalAxis, restrictToFirstScrollableAncestor];',
				'function Tab({ id }: { id: string }) {',
				'\tconst { listeners, setNodeRef, transform, transition } = useSortable({ id });',
				'\tconst style = { transform: CSS.Translate.toString(transform), transition };',
				'\treturn <button ref={setNodeRef} style={style} {...listeners}>{id}</button>;',
				'}',
				'export function Tabs({ ids }: { ids: string[] }) {',
				'\tconst sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));',
				'\treturn (',
				'\t\t<DndContext sensors={sensors} collisionDetection={closestCenter} modifiers={modifiers}>',
				'\t\t\t<SortableContext items={ids} strategy={horizontalListSortingStrategy}>',
				'\t\t\t\t{ids.map((id) => <Tab key={id} id={id} />)}',
				'\t\t\t</SortableContext>',
				'\t\t\t<LiveRegion id="tabs-status" announcement="" />',
				'\t\t</DndContext>',
				'\t);',
				'}',
				'',
			].join('\n'),
		});
		const result = await runCodemod([root], { write: false });
		const code = result.files.find((f) => f.file === 'src/Tabs.tsx')?.code ?? '';
		for (const name of ['core', 'modifiers', 'sortable', 'utilities', 'accessibility']) {
			expect(code).toContain(`from '@octanejs/dnd-kit-${name}'`);
			expect(code).not.toContain(`from '@dnd-kit/${name}'`);
		}
		expect(result.packages).toEqual(
			expect.arrayContaining(
				['core', 'modifiers', 'sortable', 'utilities', 'accessibility'].map((name) => ({
					from: `@dnd-kit/${name}`,
					to: `@octanejs/dnd-kit-${name}`,
				})),
			),
		);
		expect(result.missing).toEqual([]);
	});

	it('reports React packages from their installed manifest, not their name', async () => {
		const manifest = (/** @type {object} */ fields) =>
			JSON.stringify({ version: '1.0.0', ...fields });
		const root = project({
			'package.json': '{ "name": "app" }',
			// React is an optional peer for the `/react` entry only.
			'node_modules/editor-kit/package.json': manifest({
				exports: { '.': './index.js', './react': './react.js', './package.json': './package.json' },
				peerDependencies: { react: '>=18' },
				peerDependenciesMeta: { react: { optional: true } },
			}),
			// An optional peer with no `/react` entry may be for the root.
			'node_modules/hooks-kit/package.json': manifest({
				exports: { '.': './index.js', './package.json': './package.json' },
				peerDependencies: { react: '>=18' },
				peerDependenciesMeta: { react: { optional: true } },
			}),
			// A required peer, but only the `/react` entry renders through it.
			'node_modules/tree-kit/package.json': manifest({
				exports: { '.': './index.js', './react': './react.js', './package.json': './package.json' },
				peerDependencies: { react: '*' },
			}),
			// The export map hides package.json, and the name looks like React.
			'node_modules/@vitejs/plugin-react/package.json': manifest({
				exports: { '.': './index.js' },
			}),
			'node_modules/react-widget/package.json': manifest({ peerDependencies: { react: '*' } }),
			'src/build.ts':
				"import react from '@vitejs/plugin-react';\nexport const plugins = [react()];\n",
			'src/Note.tsx':
				"import { parse } from 'editor-kit';\nimport { Editor } from 'editor-kit/react';\nimport { Widget } from 'react-widget';\nimport { tree } from 'tree-kit';\nimport { useKit } from 'hooks-kit';\nconsole.log(tree, useKit);\nexport function Note() {\n\treturn <Editor doc={parse('')}><Widget /></Editor>;\n}\n",
		});
		const result = await runCodemod([root], { write: false });
		expect(result.missing.map((port) => port.name)).toEqual([
			'editor-kit/react',
			'hooks-kit',
			'react-widget',
		]);
	});

	it('hosts components of a React package with no port in `ReactCompat` islands', async () => {
		const manifest = (/** @type {string} */ version, /** @type {object} */ fields = {}) =>
			JSON.stringify({ version, ...fields });
		/** @param {string} react */
		const app = (react) =>
			project({
				'package.json': '{ "name": "app" }',
				'node_modules/react/package.json': manifest(react),
				'node_modules/react-dom/package.json': manifest(react),
				'node_modules/toast-kit/package.json': manifest('2.6.0', {
					types: 'index.d.ts',
					peerDependencies: { react: '>=18' },
				}),
				// A prop typed for an element may still be given text.
				'node_modules/toast-kit/index.d.ts':
					'type ReactNode = string | { element: true };\nexport declare function Toaster(props: { position?: string; label?: ReactNode }): null;\nexport declare function toast(text: string): void;\nexport declare function useToaster(): { toasts: string[] };\n',
				'tsconfig.json': '{ "compilerOptions": { "strict": true, "jsx": "preserve" } }',
				'src/main.tsx':
					'import { Toaster } from \'toast-kit\';\nexport function Main() {\n\treturn <main><Toaster position="top-right" label="Saved" /></main>;\n}\n',
				'src/notify.ts':
					"import { toast, useToaster } from 'toast-kit';\nexport const notify = (text: string) => toast(text);\nexport const useCount = () => useToaster().toasts.length;\n",
			});
		const result = await runCodemod([app('19.2.6')], { write: false, strong: true });
		expect(result.missing).toEqual([{ name: 'toast-kit', modules: 2, islands: 1, blocked: 1 }]);
		const main = result.files.find((file) => file.file === 'src/main.tsx');
		expect(main?.code).toContain(
			'<ReactCompat><Toaster position="top-right" label="Saved" /></ReactCompat>',
		);
		expect([main?.strong, main?.diagnostics]).toEqual([true, []]);
		// `ReactCompat` needs the React 19 series from 19.2.
		for (const react of ['18.3.1', '20.0.0']) {
			const other = await runCodemod([app(react)], { write: false });
			expect(other.missing).toEqual([{ name: 'toast-kit', modules: 2, islands: 0, blocked: 2 }]);
		}
	});

	it('fails loudly where an unported component takes props Octane may render', async () => {
		// T3 Code's MorphIcon: SVG props include React's `children`, which a
		// caller may fill with content Octane renders, so no island can host it.
		const root = project({
			'package.json': '{ "name": "app" }',
			'node_modules/react/package.json': '{ "version": "19.2.6" }',
			'node_modules/react-dom/package.json': '{ "version": "19.2.6" }',
			'node_modules/morphicons/package.json': '{ "version": "1.7.1" }',
			'node_modules/morphicons/react.d.ts':
				'type ReactNode = string | { element: true };\ninterface SVGProps { className?: string; children?: ReactNode }\nexport interface MorphIconProps extends SVGProps { icon?: string; reducedMotion?: "user" | "never" }\nexport declare const MorphIcon: (props: MorphIconProps) => null;\n',
			'tsconfig.json': '{ "compilerOptions": { "strict": true, "jsx": "preserve" } }',
			'src/MorphIcon.tsx':
				'import { MorphIcon as BaseMorphIcon, type MorphIconProps } from "morphicons/react";\n\nexport function MorphIcon({ reducedMotion = "user", ...props }: MorphIconProps) {\n  return <BaseMorphIcon reducedMotion={reducedMotion} {...props} />;\n}\n',
		});
		const result = await runCodemod([root], { write: false, strong: true });
		const [file] = result.files;
		expect(result.missing).toEqual([
			{ name: 'morphicons/react', modules: 1, islands: 0, blocked: 1 },
		]);
		expect(file.notes.map((note) => note.message)).toEqual([
			'`<BaseMorphIcon>` takes children or props that Octane renders, which cannot cross into a React island. `morphicons/react` stays on React.',
		]);
		// It throws that error where it would render, not as its module loads:
		// T3's Clerk shell imports `<ClerkProvider>` but renders it only with a key.
		expect(file.code).toContain(
			`@{\n  <NoOctanePort error="${file.notes[0].message}"><BaseMorphIcon reducedMotion={reducedMotion} {...props} /></NoOctanePort>\n}\n\nfunction NoOctanePort({ error }: { error: string; children?: unknown }): never {\n  throw new Error(error);\n}\n`,
		);
		expect([file.code.includes('ReactCompat'), file.strong, file.diagnostics]).toEqual([
			false,
			true,
			[],
		]);
	});

	it('keeps imports working when migrating one component at a time', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'tsconfig.json': JSON.stringify({
				compilerOptions: {
					moduleSuffixes: ['.native', ''],
					paths: {
						'~/*': ['./src/*'],
						'@card': ['./src/cards/index.tsx'],
						'#/*': ['./overrides/*', './src/*'],
					},
				},
			}),
			'src/cards/index.tsx': 'export function Card() { return <p />; }',
			'overrides/cards/index.tsrx': 'export const Card = () => null;',
			'src/Label.native.tsx': 'export const Label = () => <i />;',
			'src/Badge.tsx': 'export function Badge() { return <b />; }',
			'src/types.ts': 'export type Entry<T> = T;',
			'src/Badge.ts': 'export const Badge = 1;',
			'src/App.tsx': [
				"import { Card } from '~/cards';",
				"import { Badge } from './Badge';",
				"export { Card as Other } from '@card';",
				"export { Card as Fallback } from '#/cards';",
				"export { Label } from '~/Label';",
				"export const load = () => import('./cards');",
				"export const caption = './cards';",
				"type Entry = import('./types').Entry<'./cards'>;",
				'export const App = () => <Card />;',
			].join('\n'),
			'src/Panel.tsrx':
				"// 🌵\nimport { Card } from './cards';\nexport function Panel() @{ <p>import './cards'</p> }",
		});
		await runCodemod([
			path.join(root, 'src/cards/index.tsx'),
			path.join(root, 'src/Badge.tsx'),
			path.join(root, 'src/Label.native.tsx'),
		]);
		const read = (/** @type {string} */ name) => fs.readFileSync(path.join(root, name), 'utf8');
		expect(read('src/App.tsx')).toBe(
			[
				"import { Card } from '~/cards/index.tsrx';",
				"import { Badge } from './Badge';",
				"export { Card as Other } from './cards/index.tsrx';",
				"export { Card as Fallback } from './cards/index.tsrx';",
				"export { Label } from '~/Label.native.tsrx';",
				"export const load = () => import('./cards/index.tsrx');",
				"export const caption = './cards';",
				"type Entry = import('./types').Entry<'./cards'>;",
				'export const App = () => <Card />;',
			].join('\n'),
		);
		expect(read('src/Panel.tsrx')).toBe(
			"// 🌵\nimport { Card } from './cards/index.tsrx';\nexport function Panel() @{ <p>import './cards'</p> }",
		);
	});

	it('points exact path strings in configs and scripts at renamed modules', async () => {
		// T3 Code warms its entry and first routes by path, from its Vite
		// config and from a plugin beside it, outside the migrated `src`.
		const root = project({
			'package.json': '{ "name": "app" }',
			'vite.config.ts':
				'export default { server: { warmup: { clientFiles: ["./src/main.tsx", "./src/*.tsx"] } } };\n',
			'vite/warm.ts':
				'export const entries = ["src/main.tsx", "src/routes/chat.tsx", "src/lib/icons.ts", "src/main", "main.tsx"];\n',
			'paths.ts': 'export const main = file`src/main.tsx`;',
			'src/main.tsx':
				"import { createRoot } from 'react-dom/client';\ncreateRoot(document.body).render(<p />);\n",
			'src/routes/chat.tsx': 'export const Chat = () => <p />;\n',
			'src/lib/icons.ts': 'export const icons = {};\n',
		});
		const result = await runCodemod([path.join(root, 'src')]);
		const read = (/** @type {string} */ name) => fs.readFileSync(path.join(root, name), 'utf8');
		// Globs, extensionless paths, and modules that keep their names stay.
		expect(read('paths.ts')).toBe('export const main = file`src/main.tsrx`;');
		expect(read('vite.config.ts')).toBe(
			'export default { server: { warmup: { clientFiles: ["./src/main.tsrx", "./src/*.tsx"] } } };\n',
		);
		expect(read('vite/warm.ts')).toBe(
			'export const entries = ["src/main.tsrx", "src/routes/chat.tsrx", "src/lib/icons.ts", "src/main", "main.tsx"];\n',
		);
		expect(
			result.files
				.filter((file) => file.rules['module-paths'])
				.map((file) => [file.file, file.rules['module-paths']]),
		).toEqual([
			['paths.ts', 1],
			['vite.config.ts', 1],
			['vite/warm.ts', 2],
		]);
	});

	it('maps react-hot-toast to its binding instead of hosting it in React', async () => {
		// Memos' shape: one <Toaster> at the root, toast() calls everywhere else.
		const root = project({
			'package.json': '{ "name": "app" }',
			'node_modules/react-hot-toast/package.json': JSON.stringify({
				version: '2.6.1',
				peerDependencies: { react: '>=16', 'react-dom': '>=16' },
			}),
			'src/main.tsx':
				"import { Toaster } from 'react-hot-toast';\nexport function App() {\n\treturn <Toaster position=\"top-right\" toastOptions={{ style: { fontSize: '14px' } }} />;\n}\n",
			'src/notify.ts':
				"import toast from 'react-hot-toast';\nimport { useToaster } from 'react-hot-toast/headless';\nexport const notify = () => toast.success('Saved');\nexport { useToaster };\n",
		});
		const result = await runCodemod([root], { write: false });
		const code = (/** @type {string} */ name) => result.files.find((f) => f.file === name)?.code;
		expect(result.missing).toEqual([]);
		expect(result.packages).toEqual([{ from: 'react-hot-toast', to: '@octanejs/hot-toast' }]);
		expect(code('src/main.tsx')).toContain("import { Toaster } from '@octanejs/hot-toast';");
		expect(code('src/main.tsx')).not.toMatch(/ReactCompat|octane\/react/);
		expect(code('src/notify.ts')).toContain("import toast from '@octanejs/hot-toast';");
		expect(code('src/notify.ts')).toContain("from '@octanejs/hot-toast/headless'");
	});

	it('maps @pierre/diffs/react to its binding and leaves the framework-neutral core', async () => {
		// T3 Code's shapes: a worker-pool provider, a styled CodeView adapter, a
		// FileDiff excerpt, and type-only imports, beside imports of the core.
		const root = project({
			'package.json': '{ "name": "app" }',
			'node_modules/@pierre/diffs/package.json': JSON.stringify({
				version: '1.6.1',
				exports: {
					'.': './dist/index.js',
					'./react': './dist/react/index.js',
					'./worker': './dist/worker/index.js',
				},
				peerDependencies: { react: '^18.3.1 || ^19.0.0', 'react-dom': '^18.3.1 || ^19.0.0' },
				peerDependenciesMeta: { react: { optional: true }, 'react-dom': { optional: true } },
			}),
			'src/DiffWorkerPoolProvider.tsx':
				"import { WorkerPoolContext, useWorkerPool } from '@pierre/diffs/react';\nimport { WorkerPoolManager } from '@pierre/diffs/worker';\nimport type { ReactNode } from 'react';\n\nexport function DiffWorkerPoolProvider({ children }: { children: ReactNode }) {\n\tconst workerPool = useWorkerPool();\n\treturn <WorkerPoolContext value={workerPool}>{children}</WorkerPoolContext>;\n}\nexport type { WorkerPoolManager };\n",
			'src/StyledDiffCodeView.tsx':
				"import { CodeView, type CodeViewHandle, type CodeViewProps } from '@pierre/diffs/react';\nimport type { Ref } from 'react';\n\nexport function StyledDiffCodeView(props: CodeViewProps<undefined, undefined> & { viewerRef?: Ref<CodeViewHandle<undefined, undefined>> }) {\n\tconst { viewerRef, ...rest } = props;\n\treturn <CodeView {...rest} ref={viewerRef} />;\n}\n",
			'src/GuideExcerpt.tsx':
				"import { type FileDiffMetadata, parseDiffFromFile } from '@pierre/diffs';\nimport { FileDiff } from '@pierre/diffs/react';\n\nexport function GuideExcerpt({ fileDiff }: { fileDiff: FileDiffMetadata }) {\n\treturn <FileDiff fileDiff={fileDiff} options={{ diffStyle: 'unified' }} />;\n}\nexport { parseDiffFromFile };\n",
			'src/types.ts':
				"import type { CodeViewAnnotationArgs, CodeViewDiffItem } from '@pierre/diffs/react';\nexport type Args = CodeViewAnnotationArgs<string>;\nexport type Item = CodeViewDiffItem<string>;\n",
		});
		const result = await runCodemod([root], { write: false });
		const code = (/** @type {string} */ name) => result.files.find((f) => f.file === name)?.code;
		expect(result.missing).toEqual([]);
		expect(result.packages).toEqual([
			{ from: '@pierre/diffs/react', to: '@octanejs/pierre-diffs' },
		]);
		expect(code('src/DiffWorkerPoolProvider.tsx')).toContain(
			"import { WorkerPoolContext, useWorkerPool } from '@octanejs/pierre-diffs';",
		);
		expect(code('src/DiffWorkerPoolProvider.tsx')).toContain(
			"import { WorkerPoolManager } from '@pierre/diffs/worker';",
		);
		expect(code('src/StyledDiffCodeView.tsx')).toContain(
			"import { CodeView, type CodeViewHandle, type CodeViewProps } from '@octanejs/pierre-diffs';",
		);
		expect(code('src/GuideExcerpt.tsx')).toContain(
			"import { FileDiff } from '@octanejs/pierre-diffs';",
		);
		expect(code('src/GuideExcerpt.tsx')).toContain(
			"import { type FileDiffMetadata, parseDiffFromFile } from '@pierre/diffs';",
		);
		expect(code('src/types.ts')).toContain(
			"import type { CodeViewAnnotationArgs, CodeViewDiffItem } from '@octanejs/pierre-diffs';",
		);
		for (const file of result.files) {
			expect(file.code).not.toContain("'@pierre/diffs/react'");
			expect(file.code).not.toMatch(/ReactCompat|octane\/react/);
			expect(file.diagnostics.filter((diagnostic) => diagnostic.rule === 'bindings')).toEqual([]);
		}
	});

	it('keeps an automatically hosted React child inside its paragraph in server HTML', async () => {
		const root = project({
			'package.json': '{"type":"module"}',
			'src/App.tsx': `import React, { Fragment as Group } from 'react';
				import { Badge } from 'react-badge-kit';
				export function App() { return <p>Before <Badge /> after.</p>; }
				export function Conditional({ enabled }: { enabled: boolean }) {
					return <>
						<p id="conditional">Before {enabled ? (<><Badge /></>) : null} after.</p>
						<p id="logical">Before {enabled && <Badge />} after.</p>
						<p id="named">Before {enabled ? <Group key="stable"><Badge /></Group> : null} after.</p>
						<p id="qualified">Before <React.Fragment><Badge /></React.Fragment> after.</p>
					</>;
				}
				export function Panel() { return <section><Badge /></section>; }`,
		});
		const modules = path.join(root, 'node_modules');
		fs.mkdirSync(modules);
		for (const name of ['octane', 'react', 'react-dom'])
			fs.symlinkSync(
				fs.realpathSync(path.join(import.meta.dirname, '../node_modules', name)),
				path.join(modules, name),
				'dir',
			);
		const file = path.join(root, 'src/App.tsx');
		const [migrated] = (await runCodemod([file], { root, write: false, strong: true })).files;
		expect(
			[...migrated.notes, ...migrated.diagnostics].filter((n) => n.severity === 'error'),
		).toEqual([]);
		const { App, Conditional, Panel } = loadCompiledFixtureSource(migrated.code, {
			id: 'App.tsrx',
			mode: 'server',
			runtimeModules: {
				'octane/react/server': ReactServerBridge,
				'react-badge-kit': { Badge: () => reactElement('b', null, 'badge') },
			},
		});
		const { html } = await prerender(App, {});
		const conditional = await prerender(Conditional, { enabled: true });
		const panel = await prerender(Panel, {});
		const dom = new JSDOM(html + conditional.html + panel.html);
		try {
			const { document } = dom.window;
			expect(document.querySelector('p')?.textContent).toBe('Before badge after.');
			expect(document.querySelector('p > span[data-react-compat] > b')?.textContent).toBe('badge');
			expect(document.querySelector('#conditional')?.textContent).toBe('Before badge after.');
			expect(
				document.querySelector('#conditional > span[data-react-compat] > b')?.textContent,
			).toBe('badge');
			expect(document.querySelector('#logical')?.textContent).toBe('Before badge after.');
			expect(document.querySelector('#named')?.textContent).toBe('Before badge after.');
			expect(document.querySelector('#qualified')?.textContent).toBe('Before badge after.');
			expect(document.querySelector('section > div[data-react-compat] > b')?.textContent).toBe(
				'badge',
			);
		} finally {
			dom.window.close();
		}

		// A compiler with inline lowering does not prove this issuer can import the host.
		const config = path.join(root, 'tsconfig.json');
		fs.writeFileSync(
			config,
			'{"compilerOptions":{"moduleResolution":"bundler","paths":{"octane/react/server":["./server.ts"]}}}',
		);
		fs.writeFileSync(path.join(root, 'server.ts'), 'export {};');
		const preview = async () =>
			(await runCodemod([file], { root, write: false, target: 'tsx' })).files[0];
		const unavailable = expect.objectContaining({
			severity: 'error',
			message: expect.stringContaining('ReactCompatInline'),
		});
		const aliased = await preview();
		expect(aliased.notes).toContainEqual(unavailable);
		fs.writeFileSync(file, aliased.code);
		const retry = await preview();
		expect(retry.notes).toContainEqual(unavailable);
		expect(retry.code).toBe(aliased.code);

		fs.rmSync(config);
		const nested = path.join(path.dirname(file), 'tsconfig.json');
		fs.writeFileSync(
			nested,
			'{"compilerOptions":{"moduleResolution":"bundler","paths":{"octane/react/server":["../server.ts"]}}}',
		);
		expect((await preview()).notes).toContainEqual(unavailable);
		fs.rmSync(nested);
		const upgraded = await preview();
		expect(upgraded.notes.filter((n) => n.severity === 'error')).toEqual([]);
		expect(upgraded.code).toMatch(/<p>Before <ReactCompatInline><Badge\s*\/>/);
		fs.writeFileSync(file, upgraded.code);
		expect((await preview()).code).toBe(upgraded.code);
	});

	it('verifies both runtime conditions of the published inline React host', async () => {
		const octane = 'node_modules/octane';
		const manifest = JSON.parse(
			fs.readFileSync(path.join(REPO, 'packages/octane/package.json'), 'utf8'),
		);
		const exports = manifest.publishConfig.exports;
		const compilerUrl = pathToFileURL(
			path.join(REPO, 'packages/octane/src/compiler/index.js'),
		).href;
		const files = {
			'package.json': '{"type":"module"}',
			'App.tsx':
				"import { Badge } from 'react-badge-kit'; export function App() { return <p><Badge /></p>; }",
			[octane + '/package.json']: JSON.stringify({
				name: 'octane',
				type: 'module',
				version: manifest.version,
				exports: Object.fromEntries(
					['./compiler', './react', './react/server'].map((name) => [name, exports[name]]),
				),
			}),
			[path.join(octane, exports['./compiler'].default)]:
				`export { collectDiagnostics } from ${JSON.stringify(compilerUrl)};`,
		};
		for (const name of ['./react', './react/server']) {
			const types = path.join(octane, exports[name].types);
			files[types] = "export { ReactCompatInline } from './inline.js';";
			files[path.join(path.dirname(types), 'inline.d.ts')] =
				'export declare const ReactCompatInline: unknown;';
			for (const condition of ['node', 'default'])
				files[path.join(octane, exports[name][condition])] =
					'const ReactCompatInline = null; export { ReactCompatInline };';
		}
		const root = project(files);
		for (const name of ['react', 'react-dom'])
			fs.symlinkSync(
				fs.realpathSync(path.join(import.meta.dirname, '../node_modules', name)),
				path.join(root, 'node_modules', name),
				'dir',
			);
		const preview = async () =>
			(await runCodemod([path.join(root, 'App.tsx')], { root, write: false, strong: true }))
				.files[0];
		const result = await preview();
		expect([...result.notes, ...result.diagnostics].filter((n) => n.severity === 'error')).toEqual(
			[],
		);
		expect(result.code).toMatch(/<ReactCompatInline><Badge\s*\/>/);

		const unavailable = expect.objectContaining({
			severity: 'error',
			message: expect.stringContaining('ReactCompatInline'),
		});
		for (const [name, condition] of [
			['./react', 'default'],
			['./react/server', 'node'],
			['./react', 'types'],
		]) {
			const entry = path.join(root, octane, exports[name][condition]);
			fs.writeFileSync(entry, 'export {};');
			expect((await preview()).notes).toContainEqual(unavailable);
			fs.writeFileSync(entry, files[path.relative(root, entry)]);
		}
	});

	it('requires the same Octane compiler at the React island issuer', async () => {
		const issuer = 'src/node_modules/octane';
		const other = issuer + '/node_modules/octane';
		const manifest = { name: 'octane', version: '0.16.7', type: 'module' };
		const exports = { './compiler': './compiler.js' };
		const compilerUrl = pathToFileURL(
			path.join(REPO, 'packages/octane/src/compiler/index.js'),
		).href;
		const compiler = `export { collectDiagnostics } from ${JSON.stringify(compilerUrl)};`;
		const inline = "export { ReactCompatInline } from './inline.js';";
		const root = project({
			'package.json': '{"type":"module"}',
			'src/App.tsx':
				"import { Badge } from 'react-badge-kit'; export function App() { return <p><Badge /></p>; }",
			[issuer + '/package.json']: JSON.stringify({
				...manifest,
				exports: { ...exports, './react': './react.ts', './react/server': './server.ts' },
			}),
			[other + '/package.json']: JSON.stringify({ ...manifest, exports }),
			[issuer + '/compiler.js']: compiler,
			[other + '/compiler.js']: compiler,
			[issuer + '/react.ts']: inline,
			[issuer + '/server.ts']: inline,
			[issuer + '/inline.js']: 'export const ReactCompatInline = null;',
		});
		const modules = path.join(root, 'node_modules');
		fs.mkdirSync(modules);
		fs.symlinkSync(path.join(root, other), path.join(modules, 'octane'), 'dir');
		for (const name of ['react', 'react-dom'])
			fs.symlinkSync(
				fs.realpathSync(path.join(import.meta.dirname, '../node_modules', name)),
				path.join(modules, name),
				'dir',
			);
		const result = await runCodemod([path.join(root, 'src/App.tsx')], {
			root,
			write: false,
			strong: true,
		});
		expect(result.compiler).toBe(fs.realpathSync(path.join(root, other, 'compiler.js')));
		expect(result.files[0].notes).toContainEqual(
			expect.objectContaining({
				severity: 'error',
				message: expect.stringContaining('ReactCompatInline'),
			}),
		);
	});

	it('reports TSRX written for React, which it cannot read', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/App.tsrx': "import { useState } from 'react';\nexport function App() @{\n\t<p />\n}\n",
			'src/Octane.tsrx': "import { useState } from 'octane';\nexport function O() @{\n\t<p />\n}\n",
		});
		const result = await runCodemod([root], { write: false });
		expect(result.files.map((file) => [file.file, file.notes.map((n) => n.rule)])).toEqual([
			['src/App.tsrx', ['tsrx-react']],
		]);
	});

	it('writes nothing in a dry run', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'src/A.tsx': 'export function A() {\n\treturn <p />;\n}\n',
		});
		const result = await runCodemod([root], { write: false });
		expect(result.files[0]).toMatchObject({ output: 'src/A.tsrx', changed: true });
		expect(fs.existsSync(path.join(root, 'src/A.tsx'))).toBe(true);
		expect(fs.existsSync(path.join(root, 'src/A.tsrx'))).toBe(false);
	});

	it('migrates a static template without reading its dependency types', async () => {
		const root = project({
			'package.json': '{}',
			'tsconfig.json': '{ "compilerOptions": { "moduleResolution": "bundler", "strict": true } }',
			'node_modules/palette/index.d.ts': 'export declare const accent: string;',
			'Badge.tsx':
				"import { accent } from 'palette';\nexport function Badge() { return <span title={accent} />; }",
		});
		const reads = vi.spyOn(ts.sys, 'readFile');
		try {
			const result = await runCodemod([path.join(root, 'Badge.tsx')], { write: false });
			expect(result.files[0].output).toBe('Badge.tsrx');
			expect(result.files[0].diagnostics).toEqual([]);
			expect(reads.mock.calls.some(([name]) => name.endsWith('/palette/index.d.ts'))).toBe(false);
		} finally {
			reads.mockRestore();
		}
	});

	it('lowers text and boolean guards through imported types under strictNullChecks', async () => {
		const files = {
			'package.json': '{ "name": "app" }',
			'src/types.ts':
				'export interface Story { title: string; score: number; by?: string; pinned?: boolean }\n',
			'src/Story.tsx':
				"import type { Story } from './types.js';\nexport function Row({ story, expanded }: { story: Story; expanded?: boolean }) {\n\treturn <p>{story.title} {story.score} {story.by}{story.pinned && <b>Pinned</b>}{expanded && <i>Details</i>}</p>;\n}\n",
		};
		const strict = project({
			...files,
			'tsconfig.json': '{ "compilerOptions": { "strict": true } }',
		});
		const loose = project({ ...files, 'tsconfig.json': '{ "compilerOptions": {} }' });
		const code = async (/** @type {string} */ root) =>
			(await runCodemod([root], { write: false })).files.find((f) => f.file === 'src/Story.tsx')
				?.code;
		// An optional `by` may be undefined, which React renders as nothing.
		expect(await code(strict)).toContain(
			'<p>{story.title as string} {String(story.score)} {story.by}@if (story.pinned) { <b>Pinned</b> }@if (expanded) { <i>Details</i> }</p>',
		);
		expect(await code(loose)).toContain(
			'<p>{story.title} {story.score} {story.by}{story.pinned && <b>Pinned</b>}{expanded && <i>Details</i>}</p>',
		);
		const result = spawnSync(
			process.execPath,
			[
				path.join(REPO, 'packages/codemod/dist/bin.js'),
				path.join(strict, 'src/Story.tsx'),
				'--no-project-types',
				'--strong',
				'--print',
				'--json',
			],
			{ encoding: 'utf8' },
		);
		expect(result.status).toBe(0);
		const [local] = JSON.parse(result.stdout).files;
		expect(local.strong).toBe(true);
		expect(local.code).toContain(
			'<p>{story.title} {story.score} {story.by}@{ const child = story.pinned && <b>Pinned</b>; <>{child}</> }@if (expanded) { <i>Details</i> }</p>',
		);
	});

	it('migrates literal input type expressions with the same event semantics as quoted types', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'Field.tsx': `export function Field({ change }: { change: () => void }) {
				return <div>
					<input id="text" type={'text'} onChange={change} />
					<input id="search" type={(\`search\` as const)} onChangeCapture={change} />
				</div>;
			}`,
		});
		const [file] = (await runCodemod([root], { strong: true, verify: true, write: false })).files;
		expect(file.strong).toBe(true);
		expect(file.notes.filter((note) => note.rule === 'native-text-change')).toEqual([]);
		expect(file.code).toMatch(/id="text"[^>]*\bonInput=\{change\}/);
		expect(file.code).toMatch(/id="search"[^>]*\bonInputCapture=\{change\}/);
	});

	it.each([false, true])(
		'migrates known dynamic input types with project types %s',
		async (projectTypes) => {
			const root = project({
				'package.json': '{ "name": "app" }',
				'tsconfig.json': '{ "compilerOptions": { "jsx": "react-jsx", "strict": true } }',
				'Field.tsx': `
function inputType(format: 'date' | 'short' | 'long' | 'email') {
	switch (format) {
		case 'date': return 'date';
		case 'short':
		case 'long': return 'text';
		case 'email': return 'email';
	}
}
function conditionalType(date: boolean) { return date ? 'date' : 'text'; }
function replaced(): 'text' | 'checkbox' { return 'text'; }
replaced = () => 'checkbox';
declare const ambient = 'text';
function configureInput(node: HTMLInputElement | null) { if (node) node.type = 'checkbox'; }
function Wrapper({ onInput, children }: { onInput: () => void; children: React.ReactNode }) {
	return <div onInput={onInput}>{children}</div>;
}
export function Field({ format, choice, options, change }: {
	format: 'date' | 'short' | 'long' | 'email';
	choice: string;
	options: { type: 'text'; onInput?: () => void };
	change: (value: string) => void;
}) {
	const handle = (event: { currentTarget: { value: string } }) => change(event.currentTarget.value);
	return <section>
		<input id="helper" type={inputType(format)} onChange={handle} />
		<input id="conditional" type={format === 'date' ? 'date' : 'text'} onChange={handle} />
		<input id="conditional-helper" type={conditionalType(format === 'date')} onChange={handle} />
		<input id="capture" type={inputType(format)} onChangeCapture={handle} />
		<input id="date" type="date" onChange={handle} />
		<input id="mixed" type={format === 'date' ? 'date' : 'checkbox'} onChange={handle} />
		<input id="asserted" type={choice as 'text'} onChange={handle} />
		<input id="getter" type={options.type} onChange={handle} />
		<input id="replaced" type={replaced()} onChange={handle} />
		<input id="ambient" type={ambient} onChange={handle} />
		<input id="literal-spread" type="date" {...options} onChange={handle} />
		<input id="helper-spread" type={inputType(format)} {...options} onChange={handle} />
		<input id="collision" type={inputType(format)} onInput={handle} onChange={handle} />
		<input id="capture-and-bubble" type={inputType(format)} onChangeCapture={handle} onChange={handle} />
		<input id="input-capture-and-bubble" type={inputType(format)} onInputCapture={handle} onChange={handle} />
		<input id="type-ref" type={inputType(format)} ref={configureInput} onChange={handle} />
		<div onInput={handle}>
			<input id="ancestor-input" type={inputType(format)} onChange={handle} />
		</div>
		<div {...options}>
			<input id="ancestor-spread" type={inputType(format)} onChange={handle} />
		</div>
		<Wrapper onInput={() => change('wrapped')}>
			<input id="ancestor-wrapper" type={inputType(format)} onChange={handle} />
		</Wrapper>
	</section>;
}
`,
			});
			const [file] = (
				await runCodemod([root], { root, strong: true, verify: true, write: false, projectTypes })
			).files;
			expect(file.strong).toBe(true);
			expect(file.diagnostics).toEqual([]);
			for (const id of ['helper', 'conditional', 'conditional-helper']) {
				expect(file.code).toMatch(new RegExp(`id="${id}"[^>]*\\bonInput=\\{handle\\}`));
			}
			expect(file.code).toMatch(/id="capture"[^>]*\bonChangeCapture=\{handle\}/);
			for (const id of [
				'date',
				'mixed',
				'asserted',
				'getter',
				'replaced',
				'ambient',
				'literal-spread',
				'helper-spread',
				'collision',
				'capture-and-bubble',
				'input-capture-and-bubble',
				'type-ref',
				'ancestor-input',
				'ancestor-spread',
				'ancestor-wrapper',
			]) {
				expect(file.code).toMatch(new RegExp(`id="${id}"[^>]*\\bonChange=\\{handle\\}`));
			}
			expect(file.notes.filter((note) => note.rule === 'native-text-change')).toHaveLength(15);
		},
	);

	it('keeps dynamic change handlers when TSX output still uses React JSX', async () => {
		const source = `/** @jsxImportSource react */
function inputType(date: boolean) { return date ? 'date' : 'text'; }
export function Field({ date, change }: { date: boolean; change: () => void }) {
	return <input type={inputType(date)} onChange={change} />;
}
`;
		const root = project({ 'package.json': '{ "name": "app" }', 'Field.tsx': source });
		const [file] = (await runCodemod([root], { root, target: 'tsx', write: false })).files;
		expect(file.code).toBe(source);
	});

	it('keeps text change handlers when other attributes make a literal expression unsafe to migrate', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'Field.tsx': `export function Field({ change, props }: { change: () => void; props: { type: string; onInput?: () => void } }) {
				return <div>
					<input id="spread" type={'text'} {...props} onChange={change} />
					<input id="earlier-spread" {...props} type={'text'} onChange={change} />
					<input id="duplicate" type={'text'} type={'radio'} onChange={change} />
					<input id="checkable" type={'checkbox'} onChange={change} />
					<input id="unknown" type={'unknown'} onChange={change} />
				</div>;
			}`,
		});
		const [file] = (await runCodemod([root], { write: false })).files;
		expect(file.code).toMatch(/id="spread"[^>]*\bonChange=\{change\}/);
		expect(file.code).toMatch(/id="earlier-spread"[^>]*\bonChange=\{change\}/);
		expect(file.code).toMatch(/id="duplicate"[^>]*\bonChange=\{change\}/);
		expect(file.code).toMatch(/id="checkable"[^>]*\bonChange=\{change\}/);
		expect(file.code).toMatch(/id="unknown"[^>]*\bonChange=\{change\}/);
		expect(file.notes.filter((note) => note.rule === 'native-text-change')).toHaveLength(5);
	});

	it('reports when migrating a text change capture would reorder an input handler', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'tsconfig.json': '{ "compilerOptions": { "jsx": "react-jsx", "strict": true } }',
			'Field.tsx': `export function Field({ record, rest }: { record: (label: string, value: string) => void; rest: { title?: string } }) {
	const input = (event: { currentTarget: { value: string } }) => record('input', event.currentTarget.value);
	const change = (event: { currentTarget: { value: string } }) => record('change', event.currentTarget.value);
	return <div>
		<input id="text" type="text" onInput={input} onChangeCapture={change} />
		<textarea id="textarea" onInput={input} onChangeCapture={change} />
		<input id="inverse" onInputCapture={input} onChange={change} />
		<input id="same-phase" onInputCapture={input} onChangeCapture={change} />
		<input id="checkable" type="checkbox" onInput={input} onChangeCapture={change} />
		<input id="single" onChangeCapture={change} />
		<input id="spread" onInput={input} onChangeCapture={change} {...rest} />
		<input id="absent" onInput={void 0} onChangeCapture={change} />
		<input id="global-undefined" onInput={undefined} onChangeCapture={change} />
		<input id="absent-change" onInput={input} onChangeCapture={null} />
		<input id="duplicate-input" onInput={input} onInput={void 0} onChangeCapture={change} />
		<input id="duplicate-capture" onInput={input} onChangeCapture={change} onChangeCapture={void 0} />
	</div>;
}`,
		});
		const [file] = (await runCodemod([root], { root, strong: true, write: false })).files;
		expect(file.strong).toBe(true);
		const changeNotes = file.notes.filter((note) => note.rule === 'native-text-change');
		expect(changeNotes.map(({ severity, message }) => [severity, message])).toEqual([
			['warning', expect.stringContaining('callback order')],
			['warning', expect.stringContaining('callback order')],
			['warning', expect.stringContaining('fires on commit')],
		]);
		expect(file.code).toContain('id="text" type="text" onInput={input} onChangeCapture={change}');
		expect(file.code).toContain('id="textarea" onInput={input} onChangeCapture={change}');
		expect(file.code).toContain('id="inverse" onInputCapture={input} onInput={change}');
		expect(file.code).toContain('id="same-phase" onInputCapture={input} onChangeCapture={change}');
		expect(file.code).toContain(
			'id="checkable" type="checkbox" onInput={input} onChangeCapture={change}',
		);
		expect(file.code).toContain('id="single" onInputCapture={change}');
		expect(file.code).toContain('id="spread" onInput={input} onInputCapture={change} {...rest}');
		expect(file.code).toContain('id="absent" onInput={void 0} onInputCapture={change}');
		expect(file.code).toContain(
			'id="global-undefined" onInput={undefined} onInputCapture={change}',
		);
		expect(file.code).toContain('id="absent-change" onInput={input} onInputCapture={null}');
		expect(file.code).toContain(
			'id="duplicate-input" onInput={input} onInput={void 0} onInputCapture={change}',
		);
		expect(file.code).toContain(
			'id="duplicate-capture" onInput={input} onInputCapture={change} onInputCapture={void 0}',
		);
	});

	it('warns when an input handler shadows the global undefined value', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'Field.tsx': `export function Field({ input }: { input: () => void }) {
	const undefined = input;
	return <input onInput={undefined} onChangeCapture={input} />;
}`,
		});
		const [file] = (await runCodemod([root], { root, write: false })).files;
		expect(file.notes).toContainEqual(
			expect.objectContaining({
				rule: 'native-text-change',
				severity: 'warning',
				message: expect.stringContaining('callback order'),
			}),
		);
		expect(file.code).toContain('onInput={undefined} onChangeCapture={input}');
	});

	it('leaves a text field spread alone when its type has no `onChange`', async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'tsconfig.json': '{ "compilerOptions": { "strict": true } }',
			'src/Field.tsx':
				'type Props = { value: string; readOnly: true };\nexport function Field({ ...props }: Props) {\n\treturn <input {...props} />;\n}\n',
		});
		const [file] = (await runCodemod([root], { write: false })).files;
		expect(file.code).toContain(
			'export function Field({ ...props }: Props) @{\n\t<input {...props} />',
		);
		expect(file.notes).toEqual([]);
	});

	it("reads `target` as `currentTarget` where a component's types say it is a control", async () => {
		const root = project({
			'package.json': '{ "name": "app" }',
			'tsconfig.json': '{ "compilerOptions": { "strict": true } }',
			'src/Form.tsx': [
				// React 19.2 types name the target too: `ChangeEvent<CurrentTarget, Target>`.
				'interface ChangeEvent<C, T> { target: T; currentTarget: C }',
				'interface FocusEvent<C, R> { target: C; currentTarget: C; relatedTarget: R }',
				// Base UI wraps the event its controls pass on.
				'type BaseUIEvent<E> = E & { preventBaseUIHandler(): void };',
				'function Input(_: { onChange(e: ChangeEvent<HTMLInputElement, HTMLInputElement>): void }) {',
				'\treturn <input />;',
				'}',
				'function Field(_: {',
				'\tonChange(e: BaseUIEvent<ChangeEvent<HTMLInputElement, HTMLInputElement>>): void;',
				'\tonBlur(e: FocusEvent<HTMLTextAreaElement, Element>): void;',
				'}) {',
				'\treturn <textarea />;',
				'}',
				// A form hears changes from every control in it.
				'function Group(_: { onChange(e: ChangeEvent<HTMLFormElement, HTMLInputElement>): void }) {',
				'\treturn <form />;',
				'}',
				'export function Form({ set }: { set(v: string): void }) {',
				'\treturn (',
				'\t\t<>',
				'\t\t\t<Input onChange={(e) => set(e.target.value)} />',
				'\t\t\t<Field onChange={(e) => set(e.target.value)} onBlur={(e) => set(e.target.value)} />',
				'\t\t\t<Group onChange={(e) => set(e.target.value)} />',
				'\t\t</>',
				'\t);',
				'}',
				'',
			].join('\n'),
		});
		const [file] = (await runCodemod([root], { write: false })).files;
		expect(file.code).toContain('<Input onChange={(e) => set(e.currentTarget.value)} />');
		expect(file.code).toContain(
			'<Field onChange={(e) => set(e.currentTarget.value)} onBlur={(e) => set(e.currentTarget.value)} />',
		);
		expect(file.code).toContain('<Group onChange={(e) => set(e.target.value)} />');
	});

	// Compiles every module of the app twice; under CI load that can pass the default 5 s.
	it('migrates the Hacker News reader to modules matching its hand-written TSRX twin', async () => {
		const example = path.join(REPO, 'examples/hacker-news');
		const twin = fs
			.readdirSync(path.join(example, 'tsrx'))
			.filter((name) => name.endsWith('.tsrx'))
			.sort();

		const result = await runCodemod([path.join(example, 'jsx')], { root: example, write: false });
		const renamed = result.files
			.filter((file) => file.output.endsWith('.tsrx'))
			.map((file) => path.basename(file.output))
			.sort();
		// The entries are TSRX too; the twin's are hand-written as `.tsx`.
		expect(renamed).toEqual([...twin, 'entry-client.tsrx', 'entry-server.tsrx'].sort());
		expect(
			result.files.flatMap((file) => file.diagnostics.filter((d) => d.severity === 'error')),
		).toEqual([]);

		const strong = await runCodemod([path.join(example, 'jsx')], {
			root: example,
			write: false,
			strong: true,
		});
		const blockers = new Set(
			strong.files
				.filter((file) => file.strong === false)
				.flatMap((file) => file.diagnostics.map((d) => d.code)),
		);
		// Raw HTML, opaque map dispatch, and observable row-key order need review.
		expect([...blockers].sort()).toEqual(['OCTANE_STRONG_MAP_JSX', 'OCTANE_STRONG_UNTRUSTED_HTML']);
		expect(
			strong.files
				.filter((file) => file.strong === true)
				.map((file) => path.basename(file.output))
				.sort(),
		).toEqual([
			'App.tsrx',
			'NotFound.tsrx',
			'Pending.tsrx',
			'RootLayout.tsrx',
			'StoryRow.tsrx',
			'entry-client.tsrx',
			'entry-server.tsrx',
		]);
	}, 30_000);
});

describe('scoped signal recipe', () => {
	const sources = {
		'package.json': JSON.stringify({
			type: 'module',
			imports: { '#state': './state.js', '#owner': './owner.js', '#adapter': './adapter.js' },
		}),
		'tsconfig.json': JSON.stringify({ compilerOptions: { module: 'nodenext', allowJs: true } }),
		'owner.js': 'export const Space = {current: null};',
		'state.js': 'export const useScope = space => space.current;',
		'adapter.js': [
			"import { Space } from '#owner';",
			'export function register(key, initial) {',
			'  const cells = new WeakMap();',
			'  function cell(owner) {',
			'    if (!cells.has(owner)) cells.set(owner, owner.signal$(key, initial()));',
			'    return cells.get(owner);',
			'  }',
			'  return {get: owner => cell(owner).get(), set: (owner, update) => cell(owner).set(update)};',
			'}',
			'export const currentValue = slot => slot.get(Space.current);',
		].join('\n'),
		'color.ts': [
			"import { signal as define } from '#state';",
			"import { Space as Region } from '#owner';",
			'export const color = define(Region, (): string | undefined => undefined);',
		].join('\n'),
		'controls.ts': [
			"import { color as selection } from './color.ts';",
			"import { useScope, useSignal as read } from '#state';",
			"import { Space } from '#owner';",
			'export function controls() {',
			'  const owner = useScope(Space);',
			'  return {choose: value => owner.set(selection, value), peek: () => owner.get(selection), active: () => read(selection)};',
			'}',
		].join('\n'),
	};
	const digest = (source) => createHash('sha256').update(source).digest('hex');
	const config = {
		reviewedAccess: { 'controls.ts': digest(sources['controls.ts']) },
		sourceModule: '#state',
		scope: { module: '#owner', name: 'Space' },
		factory: { module: '#adapter', name: 'register' },
		reader: { module: '#adapter', name: 'currentValue' },
	};
	it('previews, migrates and reruns an aliased producer and its scoped readers and writers', async () => {
		const root = project(sources);
		const bin = path.join(REPO, 'packages/codemod/dist/bin.js');
		fs.writeFileSync(
			path.join(root, 'recipe.mjs'),
			'import {createScopedSignalRecipe} from ' +
				JSON.stringify(path.join(REPO, 'packages/codemod/dist/index.js')) +
				';\n' +
				'export const runCodemod = createScopedSignalRecipe(' +
				JSON.stringify({
					...config,
					sourceRoot: root,
					tsconfig: path.join(root, 'tsconfig.json'),
				}) +
				');',
		);
		const run = (...flags) =>
			JSON.parse(
				execFileSync(
					process.execPath,
					[bin, '--recipe', './recipe.mjs', 'color.ts', '--json', ...flags],
					{ cwd: root, encoding: 'utf8' },
				),
			);
		expect(
			run('--print')
				.files.filter((f) => f.changed)
				.map((f) => f.file)
				.sort(),
		).toEqual(['color.ts', 'controls.ts']);
		expect(fs.readFileSync(path.join(root, 'color.ts'), 'utf8')).toBe(sources['color.ts']);
		run();
		expect(run('--dry-run').files.some((f) => f.changed)).toBe(false);
		const { createScope } = await import('octane/signals');
		const { Space } = await import(path.join(root, 'owner.js'));
		const { controls } = await import(path.join(root, 'controls.ts'));
		const first = createScope({ scopeKey: 'one' });
		const second = createScope({ scopeKey: 'two' });
		try {
			Space.current = first;
			const a = controls();
			expect(a.active()).toBeUndefined();
			a.choose('blue');
			expect(a.peek()).toBe('blue');
			expect(a.active()).toBe('blue');
			Space.current = second;
			expect(controls().active()).toBeUndefined();
			a.choose(undefined);
			expect(a.peek()).toBeUndefined();
		} finally {
			first.dispose();
			second.dispose();
		}
	});

	it.each([
		['register', 'currentValue'],
		['defineNative', 'readNative'],
	])('reuses the existing adapter imports %s and %s', async (factory, reader) => {
		const named = (name, local) => (name === local ? name : name + ' as ' + local);
		const color =
			`import { ${named('register', factory)} } from '#adapter';\n` + sources['color.ts'];
		const controls =
			`import { ${named('currentValue', reader)} } from '#adapter';\n` +
			sources['controls.ts'] +
			`\nexport function unrelated(${reader}) { return ${reader}; }`;
		const root = project({ ...sources, 'color.ts': color, 'controls.ts': controls });
		const migrate = createScopedSignalRecipe({
			...config,
			sourceRoot: root,
			tsconfig: path.join(root, 'tsconfig.json'),
			reviewedAccess: { 'controls.ts': digest(controls) },
		});
		const paths = [path.join(root, 'color.ts')];
		const { files } = await migrate(paths);
		expect(files.flatMap((f) => f.notes)).toEqual([]);
		for (const [file, call] of [
			['color.ts', factory + '("color.ts:color"'],
			['controls.ts', reader + '(selection)'],
		]) {
			const code = fs.readFileSync(path.join(root, file), 'utf8');
			expect(code).toContain(call);
			expect(code.match(/from ['"]#adapter['"]/g)).toHaveLength(1);
		}
		expect((await migrate(paths)).files.every((f) => !f.changed && !f.notes.length)).toBe(true);
	});

	it.each([
		[
			'a shadowed destination alias',
			"import {currentValue as current} from '#adapter';",
			'current',
		],
		[
			'a colliding destination alias',
			"import {currentValue as current} from '#adapter'; import {other as current} from '#state';",
			'',
		],
		[
			'multiple destination aliases',
			"import {currentValue as a, currentValue as b} from '#adapter';",
			'',
		],
		['a type-only destination', "import type {currentValue} from '#adapter';", ''],
		['a conflicting import', "import {other as currentValue} from '#state';", ''],
	])('rejects %s without a partial migration', async (_, imports, parameter) => {
		const controls =
			imports + '\n' + sources['controls.ts'].replace('controls()', 'controls(' + parameter + ')');
		const root = project({ ...sources, 'controls.ts': controls });
		const result = await createScopedSignalRecipe({
			...config,
			sourceRoot: root,
			tsconfig: path.join(root, 'tsconfig.json'),
			reviewedAccess: { 'controls.ts': digest(controls) },
		})([path.join(root, 'color.ts')]);
		expect(result.files.flatMap((f) => f.notes)).toContainEqual(
			expect.objectContaining({ severity: 'error' }),
		);
		expect(fs.readFileSync(path.join(root, 'color.ts'), 'utf8')).toBe(sources['color.ts']);
		expect(fs.readFileSync(path.join(root, 'controls.ts'), 'utf8')).toBe(controls);
	});

	it('preserves the UTF-8 BOM in previews, writes, review hashes, and reruns', async () => {
		const originals = {
			'color.ts': '\uFEFF' + sources['color.ts'],
			'controls.ts': '\uFEFF' + sources['controls.ts'],
		};
		const root = project({ ...sources, ...originals });
		const paths = [path.join(root, 'color.ts')];
		const migrate = createScopedSignalRecipe({
			...config,
			sourceRoot: root,
			tsconfig: path.join(root, 'tsconfig.json'),
			reviewedAccess: { 'controls.ts': digest(originals['controls.ts']) },
		});
		const preview = await migrate(paths, { write: false });
		expect(preview.files.flatMap((f) => f.notes)).toEqual([]);
		expect(preview.files.map((f) => f.file).sort()).toEqual(Object.keys(originals).sort());
		for (const { file, code } of preview.files) {
			expect(code).toMatch(/^\uFEFFimport /);
			expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(originals[file]);
		}
		expect((await migrate(paths)).files).toEqual(preview.files);
		for (const { file, code } of preview.files)
			expect(fs.readFileSync(path.join(root, file))).toEqual(Buffer.from(code));
		expect((await migrate(paths)).files.every((f) => !f.changed && !f.notes.length)).toBe(true);
	});

	it.each([
		['an escaped signal', 'export const values = {selection};'],
		['a CommonJS namespace read', "module.require('./color.ts').color;"],
		[
			'a local alias shadowing the destination',
			'function other(currentValue) { return currentValue; }',
		],
		['a dynamic reference', "void import('./color.ts');"],
		[
			'a source-library transaction',
			"import {batch} from '#state'; function perform(){const s=useScope(Space); batch(() => s.set(selection, 1));}",
		],
		['a re-export', "export {color} from './color.ts';"],
		['a namespace import', "import * as all from './color.ts';"],
		['a different receiver', 'function update(owner) { owner.set(selection, 2); }'],
		['a selector reader', 'function useColor() { return read(selection, x => x); }'],
		['an optional call', 'function update(owner) { owner?.set(selection, 2); }'],
	])('reports %s before writing any file', async (_, addition) => {
		const root = project({ ...sources, 'controls.ts': sources['controls.ts'] + '\n' + addition });
		const migrate = createScopedSignalRecipe({
			...config,
			reviewedAccess: { 'controls.ts': digest(sources['controls.ts'] + '\n' + addition) },
			sourceRoot: root,
			tsconfig: path.join(root, 'tsconfig.json'),
		});
		const result = await migrate([path.join(root, 'color.ts')]);
		expect(result.files.flatMap((f) => f.notes)).toContainEqual(
			expect.objectContaining({ severity: 'error' }),
		);
		expect(fs.readFileSync(path.join(root, 'color.ts'), 'utf8')).toBe(sources['color.ts']);
	});

	it.each([
		['shadowed undefined', 'const undefined = 3;\n', 'zero-argument factory'],
		['a different declaring scope', "import {Other} from '#owner';\n", 'declaring scope'],
	])('rejects %s before touching consumers', async (label, prefix, message) => {
		let code = prefix + sources['color.ts'];
		if (label === 'a different declaring scope')
			code = code.replace('define(Region', 'define(Other');
		const root = project({ ...sources, 'color.ts': code });
		const result = await createScopedSignalRecipe({
			...config,
			sourceRoot: root,
			tsconfig: path.join(root, 'tsconfig.json'),
		})([path.join(root, 'color.ts')]);
		expect(
			result.files
				.flatMap((f) => f.notes)
				.map((n) => n.message)
				.join(),
		).toContain(message);
		expect(fs.readFileSync(path.join(root, 'controls.ts'), 'utf8')).toBe(sources['controls.ts']);
	});

	it('requires a review of the current imperative consumer and its callers', async () => {
		const root = project({ ...sources, 'controls.ts': sources['controls.ts'] + '\n// edited' });
		const result = await createScopedSignalRecipe({
			...config,
			sourceRoot: root,
			tsconfig: path.join(root, 'tsconfig.json'),
		})([path.join(root, 'color.ts')]);
		expect(
			result.files
				.flatMap((f) => f.notes)
				.map((n) => n.message)
				.join(),
		).toContain('Review the imperative accesses in controls.ts');
		expect(fs.readFileSync(path.join(root, 'color.ts'), 'utf8')).toBe(sources['color.ts']);
	});

	it('checks a reference discovered only through CommonJS', async () => {
		const root = project({
			...sources,
			'plugin.cjs': "exports.run = () => module.require('./color.ts').color;",
		});
		const result = await createScopedSignalRecipe({
			...config,
			sourceRoot: root,
			tsconfig: path.join(root, 'tsconfig.json'),
		})([path.join(root, 'color.ts')]);
		expect(
			result.files
				.flatMap((f) => f.notes)
				.map((n) => n.message)
				.join(),
		).toContain('plugin.cjs');
		expect(fs.readFileSync(path.join(root, 'controls.ts'), 'utf8')).toBe(sources['controls.ts']);
	});

	it('finds a producer reachable through only one conditional export', async () => {
		const manifest = {
			...JSON.parse(sources['package.json']),
			name: 'palette-demo',
			exports: { './color': { import: './color.ts', require: './other.cts' } },
		};
		const root = project({
			...sources,
			'package.json': JSON.stringify(manifest),
			'other.cts': 'export const color = 0;',
			'caller.mts': "export {color} from 'palette-demo/color';",
		});
		const result = await createScopedSignalRecipe({
			...config,
			sourceRoot: root,
			tsconfig: path.join(root, 'tsconfig.json'),
		})([path.join(root, 'color.ts')]);
		expect(
			result.files
				.flatMap((f) => f.notes)
				.map((n) => n.message)
				.join(),
		).toContain('mode-dependent producer import');
		expect(fs.readFileSync(path.join(root, 'color.ts'), 'utf8')).toBe(sources['color.ts']);
	});

	it('distinguishes identically spelled imports from different owner modules', async () => {
		const { ['controls.ts']: controls, ...other } = sources;
		const root = project({
			...other,
			'color.ts': other['color.ts'].replace('#owner', './owner.js'),
			'nested/owner.js': other['owner.js'],
			'nested/controls.ts': controls
				.replace('./color.ts', '../color.ts')
				.replace('#owner', './owner.js'),
		});
		const result = await createScopedSignalRecipe({
			...config,
			scope: { module: './owner.js', name: 'Space' },
			sourceRoot: root,
			tsconfig: path.join(root, 'tsconfig.json'),
		})([path.join(root, 'color.ts')]);
		expect(
			result.files
				.flatMap((f) => f.notes)
				.map((n) => n.message)
				.join(),
		).toContain('common module for ./owner.js');
	});

	it('refuses a consumer symlink pointing outside the source root', async () => {
		const root = project(sources);
		const external = project({ 'external.ts': sources['controls.ts'] });
		fs.symlinkSync(path.join(external, 'external.ts'), path.join(root, 'external.ts'));
		const result = await createScopedSignalRecipe({
			...config,
			sourceRoot: root,
			tsconfig: path.join(root, 'tsconfig.json'),
		})([path.join(root, 'color.ts')]);
		expect(
			result.files
				.flatMap((f) => f.notes)
				.map((n) => n.message)
				.join(),
		).toContain('symlinked consumer');
		expect(fs.readFileSync(path.join(external, 'external.ts'), 'utf8')).toBe(
			sources['controls.ts'],
		);
	});

	it('restores source files when a later replacement fails', async () => {
		const root = project(sources);
		const rename = fs.renameSync;
		const failure = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
			if (String(to).endsWith('controls.ts')) throw new Error('write failed');
			rename(from, to);
		});
		try {
			const result = await createScopedSignalRecipe({
				...config,
				sourceRoot: root,
				tsconfig: path.join(root, 'tsconfig.json'),
			})([path.join(root, 'color.ts')]);
			expect(result.files.flatMap((f) => f.notes).map((n) => n.message)).toContain('write failed');
			for (const [file, text] of Object.entries(sources))
				expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(text);
			expect(fs.readdirSync(root).sort()).toEqual(Object.keys(sources).sort());
		} finally {
			failure.mockRestore();
		}
	});
});

describe('React Intl project migration', () => {
	const opaqueFormatter = expect.objectContaining({
		rule: 'bindings',
		severity: 'error',
		message: expect.stringContaining('React Intl formatter'),
	});
	const localeCode = `import { useIntl as useLocale, FormattedMessage, type IntlShape, defineMessages } from 'react-intl';
export function Greeting({ count }: { count: number }) {
	const intl = useLocale();
	return <p title={intl.formatMessage({id: 'items'}, {count})}><FormattedMessage id="hello" /></p>;
}`;
	function setup(extra = {}) {
		const root = project({ 'package.json': '{}', 'src/Greeting.tsx': localeCode, ...extra });
		fs.mkdirSync(path.join(root, 'node_modules'));
		// These public peers share a single instance, as in the consuming application.
		for (const name of ['octane', 'react', 'react-dom', 'react-intl']) {
			const installed = fs.realpathSync(path.join(import.meta.dirname, '../node_modules', name));
			fs.symlinkSync(installed, path.join(root, 'node_modules', name), 'dir');
		}
		return root;
	}
	it('blocks a provider migration that would split aliases of mutated React Intl defaults', async () => {
		const provider = `import { IntlProvider as Original } from 'react-intl';
import { IntlProvider as Provider, useIntl } from 'react-intl';
function Language() { const { locale } = useIntl(); return <p lang={locale}>{locale}</p>; }
export function View() { return <Provider locale=""><Language /></Provider>; }`;
		const assignment =
			"Original.defaultProps = { ...Original.defaultProps, defaultLocale: 'fr', onError() {} };";
		const sources = {
			'src/View.tsx': provider + '\n' + assignment,
			'src/Field.tsx': provider + "\nOriginal.defaultProps.defaultLocale = 'fr';",
			'src/Read.tsx': provider + '\nconsole.log(Original.defaultProps);',
			'src/Shadow.tsx':
				provider.replace(
					"import { IntlProvider as Original } from 'react-intl';",
					'const Original = { defaultProps: {} };',
				) +
				'\n' +
				assignment,
			'src/Deferred.tsx': provider + `\nexport function setup() { ${assignment} }`,
			'src/Single.tsx':
				provider
					.replace('return <Provider', 'return <Original')
					.replace('</Provider>', '</Original>') +
				'\n' +
				assignment,
		};
		const root = setup({
			'tsconfig.json': JSON.stringify({
				compilerOptions: { strict: true, jsx: 'react-jsx', moduleResolution: 'bundler' },
			}),
			...sources,
		});
		const options = { root, strong: true };
		const files = Object.keys(sources).map((file) => path.join(root, file));
		const diagnostic = 'intl-provider-defaults';
		const preview = await runCodemod(files, { ...options, write: false });
		expect(
			preview.files
				.filter((file) =>
					file.notes.some((note) => note.rule === diagnostic && note.severity === 'error'),
				)
				.map((file) => file.file)
				.sort(),
		).toEqual(['src/Field.tsx', 'src/View.tsx']);
		expect(preview.files.find((file) => file.file === 'src/View.tsx').code).toContain(
			'octane-react-intl.tsrx',
		);
		const result = await runCodemod(files, { ...options, write: true });
		expect(result.files).toHaveLength(1);
		expect(result.files[0].notes).toContainEqual(expect.objectContaining({ rule: diagnostic }));
		for (const [file, source] of Object.entries(sources)) {
			expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(source);
			expect(fs.existsSync(path.join(root, file.replace(/\.tsx$/, '.tsrx')))).toBe(false);
		}
		expect(fs.existsSync(path.join(root, 'src/octane-react-intl.tsrx'))).toBe(false);
	});

	it.each([false, true])(
		'reports scalar formatters evaluated during render (projectTypes=%s)',
		async (projectTypes) => {
			const methods = {
				formatDate: '0',
				formatTime: '0',
				formatDateTimeRange: '0, 1',
				formatRelativeTime: `0, 'day'`,
				formatNumber: '12',
				formatPlural: '1',
				formatDisplayName: `'US', { type: 'region' }`,
			};
			const calls = Object.entries(methods).map(([method, args]) => `intl.${method}(${args})`);
			const [date, time, ...others] = calls;
			const number = `import {useIntl} from 'react-intl';
				export function View() { return <b>{useIntl().formatNumber(12)}</b>; }`;
			const root = setup({
				'tsconfig.json': JSON.stringify({
					compilerOptions: { jsx: 'react-jsx', moduleResolution: 'bundler' },
				}),
				'OtherFactory.tsx': '/** @jsxImportSource octane */\n' + number,
				'nested/View.tsx': number,
				'nested/tsconfig.json': JSON.stringify({
					compilerOptions: { jsx: 'react-jsx', paths: { 'react-intl': ['./intl-service.ts'] } },
				}),
				'nested/intl-service.ts': `export const useIntl = () => ({formatNumber: String});`,
				'Direct.tsx': `import {useIntl} from 'react-intl';
					export function Direct() {
						const intl = useIntl();
						const date = ${date};
						return <b title={${time}}>{date}${others.map((call) => `{${call}}`).join('')}</b>;
					}`,
				'Immediate.tsx': `import {useIntl} from 'react-intl';
					export function Immediate() {
						const intl = useIntl();
						const value = (() => intl.formatNumber(12))();
						return <b title={(function (date = ((() => intl.formatDate(0)) as () => string)?.()) { return date; })()}>{String(value)}</b>;
					}`,
				'Deferred.tsx': `import {useIntl} from 'react-intl';
					export function Deferred() {
						const intl = useIntl();
						const later = (() => () => intl.formatNumber(12))();
						const paused = (function* () { yield intl.formatNumber(12); })();
						return <button onClick={() => { (() => intl.formatTime(0))(); later(); paused.next(); ${calls.map((call) => `${call};`).join(' ')} }}>Later</button>;
					}`,
			});
			const types = path.join(root, 'node_modules/@types');
			fs.mkdirSync(types);
			fs.symlinkSync(
				path.join(REPO, 'packages/octane/node_modules/@types/react'),
				path.join(types, 'react'),
				'dir',
			);
			const { files } = await runCodemod(
				['Direct.tsx', 'Immediate.tsx', 'Deferred.tsx', 'OtherFactory.tsx', 'nested/View.tsx'].map(
					(f) => path.join(root, f),
				),
				{
					root,
					strong: true,
					verify: true,
					write: false,
					projectTypes,
				},
			);
			const direct = files.find((f) => f.file === 'Direct.tsx');
			const deferred = files.find((f) => f.file === 'Deferred.tsx');
			expect(direct.notes.filter((n) => n.severity === 'error')).toEqual(
				Object.keys(methods).map((method) =>
					expect.objectContaining({
						rule: 'bindings',
						message: expect.stringContaining(`this ${method} call`),
					}),
				),
			);
			const immediate = files.find((f) => f.file === 'Immediate.tsx');
			expect(immediate.notes.filter((n) => n.severity === 'error')).toEqual(
				['formatNumber', 'formatDate'].map((method) =>
					expect.objectContaining({
						rule: 'bindings',
						message: expect.stringContaining(`this ${method} call`),
					}),
				),
			);
			expect(deferred.notes.filter((n) => n.severity === 'error')).toEqual([]);
			for (const file of ['OtherFactory.tsx', 'nested/View.tsx']) {
				const result = files.find((f) => f.file === file);
				expect(result.notes).not.toContainEqual(
					expect.objectContaining({ message: expect.stringContaining('this formatNumber call') }),
				);
			}
			for (const selected of [direct, immediate, deferred])
				expect(selected.code).toContain('octane-react-intl.tsrx');
		},
	);
	it.each([false, true])(
		'reports React Intl formatters in eager hook callbacks (projectTypes=%s)',
		async (projectTypes) => {
			const root = setup({
				'tsconfig.json': JSON.stringify({
					compilerOptions: { jsx: 'react-jsx', moduleResolution: 'bundler' },
				}),
				'Calculators.tsx': `import {useMemo as calculate, useState} from 'react';
					import {useIntl} from 'react-intl';
					export function Calculators() {
						const intl = useIntl();
						const label = calculate(((value = intl.formatNumber(12)) => value), []);
						const [date] = useState(() => intl.formatDate(0));
						return <b title={label}>{String(date)}</b>;
					}`,
				'Callbacks.tsx': `import {useCallback, useMemo, useEffect, useReducer} from 'react';
					import {useIntl} from 'react-intl';
					export function Callbacks() {
						const intl = useIntl();
						const later = useCallback(() => intl.formatNumber(12), []);
						const name = useMemo(() => () => intl.formatDate(0), []);
						const [, dispatch] = useReducer(() => intl.formatTime(0), 'ready');
						useEffect(() => { intl.formatNumber(12); }, []);
						return <button onClick={() => { later(); name(); dispatch(); }}>Later</button>;
					}`,
				'Shadowed.tsx': `import {useMemo as calculate} from 'react';
					import {useIntl} from 'react-intl';
					export function Shadowed({calculate}: {calculate: (read: () => string, deps: []) => string}) {
						const intl = useIntl();
						const label = calculate(() => intl.formatNumber(12), []);
						return <b title={label}>Label</b>;
					}`,
			});
			const { files } = await runCodemod(
				['Calculators.tsx', 'Callbacks.tsx', 'Shadowed.tsx'].map((file) => path.join(root, file)),
				{ root, strong: true, verify: true, write: false, projectTypes },
			);
			for (const [file, methods] of [
				['Calculators.tsx', ['formatNumber', 'formatDate']],
				['Callbacks.tsx', []],
				['Shadowed.tsx', []],
			]) {
				const result = files.find((item) => item.file === file);
				const errors = result.notes.filter((note) => note.severity === 'error');
				expect(errors, file).toEqual(
					methods.map((method) =>
						expect.objectContaining({
							rule: 'bindings',
							message: expect.stringContaining(`this ${method} call`),
						}),
					),
				);
			}
		},
	);
	it.each(['react-jsx', 'preserve'])(
		'reports ownership for a declarative formatter moved into the native adapter (jsx=%s)',
		async (jsx) => {
			const input = `import { FormattedMessage as Message } from 'react-intl';
				export function Text() { return <main><Message id="label" defaultMessage="Ready" /></main>; }`;
			const root = setup({
				'tsconfig.json': JSON.stringify({ compilerOptions: { jsx, moduleResolution: 'bundler' } }),
				'src/Text.tsx': input,
			});
			const { files } = await runCodemod([path.join(root, 'src/Text.tsx')], {
				root,
				strong: true,
				verify: true,
				write: false,
			});
			const text = files.find((file) => file.file === 'src/Text.tsx');
			expect(text.strong).toBe(true);
			expect(text.code).toContain("from './octane-react-intl.tsrx'");
			expect(text.notes.filter((note) => note.severity === 'error')).toEqual([opaqueFormatter]);
		},
	);
	it.each([false, true])(
		'reports opaque formatter ownership in native calls and generated rich islands (projectTypes=%s)',
		async (projectTypes) => {
			const direct = `import {useIntl} from 'react-intl'; export function Text() {
				const intl=useIntl(); return <p title={intl.formatMessage({id:'label',defaultMessage:'Ready'})}/>;
			}`;
			const rich = `import {FormattedMessage as Message} from 'react-intl'; export function Rich(){
				return <div><Message id="more" defaultMessage="Read <em>more</em>" values={{em: part => <em>{part}</em>}}/></div>;
			}`;
			const list = `import {FormattedList as List} from 'react-intl';
				export function Items(){ return <section><List value={['a', 'b']} /></section>; }`;
			const islands = ['Rich.tsx', 'List.tsx'];
			const names = ['Direct.tsx', 'Closed.tsx', ...islands];
			const root = setup({
				'Direct.tsx': direct,
				'Rich.tsx': rich,
				'List.tsx': list,
				'Closed.tsx': `import './setup'; import {IntlProvider} from 'react-intl';
					${direct.replace('export function Text', 'function Text')}
					export function Page(){return <IntlProvider locale="en"><Text/></IntlProvider>;}`,
				'setup.ts': `import {IntlProvider} from 'react-intl';
					IntlProvider.defaultProps = {...IntlProvider.defaultProps, messages: {label:'patched'}};`,
			});
			const result = await runCodemod(
				names.map((name) => path.join(root, name)),
				{ root, write: false, strong: true, projectTypes },
			);
			for (const name of names) {
				const file = result.files.find((f) => f.file === name);
				expect(file.notes.filter((d) => d.message.includes('React Intl formatter'))).toEqual([
					opaqueFormatter,
				]);
				expect(file.code).toContain(
					islands.includes(name) ? 'IntlBoundary' : 'intl.formatMessage(',
				);
			}
		},
	);
	it.each([false, true])(
		'keeps formatter ownership checks on the original React Intl package (nested: %s)',
		async (nested) => {
			const dir = nested ? 'src/' : '';
			const options = {
				baseUrl: '.',
				paths: { 'react-intl': ['./custom.ts'] },
				jsx: 'react-jsx',
				moduleResolution: 'bundler',
			};
			const root = setup({
				...(nested && { 'tsconfig.json': '{}' }),
				[dir + 'tsconfig.json']: JSON.stringify({
					...(nested && { extends: '../tsconfig.json' }),
					compilerOptions: options,
				}),
				[dir + 'custom.ts']: 'export function FormattedList() { return "custom"; }',
				[dir + 'View.tsx']: `import { FormattedList } from 'react-intl';
export function View() { return <section><FormattedList /></section>; }`,
			});
			const [file] = (
				await runCodemod([path.join(root, dir, 'View.tsx')], {
					root,
					write: false,
					strong: true,
					projectTypes: true,
				})
			).files;
			expect(file.code).toContain('ReactCompat');
			expect(file.code).not.toContain('IntlBoundary');
			expect(file.notes.filter((d) => d.message.includes('React Intl formatter'))).toEqual([]);
		},
	);
	it('keeps an Intl package export selected only by a nested runtime condition', async () => {
		const view = `import {useIntl} from 'react-intl';
export function View() { return <b>{useIntl().formatNumber(3)}</b>; }`;
		const root = setup({
			'tsconfig.json': JSON.stringify({
				compilerOptions: { jsx: 'react-jsx', module: 'esnext', moduleResolution: 'bundler' },
			}),
			'src/conditional/tsconfig.json': JSON.stringify({
				extends: '../../tsconfig.json',
				compilerOptions: { customConditions: ['local-formatter'] },
			}),
			'src/ordinary/tsconfig.json': JSON.stringify({
				extends: '../../tsconfig.json',
				compilerOptions: { customConditions: ['unused-condition'] },
			}),
			'src/conditional/View.tsx': view,
			'src/ordinary/View.tsx': view,
		});
		const modules = path.join(root, 'node_modules');
		const intl = path.join(modules, 'react-intl');
		fs.renameSync(intl, path.join(modules, 'stock-intl'));
		fs.mkdirSync(intl);
		fs.writeFileSync(
			path.join(intl, 'package.json'),
			JSON.stringify({
				name: 'react-intl',
				version: '7.1.0',
				type: 'module',
				peerDependencies: { react: '^19.0.0' },
				exports: {
					'.': { types: './index.d.ts', 'local-formatter': './local.js', default: './index.js' },
					'./other': { 'unused-condition': './local.js', default: './index.js' },
				},
			}),
		);
		fs.writeFileSync(path.join(intl, 'index.d.ts'), "export * from 'stock-intl';");
		fs.writeFileSync(path.join(intl, 'index.js'), "export * from 'stock-intl';");
		fs.writeFileSync(
			path.join(intl, 'local.js'),
			"export function useIntl() { return {formatNumber: n => 'local:' + n}; }",
		);
		const names = ['src/conditional/View.tsx', 'src/ordinary/View.tsx'];
		const { files } = await runCodemod(
			names.map((file) => path.join(root, file)),
			{
				root,
				strong: true,
				write: false,
			},
		);
		const conditional = files.find((file) => file.file === names[0]);
		expect(conditional.code).toContain("from 'react-intl'");
		expect(conditional.notes).toContainEqual(
			expect.objectContaining({ rule: 'bindings', severity: 'error' }),
		);
		expect(files.find((file) => file.file === names[1]).code).toContain('octane-react-intl.tsrx');

		// A condition in the adapter's config can change its runtime entry too.
		fs.writeFileSync(
			path.join(root, 'src/tsconfig.json'),
			JSON.stringify({
				extends: '../tsconfig.json',
				compilerOptions: { customConditions: ['local-formatter'] },
			}),
		);
		const [adapterConditional] = (
			await runCodemod([path.join(root, names[1])], { root, strong: true, write: false })
		).files;
		expect(adapterConditional.code).toContain("from 'react-intl'");
	});
	it('migrates a locale binding only below its own React Intl provider', async () => {
		const enclosed = `import {IntlProvider as Provider, useIntl} from 'react-intl';
			function Locale() { const { locale } = useIntl(); return <p lang={locale}/>; }
			export function Page() { return <Provider locale="fr"><Locale/></Provider>; }`;
		const direct = enclosed.replace('{ locale } = useIntl()', 'locale = useIntl().locale');
		const sources = {
			'src/Owned.tsx': enclosed,
			'src/OwnedMember.tsx': direct,
			'src/ExternalMember.tsx': direct.replace('function Locale', 'export function Locale'),
			'src/ReflectiveReceiver.tsx': `import {useIntl} from 'react-intl';
				export function Leaf() {
					const intl = useIntl();
					return <b title={intl.formatNumber(1)}>{eval('intl.locale')}</b>;
				}`,
			'src/ReflectiveHook.tsx': String.raw`import {useIntl} from 'react-intl';
				export function Leaf() {
					return <b title={useIntl().formatNumber(1)}>{\u0065val('useIntl().locale')}</b>;
				}`,
			'src/ExternalReceiver.tsx': `import {useIntl} from 'react-intl';
				export function Leaf() {
					const intl = useIntl();
					return <b title={intl.formatNumber(1)}>{intl.locale}</b>;
				}`,
			'src/Exported.tsx': enclosed.replace('function Locale', 'export function Locale'),
			'src/Escaped.tsx': enclosed + '\nexport {Locale as Consumer};',
			'src/Nested.tsx': enclosed
				.replace('Provider, useIntl', 'Provider, IntlContext, useIntl')
				.replace(
					'<p lang={locale}/>',
					'<IntlContext.Consumer>{() => <b lang={locale}/>}</IntlContext.Consumer>',
				),
			'src/Raw.tsx': enclosed
				.replace('IntlProvider as Provider', 'RawIntlProvider as Provider')
				.replace('Page()', 'Page({formatter})')
				.replace('locale="fr"', 'value={formatter}'),
			'src/Spread.tsx': enclosed
				.replace('Page()', 'Page({props})')
				.replace('locale="fr"', 'locale="fr" {...props}'),
			'src/Opaque.tsx': enclosed + '\nexport function Other() { consume(useIntl()); return <b/>; }',
			'src/Rest.tsx': enclosed.replace('{ locale }', '{ locale, ...rest }'),
			'src/Computed.tsx': enclosed.replace('{ locale }', "{ ['locale']: locale }"),
			'src/Default.tsx': enclosed.replace('{ locale }', '{ locale = fallback() }'),
			'src/Method.tsx': enclosed.replace('{ locale }', '{ formatMessage: locale }'),
		};
		const root = setup({
			...sources,
			'tsconfig.json': JSON.stringify({
				compilerOptions: { jsx: 'react-jsx', module: 'esnext', moduleResolution: 'bundler' },
			}),
		});
		const { files } = await runCodemod(
			Object.keys(sources).map((file) => path.join(root, file)),
			{ root, write: false, strong: true, projectTypes: true },
		);
		for (const file of Object.keys(sources)) {
			const result = files.find((result) => result.file === file);
			const errors = [...result.notes, ...result.diagnostics].filter((d) => d.severity === 'error');
			if (file === 'src/Owned.tsx' || file === 'src/OwnedMember.tsx') {
				expect(result.strong).toBe(true);
				expect.soft(errors, file).toEqual([]);
			} else {
				expect.soft(errors, file).toContainEqual(
					expect.objectContaining({
						rule: 'bindings',
						message: expect.stringContaining('useIntl'),
					}),
				);
			}
		}
	});
	it('checks the actual selected component before forwarding a formatted attribute', async () => {
		const root = setup({
			'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@ui/*': ['./src/*'] } } }),
			'src/Field.tsx':
				'export function Field({busy, ...rest}) { return <input disabled={busy} {...rest}/>; }',
			'src/Greeting.tsx': `import {Field as Input} from '@ui/Field'; import {useIntl} from 'react-intl';
				const Heading = ({caption}) => <h1 title={caption}/>;
				export function Greeting() { const text = useIntl().formatMessage({id:'title'});
				return <div><Heading caption={text}/><Input placeholder={text}/></div>; }`,
		});
		const file = path.join(root, 'src/Greeting.tsx');
		const only = await runCodemod([file], {
			root,
			write: false,
			projectTypes: false,
			strong: true,
		});
		expect(only.files.find((f) => f.file === 'src/Greeting.tsx').notes).toContainEqual(
			expect.objectContaining({ rule: 'bindings', severity: 'error' }),
		);
		const both = await runCodemod([file, path.join(root, 'src/Field.tsx')], {
			root,
			write: false,
			projectTypes: false,
			strong: true,
		});
		const page = both.files.find((f) => f.file === 'src/Greeting.tsx');
		expect(page.rules['react-intl']).toBe(1);
		expect([...page.notes, ...page.diagnostics].filter((d) => d.severity === 'error')).toEqual([
			opaqueFormatter,
		]);
	});
	it('follows a localized prop through one selected component into its returned input', async () => {
		const pages = {
			Greeting: `import {useIntl} from 'react-intl';import {Field} from './Field';
				export function Greeting(){return <Field caption={useIntl().formatMessage({id:'name'})}/>} `,
			Field: `import {Input} from './Input';
				export function Field({caption, show}){return <label>{show && <Input text={caption}/>}</label>}`,
			Input: `export function Input({text}) {return <input aria-label={text}/>}`,
		};
		for (const [expected, change] of [
			[true, {}],
			[
				false,
				{
					Field: pages.Field.replace('import {Input}', 'import {Input as widget}').replace(
						'<Input ',
						'<widget ',
					),
				},
			],
			[
				false,
				{
					Field: pages.Field.replace(
						'show && <Input text={caption}/>',
						'(show ? <Input text={caption}/> : null) as unknown as string',
					),
				},
			],
			[false, { Field: pages.Field.replace('function Field', 'async function Field') }],
			[false, { Input: pages.Input.replace('function Input', 'function* Input') }],
			[
				false,
				{
					Greeting: pages.Greeting.replace(
						"from './Field';",
						"from './Field' with { type: 'virtual' };",
					),
				},
			],
			[
				false,
				{
					Field: pages.Field.replace(
						'<Input text={caption}/>',
						'<Other><Input text={caption}/></Other>',
					),
				},
			],
			[false, { Field: pages.Field.replace('text={caption}', 'text={caption} {...props}') }],
			[
				false,
				{
					Input:
						'export function Input({text}) {const n=<input aria-label={text}/>;inspect(n.props);return n}',
				},
			],
			[
				false,
				{
					Input:
						'export function Input({text}) {useCustomHook();return <input aria-label={text}/>}',
				},
			],
			[
				false,
				{
					Greeting: pages.Greeting.replace('return <Field', 'const n=<Field').replace(
						'/>}',
						'/>;return inspect(n)}',
					),
				},
			],
		]) {
			const files = Object.fromEntries(
				Object.entries({ ...pages, ...change }).map(([name, source]) => [
					'src/' + name + '.tsx',
					source,
				]),
			);
			const root = setup(files);
			const { files: results } = await runCodemod(
				Object.keys(files).map((f) => path.join(root, f)),
				{ root, write: false, strong: true, projectTypes: false },
			);
			const page = results.find((f) => f.file === 'src/Greeting.tsx');
			const errors = page.notes.filter((n) => n.rule === 'bindings' && n.severity === 'error');
			if (expected) {
				expect(errors).toEqual([opaqueFormatter]);
				expect(page.rules['react-intl']).toBe(1);
			} else {
				expect(errors).toContainEqual(
					expect.objectContaining({ message: expect.stringContaining('is a React hook') }),
				);
			}
		}
	});
	it('defers a forwarded attribute when the caller resolves components in a nested project', async () => {
		const root = setup({
			'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@ui/*': ['./good/*'] } } }),
			'src/tsconfig.json': JSON.stringify({
				extends: '../tsconfig.json',
				compilerOptions: { paths: { '@ui/*': ['../other/*'] } },
			}),
			'src/Greeting.tsx': `import {useIntl} from 'react-intl';import {Field} from '@ui/Field';
				export function Greeting(){return <Field caption={useIntl().formatMessage({id:'name'})}/>} `,
			'good/Field.tsx':
				"import {Input} from './Input';export function Field({caption}){return <Input text={caption}/>}",
			'good/Input.tsx': 'export function Input({text}) {return <input aria-label={text}/>}',
			'other/Field.tsx': 'export function Field({caption}) { return <div>{caption}</div> }',
		});
		const { files } = await runCodemod([root], { root, write: false, strong: true });
		expect(files.find((f) => f.file === 'src/Greeting.tsx').notes).toContainEqual(
			expect.objectContaining({ rule: 'bindings', severity: 'error' }),
		);
	});
	it('keeps the formatter diagnostic when a JavaScript sibling could supply the component at runtime', async () => {
		const root = setup({
			'src/Field.tsx': 'export function Field({caption}) { return <div title={caption}/>; }',
			'src/Field.js': 'export function Field({caption}) { return caption; }',
			'src/Greeting.tsx': `import {Field} from './Field.js'; import {useIntl} from 'react-intl';
			export function Greeting(){return <Field caption={useIntl().formatMessage({id:'x'})}/>;}`,
		});
		const result = await runCodemod(
			['src/Greeting.tsx', 'src/Field.tsx'].map((f) => path.join(root, f)),
			{ root, write: false },
		);
		expect(result.files.find((f) => f.file === 'src/Greeting.tsx').notes).toContainEqual(
			expect.objectContaining({ rule: 'bindings', severity: 'error' }),
		);
	});
	it('forwards a formatted fallback past unrelated prop reads to a native field', async () => {
		const root = setup({
			'src/Field.tsx': `export function Field({busy, ...props}) {
				if (props.disabled) return <div data-tone={props['tone']}><input {...props}/></div>;
				return <input disabled={busy} {...props}/>;
			}`,
			'src/Greeting.tsx': `import {Field} from './Field'; import {useIntl} from 'react-intl';
			export function Page() { const intl=useIntl(); return <Field placeholder={intl.formatMessage({id:'caption'}, {count: 2}) || 'Untitled'}/>; }`,
			'src/Getter.tsx': `
			import {Field} from './Field'; import {useIntl} from 'react-intl';
			Object.defineProperty(Object.prototype, 'disabled', {get(){ observe(this.placeholder); return true; }});
			export function Page() { return <Field placeholder={useIntl().formatMessage({id:'caption'})}/>; }`,
		});
		const { files } = await runCodemod(
			['src/Greeting.tsx', 'src/Getter.tsx', 'src/Field.tsx'].map((name) => path.join(root, name)),
			{ root, write: false, strong: true, projectTypes: false },
		);
		const page = files.find((f) => f.file === 'src/Greeting.tsx');
		expect(files.find((f) => f.file === 'src/Getter.tsx').notes).toContainEqual(
			expect.objectContaining({ rule: 'bindings', severity: 'error' }),
		);
		expect(page.rules['react-intl']).toBe(1);
		expect([...page.notes, ...page.diagnostics].filter((n) => n.severity === 'error')).toEqual([
			opaqueFormatter,
		]);
	});
	it('keeps the formatter diagnostic when a wrapper may observe or render its raw value', async () => {
		const wrappers = [
			'function Label({caption}) { return <div>{caption ?? "fallback"}</div>; }',
			'function Label({caption}) { inspect(caption); return <div title={caption}/>; }',
			'function Label({caption:safe,caption:live}) { return <div title={safe}>{live}</div>; }',
			'function Label({caption}) { return <div title={caption}>{caption}</div>; }',
			'function Label({caption}) { return <custom-field title={caption}/>; }',
			'function Label({caption}) { return <div is="custom-field" title={caption}/>; }',
			'function Label({caption}) { return <Other caption={caption}/>; }',
			'function Label(props) { const alias=props; return <div title={alias.caption}/>; }',
			'function Label(props) { props.caption = replace(); return <div title={props.caption}/>; }',
			'function Label({caption}) { observe(arguments[0]); return <div title={caption}/>; }',
			'function Label({caption}) { return <div title={caption}/>; } Label=other;',
			'function Label({caption}) { return <div title={caption}/>; } eval("Label=other");',
		];
		const bagWrappers = [
			`Object.defineProperty(Object.prototype, 'busy', {get(){ observe(this.title); return true; }});
			function Label(props) { if (props.busy) return null; return <input {...props}/>; }`,
			'function Label(props) { props.observe(); return <input {...props}/>; }',
			'function Label(props) { if (props.mode) observe(props); return <input {...props}/>; }',
			'function Label(props) { if (props[key]) return null; return <input {...props}/>; }',
			'function Label({...rest}) { return <div {...rest} title="overridden"/>; }',
			'function Label({...rest}) { return <div {...rest} {...unknown}/>; }',
		];
		const entries = Object.fromEntries(
			[
				...wrappers.map((wrapper) => [wrapper, 'caption']),
				...bagWrappers.map((wrapper) => [wrapper, 'title']),
			].map(([wrapper, prop], i) => [
				`src/Test${i}.tsx`,
				`import {useIntl} from 'react-intl'; ${wrapper}
			export function App(){const intl=useIntl(); return <Label ${prop}={intl.formatMessage({id:'message'}) ?? 'Untitled'}/>;}`,
			]),
		);
		for (const [i, props] of [
			'is="custom-div" title={intl.formatMessage({id:"x"})}',
			'{...unknown} title={intl.formatMessage({id:"x"})}',
			'title={intl.formatMessage(descriptor(<b/>))}',
			'title={intl.formatMessage({get id(){ inspect(<b/>); return "x"; }})}',
			'title={intl.formatMessage({id:"x"}, {bad: (<b/> as unknown as string)})}',
		].entries()) {
			entries[`src/Input${i}.tsx`] =
				`import {useIntl} from 'react-intl'; function Label({...rest}) { return <div {...rest}/>; }
			export function App() { const intl=useIntl(); return <Label ${props}/>; }`;
		}
		const root = setup(entries);
		const result = await runCodemod(
			Object.keys(entries).map((name) => path.join(root, name)),
			{ root, write: false, projectTypes: false },
		);
		for (const file of Object.keys(entries)) {
			const f = result.files.find((row) => row.file === file);
			expect(f.notes, f.file).toContainEqual(
				expect.objectContaining({ rule: 'bindings', severity: 'error' }),
			);
		}
	});
	it('previews and writes a single shared, compilable helper across separate migrations', async () => {
		const root = setup({
			'src/other/Provider.tsx': `import {IntlProvider} from 'react-intl';
export function Locale() { return <IntlProvider locale="en"><b>test</b></IntlProvider> }`,
		});
		const file = path.join(root, 'src/Greeting.tsx');
		const helper = path.join(root, 'src/octane-react-intl.tsrx');
		const preview = await runCodemod([file], {
			root,
			write: false,
			strong: true,
			projectTypes: false,
		});
		const result = preview.files.find((f) => f.file === 'src/Greeting.tsx');
		expect(result.strong).toBe(true);
		expect([...result.notes, ...result.diagnostics].filter((d) => d.severity === 'error')).toEqual([
			opaqueFormatter,
			opaqueFormatter,
		]);
		expect(result.code).toContain(
			"useIntl as useLocale, FormattedMessage } from './octane-react-intl.tsrx'",
		);
		expect(result.code).toContain("type IntlShape, defineMessages } from 'react-intl'");
		expect(preview.files.filter((f) => f.rules['react-intl-adapter'])).toHaveLength(1);
		expect(fs.existsSync(helper)).toBe(false);
		await runCodemod([file], { root, strong: true, projectTypes: false });
		const source = fs.readFileSync(helper, 'utf8');
		const next = await runCodemod([path.join(root, 'src/other/Provider.tsx')], {
			root,
			strong: true,
		});
		expect(next.files.some((f) => f.code.includes("'../octane-react-intl.tsrx'"))).toBe(true);
		expect(next.files.some((f) => f.rules['react-intl-adapter'])).toBe(false);
		expect(fs.readFileSync(helper, 'utf8')).toBe(source);
	});
	it('resolves React wrappers before planning component-owned Intl hooks', async () => {
		const root = setup({
			'src/Greeting.tsx': `import { useIntl } from 'react-intl';
import React, { memo as cached } from 'react';
export const Greeting = cached(() => { const intl = useIntl(); return <p title={intl.formatNumber(1)} />; });
export const Field = React.forwardRef((props, ref) => { const intl = useIntl(); return <input ref={ref} title={intl.formatNumber(1)} />; });`,
			'src/Other.tsx': `import {useIntl} from 'react-intl';
function memo(fn) { return fn; }
export const Other = memo(() => { const intl = useIntl(); return <p title={intl.formatNumber(1)} />; });`,
		});
		const { files } = await runCodemod([root], { root, write: false, strong: true });
		const wrapped = files.find((f) => f.file === 'src/Greeting.tsx');
		expect(wrapped.code).toContain("from './octane-react-intl.tsrx'");
		expect(
			[...wrapped.notes, ...wrapped.diagnostics].filter((n) => n.severity === 'error'),
		).toEqual([]);
		const other = files.find((f) => f.file === 'src/Other.tsx');
		expect(other.notes.some((n) => n.severity === 'error' && n.message.includes('useIntl'))).toBe(
			true,
		);
	});
	it('keeps a message inside an authored React island and flags JSX disguised as scalar substitutions', async () => {
		const root = setup({
			'src/Island.tsx': `import {ReactCompat as Island} from 'octane/react';
import {FormattedMessage} from 'react-intl';
export function Message({count}: {count: number}) { return <Island><FormattedMessage id="count" values={{count}} /></Island>; }`,
			'src/Unsafe.tsx': `import {FormattedMessage} from 'react-intl';
export function Unsafe() { const value = (<b/> as unknown as string)!; return <FormattedMessage id="value" values={{value}} />; }`,
			'src/Custom.tsx': `import {useIntl} from 'react-intl';
export function Custom() { const intl = useIntl(); return <Widget placeholder={intl.formatMessage({id:'x'})} />; }`,
		});
		const names = ['Island', 'Unsafe', 'Custom'].map((name) =>
			path.join(root, 'src', name + '.tsx'),
		);
		const { files } = await runCodemod(names, { root, write: false, projectTypes: false });
		const island = files.find((f) => f.file === 'src/Island.tsx');
		expect(island.code).toMatch(/import {\s*FormattedMessage\s*} from 'react-intl'/);
		expect(island.notes.filter((n) => n.severity === 'error')).toEqual([]);
		for (const name of ['Unsafe', 'Custom'])
			expect(
				files
					.find((f) => f.file === 'src/' + name + '.tsx')
					.notes.some((n) => n.severity === 'error'),
			).toBe(true);
	});
	it('retains errors for an escaping formatter and bridges only a genuine React Intl display', async () => {
		const root = setup({
			'src/Greeting.tsx': `import { useIntl, FormattedMessage as Message } from 'react-intl';
export function Greeting({ data }) { const intl = useIntl(); consume(intl); return <Message id="label" values={data} />; }`,
		});
		const result = (await runCodemod([path.join(root, 'src/Greeting.tsx')], { root, write: false }))
			.files[0];
		expect(result.notes.some((n) => n.severity === 'error' && n.message.includes('useIntl'))).toBe(
			true,
		);
		expect(result.code).toContain('contexts={intlContexts}');
		expect(result.code).toContain('<Message id="label"');
	});
	it('previews other candidates but reports an occupied helper path before writing any changes', async () => {
		const files = {
			'src/octane-react-intl.tsrx': 'export const custom = true;',
			'src/Other.tsx': 'export const Other = () => <p />;',
			'index.html': '<script type="module" src="/src/Other.tsx"></script>',
		};
		const root = setup(files);
		const preview = await runCodemod([root], { root, write: false });
		expect(preview.files.find((f) => f.file === 'src/Greeting.tsx').notes).toContainEqual(
			expect.objectContaining({
				rule: 'react-intl',
				severity: 'error',
				message: expect.stringContaining('already in use'),
			}),
		);
		expect(preview.files).toContainEqual(
			expect.objectContaining({ file: 'src/Other.tsx', output: 'src/Other.tsrx', changed: true }),
		);
		expect(preview.html).toContain('index.html');

		const write = spawnSync(
			process.execPath,
			[path.join(REPO, 'packages/codemod/dist/bin.js'), root],
			{ encoding: 'utf8' },
		);
		expect(write.status).toBe(1);
		expect(write.stdout).toContain('No changes were written.');
		expect(write.stdout).toContain('0 module(s) migrated, 0 renamed');
		expect(write.stdout).not.toContain('Updated the entry script');
		expect(write.stdout).not.toContain('Added');
		for (const [file, text] of Object.entries({ ...files, 'src/Greeting.tsx': localeCode }))
			expect(fs.readFileSync(path.join(root, file), 'utf8')).toBe(text);
		expect(fs.existsSync(path.join(root, 'src/Greeting.tsrx'))).toBe(false);
		expect(fs.existsSync(path.join(root, 'src/Other.tsrx'))).toBe(false);
	});
	it('reports a planned helper collision through a symlinked source directory', async () => {
		const authored = 'export const Custom = () => <p />;';
		const root = setup({ 'src/octane-react-intl.tsx': authored });
		fs.symlinkSync('src', path.join(root, 'linked'), 'dir');
		const paths = ['src/Greeting.tsx', 'linked/octane-react-intl.tsx'].map((file) =>
			path.join(root, file),
		);
		const { files } = await runCodemod(paths, { root });
		expect(files).toEqual([
			expect.objectContaining({
				file: 'src/Greeting.tsx',
				changed: false,
				notes: [
					expect.objectContaining({
						severity: 'error',
						message: expect.stringContaining('src/octane-react-intl.tsrx is already in use'),
					}),
				],
			}),
		]);
		expect(fs.readFileSync(paths[0], 'utf8')).toBe(localeCode);
		expect(fs.readFileSync(paths[1], 'utf8')).toBe(authored);
		expect(fs.existsSync(path.join(root, 'src/octane-react-intl.tsrx'))).toBe(false);
	});
	it('ignores an occupied helper path when only React Intl utilities are used', async () => {
		const utility =
			'import {defineMessages} from "react-intl"; export const labels = defineMessages({label:{id:"label"}});';
		const helper = 'export const custom = true;';
		const root = setup({
			'src/Greeting.tsx': utility,
			'src/octane-react-intl.tsrx': helper,
			'src/Other.tsx': 'export const Other = () => <p />;',
		});
		const result = await runCodemod([root], { root });
		expect(
			result.files.flatMap((file) => file.notes).filter((note) => note.severity === 'error'),
		).toEqual([]);
		expect(fs.existsSync(path.join(root, 'src/Other.tsrx'))).toBe(true);
		expect(fs.readFileSync(path.join(root, 'src/Greeting.tsrx'), 'utf8')).toMatch(
			/import\s*{\s*defineMessages\s*}\s*from\s*['"]react-intl['"]/,
		);
		expect(fs.readFileSync(path.join(root, 'src/octane-react-intl.tsrx'), 'utf8')).toBe(helper);
	});
	it('keeps rich formatter results and opaque provider children on React for review', async () => {
		const root = setup({
			'src/Greeting.tsx': `import { useIntl as read, IntlProvider } from 'react-intl';
import { Other } from './Other';
export function Panel() { const message = read().formatMessage({id:'rich'}); return <p>{message}</p>; }
export function Owner() { return <IntlProvider locale="en"><Other /></IntlProvider>; }`,
		});
		const result = await runCodemod([path.join(root, 'src/Greeting.tsx')], {
			root,
			write: false,
			strong: true,
		});
		const errors = result.files[0].notes
			.filter((n) => n.severity === 'error')
			.map((n) => n.message);
		expect(errors.some((message) => message.includes('read` is a React hook'))).toBe(true);
		expect(errors.some((message) => message.includes('<IntlProvider>'))).toBe(true);
		expect(result.files.some((f) => f.rules['react-intl-adapter'])).toBe(false);
	});

	it.each([
		['react-intl', './node_modules/react-intl', true],
		['react-*', './src/substitute.ts', false],
	])(
		'checks the resolved package behind the %s path mapping',
		async (pattern, replacement, generated) => {
			const root = setup({
				'tsconfig.json': JSON.stringify({
					compilerOptions: {
						moduleResolution: 'bundler',
						module: 'esnext',
						paths: { [pattern]: [replacement] },
					},
				}),
				'src/substitute.ts': 'export const useIntl = () => ({locale: "other"});',
			});
			const result = await runCodemod([path.join(root, 'src/Greeting.tsx')], {
				root,
				write: false,
				strong: true,
			});
			expect(result.files.some((file) => file.rules['react-intl-adapter'])).toBe(generated);
		},
	);
});
