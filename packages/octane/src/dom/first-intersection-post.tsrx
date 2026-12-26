'use strong';

import { useEffectEvent, useInitialValue, useMemo } from 'octane';
import type { OpaqueRef } from 'octane/jsx-runtime';
import { createOpaqueRef } from '../opaque-refs.js';

declare class IntersectionPostScope {
	private readonly scope: never;
}
export type { IntersectionPostScope };

type Output = { path: string; ratio: number; sent: Set<string> };
const outputs = /* @__PURE__ */ new WeakMap<IntersectionPostScope, Output>();

export function useIntersectionPostScope(
	initialPath: string,
	initialRatio: number,
): IntersectionPostScope {
	return useInitialValue(() => {
		if (
			typeof initialPath !== 'string' ||
			initialPath.length > 256 ||
			!/^(?:\/[a-zA-Z0-9_-]+)+$/.test(initialPath)
		)
			throw new TypeError(
				'Expected a same-origin path of letters, digits, hyphens and underscores',
			);
		if (!Number.isFinite(initialRatio) || initialRatio <= 0 || initialRatio > 1)
			throw new RangeError('Expected an intersection ratio greater than zero and at most one');
		const scope = Object.freeze(Object.setPrototypeOf({}, null)) as IntersectionPostScope;
		outputs.set(scope, { path: initialPath, ratio: initialRatio, sent: new Set() });
		return scope;
	});
}

export function useFirstIntersectionPost(
	scope: IntersectionPostScope,
	key: string,
	body: string,
): OpaqueRef {
	const output = outputs.get(scope);
	if (!output || typeof key !== 'string' || !key || key.length > 4096 || typeof body !== 'string')
		throw new TypeError('Expected an intersection post scope, nonempty key and text body');
	// A forwarder may retain the old token even after this hook changes key.
	const committed = useEffectEvent((expected: Output, item: string) => {
		if (expected !== output || item !== key || output.sent.has(key)) return;
		output.sent.add(key);
		post(output.path, body);
	});
	// The attachment closes over this hook's committed event. No observer
	// argument can substitute a different callback at delivery.
	return useMemo(() =>
		createOpaqueRef((element) => {
			const { sent, ratio } = output;
			if (sent.has(key) || typeof IntersectionObserver !== 'function') return;
			// Each attachment owns its queue. A stale sample for a recycled host
			// cannot qualify the next item occupying the same element.
			let active = true;
			const observer = new IntersectionObserver(
				(entries) => {
					if (!active) return;
					for (const entry of entries) {
						if (
							entry.target !== element ||
							!entry.isIntersecting ||
							entry.intersectionRatio < ratio ||
							entry.intersectionRect.width <= 0 ||
							entry.intersectionRect.height <= 0
						)
							continue;
						stop();
						committed(output, key);
						break;
					}
				},
				{ threshold: ratio },
			);
			function stop() {
				if (!active) return;
				active = false;
				observer.disconnect();
			}
			observer.observe(element);
			return stop;
		}),
	);
}

async function post(path: string, body: string) {
	try {
		if (body.length > 4096 || new TextEncoder().encode(body).byteLength > 4096) return;
		const { origin, protocol } = window.location;
		if (protocol !== 'https:' && protocol !== 'http:') return;
		await fetch(origin + path, {
			method: 'POST',
			body,
			mode: 'same-origin',
			credentials: 'omit',
			redirect: 'error',
			referrerPolicy: 'no-referrer',
			keepalive: true,
		});
	} catch {
		// Best effort. The key remains consumed and no result is published.
	}
}
