import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
	CLIENT_REFERENCE_MANIFEST_FILENAME,
	DATA_WORKER_PATH,
	DATA_CLIENT_MODULE,
	DATA_MANIFEST_MODULE,
	HYDRATE_QUERY_PARAM,
	INDEPENDENT_HYDRATION_MANIFEST_FILENAME,
	createClientReferenceManifest,
	createDataProgram,
	createServerImportTypes,
	createOctaneCompiler,
	cleanModuleId,
	formatDataDiagnostic,
	moduleBlockRequest,
	writeRouteTree,
} from 'octane/compiler/bundler';
import { installCssModuleConstants } from './css-module-constants.js';
import { createStreamedSignalHmrRuntimeModule } from './streamed-signals-hmr.js';
import { installVoidComponentProofs } from './void-component-proofs.js';
import {
	WORKER_HOSTS,
	createWorkerHmrRuntimeModule,
	workerBlockKey,
	workerHostEntry,
	workerHostRuntimeModule,
} from './worker-host.js';
import {
	getOctaneRspackBuildInfo,
	inferRspackEnvironment,
	normalizePluginOptions,
} from './shared.js';
import {
	disposeTextTypeCompiler,
	invalidateTextTypeCompiler,
	registerTextTypeCompiler,
} from './text-types.js';

const PLUGIN_NAME = 'OctaneRspackPlugin';
const PROFILE_DEFINE = '__OCTANE_PROFILE_ENABLED__';
const PLUGIN_VERSION = createRequire(import.meta.url)('../package.json').version;
const loaderPath = fileURLToPath(new URL('./loader.js', import.meta.url));
const finalizeLoaderPath = fileURLToPath(new URL('./finalize-loader.js', import.meta.url));
const parallelLoaderPath = fileURLToPath(new URL('./parallel-loader.js', import.meta.url));
const dataManifestPath = fileURLToPath(new URL('./data-manifest.js', import.meta.url));
const dataClientPath = fileURLToPath(new URL('./data-client.js', import.meta.url));
const dataClientWorkerPath = fileURLToPath(new URL('./data-client-worker.js', import.meta.url));
const DEFAULT_MAX_WORKERS = 4;
const OCTANE_RULE = /\.(?:tsrx|tsx|ts|js)$/i;
const TYPESCRIPT_RULE = /\.(?:tsrx|tsx|ts)$/i;
const RUNTIME_SUBPATHS = [
	'octane/server',
	'octane/internal/client',
	'octane/internal/server',
	'octane/profiling',
];

function realRoot(path) {
	try {
		return realpathSync(path);
	} catch {
		return path;
	}
}

function addUniqueExtensions(resolveOptions) {
	const extensions = resolveOptions.extensions ?? ['.js', '.json', '.wasm'];
	resolveOptions.extensions = [
		...['.tsrx', '.tsx', '.ts'].filter((extension) => !extensions.includes(extension)),
		...extensions,
	];
}

function resolveRuntimeModule(resolver, request, root) {
	if (isAbsolute(request)) return request;
	try {
		return resolver.resolveSync({}, root, request);
	} catch {
		// Let Rspack produce its normal resolution diagnostic. This fallback also
		// keeps config inspection usable before peer dependencies are installed.
		return request;
	}
}

function octanePackageRoot(entry) {
	if (typeof entry !== 'string' || !isAbsolute(entry)) return undefined;
	let directory = dirname(entry);
	while (true) {
		try {
			const { name } = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
			if (name === 'octane') return directory;
			if (name !== undefined) return undefined;
		} catch {
			// Entry files may be several directories below their package manifest.
		}
		const parent = dirname(directory);
		if (parent === directory) return undefined;
		directory = parent;
	}
}

function mergeRuntimeAliases(aliases, additions) {
	return {
		...additions,
		...(aliases === false ? {} : aliases),
		octane$: additions.octane$,
	};
}

function addRuntimeAliases(compiler, request, root, explicitRuntime, environment) {
	const resolveOptions = compiler.options.resolve;
	// The factory is created before Rspack applies mode/target defaults. Merge
	// the finalized ESM options (including `...`) before resolving; require
	// conditions would select Octane's separate, non-tree-shakeable CJS graph.
	const { byDependency, ...base } = resolveOptions;
	const esm = compiler.webpack.util.cleverMerge(base, byDependency?.esm ?? {});
	const resolver = compiler.resolverFactory.get('normal', { ...esm, dependencyType: 'esm' });
	const packageResolver = compiler.resolverFactory.get('normal', {
		...esm,
		alias: false,
		dependencyType: 'esm',
	});
	const selected = resolveRuntimeModule(resolver, 'octane', root);
	const override = explicitRuntime ? resolveRuntimeModule(resolver, request, root) : undefined;
	const packageRoot = octanePackageRoot(override) ?? octanePackageRoot(selected) ?? root;
	const aliases = esm.alias === false ? {} : (esm.alias ?? {});
	const additions = {};
	// An explicit runtime that selects the package's CommonJS build keeps the
	// private entries compiled helpers import in that same module graph.
	let subpathResolver = packageResolver;
	if (
		override !== undefined &&
		override !== resolveRuntimeModule(packageResolver, 'octane', packageRoot)
	) {
		const commonjs = compiler.resolverFactory.get('normal', {
			...compiler.webpack.util.cleverMerge(base, byDependency?.commonjs ?? {}),
			alias: false,
			dependencyType: 'commonjs',
		});
		if (resolveRuntimeModule(commonjs, 'octane', packageRoot) === override)
			subpathResolver = commonjs;
	}
	for (const subpath of RUNTIME_SUBPATHS) {
		// Resolve package self-references without a broad `octane` alias. Linked
		// packages must share the selected runtime's refs, context, and profiler.
		// A consumer's explicit subpath override remains authoritative.
		additions[`${subpath}$`] =
			aliases[`${subpath}$`] ??
			aliases[subpath] ??
			resolveRuntimeModule(subpathResolver, subpath, packageRoot);
	}
	if (environment === 'server') {
		const serverRequest = 'octane/react/server';
		const aliasedServer =
			Object.hasOwn(aliases, 'octane/react/server$') || Object.hasOwn(aliases, serverRequest);
		const serverReact = aliasedServer
			? serverRequest
			: resolveRuntimeModule(packageResolver, serverRequest, packageRoot);
		if (aliasedServer || serverReact !== serverRequest) {
			if (!aliasedServer) additions['octane/react/server$'] = serverReact;
			// Keep the second request visible to Rspack's issuer-layer aliases.
			if (!Object.hasOwn(aliases, 'octane/react$') && !Object.hasOwn(aliases, 'octane/react'))
				additions['octane/react$'] = serverRequest;
		}
	}
	const runtime = explicitRuntime
		? override
		: request === 'octane' || selected === false
			? selected
			: (additions[`${request}$`] ?? resolveRuntimeModule(resolver, request, root));
	additions.octane$ = runtime;
	// Exact entries precede any existing prefix alias; unrelated Octane subpaths
	// (including universal renderer entries) keep their normal resolution.
	resolveOptions.alias = mergeRuntimeAliases(resolveOptions.alias, additions);
	if (byDependency?.esm?.alias !== undefined && byDependency.esm.alias !== false) {
		// Rspack applies this map again during module resolution. A package
		// selection here must not restore its client entry in a server graph.
		// Preserve `false`: it explicitly disables all aliases for ESM requests.
		resolveOptions.byDependency = {
			...byDependency,
			esm: {
				...byDependency.esm,
				alias: mergeRuntimeAliases(byDependency.esm.alias, additions),
			},
		};
	}
	return resolver;
}

function projectRendererModule(request, root) {
	// Renderer config uses project-root IDs such as `/src/object-renderer.ts`.
	// They are never host-filesystem absolute paths, even if the same path happens
	// to exist on a developer machine or inside a container.
	return resolve(root, request.replace(/^[/\\]+/, ''));
}

function addProjectRendererAliases(resolveOptions, renderers, root) {
	if (renderers === undefined) return;
	const aliases = resolveOptions.alias === false ? {} : (resolveOptions.alias ?? {});
	const additions = {};
	for (const renderer of Object.values(renderers.registry)) {
		if (!renderer.module.startsWith('/')) continue;
		additions[`${renderer.module}$`] = projectRendererModule(renderer.module, root);
	}
	resolveOptions.alias = { ...aliases, ...additions };
}

function layerSpecializationCacheIdentity(layerSpecializations) {
	if (layerSpecializations === undefined) return undefined;
	return Object.fromEntries(
		Object.entries(layerSpecializations).map(([layer, specialization]) => [
			layer,
			{
				...(specialization.runtime === undefined ? null : { runtime: specialization.runtime }),
				...(specialization.renderers === undefined
					? null
					: { renderers: specialization.renderers.signature }),
				...(specialization.universalRuntime === undefined
					? null
					: { universalRuntime: specialization.universalRuntime }),
			},
		]),
	);
}

function createDiscoveryCompiler(options, root, profile, specialization) {
	const renderers = specialization?.renderers ?? options.renderers;
	const universalRuntime = specialization?.universalRuntime ?? options.universalRuntime;
	return createOctaneCompiler({
		root,
		profile,
		...(options.strong === undefined ? null : { strong: options.strong }),
		...(options.strongImports === undefined ? null : { strongImports: options.strongImports }),
		...(options.strongDependencies === undefined
			? null
			: { strongDependencies: options.strongDependencies }),
		...(options.knownAttributeSpreads === undefined
			? null
			: { knownAttributeSpreads: options.knownAttributeSpreads }),
		...(options.exclude === undefined ? null : { exclude: options.exclude }),
		...(renderers === undefined ? null : { renderers }),
		...(universalRuntime === undefined ? null : { universalRuntime }),
	});
}

function discoverAll(compilers) {
	if (compilers.length === 1) return compilers[0].discoverSourceDependencies();
	const packages = new Set();
	const dependencies = new Set();
	const missingDependencies = new Set();
	for (const compiler of compilers) {
		const discovery = compiler.discoverSourceDependencies();
		for (const value of discovery.packages ?? []) packages.add(value);
		for (const value of discovery.dependencies ?? []) dependencies.add(value);
		for (const value of discovery.missingDependencies ?? []) missingDependencies.add(value);
	}
	return {
		packages: [...packages].sort(),
		dependencies: [...dependencies].sort(),
		missingDependencies: [...missingDependencies].sort(),
	};
}

function addDependencies(collection, values) {
	if (!collection?.add) return;
	for (const value of values ?? []) collection.add(value);
}

function iterable(value) {
	return value && typeof value === 'object' && Symbol.iterator in value ? value : [];
}

function isJavaScriptAsset(filename) {
	return (
		/\.(?:c|m)?js(?:\?|$)/.test(filename) && !/\.hot-update\.(?:c|m)?js(?:\?|$)/.test(filename)
	);
}

function moduleChunks(compilation, module, inherited) {
	const chunks = new Set(inherited);
	for (const chunk of iterable(compilation.chunkGraph.getModuleChunksIterable(module)))
		chunks.add(chunk);
	return chunks;
}

function visitClientReferenceModules(
	compilation,
	module,
	inheritedChunks,
	visit,
	seen = new Set(),
	executableModule = module,
) {
	if (!module || seen.has(module)) return;
	seen.add(module);
	const chunks = moduleChunks(compilation, module, inheritedChunks);
	visit(module, chunks, executableModule);
	for (const child of iterable(module.modules)) {
		visitClientReferenceModules(compilation, child, chunks, visit, seen, module);
	}
	if (module.rootModule) {
		visitClientReferenceModules(compilation, module.rootModule, chunks, visit, seen, module);
	}
}

/** Emit the client-only module identity mapped to its concrete browser chunks. */
function emitClientReferenceManifest(compiler, compilation) {
	const entries = [];
	for (const topLevelModule of iterable(compilation.modules)) {
		visitClientReferenceModules(
			compilation,
			topLevelModule,
			[],
			(module, chunks) => {
				const reference = getOctaneRspackBuildInfo(module)?.clientReference;
				if (reference === undefined) return;
				const files = new Set();
				for (const chunk of chunks) {
					for (const file of iterable(chunk?.files)) {
						const filename = String(file);
						if (isJavaScriptAsset(filename)) files.add(filename);
					}
				}
				entries.push({ reference, chunks: files });
			},
			new Set(),
		);
	}
	const manifest = createClientReferenceManifest(entries);
	if (Object.keys(manifest.references).length === 0) return;
	const source = JSON.stringify(manifest, null, 2) + '\n';
	compilation.emitAsset(
		CLIENT_REFERENCE_MANIFEST_FILENAME,
		new compiler.webpack.sources.RawSource(source),
	);
}

function emitIndependentHydrationManifest(compiler, compilation, mode) {
	const modules = collectIndependentHydrationModules(compilation);
	const widgets = {};
	for (const { template, target } of independentHydrationTargets(modules)) {
		const files = [...independentActivation(compilation, target).chunks]
			.flatMap((chunk) => [...iterable(chunk.files), ...iterable(chunk.auxiliaryFiles)])
			.map(String);
		widgets[template.boundaryId] = {
			version: 1,
			boundaryId: template.boundaryId,
			// Rspack chunks are runtime payloads, not native module namespaces. The
			// initial runtime module below owns the actual chunk-load + require closure.
			moduleId: template.boundaryId,
			exportName: template.exportName,
			captureSchema: template.captureSchema,
			hookSeed: template.hookSeed,
			idSeed: template.idSeed,
			signalSites: template.signalSites,
			styles: [...new Set(files.filter((file) => /\.css(?:\?|$)/.test(file)))].sort(),
			parentDependencies: false,
		};
	}
	const records = Object.fromEntries(
		Object.entries(widgets).sort(([left], [right]) => left.localeCompare(right)),
	);
	// Match the native __webpack_hash__ value captured by the executing entry.
	// A widget-schema hash does not fence changes elsewhere in its client graph.
	const buildId = compilation.hash;
	if (typeof buildId !== 'string' || !buildId) {
		throw new Error('Octane client build has no completed compilation hash.');
	}
	const independentHydration = Object.keys(records).length !== 0;
	compilation.emitAsset(
		'octane-client-build.json',
		new compiler.webpack.sources.RawSource(
			JSON.stringify(
				{ version: 1, buildId, mode, capabilities: { independentHydration } },
				null,
				2,
			) + '\n',
		),
	);
	if (!independentHydration) return;
	compilation.emitAsset(
		INDEPENDENT_HYDRATION_MANIFEST_FILENAME,
		new compiler.webpack.sources.RawSource(
			JSON.stringify({ version: 1, buildId, widgets: records }, null, 2) + '\n',
		),
	);
}

function collectIndependentHydrationModules(compilation) {
	const modules = [];
	for (const topLevelModule of iterable(compilation.modules)) {
		visitClientReferenceModules(
			compilation,
			topLevelModule,
			[],
			(module, chunks, executableModule) => {
				const info = getOctaneRspackBuildInfo(module);
				if (info !== null) modules.push({ module, executableModule, info, chunks });
			},
			new Set(),
		);
	}
	return modules;
}

/** The number of the part that a request or a resource query asks for. */
function hydratePart(request = '') {
	return new URLSearchParams(request.slice(request.indexOf('?'))).get(HYDRATE_QUERY_PARAM);
}

function independentHydrationTargets(modules) {
	const targets = [];
	for (const { info } of modules) {
		for (const template of info.independentWidgets ?? []) {
			const part = hydratePart(template.request);
			const candidates = modules.filter(
				(candidate) =>
					candidate.info.canonicalId === template.moduleId &&
					hydratePart(candidate.info.resourceQuery) === part,
			);
			const target =
				candidates.find(
					(candidate) =>
						candidate.executableModule != null && candidate.executableModule !== candidate.module,
				) ?? candidates[0];
			if (target === undefined) {
				throw new Error(
					`Octane independent Hydrate ${JSON.stringify(template.boundaryId)} has no emitted activation chunk.`,
				);
			}
			targets.push({ template, target });
		}
	}
	return targets;
}

/**
 * The chunks a part needs to start before its page, and the modules in them that
 * only a page's chunk had. Rspack leaves a module out of an async chunk if every
 * path to that chunk has loaded it already.
 */
function independentActivation(compilation, target) {
	const chunks = new Set(target.chunks);
	const entries = new Set();
	const seen = new Set();
	const climb = (group) => {
		if (seen.has(group)) return;
		seen.add(group);
		if (group.isInitial()) entries.add(group);
		else for (const parent of iterable(group.getParents())) climb(parent);
	};
	for (const chunk of target.chunks) {
		for (const referenced of iterable(chunk?.getAllReferencedChunks?.())) chunks.add(referenced);
		for (const group of iterable(chunk?.groupsIterable)) climb(group);
	}
	const shared = new Map();
	const visit = (module) => {
		// Extracted CSS stays in its place in the page's stylesheet, which the page links.
		if (module == null || seen.has(module) || module.type === 'css/mini-extract') return;
		seen.add(module);
		const owners = [...moduleChunks(compilation, module)];
		// What every entry of the part has loaded comes with everything it imports.
		if ([...entries].every(({ chunks }) => owners.some((chunk) => chunks.includes(chunk)))) return;
		if (owners.length > 0 && !owners.some((chunk) => chunks.has(chunk)))
			shared.set(module.identifier(), owners.find((chunk) => !chunk.canBeInitial()) ?? owners[0]);
		// Dynamic imports are in `blocks`, not in `dependencies`.
		for (const dependency of iterable(module.dependencies))
			visit(compilation.moduleGraph.getModule(dependency));
		for (const child of iterable(module.modules)) visit(child);
	};
	visit(target.executableModule ?? target.module);
	return { chunks: new Set([...chunks, ...shared.values()]), shared: shared.keys() };
}

/**
 * Move what a part shares with its pages into a chunk of its own. The part would
 * have to load a page's chunk otherwise, and that can be another page than the open one.
 */
function splitSharedModules(compiler) {
	let compilation;
	let shared;
	compiler.hooks.thisCompilation.tap(PLUGIN_NAME, (current) => {
		compilation = current;
		shared = undefined;
	});
	const isShared = (module) => {
		if (shared === undefined) {
			const targets = independentHydrationTargets(collectIndependentHydrationModules(compilation));
			shared = new Set(
				targets.flatMap(({ target }) => [...independentActivation(compilation, target).shared]),
			);
		}
		return shared.size > 0 && shared.has(module.identifier());
	};
	new compiler.webpack.optimize.SplitChunksPlugin({
		cacheGroups: {
			default: false,
			defaultVendors: false,
			octaneIndependent: { test: isShared, chunks: 'async', enforce: true },
		},
	}).apply(compiler);
}

function independentHydrationRuntimeModule(compiler, compilation) {
	const { RuntimeGlobals, RuntimeModule } = compiler.webpack;
	return class OctaneIndependentHydrationRuntimeModule extends RuntimeModule {
		constructor() {
			super('octane independent hydration loaders');
			this.fullHash = true;
		}

		generate() {
			const registrations = [];
			const seen = new Set();
			for (const { template, target } of independentHydrationTargets(
				collectIndependentHydrationModules(compilation),
			)) {
				if (seen.has(template.boundaryId)) continue;
				seen.add(template.boundaryId);
				const candidates = [target.executableModule, target.module, target.module?.rootModule];
				const executable = candidates.find(
					(module) => module != null && compilation.chunkGraph.getModuleId(module) != null,
				);
				if (executable === undefined) {
					throw new Error(
						`Octane independent Hydrate ${JSON.stringify(template.boundaryId)} has no executable Rspack module.`,
					);
				}
				const moduleId = compilation.chunkGraph.getModuleId(executable);
				const chunkIds = [...independentActivation(compilation, target).chunks]
					.filter((chunk) => chunk !== this.chunk && chunk?.id != null)
					.map((chunk) => chunk.id)
					.sort((left, right) => String(left).localeCompare(String(right)));
				const load =
					chunkIds.length === 0
						? 'Promise.resolve()'
						: `Promise.all(${JSON.stringify(chunkIds)}.map(${RuntimeGlobals.ensureChunk}))`;
				registrations.push(
					`globalThis.__OCTANE_INDEPENDENT_MODULES__[${JSON.stringify(template.boundaryId)}] = function() { return ${load}.then(function() { return ${RuntimeGlobals.require}(${JSON.stringify(moduleId)}); }); };`,
				);
			}
			return [
				'globalThis.__OCTANE_INDEPENDENT_MODULES__ ||= Object.create(null);',
				// Parallel compilation finds the parts in any order, and the file's hash depends on it.
				...registrations.sort(),
			].join('\n');
		}
	};
}

function defineMatchesBoolean(value, expected) {
	return value === expected || value === JSON.stringify(expected);
}

function assertProfilingDefineAvailable(compiler, enabled) {
	for (const plugin of compiler.options.plugins ?? []) {
		// Rspack's DefinePlugin keeps its constructor argument in `_args`. Inspecting
		// the configured plugin list catches conflicts regardless of apply order;
		// otherwise DefinePlugin keeps the first value and emits only a warning,
		// which can leave compiler metadata and runtime specialization out of sync.
		const definitions = plugin?._args?.[0];
		if (
			definitions === null ||
			typeof definitions !== 'object' ||
			!Object.prototype.hasOwnProperty.call(definitions, PROFILE_DEFINE)
		) {
			continue;
		}
		if (!defineMatchesBoolean(definitions[PROFILE_DEFINE], enabled)) {
			throw new TypeError(
				`@octanejs/rspack-plugin: ${PROFILE_DEFINE} is reserved by Octane and conflicts with \`profile: ${enabled}\`. Remove the custom DefinePlugin entry and configure profiling through OctaneRspackPlugin.`,
			);
		}
	}
}

function installProfilingDefine(compiler, enabled) {
	const DefinePlugin = compiler.webpack?.DefinePlugin;
	if (typeof DefinePlugin !== 'function') {
		throw new TypeError(
			'@octanejs/rspack-plugin: this Rspack compiler does not expose webpack.DefinePlugin.',
		);
	}
	new DefinePlugin({ [PROFILE_DEFINE]: JSON.stringify(enabled) }).apply(compiler);
}

function hasHotModuleReplacement(compiler) {
	return (compiler.options.plugins ?? []).some(
		(plugin) => plugin?.name === 'HotModuleReplacementPlugin',
	);
}

function saltPersistentCacheVersion(compiler, inputs) {
	const cache = compiler.options.cache;
	if (cache === null || typeof cache !== 'object' || cache.type !== 'persistent') return;
	const digest = createHash('sha256')
		.update(JSON.stringify({ pluginVersion: PLUGIN_VERSION, ...inputs }))
		.digest('hex')
		.slice(0, 16);
	const octaneVersion = `octane-rspack@${PLUGIN_VERSION}:${digest}`;
	cache.version = cache.version ? `${cache.version}|${octaneVersion}` : octaneVersion;
}

export class OctaneRspackPlugin {
	constructor(options = {}) {
		this.options = normalizePluginOptions(options);
		this.sourceDependencies = [];
	}

	apply(compiler) {
		const configuredRoot = this.options.root;
		const compilerRoot = compiler.options.context ?? process.cwd();
		const root = realRoot(
			configuredRoot
				? isAbsolute(configuredRoot)
					? configuredRoot
					: resolve(compilerRoot, configuredRoot)
				: compilerRoot,
		);
		const environment = this.options.environment ?? inferRspackEnvironment(compiler.options.target);
		const profile = environment === 'client' && this.options.profile === true;
		const hotModuleReplacement = hasHotModuleReplacement(compiler);
		const hmr = environment === 'client' && hotModuleReplacement && this.options.hmr !== false;
		const dev =
			environment === 'client' &&
			(this.options.dev ??
				(compiler.options.mode === undefined || compiler.options.mode !== 'production'));
		// Disabling Octane's own HMR wrapper does not make a hot CSS provider's
		// exports immutable across replacement.
		const cssModuleConstants =
			this.options.cssModuleConstants !== undefined &&
			this.options.cssModuleConstants !== false &&
			compiler.options.mode === 'production' &&
			!dev &&
			!hotModuleReplacement;
		// Imported void components specialize roots and component calls, as the
		// Vite plugin does for production builds. Profiling keeps generic roots,
		// and only the DOM runtime is known to export the specialized helpers.
		const voidComponents =
			environment === 'client' &&
			compiler.options.mode === 'production' &&
			!dev &&
			!profile &&
			!hotModuleReplacement &&
			this.options.runtime === undefined &&
			this.options.universalRuntime === undefined &&
			this.options.layerSpecializations === undefined;
		// Loader worker pools cannot share one TypeScript Program. Watch and HMR
		// use syntax-only compilation, including production-mode watch builds.
		const textTypes =
			this.options.textTypes !== undefined &&
			compiler.options.mode === 'production' &&
			!dev &&
			!hotModuleReplacement;
		const tsconfig = textTypes
			? realRoot(resolve(root, this.options.textTypes.tsconfig))
			: undefined;
		assertProfilingDefineAvailable(compiler, profile);
		const dataClient =
			this.options.dataClient === undefined
				? undefined
				: resolve(compilerRoot, this.options.dataClient).replaceAll('\\', '/');
		if (dataClient !== undefined) {
			// The worker and `octane/data/client` are generated from the app's one data client module.
			compiler.options.module.rules.push(
				{ resolve: { alias: { [`${DATA_CLIENT_MODULE}$`]: dataClientPath } } },
				{
					resource: dataClientPath,
					enforce: 'post',
					use: [{ loader: dataClientPath, options: { file: dataClient } }],
				},
				{
					resource: dataClientWorkerPath,
					enforce: 'post',
					use: [{ loader: dataClientWorkerPath, options: { file: dataClient } }],
				},
			);
		}
		const dataWorker = this.options.dataWorker ?? (dataClient && dataClientWorkerPath);
		/** Whether the data worker also serves the app's `module sharedWorker` blocks. */
		const sharesDataWorker = this.options.sharedWorkerHost === 'dataWorker';
		saltPersistentCacheVersion(compiler, {
			root,
			environment,
			hmr,
			dev,
			profile,
			strong: this.options.strong === true,
			strongDependencies: this.options.strongDependencies,
			strongImports: this.options.strongImports === true,
			knownAttributeSpreads: this.options.knownAttributeSpreads,
			exclude: this.options.exclude ?? [],
			renderers: this.options.renderers?.signature,
			runtime: this.options.runtime,
			universalRuntime: this.options.universalRuntime,
			layerSpecializations: layerSpecializationCacheIdentity(this.options.layerSpecializations),
			// Ownership flips which modules compile vs pass through — cached
			// transform results must not survive a requireDirective toggle.
			requireDirective: this.options.requireDirective === true,
			transpile: this.options.transpile !== false,
			cssModuleConstants,
			voidComponents,
			textTypes: tsconfig,
		});
		if (tsconfig !== undefined) {
			registerTextTypeCompiler(compiler, tsconfig, root);
			compiler.hooks.run?.tap(PLUGIN_NAME, () => invalidateTextTypeCompiler(compiler));
			compiler.hooks.watchRun?.tap(PLUGIN_NAME, () => invalidateTextTypeCompiler(compiler));
			compiler.hooks.shutdown?.tap(PLUGIN_NAME, () => disposeTextTypeCompiler(compiler));
		}
		installProfilingDefine(compiler, profile);
		if (cssModuleConstants) {
			installCssModuleConstants(compiler, {
				option: this.options.cssModuleConstants,
				environment,
			});
		}
		if (voidComponents) installVoidComponentProofs(compiler);
		if (environment === 'client') splitSharedModules(compiler);
		const neutralCompiler = createDiscoveryCompiler(this.options, root, profile);
		const discoveryCompilers = [neutralCompiler];
		for (const specialization of Object.values(this.options.layerSpecializations ?? {})) {
			discoveryCompilers.push(createDiscoveryCompiler(this.options, root, profile, specialization));
		}
		const runtimeRequest =
			this.options.runtime ?? neutralCompiler.resolveRuntimeRequest('octane', environment);

		compiler.options.resolve ??= {};
		addUniqueExtensions(compiler.options.resolve);
		addProjectRendererAliases(compiler.options.resolve, this.options.renderers, root);
		for (const specialization of Object.values(this.options.layerSpecializations ?? {})) {
			addProjectRendererAliases(compiler.options.resolve, specialization.renderers, root);
		}

		compiler.options.module ??= {};
		compiler.options.module.rules ??= [];
		// The worker hosts are served from the public path. Only a
		// root-relative one keeps it on the page's origin: `auto`, Rspack's default
		// when unset, follows the page's scripts, a relative one the document's
		// base, and code may set `__webpack_public_path__` itself.
		const publicPath = compiler.options.output?.publicPath;
		const loaderOptions = {
			root,
			environment,
			profile,
			crossOriginWorkerHost: !(typeof publicPath === 'string' && /^\/(?!\/)/.test(publicPath)),
			...(this.options.sharedWorkerHost === undefined
				? null
				: { sharedWorkerHost: this.options.sharedWorkerHost }),
			...(this.options.strong === undefined ? null : { strong: this.options.strong }),
			...(this.options.strongImports === undefined
				? null
				: { strongImports: this.options.strongImports }),
			...(this.options.strongDependencies === undefined
				? null
				: { strongDependencies: this.options.strongDependencies }),
			...(this.options.knownAttributeSpreads === undefined
				? null
				: { knownAttributeSpreads: this.options.knownAttributeSpreads }),
			...(this.options.hmr === undefined ? null : { hmr: this.options.hmr }),
			...(this.options.dev === undefined ? null : { dev: this.options.dev }),
			...(this.options.exclude === undefined ? null : { exclude: this.options.exclude }),
			...(this.options.renderers === undefined ? null : { renderers: this.options.renderers }),
			...(this.options.universalRuntime === undefined
				? null
				: { universalRuntime: this.options.universalRuntime }),
			...(this.options.layerSpecializations === undefined
				? null
				: { layerSpecializations: this.options.layerSpecializations }),
			...(this.options.requireDirective === undefined
				? null
				: { requireDirective: this.options.requireDirective }),
			...(tsconfig === undefined ? null : { textTypes: { tsconfig } }),
		};
		compiler.options.module.rules.push({
			test: OCTANE_RULE,
			dependency: { not: 'url' },
			type: 'javascript/auto',
			enforce: 'pre',
			use:
				this.options.parallel === false || textTypes
					? [{ loader: loaderPath, options: loaderOptions }]
					: [
							{ loader: finalizeLoaderPath, options: loaderOptions },
							{
								loader: parallelLoaderPath,
								options: loaderOptions,
								parallel: {
									maxWorkers:
										typeof this.options.parallel === 'object'
											? (this.options.parallel.maxWorkers ?? DEFAULT_MAX_WORKERS)
											: DEFAULT_MAX_WORKERS,
								},
							},
						],
		});
		if (this.options.transpile !== false) {
			compiler.options.module.rules.push({
				test: TYPESCRIPT_RULE,
				dependency: { not: 'url' },
				type: 'javascript/auto',
				use: [
					{
						loader: 'builtin:swc-loader',
						options: {
							detectSyntax: 'auto',
							// Octane keeps decorators as authored. Without a version, SWC gives
							// them TypeScript's legacy semantics.
							jsc: {
								parser: { decorators: true },
								transform: { decoratorVersion: '2023-11' },
							},
						},
					},
				],
			});
		}
		// Each page compilation's data worker, whose modules the octane/data check also reads.
		const dataWorkers = new WeakMap();
		if (environment === 'client') {
			// Each worker, the data worker and the `module worker` and `module
			// sharedWorker` hosts, is the one file a child compilation builds. Unlike
			// an entry of this one, it gets none of the page's global entries (a dev
			// server's client) or chunk splitting, which the worker could not load,
			// and no page's HTML loads it. Each page compilation's hosts, by the block
			// request naming their blocks' URLs.
			const workers = new WeakMap();
			/** Page compilations whose runtime takes hot updates. */
			const hotCompilations = new WeakSet();
			/** The hosts, by request, that any page compilation has built. */
			const builtWorkers = new Set();
			/** Builds `requests`, which run in order, into one worker file. */
			const compileWorker = (compilation, name, filename, ...requests) =>
				new Promise((resolve, reject) =>
					compilation
						.createChildCompiler(
							name,
							{ filename },
							// A worker has no document to load chunks into, so its dynamic imports stay in the file.
							requests.map(
								(request) =>
									new compiler.webpack.EntryPlugin(compilerRoot, request, {
										name,
										asyncChunks: false,
									}),
							),
						)
						.compile((error, result) => (error ? reject(error) : resolve(result))),
				);
			const contentHash = (asset) =>
				createHash('sha256').update(asset.source.buffer()).digest('hex');
			/** The content hash of `compilation`'s host for `request`, unless it built none. */
			const hostHash = (compilation, request) => {
				const host = workers
					.get(compilation)
					?.get(request)
					?.getAsset(WORKER_HOSTS[request].path.slice(1));
				return host && contentHash(host);
			};
			/**
			 * Where `compilation`'s host for `request` is served. A build names it by
			 * its content, so it can be cached as immutable. A hot build, such as a
			 * dev server's, keeps the host's path, which a worker restarted by a hot
			 * update loads the new code from. A build shows it is hot only after the
			 * host is built, so the host is built at its path and renamed here.
			 */
			const hostFile = (compilation, request) => {
				const file = WORKER_HOSTS[request].path.slice(1);
				const hash = hostHash(compilation, request);
				if (hash === undefined || hotCompilations.has(compilation)) return file;
				return file.replace(/\.js$/, `-${hash.slice(0, 8)}.js`);
			};
			compiler.hooks.finishMake.tapPromise(PLUGIN_NAME, async (compilation) => {
				if (compilation.compiler.isChild()) return;
				// A host holds every block of its kind the page calls, and the page's
				// graph, built by now, names them.
				const files = new Map(Object.keys(WORKER_HOSTS).map((request) => [request, new Set()]));
				for (const module of iterable(compilation.modules)) {
					const resource = module.resource;
					// The loader keys a block by its real path, which `resource` is
					// not under `resolve.symlinks: false`.
					if (typeof resource === 'string')
						files.get(moduleBlockRequest(resource))?.add(realRoot(cleanModuleId(resource)));
				}
				const hosts = [];
				let dataRequests = [dataWorker];
				for (const [request, blocks] of files) {
					if (blocks.size === 0) continue;
					const keys = Object.fromEntries(
						[...blocks].sort().map((file) => [workerBlockKey(root, file), file]),
					);
					const { name, path } = WORKER_HOSTS[request];
					const host = compileWorker(
						compilation,
						name,
						path.slice(1),
						workerHostEntry(request, keys),
					);
					hosts.push(host.then((built) => [request, built]));
					// The data worker serves the shared blocks too, ahead of its own
					// module, for the tabs of the build the host's content names, so it
					// waits for the host.
					if (sharesDataWorker && request === 'shared-worker-url')
						dataRequests = host.then((built) => {
							const asset = built.getAsset(path.slice(1));
							if (asset === undefined) return [dataWorker];
							const build = contentHash(asset);
							return [workerHostEntry(request, keys, build), dataWorker];
						});
				}
				// The data worker keeps one path across deploys, so every tab shares one SharedWorker.
				const data =
					dataWorker &&
					Promise.resolve(dataRequests).then((requests) =>
						compileWorker(
							compilation,
							'octane-data-worker',
							DATA_WORKER_PATH.slice(1),
							...requests,
						),
					);
				const [built, dataBuilt] = await Promise.all([Promise.all(hosts), data]);
				if (built.length > 0) workers.set(compilation, new Map(built));
				for (const [request] of built) builtWorkers.add(request);
				if (dataBuilt) dataWorkers.set(compilation, dataBuilt);
				for (const worker of [...built.map(([, host]) => host), dataBuilt]) {
					if (!worker) continue;
					compilation.errors.push(...worker.errors);
					compilation.warnings.push(...worker.warnings);
					addDependencies(compilation.fileDependencies, worker.fileDependencies);
					addDependencies(compilation.contextDependencies, worker.contextDependencies);
					addDependencies(compilation.missingDependencies, worker.missingDependencies);
				}
			});
			// Assets emitted before the page compilation seals are lost, so the
			// workers' wait until now.
			compiler.hooks.thisCompilation.tap(PLUGIN_NAME, (compilation) => {
				compilation.hooks.additionalTreeRuntimeRequirements.tap(PLUGIN_NAME, (chunk) => {
					if (!chunk.hasRuntime()) return;
					for (const request of workers.get(compilation)?.keys() ?? []) {
						const file = () => hostFile(compilation, request);
						const build =
							sharesDataWorker && request === 'shared-worker-url'
								? () => hostHash(compilation, request)
								: undefined;
						compilation.addRuntimeModule(
							chunk,
							workerHostRuntimeModule(compiler.webpack, file, WORKER_HOSTS[request], build),
						);
					}
				});
				// Each runtime with HMR, however it was applied: `rspack serve` applies
				// the plugin itself, outside `plugins`.
				compilation.hooks.runtimeRequirementInTree
					.for(compiler.webpack.RuntimeGlobals.hmrDownloadManifest)
					.tap(PLUGIN_NAME, (chunk) => {
						hotCompilations.add(compilation);
						for (const request of builtWorkers) {
							compilation.addRuntimeModule(
								chunk,
								createWorkerHmrRuntimeModule(
									compiler.webpack,
									hostHash(compilation, request) ?? null,
									WORKER_HOSTS[request],
								),
							);
						}
					});

				compilation.hooks.processAssets.tap(
					{
						name: PLUGIN_NAME,
						stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL,
					},
					() => {
						for (const [request, host] of workers.get(compilation) ?? []) {
							const path = WORKER_HOSTS[request].path.slice(1);
							for (const { name, source, info } of host.getAssets())
								compilation.emitAsset(
									name === path ? hostFile(compilation, request) : name,
									source,
									info,
								);
						}
						for (const { name, source, info } of dataWorkers.get(compilation)?.getAssets() ?? [])
							compilation.emitAsset(name, source, info);
					},
				);
			});
		}
		// The octane/data contract check. `data: false` turns it off; otherwise
		// importing the generated manifest turns it on.
		const dataProgram = this.options.data === false ? null : createDataProgram(root);
		// TypeScript cannot resolve `x.tsrx?server`; keep its generated declaration current.
		const serverImportTypes = createServerImportTypes(root);
		if (dataProgram !== null) {
			compiler.options.module.rules.push(
				{ resolve: { alias: { [`${DATA_MANIFEST_MODULE}$`]: dataManifestPath } } },
				{
					resource: dataManifestPath,
					enforce: 'post',
					use: [
						{
							loader: dataManifestPath,
							options: {
								root,
								// Off the site root, the manifest tells the page where the data worker is served.
								setDataWorker:
									Boolean(dataWorker) &&
									environment === 'client' &&
									compiler.options.output.publicPath !== '/',
							},
						},
					],
				},
			);
		}
		// octane/router file routes: the route tree is written before each build,
		// and a route file added to or removed from its directory starts another.
		const routeFiles = this.options.routes === true ? {} : this.options.routes || null;
		if (routeFiles !== null) {
			let dir;
			const generate = () => {
				dir = writeRouteTree(root, routeFiles).dir;
			};
			compiler.hooks.beforeRun.tap(PLUGIN_NAME, generate);
			compiler.hooks.watchRun.tap(PLUGIN_NAME, generate);
			compiler.hooks.thisCompilation.tap(PLUGIN_NAME, (compilation) => {
				compilation.contextDependencies.add(dir);
			});
		}
		const layerRuntimeAliases = [];
		for (const [layer, specialization] of Object.entries(this.options.layerSpecializations ?? {})) {
			if (specialization.runtime === undefined) continue;
			const alias = { octane$: specialization.runtime };
			layerRuntimeAliases.push([alias, specialization.runtime]);
			compiler.options.module.rules.push({
				issuerLayer: layer,
				resolve: { alias },
			});
		}
		compiler.hooks.afterResolvers.tap(PLUGIN_NAME, () => {
			const resolver = addRuntimeAliases(
				compiler,
				runtimeRequest,
				root,
				this.options.runtime !== undefined,
				environment,
			);
			for (const [alias, request] of layerRuntimeAliases) {
				alias.octane$ = resolveRuntimeModule(resolver, request, root);
			}
		});

		let discovery;
		const discover = () => {
			if (discovery === undefined) {
				discovery = discoverAll(discoveryCompilers);
				this.sourceDependencies = Object.freeze([...(discovery.packages ?? [])]);
			}
			return discovery;
		};
		compiler.hooks.invalid?.tap(PLUGIN_NAME, (filename) => {
			for (const current of discoveryCompilers) current.invalidate(filename);
			discovery = undefined;
		});
		compiler.hooks.watchRun?.tap(PLUGIN_NAME, () => {
			for (const current of discoveryCompilers) current.invalidate();
			discovery = undefined;
			for (const file of [...(compiler.modifiedFiles ?? []), ...(compiler.removedFiles ?? [])]) {
				dataProgram?.invalidate(file);
				serverImportTypes.invalidate(file);
			}
		});
		compiler.hooks.thisCompilation?.tap(PLUGIN_NAME, (compilation) => {
			const collisions = serverImportTypes.write();
			if (environment === 'client') {
				for (const message of collisions)
					compilation.warnings.push(new compiler.webpack.WebpackError(message));
			}
			const current = discover();
			addDependencies(compilation.fileDependencies, current.dependencies);
			addDependencies(compilation.missingDependencies, current.missingDependencies);
			if (dataProgram !== null) {
				compilation.hooks.finishModules.tap(PLUGIN_NAME, (modules) => {
					// The data worker's own modules, from its child compilation, built by now.
					const worker = dataWorkers.get(compilation);
					if (worker !== undefined) {
						const resources = new Set(Array.from(modules, (module) => module.resource));
						modules = [
							...modules,
							...Array.from(iterable(worker.modules)).filter(
								(module) => !resources.has(module.resource),
							),
						];
					}
					// Opted in by `data: true` or by importing the manifest, which is in
					// the graph by now.
					if (
						this.options.data !== true &&
						![...modules].some((module) => module.resource === dataManifestPath)
					)
						return;
					const report = (list, diagnostic) =>
						list.push(new compiler.webpack.WebpackError(formatDataDiagnostic(diagnostic, root)));
					for (const module of modules) {
						if (typeof module.resource !== 'string') continue;
						const file = module.resource.split('?')[0];
						for (const diagnostic of dataProgram.check(file))
							report(compilation.errors, diagnostic);
					}
					// The whole program is read from disk, so the client build reports it
					// once. Dev reports it as warnings, which the overlay shows.
					if (environment !== 'client') return;
					for (const diagnostic of dataProgram.report()) {
						report(
							diagnostic.severity === 'hint' || dev ? compilation.warnings : compilation.errors,
							diagnostic,
						);
					}
				});
			}
			if (environment === 'client') {
				const IndependentHydrationRuntimeModule = independentHydrationRuntimeModule(
					compiler,
					compilation,
				);
				compilation.hooks.additionalTreeRuntimeRequirements?.tap(
					PLUGIN_NAME,
					(chunk, runtimeRequirements) => {
						if (!chunk.hasRuntime?.()) return;
						const modules = collectIndependentHydrationModules(compilation);
						const featureModules = modules.filter(
							({ info }) =>
								info.streamedSignals === true || (info.independentWidgets?.length ?? 0) > 0,
						);
						if (
							featureModules.length > 0 &&
							compiler.options.plugins.some(
								(plugin) => plugin instanceof compiler.webpack.HotModuleReplacementPlugin,
							)
						) {
							runtimeRequirements.add(compiler.webpack.RuntimeGlobals.interceptModuleExecution);
							runtimeRequirements.add(compiler.webpack.RuntimeGlobals.moduleCache);
							runtimeRequirements.add(compiler.webpack.RuntimeGlobals.global);
							compilation.addRuntimeModule(
								chunk,
								createStreamedSignalHmrRuntimeModule(compiler, compilation, featureModules),
							);
						}
						if (independentHydrationTargets(modules).length === 0) {
							return;
						}
						runtimeRequirements.add(compiler.webpack.RuntimeGlobals.ensureChunk);
						runtimeRequirements.add(compiler.webpack.RuntimeGlobals.require);
						compilation.addRuntimeModule(chunk, new IndependentHydrationRuntimeModule());
					},
				);
				compilation.hooks.processAssets.tap(
					{
						name: PLUGIN_NAME,
						stage: compiler.webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT,
					},
					() => {
						emitClientReferenceManifest(compiler, compilation);
						emitIndependentHydrationManifest(
							compiler,
							compilation,
							this.options.clientBuildMode ??
								(compiler.options.mode === 'development' ? 'development' : 'production'),
						);
					},
				);
			}
		});
	}
}

export function octaneRspack(options) {
	return new OctaneRspackPlugin(options);
}
