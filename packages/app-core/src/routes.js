// @ts-check
/**
 * @typedef {import('@octanejs/app-core').Context} Context
 * @typedef {import('@octanejs/app-core').Middleware} Middleware
 * @typedef {import('@octanejs/app-core').RenderRouteOptions} RenderRouteOptions
 * @typedef {import('@octanejs/app-core').RouterRouteOptions} RouterRouteOptions
 * @typedef {import('@octanejs/app-core').ServerRouteOptions} ServerRouteOptions
 */

/**
 * @typedef {string | readonly [string, string]} RenderRouteEntry
 */

/**
 * @param {RenderRouteEntry | undefined} entry
 * @returns {string | undefined}
 */
export function get_route_entry_path(entry) {
	return typeof entry === 'string' ? entry : entry?.[1];
}

/**
 * @param {RenderRouteEntry | undefined} entry
 * @returns {string | undefined}
 */
export function get_route_entry_export_name(entry) {
	return typeof entry === 'string' ? undefined : entry?.[0];
}

/**
 * @param {RenderRouteEntry | undefined} entry
 * @returns {string | undefined}
 */
export function get_route_entry_id(entry) {
	const path = get_route_entry_path(entry);
	const export_name = get_route_entry_export_name(entry);
	return path && export_name ? `${path}#${export_name}` : path;
}

/**
 * @param {Record<string, unknown>} module
 * @param {string | undefined} export_name
 * @returns {Function | null}
 */
export function get_component_export(module, export_name) {
	// When an explicit export name is given, require an exact match. Do NOT fall
	// back to default/first-PascalCase — a typo'd route tuple should fail loudly
	// rather than silently render the wrong component.
	if (export_name) {
		return typeof module[export_name] === 'function' ? module[export_name] : null;
	}
	if (typeof module.default === 'function') {
		return module.default;
	}
	for (const [key, value] of Object.entries(module)) {
		if (typeof value === 'function' && /^[A-Z]/.test(key)) {
			return value;
		}
	}
	return null;
}

/**
 * Route for rendering octane components with SSR
 */
export class RenderRoute {
	/** @type {'render'} */
	type = 'render';

	/** @type {string} */
	path;

	// Non-optional: the constructor throws without one (matches types/index.d.ts).
	/** @type {RenderRouteEntry} */
	entry;

	/** @type {string | undefined} */
	layout;

	/** @type {Middleware[]} */
	before;

	/** @type {number | undefined} */
	status;

	/** @type {'full' | 'islands'} */
	hydrate;

	/**
	 * @param {RenderRouteOptions} options
	 */
	constructor(options) {
		if (!options.entry) {
			throw new Error('RenderRoute requires an `entry`.');
		}

		this.path = options.path;
		this.entry = options.entry;
		this.layout = options.layout;
		this.before = options.before ?? [];
		this.status = options.status;
		this.hydrate = options.hydrate ?? 'full';
	}
}

/**
 * Route that serves an octane/router route tree: every path at and below
 * `path`. Its `routes` module default-exports the route list, or router
 * options that include it.
 */
export class RouterRoute {
	/** @type {'router'} */
	type = 'router';

	/** @type {string} */
	path;

	/** @type {string} */
	routes;

	/** @type {Middleware[]} */
	before;

	/** @type {'full'} */
	hydrate = 'full';

	/**
	 * @param {RouterRouteOptions} options
	 */
	constructor(options) {
		if (typeof options.routes !== 'string' || !options.routes.startsWith('/')) {
			throw new Error(
				"RouterRoute requires `routes`, a project-root module ID (e.g. '/src/routes.ts').",
			);
		}
		if (options.hydrate !== undefined && options.hydrate !== 'full') {
			throw new Error("RouterRoute hydrates fully: `hydrate` can only be 'full'.");
		}

		this.path = options.path;
		this.routes = options.routes;
		this.before = options.before ?? [];
	}
}

/**
 * Route for API endpoints (returns Response directly)
 */
export class ServerRoute {
	/** @type {'server'} */
	type = 'server';

	/** @type {string} */
	path;

	/** @type {string[]} */
	methods;

	/** @type {(context: Context) => Response | Promise<Response>} */
	handler;

	/** @type {Middleware[]} */
	before;

	/** @type {Middleware[]} */
	after;

	/**
	 * @param {ServerRouteOptions} options
	 */
	constructor(options) {
		this.path = options.path;
		this.methods = options.methods ?? ['GET'];
		this.handler = options.handler;
		this.before = options.before ?? [];
		this.after = options.after ?? [];
	}
}

export { createRouter } from './server/router.js';
