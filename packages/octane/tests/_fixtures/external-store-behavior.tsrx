import { memo, use, useState, useSyncExternalStore, useLayoutEffect } from 'octane';
import { derived$, type SignalHandle } from 'octane/signals';

export interface ExternalStore<T> {
	getState: () => T;
	setState: (next: T) => void;
	subscribe: (listener: () => void) => () => void;
	listenerCount: () => number;
}

// A minimal external store with observable subscription cleanup.
export function makeStore<T>(initial: T): ExternalStore<T> {
	let state = initial;
	const listeners = new Set<() => void>();
	return {
		getState: () => state,
		setState: (next) => {
			state = next;
			for (const l of [...listeners]) l();
		},
		subscribe: (l) => {
			listeners.add(l);
			return () => {
				listeners.delete(l);
			};
		},
		listenerCount: () => listeners.size,
	};
}

// Use the inline selector shape common in Zustand and query-store adapters.
export function StoreConsumer(props: { store: ExternalStore<number> }) @{
	const value = useSyncExternalStore(props.store.subscribe, () => props.store.getState());
	<span class="uc">{'' + value}</span>
}

// Select a field named by props so updates must use the latest selector.
export function KeyedConsumer(props: {
	store: ExternalStore<{ a: number; b: number }>;
	k: 'a' | 'b';
}) @{
	const value = useSyncExternalStore(props.store.subscribe, () => props.store.getState()[props.k]);
	<span class="kc">{'' + value}</span>
}

// Throw after reading a negative snapshot so the nearest boundary handles it.
function ThrowConsumer(props: { store: ExternalStore<number> }) @{
	const value = useSyncExternalStore(props.store.subscribe, props.store.getState);
	if (value < 0) throw new Error(('boom-' + -value) as string);
	<span class="tc">{'' + value}</span>
}

export function ThrowBoundary(props: { store: ExternalStore<number> }) @{
	@try {
		<ThrowConsumer store={props.store} />
	} @catch (e: unknown, _reset: () => void) {
		<span class="err">{'err:' + (e instanceof Error ? e.message : String(e))}</span>
	}
}

// A sibling mutates the store during layout; the consumer must converge to the
// value visible after the commit.
function LayoutMutator(props: { store: ExternalStore<number>; to: number }) @{
	useLayoutEffect(() => {
		props.store.setState(props.to);
	}, [props.to]);
	<span class="mut" />
}

export function SiblingApp(props: { store: ExternalStore<number>; to: number }) @{
	<div>
		<StoreConsumer store={props.store} />
		<LayoutMutator store={props.store} to={props.to} />
	</div>
}

export function PairedStoreConsumer(props: {
	first: ExternalStore<number>;
	second: ExternalStore<number>;
}) @{
	const first = useSyncExternalStore(props.first.subscribe, props.first.getState);
	const second = useSyncExternalStore(props.second.subscribe, props.second.getState);
	<output id="paired-store-value">{first + ':' + second}</output>
}

export function RenderPhaseStoreConsumer(props: {
	store: ExternalStore<number>;
	observeCommit: (snapshot: number, current: number) => void;
}) @{
	const value = useSyncExternalStore(props.store.subscribe, props.store.getState);
	if (value === 1) props.store.setState(2);
	useLayoutEffect(() => {
		props.observeCommit(value, props.store.getState());
	}, [value, props.store, props.observeCommit]);
	<output id="render-phase-store-value">{'value:' + value}</output>
}

function SuspensibleStoreConsumer(props: {
	store: ExternalStore<number>;
	firstPending: Promise<void>;
	nextPending: Promise<void>;
}) @{
	const value = useSyncExternalStore(props.store.subscribe, props.store.getState);
	if (value === 1) use(props.firstPending);
	if (value > 1) use(props.nextPending);
	<output id="store-priority-value">{'value:' + value}</output>
}

export function StorePriorityBoundary(props: {
	store: ExternalStore<number>;
	firstPending: Promise<void>;
	nextPending: Promise<void>;
}) @{
	@try {
		<SuspensibleStoreConsumer
			store={props.store}
			firstPending={props.firstPending}
			nextPending={props.nextPending}
		/>
	} @pending {
		<span id="store-priority-fallback">{'loading'}</span>
	}
}

function RenderNotificationMutator(props: { store: ExternalStore<number>; next: number | null }) @{
	if (props.next !== null) props.store.setState(props.next);
	<span />
}

function PendingStoreReader(props: { store: ExternalStore<number> }) @{
	const value = useSyncExternalStore(props.store.subscribe, props.store.getState);
	<output id="pending-store-value">{'value:' + value}</output>
}

export function CrossComponentStoreApp(props: {
	store: ExternalStore<number>;
	next: number | null;
}) @{
	<div>
		<RenderNotificationMutator store={props.store} next={props.next} />
		<PendingStoreReader store={props.store} />
	</div>
}

interface HeldSelectionProps {
	store: ExternalStore<{ a: number; b: number; c: number }>;
	k: 'a' | 'b' | 'c';
	pending: Promise<void>;
	tail: Promise<void>;
	expose: (setCount: (count: number) => void) => void;
}

// Memoized, so a root render with new props does not render it.
const HeldSelectionCount = memo(function HeldSelectionCount(props: {
	expose: HeldSelectionProps['expose'];
}) @{
	const [count, setCount] = useState(0);
	props.expose(setCount);
	<span id="held-selection-count">{String(count)}</span>
});

function HeldSelectionConsumer(props: HeldSelectionProps) @{
	const value = useSyncExternalStore(props.store.subscribe, () => props.store.getState()[props.k]);
	if (props.k === 'b') {
		use(props.pending);
		use(props.tail);
	}
	<output id="held-selection-value">{props.k + ':' + value}</output>
}

export function HeldSelectionBoundary(props: HeldSelectionProps) @{
	<div>
		<h2 id="held-selection-label">{props.k}</h2>
		<HeldSelectionCount expose={props.expose} />
		@try {
			<HeldSelectionConsumer {...props} />
		} @pending {
			<span id="held-selection-fallback">{'loading'}</span>
		}
	</div>
}

interface HiddenReaderProps {
	store: ExternalStore<number>;
	n$: SignalHandle<number>;
	expose: (setCount: (count: number) => void) => void;
	// While the store holds 2 the reader reads `held` in place of `ready`, then
	// suspends on `hold`.
	ready: Promise<string>;
	held: Promise<string>;
	hold: Promise<void>;
}

// Reads a derived signal, local state and an external store, so each kind of
// update scheduled while its boundary is hidden is observable in its output.
function HiddenRetryReader(props: HiddenReaderProps) @{
	const parity$ = derived$(() => props.n$.get() % 2);
	const [count, setCount] = useState(0);
	props.expose(setCount);
	const value = useSyncExternalStore(props.store.subscribe, props.store.getState);
	const label = use(value === 2 ? props.held : props.ready);
	if (value === 2) use(props.hold);
	<output id="hidden-retry-value">{parity$.get() + '|' + count + '|' + value + '|' + label}</output>
}

const MemoHiddenRetryReader = memo(HiddenRetryReader);

// Memoized, so a parent render with equal props skips it and its reader.
const MemoHiddenRetryWrapper = memo(function MemoHiddenRetryWrapper(props: HiddenReaderProps) @{
	<HiddenRetryReader {...props} />
});

function PlainHiddenRetryWrapper(props: HiddenReaderProps) @{
	<HiddenRetryReader {...props} />
}

function HiddenRetrySibling(props: { pending: Promise<void> | null }) @{
	if (props.pending !== null) use(props.pending);
	<span id="hidden-retry-sibling">{'ready'}</span>
}

export function HiddenRetryBoundary(
	props: HiddenReaderProps & {
		shape: 'plain-wrapper' | 'memo-wrapper' | 'memo-reader';
		pending: Promise<void> | null;
	},
) @{
	@try {
		<div>
			@if (props.shape === 'memo-wrapper') {
				<MemoHiddenRetryWrapper
					store={props.store}
					n$={props.n$}
					expose={props.expose}
					ready={props.ready}
					held={props.held}
					hold={props.hold}
				/>
			} @else if (props.shape === 'memo-reader') {
				<MemoHiddenRetryReader
					store={props.store}
					n$={props.n$}
					expose={props.expose}
					ready={props.ready}
					held={props.held}
					hold={props.hold}
				/>
			} @else {
				<PlainHiddenRetryWrapper
					store={props.store}
					n$={props.n$}
					expose={props.expose}
					ready={props.ready}
					held={props.held}
					hold={props.hold}
				/>
			}
			<HiddenRetrySibling pending={props.pending} />
		</div>
	} @pending {
		<span id="hidden-retry-fallback">{'loading'}</span>
	}
}
