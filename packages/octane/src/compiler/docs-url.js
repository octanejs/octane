// Where each diagnostic is documented. Kept import-free so the
// `octane/compiler/diagnostics` subpath can use it without loading the compiler.

/** The website page whose per-code anchors document every Strong diagnostic. */
export const STRONG_DOCS_URL = 'https://octanejs.dev/docs/strong-mode';

/** The website page whose per-code anchors document every other compiler diagnostic. */
export const COMPILER_DOCS_URL = 'https://octanejs.dev/docs/compiler-diagnostics';

/** The heading id a code's docs entry carries, e.g. `octane-strong-index-key`. */
export const docsAnchor = (code) => code.toLowerCase().replaceAll('_', '-');

/**
 * @param {string} code e.g. `OCTANE_STRONG_RENDER_REF_READ`
 * @returns {string}
 */
export function strongDocsUrl(code) {
	return `${STRONG_DOCS_URL}#${docsAnchor(code)}`;
}

/**
 * @param {string} code e.g. `OCTANE_HYDRATE_DIRECT_HOOK`
 * @returns {string}
 */
export function compilerDocsUrl(code) {
	return `${COMPILER_DOCS_URL}#${docsAnchor(code)}`;
}
