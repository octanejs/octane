// Untimed V8 shape gate for the record an attached native-read witness
// controller shares with its collector. Every scope enter/leave and every
// native read touches that record once witnesses are attached (always on the
// server, after the first memo witness on the client), so it must keep fast
// properties. Witness outcomes are the semantic control.
process.env.NODE_ENV = 'production';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { deterministicCount, deterministicStatForJson } from '../lib/dom-nodes.mjs';

if (!process.execArgv.includes('--allow-natives-syntax')) {
	const child = spawnSync(
		process.execPath,
		['--allow-natives-syntax', ...process.execArgv, import.meta.filename, ...process.argv.slice(2)],
		{ stdio: 'inherit' },
	);
	process.exit(child.status ?? 1);
}
const observe = process.argv.includes('--observe');
const repo = path.resolve(import.meta.dirname, '../..');
const signals = path.join(repo, 'packages/octane/src/signals');
const collectorFile = path.join(signals, 'native-read-collector.ts');
const sourceRef = process.env.BENCH_SOURCE_REF;
const collectorSource =
	sourceRef === undefined
		? null
		: execFileSync(
				'git',
				['show', `${sourceRef}:packages/octane/src/signals/native-read-collector.ts`],
				{ cwd: repo, encoding: 'utf8' },
			);
const requireDependencies = createRequire(path.join(repo, 'packages/octane/package.json'));
const { build, version: esbuildVersion } = requireDependencies('esbuild');
const result = await build({
	stdin: {
		contents: [
			`export { createNativeReadCollector, attachNativeReadWitnesses } from ${JSON.stringify(collectorFile)};`,
			`export { reportNativeRead } from ${JSON.stringify(path.join(signals, 'read-protocol.ts'))};`,
		].join('\n'),
		resolveDir: signals,
		sourcefile: 'native-read-witness-entry.mjs',
	},
	bundle: true,
	platform: 'node',
	format: 'esm',
	write: false,
	minify: true,
	define: { 'process.env.NODE_ENV': '"production"' },
	logLevel: 'silent',
	plugins:
		collectorSource === null
			? []
			: [
					{
						name: 'collector-source',
						setup(builder) {
							builder.onLoad({ filter: /[/\\]native-read-collector\.ts$/ }, () => ({
								contents: collectorSource,
								loader: 'ts',
								resolveDir: signals,
							}));
						},
					},
				],
});
const code = result.outputFiles[0].text;
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'octane-native-read-witness-'));
process.on('exit', () => fs.rmSync(temporary, { recursive: true, force: true }));
const file = path.join(temporary, 'collector.mjs');
fs.writeFileSync(file, code);
const { createNativeReadCollector, attachNativeReadWitnesses, reportNativeRead } = await import(
	pathToFileURL(file).href
);
assert.equal(
	typeof attachNativeReadWitnesses,
	'function',
	'Revision predates attachNativeReadWitnesses',
);

const fast = new Function('record', 'return %HasFastProperties(record);');
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const owner = { name: 'owner' };
const child = { name: 'child' };
const collected = [];
const collector = createNativeReadCollector((reader, source, version) =>
	collected.push([reader.name, source.id, version]),
);
// The controller hands its shared record to the collector through attach; keep
// a reference to it without changing what the collector stores.
let hook = null;
const host = collector._witnessHost;
const attach = host.attach;
host.attach = (record) => {
	hook = record;
	attach(record);
};
const witnesses = attachNativeReadWitnesses(collector);
assert.ok(hook !== null, 'attachNativeReadWitnesses must attach a record to the collector');

const sources = Array.from({ length: 7 }, (_, id) => ({
	id,
	version: 1,
	getVersion() {
		return this.version;
	},
	subscribe() {
		return () => {};
	},
}));
const outcomes = [];
const summary = (witness) =>
	witness === null ? null : [[...witness.reads].map(([s, v]) => [s.id, v]), witness.mixed];
for (let round = 0; round < 12; round++) {
	const render = collector.beginRender(owner);
	const scope = collector.beginScope(owner);
	const outer = witnesses.beginWitness();
	const inner = witnesses.beginWitness();
	reportNativeRead(sources[0], 1);
	reportNativeRead(sources[1], 1);
	const innerWitness = witnesses.finishWitness(inner, true);
	// A scope for another owner hides its reads from the open witness, and
	// leaving it makes the witness collect again.
	const other = collector.beginScope(child);
	reportNativeRead(sources[4], 1);
	collector.endScope(other);
	// So do a nested render of the same owner and a suspended region.
	const nestedRender = collector.beginRender(owner);
	reportNativeRead(sources[5], 1);
	collector.endRender(nestedRender);
	const suspended = collector.suspend();
	reportNativeRead(sources[6], 1);
	collector.resume(suspended);
	reportNativeRead(sources[2], 1);
	const outerWitness = witnesses.finishWitness(outer, true);
	// A detached witness (warm plan) collects reads without the render owner.
	const detached = witnesses.beginWitness(true);
	const nested = collector.beginScope({ name: 'detached' });
	reportNativeRead(sources[3], 1);
	collector.endScope(nested);
	// A component rendered inside the warm plan owns its reads again.
	const childRender = collector.beginRender(child);
	reportNativeRead(sources[3], 2);
	collector.endRender(childRender);
	// Leaving that render restores the warm plan's detached collection.
	const laterHelper = collector.beginScope({ name: 'detached' });
	reportNativeRead(sources[5], 2);
	collector.endScope(laterHelper);
	const detachedWitness = witnesses.finishWitness(detached, true);
	witnesses.replay(innerWitness);
	collector.endScope(scope);
	collector.endRender(render);
	outcomes.push([summary(innerWitness), summary(outerWitness), summary(detachedWitness)]);
}
assert.deepEqual(outcomes[0], [
	[
		[
			[0, 1],
			[1, 1],
		],
		false,
	],
	[
		[
			[0, 1],
			[1, 1],
			[2, 1],
		],
		false,
	],
	[
		[
			[3, 1],
			[5, 2],
		],
		false,
	],
]);
// The owner sees its own reads and the replay, never the detached read; a
// render nested in the detached witness collects for its own owner only.
assert.deepEqual(
	collected.slice(0, 8),
	[
		['owner', 0, 1],
		['owner', 1, 1],
		['child', 4, 1],
		['owner', 5, 1],
		['owner', 2, 1],
		['child', 3, 2],
		['owner', 0, 1],
		['owner', 1, 1],
	],
	'Each render owner must collect its own reads and replayed reads only',
);
assert.equal(collected.length, 12 * 8);

const records = [
	{ name: 'witness-hook', record: hook },
	{ name: 'witness-controller', record: witnesses },
	{ name: 'collector', record: collector },
];
const diagnostics = records.map(({ name, record }) => ({
	name,
	fastProperties: fast(record),
	fields: Object.keys(record),
}));
if (!observe)
	for (const { name, fastProperties } of diagnostics)
		assert.ok(fastProperties, `${name} entered dictionary mode`);
const outputHash = hash(outcomes);
const targets = diagnostics.map(({ name, fastProperties }) => ({
	name,
	ops: { dictionary_records: deterministicStatForJson(deterministicCount(fastProperties ? 0 : 1)) },
	meta: { outputHash },
}));
targets.push({
	name: 'witness-work',
	ops: { dictionary_records: deterministicStatForJson(deterministicCount(1)) },
	meta: { records: 1, outputHash: hash(1) },
});
const payload = {
	suite: 'runtime-object-shapes',
	bundle: {
		sha256: createHash('sha256').update(code).digest('hex'),
		esbuildVersion,
		minified: true,
		production: true,
		sourceRef: sourceRef ?? 'working tree',
	},
	iterations: 1,
	targets,
	nodeVersion: process.version,
	v8: process.versions.v8,
	platform: process.platform,
	architecture: process.arch,
	diagnostics,
};
console.log(JSON.stringify(payload, null, 2));
if (process.env.BENCH_JSON)
	fs.writeFileSync(process.env.BENCH_JSON, `${JSON.stringify(payload, null, '\t')}\n`);
