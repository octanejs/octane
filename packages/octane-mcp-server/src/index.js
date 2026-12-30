#!/usr/bin/env node
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
	bridgeReport,
	KNOWN_BINDINGS,
	KNOWN_BINDING_PACKAGE_DIRS,
	UPSTREAM_ADAPTERS,
} from './bridge.js';
import { registerAgentTools } from './agent.js';
import { explainStrong, STRONG_EXPLAIN_TOOL } from './strong.js';
import { moveToWorkerInFile } from './worker-move.js';

const __filename = fileURLToPath(import.meta.url);
const PACKAGE_ROOT = resolve(dirname(__filename), '..');

// Bundled skills ship with the npm package and work in ANY project using
// octane. Repo skills are read from the RuleSync source, not a generated copy,
// so this server and every per-agent output (.claude/skills, .github/skills,
// …) serve the same text. They cover maintainer workflows: triage, PRs, core
// changes, and are only available when the server runs against a checkout.
export const BUNDLED_SKILLS = {
	'bridge-react-package': 'skills/bridge-react-package.md',
	'build-octane-software': 'skills/build-octane-software.md',
	'migrate-react-component': 'skills/migrate-react-component.md',
	'migrate-to-strong': 'skills/migrate-to-strong.md',
	'octane-doctor': 'skills/octane-doctor.md',
	'react-divergences': 'skills/react-divergences.md',
	'setup-ssr': 'skills/setup-ssr.md',
};

export const REPO_SKILLS = {
	'authoring-tsrx': '.rulesync/skills/authoring-tsrx/SKILL.md',
	'bug-hunter': '.rulesync/skills/bug-hunter/SKILL.md',
	'concise-code': '.rulesync/skills/concise-code/SKILL.md',
	'create-a-pr': '.rulesync/skills/create-a-pr/SKILL.md',
	'handle-issue': '.rulesync/skills/handle-issue/SKILL.md',
	'octane-core-extend': '.rulesync/skills/octane-core-extend/SKILL.md',
	'perf-review': '.rulesync/skills/perf-review/SKILL.md',
	'performance-audit': '.rulesync/skills/performance-audit/SKILL.md',
	// Stable entry point routes maintenance and React implementation ports.
	'react-library-port': '.rulesync/skills/react-library-port/SKILL.md',
	'octane-react-library-port': '.rulesync/skills/octane-react-library-port/SKILL.md',
	'resolve-octane-defect': '.rulesync/skills/resolve-octane-defect/SKILL.md',
	triage: '.rulesync/skills/triage/SKILL.md',
	'update-bindings': '.rulesync/skills/update-bindings/SKILL.md',
};

// Suite names from the unified runner manifest (`SUITES` in
// benchmarks/bench.mjs; `node benchmarks/bench.mjs --list` prints the same
// set). index.test.js keeps this list in sync with the runner.
export const BENCHMARK_SUITES = [
	'js-framework',
	'js-framework-reorder',
	'todomvc',
	'weather-app',
	'weather-app-lighthouse',
	'chat-stream',
	'chat-switching',
	'streamdown-hosted',
	'svg-dashboard',
	'uibench',
	'dbmon',
	'recursive-context',
	'spa-navigation',
	'scoped-signals',
	'alien-signals-upstream',
	'scoped-signals-trace',
	'scoped-native-reads',
	'signal-dom-bindings',
	'signal-favoring',
	'news',
	'hydration-interactivity',
	'hydration-stress',
	'lifecycle-memory',
	'controlled-form',
	'external-store-fanout',
	'external-store-integrations',
	'scheduler-responsiveness',
	'suspense-recovery',
	'event-delegation',
	'application-composition',
	'scaling-curves',
	'dev-form-diagnostics',
	'scheduler-depth',
	'hydration-range-compaction',
	'deferred-hydration-boundaries',
	'hydration-render-phase-queue',
	'app-frame-hydration',
	'behavior-root-events',
	'radix-collection-order',
	'router-dispatch',
	'visx-categorical-scale',
	'style-unitless',
	'rspack-css-graph',
	'floating-tree-navigation',
	'ink-cursor-update',
	'manifest-cache-invalidation',
	'vite-client-assets',
	'store-selector-fanout',
	'hook-store-composition',
	'base-ui-components',
	'activity',
	'effectful-list',
	'list-clear',
	'memo-wall',
	'portal-swarm',
	'react-hosted-islands',
	'ssr-throughput',
	'ssr-scope-keys',
	'streaming-ssr',
	'conversation-streaming',
	'ssr-replay-streaming',
	'ssr-final-metadata',
	'ssr-final-replay',
	'audit-981-coverage',
	'view-transitions',
	'view-transition-select',
	'ssr-http',
	'streaming-backpressure',
	'ssr-workerd',
	'tanstack-start',
	'dbmon-deopt',
	'js-framework-deopt',
	'async-waterfall',
	'router-data',
	'async-composition',
	'lynx-list',
	'lynx-handle-retirement',
	'universal-leaf-update',
	'universal-for-row-memo',
	'universal-template-programs',
	'universal-object-teardown',
	'universal-template-events',
	'universal-native-hover',
	'universal-prop-shapes',
	'universal-materialization',
	'universal-preparation',
	'universal-retention',
	'universal-owner-drafts',
	'universal-hook-slot',
	'universal-draft-lookup',
	'scoped-descriptor-shapes',
	'memo-wrapper-shapes',
	'runtime-object-shapes',
	'universal-external-store',
	'universal-transition-slicing',
	'lynx-render',
	'lynx-table',
	'lynx-table-web',
	'lynx-bundle-size',
	'codegen-size',
	'dom-binding-fixed-props',
	'hook-memo',
	'render-values',
	'body-ownership',
	'dom-attributes',
	'transition-hooks',
	'time-slicing',
	'template-call-memo',
	'dom-template-mount',
	'compiler-throughput',
	'tsrx-component-graph',
	'tsrx-void-memo-aliases',
	'tsrx-hydrate-module-slicing',
	'tsrx-stable-hookful-propagation',
	'tsrx-renderer-validation-ranges',
	'tsrx-local-component-name-catalog',
	'tsrx-jsx-return-branches',
	'text-type-roots',
	'tsrx-nesting-diagnostics',
	'tsrx-renderer-selection',
	'tsrx-native-change-analysis',
	'tsrx-vite-preflight-parsing',
	'bundle-size',
	'bundle-reachability',
	'three-renderer',
	'three-bundle-size',
	'root-transactions',
	'descriptor-renderer',
	'runtime-style-dedup',
	'empty-host-children',
	'layout-churn',
	'passive-scheduling',
	'client-hot-paths',
	'compiler-output',
	'hooks-runtime',
	'effect-scheduling',
	'spread-hosts',
];

const DEFAULT_TIMEOUT_MS = 120_000;

export function instructionsFor(repoMode) {
	// This text is injected into every session of every connected agent, whether
	// or not it touches Octane, so it stays short. The gates themselves live in
	// octane_engineering_plan, and each tool's own description says when to call
	// it. Hosts that defer tool loading show an agent only tool names until it
	// loads one, so outside the monorepo the handoff checks are named here too:
	// an agent that never calls the plan still sees them.
	const common =
		"Octane is a compiler-first UI framework with React's programming model, so React habits are the main source of wrong changes here. Before creating or materially changing Octane code, call octane_engineering_plan: it returns the gates that apply and names the skills to load.";
	return repoMode
		? `${common} Inside this monorepo checkout it also returns the repository validation commands for the paths you changed.`
		: `${common} Before reporting such a change done, typecheck with tsrx-tsc (plain tsc cannot read .tsrx) and call octane_doctor with scope 'changed'.`;
}

export function text(content) {
	return { content: [{ type: 'text', text: content }] };
}

export function isOctaneRepo(root) {
	return existsSync(resolve(root, 'packages/octane/src/runtime.ts'));
}

export function areaForPath(path) {
	if (path.startsWith('packages/octane/src/compiler/')) return 'compiler';
	if (path.startsWith('packages/octane/src/server/') || path.includes('runtime.server'))
		return 'ssr';
	if (path.startsWith('packages/octane/src/runtime') || path === 'packages/octane/src/index.ts') {
		return 'core-runtime';
	}
	if (path.startsWith('packages/octane/tests/')) return 'core-tests';
	if (path.startsWith('packages/app-core/')) return 'metaframework-core';
	if (path.startsWith('packages/rspack-plugin-octane/')) return 'rspack-plugin';
	if (path.startsWith('packages/rsbuild-plugin-octane/')) return 'rsbuild-plugin';
	if (path.startsWith('packages/vite-plugin-octane/')) return 'vite-plugin';
	if (/^packages\/adapter-[^/]+\//.test(path)) return 'deploy-adapter';
	if (path.startsWith('packages/octane-evals/')) return 'evals';
	if (path.startsWith('packages/octane-mcp-server/')) return 'mcp-server';
	const packageMatch = path.match(/^packages\/([^/]+)\//);
	if (packageMatch && KNOWN_BINDING_PACKAGE_DIRS.has(packageMatch[1])) {
		return 'ecosystem-binding';
	}
	if (path.startsWith('benchmarks/')) return 'benchmark';
	if (path.startsWith('website/')) return 'website';
	if (path.startsWith('.rulesync/')) return 'rulesync-source';
	if (path.startsWith('.codex/') || path.startsWith('.claude/')) {
		return 'agent-instructions';
	}
	if (path.startsWith('docs/') || path.endsWith('.md')) return 'docs';
	return 'repo-tooling';
}

// Route files name params with `$` and `[]`, which a shell would expand.
function shellQuote(path) {
	return /^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;
}

export function validationFor(paths, taskKind, exists = () => true) {
	const areas = new Set(paths.map(areaForPath));
	const commands = new Set();

	if (areas.has('rulesync-source')) commands.add('pnpm rules:generate');
	if (
		areas.has('core-runtime') ||
		areas.has('compiler') ||
		areas.has('ssr') ||
		areas.has('core-tests')
	) {
		commands.add('./node_modules/.bin/vitest run packages/octane/tests --project octane');
	}
	if (areas.has('ecosystem-binding')) {
		for (const path of paths) {
			const match = path.match(/^packages\/([^/]+)\//);
			if (match && KNOWN_BINDING_PACKAGE_DIRS.has(match[1])) {
				commands.add(
					`./node_modules/.bin/vitest run packages/${match[1]}/tests --project ${match[1]}`,
				);
			}
		}
	}
	if (areas.has('mcp-server')) {
		commands.add(
			'./node_modules/.bin/vitest run packages/octane-mcp-server --project octane-mcp-server',
		);
	}
	if (areas.has('evals')) {
		commands.add(
			'./node_modules/.bin/vitest run packages/octane-evals/tests --project octane-evals',
		);
	}
	if (areas.has('website')) {
		commands.add('./node_modules/.bin/vitest run website/tests --project website');
	}
	if (areas.has('metaframework-core')) {
		commands.add('./node_modules/.bin/vitest run packages/app-core/tests --project app-core');
	}
	if (areas.has('rspack-plugin')) {
		commands.add(
			'./node_modules/.bin/vitest run packages/rspack-plugin-octane/tests --project rspack-plugin',
		);
	}
	if (areas.has('rsbuild-plugin')) {
		commands.add(
			'./node_modules/.bin/vitest run packages/rsbuild-plugin-octane/tests --project rsbuild-plugin',
		);
	}
	if (areas.has('vite-plugin')) {
		commands.add(
			'./node_modules/.bin/vitest run packages/vite-plugin-octane/tests --project vite-plugin',
		);
	}
	if (areas.has('deploy-adapter')) {
		for (const path of paths) {
			const match = path.match(/^packages\/(adapter-[^/]+)\//);
			if (match) {
				commands.add(
					`./node_modules/.bin/vitest run packages/${match[1]}/tests --project ${match[1]}`,
				);
			}
		}
	}
	if (
		areas.has('metaframework-core') ||
		areas.has('rspack-plugin') ||
		areas.has('rsbuild-plugin') ||
		areas.has('vite-plugin') ||
		areas.has('deploy-adapter')
	) {
		commands.add('pnpm typecheck');
	}
	if (areas.has('benchmark') || taskKind === 'performance' || taskKind === 'core') {
		commands.add('node benchmarks/bench.mjs --quick --ratios');
	}
	if (taskKind === 'api' || taskKind === 'core' || taskKind === 'package')
		commands.add('pnpm typecheck');
	// Every change typechecks: in full where the area or task needs it, else the
	// named paths, which covers committed and untracked files too. The script
	// rejects a path that no longer exists, so deleted ones are left out; with
	// none left it checks the working tree's changed files.
	if (!commands.has('pnpm typecheck')) {
		commands.add(['pnpm typecheck:files', ...paths.filter(exists).map(shellQuote)].join(' '));
	}
	commands.add('pnpm format:check');

	return [...commands];
}

export function engineeringPlanFor(input, repoMode = false) {
	const paths = input.paths ?? [];
	const scope = input.scope;
	const changeKind = input.changeKind ?? 'feature';
	const performanceSensitive =
		scope === 'framework-core' ||
		changeKind === 'performance' ||
		input.performanceSensitive === true;
	const correctnessGate =
		changeKind === 'bug'
			? 'Reproduce the bug through a realistic public boundary and verify that the test has a credible pre-fix failure.'
			: 'Protect the new or changed behavior through a realistic public boundary with an assertion that would fail if the contract were absent.';
	const plan = {
		scope,
		changeKind,
		performanceSensitive,
		areas: paths.map((path) => ({ path, area: areaForPath(path) })),
		requiredSkills: ['build-octane-software'],
		gates: {
			contract: [
				'State the consumer-observable behavior, invariants, failure states, and supported execution modes.',
				'Inspect current source, callers, tests, configuration, and documented Octane divergences before editing.',
			],
			correctness: [
				correctnessGate,
				'Exercise applicable empty, large, repeated, nested, error, abort, cleanup, production, SSR, and hydration cases.',
			],
			performance: performanceSensitive
				? [
						'Identify hot paths and record a relevant baseline before editing.',
						'Compare baseline and candidate with the same environment, warmup, iterations, and semantic controls.',
						'Inspect allocations, retained memory, DOM work, compiler and generated-code cost, SSR/hydration work, and bundle size as applicable.',
						'Do not claim improvement when the delta is within noise or no trustworthy measurement exists.',
					]
				: [
						'Check that the change does not add unnecessary reactive work, retained state, dependencies, or common-path cost.',
						'Measure the important user journey when the change can materially affect it.',
					],
			selfReview: [
				'Read the complete diff adversarially and try to falsify the solution with boundary and lifecycle cases.',
				'Trace new state and allocations through invalidation, cleanup, errors, and aborts.',
				'Compare with a simpler design and remove complexity that does not justify its permanent cost.',
				'Resolve findings, rerun affected checks, and repeat the review on the final diff.',
			],
			handoff: [
				'Report the protected contract, validation commands and results, and applicable baseline/candidate measurements.',
				'Report improvements made during self-review, untested modes, inconclusive evidence, and residual risk.',
			],
		},
	};

	if (scope === 'framework-core' && repoMode) {
		plan.requiredSkills.push('octane-core-extend', 'performance-audit');
	}
	// Inside the monorepo, validationCommands own type-checking and the handoff instead.
	if (scope !== 'framework-core' && !repoMode) {
		plan.gates.correctness.push(
			"Typecheck with tsrx-tsc: the project's typecheck script when it runs tsrx-tsc, otherwise tsrx-tsc --noEmit -p tsconfig.json from @tsrx/typescript-plugin. Plain tsc cannot read .tsrx: it reports .tsrx imports as missing modules (TS2307) and checks none of their types.",
		);
		plan.gates.handoff.unshift(
			"Call octane_doctor with scope 'changed' and fix the findings the change introduced, advisories included, until it introduces no error or warning and scope.difference is not negative; a null difference means there was nothing to compare, so the findings alone decide; the octane-doctor skill explains its report.",
		);
	}
	// Choose evidence after distinguishing imported APIs, adapters, and copied code.
	if (plan.areas.some((entry) => entry.area === 'ecosystem-binding')) {
		plan.gates.parity = [
			'Route existing-binding audits and maintenance through update-bindings; use octane-react-library-port for new ports or copied/rewritten React implementation.',
			'Prefer direct upstream imports for framework-neutral APIs. Keep Octane ownership focused on hooks and adapters, with consumer behavior, public-type, and lifecycle evidence for the owned integration.',
			"For copied or rewritten code, pin the upstream release, account for its scoped exports in packages/<name>/UPSTREAM.md, and use the pinned release's own suite as the parity oracle. Record each divergence with its reason, consumer guidance, and behavioral evidence; never weaken upstream assertions.",
			'Preserve strict legacy evidence until an explicit ownership migration proves which imported surfaces no longer need local copies. Retain provenance, license, and parity evidence for every copied slice.',
		];
		if (repoMode) plan.requiredSkills.push('react-library-port');
	}
	if (scope === 'framework-core' && !repoMode) {
		plan.blockingConditions = [
			'Framework-core work requires the MCP server to run against an Octane monorepo checkout. Set OCTANE_REPO_ROOT, reconnect, and request this plan again so maintainer skills and repository validation are available.',
		];
	}
	if (repoMode) {
		const taskKind =
			scope === 'framework-core' ? 'core' : performanceSensitive ? 'performance' : changeKind;
		plan.validationCommands = validationFor(paths, taskKind);
	}

	return plan;
}

export function runCommand(command, args, options = {}) {
	const cwd = options.cwd ?? process.cwd();
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

	return new Promise((resolvePromise) => {
		const child = spawn(command, args, {
			cwd,
			env: { ...process.env, ...options.env },
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let stdout = '';
		let stderr = '';
		let settled = false;
		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill('SIGTERM');
			resolvePromise({
				code: null,
				signal: 'SIGTERM',
				stdout,
				stderr: `${stderr}\nCommand timed out after ${timeoutMs}ms`,
			});
		}, timeoutMs);

		child.stdout.on('data', (chunk) => {
			stdout += chunk;
		});
		child.stderr.on('data', (chunk) => {
			stderr += chunk;
		});
		child.on('error', (error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolvePromise({ code: null, signal: null, stdout, stderr: `${stderr}\n${error.message}` });
		});
		child.on('close', (code, signal) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolvePromise({ code, signal, stdout, stderr });
		});
	});
}

function commandResult(result) {
	return text(JSON.stringify(result, null, 2));
}

// Doctor loads the project's own compiler, so it runs in a child process: no
// output of the compiler's may reach this server's stdout, the MCP channel.
export async function runDoctor(projectRoot, input) {
	const manifest = fileURLToPath(import.meta.resolve('@octanejs/cli/package.json'));
	const { bin } = JSON.parse(await readFile(manifest, 'utf8'));
	const args = [resolve(dirname(manifest), bin.octane), 'doctor', '--json', '--scope', input.scope];
	if (input.base) args.push('--base', input.base);
	return runCommand(process.execPath, args, {
		cwd: resolve(projectRoot, input.projectRoot ?? '.'),
		timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
	});
}

export async function scaffoldReactPort(repoRoot, input) {
	const args = ['scripts/scaffold-react-port.mjs', input.reactTestFile];
	if (input.outFile) args.push('--out', input.outFile);
	const result = await runCommand(process.execPath, args, {
		cwd: repoRoot,
		timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
	});
	return { command: [process.execPath, ...args], ...result };
}

export async function runBenchmark(repoRoot, input) {
	const args = ['benchmarks/bench.mjs'];
	if (input.benchmark && input.benchmark !== 'all') args.push(input.benchmark);
	if (input.quick) args.push('--quick');
	const result = await runCommand(process.execPath, args, {
		cwd: repoRoot,
		timeoutMs: input.timeoutMs ?? 600_000,
	});
	return { command: [process.execPath, ...args], benchmark: input.benchmark, ...result };
}

export async function issueContext(repoRoot, input) {
	const fields =
		'number,title,body,author,labels,state,comments,assignees,milestone,url,createdAt,updatedAt';
	const result = await runCommand('gh', ['issue', 'view', String(input.issue), '--json', fields], {
		cwd: repoRoot,
		timeoutMs: input.timeoutMs ?? DEFAULT_TIMEOUT_MS,
	});
	if (result.code !== 0)
		return { command: ['gh', 'issue', 'view', String(input.issue), '--json', fields], ...result };

	let issue;
	try {
		issue = JSON.parse(result.stdout);
	} catch (error) {
		return {
			command: ['gh', 'issue', 'view', String(input.issue), '--json', fields],
			parseError: error.message,
			...result,
		};
	}

	const body = `${issue.title}\n${issue.body ?? ''}`.toLowerCase();
	const labels = issue.labels?.map((label) => label.name) ?? [];
	const suggestedArea =
		body.includes('compiler') || body.includes('tsrx')
			? 'compiler'
			: body.includes('hydration')
				? 'hydration'
				: body.includes('ssr')
					? 'ssr'
					: body.includes('performance') || body.includes('perf')
						? 'performance'
						: 'triage-needed';
	return {
		command: ['gh', 'issue', 'view', String(issue.number ?? input.issue), '--json', fields],
		issue,
		triage: {
			suggestedArea,
			labels,
			state: issue.state,
			url: issue.url,
		},
	};
}

function registerUserTools(server, repoRoot, repoMode) {
	const skills = repoMode ? { ...BUNDLED_SKILLS, ...REPO_SKILLS } : BUNDLED_SKILLS;

	server.registerTool(
		'octane_skill',
		{
			title: 'Octane skill',
			description:
				'Fetch an Octane agent skill by name. Call when starting work the skill covers: build-octane-software for engineering gates, bridge-react-package for porting a React library, migrate-react-component for JSX to .tsrx, migrate-to-strong for moving modules to Strong mode, octane-doctor before finishing a code change, react-divergences before assuming React behavior, setup-ssr for server rendering.' +
				(repoMode ? ' Repo skills cover octane maintainer workflows.' : ''),
			inputSchema: {
				name: z.enum(Object.keys(skills)),
			},
		},
		async ({ name }) => {
			const root = name in BUNDLED_SKILLS ? PACKAGE_ROOT : repoRoot;
			const body = await readFile(resolve(root, skills[name]), 'utf8');
			return text(body);
		},
	);

	server.registerTool(
		'octane_engineering_plan',
		{
			title: 'Plan high-quality Octane engineering work',
			description:
				'Return required correctness, performance-evidence, adversarial self-review, and handoff gates before creating or materially changing Octane software. Framework-core scope always requires baseline/candidate performance evidence and the maintainer core/performance skills.',
			inputSchema: {
				scope: z.enum(['application', 'library', 'framework-core']),
				changeKind: z
					.enum(['bug', 'feature', 'performance', 'refactor', 'api', 'docs', 'test', 'unknown'])
					.default('feature'),
				paths: z.array(z.string()).default([]).describe('Repository-relative changed paths.'),
				performanceSensitive: z
					.boolean()
					.optional()
					.describe('Force performance evidence for application or library work.'),
			},
		},
		async (input) => text(JSON.stringify(engineeringPlanFor(input, repoMode), null, 2)),
	);

	server.registerTool(
		'octane_bridge_react_package',
		{
			title: 'Bridge a React package to Octane',
			description:
				'Scan a React package (from node_modules by name, or any source directory by path) for React API usage and return an Octane compatibility report: which APIs map 1:1, which need rewrites (forwardRef, class components, React-style text-host onChange, react-dom/server imports), whether a framework-agnostic core can be reused verbatim, whether an official @octanejs binding already exists, and a step-by-step bridge plan. Follow up with the bridge-react-package skill for the full workflow.',
			inputSchema: {
				package: z
					.string()
					.optional()
					.describe('npm package name to scan, resolved from projectRoot/node_modules.'),
				path: z
					.string()
					.optional()
					.describe('Directory of source files to scan instead of an installed package.'),
				projectRoot: z
					.string()
					.optional()
					.describe('Project to resolve node_modules from. Defaults to the server cwd.'),
			},
		},
		async (input) => {
			if (!input.package && !input.path) {
				return text(JSON.stringify({ error: "Provide either 'package' or 'path'." }, null, 2));
			}
			const report = await bridgeReport({
				packageName: input.package,
				path: input.path,
				projectRoot: input.projectRoot,
			});
			return text(JSON.stringify(report, null, 2));
		},
	);

	server.registerTool(
		STRONG_EXPLAIN_TOOL.name,
		{
			title: STRONG_EXPLAIN_TOOL.title,
			description: STRONG_EXPLAIN_TOOL.description,
			inputSchema: {
				code: z.string().optional().describe(STRONG_EXPLAIN_TOOL.codeDescription),
				recipe: z.string().optional().describe(STRONG_EXPLAIN_TOOL.recipeDescription),
			},
		},
		async (input) => {
			const { ok, text: body } = explainStrong(input);
			return ok ? text(body) : { ...text(body), isError: true };
		},
	);

	server.registerTool(
		'octane_doctor',
		{
			title: 'Run octane doctor',
			description:
				"Check an Octane project's setup and code with octane doctor and return its JSON report: each finding with its fix, and a 0-100 score. Call after changing code and before reporting the task done, with scope 'changed' for the findings the change introduced. The octane-doctor skill explains the report.",
			// Strict, so a misnamed project path is an error: dropped, it would leave
			// doctor checking the server's cwd, possibly another project, instead.
			inputSchema: z.strictObject({
				scope: z
					.enum(['changed', 'full'])
					.default('changed')
					.describe("'changed' compares with the merge base; 'full' checks the whole project."),
				base: z
					.string()
					.optional()
					.describe(
						"With scope 'changed', the branch or commit to take the merge base with, in place of origin/HEAD.",
					),
				projectRoot: z
					.string()
					.optional()
					.describe('Project to check. Defaults to the server cwd.'),
				timeoutMs: z.number().int().positive().optional(),
			}),
		},
		async (input) => {
			const { code, stdout, stderr } = await runDoctor(repoRoot, input);
			// The report is on stdout even when a finding fails the run; a usage
			// error is on stderr alone.
			return stdout.trim()
				? text(stdout)
				: { ...text(stderr.trim() || `octane doctor exited with code ${code}.`), isError: true };
		},
	);

	server.registerTool(
		'octane_move_to_worker',
		{
			title: 'Move slow work to a module worker',
			description:
				"Use when Octane's development long-task warning names a slow handler, effect or render in a Strong module. Pass the file, line and column it names: moves that work into the file's `module worker` block and calls the export in its place, writing the file, or explains why a worker would not help and what would instead.",
			inputSchema: {
				file: z.string().describe('The module, absolute or relative to the project root.'),
				line: z.number().int().positive().describe('The line the warning names, from 1.'),
				column: z
					.number()
					.int()
					.nonnegative()
					.optional()
					.describe(
						"The column the warning names, from 0. Without it, the line's first character selects the work.",
					),
				name: z
					.string()
					.optional()
					.describe("The worker export's name, in place of one derived from the code."),
				strong: z
					.boolean()
					.optional()
					.describe(
						'Treat the module as Strong without its directive, for a project that compiles every module in Strong mode.',
					),
			},
		},
		async (input) => {
			const { ok, text: body } = await moveToWorkerInFile(input, repoRoot);
			return ok ? text(body) : { ...text(body), isError: true };
		},
	);

	server.registerTool(
		'octane_bindings',
		{
			title: 'List official Octane bindings',
			description:
				'Return the map of React packages that already have maintained Octane ports, from @octanejs/* or the upstream library. Check here before bridging by hand.',
			inputSchema: {},
		},
		async () => text(JSON.stringify({ ...KNOWN_BINDINGS, ...UPSTREAM_ADAPTERS }, null, 2)),
	);
}

function registerRepoTools(server, repoRoot) {
	server.registerTool(
		'octane_project_map',
		{
			title: 'Octane project map',
			description:
				'Call when you need Octane repo orientation: what the framework is, which source owns which behavior, the intentional divergences from React, the validation commands, and the full package inventory.',
			inputSchema: {},
		},
		async () => {
			// Composed from the two generated sources rather than a hand-written
			// summary, because both are CI-gated: AGENTS.md against .rulesync/rules,
			// and packages.md against the workspace manifests. A third restatement
			// would be the one free to drift.
			const [rootRule, packages] = await Promise.all([
				readFile(resolve(repoRoot, 'AGENTS.md'), 'utf8'),
				readFile(resolve(repoRoot, 'docs/packages.md'), 'utf8'),
			]);
			return text(`${rootRule.trimEnd()}\n\n---\n\n${packages.trimStart()}`);
		},
	);

	server.registerTool(
		'octane_triage_paths',
		{
			title: 'Triage Octane paths',
			description:
				'Call before editing unfamiliar paths in this monorepo to learn which area owns them.',
			inputSchema: {
				paths: z.array(z.string()).describe('Repository-relative paths'),
			},
		},
		async ({ paths }) => {
			const rows = paths.map((path) => ({ path, area: areaForPath(path) }));
			return text(JSON.stringify({ repoRoot, paths: rows }, null, 2));
		},
	);

	server.registerTool(
		'octane_validate_plan',
		{
			title: 'Octane validation plan',
			description:
				'Call when a change is finished to get the validation commands that cover the paths you touched.',
			inputSchema: {
				paths: z.array(z.string()).default([]).describe('Repository-relative changed paths'),
				taskKind: z
					.enum([
						'bug',
						'feature',
						'docs',
						'test',
						'performance',
						'core',
						'compiler',
						'package',
						'api',
						'unknown',
					])
					.default('unknown'),
			},
		},
		async ({ paths, taskKind }) => {
			return text(
				JSON.stringify(
					{
						repoRoot,
						taskKind,
						commands: validationFor(paths, taskKind, (path) => existsSync(resolve(repoRoot, path))),
					},
					null,
					2,
				),
			);
		},
	);

	server.registerTool(
		'octane_scaffold_react_port',
		{
			title: 'Scaffold React test port',
			description:
				'Call when porting a React test file into the conformance suite, returns a triage skeleton of in-scope cases and out-of-scope reasons.',
			inputSchema: {
				reactTestFile: z
					.string()
					.describe('Path to the upstream React test file, relative to repo root or absolute.'),
				outFile: z
					.string()
					.optional()
					.describe('Optional output file for the generated Vitest skeleton.'),
				timeoutMs: z.number().int().positive().optional(),
			},
		},
		async (input) => commandResult(await scaffoldReactPort(repoRoot, input)),
	);

	server.registerTool(
		'octane_benchmark',
		{
			title: 'Run Octane benchmark',
			description:
				'Run benchmark suites through the unified runner (node benchmarks/bench.mjs): one manifest suite by name, or every suite with "all". Set quick for the reduced-iteration smoke pass.',
			inputSchema: {
				benchmark: z.enum(['all', ...BENCHMARK_SUITES]).default('all'),
				quick: z.boolean().default(false),
				timeoutMs: z.number().int().positive().optional(),
			},
		},
		async (input) => commandResult(await runBenchmark(repoRoot, input)),
	);

	server.registerTool(
		'octane_issue_context',
		{
			title: 'Fetch Octane issue context',
			description:
				'Fetch a GitHub issue with gh and return structured context plus lightweight triage hints.',
			inputSchema: {
				issue: z
					.union([z.number().int().positive(), z.string()])
					.describe('Issue number or URL accepted by gh issue view.'),
				timeoutMs: z.number().int().positive().optional(),
			},
		},
		async (input) => commandResult(await issueContext(repoRoot, input)),
	);
}

export function createServer(options = {}) {
	const repoRoot = resolve(options.repoRoot || process.env.OCTANE_REPO_ROOT || process.cwd());
	const repoMode = isOctaneRepo(repoRoot);
	const server = new McpServer(
		{ name: 'octane', version: '0.2.0' },
		{ instructions: instructionsFor(repoMode) },
	);
	registerUserTools(server, repoRoot, repoMode);
	registerAgentTools(server, z);
	if (repoMode) registerRepoTools(server, repoRoot);
	return server;
}

export async function main() {
	const server = createServer();
	const transport = new StdioServerTransport();
	await server.connect(transport);
}

// npx starts the server through a symlink in node_modules/.bin. Node 23 has no import.meta.main.
const isMain =
	import.meta.main ??
	(existsSync(process.argv[1] ?? '') && realpathSync(process.argv[1]) === realpathSync(__filename));

if (isMain) {
	main().catch((error) => {
		console.error(error);
		process.exit(1);
	});
}
