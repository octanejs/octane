// The `octane/compiler/diagnostics` subpath: rule metadata for tools such as
// `octane doctor`. It imports only the Strong catalog and the docs URL helper,
// so loading it pulls in no compiler code and no Node built-ins.

import { STRONG_DIAGNOSTICS } from './strong-diagnostics.js';
import { strongDocsUrl } from './strong-docs-url.js';

/** Every Strong catalog entry with the URL of its documentation. */
export const strongDiagnostics = STRONG_DIAGNOSTICS.map((entry) => ({
	...entry,
	url: strongDocsUrl(entry.code),
}));
