'use strong';

import { useInitialValue, useSyncExternalStore } from 'octane';

function createMotionStore() {
	let list: MediaQueryList | undefined;
	function query() {
		return (list ??= globalThis.window?.matchMedia?.('(prefers-reduced-motion: reduce)'));
	}
	return {
		read: () => query()?.matches ?? null,
		subscribe(notify: () => void) {
			const media = query();
			if (typeof media?.addEventListener === 'function') {
				media.addEventListener('change', notify);
				return () => media.removeEventListener('change', notify);
			}
			media?.addListener?.(notify);
			return () => media?.removeListener?.(notify);
		},
	};
}

export function useReducedMotion() {
	const store = useInitialValue(createMotionStore);
	return useSyncExternalStore(store.subscribe, store.read, () => null);
}
