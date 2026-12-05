/** @jsxImportSource octane */
'use client';
import { useLayoutEffect } from 'octane';
import type * as React from 'octane';
import { useId } from '@octanejs/base-ui-utils/useId';
import { useToastRootContext } from '../root/ToastRootContext';
import { isRenderableNode } from './isRenderableNode';

/**
 * Shared logic for `Toast.Title` and `Toast.Description`, which only differ by the rendered tag,
 * the fallback content, and which id setter they register with. Resolves the content and returns
 * the pieces each part passes to `useRenderElement` and `useToastLabelElement`.
 */
export function useToastLabelPart(
	idProp: string | undefined,
	childrenProp: React.OctaneNode,
	part: 'title' | 'description',
) {
	const { toast, setTitleId, setDescriptionId } = useToastRootContext();

	const setId = part === 'title' ? setTitleId : setDescriptionId;
	const children = childrenProp ?? (part === 'title' ? toast.title : toast.description);

	const id = useId(idProp);

	return { id, children, type: toast.type, setId };
}

/**
 * Mounts the evaluated label element only when its resolved content is renderable, registering the
 * generated id with the root while the part renders.
 */
export function useToastLabelElement(
	element: React.ReactElement | null,
	content: React.OctaneNode,
	id: string | undefined,
	setId: React.Dispatch<React.SetStateAction<string | undefined>>,
): React.ReactElement | null {
	// OCTANE DIVERGENCE[toast-content-renderability][ordinary:base-ui-toast-content-renderability]:
	// upstream inspected the evaluated element's children with `isValidElement`, which Strong mode
	// rejects, so a `render` function's own children also counted. The part now renders when its
	// resolved content is renderable.
	const shouldRender = isRenderableNode(content);

	useLayoutEffect(() => {
		if (!shouldRender) {
			return undefined;
		}

		setId(id);
		return () => {
			setId((currentId) => (currentId === id ? undefined : currentId));
		};
	});

	return shouldRender ? element : null;
}
