export type LabMode = 'blocking' | 'preempt' | 'reuse';
export type LabScenario = 'catalog' | 'suspense' | 'mixed';
export type MixedMutation = 'in-place' | 'prepend' | 'reorder';

export interface CatalogPreset {
	id: string;
	name: string;
	category: string;
	accent: string;
	seed: number;
}

export interface CatalogRowData {
	id: number;
	presetId: string;
	sku: string;
	title: string;
	region: string;
	latencyMs: number;
	throughput: number;
	score: number;
}

export interface BurstResult {
	id: string;
	scenario: LabScenario;
	mode: LabMode;
	modeLabel: string;
	rowCount: number;
	rowCostMs: number;
	totalRowRenders: number;
	wastedRenders: number;
	maxFrameGapMs: number;
	maxKeyWaitMs: number;
	measuredKeys: number;
	expectedKeys: number;
	complete: boolean;
	completionMs: number;
}

export const MODE_META: Record<
	LabMode,
	{ label: string; shortLabel: string; badge: string; description: string }
> = {
	blocking: {
		label: 'Blocking (No Time-Slicing)',
		shortLabel: 'Blocking',
		badge: 'Synchronous',
		description:
			'Plain urgent setState renders every heavy row in one uninterruptible main-thread task. Frames freeze and typing stalls until all rows finish.',
	},
	preempt: {
		label: 'Time-Sliced (Preempts & Restarts)',
		shortLabel: 'Time-Sliced (Preempt)',
		badge: 'Interruptible',
		description:
			'useTransition yields every ~5 ms so typing stays smooth, but an un-memoized composer re-rendered in slice 1 forces every keystroke to roll back and restart from row 0.',
	},
	reuse: {
		label: 'Octane Time-Slicing + Work Reuse',
		shortLabel: 'Octane + Work Reuse',
		badge: 'Zero Waste',
		description:
			'A memoized descendant (or disjoint sibling beside Suspense) commits urgent keystrokes immediately while preserving 100% of already-rendered rows across slices.',
	},
};

export const PRESETS: CatalogPreset[] = [
	{ id: 'edge', name: 'Edge Telemetry', category: 'Network', accent: '#38bdf8', seed: 11 },
	{ id: 'compute', name: 'Compute Fleet', category: 'Clusters', accent: '#a78bfa', seed: 29 },
	{ id: 'storage', name: 'Storage Shards', category: 'Persistence', accent: '#34d399', seed: 47 },
	{ id: 'search', name: 'Search Index', category: 'Retrieval', accent: '#fbbf24', seed: 73 },
];

const REGIONS = ['us-east', 'us-west', 'eu-central', 'ap-northeast', 'sa-east'];
const SERVICES = [
	'gateway',
	'router',
	'scheduler',
	'ingest',
	'compactor',
	'cache',
	'planner',
	'worker',
	'indexer',
	'relay',
];

export function buildCatalogRows(presetId: string, count: number): CatalogRowData[] {
	const preset = PRESETS.find((p) => p.id === presetId) ?? PRESETS[0]!;
	const rows: CatalogRowData[] = new Array(count);
	for (let i = 0; i < count; i++) {
		const h = (i * 2654435761 + preset.seed * 1597334677) >>> 0;
		const region = REGIONS[h % REGIONS.length]!;
		const service = SERVICES[(h >>> 4) % SERVICES.length]!;
		rows[i] = {
			id: i,
			presetId,
			sku: `${preset.id.slice(0, 3).toUpperCase()}-${String(i + 1).padStart(3, '0')}`,
			title: `${preset.name} · ${service}-${(h >>> 8) % 96}`,
			region,
			latencyMs: 4 + ((h >>> 12) % 42),
			throughput: 120 + ((h >>> 16) % 880),
			score: 72 + ((h >>> 20) % 28),
		};
	}
	return rows;
}

/** Deterministic CPU burn simulating heavy per-row formatting/layout calculation. */
export function burnCpu(ms: number): number {
	if (ms <= 0) return 0;
	const end = performance.now() + ms;
	let acc = 0;
	while (performance.now() < end) {
		acc = (acc + 1.0001) % 1024;
	}
	return acc;
}

export interface RunTelemetry {
	active: boolean;
	awaitingFinalFrame: boolean;
	runId: number;
	startedAt: number;
	rowCount: number;
	totalRowRenders: number;
	renderedIds: Set<number>;
	maxFrameGapMs: number;
	maxKeyWaitMs: number;
	measuredKeys: number;
	expectedKeys: number;
	lastHandlerRafMs: number;
	completionMs: number;
	onUpdate: (() => void) | null;
}

export function createRunTelemetry(): RunTelemetry {
	return {
		active: false,
		awaitingFinalFrame: false,
		runId: 0,
		startedAt: 0,
		rowCount: 0,
		totalRowRenders: 0,
		renderedIds: new Set<number>(),
		maxFrameGapMs: 0,
		maxKeyWaitMs: 0,
		measuredKeys: 0,
		expectedKeys: 0,
		lastHandlerRafMs: 0,
		completionMs: 0,
		onUpdate: null,
	};
}

export function beginTelemetryRun(t: RunTelemetry, rowCount: number): number {
	t.runId++;
	t.active = true;
	t.awaitingFinalFrame = false;
	t.startedAt = performance.now();
	t.rowCount = rowCount;
	t.totalRowRenders = 0;
	t.renderedIds.clear();
	t.maxFrameGapMs = 0;
	t.maxKeyWaitMs = 0;
	t.measuredKeys = 0;
	t.expectedKeys = 0;
	t.completionMs = 0;
	t.onUpdate?.();
	return t.runId;
}

export function recordRowRender(t: RunTelemetry, rowId: number): void {
	if (!t.active) return;
	t.totalRowRenders++;
	t.renderedIds.add(rowId);
	t.onUpdate?.();
}

export function recordFrameGap(t: RunTelemetry, gapMs: number): void {
	if (!t.active && !t.awaitingFinalFrame) return;
	if (t.awaitingFinalFrame) t.awaitingFinalFrame = false;
	if (gapMs > t.maxFrameGapMs) {
		t.maxFrameGapMs = gapMs;
		t.onUpdate?.();
	}
}

export function recordKeyWait(t: RunTelemetry, waitMs: number, expectedKeys: number): void {
	t.expectedKeys = expectedKeys;
	t.measuredKeys++;
	if (waitMs > t.maxKeyWaitMs) t.maxKeyWaitMs = waitMs;
	t.onUpdate?.();
}

export function recordHandlerRaf(t: RunTelemetry, lagMs: number): void {
	t.lastHandlerRafMs = lagMs;
	t.onUpdate?.();
}

export function finishTelemetryRun(t: RunTelemetry): void {
	if (!t.active) return;
	t.active = false;
	t.awaitingFinalFrame = true;
	t.completionMs = Math.max(0, performance.now() - t.startedAt);
	t.onUpdate?.();
}

export function wastedRenderCount(t: RunTelemetry): number {
	return Math.max(0, t.totalRowRenders - t.renderedIds.size);
}
