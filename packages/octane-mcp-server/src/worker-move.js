// The "Move to module worker" action (#3479) for agents. The development
// long-task warning names a slow handler, effect or render at a file, line
// and column; this moves the work there into the file's `module worker`
// block, or answers with the verdict that says why a worker would not help.
// The project's own `octane/compiler` makes the edits, so they match the
// version it compiles with: this package does not depend on the compiler at
// runtime.
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Move the work at `line` (from 1) and `column` (from 0, as the warning
 * prints it) of `file`, resolved from `root`. Without a column, the line's
 * first character selects it.
 *
 * @param {{ file: string, line: number, column?: number, name?: string, strong?: boolean }} input
 * @param {string} root
 * @returns {Promise<{ ok: boolean, text: string }>}
 */
export async function moveToWorkerInFile({ file, line, column, name, strong }, root) {
	const path = resolve(root, file);
	let compiler;
	try {
		compiler = await import(pathToFileURL(createRequire(path).resolve('octane/compiler')).href);
	} catch {
		return { ok: false, text: `\`octane/compiler\` does not resolve from ${path}.` };
	}
	if (typeof compiler.moveToWorker !== 'function')
		return { ok: false, text: 'The installed octane has no "Move to module worker" action.' };

	const source = await readFile(path, 'utf8');
	const offset = offsetOf(source, line, column);
	const at = `${file}:${line}${column === undefined ? '' : `:${column}`}`;
	if (offset === -1) return { ok: false, text: `${at} is past the end of the file.` };
	let result;
	try {
		result = compiler.moveToWorker(source, path, offset, { name, strong });
	} catch (error) {
		return { ok: false, text: `${at} could not be read: ${error.message}` };
	}
	if (result === null)
		return {
			ok: false,
			text: `Nothing at ${at} can move to a worker. Point at the handler's element, the effect or \`useMemo\` call, or the component that the long-task warning names, in a Strong module.`,
		};
	if (result.edits === undefined) return { ok: true, text: `Not moved. ${result.message}` };

	let text = source;
	for (const edit of [...result.edits].sort((a, b) => b.start - a.start))
		text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
	// A name or a file the move cannot handle would leave a module that does
	// not compile, so the file is written only if the result compiles, or if
	// the file did not compile before the move either.
	const problem = compileError(compiler, text, path);
	if (problem !== null && compileError(compiler, source, path) === null)
		return {
			ok: false,
			text: `${at} was not moved: the moved module does not compile (${problem}). The file is unchanged.`,
		};
	await writeFile(path, text);
	return {
		ok: true,
		text: `Moved. ${result.message}\n\n${path} now calls the export from its \`module worker\` block.`,
	};
}

function compileError(compiler, text, path) {
	if (typeof compiler.compile !== 'function') return null;
	try {
		compiler.compile(text, path, { dev: true });
		return null;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

function offsetOf(source, line, column) {
	let start = 0;
	for (let n = 1; n < line; n++) {
		start = source.indexOf('\n', start) + 1;
		if (start === 0) return -1;
	}
	const end = source.indexOf('\n', start);
	const length = (end === -1 ? source.length : end) - start;
	if (column === undefined) return start + /^[ \t]*/.exec(source.slice(start))[0].length;
	return column <= length ? start + column : -1;
}
