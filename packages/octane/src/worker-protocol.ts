// What both ends of a `module worker` call share. A call is
// `[id, url, export, args, contextIndex, abortFlag, reportsProgress]`, an
// abort is the call's id alone, and a reply is `[id, state, value]`. The abort
// flag is an `Int32Array` over shared memory that the page sets when it aborts,
// sent only from a cross-origin isolated page. A bundle must load one copy of
// this module on each thread, so the buffers `transfer` marks in a block's
// code are the ones the host sends.

/** The call returned `value`. */
export const RESOLVED = 0;
/** The call threw `value`, which was not an `Error`. */
export const THREW = 1;
/** The call threw an `Error`, sent as its name, message and stack. */
export const THREW_ERROR = 2;
/** The call reported progress `value`, and is still running. */
export const PROGRESS = 3;

const marked = new WeakMap<object, Transferable[]>();

export function transfer<T extends object>(value: T, list: Transferable[]): T {
	marked.set(value, list);
	return value;
}

/** The buffers `transfer` marked on each value, unmarked so a later send copies. */
export function transfersOf(values: readonly unknown[]): Transferable[] {
	const list: Transferable[] = [];
	for (const value of values) {
		const marks = marked.get(value as object);
		if (marks === undefined) continue;
		marked.delete(value as object);
		list.push(...marks);
	}
	return list;
}

/**
 * A value that could not be copied to the other thread names the export it was
 * for. By name, since the error may come from another realm's `DOMException`.
 */
export function namedCloneError(error: unknown, name: string): unknown {
	return (error as Error | null)?.name === 'DataCloneError'
		? new DOMException(`Worker function \`${name}\`: ${(error as Error).message}`, 'DataCloneError')
		: error;
}
