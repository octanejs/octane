// Time-sliced universal transitions (#3459): the longest task, what slicing
// costs, and how long an urgent update waits, plus what a suspended transition's
// retry and the list rows that never yield cost. A direct root and an
// asynchronous transport each render the same transitions sliced and, as a
// control, whole.
process.env.NODE_ENV = 'production';

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { getHeapStatistics } from 'node:v8';
import { pairedRatio, summarizeSamples, timingStatForJson } from '../lib/stats.mjs';

const REPO = path.resolve(import.meta.dirname, '../..');
const rawIterations = process.argv[2] ?? '30';
const iterations = Number(rawIterations);
if (!Number.isSafeInteger(iterations) || iterations < 2) {
	throw new TypeError(`iterations must be an integer of at least 2, received ${rawIterations}.`);
}

// No sample fills this young generation, so no result depends on where a
// collection happens to land. `allocated` reports the garbage instead.
const NODE_FLAGS = ['--expose-gc', '--min-semi-space-size=256', '--max-semi-space-size=256'];
if (!NODE_FLAGS.every((flag) => process.execArgv.includes(flag))) {
	const child = spawnSync(
		process.execPath,
		[...NODE_FLAGS, import.meta.filename, ...process.argv.slice(2)],
		{ stdio: 'inherit' },
	);
	process.exit(child.status ?? 1);
}

const ROWS = 10_000;
// Leaf rows only pass values through, so their labels are made beforehand.
const ITEMS = Array.from({ length: ROWS }, (_, id) => ({ id, label: `row ${id}` }));
const WARMUPS = 5;

// What the running sample has observed.
let sample;

function defineApp(runtime) {
	const { defineUniversalComponent, universalComponent, universalPlan, universalValue } = runtime;
	const host = (type, bindings, children) => ({ kind: 'host', type, bindings, children });
	const counterPlan = universalPlan('object', host('counter', [['value', 0]]));
	const rowPlan = universalPlan(
		'object',
		host('row', [['id', 0]], [host('label', [['text', 1]]), host('value', [['version', 2]])]),
	);
	const leafPlan = universalPlan(
		'object',
		host('row', [
			['id', 0],
			['text', 1],
			['version', 2],
		]),
	);
	const Counter = defineUniversalComponent('object', () => {
		const [count, setCount] = runtime.useState(0, 'count');
		sample.setCount = setCount;
		return universalValue(counterPlan, [count]);
	});
	const Row = defineUniversalComponent('object', ({ id, version }) => {
		sample.rows++;
		if (id === 0) {
			const end = performance.now() + sample.work;
			while (performance.now() < end);
		}
		if (id === ROWS - 1) sample.rendered = performance.now();
		return universalValue(rowPlan, [id, `row ${id}`, version]);
	});
	const useView = (props) => {
		const [view, setView] = runtime.useState({ rows: props.rows, version: 0 }, 'view');
		sample.setView = setView;
		return view;
	};
	const List = defineUniversalComponent('object', (props) => {
		const { rows, version, source } = useView(props);
		if (source !== undefined) runtime.use(source);
		return Array.from({ length: rows }, (_, id) =>
			universalComponent('object', Row, { id, version }, id),
		);
	});
	// The call the compiler emits for a keyed @for whose body is one host. A
	// direct root keeps such rows compact; a transported one builds each host.
	const LeafList = defineUniversalComponent('object', (props) => {
		const { rows, version } = useView(props);
		return runtime.universalFor(
			ITEMS.slice(0, rows),
			(item) => item.id,
			(item) => {
				sample.rows++;
				if (item.id === ROWS - 1) sample.rendered = performance.now();
				return [item.id, item.label, version];
			},
			null,
			true,
			true,
			undefined,
			leafPlan,
		);
	});
	const app = (Rows) =>
		defineUniversalComponent('object', ({ rows }) => [
			universalComponent('object', Counter, {}),
			universalComponent('object', Rows, { rows }),
		]);
	return { components: app(List), leaves: app(LeafList) };
}

// A component row holds its version on a second child; a leaf row is one host.
const versionOf = (row) => (row.children[1] ?? row).props.version;

// Runs `run` in a host task and times it with every microtask it leads to: the
// tick runs once none is left.
function postTask(run) {
	setImmediate(() => {
		const start = performance.now();
		sample.started ||= start;
		run(start);
		queueMicrotask(() =>
			process.nextTick(() => {
				sample.ended = performance.now();
				sample.tasks.push(sample.ended - start);
			}),
		);
	});
}

function createRoot(runtime, transported, sliced) {
	const container = runtime.createObjectContainer();
	const objectDriver = runtime.createObjectDriver();
	const driver = {
		...objectDriver,
		capabilities: {
			...objectDriver.capabilities,
			localHostCallbacks: !transported,
			// As Three's driver declares. Only compiler leaf lists read it.
			compilerLeafProps: true,
		},
		prepareBatch(target, batch, context) {
			const staging = performance.now();
			const prepared = objectDriver.prepareBatch(target, batch, context);
			const staged = performance.now();
			return {
				...prepared,
				apply() {
					const applying = performance.now();
					prepared.apply();
					const applied = performance.now();
					sample.commits.push({
						staging,
						applied,
						host: staged - staging + applied - applying,
						rows: sample.rows,
						count: container.children[0]?.props.value,
						version: container.children[1] && versionOf(container.children[1]),
					});
				},
			};
		},
	};
	const transport = {
		mode: 'async',
		prepareBatch(target, batch, identity) {
			const prepared = driver.prepareBatch(target, batch, {});
			return {
				...prepared,
				async apply(acknowledge) {
					prepared.apply();
					acknowledge({ ...identity, type: 'ack' });
				},
			};
		},
	};
	const root = runtime.createUniversalRoot(container, driver, {
		transport: transported ? transport : undefined,
		scheduleTask(run) {
			postTask((start) => {
				sample.onTask?.(start);
				if (sliced) run();
				// Either drain finishes a transition render without yielding.
				else if (transported) void root.flushTransport();
				else runtime.flushUniversalSync(run);
			});
		},
	});
	return { container, root };
}

const nextTask = () => new Promise((resolve) => setImmediate(resolve));

// Mounts an app of `rows` rows, then times a transition to a new version of all
// of them. With `urgent`, an update arrives as the transition's first task
// starts, and is delivered in the next host task, as input is. With `retry`, the
// list suspends the transition, and only the retry is timed. The first
// component row also spends `work` ms.
async function measure(runtime, apps, { transported, sliced }, scenario, work) {
	const { rows, urgent, retry, leaf } = scenario;
	const App = leaf ? apps.leaves : apps.components;
	sample = { rows: 0, work: 0, tasks: [], commits: [] };
	const { container, root } = createRoot(runtime, transported, sliced);
	// Otherwise the direct root's leaf rows would not be the compact ones.
	assert.equal(root.canCompactCompilerLeafProps(), !transported);
	await (transported ? root.renderAsync(App, { rows }) : root.render(App, { rows }));
	const mounted = [...container.children];
	container.commits.length = 0;
	globalThis.gc();

	const commits = urgent ? 2 : 1;
	Object.assign(sample, { rows: 0, work, started: 0, tasks: [], commits: [] });
	let arrived;
	let delivered;
	let renderedBefore;
	if (urgent) {
		sample.onTask = (start) => {
			sample.onTask = null;
			arrived = start;
			postTask((now) => {
				delivered = now;
				renderedBefore = sample.rows;
				sample.setCount(1);
			});
		};
	}
	let release;
	const source = retry ? new Promise((resolve) => (release = resolve)) : undefined;
	const heap = getHeapStatistics().used_heap_size;
	runtime.startTransition(() => sample.setView({ rows: ROWS, version: 1, source }));
	if (retry) {
		do await nextTask();
		while (sample.tasks.length === 0);
		assert.deepEqual([sample.commits.length, sample.rows], [0, 0], 'the transition suspended');
		Object.assign(sample, { started: 0, tasks: [] });
		release();
	}
	do await nextTask();
	while (sample.commits.length < commits);
	await nextTask();
	const allocated = (getHeapStatistics().used_heap_size - heap) / 2 ** 20;

	const [counter, ...list] = container.children;
	assert.equal(counter.props.value, urgent ? 1 : 0);
	assert.equal(list.length, ROWS);
	list.forEach((row, id) => {
		assert.ok(mounted.length === 1 || row === mounted[id + 1], 'an update keeps its hosts');
		assert.equal(row.props.id, id);
		assert.equal((row.children[0] ?? row).props.text, `row ${id}`);
		assert.equal(versionOf(row), 1);
	});
	const { started, rendered, ended, tasks } = sample;
	const [first, second] = sample.commits;
	assert.equal(sample.commits.length, commits);
	if (urgent && sliced) {
		assert.ok(renderedBefore < ROWS, 'the transition was paused');
		assert.deepEqual([first.count, first.version], [1, 0], 'the urgent update commits alone');
		assert.equal(sample.rows, renderedBefore + ROWS, 'then the transition starts over');
	} else {
		assert.equal(sample.rows, ROWS, 'every row renders once');
		if (urgent) assert.deepEqual([first.count, first.version], [0, 1]);
		// Leaf rows never yield, and a retry need not.
		else if (!leaf && !retry) {
			assert.equal(tasks.length > 1, sliced, 'only the sliced render yields');
		}
	}
	await (transported ? root.unmountAsync() : root.unmount());
	if (urgent) {
		const { applied } = sliced ? first : second;
		return { latency: applied - arrived, update: applied - delivered };
	}
	const longest_task = Math.max(...tasks);
	if (leaf) return { render: rendered - started, longest_task, tasks: tasks.length };
	if (retry) return { longest_task, busy: ended - started, tasks: tasks.length };
	return {
		longest_task,
		first_task: tasks[0],
		// Between the root's tasks only the check for the final commit runs.
		busy: ended - started,
		unsliced: ended - rendered,
		transaction: first.staging - rendered,
		host: first.host,
		publish: ended - first.applied,
		tasks: tasks.length,
		allocated,
	};
}

const SCENARIOS = {
	update: { rows: ROWS },
	mount: { rows: 0 },
	urgent: { rows: ROWS, urgent: true },
	retry: { rows: ROWS, retry: true },
	leaf_update: { rows: ROWS, leaf: true },
	leaf_mount: { rows: 0, leaf: true },
};
const targets = [false, true].flatMap((transported) =>
	[true, false].map((sliced) => ({
		name: `${transported ? 'async' : 'direct'}-${sliced ? 'sliced' : 'whole'}`,
		transported,
		sliced,
		samples: {},
	})),
);
const payload = { suite: 'universal-transition-slicing', iterations, targets: [] };
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'octane-universal-transition-slicing-'));
try {
	const { build } = createRequire(new URL('../../package.json', import.meta.url))('esbuild');
	const outfile = path.join(temporary, 'runtime.mjs');
	await build({
		entryPoints: [path.join(REPO, 'packages/octane/src/universal-native.ts')],
		outfile,
		bundle: true,
		platform: 'node',
		format: 'esm',
		define: {
			'process.env.NODE_ENV': '"production"',
			__OCTANE_PROFILE_ENABLED__: 'false',
		},
		logLevel: 'silent',
	});
	const runtime = await import(pathToFileURL(outfile).href);
	const apps = defineApp(runtime);
	// Warm every scenario before timing any, or the first one timed runs slower
	// than it would later in the process.
	for (const count of [0, iterations]) {
		for (const [scenario, options] of Object.entries(SCENARIOS)) {
			for (let iteration = -WARMUPS; iteration < count; iteration++) {
				// Where the last slice ends moves longest_task by up to one 5 ms slice.
				// Shifting it by 1 ms each time spreads the samples over that range.
				const work = iteration % 5;
				// Each sliced sample runs next to its control, taking turns to go first.
				for (const target of iteration % 2 === 0 ? targets : targets.toReversed()) {
					const result = await measure(runtime, apps, target, options, work);
					if (iteration < 0) continue;
					for (const [metric, value] of Object.entries(result)) {
						(target.samples[`${scenario}_${metric}`] ??= []).push(value);
					}
				}
			}
		}
	}
	payload.targets = targets.map(({ name, samples }) => ({
		name,
		ops: Object.fromEntries(
			Object.entries(samples).map(([op, values]) => [
				op,
				timingStatForJson(summarizeSamples(values, { minSamplesForScore: Infinity })),
			]),
		),
		meta: { rows: ROWS },
	}));
	console.log(`Universal transition slicing (${ROWS} rows, median of ${iterations}, ms and MiB):`);
	console.table(
		Object.fromEntries(
			Object.keys(targets[0].samples).map((op) => [
				op,
				Object.fromEntries(
					payload.targets.map(({ name, ops }) => [name, Number(ops[op].score.toFixed(2))]),
				),
			]),
		),
	);
	// Ratios within one pair, or within one sample, which a change of machine
	// speed between runs moves less than it moves a duration.
	const table = {};
	for (const index of [0, 2]) {
		const { name, samples } = targets[index];
		const whole = targets[index + 1].samples;
		const ratios = (payload.targets[index].meta.ratios = {
			urgent_latency_vs_whole: pairedRatio(whole.urgent_latency, samples.urgent_latency),
		});
		for (const scenario of ['update', 'mount', 'retry']) {
			for (const op of [`${scenario}_longest_task`, `${scenario}_busy`]) {
				ratios[`${op}_vs_whole`] = pairedRatio(whole[op], samples[op]);
			}
		}
		for (const scenario of ['update', 'mount']) {
			for (const op of [`${scenario}_unsliced`, `${scenario}_transaction`]) {
				ratios[`${op}_vs_longest_task`] = pairedRatio(
					samples[`${scenario}_longest_task`],
					samples[op],
				);
			}
		}
		for (const [op, { ratio, low, high }] of Object.entries(ratios)) {
			(table[op] ??= {})[name] = `${ratio.toFixed(3)} (${low.toFixed(3)}-${high.toFixed(3)})`;
		}
	}
	console.log('Median ratios and their 95% intervals:');
	console.table(table);
} catch (error) {
	payload.failed = error instanceof Error ? (error.stack ?? error.message) : String(error);
	console.error(`FAIL universal-transition-slicing: ${payload.failed}`);
	process.exitCode = 1;
} finally {
	fs.rmSync(temporary, { recursive: true, force: true });
}
if (process.env.BENCH_JSON) {
	fs.writeFileSync(process.env.BENCH_JSON, `${JSON.stringify(payload, null, '\t')}\n`);
}
