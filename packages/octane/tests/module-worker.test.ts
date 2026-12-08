import { describe, expect, it, vi } from 'vitest';
import { compile } from 'octane/compiler';
import { prerender } from 'octane/static';
import { compileWorkerChunk } from '../src/compiler/compile.js';
import { evaluateCompiledFixtureCode, loadCompiledFixtureSource } from './_server-fixture.js';

// A file with both blocks. The worker export sorts its argument in place, so a
// call that shared the page's array would show in the page's copy.
const source = `
module server {
	export async function save(total: number) {
		return total;
	}
}

module worker {
	// Types from the renderer are fine; its code is not.
	import type { OctaneNode } from 'octane';
	import { double } from './math.ts';

	// The block's own \`worker\`, as it is in the worker.
	const worker = { factor: 1 };
	function sum(values: number[]) {
		return values.reduce((total, value) => total + double(value) * worker.factor, 0);
	}
	export function summarize(values: number[]) {
		values.sort((a, b) => a - b);
		return { total: sum(values), sorted: values };
	}
	const alias = summarize;
	export { alias as summary };
	export function call(fn: () => OctaneNode) {
		return fn();
	}
}

import { use } from 'octane';
import { save } from 'server';
import { call, summarize } from 'worker';

const values = [3, 1, 2];
const result = summarize(values);
export const callOutcome = call(() => 1).then(
	() => 'resolved',
	(error) => error.name,
);

export function App() @{
	const { total, sorted } = use(result);
	<button onClick={() => save(total)}>{\`\${total} \${sorted.join(',')} \${values.join(',')}\`}</button>
}
`;

const id = '/src/App.tsrx';
const math = { './math.ts': { double: (value: number) => value * 2 } };

describe('module worker', () => {
	it('sends page calls to the worker with the file’s worker URL and the export’s name', () => {
		const workerCall = vi.fn(() => Promise.resolve(null));
		const serverRpc = vi.fn();
		const code = compile(source, id, { mode: 'client' }).code;
		loadCompiledFixtureSource(source, {
			id,
			mode: 'client',
			runtimeModules: {
				'octane/internal/worker-rpc': { __workerCall: workerCall },
				'octane/internal/server-rpc': { __serverRpc: serverRpc, __serverRpcPreload() {} },
				'./App.tsrx?octane-worker-url': { default: 'https://app.test/App.worker.js' },
			},
		});
		expect(workerCall.mock.calls).toEqual([
			['https://app.test/App.worker.js', 'summarize', [[3, 1, 2]]],
			['https://app.test/App.worker.js', 'call', [expect.any(Function)]],
		]);
		// The block's code and imports stay off the page.
		expect(code).not.toContain('./math.ts');
		expect(code).not.toContain('reduce');
		expect(serverRpc).not.toHaveBeenCalled();
	});

	it('builds the worker’s code from the block alone, with the block’s exports', () => {
		const chunk = compileWorkerChunk(source, id);
		const exports = evaluateCompiledFixtureCode<{
			summarize: (values: number[]) => unknown;
			summary: unknown;
		}>(chunk.code, id, 'client', math);
		expect(Object.keys(exports).sort()).toEqual(['call', 'summarize', 'summary']);
		expect(exports.summarize([3, 1, 2])).toEqual({ total: 12, sorted: [1, 2, 3] });
		expect(exports.summary).toBe(exports.summarize);
		// Neither the page, the server block, nor the renderer reaches the worker.
		expect(chunk.code).not.toContain('octane');
		expect(chunk.code).not.toContain('save');
		expect(() => compileWorkerChunk('export const x = 1;', id)).toThrow(
			expect.objectContaining({ code: 'OCTANE_WORKER_MODULE_IMPORT' }),
		);
	});

	it('renders worker results on the server with a browser call’s contract', async () => {
		const server = loadCompiledFixtureSource<{ App: () => unknown; callOutcome: Promise<string> }>(
			source,
			{ id, mode: 'server', runtimeModules: math },
		);
		// The export sorted its own copy: the page's array keeps its order.
		expect((await prerender(server.App)).html).toContain('12 1,2,3 3,1,2');
		// A function cannot be cloned, so the call fails as it would in a browser.
		await expect(server.callOutcome).resolves.toBe('DataCloneError');
	});
});
