/** @jsxImportSource octane */
'use client';
import * as React from 'octane';

/**
 * Returns a function that forces a rerender.
 */
export function useForcedRerendering() {
	// OCTANE DIVERGENCE[strong-mode][ordinary:base-ui-utils-strong-helpers]: the request is an
	// external store whose version the component subscribes to, not write-only state.
	const version = React.useInitialValue(createVersion);
	React.useSyncExternalStore(version.subscribe, version.getSnapshot, version.getSnapshot);
	return version.increment;
}

function createVersion() {
	let current = 0;
	let notify: (() => void) | null = null;
	return {
		subscribe(onChange: () => void) {
			notify = onChange;
			return () => {
				notify = null;
			};
		},
		getSnapshot: () => current,
		increment() {
			current += 1;
			notify?.();
		},
	};
}
