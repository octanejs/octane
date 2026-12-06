// Head-to-head browser responsiveness benchmark for cooperative time-slicing:
// Octane vs. React 19 in production headless Chromium under 6x CPU throttling.
//
//   node benchmarks/time-slicing/run.mjs [samples]
//   node benchmarks/bench.mjs --quick time-slicing
//   node benchmarks/bench.mjs time-slicing
//
// Measures controlled typing while driving heavy transition, useDeferredValue,
// <Suspense> transition, and hidden <Activity> prerender workloads.
import fs from 'node:fs';
import path from 'node:path';
import { launchBrowser } from '../../test-utils/playwright-browser.ts';
import { summarizeSamples } from '../lib/stats.mjs';
import { measureBacklog, serveBacklogs } from '../scheduler-responsiveness/browser-backlogs.mjs';

const SCENARIOS = [
	'deferred-list',
	'transition-list',
	'transition-list-update',
	'suspense-transition-list',
	'suspense-reveal',
	'activity-prerender',
];
const TARGETS = ['octane', 'react'];

const positionalSamples = process.argv.slice(2).find((arg) => /^\d+$/.test(arg));
const samples =
	positionalSamples !== undefined
		? Number(positionalSamples)
		: process.argv.includes('--quick')
			? 1
			: 5;
const cpuRate = Number(process.argv.find((arg) => arg.startsWith('--cpu='))?.slice(6) ?? 6);
const count = Number(process.argv.find((arg) => arg.startsWith('--count='))?.slice(8) ?? 100);
const workMs = Number(process.argv.find((arg) => arg.startsWith('--work-ms='))?.slice(10) ?? 2);
const memory = process.argv.includes('--memory');
const onlyScenarios = process.argv
	.find((arg) => arg.startsWith('--scenario='))
	?.slice(11)
	.split(',');
const onlyTargets = process.argv
	.find((arg) => arg.startsWith('--target='))
	?.slice(9)
	.split(',');
const source = process.argv.slice(2).find((arg) => !arg.startsWith('--') && !/^\d+$/.test(arg));

const activeScenarios = onlyScenarios
	? SCENARIOS.filter((s) => onlyScenarios.includes(s))
	: SCENARIOS;
const activeTargets = onlyTargets ? TARGETS.filter((t) => onlyTargets.includes(t)) : TARGETS;

const server = await serveBacklogs(source);
let browser;
try {
	browser = await launchBrowser({ headless: true });
	const resultsByTarget = new Map(activeTargets.map((t) => [t, {}]));
	const summaryRows = [];

	for (const scenario of activeScenarios) {
		const options = { count, mode: 'ready', workMs, cpuRate, memory };
		for (const target of activeTargets) {
			// Warmup sample, excluded from measurements.
			await measureBacklog(browser, server.url, scenario, target, options);
			const runs = [];
			for (let i = 0; i < samples; i++) {
				runs.push(await measureBacklog(browser, server.url, scenario, target, options));
			}
			const completion = summarizeSamples(runs.map((r) => r.completionMs));
			const maxTask = summarizeSamples(runs.map((r) => r.maxTaskMs));
			const maxInputGap = summarizeSamples(runs.map((r) => r.maxInputGapMs));
			const frames = summarizeSamples(runs.map((r) => r.framesDuringWork));
			const paints = summarizeSamples(runs.map((r) => r.paintsDuringWork));
			const inputsBefore = summarizeSamples(runs.map((r) => r.inputsBeforeCompletion));
			// Chromium censors Event Timing below 16 ms; null means every interaction
			// stayed under the 16 ms floor.
			const eventTimingP99Values = runs.map((r) => r.eventTiming?.p99 ?? r.eventTimingFloorMs);
			const eventTimingP99 = summarizeSamples(eventTimingP99Values);

			const ops = resultsByTarget.get(target);
			ops[`${scenario}_completion_ms`] = completion;
			ops[`${scenario}_max_task_ms`] = maxTask;
			ops[`${scenario}_event_timing_p99_ms`] = eventTimingP99;
			ops[`${scenario}_max_input_gap_ms`] = maxInputGap;
			ops[`${scenario}_inputs_before_completion`] = inputsBefore;
			ops[`${scenario}_frames_during_work`] = frames;
			ops[`${scenario}_paints_during_work`] = paints;

			summaryRows.push({
				scenario,
				target,
				completionMs: completion.median,
				maxTaskMs: maxTask.median,
				eventTimingP99Ms: eventTimingP99.median,
				allBelowFloor: runs.every((r) => r.eventTiming === null),
				maxInputGapMs: maxInputGap.median,
				inputsBeforeCompletion: inputsBefore.median,
				framesDuringWork: frames.median,
				paintsDuringWork: paints.median,
			});
		}
	}

	const fmt = (n) => n.toFixed(1);
	console.log(
		`\nTime-slicing browser responsiveness (${samples} sample${samples === 1 ? '' : 's'}, ${cpuRate}x CPU, ${count} rows x ${workMs} ms):`,
	);
	console.log(
		'| Scenario | Target | Completion (ms) | Max RunTask (ms) | Event Timing p99 (ms) | Max Input Gap (ms) | Inputs Before Done | Frames / Paints |',
	);
	console.log('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |');
	for (const row of summaryRows) {
		const inp = row.allBelowFloor ? '<16.0' : fmt(row.eventTimingP99Ms);
		console.log(
			`| ${row.scenario} | ${row.target} | ${fmt(row.completionMs)} | ${fmt(row.maxTaskMs)} | ${inp} | ${fmt(row.maxInputGapMs)} | ${row.inputsBeforeCompletion} | ${row.framesDuringWork} / ${row.paintsDuringWork} |`,
		);
	}

	const payload = {
		suite: 'time-slicing',
		iterations: samples,
		targets: activeTargets.map((name) => ({
			name,
			ops: resultsByTarget.get(name),
		})),
		meta: {
			environment: {
				node: process.version,
				chromium: browser.version(),
				platform: process.platform,
				arch: process.arch,
			},
			options: { samples, cpuRate, count, workMs, memory, scenarios: activeScenarios },
			bundleBytes: server.bundleBytes,
		},
	};
	if (process.env.BENCH_JSON) {
		fs.mkdirSync(path.dirname(process.env.BENCH_JSON), { recursive: true });
		fs.writeFileSync(process.env.BENCH_JSON, JSON.stringify(payload, null, '\t') + '\n');
	}
} finally {
	await browser?.close();
	await server.close();
}
