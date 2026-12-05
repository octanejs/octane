// @ts-check
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createRpcRegistry } from '@octanejs/app-core';
import { createRequire } from 'node:module';
import { beforeBodyEnd, composeHtmlStream, endRoute, routeEnding } from './html-stream.js';
import {
	getContextNonce,
	injectHydrationEntry,
	nonceAttribute,
	prepareStreamingHydrationTemplate,
	serializeRouteData,
	splitSsrTemplate,
} from './html-template.js';
import {
	createLayoutWrapper,
	createPropsWrapper,
	createRootBoundaryWrapper,
	provideRouteData,
} from './component-wrappers.js';
import { loadRouterRoute } from './production.js';
import {
	get_component_export,
	get_route_entry_export_name,
	get_route_entry_path,
} from '../routes.js';

/** App-core's `DataRoot`, compiled for the server through Vite's SSR loader. */
const DATA_ROOT_MODULE = createRequire(import.meta.url).resolve('@octanejs/app-core/data-root');

/**
 * @typedef {import('@octanejs/vite-plugin').Context} Context
 * @typedef {import('@octanejs/vite-plugin').RenderRoute} RenderRoute
 * @typedef {import('@octanejs/vite-plugin').RouterRoute} RouterRoute
 * @typedef {import('@octanejs/vite-plugin').ResolvedOctaneConfig} ResolvedOctaneConfig
 * @typedef {import('vite').ViteDevServer} ViteDevServer
 */

/**
 * Handle SSR rendering for a RenderRoute (dev) — STREAMING.
 *
 * The render uses octane's `renderToReadableStream` (octane/server): the shell
 * (with `@pending` fallbacks for anything still suspended) flushes as soon as
 * it is ready, and each suspense boundary streams later as a hidden segment +
 * an inline `$OCTRC` swap script, so a slow `use(thenable)` no longer blocks
 * TTFB the way the old buffered `prerender` did. Consequences of streaming:
 *
 *   - Scoped CSS rides the STREAM (the shell emits its deduped
 *     `<style data-octane>` tags ahead of the body markup, per-wave styles ride
 *     their segment chunk), so styles are not spliced into `<!--ssr-head-->`.
 *     That marker receives the hydration data script and the shell's hoisted
 *     `<title>`/`<meta>`/`<link>` (see `headChannel` below). `hydrateRoot()`
 *     skips the shell's leading style tags when adopting.
 *   - A render error BEFORE the shell completes still produces the dev 500
 *     page (`renderToReadableStream` rejects on shell errors). An error AFTER
 *     the shell (a rejected `use(thenable)` with no `@catch`) can't change the
 *     status — the stream ends with `$OCTRX` markers and hydration
 *     client-renders the affected boundaries.
 */

const CSS_REQUEST = /\.(?:css|less|sass|scss|styl|stylus|pcss|postcss|sss)(?:$|\?)/;

/** @param {string} value */
function escapeAttribute(value) {
	return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * Stylesheets imported anywhere in the already-loaded SSR graph of the shell.
 * @param {ViteDevServer} vite
 * @param {Array<string | undefined>} roots
 * @returns {string[]}
 */
function collectDevStylesheets(vite, roots) {
	const graph = vite.environments?.ssr?.moduleGraph ?? vite.moduleGraph;
	/** @type {Set<string>} */
	const styles = new Set();
	const seen = new Set();
	/** @param {any} module */
	const visit = (module) => {
		if (!module || seen.has(module)) return;
		seen.add(module);
		if (typeof module.url === 'string' && CSS_REQUEST.test(module.url)) {
			styles.add(module.url);
			return;
		}
		for (const imported of module.importedModules ?? []) visit(imported);
	};
	for (const root of roots) {
		if (!root) continue;
		const file = join(vite.config.root, root.startsWith('/') ? `.${root}` : root);
		for (const module of graph.getModulesByFile(file) ?? []) visit(module);
	}
	return [...styles];
}

/** @type {WeakMap<ViteDevServer, Set<string>>} */
const reportedShellWitnesses = new WeakMap();

/**
 * An islands-only route's shell never loads in the browser. The build checks
 * its source; this checks what a dev render actually reached outside the
 * route's independent islands, through aliases, helpers, and packages the
 * source check cannot follow, and warns once per construct and site.
 *
 * @param {ViteDevServer} vite
 * @param {RenderRoute} route
 * @returns {NonNullable<import('octane/server').RenderOptions['shellWitness']>}
 */
function createShellWitnessReporter(vite, route) {
	const seen = reportedShellWitnesses.get(vite) ?? new Set();
	reportedShellWitnesses.set(vite, seen);
	return (witness) => {
		const at = witness.location
			? ` at ${witness.location}`
			: witness.component
				? ` in ${witness.component}`
				: '';
		const on = witness.tag ? ` on <${witness.tag}>` : '';
		const what =
			witness.kind === 'effect'
				? `${witness.name}()${at}`
				: witness.kind === 'signal'
					? `a live signal binding${on}${at}`
					: witness.kind === 'control'
						? `a controlled "${witness.name}"${on}${at}`
						: `${JSON.stringify(witness.name)}${on}${at}`;
		const message =
			`[@octanejs/vite-plugin] RenderRoute ${JSON.stringify(route.path)} uses hydrate: 'islands', ` +
			`but its shell rendered ${what} outside an independent <Hydrate>. The shell's code never ` +
			'loads in the browser, so this never runs there; move it into an independent island.';
		if (seen.has(message)) return;
		seen.add(message);
		vite.config.logger.warn(message, { timestamp: true });
	};
}

/**
 * @param {RenderRoute | RouterRoute} route
 * @param {Context} context
 * @param {ViteDevServer} vite
 * @param {ResolvedOctaneConfig} [octaneConfig]
 * @param {import('octane/server').RenderOptions['independentHydration']} [independentHydration]
 * @param {() => import('@octanejs/app-core/production').ClientBuildManifest} [getClientBuild]
 * @returns {Promise<Response>}
 */
export async function handleRenderRoute(
	route,
	context,
	vite,
	octaneConfig,
	independentHydration,
	getClientBuild,
) {
	try {
		// Initialize so the server can register RPC functions from `module server`
		// declarations during SSR module loading (renderer-agnostic; harmless when
		// the app uses no RPC).
		if (!(/** @type {any} */ (globalThis).rpc_modules)) {
			/** @type {any} */ (globalThis).rpc_modules = createRpcRegistry();
		}

		// Load the octane streaming renderer. The wrappers call components
		// directly (no ssrComponent injection — the root must NOT be
		// marker-wrapped).
		const serverRuntime = await vite.ssrLoadModule('octane/server');
		const { renderToReadableStream } = serverRuntime;

		let RootComponent;
		const requestUrl = context.url.pathname + context.url.search;
		const nonce = getContextNonce(context);
		/** @type {string | undefined} */
		let entryPath;
		let status;
		let routerHead = '';
		/** @type {(() => string) | null} */
		let routerScriptFn = null;
		if (route.type === 'router') {
			// The route tree, its router, and the app share one SSR module graph.
			entryPath = route.routes;
			const routerServer = await vite.ssrLoadModule('octane/router/server');
			const loaded = await loadRouterRoute(
				/** @type {any} */ (routerServer),
				await vite.ssrLoadModule(entryPath),
				route,
				context,
				{
					buildId: getClientBuild?.().buildId,
					nonce: nonce ?? undefined,
					trustProxy: octaneConfig?.server.trustProxy ?? false,
					allowedOrigins: octaneConfig?.server.rpc.allowedOrigins ?? [],
				},
			);
			if (loaded instanceof Response) return loaded;
			RootComponent = createPropsWrapper(routerServer.RouterProvider, { router: loaded.router });
			status = loaded.status;
			routerHead = loaded.head;
			routerScriptFn = () =>
				routerServer.routerScript(loaded.router, { nonce: nonce ?? undefined });
		} else {
			// Load the page component (compiled in server mode by octane()).
			entryPath = get_route_entry_path(route.entry);
			const pageModule = await vite.ssrLoadModule(/** @type {string} */ (entryPath));
			const PageComponent = get_component_export(
				pageModule,
				get_route_entry_export_name(route.entry),
			);

			if (!PageComponent) {
				throw new Error(`No component found for route ${route.path}`);
			}

			// Build the component tree (with optional layout). Every RenderRoute
			// component receives the request `url` (pathname + search — origin-free so
			// the identical string re-renders on the client) alongside its `params`,
			// so an app-level router can match without baking the URL into per-route
			// entry exports.
			const pageProps = { params: context.params, url: requestUrl, state: context.state };

			if (route.layout) {
				const layoutModule = await vite.ssrLoadModule(route.layout);
				const LayoutComponent = get_component_export(layoutModule, undefined);

				if (!LayoutComponent) {
					throw new Error(`No default export found in ${route.layout}`);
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

		const pendingEntry = octaneConfig?.rootBoundary.pending;
		const catchEntry = octaneConfig?.rootBoundary.catch;
		const PendingComponent = await loadBoundaryComponent(vite, pendingEntry, 'pending');
		const CatchComponent = await loadBoundaryComponent(vite, catchEntry, 'catch');
		RootComponent = createRootBoundaryWrapper(
			RootComponent,
			{ pending: PendingComponent, catch: CatchComponent },
			/** @type {any} */ (serverRuntime),
		);
		const dataPath = octaneConfig?.data;
		if (dataPath) {
			const dataModule = await vite.ssrLoadModule(dataPath);
			const { DataRoot } = await vite.ssrLoadModule(DATA_ROOT_MODULE);
			RootComponent = provideRouteData(
				context,
				{ path: dataPath, open: dataModule.default, Root: DataRoot },
				RootComponent,
			);
		}
		// Discovery runs while loading the page/layout above. Snapshot capability
		// afterwards; its live registry also resolves widgets compiled lazily later.
		const clientBuild = getClientBuild?.();
		const streamedSignals =
			clientBuild === undefined
				? undefined
				: { buildId: clientBuild.buildId, documentId: randomUUID() };

		// Build head content with hydration data. The client entry is CONFIG-FREE
		// (importing octane.config.ts into the browser would drag the plugin + the
		// server adapter — and their `node:fs` imports — into the client graph and
		// break at module-eval). So everything the client needs to pick + import
		// the page/layout is serialized HERE: entry path, export name, layout path,
		// params, the request url, and the optional preHydrate module the client
		// entry awaits before hydrateRoot. routeIndex stays for debugging /
		// Phase-2 static maps.
		const routeData = serializeRouteData({
			entry: route.type === 'render' ? entryPath : undefined,
			router: route.type === 'router' ? entryPath : undefined,
			exportName:
				route.type === 'render' ? (get_route_entry_export_name(route.entry) ?? null) : null,
			layout: (route.type === 'render' && route.layout) || null,
			routeIndex: route.type === 'render' ? getRenderRouteIndex(octaneConfig, route) : undefined,
			params: context.params,
			url: requestUrl,
			preHydrate: octaneConfig?.router.preHydrate ?? null,
			data: octaneConfig?.data ?? null,
			rootBoundary: {
				pending: serializeComponentEntry(pendingEntry),
				catch: serializeComponentEntry(catchEntry),
			},
			clientBuild,
			streamedSignals,
		});
		const islands = route.type === 'render' && route.hydrate === 'islands';
		// An islands-only shell never runs its module in the browser, so the CSS it
		// imports must be linked like a production route's stylesheets.
		const shellStyles = islands
			? collectDevStylesheets(vite, [entryPath, route.layout])
					.map((href) => `<link rel="stylesheet" href="${escapeAttribute(href)}">`)
					.join('\n')
			: '';
		const headContent =
			(shellStyles === '' ? '' : shellStyles + '\n') +
			`<script id="__octane_data" type="application/json"${nonceAttribute(nonce)}>${routeData}</script>` +
			routerHead;

		// Load and process index.html template.
		const templatePath = join(vite.config.root, 'index.html');
		let template = await readFile(templatePath, 'utf-8');

		// Apply Vite's HTML transforms (HMR client, module resolution, etc.).
		template = await vite.transformIndexHtml(context.url.pathname, template);

		// Validate the raw SSR template and inject the request-nonced hydrate entry.
		// The one required head marker is consumed AFTER the render, once the
		// hoisted metadata is in hand, validation still happens up front here.
		const html = injectHydrationEntry(
			template,
			islands ? '/@id/virtual:octane-islands' : '/@id/virtual:octane-hydrate',
			nonce,
		);

		// Start the render. This await resolves at SHELL-ready (so a synchronous
		// render error still falls into the catch below and produces the dev 500
		// page); segments keep flushing through the returned stream afterwards.
		//
		// `headChannel: 'separate'` matches production (see production.js): the
		// route renders into the template's `#root`, not a document, so hoisted
		// `<title>`/`<meta>`/`<link>` must be spliced at `<!--ssr-head-->` rather
		// than folded into a body that has no `</head>`.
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
			...(independentHydration === undefined ||
			clientBuild?.capabilities.independentHydration === false
				? {}
				: { independentHydration }),
			onHeadReady(/** @type {string} */ head) {
				hoistedHead = head;
			},
			...(islands
				? { shellWitness: createShellWitnessReporter(vite, /** @type {RenderRoute} */ (route)) }
				: {}),
			signal: context.request.signal,
			onError(/** @type {unknown} */ error) {
				if (error instanceof Error) vite.ssrFixStacktrace(error);
				console.error('[octane] SSR render error:', error);
			},
		});

		const headers = { 'Content-Type': 'text/html; charset=utf-8' };

		// Function replacement, so `$&`/`` $` ``/`$'`/`$1` inside the route data or
		// author-controlled metadata cannot expand against the match.
		const preparedTemplate = earlyHydration
			? prepareStreamingHydrationTemplate(html)
			: { html, afterShell: '' };
		const [prefix, suffix] = splitSsrTemplate(
			preparedTemplate.html.replace('<!--ssr-head-->', () => headContent + hoistedHead),
		);

		// Feature-bearing documents activate after the complete shell and its
		// selection authority; open result channels must not hold input hostage.
		const ending = routeEnding(context, nonceAttribute(nonce));
		const body = composeHtmlStream(
			prefix,
			renderStream,
			suffix,
			preparedTemplate.afterShell,
			routerScriptFn
				? { ...ending, tail: (s) => ending.tail(beforeBodyEnd(s, routerScriptFn())) }
				: ending,
		);

		return new Response(body, { status, headers });
	} catch (error) {
		endRoute(context);
		console.error('[octane] SSR render error:', error);

		const errorHtml = generateErrorHtml(error, route);
		return new Response(errorHtml, {
			status: 500,
			headers: {
				'Content-Type': 'text/html; charset=utf-8',
			},
		});
	}
}

/**
 * @param {ViteDevServer} vite
 * @param {import('@octanejs/vite-plugin').RenderRouteEntry | undefined} entry
 * @param {'pending' | 'catch'} kind
 * @returns {Promise<((props?: any, scope?: any, extra?: any) => string | void) | null>}
 */
async function loadBoundaryComponent(vite, entry, kind) {
	if (!entry) return null;
	const modulePath = get_route_entry_path(entry);
	const module = await vite.ssrLoadModule(/** @type {string} */ (modulePath));
	const component = get_component_export(module, get_route_entry_export_name(entry));
	if (!component) {
		throw new Error(`No ${kind} rootBoundary component found in ${modulePath}`);
	}
	return /** @type {(props?: any, scope?: any, extra?: any) => string | void} */ (component);
}

/**
 * @param {import('@octanejs/vite-plugin').RenderRouteEntry | undefined} entry
 * @returns {{ path: string, exportName: string | null } | null}
 */
function serializeComponentEntry(entry) {
	const path = get_route_entry_path(entry);
	if (!path) return null;
	return { path, exportName: get_route_entry_export_name(entry) ?? null };
}

/**
 * @param {ResolvedOctaneConfig | undefined} config
 * @param {RenderRoute} route
 * @returns {number | undefined}
 */
function getRenderRouteIndex(config, route) {
	if (!config) {
		return undefined;
	}
	const renderRoutes = config.router.routes.filter((r) => r.type === 'render');
	const index = renderRoutes.indexOf(route);
	return index === -1 ? undefined : index;
}

/**
 * Generate an error HTML page for development.
 *
 * @param {unknown} error
 * @param {RenderRoute | RouterRoute} route
 * @returns {string}
 */
function generateErrorHtml(error, route) {
	const message = error instanceof Error ? error.message : String(error);
	const stack = error instanceof Error ? error.stack : '';

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>SSR Error</title>
<style>
body { font-family: system-ui, sans-serif; padding: 2rem; background: #1a1a1a; color: #fff; }
h1 { color: #ff6b6b; }
pre { background: #2d2d2d; padding: 1rem; border-radius: 4px; overflow-x: auto; }
.route { color: #888; }
</style>
</head>
<body>
<h1>SSR Render Error</h1>
<p class="route">Route: ${route.path} → ${route.type === 'router' ? route.routes : get_route_entry_path(route.entry)}</p>
<pre>${escapeHtml(message)}</pre>
${stack ? `<pre>${escapeHtml(stack)}</pre>` : ''}
</body>
</html>`;
}

/**
 * Escape HTML entities.
 * @param {string} str
 * @returns {string}
 */
function escapeHtml(str) {
	return str
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}
