import type { DataRetiredError, DataStore } from 'octane/data';

declare const store: DataStore;
const signal: AbortSignal = store.retirementSignal;
const { reason } = store.retirementSignal;
const retirement: DataRetiredError | undefined = reason;
if (reason?.cause === 'owner-lost') {
	const loss: 'owner-lost' = reason.cause;
}
// @ts-expect-error A misspelled cause must not silently disable recovery.
if (reason?.cause === 'owner-lostt') throw reason;
