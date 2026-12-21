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
	for (const observer of observers) {
		try {
			observer(event);
		} catch {
			// Diagnostics must not interrupt another observer or the underlying operation.
		}
	}
}
