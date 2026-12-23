// @ts-check
/**
 * Config validation + defaults — `resolveOctaneConfig` and its validators.
 *
 * Kept in a module with NO heavy imports (no bundler or compiler transform) because
 * it is part of the PRODUCTION server bundle's graph: the generated server
 * entry re-resolves octane.config.ts through it at boot, and the whole
 * `@octanejs/app-core/production` graph is bundled into dist/server/entry.js.
 * The file-loading half (`loadOctaneConfig`) lives in
 * `config-loader.js` and re-exports everything here.
 * `octane/compiler/renderers` is intentionally a dependency-free config helper.
 */

/** @import { OctaneConfigOptions, ResolvedOctaneConfig } from '@octanejs/app-core' */

import { normalizeRendererConfig } from 'octane/compiler/renderers';

import { DEFAULT_OUTDIR, DEFAULT_RPC_MAX_BODY_BYTES } from './constants.js';

/**
 * @param {unknown} value
 * @returns {string}
 */
function normalize_rpc_origin(value) {
	if (typeof value !== 'string') {
		throw new Error('[octane] server.rpc.allowedOrigins must contain only HTTP or HTTPS origins.');
	}

	try {
		const origin = new URL(value);
		if (
			(origin.protocol !== 'http:' && origin.protocol !== 'https:') ||
			origin.username !== '' ||
			origin.password !== '' ||
			origin.pathname !== '/' ||
			origin.search !== '' ||
			origin.hash !== ''
		) {
			throw new Error('Not an HTTP or HTTPS origin');
		}
		return origin.origin;
	} catch {
		throw new Error('[octane] server.rpc.allowedOrigins must contain only HTTP or HTTPS origins.');
	}
}

/**
 * @param {unknown} route
 * @returns {void}
 */
function validate_render_route(route) {
	if (
		!route ||
		typeof route !== 'object' ||
		/** @type {{ type?: unknown }} */ (route).type !== 'render'
	) {
		return;
	}

	const render_route = /** @type {{ entry?: unknown, layout?: unknown }} */ (route);
	const has_entry =
		typeof render_route.entry === 'string' ||
		(Array.isArray(render_route.entry) &&
			render_route.entry.length === 2 &&
			typeof render_route.entry[0] === 'string' &&
			typeof render_route.entry[1] === 'string');

	if (!has_entry) {
		throw new Error('[octane] RenderRoute requires a string/tuple `entry`.');
	}

	if (render_route.layout !== undefined && typeof render_route.layout !== 'string') {
		throw new Error('[octane] RenderRoute `layout` must be a string path.');
	}

	const status = /** @type {{ status?: unknown }} */ (route).status;
	if (status !== undefined && (typeof status !== 'number' || !Number.isInteger(status))) {
		throw new Error('[octane] RenderRoute `status` must be an integer.');
	}

	const hydrate = /** @type {{ hydrate?: unknown }} */ (route).hydrate;
	if (hydrate !== undefined && hydrate !== 'full' && hydrate !== 'islands') {
		throw new Error("[octane] RenderRoute `hydrate` must be 'full' or 'islands'.");
	}
}

/**
 * @param {unknown} route
 * @returns {void}
 */
function validate_router_route(route) {
	if (
		!route ||
		typeof route !== 'object' ||
		/** @type {{ type?: unknown }} */ (route).type !== 'router'
	) {
		return;
	}
	const { routes, hydrate } = /** @type {{ routes?: unknown, hydrate?: unknown }} */ (route);
	// The browser imports it too, by its project-root ID.
	if (typeof routes !== 'string' || !routes.startsWith('/')) {
		throw new Error(
			"[octane] RouterRoute `routes` must be a project-root module ID (e.g. '/src/routes.ts').",
		);
	}
	if (hydrate !== undefined && hydrate !== 'full') {
		throw new Error("[octane] RouterRoute hydrates fully: `hydrate` can only be 'full'.");
	}
}

/**
 * @param {unknown} rootBoundary
 * @returns {void}
 */
function validate_root_boundary(rootBoundary) {
	if (rootBoundary === undefined) {
		return;
	}
	if (!rootBoundary || typeof rootBoundary !== 'object') {
		throw new Error('[octane] rootBoundary must be an object when provided.');
	}

	const boundary = /** @type {{ pending?: unknown, catch?: unknown }} */ (rootBoundary);
	for (const name of ['pending', 'catch']) {
		const entry = boundary[/** @type {'pending' | 'catch'} */ (name)];
		if (entry === undefined) continue;
		const valid =
			(typeof entry === 'string' && entry.startsWith('/')) ||
			(Array.isArray(entry) &&
				entry.length === 2 &&
				typeof entry[0] === 'string' &&
				typeof entry[1] === 'string' &&
				entry[1].startsWith('/'));
		if (!valid) {
			throw new Error(
				`[octane] rootBoundary.${name} must be a project-root component module ID or [exportName, moduleId] tuple.`,
			);
		}
	}
}

/**
 * Validate a raw octane config and apply all defaults.
 *
 * After this function returns every optional field carries its default
 * value so callers never need to use `??` / `||` fallbacks.
 *
 * The function is idempotent — passing an already-resolved config
 * through it again is safe and produces the same result.
 *
 * @param {OctaneConfigOptions} raw - The user-provided config (from octane.config.ts)
 * @param {{ requireAdapter?: boolean }} [options]
 * @returns {ResolvedOctaneConfig}
 */
export function resolveOctaneConfig(raw, options = {}) {
	const { requireAdapter = false } = options;

	// ------------------------------------------------------------------
	// Validate
	// ------------------------------------------------------------------
	if (!raw) {
		throw new Error('[octane] octane.config.ts must export a default config object.');
	}

	if (requireAdapter && !raw.adapter) {
		throw new Error(
			'[octane] This build requires an `adapter` in octane.config.ts. ' +
				'Install an adapter package (e.g. @octanejs/adapter-vercel) and set the `adapter` property.',
		);
	}

	if (raw.adapter !== undefined) {
		if (typeof raw.adapter !== 'object' || raw.adapter === null) {
			throw new Error('[octane] adapter must be an adapter object (e.g. `adapter: vercel()`).');
		}
		if (raw.adapter.adapt !== undefined && typeof raw.adapter.adapt !== 'function') {
			throw new Error('[octane] adapter.adapt must be a function.');
		}
		if (raw.adapter.serve !== undefined && typeof raw.adapter.serve !== 'function') {
			throw new Error('[octane] adapter.serve must be a function.');
		}
		if (
			raw.adapter.serverTarget !== undefined &&
			raw.adapter.serverTarget !== 'node' &&
			raw.adapter.serverTarget !== 'webworker'
		) {
			throw new Error("[octane] adapter.serverTarget must be 'node' or 'webworker'.");
		}
		if (
			raw.adapter.serverTarget === 'webworker' &&
			(typeof raw.adapter.runtime?.hash !== 'function' ||
				typeof raw.adapter.runtime?.createAsyncContext !== 'function')
		) {
			throw new Error(
				'[octane] A webworker adapter must provide runtime.hash and runtime.createAsyncContext functions.',
			);
		}
	}

	if (
		raw.compiler !== undefined &&
		(!raw.compiler || typeof raw.compiler !== 'object' || Array.isArray(raw.compiler))
	) {
		throw new Error('[octane] compiler must be an object when provided.');
	}
	if (raw.compiler?.strong !== undefined && typeof raw.compiler.strong !== 'boolean') {
		throw new Error('[octane] compiler.strong must be a boolean when provided.');
	}
	if (
		raw.compiler?.strongImports !== undefined &&
		typeof raw.compiler.strongImports !== 'boolean'
	) {
		throw new Error('[octane] compiler.strongImports must be a boolean when provided.');
	}
	const strongDependencies = raw.compiler?.strongDependencies;
	if (strongDependencies !== undefined) {
		if (
			!strongDependencies ||
			typeof strongDependencies !== 'object' ||
			Array.isArray(strongDependencies)
		) {
			throw new Error('[octane] compiler.strongDependencies must be an object when provided.');
		}
		if (
			strongDependencies.require !== undefined &&
			typeof strongDependencies.require !== 'boolean'
		) {
			throw new Error('[octane] compiler.strongDependencies.require must be a boolean.');
		}
		if (
			strongDependencies.allow !== undefined &&
			(!Array.isArray(strongDependencies.allow) ||
				strongDependencies.allow.some((name) => typeof name !== 'string'))
		) {
			throw new Error(
				'[octane] compiler.strongDependencies.allow must be an array of package names.',
			);
		}
		if (strongDependencies.require === true && raw.compiler?.strong !== true) {
			throw new Error('[octane] compiler.strongDependencies.require needs compiler.strong: true.');
		}
	}

	if (raw.router?.routes !== undefined && !Array.isArray(raw.router.routes)) {
		throw new Error('[octane] router.routes must be an array.');
	}

	if (raw.router?.preHydrate !== undefined) {
		// A project-root module ID: the client hydrate entry dynamic-imports it in
		// the browser, so it must be root-absolute ('/src/…'), not relative or fs.
		if (typeof raw.router.preHydrate !== 'string' || !raw.router.preHydrate.startsWith('/')) {
			throw new Error(
				"[octane] router.preHydrate must be a project-root module ID (e.g. '/src/pre-hydrate.ts').",
			);
		}
	}

	for (const route of raw.router?.routes ?? []) {
		validate_render_route(route);
		validate_router_route(route);
	}

	validate_root_boundary(raw.rootBoundary);

	if (raw.data !== undefined && (typeof raw.data !== 'string' || !raw.data.startsWith('/'))) {
		// Both the server and the browser import it, by its project-root ID.
		throw new Error("[octane] data must be a project-root module ID (e.g. '/src/data.ts').");
	}

	if (raw.server?.trustProxy !== undefined && typeof raw.server.trustProxy !== 'boolean') {
		throw new Error('[octane] server.trustProxy must be a boolean when provided.');
	}

	if (
		raw.server?.render !== undefined &&
		raw.server.render !== 'streaming' &&
		raw.server.render !== 'buffered'
	) {
		throw new Error("[octane] server.render must be 'streaming' or 'buffered'.");
	}

	const rawRpc = raw.server?.rpc;
	if (
		rawRpc !== undefined &&
		(rawRpc === null || typeof rawRpc !== 'object' || Array.isArray(rawRpc))
	) {
		throw new Error('[octane] server.rpc must be an object when provided.');
	}
	if (
		rawRpc?.maxBodyBytes !== undefined &&
		(!Number.isSafeInteger(rawRpc.maxBodyBytes) || rawRpc.maxBodyBytes <= 0)
	) {
		throw new Error('[octane] server.rpc.maxBodyBytes must be a positive safe integer.');
	}
	if (rawRpc?.allowedOrigins !== undefined && !Array.isArray(rawRpc.allowedOrigins)) {
		throw new Error('[octane] server.rpc.allowedOrigins must be an array.');
	}
	const allowedRpcOrigins = [...new Set((rawRpc?.allowedOrigins ?? []).map(normalize_rpc_origin))];
	if (rawRpc?.resultLimits !== undefined) {
		const limits = rawRpc.resultLimits;
		if (limits === null || typeof limits !== 'object' || Array.isArray(limits)) {
			throw new Error('[octane] server.rpc.resultLimits must be an object.');
		}
		for (const [key, value] of Object.entries(limits)) {
			if (
				!['maxFrameBytes', 'maxTotalBytes', 'timeoutMs'].includes(key) ||
				!Number.isSafeInteger(value) ||
				value <= 0
			) {
				throw new Error(
					'[octane] server.rpc.resultLimits requires positive integer frame, total, and timeout limits.',
				);
			}
		}
		if ((limits.maxFrameBytes ?? 1048576) > (limits.maxTotalBytes ?? 16777216)) {
			throw new Error('[octane] server.rpc.resultLimits frame limit exceeds the total limit.');
		}
	}

	// ------------------------------------------------------------------
	// Apply defaults
	// ------------------------------------------------------------------
	return {
		build: {
			outDir: raw.build?.outDir ?? DEFAULT_OUTDIR,
			minify: raw.build?.minify,
			target: raw.build?.target,
		},
		adapter: raw.adapter,
		compiler: {
			strong: raw.compiler?.strong ?? false,
			strongDependencies: {
				require: strongDependencies?.require ?? false,
				allow: [...(strongDependencies?.allow ?? [])],
			},
			strongImports: raw.compiler?.strongImports ?? false,
			// App config declares no Valdi target, so its normalized form has none.
			renderers: /** @type {ResolvedOctaneConfig['compiler']['renderers']} */ (
				normalizeRendererConfig(raw.compiler?.renderers)
			),
		},
		router: {
			routes: raw.router?.routes ?? [],
			preHydrate: raw.router?.preHydrate,
		},
		rootBoundary: raw.rootBoundary ?? {},
		data: raw.data,
		middlewares: raw.middlewares ?? [],
		platform: {
			env: raw.platform?.env ?? {},
		},
		server: {
			trustProxy: raw.server?.trustProxy ?? false,
			render: raw.server?.render ?? 'streaming',
			rpc: {
				allowedOrigins: allowedRpcOrigins,
				maxBodyBytes: rawRpc?.maxBodyBytes ?? DEFAULT_RPC_MAX_BODY_BYTES,
				...(rawRpc?.resultLimits === undefined ? {} : { resultLimits: { ...rawRpc.resultLimits } }),
			},
		},
	};
}
