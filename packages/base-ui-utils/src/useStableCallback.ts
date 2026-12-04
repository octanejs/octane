/** @jsxImportSource octane */
'use client';
import { useInitialValue, useInsertionEffect, useRef } from 'octane';

type Callback = (...args: any[]) => any;

/**
 * Stabilizes the function passed so it's always the same between renders.
 *
 * The function becomes non-reactive to any values it captures.
 * It can safely be passed as a dependency of `React.useMemo` and `React.useEffect` without re-triggering them if its captured values change.
 *
 * The function must only be called inside effects and event handlers, never during render (which throws an error).
 *
 * This hook is a more permissive version of React 19.2's `React.useEffectEvent` in that it can be passed through contexts and called in event handler props, not just effects.
 */
export function useStableCallback<T extends Callback>(callback: T | undefined): T {
	// OCTANE DIVERGENCE[strong-mode][ordinary:base-ui-utils-strong-helpers]: a ref holds the
	// latest callback and an insertion effect publishes it, so render reads no ref. Octane's
	// `useEffectEvent` returns a new wrapper each render, and this identity must stay stable.
	const latest = useRef<Callback | undefined>(assertNotCalled);
	useInsertionEffect(() => {
		latest.current = callback;
	});
	return useInitialValue<T>(() => ((...args) => latest.current?.(...args)) as T);
}

function assertNotCalled() {
	if (process.env.NODE_ENV !== 'production') {
		// TODO: fix mui/no-guarded-throw
		// eslint-disable-next-line mui/no-guarded-throw
		throw /* minify-error-disabled */ new Error(
			'Base UI: Cannot call an event handler while rendering.',
		);
	}
}

// Bundlers replace this expression; keep the build constant local to this module.
declare const process: { env: { NODE_ENV?: string } };
