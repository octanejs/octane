// `octane/data/manifest` resolves to this file, and this loader replaces it
// with the manifest generated from the project's `*.data.ts` modules.
import { createDataProgram, DATA_WORKER_PATH } from 'octane/compiler/bundler';

/** Where the page starts the data worker: under the public path, where the build emits it. */
const SET_DATA_WORKER =
	"import { __setDataWorker } from 'octane/internal/data-client';\n" +
	`__setDataWorker(__webpack_public_path__ + ${JSON.stringify(DATA_WORKER_PATH.slice(1))});\n`;

/** One program per root, so unchanged contract modules are not reparsed. */
const programs = new Map();

export default function dataManifestLoader() {
	const { root, setDataWorker } = this.getOptions();
	let program = programs.get(root);
	if (program === undefined) {
		program = createDataProgram(root);
		programs.set(root, program);
	}
	// Adding or removing a contract module anywhere under the root rebuilds it.
	program.invalidate();
	this.addContextDependency(root);
	const { code, files } = program.manifest();
	for (const file of files) this.addDependency(file);
	return setDataWorker ? code + SET_DATA_WORKER : code;
}
