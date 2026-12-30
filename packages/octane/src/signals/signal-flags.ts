// Signal-capability presence flags. This module imports nothing, so a bundler
// emits its `let` bindings above every top-level call, and it stays inside
// `signals/` so split-runtime builds do not share `capability-flags.ts` across
// chunks. Read each flag only as a condition (`if (F)` or `F ? a : b`) so
// oxc's minifier constant-folds every unused signal capability completely.

export let STORE_HYDRATION_USED = false;
export function markStoreHydrationUsed(): void {
	STORE_HYDRATION_USED = true;
}

export let SIGNAL_STORED_STATE_USED = false;
export function markSignalStoredStateUsed(): void {
	SIGNAL_STORED_STATE_USED = true;
}

export let NATIVE_ADOPTION_ENABLED = false;
export function markNativeAdoptionEnabled(): void {
	NATIVE_ADOPTION_ENABLED = true;
}

export let NATIVE_PRODUCER_PUBLICATION_USED = false;
export function markNativeProducerPublicationUsed(): void {
	NATIVE_PRODUCER_PUBLICATION_USED = true;
}

export let SCOPE_ADOPTION_USED = false;
export function markScopeAdoptionUsed(): void {
	SCOPE_ADOPTION_USED = true;
}

export let SIGNAL_WATCHED_USED = false;
export function markSignalWatchedUsed(): void {
	SIGNAL_WATCHED_USED = true;
}

export let SIGNAL_MAP_USED = false;
export function markSignalMapUsed(): void {
	SIGNAL_MAP_USED = true;
}

export let SIGNAL_EFFECTS_USED = false;
export function markSignalEffectsUsed(): void {
	SIGNAL_EFFECTS_USED = true;
}

export let SIGNAL_LEAN_COMPUTED_USED = false;
export function markSignalLeanComputedUsed(): void {
	SIGNAL_LEAN_COMPUTED_USED = true;
}

/** Live scope.derived$ readers, not writable-only or declaration-only bundles. */
export let SIGNAL_SCOPE_DERIVED_USED = false;
export function markSignalScopeDerivedUsed(): void {
	SIGNAL_SCOPE_DERIVED_USED = true;
}

export let SIGNAL_TRACKING_USED = false;
export function markSignalTrackingUsed(): void {
	SIGNAL_TRACKING_USED = true;
}

export let SIGNAL_LIFECYCLE_USED = false;
export function markSignalLifecycleUsed(): void {
	SIGNAL_LIFECYCLE_USED = true;
}

export let SIGNAL_PUBLIC_SCOPE_USED = false;
export function markSignalPublicScopeUsed(): void {
	SIGNAL_PUBLIC_SCOPE_USED = true;
}

export let NATIVE_DOM_VALUE_USED = false;
export function markNativeDomValueUsed(): void {
	NATIVE_DOM_VALUE_USED = true;
}

export let SIGNAL_PENDING_USED = false;
export function markSignalPendingUsed(): void {
	SIGNAL_PENDING_USED = true;
}
export function signalPendingEntry<T>(entry: T): T {
	SIGNAL_PENDING_USED = true;
	return entry;
}

export let PRESENT_DURING_FLUSH_USED = false;
export function markPresentDuringFlushUsed(): void {
	PRESENT_DURING_FLUSH_USED = true;
}

export let BINDING_HANDOFF_EVENTS_USED = false;
export function markBindingHandoffEventsUsed(): void {
	BINDING_HANDOFF_EVENTS_USED = true;
}

export let NATIVE_READ_REBASE_USED = false;
export function nativeReadRebaseEntry<T>(entry: T): T {
	NATIVE_READ_REBASE_USED = true;
	return entry;
}

/**
 * @internal Set once anything can give a handler signal authority: an owner
 * frame or environment, the signal document, or module signal bindings. A
 * compiled template skips an unchanged handler's record only while it is unset
 * (bagRecord rereads the exact state). A top-level `let` here so signal-free
 * bundles constant-fold every event-handler owner check away.
 */
export let SIGNAL_OWNER_ACTIVE = false;
export function markSignalOwnerActive(): void {
	SIGNAL_OWNER_ACTIVE = true;
}
