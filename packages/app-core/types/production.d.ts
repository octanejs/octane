import type { RuntimePrimitives } from '@ripple-ts/adapter';
import type {
	Route,
	Middleware,
	OctaneConfigOptions,
	ResolvedOctaneConfig,
	Component,
} from '@octanejs/app-core';
import type { RenderResult, StreamOptions, RenderOptions } from 'octane/server';

export function resolveOctaneConfig(
	raw: OctaneConfigOptions | ResolvedOctaneConfig,
	options?: { requireAdapter?: boolean },
): ResolvedOctaneConfig;

export interface ClientAssetEntry {
	/** Path to the built JS file (relative to the client output dir) */
	js: string;
	/** Paths to the built CSS files (relative to the client output dir) */
	css: string[];
}

export interface IndependentHydrationBuildEntry {
	readonly version: 1;
	readonly boundaryId: string;
	readonly moduleId: string;
	readonly exportName: string;
	readonly captureSchema: readonly { readonly name: string; readonly type: 'json' }[];
	readonly hookSeed: number;
	readonly idSeed: number;
	readonly signalSites: readonly string[];
	readonly styles: readonly string[];
	readonly parentDependencies: false;
}

export interface IndependentHydrationBuildManifest {
	readonly version: 1;
	readonly buildId: string;
	readonly widgets: Readonly<Record<string, IndependentHydrationBuildEntry>>;
}

/** Identity embedded in the executing client entry before its assets are hashed. */
export interface ClientBuildManifest {
	readonly version: 1;
	readonly buildId: string;
	readonly mode: 'production' | 'development';
	readonly capabilities: { readonly independentHydration: boolean };
}

export interface ServerManifest {
	routes: Route[];
	/**
	 * RenderRoute entry module path → module namespace (export picked per-route),
	 * and each RouterRoute's `routes` module path → its namespace.
	 */
	components: Record<string, Record<string, unknown>>;
	/** Layout module path → module namespace */
	layouts: Record<string, Record<string, unknown>>;
	middlewares: Middleware[];
	/** Trust X-Forwarded-Proto/Host when deriving the request origin */
	trustProxy?: boolean;
	/** Validated `module server` origin and body-size policy. */
	rpc?: Partial<ResolvedOctaneConfig['server']['rpc']>;
	/** 'streaming' (default) renders via renderToReadableStream; 'buffered' awaits everything via prerender */
	render?: 'streaming' | 'buffered';
	/** Resolved server-compiled global boundary components. */
	rootBoundary?: {
		pending?: Component | null;
		catch?: Component<{ error: unknown; reset: () => void }> | null;
	};
	/** Import descriptors serialized to the client hydration payload. */
	rootBoundaryEntries?: {
		pending: { path: string; exportName: string | null } | null;
		catch: { path: string; exportName: string | null } | null;
	};
	/** config `router.preHydrate`, serialized into #__octane_data for the client entry */
	preHydrate?: string | null;
	/** The config's `data` module, opened per request, and the root it renders routes inside. */
	data?: RouteDataEntry | null;
	/** Map of entry path → `module server` namespace for RPC support */
	rpcModules?: Record<string, Record<string, Function>>;
	/** Platform primitives (adapter's, or the generated entry's Node defaults) */
	runtime?: RuntimePrimitives;
	/** Route entry module path → built client asset paths (preload tags) */
	clientAssets?: Record<string, ClientAssetEntry>;
	/** Completed client-compilation identity used by automatic signal hydration. */
	clientBuild?: ClientBuildManifest | null;
	/** Client-build records used to complete strict independent Hydrate sidecars. */
	independentHydration?: IndependentHydrationBuildManifest | null;
	/**
	 * Template URL of the renderer-free bootstrap that replaces the hydration entry
	 * for `hydrate: 'islands'` routes. Required when any route opts in.
	 */
	islandsEntry?: string | null;
}

export interface HandlerOptions {
	/** `renderToReadableStream` from 'octane/server' (the streaming engine dev SSR uses) */
	renderToReadableStream: (
		component: Function,
		props?: unknown,
		options?: StreamOptions,
	) => Promise<ReadableStream<Uint8Array>>;
	/** `prerender` from 'octane/static' (the buffered await-everything fallback) */
	prerender: (
		component: Function,
		props?: unknown,
		options?: RenderOptions,
	) => Promise<RenderResult>;
	/** The BUILT dist client index.html (moved to dist/server by the build) */
	htmlTemplate: string;
	/** RPC executor from 'octane/server' */
	executeServerFunction: (
		fn: Function,
		body: string,
		context?: import('octane/server').ServerCallContext,
	) => Promise<string>;
	/** Optional streamed RPC executor from 'octane/server'. */
	streamServerFunction?: import('@octanejs/app-core').RpcRequestOptions['streamServerFunction'];
	batchServerFunctions?: import('@octanejs/app-core').RpcRequestOptions['batchServerFunctions'];
	signalOwners?: import('@octanejs/app-core').SignalRequestHooks;
	/** Boundary primitives from 'octane/server'. */
	Suspense: Component;
	ErrorBoundary: Component;
	createElement: Function;
	/** 'octane/router/server', from the app's module graph. Required when a RouterRoute exists. */
	router?: typeof import('octane/router/server');
}

/**
 * Production fetch-handler factory. Mirrors the dev middleware's render path
 * byte-for-byte in everything hydration can see. Repeated calls in one process
 * refresh the same-origin fetch dispatcher, so a dev server can replace a
 * hot-reloaded manifest without retaining the first handler.
 */
export function createHandler(
	manifest: ServerManifest,
	options: HandlerOptions,
): (request: Request, platform?: unknown) => Promise<Response>;

export function createPropsWrapper(Page: Component, pageProps: Record<string, unknown>): Component;
export function createLayoutWrapper(
	Layout: Component,
	Page: Component,
	pageProps: Record<string, unknown>,
): Component;
export function createRootBoundaryWrapper(
	Content: Component,
	boundary: { pending?: Component | null; catch?: Component | null },
	runtime: { Suspense: Component; ErrorBoundary: Component; createElement: Function },
): Component;

export interface RouteDataEntry {
	/** The module's project-root ID, serialized for the client entry. */
	path: string;
	open: import('@octanejs/app-core').RouteDataOpener;
	/** `DataRoot` from `@octanejs/app-core/data-root`, compiled for the server. */
	Root: Component<{ store: import('@octanejs/app-core').RouteDataStore; children?: unknown }>;
}

/** Render a route inside the config's `data` store, opened for this request and seeded once it has rendered. */
export function provideRouteData(
	context: import('@octanejs/app-core').Context,
	data: RouteDataEntry | null | undefined,
	Root: Component,
): Component;

/**
 * Serve a RouterRoute's route tree for one request: answer a POST (a native
 * form's 303 or a single-flight body), forbid a cross-origin one, and return
 * `load()`'s redirect. Otherwise return the router to render, `load()`'s
 * status, and the head HTML (`<title>`/`<meta>`/`<link>`). The caller renders
 * `routerScript(router)` after the app HTML so `dehydrate()` captures scope
 * state that settles during the render. The router is disposed when the route
 * ends.
 */
export function loadRouterRoute(
	server: typeof import('octane/router/server'),
	module: Record<string, unknown>,
	route: import('@octanejs/app-core').RouterRoute,
	context: import('@octanejs/app-core').Context,
	options: {
		buildId?: string;
		nonce?: string;
		trustProxy: boolean;
		allowedOrigins: readonly string[];
	},
): Promise<Response | { router: import('octane/router').Router; status: number; head: string }>;
