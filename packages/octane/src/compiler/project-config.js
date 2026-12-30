// What Octane reads of a project's configuration without a bundler to ask: the
// settings an editor needs from `octane.config.ts`, and `paths` from a tsconfig.
// Both are parsed, never run, so opening a file executes none of the project.

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { unwrapTsExpr } from './descriptor-lowering.js';
import { parseTypeScriptModule } from './parser.browser.js';

/** The value of a file's default export (see `staticValue`), or `undefined`. */
function defaultExport(file, prefix = '') {
	try {
		const text = readFileSync(file, 'utf8');
		const { body } = parseTypeScriptModule(prefix + text, 'config.ts');
		const constants = new Map();
		for (const { type, kind, declarations } of body) {
			if (type !== 'VariableDeclaration' || kind !== 'const') continue;
			for (const { id, init } of declarations) constants.set(id.name, init);
		}
		const exported = body.find(({ type }) => type === 'ExportDefaultDeclaration');
		return staticValue(exported?.declaration, constants);
	} catch {
		// Missing, being edited, or a constant that names itself.
		return undefined;
	}
}

/**
 * The value `expression` has whatever the code around it does, with `undefined`
 * for each part that depends on more than literals and constants. A spread may
 * replace any property before it.
 */
function staticValue(expression, constants) {
	const node = unwrapTsExpr(expression);
	switch (node?.type) {
		case 'Literal':
			return node.value;
		case 'Identifier':
			return staticValue(constants.get(node.name), constants);
		case 'ArrayExpression':
			return node.elements.map((element) => staticValue(element, constants));
		case 'CallExpression':
			return node.callee.name === 'defineConfig'
				? staticValue(node.arguments[0], constants)
				: undefined;
		case 'ObjectExpression': {
			let value = {};
			for (const { type, key, computed, value: property } of node.properties) {
				if (type === 'SpreadElement' || computed) value = {};
				else value[key.name ?? key.value] = staticValue(property, constants);
			}
			return value;
		}
	}
}

/** The `compiler` settings `octane.config.ts` spells out. */
export function readCompilerSettings(file) {
	return defaultExport(file)?.compiler ?? {};
}

/** The config that `extends: name` in `file` names, or `undefined`. */
function extendedConfig(file, name) {
	const { resolve } = createRequire(file);
	const find = (name) => {
		for (const request of [name, `${name}.json`]) {
			try {
				const found = resolve(request);
				// Node also finds modules, which TypeScript does not look for here.
				if (found.endsWith('.json')) return found;
			} catch {
				// TypeScript reports a config it cannot find.
			}
		}
	};
	const manifest = find(`${name}/package.json`);
	const { exports, tsconfig } = (manifest && defaultExport(manifest, 'export default ')) ?? {};
	return (
		// Without `exports`, Node resolves a package to its `main`, which is no config.
		find(manifest && !exports ? `${name}.json` : name) ??
		(tsconfig && find(`${name}/${tsconfig}`)) ??
		find(`${name}/tsconfig.json`)
	);
}

/** A tsconfig's `paths` and what their targets are relative to, `extends` included. */
function readPaths(file, children = []) {
	const found = {};
	if (children.includes(file)) return found;
	const config = defaultExport(file, 'export default ');
	for (const name of [config?.extends ?? []].flat()) {
		const parent = extendedConfig(file, name);
		if (parent) Object.assign(found, readPaths(parent, [...children, file]));
	}
	const { paths, baseUrl } = config?.compilerOptions ?? {};
	if (paths) Object.assign(found, { paths, directory: path.dirname(file) });
	if (baseUrl) found.baseUrl = path.resolve(path.dirname(file), baseUrl);
	return found;
}

/**
 * What a non-relative import names under the tsconfig's `paths`, by the first
 * target of its best match, as TypeScript picks it: an exact key, or else the
 * pattern with the longest prefix. `null` when nothing matches, or when the
 * best match lists no target.
 *
 * @param {string} file
 * @returns {(request: string) => string | null}
 */
export function tsconfigPaths(file) {
	const { paths = {}, directory, baseUrl = directory } = readPaths(file);
	const patterns = Object.entries(paths)
		.map(([key, targets]) => ({ parts: key.split('*'), target: targets?.[0] }))
		.sort((a, b) => a.parts.length - b.parts.length || b.parts[0].length - a.parts[0].length);
	return (request) => {
		for (const { parts, target } of patterns) {
			const [prefix, suffix] = parts;
			const matches =
				suffix === undefined
					? request === prefix
					: request.length >= prefix.length + suffix.length &&
						request.startsWith(prefix) &&
						request.endsWith(suffix);
			if (!matches) continue;
			if (typeof target !== 'string') return null;
			const matched = request.slice(prefix.length, request.length - (suffix?.length ?? 0));
			return path.resolve(
				baseUrl,
				target.replace('*', () => matched),
			);
		}
		return null;
	};
}
