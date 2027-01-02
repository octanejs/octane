'use strong';

import type { AnyRouter } from '@tanstack/router-core';

// Whether a route renders inside a Suspense boundary of its own. The root route may
// render the document itself, so it only gets one inside an explicit shell, when it
// opts in, or when it skips the server.
export function hasSuspense(router: AnyRouter, route: any, noSsr: boolean): boolean {
	const { options, isRoot } = route;
	if (noSsr) return true;
	if (isRoot && !options.shellComponent && !options.wrapInSuspense) return false;
	return !!(
		options.wrapInSuspense ??
		options.pendingComponent ??
		router.options.defaultPendingComponent ??
		(options.errorComponent ?? router.options.defaultErrorComponent)?.preload
	);
}
