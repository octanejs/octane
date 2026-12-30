/** The page: renders with page-only code, and calls the worker block through a stub. */
import { total } from './shared.ts';
import { show } from './page-only.ts';

declare const __WORKER_HOST__: URL;
declare const __BLOCK__: string;

const worker = new Worker(__WORKER_HOST__, { type: 'module' });
let nextId = 0;
const pending = new Map<number, (reply: { ok: boolean; value: unknown }) => void>();
worker.onmessage = (event) => pending.get(event.data.id)!(event.data);
worker.onerror = (event) => show(JSON.stringify({ workerError: event.message ?? 'load failed' }));
function call(fn: string, args: unknown[]) {
	const id = nextId++;
	return new Promise<{ ok: boolean; value: unknown }>((resolve) => {
		pending.set(id, resolve);
		worker.postMessage({ id, url: __BLOCK__, fn, args });
	});
}

const values = [1, 2, 3, 4];
const pageTotal = total(values);
// The page also loads lazy.ts on demand, so it is shared with the worker's dynamic import.
const { weigh } = await import('./lazy.ts');
const reply = await call('summarize', [values]);
show(JSON.stringify({ pageTotal, pageMean: weigh(values), reply }));
