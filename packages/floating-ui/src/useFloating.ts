// Ported from @floating-ui/react-dom (the positioning useFloating + the ref-aware
// `arrow` wrapper). React hooks → octane hooks.
// Every internal hook gets a distinct sub-slot derived from the caller's slot (see
// ./internal). The returned `context`/refs carry the root slot so the interaction
// hooks (later phases) can compose without their own slot.
import { arrow as arrowCore, computePosition } from '@floating-ui/dom';
import type {
	ComputePositionConfig,
	Derivable,
	Middleware,
	MiddlewareState,
} from '@floating-ui/dom';
import {
	useCallback,
	useEffectEvent,
	useLayoutEffect,
	useLinkedState,
	useMemo,
	useRef,
	useState,
} from 'octane';

import type { UseFloatingOptions, UseFloatingReturn } from './react-dom';
import { splitSlot, subSlot } from './internal';
import { deepEqual, getDPR, roundByDPR } from './utils/position';
import type {
	ArrowOptions,
	FloatingStyles,
	MutableRefObject,
	ReferenceType,
	UsePositionFloatingData,
	UsePositionFloatingOptions,
	UsePositionFloatingReturn,
} from './types';

// Keep a ref pointed at the latest `value` without retriggering effects.
function useLatestRef<T>(value: T, slot: symbol | undefined): { current: T } {
	const ref = useRef(value, subSlot(slot, 'lr:ref'));
	useLayoutEffect(
		() => {
			ref.current = value;
		},
		undefined,
		subSlot(slot, 'lr:eff'),
	);
	return ref;
}

// The positioning core (ported from @floating-ui/react-dom's useFloating). The
// PUBLIC useFloating (in ./context) wraps this and adds the interaction context.
// Called as `usePositionFloating([options, slot])` — the array form keeps the
// compiler-injected trailing slot detectable for plain-`.ts` callers.
// RT defaults to `any` (not upstream's `ReferenceType`) so that pre-typing
// callers that supply untyped elements — and therefore give inference no
// candidate — keep their loose reference typing (e.g. @octanejs/base-ui builds
// its own stricter FloatingContext from this return). Callers with typed
// elements infer RT precisely.
export function usePositionFloating<RT extends ReferenceType = any>(
	args: [UsePositionFloatingOptions<RT>?, (symbol | undefined)?],
): UsePositionFloatingReturn<RT>;
// Loose fallback: pre-typing callers built untyped option bags in plain `.ts`;
// they keep compiling while still receiving the typed return.
export function usePositionFloating(args: unknown[]): UsePositionFloatingReturn<any>;
export function usePositionFloating(args: unknown[]): UsePositionFloatingReturn<any> {
	const [user, slot] = splitSlot(args);
	return usePositionCore(user[0], slot, 'interactions');
}

export function useFloating<RT extends ReferenceType = ReferenceType>(
	options?: UseFloatingOptions,
): UseFloatingReturn<RT>;
export function useFloating(
	options?: UseFloatingOptions | symbol,
	slot: symbol | undefined = undefined,
): UseFloatingReturn<any> {
	// A compiled call without options passes its slot as the first argument.
	if (typeof options === 'symbol') return usePositionCore(undefined, options, 'positioning');
	return usePositionCore(options, slot, 'positioning');
}

function usePositionCore(
	input: UsePositionFloatingOptions | UseFloatingOptions | undefined,
	slot: symbol | undefined,
	mode: 'interactions' | 'positioning',
): UsePositionFloatingReturn<any> {
	const options = input ?? {};

	const placement = options.placement ?? 'bottom';
	const strategy = options.strategy ?? 'absolute';
	const middleware = options.middleware ?? [];
	const platform = options.platform;
	const externalReference = options.elements ? options.elements.reference : undefined;
	const externalFloating = options.elements ? options.elements.floating : undefined;
	const transform = options.transform ?? true;
	const whileElementsMounted = options.whileElementsMounted;
	const open = options.open;

	// OCTANE DIVERGENCE[floating-ui-strong-positioning][ordinary:floating-ui-strong-positioning]:
	// upstream clears `isPositioned` from a layout effect when `open`
	// becomes false, and stabilizes middleware with a render-phase setter. Linked state
	// does both in the render that sees the change, and `valueEqual` keeps a deep-equal
	// position or middleware array at its previous identity.
	const [data, setData] = useLinkedState(
		open,
		(
			nextOpen,
			previous: { value: UsePositionFloatingData } | undefined,
		): UsePositionFloatingData => {
			if (previous === undefined) {
				return { x: 0, y: 0, strategy, placement, middlewareData: {}, isPositioned: false };
			}
			return nextOpen === false && previous.value.isPositioned
				? { ...previous.value, isPositioned: false }
				: previous.value;
		},
		{ valueEqual: deepEqual },
		subSlot(slot, 'data'),
	);
	const [latestMiddleware] = useLinkedState(
		middleware,
		(next) => next,
		{ valueEqual: deepEqual },
		subSlot(slot, 'mw'),
	);

	const [_reference, _setReference] = useState<ReferenceType | null>(null, subSlot(slot, 'ref'));
	const [_floating, _setFloating] = useState<HTMLElement | null>(null, subSlot(slot, 'flo'));

	const referenceRef = useRef<ReferenceType | null>(null, subSlot(slot, 'rref'));
	const floatingRef = useRef<HTMLElement | null>(null, subSlot(slot, 'rflo'));
	const referenceDetachRef = useRef(0, subSlot(slot, 'rdetach'));
	const floatingDetachRef = useRef(0, subSlot(slot, 'fdetach'));

	const setReference = useCallback(
		(node: ReferenceType | null) => {
			const detach = ++referenceDetachRef.current;
			if (node === null && mode === 'interactions') {
				queueMicrotask(() => {
					const current = referenceRef.current;
					if (
						referenceDetachRef.current === detach &&
						current !== null &&
						(!(current instanceof Element) || !current.isConnected)
					) {
						referenceRef.current = null;
						_setReference(null);
					}
				});
				return;
			}
			if (node !== referenceRef.current) {
				referenceRef.current = node;
				_setReference(node);
			}
		},
		[],
		subSlot(slot, 'sref'),
	);
	const setFloating = useCallback(
		(node: HTMLElement | null) => {
			const detach = ++floatingDetachRef.current;
			if (node === null && mode === 'interactions') {
				queueMicrotask(() => {
					const current = floatingRef.current;
					if (floatingDetachRef.current === detach && current !== null && !current.isConnected) {
						floatingRef.current = null;
						_setFloating(null);
					}
				});
				return;
			}
			if (node !== floatingRef.current) {
				floatingRef.current = node;
				_setFloating(node);
			}
		},
		[],
		subSlot(slot, 'sflo'),
	);

	const referenceEl = externalReference || _reference;
	const floatingEl = externalFloating || _floating;

	const hasWhileElementsMounted = whileElementsMounted != null;
	// An effect event reads the latest `whileElementsMounted` without making a new
	// function identity resubscribe, as upstream's latest-value ref does.
	const mountWhileElements = useEffectEvent(
		(reference: ReferenceType, floating: HTMLElement, onUpdate: () => void) =>
			whileElementsMounted!(reference, floating, onUpdate),
		subSlot(slot, 'wem'),
	);
	const platformRef = useLatestRef(platform, subSlot(slot, 'plat'));
	const openRef = useLatestRef(open, subSlot(slot, 'open'));
	const isMountedRef = useRef(false, subSlot(slot, 'mnt'));

	// OCTANE DIVERGENCE[floating-ui-strong-positioning][ordinary:floating-ui-strong-positioning]:
	// upstream commits the computed position with `flushSync`,
	// because React renders an update from a promise continuation in a later task.
	// Octane commits it in the same microtask checkpoint, before paint. Publishing from
	// an effect event keeps it urgent while an async Action is in flight, which
	// `flushSync` guaranteed.
	const publishPosition = useEffectEvent(
		(computed: UsePositionFloatingData) => {
			if (isMountedRef.current) setData(computed);
		},
		subSlot(slot, 'pub'),
	);

	// The element effect passes a signal it aborts on cleanup, so a position computed
	// for elements or options that effect has since replaced is not published.
	const update = useCallback(
		(signal?: AbortSignal) => {
			if (!referenceRef.current || !floatingRef.current) {
				return;
			}
			const config: Partial<ComputePositionConfig> = {
				placement,
				strategy,
				middleware: latestMiddleware,
			};
			if (platformRef.current) {
				config.platform = platformRef.current;
			}
			computePosition(referenceRef.current, floatingRef.current, config).then((computed) => {
				if (signal?.aborted) return;
				publishPosition({ ...computed, isPositioned: openRef.current !== false });
			});
		},
		[latestMiddleware, placement, strategy, platformRef, openRef],
		subSlot(slot, 'upd'),
	);

	useLayoutEffect(
		() => {
			isMountedRef.current = true;
			return () => {
				isMountedRef.current = false;
			};
		},
		[],
		subSlot(slot, 'e:mnt'),
	);

	useLayoutEffect(
		() => {
			if (referenceEl) referenceRef.current = referenceEl;
			if (floatingEl) floatingRef.current = floatingEl;
			if (referenceEl && floatingEl) {
				if (hasWhileElementsMounted) {
					return mountWhileElements(referenceEl, floatingEl, update);
				}
				const controller = new AbortController();
				update(controller.signal);
				return () => controller.abort();
			}
		},
		[referenceEl, floatingEl, hasWhileElementsMounted, update],
		subSlot(slot, 'e:el'),
	);

	const refs = useMemo(
		() => ({ reference: referenceRef, floating: floatingRef, setReference, setFloating }),
		[setReference, setFloating],
		subSlot(slot, 'm:refs'),
	);

	const elements = useMemo(
		() => ({ reference: referenceEl, floating: floatingEl }),
		[referenceEl, floatingEl],
		subSlot(slot, 'm:el'),
	);

	const floatingStyles = useMemo<FloatingStyles>(
		() => {
			const initialStyles = { position: strategy, left: 0, top: 0 };
			if (!elements.floating) {
				return initialStyles;
			}
			const x = roundByDPR(elements.floating, data.x);
			const y = roundByDPR(elements.floating, data.y);
			if (transform) {
				return {
					...initialStyles,
					transform: 'translate(' + x + 'px, ' + y + 'px)',
					...(getDPR(elements.floating) >= 1.5 && { willChange: 'transform' }),
				};
			}
			return { position: strategy, left: x, top: y };
		},
		[strategy, transform, elements.floating, data.x, data.y],
		subSlot(slot, 'm:fs'),
	);

	return useMemo(
		() => ({ ...data, update, refs, elements, floatingStyles }),
		[data, update, refs, elements, floatingStyles],
		subSlot(slot, 'm:ret'),
	);
}

// Ref-aware `arrow` middleware: accepts an octane ref ({current}) or an element.
export const arrow = (options: ArrowOptions | Derivable<ArrowOptions>): Middleware => {
	function isRef(value: unknown): value is MutableRefObject<Element | null> {
		return {}.hasOwnProperty.call(value, 'current');
	}
	return {
		name: 'arrow',
		options,
		fn(state: MiddlewareState) {
			const { element, padding } = typeof options === 'function' ? options(state) : options;
			if (element && isRef(element)) {
				if (element.current != null) {
					return arrowCore({ element: element.current, padding }).fn(state);
				}
				return {};
			}
			if (element) {
				return arrowCore({ element, padding }).fn(state);
			}
			return {};
		},
	};
};
