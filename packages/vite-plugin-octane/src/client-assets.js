// @ts-check
import { HYDRATE_QUERY_PARAM } from 'octane/compiler/bundler';

/**
 * @typedef {{
 *   file: string,
 *   src?: string,
 *   css?: string[],
 *   imports?: string[],
 *   dynamicImports?: string[],
 * }} ViteManifestEntry
 */

/** @param {string | undefined} id */
function isDeferredHydrationId(id) {
	if (!id) return false;
	const queryStart = id.indexOf('?');
	if (queryStart === -1) return false;
	const hashStart = id.indexOf('#', queryStart);
	const query = id.slice(queryStart + 1, hashStart === -1 ? undefined : hashStart);
	return new URLSearchParams(query).has(HYDRATE_QUERY_PARAM);
}

/** @typedef {Map<string, { first: number, last: number }>} CssPlaces */

/**
 * Where a page's imports reach the CSS modules of each emitted file, in the order in which the
 * dev server loads them: first the page's, then those of its `<Hydrate>` blocks.
 *
 * @param {string} pageId
 * @param {Map<string, { static?: readonly string[], dynamic?: readonly string[] }>} modules
 * @param {Map<string, Iterable<string>>} cssFiles The emitted files of each CSS module
 */
export function findCssPlaces(pageId, modules, cssFiles) {
	/** @type {CssPlaces} */
	const places = new Map();
	const seen = new Set();
	/** @param {string} id @param {string[]} blocks */
	const visit = (id, blocks) => {
		if (seen.has(id)) return;
		seen.add(id);
		const module = modules.get(id);
		for (const imported of module?.static ?? []) visit(imported, blocks);
		blocks.push(...(module?.dynamic ?? []).filter(isDeferredHydrationId));
		for (const file of cssFiles.get(id) ?? [])
			places.set(file, { first: places.get(file)?.first ?? seen.size, last: seen.size });
	};
	/** @param {string} root */
	const visitRoot = (root) => {
		/** @type {string[]} */
		const blocks = [];
		visit(root, blocks);
		for (const block of blocks) visitRoot(block);
	};
	visitRoot(pageId);
	return places;
}

/**
 * Vite puts the rules of several modules into one file, so sometimes no order is right for all
 * of them. A file only moves in front of another if all of its rules belong there.
 *
 * @param {Iterable<string>} css
 * @param {CssPlaces} [places]
 */
function orderCss(css, places) {
	const rest = [...css];
	/** @type {string[]} */
	const ordered = [];
	while (rest.length > 0) {
		// The first file with no other one left that belongs in front of it. A file without a place,
		// such as the CSS of lazy content, overtakes none.
		const limit = Math.min(...rest.map((file) => places?.get(file)?.last ?? Infinity));
		const next = rest.findIndex(
			(file, index) => (places?.get(file)?.first ?? (index && Infinity)) <= limit,
		);
		ordered.push(...rest.splice(next, 1));
	}
	return ordered;
}

/**
 * Build the route asset map consumed by the production server.
 *
 * A normal dynamic import stays lazy in both channels. Compiler-generated
 * `?octane-hydrate=` imports are different: their JavaScript remains deferred,
 * but their CSS must be present while the server-rendered boundary is inert.
 * Once inside one of those branches, collect CSS through the whole async
 * descendant graph so nested Hydrate/lazy components cannot flash unstyled.
 *
 * @param {Record<string, ViteManifestEntry>} manifest
 * @param {string[]} moduleIds
 * @param {Record<string, string>} [entryFiles]
 * @param {Record<string, CssPlaces>} [cssPlaces]
 * @returns {Record<string, { js: string, css: string[] }>}
 */
export function createClientAssetMap(manifest, moduleIds, entryFiles = {}, cssPlaces = {}) {
	const manifestKeysByFile = new Map(
		Object.entries(manifest).map(([key, entry]) => [entry.file, key]),
	);
	// Route entries usually converge on the same shared chunks. Cache only small,
	// complete transitive CSS results for this immutable manifest build so a large
	// shared JavaScript graph is walked once without retaining quadratic CSS lists.
	const MAX_CACHED_CSS_FILES = 64;
	/** @type {Map<string, string[]>} */
	const cssCache = new Map();
	let traversalVersion = 0;
	let traversalDepth = 0;

	/**
	 * @param {string} key
	 * @param {boolean} deferredHydrationBranch
	 * @param {Set<string>} visited
	 * @returns {string[]}
	 */
	function collectCss(key, deferredHydrationBranch, visited) {
		const visitKey = `${deferredHydrationBranch ? 'deferred' : 'eager'}:${key}`;
		if (visited.has(visitKey)) {
			// This result is complete for the current route because the earlier path
			// already supplied the subtree. It is not safe to reuse as a standalone
			// result for another route; the version change prevents its active callers
			// from caching their now-context-dependent results.
			traversalVersion++;
			return [];
		}
		visited.add(visitKey);
		const cached = cssCache.get(visitKey);
		if (cached !== undefined) return cached;
		const entry = manifest[key];
		if (!entry) return [];

		const version = traversalVersion;
		traversalDepth++;
		const css = [...(entry.css || [])];
		for (const imported of entry.imports || []) {
			css.push(...collectCss(imported, deferredHydrationBranch, visited));
		}
		for (const imported of entry.dynamicImports || []) {
			const importedEntry = manifest[imported];
			const entersDeferredHydration =
				deferredHydrationBranch ||
				isDeferredHydrationId(imported) ||
				isDeferredHydrationId(importedEntry?.src);
			if (entersDeferredHydration) {
				css.push(...collectCss(imported, true, visited));
			}
		}
		traversalDepth--;
		// Top-level route entries are consumed once; caching them only grows the map.
		if (traversalDepth > 0 && traversalVersion === version && css.length <= MAX_CACHED_CSS_FILES) {
			cssCache.set(visitKey, css);
		}
		return css;
	}

	/** @type {Record<string, { js: string, css: string[] }>} */
	const assets = {};
	for (const moduleId of moduleIds) {
		// Vite manifest keys are root-relative without the leading slash.
		const sourceKey = moduleId.startsWith('/') ? moduleId.slice(1) : moduleId;
		// A route module that is also statically imported can become a shared
		// non-facade chunk. Vite keys that manifest entry by generated chunk name,
		// so use the Rollup-observed output file to recover the graph root.
		const manifestKey = manifest[sourceKey]
			? sourceKey
			: manifestKeysByFile.get(entryFiles[moduleId]);
		if (!manifestKey) continue;
		const entry = manifest[manifestKey];
		const visited = new Set();
		traversalVersion = 0;
		const css = new Set(collectCss(manifestKey, false, visited));
		assets[moduleId] = { js: entry.file, css: orderCss(css, cssPlaces[moduleId]) };
	}
	return assets;
}
