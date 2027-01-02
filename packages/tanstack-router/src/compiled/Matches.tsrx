'use strong';

import {
	CompiledOutlet as CompiledComponent,
	CompiledContext,
	Hydrate,
	trustHTML,
	useContext,
	useLayoutEffect,
	useRef,
} from 'octane';
import { __runOnCatch } from 'octane/internal/client';
import { never } from 'octane/hydration';
import type { AnyRouter, NotFoundError } from '@tanstack/router-core';
import { isNotFound, rootRouteId, setupScrollRestoration } from '@tanstack/router-core';
import { isServer } from '@tanstack/router-core/isServer';
import { getScrollRestorationScriptForRouter } from '@tanstack/router-core/scroll-restoration-script';
import { routerContext, matchContext, useRouter } from './bindings';
import { useStore } from '../useStore';
import { useTransitioner, usePresentedMatches } from '../Transitioner.tsrx';
import { useHydrated } from '../ClientOnly.tsrx';
import { ErrorComponent } from '../ErrorComponent.tsrx';

export function PreconfiguredRouterProvider(props: { router: AnyRouter }) @{
	const router = props.router;
	if (router.options.Wrap || router.options.InnerWrap) {
		throw new Error(
			'Compiled providers do not accept Wrap or InnerWrap. Use RouterProvider from @octanejs/tanstack-router for renderable wrappers.',
		);
	}
	<CompiledContext context={routerContext} value={router}>
		<CompiledMatches />
	</CompiledContext>
}

function setupRouterScrollRestoration(router: AnyRouter) {
	if (router.options.scrollRestoration) setupScrollRestoration(router);
}

function CompiledMatches() @{
	const router = useRouter();
	const rootRoute = (router.routesById as any)[rootRouteId];
	useLayoutEffect(() => setupRouterScrollRestoration(router));
	useTransitioner(router);
	@try {
		// A page from the server keeps its document while something in the root waits.
		@if (router.ssr) {
			<CompiledMatchesInner />
		} @else {
			@try {
				<CompiledMatchesInner />
			} @pending {
				<CompiledPending route={rootRoute} />
			}
		}
	} @catch (error, reset) {
		if (router.options.disableGlobalCatchBoundary) throw error;
		const failure = resolveFailure(error, rootRoute, router, true);
		<CompiledFailure
			error={error}
			reset={reset}
			route={rootRoute}
			router={router}
			failure={failure}
		/>
	}
}

function CompiledMatchesInner() @{
	const router = useRouter();
	const matches = usePresentedMatches(router);
	const rootMatch = matches[0];
	@if (rootMatch) {
		<CompiledContext context={matchContext} value={rootMatch.routeId}>
			<CompiledMatch routeId={rootMatch.routeId} />
		</CompiledContext>
	}
}

function CompiledPending(props: { route?: any; waitForTransition?: boolean }) @{
	const router = useRouter();
	if (props.waitForTransition) {
		// Observe the transaction with the pending match it owns, not through the
		// stable router identity during Strong render.
		const transition = useStore(router.stores.getMatchStore(props.route.id), () => router._tx?.[5]);
		if (transition) throw transition;
	}
	const Pending = props.route?.options.pendingComponent ?? router.options.defaultPendingComponent;
	@if (Pending) {
		<CompiledComponent component={Pending} props={{}} />
	}
}

// Route IDs enter this tree from published match snapshots. Router-core has
// already created their stable presentation stores before notifying readers.
function CompiledWrap(props: { component?: any; children?: unknown }) @{
	@if (props.component) {
		<CompiledComponent component={props.component} props={{ children: props.children }} />
	} @else {
		<>{props.children}</>
	}
}

// The root route may render the document itself, so it only gets a Suspense boundary of
// its own inside an explicit shell, when it opts in, or when it skips the server.
function canWrapInSuspense(route: any, noSsr: boolean) {
	return !route.isRoot || route.options.shellComponent || route.options.wrapInSuspense || noSsr;
}

export function CompiledMatch(props: { routeId: string }) @{
	const router = useRouter();
	const store = router.stores.getMatchStore(props.routeId);
	const ssr = useStore(store, (match: any) => match.ssr);
	const route = (router.routesById as Record<string, any>)[props.routeId];
	const pending = route.options.pendingComponent ?? router.options.defaultPendingComponent;
	const errorComponent = route.options.errorComponent ?? router.options.defaultErrorComponent;
	const noSsr = ssr === false || ssr === 'data-only';
	const hasSuspense =
		canWrapInSuspense(route, noSsr) &&
		((route.options.wrapInSuspense ?? pending ?? errorComponent?.preload) || noSsr);
	<CompiledWrap component={route.isRoot ? route.options.shellComponent : undefined}>
		<CompiledContext context={matchContext} value={props.routeId}>
			@if (hasSuspense) {
				@try {
					<CompiledMatchContent route={route} routeId={props.routeId} noSsr={noSsr} />
				} @pending {
					<CompiledPending route={route} />
				}
			} @else {
				<CompiledMatchContent route={route} routeId={props.routeId} noSsr={noSsr} />
			}
		</CompiledContext>
		@if (route.parentRoute?.id === rootRouteId && router.options.scrollRestoration) {
			<CompiledScrollRestoration />
		}
	</CompiledWrap>
}

function CompiledScrollRestoration() @{
	const router = useRouter();
	const hydrated = useHydrated();
	const option = router.options.scrollRestoration;
	const script = getScrollRestorationScriptForRouter(router);
	// Keep the location predicate live: the router identity survives location changes.
	let rendersScript = true;
	if (typeof option === 'function') rendersScript = option({ location: router.latestLocation });
	@if ((script !== null || rendersScript) && ((isServer ?? router.isServer) || !hydrated)) {
		<Hydrate split={false} when={never()}>
			<script nonce={router.options.ssr?.nonce} dangerouslySetInnerHTML={trustHTML(script ?? '')} />
		</Hydrate>
	}
}

// Without a configured Suspense boundary, both lazy imports and loader promises
// pass through to the next ancestor boundary. The match still owns its errors.
function CompiledMatchContent(props: { route: any; routeId: string; noSsr: boolean }) @{
	@try {
		<CompiledMatchInner routeId={props.routeId} noSsr={props.noSsr} />
	} @catch (error, reset) {
		const router = useRouter();
		const failure = resolveFailure(error, props.route, router, false);
		<CompiledFailure
			error={error}
			reset={reset}
			route={props.route}
			router={router}
			failure={failure}
		/>
	}
}

function resolveFailure(error: any, route: any, router: AnyRouter, global: boolean) {
	const errorComponent = global
		? ErrorComponent
		: (route.options.errorComponent ?? router.options.defaultErrorComponent);
	const notFoundComponent = route.isRoot
		? (route.options.notFoundComponent ?? router.options.notFoundRoute?.options.component)
		: route.options.notFoundComponent;
	const missing = isNotFound(error);
	if (missing) {
		error.routeId ??= route.id;
		if (!notFoundComponent || error.routeId !== route.id) throw error;
	} else {
		if (!errorComponent) throw error;
		// The compatibility owner initializes its reported-error ref to null.
		if (!global && error !== null) {
			__runOnCatch(() => {
				const onCatch = route.options.onCatch ?? router.options.defaultOnCatch;
				onCatch?.(error, { componentStack: '' });
			});
		}
	}
	return { component: missing ? notFoundComponent : errorComponent, missing };
}

function CompiledFailure(props: {
	error: any;
	reset: () => void;
	route: any;
	router: AnyRouter;
	failure: ReturnType<typeof resolveFailure>;
}) @{
	const match = useStore(props.router.stores.getMatchStore(props.route.id), (value: any) => value);
	const firstMatch = useRef(match);
	useLayoutEffect(() => {
		if (firstMatch.current !== match) {
			firstMatch.current = match;
			props.reset();
		}
	});
	<CompiledComponent
		component={props.failure.component}
		props={
			props.failure.missing
				? props.error
				: { error: props.error, reset: props.reset, info: { componentStack: '' } }
		}
	/>
}

function CompiledMatchInner(props: { routeId: string; noSsr: boolean }) @{
	const router = useRouter();
	const match = useStore(router.stores.getMatchStore(props.routeId), (m: any) => m);
	const route = (router.routesById as Record<string, any>)[props.routeId];
	const hydrated = useHydrated();
	const Comp = route.options.component ?? router.options.defaultComponent;
	const remountFn = route.options.remountDeps ?? router.options.defaultRemountDeps;
	const remountDeps = remountFn?.({
		routeId: props.routeId,
		loaderDeps: match.loaderDeps,
		params: match._strictParams,
		search: match._strictSearch,
	});
	const key = remountDeps ? JSON.stringify(remountDeps) : undefined;
	// Pending UI in place of a root that renders the document would remove <html>.
	// The match of a server-rendered page keeps its data, so it stays as it is.
	const pending =
		match.status === 'pending' && (!router.ssr || canWrapInSuspense(route, props.noSsr));
	@if ((props.noSsr && !hydrated) || pending) {
		<CompiledPending route={route} waitForTransition={pending && !props.noSsr} />
	} @else if (match.status === 'notFound') {
		<CompiledNotFound route={route} error={match.error} />
	} @else if (match.status === 'error') {
		@if (isServer ?? (router as any).isServer) {
			<CompiledComponent
				component={
					route.options.errorComponent ?? router.options.defaultErrorComponent ?? ErrorComponent
				}
				props={{ error: match.error, reset: undefined, info: { componentStack: '' } }}
			/>
		} @else {
			throw match.error;
			<></>
		}
	} @else if (Comp) {
		<CompiledComponent key={key} component={Comp} props={{}} />
	} @else {
		<CompiledOutlet />
	}
}

// Reads exactly the next TanStack match, preserving nearest-match contexts and
// fuzzy/root not-found placement. This is distinct from octane's component outlet.
export function CompiledOutlet() @{
	const router = useRouter();
	const routeId = useContext(matchContext)!;
	const store = router.stores.getMatchStore(routeId);
	const notFound = useStore(
		store,
		(m: any) => ({ global: !!m?._notFound, error: m?.error }),
		(a, b) => a.global === b.global && a.error === b.error,
	);
	const childId = useStore(router.stores.ids, (ids: Array<string>) => {
		const i = ids.indexOf(routeId);
		return i >= 0 ? ids[i + 1] : undefined;
	});
	@if (notFound.global) {
		<CompiledNotFound route={(router.routesById as any)[routeId]} error={notFound.error} />
	} @else if (childId) {
		@if (routeId === rootRouteId) {
			@try {
				<CompiledMatch routeId={childId} />
			} @pending {
				<CompiledPending />
			}
		} @else {
			<CompiledMatch routeId={childId} />
		}
	}
}

function CompiledNotFound(props: { route: any; error?: NotFoundError }) @{
	const router = useRouter();
	const NotFound = props.route.options.notFoundComponent ?? router.options.defaultNotFoundComponent;
	@if (NotFound) {
		<CompiledComponent component={NotFound} props={props.error ?? {}} />
	} @else {
		<p>Not Found</p>
	}
}
