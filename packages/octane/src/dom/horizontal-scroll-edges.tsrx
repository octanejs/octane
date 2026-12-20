'use strong';

import { useCallback, useLayoutSnapshot, useLinkedState, useRef } from 'octane';

function read(element: Element | null) {
	if (!element) return null;
	const { scrollLeft, scrollWidth, clientWidth } = element;
	const rtl = element.ownerDocument.defaultView?.getComputedStyle(element).direction === 'rtl';
	const offset = rtl ? -scrollLeft : scrollLeft;
	return {
		canScrollStart: offset > 1,
		canScrollEnd: offset < scrollWidth - clientWidth - 1,
	} as const;
}

function equal(a: ReturnType<typeof read>, b: ReturnType<typeof read>) {
	return a?.canScrollStart === b?.canScrollStart && a?.canScrollEnd === b?.canScrollEnd;
}

export function useHorizontalScrollEdges() {
	const target = useRef<Element | null>(null);
	const content = useRef<Element | null>(null);
	const observer = useRef<ResizeObserver | null>(null);
	const snapshot = useLayoutSnapshot(measure, { initial: null });
	const [edges, publish] = useLinkedState(snapshot, (value) => value, { valueEqual: equal });
	// Reuse the live reading only if it still describes the committed DOM.
	function measure(): ReturnType<typeof read> {
		const next = read(target.current);
		return equal(next, edges) ? edges : next;
	}
	const ref = useCallback((element: Element | null) => {
		if (!element) return;
		target.current = element;
		let active = true;
		const update = () => {
			if (active) publish(read(element));
		};
		observer.current = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
		observer.current?.observe(element);
		if (content.current) observer.current?.observe(content.current, { box: 'border-box' });
		element.addEventListener('scroll', update, { passive: true });
		return () => {
			active = false;
			target.current = null;
			element.removeEventListener('scroll', update);
			observer.current?.disconnect();
			observer.current = null;
			publish(null);
		};
	});
	const contentRef = useCallback((element: Element | null) => {
		if (!element) return;
		content.current = element;
		observer.current?.observe(element, { box: 'border-box' });
		return () => {
			observer.current?.unobserve(element);
			content.current = null;
		};
	});
	return [ref, contentRef, edges] as const;
}
