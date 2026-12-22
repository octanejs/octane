/** Development-only store observations. Never ask a handle to evaluate a view or retain an entry. */
import type { DataReply, DataRequest, FeedFrame } from './contracts.js';
import {
	cancellationInspection,
	inspection,
	type DataLinks,
	type InspectionSession,
} from './inspection.js';
import type { DataStore, Entry, Operation } from './store.js';

type Target = { key: string; name: string; input: unknown; references: number };
type Activity =
	| 'read'
	| 'prefetch'
	| 'refresh'
	| 'join'
	| 'load'
	| 'cancel'
	| 'evict'
	| 'expire'
	| 'subscribe'
	| 'unsubscribe'
	| 'publish'
	| 'forget';
type Origin = 'load' | 'publish' | 'restore' | 'seed' | 'feed' | 'write' | 'peer';
type Restore = 'started' | 'unavailable' | 'adopted' | 'failed' | 'superseded';
type Outcome = 'success' | 'refused' | 'failed' | 'cancelled' | 'uncertain' | 'unsent';
export type FeedStatus =
	| 'subscribe'
	| 'unsubscribe'
	| 'connect'
	| 'reconnect'
	| 'offline'
	| 'live'
	| 'frame'
	| 'gap'
	| 'failed';

export type StoreEvent = DataLinks &
	(
		| (Target & { type: Activity })
		| {
				type: 'commit';
				entries: readonly (Target &
					DataLinks & { snapshotId: string; revision?: string | undefined })[];
		  }
		| (Target & { type: 'restore'; status: Restore; error?: unknown })
		| (Target & { type: 'preview'; value: unknown })
		| (Target & { type: 'apply'; source: Origin; revision: string; value: unknown })
		| (Target & {
				type: 'invalidated';
				cause: 'feed' | 'refresh' | 'invalidate' | 'write' | 'reload';
		  })
		| (Target & {
				type: 'feed';
				status: FeedStatus;
				cursor: string | null;
				frame?: FeedFrame | undefined;
				error?: unknown;
		  })
		| { type: 'invalidate'; tags: readonly string[] }
		| { type: 'write'; name: string; input: unknown }
		| { type: 'settle'; name: string; confirmed: boolean; value: unknown }
		| {
				type: 'dispatch';
				kind: DataRequest['kind'];
				name: string;
				input: unknown;
				forwarded: boolean;
		  }
		| {
				type: 'outcome';
				kind: DataRequest['kind'];
				name: string;
				status: Outcome;
				reply?: DataReply | undefined;
				error?: unknown;
		  }
		| { type: 'validation'; kind: 'read' | 'write' | 'publish'; name: string; error: unknown }
		| { type: 'fence'; fenced: boolean }
		| { type: 'retire' | 'dispose'; cause?: 'owner-lost' | undefined }
	);

export function target(entry: Entry): Target {
	return {
		key: entry.key,
		name: entry.read.name,
		input: entry.input,
		references: entry.subscribers.size,
	};
}

/** Reconnect an in-flight load when a tool attaches or resamples mid-request. */
export function snapshotTarget(s: InspectionSession, entry: Entry): Target {
	const signal = entry.abort?.signal;
	if (signal && !s.links(signal).attemptId)
		s.link(signal, { key: entry.key, attemptId: s.id(signal) });
	return target(entry);
}

// Observe the detached attempt at its actual abort point. Reentrant observers
// can refresh the entry without losing the new attempt to the old cleanup.
export function cancel(store: DataStore, entry: Entry, signal: AbortSignal): void {
	const s = cancellationInspection(store);
	s?.emit({ ...s.links(signal), ...target(entry), type: 'cancel' });
}

export function activity(store: DataStore, type: Exclude<Activity, 'cancel'>, entry: Entry): void {
	const s = inspection(store);
	if (!s) return;
	const signal = type === 'load' || type === 'join' ? entry.abort?.signal : undefined;
	if (type === 'load' && signal) s.link(signal, { key: entry.key, attemptId: s.id(signal) });
	s.emit({ ...s.links(signal), ...target(entry), type });
}

/** Snapshots are consistent across the entire batch before any reader runs. */
export function committed(store: DataStore, entries: Entry[]): void {
	const s = inspection(store);
	if (!s) return;
	s.emit({
		type: 'commit',
		entries: entries.map((entry) => ({
			...s.links(entry.snapshot!.preview ? entry.preview : undefined),
			...target(entry),
			snapshotId: s.id(entry.snapshot!),
			revision: entry.hasBase ? (s.revision(entry) ?? s.revise(entry)) : undefined,
		})),
	});
}

export function restore(store: DataStore, entry: Entry, status: Restore, error?: unknown): void {
	inspection(store)?.emit({ ...target(entry), type: 'restore', status, error });
}

export function apply(store: DataStore, entry: Entry, source: Origin, from?: object): void {
	const s = inspection(store);
	if (!s) return;
	const links = s.links(from);
	s.emit({
		...links,
		...target(entry),
		type: 'apply',
		source,
		value: entry.base,
		revision: s.revise(entry, links),
	});
}

export function preview(
	store: DataStore,
	signal: AbortSignal,
): { sourceId: string; links: DataLinks } | undefined {
	const s = inspection(store);
	if (!s) return;
	const links = s.previews.get(signal);
	s.previews.delete(signal);
	return { sourceId: s.sourceId, links: links ?? s.links(signal) };
}

export function invalidated(
	store: DataStore,
	entry: Entry,
	refresh: boolean,
	trigger?: object,
): void {
	const s = inspection(store);
	if (!s) return;
	const links = s.links(trigger);
	const cause = refresh
		? 'refresh'
		: links.feedId
			? 'feed'
			: links.writeId
				? 'write'
				: Array.isArray(trigger)
					? 'invalidate'
					: 'reload';
	s.emit({ ...links, ...target(entry), type: 'invalidated', cause });
}

export function dispatch(
	store: DataStore,
	request: DataRequest,
	signal: AbortSignal,
	forwarded: boolean,
): void {
	const s = inspection(store);
	if (!s) return;
	const { kind, name, input, operationId } = request;
	// Position and receipt lookups share the retirement signal; only a load has a signal of its own.
	if (kind === 'write') s.link(signal, { attemptId: operationId, writeId: operationId });
	else if (signal === store.retirementSignal) {
		s.link(signal, {});
		s.emit({
			type: 'dispatch',
			kind,
			name,
			input,
			forwarded,
			writeId: (input as { operationId: string }).operationId,
		});
		return;
	} else {
		s.readAttempt(signal);
	}
	s.emit({ ...s.links(signal), type: 'dispatch', kind, name, input, forwarded });
}

// A load's rejection continuation also handles validation errors. Do not count a
// received reply and the validator rejecting it as two transport outcomes.
export function readOutcome(
	store: DataStore,
	name: string,
	signal: AbortSignal,
	reply?: DataReply,
	error?: unknown,
	ok?: boolean,
): void {
	const s = inspection(store);
	if (!s) return;
	s.readAttempt(signal);
	if (!reply && ok !== undefined) {
		if (ok) s.emit({ ...s.links(signal), type: 'validation', kind: 'read', name, error });
		return;
	}
	const status = signal.aborted ? 'cancelled' : !reply ? 'failed' : ok ? 'success' : 'refused';
	s.emit({ ...s.links(signal), type: 'outcome', kind: 'read', name, status, reply, error });
}

export function writeOutcome(
	store: DataStore,
	operation: Operation,
	status: Outcome,
	reply?: DataReply,
	error?: unknown,
	attempt?: AbortSignal,
): void {
	const s = inspection(store);
	if (!s) return;
	s.link(operation, {
		attemptId: operation.id,
		...s.links(attempt),
		writeId: operation.id,
	});
	s.emit({
		...s.links(operation),
		type: 'outcome',
		kind: 'write',
		name: operation.write.name,
		status,
		reply,
		error,
	});
}

export function settle(
	store: DataStore,
	operation: Operation,
	confirmed: boolean,
	value?: unknown,
): void {
	const s = inspection(store);
	s?.emit({
		...s.links(operation),
		type: 'settle',
		name: operation.write.name,
		writeId: operation.id,
		confirmed,
		value,
	});
}
