/**
 * The in-page suites `run.mjs` drives. Each returns plain JSON. Times are
 * milliseconds; a per-call time is a round's total divided by its calls, so
 * coarse browser timers still give usable means.
 */
import { spawn } from './client.js';
import { csv, rows } from './data.js';
import { pixels } from './shapes.js';
import * as work from './work.js';

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = sorted.length >> 1;
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const round3 = (value) => Math.round(value * 1000) / 1000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function timerResolution() {
	let smallest = Infinity;
	for (let sample = 0; sample < 50; sample++) {
		const start = performance.now();
		let next = start;
		while (next === start) next = performance.now();
		smallest = Math.min(smallest, next - start);
	}
	return round3(smallest);
}

/**
 * The longest stretch the page's main thread was busy while `run` was in
 * flight. A MessageChannel ticks as often as the event loop lets it, so the
 * widest gap between ticks is the longest task, including any task in which
 * the engine deserialized a reply before the handler could see it.
 */
async function longestTask(run) {
	const channel = new MessageChannel();
	let last = performance.now();
	let longest = 0;
	let finish = null;
	channel.port1.onmessage = () => {
		const now = performance.now();
		if (now - last > longest) longest = now - last;
		last = now;
		if (finish === null) channel.port2.postMessage(null);
		else finish();
	};
	channel.port2.postMessage(null);
	await new Promise((resolve) => setTimeout(resolve, 5));
	longest = 0;
	await run();
	// One tick is always in flight, so the next one lands after the task that
	// settled `run` and measures it.
	await new Promise((resolve) => (finish = resolve));
	channel.port1.close();
	return longest;
}

async function availability() {
	return {
		userAgent: navigator.userAgent,
		crossOriginIsolated: globalThis.crossOriginIsolated === true,
		sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
		atomicsWaitAsync: typeof Atomics.waitAsync === 'function',
		timerResolutionMs: timerResolution(),
	};
}

/** One worker call per payload shape, sequential, against one main-thread structuredClone. */
async function calls({ rounds = 7 } = {}) {
	const client = spawn();
	await client.ready;
	const small = { id: 1, name: 'small', tags: ['a', 'b', 'c'] };
	const rows1k = rows(1_000);
	const rows10k = rows(10_000);
	const MB8 = 8 * 1024 * 1024;
	const cases = [
		{ name: 'noop', n: 400, run: () => client.call('noop') },
		{ name: 'small echo', n: 400, run: () => client.call('echo', [small]), clone: small },
		{
			name: '1k rows in, count out',
			n: 40,
			run: () => client.call('count', [rows1k]),
			clone: rows1k,
		},
		{
			name: '1k rows echo',
			n: 40,
			run: () => client.call('echo', [rows1k]),
			clone: rows1k,
			twice: true,
		},
		{
			name: '10k rows in, count out',
			n: 8,
			run: () => client.call('count', [rows10k]),
			clone: rows10k,
		},
		{ name: '10k rows out', n: 8, run: () => client.call('makeRows', [10_000]), clone: rows10k },
		{
			name: '10k rows echo',
			n: 8,
			run: () => client.call('echo', [rows10k]),
			clone: rows10k,
			twice: true,
		},
		{
			name: '8 MB buffer copied',
			n: 8,
			setup: () => new ArrayBuffer(MB8),
			run: (buffer) => client.call('byteLength', [buffer]),
			clone: new ArrayBuffer(MB8),
		},
		{
			name: '8 MB buffer transferred both ways',
			n: 8,
			setup: () => new ArrayBuffer(MB8),
			run: (buffer) => client.call('echo', [buffer], { transfer: [buffer], transferResult: true }),
		},
	];
	const out = [];
	for (const item of cases) {
		const perCall = [];
		const pageCost = [];
		// Inputs are made before the timer starts: a transferred buffer is used up.
		const batch =
			(inputs = Array.from({ length: item.n }, () => item.setup?.())) =>
			async () => {
				for (let index = 0; index < item.n; index++) await item.run(inputs[index]);
			};
		for (let round = -1; round < rounds; round++) {
			const run = batch();
			client.cost.send = client.cost.receive = 0;
			const started = performance.now();
			await run();
			const elapsed = performance.now() - started;
			if (round < 0) continue; // warm-up
			perCall.push(elapsed / item.n);
			pageCost.push((client.cost.send + client.cost.receive) / item.n);
		}
		const longest = await longestTask(batch());
		let inlineClone = null;
		if (item.clone !== undefined) {
			const samples = [];
			for (let round = 0; round < rounds; round++) {
				const started = performance.now();
				for (let index = 0; index < item.n; index++) structuredClone(item.clone);
				samples.push((performance.now() - started) / item.n);
			}
			inlineClone = round3(median(samples) * (item.twice ? 2 : 1));
		}
		out.push({
			case: item.name,
			callMs: round3(median(perCall)),
			pageMs: round3(median(pageCost)),
			longestPageTaskMs: round3(longest),
			inlineCloneMs: inlineClone,
		});
	}
	// Many calls in flight at once: the per-call cost once messages batch up.
	const pipelined = [];
	for (let round = -1; round < rounds; round++) {
		const started = performance.now();
		await Promise.all(Array.from({ length: 1_000 }, () => client.call('noop')));
		if (round >= 0) pipelined.push((performance.now() - started) / 1_000);
	}
	out.push({ case: 'noop, 1000 in flight', callMs: round3(median(pipelined)) });
	client.terminate();
	return out;
}

/**
 * Break-even (#3479): each work shape × input × result size, inline against a
 * worker call. `blockedMs` is the longest page task during the call, the time
 * the page cannot respond; `pageMs` is all the page's time sending and
 * receiving. Inline, the page is blocked for all of `inlineMs`. The CSV rows
 * (`summarize`, `sortRows`) reproduce the CPU table in worker-modules-plan.md.
 */
async function breakEven({ rounds = 5 } = {}) {
	const client = spawn();
	await client.ready;
	const cases = [];
	const add = (shape, input, result, size, fn, args, transfer = false) =>
		cases.push({ shape, input, result, size, fn, args, transfer });
	for (const size of [1_000, 10_000, 100_000]) {
		const data = rows(size);
		const text = csv(size);
		add('1 pass', 'objects', 'small', size, 'totalPublished', [data]);
		add('1 pass', 'objects', 'large', size, 'labelPublished', [data]);
		add('sort', 'objects', 'small', size, 'topByAuthor', [data]);
		add('sort', 'objects', 'large', size, 'sortByAuthor', [data]);
		add('1 pass', 'string', 'small', size, 'countMatches', [text, 'Hopper']);
		add('parse + 1 pass', 'string', 'small', size, 'summarize', [text]);
		add('parse + sort', 'string', 'large', size, 'sortRows', [text]);
	}
	for (const size of [1_000, 3_000, 10_000]) {
		const data = rows(size);
		const selected = data.filter((row) => row.id % 4 === 0).map((row) => row.id);
		add('n²', 'objects', 'small', size, 'countSelected', [data, selected]);
		add('n²', 'objects', 'large', size, 'withSameAuthor', [data]);
	}
	for (const side of [256, 512, 1024]) {
		const buffer = pixels(side, side);
		add('1 pass', 'bytes, copied', 'small', side * side, 'histogram', [buffer]);
		add(
			'9 reads/byte',
			'bytes, moved',
			'large, moved',
			side * side,
			'blur',
			[buffer, side, side],
			true,
		);
	}

	const out = [];
	for (const item of cases) {
		// A moved buffer is used up, so each call gets its own copy, made untimed.
		const prepare = () =>
			item.transfer ? [item.args[0].slice(0), ...item.args.slice(1)] : item.args;
		const call = (args) =>
			client.call(
				item.fn,
				args,
				item.transfer ? { transfer: [args[0]], transferResult: true } : {},
			);
		const inline = [];
		const worker = [];
		const blocked = [];
		const page = [];
		for (let round = -1; round < rounds; round++) {
			let started = performance.now();
			work[item.fn](...item.args);
			const inlineMs = performance.now() - started;
			let args = prepare();
			client.cost.send = client.cost.receive = 0;
			started = performance.now();
			await call(args);
			const workerMs = performance.now() - started;
			const pageMs = client.cost.send + client.cost.receive;
			args = prepare();
			const longest = await longestTask(() => call(args));
			if (round < 0) continue;
			inline.push(inlineMs);
			worker.push(workerMs);
			blocked.push(longest);
			page.push(pageMs);
		}
		const inlineMs = median(inline);
		const blockedMs = median(blocked);
		out.push({
			shape: item.shape,
			input: item.input,
			result: item.result,
			size: item.size,
			inlineMs: round3(inlineMs),
			workerMs: round3(median(worker)),
			blockedMs: round3(blockedMs),
			pageMs: round3(median(page)),
			savedMs: round3(inlineMs - blockedMs),
		});
	}
	client.terminate();
	return out;
}

/** What a second worker costs to start, against importing one more module into a running one. */
async function startup({ samples = 12 } = {}) {
	const host = spawn();
	const firstReady = await host.ready;
	const spawns = [];
	for (let index = 0; index < samples; index++) {
		const client = spawn(new URL(`./tiny-worker.js?v=${index}`, import.meta.url));
		spawns.push(await client.ready);
		client.terminate();
	}
	const imports = [];
	for (let index = 0; index < samples; index++) {
		const started = performance.now();
		await host.importModule(new URL(`./tiny-module.js?v=${index}`, import.meta.url).href);
		imports.push(performance.now() - started);
	}
	host.terminate();
	return {
		firstWorkerReadyMs: round3(firstReady),
		newWorkerReadyMs: round3(median(spawns)),
		importInRunningWorkerMs: round3(median(imports)),
	};
}

/** Chromium only: memory per idle worker, from the eager memory measurement. */
async function memory({ workers = 4 } = {}) {
	if (typeof performance.measureUserAgentSpecificMemory !== 'function') return null;
	const measure = async () => {
		const result = await performance.measureUserAgentSpecificMemory().catch(() => null);
		if (result === null) return null;
		let inWorkers = 0;
		for (const entry of result.breakdown) {
			if (entry.attribution.some((item) => item.scope === 'DedicatedWorkerGlobalScope')) {
				inWorkers += entry.bytes;
			}
		}
		return { total: result.bytes, inWorkers };
	};
	const before = await measure();
	if (before === null) return null;
	const clients = [];
	for (let index = 0; index < workers; index++) {
		const client = spawn();
		await client.ready;
		await client.call('noop');
		clients.push(client);
	}
	await sleep(200);
	const after = await measure();
	for (const client of clients) client.terminate();
	return {
		workers,
		perWorkerTotalKB: Math.round((after.total - before.total) / workers / 1024),
		perWorkerAttributedKB: Math.round((after.inWorkers - before.inWorkers) / workers / 1024),
	};
}

/** Abort a call that never yields: by message, and by a shared flag the loop polls. */
async function abort({ busyMs = 1_000, abortAfterMs = 50 } = {}) {
	const client = spawn();
	await client.ready;
	const out = {};

	let reply = client.call('busy', [busyMs, null]);
	await sleep(abortAfterMs);
	let requested = performance.now();
	client.abort();
	let result = await reply;
	out.message = {
		abortToReplyMs: round3(performance.now() - requested),
		workerSawAbortBeforeReplying: result.abortSeen,
		stopped: result.value.aborted,
	};

	if (typeof SharedArrayBuffer === 'function') {
		const flag = new Int32Array(new SharedArrayBuffer(4));
		reply = client.call('busy', [busyMs, flag]);
		await sleep(abortAfterMs);
		requested = performance.now();
		Atomics.store(flag, 0, 1);
		result = await reply;
		out.sharedFlag = {
			abortToReplyMs: round3(performance.now() - requested),
			stopped: result.value.aborted,
		};
		// What polling costs a tight loop: iterations in 200 ms with the flag
		// checked every N, against the same loop with no flag. The loop also
		// reads the clock every N, so each ratio needs a baseline with the same N.
		const unset = new Int32Array(new SharedArrayBuffer(4));
		const spin = async (flag, every) =>
			(await client.call('busy', [200, flag, every])).value.iterations;
		await spin(null, 10_000); // warm-up
		const ratios10k = [];
		const ratios100 = [];
		for (let round = 0; round < 3; round++) {
			ratios10k.push((await spin(unset, 10_000)) / (await spin(null, 10_000)));
			ratios100.push((await spin(unset, 100)) / (await spin(null, 100)));
		}
		out.pollThroughput = {
			every10kVsNone: round3(median(ratios10k)),
			every100VsNone: round3(median(ratios100)),
		};
	} else {
		out.sharedFlag = null;
	}
	client.terminate();
	return out;
}

globalThis.bench = { availability, calls, startup, memory, abort, breakEven };
