import { useState, useCallback, useMemo, useRef, useEffect } from 'octane';
import { add } from '@octanejs/dnd-kit-utilities';

import {
	defaultCoordinates,
	getScrollableElement,
	getScrollCoordinates,
	getScrollOffsets,
} from '../../utilities';
import type { Coordinates } from '../../types';

type ScrollCoordinates = Map<HTMLElement | Window, Coordinates>;

export function useScrollOffsets(elements: Element[]): Coordinates {
	const [scrollCoordinates, setScrollCoordinates] = useState<ScrollCoordinates | null>(null);
	const prevElements = useRef(elements);

	// To-do: Throttle the handleScroll callback
	const handleScroll = useCallback((event: Event) => {
		const scrollingElement = getScrollableElement(event.target);

		if (!scrollingElement) {
			return;
		}

		// Read outside the state updater, as in useRect.
		const coordinates = getScrollCoordinates(scrollingElement);

		setScrollCoordinates(
			(scrollCoordinates) =>
				scrollCoordinates && new Map(scrollCoordinates).set(scrollingElement, coordinates),
		);
	}, []);

	useEffect(() => {
		const previousElements = prevElements.current;

		if (elements !== previousElements) {
			cleanup(previousElements);

			const entries = elements
				.map((element) => {
					const scrollableElement = getScrollableElement(element);

					if (scrollableElement) {
						scrollableElement.addEventListener('scroll', handleScroll, {
							passive: true,
						});

						return [scrollableElement, getScrollCoordinates(scrollableElement)] as const;
					}

					return null;
				})
				.filter(
					(entry): entry is [HTMLElement | (Window & typeof globalThis), Coordinates] =>
						entry != null,
				);

			setScrollCoordinates(entries.length ? new Map(entries) : null);

			prevElements.current = elements;
		}

		return () => {
			cleanup(elements);
			cleanup(previousElements);
		};

		function cleanup(elements: Element[]) {
			elements.forEach((element) => {
				const scrollableElement = getScrollableElement(element);

				scrollableElement?.removeEventListener('scroll', handleScroll);
			});
		}
	}, [handleScroll, elements]);

	return useMemo(() => {
		if (elements.length) {
			return scrollCoordinates
				? Array.from(scrollCoordinates.values()).reduce(
						(acc, coordinates) => add(acc, coordinates),
						defaultCoordinates,
					)
				: getScrollOffsets(elements);
		}

		return defaultCoordinates;
	}, [elements, scrollCoordinates]);
}
