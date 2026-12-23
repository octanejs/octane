import {
	createDataStore,
	createReplica,
	type DataReplica,
	type DataRetiredError,
	type DataStore,
	type OwnerPort,
	type Transport,
} from 'octane/data';

declare const next: Promise<OwnerPort>;
declare const transport: Transport;
const replica = createReplica(next, {
	contracts: [],
	account: 'ada',
	onOwnerLost: () => replica.reconnect(next),
});
const connection: DataReplica = replica;
const reader: DataStore = connection;
// @ts-expect-error A replacement must be a promised port, not a local fallback.
replica.reconnect(Promise.resolve(null));
// @ts-expect-error Only a replica can change its connection.
createDataStore({ transport }).reconnect(next);

declare const store: DataStore;
const signal: AbortSignal = store.retirementSignal;
const { reason } = store.retirementSignal;
const retirement: DataRetiredError | undefined = reason;
if (reason?.cause === 'owner-lost') {
	const loss: 'owner-lost' = reason.cause;
}
// @ts-expect-error A misspelled cause must not silently disable recovery.
if (reason?.cause === 'owner-lostt') throw reason;
