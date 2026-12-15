export const REACTIVE_NONE = 0;
export const REACTIVE_MUTABLE = 1;
export const REACTIVE_WATCHING = 2;
export const REACTIVE_RECURSED_CHECK = 4;
export const REACTIVE_RECURSED = 8;
export const REACTIVE_DIRTY = 16;
export const REACTIVE_PENDING = 32;
/**
 * Octane's own: every read and write of the node takes the general path,
 * because its owner traces or is retiring, or it is a declaration view or probe.
 * Assignments of a node's whole flags word keep it.
 */
export const REACTIVE_SLOW = 64;
/** Octane's own: a ScopedNode has allocated ColdState storage. */
export const REACTIVE_HAS_COLD = 128;
/** Octane's own: a keyless derived value (PlainComputed) holds the error its computation threw. */
export const REACTIVE_FAILED = 256;
/** Octane's own: an effect waiting in the batch's queue. */
export const REACTIVE_QUEUED = 512;
/** Octane's own: a keyless cell (PlainCell), whose readers its owner's retirement must reach. */
export const REACTIVE_KEYLESS_CELL = 1024;
/** Octane's own: a keyless computation with forward-only dependencies. */
export const REACTIVE_DETACHED = 2048;
/** Octane's own: a keyless cell (PlainCell) whose writes also consult its `equals`. */
export const REACTIVE_CUSTOM_EQUALS = 4096;

/** A native invalidation observer whose render has not committed. */
export const REACTIVE_SPECULATIVE = 8192;
/** Octane's own: node-kind and state bits, avoiding instanceof and cold-storage probes on hot paths. */
export const REACTIVE_EFFECT = 16384;
export const REACTIVE_KEYLESS_COMPUTED = 32768;
export const REACTIVE_OBSERVER = 65536;
export const REACTIVE_VALUE_ONLY = 131072;
export const REACTIVE_SIGNAL = 262144;
export const REACTIVE_STORED_STATE = 524288;
export const REACTIVE_HAS_PENDING = 1048576;
/** A keyless check encountered a thenable the component has not yet read. */
export const REACTIVE_UNREAD_THENABLE = 2097152;
/** ScopedNode flag bits preserved across whole-word flag resets. */
export const REACTIVE_SCOPED_STATIC =
	REACTIVE_SLOW |
	REACTIVE_HAS_COLD |
	REACTIVE_VALUE_ONLY |
	REACTIVE_SIGNAL |
	REACTIVE_STORED_STATE |
	REACTIVE_HAS_PENDING;

/**
 * Signal mode bits (defined here as pure numeric constants so bundlers fold
 * every bitwise test in hot paths into an immediate integer literal).
 */
export const READ_OBSERVED = 1;
export const READ_ADOPTING = 2;
export const READ_HISTORICAL = 4;
export const READ_PENDING = 8;
export const WRITE_GUARDED = 16;
/** A transaction is open: each write records what it replaced (graph.ts signalTransaction). */
export const WRITE_JOURNALED = 32;
/** Metadata-only signal diagnostics are active. Ordinary writes retain the zero-mode fast path. */
export const CHANGE_OBSERVED = 64;
/** Any state in which a read is not a plain read of a live node. */
export const READS_SPECIAL = READ_OBSERVED | READ_ADOPTING | READ_HISTORICAL | READ_PENDING;
