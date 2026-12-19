'use strong';

import { useHorizontalScrollEdges } from 'octane/dom';

export function Rail({
	width,
	disabled,
	replace,
	observeContent,
}: {
	width: number;
	observeContent?: boolean;
	disabled?: boolean;
	replace?: boolean;
}) @{
	const [ref, content, edges] = useHorizontalScrollEdges();
	<section>
		@if (replace) {
			<article ref={ref} />
		} @else {
			<div ref={disabled ? null : ref} style={{ width: '100px', overflowX: 'auto' }}>
				<div
					ref={observeContent ? content : null}
					style={{ width: `${width}px`, height: '10px' }}
				/>
			</div>
		}
		<output>{edges ? `${edges.canScrollStart}:${edges.canScrollEnd}` : 'unknown'}</output>
	</section>
}
