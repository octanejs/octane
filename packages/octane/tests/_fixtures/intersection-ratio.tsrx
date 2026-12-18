'use strong';

import { useIntersectionRatio, useIsIntersecting } from 'octane/dom';

export function Sample({
	thresholds,
	disabled,
	replace,
}: {
	thresholds?: readonly number[];
	disabled?: boolean;
	replace?: boolean;
}) @{
	const [ref, value] =
		thresholds === undefined ? useIsIntersecting() : useIntersectionRatio(thresholds);
	<section>
		@if (replace) {
			<article ref={ref} />
		} @else {
			<div ref={disabled ? null : ref} />
		}
		<output>{value === null ? 'unknown' : String(value)}</output>
	</section>
}

export function ViewportSample() @{
	const [ratioRef, ratio] = useIntersectionRatio([0, 0.5, 1]);
	const [flagRef, intersecting] = useIsIntersecting();
	<section>
		<div ref={[ratioRef, flagRef]} />
		<output>{`${ratio}:${intersecting}`}</output>
	</section>
}
