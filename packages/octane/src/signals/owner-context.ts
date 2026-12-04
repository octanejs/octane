import { formatClientError } from '../error-codes.client.generated.js';
import type { SignalOwner, SignalOwnerEnvironment } from './types.js';

let installedEnvironment: SignalOwnerEnvironment | null = null;
let synchronousOwner: SignalOwner | null = null;
/**
 * @internal Stands in the synchronous frame for an owner the renderer creates on
 * first use (enterDeferredSignalOwner). No owner query ever returns it.
 */
export const DEFERRED_SIGNAL_OWNER: SignalOwner = /* @__PURE__ */ Object.freeze({ scopeKey: '' });
let resolveDeferredOwner: (() => SignalOwner) | null = null;
let defaultOwner: (() => SignalOwner | null) | null = null;
let retireOwner: ((owner: SignalOwner) => void) | null = null;
let supersedeOwner: ((owner: SignalOwner) => boolean) | null = null;

/** @internal Live capability guards; reading them never installs a default owner. */
export {
	installedEnvironment as activeSignalOwnerEnvironment,
	synchronousOwner as activeSynchronousSignalOwner,
};

/**
 * @internal Set once anything can give a handler signal authority: an owner
 * frame or environment, the signal document, or module signal bindings. A
 * compiled template skips an unchanged handler's record only while it is unset
 * (bagRecord rereads the exact state). An object, so compiled code that
 * destructures its imports still reads it live.
 */
export const signalOwnerUse = { active: false };

/**
 * @internal Set by the public owner APIs: a frame, a carrier, or SSR's
 * synchronous entry. Signal bindings and the signal document have their own
 * flags. Renderer code tests it to reach owner authority, and a bundle that
 * never calls those APIs never writes it, so that code folds away.
 */
export let explicitSignalOwners = false;

/** Install a concurrency-safe owner carrier without importing the signal engine. */
export function installSignalOwnerEnvironment(environment: SignalOwnerEnvironment): () => void {
	if (
		!environment ||
		typeof environment.current !== 'function' ||
		typeof environment.run !== 'function' ||
		typeof environment.capture !== 'function'
	) {
		throw new TypeError(formatClientError(189));
	}
	const previous = installedEnvironment;
	installedEnvironment = environment;
	explicitSignalOwners = true;
	signalOwnerUse.active = true;
	return () => {
		if (installedEnvironment === environment) installedEnvironment = previous;
	};
}

function synchronousSignalOwner(): SignalOwner | null {
	// The resolver's truthiness comes first: a bundle that never defers a frame
	// never sets it, so its build drops the comparison and the stand-in.
	if (resolveDeferredOwner && synchronousOwner === DEFERRED_SIGNAL_OWNER)
		synchronousOwner = resolveDeferredOwner();
	return synchronousOwner;
}

export function currentSignalOwner(): SignalOwner | null {
	// A server carrier returning no request must not acquire browser authority.
	if (installedEnvironment) return installedEnvironment.current() ?? synchronousSignalOwner();
	return synchronousSignalOwner() ?? (defaultOwner ? defaultOwner() : null) ?? null;
}

/** @internal Distinguish an active owner frame from the lazy document fallback. */
export function currentExplicitSignalOwner(): SignalOwner | null {
	return (installedEnvironment ? installedEnvironment.current() : null) ?? synchronousSignalOwner();
}

/** @internal Client renderer installs its lazy document owner, never a last-root owner. */
export function installDefaultSignalOwner(current: () => SignalOwner | null): () => void {
	if (typeof current !== 'function') throw new TypeError(formatClientError(190));
	const previous = defaultOwner;
	defaultOwner = current;
	return () => {
		if (defaultOwner === current) defaultOwner = previous;
	};
}

/** Enter an owner for a synchronous declaration, read, write, or callback. */
export function runWithSignalOwner<T>(owner: SignalOwner, callback: () => T): T {
	if (typeof callback !== 'function') throw new TypeError(formatClientError(191));
	explicitSignalOwners = true;
	return runInSignalOwner(owner, callback);
}

/**
 * @internal runWithSignalOwner for an owner the renderer recorded, which only
 * code that already tested the owner flags can hold. It leaves
 * explicitSignalOwners unwritten, so those tests can still fold.
 */
export function runInSignalOwner<T>(owner: SignalOwner, callback: () => T): T {
	if (installedEnvironment) return installedEnvironment.run(owner, callback);
	const previous = synchronousOwner;
	synchronousOwner = owner;
	signalOwnerUse.active = true;
	try {
		return callback();
	} finally {
		synchronousOwner = previous;
	}
}

/** @internal Synchronous SSR entry without retaining a callback frame per component. */
export function enterSynchronousSignalOwner(owner: SignalOwner): SignalOwner | null | undefined {
	// A host carrier owns its execution boundary and cannot be replaced by the
	// synchronous fallback. The caller must retain runWithSignalOwner in this case.
	if (installedEnvironment) return undefined;
	const previous = synchronousOwner;
	synchronousOwner = owner;
	explicitSignalOwners = true;
	signalOwnerUse.active = true;
	return previous;
}

/**
 * @internal Like enterSynchronousSignalOwner, for an owner `resolve` creates
 * when something first asks for it. A render that declares, resolves or binds
 * no signal then never creates one.
 */
export function enterDeferredSignalOwner(
	resolve: () => SignalOwner,
): SignalOwner | null | undefined {
	if (installedEnvironment) return undefined;
	const previous = synchronousOwner;
	synchronousOwner = DEFERRED_SIGNAL_OWNER;
	resolveDeferredOwner = resolve;
	return previous;
}

/** @internal Pair with a successful synchronous entry in a finally block. */
export function restoreSynchronousSignalOwner(previous: SignalOwner | null): void {
	synchronousOwner = previous;
}

export function captureSignalOwner(owner: SignalOwner): <T>(callback: () => T) => T {
	return installedEnvironment
		? installedEnvironment.capture(owner)
		: (callback) => runWithSignalOwner(owner, callback);
}

/** Retire renderer-created identity state without linking the renderer to the engine. */
export function retireSignalOwnerIdentity(owner: SignalOwner): void {
	if (retireOwner) retireOwner(owner);
}

/**
 * @internal Hand a suspended attempt's renderer owner to a restart with new
 * inputs, or return false when its cells cannot follow them. A query$
 * re-selects from the values its description captures, so its request
 * survives them; a writable signal's initial value and an asynchronous
 * derived$ result do not. Unset until the facade loads.
 */
export { supersedeOwner as supersedeSignalOwner };

export function installSignalOwnerRetirement(
	retire: (owner: SignalOwner) => void,
	supersede?: (owner: SignalOwner) => boolean,
): () => void {
	const previous = retireOwner;
	const previousSupersede = supersedeOwner;
	retireOwner = retire;
	supersedeOwner = supersede ?? null;
	return () => {
		if (retireOwner !== retire) return;
		retireOwner = previous;
		supersedeOwner = previousSupersede;
	};
}
