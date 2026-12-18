'use strong';

import { useInitialValue, useLayoutSnapshot, useState } from 'octane';

function createTargets(tolerance: number, publish: (value: boolean | null) => void) {
	if (!Number.isFinite(tolerance) || tolerance < 0) {
		throw new RangeError('useHorizontalOverflow expects a finite nonnegative pixel tolerance');
	}
	const targets: { scroller: Element | null; content: Element | null } = {
		scroller: null,
		content: null,
	};
	let observer: ResizeObserver | null = null;
	function measure() {
		const { scroller, content } = targets;
		return scroller && content ? scroller.scrollWidth - scroller.clientWidth > tolerance : null;
	}
	function ref(key: keyof typeof targets) {
		return (element: Element | null) => {
			if (!element) return;
			targets[key] = element;
			const { scroller, content } = targets;
			if (scroller && content && typeof ResizeObserver === 'function') {
				const current = new ResizeObserver(() => {
					if (observer === current) publish(measure());
				});
				observer = current;
				current.observe(scroller);
				current.observe(content, { box: 'border-box' });
			}
			return () => {
				targets[key] = null;
				observer?.disconnect();
				observer = null;
				publish(null);
			};
		};
	}
	return { measure, scroller: ref('scroller'), content: ref('content') };
}

export function useHorizontalOverflow(initialTolerancePx = 0) {
	const [observed, setObserved] = useState<boolean | null>(null);
	const targets = useInitialValue(() => createTargets(initialTolerancePx, setObserved));
	const initial = useLayoutSnapshot(() => (observed === null ? targets.measure() : null), {
		initial: null,
	});
	return [targets.scroller, targets.content, observed ?? initial] as const;
}
