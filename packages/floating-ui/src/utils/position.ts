// Ported from @floating-ui/react-dom's utils. Kept apart from the hook helpers in
// ./index so the Strong `useFloating` loads only modules the package declares Strong.

// Fork of `fast-deep-equal` (from @floating-ui/react-dom) — compares functions by
// source. Used by the positioning core.
export function deepEqual(a: any, b: any): boolean {
	if (a === b) {
		return true;
	}
	if (typeof a !== typeof b) {
		return false;
	}
	if (typeof a === 'function' && a.toString() === b.toString()) {
		return true;
	}
	let length: number;
	let i: number;
	let keys: string[];
	if (a && b && typeof a === 'object') {
		if (Array.isArray(a)) {
			length = a.length;
			if (length !== b.length) return false;
			for (i = length; i-- !== 0;) {
				if (!deepEqual(a[i], b[i])) {
					return false;
				}
			}
			return true;
		}
		keys = Object.keys(a);
		length = keys.length;
		if (length !== Object.keys(b).length) {
			return false;
		}
		for (i = length; i-- !== 0;) {
			if (!{}.hasOwnProperty.call(b, keys[i])) {
				return false;
			}
		}
		for (i = length; i-- !== 0;) {
			const key = keys[i];
			if (key === '_owner' && a.$$typeof) {
				continue;
			}
			if (!deepEqual(a[key], b[key])) {
				return false;
			}
		}
		return true;
	}
	return a !== a && b !== b;
}

export function getDPR(element: Element): number {
	if (typeof window === 'undefined') {
		return 1;
	}
	const win = element.ownerDocument.defaultView || window;
	return win.devicePixelRatio || 1;
}

export function roundByDPR(element: Element, value: number): number {
	const dpr = getDPR(element);
	return Math.round(value * dpr) / dpr;
}
