import {
	memo,
	startTransition,
	use,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useTransition,
} from 'octane';
import {
	MODE_META,
	PRESETS,
	beginTelemetryRun,
	buildCatalogRows,
	burnCpu,
	createRunTelemetry,
	finishTelemetryRun,
	recordFrameGap,
	recordHandlerRaf,
	recordKeyWait,
	recordRowRender,
	wastedRenderCount,
	type BurstResult,
	type CatalogRowData,
	type LabMode,
	type LabScenario,
	type MixedMutation,
	type RunTelemetry,
} from './data.ts';

interface ComposerProps {
	telemetry: RunTelemetry;
	modeLabel: string;
	parentSyncTag?: string | undefined;
	onCoupledInput?: (() => void) | undefined;
	onFirstInput?: (() => void) | undefined;
}

function DraftComposerBase(props: ComposerProps) @{
	const [draft, setDraft] = useState('');
	const [keyCount, setKeyCount] = useState(0);
	const firstFiredRef = useRef(false);

	<div class="panel" data-testid="composer-panel">
		<div class="panel-head">
			<h2 class="panel-title">Interactive Notes Composer</h2>
			<span class="status-pill" data-testid="composer-isolation">
				{props.parentSyncTag === undefined ? 'Isolated (memo)' : 'Coupled (un-memoized)'}
			</span>
		</div>
		<p class="mode-desc">
			{props.parentSyncTag === undefined
				? 'Memoized descendant: bails out during parent transitions so typing commits immediately and reuses paused rows.'
				: 'Un-memoized descendant receiving changing parent state: re-renders in slice 1, forcing every keystroke to preempt and restart.'}
		</p>
		<label class="control-label" for="composer-input">
			Type continuously while switching datasets or revealing Suspense
		</label>
		<input
			id="composer-input"
			data-testid="composer-input"
			class="composer-input"
			type="text"
			placeholder="Type here during a heavy render..."
			value={draft}
			onInput={(event) => {
				const started = performance.now();
				const next = (event.currentTarget as HTMLInputElement).value;
				setDraft(next);
				setKeyCount((c) => c + 1);
				props.onCoupledInput?.();
				if (!firstFiredRef.current && props.onFirstInput !== undefined) {
					firstFiredRef.current = true;
					props.onFirstInput();
				}
				requestAnimationFrame(() => {
					recordHandlerRaf(props.telemetry, performance.now() - started);
				});
			}}
		/>
		<div class="composer-echo" data-testid="composer-echo">
			{draft.length > 0 ? draft : 'Waiting for keystrokes...'}
		</div>
		<div class="composer-meta">
			<span data-testid="composer-key-count">{`Keystrokes: ${keyCount}`}</span>
			<span>{props.modeLabel as string}</span>
			@if (props.parentSyncTag !== undefined) {
				<span data-testid="composer-coupled-tag">{`Sync: ${props.parentSyncTag}`}</span>
			}
		</div>
	</div>
}

const MemoDraftComposer = memo(DraftComposerBase);

interface HeavyRowProps {
	row: CatalogRowData;
	rowCostMs: number;
	failAtRow: number;
	telemetry: RunTelemetry;
}

function HeavyRow(props: HeavyRowProps) @{
	const renderCountRef = useRef(0);
	if (props.failAtRow >= 0 && props.row.id === props.failAtRow) {
		throw new Error(`Telemetry shard fault at row #${props.row.id + 1} (${props.row.sku})`);
	}
	renderCountRef.current++;
	burnCpu(props.rowCostMs);
	recordRowRender(props.telemetry, props.row.id);

	<li
		class="row-item"
		data-row-id={String(props.row.id)}
		data-render-count={String(renderCountRef.current)}
	>
		<span class="row-sku">{props.row.sku as string}</span>
		<span class="row-title">{props.row.title as string}</span>
		<span class="row-region">{props.row.region as string}</span>
		<span class="row-num">{`${props.row.latencyMs} ms`}</span>
		<span class="row-num">{`${props.row.score}%`}</span>
	</li>
}

interface CatalogStageProps {
	mode: LabMode;
	rowCount: number;
	rowCostMs: number;
	injectFault: boolean;
	telemetry: RunTelemetry;
	burstBusy: boolean;
	onRunBurst: () => void;
	onCompareAll: () => void;
	onClearFault: () => void;
	onRunSettled: () => void;
	exposeTrigger: (fn: (presetId: string) => void) => void;
}

function CatalogListBoundary(props: {
	presetId: string;
	revision: number;
	rows: CatalogRowData[];
	rowCostMs: number;
	failAtRow: number;
	telemetry: RunTelemetry;
	onRecover: () => void;
}) @{
	@try {
		<ul class="row-list" data-testid="catalog-rows">
			@for (const row of props.rows; key `${props.presetId}:${props.revision}:${row.id}`) {
				<HeavyRow
					row={row}
					rowCostMs={props.rowCostMs}
					failAtRow={props.failAtRow}
					telemetry={props.telemetry}
				/>
			}
		</ul>
	} @catch (err) {
		<div class="error-box" data-testid="slice-error-boundary">
			<strong>Mid-slice render fault caught cleanly by @try/@catch</strong>
			<span>{err instanceof Error ? err.message : String(err)}</span>
			<button
				type="button"
				class="action-btn"
				data-testid="recover-fault-btn"
				onClick={props.onRecover}
			>
				Clear Fault &amp; Recover
			</button>
		</div>
	}
}

const MemoCatalogListBoundary = memo(CatalogListBoundary);

function CatalogStage(props: CatalogStageProps) @{
	const [isPending, start] = useTransition();
	const [presetId, setPresetId] = useState('edge');
	const [revision, setRevision] = useState(0);
	const [errorResetKey, setErrorResetKey] = useState(0);
	const settledRunRef = useRef(0);

	const triggerPreset = (nextPreset: string) => {
		const targetPreset = nextPreset === presetId ? nextPreset : nextPreset;
		beginTelemetryRun(props.telemetry, props.rowCount);
		if (props.mode === 'blocking') {
			setPresetId(targetPreset);
			setRevision((r) => r + 1);
		} else {
			start(() => {
				setPresetId(targetPreset);
				setRevision((r) => r + 1);
			});
		}
	};

	props.exposeTrigger(triggerPreset);

	useEffect(() => {
		if (props.telemetry.active && props.telemetry.runId !== settledRunRef.current && !isPending) {
			settledRunRef.current = props.telemetry.runId;
			finishTelemetryRun(props.telemetry);
			props.onRunSettled();
		}
	}, [presetId, revision, isPending]);

	const rows = useMemo(
		() => buildCatalogRows(presetId, props.rowCount),
		[presetId, props.rowCount],
	);
	const handleRecover = useCallback(() => {
		props.onClearFault();
		setErrorResetKey((k) => k + 1);
		finishTelemetryRun(props.telemetry);
	}, [props.onClearFault, props.telemetry]);
	const failAtRow = props.injectFault ? Math.floor(props.rowCount / 2) : -1;
	const modeLabel = MODE_META[props.mode].shortLabel;

	<div class="stage-grid">
		@if (props.mode === 'reuse') {
			<MemoDraftComposer telemetry={props.telemetry} modeLabel={modeLabel} />
		} @else if (props.mode === 'preempt') {
			<DraftComposerBase
				telemetry={props.telemetry}
				modeLabel={modeLabel}
				parentSyncTag={`${presetId}#${revision}`}
			/>
		} @else {
			<MemoDraftComposer telemetry={props.telemetry} modeLabel={modeLabel} />
		}

		<div class="panel" data-testid="catalog-panel">
			<div class="panel-head">
				<h2 class="panel-title">Heavy Analytical Catalog</h2>
				<span
					class="status-pill"
					data-testid="catalog-status"
					data-state={isPending ? 'pending' : 'idle'}
				>
					{isPending ? 'rendering slices...' : `idle · ${presetId} (#${revision})`}
				</span>
			</div>

			<div class="preset-row">
				@for (const preset of PRESETS; key preset.id) {
					<button
						type="button"
						class="preset-btn"
						data-testid={`preset-${preset.id}`}
						aria-pressed={preset.id === presetId ? 'true' : 'false'}
						onClick={() => triggerPreset(preset.id)}
					>
						{preset.name as string}
					</button>
				}
				<button
					type="button"
					class="action-btn"
					data-testid="run-burst-btn"
					disabled={props.burstBusy}
					onClick={() => props.onRunBurst()}
				>
					Run 6-Keystroke Burst
				</button>
				<button
					type="button"
					class="action-btn primary"
					data-testid="compare-all-btn"
					disabled={props.burstBusy}
					onClick={() => props.onCompareAll()}
				>
					Compare All 3 Modes
				</button>
			</div>

			<MemoCatalogListBoundary
				key={errorResetKey}
				presetId={presetId}
				revision={revision}
				rows={rows}
				rowCostMs={props.rowCostMs}
				failAtRow={failAtRow}
				telemetry={props.telemetry}
				onRecover={handleRecover}
			/>
		</div>
	</div>
}

interface SuspenseReportPayload {
	presetId: string;
	revision: number;
	rows: CatalogRowData[];
}

function SuspenseReportRows(props: {
	promise: Promise<SuspenseReportPayload>;
	rowCostMs: number;
	failAtRow: number;
	telemetry: RunTelemetry;
	onRevealCommitted: () => void;
}) @{
	const payload = use(props.promise);
	useEffect(() => {
		if (props.telemetry.active) {
			finishTelemetryRun(props.telemetry);
			props.onRevealCommitted();
		}
	}, [payload.revision]);

	<ul class="row-list" data-testid="suspense-rows">
		@for (const row of payload.rows; key `${payload.presetId}:${payload.revision}:${row.id}`) {
			<HeavyRow
				row={row}
				rowCostMs={props.rowCostMs}
				failAtRow={props.failAtRow}
				telemetry={props.telemetry}
			/>
		}
	</ul>
}

const MemoSuspenseReportRows = memo(SuspenseReportRows);

interface MixedListEntry {
	key: string;
	kind: 'composer' | 'row';
	row?: CatalogRowData | undefined;
}

function IntraComposerRowBase(props: ComposerProps) @{
	const [draft, setDraft] = useState('');
	const [keyCount, setKeyCount] = useState(0);

	<li class="row-item-composer" data-testid="intra-composer-row">
		<div class="panel-head">
			<strong>Pinned Composer Row (inside the same @for list)</strong>
			<span class="status-pill" data-testid="composer-isolation">
				{props.parentSyncTag === undefined ? 'Intra-@for Memo (0 waste)' : 'Coupled Row (preempts)'}
			</span>
		</div>
		<input
			id="composer-input"
			data-testid="composer-input"
			class="composer-input"
			type="text"
			placeholder="Type inside row #0 while rows #1..N slice..."
			value={draft}
			onInput={(event) => {
				const started = performance.now();
				const next = (event.currentTarget as HTMLInputElement).value;
				setDraft(next);
				setKeyCount((c) => c + 1);
				requestAnimationFrame(() => {
					recordHandlerRaf(props.telemetry, performance.now() - started);
				});
			}}
		/>
		<div class="composer-meta">
			<span class="composer-echo" data-testid="composer-echo">
				{draft.length > 0 ? draft : 'Waiting for keystrokes...'}
			</span>
			<span data-testid="composer-key-count">{`Keystrokes: ${keyCount}`}</span>
			<span>{props.modeLabel as string}</span>
			@if (props.parentSyncTag !== undefined) {
				<span data-testid="composer-coupled-tag">{`Sync: ${props.parentSyncTag}`}</span>
			}
		</div>
	</li>
}

const MemoIntraComposerRow = memo(IntraComposerRowBase);

function MixedListBoundary(props: {
	entries: MixedListEntry[];
	mode: LabMode;
	modeLabel: string;
	parentSyncTag: string;
	rowCostMs: number;
	failAtRow: number;
	telemetry: RunTelemetry;
	onRecover: () => void;
}) @{
	<ul class="row-list" data-testid="mixed-rows">
		@for (const entry of props.entries; key entry.key) {
			@if (entry.kind === 'composer') {
				@if (props.mode === 'preempt') {
					<IntraComposerRowBase
						telemetry={props.telemetry}
						modeLabel={props.modeLabel}
						parentSyncTag={props.parentSyncTag}
					/>
				} @else {
					<MemoIntraComposerRow telemetry={props.telemetry} modeLabel={props.modeLabel} />
				}
			} @else {
				@try {
					<HeavyRow
						row={entry.row!}
						rowCostMs={props.rowCostMs}
						failAtRow={props.failAtRow}
						telemetry={props.telemetry}
					/>
				} @catch (err) {
					<li class="error-box" data-testid="slice-error-boundary">
						<strong>Row fault caught by @try/@catch</strong>
						<span>{err instanceof Error ? err.message : String(err)}</span>
						<button
							type="button"
							class="action-btn"
							data-testid="recover-fault-btn"
							onClick={props.onRecover}
						>
							Clear Fault &amp; Recover
						</button>
					</li>
				}
			}
		}
	</ul>
}

const MemoMixedListBoundary = memo(MixedListBoundary);

interface MixedStageProps {
	mode: LabMode;
	rowCount: number;
	rowCostMs: number;
	injectFault: boolean;
	telemetry: RunTelemetry;
	burstBusy: boolean;
	onRunBurst: () => void;
	onCompareAll: () => void;
	onClearFault: () => void;
	onRunSettled: () => void;
	exposeTrigger: (fn: (presetId: string) => void) => void;
}

function MixedListStage(props: MixedStageProps) @{
	const [isPending, start] = useTransition();
	const [presetId, setPresetId] = useState('edge');
	const [revision, setRevision] = useState(0);
	const [mutation, setMutation] = useState<MixedMutation>('in-place');
	const [prependedCount, setPrependedCount] = useState(0);
	const [reversed, setReversed] = useState(false);
	const [errorResetKey, setErrorResetKey] = useState(0);
	const settledRunRef = useRef(0);

	const triggerMixed = (nextPreset: string, nextMutation: MixedMutation = 'in-place') => {
		const nextPrepended = nextMutation === 'prepend' ? prependedCount + 6 : 0;
		const expectedRows = props.rowCount + nextPrepended;
		beginTelemetryRun(props.telemetry, expectedRows);
		const apply = () => {
			setPresetId(nextPreset);
			setMutation(nextMutation);
			setPrependedCount(nextPrepended);
			setReversed((prev) => (nextMutation === 'reorder' ? !prev : false));
			setRevision((r) => r + 1);
		};
		if (props.mode === 'blocking') {
			apply();
		} else {
			start(apply);
		}
	};

	props.exposeTrigger((nextPreset) => triggerMixed(nextPreset, 'in-place'));

	useEffect(() => {
		if (props.telemetry.active && props.telemetry.runId !== settledRunRef.current && !isPending) {
			settledRunRef.current = props.telemetry.runId;
			finishTelemetryRun(props.telemetry);
			props.onRunSettled();
		}
	}, [presetId, revision, isPending]);

	const entries = useMemo<MixedListEntry[]>(() => {
		const baseRows = buildCatalogRows(presetId, props.rowCount);
		const orderedBase = reversed ? [...baseRows].reverse() : baseRows;
		const prependedRows: MixedListEntry[] = [];
		if (prependedCount > 0) {
			const extra = buildCatalogRows(presetId, prependedCount);
			for (let i = 0; i < prependedCount; i++) {
				const row = extra[i]!;
				const id = -(prependedCount - i);
				prependedRows.push({
					key: `prepend:${id}`,
					kind: 'row',
					row: {
						...row,
						id,
						sku: `NEW-${String(prependedCount - i).padStart(3, '0')}`,
						title: `Prepended · ${row.title}`,
					},
				});
			}
		}
		const list: MixedListEntry[] = [
			...prependedRows,
			{ key: 'composer', kind: 'composer' },
			...orderedBase.map((row): MixedListEntry => ({
				key: `row:${row.id}`,
				kind: 'row',
				row: { ...row, title: `${row.title} · rev ${revision}` },
			})),
		];
		return list;
	}, [presetId, props.rowCount, revision, prependedCount, reversed]);

	const handleRecover = useCallback(() => {
		props.onClearFault();
		setErrorResetKey((k) => k + 1);
		finishTelemetryRun(props.telemetry);
	}, [props.onClearFault, props.telemetry]);

	const failAtRow = props.injectFault ? Math.floor(props.rowCount / 2) : -1;
	const modeLabel = MODE_META[props.mode].shortLabel;

	<div class="mixed-stage">
		<div class="panel" data-testid="mixed-panel">
			<div class="panel-head">
				<h2 class="panel-title">Intra-@for Mixed List &amp; Keyed Slicing</h2>
				<span
					class="status-pill"
					data-testid="mixed-status"
					data-state={isPending ? 'pending' : 'idle'}
				>
					{isPending ? 'rendering slices...' : `idle · ${mutation} · ${presetId} (#${revision})`}
				</span>
			</div>
			<p class="mode-desc">
				The pinned composer lives inside the exact same @for list as the heavy rows. In-place
				updates reuse 100% of paused rows (0 waste via ForSliceRange), while Prepend and Reorder
				exercise O(1) suffix, pure-insert, and middle-walk slicing.
			</p>

			<div class="preset-row">
				<button
					type="button"
					class="preset-btn"
					data-testid="mixed-action-in-place"
					onClick={() => triggerMixed(presetId === 'edge' ? 'compute' : 'edge', 'in-place')}
				>
					Update In-Place (0 Waste)
				</button>
				<button
					type="button"
					class="preset-btn"
					data-testid="mixed-action-prepend"
					onClick={() => triggerMixed('storage', 'prepend')}
				>
					Prepend 6 Rows (O(1) Suffix)
				</button>
				<button
					type="button"
					class="preset-btn"
					data-testid="mixed-action-reorder"
					onClick={() => triggerMixed('search', 'reorder')}
				>
					Reorder Middle (O(1) LIS)
				</button>
				<button
					type="button"
					class="action-btn"
					data-testid="mixed-burst-btn"
					disabled={props.burstBusy}
					onClick={() => props.onRunBurst()}
				>
					Run 6-Keystroke Burst
				</button>
				<button
					type="button"
					class="action-btn primary"
					data-testid="mixed-compare-all-btn"
					disabled={props.burstBusy}
					onClick={() => props.onCompareAll()}
				>
					Compare All 3 Modes
				</button>
			</div>

			<MemoMixedListBoundary
				key={errorResetKey}
				entries={entries}
				mode={props.mode}
				modeLabel={modeLabel}
				parentSyncTag={`${presetId}#${revision}`}
				rowCostMs={props.rowCostMs}
				failAtRow={failAtRow}
				telemetry={props.telemetry}
				onRecover={handleRecover}
			/>
		</div>
	</div>
}

interface SuspenseStageProps {
	mode: LabMode;
	rowCount: number;
	rowCostMs: number;
	injectFault: boolean;
	telemetry: RunTelemetry;
	burstBusy: boolean;
	onRunBurst: () => void;
	onClearFault: () => void;
	onRunSettled: () => void;
	exposeTrigger: (fn: (presetId: string) => void) => void;
}

function SuspenseStage(props: SuspenseStageProps) @{
	const [reportPromise, setReportPromise] = useState<Promise<SuspenseReportPayload> | null>(null);
	const [blockingPayload, setBlockingPayload] = useState<SuspenseReportPayload | null>(null);
	const [blockingLoading, setBlockingLoading] = useState(false);
	const [activePreset, setActivePreset] = useState('edge');
	const [revision, setRevision] = useState(0);
	const [coupledKeystrokes, setCoupledKeystrokes] = useState(0);
	const [errorResetKey, setErrorResetKey] = useState(0);

	useEffect(() => {
		if (props.mode === 'blocking' && blockingPayload !== null && props.telemetry.active) {
			finishTelemetryRun(props.telemetry);
			props.onRunSettled();
		}
	}, [blockingPayload]);

	const triggerReport = (nextPreset: string) => {
		const nextRev = revision + 1;
		setActivePreset(nextPreset);
		setRevision(nextRev);
		const payload: SuspenseReportPayload = {
			presetId: nextPreset,
			revision: nextRev,
			rows: buildCatalogRows(nextPreset, props.rowCount),
		};
		if (props.mode === 'blocking') {
			setReportPromise(null);
			setBlockingPayload(null);
			setBlockingLoading(true);
			setTimeout(() => {
				beginTelemetryRun(props.telemetry, props.rowCount);
				setBlockingLoading(false);
				setBlockingPayload(payload);
			}, 40);
		} else {
			setBlockingLoading(false);
			setBlockingPayload(null);
			let resolve!: (p: SuspenseReportPayload) => void;
			const promise = new Promise<SuspenseReportPayload>((r) => {
				resolve = r;
			});
			// Install transition drivers so Suspense hidden reveals slice cooperatively.
			startTransition(() => {});
			setReportPromise(promise);
			setTimeout(() => {
				beginTelemetryRun(props.telemetry, props.rowCount);
				resolve(payload);
			}, 40);
		}
	};

	props.exposeTrigger(triggerReport);

	const failAtRow = props.injectFault ? Math.floor(props.rowCount / 2) : -1;
	const modeLabel = MODE_META[props.mode].shortLabel;

	<div class="stage-grid">
		@if (props.mode === 'preempt') {
			<DraftComposerBase
				telemetry={props.telemetry}
				modeLabel={modeLabel}
				parentSyncTag={`${activePreset}#${revision} · k${coupledKeystrokes}`}
				onCoupledInput={() => setCoupledKeystrokes((k) => k + 1)}
			/>
		} @else {
			<MemoDraftComposer telemetry={props.telemetry} modeLabel={modeLabel} />
		}

		<div class="panel" data-testid="suspense-panel">
			<div class="panel-head">
				<h2 class="panel-title">Async Suspense Hidden-Reveal Replay</h2>
				<span class="status-pill" data-testid="suspense-status">
					{reportPromise === null && blockingPayload === null && !blockingLoading
						? 'ready'
						: `${activePreset} · rev ${revision}`}
				</span>
			</div>

			<div class="preset-row">
				@for (const preset of PRESETS; key preset.id) {
					<button
						type="button"
						class="preset-btn"
						data-testid={`suspense-preset-${preset.id}`}
						onClick={() => triggerReport(preset.id)}
					>
						{`Load ${preset.name}`}
					</button>
				}
				<button
					type="button"
					class="action-btn"
					data-testid="suspense-burst-btn"
					disabled={props.burstBusy}
					onClick={() => props.onRunBurst()}
				>
					Run Suspense Reveal Burst
				</button>
			</div>

			<div key={errorResetKey}>
				@if (props.mode === 'blocking') {
					@if (blockingLoading) {
						<div class="fallback-box" data-testid="suspense-pending">
							<strong>Loading async report ({activePreset as string})...</strong>
							<span class="mode-desc">
								Blocking mode: once data arrives, all {String(props.rowCount)} rows mount in a
								single synchronous task that freezes the heartbeat.
							</span>
						</div>
					} @else if (blockingPayload !== null) {
						@try {
							<ul class="row-list" data-testid="suspense-rows">
								@for (
									const row of blockingPayload.rows;
									key `${blockingPayload.presetId}:${blockingPayload.revision}:${row.id}`
								) {
									<HeavyRow
										row={row}
										rowCostMs={props.rowCostMs}
										failAtRow={failAtRow}
										telemetry={props.telemetry}
									/>
								}
							</ul>
						} @catch (err) {
							<div class="error-box" data-testid="slice-error-boundary">
								<strong>Report fault caught by @try/@catch</strong>
								<span>{err instanceof Error ? err.message : String(err)}</span>
								<button
									type="button"
									class="action-btn"
									data-testid="recover-fault-btn"
									onClick={() => {
										props.onClearFault();
										setBlockingPayload(null);
										setErrorResetKey((k) => k + 1);
										finishTelemetryRun(props.telemetry);
									}}
								>
									Clear Fault &amp; Reset
								</button>
							</div>
						}
					} @else {
						<div class="fallback-box" data-testid="suspense-empty">
							<strong>Click any dataset or Run Suspense Reveal Burst</strong>
							<span class="mode-desc">
								Compares blocking synchronous report reveal against Octane sliced Suspense
								hidden-reveal replay with paused-work reuse.
							</span>
						</div>
					}
				} @else if (reportPromise === null) {
					<div class="fallback-box" data-testid="suspense-empty">
						<strong>Click any dataset or Run Suspense Reveal Burst</strong>
						<span class="mode-desc">
							Loads an async report through @try/@pending, then reveals {String(props.rowCount)}{' '}
							heavy rows while keeping urgent typing in the sibling composer smooth and preserving
							paused reveal work.
						</span>
					</div>
				} @else {
					@try {
						<MemoSuspenseReportRows
							promise={reportPromise}
							rowCostMs={props.rowCostMs}
							failAtRow={failAtRow}
							telemetry={props.telemetry}
							onRevealCommitted={props.onRunSettled}
						/>
					} @pending {
						<div class="fallback-box" data-testid="suspense-pending">
							<strong>Loading async report ({activePreset as string})...</strong>
							<span class="mode-desc">
								Start typing now — once the promise resolves, Octane slices the hidden reveal and
								reuses completed rows across every keystroke.
							</span>
						</div>
					} @catch (err) {
						<div class="error-box" data-testid="slice-error-boundary">
							<strong>Suspense reveal fault caught by @try/@catch</strong>
							<span>{err instanceof Error ? err.message : String(err)}</span>
							<button
								type="button"
								class="action-btn"
								data-testid="recover-fault-btn"
								onClick={() => {
									props.onClearFault();
									setReportPromise(null);
									setErrorResetKey((k) => k + 1);
									finishTelemetryRun(props.telemetry);
								}}
							>
								Clear Fault &amp; Reset
							</button>
						</div>
					}
				}
			</div>
		</div>
	</div>
}

export function App() @{
	const [scenario, setScenario] = useState<LabScenario>('catalog');
	const [mode, setMode] = useState<LabMode>('reuse');
	const [rowCount, setRowCount] = useState(100);
	const [rowCostMs, setRowCostMs] = useState(2);
	const [injectFault, setInjectFault] = useState(false);
	const [burstBusy, setBurstBusy] = useState(false);
	const [ledger, setLedger] = useState<BurstResult[]>([]);

	const telemetryRef = useRef<RunTelemetry>(createRunTelemetry());
	const triggerRef = useRef<((presetId: string) => void) | null>(null);
	const presetCursorRef = useRef(0);
	const onSettledCallbackRef = useRef<(() => void) | null>(null);

	// Imperative DOM refs for the live 60fps telemetry HUD (never triggers re-renders).
	const puckRef = useRef<HTMLDivElement | null>(null);
	const sparkRef = useRef<HTMLDivElement | null>(null);
	const fpsLabelRef = useRef<HTMLSpanElement | null>(null);
	const metricRendersRef = useRef<HTMLSpanElement | null>(null);
	const metricWastedRef = useRef<HTMLSpanElement | null>(null);
	const metricFrameGapRef = useRef<HTMLSpanElement | null>(null);
	const metricKeyWaitRef = useRef<HTMLSpanElement | null>(null);
	const metricHandlerRafRef = useRef<HTMLSpanElement | null>(null);
	const metricCompleteRef = useRef<HTMLSpanElement | null>(null);

	const paintMetrics = () => {
		const t = telemetryRef.current;
		const wasted = wastedRenderCount(t);
		if (metricRendersRef.current) {
			metricRendersRef.current.textContent = String(t.totalRowRenders);
		}
		if (metricWastedRef.current) {
			metricWastedRef.current.textContent = String(wasted);
			metricWastedRef.current.dataset.tone = wasted === 0 ? 'good' : wasted > 40 ? 'bad' : 'warn';
		}
		if (metricFrameGapRef.current) {
			metricFrameGapRef.current.textContent = `${t.maxFrameGapMs.toFixed(1)} ms`;
			metricFrameGapRef.current.dataset.tone =
				t.maxFrameGapMs <= 28 ? 'good' : t.maxFrameGapMs <= 60 ? 'warn' : 'bad';
		}
		if (metricKeyWaitRef.current) {
			if (t.expectedKeys === 0) {
				metricKeyWaitRef.current.textContent = '—';
				delete metricKeyWaitRef.current.dataset.tone;
			} else if (t.measuredKeys < t.expectedKeys && !t.active) {
				metricKeyWaitRef.current.textContent = `incomplete (${t.measuredKeys}/${t.expectedKeys})`;
				metricKeyWaitRef.current.dataset.tone = 'warn';
			} else {
				metricKeyWaitRef.current.textContent = `${t.maxKeyWaitMs.toFixed(1)} ms`;
				metricKeyWaitRef.current.dataset.tone =
					t.maxKeyWaitMs <= 28 ? 'good' : t.maxKeyWaitMs <= 50 ? 'warn' : 'bad';
			}
		}
		if (metricHandlerRafRef.current) {
			metricHandlerRafRef.current.textContent = `${t.lastHandlerRafMs.toFixed(1)} ms`;
			metricHandlerRafRef.current.dataset.tone =
				t.lastHandlerRafMs <= 24 ? 'good' : t.lastHandlerRafMs <= 60 ? 'warn' : 'bad';
		}
		if (metricCompleteRef.current) {
			metricCompleteRef.current.textContent = t.active
				? 'running...'
				: t.completionMs > 0
					? `${t.completionMs.toFixed(0)} ms`
					: '—';
		}
	};

	useEffect(() => {
		telemetryRef.current.onUpdate = paintMetrics;
		paintMetrics();

		let rafId = 0;
		let prev = performance.now();
		let phase = 0;
		const barCount = 48;
		const gaps = new Array<number>(barCount).fill(16.6);
		let writeIdx = 0;

		const tick = (now: number) => {
			const dt = now - prev;
			prev = now;
			recordFrameGap(telemetryRef.current, dt);
			gaps[writeIdx] = dt;
			writeIdx = (writeIdx + 1) % barCount;

			phase = (phase + dt * 0.16) % 200;
			const pct = phase <= 100 ? phase : 200 - phase;
			if (puckRef.current) {
				puckRef.current.style.transform = `translateX(${pct * 2.6}%)`;
			}
			if (fpsLabelRef.current) {
				const fps = dt > 0 ? Math.min(120, Math.round(1000 / dt)) : 60;
				fpsLabelRef.current.textContent = `${fps} fps · last frame ${dt.toFixed(1)} ms`;
			}
			if (sparkRef.current) {
				const bars = sparkRef.current.children;
				for (let i = 0; i < bars.length; i++) {
					const g = gaps[(writeIdx + i) % barCount]!;
					const bar = bars[i] as HTMLElement;
					const heightPx = Math.max(4, Math.min(34, Math.round((g / 120) * 34)));
					bar.style.height = `${heightPx}px`;
					bar.dataset.level = g > 50 ? 'jank' : g > 26 ? 'warn' : 'ok';
				}
			}
			rafId = requestAnimationFrame(tick);
		};
		rafId = requestAnimationFrame(tick);
		return () => {
			cancelAnimationFrame(rafId);
			telemetryRef.current.onUpdate = null;
		};
	}, []);

	const runBurstForCurrentMode = async (
		targetMode: LabMode,
		targetScenario: LabScenario,
	): Promise<BurstResult> => {
		const nextPreset = PRESETS[++presetCursorRef.current % PRESETS.length]!.id;
		const settled = new Promise<void>((resolve) => {
			onSettledCallbackRef.current = resolve;
		});

		const input = document.getElementById('composer-input') as HTMLInputElement | null;
		if (input) {
			input.value = '';
			input.dispatchEvent(new Event('input', { bubbles: true }));
		}
		await new Promise((r) => setTimeout(r, 20));

		// Arm the first key timer BEFORE triggering the heavy update so any synchronous
		// main-thread block is captured in scheduled-time -> rAF wait.
		const phrase = 'octane';
		const expectedKeys = phrase.length;
		const initialDelay = targetScenario === 'suspense' ? 52 : 8;
		const spacingMs = 18;
		const t = telemetryRef.current;
		let maxKeyWaitMs = 0;
		let measuredKeys = 0;

		const firstScheduledAt = performance.now() + initialDelay;
		const keysDone = new Promise<void>((resolveKeys) => {
			let settledKeys = 0;
			let finished = false;
			let nextKeyTimer: ReturnType<typeof setTimeout> | undefined;
			const finishKeys = () => {
				if (finished) return;
				finished = true;
				if (nextKeyTimer !== undefined) clearTimeout(nextKeyTimer);
				clearTimeout(safetyTimer);
				resolveKeys();
			};
			const safetyTimer = setTimeout(finishKeys, 4000);
			const dispatchKey = (index: number, scheduledAt: number) => {
				if (finished) return;
				const liveInput = document.getElementById('composer-input') as HTMLInputElement | null;
				if (!liveInput) {
					finishKeys();
					return;
				}
				liveInput.value = phrase.slice(0, index + 1);
				liveInput.dispatchEvent(new Event('input', { bubbles: true }));
				requestAnimationFrame(() => {
					if (finished) return;
					const waitMs = Math.max(0, performance.now() - scheduledAt);
					measuredKeys++;
					if (waitMs > maxKeyWaitMs) maxKeyWaitMs = waitMs;
					recordKeyWait(t, waitMs, expectedKeys);
					if (++settledKeys >= expectedKeys) finishKeys();
				});
				if (index + 1 < expectedKeys) {
					const nextScheduledAt = performance.now() + spacingMs;
					nextKeyTimer = setTimeout(() => dispatchKey(index + 1, nextScheduledAt), spacingMs);
				}
			};
			nextKeyTimer = setTimeout(() => dispatchKey(0, firstScheduledAt), initialDelay);
		});

		triggerRef.current?.(nextPreset);

		await Promise.all([keysDone, Promise.race([settled, new Promise((r) => setTimeout(r, 4000))])]);
		// Let the final rAF frame-gap tick land before reading summary telemetry.
		await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

		if (t.active) finishTelemetryRun(t);
		const complete = measuredKeys >= expectedKeys;
		const result: BurstResult = {
			id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
			scenario: targetScenario,
			mode: targetMode,
			modeLabel: MODE_META[targetMode].shortLabel,
			rowCount,
			rowCostMs,
			totalRowRenders: t.totalRowRenders,
			wastedRenders: wastedRenderCount(t),
			maxFrameGapMs: t.maxFrameGapMs,
			maxKeyWaitMs,
			measuredKeys,
			expectedKeys,
			complete,
			completionMs: t.completionMs,
		};
		setLedger((prev) => [result, ...prev].slice(0, 12));
		return result;
	};

	const handleClearFault = useCallback(() => setInjectFault(false), []);
	const handleRunSettled = useCallback(() => {
		const cb = onSettledCallbackRef.current;
		onSettledCallbackRef.current = null;
		cb?.();
	}, []);
	const handleExposeTrigger = useCallback((fn: (presetId: string) => void) => {
		triggerRef.current = fn;
	}, []);

	const handleRunSingleBurst = () => {
		if (burstBusy) return;
		setBurstBusy(true);
		void runBurstForCurrentMode(mode, scenario).finally(() => setBurstBusy(false));
	};

	const handleCompareAllModes = () => {
		if (burstBusy) return;
		setBurstBusy(true);
		void (async () => {
			const order: LabMode[] = ['blocking', 'preempt', 'reuse'];
			for (const m of order) {
				setMode(m);
				await new Promise((r) => setTimeout(r, 60));
				await runBurstForCurrentMode(m, scenario);
				await new Promise((r) => setTimeout(r, 60));
			}
		})().finally(() => setBurstBusy(false));
	};

	const sparkSlots = Array.from({ length: 48 }, (_, i) => i);

	<main class="lab-shell" data-testid="slicelab-ready">
		<header class="lab-header">
			<div class="lab-brand">
				<span class="lab-eyebrow">Octane Interactive Scheduler Lab</span>
				<h1 class="lab-title">Slicelab · Time-Slicing &amp; Paused-Work Reuse</h1>
				<p class="lab-subtitle">
					Feel and measure the difference between blocking renders, preempt-and-restart
					time-slicing, and Octane cooperative time-slicing that reuses paused rows across urgent
					typing.
				</p>
			</div>

			<div class="scenario-tabs" role="tablist" aria-label="Lab scenario">
				<button
					type="button"
					role="tab"
					class="scenario-tab"
					data-testid="tab-catalog"
					aria-selected={scenario === 'catalog' ? 'true' : 'false'}
					onClick={() => setScenario('catalog')}
				>
					Catalog Transition
				</button>
				<button
					type="button"
					role="tab"
					class="scenario-tab"
					data-testid="tab-suspense"
					aria-selected={scenario === 'suspense' ? 'true' : 'false'}
					onClick={() => setScenario('suspense')}
				>
					Suspense Reveal
				</button>
				<button
					type="button"
					role="tab"
					class="scenario-tab"
					data-testid="tab-mixed"
					aria-selected={scenario === 'mixed' ? 'true' : 'false'}
					onClick={() => setScenario('mixed')}
				>
					Intra-@for Mixed List
				</button>
			</div>
		</header>

		<section class="mode-grid" aria-label="Scheduling strategy">
			@for (const m of ['blocking', 'preempt', 'reuse'] as LabMode[]; key m) {
				<button
					type="button"
					class="mode-card"
					data-mode={m}
					data-testid={`mode-${m}`}
					aria-pressed={mode === m ? 'true' : 'false'}
					onClick={() => setMode(m)}
				>
					<div class="mode-head">
						<span class="mode-name">{MODE_META[m].label as string}</span>
						<span class="mode-badge">{MODE_META[m].badge as string}</span>
					</div>
					<p class="mode-desc">{MODE_META[m].description as string}</p>
				</button>
			}
		</section>

		<section class="telemetry-panel" aria-label="Live responsiveness telemetry">
			<div class="heartbeat-box">
				<div class="heartbeat-head">
					<strong>60 fps Main-Thread Heartbeat</strong>
					<span ref={fpsLabelRef} data-testid="fps-label">
						60 fps · last frame 16.6 ms
					</span>
				</div>
				<div class="heartbeat-track" aria-hidden="true">
					<div class="heartbeat-puck" ref={puckRef} />
				</div>
				<div class="sparkline" ref={sparkRef} aria-hidden="true">
					@for (const idx of sparkSlots; key idx) {
						<div class="spark-bar" data-level="ok" />
					}
				</div>
			</div>

			<div class="metrics-row">
				<div class="metric-card">
					<span class="metric-label">Row Renders</span>
					<span class="metric-value" ref={metricRendersRef} data-testid="metric-renders">
						0
					</span>
				</div>
				<div class="metric-card">
					<span class="metric-label">Wasted Renders</span>
					<span class="metric-value" ref={metricWastedRef} data-testid="metric-wasted">
						0
					</span>
				</div>
				<div class="metric-card">
					<span class="metric-label">Max Frame Gap</span>
					<span class="metric-value" ref={metricFrameGapRef} data-testid="metric-frame-gap">
						0.0 ms
					</span>
				</div>
				<div
					class="metric-card"
					title="Scheduled key time to next rAF during a 6-key burst (includes main-thread blocking; does not measure paint)"
				>
					<span class="metric-label">Max Key Wait</span>
					<span class="metric-value" ref={metricKeyWaitRef} data-testid="metric-key-wait">
						—
					</span>
				</div>
				<div
					class="metric-card"
					title="Input handler entry to next rAF for manual typing (does not measure paint)"
				>
					<span class="metric-label">Handler → rAF</span>
					<span class="metric-value" ref={metricHandlerRafRef} data-testid="metric-handler-raf">
						0.0 ms
					</span>
				</div>
				<div class="metric-card">
					<span class="metric-label">Completion</span>
					<span class="metric-value" ref={metricCompleteRef} data-testid="metric-completion">
						—
					</span>
				</div>
			</div>
		</section>

		<section class="controls-bar" aria-label="Workload settings">
			<div class="control-group">
				<span class="control-label">Rows:</span>
				@for (const n of [40, 100, 160]; key n) {
					<button
						type="button"
						class="pill-btn"
						data-testid={`rows-${n}`}
						aria-pressed={rowCount === n ? 'true' : 'false'}
						onClick={() => setRowCount(n)}
					>
						{String(n)}
					</button>
				}
			</div>

			<div class="control-group">
				<span class="control-label">Cost / Row:</span>
				@for (const ms of [1, 2, 3]; key ms) {
					<button
						type="button"
						class="pill-btn"
						data-testid={`cost-${ms}`}
						aria-pressed={rowCostMs === ms ? 'true' : 'false'}
						onClick={() => setRowCostMs(ms)}
					>
						{`${ms} ms`}
					</button>
				}
			</div>

			<div class="control-group">
				<button
					type="button"
					class="pill-btn"
					data-testid="toggle-fault-btn"
					data-fault={injectFault ? 'true' : 'false'}
					aria-pressed={injectFault ? 'true' : 'false'}
					onClick={() => setInjectFault((v) => !v)}
				>
					{injectFault ? 'Fault Active: Row Error Armed' : 'Inject Mid-Slice Row Error'}
				</button>
			</div>
		</section>

		@if (scenario === 'catalog') {
			<CatalogStage
				mode={mode}
				rowCount={rowCount}
				rowCostMs={rowCostMs}
				injectFault={injectFault}
				telemetry={telemetryRef.current}
				burstBusy={burstBusy}
				onRunBurst={handleRunSingleBurst}
				onCompareAll={handleCompareAllModes}
				onClearFault={handleClearFault}
				onRunSettled={handleRunSettled}
				exposeTrigger={handleExposeTrigger}
			/>
		} @else if (scenario === 'mixed') {
			<MixedListStage
				mode={mode}
				rowCount={rowCount}
				rowCostMs={rowCostMs}
				injectFault={injectFault}
				telemetry={telemetryRef.current}
				burstBusy={burstBusy}
				onRunBurst={handleRunSingleBurst}
				onCompareAll={handleCompareAllModes}
				onClearFault={handleClearFault}
				onRunSettled={handleRunSettled}
				exposeTrigger={handleExposeTrigger}
			/>
		} @else {
			<SuspenseStage
				mode={mode}
				rowCount={rowCount}
				rowCostMs={rowCostMs}
				injectFault={injectFault}
				telemetry={telemetryRef.current}
				burstBusy={burstBusy}
				onRunBurst={handleRunSingleBurst}
				onClearFault={handleClearFault}
				onRunSettled={handleRunSettled}
				exposeTrigger={handleExposeTrigger}
			/>
		}

		<section class="panel" aria-label="Burst comparison ledger">
			<div class="panel-head">
				<h2 class="panel-title">Side-by-Side Burst Comparison Ledger</h2>
				@if (ledger.length > 0) {
					<button
						type="button"
						class="pill-btn"
						data-testid="clear-ledger-btn"
						onClick={() => setLedger([])}
					>
						Clear
					</button>
				}
			</div>
			@if (ledger.length === 0) {
				<p class="mode-desc" data-testid="ledger-empty">
					Run a 6-Keystroke Burst or click Compare All 3 Modes to record side-by-side latency and
					wasted-render measurements here.
				</p>
			} @else {
				<div>
					<table class="ledger-table" data-testid="ledger-table">
						<thead>
							<tr>
								<th>Scenario</th>
								<th>Strategy</th>
								<th class="num">Workload</th>
								<th class="num">Row Renders</th>
								<th class="num">Wasted</th>
								<th class="num">Max Frame Gap</th>
								<th class="num">Max Key Wait</th>
								<th class="num">Completion</th>
							</tr>
						</thead>
						<tbody>
							@for (const entry of ledger; key entry.id) {
								<tr
									data-testid={`ledger-row-${entry.mode}`}
									data-complete={entry.complete ? 'true' : 'false'}
								>
									<td>{entry.scenario as string}</td>
									<td>{entry.modeLabel as string}</td>
									<td class="num">{`${entry.rowCount} × ${entry.rowCostMs} ms`}</td>
									<td class="num">{String(entry.totalRowRenders)}</td>
									<td
										class={
											entry.wastedRenders === 0
												? 'num tone-good'
												: entry.wastedRenders > 40
													? 'num tone-bad'
													: 'num tone-warn'
										}
									>
										{String(entry.wastedRenders)}
									</td>
									<td
										class={
											entry.maxFrameGapMs <= 28
												? 'num tone-good'
												: entry.maxFrameGapMs <= 60
													? 'num tone-warn'
													: 'num tone-bad'
										}
									>
										{`${entry.maxFrameGapMs.toFixed(1)} ms`}
									</td>
									<td
										class={
											!entry.complete
												? 'num tone-warn'
												: entry.maxKeyWaitMs <= 28
													? 'num tone-good'
													: entry.maxKeyWaitMs <= 50
														? 'num tone-warn'
														: 'num tone-bad'
										}
									>
										{entry.complete
											? `${entry.maxKeyWaitMs.toFixed(1)} ms`
											: `incomplete (${entry.measuredKeys}/${entry.expectedKeys})`}
									</td>
									<td class="num">{`${entry.completionMs.toFixed(0)} ms`}</td>
								</tr>
							}
						</tbody>
					</table>
					<p class="mode-desc">
						Max Key Wait measures each burst key from its scheduled timer to the next
						requestAnimationFrame callback (includes main-thread blocking; does not measure paint).
						Handler → rAF tracks manual typing separately.
					</p>
				</div>
			}
		</section>
	</main>
}
