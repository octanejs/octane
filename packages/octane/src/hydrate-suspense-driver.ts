// Deferred hydration ↔ Suspense/Try optional driver. This module has no runtime
// imports, so a bundler places it ahead of every reader and evaluates it before
// any module that installs the driver, even across circular runtime imports.
//
// Only bundles that retain Suspense, @try, lazy(), split Hydrate (__load), or
// public Hydrate install this driver. Without it, inline `<Hydrate split={false}>`
// and independent islands adopt their server range directly and production
// minifiers fold every read of HYDRATE_SUSPENSE_DRIVER to null, dropping
// runtime/suspense.ts.

import type { Block, ComponentBody, Scope } from './runtime/types.js';

export interface HydrateSuspenseDriver {
	tryBlock: (
		parentScope: Scope,
		slotKey: number,
		domParent: Node,
		tryBody: ComponentBody,
		catchBody: ComponentBody | null,
		pendingBody: ComponentBody | null,
		anchor?: Node | null,
	) => () => void;
	retryBatch: (block: Block) => { afterCommit?: Array<() => void> | undefined } | null;
	visibilityOwner: (
		block: Block | null,
		includeActivity: true,
		visibleMode?: 'urgent' | 'transition',
	) => unknown;
}

export let HYDRATE_SUSPENSE_DRIVER: HydrateSuspenseDriver | null = null;

export function setHydrateSuspenseDriver(driver: HydrateSuspenseDriver): void {
	HYDRATE_SUSPENSE_DRIVER = driver;
}
