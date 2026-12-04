/** @jsxImportSource octane */
'use client';
import * as React from 'octane';
import { ownerDocument } from '@octanejs/base-ui-utils/owner';
import { useScrollLock } from '@octanejs/base-ui-utils/useScrollLock';

// Touch-opened popups normally avoid scroll locking so users can still swipe outside to dismiss.
// This hook re-enables scroll lock only when the popup is effectively full-width.
// Treat popups with up to 20px of total horizontal gutter as full-width so common ~10px side
// padding still locks scroll, since that leaves too little outside space for a reliable swipe.
const VIEWPORT_WIDTH_TOLERANCE_PX = 20;

/**
 * Manages scroll lock for anchored popups. For non-touch opens, scroll lock is applied when
 * enabled. For touch opens, scroll lock is applied only when the positioner width is effectively
 * viewport-sized.
 */
export function useAnchoredPopupScrollLock(
	enabled: boolean,
	touchOpen: boolean,
	positionerElement: HTMLElement | null,
	referenceElement: Element | null,
) {
	// OCTANE DIVERGENCE[strong-shared-layers][ordinary:base-ui-strong-shared-layers]: a layout
	// snapshot measures the committed positioner instead of a layout effect copying the measurement
	// into state. It also re-measures after a commit that resizes the popup.
	const touchOpenShouldLockScroll = React.useLayoutSnapshot(
		() => {
			if (!enabled || !touchOpen || positionerElement == null) {
				return false;
			}

			const viewportWidth = ownerDocument(positionerElement).documentElement.clientWidth;
			const popupWidth = positionerElement.offsetWidth;

			return (
				viewportWidth > 0 &&
				popupWidth > 0 &&
				popupWidth >= viewportWidth - VIEWPORT_WIDTH_TOLERANCE_PX
			);
		},
		{ initial: false },
	);

	useScrollLock(enabled && (!touchOpen || touchOpenShouldLockScroll), referenceElement);
}
