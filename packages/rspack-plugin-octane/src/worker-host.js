// The `module worker` host's entry: this loader replaces the file with a host
// holding every block the page calls, which the request's query maps from key
// to file. The web target loads chunks with `<script>` elements, which a worker
// lacks, so the entry can't import a block's chunk by URL as the Vite build
// does. A page call names its block by key instead.
import { relative } from 'node:path';
import { WORKER_HOST_PATH } from 'octane/compiler/bundler';

/** What a page call passes to name the block of `file`. */
export function workerBlockKey(root, file) {
	return relative(root, file).replaceAll('\\', '/');
}

/**
 * `x.tsrx?octane-worker-url`: the key the file's calls pass to the host. It
 * also tells the page where the host is served, under the public path.
 */
export function workerUrlModule(key, hot) {
	const code =
		"import { __setWorkerHost } from 'octane/internal/worker-rpc';\n" +
		`__setWorkerHost(__webpack_public_path__ + ${JSON.stringify(WORKER_HOST_PATH.slice(1))});\n` +
		`export default ${JSON.stringify(key)};\n`;
	if (!hot) return code;
	// The plugin's runtime module holds the worker's build hash, which a hot
	// update changes only when it reaches the worker's code. A new worker loads it.
	return (
		"import { __restartWorker } from 'octane/internal/worker-rpc';\n" +
		code +
		'let workerHash = __webpack_require__.octaneWorkerHash;\n' +
		"import.meta.webpackHot?.addStatusHandler((status) => status === 'idle' && workerHash !== (workerHash = __webpack_require__.octaneWorkerHash) && __restartWorker());\n"
	);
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
