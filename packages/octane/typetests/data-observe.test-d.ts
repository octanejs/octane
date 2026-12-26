import {
	createDataOwner,
	createDataStore,
	createReplica,
	indexedDBStorage,
	serveDataOwner,
	type DataStoreOptions,
	type Transport,
} from 'octane/data';
import { onDataEvent, type DataStorageEvent } from 'octane/internal/data-observe';

declare const shared: Omit<DataStoreOptions, 'transport' | 'listen'>;
createReplica(null, { ...shared, contracts: [] });

declare const transport: Transport;
declare const read: (event: 'read_dispatched') => void;
declare const fallback: (event: 'owner_local_requested') => void;
declare const storage: (event: DataStorageEvent) => void;

createDataStore({ transport, [onDataEvent]: read });
createDataOwner({ transport, [onDataEvent]: read });
serveDataOwner({ transport, [onDataEvent]: read });
createReplica(null, {
	contracts: [],
	[onDataEvent]: (event) => {
		if (event === 'replica_live') return;
		fallback(event);
	},
});
indexedDBStorage({ [onDataEvent]: storage });

// @ts-expect-error A fallback-only callback would count remote replies as local requests.
createReplica(null, { contracts: [], [onDataEvent]: fallback });
// @ts-expect-error Replicas forward reads. Only the owner observes dispatch.
createReplica(null, { contracts: [], [onDataEvent]: read });
// @ts-expect-error A storage callback must handle all six outcomes.
indexedDBStorage({ [onDataEvent]: (event: 'storage_get_found') => {} });
