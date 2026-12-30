import { mkdirSync, readFileSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFixture, installed, runCli } from './helpers/fixture.js';
import { loadTsconfig } from '../src/kernel/project.js';

// Each doctor run compiles the project and builds a TypeScript program.
vi.setConfig({ testTimeout: 30_000 });

/** @type {{ cleanup: () => void }[]} */
const fixtures = [];

/**
 * @param {Record<string, string | object>} files
 */
function fixture(files) {
	const created = createFixture(files);
	fixtures.push(created);
	return created;
}

afterEach(() => {
	while (fixtures.length > 0) fixtures.pop()?.cleanup();
});

const HEALTHY = {
	'package.json': {
		name: 'healthy-app',
		type: 'module',
		scripts: { typecheck: 'tsrx-tsc --noEmit -p tsconfig.json' },
		dependencies: { octane: '^0.1.17' },
	},
	'tsconfig.json': {
		compilerOptions: {
			jsxImportSource: 'octane',
			moduleResolution: 'bundler',
			plugins: [{ name: '@tsrx/typescript-plugin' }],
		},
	},
	'vite.config.ts':
		"import { octane } from 'octane/compiler/vite';\n" +
		"export default { plugins: [octane()], build: { target: 'esnext' } };\n",
	'pnpm-lock.yaml': 'lockfileVersion: 9\n',
	'src/App.tsrx': "export function App() @{ <div>{'hi' as string}</div> }\n",
	// No `./compiler` export, so the project has no compiler to check code with.
	...installed('octane', '0.1.17', {
		exports: { '.': './index.js' },
		peerDependencies: { vite: '^8.0.16' },
	}),
	...installed('vite', '8.1.5'),
	...installed('@tsrx/typescript-plugin', '0.3.112'),
};

/**
 * @param {any} report
 * @returns {string[]}
 */
const failing = (report) =>
	report.checks
		.filter((/** @type {any} */ c) => c.status === 'fail')
		.map((/** @type {any} */ c) => c.id);

/**
 * @param {any} report
 * @param {string} id
 */
const check = (report, id) => report.checks.find((/** @type {any} */ c) => c.id === id);

describe('octane doctor', () => {
	it('passes a correctly configured project and exits 0', async () => {
		const { root } = fixture(HEALTHY);
		const result = await runCli(['doctor', '--cwd', root, '--json']);

		expect(failing(result.json())).toEqual([]);
		expect(result.json().ok).toBe(true);
		expect(result.exitCode).toBe(0);
	});

	it('reads a tsconfig base package hoisted above the project', async () => {
		const { root } = fixture({
			'app/package.json': HEALTHY['package.json'],
			'app/tsconfig.json': { extends: '@workspace/tsconfig/base.json' },
			'node_modules/@workspace/tsconfig/package.json': {
				name: '@workspace/tsconfig',
				version: '1.0.0',
			},
			'node_modules/@workspace/tsconfig/base.json': HEALTHY['tsconfig.json'],
		});

		const result = await runCli([
			'doctor',
			'--cwd',
			path.join(root, 'app'),
			'--json',
			'--only',
			'ts.jsx-import-source',
		]);

		expect(check(result.json(), 'ts.jsx-import-source').status).toBe('pass');
		expect(result.exitCode).toBe(0);
	});

	it('merges multiple tsconfig bases in TypeScript precedence order', async () => {
		const { root } = fixture({
			...HEALTHY,
			'tsconfig.json': {
				extends: ['./configs/base.json', './configs/app/strict.json'],
				compilerOptions: { moduleResolution: 'bundler' },
			},
			'configs/base.json': {
				compilerOptions: { strict: true, jsxImportSource: 'react' },
			},
			'configs/app/strict.json': {
				extends: '../shared.json',
				compilerOptions: { moduleResolution: 'node16', jsxImportSource: 'octane' },
			},
			'configs/shared.json': {
				compilerOptions: {
					module: 'esnext',
					jsx: 'preserve',
					plugins: [{ name: '@tsrx/typescript-plugin' }],
				},
			},
		});

		const result = await runCli(['doctor', '--cwd', root, '--json', '--category', 'typescript']);

		expect(failing(result.json())).toEqual([]);
		expect(check(result.json(), 'ts.jsx-import-source').status).toBe('pass');
		expect(check(result.json(), 'ts.tsrx-plugin').status).toBe('pass');
		expect(check(result.json(), 'ts.module-resolution').message).toBe(
			'moduleResolution is "bundler"',
		);
		expect(result.exitCode).toBe(0);
		expect(loadTsconfig(root)?.config.compilerOptions).toMatchObject({
			strict: true,
			jsxImportSource: 'octane',
			moduleResolution: 'bundler',
			plugins: [{ name: '@tsrx/typescript-plugin' }],
		});
	});

	it('keeps earlier inherited options when tsconfig bases share parents', async () => {
		const { root } = fixture({
			...HEALTHY,
			'tsconfig.json': {
				extends: [
					'./configs/runtime.json',
					'./configs/style.json',
					'./configs/strict.json',
					'./configs/app.json',
				],
			},
			'configs/runtime.json': {
				extends: './shared.json',
				compilerOptions: {
					jsxImportSource: 'react',
					plugins: [{ name: '@tsrx/typescript-plugin' }],
				},
			},
			'configs/style.json': {
				extends: './shared.json',
				compilerOptions: { noUnusedLocals: true },
			},
			'configs/strict.json': {
				extends: './shared.json',
				compilerOptions: { strict: true },
			},
			'configs/app.json': {
				extends: './shared.json',
				compilerOptions: { noImplicitReturns: true },
			},
			'configs/shared.json': {
				extends: './common.json',
				compilerOptions: { jsxImportSource: 'octane' },
			},
			'configs/common.json': {
				compilerOptions: { module: 'esnext', jsx: 'preserve', moduleResolution: 'bundler' },
			},
		});

		const result = await runCli(['doctor', '--cwd', root, '--json', '--category', 'typescript']);

		expect(failing(result.json())).toEqual([]);
		expect(result.exitCode).toBe(0);
		// A later base inherits jsxImportSource from shared.json, so it wins over runtime.json.
		expect(loadTsconfig(root)?.config.compilerOptions).toMatchObject({
			jsxImportSource: 'octane',
			moduleResolution: 'bundler',
			plugins: [{ name: '@tsrx/typescript-plugin' }],
		});
	});

	it('reports the mapper required by TypeScript 7.1', async () => {
		const { root } = fixture({
			...HEALTHY,
			...installed('typescript', '7.1.0-dev.20261004.1'),
		});
		const report = (await runCli(['doctor', '--cwd', root, '--json'])).json();
		const finding = check(report, 'ts.native-content-mapper');

		expect(finding.status).toBe('fail');
		expect(finding.detail.join('\n')).toContain('@tsrx/content-mapper');
		expect(finding.detail.join('\n')).toContain('contentMappers');
	});

	it('accepts the installed and configured TypeScript 7.1 mapper', async () => {
		const { root } = fixture({
			...HEALTHY,
			'tsconfig.json': {
				contentMappers: [
					{
						package: '@tsrx/content-mapper',
						extensions: ['.tsrx'],
						options: { compiler: 'octane/compiler/volar' },
					},
				],
				compilerOptions: {
					jsxImportSource: 'octane',
					moduleResolution: 'bundler',
					plugins: [{ name: '@tsrx/typescript-plugin' }],
				},
			},
			...installed('typescript', '7.1.0-dev.20261004.1'),
			...installed('@tsrx/content-mapper', '0.1.2'),
		});
		const report = (await runCli(['doctor', '--cwd', root, '--json'])).json();

		expect(check(report, 'ts.native-content-mapper').status).toBe('pass');
	});

	it('reports each misconfiguration and exits 3', async () => {
		const { root } = fixture({
			...HEALTHY,
			'package.json': {
				name: 'broken-app',
				scripts: { typecheck: 'tsc --noEmit' },
				dependencies: { octane: '^0.1.17' },
			},
			'tsconfig.json': { compilerOptions: { strict: true } },
			'vite.config.ts': 'export default { plugins: [] };\n',
			'src/shims.d.ts': "declare module '*.tsrx' {\n\tconst c: unknown;\n\texport default c;\n}\n",
			'src/Bad.tsrx': "import { forwardRef } from 'octane';\nexport const Bad = forwardRef;\n",
		});

		const report = (await runCli(['doctor', '--cwd', root, '--json'])).json();

		expect(failing(report)).toEqual(
			expect.arrayContaining([
				'bundler.plugin-present',
				'ts.jsx-import-source',
				'ts.tsrx-plugin',
				'ts.wildcard-tsrx-decl',
				'source.forward-ref',
			]),
		);
		expect(report.ok).toBe(false);
		expect((await runCli(['doctor', '--cwd', root])).exitCode).toBe(3);
	});

	it('detects a second copy of the runtime', async () => {
		const { root } = fixture({
			...HEALTHY,
			...installed('some-lib', '1.0.0'),
			...installed('octane', '0.1.10', {}, 'some-lib'),
		});

		const duplicate = check(
			(await runCli(['doctor', '--cwd', root, '--json'])).json(),
			'deps.octane-duplicates',
		);
		expect(duplicate.status).toBe('fail');
		expect(duplicate.message).toMatch(/2 copies/);
		expect(duplicate.detail.join('\n')).toMatch(/some-lib/);
	});

	it.each([
		['0.1.10', 'fail', true, 'local', 'some-lib'],
		['0.1.17', 'pass', true, 'local', 'some-lib'],
		['0.1.10', 'fail', false, 'local', 'some-lib'],
		['0.1.10', 'fail', false, 'workspace', 'some-lib'],
		['0.1.10', 'fail', false, 'workspace', '@example/some-lib'],
		['0.1.17', 'pass', false, 'workspace', '@example/some-lib'],
		['0.1.10', 'pass', false, 'ancestor', 'some-lib'],
	])(
		'detects pnpm runtimes (%s, %s, declared=%s, %s, %s)',
		async (version, status, declared, placement, ownerName) => {
			const appDir = placement === 'local' ? '' : 'packages/app/';
			const virtualStore = 'node_modules/.pnpm';
			const ownerStore = `${virtualStore}/${ownerName.replace('/', '+')}@1.0.0/node_modules`;
			const { root } = fixture({
				[`${appDir}package.json`]: {
					name: 'pnpm-app',
					dependencies: { octane: '0.1.17', [ownerName]: '1.0.0' },
				},
				...(placement === 'workspace'
					? { 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n' }
					: {}),
				'pnpm-lock.yaml': 'lockfileVersion: 9\n',
				[`${virtualStore}/octane@0.1.17/node_modules/octane/package.json`]: {
					name: 'octane',
					version: '0.1.17',
				},
				[`${virtualStore}/octane@${version}/node_modules/octane/package.json`]: {
					name: 'octane',
					version,
				},
				[`${ownerStore}/${ownerName}/package.json`]: {
					name: ownerName,
					version: '1.0.0',
					...(declared ? { dependencies: { octane: version } } : {}),
				},
			});
			const app = path.join(root, appDir);
			const modules = path.join(app, 'node_modules');
			const store = path.join(root, virtualStore);
			const owner = path.join(root, ownerStore);
			mkdirSync(path.dirname(path.join(modules, ownerName)), { recursive: true });
			symlinkSync(
				path.join(store, 'octane@0.1.17/node_modules/octane'),
				path.join(modules, 'octane'),
				'junction',
			);
			symlinkSync(path.join(owner, ownerName), path.join(modules, ownerName), 'junction');
			symlinkSync(
				path.join(store, `octane@${version}/node_modules/octane`),
				path.join(owner, 'octane'),
				'junction',
			);

			// Confirm the fixture resolves the same way a real pnpm installation does.
			const appRequire = createRequire(path.join(app, 'package.json'));
			const ownerRequire = createRequire(appRequire.resolve(`${ownerName}/package.json`));
			expect(appRequire('octane/package.json').version).toBe('0.1.17');
			expect(ownerRequire('octane/package.json').version).toBe(version);

			const result = await runCli([
				'doctor',
				'--cwd',
				app,
				'--json',
				'--only',
				'deps.octane-duplicates',
			]);
			const duplicate = check(result.json(), 'deps.octane-duplicates');
			expect(duplicate.status).toBe(status);
			if (status === 'fail') {
				expect(duplicate.message).toMatch(/2 copies/);
				expect(duplicate.detail.join('\n')).toContain(ownerName);
			}
		},
	);

	it.each([
		[undefined, 'pass'],
		['devDependencies', 'pass'],
		['peerDependencies', 'fail'],
		['optionalDependencies', 'fail'],
	])('checks declared runtime dependencies of linked owners (%s)', async (field, status) => {
		const { root } = fixture({
			'app/package.json': {
				name: 'app',
				dependencies: { octane: '0.1.17', 'some-lib': 'file:../linked/some-lib' },
			},
			'app/node_modules/octane/package.json': { name: 'octane', version: '0.1.17' },
			'linked/node_modules/octane/package.json': { name: 'octane', version: '0.1.10' },
			'linked/some-lib/package.json': {
				name: 'some-lib',
				version: '1.0.0',
				main: 'index.cjs',
				...(field ? { [field]: { octane: '0.1.10' } } : {}),
			},
			'linked/some-lib/index.cjs':
				status === 'fail'
					? "module.exports = require('octane/package.json').version"
					: "module.exports = 'utility'",
		});
		const app = path.join(root, 'app');
		symlinkSync(
			path.join(root, 'linked/some-lib'),
			path.join(app, 'node_modules/some-lib'),
			'junction',
		);

		const appRequire = createRequire(path.join(app, 'package.json'));
		expect(appRequire('octane/package.json').version).toBe('0.1.17');
		expect(appRequire('some-lib')).toBe(status === 'fail' ? '0.1.10' : 'utility');

		const result = await runCli([
			'doctor',
			'--cwd',
			app,
			'--json',
			'--only',
			'deps.octane-duplicates',
		]);
		expect(check(result.json(), 'deps.octane-duplicates').status).toBe(status);
	});

	it.each([
		['8.0.0-beta.10', 'pass'],
		['8.0.0-beta.1', 'fail'],
	])('orders numeric prerelease identifiers for Vite %s', async (version, status) => {
		const { root } = fixture({
			...HEALTHY,
			...installed('octane', '0.1.17', {
				exports: { '.': './index.js' },
				peerDependencies: { vite: '>=8.0.0-beta.2 <8.0.0' },
			}),
			...installed('vite', version),
		});

		const result = await runCli(['doctor', '--cwd', root, '--json', '--only', 'deps.vite-peer']);
		expect(check(result.json(), 'deps.vite-peer').status).toBe(status);
		expect(result.exitCode).toBe(status === 'pass' ? 0 : 3);
	});

	it.each([
		['8.1.5', '>= 8.0.16 < 9.0.0', 'pass'],
		['7.9.0', '>= 8.0.16 < 9.0.0', 'fail'],
		['8.1.5', '8.x', 'pass'],
		['8.1.5', '>8', 'fail'],
	])('evaluates Vite %s against the peer range %s', async (version, range, status) => {
		const { root } = fixture({
			...HEALTHY,
			...installed('octane', '0.1.17', {
				exports: { '.': './index.js' },
				peerDependencies: { vite: range },
			}),
			...installed('vite', version),
		});

		const result = await runCli(['doctor', '--cwd', root, '--json', '--only', 'deps.vite-peer']);
		expect(check(result.json(), 'deps.vite-peer').status).toBe(status);
		expect(result.exitCode).toBe(status === 'pass' ? 0 : 3);
	});

	it('does not fail the run on warning-severity findings alone', async () => {
		const { root } = fixture({
			...HEALTHY,
			'vite.config.ts':
				"import { octane } from 'octane/compiler/vite';\n" +
				"export default { plugins: [octane()], build: { target: 'es2020' } };\n",
		});

		const result = await runCli(['doctor', '--cwd', root, '--json']);
		expect(check(result.json(), 'bundler.build-target').status).toBe('warn');
		expect(result.exitCode).toBe(0);
	});

	it('does not mistake a *-tsc tool for plain tsc', async () => {
		// `\btsc\b` also matches the tail of `vue-tsc`, which would fail a healthy
		// script and, under --fix, rewrite it to `vue-tsrx-tsc`.
		const { root } = fixture({
			...HEALTHY,
			'package.json': {
				name: 'vue-ish',
				scripts: { typecheck: 'vue-tsc --noEmit' },
				dependencies: { octane: '^0.1.17' },
			},
		});

		const report = (await runCli(['doctor', '--cwd', root, '--json'])).json();
		expect(check(report, 'ts.typecheck-script').status).not.toBe('fail');

		await runCli(['doctor', '--cwd', root, '--fix', '--yes', '--category', 'typescript']);
		expect(
			JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts.typecheck,
		).toBe('vue-tsc --noEmit');
	});

	it('rewrites every bare tsc in a compound script', async () => {
		const { root } = fixture({
			...HEALTHY,
			'package.json': {
				name: 'compound',
				scripts: { typecheck: 'tsc -p a && tsc -p b' },
				dependencies: { octane: '^0.1.17' },
			},
		});

		await runCli(['doctor', '--cwd', root, '--fix', '--yes', '--category', 'typescript']);
		expect(
			JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts.typecheck,
		).toBe('tsrx-tsc -p a && tsrx-tsc -p b');
	});

	it('filters with --only', async () => {
		const { root } = fixture(HEALTHY);
		const report = (
			await runCli(['doctor', '--cwd', root, '--json', '--only', 'env.node-version'])
		).json();
		expect(report.checks).toHaveLength(1);
		expect(report.checks[0].id).toBe('env.node-version');
	});
});

describe('octane doctor without a compiler', () => {
	it('keeps the setup report and says code was not checked', async () => {
		const { root } = fixture(HEALTHY);

		const result = await runCli(['doctor', '--cwd', root, '--json']);
		const report = result.json();

		expect(report.summary.fail).toBe(0);
		expect(report.checks).toHaveLength(21);
		expect(report.rulesSource).toBe('none');
		expect(report.octaneVersion).toBe('0.1.17');
		expect(report.findings).toEqual([]);
		expect(report.skipped).toEqual([{ name: 'code', reason: 'octane has no compiler installed' }]);
		expect(result.exitCode).toBe(0);
		expect((await runCli(['doctor', '--cwd', root])).stdout).toContain('Code was not checked');
	});
});

describe('octane doctor --fix', () => {
	const BROKEN_TS = {
		...HEALTHY,
		'package.json': {
			name: 'fixable-app',
			scripts: { typecheck: 'tsc --noEmit -p tsconfig.json' },
			dependencies: { octane: '^0.1.17' },
		},
		'tsconfig.json':
			'{\n\t// a real tsconfig has comments\n\t"compilerOptions": {\n\t\t"strict": true,\n\t}\n}\n',
	};

	it('repairs what it can and leaves the file otherwise intact', async () => {
		const { root } = fixture(BROKEN_TS);

		await runCli(['doctor', '--cwd', root, '--fix', '--yes', '--category', 'typescript']);

		const tsconfig = readFileSync(path.join(root, 'tsconfig.json'), 'utf8');
		expect(tsconfig).toContain('// a real tsconfig has comments');
		expect(tsconfig).toContain('"jsxImportSource": "octane"');
		expect(tsconfig).toContain('@tsrx/typescript-plugin');
		expect(
			JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts.typecheck,
		).toBe('tsrx-tsc --noEmit -p tsconfig.json');
	});

	it('repairs a JSX import source without disturbing adjacent JSONC comments', async () => {
		const source = `{
	"compilerOptions" /* compiler settings */: {
		"jsxImportSource": /* old runtime */ "react",
		"moduleResolution": "bundler",
		"plugins": [{ "name": "@tsrx/typescript-plugin" }]
	}
}`;
		const { root } = fixture({ ...HEALTHY, 'tsconfig.json': source });
		const args = ['doctor', '--cwd', root, '--json', '--only', 'ts.jsx-import-source'];

		await runCli([...args, '--fix', '--yes']);

		expect(readFileSync(path.join(root, 'tsconfig.json'), 'utf8')).toBe(
			source.replace('"react"', '"octane"'),
		);
		expect((await runCli(args)).exitCode).toBe(0);
	});

	it('is idempotent', async () => {
		const { root } = fixture(BROKEN_TS);
		const args = ['doctor', '--cwd', root, '--fix', '--yes', '--category', 'typescript'];

		await runCli(args);
		const after = readFileSync(path.join(root, 'tsconfig.json'), 'utf8');
		await runCli(args);

		expect(readFileSync(path.join(root, 'tsconfig.json'), 'utf8')).toBe(after);
	});

	it('writes nothing under --dry-run', async () => {
		const { root } = fixture(BROKEN_TS);
		const before = readFileSync(path.join(root, 'tsconfig.json'), 'utf8');

		await runCli([
			'doctor',
			'--cwd',
			root,
			'--fix',
			'--dry-run',
			'--yes',
			'--category',
			'typescript',
		]);

		expect(readFileSync(path.join(root, 'tsconfig.json'), 'utf8')).toBe(before);
	});

	it('refuses to edit unattended without --yes, naming the flag', async () => {
		const { root } = fixture(BROKEN_TS);
		const before = readFileSync(path.join(root, 'tsconfig.json'), 'utf8');

		const result = await runCli(['doctor', '--cwd', root, '--fix', '--category', 'typescript']);

		expect(result.exitCode).toBe(2);
		expect(result.stderr).toMatch(/--yes is required/);
		expect(readFileSync(path.join(root, 'tsconfig.json'), 'utf8')).toBe(before);
	});
});
