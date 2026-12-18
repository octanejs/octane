'use strong';

import { useCallback, useInitialValue, useState } from 'octane';

export function useIntersectionRatio(initialThresholds: readonly number[]) {
	const threshold = useInitialValue(() => {
		if (!Array.isArray(initialThresholds)) {
			throw new TypeError('useIntersectionRatio expects an array of thresholds');
		}
		const values: number[] = [];
		for (let i = 0; i < initialThresholds.length; i++) {
			const value = initialThresholds[i];
			if (!Number.isFinite(value) || value < 0 || value > 1) {
				throw new RangeError('useIntersectionRatio expects finite thresholds between 0 and 1');
			}
			values.push(value);
		}
		return values;
	});
	const [ratio, setRatio] = useState<number | null>(null);
	const ref = useCallback((element: Element | null) => {
		if (!element || typeof IntersectionObserver !== 'function') return;
		let active = true;
		const observer = new IntersectionObserver(
			(entries) => {
				const latest = entries[entries.length - 1];
				if (active && latest) setRatio(latest.intersectionRatio);
			},
			{ threshold },
		);
		observer.observe(element);
		return () => {
			active = false;
			observer.disconnect();
			setRatio(null);
		};
	});
	return [ref, ratio] as const;
}
