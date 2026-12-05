// Deferred hydration optional capability drivers. This module has no runtime
// imports, so a bundler places it ahead of every reader and evaluates it before
// any module that installs a driver, even across circular runtime imports.
//
// Only bundles that use interaction hydration (or dynamic/split/public Hydrate)
// install HYDRATE_INTERACTION_DRIVER, and only bundles that use prefetch or
// split loading (`__load`) install HYDRATE_PREFETCH_DRIVER. Without them,
// production minifiers fold every guard to null and drop the corresponding
// capture, replay, prefetch, and module-loading subsystems.

import type { HydrationIntentBoundary, HydrationReplayIntent } from './hydration/event-capture.js';
import type { HydrationPrefetchWaitReason, HydrationStrategy } from './hydration/types.js';
import type { HydrateSlot } from './runtime/types.js';

export interface HydrateInteractionDriver {
	init(doc: Document): void;
	takeDelegated(wrapper: Element): boolean;
	register(
		wrapper: Element,
		state: HydrateSlot,
		resolveStrategy: (state: HydrateSlot) => HydrationStrategy,
		request: (state: HydrateSlot) => void,
	): HydrationIntentBoundary;
	unregister(wrapper: Element, boundary: HydrationIntentBoundary): void;
	takePending(wrapper: Element): HydrationReplayIntent[] | undefined;
	install(
		state: HydrateSlot,
		strategy: HydrationStrategy,
		request: (state: HydrateSlot) => void,
	): () => void;
	replay(state: HydrateSlot, isDiscarded: (node: Node) => boolean): void;
}

export interface HydratePrefetchDriver {
	preload(
		state: HydrateSlot,
		onFail: (state: HydrateSlot, error: unknown) => void,
	): Promise<void> | null;
	beginProcedural(
		state: HydrateSlot,
		onFail: (state: HydrateSlot, error: unknown) => void,
	): Promise<void> | null;
	resolveWaiters(state: HydrateSlot, reason: HydrationPrefetchWaitReason): void;
}

export let HYDRATE_INTERACTION_DRIVER: HydrateInteractionDriver | null = null;
export let HYDRATE_PREFETCH_DRIVER: HydratePrefetchDriver | null = null;

export function setHydrateInteractionDriver(driver: HydrateInteractionDriver): void {
	HYDRATE_INTERACTION_DRIVER = driver;
}

export function setHydratePrefetchDriver(driver: HydratePrefetchDriver): void {
	HYDRATE_PREFETCH_DRIVER = driver;
}
