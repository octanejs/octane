'use strong';

import { useIntersectionRatio } from 'octane/dom';

export function Sample({
	thresholds,
	disabled,
	replace,
}: {
	thresholds: readonly number[];
	disabled?: boolean;
	replace?: boolean;
}) @{
	const [ref, ratio] = useIntersectionRatio(thresholds);
	<section>
		@if (replace) {
			<article ref={ref} />
		} @else {
			<div ref={disabled ? null : ref} />
		}
		<output>{ratio === null ? 'unknown' : String(ratio)}</output>
	</section>
}
