// The `module worker` host's entry: this loader replaces the file with a host
// holding every block the page calls, which the request's query maps from key
// to file. The web target loads chunks with `<script>` elements, which a worker
// lacks, so the entry can't import a block's chunk by URL as the Vite build
// does. A page call names its block by key instead.
import { relative } from 'node:path';

/** What a page call passes to name the block of `file`. */
export function workerBlockKey(root, file) {
	return relative(root, file).replaceAll('\\', '/');
}

/** Where the host is, under the public path, in the page's runtime. */
const WORKER_HOST_GLOBAL = 'octaneWorker';

/**
 * `x.tsrx?octane-worker-url`: the key the file's calls pass to the host. It
 * also tells the page where the host is served, under the public path, which
 * may be on another origin when `crossOrigin` is set, and which the page's
 * runtime names: the host is built after the page's modules. The host's own
 * bundle names none, since the host's name covers that bundle, so a block's
 * call to another file's block starts the worker it runs in.
 */
export function workerUrlModule(key, hot, crossOrigin) {
	const setter = crossOrigin ? '__setCrossOriginWorkerHost' : '__setWorkerHost';
	const host = `__webpack_require__.${WORKER_HOST_GLOBAL}`;
	const code =
		`import { ${setter} } from 'octane/internal/worker-rpc';\n` +
		`${setter}(${host} === undefined ? self.location.href : __webpack_public_path__ + ${host});\n` +
		`export default ${JSON.stringify(key)};\n`;
	if (!hot) return code;
	return (
		"import { __restartWorker } from 'octane/internal/worker-rpc';\n" +
		code +
		'__webpack_require__.octaneRestartWorker = __restartWorker;\n'
	);
}

/**
 * Names the host the page compilation built, at `file()`, in its runtime. The
 * name is read as the runtime is generated, once the build knows whether it is hot.
 * @param {typeof import('@rspack/core')} webpack
 * @param {() => string} file
 */
export function workerHostRuntimeModule(webpack, file) {
	const { RuntimeGlobals, RuntimeModule } = webpack;
	return new (class extends RuntimeModule {
		constructor() {
			super('octane worker host');
		}

		generate() {
			return `${RuntimeGlobals.require}.${WORKER_HOST_GLOBAL} = ${JSON.stringify(file())};`;
		}
	})();
}

/**
 * A change to this runtime module travels with Rspack's normal hot update,
 * including when no authored page module changed.
 * @param {typeof import('@rspack/core')} webpack
 * @param {string | null} hash
 */
export function createWorkerHmrRuntimeModule(webpack, hash) {
	const { RuntimeGlobals, RuntimeModule } = webpack;
	const require = RuntimeGlobals.require;
	return new (class extends RuntimeModule {
		constructor() {
			super('octane worker host identity');
		}

		generate() {
			return `
// Declare the callback slot before HMR wraps require for each module.
${require}.octaneRestartWorker ??= null;
var previous = ${require}.octaneWorkerHash;
${require}.octaneWorkerHash = ${JSON.stringify(hash)};
if (previous !== undefined && previous !== ${require}.octaneWorkerHash) {
	${require}.octaneRestartWorker?.();
}
`;
		}
	})();
}

export default function workerHostLoader() {
	const keys = JSON.parse(decodeURIComponent(this.resourceQuery.slice(1)));
	const blocks = Object.entries(keys).map(
		([key, file]) =>
			`${JSON.stringify(key)}: () => import(${JSON.stringify(`${file}?octane-worker-chunk`)})`,
	);
	return (
		"import { serveWorkerCalls } from 'octane/internal/worker-rpc';\n" +
		`const blocks = { ${blocks.join(', ')} };\n` +
		'serveWorkerCalls(self, (key) => blocks[key]());\n'
	);
}
