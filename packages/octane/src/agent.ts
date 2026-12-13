// `octane/agent`: the page side of the agent driver in `@octanejs/mcp-server`
// (#2508, #3436). The driver injects this module ahead of the app's own scripts in a
// development page it opens, so the test clock owns the runtime's time from
// boot: between two driver operations nothing moves. A person opening the
// same page never loads it. Apps do not import it.
import type {
	DevtoolsHydrationMismatch,
	DevtoolsSignalEntry,
	DevtoolsSource,
	DevtoolsSourceComponent,
} from './devtools-hook.js';
import { installTestClock } from './testing.js';

interface DevtoolsNode {
	id: number;
	name: string;
	kind: string;
	children: DevtoolsNode[];
}
interface DevtoolsHook {
	getTree(): DevtoolsNode[];
	inspect(id: number): { hooks: Array<{ kind: string; value: unknown }> } | null;
	sourceFor?(el: Element): DevtoolsSource | null;
	getSignals?(): DevtoolsSignalEntry[];
	getHydrationMismatches?(): DevtoolsHydrationMismatch[];
}
interface ProfilerSummaryRow {
	componentId: string;
	component: string;
	file: string;
	attempts: number;
	completed: number;
	bails: number;
	counters?: Record<string, number | null | undefined>;
}
interface ProfilerTimingRow {
	kind: AgentTiming['kind'];
	name: string;
	component: string | null;
	source: string;
	calls: number;
	totalTime: number;
	maxTime: number;
	longTasks: number;
	since: number;
}
interface ProfilerGlobal {
	summary(): ProfilerSummaryRow[];
	timings?(): ProfilerTimingRow[];
}

/** A component and the values of its state hooks, as `state` reports them. */
export interface AgentStateNode {
	name: string;
	state: unknown[];
	children: AgentStateNode[];
}

export type AgentSignalEntry = DevtoolsSignalEntry;
export type AgentHydrationMismatch = DevtoolsHydrationMismatch;

/** Mounted component hook state together with active signals. */
export interface AgentStateSnapshot {
	components: AgentStateNode[];
	signals: AgentSignalEntry[];
}

/** Source location mapping for a rendered DOM element and its owning components. */
export interface AgentSourceEntry {
	tag: string;
	role: string | null;
	name: string | null;
	testId: string | null;
	file: string;
	line: number;
	column: number;
	components: DevtoolsSourceComponent[];
}

/** Render counts for one component since the previous `perf()` call. */
export interface AgentComponentPerf {
	component: string;
	file: string;
	renders: number;
	completed: number;
	bails: number;
}

/** DOM mutation counts since the previous `perf()` call. */
export interface AgentDomMutationCounts {
	total: number;
	addedNodes: number;
	removedNodes: number;
	attributes: number;
	characterData: number;
}

/**
 * Main-thread self time of one handler, effect, cleanup or render call site
 * since the previous `perf()` call: its own time, less the timed calls nested
 * in it.
 */
export interface AgentTiming {
	kind: 'handler' | 'effect' | 'cleanup' | 'render';
	/** The event type, the effect hook, or the rendered component. */
	name: string;
	component: string | null;
	/** `file:line:column`, or `''` when the build recorded none. */
	source: string;
	calls: number;
	time: number;
	/** The slowest call this session, not only since the previous `perf()`. */
	maxTime: number;
	/** Calls over 50 ms, the long-task threshold, which a development page warns about. */
	longTasks: number;
}

/** Per-component render counts, call-site timings and DOM mutation counts since the last call. */
export interface AgentPerfReport {
	renders: AgentComponentPerf[];
	totalRenders: number;
	/** Most time first. */
	timings: AgentTiming[];
	domMutations: AgentDomMutationCounts;
}

export interface OctaneAgent {
	readonly version: 1;
	/** The clock's time in milliseconds. */
	now(): number;
	/** Run the work that is due now, as an input's own task would, without moving time. */
	due(): Promise<number>;
	advance(ms: number): Promise<number>;
	frame(): Promise<number>;
	settle(): Promise<number>;
	/**
	 * Mounted components with their `useState`/`useReducer` values plus active
	 * signals (`signal$`, `derived$`, `query$`), or `null` without the devtools hook.
	 */
	state(): AgentStateSnapshot | null;
	/**
	 * Source locations for rendered elements and their owning components, or `null`
	 * when the runtime devtools hook is absent.
	 */
	sources(): AgentSourceEntry[] | null;
	/**
	 * Per-component render counts, handler, effect and render timings, and DOM
	 * mutation counts since the last `perf()` call, or `null` when the runtime
	 * profiler is absent.
	 */
	perf(): AgentPerfReport | null;
	/**
	 * Hydration mismatches since the last call (or all mismatches with `all: true`),
	 * or `null` when the runtime devtools hook is absent.
	 */
	hydration(options?: { all?: boolean }): AgentHydrationMismatch[] | null;
}

// The runtime records a component under the kind of block that holds it: a
// root, a dynamic position, or its own scope. Blocks for control flow (`@if`,
// `@for`) and portals, and anything the hook cannot name, are not components:
// their children are lifted to the nearest component.
const COMPONENT_KINDS = new Set(['component', 'root', 'dynamic']);
function collect(hook: DevtoolsHook, nodes: DevtoolsNode[]): AgentStateNode[] {
	const out: AgentStateNode[] = [];
	for (const node of nodes) {
		const children = collect(hook, node.children);
		if (!COMPONENT_KINDS.has(node.kind) || node.name === 'Unknown') {
			out.push(...children);
			continue;
		}
		const detail = hook.inspect(node.id);
		const state = (detail?.hooks ?? [])
			.filter((cell) => cell.kind === 'state' || cell.kind === 'reducer')
			.map((cell) => cell.value);
		out.push({ name: node.name, state, children });
	}
	return out;
}

function labelForElement(el: Element): string | null {
	const ariaLabel = el.getAttribute('aria-label');
	if (ariaLabel) return ariaLabel.slice(0, 80);
	if (el.children.length === 0) {
		const text = el.textContent?.trim();
		if (text) return text.slice(0, 80);
	}
	return null;
}

const domMutations: AgentDomMutationCounts = {
	total: 0,
	addedNodes: 0,
	removedNodes: 0,
	attributes: 0,
	characterData: 0,
};

function recordMutations(records: MutationRecord[]): void {
	for (const record of records) {
		domMutations.total++;
		if (record.type === 'childList') {
			domMutations.addedNodes += record.addedNodes.length;
			domMutations.removedNodes += record.removedNodes.length;
		} else if (record.type === 'attributes') {
			domMutations.attributes++;
		} else if (record.type === 'characterData') {
			domMutations.characterData++;
		}
	}
}

let mutationObserver: MutationObserver | null = null;
function ensureMutationObserver(): void {
	if (mutationObserver !== null) return;
	if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
	const target = document.body ?? document.documentElement;
	if (!target) return;
	mutationObserver = new MutationObserver(recordMutations);
	mutationObserver.observe(target, {
		childList: true,
		subtree: true,
		attributes: true,
		characterData: true,
	});
}

if (typeof document !== 'undefined') {
	if (document.body) {
		ensureMutationObserver();
	} else {
		document.addEventListener('DOMContentLoaded', ensureMutationObserver, { once: true });
	}
}

const lastProfilerTotals = new Map<
	string,
	{ attempts: number; completed: number; bails: number }
>();
const lastTimingTotals = new Map<
	string,
	{ since: number; calls: number; time: number; longTasks: number }
>();
let lastHydrationMismatchId = 0;

const clock = installTestClock();
const agent: OctaneAgent = {
	version: 1,
	now: () => clock.now(),
	due: () => clock.advance(0).then(clock.now),
	advance: (ms) => clock.advance(ms).then(clock.now),
	frame: () => clock.frame().then(clock.now),
	settle: () => clock.settle().then(clock.now),
	state() {
		const hook = (globalThis as { __OCTANE_DEVTOOLS__?: DevtoolsHook }).__OCTANE_DEVTOOLS__;
		if (!hook) return null;
		return {
			components: collect(hook, hook.getTree()),
			signals: typeof hook.getSignals === 'function' ? hook.getSignals() : [],
		};
	},
	sources() {
		const hook = (globalThis as { __OCTANE_DEVTOOLS__?: DevtoolsHook }).__OCTANE_DEVTOOLS__;
		if (!hook || typeof hook.sourceFor !== 'function' || typeof document === 'undefined') {
			return null;
		}
		const root = document.body ?? document.documentElement;
		if (!root) return [];
		const out: AgentSourceEntry[] = [];
		for (const el of root.querySelectorAll('*')) {
			const src = hook.sourceFor(el);
			if (src === null) continue;
			out.push({
				tag: el.localName,
				role: el.getAttribute('role'),
				name: labelForElement(el),
				testId: el.getAttribute('data-testid'),
				file: src.file,
				line: src.line,
				column: src.column,
				components: src.components,
			});
		}
		return out;
	},
	perf() {
		ensureMutationObserver();
		if (mutationObserver !== null) recordMutations(mutationObserver.takeRecords());
		const profiler = (globalThis as { __OCTANE_PROFILER__?: ProfilerGlobal }).__OCTANE_PROFILER__;
		if (!profiler || typeof profiler.summary !== 'function') return null;
		const renders: AgentComponentPerf[] = [];
		let totalRenders = 0;
		for (const row of profiler.summary()) {
			const prev = lastProfilerTotals.get(row.componentId);
			const lifetimeRender = row.counters?.['component.render'];
			const attempts = Number(lifetimeRender ?? row.attempts) || 0;
			const suspended = Number(row.counters?.['component.renderSuspended']) || 0;
			const errored = Number(row.counters?.['component.renderErrored']) || 0;
			const completed =
				lifetimeRender !== undefined && lifetimeRender !== null
					? Math.max(0, attempts - suspended - errored)
					: Number(row.completed) || 0;
			const bails = Number(row.counters?.['component.bailout'] ?? row.bails) || 0;
			const deltaAttempts =
				prev === undefined || attempts < prev.attempts ? attempts : attempts - prev.attempts;
			const deltaCompleted =
				prev === undefined || completed < prev.completed ? completed : completed - prev.completed;
			const deltaBails = prev === undefined || bails < prev.bails ? bails : bails - prev.bails;
			lastProfilerTotals.set(row.componentId, { attempts, completed, bails });
			if (deltaAttempts > 0 || deltaBails > 0) {
				totalRenders += deltaAttempts;
				renders.push({
					component: row.component,
					file: row.file,
					renders: deltaAttempts,
					completed: deltaCompleted,
					bails: deltaBails,
				});
			}
		}
		const timings: AgentTiming[] = [];
		for (const row of typeof profiler.timings === 'function' ? profiler.timings() : []) {
			const key = `${row.kind}\0${row.name}\0${row.component}\0${row.source}`;
			const prev = lastTimingTotals.get(key);
			// A clear() or an eviction starts a new row, whose totals restart.
			const base = prev === undefined || prev.since !== row.since ? null : prev;
			lastTimingTotals.set(key, {
				since: row.since,
				calls: row.calls,
				time: row.totalTime,
				longTasks: row.longTasks,
			});
			const calls = row.calls - (base?.calls ?? 0);
			if (calls === 0) continue;
			timings.push({
				kind: row.kind,
				name: row.name,
				component: row.component,
				source: row.source,
				calls,
				time: row.totalTime - (base?.time ?? 0),
				maxTime: row.maxTime,
				longTasks: row.longTasks - (base?.longTasks ?? 0),
			});
		}
		timings.sort((a, b) => b.time - a.time);
		const snapshot: AgentDomMutationCounts = { ...domMutations };
		domMutations.total = 0;
		domMutations.addedNodes = 0;
		domMutations.removedNodes = 0;
		domMutations.attributes = 0;
		domMutations.characterData = 0;
		return { renders, totalRenders, timings, domMutations: snapshot };
	},
	hydration(options) {
		const hook = (globalThis as { __OCTANE_DEVTOOLS__?: DevtoolsHook }).__OCTANE_DEVTOOLS__;
		if (!hook || typeof hook.getHydrationMismatches !== 'function') return null;
		const all = hook.getHydrationMismatches();
		if (options?.all === true) return all;
		const slice = all.filter((entry) => entry.id > lastHydrationMismatchId);
		const latestId = all.length > 0 ? all[all.length - 1].id : lastHydrationMismatchId;
		if (latestId > lastHydrationMismatchId) lastHydrationMismatchId = latestId;
		return slice;
	},
};
(globalThis as { __OCTANE_AGENT__?: OctaneAgent }).__OCTANE_AGENT__ = agent;
