'use strong';

import { useIntersectionRatio } from 'octane/dom';
import { useIntersection } from '@octanejs/mantine-hooks';

const threshold = [0, 0.25, 0.5, 0.75, 1];

export function IntersectionRatios() @{
	const [ref, ratio] = useIntersectionRatio(threshold);
	const mantine = useIntersection({ threshold });
	<output ref={[ref, mantine.ref]}>{`${ratio}:${mantine.entry?.intersectionRatio ?? null}`}</output>
}
