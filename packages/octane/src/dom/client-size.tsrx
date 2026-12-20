'use strong';

import { useCallback, useLayoutSnapshot, useLinkedState, useRef } from 'octane';

function read(element: Element | null) {
	return element ? ({ width: element.clientWidth, height: element.clientHeight } as const) : null;
}

function equal(a: ReturnType<typeof read>, b: ReturnType<typeof read>) {
	return a?.width === b?.width && a?.height === b?.height;
}

export function useClientSize() {
	const target = useRef<Element | null>(null);
	const snapshot = useLayoutSnapshot(measure, { initial: null });
	const [size, publish] = useLinkedState(snapshot, (value) => value, { valueEqual: equal });
	// A resize notification can precede another layout change in the same commit.
	function measure(): ReturnType<typeof read> {
		const next = read(target.current);
		return equal(next, size) ? size : next;
	}
	const ref = useCallback((element: Element | null) => {
		if (!element) return;
		target.current = element;
		let active = true;
		const update = () => {
			if (active) publish(read(element));
		};
		const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
		observer?.observe(element);
		return () => {
			active = false;
			target.current = null;
			observer?.disconnect();
			publish(null);
		};
	});
	return [ref, size] as const;
}
