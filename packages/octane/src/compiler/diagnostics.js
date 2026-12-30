// The `octane/compiler/diagnostics` subpath: rule metadata for tools such as
// `octane doctor`. It imports only the two catalogs and the docs URL helpers,
// so loading it pulls in no compiler code and no Node built-ins.

import { COMPILER_DIAGNOSTICS } from './compiler-diagnostics.js';
import { compilerDocsUrl, strongDocsUrl } from './docs-url.js';
import { STRONG_DIAGNOSTICS } from './strong-diagnostics.js';

/** Every Strong catalog entry with the URL of its documentation. */
export const strongDiagnostics = STRONG_DIAGNOSTICS.map((entry) => ({
	...entry,
	url: strongDocsUrl(entry.code),
}));

/** Every non-Strong compiler and CLI diagnostic with the URL of its documentation. */
export const compilerDiagnostics = COMPILER_DIAGNOSTICS.map((entry) => ({
	...entry,
	url: compilerDocsUrl(entry.code),
}));
