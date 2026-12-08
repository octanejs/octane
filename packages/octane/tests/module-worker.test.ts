import { describe, expect, it, vi } from 'vitest';
import { compile } from 'octane/compiler';
import { prerender } from 'octane/static';
import { transfer } from 'octane/worker';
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
	import type { WorkerCallContext } from 'octane/worker';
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
	export function measure(buffer: ArrayBuffer, context: WorkerCallContext) {
		return \`\${buffer.byteLength} \${context.signal.aborted}\`;
	}
}

import { use } from 'octane';
import { save } from 'server';
import { transfer } from 'octane/worker';
import { call, measure, summarize } from 'worker';

const values = [3, 1, 2];
const result = summarize(values);
export const callOutcome = call(() => 1).then(
	() => 'resolved',
	(error) => \`\${error.name}: \${error.message}\`,
);
export const abortedOutcome = measure(new ArrayBuffer(1), {
	signal: AbortSignal.abort(new Error('aborted before the call')),
}).then(
	() => 'resolved',
	(error) => error.message,
);
// The caller passes options where the export takes its context.
const buffer = new ArrayBuffer(8);
export const measured = measure(transfer(buffer, [buffer]), {}).then(
	(text) => \`\${text} \${buffer.byteLength}\`,
);

export function App() @{
	const { total, sorted } = use(result);
	<button onClick={() => save(total)}>{\`\${total} \${sorted.join(',')} \${values.join(',')}\`}</button>
}
`;

const id = '/src/App.tsrx';
const math = {
	'./math.ts': { double: (value: number) => value * 2 },
	'octane/worker': { transfer },
};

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
				'octane/worker': { transfer },
			},
		});
		expect(workerCall.mock.calls).toEqual([
			['https://app.test/App.worker.js', 'summarize', [[3, 1, 2]]],
			['https://app.test/App.worker.js', 'call', [expect.any(Function)]],
			// An export with a WorkerCallContext also gets its position.
			[
				'https://app.test/App.worker.js',
				'measure',
				[expect.any(ArrayBuffer), { signal: expect.objectContaining({ aborted: true }) }],
				1,
			],
			['https://app.test/App.worker.js', 'measure', [expect.any(ArrayBuffer), {}], 1],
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
		expect(Object.keys(exports).sort()).toEqual(['call', 'measure', 'summarize', 'summary']);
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
		const server = loadCompiledFixtureSource<{
			App: () => unknown;
			callOutcome: Promise<string>;
			abortedOutcome: Promise<string>;
			measured: Promise<string>;
		}>(source, { id, mode: 'server', runtimeModules: math });
		// The export sorted its own copy: the page's array keeps its order.
		expect((await prerender(server.App)).html).toContain('12 1,2,3 3,1,2');
		// A function cannot be cloned, so the call fails as it would in a browser,
		// naming the export.
		await expect(server.callOutcome).resolves.toMatch(/^DataCloneError: Worker function `call`/);
		// An aborted signal rejects the call before the export runs.
		await expect(server.abortedOutcome).resolves.toBe('aborted before the call');
		// The export gets a context in place of the caller's options, and the
		// marked buffer moved: the page's copy is detached.
		await expect(server.measured).resolves.toBe('8 false 0');
	});
});
