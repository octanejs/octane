/**
 * Octane bindings for the data store, with the same names and behavior as
 * `octane/data/react`: moving a component between the two renderers changes
 * only the import. Both renderers given one store share its values, pending
 * edits and rollbacks, including across a `ReactCompat` or `OctaneCompat`
 * boundary.
 *
 * The client and server runtimes each build the binding from their own hooks
 * and context (`octane/data/octane` and `octane/data/octane/server`); the
 * server compiler retargets the client entry to the server one. Both read
 * snapshots through `useSyncExternalStore`, as React does. Reading the store
 * as native signal reads was measured slower on every step that could be
 * measured, and it put read collection around every component's render
 * (benchmarks in the pull request that switched back).
 *
 * The compiler appends each call site's hook slot as the last argument. The
 * hooks forward it to the one slot-keyed hook each of them calls.
 */
import type * as Client from '../index.js';
import type { OctaneNode } from '../index.js';
import type { Write } from './contracts.js';
import type { FeedHandle, FeedSnapshot } from './feeds.js';
import { formViews, type FormView } from './form.js';
import type { PagesHandle, PagesSnapshot } from './pages.js';
import {
	isSnapshotRead,
	loading,
	pausedSubscription,
	type DataStore,
	type ReadHandle,
	type ReadSnapshot,
	type ReadSnapshotOptions,
	type ReadSubscriptionOptions,
} from './store.js';

type Runtime = Pick<
	typeof Client,
	'createContext' | 'createElement' | 'use' | 'useSyncExternalStore'
>;

// A named type preserves the overload documentation in both entries' emitted declarations.
export interface UseRead {
	/**
	 * Read the live value. Pending reads suspend under `@pending` or `<Suspense>`.
	 * A failed load without a usable value throws to `@catch` or an error boundary.
	 */
	<T>(handle: ReadHandle<T>): T;
	/** @deprecated Use useReadSnapshot(handle) and keep any fetch option. */
	<T>(handle: ReadHandle<T>, options: ReadSnapshotOptions): ReadSnapshot<T>;
}

export interface OctaneDataBinding {
	DataProvider(props: { store: DataStore; children?: OctaneNode }): OctaneNode;
	useDataStore(): DataStore;
	useRead: UseRead;
	/**
	 * Observe the live snapshot, including pending and error states. With
	 * `fetch: false`, restore and follow cached data without requesting a load.
	 */
	useReadSnapshot<T>(handle: ReadHandle<T>, options?: ReadSubscriptionOptions): ReadSnapshot<T>;
	/**
	 * Show a list a page at a time, from a handle: `pages(store, view, params)`,
	 * or `pages(store, read, input, cursor)` for a read that returns a cursor.
	 * `more` says whether another page follows, and `loadMore` shows it. It
	 * does not suspend.
	 */
	usePages<T>(handle: PagesHandle<T>): PagesSnapshot<T>;
	/**
	 * Listen to a feed, from a handle, `listen(store, feed, params)`, while the
	 * component is mounted, so its events keep the store's reads current.
	 * Components listening to equal arguments share one connection. Returns the
	 * connection's status.
	 */
	useFeed(handle: FeedHandle): FeedSnapshot;
	/**
	 * A native form for a write that declares `form` fields. `key` separates
	 * instances, such as one per row, so each keeps its own state.
	 */
	useForm<I, O>(write: Write<I, O>, key?: string): FormView<I, O, OctaneNode>;
}

/** A read whose input is omitted receives the slot in the input position. */
function split<T>(
	input: T | symbol | undefined,
	slot: symbol | undefined,
): [T | undefined, symbol | undefined] {
	return typeof input === 'symbol' ? [undefined, input] : [input, slot];
}

export function createOctaneDataBinding(runtime: Runtime): OctaneDataBinding {
	const { createContext, createElement, use, useSyncExternalStore } = runtime;
	const StoreContext = createContext<DataStore | null>(null);

	function useDataStore(): DataStore {
		const store = use(StoreContext);
		if (!store) throw new Error('octane/data: no <DataProvider> above this component');
		return store;
	}

	// Equal arguments resolve to one handle, so a handle's methods are stable across renders.
	function useRead(handle: ReadHandle<any>, options?: ReadSnapshotOptions | symbol, slot?: symbol) {
		const snapshot = useReadSnapshot(handle, options, slot);
		if (options && typeof options !== 'symbol' && isSnapshotRead(options)) return snapshot;
		if (snapshot.status === 'error') throw snapshot.error;
		if (snapshot.status === 'pending') use(loading(useDataStore(), handle));
		return snapshot.value;
	}

	function useReadSnapshot<T>(
		handle: ReadHandle<T>,
		options?: ReadSubscriptionOptions | symbol,
		slot?: symbol,
	) {
		const [given, hookSlot] = split(options, slot);
		const subscribe = given?.fetch === false ? pausedSubscription(handle) : handle.subscribe;
		return useSyncExternalStore(subscribe, handle.getSnapshot, handle.getSnapshot, hookSlot);
	}

	function usePages(handle: PagesHandle<any>, slot?: symbol) {
		return useSyncExternalStore(handle.subscribe, handle.getSnapshot, handle.getSnapshot, slot);
	}

	function useFeed(handle: FeedHandle, slot?: symbol) {
		return useSyncExternalStore(handle.subscribe, handle.getSnapshot, handle.getSnapshot, slot);
	}

	const formView = formViews(createElement as (type: string, props: object) => OctaneNode);

	function useForm(write: Write<any, any>, key?: unknown, slot?: symbol) {
		const [formKey, hookSlot] = split(key, slot);
		const handle = useDataStore().form(write, formKey as string | undefined);
		const state = useSyncExternalStore(
			handle.subscribe,
			handle.getSnapshot,
			handle.getSnapshot,
			hookSlot,
		);
		return formView(handle, state);
	}

	return {
		DataProvider: (props) => createElement(StoreContext, { value: props.store }, props.children),
		useDataStore,
		useRead,
		useReadSnapshot,
		usePages,
		useFeed,
		useForm,
	} as OctaneDataBinding;
}
