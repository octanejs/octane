import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	areaForPath,
	BENCHMARK_SUITES,
	BUNDLED_SKILLS,
	REPO_SKILLS,
	createServer,
	engineeringPlanFor,
	isOctaneRepo,
	runCommand,
	scaffoldReactPort,
	validationFor,
} from './index.js';
import { KNOWN_BINDING_PACKAGE_DIRS } from './bridge.js';
import { explainStrong, STRONG_CATALOG, STRONG_EXPLAIN_TOOL } from './strong.js';
import {
	STRONG_DIAGNOSTICS,
	STRONG_RECIPES,
} from '../../octane/src/compiler/strong-diagnostics.js';

// Many of these load the whole compiler, which takes seconds on a busy machine.
vi.setConfig({ testTimeout: 20_000 });

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = resolve(PACKAGE_ROOT, '../..');

/** Connect a client to a server outside any octane checkout: the user-facing tools only. */
async function connectUserServer(repoRoot) {
	const server = createServer({
		repoRoot: repoRoot ?? (await mkdtemp(join(tmpdir(), 'octane-mcp-test-'))),
	});
	const client = new Client({ name: 'octane-mcp-test', version: '1.0.0' });
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	return {
		client,
		close: async () => {
			await client.close();
			await server.close();
		},
	};
}

/** Every file under a directory, recursively. */
function filesUnder(directory, pattern) {
	return readdirSync(directory, { withFileTypes: true, recursive: true })
		.filter((entry) => entry.isFile() && pattern.test(entry.name))
		.map((entry) => join(entry.parentPath, entry.name));
}

// `OCTANE_STRONG_*` prose has no code after the prefix, so a match must end
// on a letter or digit.
const DIAGNOSTIC_CODE = /\bOCTANE_[A-Z0-9]+(?:_[A-Z0-9]+)*\b/g;

describe('@octanejs/mcp-server helpers', () => {
	it('classifies Octane repository paths', () => {
		expect(areaForPath('packages/octane/src/compiler/compile.js')).toBe('compiler');
		expect(areaForPath('packages/octane/src/runtime.ts')).toBe('core-runtime');
		expect(areaForPath('packages/octane/src/runtime.server.ts')).toBe('ssr');
		expect(areaForPath('packages/zustand/src/index.ts')).toBe('ecosystem-binding');
		expect(areaForPath('packages/alien-signals/src/index.ts')).toBe('ecosystem-binding');
		expect(areaForPath('packages/radix/src/index.ts')).toBe('ecosystem-binding');
		expect(areaForPath('packages/octane-mcp-server/src/index.js')).toBe('mcp-server');
		expect(areaForPath('packages/adapter-vercel/src/index.ts')).toBe('deploy-adapter');
		expect(areaForPath('packages/adapter-cloudflare/src/index.js')).toBe('deploy-adapter');
		expect(areaForPath('packages/octane-evals/tools/run.mjs')).toBe('evals');
		expect(areaForPath('website/src/pages/index.tsrx')).toBe('website');
		expect(areaForPath('benchmarks/news/run.mjs')).toBe('benchmark');
		expect(areaForPath('.rulesync/rules/project.md')).toBe('rulesync-source');
	});

	it('recommends the adapter, evals, and website test projects', () => {
		const commands = validationFor(
			[
				'packages/adapter-vercel/src/index.ts',
				'packages/adapter-cloudflare/src/index.js',
				'packages/octane-evals/tools/run.mjs',
				'website/src/pages/index.tsrx',
			],
			'feature',
		);

		expect(commands).toContain(
			'./node_modules/.bin/vitest run packages/adapter-vercel/tests --project adapter-vercel',
		);
		expect(commands).toContain(
			'./node_modules/.bin/vitest run packages/adapter-cloudflare/tests --project adapter-cloudflare',
		);
		expect(commands).toContain(
			'./node_modules/.bin/vitest run packages/octane-evals/tests --project octane-evals',
		);
		expect(commands).toContain('./node_modules/.bin/vitest run website/tests --project website');
		expect(commands).toContain('pnpm typecheck');
	});

	it('hands typecheck:files route paths that a shell would otherwise expand', () => {
		const paths = [
			'benchmarks/tanstack-com/octane/src/routes/_library/$libraryId/$version.docs.$.tsrx',
			"website/src/routes/[slug]/it's.tsrx",
		];
		const command = validationFor(paths, 'feature').find((entry) =>
			entry.startsWith('pnpm typecheck:files '),
		);
		// Run the command's arguments through a real shell and read back what arrives.
		const argv = execFileSync(
			'/bin/sh',
			['-c', command.replace('pnpm typecheck:files', "printf '%s\\n'")],
			{ encoding: 'utf8' },
		);
		expect(argv.trimEnd().split('\n')).toEqual(paths);
	});

	it('typechecks the finished change by path, leaving out paths it deleted', async () => {
		const server = createServer({ repoRoot: resolve(PACKAGE_ROOT, '../..') });
		const client = new Client({ name: 'octane-mcp-test', version: '1.0.0' });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		try {
			await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
			const result = await client.callTool({
				name: 'octane_validate_plan',
				arguments: {
					paths: [
						'packages/zustand/src/index.ts',
						'packages/zustand/src/deleted-in-this-change.ts',
					],
					taskKind: 'feature',
				},
			});
			// typecheck:files rejects a path that does not exist, so naming the
			// deleted one would fail the run before it checked anything.
			expect(JSON.parse(result.content[0].text).commands).toContain(
				'pnpm typecheck:files packages/zustand/src/index.ts',
			);
		} finally {
			await client.close();
			await server.close();
		}
	});

	it('keeps the benchmark suite list in sync with the unified runner manifest', async () => {
		// BENCHMARK_SUITES is hand-maintained in index.js; the runner manifest in
		// benchmarks/bench.mjs is the source of truth. --list prints one suite
		// name per line, in manifest order.
		const repoRoot = resolve(PACKAGE_ROOT, '../..');
		const result = await runCommand(process.execPath, ['benchmarks/bench.mjs', '--list'], {
			cwd: repoRoot,
		});
		expect(result.code).toBe(0);
		const suites = result.stdout
			.split('\n')
			.map((line) => line.trim())
			.filter((line) => line && line !== 'Available suites:');
		expect(suites).toContain('tsrx-hydrate-module-slicing');
		expect(suites).toContain('tsrx-stable-hookful-propagation');
		expect(suites).toContain('tsrx-renderer-validation-ranges');
		expect(suites).toContain('tsrx-local-component-name-catalog');
		expect(suites).toEqual(BENCHMARK_SUITES);

		// The public MCP schema must accept every runner suite, not just keep
		// an exported helper list in sync.
		const server = createServer({ repoRoot });
		const client = new Client({ name: 'octane-mcp-test', version: '1.0.0' });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
		try {
			await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
			const tools = await client.listTools();
			const benchmark = tools.tools.find((tool) => tool.name === 'octane_benchmark');
			expect(benchmark?.inputSchema.properties?.benchmark?.enum).toEqual(['all', ...suites]);
		} finally {
			await client.close();
			await server.close();
		}
	});

	it('classifies every maintained binding and recommends its test project', () => {
		const paths = [...KNOWN_BINDING_PACKAGE_DIRS].map(
			(directory) => `packages/${directory}/src/index.ts`,
		);
		const commands = validationFor(paths, 'binding');

		for (const directory of KNOWN_BINDING_PACKAGE_DIRS) {
			expect(areaForPath(`packages/${directory}/src/index.ts`)).toBe('ecosystem-binding');
			expect(commands).toContain(
				`./node_modules/.bin/vitest run packages/${directory}/tests --project ${directory}`,
			);
		}
	});

	it('recommends validation commands from changed paths', () => {
		const commands = validationFor(
			[
				'packages/octane/src/runtime.ts',
				'packages/zustand/src/index.ts',
				'packages/radix/src/index.ts',
				'.rulesync/rules/project.md',
			],
			'core',
		);

		expect(commands).toContain('pnpm rules:generate');
		expect(commands).toContain(
			'./node_modules/.bin/vitest run packages/octane/tests --project octane',
		);
		expect(commands).toContain(
			'./node_modules/.bin/vitest run packages/zustand/tests --project zustand',
		);
		expect(commands).toContain(
			'./node_modules/.bin/vitest run packages/radix/tests --project radix',
		);
		expect(commands).toContain('pnpm typecheck');
		expect(commands).toContain('node benchmarks/bench.mjs --quick --ratios');
		expect(commands).toContain('pnpm format:check');
	});

	it('requires performance evidence and adversarial review for framework fundamentals', () => {
		const plan = engineeringPlanFor(
			{
				scope: 'framework-core',
				changeKind: 'refactor',
				paths: ['packages/octane/src/runtime.ts'],
			},
			true,
		);

		expect(plan.performanceSensitive).toBe(true);
		expect(plan.requiredSkills).toEqual([
			'build-octane-software',
			'octane-core-extend',
			'performance-audit',
		]);
		expect(plan.gates.performance).toContain(
			'Identify hot paths and record a relevant baseline before editing.',
		);
		expect(plan.gates.selfReview).toContain(
			'Resolve findings, rerun affected checks, and repeat the review on the final diff.',
		);
		expect(plan.validationCommands).toContain('node benchmarks/bench.mjs --quick --ratios');
	});

	it('routes binding work by ownership before choosing evidence', () => {
		const plan = engineeringPlanFor(
			{ scope: 'library', changeKind: 'feature', paths: ['packages/zustand/src/index.ts'] },
			true,
		);

		expect(plan.requiredSkills).toContain('react-library-port');
		expect(plan.requiredSkills).not.toContain('octane-react-library-port');
		expect(plan.gates.parity.join('\n')).toContain('update-bindings');
		expect(plan.gates.parity.join('\n')).toContain('direct upstream imports');
		expect(plan.gates.parity.join('\n')).toContain('For copied or rewritten code');
		expect(plan.gates.parity.join('\n')).toContain('Preserve strict legacy evidence');
		expect(plan.gates.parity.join('\n')).toContain('packages/<name>/UPSTREAM.md');
		expect(plan.gates.parity.join('\n')).toContain('divergence');
		expect(plan.gates.parity.join('\n')).toContain("pinned release's own suite");

		const applicationPlan = engineeringPlanFor(
			{ scope: 'application', changeKind: 'feature', paths: ['src/App.tsrx'] },
			true,
		);
		expect(applicationPlan.gates.parity).toBeUndefined();
		expect(applicationPlan.requiredSkills).not.toContain('react-library-port');
	});

	it('checks application and library work in a project with tsrx-tsc and doctor', () => {
		for (const scope of ['application', 'library']) {
			// Plain tsc skips .tsrx, so the plan names the typechecker that reads it.
			expect(engineeringPlanFor({ scope }).gates.correctness.join('\n')).toContain(
				"Typecheck with tsrx-tsc: the project's typecheck script when it runs tsrx-tsc",
			);
			// Inside the monorepo, the validation commands typecheck every change.
			const repoPlan = engineeringPlanFor(
				{ scope, paths: ['packages/zustand/src/index.ts'] },
				true,
			);
			expect(repoPlan.gates.correctness.join('\n')).not.toContain('tsrx-tsc');
			expect(repoPlan.validationCommands).toContain(
				'pnpm typecheck:files packages/zustand/src/index.ts',
			);
			const [gate] = engineeringPlanFor({ scope }).gates.handoff;
			expect(gate).toContain("octane_doctor with scope 'changed'");
			// The skill's stop condition: Strong findings are advisories, and the
			// change must not lower the score, which doctor leaves null when it
			// had nothing to compare.
			expect(gate).toContain('advisories included');
			expect(gate).toContain('scope.difference is not negative');
			expect(gate).toContain('a null difference means there was nothing to compare');
			// Inside the monorepo, the repository's validation commands own the handoff.
			expect(engineeringPlanFor({ scope }, true).gates.handoff.join('\n')).not.toContain(
				'octane_doctor',
			);
		}
		expect(engineeringPlanFor({ scope: 'framework-core' }).gates.handoff.join('\n')).not.toContain(
			'octane_doctor',
		);
	});

	it('blocks framework-core plans when maintainer tools are unavailable', () => {
		const plan = engineeringPlanFor({ scope: 'framework-core', changeKind: 'bug' });

		expect(plan.requiredSkills).toEqual(['build-octane-software']);
		expect(plan.blockingConditions).toContain(
			'Framework-core work requires the MCP server to run against an Octane monorepo checkout. Set OCTANE_REPO_ROOT, reconnect, and request this plan again so maintainer skills and repository validation are available.',
		);
		expect(plan.gates.correctness).toContain(
			'Reproduce the bug through a realistic public boundary and verify that the test has a credible pre-fix failure.',
		);
	});

	it('keeps performance gates and validation commands aligned', () => {
		const performancePlan = engineeringPlanFor(
			{ scope: 'application', changeKind: 'performance' },
			true,
		);
		const flaggedPlan = engineeringPlanFor(
			{ scope: 'library', changeKind: 'feature', performanceSensitive: true },
			true,
		);

		for (const plan of [performancePlan, flaggedPlan]) {
			expect(plan.performanceSensitive).toBe(true);
			expect(plan.gates.performance).toContain(
				'Identify hot paths and record a relevant baseline before editing.',
			);
			expect(plan.validationCommands).toContain('node benchmarks/bench.mjs --quick --ratios');
		}
	});

	it('routes to the engineering gates without restating them at initialization', async () => {
		// Initialization instructions are injected into every session, so they stay
		// short and point at the tool. The gates themselves must still be reachable
		//: that is the contract, not any particular wording.
		const server = createServer({ repoRoot: resolve(PACKAGE_ROOT, '../..') });
		const client = new Client({ name: 'octane-mcp-test', version: '1.0.0' });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

		try {
			await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
			const instructions = client.getInstructions();
			expect(instructions).toContain('octane_engineering_plan');
			expect(instructions.length).toBeLessThan(600);
			// The monorepo typechecks with octane-tsc through its validation commands.
			expect(instructions).not.toContain('tsrx-tsc');

			const tools = await client.listTools();
			expect(tools.tools.map((tool) => tool.name)).toContain('octane_engineering_plan');

			const plan = await client.callTool({
				name: 'octane_engineering_plan',
				arguments: { scope: 'framework-core', changeKind: 'performance' },
			});
			const body = plan.content[0].text;
			expect(body).toContain('Identify hot paths and record a relevant baseline before editing.');
			expect(body).toContain('build-octane-software');
		} finally {
			await client.close();
			await server.close();
		}
	});

	it('names the typecheck and doctor handoff at initialization outside the monorepo', async () => {
		// Hosts that defer tool loading show only tool names, so an agent that
		// never calls octane_engineering_plan must still see these two checks.
		const { client, close } = await connectUserServer();
		try {
			const instructions = client.getInstructions();
			expect(instructions).toContain('octane_engineering_plan');
			expect(instructions).toContain('typecheck with tsrx-tsc');
			expect(instructions).toContain("octane_doctor with scope 'changed'");
			expect(instructions.length).toBeLessThan(600);
		} finally {
			await close();
		}
	});

	it('serves the project map from both generated, CI-gated sources', async () => {
		// A hand-written map is the copy free to drift, which is why the old one
		// did. Both halves here are regenerated and checked by CI.
		const server = createServer({ repoRoot: resolve(PACKAGE_ROOT, '../..') });
		const client = new Client({ name: 'octane-mcp-test', version: '1.0.0' });
		const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

		try {
			await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
			const map = (await client.callTool({ name: 'octane_project_map', arguments: {} })).content[0]
				.text;
			expect(map).toContain('Your React instincts are the main failure mode here');
			expect(map).toContain('Package inventory (generated)');
			expect(map).toContain('framework binding');
		} finally {
			await client.close();
			await server.close();
		}
	});

	it('detects the octane monorepo for repo-mode tools', async () => {
		expect(isOctaneRepo(resolve(PACKAGE_ROOT, '../..'))).toBe(true);
		const elsewhere = await mkdtemp(join(tmpdir(), 'octane-mcp-test-'));
		expect(isOctaneRepo(elsewhere)).toBe(false);
	});

	it('ships every bundled skill inside the package', async () => {
		for (const file of Object.values(BUNDLED_SKILLS)) {
			expect(existsSync(resolve(PACKAGE_ROOT, file))).toBe(true);
			const body = await readFile(resolve(PACKAGE_ROOT, file), 'utf8');
			expect(body).toMatch(/^# Skill:/);
		}
	});

	it('serves every bundled skill on disk, and only skills that exist', () => {
		// The one-directional check above catches a dangling entry; this one
		// catches a skill file added without registering it.
		const onDisk = readdirSync(resolve(PACKAGE_ROOT, 'skills'))
			.filter((file) => file.endsWith('.md'))
			.map((file) => file.replace(/\.md$/, ''))
			.sort();
		expect(Object.keys(BUNDLED_SKILLS).sort()).toEqual(onDisk);
		for (const [name, file] of Object.entries(BUNDLED_SKILLS)) {
			expect(file).toBe(`skills/${name}.md`);
		}
	});

	it('serves the Strong migration skill to projects outside the monorepo', async () => {
		const { client, close } = await connectUserServer();
		try {
			const { tools } = await client.listTools();
			const skill = tools.find((tool) => tool.name === 'octane_skill');
			expect(skill?.inputSchema.properties?.name?.enum).toContain('migrate-to-strong');
			expect(skill?.description).toContain('migrate-to-strong');
			const result = await client.callTool({
				name: 'octane_skill',
				arguments: { name: 'migrate-to-strong' },
			});
			const body = result.content[0].text;
			expect(body).toMatch(/^# Skill:/);
			for (const step of [
				'octane analyze --strong-preview',
				'octane analyze --strong-preview --fix',
				'"use strong"',
				'octane_strong_explain',
				'--strong-baseline init',
				'compiler: { strong: true }',
			]) {
				expect(body).toContain(step);
			}
		} finally {
			await close();
		}
	});

	it('serves the doctor skill, which names the changed-scope run and no rule', async () => {
		const { client, close } = await connectUserServer();
		try {
			const { tools } = await client.listTools();
			const skill = tools.find((tool) => tool.name === 'octane_skill');
			expect(skill?.inputSchema.properties?.name?.enum).toContain('octane-doctor');
			expect(skill?.description).toContain('octane-doctor');
			const result = await client.callTool({
				name: 'octane_skill',
				arguments: { name: 'octane-doctor' },
			});
			const body = result.content[0].text;
			// The tool first, then a command that runs where no `octane` bin is installed.
			expect(body).toContain('`octane_doctor` tool');
			expect(body).toContain('npx @octanejs/cli doctor --scope changed --json');
			// Rules ship with the installed octane, so a skill that named them would go stale.
			expect(body).not.toMatch(/OCTANE_[A-Z]/);
		} finally {
			await close();
		}
	});

	it('keeps the Strong migration table in step with the recipe catalog', async () => {
		// The skill's React-idiom table names each recipe by id so an agent can
		// fetch it with octane_strong_explain. Every id it names must exist, and
		// every recipe must have a row.
		const body = await readFile(resolve(PACKAGE_ROOT, 'skills/migrate-to-strong.md'), 'utf8');
		const recipeIds = new Set(STRONG_RECIPES.map((recipe) => recipe.id));
		const named = new Set(
			[...body.matchAll(/^\|.*\(`([a-z][a-z-]*)`\) \|/gm)].map((match) => match[1]),
		);
		expect(named).toEqual(recipeIds);
		for (const recipe of STRONG_RECIPES) {
			const row = body.split('\n').find((line) => line.includes(`(\`${recipe.id}\`)`));
			for (const code of recipe.codes) expect(row).toContain(code);
		}
	});

	it('names only diagnostic codes the compiler or the Strong catalog defines', async () => {
		// A skill that names a renamed or invented code sends an agent hunting
		// for a diagnostic that never fires. Strong codes must be catalogued;
		// any other code must still be raised by the compiler or CLI.
		const catalogued = new Set(STRONG_DIAGNOSTICS.map((entry) => entry.code));
		const emitterSource = [
			...filesUnder(resolve(REPO_ROOT, 'packages/octane/src'), /\.(?:js|ts)$/),
			...filesUnder(resolve(REPO_ROOT, 'packages/cli/src'), /\.js$/),
		]
			.filter((file) => !file.endsWith('strong-diagnostics.js'))
			.map((file) => readFileSync(file, 'utf8'))
			.join('\n');
		const unknown = [];
		for (const file of Object.values(BUNDLED_SKILLS)) {
			const body = await readFile(resolve(PACKAGE_ROOT, file), 'utf8');
			for (const [code] of body.matchAll(DIAGNOSTIC_CODE)) {
				const known = code.startsWith('OCTANE_STRONG_')
					? catalogued.has(code)
					: catalogued.has(code) || emitterSource.includes(`'${code}'`);
				if (!known) unknown.push(`${file}: ${code}`);
			}
		}
		expect(unknown).toEqual([]);
	});

	it('serves every RuleSync skill, and only skills that exist', async () => {
		// Checking that each mapped path resolves catches a dangling entry but not
		// a missing one, which is how authoring-tsrx was added to .rulesync and
		// stayed unreachable through octane_skill. Compare both directions.
		const repoRoot = resolve(PACKAGE_ROOT, '../..');
		const onDisk = readdirSync(resolve(repoRoot, '.rulesync/skills'), { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();

		expect(REPO_SKILLS['react-library-port']).toBe('.rulesync/skills/react-library-port/SKILL.md');
		expect(Object.keys(REPO_SKILLS).sort()).toEqual(onDisk);

		for (const file of Object.values(REPO_SKILLS)) {
			expect(file.startsWith('.rulesync/skills/')).toBe(true);
			expect(existsSync(resolve(repoRoot, file))).toBe(true);
			const body = await readFile(resolve(repoRoot, file), 'utf8');
			expect(body).toMatch(/^---\n[\s\S]*?\ndescription: /);
		}
	});

	it('runs the React port scaffolder wrapper', async () => {
		const repoRoot = await mkdtemp(join(tmpdir(), 'octane-mcp-test-'));
		await mkdir(join(repoRoot, 'scripts'), { recursive: true });
		await mkdir(join(repoRoot, 'react'), { recursive: true });
		await writeFile(
			join(repoRoot, 'scripts/scaffold-react-port.mjs'),
			"import { writeFileSync } from 'node:fs';\nconst out = process.argv[process.argv.indexOf('--out') + 1];\nwriteFileSync(out, 'generated');\nconsole.log('ok');\n",
		);
		await writeFile(join(repoRoot, 'react/source-test.js'), "it('works', () => {});\n");

		const result = await scaffoldReactPort(repoRoot, {
			reactTestFile: 'react/source-test.js',
			outFile: 'ported.test.ts',
		});

		expect(result.code).toBe(0);
		expect(result.stdout).toContain('ok');
		await expect(readFile(join(repoRoot, 'ported.test.ts'), 'utf8')).resolves.toBe('generated');
	});
});

describe('octane_strong_explain', () => {
	it('is registered outside the monorepo with a trigger description', async () => {
		const { client, close } = await connectUserServer();
		try {
			const { tools } = await client.listTools();
			const tool = tools.find((entry) => entry.name === 'octane_strong_explain');
			expect(tool).toBeDefined();
			expect(tool.description).toContain('OCTANE_STRONG_');
			expect(tool.description).toContain('octane analyze');
			expect(Object.keys(tool.inputSchema.properties ?? {}).sort()).toEqual(['code', 'recipe']);
			expect(tool.inputSchema.required ?? []).toEqual([]);
			expect(tool.description).toBe(STRONG_EXPLAIN_TOOL.description);
		} finally {
			await close();
		}
	});

	it('explains every code the compiler catalog defines', async () => {
		// The catalog source, not the generated JSON, is the list a stale copy
		// would miss.
		expect(STRONG_CATALOG.diagnostics.map((entry) => entry.code)).toEqual(
			STRONG_DIAGNOSTICS.map((entry) => entry.code),
		);
		const { client, close } = await connectUserServer();
		try {
			for (const entry of STRONG_DIAGNOSTICS) {
				const result = await client.callTool({
					name: 'octane_strong_explain',
					arguments: { code: entry.code },
				});
				expect(result.isError).toBeFalsy();
				const body = result.content[0].text;
				expect(body.startsWith(`# ${entry.code}\n`)).toBe(true);
				expect(body).toContain(`Severity: ${entry.severity}`);
				expect(body).toContain(entry.detects);
				expect(body).toContain(entry.replacement);
				expect(body).toContain(
					`https://octanejs.dev/docs/strong-mode#${entry.code.toLowerCase().replaceAll('_', '-')}`,
				);
				for (const primitive of entry.primitives ?? []) expect(body).toContain(`\`${primitive}\``);
				for (const recipe of STRONG_RECIPES) {
					const listed = body.includes(`(\`${recipe.id}\`)`);
					expect(listed).toBe(recipe.codes.includes(entry.code));
				}
			}
		} finally {
			await close();
		}
	});

	it('shows each recipe as React idiom, Strong replacement, and both sources', () => {
		const { ok, text: body } = explainStrong({ code: 'OCTANE_STRONG_RENDER_REF_WRITE' });
		expect(ok).toBe(true);
		for (const id of ['lazy-ref', 'latest-ref']) {
			const recipe = STRONG_RECIPES.find((entry) => entry.id === id);
			expect(body).toContain(recipe.react);
			expect(body).toContain(recipe.strong);
			expect(body).toContain(recipe.note);
			expect(body).toContain(`https://octanejs.dev/docs/strong-mode#recipe-${id}`);
			// The served sources carry the directive that makes the example Strong.
			expect(body).toContain(`\`\`\`tsrx\n"use strong";\n${recipe.before.trimEnd()}\n\`\`\``);
			expect(body).toContain(`\`\`\`tsrx\n"use strong";\n${recipe.after.trimEnd()}\n\`\`\``);
		}
	});

	it('accepts the short, lowercase, bracketed, and linked forms of a code', () => {
		const expected = explainStrong({ code: 'OCTANE_STRONG_RENDER_REF_READ' }).text;
		for (const code of [
			'RENDER_REF_READ',
			'render_ref_read',
			'  octane_strong_render_ref_read ',
			'[OCTANE_STRONG_RENDER_REF_READ]',
			'https://octanejs.dev/docs/strong-mode#octane-strong-render-ref-read',
		]) {
			expect(explainStrong({ code })).toEqual({ ok: true, text: expected });
		}
		// The one catalogued code without the Strong prefix.
		expect(explainStrong({ code: 'native_text_onchange' }).text).toMatch(
			/^# OCTANE_NATIVE_TEXT_ONCHANGE\n/,
		);
	});

	it('returns one recipe by id', async () => {
		const { client, close } = await connectUserServer();
		try {
			const result = await client.callTool({
				name: 'octane_strong_explain',
				arguments: { recipe: 'Layout-Measurement' },
			});
			expect(result.isError).toBeFalsy();
			const body = result.content[0].text;
			expect(body).toMatch(/^# Render from a DOM measurement \(`layout-measurement`\)/);
			expect(body).toContain('useLayoutSnapshot');
			expect(body).toContain('OCTANE_STRONG_EFFECT_STATE_UPDATE');
		} finally {
			await close();
		}
	});

	it('returns the index of codes by section and the recipes with no arguments', async () => {
		const { client, close } = await connectUserServer();
		try {
			const result = await client.callTool({ name: 'octane_strong_explain', arguments: {} });
			const body = result.content[0].text;
			for (const section of STRONG_CATALOG.sections) expect(body).toContain(`## ${section.title}`);
			for (const entry of STRONG_DIAGNOSTICS) expect(body).toContain(`\`${entry.code}\``);
			for (const recipe of STRONG_RECIPES) expect(body).toContain(`\`${recipe.id}\``);
			expect(body).toContain('migrate-to-strong');
		} finally {
			await close();
		}
	});

	it('reports an unknown code as an error that lists the closest codes', async () => {
		const { client, close } = await connectUserServer();
		try {
			const typo = await client.callTool({
				name: 'octane_strong_explain',
				arguments: { code: 'RENDER_REF_RAED' },
			});
			expect(typo.isError).toBe(true);
			const body = typo.content[0].text;
			expect(body).toContain('Unknown Strong diagnostic code `RENDER_REF_RAED`');
			const suggested = [...body.matchAll(/^- `(OCTANE_[A-Z_]+)`$/gm)].map((match) => match[1]);
			expect(suggested[0]).toBe('OCTANE_STRONG_RENDER_REF_READ');
			expect(suggested.length).toBeLessThanOrEqual(5);

			const recipe = await client.callTool({
				name: 'octane_strong_explain',
				arguments: { recipe: 'lazy-init' },
			});
			expect(recipe.isError).toBe(true);
			expect(recipe.content[0].text).toContain('`lazy-ref`');
		} finally {
			await close();
		}
	});
});

describe('octane_doctor', () => {
	/** A project with no octane installed, which doctor fails on its setup. */
	async function bareProject() {
		const root = await realpath(await mkdtemp(join(tmpdir(), 'octane-mcp-doctor-')));
		await writeFile(join(root, 'package.json'), '{ "name": "app", "private": true }\n');
		return root;
	}

	it("returns doctor's report for the server's project, also when a finding fails the run", async () => {
		const root = await bareProject();
		const { client, close } = await connectUserServer(root);
		try {
			const result = await client.callTool({ name: 'octane_doctor', arguments: { scope: 'full' } });
			expect(result.isError).toBeFalsy();
			const report = JSON.parse(result.content[0].text);
			expect(report.project.root).toBe(root);
			expect(report.ok).toBe(false);
			expect(report.findings.length).toBeGreaterThan(0);
			expect(report.score.value).toBeLessThan(100);
			expect(report.scope.mode).toBe('full');
		} finally {
			await close();
		}
	});

	it('checks the changed scope against a given base, and reports a base git cannot use as an error', async () => {
		const root = await bareProject();
		const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
		git('init', '-q');
		git('add', '-A');
		git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init');
		const { client, close } = await connectUserServer();
		try {
			const changed = await client.callTool({
				name: 'octane_doctor',
				arguments: { projectRoot: root, base: 'HEAD' },
			});
			const report = JSON.parse(changed.content[0].text);
			expect(report.project.root).toBe(root);
			expect(report.scope).toMatchObject({ mode: 'changed', baseKind: 'merge-base' });

			const missing = await client.callTool({
				name: 'octane_doctor',
				arguments: { projectRoot: root, base: 'no-such-branch' },
			});
			expect(missing.isError).toBe(true);
			expect(missing.content[0].text).toContain('no merge base of HEAD and `no-such-branch`');
		} finally {
			await close();
		}
	});

	it('rejects a misnamed project path instead of checking the server cwd', async () => {
		const root = await bareProject();
		const { client, close } = await connectUserServer();
		try {
			for (const name of ['cwd', 'root']) {
				const result = await client.callTool({
					name: 'octane_doctor',
					arguments: { scope: 'full', [name]: root },
				});
				expect(result.isError).toBe(true);
				expect(result.content[0].text).toContain('Unrecognized key');
				expect(result.content[0].text).toContain(`"${name}"`);
			}
		} finally {
			await close();
		}
	});
});

describe('agent driver tools', () => {
	it('lists the app operations and asks for an open app before using one', async () => {
		const { client, close } = await connectUserServer();
		try {
			const { tools } = await client.listTools();
			const names = tools.map((tool) => tool.name).filter((name) => name.startsWith('octane_app_'));
			expect(names.sort()).toEqual([
				'octane_app_clock',
				'octane_app_close',
				'octane_app_hydration',
				'octane_app_logs',
				'octane_app_open',
				'octane_app_perf',
				'octane_app_screenshot',
				'octane_app_state',
				'octane_app_tap',
				'octane_app_tree',
				'octane_app_type',
			]);
			for (const name of ['octane_app_tree', 'octane_app_perf', 'octane_app_hydration']) {
				const result = await client.callTool({ name, arguments: {} });
				expect(result.isError).toBe(true);
				expect(result.content[0].text).toContain('octane_app_open');
			}
		} finally {
			await close();
		}
	});
});

describe('octane_move_to_worker', () => {
	// A project with the workspace's octane installed, and a Strong module
	// whose handler a worker helps and whose other handler it would not.
	const APP = `'use strong';
import { useState } from 'octane';

type Row = { id: number; n: number };

export function WordCount() @{
	const [total, setTotal] = useState(0);
	<label>
		{String(total)}
		<textarea
			onInput={(event) => {
				let sum = 0;
				for (const line of event.currentTarget.value.split('\\n')) sum += line.split(' ').length;
				setTotal(sum);
			}}
		/>
	</label>
}

export function SortRows(props: { rows: Row[] }) @{
	const [sorted, setSorted] = useState(() => props.rows);
	<button onClick={() => setSorted([...props.rows].sort((a, b) => a.n - b.n))}>
		{String(sorted.length)}
	</button>
}
`;
	const lineOf = (needle) => APP.slice(0, APP.indexOf(needle)).split('\n').length;

	async function project() {
		const root = await mkdtemp(join(tmpdir(), 'octane-mcp-move-'));
		await mkdir(join(root, 'node_modules'));
		await symlink(resolve(REPO_ROOT, 'packages/octane'), join(root, 'node_modules/octane'), 'dir');
		await mkdir(join(root, 'src'));
		await writeFile(join(root, 'src/App.tsrx'), APP);
		return root;
	}

	it('moves the work at the line and column the long-task warning names into the module worker block', async () => {
		const root = await project();
		const { client, close } = await connectUserServer(root);
		try {
			const line = lineOf('<textarea');
			const result = await client.callTool({
				name: 'octane_move_to_worker',
				arguments: { file: 'src/App.tsrx', line, column: 2, name: 'countWords' },
			});
			expect(result.isError).toBeFalsy();
			expect(result.content[0].text).toMatch(/^Moved\. .*A worker helps here/);
			const moved = await readFile(join(root, 'src/App.tsrx'), 'utf8');
			expect(moved).toContain('module worker {');
			expect(moved).toContain('await countWords(event.currentTarget.value)');
			// The rewritten module still compiles, Strong checks included.
			const { compile } = await import('../../octane/src/compiler/index.js');
			expect(() => compile(moved, join(root, 'src/App.tsrx'), { dev: true })).not.toThrow();
		} finally {
			await close();
		}
	});

	it('answers with the verdict, and leaves the file alone, where a worker would not help', async () => {
		const root = await project();
		const { client, close } = await connectUserServer(root);
		try {
			const result = await client.callTool({
				name: 'octane_move_to_worker',
				arguments: { file: join(root, 'src/App.tsrx'), line: lineOf('<button') },
			});
			expect(result.isError).toBeFalsy();
			expect(result.content[0].text).toMatch(/^Not moved\. .*would not help/);
			expect(await readFile(join(root, 'src/App.tsrx'), 'utf8')).toBe(APP);

			// A line with no handler, effect or render to move is an error.
			const nothing = await client.callTool({
				name: 'octane_move_to_worker',
				arguments: { file: 'src/App.tsrx', line: lineOf('type Row') },
			});
			expect(nothing.isError).toBe(true);
			expect(nothing.content[0].text).toContain('Nothing at src/App.tsrx:');
		} finally {
			await close();
		}
	});

	it('names a compiler that cannot make the move', async () => {
		// An octane without its compiler, and one whose compiler predates the action.
		for (const [files, message] of [
			[
				{ 'package.json': '{ "name": "octane", "exports": { ".": "./index.js" } }' },
				'`octane/compiler` does not resolve',
			],
			[
				{
					'package.json': '{ "name": "octane", "exports": { "./compiler": "./compiler.js" } }',
					'compiler.js': 'export function compile() {}',
				},
				'no "Move to module worker" action',
			],
		]) {
			const root = await mkdtemp(join(tmpdir(), 'octane-mcp-move-'));
			await mkdir(join(root, 'node_modules/octane'), { recursive: true });
			for (const [name, body] of Object.entries(files))
				await writeFile(join(root, 'node_modules/octane', name), body);
			await writeFile(join(root, 'App.tsrx'), APP);
			const { client, close } = await connectUserServer(root);
			try {
				const result = await client.callTool({
					name: 'octane_move_to_worker',
					arguments: { file: 'App.tsrx', line: 1 },
				});
				expect(result.isError).toBe(true);
				expect(result.content[0].text).toContain(message);
			} finally {
				await close();
			}
		}
	});
});

describe('start through npx', () => {
	it('answers initialize when started through a symlink', async () => {
		const dir = await mkdtemp(join(tmpdir(), 'octane-mcp-bin-'));
		const link = join(dir, 'octane-mcp-server');
		await symlink(resolve(PACKAGE_ROOT, 'src/index.js'), link);

		const request = {
			jsonrpc: '2.0',
			id: 1,
			method: 'initialize',
			params: {
				protocolVersion: '2025-06-18',
				capabilities: {},
				clientInfo: { name: 'test', version: '1' },
			},
		};
		const output = execFileSync(process.execPath, [link], {
			input: `${JSON.stringify(request)}\n`,
			encoding: 'utf8',
			timeout: 15_000,
		});

		expect(output).not.toBe('');
		expect(JSON.parse(output)).toMatchObject({ id: 1, result: { serverInfo: { name: 'octane' } } });
	});
});
