import { memo, useMemo } from 'octane';
import type { SmoothStepPathOptions } from '@xyflow/system';

import { SmoothStepEdge } from './SmoothStepEdge.tsrx';
import type { StepEdgeProps } from '../../types';

function createStepEdge(params: { isInternal: boolean }) {
	// eslint-disable-next-line react/display-name
	return memo(({ id, ...props }: StepEdgeProps) => {
		const _id = params.isInternal ? undefined : id;

		return (
			<SmoothStepEdge
				{...props}
				id={_id}
				pathOptions={useMemo(
					() => ({ borderRadius: 0, offset: props.pathOptions?.offset }) as SmoothStepPathOptions,
					[props.pathOptions?.offset],
				)}
			/>
		);
	});
}

/**
 * Component that can be used inside a custom edge to render a step edge.
 *
 * @public
 * @example
 *
 * ```tsx
 * import { StepEdge } from '@xyflow/react';
 *
 * function CustomEdge({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition }) {
 *   return (
 *     <StepEdge
 *       sourceX={sourceX}
 *       sourceY={sourceY}
 *       targetX={targetX}
 *       targetY={targetY}
 *       sourcePosition={sourcePosition}
 *       targetPosition={targetPosition}
 *     />
 *   );
 * }
 * ```
 */
const StepEdge = createStepEdge({ isInternal: false });

/**
 * @internal
 */
const StepEdgeInternal = createStepEdge({ isInternal: true });

(StepEdge as typeof StepEdge & { displayName?: string }).displayName = 'StepEdge';
(StepEdgeInternal as typeof StepEdgeInternal & { displayName?: string }).displayName =
	'StepEdgeInternal';

export { StepEdge, StepEdgeInternal };
