/**
 * Node-only scan for uses of APIs that `octane` and `@octanejs/*` packages mark
 * `@deprecated`, found through the project's own TypeScript 5.9 or 6 checker so
 * nobody has to write a rule per deprecation. Exported from
 * `octane/compiler/typescript`.
 */

import { existsSync, readFileSync } from 'node:fs';
import nodePath from 'node:path';
import { classicProjectInternals, createClassicTextTypeProject } from './text-types-classic.js';
import { loadTypeScript } from './typescript-module.js';

export const DEPRECATED_API_CODE = 'OCTANE_DEPRECATED_API';

/** @type {Map<string, string | null>} Package name by directory. */
const packageNames = new Map();

/** The `name` of the nearest package.json at or above a declaration file. */
function owningPackage(file) {
	const visited = [];
	let directory = nodePath.dirname(file);
	let name = null;
	for (;;) {
		const cached = packageNames.get(directory);
		if (cached !== undefined) {
			name = cached;
			break;
		}
		visited.push(directory);
		const manifest = nodePath.join(directory, 'package.json');
		if (existsSync(manifest)) {
			try {
				name = JSON.parse(readFileSync(manifest, 'utf8')).name ?? null;
			} catch {
				name = null;
			}
			break;
		}
		const parent = nodePath.dirname(directory);
		if (parent === directory) break;
		directory = parent;
	}
	for (const entry of visited) packageNames.set(entry, name);
	return name;
}

const isOctanePackage = (name) =>
	name === 'octane' || (typeof name === 'string' && name.startsWith('@octanejs/'));

/**
 * @param {{ root: string, files: readonly string[], typescript?: string }} input
 *   `root` is the absolute project root, `files` the absolute files to report on.
 *   `typescript` names the TypeScript to use, as for `createTextTypeProject`.
 * @returns {{ status: 'ok' | 'typescript-missing' | 'typescript-unsupported', findings: DeprecatedUse[] }}
 */
export function findDeprecatedUses({ root, files, typescript: request }) {
	let loaded;
	try {
		loaded = loadTypeScript(request, root);
	} catch {
		return { status: 'typescript-missing', findings: [] };
	}
	if (loaded.kind !== 'classic') return { status: 'typescript-unsupported', findings: [] };
	const ts = loaded.ts;
	const tsconfig =
		ts.findConfigFile(root, ts.sys.fileExists) ?? nodePath.join(root, 'tsconfig.json');
	const project = createClassicTextTypeProject(ts, { tsconfig, root, typescript: request });
	try {
		const internals = classicProjectInternals(project);
		const program = internals.program(files);
		const checker = program.getTypeChecker();
		/** @type {DeprecatedUse[]} */
		const findings = [];
		for (const file of files) {
			const sourceFile = program.getSourceFile(file);
			if (sourceFile === undefined) continue;
			const sourceMap = file.endsWith('.tsrx') ? internals.sourceMap(file) : null;
			if (file.endsWith('.tsrx') && sourceMap === null) continue;
			const authored = file.endsWith('.tsrx') ? readFileSync(file, 'utf8') : sourceFile.text;
			const visit = (node) => {
				if (ts.isIdentifier(node) && isUse(ts, node)) {
					const tag = deprecation(ts, checker, node);
					if (tag !== undefined) {
						const generated = node.getStart(sourceFile);
						let offset = generated;
						if (sourceMap !== null) {
							const mapped = sourceMap.toSourceLocation(generated).next().value;
							if (mapped === undefined) return;
							offset = mapped[0];
						}
						findings.push(finding(file, authored, offset, node.text, tag));
					}
				}
				ts.forEachChild(node, visit);
			};
			visit(sourceFile);
		}
		return { status: 'ok', findings };
	} finally {
		project.dispose();
	}
}

/** An identifier that refers to something, not one that declares, imports, or exports it. */
function isUse(ts, node) {
	const parent = node.parent;
	if (
		ts.isImportSpecifier(parent) ||
		ts.isExportSpecifier(parent) ||
		ts.isImportClause(parent) ||
		ts.isNamespaceImport(parent) ||
		ts.isNamespaceExport(parent)
	) {
		return false;
	}
	if (ts.isPropertyAccessExpression(parent) || ts.isJsxAttribute(parent)) return true;
	return parent.name !== node;
}

/** The `@deprecated` tag text (possibly empty) when this use resolves to an Octane declaration marked so. */
function deprecation(ts, checker, node) {
	// An attribute's own symbol is synthesized; the prop is declared on the
	// component's props type, which is the attributes object's contextual type.
	let symbol = ts.isJsxAttribute(node.parent)
		? checker.getContextualType(node.parent.parent)?.getProperty(node.text)
		: checker.getSymbolAtLocation(node);
	if (symbol === undefined) return undefined;
	if (symbol.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
	let declarations = symbol.declarations ?? [];
	// A call picks one overload, and only that overload's tag applies.
	const call = ts.isPropertyAccessExpression(node.parent) ? node.parent.parent : node.parent;
	if (ts.isCallExpression(call) || ts.isNewExpression(call)) {
		const declaration = checker.getResolvedSignature(call)?.declaration;
		if (declaration !== undefined && declarations.includes(declaration))
			declarations = [declaration];
	}
	for (const declaration of declarations) {
		const tag = ts.getJSDocTags(declaration).find((entry) => entry.tagName.text === 'deprecated');
		if (tag === undefined) continue;
		if (!isOctanePackage(owningPackage(declaration.getSourceFile().fileName))) return undefined;
		return ts.getTextOfJSDocComment(tag.comment)?.trim() ?? '';
	}
	return undefined;
}

function finding(file, source, offset, name, text) {
	const before = source.slice(0, offset).split('\n');
	const replacement = text === '' ? null : text;
	return {
		code: DEPRECATED_API_CODE,
		severity: /** @type {const} */ ('warning'),
		file,
		line: before.length,
		column: before[before.length - 1].length,
		name,
		replacement,
		message:
			replacement === null
				? `\`${name}\` is deprecated and no replacement is named.`
				: `\`${name}\` is deprecated: ${replacement}`,
	};
}

/**
 * @typedef {object} DeprecatedUse
 * @property {'OCTANE_DEPRECATED_API'} code
 * @property {'warning'} severity
 * @property {string} file
 * @property {number} line 1-based.
 * @property {number} column 0-based.
 * @property {string} name
 * @property {string | null} replacement The tag's text, or null when it names none.
 * @property {string} message
 */
