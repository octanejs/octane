// @ts-check
/** @import {ModulePreloadOptions, Plugin, RenderBuiltAssetUrl, ResolvedConfig, ViteDevServer, UserConfig} from 'vite' */
/** @import {LoadedOctaneConfig, OctaneConfigOptions, ResolvedOctaneConfig, RenderRoute} from '@octanejs/vite-plugin' */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'node:module';

import { octane as octaneCompiler } from 'octane/compiler/vite';
import {
	INDEPENDENT_HYDRATION_MANIFEST_FILENAME,
	analyzeIslandsShell,
} from 'octane/compiler/bundler';
import {
	createRpcRegistry,
	createServerCallHost,
	handleRpcRequest as handleServerRpcRequest,
	runServerRequest,
	setRequestContextSource,
} from '@octanejs/app-core';

import { createRouter } from './server/router.js';
import { createContext, runMiddlewareChain } from './server/middleware.js';
import { handleRenderRoute } from './server/render-route.js';
import { handleServerRoute } from './server/server-route.js';
import { HYDRATION_NONCE_PLACEHOLDER, injectHydrationEntry } from './server/html-template.js';
import { generateServerEntry } from './server/virtual-entry.js';
import { nodeRequestToWebRequest, nodeRequestUrl, sendWebResponse } from './server/node-http.js';
import { ENTRY_FILENAME } from './constants.js';
import {
	getOctaneConfigPath,
	loadOctaneConfig,
	loadOctaneConfigWithMetadata,
	resolveOctaneConfig,
	octaneConfigExists,
} from './load-config.js';
import {
	RESOLVED_ADAPTER_BROWSER_STUB_ID,
	SERVER_ONLY_ADAPTER_IDS,
	create_adapter_browser_stub_source,
	create_client_entry_source,
	create_islands_entry_source,
	to_vite_root_import,
	write_project_generated_file,
} from './project-codegen.js';
import { createClientAssetMap, findCssPlaces } from './client-assets.js';
import { PENDING_CLIENT_BUILD_ID, createClientBuildState } from './client-build.js';

import { patch_global_fetch, is_rpc_request } from '@ripple-ts/adapter/rpc';

import { get_route_entry_export_name, get_route_entry_path } from './routes.js';

// Re-export route classes + config helpers (public API surface).
export { RenderRoute, RouterRoute, ServerRoute } from './routes.js';
export { OCTANE_NONCE_STATE_KEY } from './constants.js';
export {
	DEFAULT_OUTDIR,
	ENTRY_FILENAME,
	compose,
	createContext,
	createRouter,
	get_component_export,
	get_route_entry_export_name,
	get_route_entry_id,
	get_route_entry_path,
	handleRpcRequest,
	handleServerRoute,
	is_rpc_request,
	routeSeed,
	runMiddlewareChain,
} from '@octanejs/app-core';
export {
	getOctaneConfigPath,
	loadOctaneConfig,
	loadOctaneConfigWithMetadata,
	resolveOctaneConfig,
	octaneConfigExists,
} from './load-config.js';

const VIRTUAL_HYDRATE_ID = 'virtual:octane-hydrate';
const RESOLVED_VIRTUAL_HYDRATE_ID = '\0virtual:octane-hydrate';
// `hydrate: 'islands'` routes boot from this renderer-free entry instead.
const VIRTUAL_ISLANDS_ID = 'virtual:octane-islands';
const RESOLVED_VIRTUAL_ISLANDS_ID = '\0virtual:octane-islands';
const requireFromPlugin = createRequire(import.meta.url);
// Mirrors octane/compiler/vite's full-compiler surface. Keeping this list in
// sync is especially important for production `module server` discovery.
const OCTANE_EXTENSIONS = ['.tsrx', '.tsx'];
const RPC_PATH_PREFIX = '/_$_ripple_rpc_$_/';
// The id each compiled browser stub sends: `_$__serverRpc("<id>", …)`.
const SERVER_RPC_ID = /_\$__serverRpc(?:Stream)?\("([a-f0-9]{8})"/g;

/** Preserve Vite's HTML asset URL contract for the separately emitted entry.
 * @param {string} filename @param {string} htmlFile @param {ResolvedConfig} config
 */
function hydrationEntryUrl(filename, htmlFile, config) {
	const hostId = path.relative(config.root, htmlFile).split(path.sep).join('/');
	let relative = config.base === '' || config.base === './';
	const rendered = config.experimental.renderBuiltUrl?.(filename, {
		hostId,
		hostType: 'html',
		type: 'asset',
		ssr: false,
	});
	if (typeof rendered === 'string') return rendered;
	if (rendered?.runtime) {
		throw new Error('[@octanejs/vite-plugin] Runtime asset URLs are not supported in HTML.');
	}
	if (typeof rendered?.relative === 'boolean') relative = rendered.relative;
	if (relative) return './' + path.posix.relative(path.posix.dirname(hostId), filename);
	return decodeURI(config.base).replace(/\/$/, '') + '/' + filename;
}

/**
 * @param {string} file_name
 * @returns {boolean}
 */
function is_octane_module_path(file_name) {
	return OCTANE_EXTENSIONS.some((extension) => file_name.endsWith(extension));
}

// Query params that mark a Vite transform request (`/src/x.svg?url`,
// `/src/worker?worker`, …). `?v=`/`?t=` module URLs always carry an extension,
// so the extension check below already covers them.
const VITE_QUERY_MARKERS = ['import', 'direct', 'raw', 'url', 'worker', 'sharedworker', 'inline'];

/**
 * Is this a request the Vite dev server owns (module/asset/internal), as
 * opposed to a page navigation? A catch-all RenderRoute ('/*splat') must not
 * SSR `/@vite/client` or `/src/main.ts` — those must fall through to Vite's
 * transform middleware. Exported for tests.
 *
 * A dot in the last path segment is NOT enough to claim a request: page URLs
 * like `/docs/v2.0` or `/users/jane.doe` carry one too. So an extension only
 * marks a Vite-owned request when the path names a REAL file under one of
 * `fileRoots` (the Vite root + publicDir — what the dev server can actually
 * serve). With no `fileRoots` the check stays the conservative heuristic
 * (any extension → Vite-owned).
 *
 * @param {URL} url
 * @param {string[]} [fileRoots]
 * @returns {boolean}
 */
export function isViteOwnedUrl(url, fileRoots) {
	const pathname = url.pathname;
	// Vite-internal namespaces: /@vite/client, /@id/…, /@fs/…, /@react-refresh.
	if (pathname.startsWith('/@')) return true;
	// Vite/devtools internals: /__open-in-editor, /__inspect, …
	if (pathname.startsWith('/__')) return true;
	if (pathname.includes('/node_modules/')) return true;
	// Vite emits its transform queries as BARE markers (`?url`, `?raw`,
	// `?worker`, `&import`) — only an EMPTY value counts. A valued param
	// (`/docs?url=https://example.com`) is an app query string on a page
	// navigation, not a transform request.
	for (const marker of VITE_QUERY_MARKERS) {
		if (url.searchParams.get(marker) === '') return true;
	}
	// A file extension marks a module/asset request (/src/main.ts, /favicon.svg)
	// — but only when a real file backs it (see above). (dot > 0 so a bare
	// dotfile segment like '/.well-known' doesn't count.)
	const lastSegment = pathname.slice(pathname.lastIndexOf('/') + 1);
	if (lastSegment.lastIndexOf('.') > 0) {
		if (fileRoots === undefined) return true;
		let relPath;
		try {
			relPath = decodeURIComponent(pathname);
		} catch {
			relPath = pathname;
		}
		return fileRoots.some((root) => fs.existsSync(path.join(root, relPath)));
	}
	return false;
}

/** @type {import('@ripple-ts/adapter/rpc').AsyncContext | null} */
let devAsyncContext = null;

/**
 * Get (or lazily create) the dev server's async context — Node.js
 * AsyncLocalStorage by default, or the adapter's runtime context if provided.
 * Patches global fetch once so relative-URL fetch + RPC work in dev.
 *
 * @param {OctaneConfigOptions | null} config
 * @returns {import('@ripple-ts/adapter/rpc').AsyncContext}
 */
function getDevAsyncContext(config) {
	if (devAsyncContext) return devAsyncContext;

	const adapterRuntime = config?.adapter?.runtime;
	if (adapterRuntime?.createAsyncContext) {
		devAsyncContext = adapterRuntime.createAsyncContext();
	} else {
		const als = new AsyncLocalStorage();
		devAsyncContext = {
			run: (store, fn) => als.run(store, fn),
			getStore: () => als.getStore(),
		};
	}

	patch_global_fetch(devAsyncContext);
	return devAsyncContext;
}

/**
 * Load the compiler-selected server signal ownership hooks through Vite so the
 * same SSR module instance that owns signal declarations supplies the ambient
 * owner environment and retirement implementation.
 *
 * @param {import('vite').ViteDevServer} vite
 * @returns {Promise<import('@octanejs/app-core').SignalRequestHooks>}
 */
async function loadDevSignalRequestHooks(vite) {
	const serverRuntime = await vite.ssrLoadModule('octane/server');
	return {
		install: serverRuntime.installSignalOwnerEnvironment,
		retire: serverRuntime.retireSignalOwnerIdentity,
	};
}

/**
 * @param {ResolvedOctaneConfig | null} config
 * @returns {boolean}
 */
function has_route_config(config) {
	return (config?.router.routes.length ?? 0) > 0;
}

/**
 * @param {ResolvedOctaneConfig | null} config
 * @returns {boolean}
 */
function has_islands_route(config) {
	return (
		config?.router.routes.some((route) => route.type === 'render' && route.hydrate === 'islands') ??
		false
	);
}

/**
 * Every rendered document of this app is an islands-only page.
 * @param {ResolvedOctaneConfig | null} config
 * @returns {boolean}
 */
function has_only_islands_routes(config) {
	const routes = config?.router.routes.filter((route) => route.type !== 'server') ?? [];
	return routes.length > 0 && routes.every((route) => route.hydrate === 'islands');
}

/**
 * Check every islands-only route's shell for client work. The shell's modules
 * never load in the browser, so every component it renders outside its
 * independent islands must be static server output. A build fails on the
 * first problem; dev reports each one and keeps serving.
 *
 * @param {(source: string, importer: string) => Promise<{ id: string, external?: boolean | 'absolute' | 'relative' } | null>} resolve
 * @param {string} projectRoot
 * @param {ResolvedOctaneConfig} config
 * @param {(message: string) => void} report
 * @param {(file: string, exports: string[] | null, values: boolean) => ReturnType<typeof analyzeIslandsShell>} [analyze]
 */
async function checkIslandsShells(
	resolve,
	projectRoot,
	config,
	report,
	analyze = (file, exports, values) =>
		analyzeIslandsShell(fs.readFileSync(file, 'utf-8'), file, exports, { values }),
) {
	// Checked exports per module: a rendered export by name, a value passed into
	// JSX as `?name`, which a rendered check of the same export also covers.
	/** @type {Map<string, Set<string> | null>} */
	const checked = new Map();
	for (const route of config.router.routes) {
		if (route.type !== 'render' || route.hydrate !== 'islands') continue;
		const fail = (/** @type {string} */ message) =>
			report(
				`[@octanejs/vite-plugin] RenderRoute ${JSON.stringify(route.path)} uses hydrate: 'islands', but ${message}`,
			);
		if (config.rootBoundary.pending || config.rootBoundary.catch)
			fail('the configured root boundaries need a hydrated root.');
		const exportName = get_route_entry_export_name(route.entry);
		/** @type {Array<[string, string[] | null, boolean]>} */
		const pending = [];
		for (const [
			modulePath,
			exports,
		] of /** @type {Array<[string | undefined, string[] | null]>} */ ([
			[get_route_entry_path(route.entry), exportName ? [exportName] : null],
			[route.layout, null],
		])) {
			if (modulePath)
				pending.push([
					path.resolve(projectRoot, modulePath.startsWith('/') ? `.${modulePath}` : modulePath),
					exports,
					false,
				]);
		}
		while (pending.length > 0) {
			const [file, exports, values] = /** @type {[string, string[] | null, boolean]} */ (
				pending.shift()
			);
			const keys = exports?.map((name) => (values ? `?${name}` : name));
			const seen = checked.get(file);
			if (
				seen === null ||
				(keys !== undefined &&
					keys.every((key) => seen?.has(key) || (key[0] === '?' && seen?.has(key.slice(1)))))
			)
				continue;
			checked.set(file, keys === undefined ? null : new Set([...(seen ?? []), ...keys]));
			if (!is_octane_module_path(file)) {
				// A plain module has no JSX; a value it exports (a string, an asset
				// URL) renders nothing interactive.
				if (!values) fail(`its shell renders ${file}, which Octane cannot check.`);
				continue;
			}
			const result = analyze(file, exports, values);
			if (result.problems.length > 0) {
				const [problem] = result.problems;
				fail(
					`its shell needs client work at ${path.relative(projectRoot, file)}:${problem.line}:${problem.column}: ${problem.message}.`,
				);
			}
			for (const component of result.components) {
				const resolved = await resolve(component.source, file);
				if (!resolved || resolved.external) {
					if (!component.value)
						fail(`its shell renders ${component.source}, which Octane cannot check.`);
				} else
					pending.push([
						resolved.id.split('?')[0],
						[component.exportName],
						component.value === true,
					]);
			}
		}
	}
}

/**
 * Dev serves an islands-only route whatever its shell does, so an interactive
 * shell would be silently inert there. Warn once per problem, from the same
 * check the build enforces, re-analyzing a module only when it changes.
 *
 * @param {ViteDevServer} server
 * @param {string} projectRoot
 */
function createIslandsShellWarnings(server, projectRoot) {
	/** @type {Map<string, { mtimeMs: number, result: ReturnType<typeof analyzeIslandsShell> }>} */
	const analyses = new Map();
	/** @type {Set<string>} */
	let warned = new Set();
	/** @param {ResolvedOctaneConfig} config */
	return async (config) => {
		/** @type {Set<string>} */
		const current = new Set();
		await checkIslandsShells(
			async (source, importer) =>
				(await server.environments.ssr.pluginContainer.resolveId(source, importer)) ?? null,
			projectRoot,
			config,
			(message) => current.add(message),
			(file, exports, values) => {
				const key = `${file}\0${exports?.join(',') ?? '*'}\0${values}`;
				const mtimeMs = fs.statSync(file).mtimeMs;
				const cached = analyses.get(key);
				if (cached?.mtimeMs === mtimeMs) return cached.result;
				const result = analyzeIslandsShell(fs.readFileSync(file, 'utf-8'), file, exports, {
					values,
				});
				analyses.set(key, { mtimeMs, result });
				return result;
			},
		);
		for (const message of current)
			if (!warned.has(message))
				server.config.logger.warn(
					`${message} A production build fails until the shell is static.`,
					{ timestamp: true },
				);
		warned = current;
	};
}

/**
 * Every module path the server can name in #__octane_data — page entries,
 * layouts, the preHydrate hook, the data module, and root boundaries. The generated hydrate
 * entry maps each as a LITERAL `() => import('/src/…')`. Production needs the
 * map so Rollup chunks and hashes the modules; dev needs it so the imports go
 * through Vite's import analysis and share URL identity with every other
 * importer (see the hydrate-entry load hook).
 *
 * @param {ResolvedOctaneConfig | null} config
 * @returns {string[]}
 */
function collect_hydrate_module_paths(config) {
	if (!has_route_config(config)) return [];
	const cfg = /** @type {ResolvedOctaneConfig} */ (config);
	const entries = cfg.router.routes.flatMap((r) =>
		r.type === 'render'
			? [get_route_entry_path(r.entry), r.layout]
			: r.type === 'router'
				? [r.routes]
				: [],
	);
	if (cfg.router.preHydrate) entries.push(cfg.router.preHydrate);
	if (cfg.data) entries.push(cfg.data);
	entries.push(
		get_route_entry_path(cfg.rootBoundary.pending),
		get_route_entry_path(cfg.rootBoundary.catch),
	);
	return [...new Set(entries.filter((e) => typeof e === 'string'))];
}

/**
 * Narrow the production hydrate entry to the features its client graph uses.
 * Loading that graph first runs every compiled transform, so independent
 * islands and streamed signals are recorded before the entry's own lazy
 * imports reach chunking. A void root needs every page and layout the entry can
 * render proven a void `@{}` body, by the compiler's own final-code proof.
 *
 * @param {import('vite').Rollup.PluginContext} context
 * @param {ResolvedOctaneConfig} config
 * @param {string[]} entries
 * @param {ReturnType<typeof createClientBuildState>} clientBuild
 * @param {(context: any, importer: string, imports: Array<{ request: string, imported: string }>) => Promise<unknown[]>} provenVoidImports
 */
async function hydrate_entry_features(context, config, entries, clientBuild, provenVoidImports) {
	const seen = new Set();
	// Rolldown's ModuleInfo cannot tell an external import apart, and loading
	// one never settles, so each import is resolved again from its importer.
	/** @param {string} request @param {string} importer @returns {Promise<void>} */
	const visit = async (request, importer) => {
		const resolved = await context.resolve(request, importer);
		if (!resolved || resolved.external || seen.has(resolved.id)) return;
		seen.add(resolved.id);
		const info = await context.load({ id: resolved.id, resolveDependencies: true });
		await Promise.all(
			[...info.importedIds, ...info.dynamicallyImportedIds].map((id) => visit(id, resolved.id)),
		);
	};
	await Promise.all(entries.map((entry) => visit(entry, RESOLVED_VIRTUAL_HYDRATE_ID)));
	const rootBoundary = !!(config.rootBoundary.pending || config.rootBoundary.catch);
	const imports = config.router.routes
		.filter(
			/** @returns {route is RenderRoute} */
			(route) => route.type === 'render' && route.hydrate !== 'islands',
		)
		.flatMap((route) => [
			{
				request: /** @type {string} */ (get_route_entry_path(route.entry)),
				imported: get_route_entry_export_name(route.entry) ?? 'default',
			},
			...(route.layout ? [{ request: route.layout, imported: 'default' }] : []),
		]);
	return {
		rootBoundary,
		independentHydration: clientBuild.metadata().capabilities.independentHydration,
		streamedSignals: clientBuild.hasStreamedSignals,
		// A root boundary, the data module's DataRoot, or a RouterRoute's provider
		// wraps the route in a body no proof covers.
		voidRoot:
			!rootBoundary &&
			!config.data &&
			!config.router.routes.some((route) => route.type === 'router') &&
			imports.length > 0 &&
			(await provenVoidImports(context, RESOLVED_VIRTUAL_HYDRATE_ID, imports)).length ===
				imports.length,
	};
}

/**
 * The recommended Octane Vite integration. With no octane.config.ts it behaves
 * as a compiler plugin inside a normal Vite SPA; configured routes activate the
 * metaframework layer.
 *
 * Returns an ARRAY: `[octaneCompiler(options), metaPlugin]`. The first element is
 * octane/compiler's transform plugin — it owns ALL `.tsrx` compilation, picking
 * client vs server mode per-module from Vite's SSR signal (so the SAME file
 * compiles to a DOM-clone client body for the browser and to an HTML-building
 * server body when pulled via `ssrLoadModule`). The metaPlugin owns config,
 * routing, dev SSR, the client hydrate virtual module, and dev RPC.
 *
 * PRODUCTION (`vite build`, when octane.config.ts has routes): the client
 * build is redirected to `{outDir}/client` with a manifest, the hydrate entry
 * is emitted independently and linked from built index.html, and closeBundle
 * runs a second, `ssr: true` build of a generated server entry to
 * `{outDir}/server/entry.js`. Node-target adapters get the existing bootable
 * `handler`/`nodeHandler` module; webworker-target adapters get an importable
 * `createWebWorkerHandler` factory for their deployment wrapper.
 *
 * `devtools: true` enables the compiler's profile mode in DEV ONLY: profiling
 * is on in `vite dev` and fully off in `vite build` (so production tree-shakes
 * it). An explicit `profile` (true or false) always takes precedence over
 * `devtools`.
 *
 * @param {{ hmr?: boolean, output?: 'js' | 'ts', profile?: boolean, devtools?: boolean, strong?: boolean, textTypes?: import('octane/compiler/vite').OctaneVitePluginOptions['textTypes'], knownAttributeSpreads?: import('octane/compiler/vite').OctaneVitePluginOptions['knownAttributeSpreads'], domBindingFixedProps?: import('octane/compiler/vite').OctaneVitePluginOptions['domBindingFixedProps'], opaqueSignalHandles?: boolean, exclude?: string[], requireDirective?: boolean, renderers?: import('@octanejs/app-core').ExperimentalRendererConfigOptions, cssModuleConstants?: import('octane/compiler/vite').OctaneVitePluginOptions['cssModuleConstants'], dataWorker?: string, dataClient?: string, sharedWorkerHost?: 'dataWorker', data?: boolean, crossOriginIsolation?: boolean }} [inlineOptions]
 * @returns {Plugin[]}
 */
export function octane(inlineOptions = {}) {
	/** @type {ResolvedConfig} */
	let config;
	/** @type {string} */
	let root;
	/** @type {ResolvedOctaneConfig | null} */
	let octaneConfig = null;
	/** @type {ReturnType<typeof createRouter> | null} */
	let router = null;
	/** @type {boolean} */
	let isBuild = false;
	/** @type {boolean} Is this the SSR sub-build closeBundle launches? */
	let isSSRBuild = false;
	let clientBuildWritten = false;
	/**
	 * Config dependencies that select Strong mode or compiler renderers. A
	 * change requires a server restart because the neutral compiler snapshots
	 * its configuration before the first module transform.
	 * @type {Set<string>}
	 */
	const compilerConfigWatchFiles = new Set();
	/** @type {Map<string, Promise<LoadedOctaneConfig | null>>} */
	const startupConfigLoads = new Map();
	/** @type {ResolvedOctaneConfig | null} Config loaded for the build (config hook, reused in closeBundle) */
	let buildOctaneConfig = null;
	/** @type {string[]} Module paths the generated client entry maps statically (build only) */
	let staticEntries = [];
	/** @type {Record<string, string>} Static module path → emitted client chunk file */
	let staticEntryFiles = Object.create(null);
	/** @type {Record<string, import('./client-assets.js').CssPlaces>} Static module path → where it imports its CSS */
	let staticEntryCss = Object.create(null);
	/** @type {string | null} Emitted renderer-free entry for islands-only routes */
	let islandsEntryFile = null;
	/** @type {Set<string>} Vite-root paths of modules containing `module server` */
	const serverModuleModules = new Set();
	/** @type {Map<string, string>} Dev: server function id → the Vite-root path declaring it */
	const serverFunctionModules = new Map();
	/** @type {ViteDevServer | undefined} */
	let devServer;
	const clientBuild = createClientBuildState((buildId) => {
		if (!devServer) return;
		const clientGraph = devServer.environments.client.moduleGraph;
		for (const id of [RESOLVED_VIRTUAL_HYDRATE_ID, RESOLVED_VIRTUAL_ISLANDS_ID]) {
			const entry = clientGraph.getModuleById(id);
			if (entry) clientGraph.invalidateModule(entry);
		}
		devServer.ws.send('octane:independent-hydration', { buildId, enabled: false });
		devServer.ws.send({ type: 'full-reload' });
	});

	/** @param {string} id @param {string} _environment @param {{boundaryId: string, request: string}[]} templates @param {boolean} streamedSignals */
	function recordIndependentHydration(id, _environment, templates, streamedSignals) {
		const enabled = clientBuild.metadata().capabilities.independentHydration;
		clientBuild.record(root, id, templates, streamedSignals);
		if (!enabled && clientBuild.metadata().capabilities.independentHydration) {
			devServer?.ws.send('octane:independent-hydration', {
				buildId: clientBuild.buildId,
				enabled: true,
			});
		}
	}

	/**
	 * Load declarative app config early enough for the compiler plugin's own
	 * `config` hook. Cache per project root for the paired compiler/meta hooks;
	 * a dev-server restart constructs a fresh plugin instance and fresh snapshot.
	 *
	 * @param {string} projectRoot
	 * @returns {Promise<LoadedOctaneConfig | null>}
	 */
	function loadStartupConfig(projectRoot) {
		const resolvedRoot = path.resolve(projectRoot);
		let load = startupConfigLoads.get(resolvedRoot);
		if (load !== undefined) return load;
		load = octaneConfigExists(resolvedRoot)
			? loadOctaneConfigWithMetadata(resolvedRoot)
			: Promise.resolve(null);
		startupConfigLoads.set(resolvedRoot, load);
		return load;
	}

	/** @type {Plugin} */
	const metaPlugin = {
		name: '@octanejs/vite-plugin',

		/**
		 * @param {UserConfig} userConfig
		 * @param {import('vite').ConfigEnv} env
		 */
		async config(userConfig, env) {
			isBuild = env?.command === 'build';
			isSSRBuild = !!userConfig.build?.ssr;
			const projectRoot = userConfig.root ? path.resolve(userConfig.root) : process.cwd();
			const hasOctaneConfig = octaneConfigExists(projectRoot);

			const exclude = userConfig.optimizeDeps?.exclude || [];
			const base = {
				// A zero-config project is a normal Vite SPA: leave appType unset so
				// Vite retains its HTML transform and history fallback. An Octane app
				// config opts into framework routing, where SSR owns navigation and the
				// SPA fallback must not mask unmatched routes. Respect an explicit user
				// appType, and leave `vite preview` alone — production SSR is previewed
				// with `octane-preview` (it serves dist/server), not `vite preview`.
				...(hasOctaneConfig && userConfig.appType === undefined && !env?.isPreview
					? { appType: /** @type {const} */ ('custom') }
					: {}),
				optimizeDeps: {
					exclude: [
						// The compiler plugin has already added every manifest-discovered
						// raw Octane dependency to `exclude`; preserve that list here.
						...new Set([...exclude, 'octane', 'octane/compiler', ...SERVER_ONLY_ADAPTER_IDS]),
					],
				},
			};

			// Production CLIENT build (the SSR sub-build closeBundle launches passes
			// build.ssr, so it skips this): route the client bundle to
			// `{outDir}/client` and emit a manifest for the server's asset map.
			if (isBuild && !isSSRBuild) {
				if (hasOctaneConfig) {
					buildOctaneConfig = await loadOctaneConfig(projectRoot);
					if (has_route_config(buildOctaneConfig)) {
						if (!fs.existsSync(path.join(projectRoot, 'index.html'))) {
							throw new Error(
								'[@octanejs/vite-plugin] index.html not found — required for SSR builds with octane.config.ts routes.',
							);
						}
						/** @type {import('vite').UserConfig['build']} */
						const buildConfig = {
							outDir: `${buildOctaneConfig.build.outDir}/client`,
							emptyOutDir: true,
							manifest: true,
						};
						if (buildOctaneConfig.build.minify !== undefined) {
							buildConfig.minify = buildOctaneConfig.build.minify;
						}
						if (buildOctaneConfig.build.target !== undefined) {
							buildConfig.target = buildOctaneConfig.build.target;
						}
						const userModulePreload = userConfig.build?.modulePreload;
						if (userModulePreload === false) {
							buildConfig.modulePreload = false;
						} else {
							/** @type {ModulePreloadOptions} */
							const modulePreload =
								typeof userModulePreload === 'object' ? { ...userModulePreload } : {};
							const userResolveDependencies = modulePreload.resolveDependencies;
							modulePreload.resolveDependencies = (filename, dependencies, context) => {
								// Vite 8.1 emits entry dependency hints after the entry script.
								// A script that installs <base> in between can redirect those
								// root-relative requests off-origin. Static imports discover the
								// same dependencies safely from the entry module URL, so omit only
								// the redundant HTML hints; retain JS dynamic-import preloading.
								if (context.hostType === 'html') return [];
								return userResolveDependencies?.(filename, dependencies, context) ?? dependencies;
							};
							buildConfig.modulePreload = modulePreload;
						}
						const userRenderBuiltUrl = userConfig.experimental?.renderBuiltUrl;
						/** @type {RenderBuiltAssetUrl} */
						const renderBuiltUrl = (filename, context) => {
							const userResult = userRenderBuiltUrl?.(filename, context);
							if (userResult !== undefined) return userResult;

							// Vite's production module-preload helper otherwise resolves its
							// root-relative dependency URLs through document.baseURI. Generate
							// module-relative JS asset URLs so an authored <base> cannot redirect
							// route, layout, or pre-hydrate chunk preloads off the app origin.
							if (!context.ssr && context.type === 'asset' && context.hostType === 'js') {
								return { relative: true };
							}
						};
						// Only the renderer consumes the signal Action frame. Islands-only
						// documents load signals without it, so this condition moves the
						// frame and its candidate producers from the signal modules into the
						// renderer (octane's action-capability.ts). Either placement is
						// complete; it chooses which pages pay, so mixed apps keep the default.
						/** @type {UserConfig['resolve']} */
						let resolve;
						if (has_only_islands_routes(buildOctaneConfig)) {
							const { defaultClientConditions } = await import('vite');
							// Vite concatenates plugin conditions onto the user's own, and
							// replaces its defaults only when none were configured.
							resolve = {
								conditions: [
									...(userConfig.resolve?.conditions ? [] : defaultClientConditions),
									'octane-islands',
								],
							};
						}
						return {
							...base,
							...(resolve ? { resolve } : null),
							build: buildConfig,
							experimental: {
								...userConfig.experimental,
								renderBuiltUrl,
							},
						};
					}
				}
			}

			return base;
		},

		configEnvironment(name) {
			// The compiler plugin adds raw bindings. The app plugin adds core entrypoints.
			if (name === 'ssr') {
				return { resolve: { noExternal: ['octane', 'octane/compiler'] } };
			}
		},

		/**
		 * Production client build: collect every module path the server can name
		 * in #__octane_data (page entries, layouts, the preHydrate hook) so the
		 * generated hydrate entry maps them as STATIC dynamic imports Rollup can
		 * chunk and hash.
		 */
		async buildStart() {
			if (!isBuild || isSSRBuild || !has_route_config(buildOctaneConfig)) return;
			clientBuildWritten = false;
			clientBuild.begin();
			serverModuleModules.clear();
			staticEntries = collect_hydrate_module_paths(buildOctaneConfig);
			staticEntryFiles = Object.create(null);
			staticEntryCss = Object.create(null);
			// An HTML import would be coalesced with the user's module scripts.
			// Keep a native entry facade so only hydration can activate mid-stream.
			this.emitFile({
				type: 'chunk',
				id: VIRTUAL_HYDRATE_ID,
				name: 'octane-hydrate',
				preserveSignature: 'strict',
			});
			islandsEntryFile = null;
			if (has_islands_route(buildOctaneConfig)) {
				await checkIslandsShells(
					(source, importer) => this.resolve(source, importer, { skipSelf: true }),
					root,
					/** @type {ResolvedOctaneConfig} */ (buildOctaneConfig),
					(message) => this.error(message),
				);
				this.emitFile({
					type: 'chunk',
					id: VIRTUAL_ISLANDS_ID,
					name: 'octane-islands',
					preserveSignature: 'strict',
				});
			}
		},

		renderChunk(code, _chunk, _options, meta) {
			if (!code.includes(PENDING_CLIENT_BUILD_ID)) return null;
			return {
				code: code.replaceAll(PENDING_CLIENT_BUILD_ID, clientBuild.seal(meta.chunks)),
				map: null,
			};
		},

		writeBundle() {
			clientBuildWritten = true;
		},

		/**
		 * Preserve the source-to-file relation that Vite's manifest cannot express
		 * when Rolldown promotes a dynamic route entry into a shared chunk.
		 */
		async generateBundle(_options, bundle) {
			if (!isBuild || isSSRBuild || !has_route_config(buildOctaneConfig)) return;
			if (has_islands_route(buildOctaneConfig)) {
				const islandsEntry = Object.values(bundle).find(
					(output) =>
						output.type === 'chunk' && output.facadeModuleId === RESOLVED_VIRTUAL_ISLANDS_ID,
				);
				if (!islandsEntry || islandsEntry.type !== 'chunk') {
					this.error('The Octane islands entry must retain its own emitted facade.');
				}
				islandsEntryFile = islandsEntry.fileName;
				// Fail closed: an islands-only page loads this entry, the hydration
				// modules it imports lazily, and its preHydrate hook. None may reach the
				// renderer; an island that needs it loads it through its own chunk.
				const renderer = new Set();
				for (const request of ['octane', 'octane/internal/client']) {
					const resolved = await this.resolve(request, undefined, { skipSelf: true });
					if (resolved) renderer.add(resolved.id);
				}
				const preHydrate = /** @type {ResolvedOctaneConfig} */ (buildOctaneConfig).router
					.preHydrate;
				const roots = [RESOLVED_VIRTUAL_ISLANDS_ID];
				if (preHydrate) {
					const resolved = await this.resolve(preHydrate, undefined, { skipSelf: true });
					if (resolved) roots.push(resolved.id);
				}
				const seen = new Set();
				/** @type {string[]} */
				const chain = [];
				/** @param {string} id @returns {boolean} */
				const reaches = (id) => {
					if (seen.has(id)) return false;
					seen.add(id);
					chain.push(id);
					if (renderer.has(id)) return true;
					const info = this.getModuleInfo(id);
					for (const imported of [
						...(info?.importedIds ?? []),
						...(info?.dynamicallyImportedIds ?? []),
					])
						if (reaches(imported)) return true;
					chain.pop();
					return false;
				};
				for (const id of roots) {
					if (reaches(id)) {
						this.error(
							"An islands-only route's bootstrap reaches the Octane renderer through " +
								chain.join(' -> ') +
								'. Keep its preHydrate hook free of renderer imports.',
						);
					}
				}
			}
			const hydrationEntry = Object.values(bundle).find(
				(output) =>
					output.type === 'chunk' && output.facadeModuleId === RESOLVED_VIRTUAL_HYDRATE_ID,
			);
			if (!hydrationEntry || hydrationEntry.type !== 'chunk') {
				this.error('The Octane hydration entry must retain its own emitted facade.');
			}
			const staticModules = new Set();
			/** @param {string} id */
			const visitModule = (id) => {
				if (staticModules.has(id)) return;
				staticModules.add(id);
				for (const imported of this.getModuleInfo(id)?.importedIds ?? []) visitModule(imported);
			};
			visitModule(RESOLVED_VIRTUAL_HYDRATE_ID);
			const visitedChunks = new Set();
			/** @param {{fileName: string, modules: Record<string, {renderedLength: number}>, imports: string[]}} chunk */
			const validateChunk = (chunk) => {
				if (visitedChunks.has(chunk.fileName)) return;
				visitedChunks.add(chunk.fileName);
				for (const [id, module] of Object.entries(chunk.modules)) {
					// Rolldown's own helpers are in no module's imports.
					if (id === '\0rolldown/runtime.js') continue;
					if (module.renderedLength !== 0 && !staticModules.has(id)) {
						this.error(
							`Octane hydration chunking would execute an unrelated module early: ${id}. ` +
								'It shares a chunk with the code that starts every page. If one of your chunk groups put it there, keep `octane` out of its `test` and use `codeSplitting: { includeDependenciesRecursively: false, groups: […] }`. `manualChunks` has no such setting.',
						);
					}
				}
				for (const filename of chunk.imports) {
					const imported = bundle[filename];
					if (imported?.type === 'chunk') validateChunk(imported);
				}
			};
			validateChunk(hydrationEntry);
			const entryByModuleId = new Map(
				staticEntries.map((moduleId) => {
					const file = path.resolve(root, moduleId.startsWith('/') ? `.${moduleId}` : moduleId);
					return [file.split(path.sep).join('/'), moduleId];
				}),
			);
			const { isCSSRequest } = await import('vite');
			const cssFiles = new Map();
			for (const output of Object.values(bundle)) {
				if (output.type !== 'chunk') continue;
				for (const moduleId of output.moduleIds) {
					// These queries only give JavaScript a string (`?url` adds a `transform-only` module).
					if (isCSSRequest(moduleId) && !/[?&](?:inline|raw|transform-only|url)\b/.test(moduleId))
						cssFiles.set(moduleId, output.viteMetadata?.importedCss);
					const entryId = entryByModuleId.get(moduleId.split(path.sep).join('/'));
					if (entryId !== undefined) staticEntryFiles[entryId] = output.fileName;
				}
			}
			// Every page walks this graph, and asking Vite for a module is slow.
			const modules = new Map();
			for (const id of this.getModuleIds()) {
				const info = this.getModuleInfo(id);
				modules.set(id, { static: info?.importedIds, dynamic: info?.dynamicallyImportedIds });
			}
			for (const [file, entryId] of entryByModuleId)
				staticEntryCss[entryId] = findCssPlaces(file, modules, cssFiles);
		},

		async configResolved(resolvedConfig) {
			root = resolvedConfig.root;
			config = resolvedConfig;
		},

		async resolveId(id, _importer, options) {
			// Browser stub for server-only adapter packages imported from client code.
			if (!options?.ssr && SERVER_ONLY_ADAPTER_IDS.has(id)) {
				return RESOLVED_ADAPTER_BROWSER_STUB_ID;
			}
			if (id === VIRTUAL_HYDRATE_ID) {
				return RESOLVED_VIRTUAL_HYDRATE_ID;
			}
			if (id === VIRTUAL_ISLANDS_ID) {
				return RESOLVED_VIRTUAL_ISLANDS_ID;
			}
			return null;
		},

		async load(id) {
			if (id === RESOLVED_ADAPTER_BROWSER_STUB_ID) {
				return create_adapter_browser_stub_source();
			}
			if (id === RESOLVED_VIRTUAL_HYDRATE_ID) {
				// Production builds pass the routes' module paths (collected in
				// buildStart) so Rollup bundles them. Dev ALSO needs the literal map —
				// not for chunking (dev serves any module by URL) but for MODULE
				// IDENTITY on a hot server: the codegen's fallback `dynamicImport(path)`
				// is hidden from Vite's import analysis, so it fetches the BARE url
				// while the page's own import chain fetches the analyzed url (`?import`
				// for non-JS extensions, `?t=` stamps after an HMR invalidation). Two
				// urls = two browser module instances — e.g. two app-router singletons,
				// where preHydrate commits matches on one and the page renders the
				// empty other, breaking hydration on every reload until the dev server
				// restarts. Literal `import('/src/…')` entries go through import
				// analysis and share url identity with every other importer.
				let entries = staticEntries;
				// A watch rebuild can add a feature after this entry has loaded.
				const features =
					isBuild && config.build.watch == null && buildOctaneConfig
						? await hydrate_entry_features(
								this,
								buildOctaneConfig,
								entries,
								clientBuild,
								compilerPlugin.api.provenVoidImports,
							)
						: null;
				const loaded = isBuild
					? buildOctaneConfig
					: (octaneConfig ?? (await loadStartupConfig(root))?.config ?? null);
				if (!isBuild) entries = collect_hydrate_module_paths(loaded);
				const file = write_project_generated_file(
					config,
					'client-entry.js',
					create_client_entry_source({
						configPath: to_vite_root_import(getOctaneConfigPath(root), root),
						staticEntries: entries,
						clientBuildId: clientBuild.buildId,
						devClientBuild: !isBuild,
						...features,
						data: Boolean(loaded?.data),
						router: loaded?.router.routes.some((route) => route.type === 'router') ?? false,
					}),
				);
				return fs.readFileSync(file, 'utf-8');
			}
			if (id === RESOLVED_VIRTUAL_ISLANDS_ID) {
				// The shell's modules never load on an islands-only page. The preHydrate
				// hook is its only static entry; islands resolve through their manifest.
				const loaded = isBuild
					? buildOctaneConfig
					: (octaneConfig ?? (await loadStartupConfig(root))?.config ?? null);
				const preHydrate = loaded?.router.preHydrate;
				const file = write_project_generated_file(
					config,
					'islands-entry.js',
					create_islands_entry_source({
						configPath: to_vite_root_import(getOctaneConfigPath(root), root),
						staticEntries: preHydrate ? [preHydrate] : [],
						clientBuildId: clientBuild.buildId,
						devClientBuild: !isBuild,
					}),
				);
				return fs.readFileSync(file, 'utf-8');
			}
			return null;
		},

		/**
		 * Observe the compiler's client output after the pre-transform. A generated
		 * __serverRpc or __serverRpcStream call is an exact, syntax-level signal that
		 * this source owns a `module server`, including through its `?server`
		 * stubs. Production uses the collected paths as static SSR imports; dev
		 * RPC loads a function's module on its first call.
		 */
		transform(code, id, options) {
			if (options?.ssr || !is_octane_module_path(id.split('?')[0])) return null;
			if (!code.includes('_$__serverRpc')) return null;
			const file = id.split('?')[0];
			const relative = path.relative(root, file);
			const isWithinRoot =
				relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
			const moduleId = isWithinRoot ? '/' + relative.split(path.sep).join('/') : file;
			if (isBuild) {
				serverModuleModules.add(moduleId);
			} else {
				for (const [, hash] of code.matchAll(SERVER_RPC_ID)) {
					serverFunctionModules.set(hash, moduleId);
				}
			}
			return null;
		},

		/**
		 * Dev SSR middleware. Registered as a pre-hook (no return) so it runs
		 * BEFORE Vite's HTML fallback. Config is loaded lazily on first request
		 * (ssrLoadModule isn't ready when configureServer runs).
		 *
		 * @param {ViteDevServer} vite
		 */
		configureServer(vite) {
			devServer = vite;
			vite.ws.on('octane:independent-hydration', (_data, client) => {
				client.send('octane:independent-hydration', {
					buildId: clientBuild.buildId,
					enabled: clientBuild.metadata().capabilities.independentHydration,
				});
			});
			if (compilerConfigWatchFiles.size > 0) {
				vite.watcher.add([...compilerConfigWatchFiles]);
			}
			/** @type {Promise<void> | null} */
			let initPromise = null;
			/** @type {number} */
			let lastConfigErrorMtimeMs = 0;
			const warnIslandsShells = createIslandsShellWarnings(vite, root);

			async function ensureConfigLoaded() {
				if (octaneConfig && router) return;
				if (initPromise) {
					await initPromise;
					return;
				}

				const configPath = getOctaneConfigPath(root);
				if (!octaneConfigExists(root)) return;

				if (lastConfigErrorMtimeMs) {
					try {
						const stat = fs.statSync(configPath);
						if (stat.mtimeMs <= lastConfigErrorMtimeMs) return;
					} catch {
						return;
					}
				}

				let preLoadMtimeMs;
				try {
					preLoadMtimeMs = fs.statSync(configPath).mtimeMs;
				} catch {
					preLoadMtimeMs = 0;
				}

				initPromise = (async () => {
					const nextConfig = await loadOctaneConfig(root, { vite });
					octaneConfig = nextConfig;
					router = has_route_config(nextConfig) ? createRouter(nextConfig.router.routes) : null;
					if (router) {
						console.log(
							`[@octanejs/vite-plugin] Loaded ${nextConfig.router.routes.length} routes from octane.config.ts`,
						);
					}
				})()
					.catch((error) => {
						lastConfigErrorMtimeMs = preLoadMtimeMs;
						throw error;
					})
					.finally(() => {
						initPromise = null;
					});

				await initPromise;
			}

			vite.middlewares.use(function octaneDevMiddleware(req, res, next) {
				(async () => {
					try {
						await ensureConfigLoaded();
					} catch (error) {
						vite.ssrFixStacktrace(/** @type {Error} */ (error));
						console.error('[@octanejs/vite-plugin] Failed to load octane.config.ts:', error);
						next();
						return;
					}

					if (!router || !octaneConfig) {
						next();
						return;
					}

					const url = nodeRequestUrl(req);
					const method = req.method || 'GET';

					// RPC requests for `module server` declarations.
					if (is_rpc_request(url.pathname)) {
						await handleRpcRequest(
							req,
							res,
							vite,
							octaneConfig.server.trustProxy,
							octaneConfig,
							serverFunctionModules,
						);
						return;
					}

					const match = router.match(method, url.pathname);
					if (!match) {
						next();
						return;
					}

					// A catch-all RenderRoute ('/*splat') or RouterRoute also matches every module /
					// asset / Vite-internal request. Those belong to Vite's transform
					// middleware, not SSR — skip them BEFORE the (per-request) config
					// reload below so module requests stay cheap. ServerRoutes are not
					// filtered: an explicit '/api/data.json' endpoint is legitimate.
					// The file roots let extension-bearing PAGE urls (/docs/v2.0,
					// /users/jane.doe) SSR — only paths naming a real file are Vite's.
					const fileRoots = [config.root];
					if (typeof config.publicDir === 'string' && config.publicDir !== '') {
						fileRoots.push(config.publicDir);
					}
					if (match.route.type !== 'server' && isViteOwnedUrl(url, fileRoots)) {
						next();
						return;
					}

					try {
						// Reload config so route edits are picked up (dev HMR for routes).
						const previousRoutes = octaneConfig.router.routes;
						const freshConfig = await loadOctaneConfig(root, { vite });
						if (freshConfig) octaneConfig = freshConfig;
						if (JSON.stringify(previousRoutes) !== JSON.stringify(octaneConfig.router.routes)) {
							console.log(
								`[@octanejs/vite-plugin] Detected route changes. Reloaded ${octaneConfig.router.routes.length} routes`,
							);
						}
						router = createRouter(octaneConfig.router.routes);

						const freshMatch = router.match(method, url.pathname);
						if (!freshMatch) {
							next();
							return;
						}
						if (freshMatch.route.type === 'render' && freshMatch.route.hydrate === 'islands') {
							// A shell module that fails to parse reports through its SSR load.
							await warnIslandsShells(octaneConfig).catch(() => {});
						}

						const request = nodeRequestToWebRequest(req, res, {
							trustProxy: octaneConfig.server.trustProxy,
						});
						const context = createContext(request, freshMatch.params);
						Object.defineProperty(context, 'clientBuild', { get: () => clientBuild.metadata() });
						const globalMiddlewares = octaneConfig.middlewares;
						const asyncContext = getDevAsyncContext(octaneConfig);
						setRequestContextSource(asyncContext);
						const signalOwners = await loadDevSignalRequestHooks(vite);
						const origin = new URL(request.url).origin;
						const response = await runServerRequest(
							asyncContext,
							{
								origin,
								context,
								serverCallHost: createServerCallHost(context, {
									asyncContext,
									middlewares: globalMiddlewares,
									origin,
								}),
							},
							signalOwners,
							async () => {
								const route = freshMatch.route;
								if (route.type !== 'server') {
									return runMiddlewareChain(
										context,
										globalMiddlewares,
										route.before || [],
										async () =>
											handleRenderRoute(
												route,
												context,
												vite,
												octaneConfig ?? undefined,
												clientBuild.independentHydration(),
												() => clientBuild.metadata(),
											),
										[],
									);
								}
								return handleServerRoute(route, context, globalMiddlewares);
							},
						);

						setDevServerHeaders(res, vite);
						await sendWebResponse(res, response);
					} catch (error) {
						console.error('[@octanejs/vite-plugin] Request error:', error);
						vite.ssrFixStacktrace(/** @type {Error} */ (error));
						// sendWebResponse already aborted a response whose headers were sent.
						if (res.headersSent) return;
						setDevServerHeaders(res, vite);
						res.statusCode = 500;
						res.setHeader('Content-Type', 'text/html');
						res.end(
							`<pre style="color:red;background:#1a1a1a;padding:2rem;margin:0;">${escapeHtml(
								error instanceof Error ? error.stack || error.message : String(error),
							)}</pre>`,
						);
					}
				})().catch((err) => {
					console.error('[@octanejs/vite-plugin] Unhandled middleware error:', err);
					if (!res.headersSent) {
						res.statusCode = 500;
						res.end('Internal Server Error');
					}
				});
			});
		},

		/**
		 * HMR: let self-accepting client modules update normally; otherwise
		 * invalidate the matching SSR modules so the next SSR request recompiles,
		 * and full-reload. (octane has no compile-time CSS cache — styles ride
		 * `injectStyle` calls in the compiled body — so there is no CSS to diff.)
		 */
		hotUpdate: {
			order: 'pre',
			async handler({ file, modules, server }) {
				if (this.environment.name !== 'client') return;
				if (compilerConfigWatchFiles.has(path.resolve(file))) {
					// Strong mode and renderer metadata are immutable compiler inputs.
					// Restart so later transforms cannot mix old and new configuration.
					await server.restart();
					return [];
				}
				if (has_route_config(octaneConfig)) clientBuild.noteHotUpdate();
				if (
					has_route_config(octaneConfig) &&
					clientBuild.hasStatefulModules &&
					(modules.length > 0 || is_octane_module_path(file))
				) {
					clientBuild.invalidate(file);
					for (const id of [RESOLVED_VIRTUAL_HYDRATE_ID, RESOLVED_VIRTUAL_ISLANDS_ID]) {
						const entry = this.environment.moduleGraph.getModuleById(id);
						if (entry) this.environment.moduleGraph.invalidateModule(entry);
					}
					const ssrModules = server.environments.ssr?.moduleGraph.getModulesByFile(file);
					if (ssrModules)
						for (const mod of ssrModules) server.environments.ssr.moduleGraph.invalidateModule(mod);
					this.environment.hot.send({ type: 'full-reload' });
					return [];
				}
				if (modules.length > 0 && modules.every((m) => m.isSelfAccepting)) return;
				if (!is_octane_module_path(file)) return;

				const ssr = server.environments.ssr;
				if (ssr) {
					const ssrModules = ssr.moduleGraph.getModulesByFile(file);
					if (ssrModules) {
						for (const mod of ssrModules) ssr.moduleGraph.invalidateModule(mod);
					}
				}
				this.environment.hot.send({ type: 'full-reload' });
				return [];
			},
		},

		/**
		 * Link the already hashed, independent entry after Vite rewrites HTML
		 * module scripts. Its identity marker survives and no user script becomes
		 * part of an early streaming activation. Dev injects its virtual URL in
		 * middleware and does not enter this branch.
		 */
		transformIndexHtml: {
			order: 'post',
			handler(html, context) {
				if (!isBuild || isSSRBuild || !has_route_config(buildOctaneConfig)) return html;
				const entries = Object.values(context.bundle ?? {}).filter(
					(output) =>
						output.type === 'chunk' && output.facadeModuleId === RESOLVED_VIRTUAL_HYDRATE_ID,
				);
				if (entries.length !== 1 || entries[0].type !== 'chunk') {
					throw new Error(
						'Built HTML must identify exactly one independent Octane hydration entry.',
					);
				}
				return injectHydrationEntry(
					html,
					hydrationEntryUrl(entries[0].fileName, context.filename, config),
					HYDRATION_NONCE_PLACEHOLDER,
				);
			},
		},

		/**
		 * Production: after the client build completes, build the server bundle.
		 * Reads the client manifest into a per-route asset map, generates the
		 * server entry (server/virtual-entry.js), and runs a second Vite build
		 * with `ssr: true` into `{outDir}/server`. The built index.html MOVES
		 * from dist/client to dist/server — it is the SSR template (with
		 * unresolved `<!--ssr-*-->` placeholders), and leaving it in the static
		 * dir would shadow the SSR handler at `/` on filesystem-first platforms.
		 */
		async closeBundle() {
			if (!isBuild || isSSRBuild || !clientBuildWritten || !has_route_config(buildOctaneConfig))
				return;
			const cfg = /** @type {ResolvedOctaneConfig} */ (buildOctaneConfig);
			const webWorkerServer = cfg.adapter?.serverTarget === 'webworker';

			console.log('[@octanejs/vite-plugin] Client build done. Building the server bundle…');

			const outDir = cfg.build.outDir;
			const clientOutDir = path.join(root, outDir, 'client');
			const serverOutDir = path.join(root, outDir, 'server');

			// ------------------------------------------------------------------
			// Client manifest → per-route asset map (stylesheet + modulepreload
			// tags the production server emits for the matched route).
			// ------------------------------------------------------------------
			const manifestPath = path.join(clientOutDir, '.vite', 'manifest.json');
			/** @type {Record<string, { file: string, src?: string, css?: string[], imports?: string[], dynamicImports?: string[] }>} */
			let clientManifest = {};
			if (fs.existsSync(manifestPath)) {
				clientManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
			} else {
				console.warn(
					`[@octanejs/vite-plugin] Client manifest not found at ${manifestPath} — per-route asset preloading disabled`,
				);
			}

			const clientAssetMap = createClientAssetMap(
				clientManifest,
				staticEntries,
				staticEntryFiles,
				staticEntryCss,
			);
			const completedClientBuild = JSON.parse(
				fs.readFileSync(path.join(clientOutDir, 'octane-client-build.json'), 'utf8'),
			);
			if (
				completedClientBuild?.version !== 1 ||
				completedClientBuild.buildId !== clientBuild.buildId ||
				completedClientBuild.mode !== 'production' ||
				typeof completedClientBuild.capabilities?.independentHydration !== 'boolean'
			) {
				throw new Error('[@octanejs/vite-plugin] Incompatible completed client build metadata.');
			}
			const independentHydrationPath = path.join(
				clientOutDir,
				INDEPENDENT_HYDRATION_MANIFEST_FILENAME,
			);
			const independentHydrationManifest = fs.existsSync(independentHydrationPath)
				? JSON.parse(fs.readFileSync(independentHydrationPath, 'utf-8'))
				: null;
			if (
				independentHydrationManifest !== null &&
				independentHydrationManifest.buildId !== completedClientBuild.buildId
			) {
				throw new Error(
					'[@octanejs/vite-plugin] Independent hydration and client build metadata disagree.',
				);
			}
			if (
				completedClientBuild.capabilities.independentHydration &&
				independentHydrationManifest === null
			) {
				throw new Error(
					'[@octanejs/vite-plugin] Client build is missing independent hydration metadata.',
				);
			}

			// The manifest was only needed here; leaving .vite/ in dist/client would
			// publish source file paths through the static server.
			fs.rmSync(path.join(clientOutDir, '.vite'), { recursive: true, force: true });

			// ------------------------------------------------------------------
			// Generate the server entry and build it (ssr: true). The build loads
			// the app's vite.config from `root`, so the octane compiler instance
			// there compiles .tsrx in server mode — do NOT add octane() here.
			// ------------------------------------------------------------------
			const serverEntryFile = write_project_generated_file(
				config,
				'server-entry.js',
				generateServerEntry({
					routes: cfg.router.routes,
					octaneConfigPath: getOctaneConfigPath(root),
					rootBoundary: cfg.rootBoundary,
					data: cfg.data,
					dataRootModuleId: requireFromPlugin.resolve('@octanejs/app-core/data-root'),
					rpcModulePaths: [...serverModuleModules],
					clientAssetMap,
					clientBuild: completedClientBuild,
					independentHydrationManifest,
					islandsEntry:
						islandsEntryFile === null
							? null
							: hydrationEntryUrl(islandsEntryFile, path.join(root, 'index.html'), config),
					...(webWorkerServer ? { mode: 'webworker' } : null),
					// The virtual entry has no filesystem importer, so resolve app-core
					// from this package before handing source to Vite. This also works
					// when app-core is nested under the plugin by a package manager.
					configModuleId: requireFromPlugin.resolve('@octanejs/app-core/config'),
					productionModuleId: requireFromPlugin.resolve('@octanejs/app-core/production'),
					nodeModuleId: requireFromPlugin.resolve('@octanejs/app-core/node'),
				}),
			);

			const VIRTUAL_SERVER_ENTRY_ID = 'virtual:octane-server-entry';
			const RESOLVED_VIRTUAL_SERVER_ENTRY_ID = '\0' + VIRTUAL_SERVER_ENTRY_ID;
			/** @type {Plugin} */
			const virtualEntryPlugin = {
				name: 'octane-virtual-server-entry',
				resolveId(id) {
					if (id === VIRTUAL_SERVER_ENTRY_ID) return RESOLVED_VIRTUAL_SERVER_ENTRY_ID;
				},
				load(id) {
					if (id === RESOLVED_VIRTUAL_SERVER_ENTRY_ID) {
						return fs.readFileSync(serverEntryFile, 'utf-8');
					}
				},
			};

			const { build: viteBuild } = await import('vite');
			await viteBuild({
				root,
				appType: 'custom',
				// Vite deliberately preserves process.env references in SSR/library
				// output. Pin build intent here so Rollup can remove Octane's complete
				// development error table even when the server bundle is not minified.
				define: { 'process.env.NODE_ENV': JSON.stringify('production') },
				plugins: [virtualEntryPlugin],
				resolve: {
					alias: [
						// octane.config.ts imports RenderRoute/defineConfig from the BARE
						// package — alias it to the config-surface facade so the bundle
						// carries neither the compiler nor the dev middleware. Subpaths
						// ('/production', '/node') resolve normally and ARE bundled.
						{
							find: /^@octanejs\/vite-plugin$/,
							replacement: fileURLToPath(new URL('./config-entry.js', import.meta.url)),
						},
					],
				},
				build: {
					outDir: serverOutDir,
					emptyOutDir: true,
					ssr: true,
					target: cfg.build.target,
					minify: cfg.build.minify ?? false,
					rollupOptions: {
						input: VIRTUAL_SERVER_ENTRY_ID,
						// Cloudflare's nodejs_compat exposes `node:` modules directly.
						// Preserve application imports as well as Octane's current runtime
						// dependencies instead of replacing them with browser shims.
						...(webWorkerServer ? { external: [/^node:/] } : null),
						output: {
							entryFileNames: ENTRY_FILENAME,
							format: 'esm',
						},
					},
				},
				ssr: {
					...(webWorkerServer ? { target: 'webworker' } : null),
					// Self-contained server bundle: everything except node builtins is
					// bundled, so dist/server deploys without node_modules. 'vite'
					// stays external as a guard — nothing should reach it (the facade
					// alias keeps load-config's dynamic import out of the graph).
					noExternal: true,
					external: ['vite'],
				},
			});

			// The built index.html is the SSR template — move it out of the static
			// client dir (see hook doc above).
			const clientHtml = path.join(clientOutDir, 'index.html');
			if (fs.existsSync(clientHtml)) {
				fs.renameSync(clientHtml, path.join(serverOutDir, 'index.html'));
			}
			fs.renameSync(
				path.join(clientOutDir, 'octane-client-build.json'),
				path.join(serverOutDir, 'octane-client-build.json'),
			);
			if (independentHydrationManifest !== null) {
				fs.renameSync(
					independentHydrationPath,
					path.join(serverOutDir, INDEPENDENT_HYDRATION_MANIFEST_FILENAME),
				);
			}

			console.log(`[@octanejs/vite-plugin] Server build complete: ${path.join(outDir, 'server')}`);
			if (!webWorkerServer) {
				console.log(
					`[@octanejs/vite-plugin] Start with: node ${outDir}/server/${ENTRY_FILENAME} (or octane-preview)`,
				);
			}

			// ------------------------------------------------------------------
			// Deploy adapter (SvelteKit-style): with both bundles on disk, let the
			// config's adapter restructure them for its platform (e.g.
			// @octanejs/adapter-vercel emits `.vercel/output`).
			// ------------------------------------------------------------------
			if (cfg.adapter?.adapt) {
				const adapterName = cfg.adapter.name ?? 'adapter';
				console.log(`[@octanejs/vite-plugin] Running ${adapterName} adapt()…`);
				await cfg.adapter.adapt({
					root,
					outDir,
					clientDir: clientOutDir,
					serverDir: serverOutDir,
					log: (message) => console.log(message),
				});
			}
		},
	};

	// Forward compiler options. `exclude` lists ad-hoc path fragments the
	// compiler's `.ts`/`.js` hook-slotting pass must skip. Hand-slot-forwarding
	// bindings should not need it: they declare
	// `"octane": { "hookSlots": { "manual": ["src"] } }` in their own package.json and the
	// compiler plugin skips those directories via a nearest-manifest lookup.
	// Other installed raw-source Octane packages are transformed automatically.
	/**
	 * @type {{
	 *   hmr?: boolean,
	 *   output?: 'js' | 'ts',
	 *   profile?: boolean | 'auto',
	 *   strong?: boolean,
	 *   strongDependencies?: import('octane/compiler/vite').OctaneVitePluginOptions['strongDependencies'],
	 *   strongImports?: boolean,
	 *   textTypes?: import('octane/compiler/vite').OctaneVitePluginOptions['textTypes'],
	 *   knownAttributeSpreads?: import('octane/compiler/vite').OctaneVitePluginOptions['knownAttributeSpreads'],
	 *   domBindingFixedProps?: import('octane/compiler/vite').OctaneVitePluginOptions['domBindingFixedProps'],
	 *   opaqueSignalHandles?: boolean,
	 *   exclude?: string[],
	 *   requireDirective?: boolean,
	 *   renderers?: import('@octanejs/app-core').ExperimentalRendererConfigOptions,
	 *   cssModuleConstants?: import('octane/compiler/vite').OctaneVitePluginOptions['cssModuleConstants'],
	 *   dataWorker?: string,
	 *   dataClient?: string,
	 *   sharedWorkerHost?: 'dataWorker',
	 *   data?: boolean,
	 *   crossOriginIsolation?: boolean,
	 *   __onIndependentWidgets?: (id: string, environment: string, templates: any[], streamedSignals: boolean) => void,
	 *   __clientBuildId?: () => string,
	 * }}
	 */
	const compilerOptions = {
		__onIndependentWidgets: recordIndependentHydration,
		__clientBuildId: () => clientBuild.buildId,
	};
	if (inlineOptions.hmr !== undefined) compilerOptions.hmr = inlineOptions.hmr;
	if (inlineOptions.output !== undefined) compilerOptions.output = inlineOptions.output;
	// Explicit `profile` wins; otherwise `devtools: true` opts into the
	// command-aware `'auto'` signal the compiler resolves to DEV-only profiling.
	if (inlineOptions.profile !== undefined) compilerOptions.profile = inlineOptions.profile;
	else if (inlineOptions.devtools === true) compilerOptions.profile = 'auto';
	if (inlineOptions.strong !== undefined) compilerOptions.strong = inlineOptions.strong;
	if (inlineOptions.textTypes !== undefined) compilerOptions.textTypes = inlineOptions.textTypes;
	if (inlineOptions.knownAttributeSpreads !== undefined) {
		compilerOptions.knownAttributeSpreads = inlineOptions.knownAttributeSpreads;
	}
	if (inlineOptions.domBindingFixedProps !== undefined) {
		compilerOptions.domBindingFixedProps = inlineOptions.domBindingFixedProps;
	}
	if (inlineOptions.opaqueSignalHandles !== undefined) {
		compilerOptions.opaqueSignalHandles = inlineOptions.opaqueSignalHandles;
	}
	if (inlineOptions.exclude !== undefined) compilerOptions.exclude = inlineOptions.exclude;
	if (inlineOptions.requireDirective !== undefined) {
		compilerOptions.requireDirective = inlineOptions.requireDirective;
	}
	if (inlineOptions.renderers !== undefined) compilerOptions.renderers = inlineOptions.renderers;
	if (inlineOptions.cssModuleConstants !== undefined) {
		compilerOptions.cssModuleConstants = inlineOptions.cssModuleConstants;
	}
	if (inlineOptions.dataWorker !== undefined) compilerOptions.dataWorker = inlineOptions.dataWorker;
	if (inlineOptions.dataClient !== undefined) compilerOptions.dataClient = inlineOptions.dataClient;
	if (inlineOptions.sharedWorkerHost !== undefined) {
		compilerOptions.sharedWorkerHost = inlineOptions.sharedWorkerHost;
	}
	if (inlineOptions.data !== undefined) compilerOptions.data = inlineOptions.data;
	if (inlineOptions.crossOriginIsolation !== undefined) {
		compilerOptions.crossOriginIsolation = inlineOptions.crossOriginIsolation;
	}
	const compilerPlugin = /** @type {Plugin} */ (octaneCompiler(compilerOptions));
	const compilerConfigHook = compilerPlugin.config;
	if (typeof compilerConfigHook === 'function') {
		compilerPlugin.config = function compilerConfigWithAppOptions(userConfig, env) {
			const projectRoot = userConfig.root ? path.resolve(userConfig.root) : process.cwd();
			// Inline `renderers` and `strong` override app config independently.
			// `strongDependencies` and `strongImports` come only from octane.config.ts,
			// so they are always read.
			const configPath = getOctaneConfigPath(projectRoot);
			if (!octaneConfigExists(projectRoot)) {
				if (inlineOptions.renderers === undefined) delete compilerOptions.renderers;
				if (inlineOptions.strong === undefined) delete compilerOptions.strong;
				delete compilerOptions.strongDependencies;
				delete compilerOptions.strongImports;
				compilerConfigWatchFiles.clear();
				// A new app config can introduce Strong mode or renderer rules.
				compilerConfigWatchFiles.add(path.resolve(configPath));
				return compilerConfigHook.call(this, userConfig, env);
			}

			return loadStartupConfig(projectRoot).then((loaded) => {
				const config = /** @type {LoadedOctaneConfig} */ (loaded);
				if (inlineOptions.renderers === undefined) {
					compilerOptions.renderers = config.config.compiler.renderers;
				}
				if (inlineOptions.strong === undefined) {
					compilerOptions.strong = config.config.compiler.strong;
				}
				compilerOptions.strongDependencies = config.config.compiler.strongDependencies;
				compilerOptions.strongImports = config.config.compiler.strongImports;
				compilerConfigWatchFiles.clear();
				for (const file of [...config.dependencies, ...config.missingDependencies]) {
					compilerConfigWatchFiles.add(path.resolve(file));
				}
				return compilerConfigHook.call(this, userConfig, env);
			});
		};
	}
	// The compiler plugin is untyped JS (its `enforce` infers as `string`).
	return [compilerPlugin, metaPlugin];
}

// Mainly to enforce types / DX.
export function defineConfig(/** @type {OctaneConfigOptions} */ options) {
	return options;
}

// ============================================================================
// Dev-server HTTP helpers — nodeRequestToWebRequest / sendWebResponse live in
// server/node-http.js (shared with the production server + serverless wrapper).
// ============================================================================

// Headers that frame one body's bytes. Vite sets its own for the bodies it
// serves; a configured value would misframe the bodies written here.
const BODY_FRAMING_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding']);

/**
 * Vite adds `server.headers`, and with them the `crossOriginIsolation` headers,
 * only to the responses its own middlewares serve. Set them on a response
 * Octane's dev middleware writes itself, before that response's own headers,
 * which replace any of the same name.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {import('vite').ViteDevServer} vite
 */
function setDevServerHeaders(res, vite) {
	for (const [name, value] of Object.entries(vite.config.server.headers ?? {})) {
		if (value !== undefined && !BODY_FRAMING_HEADERS.has(name.toLowerCase())) {
			res.setHeader(name, value);
		}
	}
}

/**
 * Handle a dev RPC request for `module server` declarations.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {import('vite').ViteDevServer} vite
 * @param {boolean} trustProxy
 * @param {OctaneConfigOptions | null} config
 * @param {Map<string, string>} serverFunctionModules
 */
async function handleRpcRequest(req, res, vite, trustProxy, config, serverFunctionModules) {
	try {
		const webRequest = nodeRequestToWebRequest(req, res, { trustProxy });
		const asyncContext = getDevAsyncContext(config);
		const signalOwners = await loadDevSignalRequestHooks(vite);
		// A function registers when its module evaluates. Load a module only the
		// browser has reached, such as a lazy route's `?server` import, before
		// middleware asks which function a call names.
		/** @param {string} hash */
		const loadServerFunction = async (hash) => {
			const moduleId = serverFunctionModules.get(hash);
			if (moduleId === undefined) return;
			const rpcModules = /** @type {any} */ (globalThis).rpc_modules ?? createRpcRegistry();
			/** @type {any} */ (globalThis).rpc_modules = rpcModules;
			if (!rpcModules.has(hash)) await vite.ssrLoadModule(moduleId);
		};
		await loadServerFunction(new URL(webRequest.url).pathname.slice(RPC_PATH_PREFIX.length));

		const response = await handleServerRpcRequest(webRequest, {
			async resolveFunction(hash) {
				const rpcModules = /** @type {any} */ (globalThis).rpc_modules;
				if (!rpcModules) return null;
				const moduleInfo = rpcModules.get(hash);
				if (!moduleInfo) return null;
				const [filePath, funcName] = moduleInfo;
				const module = await vite.ssrLoadModule(filePath);
				const server = module._$_server_$_;
				if (!server || !server[funcName]) return null;
				return server[funcName];
			},
			describeFunction(hash) {
				const rpcModules = /** @type {any} */ (globalThis).rpc_modules;
				const moduleInfo = rpcModules?.get(hash);
				if (!moduleInfo) return null;
				const [filePath, funcName] = moduleInfo;
				return { module: filePath, export: funcName };
			},
			async executeServerFunction(fn, body, context) {
				const { executeServerFunction } = await vite.ssrLoadModule('octane/server');
				return executeServerFunction(fn, body, context);
			},
			async streamServerFunction(fn, body, context, limits) {
				const { executeServerFunctionStream } = await vite.ssrLoadModule('octane/server');
				return executeServerFunctionStream(fn, body, context, limits);
			},
			async batchServerFunctions(body, invoke, limits) {
				const { executeServerFunctionBatch } = await vite.ssrLoadModule('octane/server');
				return executeServerFunctionBatch(
					body,
					(/** @type {Parameters<typeof invoke>[0]} */ member, /** @type {AbortSignal} */ signal) =>
						loadServerFunction(member.hash).then(() => invoke(member, signal)),
					limits,
				);
			},
			resultLimits: config?.server?.rpc?.resultLimits,
			asyncContext,
			signalOwners,
			trustProxy,
			middlewares: config?.middlewares ?? [],
			allowedOrigins: config?.server?.rpc?.allowedOrigins,
			maxBodyBytes: config?.server?.rpc?.maxBodyBytes,
		});

		setDevServerHeaders(res, vite);
		await sendWebResponse(res, response);
	} catch (error) {
		console.error('[@octanejs/vite-plugin] RPC error:', error);
		// sendWebResponse already aborted a response whose headers were sent.
		if (res.headersSent) return;
		setDevServerHeaders(res, vite);
		res.statusCode = 500;
		res.setHeader('Content-Type', 'application/json');
		res.end(JSON.stringify({ error: 'Internal Server Error' }));
	}
}

/**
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
