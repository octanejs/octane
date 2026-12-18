import { afterEach, describe, expect, it, vi } from 'vitest';
import { compile, type CompileSourceMap } from 'octane/compiler';
import { prerender } from 'octane/static';
import * as octaneWorker from 'octane/worker';
import { transfer } from 'octane/worker';
// @ts-expect-error -- this internal JavaScript entry has no declarations. Type its use below.
import { compileWorkerChunk as compileWorkerChunkFixture } from '../src/compiler/compile.js';
import { createDataOwner, createReplica, sharedOwner } from '../src/data/index.js';
import { DATA_WORKER_PATH } from '../src/data/worker-path.js';
import { flushSync, hydrateRoot, type Root } from '../src/index.js';
import * as workerRpc from '../src/internal/worker-rpc.js';
import { SHARED_WORKER_HOST_PATH, WORKER_HOST_PATH } from '../src/worker-path.js';
import { PROGRESS, RESOLVED } from '../src/worker-protocol.js';
import { createServer, todos } from './_data-todos.js';
import { evaluateCompiledFixtureCode, loadCompiledFixtureSource } from './_server-fixture.js';
import {
	activateStreamedMarkup,
	collectReadableStream,
	resetStreamRuntimeGlobals,
} from './_server-stream.js';

const compileWorkerChunk: (
	source: string,
	filename: string,
	kind?: 'worker' | 'sharedWorker',
) => { code: string; map: CompileSourceMap } = compileWorkerChunkFixture;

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
	export function call(input: { fn: () => OctaneNode }) {
		return input.fn();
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
export const callOutcome = call({ fn: () => 1 }).then(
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
// `call` is the expression that `use()` reads.
const seededSource = (call: string) => `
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
	const { counts, at, big, bytes, list, same } = use(${call});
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

// Pooled exports, however the block wraps them, beside one that is not pooled.
const pooledSource = `
module worker {
	import { pooled } from 'octane/worker';
	import * as OctaneWorker from 'octane/worker';
	import type { WorkerCallContext } from 'octane/worker';

	function scale(value: number) {
		return value * 2;
	}
	export const double = pooled((value: number) => value * 2);
	export const triple = OctaneWorker.pooled(function (value: number) {
		return value * 3;
	});
	export const scaled = pooled(scale);
	const twice = double;
	export { twice, scale };
	export const measure = pooled((buffer: ArrayBuffer, context: WorkerCallContext) =>
		buffer.byteLength + Number(context.aborted),
	);
}

import { double, measure, scale, scaled, triple, twice } from 'worker';

export const results = Promise.all([
	double(1),
	triple(1),
	scaled(1),
	twice(1),
	scale(1),
	measure(new ArrayBuffer(2), {}),
]);
`;

/** A stand-in for the page's host workers, which the test answers by hand. */
class FakeWorker {
	static started: FakeWorker[] = [];
	posted: unknown[] = [];
	terminated = false;
	listeners = new Map<string, (event: unknown) => void>();
	constructor(public url: string) {
		FakeWorker.started.push(this);
	}
	addEventListener(type: string, listener: (event: unknown) => void) {
		this.listeners.set(type, listener);
	}
	postMessage(message: unknown) {
		this.posted.push(message);
	}
	terminate() {
		this.terminated = true;
	}
	/** The names of the calls posted here, in order. */
	get names() {
		return this.posted.filter(Array.isArray).map((message) => message[2]);
	}
	reply(name: string, value: unknown, state = RESOLVED) {
		const message = this.posted.find((item) => Array.isArray(item) && item[2] === name);
		this.listeners.get('message')!({ data: [(message as unknown[])[0], state, value] });
	}
	stop() {
		this.listeners.get('error')!(new Event('error'));
	}
}

// Generator exports, which the page iterates as streams.
const streamSource = `
module worker {
	import { pooled, transfer } from 'octane/worker';
	import type { WorkerCallContext } from 'octane/worker';

	const log: string[] = [];
	export function events() {
		return log.splice(0);
	}
	export function* count(to: number) {
		for (let i = 1; i <= to; i++) yield i;
		return 'counted';
	}
	export async function* echo(first: string) {
		try {
			let reply = yield first;
			for (;;) reply = yield \`got \${reply}\`;
		} finally {
			log.push('echo finally');
		}
	}
	export async function* lazy() {
		log.push('lazy started');
		yield 1;
	}
	export async function* failing() {
		yield 1;
		throw new Error('broke');
	}
	export async function* uncloneable() {
		try {
			yield () => {};
		} finally {
			log.push('uncloneable finally');
		}
	}
	export async function* bytes(size: number) {
		const buffer = new ArrayBuffer(size);
		yield transfer(buffer, [buffer]);
		log.push(\`sent \${buffer.byteLength}\`);
	}
	export async function* ticks(context: WorkerCallContext) {
		try {
			for (let i = 0; ; i++) {
				yield i;
				await new Promise((resolve) => setTimeout(resolve, 1));
			}
		} finally {
			log.push(\`ticks finally \${context.signal.aborted}\`);
		}
	}
	export async function* watch(context: WorkerCallContext) {
		try {
			yield 0;
			log.push('watch waiting');
			await new Promise((resolve) => context.signal.addEventListener('abort', resolve));
			throw new Error('late');
		} finally {
			log.push('watch finally');
		}
	}
	export async function* opening({ first }: { first: number }) {
		yield first;
	}
	export const pooledCount = pooled(count);
}

import {
	bytes,
	count,
	echo,
	events,
	failing,
	lazy,
	opening,
	pooledCount,
	ticks,
	uncloneable,
	watch,
} from 'worker';

export const api = {
	bytes,
	count,
	echo,
	events,
	failing,
	lazy,
	opening,
	pooledCount,
	ticks,
	uncloneable,
	watch,
};
`;

type Stream = AsyncGenerator<unknown, unknown, unknown>;
interface StreamApi {
	events(): Promise<string[]>;
	bytes(size: number): Stream;
	count(to: number): Stream;
	echo(first: string): Stream;
	failing(): Stream;
	lazy(): Stream;
	opening(): Stream;
	pooledCount(to: number): Stream;
	ticks(options: { signal?: AbortSignal }): Stream;
	uncloneable(): Stream;
	watch(options: { signal?: AbortSignal }): Stream;
}

/** How a stream ends early, the same in the browser and on the server. */
async function expectEarlyEnds(api: StreamApi) {
	// An abort rejects the step the caller waits for at once, and the
	// generator runs its `finally` blocks.
	const controller = new AbortController();
	const ticks = api.ticks({ signal: controller.signal });
	expect(await ticks.next()).toEqual({ value: 0, done: false });
	const waiting = ticks.next();
	controller.abort(new Error('stopped'));
	await expect(waiting).rejects.toThrow('stopped');
	expect(await ticks.next()).toEqual({ value: undefined, done: true });
	await vi.waitFor(async () => expect(await api.events()).toEqual(['ticks finally true']));
	// A step the generator is running when the abort comes may still fail,
	// and the stream has ended all the same.
	const watching = new AbortController();
	const watch = api.watch({ signal: watching.signal });
	await watch.next();
	const interrupted = watch.next();
	await vi.waitFor(async () => expect(await api.events()).toEqual(['watch waiting']));
	watching.abort(new Error('stopped'));
	await expect(interrupted).rejects.toThrow('stopped');
	await vi.waitFor(async () => expect(await api.events()).toEqual(['watch finally']));
	expect(await watch.next()).toEqual({ value: undefined, done: true });
	// An abort between steps rejects the next one.
	const between = new AbortController();
	const paused = api.ticks({ signal: between.signal });
	await paused.next();
	between.abort(new Error('between'));
	await expect(paused.next()).rejects.toThrow('between');
	expect(await paused.next()).toEqual({ value: undefined, done: true });
	await vi.waitFor(async () => expect(await api.events()).toEqual(['ticks finally true']));
	// One aborted before it starts never runs, and returning from it does not
	// start it.
	const early = AbortSignal.abort(new Error('early'));
	expect(await api.ticks({ signal: early }).return('kept')).toEqual({ value: 'kept', done: true });
	await expect(api.ticks({ signal: early }).next()).rejects.toThrow('early');
	expect(await api.events()).toEqual([]);
	// A generator that throws when called fails the first step only.
	const opening = api.opening();
	await expect(opening.next()).rejects.toMatchObject({ name: 'TypeError' });
	expect(await opening.next()).toEqual({ value: undefined, done: true });
	// A yielded value that cannot be copied fails the step and stops the generator.
	const uncopied = api.uncloneable();
	await expect(
		uncopied.next().then(
			() => 'resolved',
			() => 'rejected',
		),
	).resolves.toBe('rejected');
	await vi.waitFor(async () => expect(await api.events()).toEqual(['uncloneable finally']));
	expect(await uncopied.next()).toEqual({ value: undefined, done: true });
}

const callbackSource = `
module worker {
	import { pooled, transfer } from 'octane/worker';
	import type { WorkerCallContext } from 'octane/worker';

	const log: string[] = [];
	let kept: (() => Promise<unknown>) | undefined;
	let sent: Promise<string> | undefined;
	let made: ArrayBuffer | undefined;
	export function events() {
		return log.splice(0);
	}
	export async function sum(rows: number[], score: (row: number) => Promise<number>) {
		let total = 0;
		for (const row of rows) total += await score(row);
		return total;
	}
	export async function edit(read: () => Promise<{ count: number }>) {
		const value = await read();
		value.count++;
		return value.count;
	}
	export async function attempt(fail: () => Promise<void>) {
		try {
			await fail();
			return 'resolved';
		} catch (error) {
			return \`\${(error as Error).name}: \${(error as Error).message}\`;
		}
	}
	export async function examine(fail: () => Promise<void>) {
		try {
			await fail();
			return 'resolved';
		} catch (error) {
			return [(error as Error).name, (error as { code?: number }).code];
		}
	}
	export function keep(callback: () => Promise<unknown>) {
		kept = callback;
	}
	export async function callKept() {
		try {
			await kept!();
			return 'called';
		} catch (error) {
			return (error as Error).message;
		}
	}
	export async function held(read: () => Promise<ArrayBuffer>, context: WorkerCallContext) {
		try {
			await read();
			log.push('received');
		} finally {
			log.push('cleanup');
		}
	}
	// Calls back without waiting for the answer, which \`delivered\` reports.
	export function notify(send: () => Promise<string>, context: WorkerCallContext) {
		sent = send().catch((error) => (error as Error).message);
	}
	export function delivered() {
		return sent;
	}
	// Moves the buffer it returns, after a moment.
	export async function make(context: WorkerCallContext) {
		await new Promise((resolve) => setTimeout(resolve, 10));
		made = new ArrayBuffer(8);
		return transfer(made, [made]);
	}
	export function madeSize() {
		return made?.byteLength;
	}
	export async function watch(onAbort: () => Promise<void>, context: WorkerCallContext) {
		if (!context.signal.aborted) {
			await new Promise((resolve) => context.signal.addEventListener('abort', resolve));
		}
		try {
			await onAbort();
			log.push('called');
		} catch (error) {
			log.push((error as Error).message);
		}
	}
	export async function* labels(count: number, label: (row: number) => Promise<string>) {
		for (let row = 0; row < count; row++) yield await label(row);
	}
	export async function* ticks(onStop: () => Promise<void>, context: WorkerCallContext) {
		try {
			for (;;) yield context.signal.aborted;
		} finally {
			try {
				await onStop();
				log.push('called');
			} catch (error) {
				log.push((error as Error).message);
			}
		}
	}
	export const pooledSum = pooled(sum);
}

import {
	attempt,
	callKept,
	delivered,
	edit,
	events,
	examine,
	held,
	keep,
	labels,
	madeSize,
	make,
	notify,
	pooledSum,
	sum,
	ticks,
	watch,
} from 'worker';

export const api = {
	attempt,
	callKept,
	delivered,
	edit,
	events,
	examine,
	held,
	keep,
	labels,
	madeSize,
	make,
	notify,
	pooledSum,
	sum,
	ticks,
	watch,
};
`;

interface CallbackApi {
	held(read: () => Promise<ArrayBuffer>, options: { signal: AbortSignal }): Promise<void>;
	events(): Promise<string[]>;
	sum(rows: number[], score: (row: number) => unknown): Promise<number>;
	edit(read: () => unknown): Promise<number>;
	attempt(fail: () => unknown): Promise<string>;
	examine(fail: () => unknown): Promise<unknown>;
	keep(callback: () => unknown): Promise<void>;
	callKept(): Promise<string>;
	watch(onAbort: () => unknown, options: { signal: AbortSignal }): Promise<void>;
	notify(send: () => unknown, options: { signal: AbortSignal }): Promise<void>;
	delivered(): Promise<string>;
	make(options: { signal: AbortSignal }): Promise<ArrayBuffer>;
	madeSize(): Promise<number | undefined>;
	labels(count: number, label: (row: number) => unknown): Stream;
	ticks(onStop: () => unknown, options: { signal: AbortSignal }): Stream;
	pooledSum(rows: number[], score: (row: number) => unknown): Promise<number>;
}

/** How a worker calls back a page's function, the same in the browser and on the server. */
async function expectCallbacks(api: CallbackApi) {
	// The worker awaits each result, and the page's function may return one at
	// once or a promise of it.
	const seen: number[] = [];
	expect(
		await api.sum([1, 2, 3], (row) => {
			seen.push(row);
			return row * 10;
		}),
	).toBe(60);
	expect(seen).toEqual([1, 2, 3]);
	expect(await api.sum([4], async (row) => row + 1)).toBe(5);
	// The worker gets a copy of the result.
	const shared = { count: 1 };
	expect(await api.edit(() => shared)).toBe(2);
	expect(shared.count).toBe(1);
	// A function that throws rejects in the worker with the error's name and message.
	expect(
		await api.attempt(() => {
			throw new TypeError('no');
		}),
	).toBe('TypeError: no');
	// It is a copy, as any value the page sends is: the error's own fields stay behind.
	expect(
		await api.examine(() => {
			throw Object.assign(new TypeError('no'), { code: 1 });
		}),
	).toEqual(['TypeError', undefined]);
	// A generator calls back while it runs.
	expect(await drain(api.labels(2, (row) => `row ${row}`))).toEqual(['row 0', 'row 1']);
	// Once the call has returned, calling back rejects, naming the export.
	await api.keep(() => 'late');
	expect(await api.callKept()).toBe(
		'Worker function `keep` called back the page after it returned.',
	);
	// Once the page has aborted the call, it rejects with the abort reason, and
	// the page's function does not run. The call rejects at once, though the
	// export carries on and returns.
	const controller = new AbortController();
	let called = false;
	const watching = api.watch(
		() => {
			called = true;
		},
		{ signal: controller.signal },
	);
	controller.abort(new Error('stopped'));
	await expect(watching).rejects.toThrow('stopped');
	await vi.waitFor(async () => expect(await api.events()).toEqual(['stopped']));
	expect(called).toBe(false);
	// So does a generator's `finally` block, which an abort runs.
	const stopping = new AbortController();
	const ticks = api.ticks(
		() => {
			called = true;
		},
		{ signal: stopping.signal },
	);
	expect(await ticks.next()).toEqual({ value: false, done: false });
	stopping.abort(new Error('halted'));
	await vi.waitFor(async () => expect(await api.events()).toEqual(['halted']));
	expect(called).toBe(false);
	// A pending callback must not hold up cleanup or transfer a late answer.
	const started = Promise.withResolvers<void>();
	const answer = Promise.withResolvers<ArrayBuffer>();
	const cancel = new AbortController();
	const bytes = new ArrayBuffer(8);
	const pending = api
		.held(
			() => {
				started.resolve();
				return answer.promise;
			},
			{ signal: cancel.signal },
		)
		.catch((error) => error.message);
	await started.promise;
	cancel.abort(new Error('cancelled'));
	try {
		await vi.waitFor(async () => expect(await api.events()).toEqual(['cleanup']));
	} finally {
		answer.resolve(transfer(bytes, [bytes]));
	}
	expect(await pending).toBe('cancelled');
	expect(await api.events()).toEqual([]);
	expect(bytes.byteLength).toBe(8);
	// A discarded transfer must not mark the next ordinary copy.
	await api.held(() => Promise.resolve(bytes), { signal: new AbortController().signal });
	expect(bytes.byteLength).toBe(8);
	expect(await api.events()).toEqual(['received', 'cleanup']);
	// The same buffer still moves when no cancellation occurs.
	await api.held(() => Promise.resolve(transfer(bytes, [bytes])), {
		signal: new AbortController().signal,
	});
	expect(await api.events()).toEqual(['received', 'cleanup']);
	expect(bytes.byteLength).toBe(0);
	// Aborting after the call has returned leaves an answer on its way alone.
	const reply = Promise.withResolvers<string>();
	const later = new AbortController();
	await api.notify(() => reply.promise, { signal: later.signal });
	later.abort(new Error('too late'));
	reply.resolve('answered');
	expect(await api.delivered()).toBe('answered');
	// An abort that comes after the export has returned, while its call has yet
	// to settle, still cancels the callbacks waiting on the page. On the server
	// that window lasts only the few microtasks the call takes to settle, so the
	// abort comes two microtasks after the page is called back.
	const unsettled = new AbortController();
	const unsent = Promise.withResolvers<ArrayBuffer>();
	const settling = api.notify(
		() => {
			queueMicrotask(() => queueMicrotask(() => unsettled.abort(new Error('unsettled'))));
			return unsent.promise;
		},
		{ signal: unsettled.signal },
	);
	await expect(settling).rejects.toThrow('unsettled');
	const kept = new ArrayBuffer(8);
	unsent.resolve(transfer(kept, [kept]));
	expect(await api.delivered()).toBe('unsettled');
	expect(kept.byteLength).toBe(8);
	// Its discarded transfer must not mark the next ordinary copy either.
	await api.held(() => Promise.resolve(kept), { signal: new AbortController().signal });
	expect(kept.byteLength).toBe(8);
	expect(await api.events()).toEqual(['received', 'cleanup']);
	// An aborted call's export still moves the buffers it returns, though the
	// page has stopped listening.
	const making = new AbortController();
	const made = api.make({ signal: making.signal });
	making.abort(new Error('unwanted'));
	await expect(made).rejects.toThrow('unwanted');
	await vi.waitFor(async () => expect(await api.madeSize()).toBe(0));
	// Only an argument itself calls back: a function inside one still cannot be copied.
	await expect(api.sum([1], [() => 1] as never)).rejects.toMatchObject({
		name: 'DataCloneError',
		message: expect.stringContaining('Worker function `sum`'),
	});
	// That fails the call at once, so aborting it next changes nothing.
	const refused = new AbortController();
	const uncopied = api.held([() => 1] as never, { signal: refused.signal });
	refused.abort(new Error('refused'));
	await expect(uncopied).rejects.toMatchObject({ name: 'DataCloneError' });
}

async function drain(stream: Stream) {
	const values: unknown[] = [];
	for await (const value of stream) values.push(value);
	return values;
}

type WorkerBlock = Awaited<
	ReturnType<NonNullable<Parameters<typeof workerRpc.serveWorkerCalls>[1]>>
>;

/** A page's host worker on this thread, which reaches `serveWorkerCalls` over a channel. */
class ChannelWorker {
	static started: ChannelWorker[] = [];
	static block: WorkerBlock;
	port: MessagePort;
	constructor() {
		ChannelWorker.started.push(this);
		const { port1, port2 } = new MessageChannel();
		this.port = port1;
		workerRpc.serveWorkerCalls(
			{
				addEventListener(type, listener) {
					port2.addEventListener(type, listener);
					port2.start();
				},
				postMessage: (message, transfer) => port2.postMessage(message, transfer),
			},
			async () => ChannelWorker.block,
		);
	}
	addEventListener(type: string, listener: (event: MessageEvent) => void) {
		if (type !== 'message') return;
		this.port.addEventListener('message', listener);
		this.port.start();
	}
	postMessage(message: unknown, transfer: Transferable[]) {
		this.port.postMessage(message, transfer);
	}
	terminate() {
		this.port.close();
	}
}

/** A file's page module, calling the real worker runtime on this thread. */
function loadPage<Api>(source: string): Api {
	ChannelWorker.started = [];
	ChannelWorker.block = evaluateCompiledFixtureCode(
		compileWorkerChunk(source, id).code,
		id,
		'client',
		{
			'octane/worker': octaneWorker,
		},
	);
	vi.stubGlobal('Worker', ChannelWorker);
	vi.stubGlobal('navigator', { hardwareConcurrency: 4 });
	return loadCompiledFixtureSource<{ api: Api }>(source, {
		id,
		mode: 'client',
		runtimeModules: {
			'octane/internal/worker-rpc': workerRpc,
			'./App.tsrx?octane-worker-url': { default: '/App.worker.js' },
		},
	}).api;
}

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
			['https://app.test/App.worker.js', 'call', [{ fn: expect.any(Function) }]],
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

	it('marks pooled exports in the page’s calls, however the block wraps them', () => {
		const workerCall = vi.fn(() => Promise.resolve(null));
		loadCompiledFixtureSource(pooledSource, {
			id,
			mode: 'client',
			runtimeModules: {
				'octane/internal/worker-rpc': { __workerCall: workerCall },
				'./App.tsrx?octane-worker-url': { default: '/App.worker.js' },
			},
		});
		expect(workerCall.mock.calls).toEqual([
			['/App.worker.js', 'double', [1], -1, true],
			['/App.worker.js', 'triple', [1], -1, true],
			['/App.worker.js', 'scaled', [1], -1, true],
			// An alias of a pooled function is pooled; the function it wraps is not.
			['/App.worker.js', 'twice', [1], -1, true],
			['/App.worker.js', 'scale', [1]],
			['/App.worker.js', 'measure', [expect.any(ArrayBuffer), {}], 1, true],
		]);
		// Only `octane/worker`'s `pooled` marks a function.
		expect(() =>
			compile(
				`module worker {
	const pooled = (fn: () => number) => fn;
	export const one = pooled(() => 1);
}
`,
				id,
				{ mode: 'client' },
			),
		).toThrow(expect.objectContaining({ code: 'OCTANE_WORKER_MODULE_EXPORT' }));
	});

	it('runs pooled exports as the functions they wrap, in the worker and on the server', async () => {
		const chunk = compileWorkerChunk(pooledSource, id);
		const exports = evaluateCompiledFixtureCode<{
			double: (value: number) => number;
			twice: unknown;
		}>(chunk.code, id, 'client', { 'octane/worker': octaneWorker });
		expect(exports.double(2)).toBe(4);
		expect(exports.twice).toBe(exports.double);
		const server = loadCompiledFixtureSource<{ results: Promise<number[]> }>(pooledSource, {
			id,
			mode: 'server',
			runtimeModules: { 'octane/worker': octaneWorker },
		});
		await expect(server.results).resolves.toEqual([2, 3, 2, 2, 2, 2]);
	});

	it('runs pooled calls on the least busy worker, up to one per spare core, and other calls on the first', async () => {
		FakeWorker.started = [];
		vi.stubGlobal('Worker', FakeWorker);
		vi.stubGlobal('navigator', { hardwareConcurrency: 4 });
		const outcomes: Record<string, string> = {};
		const call = (name: string, pooled: boolean, args: unknown[] = [], context = -1) =>
			workerRpc.__workerCall('/App.worker.js', name, args, context, pooled).then(
				(value) => (outcomes[name] = `resolved ${value}`),
				(error) => (outcomes[name] = error.message),
			);
		try {
			call('state', false);
			call('first', true);
			call('second', true);
			// Three workers for four cores, all busy: the least busy is the first.
			call('third', true);
			call('more state', false);
			const [home, one, two] = FakeWorker.started;
			expect(FakeWorker.started).toHaveLength(3);
			expect(home!.names).toEqual(['state', 'third', 'more state']);
			expect(one!.names).toEqual(['first']);
			expect(two!.names).toEqual(['second']);

			one!.reply('first', 1);
			await Promise.resolve();
			expect(outcomes['first']).toBe('resolved 1');
			const controller = new AbortController();
			const progress: number[] = [];
			const options = {
				signal: controller.signal,
				onProgress: (value: number) => progress.push(value),
			};
			call('fourth', true, [options], 0);
			expect(one!.names).toEqual(['first', 'fourth']);
			// Aborting rejects at once and tells the worker running the call.
			controller.abort(new Error('aborted'));
			await Promise.resolve();
			expect(outcomes['fourth']).toBe('aborted');
			expect(one!.posted.at(-1)).toEqual(expect.any(Number));

			// A worker that stops fails only its own calls.
			two!.stop();
			await Promise.resolve();
			expect(two!.terminated).toBe(true);
			expect(outcomes['second']).toBe(
				'Worker function `second` did not return: the worker stopped.',
			);
			expect(outcomes['third']).toBeUndefined();
			// A worker runs an aborted call until it returns, so the next pooled call
			// starts another worker rather than wait behind it.
			call('fifth', true);
			expect(FakeWorker.started).toHaveLength(4);
			expect(FakeWorker.started[3]!.names).toEqual(['fifth']);
			// Once it returns, that worker takes the next pooled call, and the page
			// hears nothing more from the aborted call.
			one!.reply('fourth', 0.5, PROGRESS);
			one!.reply('fourth', 4);
			await Promise.resolve();
			expect(progress).toEqual([]);
			expect(outcomes['fourth']).toBe('aborted');
			call('sixth', true);
			expect(one!.names).toEqual(['first', 'fourth', 'sixth']);

			workerRpc.__restartWorker();
			await Promise.resolve();
			expect(FakeWorker.started.every((worker) => worker === two || worker.terminated)).toBe(true);
			expect(outcomes['more state']).toBe(
				'Worker function `more state` did not return: the worker restarted.',
			);
		} finally {
			workerRpc.__restartWorker();
			vi.unstubAllGlobals();
		}
	});

	it('starts each worker at the URL the bundler serves the host from', async () => {
		FakeWorker.started = [];
		vi.stubGlobal('Worker', FakeWorker);
		vi.stubGlobal('navigator', { hardwareConcurrency: 4 });
		const settled = (name: string, pooled = false) =>
			workerRpc.__workerCall('/App.worker.js', name, [], -1, pooled).catch(() => {});
		try {
			settled('first');
			expect(FakeWorker.started.map((worker) => worker.url)).toEqual([WORKER_HOST_PATH]);
			workerRpc.__restartWorker();
			// An app under a base path: its `?octane-worker-url` modules name the host.
			workerRpc.__setWorkerHost('/app/_octane/worker.js');
			settled('second');
			settled('third', true);
			expect(FakeWorker.started.slice(1).map((worker) => worker.url)).toEqual([
				'/app/_octane/worker.js',
				'/app/_octane/worker.js',
			]);
		} finally {
			workerRpc.__restartWorker();
			workerRpc.__setWorkerHost(WORKER_HOST_PATH);
			vi.unstubAllGlobals();
		}
	});

	it('starts a host on another origin from a bootstrap of the page’s own, in a page or a worker', async () => {
		FakeWorker.started = [];
		vi.stubGlobal('Worker', FakeWorker);
		vi.stubGlobal('navigator', { hardwareConcurrency: 4 });
		const blobs = new Map<string, Blob>();
		const createObjectURL = URL.createObjectURL;
		URL.createObjectURL = (blob: Blob) => {
			const url = `blob:${location.origin}/${blobs.size}`;
			blobs.set(url, blob);
			return url;
		};
		// What the next worker starts from: the host's URL, or a bootstrap's code.
		const started = () => {
			workerRpc.__workerCall('/App.worker.js', 'f', []).catch(() => {});
			const { url } = FakeWorker.started.at(-1)!;
			workerRpc.__restartWorker();
			return blobs.get(url)?.text() ?? url;
		};
		const cdn = 'https://cdn.example/app/_octane/worker.js';
		try {
			workerRpc.__setCrossOriginWorkerHost(`${location.origin}/app/_octane/worker.js`);
			expect(await started()).toBe(`${location.origin}/app/_octane/worker.js`);
			workerRpc.__setCrossOriginWorkerHost(cdn);
			expect(await started()).toBe(`import "${cdn}";`);
			// Every file that calls a worker sets the host, and shares one bootstrap.
			workerRpc.__setWorkerHost(WORKER_HOST_PATH);
			workerRpc.__setCrossOriginWorkerHost(cdn);
			expect(await started()).toBe(`import "${cdn}";`);
			expect(blobs.size).toBe(1);
			// A block that imports another file's calls sets it in a worker, which
			// has no document, and which a bootstrap started at a `blob:` URL.
			const { origin, protocol } = location;
			vi.stubGlobal('document', undefined);
			vi.stubGlobal('location', { href: `blob:${origin}/worker`, origin, protocol: 'blob:' });
			workerRpc.__setCrossOriginWorkerHost('app/_octane/worker.js');
			expect(await started()).toBe('app/_octane/worker.js');
			workerRpc.__setCrossOriginWorkerHost('//cdn.example/other/_octane/worker.js');
			expect(await started()).toBe(`import "${protocol}//cdn.example/other/_octane/worker.js";`);
			// A worker with an opaque origin, such as a sandboxed page's, starts the
			// host from the URL it was given.
			vi.stubGlobal('location', { href: 'blob:null/worker', origin: 'null', protocol: 'blob:' });
			workerRpc.__setCrossOriginWorkerHost(cdn);
			expect(await started()).toBe(cdn);
		} finally {
			URL.createObjectURL = createObjectURL;
			workerRpc.__restartWorker();
			workerRpc.__setWorkerHost(WORKER_HOST_PATH);
			vi.unstubAllGlobals();
		}
	});

	it('calls back the page’s function arguments while the call runs, on the call’s worker', async () => {
		const api = loadPage<CallbackApi>(callbackSource);
		try {
			await expectCallbacks(api);
			// A pooled call on another worker calls back through that worker.
			let answer!: (value: number) => void;
			const first = api.pooledSum([1], () => new Promise<number>((resolve) => (answer = resolve)));
			expect(await api.pooledSum([2], (row) => row)).toBe(2);
			expect(ChannelWorker.started).toHaveLength(2);
			answer(1);
			expect(await first).toBe(1);
			// A worker that has stopped takes no late answer, so the page keeps the
			// buffer it marked, and a later copy of it does not move it.
			const asked = Promise.withResolvers<void>();
			const late = Promise.withResolvers<ArrayBuffer>();
			const stopped = api
				.held(
					() => {
						asked.resolve();
						return late.promise;
					},
					{ signal: new AbortController().signal },
				)
				.catch((error) => error.message);
			await asked.promise;
			workerRpc.__restartWorker();
			expect(await stopped).toBe('Worker function `held` did not return: the worker restarted.');
			const bytes = new ArrayBuffer(8);
			late.resolve(transfer(bytes, [bytes]));
			await new Promise((resolve) => setTimeout(resolve));
			expect(bytes.byteLength).toBe(8);
			await api.held(() => Promise.resolve(bytes), { signal: new AbortController().signal });
			expect(bytes.byteLength).toBe(8);
		} finally {
			workerRpc.__restartWorker();
			vi.unstubAllGlobals();
		}
	});

	it('calls back function arguments on the server with a browser call’s contract', async () => {
		const { api } = loadCompiledFixtureSource<{ api: CallbackApi }>(callbackSource, {
			id,
			mode: 'server',
			runtimeModules: { 'octane/worker': octaneWorker },
		});
		await expectCallbacks(api);
	});

	it('returns a worker generator’s values as the page asks for them', async () => {
		const api = loadPage<StreamApi>(streamSource);
		try {
			// Like a generator, the call runs nothing until the first step, which
			// runs it to its first yield.
			const lazy = api.lazy();
			expect(await api.events()).toEqual([]);
			expect(await lazy.next()).toEqual({ value: 1, done: false });
			expect(await api.events()).toEqual(['lazy started']);
			// One stopped before its first step never runs.
			const unstarted = api.lazy();
			expect(await unstarted.return(5)).toEqual({ value: 5, done: true });
			expect(await unstarted.next()).toEqual({ value: undefined, done: true });
			expect(await api.events()).toEqual([]);

			expect(await drain(api.count(3))).toEqual([1, 2, 3]);
			// The return value ends the stream, which then stays done.
			const counted = api.count(0);
			expect(await counted.next()).toEqual({ value: 'counted', done: true });
			expect(await counted.next()).toEqual({ value: undefined, done: true });

			// next(value) reaches the yield, and return() and break run `finally`.
			const echo = api.echo('hi');
			expect(await echo.next()).toEqual({ value: 'hi', done: false });
			expect(await echo.next('there')).toEqual({ value: 'got there', done: false });
			expect(await echo.return('bye')).toEqual({ value: 'bye', done: true });
			for await (const value of api.echo('loop')) {
				expect(value).toBe('loop');
				break;
			}
			expect(await api.events()).toEqual(['echo finally', 'echo finally']);
			// So does throw().
			const thrown = api.echo('x');
			await thrown.next();
			await expect(thrown.throw(new Error('stop'))).rejects.toThrow('stop');
			expect(await api.events()).toEqual(['echo finally']);

			// An error ends the stream.
			const failing = api.failing();
			expect(await failing.next()).toEqual({ value: 1, done: false });
			await expect(failing.next()).rejects.toThrow('broke');
			expect(await failing.next()).toEqual({ value: undefined, done: true });

			// A yielded value moves the buffers `transfer` marks.
			const [buffer] = (await drain(api.bytes(4))) as ArrayBuffer[];
			expect(buffer!.byteLength).toBe(4);
			expect(await api.events()).toEqual(['sent 0']);
		} finally {
			workerRpc.__restartWorker();
			vi.unstubAllGlobals();
		}
	});

	it('stops a worker generator the page aborts, and keeps its worker busy until it ends', async () => {
		const api = loadPage<StreamApi>(streamSource);
		try {
			await expectEarlyEnds(api);

			// A pooled stream keeps its worker busy until it ends, so another
			// pooled call starts a second worker.
			const first = api.pooledCount(2);
			expect(await first.next()).toEqual({ value: 1, done: false });
			expect(await drain(api.pooledCount(1))).toEqual([1]);
			expect(ChannelWorker.started).toHaveLength(2);
			expect(await drain(first)).toEqual([2]);
			expect(await drain(api.pooledCount(1))).toEqual([1]);
			expect(ChannelWorker.started).toHaveLength(2);
		} finally {
			workerRpc.__restartWorker();
			vi.unstubAllGlobals();
		}
	});

	it('iterates worker generators on the server with a browser stream’s contract', async () => {
		const { api } = loadCompiledFixtureSource<{ api: StreamApi }>(streamSource, {
			id,
			mode: 'server',
			runtimeModules: { 'octane/worker': octaneWorker },
		});
		const unstarted = api.lazy();
		expect(await unstarted.return(5)).toEqual({ value: 5, done: true });
		expect(await drain(api.count(3))).toEqual([1, 2, 3]);
		const echo = api.echo('hi');
		expect(await echo.next()).toEqual({ value: 'hi', done: false });
		expect(await echo.next('there')).toEqual({ value: 'got there', done: false });
		expect(await echo.return('bye')).toEqual({ value: 'bye', done: true });
		const [buffer] = (await drain(api.bytes(4))) as ArrayBuffer[];
		expect(buffer!.byteLength).toBe(4);
		expect(await api.events()).toEqual(['echo finally', 'sent 0']);
		await expectEarlyEnds(api);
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
		// A function inside an argument cannot be cloned, so the call fails as it would in a browser,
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

	const prerendered = (App: Seeded['App'], props: object) => prerender(App, props);
	it.each([
		['a prerendered page', prerendered, 'tally(props.words)'],
		['a resolved call', prerendered, 'Promise.resolve(tally(props.words))'],
		[
			'a resolved derived call',
			prerendered,
			'Promise.resolve(tally(props.words).then((result) => ({ ...result })))',
		],
		[
			'a streamed boundary',
			(App: Seeded['App'], props: object) => collectReadableStream(App, props),
			'tally(props.words)',
		],
		// A promise derived from the call must seed its value intact too.
		[
			'a call wrapped before use()',
			prerendered,
			'tally(props.words).then((result) => ({ ...result }))',
		],
	])(
		'hydrates %s with the server’s worker results, without calling the worker',
		async (_name, render, call) => {
			const server = loadCompiledFixtureSource<Seeded>(seededSource(call), {
				id,
				mode: 'server',
				compileOptions: { hmr: false, dev: false },
			});
			const client = loadCompiledFixtureSource<Seeded>(seededSource(call), {
				id,
				mode: 'client',
				compileOptions: { hmr: false, dev: process.env['OCTANE_TEST_COMPILE_MODE'] !== 'prod' },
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

// A file with both worker blocks. The shared block's module state exists once,
// in the one worker every tab shares; `log` lets a test see it from any tab.
const sharedSource = `
module worker {
	export function square(value: number) {
		return value * value;
	}
}

module sharedWorker {
	import type { WorkerCallContext } from 'octane/worker';

	let count = 0;
	const held = new Map<string, (value: string) => void>();
	const log: string[] = [];
	(globalThis as { sharedBlockLoaded?: boolean }).sharedBlockLoaded = true;

	export function next() {
		return ++count;
	}
	export function hold(key: string, context: WorkerCallContext) {
		return new Promise((resolve, reject) => {
			held.set(key, resolve);
			context.signal.addEventListener('abort', () => {
				log.push(\`aborted \${key}\`);
				reject(context.signal.reason);
			});
		});
	}
	export function release(key: string, value: string) {
		held.get(key)?.(value);
	}
	export function seen() {
		return [...held.keys(), ...log];
	}
	// What the call sees of an abort before it awaits.
	export function check(context: WorkerCallContext) {
		log.push(\`checked \${context.aborted}\`);
	}
	export async function ask(question: (value: number) => Promise<number>) {
		return (await question(2)) + 1;
	}
	export async function* ticks(to: number) {
		for (let i = 1; i <= to; i++) yield i;
	}
}

import { square } from 'worker';
import { ask, check, hold, next, release, seen, ticks } from 'sharedWorker';
export const api = { square, next, hold, release, seen, check, ask, ticks };
`;

/** The shared block as its worker loads it. */
const sharedBlock = () =>
	evaluateCompiledFixtureCode<WorkerBlock>(
		compileWorkerChunk(sharedSource, id, 'sharedWorker').code,
		id,
		'client',
		{},
	);

interface SharedApi {
	square(value: number): Promise<number>;
	next(): Promise<number>;
	hold(key: string, options?: { signal?: AbortSignal }): Promise<string>;
	release(key: string, value: string): Promise<void>;
	seen(): Promise<string[]>;
	check(options?: { signal?: AbortSignal }): Promise<void>;
	ask(question: (value: number) => number): Promise<number>;
	ticks(to: number): Stream;
}

/**
 * Web Locks for the test's tabs and workers, which share this thread. The test
 * ends a holder as a browser does once the tab or worker holding it has gone.
 */
class Locks {
	held = new Map<string, () => void>();
	waiting = new Map<string, (() => void)[]>();
	request(name: string, ...rest: unknown[]): Promise<unknown> {
		const callback = rest.pop() as () => unknown;
		const signal = (rest[0] as { signal?: AbortSignal } | undefined)?.signal;
		return new Promise((resolve, reject) => {
			if (signal?.aborted) return reject(signal.reason);
			const queue = this.waiting.get(name) ?? [];
			this.waiting.set(name, queue);
			const abort = () => {
				queue.splice(queue.indexOf(grant), 1);
				reject(signal!.reason);
			};
			const grant = () => {
				signal?.removeEventListener('abort', abort);
				const release = () => {
					if (this.held.get(name) !== release) return;
					this.held.delete(name);
					queue.shift()?.();
				};
				this.held.set(name, release);
				Promise.resolve().then(callback).then(resolve, reject).finally(release);
			};
			if (!this.held.has(name)) grant();
			else {
				queue.push(grant);
				signal?.addEventListener('abort', abort);
			}
		});
	}
	/** The newest lock held under `prefix`. */
	newest(prefix: string) {
		return [...this.held.keys()].filter((name) => name.startsWith(prefix)).at(-1)!;
	}
	end(name: string) {
		this.held.get(name)?.();
	}
}

type SharedScope = Parameters<typeof workerRpc.serveSharedWorkerCalls>[0];

/**
 * The page's SharedWorker on this thread: every one of a URL and name joins one
 * host, serving the block with `serveSharedWorkerCalls` over a channel per tab,
 * until that host closes or the test ends it. A URL in `runs` runs that instead,
 * as the data worker does.
 */
class FakeSharedWorker {
	static started: [string, unknown][] = [];
	static hosts = new Map<string, { connect(port: MessagePort): void; end(): void }>();
	static locks: Locks;
	static runs = new Map<string, (scope: SharedScope, block: WorkerBlock) => void>();
	port: MessagePort;
	constructor(url: string, options: { name: string }) {
		FakeSharedWorker.started.push([url, options]);
		const key = `${url} ${options.name}`;
		let host = FakeSharedWorker.hosts.get(key);
		if (host === undefined) {
			const connects: ((event: unknown) => void)[] = [];
			const before = new Set(FakeSharedWorker.locks.held.keys());
			const end = () => {
				FakeSharedWorker.hosts.delete(key);
				// A worker that has gone releases its lock.
				for (const name of FakeSharedWorker.locks.held.keys())
					if (name.startsWith('octane-shared-worker:') && !before.has(name))
						FakeSharedWorker.locks.end(name);
			};
			host = {
				connect: (port) => connects.forEach((listener) => listener({ ports: [port] })),
				end,
			};
			const run =
				FakeSharedWorker.runs.get(url) ??
				((scope, block) => workerRpc.serveSharedWorkerCalls(scope, async () => block));
			run(
				{
					onconnect: null,
					addEventListener(type: string, listener: (event: MessageEvent) => void) {
						if (type === 'connect') connects.push(listener as (event: unknown) => void);
					},
					postMessage() {},
					close: end,
				} as SharedScope,
				sharedBlock(),
			);
			FakeSharedWorker.hosts.set(key, host);
		}
		const { port1, port2 } = new MessageChannel();
		this.port = port1;
		host.connect(port2);
	}
	addEventListener() {}
}

/** Opens a tab: the file's page module, on a runtime of its own. */
async function openTab() {
	vi.resetModules();
	const rpc = await import('../src/internal/worker-rpc.js');
	const { sharedWorkerScope } = await import('../src/worker.js');
	const { api } = loadCompiledFixtureSource<{ api: SharedApi }>(sharedSource, {
		id,
		mode: 'client',
		runtimeModules: {
			'octane/internal/worker-rpc': rpc,
			'./App.tsrx?octane-worker-url': { default: '/App.worker.js' },
			'./App.tsrx?octane-shared-worker-url': { default: 'App.tsrx' },
		},
	});
	return { ...api, rpc, sharedWorkerScope };
}

function shareWorkers() {
	FakeSharedWorker.started = [];
	FakeSharedWorker.hosts.clear();
	FakeSharedWorker.runs.clear();
	FakeSharedWorker.locks = new Locks();
	vi.stubGlobal('SharedWorker', FakeSharedWorker);
	vi.stubGlobal('navigator', { hardwareConcurrency: 4, locks: FakeSharedWorker.locks });
	return FakeSharedWorker.locks;
}

type Tab = Awaited<ReturnType<typeof openTab>>;

/** Two new tabs' calls share ids, yet each tab's aborts, callbacks and streams reach only its own. */
async function expectCallsTheirOwn(a: Tab, b: Tab) {
	// Each tab's first call has the same id.
	const controller = new AbortController();
	const first = a.hold('a', { signal: controller.signal });
	const second = b.hold('b');
	await vi.waitFor(async () => expect(await b.seen()).toEqual(['a', 'b']));
	controller.abort();
	await expect(first).rejects.toMatchObject({ name: 'AbortError' });
	// Tabs' ports keep no order between them, so the abort lands in its own time.
	await vi.waitFor(async () => expect(await b.seen()).toEqual(['a', 'b', 'aborted a']));
	await b.release('b', 'kept');
	expect(await second).toBe('kept');
	const [asked, answered] = await Promise.all([
		a.ask((value) => value * 10),
		b.ask((value) => value + 1),
	]);
	expect([asked, answered]).toEqual([21, 4]);
	expect(await Promise.all([drain(a.ticks(2)), drain(b.ticks(3))])).toEqual([
		[1, 2],
		[1, 2, 3],
	]);
}

const PAGE_LOCK = 'octane-shared-worker-page:';
const stopped = (name: string, reason: string) =>
	`Worker function \`${name}\` did not return: ${reason}.`;

describe('module sharedWorker', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		delete (globalThis as { sharedBlockLoaded?: boolean }).sharedBlockLoaded;
	});

	it('sends page calls to the shared worker, and a file’s worker block calls to its own', () => {
		const workerCall = vi.fn(() => Promise.resolve(null));
		const sharedCall = vi.fn(() => Promise.resolve(null));
		const sharedStream = vi.fn();
		const { api } = loadCompiledFixtureSource<{ api: SharedApi }>(sharedSource, {
			id,
			mode: 'client',
			runtimeModules: {
				'octane/internal/worker-rpc': {
					__workerCall: workerCall,
					__sharedWorkerCall: sharedCall,
					__sharedWorkerStream: sharedStream,
				},
				'./App.tsrx?octane-worker-url': { default: '/App.worker.js' },
				'./App.tsrx?octane-shared-worker-url': { default: '/App.shared.js' },
			},
		});
		void api.square(2);
		void api.next();
		void api.hold('a', {});
		api.ticks(3);
		expect(workerCall.mock.calls).toEqual([['/App.worker.js', 'square', [2]]]);
		// An export with a WorkerCallContext also gets its position.
		expect(sharedCall.mock.calls).toEqual([
			['/App.shared.js', 'next', []],
			['/App.shared.js', 'hold', ['a', {}], 1],
		]);
		expect(sharedStream.mock.calls).toEqual([['/App.shared.js', 'ticks', [3]]]);
	});

	it('builds the shared worker’s code from its block alone', async () => {
		const block = sharedBlock();
		expect(Object.keys(block).sort()).toEqual([
			'ask',
			'check',
			'hold',
			'next',
			'release',
			'seen',
			'ticks',
		]);
	});

	it('runs every tab’s calls in one worker, so the block’s state is shared', async () => {
		shareWorkers();
		const [a, b] = [await openTab(), await openTab()];
		const counts = [];
		for (const tab of [a, a, b, a, b]) counts.push(await tab.next());
		expect(counts).toEqual([1, 2, 3, 4, 5]);
		expect(FakeSharedWorker.started).toEqual([
			[SHARED_WORKER_HOST_PATH, { type: 'module', name: 'octane-shared-worker' }],
			[SHARED_WORKER_HOST_PATH, { type: 'module', name: 'octane-shared-worker' }],
		]);
		// A file's `module worker` block still runs in the tab's own worker.
		vi.stubGlobal('Worker', ChannelWorker);
		ChannelWorker.block = evaluateCompiledFixtureCode(
			compileWorkerChunk(sharedSource, id).code,
			id,
			'client',
			{},
		);
		expect(await a.square(3)).toBe(9);
	});

	it('keeps each tab’s calls, aborts, callbacks and streams its own, though their ids repeat', async () => {
		shareWorkers();
		await expectCallsTheirOwn(await openTab(), await openTab());
	});

	it('ends a closed tab’s calls in the worker, and leaves it to the other tabs', async () => {
		const locks = shareWorkers();
		const a = await openTab();
		expect(await a.next()).toBe(1);
		const tabA = locks.newest(PAGE_LOCK);
		const b = await openTab();
		expect(await b.next()).toBe(2);
		// The tab's page is still here to hear the abort, which a closed one would not.
		void a.hold('a').catch(() => {});
		const kept = b.hold('b');
		// Tabs' ports keep no order between them.
		await vi.waitFor(async () => expect((await b.seen()).sort()).toEqual(['a', 'b']));
		// The tab closes: its lock goes, so the worker hears of it and aborts the tab's calls.
		locks.end(tabA);
		await vi.waitFor(async () => expect(await b.seen()).toContain('aborted a'));
		// What the tab sent once it had gone never runs.
		void a.hold('late');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect((await b.seen()).sort()).toEqual(['a', 'aborted a', 'b']);
		await b.release('b', 'kept');
		expect(await kept).toBe('kept');
		// A reopened tab joins the worker, state and all.
		const reopened = await openTab();
		expect(await reopened.next()).toBe(3);
	});

	it('never runs the calls of a tab that leaves before the worker can tell', async () => {
		const locks = shareWorkers();
		const [a, b] = [await openTab(), await openTab()];
		expect(await b.next()).toBe(1);
		// The tab's first call connects it, and it moves to another scope before
		// the worker can hear that it left: the call must not run there.
		const early = a.hold('early');
		a.sharedWorkerScope('alice');
		await expect(early).rejects.toThrow(stopped('hold', 'the shared worker scope changed'));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(await b.seen()).toEqual([]);
		expect(await b.next()).toBe(2);
		// Nor does the tab keep a lock for the worker it left.
		expect([...locks.held.keys()].filter((name) => name.startsWith(PAGE_LOCK))).toHaveLength(1);
	});

	it('runs a shared block’s call to another file’s shared export on the worker they share', async () => {
		shareWorkers();
		const a = await openTab();
		expect(await a.next()).toBe(1);
		// The worker's own call, as a block importing `?octane-shared-worker`
		// makes it there, where no SharedWorker can be started.
		vi.stubGlobal('SharedWorker', undefined);
		const { api } = loadCompiledFixtureSource<{ api: SharedApi }>(sharedSource, {
			id,
			mode: 'client',
			runtimeModules: {
				'octane/internal/worker-rpc': workerRpc,
				'./App.tsrx?octane-worker-url': { default: '/App.worker.js' },
				'./App.tsrx?octane-shared-worker-url': { default: 'App.tsrx' },
			},
		});
		expect(await api.next()).toBe(2);
		expect(await a.next()).toBe(3);
	});

	it.each([
		[
			'takes the tab’s connection and stops before answering it',
			class {
				port = new MessageChannel().port1;
				addEventListener() {}
			},
		],
		[
			'stops, and is started again on the tab’s port by a copy that never had its calls',
			// WebKit starts a stopped worker's code again and connects it to the
			// ports of its tabs, though what a tab sent went to the old copy (#3599).
			class {
				port: MessagePort;
				constructor(url: string, options: { name: string }) {
					const { port1, port2 } = new MessageChannel();
					this.port = port1;
					const copy = new MessageChannel();
					copy.port1.onmessage = (event) => port2.postMessage(event.data);
					FakeSharedWorker.hosts.get(`${url} ${options.name}`)!.connect(copy.port2);
				}
				addEventListener() {}
			},
		],
	])('fails the calls of a worker that %s, once it has had time to answer', async (_, stub) => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		try {
			shareWorkers();
			// A tab whose worker named its lock keeps it past the wait.
			const b = await openTab();
			const kept = b.hold('b');
			await vi.waitFor(async () => expect(await b.seen()).toEqual(['b']));
			vi.stubGlobal('SharedWorker', stub);
			const a = await openTab();
			let outcome: string | undefined;
			void a.hold('a').then(String, (error: Error) => (outcome = error.message));
			// Whatever the worker sends the tab arrives before the wait runs out.
			for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
			await vi.advanceTimersByTimeAsync(29_999);
			expect(outcome).toBeUndefined();
			await vi.advanceTimersByTimeAsync(1);
			expect(outcome).toBe(stopped('hold', 'the shared worker stopped'));
			// The next call starts a worker afresh, and the call that failed never ran.
			vi.stubGlobal('SharedWorker', FakeSharedWorker);
			expect(await a.next()).toBe(1);
			expect(await a.seen()).toEqual(['b']);
			await b.release('b', 'kept');
			expect(await kept).toBe('kept');
		} finally {
			vi.useRealTimers();
		}
	});

	it('fails the calls a lost worker never answers, without sending them again', async () => {
		shareWorkers();
		const [a, b] = [await openTab(), await openTab()];
		expect(await a.next()).toBe(1);
		const lost = [a.hold('a'), b.hold('b')];
		FakeSharedWorker.hosts.values().next().value!.end();
		await expect(lost[0]).rejects.toThrow(stopped('hold', 'the shared worker stopped'));
		await expect(lost[1]).rejects.toThrow(stopped('hold', 'the shared worker stopped'));
		// The next call starts a new worker, which has none of the old one's
		// state and never ran the calls that failed.
		expect(await b.next()).toBe(1);
		expect(await a.seen()).toEqual([]);
	});

	it('moves a tab to its new scope’s worker, where the old one’s replies never reach it', async () => {
		shareWorkers();
		const [a, b] = [await openTab(), await openTab()];
		expect(await a.next()).toBe(1);
		const pending = a.hold('x');
		expect(await b.seen()).toEqual(['x']);
		a.sharedWorkerScope('');
		a.sharedWorkerScope('alice');
		await expect(pending).rejects.toThrow(stopped('hold', 'the shared worker scope changed'));
		expect(await a.next()).toBe(1);
		expect(FakeSharedWorker.started.at(-1)).toEqual([
			SHARED_WORKER_HOST_PATH,
			{ type: 'module', name: 'octane-shared-worker:alice' },
		]);
		// The old worker still serves the other tab, and its late reply goes nowhere.
		await b.release('x', 'late');
		expect(await b.next()).toBe(2);
		expect(await a.seen()).toEqual([]);
	});

	it('closes the worker for every tab when a block’s code changes', async () => {
		shareWorkers();
		const [a, b] = [await openTab(), await openTab()];
		expect(await a.next()).toBe(1);
		const pending = b.hold('b');
		const restarted = a.hold('a');
		a.rpc.__restartSharedWorker();
		await expect(restarted).rejects.toThrow(stopped('hold', 'the worker restarted'));
		await expect(pending).rejects.toThrow(stopped('hold', 'the shared worker stopped'));
		expect(await b.next()).toBe(1);
	});

	it.each([
		['SharedWorker is missing', { locks: new Locks() }, undefined],
		['the page can hold no lock', {}, FakeSharedWorker],
	])('runs the worker as the page’s own where %s', async (_name, navigator, sharedWorker) => {
		vi.stubGlobal('navigator', { hardwareConcurrency: 4, ...navigator });
		vi.stubGlobal('SharedWorker', sharedWorker);
		const started: unknown[] = [];
		vi.stubGlobal(
			'Worker',
			class extends ChannelWorker {
				constructor(url: string, options: unknown) {
					super();
					started.push([url, options]);
				}
			},
		);
		ChannelWorker.block = sharedBlock();
		const [a, b] = [await openTab(), await openTab()];
		expect([await a.next(), await b.next(), await a.next()]).toEqual([1, 2, 3]);
		expect(started).toEqual([
			[SHARED_WORKER_HOST_PATH, { type: 'module', name: 'octane-shared-worker' }],
			[SHARED_WORKER_HOST_PATH, { type: 'module', name: 'octane-shared-worker' }],
		]);
		// The page's own worker shares its memory, so in a cross-origin isolated
		// page a call sees its abort before the worker hears of it.
		vi.stubGlobal('crossOriginIsolated', true);
		const controller = new AbortController();
		const checked = a.check({ signal: controller.signal });
		controller.abort();
		await expect(checked).rejects.toMatchObject({ name: 'AbortError' });
		await vi.waitFor(async () => expect(await a.seen()).toEqual(['checked true']));
	});

	it('never loads a shared block on the server, where its calls reject', async () => {
		const { api } = loadCompiledFixtureSource<{ api: SharedApi }>(sharedSource, {
			id,
			mode: 'server',
		});
		expect((globalThis as { sharedBlockLoaded?: boolean }).sharedBlockLoaded).toBeUndefined();
		const message = 'Shared worker function `next` runs only in the browser.';
		await expect(api.next()).rejects.toThrow(message);
		await expect(api.ticks(1).next()).rejects.toThrow(message.replace('next', 'ticks'));
		// A file's `module worker` block still runs in this process.
		expect(await api.square(3)).toBe(9);
	});
});

// The build's host file, whose name names the blocks it bundled, and another build's.
const BUILT = '/_octane/shared-worker-built.js';
const ANOTHER = '/_octane/shared-worker-another.js';
const fileName = (url: string) => url.slice(url.lastIndexOf('/') + 1);
const DATA_WORKER = { type: 'module', name: 'octane-data:5:alice' };

/**
 * The app's data worker, at DATA_WORKER_PATH. It runs the shared blocks it was
 * built with as `build`, unless it was built without them, then serves its
 * owner, as the app's worker module does after the generated entry imports
 * `serveSharedWorkerCalls` first.
 */
function runDataWorker(build: string | undefined) {
	const server = createServer();
	FakeSharedWorker.runs.set(DATA_WORKER_PATH, (scope, block) => {
		if (build !== undefined) workerRpc.serveSharedWorkerCalls(scope, async () => block, build);
		const owner = createDataOwner({ transport: server.transport });
		scope.addEventListener('connect', (event) => owner.connect(event.ports[0]!));
	});
}

/** A tab of the build whose host file is `host`, which serves its blocks from the data worker too. */
async function openDataTab(host = BUILT, build?: string) {
	const tab = await openTab();
	tab.rpc.__setSharedWorkerHost(host, DATA_WORKER_PATH, build);
	tab.sharedWorkerScope('alice');
	return tab;
}

/** A tab's data store for the scope, which reads only through the data worker's owner. */
async function expectReplicaServed() {
	const store = createReplica(sharedOwner('alice'), { contracts: [todos] });
	try {
		const list = store.read(todos, undefined);
		const unsubscribe = list.subscribe(() => {});
		await vi.waitFor(() => expect(list.getSnapshot().status).toBe('ready'));
		unsubscribe();
	} finally {
		await store.dispose();
	}
}

describe('module sharedWorker in the data worker', () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		delete (globalThis as { sharedBlockLoaded?: boolean }).sharedBlockLoaded;
	});

	it('serves the build’s calls and the data store from one worker per scope', async () => {
		shareWorkers();
		runDataWorker(fileName(BUILT));
		const [a, b] = [await openDataTab(), await openDataTab()];
		const counts = [];
		for (const tab of [a, a, b, a, b]) counts.push(await tab.next());
		expect(counts).toEqual([1, 2, 3, 4, 5]);
		await expectReplicaServed();
		// Both tabs and the store joined the scope's one data worker, and nothing else.
		expect(FakeSharedWorker.started).toEqual(Array(3).fill([DATA_WORKER_PATH, DATA_WORKER]));
		expect(FakeSharedWorker.hosts.size).toBe(1);
	});

	it('keeps each tab’s calls, aborts, callbacks and streams its own there', async () => {
		shareWorkers();
		runDataWorker(fileName(BUILT));
		await expectCallsTheirOwn(await openDataTab(), await openDataTab());
		expect(FakeSharedWorker.started.every(([url]) => url === DATA_WORKER_PATH)).toBe(true);
	});

	it.each([
		['runs another build’s blocks', fileName(ANOTHER)],
		['was built without them', undefined],
	])(
		'runs a tab’s calls once, in its build’s own worker, where the data worker %s',
		async (_name, served) => {
			shareWorkers();
			runDataWorker(served);
			// The tab's first calls stay on the page until the data worker answers.
			const a = await openDataTab();
			const held = a.hold('a');
			expect(await a.next()).toBe(1);
			const b = await openDataTab();
			expect(await b.next()).toBe(2);
			expect(await b.seen()).toEqual(['a']);
			await b.release('a', 'once');
			expect(await held).toBe('once');
			expect(FakeSharedWorker.started.filter(([url]) => url !== DATA_WORKER_PATH)).toEqual([
				[BUILT, { type: 'module', name: 'octane-shared-worker:alice' }],
				[BUILT, { type: 'module', name: 'octane-shared-worker:alice' }],
			]);
			// The data worker ran none of them, and still serves its own build and its owner.
			if (served !== undefined) expect(await (await openDataTab(ANOTHER)).next()).toBe(1);
			await expectReplicaServed();
		},
	);

	it('keeps serving its owner when a block’s code changes, and runs the new code in the build’s own worker', async () => {
		shareWorkers();
		runDataWorker('dev-1');
		const [a, b] = [await openDataTab(BUILT, 'dev-1'), await openDataTab(BUILT, 'dev-1')];
		expect(await a.next()).toBe(1);
		const restarted = a.hold('a');
		await vi.waitFor(async () => expect(await b.seen()).toEqual(['a']));
		a.rpc.__restartSharedWorker('dev-2');
		// The update then runs the block's URL module again, which names the code
		// the page loaded with, from the module the browser already has.
		a.rpc.__setSharedWorkerHost(BUILT, DATA_WORKER_PATH, 'dev-1');
		await expect(restarted).rejects.toThrow(stopped('hold', 'the worker restarted'));
		// The data worker ends the tab's call there, and keeps serving the others.
		await vi.waitFor(async () => expect(await b.seen()).toEqual(['a', 'aborted a']));
		expect(await b.next()).toBe(2);
		await expectReplicaServed();
		// It runs the old code, so the tab's next call starts its build's own worker.
		expect(await a.next()).toBe(1);
		expect(FakeSharedWorker.started.at(-1)).toEqual([
			BUILT,
			{ type: 'module', name: 'octane-shared-worker:alice' },
		]);
	});

	it('fails the calls a lost data worker never answers, without sending them again', async () => {
		shareWorkers();
		runDataWorker(fileName(BUILT));
		const a = await openDataTab();
		expect(await a.next()).toBe(1);
		const lost = a.hold('a');
		await vi.waitFor(async () => expect(await a.seen()).toEqual(['a']));
		FakeSharedWorker.hosts.get(`${DATA_WORKER_PATH} ${DATA_WORKER.name}`)!.end();
		await expect(lost).rejects.toThrow(stopped('hold', 'the shared worker stopped'));
		// The next call starts the data worker again, which never ran the call that failed.
		expect(await a.next()).toBe(1);
		expect(await a.seen()).toEqual([]);
	});

	it('leaves a data worker that can’t be shared to its owner, which hears every page there', () => {
		const heard: string[] = [];
		workerRpc.serveSharedWorkerCalls(
			{
				addEventListener: (type: string) => heard.push(type),
				postMessage() {},
				close() {},
			} as SharedScope,
			undefined,
			fileName(BUILT),
		);
		expect(heard).toEqual([]);
	});
});
