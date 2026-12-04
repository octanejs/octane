/** @jsxImportSource octane */
'use client';
import * as React from 'octane';
import { useBaseUiId } from '../useBaseUiId';

export function useAriaLabelledBy(
	explicitAriaLabelledBy: string | undefined,
	labelId: string | undefined,
	labelSourceRef: React.RefObject<LabelSource | null>,
	enableFallback = true,
	labelSourceId?: string,
) {
	const generatedLabelId = useBaseUiId(labelSourceId ? `${labelSourceId}-label` : undefined);
	// Fallback for <span> controls labelled by wrapping/sibling native <label>.
	// Measured after every commit so DOM association changes (e.g. label mount/unmount)
	// are reflected even when props/state deps are unchanged.
	// OCTANE DIVERGENCE[strong-shared-layers][ordinary:base-ui-strong-shared-layers]: a layout
	// snapshot publishes the measured association instead of a layout effect copying it into state.
	const fallbackAriaLabelledBy = React.useLayoutSnapshot(() =>
		explicitAriaLabelledBy || labelId || !enableFallback
			? undefined
			: getAriaLabelledBy(labelSourceRef.current, generatedLabelId),
	);

	return explicitAriaLabelledBy ?? labelId ?? fallbackAriaLabelledBy;
}

function getAriaLabelledBy(labelSource?: LabelSource | null, generatedLabelId?: string) {
	const label = findAssociatedLabel(labelSource);
	if (!label) {
		return undefined;
	}

	if (!label.id && generatedLabelId) {
		label.id = generatedLabelId;
	}

	return label.id || undefined;
}

function findAssociatedLabel(labelSource?: LabelSource | null) {
	if (!labelSource) {
		return undefined;
	}

	// Fast path before the expensive `.labels` read.
	const parent = labelSource.parentElement;
	if (parent && parent.tagName === 'LABEL') {
		return parent as HTMLLabelElement;
	}

	const controlId = labelSource.id;
	if (controlId) {
		const nextSibling = labelSource.nextElementSibling as HTMLLabelElement | null;
		if (nextSibling && nextSibling.htmlFor === controlId) {
			return nextSibling;
		}
	}

	const labels = labelSource.labels;
	return labels && labels[0];
}

type LabelSource = HTMLElement & { labels?: NodeListOf<HTMLLabelElement> | null | undefined };
