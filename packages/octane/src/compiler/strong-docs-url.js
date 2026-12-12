// Where each Strong diagnostic is documented. Kept import-free so the
// `octane/compiler/diagnostics` subpath can use it without loading the compiler.

/** The website page whose per-code anchors document every Strong diagnostic. */
export const STRONG_DOCS_URL = 'https://octanejs.dev/docs/strong-mode';

/**
 * @param {string} code e.g. `OCTANE_STRONG_RENDER_REF_READ`
 * @returns {string}
 */
export function strongDocsUrl(code) {
	return `${STRONG_DOCS_URL}#${code.toLowerCase().replaceAll('_', '-')}`;
}
