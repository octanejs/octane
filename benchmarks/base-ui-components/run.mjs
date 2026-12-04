import fs from 'node:fs';
import { INSTANCE_COUNT, LANES, UPDATE_COUNT, operationsFor } from './contract.mjs';
import { chromium, openLane, startFixture } from './harness.mjs';
import { summarizeSamples, timingStatForJson } from '../lib/stats.mjs';

const args = process.argv.slice(2);
const iterations = Number(args.find((value) => !value.startsWith('--')) ?? '8');
const lanes = args.filter((value) => LANES.includes(value));
const WARMUP = 3;
if (!Number.isSafeInteger(iterations) || iterations < 1) {
	throw new Error('Base UI iterations must be a positive integer');
}

const targets = [];
let fixture;
let browser;
let failure;
try {
	fixture = await startFixture({ noBuild: args.includes('--no-build') });
	browser = await chromium().launch({
		headless: true,
		args: ['--no-sandbox', '--js-flags=--expose-gc'],
	});
	for (const lane of lanes.length === 0 ? LANES : lanes) {
		const sample = await openLane(browser, fixture.url, lane);
		try {
			const ops = {};
			const semanticChecksums = {};
			for (const operation of operationsFor(lane)) {
				const durations = [];
				for (let index = 0; index < WARMUP + iterations; index++) {
					await sample.page.evaluate((op) => window.__baseUIBench.prepare(op), operation);
					await sample.page.evaluate(() => globalThis.gc?.());
					// Verify in the timed task, so work deferred past the flush cannot pass.
					const result = await sample.page.evaluate((op) => {
						const api = window.__baseUIBench;
						const started = performance.now();
						api.run(op);
						const duration = performance.now() - started;
						return { duration, snapshot: api.verify(op) };
					}, operation);
					await sample.page.evaluate(() => window.__baseUIBench.cleanup());
					if (sample.errors.length !== 0) {
						throw new Error(`${lane}: browser errors: ${sample.errors.join('; ')}`);
					}
					semanticChecksums[operation] = result.snapshot;
					if (index >= WARMUP) durations.push(result.duration);
				}
				ops[operation] = timingStatForJson(summarizeSamples(durations), { p99: true });
			}
			targets.push({
				name: lane,
				ops,
				meta: {
					artifact: fixture.artifact,
					browser: 'chromium',
					chromium: browser.version(),
					instances: INSTANCE_COUNT,
					updatesPerSample: UPDATE_COUNT,
					warmup: WARMUP,
					correctness: 'pass',
					semanticChecksums,
				},
			});
			console.log(`PASS base-ui-components/${lane}: ${iterations} samples per operation`);
		} finally {
			await sample.context.close();
		}
	}
} catch (error) {
	failure = error instanceof Error ? (error.stack ?? error.message) : String(error);
} finally {
	for (const resource of [browser, fixture]) {
		try {
			await resource?.close();
		} catch (error) {
			failure = [failure, String(error)].filter(Boolean).join('\n');
		}
	}
}

if (process.env.BENCH_JSON) {
	const payload = { suite: 'base-ui-components', iterations, targets };
	if (failure) payload.failed = failure;
	fs.writeFileSync(process.env.BENCH_JSON, `${JSON.stringify(payload, null, '\t')}\n`);
}
if (targets.length !== 0) {
	console.table(
		targets.flatMap((target) =>
			Object.entries(target.ops).map(([operation, stat]) => ({
				lane: target.name,
				operation,
				score_ms: Number((stat.score ?? stat.median).toFixed(3)),
				median_ms: Number(stat.median.toFixed(3)),
				p95_ms: Number(stat.p95.toFixed(3)),
				rme_pct: Number(stat.rme.toFixed(1)),
			})),
		),
	);
}
if (failure) {
	console.error(`FAIL base-ui-components: ${failure}`);
	process.exitCode = 1;
}
