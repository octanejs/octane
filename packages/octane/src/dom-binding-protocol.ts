/** Compiler-owned DOM presentation markers. This leaf is shared by client and SSR. */
import { formatClientError } from './error-codes.client.generated.js';
import {
	HYDRATION_FOR_ARM_INDEX,
	HYDRATION_FOR_EMPTY,
	HYDRATION_FOR_ITEMS,
	HYDRATION_START,
} from './hydration-protocol.js';

export type BindingKey = string | number;

function bindingOpenPrefix(): string {
	return HYDRATION_START + 'b;';
}

/** Payload prefix opening a presentation-binding range. */
export const BINDING_OPEN_PREFIX = /* @__PURE__ */ bindingOpenPrefix();
const BINDING_RECEIPT = ';b;';
const BINDING_ROOT_SITE = 'root';

/**
 * Comment payload opening an authored presentation view's own component range.
 * The client runtime and the SSR serializer both stamp this onto the view they
 * bind, so the two must never spell it separately.
 */
export function bindingRootMarker(id: string): string {
	return BINDING_OPEN_PREFIX + id + ';' + BINDING_ROOT_SITE;
}

export function encodeBindingKey(key: BindingKey): string {
	if (typeof key === 'string')
		return 's:' + JSON.stringify(key).replace(/-/g, '\\u002d').replace(/</g, '\\u003c');
	if (typeof key === 'number' && Number.isFinite(key)) return 'n:' + String(key);
	throw new TypeError(formatClientError(306));
}

export function decodeBindingKey(encoded: string): BindingKey {
	let key: unknown;
	try {
		key = JSON.parse(encoded.slice(2));
	} catch {
		throw new TypeError(formatClientError(307));
	}
	if (
		(encoded.startsWith('s:') && typeof key === 'string') ||
		(encoded.startsWith('n:') && typeof key === 'number' && Number.isFinite(key))
	) {
		if (encodeBindingKey(key) === encoded) return key;
	}
	throw new TypeError(formatClientError(307));
}

export interface BindingMarker {
	id: string;
	site: string;
	kind: 'root' | 'if' | 'for' | 'item' | 'text' | 'view' | 'slot' | 'opaque' | 'try';
	arm?: number;
	key?: string;
}

/** True iff `data` is a binding-view `@try` primary-arm marker (`[b;<id>;<site>;y0`). */
export function isBindingTryPrimaryMarker(data: string): boolean {
	if (!data.startsWith(BINDING_OPEN_PREFIX)) return false;
	const idStart = BINDING_OPEN_PREFIX.length;
	const idEnd = data.indexOf(';', idStart);
	if (idEnd <= idStart || idEnd === data.length - 1) return false;
	const siteEnd = data.indexOf(';', idEnd + 1);
	if (siteEnd <= idEnd + 1 || siteEnd === data.length - 1) return false;
	return data.slice(siteEnd + 1) === 'y0';
}

/**
 * The arm a binding-view `@try` marker (`[b;<id>;<site>;y<arm>`) records: -1
 * for a bare `y`, 0 to 2 for a rendered arm, or null for any other payload.
 * Equals `parseBindingMarker(data)?.arm` for a `try` marker, without retaining
 * the item-key decoder that parser needs.
 */
export function bindingTryArm(data: string): number | null {
	if (!data.startsWith(BINDING_OPEN_PREFIX)) return null;
	const idEnd = data.indexOf(';', BINDING_OPEN_PREFIX.length);
	if (idEnd <= BINDING_OPEN_PREFIX.length) return null;
	const siteEnd = data.indexOf(';', idEnd + 1);
	if (siteEnd <= idEnd + 1) return null;
	const kind = data.slice(siteEnd + 1);
	if (kind === 'y') return -1;
	return kind.length === 2 && kind[0] === 'y' && kind[1]! >= '0' && kind[1]! <= '2'
		? kind.charCodeAt(1) - 48
		: null;
}

export function parseBindingMarker(data: string): BindingMarker | null {
	const forEmptyPrefix = HYDRATION_FOR_EMPTY + BINDING_RECEIPT;
	const forItemsPrefix = HYDRATION_FOR_ITEMS + BINDING_RECEIPT;
	if (data.startsWith(forEmptyPrefix) || data.startsWith(forItemsPrefix)) {
		const forIdStart = forEmptyPrefix.length;
		const separator = data.indexOf(';', forIdStart);
		if (separator <= forIdStart || separator === data.length - 1) return null;
		return {
			id: data.slice(forIdStart, separator),
			site: data.slice(separator + 1),
			kind: 'for',
			arm: data.charCodeAt(HYDRATION_FOR_ARM_INDEX) - 48,
		};
	}
	if (!data.startsWith(BINDING_OPEN_PREFIX)) return null;
	const idStart = BINDING_OPEN_PREFIX.length;
	const idEnd = data.indexOf(';', idStart);
	if (idEnd <= idStart || idEnd === data.length - 1) return null;
	const id = data.slice(idStart, idEnd);
	if (data.slice(idEnd + 1) === BINDING_ROOT_SITE)
		return { id, site: BINDING_ROOT_SITE, kind: 'root' };
	const siteEnd = data.indexOf(';', idEnd + 1);
	if (siteEnd <= idEnd + 1 || siteEnd === data.length - 1) return null;
	const site = data.slice(idEnd + 1, siteEnd);
	const kind = data.slice(siteEnd + 1);
	if (kind === 't') return { id, site, kind: 'text' };
	if (kind === 'v') return { id, site, kind: 'view' };
	if (kind === 's') return { id, site, kind: 'slot' };
	if (kind === 'o') return { id, site, kind: 'opaque' };
	// `@try` records the arm the server rendered: content, `@pending` or `@catch`.
	// A bare `y` is a client-constructed region that has not selected an arm yet.
	if (kind === 'y') return { id, site, kind: 'try', arm: -1 };
	if (kind.length === 2 && kind[0] === 'y' && kind[1]! >= '0' && kind[1]! <= '2')
		return { id, site, kind: 'try', arm: kind.charCodeAt(1) - 48 };
	if (kind.startsWith('k;')) {
		const key = kind.slice(2);
		try {
			decodeBindingKey(key);
		} catch {
			return null;
		}
		return { id, site, kind: 'item', key };
	}
	if (/^(?:-1|0|[1-9]\d*)$/.test(kind)) {
		const arm = Number(kind);
		if (Number.isSafeInteger(arm)) return { id, site, kind: 'if', arm };
	}
	return null;
}
