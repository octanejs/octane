import octaneLoader from './loader.js';
import { CSS_MODULE_BUILD_INFO_KEY, CSS_MODULE_CONTEXT_KEY } from './css-module-data.js';
import {
	VOID_COMPONENT_BUILD_INFO_KEY,
	VOID_COMPONENT_CONTEXT_KEY,
} from './void-component-data.js';

/**
 * Run the unchanged public Octane loader inside Rspack's worker pool. Rspack
 * proxies resolution, ordinary file dependencies, warnings, and asynchronous
 * callbacks, but omits addMissingDependency and, before 2.4, the module's
 * layer and buildInfo.
 */
export default function parallelOctaneLoader(source, sourceMap) {
	const missingDependencies = [];
	const module = this._module;
	const finalizer = this.loaders[this.loaderIndex - 1];
	// Before Rspack 2.3.6 a worker's loader kept its pitch data on `loaderItem`.
	const data = finalizer?.data ?? finalizer?.loaderItem?.data;
	// Since Rspack 2.4 the worker's module knows its layer, which is read-only.
	if (module.layer == null && data?.octaneLayer != null) module.layer = data.octaneLayer;
	this[CSS_MODULE_CONTEXT_KEY] = data?.[CSS_MODULE_CONTEXT_KEY] ?? undefined;
	this[VOID_COMPONENT_CONTEXT_KEY] = data?.[VOID_COMPONENT_CONTEXT_KEY] ?? undefined;

	const callback = this.callback.bind(this);
	const async = this.async.bind(this);
	const withWorkerMetadata = (finish) => (error, output, outputMap, metadata) => {
		if (error) {
			finish(error);
			return;
		}
		finish(null, output, outputMap, {
			...(metadata ?? {}),
			__octaneParallelLoader: {
				buildInfo: module.buildInfo?.octane ?? null,
				...(module.buildInfo?.[CSS_MODULE_BUILD_INFO_KEY] === undefined
					? null
					: { cssModuleBuildInfo: module.buildInfo[CSS_MODULE_BUILD_INFO_KEY] }),
				...(module.buildInfo?.[VOID_COMPONENT_BUILD_INFO_KEY] === undefined
					? null
					: { voidComponentBuildInfo: module.buildInfo[VOID_COMPONENT_BUILD_INFO_KEY] }),
				missingDependencies,
			},
		});
	};

	this.addMissingDependency = (dependency) => missingDependencies.push(dependency);
	this.callback = withWorkerMetadata(callback);
	this.async = () => withWorkerMetadata(async());
	return octaneLoader.call(this, source, sourceMap);
}
