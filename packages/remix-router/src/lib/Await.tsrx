'use strong';

// Await — port of react-router@8.2.0 lib/components.tsx's Await +
// AwaitErrorBoundary + ResolveAwait onto octane. The class boundary becomes an
// octane @try/@catch; the "throw to the suspense boundary" becomes use(promise)
// (octane's suspend primitive); the TrackedPromise decoration (_tracked/_data/
// _error defineProperty) is kept verbatim so useAsyncValue/useAsyncError and
// AwaitContext consumers stay upstream-identical.
//
// Boundary layering (upstream parity): a class boundary does NOT catch its own
// render throws, so the no-errorElement rethrow (bubble to the ROUTE boundary)
// and the pending suspension live in AwaitBody, OUTSIDE Await's render-error
// catch; the @try/@catch wraps only the CHILDREN render (what upstream's
// componentDidCatch actually sees).
import { use, useCallback, useContext, useLinkedState, useMemo, isChildrenBlock } from 'octane';
import type { OctaneNode } from 'octane';
import { AwaitContext, DataRouterContext, DataRouterStateContext } from './context.ts';
import { getRoutePattern } from './router/utils.ts';
import type { TrackedPromise } from './router/utils.ts';

type AwaitErrorHandler = (error: unknown, errorInfo?: unknown) => void;

type AwaitProps = {
	// Upstream types this `TrackedPromise | any` — anything non-promise renders
	// as an immediately-resolved value.
	resolve: any;
	errorElement?: OctaneNode;
	children?: OctaneNode | ((data: any) => OctaneNode);
};

// NOTE: children are forwarded in PROP position (children={...}) through the
// internal layers — a JSX `{props.children}` child would be re-wrapped into an
// octane children BLOCK at each hop, destroying the render-prop identity the
// isChildrenBlock guard in ResolveAwait relies on.
export function Await(props: AwaitProps) @{
	const dataRouterContext = useContext(DataRouterContext);
	const dataRouterStateContext = useContext(DataRouterStateContext);

	const onError = useCallback(
		(error: unknown, errorInfo?: unknown) => {
			if (dataRouterContext && dataRouterContext.onError && dataRouterStateContext) {
				dataRouterContext.onError(error, {
					location: dataRouterStateContext.location,
					params: dataRouterStateContext.matches[0]?.params || {},
					pattern: getRoutePattern(dataRouterStateContext.matches),
					errorInfo,
				});
			}
		},
		[dataRouterContext, dataRouterStateContext],
	);

	<AwaitBody
		resolve={props.resolve}
		errorElement={props.errorElement}
		onError={onError}
		children={props.children}
	/>
}

type AwaitBodyProps = AwaitProps & { onError?: AwaitErrorHandler };

function makeTrackedResolvedPromise(data: unknown): TrackedPromise {
	const promise = Promise.resolve() as TrackedPromise;
	Object.defineProperty(promise, '_tracked', { get: () => true });
	Object.defineProperty(promise, '_data', { get: () => data });
	return promise;
}

function makeTrackedRejectedPromise(error: unknown): TrackedPromise {
	const promise = Promise.reject().catch(() => {}) as TrackedPromise; // Avoid unhandled rejection warnings
	Object.defineProperty(promise, '_tracked', { get: () => true });
	Object.defineProperty(promise, '_error', { get: () => error });
	return promise;
}

function AwaitRawPromise(props: AwaitBodyProps) @{
	const data = use(props.resolve);
	const promise = useMemo(() => makeTrackedResolvedPromise(data), [data]);
	@if (props.errorElement) {
		@try {
			<AwaitContext value={promise}>
				<ResolveAwait children={props.children} />
			</AwaitContext>
		} @catch (caught) {
			<AwaitCaught caught={caught} errorElement={props.errorElement} onError={props.onError} />
		}
	} @else {
		<AwaitContext value={promise}>
			<ResolveAwait children={props.children} />
		</AwaitContext>
	}
}

function AwaitRejected(props: {
	error: unknown;
	errorElement?: OctaneNode;
	onError?: AwaitErrorHandler;
}) @{
	const [rejectedError] = useLinkedState(props.error, (error) => {
		props.onError?.(error);
		return error;
	});

	if (!props.errorElement) {
		throw rejectedError;
	}

	const promise = useMemo(() => makeTrackedRejectedPromise(rejectedError), [rejectedError]);
	<AwaitContext value={promise}>{props.errorElement}</AwaitContext>
}

function AwaitBody(props: AwaitBodyProps) @{
	const isPromise = props.resolve instanceof Promise;
	const isPreTracked = isPromise && Boolean((props.resolve as TrackedPromise)._tracked);

	@if (isPromise && !isPreTracked) {
		@try {
			<AwaitRawPromise
				resolve={props.resolve}
				errorElement={props.errorElement}
				onError={props.onError}
				children={props.children}
			/>
		} @catch (rejected) {
			<AwaitRejected error={rejected} errorElement={props.errorElement} onError={props.onError} />
		}
	} @else {
		const promise: TrackedPromise = isPreTracked
			? props.resolve
			: makeTrackedResolvedPromise(props.resolve);
		const status: 'pending' | 'success' | 'error' = isPreTracked
			? '_error' in promise
				? 'error'
				: '_data' in promise
					? 'success'
					: 'pending'
			: 'success';

		if (status === 'error' && !props.errorElement) {
			// No errorElement, throw to the nearest route-level error boundary.
			// (Outside the children @try below — a boundary never catches its own
			// render throw, upstream parity.)
			throw promise._error;
		}

		if (status === 'pending') {
			// Suspend to the nearest boundary; the replay re-enters with
			// _data/_error defined. use() is octane's suspend primitive (upstream
			// throws the promise).
			use(promise);
		}

		@if (status === 'error') {
			<AwaitContext value={promise}>{props.errorElement}</AwaitContext>
		} @else {
			@try {
				<AwaitContext value={promise}>
					<ResolveAwait children={props.children} />
				</AwaitContext>
			} @catch (caught) {
				<AwaitCaught caught={caught} errorElement={props.errorElement} onError={props.onError} />
			}
		}
	}
}

// A render error from the children — upstream's getDerivedStateFromError turns
// it into a rejected tracked promise rendered through errorElement (or
// rethrown when there is none).
type AwaitCaughtProps = {
	caught: unknown;
	errorElement?: OctaneNode;
	onError?: AwaitErrorHandler;
};

function AwaitCaught(props: AwaitCaughtProps) @{
	// componentDidCatch parity — once per distinct caught error, during render.
	const [renderError] = useLinkedState(props.caught, (caught) => {
		if (props.onError) {
			props.onError(caught, { componentStack: '' });
		} else {
			console.error('<Await> caught the following error during render', caught, {
				componentStack: '',
			});
		}
		return caught;
	});

	if (!props.errorElement) {
		// Rethrow from the catch branch → propagates to the parent boundary.
		throw renderError;
	}

	const promise = useMemo(() => makeTrackedRejectedPromise(renderError), [renderError]);
	<AwaitContext value={promise}>{props.errorElement}</AwaitContext>
}

// Indirection to leverage useAsyncValue for a render-prop API on `<Await>`.
// (useAsyncValue inlined via AwaitContext to keep this file free of a hooks.ts
// dependency; identical semantics.)
function ResolveAwait(props: { children?: OctaneNode | ((data: any) => OctaneNode) }) @{
	const value = useContext(AwaitContext);
	const data = value?._data;
	// Render-prop guard: octane children BLOCKS are functions too — only a real
	// user render-prop gets called (isChildrenBlock idiom).
	const toRender =
		typeof props.children === 'function' && !isChildrenBlock(props.children)
			? props.children(data)
			: props.children;
	<>{toRender}</>
}
