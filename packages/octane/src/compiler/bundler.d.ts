import type {
	CompileDiagnostic,
	CompileOptions,
	CompileResult,
	CompilerProgram,
	CompileSourceMap,
	OctaneCssModuleConstants,
} from './index.js';
import type {
	OctaneRendererConfigOptions,
	OctaneResolvedRenderer,
	OctaneResolvedRendererConfig,
} from './renderers.js';

export { DOM_BINDING_COMPILER_ABI_VERSION } from './index.js';
export {
	DOM_RENDERER_ID,
	DOM_RENDERER_MODULE,
	RENDERER_CONFIG_VERSION,
	normalizeRendererConfig,
	resolveRendererForFile,
} from './renderers.js';
export type {
	OctaneRendererConfigOptions,
	OctaneResolvedRenderer,
	OctaneResolvedRendererConfig,
} from './renderers.js';
export { findVoidComponentImports, findVoidRootImports } from './slot-hooks.js';
export type { VoidComponentImport } from './slot-hooks.js';

export type OctaneEnvironment = 'client' | 'server';

/** Options for one compiler instance; `transform` may override the per-module ones. */
export interface OctaneCompilerOptions extends Pick<
	CompileOptions,
	'knownAttributeSpreads' | 'domBindingFixedProps' | 'opaqueSignalHandles' | 'universalRuntime'
> {
	/** Project root for canonical module IDs and package-manifest discovery. @default process.cwd() */
	root?: string;
	/** @default 'client' */
	environment?: OctaneEnvironment;
	/** Opt into a typed compiler intermediate. The host emits JavaScript and composes maps. */
	output?: 'js' | 'ts';
	/** HMR code generation dialect; `true` means `'vite'`. Server transforms never emit HMR. */
	hmr?: boolean | 'vite' | 'webpack';
	/** Client development metadata. Defaults on whenever client HMR is on. */
	dev?: boolean;
	/** Component profiling metadata in client transforms. */
	profile?: boolean;
	/** @default true */
	inlineHookMemo?: boolean;
	/**
	 * Assert pure immutable-snapshot renders in application-owned modules.
	 * Individual modules can opt in with a top-level `"use strong"` directive.
	 * @default false
	 */
	strong?: boolean;
	/**
	 * Check imported functions that Strong modules call or pass as callbacks during
	 * render, reporting the clocks, randomness, and browser globals they reach, and
	 * check what imported custom hooks return, the functions, state, and props passed
	 * to imports, and the resources effects acquire through them. Follows application
	 * source; packages stay trusted.
	 * @default false
	 */
	strongImports?: boolean;
	/** What Strong application modules may import from other packages. */
	strongDependencies?: OctaneStrongDependenciesOptions;
	/** Path fragments excluded from Octane's plain `.ts`/`.js` hook-slot pass. */
	exclude?: readonly string[];
	/**
	 * Mixed-toolchain ownership gate: a project `.tsx`, `.ts`, or `.js` module is
	 * Octane's only with a leading `@jsxImportSource octane` pragma.
	 * An installed or linked package's `.tsx` file can explicitly name React
	 * as its foreign JSX source with a leading `@jsxImportSource react` pragma.
	 * @default false
	 */
	requireDirective?: boolean;
	/** @experimental Declarative renderer selection for this compiler instance. */
	renderers?: OctaneRendererConfigOptions | OctaneResolvedRendererConfig;
	/** Receives ownership warnings and nonfatal compiler diagnostics, once per watch generation. */
	warn?: (message: string) => void;
}

export interface OctaneTransformOptions
	extends
		Pick<
			OctaneCompilerOptions,
			| 'environment'
			| 'output'
			| 'hmr'
			| 'dev'
			| 'profile'
			| 'inlineHookMemo'
			| 'strong'
			| 'knownAttributeSpreads'
			| 'domBindingFixedProps'
			| 'opaqueSignalHandles'
			| 'universalRuntime'
		>,
		Pick<
			CompileOptions,
			| 'textTypeFacts'
			| 'clientOnlyImports'
			| 'resolveCssModuleConstant'
			| 'preserveCssModuleReferences'
			| 'isVoidComponentImport'
			| 'isCompilerMemoImport'
			| 'compilerMemoImportRenderedProps'
			| 'isLiteComponentImport'
			| 'isStrongLiteComponentImport'
			| 'isAnchorlessComponentImport'
			| 'isDescriptorChildrenImport'
			| 'propSlotsForImport'
		> {
	/** Rewrite server runtime requests (`octane` to `octane/server`) in the output. */
	explicitRuntimeRequests?: boolean;
	/** Report `voidComponentExports` for a compiled client module. */
	collectVoidComponentExports?: boolean;
	/** Resolves the imports `strongImports` follows as the bundler does. See `resolvingImports`. */
	resolveImport?: OctaneResolveImport | undefined;
}

/** The module a bundler loads for `request` from `importer`, or `null`. */
export type OctaneResolveImport = (request: string, importer: string) => string | null;

/** Manifests that decided a result; a host registers them as watch dependencies. */
export interface OctaneWatchDependencies {
	dependencies: string[];
	missingDependencies: string[];
}

/** Server-graph identity of a module owned by a client-only renderer. */
export interface OctaneClientReference {
	readonly id: string;
	readonly moduleId: string;
	readonly renderer: string;
}

export interface OctaneTransformResult
	extends
		OctaneWatchDependencies,
		Pick<
			CompileResult,
			| 'lang'
			| 'streamedSignals'
			| 'universalRuntime'
			| 'compilerMemoExports'
			| 'compilerMemoRenderedProps'
			| 'bindingConstants'
		> {
	code: string;
	map: CompileSourceMap | null;
	/**
	 * `compile`: full Octane compilation. `slots`: hook slotting of a plain
	 * module. `client-only-stub`: an export-preserving server stub.
	 * `runtime-requests`: only runtime requests were rewritten. `data-client`:
	 * a `*.data.ts` module without the functions serving its contracts.
	 * `server-stubs` and `worker-stubs`: an `x.tsrx?server`,
	 * `x.tsrx?octane-worker` or `x.tsrx?octane-shared-worker` module holding
	 * only the exports of the file's `module server`, `module worker` or
	 * `module sharedWorker` block. `worker-chunk`: an
	 * `x.tsrx?octane-worker-chunk` or `x.tsrx?octane-shared-worker-chunk`
	 * module, the worker block's own code. `none`:
	 * the source is unchanged and returned only to report watch dependencies.
	 */
	kind:
		| 'compile'
		| 'slots'
		| 'client-only-stub'
		| 'runtime-requests'
		| 'data-client'
		| 'server-stubs'
		| 'worker-stubs'
		| 'worker-chunk'
		| 'none';
	diagnostics?: readonly CompileDiagnostic[];
	renderer?: OctaneResolvedRenderer;
	clientReference?: OctaneClientReference;
	/** Export names of a client-only server stub. */
	clientOnlyExports?: readonly string[];
	/** The printed client-only server stub. */
	ast?: CompilerProgram;
	// Build-time metadata adapters publish to importers of this module.
	descriptorChildrenExports?: readonly string[];
	voidComponentExports?: readonly string[];
	liteComponentExports?: readonly string[];
	strongLiteComponentExports?: readonly string[];
	anchorlessComponentExports?: readonly string[];
	cssModuleConstantImports?: readonly unknown[];
	independentWidgets?: readonly unknown[];
}

export interface OctaneSourceDependencies extends OctaneWatchDependencies {
	/** Installed packages that ship Octane source, following their runtime dependencies. */
	packages: string[];
	/** Package IDs those packages ask Vite not to pre-bundle. */
	viteOptimizeDepsExclusions: string[];
}

/** The bundler-neutral compiler that every Octane bundler adapter drives. */
export interface OctaneCompiler {
	/**
	 * Compile or hook-slot one module, or return `null` when it passes through
	 * unchanged with no watch dependencies.
	 */
	transform(
		code: string,
		id: string,
		options?: OctaneTransformOptions,
	): OctaneTransformResult | null;
	/** Clear cached manifest decisions after a watched path changes, or all of them. */
	invalidate(path?: string | null): void;
	discoverSourceDependencies(): OctaneSourceDependencies;
	/** The privacy-safe source identity used by profiling metadata. */
	resolveProfileModuleId(id: string): OctaneWatchDependencies & { id: string };
	resolveRuntimeRequest(request: string, environment?: OctaneEnvironment): string | null;
	/** Static requests an adapter resolves before a server transform. */
	findServerImportRequests(code: string, id: string): string[];
	/** CSS-module requests the host may prove constant, behind the same ownership gate. */
	findCssModuleImportRequests(
		code: string,
		id: string,
		environment?: OctaneEnvironment,
		parsedAst?: CompilerProgram | null,
	): string[];
	/** Classify a bundler-resolved module without loading or evaluating it. */
	clientReferenceForFile(id: string): OctaneClientReference | null;
	/**
	 * How Strong mode reaches a module: its own directive, the `strong` option,
	 * its package's `octane.strong` declaration, or none.
	 */
	strongModuleStatus(
		code: string,
		id: string,
	): {
		strong: boolean;
		directive: boolean;
		config: boolean;
		package: boolean;
	};
	/**
	 * What Strong modules reach in other packages that does not compile under
	 * Strong mode, and the `octane/react` boundaries on the way.
	 */
	findStrongDependencies(input: {
		roots: string[];
		display?: (absolute: string) => string;
		files?: Set<string>;
		trace?: boolean;
		source?: string;
	}): OctaneStrongDependencyReport;
	/**
	 * The module's imports that are Octane built-in hooks under another name,
	 * which Strong diagnostics check as those built-ins.
	 */
	builtinHookImports(
		code: string,
		id: string,
		files?: { add(absolute: string): void },
		resolveImport?: OctaneResolveImport | undefined,
	): import('./index.js').BuiltinHookImport[];
	/**
	 * What the module's calls reach in the modules it imports from, for the
	 * `importedCall` compile option, or `null` without `strongImports` or
	 * outside application source.
	 */
	importedCallCheck(
		id: string,
		files?: { add(absolute: string): void },
		resolveImport?: OctaneResolveImport | undefined,
	): import('./index.js').ImportedCallCheck | null;
	/**
	 * Runs `compile`, which passes `resolveImport` on to `transform`, resolving
	 * with the bundler's asynchronous `resolve` every import that `strongImports`
	 * reaches. `answers` may be shared between modules until a file changes.
	 * Without import checks to make, it returns `compile()` as it is.
	 */
	resolvingImports<T>(
		code: string,
		id: string,
		resolve: (request: string, importer: string) => Promise<string | null | undefined>,
		compile: (resolveImport?: OctaneResolveImport) => T,
		answers?: Map<string, string | null>,
	): T | Promise<T>;
	/**
	 * What `strongDependencies.require` rejects in one application module, each
	 * located at the module's own import that leads there.
	 */
	strongDependencyViolations(
		code: string,
		id: string,
		files?: Set<string>,
	): {
		code: 'OCTANE_STRONG_DEPENDENCY';
		request: string;
		line: number;
		column: number;
		message: string;
	}[];
	/** The package owning a module by its nearest manifest, and whether `transform` may change it. */
	modulePackage(
		code: string,
		id: string,
	): {
		name: string | null;
		root: string | null;
		compiled: boolean;
	};
}

export interface OctaneStrongDependenciesOptions {
	/**
	 * Fail the build when a Strong application module reaches a module in
	 * another Octane package that does not compile under Strong mode, or an
	 * `octane/react` boundary. Needs `strong: true`.
	 * @default false
	 */
	require?: boolean;
	/** Package names, and `'octane/react'`, that `require` lets through. */
	allow?: readonly string[];
}

export interface OctaneStrongDependencyReport {
	packages: { name: string; modules: string[]; importers: string[]; requests?: string[] }[];
	reactCompat: { package: string; module: string; importers: string[]; requests?: string[] }[];
}

/**
 * Blanks what only the server runs in the authored text that a source map for
 * the browser carries, and says whether any text changed. `transform` does this
 * to its own maps; call it on a map that also covers an earlier tool.
 */
export function blankServerSourceInMap(
	map: { sources: Array<string | null>; sourcesContent?: Array<string | null> } | null | undefined,
): boolean;
export function createOctaneCompiler(options?: OctaneCompilerOptions): OctaneCompiler;

/** Discover raw-source Octane dependencies from the nearest owning package manifest. */
export function discoverOctaneSourceDependencies(projectRoot: string): string[];

export const OCTANE_RUNTIME_REQUESTS: Readonly<{ client: 'octane'; server: 'octane/server' }>;

/** The server or client runtime request for an Octane runtime import, or `null` for any other. */
export function resolveOctaneRuntimeRequest(
	request: string,
	environment: OctaneEnvironment,
): string | null;

/** Strip bundler query/hash suffixes without changing the underlying path. */
export function cleanModuleId(id: string): string;

/** Does `id` request only the `module server` exports of a `.tsrx`/`.tsx` file (`x.tsrx?server`)? */
export function isServerExportsRequest(id: string): boolean;

/**
 * Which part of a `.tsrx`/`.tsx` file `id` requests: the exports of its
 * `module server` or `module worker` block (`x.tsrx?server`,
 * `x.tsrx?octane-worker`), the worker block's own code
 * (`x.tsrx?octane-worker-chunk`), or that code's URL
 * (`x.tsrx?octane-worker-url`, which the bundler plugin answers), and the
 * same for its `module sharedWorker` block under `?octane-shared-worker`.
 * `null` for the file itself.
 */
export function moduleBlockRequest(
	id: string,
):
	| 'server'
	| 'worker'
	| 'worker-chunk'
	| 'worker-url'
	| 'sharedWorker'
	| 'shared-worker-chunk'
	| 'shared-worker-url'
	| null;

/** The stable module ID embedded in compiler output: root-relative POSIX inside the root. */
export function canonicalModuleId(id: string, projectRoot?: string): string;

/** Whether an installed package reaches, through non-Octane packages, one Vite serves as CommonJS. */
export function packageReachesCommonJs(root: string): boolean;

/** Read the module specifier of a leading `@jsxImportSource` pragma. */
export function findLeadingJsxImportSourcePragma(code: string): string | null;

export const HYDRATE_QUERY_PARAM: 'octane-hydrate';
export const INDEPENDENT_HYDRATION_MANIFEST_FILENAME: 'octane-independent-hydration.json';
/**
 * Where the build plugins emit an app's data worker, under the app's base
 * path. Off the site root, the generated `octane/data/manifest` passes the URL
 * it is served from to `__setDataWorker` from `octane/internal/data-client`,
 * for `sharedOwner` in `octane/data`.
 */
export { DATA_WORKER_PATH } from '../data/worker-path.js';
/**
 * Where the build plugins emit the worker that runs `module worker` blocks,
 * under the app's base path. A `?octane-worker-url` module passes the URL it
 * is served from to `__setWorkerHost` from `octane/internal/worker-rpc`.
 */
export { SHARED_WORKER_HOST_PATH, WORKER_HOST_PATH } from '../worker-path.js';

/** A diagnostic from the octane/data contract check. */
export interface DataContractDiagnostic {
	code: string;
	severity: 'error' | 'hint';
	filename: string;
	start: { offset: number; line: number; column: number };
	end: { offset: number; line: number; column: number };
	message: string;
	suggestions: [];
}

/** One diagnostic as a build reports it: `file:line:column [CODE] message`. */
export function formatDataDiagnostic(diagnostic: DataContractDiagnostic, root: string): string;

/** The specifier the build plugins generate from the project's `*.data.ts` modules. */
export const DATA_MANIFEST_MODULE: 'octane/data/manifest';

/** The specifier the build plugins generate from the `dataClient` option's module. */
export const DATA_CLIENT_MODULE: 'octane/data/client';
/** The data worker's source, for the data client module at `file`. */
export function dataClientWorker(file: string): string;
/** Where a project's route files live, and the module generated from them. */
export declare const ROUTE_FILES_DEFAULTS: {
	readonly dir: 'src/routes';
	readonly out: 'src/routeTree.gen.ts';
};

/** Where `writeRouteTree` reads route files and writes the route tree, resolved from the root. */
export interface RouteFilesOptions {
	/** The routes directory. Default `src/routes`. */
	dir?: string;
	/** The generated module. Default `src/routeTree.gen.ts`. */
	out?: string;
}

/**
 * The octane/router route tree module for `files`, paths relative to the
 * routes directory with `/` separators; `from` is that directory relative to
 * the generated module, such as `./routes`.
 */
export function routeTreeSource(files: readonly string[], from: string): string;

/**
 * Generates the route tree from the route files under `root` and writes it
 * only when it changed.
 */
export function writeRouteTree(
	root: string,
	options?: RouteFilesOptions,
): { dir: string; file: string; changed: boolean };

/** `octane/data/client`'s source, for the data client module at `file`. */
export function dataClientModule(file: string): string;

/**
 * The project's octane/data facts, read from disk under `root`, or from
 * `files` when given: per-module checks, the whole-program report, and the
 * generated `octane/data/manifest`.
 */
export function createDataProgram(
	root: string,
	files?: readonly string[],
): {
	importsManifest(): boolean;
	check(file: string, source?: string): DataContractDiagnostic[];
	report(): DataContractDiagnostic[];
	manifest(): { code: string; files: string[] };
	/** Returns whether `file` is a contract module, whose change the manifest sees. */
	invalidate(file?: string): boolean;
};

/**
 * Types the `x.tsrx?server` and `x.tsrx?octane-worker` imports under
 * `<root>/src` through generated declarations, `src/serverImports.gen.d.ts`
 * and `src/workerImports.gen.d.ts`, since TypeScript cannot resolve a query.
 * The build plugins keep them current.
 */
export function createServerImportTypes(root: string): {
	/** Note a changed, added, or deleted file. Returns whether `write()` has work to do. */
	invalidate(file: string): boolean;
	/**
	 * Bring the declarations up to date, writing each only when its text
	 * changed. Returns a message for each file name two imports with one query
	 * share, which leaves both untyped.
	 */
	write(): string[];
};

/** Direct function exports whose authored body never returns a renderable value. */
export function findVoidComponentExports(source: string | CompilerProgram, id: string): string[];

/** Facts about a module's final JavaScript after every bundler transform, or `null` if it does not parse. */
export function analyzeCompiledModule(
	source: string,
	id: string,
): {
	voidComponentExports: string[];
	/** `imported` is `default` or `*` for those import forms. */
	importBindings: { local: string; request: string; imported: string }[];
	/** Exact named value re-exports, as {@link findNamedReexports}. */
	reexports: { request: string; imported: string; exported: string }[];
} | null;

/** Each exact value `export { imported as exported } from 'request'`. */
export function findNamedReexports(
	source: string | CompilerProgram,
	id: string,
): { request: string; imported: string; exported: string }[];

export function findDescriptorChildrenExports(
	source: string | CompilerProgram,
	id: string,
): string[];

/** Imported components rendered as JSX or re-exported, as descriptor-children candidates. */
export function findDescriptorChildrenImports(
	source: string | CompilerProgram,
	id: string,
): { request: string; imported: string; local?: string; exported?: string }[];

/** How a component asks importers to compile the JSX inside it. */
export interface OctaneComponentContract {
	/** Its children stay element descriptors (`descriptorChildren`). */
	descriptorChildren: boolean;
	/** The prop each member supplies (`propSlot`), by member name. */
	propSlots?: ReadonlyMap<string, string>;
}

/** The contracts of the components a module declares, by export name, and its re-exports. */
export function findComponentContracts(
	source: string,
	id: string,
): {
	contracts: Map<string, OctaneComponentContract>;
	reexports: {
		request: string;
		imported: string;
		exported?: string;
		/** Members the module adds to the import; null replaces a slot with an ordinary one. */
		propSlots?: ReadonlyMap<string, string | null>;
	}[];
};

/** The contract of a re-export from its target's, which is null when it has none. */
export function reexportedContract(
	target: OctaneComponentContract | null,
	reexport: { propSlots?: ReadonlyMap<string, string | null> },
): OctaneComponentContract | null;

export function isPlainCssModuleId(id: string): boolean;

/** A CSS provider's literal string exports, read without running it. */
export interface OctaneCssModuleExports {
	named: Map<string, string>;
	default: Map<string, string> | null;
	pure: boolean;
}

export function readCssModuleExports(
	source: string,
	options?: { allowPureVar?: boolean },
): OctaneCssModuleExports | null;

/** Validate a host assertion against the exact module it describes; throws when it does not hold. */
export function validateCssModuleConstants(
	provided: OctaneCssModuleConstants | null | undefined,
	exports: OctaneCssModuleExports | null,
	id: string,
	diagnosticOwner?: string,
): { named: Map<string, string>; default: Map<string, string> } | null;

/**
 * Fail-closed check of a `hydrate: 'islands'` shell: constructs that need
 * client work, and the imported components to check the same way.
 */
export function analyzeIslandsShell(
	source: string,
	filename: string,
	exports?: readonly string[] | null,
	options?: { values?: boolean },
): {
	problems: { message: string; line: number; column: number }[];
	components: { source: string; exportName: string; value?: true }[];
};

export const CLIENT_REFERENCE_MANIFEST_FILENAME: 'octane-client-references.json';
export const CLIENT_REFERENCE_MANIFEST_VERSION: 1;

/** Merge the chunks each adapter found for client references into one deterministic manifest. */
export function createClientReferenceManifest(
	entries:
		Iterable<{ reference: OctaneClientReference; chunks?: Iterable<string> }> | null | undefined,
): {
	version: typeof CLIENT_REFERENCE_MANIFEST_VERSION;
	references: Record<string, { moduleId: string; renderer: string; chunks: string[] }>;
};
