// Focus and selection preservation flag. This module imports nothing, so a
// bundler places it ahead of every reader and evaluates it before any module
// that sets it, even across circular runtime imports.
//
// Only capabilities that can move or reparent live DOM install it (keyed lists,
// de-opt host reconciliation, portals, Suspense/@try/Hydrate, and
// ViewTransition), via `/* @__PURE__ */ focusEntry(...)` at module load or
// `installFocusPreservation()` before a ViewTransition flush. Activity only
// toggles display/text visibility in place and never moves live DOM.
// A bundle with none of them never sets FOCUS_ENABLED, so production minifiers
// fold the focus-capture and restoration guards in runtime/engine.ts and drop
// the focus/selection helpers in runtime/commit.ts.

/** True when any loaded capability can move, reparent, or hide/reveal live DOM. */
export let FOCUS_ENABLED = false;

/** Called before a flush that can move live DOM (e.g. startViewTransition). */
export function installFocusPreservation(): void {
	FOCUS_ENABLED = true;
}

/**
 * Mark an exported runtime entry that can move, reparent, or hide/reveal live
 * DOM. Call behind `/* @__PURE__ *\/` at module scope: a bundle that keeps the
 * entry sets FOCUS_ENABLED as the module loads (before the first flush or
 * hydration), and a bundle that drops the entry drops the call too.
 */
export function focusEntry<T>(entry: T): T {
	FOCUS_ENABLED = true;
	return entry;
}
