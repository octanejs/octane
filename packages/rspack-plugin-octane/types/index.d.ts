import type { Compiler, RspackPluginInstance } from '@rspack/core';
import type { KnownAttributeSpread, OctaneCssModuleConstants } from 'octane/compiler';
import type { RouteFilesOptions } from 'octane/compiler/bundler';

export type { OctaneCssModuleConstants } from 'octane/compiler';

export type OctaneRspackEnvironment = 'client' | 'server';

/** Exact JavaScript CSS-provider module from the current Rspack graph. */
export interface OctaneRspackCssModuleConstantModule {
	/** Full module identity, including its loader chain, resource query, and layer. */
	readonly id: string;
	/** The resolved NormalModule resource, including its query. */
	readonly resource: string;
	/** Completed loader output, inspected without evaluating the module. */
	readonly code: string;
	/** Provider metadata copied from the module's buildInfo. */
	readonly meta: Readonly<Record<string, unknown>>;
	readonly environment: OctaneRspackEnvironment;
	readonly layer?: string;
	readonly type: string;
}

export type OctaneRspackCssModuleConstantsProvider = (
	module: OctaneRspackCssModuleConstantModule,
) => OctaneCssModuleConstants | null | undefined;

export interface OctaneRendererRuleOptions {
	/** Glob or globs matched against canonical project-relative module IDs. */
	include: string | readonly string[];
	/** Optional glob or globs that remove files from this rule. */
	exclude?: string | readonly string[];
	/** Renderer alias declared in `registry`, or the built-in `dom` alias. */
	renderer: string;
}

/** @experimental Static source restrictions enforced for a renderer. */
export interface OctaneRendererValidationOptions {
	/** Host elements that may directly contain authored primitive text. */
	textParents?: readonly string[];
	/** Unbound JavaScript globals that renderer-owned source may not reference. */
	forbiddenGlobals?: readonly string[];
	/** Package IDs whose static imports, subpaths, and CommonJS requires are forbidden. */
	forbiddenImports?: readonly string[];
	/** Allowed static JSX attributes by host name; `*` supplies shared patterns. */
	hostProps?: Readonly<Record<string, readonly string[]>>;
}

export type OctaneRendererRegistryEntry =
	| string
	| {
			module: string;
			target?: 'dom' | 'universal';
			server?: 'render' | 'client-only' | 'unsupported';
			intrinsics?: string;
			text?: 'reject' | 'ignore' | 'host';
			capabilities?: readonly string[];
			/** Host event prop names or prefix patterns retained as first-screen listener sentinels. */
			firstScreenEvents?: readonly string[];
			/** Optional cold module that owns compiler-emitted thread-function helpers. */
			threadFunctionsModule?: string;
			validation?: OctaneRendererValidationOptions;
	  };

/** Static metadata for a component prop lowered for another renderer. */
export interface OctaneRendererBoundaryOptions {
	ownerRenderer: string;
	childRenderer: string;
	prop: string;
	server?: 'omit-child';
}

/** @experimental Declarative renderer selection shared with other Octane compilers. */
export interface OctaneRendererConfigOptions {
	registry?: Readonly<Record<string, OctaneRendererRegistryEntry>>;
	/** Boundary metadata keyed by stable module ID and export name. */
	boundaries?: Readonly<Record<string, Readonly<Record<string, OctaneRendererBoundaryOptions>>>>;
	default?: string;
	rules?: readonly OctaneRendererRuleOptions[];
}

/** Canonical renderer configuration accepted when another Octane integration resolved it. */
export interface OctaneResolvedRendererConfig {
	readonly registry: Readonly<
		Record<
			string,
			{
				readonly module: string;
				readonly target: 'dom' | 'universal';
				readonly server: 'render' | 'client-only' | 'unsupported';
				readonly intrinsics?: string;
				readonly text: 'reject' | 'ignore' | 'host';
				readonly capabilities: readonly string[];
				readonly firstScreenEvents?: readonly string[];
				readonly threadFunctionsModule?: string;
				readonly validation?: Readonly<OctaneRendererValidationOptions>;
			}
		>
	>;
	readonly boundaries: Readonly<
		Record<string, Readonly<Record<string, Readonly<OctaneRendererBoundaryOptions>>>>
	>;
	readonly default: string;
	readonly rules: readonly {
		readonly include: readonly string[];
		readonly exclude: readonly string[];
		readonly renderer: string;
	}[];
	readonly signature: string;
}

/** Compile-only host identity attached to a universal renderer graph. */
export interface OctaneUniversalRuntimeOptions {
	readonly runtime: string;
	readonly thread: 'background' | 'main-thread';
}

/** Compiler options selected for modules issued from one Rspack layer. */
export interface OctaneRspackLoaderLayerSpecializationOptions {
	renderers?: OctaneRendererConfigOptions | OctaneResolvedRendererConfig;
	universalRuntime?: OctaneUniversalRuntimeOptions;
}

/** Plugin-owned compiler and runtime options selected for one Rspack layer. */
export interface OctaneRspackLayerSpecializationOptions extends OctaneRspackLoaderLayerSpecializationOptions {
	/** Override exact `octane` imports for modules issued from this layer. */
	runtime?: string;
}

export interface OctaneRspackLoaderOptions {
	/** Project root used to canonicalize module IDs and discover package manifests. */
	root?: string;
	/** Explicit compiler target. Standard Rspack web/node targets are inferred when omitted. */
	environment?: OctaneRspackEnvironment;
	/** Allow webpack-dialect HMR codegen when the loader context is hot. Default `true`. */
	hmr?: boolean;
	/** Emit client development metadata. Defaults to Rspack's non-production mode. */
	dev?: boolean;
	/** Emit client profiling metadata and enable the profiling runtime. Default `false`. */
	profile?: boolean;
	/**
	 * Assert pure immutable-snapshot renders and enable Strong-mode compiler
	 * checks for project-owned modules. Dependencies remain compatible unless
	 * their own module begins with `"use strong"`.
	 * @default false
	 */
	strong?: boolean;
	/**
	 * Check imported functions that Strong modules call or pass as callbacks during
	 * render, reporting the clocks, randomness, and browser globals they reach, and
	 * check what imported custom hooks return, the functions, state, and props passed
	 * to imports, and the resources effects acquire through them.
	 * @default false
	 */
	strongImports?: boolean;
	/** Fixed native-attribute shapes for trusted imported spread helpers. */
	knownAttributeSpreads?: readonly KnownAttributeSpread[];
	/**
	 * Path fragments excluded from the plain `.ts`/`.js` hook-slot pass. With
	 * `requireDirective`, excluded paths are exempt from Octane ownership
	 * entirely — including `.tsrx`/`.tsx` — for projects routing those paths
	 * through a different tsrx compiler (e.g. `@tsrx/react`).
	 */
	exclude?: string[];
	/** @experimental Renderer registry and ordered per-file selection rules. */
	renderers?: OctaneRendererConfigOptions | OctaneResolvedRendererConfig;
	/** Compile-only host runtime/thread identity for a universal renderer graph. */
	universalRuntime?: OctaneUniversalRuntimeOptions;
	/**
	 * Compiler options selected by the current module's Rspack layer. Unknown
	 * layers retain the top-level compiler options. Runtime aliases remain a
	 * class-plugin concern and cannot be configured by the standalone loader.
	 */
	layerSpecializations?: Readonly<Record<string, OctaneRspackLoaderLayerSpecializationOptions>>;
	/**
	 * Mixed-toolchain ownership gate: when `true`, a project `.tsrx` is
	 * Octane's by extension, and a project `.tsx` (full compile) or plain
	 * `.ts`/`.js` (hook slotting) is Octane's only when it opens with a
	 * leading `@jsxImportSource octane` pragma comment (any registered
	 * renderer's intrinsics module also counts). Unmarked project modules
	 * pass through to the host framework's own pipeline. Installed and
	 * linked packages keep their Octane package-manifest decision.
	 * @default false
	 */
	requireDirective?: boolean;
}

export interface OctaneRspackPluginOptions extends OctaneRspackLoaderOptions {
	/**
	 * The app's data worker module, which calls `serveDataOwner` from
	 * `octane/data`. Client builds emit it as the `octane-data-worker` entry at
	 * `_octane/data-worker.js` under `output.publicPath`, so every deploy's tabs
	 * share one owner through `sharedOwner`. Leave that entry out of the pages'
	 * HTML. A request resolved from the compiler's context.
	 */
	dataWorker?: string;
	/**
	 * The app's data client module, whose default export is
	 * `defineDataClient({ transport, listen?, persist? })` from `octane/data`.
	 * The plugin generates the data worker from it, emitted as `dataWorker` is,
	 * and `octane/data/client`, whose `openDataStore(account, options?)` opens a
	 * page's store over that worker. Not with `dataWorker`, and not with
	 * `data: false`. A path resolved from the compiler's context.
	 */
	dataClient?: string;
	/**
	 * Where the app's `module sharedWorker` blocks run. By default, in a worker
	 * of their own, `_octane/shared-worker-<hash>.js`. `'dataWorker'` also
	 * builds them into the data worker, which then serves a tab's calls and its
	 * data store on separate ports of one worker per `sharedWorkerScope`: pass
	 * the scope the same name the tab opens its store with. A tab whose build's
	 * blocks the data worker doesn't run, such as one of a newer deploy, still
	 * runs them in their own worker. Needs `dataWorker` or `dataClient`.
	 */
	sharedWorkerHost?: 'dataWorker';
	/**
	 * The `octane/data` contract check and the generated `octane/data/manifest`.
	 * On once the app imports `octane/data/manifest`; `true` turns the check on
	 * without it, and `false` turns both off.
	 */
	data?: boolean;
	/**
	 * octane/router file routes: writes `src/routeTree.gen.ts` from the route
	 * files under `src/routes` before each build, and watches that directory for
	 * added and removed files. An object moves either path, resolved from the
	 * compiler's context.
	 */
	routes?: boolean | RouteFilesOptions;
	/** Build intent for SSR metadata; independent of optimization/HMR settings. */
	clientBuildMode?: 'production' | 'development';
	/**
	 * @experimental Prove primitive DOM text children from the TypeScript project
	 * in one-shot production builds. Relative paths resolve from the plugin root.
	 * Requires the optional TypeScript peer. Uses one main-thread checker per
	 * compiler, and typed modules bypass Rspack's persistent module cache so
	 * imported type edits are observed on the next build. Watch/HMR and
	 * development builds retain syntax-only classification. Configure the same
	 * tsconfig and renderers for browser and server compilation.
	 * @default undefined
	 */
	textTypes?: { tsconfig: string };
	/**
	 * @experimental Fold proven CSS-module strings in one-shot production builds.
	 * `true` accepts only pure, initialized named ESM string exports. A provider
	 * may additionally authenticate immutable exports against the exact completed
	 * loader source; ordinary mutable default maps are not constants. The provider
	 * runs on the main thread, never in a loader worker. Malformed or stale facts
	 * fail the build. Native `css/module`, development, HMR, and watch builds keep
	 * their ordinary compilation. Eligible consumers are rebuilt once and are not
	 * stored in Rspack's persistent module cache. Requires the class plugin.
	 * @default false
	 */
	cssModuleConstants?: boolean | OctaneRspackCssModuleConstantsProvider;
	/**
	 * Compile Octane modules in Rspack worker threads. Enabled by default with
	 * at most four workers; set `false` to keep compilation on the main thread.
	 * Provide `maxWorkers` to request a different shared worker-pool limit.
	 * @default true
	 */
	parallel?: boolean | { maxWorkers?: number };
	/**
	 * Compiler and exact-runtime overrides selected by the current module's
	 * Rspack layer. Unknown layers retain the top-level plugin options.
	 */
	layerSpecializations?: Readonly<Record<string, OctaneRspackLayerSpecializationOptions>>;
	/**
	 * Override the exact module used for plain `octane` imports in this graph.
	 * Universal host integrations use this to share one hook/context runtime
	 * between compiled templates and plain TypeScript custom hooks.
	 */
	runtime?: string;
	/**
	 * Add Rspack's built-in SWC loader to strip TypeScript after Octane runs.
	 * Disable this when another rule already owns TypeScript transpilation.
	 * @default true
	 */
	transpile?: boolean;
}

export interface OctaneRspackBuildInfo {
	canonicalId: string;
	/** Resource query retained separately from the canonical source identity. */
	resourceQuery?: string;
	/** `server-stubs`: an `x.tsrx?server` module, only the file's `module server` exports. */
	transformKind: 'compile' | 'slots' | 'client-only-stub' | 'server-stubs';
	streamedSignals?: true;
	serverRpc: boolean;
	/** Strict-independent Hydrate templates completed into the emitted client manifest. */
	independentWidgets?: readonly {
		readonly version: 1;
		readonly boundaryId: string;
		readonly moduleId: string;
		readonly exportName: string;
		readonly request: string;
		readonly captureSchema: readonly { readonly name: string; readonly type: 'json' }[];
		readonly hookSeed: number;
		readonly idSeed: number;
		readonly signalSites: readonly string[];
		readonly styles: readonly string[];
		readonly parentDependencies: false;
	}[];
	/** Universal host runtime/thread identity, when this module was specialized. */
	universalRuntime?: OctaneUniversalRuntimeOptions;
	/** Stable identity shared by the client compile and its inert server stub. */
	clientReference?: {
		readonly id: string;
		readonly moduleId: string;
		readonly renderer: string;
	};
}

export declare class OctaneRspackPlugin implements RspackPluginInstance {
	constructor(options?: OctaneRspackPluginOptions);
	readonly options: Readonly<OctaneRspackPluginOptions>;
	/** Raw installed packages discovered from Octane package manifests after compilation starts. */
	sourceDependencies: readonly string[];
	apply(compiler: Compiler): void;
}

export declare function octaneRspack(options?: OctaneRspackPluginOptions): OctaneRspackPlugin;

/** Infer client/server compilation from standard Rspack target names. */
export declare function inferRspackEnvironment(target: unknown): OctaneRspackEnvironment;

/** Read the serializable metadata emitted by the loader for app-level collectors. */
export declare function getOctaneRspackBuildInfo(module: unknown): OctaneRspackBuildInfo | null;
