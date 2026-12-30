'use strong';

import { useCallback, useMemo } from 'octane';

const MEMO_SLOT = Symbol('hook-memo-bench:strong-manual-value');
const CALLBACK_SLOT = Symbol('hook-memo-bench:strong-manual-callback');

// Strong bindings retain authored slots and explicit dependency semantics.
// Strong rejects a `useMemo` list that omits a capture but keeps
// `useCallback`'s, so the memo reads `tick` through the callback it lists.
export function useStrongManualPair(dep: number, tick: number) {
	const callback = useCallback(() => dep * 1000 + tick, [dep], CALLBACK_SLOT);
	const box = useMemo(
		() => ({ value: dep, tick: callback() - dep * 1000 }),
		[dep, callback],
		MEMO_SLOT,
	);
	return { box, callback };
}
