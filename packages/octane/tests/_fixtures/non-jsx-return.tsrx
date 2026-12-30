import {
	createElement,
	memo,
	use,
	useEffect,
	useState,
	useTransition,
	ViewTransition,
	type OctaneNode,
} from 'octane';

export interface ReturnedContentProps {
	label: string;
	count: number;
	onIncrement: () => void;
	log: (entry: string) => void;
	onRef: (node: HTMLButtonElement | null) => void;
}

export interface OptionalReturnProps {
	shown: boolean;
	item?: { title: string };
	label: string;
	empty?: 'bare' | 'fallthrough';
	log: ReturnedContentProps['log'];
	onRef: ReturnedContentProps['onRef'];
}

export function ReturnedContent(props: ReturnedContentProps) @{
	const [count, setCount] = useState(0);
	useEffect(() => {
		props.log('mount');
		return () => props.log('cleanup');
	});
	<button
		class="returned-content"
		ref={props.onRef}
		onClick={() => {
			setCount(count + 1);
			props.onIncrement();
		}}
	>
		{props.label + ':' + props.count + ':' + count}
	</button>
}

export function UndefinedBranch(props: OptionalReturnProps) {
	const [count, setCount] = useState(0);
	return props.shown ? (
		<ReturnedContent
			label={props.label}
			count={count}
			onIncrement={() => setCount(count + 1)}
			log={props.log}
			onRef={props.onRef}
		/>
	) : (
		(undefined as never)
	);
}

export function OptionalTransition(props: OptionalReturnProps) {
	const [count, setCount] = useState(0);
	return (
		props.item && (
			<ViewTransition exit="auto" default="none">
				<ReturnedContent
					label={props.item.title}
					count={count}
					onIncrement={() => setCount(count + 1)}
					log={props.log}
					onRef={props.onRef}
				/>
			</ViewTransition>
		)
	);
}

export function ReturnedOutputWithSibling(props: OptionalReturnProps & { read: () => string }) @{
	<section class="returned-siblings">
		<UndefinedBranch shown={props.shown} label={props.label} log={props.log} onRef={props.onRef} />
		<p class="returned-sibling">{props.read() as string}</p>
	</section>
}

// A component used at a `<Foo/>` site need not return JSX — it can return a
// primitive (coerced to text) or take an early return. "Component-ness" is the
// use-site, not the declaration; the renderable return-path coerces.
function Foo(props) {
	if (props.foo) return 123;
	return props.title;
}

export function App(props) @{
	<div>
		<Foo foo={props.foo} title={props.title} />
	</div>
}

// One ordinary return-based component covering every generic output shape the
// client runtime must continue reconciling when compiled-void applications
// tree-shake that machinery away.
export function Mixed(props) {
	if (props.mode === 'text') return props.label;
	if (props.mode === 'number') return 42;
	if (props.mode === 'null') return null;
	if (props.mode === 'void') return;
	if (props.mode === 'undefined') return undefined;
	if (props.mode === 'array') {
		return [
			createElement('i', { key: 'a', class: 'array-a' }, 'A'),
			createElement('i', { key: 'b', class: 'array-b' }, 'B'),
		];
	}
	return <button class="host">{props.label as string}</button>;
}

export function NestedMixed(props) @{
	<section>
		<Mixed mode={props.mode} label={props.label} />
	</section>
}

// A TSRX shorthand body may return a value before reaching its compiled
// template. The two output modes must not share the template binding bag or
// leave their previous DOM behind when props switch the reachable path.
function MixedInlineImpl(props) @{
	if (props.mode === 'null') return null;
	if (props.mode === 'text') return props.label;
	if (props.mode === 'void') return;
	if (props.mode === 'undefined') return undefined;

	<section class="mixed-inline">
		<span class="mixed-label">{props.label as string}</span>
		@if (props.detail) {
			<strong class="mixed-detail">detail</strong>
		}
	</section>
}

export const MixedInline = memo(MixedInlineImpl);

export function MixedFragment(props) @{
	if (props.empty) return null;

	<>
		<span class="mixed-fragment-a">{props.label as string}</span>
		<span class="mixed-fragment-b">B</span>
	</>
}

// A `@{ … }` body need not reach an output node at all: every rendered value can
// come from its own returns, leaving the block with no template. Falling off the
// end then renders nothing, exactly like the trailing `return null` a reader
// would write by hand. Setup still runs, so slot-keyed hooks keep their state
// across the value the body chose to return.
export function Outputless(props) @{
	const [count, setCount] = useState(props.start);

	if (props.mode === 'text') return props.label;
	if (props.mode === 'host') {
		return (
			<b class="outputless-host" onClick={() => setCount(count + 1)}>
				{count as string}
			</b>
		);
	}
}

// Same shape, but every path returns, so the block's tail return is
// unreachable. The runtime must still read this body as returned output rather
// than as one that already emitted a template.
export function OutputlessTerminal(props) @{
	const [count] = useState(props.start);

	if (props.mode === 'null') return null;
	if (props.mode === 'text') return props.label;
	return <b class="terminal-host">{count as string}</b>;
}

export function NestedOutputless(props) @{
	<main class="outputless-parent">
		<Outputless mode={props.mode} label={props.label} start={props.start} />
	</main>
}

export function NestedMixedInline(props) @{
	<main class="mixed-parent">
		<MixedInline mode={props.mode} label={props.label} detail={props.detail} />
	</main>
}

const GuardedCounter = memo(function GuardedCounter({ shown }: { shown: boolean }) @{
	if (!shown) return null;
	const [count, setCount] = useState(1);
	<button onClick={() => setCount(count + 1)}>{count as number}</button>
});

export function GuardedMemoApp({ shown }: { shown: boolean }) @{
	<main>
		<GuardedCounter shown={shown} />
	</main>
}

const NestedGuardedCounter = memo(function NestedGuardedCounter({ shown }: { shown: boolean }) @{
	if (!shown) return null;
	const [count, setCount] = useState(1);
	<button onClick={() => setCount(count + 1)}>{count as number}</button>
});

export function GuardedOwnerMemoApp({
	shown,
	active = true,
}: {
	shown: boolean;
	active?: boolean;
}) @{
	if (!active) return null;
	<main>
		<NestedGuardedCounter shown={shown} />
	</main>
}

const guardedState = useState;
const GuardedAliasedCounter = memo!(
	function GuardedAliasedCounter({ shown }: { shown: boolean }) @{
		if (!shown) return null;
		const [count, setCount, getCount] = guardedState(1);
		<button onClick={() => setCount(getCount() + 1)}>{count as number}</button>
	}!,
)!;

export function GuardedAliasedMemoApp({ shown }: { shown: boolean }) @{
	<main>
		<GuardedAliasedCounter shown={shown} />
	</main>
}

// Exported, so its callback keeps the authored null return.
export const ExportedGuardedCounter = memo(function ExportedGuardedCounter({
	shown,
}: {
	shown: boolean;
}) @{
	if (!shown) return null;
	const [count, setCount] = useState(1);
	<button onClick={() => setCount(count + 1)}>{count as number}</button>
});

export function GuardedExportedMemoApp({ shown }: { shown: boolean }) @{
	<main>
		<ExportedGuardedCounter shown={shown} />
	</main>
}

const EscapedGuardedCounter = memo!(
	function EscapedGuardedCounter({ shown }: { shown: boolean }) @{
		if (!shown) return null;
		<output>shown</output>
	}!,
)!;

export function EscapedGuardedMemoApp() @{
	const call = EscapedGuardedCounter.type as (props: { shown: boolean }) => OctaneNode;
	const result = call({ shown: false });
	<main>
		<span>{String(result)}</span>
		<EscapedGuardedCounter shown={true} />
	</main>
}

export function MixedList(props) @{
	const prefix = props.prefix;
	if (!props.items) return null;

	<ul class="mixed-list">
		@for (const item of props.items; key item.id) {
			<li>{prefix + ':' + item.label}</li>
		}
	</ul>
}

function AwaitedValue(props) @{
	const value = use(props.promise);
	<span class="mixed-transition-value">{value as string}</span>
}

function MixedTransitionOutput(props) @{
	if (props.mode === 'text') return props.label;
	if (props.mode === 'returned') {
		return createElement(AwaitedValue, { promise: props.promise });
	}

	<section class="mixed-transition-inline" ref={props.onRef}>
		<AwaitedValue promise={props.promise} />
	</section>
}

export function MixedTransitionApp(props) @{
	const [mode, setMode] = useState(props.initialMode);
	const [promise, setPromise] = useState(props.initialPromise);
	const [isPending, start] = useTransition();

	<div>
		<button
			class="mixed-transition-swap"
			onClick={() =>
				start(() => {
					setMode(props.nextMode);
					setPromise(props.nextPromise);
				})
			}
		>
			{'swap'}
		</button>
		<span class="mixed-transition-pending">{isPending ? 'pending' : 'idle'}</span>
		<div class="mixed-transition-stage">
			@try {
				<MixedTransitionOutput
					mode={mode}
					label="committed"
					promise={promise}
					onRef={props.onRef}
				/>
			} @pending {
				<i class="mixed-transition-fallback">fallback</i>
			}
		</div>
	</div>
}

export function GuardedInlineChild({ shown }: { shown: boolean }) @{
	<main>
		{() => @{
			if (!shown) return null;
			const [count, setCount, getCount] = useState(1);
			<button onClick={() => setCount(getCount() + 1)}>{count as number}</button>
		}}
	</main>
}

function RenderTimeHost(props: { render: (text: string) => OctaneNode; text: string }) @{
	<p>{props.render(props.text)}</p>
}

function EventHost(props: { render: (text: string) => OctaneNode; text: string }) @{
	const [called, setCalled] = useState<OctaneNode>(null);
	<>
		<button onClick={() => setCalled(props.render(props.text))}>{'call'}</button>
		<output>{called}</output>
	</>
}

// A template that can return is a function that returns its output, so a host
// may call it, as it may call the same function written inline as the prop.
export function SetupTemplateCalls({ text }: { text: string }) @{
	const render = (value: string) => @{
		if (!value) return null;
		<b>{value as string}</b>
	};
	<main>
		<RenderTimeHost render={render} text={text} />
		<EventHost render={render} text={text} />
	</main>
}

export function ValueReturnInlineChild({ mode }: { mode: 'text' | 'none' | 'template' }) @{
	<main>
		{() => @{
			if (mode === 'text') return 'plain';
			if (mode === 'none') return null;
			const [count, setCount, getCount] = useState(1);
			<button onClick={() => setCount(getCount() + 1)}>{count as number}</button>
		}}
	</main>
}
