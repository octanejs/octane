import { describe, expect, it, vi } from 'vitest';
import { compile } from 'octane/compiler';
import { prerender } from 'octane/static';
import { transfer } from 'octane/worker';
import { compileWorkerChunk } from '../src/compiler/compile.js';
import { flushSync, hydrateRoot, type Root } from '../src/index.js';
import * as workerRpc from '../src/internal/worker-rpc.js';
import { evaluateCompiledFixtureCode, loadCompiledFixtureSource } from './_server-fixture.js';
import {
	activateStreamedMarkup,
	collectReadableStream,
	resetStreamRuntimeGlobals,
} from './_server-stream.js';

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
		context.progress(buffer.byteLength);
		return \`\${buffer.byteLength} \${context.signal.aborted} \${context.aborted}\`;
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
export const reported: number[] = [];
export const measured = measure(transfer(buffer, [buffer]), {
	onProgress: (value) => reported.push(value),
}).then((text) => \`\${text} \${buffer.byteLength}\`);

export function App() @{
	const { total, sorted } = use(result);
	<button onClick={() => save(total)}>{\`\${total} \${sorted.join(',')} \${values.join(',')}\`}</button>
}
`;

// Worker results are structured clones, which JSON cannot carry: hydration must
// get the server's Map, Date, BigInt, bytes and shared reference back.
const seededSource = `
module worker {
	export async function tally(words: string[]) {
		// A later task, so a streamed render sends the boundary after its fallback.
		await new Promise((resolve) => setTimeout(resolve, 0));
		const counts = new Map<string, number>();
		for (const word of words) counts.set(word, (counts.get(word) ?? 0) + 1);
		const list = { words };
		return { counts, at: new Date(0), big: 2n ** 64n, bytes: new Uint8Array([1, 2]), list, same: list };
	}
}

import { use } from 'octane';
import { tally } from 'worker';

function Tally(props: { words: string[] }) @{
	const { counts, at, big, bytes, list, same } = use(tally(props.words));
	<p>{[...counts].map(([word, n]) => word + '=' + n).join(',') + ' ' + at.getTime() + ' ' + big + ' ' + bytes.join('.') + ' ' + (list === same)}</p>
}

export function App(props: { words: string[] }) @{
	<section>
		@try {
			<Tally words={props.words} />
		} @pending {
			<p>{'loading'}</p>
		}
	</section>
}
`;

type Seeded = { App: (props: { words: string[] }) => unknown };

// Two calls that wait on the same gate: only calls started together both start.
const pairSource = `
module worker {
	import { gate, started } from './gate.ts';

	export async function first() {
		started.push('first');
		await gate;
		return 1;
	}
	export async function second() {
		started.push('second');
		await gate;
		return 2;
	}
}

import { use } from 'octane';
import { first, second } from 'worker';

export function Pair() @{
	const a = use(first());
	const b = use(second());
	<p>{String(a + b)}</p>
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
				'octane/internal/server-rpc': {
					__serverRpc: serverRpc,
					__serverRpcPreload() {},
					__serverRpcSeeds() {},
				},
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
			[
				'https://app.test/App.worker.js',
				'measure',
				[expect.any(ArrayBuffer), { onProgress: expect.any(Function) }],
				1,
			],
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
			reported: number[];
		}>(source, { id, mode: 'server', runtimeModules: math });
		// The export sorted its own copy: the page's array keeps its order.
		expect((await prerender(server.App)).html).toContain('12 1,2,3 3,1,2');
		// A function cannot be cloned, so the call fails as it would in a browser,
		// naming the export.
		await expect(server.callOutcome).resolves.toMatch(/^DataCloneError: Worker function `call`/);
		// An aborted signal rejects the call before the export runs.
		await expect(server.abortedOutcome).resolves.toBe('aborted before the call');
		// The export gets a context in place of the caller's options, and the
		// marked buffer moved: the page's copy is detached. Its progress never
		// reaches the caller, as hydration never calls the worker.
		await expect(server.measured).resolves.toBe('8 false false 0');
		expect(server.reported).toEqual([]);
	});

	it('starts a component’s independent worker calls together on the server', async () => {
		const started: string[] = [];
		let open!: () => void;
		const gate = new Promise<void>((resolve) => (open = resolve));
		const server = loadCompiledFixtureSource<{ Pair: () => unknown }>(pairSource, {
			id,
			mode: 'server',
			runtimeModules: { './gate.ts': { gate, started } },
		});
		const rendered = prerender(server.Pair);
		await vi.waitFor(() => expect(started).toEqual(['first', 'second']));
		open();
		expect((await rendered).html).toContain('<p>3</p>');
	});

	it('names the worker function whose result server rendering cannot seed', async () => {
		const server = loadCompiledFixtureSource<{ Fail: () => unknown }>(
			`
module worker {
	export function fail() {
		return { error: new Error('lost') };
	}
}

import { use } from 'octane';
import { fail } from 'worker';

export function Fail() @{
	const { error } = use(fail());
	<p>{error.message}</p>
}
`,
			{ id, mode: 'server' },
		);
		await expect(prerender(server.Fail)).rejects.toThrow(
			'Worker function `fail` returned a value server rendering cannot seed for hydration',
		);
	});

	it.each([
		['a prerendered page', (App: Seeded['App'], props: object) => prerender(App, props)],
		[
			'a streamed boundary',
			(App: Seeded['App'], props: object) => collectReadableStream(App, props),
		],
	])(
		'hydrates %s with the server’s worker results, without calling the worker',
		async (_name, render) => {
			const server = loadCompiledFixtureSource<Seeded>(seededSource, {
				id,
				mode: 'server',
				compileOptions: { hmr: false, dev: false },
			});
			const client = loadCompiledFixtureSource<Seeded>(seededSource, {
				id,
				mode: 'client',
				compileOptions: { hmr: false, dev: process.env.OCTANE_TEST_COMPILE_MODE !== 'prod' },
				runtimeModules: {
					'octane/internal/worker-rpc': workerRpc,
					'./App.tsrx?octane-worker-url': { default: '/App.worker.js' },
				},
			});
			const props = { words: ['a', 'b', 'a'] };
			const text = 'a=2,b=1 0 18446744073709551616 1.2 true';
			const container = document.createElement('div');
			container.innerHTML = (await render(server.App, props)).html;
			document.body.appendChild(container);
			activateStreamedMarkup(container);
			const paragraph = container.querySelector('p')!;
			expect(paragraph.textContent).toBe(text);
			const workers: unknown[] = [];
			vi.stubGlobal(
				'Worker',
				class {
					constructor(...args: unknown[]) {
						workers.push(args);
					}
					addEventListener() {}
					postMessage() {}
					terminate() {}
				},
			);
			let root: Root | undefined;
			try {
				root = hydrateRoot(container, client.App, props);
				flushSync(() => {});
				expect(container.querySelector('p')).toBe(paragraph);
				expect(paragraph.textContent).toBe(text);
				expect(workers).toEqual([]);
			} finally {
				root?.unmount();
				container.remove();
				vi.unstubAllGlobals();
				resetStreamRuntimeGlobals();
			}
		},
	);
});
