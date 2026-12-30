'use strong';

import { useCallback, useLinkedState } from 'octane';

export function useElementSize(box: 'border-box' | 'content-box') {
	if (box !== 'border-box' && box !== 'content-box') {
		throw new TypeError('useElementSize expects "border-box" or "content-box"');
	}
	const [size, setSize] = useLinkedState(box, (): ResizeObserverSize | null => null);
	const ref = useCallback((element: Element | null) => {
		if (!element || typeof ResizeObserver !== 'function') return;
		let active = true;
		const observer = new ResizeObserver(([entry]) => {
			if (!active || !entry) return;
			const next = (box === 'border-box' ? entry.borderBoxSize : entry.contentBoxSize)?.[0];
			if (!next) return;
			const { inlineSize, blockSize } = next;
			setSize((prev) =>
				prev?.inlineSize === inlineSize && prev.blockSize === blockSize
					? prev
					: { inlineSize, blockSize },
			);
		});
		observer.observe(element, { box });
		return () => {
			active = false;
			observer.disconnect();
			setSize(null);
		};
	});
	return [ref, size] as const;
}
