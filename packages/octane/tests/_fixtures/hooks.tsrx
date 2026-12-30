import {
	Activity,
	useState as octaneUseState,
	useReducer,
	useEffect,
	useLayoutEffect,
	useInsertionEffect,
	useMemo as octaneUseMemo,
	useCallback,
	useRef as octaneUseRef,
} from 'octane';
import type { OctaneNode } from 'octane';

// Lazy initial value
export function LazyInit() @{
	const [n, setN] = octaneUseState(() => 41 + 1);
	<span>{n as string}</span>
}

// Two independent useState slots
export function TwoStates() @{
	const [a, setA] = octaneUseState(1);
	const [b, setB] = octaneUseState(10);
	<div>
		<button id="a" onClick={() => setA(a + 1)}>
			{a as string}
		</button>
		<button id="b" onClick={() => setB(b + 2)}>
			{b as string}
		</button>
	</div>
}

export function StateValueProbe(props) @{
	const [value, setValue, getValue] = octaneUseState(() => props.initial);
	props.expose(setValue, getValue);
	<span>{props.display(value) as string}</span>
}

// useReducer
export function Tally() @{
	const [n, dispatch] = useReducer((s, a) => s + a, 0);
	<button onClick={() => dispatch(5)}>{n as string}</button>
}

// useMemo — recompute only when deps change.
// useRef(N) returns { current: N } — the runtime wraps.
export function MemoTest(props) @{
	const computeCount = octaneUseRef(0);
	const doubled = octaneUseMemo(() => {
		computeCount.current++;
		return props.n * 2;
	});
	<div>
		<span class="val">{doubled as string}</span>
		<span class="count">{computeCount.current as string}</span>
	</div>
}

function useComputed(factory, dependencies) {
	return octaneUseMemo(factory, dependencies);
}

export function CustomMemoDeps(props) @{
	const value = useComputed(() => props.compute(props.value));
	<div>
		<span class="value">{value as string}</span>
		<span class="noise">{props.noise as string}</span>
	</div>
}

export function CustomMemoPair(props) @{
	const first = useComputed(() => 'A' + props.value);
	const second = useComputed(() => 'B' + props.value);
	<span>{first + '/' + second}</span>
}

export function CastCustomMemoPair(props) @{
	const first = (useComputed as typeof useComputed)(() => 'A' + props.value);
	const second = (useComputed as typeof useComputed)(() => 'B' + props.value);
	<span>{first + '/' + second}</span>
}

function useMemo(callback, options) {
	return Array.isArray(options) ? 'unexpected dependencies' : callback();
}

export function BuiltinLookalike(props) @{
	const value = useMemo(() => props.value);
	<span>{value as string}</span>
}

function useState(value) {
	return [value, () => value];
}

function useRef(value) {
	return { current: value };
}

export function StableResultLookalikes(props) @{
	const [, read] = useState(props.value);
	const ref = useRef(props.value);
	const value = useComputed(() => read() + '/' + ref.current);
	<span>{value as string}</span>
}

function useSelectorLike(selector, equality) {
	return Array.isArray(equality) ? 'unexpected dependencies' : selector();
}

export function CustomSelectorCallback(props) @{
	const value = useSelectorLike(() => props.value);
	<span>{value as string}</span>
}

// useCallback — stable identity per deps
export function CbTest(props) @{
	const cb = useCallback(() => props.label);
	<span>{props.label as string}</span>
}

function useForwardedCallback<T extends (...args: any[]) => any>(
	callback: T,
	dependencies: unknown[] | null,
): T {
	return useCallback(callback, dependencies);
}

export function ForwardedCallbackPair({
	first,
	second,
	dependencies,
	observe,
	label,
}: {
	first: () => string;
	second: () => string;
	dependencies: unknown[] | null;
	observe: (first: () => string, second: () => string) => void;
	label: string;
}) @{
	const firstCallback = useForwardedCallback(first, dependencies);
	const secondCallback = useForwardedCallback(second, dependencies);
	observe(firstCallback, secondCallback);
	<span>{label}</span>
}

export function CallbackRenderPass({ observe }: { observe: (callback: () => number) => void }) @{
	const [step, setStep] = octaneUseState(0);
	const callback = useForwardedCallback(() => step, []);
	observe(callback);
	if (step === 0) setStep(1);
	<span>{'step=' + step + ' callback=' + callback()}</span>
}

// useRef — survives across renders, mutations don't trigger re-render.
export function RefTest() @{
	const ref = octaneUseRef(0);
	const [tick, setTick] = octaneUseState(0);
	<button
		onClick={() => {
			ref.current++;
			setTick(tick + 1);
		}}
	>
		{ref.current as string}
	</button>
}

// useEffect — fires after commit; cleanup on unmount
export function EffectMount(props) @{
	useEffect(() => {
		props.onMount();
		return () => {
			props.onUnmount();
		};
	});
	<div>{'mounted'}</div>
}

// useEffect with deps — re-fires when deps change
export function EffectDeps(props) @{
	useEffect(() => {
		props.cb(props.n);
	});
	<span>{props.n as string}</span>
}

function useObservedEffect(callback, dependencies) {
	useEffect(callback, dependencies);
}

export function CustomEffectDeps(props) @{
	useObservedEffect(() => props.cb(props.value));
	<span>{props.noise as string}</span>
}

// useLayoutEffect runs synchronously (before passive useEffect)
export function LayoutVsEffect(props) @{
	useEffect(() => {
		props.order.push('e');
	});
	useLayoutEffect(() => {
		props.order.push('l');
	});
	useInsertionEffect(() => {
		props.order.push('i');
	});
	<div>{'x'}</div>
}

// `null` is the explicit every-render escape hatch now that omission means
// compiler-inferred dependencies.
export function EffectAlways(props) @{
	useEffect(() => props.cb(props.n), null);
	<span>{props.n as string}</span>
}

export function EffectArguments(props) @{
	useInsertionEffect(props.insertion, props.deps);
	useLayoutEffect(props.layout, props.deps);
	useEffect(props.passive, props.deps);
	<span>{props.label as string}</span>
}

function Frame(props: { children: OctaneNode }) @{
	<section>{props.children}</section>
}

function Echo(props: { value: string; other: string }) @{
	<i>{(props.value + '|' + props.other) as string}</i>
}

type Compute = (site: string, label: string) => string;

function useSiteValue(site: string, label: string, compute: Compute) {
	return octaneUseMemo(() => compute(site, label));
}

// A hook called in each place a template evaluates an expression: an attribute,
// a text hole, component props, each directive head, a JSX ternary's test, a
// `.map` receiver, and the nested bodies of an arm, component children and @for
// items. Each call site keeps its own state.
export function TemplateHooks({
	label,
	tick,
	compute,
}: {
	label: string;
	tick: number;
	compute: Compute;
}) @{
	<div data-tick={tick}>
		<p title={octaneUseMemo(() => compute('attribute', label))}>
			{octaneUseMemo(() => compute('text', label)) as string}
		</p>
		<Echo
			value={useSiteValue('prop', label, compute)}
			other={useSiteValue('other', label, compute)}
		/>
		@if (octaneUseMemo(() => compute('if', label))) {
			<b title={octaneUseMemo(() => compute('arm', label))} />
		}
		@switch (octaneUseMemo(() => compute('switch', label))) {
			@default: {
				<s />
			}
		}
		<Activity mode={octaneUseMemo(() => compute('activity', label)) ? 'visible' : 'hidden'}>
			<q />
		</Activity>
		{octaneUseMemo(() => compute('ternary', label)) ? <em /> : null}
		<Frame>{octaneUseMemo(() => compute('children', label)) as string}</Frame>
		<ul>
			@for (const item of octaneUseMemo(() => compute('for', label)) ? ['x', 'y'] : []; key item) {
				<li title={octaneUseMemo(() => compute(item, label))} />
			}
		</ul>
		<ol>
			{octaneUseMemo(() => [compute('map', label)]).map((value) => (
				<li key={value}>{value as string}</li>
			))}
		</ol>
	</div>
}
