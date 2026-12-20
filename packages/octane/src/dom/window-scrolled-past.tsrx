'use strong';

import { useSyncExternalStore } from 'octane';

function subscribe(notify: () => void) {
	const view = globalThis.window;
	view?.addEventListener('scroll', notify, { passive: true });
	return () => view?.removeEventListener('scroll', notify);
}

function disabled() {
	return () => {};
}

export function useWindowScrolledPast(thresholdPx: number | null) {
	if (thresholdPx !== null && (!Number.isFinite(thresholdPx) || thresholdPx < 0)) {
		throw new RangeError('useWindowScrolledPast expects a finite nonnegative threshold or null');
	}
	return useSyncExternalStore(
		thresholdPx === null ? disabled : subscribe,
		() => (thresholdPx === null || !globalThis.window ? null : window.scrollY > thresholdPx),
		() => null,
	);
}
