import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
	TEST_FILE,
	checkCoverage,
	checkDataContracts,
	checkModules,
	checkStrongDependencies,
	createModuleChecker,
	loadBuiltinHookImports,
	loadCompiler,
	loadDataProgram,
	measureModules,
	selectTargets,
} from '../../analysis/engine.js';
import {
	BASELINE_FILE,
	STALE,
	loadStrongPolicy,
	projectPath,
	readBaseline,
	writeBaseline,
} from '../../analysis/strong-coverage.js';
import { defineCommand } from '../../kernel/command.js';
import { CliError, EXIT, usageError } from '../../kernel/errors.js';
import { SOURCE_FILE_LIMIT } from '../../kernel/project.js';
import { SYMBOLS } from '../../kernel/ui.js';
import { applyFixes, pruneImports } from './fix.js';

/** @typedef {import('../../analysis/engine.js').Finding} Finding */

export default defineCommand({
	description:
		'Compile the project and report every diagnostic the Octane compiler raises:\n' +
		'native-event mistakes, hydration hazards, renderer-boundary and client-only errors.',
	positionals: [
		{
			name: 'path',
			description:
				'Files to analyze. Defaults to every .tsrx in the project, and every .tsx whose\n' +
				'JSX belongs to Octane.',
			variadic: true,
		},
	],
	flags: {
		fix: {
			type: 'boolean',
			description:
				'Apply the edits the compiler suggests, such as useMemo(() => value, deps) to\n' +
				"value and React's lazy ref initialization to useLazyRef, then report what\n" +
				'remains. --dry-run reports the fixes without writing them.',
		},
		'strong-preview': {
			type: 'boolean',
			description:
				'Compile every module as if Strong mode were on and report what it would\n' +
				'reject, counted by code. Findings in modules that are not Strong yet do not\n' +
				'fail the run.',
		},
		code: {
			type: 'string',
			repeatable: true,
			placeholder: '<CODE>',
			description: 'Only report this diagnostic code. Repeatable.',
		},
		strict: { type: 'boolean', description: 'Fail the run on warnings, not just errors.' },
		'strong-baseline': {
			type: 'string',
			choices: ['init', 'update'],
			placeholder: '<init|update>',
			description:
				`Write ${BASELINE_FILE}, the modules allowed to compile without Strong mode.\n` +
				'init records every such module once; update only removes names that are no\n' +
				'longer exceptions. While the file exists, every run fails on a module that\n' +
				'is neither Strong nor listed, and on a listed name that is out of date.',
		},
		'strong-dependencies': {
			type: 'boolean',
			description:
				"List what Strong modules import from other packages' Octane modules,\n" +
				'directly or through re-exports, that compiles without Strong mode, by\n' +
				'package, and the octane/react (ReactCompat) boundaries they reach. A report\n' +
				'only: it never fails the run. compiler.strongDependencies.require turns\n' +
				'the same findings into OCTANE_STRONG_DEPENDENCY errors.',
		},
	},

	async run(ctx, input) {
		const project = ctx.project();
		const compiler = await loadCompiler(project.root);
		const preview = input.flags['strong-preview'] === true;

		// Coverage is a property of the whole project: an explicit file list can
		// show that one of its files regressed, but not that a recorded exception
		// went stale, and it must never write the baseline.
		const whole = input.positionals.length === 0;
		const write = /** @type {'init' | 'update' | undefined} */ (input.flags['strong-baseline']);
		if (write !== undefined && !whole) {
			throw usageError('--strong-baseline measures the whole project; drop the file arguments.');
		}
		let baseline = readBaseline(project.root);
		if (write === 'init' && baseline !== null) {
			throw usageError(
				`${BASELINE_FILE} already exists.`,
				'`--strong-baseline update` removes names that are no longer exceptions; it never adds one.',
			);
		}
		if (write === 'update' && baseline === null) {
			throw usageError(
				`${BASELINE_FILE} does not exist.`,
				'Record one with `--strong-baseline init`.',
			);
		}
		const measureCoverage = baseline !== null || write !== undefined;
		const reportDependencies = input.flags['strong-dependencies'] === true;
		const { policy, reason } = await loadStrongPolicy(project, {
			required: measureCoverage || reportDependencies,
		});
		if (reportDependencies && policy != null && policy.findStrongDependencies === null) {
			throw new CliError(
				'The installed octane cannot report what Strong modules import. Update octane.',
			);
		}
		// `compiler.strongDependencies.require` fails the build, so analyze
		// reports the same violations as errors.
		const requireDependencies =
			policy?.requireDependencies === true && policy.dependencyViolations !== null;
		/** @type {Map<string, string>} */
		const sources = new Map();
		/** @param {string} absolute */
		const read = (absolute) => {
			let source = sources.get(absolute);
			if (source === undefined) {
				source = readFileSync(absolute, 'utf8');
				sources.set(absolute, source);
			}
			return source;
		};

		/** @type {string[]} */
		const notes = [];
		if (reason !== undefined) notes.push(reason);
		let targets;
		if (!whole) {
			targets = input.positionals.map((file) => path.resolve(ctx.cwd, file));
		} else {
			const selected = await selectTargets({ project, policy, read });
			targets = selected.targets;
			notes.push(...selected.notes);
		}
		if (compiler.collectDiagnostics === null) {
			notes.push(
				'The installed octane reports only the first error in each file. Update octane to see every finding.',
			);
		}

		// The octane/data contract check runs as the build runs it: once the app
		// imports `octane/data/manifest`, over every module and the whole program.
		const data = whole ? await loadDataProgram(project.root, project.sourceFiles) : null;

		if (
			targets.length === 0 &&
			data === null &&
			!measureCoverage &&
			!reportDependencies &&
			!requireDependencies
		) {
			ctx.ui.intro('octane analyze');
			ctx.ui.outro('No Octane modules found.');
			return { json: { ok: true, analyzed: 0, findings: [] } };
		}

		ctx.ui.intro('octane analyze');
		for (const note of notes) ctx.ui.log(ctx.ui.colors.yellow(`${SYMBOLS.warn} ${note}`));
		const builtinHookImports = await loadBuiltinHookImports(project.root);
		const spinner = ctx.ui.spinner(`Compiling ${targets.length} file(s)`);

		const checker = createModuleChecker({
			compiler,
			policy,
			builtinHookImports,
			read,
			display: (absolute) => displayPath(project.root, ctx.cwd, absolute),
			preview,
		});
		const { statusOf } = checker;

		let fixedFindings = 0;
		/** @type {string[]} */
		const fixedFiles = [];
		const findings = checkModules({
			checker,
			targets,
			spinner,
			refine: input.flags.fix
				? (absolute, result) => {
						const fixes = result.findings.flatMap((finding) =>
							finding.edits ? [{ code: finding.code, edits: finding.edits }] : [],
						);
						if (fixes.length === 0) return result;
						const source = read(absolute);
						const { text, applied } = applyFixes(source, fixes);
						const next = pruneImports(text);
						if (applied.length === 0 || next === source) return result;
						fixedFindings += applied.length;
						fixedFiles.push(displayPath(project.root, ctx.cwd, absolute));
						if (!ctx.dryRun) writeFileSync(absolute, next);
						// Report what the fixed module still has, not what was fixed.
						sources.set(absolute, next);
						checker.invalidate(absolute);
						return checker.check(absolute);
					}
				: undefined,
		});
		if (input.flags.fix) {
			ctx.ui.log(
				fixedFindings === 0
					? 'No findings had an automatic fix.'
					: `${ctx.dryRun ? 'Would fix' : 'Fixed'} ${fixedFindings} finding(s) in ${fixedFiles.length} file(s).`,
			);
		}

		if (measureCoverage && whole && project.sourceFiles.length >= SOURCE_FILE_LIMIT) {
			throw new CliError(
				`The project has more than ${SOURCE_FILE_LIMIT} source files, so Strong coverage cannot be measured completely.`,
			);
		}
		const { modules, unmeasured } =
			(measureCoverage || reportDependencies || requireDependencies) && policy !== null
				? measureModules({ project, policy, targets, whole, read, statusOf })
				: { modules: [], unmeasured: new Set() };

		/** @type {Record<string, unknown> | undefined} */
		let strongCoverage;
		if (measureCoverage && policy !== null) {
			if (write === 'init') {
				const exceptions = modules.filter((module) => !module.status.strong);
				if (!ctx.dryRun)
					writeBaseline(
						project.root,
						exceptions.map((module) => module.file),
					);
				baseline = {
					path: path.join(project.root, BASELINE_FILE),
					text: '',
					exceptions: exceptions.map((module) => module.file),
				};
			}
			const current = /** @type {import('../../analysis/strong-coverage.js').Baseline} */ (
				baseline
			);
			const comparison = checkCoverage({
				modules,
				baseline: current,
				policy,
				complete: whole,
				unmeasured,
				display: (absolute) => displayPath(project.root, ctx.cwd, absolute),
			});
			let exceptions = current.exceptions;
			let coverageFindings = comparison.findings;
			if (write === 'update') {
				const stale = new Set(comparison.stale);
				exceptions = exceptions.filter((entry) => !stale.has(entry));
				if (!ctx.dryRun) {
					writeBaseline(project.root, exceptions);
					coverageFindings = coverageFindings.filter((finding) => finding.code !== STALE);
				}
			}
			findings.push(...coverageFindings);

			const strong = modules.filter((module) => module.status.strong).length;
			ctx.ui.log(
				`Strong coverage: ${strong} of ${modules.length} module(s), ${exceptions.length} recorded exception(s)`,
			);
			if (write !== undefined) {
				const changed =
					write === 'init'
						? `${ctx.dryRun ? 'Would record' : 'Recorded'} ${exceptions.length} exception(s)`
						: `${ctx.dryRun ? 'Would remove' : 'Removed'} ${comparison.stale.length} name(s)`;
				ctx.ui.log(`${changed} in ${BASELINE_FILE}`);
			}
			strongCoverage = {
				baseline: BASELINE_FILE,
				modules: modules.length,
				strong,
				exceptions: exceptions.length,
				regressions: comparison.regressions,
				stale: comparison.stale,
			};
		}

		if (requireDependencies && policy !== null) {
			findings.push(
				...checkStrongDependencies({ project, policy, targets, whole, read, statusOf }),
			);
		}

		if (data !== null) {
			findings.push(
				...checkDataContracts({
					data,
					project,
					display: (absolute) => displayPath(project.root, ctx.cwd, absolute),
				}),
			);
		}

		const selected = input.flags.code?.length
			? findings.filter((finding) => input.flags.code.includes(finding.code))
			: findings;

		render(ctx, selected, targets.length);

		/** @type {import('../../analysis/strong-coverage.js').StrongDependencies | undefined} */
		let strongDependencies;
		if (reportDependencies && policy?.findStrongDependencies) {
			strongDependencies = policy.findStrongDependencies({
				roots: modules
					.filter((module) => module.status.strong && !TEST_FILE.test(module.file))
					.map((module) => module.absolute),
				display: (absolute) => projectPath(project.root, absolute),
			});
			renderDependencies(ctx, strongDependencies);
		}

		// Preview findings describe modules that are not Strong yet. They are an
		// inventory, not a failure, so they are summarized apart.
		const enforced = selected.filter((finding) => finding.preview !== true);
		const errors = enforced.filter((finding) => finding.severity === 'error').length;
		const warnings = enforced.filter((finding) => finding.severity === 'warning').length;
		const hints = enforced.filter((finding) => finding.severity === 'hint').length;
		const failed = errors > 0 || (input.flags.strict && warnings > 0);

		/** @type {Record<string, unknown> | undefined} */
		let strongPreview;
		if (preview) {
			/** @type {Record<string, number>} */
			const byCode = {};
			const modules = new Set();
			for (const finding of selected) {
				if (finding.preview !== true) continue;
				byCode[finding.code] = (byCode[finding.code] ?? 0) + 1;
				modules.add(finding.file);
			}
			strongPreview = {
				findings: Object.values(byCode).reduce((a, b) => a + b, 0),
				modules: modules.size,
				byCode,
			};
			renderPreview(ctx, byCode, modules.size);
		}

		return {
			exitCode: failed ? EXIT.DIAGNOSTIC : EXIT.OK,
			json: {
				ok: !failed,
				analyzed: targets.length,
				summary: { errors, warnings, hints },
				findings: selected,
				...(strongCoverage === undefined ? null : { strongCoverage }),
				...(strongPreview === undefined ? null : { strongPreview }),
				...(strongDependencies === undefined ? null : { strongDependencies }),
				...(input.flags.fix ? { fixed: { findings: fixedFindings, files: fixedFiles } } : null),
			},
		};
	},
});

/**
 * Project-relative where that is meaningful, otherwise relative to the invoking
 * directory, otherwise absolute. An explicit path outside the project would
 * otherwise render as a wall of `../`.
 *
 * @param {string} root
 * @param {string} cwd
 * @param {string} absolute
 * @returns {string}
 */
function displayPath(root, cwd, absolute) {
	const fromRoot = path.relative(root, absolute);
	if (!fromRoot.startsWith('..')) return fromRoot;
	const fromCwd = path.relative(cwd, absolute);
	return fromCwd.startsWith('..') ? absolute : fromCwd;
}

/**
 * The findings that one change to another module may fix together: two or more
 * calls that reach the same expression and get the same advice, the most calls
 * first.
 *
 * @param {Finding[]} findings
 * @returns {Finding[][]}
 */
function sharedCauses(findings) {
	const reached = findings.filter((finding) => finding.cause);
	const groups = Map.groupBy(reached, ({ code, cause, preview }) =>
		JSON.stringify([code, cause, preview]),
	);
	return [...groups.values()]
		.filter((calls) => calls.length > 1)
		.sort((a, b) => b.length - a.length);
}

/**
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {Finding[]} findings
 * @param {number} analyzed
 */
function render(ctx, findings, analyzed) {
	const { colors } = ctx.ui;

	if (findings.length === 0) {
		ctx.ui.outro(colors.green(`No diagnostics across ${analyzed} file(s).`));
		return;
	}

	/** @param {Finding} finding @param {string} text */
	const describe = (finding, text) => {
		const mark =
			finding.severity === 'error'
				? colors.red(SYMBOLS.fail)
				: finding.severity === 'hint'
					? colors.dim('hint')
					: colors.yellow(SYMBOLS.warn);
		ctx.ui.log(`  ${finding.preview ? colors.dim('strong') : mark} ${text}`);
		ctx.ui.log(
			`      ${colors.dim(finding.url ? `${finding.code}  ${finding.url}` : finding.code)}`,
		);
	};

	const shared = sharedCauses(findings);
	for (const calls of shared) {
		const { source, location, message } = /** @type {NonNullable<Finding['cause']>} */ (
			calls[0].cause
		);
		const files = Map.groupBy(calls, (call) => call.file);
		ctx.ui.log('');
		ctx.ui.log(
			`${colors.bold(location)}  \`${source}\`, reached by ${calls.length} calls in ${files.size} file${files.size === 1 ? '' : 's'}`,
		);
		describe(calls[0], message);
		for (const [file, inFile] of files) {
			const positions = inFile.map((call) => `${call.line}:${call.column}`).join(', ');
			ctx.ui.log(`      ${file}  ${colors.dim(positions)}`);
		}
	}

	const grouped = new Set(shared.flat());
	const rest = findings.filter((finding) => !grouped.has(finding));
	for (const file of new Set(rest.map((finding) => finding.file))) {
		ctx.ui.log('');
		ctx.ui.log(colors.bold(file));

		for (const finding of rest.filter((entry) => entry.file === file)) {
			describe(finding, `${colors.dim(`${finding.line}:${finding.column}`)}  ${finding.message}`);
			for (const suggestion of finding.suggestions) {
				ctx.ui.log(
					`      ${colors.dim(`suggestion: ${suggestion}${finding.edits ? ' (--fix)' : ''}`)}`,
				);
			}
		}
	}

	const enforced = findings.filter((finding) => finding.preview !== true);
	const errors = enforced.filter((finding) => finding.severity === 'error').length;
	const warnings = enforced.filter((finding) => finding.severity === 'warning').length;
	const hints = enforced.filter((finding) => finding.severity === 'hint').length;
	const previewed = findings.length - enforced.length;
	/** @type {string[]} */
	const parts = [];
	if (errors > 0) parts.push(colors.red(`${errors} error${errors === 1 ? '' : 's'}`));
	if (warnings > 0) parts.push(colors.yellow(`${warnings} warning${warnings === 1 ? '' : 's'}`));
	if (hints > 0) parts.push(colors.dim(`${hints} hint${hints === 1 ? '' : 's'}`));
	if (previewed > 0) parts.push(`${previewed} Strong preview finding${previewed === 1 ? '' : 's'}`);

	ctx.ui.log('');
	ctx.ui.log(`${parts.join(colors.dim(' · '))} ${colors.dim(`across ${analyzed} file(s)`)}`);
}

/**
 * What adopting Strong would take, by code, most frequent first.
 *
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {Record<string, number>} byCode
 * @param {number} modules
 */
function renderPreview(ctx, byCode, modules) {
	const { colors } = ctx.ui;
	const entries = Object.entries(byCode).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
	ctx.ui.log('');
	if (entries.length === 0) {
		ctx.ui.log(colors.green('Strong preview: nothing to change.'));
		return;
	}
	ctx.ui.log(colors.bold(`Strong preview: ${modules} module(s) need changes`));
	for (const [code, count] of entries) {
		ctx.ui.log(`  ${String(count).padStart(4)}  ${code}`);
	}
	ctx.ui.log(colors.dim('  Explain a code with `octane explain <CODE>`.'));
}

/**
 * Non-Strong dependency modules by package, then the ReactCompat boundaries.
 *
 * @param {import('../../kernel/context.js').Ctx} ctx
 * @param {import('../../analysis/strong-coverage.js').StrongDependencies} report
 */
function renderDependencies(ctx, { packages, reactCompat }) {
	const { colors } = ctx.ui;
	ctx.ui.log('');
	if (packages.length === 0) {
		ctx.ui.log(
			colors.green('Strong dependencies: every Octane module Strong modules import is Strong.'),
		);
	} else {
		ctx.ui.log(
			colors.bold(`Strong dependencies: ${packages.length} package(s) compile without Strong mode`),
		);
		for (const { name, modules, importers } of packages) {
			ctx.ui.log(`  ${name}  ${colors.dim(`imported by ${importers.length} Strong module(s)`)}`);
			for (const module of modules) ctx.ui.log(`    ${module}`);
		}
	}
	if (reactCompat.length > 0) {
		ctx.ui.log(colors.bold('ReactCompat boundaries reached from Strong modules'));
		for (const boundary of reactCompat) {
			ctx.ui.log(
				`  ${boundary.package}/${boundary.module}  ${colors.dim(`from ${boundary.importers.join(', ')}`)}`,
			);
		}
	}
}
