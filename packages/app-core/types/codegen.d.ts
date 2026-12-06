import type { RootBoundaryOptions, Route } from '@octanejs/app-core';
import type { ClientAssetEntry } from '@octanejs/app-core/production';

export const RESOLVED_ADAPTER_BROWSER_STUB_ID: '\0octane:adapter-browser-stub';
export const SERVER_ONLY_ADAPTER_IDS: Set<string>;
export function create_adapter_browser_stub_source(): string;

export interface GeneratedProjectOptions {
	root: string;
	cacheDir?: string;
	generatedDir?: string;
}

export function get_project_generated_dir(options: GeneratedProjectOptions): string;
export function write_project_generated_file(
	options: GeneratedProjectOptions,
	name: string,
	source: string,
): string;

export interface StaticClientEntry {
	/** Stable ID serialized in hydration data. */
	id: string;
	/** Bundler-resolvable import specifier emitted in generated source. */
	specifier: string;
}

export interface IndependentClientEntry {
	/** Opaque module ID written into the independent hydration build manifest. */
	id: string;
	/** Bundler-resolvable compiler query whose default export is the activator. */
	specifier: string;
}

export interface ClientEntryOptions {
	configPath?: string;
	staticEntries?: Array<string | StaticClientEntry>;
	independentEntries?: IndependentClientEntry[];
	/** Immutable token embedded before the client bundle is hashed. */
	clientBuildId?: string;
	/** Trusted bundler expression (for example Rspack's __webpack_hash__). */
	clientBuildIdExpression?: string;
	/** Subscribe to Vite's current-build capability discovery in development. */
	devClientBuild?: boolean;
	resolveImport?: (id: string) => string;
	runtimeModuleId?: string;
	generatedBy?: string;
	/**
	 * The config names a `data` module: open the page's store from the server's
	 * seed and render the route inside `DataRoot`. Off by default.
	 */
	data?: boolean;
	/** App-core's `DataRoot` module, compiled for the client. */
	dataRootModuleId?: string;
	/** App-core's browser-safe seeds module. */
	seedsModuleId?: string;
	/**
	 * The config has a RouterRoute: hydrate a document whose route data names a
	 * `router` module through `octane/router`, from the `router` route seed.
	 * Off by default.
	 */
	router?: boolean;
	/** `octane/router`, compiled for the client. */
	routerModuleId?: string;
}

export function create_client_entry_source(options?: ClientEntryOptions): string;
/** The renderer-free entry for `hydrate: 'islands'` routes; it never imports `octane`. */
export function create_islands_entry_source(options?: ClientEntryOptions): string;

export interface ServerEntryOptions {
	routes: Route[];
	octaneConfigPath: string;
	rootBoundary?: RootBoundaryOptions;
	/** The config's `data` module: project-root ID of its store opener. */
	data?: string;
	/** App-core's `DataRoot` module, compiled for the server. */
	dataRootModuleId?: string;
	rpcModulePaths?: string[];
	clientAssetMap?: Record<string, ClientAssetEntry>;
	/** JSON file resolved beside the built server entry at module evaluation. */
	clientAssetMapFile?: string;
	clientBuild?: import('@octanejs/app-core/production').ClientBuildManifest;
	/** Required completed-client metadata; a missing file is an error. */
	clientBuildFile?: string;
	/** Completed client-build metadata for strict independent Hydrate boundaries. */
	independentHydrationManifest?: import('@octanejs/app-core/production').IndependentHydrationBuildManifest;
	/** Optional JSON manifest resolved beside the built server entry. */
	independentHydrationManifestFile?: string;
	/** Template URL of the renderer-free bootstrap for `hydrate: 'islands'` routes. */
	islandsEntry?: string | null;
	/** Stable application module ID to emitted bundler import specifier. */
	moduleImports?: Record<string, string>;
	resolveImport?: (id: string) => string;
	configImportPath?: string;
	/** Server module shape emitted for the active adapter target. @default 'handler' */
	mode?: 'handler' | 'manifest' | 'webworker';
	serverRuntimeModuleId?: string;
	/** `octane/router/server`, imported when a RouterRoute exists. */
	routerServerModuleId?: string;
	staticRuntimeModuleId?: string;
	productionModuleId?: string;
	configModuleId?: string;
	nodeModuleId?: string;
	generatedBy?: string;
}

/** Generate a production server entry in the requested module shape. */
export function generateServerEntry(options: ServerEntryOptions): string;
/** Generate a template-free bundle exporting `manifest` and `rendererDeps`. */
export function generateServerManifestEntry(options: ServerEntryOptions): string;

/** Convert an absolute file under `root` to a stable project-root module ID. */
export function normalize_module_reference(filename: string, root: string): string;
/** Compatibility alias retained for the Vite integration. */
export function to_vite_root_import(filename: string, root: string): string;
