import {
	createContext,
	flushSync,
	memo,
	use,
	useCallback,
	useContext,
	useEffect,
	useLayoutEffect,
	useLayoutSnapshot,
	useReducer,
	useState,
	useSyncExternalStore,
} from 'octane';

let _setFirst: any = null;
let _setSecond: any = null;
let _setParent: any = null;
let _setChild: any = null;
let _setCrossRootA: any = null;
let _setCrossRootB: any = null;
let _setDeleteParent: any = null;
let _setDeleteChild: any = null;
let _setDeleteStoreParent: ((value: boolean) => void) | null = null;
let _setMemoChild: any = null;
let _setNestedEffectStep: any = null;
let _setFiniteLayoutStep: any = null;
let _setFunctionSwitchMode: any = null;
let _bumpFunctionSwitch: any = null;
let _setFunctionSwitchContext: any = null;
let _bumpExternalUnmountTarget: any = null;
let _setDeletionRegistrySwitch: any = null;

export function setFirst(value: any) {
	_setFirst(value);
}
export function setSecond(value: any) {
	_setSecond(value);
}
export function setParent(value: any) {
	_setParent(value);
}
export function setChild(value: any) {
	_setChild(value);
}
export function setCrossRootA(value: any) {
	_setCrossRootA(value);
}
export function setCrossRootB(value: any) {
	_setCrossRootB(value);
}
export function setDeleteParent(value: any) {
	_setDeleteParent(value);
}
export function setDeleteChild(value: any) {
	_setDeleteChild(value);
}
export function setDeleteStoreParent(value: boolean) {
	_setDeleteStoreParent!(value);
}
export function setDeletionRegistrySwitch(value: boolean) {
	_setDeletionRegistrySwitch(value);
}
export function setMemoChild(value: any) {
	_setMemoChild(value);
}
export function setNestedEffectStep(value: any) {
	_setNestedEffectStep(value);
}
export function setFiniteLayoutStep(value: any) {
	_setFiniteLayoutStep(value);
}
export function showTaggedFunctionChildren() {
	_setFunctionSwitchMode(true);
}
export function bumpFunctionSwitch() {
	_bumpFunctionSwitch((value: number) => value + 1);
}
export function setFunctionSwitchContext(value: string) {
	_setFunctionSwitchContext(value);
}
export function bumpExternalUnmountTarget() {
	_bumpExternalUnmountTarget((value: number) => value + 1);
}

export function BatchedPair(props) @{
	const [first, setFirst] = useState(0);
	const [second, setSecond] = useState(0);
	_setFirst = setFirst;
	_setSecond = setSecond;
	useLayoutEffect(() => {
		props.log(`${props.label}:${first},${second}`);
	}, [props.label, first, second]);
	<div id="pair" data-label={props.label as string}>
		<span id="first">{first as number}</span>
		<span id="second">{second as number}</span>
	</div>
}

function BatchedChild(props) @{
	const [child, setChild] = useState(0);
	_setChild = setChild;
	useLayoutEffect(() => {
		props.log(`child:${props.parent},${child}`);
	}, [props.parent, child]);
	<span id="child-value">{`${props.parent},${child}`}</span>
}

export function BatchedParentChild(props) @{
	const [parent, setParent] = useState(0);
	_setParent = setParent;
	useLayoutEffect(() => {
		props.log(`parent:${parent}`);
	}, [parent]);
	<div id="parent-value">
		{parent as number}
		<BatchedChild parent={parent} log={props.log} />
	</div>
}

function MemoChild(props) @{
	const [value, setValue] = useState(0);
	_setMemoChild = setValue;
	useLayoutEffect(() => {
		props.log(`child:${value}`);
	}, [value]);
	<span id="memo-child">{value as number}</span>
}

function MemoParentBody(props) @{
	useLayoutEffect(() => {
		props.log(`parent:${props.label}`);
	}, null);
	<div id="memo-parent">
		<MemoChild log={props.log} />
	</div>
}

const MemoParent = memo(MemoParentBody);

export function MemoParentHost(props) @{
	const [tick, setTick] = useState(0);
	<div data-tick={tick as number}>
		<button id="memo-parent-update" onClick={() => setTick(tick + 1)}>
			{'parent'}
		</button>
		<MemoParent label="stable" log={props.log} />
	</div>
}

function StableBottom(props) @{
	useLayoutEffect(() => {
		props.log('bottom');
	}, null);
	<span id="stable-bottom">{'stable'}</span>
}

function StableMiddle(props) {
	const [step, setStep] = useState(0);
	useLayoutEffect(() => {
		props.log(`middle:${step}`);
		if (step === 0) setStep(1);
	}, [step]);
	return props.children;
}

export function StableChildrenHost(props) @{
	<StableMiddle log={props.log}>
		<StableBottom log={props.log} />
	</StableMiddle>
}

function StableRetryLeaf(props) {
	const value = use(props.promise);
	return <span id="stable-retry-value">{value as string}</span>;
}

function StableRetryShell(props) @{
	<>
		@try {
			<>{props.children}</>
		} @pending {
			<span id="stable-retry-pending">{'loading'}</span>
		}
	</>
}

export function StableChildrenSuspenseRetry(props) @{
	<StableRetryShell>
		<StableRetryLeaf promise={props.promise} />
	</StableRetryShell>
}

const FunctionSwitchContext = createContext('initial');

function FunctionSwitchConsumer(props) @{
	const value = useContext(FunctionSwitchContext);
	useLayoutEffect(() => {
		props.log(`switch-consumer:${value}`);
	}, null);
	<span id="function-switch-consumer">{value}</span>
}

function FunctionSwitchPassthrough(props) {
	const [, setTick] = useState(0);
	_bumpFunctionSwitch = setTick;
	return props.tagged ? props.taggedChild : props.initialChild;
}

function FunctionSwitchShell(props) @{
	const [tagged, setTagged] = useState(false);
	const [value, setValue] = useState('initial');
	_setFunctionSwitchMode = setTagged;
	_setFunctionSwitchContext = setValue;
	<FunctionSwitchContext value={value}>
		<FunctionSwitchPassthrough
			tagged={tagged}
			taggedChild={props.children}
			initialChild={props.initialChild}
		/>
	</FunctionSwitchContext>
}

export function FunctionToTaggedChildrenHost(props) @{
	<FunctionSwitchShell initialChild={() => <span id="function-switch-initial">{'initial'}</span>}>
		<FunctionSwitchConsumer log={props.log} />
	</FunctionSwitchShell>
}

export function CrossRootA(props) @{
	const [value, setValue] = useState(0);
	_setCrossRootA = setValue;
	useLayoutEffect(() => {
		if (value === 1) props.log(`a-sees:${props.other.textContent}`);
	}, [value]);
	<span id="cross-a">{`A${value}`}</span>
}

export function CrossRootB() @{
	const [value, setValue] = useState(0);
	_setCrossRootB = setValue;
	<span id="cross-b">{`B${value}`}</span>
}

function DeleteChild(props) @{
	const [value, setValue] = useState(0);
	_setDeleteChild = setValue;
	useLayoutEffect(() => {
		props.log(`child:${value}`);
	}, [value]);
	<span id="delete-child">{value as number}</span>
}

export function DeletePendingChild(props) @{
	const [show, setShow] = useState(true);
	_setDeleteParent = setShow;
	<div>{show ? <DeleteChild log={props.log} /> : <span id="deleted">{'deleted'}</span>}</div>
}

type DeleteStoreListener = () => void;
type DeleteStore = {
	getSnapshot: () => number;
	set: (next: number) => void;
	subscribe: (listener: DeleteStoreListener) => () => void;
	listenerCount: () => number;
};
type DeleteStoreLog = (message: string) => void;

export function makeDeleteStore(initial = 0): DeleteStore {
	let value = initial;
	const listeners = new Set<DeleteStoreListener>();
	return {
		getSnapshot: () => value,
		set(next: number) {
			value = next;
			for (const listener of listeners) listener();
		},
		subscribe(listener: DeleteStoreListener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		listenerCount: () => listeners.size,
	};
}

function DeleteStoreChildBody(props: { store: DeleteStore; log: DeleteStoreLog }) @{
	const value = useSyncExternalStore(props.store.subscribe, props.store.getSnapshot);
	useEffect(() => {
		props.log(`store-child-effect:${value}`);
		return () => props.log(`store-child-cleanup:${value}`);
	}, [value, props.log]);
	<span id="delete-store-child">{value as number}</span>
}
const DeleteStoreChild = memo(DeleteStoreChildBody);

export function DeletePendingStoreChild(props: { store: DeleteStore; log: DeleteStoreLog }) @{
	const [show, setShow] = useState(true);
	_setDeleteStoreParent = setShow;
	<div>
		{show ? (
			<DeleteStoreChild store={props.store} log={props.log} />
		) : (
			<span id="store-child-deleted">{'deleted'}</span>
		)}
	</div>
}

export function ReentrantEditor(props) @{
	useLayoutEffect(() => {
		if (!props.rendered) props.onChange();
	}, [props.rendered]);
	<div id="editor">{props.text as string}</div>
}

const _renderPhaseBases: string[] = [];

export function resetRenderPhaseBases() {
	_renderPhaseBases.length = 0;
}
export function getRenderPhaseBases() {
	return _renderPhaseBases.slice();
}

export function RenderPhaseBaseState() @{
	const [step, setStep] = useState(0);
	const memoizedStep = step;
	setStep((baseStep: number) => {
		_renderPhaseBases.push(`base:${baseStep},memoized:${memoizedStep}`);
		return baseStep === 0 ? 1 : baseStep;
	});
	<span id="render-phase-base">{step as number}</span>
}

export function HiddenSubtree(props) @{
	<div id="hidden-owner" hidden>
		<span id="hidden-value">{props.value as string}</span>
	</div>
}

export function IndependentCell(props) @{
	const [value, setValue] = useState(0);
	useEffect(() => {
		if (props.trigger) setValue(1);
	}, [props.trigger]);
	<span class="independent-cell">{value as number}</span>
}

export function ManyRootsSpawner(props) @{
	useLayoutEffect(() => {
		props.spawn();
	}, []);
	<span id="root-spawner">{'spawned'}</span>
}

function BatchCell(props) @{
	const [value, setValue] = useState(0);
	props.capture(props.id, setValue);
	<span class="batch-cell" data-id={props.id as number}>
		{value as number}
	</span>
}

export function ManyBatchCells(props) @{
	<div id="many-batch-cells">
		@for (const id of props.ids; key id) {
			<BatchCell id={id} capture={props.capture} />
		}
	</div>
}

export function LayoutEffectLoop() @{
	const [step, setStep] = useState(0);
	useLayoutEffect(() => {
		setStep((value: number) => value + 1);
	}, null);
	<span>{step as number}</span>
}

export function LayoutCleanupLoop() @{
	const [step, setStep] = useState(0);
	useLayoutEffect(() => {
		return () => setStep((value: number) => value + 1);
	}, [step]);
	useLayoutEffect(() => {
		setStep(1);
	}, []);
	<span>{step as number}</span>
}

export function PassiveCleanupLoop() @{
	const [step, setStep] = useState(0);
	useEffect(() => {
		return () => setStep((value: number) => value + 1);
	}, [step]);
	useEffect(() => {
		setStep(1);
	}, []);
	<span>{step as number}</span>
}

export function MixedLayoutRenderLoop() @{
	const [step, setStep] = useState(0);
	const [derived, setDerived] = useState(-1);
	if (derived !== step) setDerived(step);
	useLayoutEffect(() => {
		setStep((value: number) => value + 1);
	}, [derived]);
	<span>{`${step}:${derived}`}</span>
}

function CoalescedLoopChild(props) @{
	const [step, setStep] = useState(0);
	useLayoutEffect(() => {
		if (step < 50) {
			setStep(step + 1);
		} else if (step === 50) {
			props.bumpParent();
			setStep(51);
		}
	}, null);
	<span>{`${props.parent}:${step}`}</span>
}

export function CoalescedParentChildLoop() @{
	const [parent, setParent] = useState(0);
	<CoalescedLoopChild parent={parent} bumpParent={() => setParent((value: number) => value + 1)} />
}

function CrossComponentLoopChild(props) {
	props.update((value: number) => value + 1);
	return null;
}

export function CrossComponentRenderLoop() @{
	const [, setValue] = useState(0);
	<CrossComponentLoopChild update={setValue} />
}

function CrossComponentAsyncLoopChild(props) {
	props.update((value: number) => value + 1);
	return null;
}

export function CrossComponentAsyncRenderLoop() @{
	const [, setValue] = useState(0);
	<CrossComponentAsyncLoopChild update={setValue} />
}

export function NestedEffectUpdates(props) @{
	const [step, setStep] = useState(0);
	_setNestedEffectStep = setStep;
	useEffect(() => {
		if (step < props.limit) setStep((value: number) => value + 1);
	}, null);
	<span id="nested-effect-step">{step as number}</span>
}

// A passive effect advances the step once per commit, and a layout effect
// publishes one converging measurement of each committed step.
export function PassiveStepLayoutMeasure(props: { limit: number }) @{
	const [step, setStep] = useState(0);
	const [measured, setMeasured] = useState(-1);
	useEffect(() => {
		if (step < props.limit) setStep(step + 1);
	}, null);
	useLayoutEffect(() => {
		if (measured !== step) setMeasured(step);
	}, null);
	<span id="passive-layout-measure">{`${step}:${measured}`}</span>
}

// The passive effect advances only after each measurement commits, so every
// step settles before the next one starts and no passive effect is left waiting.
export function PassiveStepAfterMeasure(props: { limit: number }) @{
	const [step, setStep] = useState(0);
	const [measured, setMeasured] = useState(-1);
	useLayoutEffect(() => {
		if (measured !== step) setMeasured(step);
	}, null);
	useEffect(() => {
		if (measured === step && step < props.limit) setStep(step + 1);
	}, [measured]);
	<span id="passive-after-measure">{`${step}:${measured}`}</span>
}

// The same cascade measured through useLayoutSnapshot, which publishes one
// converging snapshot of each committed step.
export function PassiveStepLayoutSnapshot(props: { limit: number }) @{
	const [step, setStep] = useState(0);
	const measured = useLayoutSnapshot(() => step * 10, { initial: -1 });
	useEffect(() => {
		if (step < props.limit) setStep(step + 1);
	}, null);
	<span id="passive-layout-snapshot">{`${step}:${measured}`}</span>
}

function PassiveStepMeasureChild(props: { step: number; publish: (width: number) => void }) @{
	useLayoutEffect(() => {
		props.publish(props.step * 10);
	}, null);
	<span>{props.step as number}</span>
}

// The same cascade with the measurement taken in a child and published to the
// parent that owns the passive step.
export function PassiveStepChildMeasure(props: { limit: number }) @{
	const [step, setStep] = useState(0);
	const [width, setWidth] = useState(-1);
	useEffect(() => {
		if (step < props.limit) setStep(step + 1);
	}, null);
	<div id="passive-child-measure" data-width={width as number}>
		<PassiveStepMeasureChild step={step} publish={setWidth} />
	</div>
}

function PassiveStepOffsetChild(props: { step: number; offset: number }) @{
	const [measured, setMeasured] = useState(-1);
	useLayoutEffect(() => {
		const next = Math.floor((props.step + props.offset) / 2);
		if (measured !== next) setMeasured(next);
	}, null);
	<span>{measured as number}</span>
}

// The same cascade measured by two children with their own state, offset so
// exactly one of them publishes per step. The parent's only updates come from
// its passive effect.
export function PassiveStepSplitMeasure(props: { limit: number }) @{
	const [step, setStep] = useState(0);
	useEffect(() => {
		if (step < props.limit) setStep(step + 1);
	}, null);
	<div id="passive-split-measure" data-step={step as number}>
		<PassiveStepOffsetChild step={step} offset={0} />
		<PassiveStepOffsetChild step={step} offset={1} />
	</div>
}

// A passive effect schedules an update on every commit while a layout effect
// never converges: the layout loop must still exhaust its budget.
export function PassiveCascadeLayoutLoop() @{
	const [step, setStep] = useState(0);
	const [layout, setLayout] = useState(0);
	useEffect(() => {
		setStep((value: number) => value + 1);
	}, null);
	useLayoutEffect(() => {
		setLayout((value: number) => value + 1);
	}, null);
	<span>{`${step}:${layout}`}</span>
}

// A registry owner whose members register/unregister from a layout effect, with a
// plain-return switcher in between: flipping the switch DELETES the mounted member
// while the switcher's own body is still on the render stack, so the member's layout
// destroy is discovered mid-render even though it is commit-phase work.
function DeletionRegistryMember(props) @{
	useLayoutEffect(() => {
		props.register();
		return () => props.unregister();
	}, []);
	<span id="deletion-registry-member">{'member'}</span>
}

function DeletionRegistrySwitcher(props) {
	return props.showMember ? (
		<DeletionRegistryMember register={props.register} unregister={props.unregister} />
	) : null;
}

export function DeletionCleanupRegistry() @{
	const [showMember, setShowMember] = useState(true);
	const [registered, setRegistered] = useState(0);
	_setDeletionRegistrySwitch = setShowMember;
	<div>
		<DeletionRegistrySwitcher
			showMember={showMember}
			register={() => setRegistered((count: number) => count + 1)}
			unregister={() => setRegistered((count: number) => count - 1)}
		/>
		<span id="deletion-registry-count">{registered as number}</span>
	</div>
}

export function ExternalUnmountCleanupSource(props) @{
	useLayoutEffect(() => {
		return () => props.bumpTarget();
	}, []);
	<span id="external-unmount-source">{'source'}</span>
}

export function ExternalUnmountTarget() @{
	const [step, setStep] = useState(0);
	_bumpExternalUnmountTarget = setStep;
	useEffect(() => {
		if (step < 50) setStep((value: number) => value + 1);
	}, null);
	<span id="external-unmount-target">{step as number}</span>
}

export function ManyUpdatesInOneEffect() @{
	const [step, setStep] = useState(0);
	useEffect(() => {
		for (let i = 0; i < 1000; i++) setStep((value: number) => value + 1);
	}, []);
	<span id="many-effect-updates">{step as number}</span>
}

export function SynchronousPassiveEffectLoop() @{
	const [step, setStep] = useState(0);
	useEffect(() => {
		flushSync(() => setStep(step + 1));
	}, [step]);
	<span>{step as number}</span>
}

// Each loop's flushSync render first runs the passive effect the other loop's
// commit queued, so half of each loop's steps start outside its own flushSync.
export function SynchronousPassiveEffectLoops() @{
	<div>
		<SynchronousPassiveEffectLoop />
		<SynchronousPassiveEffectLoop />
	</div>
}

// The child loop mounts one step after this one, so this loop runs out of
// budget first. The child's effect runs before its parent's, and its flushSync
// commit queues its next passive effect, so passive work is waiting when this
// loop's own flushSync spends the last update.
export function SynchronousPassiveEffectLoopOverChild() @{
	const [step, setStep] = useState(0);
	useEffect(() => {
		flushSync(() => setStep(step + 1));
	}, [step]);
	<div>
		@if (step > 0) {
			<SynchronousPassiveEffectLoop />
		}
		<span>{step as number}</span>
	</div>
}

function SynchronousLoopMeasure(props: { step: number }) @{
	const [measured, setMeasured] = useState(props.step);
	useLayoutEffect(() => {
		if (measured !== props.step) setMeasured(props.step);
	}, null);
	<span>{measured as number}</span>
}

// Each step's flushSync commit runs a child layout effect that publishes one
// converging measurement, so that child spends its budget inside a commit the
// passive effect started, while the loop's next passive effect is queued.
export function SynchronousPassiveEffectLoopWithMeasure() @{
	const [step, setStep] = useState(0);
	useEffect(() => {
		flushSync(() => setStep(step + 1));
	}, [step]);
	<SynchronousLoopMeasure step={step} />
}

// These loops deliberately attach a fresh ref on every commit.
export function RefCallbackLoop() @{
	const [count, dispatch] = useReducer((value: number) => value + 1, 0);
	const ref = useCallback(() => {
		for (let i = 0; i < 50; i++) dispatch(1);
	}, null);
	<div ref={ref}>{count as number}</div>
}

export function CountedRefCallbackLoop(props: { onRef: () => void }) @{
	const [count, dispatch] = useReducer((value: number) => value + 1, 0);
	const ref = useCallback(() => {
		props.onRef();
		dispatch(1);
	}, null);
	<div ref={ref}>{count as number}</div>
}

// The same loop, first committed by flushSync in a passive effect.
export function FlushSyncInEffectRefCallbackLoop(props: { onRef: () => void }) @{
	const [shown, setShown] = useState(false);
	useEffect(() => {
		flushSync(() => setShown(true));
	}, []);
	<div>
		@if (shown) {
			<CountedRefCallbackLoop onRef={props.onRef} />
		}
	</div>
}

export function FiniteLayoutChain(props) @{
	const [step, setStep] = useState(0);
	_setFiniteLayoutStep = setStep;
	useLayoutEffect(() => {
		if (step < props.limit) setStep((value: number) => value + 1);
	}, null);
	<span id="finite-layout-step">{step as number}</span>
}

/** A layout chain whose updates run while its component renders. */
export function FiniteMixedChain(props) @{
	const [step, setStep] = useState(0);
	const [derived, setDerived] = useState(-1);
	if (derived !== step) setDerived(step);
	useLayoutEffect(() => {
		if (step < props.limit) setStep((value: number) => value + 1);
	}, [derived]);
	<span>{`${step}:${derived}`}</span>
}
function WaitingChainError(props) @{
	<p>{(props.message + use(props.text)) as string}</p>
}
/** No @pending around a @catch that waits for data. */
export function ChainInWaitingCatch(props) @{
	@try {
		<props.Chain limit={props.limit} />
	} @catch (error) {
		<WaitingChainError message={(error as Error).message} text={props.text} />
	}
}
export function OneStepLayoutUpdate() @{
	const [step, setStep] = useState(0);
	useLayoutEffect(() => {
		if (step === 0) setStep(1);
	}, null);
	<span id="one-step-layout">{step as number}</span>
}

function AlwaysThrows() @{
	throw new Error('error loop');
	<span>{'unreachable'}</span>
}

function RemountAfterError(props) @{
	useLayoutEffect(() => {
		props.remount();
	}, []);
	<span data-error={props.message as string}>{'recovering'}</span>
}

export function ErrorRecoveryLoop() @{
	const [attempt, setAttempt] = useState(0);
	<div data-attempt={attempt as number}>
		@try {
			<AlwaysThrows key={attempt} />
		} @catch (err) {
			<RemountAfterError
				key={attempt}
				message={err.message}
				remount={() => setAttempt((value: number) => value + 1)}
			/>
		}
	</div>
}

export function RootLoopA(props) @{
	useLayoutEffect(() => {
		props.swap('b');
	}, []);
	<span>{'a'}</span>
}

export function RootLoopB(props) @{
	useLayoutEffect(() => {
		props.swap('a');
	}, []);
	<span>{'b'}</span>
}

export function RenderRootLoopA(props) @{
	props.swap('b');
	<span>{'render-a'}</span>
}

export function RenderRootLoopB(props) @{
	props.swap('a');
	<span>{'render-b'}</span>
}
