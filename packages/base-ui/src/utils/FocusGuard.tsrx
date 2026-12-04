'use client';
import * as React from 'octane';
import { platform } from '@octanejs/base-ui-utils/platform';
import { visuallyHidden } from '@octanejs/base-ui-utils/visuallyHidden';

/**
 * @internal
 */
function subscribeToNothing() {
	return () => {};
}

function getClientRole(): 'button' | undefined {
	return platform.screenReader.voiceOver && platform.engine.webkit ? 'button' : undefined;
}

function getServerRole(): 'button' | undefined {
	return undefined;
}

export const FocusGuard = function FocusGuard(
	propsWithRef: React.PropsWithoutRef<React.ComponentPropsWithoutRef<'span'>> & {
		ref?: React.Ref<HTMLSpanElement>;
	},
) {
	const { ref: ref = null, ...props } = propsWithRef;
	// Unlike NVDA and JAWS, VoiceOver's virtual cursor triggers `onFocus` as
	// it moves — but only on focusable/role-button elements through WebKit's
	// NSAccessibility path. Setting `role="button"` lets the focus trap catch
	// the cursor.
	// OCTANE DIVERGENCE[strong-shared-layers][ordinary:base-ui-strong-shared-layers]: the platform
	// is read through an external store with a server snapshot, instead of a mount effect that sets
	// state, so hydration still renders the server's role first.
	const role = React.useSyncExternalStore(subscribeToNothing, getClientRole, getServerRole);

	const restProps = {
		tabIndex: 0,
		// Role is only for VoiceOver
		role,
	};

	return (
		<span
			{...props}
			ref={ref}
			style={visuallyHidden}
			aria-hidden={role ? undefined : true}
			{...restProps}
			data-base-ui-focus-guard=""
		/>
	);
};
