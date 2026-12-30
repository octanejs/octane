import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
	checkCoverage,
	checkDataContracts,
	checkStrongDependencies,
	createModuleChecker,
	loadBuiltinHookImports,
	loadDataProgram,
	measureModules,
	selectTargets,
} from '../../analysis/engine.js';
import { loadStrongPolicy, readBaseline } from '../../analysis/strong-coverage.js';
import { CliError } from '../../kernel/errors.js';
import { importFromProject, SOURCE_FILE_LIMIT } from '../../kernel/project.js';
import { GENERIC_DOCS_URL } from './rules.js';

/**
 * @typedef {Object} CodeFinding
 * @property {'compiler' | 'strong-advisory' | 'deprecation'} source
 * @property {string} code
 * @property {string} category
 * @property {'error' | 'warning' | 'advisory' | 'info'} severity
 * @property {string} file project-relative, `/`-separated
 * @property {number} line 1-based
 * @property {number} column 1-based
 * @property {string} message
 * @property {string} fix
 * @property {string} docs
 */

/** @typedef {{ name: string, reason: string }} Skipped */

/** Findings about the project as a whole: coverage, Strong dependencies, data contracts. */
const WHOLE_PROJECT = new WeakSet();

/**
 * @param {CodeFinding} finding
 * @returns {boolean}
 */
export const isWholeProject = (finding) => WHOLE_PROJECT.has(finding);

/**
 * Wrap the compiler to record which modules compile as Strong, and which stop
 * early: a module that fails to compile, or, when `strongErrorsStop`, one where
 * Strong analysis found an error, which skips code generation and the
 * diagnostics it would raise. The preview pass keeps only Strong findings, so
 * it loses nothing to that skip.
 *
 * @param {import('../../analysis/engine.js').Compiler} compiler
 * @param {Set<string>} strongCodes
 * @param {boolean} strongErrorsStop
 */
function observe(compiler, strongCodes, strongErrorsStop) {
	/** @type {Set<string>} */
	const strong = new Set();
	/** @type {Set<string>} */
	const stopped = new Set();
	/** @type {import('../../analysis/engine.js').Compiler} */
	const observed = {
		compile(source, file, options) {
			if (/** @type {any} */ (options)?.strong === true) strong.add(file);
			try {
				return compiler.compile(source, file, options);
			} catch (error) {
				stopped.add(file);
				throw error;
			}
		},
		collectDiagnostics: compiler.collectDiagnostics
			? (source, file, options) => {
					const isStrong = /** @type {any} */ (options)?.strong === true;
					if (isStrong) strong.add(file);
					try {
						const result = /** @type {NonNullable<typeof compiler.collectDiagnostics>} */ (
							compiler.collectDiagnostics
						)(source, file, options);
						if (
							result.error != null ||
							(strongErrorsStop &&
								isStrong &&
								result.diagnostics.some(
									(diagnostic) =>
										diagnostic.severity === 'error' && strongCodes.has(diagnostic.code),
								))
						) {
							stopped.add(file);
						}
						return result;
					} catch (error) {
						stopped.add(file);
						throw error;
					}
				}
			: null,
	};
	return { observed, strong, stopped };
}

/**
 * Run `step`, recording a CLI failure as a skipped part of the analysis.
 *
 * @template T
 * @param {Skipped[]} skipped
 * @param {string} name
 * @param {() => T} step
 * @returns {T | undefined}
 */
function attempt(skipped, name, step) {
	try {
		return step();
	} catch (error) {
		if (!(error instanceof CliError)) throw error;
		skipped.push({ name, reason: error.message });
		return undefined;
	}
}

/**
 * Pass 1: each target compiled at the severities the build applies.
 *
 * @param {{ compiler: import('../../analysis/engine.js').Compiler, rules: import('./rules.js').Rules,
 *   policy: import('../../analysis/strong-coverage.js').StrongPolicy | null,
 *   builtinHookImports: ((source: string, absolute: string) => object[]) | null,
 *   read: (absolute: string) => string, display: (absolute: string) => string,
 *   targets: string[] }} options
 */
function buildPass({ compiler, rules, policy, builtinHookImports, read, display, targets }) {
	const observed = observe(compiler, rules.strongCodes, true);
	const checker = createModuleChecker({
		compiler: observed.observed,
		policy,
		builtinHookImports,
		read,
		display,
	});
	/** @type {import('../../analysis/engine.js').Finding[]} */
	const findings = [];
	/** @type {Set<string>} */
	const unreadable = new Set();
	for (const absolute of targets) {
		const result = checker.check(absolute);
		findings.push(...result.findings);
		if (result.findings.some((finding) => finding.code === 'OCTANE_READ_ERROR')) {
			unreadable.add(display(absolute));
		}
	}
	return { observed, checker, findings, unreadable };
}

/**
 * Pass 2: the targets that are not Strong, compiled as if they were, keeping
 * the Strong codes doctor classes as advisory. It never adds an error.
 *
 * @param {Parameters<typeof buildPass>[0] & { strong: Set<string>, seen: Set<string> }} options
 * @returns {{ findings: CodeFinding[], stopped: Set<string> }}
 */
function previewPass({ strong, seen, ...options }) {
	const { compiler, rules, policy, builtinHookImports, read, display, targets } = options;
	const second = observe(compiler, rules.strongCodes, false);
	const preview = createModuleChecker({
		compiler: second.observed,
		policy,
		builtinHookImports,
		read,
		display,
		preview: true,
	});
	/** @type {CodeFinding[]} */
	const findings = [];
	for (const absolute of targets) {
		if (strong.has(absolute)) continue;
		for (const finding of preview.check(absolute).findings) {
			if (
				!rules.strongCodes.has(finding.code) ||
				rules.entries.get(finding.code)?.doctor !== 'advisory'
			) {
				continue;
			}
			const advisory = {
				...classify(finding, rules, 'strong-advisory'),
				severity: /** @type {const} */ ('advisory'),
			};
			if (seen.has(positionKey(advisory))) continue;
			seen.add(positionKey(advisory));
			findings.push(advisory);
		}
	}
	return { findings, stopped: second.stopped };
}

/**
 * Every code finding the installed octane's rules produce for the project.
 *
 * Pass 1 is what `octane analyze` reports, at the severities the build applies.
 * Pass 2 compiles the modules that are not Strong as if they were, and keeps
 * only the Strong codes doctor classes as advisory; it never adds an error.
 *
 * With `scope`, the deprecation scan covers only the changed files, and the
 * changed modules are also compiled from their base sources, so the caller can
 * tell what the change introduced. Whole-project findings are marked
 * (`isWholeProject`).
 *
 * @param {{ project: import('../../kernel/project.js').Project,
 *   rules: import('./rules.js').Rules,
 *   scope?: { files: Set<string>, baseSource: (absolute: string) => Promise<string | null> } }} options
 * @returns {Promise<{ findings: CodeFinding[], skipped: Skipped[], partial: string[], notes: string[],
 *   base: CodeFinding[], baseSources: Map<string, string> }>}
 */
export async function analyzeCode({ project, rules, scope }) {
	const { root } = project;
	const compiler = /** @type {import('../../analysis/engine.js').Compiler} */ (rules.compiler);
	/** @type {Skipped[]} */
	const skipped = [];
	/** @type {string[]} */
	const notes = [];
	/** @param {string} absolute */
	const display = (absolute) => path.relative(root, absolute).split(path.sep).join('/');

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

	const baseline = readBaseline(root);
	const loaded = await loadStrongPolicy(project, { required: baseline !== null }).catch(
		(/** @type {unknown} */ error) => {
			if (!(error instanceof CliError)) throw error;
			skipped.push({ name: 'strong-policy', reason: error.message });
			return { policy: null, reason: undefined };
		},
	);
	const { policy, reason } = loaded;
	if (reason !== undefined) notes.push(reason);

	const selected = await selectTargets({ project, policy, read });
	const { targets } = selected;
	notes.push(...selected.notes);
	if (compiler.collectDiagnostics === null) {
		notes.push(
			'The installed octane reports only the first error in each file. Update octane to see every finding.',
		);
	}

	const builtinHookImports = await loadBuiltinHookImports(root);
	const data = await loadDataProgram(root, project.sourceFiles);

	const env = { compiler, rules, policy, builtinHookImports, read, display };
	const first = buildPass({ ...env, targets });
	const build = first.findings;
	const partial = new Set(first.unreadable);

	const moduleCount = build.length;
	const requireDependencies =
		policy?.requireDependencies === true && policy.dependencyViolations !== null;
	if ((baseline !== null || requireDependencies) && policy !== null) {
		attempt(skipped, 'strong-coverage', () => {
			if (baseline !== null && project.sourceFiles.length >= SOURCE_FILE_LIMIT) {
				throw new CliError(
					`The project has more than ${SOURCE_FILE_LIMIT} source files, so Strong coverage cannot be measured completely.`,
				);
			}
			const measureOptions = {
				project,
				policy,
				targets,
				whole: true,
				read,
				statusOf: first.checker.statusOf,
			};
			const { modules, unmeasured } = measureModules(measureOptions);
			if (baseline !== null) {
				build.push(
					...checkCoverage({
						modules,
						baseline,
						policy,
						complete: true,
						unmeasured,
						display,
					}).findings,
				);
			}
			if (requireDependencies) build.push(...checkStrongDependencies(measureOptions));
		});
	}
	if (data !== null) build.push(...checkDataContracts({ data, project, display }));

	/** @type {CodeFinding[]} */
	const findings = build.map((finding, index) => {
		const classified = classify(finding, rules, 'compiler');
		if (index >= moduleCount) WHOLE_PROJECT.add(classified);
		return classified;
	});

	/** @type {CodeFinding[]} */
	const base = [];
	/** @type {Map<string, string>} */
	const baseSources = new Map();
	/** @type {Map<string, string>} Base contents of changed files that existed there. */
	const baseModules = new Map();
	const scanned = scope
		? project.sourceFiles.filter((file) => scope.files.has(file))
		: project.sourceFiles;
	if (scope) {
		for (const absolute of scanned) {
			const source = await scope.baseSource(absolute);
			if (source === null) continue;
			baseSources.set(display(absolute), source);
			baseModules.set(absolute, source);
		}
	}

	if (rules.source === 'package') {
		const seen = new Set(findings.map(positionKey));
		const preview = previewPass({ ...env, targets, strong: first.observed.strong, seen });
		findings.push(...preview.findings);
		for (const absolute of preview.stopped) partial.add(display(absolute));
		const scan = await scanDeprecations({
			project,
			rules,
			skipped,
			display,
			files: scanned,
			base: scope ? baseModules : undefined,
		});
		findings.push(...scan.findings);
		base.push(...scan.base);
	} else {
		const why = 'the installed octane does not provide octane/compiler/diagnostics';
		skipped.push({ name: 'strong-preview', reason: why }, { name: 'deprecations', reason: why });
	}
	for (const absolute of first.observed.stopped) partial.add(display(absolute));

	if (scope) {
		// Compile from the base only what was an Octane module on both sides: a
		// .tsx that gained the Octane pragma introduces everything it reports.
		const now = new Set(targets);
		const atBase = new Set(
			(
				await selectTargets({
					project,
					policy,
					read: (file) => baseModules.get(file) ?? read(file),
				})
			).targets,
		);
		const baseEnv = {
			...env,
			read: (/** @type {string} */ file) => /** @type {string} */ (baseModules.get(file)),
			targets: [...baseModules.keys()].filter((file) => now.has(file) && atBase.has(file)),
		};
		const baseFirst = buildPass(baseEnv);
		const compiled = baseFirst.findings.map((finding) => classify(finding, rules, 'compiler'));
		base.push(...compiled);
		if (rules.source === 'package') {
			base.push(
				...previewPass({
					...baseEnv,
					strong: baseFirst.observed.strong,
					seen: new Set(compiled.map(positionKey)),
				}).findings,
			);
		}
	}

	return { findings, skipped, partial: [...partial].sort(), notes, base, baseSources };
}

/** @param {{ code: string, file: string, line: number, column: number }} finding */
const positionKey = ({ code, file, line, column }) => `${code}\0${file}\0${line}\0${column}`;

/**
 * The finding as doctor reports it: compiler severities, with `hint` as info,
 * and the fix text and docs link from the rules rather than the engine.
 *
 * @param {import('../../analysis/engine.js').Finding} finding
 * @param {import('./rules.js').Rules} rules
 * @param {CodeFinding['source']} source
 * @returns {CodeFinding}
 */
function classify(finding, rules, source) {
	const entry = rules.entries.get(finding.code);
	const docs = entry?.url ?? GENERIC_DOCS_URL;
	const parts = [...finding.suggestions];
	if (parts.length === 0 && entry?.replacement) parts.push(entry.replacement);
	if (finding.edits) {
		const preview = source === 'strong-advisory' ? ' --strong-preview' : '';
		parts.push(`\`octane analyze${preview} --fix ${finding.file}\` applies the compiler's edit.`);
	}
	return {
		source,
		code: finding.code,
		category: entry?.category ?? 'Bugs',
		severity: finding.severity === 'hint' ? 'info' : finding.severity,
		file: finding.file,
		line: finding.line,
		column: finding.column,
		message: finding.message,
		fix: parts.join(' ') || `See ${docs}.`,
		docs,
	};
}

/**
 * The installed octane's deprecation scan over the project's sources, and over
 * `base`, the base contents of changed files, when a scope compares.
 *
 * @param {{ project: import('../../kernel/project.js').Project,
 *   rules: import('./rules.js').Rules, skipped: Skipped[],
 *   display: (absolute: string) => string, files: string[],
 *   base: Map<string, string> | undefined }} options
 * @returns {Promise<{ findings: CodeFinding[], base: CodeFinding[] }>}
 */
async function scanDeprecations({ project, rules, skipped, display, files: candidates, base }) {
	const entry = rules.entries.get('OCTANE_DEPRECATED_API');
	const docs = entry?.url ?? GENERIC_DOCS_URL;
	const none = { findings: [], base: [] };
	const isSource = (/** @type {string} */ file) => !file.endsWith('.d.ts');
	try {
		const scanner = await importFromProject(project.root, 'octane/compiler/typescript');
		if (typeof scanner.findDeprecatedUses !== 'function') {
			skipped.push({
				name: 'deprecations',
				reason: 'the installed octane has no deprecation scan',
			});
			return none;
		}
		const scan = scanner.findDeprecatedUses({
			root: project.root,
			files: candidates.filter(isSource),
			base: base && new Map([...base].filter(([file]) => isSource(file))),
		});
		if (scan.status !== 'ok') {
			skipped.push({ name: 'deprecations', reason: scan.status });
			return none;
		}
		/** @param {any} use @returns {CodeFinding} */
		const toFinding = (use) => ({
			source: /** @type {const} */ ('deprecation'),
			code: use.code,
			category: entry?.category ?? 'Maintainability',
			severity: /** @type {const} */ ('warning'),
			file: display(use.file),
			line: use.line,
			column: use.column + 1,
			message: use.message,
			fix: use.replacement ?? 'Replace it; the deprecation notice at its declaration says why.',
			docs,
		});
		return { findings: scan.findings.map(toFinding), base: (scan.base ?? []).map(toFinding) };
	} catch (error) {
		skipped.push({
			name: 'deprecations',
			reason: error instanceof Error ? error.message : String(error),
		});
		return none;
	}
}
