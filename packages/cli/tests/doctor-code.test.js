import { mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CHECKS } from '../src/commands/doctor/registry.js';
import { SOURCE_FILE_LIMIT } from '../src/kernel/project.js';
import { createFixture, installed, runCli } from './helpers/fixture.js';

// Transform the real compiler graph during suite collection, as analyze's tests do.
import 'octane/compiler';

// Each doctor run compiles the project and builds a TypeScript program.
vi.setConfig({ testTimeout: 30_000 });

// Doctor compiles with the project's own octane, so these projects link the
// workspace's real one instead of stubbing a compiler.
const WORKSPACE = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const OCTANE = path.join(WORKSPACE, 'packages/octane');
const CLI_DOCS = path.join(WORKSPACE, 'website/src/content/docs/cli.mdx');

/** @type {{ cleanup: () => void }[]} */
const fixtures = [];

afterEach(() => {
	while (fixtures.length > 0) fixtures.pop()?.cleanup();
});

const TSCONFIG = {
	compilerOptions: {
		target: 'ESNext',
		module: 'ESNext',
		moduleResolution: 'bundler',
		jsx: 'react-jsx',
		jsxImportSource: 'octane',
		strict: true,
		noEmit: true,
		skipLibCheck: true,
		types: [],
		plugins: [{ name: '@tsrx/typescript-plugin' }],
	},
	include: ['src/**/*'],
};

/** A project whose setup checks pass, so a run's exit code answers for the code alone. */
const SETUP = {
	'package.json': {
		name: 'app',
		type: 'module',
		scripts: { typecheck: 'tsrx-tsc --noEmit -p tsconfig.json' },
		dependencies: { octane: '*' },
	},
	'tsconfig.json': TSCONFIG,
	'vite.config.ts':
		"import { octane } from 'octane/compiler/vite';\n" +
		"export default { plugins: [octane()], build: { target: 'esnext' } };\n",
	'pnpm-lock.yaml': 'lockfileVersion: 9\n',
	...installed('vite', '8.1.5'),
	...installed('@tsrx/typescript-plugin', '0.3.112'),
};

/**
 * @param {Record<string, string | object>} files
 * @param {{ link?: boolean }} [options] `link: false` leaves `octane` for the caller
 */
function app(files, { link = true } = {}) {
	const created = createFixture({ ...SETUP, ...files });
	fixtures.push(created);
	if (link) {
		mkdirSync(path.join(created.root, 'node_modules'), { recursive: true });
		symlinkSync(OCTANE, path.join(created.root, 'node_modules/octane'), 'dir');
	}
	return created;
}

/**
 * @param {string} root
 * @param {string[]} [extra]
 */
const doctor = (root, extra = []) => runCli(['doctor', '--cwd', root, ...extra, '--json']);

/**
 * @param {any} report
 * @param {string} code
 * @returns {any[]}
 */
const codeFindings = (report, code) =>
	report.findings.filter((/** @type {any} */ f) => f.code === code);

const STRONG_MODULE = '"use strong";\nexport function Plain() @{ <div /> }\n';
const ON_CHANGE =
	'export function Bad() @{\n\t<input type="text" value={\'a\' as string} onChange={() => {}} />\n}\n';
const INDEX_KEY =
	'export function Rows({ items }: { items: string[] }) @{\n' +
	'\t<ul>\n' +
	'\t\t@for (const item of items; index i; key i) {\n' +
	'\t\t\t<li>{item as string}</li>\n' +
	'\t\t}\n' +
	'\t</ul>\n' +
	'}\n';
const FEED =
	'"use strong";\n' +
	"import { useEffect, useState } from 'octane';\n" +
	'export function Feed() @{\n' +
	'\tconst [data, setData] = useState(null);\n' +
	"\tuseEffect(() => { fetch('/api').then((r) => r.json()).then(setData); }, []);\n" +
	'\t<div>{String(data) as string}</div>\n' +
	'}\n';
const COMPAT =
	"import { unstable_batchedUpdates } from 'octane';\nexport const run = unstable_batchedUpdates;\n";
const CART =
	'"use strong";\n' +
	"import { useRef } from 'octane';\n" +
	'class Store { add() {} }\n' +
	'export function Cart() @{\n' +
	'\tconst store = useRef<Store | null>(null);\n' +
	'\tif (store.current === null) store.current = new Store();\n' +
	'\t<button>{String(store.current !== null) as string}</button>\n' +
	'}\n';

describe('octane doctor code findings', () => {
	it('reports Strong checks as advisory findings in modules that have not opted in', async () => {
		const { root } = app({
			'src/Rows.tsrx': INDEX_KEY,
			// A `.tsx` module Octane builds is covered too, and advisory in the same way.
			'src/List.tsx': '/** @jsxImportSource octane */\nexport function List() { return <ul />; }\n',
		});

		const result = await doctor(root);
		const report = result.json();

		const key = codeFindings(report, 'OCTANE_STRONG_INDEX_KEY');
		expect(key).toEqual([
			expect.objectContaining({
				source: 'strong-advisory',
				severity: 'advisory',
				file: 'src/Rows.tsrx',
				line: 3,
				category: 'Bugs',
				docs: expect.stringContaining('octane-strong-index-key'),
			}),
		]);
		expect(key[0].fix).toEqual(expect.any(String));
		expect(codeFindings(report, 'OCTANE_STRONG_TSX_MODULE')).toEqual([
			expect.objectContaining({ severity: 'advisory', file: 'src/List.tsx' }),
		]);
		// Advisory findings never fail the run.
		expect(report.ok).toBe(true);
		expect(result.exitCode).toBe(0);
	});

	it('keeps the compiler severity for a module that opted into Strong, and fails the run on an error', async () => {
		const { root } = app({ 'src/Feed.tsrx': FEED });

		const result = await doctor(root);

		expect(codeFindings(result.json(), 'OCTANE_STRONG_EFFECT_DATA_FETCH')).toEqual([
			expect.objectContaining({ source: 'compiler', severity: 'error', file: 'src/Feed.tsrx' }),
		]);
		expect(result.json().ok).toBe(false);
		expect(result.exitCode).toBe(3);
	});

	it('does not report opt-in-only Strong codes outside Strong modules', async () => {
		const loose = await doctor(app({ 'src/Host.tsrx': COMPAT }).root);
		const strong = await doctor(app({ 'src/Host.tsrx': `"use strong";\n${COMPAT}` }).root);

		expect(codeFindings(loose.json(), 'OCTANE_STRONG_COMPAT_IMPORT')).toEqual([]);
		// The same import is reported where the module opted in, so the absence is the rule at work.
		expect(codeFindings(strong.json(), 'OCTANE_STRONG_COMPAT_IMPORT')).toHaveLength(1);
	});

	it('reports native text onChange in a module that has not opted in as a warning', async () => {
		const { root } = app({ 'src/Bad.tsrx': ON_CHANGE });

		const report = (await doctor(root)).json();

		expect(codeFindings(report, 'OCTANE_NATIVE_TEXT_ONCHANGE')).toEqual([
			expect.objectContaining({ source: 'compiler', severity: 'warning', file: 'src/Bad.tsrx' }),
		]);
		expect(report.findings.filter((/** @type {any} */ f) => f.severity === 'advisory')).toEqual([]);
	});

	it('names the octane version and rule source in JSON and text', async () => {
		const { root } = app({ 'src/Plain.tsrx': STRONG_MODULE });
		const version = JSON.parse(readFileSync(path.join(OCTANE, 'package.json'), 'utf8')).version;

		const report = (await doctor(root)).json();
		const text = (await runCli(['doctor', '--cwd', root])).stdout;

		expect(report.rulesSource).toBe('package');
		expect(report.octaneVersion).toBe(version);
		expect(report.schemaVersion).toBe(1);
		expect(text).toContain(`octane ${version}`);
		expect(text).toContain('package');
	});

	it('runs the build pass only against an octane that predates the rule metadata', async () => {
		const { root } = app(
			{
				'src/Bad.tsrx': ON_CHANGE,
				'src/Rows.tsrx': INDEX_KEY,
				'node_modules/octane/package.json': {
					name: 'octane',
					version: '0.1.5',
					type: 'module',
					exports: { './compiler': './compiler.js' },
				},
				// A compiler that predates `collectDiagnostics`: `compile` alone.
				'node_modules/octane/compiler.js':
					'export function compile(source) {\n' +
					"\tconst at = source.indexOf('onChange');\n" +
					'\treturn { diagnostics: at < 0 ? [] : [{ code: "OCTANE_NATIVE_TEXT_ONCHANGE", severity: "warning", message: "[OCTANE_NATIVE_TEXT_ONCHANGE] use onInput", start: { line: 2, column: at } }] };\n' +
					'}\n',
			},
			{ link: false },
		);

		const result = await doctor(root);
		const report = result.json();

		expect(report.rulesSource).toBe('legacy');
		expect(report.octaneVersion).toBe('0.1.5');
		expect(report.findings.map((/** @type {any} */ f) => f.code)).toEqual(
			expect.arrayContaining(['OCTANE_NATIVE_TEXT_ONCHANGE']),
		);
		expect(
			report.findings.filter((/** @type {any} */ f) =>
				['strong-advisory', 'deprecation'].includes(f.source),
			),
		).toEqual([]);
		// The snapshot supplies the docs link for a code it knows.
		expect(codeFindings(report, 'OCTANE_NATIVE_TEXT_ONCHANGE')[0].docs).toContain(
			'octane-native-text-onchange',
		);
		expect(report.skipped.map((/** @type {any} */ s) => s.name)).toEqual(
			expect.arrayContaining(['strong-preview', 'deprecations']),
		);
		expect((await runCli(['doctor', '--cwd', root])).stdout).toContain('legacy');
		expect(result.exitCode).toBe(0);
	});

	it('reports every finding analyze reports, with the same position and severity', async () => {
		const { root } = app({
			'src/Bad.tsrx': ON_CHANGE,
			'src/Broken.tsrx': 'export function Broken() @{ <div> }\n',
			'src/Feed.tsrx': FEED,
			'src/Cart.tsrx': CART,
		});

		const analyzed = (await runCli(['analyze', '--cwd', root, '--json'])).json();
		const report = (await doctor(root)).json();

		expect(analyzed.findings.length).toBeGreaterThan(3);
		for (const expected of analyzed.findings) {
			expect(report.findings).toContainEqual(
				expect.objectContaining({
					code: expected.code,
					file: expected.file,
					line: expected.line,
					column: expected.column,
					severity: expected.severity === 'hint' ? 'info' : expected.severity,
				}),
			);
		}
	});

	it('reports a module that dropped Strong mode against the baseline as an error', async () => {
		const { root } = app({
			// The project's own config module is an exception it already records.
			'octane-strong-baseline.json': { version: 1, exceptions: ['vite.config.ts'] },
			'src/Dropped.tsrx': 'export function Dropped() @{ <div /> }\n',
			'src/Kept.tsrx': STRONG_MODULE,
		});

		const result = await doctor(root);

		expect(codeFindings(result.json(), 'OCTANE_STRONG_COVERAGE_REGRESSION')).toEqual([
			expect.objectContaining({ severity: 'error', file: 'src/Dropped.tsrx' }),
		]);
		expect(result.exitCode).toBe(3);
	});

	it('lists Strong coverage as skipped when a baselined project reaches the source-file limit', async () => {
		// The baseline project above, filled to exactly the limit (vite.config.ts,
		// Dropped.tsrx, and declaration files, which count as sources but are never
		// compiled or scanned). Exactly the limit keeps Dropped.tsrx in the scan.
		const declarations = Object.fromEntries(
			Array.from({ length: SOURCE_FILE_LIMIT - 2 }, (_, index) => [`types/t${index}.d.ts`, '']),
		);
		const { root } = app({
			'octane-strong-baseline.json': { version: 1, exceptions: ['vite.config.ts'] },
			'src/Dropped.tsrx': 'export function Dropped() @{ <div /> }\n',
			...declarations,
		});

		const report = (await doctor(root)).json();

		expect(report.skipped).toContainEqual({
			name: 'strong-coverage',
			reason: `The project has more than ${SOURCE_FILE_LIMIT} source files, so Strong coverage cannot be measured completely.`,
		});
		expect(codeFindings(report, 'OCTANE_STRONG_COVERAGE_REGRESSION')).toEqual([]);
	});

	it('reports a dependency that compiler.strongDependencies.require rejects as an error', async () => {
		const { root } = app({
			'octane.config.ts':
				'export default { compiler: { strong: true, strongDependencies: { require: true, allow: [] } } };\n',
			'src/App.tsrx': "import { Card } from '@kit/cards';\nexport function App() @{ <Card /> }\n",
			'node_modules/@kit/cards/package.json': {
				name: '@kit/cards',
				peerDependencies: { octane: '*' },
				exports: './src/Card.tsrx',
			},
			'node_modules/@kit/cards/src/Card.tsrx': 'export function Card() @{ <b /> }\n',
		});
		// Doctor evaluates octane.config.ts with the project's own @octanejs/app-core.
		mkdirSync(path.join(root, 'node_modules/@octanejs'), { recursive: true });
		symlinkSync(
			path.join(WORKSPACE, 'packages/app-core'),
			path.join(root, 'node_modules/@octanejs/app-core'),
			'dir',
		);

		const result = await doctor(root);

		expect(codeFindings(result.json(), 'OCTANE_STRONG_DEPENDENCY')).toEqual([
			expect.objectContaining({
				severity: 'error',
				file: 'src/App.tsrx',
				line: 1,
				column: 22,
				message: expect.stringContaining('@kit/cards (src/Card.tsrx)'),
			}),
		]);
		expect(result.exitCode).toBe(3);
	});

	it('reports octane/data contract errors once the app imports the manifest', async () => {
		const FIXTURE = path.join(OCTANE, 'tests/compiler/_fixtures/data-program/src');
		const { root } = app(
			Object.fromEntries(
				['books.data.ts', 'extra.data.ts', 'page.ts', 'schema.ts', 'server.ts', 'entry.ts'].map(
					(name) => [`src/${name}`, readFileSync(path.join(FIXTURE, name), 'utf8')],
				),
			),
		);

		const result = await doctor(root);

		expect(codeFindings(result.json(), 'OCTANE_DATA_CONTRACT_UNHANDLED')).not.toEqual([]);
		expect(result.exitCode).toBe(3);
	});

	it('keeps pass 1 findings when the preview pass cannot compile a module, adds no error, and lists it as partial', async () => {
		// The Strong compile of this module fails outright; the build compile reports its warning.
		const { root } = app(
			{
				'src/Bad.tsrx': ON_CHANGE,
				'node_modules/octane/package.json': {
					name: 'octane',
					version: '0.2.0',
					type: 'module',
					exports: {
						'./compiler': './compiler.js',
						'./compiler/diagnostics': './diagnostics.js',
						'./compiler/typescript': './typescript.js',
					},
				},
				'node_modules/octane/compiler.js':
					'export function compile() { return { diagnostics: [] }; }\n' +
					'export function collectDiagnostics(source, file, options) {\n' +
					"\tif (options.strong) return { diagnostics: [], error: new Error('strong compile failed') };\n" +
					'\treturn { error: null, diagnostics: [{ code: "OCTANE_NATIVE_TEXT_ONCHANGE", severity: "warning", message: "use onInput", start: { line: 2, column: 0 } }] };\n' +
					'}\n',
				'node_modules/octane/diagnostics.js':
					'export const strongDiagnostics = [{ code: "OCTANE_STRONG_INDEX_KEY", severity: "error", category: "Bugs", doctor: "advisory", replacement: "", url: "u" }];\n' +
					'export const compilerDiagnostics = [];\n',
				'node_modules/octane/typescript.js':
					"export function findDeprecatedUses() { return { status: 'ok', findings: [] }; }\n",
			},
			{ link: false },
		);

		const result = await doctor(root);
		const report = result.json();

		expect(codeFindings(report, 'OCTANE_NATIVE_TEXT_ONCHANGE')).toHaveLength(1);
		expect(report.findings.filter((/** @type {any} */ f) => f.severity === 'error')).toEqual([]);
		expect(report.partial).toEqual(['src/Bad.tsrx']);
		expect(result.exitCode).toBe(0);
	});

	it('lists a module that does not parse as partial and keeps checking the others', async () => {
		const { root } = app({
			'src/Broken.tsrx': 'export function Broken() @{ <div> }\n',
			'src/Bad.tsrx': ON_CHANGE,
		});

		const report = (await doctor(root)).json();

		expect(codeFindings(report, 'OCTANE_PARSE_ERROR')).toHaveLength(1);
		expect(codeFindings(report, 'OCTANE_NATIVE_TEXT_ONCHANGE')).toHaveLength(1);
		expect(report.partial).toEqual(['src/Broken.tsrx']);
	});

	it('names `octane analyze --fix` on the file of a finding that carries a compiler edit', async () => {
		const { root } = app({ 'src/Cart.tsrx': CART });

		const report = (await doctor(root)).json();

		const [finding] = codeFindings(report, 'OCTANE_STRONG_RENDER_REF_READ');
		expect(finding.fix).toContain('`octane analyze --fix src/Cart.tsrx`');
		const other = codeFindings(report, 'OCTANE_STRONG_RENDER_REF_WRITE')[0];
		expect(other.fix).not.toContain('octane analyze --fix');
	});

	it('names the preview fix command on an advisory finding that carries a compiler edit', async () => {
		// Without --strong-preview, analyze --fix leaves a non-Strong module untouched.
		const { root } = app({ 'src/Cart.tsrx': CART.replace('"use strong";\n', '') });

		const report = (await doctor(root)).json();

		const [finding] = codeFindings(report, 'OCTANE_STRONG_RENDER_REF_READ');
		expect(finding.severity).toBe('advisory');
		expect(finding.fix).toContain('`octane analyze --strong-preview --fix src/Cart.tsrx`');
	});
});

describe('octane doctor deprecation findings', () => {
	const BINDING = {
		'node_modules/@octanejs/fixture/package.json': {
			name: '@octanejs/fixture',
			version: '1.0.0',
			type: 'module',
			exports: { '.': './index.d.ts' },
			types: './index.d.ts',
		},
		'node_modules/@octanejs/fixture/index.d.ts':
			'/** @deprecated Use next() instead. */\nexport declare function legacy(): number;\nexport declare function next(): number;\n',
	};
	const USES_LEGACY =
		"import { legacy } from '@octanejs/fixture';\nexport const value = legacy();\n";

	it('reports a deprecated API with its replacement as a warning that never fails the run', async () => {
		const { root } = app({ ...BINDING, 'src/value.ts': USES_LEGACY });

		const result = await doctor(root);
		const report = result.json();

		expect(codeFindings(report, 'OCTANE_DEPRECATED_API')).toEqual([
			expect.objectContaining({
				source: 'deprecation',
				severity: 'warning',
				category: 'Maintainability',
				file: 'src/value.ts',
				line: 2,
				// 1-based, like every other finding's column.
				column: 22,
				fix: expect.stringContaining('Use next() instead.'),
				docs: expect.stringContaining('octane-deprecated-api'),
			}),
		]);
		expect(result.exitCode).toBe(0);
	});

	it('reports a deprecated API used in a .js module', async () => {
		const { root } = app({ ...BINDING, 'src/value.js': USES_LEGACY });

		const report = (await doctor(root)).json();

		expect(codeFindings(report, 'OCTANE_DEPRECATED_API')).toEqual([
			expect.objectContaining({ file: 'src/value.js', line: 2, column: 22 }),
		]);
	});

	it('lists the scan as skipped when the project has no tsconfig, without failing', async () => {
		const { root } = app({ ...BINDING, 'src/value.ts': USES_LEGACY });
		rmSync(path.join(root, 'tsconfig.json'));

		const report = (await doctor(root)).json();

		expect(report.skipped).toEqual([
			expect.objectContaining({ name: 'deprecations', reason: expect.any(String) }),
		]);
		expect(codeFindings(report, 'OCTANE_DEPRECATED_API')).toEqual([]);
	});

	it('lists the scan as skipped when TypeScript cannot be loaded, and exits 0', async () => {
		// Real octane resolves its own TypeScript peer, so a package that reports the
		// scan's `typescript-missing` answer stands in for a project without one.
		const { root } = app(
			{
				'src/Plain.tsrx': STRONG_MODULE,
				'node_modules/octane/package.json': {
					name: 'octane',
					version: '0.1.99',
					type: 'module',
					exports: {
						'./compiler': './compiler.js',
						'./compiler/diagnostics': './diagnostics.js',
						'./compiler/typescript': './typescript.js',
					},
				},
				'node_modules/octane/compiler.js':
					'export function compile() { return { diagnostics: [] }; }\n',
				'node_modules/octane/diagnostics.js':
					'export const strongDiagnostics = [];\nexport const compilerDiagnostics = [];\n',
				'node_modules/octane/typescript.js':
					"export function findDeprecatedUses() { return { status: 'typescript-missing', findings: [] }; }\n",
			},
			{ link: false },
		);

		const result = await doctor(root);
		const report = result.json();

		expect(report.rulesSource).toBe('package');
		expect(report.skipped).toEqual([{ name: 'deprecations', reason: 'typescript-missing' }]);
		expect(result.exitCode).toBe(0);
	});
});

describe('octane doctor output', () => {
	it('produces byte-identical JSON for the same tree, with ids that survive a line shift', async () => {
		const files = { 'src/Bad.tsrx': ON_CHANGE, 'src/Rows.tsrx': INDEX_KEY };
		const { root, write } = app(files);

		const first = await doctor(root);
		const second = await doctor(root);
		expect(second.stdout).toBe(first.stdout);

		write('src/Rows.tsrx', `// a new first line\n${INDEX_KEY}`);
		const shifted = (await doctor(root)).json();
		const before = codeFindings(first.json(), 'OCTANE_STRONG_INDEX_KEY')[0];
		const after = codeFindings(shifted, 'OCTANE_STRONG_INDEX_KEY')[0];
		expect(after.line).toBe(before.line + 1);
		expect(after.id).toBe(before.id);
		expect(after.id).not.toBe(codeFindings(shifted, 'OCTANE_NATIVE_TEXT_ONCHANGE')[0].id);
	});

	it('sorts findings by severity, file, line, column, then code', async () => {
		const { root } = app({
			'src/Bad.tsrx': ON_CHANGE,
			'src/Rows.tsrx': INDEX_KEY,
			'src/Feed.tsrx': FEED,
		});

		const { findings } = (await doctor(root)).json();

		const rank = { error: 0, warning: 1, advisory: 2, info: 3 };
		const keys = findings.map((/** @type {any} */ f) => [
			rank[/** @type {keyof typeof rank} */ (f.severity)],
			f.file ?? '',
			f.line ?? 0,
			f.column ?? 0,
			f.code,
		]);
		expect(keys).toEqual(
			[...keys].sort((a, b) => {
				for (let i = 0; i < a.length; i++) {
					if (a[i] < b[i]) return -1;
					if (a[i] > b[i]) return 1;
				}
				return 0;
			}),
		);
	});

	it('shows 30 findings in text and points to --json for the rest', async () => {
		/** @type {Record<string, string>} */
		const files = {};
		for (let i = 0; i < 40; i++) files[`src/Bad${String(i).padStart(2, '0')}.tsrx`] = ON_CHANGE;
		const { root } = app(files);

		const text = (await runCli(['doctor', '--cwd', root])).stdout;

		expect(text.match(/OCTANE_NATIVE_TEXT_ONCHANGE/g)).toHaveLength(30);
		expect(text).toMatch(/30 of 40/);
		expect(text).toContain('--json');
		expect((await doctor(root)).json().findings).toHaveLength(40);
	});

	it('copies failed setup checks into findings with a score category and a docs link', async () => {
		const { root } = app({
			'package.json': { name: 'app', scripts: { typecheck: 'tsc --noEmit' }, dependencies: {} },
			'src/Plain.tsrx': STRONG_MODULE,
		});

		const report = (await doctor(root)).json();
		const setup = report.findings.filter((/** @type {any} */ f) => f.source === 'setup');

		expect(setup.map((/** @type {any} */ f) => f.code)).toContain('ts.typecheck-script');
		for (const finding of setup) {
			const check = report.checks.find((/** @type {any} */ c) => c.id === finding.code);
			expect(check.status === 'fail' || check.status === 'warn').toBe(true);
			expect(finding.category).toMatch(
				/^(Security|Bugs|Performance|Accessibility|Maintainability)$/,
			);
			expect(finding.docs).toContain('octanejs.dev/docs/cli#');
		}
	});
});

describe('octane doctor setup checks', () => {
	it('gives every check a score category and a docs slug whose anchor exists in cli.mdx', () => {
		const docs = readFileSync(CLI_DOCS, 'utf8');
		for (const check of CHECKS) {
			expect(['Security', 'Bugs', 'Performance', 'Accessibility', 'Maintainability']).toContain(
				check.scoreCategory,
			);
			expect(check.docs, check.id).toEqual(expect.any(String));
			expect(docs, check.id).toContain(`id="${check.docs}"`);
		}
		expect(docs).toContain(`runs ${CHECKS.length} checks`);
	});

	it('skips code analysis under --only and --category', async () => {
		const { root } = app({ 'src/Feed.tsrx': FEED });

		const only = await doctor(root, ['--only', 'ts.jsx-import-source']);
		const category = await doctor(root, ['--category', 'typescript']);

		for (const result of [only, category]) {
			const report = result.json();
			expect(report.findings.filter((/** @type {any} */ f) => f.source !== 'setup')).toEqual([]);
			expect(report.skipped).toEqual([{ name: 'code', reason: 'setup checks only' }]);
			expect(result.exitCode).toBe(0);
		}
		expect(only.json().checks).toHaveLength(1);
	});
});
