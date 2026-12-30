import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { parsePublicTaskManifestJsonl } from '../src/jsonl.js';
// @ts-expect-error The CLI is plain JavaScript; its tests import it the same way.
import { runCli } from '../../cli/tests/helpers/fixture.js';

// Doctor compiles with the project's own octane, so each workspace links the real one.
import 'octane/compiler';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const repositoryRoot = join(packageRoot, '..', '..');
const corpusRoot = join(packageRoot, 'datasets', 'train', 'user-apps-v1');
const packagesRoot = join(repositoryRoot, 'packages');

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

const roots: string[] = [];
afterEach(() => {
	while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function link(root: string, name: string, target: string) {
	const dest = join(root, 'node_modules', name);
	mkdirSync(dirname(dest), { recursive: true });
	symlinkSync(target, dest, 'dir');
}

/** The bare packages an answer imports, minus subpaths. */
function importedPackages(source: string): string[] {
	const names = new Set<string>();
	for (const [, specifier] of source.matchAll(/\bfrom\s+'([^'.][^']*)'/g)) {
		const parts = specifier.split('/');
		names.add(specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]);
	}
	return [...names];
}

/** A project holding one answer, set up so every doctor source can run. */
function workspace(source: string): string {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'octane-doctor-answer-')));
	roots.push(root);
	const write = (file: string, body: string) => {
		mkdirSync(dirname(join(root, file)), { recursive: true });
		writeFileSync(join(root, file), body);
	};
	const imported = importedPackages(source);
	const dependencies: Record<string, string> = { octane: '*' };
	for (const name of imported) if (name !== 'octane') dependencies[name] = '*';
	write(
		'package.json',
		JSON.stringify({
			name: 'app',
			type: 'module',
			scripts: { typecheck: 'tsrx-tsc --noEmit -p tsconfig.json' },
			dependencies,
		}),
	);
	write('tsconfig.json', JSON.stringify(TSCONFIG));
	write(
		'vite.config.ts',
		"import { octane } from 'octane/compiler/vite';\n" +
			"export default { plugins: [octane()], build: { target: 'esnext' } };\n",
	);
	write('pnpm-lock.yaml', 'lockfileVersion: 9\n');
	write('src/App.tsrx', source);

	link(root, 'octane', join(packagesRoot, 'octane'));
	for (const name of imported) {
		if (name.startsWith('@octanejs/')) {
			link(root, name, join(packagesRoot, name.slice('@octanejs/'.length)));
		} else if (name !== 'octane') {
			// A third-party package the answer imports resolves from the binding that wraps it.
			const owner = readdirOwner(name);
			link(root, name, owner);
		}
	}
	// Doctor's setup checks read these manifests; the answer never imports them.
	for (const [name, version] of [
		['vite', '8.1.5'],
		['@tsrx/typescript-plugin', '0.3.112'],
	]) {
		write(`node_modules/${name}/package.json`, JSON.stringify({ name, version }));
	}
	return root;
}

function readdirOwner(name: string): string {
	for (const binding of ['i18next', 'zustand', 'tanstack-query', 'hook-form']) {
		const candidate = join(packagesRoot, binding, 'node_modules', name);
		if (existsSync(candidate)) return realpathSync(candidate);
	}
	throw new Error(`No installed copy of ${name} found for the reference answers`);
}

async function doctor(root: string) {
	const result = await runCli(['doctor', '--cwd', root, '--json']);
	return { exitCode: result.exitCode as number, report: result.json() };
}

const tasks = parsePublicTaskManifestJsonl(
	readFileSync(join(corpusRoot, 'manifest.jsonl'), 'utf8'),
);

describe('doctor on the user-apps-v1 reference answers', () => {
	it('covers every task in the corpus', () => {
		expect(tasks).toHaveLength(37);
	});

	it.each(tasks.map((task) => [task.taskId, task.trainingArtifacts!.referencePath] as const))(
		'%s scores 100 with no error, warning, or advisory finding',
		async (_taskId, referencePath) => {
			const source = readFileSync(join(packageRoot, referencePath), 'utf8');
			const { exitCode, report } = await doctor(workspace(source));

			const loud = report.findings.filter((f: { severity: string }) => f.severity !== 'info');
			expect(loud).toEqual([]);
			// A skipped source would hide findings, so it is a setup defect, not a pass.
			expect(report.skipped).toEqual([]);
			expect(report.score.value).toBe(100);
			expect(exitCode).toBe(0);
		},
		60_000,
	);

	it('scores an answer below 100 once it carries an array-index key', async () => {
		const answer = tasks.find((task) => task.trainingArtifacts?.referencePath);
		const source = readFileSync(
			join(packageRoot, answer!.trainingArtifacts!.referencePath),
			'utf8',
		);
		const indexKeyed =
			source +
			'\nexport function IndexKeyed({ items }: { items: string[] }) @{\n' +
			'\t<ul>\n' +
			'\t\t@for (const item of items; index i; key i) {\n' +
			'\t\t\t<li>{item as string}</li>\n' +
			'\t\t}\n' +
			'\t</ul>\n' +
			'}\n';

		const { report } = await doctor(workspace(indexKeyed));

		expect(report.findings.map((f: { code: string }) => f.code)).toContain(
			'OCTANE_STRONG_INDEX_KEY',
		);
		expect(report.score.value).toBeLessThan(100);
	});
});
