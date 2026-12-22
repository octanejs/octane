import type { OpaqueRef } from './jsx-runtime.js';

// Keep the registry independent of the DOM renderer for server imports.
// Only package-owned bindings can issue tokens. Neither the token nor a
// queued ref contains the callback, and there is no public resolver.
export let opaqueRefs: WeakMap<OpaqueRef, (el: Element | null) => void | (() => void)> | null =
	null;

export function createOpaqueRef(attach: (el: Element) => void | (() => void)): OpaqueRef {
	// Starting from a plain object lets frozen tokens share a hidden class.
	const token: OpaqueRef = Object.freeze(Object.setPrototypeOf({}, null));
	(opaqueRefs ??= new WeakMap()).set(token, (el) => {
		if (el !== null) return attach(el);
	});
	return token;
}
