import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATA } from '../data/index.js';
import { CliError } from '../kernel/errors.js';
import { importFromProject } from '../kernel/project.js';
import { compareCoverage, isOctaneModule, loadJsxPragma, projectPath } from './strong-coverage.js';

/**
 * @typedef {Object} Finding
 * @property {string} file relative to the project root
 * @property {number} line
 * @property {number} column 1-based, matching editor gutters
 * @property {'error' | 'warning' | 'hint'} severity
 * @property {string} code
 * @property {string} message
 * @property {string[]} suggestions
 * @property {{ start: number, end: number, text: string }[]} [edits] the
 *   source edits `--fix` applies, as offsets into the file's current text
 * @property {string} [url] where the code is documented
 * @property {{ message: string, source: string, location: string }} [cause] the
 *   expression in another module that the call at this position reaches, and
 *   the message without the call
 * @property {true} [preview] only reported because `--strong-preview`
 *   compiled a module that is not Strong as if it were
 */

/**
 * @typedef {Object} Compiler
 * @property {(source: string, filename: string, options?: object) => { diagnostics: readonly any[] }} compile
 * @property {((source: string, filename: string, options?: object) => { diagnostics: any[], error: unknown }) | null} collectDiagnostics
 *   every diagnostic in a module, where `compile` throws the first error.
 *   Older compilers do not have it.
 */

/**
 * Load the project's own compiler.
 *
 * The diagnostics belong to the compiler, and it is the compiler in the
 * project's node_modules that decides what this project's code means. Shipping
 * a second copy in the CLI would report on a different version than the one
 * that builds the app.
 *
 * @param {string} root
 * @returns {Promise<Compiler>}
 */
export async function loadCompiler(root) {
	const require = createRequire(path.join(root, 'noop.js'));
	let entry;
	try {
		entry = require.resolve('octane/compiler');
	} catch {
		throw new CliError('Could not resolve `octane/compiler` from this project.', {
			hint: 'Install the runtime first: pnpm add octane',
		});
	}
	const module = await import(pathToFileURL(entry).href);
	if (typeof module.compile !== 'function') {
		throw new CliError('The installed octane build exposes no compiler.');
	}
	return {
		compile: module.compile,
		collectDiagnostics:
			typeof module.collectDiagnostics === 'function' ? module.collectDiagnostics : null,
	};
}

/**
 * The project compiler's answer to which imports of a module are Octane
 * built-in hooks under another name, which Strong diagnostics check as those
 * built-ins, as the build does. Null when the installed octane predates it.
 *
 * @param {string} root
 * @returns {Promise<((source: string, absolute: string) => object[]) | null>}
 */
export async function loadBuiltinHookImports(root) {
	try {
		const bundler = await importFromProject(root, 'octane/compiler/bundler');
		const compiler = bundler.createOctaneCompiler?.({ root });
		return typeof compiler?.builtinHookImports === 'function'
			? (source, absolute) => compiler.builtinHookImports(source, absolute)
			: null;
	} catch {
		return null;
	}
}

/**
 * Strong codes and the native text `onChange` error Strong promotes, keyed to
 * their documentation.
 *
 * @type {Record<string, { url: string }>}
 */
const STRONG_CODES = DATA.strongDiagnostics?.diagnostics ?? {};

/**
 * @param {any} diagnostic
 * @param {string} file
 * @returns {Finding}
 */
export function findingOf(diagnostic, file) {
	/** @type {Finding} */
	const finding = {
		file,
		line: diagnostic.start?.line ?? 1,
		column: (diagnostic.start?.column ?? 0) + 1,
		severity:
			diagnostic.severity === 'error'
				? 'error'
				: diagnostic.severity === 'hint'
					? 'hint'
					: 'warning',
		code: diagnostic.code,
		// The compiler prefixes its own code; the report already has a column
		// for it.
		message: String(diagnostic.message).replace(`[${diagnostic.code}] `, ''),
		suggestions: describeSuggestions(diagnostic.suggestions),
	};
	/** @type {{ start: number, end: number, text: string }[] | undefined} */
	const edits = diagnostic.suggestions?.find((/** @type {any} */ suggestion) =>
		Array.isArray(suggestion?.edits),
	)?.edits;
	if (edits?.length) {
		finding.edits = edits.map(({ start, end, text }) => ({ start, end, text }));
	}
	const url = STRONG_CODES[diagnostic.code]?.url;
	if (url !== undefined) finding.url = url;
	if (diagnostic.cause) finding.cause = diagnostic.cause;
	return finding;
}

/**
 * Compiler suggestions are structured edits (a span plus the replacement), not
 * prose. Describe the ones whose shape is known and drop the rest, so the report
 * never prints `[object Object]`.
 *
 * @param {readonly any[] | undefined} suggestions
 * @returns {string[]}
 */
function describeSuggestions(suggestions) {
	const described = [];
	for (const suggestion of suggestions ?? []) {
		if (typeof suggestion === 'string') described.push(suggestion);
		else if (typeof suggestion?.message === 'string') described.push(suggestion.message);
		else if (typeof suggestion?.attribute === 'string') {
			const at = suggestion.start
				? ` at ${suggestion.start.line}:${suggestion.start.column + 1}`
				: '';
			described.push(`use \`${suggestion.attribute}\`${at}`);
		}
	}
	return described;
}

/**
 * Position appended by the compiler to a thrown message, e.g. `(App.tsrx:6:18)`.
 * Semantic errors carry their location this way rather than on `loc`.
 */
const TRAILING_LOCATION = /\s*\(([^()\s]+):(\d+):(\d+)\)\s*$/;

/**
 * Position a parser appends to its own message, e.g. `Unexpected token (2:10)`:
 * the zero-based `loc` an Acorn-style `SyntaxError` also carries.
 */
const PARSER_LOCATION = /\s*\((\d+):(\d+)\)\s*$/;

/**
 * A compiler error that carries its own code, e.g. a Strong rule:
 * `/abs/App.tsrx:4:21: [OCTANE_STRONG_EFFECT_STATE_UPDATE] Strong mode …`.
 * The position is already in the finding's columns.
 */
const COMPILER_CODE = /^(?:[^\n]*?:\d+:\d+: )?\[(OCTANE_[A-Z0-9_]+)\] /;

/**
 * A leading `"use strong"` directive, after any comments such as a JSX pragma.
 * Only consulted without a Strong policy, when `compiler.strong` is off and
 * the directive is the one way a module can be Strong.
 */
const STRONG_DIRECTIVE =
	/^(?:\s|\/\/[^\n]*|\/\*[\s\S]*?\*\/)*(?:(['"])use [^'"]*\1\s*;?\s*)*?(['"])use strong\2/;

/**
 * Normalise a thrown compile failure into a finding.
 *
 * Two shapes reach here. A genuine parse failure carries a `loc`: a syntax
 * error has Acorn's `{ line, column }` and repeats it at the end of its message,
 * and a parser diagnostic with a range (two outputs in one code block, a
 * redeclared binding) has `{ start, end }`. A semantic failure (a slot-keyed
 * hook in a plain JS loop, say) is thrown with its position appended to the
 * message instead, so recovering it keeps the report pointing at the offending
 * line rather than at 1:1.
 *
 * @param {unknown} error
 * @param {string} file
 * @param {string} [code] overrides the derived code, for a read failure
 * @returns {Finding}
 */
export function thrownFailure(error, file, code) {
	const thrown = error instanceof Error ? error.message : String(error);
	// A coded compiler error names its rule; reporting it as a parse failure
	// would hide the code that `--code` filters on and the docs index.
	const coded = COMPILER_CODE.exec(thrown);
	const message = coded ? thrown.slice(coded[0].length) : thrown;
	code ??= coded?.[1];
	const loc = /** @type {any} */ (error)?.loc;
	if (loc) {
		const start = loc.start ?? loc;
		const line = start.line ?? 1;
		const column = start.column ?? 0;
		// The position has its own columns, so drop the parser's copy of it.
		const repeated = PARSER_LOCATION.exec(message);
		const duplicate =
			repeated !== null && Number(repeated[1]) === line && Number(repeated[2]) === column;
		return {
			file,
			line,
			column: column + 1,
			severity: 'error',
			code: code ?? 'OCTANE_PARSE_ERROR',
			message: duplicate ? message.slice(0, repeated.index) : message,
			suggestions: [],
		};
	}

	const trailing = TRAILING_LOCATION.exec(message);
	return {
		file,
		line: trailing ? Number(trailing[2]) : 1,
		column: trailing ? Number(trailing[3]) : 1,
		severity: 'error',
		// Not every throw is a parse failure; saying so sends people looking for
		// a syntax mistake that is not there.
		code: code ?? 'OCTANE_COMPILE_ERROR',
		// The position now has its own columns, so drop the duplicate tail.
		message: trailing ? message.slice(0, trailing.index) : message,
		suggestions: [],
	};
}

/**
 * A test file, which reaches its runner but never an application build, so
 * the Strong dependency report and requirement leave it out.
 */
export const TEST_FILE = /\.(?:test|spec)\.[^/]+$/;

/**
 * The project's octane/data contract program, once the app imports the
 * manifest, as the build runs it. Null when it does not, or when the installed
 * octane predates the program.
 *
 * @param {string} root
 * @param {string[]} files
 */
export async function loadDataProgram(root, files) {
	let data;
	try {
		const bundler = await importFromProject(root, 'octane/compiler/bundler');
		data = bundler.createDataProgram?.(root, files) ?? null;
	} catch {
		return null;
	}
	return data?.importsManifest() === true ? data : null;
}

/**
 * Every octane/data contract finding in the program.
 *
 * @param {{ data: any, project: import('../kernel/project.js').Project,
 *   display: (absolute: string) => string }} options
 * @returns {Finding[]}
 */
export function checkDataContracts({ data, project, display }) {
	const diagnostics = [
		...project.sourceFiles.flatMap((/** @type {string} */ absolute) => data.check(absolute)),
		...data.report(),
	];
	return diagnostics.map((diagnostic) => findingOf(diagnostic, display(diagnostic.filename)));
}

/**
 * The modules to analyze when no files are named: every `.tsrx`, and every
 * `.tsx` whose JSX belongs to Octane, by the same pragma and tsconfig rule the
 * coverage baseline uses. Another framework's JSX in a mixed project is left
 * alone.
 *
 * @param {{ project: import('../kernel/project.js').Project,
 *   policy: import('./strong-coverage.js').StrongPolicy | null,
 *   read: (absolute: string) => string }} options
 * @returns {Promise<{ targets: string[], notes: string[] }>}
 */
export async function selectTargets({ project, policy, read }) {
	const jsxImportSource = project.tsconfig?.config?.compilerOptions?.jsxImportSource;
	/** @type {string[]} */
	const notes = [];
	const ownership = policy ?? (await loadJsxPragma(project.root));
	const tsx = project.sourceFiles.filter((file) => file.endsWith('.tsx'));
	const targets = [...project.tsrxFiles];
	if (ownership === null) {
		if (tsx.length > 0) {
			notes.push(
				'The installed octane cannot say which .tsx modules are Octane JSX, so only .tsrx files were analyzed. Name .tsx files explicitly, or update octane.',
			);
		}
	} else {
		for (const absolute of tsx) {
			let source;
			try {
				source = read(absolute);
			} catch {
				continue;
			}
			if (isOctaneModule(absolute, source, jsxImportSource, ownership)) targets.push(absolute);
		}
		targets.sort();
	}
	return { targets, notes };
}

/**
 * @typedef {Object} ModuleCheck
 * @property {Finding[]} findings
 * @property {import('./strong-coverage.js').StrongStatus | undefined} status
 *   whether the build treats the module as Strong; undefined without a policy
 *   or when the module does not parse
 */

/**
 * Checks modules one at a time, remembering each module's Strong status.
 *
 * `policy` is the build's Strong policy and decides which modules are Strong,
 * so `octane.config`'s compiler.strong reaches a module without a directive of
 * its own. With `preview`, every module compiles as if Strong were on, and the
 * Strong findings of a module that is not Strong are tagged `preview`.
 *
 * @param {{ compiler: Compiler,
 *   policy: import('./strong-coverage.js').StrongPolicy | null,
 *   builtinHookImports: ((source: string, absolute: string) => object[]) | null,
 *   read: (absolute: string) => string,
 *   display: (absolute: string) => string,
 *   preview?: boolean }} env
 */
export function createModuleChecker({
	compiler,
	policy,
	builtinHookImports,
	read,
	display,
	preview = false,
}) {
	/** @type {Map<string, import('./strong-coverage.js').StrongStatus>} */
	const statuses = new Map();
	const hookImports = policy?.builtinHookImports ?? builtinHookImports;

	/**
	 * One parse per module answers both the compile options and coverage.
	 * Throws when the module does not parse.
	 *
	 * @param {string} absolute
	 * @param {string} source
	 */
	const statusOf = (absolute, source) => {
		let status = statuses.get(absolute);
		if (status === undefined && policy) {
			status = policy.status(source, absolute);
			statuses.set(absolute, status);
		}
		return status;
	};

	return {
		statusOf,

		/**
		 * Forget a module's Strong status after its source changed. The caller
		 * owns the source cache behind `read`.
		 *
		 * @param {string} absolute
		 */
		invalidate(absolute) {
			statuses.delete(absolute);
		},

		/**
		 * Every finding in one module, under the policy the build applies.
		 *
		 * @param {string} absolute
		 * @returns {ModuleCheck}
		 */
		check(absolute) {
			const file = display(absolute);
			let source;
			try {
				source = read(absolute);
			} catch (error) {
				// Unreadable is not unparseable; saying so sends people to the wrong fix.
				return { findings: [thrownFailure(error, file, 'OCTANE_READ_ERROR')], status: undefined };
			}
			let strong = false;
			try {
				const status = statusOf(absolute, source);
				strong = status?.strong ?? STRONG_DIRECTIVE.test(source);
			} catch {
				// Unparseable; the compile below reports it in its own terms.
			}
			const options =
				strong || preview
					? {
							strong: true,
							builtinHookImports: hookImports?.(source, absolute) ?? [],
							importedCall: policy?.importedCallCheck?.(absolute) ?? undefined,
						}
					: {};
			/** @type {Finding[]} */
			const found = [];
			if (compiler.collectDiagnostics !== null) {
				// A file that will not compile is the most severe thing analyze can
				// find, and it must not stop the other files being reported.
				try {
					const result = compiler.collectDiagnostics(source, absolute, options);
					for (const diagnostic of result.diagnostics) found.push(findingOf(diagnostic, file));
					if (result.error != null) found.push(thrownFailure(result.error, file));
				} catch (error) {
					found.push(thrownFailure(error, file));
				}
			} else {
				try {
					for (const diagnostic of compiler.compile(source, absolute, options).diagnostics ?? []) {
						found.push(findingOf(diagnostic, file));
					}
				} catch (error) {
					found.push(thrownFailure(error, file));
				}
			}
			if (preview && !strong) {
				for (const finding of found) {
					if (finding.code in STRONG_CODES) finding.preview = true;
				}
			}
			return { findings: found, status: statuses.get(absolute) };
		},
	};
}

/**
 * Check every target, reporting progress on `spinner`. `refine` sees each
 * module's result and may return a replacement, which is how `--fix` reports
 * what a fixed module still has.
 *
 * @param {{ checker: ReturnType<typeof createModuleChecker>, targets: string[],
 *   spinner: { stop: (message: string) => void },
 *   refine?: (absolute: string, result: ModuleCheck) => ModuleCheck }} options
 * @returns {Finding[]}
 */
export function checkModules({ checker, targets, spinner, refine }) {
	/** @type {Finding[]} */
	const findings = [];
	for (const absolute of targets) {
		let result = checker.check(absolute);
		if (refine) result = refine(absolute, result);
		findings.push(...result.findings);
	}
	spinner.stop(`Compiled ${targets.length} file(s)`);
	return findings;
}

/**
 * Each Octane module's Strong status, for the coverage comparison and the
 * Strong dependency report. A module that cannot be read or parsed is
 * unmeasured: neither a regression nor proof of staleness.
 *
 * @param {{ project: import('../kernel/project.js').Project,
 *   policy: import('./strong-coverage.js').StrongPolicy,
 *   targets: string[], whole: boolean,
 *   read: (absolute: string) => string,
 *   statusOf: (absolute: string, source: string) => import('./strong-coverage.js').StrongStatus | undefined }} options
 */
export function measureModules({ project, policy, targets, whole, read, statusOf }) {
	const jsxImportSource = project.tsconfig?.config?.compilerOptions?.jsxImportSource;
	/** @type {import('./strong-coverage.js').CoverageModule[]} */
	const modules = [];
	/** @type {Set<string>} */
	const unmeasured = new Set();
	for (const absolute of whole ? project.sourceFiles : targets) {
		const file = projectPath(project.root, absolute);
		if (file.startsWith('../') || path.isAbsolute(file)) continue;
		let source;
		try {
			source = read(absolute);
		} catch {
			unmeasured.add(file);
			continue;
		}
		if (!isOctaneModule(absolute, source, jsxImportSource, policy)) continue;
		try {
			const status = /** @type {import('./strong-coverage.js').StrongStatus} */ (
				statusOf(absolute, source)
			);
			modules.push({ file, absolute, status });
		} catch {
			unmeasured.add(file);
		}
	}
	return { modules, unmeasured };
}

/**
 * The coverage comparison against `octane-strong-baseline.json`.
 *
 * @param {Parameters<typeof compareCoverage>[0]} options
 */
export function checkCoverage(options) {
	return compareCoverage(options);
}

/**
 * What `compiler.strongDependencies.require` rejects, as build errors. The
 * build walks every application module, whether or not Octane compiles it, so a
 * plain barrel or helper counts as well. Test files never reach an application
 * build, so they are left to their runner.
 *
 * @param {{ project: import('../kernel/project.js').Project,
 *   policy: import('./strong-coverage.js').StrongPolicy,
 *   targets: string[], whole: boolean,
 *   read: (absolute: string) => string,
 *   statusOf: (absolute: string, source: string) => import('./strong-coverage.js').StrongStatus | undefined }} options
 * @returns {Finding[]}
 */
export function checkStrongDependencies({ project, policy, targets, whole, read, statusOf }) {
	/** @type {Finding[]} */
	const findings = [];
	for (const absolute of whole ? project.sourceFiles : targets) {
		const file = projectPath(project.root, absolute);
		if (
			absolute.endsWith('.d.ts') ||
			TEST_FILE.test(file) ||
			file.startsWith('../') ||
			path.isAbsolute(file)
		) {
			continue;
		}
		let violations;
		try {
			const source = read(absolute);
			if (!statusOf(absolute, source)?.config) continue;
			violations = policy.dependencyViolations?.(source, absolute) ?? [];
		} catch {
			// Unreadable or unparseable: reported in the module's own terms.
			continue;
		}
		for (const violation of violations) {
			findings.push({
				file,
				line: violation.line,
				column: violation.column + 1,
				severity: 'error',
				code: violation.code,
				message: violation.message,
				suggestions: [],
			});
		}
	}
	return findings;
}
