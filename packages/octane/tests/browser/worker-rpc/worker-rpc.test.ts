import { afterAll, beforeAll, expect, it } from 'vitest';
import { createServer, type ViteDevServer } from 'vite';
import type { Browser, Page } from 'playwright';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from '../../../../../test-utils/playwright-browser.js';
import { WORKER_HOST_PATH } from '../../../src/worker-path.js';

// The page side of `module worker` calls against a real worker. The host is
// served where the build plugins emit it, as the source a plugin generates.

interface Api {
	__workerCall: typeof import('../../../src/internal/worker-rpc.js').__workerCall;
	__workerStream: typeof import('../../../src/internal/worker-rpc.js').__workerStream;
	transfer: typeof import('../../../src/worker.js').transfer;
	workers: Worker[];
}

const block = '/packages/octane/tests/browser/worker-rpc/block.ts';
const otherBlock = '/packages/octane/tests/browser/worker-rpc/other-block.ts';
let server: ViteDevServer;
let browser: Browser;
let baseUrl: string;
let hostLoads = true;

beforeAll(async () => {
	server = await createServer({
		configFile: false,
		root: fileURLToPath(new URL('../../../../../', import.meta.url)),
		logLevel: 'error',
		// Other suites write files under this root while these pages run, so the
		// server must not reload them.
		server: { host: '127.0.0.1', port: 0, hmr: false, watch: null },
		plugins: [
			{
				name: 'worker-host',
				// Ahead of Vite's own handlers, as the build plugins serve it in dev.
				configureServer(devServer) {
					devServer.middlewares.use((request, response, next) => {
						// Every response carries the embedder policy, as with the plugins'
						// `crossOriginIsolation`: an isolated page's worker must be served
						// with it, and WebKit then loads only the worker's imports that
						// carry it too.
						response.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
						const path = request.url?.split('?')[0];
						if (path === '/' || path === '/isolated') {
							// With the embedder policy, this makes the page cross-origin isolated.
							if (path === '/isolated') {
								response.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
							}
							response.setHeader('Content-Type', 'text/html');
							response.end('<!doctype html><html><body></body></html>');
						} else if (path === WORKER_HOST_PATH) {
							if (!hostLoads) {
								response.statusCode = 404;
								response.end();
								return;
							}
							response.setHeader('Content-Type', 'text/javascript');
							response.end(
								"import { serveWorkerCalls } from '/packages/octane/src/internal/worker-rpc.ts';\n" +
									'serveWorkerCalls(self);\n',
							);
						} else next();
					});
				},
			},
		],
	});
	await server.listen();
	const address = server.httpServer!.address();
	if (!address || typeof address === 'string') throw new Error('No Vite TCP port');
	baseUrl = `http://127.0.0.1:${address.port}`;
	browser = await launchBrowser({ headless: true });
});

afterAll(async () => {
	await browser?.close();
	await server?.close();
});

async function withPage(run: (page: Page) => Promise<void>, path = '/'): Promise<void> {
	const page = await browser.newPage();
	try {
		await page.goto(baseUrl + path);
		// A page-side import() inside evaluate() would be rewritten by Vitest's SSR transform.
		await page.addScriptTag({
			type: 'module',
			content:
				"import { __workerCall, __workerStream } from '/packages/octane/src/internal/worker-rpc.ts';" +
				"import { transfer } from '/packages/octane/src/worker.ts';" +
				'const Base = Worker;' +
				'globalThis.Worker = class extends Base {' +
				'  constructor(...args) { super(...args); globalThis.workers.push(this); }' +
				'};' +
				'Object.assign(globalThis, { __workerCall, __workerStream, transfer, workers: [] });',
		});
		await page.waitForFunction(() => 'transfer' in globalThis);
		await run(page);
	} finally {
		await page.close();
	}
}

it('runs every block’s calls on one worker, started by the first call, with copied arguments', async () => {
	await withPage(async (page) => {
		const result = await page.evaluate(
			async ([block, otherBlock]) => {
				const api = globalThis as unknown as Api;
				const startedBeforeCalls = api.workers.length;
				const values = [3, 1, 2];
				const sorted = await api.__workerCall(block, 'sortInPlace', [values]);
				const counts = [
					await api.__workerCall(block, 'count', []),
					await api.__workerCall(block, 'count', []),
				];
				const hasDocument = await api.__workerCall(otherBlock, 'hasDocument', []);
				return {
					startedBeforeCalls,
					sorted,
					values,
					counts,
					hasDocument,
					started: api.workers.length,
				};
			},
			[block, otherBlock],
		);
		expect(result).toEqual({
			startedBeforeCalls: 0,
			sorted: [1, 2, 3],
			// The worker sorted its own copy.
			values: [3, 1, 2],
			// Module state in a block lasts across calls.
			counts: [1, 2],
			hasDocument: false,
			started: 1,
		});
	});
});

it('runs pooled calls started together on separate workers, and every other call on the first', async () => {
	await withPage(async (page) => {
		const result = await page.evaluate(async (block) => {
			const api = globalThis as unknown as Api;
			// Two spare cores: a pool of two workers.
			Object.defineProperty(navigator, 'hardwareConcurrency', { value: 3 });
			const pooled = () => api.__workerCall(block, 'copyAfter', [50], -1, true);
			const [first, second, third] = await Promise.all([pooled(), pooled(), pooled()]);
			const unpooled = await api.__workerCall(block, 'copyAfter', [0]);
			return {
				started: api.workers.length,
				separate: first !== second,
				thirdOnFirst: third === first,
				unpooledOnFirst: unpooled === first,
			};
		}, block);
		expect(result).toEqual({
			started: 2,
			separate: true,
			// Both workers were busy, so the third call waited on the first.
			thirdOnFirst: true,
			unpooledOnFirst: true,
		});
	});
});

it('runs a worker generator only as far as the page pulls it, and stops it when the page does', async () => {
	await withPage(async (page) => {
		const result = await page.evaluate(async (block) => {
			const { __workerCall, __workerStream } = globalThis as unknown as Api;
			const state = () => __workerCall(block, 'streamState', []);
			const stream = __workerStream(block, 'naturals', [{}], 0);
			const taken = [(await stream.next()).value, (await stream.next()).value];
			// The generator waits at its yield rather than run ahead.
			await new Promise((resolve) => setTimeout(resolve, 50));
			const paused = await state();
			await stream.return(undefined);
			const returned = await state();
			const controller = new AbortController();
			const aborted = __workerStream(block, 'naturals', [{ signal: controller.signal }], 0);
			await aborted.next();
			controller.abort(new Error('stopped'));
			const outcome = await aborted.next().then(
				() => 'resolved',
				(error: Error) => error.message,
			);
			// A yielded buffer that `transfer` marks moves to the page.
			const chunks: unknown[] = [];
			for await (const value of __workerStream(block, 'chunk', [8])) {
				chunks.push(value instanceof ArrayBuffer ? `buffer ${value.byteLength}` : value);
			}
			const uncopied = await __workerStream(block, 'yieldFunction', [])
				.next()
				.then(
					() => 'resolved',
					(error: Error) => `${error.name}: ${error.message}`,
				);
			return { taken, paused, returned, outcome, afterAbort: await state(), chunks, uncopied };
		}, block);
		expect(result).toEqual({
			taken: [1, 2],
			paused: { produced: 2, stopped: 0 },
			returned: { produced: 2, stopped: 1 },
			outcome: 'stopped',
			// The aborted generator ran its `finally` block too.
			afterAbort: { produced: 1, stopped: 2 },
			chunks: ['buffer 8', 0],
			// A value that cannot be copied fails the step, naming the export.
			uncopied: expect.stringMatching(/^DataCloneError: Worker function `yieldFunction`/),
		});
	});
});

it('rejects with the worker’s errors, and names the export a value could not be copied for', async () => {
	await withPage(async (page) => {
		const result = await page.evaluate(async (block) => {
			const { __workerCall } = globalThis as unknown as Api;
			const outcome = (promise: Promise<unknown>) =>
				promise.then(
					(value) => ({ value }),
					(error) =>
						error instanceof Error
							? {
									name: error.name,
									message: error.message,
									fromWorker: String(error.stack).includes('block.ts'),
								}
							: { thrown: error },
				);
			return {
				thrown: await outcome(__workerCall(block, 'fail', [])),
				thrownValue: await outcome(__workerCall(block, 'throwValue', [])),
				// A function inside an argument stays a value, and cannot be copied.
				argument: await outcome(__workerCall(block, 'byteLength', [{ length: () => {} }])),
				result: await outcome(__workerCall(block, 'returnFunction', [])),
				missingBlock: await outcome(__workerCall('/missing-block.js', 'f', [])),
				// None of these failures stops the worker.
				after: await outcome(__workerCall(block, 'count', [])),
			};
		}, block);
		expect(result).toEqual({
			thrown: { name: 'QuotaError', message: 'over quota', fromWorker: true },
			thrownValue: { thrown: { code: 42 } },
			argument: {
				name: 'DataCloneError',
				message: expect.stringContaining('Worker function `byteLength`'),
				fromWorker: false,
			},
			result: {
				name: 'DataCloneError',
				message: expect.stringContaining('Worker function `returnFunction`'),
				fromWorker: false,
			},
			missingBlock: expect.objectContaining({ name: 'TypeError' }),
			after: { value: 1 },
		});
	});
});

it('calls back the page’s function arguments, with copies both ways and the page’s errors', async () => {
	await withPage(async (page) => {
		const result = await page.evaluate(async (block) => {
			const { __workerCall } = globalThis as unknown as Api;
			const outcome = (promise: Promise<unknown>) =>
				promise.then(
					(value) => ({ value }),
					(error: Error) => ({ name: error.name, message: error.message }),
				);
			let received: ArrayBuffer | undefined;
			return {
				answered: await outcome(__workerCall(block, 'ask', [(value: number) => value * 2, 21])),
				later: await outcome(
					__workerCall(block, 'ask', [async (value: string) => `${value}!`, 'hi']),
				),
				thrown: await outcome(
					__workerCall(block, 'ask', [
						() => {
							throw new RangeError('too far');
						},
						0,
					]),
				),
				uncopiedAnswer: await outcome(__workerCall(block, 'ask', [() => () => {}, 0])),
				uncopiedQuestion: await outcome(__workerCall(block, 'askWithFunction', [() => 1])),
				moved: await outcome(
					__workerCall(block, 'sendBuffer', [
						(buffer: ArrayBuffer) => {
							received = buffer;
						},
					]),
				),
				received: received?.byteLength,
			};
		}, block);
		expect(result).toEqual({
			answered: { value: 42 },
			later: { value: 'hi!' },
			thrown: { name: 'RangeError', message: 'too far' },
			uncopiedAnswer: {
				name: 'DataCloneError',
				message: expect.stringContaining('Worker function `ask`'),
			},
			uncopiedQuestion: {
				name: 'DataCloneError',
				message: expect.stringContaining('Worker function `askWithFunction`'),
			},
			// The worker's buffer moved to the page.
			moved: { value: 0 },
			received: 8,
		});
	});
});

it('moves marked buffers in both directions and copies the rest', async () => {
	await withPage(async (page) => {
		const result = await page.evaluate(async (block) => {
			const { __workerCall, transfer } = globalThis as unknown as Api;
			const moved = new ArrayBuffer(8);
			const copied = new ArrayBuffer(4);
			const received = await __workerCall(block, 'byteLength', [transfer(moved, [moved])]);
			await __workerCall(block, 'byteLength', [copied]);
			const made = (await __workerCall(block, 'makeBuffer', [16])) as ArrayBuffer;
			return {
				received,
				moved: moved.byteLength,
				copied: copied.byteLength,
				made: made.byteLength,
				madeInWorker: await __workerCall(block, 'madeLength', []),
			};
		}, block);
		// A moved buffer is detached on the side that sent it.
		expect(result).toEqual({ received: 8, moved: 0, copied: 4, made: 16, madeInWorker: 0 });
	});
});

it('passes a call context in its position, and aborting the page’s signal rejects at once and aborts the worker’s', async () => {
	await withPage(async (page) => {
		const result = await page.evaluate(async (block) => {
			const { __workerCall } = globalThis as unknown as Api;
			const reason = (promise: Promise<unknown>) =>
				promise.then(
					() => 'resolved',
					(error: Error) => error.message,
				);
			// Load the block first, so the waiting call is running when the abort arrives.
			const omitted = await __workerCall(block, 'withDefault', [1], 2);
			const passed = await __workerCall(block, 'withDefault', [1, 5, {}], 2);
			const controller = new AbortController();
			const waiting = __workerCall(block, 'waitForAbort', [{ signal: controller.signal }], 0);
			controller.abort(new Error('stopped by the page'));
			return {
				omitted,
				passed,
				aborted: await reason(waiting),
				seenByWorker: await __workerCall(block, 'abortSeen', []),
				abortedBeforeCall: await reason(
					__workerCall(
						block,
						'withDefault',
						[1, 2, { signal: AbortSignal.abort(new Error('early')) }],
						2,
					),
				),
			};
		}, block);
		expect(result).toEqual({
			omitted: '3 false',
			passed: '6 false',
			aborted: 'stopped by the page',
			seenByWorker: true,
			abortedBeforeCall: 'early',
		});
	});
});

it('rejects calls on a worker that failed to load, and starts another for the next call', async () => {
	await withPage(async (page) => {
		hostLoads = false;
		let failed: unknown;
		try {
			failed = await page.evaluate(async (block) => {
				const { __workerCall } = globalThis as unknown as Api;
				return __workerCall(block, 'count', []).then(
					() => 'resolved',
					(error: Error) => error.message,
				);
			}, block);
		} finally {
			hostLoads = true;
		}
		const next = await page.evaluate(async (block) => {
			const api = globalThis as unknown as Api;
			const count = api.__workerCall(block, 'count', []);
			// A late error from the worker that failed is not its successor's.
			api.workers[0]!.dispatchEvent(new Event('error'));
			return { count: await count, started: api.workers.length };
		}, block);
		expect(failed).toBe('Worker function `count` did not return: the worker stopped.');
		expect(next).toEqual({ count: 1, started: 2 });
	});
});

it.each([
	['/isolated', true],
	['/', false],
])(
	'stops a loop that never awaits on abort when the page at %s is isolated (%s)',
	async (path, isolated) => {
		await withPage(async (page) => {
			const result = await page.evaluate(async (block) => {
				const { __workerCall } = globalThis as unknown as Api;
				await __workerCall(block, 'count', []);
				const controller = new AbortController();
				// The loop's first report reaches the page while it runs, and aborts it.
				const spinning = __workerCall(
					block,
					'spin',
					[
						1500,
						{
							signal: controller.signal,
							onProgress: () => controller.abort(new Error('stopped by the page')),
						},
					],
					1,
				);
				return {
					isolated: globalThis.crossOriginIsolated,
					aborted: await spinning.then(
						() => 'resolved',
						(error: Error) => error.message,
					),
					// The worker takes the next call once the loop has stopped.
					spun: await __workerCall(block, 'lastSpin', []),
				};
			}, block);
			expect(result.isolated).toBe(isolated);
			expect(result.aborted).toBe('stopped by the page');
			// Elsewhere `aborted` changes only between awaits, so the loop runs out.
			expect(result.spun.sawAbort).toBe(isolated);
			expect(result.spun.ms < 1000).toBe(isolated);
		}, path);
	},
);

it('reports progress at most every 16 ms, ending with the last report before the call returns', async () => {
	await withPage(async (page) => {
		const result = await page.evaluate(async (block) => {
			const { __workerCall } = globalThis as unknown as Api;
			const reports: number[] = [];
			const total = (await __workerCall(
				block,
				'countTo',
				[200_000, { onProgress: (value: number) => reports.push(value) }],
				1,
			)) as number;
			// Read before any later task could deliver a report.
			const returned = reports.length;
			return { total, reports, returned };
		}, block);
		expect(result.total).toBe(200_000);
		expect(result.reports.at(-1)).toBe(200_000);
		expect(result.returned).toBe(result.reports.length);
		expect(result.reports.length).toBeLessThan(200_000);
		expect(result.reports).toEqual([...result.reports].sort((a, b) => a - b));
	});
});
