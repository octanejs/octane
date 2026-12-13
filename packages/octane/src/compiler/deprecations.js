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
 * @param {{ root: string, files: readonly string[], typescript?: string,
 *   base?: ReadonlyMap<string, string> }} input
 *   `root` is the absolute project root, `files` the absolute files to report on.
 *   `typescript` names the TypeScript to use, as for `createTextTypeProject`.
 *   `base` maps absolute files to earlier contents, such as a merge base's: each
 *   is scanned again with that content in place of the file on disk, and its
 *   uses return as `base`.
 * @returns {{ status: 'ok' | 'typescript-missing' | 'typescript-unsupported',
 *   findings: DeprecatedUse[], base?: DeprecatedUse[] }}
 */
export function findDeprecatedUses({ root, files, typescript: request, base }) {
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
		const findings = scan(ts, internals, files, (file) => readFileSync(file, 'utf8'));
		if (base === undefined) return { status: 'ok', findings };
		// The same project keeps every file the base leaves alone parsed.
		for (const [file, source] of base) internals.override(file, source);
		const before = scan(ts, internals, [...base.keys()], (file) => base.get(file) ?? '');
		return { status: 'ok', findings, base: before };
	} finally {
		project.dispose();
	}
}

/**
 * @param {(file: string) => string} authoredText The authored text of a .tsrx file.
 * @returns {DeprecatedUse[]}
 */
function scan(ts, internals, files, authoredText) {
	const program = internals.program(files);
	const checker = program.getTypeChecker();
	/** @type {DeprecatedUse[]} */
	const findings = [];
	for (const file of files) {
		const sourceFile = program.getSourceFile(file);
		if (sourceFile === undefined) continue;
		const tsrx = file.endsWith('.tsrx');
		const sourceMap = tsrx ? internals.sourceMap(file) : null;
		if (tsrx && sourceMap === null) continue;
		const authored = tsrx ? authoredText(file) : sourceFile.text;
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
	return findings;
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
	// A destructured property without a rename reads the property it names.
	if (ts.isBindingElement(parent) && parent.name === node) {
		return parent.propertyName === undefined && ts.isObjectBindingPattern(parent.parent);
	}
	if (
		ts.isPropertyAccessExpression(parent) ||
		ts.isJsxAttribute(parent) ||
		ts.isPropertyAssignment(parent) ||
		ts.isShorthandPropertyAssignment(parent)
	) {
		return true;
	}
	return parent.name !== node;
}

/** The symbols a use can refer to: a shorthand property names both a value and a property. */
function referencedSymbols(ts, checker, node) {
	const parent = node.parent;
	const key =
		ts.isJsxAttribute(parent) ||
		((ts.isPropertyAssignment(parent) || ts.isShorthandPropertyAssignment(parent)) &&
			parent.name === node);
	if (key) {
		// An attribute's or object literal key's own symbol is synthesized; the
		// property is declared on the contextual type of the attributes or object.
		const property = checker.getContextualType(parent.parent)?.getProperty(node.text);
		return ts.isShorthandPropertyAssignment(parent)
			? [checker.getShorthandAssignmentValueSymbol(parent), property]
			: [property];
	}
	if (ts.isBindingElement(parent) && parent.name === node) {
		return [checker.getTypeAtLocation(parent.parent).getProperty(node.text)];
	}
	return [checker.getSymbolAtLocation(node)];
}

/** The `@deprecated` tag text (possibly empty) when this use resolves to an Octane declaration marked so. */
function deprecation(ts, checker, node) {
	for (const symbol of referencedSymbols(ts, checker, node)) {
		if (symbol === undefined) continue;
		const tag = deprecationOf(ts, checker, node, symbol);
		if (tag !== undefined) return tag;
	}
	return undefined;
}

function deprecationOf(ts, checker, node, symbol) {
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
