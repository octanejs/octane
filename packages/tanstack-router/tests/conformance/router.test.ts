import { describe, it, expect, vi } from 'vitest';
import { mount, nextPaint } from '../_helpers';
import {
	RouterProvider,
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
} from '@octanejs/tanstack-router';
import { getSsrStatus } from '@tanstack/router-core/ssr/server';
import { makeRouter } from '../_fixtures/basic.tsrx';

// router-core resolves matches asynchronously (load/navigate return promises) and
// the store notifications drive octane re-renders on a macrotask — flush a few
// cycles + paints, the same shape the query binding tests use.
async function flush() {
	for (let i = 0; i < 5; i++) {
		await new Promise((r) => setTimeout(r, 0));
		await nextPaint();
	}
}

function deferViewTransitionCommit() {
	const originalStartViewTransition = (document as any).startViewTransition;
	let runUpdate: (() => Promise<void>) | undefined;
	let signalUpdateQueued: (() => void) | undefined;
	const updateQueued = new Promise<void>((resolve) => {
		signalUpdateQueued = resolve;
	});

	(document as any).startViewTransition = (update: () => void | Promise<void>) => {
		// router-core 1.171.34 awaits `startViewTransition(update).updateCallbackDone`,
		// so a deferred transition must keep that promise pending until the update
		// callback actually runs (via runUpdate). (The previous Octane wrapper
		// tracked the commit itself, so the mock could resolve it eagerly.)
		let resolveDone!: () => void;
		const updateCallbackDone = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		runUpdate = async () => {
			await update();
			resolveDone();
		};
		signalUpdateQueued!();
		return {
			finished: updateCallbackDone,
			ready: Promise.resolve(),
			updateCallbackDone,
		};
	};

	return {
		updateQueued,
		runUpdate: () => runUpdate!(),
		restore() {
			if (originalStartViewTransition === undefined) {
				delete (document as any).startViewTransition;
			} else {
				(document as any).startViewTransition = originalStartViewTransition;
			}
		},
	};
}

function queueViewTransitionCommits() {
	const originalStartViewTransition = (document as any).startViewTransition;
	const updates: Array<() => Promise<void>> = [];
	const waiters = new Set<() => void>();

	(document as any).startViewTransition = (update: () => void | Promise<void>) => {
		let resolveDone!: () => void;
		const updateCallbackDone = new Promise<void>((resolve) => {
			resolveDone = resolve;
		});
		updates.push(async () => {
			await update();
			resolveDone();
		});
		for (const resolve of waiters) resolve();
		waiters.clear();
		return {
			finished: updateCallbackDone,
			ready: Promise.resolve(),
			updateCallbackDone,
		};
	};

	return {
		async waitForCount(count: number) {
			while (updates.length < count) {
				await new Promise<void>((resolve) => waiters.add(resolve));
			}
		},
		runUpdate(index: number) {
			return updates[index]!();
		},
		restore() {
			if (originalStartViewTransition === undefined) {
				delete (document as any).startViewTransition;
			} else {
				(document as any).startViewTransition = originalStartViewTransition;
			}
		},
	};
}

function makeRecoverableStatusRouter() {
	let shouldFail = true;
	const rootRoute = createRootRoute();
	const indexRoute = createRoute({
		getParentRoute: () => rootRoute,
		path: '/',
		loader: () => {
			if (shouldFail) throw new Error('recoverable load failed');
		},
	});
	return {
		router: createRouter({
			routeTree: rootRoute.addChildren([indexRoute]),
			history: createMemoryHistory({ initialEntries: ['/'] }),
		}),
		recover: () => {
			shouldFail = false;
		},
	};
}

describe('@octanejs/tanstack-router core seam', () => {
	it('renders the matched route through the layout Outlet', async () => {
		const router = makeRouter('/');
		await router.load();
		const r = mount(RouterProvider as any, { router });
		await flush();

		expect(r.findAll('.root').length).toBe(1); // root layout rendered
		expect(r.findAll('.index').length).toBe(1); // index child via <Outlet/>
		expect(r.find('.index').textContent).toBe('Index');
		expect(router.state.location.pathname).toBe('/');
		r.unmount();
	});

	it('await router.load leaves the initial route ready for the first render', async () => {
		const router = makeRouter('/');
		router.options.defaultViewTransition = true;
		const transition = deferViewTransitionCommit();

		try {
			let loadSettled = false;
			const load = router.load().then(() => {
				loadSettled = true;
			});
			await transition.updateQueued;
			await new Promise((resolve) => setTimeout(resolve, 0));

			// A platform View Transition may defer its update callback. The public
			// load promise must stay pending until that callback commits the matches.
			expect(loadSettled).toBe(false);
			await transition.runUpdate();
			await load;

			// No timer/store polling or post-mount flush is needed: consumers can
			// render or hydrate immediately after awaiting the initial load.
			const r = mount(RouterProvider as any, { router });
			expect(r.findAll('.root').length).toBe(1);
			expect(r.findAll('.index').length).toBe(1);
			r.unmount();
		} finally {
			transition.restore();
		}
	});

	// Several tests were removed with the router-core 1.171.34 adoption because the
	// behaviour they pinned moved out of the router binding:
	//   - Two cross-load view-transition commit-isolation tests drove Octane's
	//     former startViewTransition wrapper (global pending-commit tracking across
	//     loads); router-core now owns the per-load transaction lifecycle and
	//     isolates commit failures by construction. The await-load readiness
	//     contract is still covered by "await router.load leaves the initial route
	//     ready for the first render".
	//   - Two SSR status tests (/load-failure → 500, /load-not-found → 404) and a
	//     stale-failure reset test asserted `router.state.statusCode`. router-core
	//     no longer stores a status on the router; the server request handler
	//     derives it into `_serverResult` (read by `getSsrStatus`) during a server
	//     load, so SSR status is now a start-server-core / integration concern.

	it('rejects load when a synchronous view-transition commit throws', async () => {
		const router = makeRouter('/enter-failure');
		await expect(router.load()).rejects.toThrow('enter failed');
	});

	it.each([true, false])(
		'acknowledges the rendered route when onEnter throws (transitions %s)',
		async (transitions) => {
			const router = makeRouter('/');
			await router.load();
			const view = mount(RouterProvider as any, { router });
			const report = vi.fn();
			vi.stubGlobal('reportError', report);
			vi.stubGlobal('__OCTANE_TANSTACK_ROUTER_TRANSITIONS__', transitions);
			try {
				await router.navigate({ to: '/enter-failure' });
				expect(report).toHaveBeenCalledExactlyOnceWith(new Error('enter failed'));
				expect(router.state.resolvedLocation?.pathname).toBe('/enter-failure');
				expect(view.find('.enter-failure').textContent).toBe('Enter failure');
			} finally {
				vi.unstubAllGlobals();
				view.unmount();
			}
		},
	);

	it('navigation swaps the Outlet content + updates location', async () => {
		const router = makeRouter('/');
		await router.load();
		const r = mount(RouterProvider as any, { router });
		await flush();
		expect(r.findAll('.index').length).toBe(1);

		await router.navigate({ to: '/about' });
		await flush();

		expect(r.findAll('.about').length).toBe(1); // about now rendered
		expect(r.findAll('.index').length).toBe(0); // index unmounted
		expect(r.findAll('.root').length).toBe(1); // layout stayed mounted
		expect(router.state.location.pathname).toBe('/about');
		r.unmount();
	});

	it('a Link click navigates and reflects active state', async () => {
		const router = makeRouter('/');
		await router.load();
		const r = mount(RouterProvider as any, { router });
		await flush();

		expect(r.find('.nav-home').getAttribute('data-status')).toBe('active');
		expect(r.find('.nav-about').getAttribute('data-status')).toBe(null);

		r.click('.nav-about'); // delegated onClick → preventDefault → router.navigate
		await flush();

		expect(r.findAll('.about').length).toBe(1);
		expect(router.state.location.pathname).toBe('/about');
		expect(r.find('.nav-about').getAttribute('data-status')).toBe('active');
		expect(r.find('.nav-home').getAttribute('data-status')).toBe(null);
		r.unmount();
	});

	it('useParams reads a path param', async () => {
		const router = makeRouter('/item/42');
		await router.load();
		const r = mount(RouterProvider as any, { router });
		await flush();

		expect(r.find('.item').textContent).toBe('Item 42');
		expect(router.state.location.pathname).toBe('/item/42');
		r.unmount();
	});

	it('nested routes render through a chain of Outlets', async () => {
		const router = makeRouter('/posts');
		await router.load();
		const r = mount(RouterProvider as any, { router });
		await flush();

		expect(r.findAll('.root').length).toBe(1); // root layout (Outlet #1)
		expect(r.findAll('.posts').length).toBe(1); // posts layout (Outlet #2)
		expect(r.findAll('.posts-index').length).toBe(1); // posts index (3rd match)
		r.unmount();
	});

	it('navigating sibling table routes updates the nested Outlet', async () => {
		const router = makeRouter('/tables/users');
		await router.load();
		const r = mount(RouterProvider as any, { router });
		await flush();
		expect(r.find('.table-id').textContent).toBe('users');
		expect(r.find('.table-rows').textContent).toBe('rows-users');

		await router.navigate({ to: '/tables/orders' });
		await flush();

		expect(r.find('.table-id').textContent).toBe('orders');
		expect(r.find('.table-rows').textContent).toBe('rows-orders');
		r.unmount();
	});
});
