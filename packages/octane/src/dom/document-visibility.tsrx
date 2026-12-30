'use strong';

import { useSyncExternalStore } from 'octane';

function subscribe(notify: () => void) {
	const doc = globalThis.document;
	doc?.addEventListener('visibilitychange', notify);
	return () => doc?.removeEventListener('visibilitychange', notify);
}

function readVisibility() {
	const state = globalThis.document?.visibilityState;
	return state === 'visible' || state === 'hidden' ? state : null;
}

export function useDocumentVisibility() {
	return useSyncExternalStore(subscribe, readVisibility, () => null);
}
