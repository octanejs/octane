// What Strong modules reach in other packages that does not compile under
// Strong mode. `octane analyze --strong-dependencies` reports it, and
// `compiler.strongDependencies.require` turns each entry into a build error.
// Both read it from here so the report previews exactly what the build rejects.

import { readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { unwrapTsExpr } from './descriptor-lowering.js';
import { HOOK_NAMES } from './hook-names.js';

/**
 * Comments and template literals, whose text is not code, and quoted strings,
 * which can hold either opener. A template's `${}` is code, but nothing a
 * statement scanner reads lives there, and a nested template's backticks pair
 * up inside it.
 */
const TEXT =
	/\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:\\.|[^'\\\n])*'?|"(?:\\.|[^"\\\n])*"?|`(?:\\[\s\S]|[^`\\])*`?/g;

/**
 * `source` with comment and template literal text blanked, so a statement
 * scanner never reads code that is only text, such as a code sample in a
 * template string. Line breaks stay, and so do a template's backticks, so a
 * tagged template never reads as a bare name. Quoted strings stay: a specifier
 * is one, and one ends at its line, so it cannot hold a statement.
 *
 * @param {string} source
 */
function codeOnly(source) {
	return source.replace(TEXT, (text) =>
		text[0] === "'" || text[0] === '"'
			? text
			: text.replace(text[0] === '`' ? /[^\n`]/g : /[^\n]/g, ' '),
	);
}

/**
 * An `import … from` or `export … from` statement, capturing its keyword,
 * clause, and specifier. The clause may span lines but never reaches into the
 * next statement of either kind, so a semicolon-free module cannot borrow a
 * later statement's specifier.
 */
const STATIC_REQUEST =
	/^\s*(import|export)\s+((?:(?!\b(?:import|export)\b)[^;])*?)\s*\bfrom\s*['"]([^'"]+)['"]/gm;

/**
 * The module's imports and re-exports that bind something at runtime, each
 * with the names it binds as `[name in the target, name here]` pairs, where
 * `*` stands for the whole target (`* as ns`) or, on both sides, everything it
 * exports (`export *`). TypeScript erases a `type` clause and every
 * `type`-marked specifier, so a clause left with no binding leaves no request
 * behind.
 *
 * @param {string} source
 * @returns {{ request: string, reexport: boolean, bindings: [string, string][] }[]}
 */
export function runtimeRequests(source) {
	const requests = [];
	for (const [, keyword, authored, request] of codeOnly(source).matchAll(STATIC_REQUEST)) {
		const clause = authored.trim();
		const reexport = keyword === 'export';
		// A re-export clause opens with `*` or `{`; anything else is a
		// declaration that happens to spell `from '…'`.
		if (/^type\b/.test(clause) || (reexport && !/^[*{]/.test(clause))) continue;
		/** @type {[string, string][]} */
		const bindings = [];
		const named = /\{([\s\S]*)\}/.exec(clause);
		for (const specifier of named?.[1].split(',') ?? []) {
			const [name, local = name] = specifier.trim().split(/\s+as\s+/);
			if (name && !/^type\s/.test(name)) bindings.push([name.replace(/^['"]|['"]$/g, ''), local]);
		}
		const outside = clause.replace(/\{[\s\S]*\}/, '');
		const namespace = /\*(?:\s+as\s+([\w$]+))?/.exec(outside);
		if (namespace !== null) bindings.push(['*', namespace[1] ?? '*']);
		const defaultName = /^([\w$]+)\s*(?:,|$)/.exec(outside.trim());
		if (defaultName !== null) bindings.push(['default', defaultName[1]]);
		if (bindings.length > 0) requests.push({ request, reexport, bindings });
	}
	return requests;
}

/**
 * The installed package `name` as Node resolves it from `root`: the nearest
 * `node_modules/<name>` with a readable manifest.
 *
 * @param {string} root
 * @param {string} name
 * @returns {{ dir: string, manifest: any } | null}
 */
function readInstalled(root, name) {
	let dir = path.resolve(root);
	for (;;) {
		const candidate = path.join(dir, 'node_modules', name);
		try {
			return {
				dir: candidate,
				manifest: JSON.parse(readFileSync(path.join(candidate, 'package.json'), 'utf8')),
			};
		} catch {
			// Not installed here; keep walking up.
		}
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** The conditions a client build resolves a package's `exports` with. */
const CONDITIONS = new Set(['browser', 'import', 'module', 'default']);
const EXTENSIONS = ['.tsrx', '.tsx', '.ts', '.jsx', '.js', '.mts', '.mjs'];

/**
 * The target a package's `exports` gives `subpath` under client conditions. A
 * `*` in a key stands for the rest of the subpath, which replaces the `*` in
 * its target. As in Node, the pattern with the longest prefix wins.
 *
 * @param {any} exports
 * @param {string} subpath `.` or `./…`
 * @returns {string | null}
 */
function exportTarget(exports, subpath) {
	const entries =
		typeof exports === 'string' ||
		Array.isArray(exports) ||
		!Object.keys(exports).some((key) => key.startsWith('.'))
			? { '.': exports }
			: exports;
	if (Object.hasOwn(entries, subpath)) return conditionTarget(entries[subpath]) ?? null;
	let best = '';
	for (const key of Object.keys(entries)) {
		const star = key.indexOf('*');
		if (
			star !== -1 &&
			subpath.length >= key.length - 1 &&
			subpath.startsWith(key.slice(0, star)) &&
			subpath.endsWith(key.slice(star + 1)) &&
			(star > best.indexOf('*') || (star === best.indexOf('*') && key.length > best.length))
		) {
			best = key;
		}
	}
	if (best === '') return null;
	const star = best.indexOf('*');
	const matched = subpath.slice(star, subpath.length - (best.length - star - 1));
	return conditionTarget(entries[best])?.replaceAll('*', matched) ?? null;
}

/**
 * A target under client conditions. `null` is a target that excludes the
 * export; `undefined` means no condition matched, so the caller tries its next
 * one. An array lists fallbacks in order.
 *
 * @param {any} value
 * @returns {string | null | undefined}
 */
function conditionTarget(value) {
	if (typeof value === 'string' || value === null) return value;
	if (Array.isArray(value)) {
		for (const fallback of value) {
			const target = conditionTarget(fallback);
			if (typeof target === 'string') return target;
		}
		return null;
	}
	if (typeof value !== 'object') return null;
	for (const [condition, nested] of Object.entries(value)) {
		if (!CONDITIONS.has(condition)) continue;
		const target = conditionTarget(nested);
		if (target !== undefined) return target;
	}
	return undefined;
}

/**
 * The first existing file a bundler would load for `base`, as a real path,
 * trying the source extensions and an `index` module, and the `.ts` a
 * TypeScript source means by `./x.js`.
 *
 * @param {string} base
 * @returns {string | null}
 */
export function resolveFile(base) {
	const candidates = [
		base,
		...EXTENSIONS.map((extension) => base + extension),
		...EXTENSIONS.map((extension) => path.join(base, `index${extension}`)),
	];
	if (base.endsWith('.js')) candidates.push(`${base.slice(0, -3)}.ts`, `${base.slice(0, -3)}.tsx`);
	for (const candidate of candidates) {
		if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return realpathSync(candidate);
	}
	return null;
}

/**
 * The module a client build loads for `request` from `importer`, or `null`.
 * Real paths, as bundlers use, keep a linked package's own dependencies
 * resolvable. Aliases and virtual modules belong to the bundler, whose own
 * answers the import walks can take instead (see createExportWalk).
 *
 * @param {string} request
 * @param {string} importer
 * @returns {string | null}
 */
export function resolveRequest(request, importer) {
	if (request.startsWith('.')) return resolveFile(path.resolve(path.dirname(importer), request));
	const match = /^((?:@[^/]+\/)?[^/]+)(\/.*)?$/.exec(request);
	if (match === null) return null;
	const installed = readInstalled(path.dirname(importer), match[1]);
	if (installed === null) return null;
	const subpath = match[2] ?? '';
	const { exports, module, main } = installed.manifest;
	const target =
		exports == null ? subpath || module || main || 'index' : exportTarget(exports, `.${subpath}`);
	return target === null ? null : resolveFile(path.join(installed.dir, target));
}

/**
 * An export the module declares itself, capturing `default` and the binding a
 * bare `export default name` names, a declared name, a variable declaration's
 * destructuring pattern or the rest of its line, or a local `export { … }`
 * list, which a following `from` would make a re-export instead.
 */
const LOCAL_EXPORT =
	/^\s*export\s+(?:(default)\b(?:\s+([\w$]+)\s*;?\s*$)?|(?:declare\s+)?(?:async\s+)?(?:function\*?|(?:abstract\s+)?class|enum)\s+([\w$]+)|(?:declare\s+)?(?:const|let|var)\s+(\{[^}]*\}|\[[^\]]*\]|[^;\n]*)|\{([^}]*)\}(?!\s*from\b))/gm;

/** `name = binding` or `name = binding.member`, the whole of a declaration. */
const ALIAS = /^([\w$]+)\s*=\s*([\w$]+)(?:\.([\w$]+))?$/;

/**
 * How the module exports `names`: `provides` when it declares one itself, and
 * `renamed`, for each imported binding that an export of one of them only
 * renames (`export const X = binding`, `= ns.member`, `export { binding as X }`
 * or `export default binding`), the members read from it, `null` for the whole
 * binding. A renamed binding passes its import's names on, as a re-export
 * does. `null` names ask for the whole module, which always counts.
 *
 * @param {string} source
 * @param {Set<string> | null} names
 * @param {Set<string>} imported the bindings the module's imports declare
 */
function ownExports(source, names, imported) {
	let provides = names === null;
	/** @type {Map<string, Set<string> | null>} */
	const renamed = new Map();
	for (const [, isDefault, binding, declared, variables, list] of codeOnly(source).matchAll(
		LOCAL_EXPORT,
	)) {
		const alias = variables === undefined ? null : ALIAS.exec(variables.trim());
		/** @type {[string | undefined, string?, string?][]} exported name, binding, member */
		const exported =
			list !== undefined
				? list.split(',').map((specifier) => {
						const [local, name = local] = specifier.trim().split(/\s+as\s+/);
						return [name, local];
					})
				: alias !== null
					? [[alias[1], alias[2], alias[3]]]
					: variables !== undefined
						? // Every identifier in any other declaration counts, so a
							// destructured name or a second declarator does. Reading
							// initializers too can only keep a module in the report.
							(variables.match(/[A-Za-z_$][\w$]*/g) ?? []).map((name) => [name])
						: [[isDefault ? 'default' : declared, binding]];
		for (const [name, local, member] of exported) {
			if (name === undefined || (names !== null && !names.has(name))) continue;
			if (local === undefined || !imported.has(local)) provides = true;
			else if (member === undefined) renamed.set(local, null);
			else if (renamed.get(local) !== null) {
				renamed.set(local, (renamed.get(local) ?? new Set()).add(member));
			}
		}
	}
	return { provides, renamed };
}

/**
 * The names a statement's `bindings` take from its target when `wanted` are
 * taken from the module that declares it. `null` is every name.
 *
 * @param {[string, string][]} bindings
 * @param {Set<string> | null} wanted
 * @returns {Set<string> | null}
 */
function taken(bindings, wanted) {
	const names = new Set();
	for (const [name, local] of bindings) {
		// `export *` passes on whatever is wanted through it, except `default`.
		if (local === '*') {
			return wanted === null ? null : new Set([...wanted].filter((name) => name !== 'default'));
		}
		if (wanted !== null && !wanted.has(local)) continue;
		if (name === '*') return null;
		names.add(name);
	}
	return names;
}

/**
 * The names an import's `bindings` take from its target for the exports that
 * only rename them (see ownExports). `null` is every name.
 *
 * @param {[string, string][]} bindings
 * @param {Map<string, Set<string> | null>} renamed
 * @returns {Set<string> | null}
 */
function takenByRenames(bindings, renamed) {
	const names = new Set();
	for (const [name, local] of bindings) {
		if (!renamed.has(local)) continue;
		const members = renamed.get(local);
		// A namespace passes on the members its exports read, or all of itself.
		if (name !== '*') names.add(name);
		else if (members == null) return null;
		else for (const member of members) names.add(member);
	}
	return names;
}

/**
 * What Strong modules import from other packages that does not compile under
 * Strong mode, and the `octane/react` (ReactCompat) boundaries they reach.
 *
 * Each Strong module's own imports are followed one step, and from there only
 * the re-exports that pass on a name it imports, including an import that an
 * export only renames, because a re-export hands the importer the very module
 * it names while a dependency's own imports are its implementation. A module
 * counts when it declares one of the names taken from it, Octane compiles it,
 * it belongs to a package other than its Strong importer's, and it is not
 * Strong. The last three answers come from the project's compiler. A Strong
 * module in a dependency answers to the same rule as the roots, so its own
 * imports are followed too, through every Strong layer to the first module
 * that is not Strong.
 *
 * Pass the same `cache` to repeated walks, and drop an entry when its file
 * changes. `files` collects every module the walk read. With `trace`, each
 * entry also lists the root's own `requests` that lead to it. `source`, when
 * given, is the text of the only root, which a build may hold before disk does.
 *
 * @param {{
 *   roots: string[],
 *   status: (source: string, absolute: string) => { strong: boolean },
 *   modulePackage: (source: string, absolute: string) => { name: string | null, root: string | null, compiled: boolean },
 *   read: (absolute: string) => string,
 *   display: (absolute: string) => string,
 *   cache?: Map<string, any>,
 *   files?: Set<string>,
 *   trace?: boolean,
 *   source?: string,
 * }} input
 */
export function findStrongDependencies({
	roots,
	status,
	modulePackage,
	read,
	display,
	cache = new Map(),
	files,
	trace = false,
	source: rootSource,
}) {
	/**
	 * @param {string} absolute
	 * @param {string} [given] the text to use instead of reading, never cached
	 */
	const moduleAt = (absolute, given) => {
		files?.add(absolute);
		if (given === undefined && cache.has(absolute)) return cache.get(absolute);
		let source = given;
		if (source === undefined) {
			try {
				source = read(absolute);
			} catch {
				// Unreadable: its own build reports it, and it has nothing to follow.
				cache.set(absolute, null);
				return null;
			}
		}
		const owner = modulePackage(source, absolute);
		const root = owner.root ?? path.dirname(absolute);
		const module = {
			source,
			owner,
			name: owner.name ?? display(root),
			module: path.relative(root, absolute).split(path.sep).join('/'),
			requests: runtimeRequests(source),
			/** @type {boolean | null | undefined} */
			strong: undefined,
		};
		if (given === undefined) cache.set(absolute, module);
		return module;
	};

	/**
	 * Whether the module compiles under Strong mode, or `null` when it does not
	 * parse. Then it fails its own build, so, like the coverage measurement, the
	 * report leaves it out and follows nothing from it.
	 *
	 * @param {any} module
	 * @param {string} absolute
	 */
	const isStrong = (module, absolute) => {
		if (module.strong === undefined) {
			try {
				module.strong = status(module.source, absolute).strong;
			} catch {
				module.strong = null;
			}
		}
		return module.strong;
	};

	/** @type {Map<string, { name: string, modules: Set<string>, importers: Set<string>, requests: Set<string> }>} */
	const packages = new Map();
	/** @type {Map<string, { package: string, module: string, importers: Set<string>, requests: Set<string> }>} */
	const reactCompat = new Map();
	for (const authored of roots) {
		let root = authored;
		try {
			root = realpathSync(authored);
		} catch {
			// Not on disk yet: only `source` describes it.
		}
		const importer = display(authored);
		const given = rootSource === undefined ? undefined : moduleAt(root, rootSource);
		const home = (given ?? moduleAt(root))?.owner.root;
		const seen = new Set();
		/**
		 * @param {string} absolute
		 * @param {Set<string> | null} wanted the names taken from it; `null` is all
		 * @param {string} via the root's own request this path started from
		 */
		const visit = (absolute, wanted, via) => {
			const key = `${absolute}\0${wanted === null ? '*' : [...wanted].sort().join()}`;
			const from = absolute === root && given !== undefined ? given : moduleAt(absolute);
			if (seen.has(key) || from === null) return;
			seen.add(key);
			const { owner, source, requests } = from;
			const imported = new Set(
				requests.flatMap(({ reexport, bindings }) =>
					reexport ? [] : bindings.map(([, local]) => local),
				),
			);
			// A module that only passes names on is a step, not a dependency.
			const { provides, renamed } = ownExports(source, wanted, imported);
			const strong =
				provides && owner.compiled && owner.root !== home ? isStrong(from, absolute) : null;
			if (strong === false) {
				const group = packages.get(from.name) ?? {
					name: from.name,
					modules: new Set(),
					importers: new Set(),
					requests: new Set(),
				};
				group.modules.add(from.module);
				group.importers.add(importer);
				group.requests.add(via);
				packages.set(from.name, group);
			}
			for (const { request, reexport, bindings } of requests) {
				const next = absolute === root ? request : via;
				if (/^octane\/react(?:\/|$)/.test(request)) {
					if (!provides) continue;
					const boundary = reactCompat.get(absolute) ?? {
						package: from.name,
						module: from.module,
						importers: new Set(),
						requests: new Set(),
					};
					boundary.importers.add(importer);
					boundary.requests.add(next);
					reactCompat.set(absolute, boundary);
					continue;
				}
				if (/^octane(?:\/|$)/.test(request)) continue;
				const names = reexport
					? taken(bindings, wanted)
					: absolute === root || strong === true
						? taken(bindings, null)
						: takenByRenames(bindings, renamed);
				const target = names?.size === 0 ? null : resolveRequest(request, absolute);
				if (target !== null) visit(target, names, next);
			}
		};
		visit(root, null, '');
	}

	/** @param {Set<string>} requests */
	const traced = (requests) => (trace ? { requests: [...requests].sort() } : null);
	return {
		packages: [...packages.values()]
			.map(({ name, modules, importers, requests }) => ({
				name,
				modules: [...modules].sort(),
				importers: [...importers].sort(),
				...traced(requests),
			}))
			.sort((a, b) => a.name.localeCompare(b.name)),
		reactCompat: [...reactCompat.values()]
			.map(({ requests, ...boundary }) => ({
				...boundary,
				importers: [...boundary.importers].sort(),
				...traced(requests),
			}))
			.sort((a, b) => a.package.localeCompare(b.package) || a.module.localeCompare(b.module)),
	};
}

/** An export or import name, which may be a string literal. */
const nameOf = (node) => node.name ?? node.value;

/**
 * A function that provably does nothing: an empty body over plain parameters,
 * written inline or bound to a module `const`.
 *
 * @param {any} node
 * @param {Map<string, any>} consts
 */
function isNoop(node, consts, seen = new Set()) {
	const value = unwrapTsExpr(node);
	if (value?.type === 'Identifier') {
		if (seen.has(value.name)) return false;
		seen.add(value.name);
		return isNoop(consts.get(value.name), consts, seen);
	}
	return (
		(value?.type === 'ArrowFunctionExpression' || value?.type === 'FunctionExpression') &&
		value.body.type === 'BlockStatement' &&
		value.body.body.length === 0 &&
		value.params.every((param) => param.type === 'Identifier')
	);
}

/**
 * What each export of a parsed module passes on unchanged from an import, as
 * `[request, name]`, or `null` for an export it defines some other way. An
 * export passes an import on when it re-exports it, renames it, or binds it to
 * a module `const`: directly, as a namespace member, or as one branch of a
 * conditional whose other branch does nothing, like an SSR guard. `stars` are
 * the module's `export *` requests, which only names it does not export
 * itself reach.
 *
 * @param {any} ast
 */
function passedExports(ast) {
	/** @type {Map<string, [string, string]>} `*` names a namespace */
	const imports = new Map();
	/** @type {Map<string, any>} */
	const consts = new Map();
	for (const statement of ast.body) {
		const node = statement.type === 'ExportNamedDeclaration' ? statement.declaration : statement;
		if (node?.type === 'ImportDeclaration' && node.importKind !== 'type') {
			for (const specifier of node.specifiers) {
				if (specifier.importKind === 'type') continue;
				const name =
					specifier.type === 'ImportSpecifier'
						? nameOf(specifier.imported)
						: specifier.type === 'ImportNamespaceSpecifier'
							? '*'
							: 'default';
				imports.set(specifier.local.name, [node.source.value, name]);
			}
		} else if (node?.type === 'VariableDeclaration' && node.kind === 'const') {
			for (const { id, init } of node.declarations) {
				if (id.type === 'Identifier' && init) consts.set(id.name, init);
			}
		}
	}
	/** @returns {[string, string] | null} */
	const local = (name, seen) => {
		const imported = imports.get(name);
		if (imported !== undefined) return imported[1] === '*' ? null : imported;
		if (seen.has(name) || !consts.has(name)) return null;
		seen.add(name);
		return passed(consts.get(name), seen);
	};
	/** @returns {[string, string] | null} */
	const passed = (node, seen) => {
		const value = unwrapTsExpr(node);
		if (value?.type === 'Identifier') return local(value.name, seen);
		if (value?.type === 'MemberExpression' && value.object.type === 'Identifier') {
			const namespace = imports.get(value.object.name);
			const member = value.computed ? value.property.value : value.property.name;
			return namespace?.[1] === '*' && typeof member === 'string' ? [namespace[0], member] : null;
		}
		if (value?.type === 'ConditionalExpression') {
			// Either branch may be the export, so the other one must do nothing.
			const consequent = passed(value.consequent, new Set(seen));
			if (consequent !== null && isNoop(value.alternate, consts)) return consequent;
			const alternate = passed(value.alternate, new Set(seen));
			if (alternate !== null && isNoop(value.consequent, consts)) return alternate;
		}
		return null;
	};
	/** @type {Map<string, [string, string] | null>} */
	const exports = new Map();
	/** @type {string[]} */
	const stars = [];
	let opaque = false;
	for (const statement of ast.body) {
		if (statement.exportKind === 'type') continue;
		if (statement.type === 'ExportAllDeclaration') {
			if (statement.exported == null) stars.push(statement.source.value);
			else exports.set(nameOf(statement.exported), null);
		} else if (statement.type === 'ExportNamedDeclaration') {
			for (const specifier of statement.specifiers) {
				if (specifier.exportKind === 'type') continue;
				const name = nameOf(specifier.local);
				exports.set(
					nameOf(specifier.exported),
					statement.source ? [statement.source.value, name] : local(name, new Set()),
				);
			}
			const { declaration } = statement;
			if (declaration?.type === 'VariableDeclaration') {
				for (const { id, init } of declaration.declarations) {
					// A destructured export could shadow any name `export *` passes on.
					if (id.type !== 'Identifier') opaque = true;
					else
						exports.set(
							id.name,
							declaration.kind === 'const' && init ? passed(init, new Set()) : null,
						);
				}
			} else if (declaration?.id) {
				exports.set(declaration.id.name, null);
			}
		} else if (statement.type === 'ExportDefaultDeclaration') {
			exports.set('default', passed(statement.declaration, new Set()));
		}
	}
	return { exports, stars: opaque ? [] : stars };
}

/**
 * Reads modules and finds where the names they export are defined.
 *
 * Each cache entry is checked against its file's current text, because a
 * transform that fails registers no watch files, so an edit to a module it read
 * may never reach `invalidate`. `files` collects every module the walk read.
 * `resolve` answers what an import loads, by default as a client build does
 * without the bundler's aliases.
 *
 * @param {{
 *   read: (absolute: string) => string,
 *   parse: (source: string, absolute: string) => any,
 *   cache: Map<string, ExportModule>,
 *   files?: { add: (absolute: string) => void },
 *   resolve?: (request: string, importer: string) => string | null,
 * }} input
 */
function createExportWalk({ read, parse, cache, files, resolve = resolveRequest }) {
	/** @type {Map<string, ExportModule>} one read of each module per walk */
	const modules = new Map();
	/** @param {string} absolute */
	const moduleAt = (absolute) => {
		let entry = modules.get(absolute);
		if (entry !== undefined) return entry;
		files?.add(absolute);
		let text = null;
		try {
			text = read(absolute);
		} catch {
			// Unreadable: it proves nothing, and its own build reports it.
		}
		entry = cache.get(absolute);
		if (entry?.text !== text) {
			let summary = null;
			try {
				if (text !== null) summary = passedExports(parse(text, absolute));
			} catch {
				// Unparseable: likewise.
			}
			cache.set(absolute, (entry = { text, summary }));
		}
		modules.set(absolute, entry);
		return entry;
	};
	/**
	 * Where `name` read from `request` is defined: the module and the name it
	 * exports there, with a `null` module for a built-in hook of `octane`.
	 * `null` means the walk cannot tell which binding it is, and `undefined`
	 * that the module does not export it or cannot be read.
	 *
	 * @param {[string, string]} passed
	 * @param {string} importer
	 * @param {Set<string>} [seen]
	 * @returns {{ absolute: string | null, name: string } | null | undefined}
	 */
	const originOf = ([request, name], importer, seen = new Set()) => {
		if (request === 'octane') return HOOK_NAMES.has(name) ? { absolute: null, name } : undefined;
		const absolute = /^octane(?:\/|$)/.test(request) ? null : resolve(request, importer);
		const key = `${absolute}\0${name}`;
		if (absolute === null || seen.has(key)) return undefined;
		seen.add(key);
		const { summary } = moduleAt(absolute);
		const own = summary?.exports.get(name);
		if (own !== undefined)
			return own === null ? { absolute, name } : (originOf(own, absolute, seen) ?? null);
		// `export *` never passes on a default export.
		if (name === 'default') return undefined;
		// Two `export *`s that provide a name as different bindings make
		// importing it a link error, so only a star known to export it as
		// something else voids another's proof, never one the walk cannot read.
		let provided;
		for (const star of summary?.stars ?? []) {
			const origin = originOf([star, name], absolute, seen);
			if (origin === undefined) continue;
			if (
				provided !== undefined &&
				(provided?.absolute !== origin?.absolute || provided?.name !== origin?.name)
			)
				return null;
			provided = origin;
		}
		return provided;
	};
	return { moduleAt, originOf };
}

/** @param {string} file */
function realPath(file) {
	try {
		return realpathSync(file);
	} catch {
		// Not on disk yet: its requests still resolve from where it will be.
		return file;
	}
}

/**
 * The `use*` imports of a module that are Octane's built-in hooks under another
 * name, as `{ source, imported, hook }`. Strong diagnostics check a call
 * through one as a call to `hook`.
 *
 * The walk follows each such import into the module it names, and from there
 * only exports that pass the name on unchanged (see passedExports), across any
 * number of modules and packages, until it reaches `octane` itself. An export
 * with a body of its own ends the walk, so a custom hook stays trusted. An
 * import it cannot resolve is only unchecked.
 *
 * Pass the same `cache` to repeated walks (see createExportWalk).
 *
 * @param {{
 *   root: string,
 *   source: string,
 *   read: (absolute: string) => string,
 *   parse: (source: string, absolute: string) => any,
 *   cache?: Map<string, ExportModule>,
 *   files?: { add: (absolute: string) => void },
 *   resolve?: (request: string, importer: string) => string | null,
 * }} input
 * @returns {{ source: string, imported: string, hook: string }[]}
 */
export function findBuiltinHookImports({
	root,
	source,
	read,
	parse,
	cache = new Map(),
	files,
	resolve,
}) {
	const { originOf } = createExportWalk({ read, parse, cache, files, resolve });
	const importer = realPath(root);
	const found = [];
	for (const { request, reexport, bindings } of runtimeRequests(source)) {
		if (reexport) continue;
		for (const [imported] of bindings) {
			if (!/^use[A-Z]/.test(imported) || /^octane(?:\/|$)/.test(request)) continue;
			const origin = originOf([request, imported], importer);
			if (origin?.absolute === null) found.push({ source: request, imported, hook: origin.name });
		}
	}
	return found;
}

/**
 * Answers what calling an import during render reaches and returns, for Strong diagnostics
 * (see `checkExportedCall` in strong-mode.js, which `analyze` returns). Only a
 * call that render makes is ever followed, so a module nobody calls is not
 * analyzed. An import the walk cannot resolve, `follows` rejects, or the
 * analyzer cannot read is trusted, as every import is without this.
 *
 * Pass the same `cache` to repeated walks (see createExportWalk).
 *
 * @param {{
 *   root: string,
 *   read: (absolute: string) => string,
 *   parse: (source: string, absolute: string) => any,
 *   analyze: (source: string, absolute: string, importedCall: ImportedCall) => ExportedCall,
 *   follows: (absolute: string) => boolean,
 *   cache?: Map<string, ExportModule>,
 *   files?: { add: (absolute: string) => void },
 *   resolve?: (request: string, importer: string) => string | null,
 * }} input
 * @returns {ImportedCall}
 */
export function createImportedCallCheck({
	root,
	read,
	parse,
	analyze,
	follows,
	cache = new Map(),
	files,
	resolve,
}) {
	const { moduleAt, originOf } = createExportWalk({ read, parse, cache, files, resolve });
	/** @type {Map<string, ReturnType<ImportedCall>>} */
	const results = new Map();
	let depth = 0;
	let cyclic = false;
	/** Modules answering a call now, which answer a call back into them short. */
	const active = new Set();
	/** @returns {ReturnType<ImportedCall>} */
	const check = (request, imported, args, context, importer) => {
		const origin = originOf([request, imported], importer);
		if (origin == null || origin.absolute === null || !follows(origin.absolute)) return NOTHING;
		const { absolute, name } = origin;
		// A function the call passes answers in the importer, so it runs every time.
		// The literal a state starts as has no key.
		const key = args?.some((argument) => argument?.run || argument?.setter || argument?.shape)
			? null
			: `${absolute}\0${name}\0${args === null ? '...' : args.map(argumentKey).join()}\0${JSON.stringify(context)}`;
		const known = key === null ? undefined : results.get(key);
		if (known === IN_PROGRESS) cyclic = true;
		if (known !== undefined) return known;
		// A call back into one being checked adds nothing to it.
		if (key !== null) results.set(key, IN_PROGRESS);
		const module = moduleAt(absolute);
		const reentered = active.has(absolute);
		if (reentered) cyclic = true;
		else active.add(absolute);
		depth++;
		let result = NOTHING;
		try {
			// Its own render roots are its own build's to check, so nothing they
			// call is followed while the analyzer first reads it.
			module.follow ??= () => NOTHING;
			module.call ??= analyze(module.text, absolute, (...call) => module.follow(...call));
			// It stays, because the importer may still run what the call returned.
			module.follow = (request, imported, args, context) =>
				check(request, imported, args, context, absolute);
			result = module.call(name, args, context);
		} catch {
			// The module's own build reports what the analyzer cannot read.
		} finally {
			depth--;
			if (!reentered) active.delete(absolute);
		}
		// Inside a cycle a result can lack what only its caller reaches or returns.
		// The outermost call saw everything, so only its result outlives a cycle.
		if (depth === 0 && cyclic) {
			results.clear();
			cyclic = false;
		}
		if (key !== null) results.set(key, result);
		return result;
	};
	const importer = realPath(root);
	return (request, imported, args, context = null) =>
		check(request, imported, args, context, importer);
}

/** What a trusted import answers. */
const NOTHING = { found: [], returned: null };
const IN_PROGRESS = { ...NOTHING };

/** @param {import('./strong-mode.js').ExportedArgument} argument */
const argumentKey = (argument) =>
	argument === null
		? ''
		: argument.kind !== undefined
			? `${argument.kind}${argument.array}`
			: `${argument.value}:${typeof argument.primitive}:${JSON.stringify(String(argument.primitive))}`;

/**
 * A module the export walk has read, and, once render calls one of its
 * exports, the analyzer's answer for them and where its own imports lead.
 *
 * @typedef {{
 *   text: string | null,
 *   summary: ReturnType<typeof passedExports> | null,
 *   call?: ExportedCall,
 *   follow?: ImportedCall,
 * }} ExportModule
 * @typedef {import('./strong-mode.js').ExportedCall} ExportedCall
 * @typedef {import('./strong-mode.js').ImportedCall} ImportedCall
 */
