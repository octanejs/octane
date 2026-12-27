import { useState } from 'octane';
import { useIsomorphicLayoutEffect } from '@octanejs/dnd-kit-utilities';

import type { ClientRect } from '../../types';
import { getClientRect, Rect } from '../../utilities';

import { useMutationObserver } from './useMutationObserver';
import { useResizeObserver } from './useResizeObserver';

function defaultMeasure(element: HTMLElement) {
	return new Rect(getClientRect(element), element);
}

export function useRect(
	element: HTMLElement | null,
	measure: (element: HTMLElement) => ClientRect = defaultMeasure,
	fallbackRect?: ClientRect | null,
) {
	const [rect, setRect, getRect] = useState<ClientRect | null>(null);

	// Measure outside the state updater: Octane reruns an updater that an async
	// action holds, and the element may have changed or gone by then.
	function measureRect() {
		setRect(nextRect(getRect()));
	}

	function nextRect(currentRect: ClientRect | null): ClientRect | null {
		if (!element) {
			return null;
		}

		if (element.isConnected === false) {
			// Fall back to last rect we measured if the element is
			// no longer connected to the DOM.
			return currentRect ?? fallbackRect ?? null;
		}

		const newRect = measure(element);

		if (JSON.stringify(currentRect) === JSON.stringify(newRect)) {
			return currentRect;
		}

		return newRect;
	}

	const mutationObserver = useMutationObserver({
		callback(records) {
			if (!element) {
				return;
			}

			for (const record of records) {
				const { type, target } = record;

				if (type === 'childList' && target instanceof HTMLElement && target.contains(element)) {
					measureRect();
					break;
				}
			}
		},
	});
	const resizeObserver = useResizeObserver({ callback: measureRect });

	useIsomorphicLayoutEffect(() => {
		measureRect();

		if (element) {
			resizeObserver?.observe(element);
			mutationObserver?.observe(document.body, {
				childList: true,
				subtree: true,
			});
		} else {
			resizeObserver?.disconnect();
			mutationObserver?.disconnect();
		}
	}, [element]);

	return rect;
}
