'use client';
import * as React from 'octane';
import { useTimeout, Timeout } from '@octanejs/base-ui-utils/useTimeout';
import { Store, useStore } from '@octanejs/base-ui-utils/store';

import { getDelay } from '../hooks/useHoverShared';
import type { FloatingRootContext, Delay, FloatingContext } from '../types';
import {
	type BaseUIChangeEventDetails,
	createChangeEventDetails,
} from '../../internals/createBaseUIEventDetails';
import { REASONS } from '../../internals/reasons';

interface ContextValue {
	hasProvider: boolean;
	timeoutMs: number;
	delayRef: React.RefObject<Delay>;
	initialDelayRef: React.RefObject<Delay>;
	timeout: Timeout;
	currentIdRef: React.RefObject<string | null | undefined>;
	currentContextRef: React.RefObject<{
		onOpenChange: (open: boolean, eventDetails: BaseUIChangeEventDetails<any>) => void;
		setIsInstantPhase: (value: boolean) => void;
	} | null>;
	instantPhase: Store<ReadonlySet<string | undefined>>;
}

const FloatingDelayGroupContext = React.createContext<ContextValue>({
	hasProvider: false,
	timeoutMs: 0,
	delayRef: { current: 0 },
	initialDelayRef: { current: 0 },
	timeout: new Timeout(),
	currentIdRef: { current: null },
	currentContextRef: { current: null },
	instantPhase: new Store<ReadonlySet<string | undefined>>(new Set()),
});

// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-floating-portal-delay]: the group
// keeps the ids of the members in the instant phase, and each member reads its own. Upstream gives
// each member its own state and hands its setter to the group, so one member's layout effect sets
// the state of another, which Strong rejects.
function setInstantPhase(
	instantPhase: Store<ReadonlySet<string | undefined>>,
	id: string | undefined,
	value: boolean,
) {
	if (instantPhase.state.has(id) === value) {
		return;
	}
	const ids = new Set(instantPhase.state);
	if (value) {
		ids.add(id);
	} else {
		ids.delete(id);
	}
	instantPhase.setState(ids);
}

function hasInstantPhase(ids: ReadonlySet<string | undefined>, id: string | undefined) {
	return ids.has(id);
}

function resetDelayRef(delayRef: React.RefObject<Delay>, initialDelayRef: React.RefObject<Delay>) {
	delayRef.current = initialDelayRef.current;
}

export interface FloatingDelayGroupProps {
	children?: React.OctaneNode;
	/**
	 * The delay to use for the group when it's not in the instant phase.
	 */
	delay: Delay;
	/**
	 * An optional explicit timeout to use for the group, which represents when
	 * grouping logic will no longer be active after the close delay completes.
	 * This is useful if you want grouping to “last” longer than the close delay,
	 * for example if there is no close delay at all.
	 */
	timeoutMs?: number | undefined;
}

/**
 * Experimental next version of `FloatingDelayGroup` to become the default
 * in the future. This component is not yet stable.
 * Provides context for a group of floating elements that should share a
 * `delay`. Unlike `FloatingDelayGroup`, `useDelayGroup` with this
 * component does not cause a re-render of unrelated consumers of the
 * context when the delay changes.
 * @see https://floating-ui.com/docs/FloatingDelayGroup
 * @internal
 */
export function FloatingDelayGroup(props: FloatingDelayGroupProps): React.ReactElement {
	const { children, delay, timeoutMs = 0 } = props;

	const delayRef = React.useRef(delay);
	const initialDelayRef = React.useRef(delay);
	const currentIdRef = React.useRef<string | null>(null);
	const currentContextRef = React.useRef(null);
	const timeout = useTimeout();
	const instantPhase = React.useInitialValue(
		() => new Store<ReadonlySet<string | undefined>>(new Set()),
	);

	React.useLayoutEffect(() => {
		initialDelayRef.current = delay;

		if (!currentIdRef.current) {
			delayRef.current = delay;
			return;
		}

		delayRef.current = {
			open: getDelay(delayRef.current, 'open'),
			close: getDelay(delay, 'close'),
		};
	});

	return (
		<FloatingDelayGroupContext
			value={React.useMemo(
				() => ({
					hasProvider: true,
					delayRef,
					initialDelayRef,
					currentIdRef,
					timeoutMs,
					currentContextRef,
					timeout,
					instantPhase,
				}),
				[timeoutMs, timeout, instantPhase],
			)}
		>
			{children}
		</FloatingDelayGroupContext>
	);
}

interface UseDelayGroupOptions {
	/**
	 * Whether the trigger this hook is used in has opened the tooltip.
	 */
	open: boolean;
}

interface UseDelayGroupReturn {
	/**
	 * The id of the floating element keeping the delay group active.
	 */
	activeIdRef: React.RefObject<string | null | undefined>;
	/**
	 * The delay reference object.
	 */
	delayRef: React.RefObject<Delay>;
	/**
	 * Whether animations should be removed.
	 */
	isInstantPhase: boolean;
	/**
	 * Whether a `<FloatingDelayGroup>` provider is present.
	 */
	hasProvider: boolean;
}

/**
 * Enables grouping when called inside a component that's a child of a
 * `FloatingDelayGroup`.
 * @see https://floating-ui.com/docs/FloatingDelayGroup
 * @internal
 */
export function useDelayGroup(
	context: FloatingRootContext | FloatingContext,
	options: UseDelayGroupOptions = { open: false },
): UseDelayGroupReturn {
	const { open } = options;

	const store = 'rootStore' in context ? context.rootStore : context;
	const floatingId = store.useState('floatingId');

	const groupContext = React.useContext(FloatingDelayGroupContext);
	const {
		currentIdRef,
		delayRef,
		timeoutMs,
		initialDelayRef,
		currentContextRef,
		hasProvider,
		timeout,
		instantPhase,
	} = groupContext;

	const isInstantPhase = useStore(instantPhase, hasInstantPhase, floatingId);
	const openRef = React.useRef(open);

	React.useLayoutEffect(() => {
		openRef.current = open;
	});

	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-floating-portal-delay]: these
	// effects read the group's refs when they run and from their cleanups, which inference would make
	// inputs. Each body runs as an Effect Event, and each effect re-runs on the values upstream's array
	// lists.
	const releaseGroupOnClose = React.useEffectEvent(() => {
		function unset() {
			currentContextRef.current?.setIsInstantPhase(false);
			currentIdRef.current = null;
			currentContextRef.current = null;
			delayRef.current = initialDelayRef.current;
			timeout.clear();
		}

		if (!currentIdRef.current) {
			return undefined;
		}

		if (!open && currentIdRef.current === floatingId) {
			setInstantPhase(instantPhase, floatingId, false);

			if (timeoutMs) {
				const closingId = floatingId;
				timeout.start(timeoutMs, () => {
					// If another tooltip has taken over the group, skip resetting.
					if (
						store.select('open') ||
						(currentIdRef.current && currentIdRef.current !== closingId)
					) {
						return;
					}
					unset();
				});
				return () => {
					if (openRef.current || currentIdRef.current !== closingId) {
						timeout.clear();
					}
				};
			}

			unset();
		}

		return undefined;
	});

	React.useLayoutEffect(() => {
		void open;
		void floatingId;
		void currentIdRef;
		void delayRef;
		void timeoutMs;
		void initialDelayRef;
		void currentContextRef;
		void timeout;
		void store;
		return releaseGroupOnClose();
	});

	const joinGroupOnOpen = React.useEffectEvent(() => {
		if (!open) {
			return;
		}

		const prevContext = currentContextRef.current;
		const prevId = currentIdRef.current;

		// A new tooltip is opening, so cancel any pending timeout that would reset
		// the group's delay back to the initial value.
		timeout.clear();
		currentContextRef.current = {
			onOpenChange: store.setOpen,
			setIsInstantPhase: (value) => setInstantPhase(instantPhase, floatingId, value),
		};
		currentIdRef.current = floatingId;
		delayRef.current = {
			open: 0,
			close: getDelay(initialDelayRef.current, 'close'),
		};

		if (prevId !== null && prevId !== floatingId) {
			setInstantPhase(instantPhase, floatingId, true);
			prevContext?.setIsInstantPhase(true);
			prevContext?.onOpenChange(false, createChangeEventDetails(REASONS.none));
		} else {
			setInstantPhase(instantPhase, floatingId, false);
			prevContext?.setIsInstantPhase(false);
		}
	});

	React.useLayoutEffect(() => {
		void open;
		void floatingId;
		void store;
		void currentIdRef;
		void delayRef;
		void initialDelayRef;
		void currentContextRef;
		void timeout;
		joinGroupOnOpen();
	});

	const releaseGroupOnUnmount = React.useEffectEvent(() => {
		return () => {
			setInstantPhase(instantPhase, floatingId, false);
			if (currentIdRef.current === floatingId) {
				currentContextRef.current = null;

				if (!openRef.current) {
					return;
				}

				currentIdRef.current = null;
				resetDelayRef(delayRef, initialDelayRef);
				timeout.clear();
			}
		};
	});

	React.useLayoutEffect(() => {
		void currentContextRef;
		void currentIdRef;
		void delayRef;
		void floatingId;
		void initialDelayRef;
		void timeout;
		return releaseGroupOnUnmount();
	});

	return React.useMemo(
		() => ({
			activeIdRef: currentIdRef,
			hasProvider,
			delayRef,
			isInstantPhase,
		}),
		[currentIdRef, hasProvider, delayRef, isInstantPhase],
	);
}
