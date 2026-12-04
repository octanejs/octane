'use client';
import * as React from 'octane';
import { useTimeout } from '@octanejs/base-ui-utils/useTimeout';
import type { BaseUIComponentProps } from '../../internals/types';
import { useRenderElement } from '../../internals/useRenderElement.tsrx';
import { useAvatarRootContext } from '../root/AvatarRootContext';
import type { AvatarRootState } from '../root/AvatarRoot.tsrx';
import { avatarStateAttributesMapping } from '../root/stateAttributesMapping';

/**
 * Rendered when the image fails to load or when no image is provided.
 * Renders a `<span>` element.
 *
 * Documentation: [Base UI Avatar](https://base-ui.com/react/components/avatar)
 */
export const AvatarFallback = function AvatarFallback(
	componentPropsWithRef: React.PropsWithoutRef<AvatarFallback.Props> & {
		ref?: React.Ref<HTMLSpanElement>;
	},
) {
	const { ref: forwardedRef = null, ...componentProps } = componentPropsWithRef;
	const { className, render, delay = 0, style, ...elementProps } = componentProps;

	const { imageLoadingStatus } = useAvatarRootContext();
	// Once the fallback is shown without a delay, keep it visible. Otherwise a later
	// change from no delay to a number would re-hide an already-visible fallback.
	// OCTANE DIVERGENCE[strong-components][ordinary:base-ui-strong-form-controls]: linked state shows
	// the fallback in the render that drops the delay, instead of an effect setting state.
	const [delayPassed, setDelayPassed] = React.useLinkedState(
		delay,
		(nextDelay, previous: { value: boolean } | undefined) =>
			previous?.value === true || !(nextDelay > 0),
	);
	const timeout = useTimeout();

	React.useEffect(() => {
		if (delay > 0) {
			timeout.start(delay, () => setDelayPassed(true));
		}
		return timeout.clear;
	});

	const state: AvatarFallbackState = {
		imageLoadingStatus,
	};

	const element = useRenderElement('span', componentProps, {
		state,
		ref: forwardedRef,
		props: elementProps,
		stateAttributesMapping: avatarStateAttributesMapping,
		enabled: imageLoadingStatus !== 'loaded' && (delay === 0 || delayPassed),
	});

	return element;
};

export interface AvatarFallbackState extends AvatarRootState {}

export interface AvatarFallbackProps extends BaseUIComponentProps<'span', AvatarFallbackState> {
	/**
	 * How long to wait before showing the fallback. Specified in milliseconds.
	 *
	 * @default 0
	 */
	delay?: number | undefined;
}

export namespace AvatarFallback {
	export type State = AvatarFallbackState;
	export type Props = AvatarFallbackProps;
}
