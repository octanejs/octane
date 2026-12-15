// Types for `x.tsrx?server`, `x.tsrx?octane-worker` and
// `x.tsrx?octane-shared-worker` imports. TypeScript resolves a specifier only
// to a file, and no file is named for a query, so the import falls through to
// an ambient module whose pattern ends in the imported file's name. Each module
// is typed by the `_$_server_$_`, `_$_worker_$_` or `_$_sharedWorker_$_` type
// that file's editor view exports (`compiler/volar.js`), the block's functions
// as a browser caller sees them.
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { scanSourceFiles } from './data-contracts.js';

const QUERY_IMPORT =
	/\b(?:from|import)\s*\(?\s*(['"])([^'"\r\n]+?\.(?:tsrx|tsx)\?(?:server|octane-(?:shared-)?worker))\1/g;
const SOURCE_FILE = /\.(?:tsrx|[cm]?[jt]sx?)$/;
// Each query, the block that answers it, and the declaration that types it.
const KINDS = [
	{
		kind: 'server',
		query: '?server',
		owns: /\bmodule\s+server\s*\{/,
		output: 'serverImports.gen.d.ts',
	},
	{
		kind: 'worker',
		query: '?octane-worker',
		owns: /\bmodule\s+worker\s*\{/,
		output: 'workerImports.gen.d.ts',
	},
	{
		kind: 'sharedWorker',
		query: '?octane-shared-worker',
		owns: /\bmodule\s+sharedWorker\s*\{/,
		output: 'sharedWorkerImports.gen.d.ts',
	},
];

/** @param {string} value */
const quote = (value) => `'${value.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

/** @param {string} file */
function read(file) {
	try {
		return readFileSync(file, 'utf8');
	} catch {
		return null;
	}
}

/**
 * The declarations typing each `?server`, `?octane-worker` and
 * `?octane-shared-worker` import under `<root>/src`, one file per query. A
 * pattern matches the specifier as written, not the file it names, so two
 * files with one file name imported with one query cannot both be typed:
 * neither is declared, and `write()` reports the pair.
 *
 * @param {string} root
 */
export function createServerImportTypes(root) {
	const projectRoot = resolve(root);
	const directory = join(projectRoot, 'src');
	/** @type {Map<string, string[]> | null} importer → its query specifiers */
	let imports = null;
	/** @type {Set<string>} Files the declarations depend on: every resolved query target. */
	let targets = new Set();
	let dirty = true;
	/** @type {string[]} */
	let collisions = [];

	/**
	 * Re-read an importer. Returns whether its query specifiers changed.
	 *
	 * @param {Map<string, string[]>} map
	 * @param {string} file
	 */
	const record = (map, file) => {
		const source = read(file);
		const specifiers =
			source === null ||
			!(
				source.includes('?server') ||
				source.includes('?octane-worker') ||
				source.includes('?octane-shared-worker')
			)
				? []
				: [...source.matchAll(QUERY_IMPORT)].map((match) => match[2]);
		const previous = map.get(file) ?? [];
		if (specifiers.length > 0) map.set(file, specifiers);
		else map.delete(file);
		return specifiers.join('\n') !== previous.join('\n');
	};

	return {
		/**
		 * Note a changed, added, or deleted file. Returns whether `write()` has
		 * work to do.
		 *
		 * @param {string} file
		 */
		invalidate(file) {
			if (imports !== null) {
				const resolved = resolve(file);
				const importer =
					resolved.startsWith(directory + sep) &&
					SOURCE_FILE.test(resolved) &&
					!resolved.endsWith('.d.ts');
				if ((importer && record(imports, resolved)) || targets.has(resolved)) dirty = true;
			}
			return dirty;
		},
		/**
		 * Bring the declarations up to date, writing one only when its text
		 * changed and creating it only once a file imports with its query.
		 * Returns one message per file name that two imported files share.
		 *
		 * @returns {string[]}
		 */
		write() {
			if (!dirty) return collisions;
			dirty = false;
			if (imports === null) {
				imports = new Map();
				for (const file of scanSourceFiles(directory)) record(imports, file);
			}
			targets = new Set();
			collisions = [];
			for (const { kind, query, owns, output } of KINDS) {
				/** @type {Map<string, Set<string>>} pattern → the files it would name */
				const owners = new Map();
				/** @type {[name: string, target: string][]} */
				const modules = [];
				for (const [importer, specifiers] of imports) {
					for (const specifier of specifiers) {
						if (!specifier.endsWith(query)) continue;
						const path = specifier.slice(0, -query.length);
						// A bare specifier is an alias TypeScript resolves itself, through
						// `paths`, so it can be declared by its exact name.
						if (path[0] !== '.' && path[0] !== '/') {
							modules.push([specifier, path]);
							continue;
						}
						// A root-absolute specifier is Vite's, relative to the project root.
						const file =
							path[0] === '.' ? resolve(dirname(importer), path) : join(projectRoot, path);
						targets.add(file);
						// Without a block the build reports the import; the type has nothing to name.
						if (!owns.test(read(file) ?? '')) continue;
						const pattern = `*/${basename(file)}${query}`;
						const files = owners.get(pattern) ?? new Set();
						owners.set(pattern, files.add(file));
					}
				}
				for (const [pattern, files] of owners) {
					const [file, ...others] = files;
					if (others.length === 0) {
						const target = relative(directory, file).split(sep).join('/');
						modules.push([pattern, target.startsWith('../') ? target : './' + target]);
						continue;
					}
					const names = [...files].map((owner) =>
						relative(projectRoot, owner).split(sep).join('/'),
					);
					collisions.push(
						`${names.sort().join(' and ')} are each imported with \`${query}\`, but TypeScript can type only one \`${query}\` import per file name, so neither is typed. Rename one of them.`,
					);
				}
				const declaration = join(directory, output);
				const current = read(declaration);
				if (modules.length === 0 && current === null) continue;
				const declarations = [...new Map(modules)]
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.map(
						([name, target]) =>
							`\ndeclare module ${quote(name)} {\n\tconst ${kind}: import(${quote(target)})._$_${kind}_$_;\n\texport = ${kind};\n}\n`,
					);
				const code = `// Generated by Octane from the \`${query}\` imports under this directory. Do not edit.\n${declarations.join('')}`;
				if (code !== current) writeFileSync(declaration, code);
			}
			return collisions;
		},
	};
}
