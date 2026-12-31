// Browser consumers import this subpath directly, so it stays free of Node
// builtins. The Vite plugin lives behind `octane/compiler/vite` (and
// `@octanejs/vite-plugin`), which is where its `node:fs`/`node:path` graph
// belongs.
import { compile as compileModule } from './compile.js';
import { blankServerSource } from './server-source.js';

export { collectDiagnostics, moveToWorker } from './compile.js';
export { DOM_BINDING_COMPILER_ABI_VERSION } from './dom-bindings.js';
export { VALDI_COMPILER_ABI_VERSION } from './compile-valdi.js';
export { analyzeNativeChangeDiagnostics as __analyzeNativeChangeDiagnostics } from './native-change-diagnostics.js';
export { compileToVolarMappings } from './volar.js';

/** @type {typeof compileModule} */
export function compile(source, filename, options) {
	const result = compileModule(source, filename, options);
	if (options?.mode !== 'server') blankServerSource(result.map);
	return result;
}
