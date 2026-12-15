// A worker host's entry: this loader replaces the file with a host holding
// every block the page calls, which the request's query maps from key to file.
// The web target loads chunks with `<script>` elements, which a worker lacks, so
// the entry can't import a block's chunk by URL as the Vite build does. A page
// call names its block by key instead.
import { relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	DATA_WORKER_PATH,
	SHARED_WORKER_HOST_PATH,
	WORKER_HOST_PATH,
} from 'octane/compiler/bundler';

/** What a page call passes to name the block of `file`. */
export function workerBlockKey(root, file) {
	return relative(root, file).replaceAll('\\', '/');
}

/**
 * The host of each worker block kind, by the block request naming a block's
 * URL: where a hot build serves it, the global naming where the page's runtime
 * has it, under the public path, what the page calls with that and when a hot
 * update changes the host, and what the host calls to serve each block's code,
 * the `chunk` request.
 */
export const WORKER_HOSTS = {
	'worker-url': {
		name: 'octane-worker',
		path: WORKER_HOST_PATH,
		global: 'octaneWorker',
		setHost: '__setWorkerHost',
		restart: '__restartWorker',
		serve: 'serveWorkerCalls',
		chunk: 'octane-worker-chunk',
	},
	'shared-worker-url': {
		name: 'octane-shared-worker',
		path: SHARED_WORKER_HOST_PATH,
		global: 'octaneSharedWorker',
		setHost: '__setSharedWorkerHost',
		restart: '__restartSharedWorker',
		serve: 'serveSharedWorkerCalls',
		chunk: 'octane-shared-worker-chunk',
	},
};

// Where a hot update leaves the host's restart, and the hash of the host it built.
const restartSlot = (host) => `octaneRestart${host.global.slice('octane'.length)}`;
const hashSlot = (host) => `${host.global}Hash`;

/**
 * `x.tsrx?octane-worker-url`, or `?octane-shared-worker-url` for `host`: the
 * key the file's calls pass to the host. It also tells the page where the host
 * is served, under the public path, which may be on another origin when
 * `crossOrigin` is set, and which the page's runtime names: the host is built
 * after the page's modules. The host's own bundle names none, since the host's
 * name covers that bundle, so a block's call to another file's block starts
 * the worker it runs in. A page can't share a worker from another origin, so
 * the shared host never starts that way. With `dataWorker`, the data worker
 * serves the shared blocks too, for the tabs of the build the runtime names.
 */
export function workerUrlModule(key, hot, crossOrigin, host, dataWorker = false) {
	const setter =
		crossOrigin && host.global === 'octaneWorker' ? '__setCrossOriginWorkerHost' : host.setHost;
	const url = `__webpack_require__.${host.global}`;
	const served =
		dataWorker && host.global === 'octaneSharedWorker'
			? `, __webpack_public_path__ + ${JSON.stringify(DATA_WORKER_PATH.slice(1))}, ${url}Build`
			: '';
	const code =
		`import { ${setter} } from 'octane/internal/worker-rpc';\n` +
		`${setter}(${url} === undefined ? self.location.href : __webpack_public_path__ + ${url}${served});\n` +
		`export default ${JSON.stringify(key)};\n`;
	if (!hot) return code;
	return (
		`import { ${host.restart} } from 'octane/internal/worker-rpc';\n` +
		code +
		`__webpack_require__.${restartSlot(host)} = ${host.restart};\n`
	);
}

/**
 * Names the host the page compilation built, at `file()`, in its runtime. The
 * name is read as the runtime is generated, once the build knows whether it is
 * hot. With `build`, it also names the blocks the data worker serves.
 * @param {typeof import('@rspack/core')} webpack
 * @param {() => string} file
 * @param {(() => string) | undefined} build
 */
export function workerHostRuntimeModule(webpack, file, host, build) {
	const { RuntimeGlobals, RuntimeModule } = webpack;
	return new (class extends RuntimeModule {
		constructor() {
			super(`${host.name} host`);
		}

		generate() {
			const global = `${RuntimeGlobals.require}.${host.global}`;
			const named = `${global} = ${JSON.stringify(file())};`;
			return build ? `${named}\n${global}Build = ${JSON.stringify(build())};` : named;
		}
	})();
}

/**
 * A change to this runtime module travels with Rspack's normal hot update,
 * including when no authored page module changed.
 * @param {typeof import('@rspack/core')} webpack
 * @param {string | null} hash
 */
export function createWorkerHmrRuntimeModule(webpack, hash, host) {
	const { RuntimeGlobals, RuntimeModule } = webpack;
	const require = RuntimeGlobals.require;
	const restart = `${require}.${restartSlot(host)}`;
	const current = `${require}.${hashSlot(host)}`;
	return new (class extends RuntimeModule {
		constructor() {
			super(`${host.name} host identity`);
		}

		generate() {
			return `
// Declare the callback slot before HMR wraps require for each module.
${restart} ??= null;
var previous = ${current};
${current} = ${JSON.stringify(hash)};
if (previous !== undefined && previous !== ${current}) {
	${restart}?.(${current});
}
`;
		}
	})();
}

/**
 * The request for a host of `request`'s blocks, keyed by `keys`. With `build`,
 * the data worker's: it serves them as the blocks of `build`.
 */
export function workerHostEntry(request, keys, build) {
	const loader = fileURLToPath(import.meta.url);
	// `!!` runs only the host's own loader, which writes the entry from the query.
	const query = build === undefined ? [request, keys] : [request, keys, build];
	return `!!${loader}!${loader}?${encodeURIComponent(JSON.stringify(query))}`;
}

export default function workerHostLoader() {
	const [request, keys, build] = JSON.parse(decodeURIComponent(this.resourceQuery.slice(1)));
	const { serve, chunk } = WORKER_HOSTS[request];
	const blocks = Object.entries(keys).map(
		([key, file]) => `${JSON.stringify(key)}: () => import(${JSON.stringify(`${file}?${chunk}`)})`,
	);
	return (
		`import { ${serve} } from 'octane/internal/worker-rpc';\n` +
		`const blocks = { ${blocks.join(', ')} };\n` +
		`${serve}(self, (key) => blocks[key]()${build === undefined ? '' : `, ${JSON.stringify(build)}`});\n`
	);
}
