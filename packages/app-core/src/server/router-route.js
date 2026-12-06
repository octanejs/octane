// @ts-check
/**
 * Serves a RouterRoute's octane/router route tree for one request. The
 * production handler and an integration's dev renderer share it, each passing
 * `octane/router/server` loaded through its own module graph so the router and
 * the app's routes share one instance.
 */

import { onRouteEnd, routeSeed } from '../seeds.js';
import { allowedRequestOrigin } from './rpc.js';

/**
 * @typedef {typeof import('octane/router/server')} RouterServer
 * @typedef {import('octane/router').Router} Router
 */

/**
 * The route module's default export: its route list, or router options that
 * include it. app-core supplies the options that depend on the request.
 *
 * @param {Record<string, unknown>} module
 * @param {string} id
 * @returns {Omit<import('octane/router').RouterOptions, 'history' | 'isServer' | 'hydrate'>}
 */
function routerOptions(module, id) {
	const value = /** @type {any} */ (module.default);
	if (Array.isArray(value)) return { routes: value };
	if (value && typeof value === 'object' && Array.isArray(value.routes)) return value;
	throw new Error(
		`[octane] RouterRoute module ${id} must default-export its routes, or router options with \`routes\`.`,
	);
}

/**
 * Creates the request's router, answers a POST through `handleRouterRequest`,
 * then runs `load()`. Returns the finished Response for a POST (303, or a
 * single-flight body), a forbidden cross-origin POST and a redirect. Otherwise
 * returns what the page renders with: the router, `load()`'s status, and the
 * head HTML. The router's state is seeded as `router` once the page has
 * rendered, so it carries what the render added to the match scopes, and the
 * router is disposed when the route ends.
 *
 * @param {RouterServer} server
 * @param {Record<string, unknown>} module
 * @param {import('@octanejs/app-core').RouterRoute} route
 * @param {import('@octanejs/app-core').Context} context
 * @param {{ buildId?: string, trustProxy: boolean, allowedOrigins: readonly string[] }} options
 * @returns {Promise<Response | { router: Router, status: number, head: string }>}
 */
export async function loadRouterRoute(server, module, route, context, options) {
	const request = context.request;
	// An action is a server write: a form posted from another site must not run it.
	if (
		request.method === 'POST' &&
		allowedRequestOrigin(request, options.trustProxy, options.allowedOrigins) === null
	) {
		return new Response('Cross-origin form posts are not allowed', { status: 403 });
	}
	const url = context.url;
	const router = server.createRouter({
		...routerOptions(module, route.routes),
		history: server.createMemoryHistory(url.pathname + url.search),
		isServer: true,
		buildId: options.buildId,
	});
	let rendering = false;
	try {
		const posted = await server.handleRouterRequest(router, request, { buildId: options.buildId });
		if (posted) return posted;
		const loaded = await router.load();
		if (loaded.redirect) {
			return new Response(null, {
				status: loaded.redirect.status,
				headers: { Location: new URL(loaded.redirect.to, url).href },
			});
		}
		rendering = true;
		routeSeed(context, 'router', () => JSON.stringify(router.dehydrate()));
		onRouteEnd(context, () => router.dispose());
		return { router, status: loaded.status, head: server.renderHead(loaded.head) };
	} finally {
		if (!rendering) router.dispose();
	}
}
