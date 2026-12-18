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
	const ref = useCallback((element: Element | null) =>
		observe(element, threshold, 'intersectionRatio', setRatio),
	);
	return [ref, ratio] as const;
}

export function useIsIntersecting() {
	const [inside, setInside] = useState<boolean | null>(null);
	const ref = useCallback((element: Element | null) =>
		observe(element, 0, 'isIntersecting', setInside),
	);
	return [ref, inside] as const;
}

function observe<K extends 'intersectionRatio' | 'isIntersecting'>(
	element: Element | null,
	threshold: number | number[],
	field: K,
	publish: (value: IntersectionObserverEntry[K] | null) => void,
) {
	if (!element || typeof IntersectionObserver !== 'function') return;
	let active = true;
	const observer = new IntersectionObserver(
		(entries) => {
			const latest = entries[entries.length - 1];
			if (active && latest) publish(latest[field]);
		},
		{ threshold },
	);
	observer.observe(element);
	return () => {
		active = false;
		observer.disconnect();
		publish(null);
	};
}
