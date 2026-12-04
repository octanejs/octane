/** @jsxImportSource octane */
'use client';
import * as React from 'octane';
import { usePositionFloating, type VirtualElement } from '@octanejs/floating-ui';
import { isElement } from '@floating-ui/utils/dom';
import type { FloatingRootStore } from '../components/FloatingRootStore';
import { useFloatingTree } from '../components/FloatingTree.tsrx';
import type {
	FloatingContext,
	NarrowedElement,
	ReferenceType,
	UseFloatingOptions,
	UseFloatingReturn,
} from '../types';
import { useFloatingRootContext } from './useFloatingRootContext';

/**
 * Provides data to position a floating element and context to add interactions.
 * @see https://floating-ui.com/docs/useFloating
 */
export function useFloating(options: UseFloatingOptions = {}): UseFloatingReturn {
	const internalStore = useFloatingRootContext(options);
	const store = options.rootContext || internalStore;

	return useFloatingWithStore(options, store);
}

/**
 * Base UI's private `useFloating` path. The caller must supply the root store, so this skips the
 * internal root-context hook used by the public Floating UI-compatible API.
 */
export function useBaseUIFloating(
	options: UseFloatingOptions & { rootContext: FloatingRootStore },
): UseFloatingReturn {
	return useFloatingWithStore(options, options.rootContext);
}

function useFloatingWithStore(
	options: UseFloatingOptions,
	store: FloatingRootStore,
): UseFloatingReturn {
	const { nodeId, externalTree } = options;

	const referenceElement = store.useState('referenceElement');
	const floatingElement = store.useState('floatingElement');
	const domReferenceElement = store.useState('domReferenceElement');
	const open = store.useState('open');
	const floatingId = store.useState('floatingId');

	const [positionReference, setPositionReferenceRaw] = React.useState<ReferenceType | null>(null);
	const [localDomReference, setLocalDomReference] = React.useState<
		NarrowedElement<ReferenceType> | null | undefined
	>(undefined);
	const [localFloatingElement, setLocalFloatingElement] = React.useState<
		HTMLElement | null | undefined
	>(undefined);

	const domReferenceRef = React.useRef<NarrowedElement<ReferenceType> | null>(null);

	const tree = useFloatingTree(externalTree);

	const storeElements = React.useMemo(
		() => ({
			reference: referenceElement,
			floating: floatingElement,
			domReference: domReferenceElement,
		}),
		[referenceElement, floatingElement, domReferenceElement],
	);

	const position = usePositionFloating([
		{
			...options,
			elements: {
				...storeElements,
				...(positionReference && { reference: positionReference }),
			},
		},
		React.useInitialValue(() => Symbol('base-ui:position')),
	]);

	const localDomReferenceElement = isElement(localDomReference)
		? (localDomReference as Element)
		: null;

	const syncedFloatingElement =
		localFloatingElement === undefined ? store.state.floatingElement : localFloatingElement;

	store.useSyncedValue('referenceElement', localDomReference ?? null);
	store.useSyncedValue(
		'domReferenceElement',
		localDomReference === undefined ? domReferenceElement : localDomReferenceElement,
	);
	store.useSyncedValue('floatingElement', syncedFloatingElement);

	const setPositionReference = React.useCallback(
		(node: ReferenceType | null) => {
			const computedPositionReference = isElement(node)
				? ({
						getBoundingClientRect: () => node.getBoundingClientRect(),
						getClientRects: () => node.getClientRects(),
						contextElement: node,
					} satisfies VirtualElement)
				: node;
			// Store the positionReference in state if the DOM reference is specified externally via the
			// `elements.reference` option. This ensures that it won't be overridden on future renders.
			setPositionReferenceRaw(computedPositionReference);
			position.refs.setReference(computedPositionReference);
		},
		[position.refs],
	);

	const setReference = React.useCallback(
		(node: ReferenceType | null) => {
			if (isElement(node) || node === null) {
				(domReferenceRef as React.RefObject<Element | null>).current = node;
				setLocalDomReference(node as NarrowedElement<ReferenceType> | null);
			}

			// Backwards-compatibility for passing a virtual element to `reference`
			// after it has set the DOM reference.
			if (
				isElement(position.refs.reference.current) ||
				position.refs.reference.current === null ||
				// Don't allow setting virtual elements using the old technique back to
				// `null` to support `positionReference` + an unstable `reference`
				// callback ref.
				(node !== null && !isElement(node))
			) {
				position.refs.setReference(node);
			}
		},
		[position.refs, setLocalDomReference],
	);

	const setFloating = React.useCallback(
		(node: HTMLElement | null) => {
			setLocalFloatingElement(node);
			position.refs.setFloating(node);
		},
		[position.refs],
	);

	const refs = React.useMemo(
		() => ({
			...position.refs,
			setReference,
			setFloating,
			setPositionReference,
			domReference: domReferenceRef,
		}),
		[position.refs, setReference, setFloating, setPositionReference],
	);

	const elements = React.useMemo(
		() => ({
			...position.elements,
			domReference: domReferenceElement,
		}),
		[position.elements, domReferenceElement],
	);

	const context = React.useMemo<FloatingContext>(
		() => ({
			...position,
			dataRef: store.context.dataRef,
			open,
			onOpenChange: store.setOpen,
			events: store.context.events,
			floatingId,
			refs,
			elements,
			nodeId,
			rootStore: store,
		}),
		[position, refs, elements, nodeId, store, open, floatingId],
	);

	React.useLayoutEffect(() => {
		if (domReferenceElement) {
			domReferenceRef.current = domReferenceElement as NarrowedElement<ReferenceType> | null;
		}
	});

	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-floating-tree]: upstream writes
	// the context after every commit, so a tree node that registers after this effect, as a menu
	// root's does, gets it on a later commit. The tree keeps each node's context by id and hands it
	// to the node when it registers, so the effect only re-runs when the context changes.
	React.useLayoutEffect(() => {
		store.context.dataRef.current.floatingContext = context;
		return nodeId === undefined ? undefined : tree?.setNodeContext(nodeId, context);
	});

	return React.useMemo(
		() => ({
			...position,
			context,
			refs,
			elements,
			rootStore: store as unknown as FloatingRootStore,
		}),
		[position, refs, elements, context, store],
	) as UseFloatingReturn;
}
