import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { DATA } from '../../data/index.js';
import { readInstalled } from '../../kernel/project.js';
import { loadCompiler } from '../../analysis/engine.js';

/**
 * @typedef {Object} RuleEntry
 * @property {'error' | 'warning' | 'hint'} severity
 * @property {string} category one of the five score categories
 * @property {'advisory' | 'opt-in-only'} [doctor] a Strong code's class
 * @property {string} replacement
 * @property {string} url
 */

/**
 * @typedef {Object} Rules
 * @property {'package' | 'legacy' | 'none'} source what the installed octane provides
 * @property {string | null} version the octane version the rules came from
 * @property {import('../../analysis/engine.js').Compiler | null} compiler
 * @property {Map<string, RuleEntry>} entries every code the rules know
 * @property {Set<string>} strongCodes the codes of the Strong catalog
 */

export const GENERIC_DOCS_URL = 'https://octanejs.dev/docs/compiler-diagnostics';

/**
 * The `octane` version of the install that provides `entry`, read from the
 * nearest `package.json` above it.
 *
 * @param {string} entry
 * @returns {string | null}
 */
function versionNear(entry) {
	for (let dir = path.dirname(entry); ; dir = path.dirname(dir)) {
		const manifest = path.join(dir, 'package.json');
		if (existsSync(manifest)) {
			const { name, version } = JSON.parse(readFileSync(manifest, 'utf8'));
			if (name === 'octane') return version ?? null;
		}
		if (path.dirname(dir) === dir) return null;
	}
}

/**
 * Decide which rules apply to this project: the installed octane's own
 * catalogs (`package`), the CLI's snapshot for an octane that has a compiler
 * but no catalog (`legacy`), or none.
 *
 * @param {string} root
 * @returns {Promise<Rules>}
 */
export async function loadRules(root) {
	/** @type {Map<string, RuleEntry>} */
	const entries = new Map();
	const strongCodes = new Set();
	const addSnapshot = () => {
		for (const [code, entry] of Object.entries(DATA.compilerDiagnostics ?? {})) {
			entries.set(code, /** @type {RuleEntry} */ (entry));
		}
		for (const [code, entry] of Object.entries(DATA.strongDiagnostics?.diagnostics ?? {})) {
			entries.set(code, /** @type {RuleEntry} */ (entry));
			strongCodes.add(code);
		}
	};

	/** @type {import('../../analysis/engine.js').Compiler} */
	let compiler;
	try {
		compiler = await loadCompiler(root);
	} catch {
		return {
			source: 'none',
			version: readInstalled(root, 'octane')?.version ?? null,
			compiler: null,
			entries,
			strongCodes,
		};
	}

	const require = createRequire(path.join(root, 'noop.js'));
	const version = versionNear(require.resolve('octane/compiler'));
	/** @type {any} */
	let catalog;
	try {
		catalog = await import(pathToFileURL(require.resolve('octane/compiler/diagnostics')).href);
	} catch {
		addSnapshot();
		return { source: 'legacy', version, compiler, entries, strongCodes };
	}
	for (const entry of catalog.compilerDiagnostics) entries.set(entry.code, entry);
	for (const entry of catalog.strongDiagnostics) {
		entries.set(entry.code, entry);
		strongCodes.add(entry.code);
	}
	return { source: 'package', version, compiler, entries, strongCodes };
}
