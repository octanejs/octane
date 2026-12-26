export type DataEvent =
	| 'seed_absent'
	| 'seed_accepted'
	| 'seed_rejected'
	| 'restore_started'
	| 'restore_adopted'
	| 'restore_unavailable'
	| 'restore_failed'
	| 'restore_superseded'
	| 'load_started'
	| 'read_dispatched'
	| 'worker_shared'
	| 'worker_dedicated'
	| 'worker_unavailable'
	| 'owner_local_requested';

export type DataStorageEvent =
	| 'storage_index_failed'
	| 'storage_get_found'
	| 'storage_get_empty'
	| 'storage_get_failed'
	| 'storage_commit_succeeded'
	| 'storage_commit_failed';

/** @internal Select one store, owner, replica or storage adapter at construction. */
export const onDataEvent = /* @__PURE__ */ Symbol();

export function notify<Event extends string>(observer: (event: Event) => void, event: Event): void {
	try {
		observer(event);
	} catch {
		// Diagnostics must not interrupt another observer or the underlying operation.
	}
}

export function reportRead(observer?: (event: 'read_dispatched') => void): void {
	if (reportData) reportData('read_dispatched');
	if (observer) notify(observer, 'read_dispatched');
}

type Observer = (event: DataEvent) => void;

let observers: Observer[] = [];
export let reportData: Observer | undefined;

/** Observe future decisions in this module instance. Keep callbacks synchronous and passive. */
export function observeData(callback: Observer): () => void {
	// Snapshot on subscription changes, not on each read. Each registration owns its removal.
	const observer: Observer = (event) => callback(event);
	observers = [...observers, observer];
	reportData = dispatch;
	return () => {
		observers = observers.filter((item) => item !== observer);
		if (!observers.length) reportData = undefined;
	};
}

function dispatch(event: DataEvent): void {
	for (const observer of observers) notify(observer, event);
}
