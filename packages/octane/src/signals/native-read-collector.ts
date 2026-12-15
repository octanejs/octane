import {
	beginNativeWriteGuard,
	endNativeWriteGuard,
	getNativeReadObserver,
	isNativeWriteGuarded,
	setNativeReadObserver,
	type NativeReadObserver,
	type NativeReadSource,
} from './read-protocol.js';

/** Compiler-owned evidence for one automatically cached computation. */
export interface NativeReadWitness {
	readonly reads: ReadonlyMap<NativeReadSource, number>;
	readonly mixed: boolean;
}

export interface ScopeFrame {
	owner: object | null;
	observer: NativeReadObserver | null;
	guard: boolean;
	witnessBase: number;
	detached: boolean;
}

interface WitnessFrame {
	reads: Map<NativeReadSource, number> | null;
	mixed: boolean;
	contextToken: number;
}

/**
 * Witness stack state shared by an attached controller and its collector. The
 * collector keeps the per-scope bookkeeping inline as plain field writes; only
 * reads under an open witness call into the controller's Map-heavy onRead.
 * Keep this a data-only literal: an accessor puts the record in dictionary mode
 * and turns every scope and read into a slow property lookup.
 */
export interface WitnessHook {
	depth: number;
	base: number;
	detached: boolean;
	onRead(source: NativeReadSource, version: number): void;
}

export interface WitnessCollectorHost {
	readonly owner: () => object | null;
	readonly observe: NativeReadObserver;
	enter(
		next: object | null,
		guarded: boolean,
		allowWrites?: boolean,
		keepDetached?: boolean,
	): number;
	leave(token: number, guarded: boolean): void;
	attach(hook: WitnessHook): void;
}

export interface NativeReadWitnessController {
	beginWitness(detached?: boolean): number;
	finishWitness(token: number, completed: boolean): NativeReadWitness | null;
	replay(witness: NativeReadWitness | null | undefined): void;
}

// Flipped only by attachNativeReadWitnesses so bundles without witness callers
// fold every witness check inside the collector away.
let WITNESSES_ATTACHED = false;

/**
 * Synchronous compiler scopes and memo witnesses are shared by both renderers.
 * A scope is an existing renderer owner, never a new reactive ownership tree.
 * Reusable stack cells keep empty compiled bodies allocation-free after their
 * first nesting depth; read maps exist only for actual native reads.
 */
export function createNativeReadCollector(
	onRead: (owner: object, source: NativeReadSource, version: number) => void,
) {
	let owner: object | null = null;
	let scopeDepth = 0;
	let witness: WitnessHook | null = null;
	const scopes: ScopeFrame[] = [];

	const observe: NativeReadObserver = (source, version) => {
		if (owner !== null) onRead(owner, source, version);
		if (WITNESSES_ATTACHED && witness !== null && witness.depth > witness.base)
			witness.onRead(source, version);
	};

	function enter(
		next: object | null,
		guarded: boolean,
		allowWrites = false,
		keepDetached = false,
	): number {
		const token = scopeDepth++;
		const frame = (scopes[token] ??= {
			owner: null,
			observer: null,
			guard: false,
			witnessBase: 0,
			detached: false,
		});
		frame.owner = owner;
		let detached = false;
		if (WITNESSES_ATTACHED && witness !== null) {
			frame.detached = witness.detached;
			if (!keepDetached) witness.detached = false;
			frame.witnessBase = witness.base;
			detached = witness.detached;
			if (detached) next = null;
			else if (next !== owner) witness.base = witness.depth;
		}
		frame.observer = setNativeReadObserver(next !== null || detached ? observe : null);
		frame.guard = guarded ? beginNativeWriteGuard() : isNativeWriteGuarded();
		if (allowWrites) endNativeWriteGuard(false);
		owner = next;
		return token;
	}

	function leave(token: number, guarded: boolean): void {
		if (token < 0) return;
		const frame = scopes[token];
		owner = frame.owner;
		if (WITNESSES_ATTACHED && witness !== null) {
			witness.base = frame.witnessBase;
			witness.detached = frame.detached;
		}
		setNativeReadObserver(frame.observer);
		if (guarded) endNativeWriteGuard(frame.guard);
		frame.owner = null;
		frame.observer = null;
		scopeDepth = token;
	}

	return {
		isDetached(): boolean {
			return WITNESSES_ATTACHED && witness !== null ? witness.detached : false;
		},
		beginScope(next: object): number {
			// Invocation collection already owns the compiled body in this case.
			// Graph computations can temporarily replace the observer without
			// changing the owner, so identity alone cannot skip restoration.
			if (
				next === owner &&
				!(WITNESSES_ATTACHED && witness !== null && witness.detached) &&
				getNativeReadObserver() === observe &&
				isNativeWriteGuarded()
			)
				return -1;
			// A warmed computation may call a compiler-instrumented JSX helper.
			// Its nested scopes still belong to the detached witness, never to the
			// component that happened to request the warm plan.
			return enter(next, true, false, true);
		},
		endScope(token: number): void {
			leave(token, true);
		},
		/** Own parameters, the component body, and returned-output normalization. */
		beginRender(next: object | null = null): number {
			const token = enter(next, true);
			if (WITNESSES_ATTACHED && witness !== null) witness.base = witness.depth;
			return token;
		},
		endRender(token: number): void {
			leave(token, true);
		},
		/** A child Block cannot accidentally add its reads to its parent. */
		suspend(allowWrites = false): number {
			const token = enter(null, false, allowWrites);
			if (WITNESSES_ATTACHED && witness !== null) witness.base = witness.depth;
			return token;
		},
		resume(token: number, allowWrites = false): void {
			leave(token, allowWrites);
		},
		_witnessHost: {
			owner: () => owner,
			observe,
			enter,
			leave,
			attach(hook: WitnessHook) {
				witness = hook;
			},
		} satisfies WitnessCollectorHost,
	};
}

export type NativeReadCollector = ReturnType<typeof createNativeReadCollector>;

/**
 * Attach memo/warm-plan witness tracking to a collector on demand. Bundles
 * without witness callers drop this function and every collector witness check.
 */
export function attachNativeReadWitnesses(
	collector: NativeReadCollector,
): NativeReadWitnessController {
	WITNESSES_ATTACHED = true;
	const host = collector._witnessHost;
	const witnesses: WitnessFrame[] = [];
	const state: WitnessHook = {
		depth: 0,
		base: 0,
		detached: false,
		onRead(source, version) {
			for (let i = state.base; i < state.depth; i++) {
				const frame = witnesses[i];
				const reads = (frame.reads ??= new Map());
				const previous = reads.get(source);
				if (previous === undefined) reads.set(source, version);
				else if (previous !== version) frame.mixed = true;
			}
		},
	};
	host.attach(state);

	return {
		beginWitness(detached = false): number {
			if (host.owner() === null && !detached && !state.detached) return -1;
			let contextToken = -1;
			if (detached) {
				contextToken = host.enter(null, true);
				state.detached = true;
				state.base = state.depth;
				setNativeReadObserver(host.observe);
			}
			const token = state.depth++;
			const frame = (witnesses[token] ??= { reads: null, mixed: false, contextToken: -1 });
			frame.reads = null;
			frame.mixed = false;
			frame.contextToken = contextToken;
			return token;
		},
		finishWitness(token: number, completed: boolean): NativeReadWitness | null {
			if (token < 0) return null;
			const frame = witnesses[token];
			const reads = frame.reads;
			frame.reads = null;
			state.depth = token;
			if (frame.contextToken >= 0) host.leave(frame.contextToken, true);
			frame.contextToken = -1;
			return completed && reads !== null ? { reads, mixed: frame.mixed } : null;
		},
		replay(witness: NativeReadWitness | null | undefined): void {
			if (witness === null || witness === undefined) return;
			for (const [source, version] of witness.reads) host.observe(source, version);
		},
	};
}

export function validateNativeReadWitness(witness: NativeReadWitness | null | undefined): boolean {
	if (witness === null || witness === undefined) return true;
	if (witness.mixed) return false;
	for (const [source, version] of witness.reads) {
		if (source.getVersion() !== version) return false;
	}
	return true;
}
