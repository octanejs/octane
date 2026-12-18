'use strong';

import { useHorizontalOverflow } from 'octane/dom';

export function Scroller({
	tolerance,
	missing,
	replace,
}: {
	tolerance?: number;
	missing?: boolean;
	replace?: boolean;
}) @{
	const [viewport, content, overflow] = useHorizontalOverflow(tolerance);
	<section
		ref={viewport}
		style={{ width: '100px', overflowX: 'auto' }}
		data-overflow={String(overflow)}
		tabIndex={overflow ? 0 : undefined}
	>
		@if (replace) {
			<article ref={content} style={{ width: '80px', height: '10px' }} />
		} @else if (!missing) {
			<div ref={content} style={{ width: '102px', height: '10px' }} />
		}
	</section>
}
