import { SignalSerializationError } from './signals/errors.js';
import type { EncodedSignalValue } from './signals/types.js';

function unsupported(): never {
	throw new SignalSerializationError(
		'Signal request arguments and seeds require acyclic plain data: undefined, null, booleans, finite numbers, strings, dense arrays, and plain objects with enumerable string data properties.',
	);
}

/** A plain object with only enumerable string data properties, the record shape on the wire. */
export function isRecord(value: unknown): value is Record<string, unknown> {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return false;
	for (const key of Reflect.ownKeys(value)) {
		if (typeof key !== 'string') return false;
		const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
		if (!descriptor.enumerable || !('value' in descriptor)) return false;
	}
	return true;
}

/** A non-empty wire identity of bounded length. */
export function isKey(value: unknown): value is string {
	return typeof value === 'string' && value.length > 0 && value.length <= 1024;
}

export function encodeSignalValue(
	value: unknown,
	ancestors = new Set<object>(),
): EncodedSignalValue {
	function walk(current: unknown): EncodedSignalValue {
		if (current === undefined) return ['undefined'];
		if (current === null) return ['null'];
		if (typeof current === 'boolean') return ['boolean', current];
		if (typeof current === 'string') return ['string', current];
		if (typeof current === 'number') {
			if (!Number.isFinite(current)) return unsupported();
			return ['number', Object.is(current, -0) ? '-0' : current];
		}
		if (typeof current !== 'object' || ancestors.has(current)) return unsupported();
		const prototype = Object.getPrototypeOf(current);
		if (!Array.isArray(current) && prototype !== Object.prototype && prototype !== null) {
			return unsupported();
		}
		ancestors.add(current);
		try {
			if (Array.isArray(current)) {
				const keys = Reflect.ownKeys(current);
				if (keys.length !== current.length + 1) return unsupported();
				const items: EncodedSignalValue[] = [];
				for (let i = 0; i < current.length; i++) {
					const descriptor = Object.getOwnPropertyDescriptor(current, String(i));
					if (!descriptor || !descriptor.enumerable || !('value' in descriptor))
						return unsupported();
					items.push(walk(descriptor.value));
				}
				return ['array', items];
			}
			const keys = Reflect.ownKeys(current);
			if (keys.some((key) => typeof key !== 'string')) return unsupported();
			const entries: [string, EncodedSignalValue][] = [];
			for (const key of (keys as string[]).sort()) {
				const descriptor = Object.getOwnPropertyDescriptor(current, key)!;
				if (!descriptor.enumerable || !('value' in descriptor)) return unsupported();
				entries.push([key, walk(descriptor.value)]);
			}
			return ['object', entries];
		} finally {
			ancestors.delete(current);
		}
	}
	return walk(value);
}

/**
 * Take an immutable plain-data snapshot without an encode/decode round trip.
 * Keep this traversal separate so encode-only consumers retain neither its code
 * nor a per-value mode branch. Both paths enforce the same input descriptor rules.
 */
export function snapshotSignalValue(value: unknown, ancestors = new Set<object>()): unknown {
	function walk(current: unknown): unknown {
		if (
			current === undefined ||
			current === null ||
			typeof current === 'boolean' ||
			typeof current === 'string'
		)
			return current;
		if (typeof current === 'number') return Number.isFinite(current) ? current : unsupported();
		if (typeof current !== 'object' || ancestors.has(current)) return unsupported();
		const prototype = Object.getPrototypeOf(current);
		if (!Array.isArray(current) && prototype !== Object.prototype && prototype !== null) {
			return unsupported();
		}
		ancestors.add(current);
		try {
			const keys = Reflect.ownKeys(current);
			if (Array.isArray(current)) {
				if (keys.length !== current.length + 1) return unsupported();
				const items: unknown[] = [];
				for (let i = 0; i < current.length; i++) {
					const descriptor = Object.getOwnPropertyDescriptor(current, String(i));
					if (!descriptor || !descriptor.enumerable || !('value' in descriptor))
						return unsupported();
					items.push(walk(descriptor.value));
				}
				return Object.freeze(items);
			}
			if (keys.some((key) => typeof key !== 'string')) return unsupported();
			const object: Record<string, unknown> = {};
			for (const key of (keys as string[]).sort()) {
				const descriptor = Object.getOwnPropertyDescriptor(current, key)!;
				if (!descriptor.enumerable || !('value' in descriptor)) return unsupported();
				Object.defineProperty(object, key, {
					value: walk(descriptor.value),
					enumerable: true,
				});
			}
			return Object.freeze(object);
		} finally {
			ancestors.delete(current);
		}
	}
	return walk(value);
}

export function decodeSignalValue(encoded: EncodedSignalValue): unknown {
	function walk(current: EncodedSignalValue): unknown {
		if (!Array.isArray(current)) return unsupported();
		const [tag, value] = current;
		switch (tag) {
			case 'undefined':
				if (current.length !== 1) return unsupported();
				return undefined;
			case 'null':
				if (current.length !== 1) return unsupported();
				return null;
			case 'boolean':
				if (current.length !== 2 || typeof value !== 'boolean') return unsupported();
				return value;
			case 'number':
				if (current.length !== 2) return unsupported();
				if (value === '-0') return -0;
				if (typeof value !== 'number' || !Number.isFinite(value) || Object.is(value, -0)) {
					return unsupported();
				}
				return value;
			case 'string':
				if (current.length !== 2 || typeof value !== 'string') return unsupported();
				return value;
			case 'array':
				if (current.length !== 2 || !Array.isArray(value)) return unsupported();
				return Object.freeze(value.map((item) => walk(item as EncodedSignalValue)));
			case 'object': {
				if (current.length !== 2 || !Array.isArray(value)) return unsupported();
				const object: Record<string, unknown> = {};
				let previous: string | undefined;
				for (const entry of value) {
					if (
						!Array.isArray(entry) ||
						entry.length !== 2 ||
						typeof entry[0] !== 'string' ||
						(previous !== undefined && entry[0] <= previous)
					) {
						return unsupported();
					}
					previous = entry[0];
					Object.defineProperty(object, entry[0], {
						value: walk(entry[1] as EncodedSignalValue),
						enumerable: true,
					});
				}
				return Object.freeze(object);
			}
			default:
				return unsupported();
		}
	}
	return walk(encoded);
}
