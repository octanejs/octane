import { noop } from '@zag-js/utils/functions';
import { useEffect, useRef } from 'octane';

import { subSlot } from './internal';

export const useTrack = (deps: any[], effect: VoidFunction, slot?: symbol) => {
	const values = (deps ?? []).map((dependency) =>
		typeof dependency === 'function' ? dependency() : dependency,
	);
	// Seeded with the initial values, so changes made inside a hidden <Activity> aren't missed.
	const previous = useRef<any[]>(values, subSlot(slot, 'previous'));

	useEffect(
		() => {
			const prev = previous.current;
			previous.current = values;
			const changed =
				prev.length !== values.length ||
				values.some((value, index) => !Object.is(value, prev[index]));
			if (changed) return effect();
		},
		values,
		subSlot(slot, 'tracked-effect'),
	);
};

/**
 * Runs `reconcile` after every render. The returned `notify` is a no-op: Octane
 * re-renders on prop changes, so there is nothing to subscribe to.
 */
export const useEffectSync = (reconcile: VoidFunction, slot?: symbol): VoidFunction => {
	useEffect(reconcile, undefined, subSlot(slot, 'effect-sync'));
	return noop;
};
