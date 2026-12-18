import { installStoreActions, registerStore, STORE_SCOPE, type Store } from '../store.js';
import { createLocalScope } from './engine.js';
import { assertWritable, type GraphOwner } from './graph.js';
import { runNativeBatch } from './read-protocol.js';
import { markStoreHydrationUsed } from './signal-flags.js';
import { pendingSignals, withCommittedSignals } from './transition-state.js';
import type { WritableSignal } from './types.js';

// Universal has its own Action lifetime, not the DOM's pending-signal host.
// Keep the scope here so the store need not know which renderer created it.
type Cell = Pick<WritableSignal<unknown>, 'set'>;
type HeldCell = Cell | { ref: { deref(): Cell | undefined }; observers: GraphOwner['observers'] };
export interface StoreAction {
	storeWrites?: HeldCell[] | undefined;
}
let action: StoreAction | null = null;
let pending: WeakMap<Cell, unknown> | null = null;

function runStoreAction<T>(batch: StoreAction, fn: () => T): T {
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

function publishStoreWrites(writes: HeldCell[]): void {
	// An unrelated DOM action may still be in flight. Commit these writes
	// without joining it, then let subscribers run at their normal priority.
	runNativeBatch(() =>
		withCommittedSignals(() => {
			for (const hold of writes) {
				const cell = 'ref' in hold ? hold.ref.deref() : hold;
				if (!cell || !pending!.has(cell)) continue;
				const value = pending!.get(cell);
				pending!.delete(cell);
				cell.set(value);
			}
		}),
	);
}

export const actions = { run: runStoreAction, publish: publishStoreWrites };

/** Each renderer supplies its own transition entry without pulling DOM code into SSR. */
export function storeFactory(transition: (run: () => void) => void, enable?: () => void) {
	installStoreActions(actions);
	return function createStore<T>(initial: T): Store<T> {
		markStoreHydrationUsed();
		enable?.();
		// A key enables staging, while a private scope keeps stores out of serialized seeds.
		const owner = createLocalScope(STORE_SCOPE);
		const value$ = owner.signal$('value', initial);
		const store = {
			set(next: T) {
				// Signals treat functions as updaters; stores keep them as values.
				const value = typeof next === 'function' ? () => next : next;
				// Check before starting the store's implicit transition. A later
				// DOM action owns its replacement, even for a Universal store.
				const dom = action === null && pendingSignals?.batch() != null;
				// Even flushSync writes must replace the pending value in the same slot.
				let failure: { cause: unknown } | undefined;
				const write = () => {
					try {
						if (!dom && holdStoreWrite(value$, value, owner)) return;
						value$.set(value);
						if (dom) pending?.delete(value$);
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
		return registerStore(store, { initial, value$, read: () => value$.get() });
	};
}
