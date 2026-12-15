// Optional-capability presence flags. This module imports nothing, so a bundler
// emits its `let` bindings above every top-level call (such as context-epoch,
// dom-tables, runtime-tags, or document-owner). oxc's minifier only constant-
// folds a never-written top-level `let` in compound expressions (`F && expr`,
// `a || (F && b)`) when it precedes the first side-effectful or throwing top-
// level statement; keeping these flags here alongside hydration-flag.ts and
// rollback-flag.ts lets every unused capability fold completely.

export let COMMIT_WORK = false;
export function markCommitWork(): void {
	COMMIT_WORK = true;
}

export let NON_ROOT_CAPTURE = false;
export function markNonRootCapture(): void {
	NON_ROOT_CAPTURE = true;
}

export let CATCH_ARM_ENABLED = false;
export function enableCatchArm(): void {
	CATCH_ARM_ENABLED = true;
}

export let HOOK_CELLS_USED = false;
export function enableHookCells(): void {
	HOOK_CELLS_USED = true;
}

export let COMMIT_ERROR_REPORTED = false;
export function markCommitErrorReported(): void {
	COMMIT_ERROR_REPORTED = true;
}

export let EFFECT_EVENT_UPDATES_USED = false;
export function markEffectEventUpdatesUsed(): void {
	EFFECT_EVENT_UPDATES_USED = true;
}

export let EFFECT_EVENT_ACTIONS_USED = false;
export function markEffectEventActionsUsed(): void {
	EFFECT_EVENT_ACTIONS_USED = true;
}

export let PORTAL_EVENTS_USED = false;
export function enablePortalEvents(): void {
	PORTAL_EVENTS_USED = true;
}

export let CAPTURE_EVENTS_USED = false;
export function enableCaptureEvents(): void {
	CAPTURE_EVENTS_USED = true;
}

export let CONTROLLED_SYNCS_USED = false;
export function markControlledSyncsUsed(): void {
	CONTROLLED_SYNCS_USED = true;
}

export let EFFECT_HOOKS = false;
export let MUTATION_EFFECTS = false;
export let PASSIVE_EFFECTS = false;
export function markMutationEffectsUsed(): void {
	EFFECT_HOOKS = true;
	MUTATION_EFFECTS = true;
}
export function markPassiveEffectsUsed(): void {
	EFFECT_HOOKS = true;
	PASSIVE_EFFECTS = true;
}

export let DYNAMIC_HOST_PROPS_USED = false;
export function markDynamicHostPropsUsed(): void {
	DYNAMIC_HOST_PROPS_USED = true;
}

export let WARM_EVER = false;
export function markWarmEver(): void {
	WARM_EVER = true;
}

export let ELEMENT_DESCRIPTORS = false;
export function enableElementDescriptors(): void {
	ELEMENT_DESCRIPTORS = true;
}

export let DESCRIPTOR_HOSTS_USED = false;
export function enableDescriptorHosts(): void {
	DESCRIPTOR_HOSTS_USED = true;
}

export let KEYED_LISTS_USED = false;
export function enableKeyedLists(): void {
	KEYED_LISTS_USED = true;
}

export let MAP_SLOTS_USED = false;
export function enableMapSlots(): void {
	MAP_SLOTS_USED = true;
}

export let HYDRATE_DISCARD_TRACKING = false;
export function enableHydrateDiscardTracking(): void {
	HYDRATE_DISCARD_TRACKING = true;
}

export let FOR_SLOTS_USED = false;
export function enableForSlots(): void {
	FOR_SLOTS_USED = true;
}

export let CHILD_SLOTS_USED = false;
export function enableChildSlots(): void {
	CHILD_SLOTS_USED = true;
}

export let ACTIVITY_SLOTS_USED = false;
export function markActivitySlotsUsed(): void {
	ACTIVITY_SLOTS_USED = true;
}

export let ROOT_SIGNAL_OPTIONS = false;
export function markRootSignalOptions(): void {
	ROOT_SIGNAL_OPTIONS = true;
}

export let GENERIC_ROOTS_USED = false;
export function installGenericRoot(): void {
	GENERIC_ROOTS_USED = true;
}

export let SIGNAL_BINDINGS_ENABLED = false;
export function markSignalBindingsEnabled(): void {
	SIGNAL_BINDINGS_ENABLED = true;
}

export let FRAGMENT_USED = false;
export function markFragmentUsed(): void {
	FRAGMENT_USED = true;
}

export let STORE_SYNC_ENABLED = false;
export function markStoreSyncEnabled(): void {
	STORE_SYNC_ENABLED = true;
}

export let FRAGMENT_REFS = false;
export function enableFragmentRefs(): void {
	FRAGMENT_REFS = true;
}

export let DANGER_HTML_EVER_ACTIVE = false;
export function markDangerHtmlEverActive(): void {
	DANGER_HTML_EVER_ACTIVE = true;
}

export let OPAQUE_TEMPLATES = false;
export function markOpaqueTemplates(): void {
	OPAQUE_TEMPLATES = true;
}

export let SIGNAL_RETRY_OWNERS_RETAINED = false;
export function markSignalRetryOwnersRetained(): void {
	SIGNAL_RETRY_OWNERS_RETAINED = true;
}

export let SIGNAL_EVENT_OWNERS_RECORDED = false;
export function markSignalEventOwnersRecorded(): void {
	SIGNAL_EVENT_OWNERS_RECORDED = true;
}

export let BRANCH_SLOTS_USED = false;
export function enableBranchSlots(): void {
	BRANCH_SLOTS_USED = true;
}

export let CONTEXT_USED = false;
export function markContextUsed(): void {
	CONTEXT_USED = true;
}

export let STRUCTURAL_SIGNAL_INSTANCE_KEY_USED = false;
export function markStructuralSignalInstanceKeyUsed(): void {
	STRUCTURAL_SIGNAL_INSTANCE_KEY_USED = true;
}

export let CHILDREN_SIGNAL_OWNERS_USED = false;
export function markChildrenSignalOwnersUsed(): void {
	CHILDREN_SIGNAL_OWNERS_USED = true;
}

export let HOST_CONTEXT_REQUEST_USED = false;
export function markHostContextRequestUsed(): void {
	HOST_CONTEXT_REQUEST_USED = true;
}

export let SCOPE_CTX_VALUES_USED = false;
export function markScopeCtxValuesUsed(): void {
	SCOPE_CTX_VALUES_USED = true;
}

export let STORE_HYDRATION_USED = false;
export function markStoreHydrationUsed(): void {
	STORE_HYDRATION_USED = true;
}

// Optional visibility overlays must not add a WeakMap lookup to ordinary text
// or style updates. Keeping their live writers here lets oxc fold them to null
// directly in bundles that never hide DOM nodes, with zero extra flag check.
export let hiddenTextWriter: ((node: Text, value: string) => boolean) | null = null;
export function setHiddenTextWriter(writer: ((node: Text, value: string) => boolean) | null): void {
	hiddenTextWriter = writer;
}

export let hiddenStyleWriter:
	((el: HTMLElement | SVGElement, value: any, previous: any, property?: string) => boolean) | null =
	null;
export function setHiddenStyleWriter(
	writer:
		| ((el: HTMLElement | SVGElement, value: any, previous: any, property?: string) => boolean)
		| null,
): void {
	hiddenStyleWriter = writer;
}
