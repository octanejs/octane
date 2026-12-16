import type { Plugin, ViteDevServer } from 'vite';
import type { OctaneVitePluginOptions } from 'octane/compiler/vite';
import type {
	ConfigModuleRunner,
	ExperimentalRendererConfigOptions,
	LoadedOctaneConfig,
	OctaneConfigOptions,
	ResolvedOctaneConfig,
} from '@octanejs/app-core';

export * from '@octanejs/app-core';

export interface OctanePluginOptions {
	/** Compile through a typed intermediate; Vite emits JavaScript and composed maps. */
	output?: OctaneVitePluginOptions['output'];
	/** Override the client HMR default (on in serve mode, off for SSR). */
	hmr?: boolean;
	/** Enable component profiling in client transforms. */
	profile?: boolean;
	/** Assert Strong mode's pure immutable-snapshot render contract for app code. */
	strong?: boolean;
	/** TypeScript-backed child-text inference in one-shot production builds. */
	textTypes?: OctaneVitePluginOptions['textTypes'];
	/** Fixed native attribute factories and optional JSX shorthand providers. */
	knownAttributeSpreads?: OctaneVitePluginOptions['knownAttributeSpreads'];
	/** Opt in to fixed primitive child props by name; keep text and IDs live for sharing. */
	domBindingFixedProps?: OctaneVitePluginOptions['domBindingFixedProps'];
	/** Bind signal handles in opaque holes of modules that do not import `octane/signals`. */
	opaqueSignalHandles?: OctaneVitePluginOptions['opaqueSignalHandles'];
	/**
	 * Path fragments the compiler's plain `.ts`/`.js` hook-slotting pass must
	 * skip. Prefer package manifest `octane.hookSlots.manual` declarations.
	 * With `requireDirective`, excluded paths are exempt from Octane ownership
	 * entirely — including `.tsrx`/`.tsx` — for projects routing those paths
	 * through a different tsrx compiler (e.g. `@tsrx/react`).
	 */
	exclude?: string[];
	/**
	 * Mixed-toolchain ownership gate: when `true`, a project `.tsrx` is
	 * Octane's by extension, and a project `.tsx` (full compile) or plain
	 * `.ts`/`.js` (hook slotting) is Octane's only when it opens with a
	 * leading `@jsxImportSource octane` pragma comment (any registered
	 * renderer's intrinsics module also counts). A pragma naming a
	 * foreign source (e.g. `react`) does not claim the file. Unmarked
	 * project modules pass through to the host framework's own pipeline
	 * (e.g. React's JSX transform). Installed and linked packages keep
	 * their Octane package-manifest decision.
	 * @default false
	 */
	requireDirective?: boolean;
	/**
	 * @experimental Full renderer-config override. When omitted, the compiler
	 * reads `compiler.renderers` from `octane.config.ts` before transforming modules.
	 */
	renderers?: ExperimentalRendererConfigOptions;
	/** @experimental Authenticate immutable CSS-module exports in production builds. */
	cssModuleConstants?: OctaneVitePluginOptions['cssModuleConstants'];
	/**
	 * The app's data worker module, which calls `serveDataOwner` from
	 * `octane/data`. Client builds emit it at `_octane/data-worker.js` under
	 * `base`, and the dev server serves it there, so every deploy's tabs share
	 * one owner through `sharedOwner`. Resolved from the Vite project root.
	 */
	dataWorker?: OctaneVitePluginOptions['dataWorker'];
	/** The app's data client module; see `OctaneVitePluginOptions['dataClient']`. */
	dataClient?: OctaneVitePluginOptions['dataClient'];
	/** Where `module sharedWorker` blocks run; see `OctaneVitePluginOptions['sharedWorkerHost']`. */
	sharedWorkerHost?: OctaneVitePluginOptions['sharedWorkerHost'];
	/** The `octane/data` contract check and generated `octane/data/manifest`. */
	data?: OctaneVitePluginOptions['data'];
	/**
	 * Serve the dev and preview servers' responses with the COOP and COEP headers
	 * that make the page cross-origin isolated, so a `module worker` call's
	 * `aborted` sees the page's abort at once. Production servers must send the
	 * same headers, the `module worker` file's included.
	 */
	crossOriginIsolation?: OctaneVitePluginOptions['crossOriginIsolation'];
}

/** The Octane compiler plugin plus Vite app/metaframework integration. */
export function octane(options?: OctanePluginOptions): Plugin[];

/** Return whether a dev request belongs to Vite rather than an app route. */
export function isViteOwnedUrl(url: URL, fileRoots?: string[]): boolean;

export interface ViteLoadConfigOptions {
	vite?: ViteDevServer;
	moduleRunner?: ConfigModuleRunner | ConfigModuleRunner['loadModule'];
	requireAdapter?: boolean;
	configFile?: string;
	cacheDir?: string;
}

export function getOctaneConfigPath(projectRoot: string, configFile?: string): string;
export function octaneConfigExists(projectRoot: string, configFile?: string): boolean;
export function loadOctaneConfig(
	projectRoot: string,
	options?: ViteLoadConfigOptions,
): Promise<ResolvedOctaneConfig>;
export function loadOctaneConfigWithMetadata(
	projectRoot: string,
	options?: ViteLoadConfigOptions,
): Promise<LoadedOctaneConfig>;
export function resolveOctaneConfig(
	raw: OctaneConfigOptions,
	options?: { requireAdapter?: boolean },
): ResolvedOctaneConfig;
