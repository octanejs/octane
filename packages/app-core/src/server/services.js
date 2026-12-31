// @ts-check
/**
 * Connects a service host from `octane/inject/host` to requests. The request's
 * services live in `Context.state`: it already belongs to one request, and a
 * nested server call copies it, so the call sees its parent's services.
 */

import { __setServiceScopeSource } from 'octane/inject';
import { tryGetRequestContext } from './request-context.js';

const SCOPE = 'octane.services';
const SERVICE_FILE = /\.service\.[^/.]+$/;

const running = () =>
	/** @type {import('octane/inject').ServiceScope | undefined} */ (
		tryGetRequestContext()?.state.get(SCOPE)
	);

/**
 * Close `scope` when the response is complete. A streamed page keeps drawing
 * after the middleware chain returns, so the scope stays open until the body
 * ends, fails or is cancelled.
 *
 * @param {Response} response
 * @param {import('octane/inject').ServiceScope} scope
 * @returns {Response}
 */
function closeWithBody(response, scope) {
	if (response.body === null) {
		scope.close();
		return response;
	}
	const reader = response.body.getReader();
	const body = new ReadableStream({
		async pull(controller) {
			try {
				const { done, value } = await reader.read();
				if (!done) return controller.enqueue(value);
				scope.close();
				controller.close();
			} catch (error) {
				scope.close();
				controller.error(error);
			}
		},
		cancel(reason) {
			scope.close();
			return reader.cancel(reason);
		},
	});
	return new Response(body, response);
}

/**
 * Middleware that gives each request the services of `host`, so `take()` and
 * `inject()` resolve inside it.
 *
 * @param {import('octane/inject/host').ServiceHost} host
 * @returns {import('@octanejs/app-core').Middleware}
 */
export function services(host) {
	__setServiceScopeSource(running);
	return async (context, next) => {
		// A service file's `plugin` export is for the host. The compiler registers
		// every function a `module server` block exports as an endpoint, so
		// refuse this one to the browser.
		const rpc = context.rpc;
		if (rpc?.export === 'plugin' && SERVICE_FILE.test(rpc.module ?? '')) {
			return new Response(null, { status: 404 });
		}
		// A nested server call runs the chain again on a copy of its parent's
		// state. It shares the parent's scope, which the parent closes.
		if (context.state.has(SCOPE)) return next();
		const scope = host.open({ request: context.request });
		context.state.set(SCOPE, scope);
		try {
			return closeWithBody(await next(), scope);
		} catch (error) {
			scope.close();
			throw error;
		}
	};
}
