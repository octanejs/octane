import { useState } from 'octane';
import { getWindow, useIsomorphicLayoutEffect } from '@octanejs/dnd-kit-utilities';

import type { ClientRect } from '../../types';
import { Rect, getClientRect } from '../../utilities/rect';
import { isDocumentScrollingElement } from '../../utilities';

import { useResizeObserver } from './useResizeObserver';
import { useWindowRect } from './useWindowRect';

const defaultValue: Rect[] = [];

export function useRects(
	elements: Element[],
	measure: (element: Element) => ClientRect = getClientRect,
): ClientRect[] {
	const [firstElement] = elements;
	const windowRect = useWindowRect(firstElement ? getWindow(firstElement) : null);
	const [rects, setRects] = useState<ClientRect[]>(defaultValue);

	function measureRects() {
		// Measured outside the state updater, as in useRect.
		setRects(
			elements.length
				? elements.map((element) =>
						isDocumentScrollingElement(element)
							? (windowRect as ClientRect)
							: new Rect(measure(element), element),
					)
				: defaultValue,
		);
	}

	const resizeObserver = useResizeObserver({ callback: measureRects });

	useIsomorphicLayoutEffect(() => {
		resizeObserver?.disconnect();
		measureRects();
		elements.forEach((element) => resizeObserver?.observe(element));
	}, [elements]);

	return rects;
}
