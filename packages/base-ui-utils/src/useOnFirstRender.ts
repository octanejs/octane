/** @jsxImportSource octane */
'use client';
import * as React from 'octane';

export function useOnFirstRender(fn: Function) {
	// OCTANE DIVERGENCE[strong-mode][ordinary:base-ui-utils-strong-helpers]: a lazy ref runs
	// `fn` during the first render without a render-time ref read and write.
	React.useLazyRef(fn as () => unknown);
}
