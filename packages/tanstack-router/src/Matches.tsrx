// Runs the navigation engine and renders the match tree root — port of react-router's
// Matches.tsx. Structure mirrors upstream:
//
//   useTransitioner + InnerWrap? > Suspense(root pending)? > MatchesInner
//   MatchesInner: matchContext(firstId) > global CatchBoundary? > Match(firstId)
//
// The outermost Suspense (fallback is the root route's pendingComponent ??
// defaultPendingComponent ?? null) is only there when the router starts without a
// server. A page that the server rendered (`router.ssr`, set on both sides) has its
// document already: when something in the root layout waits, the root keeps the page,
// while a boundary around <html> would take the whole document away. The global
// CatchBoundary (opt out: `disableGlobalCatchBoundary`) renders the generic
// ErrorComponent for errors no route boundary caught, reset by `loadedAt`.
import { useLayoutEffect, createElement, Suspense } from 'octane';
import { setupScrollRestoration, rootRouteId } from '@tanstack/router-core';
import { useRouter, matchContext as MatchContext } from './context';
import { useTransitioner, usePresentedMatches } from './Transitioner.tsrx';
import { Match } from './Match.tsrx';
import { CatchBoundary, ErrorComponent } from './CatchBoundary.tsrx';
import { SafeFragment } from './SafeFragment.tsrx';

export function Matches() @{
	const router = useRouter();
	const rootRoute = (router.routesById as any)[rootRouteId];
	const PendingComponent =
		rootRoute.options.pendingComponent ?? router.options.defaultPendingComponent;
	const pendingElement = PendingComponent ? createElement(PendingComponent, {}) : null;
	const InnerWrap = router.options.InnerWrap ?? SafeFragment;
	const PendingWrap = router.ssr ? SafeFragment : Suspense;

	// `createRouter({ scrollRestoration: true })` wires scroll save/restore here, so
	// it works without the (deprecated) <ScrollRestoration/> component.
	useLayoutEffect(() => {
		if (router.options.scrollRestoration) setupScrollRestoration(router);
	}, [router]);
	useTransitioner(router);

	<InnerWrap>
		<PendingWrap fallback={pendingElement}>
			<MatchesInner />
		</PendingWrap>
	</InnerWrap>
}

function MatchesInner() @{
	const router = useRouter();
	const matches = usePresentedMatches(router);
	const rootMatch = matches[0];
	const routeId = rootMatch?.routeId as string | undefined;
	const CatchWrap = router.options.disableGlobalCatchBoundary ? SafeFragment : CatchBoundary;

	<MatchContext value={routeId}>
		<CatchWrap getResetKey={() => rootMatch} errorComponent={ErrorComponent}>
			@if (routeId) {
				<Match routeId={routeId} />
			}
		</CatchWrap>
	</MatchContext>
}
