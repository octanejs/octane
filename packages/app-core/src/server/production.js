// @ts-check
/**
 * Production fetch-handler factory + config re-exports.
 *
 * `createHandler(manifest, deps)` is the runtime entry the generated server
 * bundle (dist/server/entry.js) calls in production. It is designed to be
 * BUNDLED: platform-agnostic (no Node imports — platform capabilities come via
 * `manifest.runtime`), and free of Vite / compiler-transform imports (which is
 * why `resolveOctaneConfig` is re-exported from resolve-config.js, not
 * config-loader.js). Its renderer config helper is dependency-free.
 *
 * The render path mirrors the DEV middleware's `handleRenderRoute`
 * (server/render-route.js) byte-for-byte in everything hydration can see —
 * the same `renderToReadableStream` engine, the same `#__octane_data` payload
 * (same keys, same order), and the same template-prefix → render-stream →
 * template-suffix assembly — so `hydrateRoot()` adopts a production response
 * exactly as it adopts a dev one. Deliberate differences: the template is the
 * BUILT dist/client/index.html (hashed hydrate script already in place, so
 * nothing is injected per-request), per-route `<link rel=stylesheet/modulepreload>`
 * tags from the client manifest join the head, and render errors produce a
 * plain 500 (no dev stack page). Both handlers use the shared route-data
 * serializer when the hydration payload shape changes.
 */

import { createRouter } from './router.js';
import { createContext, runMiddlewareChain } from './middleware.js';
import { handleRpcRequest } from './rpc.js';
import { setRequestContextSource } from './request-context.js';
import { createServerCallHost } from './server-calls.js';
import { runServerRequest } from './signal-owners.js';
import { buildRpcDescriptors } from './rpc-registry.js';
import { handleServerRoute } from './server-route.js';
import { composeHtmlStream } from './html-stream.js';
import { serializeRouteData } from './route-data.js';
import { provideRouteData } from './data-route.js';
import { loadRouterRoute } from './router-route.js';
import { beforeBodyEnd, endRoute, failRoute, routeEnding, routeSeedScripts } from '../seeds.js';
import {
	applyHydrationNonce,
	getContextNonce,
	nonceAttribute,
	prepareStreamingHydrationTemplate,
	replaceHydrationEntrySource,
	splitSsrTemplate,
	validateSsrTemplate,
} from './html-template.js';
import {
	createLayoutWrapper,
	createPropsWrapper,
	createRootBoundaryWrapper,
} from './component-wrappers.js';
export {
	createLayoutWrapper,
	createPropsWrapper,
	createRootBoundaryWrapper,
} from './component-wrappers.js';
import {
	get_component_export,
	get_route_entry_export_name,
	get_route_entry_path,
} from '../routes.js';
import { patch_global_fetch, build_rpc_lookup, is_rpc_request } from '@ripple-ts/adapter/rpc';

export { resolveOctaneConfig } from '../resolve-config.js';
export { provideRouteData } from './data-route.js';
export { loadRouterRoute } from './router-route.js';

const HEAD_MARKER = '<!--ssr-head-->';
const BODY_MARKER = '<!--ssr-body-->';
const BODY_CLOSE_TAG = /<\/body\s*>/i;

// A server integration can reload its compiled manifest repeatedly while the
// process (and global fetch) stays alive. Ripple's fetch patch is deliberately
// idempotent, so calling it again cannot replace its closed-over handler or
// async context. Keep one process-wide dispatcher instead: every new
// createHandler() updates the target while reusing the context captured by the
// first patch. Symbol.for makes this survive app-core being bundled/evaluated
// again by a dev server.
const FETCH_COORDINATOR_KEY = Symbol.for('octane.app-core.fetch-coordinator');

/**
 * @typedef {Object} FetchCoordinator
 * @property {import('@octanejs/app-core').RpcRequestOptions['asyncContext']} asyncContext
 * @property {((request: Request, platform?: unknown) => Promise<Response>) | null} handler
 */

/**
 * @param {import('@ripple-ts/adapter').RuntimePrimitives | undefined} runtime
 * @returns {FetchCoordinator | null}
 */
function getFetchCoordinator(runtime) {
	if (!runtime) return null;
	const globals =
		/** @type {typeof globalThis & { [FETCH_COORDINATOR_KEY]?: FetchCoordinator }} */ (globalThis);
	let coordinator = globals[FETCH_COORDINATOR_KEY];
	if (coordinator) return coordinator;

	const asyncContext = runtime.createAsyncContext();
	coordinator = { asyncContext, handler: null };
	// Publish before installing the dispatcher so another evaluated app-core
	// copy observes the same mutable coordinator.
	globals[FETCH_COORDINATOR_KEY] = coordinator;
	const fetchHandle = patch_global_fetch(asyncContext);
	const shared = coordinator;
	fetchHandle.set_handler((request) => {
		if (!shared.handler) {
			return Promise.resolve(new Response('Octane handler is not ready', { status: 503 }));
		}
		return shared.handler(request, shared.asyncContext.getStore()?.platform);
	});
	return coordinator;
}

/**
 * Split the immutable, validated production template around both insertion
 * markers once. Dynamic head content is then concatenated into the prepared
 * fragments without rescanning the complete template on every request.
 *
 * `splitSsrTemplate` historically revalidated after head insertion. Preserve
 * that behavior on the exceptional path where inserted content could change
 * the body-marker contract.
 *
 * @param {string} html
 * @param {boolean} [earlyHydration]
 * @returns {(headContent: string) => string[]}
 */
function prepareSsrTemplate(html, earlyHydration = false) {
	let afterShell = '';
	if (earlyHydration) {
		const prepared = prepareStreamingHydrationTemplate(html);
		html = prepared.html;
		afterShell = prepared.afterShell;
	}
	const [prefix, suffix] = splitSsrTemplate(html);
	const prefixHeadAt = prefix.indexOf(HEAD_MARKER);
	const headInPrefix = prefixHeadAt !== -1;
	const headAt = headInPrefix ? prefixHeadAt : suffix.indexOf(HEAD_MARKER);
	const headSide = headInPrefix ? prefix : suffix;
	const beforeHead = headSide.slice(0, headAt);
	const afterHead = headSide.slice(headAt + HEAD_MARKER.length);

	return (headContent) => {
		const nextPrefix = headInPrefix ? beforeHead + headContent + afterHead : prefix;
		const nextSuffix = headInPrefix ? suffix : beforeHead + headContent + afterHead;
		if (headContent.includes(BODY_MARKER) || BODY_CLOSE_TAG.test(headContent)) {
			return [...splitSsrTemplate(nextPrefix + BODY_MARKER + nextSuffix), afterShell];
		}
		return [nextPrefix, nextSuffix, afterShell];
	};
}

/**
 * @typedef {import('@octanejs/app-core').RenderRoute} RenderRoute
 * @typedef {import('@octanejs/app-core').RouterRoute} RouterRoute
 * @typedef {import('@octanejs/app-core').Middleware} Middleware
 * @typedef {import('@octanejs/app-core').Context} Context
 */
/**
@import { ServerManifest, HandlerOptions, ClientAssetEntry } from '../../types/production.d.ts'
 */

/**
 * @typedef {Object} PreparedRenderRoute
 * @property {number | undefined} index
 * @property {string | undefined} assetHead
 */

/**
 * Index the production manifest once, matching the router's handler-lifetime
 * snapshot. Integrations create a new handler when replacing that manifest.
 * Asset tags are populated lazily on the first request for each route, avoiding
 * both repeated assembly on hot routes and eager work for routes an isolate may
 * never serve.
 *
 * @param {import('@octanejs/app-core').Route[]} routes
 * @returns {Map<RenderRoute | RouterRoute, PreparedRenderRoute>}
 */
function prepareRenderRoutes(routes) {
	/** @type {Map<RenderRoute | RouterRoute, PreparedRenderRoute>} */
	const prepared = new Map();
	let index = 0;
	for (const route of routes) {
		if (route.type === 'router') prepared.set(route, { index: undefined, assetHead: undefined });
		if (route.type !== 'render') continue;
		// Preserve Array#indexOf semantics if a caller reuses one route object.
		if (!prepared.has(route)) prepared.set(route, { index, assetHead: undefined });
		index++;
	}
	return prepared;
}

/**
 * Freeze the client-build lookup behind the renderer's narrow per-boundary
 * resolver. Request renders can then join immutable asset identity with their
 * own encoded captures without consulting global mutable state.
 *
 * @param {ServerManifest['independentHydration']} manifest
 * @returns {import('octane/server').RenderOptions['independentHydration'] | undefined}
 */
function prepareIndependentHydration(manifest) {
	if (manifest == null) return undefined;
	if (
		manifest.version !== 1 ||
		typeof manifest.buildId !== 'string' ||
		manifest.buildId.length === 0 ||
		manifest.widgets === null ||
		typeof manifest.widgets !== 'object' ||
		Array.isArray(manifest.widgets)
	) {
		throw new TypeError('Invalid independent Hydrate build manifest.');
	}
	return Object.freeze({
		buildId: manifest.buildId,
		resolve(boundaryId) {
			const entry = manifest.widgets[boundaryId];
			if (
				entry === null ||
				typeof entry !== 'object' ||
				entry.version !== 1 ||
				entry.boundaryId !== boundaryId ||
				typeof entry.moduleId !== 'string' ||
				!Array.isArray(entry.styles) ||
				!entry.styles.every((style) => typeof style === 'string') ||
				entry.parentDependencies !== false
			) {
				return undefined;
			}
			return { moduleId: entry.moduleId, styles: entry.styles };
		},
	});
}

/**
 * Snapshot completed build authority once per handler, never from request data.
 * Legacy custom handlers without a client build retain their existing path.
 * @param {ServerManifest} manifest
 * @returns {import('@octanejs/app-core/production').ClientBuildManifest | undefined}
 */
function prepareClientBuild(manifest) {
	const build = manifest.clientBuild;
	if (build == null) return undefined;
	if (
		build.version !== 1 ||
		typeof build.buildId !== 'string' ||
		build.buildId.length === 0 ||
		(build.mode !== 'production' && build.mode !== 'development') ||
		typeof build.capabilities?.independentHydration !== 'boolean'
	) {
		throw new TypeError('Invalid completed client build metadata.');
	}
	if (
		(manifest.independentHydration != null &&
			manifest.independentHydration.buildId !== build.buildId) ||
		(build.capabilities.independentHydration && manifest.independentHydration == null) ||
		(!build.capabilities.independentHydration &&
			manifest.independentHydration != null &&
			Object.keys(manifest.independentHydration.widgets).length !== 0)
	) {
		throw new Error('Independent Hydrate metadata does not match the completed client build.');
	}
	return Object.freeze({
		version: 1,
		buildId: build.buildId,
		mode: build.mode,
		capabilities: Object.freeze({ independentHydration: build.capabilities.independentHydration }),
	});
}

/**
 * The normalized no-nonce template and its prepared splits, for one bootstrap.
 * @param {string} template
 */
function createTemplateSet(template) {
	const normalized = applyHydrationNonce(template, null);
	/** @type {ReturnType<typeof prepareSsrTemplate> | undefined} */
	let early;
	return {
		template,
		split: prepareSsrTemplate(normalized),
		early: () => (early ??= prepareSsrTemplate(normalized, true)),
	};
}

/**
 * @param {ServerManifest} manifest
 * @param {RenderRoute | RouterRoute} route
 * @param {string | undefined} entryPath The page module, or a router route's `routes` module
 * @returns {string}
 */
function prepareRouteAssetHead(manifest, route, entryPath) {
	/** @type {string[]} */
	const tags = [];
	const clientAssets = manifest.clientAssets;
	if (clientAssets) {
		/** @type {Set<string>} */
		const stylesheets = new Set();
		for (const modulePath of [
			entryPath,
			route.type === 'render' ? route.layout : undefined,
			manifest.rootBoundary?.pending ? manifest.rootBoundaryEntries?.pending?.path : undefined,
			manifest.rootBoundary?.catch ? manifest.rootBoundaryEntries?.catch?.path : undefined,
		]) {
			if (!modulePath) continue;
			for (const cssFile of clientAssets[modulePath]?.css ?? []) {
				if (stylesheets.has(cssFile)) continue;
				stylesheets.add(cssFile);
				tags.push(`<link rel="stylesheet" href="/${cssFile}">`);
			}
		}
	}
	// Only the page chunk was already eager; do not promote layout, fallback,
	// or island JavaScript while making their server-rendered CSS available.
	// An islands-only route never loads its page chunk at all.
	const entryAssets =
		entryPath && route.hydrate !== 'islands' ? clientAssets?.[entryPath] : undefined;
	if (entryAssets?.js) {
		tags.push(`<link rel="modulepreload" href="/${entryAssets.js}">`);
	}
	return tags.join('\n');
}

/**
 * Create the production request handler from a manifest.
 *
 * The returned function is a standard Web `fetch`-style handler:
 * `(request: Request, platform?: unknown) => Promise<Response>` — the generated
 * server entry boots it behind the adapter's `serve()` (or the built-in Node
 * server), and serverless wrappers import it directly. Integrations can expose
 * request-scoped platform bindings to middleware and routes via the optional
 * second argument.
 *
 * @param {ServerManifest} manifest
 * @param {HandlerOptions} deps
 * @returns {(request: Request, platform?: unknown) => Promise<Response>}
 */
export function createHandler(manifest, deps) {
	const { renderToReadableStream, prerender, htmlTemplate, executeServerFunction } = deps;
	const router = createRouter(manifest.routes);
	const preparedRenderRoutes = prepareRenderRoutes(manifest.routes);
	const globalMiddlewares = manifest.middlewares ?? [];
	const trustProxy = manifest.trustProxy ?? false;
	const rpcPolicy = manifest.rpc;
	const runtime = manifest.runtime;
	const independentHydration = prepareIndependentHydration(manifest.independentHydration);
	const clientBuild = prepareClientBuild(manifest);
	validateSsrTemplate(htmlTemplate);
	// Also pin the built-template contract up front. The marker is emitted by
	// the integration's HTML transform and survives source hashing. Prepare the
	// normalized no-nonce template once: this is the common request path, and its
	// static fragments are identical for every request handled by this manifest.
	const fullTemplate = createTemplateSet(htmlTemplate);
	// An islands-only route serves the same document with the renderer-free
	// entry, so its shell's JavaScript is never requested.
	const islandsTemplate = manifest.routes.some(
		(route) => route.type === 'render' && route.hydrate === 'islands',
	)
		? createTemplateSet(
				replaceHydrationEntrySource(
					htmlTemplate,
					manifest.islandsEntry ??
						(() => {
							throw new Error(
								"[octane] RenderRoute hydrate: 'islands' requires a client build with an islands entry.",
							);
						})(),
				),
			)
		: null;

	// RPC lookup for statically imported `module server` functions
	// (compiler hash → server function).
	const rpcLookup =
		manifest.rpcModules && runtime ? build_rpc_lookup(manifest.rpcModules, runtime.hash) : null;
	const rpcDescriptors =
		manifest.rpcModules && runtime ? buildRpcDescriptors(manifest.rpcModules, runtime.hash) : null;

	// Request-scoped async context + same-origin fetch short-circuit: fetch()
	// during SSR that resolves to this origin routes through the handler
	// in-process instead of a network round-trip.
	const fetchCoordinator = getFetchCoordinator(runtime);
	const asyncContext = fetchCoordinator?.asyncContext;

	const handler = async function handler(
		/** @type {Request} */ request,
		/** @type {unknown} */ platform = undefined,
	) {
		const url = new URL(request.url);
		const method = request.method;

		if (is_rpc_request(url.pathname)) {
			if (!rpcLookup || !asyncContext) {
				return new Response(JSON.stringify({ error: 'RPC is not configured' }), {
					status: 404,
					headers: { 'Content-Type': 'application/json' },
				});
			}
			return handleRpcRequest(request, {
				resolveFunction(/** @type {string} */ hash) {
					const entry = rpcLookup.get(hash);
					if (!entry) return null;
					const fn = entry.serverObj[entry.funcName];
					return typeof fn === 'function' ? fn : null;
				},
				describeFunction(/** @type {string} */ hash) {
					return rpcDescriptors?.get(hash) ?? null;
				},
				executeServerFunction,
				streamServerFunction: deps.streamServerFunction,
				batchServerFunctions: deps.batchServerFunctions,
				signalOwners: deps.signalOwners,
				resultLimits: rpcPolicy?.resultLimits,
				asyncContext,
				trustProxy,
				middlewares: globalMiddlewares,
				allowedOrigins: rpcPolicy?.allowedOrigins,
				maxBodyBytes: rpcPolicy?.maxBodyBytes,
				platform,
			});
		}

		let match;
		try {
			match = router.match(method, url.pathname);
		} catch {
			// A route parameter with a malformed percent escape cannot be decoded.
			return new Response('Bad Request', { status: 400 });
		}
		if (!match) {
			// Static assets never reach here (the static layer — the built-in Node
			// server, or the platform's file serving — runs first); an app with a
			// catch-all RenderRoute matches everything else, so this is only hit
			// when no catch-all exists.
			return new Response('Not Found', { status: 404 });
		}

		const context = createContext(request, match.params, platform);
		if (clientBuild != null) Object.defineProperty(context, 'clientBuild', { value: clientBuild });
		if (manifest.clientAssets != null)
			Object.defineProperty(context, 'clientAssets', { value: manifest.clientAssets });
		const run = async () => {
			try {
				const route = match.route;
				if (route.type === 'server') {
					return await handleServerRoute(route, context, globalMiddlewares);
				}
				return await runMiddlewareChain(
					context,
					globalMiddlewares,
					route.before ?? [],
					async () => renderRoute(route, context),
					[],
				);
			} catch (error) {
				failRoute(context);
				console.error('[octane] Request error:', error);
				return new Response('Internal Server Error', { status: 500 });
			}
		};
		if (!asyncContext) return run();
		setRequestContextSource(asyncContext);
		const origin = url.origin;
		return runServerRequest(
			asyncContext,
			{
				origin,
				platform,
				context,
				serverCallHost: createServerCallHost(context, {
					asyncContext,
					middlewares: globalMiddlewares,
					origin,
				}),
			},
			deps.signalOwners,
			run,
		);
	};

	if (fetchCoordinator) fetchCoordinator.handler = handler;

	/**
	 * Render a RenderRoute or RouterRoute — the production twin of dev's
	 * `handleRenderRoute`.
	 *
	 * @param {RenderRoute | RouterRoute} route
	 * @param {Context} context
	 * @returns {Promise<Response>}
	 */
	async function renderRoute(route, context) {
		const preparedRoute = preparedRenderRoutes.get(route);
		// Identical props to dev: `{ params, url }`, url origin-free so the client
		// re-renders the exact string.
		const requestUrl = context.url.pathname + context.url.search;
		const nonce = getContextNonce(context);
		/** @type {string | undefined} */
		let entryPath;
		/** @type {string | undefined} */
		let exportName;
		let RootComponent;
		let status;
		let routerHead = '';
		/** @type {(() => string) | null} */
		let routerScriptFn = null;
		if (route.type === 'router') {
			entryPath = route.routes;
			const routerServer = deps.router;
			const module = manifest.components[entryPath];
			if (!routerServer || !module) {
				throw new Error(`Route module ${entryPath} not found for route ${route.path}`);
			}
			const loaded = await loadRouterRoute(routerServer, module, route, context, {
				buildId: clientBuild?.buildId,
				nonce: nonce ?? undefined,
				trustProxy,
				allowedOrigins: rpcPolicy?.allowedOrigins ?? [],
			});
			if (loaded instanceof Response) return loaded;
			RootComponent = createPropsWrapper(/** @type {any} */ (routerServer.RouterProvider), {
				router: loaded.router,
			});
			status = loaded.status;
			routerHead = loaded.head;
			routerScriptFn = () =>
				routerServer.routerScript(loaded.router, { nonce: nonce ?? undefined });
		} else {
			entryPath = get_route_entry_path(route.entry);
			exportName = get_route_entry_export_name(route.entry);
			const PageComponent = entryPath
				? get_component_export(manifest.components[entryPath] ?? {}, exportName)
				: null;
			if (!PageComponent) {
				throw new Error(`Component not found for route ${route.path}`);
			}
			const pageProps = { params: context.params, url: requestUrl, state: context.state };
			if (route.layout) {
				const LayoutComponent = get_component_export(
					manifest.layouts[route.layout] ?? {},
					undefined,
				);
				if (!LayoutComponent) {
					throw new Error(`No layout component found for ${route.layout}`);
				}
				RootComponent = createLayoutWrapper(
					/** @type {any} */ (LayoutComponent),
					/** @type {any} */ (PageComponent),
					pageProps,
				);
			} else {
				RootComponent = createPropsWrapper(/** @type {any} */ (PageComponent), pageProps);
			}
			status = route.status ?? 200;
		}
		RootComponent = createRootBoundaryWrapper(
			RootComponent,
			{
				pending: manifest.rootBoundary?.pending ?? null,
				catch: manifest.rootBoundary?.catch ?? null,
			},
			deps,
		);
		RootComponent = provideRouteData(context, manifest.data, RootComponent);

		// Share payload ordering and script escaping with the dev handler.
		const streamedSignals =
			clientBuild == null
				? undefined
				: {
						buildId: clientBuild.buildId,
						documentId: crypto.randomUUID(),
					};
		const routeData = serializeRouteData({
			entry: route.type === 'render' ? entryPath : undefined,
			router: route.type === 'router' ? entryPath : undefined,
			exportName: exportName ?? null,
			layout: (route.type === 'render' && route.layout) || null,
			routeIndex: preparedRoute?.index,
			params: context.params,
			url: requestUrl,
			preHydrate: manifest.preHydrate ?? null,
			data: manifest.data?.path ?? null,
			rootBoundary: manifest.rootBoundaryEntries ?? { pending: null, catch: null },
			clientBuild,
			streamedSignals,
		});
		const dataScript = `<script id="__octane_data" type="application/json"${nonceAttribute(nonce)}>${routeData}</script>`;

		// The page, layout, and configured root fallbacks can all contribute
		// server HTML before hydration. Their asset records also include CSS for
		// deferred Hydrate descendants, whose JavaScript must remain lazy. Keep
		// page CSS first, preserve each record's order, and link shared files once.
		let assetHead = preparedRoute?.assetHead;
		if (assetHead === undefined) {
			assetHead = prepareRouteAssetHead(manifest, route, entryPath);
			if (preparedRoute) preparedRoute.assetHead = assetHead;
		}
		const headContent =
			(assetHead === '' ? dataScript : assetHead + '\n' + dataScript) + routerHead;
		const templates =
			route.hydrate === 'islands' ? (islandsTemplate ?? fullTemplate) : fullTemplate;
		const noncedTemplate = nonce === null ? null : applyHydrationNonce(templates.template, nonce);

		const headers = { 'Content-Type': 'text/html; charset=utf-8' };

		// `headChannel: 'separate'` below: this handler renders the ROUTE into the
		// template's `<div id="root">`, not a document, so core's default fold has
		// no `</head>` to target and would prepend hoisted `<title>`/`<meta>`/
		// `<link>` into the body, where a title loses to the template's and a
		// canonical or description is ignored. Splicing at `<!--ssr-head-->`
		// instead is also what makes hydration's `document.head` adoption find the
		// ownership markers rather than creating duplicates.
		//
		// The replacement is a FUNCTION, not a string: a string replacement makes
		// `$&`, `` $` ``, `$'` and `$1` in the inserted text expand against the
		// match, and this text now carries author-controlled metadata as well as
		// the serialized route data.
		/** @param {string} hoistedHead @param {boolean} [earlyHydration] */
		const splitAroundBody = (hoistedHead, earlyHydration = false) => {
			const completeHead = headContent + hoistedHead;
			if (noncedTemplate !== null)
				return prepareSsrTemplate(noncedTemplate, earlyHydration)(completeHead);
			return (earlyHydration ? templates.early() : templates.split)(completeHead);
		};

		if (manifest.render === 'buffered') {
			// Await-everything fallback (`prerender` from octane/static): no
			// streaming, one document. The deduped scoped-style tags lead the body
			// markup inside #root — the same position they hold in the streamed
			// shell — so hydrateRoot's leading-style skip applies unchanged.
			const {
				html: body,
				css,
				head,
			} = await prerender(RootComponent, undefined, {
				nonce: nonce ?? undefined,
				headChannel: 'separate',
				...(streamedSignals === undefined ? {} : { streamedSignals }),
				...(independentHydration === undefined ? {} : { independentHydration }),
				signal: context.request.signal,
				onError(/** @type {unknown} */ error) {
					console.error('[octane] SSR render error:', error);
				},
			});
			const [prefix, suffix] = splitAroundBody(head ?? '');
			const routerScriptHtml = routerScriptFn ? routerScriptFn() : '';
			const seeds = await routeSeedScripts(context, nonceAttribute(nonce));
			endRoute(context);
			return new Response(prefix + css + body + beforeBodyEnd(suffix, routerScriptHtml + seeds), {
				status,
				headers,
			});
		}

		// Streaming (default): shell flushes at first await, suspense segments
		// stream out-of-order behind it — identical to dev.
		let hoistedHead = '';
		let earlyHydration = clientBuild?.capabilities.independentHydration === true;
		/** @type {ReadableStream<Uint8Array>} */
		const renderStream = await renderToReadableStream(RootComponent, undefined, {
			onEarlyHydrationReady() {
				earlyHydration = true;
			},
			nonce: nonce ?? undefined,
			headChannel: 'separate',
			...(streamedSignals === undefined ? {} : { streamedSignals }),
			...(independentHydration === undefined ? {} : { independentHydration }),
			// Fires before the shell is written, so the metadata is in hand before
			// the template prefix (which carries `<head>`) is composed below.
			onHeadReady(/** @type {string} */ head) {
				hoistedHead = head;
			},
			signal: context.request.signal,
			onError(/** @type {unknown} */ error) {
				console.error('[octane] SSR render error:', error);
			},
		});

		const [prefix, suffix, afterShell] = splitAroundBody(hoistedHead, earlyHydration);
		const ending = routeEnding(context, nonceAttribute(nonce));
		const body = composeHtmlStream(
			prefix,
			renderStream,
			suffix,
			afterShell,
			routerScriptFn
				? { ...ending, tail: (s) => ending.tail(beforeBodyEnd(s, routerScriptFn())) }
				: ending,
		);

		return new Response(body, { status, headers });
	}

	return handler;
}
