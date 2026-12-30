// Renderer-neutral context identity, without loading a renderer runtime.
export { isContext, registerContext } from '../context-identity.js';

// Standalone render passes (e.g. Lynx first screen) share the cache context
// without pulling in either renderer's scheduler.
export { cache, cacheSignal, cachedCallScope, setUniversalCacheScope } from '../universal-cache.js';
