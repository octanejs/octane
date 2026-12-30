'use strong';

import { useHorizontalScrollEdges } from 'octane/dom';
import { useScroller } from '@octanejs/mantine-hooks';

export function ScrollEdges() @{
	const [ref, , edges] = useHorizontalScrollEdges();
	const mantine = useScroller();
	<section>
		<div ref={[ref, mantine.ref]}>
			<div />
		</div>
		<output>{`${edges?.canScrollStart}:${edges?.canScrollEnd}`}</output>
		<span>{`${mantine.canScrollStart}:${mantine.canScrollEnd}`}</span>
	</section>
}
