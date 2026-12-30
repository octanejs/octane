import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createRoot, hydrateRoot, lazy, type Root } from 'octane';
import { lazy as serverLazy, renderToString } from 'octane/server';
import * as RouterModule from 'octane/router';
import {
	RouterProvider,
	createBrowserHistory,
	createMemoryHistory,
	createRouter,
	fileRoute,
	notFound,
	parseSearch,
	redirect,
	route,
	stringifySearch,
	type Route,
	type Router,
	type RouterOptions,
	type StandardSchemaV1,
} from 'octane/router';
import { RouteBoundary } from 'octane/router/boundary';
import { handleRouterRequest, renderHead, routerScript } from 'octane/router/server';
import { installTestClock, type TestClock } from 'octane/testing';
import { loadServerFixture } from './_server-fixture.js';
import { resetStreamRuntimeGlobals } from './_server-stream.js';
import * as views from './_fixtures/signals-router-features.tsrx';

/**
 * octane/router beyond the client core (RFC #3001 Phases 1–3 and 5): search
 * params, loader deps, beforeLoad, boundaries, preloading, deferred data,
 * navigation lifecycle, actions and fetchers, single flight, and SSR seeds.
 */
const listSearch: StandardSchemaV1<unknown, { page: number; sort?: string }> = {
	'~standard': {
		version: 1,
		vendor: 'test',
		validate(value) {
			const raw = value as Record<string, unknown>;
			const page = Number(raw['page'] ?? 1);
			if (!Number.isInteger(page)) return { issues: [{ message: 'page must be an integer' }] };
			return { value: raw['sort'] === undefined ? { page } : { page, sort: String(raw['sort']) } };
		},
	},
};

interface Api {
	log: string[];
	likes: number;
	titles: Map<string, string>;
	actions: FormData[];
	comments: { resolve: (rows: string[]) => void } | null;
}

function api(): Api {
	return { log: [], likes: 0, titles: new Map(), actions: [], comments: null };
}

function routes(a: Api, overrides: Partial<RouterOptions> = {}): RouterOptions['routes'] {
	const itemRoute = route('items/$id', {
		component: views.Item,
		catch: views.RouteCatch,
		notFound: views.RouteNotFound,
		tags: ['items'],
		loader: async ({ params }) => {
			a.log.push('item:' + params.id);
			if (params.id === 'boom') throw new Error('item failed');
			if (params.id === 'gone') throw notFound();
			return { id: params.id, title: a.titles.get(params.id) ?? 'Item ' + params.id };
		},
		defer: {
			comments: () =>
				new Promise<string[]>((resolve) => {
					a.comments = { resolve };
				}),
		},
		head: ({ loaderData }) => ({
			title: (loaderData as { title: string }).title,
			meta: [{ name: 'description', content: 'item' }],
		}),
		action: async ({ formData, params }) => {
			a.actions.push(formData);
			if (formData.has('title')) {
				a.titles.set(params.id, String(formData.get('title')));
				return { saved: String(formData.get('title')) };
			}
			return { likes: ++a.likes };
		},
	});
	return [
		route('/', {
			component: views.Root,
			head: () => ({ title: 'App', meta: [{ name: 'description', content: 'app' }] }),
			children: [
				route('/', { component: views.Home }),
				route('list', {
					component: views.List,
					catch: views.RouteCatch,
					search: listSearch,
					// Reads only `page`: a `sort` change never reloads it.
					loader: async ({ search }) => {
						a.log.push('list:' + search.page);
						return { page: search.page, rows: ['r' + search.page] };
					},
				}),
				itemRoute,
				route('secret', {
					component: views.Secret,
					beforeLoad: ({ context }) => {
						if (!context['user']) throw redirect('/list');
						return { role: 'admin' };
					},
				}),
				route('missing/$id', {
					notFound: views.RouteNotFound,
					beforeLoad: () => {
						throw notFound();
					},
				}),
				...(overrides.routes ?? []),
			],
		}),
	];
}

describe('octane/router features', () => {
	let container: HTMLElement | undefined;
	let root: Root | undefined;
	let router: Router | undefined;
	let clock: TestClock;

	beforeEach(() => {
		clock = installTestClock({ globals: true });
	});

	afterEach(() => {
		root?.unmount();
		root = undefined;
		router?.dispose();
		router = undefined;
		container?.remove();
		container = undefined;
		clock.uninstall();
		resetStreamRuntimeGlobals();
		vi.unstubAllGlobals();
	});

	const settle = () => act(() => clock.advance(0));
	const $ = (selector: string) => container!.querySelector(selector);

	async function mount(initial: string, options: Partial<RouterOptions> = {}) {
		const a = api();
		const history = createMemoryHistory(initial);
		router = createRouter({
			history,
			scopeKey: 'router-features',
			boundary: RouteBoundary,
			notFound: views.AppNotFound,
			context: { user: null },
			...options,
			routes: routes(a, options),
		});
		container = document.createElement('div');
		document.body.append(container);
		root = createRoot(container);
		await act(() => root!.render(RouterProvider, { router: router! }));
		await settle();
		return { a, history, router: router! };
	}

	it('reads JSON search values and preserves the same text when sent as strings', () => {
		const text = {
			query: 'new shoes',
			empty: '',
			number: ' \t\r\n-1.5e2 ',
			page: '2',
			yes: 'true',
			no: 'false',
			none: 'null',
			quoted: '"red"',
			list: '["red"]',
			filter: '{"size":3}',
			malformed: '[red]',
		};
		expect(parseSearch(new URLSearchParams(text).toString())).toEqual({
			...text,
			number: -150,
			page: 2,
			yes: true,
			no: false,
			none: null,
			quoted: 'red',
			list: ['red'],
			filter: { size: 3 },
		});
		expect(parseSearch(stringifySearch(text))).toEqual(text);
	});

	it('validates search params, shares them structurally and keys loaders by the keys they read', async () => {
		const { a, router } = await mount('/list?page=2');
		expect($('.list')?.getAttribute('data-page')).toBe('2');
		expect($('.list')?.getAttribute('data-search-page')).toBe('2');
		expect(a.log).toEqual(['list:2']);
		const before = router.location$.get().search;

		// The loader never read `sort`, so changing it reloads nothing.
		await act(() => router.navigate('/list?page=2&sort=new'));
		await settle();
		expect(a.log).toEqual(['list:2']);
		expect(router.location$.get().search).not.toBe(before);

		await act(() => router.navigate('/list?page=3&sort=new'));
		await settle();
		expect(a.log).toEqual(['list:2', 'list:3']);
		expect($('.list')?.getAttribute('data-page')).toBe('3');
	});

	it('routes a search validation failure to the route catch arm', async () => {
		await mount('/list?page=x');
		expect($('.route-catch')?.textContent).toContain('page must be an integer');
		expect($('.root')).not.toBeNull();
	});

	it('redirects from beforeLoad and merges its context', async () => {
		const { history, a } = await mount('/');
		await act(() => router!.navigate('/secret'));
		await settle();
		expect(router!.location$.get().pathname).toBe('/list');
		expect(history.entries.at(-1)).toBe('/list');
		expect(a.log).toEqual(['list:1']);
		expect($('.secret')).toBeNull();

		root!.unmount();
		root = undefined;
		router!.dispose();
		const next = createRouter({
			history: createMemoryHistory('/secret'),
			scopeKey: 'router-features-2',
			boundary: RouteBoundary,
			context: { user: { id: 1 } },
			routes: routes(api()),
		});
		router = next;
		expect(next.matchesOf(next.matchKeys$.get()).at(-1)?.context).toEqual({
			user: { id: 1 },
			role: 'admin',
		});
	});

	it('renders notFound from beforeLoad, a loader, and an unmatched URL', async () => {
		await mount('/missing/1');
		expect($('.route-not-found')?.textContent).toBe('no such item');
		await act(() => router!.navigate('/nowhere'));
		await settle();
		expect($('.root .app-not-found')?.textContent).toBe('404');
		await act(() => router!.navigate('/items/gone'));
		await settle();
		expect($('.route-not-found')?.textContent).toBe('no such item');
	});

	it('routes a loader error to the route catch arm', async () => {
		await mount('/items/boom');
		expect($('.route-catch')?.textContent).toBe('item failed');
	});

	it('keeps the query when navigating to a fragment on the current page', async () => {
		const { router, history, a } = await mount('/list?page=2');
		await act(() => router.navigate('#details'));
		await settle();
		expect(history.current().href).toBe('/list?page=2#details');
		expect(a.log).toEqual(['list:2']);
	});

	it('preloads a relative link against the same directory as navigation', async () => {
		const { a, router } = await mount('/items/1');
		await act(() => router.preloadRoute('./2'));
		expect(a.log).toEqual(['item:1', 'item:2']);
		await act(() => router.navigate('./2'));
		await settle();
		expect($('.item h1')?.textContent).toBe('Item 2');
		expect(a.log).toEqual(['item:1', 'item:2']);
	});

	it('submits a relative action to a sibling route', async () => {
		const { a, router } = await mount('/items/1');
		a.titles.set('1', 'The summit');
		const data = new FormData();
		data.set('title', 'The actual summit');
		await act(async () => {
			await router.submit(data, { to: './2', revalidate: false });
		});
		expect(a.titles.get('1')).toBe('The summit');
		expect(a.titles.get('2')).toBe('The actual summit');
	});

	it('preloads a route so the navigation adopts its loads', async () => {
		const { a } = await mount('/');
		await act(() => router!.preloadRoute('/items/1'));
		await settle();
		expect(a.log).toEqual(['item:1']);
		await act(() => ($('#to-item') as HTMLElement).click());
		await settle();
		expect($('.item h1')?.textContent).toBe('Item 1');
		expect(a.log).toEqual(['item:1']);
	});

	it('starts each set of loaders inside batchLoaders, and deferred values right after it', async () => {
		const a = api();
		const batches: { loads: string[]; deferredStarted: boolean }[] = [];
		router = createRouter({
			history: createMemoryHistory('/'),
			scopeKey: 'router-batch',
			boundary: RouteBoundary,
			routes: routes(a),
			batchLoaders(start) {
				const from = a.log.length;
				const deferred = a.comments;
				start();
				batches.push({ loads: a.log.slice(from), deferredStarted: a.comments !== deferred });
			},
		});
		// A navigation, a preload and a revalidation each start their loaders in
		// one batch; the item's deferred comments start after it, in the same tick.
		const navigated = router.navigate('/items/1');
		expect(batches.at(-1)).toEqual({ loads: ['item:1'], deferredStarted: false });
		expect(a.comments).not.toBeNull();
		await act(() => navigated);
		await settle();
		const preloaded = router.preloadRoute('/list?page=2');
		expect(batches.at(-1)).toEqual({ loads: ['list:2'], deferredStarted: false });
		await act(() => preloaded);
		const comments = a.comments;
		const revalidated = router.invalidate();
		expect(batches.at(-1)).toEqual({ loads: ['item:1'], deferredStarted: false });
		expect(a.comments).not.toBe(comments);
		await act(() => revalidated);
	});

	it('preloads on intent after the link’s delay', async () => {
		const { a } = await mount('/');
		const link = $('#to-item') as HTMLElement;
		await act(() => link.dispatchEvent(new PointerEvent('pointerenter')));
		expect(a.log).toEqual([]);
		await act(() => clock.advance(10));
		expect(a.log).toEqual(['item:1']);
	});

	it('streams deferred data into its own boundary', async () => {
		const { a } = await mount('/items/1');
		expect($('.item h1')?.textContent).toBe('Item 1');
		expect($('.comments-pending')).not.toBeNull();
		await act(async () => {
			a.comments!.resolve(['first', 'second']);
			await clock.advance(0);
		});
		expect($('.comments')?.textContent).toBe('first|second');
	});

	it('navigates shallowly without matching or loading', async () => {
		const { a } = await mount('/items/1');
		const item = $('.item');
		await act(() => router!.navigate('/items/1?modal=1', { shallow: true, state: 'open' }));
		expect($('.item')).toBe(item);
		expect($('.item')?.getAttribute('data-state')).toBe('open');
		expect(router!.location$.get().searchStr).toBe('?modal=1');
		expect(a.log).toEqual(['item:1']);
	});

	it.each([
		['push', 'onNavigate', '/bounce'],
		['replace', 'onNavigate', '/bounce'],
		['push', 'an async beforeLoad', '/gated'],
		['replace', 'an async beforeLoad', '/gated'],
		['push', 'its loader', '/slow'],
		['replace', 'its loader', '/slow'],
	] as const)('a shallow %s supersedes a navigation waiting on %s', async (mode, _, to) => {
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		const { a, history } = await mount('/items/1', {
			routes: [
				route('gated', { component: views.Home, beforeLoad: () => held }),
				route('slow', {
					component: views.List,
					loader: async () => {
						await held;
						return { page: 9, rows: [] };
					},
				}),
				// A superseded navigation must not follow its loader's redirect either.
				route('bounce', {
					component: views.Home,
					loader: async (): Promise<unknown> => {
						await held;
						throw redirect('/list');
					},
				}),
			],
		});
		const item = $('.item');
		router!.onNavigate((e) => (e.to.pathname === '/bounce' ? held : undefined));
		const slow = router!.navigate(to);
		await settle();
		expect($('.root')?.getAttribute('data-nav')).toBe('loading');

		await act(() =>
			router!.navigate('/items/1?modal=1', { shallow: true, replace: mode === 'replace' }),
		);
		expect($('.root')?.getAttribute('data-nav')).toBe('idle');
		await act(async () => {
			release();
			await slow;
		});
		await settle();
		expect(history.current().href).toBe('/items/1?modal=1');
		expect(router!.location$.get().href).toBe('/items/1?modal=1');
		expect($('.item')).toBe(item);
		expect($('.root')?.getAttribute('data-nav')).toBe('idle');

		// The page's loaders stay the active ones, past the superseded one's gcTime.
		await act(() => clock.advance(300_001));
		a.log.length = 0;
		await act(() => router!.refreshAll());
		expect(a.log).toEqual(['item:1']);
	});

	it('runs navigation lifecycle hooks and blockers', async () => {
		await mount('/');
		const seen: string[] = [];
		router!.beforeNavigate((e) => seen.push('before:' + e.to.pathname));
		let release: (() => void) | undefined;
		const stopOn = router!.onNavigate(
			(e) =>
				new Promise<void>((resolve) => {
					seen.push('on:' + e.to.pathname);
					release = resolve;
				}),
		);
		router!.afterNavigate((e) => seen.push('after:' + e.to.pathname));
		void router!.navigate('/list');
		await settle();
		expect(seen).toEqual(['before:/list', 'on:/list']);
		expect($('.home')).not.toBeNull();
		await act(async () => {
			release!();
			await clock.advance(0);
		});
		stopOn();
		expect($('.list')).not.toBeNull();
		expect(seen).toEqual(['before:/list', 'on:/list', 'after:/list']);
		expect($('.root')?.getAttribute('data-nav')).toBe('idle');

		const unblock = router!.block(() => true);
		await act(() => router!.navigate('/'));
		expect(router!.location$.get().pathname).toBe('/list');
		unblock();
		await act(() => router!.navigate('/'));
		await settle();
		expect(router!.location$.get().pathname).toBe('/');
	});

	it('undoes a blocked browser Back to the initial entry, which keeps its URL and state', async () => {
		// A fresh page load: an entry the router never wrote, carrying the app's own state.
		window.history.replaceState('app state', '', '/');
		const length = window.history.length;
		await mount('/', { history: createBrowserHistory() });
		expect(window.history.length).toBe(length);
		expect(window.location.pathname).toBe('/');
		expect(router!.location$.get().state).toBe('app state');
		await act(() => router!.navigate('/list'));
		await settle();

		const unblock = router!.block(() => true);
		window.history.back();
		await settle();
		expect(window.location.pathname).toBe('/list');
		expect(router!.location$.get().pathname).toBe('/list');
		expect($('.list')).not.toBeNull();

		unblock();
		window.history.back();
		await settle();
		expect(window.location.pathname).toBe('/');
		expect(router!.location$.get().state).toBe('app state');
		expect($('.home')).not.toBeNull();
		window.history.forward();
		await settle();
		expect(window.location.pathname).toBe('/list');
		expect($('.list')).not.toBeNull();
	});

	it('undoes a blocked browser Back after a push the browser refused', async () => {
		window.history.replaceState(null, '', '/');
		await mount('/', { history: createBrowserHistory() });
		// This path resolves to `//double`, which pushState reads as a URL on another host.
		await expect(router!.navigate('/.//double')).rejects.toThrow();
		expect(window.location.pathname).toBe('/');
		await act(() => router!.navigate('/list'));
		await settle();

		const unblock = router!.block(() => true);
		window.history.back();
		await settle();
		expect(window.location.pathname).toBe('/list');
		expect($('.list')).not.toBeNull();

		unblock();
		window.history.back();
		await settle();
		expect(window.location.pathname).toBe('/');
		expect($('.home')).not.toBeNull();
	});

	it('creates a browser history on a page whose path starts with //', () => {
		// The path alone would read as a URL on another host.
		window.history.replaceState('app state', '', window.location.origin + '//double');
		const history = createBrowserHistory();
		expect(window.location.pathname).toBe('//double');
		expect(history.current()).toMatchObject({ href: '//double', state: 'app state' });
		window.history.replaceState(null, '', '/');
	});

	it('submits a Form to the route action and revalidates the active loaders', async () => {
		const { a } = await mount('/items/1');
		expect(a.log).toEqual(['item:1']);
		await act(() => ($('#rename-submit') as HTMLElement).click());
		await settle();
		expect(a.actions).toHaveLength(1);
		expect(a.actions[0].get('title')).toBe('renamed');
		expect($('.saved')?.textContent).toBe('renamed');
		expect($('.item h1')?.textContent).toBe('renamed');
		expect(a.log).toEqual(['item:1', 'item:1']);
		expect(document.title).toBe('renamed');
	});

	it('submits a fetcher without navigating or revalidating', async () => {
		const { a } = await mount('/items/1');
		await act(() => ($('#like-submit') as HTMLElement).click());
		await settle();
		expect($('.like')?.getAttribute('data-likes')).toBe('1');
		expect($('.like')?.getAttribute('data-state')).toBe('idle');
		expect(a.log).toEqual(['item:1']);
		expect($('.saved')).toBeNull();
	});

	it('invalidates by tag', async () => {
		const { a } = await mount('/items/1');
		await act(() => router!.invalidate({ tags: ['other'] }));
		expect(a.log).toEqual(['item:1']);
		await act(() => router!.invalidate({ tags: ['items'] }));
		await settle();
		expect(a.log).toEqual(['item:1', 'item:1']);
	});

	it('merges the head of the matches, deepest title first', async () => {
		await mount('/items/1');
		const head = router!.head();
		expect(head.title).toBe('Item 1');
		expect(head.meta).toEqual([{ name: 'description', content: 'item' }]);
		expect(renderHead(head)).toBe('<title>Item 1</title><meta name="description" content="item">');
	});

	it('waits for parent data only where a loader asks for it', async () => {
		const order: string[] = [];
		const parent: Route<'parent', { n: number }> = route('parent', {
			loader: async () => {
				order.push('parent');
				return { n: 1 };
			},
			children: [
				route('child', {
					loader: async ({ parentData }) => {
						order.push('child');
						const p = await parentData(parent);
						return { n: p.n + 1 };
					},
				}),
			],
		});
		await mount('/parent/child', { routes: [parent] });
		// Both loaders started in the same tick; the child then waited for its parent.
		expect(order).toEqual(['parent', 'child']);
		const [, , child] = router!.matchesOf(router!.matchKeys$.get());
		const snapshot = router!.loader$(child!)!.snapshot();
		expect(snapshot.status === 'ready' && snapshot.value).toEqual({ n: 2 });
	});

	/** A `/slow?page=N` route whose loads settle when the test says, under `layout`. */
	async function slowList(layout: typeof views.Root) {
		const release = new Map<number, (rows: string[]) => void>();
		const log: string[] = [];
		const slow = route('slow', {
			component: views.List,
			search: listSearch,
			staleTime: 60_000,
			loader: ({ search }) => {
				log.push('slow:' + search.page);
				return new Promise<{ page: number; rows: string[] }>((resolve) => {
					release.set(search.page, (rows) => resolve({ page: search.page, rows }));
				});
			},
		});
		router = createRouter({
			history: createMemoryHistory('/slow?page=2'),
			scopeKey: 'router-slow',
			routes: [route('/', { component: layout, children: [slow] })],
		});
		container = document.createElement('div');
		document.body.append(container);
		root = createRoot(container);
		await act(() => root!.render(RouterProvider, { router: router! }));
		const settleLoad = (page: number, rows: string[]) =>
			act(async () => {
				release.get(page)!(rows);
				await clock.advance(0);
			});
		await settleLoad(2, ['two']);
		expect($('.list')?.textContent).toBe('two');
		return { log, settleLoad };
	}

	it('holds the screen while a changed search dep loads, and reuses its entry on return', async () => {
		// The root layout reads useNavigation() above the outlet's boundary (#3221).
		const { log, settleLoad } = await slowList(views.Root);
		await act(() => void router!.navigate('/slow?page=3'));
		// The page-2 screen stays committed while page 3 loads, under the loading state.
		expect($('.root')?.getAttribute('data-nav')).toBe('loading');
		expect($('.list')?.textContent).toBe('two');
		expect(($('.list') as HTMLElement).style.display).toBe('');
		expect($('.root-pending')).toBeNull();
		await settleLoad(3, ['three']);
		expect($('.list')?.textContent).toBe('three');
		expect($('.root')?.getAttribute('data-nav')).toBe('idle');
		await act(() => router!.navigate('/slow?page=2'));
		await settle();
		expect($('.list')?.textContent).toBe('two');
		expect(log).toEqual(['slow:2', 'slow:3']);
	});

	it('follows a loader redirect without showing the catch arm, and ignores a superseded one', async () => {
		let reject: ((error: unknown) => void) | undefined;
		await mount('/', {
			routes: [
				route('moved', {
					component: views.Home,
					catch: views.RouteCatch,
					loader: () =>
						new Promise((_, r) => {
							reject = r;
						}),
				}),
			],
		});
		void router!.navigate('/moved');
		await settle();
		// The catch arm must never appear, not even for the moment before the redirect commits.
		let caught = false;
		const watch = new MutationObserver(() => {
			if ($('.route-catch')) caught = true;
		});
		watch.observe(container!, { childList: true, subtree: true });
		await act(async () => {
			reject!(redirect('/list'));
			await clock.advance(0);
		});
		await settle();
		watch.disconnect();
		expect(caught).toBe(false);
		expect(router!.location$.get().pathname).toBe('/list');

		// A load the user navigated away from must not redirect them later.
		await act(() => router!.navigate('/moved?again=1'));
		await act(() => router!.navigate('/items/1'));
		await settle();
		await act(async () => {
			reject!(redirect('/list'));
			await clock.advance(0);
		});
		await settle();
		expect(router!.location$.get().pathname).toBe('/items/1');
	});

	it('never shows the catch arm for a loader redirect on entry', async () => {
		let caught = false;
		const watch = new MutationObserver(() => {
			if (document.querySelector('.route-catch')) caught = true;
		});
		watch.observe(document.body, { childList: true, subtree: true });
		await mount('/moved', {
			routes: [
				route('moved', {
					component: views.Home,
					catch: views.RouteCatch,
					loader: async (): Promise<unknown> => {
						throw redirect('/list');
					},
				}),
			],
		});
		await settle();
		watch.disconnect();
		expect(caught).toBe(false);
		expect(router!.location$.get().pathname).toBe('/list');
		expect($('.list')).not.toBeNull();
	});

	it('follows a cached or preloaded loader redirect again instead of hanging', async () => {
		let loads = 0;
		await mount('/', {
			routes: [
				route('moved', {
					component: views.Home,
					staleTime: 60_000,
					loader: async (): Promise<unknown> => {
						loads++;
						throw redirect('/list');
					},
				}),
			],
		});
		await act(() => router!.navigate('/moved'));
		await settle();
		expect(router!.location$.get().pathname).toBe('/list');
		// Within staleTime, the redirected entry is still cached.
		await act(() => router!.navigate('/moved'));
		await settle();
		expect(router!.location$.get().pathname).toBe('/list');
		await act(() => router!.navigate('/'));
		await act(() => router!.preloadRoute('/moved'));
		await act(() => router!.navigate('/moved'));
		await settle();
		expect(router!.location$.get().pathname).toBe('/list');
		expect(loads).toBe(4);
	});

	it('reloads deferred data with a redirected entry, and keeps no waiters behind', async () => {
		let redirecting = true;
		let deferLoads = 0;
		await mount('/', {
			routes: [
				route('flip', {
					component: views.Home,
					staleTime: 60_000,
					loader: async (): Promise<unknown> => {
						if (redirecting) throw redirect('/list');
						return {};
					},
					defer: {
						extra: async () => {
							deferLoads++;
							return deferLoads;
						},
					},
				}),
			],
		});
		await act(() => router!.navigate('/flip'));
		await settle();
		expect(router!.location$.get().pathname).toBe('/list');
		expect(deferLoads).toBe(1);

		// Each preload of the redirecting route waits once and lets go of its subscription.
		for (let i = 0; i < 3; i++) await act(() => router!.preloadRoute('/flip'));
		const flip = router!.inspect().find((x) => x.key.startsWith('route:/flip'))!;
		const loader = flip.inspection.nodes.find((n) => n.key === 'loader')!;
		expect(loader.subscribers).toBe(0);

		redirecting = false;
		await act(() => router!.navigate('/flip'));
		await settle();
		expect(router!.location$.get().pathname).toBe('/flip');
		expect($('.home')).not.toBeNull();
		expect(deferLoads).toBeGreaterThan(1);
	});

	it('keeps suspending on entry through a beforeLoad redirect until its target commits', async () => {
		let release!: (rows: string[]) => void;
		router = createRouter({
			history: createMemoryHistory('/start'),
			scopeKey: 'router-entry-redirect',
			routes: [
				route('/', {
					component: views.Root,
					children: [
						route('start', {
							beforeLoad: () => {
								throw redirect('/slow');
							},
						}),
						route('slow', {
							component: views.List,
							loader: () =>
								new Promise<{ page: number; rows: string[] }>((resolve) => {
									release = (rows) => resolve({ page: 1, rows });
								}),
						}),
					],
				}),
			],
		});
		container = document.createElement('div');
		document.body.append(container);
		// Some pending UI is on screen at every moment: the host's, then the root layout's.
		let blank = false;
		const watch = new MutationObserver(() => {
			if (!$('.app-pending') && !$('.root-pending') && !$('.list')) blank = true;
		});
		watch.observe(container, { childList: true, subtree: true });
		root = createRoot(container);
		await act(() => root!.render(views.Hosted, { router: router! }));
		await settle();
		expect($('.app-pending, .root-pending')).not.toBeNull();
		await act(async () => {
			release(['ready']);
			await clock.advance(0);
		});
		await settle();
		watch.disconnect();
		expect($('.list')?.textContent).toBe('ready');
		expect(blank).toBe(false);
	});

	it('renders not-found for a malformed percent escape instead of throwing', async () => {
		await mount('/');
		expect(router!.match('/items/%E0%A4%A')).toEqual([]);
		await act(() => router!.navigate('/items/%E0%A4%A'));
		await settle();
		expect($('.app-not-found')?.textContent).toBe('404');
	});

	it('suspends on entry while an async beforeLoad runs, instead of painting nothing', async () => {
		let allow!: () => void;
		const history = createMemoryHistory('/gate');
		router = createRouter({
			history,
			scopeKey: 'router-entry',
			boundary: RouteBoundary,
			routes: [
				route('gate', {
					component: views.Home,
					beforeLoad: () =>
						new Promise<void>((resolve) => {
							allow = resolve;
						}),
				}),
			],
		});
		container = document.createElement('div');
		document.body.append(container);
		root = createRoot(container);
		await act(() => root!.render(views.Hosted, { router: router! }));
		expect($('.app-pending')?.textContent).toBe('starting');
		await act(async () => {
			allow();
			await clock.advance(0);
		});
		await settle();
		expect($('.home')?.textContent).toBe('Home');
	});

	it('saves and restores route snapshots across back navigation', async () => {
		let draft = 'hello';
		const { history } = await mount('/', {
			routes: [
				route('draft', {
					component: views.Home,
					snapshot: { capture: () => draft, restore: (v) => (draft = v as string) },
				}),
			],
		});
		await act(() => router!.navigate('/draft'));
		await settle();
		await act(() => router!.navigate('/list'));
		await settle();
		draft = '';
		await act(() => history.back());
		await settle();
		expect(router!.location$.get().pathname).toBe('/draft');
		expect(draft).toBe('hello');
	});

	it('wraps children in a pathless layout that claims no path', async () => {
		const auth = route('_auth', {
			component: views.AuthLayout,
			children: [route('login', { component: views.Login })],
		});
		await mount('/', { routes: [auth] });
		// The root's index keeps `/`; the layout did not take its parent's path.
		expect($('.home')).not.toBeNull();
		await act(() => router!.navigate('/login'));
		await settle();
		expect($('.auth .login')).not.toBeNull();
		expect(router!.matchesOf(router!.matchKeys$.get()).map((m) => m.id)).toEqual([
			'__root__',
			'/_auth',
			'/login',
		]);
		await act(() => router!.navigate('/_auth'));
		await settle();
		expect($('.app-not-found')).not.toBeNull();
	});

	it('keeps the grouping segments of a pathless path in its id, and none in the URL', async () => {
		const layout = (path: string, child: string) =>
			route(path, {
				component: views.AuthLayout,
				children: [route(child, { component: views.Login })],
			});
		await mount('/', { routes: [layout('_shell', 'login'), layout('/_admin/_shell', 'settings')] });
		await act(() => router!.navigate('/settings'));
		await settle();
		expect($('.auth .login')).not.toBeNull();
		expect(router!.matchesOf(router!.matchKeys$.get()).map((m) => m.id)).toEqual([
			'__root__',
			'/_admin/_shell',
			'/settings',
		]);
		await act(() => router!.navigate('/login'));
		await settle();
		expect(router!.matchesOf(router!.matchKeys$.get()).map((m) => m.id)).toEqual([
			'__root__',
			'/_shell',
			'/login',
		]);
		await act(() => router!.navigate('/_admin/_shell'));
		await settle();
		expect($('.app-not-found')).not.toBeNull();
	});

	describe('file routes', () => {
		const lazyFile = (log: string[], gate?: Promise<void>) => async () => {
			log.push('import');
			await gate;
			return { default: views.LazyPage };
		};

		it('holds a navigation until the component arrives, even with no data to wait for', async () => {
			let open!: () => void;
			const gate = new Promise<void>((resolve) => (open = resolve));
			const log: string[] = [];
			const page = fileRoute(route('/lazy'), {
				lazy,
				path: 'lazy',
				fullPath: '/lazy',
				component: lazyFile(log, gate),
			});
			await mount('/', { routes: [page] });
			expect(log).toEqual([]);
			const home = $('.home');
			await act(() => router!.navigate('/lazy'));
			await settle();
			expect(log).toEqual(['import']);
			expect($('.home')).toBe(home);
			expect($('.root-pending')).toBeNull();
			expect(router!.navigation$.get().state).toBe('loading');
			open();
			await settle();
			expect($('.lazy-page')).not.toBeNull();
			expect(router!.navigation$.get().state).toBe('idle');
		});

		it('preloads the import, then renders without suspending', async () => {
			const log: string[] = [];
			const page = fileRoute(route('/lazy'), {
				lazy,
				path: 'lazy',
				fullPath: '/lazy',
				component: lazyFile(log),
			});
			await mount('/', { routes: [page] });
			await act(() => router!.preloadRoute('/lazy'));
			expect(log).toEqual(['import']);
			await act(() => router!.navigate('/lazy'));
			expect($('.lazy-page')).not.toBeNull();
			expect(log).toEqual(['import']);
		});

		it('forgets a failed import: a preload reports it, a hover drops it, and the click imports again', async () => {
			const log: string[] = [];
			const page = fileRoute(route('/lazy'), {
				lazy,
				path: 'lazy',
				fullPath: '/lazy',
				component: async () => {
					log.push('import');
					if (log.length < 3) throw new Error('offline');
					return { default: views.LazyPage };
				},
			});
			await mount('/', { routes: [page] });
			await expect(router!.preloadRoute('/lazy')).rejects.toThrow('offline');
			await act(() => $('#to-lazy')!.dispatchEvent(new PointerEvent('pointerenter')));
			await act(() => clock.advance(10));
			await settle();
			expect(log).toEqual(['import', 'import']);
			await act(() => router!.navigate('/lazy'));
			await settle();
			expect(log).toEqual(['import', 'import', 'import']);
			expect($('.lazy-page')).not.toBeNull();
		});

		it('reports a failed import through the route that renders it, without importing again', async () => {
			const log: string[] = [];
			const page = fileRoute(route('/lazy', { catch: views.RouteCatch }), {
				lazy,
				path: 'lazy',
				fullPath: '/lazy',
				component: async () => {
					log.push('import');
					if (log.length === 1) throw new Error('offline');
					return { default: views.LazyPage };
				},
			});
			await mount('/', { routes: [page] });
			await act(() => router!.navigate('/lazy'));
			await settle();
			expect($('.route-catch')?.textContent).toBe('offline');
			expect(log).toEqual(['import']);
		});

		it('checks the route against its sidecar', () => {
			expect(() => fileRoute(route('/a'), { lazy, path: 'b', fullPath: '/b' })).toThrow(
				"declares route('/a'); declare route('/b')",
			);
			expect(() =>
				fileRoute(route('/a', { component: views.Home }), {
					lazy,
					path: 'a',
					fullPath: '/a',
					component: lazyFile([]),
				}),
			).toThrow('has a component in its sidecar and a component file');
		});
	});
});

describe('octane/router server', () => {
	let clock: TestClock;
	beforeEach(() => {
		clock = installTestClock({ globals: true });
	});
	afterEach(() => {
		clock.uninstall();
		resetStreamRuntimeGlobals();
		vi.unstubAllGlobals();
	});

	const serverComponents = loadServerFixture<Record<string, any>>(
		'packages/octane/src/router/components.tsrx',
	);
	const serverRouter = { ...RouterModule, ...serverComponents };
	const serverBoundary = loadServerFixture<Record<string, any>>(
		'packages/octane/src/router/boundary.tsrx',
		{ runtimeModules: { './components.tsrx': serverComponents } },
	);
	const serverViews = loadServerFixture<typeof views>(
		'packages/octane/tests/_fixtures/signals-router-features.tsrx',
		{ runtimeModules: { 'octane/router': serverRouter } },
	);

	function serverRoutes(a: Api) {
		// The same route tree with server-compiled components.
		const swap = (rs: readonly RouterModule.Route<string, any, any, any>[]): any[] =>
			rs.map((r) =>
				route(r.path, {
					...r.options,
					component: swapView(r.options.component),
					catch: swapView(r.options.catch),
					notFound: swapView(r.options.notFound),
					...(r.options.children ? { children: swap(r.options.children) } : {}),
				}),
			);
		return swap(routes(a));
	}
	function swapView(view: unknown): any {
		if (!view) return view;
		const name = Object.keys(views).find((k) => (views as any)[k] === view);
		return name ? (serverViews as any)[name] : view;
	}

	async function serverRequest(url: string, a = api(), shared: { singleFlight?: boolean } = {}) {
		const router = createRouter({
			...shared,
			history: createMemoryHistory(url),
			scopeKey: 'router-server',
			boundary: serverBoundary['RouteBoundary'],
			isServer: true,
			context: { user: null },
			notFound: serverViews.AppNotFound,
			routes: serverRoutes(a),
		});
		return { router, a };
	}

	it('loads, reports status and redirects, and renders the matched tree', async () => {
		const { router: missing } = await serverRequest('/nowhere');
		expect((await missing.load()).status).toBe(404);
		missing.dispose();

		const { router: secret } = await serverRequest('/secret');
		expect((await secret.load()).redirect).toEqual({ to: '/list', status: 307 });
		secret.dispose();

		const { router, a } = await serverRequest('/items/7');
		const pending = router.load();
		await act(() => clock.advance(0));
		const result = await pending;
		expect(result.status).toBe(200);
		expect(result.head.title).toBe('Item 7');
		expect(a.log).toEqual(['item:7']);
		const { html } = renderToString(serverRouter.RouterProvider, { router });
		expect(html).toContain('Item 7');
		router.dispose();
	});

	it('lets the next request import a route file that failed for an earlier one', async () => {
		let imports = 0;
		const page = fileRoute(route('/lazy'), {
			lazy: serverLazy,
			path: 'lazy',
			fullPath: '/lazy',
			component: async () => {
				if (++imports === 1) throw new Error('offline');
				return { default: serverViews.LazyPage };
			},
		});
		// Both requests share the module-level route tree.
		const tree = [route('/', { children: [page] })];
		const request = () =>
			createRouter({
				history: createMemoryHistory('/lazy'),
				scopeKey: 'router-server-retry',
				isServer: true,
				routes: tree,
			});
		const first = request();
		await expect(first.load()).rejects.toThrow('offline');
		first.dispose();
		const second = request();
		await second.load();
		expect(renderToString(serverRouter.RouterProvider, { router: second }).html).toContain(
			'lazy page',
		);
		second.dispose();
		expect(imports).toBe(2);
	});

	it('imports file routes in load(), so the render does not suspend on them', async () => {
		let open!: () => void;
		const gate = new Promise<void>((resolve) => (open = resolve));
		const page = fileRoute(route('/lazy'), {
			lazy: serverLazy,
			path: 'lazy',
			fullPath: '/lazy',
			component: async () => {
				await gate;
				return { default: serverViews.LazyPage };
			},
		});
		const router = createRouter({
			history: createMemoryHistory('/lazy'),
			scopeKey: 'router-server-files',
			isServer: true,
			routes: [route('/', { children: [page] })],
		});
		let loaded = false;
		const loading = router.load().then(() => (loaded = true));
		await act(() => clock.advance(0));
		expect(loaded).toBe(false);
		open();
		await loading;
		const { html } = renderToString(serverRouter.RouterProvider, { router });
		expect(html).toContain('lazy page');
		const script = routerScript(router);
		router.dispose();

		// The browser's import is still on its way when hydration starts: the
		// server's nodes stay, and are adopted once it arrives.
		const container = document.createElement('div');
		container.innerHTML = html + script;
		document.body.append(container);
		const serverNode = container.querySelector('.lazy-page');
		let arrive!: () => void;
		const arrived = new Promise<void>((resolve) => (arrive = resolve));
		const client = createRouter({
			history: createMemoryHistory('/lazy'),
			scopeKey: 'router-server-files',
			hydrate: true,
			routes: [
				route('/', {
					children: [
						fileRoute(route('/lazy'), {
							lazy,
							path: 'lazy',
							fullPath: '/lazy',
							component: async () => {
								await arrived;
								return { default: views.LazyPage };
							},
						}),
					],
				}),
			],
		});
		let root: Root | undefined;
		await act(() => {
			root = hydrateRoot(container, RouterProvider, { router: client });
		});
		expect(container.querySelector('.lazy-page')).toBe(serverNode);
		arrive();
		await act(() => clock.advance(0));
		expect(container.querySelector('.lazy-page')).toBe(serverNode);
		root!.unmount();
		client.dispose();
		container.remove();
	});

	it('hydrates from the router script without running a loader', async () => {
		const { router: server } = await serverRequest('/items/7');
		const pending = server.load();
		await act(() => clock.advance(0));
		await pending;
		const { html } = renderToString(serverRouter.RouterProvider, { router: server });
		const script = routerScript(server);
		expect(script).toMatch(/^<script type="application\/json" data-octane-router>/);
		server.dispose();

		const container = document.createElement('div');
		container.innerHTML = html + script;
		document.body.append(container);
		const a = api();
		const client = createRouter({
			history: createMemoryHistory('/items/7'),
			scopeKey: 'router-server',
			boundary: RouteBoundary,
			hydrate: true,
			context: { user: null },
			routes: routes(a),
		});
		const article = container.querySelector('.item');
		let root: Root | undefined;
		await act(() => {
			root = hydrateRoot(container, RouterProvider, { router: client });
		});
		await act(() => clock.advance(0));
		expect(a.log).toEqual([]);
		expect(container.querySelector('.item')).toBe(article);
		expect(container.querySelector('.item h1')?.textContent).toBe('Item 7');
		root!.unmount();
		client.dispose();
		container.remove();
	});

	it('reports the status onError gives a loader error', async () => {
		const router = createRouter({
			history: createMemoryHistory('/private'),
			scopeKey: 'router-forbidden',
			isServer: true,
			onError: () => 403,
			routes: [
				route('private', {
					loader: async (): Promise<unknown> => {
						throw new Error('forbidden');
					},
				}),
			],
		});
		const pending = router.load();
		await act(() => clock.advance(0));
		expect((await pending).status).toBe(403);
		router.dispose();
	});

	it('answers a native POST with 303, and a fail() with a re-render status', async () => {
		const { router, a } = await serverRequest('/items/1');
		const body = new FormData();
		body.set('title', 'posted');
		const response = handleRouterRequest(
			router,
			new Request('http://app.test/items/1', { method: 'POST', body }),
		);
		await act(() => clock.advance(0));
		const res = (await response)!;
		expect(res.status).toBe(303);
		expect(res.headers.get('Location')).toBe('http://app.test/items/1');
		expect(a.titles.get('1')).toBe('posted');
		router.dispose();

		const failing = createRouter({
			history: createMemoryHistory('/form'),
			scopeKey: 'router-fail',
			isServer: true,
			routes: [route('form', { action: () => RouterModule.fail(422, { error: 'bad' }) })],
		});
		const none = await handleRouterRequest(
			failing,
			new Request('http://app.test/form', { method: 'POST', body: new FormData() }),
		);
		expect(none).toBeNull();
		expect((await failing.load()).status).toBe(422);
		expect(failing.dehydrate().actionData).toEqual({ '/form': { error: 'bad' } });
		failing.dispose();
	});

	it('answers a single-flight submission with the action data and the refreshed loaders', async () => {
		const server = { a: api() };
		vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
			// The server shares the browser's options, as one routes module does for
			// both; its router runs the action rather than posting it again.
			const { router } = await serverRequest(url, server.a, { singleFlight: true });
			const response = await handleRouterRequest(
				router,
				new Request('http://app.test' + url, init),
				{ buildId: 'b1' },
			);
			router.dispose();
			return response;
		});
		const a = api();
		const client = createRouter({
			history: createMemoryHistory('/items/1'),
			scopeKey: 'router-flight',
			boundary: RouteBoundary,
			singleFlight: true,
			buildId: 'b1',
			context: { user: null },
			routes: routes(a),
		});
		const container = document.createElement('div');
		document.body.append(container);
		const root = createRoot(container);
		await act(() => root.render(RouterProvider, { router: client }));
		await act(() => clock.advance(0));
		expect(a.log).toEqual(['item:1']);
		const fd = new FormData();
		fd.set('title', 'flown');
		const submitted = client.submit(fd);
		for (let i = 0; i < 5; i++) await act(() => clock.advance(0));
		expect(await submitted).toEqual({ saved: 'flown' });
		// The server ran the action and the loader; the client adopted, not reloaded.
		expect(server.a.log).toEqual(['item:1']);
		expect(a.log).toEqual(['item:1']);
		expect(container.querySelector('.item h1')?.textContent).toBe('flown');
		root.unmount();
		client.dispose();
		container.remove();
	});
});
