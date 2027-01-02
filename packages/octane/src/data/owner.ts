/**
 * One owner of an account's data for several stores, such as one per tab.
 * Each tab keeps a replica: an ordinary store that renders, evaluates views and
 * shows its own edits in the task that made them. The owner makes every
 * request, holds every feed connection, and tells each replica what the
 * others did, so every tab shows the same confirmed values, the same pending
 * edits and the same rollbacks.
 *
 * Owner and replicas talk over message ports: a `MessageChannel` in one
 * realm, a SharedWorker's ports across tabs, or a dedicated Worker's port for
 * one page. Messages are structured-cloned.
 *
 * Invariants:
 * - The owner sends each write once, for the replica that made it. Every other
 *   replica shows it from the moment it is sent, and settles it as that
 *   replica does: confirmed with the same reply, refused, or uncertain until
 *   one of them settles it.
 *   One that was away when a write ended asks, and hears it was applied or
 *   refused, without the reply.
 * - A read's request runs while a replica waits on it. A replica lets go of one
 *   when its store does, as a local store aborts its transport's signal; the
 *   owner aborts its own transport's once the last replica waiting has. Each
 *   preview the transport sends reaches every replica waiting, and one that
 *   joins later starts from the newest.
 * - Equal reads in flight at once are one request, except that no replica
 *   joins one that started before a write the owner has since heard was
 *   applied. A plain read can share a reload after a feed event or write
 *   when the owner can order the request after every relevant change.
 *   A replica already waiting on such a request keeps it. The newest read
 *   started for a key replaces the value of each replica that holds it, unless
 *   it started before a write that replica knows was applied and that affects
 *   the read; an older one finishing later does not, and its value is never
 *   saved over the newer one's. A replica loading the read itself takes the
 *   newer of the two once its own load lands.
 * - A read's value crosses to a tab once. Where the tab's validator returns the
 *   value it was given, the owner saves its own copy of it and the tab sends
 *   none back.
 * - Each write's receipt is looked up once per owner, and every tab that asks
 *   for it settles the write by that answer.
 * - One upstream connection serves every replica listening to a feed with
 *   the same parameters; it closes when the last one stops.
 * - Owners sharing a fence have one account at a time. Its record, the
 *   account and a generation that increases with every sign-in and sign-out,
 *   is committed before any replica hears of it. An owner serves only while its
 *   account is the recorded one; once another is signed in, or this one is
 *   signed out, each of its replicas is retired and nothing it had in flight
 *   reaches one.
 */
import {
	parse,
	type EntitySelection,
	type Feed,
	type FeedFrame,
	type FeedRequest,
	type Listener,
	type Read,
	type Transport,
	type StandardSchema,
	type Write,
	type DataReply,
	type DataRequest,
} from './contracts.js';
import { clearHostTimeout, hostDateNow, postHostTask, setHostTimeout } from '../host-task.js';
import { browserFence, type FenceRecord, type FenceStorage } from './fence.js';
import { frameOrders, reconnectFeeds, replicaFeed } from './feeds.js';
import { forwardFrameArrival, frameArrival, pulledFrames } from './transport.js';
import {
	createStore,
	DataRetiredError,
	entryKey,
	internals,
	invalidatedReads,
	reportPendingError,
	selections,
	frameTime,
	requestTimes,
	refreshes,
	ownerValidated,
	UnsentError,
	validatedReplies,
	type DataStore,
	type DataStoreOptions,
	type Entry,
	type PersistenceFactory,
} from './store.js';
import {
	createPersistence,
	readMark,
	SaveQueue,
	saveTime,
	schemaShape,
	shape,
	type Persistence,
	type PersistOptions,
	type Journaled,
	type Saving,
	type Stored,
} from './persist.js';
import type { DATA_WORKER_NAME, DATA_WORKER_PATH } from './worker-path.js';
import { decode, jsonExact } from './codec.js';
import { notify, onDataEvent, reportData, reportRead } from './observers.js';
import {
	cancellationInspection,
	forwardInspection,
	frameDeliveries,
	arrivingFrame,
	inspection,
	registerInspection,
	registerReplica,
	type DataLinks,
	type InspectionSession,
} from './inspection.js';

declare const process: { env: { NODE_ENV?: string } };

/** The part of a `MessagePort` the owner and its replicas use. */
export interface OwnerPort {
	/** Throws only when it sent nothing, as a `MessagePort` does for a message it cannot clone. */
	postMessage(message: unknown): void;
	addEventListener(type: 'message', listener: (event: { readonly data: unknown }) => void): void;
	start?(): void;
	close?(): void;
}

/** What a replica sends its owner. */
type ToOwner =
	/**
	 * A tab's first message: the account it signs in as, where the owner
	 * fences by account, and its build's contracts, which must match the first
	 * build the owner served.
	 */
	| {
			readonly t: 'hello';
			readonly account: string | undefined;
			readonly identity: string;
			/** The tab reads a message sent as JSON text, which an earlier one does not. */
			readonly text?: true;
	  }
	/** Date a local invalidation without invalidating any other replica. */
	| { readonly t: 'invalidate'; readonly id: number }
	/** Sign the account out, in every tab. */
	| { readonly t: 'retire' }
	/** Drop only this replica; its account and other replicas remain live. */
	| { readonly t: 'disconnect' }
	/** Is the account still signed in? Asked by a tab resuming from being frozen. */
	| {
			readonly t: 'ping';
			readonly progress?: boolean;
			/** The writes this tab shows whose end it has not heard. */
			readonly unsettled?: readonly string[] | undefined;
	  }
	/** A call to the account's persistence, which the owner alone writes; `id` 0 wants no answer. */
	| {
			readonly t: 'persist';
			readonly id: number;
			readonly op: PersistOp;
			readonly args: readonly unknown[];
	  }
	| {
			readonly t: 'request';
			inspection?: { readonly correlationId: string };
			/** A writer can receive its own edit on a replacement port. */
			writer?: string;
			readonly id: number;
			readonly request: DataRequest;
			/** A reload needs a new request unless the owner can order it after the change. */
			readonly fresh: boolean;
			/** Latest matching tag change, or zero when only the reply can identify affected entities. */
			readonly invalidated?: number | undefined;
			/** A strict lower bound on start time, if a reload can join another request. */
			readonly after?: number | undefined;
			/** A refresh replacement must also follow any intervening feed frame. */
			readonly refreshAfter?: number | undefined;
			/** A write's receipt, which every tab asking for it shares. */
			readonly receipt: boolean;
			/** This tab saves the read's value, so the owner keeps its reply to save for it. */
			readonly keep?: boolean;
	  }
	/** This tab no longer waits on the request it sent as `id`. */
	| { readonly t: 'cancel'; readonly id: number }
	| {
			readonly t: 'listen';
			inspection?: { readonly correlationId: string };
			readonly id: number;
			readonly request: FeedRequest;
			/** A returning replica without a cursor cannot replay changes while it was away. */
			readonly reconnecting?: boolean;
			/** Echo on an early gap. Structured cloning can change the prototype of parameters. */
			readonly replicaKey?: string | undefined;
	  }
	| { readonly t: 'unlisten'; readonly id: number }
	/** A value this tab holds, loaded at `at`, for the others: a seed, or one newer than a seed offered. */
	| (Offer & { readonly inspection?: DataLinks })
	| {
			readonly t: 'settle';
			readonly op: string;
			readonly confirmed: boolean;
			readonly value: unknown;
	  };

/**
 * A value a replica holds, loaded at `at` (a wall-clock time every tab and the
 * owner share): one a server render seeded, or one newer than a value offered.
 * A replica holding an older value takes it; one holding a newer value offers
 * its own back.
 */
interface Offer {
	readonly t: 'offer';
	readonly name: string;
	readonly input: unknown;
	readonly value: unknown;
	readonly at: number;
	/**
	 * The value is what the tab's own schema made of it, and a clone keeps it
	 * as it is. Every tab an owner serves runs one build, so another takes it as it came.
	 */
	readonly validated?: boolean;
}

/** What an owner sends a replica. */
type ToReplica = ReplicaMessage & { readonly inspection?: DataLinks };
type ReplicaMessage =
	| {
			readonly t: 'invalidated';
			readonly id: number;
			readonly at: number;
			readonly oldest: number | null;
	  }
	/** The account is signed in; this replica may show what it holds. */
	| {
			readonly t: 'live';
			readonly at?: number;
			readonly oldest?: number | null;
			/** The owner's `frameTime()` and its date. An owner from an older build leaves them out. */
			readonly clock?: number;
			readonly date?: number;
	  }
	/** The account was signed out, or another signed in: show nothing more. */
	| { readonly t: 'retired' }
	/** This tab cannot share the owner: its build's contracts differ, or the account cannot be recorded. */
	| { readonly t: 'refused' }
	/** The answer to a call to the account's persistence; a restored value may be validated, as a reply's is. */
	| {
			readonly t: 'persisted';
			readonly id: number;
			readonly value: unknown;
			/** When a restore was asked for, on the clock of request starts. */
			readonly at?: number | undefined;
			readonly validated?: boolean;
			readonly eraseFailed?: true;
	  }
	| {
			readonly t: 'reply';
			readonly id: number;
			readonly reply: DataReply;
			/** The read key for a shared reload that may reach a tab after it paused. */
			readonly reload: string | null;
			/** A joined read must check any entity names discovered by its reply. */
			readonly joined?: boolean;
			/** Owner order of a write's dispatch, as announced to peers. */
			readonly after?: number;
			/**
			 * When a read's request started, or the owner heard a write's reply: later than every
			 * request started before it. An owner from an older build leaves it out.
			 */
			readonly at?: number;
			/** For a read, the owner's `frameTime()` then. An owner from an older build leaves it out. */
			readonly clock?: number;
			/** The owner kept the value: a tab that validates it unchanged saves it without sending it back. */
			readonly kept?: boolean;
			/** The owner validated the value with the tab's own output schema. */
			readonly validated?: boolean;
	  }
	| { readonly t: 'failed'; readonly id: number; readonly error: unknown }
	/** A provisional value of the read asked for as `id`, ahead of its reply. */
	| {
			readonly t: 'preview';
			readonly id: number;
			readonly value: unknown;
			readonly validated?: boolean;
	  }
	| {
			readonly t: 'frame';
			readonly id: number;
			readonly frame: FeedFrame;
			/** The last request start before the owner sent this frame to any replica. */
			readonly after?: number;
			/** The last reload or listen this port requested before the owner received the frame. */
			readonly through?: number;
			readonly pulled?: boolean;
			readonly receivedAt?: number;
			readonly ordinal?: number;
			/** Frame receipt on the same clock as request starts, before validation. */
			readonly feedAt?: number;
			/** A gap before the source opens. The feed key outlives this subscription's ID. */
			readonly connecting?: string;
			/** Both the joining replica and the opening source supplied a cursor. */
			readonly resumed?: boolean;
			/** Only reads whose value is from before this can have missed something. */
			readonly before?: number;
			readonly validated?: boolean;
	  }
	| { readonly t: 'end'; readonly id: number; readonly error?: unknown }
	/** Another replica loaded a read. */
	| {
			readonly t: 'value';
			/** This replica stopped waiting for a reload it shared with another replica. */
			readonly shared: boolean;
			readonly name: string;
			readonly input: unknown;
			readonly value: unknown;
			/** When the request that read it started; an owner from an older build leaves it out. */
			readonly at?: number;
			readonly clock?: number;
			/** The owner kept the value, and validated it, as for a reply. */
			readonly kept?: boolean;
			readonly validated?: boolean;
	  }
	/** A value another replica holds, which the owner passes on as it came. */
	| Offer
	/** Another replica sent a write. */
	| {
			readonly t: 'write';
			readonly writer?: string | undefined;
			readonly op: string;
			readonly name: string;
			readonly raw: unknown;
			readonly after?: number;
			readonly sentAt?: number;
	  }
	/** How a write another replica sent ended: its reply, or uncertain. */
	| {
			readonly t: 'outcome';
			readonly op: string;
			readonly reply: DataReply | null;
			/** When the owner heard it, as for the reply itself. */
			readonly at?: number;
			readonly validated?: boolean;
			/** Recalled for a tab that was away when the others heard. */
			readonly missed?: true;
	  }
	| {
			readonly t: 'settle';
			readonly op: string;
			readonly confirmed: boolean;
			readonly value: unknown;
	  };

export type OwnerEvent = DataLinks &
	(
		| {
				type: 'owner.client';
				action: 'admitted' | 'live' | 'resumed' | 'refused' | 'denied' | 'disconnected' | 'silent';
		  }
		| { type: 'owner.fence'; action: 'activated' | 'recorded' | 'retired'; generation: number }
		| {
				type: 'owner.kept';
				action: 'retained' | 'released';
				key: string;
				name: string;
				input: unknown;
				at: number;
		  }
		| { type: 'owner.request'; request: DataRequest; receipt: boolean; fresh: boolean }
		| ({ type: 'owner.receive'; clientId: string } & (
				| { kind: 'persist'; op: PersistOp; requestId: number }
				| { kind: 'invalidate'; requestId: number }
				| { kind: 'offer'; name: string; input: unknown; at: number }
				| { kind: 'settle'; writeId: string; confirmed: boolean }
		  ))
		| {
				type: 'owner.flight';
				action: 'created' | 'joined' | 'cancelled' | 'aborted';
				key: string;
				start: number;
				late?: boolean;
				replay?: boolean;
		  }
		| { type: 'owner.dispatch'; request: DataRequest }
		| { type: 'owner.settled'; reply?: DataReply | undefined; error?: unknown }
		| {
				type: 'owner.delivery';
				at?: number | undefined;
				kind: Exclude<ReplicaMessage['t'], 'live' | 'retired' | 'refused'>;
				name?: string | undefined;
				input?: unknown;
				reply?: DataReply | null | undefined;
				frame?: FeedFrame | undefined;
				value?: unknown;
				error?: unknown;
				confirmed?: boolean | undefined;
				kept?: boolean | undefined;
				validated?: boolean | undefined;
		  }
		| {
				type: 'owner.feed';
				action: 'opened' | 'joined' | 'left' | 'closed' | 'ended' | 'dispatch';
				request?: FeedRequest;
				reconnecting?: boolean | undefined;
				error?: unknown;
		  }
		| { type: 'owner.frame'; frame: FeedFrame; receivedAt: number; ordinal: number }
	);

export interface DataOwner {
	/** Serve a replica connected through `port`. */
	connect(port: OwnerPort): void;
	/** Permanently detach the owner's end of a lost connection. Reconnect with a new port. */
	disconnect(port: OwnerPort): void;
	/**
	 * In explicit-fence mode, activate or revoke an account from trusted host code. The current
	 * grant ends when this is called: none of its work reaches the transport or listener after.
	 */
	activate(account: string | null): Promise<void>;
}

/** A local replica uses the owner's handlers directly after admission. */
interface LocalGrant {
	/** Explicit grants count dispatch themselves after validating both signals. */
	readDispatched: (() => void) | undefined;
	transport: Transport;
	listen: Listener | undefined;
	persist: PersistOptions | undefined;
	signOut: (() => Promise<void>) | undefined;
	confirm: (() => Promise<boolean>) | undefined;
}

const localOwners = new WeakMap<
	DataOwner,
	(
		account: string | undefined,
		signal: AbortSignal,
		persist: PersistOptions | undefined,
		accept: (grant: LocalGrant) => void,
		retire: () => Promise<void>,
	) => void | Promise<void>
>();

/** One request the owner made, shared by every replica that asked for it while it ran. */
interface Asking {
	/** One encoded input shared by all replicas waiting for this read. */
	readonly cacheKey: string;
	/** When it started, by the date and by `frameTime()`. */
	readonly at: number;
	readonly clock: number;
	/** A reload can only join another reload for the same owner change. */
	readonly after: number | undefined;
	/** The first tab on a bounded reload, until a different tab joins, even across a handoff. */
	sole: OwnerPort | null;
	/** A cancelled waiter takes its shared reload as a peer value. */
	cancelled: WeakSet<OwnerPort> | undefined;
	/** Each replica still waiting on it, with the ID it asked under. */
	waiting: Array<{ port: OwnerPort; id: number; active: boolean }>;
	/** Whether a tab that asked saves the read's value. */
	keep: boolean;
	/** Aborts the transport once no replica waits. */
	readonly abort: AbortController;
	detach(): void;
	/** The newest preview sent, for a replica that joins after it. */
	preview: { readonly value: unknown; readonly validated: boolean } | null;
	/** The previews still being validated, which go out in the order they came. */
	previewing: Promise<void>;
}

interface OwnerMark {
	at: number;
	previous: number;
	earlier: number;
	late: number;
	sources: WeakMap<OwnerPort, { applied: number; missed: number }>;
}

/** The erases of one key under way, which outrank every value loaded before the latest. */
interface Erasure {
	count: number;
	mark: number;
	/** When the latest began, by the clock tabs date a value no request read with. */
	wall: number;
	/**
	 * The save of a value loaded before the latest, made only if no erase succeeds: the newest
	 * request's, or the last of a value no request read, which has no `at`.
	 */
	held: readonly [at: number | undefined, saving: Saving] | undefined;
}

interface Upstream {
	readonly members: Map<OwnerPort, number>;
	readonly abort: AbortController;
	cursor: string | null;
	connecting: boolean;
}

function client(
	owner: DataOwner,
	port: OwnerPort,
	action: Extract<OwnerEvent, { type: 'owner.client' }>['action'],
) {
	const s = inspection(owner);
	if (s) s.emit({ type: 'owner.client', action, clientId: s.client(port) });
}

function left(owner: DataOwner, feed: Upstream, port: OwnerPort, id: number) {
	const s = inspection(owner);
	if (!s) return;
	const subscriptions = s.feeds.get(feed.abort.signal)?.subscriptions;
	const correlationId = subscriptions?.get(port);
	subscriptions?.delete(port);
	s.emit({
		type: 'owner.feed',
		correlationId,
		action: 'left',
		feedId: s.id(feed),
		clientId: s.client(port),
		requestId: id,
	});
}

function closedFeed(owner: DataOwner, feed: Upstream) {
	const s = inspection(owner);
	if (s && !feed.abort.signal.aborted)
		s.emit({ type: 'owner.feed', action: 'closed', feedId: s.id(feed) });
}

function dropped(owner: DataOwner, asking: Asking, waiter?: Asking['waiting'][number]) {
	const s = inspection(owner);
	if (s)
		s.emit({
			type: 'owner.flight',
			...s.links(asking),
			...s.links(waiter),
			action: waiter ? 'cancelled' : 'aborted',
			key: asking.cacheKey,
			start: asking.at,
			operationId: s.id(asking),
			clientId: waiter && s.client(waiter.port),
			requestId: waiter?.id,
		});
}

// An inspector may attach between transport dispatch and the next join.
// Remember only the dispatch bit for each live flight, never a request body.
const dispatched = /* @__PURE__ */ new WeakSet<object>();

function accepted(
	owner: DataOwner,
	from: OwnerPort,
	message: Extract<ToOwner, { t: 'request' }>,
	asking?: Asking,
	shared = false,
) {
	const s = inspection(owner);
	if (!s) return;
	const { request, receipt, fresh } = message;
	const operation = asking ?? request;
	const writeId = receipt
		? (request.input as { operationId?: string } | null)?.operationId
		: request.operationId;
	const operationId = s.id(operation);
	if (!shared)
		s.link(operation, {
			originClientId: s.client(from),
			originRequestId: message.id,
			correlationId: message.inspection?.correlationId,
		});
	if (typeof writeId === 'string') s.link(operation, { writeId });
	const links = {
		...s.links(operation),
		operationId,
		clientId: s.client(from),
		requestId: message.id,
		correlationId: message.inspection?.correlationId,
	};
	s.emit({ type: 'owner.request', ...links, request, receipt, fresh });
	if (asking)
		s.emit({
			type: 'owner.flight',
			action: shared ? 'joined' : 'created',
			...links,
			key: asking.cacheKey,
			start: asking.at,
			late: shared && dispatched.has(asking),
			replay: asking.preview !== null,
		});
}

function dispatch(owner: DataOwner, operation: object, request: DataRequest, signal: AbortSignal) {
	if (request.kind !== 'write') dispatched.add(operation);
	const s = inspection(owner);
	if (!s) return;
	const links = { ...s.links(operation), operationId: s.id(operation) };
	s.link(operation, links);
	s.link(signal, links);
	s.emit({ type: 'owner.dispatch', ...links, request });
}

function settled(owner: DataOwner, operation: object, reply?: DataReply, error?: unknown) {
	const s = inspection(owner);
	if (s)
		s.emit({
			type: 'owner.settled',
			...s.links(operation),
			operationId: s.id(operation),
			reply,
			error,
		});
}

function tagRequest(
	owner: DataOwner,
	message: ToReplica,
	operation: object,
	waiter?: object,
): void {
	const s = inspection(owner);
	if (s)
		s.link(message, { ...s.links(operation), ...s.links(waiter), operationId: s.id(operation) });
}

function tagFeed(
	owner: DataOwner,
	message: ToReplica,
	feed: Upstream,
	port: OwnerPort,
	frameId?: string,
): void {
	const s = inspection(owner);
	if (s)
		s.link(message, {
			feedId: s.id(feed),
			frameId,
			correlationId: s.feeds.get(feed.abort.signal)?.subscriptions.get(port),
		});
}

/** Only annotate the per-port copy, not the message shared by the whole fanout. */
function deliver(s: InspectionSession, port: OwnerPort, body: ToReplica, text?: string): void {
	const clientId = s.client(port);
	if (body.t === 'live') {
		port.postMessage({ ...body, inspection: { clientId } });
		s.emit({ type: 'owner.client', action: 'live', clientId });
		return;
	}
	if (body.t === 'retired' || body.t === 'refused') return port.postMessage(body);
	const cause = s.links(body);
	const links = {
		...cause,
		clientId,
		requestId: 'id' in body ? body.id : undefined,
		deliveryId: s.nextId(),
		writeId: 'op' in body ? body.op : cause.writeId,
	};
	// Keep the shared JSON body encoded once, even when each recipient
	// needs its own delivery identity. Every message has at least a tag.
	port.postMessage(
		text
			? text.slice(0, -1) + ',"inspection":' + JSON.stringify(links) + '}'
			: { ...body, inspection: links },
	);
	s.emit({ ...links, type: 'owner.delivery', ...deliveryDetails(body) });
}

/** Decode the owner's canonical entry key, without retaining a second copy of the input. */
function inspectKey(key: string) {
	const split = key.lastIndexOf('\nwire:');
	const encoded = key.slice(split + 6);
	return {
		name: key.slice(0, split),
		input: encoded === 'undefined' ? undefined : decode(encoded),
	};
}

function inspectKept(owner: DataOwner, action: 'retained' | 'released', key: string, at: number) {
	const s = inspection(owner);
	if (!s) return;
	try {
		s.emit({ type: 'owner.kept', action, key, at, ...inspectKey(key) });
	} catch {
		s.emit({ type: 'gap', reason: 'unavailable' });
	}
}

// Observe an admitted cache message once, even if there is no peer to
// forward it to. Do not collect persistence arguments or inspect the port.
function receiveCache(s: InspectionSession, port: OwnerPort, message: ToOwner) {
	switch (message.t) {
		case 'persist':
			s.emit({
				type: 'owner.receive',
				kind: message.t,
				clientId: s.client(port),
				op: message.op,
				requestId: message.id,
			});
			break;
		case 'invalidate':
			s.emit({
				type: 'owner.receive',
				kind: message.t,
				clientId: s.client(port),
				requestId: message.id,
			});
			break;
		case 'offer':
			s.emit({
				type: 'owner.receive',
				kind: message.t,
				clientId: s.client(port),
				name: message.name,
				input: message.input,
				at: message.at,
				correlationId: message.inspection?.correlationId,
			});
			break;
		case 'settle':
			s.emit({
				type: 'owner.receive',
				kind: message.t,
				clientId: s.client(port),
				writeId: message.op,
				confirmed: message.confirmed,
			});
	}
}

function deliveryDetails(
	body: Exclude<ToReplica, { t: 'live' | 'retired' | 'refused' }>,
): Omit<Extract<OwnerEvent, { type: 'owner.delivery' }>, 'type'> {
	return {
		kind: body.t,
		at: 'at' in body ? body.at : undefined,
		name: 'name' in body ? body.name : undefined,
		input: 'input' in body ? body.input : body.t === 'write' ? body.raw : undefined,
		reply: 'reply' in body ? body.reply : undefined,
		frame: 'frame' in body ? body.frame : undefined,
		value: 'value' in body ? body.value : undefined,
		error: 'error' in body ? body.error : undefined,
		confirmed: body.t === 'settle' ? body.confirmed : undefined,
		kept: 'kept' in body ? body.kept : undefined,
		validated: 'validated' in body ? body.validated : undefined,
	};
}

/**
 * The owner of an account's data: its transport, and its listener for feeds.
 * Replicas connect to it with `createReplica`.
 */
export function createDataOwner(options: {
	/** @internal */
	readonly [onDataEvent]?: ((event: 'read_dispatched') => void) | undefined;
	readonly transport: Transport;
	readonly listen?: Listener | undefined;
	/**
	 * Serve only while this owner's account is the one recorded by the fence.
	 * Explicit mode requires the trusted host to authenticate port/account admission and keep
	 * one owner instance per active grant. A fresh owner can adopt the recorded grant when
	 * replacing a stopped worker.
	 */
	readonly fence?: boolean | 'explicit' | undefined;
	/** Account storage and notifications when fenced. Defaults to IndexedDB and BroadcastChannel. */
	readonly fenceStorage?: FenceStorage | undefined;
	/**
	 * The signed-in account's encrypted cache and write journal. The owner is
	 * their only writer, so every tab shares one budget and one journal.
	 */
	readonly persist?: ((account: string) => PersistOptions) | undefined;
	/**
	 * Every read, write and feed the app uses, as `createReplica` takes them.
	 * With them, the owner validates what the server sends with the build's
	 * schemas, for tabs of the same build, which then adopt it without
	 * validating it on the page: each read's reply and previews, each write's
	 * output and the reads its reply returns, and each feed event.
	 */
	readonly contracts?: ReadonlyArray<Contract> | undefined;
}): DataOwner {
	const { transport, listen, fence, fenceStorage, [onDataEvent]: observe } = options;
	const readDispatched = fence === 'explicit' ? undefined : () => reportRead(observe);
	const outputs = new Map<string, Read<any, any>>();
	const writeContracts = new Map<string, Write<any, any>>();
	const feedContracts = new Map<string, Feed<any, any>>();
	for (const contract of options.contracts ?? []) {
		if (contract.kind === 'read') outputs.set(contract.name, contract);
		else if (contract.kind === 'write') writeContracts.set(contract.name, contract);
		else feedContracts.set(contract.name, contract);
	}
	/** Whether the tabs served, all of one build, share this owner's contracts. */
	let validating = false;
	/** The replies and frames whose values this owner validated. */
	const validated = new WeakSet<object>();
	/** What this owner validated that JSON keeps exactly: a reply, frame, restored value or preview. */
	const exact = new WeakSet<object>();
	/** The read replies in `exact` whose request's input JSON keeps exactly beside them. */
	const exactBeside = new WeakSet<object>();
	/** No objects: `jsonExact` reads it for a primitive, which it never adds. */
	const NONE = new Set<object>();
	/** `value` through `schema`, or `NOT` where it fails, and the tab validates it, reporting what was wrong. */
	const parsed = async (schema: StandardSchema<unknown, unknown>, value: unknown) => {
		try {
			return await parse(schema, value);
		} catch {
			return NOT;
		}
	};
	/**
	 * `checked`, holding the schema outputs `outputs`, where they survive the
	 * trip to a tab unchanged, or `null`. Where JSON keeps all of `checked`
	 * exactly, that one walk proves it, and marks `checked` so its message goes
	 * as text without a second. Each output is walked with what holds it: one
	 * reached twice stays one object in a clone, but JSON would copy it. The
	 * same walk goes on into `beside`, to prove JSON keeps it apart from `checked`.
	 */
	const survives = <T extends object>(
		checked: T,
		outputs: unknown[],
		beside?: unknown,
	): T | null => {
		const seen = new Set<object>();
		if (!jsonExact(checked, seen)) return outputs.every(cloneable) ? checked : null;
		exact.add(checked);
		if (beside !== undefined && jsonExact(beside, seen)) exactBeside.add(checked);
		return checked;
	};
	/**
	 * Whether JSON keeps `message` exactly, from what `exact` knows: JSON's
	 * primitives beside at most one object, which `exact` holds.
	 */
	const known = (message: object): boolean => {
		let held = false;
		for (const key in message) {
			const item = (message as Record<string, unknown>)[key];
			if (typeof item !== 'object' || item === null) {
				if (!jsonExact(item, NONE)) return false;
			} else if (held || !exact.has(item)) return false;
			else held = true;
		}
		return true;
	};
	/** A read's reply as the tabs should take it: validated here, where the value survives the trip. */
	const check = async (name: string, reply: DataReply, input: unknown): Promise<DataReply> => {
		const read = outputs.get(name);
		if (!validating || !read || !reply.ok) return reply;
		const value = await parsed(read.output, reply.value);
		const checked = value === NOT ? null : survives({ ...reply, value }, [value], input);
		if (!checked) return reply;
		validated.add(checked);
		return checked;
	};
	/** A write's reply, with its output and every read it returns validated, or as it came. */
	const checkWrite = async (name: string, reply: DataReply): Promise<DataReply> => {
		const write = writeContracts.get(name);
		if (!validating || !write || !reply.ok) return reply;
		const value = write.output ? await parsed(write.output, reply.value) : reply.value;
		if (value === NOT) return reply;
		// A write without an output schema passes its value on as it came, unchecked here.
		const values = write.output ? [value] : [];
		const refreshed = [];
		for (const item of reply.refreshed ?? []) {
			const read = outputs.get(item.name);
			const fresh = read ? await parsed(read.output, item.value) : NOT;
			if (fresh === NOT) return reply;
			values.push(fresh);
			refreshed.push({ ...item, value: fresh });
		}
		const checked = survives({ ...reply, value, refreshed }, values);
		if (!checked) return reply;
		validated.add(checked);
		return checked;
	};
	/** A feed's frame, with its event validated, or as it came. */
	const checkFrame = async (name: string, frame: FeedFrame): Promise<FeedFrame> => {
		const feed = feedContracts.get(name);
		if (!validating || !feed || !('event' in frame)) return frame;
		const event = await parsed(feed.event, frame.event);
		const checked = event === NOT ? null : survives({ ...frame, event }, [event]);
		if (!checked) return frame;
		validated.add(checked);
		return checked;
	};
	/** A value restored from the cache for `key`, with its value validated here, or as it came. */
	const checkRestored = async (
		key: string,
		stored: Stored | undefined,
	): Promise<[Stored | undefined, boolean]> => {
		// An entry key is the read's name, then its encoded input, which holds no newline.
		const read =
			validating && stored ? outputs.get(key.slice(0, key.lastIndexOf('\nwire:'))) : undefined;
		const value = read ? await parsed(read.output, stored!.value) : NOT;
		const checked = value === NOT ? null : survives({ ...stored!, value }, [value]);
		return checked ? [checked, true] : [stored, false];
	};
	/**
	 * The writes a previous session journaled, each whose input validates here
	 * carrying it as `input`; whether any does.
	 */
	const checkRecovered = async (
		items: Array<Journaled & { order: [number, number] }>,
	): Promise<[unknown, boolean]> => {
		if (!validating) return [items, false];
		let any = false;
		const checked = [];
		for (const item of items) {
			const write = writeContracts.get(item.name);
			let input = write ? await parsed(write.input, item.raw) : NOT;
			if (!cloneable(input)) input = NOT;
			any ||= input !== NOT;
			checked.push(input === NOT ? item : { ...item, input });
		}
		return [checked, any];
	};
	const persistOptions = (configured: PersistOptions, grant: number): PersistOptions => {
		if (fence && fenceStorage) {
			const partition = JSON.stringify([
				fenceStorage.namespace,
				fence,
				grant,
				configured.partition,
			]);
			return { ...configured, partition: `octane-data-fence:${partition}` };
		}
		return fence === 'explicit'
			? { ...configured, partition: `octane-data-explicit:${grant}:${configured.partition}` }
			: configured;
	};
	/** The replicas of the signed-in account. A replica of a retired one is never served again. */
	const replicas = new Set<OwnerPort>();
	let locals: Set<() => void | Promise<void>> | undefined;
	/**
	 * Reads in flight, by wire key, so equal reads share one request. Emptied whenever the owner
	 * hears a write was applied, before any tab does: these requests may predate it, and a tab
	 * that knows of the write must not be answered by one.
	 */
	const reading = new Map<string, Promise<DataReply>>();
	const upstreams = new Map<string, Upstream>();
	// Separate streams may validate in reverse order within one clock tick.
	let frameOrdinal = 0;
	// A validation holds the request IDs it started with. Copy only on an overlapping request.
	let reloads = { ids: new Map<OwnerPort, number>(), readers: 0 };
	function heardThrough(port: OwnerPort, id: number): void {
		if (reloads.readers) reloads = { ids: new Map(reloads.ids), readers: 0 };
		reloads.ids.set(port, id);
	}
	const asked = new WeakMap<Promise<DataReply>, Asking>();
	/** The requests that have not ended, where a replica letting go of one finds it. */
	const flying = new Set<Asking>();
	// Requests enter flying in start order and leave when answered or detached.
	const oldest = () => flying.values().next().value?.at ?? null;
	/**
	 * When the last read, erase, invalidation or write reply arrived: each is later than
	 * every one before it, so they have an order, by a fraction of a millisecond in a burst, so a
	 * tab can compare it with its own clock.
	 */
	let lastStart = 0;
	let beforeFrame = 0;
	let lastTime = 0;
	const nextTime = () => (lastTime = Math.max(lastTime + 2 ** -10, hostDateNow()));
	const tick = () => (lastStart = nextTime());
	/** The newest read started for each wire key: only its value is told to the others. */
	const newest = new Map<string, Promise<DataReply>>();
	/** Receipts looked up, by wire key, so every tab settles a write by the same answer. */
	const receipts = new Map<string, Promise<DataReply>>();
	/** A receipt can say “not applied” while its write is still running here. */
	const writing = new Map<string, Promise<void>>();
	/** A receipt or settlement on a replacement port can overtake the old port's write. */
	const fencedWrites = new Set<string>();
	function fenceWrite(op: string | undefined) {
		if (!op) return;
		const pending = writing.get(op);
		if (pending) return pending;
		// Once we check the outcome, the old port must not start this write.
		fencedWrites.add(op);
		if (fencedWrites.size > RECEIPTS) fencedWrites.delete(fencedWrites.values().next().value!);
	}
	/**
	 * How the last writes ended, for a tab that was away when the others heard. The values
	 * of a reply are left out: the tab may hold newer ones by then, so it reads them again.
	 */
	const outcomes = new Map<string, ToReplica>();
	function remember(op: string, ok: boolean, at: number) {
		const reply: DataReply = ok ? { ok, value: undefined } : { ok, code: 'refused' };
		outcomes.set(op, { t: 'outcome', op, reply, at, validated: true, missed: true });
		if (outcomes.size > RECEIPTS) outcomes.delete(outcomes.keys().next().value!);
	}

	/** A lost port cannot return, even if its sign-in is still pending. */
	const closed = new WeakSet<OwnerPort>();
	function sendTo(port: OwnerPort, message: ToReplica, text?: string | false): void {
		if (closed.has(port)) return;
		if (message.t === 'live') message = { ...message, clock: frameTime(), date: hostDateNow() };
		try {
			if (process.env.NODE_ENV !== 'production') {
				const s = inspection(owner);
				if (s) return deliver(s, port, message, text || undefined);
			}
			port.postMessage(text || message);
		} catch (error) {
			// A synchronous adapter can report the loss from inside postMessage.
			if (!closed.has(port)) throw error;
		}
	}

	/** The tabs that read a message sent as JSON text. */
	const readsText = new WeakSet<OwnerPort>();
	/**
	 * Send `message` to each port it is given: as JSON text where JSON keeps it
	 * exactly and the tab reads text, written once for them all. A tab parses a
	 * large value's text faster than it takes a structured clone of its objects.
	 * `proven`: the caller knows JSON keeps it exactly.
	 */
	const sender = (message: ToReplica, proven = false) => {
		let text: string | false | undefined;
		return (port: OwnerPort) =>
			sendTo(
				port,
				message,
				readsText.has(port) &&
					(text ??=
						(proven || known(message) || jsonExact(message, new Set())) && JSON.stringify(message)),
			);
	};
	const others = (from: OwnerPort, message: ToReplica) => {
		const send = sender(message);
		for (const port of replicas) if (port !== from) send(port);
	};
	/** Answer a replica, unless its account was retired since it asked. */
	const post = (port: OwnerPort, message: ToReplica) => {
		if (replicas.has(port)) sender(message)(port);
	};

	/** The contracts of the first build served; a tab of another build is refused. */
	let identity: string | undefined;
	function acceptsBuild(build: string): boolean {
		if (identity === undefined) {
			identity = build;
			validating = outputs.size > 0 && contractIdentity(options.contracts!) === identity;
		}
		return build === identity;
	}
	const refused = new WeakSet<OwnerPort>();
	const refuse = (port: OwnerPort) => {
		refused.add(port);
		if (process.env.NODE_ENV !== 'production') client(owner, port, 'refused');
		sendTo(port, REFUSED);
	};
	/** When each replica was last heard from; one silent too long has gone, and is dropped. */
	const heard = new Map<OwnerPort, number>();
	let sweeping: unknown;
	function watch(port: OwnerPort): void {
		heard.set(port, hostDateNow());
		sweeping ??= setHostTimeout(sweep, HEARTBEAT_MS);
	}
	/**
	 * A silent tab can resume and a lost tab's earlier messages can run only under
	 * the grant that admitted the port. Null means admission is pending or ended.
	 */
	const grants = new WeakMap<OwnerPort, typeof serving>();
	/** Reads and feeds waiting for their turn on a fenced port. */
	type Joining = Extract<ToOwner, { t: 'request' | 'listen' }>;
	const queued = new Map<OwnerPort, Map<Promise<void>, Joining>>();
	// A queued request holds only the work it can join, until it runs or its port leaves.
	const joining = new Map<Promise<void>, Asking | Upstream>();
	// A listen can miss a frame before the last member disconnects, even across a reconnect.
	const pendingFeeds = new Map<Promise<void>, { key: string; missed: boolean }>();
	function held(work: Asking | Upstream): boolean {
		for (const pending of joining.values()) if (pending === work) return true;
		return false;
	}
	function release(port?: OwnerPort): void {
		if (port) {
			const removed = replicas.delete(port);
			if (process.env.NODE_ENV !== 'production' && removed) client(owner, port, 'disconnected');
			reloads.ids.delete(port);
			heard.delete(port);
			queued.get(port)?.forEach((_, tail) => {
				pendingFeeds.delete(tail);
				joining.delete(tail);
			});
			queued.delete(port);
		}
		const keep = new Set(joining.values());
		// Detach all abandoned work before an abort listener can ask for it again.
		const abandoned: AbortController[] = [];
		for (const [key, upstream] of upstreams) {
			if (port) {
				const id =
					process.env.NODE_ENV !== 'production' && inspection(owner)
						? upstream.members.get(port)
						: undefined;
				upstream.members.delete(port);
				if (process.env.NODE_ENV !== 'production' && id !== undefined)
					left(owner, upstream, port, id);
			}
			if (!upstream.members.size && !keep.has(upstream)) {
				upstreams.delete(key);
				if (process.env.NODE_ENV !== 'production') closedFeed(owner, upstream);
				abandoned.push(upstream.abort);
			}
		}
		for (const asking of flying) {
			// A preview can still be iterating the old list when its delivery closes a port.
			if (port && asking.waiting.some((member) => member.port === port)) {
				const before = asking.waiting;
				asking.waiting = before.filter((member) => member.port !== port);
				if (process.env.NODE_ENV !== 'production' && inspection(owner))
					for (const member of before) if (member.port === port) dropped(owner, asking, member);
			}
			if (!asking.waiting.length && !keep.has(asking)) {
				asking.detach();
				if (process.env.NODE_ENV !== 'production') dropped(owner, asking);
				abandoned.push(asking.abort);
			}
		}
		for (const controller of abandoned) controller.abort();
		if (heard.size === 0) {
			clearHostTimeout(sweeping);
			sweeping = undefined;
		}
	}
	function sweep(): void {
		sweeping = undefined;
		for (const [port, at] of heard) {
			if (replicas.has(port) && hostDateNow() - at <= HEARTBEAT_MS * 3) continue;
			heard.delete(port);
			replicas.delete(port);
			if (process.env.NODE_ENV !== 'production') client(owner, port, 'silent');
			reloads.ids.delete(port);
			// Its writes keep going; what it listened to stops, and connects again if it wakes.
			for (const upstream of upstreams.values()) {
				const id = upstream.members.get(port);
				if (id === undefined) continue;
				const end: ToReplica = { t: 'end', id };
				if (process.env.NODE_ENV !== 'production') tagFeed(owner, end, upstream, port);
				unsubscribe(port, id);
				sendTo(port, end);
			}
		}
		if (heard.size > 0) sweeping = setHostTimeout(sweep, HEARTBEAT_MS);
	}

	/** The account being served, once its generation is recorded; `null` once retired. */
	let serving: {
		readonly account: string | null;
		readonly ready: Promise<number>;
		readonly transport: Transport;
		readonly listen: Listener | undefined;
		readonly lifetime?: AbortController;
	} | null = fence ? null : { account: null, ready: Promise.resolve(0), transport, listen };
	function explicitGrant(account: string, generation: number): NonNullable<typeof serving> {
		const context = Object.freeze({ account, generation });
		const lifetime = new AbortController();
		function untilRetired(operation: AbortSignal) {
			// An abort listener can ask a local replica for more work before it closes.
			lifetime.signal.throwIfAborted();
			operation.throwIfAborted();
			// Mark sibling signals aborted before any of their callbacks can dispatch.
			const signal = AbortSignal.any([lifetime.signal, operation]);
			if (process.env.NODE_ENV !== 'production') forwardInspection(operation, signal, lifetime);
			return signal;
		}
		return {
			account,
			ready: Promise.resolve(generation),
			lifetime,
			transport: async (request, signal, preview) => {
				const active = untilRetired(signal);
				const read = (reportData || observe) && request.kind === 'read';
				// No observer may run between grant validation and transport entry.
				try {
					return transport(request, active, preview, context);
				} finally {
					if (read) reportRead(observe);
				}
			},
			listen:
				listen &&
				((request, signal) =>
					listen(request, forwardFrameArrival(signal, untilRetired(signal)), context)),
		};
	}
	/** The generation this owner serves, and the newest any owner has announced. */
	let generation = 0;
	let announced = 0;
	/** An explicit owner never silently adopts a different grant after it was bound. */
	let bound: { readonly account: string | null; readonly generation: number } | null = null;
	const mode = fence === 'explicit' ? 'explicit' : 'legacy';
	const accountStore = !fence
		? null
		: fenceStorage
			? fenceStorage.connect(mode, announce)
			: browserFence(mode, announce);

	function announce(next: number) {
		announced = Math.max(announced, next);
		if (generation > 0 && announced > generation) retireAll('peer');
	}

	/** The account's persistence, opened on first use; what each tab last asked to save. */
	let persistence: Persistence | null = null;
	/** The erases of every retired account's cache begun so far, which a tab signing out hears after. */
	let signingOut: Promise<void> = Promise.resolve();
	/**
	 * The erases of each account's cache under way, after which its next session's cache calls
	 * run, in order: an erase still running would otherwise erase what that session saves.
	 */
	const unerased = new Map<string | null, Promise<void>>();
	/** Tabs signing out, which hear they are retired only once their cache is erased. */
	const leaving = new Set<OwnerPort>();
	/**
	 * Before when no request's value of each key is saved: the newest saved one's start, or that of
	 * an erase that succeeded or that a value saved since was not older than.
	 */
	const newestSaved = new Map<string, number>();
	/** When the last request that could not share an earlier one started for each saved read. */
	const renewedAt = new Map<string, number>();
	/** The owner clock orders invalidations against saves still queued in other replicas. */
	const invalidated = new Map<string | null, OwnerMark>();
	const erasing = new Map<string, Erasure>();
	/** The same for a value no request read, by the clock tabs date it with. */
	const erased = new Map<string, number>();
	/**
	 * The replies to each read a tab saves, by when their request started, until
	 * a tab saves that reply or a newer one: one that validated it unchanged says
	 * so, and the owner saves this copy. A newer reply lands beside an older one
	 * still waiting, since a newer one no tab can validate leaves the older as
	 * the only value to save. Past `KEPT` waiting replies, a reply is not kept,
	 * and its tabs send it back.
	 */
	const kept = new Map<string, Map<number, unknown>>();
	/** Keys some tab restored or saved this session, which purging leaves alone. */
	const shown = new Set<string>();
	/** When each tab joined, and when a tab last saved each feed's cursor, on the clock of request starts. */
	const joinedAt = new WeakMap<OwnerPort, number>();
	const cursorSavedAt = new Map<string, number>();
	/** Only the first tab to ask recovers the journal, so each write is looked up once. */
	let recovering = false;
	/** Writes journaled through this owner and not yet settled, which are no tab's to recover. */
	const journaled = new Set<string>();
	function persistenceFor(): Persistence | null {
		const grant = serving;
		if (!persistence && grant && options.persist) {
			const cache = createPersistence(
				persistOptions(options.persist(grant.account ?? ''), generation),
				() => undefined,
				(key) => shown.has(key),
			);
			// The app's `persist` and its key can activate another grant, which must not get this cache.
			if (serving !== grant) {
				void cache.dispose();
				return null;
			}
			persistence = cache;
		}
		return persistence;
	}
	function save(
		p: Persistence,
		key: string,
		saving: Saving | null,
		source: OwnerPort | null,
	): void {
		if (saving && !saving.stored.stale) {
			const { stored } = saving;
			const at = saveTime(saving);
			const marked = (tag: string | null) => {
				const mark = invalidated.get(tag);
				if (!mark || mark.at < at) return false;
				const seen = source && mark.sources.get(source);
				return mark.late >= at || seen?.applied !== mark.at || seen.missed >= at;
			};
			// Whoever refreshed the read holds an earlier reply out of date, even if theirs fails.
			const renewed = saving.requestedAt! < renewedAt.get(key)!;
			if (renewed || marked(null) || [readMark(key), ...stored.tags].some(marked))
				saving = { ...saving, stored: { ...stored, stale: true } };
		}
		p.mark(key, saving);
	}
	function persist(port: OwnerPort, { id, op, args }: Extract<ToOwner, { t: 'persist' }>): void {
		if (!replicas.has(port) && (op === 'restore' || op === 'recover' || op === 'cursor')) return;
		const at = op === 'restore' ? nextTime() : undefined;
		const answer = (value: unknown, validated = false) => {
			if (id) post(port, { t: 'persisted', id, value, at, ...(validated && { validated }) });
		};
		if (fence === 'explicit' && op === 'clear') return answer(undefined);
		const p = persistenceFor();
		const key = args[0] as string;
		if (!p) return answer(nothing(op));
		if (op === 'save' || op === 'restore') shown.add(key);
		if (op === 'save') {
			let saving = args[1] as Saving | null;
			const at = saving?.requestedAt;
			if (at !== undefined) {
				const held = kept.get(key);
				if (args[2]) {
					// The tab validated the reply unchanged and sent no value. Unless it is still
					// kept, a save of it, or of a newer request's value, came first.
					if (!held?.has(at)) return;
					saving = { ...saving!, stored: { ...saving!.stored, value: held.get(at) } };
				}
				if (held) {
					// This save supersedes every reply it is not older than.
					const previous = process.env.NODE_ENV !== 'production' ? held.size : 0;
					for (const waiting of held.keys()) if (waiting <= at) held.delete(waiting);
					if (held.size === 0) kept.delete(key);
					if (process.env.NODE_ENV !== 'production' && held.size !== previous)
						inspectKept(owner, 'released', key, at);
				}
			}
			const pending = erasing.get(key);
			if (at !== undefined) {
				// A reply to an older request can land after a newer one's value was saved.
				if (at < (newestSaved.get(key) ?? 0)) return;
				// Loaded before an erase under way: saved only if no erase succeeds.
				if (pending && at < pending.mark) {
					if (pending.held?.[0] === undefined || pending.held[0] <= at)
						pending.held = [at, saving!];
					return;
				}
				newestSaved.set(key, at);
			} else if (saving) {
				// A value no request read, such as a publish or a server render, is dated by the
				// tab's clock, which only erases share. It is older than one in its millisecond.
				const loaded = saving.stored.savedAt;
				if (loaded <= (erased.get(key) ?? -Infinity)) return;
				if (pending && loaded <= pending.wall) {
					pending.held = [undefined, saving];
					return;
				}
			}
			// A value not older than an erase under way outranks everything loaded before it, held
			// or still to land, even once the erase ends. Saving nothing outranks nothing.
			if (pending && saving) {
				newestSaved.set(key, Math.max(newestSaved.get(key) ?? 0, pending.mark));
				erased.set(key, Math.max(erased.get(key) ?? 0, pending.wall));
			}
			return save(p, key, saving, port);
		}
		// An erase outranks every value loaded before it: no tab saves one back, such as a reply
		// landing later or a value it took from an offer sent before the erase.
		let erasure: Erasure | undefined,
			mark = 0,
			wall = 0;
		if (op === 'forget') {
			erasure = erasing.get(key) ?? { count: 0, mark: 0, wall: 0, held: undefined };
			erasure.count++;
			erasure.wall = wall = hostDateNow();
			erasure.mark = mark = lastStart = lastTime = Math.max(lastTime, wall) + 2 ** -10;
			erasing.set(key, erasure);
		}
		const settled = (done: boolean) => {
			if (erasing.get(key) !== erasure) return;
			if (done) {
				newestSaved.set(key, Math.max(newestSaved.get(key) ?? 0, mark));
				erased.set(key, Math.max(erased.get(key) ?? 0, wall));
			}
			if (--erasure!.count) return;
			erasing.delete(key);
			// Saved after all, unless an erase that succeeded began after it loaded.
			if (!erasure!.held) return;
			const [at, saving] = erasure!.held;
			if (
				at === undefined
					? saving.stored.savedAt <= (erased.get(key) ?? -Infinity)
					: at < (newestSaved.get(key) ?? 0)
			)
				return;
			if (at !== undefined) newestSaved.set(key, at);
			// The save waited here during the erase, outside its replica's queue.
			save(p, key, saving, null);
		};
		if (op === 'invalidated') {
			// Replicas can report the same owner event on either side of a save.
			// Mark it once and remember which replicas applied it.
			const [tags, event] = args as [readonly (string | null)[], number?];
			const at = event ?? tick();
			const changed = tags.filter((tag) => {
				const mark: OwnerMark = invalidated.get(tag) ?? {
					at: -Infinity,
					previous: -Infinity,
					earlier: -Infinity,
					late: -Infinity,
					sources: new WeakMap(),
				};
				// A newer partial edit does not prove any replica saw this late event.
				if (at < mark.at && at !== mark.previous) {
					mark.late = Math.max(mark.late, at);
					return true;
				}
				const newer = at > mark.at;
				if (newer) {
					mark.earlier = mark.previous;
					mark.previous = mark.at;
					mark.at = at;
					invalidated.set(tag, mark);
				}
				// A partial edit here cannot supersede a peer change this port missed.
				const seen = mark.sources.get(port);
				if (!seen || seen.applied < at) {
					// A slower replica can still be acknowledging the preceding shared event.
					const previous = at === mark.at ? mark.previous : mark.earlier;
					const missed = seen?.applied === previous ? seen.missed : previous;
					mark.sources.set(port, { applied: at, missed });
				}
				return newer;
			});
			if (changed.length) p.invalidated(changed, at);
			return;
		}
		if (op === 'keepCursor') cursorSavedAt.set(key, nextTime());
		if (op === 'journal') journaled.add((args[0] as { id: string }).id);
		if (op === 'unjournal') journaled.delete(key);
		if (op === 'recover') {
			if (recovering) return answer([]);
			recovering = true;
		}
		// Each operation is the persistence method of the same name.
		const result = (p as any)[op](...args) as Promise<unknown> | undefined;
		result?.then(
			async (value) => {
				if (op === 'restore')
					return answer(...(await checkRestored(key, value as Stored | undefined)));
				// A write in flight through this owner is its tab's to settle; only an earlier
				// owner's, such as a crashed worker's, are left for the recovering tab.
				if (op === 'recover')
					return answer(
						...(await checkRecovered(
							(value as Array<Journaled & { order: [number, number] }>).filter(
								({ id }) => !journaled.has(id),
							),
						)),
					);
				if (op === 'forget') settled(true);
				// This tab may have read something before another one saved this cursor. It resumes from
				// there all the same, so it has to load that again. An earlier owner's saves are unknown.
				const savedAt = cursorSavedAt.get(key) ?? 0;
				const joined = joinedAt.get(port)!;
				if (op === 'cursor' && value !== null && (args[1] || savedAt > joined)) {
					const frame = { gap: true, cursor: value as string } as const;
					const before = Math.max(savedAt, joined);
					post(port, { t: 'frame', id: 0, frame, connecting: key, resumed: true, before });
				}
				answer(value);
			},
			() => {
				if (op !== 'forget') return answer(nothing(op));
				// Nothing was erased, so a value loaded before it may be saved after all.
				settled(false);
				// Storage errors need not be cloneable. Older tabs ignore the flag.
				if (id) post(port, { t: 'persisted', id, value: undefined, eraseFailed: true });
			},
		);
	}

	/**
	 * Every replica of the account hears it is retired, and nothing in flight reaches one.
	 * `recorded`: whether an activation recorded the next grant, which this cache waits for.
	 */
	function retireAll(source?: 'peer', recorded?: Promise<boolean>): Promise<void> {
		// A silent replica may still share a read. Capture this grant's requests
		// before notifying ports or aborting transports, which can reenter the owner.
		const retiring = [...flying];
		// An abort listener can dispose a local replica and unregister its cache cleanup.
		const revoke = locals?.size ? [...locals] : null;
		locals = undefined;
		// Signing out, or another account signing in, leaves nothing of this one on the device,
		// even a cache no tab opened here. Under an explicit fence, activation clears the grant
		// it replaces, so only a cache opened here is cleared. Opening one calls the app's
		// `persist`, which fails the clear, not the retirement, if it throws. An activation that
		// cannot record the next grant only closes the cache: its account is still the recorded one.
		let clearing = new Promise<void>((resolve) => {
			const cache = fence === 'explicit' ? persistence : persistenceFor();
			resolve(
				recorded
					? recorded.then((next) => (next ? cache?.clear() : cache?.dispose()))
					: cache?.clear(),
			);
		});
		// Stop serving before callbacks can reenter. Retirement must win over cancellation
		// by a local store or a port that disconnects as soon as it hears the news.
		const grant = serving;
		serving = null;
		const observer = process.env.NODE_ENV !== 'production' && grant ? inspection(owner) : undefined;
		const previousGeneration = process.env.NODE_ENV !== 'production' ? generation : 0;
		if (process.env.NODE_ENV !== 'production') observer?.revokeHostContexts();
		generation = 0;
		if (grant?.lifetime) {
			const reason = new DataRetiredError();
			reason.cause = 'grant-retired';
			grant.lifetime.abort(reason);
		}
		if (revoke)
			clearing = Promise.all([clearing, ...revoke.map(async (retire) => retire())]).then(() => {});
		const cleared = clearing.catch(() => {});
		// After every erase begun so far: a later sign-out's can settle before an earlier one's.
		signingOut = signingOut.then(() => cleared);
		if (grant) {
			const { account } = grant;
			const after = (unerased.get(account) ?? Promise.resolve()).then(() => cleared);
			unerased.set(account, after);
			void after.then(() => unerased.get(account) === after && unerased.delete(account));
		}
		persistence = null;
		newestSaved.clear();
		renewedAt.clear();
		invalidated.clear();
		erasing.clear();
		erased.clear();
		kept.clear();
		shown.clear();
		cursorSavedAt.clear();
		journaled.clear();
		receipts.clear();
		writing.clear();
		fencedWrites.clear();
		outcomes.clear();
		recovering = false;
		for (const upstream of upstreams.values()) {
			if (process.env.NODE_ENV !== 'production') closedFeed(owner, upstream);
			upstream.abort.abort();
		}
		upstreams.clear();
		reading.clear();
		newest.clear();
		// Report a broken port after the other waiters and transports are released.
		let failure: { error: unknown } | undefined;
		for (const port of replicas) {
			if (leaving.has(port)) continue;
			try {
				sendTo(port, RETIRED);
			} catch (error) {
				// A peer announcement has no local caller to receive a delivery error.
				if (source !== 'peer') failure ??= { error };
			}
		}
		if (process.env.NODE_ENV !== 'production' && inspection(owner))
			for (const port of replicas) client(owner, port, 'disconnected');
		replicas.clear();
		for (const port of heard.keys()) release(port);
		for (const asking of retiring) {
			asking.waiting.length = 0;
			asking.detach();
			if (process.env.NODE_ENV !== 'production' && !asking.abort.signal.aborted)
				dropped(owner, asking);
			asking.abort.abort();
		}
		// No retirement callback may start work through a still-live local grant.
		if (process.env.NODE_ENV !== 'production')
			observer?.emit({ type: 'owner.fence', action: 'retired', generation: previousGeneration });
		if (failure) throw failure.error;
		return clearing;
	}

	function register(port: OwnerPort): void {
		grants.set(port, serving);
		if (closed.has(port)) return;
		replicas.add(port);
		joinedAt.set(port, nextTime());
		watch(port);
		if (process.env.NODE_ENV !== 'production') {
			client(owner, port, 'admitted');
			if (!serving || grants.get(port) !== serving || !replicas.has(port)) return;
		}
		try {
			sendTo(port, { t: 'live' });
		} catch (error) {
			// A failed `live` lets the port retry, but its queued messages must still fail.
			grants.delete(port);
			release(port);
			throw error;
		}
	}

	/** A failed admission leaves the port free to try again after activation. */
	function denyAdmission(port: OwnerPort): void {
		grants.delete(port);
		if (process.env.NODE_ENV !== 'production') client(owner, port, 'denied');
		sendTo(port, RETIRED);
	}

	function checkAccount(
		account: string | undefined,
		accept: () => void,
		deny: () => void,
		prior: Promise<void> | null = null,
	) {
		if (typeof account !== 'string') return Promise.resolve(deny());
		return fence === 'explicit' ? admit(account, prior, accept, deny) : join(account, accept, deny);
	}

	/** Explicit replicas can only join a grant already activated by trusted owner code. */
	async function admit(
		account: string,
		prior: Promise<void> | null,
		accept: () => void,
		deny: () => void,
	): Promise<void> {
		const activation = activating;
		// A retry waits for earlier messages to finish, even if their delivery failed.
		if (prior) await prior;
		let record: FenceRecord | undefined;
		try {
			await activation;
			record = await accountStore!.transact();
		} catch {
			return deny();
		}
		// A fence read can see a newer grant before its broadcast, even on denied admission.
		if (record) announce(record.generation);
		if (
			activation !== activating ||
			!record ||
			record.pending ||
			record.account !== account ||
			announced > record.generation ||
			(bound && (bound.account !== account || bound.generation !== record.generation))
		)
			return deny();
		if (serving && (serving.account !== account || generation !== record.generation))
			await retireAll();
		if (activation !== activating || announced > record.generation) return deny();
		bound ??= { account, generation: record.generation };
		serving ??= explicitGrant(account, record.generation);
		if (process.env.NODE_ENV !== 'production' && generation !== record.generation) {
			const grant = serving;
			inspection(owner)?.emit({
				type: 'owner.fence',
				action: 'recorded',
				generation: record.generation,
			});
			// A synchronous observer can revoke the grant before admission.
			if (activation !== activating || serving !== grant) return deny();
		}
		generation = record.generation;
		accept();
	}

	/** Admit a replica of `account`, signing it in if another account is recorded. */
	function join(account: string, accept: () => void, deny: () => void): Promise<void> {
		if (serving && serving.account !== account) retireAll();
		// An abort listener may already have joined the new account during retirement.
		if (serving?.account !== account)
			serving = { account, ready: decide(account), transport, listen };
		const current = serving;
		return current.ready.then(
			(recorded) => {
				if (serving === current) {
					if (process.env.NODE_ENV !== 'production' && generation !== recorded)
						inspection(owner)?.emit({
							type: 'owner.fence',
							action: 'recorded',
							generation: recorded,
						});
					if (process.env.NODE_ENV !== 'production' && serving !== current) return deny();
					generation = recorded;
					// Another account was signed in while this one was being recorded.
					if (announced > recorded) retireAll();
				}
				if (serving !== current) return deny();
				accept();
			},
			() => {
				// The next replica can try recording the account again.
				if (serving === current) serving = null;
				deny();
			},
		);
	}

	/**
	 * Sign the account out: recorded first, then announced, then every replica
	 * retired. `from` ended its own store when it asked, and hears last, once the
	 * cache is erased, so its `retire()` resolves only then.
	 */
	async function signOut(from?: OwnerPort): Promise<void> {
		const current = serving;
		const signedIn = generation;
		if (from) leaving.add(from);
		while (serving === current) {
			try {
				await (fence ? decide(null, signedIn) : Promise.resolve(0));
				break;
			} catch (error) {
				// A port retries from the tab. A local caller retries only the fence transaction.
				if (from) throw error;
				if (serving !== current) break;
				await new Promise<void>((resolve) => {
					const members = locals!;
					const wake = () => {
						clearHostTimeout(timer);
						members.delete(wake);
						resolve();
					};
					const timer = setHostTimeout(wake, SIGN_OUT_RETRY_MS);
					members.add(wake);
				});
			}
		}
		// Another sign-in retired the account first, and began erasing its cache.
		if (serving !== current) return signingOut;
		if (from) replicas.delete(from);
		try {
			const cleared = retireAll();
			return from ? cleared.catch(() => {}) : cleared;
		} finally {
			// A broken peer can throw after revocation. The caller still left.
			if (process.env.NODE_ENV !== 'production' && from) client(owner, from, 'disconnected');
		}
	}

	/**
	 * Record `account` in one transaction, so two owners
	 * signing in at once take consecutive generations. Signing in the recorded
	 * account keeps its generation. Signing out (`null`) records only if
	 * `signedIn` is still the recorded generation, so a late sign-out never
	 * undoes a newer sign-in.
	 */
	async function decide(account: string | null, signedIn?: number): Promise<number> {
		const record = await accountStore!.transact((current) => {
			if (account === null ? current?.generation !== signedIn : current?.account === account)
				return undefined;
			return { account, generation: (current?.generation ?? 0) + 1 };
		});
		return record?.generation ?? 0;
	}

	function sharedReload(asking: Asking) {
		return asking.after !== undefined && !asking.sole;
	}

	function sharedRead(key: string, message: Extract<ToOwner, { t: 'request' }>) {
		const { receipt, fresh, refreshAfter, after = refreshAfter, invalidated } = message;
		if (receipt) return receipts.get(key);
		const pending = reading.get(key);
		if (after !== undefined && pending) {
			const asking = asked.get(pending)!;
			// The joining tab dates the refresh by its new request ID. An event
			// between the two requests would look older than the value it followed.
			if (refreshAfter !== undefined && asking.at <= beforeFrame) return;
			return asking.after === after && asking.at > after ? pending : undefined;
		}
		if (invalidated !== undefined && pending && asked.get(pending)!.at > invalidated)
			return pending;
		return fresh ? undefined : pending;
	}

	function request(from: OwnerPort, message: Extract<ToOwner, { t: 'request' }>): void {
		const { id, request: payload, receipt, keep } = message;
		const grant = serving!;
		const { transport } = grant;
		if (payload.kind === 'write') {
			// Posting to a port can retire the grant, even before the transport starts.
			const op = payload.operationId!;
			// Answer the old request without sending it or inventing a second outcome for its peers.
			if (fencedWrites.delete(op))
				return post(from, {
					t: 'failed',
					id,
					error: new Error('octane/data: write superseded by receipt lookup or settlement'),
				});
			// Order bundled reads by dispatch even when two writes settle in reverse order.
			const after = tick();
			const write: ToReplica = {
				t: 'write',
				writer: message.writer,
				op,
				name: payload.name,
				raw: payload.input,
				after,
				sentAt: frameTime(),
			};
			if (process.env.NODE_ENV !== 'production') {
				accepted(owner, from, message);
				if (serving !== grant) return;
				tagRequest(owner, write, payload);
			}
			others(from, write);
			if (serving !== grant) return;
			const signal = new AbortController().signal;
			if (process.env.NODE_ENV !== 'production') {
				dispatch(owner, payload, payload, signal);
				if (serving !== grant) return;
			}
			const sent = transport(payload, signal);
			const finish = () => {
				if (writing.get(op) === done) writing.delete(op);
			};
			const done = sent.then(finish, finish);
			if (serving === grant) writing.set(op, done);
			sent.then(
				async (raw) => {
					// Before the reply is validated: a read that starts meanwhile already includes the write.
					const at = tick();
					if (process.env.NODE_ENV !== 'production' && serving === grant)
						settled(owner, payload, raw);
					const reply = await checkWrite(payload.name, raw);
					if (serving !== grant) return;
					if (reply.ok) reading.clear();
					const checked = validated.has(reply);
					const answer: ToReplica = {
						t: 'reply',
						id,
						reply,
						at,
						after,
						reload: null,
						validated: checked,
					};
					if (process.env.NODE_ENV !== 'production') tagRequest(owner, answer, payload);
					post(from, answer);
					if (serving === grant) {
						remember(op, reply.ok, at);
						const outcome: ToReplica = { t: 'outcome', op, reply, at, validated: checked };
						if (process.env.NODE_ENV !== 'production') tagRequest(owner, outcome, payload);
						others(from, outcome);
					}
				},
				(error) => {
					if (process.env.NODE_ENV !== 'production' && serving === grant)
						settled(owner, payload, undefined, error);
					if (serving !== grant) return;
					const failed: ToReplica = { t: 'failed', id, error };
					if (process.env.NODE_ENV !== 'production') tagRequest(owner, failed, payload);
					post(from, failed);
					if (serving === grant) {
						const outcome: ToReplica = { t: 'outcome', op, reply: null };
						if (process.env.NODE_ENV !== 'production') tagRequest(owner, outcome, payload);
						others(from, outcome);
					}
				},
			);
			return;
		}
		if (message.fresh && !receipt) heardThrough(from, id);
		const prior = receipt && fenceWrite((payload.input as { operationId: string })?.operationId);
		/** The key a tab saves the read under. */
		const cacheKey = entryKey(payload.name, payload.input);
		const key = `${payload.kind}\n${cacheKey}`;
		let shared = sharedRead(key, message);
		const joined = !!shared && message.invalidated !== undefined;
		const sharing = process.env.NODE_ENV !== 'production' && !!shared;
		if (!shared) {
			const at = tick();
			if (message.fresh && keep) renewedAt.set(cacheKey, at);
			const after = message.after ?? message.refreshAfter;
			const asking: Asking = {
				cacheKey,
				at,
				clock: frameTime(),
				after,
				sole: after === undefined ? null : from,
				cancelled: undefined,
				waiting: [],
				keep: false,
				abort: new AbortController(),
				detach() {
					done();
					if (receipt && !replied) forget();
				},
				preview: null,
				previewing: Promise.resolve(),
			};
			const show = (value: unknown, validated: boolean) => {
				if (serving !== grant) return;
				asking.preview = { value, validated };
				for (const waiter of asking.waiting) {
					const { port, id } = waiter;
					const preview: ToReplica = { t: 'preview', id, value, validated };
					if (process.env.NODE_ENV !== 'production') tagRequest(owner, preview, asking, waiter);
					post(port, preview);
				}
			};
			const read = outputs.get(payload.name);
			/** Whether the transport answered: an aborted receipt lookup it answered is still the write's outcome. */
			let replied = false;
			const started = (shared = (prior || Promise.resolve())
				.then(() => {
					if (asking.abort.signal.aborted) throw asking.abort.signal.reason;
					if (process.env.NODE_ENV !== 'production') {
						dispatch(owner, asking, payload, asking.abort.signal);
						if (asking.abort.signal.aborted) throw asking.abort.signal.reason;
					}
					const count = (reportData || observe) && payload.kind === 'read';
					try {
						return transport(payload, asking.abort.signal, (raw) => {
							if (!validating || !read || payload.kind !== 'read') return show(raw, false);
							// Only an object can be marked as validated: the tab validates any other value itself.
							asking.previewing = asking.previewing
								.then(() => parsed(read.output, raw))
								.then((value) =>
									typeof value === 'object' && value !== null && survives(value, [value])
										? show(value, true)
										: show(raw, false),
								);
						});
					} finally {
						if (count) readDispatched?.();
					}
				})
				.then((reply) => {
					replied = true;
					if (
						process.env.NODE_ENV !== 'production' &&
						serving === grant &&
						!asking.abort.signal.aborted
					)
						settled(owner, asking, reply);
					return check(payload.name, reply, payload.input);
				}));
			asked.set(started, asking);
			flying.add(asking);
			reading.set(key, started);
			newest.set(key, started);
			const done = (error?: unknown) => {
				flying.delete(asking);
				if (reading.get(key) === started) reading.delete(key);
				if (newest.get(key) === started) newest.delete(key);
				// Detaching also runs done, but only a rejection can still have a waiter.
				if (
					process.env.NODE_ENV !== 'production' &&
					!replied &&
					serving === grant &&
					!asking.abort.signal.aborted &&
					inspection(owner) &&
					(asking.waiting.length || held(asking))
				)
					settled(owner, asking, undefined, error);
			};
			const forget = () => {
				if (receipts.get(key) === started) receipts.delete(key);
			};
			if (receipt) {
				receipts.set(key, started);
				// An answer that is not an outcome is asked for again; the oldest outcomes are forgotten.
				started.then((reply) => (reply.ok ? reading.clear() : forget()), forget);
				if (receipts.size > RECEIPTS) receipts.delete(receipts.keys().next().value!);
			}
			if (payload.kind === 'read') {
				started.then(
					(reply) => {
						if (!reply.ok || serving !== grant) return;
						// Once a refresh is answered, only a save of its value supersedes earlier replies.
						if (renewedAt.get(cacheKey) === at) renewedAt.delete(cacheKey);
						// Kept for the tabs that save it, beside any older reply still waiting.
						const held = kept.get(cacheKey);
						const saves = asking.keep && !receipt && options.persist && (held?.size ?? 0) < KEPT;
						if (saves && (newestSaved.get(cacheKey) ?? 0) < at) {
							if (held) held.set(at, reply.value);
							else kept.set(cacheKey, new Map([[at, reply.value]]));
							if (process.env.NODE_ENV !== 'production')
								inspectKept(owner, 'retained', cacheKey, at);
						}
						// A newer read has replaced this one; its value is the one to share.
						if (newest.get(key) !== started) return;
						// A paused replica still takes peer updates, even after it stopped waiting.
						const value: ToReplica = {
							t: 'value',
							shared: false,
							name: payload.name,
							input: payload.input,
							value: reply.value,
							at,
							clock: asking.clock,
							kept: kept.get(cacheKey)?.has(at) === true,
							validated: validated.has(reply),
						};
						// Encode once per group. Other tabs didn't participate in the shared reload.
						const proven = exactBeside.has(reply);
						if (process.env.NODE_ENV !== 'production') tagRequest(owner, value, asking);
						const send = sender(value, proven);
						const cancelled = sharedReload(asking) && asking.cancelled;
						const peer = cancelled && { ...value, shared: true };
						if (process.env.NODE_ENV !== 'production' && peer) tagRequest(owner, peer, asking);
						const paused = peer && sender(peer, proven);
						for (const port of replicas) {
							if (asking.waiting.some((asker) => asker.port === port)) continue;
							if (paused && cancelled.has(port)) paused(port);
							else send(port);
						}
					},
					() => {},
				);
			}
			started.then(done, done);
		}
		waitForRead(shared, from, message, grant, joined, sharing);
	}

	// Keep reply callbacks out of the transport's scope so each replica's copy
	// of the input and its encoded key can be collected while the read runs.
	function waitForRead(
		shared: Promise<DataReply>,
		from: OwnerPort,
		message: Extract<ToOwner, { t: 'request' }>,
		grant: typeof serving,
		joined: boolean,
		sharing: boolean,
	) {
		const { id, keep } = message;
		const asking = asked.get(shared)!;
		const { at, clock, cacheKey } = asking;
		if (asking.sole && asking.sole !== from) asking.sole = null;
		const waiter = { port: from, id, active: true };
		asking.waiting.push(waiter);
		if (process.env.NODE_ENV !== 'production')
			inspection(owner)?.link(waiter, { correlationId: message.inspection?.correlationId });
		asking.keep ||= !!keep;
		if (process.env.NODE_ENV !== 'production') accepted(owner, from, message, asking, sharing);
		if (asking.preview) {
			const preview: ToReplica = { t: 'preview', id, ...asking.preview };
			if (process.env.NODE_ENV !== 'production') tagRequest(owner, preview, asking, waiter);
			post(from, preview);
		}
		// A reload can cancel and rejoin the same request. Only the new ID needs the reply.
		shared.then(
			(reply) => {
				if (serving !== grant || !waiter.active) return;
				const answer: ToReplica = {
					t: 'reply',
					id,
					reply,
					at,
					clock,
					joined,
					reload: reply.ok && sharedReload(asking) ? cacheKey : null,
					kept: kept.get(cacheKey)?.has(at) === true,
					validated: validated.has(reply),
				};
				if (process.env.NODE_ENV !== 'production') tagRequest(owner, answer, asking, waiter);
				post(from, answer);
			},
			(error) => {
				if (serving === grant && waiter.active) {
					const failed: ToReplica = { t: 'failed', id, error };
					if (process.env.NODE_ENV !== 'production') tagRequest(owner, failed, asking, waiter);
					post(from, failed);
				}
			},
		);
	}

	/** A replica let go of the request it sent as `id`, which ends once no replica waits on it. */
	function cancel(from: OwnerPort, id: number): void {
		for (const asking of flying) {
			const index = asking.waiting.findIndex((member) => member.port === from && member.id === id);
			if (index < 0) continue;
			const waiter = asking.waiting[index]!;
			waiter.active = false;
			asking.waiting.splice(index, 1);
			if (process.env.NODE_ENV !== 'production') dropped(owner, asking, waiter);
			if (asking.after !== undefined) (asking.cancelled ??= new WeakSet()).add(from);
			if (asking.waiting.length === 0 && !held(asking)) {
				asking.detach();
				if (process.env.NODE_ENV !== 'production') dropped(owner, asking);
				asking.abort.abort();
			}
			return;
		}
	}

	function subscribe(
		from: OwnerPort,
		message: Extract<ToOwner, { t: 'listen' }>,
		missedFrame: boolean,
	): void {
		const { id, request: payload, replicaKey, reconnecting } = message;
		const { listen } = serving!;
		if (!listen) {
			const end: ToReplica = {
				t: 'end',
				id,
				error: new Error('octane/data: the owner has no `listen`'),
			};
			if (process.env.NODE_ENV !== 'production')
				inspection(owner)?.link(end, { correlationId: message.inspection?.correlationId });
			sendTo(from, end);
			return;
		}
		const key = entryKey(payload.name, payload.params);
		const upstream = upstreams.get(key);
		const current = upstream ?? {
			members: new Map<OwnerPort, number>(),
			abort: new AbortController(),
			cursor: payload.cursor,
			connecting: true,
		};
		// A resumed port may have been swept. Only later frames follow this subscription.
		heardThrough(from, id);
		current.members.set(from, id);
		if (!upstream) upstreams.set(key, current);
		if (process.env.NODE_ENV !== 'production') {
			const s = inspection(owner);
			if (s) {
				s.feed(current.abort.signal).subscriptions.set(from, message.inspection?.correlationId);
				s.emit({
					type: 'owner.feed',
					action: upstream ? 'joined' : 'opened',
					feedId: s.id(current),
					clientId: s.client(from),
					requestId: id,
					correlationId: message.inspection?.correlationId,
					request: payload,
					reconnecting,
				});
			}
		}
		const { cursor } = current;
		const gap = missedFrame || (payload.cursor !== null && payload.cursor !== cursor);
		if (!current.connecting) {
			const frame: ToReplica = {
				t: 'frame',
				id,
				frame: cursor === null ? { gap } : { cursor, gap },
			};
			if (process.env.NODE_ENV !== 'production') tagFeed(owner, frame, current, from);
			sendTo(from, frame);
			return;
		}
		// A shared source can stay silent. Refresh a returning tab without declaring it live.
		if (gap || (upstream && reconnecting)) {
			const frame: ToReplica = {
				t: 'frame',
				id,
				frame: { gap: true },
				connecting: replicaKey ?? key,
				resumed: payload.cursor !== null && cursor !== null,
			};
			if (process.env.NODE_ENV !== 'production') tagFeed(owner, frame, current, from);
			sendTo(from, frame);
		}
		if (upstream || current.abort.signal.aborted) return;
		void (async () => {
			let error: unknown;
			try {
				const arrival = frameArrival(current.abort.signal, () => {
					beforeFrame = lastStart;
					reloads.readers++;
					return {
						receivedAt: frameTime(),
						ordinal: ++frameOrdinal,
						before: reloads,
						feedAt: nextTime(),
					};
				});
				if (process.env.NODE_ENV !== 'production') {
					const s = inspection(owner);
					if (s) {
						const feedId = s.id(current);
						s.link(current.abort.signal, { feedId });
						s.emit({ type: 'owner.feed', action: 'dispatch', feedId, request: payload });
						if (current.abort.signal.aborted) return;
					}
				}
				for await (const raw of listen(payload, current.abort.signal)) {
					if (current.abort.signal.aborted) return;
					// Validated in order: the next frame waits for this one.
					const { receivedAt, ordinal, before, feedAt } = arrival(raw);
					let frameId: string | undefined;
					if (process.env.NODE_ENV !== 'production') {
						frameId = arrivingFrame(current.abort.signal, raw);
						const s = inspection(owner);
						if (s) {
							frameId ??= s.nextId();
							s.emit({
								type: 'owner.frame',
								feedId: s.id(current),
								frameId,
								frame: raw,
								receivedAt,
								ordinal,
							});
						}
					}
					let frame: FeedFrame;
					try {
						frame = await checkFrame(payload.name, raw);
					} finally {
						before.readers--;
					}
					if (current.abort.signal.aborted) return;
					if (frame.cursor !== undefined) current.cursor = frame.cursor;
					const checked = validated.has(frame);
					const opened =
						current.connecting && frame.cursor === undefined && current.cursor !== null
							? { ...frame, cursor: current.cursor }
							: frame;
					current.connecting = false;
					if (pendingFeeds.size && (frame.gap || 'event' in frame)) {
						for (const pending of pendingFeeds.values())
							if (pending.key === key) pending.missed = true;
					}
					const after = options.persist && 'event' in frame ? tick() : lastStart;
					for (const [port, member] of current.members) {
						const update: ToReplica = {
							t: 'frame',
							id: member,
							frame: opened,
							validated: checked,
							after,
							receivedAt,
							ordinal,
							feedAt,
							through: before.ids.get(port) ?? 0,
							pulled: pulledFrames.has(raw),
						};
						if (process.env.NODE_ENV !== 'production')
							tagFeed(owner, update, current, port, frameId);
						post(port, update);
					}
				}
			} catch (cause) {
				error = cause;
			}
			if (current.abort.signal.aborted) return;
			upstreams.delete(key);
			if (process.env.NODE_ENV !== 'production') {
				const s = inspection(owner);
				if (s) s.emit({ type: 'owner.feed', action: 'ended', feedId: s.id(current), error });
			}
			// Each replica's feed connects again, and the first to do so opens a new upstream.
			for (const [port, id] of current.members) {
				const end: ToReplica = { t: 'end', id, error };
				if (process.env.NODE_ENV !== 'production') tagFeed(owner, end, current, port);
				post(port, end);
			}
		})();
	}

	function unsubscribe(from: OwnerPort, id: number): void {
		for (const [key, upstream] of upstreams) {
			if (upstream.members.get(from) !== id) continue;
			upstream.members.delete(from);
			if (process.env.NODE_ENV !== 'production') left(owner, upstream, from, id);
			if (upstream.members.size === 0 && !held(upstream)) {
				upstreams.delete(key);
				if (process.env.NODE_ENV !== 'production') closedFeed(owner, upstream);
				upstream.abort.abort();
			}
		}
	}

	let activating: Promise<void> = Promise.resolve();
	/** The grant being served, and the cache this owner opened for it. */
	const servedGrant = () => serving && { account: serving.account, generation, cache: persistence };
	const owner: DataOwner = {
		activate(account) {
			if (fence !== 'explicit')
				return Promise.reject(new Error('octane/data: activate requires an explicit fence'));
			const settled = activating.catch(() => {});
			let record!: (recorded: boolean) => void;
			const recorded = new Promise<boolean>((resolve) => (record = resolve));
			const activation = settled.then(async () => {
				let previous: string | null = null;
				let pending: FenceRecord | undefined;
				try {
					pending = await accountStore!.transact((current) => {
						previous = current?.account ?? null;
						return { account, generation: (current?.generation ?? 0) + 1, pending: true };
					});
				} finally {
					record(pending !== undefined);
				}
				const next = pending!.generation;
				// A superseded activation must not adopt the winner as a fresh owner.
				bound = { account, generation: next };
				announced = Math.max(announced, next);
				try {
					// An earlier activation may have signed in since this call retired the grant.
					const chained = servedGrant();
					if (chained) await retireAll();
					await retiring;
					const last = chained ?? replaced;
					const prior = last?.cache && last.account === previous && last.generation === next - 1;
					if (previous && options.persist && !prior) {
						await createPersistence(
							persistOptions(options.persist(previous), next - 1),
							() => undefined,
							() => false,
						).clear();
					}
					await accountStore!.transact((current) => {
						if (current?.account !== account || current.generation !== next || !current.pending)
							throw new DataRetiredError();
						return { account, generation: next };
					});
					if (announced > next) throw new DataRetiredError();
					generation = next;
					serving = account === null ? null : explicitGrant(account, next);
					if (process.env.NODE_ENV !== 'production')
						inspection(owner)?.emit({ type: 'owner.fence', action: 'activated', generation });
				} catch (error) {
					await decide(null, next);
					throw error;
				}
			});
			// The next activation follows this one, and must not start while the retirement begun
			// here still runs, even when this one fails first.
			activating = activation.catch(async (error) => {
				await retiring.catch(() => {});
				throw error;
			});
			// The host can switch its transport to the next account as it calls this, while a
			// port's or a local replica's queue is still draining: retire the grant now. This
			// owner's cache of it is erased once the next grant is recorded as pending.
			const replaced = servedGrant();
			const retiring = new Promise<void>((resolve) =>
				resolve(serving || locals?.size ? retireAll(undefined, recorded) : undefined),
			);
			retiring.catch(() => {});
			return activating;
		},
		disconnect(port) {
			if (closed.has(port)) return;
			closed.add(port);
			// A peer that missed heartbeats can have work queued before it rejoins replicas.
			if (fence && serving && grants.get(port) === serving) {
				for (const [peer, requests] of queued) {
					if (peer === port || grants.get(peer) !== serving) continue;
					for (const [tail, message] of requests) {
						if (message.t === 'listen') {
							const { name, params } = message.request;
							const upstream = upstreams.get(entryKey(name, params));
							if (!upstream || (!upstream.members.has(port) && !held(upstream))) continue;
							joining.set(tail, upstream);
						} else {
							const { kind, name, input } = message.request;
							const shared = sharedRead(`${kind}\n${entryKey(name, input)}`, message);
							const asking = shared && asked.get(shared);
							if (
								!asking ||
								(!asking.waiting.some((member) => member.port === port) && !held(asking))
							)
								continue;
							joining.set(tail, asking);
						}
					}
				}
			}
			release(port);
		},
		connect(port) {
			if (closed.has(port)) return;
			/** A replica is served once its build matches and its account is recorded, in the order it asked. */
			let joined: Promise<void> | null = null;
			const handle = (message: ToOwner, missedFrame = false) => {
				if (refused.has(port)) return sendTo(port, REFUSED);
				if (!serving || grants.get(port) !== serving) {
					// A tab asking again to sign out hears once the cache is erased, as it did first.
					const tell = () => sendTo(port, RETIRED);
					return message.t === 'retire' ? void signingOut.then(tell, tell) : tell();
				}
				if (replicas.has(port)) heard.set(port, hostDateNow());
				else if (closed.has(port)) {
					// Keep changes already received in order, but start no work for a missing reader.
					if (
						message.t === 'listen' ||
						(message.t === 'request' && message.request.kind !== 'write')
					)
						return;
				} else {
					replicas.add(port);
					watch(port);
					if (process.env.NODE_ENV !== 'production') client(owner, port, 'resumed');
				}
				if (process.env.NODE_ENV !== 'production') {
					const s = inspection(owner);
					if (s) {
						const grant = serving;
						if (!grant || grants.get(port) !== grant) return;
						receiveCache(s, port, message);
						if (serving !== grant) return;
					}
				}
				if (message.t === 'request') request(port, message);
				else if (message.t === 'invalidate')
					post(port, { t: 'invalidated', id: message.id, at: lastStart, oldest: oldest() });
				else if (message.t === 'cancel') cancel(port, message.id);
				else if (message.t === 'listen') subscribe(port, message, missedFrame);
				else if (message.t === 'unlisten') unsubscribe(port, message.id);
				else if (message.t === 'disconnect' || (message.t === 'retire' && fence === 'explicit')) {
					grants.set(port, null);
					if (!closed.has(port)) release(port);
					if (message.t === 'retire') sendTo(port, RETIRED);
				} else if (message.t === 'retire') {
					const tell = () => (leaving.delete(port), sendTo(port, RETIRED));
					void signOut(port).then(tell);
				} else if (message.t === 'ping') {
					sendTo(
						port,
						message.progress ? { t: 'live', at: lastStart, oldest: oldest() } : { t: 'live' },
					);
					for (const op of message.unsettled ?? []) {
						const outcome = outcomes.get(op);
						if (outcome) post(port, outcome);
					}
				} else if (message.t === 'persist') {
					const current = serving;
					const erasing = unerased.get(current.account);
					// A save can outlive the port, but never the grant it came from.
					if (erasing) void erasing.then(() => serving === current && persist(port, message));
					else persist(port, message);
				} else if (message.t !== 'hello') {
					if (message.t === 'settle') {
						if (message.confirmed) reading.clear();
						fenceWrite(message.op);
						// The server's own answer stands.
						if (!outcomes.has(message.op)) remember(message.op, message.confirmed, nextTime());
					}
					if (process.env.NODE_ENV !== 'production' && message.t === 'offer') {
						const s = inspection(owner);
						if (s) {
							const { inspection: metadata, ...offer } = message;
							s.link(offer, {
								correlationId: metadata?.correlationId,
								originClientId: s.client(port),
							});
							return others(port, offer);
						}
					}
					others(port, message);
				}
			};
			port.addEventListener('message', ({ data }) => {
				if (closed.has(port)) return;
				const message = data as ToOwner;
				if (message.t === 'hello') {
					const grant = grants.get(port);
					if (grant && grant === serving) {
						// A failed reply can stall this port. Only the same sign-in can retry it.
						if (joined && message.account === grant.account && message.identity === identity)
							joined = joined.catch(() => {
								if (serving === grant && grants.get(port) === grant) sendTo(port, { t: 'live' });
							});
						return;
					}
					// Only a new host activation can admit the same port again, after its old messages.
					if (grant === null || (grant && fence !== 'explicit')) return;
					grants.set(port, null);
					if (joined) joined = joined.catch(() => {});
					if (message.text) readsText.add(port);
					// An unapproved account must not choose the build for later replicas.
					if (fence !== 'explicit' && !acceptsBuild(message.identity))
						joined = Promise.resolve(refuse(port));
					else if (fence) {
						// Retiring the old account can reenter or throw. Until join returns,
						// no edit can queue behind a previous attempt.
						const prior = joined;
						joined = null;
						try {
							joined = checkAccount(
								message.account,
								() => (acceptsBuild(message.identity) ? register(port) : refuse(port)),
								() => denyAdmission(port),
								prior,
							);
						} catch (error) {
							grants.delete(port);
							throw error;
						}
					} else if (serving) register(port);
				} else if (joined) {
					const finish = () => {
						const requests = queued.get(port);
						if (requests?.delete(tail) && !requests.size) queued.delete(port);
						pendingFeeds.delete(tail);
						if (joining.delete(tail)) release();
					};
					const tail = joined.then(
						() => {
							try {
								handle(message, pendingFeeds.get(tail)?.missed);
							} finally {
								finish();
							}
						},
						(error) => {
							finish();
							throw error;
						},
					);
					joined = tail;
					if (
						message.t === 'listen' ||
						(message.t === 'request' && message.request.kind !== 'write')
					) {
						let requests = queued.get(port);
						if (!requests) queued.set(port, (requests = new Map()));
						requests.set(tail, message);
						if (message.t === 'listen') {
							const { name, params } = message.request;
							pendingFeeds.set(tail, { key: entryKey(name, params), missed: false });
						}
					}
				} else handle(message);
			});
			port.start?.();
		},
	};
	if (process.env.NODE_ENV !== 'production') {
		registerInspection(
			owner,
			(s) => {
				// The retirement event precedes clearing these collections. A tool
				// resampling from that callback must not rebind the old signals.
				if (!serving)
					return {
						kind: 'owner',
						fenced: !!fence,
						persist: !!options.persist,
						clients: [],
						flights: [],
						feeds: [],
						kept: [],
					};
				const joinable = new Set<Asking>();
				for (const pending of reading.values()) joinable.add(asked.get(pending)!);
				for (const pending of receipts.values()) joinable.add(asked.get(pending)!);
				const member = (port: OwnerPort, requestId: number) => ({
					clientId: s.client(port),
					requestId,
				});
				return {
					kind: 'owner',
					fenced: !!fence,
					persist: !!options.persist,
					clients: Array.from(replicas, (port) => s.client(port)),
					flights: Array.from(flying, (asking) => {
						const operationId = s.id(asking);
						s.link(asking.abort.signal, { operationId });
						return {
							operationId,
							key: asking.cacheKey,
							...inspectKey(asking.cacheKey),
							start: asking.at,
							joinable: joinable.has(asking),
							preview: asking.preview?.value,
							members: asking.waiting.map(({ port, id }) => member(port, id)),
						};
					}),
					feeds: Array.from(upstreams, ([key, feed]) => {
						const feedId = s.id(feed);
						s.link(feed.abort.signal, { feedId });
						const { name, input } = inspectKey(key);
						return {
							feedId,
							name,
							params: input,
							connecting: feed.connecting,
							cursor: feed.cursor,
							members: Array.from(feed.members, ([port, id]) => member(port, id)),
						};
					}),
					kept: Array.from(kept, ([key, held]) => ({
						key,
						...inspectKey(key),
						values: Array.from(held, ([at, value]) => ({ at, value })),
					})),
				};
			},
			(port) => serving !== null && grants.get(port) === serving && replicas.has(port),
		);
	}
	localOwners.set(owner, (account, signal, persist, accept, retire) => {
		const register = () => {
			if (signal.aborted) return;
			const admitted = generation;
			const { transport, listen } = serving!;
			const members = (locals ??= new Set());
			members.add(retire);
			signal.addEventListener('abort', () => members.delete(retire), { once: true });
			accept({
				readDispatched,
				transport,
				listen,
				persist: persist && persistOptions(persist, generation),
				signOut: fence === 'explicit' ? undefined : signOut,
				confirm: accountStore
					? async () => {
							const record = await accountStore.transact();
							if (fence === 'explicit' && record) announce(record.generation);
							return (
								record?.generation === admitted && record.account === account && !record.pending
							);
						}
					: undefined,
			});
		};
		if (!fence) return serving ? register() : retire();
		return checkAccount(account, register, retire);
	});
	return owner;
}

/** Any contract a replica's app uses: reads and views, writes, and feeds. */
type Contract = Read<any, any> | Write<any, any> | Feed<any, any>;

/**
 * Whether two builds can share an owner: the name, kind, `version` and output
 * schema shape of each contract they use, as the persistent cache compares a
 * saved value with its read. `octane/data/manifest` exports it as `identity`.
 */
export function contractIdentity(contracts: ReadonlyArray<Contract>): string {
	return contracts
		.map((contract) =>
			contract.kind === 'read'
				? `read ${contract.name} ${contract.version} ${shape(contract)}`
				: contract.kind === 'write'
					? `write ${contract.name} ${contract.version} ${contract.output ? `output ${schemaShape(contract.output)}` : 'none'}`
					: `feed ${contract.name} ${contract.version} ${schemaShape(contract.event)}`,
		)
		.sort()
		.join('\n');
}

export interface DataReplica extends DataStore {
	/**
	 * Replace a lost connection in the same session. Verify the new port and
	 * bind it with `createOwnerPort` for the original account. The latest call
	 * wins. Reads and feeds resume on admission; writes are never replayed.
	 */
	reconnect(next: Promise<OwnerPort>): void;
}

/**
 * Show the seed and optimistic edits immediately. A promised connection holds
 * work until the owner admits this account. Only verified local use or worker
 * loss can open a fallback owner. A rejected connection or admission retires
 * the replica.
 */
export function createReplica(
	owner: OwnerPort | null | Promise<OwnerPort | null>,
	options: Omit<DataStoreOptions, 'transport' | 'listen'> & {
		/** @internal */
		readonly [onDataEvent]?:
			((event: 'owner_local_requested' | 'replica_live') => void) | undefined;
		readonly contracts: ReadonlyArray<Contract>;
		readonly account?: string | undefined;
		/** Call `reconnect` synchronously to replace an unresponsive app-supplied port. */
		readonly onOwnerLost?: (() => void) | undefined;
		/** The signal aborts when this replica ends, including failed setup or admission. */
		readonly fallbackOwner?: ((signal: AbortSignal) => DataOwner | Promise<DataOwner>) | undefined;
	},
): DataReplica {
	const direct = owner !== null && 'postMessage' in owner;
	const {
		contracts,
		account: requested = direct ? opened.get(owner)?.account : undefined,
		fallbackOwner,
		onOwnerLost,
		[onDataEvent]: observe,
		...local
	} = options;
	let account = requested;
	let appBound = false;
	let grant: LocalGrant | undefined;
	let suspended: LocalGrant | undefined;
	/** Undefined during verification, null for local use. A port still needs to accept us. */
	let port: OwnerPort | null | undefined;
	let opening: Promise<OwnerPort | null> | undefined;
	let writes = new AbortController();
	let waiting: Set<Offer | Extract<ToOwner, { t: 'settle' }> | (() => void)> | undefined;
	// Acceptance can notify subscribers before the queue drains.
	let admission: 'pending' | 'handoff' | undefined;
	let paused = false;
	let next = 0;
	let invalidation = 0;
	let checking = 0;
	let progress = false;
	let validatingPeers = 0;
	/** Requests the owner has not answered, so a new owner can be asked again. */
	const replies = new Map<
		number,
		{
			readonly request: DataRequest;
			readonly fresh: boolean;
			readonly signal: AbortSignal;
			readonly preview: ((value: unknown) => void) | undefined;
			resolve(reply: DataReply): void;
			reject(error: unknown): void;
		}
	>();
	type FrameMessage = Extract<ToReplica, { t: 'frame' }>;
	const feeds = new Map<
		number,
		{ push(message: FrameMessage, receipt?: DataLinks): void; end(error?: unknown): void }
	>();
	/** Other tabs' writes this tab shows and has not seen settle. */
	const followed = new Set<string>();
	let writer: string | undefined;
	const send = (message: ToOwner) => {
		if (process.env.NODE_ENV !== 'production' && message.t === 'offer' && port) {
			const s = inspection(store);
			if (s) {
				const correlationId = s.nextId();
				port.postMessage({ ...message, inspection: { correlationId } });
				const { name, input, value, at } = message;
				s.emit({
					type: 'replica.offer',
					name,
					input,
					value,
					at,
					clientId: s.clientId,
					correlationId,
				});
				return;
			}
		}
		port?.postMessage(message);
	};
	/**
	 * The reads this replica asked for most recently, by wire key: asking again
	 * is a reload. Bounded, so a long session paging through views keeps only
	 * the recent ones; a forgotten key's reload may share an in-flight request.
	 */
	const askedFor = new Set<string>();

	const receiptName = local.persist?.journal?.receipt.name;
	/** The reads whose values this tab saves as loaded; a view saves its rows, not its reply. */
	const saved = new Set<string>();
	if (local.persist) {
		for (const contract of contracts)
			if (contract.kind === 'read' && contract.persist && !('view' in contract))
				saved.add(contract.name);
	}
	/**
	 * Values the owner kept its own copy of, with when their request started: one
	 * still held unchanged when it is saved is not sent back.
	 */
	let kept = new WeakMap<object, number>();
	const ownerKept = (value: unknown, at: number) => {
		if (typeof value === 'object' && value !== null) kept.set(value, at);
	};
	/** Only a write's caller needs to know that it never left the tab: a read rejects with `error`. */
	const unsent = (error: unknown, request?: DataRequest) =>
		request?.kind === 'write' ? new UnsentError(error) : error;
	/** Ask the owner to make `request`, and let go of it when `signal` aborts. */
	const ask = (
		request: DataRequest,
		fresh: boolean,
		signal: AbortSignal,
		preview?: (value: unknown) => void,
	) =>
		new Promise<DataReply>((resolve, reject) => {
			if (signal.aborted) return reject(signal.reason);
			const id = ++next;
			const refresh = refreshes.get(signal);
			replies.set(id, { request, fresh, signal, preview, resolve, reject });
			let announcing = false;
			signal.addEventListener(
				'abort',
				() => {
					// Unless it was answered, or asked again of another owner under a new ID.
					if (!replies.delete(id)) return;
					if (process.env.NODE_ENV !== 'production') {
						cancelled(store, signal, id);
						if (announcing) return reject(signal.reason);
					}
					// The request settles whatever the port does: the cancel is only a courtesy.
					try {
						send({ t: 'cancel', id });
					} catch {}
					reject(signal.reason);
				},
				{ once: true },
			);
			const receipt = request.kind === 'read' && request.name === receiptName;
			const saves = request.kind === 'read' && saved.has(request.name);
			try {
				const after = requestTimes.get(signal);
				const invalidated = !fresh ? invalidatedReads.get(signal) : undefined;
				const message: ToOwner = {
					t: 'request',
					id,
					request,
					// Older owners still honor fresh without understanding the marker.
					fresh: fresh || after !== undefined || !!invalidated,
					invalidated: invalidated === Infinity ? undefined : invalidated,
					receipt,
					keep: saves,
					after: refresh || after === Infinity ? undefined : after,
					refreshAfter: refresh && after !== Infinity ? after : undefined,
				} satisfies ToOwner;
				if (request.kind === 'write') message.writer = writer ??= crypto.randomUUID();
				if (process.env.NODE_ENV !== 'production') {
					const s = inspection(store);
					if (s) {
						const links = sending(s, inner.retired, signal, request, id);
						const correlationId = s.nextId();
						message.inspection = { correlationId };
						if (signal !== inner.retired) s.link(signal, { correlationId });
						else s.link(deferredLookups?.get(request) ?? request, { ...links, correlationId });
						// A disposal inside the listener rejects the queue before the
						// port has received this request. It cannot have committed.
						const pending = replies.get(id)!;
						if (request.kind === 'write')
							pending.reject = (error) => reject(unsent(error, request));
						announcing = true;
						s.emit({
							...links,
							correlationId,
							type: 'replica.request',
							request,
							fresh: message.fresh,
							receipt,
						});
						announcing = false;
						if (!replies.has(id)) return;
						pending.reject = reject;
					}
				}
				send(message);
				if (refresh) refresh.order.id = id;
			} catch (error) {
				// A throw proves this write was never sent, even if reconnect took it.
				if (replies.delete(id) || (opening && request.kind === 'write')) {
					if (process.env.NODE_ENV !== 'production') {
						const s = inspection(store);
						s?.emit({ ...s.links(signal), type: 'replica.unsent', requestId: id, error });
					}
					throw unsent(error, request);
				}
			}
		});

	// Defer requests once they reach the transport or listener. The store still
	// owns validation, per-record ordering, the journal and cursor restoration.
	function defer<T>(
		signal: AbortSignal,
		start: () => Promise<T>,
		request?: DataRequest,
	): Promise<T> {
		return new Promise((resolve, reject) => {
			if (signal.aborted) return reject(signal.reason);
			const cancel = () => {
				waiting!.delete(run);
				if (process.env.NODE_ENV !== 'production') cancelled(store, signal);
				reject(signal.reason);
			};
			const run = () => {
				signal.removeEventListener('abort', cancel);
				if (ending) return reject(unsent(new DataRetiredError(), request));
				try {
					resolve(start());
				} catch (error) {
					reject(error);
				}
			};
			waiting!.add(run);
			signal.addEventListener('abort', cancel, { once: true });
		});
	}

	function drain() {
		if (!waiting) return;
		let failure: { error: unknown } | undefined;
		for (const item of waiting) {
			if (!ending && (paused || (!port && !grant))) break;
			waiting.delete(item);
			if (typeof item === 'function') item();
			else if (!ending && port) {
				try {
					send(item);
				} catch (error) {
					// A failed offer must not strand later requests.
					if ((error as Error | null)?.name !== 'DataCloneError') failure ??= { error };
				}
			}
		}
		// A synchronous port can start another admission in the last send.
		if (!waiting?.size && (ending || (!suspended && admission !== 'pending'))) waiting = undefined;
		return failure;
	}

	const localTransport: Transport = (request, signal, preview) => {
		const active = grant;
		if (process.env.NODE_ENV !== 'production') {
			const s = inspection(store);
			s?.emit({ ...sending(s, inner.retired, signal, request), type: 'replica.local', request });
		}
		// The same dispatch boundary applies to queued and direct work in every build.
		if (store.retired || !active || active !== grant)
			return Promise.reject(unsent(new DataRetiredError(), request));
		if (signal.aborted) return Promise.reject(unsent(signal.reason, request));
		const read = request.kind === 'read';
		try {
			return active.transport(request, signal, preview);
		} finally {
			if (read) active.readDispatched?.();
		}
	};
	// A queued request can resume on a verified local grant instead of a port.
	const viaCurrentOwner: typeof ask = (request, fresh, signal, preview) =>
		port ? ask(request, fresh, signal, preview) : localTransport(request, signal, preview);
	const transport: Transport = (request, signal, preview) => {
		if (!waiting && !port) {
			if (request.kind === 'read' && signal.aborted) return Promise.reject(signal.reason);
			return localTransport(request, signal, preview);
		}
		let fresh = false;
		if (request.kind !== 'write') {
			const key = `${request.kind}\n${entryKey(request.name, request.input)}`;
			fresh = askedFor.delete(key) || refreshes.has(signal);
			askedFor.add(key);
			if (askedFor.size > 512) askedFor.delete(askedFor.values().next().value!);
		}
		if (waiting) {
			let copy: DataRequest;
			try {
				copy = structuredClone(request);
				if (process.env.NODE_ENV !== 'production' && signal === inner.retired && inspection(store))
					(deferredLookups ??= new WeakMap()).set(copy, request);
			} catch (error) {
				throw unsent(error, request);
			}
			return defer(
				request.kind === 'write' ? AbortSignal.any([signal, writes.signal]) : signal,
				() => viaCurrentOwner(copy, fresh, signal, preview),
				request,
			);
		}
		return ask(request, fresh, signal, preview);
	};

	const localFeedKey = ({ name, params }: FeedRequest) =>
		params === undefined ? undefined : entryKey(name, params);
	const viaOwner = (
		request: FeedRequest,
		signal: AbortSignal,
		replicaKey = localFeedKey(request),
	): AsyncIterable<FeedFrame> => ({
		async *[Symbol.asyncIterator]() {
			const source = port;
			const id = ++next;
			const queue: FeedFrame[] = [];
			// Pending frame IDs follow the delivery queue across tooling restarts.
			let deliveries: (DataLinks | undefined)[] | undefined;
			let wake = () => {};
			let done = false;
			let failure: unknown;
			feeds.set(id, {
				push(message, receipt) {
					// A tool can restart inside the receipt callback itself.
					if (process.env.NODE_ENV !== 'production' && receipt)
						(deliveries ??= [])[queue.length] = receipt;
					queue.push(message.frame);
					wake();
				},
				end(error) {
					done = true;
					failure = error;
					wake();
				},
			});
			const stop = () => ((done = true), wake());
			signal.addEventListener('abort', stop, { once: true });
			const reconnecting =
				request.cursor === null &&
				replicaFeed(store, replicaKey ?? entryKey(request.name, request.params))
					?.refreshOnReconnect === true;
			const message: ToOwner = { t: 'listen', id, request, replicaKey, reconnecting };
			if (process.env.NODE_ENV !== 'production') {
				const s = inspection(store);
				if (s) {
					const correlationId = s.nextId();
					message.inspection = { correlationId };
					s.link(signal, { clientId: s.clientId, requestId: id, correlationId });
					// A replica can be observed before, or without, its owner.
					s.link(feeds.get(id)!, { correlationId });
					s.emit({ ...s.links(signal), type: 'replica.listen', request, reconnecting });
					if (signal.aborted || store.retired) {
						feeds.delete(id);
						signal.removeEventListener('abort', stop);
						return;
					}
				}
			}
			send(message);
			try {
				while (true) {
					if (queue.length > 0) {
						if (process.env.NODE_ENV !== 'production') {
							const delivery = deliveries?.shift();
							if (delivery) frameDeliveries.set(signal, delivery);
							else frameDeliveries.delete(signal);
						}
						yield queue.shift()!;
					} else if (done) {
						if (failure !== undefined) throw failure;
						return;
					} else await new Promise<void>((resolve) => (wake = resolve));
				}
			} finally {
				feeds.delete(id);
				signal.removeEventListener('abort', stop);
				if (process.env.NODE_ENV !== 'production') {
					const s = inspection(store);
					s?.emit({ ...s.links(signal), type: 'replica.unlisten', request, requestId: id });
				}
				if (port === source) send({ t: 'unlisten', id });
			}
		},
	});
	// The account's cache and journal belong to the owner: this tab forwards its persistence
	// calls there, and keeps its own only once it is a local store.
	let decide!: (shared: boolean) => void;
	let served = new Promise<boolean>((resolve) => (decide = resolve));
	interface PersistCall {
		readonly op: PersistOp;
		readonly args: readonly unknown[];
		resolve(value: any): void;
		reject(error: unknown): void;
		failed: boolean;
	}
	const asked = new Map<number, PersistCall>();
	let own: Persistence | null = null;
	let ending: 'dispose' | 'retire' | 'retry' | undefined;
	let collect!: Parameters<PersistenceFactory>[0];
	let inUse!: Parameters<PersistenceFactory>[1];
	const ownPersistence = () =>
		(own ??= createPersistence((grant ?? suspended)!.persist!, collect, inUse));
	// A skipped erase must not tell the caller that the durable copy is gone.
	const skipped = (op: PersistOp) => (op === 'forget' ? ERASE_SKIPPED : nothing(op));
	// A task queued by the last owner can run before its replacement admits this tab.
	const canForward = () => port && (admission !== 'pending' || !!ending);
	// Once this tab signs out, it asks the owner only to clear the account's cache.
	const persistAsk = (
		op: PersistOp,
		args: readonly unknown[],
		retry?: PersistCall,
		write = op === 'journal' ? writes.signal : undefined,
	): Promise<any> =>
		served.then(() =>
			ending === 'dispose' || (ending && op !== 'clear') || retry?.failed || write?.aborted
				? skipped(op)
				: canForward()
					? new Promise((resolve, reject) => {
							const id = ++next;
							const call = { op, args, resolve, reject, failed: false };
							asked.set(id, call);
							try {
								send({ t: 'persist', id, op, args });
							} catch (error) {
								asked.delete(id);
								// A synchronous owner loss may already have scheduled its retry.
								call.failed = true;
								throw error;
							}
						})
					: grant || (suspended && op === 'clear')
						? (ownPersistence() as any)[op](...args)
						: persistAsk(op, args, retry, write),
		);
	const persistTell = (op: PersistOp, args: readonly unknown[]) =>
		void served.then(() => {
			if (!ending)
				canForward()
					? send({ t: 'persist', id: 0, op, args })
					: grant
						? (ownPersistence() as any)[op](...args)
						: persistTell(op, args);
		});
	const marked = new Set<string>();
	/** Send what changed once per host task, as a local store saves once per task. */
	const flush = () => {
		if (ending) return (marked.clear(), released.clear());
		saveMarked();
	};
	function saveMarked() {
		const keys = [...marked];
		marked.clear();
		for (const key of keys) {
			// A send can replace the port even partway through the batch.
			if (!canForward()) {
				if (grant) ownPersistence().mark(key, released.has(key) ? collect(key) : undefined);
				else if (!ending) {
					if (!marked.size) void served.then(flush);
					marked.add(key);
				}
				continue;
			}
			const saving = collect(key);
			if (saving === undefined) continue;
			const value = saving?.stored.value;
			const at = typeof value === 'object' && value !== null ? kept.get(value) : undefined;
			if (at === undefined || at !== saving!.requestedAt) {
				send({ t: 'persist', id: 0, op: 'save', args: [key, saving] });
				continue;
			}
			// The owner kept this very value: say it validated, in place of cloning it back.
			kept.delete(value as object);
			const unchanged = { ...saving, stored: { ...saving!.stored, value: undefined } };
			send({ t: 'persist', id: 0, op: 'save', args: [key, unchanged, true] });
		}
	}
	/** Marked values collected before their reads were evicted, for the next flush. */
	const released = new SaveQueue();
	/** Send nothing for a value erased or replaced: a later deletion could remove another tab's. */
	function drop(key: string): void {
		marked.delete(key);
		released.delete(key);
	}
	const forwarded: PersistenceFactory = (collectSaving, keyInUse) => {
		collect = (key) => {
			if (!released.has(key)) return collectSaving(key);
			const saving = released.value(key);
			released.delete(key);
			return saving;
		};
		inUse = keyInUse;
		return {
			restore(key, read) {
				// The owner first orders this tab's own save against the other tabs'.
				if (released.has(key)) void served.then(flush);
				return persistAsk('restore', [key, read]);
			},
			mark(key) {
				if (ending) return;
				if (marked.size === 0) void served.then(() => postHostTask(flush));
				marked.add(key);
				released.delete(key);
			},
			release(key) {
				if (marked.has(key)) released.collect(key, collectSaving(key));
				else own?.release(key);
			},
			discard(key, revision, value) {
				if (revision === undefined && !released.holds(key, value)) drop(key);
				persistTell('discard', [key, revision, value]);
			},
			journal: (write) => persistAsk('journal', [write]),
			unjournal: (id) => persistTell('unjournal', [id]),
			recover: () => persistAsk('recover', []),
			invalidated(tags, at) {
				released.invalidate(tags, at);
				// Disposal can disconnect the port or close the local cache in this same turn.
				if (ending) return;
				try {
					if (grant) ownPersistence().invalidated(tags, at);
					else if (port && accepted)
						send({ t: 'persist', id: 0, op: 'invalidated', args: [tags, at] });
					else persistTell('invalidated', [tags, at]);
				} catch (error) {
					// A failed send must not skip invalidation of the replica's live reads.
					reportPendingError(error);
				}
			},
			// A new owner cannot tell how old the reads this tab brings are.
			cursor: (key) => persistAsk('cursor', [key, previousOwner > 0]),
			keepCursor: (key, cursor) => persistTell('keepCursor', [key, cursor]),
			async forget(key) {
				drop(key);
				const result = await persistAsk('forget', [key]);
				if (result instanceof Error) throw result;
				if (result === ERASE_SKIPPED)
					throw store.retired
						? new DataRetiredError()
						: new Error('octane/data: could not erase saved read');
			},
			dispose: () => own?.dispose() ?? Promise.resolve(),
			clear: () => persistAsk('clear', []),
		};
	};

	const listen: Listener = (request, signal) => {
		if (!grant?.listen) throw new Error('octane/data: the owner has no `listen`');
		return grant.listen(request, signal);
	};
	const deferredFeed: Listener = (request, signal) => ({
		[Symbol.asyncIterator]() {
			const replicaKey = localFeedKey(request);
			const copy = structuredClone(request);
			let source: AsyncIterator<FeedFrame>;
			return {
				next() {
					if (source) return source.next();
					// A lazy listener starts on next(), not when its iterable is created.
					return defer(signal, () => {
						const frames = port ? viaOwner(copy, signal, replicaKey) : listen(copy, signal);
						source = frames[Symbol.asyncIterator]();
						return source.next();
					});
				},
				return: () => source.return?.() ?? Promise.resolve({ done: true, value: undefined }),
			};
		},
	});
	const sharedReloads = new WeakSet<AbortSignal>();
	const store = createStore(
		{
			...local,
			transport,
			listen: (request, signal) =>
				(waiting ? deferredFeed : port ? viaOwner : listen)(request, signal),
		},
		forwarded,
		(entry, parsed, at, signal) => {
			if (sharedReloads.has(signal)) sharedValue(signal, entry, parsed, at, true);
		},
		(seq) => {
			invalidation = seq;
			progress = true;
			if (!port && grant) dateInvalidations(seq, 0);
			else if (waiting) waiting.add(markInvalidation);
			else markInvalidation();
		},
		() => writes.signal,
	);
	const inner = internals.get(store)!;
	inner.onSettle((op, confirmed, value) => {
		const message: ToOwner = { t: 'settle', op, confirmed, value };
		if (waiting) waiting.add(structuredClone(message));
		else send(message);
	});

	// Retiring signs the account out in every tab. Until the owner confirms it, ask again:
	// a sign-out must not be lost to a busy or restarting owner.
	const retireHere = store.retire;
	const disposeHere = inner.dispose;
	// A failed or late port cannot prevent local shutdown.
	function closePending(connection: OwnerPort | null | undefined) {
		try {
			connection?.close?.();
		} catch {}
	}
	let retirement: Promise<void> | undefined;
	let asking: unknown;
	const signOut = () => {
		if (!port) return;
		// Ask again first: the owner can confirm before the send returns, or the send can throw.
		clearHostTimeout(asking);
		asking = setHostTimeout(signOut, SIGN_OUT_RETRY_MS);
		send({ t: 'retire' });
	};
	// Close the queue before a final save: a port can answer synchronously, or throw.
	// A port that throws stops neither the sign-out nor this tab's end; the error still surfaces.
	function endWaiting(reason: 'retire' | 'dispose') {
		ending = reason;
		if (process.env.NODE_ENV !== 'production') connectionChanged(store, reason, 'retired');
		const live = !store.retired;
		let failure;
		try {
			if (admission !== 'pending' && !suspended && live) saveMarked();
		} catch (error) {
			failure = { error };
		}
		let done;
		if (reason === 'retire') {
			try {
				signOut();
			} catch (error) {
				// The timer asks again, and a later retire() asks at once.
				if (ending === 'retire') ending = 'retry';
				failure ??= { error };
			}
			// A second freeze can leave work waiting after acceptance returns.
			drain();
			try {
				done = retireHere();
			} finally {
				// Unblock the cache clear even when a retirement subscriber throws.
				if (live) release();
			}
		} else {
			const connection = port;
			port = null;
			try {
				done = retired();
			} finally {
				try {
					connection?.postMessage({ t: 'disconnect' } satisfies ToOwner);
				} catch {}
				closePending(connection);
			}
		}
		if (failure) throw failure.error;
		return done;
	}
	store.retire = () => {
		if (retirement) return retirement;
		if (ending === 'retire') return retireHere();
		if (ending === 'retry' && port) return endWaiting('retire');
		if (
			ending === 'retry' ||
			(admission === 'pending' && (!port || !direct || reconnecting) && !store.retired)
		) {
			// Disposal notifies subscribers, which can call retire() again.
			retirement = Promise.reject(new Error('octane/data: sign-out could not be confirmed'));
			retirement.catch(() => {});
			try {
				void store.dispose();
			} catch (error) {
				reportPendingError(error);
			}
			return retirement;
		}
		const admitted = grant ?? suspended;
		if (admitted && !store.retired) {
			if (!admitted.signOut) return store.dispose();
			// Keep the confirmation and the store's cached clear promise across subscriber errors.
			retirement = admitted.signOut().then(retireHere);
			retirement.catch(() => {});
			endWaiting('retire');
			return retirement;
		}
		// Save confirmed values first: the owner opens the cache lazily and must clear it.
		return store.retired ? retireHere() : endWaiting('retire');
	};
	store.dispose = () => {
		if (store.retired) return disposeHere();
		if (waiting) return endWaiting('dispose');
		if (process.env.NODE_ENV !== 'production') connectionChanged(store, 'dispose', 'disconnected');
		try {
			flush();
			send({ t: 'disconnect' });
		} finally {
			// Close the port whatever threw, so nothing keeps it open; the error still surfaces.
			try {
				const connection = port;
				if (appBound) port = null;
				connection?.close?.();
			} finally {
				retired();
			}
		}
		return disposeHere();
	};

	/**
	 * Stop waiting on the owner's port: a write already sent to it may have
	 * been made, so it is uncertain, never sent again; every other request is
	 * asked again, of `again`. Each feed connects again, through whatever serves
	 * this tab now.
	 */
	function abandon(again: typeof ask, refused: boolean) {
		const pending = [...replies.values()];
		replies.clear();
		for (const item of pending) {
			if (item.request.kind === 'write' && !refused) {
				// The host can call reconnect inside postMessage. Let a throw
				// reject the write as unsent before treating it as uncertain.
				queueMicrotask(() => item.reject(new Error(LOST)));
			} else {
				try {
					again(item.request, item.fresh, item.signal, item.preview).then(
						item.resolve,
						item.reject,
					);
				} catch (error) {
					item.reject(error);
				}
			}
		}
		for (const feed of feeds.values()) feed.end(new Error(LOST));
		// Persistence calls are asked again of whatever serves this tab now.
		const persisting = [...asked.values()];
		asked.clear();
		for (const call of persisting)
			void persistAsk(call.op, call.args, call).then(call.resolve, call.reject);
		// Another tab's write in flight may still settle; its tab settles it once it knows.
		for (const op of followed) {
			const operation = inner.operation(op);
			if (operation?.status === 'pending') {
				inner.lose(operation);
				if (process.env.NODE_ENV !== 'production') peerWrite(store, operation, op, 'uncertain');
			}
		}
	}

	/** Notify before dispatch so subscribers can cancel work, even if one throws or the port replies again. */
	function accept() {
		const current = port ?? grant;
		if (writes.signal.aborted) writes = new AbortController();
		if (process.env.NODE_ENV !== 'production' && grant)
			connectionChanged(store, 'accepted', 'local');
		decide(!!port);
		if (!waiting || admission === 'handoff') inner.fence(false);
		else if (!ending) {
			admission = 'handoff';
			let failure;
			try {
				inner.fence(false);
			} catch (error) {
				failure = { error };
			}
			const sending = drain();
			if (port || grant) admission = undefined;
			if (failure) throw failure.error;
			if (sending) throw sending.error;
		}
		// A subscriber or a synchronous send can start another admission.
		if (reconnecting && !ending && !waiting && current && (port ?? grant) === current) {
			reconnecting = false;
			inner.resettle();
			if (port && unsettled()) ping();
		}
	}

	/** No work or persistence may reach the local backend before its grant is checked. */
	function becomeLocal(unloaded: boolean) {
		const previous = port;
		port = null;
		closePending(previous);
		clearHostTimeout(beat);
		if (ending || !fallbackOwner) return retired(ending || unloaded ? undefined : 'owner-lost');
		if (process.env.NODE_ENV !== 'production') connectionChanged(store, 'fallback', 'pending');
		admission = 'pending';
		waiting ??= new Set();
		if (accepted) served = new Promise((resolve) => (decide = resolve));
		const ready = (active: LocalGrant) => {
			if (ending) return;
			if (invalidation) dateInvalidations(invalidation, 0);
			// An admission read started before resume may already be stale.
			if (active.confirm && freezes) {
				suspended = active;
				paused = frozen;
				if (!frozen) void resumeLocal(active).catch(reportPendingError);
			} else {
				grant = active;
				if (!paused) accept();
			}
			if (previous)
				abandon(
					(request, _, signal, preview) => transport(request, signal, preview),
					unloaded && !accepted,
				);
		};
		const attach = (localOwner: DataOwner) => {
			if (ending) return;
			return localOwners.get(localOwner)!(
				account,
				inner.retired,
				local.persist,
				ready,
				revokeLocal,
			);
		};
		const failed = (error: unknown) => {
			if (grant || suspended) throw error;
			return retired();
		};
		try {
			if (reportData) reportData('owner_local_requested');
			if (observe) notify(observe, 'owner_local_requested');
			const result = fallbackOwner(inner.retired);
			const setup = 'then' in result ? result.then(attach) : attach(result);
			if (setup) void setup.catch(failed).catch(reportPendingError);
		} catch (error) {
			return failed(error);
		}
	}

	async function revokeLocal() {
		try {
			const done = retired();
			if (process.env.NODE_ENV !== 'production') connectionChanged(store, 'revoked', 'retired');
			await done;
		} finally {
			if ((grant ?? suspended)?.persist) await ownPersistence().clear();
		}
	}

	/** The replica has ended: nothing more is shown. */
	function retired(cause?: 'owner-lost') {
		const pending = waiting;
		const connection = port;
		ending = 'dispose';
		marked.clear();
		drain();
		clearHostTimeout(asking);
		clearHostTimeout(beat);
		port = null;
		if (pending || appBound || cause === 'owner-lost') {
			// Mark the store retired before closing a port that can call back synchronously.
			try {
				return disposeHere(cause);
			} finally {
				if (process.env.NODE_ENV !== 'production') connectionChanged(store, 'retired', 'retired');
				if (connection) closePending(connection);
				release();
			}
		}
		const done = disposeHere(cause);
		if (process.env.NODE_ENV !== 'production') connectionChanged(store, 'retired', 'retired');
		release();
		return done;
	}

	/** End every request, persistence call and feed still waiting on the owner. */
	function release() {
		// A call still waiting for the owner to accept this tab goes on, and finds the tab ended.
		decide(false);
		for (const pending of replies.values()) pending.reject(new DataRetiredError());
		replies.clear();
		for (const call of asked.values()) call.resolve(skipped(call.op));
		asked.clear();
		for (const feed of feeds.values()) feed.end();
	}

	/**
	 * The owner stopped answering: its worker may have crashed. Show nothing
	 * until a new owner confirms the account, and ask it what the old one did
	 * not answer. Once it does, settle each write left uncertain by its receipt.
	 */
	let reconnecting = false;
	let previousOwner = 0;
	let accepted = false;
	function lost() {
		if (process.env.NODE_ENV !== 'production') connectionChanged(store, 'lost', 'disconnected');
		if (!ending && port && !opened.get(port)?.reopen && onOwnerLost) {
			try {
				onOwnerLost();
			} catch (error) {
				reportPendingError(error);
			}
			if (!port || ending) return;
		}
		const reopened = port && opened.get(port)?.reopen?.();
		if (!reopened) return accepted ? becomeLocal(false) : retired('owner-lost');
		inner.fence(true);
		reconnecting = true;
		// Ordinals restart with the worker. Reserve a boundary after every old frame.
		previousOwner = ++next;
		connect(reopened);
		abandon(ask, false);
	}

	// Each side checks the other is still there. A tab whose last three pings went unanswered
	// has lost its owner, however long the browser throttled its timers between them; an owner
	// that hears nothing from a tab drops it.
	let unanswered = 0;
	let beat: unknown;
	/**
	 * The answers the owner owes this tab: one to its `hello` and one to each ping, in the order
	 * asked, each `live` unless it ends the connection. Those asked before the tab last froze are
	 * `stale`: one may have been sent before a sign-out the tab missed, so it confirms nothing.
	 */
	let owed = 0;
	let stale = 0;
	/**
	 * Add this to the owner's `frameTime()` to get this tab's. They differ if the computer slept or
	 * its date changed between the start of one and the other. The owner reads its clock
	 * between `askedAt` and the arrival of its answer, and sends its date along. Change this only if
	 * one of them shows it is wrong.
	 */
	let clockOffset = 0;
	let askedAt = 0;
	/** Between `freeze` and `resume`: an answer to what the tab asks then confirms nothing either. */
	let frozen = false;
	let freezes = 0;
	async function resumeLocal(active: LocalGrant) {
		const current = freezes;
		const valid = await active.confirm!().catch(() => undefined);
		if (ending || freezes !== current || suspended !== active) return;
		// A failed read cannot authorize erasing the session.
		if (valid === undefined) return retired();
		if (!valid) return revokeLocal();
		suspended = undefined;
		grant = active;
		accept();
	}
	/** The writes whose end the owner may know: all but this tab's own still waiting for a reply. */
	const unsettled = () => {
		const ops = inner
			.outstanding()
			.filter(({ id, status }) => status === 'uncertain' || followed.has(id));
		return ops.length ? ops.map(({ id }) => id) : undefined;
	};
	const heartbeat = () => {
		if (!port || store.retired) return;
		if (unanswered >= 3) lost();
		if (!port) return;
		beat = setHostTimeout(heartbeat, HEARTBEAT_MS);
		ping();
	};
	function ping() {
		unanswered++;
		if (!owed++) askedAt = frameTime();
		try {
			checking = progress ? invalidation : 0;
			const missed = { unsettled: unsettled() };
			send(checking ? { t: 'ping', progress: true, ...missed } : { t: 'ping', ...missed });
		} catch (error) {
			// The host can replace a failing port from inside postMessage.
			if (opening) return;
			// A synchronous reply can surface a subscriber error after a successful send.
			if (!unanswered) throw error;
			return lost();
		}
	}

	// A tab frozen in the background may have missed a sign-out: it shows nothing it held
	// until the owner says the account is still signed in.
	if (typeof document !== 'undefined') {
		const listening = { signal: inner.retired };
		document.addEventListener(
			'freeze',
			() => {
				frozen = true;
				if (port && !opened.get(port)?.reopen) accepted = false;
				freezes++;
				if (grant?.confirm) {
					suspended = grant;
					grant = undefined;
					waiting ??= new Set();
					// A previously admitted grant can still sign out while work is paused.
					admission = undefined;
					served = new Promise((resolve) => (decide = resolve));
				}
				if (!port && !waiting) return;
				if (waiting) paused = true;
				clearHostTimeout(beat);
				stale = owed;
				if (process.env.NODE_ENV !== 'production') connectionChanged(store, 'freeze', 'pending');
				inner.fence(true);
			},
			listening,
		);
		document.addEventListener(
			'resume',
			() => {
				frozen = false;
				if (process.env.NODE_ENV !== 'production' && (paused || port))
					connectionChanged(store, 'resume', 'pending');
				if (paused) {
					paused = false;
					if (suspended) return void resumeLocal(suspended).catch(reportPendingError);
					if (grant) return accept();
				}
				if (!port) return;
				clearHostTimeout(beat);
				unanswered = 0;
				heartbeat();
			},
			listening,
		);
	}
	const byName = new Map<string, Write<any, any>>();
	for (const contract of contracts)
		if (contract.kind === 'write') byName.set(contract.name, contract);
	const identity = contractIdentity(contracts);

	/** Show another replica's write, once its input validates here. */
	async function follow(
		message: Extract<ToReplica, { t: 'write' }>,
		madeSeq: number,
		place: number,
		source: OwnerPort,
		sentAt: number | undefined,
	) {
		const { op, name, raw, after } = message;
		const write = byName.get(name);
		// Even if we already settled it, an old request can arrive after
		// replacement. Older owners echo only the operation ID.
		if (!write || store.retired || (writer && message.writer === writer) || inner.operation(op)) {
			if (process.env.NODE_ENV !== 'production') peerWrite(store, message, op, 'ignored');
			return;
		}
		let input: unknown;
		try {
			input = await parse(write.input, raw);
		} catch (error) {
			if (process.env.NODE_ENV !== 'production') peerWrite(store, message, op, 'ignored');
			throw error;
		}
		if (store.retired) {
			if (process.env.NODE_ENV !== 'production') peerWrite(store, message, op, 'ignored');
			return;
		}
		followed.add(op);
		// The owner may have been lost while this peer's input was being validated.
		const status = source === port ? 'pending' : 'uncertain';
		const operation = inner.operationFor(op, write, input, raw, status, madeSeq);
		if (after !== undefined) operation.after = after;
		operation.place = place;
		operation.sentAt = sentAt;
		if (process.env.NODE_ENV !== 'production') peerWrite(store, message, op, status, operation);
		inner.follow(operation);
	}
	/** Followed writes in order, so an outcome never overtakes its write. */
	let following: Promise<unknown> = Promise.resolve();
	const inOrder = (step: () => unknown) => {
		following = following.then(step).catch(() => {});
	};

	/** Settle another replica's write the way it settled. */
	async function outcome(message: Extract<ToReplica, { t: 'outcome' }>) {
		const { op, reply } = message;
		const peer = reply ? followed.delete(op) : followed.has(op);
		const operation = inner.operation(op);
		// Without the reply's value, only the app can name the record this tab created.
		const unnamed = !peer && operation?.write.serverId && reply?.ok && reply.value === undefined;
		if (!operation || operation.status === 'confirmed' || store.retired || unnamed) {
			if (process.env.NODE_ENV !== 'production') peerWrite(store, message, op, 'ignored');
			return;
		}
		if (reply === null) {
			inner.lose(operation);
			if (process.env.NODE_ENV !== 'production')
				peerWrite(store, message, op, 'uncertain', operation);
		} else if (!reply.ok) {
			if (process.env.NODE_ENV !== 'production')
				peerWrite(store, message, op, 'refused', operation);
			inner.remove(operation);
		} else {
			const { write } = operation;
			let output: unknown;
			try {
				output =
					write.output && !ownerValidated(reply)
						? await parse(write.output, reply.value)
						: reply.value;
			} catch {
				output = undefined;
			}
			if (process.env.NODE_ENV !== 'production')
				peerWrite(store, message, op, store.retired ? 'ignored' : 'confirmed', operation);
			if (store.retired) return;
			inner.confirm(operation, reply, output);
			// The record may have been restored while this tab was away.
			if (message.missed && write.effect?.kind === 'remove')
				store.invalidate([write.effect.entity.name]);
		}
	}

	/** Offer the others what this tab holds for `entry`. */
	const offer = (entry: Entry) => {
		const held = inner.held(entry);
		if (!held) return;
		const message: Offer = { t: 'offer', ...held, validated: cloneable(held.value) };
		if (!waiting) return send(message);
		// Preserve both the value and its order relative to writes, just as postMessage does.
		try {
			waiting.add(structuredClone(message));
		} catch (error) {
			// A schema can produce a local-only value.
			if ((error as Error | null)?.name !== 'DataCloneError') throw error;
		}
	};
	inner.onSeed((entry, wireKey) => {
		// A reload of a seeded read must not join a request that may predate what it reloads for.
		askedFor.add(`read\n${wireKey}`);
		offer(entry);
	});

	/**
	 * When the last write to affect each tag or entity name was applied, as far as this tab
	 * knows: by the owner's clock where its reply came through it. Bounded as `askedFor` is,
	 * since only a request still in flight is ever compared with it.
	 */
	const applied = new Map<string, number>();
	inner.onConfirm((tags, reply) => {
		const at = (reply && requestTimes.get(reply)) ?? hostDateNow() + 1;
		for (const tag of tags) {
			const latest = Math.max(applied.get(tag) ?? 0, at);
			applied.delete(tag);
			applied.set(tag, latest);
			if (applied.size > 512) applied.delete(applied.keys().next().value!);
		}
	});
	function dateInvalidations(id: number, at: number | undefined, oldest?: number | null) {
		progress = inner.dateInvalidations(id, at, validatingPeers ? 0 : (oldest ?? Infinity));
		if (!progress && at !== undefined) invalidation = 0;
	}
	function markInvalidation() {
		// Without an acknowledgement, a matching invalidation requires a fresh request.
		try {
			send({ t: 'invalidate', id: invalidation });
		} catch {}
	}
	/**
	 * Whether the selected value, read by a request started at `at`, may lack a write that affects it.
	 * A value this tab already holds as current answers that itself: the write would have marked
	 * it stale. A read it had not opened by then, or restored marked stale, does not.
	 */
	const outdated = (entry: Entry, selected: EntitySelection[], at: number) => {
		const pending = !entry.hasBase || entry.stale;
		if (!pending && (!invalidation || !entry.read.entities)) return false;
		return [...entry.tags, ...selected.map(({ entity }) => entity.name)].some((tag) => {
			if (pending && at < (applied.get(tag) ?? 0)) return true;
			// A held read already dates changes to names it knows. The owner's marker
			// may arrive after a later request from a different port.
			return (
				invalidation !== 0 &&
				inner.beforeInvalidation(tag, at) &&
				(!entry.hasBase || (!entry.names.has(tag) && !entry.tags.includes(tag)))
			);
		});
	};

	/** When the request that read what a read holds started, which orders it among tabs' copies. */
	const readAt = (entry: Entry) => entry.requestedAt ?? entry.fetchedAt;

	/** A current publication or dated peer value already accounts for the last invalidation. */
	const invalidatedAt = (entry: Entry) =>
		entry.stale ||
		(entry.requestedAt === undefined && entry.localOrder?.date === undefined) ||
		entry.forgetSeq > entry.baseSeq
			? entry.invalidatedAt
			: 0;

	/** A peer's value satisfies the pending change. Its request date orders later copies. */
	function adoptPeer(
		cause: object,
		entry: Entry,
		parsed: unknown,
		at: number,
		requestedAt?: number,
	) {
		// A peer reply has no caller here. Select before replacing the local read,
		// just as a reply that fails this replica's output validator is discarded.
		let selected: EntitySelection[];
		try {
			selected = selections(entry.read, parsed);
		} catch {
			if (process.env.NODE_ENV !== 'production') ignored(store, cause, entry, 'invalid');
			return;
		}
		if (outdated(entry, selected, at)) {
			if (process.env.NODE_ENV !== 'production') ignored(store, cause, entry, 'outdated');
			return;
		}
		const reload = new Set<Entry>();
		if (process.env.NODE_ENV !== 'production') {
			const s = inspection(store);
			s?.link(reload, s.links(cause));
		}
		inner.rebase(
			entry,
			parsed,
			false,
			reload,
			Math.max(0, hostDateNow() - at),
			requestedAt,
			undefined,
			undefined,
			selected,
		);
		if (process.env.NODE_ENV !== 'production') {
			const s = inspection(store);
			s?.emit({
				...s.links(cause),
				type: 'replica.peer',
				result: 'applied',
				key: entry.key,
				value: parsed,
			});
		}
		inner.finish(reload, [entry], entry.names);
	}

	/**
	 * Take a value another replica holds, if it was read later than the one held
	 * here and than this tab last found it outdated, such as by a write it
	 * confirmed, which it keeps showing, or that it opened the read after; offer
	 * this one back if it was read later.
	 */
	async function offered(message: Offer) {
		const { name, input, value, at, validated } = message;
		const key = entryKey(name, input);
		let entry = inner.wireEntry(key);
		// A load under way may finish older than the offer: judge the offer once it lands.
		if (entry?.inflight) {
			validatingPeers++;
			try {
				await entry.inflight;
			} finally {
				validatingPeers--;
			}
			entry = inner.wireEntry(key);
		}
		if (!entry?.hasBase || entry.inflight || store.retired || at === readAt(entry)) {
			if (process.env.NODE_ENV !== 'production') ignored(store, message, entry, 'unavailable');
			return;
		}
		if (at < readAt(entry)) {
			if (process.env.NODE_ENV !== 'production') ignored(store, message, entry, 'outdated');
			return offer(entry);
		}
		const { forgetSeq } = entry;
		let parsed: unknown = value;
		if (!validated) {
			validatingPeers++;
			try {
				parsed = await parse(entry.read.output, value);
			} catch {
				if (process.env.NODE_ENV !== 'production') ignored(store, message, entry, 'invalid');
				return;
			} finally {
				validatingPeers--;
			}
		}
		if (
			store.retired ||
			entry.inflight ||
			inner.entries.get(entry.key) !== entry ||
			entry.forgetSeq !== forgetSeq
		) {
			if (process.env.NODE_ENV !== 'production') ignored(store, message, entry, 'superseded');
			return;
		}
		if (at <= readAt(entry) || at < invalidatedAt(entry)) {
			if (process.env.NODE_ENV !== 'production') ignored(store, message, entry, 'outdated');
			return;
		}
		// Saved as of when it loaded, so the owner orders it after an erase or a newer value.
		adoptPeer(message, entry, parsed, at, at);
	}

	/** A paused reader may already have taken an earlier peer result for this change. */
	function sharedValue(
		cause: object,
		entry: Entry | undefined,
		raw: unknown,
		at?: number,
		validated?: boolean,
	) {
		if (!entry || at === undefined) {
			if (process.env.NODE_ENV !== 'production') ignored(store, cause, entry, 'unavailable');
			return;
		}
		if (
			entry.reloadAfter !== undefined ||
			(entry.requestedAt !== undefined && entry.requestedAt < at)
		)
			void value(cause, entry, raw, at, validated, true);
		else if (process.env.NODE_ENV !== 'production') ignored(store, cause, entry, 'outdated');
	}

	/**
	 * Take a value another replica loaded, for a read held here, or once this tab's
	 * own load of it lands, unless what is held was read by a request that started
	 * later, or this tab found the read outdated after this one started, or opened
	 * it after a write that this one may lack.
	 */
	async function value(
		cause: object,
		entry: Entry | undefined,
		raw: unknown,
		requestedAt?: number,
		validated?: boolean,
		shared?: boolean,
	) {
		const at = requestedAt ?? hostDateNow();
		if (!entry || store.retired) {
			if (process.env.NODE_ENV !== 'production') ignored(store, cause, entry, 'missing');
			return;
		}
		const wasReload = shared || entry.reloadAfter !== undefined;
		const reload = () => wasReload || entry.reloadAfter !== undefined;
		const older = () =>
			(entry.hasBase &&
				(entry.localOrder?.date === undefined
					? at < readAt(entry)
					: inner.publishedSince(entry.localOrder, at) > 0)) ||
			(reload() && requestedAt !== undefined && at < entry.peerSince) ||
			(requestedAt !== undefined && entry.reloadAfter !== undefined
				? at <= entry.reloadAfter
				: at < invalidatedAt(entry));
		const source = port;
		const { forgetSeq } = entry;
		// A later change can replace the load, so wait for the one that decides the read.
		while (entry.inflight) {
			// This tab's own load may land older than this value: judge it by request date
			// once the load lands, as any other value held then is.
			if (requestedAt === undefined) {
				if (process.env.NODE_ENV !== 'production') ignored(store, cause, entry, 'unavailable');
				return;
			}
			// A joined request can predate delivery to this tab. A new request can
			// start in the invalidation millisecond even when a local change ruled out joining.
			const earliest = Math.min(invalidatedAt(entry) - 1, entry.reloadAfter ?? Infinity);
			// A paused reader need not wait for the cancelled reload's validator.
			const signal = entry.reloadAfter !== undefined && entry.abort?.signal;
			let release: (() => void) | undefined;
			validatingPeers++;
			try {
				if (signal) {
					const paused = new Promise<void>((resolve) => {
						release = resolve;
						signal.addEventListener('abort', release, { once: true });
					});
					await Promise.race([entry.inflight, paused]);
				} else await entry.inflight;
			} catch {
				if (process.env.NODE_ENV !== 'production') ignored(store, cause, entry, 'unavailable');
				return;
			} finally {
				validatingPeers--;
				if (signal && release) signal.removeEventListener('abort', release);
			}
			const current = inner.entries.get(entry.key);
			if (port !== source || store.retired || current !== entry || entry.forgetSeq !== forgetSeq) {
				if (process.env.NODE_ENV !== 'production') ignored(store, cause, entry, 'superseded');
				return;
			}
			// A failed load leaves no newer value. older() still checks this one's date.
			if (
				!current.inflight &&
				current.error === undefined &&
				current.reloadAfter === undefined &&
				(invalidatedAt(current) || entry.requestedAt === undefined || entry.requestedAt < earliest)
			) {
				if (process.env.NODE_ENV !== 'production') ignored(store, cause, entry, 'outdated');
				return;
			}
		}
		if (older()) {
			if (process.env.NODE_ENV !== 'production') ignored(store, cause, entry, 'outdated');
			return;
		}
		const { baseSeq } = entry;
		let parsed: unknown = raw;
		if (!validated) {
			validatingPeers++;
			try {
				parsed = await parse(entry.read.output, raw);
			} catch {
				if (process.env.NODE_ENV !== 'production') ignored(store, cause, entry, 'invalid');
				return;
			} finally {
				validatingPeers--;
			}
		}
		// A local publish or forget supersedes a peer value being validated.
		if (
			port !== source ||
			store.retired ||
			entry.inflight ||
			inner.entries.get(entry.key) !== entry ||
			entry.forgetSeq !== forgetSeq ||
			(reload() && entry.baseSeq !== baseSeq && entry.requestedAt === undefined) ||
			older()
		) {
			if (process.env.NODE_ENV !== 'production') ignored(store, cause, entry, 'superseded');
			return;
		}
		adoptPeer(cause, entry, parsed, at, requestedAt);
	}

	/** Use `next` as this tab's owner: introduce the tab, and hear only that owner from now on. */
	function connect(next: OwnerPort) {
		const binding = opened.get(next);
		if (binding && !binding.reopen) {
			appBound = true;
			// A promised app port can supply the account for both owners.
			if (account === undefined) account = binding.account;
		}
		if (binding && binding.account !== account) {
			closePending(next);
			retired();
			return;
		}
		port = next;
		if (process.env.NODE_ENV !== 'production')
			connectionChanged(store, reconnecting ? 'reconnect' : 'connect', 'pending');
		checking = 0;
		progress = !!invalidation;
		unanswered = 0;
		binding?.failed?.(() => port === next && becomeLocal(true));
		if (port !== next) return;
		// What an earlier owner kept went with it.
		kept = new WeakMap();
		next.addEventListener('message', ({ data }) => {
			if (port !== next) return;
			unanswered = 0;
			const message = (typeof data === 'string' ? JSON.parse(data) : data) as ToReplica;
			if ((message.t === 'reply' || message.t === 'value') && message.clock !== undefined)
				inner.requestStarted(message.at!, message.clock + clockOffset);
			const receipt =
				process.env.NODE_ENV !== 'production'
					? received(store, message, inner.retired, replies, feeds, asked)
					: undefined;
			switch (message.t) {
				case 'live': {
					owed--;
					if (message.clock !== undefined) {
						const least = askedAt - message.clock;
						const most = frameTime() - message.clock;
						// The date tells how long the answer took, unless it was changed meanwhile.
						const byDate =
							message.date === undefined ? clockOffset : most - hostDateNow() + message.date;
						// Both dates are whole milliseconds, so they can be off by a little.
						if (clockOffset < least || clockOffset > most || Math.abs(byDate - clockOffset) > 2)
							clockOffset = Math.min(Math.max(least, byDate), most);
					}
					if (stale > 0) {
						stale--;
						break;
					}
					if (paused || (frozen && !binding?.reopen)) return;
					const cycle = freezes;
					if (!owed && checking) {
						dateInvalidations(checking, message.at, message.oldest);
						checking = 0;
					}
					if (process.env.NODE_ENV !== 'production' && !ending)
						connectionChanged(store, 'accepted', 'remote', message.inspection?.clientId);
					if (port !== next) return;
					accepted = true;
					try {
						accept();
					} finally {
						// A subscriber can freeze and resume synchronously. Only an app port
						// loses this admission, even if its next reply already arrived.
						if (observe && port === next && !ending && (binding?.reopen || cycle === freezes))
							notify(observe, 'replica_live');
					}
					break;
				}
				case 'persisted':
					if (message.validated) trust(message.value);
					if (message.at && message.value) requestTimes.set(message.value as object, message.at);
					asked
						.get(message.id)
						?.resolve(
							message.eraseFailed
								? new Error('octane/data: could not erase saved read')
								: message.value,
						);
					asked.delete(message.id);
					break;
				case 'retired':
					retired();
					break;
				case 'refused':
					if (process.env.NODE_ENV !== 'production') connectionChanged(store, 'refused', 'retired');
					if (ending === 'retry') {
						retirement = Promise.reject(new Error('octane/data: sign-out could not be confirmed'));
						retirement.catch(() => {});
					}
					retired();
					break;
				case 'invalidated':
					dateInvalidations(message.id, message.at, message.oldest);
					break;
				case 'reply':
				case 'failed': {
					const pending = replies.get(message.id);
					replies.delete(message.id);
					if (message.t === 'reply') {
						if (message.at !== undefined) requestTimes.set(message.reply, message.at);
						// An owner from an older build doesn't say whether this request joined one. NaN: it may
						// be older than what the tab holds, but isn't known to be older than an invalidation.
						if (message.joined !== false)
							invalidatedReads.set(message.reply, message.joined ? message.at! : NaN);
						if (message.after !== undefined && pending?.request.kind === 'write') {
							const operation = inner.operation(pending.request.operationId!);
							if (operation) operation.after = message.after;
						}
						if (message.validated) trust(message.reply);
						if (message.kept && message.reply.ok) ownerKept(message.reply.value, message.at!);
						// A reader that paused while its reply was in transit still takes peer updates.
						if (message.reload != null && message.reply.ok) {
							if (pending) sharedReloads.add(pending.signal);
							else
								sharedValue(
									message,
									inner.entries.get(message.reload),
									message.reply.value,
									message.at,
									message.validated,
								);
						}
						pending?.resolve(message.reply);
					} else pending?.reject(message.error);
					break;
				}
				case 'preview':
					if (message.validated) trust(message.value);
					replies.get(message.id)?.preview?.(message.value);
					break;
				case 'frame':
					if (message.connecting !== undefined) {
						replicaFeed(store, message.connecting)?.gap(
							message.resumed === true,
							message.frame,
							receipt,
							message.before,
						);
						break;
					}
					if (message.after !== undefined) requestTimes.set(message.frame, message.after);
					if (message.validated) trust(message.frame);
					if (message.pulled) pulledFrames.add(message.frame);
					frameOrders.set(message.frame, {
						at: message.receivedAt && message.receivedAt + clockOffset,
						ordinal: message.ordinal,
						feedAt: message.feedAt,
						through:
							message.through === undefined ? null : Math.max(previousOwner, message.through),
					});
					feeds.get(message.id)?.push(message, receipt);
					break;
				case 'end':
					feeds.get(message.id)?.end(message.error);
					break;
				case 'value':
					if (message.kept) ownerKept(message.value, message.at!);
					void value(
						message,
						inner.wireEntry(entryKey(message.name, message.input)),
						message.value,
						message.at,
						message.validated,
						message.shared,
					);
					break;
				case 'offer':
					void offered(message);
					break;
				case 'write': {
					// Dated now: this tab can send writes and confirm a removal while the input validates.
					const madeSeq = inner.sequence();
					const place = inner.place();
					const sentAt = message.sentAt && message.sentAt + clockOffset;
					inOrder(() => follow(message, madeSeq, place, next, sentAt));
					break;
				}
				case 'outcome':
					if (message.validated) trust(message.reply);
					if (message.reply && message.at !== undefined)
						requestTimes.set(message.reply, message.at);
					inOrder(() => outcome(message));
					break;
				case 'settle':
					inOrder(() => {
						const peer = followed.delete(message.op);
						const operation = inner.operation(message.op);
						if (!operation || operation.status === 'confirmed' || store.retired) {
							if (process.env.NODE_ENV !== 'production')
								peerWrite(store, message, message.op, 'ignored');
							return;
						}
						// Only the writer expects a direct reply. Hold the peer's
						// receipt in case that request fails.
						if (!peer && operation.status === 'pending') {
							operation.peerReceipt = message;
							return;
						}
						if (process.env.NODE_ENV !== 'production')
							peerWrite(
								store,
								message,
								message.op,
								message.confirmed ? 'confirmed' : 'refused',
								operation,
							);
						inner.settleOperation(operation, message.confirmed, message.value);
					});
					break;
			}
		});
		next.start?.();
		// The new owner answers this first: what an earlier one owed went with it.
		owed = 1;
		askedAt = frameTime();
		clockOffset = 0;
		stale = frozen ? 1 : 0;
		next.postMessage({
			t: 'hello',
			account,
			identity,
			text: true,
		} satisfies ToOwner);
	}

	function start(verified: OwnerPort | null) {
		if (ending) return closePending(verified);
		if (verified === null) return becomeLocal(true);
		try {
			connect(verified);
		} catch (error) {
			if (opening) return;
			// A synchronous port can accept us and send work before hello returns.
			if (admission === 'pending' && !ending) return retired();
			throw error;
		} finally {
			if (port && !paused && !store.retired) beat = setHostTimeout(heartbeat, HEARTBEAT_MS);
		}
	}

	function awaitPort(connection: Promise<OwnerPort | null>) {
		opening = connection;
		void connection
			.then(
				(verified) => {
					if (ending || opening !== connection) return closePending(verified);
					opening = undefined;
					if (
						reconnecting &&
						(account === undefined || !verified || opened.get(verified)?.account !== account)
					) {
						closePending(verified);
						return retired();
					}
					return start(verified);
				},
				() => {
					if (!ending && opening === connection) return retired();
				},
			)
			.catch(reportPendingError);
	}

	function reconnect(connection: Promise<OwnerPort>) {
		// A local owner has its own grant and lifetime. It cannot be replaced by a port.
		if (ending || port === null) {
			void connection.then(closePending, () => {});
			return;
		}
		if (opening === connection) return;
		const previous = port;
		port = undefined;
		clearHostTimeout(beat);
		reconnecting = true;
		previousOwner = ++next;
		const active = admission !== 'pending';
		if (active) served = new Promise((resolve) => (decide = resolve));
		accepted = false;
		paused = frozen;
		admission = 'pending';
		waiting ??= new Set();
		awaitPort(connection);
		// Only unsent writes are bound to this signal. Sent ones are uncertain.
		writes.abort(new UnsentError(new Error(LOST)));
		// Restore subscriptions before retrying reads so a first scan cannot miss an edit.
		reconnectFeeds(store, active, reportPendingError);
		if (previous) {
			closePending(previous);
			abandon(
				(request, fresh, signal, preview) =>
					defer(signal, () => viaCurrentOwner(request, fresh, signal, preview), request),
				false,
			);
		}
	}

	if (!direct || account !== undefined) {
		admission = 'pending';
		waiting = new Set();
	}
	if (process.env.NODE_ENV !== 'production')
		registerReplica(store, () => ({
			connection:
				store.retired || ending
					? 'retired'
					: grant
						? 'local'
						: port && accepted && !reconnecting && !paused && !frozen
							? 'remote'
							: 'pending',
		}));
	if (owner === null || direct) start(owner);
	else awaitPort(owner);
	return Object.assign(store, { reconnect });
}

function connectionChanged(
	store: DataStore,
	reason: ConnectionReason,
	connection: ReplicaConnection,
	admitted?: string,
) {
	const s =
		reason === 'retired' || reason === 'revoked'
			? cancellationInspection(store)
			: inspection(store);
	if (!s) return;
	const clientId =
		reason === 'accepted' || reason === 'fallback' || reason === 'reconnect'
			? admitted
			: s.clientId;
	s.replica({ connection, clientId });
	s.emit({ type: 'replica.connection', reason, connection, clientId });
}

// A deferred receipt is copied before admission. Link its delivery to the
// original request, since receipt lookups share the retirement signal.
let deferredLookups: WeakMap<DataRequest, DataRequest> | undefined;

function sending(
	s: NonNullable<ReturnType<typeof inspection>>,
	retired: AbortSignal,
	signal: AbortSignal,
	request: DataRequest,
	requestId?: number,
): DataLinks {
	const clientId = requestId === undefined ? undefined : s.clientId;
	// Concurrent receipt lookups share the retirement signal. Never tag it with one request.
	if (signal === retired) {
		const writeId =
			request.kind === 'read' ? (request.input as { operationId: string }).operationId : undefined;
		return { clientId, requestId, writeId };
	}
	// A retry reuses its attempt, but not the original owner's preview or flight.
	const { attemptId, writeId } = s.links(signal);
	s.link(signal, { attemptId, writeId, clientId, requestId }, true);
	return s.links(signal);
}

function cancelled(store: DataStore, signal: AbortSignal, requestId?: number) {
	const s = cancellationInspection(store);
	s?.emit({ ...s.links(signal), type: 'replica.cancel', requestId, reason: signal.reason });
}

// Receipt precedes validation. A cancelled request can still receive a reply,
// and a paused reader can take that reply as a peer value.
function received(
	store: DataStore,
	message: ToReplica,
	retired: AbortSignal,
	replies: ReadonlyMap<number, { signal: AbortSignal; request: DataRequest }>,
	feeds: ReadonlyMap<number, object>,
	asked: ReadonlyMap<number, unknown>,
) {
	const s = inspection(store);
	// A listener may attach while a delivered frame waits in the replica's
	// queue. Carry only the IDs already supplied by the inspected owner.
	if (!s) return message.t === 'frame' ? message.inspection : undefined;
	if (message.t === 'live' || message.t === 'retired' || message.t === 'refused') return;
	const requestId = 'id' in message ? message.id : undefined;
	const call =
		message.t === 'reply' || message.t === 'preview' || message.t === 'failed'
			? replies.get(message.id)
			: undefined;
	// Replies can be reused on synchronous ports. Only the attempt is unique.
	const attempt =
		call?.signal === retired ? (deferredLookups?.get(call.request) ?? call.request) : call?.signal;
	const subscription =
		message.t === 'frame' || message.t === 'end' ? feeds.get(message.id) : undefined;
	if (call?.request.kind === 'read' && call.signal !== retired) s.readAttempt(call.signal);
	const previous = s.links(attempt ?? subscription);
	const clientId = message.inspection?.clientId ?? s.clientId;
	// Delivery identifies a client but cannot confirm a frozen or resuming connection.
	if (clientId !== s.clientId) s.replica({ clientId });
	const links = {
		...previous,
		...message.inspection,
		correlationId: message.inspection?.correlationId ?? previous.correlationId,
		clientId,
		requestId,
		deliveryId: message.inspection?.deliveryId ?? s.nextId(),
		operationId: message.inspection?.operationId,
		writeId: 'op' in message ? message.op : (message.inspection?.writeId ?? previous.writeId),
	};
	s.link(message, links);
	if (message.t === 'preview' && call) s.previews.set(call.signal, links);
	else if (attempt) s.link(attempt, links);
	if (message.t === 'persisted' && message.value && typeof message.value === 'object')
		s.link(message.value, links);
	const pending =
		message.t === 'frame' || message.t === 'end'
			? !!subscription
			: message.t === 'persisted'
				? asked.has(message.id)
				: requestId === undefined || message.t === 'invalidated'
					? undefined
					: !!call;
	s.emit({ ...links, type: 'replica.receive', ...deliveryDetails(message), pending });
	return links;
}

function ignored(
	store: DataStore,
	source: object,
	entry: Entry | undefined,
	reason: PeerRejection,
) {
	const s = inspection(store);
	s?.emit({
		...s.links(source),
		type: 'replica.peer',
		key: entry?.key,
		result: 'ignored',
		reason: store.retired ? 'retired' : reason,
	});
}

function peerWrite(
	store: DataStore,
	source: object,
	writeId: string,
	status: PeerStatus,
	operation?: object,
) {
	const s = inspection(store);
	if (!s) return;
	const links = { ...s.links(operation), ...s.links(source), writeId };
	if (operation) s.link(operation, links);
	s.emit({ ...links, type: 'replica.write', status });
}

type ReplicaConnection = 'pending' | 'remote' | 'local' | 'disconnected' | 'retired';
type ConnectionReason =
	| 'connect'
	| 'accepted'
	| 'refused'
	| 'fallback'
	| 'revoked'
	| 'lost'
	| 'reconnect'
	| 'freeze'
	| 'resume'
	| 'dispose'
	| 'retire'
	| 'retired';
type PeerStatus = 'pending' | 'confirmed' | 'refused' | 'uncertain' | 'ignored';
type PeerRejection = 'missing' | 'retired' | 'superseded' | 'invalid' | 'outdated' | 'unavailable';

export type ReplicaEvent = DataLinks &
	(
		| { type: 'replica.connection'; connection: ReplicaConnection; reason: ConnectionReason }
		| { type: 'replica.request'; request: DataRequest; fresh: boolean; receipt: boolean }
		| { type: 'replica.offer'; name: string; input: unknown; value: unknown; at: number }
		| { type: 'replica.local'; request: DataRequest }
		| { type: 'replica.unsent'; error: unknown }
		| { type: 'replica.cancel'; reason: unknown }
		| { type: 'replica.listen'; request: FeedRequest; reconnecting: boolean }
		| { type: 'replica.unlisten'; request: FeedRequest }
		| ({ type: 'replica.receive'; pending: boolean | undefined } & ReturnType<
				typeof deliveryDetails
		  >)
		| {
				type: 'replica.peer';
				key: string | undefined;
				result: 'applied' | 'ignored';
				reason?: PeerRejection;
				value?: unknown;
		  }
		| { type: 'replica.write'; status: PeerStatus }
	);

/**
 * The data worker's name before its partition, with the owner protocol's
 * version, so a tab on another protocol never shares it. 3: `hello` carries the
 * build's contract identity, and each side checks the other is still there. 4:
 * the owner keeps the account's cache and journal, which tabs reach through
 * `persist`. Checked against `DATA_WORKER_NAME`, which a page's `module
 * sharedWorker` calls join the worker by.
 */
const NAME = 'octane-data:5:' satisfies typeof DATA_WORKER_NAME;
const RETIRED: ToReplica = { t: 'retired' };
const ERASE_SKIPPED = Symbol();
/** What a persistence call answers when there is nothing: no entries to recover, no cursor, no value. */
const nothing = (op: PersistOp) => (op === 'recover' ? [] : op === 'cursor' ? null : undefined);
/** The persistence calls a replica forwards, by method name; `save` carries what `mark` would collect. */
type PersistOp =
	| 'restore'
	| 'save'
	| 'discard'
	| 'journal'
	| 'unjournal'
	| 'recover'
	| 'invalidated'
	| 'cursor'
	| 'keepCursor'
	| 'forget'
	| 'clear';
const REFUSED: ToReplica = { t: 'refused' };
/** How often a tab and its owner check on each other; three silent intervals means gone. */
const HEARTBEAT_MS = 5_000;
const LOST = 'octane/data: the connection to the shared owner was lost';
/**
 * The account for the opening handshake. Only `sharedOwner` can reopen
 * the port or report that its worker could not load.
 */
const opened = new WeakMap<
	OwnerPort,
	{ account: string; reopen?(): OwnerPort | null; failed?(then: () => void): void }
>();
/** How long a tab waits for its owner to confirm a sign-out before asking again. */
const SIGN_OUT_RETRY_MS = 5_000;
/**
 * Where the build serves the data worker, which `sharedOwner` starts. Spelled
 * out, and checked against `DATA_WORKER_PATH`, so a page carries one string.
 */
let dataWorker: string = '/_octane/data-worker.js' satisfies typeof DATA_WORKER_PATH;

/**
 * Start the data worker at `url`: where an app served under a base path has
 * it. What the generated `octane/data/manifest` calls.
 * @internal
 */
export function __setDataWorker(url: string): void {
	dataWorker = url;
}

/**
 * Bind the replica's end of an app-supplied connection to `account` for
 * `createReplica`. The host authenticates the connection and routes each
 * account's messages to its own port.
 */
export function createOwnerPort<T extends OwnerPort>(account: string, port: T): T {
	const connection = opened.get(port);
	if (!connection) opened.set(port, { account });
	else if (connection.account !== account)
		throw new Error('octane/data: use a new port for a different account');
	return port;
}

/**
 * Connect to the owner every tab sharing `name` uses, such as the account's
 * partition, through the data worker the build plugins emit under the app's
 * base path. Pass the port to `createReplica`. Where SharedWorker is missing
 * or cannot start, the page runs the worker as a dedicated Worker of its own
 * instead, which its replicas of `name` share, so the owner's work stays off
 * the page's thread but is not shared with other tabs. Returns `null` where
 * neither can start. A replica then needs a fallback owner, as it does when
 * a worker fails to load.
 */
export function sharedOwner(name: string, url: string | URL = dataWorker): OwnerPort | null {
	const options = { type: 'module', name: `${NAME}${name}` } as const;
	let port: MessagePort | null = null;
	let worker: SharedWorker | Worker;
	try {
		if (typeof SharedWorker === 'function') port = (worker = new SharedWorker(url, options)).port;
	} catch {}
	const key = `${url}\n${options.name}`;
	if (!port) {
		if (typeof Worker !== 'function') {
			if (reportData) reportData('worker_unavailable');
			return null;
		}
		try {
			worker = dedicated.get(key) ?? new Worker(url, options);
		} catch {
			if (reportData) reportData('worker_unavailable');
			return null;
		}
		dedicated.set(key, worker);
		const channel = new MessageChannel();
		worker.postMessage(null, [channel.port2]);
		port = channel.port1;
		if (reportData) reportData('worker_dedicated');
	} else if (reportData) reportData('worker_shared');
	// One that cannot load, unlike an error it throws, serves nobody: its tabs carry on alone.
	let unloadable = false;
	let tell = () => {};
	worker!.addEventListener('error', (event) => {
		if (typeof ErrorEvent === 'function' && event instanceof ErrorEvent) return;
		if (dedicated.get(key) === worker) dedicated.delete(key);
		unloadable = true;
		tell();
	});
	const reopen = () => {
		// A dedicated worker that stopped answering is replaced, once, for every replica it served.
		if (dedicated.get(key) === worker) {
			dedicated.delete(key);
			(worker as Worker).terminate();
		}
		return sharedOwner(name, url);
	};
	opened.set(port, {
		account: name,
		reopen,
		failed: (then) => (unloadable ? then() : (tell = then)),
	});
	return port;
}

/** What an owner's validation gives where the tab must validate instead. */
const NOT: unique symbol = Symbol('not validated');
/**
 * The most replies to one read the owner keeps while they wait for a tab's
 * save: an older one, and the newer one a refresh brings before the older is saved.
 */
const KEPT = 2;
const RECEIPTS = 256;
/** Adopt `value`, which the owner validated with this build's schemas, as it came. */
const trust = (value: unknown) => {
	if (typeof value === 'object' && value !== null) validatedReplies.add(value);
};

/**
 * How many objects, and how deep, `cloneable` walks without tracking which it
 * has seen. Tracking costs most of the walk, and only a value that shares or
 * cycles needs it: a cycle runs past the depth, and enough sharing to matter
 * past the count.
 */
const QUICK_OBJECTS = 1 << 20;
const QUICK_DEPTH = 256;
/** Thrown when an untracked walk passes either limit, to start it over tracking. */
const TRACK = {};
let quickLeft = 0;

/**
 * Whether a structured clone of `value` equals it: plain data, with nothing a
 * clone would drop or turn into a plain object, such as a class instance.
 */
function cloneable(value: unknown): boolean {
	quickLeft = QUICK_OBJECTS;
	try {
		return walk(value, undefined, 0);
	} catch (error) {
		if (error !== TRACK) throw error;
		return walk(value, new Set(), 0);
	}
}

function walk(value: unknown, seen: Set<object> | undefined, depth: number): boolean {
	if (typeof value !== 'object' || value === null)
		return typeof value !== 'function' && typeof value !== 'symbol';
	if (seen) {
		if (seen.has(value)) return true;
		seen.add(value);
	} else if (--quickLeft < 0 || ++depth > QUICK_DEPTH) throw TRACK;
	const proto = Object.getPrototypeOf(value);
	if (proto === Array.prototype) {
		// Items by index: reading a long list through the string keys `for...in`
		// gives costs several times as much.
		const array = value as unknown[];
		let present = array.length;
		for (let index = 0; index < array.length; index++) {
			const item = array[index];
			if (item === undefined && !(index in array)) present--;
			else if (!walk(item, seen, depth)) return false;
		}
		// A clone also copies a list's other properties, which `for...in` gives
		// after its indices. Counting the keys first is cheaper than enumerating them.
		if (Object.keys(array).length === present) return true;
		let keys = 0;
		for (const key in array)
			if (++keys > present && !walk((array as any)[key], seen, depth)) return false;
		return true;
	}
	if (proto === Object.prototype) {
		for (const key in value) if (!walk((value as any)[key], seen, depth)) return false;
		return true;
	}
	if (proto === Map.prototype) {
		for (const [key, item] of value as Map<unknown, unknown>)
			if (!walk(key, seen, depth) || !walk(item, seen, depth)) return false;
		return true;
	}
	if (proto === Set.prototype) {
		for (const item of value as Set<unknown>) if (!walk(item, seen, depth)) return false;
		return true;
	}
	return proto === Date.prototype || proto === RegExp.prototype || ArrayBuffer.isView(value);
}

/** Each partition's dedicated data worker, where the page has no SharedWorker. */
const dedicated = new Map<string, Worker>();

/** Serve an owner to every tab that connects: what the app's data worker module calls. */
export function serveDataOwner(options: Parameters<typeof createDataOwner>[0]): DataOwner {
	const owner = createDataOwner({
		...options,
		fence: options.fence === 'explicit' ? 'explicit' : true,
	});
	globalThis.addEventListener('connect', (event) =>
		owner.connect((event as MessageEvent).ports[0]!),
	);
	// As a dedicated worker, each replica's page sends its port in a message.
	globalThis.addEventListener('message', (event) => {
		const port = (event as MessageEvent).ports?.[0];
		if (port) owner.connect(port);
	});
	return owner;
}
