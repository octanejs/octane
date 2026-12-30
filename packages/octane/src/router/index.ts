/**
 * octane/router: a data router whose route data is signal state (RFC #3001).
 *
 * - Location and the committed matches are signals. A navigation writes them
 *   inside `startTransition`, so the current screen stays committed until the
 *   next matches' data is ready.
 * - Each match owns an explicit scope, `route:<id>:<params>[:<deps>]`, with one
 *   loader resource and one resource per deferred value. Navigation creates
 *   every match's scope before rendering, which starts all loaders in the same
 *   tick (G1: no waterfalls). `parentData` is the one explicit exception.
 * - A match entry outlives its screen: served without a reload for
 *   `staleTime`, then revalidated in the background, and disposed `gcTime`
 *   after it was last shown. A preload holds it for `preloadStaleTime`.
 * - On the server, `load()` runs the same matching and loaders; `dehydrate()`
 *   serializes the match scopes, and a browser router created with `hydrate`
 *   seeds the same scopes from them, so hydration starts no loader (G2).
 * - Actions run on submission, then revalidate the active loaders, either
 *   locally or from one single-flight response (section 6.2).
 *
 * This module is the engine, in plain TypeScript. The components and hooks are
 * in components.tsrx, which ships as source: the application's toolchain
 * compiles it like its own components, for the browser and for the server.
 */
import { startTransition } from '../index.js';
import type { ComponentBody } from '../index.js';
import { createResource, createScope, query } from '../signals/index.js';
import type {
	Query,
	Resource,
	Scope,
	ScopeSeed,
	SignalHandle,
	WritableSignal,
} from '../signals/index.js';
import { createTrie } from './trie.js';
import {
	parseSearch,
	replaceEqualDeep,
	stringifySearch,
	validateSearch,
	type SearchRecord,
	type SearchValidator,
} from './search.js';
import { createBrowserHistory, type RouterHistory } from './history.js';

export { createBrowserHistory, createMemoryHistory } from './history.js';
export type { HistoryEntry, RouterHistory } from './history.js';
export { SearchParamError, parseSearch, stringifySearch } from './search.js';
export type { SearchRecord, SearchValidator, StandardSchemaV1 } from './search.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * Augment with `interface Register { router: typeof router }` to type
 * `useRouter()`, and with `paths: '/' | '/thread/$id'` to check the hrefs of
 * `Link` and `navigate`. A generated `routeTree.gen.ts` registers `paths`.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface Register {}
export type RegisteredRouter = Register extends { router: infer R } ? R : Router;

type HrefSegment<S extends string> = S extends `$${string}` ? string : S;
type HrefRest<R extends string> = R extends `{-$${string}}/${infer T}`
	? HrefRest<T> | `/${string}${HrefRest<T>}`
	: R extends `{-$${string}}`
		? '' | `/${string}`
		: R extends `${infer S}/${infer T}`
			? `/${HrefSegment<S>}${HrefRest<T>}`
			: `/${HrefSegment<R>}`;
/** The hrefs a route path matches: `'/thread/$id'` gives `` `/thread/${string}` ``. */
export type HrefOf<P extends string> = P extends `/${infer R}` ? HrefRest<R> : never;
/**
 * What `Link` and `navigate` accept: any string, or once `Register` has
 * `paths`, a registered path (with a search or hash) or a relative href.
 */
export type Href = Register extends { paths: infer P extends string }
	? HrefOf<P> | `${HrefOf<P>}${'?' | '#'}${string}` | `${'.' | '?' | '#'}${string}`
	: string;

type Segments<P extends string> = P extends `${infer A}/${infer B}` ? A | Segments<B> : P;
type Required_<S> = S extends '$'
	? '_splat'
	: S extends `{-$${string}`
		? never
		: S extends `$${infer N}`
			? N
			: never;
type Optional_<S> = S extends `{-$${infer N}}` ? N : never;
/** The params a path declares: `'/thread/$id'` gives `{ id: string }`. */
export type ParamsOf<P extends string> = { [K in Required_<Segments<P>>]: string } & {
	[K in Optional_<Segments<P>>]?: string;
};

export type NavigationCause = 'enter' | 'navigate' | 'pop' | 'preload' | 'revalidate';

export interface BeforeLoadContext<TPath extends string = string, TSearch = SearchRecord> {
	readonly params: Readonly<ParamsOf<TPath>> & Readonly<Record<string, string>>;
	readonly search: TSearch;
	/** The router's context merged with every parent's `beforeLoad` result. */
	readonly context: Readonly<Record<string, unknown>>;
	readonly location: RouterLocation;
	readonly cause: NavigationCause;
}

export interface LoaderContext<
	TPath extends string = string,
	TSearch = SearchRecord,
> extends BeforeLoadContext<TPath, TSearch> {
	/** The `loaderDeps` result, or the search values this loader read before. */
	readonly deps: Readonly<Record<string, unknown>>;
	readonly signal: AbortSignal;
	/** Waits for an ancestor route's loader data. Costs one wave (G1's exception). */
	parentData<T>(route: Route<string, T, any, any>): Promise<T>;
}

export interface ActionContext<TPath extends string = string, TSearch = SearchRecord> {
	readonly params: Readonly<ParamsOf<TPath>> & Readonly<Record<string, string>>;
	readonly search: TSearch;
	readonly formData: FormData;
	readonly context: Readonly<Record<string, unknown>>;
	readonly signal: AbortSignal;
	/** The incoming request when the action runs on the server. */
	readonly request?: Request | undefined;
	/**
	 * Answers a route's revalidation from the action itself (SvelteKit's
	 * `query.set()`): its loader takes `data` instead of reloading, so the
	 * mutation costs one round trip.
	 */
	set<T>(route: Route<string, T, any, any>, data: T): void;
	/** Leaves a route's loader as it is after this action. */
	skip(route: Route<string, any, any, any>): void;
}

export interface HeadDescriptor {
	readonly title?: string | undefined;
	readonly meta?: readonly Readonly<Record<string, string>>[];
	readonly links?: readonly Readonly<Record<string, string>>[];
}

export interface ShouldReloadContext {
	readonly cause: 'action' | 'invalidate';
	readonly formAction?: string;
	readonly actionResult?: unknown;
}

export type DeferredLoad = (context: LoaderContext) => unknown;

export interface RouteOptions<
	TPath extends string = string,
	TData = unknown,
	TSearch = SearchRecord,
	TAction = unknown,
> {
	/** Validates search params: a Standard Schema or a function of the raw record. */
	search?: SearchValidator<TSearch>;
	/**
	 * What selects the loader. Without it, the router records which search keys
	 * the loader reads and keys the match by those values (inferred deps).
	 */
	loaderDeps?: (context: { readonly search: TSearch }) => Record<string, unknown>;
	/** Runs parent first, one after another, before any loader. Its result merges into `context`. */
	beforeLoad?: (
		context: BeforeLoadContext<TPath, TSearch>,
	) => void | Record<string, unknown> | Promise<void | Record<string, unknown>>;
	/** Starts when a navigation selects this route, before anything renders. */
	loader?: (context: LoaderContext<TPath, TSearch>) => TData | Promise<TData>;
	/**
	 * Non-critical data: one resource per key in the match's scope, started with
	 * the loader, read with `useDeferred$(key)` inside the component's own `@try`.
	 * `{ load, kind: 'stream' }` makes an async iterable a live stream.
	 */
	defer?: Readonly<
		Record<string, DeferredLoad | { load: DeferredLoad; kind: 'promise' | 'stream' }>
	>;
	/** Document head for this route, resolved from its loader data. Deepest title wins. */
	head?: (context: {
		readonly loaderData: TData;
		readonly params: Readonly<Record<string, string>>;
	}) => HeadDescriptor;
	/** Handles form submissions to this route. Usually a `module server` function. */
	action?: (context: ActionContext<TPath, TSearch>) => TAction | Promise<TAction>;
	/** Whether a revalidation reloads this route. Default: always. */
	shouldReload?: (context: ShouldReloadContext) => boolean;
	/** `router.invalidate({ tags })` reloads the routes carrying any of these tags. */
	tags?: readonly string[];
	/** Renders the route; a layout renders `<Outlet />` where its child goes. */
	component?: ComponentBody<{}>;
	/** Shown while this route's component suspends. Wraps it in its own boundary. */
	pending?: ComponentBody<{}>;
	/** Shown when this route's loader or component throws. */
	catch?: ComponentBody<{ error: unknown; reset: () => void }>;
	/** Shown when this route's `beforeLoad` or `loader` throws `notFound()`. */
	notFound?: ComponentBody<{ data?: unknown }>;
	/** Saves ephemeral state, such as a draft, with the history entry. */
	snapshot?: { capture(): unknown; restore(value: unknown): void };
	/** How long a loaded entry is served without revalidating. Default 0. */
	staleTime?: number;
	/** How long an entry no screen shows is kept before disposal. Default 300 000. */
	gcTime?: number;
	/** How long a preloaded entry counts as fresh. Default 30 000. */
	preloadStaleTime?: number;
	/** Child routes. Their paths are relative to this route's path. */
	children?: readonly Route<string, any, any, any>[] | undefined;
}

export interface Route<
	TPath extends string = string,
	TData = unknown,
	TSearch = SearchRecord,
	TAction = unknown,
> {
	/**
	 * Relative to the parent route; `_name` is a pathless layout. A file route
	 * declares its full path, which `fileRoute` replaces with the relative one.
	 */
	readonly path: TPath;
	readonly options: RouteOptions<TPath, TData, TSearch, TAction>;
	/** This route's loader data, from a component it renders or any below it. */
	useLoaderData(): TData;
	useSearch(): TSearch;
	useParams(): Readonly<ParamsOf<TPath>> & Readonly<Record<string, string>>;
	useActionData(): Awaited<TAction> | undefined;
	/** The resource of one of this route's `defer` keys. */
	useDeferred$<T = unknown>(key: string): Resource<T>;
}

export interface RouterLocation {
	readonly pathname: string;
	/** The raw search string, with its `?`. */
	readonly searchStr: string;
	/** The parsed search record, structurally shared across navigations. */
	readonly search: SearchRecord;
	readonly hash: string;
	/** `pathname + searchStr + hash`. */
	readonly href: string;
	/** History state set by `navigate({ state })`. */
	readonly state: unknown;
	/** The history entry's key. */
	readonly key: string;
}

export interface Match {
	/**
	 * The route's id: its full path, `__root__` for a root layout, `<parent>/`
	 * for an index, and `<parent>/_name` for a pathless layout.
	 */
	readonly id: string;
	/** `route:<id>:<params>[:<deps>]`: the match's scope key. */
	readonly key: string;
	readonly params: Readonly<Record<string, string>>;
	readonly deps: Readonly<Record<string, unknown>>;
	readonly context: Readonly<Record<string, unknown>>;
	readonly route: Route<string, any, any, any>;
	/** Set when `beforeLoad` or search validation threw: the match renders its `catch`. */
	readonly error: unknown;
}

/** What a route's components see of the matches: its own, and those around it. */
export interface MatchFrame {
	readonly router: Router;
	readonly matches: readonly Match[];
	readonly index: number;
}

export interface NavigationState {
	readonly state: 'idle' | 'loading' | 'submitting';
	/** The location being navigated to or submitted to; `null` when idle. */
	readonly location: RouterLocation | null;
	readonly formData: FormData | null;
	/** Transition types of a view-transition navigation, or `null`. */
	readonly viewTransition: readonly string[] | null;
}

export interface FetcherState<T = unknown> {
	readonly state: 'idle' | 'submitting' | 'loading';
	readonly data: T | undefined;
	readonly formData: FormData | null;
}

export interface NavigateOptions {
	replace?: boolean | undefined;
	/** History state, read back as `location.state`. */
	state?: unknown | undefined;
	/** Change the URL and state without matching or loading (modals, drawers). */
	shallow?: boolean | undefined;
	/** Commit urgently instead of in a transition, for type-ahead. */
	urgent?: boolean | undefined;
	/** Scroll to the top (or the hash) after the navigation. Default true. */
	resetScroll?: boolean | undefined;
	/** Animate with `<ViewTransition>`, tagging the transition with these types. */
	viewTransition?: boolean | { types: readonly string[] } | undefined;
}

export interface NavigationEvent {
	readonly from: RouterLocation;
	readonly to: RouterLocation;
	readonly type: 'push' | 'replace' | 'pop';
	readonly shallow: boolean;
}

export interface SubmitOptions {
	/** The route URL to submit to. Default: the current location. */
	to?: string | undefined;
	/** `false` skips revalidation; a list reloads only those route ids. */
	revalidate?: boolean | readonly string[] | undefined;
	/** Submit as a fetcher: no navigation state, and no revalidation unless asked. */
	fetcherKey?: string | undefined;
	/** The incoming request, when `handleRouterRequest` runs the action on the server. */
	request?: Request | undefined;
}

export interface RouterOptions {
	routes: readonly Route<string, any, any, any>[];
	/** Defaults to the browser history. Servers pass `createMemoryHistory(url)`. */
	history?: RouterHistory;
	/** Scope key of the router's own state. Default `octane:router`. */
	scopeKey?: string;
	/** The root context `beforeLoad` and loaders receive, such as API clients. */
	context?: Record<string, unknown>;
	/**
	 * `RouteBoundary` from octane/router/boundary. Required by routes that declare
	 * `pending`, `catch` or `notFound`; an app without them ships no boundary runtime.
	 */
	boundary?: ComponentBody<{ match: Match }>;
	/** Rendered for a URL no route matches, inside the root layout. */
	notFound?: ComponentBody<{ data?: unknown }>;
	/** How long `<Link preload="intent">` waits before preloading. Default 50 ms. */
	defaultPreloadDelay?: number;
	/**
	 * Seeds from the server's `dehydrate()`. `true` reads the `<script
	 * data-octane-router>` that `routerScript()` rendered.
	 */
	hydrate?: boolean | RouterDehydration;
	/**
	 * Submit forms to the route URL with `Accept: application/x-octane-route`,
	 * so the server runs the action and returns the refreshed loaders in one
	 * response (`handleRouterRequest`), instead of running the action locally.
	 */
	singleFlight?: boolean;
	/**
	 * Octane's `addTransitionType`, to tag view-transition navigations with
	 * `nav-forward`/`nav-back` or their own types. Passed in rather than imported,
	 * so an app without view transitions does not ship their runtime.
	 */
	addTransitionType?: (type: string) => void;
	/**
	 * Wraps each set of loader starts (a navigation's, a preload's, a
	 * revalidation's) and must call `start` once, synchronously, so a transport
	 * can join their same-tick requests: `(start) => batchServerCalls(policy,
	 * start)` sends their `module server` calls as one request. A call made
	 * after an `await`, such as after `parentData()`, is not in it. Deferred
	 * values start right after, outside the batch, since one may be a
	 * subscription. Passed in, so an app that does not batch ships no batching
	 * runtime.
	 */
	batchLoaders?: (start: () => void) => void;
	/** Compared with every single-flight response's; a mismatch reloads the document. */
	buildId?: string;
	/** Sees every loader, action and beforeLoad error; may return an HTTP status. */
	onError?: (
		error: unknown,
		info: { phase: 'beforeLoad' | 'loader' | 'action'; routeId: string },
	) => number | void;
	/** How long `load()` waits for critical loaders on the server. Default: no limit. */
	criticalTimeoutMs?: number;
	/** Whether this router runs on a server: loader redirects are reported, not followed. */
	isServer?: boolean;
}

export interface RouterDehydration {
	readonly version: 1;
	readonly href: string;
	readonly matches: readonly { readonly key: string; readonly seed: ScopeSeed }[];
	readonly actionData?: Readonly<Record<string, unknown>>;
}

export interface LoadResult {
	/** 200, 404 when nothing or `notFound()` matched, the redirect's status, or an `onError` status. */
	readonly status: number;
	readonly redirect: { readonly to: string; readonly status: number } | null;
	readonly head: HeadDescriptor;
}

export interface Router {
	/** The current location. Shallow navigations write it without new matches. */
	readonly location$: SignalHandle<RouterLocation>;
	/** The committed matches, root first. */
	/**
	 * The committed matches' keys, root first. Keys rather than matches, so that
	 * a server render, which serializes the signals it reads, can carry them.
	 */
	readonly matchKeys$: SignalHandle<readonly string[]>;
	/** The matches for keys from `matchKeys$`; the same array for the same keys. */
	matchesOf(keys: readonly string[]): readonly Match[];
	/** The context frame of `matches[index]`, the same object for the same arguments. */
	frameOf(matches: readonly Match[], index: number): MatchFrame;
	readonly navigation$: SignalHandle<NavigationState>;
	readonly options: RouterOptions;
	/** The matches for a pathname, root first; `[]` when nothing matches. Pure. */
	match(pathname: string): readonly Match[];
	navigate(href: Href, options?: NavigateOptions): Promise<void>;
	/** Renders nothing: starts the loaders and route-file imports of `href` and holds them. */
	preloadRoute(href: Href): Promise<void>;
	/** Preloads `href` once `element` scrolls into view, through one shared observer. Returns the cleanup. */
	preloadWhenVisible(element: Element, href: Href): () => void;
	/** Marks loaders stale and reloads the active ones. With no filter, all of them. */
	invalidate(filter?: {
		route?: string | Route<string, any, any, any>;
		tags?: readonly string[];
		filter?: (match: Match) => boolean;
	}): Promise<void>;
	/** Reloads every active loader, keeping history and scroll. */
	refreshAll(): Promise<void>;
	submit(formData: FormData, options?: SubmitOptions): Promise<unknown>;
	/** The loader resource of a match the router has activated. */
	loader$(match: Match): Resource<unknown> | null;
	deferred$(match: Match, key: string): Resource<unknown> | null;
	actionData$: SignalHandle<Readonly<Record<string, unknown>>>;
	/** Every fetcher's state by key; a fetcher that never submitted is absent (idle). */
	readonly fetchers$: SignalHandle<Readonly<Record<string, FetcherState>>>;
	/** The route's validated search for a location, structurally shared. */
	searchFor(route: Route<string, any, any, any>, location: RouterLocation): unknown;
	/** The merged head of the current matches whose data is ready. */
	head(): HeadDescriptor;
	/** Server: match, run `beforeLoad` and await the critical loaders. */
	load(): Promise<LoadResult>;
	/** Server: the match scopes' seeds, for `routerScript()` or a custom transport. */
	dehydrate(): RouterDehydration;
	beforeNavigate(listener: (event: NavigationEvent & { cancel(): void }) => void): () => void;
	onNavigate(listener: (event: NavigationEvent) => void | Promise<void>): () => void;
	afterNavigate(listener: (event: NavigationEvent) => void): () => void;
	/** Blocks navigation (and document unload) while `blocked` returns true. */
	block(blocked: (event: NavigationEvent) => boolean): () => void;
	/** Called by `RouterProvider` once a navigation's matches have committed. */
	committed(location: RouterLocation): void;
	/** Settles once the first matches exist, when finding them waits on `beforeLoad`. */
	readonly entering: Promise<void> | null;
	/** The last committed navigation, for scroll restoration and snapshots. */
	readonly lastNavigation: (NavigationEvent & { resetScroll: boolean }) | null;
	/** Metadata-only inspection of every match scope, for devtools. */
	inspect(): readonly { key: string; active: boolean; inspection: ReturnType<Scope['inspect']> }[];
	dispose(): void;
}

// ---------------------------------------------------------------------------
// Thrown control flow
// ---------------------------------------------------------------------------

const REDIRECT = Symbol.for('octane.router.redirect');
const NOT_FOUND = Symbol.for('octane.router.notFound');
const FAIL = Symbol.for('octane.router.fail');

export interface Redirect {
	readonly [REDIRECT]: true;
	readonly to: string;
	readonly status: number;
	readonly replace: boolean;
}
export interface NotFound {
	readonly [NOT_FOUND]: true;
	readonly data?: unknown;
}
export interface Failure<T = unknown> {
	readonly [FAIL]: true;
	readonly status: number;
	readonly data: T;
}

/** Throw from `beforeLoad`, a loader or an action to navigate elsewhere (HTTP 302/303 on the server). */
export function redirect(to: string, init: { status?: number; replace?: boolean } = {}): Redirect {
	return { [REDIRECT]: true, to, status: init.status ?? 307, replace: init.replace ?? true };
}
/** Throw from `beforeLoad` or a loader to render the nearest `notFound` (HTTP 404 on the server). */
export function notFound(data?: unknown): NotFound {
	return { [NOT_FOUND]: true, data };
}
/** Return from an action to re-render with this data and status instead of redirecting (no-JS PRG). */
export function fail<T>(status: number, data: T): Failure<T> {
	return { [FAIL]: true, status, data };
}
export const isRedirect = (value: unknown): value is Redirect =>
	typeof value === 'object' && value !== null && REDIRECT in value;
export const isNotFound = (value: unknown): value is NotFound =>
	typeof value === 'object' && value !== null && NOT_FOUND in value;
export const isFailure = (value: unknown): value is Failure =>
	typeof value === 'object' && value !== null && FAIL in value;

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/** Declares a route. `path` uses TanStack syntax: `$param`, `{-$optional}`, `$` (splat). */
export function route<
	TPath extends string,
	TData = unknown,
	TSearch = SearchRecord,
	TAction = unknown,
>(
	path: TPath,
	options: RouteOptions<TPath, TData, TSearch, TAction> = {},
): Route<TPath, TData, TSearch, TAction> {
	const self: Route<TPath, TData, TSearch, TAction> = {
		path,
		options,
		useLoaderData: () => useRouteLoaderData(self) as TData,
		useSearch: () => useRouteSearch(self) as TSearch,
		useParams: () => useRouteMatch(self).params as any,
		useActionData: () => useRouteActionData(self) as Awaited<TAction> | undefined,
		useDeferred$: <T>(key: string) => useRouteDeferred$(self, key) as Resource<T>,
	};
	return self;
}

/** A route file imported on demand: `() => import('./routes/thread.$id.tsrx')`. */
export type RouteFile = () => Promise<unknown>;

export interface RouteFiles {
	/**
	 * Octane's `lazy`, passed in rather than imported: the generated tree
	 * imports it from `octane`, which a server build resolves to the server
	 * runtime.
	 */
	readonly lazy: (load: () => PromiseLike<any>) => ComponentBody<any>;
	/** The path relative to the parent route. */
	readonly path: string;
	/** The full path the route's sidecar declares, which this checks. */
	readonly fullPath: string;
	readonly component?: RouteFile;
	readonly pending?: RouteFile;
	readonly catch?: RouteFile;
	readonly notFound?: RouteFile;
	readonly children?: readonly Route<string, any, any, any>[];
}

/** Starts a route file's import: its promise while it loads, `null` once it has. */
type FileStart = () => Promise<unknown> | null;
const routeFiles = new WeakMap<Route<string, any, any, any>, readonly FileStart[]>();
const FILE_KINDS = ['component', 'pending', 'catch', 'notFound'] as const;

/**
 * Places `r`, the route a `*.route.ts` sidecar exports or a bare
 * `route(fullPath)`, in the route tree that `routeTree.gen.ts` generates, and
 * gives it its code-split components. It mutates and returns `r`, because
 * `r.useLoaderData()` and its siblings find their match by identity. A
 * navigation imports the files beside the loaders and holds until both arrive.
 */
export function fileRoute<R extends Route<string, any, any, any>>(r: R, files: RouteFiles): R {
	if (r.path !== files.fullPath)
		throw new Error(
			`octane/router: the sidecar of ${files.fullPath} declares route('${r.path}'); declare route('${files.fullPath}')`,
		);
	const starts: FileStart[] = [];
	for (const kind of FILE_KINDS) {
		const file = files[kind];
		if (!file) continue;
		if (r.options[kind])
			throw new Error(
				`octane/router: ${files.fullPath} has a ${kind} in its sidecar and a ${kind} file; keep one`,
			);
		let module: unknown;
		// Callers share one attempt; a failed one is forgotten, so the next caller imports again.
		let loading: Promise<unknown> | null = null;
		// The render takes the latest attempt, failed or not: the one its navigation started.
		let latest: Promise<unknown> | null = null;
		const start: FileStart = () =>
			module !== undefined
				? null
				: (loading ??= latest =
						file().then(
							(m) => (module = m),
							(error) => {
								loading = null;
								throw error;
							},
						));
		starts.push(start);
		// Once loaded, the module is handed to lazy() synchronously, so it renders without suspending.
		r.options[kind] = files.lazy(() =>
			module !== undefined
				? ({ then: (resolve: (m: unknown) => void) => resolve(module) } as any)
				: (latest ?? start()),
		);
	}
	(r as { path: string }).path = files.path;
	if (files.children) r.options.children = files.children;
	routeFiles.set(r, starts);
	return r;
}

/** Starts the imports of the matches' route files; returns those still loading. */
function loadFiles(matches: readonly Match[]): Promise<unknown>[] {
	const loading: Promise<unknown>[] = [];
	for (const m of matches) {
		const starts = routeFiles.get(m.route);
		if (!starts) continue;
		for (const start of starts) {
			const p = start();
			if (p) loading.push(p);
		}
	}
	return loading;
}

interface CompiledRoute {
	readonly id: string;
	readonly path: string;
	readonly route: Route<string, any, any, any>;
	readonly chain: readonly CompiledRoute[];
	readonly names: readonly string[];
	readonly load: Query<LoadArgument, unknown> | null;
	readonly deferred: ReadonlyMap<string, Query<LoadArgument, unknown>>;
	/** Search keys the loader has read: its inferred deps. */
	reads: Set<string> | null;
}

interface LoadArgument {
	readonly key: string;
}

interface Entry {
	readonly scope: Scope;
	readonly route: CompiledRoute;
	readonly data$: Resource<unknown> | null;
	readonly deferred: Map<string, Resource<unknown>>;
	match: Match;
	search: unknown;
	location: RouterLocation;
	cause: NavigationCause;
	loadedAt: number;
	preloadUntil: number;
	gc: ReturnType<typeof setTimeout> | undefined;
	/** A loader redirect, reported by `load()` on the server. */
	redirect: Redirect | null;
	/** Every key `entries` holds this entry under: its match's, and an inferred-deps alias. */
	readonly keys: string[];
	/** The HTTP status `onError` gave the loader's error. */
	errorStatus: number;
	/** Waiters `loaded()` releases when the loader redirects. */
	readonly redirected: (() => void)[];
}

const PARAM_NAME = /^(?:\$(.+)|\{-\$(.+)\})$/;
/** A route path of only `_name` segments: a pathless layout. */
const PATHLESS = /^\/*_[^/]+(?:\/_[^/]+)*$/;
const NOT_FOUND_ID = '__notFound__';

function joinPath(parent: string, path: string): string {
	const child = path.replace(/^\/+/, '');
	if (child === '') return parent === '' ? '/' : parent;
	return (parent === '/' ? '' : parent) + '/' + child;
}

function shallowEqual(a: Readonly<Record<string, unknown>>, b: Readonly<Record<string, unknown>>) {
	const ak = Object.keys(a);
	if (ak.length !== Object.keys(b).length) return false;
	for (const k of ak) if (!Object.is(a[k], b[k])) return false;
	return true;
}

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
	typeof value === 'object' && value !== null && typeof (value as any).then === 'function';

const now = () => (typeof performance === 'object' ? performance.now() : Date.now());
const ignore = (): void => {};

/** Resolves once `data$` holds a settled value or error and is not refreshing. */
/** Whether `data$` holds a settled value or error and is not refreshing. */
function isSettled(data$: Resource<unknown>): boolean {
	const s = data$.snapshot();
	return (s.status === 'ready' || s.status === 'error') && !s.refreshing;
}

/** Resolves once `data$` is settled. */
function settled(data$: Resource<unknown>): Promise<void> {
	if (isSettled(data$)) return Promise.resolve();
	return new Promise((resolve) => {
		const stop = data$.subscribe(() => {
			if (!isSettled(data$)) return;
			stop();
			resolve();
		});
	});
}

function readSeeds(hydrate: RouterOptions['hydrate']): RouterDehydration | null {
	if (!hydrate) return null;
	if (hydrate !== true) return hydrate;
	if (typeof document === 'undefined') return null;
	const script = document.querySelector('script[data-octane-router]');
	return script?.textContent ? (JSON.parse(script.textContent) as RouterDehydration) : null;
}

// ---------------------------------------------------------------------------
// The router
// ---------------------------------------------------------------------------

export function createRouter(options: RouterOptions): Router {
	const history = options.history ?? createBrowserHistory();
	const isServer = options.isServer ?? typeof document === 'undefined';
	// A server router answers the post itself; only a browser posts to the server.
	const singleFlight = options.singleFlight === true && !isServer;
	const rootContext = options.context ?? {};
	const compiled: CompiledRoute[] = [];
	// Matching is by full path; an index child (path '' or '/') takes its
	// parent's path, so it, the deeper route, wins it. A pathless layout
	// (`_name`) adds no segment and is never matched itself, only through its
	// children. Ids stay unique as in TanStack Router: a root layout is
	// `__root__`, an index child `<parent>/`, a pathless layout `<parent>/_name`.
	const byPath = new Map<string, CompiledRoute>();
	const byRoute = new Map<Route<string, any, any, any>, CompiledRoute>();
	const entries = new Map<string, Entry>();
	/** Loader values a single-flight response delivered, taken by the next load of that key. */
	const prefilled = new Map<string, unknown>();

	const loaderOf = (
		id: string,
		run: (context: LoaderContext, entry: Entry) => unknown,
		kind: 'promise' | 'stream',
	) =>
		query(
			`route:${id}`,
			(argument: LoadArgument, { signal }) => {
				if (prefilled.has(argument.key)) {
					const value = prefilled.get(argument.key);
					prefilled.delete(argument.key);
					return value;
				}
				const e = entries.get(argument.key)!;
				return run(loaderContext(e, signal), e);
			},
			{ kind } as { kind: 'promise' },
		);

	const visit = (routes: readonly Route<string, any, any, any>[], parent: CompiledRoute | null) => {
		for (const r of routes) {
			const pathless = PATHLESS.test(r.path);
			const path = pathless ? (parent?.path ?? '/') : joinPath(parent?.path ?? '', r.path);
			const index = !pathless && parent !== null && path === parent.path;
			const id = pathless
				? (parent === null || parent.id === '__root__' ? '' : parent.id) +
					'/' +
					r.path.replace(/^\/+/, '')
				: parent === null && path === '/' && r.options.children
					? '__root__'
					: index
						? (parent.id === '__root__' ? '' : parent.id) + '/'
						: path;
			const names = path
				.split('/')
				.map((s) => (s === '$' ? '_splat' : (PARAM_NAME.exec(s)?.slice(1).find(Boolean) ?? null)))
				.filter((s): s is string => s !== null);
			const loader = r.options.loader;
			const deferred = new Map<string, Query<LoadArgument, unknown>>();
			for (const [key, d] of Object.entries(r.options.defer ?? {})) {
				const { load, kind } = typeof d === 'function' ? { load: d, kind: 'promise' as const } : d;
				deferred.set(key, loaderOf(`${id}#${key}`, load, kind));
			}
			const chain: CompiledRoute[] = [...(parent?.chain ?? [])];
			const c: CompiledRoute = {
				id,
				path,
				route: r,
				chain,
				names,
				load: loader ? loaderOf(id, (ctx, e) => runLoader(c, ctx, e), 'promise') : null,
				deferred,
				reads: null,
			};
			chain.push(c);
			compiled.push(c);
			if (!pathless) byPath.set(path, c);
			byRoute.set(r, c);
			if (r.options.children) visit(r.options.children, c);
		}
	};
	visit(options.routes, null);
	if (!options.boundary) {
		const needs = compiled.find((c) => {
			const o = c.route.options;
			return o.pending !== undefined || o.catch !== undefined || o.notFound !== undefined;
		});
		if (needs)
			throw new Error(
				`octane/router: route ${needs.id} declares pending, catch or notFound; pass \`boundary: RouteBoundary\` from 'octane/router/boundary' to createRouter`,
			);
	}
	const lookup = createTrie(byPath);
	const byId = new Map(compiled.map((c) => [c.id, c]));
	const root = byId.get('__root__') ?? null;

	const seeds = readSeeds(options.hydrate);
	const seedByKey = new Map(seeds?.matches.map((m) => [m.key, m.seed]));

	const routerScope = createScope({ scopeKey: options.scopeKey ?? 'octane:router' });
	// A relative link, preload or form action uses the same base as its native element.
	const resolveUrl = (href: string, from?: RouterLocation) =>
		new URL(href, 'http://octane.local' + (from?.href ?? '/'));
	const parse = (
		entry: { href: string; key: string; state: unknown },
		previous?: RouterLocation,
	): RouterLocation => {
		const url = resolveUrl(entry.href, previous);
		const search = replaceEqualDeep(previous?.search, parseSearch(url.search));
		return {
			pathname: url.pathname,
			searchStr: url.search,
			search,
			hash: url.hash,
			href: url.pathname + url.search + url.hash,
			state: entry.state,
			key: entry.key,
		};
	};
	const location$: WritableSignal<RouterLocation> = routerScope.signal$(
		'location',
		parse(history.current()),
	);
	// Equal keys keep the committed array, so a search-only navigation leaves
	// every match component alone; only location readers render again.
	const matchKeys$: WritableSignal<readonly string[]> = routerScope.signal$<readonly string[]>(
		'matches',
		[],
		{ equals: (a, b) => a.length === b.length && a.every((key, i) => key === b[i]) },
	);
	const known = new Map<string, Match>();
	const listed = new WeakMap<readonly string[], readonly Match[]>();
	const matchesOf = (keys: readonly string[]): readonly Match[] => {
		let list = listed.get(keys);
		if (!list) listed.set(keys, (list = keys.map((k) => known.get(k)!)));
		return list;
	};
	/** Records the matches by key and returns the keys `matchKeys$` holds. */
	const keysOf = (matches: readonly Match[]): readonly string[] => {
		// Only the committed matches and these are ever looked up, so drop the rest:
		// unique keys (params, not-found and error matches) must not accumulate.
		const keep = new Set(matchKeys$.get());
		for (const key of known.keys()) if (!keep.has(key)) known.delete(key);
		for (const m of matches) known.set(m.key, m);
		const keys = matches.map((m) => m.key);
		listed.set(keys, matches);
		return keys;
	};
	const committedMatches = () => matchesOf(matchKeys$.get());
	const frames = new WeakMap<readonly Match[], MatchFrame[]>();
	function frameOf(matches: readonly Match[], index: number): MatchFrame {
		let list = frames.get(matches);
		if (!list) frames.set(matches, (list = []));
		return (list[index] ??= { router: self, matches, index });
	}
	const IDLE: NavigationState = {
		state: 'idle',
		location: null,
		formData: null,
		viewTransition: null,
	};
	const navigation$: WritableSignal<NavigationState> = routerScope.signal$('navigation', IDLE);
	const actionData$: WritableSignal<Readonly<Record<string, unknown>>> = routerScope.signal$(
		'actionData',
		seeds?.actionData ?? {},
	);
	// One signal for every fetcher, so a fetcher read in render never creates a signal.
	const fetchers$: WritableSignal<Readonly<Record<string, FetcherState>>> = routerScope.signal$(
		'fetchers',
		{},
	);

	// Matches are interned by key, so a layout whose params and context did not
	// change keeps the same match object, and its context consumers do not render again.
	const interned = new Map<string, Match>();
	let active: readonly Match[] = [];
	let navigationId = 0;
	let lastNavigation: Router['lastNavigation'] = null;
	let pendingEvent: (NavigationEvent & { resetScroll: boolean }) | null = null;
	const listeners = {
		before: new Set<(event: NavigationEvent & { cancel(): void }) => void>(),
		on: new Set<(event: NavigationEvent) => void | Promise<void>>(),
		after: new Set<(event: NavigationEvent) => void>(),
	};
	const searchCache = new Map<CompiledRoute, { str: string; value: unknown }>();

	// ---- search, params and deps ------------------------------------------

	function searchFor(c: CompiledRoute, location: RouterLocation): unknown {
		const cached = searchCache.get(c);
		if (cached && cached.str === location.searchStr) return cached.value;
		const parent =
			c.chain.length > 1 ? (searchFor(c.chain[c.chain.length - 2], location) as object) : null;
		const own = c.route.options.search
			? validateSearch(c.id, c.route.options.search, location.search)
			: null;
		const merged =
			own === null ? (parent ?? location.search) : parent ? { ...parent, ...own } : own;
		const value = replaceEqualDeep(cached?.value, merged);
		searchCache.set(c, { str: location.searchStr, value });
		return value;
	}

	/**
	 * Deps key the match, so each value keeps its own cache entry and a change
	 * loads a new one while the old screen holds. Explicit `loaderDeps` give
	 * them; otherwise they are the values of the search keys the loader has
	 * read, which are known once it has run (its first entry is then aliased).
	 */
	function depsFor(c: CompiledRoute, search: unknown): Record<string, unknown> {
		const explicit = c.route.options.loaderDeps;
		if (explicit) return explicit({ search });
		const out: Record<string, unknown> = {};
		for (const key of [...(c.reads ?? [])].sort()) out[key] = (search as SearchRecord)[key];
		return out;
	}

	function matchKey(
		c: CompiledRoute,
		params: Readonly<Record<string, string>>,
		deps: Record<string, unknown>,
	): string {
		const depsKey = Object.keys(deps).length ? ':' + JSON.stringify(deps) : '';
		return `route:${c.id}:${JSON.stringify(c.names.map((n) => params[n] ?? null))}${depsKey}`;
	}

	/** A view of the search record that records which keys the loader reads (SvelteKit-style deps). */
	function tracking(c: CompiledRoute, search: unknown): unknown {
		if (c.route.options.loaderDeps || typeof search !== 'object' || search === null) return search;
		return new Proxy(search, {
			get(target, key, receiver) {
				if (typeof key === 'string') (c.reads ??= new Set()).add(key);
				return Reflect.get(target, key, receiver);
			},
		});
	}

	function intern(
		c: CompiledRoute,
		params: Record<string, string>,
		deps: Record<string, unknown>,
		context: Record<string, unknown>,
	): Match {
		const key = matchKey(c, params, deps);
		let m = interned.get(key);
		if (!m || !shallowEqual(m.context, context)) {
			m = { id: c.id, key, params, deps, context, route: c.route, error: undefined };
			interned.set(key, m);
		}
		return m;
	}

	/** A match that renders its route's `catch`: keyed apart, and given no entry. */
	const errored = (m: Match, error: unknown): Match => ({ ...m, key: m.key + ':error', error });

	let syntheticSeq = 0;
	function syntheticMatch(
		id: string,
		component: ComponentBody<any> | undefined,
		data?: unknown,
	): Match {
		const r: Route = route(id, { component: component as ComponentBody<{}> });
		// A fresh key each time: its component and data come from where it was thrown.
		return {
			id,
			key: `route:${id}:${++syntheticSeq}`,
			params: {},
			deps: { data },
			context: {},
			route: r,
			error: undefined,
		};
	}

	function notFoundMatch(at: CompiledRoute | null, data: unknown): Match {
		let component = options.notFound;
		for (let c: CompiledRoute | null = at; c; c = c.chain[c.chain.length - 2] ?? null) {
			if (c.route.options.notFound) {
				component = c.route.options.notFound;
				break;
			}
		}
		return syntheticMatch(NOT_FOUND_ID, component as ComponentBody<any>, data);
	}

	function match(pathname: string): readonly Match[] {
		const hit = lookup(pathname);
		if (!hit) return [];
		return hit.value.chain.map((c) => {
			const params: Record<string, string> = {};
			for (const name of c.names) if (name in hit.params) params[name] = hit.params[name];
			return intern(c, params, {}, rootContext);
		});
	}

	// ---- resolution: matching, search validation and beforeLoad -----------

	interface Resolution {
		readonly matches: readonly Match[];
		readonly redirect: Redirect | null;
		readonly status: number;
	}

	function resolve(
		location: RouterLocation,
		cause: NavigationCause,
	): Resolution | Promise<Resolution> {
		const hit = lookup(location.pathname);
		if (!hit) {
			const matches = root ? [intern(root, {}, {}, rootContext)] : [];
			return { matches: [...matches, notFoundMatch(root, undefined)], redirect: null, status: 404 };
		}
		const chain = hit.value.chain;
		const out: Match[] = [];
		let context: Record<string, unknown> = rootContext;
		let status = 200;
		const step = (i: number): Resolution | Promise<Resolution> => {
			for (; i < chain.length; i++) {
				const c = chain[i];
				const params: Record<string, string> = {};
				for (const name of c.names) if (name in hit.params) params[name] = hit.params[name];
				let search: unknown;
				try {
					search = searchFor(c, location);
				} catch (error) {
					out.push(errored(intern(c, params, {}, context), error));
					return { matches: out, redirect: null, status: 400 };
				}
				const before = c.route.options.beforeLoad;
				if (before) {
					let result: unknown;
					try {
						result = before({ params, search: search as any, context, location, cause });
					} catch (error) {
						return fail(i, c, params, error);
					}
					if (isThenable(result))
						return Promise.resolve(result).then(
							(value) => {
								finish(c, params, search, value);
								return step(i + 1);
							},
							(error) => fail(i, c, params, error),
						);
					finish(c, params, search, result);
				} else finish(c, params, search, undefined);
			}
			return { matches: out, redirect: null, status };
		};
		const finish = (
			c: CompiledRoute,
			params: Record<string, string>,
			search: unknown,
			result: unknown,
		) => {
			if (result && typeof result === 'object') context = { ...context, ...result };
			out.push(intern(c, params, depsFor(c, search), context));
		};
		const fail = (
			i: number,
			c: CompiledRoute,
			params: Record<string, string>,
			error: unknown,
		): Resolution => {
			if (isRedirect(error)) return { matches: out, redirect: error, status: error.status };
			if (isNotFound(error))
				return { matches: [...out, notFoundMatch(c, error.data)], redirect: null, status: 404 };
			status = options.onError?.(error, { phase: 'beforeLoad', routeId: c.id }) ?? 500;
			out.push(errored(intern(c, params, {}, context), error));
			return { matches: out, redirect: null, status };
		};
		return step(0);
	}

	// ---- entries: scopes, loaders and their lifetimes ---------------------

	function loaderContext(e: Entry, signal: AbortSignal): LoaderContext {
		const m = e.match;
		return {
			params: m.params as any,
			search: tracking(e.route, e.search) as SearchRecord,
			deps: m.deps,
			context: m.context,
			location: e.location,
			cause: e.cause,
			signal,
			parentData: (r) => parentData(m, r),
		};
	}

	async function runLoader(c: CompiledRoute, ctx: LoaderContext, e: Entry): Promise<unknown> {
		try {
			return await c.route.options.loader!(ctx);
		} catch (error) {
			if (isRedirect(error)) {
				e.redirect = error;
				for (const done of e.redirected.splice(0)) done();
				if (!isServer) {
					// Only the navigation being shown or staged follows it; a load it
					// superseded must not move the user. Either way the match stays
					// pending rather than reaching a `catch` arm.
					if (!ctx.signal.aborted && (staged.includes(e.match) || active.includes(e.match)))
						queueMicrotask(() => void go(error.to, error.replace ? 'replace' : 'push', {}));
					return new Promise<never>(() => {});
				}
			} else if (!isNotFound(error)) {
				const status = options.onError?.(error, { phase: 'loader', routeId: c.id });
				if (typeof status === 'number') e.errorStatus = status;
			}
			throw error;
		} finally {
			// The first load learns which search keys the loader reads: the entry is
			// then also the one for those values, so revisiting them reuses it.
			if (!c.route.options.loaderDeps) {
				const alias = matchKey(c, e.match.params, depsFor(c, e.search));
				if (!entries.has(alias)) {
					entries.set(alias, e);
					e.keys.push(alias);
				}
			}
		}
	}

	/**
	 * Settles when an entry's loader settles, or redirects: on the client a
	 * redirected load stays pending, so waiting on the resource alone would hang.
	 */
	function loaded(e: Entry): Promise<void> {
		const data$ = e.data$;
		if (!data$ || e.redirect || isSettled(data$)) return Promise.resolve();
		return new Promise((resolve) => {
			// Whichever comes first ends the wait and removes the other, so a
			// redirected load that never settles keeps no subscription behind.
			const done = () => {
				stop();
				const i = e.redirected.indexOf(done);
				if (i !== -1) e.redirected.splice(i, 1);
				resolve();
			};
			const stop = data$.subscribe(() => {
				if (isSettled(data$)) done();
			});
			e.redirected.push(done);
		});
	}

	async function parentData<T>(m: Match, r: Route<string, T, any, any>): Promise<T> {
		// The ancestor is in the navigation being staged, or on screen.
		const parent = (staged.length ? staged : active).find((x) => x.route === r);
		const data$ = parent && entries.get(parent.key)?.data$;
		if (!data$) throw new Error(`octane/router: ${m.id} has no ancestor ${r.path} with a loader`);
		await settled(data$);
		const s = data$.snapshot();
		if (s.status === 'error') throw s.error;
		return (s as { value: T }).value;
	}

	let staged: readonly Match[] = [];

	/** Deferred starts held while `options.batchLoaders` runs; null outside it. */
	let held: (() => void)[] | null = null;

	/**
	 * Runs `start`, which starts loaders, inside `options.batchLoaders`, then the
	 * deferred values it started, outside it: a deferred value may be a
	 * subscription, which a finite batch rejects. Both happen in this tick.
	 */
	function startLoads(start: () => void): void {
		const batch = options.batchLoaders;
		if (!batch || held) return start();
		const later: (() => void)[] = (held = []);
		try {
			batch(start);
		} finally {
			held = null;
			for (const run of later) run();
		}
	}

	/** Starts deferred values now, or after the loader batch in progress. */
	function startDeferred(run: () => void): void {
		if (held) held.push(run);
		else run();
	}

	function retryDeferred(e: Entry): void {
		if (e.deferred.size !== 0)
			startDeferred(() => {
				for (const d of e.deferred.values()) d.retry();
			});
	}

	/**
	 * Creates or revives a match's entry; creating its resources starts its loads.
	 * A match that stays on screen, such as a layout over a sibling navigation,
	 * is never revalidated by the navigation itself.
	 */
	function ensure(
		m: Match,
		location: RouterLocation,
		cause: NavigationCause,
		shown: boolean,
	): Entry | null {
		if (m.id === NOT_FOUND_ID || m.error !== undefined) return null;
		const c = byId.get(m.id)!;
		const t = now();
		let e = entries.get(m.key);
		if (!e) {
			const seed = seedByKey.get(m.key);
			if (seed) seedByKey.delete(m.key);
			const scope = createScope(seed ? { scopeKey: m.key, seed } : { scopeKey: m.key });
			const fresh: Entry = {
				scope,
				route: c,
				data$: null,
				deferred: new Map(),
				match: m,
				search: searchFor(c, location),
				location,
				cause,
				loadedAt: t,
				preloadUntil: 0,
				gc: undefined,
				redirect: null,
				keys: [m.key],
				errorStatus: 0,
				redirected: [],
			};
			entries.set(m.key, fresh);
			const argument: LoadArgument = { key: m.key };
			const load = c.load;
			(fresh as { data$: Resource<unknown> | null }).data$ = load
				? createResource(scope, 'loader', () => load(argument))
				: null;
			if (c.deferred.size !== 0)
				startDeferred(() => {
					for (const [key, q] of c.deferred)
						fresh.deferred.set(
							key,
							createResource(scope, `defer:${key}`, () => q(argument)),
						);
				});
			e = fresh;
		} else {
			e.match = m;
			e.location = location;
			e.cause = cause;
			e.search = searchFor(c, location);
			const fresh = t < e.preloadUntil || t - e.loadedAt < (c.route.options.staleTime ?? 0);
			// A load that redirected stays pending, never ready: load it again, so
			// this navigation follows the redirect rather than waiting forever.
			if (e.redirect) {
				e.redirect = null;
				e.loadedAt = t;
				e.data$?.retry();
				retryDeferred(e);
			} else if (!shown && !fresh) {
				e.loadedAt = t;
				e.data$?.retry(); // quiet: the cached value stays on screen
				retryDeferred(e);
			}
		}
		clearTimeout(e.gc);
		e.gc = undefined;
		return e;
	}

	/** Whether `m`'s entry is on screen, under its own key or an inferred-deps alias. */
	function onScreen(m: Match): boolean {
		const e = entries.get(m.key);
		return e !== undefined && active.some((a) => entries.get(a.key) === e);
	}

	function release(e: Entry, delay: number): void {
		clearTimeout(e.gc);
		e.gc = setTimeout(() => {
			for (const key of e.keys) {
				entries.delete(key);
				interned.delete(key);
			}
			e.scope.dispose();
		}, delay);
	}

	/** Starts the loads for `matches`. Returns whether all their critical data is ready. */
	function activate(
		matches: readonly Match[],
		location: RouterLocation,
		cause: NavigationCause,
		refresh: boolean,
	): boolean {
		// Loaders may ask for parentData() while their entries are created.
		staged = matches;
		let ready = true;
		startLoads(() => {
			for (const m of matches) {
				const data$ = ensure(m, location, cause, !refresh && onScreen(m))?.data$;
				if (data$ && data$.snapshot().status !== 'ready') ready = false;
			}
		});
		// Route files import beside the loaders; a navigation holds for them as for data.
		// A failed import is reported by the lazy() component that renders it, not here.
		const files = loadFiles(matches);
		for (const file of files) file.catch(ignore);
		if (files.length) ready = false;
		hold(matches);
		return ready;
	}

	/** Makes `matches` the active ones, releasing the entries only the previous ones held. */
	function hold(matches: readonly Match[]): void {
		// By entry, not key: an inferred-deps alias is the same entry under a new key.
		const keep = new Set(matches.map((m) => entries.get(m.key)));
		for (const m of active) {
			const e = entries.get(m.key);
			if (e && !keep.has(e)) release(e, m.route.options.gcTime ?? 300_000);
		}
		active = matches;
	}

	// ---- navigation --------------------------------------------------------

	function emit(set: Set<(event: any) => unknown>, event: NavigationEvent): unknown[] {
		const results: unknown[] = [];
		for (const listener of [...set]) results.push(listener(event));
		return results;
	}

	let ignorePop = 0;

	async function go(
		href: string,
		mode: 'push' | 'replace' | 'pop',
		opts: NavigateOptions,
	): Promise<void> {
		const from = location$.get();
		const shallow = opts.shallow === true;
		let entry =
			mode === 'pop'
				? history.current()
				: {
						href: resolveUrl(href, from).href.slice('http://octane.local'.length),
						key: '',
						state: opts.state,
						index: -1,
					};
		// A link to the current URL refreshes its stale loaders instead of pushing.
		const same = mode === 'push' && entry.href === from.href && !shallow;
		if (same) mode = 'replace';
		const draft = parse({ ...entry, key: mode === 'pop' ? entry.key : from.key }, from);
		const type = mode;
		let cancelled = false;
		const event = { from, to: draft, type, shallow };
		for (const listener of [...listeners.before])
			listener({ ...event, cancel: () => (cancelled = true) });
		if (cancelled) {
			if (mode === 'pop') {
				// Undo the browser's move so the URL matches the screen again.
				const delta = history.current().index - (lastIndex ?? history.current().index);
				if (delta) {
					ignorePop++;
					history.go(-delta);
				}
			}
			return;
		}
		captureSnapshots(from.key);
		if (mode === 'push') entry = history.push(entry.href, opts.state);
		else if (mode === 'replace') entry = history.replace(entry.href, opts.state);
		lastIndex = history.current().index;
		const next = parse(entry, from);
		const navigation = { ...event, to: next };
		if (shallow) {
			if (navigation$.get().state === 'loading') {
				// It supersedes a navigation still waiting. The page keeps its matches,
				// and their entries point back at it, unloaded and unreleased.
				navigationId++;
				staged = [];
				const shown = committedMatches();
				const cause = !lastNavigation
					? 'enter'
					: lastNavigation.type === 'pop'
						? 'pop'
						: 'navigate';
				for (const m of shown) ensure(m, from, cause, true);
				hold(shown);
				// Rebases matches a navigation already wrote in its transition.
				matchKeys$.set(matchKeys$.get());
				navigation$.set(IDLE);
			}
			location$.set(next);
			lastNavigation = { ...navigation, resetScroll: false };
			emit(listeners.after, navigation);
			return;
		}
		const id = ++navigationId;
		const types = opts.viewTransition
			? opts.viewTransition === true
				? [mode === 'pop' ? 'nav-back' : 'nav-forward']
				: [...opts.viewTransition.types]
			: null;
		// Navigation state is written only for a navigation that waits: one that
		// commits synchronously, from fresh data, renders no loading state.
		const loading: NavigationState = {
			state: 'loading',
			location: next,
			formData: null,
			viewTransition: types,
		};
		let resolution = resolve(next, mode === 'pop' ? 'pop' : 'navigate');
		if (isThenable(resolution)) {
			navigation$.set(loading);
			resolution = await resolution;
			if (id !== navigationId) return;
		}
		if (resolution.redirect) {
			if (navigation$.get() !== IDLE) navigation$.set(IDLE);
			return go(resolution.redirect.to, 'replace', {});
		}
		const matches = resolution.matches;
		const ready = activate(matches, next, mode === 'pop' ? 'pop' : 'navigate', same);
		const waits = emit(listeners.on, navigation).filter(isThenable);
		if (waits.length || !ready || types) navigation$.set(loading);
		if (waits.length) {
			await Promise.all(waits);
			if (id !== navigationId) return;
		}
		pendingEvent = { ...navigation, resetScroll: opts.resetScroll !== false };
		const write = () => {
			const tag = options.addTransitionType;
			if (types && tag) for (const t of types) tag(t);
			routerScope.batch(() => {
				location$.set(next);
				matchKeys$.set(keysOf(matches));
			});
		};
		// Cached, fresh data commits at once; anything loading holds the screen.
		if (ready || opts.urgent) write();
		else startTransition(write);
	}

	let lastIndex: number | null = history.current().index;

	// ---- snapshots: ephemeral state saved with each history entry ------------

	const SNAPSHOTS = 'octane-router-snapshots';
	const snapshots: Record<string, Record<string, unknown>> = (() => {
		try {
			return JSON.parse(sessionStorage.getItem(SNAPSHOTS) ?? '{}');
		} catch {
			return {};
		}
	})();
	function captureSnapshots(key: string): void {
		let any = false;
		for (const m of active) {
			const snapshot = m.route.options.snapshot;
			if (!snapshot) continue;
			(snapshots[key] ??= {})[m.id] = snapshot.capture();
			any = true;
		}
		if (!any) return;
		try {
			sessionStorage.setItem(SNAPSHOTS, JSON.stringify(snapshots));
		} catch {}
	}
	function restoreSnapshots(key: string): void {
		const saved = snapshots[key];
		if (!saved) return;
		for (const m of active) if (m.id in saved) m.route.options.snapshot?.restore(saved[m.id]);
	}

	// ---- revalidation, actions and fetchers --------------------------------

	function revalidate(
		pick: (m: Match, c: CompiledRoute) => boolean,
		ctx: ShouldReloadContext,
	): Promise<void> {
		const waits: Promise<void>[] = [];
		startLoads(() => {
			for (const e of new Set(entries.values())) {
				if (!pick(e.match, e.route)) continue;
				if (e.route.route.options.shouldReload?.(ctx) === false) continue;
				e.loadedAt = -Infinity;
				e.preloadUntil = 0;
				if (!active.includes(e.match)) continue;
				e.loadedAt = now();
				if (e.data$) {
					e.data$.retry();
					waits.push(loaded(e));
				}
				retryDeferred(e);
			}
		});
		return Promise.all(waits).then(() => {});
	}

	/** The status of the last action: a `fail()` status re-renders the page with it (no-JS PRG). */
	let actionStatus = 200;

	async function submit(formData: FormData, submitOptions: SubmitOptions = {}): Promise<unknown> {
		const current = location$.get();
		const to = parse(
			{ href: submitOptions.to ?? current.href, key: current.key, state: undefined },
			current,
		);
		const fetcher = submitOptions.fetcherKey;
		let resolution = resolve(to, 'revalidate');
		if (isThenable(resolution)) resolution = await resolution;
		const leaf = [...resolution.matches]
			.reverse()
			.find((m) => m.id !== NOT_FOUND_ID && m.route.options.action);
		if (!leaf && !singleFlight)
			throw new Error(`octane/router: no route action handles ${to.pathname}`);
		const set = (state: FetcherState['state'], data?: unknown) => {
			if (fetcher !== undefined)
				fetchers$.set((all) => ({
					...all,
					[fetcher]: {
						state,
						data: data ?? all[fetcher]?.data,
						formData: state === 'idle' ? null : formData,
					},
				}));
			else
				navigation$.set(
					state === 'idle'
						? IDLE
						: { state: 'submitting', location: to, formData, viewTransition: null },
				);
		};
		set('submitting');
		const controller = new AbortController();
		let result: unknown;
		let refreshed: Record<string, unknown> | null = null;
		const answered = new Map<string, unknown>();
		const skipped = new Set<string>();
		try {
			if (singleFlight) {
				const response = await fetch(to.href, {
					method: 'POST',
					body: formData,
					signal: controller.signal,
					headers: {
						Accept: ROUTE_MEDIA_TYPE,
						[ROUTE_KEYS_HEADER]: JSON.stringify(
							active.map((m) => m.key).slice(0, SINGLE_FLIGHT_LIMIT),
						),
					},
				});
				const body = (await response.json()) as SingleFlightResponse;
				if (options.buildId !== undefined && body.buildId !== options.buildId) {
					window.location.assign(body.redirect ?? to.href);
					return undefined;
				}
				if (body.redirect) {
					set('idle');
					await go(body.redirect, 'push', {});
					return undefined;
				}
				result = body.status >= 400 ? fail(body.status, body.actionData) : body.actionData;
				refreshed = body.loaderData;
			} else {
				const keyOf = (r: Route<string, any, any, any>) =>
					resolution.matches.find((m) => m.route === r)?.key;
				result = await leaf!.route.options.action!({
					set: (r, value) => {
						const key = keyOf(r);
						if (key !== undefined) answered.set(key, value);
					},
					skip: (r) => {
						const key = keyOf(r);
						if (key !== undefined) skipped.add(key);
					},
					params: leaf!.params,
					search: searchFor(byId.get(leaf!.id)!, to) as SearchRecord,
					formData,
					context: leaf!.context,
					signal: controller.signal,
					request: submitOptions.request,
				});
			}
		} catch (error) {
			set('idle');
			if (isRedirect(error) && !isServer) {
				await go(error.to, error.replace ? 'replace' : 'push', {});
				return undefined;
			}
			if (!isRedirect(error))
				options.onError?.(error, { phase: 'action', routeId: leaf?.id ?? '' });
			throw error;
		}
		const data = isFailure(result) ? result.data : result;
		actionStatus = isFailure(result) ? result.status : 200;
		if (fetcher !== undefined) set('loading', data);
		else if (leaf) actionData$.set((prev) => ({ ...prev, [leaf.id]: data }));
		// A server router loads next (`handleRouterRequest`), and its loaders take the answers.
		if (isServer) for (const [key, value] of answered) prefilled.set(key, value);
		const which = submitOptions.revalidate ?? fetcher === undefined;
		if (which !== false && !isFailure(result)) {
			// Values the server returned are adopted; anything it left out reloads here.
			if (refreshed) for (const key of Object.keys(refreshed)) prefilled.set(key, refreshed[key]);
			for (const [key, value] of answered) prefilled.set(key, value);
			await revalidate(
				(m) =>
					active.includes(m) && !skipped.has(m.key) && (which === true || which.includes(m.id)),
				{ cause: 'action', formAction: to.pathname, actionResult: data },
			);
			for (const key of answered.keys()) prefilled.delete(key);
		}
		set('idle', data);
		applyTitle();
		return data;
	}

	// ---- server --------------------------------------------------------------

	async function load(): Promise<LoadResult> {
		const location = location$.get();
		let resolution = resolve(location, 'enter');
		if (isThenable(resolution)) resolution = await resolution;
		if (resolution.redirect)
			return {
				status: resolution.redirect.status,
				redirect: { to: resolution.redirect.to, status: resolution.redirect.status },
				head: {},
			};
		activate(resolution.matches, location, 'enter', false);
		matchKeys$.set(keysOf(resolution.matches));
		const waits = resolution.matches
			.map((m) => entries.get(m.key)?.data$)
			.filter((d): d is Resource<unknown> => !!d)
			.map(settled);
		const all = Promise.all(waits);
		// The render needs the route files: the critical timeout bounds data, not code.
		const files = loadFiles(resolution.matches);
		if (files.length) await Promise.all(files);
		if (options.criticalTimeoutMs !== undefined)
			await Promise.race([all, new Promise((r) => setTimeout(r, options.criticalTimeoutMs))]);
		else await all;
		let status = actionStatus >= 400 ? actionStatus : resolution.status;
		for (const m of resolution.matches) {
			const e = entries.get(m.key);
			if (e?.redirect)
				return {
					status: e.redirect.status,
					redirect: { to: e.redirect.to, status: e.redirect.status },
					head: {},
				};
			const s = e?.data$?.snapshot();
			if (s?.status === 'error')
				status = isNotFound(s.error) ? 404 : e!.errorStatus || Math.max(status, 500);
		}
		return { status, redirect: null, head: head() };
	}

	function dehydrate(): RouterDehydration {
		const out: { key: string; seed: ScopeSeed }[] = [];
		for (const m of committedMatches()) {
			const e = entries.get(m.key);
			if (e) out.push({ key: m.key, seed: e.scope.serialize() });
		}
		const actionData = actionData$.get();
		return {
			version: 1,
			href: location$.get().href,
			matches: out,
			...(Object.keys(actionData).length ? { actionData } : {}),
		};
	}

	function applyTitle(): void {
		const title = head().title;
		if (title !== undefined && !isServer && typeof document !== 'undefined') document.title = title;
	}

	function head(): HeadDescriptor {
		let title: string | undefined;
		const meta = new Map<string, Readonly<Record<string, string>>>();
		const links: Readonly<Record<string, string>>[] = [];
		for (const m of committedMatches()) {
			const fn = m.route.options.head;
			const s = entries.get(m.key)?.data$?.snapshot();
			if (!fn || (s && s.status !== 'ready')) continue;
			const h = fn({
				loaderData: s ? (s as { value: unknown }).value : undefined,
				params: m.params,
			});
			if (h.title !== undefined) title = h.title;
			for (const tag of h.meta ?? [])
				meta.set(tag['name'] ?? tag['property'] ?? tag['charset'] ?? JSON.stringify(tag), tag);
			links.push(...(h.links ?? []));
		}
		return { title, meta: [...meta.values()], links };
	}

	// ---- start -----------------------------------------------------------------

	let entering: Promise<void> | null = null;
	// A server router waits for load(), so a POST's action runs before any loader.
	if (!isServer) {
		const location = location$.get();
		const resolution = resolve(location, 'enter');
		// Until the first matches exist, RouterProvider suspends on `entering`, so
		// hydration keeps the server's DOM and a fresh mount shows no blank screen.
		// It settles when the first matches commit, which a redirect's own
		// transition may reach well after `go()` returns.
		const firstCommit = () =>
			new Promise<void>((resolve) => {
				const stop = matchKeys$.subscribe(() => {
					if (matchKeys$.get().length === 0) return;
					stop();
					resolve();
				});
			});
		if (isThenable(resolution)) {
			entering = firstCommit();
			void resolution.then((r) => {
				if (r.redirect) return go(r.redirect.to, 'replace', {});
				activate(r.matches, location, 'enter', false);
				matchKeys$.set(keysOf(r.matches));
			});
		} else if (resolution.redirect) {
			const to = resolution.redirect.to;
			entering = firstCommit();
			queueMicrotask(() => void go(to, 'replace', {}));
		} else {
			activate(resolution.matches, location, 'enter', false);
			matchKeys$.set(keysOf(resolution.matches));
		}
	}
	const unlisten = history.listen(() => {
		if (ignorePop > 0) {
			ignorePop--;
			lastIndex = history.current().index;
			return;
		}
		void go(history.current().href, 'pop', {});
	});
	let viewport: IntersectionObserver | null = null;
	const visible = new Map<Element, Href>();
	const blockers = new Set<(event: NavigationEvent) => boolean>();
	const unblockUnload = history.blockUnload?.(() =>
		[...blockers].some((b) =>
			b({ from: location$.get(), to: location$.get(), type: 'push', shallow: false }),
		),
	);

	const self: Router = {
		location$,
		matchKeys$,
		matchesOf,
		frameOf,
		navigation$,
		actionData$,
		options,
		match,
		get lastNavigation() {
			return lastNavigation;
		},
		get entering() {
			return entering;
		},
		navigate: (href, navigateOptions = {}) =>
			go(href, navigateOptions.replace ? 'replace' : 'push', navigateOptions),
		preloadWhenVisible(element, href) {
			if (typeof IntersectionObserver === 'undefined') return () => {};
			viewport ??= new IntersectionObserver((records) => {
				for (const record of records) {
					const target = visible.get(record.target);
					if (!record.isIntersecting || target === undefined) continue;
					viewport!.unobserve(record.target);
					visible.delete(record.target);
					// A failed preload is the click's to report.
					this.preloadRoute(target).catch(ignore);
				}
			});
			visible.set(element, href);
			viewport.observe(element);
			return () => {
				visible.delete(element);
				viewport?.unobserve(element);
			};
		},
		async preloadRoute(href) {
			const current = location$.get();
			const location = parse({ href, key: current.key, state: undefined }, current);
			let resolution = resolve(location, 'preload');
			if (isThenable(resolution)) resolution = await resolution;
			const matches = resolution.matches;
			const waits: Promise<unknown>[] = loadFiles(matches);
			startLoads(() => {
				for (const m of matches) {
					const shown = onScreen(m);
					const e = ensure(m, location, 'preload', shown);
					if (!e) continue;
					if (!shown) {
						const hold = m.route.options.preloadStaleTime ?? 30_000;
						if (e.preloadUntil < now()) e.loadedAt = now();
						e.preloadUntil = now() + hold;
						release(e, Math.max(hold, m.route.options.gcTime ?? 300_000));
					}
					waits.push(loaded(e));
				}
			});
			await Promise.all(waits);
		},
		invalidate(filter = {}) {
			const id =
				typeof filter.route === 'string'
					? filter.route
					: filter.route
						? byRoute.get(filter.route)?.id
						: undefined;
			return revalidate(
				(m, c) =>
					(id === undefined || m.id === id) &&
					(!filter.tags || filter.tags.some((t) => c.route.options.tags?.includes(t))) &&
					(!filter.filter || filter.filter(m)),
				{ cause: 'invalidate' },
			);
		},
		refreshAll: () => revalidate(() => true, { cause: 'invalidate' }),
		submit,
		loader$: (m) => entries.get(m.key)?.data$ ?? null,
		deferred$: (m, key) => entries.get(m.key)?.deferred.get(key) ?? null,
		fetchers$,
		searchFor: (r, location) => {
			const c = byRoute.get(r);
			return c ? searchFor(c, location) : location.search;
		},
		head,
		load,
		dehydrate,
		beforeNavigate(listener) {
			listeners.before.add(listener);
			return () => listeners.before.delete(listener);
		},
		onNavigate(listener) {
			listeners.on.add(listener);
			return () => listeners.on.delete(listener);
		},
		afterNavigate(listener) {
			listeners.after.add(listener);
			return () => listeners.after.delete(listener);
		},
		block(blocked) {
			blockers.add(blocked);
			const stop = this.beforeNavigate((event) => {
				if (blocked(event)) event.cancel();
			});
			return () => {
				blockers.delete(blocked);
				stop();
			};
		},
		committed(location) {
			if (!pendingEvent || pendingEvent.to !== location) return;
			const event = pendingEvent;
			pendingEvent = null;
			lastNavigation = event;
			staged = [];
			if (navigation$.get() !== IDLE) navigation$.set(IDLE);
			if (event.type === 'pop') restoreSnapshots(event.to.key);
			applyTitle();
			emit(listeners.after, event);
		},
		inspect: () =>
			[...new Set(entries.values())].map((e) => ({
				key: e.match.key,
				active: active.includes(e.match),
				inspection: e.scope.inspect(),
			})),
		dispose() {
			unlisten();
			unblockUnload?.();
			viewport?.disconnect();
			for (const e of new Set(entries.values())) {
				clearTimeout(e.gc);
				e.scope.dispose();
			}
			entries.clear();
			interned.clear();
			routerScope.dispose();
		},
	};
	return self;
}

// ---------------------------------------------------------------------------
// Single-flight wire format (shared with octane/router/server)
// ---------------------------------------------------------------------------

export const ROUTE_MEDIA_TYPE = 'application/x-octane-route';
export const ROUTE_KEYS_HEADER = 'X-Octane-Route-Keys';
/** At most this many on-screen loaders are refreshed in a single-flight response. */
export const SINGLE_FLIGHT_LIMIT = 8;

export interface SingleFlightResponse {
	readonly buildId?: string | undefined;
	readonly redirect?: string | undefined;
	readonly actionData?: unknown | undefined;
	readonly status: number;
	/** Fresh loader values by match key. Keys left out reload on the client. */
	readonly loaderData: Record<string, unknown> | null;
}

import {
	useRouteActionData,
	useRouteDeferred$,
	useRouteLoaderData,
	useRouteMatch,
	useRouteSearch,
} from './components.tsrx';

export {
	Form,
	Link,
	Outlet,
	RouterProvider,
	ScrollRestoration,
	useActionData,
	useBlocker,
	useDeferred$,
	useFetcher,
	useLoaderData,
	useLocation,
	useMatch,
	useMatches,
	useNavigate,
	useNavigation,
	useParams,
	useRouter,
	useScrollRestoration,
	useSearch,
	useViewTransitionState,
} from './components.tsrx';
export type { FetcherHandle, FormProps, LinkProps } from './components.tsrx';
