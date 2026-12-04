// A package that declares Strong modules by path (`"octane": { "strong": [...] }`)
// keeps the list import-closed: no declared module loads a module of the same
// package that the list leaves out. Otherwise a Strong consumer reaches code that
// no Strong rule checked, and `compiler.strongDependencies.require` fails its
// build there. An entry names a file or a directory prefix, as the compiler reads
// it (`_inPackagePaths` in packages/octane/src/compiler/bundler.js).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The extensions a bundler tries, in the compiler's order (strong-dependencies.js). */
const EXTENSIONS = ['.tsrx', '.tsx', '.ts', '.jsx', '.js', '.mts', '.mjs'];
const MODULE = /(?<!\.d)\.(?:tsrx|[jt]sx?|m[jt]s)$/;

/** Comments and template text, which are not code. Quoted strings stay: a specifier is one. */
const TEXT =
	/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:\\.|[^'\\\n])*'?|"(?:\\.|[^"\\\n])*"?|`(?:\\[\s\S]|[^`\\])*`?/g;

/**
 * `import|export <clause> from '<request>'`, or a bare `import '<request>'`, for a
 * relative request. The clause never reaches into the next statement. A dynamic
 * `import('./x')` is not read: in package sources it is almost always a type
 * (`import('./x').T`), which only a parser can tell apart.
 */
const REQUEST =
	/^\s*(?:import|export)\s+(?:((?:(?!\b(?:import|export)\b)[^;])*?)\s*\bfrom\s*)?(['"])(\.[^'"]*)\2/gm;

/** `type X`, `type { … }`, `type *`, or `{ type A, type B }`: TypeScript erases it. */
function isTypeOnly(clause) {
	if (/^type\s/.test(clause)) return true;
	const names = /^\{(.*)\}$/s
		.exec(clause)?.[1]
		.split(',')
		.filter((name) => name.trim());
	return !!names?.length && names.every((name) => /^\s*type\s/.test(name));
}

/**
 * The relative requests `source` loads at runtime: its static imports and
 * re-exports, except the type-only ones.
 */
function runtimeRelativeRequests(source) {
	const code = source.replace(TEXT, (text) =>
		text[0] === "'" || text[0] === '"' ? text : text.replace(/[^\n]/g, ' '),
	);
	const requests = [];
	for (const [, clause = '', , request] of code.matchAll(REQUEST)) {
		if (!isTypeOnly(clause.trim())) requests.push(request);
	}
	return requests;
}

/** The module file a bundler loads for `base`, or null for a missing or non-module file. */
function resolveModule(base) {
	const candidates = [
		base,
		...EXTENSIONS.map((extension) => base + extension),
		...EXTENSIONS.map((extension) => path.join(base, `index${extension}`)),
	];
	if (base.endsWith('.js')) candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`);
	return (
		candidates.find(
			(candidate) =>
				MODULE.test(candidate) && statSync(candidate, { throwIfNoEntry: false })?.isFile(),
		) ?? null
	);
}

function* moduleFiles(target) {
	const stats = statSync(target, { throwIfNoEntry: false });
	if (stats?.isFile() && MODULE.test(target)) yield target;
	if (!stats?.isDirectory()) return;
	for (const entry of readdirSync(target)) {
		if (entry !== 'node_modules') yield* moduleFiles(path.join(target, entry));
	}
}

/**
 * Each `declared -> undeclared` import in the package at `packageDir`, as paths
 * relative to it. Empty when the package declares no path list.
 *
 * @param {string} packageDir
 * @returns {string[]}
 */
export function findStrongClosureViolations(packageDir) {
	const strong = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')).octane
		?.strong;
	if (!Array.isArray(strong)) return [];
	const entries = strong.map((entry) => entry.replace(/\/+$/, ''));
	// Manifest entries use `/`, so compare POSIX paths on every platform.
	const relative = (file) => path.relative(packageDir, file).split(path.sep).join('/');
	const declared = (file) =>
		entries.some((entry) => file === entry || file.startsWith(`${entry}/`));
	const violations = new Set();
	for (const entry of entries) {
		for (const file of moduleFiles(path.join(packageDir, entry))) {
			for (const request of runtimeRelativeRequests(readFileSync(file, 'utf8'))) {
				const target = resolveModule(path.resolve(path.dirname(file), request));
				if (target === null) continue;
				const name = relative(target);
				if (!name.startsWith('../') && !declared(name)) {
					violations.add(`${relative(file)} -> ${name}`);
				}
			}
		}
	}
	return [...violations].sort();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const packages = path.resolve(import.meta.dirname, '../packages');
	for (const name of readdirSync(packages).sort()) {
		const directory = path.join(packages, name);
		if (!existsSync(path.join(directory, 'package.json'))) continue;
		const violations = findStrongClosureViolations(directory);
		if (violations.length === 0) continue;
		process.exitCode = 1;
		console.error(
			`packages/${name}/package.json declares Strong modules that import modules it leaves out:`,
		);
		for (const violation of violations) console.error(`  ${violation}`);
	}
	if (process.exitCode === 1) {
		console.error(
			'Declare each import target once `octane analyze --strong-preview <file>` reports nothing for it, or drop the importer from "octane": { "strong": [...] }.',
		);
	} else {
		console.log('Every Strong path-list declaration is import-closed.');
	}
}
