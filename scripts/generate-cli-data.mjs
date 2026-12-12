// Snapshot the repository's own binding, error-code, Strong diagnostic, and
// compiler diagnostic catalogs into a single
// JSON file that ships inside @octanejs/cli.
//
// The CLI runs against arbitrary user projects, so it cannot read this
// repository at runtime. Generating the snapshot from the same sources that
// produce docs/bindings-status.md keeps `octane bindings`, `octane add`, and
// `octane explain` from drifting into a hand-maintained second copy.
//
// Regenerate with `pnpm cli:data`; CI runs `pnpm cli:data:check`.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { format, resolveConfig } from 'prettier';
import ts from 'typescript';
import { KNOWN_BINDINGS } from '../packages/octane-mcp-server/src/bridge.js';
import {
	STRONG_DIAGNOSTICS,
	STRONG_RECIPES,
} from '../packages/octane/src/compiler/strong-diagnostics.js';
import { strongDocsUrl } from '../packages/octane/src/compiler/strong-fixes.js';
import { COMPILER_DIAGNOSTICS } from '../packages/octane/src/compiler/compiler-diagnostics.js';
import { compilerDocsUrl } from '../packages/octane/src/compiler/docs-url.js';
import { readEcosystemCatalogs } from './workspace-packages.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = path.join(REPO, 'packages/cli/src/data/octane-data.json');

/**
 * @param {string} file
 * @returns {any}
 */
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

function buildBindings() {
	const categories = new Map();
	for (const group of readEcosystemCatalogs().bindingCategories) {
		for (const binding of group.packages) categories.set(binding.packageName, group.title);
	}

	const bindings = [];
	for (const dir of readdirSync(path.join(REPO, 'packages')).sort()) {
		const base = path.join(REPO, 'packages', dir);
		let manifest;
		let status;
		try {
			manifest = readJson(path.join(base, 'package.json'));
			status = readJson(path.join(base, 'status.json'));
		} catch {
			continue;
		}
		if (manifest.private) continue;

		bindings.push({
			name: manifest.name,
			version: manifest.version,
			category: categories.get(manifest.name) ?? 'Uncategorized',
			upstream: status.upstream ?? null,
			surface: status.surface ?? '',
			divergences: status.divergences ?? [],
			ssr: status.ssr ?? '',
			verified: status.verified ?? null,
			// The codemod checks each migrated subpath import against these.
			exports: Object.keys(manifest.exports ?? {}).filter(
				(key) => key.startsWith('./') && key !== './package.json',
			),
		});
	}
	return bindings;
}

function buildErrorCodes() {
	const catalog = readJson(path.join(REPO, 'packages/octane/error-codes/codes.json'));
	return Object.fromEntries(
		Object.entries(catalog.codes).map(([code, entry]) => [
			code,
			{ message: entry.message, runtime: entry.runtime, status: entry.status },
		]),
	);
}

function buildMotionExports() {
	const dir = path.join(REPO, 'packages/motion');
	const entry = path.resolve(dir, readJson(path.join(dir, 'package.json')).exports['.']);
	const program = ts.createProgram([entry], {
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		target: ts.ScriptTarget.ESNext,
		skipLibCheck: true,
		types: [],
	});
	const source = program.getSourceFile(entry);
	const checker = program.getTypeChecker();
	for (const statement of source.statements) {
		if (
			ts.isExportDeclaration(statement) &&
			statement.moduleSpecifier &&
			!checker.getSymbolAtLocation(statement.moduleSpecifier)
		) {
			throw new Error(`Cannot resolve Motion re-export ${statement.moduleSpecifier.getText()}`);
		}
	}
	return checker
		.getExportsOfModule(checker.getSymbolAtLocation(source))
		.map((symbol) => symbol.name)
		.sort();
}

function buildStrongDiagnostics() {
	return {
		diagnostics: Object.fromEntries(
			STRONG_DIAGNOSTICS.map((entry) => [
				entry.code,
				{
					severity: entry.severity,
					category: entry.category,
					...(entry.doctor && { doctor: entry.doctor }),
					detects: entry.detects,
					replacement: entry.replacement,
					url: strongDocsUrl(entry.code),
				},
			]),
		),
		recipes: STRONG_RECIPES.map((recipe) => ({
			id: recipe.id,
			title: recipe.title,
			react: recipe.react,
			strong: recipe.strong,
			codes: recipe.codes,
		})),
	};
}

function buildCompilerDiagnostics() {
	return Object.fromEntries(
		COMPILER_DIAGNOSTICS.map((entry) => [
			entry.code,
			{
				severity: entry.severity,
				category: entry.category,
				detects: entry.detects,
				replacement: entry.replacement,
				url: compilerDocsUrl(entry.code),
			},
		]),
	);
}

const data = {
	bindings: buildBindings(),
	reactPackages: Object.fromEntries(
		Object.entries(KNOWN_BINDINGS).sort(([a], [b]) => a.localeCompare(b)),
	),
	motionExports: buildMotionExports(),
	errorCodes: buildErrorCodes(),
	strongDiagnostics: buildStrongDiagnostics(),
	compilerDiagnostics: buildCompilerDiagnostics(),
};

// Formatted through prettier, because generated baselines share the repo-wide
// `pnpm format:check` gate. Emitting hand-chosen indentation here would make the
// two gates contradict each other.
const serialized = await format(JSON.stringify(data), {
	...(await resolveConfig(OUTPUT)),
	filepath: OUTPUT,
});

if (process.argv.includes('--check')) {
	let current = '';
	try {
		current = readFileSync(OUTPUT, 'utf8');
	} catch {
		// Treated as a mismatch below.
	}
	if (current !== serialized) {
		console.error(`${path.relative(REPO, OUTPUT)} is out of date. Run \`pnpm cli:data\`.`);
		process.exit(1);
	}
	console.log(`${path.relative(REPO, OUTPUT)} is up to date.`);
} else {
	writeFileSync(OUTPUT, serialized);
	console.log(
		`Wrote ${path.relative(REPO, OUTPUT)}: ${data.bindings.length} bindings, ` +
			`${Object.keys(data.reactPackages).length} React packages, ` +
			`${Object.keys(data.errorCodes).length} error codes, ` +
			`${Object.keys(data.strongDiagnostics.diagnostics).length} Strong diagnostics, ` +
			`${Object.keys(data.compilerDiagnostics).length} compiler diagnostics.`,
	);
}
