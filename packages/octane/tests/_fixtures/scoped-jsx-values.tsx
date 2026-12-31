/** @jsxImportSource octane */

import {
	Children,
	ErrorBoundary,
	Suspense,
	cloneElement,
	createContext,
	createElement,
	isValidElement,
	use,
	type ElementDescriptor,
	type OctaneNode,
} from 'octane';

const ValueContext = createContext('outer');

const getterValue = {
	get current() {
		return use(ValueContext);
	},
};

const contextualAttributes = {
	get 'data-value'() {
		return use(ValueContext);
	},
};

const proxyValue = new Proxy(
	{ current: 'outer' },
	{
		get(target, key, receiver) {
			return key === 'current' ? use(ValueContext) : Reflect.get(target, key, receiver);
		},
	},
);

const coercibleValue = {
	[Symbol.toPrimitive]() {
		return use(ValueContext);
	},
};

const iterableValue = {
	*[Symbol.iterator]() {
		yield use(ValueContext);
	},
};

const computedKey = {
	[Symbol.toPrimitive]() {
		return use(ValueContext);
	},
};

const valuesByContext: Record<string, string> = { inner: 'inner', outer: 'outer' };
const sharedContextChild = <span data-context="shared">{getterValue.current}</span>;

function Slot(props: { content: OctaneNode }) {
	return <section data-outlet="slot">{props.content}</section>;
}

function ContextAttributeComponent(props: { value: string }) {
	return (
		<strong data-context="root-component-attribute" data-value={props.value}>
			attribute
		</strong>
	);
}

function InspectContextAttribute(props: { child: OctaneNode }) {
	const child = Children.only(props.child) as ElementDescriptor;
	const cloned = cloneElement(child, { 'data-inspected': 'yes' });
	return (
		<section
			data-root-valid={String(isValidElement(child))}
			data-root-type={String(child.type)}
			data-observed-value={String(child.props['data-value'])}
		>
			{cloned}
		</section>
	);
}

function InspectDeferredChild(props: { child: OctaneNode; name: string }) {
	const child = Children.only(props.child) as ElementDescriptor;
	return (
		<section
			data-inspected-child={props.name}
			data-prop-keys={Object.keys(child.props).join(',')}
			data-observed-child={String(child.props.children)}
		>
			{child}
		</section>
	);
}

function DefaultChildren(props: { children?: OctaneNode; sequence?: string }) {
	return (
		<strong data-default-child="yes" data-seq={props.sequence}>
			{props.children}
		</strong>
	);
}
(DefaultChildren as any).defaultProps = { children: 'default' };

function InspectChildrenThenProvide(props: { child: OctaneNode }) {
	const child = Children.only(props.child) as ElementDescriptor;
	const inspected = String(child.props.children);
	return (
		<ValueContext value={inspected === 'outer' ? 'inner' : 'unexpected'}>{child}</ValueContext>
	);
}

function InspectRecordThenProvide(props: { child: OctaneNode }) {
	const child = Children.only(props.child) as ElementDescriptor;
	const inspected = String(child.props['data-value']);
	return (
		<ValueContext value={inspected === 'outer' ? 'inner' : 'unexpected'}>{child}</ValueContext>
	);
}

function InnerFragmentComponent() {
	return <strong data-context="fragment-component-tag">inner</strong>;
}

function OuterFragmentComponent() {
	return <strong data-context="fragment-component-tag">outer</strong>;
}

const contextualFragmentComponent = {
	get current() {
		return use(ValueContext) === 'inner' ? InnerFragmentComponent : OuterFragmentComponent;
	},
};

function WrappedErrorBoundary(props: { children: OctaneNode }) {
	return (
		<ErrorBoundary fallback={<strong data-fallback="inner">inner</strong>}>
			{props.children}
		</ErrorBoundary>
	);
}

function WrappedSuspense(props: { children: OctaneNode }) {
	return <Suspense fallback={<i data-fallback="pending">pending</i>}>{props.children}</Suspense>;
}

function readFailure(): string {
	throw new Error('scoped failure');
}

const throwingGetter = {
	get current(): string {
		throw new Error('scoped getter failure');
	},
};

export function DirectContext() {
	return (
		<ValueContext value="inner">
			<span data-context="direct">{use(ValueContext)}</span>
		</ValueContext>
	);
}

export function DirectGetterAttributeContext() {
	return (
		<ValueContext value="inner">
			<span data-context="direct-attribute" data-value={getterValue.current}>
				attribute
			</span>
		</ValueContext>
	);
}

export function DirectSpreadAttributeContext() {
	return (
		<ValueContext value="inner">
			<span data-context="direct-spread-attribute" {...contextualAttributes}>
				attribute
			</span>
		</ValueContext>
	);
}

export function DirectDynamicComponentContext() {
	return (
		<ValueContext value="inner">
			<contextualFragmentComponent.current />
		</ValueContext>
	);
}

export function RootHostAttributeContext() {
	const content = (
		<span data-context="root-host-attribute" data-value={getterValue.current}>
			attribute
		</span>
	);
	return <ValueContext value="inner">{content}</ValueContext>;
}

export function RootSpreadAttributeContext() {
	const content = (
		<span data-context="root-spread-attribute" {...contextualAttributes}>
			attribute
		</span>
	);
	return <ValueContext value="inner">{content}</ValueContext>;
}

export function RootComponentAttributeContext() {
	const content = <ContextAttributeComponent value={getterValue.current} />;
	return <ValueContext value="inner">{content}</ValueContext>;
}

export function RootDynamicComponentContext() {
	const content = <contextualFragmentComponent.current />;
	return <ValueContext value="inner">{content}</ValueContext>;
}

export function RootInspectedAttributeContext() {
	const content = (
		<span data-context="root-inspected-attribute" data-value={getterValue.current}>
			attribute
		</span>
	);
	return (
		<ValueContext value="inner">
			<InspectContextAttribute child={content} />
		</ValueContext>
	);
}

export function IndependentDeferredChildren(props: {
	first: string;
	second: string;
	value: string;
}) {
	const first = (
		<span data-sibling="first" data-order="one">
			{props.first + ':' + getterValue.current}
		</span>
	);
	const second = (
		<span data-sibling="second" data-order="two">
			{props.second + ':' + getterValue.current}
		</span>
	);
	const flattened = Children.toArray(first)[0];
	const mapped = Children.map(second, (child) =>
		cloneElement(child as ElementDescriptor, { key: 'replacement', 'data-copy': 'yes' }),
	)![0];
	return (
		<ValueContext value={props.value}>
			<div data-outlet="independent-children">
				<InspectDeferredChild child={flattened} name="first" />
				<InspectDeferredChild child={mapped} name="second" />
			</div>
		</ValueContext>
	);
}

export function DeferredChildrenSources(props: { value: string }) {
	const spread = {
		get children() {
			return 'spread';
		},
		'data-seq': 'spread',
	};
	const fromSpread = <span {...spread}>{getterValue.current}</span>;
	const fromDefaults = <DefaultChildren>{getterValue.current}</DefaultChildren>;
	const defaultOnly = <DefaultChildren sequence={getterValue.current} />;
	return (
		<ValueContext value={props.value}>
			<div data-outlet="children-sources">
				<InspectDeferredChild child={fromSpread} name="spread" />
				<InspectDeferredChild child={fromDefaults} name="defaults" />
				<InspectDeferredChild child={defaultOnly} name="default-only" />
			</div>
		</ValueContext>
	);
}

export function InspectedChildrenProviderContext() {
	const content = <span data-context="inspected-provider-children">{getterValue.current}</span>;
	return <InspectChildrenThenProvide child={content} />;
}

export function InspectedRecordProviderContext() {
	const content = (
		<span data-context="inspected-provider-record" data-value={getterValue.current}>
			attribute
		</span>
	);
	return <InspectRecordThenProvide child={content} />;
}

export function VariableContext() {
	const content = (
		<ValueContext value="inner">
			<span data-context="variable">{use(ValueContext)}</span>
		</ValueContext>
	);
	return <section data-outlet="variable">{content}</section>;
}

export function PropContext() {
	return (
		<Slot
			content={
				<ValueContext value="inner">
					<span data-context="prop">{use(ValueContext)}</span>
				</ValueContext>
			}
		/>
	);
}

export function NestedContext() {
	const nested = {
		items: [
			<ValueContext value="inner">
				<span data-context="nested">{use(ValueContext)}</span>
			</ValueContext>,
		],
	};
	return <section data-outlet="nested">{nested.items[0]}</section>;
}

export function GetterContext() {
	const content = (
		<ValueContext value="inner">
			<span data-context="getter">{getterValue.current}</span>
		</ValueContext>
	);
	return <section>{content}</section>;
}

export function FragmentContext() {
	const content = <>{use(ValueContext)}</>;
	return (
		<ValueContext value="inner">
			<span data-context="fragment">{content}</span>
		</ValueContext>
	);
}

export function FragmentGetterContext() {
	const content = <>{getterValue.current}</>;
	return (
		<ValueContext value="inner">
			<span data-context="fragment-getter">{content}</span>
		</ValueContext>
	);
}

export function NestedFragmentContext() {
	const content = (
		<>
			<>{getterValue.current}</>
		</>
	);
	return (
		<ValueContext value="inner">
			<span data-context="fragment-nested">{content}</span>
		</ValueContext>
	);
}

export function FragmentPropContext() {
	const content = <Slot content={<>{getterValue.current}</>} />;
	return (
		<ValueContext value="inner">
			<section data-context="fragment-prop">{content}</section>
		</ValueContext>
	);
}

export function FragmentArrayContext() {
	const content = [<>{getterValue.current}</>];
	return (
		<ValueContext value="inner">
			<span data-context="fragment-array">{content[0]}</span>
		</ValueContext>
	);
}

export function FragmentNestedExpressionContext() {
	const content = (
		<>
			<strong data-context="fragment-nested-expression">{getterValue.current}</strong>
		</>
	);
	return <ValueContext value="inner">{content}</ValueContext>;
}

export function FragmentNestedAttributeContext() {
	const content = (
		<>
			<strong data-context="fragment-nested-attribute" data-value={getterValue.current}>
				attribute
			</strong>
		</>
	);
	return <ValueContext value="inner">{content}</ValueContext>;
}

export function FragmentDynamicComponentContext() {
	const content = (
		<>
			<contextualFragmentComponent.current />
		</>
	);
	return <ValueContext value="inner">{content}</ValueContext>;
}

export function ProxyContext() {
	const content = (
		<ValueContext value="inner">
			<span data-context="proxy">{proxyValue.current}</span>
		</ValueContext>
	);
	return <section>{content}</section>;
}

export function CoercionContext() {
	const content = (
		<ValueContext value="inner">
			<span data-context="coercion">{'' + coercibleValue}</span>
		</ValueContext>
	);
	return <section>{content}</section>;
}

export function IterableContext() {
	const content = (
		<ValueContext value="inner">
			<span data-context="iterable">{[...iterableValue]}</span>
		</ValueContext>
	);
	return <section>{content}</section>;
}

export function OptionalComputedKeyContext() {
	const content = (
		<ValueContext value="inner">
			<span data-context="optional-key">{valuesByContext?.[computedKey as unknown as string]}</span>
		</ValueContext>
	);
	return <section>{content}</section>;
}

export function GetterAttributeContext() {
	const content = (
		<ValueContext value="inner">
			<span data-context="attribute" data-value={getterValue.current}>
				attribute
			</span>
		</ValueContext>
	);
	return <section>{content}</section>;
}

export function MappedContext() {
	const content = <span data-context="mapped">{getterValue.current}</span>;
	const mapped = Children.map(content, (child) => child);
	return <ValueContext value="inner">{mapped}</ValueContext>;
}

export function FlattenedContext() {
	const content = <span data-context="flattened">{getterValue.current}</span>;
	const flattened = Children.toArray(content);
	return <ValueContext value="inner">{flattened}</ValueContext>;
}

export function ClonedContext() {
	const content = <span data-context="cloned">{getterValue.current}</span>;
	const cloned = cloneElement(content as ElementDescriptor, { 'data-cloned': 'yes' });
	return <ValueContext value="inner">{cloned}</ValueContext>;
}

export function MappedClonedContext() {
	const content = <span data-context="mapped-cloned">{getterValue.current}</span>;
	const mapped = Children.map(content, (child) =>
		cloneElement(child as ElementDescriptor, { 'data-cloned': 'yes' }),
	);
	return <ValueContext value="inner">{mapped}</ValueContext>;
}

export function ConfigReplacedScopedChild() {
	const content = <span data-replacement="config">{throwingGetter.current}</span>;
	const replaced = cloneElement(content as ElementDescriptor, { children: 'configured' });
	return <section>{replaced}</section>;
}

export function ConfigUndefinedReplacedScopedChild() {
	const content = <span data-replacement="config-undefined">{throwingGetter.current}</span>;
	const replaced = cloneElement(content as ElementDescriptor, { children: undefined });
	return <section>{replaced}</section>;
}

export function PositionalReplacedScopedChild() {
	const content = <span data-replacement="positional">{throwingGetter.current}</span>;
	const replaced = cloneElement(content as ElementDescriptor, {}, 'first-', 'second');
	return <section>{replaced}</section>;
}

export function UndefinedReplacedScopedChild() {
	const content = <span data-replacement="undefined">{throwingGetter.current}</span>;
	const replaced = cloneElement(content as ElementDescriptor, {}, undefined);
	return <section>{replaced}</section>;
}

export function SharedDescriptorProviders(props: { first: string; second: string }) {
	return (
		<section data-outlet="shared">
			<ValueContext value={props.first}>{sharedContextChild}</ValueContext>
			<ValueContext value={props.second}>{sharedContextChild}</ValueContext>
		</section>
	);
}

export function SharedRootAttributeProviders(props: { first: string; second: string }) {
	const content = (
		<span data-context="shared-root" data-value={getterValue.current}>
			{getterValue.current}
		</span>
	);
	return (
		<section data-outlet="shared-root">
			<ValueContext value={props.first}>{content}</ValueContext>
			<ValueContext value={props.second}>{content}</ValueContext>
		</section>
	);
}

export function BuiltInErrorValue() {
	const content = (
		<ErrorBoundary fallback={<strong data-fallback="inner">inner</strong>}>
			<span>{readFailure()}</span>
		</ErrorBoundary>
	);
	return (
		<ErrorBoundary fallback={<strong data-fallback="outer">outer</strong>}>{content}</ErrorBoundary>
	);
}

export function WrappedErrorValue() {
	const content = (
		<WrappedErrorBoundary>
			<span>{readFailure()}</span>
		</WrappedErrorBoundary>
	);
	return (
		<ErrorBoundary fallback={<strong data-fallback="outer">outer</strong>}>{content}</ErrorBoundary>
	);
}

export function WrappedGetterErrorValue() {
	const content = (
		<WrappedErrorBoundary>
			<span>{throwingGetter.current}</span>
		</WrappedErrorBoundary>
	);
	return (
		<ErrorBoundary fallback={<strong data-fallback="outer">outer</strong>}>{content}</ErrorBoundary>
	);
}

export function FragmentErrorValue() {
	const content = <>{throwingGetter.current}</>;
	return (
		<ErrorBoundary fallback={<strong data-fallback="inner">inner</strong>}>{content}</ErrorBoundary>
	);
}

export function RootGetterErrorValue() {
	const content = <span data-root-error={throwingGetter.current}>unreachable</span>;
	return (
		<ErrorBoundary fallback={<strong data-fallback="inner">inner</strong>}>{content}</ErrorBoundary>
	);
}

export function MappedErrorValue() {
	const content = <span>{throwingGetter.current}</span>;
	const mapped = Children.map(content, (child) => child);
	return (
		<ErrorBoundary fallback={<strong data-fallback="inner">inner</strong>}>{mapped}</ErrorBoundary>
	);
}

export function FlattenedErrorValue() {
	const content = <span>{throwingGetter.current}</span>;
	const flattened = Children.toArray(content);
	return (
		<ErrorBoundary fallback={<strong data-fallback="inner">inner</strong>}>
			{flattened}
		</ErrorBoundary>
	);
}

export function ClonedErrorValue() {
	const content = <span>{throwingGetter.current}</span>;
	const cloned = cloneElement(content as ElementDescriptor, {});
	return (
		<ErrorBoundary fallback={<strong data-fallback="inner">inner</strong>}>{cloned}</ErrorBoundary>
	);
}

export function DirectSuspense(props: { promise: Promise<string> }) {
	return (
		<Suspense fallback={<i data-fallback="pending">pending</i>}>
			<span data-resolved="direct">{use(props.promise)}</span>
		</Suspense>
	);
}

export function VariableSuspense(props: { promise: Promise<string> }) {
	const content = (
		<Suspense fallback={<i data-fallback="pending">pending</i>}>
			<span data-resolved="variable">{use(props.promise)}</span>
		</Suspense>
	);
	return <section data-outlet="suspense">{content}</section>;
}

export function WrappedSuspenseValue(props: { promise: Promise<string> }) {
	const content = (
		<WrappedSuspense>
			<span data-resolved="wrapped">{use(props.promise)}</span>
		</WrappedSuspense>
	);
	return <section data-outlet="suspense">{content}</section>;
}

export function GetterSuspenseValue(props: { promise: Promise<string> }) {
	const suspendedValue = {
		get current() {
			return use(props.promise);
		},
	};
	const content = (
		<WrappedSuspense>
			<span data-resolved="getter">{suspendedValue.current}</span>
		</WrappedSuspense>
	);
	return <section data-outlet="suspense">{content}</section>;
}

export function FragmentSuspense(props: { promise: Promise<string> }) {
	const content = <>{use(props.promise)}</>;
	return (
		<Suspense fallback={<i data-fallback="pending">pending</i>}>
			<span data-resolved="fragment">{content}</span>
		</Suspense>
	);
}

export function RootGetterSuspense(props: { promise: Promise<string> }) {
	const suspendedValue = {
		get current() {
			return use(props.promise);
		},
	};
	const content = (
		<span data-resolved="root-attribute" data-value={suspendedValue.current}>
			{'resolved'}
		</span>
	);
	return <Suspense fallback={<i data-fallback="pending">pending</i>}>{content}</Suspense>;
}

export function MappedSuspense(props: { promise: Promise<string> }) {
	const content = <span data-resolved="mapped">{use(props.promise)}</span>;
	const mapped = Children.map(content, (child) => child);
	return <Suspense fallback={<i data-fallback="pending">pending</i>}>{mapped}</Suspense>;
}

export function FlattenedSuspense(props: { promise: Promise<string> }) {
	const content = <span data-resolved="flattened">{use(props.promise)}</span>;
	const flattened = Children.toArray(content);
	return <Suspense fallback={<i data-fallback="pending">pending</i>}>{flattened}</Suspense>;
}

export function ClonedSuspense(props: { promise: Promise<string> }) {
	const content = <span data-resolved="cloned">{use(props.promise)}</span>;
	const cloned = cloneElement(content as ElementDescriptor, {});
	return <Suspense fallback={<i data-fallback="pending">pending</i>}>{cloned}</Suspense>;
}

function InspectChild(props: { child: OctaneNode }) {
	const child = Children.only(props.child) as ElementDescriptor;
	const cloned = cloneElement(child, { 'data-inspected': 'yes' });
	return (
		<section
			data-valid={String(isValidElement(child))}
			data-element-type={String(child.type)}
			data-child-type={typeof child.props.children}
		>
			{cloned}
		</section>
	);
}

function InspectIndexedChildren(props: { children: OctaneNode }) {
	const children = Children.toArray(props.children);
	const indexed = children[1];
	return (
		<section
			data-fragment-count={String(children.length)}
			data-fragment-type={isValidElement(indexed) ? String(indexed.type) : 'missing'}
		>
			{indexed}
		</section>
	);
}

function collectionLabel() {
	return 'inspected';
}

export function IndexedFragmentChildren(props: { name: string }) {
	return (
		<InspectIndexedChildren
			children={
				<>
					Hello <strong data-indexed="yes">{props.name}</strong>
				</>
			}
		/>
	);
}

export function OrdinaryElementValue() {
	const content = <span data-ordinary="yes">ordinary</span>;
	return <InspectChild child={content} />;
}

export function InspectableExpressionValue() {
	const content = <span data-ordinary="expression">{collectionLabel()}</span>;
	return <InspectChild child={content} />;
}

export function DirectCreateElementValue() {
	const content = createElement('span', { 'data-ordinary': 'create-element' }, 'direct');
	return <InspectChild child={content} />;
}

// A value that is valid only while a synchronous call runs, like the editor
// state a library makes active around a callback that builds JSX.
let activeScope: string | null = null;

function readActiveScope(): string {
	if (activeScope === null) throw new Error('No active scope');
	return activeScope;
}

export function runInScope<T>(scope: string, run: () => T): T {
	const previous = activeScope;
	activeScope = scope;
	try {
		return run();
	} finally {
		activeScope = previous;
	}
}

class ScopedDecorator {
	getLabel(): string {
		return readActiveScope();
	}

	decorateInline() {
		return <span data-scope="inline">{this.getLabel()}</span>;
	}

	decorateLocal() {
		const label = this.getLabel();
		return <span data-scope="local">{label}</span>;
	}

	decorateCreateElement() {
		return createElement('span', { 'data-scope': 'create-element' }, this.getLabel());
	}
}

export const scopedDecorator = new ScopedDecorator();

export function ScopeOutlet(props: { content: OctaneNode }) {
	return <section data-outlet="scope">{props.content}</section>;
}

function CounterChild({ i }: { i: number }) {
	return <b>{String(i)}</b>;
}

// Bindings reassigned after a JSX value evaluated. React reads each one when the
// expression runs, so every row keeps the value current at its creation.
export function MappedCounterValues() {
	let n = -1;
	return (
		<ul>
			{['a', 'b', 'c'].map((x) => {
				n++;
				return (
					<li key={x} data-snapshot="mapped">
						<CounterChild i={n} />
						<em data-value={String(n)}>{String(n)}</em>
					</li>
				);
			})}
		</ul>
	);
}

export function LoopPushedValues({ count }: { count: number }) {
	const rows = [];
	let label = '';
	for (let i = 0; i < 3; i++) {
		label = 'row ' + i;
		rows.push(
			<li key={i} data-snapshot="loop" data-value={label}>
				<CounterChild i={count} />
				{label}
			</li>,
		);
		count--;
	}
	return <ol>{rows}</ol>;
}

// A row that reads a variable from further down has no value to capture. It
// reads the variable once, when it renders.
export function LaterDeclaredValues() {
	const rows = ['a', 'b'].map((x) => (
		<li key={x} data-snapshot="later">
			<em data-value={label}>{label}</em>
		</li>
	));
	let label = 'declared';
	label = 'reassigned';
	return <ul>{rows}</ul>;
}

export function InspectedLaterValues() {
	const rows = ['a', 'b'].map((x) => (
		<li key={x} data-snapshot="inspected">
			<em data-value={label}>{label}</em>
		</li>
	));
	let label = 'inspected';
	for (const row of rows) Children.count(row.props.children);
	label = 'reassigned';
	return <ul>{rows}</ul>;
}

export function TooEarlyInspectedValue() {
	const rows = ['a'].map((x) => <li key={x}>{label}</li>);
	Children.count(rows[0]!.props.children);
	let label = 'declared';
	label = 'reassigned';
	return <ul>{rows}</ul>;
}

// An iterator calls back when it is read, which is after the declaration here.
export function IteratorCounterValues() {
	const rows = ['a', 'b'].values().map((x) => {
		n++;
		return (
			<li key={x} data-snapshot="iterator">
				<em data-value={String(n)}>{String(n)}</em>
			</li>
		);
	});
	let n = 0;
	return <ul>{[...rows]}</ul>;
}

export function SnapshotWithinProvider() {
	let label = 'created';
	const content = (
		<ValueContext value="inner">
			<span data-snapshot="provider" data-value={label}>
				{getterValue.current}
			</span>
		</ValueContext>
	);
	label = 'reassigned';
	return <section>{content}</section>;
}

// Wrapping an element in a new one assigned to the same variable must nest the
// previous element, not the wrapper itself.
export function WrappedReassignment() {
	let content = (
		<b data-snapshot="wrapped" data-value="inner">
			inner
		</b>
	);
	content = <i data-wrapper="">{content}</i>;
	return <section>{content}</section>;
}

function Labeled(props: { label: string }) {
	return (
		<i data-snapshot="direct" data-value={props.label}>
			{props.label}
		</i>
	);
}

let directLabel = '';

function DirectLabel() {
	return <Labeled label={directLabel} />;
}

export function DirectCallRecord() {
	directLabel = 'called';
	const content = DirectLabel();
	directLabel = 'rendered';
	return <section>{content}</section>;
}
