import {
	Fragment,
	memo,
	use,
	useCallback,
	useContext,
	useEffect,
	useId,
	useInsertionEffect,
	useLayoutEffect,
	useState,
	useSyncExternalStore,
	type FragmentInstance,
} from 'octane';
import { bindRendererRegionOwner } from 'octane/internal/client';
import { MirrorLocale, MirrorTheme } from './mirror-context.js';

/**
 * Root envelope for a React-hosted island: bind the React owner bridge to the
 * hosted root first, then render the transported child element. This is the
 * private compiled root envelope the plan's §5 describes — the child component
 * itself stays an unmodified compiled Octane component.
 */
export function HostedIslandEnvelope(props) @{
	bindRendererRegionOwner(props);
	<{props.body} {...props.bodyProps} />
}

function Counter(props) @{
	const [count, setCount] = useState(0);
	<button class="count" onClick={() => setCount(count + 1)}>
		{'count:' + count}
	</button>
}

export function GreetingIsland(props) @{
	useLayoutEffect(() => {
		props.log?.('island-layout:' + props.name);
		return () => {
			props.log?.('island-cleanup:' + props.name);
		};
	}, [props.name]);
	<section class="island">
		<h2 class="greeting">{'Hello ' + props.name}</h2>
		<Counter />
	</section>
}

export function InsertionEffectIsland({ log }: { log: (message: string) => void }) @{
	const [version, setVersion] = useState(0);
	useInsertionEffect(() => {
		log('first setup:' + version);
		return () => {
			log('first cleanup:' + version);
		};
	}, [version]);
	useInsertionEffect(() => {
		log('second setup:' + version);
		return () => {
			log('second cleanup:' + version);
		};
	}, [version]);
	<button onClick={() => setVersion(1)}>{String(version)}</button>
}

type QueuedRefMode = 'remove' | 'suspend' | 'abort';

type QueuedRefProps = {
	record(message: string): void;
	register(setVersion: (version: number) => void): void;
	mode?: QueuedRefMode;
	pending?: Promise<void>;
};

export function QueuedRefIsland({ record, register, mode, pending }: QueuedRefProps) @{
	const [version, setVersion] = useState(0);
	useLayoutEffect(() => {
		register(setVersion);
	}, [register]);
	const first = useCallback(
		(node: HTMLButtonElement | null) => {
			record('first ' + (node ? 'attach:' : 'null:') + version);
			if (node) return () => record('first cleanup:' + version);
		},
		[version],
	);
	const refVersion = Math.min(version, 1);
	const second = useCallback(
		(node: HTMLButtonElement | null) => {
			record('second ' + (node ? 'attach:' : 'null:') + refVersion);
			if (node) return () => record('second cleanup:' + refVersion);
		},
		[refVersion],
	);
	@try {
		<section>
			<QueuedRefButton callback={first} />
			@if (mode === undefined) {
				<QueuedRefButton callback={second} />
			} @else if (mode === 'remove') {
				@if (version < 2) {
					<button ref={second}>{'second'}</button>
				}
			} @else {
				<>
					@try {
						if (version === 2) use(pending!);
						<button ref={second}>{'second'}</button>
					} @pending {
						<QueuedRefPending record={record} />
					}
					<QueuedRefGate fail={mode === 'abort' && version === 2} />
				</>
			}
		</section>
	} @catch {
		<p>{'caught'}</p>
	}
}

function QueuedRefButton({
	callback,
}: {
	callback(node: HTMLButtonElement | null): void | (() => void);
}) @{
	<button ref={callback}>{'button'}</button>
}

function QueuedRefPending({ record }: { record(message: string): void }) @{
	record('render pending');
	<p>{'pending'}</p>
}

function QueuedRefGate({ fail }: { fail: boolean }) @{
	if (fail) throw Error('discard pending');
	<i>{'gate'}</i>
}

type HostedArrayRef<T> =
	| ((target: T | null) => void | (() => void))
	| { current: T | null }
	| readonly HostedArrayRef<T>[];

export function ArrayRefIsland(
	props:
		| {
				fragment: false;
				refs: readonly [HostedArrayRef<HTMLSpanElement>, HostedArrayRef<HTMLSpanElement>];
		  }
		| {
				fragment: true;
				refs: readonly [HostedArrayRef<FragmentInstance>, HostedArrayRef<FragmentInstance>];
		  },
) @{
	const [version, setVersion] = useState<0 | 1>(0);
	<section>
		<button onClick={() => setVersion(1)}>{'update'}</button>
		@if (props.fragment) {
			<Fragment ref={props.refs[version]}>
				<span>{String(version)}</span>
			</Fragment>
		} @else {
			<span ref={props.refs[version]}>{String(version)}</span>
		}
	</section>
}

export function RetainedStyleIsland({ log }: { log: (message: string) => void }) @{
	// Explicit undefined prevents dependency inference, so every commit replaces the style.
	useInsertionEffect(() => {
		log('install');
		return () => log('remove');
	}, undefined);
	<p>Styled content</p>
}

export function ActivityIsland({ log }: { log: (message: string) => void }) @{
	useLayoutEffect(() => {
		log('layout setup');
		return () => {
			log('layout cleanup');
		};
	});
	useEffect(() => {
		log('passive setup');
		return () => {
			log('passive cleanup');
		};
	});
	<Counter />
}

/** Store, layout, passive, and host-ref probe for React visibility parity (#2692). */
export function VisibilityProbeIsland({
	subscribe,
	read,
	log,
	outputRef,
}: {
	subscribe: (listener: () => void) => () => void;
	read: () => number;
	log: (message: string) => void;
	outputRef: (node: HTMLOutputElement) => () => void;
}) @{
	const value = useSyncExternalStore(subscribe, read);
	useLayoutEffect(() => {
		log('layout setup');
		return () => log('layout cleanup');
	}, []);
	useEffect(() => {
		log('passive setup');
		return () => log('passive cleanup');
	}, []);
	<output ref={outputRef}>{String(value)}</output>
}

/** A React context read while React Activity hides the island (#2738). */
export function HiddenContextIsland({
	context,
	log,
}: {
	context: any;
	log: (message: string) => void;
}) @{
	const current = useContext(context) as string;
	useInsertionEffect(() => {
		log('insertion setup:' + current);
		return () => log('insertion cleanup:' + current);
	}, [current]);
	useLayoutEffect(() => {
		log('layout setup:' + current);
		return () => log('layout cleanup:' + current);
	}, [current]);
	<output>{current}</output>
}

/** A prop change while React Activity hides the island (#2738). */
export function HiddenLabelIsland({
	label,
	log,
}: {
	label: string;
	log: (message: string) => void;
}) @{
	useInsertionEffect(() => {
		log('insertion setup:' + label);
		return () => log('insertion cleanup:' + label);
	}, [label]);
	useLayoutEffect(() => {
		log('layout setup:' + label);
		return () => log('layout cleanup:' + label);
	}, [label]);
	<output>{label}</output>
}

export function BadgeIsland(props) @{
	<p class="badge">{'badge:' + props.label}</p>
}

/** Reads the mirror context with no local provider — every read must reach the owner bridge. */
export function ThemedIsland() @{
	const theme = use(MirrorTheme);
	<p class="themed">{'theme:' + theme}</p>
}

function ThemedLeafBody() @{
	const theme = use(MirrorTheme);
	<p class="memo-themed">{'memo-theme:' + theme}</p>
}

/**
 * memo() consumer with no props: only the mirror context's `$$version` bump can
 * invalidate it, which is exactly the publish step the plan's §6.2 step 9 pins.
 */
const MemoThemedLeaf = memo(ThemedLeafBody);

export function MemoThemedIsland() @{
	<div class="memo-shell">
		<MemoThemedLeaf />
	</div>
}

export function TwoContextIsland() @{
	const theme = use(MirrorTheme);
	const locale = use(MirrorLocale);
	<p class="two-ctx">{'theme:' + theme + ' locale:' + locale}</p>
}

/** Suspends at the hosted root with NO local boundary — must escape to React. */
export function SuspendingIsland(props) @{
	const value = use(props.resource);
	<p class="resolved">{('value:' + value) as string}</p>
}

export function SuspendingEffectIsland({
	resource,
	rendered,
	layout,
	passive,
	afterPassive,
}: {
	resource: PromiseLike<string>;
	rendered: (value: string) => void;
	layout: (value: string) => void;
	passive: (value: string) => void | (() => void);
	afterPassive?: (value: string) => void;
}) @{
	const value = use(resource);
	rendered(value);
	useLayoutEffect(() => {
		layout(value);
	}, [value]);
	useEffect(() => passive(value), [value]);
	useEffect(() => {
		afterPassive?.(value);
	}, [value]);
	<p class="resolved">{value as string}</p>
}

/**
 * Suspends on props.resource once committed, and can be told to fault from an
 * island-internal update: `props.arm` receives a trigger that schedules an
 * Octane re-render whose render throws exactly the faults queued in the
 * mutable `props.faults` array — the mid-pending-episode error interleaving.
 */
export function PendingFaultIsland(props) @{
	const [, setEpoch] = useState(0);
	useLayoutEffect(() => {
		props.arm(() => setEpoch((epoch) => epoch + 1));
	}, []);
	if (props.faults.length > 0) throw new Error(props.faults.shift());
	const value = use(props.resource);
	<p class="pf-resolved">{('value:' + value) as string}</p>
}

/** Discovers the mirror context AND suspends in the same initial attempt (§6.2 step 7 / OQ15). */
export function ThemedSuspendingIsland(props) @{
	const theme = use(MirrorTheme);
	const value = use(props.resource);
	<p class="themed-resolved">{(theme + ':' + value) as string}</p>
}

/** Two sequential dependencies: A settles, the retry suspends again on B. */
export function ChainedIsland(props) @{
	const first = use(props.first);
	const second = use(props.second);
	<p class="chained">{((first as string) + '+' + second) as string}</p>
}

function InnerAwait(props) @{
	const value = use(props.resource);
	<p class="resolved">{('value:' + value) as string}</p>
}

/** Local Octane boundary — the throw must be handled here, never reaching React. */
export function LocallyGuardedIsland(props) @{
	<div class="guarded">
		@try {
			<InnerAwait resource={props.resource} />
		} @pending {
			<p class="local-pending">{'local pending'}</p>
		} @catch (error) {
			<p class="local-caught">{'caught:' + (error as Error).message}</p>
		}
	</div>
}

export function ThrowingIsland(props) @{
	if (props.fail) throw new Error('island exploded');
	<p class="ok">{'ok'}</p>
}

/** Layout-effect cleanup throws — exercised during final React deletion. */
export function CleanupThrowIsland(props) @{
	useLayoutEffect(() => {
		return () => {
			throw new Error('island cleanup exploded');
		};
	}, []);
	<p class="cleanup-throw">{'armed'}</p>
}

/** React 19 passes `ref` through element props; the island treats it as an ordinary Octane ref prop. */
export function RefIsland(props) @{
	<section class="ref-island" ref={props.ref}>
		{'ref island'}
	</section>
}

/** Calls a React state setter from an Octane layout effect during the hosted synchronous flush. */
export function NotifyIsland(props) @{
	useLayoutEffect(() => {
		props.onReady('island-ready');
	}, []);
	<p class="notify">{'notify island'}</p>
}

/** Logs every BODY execution — observes the §10 unchanged-parent-rerender bail. */
export function RenderLogIsland(props) @{
	props.log('render:' + props.label);
	<p class="render-log">{'label:' + props.label}</p>
}

/** Exposes the island's Octane useId so identifier stability/distinctness is observable. */
export function UseIdIsland() @{
	const id = useId();
	<p class="use-id" data-oid={id}>
		{'id island'}
	</p>
}

/** Effect faults on demand: layout setup and passive setup, keyed by props. */
export function EffectFaultIsland(props) @{
	useLayoutEffect(() => {
		if (props.layoutBoom) throw new Error('island layout setup exploded');
	}, [props.layoutBoom]);
	useEffect(() => {
		if (props.passiveBoom) throw new Error('island passive setup exploded');
	}, [props.passiveBoom]);
	<p class="effect-fault">{'armed:' + props.label}</p>
}

/** Octane-local state PLUS a root-escaping suspension — prior-content episodes. */
export function StatefulSuspendingIsland(props) @{
	const [count, setCount] = useState(0);
	const value = use(props.resource);
	<div class="ss-island">
		<button class="ss-count" onClick={() => setCount(count + 1)}>
			{'count:' + count}
		</button>
		<p class="ss-value">{('value:' + value) as string}</p>
	</div>
}
