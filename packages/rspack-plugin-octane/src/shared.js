import { normalizeRendererConfig } from 'octane/compiler/renderers';

const CLIENT_TARGETS = new Set(['web', 'webworker', 'electron-renderer', 'browserslist']);

function targetValues(target) {
	if (Array.isArray(target)) return target.flatMap(targetValues);
	return typeof target === 'string' ? [target.toLowerCase()] : [];
}

/**
 * Infer which Octane runtime a Rspack compilation consumes. Explicit plugin
 * options remain authoritative; this helper covers Rspack's standard target
 * names when the environment is omitted.
 */
export function inferRspackEnvironment(target) {
	const values = targetValues(target);
	for (const value of values) {
		if (
			value === 'node' ||
			value.startsWith('node') ||
			value === 'async-node' ||
			value.startsWith('async-node') ||
			value === 'electron-main' ||
			value === 'electron-preload' ||
			value === 'nwjs' ||
			value.startsWith('nwjs')
		) {
			return 'server';
		}
	}
	for (const value of values) {
		if (CLIENT_TARGETS.has(value) || value.startsWith('web')) return 'client';
	}
	return 'client';
}

const SHARED_OPTION_KEYS = [
	'root',
	'environment',
	'hmr',
	'dev',
	'profile',
	'strong',
	'strongDependencies',
	'strongImports',
	'knownAttributeSpreads',
	'exclude',
	'renderers',
	'requireDirective',
	'universalRuntime',
	'layerSpecializations',
	'textTypes',
];
// The plugin sets `crossOriginWorkerHost` from Rspack's `output.publicPath`,
// and passes `sharedWorkerHost` on.
const LOADER_OPTION_KEYS = new Set([
	...SHARED_OPTION_KEYS,
	'crossOriginWorkerHost',
	'sharedWorkerHost',
]);
const PLUGIN_OPTION_KEYS = new Set([
	...SHARED_OPTION_KEYS,
	'parallel',
	'runtime',
	'transpile',
	'cssModuleConstants',
	'clientBuildMode',
	'dataWorker',
	'dataClient',
	'sharedWorkerHost',
	'data',
	'routes',
]);
const LAYER_SPECIALIZATION_KEYS = new Set(['runtime', 'renderers', 'universalRuntime']);

function normalizeRuntimeRequest(value, label = 'runtime') {
	if (value !== undefined && (typeof value !== 'string' || value.trim() !== value || !value)) {
		throw new TypeError(
			`@octanejs/rspack-plugin: \`${label}\` must be a non-empty module request string.`,
		);
	}
	return value;
}

function normalizeUniversalRuntime(value) {
	if (value === undefined) return undefined;
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('@octanejs/rspack-plugin: `universalRuntime` must be an object.');
	}
	for (const key of Object.keys(value)) {
		if (key !== 'runtime' && key !== 'thread') {
			throw new TypeError(`@octanejs/rspack-plugin: unknown \`universalRuntime.${key}\` option.`);
		}
	}
	if (
		typeof value.runtime !== 'string' ||
		!/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(value.runtime)
	) {
		throw new TypeError(
			'@octanejs/rspack-plugin: `universalRuntime.runtime` must be a lowercase runtime ID.',
		);
	}
	if (value.thread !== 'background' && value.thread !== 'main-thread') {
		throw new TypeError(
			'@octanejs/rspack-plugin: `universalRuntime.thread` must be "background" or "main-thread".',
		);
	}
	return Object.freeze({ runtime: value.runtime, thread: value.thread });
}

function normalizeLayerSpecializations(value) {
	if (value === undefined) return undefined;
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError('@octanejs/rspack-plugin: `layerSpecializations` must be an object map.');
	}
	const entries = Object.entries(value).sort(([left], [right]) =>
		left < right ? -1 : left > right ? 1 : 0,
	);
	const normalized = [];
	for (const [layer, specialization] of entries) {
		if (!layer || layer.trim() !== layer) {
			throw new TypeError(
				'@octanejs/rspack-plugin: `layerSpecializations` keys must be non-empty layer names without surrounding whitespace.',
			);
		}
		if (
			specialization === null ||
			typeof specialization !== 'object' ||
			Array.isArray(specialization)
		) {
			throw new TypeError(
				`@octanejs/rspack-plugin: \`layerSpecializations.${layer}\` must be an object.`,
			);
		}
		for (const key of Object.keys(specialization)) {
			if (!LAYER_SPECIALIZATION_KEYS.has(key)) {
				throw new TypeError(
					`@octanejs/rspack-plugin: unknown \`layerSpecializations.${layer}.${key}\` option.`,
				);
			}
		}
		const runtime = normalizeRuntimeRequest(
			specialization.runtime,
			`layerSpecializations.${layer}.runtime`,
		);
		const renderers =
			specialization.renderers === undefined
				? undefined
				: normalizeRendererConfig(specialization.renderers);
		const universalRuntime = normalizeUniversalRuntime(specialization.universalRuntime);
		normalized.push([
			layer,
			Object.freeze({
				...(runtime === undefined ? null : { runtime }),
				...(renderers === undefined ? null : { renderers }),
				...(universalRuntime === undefined ? null : { universalRuntime }),
			}),
		]);
	}
	return Object.freeze(Object.fromEntries(normalized));
}

/** Select the compiler-facing options for a module's Rspack layer. */
export function selectLayerCompilerOptions(options, module) {
	const layer = typeof module?.layer === 'string' ? module.layer : undefined;
	const specialization = layer === undefined ? undefined : options.layerSpecializations?.[layer];
	return {
		renderers: specialization?.renderers ?? options.renderers,
		universalRuntime: specialization?.universalRuntime ?? options.universalRuntime,
	};
}

function assertBooleanOption(options, key) {
	if (options[key] !== undefined && typeof options[key] !== 'boolean') {
		throw new TypeError(`@octanejs/rspack-plugin: \`${key}\` must be a boolean.`);
	}
}

function normalizeParallelOption(value) {
	if (value === undefined || typeof value === 'boolean') return value;
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		throw new TypeError(
			'@octanejs/rspack-plugin: `parallel` must be a boolean or an options object.',
		);
	}
	for (const key of Object.keys(value)) {
		if (key !== 'maxWorkers') {
			throw new TypeError(`@octanejs/rspack-plugin: unknown \`parallel.${key}\` option.`);
		}
	}
	if (
		value.maxWorkers !== undefined &&
		(!Number.isSafeInteger(value.maxWorkers) || value.maxWorkers < 1)
	) {
		throw new TypeError(
			'@octanejs/rspack-plugin: `parallel.maxWorkers` must be a positive integer.',
		);
	}
	return Object.freeze(value.maxWorkers === undefined ? {} : { maxWorkers: value.maxWorkers });
}

function normalizeOptions(value, plugin) {
	const options = value ?? {};
	if (typeof options !== 'object' || Array.isArray(options)) {
		throw new TypeError('@octanejs/rspack-plugin: options must be an object.');
	}
	const allowed = plugin ? PLUGIN_OPTION_KEYS : LOADER_OPTION_KEYS;
	for (const key of Object.keys(options)) {
		if (!allowed.has(key)) {
			throw new TypeError(`@octanejs/rspack-plugin: unknown option \`${key}\`.`);
		}
	}
	if (options.root !== undefined && typeof options.root !== 'string') {
		throw new TypeError('@octanejs/rspack-plugin: `root` must be a path string.');
	}
	if (plugin) normalizeRuntimeRequest(options.runtime);
	if (plugin) normalizeRuntimeRequest(options.dataWorker, 'dataWorker');
	if (plugin) normalizeRuntimeRequest(options.dataClient, 'dataClient');
	if (plugin && options.dataClient !== undefined && options.dataWorker !== undefined) {
		throw new TypeError('@octanejs/rspack-plugin: pass `dataClient` or `dataWorker`, not both.');
	}
	if (options.sharedWorkerHost !== undefined && options.sharedWorkerHost !== 'dataWorker') {
		throw new TypeError("@octanejs/rspack-plugin: `sharedWorkerHost` must be 'dataWorker'.");
	}
	if (
		plugin &&
		options.sharedWorkerHost !== undefined &&
		options.dataWorker === undefined &&
		options.dataClient === undefined
	) {
		throw new TypeError(
			"@octanejs/rspack-plugin: `sharedWorkerHost: 'dataWorker'` needs `dataWorker` or `dataClient`.",
		);
	}
	if (
		plugin &&
		options.routes !== undefined &&
		typeof options.routes !== 'boolean' &&
		(options.routes === null || typeof options.routes !== 'object' || Array.isArray(options.routes))
	) {
		throw new TypeError('@octanejs/rspack-plugin: `routes` must be a boolean or { dir?, out? }.');
	}
	if (plugin && options.dataClient !== undefined && options.data === false) {
		throw new TypeError(
			'@octanejs/rspack-plugin: `dataClient` needs the generated `octane/data/manifest`; drop `data: false`.',
		);
	}
	if (plugin && options.data !== undefined && typeof options.data !== 'boolean') {
		throw new TypeError('@octanejs/rspack-plugin: `data` must be a boolean when provided.');
	}
	if (
		plugin &&
		options.clientBuildMode !== undefined &&
		options.clientBuildMode !== 'production' &&
		options.clientBuildMode !== 'development'
	) {
		throw new TypeError(
			'@octanejs/rspack-plugin: `clientBuildMode` must be "production" or "development".',
		);
	}
	if (
		options.environment !== undefined &&
		options.environment !== 'client' &&
		options.environment !== 'server'
	) {
		throw new TypeError('@octanejs/rspack-plugin: `environment` must be "client" or "server".');
	}
	assertBooleanOption(options, 'hmr');
	assertBooleanOption(options, 'dev');
	assertBooleanOption(options, 'profile');
	assertBooleanOption(options, 'strong');
	assertBooleanOption(options, 'strongImports');
	assertBooleanOption(options, 'requireDirective');
	assertBooleanOption(options, 'crossOriginWorkerHost');
	if (
		options.exclude !== undefined &&
		(!Array.isArray(options.exclude) || options.exclude.some((entry) => typeof entry !== 'string'))
	) {
		throw new TypeError('@octanejs/rspack-plugin: `exclude` must be an array of path strings.');
	}
	if (plugin) assertBooleanOption(options, 'transpile');
	if (options.textTypes !== undefined) {
		if (
			options.textTypes === null ||
			typeof options.textTypes !== 'object' ||
			Array.isArray(options.textTypes) ||
			Object.keys(options.textTypes).some((key) => key !== 'tsconfig') ||
			typeof options.textTypes.tsconfig !== 'string' ||
			options.textTypes.tsconfig.trim() !== options.textTypes.tsconfig ||
			!options.textTypes.tsconfig
		) {
			throw new TypeError(
				'@octanejs/rspack-plugin: `textTypes` must be an object with a non-empty `tsconfig` path.',
			);
		}
	}
	if (
		plugin &&
		options.cssModuleConstants !== undefined &&
		typeof options.cssModuleConstants !== 'boolean' &&
		typeof options.cssModuleConstants !== 'function'
	) {
		throw new TypeError(
			'@octanejs/rspack-plugin: `cssModuleConstants` must be a boolean or a provider function.',
		);
	}
	const parallel = plugin ? normalizeParallelOption(options.parallel) : undefined;
	const renderers =
		options.renderers === undefined ? undefined : normalizeRendererConfig(options.renderers);
	const universalRuntime = normalizeUniversalRuntime(options.universalRuntime);
	const layerSpecializations = normalizeLayerSpecializations(options.layerSpecializations);

	const normalized = {
		...(options.root === undefined ? null : { root: options.root }),
		...(options.environment === undefined ? null : { environment: options.environment }),
		...(options.hmr === undefined ? null : { hmr: options.hmr }),
		...(options.dev === undefined ? null : { dev: options.dev }),
		...(options.profile === undefined ? null : { profile: options.profile }),
		...(options.strong === undefined ? null : { strong: options.strong }),
		...(options.strongImports === undefined ? null : { strongImports: options.strongImports }),
		...(options.strongDependencies === undefined
			? null
			: { strongDependencies: options.strongDependencies }),
		...(options.knownAttributeSpreads === undefined
			? null
			: { knownAttributeSpreads: options.knownAttributeSpreads }),
		...(options.exclude === undefined ? null : { exclude: [...options.exclude] }),
		...(renderers === undefined ? null : { renderers }),
		...(universalRuntime === undefined ? null : { universalRuntime }),
		...(layerSpecializations === undefined ? null : { layerSpecializations }),
		...(options.requireDirective === undefined
			? null
			: { requireDirective: options.requireDirective }),
		...(options.textTypes === undefined
			? null
			: { textTypes: Object.freeze({ tsconfig: options.textTypes.tsconfig }) }),
		...(options.crossOriginWorkerHost === undefined
			? null
			: { crossOriginWorkerHost: options.crossOriginWorkerHost }),
		...(options.sharedWorkerHost === undefined
			? null
			: { sharedWorkerHost: options.sharedWorkerHost }),
		...(plugin && parallel !== undefined ? { parallel } : null),
		...(plugin && options.clientBuildMode !== undefined
			? { clientBuildMode: options.clientBuildMode }
			: null),
		...(plugin && options.transpile !== undefined ? { transpile: options.transpile } : null),
		...(plugin && options.runtime !== undefined ? { runtime: options.runtime } : null),
		...(plugin && options.dataWorker !== undefined ? { dataWorker: options.dataWorker } : null),
		...(plugin && options.dataClient !== undefined ? { dataClient: options.dataClient } : null),
		...(plugin && options.data !== undefined ? { data: options.data } : null),
		...(plugin && options.routes !== undefined ? { routes: options.routes } : null),
		...(plugin && options.cssModuleConstants !== undefined
			? { cssModuleConstants: options.cssModuleConstants }
			: null),
	};
	if (normalized.exclude) Object.freeze(normalized.exclude);
	return Object.freeze(normalized);
}

export function normalizeLoaderOptions(value) {
	return normalizeOptions(value, false);
}

export function normalizePluginOptions(value) {
	return normalizeOptions(value, true);
}

/** Read the serializable metadata attached to an Octane-transformed module. */
export function getOctaneRspackBuildInfo(module) {
	const value = module?.buildInfo?.octane;
	const nestedReferenceValid =
		value?.clientReference !== null &&
		typeof value?.clientReference === 'object' &&
		typeof value.clientReference.id === 'string' &&
		typeof value.clientReference.moduleId === 'string' &&
		typeof value.clientReference.renderer === 'string';
	const universalRuntimeValid =
		value?.universalRuntime !== null &&
		typeof value?.universalRuntime === 'object' &&
		typeof value.universalRuntime.runtime === 'string' &&
		(value.universalRuntime.thread === 'background' ||
			value.universalRuntime.thread === 'main-thread');
	if (
		value &&
		typeof value === 'object' &&
		typeof value.canonicalId === 'string' &&
		(value.transformKind === 'compile' ||
			value.transformKind === 'slots' ||
			value.transformKind === 'client-only-stub' ||
			value.transformKind === 'server-stubs') &&
		typeof value.serverRpc === 'boolean' &&
		(value.resourceQuery === undefined || typeof value.resourceQuery === 'string') &&
		(value.independentWidgets === undefined || Array.isArray(value.independentWidgets)) &&
		(value.clientReference === undefined || nestedReferenceValid) &&
		(value.universalRuntime === undefined || universalRuntimeValid)
	) {
		return value;
	}
	return null;
}
