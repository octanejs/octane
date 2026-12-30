import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { summarizeSamples, timingStatForJson } from '../lib/stats.mjs';
import {
	createSharedPluginCase,
	createTransformCase,
	descriptorClassificationFromSharedAst,
	descriptorClassificationFromStrings,
	EXPECTED_CLASSIFICATION_CHECKSUM,
	hostOwnedTypeScriptModules,
	sourceFor,
	valueDigest,
} from './harness.mjs';

const HERE = import.meta.dirname;
const iterations = Number.parseInt(process.argv[2] ?? '7', 10);

if (!Number.isSafeInteger(iterations) || iterations < 1) {
	throw new Error('TSRX Vite preflight parsing iterations must be a positive integer');
}

function characterizeParses() {
	const output = execFileSync(
		process.execPath,
		[
			'--no-warnings',
			'--loader',
			path.join(HERE, 'parse-counter-loader.mjs'),
			path.join(HERE, 'count-worker.mjs'),
		],
		{
			cwd: HERE,
			env: process.env,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'inherit'],
		},
	);
	return JSON.parse(output);
}

const integrated = [
	{ size: 'small', componentCount: 8, mode: 'production-client' },
	{ size: 'large', componentCount: 256, mode: 'production-client' },
	{ size: 'small', componentCount: 8, mode: 'production-server' },
	{ size: 'large', componentCount: 256, mode: 'production-server' },
].map((entry) => ({ ...entry, samples: [], transform: createTransformCase(entry) }));

// The same host-owned TypeScript modules pass through a client environment and
// then a second client environment of one shared plugin instance. Both passes
// must return the unchanged pass-through result for every module.
const HOST_MODULE_COUNT = 64;
const hostModules = hostOwnedTypeScriptModules(HOST_MODULE_COUNT);
const hostShared = createSharedPluginCase({ pluginOptions: { requireDirective: true } });
const hostSamples = { first: [], second: [] };

async function transformHostModules(environment) {
	const started = performance.now();
	const results = [];
	for (const { id, source } of hostModules) {
		results.push(await hostShared.transform({ environment, source, moduleId: id }));
	}
	const elapsed = performance.now() - started;
	assert.ok(
		results.every((result) => result === null),
		`${environment} host-owned TypeScript stopped passing through unchanged`,
	);
	return elapsed;
}

async function measureHostEnvironments(record) {
	// A new watch generation makes the first environment pay the full preflight.
	hostShared.watchChange(hostModules[0].id);
	const first = await transformHostModules('client');
	const second = await transformHostModules('worker');
	if (record) {
		hostSamples.first.push(first);
		hostSamples.second.push(second);
	}
}

const classificationSource = sourceFor(256);
const classificationId = path.join(HERE, 'generated', 'classification-256.tsrx');
const classificationSamples = { reparsed: [], shared: [] };
let classificationChecksum;
let failure;
let parseCounts = [];

// One sample is the median of this many back-to-back classifications of one
// kind, so a single garbage-collection pause, such as one left by the other
// kind's discarded ASTs, cannot decide the sample.
const CLASSIFICATIONS_PER_SAMPLE = 9;

function measureClassification(kind) {
	const times = [];
	for (let call = 0; call < CLASSIFICATIONS_PER_SAMPLE; call++) {
		const started = performance.now();
		const value =
			kind === 'reparsed'
				? descriptorClassificationFromStrings(classificationSource, classificationId)
				: descriptorClassificationFromSharedAst(classificationSource, classificationId);
		times.push(performance.now() - started);
		const checksum = valueDigest(value);
		classificationChecksum ??= EXPECTED_CLASSIFICATION_CHECKSUM;
		assert.equal(checksum, classificationChecksum, `${kind} descriptor classification changed`);
	}
	return times.sort((a, b) => a - b)[CLASSIFICATIONS_PER_SAMPLE >> 1];
}

async function measureIntegrated(entry) {
	const { elapsed, snapshot } = await entry.transform.run();
	entry.samples.push(elapsed);
	entry.snapshot = snapshot;
}

try {
	parseCounts = characterizeParses();
	assert.deepEqual(
		parseCounts.map((entry) => entry.total),
		[2, 2, 2, 2, 3, 3, 3, 4, 4, 4, 6, 1],
		'Vite parse-count matrix changed',
	);

	for (let warmup = 0; warmup < 2; warmup++) {
		const ordered = warmup % 2 === 0 ? integrated : integrated.toReversed();
		for (const entry of ordered) await entry.transform.run();
		measureClassification(warmup % 2 === 0 ? 'reparsed' : 'shared');
		measureClassification(warmup % 2 === 0 ? 'shared' : 'reparsed');
		await measureHostEnvironments(false);
	}

	for (let iteration = 0; iteration < iterations; iteration++) {
		const ordered = iteration % 2 === 0 ? integrated : integrated.toReversed();
		for (const entry of ordered) await measureIntegrated(entry);
		const kinds = iteration % 2 === 0 ? ['reparsed', 'shared'] : ['shared', 'reparsed'];
		for (const kind of kinds) classificationSamples[kind].push(measureClassification(kind));
		await measureHostEnvironments(true);
	}
} catch (error) {
	failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
	console.error(`FAIL tsrx-vite-preflight-parsing/${failure}`);
}

const targets = [];
if (!failure) {
	for (const entry of integrated) {
		const op = timingStatForJson(summarizeSamples(entry.samples));
		targets.push({
			name: `integrated-${entry.size}-${entry.mode.replace('production-', '')}`,
			ops: { transform: op },
			meta: {
				components: entry.componentCount,
				sourceBytes: Buffer.byteLength(entry.transform.source),
				...entry.snapshot,
				correctness: 'pass',
			},
		});
		console.log(
			`PASS tsrx-vite-preflight-parsing/${entry.size}-${entry.mode}: ${op.score.toFixed(3)}ms`,
		);
	}

	for (const kind of ['reparsed', 'shared']) {
		const op = timingStatForJson(summarizeSamples(classificationSamples[kind]));
		targets.push({
			name: `classification-${kind === 'shared' ? 'shared-ast' : kind}`,
			ops: { classify: op },
			meta: {
				classifications: ['descriptor-children-imports', 'descriptor-children-exports'],
				classificationChecksum,
				classificationsPerSample: CLASSIFICATIONS_PER_SAMPLE,
				sourceBytes: Buffer.byteLength(classificationSource),
				correctness: 'pass',
			},
		});
		console.log(
			`PASS tsrx-vite-preflight-parsing/classification-${kind}: ${op.score.toFixed(3)}ms`,
		);
	}

	for (const environment of ['first', 'second']) {
		const op = timingStatForJson(summarizeSamples(hostSamples[environment]));
		targets.push({
			name: `host-typescript-${environment}-environment`,
			ops: { transform: op },
			meta: {
				modules: HOST_MODULE_COUNT,
				sourceBytes: hostModules.reduce(
					(total, { source }) => total + Buffer.byteLength(source),
					0,
				),
				output: 'pass-through',
				correctness: 'pass',
			},
		});
		console.log(
			`PASS tsrx-vite-preflight-parsing/host-typescript-${environment}-environment: ${op.score.toFixed(3)}ms`,
		);
	}

	for (const entry of parseCounts) delete entry.calls;
	targets.push({
		name: 'parse-count-matrix',
		ops: {},
		meta: {
			cases: parseCounts,
			matrixChecksum: valueDigest(parseCounts),
			correctness: 'pass',
		},
	});
	console.log(
		`PASS tsrx-vite-preflight-parsing/parse-counts: ${parseCounts.map((entry) => entry.total).join('/')}`,
	);
}

const payload = {
	suite: 'tsrx-vite-preflight-parsing',
	iterations,
	targets,
	...(failure ? { failed: failure } : {}),
};

if (process.env.BENCH_JSON) {
	fs.writeFileSync(process.env.BENCH_JSON, `${JSON.stringify(payload, null, '\t')}\n`);
}

if (failure) process.exitCode = 1;
