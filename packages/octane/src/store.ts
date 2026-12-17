import { markStoreHydrationUsed } from './capability-flags.js';
import type { createLocalScope } from './signals/engine.js';
import { assertWritable, type GraphOwner } from './signals/graph.js';
import { runNativeBatch } from './signals/read-protocol.js';
import type { SignalHandle, WritableSignal } from './signals/types.js';

declare const STORE_VALUE: unique symbol;

interface StoreData<T> {
	readonly initial: T;
	readonly value$: SignalHandle<T>;
	read(): T;
}

export const STORE_SCOPE = 'octane/createStore';
const stores = /* @__PURE__ */ new WeakMap<object, StoreData<unknown>>();

export function getStoreData<T>(value: unknown): StoreData<T> | undefined {
	return stores.get(value as object) as StoreData<T> | undefined;
}

/** A shared value read with use(store). Use Store<T, never> for a read-only consumer. */
export interface Store<T, Write extends T = T> {
	readonly [STORE_VALUE]: T;
	readonly set: (value: Write) => void;
}

// Universal has its own Action lifetime, not the DOM's pending-signal host.
// Keep the scope here so the store need not know which renderer created it.
type Cell = Pick<WritableSignal<unknown>, 'set'>;
type HeldCell = Cell | { ref: WeakRef<Cell>; observers: GraphOwner['observers'] };
export interface StoreAction {
	storeWrites?: HeldCell[] | undefined;
}
let action: StoreAction | null = null;
let pending: WeakMap<Cell, unknown> | null = null;

export function runStoreAction<T>(batch: StoreAction, fn: () => T): T {
	pending ??= new WeakMap();
	const previous = action;
	action = batch;
	try {
		return fn();
	} finally {
		action = previous;
	}
}

function holdStoreWrite(cell: Cell, value: unknown, owner: Pick<GraphOwner, 'observers'>): boolean {
	// A later write, including after await, replaces the held value.
	if (pending === null) return false;
	const held = pending.has(cell);
	if (!held && action === null) return false;
	assertWritable();
	if (!held) {
		// As with DOM store holds, retain live subscriptions, but not an
		// otherwise unreachable store or its value while the Action waits.
		(action!.storeWrites ??= []).push(
			typeof WeakRef === 'function' ? { ref: new WeakRef(cell), observers: owner.observers } : cell,
		);
	}
	pending.set(cell, value);
	return true;
}

export function publishStoreWrites(writes: HeldCell[]): void {
	runNativeBatch(() => {
		for (const hold of writes) {
			const cell = 'ref' in hold ? hold.ref.deref() : hold;
			if (!cell) continue;
			const value = pending!.get(cell);
			pending!.delete(cell);
			cell.set(value);
		}
	});
}

// A component can create the first store in an initializer. Universal must
// open its read scope before that render, not just after the first createStore().
export let storeFactoryLoaded = false;

/** Each renderer supplies its own transition entry without pulling DOM code into SSR. */
export function storeFactory(
	scope: typeof createLocalScope,
	transition: (run: () => void) => void,
	enable?: () => void,
) {
	storeFactoryLoaded = true;
	return function createStore<T>(initial: T): Store<T> {
		markStoreHydrationUsed();
		enable?.();
		// A key enables staging, while a private scope keeps stores out of serialized seeds.
		const owner = scope(STORE_SCOPE);
		const value$ = owner.signal$('value', initial);
		const store = {
			set(next: T) {
				// Signals treat functions as updaters; stores keep them as values.
				const value = typeof next === 'function' ? () => next : next;
				// Even flushSync writes must replace the pending value in the same slot.
				let failure: { cause: unknown } | undefined;
				const write = () => {
					try {
						if (holdStoreWrite(value$, value, owner)) return;
						value$.set(value);
					} catch (cause) {
						// Transitions report errors to the host. Write errors belong to the caller.
						failure = { cause };
					}
				};
				if (action) write();
				else transition(write);
				if (failure) throw failure.cause;
			},
		};
		stores.set(store, { initial, value$, read: () => value$.get() });
		return store as Store<T>;
	};
}
