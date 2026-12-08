import { noop } from '@zag-js/utils';
import { useEffect, useRef } from 'octane';

import { subSlot } from './internal';

export const useTrack = (deps: any[], effect: VoidFunction, slot?: symbol) => {
	const values = (deps ?? []).map((dependency) =>
		typeof dependency === 'function' ? dependency() : dependency,
	);
	const previous = useRef<any[] | null>(null, subSlot(slot, 'previous'));

	// Compare against the last run, not a mounted flag, so effects reconnecting
	// after a hidden <Activity> still see changes made while hidden.
	useEffect(
		() => {
			const prev = previous.current;
			previous.current = values;
			if (prev === null) return;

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
