// Signal-capability presence flags. This module imports nothing, so a bundler
// emits its `let` bindings above every top-level call, and it stays inside
// `signals/` so split-runtime builds do not share `capability-flags.ts` across
// chunks. Read each flag only as a condition (`if (F)` or `F ? a : b`) so
// oxc's minifier constant-folds every unused signal capability completely.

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
