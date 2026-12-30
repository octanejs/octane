import { useCallback, useMemo } from 'octane';

const MEMO_SLOT = Symbol('hook-memo-bench:manual-value');
const CALLBACK_SLOT = Symbol('hook-memo-bench:manual-callback');

// This module follows a binding package's manual-slot contract. The production
// adapter may lower its memo expressions, but must not add another slot layer.
// It has the Strong fixture's shape, so the two cases differ only in mode.
export function useManualPair(dep: number, tick: number) {
	const callback = useCallback(() => dep * 1000 + tick, [dep], CALLBACK_SLOT);
	const box = useMemo(
		() => ({ value: dep, tick: callback() - dep * 1000 }),
		[dep, callback],
		MEMO_SLOT,
	);
	return { box, callback };
}
