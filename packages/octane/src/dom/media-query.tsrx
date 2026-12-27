'use strong';

import { useInitialValue, useMemo, useSyncExternalStore } from 'octane';

function createMediaStore(query: string | null) {
	let list: MediaQueryList | undefined;
	function getList() {
		if (query === null) return;
		return (list ??= globalThis.window?.matchMedia?.(query));
	}
	return {
		read: () => getList()?.matches ?? null,
		subscribe(notify: () => void) {
			const media = getList();
			if (typeof media?.addEventListener === 'function') {
				media.addEventListener('change', notify);
				return () => media.removeEventListener('change', notify);
			}
			media?.addListener?.(notify);
			return () => media?.removeListener?.(notify);
		},
	};
}

export function useMediaQuery(query: string | null) {
	if (query !== null && typeof query !== 'string') {
		throw new TypeError('useMediaQuery expects a string or null');
	}
	const store = useMemo(() => createMediaStore(query));
	return useSyncExternalStore(store.subscribe, store.read, () => null);
}

export function useReducedMotion() {
	const store = useInitialValue(() => createMediaStore('(prefers-reduced-motion: reduce)'));
	return useSyncExternalStore(store.subscribe, store.read, () => null);
}
