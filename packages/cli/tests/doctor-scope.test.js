import { execFileSync } from 'node:child_process';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFixture, installed, runCli } from './helpers/fixture.js';

// Transform the real compiler graph during suite collection, as analyze's tests do.
import 'octane/compiler';

// Each doctor run compiles the project and builds a TypeScript program.
vi.setConfig({ testTimeout: 30_000 });

const WORKSPACE = path.resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const OCTANE = path.join(WORKSPACE, 'packages/octane');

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
	'.gitignore': 'node_modules\n',
	...installed('vite', '8.1.5'),
	...installed('@tsrx/typescript-plugin', '0.3.112'),
};

/**
 * @param {string} cwd
 * @param {...string} args
 */
const git = (cwd, ...args) =>
	execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** @param {string} root */
function commitAll(root, message = 'base') {
	git(root, 'add', '-A');
	git(root, '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', message);
}

/**
 * A project in a real git repository with `files` committed.
 *
 * @param {Record<string, string | object>} files
 * @param {{ git?: boolean, below?: string }} [options] `below` puts the project in that
 *   subdirectory of the repository; `git: false` leaves it outside any repository
 */
function repo(files, { git: init = true, below = '' } = {}) {
	const created = createFixture({});
	fixtures.push(created);
	const root = path.join(created.root, below);
	for (const [file, body] of Object.entries({ ...SETUP, ...files })) {
		created.write(path.join(below, file), body);
	}
	mkdirSync(path.join(root, 'node_modules'), { recursive: true });
	symlinkSync(OCTANE, path.join(root, 'node_modules/octane'), 'dir');
	if (init) {
		git(created.root, 'init', '-q', '-b', 'main');
		git(created.root, 'config', 'user.name', 'Test');
		git(created.root, 'config', 'user.email', 'test@example.com');
		commitAll(created.root);
	}
	return {
		gitRoot: created.root,
		root,
		write: (/** @type {string} */ file, /** @type {string} */ body) =>
			created.write(path.join(below, file), body),
	};
}

// Git is found on PATH, which the CLI's test environment otherwise empties.
const ENV = { PATH: process.env.PATH };

/**
 * @param {string} root
 * @param {string[]} [extra]
 */
const scoped = (root, extra = []) =>
	runCli(['doctor', '--cwd', root, '--scope', 'changed', ...extra, '--json'], { env: ENV });

/**
 * @param {any} report
 * @param {string} code
 * @returns {any[]}
 */
const codeFindings = (report, code) =>
	report.findings.filter((/** @type {any} */ f) => f.code === code);

/** @param {any} report */
const codeOnly = (report) => report.findings.filter((/** @type {any} */ f) => f.source !== 'setup');

const CLEAN = 'export function Plain() @{ <div /> }\n';
const INDEX_KEY =
	'export function Rows({ items }: { items: string[] }) @{\n' +
	'\t<ul>\n' +
	'\t\t@for (const item of items; index i; key i) {\n' +
	'\t\t\t<li>{item as string}</li>\n' +
	'\t\t}\n' +
	'\t</ul>\n' +
	'}\n';
const KEYED = INDEX_KEY.replace('index i; key i', 'key item');
const FEED =
	'"use strong";\n' +
	"import { useEffect, useState } from 'octane';\n" +
	'export function Feed() @{\n' +
	'\tconst [data, setData] = useState(null);\n' +
	"\tuseEffect(() => { fetch('/api').then((r) => r.json()).then(setData); }, []);\n" +
	'\t<div>{String(data) as string}</div>\n' +
	'}\n';

describe('octane doctor --scope changed', () => {
	it('reports what a change to Cart.tsrx introduced, and the setup finding from tsconfig.json', async () => {
		const { root, write } = repo({
			'src/Cart.tsrx': CLEAN,
			'src/Other.tsrx': INDEX_KEY,
		});
		write('src/Cart.tsrx', INDEX_KEY);
		// No octane JSX source: a setup finding the change introduced.
		const tsconfig = JSON.parse(readFileSync(path.join(root, 'tsconfig.json'), 'utf8'));
		delete tsconfig.compilerOptions.jsxImportSource;
		write('tsconfig.json', JSON.stringify(tsconfig));

		const report = (await scoped(root)).json();

		expect(codeFindings(report, 'OCTANE_STRONG_INDEX_KEY')).toEqual([
			expect.objectContaining({ file: 'src/Cart.tsrx', severity: 'advisory' }),
		]);
		expect(codeOnly(report).every((/** @type {any} */ f) => f.file === 'src/Cart.tsrx')).toBe(true);
		expect(report.findings.some((/** @type {any} */ f) => f.source === 'setup')).toBe(true);
		expect(report.scope.changedFiles).toEqual(['src/Cart.tsrx', 'tsconfig.json']);
		expect(report.scope.after.value).toBeLessThan(report.scope.before.value);
	});

	it('reports nothing for an unrelated edit to a file with a pre-existing finding', async () => {
		const { root, write } = repo({ 'src/Rows.tsrx': INDEX_KEY });
		write('src/Rows.tsrx', `${INDEX_KEY}export const label = 'rows';\n`);

		const report = (await scoped(root)).json();

		expect(codeOnly(report)).toEqual([]);
		expect(report.scope.before.value).toBe(report.scope.after.value);
		expect(report.scope.difference).toBe(0);
	});

	it('reports an added array-index key as one introduced advisory finding with a negative difference', async () => {
		const { root, write } = repo({ 'src/Rows.tsrx': KEYED });
		write('src/Rows.tsrx', INDEX_KEY);

		const result = await scoped(root);
		const report = result.json();

		expect(codeOnly(report)).toEqual([
			expect.objectContaining({
				code: 'OCTANE_STRONG_INDEX_KEY',
				severity: 'advisory',
				compared: true,
			}),
		]);
		expect(report.scope.difference).toBeLessThan(0);
		expect(report.scope.mode).toBe('changed');
		expect(result.exitCode).toBe(0);
	});

	it('gives a positive difference and introduces nothing when a pre-existing finding is fixed', async () => {
		const { root, write } = repo({ 'src/Rows.tsrx': INDEX_KEY });
		write('src/Rows.tsrx', KEYED);

		const report = (await scoped(root)).json();

		expect(codeOnly(report)).toEqual([]);
		expect(report.scope.difference).toBeGreaterThan(0);
	});

	it('treats every finding in a new untracked file as introduced', async () => {
		const { root, write } = repo({ 'src/Plain.tsrx': CLEAN });
		write('src/Fresh.tsrx', INDEX_KEY);

		const report = (await scoped(root)).json();

		expect(codeFindings(report, 'OCTANE_STRONG_INDEX_KEY')).toEqual([
			expect.objectContaining({ file: 'src/Fresh.tsrx' }),
		]);
		expect(report.scope.changedFiles).toEqual(['src/Fresh.tsrx']);
	});

	it('compares a renamed file against its old path', async () => {
		const { root, gitRoot } = repo({ 'src/Rows.tsrx': INDEX_KEY });
		git(gitRoot, 'mv', 'src/Rows.tsrx', 'src/Lines.tsrx');
		writeFileSync(path.join(root, 'src/Lines.tsrx'), `${INDEX_KEY}export const n = 1;\n`);

		const report = (await scoped(root)).json();

		expect(report.scope.changedFiles).toEqual(['src/Lines.tsrx']);
		expect(codeOnly(report)).toEqual([]);
		expect(report.scope.difference).toBe(0);
	});

	it('ignores a deleted file and a file outside the project root', async () => {
		const { root, gitRoot } = repo(
			{ 'src/Gone.tsrx': INDEX_KEY, 'src/Kept.tsrx': CLEAN, '../sibling/src/Other.tsrx': CLEAN },
			{ below: 'packages/app' },
		);
		rmSync(path.join(root, 'src/Gone.tsrx'));
		writeFileSync(path.join(gitRoot, 'packages/sibling/src/Other.tsrx'), INDEX_KEY);

		const report = (await scoped(root)).json();

		expect(report.scope.changedFiles).toEqual([]);
		expect(codeOnly(report)).toEqual([]);
	});

	it('rebases paths when the project root is below the git root', async () => {
		const { root, write } = repo({ 'src/Rows.tsrx': KEYED }, { below: 'packages/app' });
		write('src/Rows.tsrx', INDEX_KEY);

		const report = (await scoped(root)).json();

		expect(report.scope.changedFiles).toEqual(['src/Rows.tsrx']);
		expect(codeFindings(report, 'OCTANE_STRONG_INDEX_KEY')).toEqual([
			expect.objectContaining({ file: 'src/Rows.tsrx' }),
		]);
	});

	it('uses HEAD as the base without a remote default branch, and the merge base with one', async () => {
		const { root, gitRoot, write } = repo({ 'src/Rows.tsrx': KEYED });

		const local = (await scoped(root)).json();
		expect(local.scope.baseKind).toBe('HEAD');
		expect(local.scope.base).toBe(git(gitRoot, 'rev-parse', 'HEAD').trim());

		// A feature commit that adds the finding is still "the change" against the remote default.
		git(gitRoot, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
		git(gitRoot, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
		const mergeBase = git(gitRoot, 'rev-parse', 'HEAD').trim();
		write('src/Rows.tsrx', INDEX_KEY);
		commitAll(gitRoot, 'feature');

		const remote = (await scoped(root)).json();
		expect(remote.scope.baseKind).toBe('merge-base');
		expect(remote.scope.base).toBe(mergeBase);
		expect(codeFindings(remote, 'OCTANE_STRONG_INDEX_KEY')).toHaveLength(1);
	});

	it('counts commits since --base as the change when there is no remote default branch', async () => {
		const { root, gitRoot, write } = repo({ 'src/Rows.tsrx': KEYED });
		const start = git(gitRoot, 'rev-parse', 'HEAD').trim();
		write('src/Rows.tsrx', INDEX_KEY);
		commitAll(gitRoot, 'feature');

		// Against HEAD, the committed finding is not part of the change.
		expect(codeOnly((await scoped(root)).json())).toEqual([]);

		const report = (await scoped(root, ['--base', start])).json();
		expect(report.scope.baseKind).toBe('merge-base');
		expect(report.scope.base).toBe(start);
		expect(report.scope.changedFiles).toEqual(['src/Rows.tsrx']);
		expect(codeOnly(report)).toEqual([
			expect.objectContaining({ code: 'OCTANE_STRONG_INDEX_KEY', compared: true }),
		]);
	});

	it('rejects --base without --scope changed, and a ref git cannot find, before fixing anything', async () => {
		// `--fix` would rewrite this bare tsc to tsrx-tsc.
		const { root } = repo({
			'src/Rows.tsrx': KEYED,
			'package.json': { ...SETUP['package.json'], scripts: { typecheck: 'tsc --noEmit' } },
		});
		const typecheck = () =>
			JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts.typecheck;

		const full = await runCli(['doctor', '--cwd', root, '--base', 'HEAD', '--json'], { env: ENV });
		expect(full.exitCode).toBe(2);
		expect(JSON.parse(full.stderr).error).toMatch(/only with `--scope changed`/);

		const missing = await scoped(root, ['--base', 'no-such-branch', '--fix', '--yes']);
		expect(missing.exitCode).toBe(2);
		expect(JSON.parse(missing.stderr).error).toMatch(/no merge base of HEAD and `no-such-branch`/);
		expect(typecheck()).toBe('tsc --noEmit');

		// The same fix does apply once the base resolves.
		await scoped(root, ['--base', 'HEAD', '--fix', '--yes']);
		expect(typecheck()).toBe('tsrx-tsc --noEmit');
	});

	it('runs full scope outside a git work tree and says so', async () => {
		const { root } = repo({ 'src/Rows.tsrx': INDEX_KEY }, { git: false });

		const json = (await scoped(root)).json();
		expect(json.scope.mode).toBe('full');
		expect(json.scope.notes).toEqual([expect.stringContaining('not in a git work tree')]);
		expect(codeFindings(json, 'OCTANE_STRONG_INDEX_KEY')).toHaveLength(1);

		const text = await runCli(['doctor', '--cwd', root, '--scope', 'changed'], { env: ENV });
		expect(text.stdout).toContain('not in a git work tree');
	});

	it('leaves the code score null, with a note, when only non-Octane files changed', async () => {
		const { root, write } = repo({ 'src/Rows.tsrx': INDEX_KEY, 'README.md': '# app\n' });
		write('README.md', '# app\n\nChanged.\n');

		const report = (await scoped(root)).json();

		expect(report.scope.changedFiles).toEqual(['README.md']);
		expect(report.scope.before).toBeNull();
		expect(report.scope.after).toBeNull();
		expect(report.scope.notes).toEqual([expect.stringContaining('No Octane module changed')]);
		expect(codeOnly(report)).toEqual([]);
	});
});

describe('octane doctor --scope changed: deprecations', () => {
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

	it('reports a deprecated call added on a new line, and not the same call on an unchanged line', async () => {
		const { root, write } = repo({ ...BINDING, 'src/value.ts': USES_LEGACY });
		write('src/value.ts', `${USES_LEGACY}export const again = legacy();\n`);

		const report = (await scoped(root)).json();

		expect(codeFindings(report, 'OCTANE_DEPRECATED_API')).toEqual([
			expect.objectContaining({ file: 'src/value.ts', line: 3 }),
		]);
	});

	it('matches before and after scores for an unrelated edit near a pre-existing deprecated call', async () => {
		const { root, write } = repo({ ...BINDING, 'src/value.ts': USES_LEGACY });
		write('src/value.ts', `export const first = 1;\n${USES_LEGACY}`);

		const report = (await scoped(root)).json();

		expect(codeOnly(report)).toEqual([]);
		expect(report.scope.before.value).toBe(report.scope.after.value);
		expect(report.scope.after.value).toBeLessThan(100);
	});

	it('reports an unchanged call line that the change pointed at a deprecated API', async () => {
		const LOCAL = "import { legacy } from './local';\nexport const value = legacy();\n";
		const { root, write } = repo({
			...BINDING,
			'src/local.ts': 'export function legacy(): number {\n\treturn 1;\n}\n',
			'src/value.ts': LOCAL,
		});
		write('src/value.ts', USES_LEGACY);

		const report = (await scoped(root)).json();

		expect(codeFindings(report, 'OCTANE_DEPRECATED_API')).toEqual([
			expect.objectContaining({ file: 'src/value.ts', line: 2, compared: true }),
		]);
	});

	it('raises the score when a change removes a deprecated call', async () => {
		const { root, write } = repo({ ...BINDING, 'src/value.ts': USES_LEGACY });
		write(
			'src/value.ts',
			"import { next } from '@octanejs/fixture';\nexport const value = next();\n",
		);

		const report = (await scoped(root)).json();

		expect(codeOnly(report)).toEqual([]);
		expect(report.scope.after.value).toBe(100);
		expect(report.scope.before.value).toBeLessThan(100);
		expect(report.scope.difference).toBeGreaterThan(0);
	});

	it('reports a pasted copy of a line with a deprecated call', async () => {
		const { root, write } = repo({
			...BINDING,
			'src/value.ts': `${USES_LEGACY}export const one = 1;\n`,
		});
		write('src/value.ts', `${USES_LEGACY}export const one = 1;\nexport const value = legacy();\n`);

		const report = (await scoped(root)).json();

		expect(codeFindings(report, 'OCTANE_DEPRECATED_API')).toEqual([
			expect.objectContaining({ file: 'src/value.ts', line: 4 }),
		]);
	});
});

describe('octane doctor --scope changed: severity and policy', () => {
	it('counts an edit to the line holding a finding as introducing it', async () => {
		const { root, write } = repo({ 'src/Rows.tsrx': INDEX_KEY });
		write('src/Rows.tsrx', INDEX_KEY.replace('index i; key i', 'index j; key j'));

		const report = (await scoped(root)).json();

		expect(codeFindings(report, 'OCTANE_STRONG_INDEX_KEY')).toHaveLength(1);
	});

	it('reports the errors a module introduces by adopting "use strong", and exits 3', async () => {
		const loose = FEED.replace('"use strong";\n', '');
		const { root, write } = repo({ 'src/Feed.tsrx': loose });
		write('src/Feed.tsrx', FEED);

		const result = await scoped(root);

		expect(codeFindings(result.json(), 'OCTANE_STRONG_EFFECT_DATA_FETCH')).toEqual([
			expect.objectContaining({ severity: 'error', file: 'src/Feed.tsrx' }),
		]);
		expect(result.exitCode).toBe(3);
	});

	it('does not report or fail on an error already present at the base', async () => {
		const { root, write } = repo({ 'src/Feed.tsrx': FEED });
		write('src/Feed.tsrx', `${FEED}export const label = 'feed';\n`);

		const result = await scoped(root);

		expect(codeOnly(result.json())).toEqual([]);
		expect(result.exitCode).toBe(0);
	});

	it('introduces nothing when only compiler.strong changed, because both sides use the current policy', async () => {
		const { root, write } = repo({
			'src/Rows.tsrx': INDEX_KEY,
			'octane.config.ts': 'export default { compiler: {} };\n',
		});
		write('octane.config.ts', 'export default { compiler: { strong: true } };\n');

		const report = (await scoped(root)).json();

		expect(report.scope.changedFiles).toEqual(['octane.config.ts']);
		expect(codeOnly(report)).toEqual([]);
	});

	it('reports every data-contract error as not compared, in changed files and others, with no change to the difference', async () => {
		const fixture = path.join(OCTANE, 'tests/compiler/_fixtures/data-program/src');
		const names = [
			'books.data.ts',
			'extra.data.ts',
			'page.ts',
			'schema.ts',
			'server.ts',
			'entry.ts',
		];
		const { root, write } = repo(
			Object.fromEntries(
				names.map((name) => [`src/${name}`, readFileSync(path.join(fixture, name), 'utf8')]),
			),
		);
		const whole = await runCli(['doctor', '--cwd', root, '--json']);
		const located = codeFindings(whole.json(), 'OCTANE_DATA_CONTRACT_UNHANDLED')[0];
		const file = located.file;
		write(file, `${readFileSync(path.join(root, file), 'utf8')}export const touched = 1;\n`);

		const result = await scoped(root);
		const report = result.json();

		const everywhere = codeFindings(whole.json(), 'OCTANE_DATA_CONTRACT_UNHANDLED');
		expect(everywhere.length).toBeGreaterThan(1);
		expect(codeFindings(report, 'OCTANE_DATA_CONTRACT_UNHANDLED')).toEqual(
			everywhere.map((/** @type {any} */ f) =>
				expect.objectContaining({ file: f.file, line: f.line, compared: false }),
			),
		);
		expect(report.scope.difference).toBe(0);
		expect(result.exitCode).toBe(3);
	});

	it('reports every finding of a .tsx module that became Octane in the change, and exits 3', async () => {
		// A slot-keyed hook in a plain loop compiles only outside Octane.
		const LOOP =
			'/** @jsxImportSource react */\n' +
			"import { useState } from 'octane';\n" +
			'export function List({ items }: { items: string[] }) {\n' +
			'\tfor (const item of items) useState(item);\n' +
			'\treturn <div />;\n' +
			'}\n';
		const { root, write } = repo({ 'src/List.tsx': LOOP });
		write('src/List.tsx', LOOP.replace('@jsxImportSource react', '@jsxImportSource octane'));

		const full = await runCli(['doctor', '--cwd', root, '--json']);
		const result = await scoped(root);

		const errors = (/** @type {any} */ report) =>
			codeOnly(report).filter((/** @type {any} */ f) => f.severity === 'error');
		expect(errors(full.json())).not.toEqual([]);
		expect(errors(result.json()).map((/** @type {any} */ f) => f.code)).toEqual(
			errors(full.json()).map((/** @type {any} */ f) => f.code),
		);
		expect(result.exitCode).toBe(3);
	});

	it('reports a stale Strong baseline entry after a listed module is deleted, and exits 3', async () => {
		const { root } = repo({
			'octane-strong-baseline.json': {
				version: 1,
				exceptions: ['src/Loose.tsrx', 'vite.config.ts'],
			},
			'src/Loose.tsrx': CLEAN,
			'src/Kept.tsrx': `"use strong";\n${CLEAN}`,
		});
		rmSync(path.join(root, 'src/Loose.tsrx'));

		const result = await scoped(root);

		expect(codeFindings(result.json(), 'OCTANE_STRONG_COVERAGE_STALE')).toEqual([
			expect.objectContaining({ file: 'octane-strong-baseline.json', compared: false }),
		]);
		expect(result.exitCode).toBe(3);
	});
});
