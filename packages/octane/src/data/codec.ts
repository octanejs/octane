/**
 * The text octane/data writes for a value it saves or sends: JSON where JSON
 * keeps the value exactly, which writes and reads several times faster than
 * devalue on a large list, and devalue for anything else. Devalue's text of an
 * object or array starts with `[`, and JSON's of an object with `{`, so
 * `decode` tells a saved value's two apart, including text from before JSON.
 */
import * as devalue from 'devalue';

/** Read a saved value's text, JSON or devalue. */
export function decode(text: string): unknown {
	return text.startsWith('{') ? JSON.parse(text) : devalue.parse(text);
}

/**
 * The start of a reply sent as JSON. JSON alone is not enough: a proxy's JSON
 * error page would then read as a reply, where it must reject.
 */
const JSON_REPLY = 'json\n';

/** A reply's or feed frame's text: JSON after `JSON_REPLY` where JSON keeps it exactly, devalue otherwise. */
export function encodeReply(reply: object): string {
	return jsonExact(reply, new Set())
		? JSON_REPLY + JSON.stringify(reply)
		: devalue.stringify(reply);
}

/** Read a reply or frame `encodeReply` or `devalue.stringify` wrote; anything else throws. */
export function decodeReply(text: string): unknown {
	return text.startsWith(JSON_REPLY)
		? JSON.parse(text.slice(JSON_REPLY.length))
		: devalue.parse(text);
}

/**
 * Whether `JSON.parse(JSON.stringify(value))` equals `value`, as devalue's
 * would: plain objects and arrays, each reached once, of strings, booleans,
 * null and finite numbers other than -0, and arrays with no other properties.
 * JSON would drop `undefined` (which a hole reads as) and a list's other
 * properties, write a Date as text, and copy a value reached twice.
 */
export function jsonExact(value: unknown, seen: Set<object>): boolean {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
	if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
	if (typeof value !== 'object' || seen.has(value)) return false;
	seen.add(value);
	const proto = Object.getPrototypeOf(value);
	if (proto === Array.prototype) {
		const array = value as unknown[];
		for (let index = 0; index < array.length; index++)
			if (!jsonExact(array[index], seen)) return false;
		// Holes failed above, so any further key is a property beside the items.
		return Object.keys(array).length === array.length;
	}
	if (proto !== Object.prototype) return false;
	for (const key in value)
		if (!jsonExact((value as Record<string, unknown>)[key], seen)) return false;
	return true;
}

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
export function cloneable(value: unknown, write = false): boolean {
	quickLeft = QUICK_OBJECTS;
	try {
		return walk(value, undefined, 0, write);
	} catch (error) {
		if (error !== TRACK) throw error;
		return walk(value, new Set(), 0, write);
	}
}

function walk(
	value: unknown,
	seen: Set<object> | undefined,
	depth: number,
	write: boolean,
): boolean {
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
			else if (!walk(item, seen, depth, write)) return false;
		}
		// A clone also copies a list's other properties, which `for...in` gives
		// after its indices. Counting the keys first is cheaper than enumerating them.
		if (Object.keys(array).length === present) return true;
		let keys = 0;
		for (const key in array)
			if (++keys > present && !walk((array as any)[key], seen, depth, write)) return false;
		return true;
	}
	if (proto === Object.prototype || (write && proto === null)) {
		for (const key in value) if (!walk((value as any)[key], seen, depth, write)) return false;
		return true;
	}
	if (proto === Map.prototype) {
		for (const [key, item] of value as Map<unknown, unknown>)
			if (!walk(key, seen, depth, write) || !walk(item, seen, depth, write)) return false;
		return true;
	}
	if (proto === Set.prototype) {
		for (const item of value as Set<unknown>) if (!walk(item, seen, depth, write)) return false;
		return true;
	}
	if (proto === Date.prototype || proto === RegExp.prototype || ArrayBuffer.isView(value))
		return true;
	// Writes can include browser values such as Blobs. Only validate a copy
	// when this platform preserves its type.
	if (!write) return false;
	if (proto === ArrayBuffer.prototype) return true;
	if (Object.prototype.toString.call(value) === '[object Object]' || 'cause' in value) return false;
	try {
		return Object.getPrototypeOf(structuredClone(value)) === proto;
	} catch {
		return false;
	}
}
